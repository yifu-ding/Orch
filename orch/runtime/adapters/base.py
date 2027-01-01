"""What every adapter shares: the base class with the answers of a CLI that can do nothing special, and two helpers."""
from __future__ import annotations

import os
import re
import subprocess
import sys
import time
from typing import Any, Dict, Iterator, List, Optional

from ..contracts import (AgentEvent, AgentSpec, Caps, Clock, ErrorClass, Job, ModelInfo, ProcRef, Said, SessionRef)


class AdapterError(Exception):
    """A CLI that could not be started, or took no input. `error` says what kind, so recovery can decide."""

    def __init__(self, text: str, error: ErrorClass = ErrorClass.TRANSIENT):
        super().__init__(text)
        self.error = error


class SteerRejected(AdapterError):
    """The CLI explicitly refused the input before accepting it."""


class ProcessNotRunning(AdapterError):
    """The attached CLI is dead and this input was never written."""


class SystemClock:
    def now(self) -> float:
        return time.time()


_BOOT_TIME: Optional[int] = None


def _linux_boot_time() -> int:
    global _BOOT_TIME
    if _BOOT_TIME is None:
        with open("/proc/stat", "r", encoding="ascii", errors="replace") as f:
            for line in f:
                if line.startswith("btime "):
                    _BOOT_TIME = int(line.split()[1])
                    break
        if _BOOT_TIME is None:
            raise OSError("missing boot time in /proc/stat")
    return _BOOT_TIME


def running_process_start(pid: int) -> str:
    """The ps start time of a live process, in the format used by the saved pid files."""
    if pid <= 0:
        return ""
    if sys.platform.startswith("linux") and os.path.isdir("/proc/self"):
        try:
            with open(f"/proc/{pid}/stat", "rb") as f:
                fields = f.read().rsplit(b") ", 1)[1].split()
            state = fields[0].decode("ascii", "replace")
            if not state or state[0] in ("Z", "X"):
                return ""
            started = _linux_boot_time() + int(fields[19]) // os.sysconf("SC_CLK_TCK")
            return time.asctime(time.localtime(started))
        except (OSError, ValueError, IndexError):
            return ""
    try:
        row = subprocess.run(["ps", "-o", "stat=,lstart=", "-p", str(pid)], capture_output=True, text=True,
                             timeout=5, env={**os.environ, "LC_ALL": "C"}).stdout.strip().split(None, 1)
    except (OSError, subprocess.SubprocessError):
        return ""
    return row[1] if len(row) == 2 and row[0][0] not in ("Z", "X") else ""


def job_id(agent: str, cli_id: object) -> str:
    """Job.id for a CLI's own job id."""
    return f"{agent}/{cli_id}"


_AUTH = re.compile(
    r"CE-011|\b403004\b|被禁止访问该模型|违规请求被禁止|invalid[_ ]api[_ ]key|"
    r"authentication[ _]failed|unauthorized|access denied|permission denied for model",
    re.I,
)
_BILLING = re.compile(r"credit balance is too low|insufficient[_ ]quota|exceeded your current quota|billing|"
                      r"payment required|purchase (more )?credits|account (has been |is )?(suspended|disabled|"
                      r"deactivated)", re.I)
_MISSING = re.compile(r"executable not found|command not found|no such file or directory: '[^']*'$", re.I | re.M)
_TRANSIENT = re.compile(
    r"API Error|can't receive replies|portal\.anthropic\.com/verify|overloaded|"
    r"rate[\s_-]*limit|usage[\s_-]*limit|retry[\s_-]*limit|exceeded retry limit|"
    r"resource[\s_-]*exhausted|5[\s-]*hour.{0,30}(?:limit|quota|cap)|"
    r"hit your .{0,40}limit|limit reached|too many requests|\b(429|5\d\d)\b|"
    r"5\s*小时.{0,20}(?:额度|限制|上限)|(?:额度|配额)(?:已满|用尽|已用完|不足|超限|达到上限)|"
    r"请求过于频繁|频率超限|限流|timed? ?out|connection|network",
    re.I,
)


