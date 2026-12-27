"""Targeted offline unit + ephemeral socket-bound HTTP route tests for Pass-3 Module 9 Python Backend."""
from __future__ import annotations

from dataclasses import replace
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Dict, Optional, Tuple
from unittest import mock
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from orch import update as orch_update
from orch.runtime import accounts as rt_accounts
from orch.runtime import board as rt_board
from orch.runtime import contracts as C
from orch.runtime import recovery as rt_recovery
from orch.runtime import system_status as rt_sys
from orch.runtime import workers as rt_workers
from orch.runtime.board import Board
from orch.runtime.engine import Engine
from orch.runtime.pty_host import PtyHost
from orch.runtime.store import Store


def _make_store_and_board(root: Path, home: Path, agents: dict[str, C.Agent], settings: C.Settings | None = None):
    ws = root / "ws"
    ws.mkdir(parents=True, exist_ok=True)
    run_dir = ws / ".orch" / "runs" / "proj" / "r1"
    run_dir.mkdir(parents=True, exist_ok=True)
    clock = SimpleNamespace(now=lambda: 1_700_000_000.0)
    init_snap = C.Snapshot(
        run=C.RunInfo(id="r1", goal="Test goal", workspace=str(ws)),
        settings=settings or C.Settings(),
        agents=agents,
    )
    st = Store.create(run_dir, clock, init_snap)

    class _FakeRuntime:
        def __init__(self, store: Store) -> None:
            self._store = store
            self.settings = {}
            self.submitted: list[C.UserCommand] = []

        def snapshot(self) -> C.Snapshot:
            return self._store.snapshot()

        def state(self):
            return C.public_state(self._store.snapshot())

        def submit(self, cmd: C.UserCommand):
            self.submitted.append(cmd)
            if isinstance(cmd, C.ConfigureRun):
                snap = self._store.snapshot()
                patch = {
                    k: getattr(cmd, k)
                    for k in (
                        "delegated_review",
                        "idle_compact_after",
                        "auto_compact_threshold_pct",
                        "context_compact_threshold_pct",
                        "stop_idle_after",
                        "auto_update",
                        "default_permission_mode",
                        "resume_on_usage_reset",
                    )
                    if getattr(cmd, k, None) is not None
                }
                if patch:
                    self._store.configure(settings=replace(snap.settings, **patch))
            return {"ok": True}

    rt = _FakeRuntime(st)
    board = Board(rt, run_dir, home_dir=home)
    return st, rt, board, ws, run_dir


class TestModule9AutoUpdate(unittest.TestCase):
    def test_update_check_non_main_and_unreachable_origin(self) -> None:
        # Non-main branch skips fetch and returns ok=True
        def fake_git_non_main(*args, **kwargs):
            if args[:2] == ("rev-parse", "--short"):
                return "abc1234"
            if args[:2] == ("rev-parse", "--abbrev-ref"):
                return "v2-dev"
            if args[:2] == ("status", "--porcelain"):
                return ""
            raise AssertionError(f"git fetch must not be called on non-main: {args}")

        with mock.patch.object(orch_update, "_git", side_effect=fake_git_non_main):
            res = orch_update.check("paused")
            self.assertTrue(res["ok"])
            self.assertTrue(res["checked"])
            self.assertFalse(res["on_main"])
            self.assertFalse(res["update"])
            self.assertIn("v2-dev", res["reason"])

        # Main branch with unreachable origin returns ok=True, checked=False, update=False
        def fake_git_offline(*args, **kwargs):
            if args[:2] == ("rev-parse", "--short"):
                return "abc1234"
            if args[:2] == ("rev-parse", "--abbrev-ref"):
                return "main"
            if args[:2] == ("status", "--porcelain"):
                return ""
            if args[0] == "fetch":
                raise RuntimeError("Could not resolve host: github.com")
            return ""

        with mock.patch.object(orch_update, "_git", side_effect=fake_git_offline):
            res2 = orch_update.check("paused")
            self.assertTrue(res2["ok"])
            self.assertFalse(res2["checked"])
            self.assertTrue(res2["on_main"])
            self.assertFalse(res2["update"])
            self.assertIn("Could not reach origin/main", res2["reason"])

    def test_board_update_check_post_and_engine_auto_update_tick(self) -> None:
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        root = Path(td.name)
        home = root / "home"
        home.mkdir()
        mgr = C.Agent(id="manager", role=C.Role.MANAGER, display="Manager", cwd=str(root / "ws"))
        st, rt, board, _ws, run_dir = _make_store_and_board(root, home, {"manager": mgr})
        self.addCleanup(st.close)

        with mock.patch.object(orch_update, "check", return_value={"ok": True, "checked": True, "update": True, "current": "111", "latest": "222"}):
            code, payload = board.update_check_post({"action": "set_auto_update", "enabled": True})
            self.assertEqual(code, 200)
            self.assertTrue(payload["auto_update"])
            self.assertTrue(st.snapshot().settings.auto_update)

            code2, payload2 = board.update_check_post({"action": "pull_and_restart"})
            self.assertEqual(code2, 200)
            self.assertTrue(payload2["requested"])
            self.assertTrue((run_dir / orch_update.REQUEST).is_file())

            # Engine._check_auto_update sets update_requested when idle and update=True
            eng = Engine(run_dir, SimpleNamespace(now=lambda: 2000.0), {}, {})
            eng.store = st
            eng._check_auto_update(st.snapshot(), 2000.0)
            self.assertTrue(eng.update_requested)


