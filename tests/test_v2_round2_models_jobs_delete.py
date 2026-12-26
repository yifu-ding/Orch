import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from orch.runtime import accounts, contracts as C, hub, workers


class ModelJobsDelete(unittest.TestCase):
    def test_delete_and_restore_every_non_manager_role(self):
        for role in C.Role:
            with self.subTest(role=role):
                agent = C.Agent(role.value, role)
                snap = C.Snapshot(agents={agent.id: agent})
                for command, target in [(C.WorkerDelete, C.Lifecycle.DELETED), (C.WorkerRestore, C.Lifecycle.OPEN)]:
                    actions = workers.decide(snap, command(agent=agent.id))
                    self.assertEqual(actions[-1].ok, role != C.Role.MANAGER)
                    if role == C.Role.MANAGER:
                        self.assertEqual(len(actions), 1)
                        continue
                    change, _ = actions
                    self.assertIsInstance(change, C.SetLifecycle)
                    self.assertEqual((change.agent, change.lifecycle), (agent.id, target))
                    agent.lifecycle, agent.detached = change.lifecycle, change.detach

    def test_job_choice_includes_paired_critic(self):
        agents = {r.value: C.Agent(r.value, r) for r in (C.Role.WORKER, C.Role.CRITIC, C.Role.MONITOR)}
        snap = C.Snapshot(agents=agents, jobs={a: C.Job(a, a) for a in agents})
        for owner, expected in [('worker', ['worker', 'critic']), ('monitor', ['monitor']), ('critic', ['critic'])]:
            ask, = workers.decide(snap, C.WorkerDelete(agent=owner))
            self.assertFalse(ask.ok)
            for choice in C.JobsChoice:
                actions = workers.decide(snap, C.WorkerDelete(agent=owner, jobs=choice))
                self.assertEqual([a.job_id for a in actions if isinstance(a, C.StopJob)],
                                 expected if choice == C.JobsChoice.STOP else [])
                self.assertEqual([a.agent for a in actions if isinstance(a, C.SetLifecycle)], expected)

    @patch.object(hub, '_git_quick_info', return_value=(False, ''))
    def test_workspace_projects_active_and_recent_jobs(self, _):
        agent = C.Agent('worker', assignment=C.Assignment('m', '  Check   the\n picker  '))
        snap = C.Snapshot(now=120, agents={'worker': agent}, jobs={
            'a': C.Job('a', agent.id, 'tests', 75, command='python tests.py'),
            'b': C.Job('b', agent.id, 'build', 55, C.JobState.ENDED, exit_code=1, ended=80),
            'c': C.Job('c', 'other', 'other job', 100),
        })
        with tempfile.TemporaryDirectory() as tmp:
            board = SimpleNamespace(run_dir=Path(tmp), dashboard_state=lambda: C.public_state(snap, dashboard=True))
            projects = hub.ProjectHub(board, home_dir=Path(tmp), sibling_ports=(), enable_sibling_probe=False)
            project, = projects.list_workspaces()['projects']
        self.assertEqual(len(project['jobs']), 3)
        member, = project['roster']
        self.assertEqual(member['assignment_summary'], 'Check the picker')
        self.assertEqual(member['open_job_ids'], ['a'])
        active, recent = member['jobs']
        self.assertEqual(active, dict(id='a', agent='worker', label='tests', command='python tests.py',
                                      state='running', started=75, ended=0, exit_code=None, elapsed_sec=45))
        self.assertEqual((recent['state'], recent['exit_code'], recent['elapsed_sec']), ('ended', 1, 25))

    def test_board_fallback_and_overlapping_snapshots(self):
        member, = hub.build_team_roster({
            'agents': {'worker': {}},
            'work_board': {'items': {'1': {'title': 'Fix jobs', 'assignees': ['worker']}}},
            'jobs': {'a': {'agent': 'worker', 'command': 'example'}, 'b': {'agent': 'worker', 'stopped_by_user': True}},
            'open_jobs': {'a': {'agent': 'worker'}},
        })
        self.assertEqual(member['assignment_summary'], 'Fix jobs')
        self.assertEqual(member['open_job_ids'], ['a'])
        self.assertEqual([j['state'] for j in member['jobs']], ['running', 'stopped'])
        self.assertEqual(member['jobs'][0]['command'], 'example')

    def test_cached_cli_windows_and_reset_units(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            for directory, usage in (
                ('.claude', {'five_hour': {'utilization': 0, 'resets_at': '2030-01-01T00:00:00Z'}}),
                ('.local/share/opencode', {'monthly': {'used': 1, 'limit': 4}}),
                ('.codex', {'rateLimits': {'planType': 'Plus', 'secondary': {'usedPercent': 69}}}),
            ):
                (base / directory).mkdir(parents=True)
                (base / directory / 'usage.json').write_text(json.dumps(dict(usage, secret='never-return')))
            payload = accounts.get_accounts_payload(base, home_dir=base, env={}, which_fn=lambda _: None)
        self.assertNotIn('never-return', json.dumps(payload))
        usage = payload['usage']
        self.assertEqual(usage['claude']['session']['resets_at'], 1893456000000)
        self.assertEqual(usage['claude']['session']['used_percent'], 0)
        self.assertEqual(usage['opencode']['monthly']['used_percent'], 25)
        self.assertEqual(usage['codex']['weekly']['used_percent'], 69)
        self.assertEqual(usage['codex']['plan'], 'Plus')
        self.assertGreater(usage['codex']['updated_at'], 0)
