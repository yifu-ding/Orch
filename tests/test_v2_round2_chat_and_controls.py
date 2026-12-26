"""Round 2 Package 1 (Task 30) unit & wire tests:
- Streaming reconciliation for running turns (`monitor` / `rounds/` + `live/`), `/api/live` v2 pagination + `pending_inputs`,
  multi-viewer `/api/ws` subscriptions, and epoch-0 re-subscribe (`critic-1` <-> `manager`) without `"reset"` wipes.
- Incoming input `sender` and `sender_role` attribution across `Engine` and `Board`.
- Per-agent `permission_mode` & `context_window` (`ConfigureRun`), CLI option/flag mapping across all 6 harnesses
  (`Claude`, `Qoder`, `Qwen`, `Codex`, `OpenCode`, `AGY`), `context_tokens_used` persistence, and active-turn `WorkerDelete` stop/interrupt.
- Unread counts restricted strictly to `manager` and `fixer` (`0` for `worker`, `critic`, `monitor`, `auditor`).
"""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
import tempfile
import threading
import unittest

import aiohttp

from unittest import mock

from rt_helpers import *  # noqa: F401,F403
from orch.runtime import board as B
from orch.runtime import contracts as C
from orch.runtime import routing as R
from orch.runtime import supervisor as SUP
from orch.runtime.adapters import agy as agy_mod
from orch.runtime.adapters.agy import AgyAdapter
from orch.runtime.adapters.base import (
    AgentSpec,
    SystemClock,
    apply_permission_mode_options,
    normalize_permission_mode,
)
from orch.runtime.adapters.claude import ClaudeAdapter, QoderAdapter, QwenAdapter
from orch.runtime.adapters.codex import CodexAdapter
from orch.runtime.adapters.opencode import OpenCodeAdapter
from orch.runtime.engine import Engine
from orch.runtime.golden import read_board
from orch.runtime.milestones import read_checklist
from orch.runtime.store import Store


class _MultiAgentBoardRuntime:
    def __init__(self, run_dir: Path, workspace: Path):
        self.run_dir = run_dir
        self.workspace = workspace
        self.settings: dict = {}
        self._lock = threading.RLock()
        self.clock = SystemClock()

        def mk_agent(aid: str, role: C.Role, backend: str = "claude", model: str = "claude-sonnet"):
            ch = C.Choice(backend=backend, model=model, model_id=f"{backend}.{model}", effort="high")
            return C.Agent(aid, role=role, display=aid, choice=ch, choices=[ch])

        snap = C.Snapshot(
            now=self.clock.now(),
            run=C.RunInfo(id="run-r2-pkg1", project="proj", workspace=str(workspace), run_dir=str(run_dir)),
            agents={
                "manager": mk_agent("manager", C.Role.MANAGER, "claude", "claude-opus-4-6"),
                "fixer": mk_agent("fixer", C.Role.FIXER, "claude", "claude-sonnet-4-6"),
                "worker-1": mk_agent("worker-1", C.Role.WORKER, "codex", "gpt-5.4"),
                "critic-1": mk_agent("critic-1", C.Role.CRITIC, "qoder", "qwen3-coder-plus"),
                "monitor": mk_agent("monitor", C.Role.MONITOR, "qwen", "qwen3-coder-plus"),
                "auditor": mk_agent("auditor", C.Role.AUDITOR, "opencode", "deepseek-v3"),
            },
            golden=C.GoldenBoard(path=".orch/golden.md"),
            file_backed=True,
        )
        self.store = Store.create(
            run_dir,
            self.clock,
            snap,
            read_checklist=read_checklist,
            read_board=read_board,
        )

    def state(self):
        with self._lock:
            return C.public_state(self.store.snapshot())

    def dashboard_state(self):
        with self._lock:
            return C.public_state(self.store.snapshot(), dashboard=True)

    def submit_dashboard(self, command):
        return self.submit(command)

    def close(self):
        self.store.close()

    def submit(self, command):
        if isinstance(command, C.Chat):
            with self.store._mutex, self.store._change() as chg:
                mid = C.new_id("chat", command, 0)
                msg = C.Message(
                    mid,
                    C.USER,
                    command.agent or "manager",
                    command.text,
                    delivery_target=command.delivery or "send_next",
                    receipt="delivered",
                )
                chg.actions([C.Send(msg)])
            return C.reply_json(C.CommandReply(command_id=command.id, ok=True, data={"message_id": mid}))
        return C.reply_json(C.CommandReply(command_id=command.id, ok=True, data={}))


