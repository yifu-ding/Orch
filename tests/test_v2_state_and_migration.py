"""Core v2 state tests. Only temporary directories are ever opened for writing."""
import hashlib
import json
import re
import shutil
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path

from orch import boards as B
from orch.runtime import contracts as C, discussion, gates, milestones, migrate
from orch.runtime.adapters.mock import FakeClock
from orch.runtime.store import Store, StoreError


class Migration(unittest.TestCase):
    def check_subset(self, old, new, path=""):
        if isinstance(old, dict):
            self.assertFalse(old.keys() - new.keys(), path)
            for key, value in old.items():
                self.check_subset(value, new[key], f"{path}/{key}")
        elif isinstance(old, list):
            self.assertEqual(len(old), len(new), path)
            for i, value in enumerate(old):
                self.check_subset(value, new[i], f"{path}/{i}")
        else:
            self.assertEqual(old, new, path)

    def check_run(self, source, count, mode):
        source = Path("/chatgpt_nas/jingzihao") / source
        if not (source / "state.json").is_file():
            self.skipTest("Paused NAS fixture unavailable")
        with tempfile.TemporaryDirectory() as tmp:
            run = Path(tmp) / ".orch/runs/project/run"
            run.mkdir(parents=True)
            files = [source / "state.json"] + [p for p in source.glob("checklist-*.md")
                                              if re.fullmatch(r"checklist-\d+\.md", p.name)]
            before = {p: hashlib.sha256(p.read_bytes()).digest() for p in files}
            for path in files:
                shutil.copyfile(path, run / path.name)
            original = json.loads((run / "state.json").read_bytes())
            if original["runtime_version"] != 1:
                self.skipTest("NAS fixture already upgraded")
            self.assertTrue(original["runtime"]["snap"]["paused"])
            clock = FakeClock()
            reader = Store(run, clock, readonly=True)
            self.assertTrue(reader.state.v2_migrated)
            self.assertEqual(set(run.iterdir()), {run / p.name for p in files})
            self.assertEqual(json.loads((run / "state.json").read_bytes()), original)
            store = Store(run, clock)
            try:
                snap = store.snapshot()
                self.assertEqual(snap.milestone_mode, mode)
                self.assertTrue(snap.paused)
                self.assertEqual(len(snap.work_board.items), count)
                for item in snap.work_board.items.values():
                    rubric = snap.rubrics[item.rubric_id]
                    self.assertEqual((rubric.active_version, rubric.pending_version), (1, 0))
                    self.assertTrue(rubric.versions[0].approved_by)
                    self.assertIn(f"[{item.id}]", (run / "task-board.md").read_text())
                self.assertTrue(all(a.tier == C.WorkerTier.DEEP for a in snap.workers))
                self.assertEqual(sum(len(r.nodes) for r in snap.rubrics.values()) +
                                 sum(map(len, snap.work_board.checklist_context.values())),
                                 sum(len(B.CHECKBOX.findall(p.read_text())) for p in run.glob("checklist-*.md")))
                self.assertTrue((run / "milestones.md").is_file())
                self.assertFalse(snap.milestones_error)
                reminder = migrate.migration_reminder(snap.manager)
                for name in ("send_message", "ask", "propose_rubric", "upsert_assignment"):
                    self.assertIn(name, reminder.text)
            finally:
                store.close()
            migrated = json.loads((run / "state.json").read_bytes())
            self.assertEqual(migrated["runtime_version"], 2)
            self.assertEqual(json.loads((run / "state.prev.json").read_bytes()), original)
            # Status, clock and the derived golden cache change when a writer opens and closes.
            for key in ("status", "updated_at", "runtime_version"):
                original.pop(key)
            for key in ("orch_started", "golden"):
                original["runtime"]["snap"].pop(key)
            self.check_subset(original, migrated)
            (run / "checklist-1.md").write_text("## Task 99: must not be imported again")
            restored = Store(run, clock, readonly=True).snapshot()
            self.assertEqual(restored.work_board, snap.work_board)
            self.assertEqual(restored.rubrics, snap.rubrics)
            self.assertEqual(before, {p: hashlib.sha256(p.read_bytes()).digest() for p in files})

    def test_nature(self):
        self.check_run("nature/.orch/runs/nature/20261215-090559", 15, C.MilestoneMode.MULTIPLE)

    def test_x_case_factory(self):
        self.check_run("lctx_agent/x_case_factory/.orch/runs/x_case_factory/20261222-094333",
                       34, C.MilestoneMode.SINGLE)

    def test_future_version_does_not_fall_back_or_write(self):
        with tempfile.TemporaryDirectory() as tmp:
            record = Path(tmp) / "state.json"
            record.write_text('{"runtime_version": 3, "runtime": {"snap": {}}}')
            with self.assertRaisesRegex(StoreError, "runtime_version"):
                Store(tmp, FakeClock(), readonly=True)


