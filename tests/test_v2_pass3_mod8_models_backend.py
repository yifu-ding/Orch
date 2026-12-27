"""Targeted offline unit tests for Task 62 (Pass-3 Module 8 Python Backend).

Covers dynamic multi-provider discovery, effort mapping (qwen4-max xhigh & agy families),
clean provider labels, agy same_model(), QwenAdapter routing hints, and live resolution
of cli_discovered models across SwitchModel / ChooseModel / WorkerAdd / agent.yaml restart.
"""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from orch.runtime import accounts as rt_accounts
from orch.runtime import contracts as C
from orch.runtime import model_picker
from orch.runtime import models as rt_models
from orch.runtime import workers as rt_workers
from orch.runtime.adapters.agy import AgyAdapter
from orch.runtime.adapters.claude import QwenAdapter


class TestModule8MultiProviderDiscovery(unittest.TestCase):
    def setUp(self) -> None:
        rt_accounts.clear_discovery_caches()

    def tearDown(self) -> None:
        rt_accounts.clear_discovery_caches()

    def test_qwen_multi_provider_discovery_labels_and_routes(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            qdir = home / ".qwen"
            qdir.mkdir(parents=True)
            (qdir / "settings.json").write_text(
                json.dumps({
                    "modelProviders": {
                        "openai": [
                            {
                                "id": "qwen4-max",
                                "name": "Qwen4-Max (DashScope)",
                                "baseUrl": "https://dashscope.aliyuncs.com/compatible-mode/v1",
                                "envKey": "DASHSCOPE_WS_API_KEY",
                                "wireApi": "chat-completions",
                            },
                            {
                                "id": "qwen/qwen4-max",
                                "name": "Qwen4-Max (ZenMux)",
                                "baseUrl": "https://zenmux.ai/api/v1",
                                "envKey": "ZENMUX_API_KEY",
                            },
                            {
                                "id": "deepseek-v4.1-flash",
                                "name": "DeepSeek V4.1 Flash (token plan)",
                                "baseUrl": "https://token-plan.example.com/v1",
                                "envKey": "TP_API_KEY",
                            },
                            {
                                "id": "primus-ds",
                                "name": "DeepSeek Primus (primus gateway)",
                                "baseUrl": "https://primus-gateway-api.alibaba-inc.com/api/v1/proxy/v1",
                                "envKey": "PRIMUS_API_KEY",
                            },
                        ],
                        "anthropic": [
                            {
                                "id": "deepseek-v4.1-flash",
                                "name": "DeepSeek V4.1 Flash",
                                "baseUrl": "https://llm-chat-api.alibaba-inc.com/anthropic",
                                "envKey": "LLMCHAT_ANTHROPIC_API_KEY",
                            },
                        ],
                    }
                }),
                encoding="utf-8",
            )
            (qdir / "model-registry.json").write_text(
                json.dumps({"models": [{"id": "qwen3.8-max", "name": "Qwen3.8 Max"}]}),
                encoding="utf-8",
            )

            discovered = rt_accounts.discover_cli_models(
                home_dir=home,
                which_fn=lambda exe: "/usr/bin/qwen" if exe == "qwen" else None,
                probe_cli=False,
            )
            qmodels = discovered["qwen"]
            by_pm = {(m.provider, m.model): m for m in qmodels}

            # Clean provider labels & stripped redundant parentheticals
            self.assertIn(("DashScope", "qwen4-max"), by_pm)
            self.assertEqual(by_pm[("DashScope", "qwen4-max")].label, "Qwen4-Max")
            self.assertEqual(by_pm[("DashScope", "qwen4-max")].efforts, ["low", "medium", "high", "xhigh"])
            self.assertEqual(by_pm[("DashScope", "qwen4-max")].default_effort, "high")

            self.assertIn(("ZenMux", "qwen/qwen4-max"), by_pm)
            self.assertEqual(by_pm[("ZenMux", "qwen/qwen4-max")].label, "Qwen4-Max")

            # Same model ID preserved across multiple providers (Token Plan vs LLM Chat)
            self.assertIn(("Token Plan", "deepseek-v4.1-flash"), by_pm)
            self.assertEqual(by_pm[("Token Plan", "deepseek-v4.1-flash")].label, "DeepSeek V4.1 Flash")
            self.assertEqual(by_pm[("Token Plan", "deepseek-v4.1-flash")].efforts, ["low", "medium", "high"])
            self.assertIn(("LLM Chat", "deepseek-v4.1-flash"), by_pm)

            self.assertIn(("Primus Gateway", "primus-ds"), by_pm)
            self.assertEqual(by_pm[("Primus Gateway", "primus-ds")].label, "DeepSeek Primus")

            # Registry model also present with xhigh
            self.assertIn(("DashScope", "qwen3.8-max"), by_pm)
            self.assertIn("xhigh", by_pm[("DashScope", "qwen3.8-max")].efforts)

            # Non-secret routing hints resolved cleanly without leaking secrets
            routes = rt_accounts.discover_qwen_provider_routes(home_dir=home)
            self.assertEqual(routes["qwen.dashscope.qwen4-max"]["auth_type"], "openai")
            self.assertEqual(routes["qwen.dashscope.qwen4-max"]["base_url"], "https://dashscope.aliyuncs.com/compatible-mode/v1")
            self.assertEqual(routes["qwen.llm-chat.deepseek-v4.1-flash"]["auth_type"], "anthropic")

    def test_agy_family_collapsing_and_opencode_and_codex_discovery(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            (home / ".codex").mkdir(parents=True)
            (home / ".codex" / "models_cache.json").write_text(
                json.dumps({
                    "models": [
                        {
                            "slug": "gpt-5.4-codex",
                            "display_name": "GPT-5.4 Codex",
                            "supported_reasoning_levels": ["low", "medium", "high", "xhigh"],
                            "default_reasoning_level": "high",
                        }
                    ]
                }),
                encoding="utf-8",
            )

            agy_stdout = "\n".join([
                "gemini-4-neon-high\tGemini Neon (High)",
                "gemini-4-neon-xhigh\tGemini Neon (XHigh)",
                "gemini-4-neon-medium\tGemini Neon (Medium)",
                "gemini-4-neon-low\tGemini Neon (Low)",
                "gemini-4-carbon-medium\tGemini Carbon (Medium)",
                "gemini-4-carbon-high\tGemini Carbon (High)",
                "gemini-4-carbon-low\tGemini Carbon (Low)",
                "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
                "claude-opus-5-5-low\tClaude Opus 5.5 (Low)",
                "claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)",
                "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
            ])
            opencode_stdout = "\n".join([
                "opencode/deepseek-v4.1-flash-free",
                "alibaba-token-plan-cn/qwen3.7-max",
            ])

            def fake_run(args, timeout):
                if args[0] == "/usr/bin/agy":
                    return 0, agy_stdout
                if args[0] == "/usr/bin/opencode":
                    return 0, opencode_stdout
                return 1, ""

            discovered = rt_accounts.discover_cli_models(
                home_dir=home,
                which_fn=lambda exe: f"/usr/bin/{exe}" if exe in ("agy", "opencode", "codex", "claude", "qodercli") else None,
                run_fn=fake_run,
                probe_cli=True,
            )

            # AGY collapsed families
            agy_by_model = {m.model: m for m in discovered["agy"]}
            self.assertIn("gemini-4-neon-high", agy_by_model)
            self.assertNotIn("gemini-4-neon-low", agy_by_model)
            neon = agy_by_model["gemini-4-neon-high"]
            self.assertEqual(neon.label, "Gemini Neon")
            self.assertEqual(neon.provider, "Google")
            self.assertEqual(neon.efforts, ["low", "medium", "high", "xhigh"])
            self.assertEqual(neon.default_effort, "high")

            carbon = agy_by_model["gemini-4-carbon-high"]
            self.assertEqual(carbon.label, "Gemini Carbon")
            self.assertEqual(carbon.efforts, ["low", "medium", "high"])

            opus = agy_by_model["claude-opus-5-5-high"]
            self.assertEqual(opus.label, "Claude Opus 5.5")
            self.assertEqual(opus.provider, "Anthropic")
            self.assertEqual(opus.efforts, ["low", "medium", "high"])

            orch = agy_by_model["gemini-pro-orchestrator-neon"]
            self.assertEqual(orch.provider, "Google")
            self.assertEqual(orch.efforts, ["low", "medium", "high", "xhigh", "max"])

            # OpenCode CLI models
            oc_by_pm = {(m.provider, m.model): m for m in discovered["opencode"]}
            self.assertIn(("alibaba-token-plan-cn", "qwen3.7-max"), oc_by_pm)
            self.assertEqual(oc_by_pm[("alibaba-token-plan-cn", "qwen3.7-max")].label, "qwen3.7-max")

            # Codex models_cache + clean provider
            codex_by_m = {m.model: m for m in discovered["codex"]}
            self.assertIn("gpt-5.4-codex", codex_by_m)
            self.assertEqual(codex_by_m["gpt-5.4-codex"].provider, "OpenAI")

            # Claude & Qoder clean provider labels
            self.assertTrue(all(m.provider == "Anthropic" for m in discovered["claude"]))
            self.assertTrue(all(m.provider == "Qoder" for m in discovered["qoder"]))


class TestModule8EffortsAndSameModel(unittest.TestCase):
    def test_agy_and_qwen_efforts_not_wiped_in_picker_and_catalog(self) -> None:
        settings = {
            "models": {
                "agy.neon": {
                    "backend": "agy",
                    "backend_options": {"model": "gemini-4-neon-high"},
                },
                "qwen.max": {
                    "backend": "qwen",
                    "backend_options": {"model": "qwen4-max"},
                },
            }
        }
        cat = rt_models.catalog(settings, {})
        by_id = {m.id: m for m in cat}
        self.assertEqual(by_id["agy.neon"].efforts, ["low", "medium", "high", "xhigh"])
        self.assertEqual(by_id["agy.neon"].default_effort, "high")
        self.assertEqual(by_id["qwen.max"].efforts, ["low", "medium", "high", "xhigh"])
        self.assertEqual(by_id["qwen.max"].default_effort, "high")

        picker = model_picker.build_picker_catalog(settings, {}, which_fn=lambda e: f"/usr/bin/{e}")
        p_by_id = {m.id: m for m in picker}
        self.assertTrue(p_by_id["agy.neon"].level_variants)
        self.assertEqual(p_by_id["agy.neon"].efforts, ("low", "medium", "high", "xhigh"))
        self.assertEqual(p_by_id["agy.neon"].default_effort, "high")
        self.assertFalse(p_by_id["qwen.max"].level_variants)
        self.assertEqual(p_by_id["qwen.max"].efforts, ("low", "medium", "high", "xhigh"))

    def test_agy_same_model_and_adapter_args(self) -> None:
        choice = C.Choice(backend="agy", provider="Google", model="gemini-4-neon-high", effort="xhigh", model_id="agy.google.gemini-4-neon-high")
        self.assertTrue(rt_models.same_model(choice, "gemini-4-neon-xhigh"))
        self.assertTrue(rt_models.same_model(choice, "gemini-4-neon-high"))
        self.assertFalse(rt_models.same_model(choice, "gemini-4-carbon-xhigh"))

        adapter = AgyAdapter(SimpleNamespace(now=lambda: 0.0))
        args = adapter._args(choice, None)
        self.assertIn("--model", args)
        self.assertEqual(args[args.index("--model") + 1], "gemini-4-neon-xhigh")
        self.assertNotIn("--effort", args)

    def test_qwen_adapter_uses_routing_hints_without_effort_flag(self) -> None:
        choice = C.Choice(
            backend="qwen",
            provider="DashScope",
            model="qwen4-max",
            effort="xhigh",
            model_id="qwen.dashscope.qwen4-max",
            options={
                "auth_type": "openai",
                "base_url": "https://dashscope.aliyuncs.com/compatible-mode/v1",
                "env_key": "DASHSCOPE_WS_API_KEY",
            },
        )
        spec = C.AgentSpec(agent="worker-1", role=C.Role.WORKER, choice=choice, cwd="/tmp", run_dir="/tmp")
        adapter = QwenAdapter(SimpleNamespace(now=lambda: 0.0))
        args = adapter._args(spec, "sid-1", resume=False, terminal=False)
        self.assertIn("--auth-type", args)
        self.assertEqual(args[args.index("--auth-type") + 1], "openai")
        self.assertIn("--openai-base-url", args)
        self.assertEqual(args[args.index("--openai-base-url") + 1], "https://dashscope.aliyuncs.com/compatible-mode/v1")
        self.assertNotIn("--effort", args)


class TestModule8LiveDiscoveredResolution(unittest.TestCase):
    def setUp(self) -> None:
        rt_accounts.clear_discovery_caches()

    def tearDown(self) -> None:
        rt_accounts.clear_discovery_caches()

    def test_resolve_discovered_across_choose_worker_and_restart(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            qdir = home / ".qwen"
            qdir.mkdir(parents=True)
            (qdir / "settings.json").write_text(
                json.dumps({
                    "modelProviders": {
                        "openai": [
                            {
                                "id": "qwen4-max",
                                "name": "Qwen4-Max (DashScope)",
                                "baseUrl": "https://dashscope.aliyuncs.com/compatible-mode/v1",
                                "envKey": "DASHSCOPE_WS_API_KEY",
                            }
                        ]
                    }
                }),
                encoding="utf-8",
            )

            disc_map = model_picker.resolve_discovered_model_map(
                {},
                home_dir=home,
                which_fn=lambda exe: f"/usr/bin/{exe}" if exe in ("qwen", "codex") else None,
                probe_cli=False,
            )
            self.assertIn("qwen.dashscope.qwen4-max", disc_map)
            self.assertIn("discovered:qwen:DashScope/qwen4-max", disc_map)
            self.assertIn("codex.openai.gpt-5.4", disc_map)

            ch = disc_map["qwen.dashscope.qwen4-max"]
            self.assertEqual(ch.backend, "qwen")
            self.assertEqual(ch.model, "qwen4-max")
            self.assertEqual(ch.options.get("auth_type"), "openai")

            # Verify models.choices (agent.yaml restart), ChooseModel, and WorkerAdd all resolve discovered IDs
            with mock.patch.object(model_picker, "resolve_discovered_model_map", return_value=disc_map):
                restarted = rt_models.choices(
                    {"models": {}},
                    {"model": "qwen.dashscope.qwen4-max", "backup": "codex.openai.gpt-5.4", "backend_options": {"effort": "xhigh"}},
                )
                self.assertEqual(len(restarted), 2)
                self.assertEqual(restarted[0].model_id, "qwen.dashscope.qwen4-max")
                self.assertEqual(restarted[0].effort, "xhigh")
                self.assertEqual(restarted[1].model_id, "codex.openai.gpt-5.4")

                # ChooseModel target resolution
                mod = rt_models.module({"models": {}})
                mgr = C.Agent(id="manager", role=C.Role.MANAGER, display="Manager", choice=restarted[1], choices=[restarted[1]])
                snap = C.Snapshot(run=C.RunInfo(id="r1", goal="g"), agents={"manager": mgr})
                cmd = C.ChooseModel("manager", 1.0, "c1", model_id="qwen.dashscope.qwen4-max", effort="xhigh")
                target = mod.target(snap, mgr, cmd)
                self.assertIsNotNone(target)
                self.assertEqual(target.model, "qwen4-max")
                self.assertEqual(target.effort, "xhigh")

                # WorkerAdd _picked_choice resolution
                picked = rt_workers._picked_choice(snap, "qwen.dashscope.qwen4-max", "xhigh", {})
                self.assertIsNotNone(picked)
                self.assertEqual(picked.model, "qwen4-max")
                self.assertEqual(picked.effort, "xhigh")


if __name__ == "__main__":
    unittest.main()
