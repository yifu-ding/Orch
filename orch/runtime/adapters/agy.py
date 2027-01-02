"""Antigravity (`agy`) in stream-json mode: one process that stays open (docs/redesign.md 3.2, docs/probes/agy.md).

Input: one NDJSON line per message on a FIFO that Orch and the process both hold open. Output: NDJSON in a file that
outlives Orch. Messages sent during a turn queue in the CLI; a turn stays open until its async jobs end, and a job's end
is reported inside that turn (JobNoticed, then the result). An unknown conversation id silently starts a new one, so
init is checked against the requested id. The model id may carry the effort (`gemini-3.8-flash-low`); --effort is then
never passed.

Jobs (probe P6, agy 1.5.19): the stream does not say that a command went to the background; its tool step stays ACTIVE
until the command ends. agy's own transcript of the conversation (`brain/<conv>/.system_generated/logs/
transcript_full.jsonl`) does: a GENERIC step "running as a background task with task id: <conv>/task-N" (same
step_index as the tool step), and a SYSTEM_MESSAGE from `sender=<conv>/task-N` when it ends. The adapter reads it next to
the stream. Older agy (1.5.8) put the task id in the tool output and ended jobs with a bare system_message; both still
work. A job runs as `<shell> -c <command>`, a child of agy leading its own process group: stop_job ends that group.
"""
from __future__ import annotations

import calendar
import hashlib
import json
import logging
import os
import re
import select
import shlex
import signal
import stat
import subprocess
import sys
import time
import uuid
from collections import deque
from dataclasses import replace
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional, Set, Tuple

from ..contracts import (USER, AgentEvent, AgentSpec, Caps, Clock, ErrorClass, Job, JobEnded, JobNoticed, JobStarted,
                         JobState, ModelInfo, ModelReported, ProcRef, ProcessExited, Received, Said, SessionChange,
                         SessionChanged, SessionRef, Text, ToolEnd, ToolStart, TurnEnded, TurnStarted, TurnStatus,
                         redact)
from ..mcp_server import build_client_config, extract_spec_mcp
from .base import (AdapterError, ProcessNotRunning, BaseAdapter, apply_permission_mode_options,
                   classify_error, describe_delivery_target, job_id, running_process_start)

EFFORTS = ("low", "medium", "high", "xhigh", "max")
_AGY_VARIANT_STEMS = frozenset({
    "gemini-4-neon",
    "gemini-4-carbon",
    "gemini-helium",
    "gemini-4-hydrogen",
    "claude-opus-5-5",
    "claude-sonnet-5-5",
})
_TAIL = 2000  # bytes of stderr kept for a failure's detail
COMPACT = "\0compact"  # the queue entry of a /compact: its turn is no turn
_BG_TASK = re.compile(r"background task with task id: (\S+/task-\d+)")
_CANCELLED = re.compile(r"Task\s+\"(\S+/task-\d+)\"\s+cancell?ed\.", re.I)
_TASK_END = re.compile(r"sender=(\S+/task-\d+)\b[^\n]*? with result:")  # "finished with", "was canceled with"
_EXIT = re.compile(r"exited with code (-?\d+)")
_DESCR = re.compile(r"^Task Description: (.*)$", re.M)
_REQUEST = re.compile(r"<USER_REQUEST>\n?(.*?)\n?</USER_REQUEST>", re.S)
_SYSTEM = re.compile(r"\A<system_instructions>.*?</system_instructions>\n*", re.S)


def _alive(pid: int, lstart: str) -> bool:
    return bool(pid) and bool(lstart) and running_process_start(pid) == lstart


def _epoch_lstart(lstart: str) -> float:
    """ps's lstart (local time, C locale) as epoch seconds; 0 if unreadable."""
    try:
        return time.mktime(time.strptime(" ".join(lstart.split()), "%a %b %d %H:%M:%S %Y"))
    except (ValueError, OverflowError):
        return 0.0


def _epoch(stamp: Any) -> float:
    """A transcript `created_at` ("2026-11-28T10:56:56Z", UTC) as epoch seconds; 0 if unreadable."""
    try:
        return float(calendar.timegm(time.strptime(str(stamp)[:19], "%Y-%m-%dT%H:%M:%S")))
    except (ValueError, OverflowError):
        return 0.0


def _kill_group(pid: int, popen: Optional[subprocess.Popen]) -> None:
    """End the process group (SIGTERM, then SIGKILL after 5 s), so the CLI's jobs go with it."""
    def send(sig: int) -> None:
        try:
            os.killpg(pid, sig)
        except OSError:
            pass
    send(signal.SIGTERM)
    for _ in range(50):
        if popen is not None and popen.poll() is not None:
            return
        if popen is None and not running_process_start(pid):
            return
        time.sleep(0.1)
    send(signal.SIGKILL)
    if popen is not None:
        popen.wait()


def _list(v: Any) -> List[str]:
    if not v:
        return []
    return shlex.split(v) if isinstance(v, str) else [str(x) for x in v]


def _tail(path: str) -> str:
    try:
        with open(path, "rb") as f:
            f.seek(0, os.SEEK_END)
            f.seek(max(0, f.tell() - _TAIL))
            lines = [x for x in f.read().decode("utf-8", "replace").splitlines() if x.strip()]
    except OSError:
        return ""
    return lines[-1] if lines else ""


def _command_line(name: str, info: Dict[str, Any]) -> str:
    params = info.get("parameters") or {}
    return str(params.get("CommandLine") or name)[:160]


def _exit_code(text: str) -> Optional[int]:
    m = _EXIT.search(text or "")
    return int(m.group(1)) if m else None


def _ps() -> List[Tuple[int, int, int, str]]:
    """Every process as (pid, ppid, pgid, command)."""
    try:
        out = subprocess.run(["ps", "-A", "-o", "pid=,ppid=,pgid=,command="], capture_output=True, text=True,
                             env={**os.environ, "LC_ALL": "C"}).stdout
    except OSError:
        return []
    rows = []
    for line in out.splitlines():
        parts = line.split(None, 3)
        if len(parts) == 4 and parts[0].isdigit() and parts[1].isdigit() and parts[2].lstrip("-").isdigit():
            rows.append((int(parts[0]), int(parts[1]), int(parts[2]), parts[3]))
    return rows


