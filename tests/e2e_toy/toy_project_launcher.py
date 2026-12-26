#!/usr/bin/env python3
"""Air-gapped real-model Toy Project launcher on port 8768 + /proxy/8768/ subpath wrapper.

Safety invariants:
- Operates ONLY under /tmp/orch-toy-8768 (or another /tmp/orch-toy-* path).
- Uses an isolated hub registry at <root>/hub_projects.json with sibling_ports=()
  and enable_sibling_probe=False so /root/.orch/hub_projects.json and ports
  8765/8766/8767 are never touched.
- Preserves home_dir=Path("/root") so real logged-in CLI harnesses/models
  (claude, codex, agy, qwen, etc.) run real turns.
- Cleans up its own HTTP servers, engine thread, and any child/background
  processes started under its run_dir on exit.
"""
from __future__ import annotations

import argparse
import asyncio
import atexit
import dataclasses
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

import aiohttp
from aiohttp import web

# Ensure orch-v2 is importable when invoked directly as a script.
_ORCH_V2_ROOT = Path(__file__).resolve().parents[2]
if str(_ORCH_V2_ROOT) not in sys.path:
    sys.path.insert(0, str(_ORCH_V2_ROOT))

from orch.config import load_config, require_managed, validate  # noqa: E402
from orch.runtime import adapters as rt_adapters  # noqa: E402
from orch.runtime import board as rt_board  # noqa: E402
from orch.runtime import contracts as C  # noqa: E402
from orch.runtime import engine as rt_engine  # noqa: E402
from orch.runtime import migrate as rt_migrate  # noqa: E402
from orch.runtime import texts as rt_texts  # noqa: E402
from orch.runtime.adapters.base import SystemClock  # noqa: E402

DEFAULT_ROOT = Path("/tmp/orch-toy-8768")
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8768
DEFAULT_PROXY_PORT = 8769
DEFAULT_HOME = Path("/root")
PROTECTED_PORTS = frozenset({8765, 8766, 8767})


def _assert_safe_root(root: Path) -> Path:
    resolved = root.expanduser().resolve()
    if not str(resolved).startswith("/tmp/orch-toy"):
        raise ValueError(f"Refusing to operate outside /tmp/orch-toy*: {resolved}")
    return resolved


def _assert_safe_port(port: int) -> int:
    if port in PROTECTED_PORTS:
        raise ValueError(f"Refusing to bind protected port {port}")
    return port


def _proxy_env_block() -> str:
    proxy = os.environ.get("HTTPS_PROXY") or os.environ.get("HTTP_PROXY") or "http://127.0.0.1:12452"
    return (
        "    env:\n"
        f"      HTTP_PROXY: {proxy}\n"
        f"      HTTPS_PROXY: {proxy}\n"
        "      no_proxy: localhost,127.0.0.1,::1\n"
        "      NO_PROXY: localhost,127.0.0.1,::1\n"
    )


def _settings_yaml(root: Path = DEFAULT_ROOT) -> str:
    agy_env = _proxy_env_block()
    probe_script = str((root / "failover_probe.py").resolve())
    arm_file = str((root / ".failover_arm").resolve())
    return f"""\
# Air-gapped Toy Project settings using real logged-in CLI harnesses & models.
agy_dangerously_skip_permissions: true

models:
  agy.google.gemini-4-carbon-low:
    backend: agy
{agy_env}    backend_options:
      model: gemini-4-carbon-low
      dangerously_skip_permissions: true
  agy.google.gemini-4-carbon-medium:
    backend: agy
{agy_env}    backend_options:
      model: gemini-4-carbon-medium
      dangerously_skip_permissions: true
  agy.google.gemini-4-neon-medium:
    backend: agy
{agy_env}    backend_options:
      model: gemini-4-neon-medium
      dangerously_skip_permissions: true
  claude.anthropic.claude-haiku-5-5-high:
    backend: claude
    backend_options:
      model: claude-haiku-5-5
      effort: high
      permission_mode: auto
  claude.anthropic.claude-opus-5-5-high:
    backend: claude
    backend_options:
      model: claude-opus-5-5
      effort: high
      permission_mode: auto
  codex.ali.gpt-6.2-sol:
    backend: codex
    backend_options:
      model: gpt-6.2-sol
      effort: medium
  codex.ali.gpt-6.3-astra:
    backend: codex
    backend_options:
      model: gpt-6.3-astra
      effort: high
  qwen.openai.qwen4-max:
    backend: qwen
    backend_options:
      model: qwen4-max
      permission_mode: auto
      disallowed_tools: [Bash, Read, Edit, Write, Glob, Grep, WebFetch, WebSearch, Task, NotebookEdit]
  qwen.token-plan.glm-5.4:
    backend: qwen
    backend_options:
      model: glm-5.4
      permission_mode: auto
  qwen.token-plan.deepseek-v4.1-flash-1214:
    backend: qwen
    backend_options:
      model: deepseek-v4.1-flash-1214
      permission_mode: auto
      disallowed_tools: [Bash, Read, Edit, Write, Glob, Grep, WebFetch, WebSearch, Task, NotebookEdit]
  qwen.token-plan.glm-5.4-auditor:
    backend: qwen
    backend_options:
      model: glm-5.4
      permission_mode: auto
      disallowed_tools: [Bash, Read, Edit, Write, Glob, Grep, WebFetch, WebSearch, Task, NotebookEdit]
  command.local.failover-probe:
    backend: command
    env:
      ORCH_FAILOVER_ARM: "{arm_file}"
    backend_options:
      model: failover-probe
      command: ["python3", "{probe_script}"]
"""


