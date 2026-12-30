import os
import subprocess
import time
import unittest
from dataclasses import replace
from unittest.mock import Mock, patch

from rt_e2e_helpers import CRITIC, BACKUP, C, CLAUDE, LEAD, QUIET, W1, Reply, RuntimeCase, tell


class PowerLoss(BaseException):
    pass


class TestRestart(RuntimeCase):
    def test_cli_crash_resumes_original_session_before_any_backup(self):
        self.add_agent(W1, backups=(BACKUP,))
        self.settings.retries = 1
        worker = self.cli(W1).script("Ready.", Reply(exit=134), "Finished after resuming.")
        self.start()
        self.chat(W1, "Establish session.")
        self.advance(2)
        sid = worker.session_id
        self.chat(W1, "Continue the existing assignment.")
        self.wait_for(lambda: len(worker.starts) == 2 and self.state.agents[W1].retry is None, "original session resumed")
        self.assertEqual(worker.starts[-1][1].session_id, sid)
        self.assertEqual(self.state.agents[W1].choice, CLAUDE)
        self.assertEqual(worker.session_id, sid)
        self.assert_received_once(W1, body="Continue the existing assignment.")
        self.assert_received_once(W1, key=C.TextKey.RETRY_CONTINUE)
        self.assertFalse(self.smoke)

    @unittest.skipUnless(hasattr(os, "WNOWAIT") and hasattr(os, "waitid"), "requires observing an unreaped exit")
    def test_reconnected_adapters_recognize_an_unreaped_process_exit(self):
        from orch.runtime.adapters import agy, codex, opencode
        from orch.runtime.adapters.base import running_process_start

        with subprocess.Popen(["sleep", "60"]) as child:
            try:
                stamp = running_process_start(child.pid)
                started = opencode._start_time(child.pid)
                codex_cli = codex.CodexAdapter(self.clock)
                opencode_cli = opencode.OpenCodeAdapter(self.clock)

                def alive():
                    return (agy._alive(child.pid, stamp), codex_cli._alive(child.pid, epoch=started),
                            opencode_cli._live(child.pid, started))

                self.assertEqual(alive(), (True, True, True))
                child.terminate()
                os.waitid(os.P_PID, child.pid, os.WEXITED | os.WNOWAIT)
                self.assertEqual(alive(), (False, False, False))
            finally:
                child.kill()

    def test_recorded_exit_with_current_dead_claude_attachment(self):
        from orch.runtime.adapters.claude import ClaudeAdapter
        self.start()
        self.chat(W1, "Establish session.")
        self.advance(2)
        proc = self.state.agents[W1].proc
        ev = C.ProcessExited(W1, self.clock.now(), proc.stream, uid=f"exit:{proc.pid}", exit_code=134)
        adapter = Mock(spec=ClaudeAdapter)
        adapter.proc, adapter.exited = proc, True
        adapter.events.return_value = [ev]
        self.engine.adapters[W1] = adapter
        uid = f"reconcile/{proc.started}/{ev.uid}"
        self.engine.store._keys.update([ev.key, replace(ev, uid=uid).key, replace(ev, uid=uid + "/1").key])
        self.engine._drain(W1, adapter)
        self.assertIsNone(self.state.agents[W1].proc)
        self.assertTrue(self.state.agents[W1].retry.cli_resume)
        adapter.detach.assert_called_once()

    def test_resume_dead_claude_with_recorded_exit_and_queued_review(self):
        self.check_recorded_exit("claude")

    def test_resume_dead_codex_with_recorded_exit_and_queued_review(self):
        self.check_recorded_exit("codex")

    def test_resume_dead_agy_with_recorded_exit_and_queued_review(self):
        self.check_recorded_exit("agy")

    def test_resume_dead_opencode_with_recorded_exit_and_queued_review(self):
        self.check_recorded_exit("opencode")

    def test_resume_dead_qoder_with_recorded_exit_and_queued_review(self):
        self.check_recorded_exit("qoder")

    def test_resume_dead_qwen_with_recorded_exit_and_queued_review(self):
        self.check_recorded_exit("qwen")

    def check_recorded_exit(self, backend):
        from orch.runtime.adapters import make

        # Keep the manager on a separate backend so only the critic uses the recovery fixture.
        self.add_agent(LEAD, choice=replace(CLAUDE, backend="mock"))
        self.add_agent(CRITIC, choice=replace(BACKUP, backend=backend))
        critic = self.cli(CRITIC, backend).script(Reply("Checking.", jobs=["browser"]))
        self.start()
        self.chat(CRITIC, "Check the first revision.")
        self.advance(2)
        sid = critic.session_id
        saved = self.state.agents[CRITIC].proc
        directory = self.path / CRITIC
        directory.mkdir()
        proc = replace(saved, pid=2**30, endpoint=str(directory / "in"), output_file=str(directory / saved.stream))
        # Recreate the saved run: the exit was recorded, but the old attachment and job survived.
        self.engine._event(C.ProcessExited(CRITIC, self.clock.now(), proc.stream, uid=f"exit:{proc.pid}", asked=True))
        self.engine.store.set_proc(CRITIC, proc)
        critic.refuse_sends()
        self.chat(CRITIC, "Review the updated viewer.")
        self.engine.close()
        critic.exit()
        critic.flush()

        reconnect = make(backend, self.clock)
        factory = self.factories[backend]
        self.factories[backend] = Mock(side_effect=[reconnect, factory()])
        self.start(resume=True)
        self.wait_for(lambda: len(critic.starts) == 2 and self.state.agents[CRITIC].retry is None,
                      "critic resumed after its daemon disappeared")

        self.assertEqual(critic.starts[-1][1].session_id, sid)
        self.assertEqual(self.state.jobs[f"{CRITIC}/browser"].state, C.JobState.LOST)
        self.assert_received_once(CRITIC, body="Review the updated viewer.", backend=backend)

    def test_dead_cli_before_input_resumes_and_delivers_that_message_once(self):
        from orch.runtime.adapters.base import ProcessNotRunning
        self.add_agent(W1, backups=(BACKUP,))
        worker = self.cli(W1)
        self.start()
        self.chat(W1, "Establish session.")
        self.advance(2)
        sid = worker.session_id
        def die_before_write(*args):
            worker.exit(134)
            worker.flush()
            raise ProcessNotRunning("the CLI is not running")
        with patch.object(worker.owner, "send", side_effect=die_before_write):
            self.chat(W1, "Run it once.")
        a = self.state.agents[W1]
        self.assertIsNone(a.proc)
        self.assertTrue(a.retry.cli_resume)
        self.restart()
        self.wait_for(lambda: self.state.agents[W1].retry is None, "pending input completed")
        self.assertEqual((len(worker.starts), worker.session_id), (2, sid))
        self.assert_received_once(W1, body="Run it once.")
        self.assertFalse(self.messages(W1, key=C.TextKey.RETRY_CONTINUE))
        self.assertFalse(self.smoke)

    def run_send_crash(self, already_received):
        worker = self.cli(W1).script("Finished the write.")
        self.start()
        # Open the process first so this failure injection targets only the test message.
        self.chat(W1, "Open session.")
        self.advance(2)
        adapter = worker.owner
        original_send = adapter.send

        def crash(message_id, text):
            if already_received:
                original_send(message_id, text)
                worker.flush()
            raise PowerLoss

        with patch.object(adapter, "send", side_effect=crash):
            with self.assertRaises(PowerLoss):
                self.chat(W1, "Persist this write.")
        pending, = self.messages(W1, body="Persist this write.")
        self.assertEqual(worker.received.count(pending.id), int(already_received))
        self.restart()
        self.advance(2)
        self.advance(2)
        recovered = self.assert_received_once(W1, body="Persist this write.")
        self.assertEqual(recovered.id, pending.id)

    def test_S08_MSG_6_REC_8_crash_before_cli_input(self):
        self.run_send_crash(False)

    def test_S08_MSG_6_REC_8_crash_after_cli_input(self):
        self.run_send_crash(True)

    def test_S09_REC_7_REC_9_reconnect_during_work(self):
        self.cli(LEAD).script(tell(W1, "Prepare results.") + QUIET)
        worker = self.cli(W1).script(Reply("First pass running.", jobs=["pass"]), "Follow-up.")
        self.start()
        self.assign()
        self.advance(2)
        session = self.state.agents[W1].session.session_id
        self.engine.close()
        worker.job_end("pass", wake="First pass finished.")
        self.clock.advance(3)
        self.start(resume=True)
        self.advance(2)
        self.assert_received_once(W1, body="Prepare results.")
        self.assert_received_once(LEAD, body="First pass finished.", key=C.TextKey.WORKER_FINAL)
        self.assertEqual(self.state.agents[W1].session.session_id, session)
        self.assertEqual(len(worker.starts), 1)
        self.assertTrue(self.state.jobs[f"{W1}/pass"].woke)

    def test_S09_REC_7_REC_8_reconnect_cross_backend_backup(self):
        self.add_agent(W1, choice=BACKUP, backups=(CLAUDE,))
        self.agents[W1].choices = [CLAUDE, BACKUP]
        self.cli(LEAD).script(tell(W1, "Run on backup.") + QUIET)
        worker = self.cli(W1, "codex").script(Reply("Backup result.", after=8))
        self.start()
        self.assign()
        self.advance()
        session = self.state.agents[W1].session.session_id
        self.assertEqual(self.state.agents[W1].status, C.AgentStatus.WRITING)
        self.engine.close()
        self.clock.advance(10)
        self.start(resume=True)
        self.advance(2)
        self.assert_received_once(W1, body="Run on backup.", backend="codex")
        self.assert_received_once(LEAD, body="Backup result.", key=C.TextKey.WORKER_FINAL)
        self.assertEqual(self.state.agents[W1].session.session_id, session)
        self.assertEqual(self.state.agents[W1].choice.backend, "codex")
        self.assertEqual(len(worker.starts), 1)
        self.assertFalse(self.cli(W1).starts)

    def run_switch_crash(self, step):
        self.add_agent(W1, backups=(BACKUP,))
        self.cli(W1).script(Reply("Job running.", jobs=["switch-job"]), Reply("", ends=False),
                            "Resume the job from checkpoints.")
        self.cli(W1, "codex").script(Reply("Restarted on backup.", after=4))
        self.cli(LEAD).script(tell(W1, "Compute the matrix.") + QUIET,  # the worker's "job running" is not sent on
                              tell(W1, "Resume from the persisted checkpoint.") + QUIET)
        self.start()
        self.assign()
        self.advance()
        self.assert_received_once(W1, body="Compute the matrix.")
        self.chat(W1, "User request: preserve covariance.")
        self.advance(2)
        self.assert_received_once(W1, body="User request: preserve covariance.")
        old_session = self.state.agents[W1].session.session_id
        self.command(C.ChooseModel, W1, backup=BACKUP.name)
        self.assertEqual(self.state.agents[W1].switch.step, C.SwitchStep.PENDING)
        self.assertEqual(self.state.jobs[f"{W1}/switch-job"].state, C.JobState.RUNNING)
        if step == C.SwitchStep.PENDING:
            self.restart()
            self.command(C.ForceSwitch, W1, confirmed=True)
        else:
            original = self.engine._perform

            def cut_power(*args, **kwargs):
                switch = self.state.agents[W1].switch
                if (switch and switch.step == step) or (step == C.SwitchStep.DONE and switch is None
                                                       and self.state.agents[W1].choice == BACKUP):
                    raise PowerLoss
                return original(*args, **kwargs)

            with patch.object(self.engine, "_perform", side_effect=cut_power):
                with self.assertRaises(PowerLoss, msg=f"switch never reached {step.value}"):
                    self.command(C.ForceSwitch, W1, confirmed=True)
                    for _ in range(100):
                        time.sleep(0.025)
                        self.advance()
            self.restart()
        self.wait_for(lambda: self.state.agents[W1].switch is None
                      and self.state.agents[W1].choice == BACKUP, "successful restored forced switch", limit=130, real_io=True)
        self.advance(2)
        lookup = self.cli(W1, "codex")
        self.assertEqual(len(lookup.starts), 1)
        self.assertEqual(len(lookup.sent), len({mid for mid, _ in lookup.sent}))
        self.wait_for(lambda: any("preserve covariance" in text for _, text in lookup.sent),
                      "unfinished user request on the replacement CLI")
        self.assertEqual(set(lookup.received), {mid for mid, _ in lookup.sent})
        self.assertEqual(self.state.agents[W1].sessions[CLAUDE.session_key].session_id, old_session)
        self.assertNotEqual(self.state.jobs[f"{W1}/switch-job"].state, C.JobState.RUNNING)

    def test_S12_MOD_6_MOD_7_REC_7_restart_at_pending(self):
        self.run_switch_crash(C.SwitchStep.PENDING)

    def test_S12_MOD_6_MOD_7_REC_7_restart_at_testing(self):
        self.run_switch_crash(C.SwitchStep.TESTING)

    def test_S12_MOD_6_MOD_7_REC_7_restart_at_handover(self):
        self.run_switch_crash(C.SwitchStep.HANDOVER)

    def test_S12_MOD_6_MOD_7_REC_7_restart_at_opening(self):
        self.run_switch_crash(C.SwitchStep.OPENING)

    def test_S12_MOD_6_MOD_7_REC_7_restart_at_confirming(self):
        self.run_switch_crash(C.SwitchStep.CONFIRMING)

    def test_S12_MOD_6_MOD_7_REC_7_restart_at_done(self):
        self.run_switch_crash(C.SwitchStep.DONE)

    def test_S12_MOD_6_MOD_7_REC_7_restart_after_failed_smoke(self):
        self.add_agent(W1, backups=(BACKUP,))
        self.smoke_replies["codex"].append(Reply(error=C.ErrorClass.BILLING, after=0))
        self.cli(W1).script(Reply("Job still running.", jobs=["train"]))
        self.cli(LEAD).script(tell(W1, "Keep the job running.") + QUIET)
        self.start()
        self.assign()
        self.advance(2)
        worker = self.cli(W1)
        session = self.state.agents[W1].session.session_id
        original = self.engine._perform

        def cut_power(*args, **kwargs):
            agent = self.state.agents[W1]
            if self.smoke and agent.switch is None:
                raise PowerLoss
            return original(*args, **kwargs)

        with patch.object(self.engine, "_perform", side_effect=cut_power):
            with self.assertRaises(PowerLoss, msg="the smoke failure did not end the pending switch"):
                self.command(C.ChooseModel, W1, backup=BACKUP.name, force=True, confirmed=True)
                for _ in range(100):
                    time.sleep(0.025)
                    self.advance()
        self.restart()
        self.advance(2)
        self.assert_received_once(W1, body="Keep the job running.")
        self.assertFalse(self.cli(W1, "codex").received)
        self.assertEqual(len(worker.starts), 1)
        self.assertEqual(self.state.agents[W1].session.session_id, session)
        self.assertEqual(self.state.jobs[f"{W1}/train"].state, C.JobState.RUNNING)

    def test_refresh_mcp_unwoke_lost_job_unblocks_pending_switch(self):
        self.add_agent(W1, backups=(BACKUP,))
        self.cli(W1).script(Reply("Started.", jobs=["lost-job"]), Reply("Noted lost job."), Reply("Handover."))
        self.cli(LEAD).script(tell(W1, "Start the job.") + QUIET)
        self.start()
        self.assign()
        self.advance(2)
        job_id = f"{W1}/lost-job"
        self.assertEqual(self.state.jobs[job_id].state, C.JobState.RUNNING)
        # Job disappears while the controller is down, then controller restarts
        # and marks the surviving worker for MCP refresh while session is unconfirmed.
        self.cli(W1).job_end("lost-job", lost=True, report=False, forget=True)
        self.restart()
        self.engine._refresh_mcp.add(W1)
        self.engine.store.state.snap.agents[W1].sessions.clear()
        self.command(C.ChooseModel, W1, backup=BACKUP.name)
        self.assertEqual(self.state.agents[W1].switch.step, C.SwitchStep.PENDING)
        # Wakeup message must transmit despite _refresh_mcp + unwoke lost job + no session,
        # allowing the job to become woke and the pending switch to finish.
        self.advance(12)
        self.wait_for(lambda: self.state.agents[W1].switch is None
                      and self.state.agents[W1].choice == BACKUP,
                      "pending switch to complete after lost-job wakeup", limit=130, real_io=True)
        self.assertTrue(self.state.jobs[job_id].woke)