class TestModule9DualAutoCompactAndIdleStop(unittest.TestCase):
    def test_context_threshold_auto_compact_triggers_at_turn_end(self) -> None:
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        root = Path(td.name)
        home = root / "home"
        home.mkdir()
        ch_mgr = C.Choice("claude", "Anthropic", "claude-sonnet-4-6")
        mgr = C.Agent(
            id="manager",
            role=C.Role.MANAGER,
            display="Manager",
            cwd=str(root / "ws"),
            choice=ch_mgr,
            choices=[ch_mgr],
            proc=C.ProcRef(pid=123, stream="s1"),
            session_key=ch_mgr.session_key,
            sessions={ch_mgr.session_key: C.SessionRef(session_id="sess-1", session_key=ch_mgr.session_key, confirmed=True)},
            caps=C.Caps(compacts=True),
            context_usage_pct=88.0,
        )
        st, _rt, _board, _ws, run_dir = _make_store_and_board(
            root, home, {"manager": mgr}, settings=C.Settings(context_compact_threshold_pct=85)
        )
        self.addCleanup(st.close)

        eng = Engine(run_dir, SimpleNamespace(now=lambda: 100.0), {}, {})
        eng.store = st
        events: list[C.Event] = []
        eng._event = lambda ev, **kw: (events.append(ev) or True)  # type: ignore[method-assign]

        eng._maybe_context_threshold_compact("manager", "turn-1")
        self.assertEqual(len(events), 1)
        self.assertIsInstance(events[0], C.CompactWorker)
        self.assertEqual(events[0].agent, "manager")

    def test_idle_compact_and_stop_idle_after_non_conflict(self) -> None:
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        root = Path(td.name)
        home = root / "home"
        home.mkdir()
        ch_mgr = C.Choice("claude", "Anthropic", "claude-sonnet-4-6")
        mgr = C.Agent(
            id="manager",
            role=C.Role.MANAGER,
            display="Manager",
            cwd=str(root / "ws"),
            choice=ch_mgr,
            choices=[ch_mgr],
            proc=C.ProcRef(pid=123, stream="s1"),
            session_key=ch_mgr.session_key,
            sessions={ch_mgr.session_key: C.SessionRef(session_id="sess-1", session_key=ch_mgr.session_key, confirmed=True)},
            caps=C.Caps(compacts=True),
            context_usage_pct=55.0,
            idle_since=1000.0,
        )
        # User sets stop_idle_after (600) < idle_compact_after (1800)
        st, _rt, _board, _ws, run_dir = _make_store_and_board(
            root,
            home,
            {"manager": mgr},
            settings=C.Settings(idle_compact_after=1800.0, auto_compact_threshold_pct=30.0, stop_idle_after=600.0),
        )
        self.addCleanup(st.close)

        eng = Engine(run_dir, SimpleNamespace(now=lambda: 1700.0), {}, {})
        eng.store = st
        eng.adapters["manager"] = SimpleNamespace()
        compacts: list[C.Event] = []
        stopped: list[str] = []
        eng._event = lambda ev, **kw: (compacts.append(ev) or True)  # type: ignore[method-assign]
        eng._release_idle = lambda name, fence: stopped.append(name)  # type: ignore[method-assign]

        # At now=1700 (idle 700s > stop_idle_after=600s, < idle_compact_after=1800s): MUST NOT stop yet!
        eng._idle_tick(st.snapshot(), st.snapshot().agents["manager"], 1700.0)
        self.assertEqual(stopped, [])
        self.assertEqual(compacts, [])

        # At now=2900 (idle 1900s >= 1800s): MUST run idle compact FIRST, not stop!
        eng._idle_tick(st.snapshot(), st.snapshot().agents["manager"], 2900.0)
        self.assertEqual(len(compacts), 1)
        self.assertIsInstance(compacts[0], C.CompactWorker)
        self.assertEqual(stopped, [])