FAILOVER_PROBE_PY = """\
#!/usr/bin/env python3
\"\"\"Deterministic failover probe for Pass-2 Backup Model Fallback E2E testing.

When ORCH_FAILOVER_ARM exists, exits 1 with a billing/quota error so recovery.py
immediately rotates to Backup #1 without waiting for retries. Otherwise replies OK
so initial SwitchModel smoke tests pass cleanly.
\"\"\"
import os
import sys
from pathlib import Path

arm = os.environ.get("ORCH_FAILOVER_ARM", "").strip()
if arm and Path(arm).exists():
    sys.stderr.write("credit balance is too low: simulated primary failure for backup fallback E2E\\n")
    sys.exit(1)
sys.stdout.write("OK\\n")
"""


TOY_GOAL_MD = """\
# Toy Project Goal (E2E Live Verification)

Maintain a tiny Python calculator package (`app/calculator.py`, `app/formatter.py`) with clean unit tests
(`tests/test_calculator.py`) and concise documentation (`README.md`, `docs/architecture.md`).

When responding to live E2E prompts from the user:
- Keep answers concise, factual, and fast (1–4 short lines unless explicitly asked for more).
- Obey explicit tool-use instructions (such as calling `ask()` or running a short background shell command).
"""


def scaffold_toy_repo(root: Path = DEFAULT_ROOT, *, fresh: bool = True) -> Path:
    """Create a fresh, git-initialized Toy Project in <root>/toy_repo."""
    root = _assert_safe_root(root)
    repo = root / "toy_repo"
    if fresh and root.exists():
        shutil.rmtree(root, ignore_errors=True)
    root.mkdir(parents=True, exist_ok=True)
    repo.mkdir(parents=True, exist_ok=True)

    files: Dict[str, str] = {
        "README.md": """\
# Orch Toy Calculator

Tiny disposable repository for live real-model Orch v2 E2E testing on port `8768`.

## Modules

- `app/calculator.py` — arithmetic helpers (`add`, `sub`, `mul`, `safe_div`).
- `app/formatter.py` — human-readable result formatting.
- `tests/test_calculator.py` — unittest suite.
- `web/preview.html` — static HTML artifact preview fixture.
""",
        "pyproject.toml": """\
[project]
name = "orch-toy-calc"
version = "0.1.0"
requires-python = ">=3.10"
""",
        "app/__init__.py": '"""Toy calculator package."""\n',
        "app/calculator.py": """\
\"\"\"Basic arithmetic operations for the Orch Toy Project.\"\"\"
from __future__ import annotations


def add(a: float, b: float) -> float:
    return a + b


def sub(a: float, b: float) -> float:
    return a - b


def mul(a: float, b: float) -> float:
    return a * b


def safe_div(a: float, b: float) -> float:
    if b == 0:
        raise ZeroDivisionError("division by zero")
    return a / b
""",
        "app/formatter.py": """\
\"\"\"Formatting helpers for calculator results.\"\"\"
from __future__ import annotations


def format_result(op: str, value: float) -> str:
    return f"{op} = {value:.2f}"
""",
        "tests/test_calculator.py": """\
import unittest
from app.calculator import add, mul, safe_div, sub


class TestCalculator(unittest.TestCase):
    def test_ops(self) -> None:
        self.assertEqual(add(2, 3), 5)
        self.assertEqual(sub(7, 4), 3)
        self.assertEqual(mul(3, 5), 15)
        self.assertAlmostEqual(safe_div(9, 2), 4.5)

    def test_zero_div(self) -> None:
        with self.assertRaises(ZeroDivisionError):
            safe_div(1, 0)


if __name__ == "__main__":
    unittest.main()
""",
        "docs/architecture.md": """\
# Toy Architecture

![Toy Architecture Diagram](./diagram.svg)

## Components

1. **Calculator Core** (`app/calculator.py`)
2. **Formatter** (`app/formatter.py`)
3. **HTML Preview** (`web/preview.html`)
""",
        "docs/diagram.svg": """\
<svg xmlns="http://www.w3.org/2000/svg" width="320" height="120" viewBox="0 0 320 120">
  <rect x="8" y="8" width="304" height="104" rx="12" fill="#f4f8f6" stroke="#0f7a55" stroke-width="2"/>
  <text x="160" y="54" text-anchor="middle" font-family="sans-serif" font-size="16" fill="#0f7a55">Orch v2 Toy E2E</text>
  <text x="160" y="80" text-anchor="middle" font-family="monospace" font-size="12" fill="#444">calculator -&gt; formatter -&gt; tests</text>
</svg>
""",
        "web/preview.html": """\
<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Toy Preview Artifact</title></head>
<body style="font-family: system-ui, sans-serif; padding: 24px;">
  <h1>Orch Toy HTML Preview</h1>
  <p>Sandboxed HTML artifact fixture for live E2E verification.</p>
</body>
</html>
""",
        ".orch/.gitignore": "runs/\n",
        ".orch/settings.yaml": _settings_yaml(root),
        ".orch/agents/manager/agent.yaml": """\
role: manager
description: Owns assignments, rubric, and team coordination for the Toy Project.
model: claude.anthropic.claude-haiku-5-5-high
backup: agy.google.gemini-4-carbon-low, codex.ali.gpt-6.2-sol
goal_file: goal.md
max_rounds: 60
approve_plan: false
approve_milestones: false
""",
        ".orch/agents/manager/goal.md": TOY_GOAL_MD,
        ".orch/agents/worker-1/agent.yaml": """\
role: worker
description: Implements changes and runs background verification commands.
model: agy.google.gemini-4-carbon-low
backup: codex.ali.gpt-6.2-sol, claude.anthropic.claude-haiku-5-5-high
fresh_session: compact
""",
        ".orch/agents/critic-1/agent.yaml": """\
role: critic
description: Reviews worker-1 changes against the rubric.
reviews: [worker-1]
model: codex.ali.gpt-6.2-sol
backup: claude.anthropic.claude-haiku-5-5-high, qwen.token-plan.glm-5.4
""",
        ".orch/agents/monitor/agent.yaml": """\
role: monitor
description: Tracks progress and summarizes active work.
model: qwen.openai.qwen4-max
backup: claude.anthropic.claude-haiku-5-5-high, codex.ali.gpt-6.2-sol
""",
        ".orch/agents/auditor/agent.yaml": """\
role: auditor
description: Audits agent communication quality.
model: qwen.token-plan.glm-5.4-auditor
backup: claude.anthropic.claude-haiku-5-5-high
audit_every: 0
audit_points: 5
""",
        ".orch/agents/fixer-1/agent.yaml": """\
role: fixer
description: Handles urgent targeted fixes and reports directly to the user.
model: claude.anthropic.claude-haiku-5-5-high
backup: codex.ali.gpt-6.2-sol, qwen.token-plan.glm-5.4
fresh_session: never
""",
    }

    for rel, content in files.items():
        dest = repo / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text(content, encoding="utf-8")

    # Write deterministic backup-model failover probe outside the git repo under /tmp/orch-toy-*.
    probe_path = root / "failover_probe.py"
    probe_path.write_text(FAILOVER_PROBE_PY, encoding="utf-8")
    probe_path.chmod(0o755)
    arm_path = root / ".failover_arm"
    if arm_path.exists():
        arm_path.unlink()

    # Initialize an isolated git repository inside /tmp/orch-toy-8768/toy_repo only.
    def _git(*args: str) -> None:
        subprocess.run(
            ["git", *args],
            cwd=str(repo),
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
        )

    _git("init", "-b", "main")
    _git("config", "user.name", "Orch Toy E2E")
    _git("config", "user.email", "toy-e2e@local.invalid")
    _git("add", "-A")
    _git("commit", "-m", "Initial toy calculator project")

    # Add a small unstaged edit so Right Sidebar Git Changes has a live diff to inspect.
    formatter = repo / "app/formatter.py"
    formatter.write_text(
        formatter.read_text(encoding="utf-8")
        + "\n\ndef format_compact(value: float) -> str:\n    return f\"{value:g}\"\n",
        encoding="utf-8",
    )
    return repo


