"""Targeted offline unit tests for Task 50 (Pass-3 Modules 2-4 Python Backend).

Covers all 7 backend deliverables + FIFO/pipe safety without binding any loopback sockets.
"""
from __future__ import annotations

import os
import random
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from unittest.mock import MagicMock

from orch import boards as B
from orch import config as cfg_mod
from orch.runtime import accounts, board as rt_board, contracts as C, engine as rt_engine
from orch.runtime import hub as rt_hub, model_picker, recovery, reminders, routing, store as rt_store
from orch.runtime import summarizer, supervisor, texts, workers
from orch.runtime.adapters.mock import FakeClock


def _make_store(tmp: Path, *, with_manager: bool = True, with_worker: bool = True) -> rt_store.Store:
    ws = tmp / "ws"
    ws.mkdir(parents=True, exist_ok=True)
    run_dir = ws / ".orch" / "runs" / "proj" / "r1"
    run_dir.mkdir(parents=True, exist_ok=True)
    clock = FakeClock(1000.0)
    st = rt_store.Store.create(
        run_dir,
        clock,
        C.Snapshot(
            now=1000.0,
            run=C.RunInfo(id="r1", project="proj", workspace=str(ws), run_dir=str(run_dir), goal="Ship v2"),
            catalog=[
                C.ModelInfo(id="claude-opus", backend="claude", model="claude-opus-4-6", efforts=["low", "medium", "high"], default_effort="high"),
                C.ModelInfo(id="qwen-max", backend="qwen", model="qwen3-max", efforts=[], default_effort=""),
                C.ModelInfo(id="qoder-auto", backend="qoder", model="auto", efforts=[], default_effort=""),
                C.ModelInfo(id="opencode-ds", backend="opencode", provider="opencode", model="deepseek", efforts=[], default_effort=""),
                C.ModelInfo(id="failover-probe", backend="command", model="probe", efforts=[], default_effort=""),
            ],
            file_backed=True,
        ),
    )
    if with_manager:
        st.add_agent(C.Agent(
            id="manager", role=C.Role.MANAGER, display="the manager", cwd=str(ws),
            choice=C.Choice(backend="claude", model="claude-opus-4-6", model_id="claude-opus"),
        ))
    if with_worker:
        st.add_agent(C.Agent(
            id="worker-1", role=C.Role.WORKER, display="worker-1", cwd=str(ws),
            choice=C.Choice(backend="claude", model="claude-opus-4-6", model_id="claude-opus"),
        ))
    return st


class _StoreRuntime:
    def __init__(self, st: rt_store.Store, settings: dict | None = None):
        self.store = st
        self.settings = settings or {}

    def state(self):
        return C.public_state(self.store.snapshot(), dashboard=False)

    def dashboard_state(self):
        return C.public_state(self.store.snapshot(), dashboard=True)

    def submit(self, cmd):
        return {"ok": True}

    def message(self, mid):
        return self.store.snapshot().messages.get(mid)

    def messages(self, **kw):
        return self.store.messages(**kw)


