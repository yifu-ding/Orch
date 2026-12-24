"""Engine integration tests using scripted CLIs, a fake clock and real store files."""
import json
import os
import tempfile
import threading
import unittest
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

from rt_helpers import C, CLAUDE, T0, agent, snapshot
from orch.runtime.adapters.mock import ALL_CAPS, FakeClock, MockAdapter, MockCLI, Reply
from orch.runtime import routing, supervisor, workers
from orch.runtime.board import Board, Viewer
from orch.runtime.engine import Engine


class Module:
    def __init__(self, name, decide):
        self.name = name
        self.decide = decide


class Crash(BaseException):
    pass


class EngineTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name)
        self.clock = FakeClock(T0)
        self.clis = {}
        self.factories = {}

    def cli(self, name="worker-1", *, caps=ALL_CAPS, backend="claude", adapter=MockAdapter):
        cli = MockCLI(self.clock, name, caps)
        self.clis[name] = cli
        self.factories[backend] = lambda: adapter(self.clock, cli)
        return cli, agent(name, proc=None, choice=replace(CLAUDE, backend=backend))

    def engine(self, agents=None, modules=None, **settings):
        engine = Engine(self.path, self.clock, self.factories, settings, modules)
        snap = None if agents is None else snapshot(workers=0, agents={a.id: a for a in agents})
        if snap is not None:
            snap.agents = {a.id: a for a in agents}
        engine.start(snap)
        self.addCleanup(engine.close)
        return engine

    def chat(self, engine, id, agent="worker-1"):
        return engine.submit(C.Chat(agent, self.clock.now(), id, text=id))

    def test_compact_worker_command(self):
        cli, worker = self.cli()
        engine = self.engine([worker])
        cli.script(Reply("Ready", after=0))
        self.chat(engine, "initial work")
        engine.step()
        adapter = engine.adapters[worker.id]
        session = cli.session_id
        command = C.CompactWorker(worker.id, self.clock.now(), "compact-click")
        with patch.object(adapter, "compact", wraps=adapter.compact) as compact:
            self.assertTrue(engine.submit_dashboard(command)["ok"])
            self.assertTrue(engine.submit_dashboard(command)["ok"])
            self.assertFalse(engine.submit_dashboard(replace(command, id="during-compact"))["ok"])
            compact.assert_called_once()
            pending = engine.state(dashboard=True)["agents"][worker.id]
            self.assertIn("turn", pending["holds"])
            self.assertFalse(pending["compacted_at"])
        engine.step()
        completed = engine.state(dashboard=True)["agents"][worker.id]
        self.assertNotIn("turn", completed["holds"])
        self.assertEqual(completed["compacted_at"], self.clock.now())
        self.assertEqual(engine.state()["agents"][worker.id]["compact_unavailable"], "")
        with patch.object(adapter, "compact", return_value=False):
            self.assertFalse(engine.submit_dashboard(replace(command, id="declined"))["ok"])
        self.assertFalse(engine.state(dashboard=True)["agents"][worker.id]["compacted_at"])
        self.assertEqual(cli.session_id, session)
        self.assertEqual(engine.state()["agents"][worker.id]["compact_unavailable"], "")
        cli.script(Reply("Working", after=5))
        self.chat(engine, "work")
        engine.step()
        with patch.object(adapter, "compact") as compact:
            self.assertFalse(engine.submit_dashboard(replace(command, id="busy-worker"))["ok"])
            compact.assert_not_called()

    def test_private_side_chat_survives_reopen(self):
        cli, worker = self.cli()
        engine = self.engine([worker])
        cli.script(Reply("private answer", after=0))
        command = C.SideChat(worker.id, self.clock.now(), "side-1", text="private question")
        self.assertTrue(engine.submit(command)["ok"])
        side = engine._side_engines[worker.id][0]
        side.step()
        self.assertEqual([m.body for m in side.messages()[0]], ["private question", "private answer"])
        self.assertFalse(engine.messages()[0])
        engine.close()
        engine = self.engine()
        self.assertTrue(engine.submit(command)["ok"])
        self.assertEqual(len(engine._side_engines[worker.id][0].messages()[0]), 2)
        self.assertFalse(engine.messages()[0])

    def test_critic_side_chat_keeps_its_read_only_rule_across_reopen(self):
        cli, critic = self.cli("critic")
        engine = self.engine([critic])
        engine.submit(C.SideChat(critic.id, id="open"))
        self.assertIn("Never change the project's files", cli.starts[-1][0].system_prompt)
        side = engine._side_engines[critic.id][0]
        # Older private runs used the worker role for routing and saved no parent role.
        side.store.configure(run=replace(side.store.snapshot().run, side_role=None))
        engine.close()
        engine = self.engine()
        side = engine._side_engines[critic.id][0]
        cli.script(Reply("First answer.", after=0), Reply("Second answer.", after=0))
        for mid in ("first", "second"):
            engine.submit(C.SideChat(critic.id, id=mid, text=mid))
            side.step()
        self.assertIn("Never change the project's files", cli.sent[-2][1])
        self.assertEqual(cli.sent[-1][1], "second")
        self.assertEqual([m.body for m in side.messages()[0]], ["first", "First answer.", "second", "Second answer."])
        self.assertFalse(engine.messages()[0])

    def test_closing_talk_stops_only_its_fork_and_reopens_from_current_main(self):
        main, worker = self.cli()
        engine = self.engine([worker])
        main.script(Reply("main answer", after=60))
        self.chat(engine, "main task")
        engine.step()
        branch = MockCLI(self.clock, worker.id)
        branch.script(Reply("private answer", after=60))
        self.factories["claude"] = lambda: MockAdapter(self.clock, branch)
        board = Board(engine, self.path)
        opened = C.SideChat(worker.id, id="open-private")
        first = engine.submit(opened)["branch"]
        send = C.SideChat(worker.id, id="send-private", opening=opened.id, text="private question")
        close = C.SideChat(worker.id, id="close-private", opening=opened.id, close=True)
        self.assertTrue(engine.submit(send)["ok"])
        self.assertTrue(board.side_chat(worker.id, opening=opened.id)[1]["messages"])
        self.assertTrue(engine.submit(close)["ok"])
        self.assertFalse(branch.alive)
        self.assertTrue(main.alive)
        self.assertEqual(engine.store.snapshot().agents[worker.id].status, C.AgentStatus.WRITING)
        self.assertTrue(board.side_chat(worker.id, opening=opened.id)[1]["closed"])
        self.assertFalse(engine._side_engines)
        self.assertEqual(engine.submit(opened)["branch"], first)  # delayed duplicate open
        self.assertFalse(engine._side_engines)
        self.clock.advance(60)
        engine.step()
        self.assertEqual([m.body for m in engine.messages()[0]], ["main task", "main answer"])
        engine.close()
        self.factories["claude"] = lambda: MockAdapter(self.clock, main)
        engine = self.engine()
        self.assertFalse(engine._side_engines)
        self.factories["claude"] = lambda: MockAdapter(self.clock, branch)
        fresh = replace(opened, id="open-fresh")
        self.assertNotEqual(engine.submit(fresh)["branch"], first)
        self.assertEqual(branch.starts[-1][0].fork_from, main.session_id)
        self.assertIn("main answer", branch.starts[-1][0].system_prompt)
        self.assertTrue(board.side_chat(worker.id, opening=opened.id)[1]["closed"])
        self.assertEqual(board.side_chat(worker.id, opening=fresh.id)[1]["messages"], [])
        self.assertFalse(engine.submit(replace(send, id="late-send"))["ok"])
        self.assertTrue(engine.submit(replace(close, id="late-close"))["ok"])
        self.assertTrue(branch.alive)

    def test_standalone_board_waits_for_side_chat_close(self):
        cli, worker = self.cli()
        engine = self.engine([worker])
        board = Board(Viewer(self.path), self.path)
        opening = {"type": "SideChat", "agent": worker.id, "id": "open-on-disk"}
        self.assertTrue(board.command(opening)[1]["queued"])
        self.assertEqual(board.side_chat(worker.id, opening=opening["id"])[1]["status"], "Opening…")
        engine.step()
        self.assertTrue(cli.alive)
        stop = threading.Event()
        thread = threading.Thread(target=engine.run, args=(stop,))
        thread.start()
        try:
            close = {**opening, "id": "close-on-disk", "opening": opening["id"], "close": True}
            self.assertTrue(board.command(close)[1]["closed"])
            self.assertFalse(cli.alive)
        finally:
            stop.set()
            thread.join()

    def test_trash_restore_keeps_sessions_and_routes_stable_slot_names(self):
        pair = [agent("worker-1", proc=None), agent("critic", proc=None),
                agent("worker-2", proc=None), agent("critic-worker-2", role="critic", proc=None)]
        engine = self.engine(pair + [agent("manager", proc=None, stopped_by_user=True)], modules=[workers.module()])
        self.assertTrue(engine.submit(C.WorkerDelete("worker-1", id="delete"))["ok"])
        snap = engine.store.snapshot()
        # Live workers are not renumbered on delete; no "Team renumbered" notice is sent.
        self.assertEqual(snap.public_name("worker-2"), "worker-2")
        self.assertEqual(snap.public_name("critic-worker-2"), "critic-2")
        self.assertEqual(routing.resolve(snap, "manager", "worker-2"), ("worker-2", None))
        self.assertEqual(routing.resolve(snap, "manager", "critic-2"), ("critic-worker-2", None))
        self.assertEqual(routing.resolve(snap, "manager", "worker-1"), (None, None))
        self.assertFalse(any("Team renumbered" in m.body for m in engine.messages()[0]))
        # Adding a new worker gets a fresh internal ID ("worker-3") but reuses the free public slot "worker-1".
        added = engine.submit(C.WorkerAdd(id="add"))
        self.assertTrue(added["ok"])
        new_id = added["data"]["agent"]
        self.assertEqual(new_id, "worker-3")
        snap = engine.store.snapshot()
        self.assertEqual(snap.public_name(new_id), "worker-1")
        self.assertEqual(snap.public_name(f"critic-{new_id}"), "critic-1")
        self.assertEqual(routing.resolve(snap, "manager", "worker-1"), (new_id, None))
        self.assertEqual(routing.resolve(snap, "manager", "critic-1"), (f"critic-{new_id}", None))
        self.assertEqual(routing.resolve(snap, "manager", new_id), (None, None))
        # Restoring worker-1 while slot "worker-1" is taken gives it the next free slot ("worker-3") without shifting others.
        self.assertTrue(engine.submit(C.WorkerRestore("worker-1", id="restore"))["ok"])
        snap = engine.store.snapshot()
        self.assertEqual(snap.public_name(new_id), "worker-1")
        self.assertEqual(snap.public_name("worker-2"), "worker-2")
        self.assertEqual(snap.public_name("worker-1"), "worker-3")
        self.assertEqual(snap.public_name("critic"), "critic-3")
        self.assertEqual(routing.resolve(snap, "manager", "worker-3"), ("worker-1", None))
        self.assertEqual(routing.resolve(snap, "manager", "critic-3"), ("critic", None))
        self.assertEqual(snap.agents["worker-1"].session.session_id, pair[0].session.session_id)
        self.assertTrue(snap.agents["critic"].is_open)
        # Deleting and restoring while the slot is still free keeps the original slot name.
        self.assertTrue(engine.submit(C.WorkerDelete("worker-2", id="del2"))["ok"])
        self.assertTrue(engine.submit(C.WorkerRestore("worker-2", id="res2"))["ok"])
        snap = engine.store.snapshot()
        self.assertEqual(snap.public_name("worker-2"), "worker-2")
        self.assertEqual(snap.public_name("critic-worker-2"), "critic-2")

    def test_legacy_state_migrates_raw_ids_to_slots_once_and_stays_stable(self):
        # Simulate a pre-migration state.json with legacy "worker" + sparse "worker-1", "worker-7", "worker-8"
        # (and deleted "worker-3").
        team = [
            agent("worker", role="worker", display="worker", proc=None),
            agent("critic", role="critic", display="the critic", proc=None),
            agent("worker-1", role="worker", display="worker-1", proc=None),
            agent("worker-3", role="worker", display="worker-3", lifecycle=C.Lifecycle.DELETED, proc=None),
            agent("worker-7", role="worker", display="worker-7", proc=None),
            agent("worker-8", role="worker", display="worker-8", proc=None),
            agent("critic-worker-8", role="critic", display="critic-worker-8", proc=None),
        ]
        engine = self.engine(team, modules=[workers.module()])
        # Force legacy state.json without slots_assigned and with raw display names.
        state_path = self.path / "state.json"
        raw = json.loads(state_path.read_text(encoding="utf-8"))
        raw["runtime"]["slots_assigned"] = False
        raw["runtime"]["snap"]["agents"]["worker"]["display"] = "worker"
        raw["runtime"]["snap"]["agents"]["worker-7"]["display"] = "worker-7"
        raw["runtime"]["snap"]["agents"]["worker-8"]["display"] = "worker-8"
        raw["runtime"]["snap"]["agents"]["critic-worker-8"]["display"] = "critic-worker-8"
        state_path.write_text(json.dumps(raw), encoding="utf-8")
        from orch.runtime.store import Store
        engine.store.close()
        reloaded = Store(self.path, engine.clock)
        try:
            snap = reloaded.snapshot()
            self.assertTrue(reloaded.state.slots_assigned)
            self.assertEqual(snap.public_name("worker"), "worker-1")
            self.assertEqual(snap.public_name("critic"), "critic-1")
            self.assertEqual(snap.public_name("worker-1"), "worker-2")
            self.assertEqual(snap.public_name("worker-7"), "worker-3")
            self.assertEqual(snap.public_name("worker-8"), "worker-4")
            self.assertEqual(snap.public_name("critic-worker-8"), "critic-4")
            # Persist and delete worker-1 (slot worker-2): reloading must NOT renumber worker-7/worker-8.
            reloaded.configure(night=False)
            reloaded.close()
            raw2 = json.loads(state_path.read_text(encoding="utf-8"))
            self.assertTrue(raw2["runtime"]["slots_assigned"])
            raw2["runtime"]["snap"]["agents"]["worker-1"]["lifecycle"] = "deleted"
            state_path.write_text(json.dumps(raw2), encoding="utf-8")
            reloaded2 = Store(self.path, engine.clock)
            try:
                snap2 = reloaded2.snapshot()
                self.assertEqual(snap2.public_name("worker"), "worker-1")
                self.assertEqual(snap2.public_name("worker-7"), "worker-3")
                self.assertEqual(snap2.public_name("worker-8"), "worker-4")
            finally:
                reloaded2.close()
        finally:
            reloaded.close()

    def test_dashboard_worker_only_and_critic_trash(self):
        team = [agent("worker-1", proc=None), agent("critic", proc=None),
                agent("worker-2", proc=None), agent("reviewer", role="critic", proc=None)]
        engine = self.engine(team, modules=[workers.module()])
        workspace = self.path / "project"
        folder = workspace / ".orch" / "agents" / "worker-1"
        folder.mkdir(parents=True)
        (folder / "agent.yaml").write_text("role: worker\nmodel: haiku\n")
        engine.store.configure(run=replace(engine.store.snapshot().run, workspace=str(workspace)))
        board = Board(engine, self.path)
        status, reply = board.command({"type": "WorkerAdd", "id": "solo", "worker_only": True})
        self.assertEqual((status, reply["ok"]), (200, True))
        solo = reply["data"]["agent"]
        self.assertTrue(engine.submit(C.WorkerDelete("critic", id="detach"))["ok"])
        engine.step()
        snap = engine.store.snapshot()
        snap = C.from_dict(C.Snapshot, json.loads(json.dumps(C.to_dict(snap))))
        self.assertTrue(snap.agents[solo].worker_only)
        self.assertTrue(snap.agents["worker-1"].is_open)
        self.assertTrue(snap.agents["critic"].detached)
        self.assertIsNone(snap.critic_of("worker-1"))
        self.assertIsNone(snap.critic_of(solo))
        self.assertEqual(snap.critic_of("worker-2").id, "reviewer")
        self.assertEqual(len(snap.agents), 5)
        self.assertTrue(engine.submit(C.WorkerDelete("worker-1", id="delete"))["ok"])
        self.assertTrue(engine.submit(C.WorkerRestore("worker-1", id="restore"))["ok"])
        self.assertIsNone(engine.store.snapshot().critic_of("worker-1"))
        self.assertTrue(engine.submit(C.WorkerRestore("critic", id="restore-c"))["ok"])
        self.assertTrue(engine.store.snapshot().critic_of("worker-1").is_open)

    def test_dashboard_add_critic_for_a_worker_without_one(self):
        team = [agent("worker-1", proc=None), agent("critic", proc=None), agent("worker-2", proc=None),
                agent("reviewer", role="critic", proc=None)]
        engine = self.engine(team, modules=[workers.module()])
        board = Board(engine, self.path)
        self.assertTrue(engine.submit(C.WorkerDelete("critic", id="detach"))["ok"])
        engine.step()
        self.assertIsNone(engine.store.snapshot().critic_of("worker-1"))
        status, reply = board.command({"type": "CriticAdd", "agent": "worker-1", "id": "add-critic"})  # from Trash
        self.assertEqual((status, reply["ok"], reply["data"]["agent"]), (200, True, "critic"))
        engine.step()
        snap = engine.store.snapshot()
        self.assertEqual((snap.critic_of("worker-1").id, snap.agents["critic"].detached), ("critic", False))
        self.assertTrue(snap.critic_of("worker-1").is_open)
        status, reply = board.command({"type": "CriticAdd", "agent": "worker-2", "id": "has-one"})
        self.assertEqual((status, reply["ok"]), (200, False))  # reviewer is still with worker-2
        self.assertEqual(reply["text"]["values"]["why"], C.Refusal.ALREADY)
        status, reply = board.command({"type": "CriticAdd", "agent": "nope", "id": "no-worker"})
        self.assertEqual((status, reply["ok"]), (200, False))
        # A worker-only worker can also get a paired critic via CriticAdd.
        status, solo_reply = board.command({"type": "WorkerAdd", "id": "solo", "worker_only": True})
        self.assertEqual((status, solo_reply["ok"]), (200, True))
        solo = solo_reply["data"]["agent"]
        self.assertTrue(engine.store.snapshot().agents[solo].worker_only)
        status, reply = board.command({"type": "CriticAdd", "agent": solo, "id": "add-solo-critic"})
        self.assertEqual((status, reply["ok"], reply["data"]["agent"]), (200, True, f"critic-{solo}"))
        snap = engine.store.snapshot()
        self.assertFalse(snap.agents[solo].worker_only)
        self.assertEqual(snap.critic_of(solo).id, f"critic-{solo}")

    def test_add_fixer_from_dashboard_writes_reloadable_role(self):
        import yaml
        _, worker = self.cli()
        engine = self.engine([worker])
        workspace = self.path / "project"
        folder = workspace / ".orch" / "agents" / worker.id
        folder.mkdir(parents=True)
        (folder / "agent.yaml").write_text("role: worker\nmodel: haiku\n")
        engine.store.configure(run=replace(engine.store.snapshot().run, workspace=str(workspace)))
        board = Board(engine, self.path)
        status, reply = board.command({"type": "WorkerAdd", "role": "fixer", "id": "add-fixer"})
        self.assertEqual((status, reply["ok"]), (200, True))
        fixer = engine.store.snapshot().agents[reply["data"]["agent"]]
        self.assertEqual(fixer.role, C.Role.FIXER)
        self.assertIsNone(engine.store.snapshot().critic_of(fixer.id))
        config = yaml.safe_load((folder.parent / fixer.id / "agent.yaml").read_text())
        self.assertEqual((config["role"], config["fresh_session"]), ("fixer", "never"))

    def test_side_chat_while_main_is_busy(self):
        main_cli, worker = self.cli()
        engine = self.engine([worker])
        main_cli.script(Reply("main answer", after=60))
        self.chat(engine, "main task")
        engine.step()
        branch_cli = MockCLI(self.clock, worker.id)
        branch_cli.script(Reply("private answer", after=0))
        self.factories["claude"] = lambda: MockAdapter(self.clock, branch_cli)
        self.assertTrue(engine.submit(C.SideChat(worker.id, id="private", text="a question"))["ok"])
        side = engine._side_engines[worker.id][0]
        side.step()
        self.assertEqual(branch_cli.starts[0][0].fork_from, main_cli.session_id)
        self.assertIn("main task", branch_cli.starts[0][0].system_prompt)
        self.assertEqual(engine.store.snapshot().agents[worker.id].status, C.AgentStatus.WRITING)
        self.assertEqual([m.body for m in engine.messages()[0]], ["main task"])
        status, data = Board(engine, self.path).side_chat(worker.id)
        self.assertEqual(status, 200)
        self.assertEqual([m["body"] for m in data["messages"]], ["a question", "private answer"])

    def test_side_chat_delivers_reply_after_background_job(self):
        from orch.runtime import routing
        worker = C.Agent("manager", C.Role.WORKER)
        turn = C.Turn(
            id="r001-t01-manager",
            agent="manager",
            status=C.TurnStatus.OK,
            triggers=(C.Trigger.USER_CHAT, C.Trigger.JOB),
            reply=C.Reply(text="answer after job", untagged="answer after job"),
            ending=C.Ending.FINAL,
        )
        snap = C.Snapshot(
            run=C.RunInfo(id="run-side-manager", side_chat=True, side_role=C.Role.MANAGER),
            agents={"manager": worker},
            turns={"manager": turn},
        )
        actions = routing.decide(snap, C.TurnEnded("manager", self.clock.now(), "ev-1", C.TurnStatus.OK, "answer after job"))
        to_user = [a for a in actions if isinstance(a, C.ToUser)]
        self.assertEqual([a.message.body for a in to_user], ["answer after job"])

    def test_fixer_timer_survives_restart_and_quiet_result_stays_private(self):
        cli, fixer = self.cli("fixer-1")
        engine = self.engine([fixer])
        self.assertTrue(engine.submit(C.SetFixerTimer(fixer.id, id="timer", minutes=2))["ok"])
        engine.close()
        engine = self.engine()
        cli.script(Reply("<silent/>", after=0))
        self.clock.advance(119)
        engine.step()
        self.assertFalse(cli.sent)
        self.clock.advance(engine.tick_s)
        engine.step()
        engine.step()
        self.assertEqual(len(cli.sent), 1)
        self.assertIn("critical runtime", cli.sent[0][1])
        self.assertFalse([m for m in engine.messages()[0] if m.recipient == C.USER])
        self.assertTrue(engine.submit(C.SetFixerTimer(fixer.id, id="off", minutes=0))["ok"])
        self.clock.advance(120)
        engine.step()
        self.assertEqual(len(cli.sent), 1)

    def test_monitor_summary_preserves_original_and_ignores_late_answers(self):
        cli, monitor = self.cli("monitor")
        worker = agent("worker-1", proc=None, stopped_by_user=True)
        manager = agent("manager", proc=None, stopped_by_user=True)
        engine = self.engine([worker, manager, monitor], modules=[supervisor.module()])
        def assign(mid, text):
            engine.store.act(mid, [C.Send(C.Message(mid, manager.id, worker.id, text))])
        assign("old", "First task")
        cli.script(Reply("Old summary", after=30), Reply("Review parser edge cases", after=0))
        self.clock.advance(6)
        engine.step()
        assign("new", "Review parser edge cases and finish the checks. " * 8)
        self.clock.advance(30)
        engine.step()
        self.assertNotEqual(engine.store.snapshot().agents[worker.id].assignment.line, "Old summary")
        self.clock.advance(6)
        engine.step()
        engine.step()
        self.assertEqual(engine.store.snapshot().agents[worker.id].assignment.line, "Review parser edge cases")
        self.assertIn("Review parser edge cases", (self.path / "status.md").read_text())
        self.assertGreater(len(engine.message("new").body), 160)

    def test_idle_compaction_once_after_29_minutes(self):
        cli, worker = self.cli()
        engine = self.engine([worker])
        cli.script(Reply("Done", after=0))
        self.chat(engine, "job")
        engine.step()
        with patch.object(engine.adapters[worker.id], "compact", wraps=engine.adapters[worker.id].compact) as compact:
            self.clock.advance(1739)
            engine._compact_idle(self.clock.now())
            compact.assert_not_called()
            self.clock.advance(1)
            engine._compact_idle(self.clock.now())
            engine.step()
            self.clock.advance(1800)
            engine._compact_idle(self.clock.now())
            compact.assert_called_once()

    def test_MOD_1_a_started_orch_lists_the_models_of_its_settings(self):
        engine = self.engine([agent("worker-1")], list_models=False,
                             models={"gpt": {"backend": "codex", "backend_options": {"model": "gpt-5.5", "effort": "high"}}})
        self.assertEqual([(m.id, m.backend, m.model) for m in engine.store.snapshot().catalog], [("gpt", "codex", "gpt-5.5")])

    def test_MSG_1_writing_capabilities(self):
        for while_writing in (True, False):
            with self.subTest(while_writing=while_writing), tempfile.TemporaryDirectory() as directory:
                self.path = Path(directory)
                cli, worker = self.cli(caps=replace(ALL_CAPS, sends_while_writing=while_writing))
                cli.script(Reply("Working", after=3))
                engine = self.engine([worker])
                self.assertTrue(self.chat(engine, "first")["ok"])
                engine.step()
                self.assertEqual(engine.store.snapshot().agents[worker.id].status, C.AgentStatus.WRITING)
                self.assertTrue(self.chat(engine, "second")["ok"])
                self.assertEqual(len(cli.sent), 2 if while_writing else 1)
                self.clock.advance(3)
                self.assertTrue(engine.step())
                self.assertEqual(len(cli.sent), 2)
                engine.close()

    def test_qwen_buffers_one_followup_and_matches_each_anonymous_turn_after_reconnect(self):
        from orch.runtime.adapters.claude import QwenAdapter

        class NoEcho(MockAdapter):
            def events(self):
                for ev in super().events():
                    yield replace(ev, message_ids=()) if isinstance(ev, C.TurnStarted) else ev

        cli, worker = self.cli(backend="qwen", caps=QwenAdapter.caps, adapter=NoEcho)
        cli.script(Reply("one", start_after=2, after=4, takes=False),
                   Reply("two", after=2, takes=False), Reply("three"))
        engine = self.engine([worker])
        self.chat(engine, "first")
        self.chat(engine, "second")
        self.assertEqual(len(cli.sent), 1)
        self.assertTrue(engine.dashboard_state()["agents"][worker.id]["buffered_at"])

        self.clock.advance(2)
        engine.step()
        self.chat(engine, "third")
        self.assertEqual(len(cli.sent), 2)
        first, second = [mid for mid, _ in cli.sent]
        self.assertEqual(engine.message(second).status, C.MessageStatus.DELIVERED)
        self.assertFalse(engine.message(second).taken_at)
        self.assertEqual(engine.store.snapshot().turns[worker.id].started_by, [first])
        engine.close()
        engine = self.engine()
        for _ in range(4):
            self.clock.advance(4)
            engine.step()
        self.assertEqual(len(cli.sent), 3)
        replies = [engine.message(mid).reply_turn for mid, _ in cli.sent]
        self.assertTrue(all(replies))
        self.assertEqual(len(set(replies)), 3)
        self.assertFalse(engine.dashboard_state()["agents"][worker.id]["buffered_at"])

    def test_board_confirms_saved_chat_before_delivery_and_retries_only_once(self):
        cli, worker = self.cli()
        engine = self.engine([worker])
        stop, holding, release = threading.Event(), threading.Event(), threading.Event()
        ready = threading.Event()
        command = C.Chat(worker.id, self.clock.now(), "single-click", text="hello")
        transmit = engine._transmit

        def slow_send(mid):
            holding.set()
            release.wait(4)
            return transmit(mid)

        step = engine.step
        def signalled_step():
            ready.set()
            return step()

        with patch.object(engine, "_transmit", slow_send), patch.object(engine, "step", signalled_step):
            loop = threading.Thread(target=engine.run, args=(stop,))
            loop.start()
            try:
                self.assertTrue(ready.wait(2))
                reply = engine.submit_dashboard(command)
                self.assertTrue(holding.wait(2))
                msg = reply["confirmed"]["message"]
                self.assertEqual((msg["body"], msg["status"]), ("hello", "waiting"))
                self.assertNotIn("rendered", msg)
                self.assertFalse(cli.sent)
                release.set()
                retry = engine.submit_dashboard(command)
                self.assertEqual(msg["id"], retry["confirmed"]["message"]["id"])
                self.assertEqual(len(cli.sent), 1)
            finally:
                release.set()
                stop.set()
                loop.join(5)

    def test_activity_is_readable_while_a_turn_is_running(self):
        cli, worker = self.cli()
        cli.script(Reply("", after=5))
        engine = self.engine([worker])
        board = Board(engine, self.path)
        self.assertTrue(self.chat(engine, "write")["ok"])
        call = 'Read draft\n{"filePath":"draft.md"}'
        cli.emit(C.ToolStart, 1, tool_id="read-1", label="Read draft", call=call)
        cli.emit(C.Text, 1, text="Draft")
        cli.emit(C.Text, 2, text="ing the plan")
        cli.emit(C.Text, 2, text="")
        self.clock.advance(1)
        engine.step()
        first = board.live(worker.id, 0)
        self.assertEqual([(x["k"], x["s"]) for x in first["items"]], [("tool", "Read draft"), ("text", "Draft")])
        self.assertEqual((first["items"][0]["tool_id"], first["items"][0]["call"]), ("read-1", call))
        self.clock.advance(1)
        engine.step()
        rows = first["items"] + board.live(worker.id, first["next"])["items"]
        turn = engine.store.snapshot().turns[worker.id]
        self.assertEqual(turn.status, C.TurnStatus.RUNNING)
        self.assertEqual({x["turn"] for x in rows}, {turn.id})
        self.assertEqual("".join(x["s"] for x in rows if x["k"] == "text"), "Drafting the plan")

    def test_MSG_2_hold_wins_over_send_then_later_release_sends_once(self):
        cli, worker = self.cli()
        send = C.Send(C.Message("m", recipient=worker.id, body="held"))

        def decide(snap, ev, prior):
            if isinstance(ev, C.Tick):
                if "m" not in snap.messages:
                    return [send, C.Hold("m", C.HoldReason.DRAFT)]
                return [C.Release("m", C.HoldReason.DRAFT)]
            return []

        engine = self.engine([worker], [Module("discussion", decide)], tick_s=1)
        self.clock.advance(1)
        engine.step()
        self.assertEqual(cli.sent, [])
        self.assertEqual(engine.message("m").holds, [C.HoldReason.DRAFT])
        self.clock.advance(1)
        engine.step()
        self.assertEqual([m for m, _ in cli.sent], ["m"])
        self.clock.advance(1)
        engine.step()
        self.assertEqual(len(cli.sent), 1)

    def test_MSG_6_REC_8_in_doubt_true_false_and_unknown(self):
        for answer in (True, False, None):
            with self.subTest(arrived=answer), tempfile.TemporaryDirectory() as directory:
                self.path = Path(directory)
                probes = []

                class Adapter(MockAdapter):
                    def arrived(self, message_id):
                        probes.append(message_id)
                        return answer

                cli, worker = self.cli(adapter=Adapter)
                cli.script(Reply(receipt=False, starts=False), Reply(starts=False))
                engine = self.engine([worker])
                id = C.new_id("routing", C.Chat(worker.id, self.clock.now(), "crash", text="crash"))
                with patch.object(engine.store, "intent_done", side_effect=Crash):
                    # Crash on the transmission completion, after begin_send left its durable marker.
                    real_apply = engine.store.apply

                    def no_command_reply(ev, actions):
                        return real_apply(ev, [a for a in actions if not isinstance(a, C.CommandReply)])

                    with patch.object(engine.store, "apply", side_effect=no_command_reply):
                        with self.assertRaises(Crash):
                            self.chat(engine, "crash")
                self.assertEqual(engine.message(id).attempts, 1)
                if answer is True:
                    cli.received.append(id)
                engine.close()
                recovered = self.engine()
                self.assertEqual(probes, [id])
                self.assertEqual(recovered.message(id).attempts, 2 if answer is False else 1)
                self.assertEqual([m for m, _ in cli.sent], [id] * (2 if answer is False else 1))
                recovered.step()
                self.assertLessEqual(cli.received.count(id), 1)
                recovered.close()

    def test_crash_before_or_after_apply_replays_identical_ids(self):
        for before in (True, False):
            with self.subTest(before_apply=before), tempfile.TemporaryDirectory() as directory:
                self.path = Path(directory)
                cli, worker = self.cli()
                ids = []

                def decide(snap, ev, prior):
                    if not isinstance(ev, C.Chat):
                        return []
                    id = C.new_id("routing", ev)
                    ids.append(id)
                    return [C.Send(C.Message(id, recipient=worker.id, body=ev.text)), C.CommandReply(ev.id)]

                modules = [Module("routing", decide)]
                engine = self.engine([worker], modules)
                with patch.object(engine.store if before else engine, "apply" if before else "_perform",
                                  side_effect=Crash):
                    with self.assertRaises(Crash):
                        self.chat(engine, "save")
                self.assertEqual(cli.sent, [])
                engine.close()
                recovered = self.engine(modules=modules)
                self.assertEqual(ids, [ids[0]] * (2 if before else 1))
                self.assertEqual([id for id, _ in cli.sent], [ids[0]])
                self.assertTrue(self.chat(recovered, "save")["ok"])
                self.assertEqual(len(cli.sent), 1)
                recovered.close()

    def test_REC_9_close_detaches_and_reconnects_without_resending(self):
        cli, worker = self.cli()
        seen = []

        def decide(snap, ev, prior):
            seen.append(ev)
            if isinstance(ev, C.Chat):
                msg = C.Message(C.new_id("routing", ev), recipient=worker.id, body=ev.text)
                return [C.Send(msg), C.CommandReply(ev.id)]
            return []

        modules = [Module("routing", decide)]
        engine = self.engine([worker], modules)
        self.chat(engine, "work")
        engine.step()
        engine.close()
        self.assertTrue(cli.alive)
        self.assertIsNone(cli.owner)
        self.clock.advance(2)
        reopened = self.engine(modules=modules)
        self.assertTrue(cli.alive)
        self.assertEqual(len(cli.starts), 1)
        self.assertEqual(len(cli.sent), 1)
        self.assertEqual(sum(isinstance(ev, C.Reconnected) for ev in seen), 1)
        self.assertIsInstance(seen[-1], C.OrchStarted)
        reopened.stop_agents()
        self.assertFalse(cli.alive)

    def test_startup_actions_can_hold_an_unfinished_transmission(self):
        cli, worker = self.cli()
        msg = C.Message("startup", recipient=worker.id, body="Wait")

        def decide(snap, ev, prior):
            if isinstance(ev, C.Chat):
                return [C.Send(msg)]
            if isinstance(ev, C.OrchStarted) and msg.id in snap.messages:
                return [C.HoldAgent(worker.id, C.HoldReason.STOPPED)]
            return []

        modules = [Module("recovery", decide)]
        engine = self.engine([worker], modules)
        with patch.object(engine, "_perform", side_effect=Crash):
            with self.assertRaises(Crash):
                self.chat(engine, "startup")
        engine.close()
        reopened = self.engine(modules=modules)
        self.assertEqual(cli.sent, [])
        self.assertEqual(reopened.store.snapshot().agents[worker.id].holds, [C.HoldReason.STOPPED])

    def test_MSG_6_no_receipts_are_confirmed_by_the_engine(self):
        cli, worker = self.cli(caps=replace(ALL_CAPS, receipts=False, sends_while_writing=False))
        engine = self.engine([worker])
        cli.script(Reply(starts=False))
        self.chat(engine, "no-receipt")
        msg = engine.message(cli.sent[0][0])
        self.assertEqual(msg.status, C.MessageStatus.DELIVERED)
        self.assertEqual(msg.attempts, 1)

    def test_MSG_5_resend_uses_saved_text_and_keeps_the_check_time(self):
        cli, worker = self.cli()
        engine = self.engine([worker])
        cli.script(Reply(starts=False, receipt=False), Reply(starts=False, receipt=False))
        self.chat(engine, "retry")
        self.clock.advance(301)
        engine.step()
        self.assertEqual(len(cli.sent), 2)
        self.assertEqual(cli.sent[0], cli.sent[1])
        msg = engine.message(cli.sent[0][0])
        self.assertEqual(msg.attempts, 2)
        self.assertGreater(msg.checked_at, 0)

    def test_JOB_4_self_waking_and_codex_qwen_fallback(self):
        for backend, wakes, steer in (("claude", True, True), ("codex", False, True), ("qwen", False, False)):
            with self.subTest(backend=backend), tempfile.TemporaryDirectory() as directory:
                self.path = Path(directory)
                worker, entry = self.cli(caps=replace(ALL_CAPS, wakes_itself=wakes, sends_while_writing=steer),
                                         backend=backend)
                lead, other = self.cli("manager", backend="mock")  # a worker reports to the manager (docs/pairs.md)
                worker.script(Reply("Training in the background.", jobs=["train"]), "Training finished.")
                engine = self.engine([entry, other], tick_s=1)
                self.chat(engine, "Train.")
                engine.step()
                self.clock.advance(2)
                engine.step()
                worker.job_end("train", wake="Training finished." if wakes else None)
                self.clock.advance(1)
                engine.step()
                self.assertEqual(len(worker.sent), 1 if wakes else 2)
                if not wakes:
                    self.assertEqual(engine.message(worker.sent[-1][0]).key, C.TextKey.JOB_WAKEUP)
                engine.step()
                self.clock.advance(2)
                engine.step()
                self.assertTrue(engine.store.snapshot().jobs["worker-1/train"].woke)
                self.assertEqual(engine.store.snapshot().turns[entry.id].text, "Training finished.")
                self.assertTrue(lead.sent)
                engine.close()

    def test_SendFailed_is_saved_and_recovery_retries(self):
        cli, worker = self.cli()
        engine = self.engine([worker])
        # Open a CLI before refusing its next input.
        self.chat(engine, "hello")
        engine.step()
        self.clock.advance(2)
        engine.step()
        cli.refuse_sends()
        self.chat(engine, "refused")
        id = C.new_id("routing", C.Chat(worker.id, self.clock.now(), "refused"))
        msg = engine.message(id)
        self.assertEqual((msg.sent_at, msg.error), (0, "refused"))
        self.assertIsNotNone(engine.store.snapshot().agents[worker.id].retry)
        self.clock.advance(61)
        engine.step()
        self.assertEqual(engine.message(id).attempts, 2)
        self.assertIn(id, [mid for mid, _ in cli.sent])

    def test_commands_files_oldest_first_and_submit_returns_reply_once(self):
        cli, worker = self.cli()
        commands = self.path / "commands"
        commands.mkdir()
        # named <time ms>-<id>.json as orch.cli.write_command does; the name decides, not the file time
        newer = commands / "0000000020000-a.json"
        older = commands / "0000000010000-z.json"
        for path, id, stamp in ((newer, "newer", 10), (older, "older", 20)):
            path.write_text(json.dumps(C.to_dict(C.Chat(worker.id, self.clock.now(), id, text=id))))
            os.utime(path, (stamp, stamp))
        engine = self.engine([worker])
        self.assertTrue(engine.step())
        self.assertFalse(newer.exists())
        self.assertFalse(older.exists())
        self.assertEqual([engine.message(id).body for id, _ in cli.sent], ["older", "newer"])
        replied = self.chat(engine, "newer")
        self.assertTrue(replied["ok"])
        self.assertEqual(self.chat(engine, "newer"), replied)
        self.assertEqual(len(cli.sent), 2)

    def test_order_and_prior_use_one_snapshot(self):
        cli, worker = self.cli()
        seen = []
        modules = []
        for name in reversed(C.MODULE_ORDER):
            def decide(snap, ev, prior, name=name):
                if isinstance(ev, C.Chat):
                    seen.append((name, snap, prior))
                    return [C.ToUser(C.Message(C.new_id(name, ev), recipient=C.USER, needs_answer=False))]
                return []

            modules.append(Module(name, decide))
        engine = self.engine([worker], modules)
        self.chat(engine, "order")
        self.assertEqual(tuple(name for name, _, _ in seen), C.MODULE_ORDER)
        for i, (_, snap, prior) in enumerate(seen):
            self.assertIs(snap, seen[0][1])
            self.assertEqual(snap.messages, {})
            self.assertIsInstance(prior, tuple)
            self.assertEqual(len(prior), i)
            self.assertEqual(prior[:max(0, i - 1)], seen[max(0, i - 1)][2])

    def test_smoke_runs_in_background_and_result_is_decided_once(self):
        cli, worker = self.cli()
        entered, finished = threading.Event(), threading.Event()
        seen = []

        def smoke(adapter, spec, clock, wait):
            entered.set()
            finished.wait(2)
            return C.SmokeResult(spec.agent, clock.now(), choice=spec.choice, ok=True)

        def decide(snap, ev, prior):
            if isinstance(ev, C.OrchStarted):
                return [C.SmokeTest(worker.id, worker.choice)]
            if isinstance(ev, C.SmokeResult):
                seen.append(ev)
            return []

        with patch("orch.runtime.engine.models.smoke_test", smoke):
            engine = self.engine([worker], [Module("recovery", decide)])
            self.assertTrue(entered.wait(1))
            self.assertFalse(seen)
            self.assertFalse(engine.step())
            finished.set()
            thread = next(t for t in threading.enumerate() if t.name == "orch-smoke-worker-1")
            thread.join(2)
            engine.step()
            engine.step()
            self.assertEqual(len(seen), 1)
            self.assertTrue(seen[0].ok)


if __name__ == "__main__":
    unittest.main()
