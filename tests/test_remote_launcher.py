"""Real local subprocesses exercise the same supervisor sent over SSH; no training is launched."""
import base64
import contextlib
import io
import json
import os
from pathlib import Path
import shlex
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from orch import remote_job as L
from orch.cli import build_parser
from orch.runtime import remote_jobs as R, supervisor, texts
from orch.runtime.engine import Engine
from rt_helpers import *
from test_rt_b_store import Base


class TestSupervisor(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def bootstrap(self, command, directory=None):
        directory = directory or self.root / 'job with spaces;$(false)'
        argv = L.launch_argv('H20', str(directory), 'a' * 32, str(self.root), command)
        remote = shlex.split(argv[-1])
        self.assertEqual(remote[0:2], ['python3', '-c'])
        proc = subprocess.run([sys.executable, *remote[1:]], capture_output=True, text=True, timeout=5)
        return directory, proc

    def receipt(self, directory):
        end = time.monotonic() + 5
        while time.monotonic() < end:
            path = directory / 'receipt.json'
            if path.exists():
                return json.loads(path.read_text())
            time.sleep(0.02)
        self.fail('supervisor did not write completion')

    def test_bootstrap_detaches_and_preserves_arguments_cwd_logs_and_exit(self):
        sentinel = "hello ' \" $HOME $(touch BAD)\n中文"
        code = 'import os,sys,time; time.sleep(.3); print(os.getcwd()); print(sys.argv[1]); sys.exit(9)'
        directory, proc = self.bootstrap([sys.executable, '-c', code, sentinel])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertFalse((directory / 'receipt.json').exists())
        launch = json.loads(proc.stdout)
        self.assertEqual(launch['receipt'], str(directory / 'receipt.json'))
        result = self.receipt(directory)
        self.assertEqual(result['returncode'], 9)
        self.assertEqual(result['job_token'], 'a' * 32)
        self.assertIn(str(self.root), (directory / 'output.log').read_text())
        self.assertIn(sentinel, (directory / 'output.log').read_text())
        self.assertFalse((self.root / 'BAD').exists())
        self.assertEqual(list(directory.glob('.receipt-*')), [])
        # Replaying the same token/directory never launches another command.
        _, again = self.bootstrap([sys.executable, '-c', 'raise SystemExit(0)'], directory)
        self.assertNotEqual(again.returncode, 0)
        self.assertEqual(json.loads((directory / 'receipt.json').read_text()), result)

    def test_exec_or_cwd_failure_still_writes_failure_receipt(self):
        directory, proc = self.bootstrap(['/no/such/executable'])
        self.assertEqual(proc.returncode, 0)
        self.assertEqual(self.receipt(directory)['returncode'], 127)
        self.assertIn('could not start', (directory / 'output.log').read_text())

    def test_signal_waits_for_command_cleanup_before_writing_receipt(self):
        code = ("import signal,time,pathlib,sys; "
                "signal.signal(signal.SIGTERM,lambda *_:(pathlib.Path('cleaned').write_text('yes'),sys.exit(7))); "
                "pathlib.Path('ready').write_text('yes'); time.sleep(30)")
        directory, proc = self.bootstrap([sys.executable, '-c', code])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        pid = json.loads(proc.stdout)['pid']
        end = time.monotonic() + 4
        while not (self.root / 'ready').exists() and time.monotonic() < end:
            time.sleep(0.02)
        self.assertTrue((self.root / 'ready').exists())
        os.kill(pid, signal.SIGTERM)
        self.assertEqual(self.receipt(directory)['returncode'], 7)
        self.assertEqual((self.root / 'cleaned').read_text(), 'yes')


class TestRegistration(Base):
    def test_launcher_file_registration_supervisor_receipt_and_normal_worker_notification(self):
        now = time.time()
        clock = FakeClock(now)
        cli = MockCLI(clock, 'worker-1')
        worker = agent('worker-1', proc=None, choice=Choice('mock'),
                       caps=replace(ALL_CAPS, wakes_itself=False))
        snap = snapshot(workers=0, now=now, agents={worker.id: worker}, run=RunInfo(run_dir=str(self.dir)))
        snap.agents = {worker.id: worker}
        e = Engine(self.dir, clock, {'mock': lambda: MockAdapter(clock, cli)},
                   {'list_models': False}, [supervisor.module()])
        e.start(snap)
        self.addCleanup(e.close)
        original_run = subprocess.run

        def ssh_on_this_machine(argv, **kw):
            # Exercise the real bootstrap and child, substituting only the SSH transport.
            registered = list(e.store.snapshot().jobs.values())
            self.assertEqual(len(registered), 1)
            self.assertTrue(registered[0].receipt.detached)
            remote = shlex.split(argv[-1])
            return original_run([sys.executable, *remote[1:]], **kw)

        def read_on_this_machine(ref, at):
            path = Path(ref.path)
            if not path.exists():
                return replace(ref, checked_at=at, status='waiting')
            return R.validate(ref, json.loads(path.read_text()), at)

        results = []
        argv = ['--run-dir', str(self.dir), '--agent', 'worker-1', '--host', 'H20',
                '--cwd', str(self.tmp), '--receipt-dir', str(self.tmp / 'receipts'),
                '--description', '运行一次并通知 worker', '--', sys.executable, '-c', 'print("done"); raise SystemExit(3)']
        with patch.object(L.subprocess, 'run', side_effect=ssh_on_this_machine), \
             patch.object(R, 'check', side_effect=read_on_this_machine), contextlib.redirect_stdout(io.StringIO()):
            thread = threading.Thread(target=lambda: results.append(L.main(argv)))
            thread.start()
            end = time.monotonic() + 5
            while thread.is_alive() and time.monotonic() < end:
                e.step()
                time.sleep(.02)
            thread.join(timeout=1)
            self.assertFalse(thread.is_alive())
            self.assertEqual(results, [0])
            registered = next(iter(e.store.snapshot().jobs.values()))
            end = time.monotonic() + 3
            while not Path(registered.receipt.path).exists() and time.monotonic() < end:
                time.sleep(.02)
            self.assertTrue(Path(registered.receipt.path).exists())
            clock.advance(R.CHECK_INTERVAL + 1)
            e._check_receipts()
            for future in list(e._receipt_inflight.values()):
                future.result(timeout=2)
            e._check_receipts()
            e.step()
            finished = e.store.snapshot().jobs[registered.id]
            self.assertEqual((finished.state, finished.exit_code), (JobState.ENDED, 3))
            notices = [m for m in e.store.snapshot().messages.values() if m.key == TextKey.JOB_WAKEUP]
            self.assertEqual(len(notices), 1)
            self.assertEqual(notices[0].recipient, 'worker-1')
            clock.advance(R.CHECK_INTERVAL + 1)
            e.step()
            self.assertEqual(len([m for m in e.store.snapshot().messages.values()
                                 if m.key == TextKey.JOB_WAKEUP]), 1)

    def test_registered_detached_job_is_not_lost_in_native_cli_and_survives_restart(self):
        self.make()
        ref = replace(R.reference('H20', '/run/receipt.json', 'a' * 32), detached=True)
        j = job('worker-1/remote-' + 'a' * 32, receipt=ref)
        self.act(AddRemoteJob(j))
        self.reopen()
        snap = self.store.snapshot()
        saved = snap.jobs[j.id]
        self.assertTrue(saved.receipt.detached)
        self.assertFalse(saved.receipt.transport_running)
        for dashboard in (True, False):
            public = public_state(snap, dashboard=dashboard)["jobs"][j.id]
            self.assertNotIn("receipt", public)
            self.assertEqual(public["receipt_status"], "pending")
        self.act(SetJobReceipt(j.id, R.reference('H20', '/run/receipt.json', 'a' * 32)))
        self.assertTrue(self.store.snapshot().jobs[j.id].receipt.detached)
        acts = decide(supervisor.module(), snap, JobsChecked('worker-1', T0, 'check', ()))
        assert_none(self, acts, MarkLost)
        done = R.validate(ref, {'job_token': ref.token, 'returncode': 0, 'finished': T0}, T0)
        self.fact(JobReceiptChecked, job_id=j.id, receipt=done)
        self.assertEqual(self.store.snapshot().jobs[j.id].state, JobState.ENDED)
        # A native self-waking CLI did not see this external job's completion.
        # An unrelated turn must not silently count as delivery of its result.
        self.fact(TurnStarted)
        self.assertFalse(self.store.snapshot().jobs[j.id].woke)

    def test_engine_registration_is_validated_and_idempotent(self):
        e = Engine(self.dir, self.clock, {}, {'list_models': False}, [])
        snap = snapshot(agent('worker-1', proc=None), workers=0)
        e.start(snap)
        self.addCleanup(e.close)
        command = RegisterRemoteJob('worker-1', T0, 'register-one', host='H20', path='/run/r.json',
                                    token='b' * 32, description='训练一次并记录结果', command='python train.py')
        first = e.submit(command)
        self.assertTrue(first['ok'], first)
        self.assertEqual(e.submit(command), first)
        state = e.store.snapshot()
        self.assertEqual(len(state.jobs), 1)
        j = state.jobs[first['data']['job_id']]
        self.assertEqual(j.description, command.description)
        self.assertTrue(j.receipt.detached)
        for bad in (replace(command, id='bad-host', host='-oCommand=bad'),
                    replace(command, id='bad-worker', agent='critic'),
                    replace(command, id='duplicate'),
                    replace(command, id='bad-token', token='not-a-token')):
            self.assertFalse(e.submit(bad)['ok'])


class TestLauncherCLI(unittest.TestCase):
    def args(self, root):
        return build_parser().parse_args(['remote-job', '--run-dir', str(root), '--agent', 'worker-1',
            '--host', 'H20', '--cwd', '/data/work', '--receipt-dir', '/data/orch-jobs',
            '--description', '运行训练并保留日志', '--', 'python', 'train.py', '--steps', '1'])

    def test_registration_precedes_ssh_and_failed_registration_never_launches(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'state.json').write_text('{}')
            args = self.args(root)
            with patch.object(L, 'register', side_effect=ValueError('worker is closed')), \
                 patch.object(L.subprocess, 'run') as ssh, contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(args.func(args), 2)
                ssh.assert_not_called()
            order = []

            def registered(run, command):
                order.append('registered')
                self.assertEqual(command.description, args.description)
                self.assertEqual(command.command, 'cd /data/work && python train.py --steps 1')
                return {'job_id': 'worker-1/remote-' + command.token}

            def launch(argv, **kw):
                self.assertEqual(order, ['registered'])
                data = json.loads(base64.b64decode(shlex.split(argv[-1])[-1]))
                self.assertEqual(data['command'], ['python', 'train.py', '--steps', '1'])
                return subprocess.CompletedProcess(argv, 0, json.dumps({'job_token': data['token'], 'pid': 123,
                    'receipt': data['directory'] + '/receipt.json'}), '')

            with patch.object(L, 'register', side_effect=registered), \
                 patch.object(L.subprocess, 'run', side_effect=launch) as ssh, contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(args.func(args), 0)
                ssh.assert_called_once()
            record = json.loads(next((root / 'remote-launches').glob('*.json')).read_text())
            self.assertEqual(record['status'], 'launched')

    def test_ambiguous_ssh_failure_is_recorded_without_retry_or_fake_completion(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'state.json').write_text('{}')
            with patch.object(L, 'register', return_value={'job_id': 'worker-1/remote-one'}), \
                 patch.object(L.subprocess, 'run', side_effect=subprocess.TimeoutExpired('ssh', 15)) as ssh, \
                 contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(self.args(root).func(self.args(root)), 1)
                ssh.assert_called_once()
            record = json.loads(next((root / 'remote-launches').glob('*.json')).read_text())
            self.assertEqual(record['status'], 'launch_unconfirmed')
            self.assertNotIn('returncode', record)

    def test_main_prompt_and_every_round_reminder_use_exact_worker_and_run(self):
        snap = snapshot()
        snap.file_backed = True
        snap.run.run_dir = '/tmp/run with spaces'
        prompt = texts.system_prompt(snap, 'worker-1')
        reminder = texts.render(snap, message('reminder', 'worker-1')).text
        self.assertIn('remote_job.py', prompt)
        self.assertIn('each turn\'s reminder', prompt)
        self.assertIn('--agent worker-1', reminder)
        self.assertIn("--run-dir '/tmp/run with spaces'", reminder)
        self.assertIn('remote_job.py', reminder)
        self.assertIn('do not start a duplicate', reminder)
