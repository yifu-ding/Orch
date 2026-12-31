"""Comprehensive tests for Task 16: Single-Service Multi-Project Hub, Deterministic Team Roster,
Hierarchical Filesystem + WebSocket `fs_changed` Watch, Workspace Git APIs, Unified Provider
Accounts, Zero-YAML Auto-Discovered Model Catalog, Loopback Sibling Forwarding, and Subpath
Reverse-Proxy (`/proxy/8766/api/...`) Compatibility.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import stat
import subprocess
import tempfile
import threading
import time
import unittest
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from aiohttp import ClientSession, WSMsgType, web

from orch import config as orch_config
from orch.runtime import accounts as rt_accounts
from orch.runtime import board as rt_board
from orch.runtime import contracts as C
from orch.runtime import hub as rt_hub
from orch.runtime import model_picker
from orch.runtime.adapters.base import SystemClock
from orch.runtime.store import Store


class _FixedClock:
    def __init__(self, t: float = 1700000000.0):
        self._t = t

    def now(self) -> float:
        return self._t

    def monotonic(self) -> float:
        return self._t


def _http_call(
    port: int,
    method: str,
    path: str,
    body: Any = None,
    *,
    headers: Optional[Dict[str, str]] = None,
) -> Tuple[int, Any, Dict[str, str]]:
    hdrs: Dict[str, str] = {"Host": f"127.0.0.1:{port}"}
    data: Optional[bytes] = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        hdrs["Content-Type"] = "application/json"
    if headers:
        hdrs.update(headers)
    req = Request(f"http://127.0.0.1:{port}{path}", data=data, method=method, headers=hdrs)
    try:
        with urlopen(req, timeout=10.0) as resp:
            raw = resp.read()
            ctype = resp.headers.get("Content-Type", "")
            parsed = json.loads(raw.decode("utf-8")) if "json" in ctype else raw.decode("utf-8", errors="replace")
            return resp.status, parsed, dict(resp.headers)
    except HTTPError as exc:
        raw = exc.read()
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except Exception:
            parsed = raw.decode("utf-8", errors="replace")
        return exc.code, parsed, dict(exc.headers)


def _make_store_runtime(run_dir: Path, ws: Path, project: str, agents: Optional[Dict[str, C.Agent]] = None) -> Any:
    clock = _FixedClock(1700000000.0)
    run_dir.mkdir(parents=True, exist_ok=True)
    if agents is None:
        agents = {
            "manager": C.Agent(
                "manager", C.Role.MANAGER, "manager", str(ws),
                choice=C.Choice("claude", "", "claude-sonnet-4-6", "high", "claude.sonnet"),
                choices=[C.Choice("claude", "", "claude-sonnet-4-6", "high", "claude.sonnet")],
            ),
            "worker-1": C.Agent(
                "worker-1", C.Role.WORKER, "worker-1", str(ws),
                choice=C.Choice("codex", "", "gpt-5.3-codex", "medium", "codex.gpt5"),
                choices=[C.Choice("codex", "", "gpt-5.3-codex", "medium", "codex.gpt5")],
                tier=C.WorkerTier.FAST,
            ),
            "critic-worker-1": C.Agent(
                "critic-worker-1", C.Role.CRITIC, "critic-1", str(ws),
                choice=C.Choice("agy", "", "gemini-2.5-pro", "high", "agy.pro"),
                choices=[C.Choice("agy", "", "gemini-2.5-pro", "high", "agy.pro")],
            ),
        }
    snap = C.Snapshot(
        now=clock.now(),
        run=C.RunInfo(id="run-1", project=project, goal=f"Goal for {project}", workspace=str(ws), started=clock.now()),
        agents=agents,
        paused=True,
    )
    store = Store.create(run_dir, clock, snap)

    class _Rt:
        def __init__(self, st: Store):
            self.store = st
            self._lock = threading.Lock()
            self.settings: Dict[str, Any] = {}

        def state(self) -> Dict[str, Any]:
            return C.public_state(self.store.snapshot())

        def dashboard_state(self) -> Dict[str, Any]:
            return C.public_state(self.store.snapshot(), dashboard=True)

        def submit(self, cmd: Any) -> Dict[str, Any]:
            return {"ok": True, "data": {"cmd": type(cmd).__name__}}

        def message(self, mid: str) -> Optional[C.Message]:
            return self.store.message(mid)

        def messages(self, before: int = 0, limit: int = 50, q: str = "", agent: str = ""):
            return self.store.messages(before=before, limit=limit, q=q, agent=agent)

    return _Rt(store)


class _SubpathProxyServer:
    """Lightweight reverse proxy mounting `/proxy/8766/{tail:.*}` -> `http://127.0.0.1:<upstream_port>/{tail}`."""

    def __init__(self, upstream_port: int, prefix: str = "/proxy/8766"):
        self.upstream_port = upstream_port
        self.prefix = prefix.rstrip("/")
        self._loop = asyncio.new_event_loop()
        self._ready = threading.Event()
        self.port: int = 0
        self._runner: Optional[web.AppRunner] = None
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()
        self._ready.wait(timeout=10.0)

    def _run(self) -> None:
        asyncio.set_event_loop(self._loop)
        self._loop.run_until_complete(self._start())
        self._ready.set()
        try:
            self._loop.run_forever()
        finally:
            if self._runner is not None:
                self._loop.run_until_complete(self._runner.cleanup())
            self._loop.close()

    async def _start(self) -> None:
        upstream_base = f"http://127.0.0.1:{self.upstream_port}"
        upstream_host = f"127.0.0.1:{self.upstream_port}"

        async def forward(request: web.Request) -> web.StreamResponse:
            tail = request.match_info.get("tail", "")
            qs = request.query_string
            url = f"{upstream_base}/{tail}" + (f"?{qs}" if qs else "")
            if request.headers.get("Upgrade", "").lower() == "websocket":
                ws_c = web.WebSocketResponse()
                await ws_c.prepare(request)
                async with ClientSession() as sess:
                    async with sess.ws_connect(url, headers={"Host": upstream_host}) as ws_u:
                        async def c2u():
                            async for m in ws_c:
                                if m.type == WSMsgType.TEXT:
                                    await ws_u.send_str(m.data)
                                elif m.type == WSMsgType.BINARY:
                                    await ws_u.send_bytes(m.data)
                                elif m.type in (WSMsgType.CLOSE, WSMsgType.CLOSING, WSMsgType.CLOSED):
                                    break

                        async def u2c():
                            async for m in ws_u:
                                if m.type == WSMsgType.TEXT:
                                    await ws_c.send_str(m.data)
                                elif m.type == WSMsgType.BINARY:
                                    await ws_c.send_bytes(m.data)
                                elif m.type in (WSMsgType.CLOSE, WSMsgType.CLOSING, WSMsgType.CLOSED):
                                    break

                        t1 = asyncio.create_task(c2u())
                        t2 = asyncio.create_task(u2c())
                        _d, pending = await asyncio.wait({t1, t2}, return_when=asyncio.FIRST_COMPLETED)
                        for p in pending:
                            p.cancel()
                            try:
                                await p
                            except BaseException:
                                pass
                if not ws_c.closed:
                    await ws_c.close()
                return ws_c

            hdrs = {"Host": upstream_host}
            for k in ("Content-Type", "X-Orch-Project"):
                if request.headers.get(k):
                    hdrs[k] = request.headers[k]
            body = await request.read() if request.method in ("POST", "PUT", "PATCH") else None
            async with ClientSession() as sess:
                async with sess.request(request.method, url, headers=hdrs, data=body) as up:
                    data = await up.read()
                    ct = up.headers.get("Content-Type", "application/octet-stream")
                    return web.Response(status=up.status, body=data, headers={"Content-Type": ct})

        app = web.Application()
        app.router.add_route("*", f"{self.prefix}/{{tail:.*}}", forward)
        runner = web.AppRunner(app, access_log=None)
        await runner.setup()
        site = web.TCPSite(runner, "127.0.0.1", 0)
        await site.start()
        self._runner = runner
        self.port = int(site._server.sockets[0].getsockname()[1])

    def shutdown(self) -> None:
        if not self._loop.is_closed():
            self._loop.call_soon_threadsafe(self._loop.stop)
        if self._thread.is_alive():
            self._thread.join(timeout=5.0)


class TestDeterministicTeamRoster(unittest.TestCase):
    def test_roster_ordering_and_pairing(self):
        state = {
            "agents": {
                "auditor": {"role": "auditor", "display": "auditor", "lifecycle": "open", "status": "idle"},
                "worker-10": {"role": "worker", "display": "worker-10", "lifecycle": "open", "status": "idle", "tier": "deep"},
                "critic-worker-2": {"role": "critic", "display": "critic-2", "lifecycle": "open", "status": "idle"},
                "monitor": {"role": "monitor", "display": "monitor", "lifecycle": "open", "status": "idle"},
                "critic-orphan": {"role": "critic", "display": "critic-orphan", "lifecycle": "open", "status": "idle", "detached": True},
                "fixer": {"role": "fixer", "display": "fixer", "lifecycle": "open", "status": "idle"},
                "worker-2": {"role": "worker", "display": "worker-2", "lifecycle": "open", "status": "writing", "tier": "fast"},
                "manager": {
                    "role": "manager", "display": "manager", "lifecycle": "open", "status": "idle",
                    "choice": {"model_id": "agy.gemini-4-neon-high", "backend": "agy", "effort": "high"},
                },
                "worker-1": {"role": "worker", "display": "worker-1", "lifecycle": "open", "status": "idle"},
                "critic-worker-1": {"role": "critic", "display": "critic-1", "lifecycle": "open", "status": "idle"},
                "worker-closed": {"role": "worker", "display": "worker-closed", "lifecycle": "closed", "status": "closed"},
                "worker-deleted": {"role": "worker", "display": "worker-deleted", "lifecycle": "deleted", "status": "closed"},
            },
            "inbox_by_agent": {"manager": ["m1", "m2"]},
        }
        roster = rt_hub.build_team_roster(state)
        ids = [r["id"] for r in roster]
        self.assertEqual(
            ids,
            [
                "manager",
                "worker-1",
                "critic-worker-1",
                "worker-2",
                "critic-worker-2",
                "worker-10",
                "critic-orphan",
                "monitor",
                "fixer",
                "auditor",
            ],
        )
        groups = [r["group"] for r in roster]
        self.assertEqual(
            groups,
            ["manager", "workers", "workers", "workers", "workers", "workers", "workers", "support", "support", "support"],
        )
        by_id = {r["id"]: r for r in roster}
        self.assertEqual(by_id["manager"]["unread"], 2)
        self.assertEqual(by_id["manager"]["model"], "agy.gemini-4-neon-high")
        self.assertEqual(by_id["worker-1"]["paired_with"], "critic-worker-1")
        self.assertEqual(by_id["critic-worker-1"]["paired_with"], "worker-1")
        self.assertEqual(by_id["worker-2"]["paired_with"], "critic-worker-2")
        self.assertEqual(by_id["worker-10"]["paired_with"], "")
        self.assertEqual(by_id["critic-orphan"]["paired_with"], "")
        order_keys = [tuple(r["order_key"]) for r in roster]
        self.assertEqual(order_keys, sorted(order_keys))


class TestMultiProjectHubAndApis(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="orch-v2-hub-test-")
        self.root = Path(self.tmp.name)
        self.home_dir = self.root / "home"
        self.home_dir.mkdir()
        self.registry_path = self.root / "hub_projects.json"

        # Primary project A (with existing v2 run)
        self.ws_a = self.root / "proj_alpha"
        self.ws_a.mkdir()
        (self.ws_a / "README.md").write_text("# Alpha\nHello alpha world\n", encoding="utf-8")
        (self.ws_a / "src").mkdir()
        (self.ws_a / "src" / "app.py").write_text("VALUE = 1\n", encoding="utf-8")
        (self.ws_a / ".gitignore").write_text("*.pyc\n", encoding="utf-8")
        (self.ws_a / ".env").write_text("SECRET_TOKEN=super-secret-env\n", encoding="utf-8")
        (self.ws_a / ".orch-backup-20261205").mkdir()
        (self.ws_a / ".orch-backup-20261205" / "old.md").write_text("backup\n", encoding="utf-8")
        (self.ws_a / ".orch-legacy-v1").mkdir()
        (self.ws_a / ".orch-legacy-v1" / "legacy.md").write_text("legacy\n", encoding="utf-8")
        (self.ws_a / ".orch" / "agents" / "manager").mkdir(parents=True)
        (self.ws_a / ".orch" / "agents" / "manager" / "agent.yaml").write_text("role: manager\n", encoding="utf-8")
        (self.ws_a / ".orch" / "golden.md").write_text("# Golden Alpha\n", encoding="utf-8")

        self.run_a = self.ws_a / ".orch" / "runs" / "alpha" / "20261226-010101"
        self.rt_a = _make_store_runtime(self.run_a, self.ws_a, "alpha")
        self.board_a = rt_board.Board(self.rt_a, self.run_a, home_dir=self.home_dir)

        # Workspace B (plain directory without .orch/runs yet)
        self.ws_b = self.root / "proj_beta"
        self.ws_b.mkdir()
        (self.ws_b / "notes.md").write_text("Beta notes\n", encoding="utf-8")

        # Workspace C (paused saved run, like prune)
        self.ws_c = self.root / "proj_gamma"
        self.ws_c.mkdir()
        (self.ws_c / "gamma.txt").write_text("Gamma content\n", encoding="utf-8")
        self.run_c = self.ws_c / ".orch" / "runs" / "gamma" / "20261226-020202"
        rt_c = _make_store_runtime(self.run_c, self.ws_c, "gamma")
        rt_c.store.close()

        # Sibling v2 server D (served on its own port -> proxy mode)
        self.ws_d = self.root / "proj_sibling"
        self.ws_d.mkdir()
        (self.ws_d / "sibling.md").write_text("Sibling file\n", encoding="utf-8")
        self.run_d = self.ws_d / ".orch" / "runs" / "sibling" / "20261226-030303"
        self.rt_d = _make_store_runtime(self.run_d, self.ws_d, "sibling")
        self.board_d = rt_board.Board(self.rt_d, self.run_d, home_dir=self.home_dir)
        self.srv_d, _ = rt_board.serve(
            self.board_d,
            "127.0.0.1",
            0,
            hub_registry_path=self.root / "sibling_registry.json",
            sibling_ports=(),
            enable_sibling_probe=False,
        )
        self.port_d = self.srv_d.server_address[1]

        # Main Multi-Project Hub server
        self.srv, _ = rt_board.serve(
            self.board_a,
            "127.0.0.1",
            0,
            hub_registry_path=self.registry_path,
            sibling_ports=(self.port_d,),
            enable_sibling_probe=True,
        )
        self.port = self.srv.server_address[1]

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()
        self.srv_d.shutdown()
        self.srv_d.server_close()
        self.rt_a.store.close()
        self.rt_d.store.close()
        self.tmp.cleanup()

    def test_multi_project_lifecycle_routing_proxy_and_protection(self):
        # 1. Initial listing has primary project alpha with deterministic roster
        code, ws_list, _ = _http_call(self.port, "GET", "/api/hub/workspaces")
        self.assertEqual(code, 200)
        self.assertTrue(ws_list["ok"])
        self.assertEqual(ws_list["active_project_id"], "alpha")
        self.assertEqual(len(ws_list["projects"]), 1)
        alpha = ws_list["projects"][0]
        self.assertEqual(alpha["mode"], "local")
        self.assertEqual([r["id"] for r in alpha["roster"]], ["manager", "worker-1", "critic-worker-1"])

        # 2. Protected path and protected port 8767 are strictly refused
        c_prot, r_prot, _ = _http_call(self.port, "POST", "/api/hub/workspaces", {
            "action": "add",
            "path": "/chatgpt_nas/jingzihao/lctx_agent/Orch",
        })
        self.assertEqual(c_prot, 403)
        self.assertFalse(r_prot["ok"])

        c_p8767, r_p8767, _ = _http_call(self.port, "POST", "/api/hub/workspaces", {
            "action": "add",
            "path": str(self.ws_b),
            "proxy_url": "http://127.0.0.1:8767",
        })
        self.assertEqual(c_p8767, 403)
        self.assertFalse(r_p8767["ok"])

        # 3. browse_dir lists subdirectories with git/orch indicators
        c_br, r_br, _ = _http_call(self.port, "POST", "/api/hub/workspaces", {
            "action": "browse_dir",
            "path": str(self.root),
        })
        self.assertEqual(c_br, 200)
        names = {e["name"]: e for e in r_br["entries"]}
        self.assertIn("proj_alpha", names)
        self.assertTrue(names["proj_alpha"]["has_orch"])
        self.assertIn("proj_beta", names)
        self.assertFalse(names["proj_beta"]["has_orch"])

        # 4. Add fresh workspace (beta -> auto-bootstrapped paused local run), saved-run (gamma), and sibling proxy (sibling)
        c_b, r_b, _ = _http_call(self.port, "POST", "/api/hub/workspaces", {"action": "add", "path": str(self.ws_b), "name": "beta"})
        self.assertEqual(c_b, 200)
        self.assertEqual(r_b["project"]["mode"], "local")
        self.assertTrue(r_b["project"]["has_orch_run"])
        self.assertTrue(r_b["project"]["paused"])

        c_c, r_c, _ = _http_call(self.port, "POST", "/api/hub/workspaces", {"action": "add", "path": str(self.ws_c), "name": "gamma"})
        self.assertEqual(c_c, 200)
        self.assertEqual(r_c["project"]["mode"], "local")
        self.assertTrue(r_c["project"]["has_orch_run"])
        self.assertEqual([r["id"] for r in r_c["project"]["roster"]], ["manager", "worker-1", "critic-worker-1"])

        c_d, r_d, _ = _http_call(self.port, "POST", "/api/hub/workspaces", {"action": "add", "path": str(self.ws_d), "name": "sibling"})
        self.assertEqual(c_d, 200)
        self.assertEqual(r_d["project"]["mode"], "proxy")
        self.assertEqual([r["id"] for r in r_d["project"]["roster"]], ["manager", "worker-1", "critic-worker-1"])

        # 5. Route by ?project= and X-Orch-Project across local, workspace_only, and proxy slots
        c1, st_b, _ = _http_call(self.port, "GET", "/api/state?project=beta")
        self.assertEqual(c1, 200)
        self.assertEqual(st_b["run"]["project"], "beta")

        c2, st_c, _ = _http_call(self.port, "GET", "/api/state", headers={"X-Orch-Project": "gamma"})
        self.assertEqual(c2, 200)
        self.assertEqual(st_c["run"]["project"], "gamma")

        c3, st_d, _ = _http_call(self.port, "GET", "/api/state?project=sibling")
        self.assertEqual(c3, 200)
        self.assertEqual(st_d["run"]["project"], "sibling")

        # Proxy slot forwards /api/hub/fs too
        c4, fs_d, _ = _http_call(self.port, "GET", "/api/hub/fs?project=sibling&action=readdir")
        self.assertEqual(c4, 200)
        self.assertEqual([e["name"] for e in fs_d["entries"]], ["sibling.md"])

        # Unknown project returns 404
        c_unk, _, _ = _http_call(self.port, "GET", "/api/state?project=does-not-exist")
        self.assertEqual(c_unk, 404)

        # 6. Switch active default project -> omitted ?project= now routes to beta
        c_sw, r_sw, _ = _http_call(self.port, "POST", "/api/hub/workspaces", {"action": "switch", "project_id": "beta"})
        self.assertEqual(c_sw, 200)
        self.assertEqual(r_sw["active_project_id"], "beta")
        c_def, st_def, _ = _http_call(self.port, "GET", "/api/state")
        self.assertEqual(c_def, 200)
        self.assertEqual(st_def["run"]["project"], "beta")

        # 7. Registry persisted to hub_registry_path
        reg = json.loads(self.registry_path.read_text(encoding="utf-8"))
        self.assertEqual(reg["active_project_id"], "beta")
        self.assertEqual({p["id"] for p in reg["projects"]}, {"beta", "gamma", "sibling"})

        # 8. Cannot remove primary project; removing non-primary unregisters without deleting files
        c_rm_p, _, _ = _http_call(self.port, "POST", "/api/hub/workspaces", {"action": "remove", "project_id": "alpha"})
        self.assertEqual(c_rm_p, 400)
        c_rm_b, r_rm_b, _ = _http_call(self.port, "POST", "/api/hub/workspaces", {"action": "remove", "project_id": "beta"})
        self.assertEqual(c_rm_b, 200)
        self.assertEqual(r_rm_b["active_project_id"], "alpha")
        self.assertTrue((self.ws_b / "notes.md").is_file())

        # 9. Registry reloads persisted projects on a new Hub instance
        reloaded = rt_hub.ProjectHub(
            self.board_a,
            hub_registry_path=self.registry_path,
            home_dir=self.home_dir,
            sibling_ports=(),
            enable_sibling_probe=False,
        )
        try:
            reloaded_ids = {p["id"] for p in reloaded.list_workspaces()["projects"]}
            self.assertEqual(reloaded_ids, {"alpha", "gamma", "sibling"})
            self.assertEqual(reloaded.resolve_slot("sibling").mode, "proxy")
        finally:
            reloaded.close()

    def test_hub_fs_and_websocket_watch_events(self):
        # Single-dir readdir: directories first, show_hidden=0 hides dotfiles
        code, listing, _ = _http_call(self.port, "GET", "/api/hub/fs?action=readdir&path=&show_hidden=0")
        self.assertEqual(code, 200)
        self.assertEqual([e["name"] for e in listing["entries"]], ["src", "README.md"])
        self.assertEqual(listing["entries"][0]["kind"], "directory")
        self.assertEqual(listing["entries"][1]["file_kind"], "markdown")

        # show_hidden=1 exposes .gitignore and .orch while hiding .env, .orch-backup*, .orch-legacy*, and blocking .orch/settings.yaml & .orch/agents
        c_hid, l_hid, _ = _http_call(self.port, "GET", "/api/hub/fs?action=readdir&path=&show_hidden=1")
        self.assertEqual(c_hid, 200)
        hid_names = [e["name"] for e in l_hid["entries"]]
        self.assertIn(".gitignore", hid_names)
        self.assertIn(".orch", hid_names)
        self.assertNotIn(".env", hid_names)
        self.assertNotIn(".orch-backup-20261205", hid_names)
        self.assertNotIn(".orch-legacy-v1", hid_names)

        c_orch, l_orch, _ = _http_call(self.port, "GET", "/api/hub/fs?action=readdir&path=.orch&show_hidden=1")
        self.assertEqual(c_orch, 200)
        self.assertEqual([e["name"] for e in l_orch["entries"]], ["golden.md"])

        for bad in (".env", ".git", ".orch/settings.yaml", ".orch/agents/manager/agent.yaml", "../outside.txt"):
            cb, _, _ = _http_call(self.port, "GET", f"/api/hub/fs?action=stat&path={bad}")
            self.assertEqual(cb, 403, f"expected 403 for {bad}")

        # stat + search
        c_st, st_data, _ = _http_call(self.port, "GET", "/api/hub/fs?action=stat&path=README.md")
        self.assertEqual(c_st, 200)
        self.assertTrue(st_data["exists"])
        sha0 = st_data["entry"]["sha256"]
        self.assertEqual(sha0, hashlib.sha256(b"# Alpha\nHello alpha world\n").hexdigest())

        c_sr, sr_data, _ = _http_call(self.port, "GET", "/api/hub/fs?action=search&q=alpha&limit=20")
        self.assertEqual(c_sr, 200)
        self.assertTrue(any(r["path"] == "README.md" and r["kind"] == "content" for r in sr_data["results"]))

        # write with stale expected_sha256 -> 409 FILE_CHANGED; valid sha -> 200
        c_409, r_409, _ = _http_call(self.port, "POST", "/api/hub/fs", {
            "action": "write",
            "path": "README.md",
            "content": "stale write",
            "expected_sha256": "0" * 64,
        })
        self.assertEqual(c_409, 409)
        self.assertEqual(r_409["error"], "FILE_CHANGED")
        self.assertEqual(r_409["current_sha256"], sha0)

        c_w, r_w, _ = _http_call(self.port, "POST", "/api/hub/fs", {
            "action": "write",
            "path": "README.md",
            "content": "# Alpha v2\n",
            "expected_sha256": sha0,
        })
        self.assertEqual(c_w, 200)
        self.assertTrue(r_w["ok"])

        # mkdir, create_file, rename, delete
        self.assertEqual(_http_call(self.port, "POST", "/api/hub/fs", {"action": "mkdir", "path": "docs"})[0], 200)
        self.assertEqual(_http_call(self.port, "POST", "/api/hub/fs", {"action": "create_file", "path": "docs/a.md", "content": "hi"})[0], 200)
        self.assertEqual(_http_call(self.port, "POST", "/api/hub/fs", {"action": "rename", "path": "docs/a.md", "new_path": "docs/b.md"})[0], 200)
        self.assertTrue((self.ws_a / "docs" / "b.md").is_file())
        self.assertEqual(_http_call(self.port, "POST", "/api/hub/fs", {"action": "delete", "path": "docs/b.md"})[0], 200)
        self.assertFalse((self.ws_a / "docs" / "b.md").exists())

        # WebSocket watchFiles -> fs_changed on both API write and external disk write
        async def check_ws_watch():
            ws_url = f"http://127.0.0.1:{self.port}/api/ws?project=alpha"
            async with ClientSession() as sess:
                async with sess.ws_connect(ws_url, headers={"Host": f"127.0.0.1:{self.port}"}) as ws:
                    await ws.send_json({"type": "watchFiles", "paths": ["README.md", "src/app.py"]})
                    await asyncio.sleep(0.05)

                    # Trigger via POST /api/hub/fs
                    c_api, _, _ = await asyncio.to_thread(
                        _http_call, self.port, "POST", "/api/hub/fs",
                        {"action": "write", "path": "README.md", "content": "# Alpha v3\n"},
                    )
                    self.assertEqual(c_api, 200)

                    got_api = None
                    deadline = time.monotonic() + 3.0
                    while time.monotonic() < deadline:
                        msg = await ws.receive_json(timeout=2.0)
                        if msg.get("kind") == "fs_changed":
                            got_api = msg
                            break
                    self.assertIsNotNone(got_api)
                    self.assertEqual(got_api["project"], "alpha")
                    self.assertIn("README.md", got_api["paths"])

                    # Trigger via external disk modification
                    (self.ws_a / "src" / "app.py").write_text("VALUE = 999\n", encoding="utf-8")
                    got_disk = None
                    deadline = time.monotonic() + 3.0
                    while time.monotonic() < deadline:
                        msg = await ws.receive_json(timeout=2.0)
                        if msg.get("kind") == "fs_changed" and "src/app.py" in msg.get("paths", []):
                            got_disk = msg
                            break
                    self.assertIsNotNone(got_disk)
                    self.assertEqual(got_disk["project"], "alpha")

        asyncio.run(check_ws_watch())

    def test_hub_git_status_and_diff(self):
        # Non-git workspace first
        c0, st0, _ = _http_call(self.port, "GET", "/api/hub/git?action=status")
        self.assertEqual(c0, 200)
        self.assertFalse(st0["is_git"])

        # Initialize a git repo in ws_b and register it
        env = {**os.environ, "GIT_AUTHOR_NAME": "Test", "GIT_AUTHOR_EMAIL": "t@example.com",
               "GIT_COMMITTER_NAME": "Test", "GIT_COMMITTER_EMAIL": "t@example.com"}
        subprocess.run(["git", "init", "-b", "main"], cwd=str(self.ws_b), env=env, check=True, capture_output=True)
        (self.ws_b / "tracked.py").write_text("x = 1\ny = 2\n", encoding="utf-8")
        (self.ws_b / "staged.py").write_text("a = 1\n", encoding="utf-8")
        subprocess.run(["git", "add", "tracked.py", "staged.py"], cwd=str(self.ws_b), env=env, check=True, capture_output=True)
        subprocess.run(["git", "commit", "-m", "init"], cwd=str(self.ws_b), env=env, check=True, capture_output=True)

        # Create unstaged change, staged change, untracked text file, and binary file
        (self.ws_b / "tracked.py").write_text("x = 1\ny = 42\n", encoding="utf-8")
        (self.ws_b / "staged.py").write_text("a = 100\n", encoding="utf-8")
        subprocess.run(["git", "add", "staged.py"], cwd=str(self.ws_b), env=env, check=True, capture_output=True)
        (self.ws_b / "new_untracked.txt").write_text("brand new\n", encoding="utf-8")
        (self.ws_b / "img.png").write_bytes(b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0d")

        _http_call(self.port, "POST", "/api/hub/workspaces", {"action": "add", "path": str(self.ws_b), "name": "gitproj"})

        cs, gs, _ = _http_call(self.port, "GET", "/api/hub/git?project=gitproj&action=status")
        self.assertEqual(cs, 200)
        self.assertTrue(gs["is_git"])
        self.assertEqual(gs["branch"], "main")
        self.assertTrue(bool(gs["head_commit"]))
        by_path = {e["path"]: e for e in gs["entries"]}
        self.assertFalse(by_path["tracked.py"]["staged"])
        self.assertEqual(by_path["tracked.py"]["worktree_status"], "M")
        self.assertTrue(by_path["staged.py"]["staged"])
        self.assertEqual(by_path["staged.py"]["index_status"], "M")
        self.assertTrue(by_path["new_untracked.txt"]["untracked"])

        # Unstaged diff
        cd1, gd1, _ = _http_call(self.port, "GET", "/api/hub/git?project=gitproj&action=diff&path=tracked.py&staged=0")
        self.assertEqual(cd1, 200)
        self.assertFalse(gd1["is_binary"])
        self.assertEqual(gd1["original_content"], "x = 1\ny = 2\n")
        self.assertEqual(gd1["modified_content"], "x = 1\ny = 42\n")
        self.assertIn("+y = 42", gd1["unified_diff"])

        # Staged diff
        cd2, gd2, _ = _http_call(self.port, "GET", "/api/hub/git?project=gitproj&action=diff&path=staged.py&staged=1")
        self.assertEqual(cd2, 200)
        self.assertEqual(gd2["original_content"], "a = 1\n")
        self.assertEqual(gd2["modified_content"], "a = 100\n")
        self.assertIn("+a = 100", gd2["unified_diff"])

        # Untracked diff
        cd3, gd3, _ = _http_call(self.port, "GET", "/api/hub/git?project=gitproj&action=diff&path=new_untracked.txt")
        self.assertEqual(cd3, 200)
        self.assertEqual(gd3["original_content"], "")
        self.assertEqual(gd3["modified_content"], "brand new\n")
        self.assertIn("+brand new", gd3["unified_diff"])

        # Binary diff uses relative raw_new_url (subpath proxy safe)
        cd4, gd4, _ = _http_call(self.port, "GET", "/api/hub/git?project=gitproj&action=diff&path=img.png")
        self.assertEqual(cd4, 200)
        self.assertTrue(gd4["is_binary"])
        self.assertTrue(gd4["raw_new_url"].startswith("api/file-raw?path="))

    def test_accounts_zero_yaml_models_and_secret_masking(self):
        # Seed non-secret local CLI profiles in isolated home_dir
        (self.home_dir / ".claude").mkdir(parents=True)
        (self.home_dir / ".claude" / ".credentials.json").write_text('{"token":"never-read"}', encoding="utf-8")
        (self.home_dir / ".codex").mkdir(parents=True)
        (self.home_dir / ".codex" / "config.toml").write_text(
            'model = "gpt-5.4"\nmodel_provider = "ali"\n[model_providers.ali]\nbase_url = "https://example.invalid"\n[model_providers.backup_p]\nbase_url = "https://b.invalid"\n',
            encoding="utf-8",
        )

        # Add zero-YAML workspace beta
        _http_call(self.port, "POST", "/api/hub/workspaces", {"action": "add", "path": str(self.ws_b), "name": "zero_yaml"})
        self.assertFalse((self.ws_b / ".orch" / "settings.yaml").exists())

        # GET /api/models on zero-YAML workspace returns rich auto-discovered models + efforts
        cm, md, _ = _http_call(self.port, "GET", "/api/models?project=zero_yaml")
        self.assertEqual(cm, 200)
        self.assertGreater(len(md["models"]), 0)
        self.assertTrue(any(m.get("efforts") for m in md["models"]))

        # GET /api/hub/accounts discovers all 6 harnesses and never leaks raw secrets
        ca, acc, _ = _http_call(self.port, "GET", "/api/hub/accounts?project=zero_yaml")
        self.assertEqual(ca, 200)
        self.assertTrue(acc["ok"])
        backends = [p["backend"] for p in acc["providers"]]
        self.assertEqual(backends, ["claude", "codex", "opencode", "agy", "qwen", "qoder"])
        self.assertNotIn("never-read", json.dumps(acc))

        codex_prov = next(p for p in acc["providers"] if p["backend"] == "codex")
        self.assertTrue(codex_prov["logged_in"])
        self.assertIn("provider:ali", {a["id"] for a in codex_prov["accounts"]})

        # switch_cli_account persists selection
        cs, rs, _ = _http_call(self.port, "POST", "/api/hub/accounts?project=zero_yaml", {
            "action": "switch_cli_account",
            "backend": "codex",
            "account_id": "provider:backup_p",
        })
        self.assertEqual(cs, 200)
        self.assertEqual(rs["provider"]["active_account_id"], "provider:backup_p")

        # upsert_channel writes .orch/settings.yaml with 0600 permissions, masks API key, validates with config.parse_models
        raw_secret = "sk-very-secret-test-key-987654321"
        cu, ru, _ = _http_call(self.port, "POST", "/api/hub/accounts?project=zero_yaml", {
            "action": "upsert_channel",
            "id": "custom-openai-proxy",
            "label": "Custom Proxy",
            "backend": "codex",
            "provider": "ali",
            "base_url": "https://proxy.example.invalid/v1",
            "api_key": raw_secret,
            "models": ["gpt-6.2-sol"],
        })
        self.assertEqual(cu, 200)
        self.assertTrue(ru["ok"])
        self.assertNotIn(raw_secret, json.dumps(ru))
        self.assertEqual(ru["channel"]["api_key_masked"], "sk-...****")
        self.assertTrue(ru["channel"]["has_api_key"])

        settings_file = self.ws_b / ".orch" / "settings.yaml"
        self.assertTrue(settings_file.is_file())
        mode_bits = stat.S_IMODE(settings_file.stat().st_mode)
        self.assertEqual(mode_bits, 0o600)

        # Ensure settings.yaml remains 100% valid for orch.config.parse_models
        import yaml
        parsed_yaml = yaml.safe_load(settings_file.read_text(encoding="utf-8"))
        parsed_models = orch_config.parse_models(parsed_yaml.get("models"))
        self.assertIn("codex.ali.gpt-6.2-sol", parsed_models)

        # GET /api/hub/accounts masks key and never exposes raw secret
        ca2, acc2, _ = _http_call(self.port, "GET", "/api/hub/accounts?project=zero_yaml")
        self.assertEqual(ca2, 200)
        self.assertNotIn(raw_secret, json.dumps(acc2))
        self.assertEqual(len(acc2["channels"]), 1)
        self.assertEqual(acc2["channels"][0]["api_key_masked"], "sk-...****")

        # GET /api/models now includes the custom channel overlay model alongside discovered models
        cm2, md2, _ = _http_call(self.port, "GET", "/api/models?project=zero_yaml")
        self.assertEqual(cm2, 200)
        self.assertNotIn(raw_secret, json.dumps(md2))
        self.assertIn("codex.ali.gpt-6.2-sol", {m["id"] for m in md2["models"]})

        # delete_channel removes it cleanly
        cdel, rdel, _ = _http_call(self.port, "POST", "/api/hub/accounts?project=zero_yaml", {
            "action": "delete_channel",
            "id": "custom-openai-proxy",
        })
        self.assertEqual(cdel, 200)
        self.assertEqual(rdel["channels"], [])

    def test_simulated_subpath_proxy_routing_http_and_ws(self):
        # Register sibling proxy project too so we test Hub -> subpath -> proxy forwarding!
        _http_call(self.port, "POST", "/api/hub/workspaces", {"action": "add", "path": str(self.ws_d), "name": "sibling"})

        proxy = _SubpathProxyServer(self.port, prefix="/proxy/8766")
        try:
            c1, ws_data, _ = _http_call(proxy.port, "GET", "/proxy/8766/api/hub/workspaces")
            self.assertEqual(c1, 200)
            self.assertEqual({p["id"] for p in ws_data["projects"]}, {"alpha", "sibling"})

            c2, fs_data, _ = _http_call(proxy.port, "GET", "/proxy/8766/api/hub/fs?project=sibling&action=readdir")
            self.assertEqual(c2, 200)
            self.assertEqual([e["name"] for e in fs_data["entries"]], ["sibling.md"])

            c3, acc_data, _ = _http_call(proxy.port, "GET", "/proxy/8766/api/hub/accounts?project=alpha")
            self.assertEqual(c3, 200)
            self.assertTrue(acc_data["ok"])

            # WebSocket through /proxy/8766/api/ws?project=sibling forwards watchFiles & fs_changed!
            async def check_proxied_ws():
                ws_url = f"http://127.0.0.1:{proxy.port}/proxy/8766/api/ws?project=sibling"
                async with ClientSession() as sess:
                    async with sess.ws_connect(ws_url, headers={"Host": f"127.0.0.1:{proxy.port}"}) as ws:
                        await ws.send_json({"type": "watchFiles", "paths": ["sibling.md"]})
                        await asyncio.sleep(0.05)
                        (self.ws_d / "sibling.md").write_text("Sibling updated via disk\n", encoding="utf-8")
                        got = None
                        deadline = time.monotonic() + 3.0
                        while time.monotonic() < deadline:
                            msg = await ws.receive_json(timeout=2.0)
                            if msg.get("kind") == "fs_changed":
                                got = msg
                                break
                        self.assertIsNotNone(got)
                        self.assertEqual(got["project"], "sibling")
                        self.assertIn("sibling.md", got["paths"])

            asyncio.run(check_proxied_ws())
        finally:
            proxy.shutdown()

    def test_file_save_fs_changed_and_terminal_project_routing(self):
        _http_call(self.port, "POST", "/api/hub/workspaces", {"action": "add", "path": str(self.ws_b), "name": "beta"})

        # /api/file-save triggers fs_changed on WS /api/ws?project=beta
        c_rd, f_rd, _ = _http_call(self.port, "GET", "/api/file?project=beta&path=notes.md")
        self.assertEqual(c_rd, 200)
        sha0 = f_rd["sha256"]

        async def check_file_save_and_term():
            ws_url = f"http://127.0.0.1:{self.port}/api/ws?project=beta"
            term_url = f"http://127.0.0.1:{self.port}/api/ws/terminal?project=beta&session=beta-term"
            hdrs = {"Host": f"127.0.0.1:{self.port}"}
            async with ClientSession() as sess:
                async with sess.ws_connect(ws_url, headers=hdrs) as ws:
                    await ws.send_json({"type": "watchFiles", "paths": ["notes.md"]})
                    await asyncio.sleep(0.05)
                    c_sv, r_sv, _ = await asyncio.to_thread(
                        _http_call, self.port, "POST", "/api/file-save?project=beta",
                        {"path": "notes.md", "content": "Beta updated via file-save\n", "expected_sha256": sha0},
                    )
                    self.assertEqual(c_sv, 200)
                    self.assertTrue(r_sv["ok"])
                    got = None
                    deadline = time.monotonic() + 3.0
                    while time.monotonic() < deadline:
                        msg = await ws.receive_json(timeout=2.0)
                        if msg.get("kind") == "fs_changed":
                            got = msg
                            break
                    self.assertIsNotNone(got)
                    self.assertEqual(got["project"], "beta")
                    self.assertIn("notes.md", got["paths"])

                async with sess.ws_connect(term_url, headers=hdrs) as tws:
                    ready = await tws.receive_json(timeout=3.0)
                    self.assertEqual(ready["type"], "ready")
                    await tws.send_json({"type": "input", "data": "pwd\n"})
                    out_buf = ""
                    deadline = time.monotonic() + 3.0
                    while time.monotonic() < deadline and "proj_beta" not in out_buf:
                        msg = await tws.receive_json(timeout=2.0)
                        if msg.get("type") == "output":
                            out_buf += msg.get("data", "")
                    self.assertIn("proj_beta", out_buf)
                    await tws.send_json({"type": "close"})

        asyncio.run(check_file_save_and_term())

    def test_cli_parser_hub_flags_backward_compatible(self):
        from orch import cli as orch_cli

        ap = orch_cli.build_parser()
        a_run = ap.parse_args(["run", ".", "--serve", "--port", "8766"])
        self.assertTrue(a_run.serve)
        self.assertIsNone(a_run.hub_registry)

        a_run_reg = ap.parse_args(["run", ".", "--serve", "--hub-registry", "/tmp/hub.json"])
        self.assertEqual(a_run_reg.hub_registry, "/tmp/hub.json")

        a_srv = ap.parse_args(["serve", ".", "--hub-registry", "/tmp/hub.json", "--project", "/tmp/a", "--project", "/tmp/b"])
        self.assertEqual(a_srv.hub_registry, "/tmp/hub.json")
        self.assertEqual(a_srv.project, ["/tmp/a", "/tmp/b"])

    def test_project_path_links_and_slug_resolution(self):
        import urllib.request
        from urllib.parse import quote

        # Register with id "next-paper", then rename display name to "rl-quant" (id != name)
        c_add, r_add, _ = _http_call(
            self.port,
            "POST",
            "/api/hub/workspaces",
            {"action": "add", "path": str(self.ws_b), "name": "next-paper"},
        )
        self.assertEqual(c_add, 200)
        pid_rl = r_add["project"]["id"]
        c_ren, _, _ = _http_call(
            self.port,
            "POST",
            "/api/hub/workspaces",
            {"action": "rename", "project_id": pid_rl, "name": "rl-quant"},
        )
        self.assertEqual(c_ren, 200)

        c_add2, r_add2, _ = _http_call(
            self.port,
            "POST",
            "/api/hub/workspaces",
            {"action": "add", "path": str(self.ws_c), "name": "量子纠错"},
        )
        self.assertEqual(c_add2, 200)

        class _NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, req, fp, code, msg, headers, newurl):
                return None

        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())

        def raw_get(path: str):
            req = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}")
            try:
                with opener.open(req, timeout=5) as resp:
                    return resp.status, resp.headers, resp.read()
            except urllib.error.HTTPError as exc:
                return exc.code, exc.headers, exc.read()

        # 1. /rl-quant (display name) and /next-paper (id) both serve HTML index.html directly
        for path in ("/rl-quant", f"/{pid_rl}"):
            code, hdrs, body = raw_get(path)
            self.assertEqual(code, 200)
            self.assertIn("text/html", hdrs.get("Content-Type", ""))
            self.assertIn(b"<html", body.lower())

        # 2. Trailing slash /rl-quant/ redirects cleanly to /rl-quant so relative ./assets resolve
        code_tr, hdrs_tr, _ = raw_get("/rl-quant/")
        self.assertEqual(code_tr, 302)
        self.assertEqual(hdrs_tr.get("Location"), "/rl-quant")

        # 3. Unicode project link works too
        code_zh, hdrs_zh, _ = raw_get(f"/{quote('量子纠错', safe='')}")
        self.assertEqual(code_zh, 200)
        self.assertIn("text/html", hdrs_zh.get("Content-Type", ""))

        # 4. API routing accepts slug/name ("rl-quant") as well as project id ("next-paper")
        c_st, st_body, _ = _http_call(self.port, "GET", "/api/state?project=rl-quant")
        self.assertEqual(c_st, 200)
        self.assertEqual(st_body["run"]["project"], "next-paper")
        c_st2, st_body2, _ = _http_call(self.port, "GET", f"/api/state?project={pid_rl}")
        self.assertEqual(c_st2, 200)
        self.assertEqual(st_body2["run"]["project"], "next-paper")

        # 5. Unknown path still returns 404
        code_404, _, _ = raw_get("/nonexistent-project-slug")
        self.assertEqual(code_404, 404)


if __name__ == "__main__":
    unittest.main()
