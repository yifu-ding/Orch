import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from orch import config
from orch.runtime import contracts as C, milestones, model_picker, models, reports


class MacFeatures(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.state = {"run": {"workspace": str(self.root), "id": "run1"},
                      "milestones": [{"id": "m1", "title": "Analysis"}],
                      "agents": {"lead": {"role": "manager"}}}

    def test_shared_catalog(self):
        shared = self.root / "shared.yaml"
        shared.write_text("models:\n  a: {backend: claude}\n  b: {backend: codex}\nmodel_aliases: {}\n")
        (self.root / "settings.yaml").write_text("models:\n  a: {backend: agy}\n")
        with patch.dict("os.environ", ORCH_MODEL_SETTINGS=str(shared)):
            data = config.project_settings(self.root)
        self.assertEqual(data["models"]["a"]["backend"], "agy")
        choices = models.choices(data, {"model": "a", "backup": "b", "backup_efforts": {"b": "high"}})
        self.assertEqual(choices[1].effort, "high")
        self.assertNotIn("codex", (self.root / "settings.yaml").read_text())
        self.assertEqual(model_picker._infer_provider_and_model("m", "claude",
                         {"model": "ccs-claude-test--alpha"})[:2], ("test", "ccs-claude-test--alpha"))
        self.assertEqual(model_picker._infer_provider_and_model("c", "codex",
                         {"app_server_args": ["-c", 'model_provider="demo"']})[0], "demo")

    def test_ui_project_keeps_provider_without_copying_settings(self):
        import yaml
        from orch.runtime.hub import materialize_paused_project_config

        shared = self.root / "shared.yaml"
        shared.write_text("models:\n  via-plan:\n    backend: codex\n    backend_options: "
                          "{model: demo, executable: demo-wrapper}\n")
        choice = C.Choice(backend="codex", model="demo", model_id="via-plan", effort="high")
        snap = C.Snapshot(agents={"manager": C.Agent("manager", C.Role.MANAGER, choice=choice)})
        with patch.dict("os.environ", ORCH_MODEL_SETTINGS=str(shared)):
            self.assertTrue(materialize_paused_project_config(self.root, snap))
            settings = config.project_settings(self.root / ".orch")
            agent = yaml.safe_load((self.root / ".orch/agents/manager/agent.yaml").read_text())
            actual = models.choices(settings, agent)[0]
            self.assertEqual((actual.model_id, actual.options["executable"], actual.effort),
                             ("via-plan", "demo-wrapper", "high"))
            self.assertNotIn("demo-wrapper", (self.root / ".orch/settings.yaml").read_text())

    def test_start_releases_lock_and_restores_pause_if_spawn_fails(self):
        import threading
        from types import SimpleNamespace
        from orch.runtime import hub, store
        from orch.runtime.adapters.base import SystemClock

        rd = hub.bootstrap_paused_run(self.root)
        rt = hub.PausedProjectRuntime(rd, self.root)
        slot = SimpleNamespace(board=SimpleNamespace(runtime=rt), workspace=self.root)
        service = SimpleNamespace(resolve_slot=lambda _: slot, _lock=threading.RLock())
        def fail_spawn(*args, **kwargs):
            other = store.Store(rd, SystemClock())
            other.close()
            raise OSError("test spawn failure")
        try:
            with patch.dict("os.environ", ORCH_HUB_NO_AUTO_SPAWN="0"), \
                    patch.object(hub, "materialize_paused_project_config", return_value=True), \
                    patch.object(hub.subprocess, "Popen", side_effect=fail_spawn):
                code, _ = hub.ProjectHub.start_paused_project(service, "demo")
            self.assertEqual(code, 500)
            self.assertTrue(rt.store.snapshot().paused)
        finally:
            rt.store.close()

    def test_provider_aliases(self):
        shared = self.root / "shared.yaml"
        shared.write_text("model_aliases: {alpha-1-2: alpha-1.2, alpha-1-2-lite: alpha-1.2-lite}")
        choice = C.Choice(backend="claude", model="ccs-claude-plan--alpha-1.2[1M]")
        with patch.dict("os.environ", ORCH_MODEL_SETTINGS=str(shared)):
            self.assertTrue(models.same_model(choice, "alpha-1-2"))
            self.assertFalse(models.same_model(choice, "alpha-1-2-lite"))

    def test_parallel_groups(self):
        from orch import boards
        from orch.runtime import migrate, store

        stages = [C.Milestone(f"m{n}", "Step", status=status, checklist_path=f"checklist-m{n}.md")
                  for n, status in enumerate((C.MilestoneStatus.DONE, C.MilestoneStatus.CURRENT,
                                              C.MilestoneStatus.CURRENT, C.MilestoneStatus.PENDING), 1)]
        with self.assertRaises(ValueError):
            milestones.parse_milestones(milestones.render_milestones(stages), stages)
        (self.root / "checklist-m3.md").write_text("## Task 1\n- [ ] Example\n")
        (self.root / "checklist-99.md").write_text("## Task 99\n- [ ] Orphan\n")
        for raw in ([], [{"id": f"m{n}", "flow_after": parents}
                         for n, parents in enumerate(([], ["m1"], ["m1"], ["m2", "m3"]), 1)]):
            state = store.State(snap=C.Snapshot(milestones=stages))
            migrated = migrate.migrate_v1_to_v2(state, self.root, raw).snap
            self.assertEqual(migrated.milestones, [])
            self.assertEqual(migrated.milestone_mode, C.MilestoneMode.SINGLE)
            items = migrated.work_board.items
            self.assertEqual(len(items), 5)
            self.assertEqual(items["am3-1"].parent, "m3")
            self.assertEqual(items["m4"].flow_after, ["m2", "m3"])
            self.assertEqual(items["m2"].flow_after, items["m3"].flow_after)
            items["m2"].status = C.MilestoneStatus.DONE
            self.assertNotIn("m4", boards.ready_assignments(migrated.work_board))
            items["m3"].status = C.MilestoneStatus.DONE
            self.assertIn("m4", boards.ready_assignments(migrated.work_board))

    def test_patrol_only_and_mixed(self):
        mgr = C.Agent("lead", C.Role.MANAGER)
        check = C.Message("p", recipient="lead", text=C.TextRef(C.TextKey.SILENCE_CHECK), reply_turn="t")
        answer = C.Message("r", sender="lead", recipient=C.USER, seq=3, turn="t")
        s = C.Snapshot(agents={"lead": mgr}, messages={"p": check, "r": answer})
        self.assertFalse(C.public_state(s, dashboard=True)["audible_inbox"])
        s.messages["q"] = C.Message("q", sender=C.USER, recipient="lead", reply_turn="t")
        self.assertEqual(C.public_state(s, dashboard=True)["audible_inbox"], {"lead": 3})

    def test_request_and_stale_update(self):
        with patch.object(Path, "home", return_value=self.root):
            skill = self.root / ".codex/skills/report/SKILL.md"
            skill.parent.mkdir(parents=True)
            skill.touch()
            info = reports.describe(self.state, "milestone", "m1")
            body = dict(info, scope="milestone", key="m1", request="Keep figures", id="unique")
            cmd = C.from_dict(C.UserCommand, reports.request_command(self.state, body))
            self.assertEqual(cmd.agent, "lead")
            self.assertIn("~/.codex/skills/report/SKILL.md", cmd.text)
            self.assertIn("reports/run1/m1.md", cmd.text)
            path = self.root / "subpages/Analysis-report.md"
            path.parent.mkdir()
            path.write_text("Original")
            with self.assertRaises(ValueError):
                reports.request_command(self.state, body)
            body.update(reports.describe(self.state, "milestone", "m1"))
            self.assertIn("subpages/Analysis-report.md", reports.request_command(self.state, body)["text"])
            path.write_text("Edited")
            with self.assertRaises(ValueError):
                reports.request_command(self.state, body)

    def test_group_update_keeps_legacy_path(self):
        self.state["milestones"] = []
        self.state["work_board"] = {"items": {"m1": {"id": "m1", "title": "Analysis"},
                                              "am1-1": {"id": "am1-1", "parent": "m1"}}}
        path = self.root / "reports/Analysis-report.md"
        path.parent.mkdir()
        path.write_text("Already generated")
        self.assertEqual(reports.describe(self.state, "assignment", "m1")["path"], "reports/Analysis-report.md")

    def test_symlink_rejected(self):
        (self.root / "reports").symlink_to(self.root)
        with self.assertRaises(ValueError):
            reports.describe(self.state, "milestone", "m1")