class Mod2RestartContinueTests(unittest.TestCase):
    def _tmp(self) -> Path:
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        return Path(td.name)

    def test_idle_close_reopen_and_session_resumed_never_send_restart_continue(self):
        td = self._tmp()
        st = _make_store(td)
        self.addCleanup(st.close)
        # Simulate a prior stopped turn, then WorkerClose while idle.
        with st._mutex, st._change() as c:
            c.s.turns["worker-1"] = C.Turn(
                "r001-t01-worker-1", "worker-1", started=900.0, ended=950.0,
                status=C.TurnStatus.STOPPED, started_by=["m1"],
            )
        st.act("close-1", [C.SetLifecycle("worker-1", C.Lifecycle.CLOSED)])
        self.assertTrue(st.snapshot().agents["worker-1"].resume_idle)

        # Reopen worker-1 and emit SessionChanged(RESUMED) — resume_idle stays True!
        st.act("reopen-1", [C.SetLifecycle("worker-1", C.Lifecycle.OPEN)])
        ev = C.SessionChanged("worker-1", 1010.0, "s1", "1", "u1", session_id="sess-1", change=C.SessionChange.RESUMED)
        st.begin(ev)
        snap = st.snapshot()
        self.assertTrue(snap.agents["worker-1"].resume_idle)

        acts = recovery.module().decide(snap, ev)
        st.apply(ev, acts)
        keys = [a.message.key for a in acts if isinstance(a, C.Send) and a.message.text]
        self.assertNotIn(C.TextKey.RESTART_CONTINUE, keys)

        # Once an actual new turn starts, resume_idle clears.
        ts = C.TurnStarted("worker-1", 1020.0, "s1", "2", "u2")
        st.begin(ts)
        st.apply(ts, [])
        self.assertFalse(st.snapshot().agents["worker-1"].resume_idle)

    def test_genuine_mid_turn_interruption_still_sends_restart_continue(self):
        td = self._tmp()
        st = _make_store(td)
        self.addCleanup(st.close)
        with st._mutex, st._change() as c:
            c.s.turns["worker-1"] = C.Turn(
                "r001-t01-worker-1", "worker-1", started=900.0, ended=950.0,
                status=C.TurnStatus.STOPPED, started_by=["m1"],
            )
            c.s.agents["worker-1"].resume_idle = False
        ev = C.SessionChanged("worker-1", 1010.0, "s1", "1", "u1", session_id="sess-1", change=C.SessionChange.RESUMED)
        st.begin(ev)
        acts = recovery.module().decide(st.snapshot(), ev)
        st.apply(ev, acts)
        keys = [a.message.key for a in acts if isinstance(a, C.Send) and a.message.text]
        self.assertIn(C.TextKey.RESTART_CONTINUE, keys)

    def test_synthetic_empty_stopped_turn_is_not_unfinished(self):
        td = self._tmp()
        st = _make_store(td)
        self.addCleanup(st.close)
        with st._mutex, st._change() as c:
            c.s.turns["worker-1"] = C.Turn(
                "r001-t01-worker-1", "worker-1", started=900.0, ended=950.0,
                status=C.TurnStatus.STOPPED,
            )
        ev = C.SessionChanged("worker-1", 1010.0, "s1", "1", "u1", session_id="sess-1", change=C.SessionChange.RESUMED)
        st.begin(ev)
        acts = recovery.module().decide(st.snapshot(), ev)
        st.apply(ev, acts)
        keys = [a.message.key for a in acts if isinstance(a, C.Send) and a.message.text]
        self.assertNotIn(C.TextKey.RESTART_CONTINUE, keys)


class Mod2ModelsPickerTests(unittest.TestCase):
    def _tmp(self) -> Path:
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        return Path(td.name)

    def test_excludes_internal_backends_and_populates_cli_efforts(self):
        td = self._tmp()
        st = _make_store(td)
        self.addCleanup(st.close)
        settings = {
            "models": {
                "failover-probe": {"backend": "command", "backend_options": {"command": ["echo", "ok"]}},
                "mock-test": {"backend": "mock", "backend_options": {"model": "mock-1"}},
                "qwen-max": {"backend": "qwen", "backend_options": {"model": "qwen3-max"}},
                "qoder-auto": {"backend": "qoder", "backend_options": {"model": "auto"}},
                "opencode-ds": {"backend": "opencode", "backend_options": {"model": "opencode/deepseek"}},
            }
        }
        b = rt_board.Board(_StoreRuntime(st, settings), st.run_dir)
        cat = b.models_catalog(include_discovered=False)
        ids = {m["id"]: m for m in cat["models"]}
        self.assertNotIn("failover-probe", ids)
        self.assertNotIn("mock-test", ids)
        self.assertEqual(ids["qwen-max"]["efforts"], ["low", "medium", "high", "xhigh"])
        self.assertEqual(ids["qwen-max"]["default_effort"], "high")
        self.assertEqual(ids["opencode-ds"]["efforts"], ["low", "medium", "high"])
        self.assertEqual(ids["opencode-ds"]["default_effort"], "high")
        self.assertTrue({"low", "medium", "high"}.issubset(set(ids["qoder-auto"]["efforts"])))

        # Explicit include_internal=True returns internal backends.
        cat_all = b.models_catalog(include_discovered=False, include_internal=True)
        all_ids = {m["id"] for m in cat_all["models"]}
        self.assertIn("failover-probe", all_ids)
        self.assertIn("mock-test", all_ids)

        # Active internal model on queried agent is included even without include_internal=True.
        st.set_agent("worker-1", choices=[C.Choice(backend="command", model="probe", model_id="failover-probe")])
        with st._mutex, st._change() as c:
            c.s.agents["worker-1"].choice = C.Choice(backend="command", model="probe", model_id="failover-probe")
        b.invalidate_state()
        cat_agent = b.models_catalog(agent_id="worker-1", include_discovered=False)
        self.assertIn("failover-probe", {m["id"] for m in cat_agent["models"]})


