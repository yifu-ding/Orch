"""Targeted offline unit + ephemeral socket-bound HTTP/WS tests for Pass-3 Modules 5-7 Python Backend."""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Dict, List, Optional, Tuple
from unittest import mock
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import Request, urlopen

from aiohttp import ClientSession

from orch.runtime import accounts as rt_accounts
from orch.runtime import board as rt_board
from orch.runtime import contracts as C
from orch.runtime import skills as rt_skills
from orch.runtime import system_status as rt_sys
from orch.runtime.board import Board
from orch.runtime.store import Store


def _make_store_and_board(
    root: Path,
    home: Path,
    *,
    messages: Optional[Dict[str, C.Message]] = None,
) -> Tuple[Store, Board, Path, Path]:
    ws = root / "ws"
    ws.mkdir(parents=True, exist_ok=True)
    run_dir = ws / ".orch" / "runs" / "proj" / "r1"
    run_dir.mkdir(parents=True, exist_ok=True)

    clock = SimpleNamespace(now=lambda: 1_700_000_000.0)
    mgr = C.Agent(id="manager", role=C.Role.MANAGER, display="Manager", cwd=str(ws))
    w1 = C.Agent(id="worker-1", role=C.Role.WORKER, display="Worker 1", cwd=str(ws))
    w2 = C.Agent(id="worker-2", role=C.Role.WORKER, display="Worker 2", cwd=str(ws))
    init_snap = C.Snapshot(
        run=C.RunInfo(id="r1", goal="Test goal", workspace=str(ws)),
        agents={"manager": mgr, "worker-1": w1, "worker-2": w2},
        messages=dict(messages or {}),
    )
    st = Store.create(run_dir, clock, init_snap)

    class _FakeRuntime:
        def __init__(self, store: Store) -> None:
            self._store = store
            self.settings: Dict[str, Any] = {}

        def snapshot(self) -> C.Snapshot:
            return self._store.snapshot()

        def state(self) -> Dict[str, Any]:
            return C.public_state(self._store.snapshot())

        def messages(self, before: int = 0, limit: int = 50, q: str = "", agent: str = ""):
            return self._store.messages(before, limit, q, agent)

        def message(self, mid: str) -> Optional[C.Message]:
            return self._store.message(mid)

        def submit(self, cmd: C.UserCommand) -> Dict[str, Any]:
            return {"ok": True}

    board = Board(_FakeRuntime(st), run_dir, home_dir=home)
    return st, board, ws, run_dir


