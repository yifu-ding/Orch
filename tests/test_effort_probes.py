import json
import tempfile
import threading
import time
import unittest
from dataclasses import replace
from pathlib import Path
from unittest.mock import Mock, patch
from urllib.request import Request, urlopen

import yaml

from rt_helpers import C, agent, snapshot, T0
from orch.runtime import efforts, models
from orch.runtime.adapters.agy import AgyAdapter
from orch.runtime.adapters.mock import FakeClock, MockAdapter, MockCLI
from orch.runtime.engine import Engine
from orch.runtime.board import Board, serve


class DiscoveryTest(unittest.TestCase):
    def test_agy_enumerates_exact_family_without_generation(self):
        adapter = Mock()
        adapter.catalog_for.return_value = [C.ModelInfo(m, model=m) for m in (
            'gemini-4-neon-low', 'gemini-4-neon-medium', 'gemini-4-neon-high',
            'gemini-4-neon-preview-max', 'gemini-4-carbon-max')]
        choice = C.Choice('agy', model='gemini-4-neon-high')
        result = efforts.discover(choice, lambda: adapter)
        self.assertEqual(result['levels'], ['low', 'medium', 'high'])
        self.assertEqual(result['inference_requests'], 0)
        adapter.start.assert_not_called()
        adapter.catalog_for.assert_called_once_with(choice)
        args = AgyAdapter(FakeClock())._args(replace(choice, effort='medium'), None)
        self.assertEqual(args[args.index('--model') + 1], 'gemini-4-neon-medium')
        self.assertNotIn('--effort', args)
        self.assertTrue(models.same_model(replace(choice, effort='medium'), 'gemini-4-neon-medium'))
        self.assertFalse(models.same_model(replace(choice, effort='medium'), 'gemini-4-neon-high'))

    def test_empty_agy_listing_is_failure_not_no_efforts(self):
        adapter = Mock()
        adapter.catalog_for.return_value = []
        with self.assertRaises(ValueError):
            efforts.discover(C.Choice('agy', model='gemini-4-neon-high'), lambda: adapter)

    def test_codex_passes_the_selected_route_to_metadata(self):
        choice = C.Choice('codex', provider='custom', model='gpt', endpoint='https://example.test')
        adapter = Mock()
        adapter.catalog_for.return_value = [C.ModelInfo('gpt', model='gpt', efforts=['low', 'high'])]
        self.assertEqual(efforts.discover(choice, lambda: adapter)['levels'], ['low', 'high'])
        adapter.catalog_for.assert_called_once_with(choice)

    @patch.object(efforts, '_http')
    def test_provider_metadata_avoids_inference(self, http):
        http.return_value = (200, {'data': [{'id': 'deepseek', 'supported_effort_levels': ['low', 'high', 'xhigh']}]})
        result = efforts.discover(C.Choice('claude', model='deepseek'), Mock())
        self.assertEqual(result['levels'], ['low', 'high', 'xhigh'])
        self.assertEqual(result['inference_requests'], 0)
        self.assertEqual(http.call_count, 1)

    @patch.object(efforts, '_http')
    def test_generic_enum_narrows_probes_but_does_not_validate_model_support(self, http):
        http.side_effect = [(404, {}), (400, {'error': {'message': "effort must be one of 'low', 'medium', 'high', 'xhigh'"}}),
                            (200, {'type': 'message'}), (400, {'error': {'message': 'Unsupported effort for this model'}}),
                            (200, {'type': 'message'}), (200, {'type': 'message'})]
        result = efforts.discover(C.Choice('claude', model='deepseek'), Mock())
        self.assertEqual(result['levels'], ['low', 'high', 'xhigh'])
        self.assertEqual(http.call_count, 6)
        request = http.call_args.args[-1]
        self.assertEqual(request['max_tokens'], 1)
        self.assertNotIn('system', request)
        self.assertNotIn('tools', request)

    @patch.object(efforts, '_http')
    def test_ignored_invalid_effort_still_probes_every_level_and_reports_acceptance(self, http):
        tested = []
        def reply(choice, method, path, body=None):
            if method == 'GET':
                return 404, {}
            level = body['output_config']['effort']
            tested.append(level)
            self.assertEqual(body['max_tokens'], 1)
            if level == 'medium':
                return 400, {'error': {'message': 'Unsupported effort'}}
            return 200, {'type': 'message', 'usage': {'input_tokens': 5, 'output_tokens': 1}}
        http.side_effect = reply
        adapter = Mock()
        adapter.efforts = ['low', 'medium', 'high', 'xhigh', 'max']
        result = efforts.discover(C.Choice('claude', model='glm'), lambda: adapter)
        self.assertEqual(tested, ['__orch_probe__', *efforts.LEVELS])
        self.assertTrue(result['probed'])
        self.assertFalse(result['validated'])
        self.assertTrue(result['invalid_value_accepted'])
        self.assertEqual(result['levels'], [e for e in efforts.LEVELS if e != 'medium'])
        self.assertIn('ultra', result['accepted_levels'])
        self.assertEqual(len(result['results']), len(efforts.LEVELS))
        self.assertEqual(next(r['status'] for r in result['results'] if r['level'] == 'medium'), 'rejected')
        self.assertEqual(result['results'][0]['output_tokens'], 1)

    @patch.object(efforts, '_http')
    def test_quota_failure_during_sweep_does_not_become_unsupported(self, http):
        http.side_effect = [(404, {}), (400, {'error': {'message': 'Unsupported effort'}}),
                            (200, {'type': 'message'}), (429, {'error': {'message': 'quota'}})]
        with self.assertRaisesRegex(ValueError, 'interrupted'):
            efforts.discover(C.Choice('claude', model='deepseek'), Mock())

    @patch.object(efforts, '_http')
    def test_sweep_keeps_only_levels_accepted_by_provider(self, http):
        def reply(choice, method, path, body=None):
            if method == 'GET':
                return 404, {}
            if body['output_config']['effort'] in ('low', 'high', 'xhigh'):
                return 200, {'type': 'message'}
            return 400, {'error': {'message': 'Unsupported effort'}}
        http.side_effect = reply
        result = efforts.discover(C.Choice('claude', model='deepseek'), Mock())
        self.assertEqual(result['levels'], ['low', 'high', 'xhigh'])


