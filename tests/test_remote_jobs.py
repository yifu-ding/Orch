"""Remote completion is independent of a hung SSH command and wakes a worker exactly once."""
import json
import shlex
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from rt_helpers import *
from rt_e2e_helpers import RuntimeCase, W1, Reply as CLIReply
from orch.runtime import remote_jobs as R, supervisor, texts
from orch.runtime.engine import Engine
from test_rt_b_store import Base


def completed(ref, now=T0, code=0):
    return R.validate(ref, {"job_token": ref.token, "returncode": code, "finished": now - 1}, now)


class TestReceiptValidation(unittest.TestCase):
    def test_explicit_marker_is_found_inside_codex_wrapper_after_preparation(self):
        inner = ('mkdir -p logs\n# job-receipt: '
                 '{"host":"H20","path":"/run/receipt.json","token":"unique-1"}\nssh H20 python train.py')
        ref = R.from_command('/bin/zsh -lc ' + shlex.quote(inner))
        self.assertEqual(R.binding(ref), ('H20', '/run/receipt.json', 'unique-1', 0))
        self.assertIsNone(R.from_command('ssh H20 python /some/path/run.py'))
        self.assertIsNone(R.from_command('# job-receipt: {"host":"H20","path":"/old.json"}'))

    def test_only_matching_terminal_receipts_complete_a_job(self):
        ref = R.reference('H20', '/run/receipt.json', 'unique-1')
        for code in (0, 1, -9):
            self.assertEqual(completed(ref, code=code).exit_code, code)
        valid = {'job_token': 'unique-1', 'returncode': 0, 'finished': T0 - 1}
        for changed in ({'job_token': 'old'}, {'returncode': None}, {'returncode': True},
                        {'finished': float('nan')}, {'finished': T0 + 400}, {'status': 'running'},
                        {'exit_code': 3}):
            with self.subTest(changed=changed):
                self.assertEqual(R.validate(ref, {**valid, **changed}, T0).status, 'invalid')
        old = R.reference('H20', '/run/old.json', started_after=T0 - 10)
        self.assertEqual(R.validate(old, {'returncode': 0, 'finished': T0 - 20}, T0).status, 'invalid')
        self.assertEqual(R.validate(old, {'returncode': 1, 'finished': T0 - 1}, T0).status, 'completed')

    def test_readonly_ssh_probe_is_bounded_and_quotes_paths(self):
        ref = R.reference('H20', "/run/with space/$(touch bad).json", 'unique-1')
        payload = {'found': True, 'data': {'job_token': ref.token, 'exit_code': 0, 'finished': T0 - 1}}
        with patch.object(R.subprocess, 'run', return_value=SimpleNamespace(
                returncode=0, stdout=json.dumps(payload), stderr='')) as run:
            result = R.check(ref, T0)
        self.assertEqual(result.status, 'completed')
        args = run.call_args.args[0]
        self.assertEqual(shlex.split(args[-1])[-1], ref.path)
        self.assertEqual(run.call_args.kwargs['timeout'], R.CHECK_TIMEOUT)
        self.assertNotIn('shell', run.call_args.kwargs)
        self.assertIn('BatchMode=yes', args)
        for host in ('-oProxyCommand=bad', 'H20; touch bad', 'H20\nother'):
            with self.assertRaises(ValueError):
                R.reference(host, '/run/r.json', 'id')

    def test_missing_malformed_or_unreachable_is_not_completion(self):
        ref = R.reference('H20', '/run/r.json', 'id')
        for payload, status in (({'found': False}, 'waiting'), ({'invalid': 'ValueError'}, 'invalid'),
                                ({'found': True, 'data': {}}, 'invalid')):
            with patch.object(R.subprocess, 'run', return_value=SimpleNamespace(
                    returncode=0, stdout=json.dumps(payload), stderr='')):
                self.assertEqual(R.check(ref, T0).status, status)
        with patch.object(R.subprocess, 'run', side_effect=subprocess.TimeoutExpired('ssh', 8)):
            self.assertEqual(R.check(ref, T0).status, 'unreachable')

    def test_old_jobs_and_new_receipts_roundtrip(self):
        self.assertIsNone(from_dict(Job, {'id': 'w/old'}).receipt)
        original = job('worker-1/j1', receipt=R.reference('H20', '/run/r.json', 'id'))
        self.assertEqual(from_dict(Job, to_dict(original)), original)

    def test_remote_reader_returns_only_completion_fields_and_rejects_partial_files(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'receipt.json'
            for contents in ('{"returncode":', 'x' * 17000):
                path.write_text(contents)
                result = subprocess.run([sys.executable, '-c', R._READ_RECEIPT, str(path)],
                                        capture_output=True, text=True, check=True)
                self.assertIn('invalid', json.loads(result.stdout))
            path.write_text(json.dumps({'returncode': 0, 'finished': T0, 'job_token': 'id',
                                        'unrelated_secret': 'must not be returned'}))
            result = subprocess.run([sys.executable, '-c', R._READ_RECEIPT, str(path)],
                                    capture_output=True, text=True, check=True)
            self.assertNotIn('secret', result.stdout)
            self.assertEqual(json.loads(result.stdout)['data']['returncode'], 0)


class TestRemoteCompletionStore(Base):
    def test_finished_remote_job_wakes_despite_still_running_ssh_and_survives_restart(self):
        ref = R.reference('H20', '/run/receipt.json', 'id')
        self.make(job('worker-1/j1', started=T0 - 30, command='ssh H20 train', receipt=ref))
        self.fact(JobsChecked, jobs=(job('worker-1/j1', command='ssh H20 train'),))
        self.do(self.ev(JobReceiptChecked, '', job_id='worker-1/j1', receipt=completed(ref)))
        remote = self.s.jobs['worker-1/j1']
        self.assertEqual((remote.state, remote.exit_code, remote.receipt.transport_running), ('ended', 0, True))
        wake = find(decide(supervisor.module(), self.s, tick(self.s)), WakeWorker)
        self.assertEqual(len(wake), 1)  # Claude's native wakeup grace does not delay a verified remote result
        rendered = texts.words(wake[0].message.text, self.s)
        self.assertIn('local SSH command is still listed', rendered)
        self.act(wake[0])
        self.fact(JobsChecked, jobs=(job('worker-1/j1', command='ssh H20 train'),))
        self.reopen()
        self.assertEqual(self.s.jobs['worker-1/j1'].state, 'ended')
        self.assertEqual(find(decide(supervisor.module(), self.s, tick(self.s)), WakeWorker), [])
        # A network error finally closing the transport does not turn successful training into a failure.
        self.fact(JobEnded, job_id='worker-1/j1', exit_code=255)
        self.assertEqual(self.s.jobs['worker-1/j1'].exit_code, 0)
        self.assertFalse(self.s.jobs['worker-1/j1'].receipt.transport_running)

    def test_stale_probe_result_cannot_complete_a_rebound_job(self):
        old = R.reference('H20', '/run/old.json', 'old')
        new = R.reference('H20', '/run/new.json', 'new')
        self.make(job('worker-1/j1', receipt=old))
        self.act(SetJobReceipt('worker-1/j1', new))
        self.do(self.ev(JobReceiptChecked, '', job_id='worker-1/j1', receipt=completed(old)))
        self.assertEqual(self.s.jobs['worker-1/j1'].state, 'running')
        self.assertEqual(self.s.jobs['worker-1/j1'].receipt.token, 'new')

    def test_failure_is_a_completed_job_with_failure_code_and_never_an_agent_failure(self):
        ref = R.reference('H20', '/run/r.json', 'id')
        self.make(job('worker-1/j1', receipt=ref))
        unavailable = replace(ref, status='unreachable', checked_at=T0, error='timeout')
        self.do(self.ev(JobReceiptChecked, '', job_id='worker-1/j1', receipt=unavailable))
        self.assertEqual(self.s.jobs['worker-1/j1'].state, 'running')
        self.do(self.ev(JobReceiptChecked, '', job_id='worker-1/j1', receipt=completed(ref, code=1)))
        self.assertEqual(self.s.jobs['worker-1/j1'].exit_code, 1)
        self.assertFalse(self.a().failed_why)

    def test_command_marker_registers_receipt_and_poll_fills_old_missing_metadata(self):
        command = '# job-receipt: {"host":"H20","path":"/run/r.json","token":"id"}\nssh H20 run'
        self.make(job('worker-1/j1', command=command))
        self.fact(JobsChecked, jobs=(job('worker-1/j1', command=command),))
        self.assertEqual(self.s.jobs['worker-1/j1'].receipt.token, 'id')

    def test_restart_after_receipt_before_wakeup_keeps_the_notification_due(self):
        ref = R.reference('H20', '/run/r.json', 'id')
        self.make(job('worker-1/j1', receipt=ref))
        self.do(self.ev(JobReceiptChecked, '', job_id='worker-1/j1', receipt=completed(ref)))
        self.reopen()
        wakes = find(decide(supervisor.module(), self.s, tick(self.s)), WakeWorker)
        self.assertEqual(len(wakes), 1)
        self.assertEqual(wakes[0].job_ids, ('worker-1/j1',))


class TestReceiptEngine(unittest.TestCase):
    def test_slow_remote_probe_does_not_block_engine_and_result_goes_through_normal_wakeup(self):
        with tempfile.TemporaryDirectory() as folder:
            clock = FakeClock(T0)
            cli = MockCLI(clock, 'worker-1')
            factory = lambda: MockAdapter(clock, cli)
            worker = agent('worker-1', proc=None, choice=Choice('mock'),
                           caps=replace(ALL_CAPS, wakes_itself=False))
            ref = R.reference('H20', '/run/r.json', 'id')
            snap = snapshot(workers=0, agents={worker.id: worker}, run=RunInfo(run_dir=folder),
                            jobs={'worker-1/j1': job('worker-1/j1', receipt=ref)})
            snap.agents = {worker.id: worker}
            engine = Engine(Path(folder), clock, {'mock': factory}, {'list_models': False}, [supervisor.module()])
            engine.start(snap)
            entered, release = threading.Event(), threading.Event()

            def slow(expected, now):
                entered.set()
                release.wait(3)
                return completed(expected, now)

            try:
                with patch.object(R, 'check', side_effect=slow) as check:
                    engine._check_receipts()
                    self.assertTrue(entered.wait(1))
                    before = time.monotonic()
                    engine.step()
                    self.assertLess(time.monotonic() - before, 0.5)
                    self.assertEqual(check.call_count, 1)
                    release.set()
                    engine._receipt_inflight['worker-1/j1'].result(timeout=2)
                    engine._check_receipts()
                    self.assertEqual(engine.store.snapshot().jobs['worker-1/j1'].state, 'ended')
                    clock.advance(5)
                    engine.step()
                    messages = engine.store.snapshot().messages.values()
                    self.assertEqual(len([m for m in messages if m.key == TextKey.JOB_WAKEUP]), 1)
            finally:
                release.set()
                engine.close()


class TestHandoff(RuntimeCase):
    def test_v1_busy_worker_reconnects_and_detached_completion_wakes_once(self):
        cli = self.cli(W1).script(CLIReply("Working.", after=15), "Result checked.")
        self.start()
        self.chat(W1, "Keep monitoring.")
        self.advance()
        self.assertEqual(self.state.agents[W1].status, AgentStatus.WRITING)
        sid = self.state.agents[W1].session.session_id
        self.engine.close()
        path = self.path / "run/state.json"
        data = json.loads(path.read_text())
        data["runtime_version"] = 1
        data["runtime"].pop("v2_migrated", None)
        ref = replace(R.reference("local", "/run/result", "sample"), detached=True, checked_at=self.clock.now())
        known = job("worker-1/remote-sample", receipt=ref, started=self.clock.now())
        data["runtime"]["snap"]["jobs"][known.id] = to_dict(known)
        path.write_text(json.dumps(data))
        with patch.object(R, "check", side_effect=AssertionError("unexpected probe")):
            self.start(resume=True)
            self.assertTrue(self.state.file_backed)
            self.assertEqual(len(cli.starts), 1)
            self.advance(16)
            self.assertEqual(self.state.jobs[known.id].state, JobState.RUNNING)
            self.engine._receipt_results.put((known.id, completed(ref, self.clock.now())))
            self.advance(2)
            self.advance(3)
            self.assert_received_once(W1, body="Keep monitoring.")
            self.assert_received_once(W1, key=TextKey.JOB_WAKEUP)
            self.assertEqual(self.state.agents[W1].session.session_id, sid)
            self.assertTrue(self.state.jobs[known.id].woke)
            self.restart()
            self.advance(3)
            self.assert_received_once(W1, key=TextKey.JOB_WAKEUP)
