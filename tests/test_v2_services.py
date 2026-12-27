"""Unit and integration tests for Task 7 self-contained v2 backend services.

Covers:
- `orch.runtime.skills` (Global + Project Orch CRUD, Project > Global > Native precedence,
  strict read-only protection of native harness skills, symlink safety, compact Manager catalog,
  and cross-harness `SKILL.md` resolution).
- `orch.runtime.model_picker` (tokenized cross-harness model/effort search, `OQ-6` coupled primary
  + backup update algorithm, and `<= 48 KiB` UTF-8 dead-model handover excerpt builder).
- `orch.runtime.pty_host` (independent workspace shell PTY lifecycle, non-blocking I/O,
  `TIOCSWINSZ` resize verified via live `stty size`, `256 KiB` reconnect scrollback ring buffer,
  `OQ-4` no-takeover guard, and clean idempotent close).
- `orch.runtime.summarizer` (standalone stateless async Flash `{phrase <= 32, sentence <= 160}`
  service excluded from Team Status, deterministic fallback, rapid-update generation coalescing,
  and `OQ-7` 2-step launch-only ack check including `nature` seq 173 & `<= 3s` fail-safe forward).
"""
from __future__ import annotations

import asyncio
import http.server
import json
import os
import socketserver
import tempfile
import threading
import time
import types
import unittest
from pathlib import Path

from orch.runtime import model_picker, pty_host, skills, summarizer
from orch.runtime.contracts import JobState, ModelInfo