class Mod2AdvisorAndDisplayTests(unittest.TestCase):
    def _tmp(self) -> Path:
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        return Path(td.name)

    def test_advisor_role_roster_sorting_display_normalization_and_timer_prompt(self):
        td = self._tmp()
        st = _make_store(td)
        self.addCleanup(st.close)
        st.add_agent(C.Agent(id="monitor", role=C.Role.MONITOR, display="the monitor", cwd=str(td)))
        st.add_agent(C.Agent(id="auditor", role=C.Role.AUDITOR, display="The Auditor", cwd=str(td)))
        st.add_agent(C.Agent(id="advisor", role=C.Role.ADVISOR, display="the advisor", cwd=str(td)))

        snap = st.snapshot()
        self.assertEqual(snap.public_name("manager"), "Manager")
        self.assertEqual(snap.public_name("monitor"), "Monitor")
        self.assertEqual(snap.public_name("auditor"), "Auditor")
        self.assertEqual(snap.public_name("advisor"), "Advisor")

        # Advisor system prompt loads advisor.md
        prompt = texts.system_prompt(snap, "advisor")
        self.assertIn("strategic advisor", prompt.lower())

        # SetFixerTimer with custom prompt on Advisor
        cmd = C.from_dict(C.UserCommand, {
            "type": "SetFixerTimer", "id": "cmd-timer-1", "agent": "advisor", "minutes": 15,
            "prompt": "Check milestones and advise on risks.",
        })
        acts = supervisor.decide(snap, cmd)
        st.act("timer-1", acts)
        snap2 = st.snapshot()
        adv = snap2.agents["advisor"]
        self.assertEqual(adv.check_minutes, 15)
        self.assertEqual(adv.check_prompt, "Check milestones and advise on risks.")

        # Roster: Advisor sorts ABOVE Manager and exposes check_minutes / check_prompt
        pub = C.public_state(snap2, dashboard=True)
        roster = rt_hub.build_team_roster(pub)
        self.assertEqual(roster[0]["id"], "advisor")
        self.assertEqual(roster[0]["group"], "advisor")
        self.assertEqual(roster[0]["order_key"][0], -1)
        self.assertEqual(roster[0]["display"], "Advisor")
        self.assertEqual(roster[0]["check_minutes"], 15)
        self.assertEqual(roster[0]["check_prompt"], "Check milestones and advise on risks.")
        self.assertEqual(roster[1]["id"], "manager")
        self.assertEqual(roster[1]["display"], "Manager")

        # Tick triggers custom prompt instead of FIXER_CHECK
        tick_snap = replace(snap2, now=adv.next_check + 1.0)
        tick_acts = supervisor.decide(tick_snap, C.Tick(at=tick_snap.now))
        sent = [a.message for a in tick_acts if isinstance(a, C.Send) and a.message.recipient == "advisor"]
        self.assertEqual(len(sent), 1)
        self.assertEqual(sent[0].body, "Check milestones and advise on risks.")
        self.assertIsNone(sent[0].text)

        # Empty check_prompt falls back to TextKey.FIXER_CHECK
        st.act("timer-2", supervisor.decide(snap2, C.SetFixerTimer(id="cmd-timer-2", agent="advisor", minutes=10, prompt="")))
        snap3 = st.snapshot()
        tick_snap2 = replace(snap3, now=snap3.agents["advisor"].next_check + 1.0)
        tick_acts2 = supervisor.decide(tick_snap2, C.Tick(at=tick_snap2.now))
        sent2 = [a.message for a in tick_acts2 if isinstance(a, C.Send) and a.message.recipient == "advisor"]
        self.assertEqual(len(sent2), 1)
        self.assertEqual(sent2[0].key, C.TextKey.FIXER_CHECK)