def sanitize_error_detail(text: str, max_len: int = 400) -> str:
    """Strip echoed prompt/tool payloads from gateway error strings and cap length so
    huge system-prompt dumps never pollute state.json or Manager context."""
    raw = (text or "").strip()
    if not raw:
        return ""
    if ("'prompt':" in raw or '"prompt":' in raw) and len(raw) > 240:
        code_m = re.search(r"['\"]code['\"]\s*:\s*['\"]([^'\"]+)['\"]", raw)
        std_m = re.search(r"['\"]standard_code['\"]\s*:\s*(\d+)", raw)
        msg_m = re.search(r"['\"]error['\"]\s*:\s*\{[^{}]*['\"]message['\"]\s*:\s*['\"]([^'\"]+)['\"]", raw)
        if not msg_m:
            msg_m = re.search(r"['\"]message['\"]\s*:\s*['\"]([^'\"]+)['\"]", raw)
        model_m = re.search(r"['\"]model['\"]\s*:\s*['\"]([^'\"]+)['\"]", raw)
        parts: List[str] = []
        if code_m:
            parts.append(code_m.group(1))
        if std_m:
            parts.append(f"HTTP {std_m.group(1)}")
        prefix = f"({' / '.join(parts)}) " if parts else ""
        msg = msg_m.group(1).strip() if msg_m else raw.split("{", 1)[0].strip()
        model_suffix = f" [model: {model_m.group(1)}]" if model_m and model_m.group(1) not in msg else ""
        cleaned = f"{prefix}{msg}{model_suffix}".strip()
        if cleaned:
            raw = cleaned
    if len(raw) > max_len:
        raw = raw[: max_len - 1].rstrip() + "…"
    return raw


def classify_error(text: str) -> ErrorClass:
    """The class of a CLI's error text (today's patterns). Pass only the CLI's or provider's own words, never the
    agent's cut-off reply. An adapter decides SESSION_LOST itself, from its CLI's own error."""
    if _AUTH.search(text or ""):
        return ErrorClass.AUTH
    if _BILLING.search(text or ""):
        return ErrorClass.BILLING
    if _MISSING.search(text or ""):
        return ErrorClass.MISSING_CLI
    return ErrorClass.TRANSIENT if _TRANSIENT.search(text or "") else ErrorClass.OTHER


def describe_delivery_target(
    backend: str,
    caps: Caps,
    requested: str = "",
    *,
    turn_running: bool = False,
) -> Dict[str, str]:
    """Classify `Steer` vs `Send next` delivery target and human-readable status badge (`FQ-5 — A`)."""
    req = (requested or "").strip().lower()
    if req not in ("", "steer", "send_next"):
        raise AdapterError(f"unsupported delivery mode: {requested!r}", ErrorClass.OTHER)
    if not turn_running:
        return {
            "delivery_target": "send_next" if req == "send_next" else "direct",
            "receipt": "sent",
            "label": "Sent to idle session",
        }
    if req == "send_next":
        return {
            "delivery_target": "send_next",
            "receipt": "queued_next_turn",
            "label": "Waiting for next user turn",
        }
    b = (backend or "").strip().lower()
    if b in ("claude", "codex", "opencode") and caps.sends_while_writing and not caps.queues_next_turn:
        return {
            "delivery_target": "steer",
            "receipt": "queued_mid_turn",
            "label": "Steered into current turn",
        }
    if caps.inserts_while_writing:
        return {
            "delivery_target": "steer",
            "receipt": "waiting_tool_step",
            "label": "Waiting for next tool step (current turn)",
        }
    return {
        "delivery_target": "send_next",
        "receipt": "fallback_next_turn" if req == "steer" else "queued_next_turn",
        "label": "Waiting for next user turn",
    }


