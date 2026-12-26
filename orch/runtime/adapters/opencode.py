"""Adapter for OpenCode (`opencode serve`), docs/redesign.md 3.2 and docs/probes/opencode.md.

One server per agent, on its own port with its own password, in `<run_dir>/cli/<agent>/` (server.json, password, log).
Orch may leave and join it again: the server keeps running turns and jobs by itself.

There is no event replay, so nothing depends on a live event stream. Every event is derived from the session's message
records (user, synthetic, assistant, idle, compaction), read in time order from a saved position, and its `uid` comes
from the record id. A restart, a reconnect and a live poll therefore give the same events and the store drops repeats.
The saved position (`pos`, "<created ms>:<id>") always stands at the last record after which no turn was open, so an
open turn is read again from its first record and no turn is lost or ended twice.

A message is received when the POST returns (the receipt) and taken when its user record appears. Its id "x<12 hex>" is
sent as "msg_x<12 hex>" (the client chooses the id; a repeat is not a second message).

Permissions: a session gets only deny rules (a later "allow *" would override the user's own config, the server takes
the last matching rule). Requests that still ask are answered each poll like `opencode run` does: "once" when the
agent is `auto` (default) or `permission_mode: bypassPermissions`, else rejected; question forms are cancelled.

Jobs: the job list covers the whole database and still shows jobs a dead server left, so it is filtered by session and
each shell job is checked with GET /api/shell/{id}. A process is only signalled after its start time was compared with
the one saved when it was started.
"""
from __future__ import annotations

import base64
import hashlib
import http.client
import json
import os
import re
import secrets
import shlex
import signal
import socket
import subprocess
import tempfile
import threading
from queue import Empty, SimpleQueue
import time
from dataclasses import replace
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional, Tuple
from urllib.parse import quote

from ..contracts import (AgentEvent, AgentSpec, Caps, Choice, ErrorClass, Job, JobEnded, JobNoticed, JobStarted,
                         JobState, ModelInfo, ModelReported, ProcRef, ProcessExited, Received, Said, SessionChange,
                         SessionChanged, SessionRef, Text, ToolEnd, ToolStart, TurnEnded, TurnStarted, TurnStatus,
                         USER)
from ..mcp_server import build_client_config, extract_spec_mcp
from .base import (AdapterError, BaseAdapter, classify_error, describe_delivery_target,
                   job_id, normalize_permission_mode, running_process_start)

OURS = re.compile(r"^(?:[0-9a-f]{12})?(x[0-9a-f]{12})$")
# JOB-1: only simple forms are caught (probe 9); a deny rule never widens what the user's own config allows
DENY = [{"action": "shell", "resource": r, "effect": "deny"} for r in ("*nohup*", "*setsid*", "*&")]
SESSION_GONE = re.compile(r"session not found|SessionNotFound", re.I)
ENDED_SHELL = ("exited", "timeout", "killed")
TRANSIENT_TYPES = ("rate", "limit", "transport", "timeout", "internal", "overload", "network", "unavailable",
                   "inactiv", "supersed")
BILLING_TYPES = ("quota", "billing", "credit", "payment")
# item 2: the position of a turn that Orch closed (stop, server exit): nothing before now is read again
CLOSED = ":0:"


def _request(port: int, pw: str, cwd: str, method: str, path: str, body: Any = None,
             timeout: float = 10.0) -> Tuple[int, Any]:
    """One HTTP call to a local server; (status, parsed JSON or None). Raises AdapterError when it cannot be reached."""
    headers = {"Authorization": "Basic " + base64.b64encode(f"opencode:{pw}".encode()).decode()}
    if cwd:
        headers["x-opencode-directory"] = quote(cwd, safe="/")
    data = None
    if body is not None:
        data, headers["Content-Type"] = json.dumps(body), "application/json"
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        conn.request(method, path, body=data, headers=headers)
        resp = conn.getresponse()
        raw = resp.read().decode("utf-8", "replace")
    except (OSError, http.client.HTTPException) as e:
        raise AdapterError(f"opencode server not reachable: {e}") from e
    finally:
        conn.close()
    try:
        return resp.status, (json.loads(raw) if raw.strip() else None)
    except ValueError:
        return resp.status, raw


def _tag(data: Any) -> str:
    return str(data.get("_tag", "")) if isinstance(data, dict) else ""


def missing_signature_history(text: str) -> bool:
    return "missing gemini tool thought signature history" in text.lower()


def _session_input_too_long(err: Any) -> bool:
    # This gateway echoes the entire prompt before its nested BadRequest. Only inspect the
    # provider's final error field, not words in the echoed conversation.
    if not isinstance(err, dict) or err.get("type") != "provider.internal":
        return False
    tail = str(err.get("message") or "")[-2048:]
    return bool(re.search(r"""['"]message['"]:\s*['"]Total tokens of image and text exceed max message tokens\.[^'"]*['"],\s*['"]param['"]:\s*['"]['"],\s*['"]type['"]:\s*['"]BadRequest['"]""", tail)
                and re.search(r"""['"]standard_code['"]:\s*400001\s*}\s*$""", tail))


def _fail(status: int, data: Any, what: str) -> AdapterError:
    text = (data.get("message") if isinstance(data, dict) else str(data or "")) or ""
    if status == 404:
        kind = ErrorClass.SESSION_LOST if SESSION_GONE.search(_tag(data)) else ErrorClass.OTHER
    elif status == 429 or status >= 500:
        kind = ErrorClass.TRANSIENT
    else:
        kind = ErrorClass.OTHER
    return AdapterError(f"opencode {what}: HTTP {status} {text}"[:300], kind)


def _created(rec: Dict[str, Any]) -> int:
    t = rec.get("time")
    c = t.get("created") if isinstance(t, dict) else None
    return int(c) if isinstance(c, (int, float)) else 0


def _key(rec: Dict[str, Any]) -> str:
    return f"{_created(rec)}:{rec.get('id') or ''}"


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _text_of(rec: Dict[str, Any]) -> str:
    parts = [p.get("text") or "" for p in rec.get("content") or [] if isinstance(p, dict) and p.get("type") == "text"]
    return "\n\n".join(x for x in parts if x)


def _start_time(pid: int) -> float:
    """When a process started (epoch seconds), 0.0 if it cannot be told: pid and start time identify a process."""
    try:
        out = running_process_start(pid)
        return time.mktime(time.strptime(out, "%a %b %d %H:%M:%S %Y"))
    except (OSError, ValueError, subprocess.SubprocessError):
        return 0.0


def _merge(a: Dict[str, Any], b: Dict[str, Any]) -> Dict[str, Any]:
    """Deep merge as today's backend does it: permission rules are ordered lists that add up."""
    out = dict(a)
    for k, v in b.items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = _merge(out[k], v)
        elif isinstance(v, list) and isinstance(out.get(k), list) and k == "permissions":
            out[k] = out[k] + v
        else:
            out[k] = v
    return out


def _tool_rules(o: Dict[str, Any]) -> List[Dict[str, str]]:
    """The agent's own options as rules: disallowed_tools deny, add_dirs allow outside access to those folders only."""
    raw = o.get("disallowed_tools")
    tools = raw if isinstance(raw, list) else str(raw or "").split(",")
    rules = [{"action": str(t).strip(), "resource": "*", "effect": "deny"} for t in tools if str(t).strip()]
    try:
        pm = normalize_permission_mode(o.get("permission_mode")) if o.get("permission_mode") else ""
    except ValueError:
        pm = ""
    if pm == "plan":
        for write_tool in ("edit", "write", "patch", "shell", "bash"):
            rules.append({"action": write_tool, "resource": "*", "effect": "deny"})
    dirs = o.get("add_dirs")
    for d in (shlex.split(dirs) if isinstance(dirs, str) else [str(x) for x in dirs or []]):
        rules.append({"action": "external_directory", "resource": os.path.join(os.path.expanduser(d), "*"),
                      "effect": "allow"})
    return rules


