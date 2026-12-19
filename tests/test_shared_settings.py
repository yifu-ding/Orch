"""Project entry points must not touch per-workspace settings, even on failure."""
import io
import os
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

import yaml

from orch import cli, config
from orch.runtime import models
from orch.runtime.adapters.mock import FakeClock
from orch.runtime.engine import Engine
from orch.runtime.migrate import build_snapshot


class SharedSettings(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.project = self.root / "project"
        self.local = self.project / ".orch"
        self.shared = self.root / "checkout" / "settings.yaml"
        self.shared.parent.mkdir()
        self.write_catalog("first")
        override = patch.object(config, "SETTINGS_PATH", self.shared)
        override.start()
        self.addCleanup(override.stop)
        self.addCleanup(models.set_model_aliases)
        for name in ("manager", "critic", "worker"):
            path = self.local / "agents" / name / "agent.yaml"
            path.parent.mkdir(parents=True)
            path.write_text(f"role: {name}\nmodel: main\n" + ("goal: test\n" if name == "manager" else ""))

    def write_catalog(self, label):
        self.shared.write_text(yaml.safe_dump({
            "models": {"main": {"backend": "mock", "label": label, "backend_options": {"model": "correct"}}},
            "retry_waits": [7], "model_aliases": {"reported": "correct"}
        }))

    def test_validate_and_start_without_any_local_settings_access(self):
        old = Path.cwd()
        self.addCleanup(os.chdir, old)
        os.chdir(self.local)
        siblings = [self.local / ("settings." + ext) for ext in ("yaml", "json", "yml")]
        read = Path.open

        def guarded(path, *args, **kwargs):
            self.assertNotIn(path.resolve(), siblings)
            return read(path, *args, **kwargs)

        for value in (None, "models: [", "models: {main: {backend: claude}}"):
            if value:
                for path in siblings:
                    path.write_text(value)
            with self.subTest(value=value), patch.object(Path, "open", guarded), redirect_stdout(io.StringIO()):
                self.assertEqual(cli.main(["validate", "."]), 0)
                cfg = config.load_config(str(self.project))
                self.assertEqual(cfg.monitors[0].agent("manager").backend_options["model"], "correct")
                with patch.object(cli, "_run_new_runtime", return_value=0) as run:
                    cli.main(["run", str(self.project), "--resume"])
                    self.assertEqual(run.call_args.args[1].settings["retry_waits"], [7])
            for path in siblings:
                self.assertEqual(path.read_text() if path.exists() else None, value)

    def test_bad_shared_settings_never_fall_back_or_start(self):
        (self.local / "settings.yaml").write_bytes(self.shared.read_bytes())
        self.shared.unlink()
        for text in (None, "", "models: [", "models: {}", "models: {x: {backend: missing}}",
                     "models: {x: {}, x: {}}", "models: {x: {}}\nretry_waits: [-1]"):
            if text is not None:
                self.shared.write_text(text)
            with self.subTest(text=text), patch.object(cli, "_run_new_runtime") as run:
                for args in (["validate"], ["run"], ["run", "--resume"]):
                    with self.assertRaises(SystemExit) as error:
                        cli.main([*args, str(self.project)])
                    self.assertIn(str(self.shared), str(error.exception))
                run.assert_not_called()
                with self.assertRaises(SystemExit):
                    cli.main(["init", str(self.root / "new"), "--project"])
                self.assertFalse((self.root / "new").exists())

    def test_init_force_cannot_overwrite_settings(self):
        original = self.shared.read_bytes()
        for path in (self.shared, self.local / "settings.yaml"):
            with self.assertRaises(SystemExit):
                cli.main(["init", str(path), "--force"])
        self.assertEqual(self.shared.read_bytes(), original)
        self.assertFalse((self.local / "settings.yaml").exists())

    def test_single_file_cannot_override_the_checkout_catalog(self):
        path = self.root / "workflow.yaml"
        path.write_text(yaml.safe_dump({
            "models": {"main": {"backend": "claude"}}, "retry_waits": [999],
            "monitors": [{"name": "test", "workspace": str(self.project), "goal": "g",
                          "controller": {"mode": "managed"},
                          "agents": [{"role": name, "name": name, "model": "main"}
                                     for name in ("manager", "critic", "worker")]}]}))
        cfg = config.load_config(str(path))
        self.assertEqual(cfg.settings, config.project_settings())
        self.assertTrue(all(a.backend == "mock" for a in cfg.monitors[0].agents))

    def test_shared_edits_on_new_run_and_resume_preserve_current_choice(self):
        clock = FakeClock()
        run = self.root / "run"
        for index, label in enumerate(("first", "second")):
            self.write_catalog(label)
            cfg = config.load_config(str(self.project))
            engine = Engine(run, clock, {}, dict(cfg.settings, list_models=False), modules=[])
            initial = build_snapshot(cfg.monitors[0], run, clock, cfg.settings) if not index else None
            engine.start(initial)
            try:
                snap = engine.store.snapshot()
                self.assertEqual([m.label for m in snap.catalog], [label])
                self.assertEqual(snap.agents["worker"].choice.model, "correct")
                self.assertEqual(snap.settings.retry_waits, [7])
            finally:
                engine.close()
        self.assertFalse(list(self.local.glob("settings.*")))
        self.assertFalse((self.local / "migration.json").exists())
