"""Offline stream, rubric and role projection regressions for Pass 3."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

from orch import boards as B
from orch.runtime import contracts as C, hub, mirror
from orch.runtime.adapters.mock import FakeClock
from orch.runtime.board import Board
from orch.runtime.engine import Engine
from orch.runtime.store import Store
from test_v2_routing_and_prompts import team


class RunTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.snap = team(self.root)
        self.run = Path(self.snap.run.run_dir)
        self.run.mkdir(parents=True)


class StreamTests(RunTest):
    def setUp(self):
        super().setUp()
        self.runtime = Mock()
        self.runtime.dashboard_state.return_value = {"agents": {"manager": {"stream_epoch": 0}}}
        self.board = Board(self.runtime, self.run, home_dir=self.root)

    def write_lines(self, name, items):
        path = self.run / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("".join(json.dumps(item) + "\n" for item in items), encoding="utf-8")

    def test_native_rounds_and_messages_do_not_prepend_a_phantom_turn(self):
        first, second = "r001-t01-manager", "r002-t01-manager"
        inputs = [C.Message(str(i), C.ORCH, "manager", body, reply_turn=first, taken_at=1)
                  for i, body in enumerate(("Run started", "Rubric approved"))]
        dispatch = C.Message("dispatch", "manager", "worker-1", "Build the feature", turn=first)
        self.runtime.messages.return_value = (inputs + [dispatch], False)
        self.runtime.message.side_effect = {m.id: m for m in inputs}.get
        self.write_lines("rounds/r001/turns.jsonl", [
            {"agent": "manager", "turn_id": first, "messages": ["0", "1"], "status": "ok",
             "output": "Combined output", "duration_s": 36},
            {"agent": "manager", "turn_id": second, "status": "running"},
        ])
        expected = []

        def event(kind, turn=first, **fields):
            seq = len(expected) + 1
            expected.append(dict(kind=kind, agent="manager", turn=turn, cursor=dict(epoch=0, seq=seq),
                                 at=seq, **fields))

        event("turn_start")
        for msg in inputs:
            event("input", message_id=msg.id, text=msg.body, sender="orch", sender_role="system")
        event("tool_start", tool_id="send", label="send_message", call="worker-1")
        event("tool_end", tool_id="send", status="ok")
        for i in range(6):
            event("text", text=f"Part {i}", block_id=f"block-{i}")
        event("turn_end", status="ok", duration_ms=36000)
        event("turn_start", second)
        self.write_lines("live/manager.jsonl", expected)
        epoch, events = self.board.stream_events("manager")
        self.assertEqual((epoch, events), (0, expected))
        self.assertNotIn(f"{first}:out", [ev.get("block_id") for ev in events])
        self.assertEqual(self.board._stream_cache["manager"]["v1_prefix"], [])
        self.assertEqual(self.board.stream_events("manager"), (0, expected))
        self.runtime.messages.assert_not_called()

    def test_live_only_native_history_never_replays_ledger(self):
        event = dict(kind="turn_start", turn="new", agent="manager", cursor=dict(epoch=0, seq=1))
        self.write_lines("live/manager.jsonl", [event])
        self.assertEqual(self.board.stream_events("manager"), (0, [event]))
        self.runtime.messages.assert_not_called()

    def test_legacy_message_history_excludes_worker_dispatches(self):
        self.runtime.messages.return_value = ([
            C.Message("in", C.USER, "manager", "Request", reply_turn="old"),
            C.Message("dispatch", "manager", "worker-1", "Internal", turn="old"),
            C.Message("reply", "manager", C.USER, "Done", turn="old"),
        ], False)
        _, events = self.board.stream_events("manager")
        self.assertEqual([(ev["kind"], ev["text"]) for ev in events], [("input", "Request"), ("text", "Done")])

    def test_mixed_history_keeps_only_uncovered_old_round(self):
        self.write_lines("rounds/r001/turns.jsonl", [
            dict(turn_id=tid, agent="manager", status="ok", output=tid) for tid in ("old", "new")
        ])
        self.write_lines("live/manager.jsonl", [
            dict(kind="turn_start", turn="new", agent="manager", cursor=dict(epoch=0, seq=1))
        ])
        _, events = self.board.stream_events("manager")
        self.assertEqual([(e["turn"], e["kind"], e["cursor"]["seq"]) for e in events], [
            ("old", "turn_start", 1), ("old", "text", 2), ("old", "turn_end", 3), ("new", "turn_start", 4)
        ])

    def test_turn_end_fills_missing_visible_text_once(self):
        engine = Engine(self.run, FakeClock(), {}, {}, modules=[])
        self.addCleanup(engine._close_live, "manager")

        def run_turn(tid, text, *deltas, output=None):
            turn = C.Turn(tid, "manager", started=1)
            self.snap.turns["manager"] = turn
            engine._stream_event(self.snap, C.TurnStarted("manager", at=1))
            for delta in deltas:
                engine._stream_event(self.snap, C.Text("manager", at=2, **delta))
            turn.status, turn.ended, turn.text = C.TurnStatus.OK, 3, text
            if output is not None:
                turn.output = output
            engine._stream_event(self.snap, C.TurnEnded("manager", at=3, text=text))

        run_turn("silent", "Done api_key=example123")
        run_turn("streamed", "Full reply", dict(text="Full reply", block_id="delta"))
        run_turn("thinking", "Answer", dict(text="Thought", thinking=True), dict(text=""))
        run_turn("blank", "  ")
        run_turn("record", "", output="Stored output")
        _, events = self.board.stream_events("manager")
        self.assertEqual([e["kind"] for e in events], [
            "turn_start", "text", "turn_end", "turn_start", "text", "turn_end",
            "turn_start", "thinking", "retry", "text", "turn_end", "turn_start", "turn_end",
            "turn_start", "text", "turn_end",
        ])
        self.assertEqual([(e["turn"], e["block_id"], e["text"]) for e in events if e["kind"] == "text"], [
            ("silent", "final", "Done api_key=***"), ("streamed", "delta", "Full reply"),
            ("thinking", "final", "Answer"),
            ("record", "final", "Stored output"),
        ])
        self.assertFalse(engine._turn_emitted_text)


class RubricTests(RunTest):
    def setUp(self):
        super().setUp()
        self.store = Store.create(self.run, FakeClock(), self.snap)
        self.addCleanup(self.store.close)
        self.store.upsert_assignment("a1", title="Build")
        self.path = self.run / "rubrics/a1.md"

    def test_document_and_messages_follow_version_and_approval(self):
        group = C.MirrorGroup(assignment_id="a1", critic_instructions="Verify", worker_ids=["worker-1"])
        outline = "- Correctness\n  - Check output\n- Speed"
        self.store.propose_rubric("a1", outline, "Cover both goals")
        self.assertEqual(self.path.read_text(), "# Rubric: a1 (v1 — awaiting approval)\n\n"
                         f"Reason: Cover both goals\n\n{outline}\n")
        self.assertEqual(mirror._review_prompt(self.store.snapshot(), group), "Verify")
        self.store.approve_rubric("a1", 1)
        self.assertIn("# Rubric: a1 (v1 — approved by user)", self.path.read_text())
        prompt = "Verify\n\nApproved criteria v1\n- [n1] Correctness\n  - [n2] Check output\n- [n3] Speed"
        self.assertEqual(mirror._review_prompt(self.store.snapshot(), group), prompt)
        edited = outline.replace("Check output", "Check logs") + "\n- Safety"
        self.store.propose_rubric("a1", edited, author=C.USER)
        self.assertEqual(self.path.read_text(), f"# Rubric: a1 (v2 — edited by user)\n\n{edited}\n")
        snap = self.store.snapshot()
        self.assertEqual(mirror._review_prompt(snap, group), prompt)
        messages = list(snap.messages.values())
        self.assertEqual([m.recipient for m in messages], [C.USER, "manager", "manager"])
        self.assertTrue(all(m.urgent and "{" not in m.body for m in messages))
        self.assertEqual(messages[0].body, "a1 rubric v1 awaiting approval (3 added). Cover both goals")
        self.assertEqual(messages[1].body, "a1 rubric v1 approved by user (3 added). Cover both goals"
                         f"\n\nRubric file: {self.path}\n{outline}")
        self.assertEqual(messages[2].body, "a1 rubric v2 edited by user (1 added, 1 edited)."
                         f"\n\nRubric file: {self.path}\n{edited}")
        self.store.approve_rubric("a1", 2)
        self.assertIn("  - [n2] Check logs", mirror._review_prompt(self.store.snapshot(), group))

    def test_failed_replace_preserves_previous_document_and_state(self):
        self.store.propose_rubric("a1", "- First")
        original = self.path.read_bytes()
        with patch("orch.runtime.store.os.replace", side_effect=OSError("write failed")):
            with self.assertRaises(OSError):
                self.store.approve_rubric("a1", 1)
        self.assertEqual(self.path.read_bytes(), original)
        self.assertEqual(list(self.path.parent.iterdir()), [self.path])
        self.assertEqual(self.store.snapshot().rubrics["rubric-a1"].pending_version, 1)

    def test_night_mode_and_empty_outline(self):
        self.store.configure(night=True)
        self.store.propose_rubric("a1", "", "No checks")
        self.assertEqual(self.path.read_text(), "# Rubric: a1 (v1 — activated in Night Mode)\n\n"
                         "Reason: No checks\n\n*(No criteria)*\n")
        message, = self.store.snapshot().messages.values()
        self.assertEqual(message.recipient, C.USER)
        self.assertIn("(no structural changes). No checks", message.body)


class ProjectionTests(unittest.TestCase):
    def test_outline_order_tiebreak_depth_and_summary(self):
        nodes = [C.RubricNode("b", "Second"), C.RubricNode("a", "First"),
                 C.RubricNode("c", "Later", "a", 1), C.RubricNode("d", "Earlier", "a", 0)]
        self.assertEqual(B.format_rubric_markdown({n.id: n for n in nodes}),
                         "- First\n  - Earlier\n  - Later\n- Second")
        deep = {str(i): C.RubricNode(str(i), "Check", str(i - 1) if i else "") for i in range(1200)}
        self.assertTrue(B.format_rubric_markdown(deep).endswith("\n" + "  " * 1199 + "- Check"))
        diff = C.RubricDiff(added=["a", "b"], edited=["c"], moved=["d"], removed=["e"])
        self.assertEqual(B.format_rubric_diff_summary(diff), "2 added, 1 edited, 1 moved, 1 removed")
        self.assertEqual(B.format_rubric_diff_summary(C.RubricDiff(edited=["a"])), "0 added, 1 edited")

    def test_only_workers_have_tiers(self):
        roles = ("manager", "critic", "monitor", "fixer", "auditor")
        agents = {role: dict(role=role, tier="deep") for role in roles}
        agents["worker-1"] = dict(role="worker", tier="Fast")
        agents["worker-2"] = dict(role="worker", tier="deep")
        result = {a["id"]: a["tier"] for a in hub.build_team_roster({"agents": agents})}
        self.assertEqual(result, {**dict.fromkeys(roles, ""), "worker-1": "fast", "worker-2": "deep"})
