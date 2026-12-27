"""Targeted unit tests for Task 85A (Pass-5 Backend & README: #1, #4, #7, #8, #9, #10)."""
from __future__ import annotations

import json
import os
import shutil
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from orch.runtime import accounts as rt_accounts
from orch.runtime import board as rt_board
from orch.runtime import hub as rt_hub
from orch.runtime import model_picker as rt_picker
from orch.runtime import models as rt_models
from orch.runtime import system_status as rt_sys
from orch.runtime.adapters.agy import AgyAdapter
from orch.runtime.contracts import Choice, Clock


_REALISTIC_AGY_MODELS_OUT = """Fetching available models...
gemini-4-neon-high\tGemini Neon (High)
gemini-4-neon-xhigh\tGemini Neon (XHigh)
gemini-4-neon-medium\tGemini Neon (Medium)
gemini-4-neon-low\tGemini Neon (Low)
gemini-4-carbon-medium\tGemini Carbon (Medium)
gemini-4-carbon-high\tGemini Carbon (High)
gemini-4-carbon-low\tGemini Carbon (Low)
gemini-helium-high\tGemini Helium (High)
gemini-helium-xhigh\tGemini Helium (XHigh)
gemini-helium-medium\tGemini Helium (Medium)
gemini-helium-low\tGemini Helium (Low)
gemini-4-hydrogen-high\tGemini Hydrogen (High)
gemini-4-hydrogen-xhigh\tGemini Hydrogen (XHigh)
gemini-4-hydrogen-medium\tGemini Hydrogen (Medium)
gemini-4-hydrogen-low\tGemini Hydrogen (Low)
gemini-pro-orchestrator-neon\tOrchestrator (Neon)
gemini-pro-orchestrator\tOrchestrator (Carbon)
claude-opus-5-5-low\tClaude Opus 5.5 (Low)
claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)
claude-opus-5-5-high\tClaude Opus 5.5 (High)
claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)
claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)
claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)
"""

_REALISTIC_CLAUDE_CONTROL_RESPONSE = json.dumps({
    "type": "control_response",
    "request_id": "orch-model-discovery",
    "response": {
        "subtype": "success",
        "response": {
            "models": [
                {
                    "value": "default",
                    "displayName": "Default",
                    "resolvedModel": "claude-opus-5-6",
                    "supportsEffort": True,
                    "supportedEffortLevels": ["low", "medium", "high", "xhigh", "max"],
                    "supportsAdaptiveThinking": True,
                },
                {
                    "value": "claude-fable-5-2",
                    "displayName": "Claude Fable 5.2",
                    "supportsEffort": True,
                    "supportedEffortLevels": ["low", "medium", "high", "xhigh", "max"],
                },
                {
                    "value": "sonnet",
                    "displayName": "Sonnet",
                    "resolvedModel": "claude-sonnet-5-6",
                    "supportsEffort": True,
                    "supportedEffortLevels": ["low", "medium", "high", "xhigh"],
                },
                {
                    "value": "haiku",
                    "displayName": "Haiku",
                    "resolvedModel": "claude-haiku-5-5",
                    "supportsEffort": False,
                },
                {
                    "value": "claude-opus-5-6[1m]",
                    "displayName": "Claude Opus 5.6 (1M context)",
                    "supportsEffort": True,
                    "supportedEffortLevels": ["low", "medium", "high", "xhigh", "max"],
                },
                {
                    "value": "cc-update-required-1",
                    "displayName": "Update Required",
                    "disabled": True,
                },
            ]
        },
    },
}) + "\n"


def _make_board(tmp: Path) -> rt_board.Board:
    ws = tmp / "ws"
    ws.mkdir(parents=True, exist_ok=True)
    run_dir = ws / ".orch" / "runs" / "run-1"
    run_dir.mkdir(parents=True, exist_ok=True)
    home = tmp / "home"
    home.mkdir(parents=True, exist_ok=True)
    rt = rt_hub.WorkspaceOnlyRuntime(ws, name="test-proj")
    return rt_board.Board(rt, run_dir=run_dir, home_dir=home)