class CacheTest(unittest.TestCase):
    def test_acceptance_results_are_restored_without_claiming_verified_capability(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            choice = C.Choice('codex', model='glm')
            record = {'probed': True, 'validated': False, 'levels': ['low', 'high'],
                      'note': 'Effect unconfirmed', 'results': [{'level': 'low', 'status': 'accepted'}]}
            efforts.cache_path(root).parent.mkdir()
            efforts.cache_path(root).write_text(yaml.safe_dump({efforts.identity(choice): record}))
            entry = C.ModelInfo('glm', 'codex', model='glm', default_effort='medium')
            got = efforts.overlay([entry], {'glm': choice}, root)[0]
            self.assertTrue(got.effort_probed)
            self.assertFalse(got.effort_validated)
            self.assertEqual(got.efforts, ['low', 'high'])
            self.assertEqual(got.default_effort, 'low')
            self.assertEqual(got.effort_note, 'Effect unconfirmed')
            self.assertEqual(got.effort_results, record['results'])
    def test_cache_survives_rename_and_agy_effort_change_but_not_route_change(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            choice = C.Choice('agy', model='gemini-4-neon-high')
            cache = {efforts.identity(choice): {'validated': True, 'levels': ['medium', 'high'], 'source': 'metadata'}}
            efforts.cache_path(root).parent.mkdir()
            efforts.cache_path(root).write_text(yaml.safe_dump(cache))
            entry = C.ModelInfo('renamed', 'agy', model='gemini-4-neon-medium')
            renamed = replace(choice, model='gemini-4-neon-medium', model_id='renamed')
            got = efforts.overlay([entry], {'renamed': renamed}, root)[0]
            self.assertTrue(got.effort_validated)
            self.assertEqual(got.efforts, ['medium', 'high'])
            self.assertEqual(got.base_model, 'gemini-4-neon')
            changed = replace(renamed, endpoint='https://another.example')
            got = efforts.overlay([entry], {'renamed': changed}, root)[0]
            self.assertFalse(got.effort_validated)
            self.assertIn('medium', got.efforts)

    def test_claude_inherits_cc_switch_route_and_cache_tracks_that_address(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            home = root/'claude'
            home.mkdir()
            settings = home/'settings.json'
            settings.write_text(json.dumps({'env': {'ANTHROPIC_BASE_URL': 'http://127.0.0.1:15721',
                                                    'ANTHROPIC_AUTH_TOKEN': 'test-token'}}))
            choice = C.Choice('claude', model='ccs-claude-agent-plan-my--glm-5.3-flashx', env={'CLAUDE_CONFIG_DIR': str(home)})
            resolved = efforts.effective_choice(choice, root)
            self.assertEqual(resolved.env['ANTHROPIC_BASE_URL'], 'http://127.0.0.1:15721')
            self.assertEqual(resolved.env['ANTHROPIC_AUTH_TOKEN'], 'test-token')
            explicit = replace(choice, env={**choice.env, 'ANTHROPIC_BASE_URL': 'https://explicit.example',
                                            'ANTHROPIC_AUTH_TOKEN': 'own-token'})
            self.assertEqual(efforts.effective_choice(explicit, root).env['ANTHROPIC_AUTH_TOKEN'], 'own-token')
            efforts.cache_path(root).parent.mkdir()
            efforts.cache_path(root).write_text(yaml.safe_dump({efforts.identity(resolved): {
                'validated': True, 'levels': ['low', 'high'], 'source': 'provider'}}))
            entry = C.ModelInfo('glm', 'claude', model=choice.model)
            self.assertTrue(efforts.overlay([entry], {'glm': choice}, root)[0].effort_validated)
            settings.write_text(json.dumps({'env': {'ANTHROPIC_BASE_URL': 'http://127.0.0.1:25721',
                                                    'ANTHROPIC_AUTH_TOKEN': 'test-token'}}))
            self.assertFalse(efforts.overlay([entry], {'glm': choice}, root)[0].effort_validated)

    def test_project_local_and_selected_settings_override_user_settings(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root/'.claude').mkdir()
            (root/'.claude/settings.json').write_text(json.dumps({'env': {'ANTHROPIC_BASE_URL': 'https://project.example'}}))
            (root/'.claude/settings.local.json').write_text(json.dumps({'env': {'ANTHROPIC_BASE_URL': 'https://local.example'}}))
            c = C.Choice('claude', model='glm', env={'CLAUDE_CONFIG_DIR': str(root/'absent')})
            self.assertEqual(efforts.effective_choice(c, root).env['ANTHROPIC_BASE_URL'], 'https://local.example')
            c.options['extra_args'] = ['--settings', json.dumps({'env': {'ANTHROPIC_BASE_URL': 'https://selected.example'}})]
            self.assertEqual(efforts.effective_choice(c, root).env['ANTHROPIC_BASE_URL'], 'https://selected.example')


class EngineProbeTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.clock = FakeClock(T0)
        self.cli = MockCLI(self.clock, 'worker-1')
        self.settings = {'list_models': False, 'models': {
            'deepseek': {'backend': 'claude', 'backend_options': {'model': 'deepseek', 'effort': 'medium'}}}}
        self.engine = Engine(self.root/'run', self.clock, {'claude': lambda: MockAdapter(self.clock, self.cli)}, self.settings, [])
        a = agent('worker-1', choice=models.catalog_choices(self.settings)['deepseek'])
        snap = snapshot(workers=0, agents={a.id: a})
        snap.run.workspace = str(self.root)
        self.engine.start(snap)
        self.addCleanup(self.engine.close)

    @patch.object(efforts, 'discover')
    def test_probe_persists_without_touching_agents_and_restricts_future_selection(self, discover):
        before = self.engine.store.snapshot().agents['worker-1']
        discover.return_value = {'validated': True, 'levels': ['low', 'high', 'xhigh'], 'source': 'metadata'}
        result = self.engine.probe_model_efforts('deepseek')
        self.assertTrue(result['ok'])
        snap = self.engine.store.snapshot()
        self.assertEqual(snap.agents['worker-1'], before)
        self.assertFalse(self.cli.starts)
        self.assertTrue(snap.catalog[0].effort_validated)
        target = models.module(self.settings).target(snap, before, C.ChooseModel('worker-1', T0, model_id='deepseek', effort='medium'))
        self.assertIsNone(target)
        default = models.module(self.settings).target(snap, before, C.ChooseModel('worker-1', T0, model_id='deepseek'))
        self.assertEqual(default.effort, 'low')
        rebuilt = self.engine._effort_catalog(self.settings, {})
        self.assertTrue(rebuilt[0].effort_validated)
        original = efforts.cache_path(self.root).read_text()
        discover.side_effect = TimeoutError('network')
        self.assertFalse(self.engine.probe_model_efforts('deepseek')['ok'])
        self.assertEqual(efforts.cache_path(self.root).read_text(), original)

    def test_unvalidated_has_all_levels_and_no_automatic_probe(self):
        item = self.engine.store.snapshot().catalog[0]
        self.assertFalse(item.effort_validated)
        self.assertTrue(set(efforts.LEVELS).issubset(item.efforts))
        self.assertFalse(efforts.cache_path(self.root).exists())

    @patch.object(efforts, 'discover')
    def test_acceptance_only_probe_is_saved_and_published_as_completed(self, discover):
        discover.return_value = {'probed': True, 'validated': False, 'levels': ['low', 'high'],
                                 'accepted_levels': ['low', 'high', 'ultra'], 'source': 'Request acceptance probes',
                                 'note': 'Effort effect is unconfirmed.', 'results': [{'level': 'low', 'status': 'accepted'}]}
        reply = self.engine.probe_model_efforts('deepseek')
        self.assertTrue(reply['ok'])
        self.assertIn('Accepted values: low, high, ultra', reply['shown'])
        info = self.engine.store.snapshot().catalog[0]
        self.assertTrue(info.effort_probed)
        self.assertFalse(info.effort_validated)
        self.assertEqual(info.efforts, ['low', 'high', 'ultra'])
        self.assertTrue(efforts.cache_path(self.root).exists())

    @patch.object(efforts, 'discover')
    def test_http_probe_publishes_capabilities_without_an_agent_command(self, discover):
        entered, release = threading.Event(), threading.Event()
        def slow_discovery(*args):
            entered.set()
            if not release.wait(3):
                raise TimeoutError('test release not received')
            return {'validated': True, 'levels': ['low', 'high'], 'source': 'metadata'}
        discover.side_effect = slow_discovery
        server, url = serve(Board(self.engine, self.root/'run'), port=0)
        try:
            request = Request(url + 'api/effort-probe', data=json.dumps({'model_id': 'deepseek'}).encode(),
                              headers={'Content-Type': 'application/json'}, method='POST')
            with urlopen(request) as response:
                reply = json.load(response)
            self.assertTrue(reply['ok'])
            self.assertEqual(reply['job']['status'], 'running')
            self.assertTrue(entered.wait(1))
            again = self.engine.start_effort_probe('deepseek')
            self.assertEqual(again['job']['id'], reply['job']['id'])
            self.assertEqual(discover.call_count, 1)
            self.assertFalse(self.cli.starts)
        finally:
            server.shutdown()
            server.server_close()
            release.set()
        end = time.monotonic() + 2
        while time.monotonic() < end:
            job = self.engine.dashboard_state()['effort_probes']['deepseek']
            if job['status'] != 'running':
                break
            time.sleep(.01)
        self.assertEqual(job['status'], 'succeeded')
        self.assertEqual(self.engine.store.snapshot().catalog[0].efforts, ['low', 'high'])
        self.assertTrue(efforts.cache_path(self.root).exists())


if __name__ == '__main__':
    unittest.main()
