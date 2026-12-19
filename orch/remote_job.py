"""Launch a registered remote job with an independent supervisor and atomic completion file."""
from __future__ import annotations

import argparse
import base64
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import time
import uuid
from typing import Any, Dict, List, Optional

# Also callable by absolute filename from agents working outside this source checkout.
if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from orch.runtime.remote_jobs import reference


# Runs on the remote host with only Python's standard library. Do not write a
# completion record until wait() has reaped the command (including signal exits).
RUNNER = r'''import json,os,signal,subprocess,sys,tempfile,time
from pathlib import Path
root=Path(sys.argv[1])
data=json.loads((root/'payload.json').read_text())
child=None
received=[]
def forward(signum,frame):
 received.append(signum)
 if child is not None:
  try: os.killpg(child.pid,signum)
  except ProcessLookupError: pass
signal.signal(signal.SIGHUP,signal.SIG_IGN)
signal.signal(signal.SIGTERM,forward)
signal.signal(signal.SIGINT,forward)
code=127
try:
 child=subprocess.Popen(data['command'],cwd=data['cwd'],start_new_session=True)
 for signum in received:
  try: os.killpg(child.pid,signum)
  except ProcessLookupError: pass
 code=child.wait()
except (OSError,ValueError) as exc:
 print('Remote command could not start: '+str(exc),file=sys.stderr,flush=True)
receipt={'job_token':data['token'],'returncode':code,'finished':time.time()}
fd,tmp=tempfile.mkstemp(prefix='.receipt-',dir=str(root))
with os.fdopen(fd,'w') as f:
 json.dump(receipt,f);f.flush();os.fsync(f.fileno())
os.replace(tmp,root/'receipt.json')
sys.exit(code if code>=0 else 128-code)
'''


# SSH only bootstraps the supervisor. Its stdio and session are detached before
# SSH returns; the original training script needs no completion-file changes.
BOOTSTRAP = r'''import base64,json,os,subprocess,sys
from pathlib import Path
data=json.loads(base64.b64decode(sys.argv[1]))
root=Path(data['directory'])
root.parent.mkdir(parents=True,exist_ok=True)
os.mkdir(root,0o700)
(root/'payload.json').write_text(json.dumps({k:data[k] for k in ('token','cwd','command')}))
(root/'runner.py').write_text(data['runner'])
with open(root/'output.log','ab') as log:
 proc=subprocess.Popen([sys.executable,str(root/'runner.py'),str(root)],stdin=subprocess.DEVNULL,
                       stdout=log,stderr=log,start_new_session=True,close_fds=True)
result={'job_token':data['token'],'pid':proc.pid,'receipt':str(root/'receipt.json'),'log':str(root/'output.log')}
(root/'launch.json').write_text(json.dumps(result))
print(json.dumps(result),flush=True)
'''


