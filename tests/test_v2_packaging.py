"""Isolated non-editable packaging verification for orch-v2."""

from __future__ import annotations

import ast
import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path

try:
    import tomllib  # type: ignore[import-not-found]
except ModuleNotFoundError:  # pragma: no cover - Python < 3.11
    import tomli as tomllib  # type: ignore[no-redef]


REPO_ROOT = Path(__file__).resolve().parent.parent
PYPROJECT_PATH = REPO_ROOT / "pyproject.toml"
ORCH_PKG_DIR = REPO_ROOT / "orch"

# Map import top-level module names to their declared distribution names.
_IMPORT_TO_DIST = {
    "aiohttp": "aiohttp",
    "yaml": "pyyaml",
    "tomli": "tomli",
}


def _collect_regular_files(root: Path, *, include_py: bool, include_non_py: bool) -> set[str]:
    found: set[str] = set()
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d != "__pycache__"]
        for fn in filenames:
            if fn == ".gitkeep":
                continue
            full = Path(dirpath) / fn
            try:
                st = os.lstat(full)
            except OSError:
                continue
            if not stat.S_ISREG(st.st_mode):
                continue
            is_py = fn.endswith(".py")
            if (is_py and include_py) or (not is_py and include_non_py):
                found.add(full.relative_to(root).as_posix())
    return found


def _dep_name(spec: str) -> str:
    head = spec.split(";", 1)[0].strip()
    for sep in ("==", ">=", "<=", "~=", "!=", ">", "<", "[", " "):
        if sep in head:
            head = head.split(sep, 1)[0]
    return head.strip().lower().replace("_", "-")


class TestV2Packaging(unittest.TestCase):
    def test_pyproject_declares_required_runtime_dependencies(self) -> None:
        with open(PYPROJECT_PATH, "rb") as f:
            data = tomllib.load(f)

        deps = data.get("project", {}).get("dependencies", [])
        self.assertIsInstance(deps, list)
        dep_names = {_dep_name(d) for d in deps}

        self.assertIn("aiohttp", dep_names)
        self.assertIn("pyyaml", dep_names)
        self.assertIn("tomli", dep_names)

        # Verify AST scan across orch/**/*.py finds no undeclared third-party imports.
        stdlib = set(sys.stdlib_module_names) | {"__future__", "orch"}
        third_party_imports: set[str] = set()
        for rel in _collect_regular_files(ORCH_PKG_DIR, include_py=True, include_non_py=False):
            src_path = ORCH_PKG_DIR / rel
            tree = ast.parse(src_path.read_text(encoding="utf-8", errors="ignore"), filename=rel)
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        top = alias.name.split(".", 1)[0]
                        if top not in stdlib:
                            third_party_imports.add(top)
                elif isinstance(node, ast.ImportFrom):
                    if node.level == 0 and node.module:
                        top = node.module.split(".", 1)[0]
                        if top not in stdlib:
                            third_party_imports.add(top)

        for mod in sorted(third_party_imports):
            dist = _IMPORT_TO_DIST.get(mod, mod.lower().replace("_", "-"))
            self.assertIn(
                dist,
                dep_names,
                f"Third-party import {mod!r} (dist {dist!r}) is missing from [project].dependencies",
            )

    def test_isolated_build_py_packages_all_non_py_assets(self) -> None:
        from setuptools.config.pyprojecttoml import apply_configuration
        from setuptools.dist import Distribution

        expected_non_py = _collect_regular_files(ORCH_PKG_DIR, include_py=False, include_non_py=True)
        self.assertGreater(len(expected_non_py), 0, "Expected non-.py package assets under orch/")

        with tempfile.TemporaryDirectory(prefix="orch-pkg-test-") as tmp:
            build_lib = Path(tmp) / "lib"
            build_lib.mkdir(parents=True, exist_ok=True)

            egg_base = Path(tmp) / "egg"
            egg_base.mkdir(parents=True, exist_ok=True)

            prev_cwd = os.getcwd()
            try:
                os.chdir(REPO_ROOT)
                dist = Distribution({"script_name": "pyproject.toml"})
                apply_configuration(dist, PYPROJECT_PATH)
                egg_info = dist.get_command_obj("egg_info")
                egg_info.egg_base = str(egg_base)
                cmd = dist.get_command_obj("build_py")
                cmd.build_lib = str(build_lib)
                cmd.ensure_finalized()
                cmd.run()
            finally:
                os.chdir(prev_cwd)

            built_orch = build_lib / "orch"
            self.assertTrue(built_orch.is_dir(), "build_py did not create orch/ in build_lib")

            built_non_py = _collect_regular_files(built_orch, include_py=False, include_non_py=True)
            missing = sorted(expected_non_py - built_non_py)
            self.assertEqual(
                missing,
                [],
                f"{len(missing)} non-.py asset(s) missing from non-editable build_py output: {missing[:20]}",
            )

            # Explicitly verify critical package data files and directories.
            self.assertIn("example_config.yaml", built_non_py)
            self.assertIn("runtime/adapters/qwen_system_settings.json", built_non_py)
            self.assertIn("runtime/page/dist/index.html", built_non_py)

            for prefix in (
                "runtime/prompts/v2/",
                "runtime/page/dist/assets/",
                "runtime/page/dist/cmaps/",
                "runtime/page/dist/standard_fonts/",
                "runtime/page/dist/wasm/",
            ):
                matches = [p for p in built_non_py if p.startswith(prefix)]
                self.assertGreater(
                    len(matches),
                    0,
                    f"Expected packaged files under orch/{prefix}",
                )


if __name__ == "__main__":
    unittest.main()
