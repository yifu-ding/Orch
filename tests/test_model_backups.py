import tempfile
import time
import threading
import unittest
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

import yaml
from rt_helpers import C, agent, snapshot, T0
from orch import config
from orch.runtime import connections, models
from orch.runtime.engine import Engine
from orch.runtime.board import Board
from orch.runtime.adapters.mock import FakeClock, MockAdapter, MockCLI, Reply


class TestModelBackups(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.file = self.root / '.orch/agents/worker-1/agent.yaml'
        self.file.parent.mkdir(parents=True)
        self.file.write_text('# keep comment\nmodel: main\nbackend_options: {effort: high}\n')
        self.settings = {'list_models': False, 'models': {
            'main': {'backend': 'claude', 'backend_options': {'model': 'main', 'effort': 'high'}},
            'backup': {'backend': 'claude', 'backend_options': {'model': 'backup', 'effort': 'low'}},
            'other': {'backend': 'codex', 'backend_options': {'model': 'other', 'effort': 'medium'}},
        }}
        self.clock = FakeClock(T0)
        self.cli = MockCLI(self.clock, 'worker-1')
        self.engine = Engine(self.root / 'run', self.clock,
                             {'claude': lambda: MockAdapter(self.clock, self.cli)}, self.settings, [])
        a = agent('worker-1', choice=C.Choice('claude', model='main', model_id='main', effort='high'))
        work = snapshot(workers=0, agents={a.id: a})
        work.run.workspace = str(self.root)
        self.engine.start(work)
        self.engine.store.configure(catalog=[replace(m, efforts=["low", "medium", "high", "max"])
                                             for m in self.engine.store.snapshot().catalog])
        self.addCleanup(self.engine.close)
        self.board = Board(self.engine, self.root / 'run')
        wait = patch.object(self.engine._smoke_stop, 'wait', side_effect=lambda seconds: (self.clock.advance(seconds), False)[1])
        wait.start()
        self.addCleanup(wait.stop)
        probe = patch('orch.runtime.engine.connection_probe.run',
                      side_effect=lambda spec, stop: models.smoke_test(
                          self.engine.factories[spec.choice.backend](), spec, self.clock,
                          lambda seconds: self.engine._smoke_stop.wait(seconds)))
        probe.start()
        self.addCleanup(probe.stop)

    def send(self, kind, **kwargs):
        return self.board.command({'type': kind, 'id': str(self.clock.now()) + str(kwargs),
                                   'agent': 'worker-1', **kwargs})[1]

    def test_save_efforts_and_order_without_testing_or_switching(self):
        before = self.engine.store.snapshot().agents['worker-1']
        entries = [{'model_id': 'other', 'effort': 'high'}, {'model_id': 'backup', 'effort': 'max'}]
        self.assertTrue(self.send('SaveBackups', backups=entries, base=[])['ok'])
        after = self.engine.store.snapshot().agents['worker-1']
        self.assertEqual([(c.model_id, c.effort) for c in after.choices[1:]], [('other', 'high'), ('backup', 'max')])
        self.assertEqual((after.choice, after.session, after.proc, after.switch),
                         (before.choice, before.session, before.proc, before.switch))
        self.assertFalse(self.cli.sent)
        self.assertIn('# keep comment', self.file.read_text())
        raw = yaml.safe_load(self.file.read_text())
        self.assertEqual(models.choices(self.settings, raw)[1].effort, 'high')
        resolved = config._resolve_models(raw, raw, {}, config.parse_models(self.settings['models']), 'test')
        self.assertEqual([f['backend_options']['effort'] for f in resolved['fallback']], ['high', 'max'])
        self.assertTrue(self.send('SaveBackups', backups=[], base=entries)['ok'])
        raw = yaml.safe_load(self.file.read_text())
        self.assertNotIn('backup', raw)
        self.assertNotIn('backup_efforts', raw)

    def test_invalid_duplicate_and_stale_saves_leave_file_untouched(self):
        original = self.file.read_text()
        for entries, base in [([{'model_id': '', 'effort': ''}], []),
                              ([{'model_id': 'missing', 'effort': ''}], []),
                              ([{'model_id': 'backup', 'effort': 'invalid'}], []),
                              ([{'model_id': 'backup', 'effort': 'high'}] * 2, []),
                              ([], [{'model_id': 'backup', 'effort': 'high'}])]:
            self.assertFalse(self.send('SaveBackups', backups=entries, base=base)['ok'])
            self.assertEqual(self.file.read_text(), original)

    def test_failed_connection_does_not_prevent_save_or_modify_agent(self):
        self.cli.script(Reply(error=C.ErrorClass.BILLING, detail='No credit'))
        before = self.engine.store.snapshot().agents['worker-1']
        self.assertFalse(self.send('TestModelConnection', model_id='backup', effort='high')['ok'])
        self.assertEqual(self.engine.store.snapshot().agents['worker-1'], before)
        self.assertEqual(self.cli.starts[0][0].system_prompt, 'Reply with OK. Do not use tools.')
        self.assertFalse(self.cli.alive)
        self.assertTrue(self.send('SaveBackups', backups=[{'model_id': 'backup', 'effort': 'high'}], base=[])['ok'])

    def test_successful_connection_is_isolated_and_never_saves(self):
        self.cli.script(Reply('OK', model='backup'))
        original = self.file.read_text()
        before = self.engine.store.snapshot().agents['worker-1']
        self.assertTrue(self.send('TestModelConnection', model_id='backup', effort='high')['ok'])
        self.assertEqual(self.file.read_text(), original)
        self.assertEqual(self.engine.store.snapshot().agents['worker-1'], before)
        self.assertFalse(self.cli.alive)

    def test_connection_result_survives_closing_the_dialog(self):
        self.cli.script(Reply('OK', model='backup'))
        reply = self.engine.start_connection_test('worker-1', 'backup', 'high')
        self.assertTrue(reply['ok'], reply)
        self.assertEqual(reply['job']['status'], 'running')
        job = None
        for _ in range(300):
            job = self.engine.state()['connection_tests'].get('backup')
            if job and job['status'] != 'running':
                break
            time.sleep(0.01)
        self.assertEqual(job['status'], 'succeeded', job)
        self.assertTrue(connections.cache_path(self.root).is_file())
        info = next(m for m in self.engine.store.snapshot().catalog if m.id == 'backup')
        self.assertTrue(info.connection_tested)
        self.assertTrue(info.connection_ok)
        self.assertEqual(info.connection_detail, 'Connection successful.')

    def test_timed_out_tests_release_all_three_slots_and_allow_retry(self):
        entered = threading.Barrier(4)
        release = threading.Event()

        def timed_out(spec, stop):
            entered.wait(2)
            release.wait(2)
            return C.SmokeResult(spec.agent, self.clock.now(), choice=spec.choice,
                                 why='Connection test timed out after 30 seconds.', error=C.ErrorClass.TRANSIENT)

        with patch('orch.runtime.engine.connection_probe.run', side_effect=timed_out):
            self.engine.factories['codex'] = lambda: MockAdapter(self.clock, self.cli)
            for mid in ('main', 'backup', 'other'):
                self.assertTrue(self.engine.start_connection_test('worker-1', mid, 'high')['ok'])
            try:
                entered.wait(2)
                full = self.engine.test_model_connection(C.TestModelConnection(
                    agent='worker-1', model_id='main', effort='low'))
                self.assertFalse(full['ok'])
                self.assertIn('Three connection tests', full['shown'])
            finally:
                release.set()
            for _ in range(200):
                if all(j['status'] != 'running' for j in self.engine._connection_jobs.values()):
                    break
                time.sleep(.01)
            self.assertEqual(len(self.engine._connection_jobs), 3)
            self.assertTrue(all(j['status'] == 'failed' and 'timed out' in j['shown']
                                for j in self.engine._connection_jobs.values()))
        self.cli.script(Reply('OK', model='backup'))
        self.assertTrue(self.send('TestModelConnection', model_id='backup', effort='high')['ok'])

    def copy_target(self, aid, role=C.Role.CRITIC, closed=False):
        path = self.root / '.orch/agents' / aid / 'agent.yaml'
        path.parent.mkdir(parents=True)
        path.write_text('# target comment\nmodel: main\nbackend_options: {effort: max}\n')
        a = agent(aid, role=role, choice=C.Choice('claude', model='main', model_id='main', effort='max'))
        if closed:
            a.lifecycle = C.Lifecycle.CLOSED
        a.choices = models.choices(self.settings, yaml.safe_load(path.read_text()))
        self.engine.store.add_agent(a)
        return path

    def test_copy_preserves_order_efforts_main_models_and_sessions(self):
        paths = [self.copy_target('critic-1'), self.copy_target('worker-2', role=C.Role.WORKER, closed=True)]
        before = self.engine.store.snapshot()
        source = self.file.read_text()
        entries = [{'model_id': 'other', 'effort': 'high'}, {'model_id': 'backup', 'effort': 'low'}]
        reply = self.send('CopyBackups', targets=['critic-1', 'worker-2'], backups=entries,
                          bases={'critic-1': [], 'worker-2': []})
        self.assertTrue(reply['ok'], reply)
        after = self.engine.store.snapshot()
        for aid, path in zip(['critic-1', 'worker-2'], paths):
            self.assertEqual([(c.model_id, c.effort) for c in after.agents[aid].choices[1:]],
                             [('other', 'high'), ('backup', 'low')])
            self.assertEqual(replace(after.agents[aid], choices=before.agents[aid].choices), before.agents[aid])
            self.assertIn('# target comment', path.read_text())
            self.assertEqual(yaml.safe_load(path.read_text())['backend_options']['effort'], 'max')
        self.assertEqual(self.file.read_text(), source)
        self.assertEqual(after.agents['worker-1'], before.agents['worker-1'])
        self.assertFalse(self.cli.starts)

    def test_copy_validates_all_targets_before_writing_and_requires_confirmation_command(self):
        paths = [self.copy_target('critic-1'), self.copy_target('worker-2', role=C.Role.WORKER)]
        originals = [p.read_text() for p in paths]
        reply = self.send('CopyBackups', targets=['critic-1', 'worker-2'],
                          backups=[{'model_id': 'backup', 'effort': 'high'}],
                          bases={'critic-1': [], 'worker-2': [{'model_id': 'other', 'effort': 'low'}]})
        self.assertFalse(reply['ok'])
        self.assertEqual([p.read_text() for p in paths], originals)

    def test_copy_rolls_back_files_if_one_write_fails(self):
        paths = [self.copy_target('critic-1'), self.copy_target('worker-2', role=C.Role.WORKER)]
        originals = [p.read_text() for p in paths]
        before = self.engine.store.snapshot().agents
        write = self.engine._write
        def failing_write(path, text):
            if path == paths[1]:
                raise OSError('write failed')
            write(path, text)
        with patch.object(self.engine, '_write', side_effect=failing_write):
            reply = self.send('CopyBackups', targets=['critic-1', 'worker-2'],
                              backups=[{'model_id': 'backup', 'effort': 'high'}],
                              bases={'critic-1': [], 'worker-2': []})
        self.assertFalse(reply['ok'])
        self.assertEqual([p.read_text() for p in paths], originals)
        self.assertEqual(self.engine.store.snapshot().agents, before)

    def test_empty_effort_copy_does_not_inherit_target_main_effort(self):
        path = self.copy_target('critic-1')
        reply = self.send('CopyBackups', targets=['critic-1'],
                          backups=[{'model_id': 'backup', 'effort': ''}], bases={'critic-1': []})
        self.assertTrue(reply['ok'], reply)
        raw = yaml.safe_load(path.read_text())
        self.assertEqual(raw['backup_efforts'], {'backup': ''})
        self.assertEqual(self.engine.store.snapshot().agents['critic-1'].choices[1].effort, '')

    def test_confirmed_fresh_session_replaces_a_stuck_confirmation(self):
        a = self.engine.store.snapshot().agents['worker-1']
        stuck = C.Switch(a.id, a.choice, C.SwitchReason.USER, step=C.SwitchStep.CONFIRMING, created=T0)
        self.engine.store.act('stuck', [C.AdvanceSwitch(stuck)])
        normal = C.Switch(a.id, a.choice, C.SwitchReason.USER, created=T0 + 1)
        self.engine.store.act('ordinary', [C.StartSwitch(normal)])
        self.assertEqual(self.engine.store.snapshot().agents[a.id].switch.created, T0)
        fresh = replace(normal, forced=True, new_session=True)
        self.engine.store.act('fresh', [C.StartSwitch(fresh)])
        self.assertEqual(self.engine.store.snapshot().agents[a.id].switch.created, T0 + 1)