class OpenCodeAdapter(BaseAdapter):
    backend = "opencode"
    caps = Caps(sends_while_writing=True, reconnects=True, job_record=True, wakes_itself=True, receipts=True,
                shares_terminal=True, compacts=True, stops_jobs=False, interrupts_turn=True)
    poll_every = 1.0  # seconds between two reads of the session
    stop_grace = 5.0  # seconds from SIGTERM to SIGKILL

    def __init__(self, clock: Any, exe: str = "opencode"):
        super().__init__(clock)
        self.exe = exe
        self.agent = self.sid = self.cwd = self.pw = ""
        self.port = self.pid = 0
        self.pstart = 0.0
        self.auto = True
        self.legacy = False
        self._turn_token = ""
        self.dir = Path(".")
        self.popen: Any = None
        self.attached = self._gone = False
        self._stopping: Optional[Tuple[float, List[int]]] = None  # (SIGKILL deadline, job pids)
        self._queue: List[AgentEvent] = []
        self._send_next_queue: List[Tuple[str, str]] = []
        self._wire_ids: Dict[str, str] = {}
        self._wire_seq: int = 0
        self._reload_on_next_send = False
        self._compacting_now = False
        self._reset_reading("")

    def _reset_reading(self, pos: str) -> None:
        self._shell_directory: Optional[str] = None
        self._anchor = pos
        self._last_key = pos
        self._seen: set = {pos.split(":", 1)[1]} if ":" in pos else set()  # the record the position stands at
        self._open = False
        self._last_tokens = 0
        self._asst: Dict[str, int] = {}
        self._texts: Dict[str, str] = {}
        self._tools: Dict[str, bool] = {}
        self._tool_calls: Dict[str, str] = {}
        self._known: Dict[str, Job] = {}
        self._kind: Dict[str, str] = {}
        self._ended: Dict[str, Job] = {}
        self._compacted: set = set(self._seen)
        self._compact_errors = SimpleQueue()
        self._model = ""
        self._last_poll = -1e18
        self._exit_reported = self._lost = False

    # ------------------------------------------------------------------------------------------------- server

    def _call(self, method: str, path: str, body: Any = None, timeout: float = 10.0, *,
              directory: Optional[str] = None) -> Tuple[int, Any]:
        if not (self.port and self.attached):
            raise AdapterError("opencode server is not connected")
        return _request(self.port, self.pw, self.cwd if directory is None else directory, method, path, body, timeout)

    def _spawn(self, argv: List[str], env: Dict[str, str], cwd: str, log: Any) -> Any:
        """Start a server process of its own (a session of its own, so it can be signalled as a group)."""
        try:
            return subprocess.Popen(argv, env=env, cwd=cwd or None, stdin=subprocess.DEVNULL, stdout=log,
                                    stderr=subprocess.STDOUT, start_new_session=True)
        except FileNotFoundError as e:
            raise AdapterError(f"opencode executable not found: {e}", ErrorClass.MISSING_CLI) from e

    def _spawn_server(self, cwd: str, extra_env: Dict[str, str], log_path: Path, port: int, pw: str) -> Any:
        env = {**os.environ, **extra_env, "OPENCODE_SERVER_PASSWORD": pw, "OPENCODE_PASSWORD": pw}
        fd = os.open(log_path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        os.chmod(log_path, 0o600)
        with os.fdopen(fd, "ab") as log:
            return self._spawn([self.exe, "serve", "--hostname", "127.0.0.1", "--port", str(port)], env, cwd, log)

    def _wait_up(self, popen: Any, port: int, pw: str, cwd: str) -> None:
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            if popen.poll() is not None:
                raise AdapterError("opencode serve exited at startup (see its log)", ErrorClass.TRANSIENT)
            try:
                if self._probe_api(port, pw, cwd, timeout=2):
                    return
            except AdapterError:
                pass
            time.sleep(0.2)
        if popen.poll() is None:  # our own child, not reaped: its pid is ours
            self._signal(popen.pid, signal.SIGKILL, verified=True)
        raise AdapterError("opencode serve did not come up in 30 s", ErrorClass.TRANSIENT)

    def _probe_api(self, port: int, pw: str, cwd: str, timeout: float) -> bool:
        status, info = _request(port, pw, cwd, "GET", "/api/info", timeout=timeout)
        if status == 200 and isinstance(info, dict):
            self.legacy = False
            self.caps = type(self).caps
            return True
        status, info = _request(port, pw, cwd, "GET", "/global/health", timeout=timeout)
        if status != 200 or not isinstance(info, dict) or info.get("healthy") is not True:
            return False
        self.legacy = True
        # 1.19.6 accepts prompt_async during a tool call. Its /api prompt
        # endpoint uses a different execution path and cannot steer this session.
        step_input = info.get("version") == "1.19.6"
        self.caps = replace(type(self).caps, sends_while_writing=step_input, single_pending=step_input,
                            job_record=False, wakes_itself=False, interrupts_turn=step_input)
        return True

    def _info_path(self) -> Path:
        return self.dir / "server.json"

    def _write_info(self, **change: Any) -> None:
        info = {**self._read_info(), **change}
        tmp = self._info_path().with_suffix(".tmp")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(json.dumps(info))
        os.replace(tmp, self._info_path())

    def _read_info(self) -> Dict[str, Any]:
        try:
            return json.loads(self._info_path().read_text())
        except (OSError, ValueError):
            return {}

    def _live(self, pid: int, pstart: float) -> bool:
        """The process is ours and running: same pid and same start time (never a reused pid)."""
        if not pid:
            return False
        if self.popen is not None and self.popen.pid == pid:
            return self.popen.poll() is None
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        except PermissionError:
            pass
        return pstart > 0 and abs(_start_time(pid) - pstart) <= 2

    def _signal(self, pid: int, sig: int, verified: bool = False, pstart: float = 0.0) -> None:
        """Signal a server (its whole group if it leads one) only when it is verified to be ours."""
        if not pid or not (verified or self._live(pid, pstart)):
            return
        try:
            os.killpg(pid, sig) if os.getpgid(pid) == pid else os.kill(pid, sig)
        except OSError:
            pass

    def _adopt(self, *, want_config_digest: Optional[str] = None) -> bool:
        """Join the server of server.json if it lives and answers to its own password."""
        info = self._read_info()
        if want_config_digest is not None and info.get("config_digest", "") != want_config_digest:
            return False
        try:
            pw = (self.dir / "password").read_text().strip()
        except OSError:
            return False
        pid, pstart = int(info.get("pid") or 0), float(info.get("pstart") or 0)
        if not self._live(pid, pstart):
            return False
        try:
            ok = self._probe_api(int(info["port"]), pw, info.get("cwd", ""), timeout=3)
        except (AdapterError, KeyError, ValueError):
            ok = False
        if ok:
            self.pid, self.pstart, self.port, self.pw = pid, pstart, int(info["port"]), pw
            self.cwd, self.auto, self.attached = info.get("cwd", ""), bool(info.get("auto", True)), True
        return ok

    # ------------------------------------------------------------------------------------------------ start

    @staticmethod
    def _mcp_opencode_entry(spec: AgentSpec) -> Dict[str, Any]:
        mcp = extract_spec_mcp(spec)
        if not mcp:
            return {}
        entry = mcp.get("opencode_mcp")
        if isinstance(entry, dict):
            return entry
        if mcp.get("url") and mcp.get("token"):
            return build_client_config(
                backend="opencode",
                url=str(mcp["url"]),
                token=str(mcp["token"]),
                run_dir=spec.run_dir,
                agent=spec.agent,
            )["opencode_mcp"]
        return {
            "orch": {
                "type": "local",
                "command": [mcp["command"], *list(mcp.get("args") or ())],
                "environment": dict(mcp.get("env") or {}),
                "enabled": True,
            }
        }

    def _server_config(self, spec: AgentSpec) -> Tuple[str, Optional[str]]:
        """(OPENCODE_CONFIG_CONTENT or "", the agent name): today's OpenCodeBackend.config() for this agent."""
        o = spec.choice.options or {}
        cfg: Dict[str, Any] = {}
        agent = str(o["agent"]) if o.get("agent") else None
        if o.get("system_prompt_mode") == "replace" and spec.system_prompt:
            agent = agent or "orch-" + re.sub(r"[^A-Za-z0-9_-]", "-", spec.role.value or "agent")
            cfg["agents"] = {agent: {"mode": "primary", "system": spec.system_prompt}}
        rules = _tool_rules(o)
        if rules:
            cfg["permissions"] = rules
        mcp_map = self._mcp_opencode_entry(spec)
        if mcp_map:
            cfg["mcp"] = mcp_map
        if isinstance(o.get("config"), dict):
            cfg = _merge(cfg, o["config"])
        if not cfg:
            return "", agent
        own = spec.choice.env.get("OPENCODE_CONFIG_CONTENT", os.environ.get("OPENCODE_CONFIG_CONTENT"))
        try:
            base = json.loads(own) if own else {}
        except ValueError:
            base = {}
        return json.dumps(_merge(base if isinstance(base, dict) else {}, cfg)), agent

    def start(self, spec: AgentSpec, session: Optional[SessionRef]) -> ProcRef:
        o = spec.choice.options or {}
        self.spec, self.agent, self.cwd, self._gone = spec, spec.agent, spec.cwd, False
        self.exe = str(o.get("executable", self.exe))
        try:
            pm = normalize_permission_mode(o.get("permission_mode")) if o.get("permission_mode") else ""
        except ValueError:
            pm = ""
        if pm:
            self.auto = pm in ("autoEdit", "fullAuto", "bypassPermissions")
        else:
            self.auto = bool(o.get("auto", True))
        self.dir = Path(spec.run_dir or tempfile.mkdtemp(prefix="orch-oc-")) / "cli" / spec.agent
        self.dir.mkdir(parents=True, exist_ok=True)
        os.chmod(self.dir, 0o700)
        self.wait_stopped()
        config, agent = self._server_config(spec)
        digest_src = f"{config}|pm={pm}" if pm else config
        cfg_digest = hashlib.sha256(digest_src.encode("utf-8")).hexdigest() if digest_src else ""
        adopted = self._adopt(want_config_digest=cfg_digest)
        if not adopted:
            info = self._read_info()
            self._signal(int(info.get("pid") or 0), signal.SIGTERM, pstart=float(info.get("pstart") or 0))
            port, pw = _free_port(), secrets.token_urlsafe(24)
            env = dict(spec.choice.env)
            if config:
                env["OPENCODE_CONFIG_CONTENT"] = config
            self.popen = self._spawn_server(spec.cwd, env, self.dir / "server.log", port, pw)
            self.pid, self.port, self.pw, self.attached = self.popen.pid, port, pw, True
            self.pstart = _start_time(self.pid)
            fd = os.open(self.dir / "password", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w") as f:
                f.write(pw)
            self._write_info(pid=self.pid, pstart=self.pstart, port=port, cwd=spec.cwd, agent=spec.agent,
                             exe=self.exe, started=self.clock.now(), auto=self.auto, sid="",
                             config_digest=cfg_digest)
            try:
                self._wait_up(self.popen, port, pw, spec.cwd)
            except AdapterError:
                self.attached = False
                raise
        changed = SessionChange.NEW
        old_sid, old_pos = self.sid, self._anchor
        sid = session.session_id if session else ""
        if sid:
            prefix = "" if self.legacy else "/api"
            status, data = self._call("GET", f"{prefix}/session/{sid}")
            if status == 404 and SESSION_GONE.search(_tag(data)):
                self._reset_reading("")
                self.sid = ""
                self._queue.append(self._ev(SessionChanged, f"lost:{sid}", stream=sid, session_id=sid,
                                            change=SessionChange.LOST, detail="session not found"))
                return self._proc()
            if status != 200:
                raise _fail(status, data, "session")
            if not self.legacy:
                self._set_model(sid, data, spec.choice)
            changed = SessionChange.RESUMED
        else:
            sid = self._create(spec, agent)
            self._write_info(system_pending=bool(spec.system_prompt) and (not agent or bool(spec.fork_from) or self.legacy))
            (self.dir / "system.txt").write_text(spec.system_prompt or "")
        keep = sid == old_sid and bool(old_pos)
        self.sid = sid
        if not keep:
            self._reset_reading(self._boundary())
        else:
            self._reset_reading(self._latest() if old_pos == CLOSED else old_pos)
        self._write_info(sid=sid, model=self._model_body(spec.choice))
        uid = f"attach:{secrets.token_hex(16)}" if adopted else f"start:{self.pid}"
        self._queue.append(self._ev(SessionChanged, uid, session_id=sid, change=changed))
        return self._proc()

    def _proc(self) -> ProcRef:
        self.proc = ProcRef(pid=self.pid, started=self.pstart, endpoint=f"http://127.0.0.1:{self.port}",
                            output_file=str(self.dir / "server.log"), stream=self.sid, read_pos=self._anchor)
        return self.proc

    def _model_body(self, choice: Choice) -> Dict[str, Any]:
        m: Dict[str, Any] = {"id": choice.model, "providerID": choice.provider}
        if choice.effort and choice.effort != "default":
            m["variant"] = choice.effort
        return m

    def _create(self, spec: AgentSpec, agent: Optional[str]) -> str:
        prefix = "" if self.legacy else "/api"
        if spec.fork_from:
            status, result = self._call("POST", f"{prefix}/session/{spec.fork_from}/fork", {})
            if status in (200, 201) and isinstance(result, dict):
                child = (result.get("data") or result).get("id")
                if child and child != spec.fork_from:
                    return child
        if self.legacy:
            status, result = self._call("POST", "/session", {"title": f"orch {spec.agent}"})
            if status == 200 and isinstance(result, dict) and result.get("id"):
                return result["id"]
            raise _fail(status, result, "create session")
        body: Dict[str, Any] = {"location": {"directory": spec.cwd}, "title": f"orch {spec.agent}",
                                "permissions": DENY + _tool_rules(spec.choice.options or {}) +
                                               [{"action": "question", "resource": "*", "effect": "deny"}]}
        if spec.choice.model:
            body["model"] = self._model_body(spec.choice)
        if agent:
            body["agent"] = agent
        status, data = self._call("POST", "/api/session", body)
        if status != 200 or not isinstance(data, dict) or not data.get("data", {}).get("id"):
            raise _fail(status, data, "create session")
        sid = data["data"]["id"]
        if (spec.choice.options or {}).get("archived", True):  # kept out of the user's own session list, as today
            self._call("PATCH", f"/api/session/{sid}", {"archived": True})
        return sid

    def session_model(self, target: Choice) -> str:
        """Verify a reopened session selection. Its first reply is verified separately from the transcript."""
        if not self.attached or self.legacy:
            return ""
        try:
            status, info = self._call("GET", f"/api/session/{self.sid}")
        except AdapterError:
            return ""
        row = (info or {}).get("data") or {}
        if status != 200 or row.get("id") != self.sid:
            return ""
        model = row.get("model") or {}
        if (model.get("variant") or "default") != (target.effort or "default"):
            return ""
        return "/".join(x for x in (model.get("providerID"), model.get("id")) if x)

    def _set_model(self, sid: str, session: Any, choice: Choice) -> None:
        """Switch the session's model if it differs. The call accepts anything: only a turn proves the choice."""
        if not choice.model:
            return
        want, have = self._model_body(choice), ((session or {}).get("data") or {}).get("model") or {}

        def selection(m: Dict[str, Any]) -> tuple:
            return m.get("id"), m.get("providerID"), m.get("variant") or "default"

        if selection(have) == selection(want):
            return
        status, data = self._call("POST", f"/api/session/{sid}/model", {"model": want})
        if status not in (200, 204):
            raise _fail(status, data, "switch model")
        status, data = self._call("GET", f"/api/session/{sid}")
        if status != 200:
            raise _fail(status, data, "verify session model")
        actual = ((data or {}).get("data") or {}).get("model") or {}
        if selection(actual) != selection(want):
            raise AdapterError(f"OpenCode session model mismatch: requested {selection(want)}, got {selection(actual)}")

    def _latest(self) -> str:
        """The position of the session's newest record: nothing before it is read."""
        recs = self._records(0, strict=False, pages=1) or []
        return _key(recs[-1]) if recs else ""

    def _boundary(self) -> str:
        """Where to read a session that was already there from: its newest record, or while a turn runs the last
        finished one, so that turn is read from its start and the history is not replayed."""
        recs = self._records(0, strict=False, pages=3) or []
        active = False
        try:
            path = "/session/status" if self.legacy else "/api/session/active"
            status, data = self._call("GET", path)
            if status == 200 and isinstance(data, dict):
                active = self.sid in (data if self.legacy else (data.get("data") or {}))
        except AdapterError:
            pass
        for r in reversed(recs):
            if r.get("type") == "idle" or not active:
                return _key(r)
        return ""

    def reconnect(self, proc: ProcRef) -> bool:
        self.proc = proc
        self.dir = Path(proc.output_file).parent
        info = self._read_info()
        self.agent, self.cwd, self.pid, self.pstart = info.get("agent") or self.dir.name, info.get("cwd", ""), proc.pid, proc.started
        self._reset_reading(proc.read_pos or "")
        self.sid = proc.stream
        self.popen, self._queue = None, []
        same = int(info.get("pid") or 0) == proc.pid and (not proc.started or
                                                          abs(float(info.get("pstart") or 0) - proc.started) <= 2)
        if same and self._adopt():
            if self._anchor == CLOSED:
                self._reset_reading(self._latest())
            return True
        self.attached = False
        if same:  # it may still answer: what it wrote before the failure is read before the end is reported
            self.port, self.pw = int(info.get("port") or 0), self._password()
        self._gone = True  # events() reports the exit
        return False

    def _password(self) -> str:
        try:
            return (self.dir / "password").read_text().strip()
        except OSError:
            return ""

    # ------------------------------------------------------------------------------------------------ sending

    def interrupt_turn(self, turn_id: str) -> bool:
        if not self._open or not turn_id or turn_id != self._turn_token:
            return False
        # Session-scoped API. Recheck the durable tail before using it.
        rows = self._records(self._since())
        if rows is None or any(r.get("type") in ("idle", "user", "synthetic") and r.get("id") not in self._seen
                               for r in rows):
            return False
        path = f"/session/{self.sid}/abort" if self.legacy else f"/api/session/{self.sid}/interrupt"
        status, result = self._call("POST", path, {})
        if status != 200:
            return False
        if self.legacy:
            return result is True
        return isinstance(result, dict) and result.get("interrupted") is True

    def reload_system_prompt(self, system_prompt: str) -> bool:
        """Stage updated active-skill system prompt for next activation without waking an idle server (`SC-8`)."""
        if self.spec is not None:
            if self.spec.system_prompt == system_prompt:
                return True
            self.spec.system_prompt = system_prompt
        if self.dir.is_dir():
            try:
                (self.dir / "system.txt").write_text(system_prompt or "")
                self._write_info(system_pending=bool(system_prompt))
            except OSError:
                pass
        self._reload_on_next_send = True
        return True

    def reset_session(self) -> bool:
        self._compact_queued = False
        self._send_next_queue.clear()
        self._reload_on_next_send = False
        self._compacting_now = False
        self.context_usage_pct = None
        self.stop()
        self.wait_stopped()
        return True

    def _after_idle_or_compact(self) -> None:
        if not (self.sid and self.attached) or self._open or self._compacting_now:
            return
        if self._compact_queued:
            self._compact_queued = False
            if self.compact():
                return
        if not self._open and not self._compacting_now and self._send_next_queue:
            next_mid, next_text = self._send_next_queue.pop(0)
            try:
                self._dispatch_prompt(next_mid, next_text, emit_received=False)
                self._delivery[next_mid] = {
                    "delivery_target": "send_next",
                    "receipt": "sent",
                    "label": "Delivered on next user turn",
                }
            except AdapterError:
                self._send_next_queue.insert(0, (next_mid, next_text))

    def _wire_message_id(self, message_id: str) -> str:
        """Return OpenCode-compatible ascending messageID for release `/session` API (or `msg_<id>` on `/api`)."""
        if not self.legacy:
            return "msg_" + message_id
        cached = self._wire_ids.get(message_id)
        if cached:
            return cached
        self._wire_seq = (self._wire_seq + 1) & 0xFFF
        ms = max(0, int(self.clock.now() * 1000))
        prefix = f"{((ms * 4096 + self._wire_seq) & ((1 << 48) - 1)):012x}"
        wire_id = f"msg_{prefix}{message_id}"
        self._wire_ids[message_id] = wire_id
        return wire_id

    @staticmethod
    def _extract_ours(rid: str) -> str:
        if not rid.startswith("msg_"):
            return ""
        m = OURS.match(rid[4:])
        return m.group(1) if m else ""

    def _dispatch_prompt(self, message_id: str, text: str, *, emit_received: bool = True) -> None:
        if self._reload_on_next_send and not self._open and self.spec is not None:
            opts = self.spec.choice.options or {}
            if opts.get("system_prompt_mode") == "replace" and not self._running_jobs():
                self._reload_on_next_send = False
                self.start(self.spec, SessionRef(session_id=self.sid, cwd=self.cwd))
            else:
                self._reload_on_next_send = False
        pending = self._read_info().get("system_pending")
        if pending:  # no native system prompt: it goes in front of the first message (or skill reload delta)
            try:
                system = (self.dir / "system.txt").read_text()
            except OSError:
                system = ""
            if system:
                text = f"<system_instructions>\n{system}\n</system_instructions>\n\n{text}"
        if self.legacy:
            model = self._read_info().get("model") or {}
            body = {"messageID": self._wire_message_id(message_id), "parts": [{"type": "text", "text": text}],
                    "tools": {"question": False}}
            if model.get("id"):
                body["model"] = {"providerID": model["providerID"], "modelID": model["id"]}
            if model.get("variant"):
                body["variant"] = model["variant"]
            status, data = self._call("POST", f"/session/{self.sid}/prompt_async", body)
        else:
            status, data = self._call("POST", f"/api/session/{self.sid}/prompt",
                                      {"id": "msg_" + message_id, "text": text, "delivery": "steer"})
        if status not in ((200, 204) if self.legacy else (200,)):
            raise _fail(status, data, "send")
        if pending:
            self._write_info(system_pending=False)
        if emit_received:
            self._queue.append(self._ev(Received, f"recv:{message_id}", message_id=message_id))

    def send(self, message_id: str, text: str, *, delivery: str = "") -> None:
        req = (delivery or "").strip().lower()
        if req not in ("", "steer", "send_next"):
            raise AdapterError(f"unsupported delivery mode: {delivery!r}", ErrorClass.OTHER)
        if not self.sid:
            raise AdapterError("no session is open", ErrorClass.OTHER)
        self._delivery[message_id] = describe_delivery_target(
            self.backend, self.caps, req, turn_running=self._open
        )
        if self._open and req == "send_next":
            self._send_next_queue.append((message_id, text))
            self._queue.append(self._ev(Received, f"recv:{message_id}", message_id=message_id))
            return
        self._dispatch_prompt(message_id, text, emit_received=True)

    def arrived(self, message_id: str) -> Optional[bool]:
        if not (self.sid and self.attached):
            return None
        try:
            prefix = "" if self.legacy else "/api"
            wire_id = self._wire_ids.get(message_id, "msg_" + message_id) if self.legacy else "msg_" + message_id
            status, data = self._call("GET", f"{prefix}/session/{self.sid}/message/{wire_id}")
            if status == 200:
                return isinstance(data, dict) or None
            if self.legacy:
                return False if status == 404 else None
            status, data = self._call("GET", f"/api/session/{self.sid}/inbox")
        except AdapterError:
            return None
        if status != 200:
            return None if status >= 500 else False
        if not isinstance(data, dict):  # this build cannot tell us if the prompt is still queued
            return None
        return any(i.get("id") == "msg_" + message_id for i in data.get("data") or [])

    # ------------------------------------------------------------------------------------------------ reading

    def _ev(self, cls: type, uid: str, pos: str = "", stream: Optional[str] = None, at: float = 0.0,
            **kw: Any) -> AgentEvent:
        return cls(agent=self.agent, at=at or self.clock.now(), stream=self.sid if stream is None else stream,
                   pos=pos, uid=uid, **kw)

    def events(self) -> Iterator[AgentEvent]:
        out, self._queue = self._queue, []
        try:
            failure = self._compact_errors.get_nowait()
        except Empty:
            pass
        else:
            self._compacting_now = False
            out.append(self._ev(SessionChanged, "compact-failed:" + secrets.token_hex(8), session_id=self.sid,
                                change=SessionChange.COMPACT_FAILED, detail=failure))
            self._after_idle_or_compact()
        if self._stopping:
            out += self._stop_events()
        elif self.attached and self.sid:
            out += self._poll()
        elif self._gone:
            out += self._exit_events()
        return iter(out)

    def _close(self) -> str:
        """An open turn that Orch closed: the position is CLOSED, so nothing before now is read again."""
        self._anchor, self._open = CLOSED, False
        return CLOSED

    @property
    def exited(self) -> bool:
        return self._exit_reported

    def _exit_events(self) -> List[AgentEvent]:
        if self._exit_reported:
            return []
        out: List[AgentEvent] = []
        if self.sid and self.port and self.pw and self._anchor != CLOSED:
            # what the server wrote before it went (or before a failed reconnect): the real end, if there is one
            self.attached = True
            try:
                out += self._process(self._records(self._since(), pages=100))
            except AdapterError:
                pass
            self.attached = False
        self._exit_reported = True
        ended = False
        if self._open:
            ended = True
            out.append(self._ev(TurnEnded, f"end:exit:{self.pid}", self._close(), status=TurnStatus.ERROR,
                                error=ErrorClass.TRANSIENT, detail="opencode server exited", session_id=self.sid,
                                meta={"cli_exit": True}))
        out.append(self._ev(ProcessExited, f"exit:{self.pid}", self._anchor, detail="opencode server exited",
                            reported=ended, interrupted_turn=ended))
        self.attached = False
        return out

    def _since(self) -> int:
        return int(self._anchor.split(":")[0] or 0) if self._anchor else 0

    def _poll(self) -> List[AgentEvent]:
        if not self._live(self.pid, self.pstart):
            return self._exit_events()
        now = self.clock.now()
        if now - self._last_poll < self.poll_every:
            return []
        self._last_poll = now
        try:
            recs = self._records(self._since())
        except AdapterError:
            return []
        if recs is None:  # the server says: no such session (SES-2)
            if self._lost:
                return []
            self._lost = True
            if self._open:
                return [self._ev(TurnEnded, f"end:lost:{self.sid}", self._close(), status=TurnStatus.ERROR,
                                 error=ErrorClass.SESSION_LOST, detail="session not found", session_id=self.sid)]
            return [self._ev(SessionChanged, f"lost:{self.sid}", session_id=self.sid, change=SessionChange.LOST,
                             detail="session not found")]
        out = self._process(recs)
        try:
            self._answer_requests()
        except AdapterError:
            pass
        return out

    def _process(self, recs: Optional[List[Dict[str, Any]]]) -> List[AgentEvent]:
        out: List[AgentEvent] = []
        for rec in recs or []:
            start = self._anchor
            made = self._record(rec)
            self._last_key = _key(rec)
            if not self._open:
                self._anchor = self._last_key
            at = _created(rec) / 1000.0
            for i, (cls, uid, kw) in enumerate(made):
                pos = "" if cls is Text else (start if i < len(made) - 1 else self._anchor)
                out.append(self._ev(cls, uid, pos, at=at, **kw))
        return out

    def _records(self, since: int, strict: bool = True, pages: int = 100) -> Optional[List[Dict[str, Any]]]:
        """The session's records from `since` (ms) on, oldest first; None: no such session. Pages back until older than
        `since`; where that takes more than `pages` pages it raises (strict) instead of giving part of it."""
        if self.legacy:
            return self._legacy_records(since)
        recs: List[Dict[str, Any]] = []
        cursor, limit = "", 20
        for _ in range(pages):
            # a cursor carries its own direction: the server refuses it together with `order`
            status, data = self._call("GET", f"/api/session/{self.sid}/message?limit={limit}" +
                                      (f"&cursor={quote(cursor)}" if cursor else "&order=desc"))
            if status == 404 and SESSION_GONE.search(_tag(data)):
                return None
            if status != 200:
                raise _fail(status, data, "read messages")
            page = [r for r in (data or {}).get("data") or [] if isinstance(r, dict)]
            recs += page
            cursor, limit = ((data or {}).get("cursor") or {}).get("next") or "", 50
            if not page or not cursor or min(_created(r) for r in page) < since:
                break
        else:
            if strict:
                raise AdapterError("too many records to read the session in one go", ErrorClass.TRANSIENT)
        recs.reverse()
        recs.sort(key=_created)
        return [r for r in recs if _created(r) >= since]

    def _legacy_records(self, since: int) -> Optional[List[Dict[str, Any]]]:
        status, rows = self._call("GET", f"/session/{self.sid}/message")
        if status == 404:
            return None
        if status != 200 or not isinstance(rows, list):
            raise _fail(status, rows, "read messages")
        records = []
        # A persisted user row acknowledges admission, even during generation.
        # Only the next assistant step with that parent proves consumption.
        steps = {}
        if self.caps.single_pending:
            for row in rows:
                info = row["info"]
                if info["role"] == "assistant" and info.get("parentID") and not info.get("summary"):
                    steps.setdefault(info["parentID"], info["time"]["created"])
        for row in rows:
            info, parts = row["info"], row["parts"]
            if info["role"] == "user":
                if any(p.get("type") == "compaction" for p in parts):
                    continue
                taken = info["time"]
                if self.caps.single_pending:
                    if info["id"] not in steps:
                        continue
                    taken = {"created": steps[info["id"]]}
                records.append({"id": info["id"], "time": taken, "type": "user",
                                "text": _text_of({"content": parts})})
                continue
            if info.get("summary"):
                if completed := info["time"].get("completed"):
                    records.append({"id": info["id"], "time": {"created": completed}, "type": "compaction",
                                    "status": "failed" if info.get("error") else "completed"})
                continue
            records.append({"id": info["id"], "time": info["time"], "type": "assistant",
                            "model": {"id": info["modelID"], "providerID": info["providerID"]},
                            "tokens": info.get("tokens"),
                            "content": [{**p, "name": p["tool"]} if p["type"] == "tool" else p for p in parts]})
            completed = info["time"].get("completed")
            err = info.get("error")
            if completed and (err or info.get("finish") not in (None, "tool-calls", "unknown")):
                error = {"type": err.get("name"), **(err.get("data") or {})} if err else None
                records.append({"id": info["id"] + "-idle", "time": {"created": completed}, "type": "idle",
                                "outcome": "failed" if err else "completed", "error": error})
        # Release OpenCode can go idle after a tool error without writing a final assistant step.
        if rows and records and rows[-1]["info"]["role"] == "assistant" and records[-1]["type"] == "assistant":
            idle = self._legacy_failed_tool_idle(rows[-1], since)
            if idle:
                records.append(idle)
        return sorted((r for r in records if _created(r) >= since), key=_created)

    def _legacy_failed_tool_idle(self, row: Dict[str, Any], since: int) -> Optional[Dict[str, Any]]:
        info = row["info"]
        completed = info["time"].get("completed")
        if (info.get("finish") != "tool-calls" or not completed or completed <= since
                or self.clock.now() - completed / 1000 < 2):
            return None
        tools = [part for part in row["parts"] if part.get("type") == "tool"]
        failed = [part for part in tools if part["state"]["status"] == "error"]
        if not failed or any(part["state"]["status"] not in ("error", "completed") for part in tools):
            return None
        status, sessions = self._call("GET", "/session/status")
        if status != 200 or not isinstance(sessions, dict):
            return None
        if self.sid in sessions and sessions[self.sid].get("type") != "idle":
            return None
        # A successful follow-up could have finished between the transcript and status reads.
        status, tail = self._call("GET", f"/session/{self.sid}/message?limit=1")
        if status != 200 or not isinstance(tail, list) or tail != [row]:
            return None
        report = ["OpenCode stopped after a failed tool call: " + ", ".join(part["tool"] for part in failed) + "."]
        for part in failed:
            if part["tool"] == "question":
                payload = part["state"].get("input")
                questions = payload.get("questions") if isinstance(payload, dict) else None
                for question in questions if isinstance(questions, list) else []:
                    if isinstance(question, dict) and isinstance(question.get("question"), str):
                        report.append(question["question"])
        return {"id": info["id"] + "-idle", "time": {"created": completed}, "type": "idle",
                "handoff": "\n".join(report)}

    def _record(self, rec: Dict[str, Any]) -> List[Tuple[type, str, Dict[str, Any]]]:
        """The events one record gives; updates the reading state."""
        rid, kind = str(rec.get("id") or ""), rec.get("type")
        if kind in ("user", "synthetic", "idle"):
            if rid in self._seen:
                return []
            self._seen.add(rid)
        if kind == "user":
            mine = self._extract_ours(rid)
            if not self._open:
                return self._begin(rid, (mine,) if mine else ())
            return [(Received, f"took:{rid}", {"message_id": mine, "taken": True})] if mine else []
        if kind == "synthetic":
            return self._synthetic(rec, rid)
        if kind == "assistant":
            return self._assistant(rec, rid)
        if kind == "idle":
            return self._idle(rec, rid)
        if kind == "compaction" and rec.get("status") in ("completed", "failed") and rid not in self._compacted:
            self._compacted.add(rid)
            self._compacting_now = False
            change = SessionChange.COMPACTED if rec["status"] == "completed" else SessionChange.COMPACT_FAILED
            if change == SessionChange.COMPACTED:
                self.context_usage_pct = None
                self._last_tokens = 0
            self._after_idle_or_compact()
            return [(SessionChanged, f"compact:{rid}", {"session_id": self.sid, "change": change})]
        return []

    def _begin(self, rid: str, ids: Tuple[str, ...]) -> List[Tuple[type, str, Dict[str, Any]]]:
        self._open = True
        self._model = ""  # record the actual model for this turn, even when unchanged
        self._texts = {}
        self._last_tokens = 0
        self._turn_token = rid
        return [(TurnStarted, f"start:{rid}", {"message_ids": ids, "cli_turn_id": rid})]

    def _synthetic(self, rec: Dict[str, Any], rid: str) -> List[Tuple[type, str, Dict[str, Any]]]:
        md = rec.get("metadata") or {}
        made: List[Tuple[type, str, Dict[str, Any]]] = []
        cli = str(md.get("shellID") or md.get("jobID") or "")
        if cli:
            jid = job_id(self.agent, cli)
            code = md.get("exit")
            code = int(code) if isinstance(code, (int, float)) else None
            prior = self._known.get(jid) or self._ended.get(jid) or Job(id=jid)
            command, started = prior.command, prior.started
            if md.get("shellID") and not command:  # a reconnect may miss the original tool call
                try:
                    sh = self._shell(cli) or {}
                except AdapterError:
                    sh = {}  # missing metadata must not prevent the completion or wake-up
                command = str(sh.get("command") or "")
                started = ((sh.get("time") or {}).get("started") or 0) / 1000.0 or started
            label = " ".join(command.split())[:200] or prior.label or cli
            self._ended[jid] = Job(id=jid, agent=self.agent, label=label, started=started, state=JobState.ENDED,
                                   exit_code=code, ended=_created(rec) / 1000.0, command=command)
            self._known.pop(jid, None)
            made.append((JobEnded, f"jobend:{cli}", {"job_id": jid, "exit_code": code}))
            if self._open:
                made.append((JobNoticed, f"noticed:{rid}", {"job_id": jid}))
                return made
        if not self._open:  # the server woke the session by itself (JOB-4)
            made += self._begin(rid, ())
        return made

    def _assistant(self, rec: Dict[str, Any], rid: str) -> List[Tuple[type, str, Dict[str, Any]]]:
        made: List[Tuple[type, str, Dict[str, Any]]] = []
        if not self._open:  # its turn began before the position we read from
            made += self._begin(rid, ())
        m = rec.get("model") if isinstance(rec.get("model"), dict) else {}
        model = "/".join(x for x in (m.get("providerID"), m.get("id")) if x)
        if model and model != self._model:
            self._model = model
            made.append((ModelReported, f"model:{rid}", {"model": model}))
        toks = rec.get("tokens") if isinstance(rec.get("tokens"), dict) else (
            rec.get("usage") if isinstance(rec.get("usage"), dict) else {}
        )
        if toks:
            cache = toks.get("cache") if isinstance(toks.get("cache"), dict) else {}
            step_toks = (
                sum(int(toks.get(k) or 0) for k in ("input", "output", "input_tokens", "output_tokens")
                    if isinstance(toks.get(k), (int, float)))
                + sum(int(cache.get(k) or 0) for k in ("read", "write") if isinstance(cache.get(k), (int, float)))
            )
            if step_toks > 0:
                self._last_tokens = step_toks
        for i, part in enumerate(p for p in rec.get("content") or [] if isinstance(p, dict) and p.get("type") == "tool"):
            made += self._tool(part, f"{rid}:{i}", _created(rec) / 1000.0)
        text = _text_of(rec)
        if text:
            self._texts[rid] = text
        done = self._asst.get(rid, 0)
        if len(text) > done:
            made.append((Text, f"text:{rid}:{len(text)}", {"text": text[done:], "block_id": rid}))
            self._asst[rid] = len(text)
        return made

    def _tool(self, part: Dict[str, Any], fallback: str, at: float) -> List[Tuple[type, str, Dict[str, Any]]]:
        made: List[Tuple[type, str, Dict[str, Any]]] = []
        tid = str(part.get("id") or fallback)
        state = part.get("state") if isinstance(part.get("state"), dict) else {}
        status = state.get("status")
        inp, md = state.get("input"), state.get("metadata")
        running = status in ("streaming", "running")
        finished = status in ("completed", "error")
        name = str(part.get("name") or "tool")
        call = name + "\n" + json.dumps(inp, ensure_ascii=False, indent=2) if isinstance(inp, dict) else ""
        first = tid not in self._tools
        updated = bool(self._tools.get(tid) and call and call != self._tool_calls.get(tid))
        if (running or finished) and (first or updated):
            self._tools[tid] = True
            if call:
                self._tool_calls[tid] = call
            detail = (inp.get("description") or inp.get("command") or inp.get("filePath")) if isinstance(inp, dict) else ""
            label = name + (": " + " ".join(str(detail).split())[:200] if detail else "")
            made.append((ToolStart, f"{'toolstart' if first else 'toolupdate'}:{tid}",
                         {"tool_id": tid, "label": label, "call": call}))
        # A foreground shell may return control to the agent while OpenCode keeps the command running.
        if isinstance(inp, dict) and isinstance(md, dict) and (inp.get("background") is True or
                (name == "shell" and status == "completed" and md.get("status") == "running")):
            cli = str(md.get("shellID") or "")
            jid = job_id(self.agent, cli)
            if cli and jid not in self._known and jid not in self._ended:
                command = str(inp.get("command") or "")
                label = " ".join(str(command or inp.get("description") or cli).split())[:200]
                t = part.get("time") if isinstance(part.get("time"), dict) else {}
                started = (t.get("ran") or t.get("created") or at * 1000) / 1000.0
                self._kind[jid] = "shell"
                self._known[jid] = Job(id=jid, agent=self.agent, label=label, started=started,
                                       last_progress=started, command=command)
                made.append((JobStarted, f"jobstart:{cli}", {"job": self._known[jid]}))
        if finished and self._tools.get(tid):
            self._tools[tid] = False
            self._tool_calls.pop(tid, None)
            made.append((ToolEnd, f"toolend:{tid}", {"tool_id": tid}))
        return made

    def _compute_context_usage_pct(self) -> Optional[float]:
        if self._last_tokens <= 0:
            return None
        opts = (self.spec.choice.options or {}) if self.spec else {}
        win = opts.get("context_window") or self._read_info().get("context_window")
        if not isinstance(win, (int, float)) or win <= 0:
            return None
        self.context_tokens_used = int(self._last_tokens)
        self.context_window = int(win)
        return round(max(0.0, min(100.0, (float(self._last_tokens) / float(win)) * 100.0)), 2)

    def _idle(self, rec: Dict[str, Any], rid: str) -> List[Tuple[type, str, Dict[str, Any]]]:
        if not self._open:  # a repeated message id makes an empty idle record; a compaction has none of its own turn
            return []
        self._open = False
        outcome, err = rec.get("outcome"), rec.get("error")
        kw: Dict[str, Any] = {"text": rec.get("handoff") or "\n\n".join(self._texts.values()),
                              "session_id": self.sid}
        meta: Dict[str, Any] = {}
        pct = self._compute_context_usage_pct()
        if pct is not None:
            self.context_usage_pct = pct
            meta["context_usage_pct"] = pct
            if self.context_tokens_used > 0:
                meta["context_tokens_used"] = self.context_tokens_used
            if self.context_window > 0:
                meta["context_window"] = self.context_window
        elif self._last_tokens > 0:
            self.context_tokens_used = int(self._last_tokens)
            meta["context_tokens_used"] = self.context_tokens_used
        if outcome == "interrupted" or (isinstance(err, dict) and err.get("type") == "MessageAbortedError"):
            meta["interrupted"] = True
            kw.update(status=TurnStatus.ERROR, error=ErrorClass.TRANSIENT, detail="turn interrupted")
        elif outcome == "failed" or err:
            kw.update(status=TurnStatus.ERROR, error=self._error_class(err), detail=self._error_text(err))
            if isinstance(err, dict) and isinstance(err.get("retryAfterMs"), (int, float)):
                kw["retry_after"] = err["retryAfterMs"] / 1000.0
        if meta:
            kw["meta"] = meta
        self._after_idle_or_compact()
        return [(TurnEnded, f"end:{rid}", kw)]

    @staticmethod
    def _error_text(err: Any) -> str:
        if _session_input_too_long(err):
            return "provider.internal: session history exceeds the provider message token limit"
        if isinstance(err, dict):
            return f"{err.get('type', '')}: {err.get('message', '')}"[:300]
        return str(err or "turn failed")[:300]

    def _error_class(self, err: Any) -> ErrorClass:
        text = self._error_text(err)
        kind = str(err.get("type", "")).lower() if isinstance(err, dict) else ""
        status = err.get("status") if isinstance(err, dict) else None
        if SESSION_GONE.search(text) or missing_signature_history(text) or _session_input_too_long(err):
            return ErrorClass.SESSION_LOST
        if any(w in kind for w in BILLING_TYPES) or classify_error(text) == ErrorClass.BILLING:
            return ErrorClass.BILLING
        if kind.startswith(("provider.auth", "provider.no-route")):
            return ErrorClass.OTHER
        if any(w in kind for w in TRANSIENT_TYPES) or (isinstance(status, int) and (status == 429 or status >= 500)):
            return ErrorClass.TRANSIENT
        return classify_error(text)

    # ----------------------------------------------------------------------------------- permissions and forms

    def _family(self) -> set:
        """The session and the child sessions of its subagents."""
        fam = {self.sid}
        for j in self._job_records(descendants=True):
            fam |= {j.get("sessionID"), j.get("childSessionID")}
        return fam

    def _answer_requests(self) -> None:
        """Answer what still asks, as `opencode run` does: allow once when auto, else reject; cancel question forms."""
        if self.legacy:
            self._answer_legacy_requests()
            return
        status, data = self._call("GET", "/api/permission/request")
        asks = (data or {}).get("data") or [] if status == 200 else []
        status, data = self._call("GET", "/api/question/request")
        questions_supported = status == 200 and isinstance(data, dict)
        if not questions_supported:
            status, data = self._call("GET", "/api/form")
        questions = data.get("data") or [] if status == 200 and isinstance(data, dict) else []
        if not (asks or questions):
            return
        fam = self._family()
        for r in asks:
            if r.get("sessionID") in fam:
                body: Dict[str, Any] = {"decision": "once"} if self.auto else \
                    {"decision": "reject", "message": "Nobody is here to approve this: it was not allowed"}
                self._call("POST", f"/api/session/{r['sessionID']}/permission/{r['id']}/reply", body)
        for q in questions:
            sid, qid = q.get("sessionID"), q["id"]
            if sid not in fam:
                continue
            if questions_supported:
                self._call("POST", f"/api/session/{sid}/question/{qid}/reject")
            else:
                msg = quote("Call the Orch 'ask' MCP tool and end your turn instead of opening a question form.")
                self._call("DELETE", f"/api/session/{sid}/form/{qid}?message={msg}")

    def _answer_legacy_requests(self) -> None:
        status, requests = self._call("GET", "/permission")
        if status == 200 and isinstance(requests, list):
            for request in requests:
                if request.get("sessionID") == self.sid:
                    self._call("POST", f"/permission/{request['id']}/reply",
                               {"reply": "once" if self.auto else "reject"})
        status, questions = self._call("GET", "/question")
        if status == 200 and isinstance(questions, list):
            for question in questions:
                if question.get("sessionID") == self.sid:
                    self._call("POST", f"/question/{question['id']}/reject")

    # -------------------------------------------------------------------------------------------------- jobs

    def _shell(self, cli: str) -> Optional[Dict[str, Any]]:
        # Shell IDs are scoped to the exact location string, even for aliases of the same directory.
        if self._shell_directory is None:
            status, session = self._call("GET", f"/api/session/{self.sid}")
            if status != 200:
                raise _fail(status, session, "shell session location")
            location = ((session.get("data") or {}).get("location") or {})
            self._shell_directory = location.get("directory") or self.cwd
        status, data = self._call("GET", f"/api/shell/{cli}", directory=self._shell_directory)
        if status not in (200, 404):
            raise _fail(status, data, "shell status")
        d = (data or {}).get("data") if isinstance(data, dict) else None
        return d if status == 200 and isinstance(d, dict) else None

    def _job_records(self, descendants: bool = False) -> List[Dict[str, Any]]:
        if self.legacy:
            return []
        path = f"/api/experimental/job?sessionID={quote(self.sid)}"
        if descendants:
            path += "&descendants=true"
        status, data = self._call("GET", path)
        # OpenCode builds without the experimental endpoint serve the web app for this path.
        if status == 404 or (status == 200 and isinstance(data, str) and data.lstrip().startswith("<!doctype html>")):
            return []
        if status != 200 or not isinstance(data, dict):
            raise _fail(status, data, "job list")
        return data.get("data") or []

    def _running_jobs(self) -> List[Job]:
        """The session's running jobs. A shell job is checked with GET /api/shell/{id} (a dead server leaves ghosts in
        the list); a subagent job runs while its child session is active."""
        active: Optional[set] = None
        jobs: List[Job] = []
        for j in self._job_records():
            if j.get("sessionID") != self.sid or j.get("status") != "running":
                continue
            kind = j.get("kind")
            command = ""
            if kind == "shell":
                cli = str(j.get("shellID") or j.get("id"))
                sh = self._shell(cli)
                if not sh or sh.get("status") != "running":
                    continue
                command = str(j.get("command") or sh.get("command") or "")
            elif kind == "subagent":
                cli = str(j.get("id"))
                if active is None:
                    st, act = self._call("GET", "/api/session/active")
                    active = set((act or {}).get("data") or {}) if st == 200 else set()
                if j.get("childSessionID") not in active:
                    continue
            else:
                continue
            jid = job_id(self.agent, cli)
            started = ((j.get("time") or {}).get("started") or 0) / 1000.0
            label = " ".join(str(command or j.get("agent") or cli).split())[:200]
            self._kind[jid] = kind
            jobs.append(Job(id=jid, agent=self.agent, label=label, started=started, last_progress=started, command=command))
        return jobs

    def jobs(self) -> List[Job]:
        if not (self.sid and self.attached):
            return []
        running = self._running_jobs()
        for job in running:  # after reconnect there may be no tool-start record left to replay
            if self._kind.get(job.id) == "shell":
                self._known.setdefault(job.id, job)
        ids = {j.id for j in running}
        for jid, job in list(self._known.items()):  # known, but gone from the list: did it end?
            if jid in ids or self._kind.get(jid) != "shell":
                continue
            sh = self._shell(jid.split("/", 1)[1])  # 404: nothing known, the supervisor decides (lost)
            if sh and sh.get("status") in ENDED_SHELL and isinstance(sh.get("exit"), (int, float)):
                t = sh.get("time") if isinstance(sh.get("time"), dict) else {}
                self._ended[jid] = Job(id=jid, agent=self.agent, label=job.label, started=job.started, state=JobState.ENDED,
                                       exit_code=int(sh["exit"]), ended=(t.get("completed") or 0) / 1000.0,
                                       command=job.command)
                self._known.pop(jid)
        return running + [j for j in self._ended.values() if j.id not in ids]

    def _job_pids(self) -> List[Tuple[int, float]]:
        """(pid, start time) of running shell jobs, read just before the server is ended: they may outlive a killed
        one. A pid whose start time cannot be read is left out: it cannot be verified later."""
        pids: List[Tuple[int, float]] = []
        try:
            for j in self._running_jobs():
                sh = self._shell(j.id.split("/", 1)[1]) if self._kind.get(j.id) == "shell" else None
                if sh and sh.get("status") == "running" and int(sh.get("pid") or 0) > 1:
                    pid = int(sh["pid"])
                    if _start_time(pid) > 0:
                        pids.append((pid, _start_time(pid)))
        except AdapterError:
            pass
        return pids

    # --------------------------------------------------------------------------------------------- the rest

    def detach(self) -> None:
        self.attached = False

    def stop(self) -> None:
        if not self.pid or self._stopping:
            return
        if self._exit_reported:  # it is gone already: no signal
            self._info_path().unlink(missing_ok=True)
            return
        pids = self._job_pids() if self.attached and self.sid else []
        self._signal(self.pid, signal.SIGTERM, pstart=self.pstart)
        if self._open:
            self._queue.append(self._ev(TurnEnded, f"stop:{self.pid}", self._close(), status=TurnStatus.STOPPED,
                                        session_id=self.sid))
        self.attached = False
        self._stopping = (self.clock.now() + self.stop_grace, pids)
        for _ in range(5):  # most servers go at once; events() finishes the rest
            if not self._live(self.pid, self.pstart):
                break
            time.sleep(0.1)
        self._queue += self._stop_events()

    def _stop_events(self) -> List[AgentEvent]:
        if not self._stopping:
            return []
        deadline, pids = self._stopping
        if self._live(self.pid, self.pstart):
            if self.clock.now() >= deadline:  # it must be killed: then also what its jobs left
                self._signal(self.pid, signal.SIGKILL, pstart=self.pstart)
                for p, started in pids:
                    self._signal(p, signal.SIGKILL, pstart=started)
            return []
        self._stopping = None
        self._exit_reported = True
        try:
            self._info_path().unlink()
        except OSError:
            pass
        return [self._ev(ProcessExited, f"exit:{self.pid}", self._anchor, asked=True)]

    def wait_stopped(self) -> bool:
        """Finish the pending stop, including killing a server that ignored SIGTERM."""
        end = time.monotonic() + self.stop_grace + 2
        while self._stopping and time.monotonic() < end:
            self._queue += self._stop_events()
            if self._stopping:
                time.sleep(0.1)
        return self._stopping is None

    def compact(self) -> bool:
        if not (self.sid and self.attached) or self._open:
            return False
        try:
            if self.legacy:
                model = self._read_info().get("model") or {}
                provider, name = model.get("providerID"), model.get("id")
                if not (provider and name):
                    status, rows = self._call("GET", f"/session/{self.sid}/message")
                    if status != 200 or not isinstance(rows, list):
                        return False
                    last = next((r["info"] for r in reversed(rows) if r["info"].get("modelID")
                                 and r["info"].get("providerID")), {})
                    provider, name = last.get("providerID"), last.get("modelID")
                if not (provider and name):
                    return False
                # This API answers only once the summary finishes. Poll its transcript for completion
                # so reconnecting Orch also sees the result. Keep a transport rejection scoped to this session.
                path = f"/session/{self.sid}/summarize"
                body = {"providerID": provider, "modelID": name, "auto": False}
                def summarize(port, pw, cwd, errors):
                    try:
                        code, result = _request(port, pw, cwd, "POST", path, body, timeout=600)
                        if code != 200 or result is not True:
                            errors.put("OpenCode declined the summary request.")
                    except AdapterError as exc:
                        errors.put(str(exc))
                self._compacting_now = True
                threading.Thread(target=summarize, args=(self.port, self.pw, self.cwd, self._compact_errors),
                                 daemon=True).start()
                return True
            status, _ = self._call("POST", f"/api/session/{self.sid}/compact", {})
            if status == 200:
                self._compacting_now = True
        except AdapterError:
            return False
        return status == 200

    def schedule_compact(self) -> str:
        if not (self.sid and self.attached):
            return ""
        if not self._open and not self._compacting_now:
            return "started" if self.compact() else ""
        self._compact_queued = True
        return "scheduled"

    def terminal_command(self, spec: AgentSpec, session: SessionRef) -> List[str]:
        d = Path(spec.run_dir) / "cli" / spec.agent
        try:
            port = json.loads((d / "server.json").read_text())["port"]
        except (OSError, ValueError, KeyError) as e:
            raise AdapterError("the opencode server of this agent is not running", ErrorClass.OTHER) from e
        # the password is read from its file by the shell, so it is never in the command or the environment of Orch
        script = (f"cd {shlex.quote(session.cwd or spec.cwd)} && OPENCODE_SERVER_PASSWORD=\"$(cat "
                  f"{shlex.quote(str(d / 'password'))})\" exec {shlex.quote(self.exe)} --server "
                  f"http://127.0.0.1:{port} --session {shlex.quote(session.session_id)}")
        return ["sh", "-c", script]

    def transcript(self, session: SessionRef, since: float) -> Optional[List[Said]]:
        if not (self.attached and self.sid == session.session_id):
            return None
        said: List[Said] = []
        records = self._records(int(since * 1000))
        if records is None:
            return None
        for r in records:
            if _created(r) / 1000.0 <= since:
                continue
            if r.get("type") == "user":
                said.append(Said(USER, str(r.get("text") or ""), _created(r) / 1000.0))
            elif r.get("type") == "assistant" and _text_of(r):
                said.append(Said(self.agent, _text_of(r), _created(r) / 1000.0))
        return said

    def catalog(self) -> List[ModelInfo]:
        """Models with their variants, read from a private server that lives for this call only."""
        tmp = Path(tempfile.mkdtemp(prefix="orch-oc-catalog-"))
        popen = None
        try:
            port, pw = _free_port(), secrets.token_urlsafe(24)
            popen = self._spawn_server(str(tmp), {}, tmp / "server.log", port, pw)
            self._wait_up(popen, port, pw, str(tmp))
            status, data = _request(port, pw, str(tmp), "GET", "/api/model", timeout=20)
        finally:
            if popen is not None and popen.poll() is None:
                self._signal(popen.pid, signal.SIGTERM, verified=True)
                try:
                    popen.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    self._signal(popen.pid, signal.SIGKILL, verified=True)
            for f in tmp.glob("*"):
                f.unlink()
            tmp.rmdir()
        if status != 200:
            raise _fail(status, data, "model list")
        return catalog_from(data)


def catalog_from(data: Any) -> List[ModelInfo]:
    """ModelInfo from GET /api/model; `settings` (which can hold keys) is never read."""
    out: List[ModelInfo] = []
    for m in (data or {}).get("data") or []:
        if not m.get("enabled", True):
            continue
        provider, model = str(m.get("providerID") or ""), str(m.get("modelID") or m.get("id") or "")
        out.append(ModelInfo(id=f"{provider}/{model}", backend="opencode", provider=provider, model=model,
                             label=str(m.get("name") or model),
                             efforts=[str(v.get("id")) for v in m.get("variants") or [] if v.get("id")]))
    return out