class Mod2WorkerAddAndDeleteTests(unittest.TestCase):
    def _tmp(self) -> Path:
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        return Path(td.name)

    def test_worker_add_dual_models_empty_roster_and_optional_manager(self):
        td = self._tmp()
        st = _make_store(td, with_manager=False, with_worker=False)
        self.addCleanup(st.close)
        models_map = {
            "claude-opus": C.Choice(backend="claude", model="claude-opus-4-6", model_id="claude-opus"),
            "qwen-max": C.Choice(backend="qwen", model="qwen3-max", model_id="qwen-max"),
        }
        # Add worker + paired critic with explicit critic_model_id even when roster is empty
        cmd = C.WorkerAdd(
            id="c1", role=C.Role.WORKER, model_id="claude-opus", effort="high",
            critic_model_id="qwen-max", critic_effort="medium",
        )
        acts = workers.decide(st.snapshot(), cmd, (), models_map)
        st.act("add-1", acts)
        snap = st.snapshot()
        self.assertIn("worker-1", snap.agents)
        self.assertIn("critic-worker-1", snap.agents)
        self.assertEqual(snap.agents["worker-1"].choice.model_id, "claude-opus")
        self.assertEqual(snap.agents["critic-worker-1"].choice.model_id, "qwen-max")
        self.assertEqual(snap.agents["critic-worker-1"].choice.effort, "medium")

        # Add Manager when 0 active managers exist -> succeeds; second Manager -> refused
        acts_mgr = workers.decide(st.snapshot(), C.WorkerAdd(id="c2", role=C.Role.MANAGER, model_id="claude-opus"), (), models_map)
        st.act("add-mgr", acts_mgr)
        self.assertIsNotNone(st.snapshot().manager)
        acts_mgr2 = workers.decide(st.snapshot(), C.WorkerAdd(id="c3", role=C.Role.MANAGER, model_id="claude-opus"), (), models_map)
        reply2 = next(a for a in acts_mgr2 if isinstance(a, C.CommandReply))
        self.assertFalse(reply2.ok)

        # Add Advisor
        acts_adv = workers.decide(st.snapshot(), C.WorkerAdd(id="c4", role=C.Role.ADVISOR, model_id="qwen-max"), (), models_map)
        st.act("add-adv", acts_adv)
        self.assertIn("advisor-1", st.snapshot().agents)

    def test_worker_delete_reclaims_sessions_and_lifecycle(self):
        td = self._tmp()
        st = _make_store(td)
        self.addCleanup(st.close)
        with st._mutex, st._change() as c:
            c.s.agents["worker-1"].sessions["claude"] = C.SessionRef("sess-w1", session_key="claude")
            c.s.agents["worker-1"].session_key = "claude"
        st.act("del-1", [C.SetLifecycle("worker-1", C.Lifecycle.DELETED)])
        ag = st.snapshot().agents["worker-1"]
        self.assertEqual(ag.lifecycle, C.Lifecycle.DELETED)
        self.assertEqual(ag.sessions, {})
        self.assertEqual(len(ag.archived_sessions), 1)

        # Engine._reconcile_lifecycle revokes MCP token, closes side engine, stops adapter
        eng = object.__new__(rt_engine.Engine)
        eng.store = st
        eng.adapters = {"worker-1": MagicMock()}
        eng._closing_workers = set()
        eng._interrupted_closed_turns = set()
        eng._side_engines = {"worker-1": (MagicMock(), MagicMock(), MagicMock())}
        eng._host = MagicMock()
        eng._stop = MagicMock()
        eng._end_side_chat = MagicMock()
        changed = eng._reconcile_lifecycle()
        self.assertTrue(changed)
        eng._stop.assert_called_once_with("worker-1")
        eng._end_side_chat.assert_called_once_with("worker-1")
        eng._host.revoke_agent.assert_called_once_with("worker-1")


