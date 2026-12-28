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

    def test_migrated_label_and_claude_discovery_providers(self):
        from orch.runtime import accounts

        self.assertEqual(model_picker.infer_provider_from_label("qwen4-max（CNY 10/30 /1M，千问）"), "千问")
        self.assertEqual(model_picker.infer_provider_from_label("doubao-seed-2.1-lite（0.5×; audio: 4.5，Ark）"), "Ark")
        self.assertEqual(model_picker.infer_provider_from_label("qwen4-max（千问AI平台（按量付费））"), "千问AI平台（按量付费）")
        self.assertEqual(model_picker.infer_provider_from_label("Ccs Claude Glm (1M context)"), "")

        settings = {
            "models": {
                "qwen4-max-qianwen": {
                    "backend": "claude",
                    "label": "qwen4-max（CNY 10/30 /1M，千问）",
                    "backend_options": {"model": "qwen4-max", "effort": "high"},
                },
                "glm-5.3-zenmux": {
                    "backend": "claude",
                    "label": "glm-5.3（ZenMux）",
                    "backend_options": {"model": "z-ai/glm-5.3"},
                },
                "doubao-seed-2.1-lite-ark": {
                    "backend": "claude",
                    "label": "doubao-seed-2.1-lite（0.5×; audio: 4.5，Ark）",
                    "backend_options": {"model": "doubao-seed-2.1-lite"},
                },
                "gpt-5.6-luna-cch": {
                    "backend": "codex",
                    "label": "gpt-5.6-luna（CCH）",
                    "backend_options": {"model": "gpt-5.6-luna"},
                },
                "deepseek-v4.1-flash-qianwen": {
                    "backend": "claude",
                    "label": "deepseek-v4.1-flash-1017（千问）",
                    "backend_options": {"model": "ccs-claude-qianwenai--deepseek-v4.1-flash-1017"},
                },
            }
        }
        listed = {
            "claude": [
                C.ModelInfo(id="glm-5.3-zenmux", backend="claude", model="z-ai/glm-5.3", label="glm-5.3（ZenMux）"),
            ]
        }
        picker = model_picker.build_picker_catalog(settings, listed, include_discovered=True, which_fn=lambda e: f"/usr/bin/{e}")
        by_id = {m.id: m for m in picker}
        self.assertEqual(by_id["qwen4-max-qianwen"].provider, "千问")
        self.assertEqual((by_id["glm-5.3-zenmux"].provider, by_id["glm-5.3-zenmux"].model), ("ZenMux", "glm-5.3"))
        self.assertEqual(by_id["doubao-seed-2.1-lite-ark"].provider, "Ark")
        self.assertEqual(by_id["gpt-5.6-luna-cch"].provider, "CCH")
        self.assertEqual(by_id["deepseek-v4.1-flash-qianwen"].provider, "千问")
        self.assertNotIn("discovered:claude:z-ai/glm-5.3", by_id)

        fake_claude = [
            ("ccs-claude-qianwenai--qwen3.8-max[1M]", "qwen3.8-max（千问AI平台）", ["low", "high"], "high"),
            ("ccs-claude-glm--glm-5.4[1m]", "Ccs Claude Glm Glm 5.4 (1M context)", ["high"], "high"),
            ("claude-opus-5-6", "Claude Opus 5.6", ["high"], "high"),
        ]
        with patch.object(accounts, "_probe_claude_models", return_value=fake_claude):
            discovered = accounts._discover_models_for_backend("claude", "/usr/bin/claude", self.root, probe_cli=True)
        disc_by_model = {m.model: m for m in discovered}
        self.assertEqual(disc_by_model["ccs-claude-qianwenai--qwen3.8-max[1M]"].provider, "千问AI平台")
        self.assertEqual(disc_by_model["ccs-claude-glm--glm-5.4[1m]"].provider, "glm")
        self.assertEqual(disc_by_model["claude-opus-5-6"].provider, "Anthropic")

        # Also check Board.models_catalog() fallback inference for snap.catalog entries missing from settings.yaml
        from orch.runtime import board as rt_board
        fake_board = object.__new__(rt_board.Board)
        fake_board.home_dir = self.root
        fake_board._settings_dict = lambda: {}
        fake_board.dashboard_state = lambda: {
            "catalog": [
                {
                    "id": "deepseek-flash-deepseek",
                    "backend": "claude",
                    "provider": "",
                    "model": "ccs-claude-deepseek--deepseek-flash",
                    "label": "DeepSeek V4.1 Flash 1214（DeepSeek 官方按量）",
                    "efforts": ["high"],
                    "default_effort": "high",
                }
            ],
            "agents": {},
        }
        res = rt_board.Board.models_catalog(fake_board, include_discovered=False)
        self.assertEqual([m["provider"] for m in res["models"]], ["DeepSeek 官方按量"])

    def test_add_advisor_persists_advisor_role(self):
        import yaml
        from orch.runtime import engine as rt_engine, workers

        worker_dir = self.root / ".orch" / "agents" / "worker"
        worker_dir.mkdir(parents=True)
        (worker_dir / "agent.yaml").write_text("role: worker\nmodel: m1\n", encoding="utf-8")
        snap = C.Snapshot(
            run=C.RunInfo(workspace=str(self.root)),
            agents={
                "worker": C.Agent("worker", C.Role.WORKER, "worker-1", str(self.root), "never",
                                  C.Lifecycle.OPEN, choice=C.Choice(backend="claude", model="m1"))
            },
            catalog=[C.ModelInfo(id="m1", backend="claude", model="m1", label="m1")],
        )
        cmd = C.from_dict(C.UserCommand, {
            "id": "adv-1",
            "type": "WorkerAdd",
            "role": "advisor",
            "model_id": "m1",
        })
        acts = workers.decide(snap, cmd, (), {"m1": C.Choice(backend="claude", model="m1", model_id="m1")})
        add_act = next(a for a in acts if isinstance(a, C.AddWorker))
        self.assertEqual(add_act.agent.role, C.Role.ADVISOR)
        self.assertEqual(add_act.agent.id, "advisor-1")

        fake_engine = object.__new__(rt_engine.Engine)
        fake_engine.store = type("S", (), {"snapshot": lambda _self: snap})()
        rt_engine.Engine._effect_action(fake_engine, C.Intent(id="i1", action=add_act), replay=False)
        saved = yaml.safe_load((self.root / ".orch" / "agents" / "advisor-1" / "agent.yaml").read_text())
        self.assertEqual(saved["role"], "advisor")

    def test_readonly_hub_forwards_assignment_upsert(self):
        from orch.runtime import board as rt_board, engine as rt_engine

        submitted = []

        class _RoStore:
            readonly = True

        class _RoRuntime:
            _store = _RoStore()

            def submit(self, cmd):
                submitted.append(cmd)
                return {"ok": True, "data": {"item": {"id": "t1", "status": "done"}, "work_board": {"items": {}}}}

        b = object.__new__(rt_board.Board)
        b.runtime = _RoRuntime()
        b.invalidate_state = lambda: None
        status, payload = rt_board.Board.handle_assignments(b, {"action": "upsert", "id": "t1", "status": "done"})
        self.assertEqual(status, 200)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["item"]["status"], "done")
        self.assertEqual(len(submitted), 1)
        self.assertIsInstance(submitted[0], C.AssignmentAction)
        self.assertEqual(submitted[0].action, "upsert")
        # Round-trip through UserCommand serialization (as Viewer -> commands/ -> Engine does)
        decoded = C.from_dict(C.UserCommand, C.to_dict(submitted[0]))
        self.assertIsInstance(decoded, C.AssignmentAction)
        self.assertEqual(decoded.payload["status"], "done")

        # Controller-side execution via Engine._assignment_command
        fake_engine = object.__new__(rt_engine.Engine)
        fake_engine.run_dir = self.root

        class _RwStore:
            def upsert_assignment(self, aid, *, mark_ui_dirty=False, **patch):
                return C.WorkItem(id=aid, status=patch["status"])

            def snapshot(self):
                return C.Snapshot()

        fake_engine.store = _RwStore()
        replies = rt_engine.Engine._assignment_command(fake_engine, decoded)
        self.assertTrue(replies[0].ok)
        self.assertEqual(replies[0].data["item"]["status"], "done")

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

    def test_fixer_silent_reply_does_not_create_unread_or_sound(self):
        fixer = C.Agent("fixer-1", C.Role.FIXER)
        check = C.Message("fc", recipient="fixer-1", text=C.TextRef(C.TextKey.FIXER_CHECK), reply_turn="ft")
        answer = C.Message("fr", sender="fixer-1", recipient=C.USER, seq=7, turn="ft")
        turn = C.Turn(id="ft", agent="fixer-1", status=C.TurnStatus.OK, reply=C.Reply(text="<silent/>"))
        s = C.Snapshot(agents={"fixer-1": fixer}, messages={"fc": check, "fr": answer}, turns={"fixer-1": turn})
        pub = C.public_state(s, dashboard=True)
        self.assertEqual(pub["inbox_seqs"], [])
        self.assertEqual(pub["inbox_by_agent"], {})
        self.assertEqual(pub["audible_inbox"], {})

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

    def test_switch_model_preserves_backup_effort(self):
        from orch.runtime import engine as rt_engine

        eng = object.__new__(rt_engine.Engine)
        eng.settings = {
            "models": {
                "primary-m": {"backend": "agy", "backend_options": {"model": "gemini-4-hydrogen", "effort": "low"}},
                "backup-m": {"backend": "claude", "backend_options": {"model": "glm-5.3-flash", "effort": "low"}},
            }
        }
        primary = C.Choice("agy", "", "gemini-4-hydrogen", "low", "primary-m")
        backup = C.Choice("claude", "", "glm-5.3-flash", "low", "backup-m", name="backup-m")
        agent = C.Agent("monitor", C.Role.MONITOR, choice=primary, choices=[primary, backup])
        saved = {}

        class FakeStore:
            def set_agent(self, aid, **kwargs):
                saved[aid] = kwargs

        eng.store = FakeStore()
        agent_yaml = self.root / "agent.yaml"
        agent_yaml.write_text("model: primary-m\nbackend_options:\n  effort: low\n")
        eng._agent_yaml = lambda _aid: agent_yaml
        cmd = C.SwitchModel("monitor", 1.0, "cmd-1", model="primary-m", effort="low", backups=("backup-m@high",))
        actions = eng._switch_model(C.Snapshot(agents={"monitor": agent}), agent, cmd)
        self.assertTrue(actions and actions[0].ok)
        self.assertEqual(saved["monitor"]["choices"][1].model_id, "backup-m")
        self.assertEqual(saved["monitor"]["choices"][1].effort, "high")
        persisted = agent_yaml.read_text()
        self.assertIn("backup: backup-m", persisted)
        self.assertIn("backup-m: high", persisted)

    def test_hub_rename_workspace(self):
        from orch.runtime import hub as rt_hub

        h = object.__new__(rt_hub.ProjectHub)
        h._lock = rt_hub.threading.RLock()
        slot = rt_hub.ProjectSlot(
            id="documents", name="Documents", workspace=self.root, mode="proxy", is_primary=True
        )
        h._slots = {"documents": slot}
        h._order = ["documents"]
        h._active_id = "documents"
        h._save_registry = lambda: None
        code, res = h.handle_workspaces_post({"action": "rename", "project_id": "documents", "name": "量子纠错"})
        self.assertEqual(code, 200)
        self.assertTrue(res["ok"])
        self.assertEqual(slot.name, "量子纠错")
        bad_code, _ = h.handle_workspaces_post({"action": "rename", "project_id": "documents", "name": "   "})
        self.assertEqual(bad_code, 400)
