"""Package D targeted backend tests: /api/update-check, set_naming_model delegation,
skill source_tag/editable metadata & filtering, and hub/fs op=search compatibility."""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener

_OPENER = build_opener(ProxyHandler({}))

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
if str(ROOT / "tests") not in sys.path:
    sys.path.insert(0, str(ROOT / "tests"))

from orch import update as orch_update
from orch.runtime import accounts as rt_accounts
from orch.runtime import board as rt_board
from orch.runtime import contracts as C
from orch.runtime import skills as rt_skills
from orch.runtime.board import Board, serve


def _git(repo: Path, *args: str) -> str:
    res = subprocess.run(
        ["git", "-C", str(repo), *args],
        check=True,
        capture_output=True,
        text=True,
    )
    return res.stdout.strip()


def _http(port: int, method: str, path: str, body=None):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"Content-Type": "application/json"} if data is not None else {}
    req = Request(f"http://127.0.0.1:{port}{path}", data=data, headers=headers, method=method)
    try:
        with _OPENER.open(req, timeout=5) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except HTTPError as err:
        raw = err.read().decode("utf-8", errors="replace")
        try:
            payload = json.loads(raw)
        except ValueError:
            payload = {"raw": raw}
        return err.code, payload


class _StubRuntime:
    def __init__(self, run_dir: Path, workspace: Path, status: str = "paused") -> None:
        self.run_dir = run_dir
        self.workspace = workspace
        self.status = status
        self.settings = {"models": {}}
        self.commands = []

    def dashboard_state(self):
        return {
            "version": 2,
            "file_backed": True,
            "run": {
                "id": "run-pkg-d",
                "workspace": str(self.workspace),
                "status": self.status,
                "paused": self.status == "paused",
            },
            "settings": {
                "auto_compact_threshold_pct": 30.0,
                "idle_compact_after": 1800.0,
            },
            "agents": {},
            "gates": {},
            "messages": {},
            "turns": {},
        }

    def state(self):
        return self.dashboard_state()

    def submit(self, cmd):
        self.commands.append(cmd)
        return {"ok": True, "shown": "accepted"}


class TestPkgDSkillsClassification(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="orch-pkgd-skills-"))
        self.workspace = self.tmp / "ws"
        self.home = self.tmp / "home"
        self.workspace.mkdir()
        self.home.mkdir()

    def tearDown(self) -> None:
        import shutil
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_classify_skill_source_tags_and_editable(self) -> None:
        rt_skills.create_skill(
            "proj-skill",
            scope="project",
            description="Project skill",
            body="Project instructions",
            workspace=self.workspace,
            home_dir=self.home,
        )
        rt_skills.create_skill(
            "glob-skill",
            scope="global",
            description="Global skill",
            body="Global instructions",
            workspace=self.workspace,
            home_dir=self.home,
        )
        native_dir = self.home / ".claude" / "skills" / "claude-native"
        native_dir.mkdir(parents=True)
        (native_dir / "SKILL.md").write_text("---\nname: claude-native\ndescription: Native\n---\nBody\n", encoding="utf-8")

        entries = rt_skills.discover_skills(workspace=self.workspace, home_dir=self.home, refresh=True)
        by_name = {e.name: e for e in entries}

        self.assertEqual(rt_skills.classify_skill_source(by_name["proj-skill"]), "user")
        self.assertEqual(by_name["proj-skill"].to_dict()["source_category"], "user")
        self.assertTrue(by_name["proj-skill"].editable)

        self.assertEqual(rt_skills.classify_skill_source(by_name["glob-skill"]), "user")
        self.assertTrue(by_name["glob-skill"].editable)

        self.assertEqual(rt_skills.classify_skill_source(by_name["claude-native"]), "harness_builtin")
        self.assertEqual(by_name["claude-native"].to_dict()["source_category"], "harness_builtin")
        self.assertFalse(by_name["claude-native"].editable)

        orch_builtin_entry = rt_skills.SkillEntry(
            id="orch_builtin:core",
            name="core",
            slug="core",
            description="Built-in Orch skill",
            path="/opt/orch/skills/core",
            skill_file="/opt/orch/skills/core/SKILL.md",
            canonical_file="/opt/orch/skills/core/SKILL.md",
            scope="orch_builtin",
            source_tag="orch_builtin",
            source_label="Orch (Built-in)",
            harness="orch",
            editable=False,
        )
        self.assertEqual(rt_skills.classify_skill_source(orch_builtin_entry), "orch_builtin")


