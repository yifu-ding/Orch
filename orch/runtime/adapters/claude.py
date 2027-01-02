"""Adapters for Claude Code, Qoder and Qwen Code: one open CLI each (docs/redesign.md 3.2, docs/probes/).

The CLI runs with stream-json input and output. Its stdin is a named pipe opened read-write, its output goes to a
file, so Orch can close and come back: the process keeps running, a new Orch reads the file from the saved position.
Files are in `<run_dir>/cli/<agent>/`: `in-N.fifo`, `out-N.jsonl`, `err-N.txt` (one set per start), `pid.json` (what
start() found or left), `sent.jsonl` (the journal of messages written to the pipe).

Claude gives every message back by uuid (`command_lifecycle`, the replay echo): the message id is part of the uuid.
Qoder replays the text only (matched by text against the journal); Qwen replays nothing and emits system/init
for each turn. Qwen does not wake itself after a job and writes no job event: its jobs are read from its status files.
"""
from __future__ import annotations

import glob
import hashlib
import json
import os
import re
import select
import shlex
import signal
import stat
import subprocess
import sys
import time
import uuid as uuidlib
from dataclasses import replace
from datetime import datetime
from functools import lru_cache
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional, Set, Tuple

from ..contracts import (AgentEvent, AgentSpec, Caps, Discarded, ErrorClass, Job, JobEnded, JobNoticed, JobStarted,
                         JobState, ModelInfo, ModelReported, ProcRef, ProcessExited, Received, Said, SessionChange,
                         SessionChanged, SessionRef, Text, ToolEnd, ToolStart, TurnEnded, TurnStarted, TurnStatus,
                         USER)
from ..mcp_server import build_client_config, extract_spec_mcp
from .base import AdapterError, BaseAdapter, ProcessNotRunning, classify_error, describe_delivery_target, job_id

BASH_LIMIT_MS = "86400000"  # Claude ends a background job at 30 minutes (2 hours at most) unless both are raised
NO_BACKGROUND = ("Bash(nohup *)", "Bash(setsid *)", "Bash(disown *)")  # avoid Bash(*&) / Bash(* & *) glob false-positives on && and 2>&1
COMPACT_ID = "xc0aac0aac0aa"  # the id of our own /compact line: never reported as a message

_ID = re.compile(r"x[0-9a-f]{12}")
_MARK = "6f726368"  # "orch"
_UUID = re.compile(_MARK + r"-([0-9a-f]{4})-4([0-9a-f]{3})-8([0-9a-f]{3})-([0-9a-f]{2})0{10}")
_LIMIT = re.compile(
    r"hit your .{0,40}limit|usage[\s_-]*limit|rate[\s_-]*limit|limit reached|"
    r"5[\s-]*hour.{0,30}(?:limit|quota|cap)|retry[\s_-]*limit|exceeded retry limit|"
    r"too many requests|resource[\s_-]*exhausted|"
    r"5\s*小时.{0,20}(?:额度|限制|上限)|(?:额度|配额)(?:已满|用尽|已用完|不足|超限|达到上限)|"
    r"请求过于频繁|频率超限|限流",
    re.I,
)
_LOST = re.compile(r"No conversation found|Invalid session identifier|No saved session found", re.I)
_NETWORK = re.compile(r"ECONN\w*|ETIMEDOUT|ENOTFOUND|unable to connect", re.I)
_EXIT_CODE = re.compile(r"exit(?:ed with)? code (-?\d+)")
_TASK_ID = re.compile(r"<task-id>([^<]+)</task-id>")


def to_uuid(message_id: str) -> str:
    """A message id (x + 12 hex digits) as a UUID that reads back with from_uuid."""
    h = message_id[1:]
    return f"{_MARK}-{h[:4]}-4{h[4:7]}-8{h[7:10]}-{h[10:]}0000000000"


def from_uuid(value: Any) -> str:
    m = _UUID.fullmatch(value) if isinstance(value, str) else None
    return "x" + "".join(m.groups()) if m else ""


@lru_cache(maxsize=1)
def _linux_boot_time() -> int:
    with open("/proc/stat", "rb") as f:
        for line in f:
            if line.startswith(b"btime "):
                return int(line.split()[1])
    raise OSError("missing boot time in /proc/stat")


def _ps(pid: int) -> Optional[Tuple[float, str]]:
    """(start time, state) of a process, or None."""
    if sys.platform.startswith("linux") and os.path.isdir("/proc/self"):
        try:
            with open(f"/proc/{pid}/stat", "rb") as f:
                # The command in parentheses can contain spaces and closing parentheses.
                fields = f.read().rsplit(b") ", 1)[1].split()
        except (FileNotFoundError, ProcessLookupError):
            return None
        started = _linux_boot_time() + int(fields[19]) / os.sysconf("SC_CLK_TCK")
        return started, fields[0].decode("ascii")
    try:
        out = subprocess.run(["ps", "-o", "lstart=,stat=", "-p", str(pid)], capture_output=True, text=True, timeout=10,
                             env={**os.environ, "LC_ALL": "C"}).stdout.split()
        return time.mktime(time.strptime(" ".join(out[:5]), "%a %b %d %H:%M:%S %Y")), out[5]
    except (OSError, subprocess.SubprocessError, ValueError, IndexError):
        return None


def _running(pid: int, started: float) -> bool:
    """The process with this pid and start time lives (not a zombie, not a later process with the same pid)."""
    info = _ps(pid) if pid > 0 else None
    return bool(info) and not info[1].startswith("Z") and (not started or abs(info[0] - started) < 3)


def surviving_shell_jobs(sessions: List[str], missing: List[Job]) -> List[Job]:
    """A Claude shell can outlive its CLI. Match an open output stream to a known session and task."""
    remaining = {f"{sid}/tasks/{j.id.split('/', 1)[-1]}.output": j for sid in sessions if sid for j in missing}
    if not remaining:
        return []
    found: Dict[str, Job] = {}
    try:
        pids = os.listdir("/proc")
    except OSError:
        return []
    for pid in pids:
        if not pid.isdecimal():
            continue
        for fd in ("1", "2"):
            descriptor = f"/proc/{pid}/fd/{fd}"
            try:
                path = os.readlink(descriptor)
            except OSError:
                continue
            job = remaining.get("/".join(path.rsplit("/", 3)[-3:]))
            if job is None or job.id in found:
                continue
            try:
                modified = os.stat(descriptor).st_mtime
            except OSError:
                continue  # process exited during the check
            found[job.id] = replace(job, state=JobState.RUNNING, ended=0.0, exit_code=None,
                                    last_progress=max(job.last_progress, modified))
        if len(found) == len(missing):
            break
    return list(found.values())


def _descendants(pid: int) -> Set[int]:
    try:
        rows = subprocess.run(["ps", "-A", "-o", "pid=,ppid="], capture_output=True, text=True, timeout=10).stdout
    except (OSError, subprocess.SubprocessError):
        return set()
    kids: Dict[int, List[int]] = {}
    for line in rows.splitlines():
        try:
            a, b = (int(x) for x in line.split())
        except ValueError:
            continue
        kids.setdefault(b, []).append(a)
    found, todo = set(), [pid]
    while todo:
        for k in kids.get(todo.pop(), []):
            if k not in found:
                found.add(k)
                todo.append(k)
    return found


def _group(pid: int) -> int:
    try:
        return os.getpgid(pid)
    except OSError:
        return 0


def _text_of(blocks: List[Any]) -> str:
    return "".join(str(b.get("text", "")) for b in blocks if isinstance(b, dict) and b.get("type") == "text")


def _blocks(content: Any) -> List[Any]:
    return [{"type": "text", "text": content}] if isinstance(content, str) else (content if isinstance(content, list) else [])


def _label(block: Dict[str, Any]) -> str:
    i = block.get("input") if isinstance(block.get("input"), dict) else {}
    detail = i.get("command") or i.get("file_path") or i.get("description") or i.get("pattern") or ""
    return f"{block.get('name', '')}: {detail}".strip(": ").replace("\n", " ")[:120]