class TestQuotaCollectors(unittest.TestCase):
    def setUp(self) -> None:
        rt_sys.clear_system_status_caches()
        rt_accounts.clear_discovery_caches()

    def tearDown(self) -> None:
        rt_sys.clear_system_status_caches()
        rt_accounts.clear_discovery_caches()

    def test_claude_oauth_quota_success_and_errors(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            cdir = home / ".claude"
            cdir.mkdir(parents=True)
            (cdir / ".credentials.json").write_text(
                json.dumps({
                    "claudeAiOauth": {
                        "accessToken": "tok-claude-123",
                        "subscriptionType": "max",
                        "rateLimitTier": "default_claude_max_20x",
                    }
                }),
                encoding="utf-8",
            )

            seen_calls: List[Tuple[str, Dict[str, str], float]] = []

            def fake_http(url: str, headers: Dict[str, str], timeout: float):
                seen_calls.append((url, dict(headers), timeout))
                payload = {
                    "five_hour": {"utilization": 42.5, "resets_at": 1_700_010_000},
                    "seven_day": {"utilization": 18.0, "resets_at": "2026-12-30T00:00:00Z"},
                    "spend": {
                        "enabled": True,
                        "used": {"amount_minor": 1250, "currency": "USD", "exponent": 2},
                        "limit": {"amount_minor": 5000, "currency": "USD", "exponent": 2},
                    },
                }
                return 200, json.dumps(payload), {}

            res = rt_sys.collect_claude_quota(home_dir=home, env={}, http_get_fn=fake_http)
            self.assertEqual(res["status"], "ok")
            self.assertEqual(res["plan"], "max_20x")
            self.assertEqual(res["session"]["used_percent"], 42.5)
            self.assertEqual(res["session"]["window_minutes"], 300)
            self.assertEqual(res["session"]["resets_at"], 1_700_010_000_000)
            self.assertEqual(res["weekly"]["used_percent"], 18.0)
            self.assertEqual(res["weekly"]["window_minutes"], 10080)
            self.assertIsNotNone(res["extra_usage"])
            self.assertEqual(res["extra_usage"]["spent"], 12.5)
            self.assertEqual(res["extra_usage"]["spend_limit"], 50.0)
            self.assertEqual(res["extra_usage"]["spent_percent"], 25.0)
            self.assertEqual(seen_calls[0][0], rt_sys.CLAUDE_OAUTH_USAGE_URL)
            self.assertEqual(seen_calls[0][1]["Authorization"], "Bearer tok-claude-123")
            self.assertEqual(seen_calls[0][1]["anthropic-beta"], "oauth-2025-04-20")

            # 429 rate limited
            res_429 = rt_sys.collect_claude_quota(
                home_dir=home, env={}, http_get_fn=lambda u, h, t: (429, "{}", {})
            )
            self.assertEqual(res_429["status"], "error")
            self.assertEqual(res_429["failure_kind"], "rate-limited")

            # 401 stale token
            res_401 = rt_sys.collect_claude_quota(
                home_dir=home, env={}, http_get_fn=lambda u, h, t: (401, "{}", {})
            )
            self.assertEqual(res_401["status"], "error")
            self.assertEqual(res_401["failure_kind"], "stale-token")

    def test_codex_backend_quota_success(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            cdir = home / ".codex"
            cdir.mkdir(parents=True)
            (cdir / "auth.json").write_text(
                json.dumps({
                    "tokens": {
                        "access_token": "tok-codex-xyz",
                        "account_id": "acct-999",
                    }
                }),
                encoding="utf-8",
            )

            seen_headers: Dict[str, str] = {}

            def fake_http(url: str, headers: Dict[str, str], timeout: float):
                seen_headers.update(headers)
                payload = {
                    "plan_type": "pro",
                    "rate_limit": {
                        "primary_window": {
                            "used_percent": 31.0,
                            "limit_window_seconds": 18000,
                            "reset_at": 1_700_020_000,
                        },
                        "secondary_window": {
                            "used_percent": 64.0,
                            "limit_window_seconds": 604800,
                            "reset_at": 1_700_500_000,
                        },
                    },
                    "credits": {"has_credits": True, "unlimited": False, "balance": "14.5"},
                }
                return 200, json.dumps(payload), {}

            res = rt_sys.collect_codex_quota(home_dir=home, env={}, http_get_fn=fake_http)
            self.assertEqual(res["status"], "ok")
            self.assertEqual(res["plan"], "pro")
            self.assertEqual(res["session"]["used_percent"], 31.0)
            self.assertEqual(res["session"]["window_minutes"], 300)
            self.assertEqual(res["weekly"]["used_percent"], 64.0)
            self.assertEqual(res["weekly"]["window_minutes"], 10080)
            self.assertEqual(res["credits"]["balance"], 14.5)
            self.assertEqual(seen_headers["Authorization"], "Bearer tok-codex-xyz")
            self.assertEqual(seen_headers["ChatGPT-Account-Id"], "acct-999")

    def test_agy_quota_version_gate_and_latching(self) -> None:
        calls: List[List[str]] = []

        # 1. Modern agy >= 1.5.22 uses `usage --output-format json`
        def run_modern(args, timeout, env):
            calls.append(list(args))
            if "--version" in args:
                return 0, "agy 1.5.30\n", ""
            envelope = {
                "status": "SUCCESS",
                "command": {
                    "name": "usage",
                    "data": {
                        "groups": [
                            {
                                "name": "Gemini",
                                "buckets": [
                                    {"id": "g-5h", "name": "5h", "window": "5h", "remaining_fraction": 0.75, "reset_time": "2026-12-28T00:00:00Z"},
                                    {"id": "g-wk", "name": "weekly", "window": "weekly", "remaining_fraction": 0.60, "reset_time": "2026-12-31T00:00:00Z"},
                                ],
                            }
                        ]
                    },
                },
            }
            return 0, json.dumps(envelope) + "\n", ""

        res = rt_sys.collect_agy_quota(which_fn=lambda x: "/usr/bin/agy" if x == "agy" else None, run_cmd_fn=run_modern)
        self.assertEqual(res["status"], "ok")
        self.assertEqual(res["session"]["used_percent"], 25.0)
        self.assertEqual(res["weekly"]["used_percent"], 40.0)
        self.assertEqual(calls[1], ["/usr/bin/agy", "usage", "--output-format", "json"])

        # 2. Old agy < 1.1.11 never runs usage probe and latches unsupported
        rt_sys.clear_system_status_caches()
        old_calls: List[List[str]] = []

        def run_old(args, timeout, env):
            old_calls.append(list(args))
            return 0, "agy 1.0.5\n", ""

        res_old = rt_sys.collect_agy_quota(which_fn=lambda x: "/usr/bin/agy", run_cmd_fn=run_old)
        self.assertEqual(res_old["status"], "unavailable")
        self.assertEqual(res_old["failure_kind"], "unsupported-version")
        self.assertEqual(len(old_calls), 1)  # only --version, never /usage

        # 3. Version that unexpectedly runs a model turn gets latched immediately
        rt_sys.clear_system_status_caches()
        turn_calls: List[List[str]] = []

        def run_billed(args, timeout, env):
            turn_calls.append(list(args))
            if "--version" in args:
                return 0, "agy 1.2.11\n", ""
            return 0, json.dumps({"status": "SUCCESS", "num_turns": 1, "conversation_id": "conv-1"}) + "\n", ""

        r1 = rt_sys.collect_agy_quota(which_fn=lambda x: "/usr/bin/agy", run_cmd_fn=run_billed)
        self.assertEqual(r1["status"], "unavailable")
        self.assertEqual(r1["failure_kind"], "unsupported-version")
        self.assertEqual(len(turn_calls), 2)
        # Second call sees latch after --version and does NOT invoke /usage again
        r2 = rt_sys.collect_agy_quota(which_fn=lambda x: "/usr/bin/agy", run_cmd_fn=run_billed)
        self.assertEqual(r2["failure_kind"], "unsupported-version")
        self.assertEqual(len(turn_calls), 3)  # only one more --version

    def test_accounts_payload_wires_live_quotas(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            (home / ".claude").mkdir(parents=True)
            (home / ".claude" / ".credentials.json").write_text(
                json.dumps({"claudeAiOauth": {"accessToken": "tok-1", "subscriptionType": "pro"}}),
                encoding="utf-8",
            )

            def fake_http(url: str, headers: Dict[str, str], timeout: float):
                return 200, json.dumps({"five_hour": {"utilization": 55.0}, "seven_day": {"utilization": 12.0}}), {}

            payload = rt_accounts.get_accounts_payload(
                None,
                home_dir=home,
                which_fn=lambda exe: f"/usr/bin/{exe}" if exe == "claude" else None,
                run_fn=lambda args, t: (0, "2.1.0"),
                env={},
                refresh=True,
                provider="claude",
                http_get_fn=fake_http,
            )
            self.assertTrue(payload["ok"])
            c_usage = payload["usage"]["claude"]
            self.assertEqual(c_usage["status"], "ok")
            self.assertEqual(c_usage["plan"], "pro")
            self.assertEqual(c_usage["session"]["used_percent"], 55.0)
            self.assertEqual(c_usage["weekly"]["used_percent"], 12.0)
            self.assertIsInstance(c_usage["updated_at"], int)


class TestResourceSnapshot(unittest.TestCase):
    def setUp(self) -> None:
        rt_sys.clear_system_status_caches()

    def test_collect_resource_snapshot_matches_orca_contract(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            meminfo = Path(td) / "meminfo"
            meminfo.write_text(
                "MemTotal:       16777216 kB\n"
                "MemFree:         4194304 kB\n"
                "MemAvailable:    8388608 kB\n",
                encoding="utf-8",
            )

            # Process tree:
            # 100 (controller) -> 101 (controller worker)
            #                  -> 200 (pty shell) -> 201 (child cmd)
            #                  -> 300 (claude agent CLI) -> 301 (mcp helper)
            fake_ps = [
                {"pid": 100, "ppid": 1, "cpu": 2.5, "memory": 50_000_000, "comm": "python3", "args": "python3 orch"},
                {"pid": 101, "ppid": 100, "cpu": 0.5, "memory": 10_000_000, "comm": "python3", "args": "worker"},
                {"pid": 200, "ppid": 100, "cpu": 1.0, "memory": 20_000_000, "comm": "bash", "args": "bash"},
                {"pid": 201, "ppid": 200, "cpu": 3.0, "memory": 30_000_000, "comm": "pytest", "args": "pytest"},
                {"pid": 300, "ppid": 100, "cpu": 10.0, "memory": 100_000_000, "comm": "claude", "args": "claude"},
                {"pid": 301, "ppid": 300, "cpu": 2.0, "memory": 25_000_000, "comm": "node", "args": "mcp"},
            ]

            fake_pty_host = SimpleNamespace(
                list_sessions=lambda: [{
                    "session_id": "pty-1",
                    "pid": 200,
                    "cwd": "/repo/app",
                    "cols": 120,
                    "rows": 32,
                    "created_at": 1700000000.0,
                    "alive": True,
                }]
            )
            fake_agent = SimpleNamespace(
                proc=SimpleNamespace(pid=300),
                choice=SimpleNamespace(backend="claude"),
                role="manager",
                display="Manager",
            )
            fake_board = SimpleNamespace(
                _pty_host=fake_pty_host,
                run_dir=Path(td),
                runtime=SimpleNamespace(snapshot=lambda: SimpleNamespace(agents={"manager": fake_agent})),
            )
            fake_hub = SimpleNamespace(
                all_local_boards=lambda: [("proj-1", fake_board)],
                list_workspaces=lambda: {"projects": [{"id": "proj-1", "name": "MyRepo"}]},
            )

            snap = rt_sys.collect_resource_snapshot(
                fake_hub,
                None,
                ps_fn=lambda: fake_ps,
                meminfo_path=str(meminfo),
                cpu_count_fn=lambda: 8,
                loadavg_fn=lambda: (1.25, 1.0, 0.75),
                self_pid=100,
            )

            self.assertEqual(snap["host"]["totalMemory"], 16777216 * 1024)
            self.assertEqual(snap["host"]["availableMemory"], 8388608 * 1024)
            self.assertEqual(snap["host"]["availableMemorySource"], "proc-meminfo")
            self.assertEqual(snap["host"]["memoryUsagePercent"], 50.0)
            self.assertEqual(snap["host"]["cpuCoreCount"], 8)
            self.assertEqual(snap["host"]["loadAverage1m"], 1.25)

            # App excludes PTY (200) and Agent CLI (300) subtrees
            self.assertEqual(snap["app"]["memory"], 60_000_000)
            self.assertEqual(snap["app"]["cpu"], 3.0)
            self.assertEqual(snap["app"]["history"], [60_000_000])

            self.assertEqual(len(snap["worktrees"]), 1)
            wt = snap["worktrees"][0]
            self.assertEqual(wt["worktreeId"], "id:proj-1")
            self.assertEqual(wt["repoName"], "MyRepo")
            self.assertEqual(wt["sessions"][0]["sessionId"], "pty-1")
            self.assertEqual(wt["sessions"][0]["memory"], 50_000_000)
            self.assertEqual(wt["chats"][0]["agentSessionId"], "orch:proj-1:manager")
            self.assertEqual(wt["chats"][0]["memory"], 125_000_000)
            self.assertEqual(snap["agentProcesses"]["memory"], 125_000_000)
            self.assertEqual(snap["processMemoryMetric"], "rss")
            self.assertEqual(snap["totalMemory"], 60_000_000 + 50_000_000 + 125_000_000)
            self.assertEqual(len(snap["ptySessions"]), 1)
            self.assertEqual(snap["ptySessions"][0]["id"], "pty-1")


class TestCliUpdates(unittest.TestCase):
    def setUp(self) -> None:
        rt_sys.clear_system_status_caches()

    def test_check_and_run_cli_updates(self) -> None:
        installed = {"claude": "/usr/bin/claude", "codex": "/usr/bin/codex", "agy": "/usr/bin/agy", "npm": "/usr/bin/npm"}

        def fake_run(args, timeout, env):
            if args[0] == "/usr/bin/claude":
                return 0, "1.0.0 (Claude Code)\n", ""
            if args[0] == "/usr/bin/codex":
                return 0, "codex-cli 0.5.0\n", ""
            if args[0] == "/usr/bin/agy":
                return 0, "agy 1.5.30\n", ""
            if args[0] == "/usr/bin/npm":
                return 0, "updated ok\n", ""
            return 1, "", "err"

        def fake_http(url, headers, timeout):
            if "claude-code" in url:
                return 200, json.dumps({"version": "1.2.0"}), {}
            if "codex" in url:
                return 200, json.dumps({"version": "0.5.0"}), {}
            return 503, "", {}

        res = rt_sys.check_cli_updates(
            agents=["claude", "codex", "antigravity"],
            refresh=True,
            which_fn=lambda exe: installed.get(exe),
            run_cmd_fn=fake_run,
            http_get_fn=fake_http,
        )
        self.assertEqual(len(res["updates"]), 1)
        self.assertEqual(res["updates"][0]["agent"], "claude")
        self.assertEqual(res["updates"][0]["installedVersion"], "1.0.0")
        self.assertEqual(res["updates"][0]["latestVersion"], "1.2.0")
        self.assertTrue(res["updates"][0]["runnable"])
        self.assertIn("codex", res["current"])
        self.assertIn("antigravity", res["current"])

        # Whitelisted update run succeeds
        run_ok = rt_sys.run_cli_update("claude", which_fn=lambda e: installed.get(e), run_cmd_fn=fake_run)
        self.assertEqual(run_ok, {"ok": True})

        # Arbitrary shell injection / unknown agent is rejected without running anything
        bad_run = rt_sys.run_cli_update("claude; rm -rf /", which_fn=lambda e: installed.get(e), run_cmd_fn=fake_run)
        self.assertFalse(bad_run["ok"])

        # Non-runnable agent (antigravity) is rejected cleanly
        agy_run = rt_sys.run_cli_update("antigravity", which_fn=lambda e: installed.get(e), run_cmd_fn=fake_run)
        self.assertFalse(agy_run["ok"])
        self.assertEqual(agy_run["command"], "agy update")


class TestMultiAgentMessagesAndSkillFiles(unittest.TestCase):
    def test_multi_agent_messages_and_turn_output_lookup(self) -> None:
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        root = Path(td.name)
        home = root / "home"
        home.mkdir()

        m1 = C.Message(
            id="m1", seq=1, sender="user", recipient="manager",
            body="short body 1", rendered="FULL RENDERED INPUT 1",
            skills=("plan",), reply_turn="r1-t1-manager",
        )
        m2 = C.Message(
            id="m2", seq=2, sender="manager", recipient="worker-1",
            body="short body 2", rendered="FULL RENDERED INPUT 2",
            skills=("code-review",), reply_turn="r1-t2-worker-1",
        )
        m3 = C.Message(
            id="m3", seq=3, sender="user", recipient="worker-2",
            body="worker-2 only", rendered="FULL RENDERED INPUT 3",
        )
        st, board, _ws, run_dir = _make_store_and_board(root, home, messages={"m1": m1, "m2": m2, "m3": m3})
        self.addCleanup(st.close)

        # Write round turns.jsonl with inline output and file-backed output_file
        rdir = run_dir / "rounds" / "r1"
        rdir.mkdir(parents=True)
        (rdir / "t2-out.md").write_text("Full markdown output from worker-1!", encoding="utf-8")
        with (rdir / "turns.jsonl").open("w", encoding="utf-8") as fh:
            fh.write(json.dumps({
                "turn_id": "r1-t1-manager",
                "status": "ok",
                "output": "Manager inline reply text",
                "duration_s": 1.25,
            }) + "\n")
            fh.write(json.dumps({
                "turn_id": "r1-t2-worker-1",
                "status": "ok",
                "output": "",
                "output_file": "t2-out.md",
                "duration_ms": 2345,
            }) + "\n")

        # Multi-agent filter `?agents=manager,worker-1` excludes m3 (user -> worker-2)
        res = board.messages({"agents": ["manager,worker-1"]})
        seqs = [m["seq"] for m in res["messages"]]
        self.assertEqual(seqs, [1, 2])
        self.assertEqual(res["messages"][0]["full_input"], "FULL RENDERED INPUT 1")
        self.assertEqual(res["messages"][0]["skills"], ["plan"])
        self.assertEqual(res["messages"][0]["turn_output"], "Manager inline reply text")
        self.assertEqual(res["messages"][0]["turn_status"], "ok")
        self.assertEqual(res["messages"][0]["turn_duration_ms"], 1250)

        self.assertEqual(res["messages"][1]["full_input"], "FULL RENDERED INPUT 2")
        self.assertEqual(res["messages"][1]["turn_output"], "Full markdown output from worker-1!")
        self.assertEqual(res["messages"][1]["turn_duration_ms"], 2345)

        # Single-message full lookup by `?seq=2&full=1`
        single = board.messages({"seq": ["2"], "full": ["1"]})
        self.assertEqual(len(single["messages"]), 1)
        self.assertEqual(single["message"]["seq"], 2)
        self.assertEqual(single["message"]["turn_output"], "Full markdown output from worker-1!")

    def test_resolve_turn_detail_agent_keyed_live_turn_kept_and_jsonl_latest(self) -> None:
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        root = Path(td.name)
        home = root / "home"
        home.mkdir()

        st, board, _ws, run_dir = _make_store_and_board(root, home)
        self.addCleanup(st.close)

        # 1. Live Turn in snap.turns keyed by agent ID ("manager") with streaming `.text`
        live_turn = C.Turn(
            id="r001-t01-manager",
            agent="manager",
            started=1000.0,
            status=C.TurnStatus.RUNNING,
            text="Streaming reply...",
        )
        st.state.snap.turns["manager"] = live_turn
        res_live = board._resolve_turn_detail("r001-t01-manager")
        self.assertEqual(res_live["turn_status"], "running")
        self.assertEqual(res_live["turn_output"], "Streaming reply...")

        # 2. Older Turn stored in runtime.store.state.kept keyed by turn ID
        kept_turn = C.Turn(
            id="r001-t00-worker-1",
            agent="worker-1",
            started=900.0,
            ended=902.5,
            status=C.TurnStatus.OK,
            text="Kept turn answer",
        )
        st.state.kept["r001-t00-worker-1"] = kept_turn
        res_kept = board._resolve_turn_detail("r001-t00-worker-1")
        self.assertEqual(res_kept["turn_status"], "ok")
        self.assertEqual(res_kept["turn_output"], "Kept turn answer")
        self.assertEqual(res_kept["turn_duration_ms"], 2500)

        # 3. turns.jsonl with TurnStarted (running, output="") followed by TurnEnded (ok, output="Final answer")
        rdir = run_dir / "rounds" / "r001"
        rdir.mkdir(parents=True, exist_ok=True)
        with (rdir / "turns.jsonl").open("w", encoding="utf-8") as fh:
            fh.write(json.dumps({
                "turn_id": "r001-t02-worker-1",
                "seq": 2,
                "agent": "worker-1",
                "status": "running",
                "output": "",
            }) + "\n")
            fh.write(json.dumps({
                "turn_id": "r001-t02-worker-1",
                "seq": 2,
                "agent": "worker-1",
                "status": "ok",
                "output": "Final answer",
                "duration_ms": 1800,
            }) + "\n")

        res_jsonl = board._resolve_turn_detail("r001-t02-worker-1")
        self.assertEqual(res_jsonl["turn_status"], "ok")
        self.assertEqual(res_jsonl["turn_output"], "Final answer")
        self.assertEqual(res_jsonl["turn_duration_ms"], 1800)

        # 4. Fallback to `t{seq:02d}-{agent}.output.md` when turns.jsonl output is empty
        (rdir / "t03-worker-2.output.md").write_text("Disk fallback output", encoding="utf-8")
        with (rdir / "turns.jsonl").open("a", encoding="utf-8") as fh:
            fh.write(json.dumps({
                "turn_id": "r001-t03-worker-2",
                "seq": 3,
                "agent": "worker-2",
                "status": "ok",
                "output": "",
            }) + "\n")
        res_md = board._resolve_turn_detail("r001-t03-worker-2")
        self.assertEqual(res_md["turn_status"], "ok")
        self.assertEqual(res_md["turn_output"], "Disk fallback output")

    def test_normalized_skill_scope_and_safe_file_access(self) -> None:
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        root = Path(td.name)
        home = root / "home"
        home.mkdir()
        st, board, ws, _run_dir = _make_store_and_board(root, home)
        self.addCleanup(st.close)

        # Create:
        # 1. Project Orch skill (editable=True, scope="project")
        proj_skill = ws / ".orch" / "skills" / "proj-sk" / "SKILL.md"
        proj_skill.parent.mkdir(parents=True)
        proj_skill.write_text("---\nname: proj-sk\n---\nProject body\n", encoding="utf-8")

        # 2. Global Orch skill (editable=True, scope="global")
        glob_skill = home / ".orch" / "skills" / "glob-sk" / "SKILL.md"
        glob_skill.parent.mkdir(parents=True)
        glob_skill.write_text("---\nname: glob-sk\n---\nGlobal body\n", encoding="utf-8")

        # 3. Native Claude home skill (editable=False, scope="global")
        native_home_skill = home / ".claude" / "skills" / "claude-sk" / "SKILL.md"
        native_home_skill.parent.mkdir(parents=True)
        native_home_skill.write_text("---\nname: claude-sk\n---\nClaude body\n", encoding="utf-8")

        # 4. Built-in AGY skill (editable=False, scope="builtin")
        builtin_skill = home / ".gemini" / "antigravity-cli" / "builtin" / "skills" / "agy-bi" / "SKILL.md"
        builtin_skill.parent.mkdir(parents=True)
        builtin_skill.write_text("---\nname: agy-bi\n---\nBuiltin body\n", encoding="utf-8")

        # 5. Unrelated file outside workspace
        outside = home / "secret.txt"
        outside.write_text("do not read", encoding="utf-8")

        discovered = rt_skills.discover_skills(workspace=ws, home_dir=home, refresh=True)
        by_slug = {e.slug: e for e in discovered}
        self.assertEqual(by_slug["proj-sk"].scope, "project")
        self.assertEqual(by_slug["glob-sk"].scope, "global")
        self.assertEqual(by_slug["claude-sk"].scope, "global")
        self.assertEqual(by_slug["agy-bi"].scope, "builtin")

        # Read via /api/file succeeds for ALL discovered skills (including built-in & native)
        for p in (proj_skill, glob_skill, native_home_skill, builtin_skill):
            code, payload = board.read_file(str(p))
            self.assertEqual(code, 200, f"expected 200 reading {p}: {payload}")
            self.assertIn("body", payload["content"])

        # Non-skill file outside workspace is refused 403
        code_out, _ = board.read_file(str(outside))
        self.assertEqual(code_out, 403)

        # Write via /api/file-save succeeds for editable global & project Orch skills
        sha_g = hashlib.sha256(glob_skill.read_bytes()).hexdigest()
        code_wg, _ = board.save_file({
            "path": str(glob_skill),
            "content": "---\nname: glob-sk\n---\nUpdated global body\n",
            "expected_sha256": sha_g,
        })
        self.assertEqual(code_wg, 200)
        self.assertIn("Updated global body", glob_skill.read_text(encoding="utf-8"))

        # Write via /api/file-save is REFUSED (403) for read-only native & built-in skills
        for ro_path in (native_home_skill, builtin_skill):
            sha_ro = hashlib.sha256(ro_path.read_bytes()).hexdigest()
            code_ro, _ = board.save_file({
                "path": str(ro_path),
                "content": "hacked",
                "expected_sha256": sha_ro,
            })
            self.assertEqual(code_ro, 403, f"expected 403 writing {ro_path}")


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


class TestPass3Mod567HttpAndWsRoutes(unittest.TestCase):
    """Socket-bound ephemeral HTTP/WS tests for Pass-3 Modules 5-7 endpoints."""

    def setUp(self) -> None:
        rt_sys.clear_system_status_caches()
        rt_accounts.clear_discovery_caches()
        self.tmp = tempfile.TemporaryDirectory(prefix="orch-v2-mod567-http-")
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.home.mkdir()

        m1 = C.Message(
            id="m1", seq=1, sender="user", recipient="manager",
            body="msg1", rendered="FULL INPUT 1",
            skills=("plan",), reply_turn="r1-t1-manager",
        )
        m2 = C.Message(
            id="m2", seq=2, sender="manager", recipient="worker-1",
            body="msg2", rendered="FULL INPUT 2",
            skills=("code-review",), reply_turn="r1-t2-worker-1",
        )
        m3 = C.Message(
            id="m3", seq=3, sender="user", recipient="worker-2",
            body="msg3", rendered="FULL INPUT 3",
        )
        self.store, self.board, self.ws, self.run_dir = _make_store_and_board(
            self.root, self.home, messages={"m1": m1, "m2": m2, "m3": m3}
        )

        # Turn outputs (inline + file-backed)
        rdir = self.run_dir / "rounds" / "r1"
        rdir.mkdir(parents=True, exist_ok=True)
        (rdir / "t2-out.md").write_text("Socket-tested file-backed turn output", encoding="utf-8")
        with (rdir / "turns.jsonl").open("w", encoding="utf-8") as fh:
            fh.write(json.dumps({
                "turn_id": "r1-t1-manager",
                "status": "ok",
                "output": "Socket-tested inline output",
                "duration_s": 0.75,
            }) + "\n")
            fh.write(json.dumps({
                "turn_id": "r1-t2-worker-1",
                "status": "ok",
                "output": "",
                "output_file": "t2-out.md",
                "duration_ms": 1400,
            }) + "\n")

        # Discovered Global, Project, Native, and Built-in SKILL.md fixtures
        self.proj_skill = self.ws / ".orch" / "skills" / "proj-http" / "SKILL.md"
        self.proj_skill.parent.mkdir(parents=True, exist_ok=True)
        self.proj_skill.write_text("---\nname: proj-http\n---\nProject HTTP body\n", encoding="utf-8")

        self.glob_skill = self.home / ".orch" / "skills" / "glob-http" / "SKILL.md"
        self.glob_skill.parent.mkdir(parents=True, exist_ok=True)
        self.glob_skill.write_text("---\nname: glob-http\n---\nGlobal HTTP body\n", encoding="utf-8")

        self.builtin_skill = (
            self.home / ".gemini" / "antigravity-cli" / "builtin" / "skills" / "agy-http" / "SKILL.md"
        )
        self.builtin_skill.parent.mkdir(parents=True, exist_ok=True)
        self.builtin_skill.write_text("---\nname: agy-http\n---\nBuiltin HTTP body\n", encoding="utf-8")

        self.outside_file = self.home / "private-note.txt"
        self.outside_file.write_text("top secret", encoding="utf-8")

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

    def test_resources_cli_updates_accounts_messages_skills_and_ws(self) -> None:
        # 1. GET /api/hub/resources
        c_res, res_data = _http_json(self.port, "GET", "/api/hub/resources")
        self.assertEqual(c_res, 200)
        self.assertIn("host", res_data)
        self.assertIn("app", res_data)
        self.assertIn("worktrees", res_data)
        self.assertIn("agentProcesses", res_data)
        self.assertIn("ptySessions", res_data)
        self.assertEqual(res_data["processMemoryMetric"], "rss")

        # 2. GET & POST /api/hub/cli-updates (mocked CLI check & update runner)
        fake_check = {
            "updates": [{"agent": "claude", "installedVersion": "1.0.0", "latestVersion": "1.2.0", "runnable": True}],
            "current": ["codex"],
        }
        with (
            mock.patch.object(rt_sys, "check_cli_updates", return_value=fake_check) as m_chk,
            mock.patch.object(rt_sys, "run_cli_update", return_value={"ok": True}) as m_run,
        ):
            c_get, g_cli = _http_json(self.port, "GET", "/api/hub/cli-updates?agents=claude,codex&refresh=1")
            self.assertEqual(c_get, 200)
            self.assertEqual(g_cli["updates"][0]["agent"], "claude")
            m_chk.assert_called_with(agents=["claude", "codex"], refresh=True)

            c_pc, p_chk = _http_json(self.port, "POST", "/api/hub/cli-updates", {
                "action": "check",
                "agents": ["claude"],
                "refresh": True,
            })
            self.assertEqual(c_pc, 200)
            self.assertEqual(p_chk, fake_check)

            c_pr, p_run = _http_json(self.port, "POST", "/api/hub/cli-updates", {
                "action": "run",
                "agent": "claude",
            })
            self.assertEqual(c_pr, 200)
            self.assertEqual(p_run, {"ok": True})
            m_run.assert_called_once_with("claude")

            c_bad, _ = _http_json(self.port, "POST", "/api/hub/cli-updates", {"action": "unknown"})
            self.assertEqual(c_bad, 400)

        # 3. GET /api/hub/accounts?refresh=1
        fake_quotas = {
            "claude": {
                "status": "ok",
                "plan": "max_20x",
                "session": {"used_percent": 22.0, "window_minutes": 300},
                "weekly": {"used_percent": 11.0, "window_minutes": 10080},
                "updated_at": 1700000000000,
            }
        }
        with mock.patch.object(rt_sys, "collect_provider_quotas", return_value=fake_quotas) as m_q:
            c_acc, acc = _http_json(self.port, "GET", "/api/hub/accounts?refresh=1&provider=claude")
            self.assertEqual(c_acc, 200)
            self.assertTrue(acc["ok"])
            self.assertEqual(acc["usage"]["claude"]["status"], "ok")
            self.assertEqual(acc["usage"]["claude"]["session"]["used_percent"], 22.0)
            self.assertTrue(m_q.called)
            self.assertTrue(m_q.call_args.kwargs.get("refresh"))

        # 4. Multi-agent GET /api/messages?agents=... and ?seq=...&full=1
        c_m1, m_multi = _http_json(self.port, "GET", "/api/messages?agents=manager,worker-1")
        self.assertEqual(c_m1, 200)
        self.assertEqual([m["seq"] for m in m_multi["messages"]], [1, 2])
        self.assertEqual(m_multi["messages"][0]["full_input"], "FULL INPUT 1")
        self.assertEqual(m_multi["messages"][0]["turn_output"], "Socket-tested inline output")
        self.assertEqual(m_multi["messages"][1]["turn_output"], "Socket-tested file-backed turn output")

        c_m2, m_single = _http_json(self.port, "GET", "/api/messages?seq=2&full=1")
        self.assertEqual(c_m2, 200)
        self.assertEqual(m_single["message"]["seq"], 2)
        self.assertEqual(m_single["message"]["turn_output"], "Socket-tested file-backed turn output")

        # 5. GET /api/file & POST /api/file-save for discovered Project/Global/Built-in SKILL.md paths
        for sk in (self.proj_skill, self.glob_skill, self.builtin_skill):
            cf, rf = _http_json(self.port, "GET", f"/api/file?path={quote(str(sk), safe='')}")
            self.assertEqual(cf, 200, f"expected 200 for {sk}: {rf}")
            self.assertIn("HTTP body", rf["content"])

        # Editable Global skill write succeeds; read-only Built-in skill & outside file refused 403
        sha_g = hashlib.sha256(self.glob_skill.read_bytes()).hexdigest()
        c_wg, _ = _http_json(self.port, "POST", "/api/file-save", {
            "path": str(self.glob_skill),
            "content": "---\nname: glob-http\n---\nUpdated HTTP global body\n",
            "expected_sha256": sha_g,
        })
        self.assertEqual(c_wg, 200)

        sha_bi = hashlib.sha256(self.builtin_skill.read_bytes()).hexdigest()
        c_wbi, _ = _http_json(self.port, "POST", "/api/file-save", {
            "path": str(self.builtin_skill),
            "content": "hacked",
            "expected_sha256": sha_bi,
        })
        self.assertEqual(c_wbi, 403)

        c_out, _ = _http_json(self.port, "GET", f"/api/file?path={quote(str(self.outside_file), safe='')}")
        self.assertEqual(c_out, 403)

        # 6. WebSocket /api/ws handshake succeeds cleanly
        async def check_ws() -> Dict[str, Any]:
            url = f"http://127.0.0.1:{self.port}/api/ws"
            async with ClientSession() as sess:
                async with sess.ws_connect(url, headers={"Host": f"127.0.0.1:{self.port}"}) as ws:
                    await ws.send_json({"type": "ping"})
                    msg = await ws.receive_json(timeout=3.0)
                    return msg

        ws_msg = asyncio.run(check_ws())
        self.assertIsInstance(ws_msg, dict)


if __name__ == "__main__":
    unittest.main()