class Mod2FlexibleProjectsTests(unittest.TestCase):
    def _tmp(self) -> Path:
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        return Path(td.name)

    def test_config_allows_single_worker_without_manager_or_critic(self):
        cfg = cfg_mod.Config(
            path="/tmp/fake.yaml",
            output_dir="/tmp/out",
            monitors=[
                cfg_mod.MonitorConfig(
                    name="solo",
                    workspace="/tmp",
                    working_dir="/tmp",
                    goal="",
                    max_rounds=10,
                    controller=cfg_mod.ControllerConfig(mode="managed"),
                    agents=[cfg_mod.AgentConfig(name="worker-1", role="worker", backend="mock")],
                    output_dir="/tmp/out",
                )
            ],
        )
        warnings = cfg_mod.validate(cfg)
        self.assertIsInstance(warnings, list)

    def test_naming_model_can_be_disabled(self):
        ws = self._tmp()
        code, resp = accounts.set_naming_model(ws, {"backend": "none", "model": ""})
        self.assertEqual(code, 200)
        self.assertEqual(resp["naming_model"]["backend"], "none")
        self.assertEqual(accounts.get_naming_model(ws), {"backend": "none", "model": "", "effort": ""})
        self.assertIsNone(summarizer.resolve_flash_client_from_settings({"naming_model": {"backend": "none", "model": ""}}))
        self.assertIsNone(summarizer.resolve_flash_client_from_settings({"naming_model": {"backend": "disabled", "model": "x"}}))

    def test_goal_md_file_api_and_paused_first_hub_bootstrap(self):
        td = self._tmp()
        primary_ws = td / "primary"
        primary_ws.mkdir()
        primary_board = rt_board.Board(
            rt_hub.WorkspaceOnlyRuntime(primary_ws, name="Primary"),
            primary_ws / ".orch" / "workspace_slot",
            home_dir=td,
        )
        ws = td / "fresh_proj"
        ws.mkdir()
        hub = rt_hub.ProjectHub(
            primary_board,
            hub_registry_path=td / "hub.json",
            home_dir=td,
            enable_sibling_probe=False,
        )
        code, res = hub.add_workspace(str(ws), name="FreshProj")
        self.assertEqual(code, 200)
        slot = hub.resolve_slot(res["project"]["id"])
        self.assertIsNotNone(slot)
        self.assertIsNotNone(slot.board)
        if hasattr(slot.board.runtime, "store"):
            self.addCleanup(slot.board.runtime.store.close)
        st_dict = slot.board.dashboard_state()
        self.assertTrue(st_dict["paused"])
        self.assertTrue(st_dict["file_backed"])

        # Write .orch/goal.md via /api/file and verify run.goal updates
        sc, sres = slot.board.save_file({"path": ".orch/goal.md", "content": "Build awesome feature\n", "expected_sha256": ""})
        self.assertEqual(sc, 200, sres)
        self.assertEqual(slot.board.dashboard_state()["run"]["goal"], "Build awesome feature")

        # Add worker, upsert assignment, resume run — all work out-of-the-box
        c_code, c_res = slot.board.command({"type": "WorkerAdd", "id": "wadd-1", "role": "worker"})
        self.assertEqual(c_code, 200, c_res)
        self.assertTrue(c_res["ok"], c_res)
        a_code, a_res = slot.board.handle_assignments({"action": "upsert", "title": "First task"})
        self.assertEqual(a_code, 200, a_res)
        r_code, r_res = slot.board.command({"type": "ResumeRun", "id": "res-1"})
        self.assertEqual(r_code, 200, r_res)
        self.assertFalse(slot.board.dashboard_state()["paused"])


