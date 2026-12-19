"""Disposable connection probes with a wall-clock limit covering adapter startup and cleanup."""
from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
import threading
import time
from dataclasses import asdict
from pathlib import Path

from . import contracts as C, models
from .adapters import make
from .adapters.base import SystemClock

TIMEOUT = 30.0


def _kill_descendants(pid: int) -> None:
    # Adapters start CLIs in their own sessions, so killing only the probe's process group is insufficient.
    rows = subprocess.run(["ps", "-A", "-o", "pid=,ppid="], capture_output=True,
                          text=True, timeout=2).stdout.splitlines()
    children = {}
    for row in rows:
        child, parent = map(int, row.split())
        children.setdefault(parent, []).append(child)
    pending = list(children.get(pid, []))
    descendants = []
    while pending:
        child = pending.pop()
        try:
            os.kill(child, signal.SIGSTOP)
        except ProcessLookupError:
            pass
        descendants.append(child)
        pending.extend(children.get(child, []))
    for child in reversed(descendants):
        try:
            os.kill(child, signal.SIGKILL)
        except ProcessLookupError:
            pass


def run(spec: C.AgentSpec, stop: threading.Event, timeout: float = TIMEOUT) -> C.SmokeResult:
    """The parent owns the deadline; blocked SDK/CLI calls cannot hold a connection slot forever."""
    clock = SystemClock()
    end = time.monotonic() + timeout
    env = dict(os.environ)
    source = str(Path(__file__).resolve().parents[2])
    env["PYTHONPATH"] = os.pathsep.join(filter(None, [source, env.get("PYTHONPATH", "")]))
    proc = subprocess.Popen([sys.executable, "-m", __name__], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, text=True, env=env, start_new_session=True)
    # asdict preserves the resolved credentials/options. They travel only through a private pipe, never argv.
    payload = json.dumps(asdict(spec))
    try:
        while True:
            remaining = end - time.monotonic()
            if stop.is_set() or remaining <= 0:
                why = "Connection test stopped." if stop.is_set() else f"Connection test timed out after {timeout:g} seconds."
                return C.SmokeResult(spec.agent, clock.now(), choice=spec.choice, why=why,
                                     error=C.ErrorClass.TRANSIENT)
            try:
                output, _ = proc.communicate(payload, timeout=min(.2, remaining))
                data = json.loads(output)
                return C.SmokeResult(spec.agent, clock.now(), choice=spec.choice, ok=bool(data["ok"]),
                                     why=C.redact(str(data.get("why") or "")),
                                     error=C.ErrorClass(data["error"]) if data.get("error") else None)
            except subprocess.TimeoutExpired:
                payload = None
    finally:
        if proc.poll() is None:
            os.kill(proc.pid, signal.SIGSTOP)
            try:
                _kill_descendants(proc.pid)
            finally:
                proc.kill()
        proc.communicate(timeout=3)


def main() -> None:
    spec = C.from_dict(C.AgentSpec, json.load(sys.stdin))
    clock = SystemClock()
    try:
        result = models.smoke_test(make(spec.choice.backend, clock), spec, clock, time.sleep)
    finally:
        _kill_descendants(os.getpid())
    print(json.dumps({"ok": result.ok, "why": C.redact(result.why),
                      "error": result.error.value if result.error else None}), flush=True)


if __name__ == "__main__":
    main()