class SubpathReverseProxy:
    """Lightweight local reverse proxy mounting http://127.0.0.1:<target_port>/ at /proxy/<target_port>/."""

    def __init__(self, target_port: int, *, host: str = DEFAULT_HOST, proxy_port: int = DEFAULT_PROXY_PORT) -> None:
        self.target_port = _assert_safe_port(target_port)
        self.host = host
        self.proxy_port = _assert_safe_port(proxy_port)
        self.prefix = f"/proxy/{self.target_port}"
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._thread: Optional[threading.Thread] = None
        self._ready = threading.Event()
        self._stop_future: Optional[asyncio.Future[None]] = None
        self._error: Optional[BaseException] = None
        self.bound_port: int = proxy_port

    @property
    def url(self) -> str:
        return f"http://{self.host}:{self.bound_port}{self.prefix}/"

    def start(self) -> str:
        self._thread = threading.Thread(target=self._run, name="toy-subpath-proxy", daemon=True)
        self._thread.start()
        if not self._ready.wait(timeout=10.0):
            raise RuntimeError("Timed out starting SubpathReverseProxy")
        if self._error is not None:
            raise RuntimeError(f"SubpathReverseProxy failed to start: {self._error}") from self._error
        return self.url

    def stop(self) -> None:
        loop = self._loop
        fut = self._stop_future
        if loop and fut and not loop.is_closed():
            try:
                loop.call_soon_threadsafe(lambda: None if fut.done() else fut.set_result(None))
            except RuntimeError:
                pass
        if self._thread and self._thread.is_alive():
            self._thread.join(timeout=5.0)

    def _run(self) -> None:
        loop = asyncio.new_event_loop()
        self._loop = loop
        asyncio.set_event_loop(loop)
        try:
            loop.run_until_complete(self._serve(loop))
        except BaseException as exc:
            self._error = exc
            self._ready.set()
        finally:
            try:
                pending = asyncio.all_tasks(loop)
                for task in pending:
                    task.cancel()
                if pending:
                    loop.run_until_complete(asyncio.gather(*pending, return_exceptions=True))
            except Exception:
                pass
            loop.close()

    async def _serve(self, loop: asyncio.AbstractEventLoop) -> None:
        timeout = aiohttp.ClientTimeout(total=120, sock_connect=10, sock_read=120)
        client = aiohttp.ClientSession(timeout=timeout, auto_decompress=False)

        async def _forward(request: web.Request) -> web.StreamResponse:
            tail = request.match_info.get("tail", "")
            qs = f"?{request.query_string}" if request.query_string else ""
            upstream_http = f"http://{self.host}:{self.target_port}/{tail}{qs}"
            upstream_ws = f"ws://{self.host}:{self.target_port}/{tail}{qs}"

            # WebSocket forwarding
            if request.headers.get("Upgrade", "").lower() == "websocket":
                ws_server = web.WebSocketResponse(heartbeat=25.0, max_msg_size=16 * 1024 * 1024)
                await ws_server.prepare(request)
                fwd_headers = {
                    k: v for k, v in request.headers.items()
                    if k.lower() not in {"host", "origin", "referer", "upgrade", "connection",
                                         "sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions"}
                }
                fwd_headers["Host"] = f"{self.host}:{self.target_port}"
                fwd_headers["Origin"] = f"http://{self.host}:{self.target_port}"
                try:
                    async with client.ws_connect(upstream_ws, headers=fwd_headers, max_msg_size=16 * 1024 * 1024) as ws_up:
                        async def _c2u() -> None:
                            async for msg in ws_server:
                                if msg.type == aiohttp.WSMsgType.TEXT:
                                    await ws_up.send_str(msg.data)
                                elif msg.type == aiohttp.WSMsgType.BINARY:
                                    await ws_up.send_bytes(msg.data)
                                elif msg.type in (aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.ERROR):
                                    break

                        async def _u2c() -> None:
                            async for msg in ws_up:
                                if msg.type == aiohttp.WSMsgType.TEXT:
                                    await ws_server.send_str(msg.data)
                                elif msg.type == aiohttp.WSMsgType.BINARY:
                                    await ws_server.send_bytes(msg.data)
                                elif msg.type in (aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.ERROR):
                                    break

                        t1 = asyncio.create_task(_c2u())
                        t2 = asyncio.create_task(_u2c())
                        done, pending = await asyncio.wait({t1, t2}, return_when=asyncio.FIRST_COMPLETED)
                        for p in pending:
                            p.cancel()
                        await asyncio.gather(*pending, return_exceptions=True)
                except Exception:
                    pass
                finally:
                    if not ws_server.closed:
                        await ws_server.close()
                return ws_server

            # HTTP forwarding
            body = await request.read()
            fwd_headers = {
                k: v for k, v in request.headers.items()
                if k.lower() not in {"host", "origin", "referer", "content-length", "transfer-encoding", "connection"}
            }
            fwd_headers["Host"] = f"{self.host}:{self.target_port}"
            if "origin" in request.headers:
                fwd_headers["Origin"] = f"http://{self.host}:{self.target_port}"
            fwd_headers["X-Forwarded-Prefix"] = self.prefix
            async with client.request(
                request.method,
                upstream_http,
                headers=fwd_headers,
                data=body if body else None,
                allow_redirects=False,
            ) as resp:
                resp_body = await resp.read()
                out_headers = {}
                for k, v in resp.headers.items():
                    lk = k.lower()
                    if lk in {"transfer-encoding", "connection", "content-length"}:
                        continue
                    if lk == "location" and v.startswith("/") and not v.startswith(self.prefix):
                        v = f"{self.prefix}{v}"
                    out_headers[k] = v
                return web.Response(status=resp.status, headers=out_headers, body=resp_body)

        async def _redirect_root(request: web.Request) -> web.StreamResponse:
            raise web.HTTPFound(f"{self.prefix}/")

        app = web.Application(client_max_size=16 * 1024 * 1024)
        app.router.add_route("*", f"{self.prefix}", _redirect_root)
        app.router.add_route("*", f"{self.prefix}/{{tail:.*}}", _forward)

        runner = web.AppRunner(app, access_log=None)
        await runner.setup()
        site = web.TCPSite(runner, self.host, self.proxy_port)
        await site.start()
        for sock in site._server.sockets:  # type: ignore[union-attr]
            self.bound_port = sock.getsockname()[1]
            break
        self._stop_future = loop.create_future()
        self._ready.set()
        try:
            await self._stop_future
        finally:
            await runner.cleanup()
            await client.close()