class TestPkgDUpdateCheck(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="orch-pkgd-update-"))
        self.origin = self.tmp / "origin.git"
        subprocess.run(["git", "init", "-q", "--bare", str(self.origin)], check=True)
        _git(self.origin, "symbolic-ref", "HEAD", "refs/heads/main")
        self.up = self.tmp / "upstream"
        subprocess.run(["git", "clone", "-q", str(self.origin), str(self.up)], check=True)
        _git(self.up, "config", "user.email", "t@example.com")
        _git(self.up, "config", "user.name", "t")
        (self.up / "a.txt").write_text("v1\n", encoding="utf-8")
        _git(self.up, "add", "a.txt")
        _git(self.up, "commit", "-q", "-m", "v1")
        _git(self.up, "push", "-q", "origin", "HEAD:main")

        self.repo = self.tmp / "local"
        subprocess.run(["git", "clone", "-q", str(self.origin), str(self.repo)], check=True)
        _git(self.repo, "config", "user.email", "t@example.com")
        _git(self.repo, "config", "user.name", "t")

    def tearDown(self) -> None:
        import shutil
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_update_check_main_vs_non_main_and_busy(self) -> None:
        # Advance origin/main by 1 commit
        (self.up / "a.txt").write_text("v2\n", encoding="utf-8")
        _git(self.up, "add", "a.txt")
        _git(self.up, "commit", "-q", "-m", "v2")
        _git(self.up, "push", "-q", "origin", "HEAD:main")

        busy = orch_update.check("running", repo=self.repo)
        self.assertTrue(busy["ok"])
        self.assertFalse(busy["checked"])

        ready = orch_update.check("paused", repo=self.repo)
        self.assertTrue(ready["ok"])
        self.assertTrue(ready["checked"])
        self.assertTrue(ready["on_main"])
        self.assertEqual(ready["behind"], 1)
        self.assertTrue(ready["update"])

        # Non-main branch cannot auto-apply
        _git(self.repo, "checkout", "-q", "-b", "v2-dev")
        branch_res = orch_update.check("paused", repo=self.repo)
        self.assertTrue(branch_res["ok"])
        self.assertFalse(branch_res["on_main"])
        self.assertFalse(branch_res["update"])


