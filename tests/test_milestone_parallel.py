"""Parallel milestones: explicit starts, isolated reviews and progression after both lanes."""
import tempfile
from pathlib import Path
from types import SimpleNamespace
import unittest

from rt_helpers import *
from orch.runtime import labels, milestones, reminders
from orch.runtime.board import Board, STATE_TTL
from test_rt_g1 import pipeline, ms_of, by_id


def parallel():
    return snapshot(milestone("m1", "done"), milestone("m2", started=T0 - 300),
                    milestone("m3", started=T0 - 300, checklist_path="/run/checklist-3.md"),
                    milestone("m4", "pending"), RunInfo(run_dir="/run"))


class TestParallelMilestones(unittest.TestCase):
    def test_start_pending_keeps_current_review_and_sessions(self):
        s = parallel()
        s.milestones[2].status = MilestoneStatus.PENDING
        s.gates["review"] = gate("review", "milestone", milestone="m2")
        acts = decide(milestones.module(), s, event(StartMilestone, s, "", milestone_id="m3"))
        self.assertEqual([m.id for m in ms_of(acts) if m.status == "current"], ["m2", "m3"])
        self.assertEqual(by_id(ms_of(acts), "m3").checklist_path, "/run/checklist-3.md")
        self.assertEqual(set(by_id(ms_of(acts), "m3").refreshed), set(s.agents))
        self.assertEqual(assert_has(self, acts, Send).message.text.values["milestone"], "m3")
        assert_none(self, acts, CloseGate)
        assert_none(self, acts, RefreshSession)

    def test_start_refuses_nonpending_or_unknown(self):
        for mid in ("m1", "m2", "missing"):
            s = parallel()
            acts = decide(milestones.module(), s, event(StartMilestone, s, "", milestone_id=mid))
            assert_has(self, acts, CommandReply, ok=False)
            assert_none(self, acts, SetMilestones)

    def test_explicit_review_only_updates_second_milestone(self):
        s, ev = turn_ended(parallel(), "manager", reply=labels.parse(
            '<decision milestone="m3">ACCEPT</decision><score>5</score>', Role.MANAGER))
        acts = pipeline(s, ev)
        self.assertEqual(assert_has(self, acts, OpenGate).gate.milestone, "m3")
        self.assertTrue(by_id(ms_of(acts), "m3").accepted)
        self.assertFalse(by_id(ms_of(acts), "m2").accepted)

    def test_ambiguous_or_inactive_review_never_accepts_a_milestone(self):
        for target in ("", ' milestone="m1"', ' milestone="missing"'):
            s, ev = turn_ended(parallel(), "manager", reply=labels.parse(
                f'<decision{target}>ACCEPT</decision>', Role.MANAGER))
            acts = pipeline(s, ev)
            assert_none(self, acts, OpenGate)
            assert_none(self, acts, SetMilestones)
            self.assertIn('milestone=', assert_has(self, acts, Send).message.body)

    def test_questions_hold_only_the_named_decision(self):
        s, ev = turn_ended(parallel(), "manager", reply=labels.parse(
            '<decision milestone="m3">ACCEPT</decision><question>Continue?</question>', Role.MANAGER))
        acts = pipeline(s, ev)
        self.assertEqual(assert_has(self, acts, HoldDecision).milestone_id, "m3")
        self.assertEqual(assert_has(self, acts, OpenGate).gate.milestone, "m3")
        assert_none(self, acts, SetMilestones)

    def test_approval_of_either_lane_waits_for_the_other_then_starts_next(self):
        for first, second in (("m2", "m3"), ("m3", "m2")):
            s = parallel()
            for mid in (first, second):
                next(m for m in s.milestones if m.id == mid).accepted = True
                s.gates[mid] = gate(mid, "milestone", milestone=mid)
            acts = pipeline(s, event(GateAnswer, s, "", gate_id=first, approve=True))
            ms = ms_of(acts)
            self.assertEqual(by_id(ms, first).status, "done")
            self.assertEqual(by_id(ms, second).status, "current")
            self.assertEqual(by_id(ms, "m4").status, "pending")
            assert_none(self, acts, SetFinished, finished=True)
            s.milestones = list(ms)
            s.gates[first].closed = T0
            s.gates[first].answer = Answer(approve=True, at=T0)
            acts = pipeline(s, event(GateAnswer, s, "", gate_id=second, approve=True))
            self.assertEqual(by_id(ms_of(acts), second).status, "done")
            self.assertEqual(by_id(ms_of(acts), "m4").status, "current")

    def test_reopen_and_plan_changes_preserve_all_active_lanes(self):
        s = parallel()
        acts = decide(milestones.module(), s, event(ReopenMilestone, s, "", milestone_id="m1"))
        self.assertEqual([m.id for m in ms_of(acts) if m.status == "current"], ["m1", "m2", "m3"])
        merged = milestones.merge(s.milestones, [("m2", "Revised", "new"), ("m4", "Later", "")])
        self.assertEqual([m.id for m in merged if m.status == "current"], ["m2", "m3"])
        self.assertEqual(len({m.id for m in merged}), len(merged))

    def test_both_task_boards_are_reminded(self):
        s = parallel()
        s.milestones[1].checklist_path = "/run/checklist-2.md"
        out, given = [], {}
        reminders._checklist(s, {}, out, given)
        self.assertEqual([r.values["path"] for r in out], ["/run/checklist-2.md", "/run/checklist-3.md"])
        again = []
        reminders._checklist(s, given, again, {})
        self.assertEqual(again, [])

    def test_dashboard_reads_independent_boards_and_detects_changes(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp)
            (p / "two.md").write_text("## Two\n- [ ] second task\n")
            (p / "three.md").write_text("## Three\n- [x] third task\n")
            s = parallel()
            s.run.workspace = tmp
            s.milestones[1].checklist_path = "two.md"
            s.milestones[2].checklist_path = "three.md"
            board = Board(SimpleNamespace(state=lambda: public_state(s)), p)
            a = board.state()
            self.assertFalse(a["checklists"]["m2"]["complete"])
            self.assertTrue(a["checklists"]["m3"]["complete"])
            (p / "three.md").write_text("## Three\n- [ ] third task\n")
            board._at -= STATE_TTL
            b = board.state()
            self.assertGreater(b["rev"], a["rev"])
            self.assertFalse(b["checklists"]["m3"]["complete"])