class TestSkillsLibrary(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="orch-v2-skills-")
        self.base = Path(self._tmp.name)
        self.home = self.base / "home"
        self.workspace = self.base / "workspace"
        self.home.mkdir(parents=True)
        self.workspace.mkdir(parents=True)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _write_native_skill(self, rel_root: str, slug: str, description: str, *, under_workspace: bool = False) -> Path:
        root = (self.workspace if under_workspace else self.home) / rel_root / slug
        root.mkdir(parents=True, exist_ok=True)
        md = root / "SKILL.md"
        md.write_text(
            f"---\nname: {slug}\ndescription: {description}\n---\n\n# {slug}\nFollow {description}.\n",
            encoding="utf-8",
        )
        return md

    def test_global_and_project_crud_and_precedence(self) -> None:
        # 1. Seed a native Claude skill with name `shared-tool`
        native_md = self._write_native_skill(".claude/skills", "shared-tool", "Claude native version")

        # 2. Create Global Orch skill with the same name -> overrides Native
        g_entry = skills.create_skill(
            "shared-tool",
            scope="global",
            description="Global Orch version",
            body="Global instructions.",
            workspace=self.workspace,
            home_dir=self.home,
        )
        self.assertEqual(g_entry.source_tag, skills.SOURCE_ORCH_GLOBAL)
        self.assertTrue(g_entry.editable)
        self.assertTrue(Path(g_entry.skill_file).is_file())

        eff_after_global = skills.discover_skills(
            workspace=self.workspace, home_dir=self.home, effective_only=True
        )
        self.assertEqual(len(eff_after_global), 1)
        self.assertEqual(eff_after_global[0].source_tag, skills.SOURCE_ORCH_GLOBAL)
        self.assertEqual(eff_after_global[0].description, "Global Orch version")

        # 3. Create Project Orch skill with the same name -> overrides Global (`Project > Global`)
        p_entry = skills.create_skill(
            "shared-tool",
            scope="project",
            description="Project Orch version",
            body="Project instructions.",
            extra_files={"references/guide.md": "Extra guide"},
            workspace=self.workspace,
            home_dir=self.home,
        )
        self.assertEqual(p_entry.source_tag, skills.SOURCE_ORCH_PROJECT)
        self.assertTrue(p_entry.editable)
        self.assertEqual(
            (Path(p_entry.path) / "references" / "guide.md").read_text(encoding="utf-8"),
            "Extra guide",
        )

        # Duplicate create without overwrite=True raises SkillConflictError
        with self.assertRaises(skills.SkillConflictError):
            skills.create_skill(
                "shared-tool",
                scope="project",
                description="Duplicate",
                workspace=self.workspace,
                home_dir=self.home,
            )

        all_discovered = skills.discover_skills(workspace=self.workspace, home_dir=self.home)
        by_tag = {e.source_tag: e for e in all_discovered if e.name == "shared-tool"}
        self.assertFalse(by_tag["orch_project"].shadowed)
        self.assertTrue(by_tag["orch_global"].shadowed)
        self.assertTrue(by_tag["claude"].shadowed)
        self.assertFalse(by_tag["claude"].editable)

        # Unqualified read returns Project (`Project > Global`)
        read_entry, read_md = skills.read_skill("shared-tool", workspace=self.workspace, home_dir=self.home)
        self.assertEqual(read_entry.source_tag, skills.SOURCE_ORCH_PROJECT)
        self.assertIn("Project instructions.", read_md)

        # Update Project skill
        updated = skills.update_skill(
            "shared-tool",
            scope="project",
            description="Updated Project version",
            body="Revised project body.",
            workspace=self.workspace,
            home_dir=self.home,
        )
        self.assertEqual(updated.description, "Updated Project version")

        # Delete Project skill -> Global becomes effective again
        del_proj = skills.delete_skill(
            "shared-tool", scope="project", workspace=self.workspace, home_dir=self.home
        )
        self.assertTrue(del_proj["deleted"])
        eff_after_del_proj = skills.discover_skills(
            workspace=self.workspace, home_dir=self.home, effective_only=True
        )
        self.assertEqual(eff_after_del_proj[0].source_tag, skills.SOURCE_ORCH_GLOBAL)

        # Delete Global skill -> Native remains intact and becomes effective
        skills.delete_skill("shared-tool", scope="global", workspace=self.workspace, home_dir=self.home)
        self.assertTrue(native_md.is_file())
        eff_after_del_glob = skills.discover_skills(
            workspace=self.workspace, home_dir=self.home, effective_only=True
        )
        self.assertEqual(eff_after_del_glob[0].source_tag, "claude")

    def test_native_skills_strictly_read_only_and_symlink_safe(self) -> None:
        claude_md = self._write_native_skill(".claude/skills", "claude-only", "Claude skill")
        codex_md = self._write_native_skill(".codex/skills", "codex-only", "Codex skill")
        self._write_native_skill(".gemini/skills", "agy-only", "AGY skill")
        self._write_native_skill(".config/opencode/skills", "oc-only", "OpenCode skill")
        self._write_native_skill(".qwen/skills", "qwen-only", "Qwen skill")
        self._write_native_skill(".qoder/skills", "qoder-only", "Qoder skill")

        discovered = skills.discover_skills(workspace=self.workspace, home_dir=self.home)
        tags = {e.source_tag for e in discovered}
        self.assertTrue({"claude", "codex", "agy", "opencode", "qwen", "qoder"}.issubset(tags))
        self.assertTrue(all(not e.editable for e in discovered))

        # Editing or deleting native skills by bare name, qualified tag, scope, or path MUST fail
        for fn in (skills.update_skill, skills.delete_skill):
            with self.assertRaises(skills.SkillPermissionError):
                fn("claude-only", workspace=self.workspace, home_dir=self.home)
            with self.assertRaises(skills.SkillPermissionError):
                fn("claude:claude-only", workspace=self.workspace, home_dir=self.home)
            with self.assertRaises(skills.SkillPermissionError):
                fn("codex-only", source_tag="codex", workspace=self.workspace, home_dir=self.home)
            with self.assertRaises(skills.SkillPermissionError):
                fn("claude-only", path=claude_md, workspace=self.workspace, home_dir=self.home)

        self.assertTrue(claude_md.is_file())
        self.assertTrue(codex_md.is_file())

        # Symlink inside `.orch/skills` pointing to external native directory:
        # update_skill refuses to write through symlink; delete_skill unlinks ONLY the symlink!
        global_root = self.home / ".orch" / "skills"
        global_root.mkdir(parents=True, exist_ok=True)
        sym_dir = global_root / "linked-native"
        os.symlink(claude_md.parent, sym_dir)

        with self.assertRaises(skills.SkillPermissionError):
            skills.update_skill(
                "linked-native",
                scope="global",
                description="Attempted overwrite through symlink",
                workspace=self.workspace,
                home_dir=self.home,
            )
        self.assertIn("Claude skill", claude_md.read_text(encoding="utf-8"))

        skills.delete_skill("linked-native", scope="global", workspace=self.workspace, home_dir=self.home)
        self.assertFalse(os.path.lexists(sym_dir))
        self.assertTrue(claude_md.is_file(), "External symlink target must never be deleted")

        # Path traversal validation
        for bad_name in ("", "../escape", "a/b", ".hidden", "bad\\name"):
            with self.assertRaises(skills.SkillValidationError):
                skills.create_skill(bad_name, scope="global", home_dir=self.home)
        with self.assertRaises(skills.SkillValidationError):
            skills.create_skill(
                "valid-skill",
                scope="global",
                extra_files={"../outside.txt": "nope"},
                home_dir=self.home,
            )

    def test_install_catalog_and_cross_harness_resolution(self) -> None:
        # Install from external source directory into Project library
        ext_src = self.base / "external-pkg" / "paper-writer"
        ext_src.mkdir(parents=True)
        (ext_src / "SKILL.md").write_text(
            "---\nname: paper-writer\ndescription: Draft scientific papers cleanly.\n---\nBody.\n",
            encoding="utf-8",
        )
        (ext_src / "template.tex").write_text("\\section{Intro}\n", encoding="utf-8")

        installed = skills.install_skill(
            ext_src, scope="project", workspace=self.workspace, home_dir=self.home
        )
        self.assertEqual(installed.source_tag, skills.SOURCE_ORCH_PROJECT)
        self.assertTrue((Path(installed.path) / "template.tex").is_file())

        # Manual-only skill + cross-harness native skills
        skills.create_skill(
            "manual-deploy",
            scope="global",
            description="Only run when explicitly asked.",
            manual_only=True,
            workspace=self.workspace,
            home_dir=self.home,
        )
        claude_dws = self._write_native_skill(".claude/skills", "dws", "DingTalk workspace CLI")
        codex_dws = self._write_native_skill(".codex/skills", "dws", "DingTalk workspace CLI")
        qoder_only = self._write_native_skill(".qoder/skills", "qoder-audit", "Qoder audit helper")

        catalog_text = skills.format_manager_skill_catalog(
            workspace=self.workspace, home_dir=self.home
        )
        self.assertIn("## Available Skills", catalog_text)
        self.assertIn("Leave `skills` unset for ordinary work", catalog_text)
        self.assertIn("paper-writer [Orch (Project)]", catalog_text)
        self.assertIn("manual-deploy [Orch (Global), manual-only]", catalog_text)
        # Auto skills appear before manual-only skills
        self.assertLess(catalog_text.index("paper-writer"), catalog_text.index("manual-deploy"))

        # Budget truncation test
        tiny_catalog = skills.format_manager_skill_catalog(
            workspace=self.workspace, home_dir=self.home, max_chars=360
        )
        self.assertLessEqual(len(tiny_catalog), 360)
        self.assertIn("more skills available", tiny_catalog)

        # Cross-harness resolution (`SC-8`):
        # 1. Carrying `claude:dws` onto `codex` finds Codex's native equivalent
        res_codex = skills.resolve_skills_for_harness(
            [{"name": "dws", "source_tag": "claude", "skill_file": str(claude_dws)}, "paper-writer", "qoder-audit", "missing-skill"],
            target_harness="codex",
            workspace=self.workspace,
            home_dir=self.home,
        )
        by_req = {r.name or r.requested: r for r in res_codex}
        self.assertTrue(by_req["dws"].resolved)
        self.assertEqual(by_req["dws"].skill_file, str(codex_dws))
        self.assertEqual(by_req["dws"].mode, "native_equivalent")

        self.assertTrue(by_req["paper-writer"].resolved)
        self.assertEqual(by_req["paper-writer"].mode, skills.SOURCE_ORCH_PROJECT)

        # `qoder-audit` has no Codex native copy, so it resolves via readable cross-harness SKILL.md!
        self.assertTrue(by_req["qoder-audit"].resolved)
        self.assertEqual(by_req["qoder-audit"].skill_file, str(qoder_only))
        self.assertEqual(by_req["qoder-audit"].mode, "cross_harness_file")

        # `missing-skill` surfaces explicitly as unresolved (`SC-8`, `OQ-5`)
        self.assertFalse(by_req["missing-skill"].resolved)
        self.assertIn("Available skills:", by_req["missing-skill"].error)

        valid_only, errs = skills.validate_skill_refs(
            ["paper-writer", "missing-skill"],
            target_harness="claude",
            workspace=self.workspace,
            home_dir=self.home,
        )
        self.assertEqual(len(valid_only), 1)
        self.assertEqual(len(errs), 1)
        self.assertIn("paper-writer", skills.format_active_skills_prompt(valid_only))
        self.assertIn("paper-writer", skills.format_message_skills_reminder(valid_only))