class TestPkgDBoardHttpEndpoints(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="orch-pkgd-board-"))
        self.workspace = self.tmp / "ws"
        self.run_dir = self.workspace / ".orch" / "runs" / "r1"
        self.home = self.tmp / "home"
        self.run_dir.mkdir(parents=True)
        self.home.mkdir()
        (self.workspace / "notes.md").write_text("hello package d search\n", encoding="utf-8")

        rt_skills.create_skill(
            "my-user-skill",
            scope="project",
            description="User skill",
            body="Body",
            workspace=self.workspace,
            home_dir=self.home,
        )
        native_dir = self.home / ".codex" / "skills" / "codex-builtin"
        native_dir.mkdir(parents=True)
        (native_dir / "SKILL.md").write_text("---\nname: codex-builtin\ndescription: Codex built-in\n---\nNative\n", encoding="utf-8")

        self.runtime = _StubRuntime(self.run_dir, self.workspace, status="paused")
        self.board = Board(self.runtime, self.run_dir, home_dir=self.home)
        self.server, self.url = serve(
            self.board,
            host="127.0.0.1",
            port=0,
            hub_registry_path=self.tmp / "hub.json",
            enable_sibling_probe=False,
        )
        self.port = self.server.server_address[1]

    def tearDown(self) -> None:
        import shutil
        self.server.shutdown()
        self.server.server_close()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_get_update_check_endpoint(self) -> None:
        fake = {
            "ok": True,
            "checked": True,
            "current": "abc1234",
            "branch": "main",
            "on_main": True,
            "dirty": False,
            "latest": "def5678",
            "behind": 2,
            "ahead": 0,
            "update": True,
        }
        with patch.object(orch_update, "check", return_value=fake):
            status, payload = _http(self.port, "GET", "/api/update-check")
        self.assertEqual(status, 200)
        self.assertTrue(payload["ok"])
        self.assertTrue(payload["update"])
        self.assertEqual(payload["latest"], "def5678")
        self.assertIn("version", payload)

    def test_skills_metadata_and_harness_builtin_filter(self) -> None:
        status, all_payload = _http(self.port, "GET", "/api/skills")
        self.assertEqual(status, 200)
        by_name = {s["name"]: s for s in all_payload["skills"]}
        self.assertEqual(by_name["my-user-skill"]["source_tag"], "user")
        self.assertTrue(by_name["my-user-skill"]["editable"])
        self.assertEqual(by_name["codex-builtin"]["source_tag"], "harness_builtin")
        self.assertFalse(by_name["codex-builtin"]["editable"])

        status2, filtered = _http(self.port, "GET", "/api/skills?include_harness_builtin=0")
        self.assertEqual(status2, 200)
        names = [s["name"] for s in filtered["skills"]]
        self.assertIn("my-user-skill", names)
        self.assertNotIn("codex-builtin", names)

    def test_hub_accounts_set_naming_model_delegation(self) -> None:
        called = {}

        def fake_set_naming_model(ws, body):
            called["ws"] = ws
            called["body"] = dict(body)
            cfg = Path(ws) / ".orch" / "settings.yaml"
            cfg.parent.mkdir(parents=True, exist_ok=True)
            cfg.write_text("naming_model:\n  backend: qwen\n  model: qwen3.8-flash\n", encoding="utf-8")
            return 200, {"ok": True, "naming_model": {"backend": "qwen", "model": "qwen3.8-flash"}}

        with patch.object(rt_accounts, "set_naming_model", fake_set_naming_model, create=True):
            status, payload = _http(
                self.port,
                "POST",
                "/api/hub/accounts",
                {"action": "set_naming_model", "backend": "qwen", "model": "qwen3.8-flash"},
            )
        self.assertEqual(status, 200)
        self.assertTrue(payload["ok"])
        self.assertEqual(called["body"]["model"], "qwen3.8-flash")
        self.assertEqual(self.runtime.settings.get("naming_model", {}).get("model"), "qwen3.8-flash")

        # When set_naming_model is absent on rt_accounts, returns 501 cleanly
        with patch.object(rt_accounts, "set_naming_model", None, create=True):
            st501, p501 = _http(
                self.port,
                "POST",
                "/api/hub/accounts",
                {"action": "set_naming_model", "model": "x"},
            )
        self.assertEqual(st501, 501)
        self.assertFalse(p501["ok"])

    def test_hub_fs_supports_op_and_action_search(self) -> None:
        s1, p1 = _http(self.port, "GET", "/api/hub/fs?op=search&q=notes")
        self.assertEqual(s1, 200)
        self.assertTrue(any(r["path"] == "notes.md" for r in p1["results"]))

        s2, p2 = _http(self.port, "GET", "/api/hub/fs?action=search&q=package")
        self.assertEqual(s2, 200)
        self.assertTrue(any(r["path"] == "notes.md" for r in p2["results"]))


if __name__ == "__main__":
    unittest.main()