class _InterruptibleMockAdapter(MockAdapter):
    def __init__(self, clock: FakeClock, clis: dict[str, MockCLI], registry: dict[str, "_InterruptibleMockAdapter"]):
        super().__init__(clock, MockCLI(clock, "placeholder", ALL_CAPS))
        self._clis = clis
        self._registry = registry
        self.interrupted_turns: list[str] = []
        self.stopped_count = 0

    def start(self, spec: AgentSpec, session):
        self.cli = self._clis.setdefault(spec.agent, MockCLI(self.clock, spec.agent, ALL_CAPS))
        self._registry[spec.agent] = self
        return super().start(spec, session)

    def interrupt_turn(self, cli_turn_id: str = "") -> bool:
        self.interrupted_turns.append(cli_turn_id)
        return True

    def stop(self) -> None:
        self.stopped_count += 1
        super().stop()


class TestRound2Package1StreamingAndAttribution(unittest.TestCase):
    def test_running_monitor_turn_is_not_prematurely_closed_or_dropped(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            run_dir = root / "run"
            ws_dir = root / "ws"
            ws_dir.mkdir(parents=True)
            rt = _MultiAgentBoardRuntime(run_dir, ws_dir)

            # Write a running turn in rounds/r001/turns.jsonl (written at turn start!) + streaming chunks in live/monitor.jsonl
            r001 = run_dir / "rounds" / "r001"
            r001.mkdir(parents=True, exist_ok=True)
            running_turn = {
                "turn_id": "r001-t01-monitor",
                "agent": "monitor",
                "status": "running",
                "started_at": 1700000010.0,
                "triggers": ["manager"],
                "input": "Audit worker-1 metrics.",
            }
            (r001 / "turns.jsonl").write_text(json.dumps(running_turn) + "\n", encoding="utf-8")
            live_dir = run_dir / "live"
            live_dir.mkdir(parents=True, exist_ok=True)
            (live_dir / "monitor.jsonl").write_text(
                "\n".join(
                    [
                        json.dumps({"k": "text", "s": "Checking loss curve... ", "t": 1700000011.0, "turn": "r001-t01-monitor"}),
                        json.dumps({"k": "tool", "s": "python3 check.py", "t": 1700000012.0, "turn": "r001-t01-monitor"}),
                        json.dumps({"k": "text", "s": "Metrics look healthy.", "t": 1700000013.0, "turn": "r001-t01-monitor"}),
                    ]
                )
                + "\n",
                encoding="utf-8",
            )

            board = B.Board(rt, run_dir)
            try:
                _epoch, events = board.stream_events("monitor")
                kinds = [e["kind"] for e in events]
                self.assertIn("turn_start", kinds)
                self.assertIn("input", kinds)
                self.assertIn("text", kinds)
                self.assertIn("tool_start", kinds)
                self.assertNotIn("turn_end", kinds, "Running monitor turn must not emit premature turn_end")
                inp = next(e for e in events if e["kind"] == "input")
                self.assertEqual(inp["sender"], "manager")
                self.assertEqual(inp["sender_role"], "manager")

                live_page = board.live("monitor", None, tail=500)
                self.assertGreaterEqual(len(live_page["items"]), 4)
            finally:
                rt.close()

    def test_ws_epoch0_resubscribe_multi_viewer_and_pending_inputs(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            run_dir = root / "run"
            ws_dir = root / "ws"
            ws_dir.mkdir(parents=True)
            rt = _MultiAgentBoardRuntime(run_dir, ws_dir)

            # Seed manager v2 stream at epoch 0 (the initial stream_epoch for all Orch agents)
            live_dir = run_dir / "live"
            live_dir.mkdir(parents=True, exist_ok=True)
            mgr_events = [
                {"agent": "manager", "kind": "turn_start", "cursor": {"epoch": 0, "seq": 1}, "turn": "t1", "at": 100.0},
                {"agent": "manager", "kind": "input", "cursor": {"epoch": 0, "seq": 2}, "turn": "t1", "message_id": "m-init", "sender": "user", "sender_role": "user", "text": "Start project", "at": 100.1},
                {"agent": "manager", "kind": "text", "cursor": {"epoch": 0, "seq": 3}, "turn": "t1", "block_id": "0", "text": "Working on plan.", "at": 100.2},
                {"agent": "manager", "kind": "turn_end", "cursor": {"epoch": 0, "seq": 4}, "turn": "t1", "status": "ok", "at": 100.5},
            ]
            (live_dir / "manager.jsonl").write_text(
                "\n".join(json.dumps(e) for e in mgr_events) + "\n", encoding="utf-8"
            )

            # Queue a pending message to critic-1 from manager and from user (e.g. while paused / before turn starts)
            with rt.store._mutex, rt.store._change() as chg:
                chg.actions([
                    C.Send(C.Message("m-from-mgr", "manager", "critic-1", "Please review patch A.")),
                    C.Send(C.Message("m-from-usr", C.USER, "critic-1", "Focus on memory safety.")),
                ])

            board = B.Board(rt, run_dir)
            srv, _url = B.serve(board, "127.0.0.1", 0)
            port = srv.server_address[1]
            try:
                # Check /api/live includes pending_inputs for critic-1 with sender attribution
                critic_live = board.live("critic-1", None, tail=500)
                pending = critic_live.get("pending_inputs", [])
                self.assertEqual([p["message_id"] for p in pending], ["m-from-mgr", "m-from-usr"])
                self.assertEqual(pending[0]["sender"], "manager")
                self.assertEqual(pending[0]["sender_role"], "manager")
                self.assertEqual(pending[1]["sender"], "user")
                self.assertEqual(pending[1]["sender_role"], "user")

                async def run_ws_flow():
                    async with aiohttp.ClientSession() as sess:
                        async with sess.ws_connect(f"http://127.0.0.1:{port}/api/ws") as ws:
                            await ws.send_json({"type": "hello", "clientId": "c1"})

                            async def recv_stream_frame(target_agent: str, expected_sub: int):
                                while True:
                                    frame = await asyncio.wait_for(ws.receive_json(), timeout=5.0)
                                    fence = frame.get("fence") or {}
                                    if fence.get("agent") == target_agent and fence.get("subscriptionId") == expected_sub:
                                        return frame

                            # 1. Subscribe to manager (cold)
                            await ws.send_json({
                                "type": "subscribe",
                                "agent": "manager",
                                "fence": {"clientId": "c1", "subscriptionId": 1, "agent": "manager"},
                                "viewer": {"viewerId": "c1:manager", "shown": True, "seq": 0},
                            })
                            snap1 = await recv_stream_frame("manager", 1)
                            self.assertEqual(snap1["kind"], "snapshot")
                            self.assertEqual(snap1["cursor"], {"epoch": 0, "seq": 4})
                            self.assertEqual(len(snap1["events"]), 4)

                            # 2. Concurrently subscribe to critic-1 on the same WS client (split pane or tab switch)
                            await ws.send_json({
                                "type": "subscribe",
                                "agent": "critic-1",
                                "fence": {"clientId": "c1", "subscriptionId": 2, "agent": "critic-1"},
                                "viewer": {"viewerId": "c1:critic-1", "shown": True, "seq": 0},
                            })
                            snap_critic = await recv_stream_frame("critic-1", 2)
                            self.assertEqual(snap_critic["kind"], "snapshot")
                            self.assertEqual(len(snap_critic.get("pendingInputs", [])), 2)

                            # Both manager and critic-1 viewers remain active; push a live manager event
                            new_ev = {
                                "agent": "manager",
                                "kind": "text",
                                "cursor": {"epoch": 0, "seq": 5},
                                "turn": "t2",
                                "block_id": "0",
                                "text": "Still streaming!",
                                "at": 101.0,
                            }
                            with (live_dir / "manager.jsonl").open("a", encoding="utf-8") as fh:
                                fh.write(json.dumps(new_ev) + "\n")
                            batch_mgr = await recv_stream_frame("manager", 1)
                            self.assertEqual(batch_mgr["kind"], "batch")
                            self.assertEqual(batch_mgr["events"][0]["text"], "Still streaming!")

                            # 3. Re-subscribe to manager at epoch 0 cursor {epoch: 0, seq: 5} -> must NOT emit "reset"!
                            await ws.send_json({
                                "type": "subscribe",
                                "agent": "manager",
                                "fence": {"clientId": "c1", "subscriptionId": 3, "agent": "manager"},
                                "cursor": {"epoch": 0, "seq": 5},
                                "viewer": {"viewerId": "c1:manager", "shown": True, "seq": 5},
                            })
                            snap_return = await recv_stream_frame("manager", 3)
                            self.assertNotEqual(snap_return["kind"], "reset", "Epoch-0 re-subscribe must never emit reset")
                            self.assertEqual(snap_return["kind"], "batch")
                            self.assertEqual(snap_return["events"], [])
                            self.assertEqual(snap_return["cursor"], {"epoch": 0, "seq": 5})

                asyncio.run(run_ws_flow())
            finally:
                srv.shutdown()
                srv.server_close()
                rt.close()

    def test_unread_counts_restricted_strictly_to_manager_and_fixer(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            run_dir = root / "run"
            ws_dir = root / "ws"
            ws_dir.mkdir(parents=True)
            rt = _MultiAgentBoardRuntime(run_dir, ws_dir)

            with rt.store._mutex, rt.store._change() as chg:
                chg.actions([
                    C.Send(C.Message("m1", "manager", C.USER, "Done part 1")),
                    C.Send(C.Message("m2", "fixer", C.USER, "Fixed CI error")),
                    C.Send(C.Message("m3", "worker-1", C.USER, "Finished task 2")),
                    C.Send(C.Message("m4", "critic-1", C.USER, "Reviewed task 1")),
                    C.Send(C.Message("m5", "monitor", C.USER, "Watched metrics")),
                    C.Send(C.Message("m6", "auditor", C.USER, "Audited run")),
                ])

            board = B.Board(rt, run_dir)
            try:
                events = {aid: ev["unread"] for aid, ev in board.status_events().items()}
                self.assertEqual(events["manager"], 1)
                self.assertEqual(events["fixer"], 1)
                self.assertEqual(events["worker-1"], 0)
                self.assertEqual(events["critic-1"], 0)
                self.assertEqual(events["monitor"], 0)
                self.assertEqual(events["auditor"], 0)
            finally:
                rt.close()


class TestRound2Package1PermissionsContextAndLifecycle(unittest.TestCase):
    def test_permission_mode_normalization_and_all_six_adapter_mappings(self):
        self.assertEqual(normalize_permission_mode("ask"), "default")
        self.assertEqual(normalize_permission_mode("accept-edits"), "autoEdit")
        self.assertEqual(normalize_permission_mode("auto"), "fullAuto")
        self.assertEqual(normalize_permission_mode("full-access"), "bypassPermissions")
        self.assertEqual(normalize_permission_mode("plan"), "plan")

        clock = SystemClock()
        with tempfile.TemporaryDirectory() as tmp:
            # 1. Claude
            claude_opts = apply_permission_mode_options("claude", {}, "ask")
            self.assertEqual(claude_opts["permission_mode"], "default")
            claude_spec = AgentSpec("manager", C.Role.MANAGER, C.Choice("claude", "claude-sonnet", options=claude_opts), tmp)
            claude_cmd = ClaudeAdapter(clock)._args(claude_spec, "sid-1", resume=False, terminal=False)
            self.assertIn("--permission-mode", claude_cmd)
            self.assertNotIn("--dangerously-skip-permissions", claude_cmd)

            # 2. Qoder
            qoder_opts_full = apply_permission_mode_options("qoder", {}, "full-access")
            qoder_spec_full = AgentSpec("critic-1", C.Role.CRITIC, C.Choice("qoder", "auto", options=qoder_opts_full), tmp)
            qoder_cmd_full = QoderAdapter(clock)._args(qoder_spec_full, "sid-2", resume=False, terminal=False)
            self.assertIn("--permission-mode", qoder_cmd_full)
            self.assertIn("bypass_permissions", qoder_cmd_full)
            qoder_opts_ask = apply_permission_mode_options("qoder", {}, "ask")
            qoder_spec_ask = AgentSpec("critic-1", C.Role.CRITIC, C.Choice("qoder", "auto", options=qoder_opts_ask), tmp)
            qoder_cmd_ask = QoderAdapter(clock)._args(qoder_spec_ask, "sid-3", resume=False, terminal=False)
            self.assertNotIn("--dangerously-skip-permissions", qoder_cmd_ask)
            self.assertIn("--permission-mode", qoder_cmd_ask)

            # 3. Qwen
            qwen_opts_edit = apply_permission_mode_options("qwen", {}, "accept-edits")
            qwen_spec_edit = AgentSpec("monitor", C.Role.MONITOR, C.Choice("qwen", "coder-model", options=qwen_opts_edit), tmp)
            qwen_cmd = QwenAdapter(clock)._args(qwen_spec_edit, "sid-4", resume=False, terminal=False)
            self.assertNotIn("-y", qwen_cmd)
            self.assertIn("--approval-mode", qwen_cmd)
            self.assertIn("auto-edit", qwen_cmd)

            # 4. Codex
            codex_opts_ask = apply_permission_mode_options("codex", {}, "ask")
            self.assertEqual(codex_opts_ask["approval_policy"], "on-request")
            self.assertEqual(codex_opts_ask["sandbox"], "workspace-write")
            codex_spec = AgentSpec("worker-1", C.Role.WORKER, C.Choice("codex", "gpt-5.4", options=codex_opts_ask), tmp)
            codex_eff = CodexAdapter(clock)._effective_options(codex_spec)
            self.assertEqual(codex_eff["approval_policy"], "on-request")
            self.assertEqual(codex_eff["sandbox"], "workspace-write")

            # 5. OpenCode
            oc_opts_ask = apply_permission_mode_options("opencode", {}, "ask")
            self.assertFalse(oc_opts_ask["auto"])
            self.assertEqual(oc_opts_ask["permission_mode"], "default")
            oc_opts_auto = apply_permission_mode_options("opencode", {}, "full-access")
            self.assertTrue(oc_opts_auto["auto"])
            self.assertEqual(oc_opts_auto["permission_mode"], "bypassPermissions")

            # 6. AGY
            agy_opts_plan = apply_permission_mode_options("agy", {}, "plan")
            self.assertEqual(agy_opts_plan["mode"], "plan")
            self.assertFalse(agy_opts_plan["dangerously_skip_permissions"])
            agy_ad = AgyAdapter(clock)
            agy_cmd_plan = agy_ad._args(C.Choice("agy", "gemini", options=agy_opts_plan), None, terminal=False)
            self.assertIn("--mode", agy_cmd_plan)
            self.assertIn("plan", agy_cmd_plan)
            self.assertNotIn("--dangerously-skip-permissions", agy_cmd_plan)
            agy_opts_full = apply_permission_mode_options("agy", {}, "full-access")
            agy_cmd_full = agy_ad._args(C.Choice("agy", "gemini", options=agy_opts_full), None, terminal=False)
            self.assertIn("--dangerously-skip-permissions", agy_cmd_full)

    def test_engine_configure_run_permissions_context_and_worker_delete_interrupts_active_turn(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            run_dir = root / "run"
            ws_dir = root / "ws"
            ws_dir.mkdir(parents=True)
            clock = FakeClock()

            clis: dict[str, MockCLI] = {
                "manager": MockCLI(clock, "manager", ALL_CAPS),
                "worker-1": MockCLI(clock, "worker-1", ALL_CAPS),
            }
            created_adapters: dict[str, _InterruptibleMockAdapter] = {}

            def make_claude():
                return _InterruptibleMockAdapter(clock, clis, created_adapters)

            mgr_choice = C.Choice(backend="claude", model="opus", model_id="claude.opus")
            w1_choice = C.Choice(backend="claude", model="sonnet", model_id="claude.sonnet")
            init_snap = C.Snapshot(
                now=clock.now(),
                run=C.RunInfo(id="run-eng", project="proj", workspace=str(ws_dir), run_dir=str(run_dir)),
                agents={
                    "manager": C.Agent("manager", role=C.Role.MANAGER, display="Manager", cwd=str(ws_dir), choice=mgr_choice, choices=[mgr_choice]),
                    "worker-1": C.Agent("worker-1", role=C.Role.WORKER, display="worker-1", cwd=str(ws_dir), choice=w1_choice, choices=[w1_choice]),
                },
                file_backed=True,
            )

            eng = Engine(run_dir, clock, {"claude": make_claude}, {"strict_actions": False})
            eng.start(init_snap)
            try:
                # 1. ConfigureRun sets per-agent permission_mode + context_window and run-level context_window
                rep = eng.submit(
                    C.ConfigureRun(
                        id="cmd-perm",
                        agent="worker-1",
                        permission_mode="accept-edits",
                        context_window=400_000,
                        auto_compact_threshold_pct=75,
                    )
                )
                self.assertTrue(rep["ok"], rep)
                snap = eng.store.snapshot()
                self.assertEqual(snap.agents["worker-1"].permission_mode, "autoEdit")
                self.assertEqual(snap.agents["worker-1"].context_window, 400_000)
                self.assertEqual(snap.settings.auto_compact_threshold_pct, 75)
                spec = eng._spec("worker-1", snap.agents["worker-1"].choice, None, run_dir)
                self.assertEqual(spec.choice.options.get("permission_mode"), "acceptEdits")

                # 2. Persist context_tokens_used + context_window from TurnEnded.meta and emit attributed StreamKind.INPUT
                w1_cli = clis["worker-1"]
                w1_cli.script(
                    CliReply(text="Starting long job.", jobs=["j1"]),
                    CliReply(text="Still thinking...", ends=False),
                )
                eng.submit(C.Chat(id="cmd-chat", agent="worker-1", text="Run job please"))
                eng.step()
                clock.advance(2.0)
                eng.step()
                # Check live/worker-1.jsonl has sender="user", sender_role="user" on StreamKind.INPUT
                w1_live_lines = [
                    json.loads(line)
                    for line in (run_dir / "live" / "worker-1.jsonl").read_text(encoding="utf-8").splitlines()
                    if line.strip()
                ]
                inp_events = [e for e in w1_live_lines if e.get("kind") == "input"]
                self.assertTrue(inp_events)
                self.assertEqual(inp_events[0]["sender"], "user")
                self.assertEqual(inp_events[0]["sender_role"], "user")

                # Record token usage via TurnEnded meta in Store
                te = eng.store.begin(
                    C.TurnEnded(
                        "manager",
                        clock.now(),
                        "manager-1",
                        "9",
                        text="ok",
                        meta={"context_usage_pct": 42.5, "context_tokens_used": 85_000, "context_window": 200_000},
                    )
                )
                eng.store.apply(te, [])
                mgr_snap = eng.store.snapshot().agents["manager"]
                self.assertEqual(mgr_snap.context_tokens_used, 85_000)
                self.assertEqual(mgr_snap.context_window, 200_000)

                # 3. Start a second turn on worker-1 that stays open (ends=False) while unstopped job worker-1/j1 runs,
                # then delete worker-1 -> Engine._reconcile_lifecycle must interrupt the active CLI turn immediately!
                eng.submit(C.Chat(id="cmd-chat-2", agent="worker-1", text="Keep working"))
                eng.step()
                active_turn = eng.store.snapshot().turns.get("worker-1")
                self.assertIsNotNone(active_turn)
                self.assertEqual(active_turn.status, C.TurnStatus.RUNNING)
                del_rep = eng.submit(C.WorkerDelete(id="cmd-del", agent="worker-1", jobs="finish"))
                self.assertTrue(del_rep["ok"], del_rep)
                eng.step()
                w1_adapter = created_adapters["worker-1"]
                self.assertTrue(w1_adapter.interrupted_turns, "Active turn must be interrupted on WorkerDelete")

                # And once the remaining job ends, the deleted worker's CLI process is stopped cleanly
                w1_cli.job_end("j1", exit_code=0)
                eng.step()
                self.assertGreaterEqual(w1_adapter.stopped_count, 1)
            finally:
                eng.close()

    def test_agy_stop_job_matches_bash_exec_in_place_and_shell_c(self):
        ad = AgyAdapter(SystemClock())
        ad.pid = 4242
        ad.job_map["worker-1/task-35"] = C.Job(
            id="worker-1/task-35",
            agent="worker-1",
            label="sleep 45",
            started=100.0,
            state=C.JobState.RUNNING,
            command="sleep 45",
        )
        # Case 1: GNU bash -c "sleep 45" exec'd "sleep 45" in place (r[3] == "sleep 45", r[1] == self.pid, r[0] == r[2])
        with (
            mock.patch.object(ad, "_alive_now", return_value=True),
            mock.patch.object(agy_mod, "_ps", return_value=[(5001, 4242, 5001, "sleep 45")]),
            mock.patch("os.killpg") as m_killpg,
        ):
            self.assertTrue(ad.stop_job("worker-1/task-35"))
            m_killpg.assert_called_once_with(5001, agy_mod.signal.SIGTERM)

        # Case 2: Compound command keeping "/bin/bash -c sleep 45 && echo ok"
        ad.job_map["worker-1/task-36"] = C.Job(
            id="worker-1/task-36",
            agent="worker-1",
            label="compound",
            started=101.0,
            state=C.JobState.RUNNING,
            command="sleep 45 && echo ok",
        )
        with (
            mock.patch.object(ad, "_alive_now", return_value=True),
            mock.patch.object(agy_mod, "_ps", return_value=[(5002, 4242, 5002, "/bin/bash -c sleep 45 && echo ok")]),
            mock.patch("os.killpg") as m_killpg,
        ):
            self.assertTrue(ad.stop_job("worker-1/task-36"))
            m_killpg.assert_called_once_with(5002, agy_mod.signal.SIGTERM)

    def test_v2_file_backed_allows_direct_user_chat_to_monitor_and_auditor(self):
        mon = agent("monitor", Role.MONITOR)
        aud = agent("auditor", Role.AUDITOR)
        mgr = agent("manager", Role.MANAGER)

        # v1 (not file_backed): still refuses Chat to monitor and auditor with WRONG_ROLE
        v1_snap = C.Snapshot(now=T0, agents={"manager": mgr, "monitor": mon, "auditor": aud}, file_backed=False)
        for role_id in ("monitor", "auditor"):
            v1_acts = decide(R.module(), v1_snap, C.Chat(id=f"c-v1-{role_id}", agent=role_id, text="Hello"))
            rep = assert_has(self, v1_acts, C.CommandReply, ok=False)
            self.assertEqual(rep.text.values["why"], C.Refusal.WRONG_ROLE)

        # v2 (file_backed=True): allows direct Chat(USER_CHAT) to monitor and auditor, routes reply to ToUser without SetWatch
        v2_snap = C.Snapshot(
            now=T0,
            agents={"manager": mgr, "monitor": mon, "auditor": aud},
            watch={"worker-1": C.Watch(worker="worker-1", asked="watch-msg-1")},
            file_backed=True,
        )
        for role_id in ("monitor", "auditor"):
            v2_acts = decide(R.module(), v2_snap, C.Chat(id=f"c-v2-{role_id}", agent=role_id, text="Status summary?"))
            assert_has(self, v2_acts, C.Send, recipient=role_id, sender=C.USER, trigger=C.Trigger.USER_CHAT)
            assert_has(self, v2_acts, C.CommandReply, ok=True)

            # Direct USER_CHAT reply stays with ToUser (no message to manager, no SetWatch)
            end_snap, te = turn_ended(copy.deepcopy(v2_snap), role_id, text="TOY-OK", triggers=[C.Trigger.USER_CHAT])
            r_acts = decide(R.module(), end_snap, te)
            assert_has(self, r_acts, C.ToUser, sender=role_id, recipient=C.USER, body="TOY-OK")
            self.assertEqual(sent_to(r_acts, "manager"), [])
            sup_acts = decide(SUP.module(), end_snap, te, prior=r_acts)
            assert_none(self, sup_acts, C.SetWatch)


if __name__ == "__main__":
    unittest.main()