def add_arguments(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--run-dir", required=True, help="current Orch run directory")
    parser.add_argument("--agent", required=True, help="own worker id, e.g. worker-1")
    parser.add_argument("--host", required=True, help="SSH host alias")
    parser.add_argument("--cwd", required=True, help="absolute remote working directory")
    parser.add_argument("--receipt-dir", required=True, help="approved remote directory for job logs and receipts")
    parser.add_argument("--description", required=True, help="one sentence in the user's language")
    parser.add_argument("command", nargs=argparse.REMAINDER, help="-- command arg ...; use bash -lc for shell syntax")


def launch_argv(host: str, directory: str, token: str, cwd: str, command: List[str]) -> List[str]:
    reference(host, directory + "/receipt.json", token)
    payload = {"directory": directory, "token": token, "cwd": cwd, "command": command, "runner": RUNNER}
    encoded = base64.b64encode(json.dumps(payload).encode()).decode("ascii")
    return ["ssh", "-n", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5",
            "-o", "ConnectionAttempts=1", "-o", "ServerAliveInterval=3", "-o", "ServerAliveCountMax=1",
            host, shlex.join(["python3", "-c", BOOTSTRAP, encoded])]


def register(run: Path, command: Any, timeout: float = 15.0) -> Dict[str, Any]:
    from orch.cli import write_command
    from orch.runtime.store import command_reply_path

    queued = write_command(run, command)
    reply_path = command_reply_path(run, command.id)
    until = time.monotonic() + timeout
    while time.monotonic() < until:
        if reply_path.is_file():
            reply = json.loads(reply_path.read_text())
            if not reply.get("ok"):
                raise ValueError(reply.get("data", {}).get("why") or reply.get("shown") or "registration refused")
            return reply["data"]
        time.sleep(0.1)
    queued.unlink(missing_ok=True)
    raise ValueError("Orch did not acknowledge registration; no SSH launch was attempted")


def cmd_remote_job(args: argparse.Namespace) -> int:
    from orch.runtime.contracts import RegisterRemoteJob, redact

    try:
        command = list(args.command)
        if command[:1] == ["--"]:
            command = command[1:]
        if not command or any("\0" in arg for arg in command):
            raise ValueError("provide a foreground command after --; do not use nohup or shell &")
        if not args.cwd.startswith("/") or any(c in args.cwd for c in "\0\n\r"):
            raise ValueError("--cwd must be an absolute remote directory")
        if not args.description.strip() or len(args.description) > 600:
            raise ValueError("--description must contain 1–600 characters")
        run = Path(args.run_dir).expanduser().resolve()
        if not (run / "state.json").is_file():
            raise ValueError("--run-dir must be an existing Orch run")
        token = uuid.uuid4().hex
        directory = args.receipt_dir.rstrip("/") + "/" + token
        ref = reference(args.host, directory + "/receipt.json", token)
        argv = launch_argv(ref.host, directory, token, args.cwd, command)
        # Store only the readable command, not the encoded supervisor payload.
        display = "cd " + shlex.quote(args.cwd) + " && " + shlex.join(command)
        registered = register(run, RegisterRemoteJob(args.agent, time.time(), "remote-register-" + token,
                              host=ref.host, path=ref.path, token=token,
                              description=args.description, command=display))
        result = {"job_id": registered["job_id"], "host": ref.host, "job_token": token,
                  "receipt": ref.path, "log": directory + "/output.log"}
        records = run / "remote-launches"
        records.mkdir(exist_ok=True)
        record = records / (token + ".json")
        result["status"] = "registered"
        record.write_text(json.dumps(result, ensure_ascii=False, indent=2))
        try:
            proc = subprocess.run(argv, capture_output=True, text=True, timeout=15)
            if proc.returncode:
                raise ValueError(redact(proc.stderr.strip())[:500] or f"SSH exit {proc.returncode}")
            remote = json.loads(proc.stdout)
            if not isinstance(remote, dict) or remote.get("job_token") != token or remote.get("receipt") != ref.path:
                raise ValueError("remote launch acknowledgement does not match this job")
            result.update(status="launched", pid=remote["pid"])
        except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError) as exc:
            # SSH failure is ambiguous: the remote process may already exist. Never
            # fake a completion record or automatically launch a second copy.
            result.update(status="launch_unconfirmed", error=redact(str(exc))[:500])
            record.write_text(json.dumps(result, ensure_ascii=False, indent=2))
            print(json.dumps(result, ensure_ascii=False), flush=True)
            print("Launch unconfirmed. Check this receipt/log before retrying; the remote job may be running.", file=sys.stderr)
            return 1
        record.write_text(json.dumps(result, ensure_ascii=False, indent=2))
        print(json.dumps(result, ensure_ascii=False), flush=True)
        return 0
    except (OSError, ValueError) as exc:
        print(f"remote-job: {exc}", file=sys.stderr)
        return 2


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    add_arguments(parser)
    return cmd_remote_job(parser.parse_args(argv))


if __name__ == "__main__":
    raise SystemExit(main())
