"""Pass-2 controller changes, using only local temporary fixtures."""
import json
import os
import sqlite3
import tempfile
import threading
import time
import unittest
from contextlib import closing
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import yaml

from orch.runtime import accounts, contracts as C, hub, recovery, workers
from orch.runtime.board import Board
from orch.runtime.engine import Engine
from orch.runtime.store import Store


class Fixture(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.run = self.root / ".orch/runs/demo/test"
        self.run.mkdir(parents=True)

    def file(self, name, text):
        path = self.root / name
        path.parent.mkdir(exist_ok=True, parents=True)
        path.write_text(text, encoding="utf-8")
        return path

    def log(self, name, *events):
        return self.file(name, "".join(json.dumps(e) + "\n" for e in events))


class Usage(Fixture):
    def setUp(self):
        super().setUp()
        self.addCleanup(accounts.clear_discovery_caches)
        self.day = datetime.now().date().isoformat()
        self.codex = ".codex/sessions/" + self.day.replace("-", "/")
        self.qwen = f".qwen/usage/token-usage-{self.day[:7]}.jsonl"

    def test_all_six_and_rate_windows(self):
        event = {"timestamp": self.day, "message": {"id": "m", "usage": {
            "input_tokens": 10, "cache_creation_input_tokens": 20, "cache_read_input_tokens": 4, "output_tokens": 8}}}
        self.log(".claude/projects/x/a.jsonl", event, event, {"timestamp": "2000-01-01",
                 "message": {"id": "old", "usage": {"input_tokens": 99}}})
        self.log(".claude/projects/y/b.jsonl", event)
        self.file(".codex/config.toml", "model_provider = 'custom'")
        def count(n, limits=None):
            return {"type": "event_msg", "payload": {"type": "token_count", "rate_limits": limits,
                    "info": {"total_token_usage": {"total_tokens": n}}}}
        self.log(self.codex + "/rollout-1.jsonl", count(8, {"primary": {"used_percent": 51}}))
        self.log(self.codex + "/rollout-2.jsonl", count(4), count(11))
        db = self.file(".local/share/opencode/opencode.db", "")
        with closing(sqlite3.connect(db)) as conn:
            conn.execute("create table message(time_created integer, data text)")
            conn.executemany("insert into message values (?,?)", [
                (stamp, json.dumps({"tokens": {"total": 9}, "cost": 0.25})) for stamp in (0, time.time()*1000)])
            conn.commit()
        self.log(self.qwen, {"localDate": self.day, "totalTokens": 18}, {"localDate": "old", "totalTokens": 88})
        self.file(".qoder/.auth/user", "").write_bytes(b"\xff" * 48)
        turns = [{"backend": b, "meta": {"usage": {"input_tokens": 1, "output_tokens": 2}}}
                 for b in accounts.SUPPORTED_BACKENDS]
        self.log(self.run / "rounds/r001/turns.jsonl", *turns,
                 {"backend": "qwen", "meta": {"usage": {"total_tokens": 27}}},
                 {"backend": "agy", "ended_at": "1999-12-31", "meta": {"usage": {"total_tokens": 4}}})
        with patch.object(accounts.sqlite3, "connect", wraps=sqlite3.connect) as connect:
            start = time.monotonic()
            rows = accounts._collect_daily_token_usage(self.root, self.root)
            self.assertLessEqual(time.monotonic() - start, .040)
            self.assertIn("mode=ro", connect.call_args.args[0])
        self.assertEqual({b: x["tokens"] for b, x in rows.items()},
                         dict(claude=42, codex=19, opencode=9, qwen=30, agy=3, qoder=3))
        self.assertEqual(rows["opencode"], dict(day=self.day, tokens=9, cost_usd=.25, prices_known=True,
                                                turns_today=1))
        self.assertEqual(rows["claude"]["turns_today"], 1)
        self.assertIsNone(rows["codex"]["cost_usd"])
        payload = accounts.get_accounts_payload(self.root, home_dir=self.root, env={}, which_fn=lambda _: None)
        self.assertTrue(payload["usage"]["qoder"]["logged_in"])
        self.assertEqual(payload["usage"]["codex"]["session"]["used_percent"], 51)
        for backend, row in rows.items():
            self.assertEqual(payload["usage"][backend]["api_spend"], row)

    def test_cache_isolation_expiry_and_bad_files(self):
        self.log(self.qwen, {"localDate": self.day, "totalTokens": 12})
        self.file(".local/share/opencode/opencode.db", "broken")
        self.file(".claude/projects/demo/bad.jsonl", 'not-json\n{"usage":')
        self.file("secret", '{"localDate":"' + self.day + '","totalTokens":111}')
        def tokens(workspace):
            return accounts._collect_daily_token_usage(self.root, workspace)["qwen"]["tokens"]
        self.assertEqual(tokens(self.root), 12)
        self.log(self.qwen, {"localDate": self.day, "totalTokens": 120})
        # Fresh 300s TTL survives 60s frontend polls without re-scanning or regressing to 0.
        base_now = time.monotonic()
        with patch.object(accounts.time, "monotonic", return_value=base_now + 60):
            self.assertEqual(tokens(self.root), 12)
        self.assertEqual(tokens(None), 120)
        (self.root / self.qwen).unlink()
        (self.root / self.qwen).symlink_to(self.root / "secret")
        # Stale-while-revalidate (>300s): immediately returns last-known value (12), then background refresh updates it (0).
        with patch.object(accounts.time, "monotonic", return_value=base_now + 301):
            self.assertEqual(tokens(self.root), 12)
        deadline = time.time() + 1.0
        while time.time() < deadline:
            with patch.object(accounts.time, "monotonic", return_value=base_now + 302):
                if tokens(self.root) == 0:
                    break
            time.sleep(0.01)
        with patch.object(accounts.time, "monotonic", return_value=base_now + 302):
            self.assertEqual(tokens(self.root), 0)

    def test_scan_limits_and_day_boundary(self):
        for i in range(41):
            path = self.log(f".claude/projects/demo/{i}.jsonl",
                            {"message": {"id": str(i), "usage": {"input_tokens": 99 if i == 0 else 1}}})
            os.utime(path, (time.time() + i, time.time() + i))
        stale = self.log(self.run / "rounds/r1/turns.jsonl", {"backend": "agy", "meta": {"usage": {"total_tokens": 3}}})
        os.utime(stale, (1, 1))
        rows = accounts._collect_daily_token_usage(self.root, self.root)
        self.assertEqual(rows["claude"]["tokens"], 40)
        self.assertEqual(rows["agy"]["tokens"], 0)

    def test_codex_eight_rollout_cap_and_cumulative_counts(self):
        def sample(percent):
            return {"type": "event_msg", "payload": {"type": "token_count",
                    "info": {"total_token_usage": {"total_tokens": 100}},
                    "rate_limits": {"primary": {"used_percent": percent}} if percent else None}}
        for i in range(9):
            path = self.log(self.codex + f"/rollout-{i}.jsonl", sample(10 if i == 0 else None))
            os.utime(path, (i + 1, i + 1))
        self.assertIsNone(accounts._codex_usage_tail(self.root / ".codex"))
        path = self.log(self.codex + "/rollout-1.jsonl", sample(22))
        os.utime(path, (2, 2))
        self.assertEqual(accounts._codex_usage_tail(self.root / ".codex")["primary"]["used_percent"], 22)
        self.assertEqual(accounts._collect_daily_token_usage(self.root, None)["codex"]["tokens"], 900)

    def test_large_log_counter_before_trailing_output(self):
        path = self.log(self.codex + "/rollout-big.jsonl",
                        {"type": "event_msg", "payload": {"type": "token_count",
                         "info": {"total_token_usage": {"total_tokens": 123}}}})
        with path.open("ab") as stream:
            stream.write(b"x" * (700 << 10) + b"\n")
        self.assertEqual(accounts._collect_daily_token_usage(self.root, None)["codex"]["tokens"], 123)

    def test_slow_scan_does_not_block_or_repeat(self):
        ready = threading.Event()
        def scan(home, workspace, day):
            ready.wait(2.0)
            return accounts._empty_spend(day)
        with patch.object(accounts, "_scan_daily", side_effect=scan), \
             patch.object(accounts, "_DAILY_COLD_WAIT_S", 0.03):
            try:
                started = time.monotonic()
                accounts._collect_daily_token_usage(self.root, None)
                self.assertLessEqual(time.monotonic() - started, .120)
            finally:
                ready.set()
            accounts._collect_daily_token_usage(self.root, None)

    def test_cold_first_call_250ms_and_warm_discovery_caches(self):
        real_scan = accounts._scan_daily
        self.log(self.qwen, {"localDate": self.day, "totalTokens": 456})
        def realistic_cold_scan(home, workspace, day):
            time.sleep(0.18)
            return real_scan(home, workspace, day)
        with patch.object(accounts, "_scan_daily", side_effect=realistic_cold_scan) as scanner:
            # Cold call 1 waits up to 1.0s (not 32ms), so a realistic ~180ms scan returns 456 immediately on call 1.
            first = accounts._collect_daily_token_usage(self.root, self.root)
            self.assertEqual(first["qwen"]["tokens"], 456)
            self.assertEqual(scanner.call_count, 1)

        accounts.clear_discovery_caches()
        with patch.object(accounts, "discover_providers", return_value=[]), \
             patch.object(accounts, "discover_cli_models", return_value={}) as models_spy:
            t0 = time.monotonic()
            accounts.warm_discovery_caches(self.root, home_dir=self.root)
            self.assertLess(time.monotonic() - t0, 0.05)
            deadline = time.time() + 1.5
            while time.time() < deadline and not accounts._DAILY_LAST:
                time.sleep(0.02)
            self.assertEqual(
                accounts._collect_daily_token_usage(self.root, self.root)["qwen"]["tokens"],
                456,
            )
            deadline = time.time() + 1.5
            while time.time() < deadline and models_spy.call_count == 0:
                time.sleep(0.02)
            self.assertGreaterEqual(models_spy.call_count, 1)


class Roster(Fixture):
    def test_dashboard_summary_separation(self):
        agents = {role.value: C.Agent(role.value, role) for role in C.Role}
        snap = C.Snapshot(agents=agents, reviews={"r": C.PendingReview("r", "worker", "critic", "private",
                                                                       critic_message="started")})
        state = C.public_state(snap, dashboard=True)
        self.assertNotIn("reviews", state)
        self.assertNotIn("private", json.dumps(state))
        self.assertEqual(state["active_reviews"], {"critic": {"worker": "worker", "active": True}})
        state["turns"]["manager"] = {"reply": {"split_summary": {"sentence": "# **Result** *ok* [report](url)"}}}
        state["agents"]["worker"].update(choice={"name": "second"}, switch={"target": {"model_id": "third"},
                                              "reason": "backup"}, summary={"phrase": "*总判定：PASS"})
        state["work_board"] = {"items": {
            "done": {"status": "done", "title": "Old", "assignees": ["worker", "critic"]},
            "gone": {"status": "dropped"}, "next": {"status": "next", "assignees": ["worker"], "title": "Later"},
            "now": {"id": "now", "status": "current", "assignees": ["worker"], "title": "Edit"}}}
        state["milestone_board"] = {"milestones": [{"status": "current", "title": "Design"}]}
        self.file(".orch/goal.md", "# Heading\n\n- **Make** it work\nMore")
        board = Board(None, self.run)
        state["run"]["workspace"] = str(self.root)
        board.dashboard_state = lambda: state
        roster = {r["id"]: r for r in board.team_roster()}
        self.assertEqual(roster["manager"]["assignment_summary"], "Make it work · Milestone: Design · 2 active · 1/3 done")
        self.assertEqual(roster["manager"]["last_report"], "Result ok report")
        state["agents"]["manager"]["summary"] = {"sentence": "## **Done** with `docs` and [code](link)"}
        updated_roster = board.team_roster()
        self.assertEqual(updated_roster[0]["id"], "advisor")
        updated_by_id = {r["id"]: r for r in updated_roster}
        self.assertEqual(updated_by_id["manager"]["last_report"], "Done with docs and code")
        self.assertEqual(roster["critic"]["assignment_summary"], "Reviewing worker")
        worker = roster["worker"]
        self.assertEqual(worker["assignment_summary"], "now: Edit")
        self.assertEqual(worker["last_report"], "总判定：PASS")
        self.assertTrue(worker["on_backup"])
        self.assertEqual((worker["queued_model"], worker["switching_model"], worker["switch_reason"]), ("", "third", "backup"))
        for role in ("monitor", "fixer", "auditor"):
            self.assertTrue(roster[role]["assignment_summary"])

    def test_idle_stale_assignments_and_paired_review(self):
        agents = {r: {"role": r, "assignment": {"line": "Old"}} for r in ("worker", "critic", "manager", "fixer")}
        state = {"agents": agents, "work_board": {"items": {"i": {
            "title": "Old", "status": "completed", "assignees": ["worker", "critic"]}}}}
        def summaries():
            return {r["id"]: r["assignment_summary"] for r in hub.build_team_roster(state)}
        self.assertEqual(summaries()["manager"], "0 active · 1/1 done")
        self.assertEqual(summaries()["worker"], "")
        self.assertEqual(summaries()["critic"], "")
        state["work_board"]["items"].clear()
        agents["fixer"]["status"] = agents["critic"]["status"] = "writing"
        self.assertEqual(summaries()["manager"], "Coordinating project run")
        self.assertEqual(summaries()["critic"], "Old")
        self.assertEqual(summaries()["fixer"], "Old")
        state["work_board"]["items"]["r"] = {"status": "review", "title": "Audit", "assignees": ["worker"]}
        self.assertEqual(summaries()["critic"], "Reviewing Audit")


class Controller(Fixture):
    def setUp(self):
        super().setUp()
        self.clock = SimpleNamespace(now=lambda: 10., monotonic=lambda: 10.)
        self.primary = C.Choice("claude", model_id="main", model="a", effort="high")
        self.backup = C.Choice("codex", model_id="other", model="b", name="other")
        self.worker = C.Agent("w", choice=self.primary, choices=[self.primary, self.backup])
        self.snap = C.Snapshot(agents={"w": self.worker}, run=C.RunInfo("test", "demo", workspace=str(self.root)))
        settings = {"models": {c.model_id: {"backend": c.backend, "backend_options": {"model": c.model}}
                               for c in self.worker.choices}}
        self.engine = Engine(self.run, self.clock, {}, settings, modules=[workers.module()])
        self.engine.store = Mock()

    def test_switch_back_and_insert(self):
        self.worker.choice = self.backup
        actions = self.engine._native_command(C.SwitchModel(agent="w", model="main"), self.snap)
        self.assertEqual(next(a.switch.target for a in actions if isinstance(a, C.StartSwitch)), self.primary)
        self.worker.proc = C.ProcRef()
        self.worker.sessions[""] = C.SessionRef("session")
        self.worker.caps.inserts_while_writing = True
        self.snap.turns["w"] = C.Turn("live", "w")
        self.snap.messages["m"] = C.Message("m", C.USER, "w", "Continue", trigger=C.Trigger.USER_CHAT)
        actions = self.engine._engine_command(C.InsertWaitingMessage(agent="w", message_id="m"), self.snap)
        self.assertEqual(actions[0].turn_id, "live")
        stale = C.InsertWaitingMessage(agent="w", message_id="m", turn_id="old")
        self.assertFalse(self.engine._engine_command(stale, self.snap)[0].ok)

    def test_resume_only_withdraws_pause(self):
        self.snap.gates = {"p": C.Gate("p", C.GateKind.PAUSE), "o": C.Gate("o", C.GateKind.OPERATIONAL, "Check login")}
        close, reply = self.engine._native_command(C.ResumeRun(id="resume"), self.snap)
        self.assertEqual(close.gate_id, "p")
        self.assertFalse(reply.ok)
        self.assertIn("Check login", reply.data["why"])
        self.snap.gates["o"].closed = 1
        self.assertTrue(self.engine._native_command(C.ResumeRun(), self.snap)[-1].ok)

    def test_auth_uses_another_channel_before_user_gate(self):
        same = C.Choice("claude", model="c", name="same")
        other = C.Choice("claude", model="d", name="proxy", env={"API_BASE_URL": "https://proxy.example"})
        self.worker.choices = [self.primary, same, other, self.backup]
        for failure, detail in [(C.ErrorClass.AUTH, ""), (C.ErrorClass.OTHER, "HTTP 401 Unauthorized")]:
            event = C.AgentFailed(agent="w", error=failure, why=detail)
            actions = recovery.module().decide(self.snap, event)
            self.assertFalse(any(isinstance(a, C.OpenGate) for a in actions))
            self.assertEqual(next(a.switch.target for a in actions if isinstance(a, C.StartSwitch)), other)
        self.worker.choices.remove(other)
        actions = recovery.module().decide(self.snap, event)
        self.assertEqual(next(a.switch.target for a in actions if isinstance(a, C.StartSwitch)), self.backup)
        self.worker.choices.remove(self.backup)
        gate = next(a.gate for a in recovery.module().decide(self.snap, event) if isinstance(a, C.OpenGate))
        self.assertEqual((gate.kind, gate.cause), (C.GateKind.OPERATIONAL, C.GateCause.USER_ACTION))

    def test_new_critic_inherits_primary_not_live_backup(self):
        self.worker.worker_only = True
        self.worker.choice = self.backup
        cmd = C.CriticAdd(agent="w", inherit_worker_model=True)
        self.assertFalse(workers.decide(self.snap, C.CriticAdd(agent="w"))[-1].ok)
        self.assertEqual(workers.decide(self.snap, cmd)[0].agent.choice, self.primary)
        template = C.Agent("template", C.Role.CRITIC, choice=C.Choice("agy"))
        self.snap.agents["template"] = template
        self.assertEqual(workers.decide(self.snap, C.CriticAdd(agent="w"))[0].agent.choice, template.choice)
        critic = workers.decide(self.snap, cmd)[0].agent
        self.assertEqual(critic.choices, self.worker.choices)
        self.assertEqual(critic.choice.effort, "high")
        self.assertIsNot(critic.choices, self.worker.choices)

    def test_inherited_critic_persists_ordered_chain_and_role(self):
        self.file(".orch/agents/w/agent.yaml", "name: w\nrole: worker\nmodel: main\n")
        self.worker.worker_only = True
        self.engine.store = Store.create(self.run, self.clock, self.snap)
        self.addCleanup(self.engine.store.close)
        self.engine._event(C.CriticAdd(agent="w", id="add", inherit_worker_model=True))
        data = yaml.safe_load((self.root / ".orch/agents/critic-w/agent.yaml").read_text())
        self.assertEqual(data["role"], "verifier")
        self.assertEqual(data["model"], "main")
        self.assertEqual(data["backup"], "other")
        self.assertEqual(data["backend_options"]["effort"], "high")
        self.assertEqual(self.engine.store.snapshot().critic_of("w").choices, self.worker.choices)

    def test_restore_critic_chain_with_store(self):
        original = C.Choice("agy", model="old")
        critic = C.Agent("critic-w", C.Role.CRITIC, detached=True, lifecycle=C.Lifecycle.DELETED,
                         choice=original, choices=[original, C.Choice("qwen")],
                         sessions={"agy": C.SessionRef("old", "agy", original)})
        self.snap.agents[critic.id] = critic
        self.engine.store = Store.create(self.run, self.clock, self.snap)
        self.addCleanup(self.engine.store.close)
        cmd = C.CriticAdd(agent="w", id="restore", inherit_worker_model=True)
        self.engine._event(cmd)
        restored = self.engine.store.snapshot().critic_of("w")
        self.assertEqual(restored.choices, [self.primary, self.backup])
        self.assertEqual(restored.choice, self.primary)
        self.assertEqual(restored.sessions["agy"].session_id, "old")
        self.assertTrue(restored.is_open)


class Files(Fixture):
    def setUp(self):
        super().setUp()
        self.store = Mock()
        self.board = Board(SimpleNamespace(store=self.store), self.run)
        self.board.dashboard_state = lambda: {"run": {"workspace": str(self.root)}, "golden": {"path": "guide.md"}}

    def get(self, action, path="", **kw):
        return self.board.hub_fs_get({k: [v] for k, v in dict(action=action, path=path, **kw).items()})

    def test_harness_opt_in_and_safe_docs(self):
        for folder in hub._HIDDEN_HARNESS_AND_TOOL_DIRS:
            self.file(folder + "/probe.txt", "secret tool")
        for path in (".gitignore", ".github/spec", ".orch/goal.md", ".orch/golden.md", ".orch/artifacts.json",
                     ".orch/skills/demo/SKILL.md", ".orch/settings.yaml", ".orch/runs/private", ".env"):
            self.file(path, "needle")
        (self.root / "alias").symlink_to(self.root / ".orch/settings.yaml")
        def names(path="", **kw):
            return {e["name"] for e in self.get("readdir", path, show_hidden="1", **kw)[1]["entries"]}
        self.assertEqual(names(), {".orch", ".github", ".gitignore"})
        self.assertEqual(names(".orch"), {"skills", "goal.md", "golden.md", "artifacts.json"})
        self.assertTrue(hub._HIDDEN_HARNESS_AND_TOOL_DIRS <= names(include_harness_dirs="1"))
        self.assertEqual(self.get("search", q="probe")[1]["results"], [])
        self.assertEqual(len(self.get("search", q="probe", include_harness_dirs="1")[1]["results"]),
                         len(hub._HIDDEN_HARNESS_AND_TOOL_DIRS))
        for include in (False, True):
            self.assertEqual(bool(self.board.list_files("probe", include_harness_dirs=include)["files"]), include)
        hits = self.get("search", q="needle", mode="content")[1]["results"]
        self.assertEqual({hit["path"] for hit in hits}, {".gitignore", ".github/spec", ".orch/goal.md", ".orch/golden.md",
                                                         ".orch/artifacts.json", ".orch/skills/demo/SKILL.md"})
        for path in (".orch/goal.md", ".orch/artifacts.json"):
            self.assertEqual(self.board.hub_fs_post({"action": "write", "path": path, "content": "ok"})[0], 200)
            self.assertEqual(self.get("read", path)[1]["content"], "ok")
        for path in (".orch/settings.yaml", ".orch/runs/private", "alias", "../file"):
            self.assertEqual(self.get("read", path)[0], 403)

    def test_safe_flat_files_and_watch_events(self):
        for path in (".orch/goal.md", ".orch/settings.yaml", ".orch/runs/private", ".orch/skills/demo/SKILL.md",
                     ".github/config", ".gitignore"):
            self.file(path, "test")
        paths = {e["path"] for e in self.board.list_files()["files"]}
        self.assertEqual(paths, {".orch/goal.md", ".orch/skills/demo/SKILL.md", ".github/config", ".gitignore"})
        seq = self.board.fs_change_seq()
        self.assertEqual(self.board.hub_fs_post({"action": "write", "path": "task-board.md", "content": "first"})[0], 200)
        self.assertEqual(self.board.hub_fs_post({"action": "write", "path": "task-board.md", "content": "second"})[0], 200)
        self.assertEqual(self.get("read", "task-board.md")[1]["content"], "second")
        self.assertGreater(self.board.fs_change_seq(), seq)
        self.assertFalse(self.get("stat", "milestones.md")[1]["exists"])
        self.assertEqual(self.board.save_file({"path": "task-board.md", "content": "no hash"})[0], 409)
        self.assertEqual(self.store.sync_boards.call_count, 2)

    def test_protected_symlink_and_skills(self):
        private = self.file(".orch/settings.yaml", "private")
        (self.root / "guide.md").symlink_to(private)
        for path in ("guide.md", ".orch/golden.md"):
            self.assertEqual(self.get("read", path)[0], 403)
            self.assertEqual(self.board.hub_fs_post({"action": "write", "path": path, "content": "edit"})[0], 403)
        self.assertEqual(private.read_text(), "private")
        path = ".orch/skills/demo/SKILL.md"
        self.file(path, "skill")
        self.assertEqual(self.get("read", path)[1]["content"], "skill")
        self.assertEqual(self.board.hub_fs_post({"action": "write", "path": path, "content": "edit"})[0], 403)
        self.store.sync_boards.assert_not_called()

    def test_special_board_routes_and_conflicts(self):
        for path, target in (("task-board.md", self.run / "task-board.md"), ("milestones.md", self.run / "milestones.md"),
                             ("guide.md", self.root / "guide.md"), (".orch/golden.md", self.root / "guide.md")):
            self.file(target, "old")
            sha = self.get("stat", path)[1]["entry"]["sha256"]
            self.assertEqual(self.get("read", path)[1]["content"], "old")
            body = {"path": path, "action": "write", "content": "new", "expected_sha256": sha}
            self.assertEqual(self.board.hub_fs_post(body)[0], 200)
            self.assertEqual(self.board.hub_fs_post(body)[0], 409)
            self.assertEqual(target.read_text(), "new")
        self.assertEqual(self.store.sync_boards.call_count, 4)
        self.assertFalse((self.root / "task-board.md").exists())

    def test_long_indented_line_and_same_line_hits(self):
        self.file("notebook.txt", " " * 400 + "word word")
        hits = self.get("search", q="word", mode="content", whole_word="true")[1]["results"]
        self.assertEqual([h["column"] for h in hits], [401, 406])
        self.assertEqual([h["match_length"] for h in hits], [4, 4])

    def test_search_modes_flags_columns_and_limit(self):
        self.file("alpha.py", "    Alpha42 alpha alphaBeta\n\talpha\n")
        def search(**kw):
            return self.get("search", q=kw.pop("q", "alpha"), **kw)[1]
        content = search(mode="content", case_sensitive="1", whole_word="1")
        self.assertFalse(content["truncated"])
        self.assertEqual([(h["line"], h["column"], h["match_length"]) for h in content["results"]],
                         [(1, 13, 5), (2, 2, 5)])
        self.assertTrue(content["results"][0]["preview"].startswith("    "))
        self.assertEqual(search(mode="files")["results"][0]["kind"], "file")
        self.assertTrue(search(mode="all", limit="1")["truncated"])
        hit, = search(mode="content", regex="1", q=r"alpha\d+")["results"]
        self.assertEqual((hit["column"], hit["match_length"]), (5, 7))
        self.assertEqual(self.get("search", q="[", regex="1")[0], 400)
        self.assertEqual(self.get("search", q="alpha", mode="invalid")[0], 400)