class Flow(unittest.TestCase):
    def test_branch_local_sequential_and_parallel(self):
        edges = dict(a=[], b=[], c=["a"], d=["b"], e=["c"], f=["d"])
        ids, result = B.move_stage(list(edges), edges, "e", "c", "before")
        self.assertEqual(result, dict(edges, e=["a"], c=["e"]))
        self.assertEqual(B.stages(ids, result), [["a", "b"], ["e", "d"], ["c", "f"]])
        _, result = B.move_stage(list(edges), edges, "a", "c", "after")
        self.assertEqual(result, dict(edges, a=["c"], c=[], e=["a"]))
        _, result = B.move_stage(list(edges), edges, "e", "a", "parallel")
        self.assertEqual(result, dict(edges, e=[], c=["a", "e"]))
        for mode in ("number-above", "number-below", "parallel-above"):
            _, result = B.move_stage(list(edges), edges, "c", "d", mode)
            self.assertEqual(result, edges)

    def test_validation_and_projection(self):
        items = [C.WorkItem("a"), C.WorkItem("b", status=C.MilestoneStatus.CURRENT),
                 C.WorkItem("c", status=C.MilestoneStatus.CURRENT), C.WorkItem("d")]
        self.assertEqual(B.flow_dependencies(items), dict(a=[], b=["a"], c=["a"], d=["b", "c"]))
        for edges in (dict(a=["a"]), dict(a=["b"], b=["a"]), dict(a=["z"]),
                      dict(a=[], b=["a", "a"]), dict(a="")):
            self.assertFalse(B.valid_flow(list(edges), edges))

    def test_nested_markdown_and_no_hard_limits(self):
        nodes = B.parse_rubric("- A\n  - B\n  - C\n    - D\n- E")
        self.assertEqual([(n.parent, n.order) for n in nodes.values()],
                         [("", 0), ("n1", 0), ("n1", 1), ("n3", 0), ("", 1)])
        after = B.parse_rubric("- E\n  - C\n- A\n  - Better\n- New", nodes)
        diff = B.rubric_diff(nodes, after)
        self.assertEqual((diff.added, diff.removed, diff.edited), (["n6"], ["n4"], ["n2"]))
        self.assertIn("n3", diff.moved)
        for bad in ("not a list", "- A\n    - B\n  - C", "- ", "- hi <!-- id:unknown -->"):
            with self.assertRaises(ValueError):
                B.parse_rubric(bad)
        deep = "\n".join("  " * i + "- criterion" for i in range(1100))
        self.assertEqual(len(B.parse_rubric(deep + "Z" * 20000)), 1100)