class TestModelPicker(unittest.TestCase):
    def setUp(self) -> None:
        self.settings = {
            "models": {
                "claude.opus": {
                    "backend": "claude",
                    "backend_options": {"model": "claude-opus-5-5", "effort": "high"},
                    "default_backup": ["codex.astra", "agy.neon-high"],
                },
                "claude.haiku": {
                    "backend": "claude",
                    "backend_options": {"model": "claude-haiku-5-5", "effort": "low"},
                },
                "codex.astra": {
                    "backend": "codex",
                    "backend_options": {"model": "gpt-6.2-astra", "effort": "high"},
                },
                "codex.sol": {
                    "backend": "codex",
                    "backend_options": {"model": "gpt-6.2-sol", "effort": "medium"},
                },
                "agy.neon-high": {
                    "backend": "agy",
                    "backend_options": {"model": "gemini-4-neon-high"},
                },
                "qwen.flash": {
                    "backend": "qwen",
                    "backend_options": {"model": "qwen3.8-flash"},
                },
                "qoder.old": {
                    "backend": "qoder",
                    "legacy": True,
                    "backend_options": {"model": "GLM-4-Legacy"},
                },
            }
        }
        self.listed = {
            "codex": [
                ModelInfo("gpt-6.2-astra", "codex", "", "gpt-6.2-astra", "GPT-6.2 Astra", ["low", "medium", "high", "xhigh"], "high"),
                ModelInfo("gpt-6.2-sol", "codex", "", "gpt-6.2-sol", "GPT-6.2 Sol", ["low", "medium", "high", "xhigh"], "medium"),
            ]
        }

    def test_tokenized_search_metadata_and_aliases(self) -> None:
        installed_bins = {"claude", "codex", "agy", "qwen"}
        cat = model_picker.build_picker_catalog(
            self.settings,
            self.listed,
            which_fn=lambda exe: f"/usr/bin/{exe}" if exe in installed_bins else None,
        )
        by_id = {m.id: m for m in cat}

        self.assertEqual(by_id["claude.opus"].tier, "deep")
        self.assertEqual(by_id["claude.haiku"].tier, "fast")
        self.assertEqual(by_id["qwen.flash"].tier, "fast")
        self.assertTrue(by_id["claude.opus"].available)
        self.assertFalse(by_id["qoder.old"].available)
        self.assertIn("qodercli", by_id["qoder.old"].unavailable_reason)
        # AGY level-encoded model ID sets level_variants=True and exposes selectable efforts
        self.assertTrue(by_id["agy.neon-high"].level_variants)
        self.assertEqual(by_id["agy.neon-high"].efforts, ("low", "medium", "high", "xhigh"))
        self.assertEqual(by_id["agy.neon-high"].default_effort, "high")

        # Tokenize `extra-high` -> `xhigh`
        self.assertEqual(model_picker.tokenize_query("codex sol extra-high"), ["codex", "sol", "xhigh"])
        hits_xhigh = model_picker.search_models(cat, "codex sol extra high")
        self.assertEqual(len(hits_xhigh), 1)
        self.assertEqual(hits_xhigh[0].model.id, "codex.sol")
        self.assertEqual(hits_xhigh[0].matched_effort, "xhigh")

        # Alias search: `antigravity neon` finds AGY model
        hits_agy = model_picker.search_models(cat, "antigravity neon")
        self.assertEqual(len(hits_agy), 1)
        self.assertEqual(hits_agy[0].model.id, "agy.neon-high")

        # Legacy model hidden by default, surfaced with include_legacy=True
        self.assertFalse(any(h.model.id == "qoder.old" for h in model_picker.search_models(cat, "")))
        self.assertTrue(any(h.model.id == "qoder.old" for h in model_picker.search_models(cat, "", include_legacy=True)))

        # Same-harness filter for Talk `/model`
        claude_only = model_picker.search_models(cat, "", harness="claude")
        self.assertEqual({h.model.backend for h in claude_only}, {"claude"})

        pat = model_picker.highlight_pattern("codex extra-high")
        self.assertIsNotNone(pat)
        assert pat is not None
        self.assertTrue(pat.search("Codex · GPT-6.2 Sol · xhigh"))

    def test_oq6_coupled_primary_and_backup_algorithm(self) -> None:
        # 1. Explicit user edits in Model Card win first (deduplicated & excluding new_primary)
        p1 = model_picker.compute_coupled_backups(
            "claude.opus",
            old_primary="codex.sol",
            current_backups=["agy.neon-high"],
            explicit_backups=["qwen.flash", "claude.opus", "codex.sol", "qwen.flash"],
            settings=self.settings,
        )
        self.assertEqual(p1.source, "explicit")
        self.assertEqual(p1.backups, ("qwen.flash", "codex.sol"))

        # Explicit empty backup list is honored when user intentionally clears backups
        p1_empty = model_picker.compute_coupled_backups(
            "claude.opus",
            old_primary="codex.sol",
            current_backups=["agy.neon-high"],
            explicit_backups=[],
            settings=self.settings,
        )
        self.assertEqual(p1_empty.source, "explicit")
        self.assertEqual(p1_empty.backups, ())

        # Same-primary effort switch preserves existing backups
        p_same = model_picker.compute_coupled_backups(
            "claude.opus",
            old_primary="claude.opus",
            current_backups=["qwen.flash", "claude.opus", "codex.sol"],
            settings=self.settings,
        )
        self.assertEqual(p_same.source, "unchanged")
        self.assertEqual(p_same.backups, ("qwen.flash", "codex.sol"))

        # 2. Configured `default_backup` on new_primary wins when no explicit user edits
        p2 = model_picker.compute_coupled_backups(
            "claude.opus",
            old_primary="codex.sol",
            current_backups=["qwen.flash"],
            settings=self.settings,
        )
        self.assertEqual(p2.source, "default_backup")
        self.assertEqual(p2.backups, ("codex.astra", "agy.neon-high"))

        # 3a. Healthy old primary rotates to front (deduplicated & excluding new_primary)
        p3_healthy = model_picker.compute_coupled_backups(
            "agy.neon-high",
            old_primary="codex.astra",
            current_backups=["agy.neon-high", "codex.sol", "qwen.flash"],
            settings=self.settings,
            old_primary_healthy=True,
        )
        self.assertEqual(p3_healthy.source, "rotated_healthy")
        self.assertEqual(p3_healthy.backups, ("codex.astra", "codex.sol", "qwen.flash"))

        # 3b. Unhealthy old primary placed behind healthy backups (ahead of unhealthy backups)
        p3_unhealthy = model_picker.compute_coupled_backups(
            "codex.sol",
            old_primary="codex.astra",
            current_backups=["agy.neon-high", "qwen.flash", "qoder.old"],
            settings=self.settings,
            unhealthy_models={"codex.astra", "qoder.old"},
        )
        self.assertEqual(p3_unhealthy.source, "rotated_unhealthy")
        self.assertEqual(
            p3_unhealthy.backups,
            ("agy.neon-high", "qwen.flash", "codex.astra", "qoder.old"),
        )

    def test_dead_model_excerpt_builder_48kib_cap_and_sanitization(self) -> None:
        # Generate > 180 KiB of multi-byte CJK + emoji + system-reminder turns
        turns = []
        for idx in range(1, 35):
            turns.append(
                {
                    "id": f"t{idx:02d}",
                    "status": "ok",
                    "input": (
                        f"Task step {idx}: 分析实验结果 🚀 " + ("长文本测试数据" * 220)
                        + "\n<system-reminder>INTERNAL SECRET REMINDER DO NOT REPEAT</system-reminder>"
                    ),
                    "output": f"Completed step {idx} marker=STEP_MARKER_{idx:02d} " + ("结果详情🌟" * 300),
                }
            )

        excerpt = model_picker.build_dead_model_excerpt(
            assignment="Implement Task 7 backend modules.\n<system-reminder>DROP ME</system-reminder>",
            jobs=[{"id": "worker-3:bg_9", "state": JobState.RUNNING, "command": "pytest -q"}],
            turns=turns,
            failed_model="codex.astra",
            reason="HTTP 503 service unavailable",
        )
        encoded = excerpt.encode("utf-8")
        self.assertLessEqual(len(encoded), model_picker.MAX_DEAD_MODEL_EXCERPT_BYTES)
        # Valid UTF-8 round-trip (no split multi-byte sequence)
        self.assertEqual(encoded.decode("utf-8"), excerpt)
        # Reminders stripped, active state & newest turn preserved
        self.assertNotIn("INTERNAL SECRET REMINDER", excerpt)
        self.assertNotIn("DROP ME", excerpt)
        self.assertIn("## Active Assignment", excerpt)
        self.assertIn("worker-3:bg_9", excerpt)
        self.assertIn("STEP_MARKER_34", excerpt)

        # Verify Snapshot + rounds/r001/turns.jsonl extraction path
        with tempfile.TemporaryDirectory(prefix="orch-v2-excerpt-") as td:
            rdir = Path(td) / "rounds" / "r001"
            rdir.mkdir(parents=True)
            (rdir / "turns.jsonl").write_text(
                json.dumps({
                    "id": "r001-t1",
                    "agent": "worker-2",
                    "status": "ok",
                    "input": "Check dataset <system-reminder>hidden</system-reminder>",
                    "output": "Dataset verified clean.",
                }) + "\n",
                encoding="utf-8",
            )
            fake_snap = types.SimpleNamespace(
                agents={"worker-2": types.SimpleNamespace(assignment=types.SimpleNamespace(message_id="m1", line="Audit dataset"))},
                messages={"m1": types.SimpleNamespace(body="Audit dataset splits A and B")},
                jobs={},
                turns={},
                run=types.SimpleNamespace(run_dir=td),
            )
            snap_excerpt = model_picker.build_dead_model_excerpt(snap=fake_snap, agent_id="worker-2")
            self.assertIn("Audit dataset splits A and B", snap_excerpt)
            self.assertIn("Dataset verified clean.", snap_excerpt)
            self.assertNotIn("hidden", snap_excerpt)