class TestPass5AutoCreateMdAndBugNotes(unittest.TestCase):
    def test_five_canonical_md_files_auto_create_via_read_file_and_hub_fs(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            b = _make_board(tmp)
            expected = {
                ".orch/goal.md": "# Project Goal\n\n",
                ".orch/golden.md": "# Golden Board\n\n",
                "task-board.md": "# Task Board\n\n",
                "milestones.md": "# Milestones\n\n",
                ".orch/bug-notes.md": "# Bug Notes\n\n",
            }
            for rel, heading in expected.items():
                status, payload = b.read_file(rel)
                self.assertEqual(status, 200, f"read_file failed for {rel}: {payload}")
                self.assertEqual(payload.get("content"), heading)

            # Fresh workspace: test via hub_fs_get(op=stat) and hub_fs_get(op=read_file)
            b2 = _make_board(tmp / "second")
            for rel, heading in expected.items():
                st_code, st_payload = b2.hub_fs_get({"op": ["stat"], "path": [rel]})
                self.assertEqual(st_code, 200, f"hub_fs stat failed for {rel}: {st_payload}")
                self.assertTrue(st_payload.get("exists"), f"expected auto-created exists=True for {rel}")
                rd_code, rd_payload = b2.hub_fs_get({"op": ["read_file"], "path": [rel]})
                self.assertEqual(rd_code, 200, f"hub_fs read_file failed for {rel}: {rd_payload}")
                self.assertEqual(rd_payload.get("content"), heading)

    def test_bug_notes_get_and_post_append(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            b = _make_board(Path(td))
            code, data = b.get_bug_notes()
            self.assertEqual(code, 200)
            self.assertTrue(data["ok"])
            self.assertEqual(data["path"], ".orch/bug-notes.md")
            self.assertEqual(data["content"], "# Bug Notes\n\n")
            self.assertTrue(Path(data["abs_path"]).is_file())

            bad_code, _ = b.post_bug_notes({"note": "   "})
            self.assertEqual(bad_code, 400)

            p_code, p_data = b.post_bug_notes({"note": "Quota popover flickers on refresh"})
            self.assertEqual(p_code, 200)
            self.assertTrue(p_data["ok"])
            self.assertIn("# Bug Notes", p_data["content"])
            self.assertIn("## ", p_data["content"])
            self.assertIn("Quota popover flickers on refresh", p_data["content"])

            p_code2, p_data2 = b.post_bug_notes({"note": "Second bug note"})
            self.assertEqual(p_code2, 200)
            self.assertIn("Quota popover flickers on refresh", p_data2["content"])
            self.assertIn("Second bug note", p_data2["content"])


class TestPass5QuotasAndNamingHydration(unittest.TestCase):
    def setUp(self) -> None:
        rt_sys.clear_system_status_caches()
        rt_accounts.clear_discovery_caches()

    def tearDown(self) -> None:
        rt_sys.clear_system_status_caches()
        rt_accounts.clear_discovery_caches()

    def test_resolve_cli_binary_daemon_fallback_and_mock_respect(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            local_bin = home / ".local" / "bin"
            local_bin.mkdir(parents=True)
            fake_agy = local_bin / "agy"
            fake_agy.write_text("#!/bin/sh\necho 1.6.0\n", encoding="utf-8")
            fake_agy.chmod(0o755)

            # Mock which_fn=lambda _: None must still return "" (no filesystem fallback)
            self.assertEqual(rt_sys.resolve_cli_binary("agy", which_fn=lambda _: None, home_dir=home), "")

            # Real shutil.which returning None falls back to ~/.local/bin/agy
            with mock.patch("orch.runtime.system_status.shutil.which", return_value=None):
                # Rebind default which_fn check by passing system_status.shutil.which directly
                found = rt_sys.resolve_cli_binary("agy", which_fn=rt_sys.shutil.which, home_dir=home)
                self.assertEqual(found, str(fake_agy))

    def test_resolve_host_proxy_fallback_listening_closed_and_existing(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            claude_dir = home / ".claude"
            claude_dir.mkdir(parents=True)
            (claude_dir / "settings.json").write_text(
                json.dumps({
                    "env": {
                        "HTTPS_PROXY": "http://127.0.0.1:18999",
                    }
                }),
                encoding="utf-8",
            )

            # 1) Existing HTTPS_PROXY in base_env -> untouched ({})
            self.assertEqual(
                rt_sys.resolve_host_proxy_fallback({"HTTPS_PROXY": "http://10.0.0.1:8080"}, home_dir=home),
                {},
            )

            # 2) Listening loopback proxy -> injected with HTTP_PROXY, HTTPS_PROXY, NO_PROXY
            class _DummySock:
                def __enter__(self):
                    return self

                def __exit__(self, *_a):
                    return False

            with mock.patch("orch.runtime.system_status.socket.create_connection", return_value=_DummySock()):
                patch = rt_sys.resolve_host_proxy_fallback({"PATH": "/usr/bin"}, home_dir=home)
            self.assertEqual(patch["HTTP_PROXY"], "http://127.0.0.1:18999")
            self.assertEqual(patch["HTTPS_PROXY"], "http://127.0.0.1:18999")
            self.assertEqual(patch["NO_PROXY"], "localhost,127.0.0.1,::1")
            self.assertEqual(patch["no_proxy"], "localhost,127.0.0.1,::1")

            # 3) Closed loopback proxy -> skipped ({})
            with mock.patch("orch.runtime.system_status.socket.create_connection", side_effect=OSError("refused")):
                self.assertEqual(
                    rt_sys.resolve_host_proxy_fallback({"PATH": "/usr/bin"}, home_dir=home),
                    {},
                )

    def test_collect_agy_quota_sets_path_and_disable_auto_update(self) -> None:
        seen_envs = []

        def fake_runner(args, timeout, env):
            seen_envs.append(dict(env))
            if "--version" in args:
                return 0, "1.6.0\n", ""
            payload = {
                "status": "SUCCESS",
                "command": {
                    "name": "usage",
                    "data": {
                        "groups": [
                            {
                                "name": "Gemini",
                                "buckets": [
                                    {
                                        "id": "b1",
                                        "name": "5h Limit Remaining",
                                        "window": "5h",
                                        "remaining_fraction": 0.7,
                                        "reset_time": "2026-12-27T18:00:00Z",
                                    }
                                ],
                            }
                        ]
                    },
                }
            }
            return 0, json.dumps(payload), ""

        res = rt_sys.collect_agy_quota(
            which_fn=lambda name: "/custom/bin/agy" if name == "agy" else None,
            run_cmd_fn=fake_runner,
            env={"PATH": "/usr/bin"},
        )
        self.assertEqual(res["status"], "ok")
        self.assertEqual(res["session"]["used_percent"], 30.0)
        self.assertTrue(seen_envs)
        self.assertTrue(seen_envs[0]["PATH"].startswith("/custom/bin"))
        self.assertEqual(seen_envs[0]["AGY_CLI_DISABLE_AUTO_UPDATE"], "true")

    def test_quotas_zero_and_single_provider_refresh_preserve_siblings_and_stale(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            b = _make_board(tmp)
            home = b.home_dir.resolve()
            now_mono = time.monotonic()

            # Seed _QUOTA_CACHE with Claude and AGY snapshots
            claude_cached = {
                "provider": "claude",
                "status": "ok",
                "session": {"used_percent": 22.0, "window_minutes": 300, "resets_at": 1700000000000},
                "weekly": {"used_percent": 14.0, "window_minutes": 10080, "resets_at": 1700500000000},
                "plan": "Max",
                "updated_at": 1700000000000,
            }
            agy_cached = {
                "provider": "agy",
                "status": "ok",
                "session": {"used_percent": 35.0, "window_minutes": 300, "resets_at": 1700000000000},
                "weekly": {"used_percent": 10.0, "window_minutes": 10080, "resets_at": 1700500000000},
                "buckets": [{"id": "g1", "name": "Gemini", "used_percent": 35.0, "window_minutes": 300}],
                "updated_at": 1700000000000,
            }
            with rt_sys._CACHE_LOCK:
                rt_sys._QUOTA_CACHE[(str(home), "claude")] = (now_mono, dict(claude_cached))
                rt_sys._QUOTA_CACHE[(str(home), "agy")] = (now_mono, dict(agy_cached))

            # 1) quotas=0 returns cached quotas immediately without calling collect_provider_quotas
            with mock.patch("orch.runtime.system_status.collect_provider_quotas") as m_live:
                payload = b.hub_accounts_get({"quotas": ["0"]})
                m_live.assert_not_called()
            self.assertEqual(payload["usage"]["claude"]["session"]["used_percent"], 22.0)
            self.assertEqual(payload["usage"]["agy"]["session"]["used_percent"], 35.0)

            # 2) Single-provider refresh (?provider=codex&refresh=1) preserves Claude & AGY cached windows
            codex_live = {
                "provider": "codex",
                "status": "ok",
                "session": {"used_percent": 41.0, "window_minutes": 300, "resets_at": 1700000000000},
                "weekly": {"used_percent": 19.0, "window_minutes": 10080, "resets_at": 1700500000000},
                "plan": "Pro",
                "updated_at": 1700000001000,
            }
            with mock.patch("orch.runtime.system_status.collect_provider_quotas", return_value={"codex": codex_live}):
                payload2 = b.hub_accounts_get({"provider": ["codex"], "refresh": ["1"]})
            self.assertEqual(payload2["usage"]["codex"]["session"]["used_percent"], 41.0)
            self.assertEqual(payload2["usage"]["claude"]["session"]["used_percent"], 22.0)
            self.assertEqual(payload2["usage"]["agy"]["session"]["used_percent"], 35.0)

            # 3) Transient refresh error on Claude preserves prior ok windows with stale=True
            def fail_http(*_a, **_kw):
                raise RuntimeError("timed out")

            (home / ".claude").mkdir(parents=True, exist_ok=True)
            (home / ".claude" / ".credentials.json").write_text(
                json.dumps({"claudeAiOauth": {"accessToken": "tok-123"}}), encoding="utf-8"
            )
            res_map = rt_sys.collect_provider_quotas(
                home_dir=home,
                backends=["claude"],
                refresh=True,
                http_get_fn=fail_http,
            )
            self.assertEqual(res_map["claude"]["status"], "ok")
            self.assertTrue(res_map["claude"].get("stale"))
            self.assertEqual(res_map["claude"]["session"]["used_percent"], 22.0)

    def test_hub_projects_hydrates_naming_model(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            b = _make_board(tmp)
            ws = b._workspace_dir()
            assert ws is not None
            rt_accounts.set_naming_model(ws, {"backend": "claude", "model": "claude-haiku-5-5", "effort": "low"})
            hub = rt_hub.ProjectHub(b, hub_registry_path=tmp / "reg.json", enable_sibling_probe=False)
            data = hub.list_workspaces()
            self.assertTrue(data["ok"])
            self.assertEqual(len(data["projects"]), 1)
            nm = data["projects"][0]["naming_model"]
            self.assertEqual(nm["model"], "claude-haiku-5-5")
            self.assertEqual(nm["backend"], "claude")


class TestPass5ModelDiscoveryAndEfforts(unittest.TestCase):
    def setUp(self) -> None:
        rt_accounts.clear_discovery_caches()

    def tearDown(self) -> None:
        rt_accounts.clear_discovery_caches()

    def test_agy_models_discovery_all_8_families_and_efforts(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)

            def fake_run(args, timeout):
                self.assertGreaterEqual(timeout, 8.0)
                return 0, _REALISTIC_AGY_MODELS_OUT

            disc = rt_accounts.discover_cli_models(
                home_dir=home,
                which_fn=lambda exe: "/usr/local/bin/agy" if exe == "agy" else None,
                run_fn=fake_run,
                probe_cli=True,
            )
            agy_models = {m.model: m for m in disc["agy"]}
            self.assertEqual(len(agy_models), 8)
            self.assertEqual(agy_models["gemini-4-neon-high"].efforts, ["low", "medium", "high", "xhigh"])
            self.assertEqual(agy_models["gemini-4-carbon-high"].efforts, ["low", "medium", "high"])
            self.assertEqual(agy_models["gemini-helium-high"].efforts, ["low", "medium", "high", "xhigh"])
            self.assertEqual(agy_models["gemini-4-hydrogen-high"].efforts, ["low", "medium", "high", "xhigh"])
            self.assertEqual(agy_models["gemini-pro-orchestrator-neon"].efforts, [])
            self.assertEqual(agy_models["gemini-pro-orchestrator"].efforts, [])
            self.assertEqual(agy_models["claude-opus-5-5-high"].efforts, ["low", "medium", "high"])
            self.assertEqual(agy_models["claude-sonnet-5-5-high"].efforts, ["low", "medium", "high"])
            self.assertEqual(agy_models["claude-opus-5-5-high"].provider, "Anthropic")
            self.assertEqual(agy_models["gemini-helium-high"].provider, "Google")

            # Fallback catalog (probe_cli=False) also exposes all 8 families
            disc_fallback = rt_accounts.discover_cli_models(
                home_dir=home,
                which_fn=lambda exe: "/usr/local/bin/agy" if exe == "agy" else None,
                probe_cli=False,
            )
            fb_models = {m.model: m for m in disc_fallback["agy"]}
            self.assertEqual(len(fb_models), 8)
            self.assertEqual(fb_models["gemini-pro-orchestrator-neon"].efforts, [])
            self.assertEqual(fb_models["gemini-helium-high"].efforts, ["low", "medium", "high", "xhigh"])

    def test_claude_live_control_response_discovery_and_builtin_merge(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)

            def fake_run(args, timeout):
                self.assertIn("--input-format", args)
                self.assertIn("stream-json", args)
                return 0, _REALISTIC_CLAUDE_CONTROL_RESPONSE

            disc = rt_accounts.discover_cli_models(
                home_dir=home,
                which_fn=lambda exe: "/usr/local/bin/claude" if exe == "claude" else None,
                run_fn=fake_run,
                probe_cli=True,
            )
            c_models = {m.model: m for m in disc["claude"]}
            for mid in (
                "claude-opus-5-6",
                "claude-fable-5-2",
                "claude-sonnet-5-6",
                "claude-haiku-5-5",
                "claude-opus-5-6[1m]",
                "claude-opus-5-5",
                "claude-sonnet-5-5",
                "claude-opus-4-6",
                "claude-sonnet-4-6",
                "claude-haiku-4-5",
            ):
                self.assertIn(mid, c_models, f"missing Claude model {mid}")
            self.assertNotIn("cc-update-required-1", c_models)
            self.assertEqual(c_models["claude-opus-5-6"].efforts, ["low", "medium", "high", "xhigh", "max"])
            self.assertEqual(c_models["claude-haiku-5-5"].efforts, [])

    def test_agy_adapter_and_same_model_helium_and_orchestrator(self) -> None:
        class _FakeClock:
            def now(self) -> float:
                return 0.0

        adapter = AgyAdapter(_FakeClock())
        args_helium_stem = adapter._args(Choice("agy", "Google", "gemini-helium", "xhigh"), None)
        self.assertIn("--model", args_helium_stem)
        self.assertEqual(args_helium_stem[args_helium_stem.index("--model") + 1], "gemini-helium-xhigh")
        self.assertNotIn("--effort", args_helium_stem)

        args_helium_suff = adapter._args(Choice("agy", "Google", "gemini-helium-high", "xhigh"), None)
        self.assertEqual(args_helium_suff[args_helium_suff.index("--model") + 1], "gemini-helium-xhigh")

        args_orch = adapter._args(Choice("agy", "Google", "gemini-pro-orchestrator-neon", ""), None)
        self.assertEqual(args_orch[args_orch.index("--model") + 1], "gemini-pro-orchestrator-neon")
        self.assertNotIn("--effort", args_orch)

        self.assertTrue(rt_models.same_model(Choice("agy", "Google", "gemini-helium", "xhigh"), "gemini-helium-xhigh"))
        self.assertTrue(rt_models.same_model(Choice("agy", "Google", "gemini-helium-high", "xhigh"), "gemini-helium-xhigh"))
        self.assertTrue(rt_models.same_model(Choice("agy", "Google", "gemini-pro-orchestrator-neon", ""), "gemini-pro-orchestrator-neon"))
        self.assertEqual(rt_picker._agy_family_efforts("gemini-pro-orchestrator-neon"), ())
        self.assertEqual(rt_picker._agy_family_efforts("gemini-helium"), ("low", "medium", "high", "xhigh"))
        self.assertEqual(rt_picker._agy_family_efforts("claude-opus-5-5-high"), ("low", "medium", "high"))


class TestPass5ReadmeMainAndLegacy(unittest.TestCase):
    def test_readme_main_install_and_v1_legacy_note(self) -> None:
        readme = (Path(__file__).resolve().parents[1] / "README.md").read_text(encoding="utf-8")
        self.assertIn('pip install "git+https://github.com/zihao-jing/Orch.git"', readme)
        self.assertIn("v1-legacy", readme)
        self.assertIn("git checkout v1-legacy", readme)


if __name__ == "__main__":
    unittest.main()