class AgyAdapter(BaseAdapter):
    backend = "agy"
    caps = Caps(sends_while_writing=False, reconnects=True, job_record=True, wakes_itself=True, receipts=False,
                shares_terminal=False, compacts=True, stops_jobs=True, interrupts_turn=True)
    brain = "~/.gemini/antigravity-cli/brain"  # agy keeps each conversation's files under brain/<conversation id>/

    def __init__(self, clock: Clock):
        super().__init__(clock)
        self.agent = ""
        self.system = ""
        self.joined = False
        self.stopping = False
        self.exited = False
        self.turn_open = False
        self.turn_token = ""
        self.compacting = False  # a /compact was taken in: its result is SessionChanged(COMPACTED), not a turn
        self.conv = ""  # the conversation id init reported
        self.want = ""  # the conversation id asked for at start ("" for a new one)
        self.need_system = False
        self.queue: deque = deque()  # ids sent, not yet taken in (one turn each, in order)
        self.taken: Set[str] = set()  # ids taken in by this adapter's process
        self.job_map: Dict[str, Job] = {}
        self.step_job: Dict[str, str] = {}  # tool step_index -> job id, for jobs agy put in the background
        self.tool_cmd: Dict[str, str] = {}  # tool step_index -> its CommandLine
        self.tool_done: Dict[str, str] = {}  # tool step_index -> its output, once the stream said DONE
        self.pid = 0
        self.lstart = ""
        self.popen: Optional[subprocess.Popen] = None
        self.fifo_in: Optional[int] = None
        self.fifo_path = ""
        self.out_path = ""
        self.err_path = ""
        self.stream = ""
        self.off = 0  # bytes of the output file read so far (complete lines only)
        self.tr_off = 0  # bytes of the transcript read so far
        self.tr_since = 0.0  # transcript steps from before this process are not its jobs
        self.exe = "agy"
        self.hook_root: Optional[Path] = None
        self._receipt_off = 0
        self._claimed_emitted: Set[str] = set()
        self._send_next_queue: List[Tuple[str, str]] = []
        self._last_step_usage: Optional[Dict[str, Any]] = None
        self._step_denied_tools: Set[str] = set()

    @staticmethod
    def _write_private_json(path: Path, payload: Dict[str, Any]) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(f".tmp.{os.getpid()}")
        fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(payload, f, ensure_ascii=False, indent=2)
        except BaseException:
            tmp.unlink(missing_ok=True)
            raise
        os.replace(tmp, path)

    def _mount_orch_plugin(self, hook_root: Path, spec: AgentSpec) -> None:
        mcp = extract_spec_mcp(spec)
        if not mcp:
            return
        plugin_dir = hook_root / ".agents" / "plugins" / "orch"
        plugin_dir.mkdir(parents=True, exist_ok=True)
        plugin_json = mcp.get("plugin_json")
        if not isinstance(plugin_json, dict):
            plugin_json = {"name": "orch", "description": "Orch runtime coordination tools"}
        mcp_cfg = mcp.get("mcp_config_json")
        if not isinstance(mcp_cfg, dict):
            if mcp.get("url") and mcp.get("token"):
                mcp_cfg = build_client_config(
                    backend="agy",
                    url=str(mcp["url"]),
                    token=str(mcp["token"]),
                    run_dir=spec.run_dir,
                    agent=spec.agent,
                )["mcp_config_json"]
            else:
                mcp_cfg = {
                    "mcpServers": {
                        "orch": {
                            "command": mcp["command"],
                            "args": list(mcp.get("args") or ()),
                            "env": dict(mcp.get("env") or {}),
                        }
                    }
                }
        self._write_private_json(plugin_dir / "plugin.json", plugin_json)
        self._write_private_json(plugin_dir / "mcp_config.json", mcp_cfg)
        # When `agy` resumes a conversation (--conversation <id>), it also scans the original
        # workspace_uris saved in its conversation DB (previous out-*.insert dirs). Refresh any
        # sibling out-*.insert/.agents/plugins/orch configs so resumed sessions never hit a
        # stale port or revoked token from an earlier controller run.
        agent_dir = hook_root.parent
        if agent_dir.is_dir():
            for sib in agent_dir.glob("out-*.insert"):
                if sib == hook_root or not sib.is_dir():
                    continue
                sib_plugin = sib / ".agents" / "plugins" / "orch"
                if sib_plugin.is_dir():
                    try:
                        self._write_private_json(sib_plugin / "plugin.json", plugin_json)
                        self._write_private_json(sib_plugin / "mcp_config.json", mcp_cfg)
                    except OSError:
                        pass

    # ------------------------------------------------------------------ process

    def start(self, spec: AgentSpec, session: Optional[SessionRef]) -> ProcRef:
        self.spec = spec
        d = os.path.join(spec.run_dir, "cli", spec.agent)
        os.makedirs(d, exist_ok=True)
        pid, lstart = self._read_pid(d)
        if _alive(pid, lstart):  # left by an earlier start: end it, so one conversation has one process
            _kill_group(pid, None)
        fifo = os.path.join(d, "in.fifo")
        if os.path.exists(fifo):
            os.unlink(fifo)
        os.mkfifo(fifo)
        self.fifo_path = fifo
        name = "out-" + uuid.uuid4().hex[:8]
        out_path, err_path = os.path.join(d, name + ".jsonl"), os.path.join(d, name + ".err")
        choice = spec.choice
        self.exe = str(choice.options.get("executable") or "agy")
        # Only this CLI loads the hook & Orch MCP plugin. The stream-specific directory also isolates resumed processes.
        hook_root = Path(out_path).resolve().with_suffix(".insert")
        hooks = hook_root / ".agents" / "hooks.json"
        hooks.parent.mkdir(parents=True)
        command = shlex.join([os.path.abspath(sys.executable), str(Path(__file__).with_name("agy_insert.py").resolve()), str(hook_root)])
        hooks_cfg: Dict[str, Any] = {
            "orch-insert": {"PreInvocation": [{"type": "command", "command": command}]}
        }
        is_manager = str(getattr(spec, "role", "") or "").lower() == "manager" or spec.agent == "manager"
        if is_manager:
            deny_cmd = shlex.join([
                os.path.abspath(sys.executable),
                str(Path(__file__).with_name("agy_deny_schedule.py").resolve()),
            ])
            hooks_cfg["orch-block-manager-schedule"] = {
                "PreToolUse": [
                    {
                        "matcher": "schedule",
                        "hooks": [{"type": "command", "command": deny_cmd, "timeout": 5}],
                    }
                ]
            }
        hooks.write_text(json.dumps(hooks_cfg))
        self._mount_orch_plugin(hook_root, spec)
        self.hook_root = hook_root
        self._receipt_off = 0
        self._claimed_emitted = set()
        self.caps = replace(type(self).caps, inserts_while_writing=True)
        cmd = [self.exe] + self._args(choice, session) + ["--add-dir", str(hook_root)]
        env = {**os.environ, **(choice.env or {})}
        try:
            from ..system_status import resolve_host_proxy_fallback

            proxy_patch = resolve_host_proxy_fallback(env)
            if proxy_patch:
                env.update(proxy_patch)
        except Exception:
            pass
        fin = os.open(fifo, os.O_RDWR)  # never EOF: the CLI keeps reading while Orch holds it
        try:
            with open(out_path, "ab") as out, open(err_path, "ab") as err:
                popen = subprocess.Popen(cmd, stdin=fin, stdout=out, stderr=err, cwd=spec.cwd or None, env=env,
                                         start_new_session=True)
        except OSError as e:
            self._unlink_fifo(fifo)
            raise AdapterError(f"executable not found: {cmd[0]}" if isinstance(e, FileNotFoundError) else str(e),
                               ErrorClass.MISSING_CLI if isinstance(e, FileNotFoundError) else ErrorClass.TRANSIENT)
        finally:
            os.close(fin)
        self.fifo_in = os.open(fifo, os.O_RDWR | os.O_NONBLOCK)
        self.popen, self.pid, self.lstart = popen, popen.pid, running_process_start(popen.pid)
        with open(os.path.join(d, "pid"), "w") as f:
            f.write(f"{self.pid}\n{self.lstart}\n")
        self.agent, self.system, self.joined = spec.agent, spec.system_prompt, True
        self.stopping, self.exited, self.turn_open, self.turn_token, self.compacting, self.conv = False, False, False, "", False, ""
        self.want = session.session_id if session else ""
        self.need_system = bool(spec.system_prompt)
        self._forget()
        self.out_path, self.err_path, self.stream, self.off = out_path, err_path, name, 0
        self.proc = ProcRef(pid=self.pid, started=self.clock.now(), endpoint=fifo, output_file=out_path,
                            stream=name, read_pos="0")
        return self.proc

    def reconnect(self, proc: ProcRef, *, system_prompt: str = "") -> bool:
        self.proc = proc
        d = os.path.dirname(proc.endpoint)
        pid, lstart = self._read_pid(d)
        self.agent = os.path.basename(d)  # run_dir/cli/<agent>/in.fifo
        self.joined, self.popen, self.pid, self.lstart = True, None, proc.pid, lstart
        self.out_path, self.stream, self.err_path = proc.output_file, proc.stream, proc.output_file[:-6] + ".err"
        hr = Path(self.out_path).with_suffix(".insert")
        hooks = hr / ".agents" / "hooks.json"
        self.hook_root = hr if hr.is_dir() else None
        self._receipt_off = 0
        self._claimed_emitted = set()
        self.caps = replace(type(self).caps, inserts_while_writing=hooks.is_file())
        self.off = int(proc.read_pos or 0)
        self.stopping, self.exited, self.turn_open, self.turn_token, self.compacting, self.want = False, False, False, "", False, ""
        self.system, self.queue = system_prompt, deque()
        self.need_system = bool(system_prompt) and not self._system_was_sent()
        self._forget()
        self.conv = self._init_conv()  # the jobs of this process are read again from the transcript
        alive = pid == proc.pid and _alive(pid, lstart)
        self.fifo_path = proc.endpoint
        self.fifo_in = os.open(proc.endpoint, os.O_RDWR | os.O_NONBLOCK) if alive else None
        if not alive:
            self._unlink_fifo(proc.endpoint)
        return alive

    def _forget(self) -> None:
        self.queue.clear()
        self.taken, self.job_map, self.step_job, self.tool_cmd, self.tool_done = set(), {}, {}, {}, {}
        self._last_step_usage = None
        self._step_denied_tools = set()
        self.tr_off, self.tr_since = 0, (_epoch_lstart(self.lstart) - 2 if self.lstart else 0.0)

    def _init_conv(self) -> str:
        """The conversation id of the output file's init line."""
        try:
            with open(self.out_path, encoding="utf-8", errors="replace") as f:
                for _, line in zip(range(20), f):
                    try:
                        rec = json.loads(line)
                    except ValueError:
                        continue
                    if isinstance(rec, dict) and rec.get("event") == "init":
                        return str(rec.get("conversation_id") or (rec.get("init") or {}).get("conversation_id") or "")
        except OSError:
            pass
        return ""

    def _read_pid(self, d: str) -> Tuple[int, str]:
        try:
            with open(os.path.join(d, "pid")) as f:
                pid, lstart = f.read().split("\n", 1)
            return int(pid), lstart.strip()
        except (OSError, ValueError):
            return 0, ""

    def _args(self, choice: Any, session: Optional[SessionRef], terminal: bool = False) -> List[str]:
        o = dict(choice.options or {})
        if o.get("permission_mode") and "mode" not in o:
            try:
                o = apply_permission_mode_options("agy", o, str(o.get("permission_mode") or ""))
            except ValueError:
                pass
        args = [] if terminal else ["--input-format", "stream-json", "--output-format", "stream-json"]
        if session and session.session_id:
            args += ["--conversation", session.session_id]
        model, effort = choice.model or "", choice.effort or ""
        base, _, suffix = model.rpartition("-")
        if suffix in EFFORTS:  # the id carries its effort: never with --effort
            if effort in EFFORTS:
                model = f"{base}-{effort}"
            args += ["--model", model]
        elif model.lower() in _AGY_VARIANT_STEMS and effort in EFFORTS:
            args += ["--model", f"{model}-{effort}"]
        else:
            if model:
                args += ["--model", model]
            if effort:
                args += ["--effort", effort]
        args += ["--mode", str(o.get("mode") or "accept-edits")]
        if o.get("sandbox"):
            args.append("--sandbox")
        if o.get("dangerously_skip_permissions"):
            args.append("--dangerously-skip-permissions")
        for d in _list(o.get("add_dirs")):
            args += ["--add-dir", os.path.expanduser(d)]
        return args + _list(o.get("extra_args"))

    def _alive_now(self) -> bool:
        if self.popen is not None:
            return self.popen.poll() is None
        return _alive(self.pid, self.lstart)

    # ------------------------------------------------------------------ input

    def _system_was_sent(self) -> bool:
        try:
            sent = Path(self.out_path).with_suffix(".system.sha256").read_text()
        except FileNotFoundError:
            return False
        return sent == hashlib.sha256(self.system.encode()).hexdigest()

    def reload_system_prompt(self, system_prompt: str) -> bool:
        """Dynamically reload active-skill instructions on AGY via plugin `rules/AGENTS.md` without restart (`SC-8`)."""
        self.system = system_prompt
        if self.spec is not None:
            self.spec.system_prompt = system_prompt
        if self.need_system:
            return True
        hr = self.hook_root or (Path(self.out_path).with_suffix(".insert") if self.out_path else None)
        if hr is not None and hr.is_dir():
            plugin_dir = hr / ".agents" / "plugins" / "orch"
            rules_dir = plugin_dir / "rules"
            rules_dir.mkdir(parents=True, exist_ok=True)
            if not (plugin_dir / "plugin.json").is_file():
                self._write_private_json(plugin_dir / "plugin.json", {"name": "orch"})
            (rules_dir / "AGENTS.md").write_text(system_prompt or "", encoding="utf-8")
            (hr / "AGENTS.md").write_text(system_prompt or "", encoding="utf-8")
        return True

    def reset_session(self) -> bool:
        self._compact_queued = False
        self._send_next_queue.clear()
        self.context_usage_pct = None
        if self.hook_root and (self.hook_root / "steer-queue.json").is_file():
            self._write_private_json(self.hook_root / "steer-queue.json", {"items": []})
        self.stop()
        return True

    def _enqueue_steer_file(self, message_id: str, text: str) -> None:
        hr = self.hook_root or (Path(self.out_path).with_suffix(".insert") if self.out_path else None)
        if hr is None:
            raise AdapterError("AGY insert hook directory is not initialized", ErrorClass.OTHER)
        q_path = hr / "steer-queue.json"
        try:
            current = json.loads(q_path.read_text(encoding="utf-8")) if q_path.is_file() else {}
        except (OSError, ValueError):
            current = {}
        items = list(current.get("items") or []) if isinstance(current.get("items"), list) else []
        if not any(isinstance(r, dict) and r.get("id") == message_id for r in items):
            items.append({"id": message_id, "text": text, "pid": self.pid, "at": self.clock.now()})
        self._write_private_json(q_path, {"items": items})

    def _poll_steer_receipts(self) -> List[AgentEvent]:
        hr = self.hook_root or (Path(self.out_path).with_suffix(".insert") if self.out_path else None)
        if hr is None:
            return []
        r_path = hr / "steer-receipts.jsonl"
        try:
            with open(r_path, "rb") as f:
                f.seek(self._receipt_off)
                data = f.read()
        except OSError:
            return []
        nl = data.rfind(b"\n")
        if nl < 0:
            return []
        data = data[: nl + 1]
        self._receipt_off += len(data)
        out: List[AgentEvent] = []
        now = self.clock.now()
        for raw in data.splitlines():
            try:
                rec = json.loads(raw.decode("utf-8", "replace"))
            except ValueError:
                continue
            mid = str((rec or {}).get("id") or "").strip() if isinstance(rec, dict) else ""
            if not mid or mid in self._claimed_emitted:
                continue
            self._claimed_emitted.add(mid)
            self.taken.add(mid)
            self._delivery[mid] = {
                "delivery_target": "steer",
                "receipt": "claimed_mid_turn",
                "label": "Steered into current turn",
            }
            out.append(Received(agent=self.agent, at=now, stream=self.stream, pos="",
                                uid=f"steer-claim:{mid}", message_id=mid, taken=True))
        return out

    def _after_turn_or_compact(self) -> None:
        hr = self.hook_root or (Path(self.out_path).with_suffix(".insert") if self.out_path else None)
        if hr is not None and (hr / "steer-queue.json").is_file():
            q_path = hr / "steer-queue.json"
            try:
                current = json.loads(q_path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                current = {}
            items = list(current.get("items") or []) if isinstance(current.get("items"), list) else []
            if items:
                self._write_private_json(q_path, {"items": []})
                fallbacks: List[Tuple[str, str]] = []
                for row in items:
                    if not isinstance(row, dict):
                        continue
                    mid = str(row.get("id") or "").strip()
                    text = str(row.get("text") or "")
                    if not mid or not text or mid in self._claimed_emitted:
                        continue
                    claim = hr / f"claim-{mid}"
                    try:
                        with claim.open("x") as f:
                            f.write("fallback")
                        claimed_fallback = True
                    except FileExistsError:
                        claimed_fallback = False
                    except OSError:
                        claimed_fallback = True
                    if claimed_fallback:
                        self._delivery[mid] = {
                            "delivery_target": "send_next",
                            "receipt": "fallback_next_turn",
                            "label": "Waiting for next user turn",
                        }
                        fallbacks.append((mid, text))
                if fallbacks:
                    self._send_next_queue = fallbacks + self._send_next_queue

        if not self.joined or self.fifo_in is None or not self._alive_now():
            return
        if self._compact_queued and not self.compacting and not self.turn_open and not self.queue:
            self._compact_queued = False
            if self.compact():
                return
        if not self.compacting and not self.turn_open and not self.queue and self._send_next_queue:
            next_mid, next_text = self._send_next_queue.pop(0)
            self._dispatch_input(next_mid, next_text)
            self._delivery[next_mid] = {
                "delivery_target": "send_next",
                "receipt": "sent",
                "label": "Delivered on next user turn",
            }

    def _dispatch_input(self, message_id: str, text: str) -> None:
        if self.need_system:  # no system-prompt flag: it goes in front of the first message
            text = f"<system_instructions>\n{self.system}\n</system_instructions>\n\n{text}"
        self._write(text)
        if self.need_system:
            self.need_system = False
            try:
                Path(self.out_path).with_suffix(".system.sha256").write_text(hashlib.sha256(self.system.encode()).hexdigest())
            except OSError as exc:
                logging.getLogger(__name__).warning("Could not record the AGY prompt for %s: %s", self.agent, exc)
        self.queue.append(message_id)

    def send(self, message_id: str, text: str, *, delivery: str = "") -> None:
        req = (delivery or "").strip().lower()
        if req not in ("", "steer", "send_next"):
            raise AdapterError(f"unsupported delivery mode: {delivery!r}", ErrorClass.OTHER)
        self._delivery[message_id] = describe_delivery_target(
            self.backend, self.caps, req, turn_running=self.turn_open
        )
        if self.turn_open and req == "steer" and (self.hook_root or self.out_path):
            self._enqueue_steer_file(message_id, text)
            return
        if self.turn_open and req == "send_next":
            self._send_next_queue.append((message_id, text))
            return
        self._dispatch_input(message_id, text)

    write_timeout: float = 20.0

    def _write(self, text: str) -> None:
        if not self.joined or self.fifo_in is None:
            raise AdapterError("not connected")
        if self.stopping:
            raise ProcessNotRunning("the CLI is stopping")
        if not self._alive_now():
            raise ProcessNotRunning("the CLI is not running")
        line = json.dumps({"event": "user", "message": {"role": "user", "content": [{"type": "text", "text": text}]}})
        data = memoryview((line + "\n").encode("utf-8"))
        try:
            os.set_blocking(self.fifo_in, False)
        except OSError:
            pass
        deadline = time.monotonic() + self.write_timeout
        while data:
            try:
                written = os.write(self.fifo_in, data)
                if written <= 0:
                    raise AdapterError("input pipe closed", ErrorClass.TRANSIENT)
                data = data[written:]
            except BlockingIOError:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not self._alive_now():
                    raise AdapterError("the CLI does not read its input", ErrorClass.TRANSIENT)
                select.select([], [self.fifo_in], [], min(0.5, remaining))
            except OSError as e:
                raise AdapterError(str(e), ErrorClass.TRANSIENT)

    def arrived(self, message_id: str) -> Optional[bool]:
        """Taken in, or waiting in the CLI's own queue while it runs: True. In the queue of a process that died: False.
        A message of an earlier process (after a reconnect): cannot tell."""
        if message_id in self.taken or message_id in self._claimed_emitted:
            return True
        if message_id in self.queue or any(m == message_id for m, _ in self._send_next_queue):
            return self._alive_now()
        return None

    def compact(self) -> bool:
        """`/compact` as a message (probe P6): agy writes a checkpoint and answers with an empty result."""
        if self.need_system or self.compacting or self.turn_open or self.queue:
            return False  # nothing said yet, or not idle
        try:
            self._write("/compact")
        except AdapterError:
            return False
        self.queue.append(COMPACT)
        return True

    def schedule_compact(self) -> str:
        if self.need_system:
            return ""
        if not self.compacting and not self.turn_open and not self.queue:
            return "started" if self.compact() else ""
        self._compact_queued = True
        return "scheduled"

    @staticmethod
    def _is_in_process_scheduled_job(job: Job) -> bool:
        return (job.command or "").strip().startswith(("Cron:", "Timer:", "Schedule:"))

    def interrupt_turn(self, turn_id: str) -> bool:
        """Stop the active AGY turn by signalling the process group; the conversation stays resumable via `--conversation`."""
        if not (self.joined and self.pid and self._alive_now() and self.turn_open and not self.compacting):
            return False
        same_stream = bool(self.stream and turn_id.startswith(f"{self.stream}:"))
        if not turn_id or (self.turn_token != turn_id and not same_stream):
            return False
        if any(
            j.state == JobState.RUNNING and not self._is_in_process_scheduled_job(j)
            for j in self.job_map.values()
        ):
            raise AdapterError("Cannot interrupt AGY turn while a local background job is running; stop the job first.")
        self.stopping = True
        try:
            os.killpg(self.pid, signal.SIGTERM)
        except OSError:
            try:
                os.kill(self.pid, signal.SIGTERM)
            except OSError:
                return False
        return True

    def _unlink_fifo(self, path: str = "") -> None:
        target = path or self.fifo_path
        if not target:
            return
        d = os.path.dirname(target)
        cur_pid, cur_lstart = self._read_pid(d)
        if cur_pid and _alive(cur_pid, cur_lstart):
            return
        try:
            if stat.S_ISFIFO(os.lstat(target).st_mode):
                os.unlink(target)
        except OSError:
            pass

    def stop(self) -> None:
        self.stopping = True
        if self.pid:
            _kill_group(self.pid, self.popen)
        self._close_input()
        self._unlink_fifo()

    def detach(self) -> None:
        self.joined = False
        self._close_input()

    def _close_input(self) -> None:
        if self.fifo_in is not None:
            os.close(self.fifo_in)
            self.fifo_in = None

    # ------------------------------------------------------------------ output

    def events(self) -> Iterator[AgentEvent]:
        if not self.joined or not self.out_path:
            return
        yield from self._poll_steer_receipts()
        alive = self._alive_now()  # checked before reading: whatever it wrote is in the file
        try:
            with open(self.out_path, "rb") as f:
                f.seek(self.off)
                data = f.read()
        except OSError:
            data = b""
        pos = self.off
        for raw in data.splitlines(keepends=True):
            if alive and not raw.endswith(b"\n"):
                break  # the process may still finish this record
            start, pos = pos, pos + len(raw)
            try:
                rec = json.loads(raw.decode("utf-8", "replace"))
            except ValueError:
                rec = None
            if isinstance(rec, dict) and self._needs_transcript(rec):
                yield from self._poll_steer_receipts()
                yield from self._transcript_events()  # a job's start and end before the step or result that follows
            self.off = pos
            parts = self._parse(rec) if isinstance(rec, dict) else []
            for i, (kind, kw) in enumerate(parts):
                last = i == len(parts) - 1
                yield kind(agent=self.agent, at=self.clock.now(), stream=self.stream,
                           pos=str(pos if last else start), uid=f"{start}:{i}", **kw)
            if isinstance(rec, dict) and rec.get("event") == "result":
                self._after_turn_or_compact()
        yield from self._poll_steer_receipts()
        yield from self._transcript_events()
        if not alive and not self.exited:
            self.exited = True
            yield from self._exit_events()

    @staticmethod
    def _needs_transcript(rec: Dict[str, Any]) -> bool:
        if rec.get("event") == "result":
            return True
        s = rec.get("step_update") or {}
        return rec.get("event") == "step_update" and s.get("state") == "DONE" and s.get("step_type") in (
            "tool", "system_message", "user_input")

    def _exit_events(self) -> Iterator[AgentEvent]:
        self._close_input()
        self._unlink_fifo()
        rc = self.popen.returncode if self.popen is not None else None
        detail = redact(_tail(self.err_path))
        now, uid = self.clock.now(), f"exit:{self.pid}"
        failed = self.turn_open and not self.stopping
        interrupted = False
        if self.turn_open:
            self.turn_open = False
            self.turn_token = ""
            if self.stopping:
                yield TurnEnded(self.agent, now, self.stream, "", uid + ":turn", status=TurnStatus.STOPPED,
                                meta={"interrupted": True})
            else:
                error = classify_error(detail)
                interrupted = error in (ErrorClass.TRANSIENT, ErrorClass.OTHER)
                yield TurnEnded(self.agent, now, self.stream, "", uid + ":turn", status=TurnStatus.ERROR,
                                error=error, detail=detail, meta={"cli_exit": interrupted})
        yield ProcessExited(self.agent, now, self.stream, "", uid, exit_code=rc, detail=detail,
                            asked=self.stopping, reported=failed, interrupted_turn=interrupted)

    def _parse(self, rec: Dict[str, Any]) -> List[Tuple[type, Dict[str, Any]]]:
        ev = rec.get("event")
        now = self.clock.now()
        if ev == "init":
            init = rec.get("init") or {}
            conv = str(rec.get("conversation_id") or init.get("conversation_id") or "")
            out: List[Tuple[type, Dict[str, Any]]] = []
            if init.get("model"):
                out.append((ModelReported, {"model": str(init["model"])}))
            if conv:
                self.conv = conv
                if self.want and conv != self.want:  # an unknown id silently starts a new conversation
                    out.append((SessionChanged, {"session_id": conv, "change": SessionChange.LOST,
                                                 "detail": f"conversation {self.want} not found"}))
                else:
                    change = SessionChange.RESUMED if self.want else SessionChange.NEW
                    out.append((SessionChanged, {"session_id": conv, "change": change}))
            return out
        if ev == "step_update":
            return self._parse_step(rec.get("step_update") or {}, now)
        if ev == "result":
            r = rec.get("result") or {}
            conv = str(r.get("conversation_id") or self.conv)
            if self.compacting:
                self.compacting = False
                change = SessionChange.COMPACTED if r.get("status") == "SUCCESS" else SessionChange.COMPACT_FAILED
                if change == SessionChange.COMPACTED:
                    self.context_usage_pct = None
                    self.context_tokens_used = 0
                    self._last_step_usage = None
                return [(SessionChanged, {"session_id": conv, "change": change})]
            self.turn_open = False
            self.turn_token = ""
            meta = {k: r[k] for k in ("usage", "num_turns", "duration_seconds") if k in r}
            pct = self._extract_context_usage_pct(r)
            if pct is not None:
                self.context_usage_pct = pct
                meta["context_usage_pct"] = pct
                if self.context_tokens_used > 0:
                    meta["context_tokens_used"] = self.context_tokens_used
                if self.context_window > 0:
                    meta["context_window"] = self.context_window
            text = str(r.get("response") or "")
            if r.get("status") == "SUCCESS":
                denied_names: Set[str] = set(self._step_denied_tools)
                self._step_denied_tools.clear()
                if r.get("denied_actions"):
                    for d in r["denied_actions"]:
                        if isinstance(d, dict):
                            n = d.get("action")
                            if isinstance(n, str) and re.fullmatch(r"[\w.-]{1,80}", n):
                                denied_names.add(n)
                    if not denied_names:
                        denied_names.add("tool action")
                if denied_names:
                    meta["denied_tools"] = sorted(denied_names)
                return [(TurnEnded, {"text": text, "status": TurnStatus.OK, "session_id": conv, "meta": meta})]
            err = str(r.get("error") or "")
            if self.stopping or r.get("finished_reason") == "interrupted" or "context canceled" in err:
                if self.stopping or r.get("finished_reason") == "interrupted":
                    meta["interrupted"] = True
                return [(TurnEnded, {"text": text, "status": TurnStatus.STOPPED, "session_id": conv, "meta": meta})]
            if self.want and not self.conv and err == f'conversation "{self.want}" not found':
                return [(SessionChanged, {"session_id": self.want, "change": SessionChange.LOST,
                                          "detail": redact(err)})]
            # agy looks the model up in a list it fetches from the provider; when that fetch times out it says the
            # model is unknown, so the same model may well answer on a retry
            unknown_model = "not recognized as a known model" in err
            return [(TurnEnded, {"text": text, "status": TurnStatus.ERROR,
                                 "error": ErrorClass.TRANSIENT if unknown_model else classify_error(err),
                                 "detail": redact(err), "session_id": conv, "meta": meta})]
        return []

    def _extract_context_usage_pct(self, r: Dict[str, Any]) -> Optional[float]:
        if isinstance(r.get("context_usage_pct"), (int, float)):
            val = float(r["context_usage_pct"])
            if 0.0 <= val <= 100.0:
                return round(val, 2)
        usage = r.get("usage") if isinstance(r.get("usage"), dict) else {}
        ratio = usage.get("context_usage_ratio")
        if isinstance(ratio, (int, float)) and not isinstance(ratio, bool):
            pct = float(ratio) * 100.0 if float(ratio) <= 1.0 else float(ratio)
            return round(max(0.0, min(100.0, pct)), 2)
        opts = (self.spec.choice.options or {}) if self.spec else {}
        win = opts.get("context_window")
        # agy's result.usage is cumulative over the conversation lifetime, not the active window;
        # use the latest agent_response step_update usage instead.
        step_usage = self._last_step_usage
        if not isinstance(win, (int, float)) or win <= 0 or not step_usage:
            return None
        used = sum(
            int(step_usage.get(k) or 0)
            for k in ("input_tokens", "cache_read_tokens", "output_tokens")
            if isinstance(step_usage.get(k), (int, float)) and not isinstance(step_usage.get(k), bool)
        )
        if used <= 0:
            return None
        self.context_tokens_used = int(used)
        self.context_window = int(win)
        return round(max(0.0, min(100.0, (float(used) / float(win)) * 100.0)), 2)

    def _parse_step(self, s: Dict[str, Any], now: float) -> List[Tuple[type, Dict[str, Any]]]:
        kind, state, idx = s.get("step_type"), s.get("state"), str(s.get("step_index", ""))
        if kind == "user_input" and state == "DONE":  # the message is taken in: a turn starts
            mid = self.queue.popleft() if self.queue else ""
            if mid == COMPACT:
                self.compacting = True
                return []
            self.turn_open = True
            self.turn_token = f"{self.stream}:{idx or self.off}"
            self._step_denied_tools.clear()
            if mid:
                self.taken.add(mid)
            return [(TurnStarted, {"message_ids": (mid,) if mid else (), "cli_turn_id": self.turn_token})]
        if self.compacting:
            return []
        if kind == "agent_response":
            if isinstance(s.get("usage"), dict) and s["usage"]:
                self._last_step_usage = s["usage"]
            if s.get("text_delta"):
                return [(Text, {"text": str(s["text_delta"]), "block_id": idx})]
            return []
        if kind == "tool":
            name, info = str(s.get("tool_name", "")), s.get("tool_info") or {}
            if state == "ACTIVE":
                args = info.get("parameters")
                call = name + "\n" + json.dumps(args, ensure_ascii=False, indent=2) if args is not None else ""
                if name == "run_command":
                    self.tool_cmd[idx] = str((info.get("parameters") or {}).get("CommandLine") or "")
                if idx in self.step_job:  # the transcript was read first: it is a job already, no tool
                    return []
                return [(ToolStart, {"tool_id": idx, "label": _command_line(name, info), "call": call})]
            if state == "DONE":
                output = str(info.get("output") or "")
                self.tool_done[idx] = output
                jid = self.step_job.get(idx)
                if jid:  # a background job's step: it ends with its command (its ToolEnd came at its start)
                    return self._job_end(jid, _exit_code(output), now)
                out: List[Tuple[type, Dict[str, Any]]] = [(ToolEnd, {"tool_id": idx})]
                m = re.search(re.escape(self.conv) + r"/task-\d+", output) if self.conv else None
                if name == "run_command" and m:  # agy 1.5.8: the task id is in the tool's result
                    job = self._job(m.group(0), _command_line(name, info), now,
                                    str((info.get("parameters") or {}).get("CommandLine") or ""))
                    out.insert(0, (JobStarted, {"job": job}))
                return out
            if state == "ERROR":
                err_msg = str(s.get("error") or info.get("error") or info.get("output") or "")
                if "permission check failed" in err_msg.lower() or "denied permission" in err_msg.lower():
                    label = name if re.fullmatch(r"[\w./-]{1,80}", name) else "tool action"
                    self._step_denied_tools.add(label)
                return [(ToolEnd, {"tool_id": idx})]
            return []
        if kind == "system_message" and state == "DONE" and not self._transcript_path():
            # agy 1.5.8 without a transcript: a job's end, told to the running turn; the oldest running one
            running = sorted((j for j in self.job_map.values() if j.state == JobState.RUNNING), key=lambda j: j.started)
            if running:
                return self._job_end(running[0].id, None, now)
        return []

    # ------------------------------------------------------------------ jobs

    def _job(self, task: str, label: str, now: float, command: str) -> Job:
        job = Job(id=job_id(self.agent, task), agent=self.agent, label=label, started=now, command=command)
        self.job_map[job.id] = job
        return job

    def _job_end(self, jid: str, code: Optional[int], now: float) -> List[Tuple[type, Dict[str, Any]]]:
        job = self.job_map.get(jid)
        if job is None or job.state != JobState.RUNNING:
            return []
        self.job_map[jid] = replace(job, state=JobState.ENDED, ended=now, exit_code=code)
        # agy keeps the turn open for its jobs and tells it the end (the store ignores JobNoticed with no turn open)
        return [(JobEnded, {"job_id": jid, "exit_code": code}), (JobNoticed, {"job_id": jid})]

    def _transcript_path(self, conv: str = "", full: bool = True) -> str:
        conv = conv or self.conv
        if not conv:
            return ""
        path = os.path.join(os.path.expanduser(self.brain), conv, ".system_generated", "logs",
                            "transcript_full.jsonl" if full else "transcript.jsonl")
        return path if os.path.exists(path) else ""

    def _transcript_events(self) -> Iterator[AgentEvent]:
        """New steps of agy's transcript that start or end a job of this process."""
        path = self._transcript_path()
        if not path or not self.agent:
            return
        try:
            with open(path, "rb") as f:
                f.seek(self.tr_off)
                data = f.read()
        except OSError:
            return
        for raw in data.split(b"\n")[:-1]:
            self.tr_off += len(raw) + 1
            try:
                step = json.loads(raw.decode("utf-8", "replace"))
            except ValueError:
                continue
            if not isinstance(step, dict) or _epoch(step.get("created_at")) < self.tr_since:
                continue
            idx, content = str(step.get("step_index", "")), str(step.get("content") or "")
            parts: List[Tuple[type, Dict[str, Any]]] = []
            now = self.clock.now()
            started = _BG_TASK.search(content) if step.get("type") == "GENERIC" else None
            ended = _TASK_END.search(content) if step.get("type") == "SYSTEM_MESSAGE" else None
            cancelled = _CANCELLED.search(content) if step.get("type") == "GENERIC" else None
            if step.get("type") == "USER_INPUT" and step.get("source") == "SYSTEM_SDK":
                match = re.match(r"<USER_REQUEST>\s*\[Orch message ([a-zA-Z0-9_-]+)\]\n", content)
                if match and match[1] not in self._claimed_emitted \
                        and (Path(self.out_path).with_suffix(".insert") / ("claim-" + match[1])).is_file():
                    self._claimed_emitted.add(match[1])
                    self.taken.add(match[1])
                    parts.append((Received, {"message_id": match[1], "taken": True}))
            if started and job_id(self.agent, started.group(1)) not in self.job_map:
                descr = _DESCR.search(content)
                command = self.tool_cmd.get(idx) or (descr.group(1).strip() if descr else "")
                job = self._job(started.group(1), (command or "run_command")[:160], now, command)
                self.step_job[idx] = job.id
                parts = [(JobStarted, {"job": job}), (ToolEnd, {"tool_id": idx})]
                if idx in self.tool_done:  # the stream already said the command ended
                    parts += self._job_end(job.id, _exit_code(self.tool_done[idx]), now)
            elif ended:
                parts = self._job_end(job_id(self.agent, ended.group(1)), _exit_code(content), now)
            elif cancelled:
                parts = self._job_end(job_id(self.agent, cancelled.group(1)), None, now)
            for i, (kind, kw) in enumerate(parts):
                yield kind(agent=self.agent, at=now, stream="tr-" + self.conv, pos="", uid=f"{idx}:{i}", **kw)

    def jobs(self) -> List[Job]:  # type: ignore[override]
        return [replace(j) for j in self.job_map.values()]

    def stop_job(self, job_id_: str) -> bool:
        """End the job's shell (`<shell> -c <command>` or exec'd `<command>`, a child of agy leading its own group); agy tells the turn."""
        job = self.job_map.get(job_id_)
        if job is None:
            raise AdapterError("job is no longer tracked by the current agy process (it may belong to an earlier session)")
        if job.state != JobState.RUNNING:
            return True
        if not self._alive_now():
            raise AdapterError("agy process is not running")
        cmd = (job.command or "").strip()
        if not cmd:
            raise AdapterError("job has no shell command to terminate")
        if cmd.startswith(("Cron:", "Timer:", "Schedule:")):
            raise AdapterError(
                "in-process agy scheduled task cannot be killed by OS signal; ask the agent to cancel it with manage_task"
            )
        prefix = cmd[:-1] if cmd.endswith("…") and len(cmd) > 16 else ""

        def matches(proc: str) -> bool:
            for candidate in (proc, proc.replace("\\012", "\n").replace("\\015", "\r").replace("\\011", "\t")):
                if candidate.endswith(" -c " + job.command) or candidate.strip() == cmd:
                    return True
                if prefix:
                    if " -c " in candidate and candidate.split(" -c ", 1)[1].startswith(prefix):
                        return True
                    if candidate.lstrip().startswith(prefix):
                        return True
            return False

        shells = [
            r for r in _ps()
            if r[1] == self.pid and r[0] == r[2] and matches(r[3])
        ]
        if len(shells) == 0:
            raise AdapterError("no matching shell process found for this job")
        if len(shells) > 1:
            raise AdapterError("multiple matching shell processes found; refusing to kill ambiguously")
        try:
            os.killpg(shells[0][0], signal.SIGTERM)
        except OSError as exc:
            raise AdapterError(f"failed to signal job process: {exc}") from exc
        return True

    # ------------------------------------------------------------------ terminal, history, models

    def terminal_command(self, spec: AgentSpec, session: SessionRef) -> List[str]:
        """Interactive agy on the conversation; Orch's process closes first (one process per conversation)."""
        return [str(spec.choice.options.get("executable") or "agy")] + self._args(spec.choice, session, True)

    def transcript(self, session: SessionRef, since: float) -> Optional[List[Said]]:
        """The user's lines and the agent's replies after `since`, from agy's transcript (seconds only)."""
        path = self._transcript_path(session.session_id, full=False)
        said: List[Said] = []
        try:
            with open(path, encoding="utf-8", errors="replace") as f:
                lines = f.readlines()
        except OSError:
            return None
        for line in lines:
            try:
                step = json.loads(line)
            except ValueError:
                continue
            if not isinstance(step, dict):
                continue
            at, content = _epoch(step.get("created_at")), str(step.get("content") or "")
            if at + 1 <= since or not content.strip():
                continue
            if step.get("type") == "USER_INPUT" and step.get("source") == "USER_EXPLICIT":
                m = _REQUEST.search(content)
                text = _SYSTEM.sub("", m.group(1) if m else content).strip()
                if text and text != "/compact":
                    said.append(Said(USER, text, at))
            elif step.get("type") == "PLANNER_RESPONSE" and step.get("source") == "MODEL":
                said.append(Said(self.agent, content.strip(), at))
        return said

    def catalog(self) -> List[ModelInfo]:
        """`agy models`: one "<id>\\t<name>" per line after a "Fetching..." line. The id carries the effort."""
        try:
            out = subprocess.run([self.exe, "models"], capture_output=True, text=True, timeout=30).stdout
        except (OSError, subprocess.SubprocessError):
            return []
        return models_from(out)


def models_from(text: str) -> List[ModelInfo]:
    out = []
    for line in text.splitlines():
        mid, tab, label = line.partition("\t")
        mid = mid.strip()
        if not tab or not mid or " " in mid:
            continue
        out.append(ModelInfo(mid, backend="agy", model=mid, label=label.strip() or mid))
    return out
