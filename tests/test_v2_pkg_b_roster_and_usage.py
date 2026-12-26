import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import yaml

from orch.runtime import accounts, hub


class PackageB(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.ws = self.home / "workspace"
        self.ws.mkdir()

    def payload(self):
        return accounts.get_accounts_payload(self.ws, home_dir=self.home, env={}, which_fn=lambda _: None)

    def test_job_ownership_and_live_details(self):
        state = {
            "agents": {
                "worker": {"role": "worker", "tools": ["old", "read"],
                           "choice": {"model_id": "main"},
                           "choices": [{"model_id": "main"}, {"model_id": "fallback"}],
                           "queued_model": {"model_id": "next"}},
                "manager": {"role": "manager"},
                "worker-2": {"role": "worker", "status": "waiting_for_job"},
            },
            "open_jobs": {"active": {"agent": "worker", "ended": 0},
                          "finished": {"agent": "worker", "ended": 1},
                          "lost": {"agent": "manager", "state": "lost"}},
            "turns": {"worker": {"reply": {"split_summary": {"phrase": "Testing"}}}},
            "gates": {"a": {"agent": "worker", "kind": "question"},
                      "b": {"agent": "manager", "kind": "question", "closed": True}}
        }
        manager, worker, other = hub.build_team_roster(state)
        self.assertTrue(worker["waiting_for_job"] and other["waiting_for_job"])
        self.assertFalse(manager["waiting_for_job"] or manager["pending_question"])
        self.assertEqual(worker["open_job_ids"], ["active"])
        self.assertEqual(worker["backups"], ["fallback"])
        self.assertEqual(worker["queued_model"], "next")
        self.assertEqual(worker["active_tool"], "read")
        self.assertEqual(worker["summary_phrase"], "Testing")
        self.assertTrue(worker["pending_question"])

    def test_public_jobs_deduplicated(self):
        agent, = hub.build_team_roster({
            "agents": {"worker": {"role": "worker", "jobs": ["w/a"], "backups": ["alt"]}},
            "jobs": {"w/a": {"agent": "worker"}, "w/b": {"agent": "worker", "stopped_by_user": True}},
        })
        self.assertEqual(agent["open_job_ids"], ["w/a"])
        self.assertEqual(agent["backups"], ["alt"])

    @patch.object(hub, "_git_quick_info", return_value=(False, ""))
    def test_workspace_goal(self, _):
        board = SimpleNamespace(run_dir=self.home, dashboard_state=lambda: {})
        projects = hub.ProjectHub(board, home_dir=self.home, sibling_ports=(), enable_sibling_probe=False)
        goal = "Ship a preview\n\n- Try mobile"
        with patch.object(projects, "_make_inprocess_board", return_value=(None, "workspace_only", False, "", "")):
            status, result = projects.handle_workspaces_post({"action": "add", "path": str(self.ws), "goal": goal})
        self.assertEqual(status, 200)
        self.assertEqual(result["project"]["goal"], goal)
        self.assertEqual((self.ws / ".orch/goal.md").read_text(), goal)
        self.assertEqual(projects.add_workspace(str(self.ws))[1]["project"]["goal"], goal)
        self.assertEqual(projects.list_workspaces()["projects"][0]["goal"], "")
        (self.ws / ".orch/goal.md").unlink()
        (self.ws / ".orch/goal.md").symlink_to(self.home / "outside")
        self.assertEqual(projects.add_workspace(str(self.ws), goal="changed")[0], 403)
        self.assertFalse((self.home / "outside").exists())

    def test_naming_preference(self):
        self.assertEqual(self.payload()["naming_model"]["model"], "qwen3.8-flash")
        path = self.ws / ".orch/settings.yaml"
        path.parent.mkdir()
        path.write_text("other: keep\n")
        choice = {"backend": "codex", "model": "gpt-mini", "effort": "low"}
        status, result = accounts.set_naming_model(self.ws, {"naming_model": choice, "action": "set_naming_model"})
        self.assertEqual(status, 200)
        self.assertEqual(result["naming_model"], choice)
        self.assertEqual(self.payload()["naming_model"], choice)
        self.assertEqual(yaml.safe_load(path.read_text()), {"other": "keep", "naming_model": choice})
        self.assertEqual(accounts.set_naming_model(self.ws, {"backend": "missing", "model": "test"})[0], 400)
        path.write_text("broken: [")
        self.assertEqual(accounts.set_naming_model(self.ws, choice)[0], 400)
        self.assertEqual(path.read_text(), "broken: [")

    def test_local_subscription_caches_do_not_expose_secrets(self):
        for name, data in {
            ".claude/.credentials.json": {"claudeAiOauth": {"subscriptionType": "max", "rateLimitTier": "max_5x"}},
            ".claude/usage.json": {"five_hour": {"utilization": 0}, "seven_day": {"utilization": 63}},
            ".codex/auth.json": {"plan_type": "plus"},
            ".codex/rate_limits.json": {"rate_limits": {"primary": {"used_percent": 19, "resets_at": 1700000000}}},
            ".qwen/oauth_creds.json": {"tier": "free"},
            ".qwen/quota.json": {"used": 7, "limit": 10},
            ".gemini/antigravity-cli/account.json": {"plan": "Pro"},
            ".gemini/antigravity-cli/usage.json": {"remainingFraction": 0.8},
        }.items():
            path = self.home / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(dict(data, access_token="PRIVATE_TOKEN")))
        payload = self.payload()
        self.assertNotIn("PRIVATE_TOKEN", json.dumps(payload))
        usage = payload["usage"]
        self.assertEqual(usage["claude"]["tier"], "max_5x")
        self.assertEqual(usage["claude"]["session"]["used_percent"], 0)
        self.assertEqual(usage["claude"]["weekly"]["used_percent"], 63)
        self.assertEqual(usage["codex"]["plan"], "plus")
        self.assertEqual(usage["codex"]["session"]["resets_at"], 1700000000000)
        self.assertEqual(usage["qwen"]["session"]["used_percent"], 70)
        self.assertEqual(usage["agy"]["session"]["used_percent"], 20)

    def test_codex_fallback_only_uses_token_count_events(self):
        root = self.home / ".codex"
        folder = root / "sessions/2026/12/25"
        folder.mkdir(parents=True)
        (root / "auth.json").write_text('{"tokens": {"id_token": "PRIVATE"}}')
        event = {"type": "event_msg", "payload": {"type": "token_count", "rate_limits": {
            "plan_type": "team", "primary": {"used_percent": 45}, "secondary": {"used_percent": 12}
        }}}
        path = folder / "rollout-2026-12-25.jsonl"
        path.write_text("x" * 300000 + "\n" + json.dumps(event) + "\n" +
                        json.dumps(dict(event, type="response_item", text="PRIVATE")) + "\n{")
        payload = self.payload()
        self.assertNotIn("PRIVATE", json.dumps(payload))
        row = payload["usage"]["codex"]
        self.assertEqual(row["plan"], "team")
        self.assertEqual(row["session"]["used_percent"], 45)
        self.assertEqual(row["weekly"]["used_percent"], 12)
