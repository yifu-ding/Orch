import os
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from orch.runtime import connection_probe as probe, contracts as C


class TestConnectionProbe(unittest.TestCase):
    def spec(self, folder, script):
        return C.AgentSpec('probe', choice=C.Choice('command', options={
            'command': [sys.executable, '-c', script]}, env={'PROBE_SECRET': 'pipe-only'}),
            cwd=folder, run_dir=folder)

    def test_success_retains_private_environment_and_options(self):
        with tempfile.TemporaryDirectory() as folder:
            result = probe.run(self.spec(folder,
                'import os; assert os.environ["PROBE_SECRET"] == "pipe-only"; print("OK")'), threading.Event(), 5)
            self.assertTrue(result.ok, result.why)

    def test_timeout_kills_cli_and_its_separate_process_group(self):
        with tempfile.TemporaryDirectory() as folder:
            marker = Path(folder) / 'pids'
            script = ('import os,subprocess,sys,time; '
                      'p=subprocess.Popen([sys.executable,"-c","import time; time.sleep(60)"],start_new_session=True); '
                      f'open({str(marker)!r},"w").write(str(os.getpid())+" "+str(p.pid)); '
                      'time.sleep(60)')
            start = time.monotonic()
            result = probe.run(self.spec(folder, script), threading.Event(), 1.5)
            self.assertFalse(result.ok)
            self.assertIn('timed out', result.why)
            self.assertLess(time.monotonic() - start, 5)
            self.assertTrue(marker.exists(), 'CLI must actually start before the timeout')
            for pid in map(int, marker.read_text().split()):
                # A killed child may briefly remain a zombie until its parent/init reaps it.
                import subprocess
                row = subprocess.run(['ps', '-p', str(pid), '-o', 'stat='],
                                     capture_output=True, text=True).stdout.strip()
                self.assertTrue(not row or row.startswith('Z'), (pid, row))

    def test_controller_shutdown_cancels_test(self):
        with tempfile.TemporaryDirectory() as folder:
            stop = threading.Event()
            timer = threading.Timer(.5, stop.set)
            timer.start()
            try:
                result = probe.run(self.spec(folder, 'import time; time.sleep(60)'), stop, 10)
                self.assertFalse(result.ok)
                self.assertIn('stopped', result.why)
            finally:
                timer.cancel()

    def test_deadline_also_covers_blocking_start_and_stop(self):
        import subprocess
        original = subprocess.Popen
        for stage in ('start', 'stop'):
            with self.subTest(stage=stage), tempfile.TemporaryDirectory() as folder:
                script = (
                    'import time; from orch.runtime import connection_probe as p; '
                    'from orch.runtime.adapters.base import BaseAdapter; '
                    f'H=type("H",(BaseAdapter,),{{"{stage}":lambda *a: time.sleep(60)}}); '
                    'p.make=lambda backend,clock:H(clock); p.main()')

                def launch(args, **kwargs):
                    if args[1:3] == ['-m', probe.__name__]:
                        args = [sys.executable, '-c', script]
                    return original(args, **kwargs)

                with patch.object(subprocess, 'Popen', side_effect=launch):
                    start = time.monotonic()
                    result = probe.run(self.spec(folder, 'print("OK")'), threading.Event(), .5)
                self.assertFalse(result.ok)
                self.assertIn('timed out', result.why)
                self.assertLess(time.monotonic() - start, 4)