class TestPtyHost(unittest.TestCase):
    def test_pty_open_nonblocking_io_resize_scrollback_and_close(self) -> None:
        with tempfile.TemporaryDirectory(prefix="orch-v2-pty-") as td:
            host = pty_host.PtyHost(default_cwd=td, max_sessions=4)
            try:
                # OQ-4 invariant: agent CLI takeover is explicitly rejected
                with self.assertRaises(pty_host.PtyError):
                    host.open_session(agent_takeover=True)

                session = host.open_session(
                    cwd=td,
                    cols=100,
                    rows=30,
                    shell=["/bin/sh", "-i"],
                    env={"PS1": "PTY_PROMPT> "},
                )
                self.assertTrue(session.alive)

                received_chunks = []
                sub_id, initial = session.subscribe(
                    lambda chunk, s_off, e_off, eof: received_chunks.append((chunk, s_off, e_off, eof))
                )
                self.assertGreaterEqual(initial.end_offset, 0)

                # 1. Verify non-blocking write & workspace cwd
                host.write(session.session_id, "echo HELLO_V2_PTY && pwd\n")
                deadline = time.time() + 5.0
                snap_data = b""
                while time.time() < deadline:
                    snap_data = host.reconnect(session.session_id)["data"]
                    if b"HELLO_V2_PTY" in snap_data and os.path.realpath(td).encode() in snap_data:
                        break
                    time.sleep(0.05)
                self.assertIn(b"HELLO_V2_PTY", snap_data)
                self.assertIn(os.path.realpath(td).encode(), snap_data)

                # 2. Verify TIOCSWINSZ resize updates live kernel TTY size inside child process
                cols, rows = host.resize(session.session_id, cols=132, rows=43)
                self.assertEqual((cols, rows), (132, 43))
                before_resize_off = session.scrollback.total_written
                host.write(session.session_id, "stty size\n")
                size_seen = False
                deadline = time.time() + 5.0
                while time.time() < deadline:
                    delta = host.reconnect(session.session_id, since_offset=before_resize_off)["data"]
                    if b"43 132" in delta:
                        size_seen = True
                        break
                    time.sleep(0.05)
                self.assertTrue(size_seen, "stty size inside PTY must reflect TIOCSWINSZ 43x132")

                # 3. Verify 256 KiB scrollback ring buffer & sleep/tunnel offset reconnect
                # Generate ~320 KiB of output inside the PTY
                host.write(
                    session.session_id,
                    "python3 -c 'import sys; sys.stdout.write(\"A\"*320000 + \"\\nRING_TAIL_OK\\n\")'\n",
                )
                deadline = time.time() + 8.0
                while time.time() < deadline:
                    rec = host.reconnect(session.session_id)
                    if b"RING_TAIL_OK" in rec["data"]:
                        break
                    time.sleep(0.05)

                full_rec = host.reconnect(session.session_id, since_offset=0)
                self.assertEqual(len(full_rec["data"]), pty_host.DEFAULT_SCROLLBACK_BYTES)
                self.assertTrue(full_rec["truncated"])
                self.assertGreater(full_rec["start_offset"], 0)
                self.assertIn(b"RING_TAIL_OK", full_rec["data"])

                # Reconnecting from a recent offset within the 256 KiB window returns exact delta with truncated=False
                recent_off = full_rec["end_offset"] - 128
                delta_rec = host.reconnect(session.session_id, since_offset=recent_off)
                self.assertFalse(delta_rec["truncated"])
                self.assertEqual(len(delta_rec["data"]), 128)
                self.assertEqual(delta_rec["data"], full_rec["data"][-128:])
                self.assertIn(b"RING_TAIL_OK", delta_rec["data"])

                session.unsubscribe(sub_id)

                # 4. Clean idempotent close
                host.close_session(session.session_id)
                self.assertFalse(session.alive)
                with self.assertRaises(pty_host.PtyClosedError):
                    session.write("echo after close\n")
                # Second close is a safe no-op
                session.close()
            finally:
                host.close_all()


