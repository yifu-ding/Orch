"""What every adapter shares: the base class with the answers of a CLI that can do nothing special, and two helpers."""
from __future__ import annotations

import os
import re
import subprocess
import sys
import time
from typing import Dict, Iterator, List, Optional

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


_BILLING = re.compile(r"credit balance is too low|insufficient[_ ]quota|exceeded your current quota|billing|"
                      r"payment required|purchase (more )?credits|account (has been |is )?(suspended|disabled|"
                      r"deactivated)", re.I)
_MISSING = re.compile(r"executable not found|command not found|no such file or directory: '[^']*'$", re.I | re.M)
_TRANSIENT = re.compile(r"API Error|can't receive replies|portal\.anthropic\.com/verify|overloaded|rate[ _]limit|"
                        r"usage limit|too many requests|\b(429|5\d\d)\b|timed? ?out|connection|network", re.I)


def classify_error(text: str) -> ErrorClass:
    """The class of a CLI's error text (today's patterns). Pass only the CLI's or provider's own words, never the
    agent's cut-off reply. An adapter decides SESSION_LOST itself, from its CLI's own error."""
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