def _make_real_adapters(clock: SystemClock) -> Dict[str, Any]:
    backends = ("claude", "qoder", "qwen", "codex", "opencode", "agy", "command", "mock")
    return {b: (lambda b=b: rt_adapters.make(b, clock)) for b in backends if b in rt_adapters.ADAPTERS}


def _kill_toy_children(root: Path, run_id: str) -> List[int]:
    """Terminate any lingering child/background processes belonging ONLY to this toy run."""
    killed: List[int] = []
    if not sys.platform.startswith("linux"):
        return killed
    my_pid = os.getpid()
    root_str = str(root.resolve())
    tag_prefix = f"ORCH_JOB={run_id}/" if run_id else ""
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        pid = int(entry.name)
        if pid == my_pid or pid <= 1:
            continue
        matched = False
        try:
            cwd = os.readlink(f"/proc/{pid}/cwd")
            if cwd == root_str or cwd.startswith(root_str + "/"):
                matched = True
        except OSError:
            pass
        if not matched and tag_prefix:
            try:
                env_raw = Path(f"/proc/{pid}/environ").read_bytes().decode("utf-8", "replace")
                if tag_prefix in env_raw:
                    matched = True
            except OSError:
                pass
        if matched:
            try:
                os.kill(pid, signal.SIGTERM)
                killed.append(pid)
            except OSError:
                pass
    if killed:
        time.sleep(0.3)
        for pid in killed:
            try:
                os.kill(pid, signal.SIGKILL)
            except OSError:
                pass
    return killed