def _epoch(text: Any) -> float:
    try:
        return datetime.fromisoformat(str(text).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return 0.0


def _same(a: str, b: str) -> bool:
    return " ".join(a.split()) == " ".join(b.split())


_RANK = {"try": 0, "done": 1, "queued": 2, "taken": 3, "gone": 4}


class ClaudeAdapter(BaseAdapter):
    """Claude Code. Qoder and Qwen differ only in what the class attributes and the few overridden methods say."""

    backend = "claude"
    exe = "claude"
    caps = Caps(sends_while_writing=True, reconnects=True, job_record=True, wakes_itself=True, receipts=True,
                shares_terminal=False, compacts=True, stops_jobs=False, interrupts_turn=True)
    term_grace = 8.0  # seconds the CLI has to end after SIGTERM
    roundtrip = True  # the message id comes back in the uuid
    echoes = True  # the CLI replays the messages it takes in
    stream_jobs = True  # task_* events tell about jobs
    compact_text = "/compact"
    history = "~/.claude/projects"  # where the sessions are kept, for transcript()
    efforts = ["low", "medium", "high", "xhigh", "max"]
    models = ["opus", "sonnet", "haiku"]
    PERMISSION_MODES = {
        "default": "default",
        "ask": "default",
        "plan": "plan",
        "acceptEdits": "acceptEdits",
        "accept-edits": "acceptEdits",
        "autoEdit": "acceptEdits",
        "auto": "auto",
        "fullAuto": "auto",
        "bypassPermissions": "bypassPermissions",
        "full-access": "bypassPermissions",
    }

    def __init__(self, clock: Any):
        super().__init__(clock)
        self._dir = ""
        self._agent = ""
        self._pid = 0
        self._started = 0.0
        self._popen: Optional[subprocess.Popen] = None
        self._out = ""
        self._fifo = ""
        self._stream = ""
        self._off = 0
        self._queue: List[AgentEvent] = []
        self._journal: Dict[str, Dict[str, Any]] = {}
        self._alias: Dict[str, str] = {}
        self._joined = True
        self._asked = False  # stop() was called: the end is not a failure
        self._dead_reported = False
        self._quiet = False
        self._insert_dir = ""
        self._receipt_off = 0
        self._claimed_emitted: Set[str] = set()
        self._send_next_queue: List[Tuple[str, str]] = []
        self._reload_on_next_send = False
        self._reset()

    def _reset(self) -> None:
        """What reading the output of one process builds up."""
        self._open = False  # a turn was started and not ended
        self._turn_token = ""
        self._lead = ""
        self._control_ready = self.backend == "claude"
        self._parts: List[str] = []
        self._synth: Optional[str] = None  # the error field of a synthetic (API error) message of this turn
        self._compacting = False
        self._compact_done = False
        self._lost = False  # session loss was reported
        self._asked_sid = ""
        self._sid = ""
        self._model = ""
        self._last_msg_tokens = 0
        self._bg: Set[str] = set()
        self._fg: Set[str] = set()
        self._tasks: Dict[str, Job] = {}
        self._cmds: Dict[str, str] = {}  # tool_use_id -> command
        self._stamps: Dict[str, float] = {}  # tool_use_id -> when the assistant called it
        self._ended_at: Dict[str, float] = {}
        self._qseen: Set[str] = set()  # Qwen: its jobs seen in the stream
        self._qended: Set[str] = set()  # Qwen: JobEnded reported

    # ------------------------------------------------------------------------------------------------- opening

    @staticmethod
    def _write_private_json(path: str, payload: Dict[str, Any]) -> None:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = f"{path}.tmp.{os.getpid()}"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(payload, f, ensure_ascii=False, indent=2)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
        os.replace(tmp, path)

    def _agent_dir_for(self, spec: AgentSpec) -> str:
        if self._dir:
            return self._dir
        if spec.run_dir and spec.agent:
            return os.path.join(spec.run_dir, "cli", spec.agent)
        return ""

    def _mcp_config_path(self, spec: AgentSpec) -> str:
        mcp = extract_spec_mcp(spec)
        if not mcp:
            return ""
        agent_dir = self._agent_dir_for(spec)
        if not agent_dir:
            return ""
        mcp_json = mcp.get("mcp_json")
        if not isinstance(mcp_json, dict):
            if mcp.get("url") and mcp.get("token"):
                built = build_client_config(
                    backend=self.backend,
                    url=str(mcp["url"]),
                    token=str(mcp["token"]),
                    run_dir=spec.run_dir,
                    agent=spec.agent,
                )
                mcp_json = built["mcp_json"]
            else:
                entry: Dict[str, Any] = {
                    "command": mcp["command"],
                    "args": list(mcp.get("args") or ()),
                    "env": dict(mcp.get("env") or {}),
                }
                if self.backend == "claude":
                    entry["type"] = "stdio"
                elif self.backend == "qwen":
                    entry["trust"] = True
                mcp_json = {"mcpServers": {"orch": entry}}
        path = os.path.join(agent_dir, "orch-mcp.json")
        self._write_private_json(path, mcp_json)
        return path

    def _steer_hook_command(self, target_dir: str) -> str:
        hook_script = str(Path(__file__).with_name("steer_hook.py").resolve())
        return shlex.join([os.path.abspath(sys.executable), hook_script, target_dir, self.backend])

    def _steer_hooks_payload(self, target_dir: str) -> Dict[str, Any]:
        cmd = self._steer_hook_command(target_dir)
        matcher_entry = [{"hooks": [{"type": "command", "command": cmd, "timeout": 5}]}]
        return {
            "PostToolUse": matcher_entry,
            "PostToolUseFailure": copy.deepcopy(matcher_entry) if "copy" in globals() else [
                {"hooks": [{"type": "command", "command": cmd, "timeout": 5}]}
            ],
        }

    @staticmethod
    def _spec_digest(spec: AgentSpec) -> str:
        mcp = extract_spec_mcp(spec)
        o = spec.choice.options or {}
        blob = json.dumps(
            {
                "system_prompt": spec.system_prompt or "",
                "model": spec.choice.model or "",
                "effort": spec.choice.effort or "",
                "permission_mode": str(o.get("permission_mode") or ""),
                "approval_mode": str(o.get("approval_mode") or ""),
                "mcp_url": mcp.get("url", ""),
                "mcp_token": mcp.get("token", ""),
                "mcp_cmd": mcp.get("command", ""),
            },
            sort_keys=True,
        )
        return hashlib.sha256(blob.encode("utf-8")).hexdigest()

    def _args(self, spec: AgentSpec, sid: str, resume: bool, terminal: bool) -> List[str]:
        o = spec.choice.options
        mcp_path = self._mcp_config_path(spec)
        cmd = [str(o.get("executable") or self.exe)]
        if not terminal:
            cmd += ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
                    "--replay-user-messages"]
        if spec.fork_from and not resume:
            cmd += ["--resume", spec.fork_from, "--fork-session", "--session-id", sid]
        else:
            cmd += ["--resume" if resume else "--session-id", sid]
        if spec.choice.model:
            cmd += ["--model", spec.choice.model]
        if spec.choice.effort:
            cmd += ["--effort", spec.choice.effort]
        if spec.system_prompt:
            cmd += ["--system-prompt" if o.get("system_prompt_mode") == "replace" else "--append-system-prompt",
                    spec.system_prompt]
        if o.get("permission_mode"):  # only what the agent's own configuration asks for
            raw_pm = str(o["permission_mode"])
            mapped_pm = self.PERMISSION_MODES.get(raw_pm, raw_pm)
            if (self.backend == "claude" and mapped_pm == "bypassPermissions"
                    and hasattr(os, "geteuid") and os.geteuid() == 0):
                # Claude Code CLI exits with an error if `--permission-mode bypassPermissions`
                # is invoked under UID 0 (root); `auto` grants headless autonomous execution safely.
                mapped_pm = "auto"
            cmd += ["--permission-mode", mapped_pm]
        else:
            mapped_pm = ""
        allowed = self._list(o.get("allowed_tools"))
        if mcp_path and "mcp__orch__*" not in allowed:
            if allowed or mapped_pm != "bypassPermissions":
                allowed = [*allowed, "mcp__orch__*"]
        if allowed:
            cmd += ["--allowedTools", self._csv(allowed)]
        disallowed = list(NO_BACKGROUND) + ([] if terminal else ["AskUserQuestion"]) + self._list(o.get("disallowed_tools"))
        cmd += ["--disallowedTools", self._csv(disallowed)]
        for d in self._list(o.get("add_dirs")):
            cmd += ["--add-dir", os.path.expanduser(d)]
        if o.get("mcp_config"):
            cmd += ["--mcp-config", os.path.expanduser(str(o["mcp_config"]))]
        if mcp_path:
            cmd += [f"--mcp-config={mcp_path}"]
        extra = self._list(o.get("extra_args"))
        if (self.backend == "claude" and not terminal and not o.get("enable_user_hooks")
                and not any(a == "--settings" or a.startswith("--settings=") for a in extra)):
            cmd += ["--settings", '{"disableAllHooks":true}']
        return cmd + extra

    @staticmethod
    def _list(v: Any) -> List[str]:
        return [] if not v else [x.strip() for x in v.split(",") if x.strip()] if isinstance(v, str) else [str(x) for x in v]

    @classmethod
    def _csv(cls, v: Any) -> str:
        return ",".join(cls._list(v))

    def _env(self, spec: AgentSpec) -> Dict[str, str]:
        return {**os.environ, "BASH_DEFAULT_TIMEOUT_MS": BASH_LIMIT_MS, "BASH_MAX_TIMEOUT_MS": BASH_LIMIT_MS,
                **spec.choice.env}

    def start(self, spec: AgentSpec, session: Optional[SessionRef]) -> ProcRef:
        self.spec, self._agent = spec, spec.agent
        self._dir = os.path.join(spec.run_dir, "cli", spec.agent)
        os.makedirs(self._dir, exist_ok=True)
        if self._pid and self._alive():
            self.stop()
        self._drain()
        resume = session.session_id if session and session.session_id else ""
        self._load_journal()
        digest = self._spec_digest(spec)
        leftover = self._read_json(os.path.join(self._dir, "pid.json"))
        if leftover.get("pid") and _running(int(leftover["pid"]), float(leftover.get("started") or 0)):
            same_digest = not leftover.get("spec_digest") or leftover.get("spec_digest") == digest
            if resume and leftover.get("session") == resume and same_digest:
                return self._join(leftover)
            self._kill_tree(int(leftover["pid"]))
        sid = resume or str(uuidlib.uuid4())
        n = self._next_stream_num()
        out, err, fifo = (os.path.join(self._dir, f"{k}-{n:04d}.{x}") for k, x in (("out", "jsonl"), ("err", "txt"),
                                                                                    ("in", "fifo")))
        if self.backend in ("qoder", "qwen"):
            self._insert_dir = out + ".insert"
            os.makedirs(self._insert_dir, exist_ok=True)
            self._receipt_off = 0
            self._claimed_emitted = set()
            self.caps = replace(type(self).caps, inserts_while_writing=True)
        else:
            self._insert_dir = ""
        self._reload_on_next_send = False
        if os.path.exists(fifo):
            os.unlink(fifo)
        self._cleanup_stale_fifos(keep=fifo)
        os.mkfifo(fifo)
        fd = os.open(fifo, os.O_RDWR)
        try:
            with open(out, "ab") as o, open(err, "ab") as e:
                try:
                    proc = subprocess.Popen(self._args(spec, sid, bool(resume), False), cwd=spec.cwd or None,
                                            env=self._env(spec), stdin=fd, stdout=o, stderr=e, start_new_session=True)
                except FileNotFoundError as ex:
                    self._unlink_fifo(fifo)
                    if spec.cwd and ex.filename == spec.cwd:
                        raise AdapterError(f"working folder not found: {spec.cwd}", ErrorClass.OTHER)
                    raise AdapterError(f"executable not found: {ex.filename}", ErrorClass.MISSING_CLI)
                except OSError as ex:
                    self._unlink_fifo(fifo)
                    raise AdapterError(f"could not start: {ex}", ErrorClass.TRANSIENT)
        finally:
            os.close(fd)
        info = _ps(proc.pid)
        started = info[0] if info else self.clock.now()
        self._attach(out, fifo, proc.pid, started, 0, sid)
        self._popen = proc
        if self.backend == "qwen":
            # Qwen locks in direct mode if its first input is a user message.
            self._write(json.dumps({"type": "control_request", "request_id": "orch-init",
                                    "request": {"subtype": "initialize"}}))
        self._write_json(os.path.join(self._dir, "pid.json"), {"pid": proc.pid, "started": started, "session": sid,
                                                              "out": out, "fifo": fifo, "spec_digest": digest})
        self._started_event(SessionChange.RESUMED if resume else SessionChange.NEW, sid)
        return self.proc  # type: ignore[return-value]

    def _next_stream_num(self) -> int:
        """Next monotonic stream number across active and archived CLI logs."""
        highest = 0
        for folder in (self._dir, os.path.join(self._dir, "archive")):
            try:
                names = os.listdir(folder)
            except OSError:
                continue
            for name in names:
                m = re.match(r"^(?:out|err|in)-(\d+)\.", name)
                if m:
                    highest = max(highest, int(m.group(1)))
        return highest + 1

    def _join(self, meta: Dict[str, Any]) -> ProcRef:
        if self.backend in ("qoder", "qwen"):
            ins = str(meta.get("out") or "") + ".insert"
            self._insert_dir = ins if os.path.isdir(ins) else ""
            self.caps = replace(type(self).caps, inserts_while_writing=bool(self._insert_dir))
        self._attach(meta["out"], meta["fifo"], int(meta["pid"]), float(meta["started"]), 0, str(meta.get("session", "")))
        self._started_event(SessionChange.RESUMED, self._asked_sid)
        return self.proc  # type: ignore[return-value]

    def _started_event(self, change: SessionChange, sid: str) -> None:
        self._queue.append(self._ev(SessionChanged, uid=f"start:{self._pid}", session_id=sid, change=change))

    def _attach(self, out: str, fifo: str, pid: int, started: float, off: int, sid: str) -> None:
        """Point at one process and its files; read its output up to `off` only to learn its state."""
        self._popen = None
        self._out, self._fifo, self._pid, self._started = out, fifo, pid, started
        self._stream, self._off = os.path.basename(out), 0
        self._asked = self._dead_reported = False
        self._reset()
        self._asked_sid = self._sid = sid
        self._joined = True
        if off:
            self._quiet = True
            try:
                self._read(limit=off)
            finally:
                self._quiet = False
        self.proc = ProcRef(pid, started, fifo, out, self._stream, str(self._off))

    def reconnect(self, proc: ProcRef) -> bool:
        self.spec = None
        self._dir = os.path.dirname(proc.output_file)
        self._agent = os.path.basename(self._dir)
        self._queue = []
        if self.backend in ("qoder", "qwen"):
            ins = proc.output_file + ".insert"
            self._insert_dir = ins if os.path.isdir(ins) else ""
            self._receipt_off = 0
            self._claimed_emitted = set()
            self.caps = replace(type(self).caps, inserts_while_writing=bool(self._insert_dir))
        meta = self._read_json(os.path.join(self._dir, "pid.json"))
        self._load_journal()
        sid = str(meta.get("session", "")) if meta.get("pid") == proc.pid else ""
        self._attach(proc.output_file, proc.endpoint, proc.pid, proc.started, int(proc.read_pos or 0), sid)
        self.proc = proc
        return self._alive()

    # -------------------------------------------------------------------------------------------- the process

    @property
    def exited(self) -> bool:
        return self._dead_reported

    def _alive(self) -> bool:
        if not self._pid:
            return False
        if self._popen is not None and self._popen.pid == self._pid:
            return self._popen.poll() is None
        return _running(self._pid, self._started)

    def _kill_tree(self, pid: int) -> None:
        """SIGTERM: the CLI ends its jobs itself. If it must be killed, SIGKILL leaves the jobs without an owner, so
        their process groups are killed too (found before, as their parent is gone after)."""
        kids = _descendants(pid)
        own = _group(pid)
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            return
        deadline = time.monotonic() + self.term_grace
        while time.monotonic() < deadline:
            if self._gone(pid):
                return
            time.sleep(0.1)
        groups = {_group(k) for k in kids | _descendants(pid)} | {own}
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
        for g in groups:
            if g > 1 and g != os.getpgrp():
                try:
                    os.killpg(g, signal.SIGKILL)
                except OSError:
                    pass
        self._gone(pid, 3)

    def _gone(self, pid: int, wait: float = 0.0) -> bool:
        if self._popen is not None and self._popen.pid == pid:
            try:
                self._popen.wait(timeout=wait or 0.01)
                return True
            except subprocess.TimeoutExpired:
                return False
        end = time.monotonic() + wait
        while True:
            if not _running(pid, 0):
                return True
            if time.monotonic() >= end:
                return False
            time.sleep(0.1)

    def _unlink_fifo(self, path: str = "") -> None:
        target = path or self._fifo
        if not target:
            return
        try:
            if stat.S_ISFIFO(os.lstat(target).st_mode):
                os.unlink(target)
        except OSError:
            pass

    def _cleanup_stale_fifos(self, keep: str = "") -> None:
        if not self._dir:
            return
        keep_abs = os.path.abspath(keep) if keep else ""
        try:
            names = os.listdir(self._dir)
        except OSError:
            return
        for name in names:
            if not name.endswith(".fifo"):
                continue
            cand = os.path.join(self._dir, name)
            if keep_abs and os.path.abspath(cand) == keep_abs:
                continue
            self._unlink_fifo(cand)

    def stop(self) -> None:
        self._asked = True
        if self._pid and self._alive():
            self._kill_tree(self._pid)
        if not self._alive():
            self._unlink_fifo()

    def detach(self) -> None:
        self._joined = False

    # --------------------------------------------------------------------------------------------- sending

    def _alias_of(self, message_id: str) -> str:
        if _ID.fullmatch(message_id):
            return to_uuid(message_id)
        u = str(uuidlib.uuid5(uuidlib.NAMESPACE_OID, message_id))
        self._alias[u] = message_id
        return u

    def _line(self, message_id: str, text: str) -> str:
        return json.dumps({"type": "user", "message": {"role": "user", "content": text},
                           "uuid": self._alias_of(message_id)})

    def _write(self, line: str) -> None:
        if not self._joined or not self._fifo:
            raise AdapterError("not connected", ErrorClass.OTHER)
        if not self._alive():
            raise ProcessNotRunning("the CLI is not running")
        data = memoryview((line + "\n").encode())
        try:
            fd = os.open(self._fifo, os.O_RDWR | os.O_NONBLOCK)
        except OSError as ex:
            raise AdapterError(f"input pipe: {ex}", ErrorClass.TRANSIENT)
        try:
            deadline = time.monotonic() + 20
            while data:
                try:
                    data = data[os.write(fd, data):]
                except BlockingIOError:
                    if time.monotonic() > deadline or not self._alive():
                        raise AdapterError("the CLI does not read its input", ErrorClass.TRANSIENT)
                    select.select([], [fd], [], 0.5)
                except OSError as ex:
                    raise AdapterError(f"input pipe: {ex}", ErrorClass.TRANSIENT)
        finally:
            os.close(fd)

    def interrupt_turn(self, turn_id: str) -> bool:
        # No turn selector on this pipe. Cancel only the active turn without killing background jobs.
        self._read()
        if not (self._control_ready and self._open and turn_id and self._turn_token == turn_id):
            return False
        if self._compacting or any(isinstance(e, (TurnEnded, TurnStarted)) for e in self._queue):
            return False
        self._write(json.dumps({"type": "control_request", "request_id": "orch-interrupt-" + str(uuidlib.uuid4()),
                                "request": {"subtype": "interrupt"}}))
        return True

    def _enqueue_steer_file(self, message_id: str, text: str) -> None:
        if not self._insert_dir:
            raise AdapterError("steer hook directory is not initialized", ErrorClass.OTHER)
        q_path = os.path.join(self._insert_dir, "steer-queue.json")
        current = self._read_json(q_path)
        items = list(current.get("items") or []) if isinstance(current.get("items"), list) else []
        if not any(isinstance(r, dict) and r.get("id") == message_id for r in items):
            items.append({"id": message_id, "text": text, "pid": self._pid, "at": self.clock.now()})
        self._write_private_json(q_path, {"items": items})

    def _poll_steer_receipts(self) -> None:
        if not self._insert_dir:
            return
        r_path = os.path.join(self._insert_dir, "steer-receipts.jsonl")
        try:
            with open(r_path, "rb") as f:
                f.seek(self._receipt_off)
                data = f.read()
        except OSError:
            return
        nl = data.rfind(b"\n")
        if nl < 0:
            return
        data = data[: nl + 1]
        self._receipt_off += len(data)
        for raw in data.splitlines():
            try:
                rec = json.loads(raw.decode("utf-8", "replace"))
            except ValueError:
                continue
            if not isinstance(rec, dict):
                continue
            mid = str(rec.get("id") or "").strip()
            if not mid or mid in self._claimed_emitted:
                continue
            self._claimed_emitted.add(mid)
            self._note(mid, "taken")
            self._delivery[mid] = {
                "delivery_target": "steer",
                "receipt": "claimed_mid_turn",
                "label": "Steered into current turn",
            }
            if not self._quiet:
                self._queue.append(
                    self._ev(Received, uid=f"steer-claim:{mid}", message_id=mid, taken=True)
                )

    def _flush_unclaimed_steers_and_next(self) -> None:
        """At turn end: atomically reserve unclaimed `steer-queue.json` items as turn-end FIFO fallbacks,
        run any scheduled head-slot `/compact` first, or dispatch the next queued user turn."""
        if self._insert_dir:
            q_path = os.path.join(self._insert_dir, "steer-queue.json")
            current = self._read_json(q_path)
            items = list(current.get("items") or []) if isinstance(current.get("items"), list) else []
            if items:
                self._write_private_json(q_path, {"items": []})
                fallback_items: List[Tuple[str, str]] = []
                for row in items:
                    if not isinstance(row, dict):
                        continue
                    mid = str(row.get("id") or "").strip()
                    text = str(row.get("text") or "")
                    if not mid or not text or mid in self._claimed_emitted:
                        continue
                    claim_path = os.path.join(self._insert_dir, f"claim-{mid}")
                    claimed_for_fallback = False
                    try:
                        fd = os.open(claim_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
                        try:
                            os.write(fd, b"fallback")
                        finally:
                            os.close(fd)
                        claimed_for_fallback = True
                    except FileExistsError:
                        # Claimed concurrently by the last tool step hook: pick up its receipt.
                        self._poll_steer_receipts()
                    except OSError:
                        claimed_for_fallback = True
                    if claimed_for_fallback:
                        self._delivery[mid] = {
                            "delivery_target": "send_next",
                            "receipt": "fallback_next_turn",
                            "label": "Waiting for next user turn",
                        }
                        fallback_items.append((mid, text))
                if fallback_items:
                    self._send_next_queue = fallback_items + self._send_next_queue

        if not self._joined or not self._alive():
            return

        if self._compact_queued and not self._compacting:
            self._compact_queued = False
            if self.compact():
                return

        if not self._compacting and not self._open and self._send_next_queue:
            next_mid, next_text = self._send_next_queue.pop(0)
            self._note(next_mid, "try", next_text)
            self._write(self._line(next_mid, next_text))
            self._note(next_mid, "done")
            self._delivery[next_mid] = {
                "delivery_target": "send_next",
                "receipt": "sent",
                "label": "Delivered on next user turn",
            }

    def reload_system_prompt(self, system_prompt: str) -> bool:
        """Stage updated active-skill system prompt for next activation without waking an idle CLI (`SC-8`)."""
        if self.spec is not None:
            if self.spec.system_prompt == system_prompt:
                return True
            self.spec.system_prompt = system_prompt
        self._reload_on_next_send = True
        return True

    def reset_session(self) -> bool:
        """Clean `/reset` (`/clear`): close active CLI process without summary injection, preserving archives."""
        self._compact_queued = False
        self._send_next_queue.clear()
        self._reload_on_next_send = False
        self.context_usage_pct = None
        if self._insert_dir:
            q_path = os.path.join(self._insert_dir, "steer-queue.json")
            if os.path.isfile(q_path):
                self._write_private_json(q_path, {"items": []})
        self.stop()
        return True

    def _maybe_reload_before_send(self) -> None:
        if not self._reload_on_next_send or self.spec is None:
            return
        if self._open or self._compacting:
            return
        if any(j.state == JobState.RUNNING for j in self.jobs()):
            return
        sid = self._sid or self._asked_sid
        if not sid:
            self._reload_on_next_send = False
            return
        self._reload_on_next_send = False
        self.start(self.spec, SessionRef(session_id=sid, cwd=self.spec.cwd))

    def send(self, message_id: str, text: str, *, delivery: str = "") -> None:
        req = (delivery or "").strip().lower()
        if req not in ("", "steer", "send_next"):
            raise AdapterError(f"unsupported delivery mode: {delivery!r}", ErrorClass.OTHER)
        self._read()
        self._maybe_reload_before_send()

        info = describe_delivery_target(self.backend, self.caps, req, turn_running=self._open)
        self._delivery[message_id] = info

        if self._open and req == "send_next":
            self._note(message_id, "queued", text)
            self._send_next_queue.append((message_id, text))
            self._queue.append(self._ev(Received, uid=f"queued:{message_id}", message_id=message_id))
            return

        if self._open and req == "steer" and self.backend in ("qoder", "qwen") and self._insert_dir:
            self._note(message_id, "queued", text)
            self._enqueue_steer_file(message_id, text)
            self._queue.append(self._ev(Received, uid=f"steer-wait:{message_id}", message_id=message_id))
            return

        if self._open and not self.caps.sends_while_writing:
            # Fallback to turn-end FIFO queue rather than writing mid-turn to an unsteerable stdin pipe.
            self._delivery[message_id] = {
                "delivery_target": "send_next",
                "receipt": "fallback_next_turn" if req == "steer" else "queued_next_turn",
                "label": "Waiting for next user turn",
            }
            self._note(message_id, "queued", text)
            self._send_next_queue.append((message_id, text))
            self._queue.append(self._ev(Received, uid=f"queued:{message_id}", message_id=message_id))
            return

        self._note(message_id, "try", text)
        self._write(self._line(message_id, text))
        self._note(message_id, "done")

    def compact(self) -> bool:
        if not self._joined or not self._alive() or self._open or self._compacting:
            return False
        self._write(self._line(COMPACT_ID, self.compact_text))
        self._compacting = True
        self._compact_done = False
        return True

    def schedule_compact(self) -> str:
        self._read()
        if not self._joined or not self._alive():
            return ""
        if not self._open and not self._compacting:
            return "started" if self.compact() else ""
        self._compact_queued = True
        return "scheduled"

    # ---------------------------------------------------------------------------------------------- journal

    def _load_journal(self) -> None:
        self._journal = {}
        try:
            with open(os.path.join(self._dir, "sent.jsonl"), encoding="utf-8") as f:
                for line in f:
                    try:
                        r = json.loads(line)
                        self._apply(r["id"], r["s"], r.get("text"), r.get("pid"))
                    except (ValueError, KeyError):
                        continue
        except OSError:
            pass

    def _apply(self, mid: str, state: str, text: Optional[str], pid: Optional[int]) -> None:
        old = self._journal.pop(mid, None) or {}
        if state != "gone" and old and _RANK.get(old.get("s", ""), 0) > _RANK[state] and text is None:
            state = old["s"]
        self._journal[mid] = {"s": state, "text": old.get("text") if text is None else text,
                              "pid": old.get("pid") if pid is None else pid}

    def _note(self, mid: str, state: str, text: Optional[str] = None) -> None:
        if self._quiet or mid == COMPACT_ID or not self._dir:
            return
        pid = self._pid if state == "try" else None
        self._apply(mid, state, text, pid)
        rec = {"id": mid, "s": state}
        if text is not None:
            rec.update(text=text, pid=self._pid)
        try:
            with open(os.path.join(self._dir, "sent.jsonl"), "a", encoding="utf-8") as f:
                f.write(json.dumps(rec) + "\n")
        except OSError:
            pass

    def arrived(self, message_id: str) -> Optional[bool]:
        r = self._journal.get(message_id)
        if r is None or r["s"] == "gone":
            return False
        if r["s"] == "taken":
            return True  # it is in the session
        if r["pid"] != self._pid:
            return False  # the queue of the process it was given to died with it
        return None if r["s"] == "try" else True

    # ---------------------------------------------------------------------------------------------- events

    def _ev(self, cls: Any, **kw: Any) -> Any:
        return cls(agent=self._agent, at=self.clock.now(), stream=self._stream, **kw)

    def events(self) -> Iterator[AgentEvent]:
        if self._joined and self._out:
            alive = self._alive()
            self._read()
            if not alive and not self._dead_reported:
                self._read()
                self._died()
            self._poll_jobs()
        while self._queue:
            yield self._queue.pop(0)

    def _drain(self) -> None:
        """Before another process replaces this one: what it left."""
        if self._out and self._joined:
            alive = self._alive()
            self._read()
            if not alive and not self._dead_reported:
                self._died()

    def _read(self, limit: Optional[int] = None) -> None:
        """Read the complete new lines of the output file (to `limit` bytes at most) and turn them into events."""
        self._poll_steer_receipts()
        try:
            with open(self._out, "rb") as f:
                f.seek(self._off)
                data = f.read() if limit is None else f.read(max(0, limit - self._off))
        except OSError:
            return
        data = data[:data.rfind(b"\n") + 1]
        for raw in data.splitlines(keepends=True):
            start, end = self._off, self._off + len(raw)
            self._off = end
            try:
                obj = json.loads(raw)
            except ValueError:
                continue  # not a stream line (Qoder prints a few notices)
            evs = self._handle(obj) if isinstance(obj, dict) else []
            if self._quiet:
                continue
            for i, ev in enumerate(evs):
                last = i == len(evs) - 1
                self._queue.append(replace(ev, stream=self._stream, pos=str(end if last else start),
                                           uid="" if len(evs) == 1 else f"{start}:{i}"))
        self._poll_steer_receipts()

    def _died(self) -> None:
        """The process is gone: end the open turn, report a lost session if the CLI said so, report the exit."""
        self._dead_reported = True
        self._unlink_fifo()
        detail = self._tail()
        asked = self._asked
        reported = False
        if self._open:
            self._open = False
            self._queue.append(self._ev(TurnEnded, uid=f"end:{self._pid}", text="", detail=detail,
                                        status=TurnStatus.STOPPED if asked else TurnStatus.ERROR,
                                        error=None if asked else ErrorClass.TRANSIENT, meta={"cli_exit": True}))
            reported = not asked
        elif not asked and not self._lost and _LOST.search(detail):
            self._queue.append(self._ev(SessionChanged, uid=f"lost:{self._pid}", change=SessionChange.LOST,
                                        session_id=self._asked_sid, detail=detail))
            self._lost = True
        code = self._popen.returncode if self._popen is not None and self._popen.pid == self._pid else None
        self._queue.append(self._ev(ProcessExited, uid=f"exit:{self._pid}", exit_code=code, detail=detail, asked=asked,
                                    reported=reported or self._lost, interrupted_turn=reported))

    def _tail(self) -> str:
        err = re.sub(r"(out-\d+)\.jsonl$", lambda m: m.group(1).replace("out", "err") + ".txt", self._out)
        try:
            with open(err, "rb") as f:
                f.seek(0, os.SEEK_END)
                f.seek(max(0, f.tell() - 400))
                raw = f.read().decode("utf-8", "replace")
        except OSError:
            return ""
        lines = [
            ln for ln in raw.splitlines()
            if ln.strip() and not ln.lstrip().startswith("[claude-code:unrecognized_model]")
        ]
        return "\n".join(lines).strip()

    # ------------------------------------------------------------------------------------------- one line

    def _handle(self, e: Dict[str, Any]) -> List[AgentEvent]:
        kind, sub = e.get("type"), e.get("subtype")
        if kind == "system":
            return self._system(e, sub)
        if kind == "control_request":
            req_id = e.get("request_id")
            req = e.get("request") if isinstance(e.get("request"), dict) else {}
            if (req_id and req.get("subtype") == "can_use_tool"
                    and req.get("tool_name") in ("AskUserQuestion", "ask_user_question")
                    and not self._quiet and self._joined and self._alive()):
                try:
                    self._write(json.dumps({
                        "type": "control_response",
                        "response": {
                            "subtype": "success",
                            "request_id": req_id,
                            "response": {
                                "behavior": "deny",
                                "message": "Use the Orch 'ask' MCP tool and end your turn instead of AskUserQuestion.",
                            },
                        },
                    }))
                except AdapterError:
                    pass
            return []
        if kind == "control_response" and self.backend == "qwen":
            response = e.get("response") or {}
            if response.get("request_id") == "orch-init" and response.get("subtype") == "success":
                self._control_ready = True
            return []
        if kind == "command_lifecycle":
            return self._lifecycle(e)
        if self._compacting and kind != "result":
            # Claude can echo /compact without ever emitting its result. A replay
            # of an actual assignment proves the CLI has moved on to that turn.
            if kind != "user" or not e.get("isReplay"):
                return []
            mid = self._match(e, _text_of(_blocks((e.get("message") or {}).get("content"))))
            if not mid or mid == COMPACT_ID:
                return []
            self._compacting = self._compact_done = False
        if kind == "user":
            return self._user(e)
        if kind == "assistant":
            return self._assistant(e)
        if kind == "result":
            return self._result(e)
        return []

    def _report_model(self, model: Any) -> List[AgentEvent]:
        if not model or model == "<synthetic>" or model == self._model:
            return []
        self._model = str(model)
        return [self._ev(ModelReported, model=self._model)]

    def _system(self, e: Dict[str, Any], sub: Any) -> List[AgentEvent]:
        out: List[AgentEvent] = []
        if sub == "init":
            sid = e.get("session_id") or ""
            if sid and sid != self._sid:
                out.append(self._ev(SessionChanged, session_id=sid,
                                    change=SessionChange.DIFFERENT if self._sid else SessionChange.NEW))
                self._sid = sid
            out += self._report_model(e.get("model") if self.reports_init_model else "")
            if self.spec and extract_spec_mcp(self.spec):
                servers = e.get("mcp_servers")
                if isinstance(servers, list) and any(
                    isinstance(s, dict) and s.get("name") == "orch" and s.get("status") == "failed"
                    for s in servers
                ):
                    self._reload_on_next_send = True
            # Both direct and control-mode Qwen send init per prompt, before inference.
            # Control readiness only governs whether the turn can be interrupted.
            if self.backend == "qwen" and not self._open and not self._compacting:
                out += self._start_turn()
        elif sub == "compact_boundary":
            self._context_compacted()
            out.append(self._ev(SessionChanged, session_id=self._sid, change=SessionChange.COMPACTED))
            self._compact_done = True
        elif sub == "api_retry":
            out.append(self._ev(Text, text=""))  # the CLI is trying again: not frozen
        elif sub == "task_started" and self.stream_jobs:
            out += self._task_started(e)
        elif sub == "task_updated":
            end = (e.get("patch") or {}).get("end_time")
            if isinstance(end, (int, float)):
                self._ended_at[e.get("task_id", "")] = end / 1000.0
        elif sub == "task_notification" and self.stream_jobs:
            out += self._task_ended(e)
        return out

    reports_init_model = True  # Qoder's init carries the name asked for, not the one that answers

    def _task_started(self, e: Dict[str, Any]) -> List[AgentEvent]:
        tid, flag = str(e.get("task_id", "")), e.get("is_backgrounded")
        if not (flag is True or flag == "True" or (flag is None and e.get("task_type") == "local_bash")):
            self._fg.add(tid)  # a foreground tool: no job
            return []
        self._bg.add(tid)
        use = e.get("tool_use_id", "")
        command = self._cmds.get(use, "")
        label = (command or e.get("description") or tid).replace("\n", " ")[:200]
        job = Job(job_id(self._agent, tid), self._agent, label, started=self._stamps.get(use) or self.clock.now(),
                  command=command)
        self._tasks[job.id] = job
        return [self._ev(JobStarted, job=job)]

    def _task_ended(self, e: Dict[str, Any]) -> List[AgentEvent]:
        tid = str(e.get("task_id", ""))
        if tid in self._fg or (tid not in self._bg and not e.get("output_file")):
            self._fg.discard(tid)
            return []
        jid, status = job_id(self._agent, tid), e.get("status")
        m = _EXIT_CODE.search(str(e.get("summary", "")))
        # a job the CLI stopped (time limit, failed with "timed out") has ended, not lost; its code is unknown
        code = int(m.group(1)) if m else (0 if status == "completed" else None)
        old = self._tasks.get(jid)
        if old is not None and old.state != JobState.RUNNING:
            return []
        ended = self._ended_at.pop(tid, 0.0) or self.clock.now()
        self._tasks[jid] = replace(old or Job(jid, self._agent), state=JobState.ENDED, exit_code=code, ended=ended)
        return [self._ev(JobEnded, job_id=jid, exit_code=code)]

    def _lifecycle(self, e: Dict[str, Any]) -> List[AgentEvent]:
        mid = self._id_of(e.get("command_uuid"))
        if not mid or mid == COMPACT_ID:
            return []
        if e.get("state") == "started" and not self._open and self.backend == "claude":
            self._lead = mid
            self._note(mid, "taken")
            return self._start_turn((mid,))
        if e.get("state") == "queued":
            self._note(mid, "queued")
            return [self._ev(Received, message_id=mid)]
        if e.get("state") == "cancelled":
            self._note(mid, "gone")
            return [self._ev(Discarded, message_id=mid)]
        return []

    def _id_of(self, value: Any) -> str:
        return from_uuid(value) or self._alias.get(value, "") if isinstance(value, str) else ""

    def _match(self, e: Dict[str, Any], text: str) -> str:
        """The id of our message that an echo shows."""
        if self.roundtrip:
            return self._id_of(e.get("uuid"))
        for mid, r in self._journal.items():
            if r["s"] in ("try", "done") and r["pid"] == self._pid and r["text"] is not None \
                    and _same(r["text"], text):
                return mid
        return ""

    def _start_turn(self, ids: Tuple[str, ...] = ()) -> List[AgentEvent]:
        self._open, self._parts, self._synth, self._last_msg_tokens = True, [], None, 0
        # Use the durable stream offset so reconnect can reconstruct the same token.
        self._turn_token = f"{self._stream}:{self._off}" if self._control_ready else ""
        return [self._ev(TurnStarted, message_ids=ids, cli_turn_id=self._turn_token)]

    def _user(self, e: Dict[str, Any]) -> List[AgentEvent]:
        blocks = _blocks((e.get("message") or {}).get("content"))
        out: List[AgentEvent] = []
        for b in blocks:
            if isinstance(b, dict) and b.get("type") == "tool_result":
                out.append(self._ev(ToolEnd, tool_id=str(b.get("tool_use_id", ""))))
                out += self._tool_result(b)
        if not (e.get("isReplay") and self.echoes):
            return out
        text = _text_of(blocks)
        if "<task-notification>" in text:  # a job's end told to the running turn; a wake turn needs nothing here
            if self._open:
                out += [self._ev(JobNoticed, job_id=job_id(self._agent, t)) for t in _TASK_ID.findall(text)]
            return out
        if text.startswith(("<command-name>", "<local-command")) or e.get("isSynthetic") \
                or self._id_of(e.get("uuid")) == COMPACT_ID:
            return out
        mid = self._match(e, text)
        if not mid and self.roundtrip:
            return out  # not ours: the turn starts with its own output
        if mid and mid == self._lead and self._open:
            return out  # lifecycle started already identified this input
        if mid:
            self._note(mid, "taken")
        if self._open:
            if mid:
                out.append(self._ev(Received, message_id=mid, taken=True))
        else:
            out += self._start_turn((mid,) if mid else ())
        return out

    def _tool_result(self, block: Dict[str, Any]) -> List[AgentEvent]:
        return []

    def _assistant(self, e: Dict[str, Any]) -> List[AgentEvent]:
        m = e.get("message") or {}
        out: List[AgentEvent] = [] if self._open else self._start_turn()
        synthetic = m.get("model") == "<synthetic>"
        if synthetic:
            self._synth = str(e.get("error") or ("api_error" if e.get("is_api_error_message") else ""))
        else:
            out += self._report_model(m.get("model"))
            msg_usage = m.get("usage") if isinstance(m.get("usage"), dict) else {}
            prompt_toks = sum(
                int(msg_usage.get(k) or 0)
                for k in ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens")
                if isinstance(msg_usage.get(k), (int, float)) and not isinstance(msg_usage.get(k), bool)
            )
            out_toks = int(msg_usage.get("output_tokens") or 0) if (
                isinstance(msg_usage.get("output_tokens"), (int, float))
                and not isinstance(msg_usage.get("output_tokens"), bool)
            ) else 0
            if prompt_toks > 0:
                self._last_msg_tokens = prompt_toks + out_toks
        stamp = _epoch(e.get("timestamp"))
        for b in _blocks(m.get("content")):
            if not isinstance(b, dict):
                continue
            if b.get("type") == "text" and not synthetic:
                self._parts.append(str(b.get("text", "")))
                out.append(self._ev(Text, text=str(b.get("text", "")), block_id=str(len(self._parts))))
            elif b.get("type") in ("thinking", "redacted_thinking"):
                thought = str(b.get("thinking") or "")
                out.append(self._ev(Text, text=thought, thinking=True))
            elif b.get("type") == "tool_use":
                use = str(b.get("id", ""))
                self._stamps[use] = stamp
                self._tool_use(use, b)
                args = b.get("input")
                call = str(b.get("name") or "tool") + "\n" + json.dumps(args, ensure_ascii=False, indent=2) if args is not None else ""
                out.append(self._ev(ToolStart, tool_id=use, label=_label(b), call=call))
        return out

    def _tool_use(self, use: str, block: Dict[str, Any]) -> None:
        i = block.get("input") if isinstance(block.get("input"), dict) else {}
        if i.get("command"):
            self._cmds[use] = str(i["command"])

    # --------------------------------------------------------------------------------------------- result

    def _context_compacted(self) -> None:
        self.context_usage_pct = None
        self.context_tokens_used = 0
        self._last_msg_tokens = 0

    def _default_context_window(self, model_name: str) -> int:
        if self.spec and isinstance(self.spec.choice.options, dict):
            cfg_win = self.spec.choice.options.get("context_window")
            if isinstance(cfg_win, (int, float)) and cfg_win > 0:
                return int(cfg_win)
        m_low = (model_name or (self.spec.choice.model if self.spec else "") or "").lower()
        if "[1m]" in m_low or "-1m" in m_low:
            return 1_000_000
        if self.backend == "claude" and any(x in m_low for x in ("claude", "opus", "sonnet", "haiku")):
            return 200_000
        return 0

    def _extract_context_usage_pct(self, r: Dict[str, Any]) -> Optional[float]:
        usage = r.get("usage") if isinstance(r.get("usage"), dict) else {}
        if isinstance(r.get("context_usage_pct"), (int, float)):
            val = float(r["context_usage_pct"])
            if 0.0 <= val <= 100.0:
                return round(val, 2)
        ratio = usage.get("context_usage_ratio")
        if isinstance(ratio, (int, float)) and not isinstance(ratio, bool):
            pct = float(ratio) * 100.0 if float(ratio) <= 1.0 else float(ratio)
            return round(max(0.0, min(100.0, pct)), 2)

        ctx_win = 0
        model_usage = r.get("modelUsage") if isinstance(r.get("modelUsage"), dict) else {}
        for m_name, m_stats in model_usage.items():
            if isinstance(m_stats, dict) and isinstance(m_stats.get("contextWindow"), (int, float)):
                if not self._model or m_name == self._model or ctx_win == 0:
                    ctx_win = int(m_stats["contextWindow"])
        if ctx_win <= 0:
            ctx_win = self._default_context_window(self._model)
        if ctx_win <= 0:
            return None

        used = self._last_msg_tokens
        if used <= 0 and usage:
            used = sum(
                int(usage.get(k) or 0)
                for k in ("input_tokens", "prompt_tokens", "cache_read_input_tokens",
                          "cache_creation_input_tokens", "output_tokens", "completion_tokens")
                if isinstance(usage.get(k), (int, float)) and not isinstance(usage.get(k), bool)
            )
            # Claude Code's `result.usage` is cumulative across all tool-call turns (`num_turns`).
            # Third-party proxies (e.g. GLM) often report 0 usage on streaming `assistant` chunks,
            # leaving `_last_msg_tokens == 0`; normalize by `num_turns` to estimate single-turn context.
            num_turns = r.get("num_turns")
            if used > 0 and isinstance(num_turns, (int, float)) and not isinstance(num_turns, bool) and int(num_turns) > 1:
                used = max(1, int(round(used / int(num_turns))))
        if used <= 0 and isinstance(r.get("stats"), dict):
            models_stats = (r["stats"].get("models") or {}) if isinstance(r["stats"].get("models"), dict) else {}
            for m_stats in models_stats.values():
                toks = m_stats.get("tokens") if isinstance(m_stats, dict) else None
                if isinstance(toks, dict):
                    used = max(
                        used,
                        sum(
                            int(toks.get(k) or 0)
                            for k in ("prompt", "input", "candidates", "output", "total")
                            if k != "total" and isinstance(toks.get(k), (int, float))
                        )
                        or int(toks.get("total") or 0),
                    )
        if used <= 0:
            return None
        self.context_tokens_used = int(used)
        self.context_window = int(ctx_win)
        return round(max(0.0, min(100.0, (used / ctx_win) * 100.0)), 2)

    def _result(self, r: Dict[str, Any]) -> List[AgentEvent]:
        self._poll_steer_receipts()
        text = str(r.get("result") or "")
        if self._compacting:  # our own /compact: the boundary says it, a CLI that has none (Qwen/Qoder) ends here
            self._compacting = False
            done, self._compact_done = self._compact_done, False
            failed_compact = self._failure(r, text)
            change = SessionChange.COMPACT_FAILED if failed_compact else SessionChange.COMPACTED
            if not failed_compact:
                self._context_compacted()
            evs = [] if done else [self._ev(SessionChanged, session_id=self._sid, change=change)]
            if not self._quiet:
                self._flush_unclaimed_steers_and_next()
            return evs
        failed = self._failure(r, text)
        out: List[AgentEvent] = []
        if not self._open:
            if failed and failed[0] == ErrorClass.SESSION_LOST:  # no turn: the CLI refuses the session at the start
                self._lost = True
                return [self._ev(SessionChanged, session_id=self._asked_sid, change=SessionChange.LOST,
                                 detail=failed[1])]
            if not failed and not text and not r.get("num_turns"):
                return []  # a result with no turn (around a wake, after /compact)
            out += self._start_turn()
        status = TurnStatus.OK
        error, detail = None, ""
        if (self._asked or str(r.get("terminal_reason", "")).startswith("aborted_")
                or (self.backend == "qwen" and (r.get("error") or {}) == {"message": "Operation cancelled."})):
            status = TurnStatus.STOPPED
        elif failed:
            status, (error, detail) = TurnStatus.ERROR, failed
        reply = "" if status != TurnStatus.OK else text or "\n".join(self._parts).strip()
        meta = self._meta(r)
        pct = self._extract_context_usage_pct(r)
        if pct is not None:
            self.context_usage_pct = pct
            meta["context_usage_pct"] = pct
            if self.context_tokens_used > 0:
                meta["context_tokens_used"] = self.context_tokens_used
            if self.context_window > 0:
                meta["context_window"] = self.context_window
        out.append(self._ev(TurnEnded, text=reply, status=status, error=error, detail=detail,
                            session_id=str(r.get("session_id") or self._sid), meta=meta))
        self._open, self._parts, self._synth, self._last_msg_tokens = False, [], None, 0
        self._lead = ""
        if not self._quiet:
            self._flush_unclaimed_steers_and_next()
        return out

    def _failure(self, r: Dict[str, Any], text: str) -> Optional[Tuple[ErrorClass, str]]:
        """Error of a result, whatever its subtype says: Claude reports API errors and usage limits as `success`."""
        errors = [str(x) for x in (r.get("errors") or [])]
        blob = " ".join([text] + errors)
        synth = self._synth
        bad = (r.get("is_error") is True or str(r.get("subtype", "")).startswith("error")
               or r.get("terminal_reason") in ("api_error", "prompt_too_long")
               or (synth is not None and (bool(synth) or bool(_LIMIT.search(blob)))))
        if not bad:
            return None
        detail = (text or " ".join(errors) or str(r.get("subtype", "")))[:2000]
        if _LOST.search(blob) or r.get("terminal_reason") == "prompt_too_long":
            return ErrorClass.SESSION_LOST, detail
        if synth == "billing_error" or r.get("api_error_status") == 402 or re.search(r"\bAPI Error:\s*402\b", blob):
            return ErrorClass.BILLING, detail
        if synth in ("rate_limit", "server_error") or _LIMIT.search(blob) or _NETWORK.search(blob):
            return ErrorClass.TRANSIENT, detail
        if synth in ("authentication_failed", "model_not_found", "invalid_request"):
            return ErrorClass.OTHER, detail
        return classify_error(blob), detail

    @staticmethod
    def _meta(r: Dict[str, Any]) -> Dict[str, Any]:
        meta = {k: r[k] for k in ("total_cost_usd", "total_credits", "num_turns", "duration_ms", "subtype",
                                  "terminal_reason", "stop_reason") if k in r}
        usage = r.get("usage")
        if isinstance(usage, dict):
            meta["usage"] = {k: v for k, v in usage.items() if isinstance(v, (int, float)) and not isinstance(v, bool)}
        if isinstance(r.get("modelUsage"), dict) and r["modelUsage"]:
            meta["models"] = sorted(r["modelUsage"])
        return meta

    # ------------------------------------------------------------------------------------------------- jobs

    def jobs(self) -> List[Job]:
        self._read()
        alive = self._alive()
        return [replace(j) for j in self._tasks.values() if alive or j.state != JobState.RUNNING]

    def _poll_jobs(self) -> None:
        """Only Qwen: it writes no job event."""

    # ---------------------------------------------------------------------------------- terminal, history

    def terminal_command(self, spec: AgentSpec, session: SessionRef) -> List[str]:
        return self._args(spec, session.session_id, True, True)

    def transcript(self, session: SessionRef, since: float) -> Optional[List[Said]]:
        if not self.history:
            return None
        paths = glob.glob(os.path.join(os.path.expanduser(self.history), "*", f"{session.session_id}.jsonl"))
        said: List[Said] = []
        try:
            with open(paths[0], encoding="utf-8", errors="replace") as f:
                lines = f.readlines()
        except (IndexError, OSError):
            return None
        for line in lines:
            try:
                r = json.loads(line)
                msg, at = r["message"], _epoch(r.get("timestamp"))
            except (ValueError, KeyError, TypeError):
                continue
            if r.get("type") not in ("user", "assistant") or r.get("isSidechain") or r.get("isMeta") or at <= since:
                continue
            text = _text_of(_blocks(msg.get("content") if isinstance(msg, dict) else ""))
            if text and not text.startswith(("<task-notification>", "<command-", "<local-command")):
                said.append(Said(USER if r["type"] == "user" else self._agent, text, at))
        return said

    def catalog(self) -> List[ModelInfo]:
        return [ModelInfo(m, backend=self.backend, model=m, label=m, efforts=list(self.efforts)) for m in self.models]

    # ------------------------------------------------------------------------------------------- small files

    @staticmethod
    def _read_json(path: str) -> Dict[str, Any]:
        try:
            with open(path, encoding="utf-8") as f:
                data = json.load(f)
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    @staticmethod
    def _write_json(path: str, data: Dict[str, Any]) -> None:
        with open(path + ".tmp", "w", encoding="utf-8") as f:
            json.dump(data, f)
        os.replace(path + ".tmp", path)


class QoderAdapter(ClaudeAdapter):
    """Qoder: no uuid round trip (matched by text), a message is taken in only after the running turn, no interrupt."""

    backend = "qoder"
    exe = "qodercli"
    caps = Caps(sends_while_writing=False, reconnects=True, job_record=True, wakes_itself=True, receipts=False,
                shares_terminal=False, compacts=True, stops_jobs=False)
    roundtrip = False
    reports_init_model = False
    history = "~/.qoder/projects"
    efforts = ["none", "low", "medium", "high", "xhigh", "max"]
    default_model = "Qwen4-Max"  # always passed: never Qoder's global default, which a `/model` elsewhere changes
    PERMISSION_MODES = {"default": "default", "ask": "default", "plan": "plan", "acceptEdits": "accept_edits",
                        "accept-edits": "accept_edits", "autoEdit": "accept_edits",
                        "bypassPermissions": "bypass_permissions", "full-access": "bypass_permissions",
                        "dontAsk": "dont_ask", "auto": "auto", "fullAuto": "auto"}
    NO_BACKGROUND = ("Bash(nohup:*)", "Bash(setsid:*)")

    def _args(self, spec: AgentSpec, sid: str, resume: bool, terminal: bool) -> List[str]:
        o = spec.choice.options
        mcp_path = self._mcp_config_path(spec)
        cmd = [str(o.get("executable") or self.exe)]
        if not terminal:
            cmd += ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--replay-user-messages"]
        if spec.fork_from and not resume:
            cmd += ["--resume", spec.fork_from, "--fork-session", "--session-id", sid]
        else:
            cmd += ["--resume" if resume else "--session-id", sid]
        cmd += ["--model", spec.choice.model or self.default_model]
        if spec.choice.effort:
            cmd += ["--reasoning-effort", spec.choice.effort]
        if spec.system_prompt:
            cmd += ["--system-prompt" if o.get("system_prompt_mode") == "replace" else "--append-system-prompt",
                    spec.system_prompt]
        if o.get("permission_mode"):
            mode = str(o["permission_mode"])
            cmd += ["--permission-mode", self.PERMISSION_MODES.get(mode, mode)]
        allowed = self._list(o.get("allowed_tools"))
        if mcp_path and "mcp__orch__*" not in allowed:
            allowed = [*allowed, "mcp__orch__*"]
        disallowed = list(self.NO_BACKGROUND) + ([] if terminal else ["AskUserQuestion"]) + self._list(o.get("disallowed_tools"))
        for flag, tools in (("--allowed-tools", allowed),
                            ("--disallowed-tools", disallowed)):
            for t in tools:
                cmd += [flag, t]
        for d in self._list(o.get("add_dirs")):
            cmd += ["--add-dir", os.path.expanduser(d)]
        if o.get("mcp_config"):
            cmd += ["--mcp-config", os.path.expanduser(str(o["mcp_config"]))]
        if mcp_path:
            cmd += [f"--mcp-config={mcp_path}"]
        hook_target = self._insert_dir or (self._agent_dir_for(spec) if (not terminal and mcp_path) else "")
        if not terminal and hook_target:
            agent_dir = self._agent_dir_for(spec) or os.path.dirname(hook_target)
            settings_path = os.path.join(agent_dir, "qoder-settings.json")
            self._write_private_json(settings_path, {"hooks": self._steer_hooks_payload(hook_target)})
            cmd += ["--settings", settings_path]
        return cmd + self._list(o.get("extra_args"))

    def _env(self, spec: AgentSpec) -> Dict[str, str]:
        return {**os.environ, **spec.choice.env}  # the timeout variables do nothing here: the worker passes `timeout`

    def _line(self, message_id: str, text: str) -> str:
        return json.dumps({"type": "user", "message": {"role": "user", "content": text}})

    def catalog(self) -> List[ModelInfo]:
        names = self._list_models()
        return [ModelInfo(n, backend=self.backend, model=n, label=n, efforts=list(self.efforts)) for n in names]

    def _list_models(self) -> List[str]:
        try:
            out = subprocess.run([self.exe, "--list-models"], capture_output=True, text=True, timeout=20).stdout
        except (OSError, subprocess.SubprocessError):
            return []
        return [x.strip() for x in out.splitlines() if x.strip() and " " not in x.strip()]


class QwenAdapter(ClaudeAdapter):
    """Qwen Code: no echo, so a turn starts with its first output; no wakeup and no job events: its jobs are read
    from the status files it keeps."""

    backend = "qwen"
    exe = "qwen"
    caps = Caps(sends_while_writing=True, reconnects=True, job_record=True, wakes_itself=False, receipts=False,
                shares_terminal=False, compacts=True, stops_jobs=False, queues_next_turn=True, interrupts_turn=True)
    roundtrip = False
    echoes = False
    stream_jobs = False
    compact_text = "/compress"
    history = ""
    efforts: List[str] = []  # not settable from outside (MOD-2: hidden)
    models: List[str] = []
    APPROVAL_MODES = {"default": "default", "ask": "default", "acceptEdits": "auto-edit", "accept-edits": "auto-edit",
                      "autoEdit": "auto-edit", "plan": "plan", "auto": "auto", "fullAuto": "auto",
                      "bypassPermissions": "yolo", "full-access": "yolo"}
    NO_BACKGROUND = ("run_shell_command(nohup)", "run_shell_command(setsid)")  # CHECK: the syntax was not tried live

    def __init__(self, clock: Any):
        super().__init__(clock)
        self.config_home = os.path.expanduser("~/.qwen")
        self._pending: Dict[str, str] = {}  # tool_use_id -> command of a background shell call

    def _model_auth(self, spec: AgentSpec) -> str:
        """Qwen silently uses the first model of the active protocol for a foreign model id."""
        env = spec.choice.env
        home = env.get("QWEN_HOME") or os.environ.get("QWEN_HOME") or (
            os.path.join(env["HOME"], ".qwen") if env.get("HOME") else self.config_home)
        providers, protocols = {}, {}
        for root in (home, os.path.join(spec.cwd, ".qwen") if spec.cwd else ""):
            if not root:
                continue
            settings = self._read_json(os.path.join(root, "settings.json"))
            for field, dest in (("modelProviders", providers), ("providerProtocol", protocols)):
                if isinstance(settings.get(field), dict):
                    dest.update(settings[field])
        matches = set()
        for provider, entries in providers.items():
            if not isinstance(entries, list):
                continue
            for entry in entries:
                if not isinstance(entry, dict) or entry.get("id") != spec.choice.model:
                    continue
                auth = protocols.get(provider, provider)
                if auth in ("openai", "openai-responses"):
                    auth = {"responses": "openai-responses", "chat-completions": "openai"}.get(entry.get("wireApi"), auth)
                if isinstance(auth, str) and auth:
                    matches.add(auth)
        if len(matches) > 1:
            raise AdapterError(f"Multiple Qwen protocols for {spec.choice.model}. Set backend_options.auth_type.",
                               ErrorClass.OTHER)
        return next(iter(matches), "")

    def _args(self, spec: AgentSpec, sid: str, resume: bool, terminal: bool) -> List[str]:
        o = spec.choice.options
        mcp_path = self._mcp_config_path(spec)
        cmd = [str(o.get("executable") or self.exe)]
        if not terminal:
            cmd += ["--input-format", "stream-json", "--output-format", "stream-json"]
        cmd += ["--resume" if resume else "--session-id", sid]
        if spec.choice.model:
            cmd += ["--model", spec.choice.model]
        extra = self._list(o.get("extra_args"))
        auth = ""
        if not any(arg.split("=", 1)[0] in ("--auth-type", "--authType") for arg in extra):
            auth = str(o.get("auth_type") or (spec.choice.model and self._model_auth(spec)) or "")
            if auth:
                cmd += ["--auth-type", auth]
        if (
            o.get("base_url")
            and auth in ("openai", "openai-responses", "")
            and not any(arg.split("=", 1)[0] == "--openai-base-url" for arg in extra)
        ):
            cmd += ["--openai-base-url", str(o["base_url"])]
        if spec.system_prompt:
            cmd += ["--system-prompt" if o.get("system_prompt_mode") == "replace" else "--append-system-prompt",
                    spec.system_prompt]
        mode = str(o.get("approval_mode") or o.get("permission_mode") or "yolo")
        approval = self.APPROVAL_MODES.get(mode, mode)
        if not terminal and approval == "auto":
            # Qwen's `--approval-mode auto` escalates shell commands via interactive `can_use_tool`
            # control_requests that headless Orch does not answer, causing Control request timeout.
            approval = "yolo"
        cmd += ["--approval-mode", approval]
        allowed = self._list(o.get("allowed_tools"))
        if mcp_path and allowed and "mcp__orch__*" not in allowed:
            allowed = [*allowed, "mcp__orch__*"]
        qwen_tool_aliases = {
            "Bash": "run_shell_command",
            "Read": "read_file",
            "Write": "write_file",
            "Edit": "edit",
            "Glob": "glob",
            "Grep": "grep_search",
            "WebFetch": "web_fetch",
            "WebSearch": "web_search",
            "Task": "agent",
            "NotebookEdit": "notebook_edit",
            "AskUserQuestion": "ask_user_question",
        }
        mapped_disallowed: List[str] = []
        for raw_tool in self._list(o.get("disallowed_tools")):
            t_name = qwen_tool_aliases.get(raw_tool, raw_tool)
            if t_name not in mapped_disallowed:
                mapped_disallowed.append(t_name)
        disallowed = list(self.NO_BACKGROUND) + ([] if terminal else ["ask_user_question"]) + [
            t_name for t_name in mapped_disallowed if t_name != "ask_user_question"
        ]
        for flag, tools in (("--allowed-tools", allowed),
                            ("--exclude-tools", disallowed)):
            for t in tools:
                cmd += [flag, t]  # one flag per tool: a list flag would swallow what follows
        for d in self._list(o.get("add_dirs")):
            cmd += ["--include-directories", os.path.expanduser(d)]
        if o.get("mcp_config"):
            cmd += ["--mcp-config", os.path.expanduser(str(o["mcp_config"]))]
        if mcp_path:
            cmd += [f"--mcp-config={mcp_path}"]
        return cmd + extra

    def _env(self, spec: AgentSpec) -> Dict[str, str]:
        env = {**os.environ, **spec.choice.env}
        o = spec.choice.options or {}
        env_key = str(o.get("env_key") or "").strip()
        auth_type = str(o.get("auth_type") or "").strip().lower()
        if env_key and env.get(env_key):
            if auth_type == "anthropic" and "ANTHROPIC_API_KEY" not in spec.choice.env:
                env["ANTHROPIC_API_KEY"] = env[env_key]
            elif auth_type in ("openai", "openai-responses", "") and "OPENAI_API_KEY" not in spec.choice.env:
                env["OPENAI_API_KEY"] = env[env_key]
        if o.get("base_url") and auth_type == "anthropic" and "ANTHROPIC_BASE_URL" not in spec.choice.env:
            env["ANTHROPIC_BASE_URL"] = str(o["base_url"])
        # Disable Qwen Code's post-turn auto-memory extractor and dreamer, which can block stdin for minutes,
        # and mount the per-process mid-turn Steer PostToolUse hook without mutating ~/.qwen or <workspace>.
        base_cfg_path = env.get("QWEN_CODE_SYSTEM_SETTINGS_PATH") or os.path.abspath(
            os.path.join(os.path.dirname(__file__), "qwen_system_settings.json")
        )
        base_settings = self._read_json(base_cfg_path) if os.path.isfile(base_cfg_path) else {
            "memory": {"enableManagedAutoMemory": False, "enableManagedAutoDream": False},
            "$version": 4,
        }
        hook_target = self._insert_dir or (self._agent_dir_for(spec) if extract_spec_mcp(spec) else "")
        if hook_target:
            agent_dir = self._agent_dir_for(spec) or os.path.dirname(hook_target)
            merged = dict(base_settings)
            existing_hooks = dict(merged.get("hooks") or {}) if isinstance(merged.get("hooks"), dict) else {}
            for ev_name, entries in self._steer_hooks_payload(hook_target).items():
                existing_hooks[ev_name] = list(existing_hooks.get(ev_name) or []) + entries
            merged["hooks"] = existing_hooks
            out_settings = os.path.join(agent_dir, "qwen-system-settings.json")
            self._write_private_json(out_settings, merged)
            env["QWEN_CODE_SYSTEM_SETTINGS_PATH"] = out_settings
        elif not env.get("QWEN_CODE_SYSTEM_SETTINGS_PATH") and os.path.isfile(base_cfg_path):
            env["QWEN_CODE_SYSTEM_SETTINGS_PATH"] = base_cfg_path
        return env

    def _line(self, message_id: str, text: str) -> str:
        return json.dumps({"type": "user", "message": {"role": "user", "content": [{"type": "text", "text": text}]}})

    def _tool_use(self, use: str, block: Dict[str, Any]) -> None:
        i = block.get("input") if isinstance(block.get("input"), dict) else {}
        if block.get("name") == "run_shell_command" and i.get("is_background"):
            self._pending[use] = str(i.get("command", ""))

    def _tool_result(self, block: Dict[str, Any]) -> List[AgentEvent]:
        m = re.search(r"Background shell (bg_\w+) started", str(block.get("content", "")))
        use = str(block.get("tool_use_id", ""))
        if not m or use not in self._pending:
            return []
        jid = job_id(self._agent, m.group(1))
        command = self._pending.pop(use)
        job = Job(jid, self._agent, command.replace("\n", " ")[:200],
                  started=self._stamps.get(use) or self.clock.now(), command=command)
        self._qseen.add(jid)
        self._tasks[jid] = job
        return [self._ev(JobStarted, job=job)]

    def _status_files(self) -> List[str]:
        return glob.glob(os.path.join(self.config_home, "tmp", "*", "background-shells", self._sid or "-", "*.status"))

    def _scan(self) -> List[Job]:
        """Every job of the session as its status file says; a job recorded as running whose process is gone is
        left out (nobody can say how it ended: the supervisor marks it lost)."""
        jobs = []
        for path in self._status_files():
            s = self._read_json(path)
            if not s.get("id"):
                continue
            state, code = str(s.get("status", "")), s.get("exitCode")
            if code is None:
                m = _EXIT_CODE.search(str(s.get("error", "")))
                code = int(m.group(1)) if m else (0 if state == "completed" else None)
            command = str(s.get("command") or "")
            job = Job(job_id(self._agent, s["id"]), self._agent, command.replace("\n", " ")[:200],
                      started=_epoch(s.get("startTime")), command=command)
            if state == "running":
                pid = int(s.get("pid") or 0)
                if not (pid and _running(pid, 0)):
                    continue
            else:
                job = replace(job, state=JobState.ENDED, exit_code=code, ended=_epoch(s.get("endTime")))
            jobs.append(job)
        return jobs

    def jobs(self) -> List[Job]:
        self._read()
        return self._scan() if self._sid else []

    def _poll_jobs(self) -> None:
        if not (self._qseen - self._qended):
            return
        for j in self._scan():
            if j.state == JobState.ENDED and j.id in self._qseen and j.id not in self._qended:
                self._qended.add(j.id)
                self._queue.append(self._ev(JobEnded, uid=f"job:{j.id}:ended", job_id=j.id, exit_code=j.exit_code))