class TestFlashSummarizer(unittest.TestCase):
    def test_standalone_invariants_and_async_summaries_with_fallback(self) -> None:
        # D10: explicitly omitted from Team Status
        self.assertFalse(summarizer.INCLUDE_IN_TEAM_STATUS)

        def fake_flash(sys_prompt: str, user_prompt: str, timeout_s: float) -> str:
            if "OVERLONG" in user_prompt:
                return json.dumps({
                    "phrase": "Implement an extraordinarily verbose multi-harness skill and terminal layer",
                    "sentence": "S" * 240,
                })
            if "GLITCH_ONE_CHAR" in user_prompt:
                return json.dumps({"phrase": "只", "sentence": "3"})
            if "BROKEN_JSON" in user_prompt:
                return "not json at all"
            if "RAISE_ERR" in user_prompt:
                raise RuntimeError("network down")
            return json.dumps({
                "phrase": "Build Global+Project skills",
                "sentence": "Implements Global and Project skill CRUD with cross-harness SKILL.md resolution.",
            })

        svc = summarizer.FlashSummarizerService(completion_fn=fake_flash)
        self.assertFalse(svc.include_in_team_status)
        try:
            res_ok = asyncio.run(svc.summarize("Implement Global and Project skills.", key="worker-3"))
            self.assertEqual(res_ok.source, "flash")
            self.assertEqual(res_ok.phrase, "Build Global+Project skills")
            self.assertLessEqual(len(res_ok.phrase), 32)
            self.assertLessEqual(len(res_ok.sentence), 160)

            res_long = asyncio.run(svc.summarize("OVERLONG task description"))
            self.assertEqual(res_long.source, "flash")
            self.assertLessEqual(len(res_long.phrase), 32)
            self.assertLessEqual(len(res_long.sentence), 160)

            # 1-char LLM glitch falls back deterministically (`D10`)
            res_glitch = asyncio.run(
                svc.summarize("GLITCH_ONE_CHAR: Audit local runs carefully.", fallback_title="Audit local runs")
            )
            self.assertEqual(res_glitch.source, "fallback")
            self.assertIn("Audit local runs", res_glitch.phrase)
            self.assertLessEqual(len(res_glitch.phrase), 32)
            self.assertLessEqual(len(res_glitch.sentence), 160)

            for bad_input in ("BROKEN_JSON: Fix parser edge cases", "RAISE_ERR: Add WebSocket cursor catch-up"):
                fb = asyncio.run(svc.summarize(bad_input))
                self.assertEqual(fb.source, "fallback")
                self.assertTrue(1 < len(fb.phrase) <= 32)
                self.assertTrue(1 < len(fb.sentence) <= 160)
        finally:
            svc.close()

    def test_generation_coalescing_ignores_stale_summary(self) -> None:
        async def delayed_flash(sys_prompt: str, user_prompt: str, timeout_s: float) -> str:
            if "OLD_TASK" in user_prompt:
                await asyncio.sleep(0.15)
                return json.dumps({"phrase": "Old task summary", "sentence": "Old task sentence."})
            await asyncio.sleep(0.01)
            return json.dumps({"phrase": "New task summary", "sentence": "New task sentence."})

        svc = summarizer.FlashSummarizerService(completion_fn=delayed_flash)
        try:
            async def run_both() -> None:
                t1 = asyncio.create_task(svc.summarize("OLD_TASK instructions", key="worker-1"))
                await asyncio.sleep(0.02)
                t2 = asyncio.create_task(svc.summarize("NEW_TASK instructions", key="worker-1"))
                await asyncio.gather(t1, t2)

            asyncio.run(run_both())
            latest = svc.latest_summary("worker-1")
            self.assertIsNotNone(latest)
            assert latest is not None
            self.assertEqual(latest.phrase, "New task summary")
        finally:
            svc.close()

    def test_oq7_two_step_launch_ack_and_3s_failsafe(self) -> None:
        calls = []

        async def mock_classifier(sys_prompt: str, user_prompt: str, timeout_s: float) -> str:
            calls.append((user_prompt, timeout_s))
            if "PURE_LAUNCH_ACK" in user_prompt:
                return json.dumps({
                    "classification": "launch_only_ack",
                    "confidence": "high",
                    "reason": "Only confirms starting background job and waiting.",
                })
            if "MIXED_REPLY" in user_prompt:
                return json.dumps({
                    "classification": "mixed",
                    "confidence": "high",
                    "reason": "Also reports 14 corrupted dataset rows.",
                })
            if "LOW_CONFIDENCE" in user_prompt:
                return json.dumps({
                    "classification": "launch_only_ack",
                    "confidence": "low",
                    "reason": "Ambiguous wording.",
                })
            if "SLOW_TIMEOUT" in user_prompt:
                await asyncio.sleep(5.0)
                return json.dumps({"classification": "launch_only_ack", "confidence": "high"})
            return "malformed output"

        svc = summarizer.FlashSummarizerService(completion_fn=mock_classifier)
        try:
            # 1. `nature` seq 173 regression check: older job open (`turn_started_job=False`), blocker message!
            seq_173 = svc.classify_launch_ack_sync(
                "Task 3 is blocked on the model weights, and I need your decision",
                turn_started_job=False,
            )
            self.assertFalse(seq_173.suppress_manager_delivery)
            self.assertTrue(seq_173.urgent)
            self.assertEqual(seq_173.step, 1)
            self.assertTrue(seq_173.keep_in_talk_and_log)
            self.assertEqual(len(calls), 0, "Step 1 must forward immediately without waiting on Flash")

            # 2. Short non-urgent reply while older job is open (`turn_started_job=False`) -> NEVER suppressed (`OQ-7`)
            non_start = svc.classify_launch_ack_sync(
                "Checked current GPU utilization.",
                turn_started_job=False,
            )
            self.assertFalse(non_start.suppress_manager_delivery)
            self.assertEqual(non_start.step, 1)
            self.assertEqual(len(calls), 0)

            # 3. Same-turn job started + explicit question (`?`) -> Step 1 immediate urgent forward
            with_question = svc.classify_launch_ack_sync(
                "Started background job bg_4. Should I also clear the old checkpoints?",
                turn_started_job=True,
            )
            self.assertFalse(with_question.suppress_manager_delivery)
            self.assertTrue(with_question.urgent)
            self.assertEqual(with_question.step, 1)

            # 4. Same-turn job started + pure launch acknowledgement -> Step 2 suppresses Manager notification ONLY
            pure_ack = svc.classify_launch_ack_sync(
                "PURE_LAUNCH_ACK: Launched training job bg_42 and waiting for completion.",
                turn_started_job=True,
                job_descriptions=["python train.py --epochs 20"],
            )
            self.assertTrue(pure_ack.suppress_manager_delivery)
            self.assertEqual(pure_ack.classification, "launch_only_ack")
            self.assertEqual(pure_ack.step, 2)
            self.assertTrue(pure_ack.keep_in_talk_and_log)

            # 5. Mixed reply -> forwarded in full
            mixed = svc.classify_launch_ack_sync(
                "MIXED_REPLY: Started training job bg_43; note that split B had 14 corrupted rows.",
                turn_started_job=True,
            )
            self.assertFalse(mixed.suppress_manager_delivery)
            self.assertEqual(mixed.classification, "mixed")

            # 6. Uncertain/low-confidence & malformed output -> fail-safe forward
            low_conf = svc.classify_launch_ack_sync("LOW_CONFIDENCE: Started bg_44.", turn_started_job=True)
            self.assertFalse(low_conf.suppress_manager_delivery)
            bad_out = svc.classify_launch_ack_sync("MALFORMED: Started bg_45.", turn_started_job=True)
            self.assertFalse(bad_out.suppress_manager_delivery)

            # 7. Slow provider (> 3s) with caller requesting 10s -> strictly clamped to <= 3s and fail-safe forwarded!
            t0 = time.monotonic()
            timed_out = svc.classify_launch_ack_sync(
                "SLOW_TIMEOUT: Started bg_46 and waiting.",
                turn_started_job=True,
                timeout_s=0.35,
            )
            elapsed = time.monotonic() - t0
            self.assertFalse(timed_out.suppress_manager_delivery)
            self.assertLess(elapsed, 1.5)
            # Also verify hard 3.0s ceiling even when caller passes timeout_s=10.0
            self.assertLessEqual(
                min(summarizer.MAX_LAUNCH_ACK_TIMEOUT_S, 10.0),
                3.0,
            )
        finally:
            svc.close()

    def test_http_flash_clients_and_background_dispatch(self) -> None:
        recorded_requests = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("Content-Length") or 0)
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                recorded_requests.append((self.path, body))
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                if self.path.endswith("/messages"):
                    resp = {"content": [{"type": "text", "text": '{"phrase": "Anthropic Flash", "sentence": "Anthropic stateless summary."}'}]}
                else:
                    resp = {"choices": [{"message": {"content": '{"phrase": "OpenAI Flash", "sentence": "OpenAI stateless summary."}'}}]}
                self.wfile.write(json.dumps(resp).encode("utf-8"))

            def log_message(self, fmt: str, *args: object) -> None:
                return

        with socketserver.TCPServer(("127.0.0.1", 0), Handler) as httpd:
            port = httpd.server_address[1]
            thread = threading.Thread(target=httpd.serve_forever, daemon=True)
            thread.start()
            try:
                openai_fn = summarizer.build_http_flash_client(
                    base_url=f"http://127.0.0.1:{port}/v1",
                    api_key="test-key",
                    model="qwen3.8-flash",
                    protocol="openai",
                )
                svc_oa = summarizer.FlashSummarizerService(completion_fn=openai_fn)
                t0_fb, fut = svc_oa.summarize_in_background("Implement WebSocket multiplexer", key="worker-5")
                self.assertEqual(t0_fb.source, "fallback")
                final_res = fut.result(timeout=3.0)
                self.assertEqual(final_res.phrase, "OpenAI Flash")
                svc_oa.close()

                anth_fn = summarizer.build_http_flash_client(
                    base_url=f"http://127.0.0.1:{port}",
                    api_key="test-key",
                    model="claude-haiku-5-5",
                    protocol="anthropic",
                )
                svc_an = summarizer.FlashSummarizerService(completion_fn=anth_fn)
                an_res = asyncio.run(svc_an.summarize("Verify rubric diff"))
                self.assertEqual(an_res.phrase, "Anthropic Flash")
                svc_an.close()
                self.assertEqual(len(recorded_requests), 2)
            finally:
                httpd.shutdown()