def is_port_listening(port: int, host: str = DEFAULT_HOST) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.5)
        return s.connect_ex((host, port)) == 0


class ToyProjectServer:
    """Manages an isolated real-model Orch v2 runtime on port 8768 + /proxy/8768/ proxy."""

    def __init__(
        self,
        *,
        root: Path = DEFAULT_ROOT,
        host: str = DEFAULT_HOST,
        port: int = DEFAULT_PORT,
        proxy_port: int = DEFAULT_PROXY_PORT,
        home_dir: Path = DEFAULT_HOME,
        fresh: bool = True,
        seed_fixtures: bool = True,
        auto_start_goal: bool = False,
    ) -> None:
        self.root = _assert_safe_root(root)
        self.host = host
        self.port = _assert_safe_port(port)
        self.proxy_port = _assert_safe_port(proxy_port)
        self.home_dir = home_dir
        self.fresh = fresh
        self.seed_fixtures = seed_fixtures
        self.auto_start_goal = auto_start_goal

        self.repo_dir: Path = self.root / "toy_repo"
        self.hub_registry_path: Path = self.root / "hub_projects.json"
        self.failover_arm_path: Path = self.root / ".failover_arm"
        self.run_dir: Optional[Path] = None
        self.run_id: str = ""
        self.engine: Optional[rt_engine.Engine] = None
        self.board: Optional[rt_board.Board] = None
        self.server: Optional[Any] = None
        self.proxy: Optional[SubpathReverseProxy] = None
        self.direct_url: str = ""
        self.proxy_url: str = ""
        self._stop_event = threading.Event()
        self._engine_thread: Optional[threading.Thread] = None
        self._started = False

    def start(self) -> Tuple[str, str]:
        if self._started:
            return self.direct_url, self.proxy_url

        if is_port_listening(self.port, self.host):
            raise RuntimeError(f"Port {self.port} is already in use; aborting to avoid conflict")

        self.repo_dir = scaffold_toy_repo(self.root, fresh=self.fresh)
        cfg = load_config(str(self.repo_dir))
        require_managed(cfg)
        warnings = validate(cfg, check_paths=True)
        if warnings:
            print(f"[toy-launcher] config warnings: {warnings}", file=sys.stderr)

        mon = cfg.monitors[0]
        settings = dict(cfg.settings or {})
        clock = SystemClock()
        adapters = _make_real_adapters(clock)

        base = Path(mon.output_dir) / mon.name
        stamp = time.strftime("%Y%m%d-%H%M%S")
        run_dir = base / stamp
        run_dir.mkdir(parents=True, exist_ok=True)
        self.run_dir = run_dir

        snap = rt_migrate.build_snapshot(mon, run_dir, clock, settings=settings, migrated_files=())
        if not self.auto_start_goal:
            snap = dataclasses.replace(snap, run=dataclasses.replace(snap.run, goal=""))
        self.run_id = snap.run.id
        ctrl = getattr(mon, "controller", None)
        eng = rt_engine.Engine(
            run_dir,
            clock,
            adapters,
            dict(
                settings,
                audit_every=getattr(ctrl, "audit_every", 0),
                audit_points=getattr(ctrl, "audit_points", 5),
            ),
        )
        # Keep manager idle until E2E sends explicit real prompts unless auto_start_goal=True.
        eng.start(snap, goal=mon.goal if self.auto_start_goal else "")
        self.engine = eng

        if self.seed_fixtures:
            self._seed_initial_board_and_rubric(eng)

        words = lambda ref, e=eng: rt_texts.words(ref, e.store.snapshot())
        brd = rt_board.Board(eng, run_dir, words=words, runs_root=base.parent, home_dir=self.home_dir)
        self.board = brd
        srv, url = rt_board.serve(
            brd,
            host=self.host,
            port=self.port,
            hub_registry_path=self.hub_registry_path,
            sibling_ports=(),
            enable_sibling_probe=False,
        )
        self.server = srv
        self.direct_url = url

        self._engine_thread = threading.Thread(
            target=eng.run,
            args=(self._stop_event,),
            name="toy-orch-engine",
            daemon=True,
        )
        self._engine_thread.start()

        self.proxy = SubpathReverseProxy(self.server.server_address[1], host=self.host, proxy_port=self.proxy_port)
        self.proxy_url = self.proxy.start()
        self._started = True
        atexit.register(self.stop)
        return self.direct_url, self.proxy_url

    def _seed_initial_board_and_rubric(self, eng: rt_engine.Engine) -> None:
        """Seed realistic initial Assignments (with empty-desc & done items) + Rubric for UI inspection."""
        store = eng.store
        try:
            store.upsert_assignment(
                "A-1",
                title="Verify calculator edge cases and unit test coverage",
                description="Confirm safe_div raises ZeroDivisionError and add compact formatting coverage.",
                status=C.MilestoneStatus.CURRENT,
                assignees=["worker-1"],
                artifacts=["app/calculator.py", "tests/test_calculator.py"],
            )
            # Empty description item specifically to test compact card height on Assignment Board.
            store.upsert_assignment(
                "A-2",
                title="Compact empty-description card check",
                description="",
                status=C.MilestoneStatus.PENDING,
                assignees=["worker-1"],
                flow_after=["A-1"],
            )
            store.upsert_assignment(
                "A-3",
                title="Initial repository scaffold & baseline tests",
                description="Completed baseline repository scaffold and unit test verification.",
                status=C.MilestoneStatus.DONE,
                assignees=["worker-1", "critic-1"],
                artifacts=["README.md"],
            )
            rubric_ver = store.propose_rubric(
                "A-1",
                (
                    "- Correctness\n"
                    "  - Arithmetic operations match unit tests\n"
                    "  - Division by zero raises ZeroDivisionError\n"
                    "- Code Quality\n"
                    "  - Clean type annotations and concise helpers\n"
                ),
                reason="Initial Toy E2E rubric",
                author=C.USER,
            )
            store.approve_rubric("A-1", rubric_ver.rubric_version, actor="user")
            store.sync_boards()
        except Exception as exc:
            print(f"[toy-launcher] warning seeding fixtures: {exc}", file=sys.stderr)

    def stop(self) -> None:
        if not self._started and self.server is None and self.proxy is None:
            return
        self._started = False
        self._stop_event.set()

        if self.proxy is not None:
            try:
                self.proxy.stop()
            except Exception:
                pass
            self.proxy = None

        if self.server is not None:
            try:
                self.server.shutdown()
            except Exception:
                pass
            try:
                self.server.server_close()
            except Exception:
                pass
            self.server = None

        if self.engine is not None:
            try:
                self.engine.close()
            except Exception:
                pass
            self.engine = None

        if self._engine_thread is not None and self._engine_thread.is_alive():
            self._engine_thread.join(timeout=5.0)
        self._engine_thread = None

        _kill_toy_children(self.root, self.run_id)

    def __enter__(self) -> "ToyProjectServer":
        self.start()
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.stop()


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Launch isolated real-model Toy Project on port 8768.")
    parser.add_argument("--root", type=Path, default=DEFAULT_ROOT)
    parser.add_argument("--host", default=DEFAULT_HOST)
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--proxy-port", type=int, default=DEFAULT_PROXY_PORT)
    parser.add_argument("--no-fresh", action="store_true", help="Reuse existing /tmp/orch-toy-8768 directory")
    parser.add_argument("--auto-start", action="store_true", help="Start manager immediately with goal.md")
    parser.add_argument("--ready-file", type=Path, default=None, help="Write JSON startup metadata to this file")
    args = parser.parse_args(argv)

    stop_sig = threading.Event()

    def _handle_sig(signum: int, _frame: Any) -> None:
        stop_sig.set()

    signal.signal(signal.SIGINT, _handle_sig)
    signal.signal(signal.SIGTERM, _handle_sig)

    with ToyProjectServer(
        root=args.root,
        host=args.host,
        port=args.port,
        proxy_port=args.proxy_port,
        fresh=not args.no_fresh,
        auto_start_goal=args.auto_start,
    ) as srv:
        info = {
            "direct_url": srv.direct_url,
            "proxy_url": srv.proxy_url,
            "repo_dir": str(srv.repo_dir),
            "run_dir": str(srv.run_dir),
            "run_id": srv.run_id,
            "hub_registry_path": str(srv.hub_registry_path),
            "pid": os.getpid(),
        }
        if args.ready_file is not None:
            args.ready_file.parent.mkdir(parents=True, exist_ok=True)
            args.ready_file.write_text(json.dumps(info, indent=2), encoding="utf-8")
        print(json.dumps(info), flush=True)
        while not stop_sig.is_set():
            stop_sig.wait(0.5)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
