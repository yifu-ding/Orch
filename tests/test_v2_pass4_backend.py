"""Pass-4 Backend Unit Tests (Task 77):
1. Native 5h/7d Quota Parity (`system_status.py` & `accounts.py`)
2. Model Card Lifecycle / Failure / Switching Projection (`hub.py`)
3. Create / Preview Skill from Markdown File Path (`skills.py` & `board.py`)
"""
from __future__ import annotations

import json
import os
import tempfile
import threading
import time
import unittest
from pathlib import Path
from typing import Any, Dict, List, Tuple
from unittest import mock

from orch.runtime import accounts as rt_accounts
from orch.runtime import board as rt_board
from orch.runtime import hub as rt_hub
from orch.runtime import skills as rt_skills
from orch.runtime import system_status as rt_sys

VALID_FAILURE_KINDS = {
    "missing-credentials",
    "stale-token",
    "refreshable-credentials-without-token",
    "delegated-refresh-required",
    "deferred-by-live-session",
    "keychain-unavailable",
    "missing-scope",
    "no-subscription",
    "network",
    "server",
    "parse",
    "rate-limited",
    "cli-unavailable",
    "usage-unavailable",
    "usage-not-reported",
    "unknown",
}


class TestPass4NativeQuotas(unittest.TestCase):
    def setUp(self) -> None:
        rt_sys.clear_system_status_caches()

    def tearDown(self) -> None:
        rt_sys.clear_system_status_caches()

    def test_agy_default_timeout_and_binary_fingerprint_version_cache(self) -> None:
        self.assertEqual(rt_sys.AGY_QUOTA_TIMEOUT_S, 15.0)

        with tempfile.TemporaryDirectory() as td:
            bin_path = Path(td) / "agy"
            bin_path.write_text("#!/bin/sh\necho agy 1.5.25\n", encoding="utf-8")

            calls: List[Tuple[List[str], float]] = []

            def fake_run(args, timeout, env):
                calls.append((list(args), float(timeout)))
                if "--version" in args:
                    return 0, "agy 1.5.25\n", ""
                envelope = {
                    "status": "SUCCESS",
                    "command": {
                        "name": "usage",
                        "data": {
                            "groups": [
                                {
                                    "name": "Gemini",
                                    "buckets": [
                                        {
                                            "id": "gemini-5h",
                                            "name": "5-Hour Limit Remaining",
                                            "window": "5h",
                                            "remaining_fraction": 0.70,
                                            "reset_time": "2026-12-27T15:00:00Z",
                                        },
                                        {
                                            "id": "gemini-weekly",
                                            "name": "Weekly Limit Remaining",
                                            "window": "weekly",
                                            "remaining_fraction": 0.45,
                                            "reset_time": "2027-01-01T00:00:00Z",
                                        },
                                    ],
                                }
                            ]
                        },
                    },
                }
                return 0, json.dumps(envelope) + "\n", ""

            # 1st call: runs --version + usage with 15.0s default timeout
            r1 = rt_sys.collect_agy_quota(which_fn=lambda x: str(bin_path), run_cmd_fn=fake_run)
            self.assertEqual(r1["status"], "ok")
            self.assertEqual(len(calls), 2)
            self.assertEqual(calls[0][0], [str(bin_path), "--version"])
            self.assertEqual(calls[1][0], [str(bin_path), "usage", "--output-format", "json"])
            self.assertEqual(calls[1][1], rt_sys.AGY_QUOTA_TIMEOUT_S)

            # Verify bucket window_name preserved and direction suffixes stripped
            buckets = r1["buckets"]
            self.assertEqual(len(buckets), 2)
            self.assertEqual(buckets[0]["window_name"], "5-Hour Limit Remaining")
            self.assertEqual(buckets[0]["name"], "Gemini · 5-Hour")
            self.assertEqual(buckets[1]["window_name"], "Weekly Limit Remaining")
            self.assertEqual(buckets[1]["name"], "Gemini · Weekly")

            # 2nd call with unchanged binary: skips --version, only invokes usage
            r2 = rt_sys.collect_agy_quota(which_fn=lambda x: str(bin_path), run_cmd_fn=fake_run)
            self.assertEqual(r2["status"], "ok")
            self.assertEqual(len(calls), 3)
            self.assertEqual(calls[2][0], [str(bin_path), "usage", "--output-format", "json"])

            # Mutating binary (size/mtime) invalidates fingerprint and re-runs --version
            bin_path.write_text("#!/bin/sh\necho agy 1.5.26 # updated\n", encoding="utf-8")
            r3 = rt_sys.collect_agy_quota(which_fn=lambda x: str(bin_path), run_cmd_fn=fake_run)
            self.assertEqual(r3["status"], "ok")
            self.assertEqual(len(calls), 5)
            self.assertEqual(calls[3][0], [str(bin_path), "--version"])

    def test_agy_bucket_direction_suffix_stripping(self) -> None:
        envelope = {
            "status": "SUCCESS",
            "command": {
                "name": "usage",
                "data": {
                    "groups": [
                        {
                            "name": "Claude",
                            "buckets": [
                                {"id": "c-1", "name": "Daily Remaining", "window": "5h", "remaining_fraction": 0.5},
                                {"id": "c-2", "name": "Burst Used", "window": "weekly", "remaining_fraction": 0.8},
                            ],
                        },
                        {
                            "name": "SinglePool",
                            "buckets": [
                                {"id": "s-1", "name": "5h Limit Remaining", "window": "5h", "remaining_fraction": 0.9},
                            ],
                        },
                    ]
                },
            },
        }
        reading, err, ran_turn = rt_sys._parse_agy_usage_stdout(json.dumps(envelope))
        self.assertIsNone(err)
        self.assertFalse(ran_turn)
        assert reading is not None
        by_id = {b["id"]: b for b in reading["buckets"]}
        self.assertEqual(by_id["c-1"]["name"], "Claude · Daily")
        self.assertEqual(by_id["c-1"]["window_name"], "Daily Remaining")
        self.assertEqual(by_id["c-2"]["name"], "Claude · Burst")
        self.assertEqual(by_id["c-2"]["window_name"], "Burst Used")
        self.assertEqual(by_id["s-1"]["name"], "SinglePool")
        self.assertEqual(by_id["s-1"]["window_name"], "5h Limit Remaining")

    def test_valid_failure_kinds_across_all_providers(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            empty_env: Dict[str, str] = {}

            # Missing credentials
            c_missing = rt_sys.collect_claude_quota(home_dir=home, env=empty_env)
            x_missing = rt_sys.collect_codex_quota(home_dir=home, env=empty_env)
            o_missing = rt_sys.collect_opencode_quota(home_dir=home, env=empty_env)
            self.assertEqual(c_missing["failure_kind"], "missing-credentials")
            self.assertEqual(x_missing["failure_kind"], "missing-credentials")
            self.assertEqual(o_missing["failure_kind"], "missing-credentials")

            # CLI unavailable for agy
            a_missing = rt_sys.collect_agy_quota(which_fn=lambda _: None)
            self.assertEqual(a_missing["failure_kind"], "cli-unavailable")

            # agy unsupported version & cli error -> usage-unavailable
            a_old = rt_sys.collect_agy_quota(
                which_fn=lambda _: "/nonexistent/agy",
                run_cmd_fn=lambda args, t, e: (0, "agy 1.0.1\n", ""),
            )
            self.assertEqual(a_old["failure_kind"], "usage-unavailable")

            a_err = rt_sys.collect_agy_quota(
                which_fn=lambda _: "/nonexistent/agy",
                run_cmd_fn=lambda args, t, e: (0, "agy 1.6.0\n", "") if "--version" in args else (1, "", "timeout"),
            )
            self.assertEqual(a_err["failure_kind"], "usage-unavailable")

            # Write fake credentials for HTTP error/parse/rate-limit/auth/network checks
            (home / ".claude").mkdir(parents=True)
            (home / ".claude" / ".credentials.json").write_text(
                json.dumps({"claudeAiOauth": {"accessToken": "tok"}}), encoding="utf-8"
            )
            (home / ".codex").mkdir(parents=True)
            (home / ".codex" / "auth.json").write_text(
                json.dumps({"tokens": {"access_token": "tok", "account_id": "acct"}}), encoding="utf-8"
            )
            (home / ".local" / "share" / "opencode").mkdir(parents=True)
            (home / ".local" / "share" / "opencode" / "auth.json").write_text(
                json.dumps({"opencode": {"key": "oc-key"}}), encoding="utf-8"
            )

            def _raise_net(url, headers, timeout):
                raise OSError("connection refused")

            checks = [
                (rt_sys.collect_claude_quota(home_dir=home, env=empty_env, http_get_fn=lambda u, h, t: (502, "bad", {})), "server"),
                (rt_sys.collect_claude_quota(home_dir=home, env=empty_env, http_get_fn=lambda u, h, t: (200, "{not-json", {})), "parse"),
                (rt_sys.collect_claude_quota(home_dir=home, env=empty_env, http_get_fn=_raise_net), "network"),
                (rt_sys.collect_codex_quota(home_dir=home, env=empty_env, http_get_fn=lambda u, h, t: (500, "err", {})), "server"),
                (rt_sys.collect_codex_quota(home_dir=home, env=empty_env, http_get_fn=lambda u, h, t: (200, "nope", {})), "parse"),
                (rt_sys.collect_codex_quota(home_dir=home, env=empty_env, http_get_fn=_raise_net), "network"),
                (rt_sys.collect_opencode_quota(home_dir=home, env=empty_env, http_get_fn=lambda u, h, t: (503, "err", {})), "server"),
                (rt_sys.collect_opencode_quota(home_dir=home, env=empty_env, http_get_fn=lambda u, h, t: (200, "bad", {})), "parse"),
                (rt_sys.collect_opencode_quota(home_dir=home, env=empty_env, http_get_fn=lambda u, h, t: (403, "{}", {})), "no-subscription"),
                (rt_sys.collect_opencode_quota(home_dir=home, env=empty_env, http_get_fn=lambda u, h, t: (401, "{}", {})), "stale-token"),
                (rt_sys.collect_opencode_quota(home_dir=home, env=empty_env, http_get_fn=lambda u, h, t: (429, "{}", {})), "rate-limited"),
                (rt_sys.collect_opencode_quota(home_dir=home, env=empty_env, http_get_fn=_raise_net), "network"),
            ]
            for res, expected in checks:
                self.assertEqual(res["failure_kind"], expected)
                self.assertIn(res["failure_kind"], VALID_FAILURE_KINDS)

    def test_collect_all_quotas_runs_concurrently(self) -> None:
        barrier = threading.Barrier(4, timeout=2.0)
        lock = threading.Lock()
        active = 0
        max_active = 0

        def _slow_provider(name: str):
            nonlocal active, max_active
            with lock:
                active += 1
                max_active = max(max_active, active)
            try:
                barrier.wait()
                time.sleep(0.05)
            finally:
                with lock:
                    active -= 1
            return {"provider": name, "status": "ok", "session": None, "weekly": None, "monthly": None}

        with (
            mock.patch.object(rt_sys, "collect_claude_quota", side_effect=lambda **kw: _slow_provider("claude")),
            mock.patch.object(rt_sys, "collect_codex_quota", side_effect=lambda **kw: _slow_provider("codex")),
            mock.patch.object(rt_sys, "collect_agy_quota", side_effect=lambda **kw: _slow_provider("agy")),
            mock.patch.object(rt_sys, "collect_opencode_quota", side_effect=lambda **kw: _slow_provider("opencode")),
        ):
            t0 = time.monotonic()
            out = rt_sys.collect_all_quotas(
                backends=["claude", "codex", "agy", "opencode"],
                refresh=True,
            )
            elapsed = time.monotonic() - t0

        self.assertEqual(set(out.keys()), {"claude", "codex", "agy", "opencode"})
        self.assertGreaterEqual(max_active, 4)
        self.assertLess(elapsed, 1.0)


class TestPass4RosterAvailabilityProjection(unittest.TestCase):
    def _base_state(self, agents: Dict[str, Any], turns: Dict[str, Any] | None = None, models: Any = None) -> Dict[str, Any]:
        st: Dict[str, Any] = {
            "agents": agents,
            "turns": turns or {},
            "inbox_by_agent": {},
            "work_board": {"items": {}},
            "gates": {},
            "run": {"goal": "Test goal"},
        }
        if models is not None:
            st["models"] = models
        return st

    def test_healthy_agent_is_ok(self) -> None:
        st = self._base_state(
            {
                "manager": {
                    "role": "manager",
                    "display": "Manager",
                    "status": "idle",
                    "choice": {"model_id": "claude.sonnet", "backend": "claude", "model": "sonnet"},
                }
            },
            turns={"manager": {"status": "ok", "error": None, "detail": ""}},
        )
        roster = rt_hub.build_team_roster(st)
        self.assertEqual(len(roster), 1)
        m = roster[0]
        self.assertFalse(m["model_failed"])
        self.assertEqual(m["model_error"], "")
        self.assertEqual(m["availability_state"], "ok")

    def test_error_status_and_unresolved_turn_error_project_fail(self) -> None:
        st = self._base_state(
            {
                "worker-1": {
                    "role": "worker",
                    "display": "worker-1",
                    "status": "error",
                    "failed_why": "API key expired",
                    "choice": {"model_id": "codex.gpt-5", "backend": "codex", "model": "gpt-5"},
                },
                "worker-2": {
                    "role": "worker",
                    "display": "worker-2",
                    "status": "idle",
                    "choice": {"model_id": "agy.neon", "backend": "agy", "model": "gemini-4-neon-high"},
                },
            },
            turns={
                "worker-2": {"status": "error", "error": "auth", "detail": "OAuth token revoked"},
            },
        )
        roster = {r["id"]: r for r in rt_hub.build_team_roster(st)}
        self.assertTrue(roster["worker-1"]["model_failed"])
        self.assertIn("API key expired", roster["worker-1"]["model_error"])
        self.assertEqual(roster["worker-1"]["availability_state"], "fail")

        self.assertTrue(roster["worker-2"]["model_failed"])
        self.assertIn("OAuth token revoked", roster["worker-2"]["model_error"])
        self.assertEqual(roster["worker-2"]["availability_state"], "fail")

    def test_recovered_or_active_working_turn_clears_failure(self) -> None:
        st = self._base_state(
            {
                "worker-1": {
                    "role": "worker",
                    "display": "worker-1",
                    "status": "writing",
                    "failed_why": "old transient error",
                    "choice": {"model_id": "claude.opus", "backend": "claude", "model": "opus"},
                }
            },
            turns={"worker-1": {"status": "running", "error": None, "detail": ""}},
        )
        m = rt_hub.build_team_roster(st)[0]
        self.assertFalse(m["model_failed"])
        self.assertEqual(m["model_error"], "")
        self.assertEqual(m["availability_state"], "ok")

    def test_catalog_unavailable_model_and_healthy_backup(self) -> None:
        st = self._base_state(
            {
                "worker-1": {
                    "role": "worker",
                    "display": "worker-1",
                    "status": "idle",
                    "choice": {"model_id": "qwen.bad", "backend": "qwen", "model": "bad"},
                },
                "worker-2": {
                    "role": "worker",
                    "display": "worker-2",
                    "status": "idle",
                    "choice": {"model_id": "claude.good", "backend": "claude", "model": "sonnet", "name": "backup-1"},
                },
            },
            models=[
                {"id": "qwen.bad", "available": False, "error": "CLI binary missing"},
                {"id": "claude.good", "available": True},
            ],
        )
        roster = {r["id"]: r for r in rt_hub.build_team_roster(st)}
        self.assertTrue(roster["worker-1"]["model_failed"])
        self.assertIn("CLI binary missing", roster["worker-1"]["model_error"])
        self.assertEqual(roster["worker-1"]["availability_state"], "fail")

        self.assertFalse(roster["worker-2"]["model_failed"])
        self.assertEqual(roster["worker-2"]["model_error"], "")
        self.assertEqual(roster["worker-2"]["availability_state"], "ok")

    def test_switching_state_takes_precedence_over_fail(self) -> None:
        st = self._base_state(
            {
                "worker-1": {
                    "role": "worker",
                    "display": "worker-1",
                    "status": "error",
                    "failed_why": "rate limited",
                    "choice": {"model_id": "claude.opus", "backend": "claude", "model": "opus"},
                    "switch": {"target": {"model_id": "codex.gpt-5"}, "reason": "failover"},
                },
                "worker-2": {
                    "role": "worker",
                    "display": "worker-2",
                    "status": "idle",
                    "choice": {"model_id": "claude.opus", "backend": "claude", "model": "opus"},
                    "queued_model": {"model_id": "qwen.qwen4-max"},
                },
            }
        )
        roster = {r["id"]: r for r in rt_hub.build_team_roster(st)}
        self.assertEqual(roster["worker-1"]["availability_state"], "switching")
        self.assertTrue(roster["worker-1"]["model_failed"])
        self.assertEqual(roster["worker-2"]["availability_state"], "switching")
        self.assertFalse(roster["worker-2"]["model_failed"])


class _MinimalBoardForSkills:
    """Invoke `Board.save_skill` directly without binding any socket."""

    def __init__(self, workspace: Path, home_dir: Path) -> None:
        self._ws = workspace
        self.home_dir = home_dir
        self._invalidated = False

    def _workspace_dir(self) -> Path:
        return self._ws

    def invalidate_state(self) -> None:
        self._invalidated = True

    def _format_skill(self, entry: rt_skills.SkillEntry) -> Dict[str, Any]:
        return rt_board.Board._format_skill(self, entry)

    def save_skill(self, body: Any) -> Tuple[int, Dict[str, Any]]:
        return rt_board.Board.save_skill(self, body)


class TestPass4SkillFromMarkdownPath(unittest.TestCase):
    def test_preview_path_and_create_from_relative_and_absolute_paths(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            ws = root / "workspace"
            home = root / "home"
            (ws / "docs").mkdir(parents=True)
            home.mkdir(parents=True)

            rel_md = ws / "docs" / "deploy-guide.md"
            rel_md.write_text(
                "---\nname: deploy-helper\ndescription: Automates safe rollouts.\n---\n\n# Deploy\nRun checks first.\n",
                encoding="utf-8",
            )

            board = _MinimalBoardForSkills(ws, home)

            # 1. preview_path with workspace-relative path (no disk write)
            status, payload = board.save_skill({"action": "preview_path", "source_path": "docs/deploy-guide.md"})
            self.assertEqual(status, 200)
            self.assertTrue(payload["ok"])
            self.assertEqual(payload["preview"]["name"], "deploy-helper")
            self.assertEqual(payload["preview"]["description"], "Automates safe rollouts.")
            self.assertEqual(payload["preview"]["resolved_path"], str(rel_md.resolve()))
            self.assertIn("Run checks first.", payload["preview"]["content"])
            self.assertFalse((ws / ".orch" / "skills").exists())

            # 2. create project skill from relative source_path without inline content
            status, payload = board.save_skill({"source_path": "docs/deploy-guide.md", "scope": "project"})
            self.assertEqual(status, 200)
            self.assertTrue(payload["ok"])
            self.assertEqual(payload["skill"]["slug"], "deploy-helper")
            self.assertEqual(payload["skill"]["scope"], "project")
            self.assertEqual(payload["skill"]["description"], "Automates safe rollouts.")
            saved_file = ws / ".orch" / "skills" / "deploy-helper" / "SKILL.md"
            self.assertTrue(saved_file.is_file())
            self.assertIn("Run checks first.", saved_file.read_text(encoding="utf-8"))

            # 3. create global skill from ~/ path with explicit name/description overrides
            home_md = home / "notes" / "Custom Tool.markdown"
            home_md.parent.mkdir(parents=True)
            home_md.write_text("# Heading\nPlain markdown body without frontmatter.\n", encoding="utf-8")

            status, payload = board.save_skill({
                "source_path": "~/notes/Custom Tool.markdown",
                "scope": "global",
                "name": "custom-tool-v2",
                "description": "Custom override description",
            })
            self.assertEqual(status, 200)
            self.assertEqual(payload["skill"]["slug"], "custom-tool-v2")
            self.assertEqual(payload["skill"]["scope"], "global")
            self.assertEqual(payload["skill"]["description"], "Custom override description")
            global_saved = home / ".orch" / "skills" / "custom-tool-v2" / "SKILL.md"
            self.assertTrue(global_saved.is_file())
            self.assertIn("Plain markdown body without frontmatter.", global_saved.read_text(encoding="utf-8"))

    def test_skill_md_parent_directory_slug_derivation(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            ws = root / "ws"
            home = root / "home"
            ws.mkdir()
            home.mkdir()
            src_dir = root / "external" / "My Fancy Auditor"
            src_dir.mkdir(parents=True)
            skill_md = src_dir / "SKILL.md"
            skill_md.write_text("Check all invariants carefully.\n", encoding="utf-8")

            board = _MinimalBoardForSkills(ws, home)
            status, payload = board.save_skill({"action": "preview_path", "source_path": str(skill_md)})
            self.assertEqual(status, 200)
            self.assertEqual(payload["preview"]["name"], "My-Fancy-Auditor")

            status, payload = board.save_skill({"source_path": str(skill_md), "scope": "project"})
            self.assertEqual(status, 200)
            self.assertEqual(payload["skill"]["slug"], "My-Fancy-Auditor")
            self.assertTrue((ws / ".orch" / "skills" / "My-Fancy-Auditor" / "SKILL.md").is_file())

    def test_validation_rejects_fifo_dir_missing_binary_oversize_and_non_md(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            ws = root / "ws"
            home = root / "home"
            ws.mkdir()
            home.mkdir()
            board = _MinimalBoardForSkills(ws, home)

            # Missing file
            st, res = board.save_skill({"action": "preview_path", "source_path": "missing.md"})
            self.assertEqual(st, 400)
            self.assertFalse(res["ok"])

            # Directory
            sub = ws / "adir.md"
            sub.mkdir()
            st, res = board.save_skill({"action": "preview_path", "source_path": "adir.md"})
            self.assertEqual(st, 400)
            self.assertIn("directory", res["error"].lower())

            # FIFO (must be rejected via stat.S_ISREG without blocking!)
            fifo = ws / "pipe.md"
            os.mkfifo(fifo)
            st, res = board.save_skill({"action": "preview_path", "source_path": "pipe.md"})
            self.assertEqual(st, 400)
            self.assertIn("non-regular", res["error"].lower())

            # Non-markdown extension
            txt = ws / "notes.txt"
            txt.write_text("hello", encoding="utf-8")
            st, res = board.save_skill({"action": "preview_path", "source_path": "notes.txt"})
            self.assertEqual(st, 400)

            # Binary NUL bytes
            nul_md = ws / "bin.md"
            nul_md.write_bytes(b"hello\x00world")
            st, res = board.save_skill({"action": "preview_path", "source_path": "bin.md"})
            self.assertEqual(st, 400)
            self.assertIn("binary", res["error"].lower())

            # Non-UTF-8 bytes
            bad_utf8 = ws / "latin.md"
            bad_utf8.write_bytes(b"\xff\xfe\xfd")
            st, res = board.save_skill({"action": "preview_path", "source_path": "latin.md"})
            self.assertEqual(st, 400)
            self.assertIn("utf-8", res["error"].lower())

            # Oversize (> 1 MiB)
            big_md = ws / "huge.md"
            big_md.write_bytes(b"a" * (rt_skills.MAX_SKILL_SOURCE_BYTES + 1))
            st, res = board.save_skill({"action": "preview_path", "source_path": "huge.md"})
            self.assertEqual(st, 400)
            self.assertIn("1 mib", res["error"].lower())


if __name__ == "__main__":
    unittest.main()