CANONICAL_PERMISSION_MODES = ("default", "plan", "autoEdit", "fullAuto", "bypassPermissions")

PERMISSION_MODE_ALIASES: Dict[str, str] = {
    "default": "default",
    "ask": "default",
    "plan": "plan",
    "read-only": "plan",
    "readonly": "plan",
    "autoedit": "autoEdit",
    "auto-edit": "autoEdit",
    "auto_edit": "autoEdit",
    "acceptedits": "autoEdit",
    "accept-edits": "autoEdit",
    "accept_edits": "autoEdit",
    "fullauto": "fullAuto",
    "full-auto": "fullAuto",
    "full_auto": "fullAuto",
    "auto": "fullAuto",
    "bypasspermissions": "bypassPermissions",
    "bypass-permissions": "bypassPermissions",
    "bypass_permissions": "bypassPermissions",
    "full-access": "bypassPermissions",
    "full_access": "bypassPermissions",
    "fullaccess": "bypassPermissions",
    "yolo": "bypassPermissions",
}


def normalize_permission_mode(mode: Optional[str]) -> str:
    """Normalize an Orca UI or Orch CLI permission mode token to a canonical Orch permission mode."""
    if mode is None:
        return ""
    raw = str(mode).strip()
    if not raw:
        return ""
    found = PERMISSION_MODE_ALIASES.get(raw.lower())
    if found is None:
        raise ValueError(
            f"Unsupported permission_mode {mode!r}; choose one of {', '.join(CANONICAL_PERMISSION_MODES)}"
        )
    return found


def apply_permission_mode_options(
    backend: str,
    options: Optional[Dict[str, Any]],
    permission_mode: Optional[str],
) -> Dict[str, Any]:
    """Return a copy of adapter `options` configured for `permission_mode` on `backend`."""
    out: Dict[str, Any] = dict(options or {})
    canonical = normalize_permission_mode(permission_mode)
    if not canonical:
        return out
    b = (backend or "").strip().lower()
    if b == "codex":
        codex_map = {
            "default": ("workspace-write", "on-request"),
            "plan": ("read-only", "on-request"),
            "autoEdit": ("workspace-write", "on-failure"),
            "fullAuto": ("workspace-write", "never"),
            "bypassPermissions": ("danger-full-access", "never"),
        }
        sandbox, approval = codex_map[canonical]
        out.update(sandbox=sandbox, approval_policy=approval, permission_mode=canonical)
    elif b == "agy":
        agy_map = {
            "default": ("ask", False),
            "plan": ("plan", False),
            "autoEdit": ("accept-edits", False),
            "fullAuto": ("auto", False),
            "bypassPermissions": ("accept-edits", True),
        }
        agy_mode, skip_perms = agy_map[canonical]
        out.update(mode=agy_mode, dangerously_skip_permissions=skip_perms, permission_mode=canonical)
        if skip_perms:
            out["sandbox"] = False
    elif b == "opencode":
        out.update(
            auto=canonical in ("autoEdit", "fullAuto", "bypassPermissions"),
            permission_mode=canonical,
        )
    elif b == "qwen":
        qwen_map = {
            "default": "default",
            "plan": "plan",
            "autoEdit": "auto-edit",
            "fullAuto": "auto",
            "bypassPermissions": "yolo",
        }
        out.update(permission_mode=canonical, approval_mode=qwen_map[canonical])
    elif b == "qoder":
        qoder_map = {
            "default": "default",
            "plan": "plan",
            "autoEdit": "accept_edits",
            "fullAuto": "auto",
            "bypassPermissions": "bypass_permissions",
        }
        out["permission_mode"] = qoder_map[canonical]
    else:
        claude_map = {
            "default": "default",
            "plan": "plan",
            "autoEdit": "acceptEdits",
            "fullAuto": "auto",
            "bypassPermissions": "bypassPermissions",
        }
        out["permission_mode"] = claude_map[canonical]
    return out