class TestModule9PermissionModeAndUsageReset(unittest.TestCase):
    def test_worker_add_inherits_default_permission_mode(self) -> None:
        mgr = C.Agent(id="manager", role=C.Role.MANAGER, display="Manager", cwd="/tmp")
        snap = C.Snapshot(
            run=C.RunInfo(id="r1", goal="g", workspace="/tmp"),
            settings=C.Settings(default_permission_mode="plan"),
            agents={"manager": mgr},
        )
        cmd = C.WorkerAdd("worker-1", 1.0, "c1", role=C.Role.WORKER, worker_only=True)
        acts = rt_workers._add(snap, cmd, {})
        add_act = next(a for a in acts if isinstance(a, C.AddWorker))
        self.assertEqual(add_act.agent.permission_mode, "plan")

    def test_resume_on_usage_reset_false_opens_gate_without_retry(self) -> None:
        ch = C.Choice(backend="claude", provider="Anthropic", model="claude-sonnet-4-6", model_id="claude.sonnet")
        mgr = C.Agent(id="manager", role=C.Role.MANAGER, display="Manager", cwd="/tmp", choice=ch, choices=[ch])

        # With resume_on_usage_reset=True -> schedules Retry with until > now
        snap_on = C.Snapshot(
            run=C.RunInfo(id="r1", goal="g"),
            settings=C.Settings(resume_on_usage_reset=True, retries=3),
            agents={"manager": mgr},
            now=100.0,
        )
        ev = C.TurnEnded("manager", 100.0, "e1", status=C.TurnStatus.ERROR, error=C.ErrorClass.TRANSIENT, detail="429 rate limit exceeded")
        acts_on = rt_recovery.module().decide(snap_on, ev)
        self.assertTrue(any(isinstance(a, C.Retry) and a.state and a.state.until > 100.0 for a in acts_on))
        self.assertFalse(any(isinstance(a, C.OpenGate) for a in acts_on))

        # With resume_on_usage_reset=False -> opens operational gate, no timed retry
        snap_off = C.Snapshot(
            run=C.RunInfo(id="r1", goal="g"),
            settings=C.Settings(resume_on_usage_reset=False, retries=3),
            agents={"manager": mgr},
            now=100.0,
        )
        acts_off = rt_recovery.module().decide(snap_off, ev)
        self.assertTrue(any(isinstance(a, C.OpenGate) for a in acts_off))
        self.assertFalse(any(isinstance(a, C.Retry) and a.state and a.state.until > 100.0 for a in acts_off))