class Mod3And4WorkBoardAndRubricTests(unittest.TestCase):
    def _tmp(self) -> Path:
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        return Path(td.name)

    def test_work_board_auto_sync_reminder_and_notify_manager(self):
        td = self._tmp()
        st = _make_store(td)
        self.addCleanup(st.close)
        tb_path = st.run_dir / "task-board.md"
        tb_path.write_text("# Task Board\n\n## Next steps\n- Keep this note\n\n## Findings\n- Found X\n", encoding="utf-8")

        b = rt_board.Board(_StoreRuntime(st), st.run_dir)
        code, res = b.handle_assignments({
            "action": "upsert", "id": "a1", "title": "Implement API",
            "status": "current", "assignees": ["worker-1"], "description": "Add endpoints",
        })
        self.assertEqual(code, 200, res)
        # Zero chat messages sent to Manager on upsert
        self.assertEqual(len(st.snapshot().messages), 0)
        self.assertTrue(st.snapshot().board_ui_dirty)

        # task-board.md synced with ## Assignments while preserving ## Next steps and ## Findings
        tb_text = tb_path.read_text(encoding="utf-8")
        self.assertIn("## Assignments", tb_text)
        self.assertIn("Implement API", tb_text)
        self.assertIn("## Next steps\n- Keep this note", tb_text)
        self.assertIn("## Findings\n- Found X", tb_text)

        # Next-turn Manager reminder appends the 1-line notice and clears board_ui_dirty when taken
        snap = st.snapshot()
        msg = C.Message("m-mgr", C.USER, "manager", "Status?", trigger=C.Trigger.USER_CHAT)
        rem_lines, given = reminders.native_lines(snap, msg, random.Random(1))
        self.assertIn("The Assignment Board was updated; check task-board.md for current cards and dependencies.", rem_lines)
        self.assertEqual(given.get("board_ui_dirty"), "1")

        # Explicit notify_manager clears board_ui_dirty and sends one concise path message (zero JSON)
        ncode, nres = b.handle_assignments({"action": "notify_manager", "note": "Please prioritize a1"})
        self.assertEqual(ncode, 200, nres)
        self.assertTrue(nres["notified"])
        self.assertFalse(st.snapshot().board_ui_dirty)
        msgs = list(st.snapshot().messages.values())
        self.assertEqual(len(msgs), 1)
        self.assertEqual(msgs[0].recipient, "manager")
        self.assertIn("task-board.md", msgs[0].body)
        self.assertIn("Please prioritize a1", msgs[0].body)
        self.assertNotIn("{", msgs[0].body)

    def test_rubric_save_draft_notify_manager_and_approve_flow(self):
        td = self._tmp()
        st = _make_store(td)
        self.addCleanup(st.close)
        st.upsert_assignment("a1", title="Build")
        b = rt_board.Board(_StoreRuntime(st), st.run_dir)

        # 1. save_draft writes draft + Markdown without activating or messaging Manager
        sc, sres = b.handle_rubrics({
            "action": "save_draft", "assignment_id": "a1",
            "markdown": "- Correctness\n  - Unit tests pass\n- Performance",
            "reason": "Initial draft",
        })
        self.assertEqual(sc, 200, sres)
        snap = st.snapshot()
        rubric = snap.rubrics["rubric-a1"]
        self.assertEqual(rubric.active_version, 0)
        self.assertIsNotNone(rubric.draft)
        self.assertEqual(len(snap.messages), 0)
        md_path = Path(sres["markdown_path"])
        self.assertTrue(md_path.is_file())
        self.assertIn("- Correctness", md_path.read_text(encoding="utf-8"))

        # 2. notify_manager sends ONE message with ONLY Markdown path + note (zero JSON)
        nc, nres = b.handle_rubrics({
            "action": "notify_manager", "assignment_id": "a1",
            "reason": "Tighten latency criterion",
        })
        self.assertEqual(nc, 200, nres)
        self.assertTrue(nres["notified"])
        msgs = list(st.snapshot().messages.values())
        self.assertEqual(len(msgs), 1)
        self.assertEqual(msgs[0].recipient, "manager")
        self.assertIn(str(md_path), msgs[0].body)
        self.assertIn("Tighten latency criterion", msgs[0].body)
        self.assertIn("propose_rubric", msgs[0].body)
        self.assertNotIn("{", msgs[0].body)

        # 3. Manager propose_rubric clears draft
        st.propose_rubric("a1", "- Correctness\n- Latency < 50ms", "Revised per user note")
        self.assertIsNone(st.snapshot().rubrics["rubric-a1"].draft)

        # 4. save_draft then approve promotes draft into active approved version with single notice
        b.handle_rubrics({
            "action": "save_draft", "assignment_id": "a1",
            "markdown": "- Correctness\n- Latency < 20ms",
            "reason": "Final bar",
        })
        before_count = len(st.snapshot().messages)
        ac, ares = b.handle_rubrics({"action": "approve", "assignment_id": "a1"})
        self.assertEqual(ac, 200, ares)
        snap_after = st.snapshot()
        rubric_after = snap_after.rubrics["rubric-a1"]
        self.assertIsNone(rubric_after.draft)
        self.assertEqual(rubric_after.active_version, ares["version"]["rubric_version"])
        self.assertEqual(rubric_after.pending_version, 0)
        self.assertEqual(len(snap_after.messages), before_count + 1)
        last_msg = list(snap_after.messages.values())[-1]
        self.assertEqual(last_msg.recipient, "manager")
        self.assertNotIn("{", last_msg.body)


class FifoSafetyTests(unittest.TestCase):
    def test_run_scans_ignore_named_pipes(self):
        with tempfile.TemporaryDirectory() as td:
            ws = Path(td)
            run_dir = ws / ".orch" / "runs" / "proj" / "r1"
            run_dir.mkdir(parents=True)
            fifo_path = run_dir / "state.json"
            os.mkfifo(fifo_path)
            self.assertIsNone(rt_hub.find_latest_run_dir(ws))
            b = rt_board.Board(rt_hub.WorkspaceOnlyRuntime(ws), run_dir, runs_root=ws / ".orch" / "runs")
            self.assertEqual(b._run_folders(), {})


if __name__ == "__main__":
    unittest.main()
