"""Read remote completion files without tying job completion to an SSH transport's lifetime."""
from __future__ import annotations

import json
import math
import re
import shlex
import subprocess
import sys
from dataclasses import replace
from pathlib import Path
from typing import Optional, Tuple

from .contracts import JobReceipt, Snapshot, redact
from .job_descriptions import shell_body

CHECK_INTERVAL = 60.0
CHECK_TIMEOUT = 8.0
MAX_CHECKS = 2

# Only completion metadata comes back; never execute or return content from the receipt.
_READ_RECEIPT = '''import json,sys
try:
 with open(sys.argv[1], 'rb') as f: raw=f.read(16385)
 if len(raw)>16384: raise ValueError('receipt exceeds 16 KiB')
 data=json.loads(raw)
 if not isinstance(data,dict): raise ValueError('receipt is not an object')
 keys=('job_token','returncode','exit_code','finished','status')
 print(json.dumps({'found':True,'data':{k:data[k] for k in keys if k in data}},allow_nan=False))
except FileNotFoundError:
 print(json.dumps({'found':False}))
except (ValueError,TypeError,UnicodeError,OSError) as e:
 print(json.dumps({'invalid':type(e).__name__}))
'''


def reference(host: str, path: str, token: str = "", started_after: float = 0.0) -> JobReceipt:
    """Validate a binding before it can become SSH arguments."""
    if not isinstance(host, str) or not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.@-]{0,254}", host):
        raise ValueError("use an SSH host alias, without flags or shell syntax")
    if not isinstance(path, str) or not path.startswith("/") or len(path) > 4096 or any(c in path for c in "\n\r\0"):
        raise ValueError("receipt path must be an absolute path")
    if not isinstance(token, str) or len(token) > 200 or any(c in token for c in "\n\r\0"):
        raise ValueError("invalid job token")
    if not isinstance(started_after, (float, int)) or not math.isfinite(started_after) or started_after < 0:
        raise ValueError("invalid receipt time boundary")
    if not token and not started_after:
        raise ValueError("a job token or a start time is required")
    return JobReceipt(host, path, token, float(started_after))


def binding(ref: JobReceipt) -> Tuple[str, str, str, float]:
    return ref.host, ref.path, ref.token, ref.started_after


def from_command(command: str) -> Optional[JobReceipt]:
    """A worker explicitly binds its own receipt in a shell comment; no path guessing."""
    lines = re.findall(r"^[ \t]*#[ \t]*job-receipt:[ \t]*(.+)$", shell_body(command), re.I | re.M)
    if not lines:
        return None
    try:
        data = json.loads(lines[-1])
        if not isinstance(data, dict) or not data.get("token"):
            return None  # new jobs use a unique token; legacy binding is an explicit API command
        return reference(data.get("host"), data.get("path"), data["token"])
    except (ValueError, TypeError):
        return None


def validate(ref: JobReceipt, data: object, now: float) -> JobReceipt:
    """Missing, stale, mismatched or malformed results never complete a job."""
    result = replace(ref, checked_at=now, status="invalid", error="invalid completion receipt")
    if not isinstance(data, dict):
        return result
    if ref.token and data.get("job_token") != ref.token:
        return replace(result, error="receipt token does not match this job")
    code, finished = data.get("returncode", data.get("exit_code")), data.get("finished")
    if isinstance(code, bool) or not isinstance(code, int) or not -255 <= code <= 255:
        return replace(result, error="receipt has no valid integer exit code")
    if "returncode" in data and "exit_code" in data and data["returncode"] != data["exit_code"]:
        return replace(result, error="receipt exit codes disagree")
    if isinstance(finished, bool) or not isinstance(finished, (int, float)) or not math.isfinite(finished):
        return replace(result, error="receipt has no valid finish time")
    if finished <= 0 or finished < ref.started_after or finished > now + 300:
        return replace(result, error="receipt finish time is stale or in the future")
    if data.get("status") not in (None, "completed", "done", "finished", "failed", "ended"):
        return replace(result, error="receipt is not terminal")
    return replace(result, status="completed", error="", exit_code=code, finished=float(finished))


def check(ref: JobReceipt, now: float) -> JobReceipt:
    """One bounded, read-only SSH request. Called by a background thread, never the engine loop."""
    try:
        reference(*binding(ref))
        command = ["ssh", "-n", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5",
                   "-o", "ConnectionAttempts=1", "-o", "ServerAliveInterval=3", "-o", "ServerAliveCountMax=1",
                   ref.host, shlex.join(["python3", "-c", _READ_RECEIPT, ref.path])]
        proc = subprocess.run(command, capture_output=True, text=True, timeout=CHECK_TIMEOUT)
        if proc.returncode:
            return replace(ref, checked_at=now, status="unreachable",
                           error=redact(proc.stderr.strip())[:240] or f"SSH exit {proc.returncode}")
        payload = json.loads(proc.stdout)
        if not isinstance(payload, dict):
            raise ValueError("invalid probe reply")
        if payload.get("found") is False:
            return replace(ref, checked_at=now, status="waiting", error="")
        if payload.get("invalid"):
            return replace(ref, checked_at=now, status="invalid", error="unreadable or malformed receipt")
        return validate(ref, payload.get("data"), now)
    except (OSError, subprocess.SubprocessError) as exc:
        return replace(ref, checked_at=now, status="unreachable", error=redact(str(exc))[:240])
    except (ValueError, TypeError):
        return replace(ref, checked_at=now, status="invalid", error="invalid probe reply or receipt binding")


def instructions(snap: Snapshot, agent: str = "YOUR_WORKER_ID", *, brief: bool = False) -> str:
    if brief:
        return ('For remote jobs use remote_job.py with the exact invocation in each turn\'s reminder. '
                'It registers, detaches, logs and writes completion automatically. Keep the command and launcher '
                'foreground; do not add nohup or &. Describe the job in the user\'s language. If launch is '
                'unconfirmed, check its receipt/log before retrying.')
    launcher = shlex.join([sys.executable, str(Path(__file__).resolve().parents[1] / "remote_job.py"),
                           "--run-dir", snap.run.run_dir, "--agent", agent])
    return ('For new remote background jobs use the registered launcher: `' + launcher +
            ' --host HOST --cwd /absolute/workdir --receipt-dir /approved/data/path/jobs '
            '--description "one sentence in the user\'s language" -- COMMAND ARG...`. '
            'It returns after launching and automatically registers the job, saves output.log, waits for the '
            'remote command, and atomically writes its completion receipt on success or failure. '
            'Run the actual command in the foreground inside the wrapper; never use nohup, &, or a second '
            'detached launcher. For shell syntax use `-- bash -lc "..."` (set pipefail for pipelines). '
            'Use the launcher in the foreground; do not also create a native CLI background job for it. '
            'Choose an already approved data path for logs/receipts. If launch is unconfirmed, inspect the '
            'returned receipt/log before retrying; do not start a duplicate. Old jobs can still use WatchJobReceipt.')