class TestModule9TerminalAttachAndHarnessInstall(unittest.TestCase):
    def test_agent_terminal_attach_commands_all_backends(self) -> None:
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        root = Path(td.name)
        home = root / "home"
        home.mkdir()
        (home / ".qwen").mkdir(parents=True)
        (home / ".qwen" / "settings.json").write_text(
            '{"modelProviders": {"openai": [{"id": "qwen4-max", "name": "Qwen4-Max (DashScope)", "baseUrl": "https://dashscope.aliyuncs.com/compatible-mode/v1"}]}}',
            encoding="utf-8",
        )
        ws = str(root / "ws")

        def _mk_agent(aid: str, display: str, ch: C.Choice, sid: str) -> C.Agent:
            return C.Agent(
                id=aid,
                role=C.Role.WORKER,
                display=display,
                cwd=ws,
                choice=ch,
                choices=[ch],
                session_key=ch.session_key,
                sessions={ch.session_key: C.SessionRef(session_id=sid, session_key=ch.session_key, confirmed=True)},
            )

        agents = {
            "a-claude": _mk_agent("a-claude", "Claude W", C.Choice("claude", "Anthropic", "claude-sonnet-4-6"), "sid-claude-1"),
            "a-codex": _mk_agent("a-codex", "Codex W", C.Choice("codex", "OpenAI", "gpt-5.4"), "sid-codex-1"),
            "a-agy": _mk_agent("a-agy", "AGY W", C.Choice("agy", "Google", "gemini-4-neon-high", effort="xhigh"), "conv-agy-1"),
            "a-qwen": _mk_agent("a-qwen", "Qwen W", C.Choice("qwen", "DashScope", "qwen4-max", options={"auth_type": "openai"}), "sid-qwen-1"),
            "a-oc": _mk_agent("a-oc", "OC W", C.Choice("opencode", "alibaba-token-plan-cn", "qwen3.7-max"), "sid-oc-1"),
            "a-qoder": _mk_agent("a-qoder", "Qoder W", C.Choice("qoder", "Qoder", "Qwen4-Max"), "sid-qoder-1"),
        }
        st, _rt, board, _ws, _run_dir = _make_store_and_board(root, home, agents)
        self.addCleanup(st.close)

        c1, p1 = board.agent_terminal("a-claude")
        self.assertEqual(c1, 200)
        self.assertEqual(p1["command"], "claude --resume sid-claude-1")
        self.assertTrue(p1["has_session"])

        c2, p2 = board.agent_terminal("a-codex")
        self.assertEqual(c2, 200)
        self.assertEqual(p2["command"], "codex resume sid-codex-1")

        c3, p3 = board.agent_terminal("a-agy")
        self.assertEqual(c3, 200)
        self.assertEqual(p3["command"], "agy --conversation conv-agy-1 --model gemini-4-neon-xhigh")

        c4, p4 = board.agent_terminal("a-qwen")
        self.assertEqual(c4, 200)
        self.assertEqual(p4["command"], "qwen --resume sid-qwen-1 --model qwen4-max --auth-type openai")

        c5, p5 = board.agent_terminal("a-oc")
        self.assertEqual(c5, 200)
        self.assertEqual(p5["command"], "opencode -s sid-oc-1")

        c6, p6 = board.agent_terminal("a-qoder")
        self.assertEqual(c6, 200)
        self.assertEqual(p6["command"], "qodercli --resume sid-qoder-1 --model Qwen4-Max")

    def test_agent_terminal_engine_shaped_runtime_uses_store_snapshot(self) -> None:
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        root = Path(td.name)
        home = root / "home"
        home.mkdir()
        ws = root / "ws"
        ws.mkdir()
        ch = C.Choice("claude", "Anthropic", "claude-haiku-5-5", effort="high")
        mgr = C.Agent(
            id="manager",
            role=C.Role.MANAGER,
            display="the manager",
            cwd=str(ws),
            choice=ch,
            choices=[ch],
            session_key=ch.session_key,
            sessions={
                ch.session_key: C.SessionRef(
                    session_id="sid-engine-live-42",
                    session_key=ch.session_key,
                    confirmed=True,
                )
            },
        )
        st, _rt, _board, _ws, run_dir = _make_store_and_board(root, home, {"manager": mgr})
        self.addCleanup(st.close)

        class _EngineShapedRuntime:
            """Mirrors in-process Engine: exposes `.store.snapshot()` and `.dashboard_state()`, NO `.snapshot()`."""

            def __init__(self, store_obj):
                self.store = store_obj

            def state(self, *, dashboard: bool = False):
                return C.public_state(self.store.snapshot(), dashboard=dashboard)

            def dashboard_state(self):
                return self.state(dashboard=True)

        engine_rt = _EngineShapedRuntime(st)
        self.assertFalse(hasattr(engine_rt, "snapshot"))
        board = rt_board.Board(engine_rt, run_dir, home_dir=home)

        code, payload = board.agent_terminal("manager")
        self.assertEqual(code, 200)
        self.assertEqual(payload["display"], "Manager")
        self.assertTrue(payload["has_session"])
        self.assertEqual(payload["session_id"], "sid-engine-live-42")
        self.assertEqual(payload["command"], "claude --resume sid-engine-live-42")

    def test_pty_host_initial_command_runs_only_on_new_session(self) -> None:
        written: list[bytes] = []

        class _FakePtySession:
            def __init__(self, session_id, **kwargs):
                self.session_id = session_id
                self.alive = True

            def write(self, data: bytes) -> int:
                written.append(data)
                return len(data)

            def close(self, grace_timeout: float = 0.1) -> None:
                self.alive = False

        host = PtyHost(default_cwd="/tmp")
        with mock.patch("orch.runtime.pty_host.PtySession", side_effect=_FakePtySession):
            s1 = host.open_session(session_id="tab-1", initial_command="claude --resume sid-1")
            self.assertEqual(written, [b"claude --resume sid-1\n"])
            # Reconnect to same alive session_id MUST NOT re-send initial_command!
            s2 = host.open_session(session_id="tab-1", initial_command="claude --resume sid-1")
            self.assertIs(s1, s2)
            self.assertEqual(len(written), 1)

    def test_install_cli_harness_and_accounts_cache_invalidation(self) -> None:
        installed_bins = {"npm": "/usr/bin/npm", "claude": "/usr/bin/claude"}

        def fake_run(args, timeout, env):
            if args[0] == "/usr/bin/npm":
                return 0, "installed @anthropic-ai/claude-code@2.2.0\n", ""
            if args[0] == "/usr/bin/claude":
                return 0, "2.2.0 (Claude Code)\n", ""
            return 1, "", "err"

        with mock.patch.object(rt_accounts, "clear_discovery_caches") as clear_mock:
            res = rt_sys.install_cli_harness(
                "claude",
                which_fn=lambda exe: installed_bins.get(exe),
                run_cmd_fn=fake_run,
            )
            self.assertTrue(res["ok"])
            self.assertEqual(res["agent"], "claude")
            self.assertTrue(res["installed"])
            self.assertEqual(res["version"], "2.2.0")
            self.assertEqual(res["binary_path"], "/usr/bin/claude")
            clear_mock.assert_called_once()

        bad = rt_sys.install_cli_harness("unknown-cli; rm -rf /")
        self.assertFalse(bad["ok"])

        # hub_accounts_post clears discovery caches on channel upsert/delete
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        root = Path(td.name)
        home = root / "home"
        home.mkdir()
        mgr = C.Agent(id="manager", role=C.Role.MANAGER, display="Manager", cwd=str(root / "ws"))
        st, _rt, board, _ws, _run_dir = _make_store_and_board(root, home, {"manager": mgr})
        self.addCleanup(st.close)

        with mock.patch.object(rt_accounts, "clear_discovery_caches") as clear_mock2:
            code, _ = board.hub_accounts_post({
                "action": "upsert_channel",
                "backend": "claude",
                "label": "Custom Proxy",
                "base_url": "https://proxy.example.com",
                "models": ["claude-sonnet-4-6"],
            })
            self.assertEqual(code, 200)
            clear_mock2.assert_called_once()