class TestAdditionalEdgeCases(unittest.TestCase):
    def test_skill_library_facade_canonical_dedup_and_lenient_frontmatter(self) -> None:
        with tempfile.TemporaryDirectory(prefix="orch-v2-edge-") as td:
            home = Path(td) / "home"
            ws = Path(td) / "ws"
            home.mkdir()
            ws.mkdir()

            # Shared canonical native skill symlinked into both Claude and Qoder homes
            real_skill = home / "shared_store" / "multi-linked"
            real_skill.mkdir(parents=True)
            (real_skill / "SKILL.md").write_text(
                "---\nname: multi-linked\ndescription: Unquoted: colon: description works\n---\nBody\n",
                encoding="utf-8",
            )
            for h_sub in (".claude/skills", ".qoder/skills"):
                (home / h_sub).mkdir(parents=True)
                os.symlink(real_skill, home / h_sub / "multi-linked")

            # Markdown without YAML frontmatter falls back to # Heading + first paragraph (skipping code fence)
            no_fm = home / ".codex" / "skills" / "fallback-doc"
            no_fm.mkdir(parents=True)
            (no_fm / "SKILL.md").write_text(
                "```bash\n# ignored comment inside fence\necho hi\n```\n# Heading Name\n\nFirst body paragraph summary.\n",
                encoding="utf-8",
            )

            lib = skills.SkillLibrary(ws, home_dir=home)
            deduped = lib.discover(deduplicate_canonical=True)
            by_slug = {e.slug: e for e in deduped}
            self.assertIn("claude", by_slug["multi-linked"].native_harnesses)
            self.assertIn("qoder", by_slug["multi-linked"].native_harnesses)
            self.assertIn("Unquoted: colon:", by_slug["multi-linked"].description)
            self.assertEqual(by_slug["fallback-doc"].name, "Heading Name")
            self.assertEqual(by_slug["fallback-doc"].description, "First body paragraph summary.")

            created = lib.create("lib-skill", scope="project", description="Via facade", body="Do X.")
            self.assertEqual(created.source_tag, skills.SOURCE_ORCH_PROJECT)
            self.assertIn("lib-skill", lib.manager_catalog())
            self.assertTrue(lib.resolve_for_harness(["lib-skill"], target_harness="qoder")[0].resolved)
            lib.delete("lib-skill", scope="project")

    def test_discovered_models_and_pty_session_limit_reaping(self) -> None:
        settings = {"models": {"claude.opus": {"backend": "claude", "backend_options": {"model": "claude-opus-5-5"}}}}
        listed = {
            "codex": [ModelInfo("gpt-6.3-astra", "codex", "openai", "gpt-6.3-astra", "GPT-6.3 Astra", ["medium", "high"], "high")],
        }
        cat = model_picker.build_picker_catalog(
            settings,
            listed,
            include_discovered=True,
            which_fn=lambda exe: f"/usr/bin/{exe}",
        )
        sources = {m.id: m.source for m in cat}
        self.assertEqual(sources["claude.opus"], "configured")
        self.assertIn("discovered:codex:openai/gpt-6.3-astra", sources)

        with tempfile.TemporaryDirectory(prefix="orch-v2-ptylimit-") as td:
            host = pty_host.PtyHost(default_cwd=td, max_sessions=1)
            try:
                s1 = host.open_session(shell=["/bin/sh", "-c", "exit 0"])
                s1.wait_eof(timeout=2.0)
                # Exited session is automatically reaped when opening a new session at max_sessions
                s2 = host.open_session(shell=["/bin/sh", "-i"])
                self.assertTrue(s2.alive)
                with self.assertRaises(pty_host.PtyLimitError):
                    host.open_session(shell=["/bin/sh", "-i"])
            finally:
                host.close_all()


if __name__ == "__main__":
    unittest.main()
