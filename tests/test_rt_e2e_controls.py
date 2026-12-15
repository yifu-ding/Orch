from dataclasses import replace

from orch.runtime.adapters.agy_insert import insert_steps
from rt_e2e_helpers import C, CRITIC, MANAGER, QUIET, W1, Reply, RuntimeCase, milestone, tell
from test_rt_e2e_messages import QUESTION


class TestControls(RuntimeCase):
    def test_S04_SIL_1_SIL_2_three_checks_pause_and_reset(self):
        self.settings.silence_after = 5
        self.start()
        self.chat(MANAGER, "Begin.")
        self.advance(2)
        for _ in range(3):
            self.advance(6)
            self.advance(2)
        self.advance(6)
        checks = self.incoming(MANAGER, key=C.TextKey.SILENCE_CHECK)
        self.assertEqual(len(checks), 3)
        self.assertTrue(all(m.status == C.MessageStatus.ANSWERED for m in checks))
        self.assertTrue(self.state.paused)
        gates = self.state.open_gates()
        self.assertEqual([g.kind for g in gates], [C.GateKind.PAUSE])
        self.command(C.GateAnswer, gate_id=gates[0].id)
        self.cli(W1).script(Reply("Still working.", after=10))
        self.chat(W1, "Resume work.")
        self.advance(2)
        self.assert_received_once(W1, body="Resume work.")
        self.assertEqual(self.state.silence.tries, 0)
        self.advance(10)
        self.advance(6)
        self.advance(2)
        self.assertEqual(len(self.incoming(MANAGER, key=C.TextKey.SILENCE_CHECK)), 4)
        self.assertEqual(self.state.silence.tries, 1)
        self.assertFalse(self.state.paused)

    def test_S13_DISC_1_DISC_2_DISC_3_DISC_4_DISC_5_apply_and_discard(self):
        self.cli(MANAGER).script(
            tell(W1, "Produce the sample.") + QUIET,
            Reply("Private progress." + tell(W1, "Draft instruction."), after=6),
            tell(W1, "Consolidated instruction.") + QUIET,
            "Do not forward." + tell(W1, "Discard instruction."),
        )
        self.cli(W1).script(Reply("Sample ready.", after=4), "Consolidated work done.")
        self.start()
        self.assign()
        self.chat(MANAGER, "Write the progress note.")
        self.drain()
        self.assertEqual(self.state.agents[MANAGER].status, C.AgentStatus.WRITING)
        self.command(C.DiscussionStart, MANAGER)
        self.advance(4)
        self.assert_received_once(MANAGER, body="Sample ready.", key=C.TextKey.WORKER_FINAL, answered=False)
        self.command(C.DiscussionApply, MANAGER, text="Apply the discussion.")
        self.assertFalse(self.incoming(MANAGER, key=C.TextKey.DISCUSSION_APPLY))
        self.advance(4)
        self.advance(2)
        self.advance(2)
        self.assert_received_once(MANAGER, key=C.TextKey.DISCUSSION_APPLY)
        self.assert_received_once(W1, body="Consolidated instruction.")
        self.assertFalse(self.incoming(W1, body="Draft instruction."))
        self.assertFalse(self.incoming(MANAGER, body="Private progress."))
        self.command(C.DiscussionStart, MANAGER)
        self.chat(MANAGER, "Try a draft and discard it.")
        self.advance(2)
        self.command(C.DiscussionEnd, MANAGER)
        self.advance(2)
        self.assertNotIn(MANAGER, self.state.discussions)
        self.assertFalse(self.incoming(W1, body="Discard instruction."))
        self.assertFalse(self.incoming(MANAGER, body="Do not forward."))

    def test_applying_a_critic_discussion_sends_the_summary_to_the_manager(self):
        self.cli(CRITIC).script("We can check the error rate.", "Check the error rate on the held-out set.")
        self.start()
        self.command(C.DiscussionStart, CRITIC)
        self.chat(CRITIC, "Which check is missing?")
        self.advance(2)
        self.assertFalse(self.incoming(MANAGER, body="We can check"))
        self.command(C.DiscussionApply, CRITIC)
        self.advance(2)
        self.advance(2)
        self.assert_received_once(MANAGER, body="Check the error rate", key=C.TextKey.CRITIC_REPORT)
        self.assertFalse(self.incoming(W1, body="Check the error rate"))

    def test_apply_supersedes_review_question_and_pause_without_approval(self):
        self.cli(MANAGER).script("<score>5</score><decision>ACCEPT</decision>", QUESTION + "<pause/>",
                                 "Use the outcome of the discussion.")
        self.cli(CRITIC).script("Ready.\n<done/>")
        self.start()
        self.write_checklist(True)
        self.assign()
        self.wait_for(lambda: any(g.kind == C.GateKind.MILESTONE for g in self.state.open_gates()), "review")
        self.chat(MANAGER, "Any questions?")
        self.wait_for(lambda: any(g.kind == C.GateKind.QUESTION for g in self.state.open_gates()), "question")
        pending = self.state.open_gates()
        self.assertTrue(self.state.paused)
        current = self.state.milestone.id
        self.command(C.DiscussionStart, MANAGER)
        self.command(C.DiscussionApply, MANAGER, text="Revise it as discussed.")
        self.advance(2)
        self.assertFalse(self.state.open_gates())
        self.assertFalse(self.state.paused)
        self.assertEqual(current, self.state.milestone.id)
        self.assertFalse(self.state.milestone.accepted)
        for gate in pending:
            self.assertTrue(self.state.gates[gate.id].withdrawn)
            self.assertIsNone(self.state.gates[gate.id].answer)
        self.assert_received_once(MANAGER, key=C.TextKey.DISCUSSION_APPLY)
        self.assertFalse(self.incoming(MANAGER, key=C.TextKey.GATE_ANSWERS))

    def test_auto_insert_and_late_fallback(self):
        cli = self.cli(W1)
        cli.caps = replace(cli.caps, sends_while_writing=False, inserts_while_writing=True)
        cli.script(Reply("First done.", after=10))
        self.start()
        self.chat(W1, "Begin.")
        self.drain()
        turn = self.state.turns[W1].id
        a = self.state.agents[W1]
        root = self.path / "run" / "cli" / W1 / (a.proc.stream + ".insert")
        root.mkdir(parents=True)
        inserted = self.chat(W1, "Use this now.")["data"]["message_id"]
        self.assertEqual(self.state.messages[inserted].insert_turn, turn)
        self.assertFalse(self.command(C.InsertWaitingMessage, W1, message_id=inserted, turn_id=turn)["ok"])
        self.assertFalse(self.command(C.RemoveWaitingMessage, W1, message_id=inserted)["ok"])
        self.engine.store.act("notify", [
            C.Send(C.Message("other", MANAGER, W1, "New detail")),
            C.Send(C.Message("after", MANAGER, W1, "Wait", when_idle=True))])
        self.engine.step()
        event = {"conversationId": a.session.session_id, "invocationNum": 1}
        self.assertFalse(insert_steps(root, dict(event, conversationId="another")))
        self.assertFalse(insert_steps(root, dict(event, invocationNum=0)))
        steps = insert_steps(root, event)
        self.assertEqual(len(steps), 2)
        self.assertIn(inserted, steps[0]["userMessage"])
        self.assertIn("Use this now.", steps[0]["userMessage"])
        self.assertIn("New detail", steps[1]["userMessage"])
        self.assertFalse(insert_steps(root, event))
        self.assertEqual(self.state.messages[inserted].status, C.MessageStatus.WAITING)
        self.engine._event(C.Received(W1, self.clock.now(), uid="hook", message_id=inserted, taken=True))
        self.assertEqual(self.state.turns[W1].joined, [inserted])
        late = self.chat(W1, "Too late.")["data"]["message_id"]
        self.assertEqual(self.state.messages[late].insert_turn, turn)
        self.advance(10)
        self.advance(2)
        self.advance(2)
        self.assert_received_once(W1, body="Too late.")
        self.assertEqual(self.state.messages[inserted].reply_turn, turn)
        self.assertFalse(any(mid in (inserted, "other") for mid, _ in cli.sent))
        self.assertIn("unconfirmed", self.state.messages["other"].error)
        self.engine._event(C.Received(W1, self.clock.now(), uid="delayed", message_id="other", taken=True))
        self.assertEqual(self.state.messages["other"].reply_turn, turn)
        self.assertEqual(sum(mid == "after" for mid, _ in cli.sent), 1)

    def test_explicit_steer_rejection_falls_back_once_without_retrying_the_turn(self):
        from orch.runtime.adapters.base import SteerRejected
        from unittest.mock import patch
        cli = self.cli(W1)
        cli.script(Reply("First", after=10), "Second")
        self.start()
        self.chat(W1, "Start")
        self.drain()
        with patch.object(self.engine.adapters[W1], "send", side_effect=SteerRejected("not steerable")):
            mid = self.chat(W1, "Follow up")["data"]["message_id"]
        self.assertTrue(self.state.messages[mid].when_idle)
        self.assertFalse(self.state.messages[mid].sent_at)
        self.assertIsNone(self.state.agents[W1].retry)
        self.advance(12)
        self.advance(2)
        self.assert_received_once(W1, body="Follow up")

    def test_rejected_cancel_keeps_input_available(self):
        cli = self.cli(W1)
        cli.caps = replace(cli.caps, interrupts_turn=True)
        cli.script(Reply("Done", after=10))
        self.start()
        self.chat(W1, "Start")
        self.drain()
        turn = self.state.turns[W1]
        self.assertFalse(self.command(C.CancelTurn, W1, turn_id=turn.id)["ok"])
        self.assertFalse(self.state.turns[W1].cancel_requested)
        self.chat(W1, "Another")
        self.advance(12)
        self.assert_received_once(W1, body="Another")
        self.assertTrue(cli.alive)

    def test_cancel_exact_turn_then_chat_in_same_process(self):
        cli = self.cli(W1)
        cli.caps = replace(cli.caps, interrupts_turn=True)
        cli.script(Reply("", ends=False), "New answer.")
        self.start()
        self.chat(W1, "First")
        self.drain()
        turn = self.state.turns[W1]
        before = (cli.pid, cli.session_id)
        calls = []
        def interrupt(token):
            calls.append(token)
            cli.emit(C.TurnEnded, status=C.TurnStatus.STOPPED)
            return True
        self.engine.adapters[W1].interrupt_turn = interrupt
        self.assertFalse(self.command(C.CancelTurn, W1, turn_id="old")["ok"])
        self.assertFalse(self.command(C.CancelTurn, MANAGER, turn_id=turn.id)["ok"])
        self.assertTrue(self.command(C.CancelTurn, W1, turn_id=turn.id)["ok"])
        self.assertFalse(self.command(C.CancelTurn, W1, turn_id=turn.id)["ok"])
        self.drain()
        self.assertTrue(self.state.turns[W1].cancelled)
        self.assertEqual(self.state.messages[turn.started_by[0]].drop, C.DropReason.CANCELLED)
        self.assertIsNone(self.state.agents[W1].retry)
        self.assertEqual(self.state.agents[W1].status, C.AgentStatus.IDLE)
        self.assertTrue(cli.alive)
        self.assertEqual(len(cli.sent), 1)
        self.chat(W1, "New task")
        self.assertFalse(self.command(C.CancelTurn, W1, turn_id=turn.id)["ok"])
        self.advance(2)
        self.assertEqual(calls, [turn.cli_turn_id])
        self.assertEqual((cli.pid, cli.session_id), before)
        self.assertEqual(self.state.turns[W1].text, "New answer.")

    def test_remove_only_selected_unsent_message(self):
        self.start()
        self.chat(W1, "Establish session.")
        self.advance(2)
        self.command(C.TerminalOpen, W1)
        self.cli(MANAGER).script(tell(W1, "Discard this.") + QUIET, tell(W1, "Keep this.") + QUIET)
        self.assign("First assignment.")
        self.assign("Second assignment.")
        discard, keep = sorted(self.state.waiting_for(W1), key=lambda m: m.seq)
        rows = self.engine.dashboard_state()["agents"][W1]["removable_messages"]
        self.assertEqual([m["id"] for m in rows], [discard.id, keep.id])
        self.assertFalse(self.command(C.RemoveWaitingMessage, MANAGER, message_id=discard.id)["ok"])
        self.assertTrue(self.command(C.RemoveWaitingMessage, W1, message_id=discard.id)["ok"])
        self.assertEqual(self.state.messages[discard.id].drop, C.DropReason.USER_REMOVED)
        self.assertEqual([m.id for m in self.state.waiting_for(W1)], [keep.id])
        self.command(C.TerminalTakeBack, W1)
        self.assertFalse(self.command(C.RemoveWaitingMessage, W1, message_id=keep.id)["ok"])
        self.advance(2)
        self.assert_received_once(W1, body="Keep this.")
        self.assertFalse(self.incoming(W1, body="Discard this."))

    def test_S14_TERM_4_TERM_6_terminal_holds_input_until_take_back(self):
        self.start()
        self.chat(W1, "Establish session.")
        self.advance(2)
        session = self.state.agents[W1].session.session_id
        self.command(C.TerminalOpen, W1)
        self.assertIn(W1, self.state.terminals)
        self.cli(MANAGER).script(tell(W1, "First held instruction.") + QUIET,
                                 tell(W1, "Second held instruction.") + QUIET)
        self.assign("First assignment.")
        self.assign("Second assignment.")
        self.assertFalse(self.incoming(W1, body="held instruction."))
        self.assertEqual(len(self.state.waiting_for(W1)), 2)
        self.assertIn(C.HoldReason.TERMINAL, self.state.agents[W1].holds)
        self.command(C.TerminalTakeBack, W1)
        self.advance(2)
        self.advance(2)
        self.assert_received_once(W1, body="First held instruction.")
        self.assert_received_once(W1, body="Second held instruction.")
        self.assertNotIn(W1, self.state.terminals)
        self.assertNotIn(C.HoldReason.TERMINAL, self.state.agents[W1].holds)
        self.assertEqual(self.state.agents[W1].session.session_id, session)

    def test_S15_MS_10_MS_11_MS_12_MS_13_change_during_review(self):
        self.cli(MANAGER).script(
            "<score>5</score><decision>ACCEPT</decision><summary>Verified.</summary>",
            "1. [m1] Revised output\n<rubric>Updated output works</rubric>",
        )
        self.cli(CRITIC).script("Output is ready.\n<done/>")
        self.start()
        self.write_checklist(True)
        self.assign()
        self.wait_for(lambda: bool(self.state.open_gates()), "milestone approval")
        review = next(g for g in self.state.open_gates() if g.kind == C.GateKind.MILESTONE)
        old = self.state.milestone
        self.command(C.ChangeMilestones, text="Revise the output requirement.")
        self.wait_for(lambda: any(g.kind == C.GateKind.MILESTONE_CHANGE for g in self.state.open_gates()),
                      "milestone change approval")
        change = next(g for g in self.state.open_gates() if g.kind == C.GateKind.MILESTONE_CHANGE)
        self.assertEqual(self.state.milestone.title, old.title)
        self.command(C.GateAnswer, gate_id=change.id, approve=True)
        self.advance(2)
        self.assert_received_once(MANAGER, key=C.TextKey.MILESTONE_CHANGE_REQUEST)
        self.assertTrue(self.state.gates[review.id].withdrawn)
        self.assertEqual(self.state.milestone.id, old.id)
        self.assertEqual(self.state.milestone.title, "Revised output")
        self.assertEqual(self.state.milestone.checklist_path, old.checklist_path)

    def test_S15_MS_14_finished_run_accepts_an_added_milestone(self):
        self.cli(MANAGER).script("1. [m1] Finished output\n2. Publish output\n   Publish the sample.")
        self.start(milestone(status="done", title="Finished output", ended=1000), finished=True)
        self.command(C.ChangeMilestones, text="Add publication.")
        self.wait_for(lambda: bool(self.state.open_gates()), "approval for added milestone")
        gate, = self.state.open_gates()
        self.assertEqual(gate.kind, C.GateKind.MILESTONE_CHANGE)
        self.command(C.GateAnswer, gate_id=gate.id, approve=True)
        self.advance(2)
        self.assert_received_once(MANAGER, key=C.TextKey.MILESTONE_CHANGE_REQUEST)
        self.assertFalse(self.state.finished)
        self.assertEqual(self.state.milestones[0].status, C.MilestoneStatus.DONE)
        self.assertEqual(self.state.milestone.id, "m2")

    def test_S15_MS_14_UI_6_reopen_saved_completed_run(self):
        self.start(milestone(status="done", ended=1000, checklist_path=str(self.checklist)), finished=True)
        self.chat(MANAGER, "Leave the session open.")
        self.advance(2)
        session = self.state.manager.session.session_id
        self.restart()
        self.command(C.ReopenMilestone, milestone_id="m1")
        self.advance(2)
        self.assert_received_once(MANAGER, body="Leave the session open.")
        self.assertEqual(self.state.manager.session.session_id, session)
        self.assertFalse(self.state.finished)
        self.assertEqual(self.state.milestone.id, "m1")

    def test_S18_GATE_1_GATE_2_ASSUMPTION_2_night_records_choice_without_holding(self):
        self.cli(MANAGER).script(QUESTION + "\nI recommend B) Blue.\n" + tell(CRITIC, "Use the blue sample."))
        self.start()
        self.command(C.SetNight, on=True)
        self.chat(MANAGER, "Choose a sample.")
        self.advance(2)
        self.advance(2)
        self.assert_received_once(CRITIC, body="Use the blue sample.")
        self.assertTrue(self.state.night)
        self.assertFalse(self.state.open_gates())
        self.assertFalse(self.state.paused)
        register = self.path / "decisions.md"
        self.assertTrue(register.is_file(), "night decision was not saved")
        self.assertIn("Blue", register.read_text())

    def test_REC_9_ResumeAgents_reopens_the_saved_session_idle(self):
        worker = self.cli(W1).script(Reply("First pass running.", ends=False), "Follow-up.")
        self.cli(MANAGER).script(tell(W1, "Begin.") + QUIET)
        self.start()
        self.assign()
        self.advance(2)
        session = self.state.agents[W1].session.session_id
        self.assertEqual(self.state.agents[W1].status, C.AgentStatus.WRITING)
        self.assertTrue(self.engine.submit(C.StopAgents(at=self.clock.now(), id="stop-1"))["ok"])
        self.advance(2)
        self.assertTrue(self.state.agents[W1].stopped_by_user)
        self.assertTrue(self.engine.submit(C.ResumeAgents(at=self.clock.now(), id="resume-1"))["ok"])
        self.advance(2)
        self.assertFalse(self.state.agents[W1].stopped_by_user)
        self.assertEqual((self.state.agents[W1].session.session_id, self.state.agents[W1].status),
                         (session, C.AgentStatus.IDLE))
        self.assertEqual(len(worker.starts), 2)
        self.assertEqual(worker.starts[-1][1].session_id, session)
        self.assertEqual(self.messages(W1, key=C.TextKey.RESTART_CONTINUE), [])
        self.assertTrue(self.state.agents[W1].resume_idle)
        # Start, unlike Resume, lets the unfinished turn go on
        self.assertTrue(self.engine.submit(C.StopAgents(at=self.clock.now(), id="stop-2"))["ok"])
        self.advance(2)
        self.assertTrue(self.engine.submit(C.StartAgents(at=self.clock.now(), id="start-2"))["ok"])
        self.advance(2)
        self.assertEqual(len(self.incoming(W1, key=C.TextKey.RESTART_CONTINUE)), 1)
        self.assertEqual(len(worker.starts), 3)
        self.assertFalse(self.state.agents[W1].resume_idle)