def _http_json(port: int, method: str, path: str, body: Any = None) -> Tuple[int, Any]:
    hdrs: Dict[str, str] = {"Host": f"127.0.0.1:{port}"}
    data: Optional[bytes] = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        hdrs["Content-Type"] = "application/json"
    req = Request(f"http://127.0.0.1:{port}{path}", data=data, method=method, headers=hdrs)
    try:
        with urlopen(req, timeout=10.0) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")
        try:
            return exc.code, json.loads(raw)
        except Exception:
            return exc.code, raw


class TestModule9HttpRoutes(unittest.TestCase):
    """Socket-bound ephemeral HTTP route verification for Module 9 endpoints."""

    def setUp(self) -> None:
        rt_sys.clear_system_status_caches()
        rt_accounts.clear_discovery_caches()
        self.tmp = tempfile.TemporaryDirectory(prefix="orch-v2-mod9-http-")
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.home.mkdir()
        (self.home / ".qwen").mkdir(parents=True, exist_ok=True)
        (self.home / ".qwen" / "settings.json").write_text(
            json.dumps({
                "modelProviders": {
                    "openai": [
                        {
                            "id": "qwen4-max",
                            "name": "Qwen4-Max (DashScope)",
                            "baseUrl": "https://dashscope.aliyuncs.com/compatible-mode/v1",
                        }
                    ]
                }
            }),
            encoding="utf-8",
        )

        ch_mgr = C.Choice("claude", "Anthropic", "claude-sonnet-4-6", model_id="claude.sonnet")
        mgr = C.Agent(
            id="manager",
            role=C.Role.MANAGER,
            display="Manager",
            cwd=str(self.root / "ws"),
            choice=ch_mgr,
            choices=[ch_mgr],
            session_key=ch_mgr.session_key,
            sessions={
                ch_mgr.session_key: C.SessionRef(
                    session_id="sid-mgr-1",
                    session_key=ch_mgr.session_key,
                    confirmed=True,
                )
            },
        )
        self.store, self.rt, self.board, self.ws, self.run_dir = _make_store_and_board(
            self.root, self.home, {"manager": mgr}
        )
        self.rt.settings = {
            "models": {
                "qwen.qwen4-max": {
                    "backend": "qwen",
                    "provider": "DashScope",
                    "backend_options": {"model": "qwen4-max"},
                },
                "agy.neon-high": {
                    "backend": "agy",
                    "provider": "Google",
                    "backend_options": {"model": "gemini-4-neon-high"},
                },
            }
        }
        self.srv, _ = rt_board.serve(
            self.board,
            "127.0.0.1",
            0,
            hub_registry_path=self.root / "hub_projects.json",
            sibling_ports=(),
            enable_sibling_probe=False,
        )
        self.port = self.srv.server_address[1]

    def tearDown(self) -> None:
        self.srv.shutdown()
        self.srv.server_close()
        self.store.close()
        self.tmp.cleanup()
        rt_sys.clear_system_status_caches()
        rt_accounts.clear_discovery_caches()

    def test_update_check_agent_terminal_models_and_configure_run_http(self) -> None:
        # 1. GET & POST /api/update-check (set_auto_update true/false)
        fake_check = {
            "ok": True,
            "checked": True,
            "version": "2.0.0",
            "current": "abc1234",
            "branch": "v2-dev",
            "on_main": False,
            "update": False,
            "reason": "On branch v2-dev; auto-pull stays paused.",
        }
        with mock.patch.object(orch_update, "check", return_value=fake_check):
            c_get, g_upd = _http_json(self.port, "GET", "/api/update-check")
            self.assertEqual(c_get, 200)
            self.assertTrue(g_upd["ok"])
            self.assertEqual(g_upd["branch"], "v2-dev")
            self.assertFalse(g_upd["auto_update"])

            c_on, p_on = _http_json(self.port, "POST", "/api/update-check", {
                "action": "set_auto_update",
                "enabled": True,
            })
            self.assertEqual(c_on, 200)
            self.assertTrue(p_on["auto_update"])

            c_off, p_off = _http_json(self.port, "POST", "/api/update-check", {
                "action": "set_auto_update",
                "enabled": False,
            })
            self.assertEqual(c_off, 200)
            self.assertFalse(p_off["auto_update"])

        # 2. GET /api/agent-terminal?agent=manager
        c_term, term = _http_json(self.port, "GET", "/api/agent-terminal?agent=manager")
        self.assertEqual(c_term, 200)
        self.assertTrue(term["ok"])
        self.assertTrue(term["has_session"])
        self.assertEqual(term["command"], "claude --resume sid-mgr-1")

        # 3. GET /api/models (auto-discovered models + provider fields + qwen4-max xhigh + agy efforts)
        c_mod, mod_data = _http_json(self.port, "GET", "/api/models")
        self.assertEqual(c_mod, 200)
        models_by_id = {m["id"]: m for m in mod_data["models"]}
        self.assertTrue(all("provider" in m for m in mod_data["models"]))
        disc_qwen = next(
            (m for m in mod_data["models"] if m.get("backend") == "qwen" and "qwen4-max" in str(m.get("model") or m.get("id")) and m.get("provider")),
            None,
        )
        self.assertIsNotNone(disc_qwen)
        self.assertEqual(disc_qwen["provider"], "DashScope")
        self.assertIn("xhigh", disc_qwen["efforts"])
        self.assertIn("agy.neon-high", models_by_id)
        self.assertEqual(models_by_id["agy.neon-high"]["efforts"], ["low", "medium", "high", "xhigh"])

        # 4. POST /api/command ConfigureRun with all 7 Module 9 settings
        c_cfg, cfg_res = _http_json(self.port, "POST", "/api/command", {
            "type": "ConfigureRun",
            "agent": "",
            "id": "cfg-mod9-1",
            "at": 1700000001.0,
            "context_compact_threshold_pct": 80,
            "idle_compact_after": 1200,
            "auto_compact_threshold_pct": 35,
            "stop_idle_after": 2400,
            "default_permission_mode": "fullAuto",
            "resume_on_usage_reset": False,
            "auto_update": True,
        })
        self.assertEqual(c_cfg, 200)
        self.assertTrue(cfg_res["ok"])

        c_st, st_data = _http_json(self.port, "GET", "/api/state?view=full")
        self.assertEqual(c_st, 200)
        s = st_data["settings"]
        self.assertEqual(s["context_compact_threshold_pct"], 80)
        self.assertEqual(s["idle_compact_after"], 1200.0)
        self.assertEqual(s["auto_compact_threshold_pct"], 35.0)
        self.assertEqual(s["stop_idle_after"], 2400.0)
        self.assertEqual(s["default_permission_mode"], "fullAuto")
        self.assertFalse(s["resume_on_usage_reset"])
        self.assertTrue(s["auto_update"])


if __name__ == "__main__":
    unittest.main()
