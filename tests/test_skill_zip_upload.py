"""Tests for uploading .zip archives to create/import Orch-managed skills (Project & Global)."""
from __future__ import annotations

import base64
import io
import tempfile
import unittest
import zipfile
from pathlib import Path
from types import SimpleNamespace

from orch.runtime import contracts as C, skills as rt_skills
from orch.runtime.board import Board
from orch.runtime.store import Store


def _make_zip(entries: dict[str, bytes | str], *, symlinks: dict[str, str] | None = None) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name, data in entries.items():
            raw = data.encode("utf-8") if isinstance(data, str) else data
            zf.writestr(name, raw)
        for link_name, target in (symlinks or {}).items():
            zi = zipfile.ZipInfo(link_name)
            zi.create_system = 3
            zi.external_attr = (0o120777 << 16)
            zf.writestr(zi, target)
    return buf.getvalue()


class TestSkillZipUpload(unittest.TestCase):
    def test_preview_and_import_nested_skill_folder_with_companion_files(self) -> None:
        raw_zip = _make_zip({
            "my-analyzer/SKILL.md": "---\nname: my-analyzer\ndescription: Analyze datasets quickly\n---\n\n# Steps\nRun scripts/analyze.py\n",
            "my-analyzer/scripts/analyze.py": "print('ok')\n",
            "my-analyzer/references/schema.md": "# Schema\n",
            "__MACOSX/my-analyzer/._SKILL.md": b"\x00\x05\x16\x07",
            "my-analyzer/.DS_Store": b"\x00\x00",
        })
        preview = rt_skills.preview_zip_skill_source(raw_zip, filename="my-analyzer.zip")
        self.assertEqual(preview["name"], "my-analyzer")
        self.assertEqual(preview["description"], "Analyze datasets quickly")
        self.assertEqual(preview["files"], ["SKILL.md", "references/schema.md", "scripts/analyze.py"])
        self.assertEqual(preview["file_count"], 3)

        with tempfile.TemporaryDirectory() as td:
            ws = Path(td) / "ws"
            home = Path(td) / "home"
            ws.mkdir()
            home.mkdir()
            entry = rt_skills.save_managed_skill_from_zip(
                raw_zip,
                scope="project",
                name="custom-analyzer",
                description="Overridden summary",
                filename="my-analyzer.zip",
                workspace=ws,
                home_dir=home,
            )
            self.assertEqual(entry.slug, "custom-analyzer")
            self.assertEqual(entry.scope, "project")
            skill_dir = ws / ".orch" / "skills" / "custom-analyzer"
            self.assertTrue((skill_dir / "SKILL.md").is_file())
            self.assertTrue((skill_dir / "scripts" / "analyze.py").is_file())
            self.assertTrue((skill_dir / "references" / "schema.md").is_file())
            self.assertIn("Overridden summary", (skill_dir / "SKILL.md").read_text(encoding="utf-8"))
            self.assertFalse((skill_dir / ".DS_Store").exists())

    def test_single_markdown_file_zip_promotes_to_skill_md_in_global_scope(self) -> None:
        raw_zip = _make_zip({"research-guide.md": "# Research Guide\n\nAlways verify sources.\n"})
        preview = rt_skills.preview_zip_skill_source(raw_zip, filename="research-guide.zip")
        self.assertEqual(preview["name"], "research-guide")
        self.assertEqual(preview["files"], ["SKILL.md"])

        with tempfile.TemporaryDirectory() as td:
            home = Path(td) / "home"
            home.mkdir()
            entry = rt_skills.save_managed_skill_from_zip(
                raw_zip,
                scope="global",
                filename="research-guide.zip",
                home_dir=home,
            )
            self.assertEqual(entry.scope, "global")
            self.assertTrue((home / ".orch" / "skills" / "research-guide" / "SKILL.md").is_file())

    def test_security_guards_reject_traversal_symlinks_multiple_skills_and_bad_zip(self) -> None:
        with self.assertRaises(rt_skills.SkillValidationError):
            rt_skills.preview_zip_skill_source(b"not a zip")

        with self.assertRaises(rt_skills.SkillValidationError):
            rt_skills.preview_zip_skill_source(_make_zip({"../escape/SKILL.md": "# bad"}))

        with self.assertRaises(rt_skills.SkillValidationError):
            rt_skills.preview_zip_skill_source(
                _make_zip({"SKILL.md": "# ok"}, symlinks={"evil": "/etc/passwd"})
            )

        with self.assertRaises(rt_skills.SkillValidationError):
            rt_skills.preview_zip_skill_source(
                _make_zip({"a/SKILL.md": "# A", "b/SKILL.md": "# B"})
            )

        with self.assertRaises(rt_skills.SkillValidationError):
            rt_skills.preview_zip_skill_source(_make_zip({"notes.txt": "no markdown"}))

    def test_board_save_skill_preview_zip_and_import_zip(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            ws = root / "ws"
            home = root / "home"
            run_dir = ws / ".orch" / "runs" / "proj" / "r1"
            ws.mkdir(parents=True)
            home.mkdir(parents=True)
            run_dir.mkdir(parents=True)
            clock = SimpleNamespace(now=lambda: 1_700_000_000.0)
            snap = C.Snapshot(
                run=C.RunInfo(id="r1", goal="g", workspace=str(ws)),
                agents={"manager": C.Agent(id="manager", role=C.Role.MANAGER, cwd=str(ws))},
            )
            store = Store.create(run_dir, clock, snap)
            try:
                rt = SimpleNamespace(
                    snapshot=store.snapshot,
                    state=lambda: C.public_state(store.snapshot()),
                    settings={},
                    submit=lambda cmd: {"ok": True},
                )
                board = Board(rt, run_dir, home_dir=home)
                raw_zip = _make_zip({
                    "zip-skill/SKILL.md": "---\nname: zip-skill\ndescription: Imported from zip\n---\n\n# Body\n",
                    "zip-skill/helper.py": "x = 1\n",
                })
                b64 = base64.b64encode(raw_zip).decode("ascii")

                code_p, res_p = board.save_skill({"action": "preview_zip", "zip_base64": b64, "filename": "zip-skill.zip"})
                self.assertEqual(code_p, 200, res_p)
                self.assertTrue(res_p["ok"])
                self.assertEqual(res_p["preview"]["name"], "zip-skill")
                self.assertEqual(res_p["preview"]["files"], ["SKILL.md", "helper.py"])

                code_s, res_s = board.save_skill({
                    "action": "import_zip",
                    "zip_base64": b64,
                    "filename": "zip-skill.zip",
                    "scope": "project",
                })
                self.assertEqual(code_s, 200, res_s)
                self.assertTrue(res_s["ok"])
                self.assertEqual(res_s["skill"]["name"], "zip-skill")
                self.assertTrue((ws / ".orch" / "skills" / "zip-skill" / "helper.py").is_file())
            finally:
                store.close()


if __name__ == "__main__":
    unittest.main()