class State(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.run = self.root / ".orch/runs/project/run"
        self.clock = FakeClock()
        self.seq = 0
        snap = C.Snapshot(run=C.RunInfo(workspace=tmp.name, run_dir=str(self.run)),
                          golden=C.GoldenBoard(".orch/golden.md"))
        for role in (C.Role.MANAGER, C.Role.CRITIC, C.Role.WORKER, C.Role.MONITOR):
            key = role.value
            ref = C.SessionRef("session-" + key, session_key="key", confirmed=True)
            snap.agents[key] = C.Agent(key, role, sessions={"key": ref}, session_key="key")
        self.store = Store.create(self.run, self.clock, snap)
        self.addCleanup(lambda: self.store.close())

    def reopen(self):
        self.store.close()
        self.store = Store(self.run, self.clock)
        return self.store.snapshot()

    def event(self, kind, **kw):
        self.seq += 1
        ev = kind(agent="manager", at=self.clock.advance(1), **kw,
                  **({"id": str(self.seq)} if issubclass(kind, C.UserCommand) else {"uid": str(self.seq)}))
        self.store.begin(ev)
        snap = self.store.snapshot()
        actions = discussion.module().decide(snap, ev) + gates.decide(snap, ev)
        self.assertFalse(milestones.module().decide(snap, ev, actions))
        self.store.apply(ev, actions)

    def test_partial_and_revision_locked(self):
        a = self.store.upsert_assignment(title="First", assignees=["worker"])
        self.store.upsert_assignment("second", title="Second", flow_after=[a.id])
        board = self.store.snapshot().work_board
        self.store.upsert_assignment(a.id, title="Edited")
        self.assertEqual(board.items[a.id].title, "First")
        self.assertEqual(self.store.snapshot().work_board.items[a.id].assignees, ["worker"])
        self.assertIsNone(self.store.snapshot().agents["worker"].assignment)
        for patch in (dict(review=True), dict(status="oops"), dict(parent=a.id), dict(flow_after=["second"])):
            with self.assertRaises(ValueError):
                self.store.upsert_assignment(a.id, **patch)
        moved = self.store.move_stage("second", a.id, "before", board.flow_revision)
        with self.assertRaisesRegex(ValueError, "Stale"):
            self.store.move_stage("second", a.id, "after", board.flow_revision)
        self.assertEqual(self.reopen().work_board, moved)
        self.assertNotIn("review", json.dumps(C.to_dict(moved)))
        self.assertEqual(moved.items[a.id].flow_after, ["second"])

    def test_milestones_expand_reorder_complete_and_invalid_save(self):
        self.assertEqual(self.store.snapshot().milestone_mode, "single")
        path = self.run / "milestones.md"
        path.write_text("# Milestones\n## Start\n## Finish")
        snap = self.store.sync_boards()
        self.assertEqual((snap.milestone_mode, snap.milestone.id), ("multiple", "m1"))
        self.assertEqual(snap.milestones_digest, hashlib.sha256(path.read_bytes()).hexdigest())
        path.write_text("## [done] m1: Start\nSummary: Built it\n## m3: Test\n## m2: Finish")
        snap = self.store.sync_boards()
        self.assertEqual([m.id for m in snap.milestones], ["m1", "m3", "m2"])
        self.assertEqual(snap.milestone.id, "m3")
        self.assertEqual(snap.milestones[0].summary, "Built it")
        self.assertFalse(snap.gates)
        path.write_text("## [done] m3: Test")
        self.assertIn("Summary", self.store.snapshot().milestones_error)
        self.assertEqual(self.reopen().milestones, snap.milestones)

    def test_cache_written_and_working_notes_preserved(self):
        (self.root / ".orch/golden.md").write_text("# Rules\n\nKeep paths")
        task = self.run / "task-board.md"
        task.write_text("# Tasks\nCheck paths")
        self.store.close()
        data = json.loads((self.run / "state.json").read_text())["runtime"]["snap"]
        self.assertEqual(data["golden"]["digest"], B.digest("Keep paths"))
        self.assertEqual(data["task_board"]["digest"], hashlib.sha256(task.read_bytes()).hexdigest())
        self.reopen()
        self.assertEqual(task.read_text(), "# Tasks\nCheck paths")

    def test_rubric_history_and_visibility(self):
        s = self.store
        s.upsert_assignment("a", title="Title")
        v1 = s.propose_rubric("a", "- First")
        self.assertEqual(s.snapshot().rubrics["rubric-a"].active_version, 0)
        with self.assertRaises(ValueError):
            s.approve_rubric("a", 1, actor="manager")
        s.approve_rubric("a", 1)
        edit = s.propose_rubric("a", "- Edited", author=C.USER, base=1)
        self.assertEqual(edit.diff.edited, ["n1"])
        self.assertEqual(s.snapshot().rubrics["rubric-a"].nodes, v1.nodes)
        with self.assertRaises(ValueError):
            s.approve_rubric("a", 1)
        s.approve_rubric("a", 2)
        s.configure(night=True)
        with self.assertRaises(ValueError):
            s.propose_rubric("a", "")
        s.propose_rubric("a", "", "No review needed")
        s.record_verdict("a", 2, "n1", "PASS", "critic")
        r = self.reopen().rubrics["rubric-a"]
        self.assertEqual((r.active_version, r.pending_version, r.nodes), (3, 0, {}))
        self.assertTrue(r.versions[2].night)
        self.assertEqual(r.versions[2].diff.removed, ["n1"])
        self.assertEqual(r.verdicts[0].rubric_version, 2)
        self.assertEqual(B.rubric_for(r, C.Role.WORKER), [])
        self.assertEqual(B.rubric_for(r, C.Role.MONITOR), [])
        self.assertEqual(B.rubric_for(r, C.Role.CRITIC, assigned=True), [r.versions[2]])
        self.assertEqual(B.rubric_for(r, C.Role.FIXER), r.versions)
        self.assertEqual([m.recipient for m in s.snapshot().messages.values()],
                         ["user", "manager", "manager", "manager", "user"])

    def test_role_routed_ask_restart_idempotence_and_session_binding(self):
        for role in ("worker", "critic"):
            g = self.store.ask(role, "Which?", ["One", "Two (Recommended)"], gate_id=role)
            self.assertEqual((g.answerer, g.session_id, g.recommended), ("manager", "session-" + role, 1))
            self.assertEqual(self.store.ask(role, g.text, g.options, gate_id=g.id), g)
            with self.assertRaises(ValueError):
                self.store.answer_question(g.id, "user", "not mine")
        s = self.reopen()
        self.assertFalse(s.needs_you())
        self.assertEqual(len(s.open_gates()), 2)
        msg = self.store.answer_question("worker", "manager", "and more", option=1)
        self.assertIn("Two (Recommended): and more", msg.body)
        self.assertEqual(msg.target_session_id, "session-worker")
        self.assertTrue(self.store.can_send(msg))
        self.assertFalse(self.store.can_send(replace(msg, target_session_id="another")))
        s = self.reopen()
        self.assertEqual(s.gates["worker"].sent_in, msg.id)
        with self.assertRaises(ValueError):
            self.store.answer_question("worker", "manager", "duplicate")
        self.assertEqual([m.id for m in s.messages.values() if m.recipient == "worker"], [msg.id])
        self.assertIsNone(s.agents["worker"].assignment)

    def test_option_limits_and_free_text(self):
        for options in ([], ["A"], ["A"] * 7, "AB", ["", "B"], [1, 2],
                        ["A (Recommended)", "B (Recommended)"]):
            with self.assertRaises(ValueError):
                self.store.ask("manager", "Which?", options)
        for agent, question in (("monitor", "?"), ("worker", " ")):
            with self.assertRaises(ValueError):
                self.store.ask(agent, question)
        g = self.store.ask("manager", "Why?")
        self.store.ask("manager", "Which?", list("abcdef"))
        self.event(C.GateAnswer, gate_id=g.id, text="Because")
        self.assertEqual(self.reopen().gates[g.id].answer.text, "Because")

    def test_discuss_closes_only_one_without_approval(self):
        one = self.store.ask("manager", "One?")
        two = self.store.ask("manager", "Two?")
        self.event(C.DiscussionStart)
        self.assertEqual(len(self.store.snapshot().needs_you()), 2)
        self.event(C.GateAnswer, gate_id=one.id, discuss=True)
        snap = self.reopen()
        self.assertEqual(snap.gates[one.id].resolution, "moved_to_discussion")
        self.assertIsNone(snap.gates[one.id].answer)
        self.assertEqual(snap.discussions["manager"].question_ids, [one.id])
        self.assertEqual(snap.needs_you(), [two])
        self.event(C.DiscussionApply, text="Only this change")
        snap = self.store.snapshot()
        self.assertEqual(snap.needs_you(), [two])
        self.assertFalse(snap.discussions)
        self.assertEqual([m.key for m in self.store.to_send()], [C.TextKey.DISCUSSION_APPLY])

    def test_serialized_background_and_discussion_turns(self):
        self.event(C.DiscussionStart)
        user = C.Message("chat", "user", "manager", "Let's plan", trigger=C.Trigger.USER_CHAT)
        background = C.Message("work", "worker", "manager", "Ready", trigger=C.Trigger.WORKER)
        self.store.act("incoming", [C.Send(user), C.Send(background)])
        self.assertEqual([m.id for m in self.store.to_send()], ["chat"])
        self.event(C.TurnStarted, message_ids=("chat",))
        self.assertFalse(self.store.to_send())
        dispatch = C.Message("out", "manager", "worker", "Instructions")
        self.assertIn("not sent to worker", self.store.send_message(dispatch))
        self.store.upsert_assignment("a", title="Direct edit")
        self.store.propose_rubric("a", "- Works")
        self.assertNotIn("out", self.store.snapshot().messages)
        self.event(C.TurnEnded)
        self.event(C.TurnStarted, message_ids=("work",))
        self.assertEqual(self.store.send_message(dispatch), "sent")
        self.event(C.TurnEnded)
        self.event(C.DiscussionEnd)
        snap = self.reopen()
        self.assertFalse(snap.discussions)
        self.assertEqual(len([m for m in snap.messages.values() if m.recipient == "worker"]), 1)
        self.assertFalse(any(C.HoldReason.DRAFT in m.holds for m in snap.messages.values()))
        self.assertFalse(snap.turns["manager"].draft)
        self.assertEqual(snap.agents["manager"].session.session_id, "session-manager")

    def test_tier_idle_and_stream_contracts(self):
        self.store.set_agent("worker", tier="fast")
        self.event(C.SessionChanged, change=C.SessionChange.COMPACTED, session_id="session-manager")
        snap = self.reopen()
        self.assertEqual((snap.settings.idle_compact_after, snap.settings.auto_compact_threshold_pct), (1800, 30))
        self.assertEqual(snap.agents["worker"].tier, C.WorkerTier.FAST)
        self.assertTrue(snap.manager.session.post_compact_memory_pending)
        cursor = C.Cursor(2, 3)
        frame = C.StreamFrame(C.SubscriptionFence("client", 1, "manager"), cursor=cursor,
                              events=tuple(C.StreamEvent(kind, cursor, "manager") for kind in C.StreamKind))
        for obj in (frame, C.LiveTextShown("viewer", True, 1), C.Reply(split_summary=C.Summary("A", "A task."))):
            self.assertEqual(C.from_dict(type(obj), json.loads(json.dumps(C.to_dict(obj)))), obj)

    def test_dependency_readiness_targeted_update_and_drop(self):
        for key in ("a", "b", "c"):
            self.store.upsert_assignment(key, title=key)
        self.store.upsert_assignment("b", kind="parallel")
        board = self.store.snapshot().work_board
        self.assertEqual(B.ready_assignments(board), ["a", "b"])
        self.store.upsert_assignment("b", status="done")
        board = self.store.snapshot().work_board
        self.assertEqual(board.items["a"].status, "pending")
        self.assertEqual(B.ready_assignments(board), ["a", "c"])
        self.store.upsert_assignment("b", status="dropped")
        self.assertEqual(self.reopen().work_board.items["c"].flow_after, [])

    def test_async_summary_is_turn_scoped(self):
        self.event(C.TurnEnded, text="finished")
        t = self.store.snapshot().turns["manager"]
        summary = C.Summary("a" * 33, "b" * 161)
        self.assertFalse(self.store.set_summary("manager", "stale", summary))
        self.assertTrue(self.store.set_summary("manager", t.id, summary))
        self.assertIsNone(t.reply.split_summary)
        reply = self.reopen().turns["manager"].reply
        self.assertEqual((len(reply.split_summary.phrase), len(reply.split_summary.sentence)), (32, 160))

    def test_end_while_writing_keeps_turn_guard_without_drafts(self):
        self.event(C.DiscussionStart)
        self.store.act("chat", [C.Send(C.Message("chat", "user", "manager", "Hi", trigger=C.Trigger.USER_CHAT))])
        self.event(C.TurnStarted, message_ids=("chat",))
        self.event(C.DiscussionEnd)
        self.reopen()
        dispatch = C.Message("blocked", "manager", "critic", "Should not be saved")
        self.assertIn("not sent", self.store.send_message(dispatch))
        self.assertNotIn(dispatch.body, (self.run / "state.json").read_text())

    def test_night_creation_revision_and_base_conflict(self):
        self.store.configure(night=True)
        self.store.upsert_assignment("a", title="First")
        self.store.propose_rubric("a", "", "Simple", base=0)
        self.store.propose_rubric("a", "- Criterion", "Scope changed", base=1)
        with self.assertRaisesRegex(ValueError, "changed"):
            self.store.propose_rubric("a", "- Stale", "Wrong", base=1)
        rubric = self.reopen().rubrics["rubric-a"]
        self.assertEqual(rubric.active_version, 2)
        self.assertEqual(rubric.versions[1].diff.added, ["n1"])
        self.assertEqual(rubric.versions[1].reason, "Scope changed")
        self.assertTrue(all(v.night and v.approved_by == "manager" for v in rubric.versions))