class BaseAdapter:
    """Base of the adapters; a subclass overrides what its CLI can do and sets `caps` to match."""

    backend = ""
    exited = False  # the current attachment has reported its terminal process exit
    caps = Caps()

    def __init__(self, clock: Clock):
        self.clock = clock
        self.spec: Optional[AgentSpec] = None
        self.proc: Optional[ProcRef] = None
        self.context_usage_pct: Optional[float] = None
        self.context_tokens_used: int = 0
        self.context_window: int = 0
        self._compact_queued: bool = False
        self._delivery: Dict[str, Dict[str, str]] = {}

    def start(self, spec: AgentSpec, session: Optional[SessionRef]) -> ProcRef:
        raise NotImplementedError

    def reconnect(self, proc: ProcRef) -> bool:
        return False

    def interrupt_turn(self, turn_id: str) -> bool:
        return False

    def send(self, message_id: str, text: str, *, delivery: str = "") -> None:
        raise NotImplementedError

    def arrived(self, message_id: str) -> Optional[bool]:
        return None

    def events(self) -> Iterator[AgentEvent]:
        return iter(())

    def jobs(self) -> List[Job]:
        return []

    def stop_job(self, job_id: str) -> bool:
        return False

    def detach(self) -> None:
        pass

    def stop(self) -> None:
        raise NotImplementedError

    def compact(self) -> bool:
        return False

    def schedule_compact(self) -> str:
        """Compact immediately if idle, or reserve the non-interrupting turn-end head slot if busy."""
        if not self.caps.compacts:
            return ""
        if self.compact():
            self._compact_queued = False
            return "started"
        self._compact_queued = True
        return "scheduled"

    def reset_session(self) -> bool:
        """Clean `/reset` (`/clear`): close active CLI process without summary injection, preserving archives."""
        self._compact_queued = False
        self.context_usage_pct = None
        try:
            self.stop()
        except NotImplementedError:
            return False
        return True

    def reload_system_prompt(self, system_prompt: str) -> bool:
        """Stage updated system prompt (e.g. active skills) for next activation without waking an idle agent."""
        if self.spec is not None:
            self.spec.system_prompt = system_prompt
        return True

    def delivery_info(self, message_id: str) -> Optional[Dict[str, str]]:
        info = self._delivery.get(message_id)
        return dict(info) if info is not None else None

    def terminal_command(self, spec: AgentSpec, session: SessionRef) -> List[str]:
        raise AdapterError("no terminal for this CLI", ErrorClass.OTHER)

    def transcript(self, session: SessionRef, since: float) -> Optional[List[Said]]:
        return None

    def catalog(self) -> List[ModelInfo]:
        return []


def default_context_window(backend: str, model_name: str = "", configured: Any = 0) -> int:
    """Resolve effective context window tokens for a backend/model when not reported by the CLI."""
    if isinstance(configured, (int, float)) and not isinstance(configured, bool) and configured > 0:
        return int(configured)
    m_low = (model_name or "").lower()
    if "[1m]" in m_low or "-1m" in m_low:
        return 1_000_000
    if any(x in m_low for x in ("gemini", "neon", "carbon", "helium", "hydrogen", "argon", "orchestrator")):
        return 1_000_000
    if any(x in m_low for x in ("claude", "opus", "sonnet", "haiku")):
        return 200_000
    if any(x in m_low for x in ("gpt-5", "gpt-6", "codex", "o3", "o4")):
        return 258_400
    if "qwen" in m_low:
        return 262_144
    if "glm" in m_low:
        return 200_000
    b = (backend or "").strip().lower()
    return {
        "agy": 1_000_000,
        "claude": 200_000,
        "codex": 258_400,
        "qwen": 262_144,
        "qoder": 200_000,
        "opencode": 200_000,
    }.get(b, 0)
