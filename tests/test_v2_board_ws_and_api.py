"""Task 12 end-to-end wire contract tests for `orch/runtime/board.py`:
- Static React/Vite bundle serving (`orch/runtime/page/dist/`, `/` & `?review=<path>`) + Host/Origin guards
- Multiplexed `WS /api/ws` (cold 75-item/1 MiB snapshot, 200-item/2 MiB before pages, `(epoch, seq)` catch-up,
  `reset` on `stream_epoch` bump, `liveTextShown(viewerId, shown, seq)` visible-only streaming & monotonic seq guard,
  `16 KiB` desktop / `4 KiB` mobile `output_head` truncation preserving `blob_sha256`, `SubscriptionFence` isolation,
  multi-client concurrency, background `status` diffs & `state` rev notifications, and deterministic v1->v2 synthesis)
- Workspace shell PTY `WS /api/ws/terminal` (`ready`, `input`, `output`, `resize`, `256 KiB` scrollback reconnect, `close`/`exit`)
- v2 REST endpoints (`/api/state`, `/api/command`, `/api/blob/<sha256>`, `/api/models`, `/api/skills`,
  `/api/assignments`, `/api/rubrics`, `/api/files`, `/api/file`, `/api/file-raw`, `/api/file-save` with
  `expected_sha256` optimistic locking, concurrency, `sync_boards()`, CSP sandbox, and traversal/secret guards)
"""
from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
import hashlib
import http.client
import json
import os
from pathlib import Path
import tempfile
import threading
import time
import unittest
from urllib.parse import quote

import aiohttp

from rt_helpers import *  # noqa: F401,F403
from orch.runtime import board as B
from orch.runtime import contracts as C
from orch.runtime.adapters.base import SystemClock
from orch.runtime.golden import read_board
from orch.runtime.milestones import read_checklist
from orch.runtime.store import Store


def http_call(port: int, method: str, path: str, body=None, headers=None):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    hdrs = dict(headers or {})
    if body is not None and "Content-Type" not in hdrs:
        hdrs["Content-Type"] = "application/json"
    payload = body if isinstance(body, (bytes, type(None))) else json.dumps(body).encode("utf-8")
    conn.request(method, path, body=payload, headers=hdrs)
    resp = conn.getresponse()
    raw = resp.read()
    resp_headers = {k.lower(): v for k, v in resp.getheaders()}
    conn.close()
    try:
        parsed = json.loads(raw)
    except ValueError:
        parsed = raw
    return resp.status, parsed, resp_headers


class StoreBackedRuntime:
    """Minimal Runtime backed by a real `Store` (matching `Engine`'s dashboard & store surface)."""

    def __init__(self, run_dir: Path, workspace: Path, settings: dict | None = None):
        self.run_dir = run_dir
        self.workspace = workspace
        self.settings = settings or {}
        self._lock = threading.RLock()
        self.clock = SystemClock()
        self.sync_boards_calls = 0
        self.dashboard_submit_calls = 0
        self.got: list = []

        snap = C.Snapshot(
            now=self.clock.now(),
            run=C.RunInfo(id="run-v2-test", project="proj", workspace=str(workspace), run_dir=str(run_dir)),
            agents={
                "manager": C.Agent(
                    "manager",
                    role=C.Role.MANAGER,
                    display="Manager",
                    choice=C.Choice(backend="claude", model="claude-sonnet", model_id="claude.sonnet", effort="high"),
                    choices=[
                        C.Choice(backend="claude", model="claude-sonnet", model_id="claude.sonnet", effort="high"),
                        C.Choice(backend="codex", model="gpt-5", model_id="codex.gpt5", effort="medium"),
                    ],
                ),
                "worker-1": C.Agent(
                    "worker-1",
                    role=C.Role.WORKER,
                    display="Worker 1",
                    choice=C.Choice(backend="codex", model="gpt-5", model_id="codex.gpt5", effort="medium"),
                    choices=[
                        C.Choice(backend="codex", model="gpt-5", model_id="codex.gpt5", effort="medium"),
                    ],
                ),
            },
            golden=C.GoldenBoard(path=".orch/golden.md"),
            file_backed=True,
        )
        self.store = Store.create(
            run_dir,
            self.clock,
            snap,
            read_checklist=read_checklist,
            read_board=read_board,
        )
        orig_sync = self.store.sync_boards

        def counted_sync():
            self.sync_boards_calls += 1
            return orig_sync()

        self.store.sync_boards = counted_sync  # type: ignore[method-assign]

    def state(self):
        with self._lock:
            return C.public_state(self.store.snapshot())

    def dashboard_state(self):
        with self._lock:
            return C.public_state(self.store.snapshot(), dashboard=True)

    def submit_dashboard(self, command):
        self.dashboard_submit_calls += 1
        return self.submit(command)

    def submit(self, command):
        self.got.append(command)
        if isinstance(command, C.Chat):
            with self.store._mutex, self.store._change() as c:
                mid = C.new_id("chat", command, 0)
                dt = command.delivery or "send_next"
                rc = "pending" if dt == "steer" else "delivered"
                msg = C.Message(
                    mid,
                    C.USER,
                    command.agent or "manager",
                    command.text,
                    delivery_target=dt,
                    receipt=rc,
                    skills=list(command.skills),
                )
                c.actions([C.Send(msg)])
            return C.reply_json(C.CommandReply(command_id=command.id, ok=True, data={"message_id": mid}))
        return C.reply_json(C.CommandReply(command_id=command.id, ok=True, data={}))

    def message(self, mid: str):
        with self._lock:
            return self.store.message(mid)

    def messages(self, before=0, limit=50, q="", agent=""):
        with self._lock:
            return self.store.messages(before=before, limit=limit, q=q, agent=agent)


def _write_v2_events(run_dir: Path, agent: str, events: list[dict], *, append: bool = False) -> None:
    live_dir = run_dir / "live"
    live_dir.mkdir(parents=True, exist_ok=True)
    mode = "a" if append else "w"
    with (live_dir / f"{agent}.jsonl").open(mode, encoding="utf-8") as fh:
        for ev in events:
            fh.write(json.dumps(ev) + "\n")


class TestV2BoardStaticAndSecurity(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.ws = self.root / "ws"
        self.run_dir = self.root / "run"
        self.home_dir = self.root / "home"
        self.ws.mkdir()
        self.run_dir.mkdir()
        self.home_dir.mkdir()
        self.rt = StoreBackedRuntime(self.run_dir, self.ws)
        self.board = B.Board(self.rt, self.run_dir, home_dir=self.home_dir)
        self.srv, self.url = B.serve(self.board, "127.0.0.1", 0)
        self.port = self.srv.server_address[1]

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()
        self.rt.store.close()
        self.tmp.cleanup()

    def test_serves_compiled_dist_index_and_assets_and_review_query(self):
        for route in ("/", "/?review=docs/spec.md"):
            status, body, hdrs = http_call(self.port, "GET", route)
            self.assertEqual(status, 200, route)
            self.assertIn("text/html", hdrs.get("content-type", ""))
            html = body.decode("utf-8")
            self.assertIn('<div id="root"></div>', html)
            self.assertIn("./assets/", html)

        assets = sorted((B.PAGE_DIST_DIR / "assets").glob("*.js"))
        self.assertTrue(assets, "compiled dist/assets/*.js missing")
        entry_js = next((a for a in assets if a.name.startswith("index-")), assets[0])
        status, body, hdrs = http_call(self.port, "GET", f"/assets/{entry_js.name}")
        self.assertEqual(status, 200)
        self.assertIn("javascript", hdrs.get("content-type", ""))
        self.assertGreater(len(body), 100)

    def test_host_and_origin_guards_on_http_and_ws(self):
        for path in ("/api/models", "/api/skills", "/api/files"):
            self.assertEqual(http_call(self.port, "GET", path, headers={"Host": "evil.example"})[0], 403)
            self.assertEqual(
                http_call(self.port, "GET", path, headers={"Origin": "http://evil.example"})[0],
                403,
            )

        async def check_ws_guard():
            async with aiohttp.ClientSession() as sess:
                for ws_path in ("/api/ws", "/api/ws/terminal?session=s1"):
                    for bad_hdrs in ({"Host": "evil.example"}, {"Origin": "http://evil.example"}):
                        with self.assertRaises(aiohttp.WSServerHandshakeError) as ctx:
                            async with sess.ws_connect(f"http://127.0.0.1:{self.port}{ws_path}", headers=bad_hdrs):
                                pass
                        self.assertEqual(ctx.exception.status, 403)

        asyncio.run(check_ws_guard())


class TestV2ConversationWebSocket(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.ws = self.root / "ws"
        self.run_dir = self.root / "run"
        self.home_dir = self.root / "home"
        self.ws.mkdir()
        self.run_dir.mkdir()
        self.home_dir.mkdir()
        self.rt = StoreBackedRuntime(self.run_dir, self.ws)
        self.board = B.Board(self.rt, self.run_dir, home_dir=self.home_dir)
        self.srv, self.url = B.serve(self.board, "127.0.0.1", 0)
        self.port = self.srv.server_address[1]

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()
        self.rt.store.close()
        self.tmp.cleanup()

    def test_snapshot_before_batch_reset_and_budget_caps(self):
        # Write 120 events for manager (epoch 0, seq 1..120)
        events = [
            {
                "kind": "text",
                "cursor": {"epoch": 0, "seq": i},
                "agent": "manager",
                "turn": f"r001-t{i:03d}-manager",
                "at": 1000.0 + i,
                "text": f"line-{i}",
            }
            for i in range(1, 121)
        ]
        _write_v2_events(self.run_dir, "manager", events)

        async def scenario():
            ws_url = f"http://127.0.0.1:{self.port}/api/ws"
            async with aiohttp.ClientSession() as sess:
                async with sess.ws_connect(ws_url) as ws:
                    await ws.send_json({"type": "hello", "clientId": "tab-1"})
                    fence1 = {"clientId": "tab-1", "subscriptionId": 1, "agent": "manager"}
                    await ws.send_json({
                        "type": "subscribe",
                        "agent": "manager",
                        "fence": fence1,
                        "cursor": None,
                        "viewer": {"viewerId": "v1", "shown": True, "seq": 1},
                        "limit": 75,
                        "mobile": False,
                    })
                    snap = await self._recv_kind(ws, "snapshot")
                    self.assertEqual(snap["fence"], fence1)
                    self.assertEqual(len(snap["events"]), 75)
                    self.assertEqual(snap["events"][0]["cursor"]["seq"], 46)
                    self.assertEqual(snap["events"][-1]["cursor"]["seq"], 120)
                    self.assertEqual(snap["cursor"], {"epoch": 0, "seq": 120})
                    self.assertTrue(snap["hasOlder"])

                    # Request older page before seq 46
                    await ws.send_json({
                        "type": "before",
                        "agent": "manager",
                        "fence": fence1,
                        "before": {"epoch": 0, "seq": 46},
                        "limit": 200,
                    })
                    older = await self._recv_kind(ws, "before")
                    self.assertEqual(older["fence"], fence1)
                    self.assertEqual([e["cursor"]["seq"] for e in older["events"]], list(range(1, 46)))
                    self.assertFalse(older["hasOlder"])

                    # Incremental cursor catch-up on a new subscription
                    fence2 = {"clientId": "tab-1", "subscriptionId": 2, "agent": "manager"}
                    await ws.send_json({
                        "type": "subscribe",
                        "agent": "manager",
                        "fence": fence2,
                        "cursor": {"epoch": 0, "seq": 118},
                        "viewer": {"viewerId": "v1", "shown": True, "seq": 2},
                    })
                    catchup = await self._recv_kind(ws, "batch")
                    self.assertEqual(catchup["fence"], fence2)
                    self.assertEqual([e["cursor"]["seq"] for e in catchup["events"]], [119, 120])

                    # Append live seq 121 -> pushed as batch
                    _write_v2_events(self.run_dir, "manager", [{
                        "kind": "text",
                        "cursor": {"epoch": 0, "seq": 121},
                        "agent": "manager",
                        "turn": "r001-t121-manager",
                        "at": 1121.0,
                        "text": "live-121",
                    }], append=True)
                    live = await self._recv_kind(ws, "batch", predicate=lambda f: bool(f["events"]))
                    self.assertEqual(live["fence"], fence2)
                    self.assertEqual([e["cursor"]["seq"] for e in live["events"]], [121])

                    # Bump stream_epoch to 1 -> pushed as reset
                    self.rt.store.reset_session("manager")
                    _write_v2_events(self.run_dir, "manager", [{
                        "kind": "boundary",
                        "cursor": {"epoch": 1, "seq": 1},
                        "agent": "manager",
                        "turn": "",
                        "at": 1200.0,
                        "text": "New session",
                        "status": "reset",
                    }], append=True)
                    self.board.invalidate_state()
                    reset_frame = await self._recv_kind(ws, "reset")
                    self.assertEqual(reset_frame["fence"], fence2)
                    self.assertEqual(reset_frame["cursor"], {"epoch": 1, "seq": 1})
                    self.assertEqual(len(reset_frame["events"]), 1)
                    self.assertEqual(reset_frame["events"][0]["status"], "reset")

        asyncio.run(scenario())

    def test_compact_preserves_history_and_pushes_batch_until_reset(self):
        async def scenario():
            _write_v2_events(self.run_dir, "manager", [
                {
                    "kind": "text",
                    "cursor": {"epoch": 0, "seq": 1},
                    "agent": "manager",
                    "turn": "t1",
                    "at": 1001.0,
                    "text": "before-compact",
                },
            ])
            self.board.invalidate_state()

            ws_url = f"http://127.0.0.1:{self.port}/api/ws"
            async with aiohttp.ClientSession() as sess:
                async with sess.ws_connect(ws_url) as ws:
                    await ws.send_json({"type": "hello", "clientId": "tab-compact"})
                    fence = {"clientId": "tab-compact", "subscriptionId": 1, "agent": "manager"}
                    await ws.send_json({
                        "type": "subscribe",
                        "agent": "manager",
                        "fence": fence,
                        "cursor": None,
                        "viewer": {"viewerId": "v1", "shown": True, "seq": 1},
                        "limit": 20,
                        "mobile": False,
                    })
                    snap = await self._recv_kind(ws, "snapshot")
                    self.assertEqual(snap["cursor"], {"epoch": 0, "seq": 1})
                    self.assertEqual([e["text"] for e in snap["events"]], ["before-compact"])

                    # Compact bumps raw stream_epoch -> effective epoch stays 0 and pushes batch
                    with self.rt.store._mutex:
                        self.rt.store.state.snap.agents["manager"].stream_epoch = 1
                    _write_v2_events(self.run_dir, "manager", [
                        {
                            "kind": "boundary",
                            "cursor": {"epoch": 1, "seq": 1},
                            "agent": "manager",
                            "turn": "",
                            "at": 1010.0,
                            "text": "Context compacted",
                            "status": "compacted",
                        },
                        {
                            "kind": "text",
                            "cursor": {"epoch": 1, "seq": 2},
                            "agent": "manager",
                            "turn": "t2",
                            "at": 1011.0,
                            "text": "after-compact",
                        },
                    ], append=True)
                    self.board.invalidate_state()
                    batch = await self._recv_kind(ws, "batch", predicate=lambda f: bool(f["events"]))
                    self.assertEqual(batch["cursor"], {"epoch": 0, "seq": 3})
                    self.assertEqual([e["text"] for e in batch["events"]], ["Context compacted", "after-compact"])

                    epoch, all_events = self.board.stream_events("manager")
                    self.assertEqual(epoch, 0)
                    self.assertEqual([e["cursor"]["seq"] for e in all_events], [1, 2, 3])
                    self.assertEqual([e["text"] for e in all_events], ["before-compact", "Context compacted", "after-compact"])

                    # Subsequent reset boundary still clears via reset frame at epoch 2
                    self.rt.store.reset_session("manager")
                    _write_v2_events(self.run_dir, "manager", [
                        {
                            "kind": "boundary",
                            "cursor": {"epoch": 2, "seq": 1},
                            "agent": "manager",
                            "turn": "",
                            "at": 1020.0,
                            "text": "New session",
                            "status": "reset",
                        },
                    ], append=True)
                    self.board.invalidate_state()
                    reset_frame = await self._recv_kind(ws, "reset")
                    self.assertEqual(reset_frame["cursor"], {"epoch": 2, "seq": 1})
                    self.assertEqual([e["status"] for e in reset_frame["events"]], ["reset"])

        asyncio.run(scenario())

    def test_snapshot_and_before_byte_budgets(self):
        # 50 events of ~50 KiB each (~2.5 MiB total) -> snapshot <= 1 MiB, before <= 2 MiB
        chunk = "A" * (50 * 1024)
        events = [
            {
                "kind": "text",
                "cursor": {"epoch": 0, "seq": i},
                "agent": "worker-1",
                "turn": "t1",
                "at": 100.0 + i,
                "text": chunk,
            }
            for i in range(1, 51)
        ]
        _write_v2_events(self.run_dir, "worker-1", events)

        async def scenario():
            ws_url = f"http://127.0.0.1:{self.port}/api/ws"
            async with aiohttp.ClientSession() as sess:
                async with sess.ws_connect(ws_url) as ws:
                    fence = {"clientId": "c-budget", "subscriptionId": 1, "agent": "worker-1"}
                    await ws.send_json({
                        "type": "subscribe",
                        "agent": "worker-1",
                        "fence": fence,
                        "cursor": None,
                        "viewer": {"viewerId": "vb", "shown": True, "seq": 1},
                        "limit": 75,
                    })
                    snap = await self._recv_kind(ws, "snapshot")
                    raw_bytes = len(json.dumps(snap["events"]).encode("utf-8"))
                    self.assertLessEqual(raw_bytes, B.SNAPSHOT_MAX_BYTES)
                    self.assertTrue(snap["hasOlder"])
                    first_seq = snap["events"][0]["cursor"]["seq"]
                    self.assertGreater(first_seq, 1)

                    await ws.send_json({
                        "type": "before",
                        "agent": "worker-1",
                        "fence": fence,
                        "before": {"epoch": 0, "seq": first_seq},
                        "limit": 200,
                    })
                    page = await self._recv_kind(ws, "before")
                    page_bytes = len(json.dumps(page["events"]).encode("utf-8"))
                    self.assertLessEqual(page_bytes, B.BEFORE_MAX_BYTES)
                    self.assertTrue(all(e["cursor"]["seq"] < first_seq for e in page["events"]))

        asyncio.run(scenario())

    def test_live_text_shown_multi_client_desktop_mobile_and_fences(self):
        big_output = "Z" * (24 * 1024)
        blob_sha = hashlib.sha256(big_output.encode("utf-8")).hexdigest()
        (self.run_dir / "blobs").mkdir(parents=True, exist_ok=True)
        (self.run_dir / "blobs" / blob_sha).write_text(big_output, encoding="utf-8")

        _write_v2_events(self.run_dir, "manager", [{
            "kind": "tool_end",
            "cursor": {"epoch": 0, "seq": 1},
            "agent": "manager",
            "turn": "t1",
            "at": 100.0,
            "tool_id": "tool-1",
            "status": "completed",
            "output_head": big_output,
            "blob_sha256": blob_sha,
        }])

        async def scenario():
            ws_url = f"http://127.0.0.1:{self.port}/api/ws"
            async with aiohttp.ClientSession() as sess:
                async with sess.ws_connect(ws_url) as ws_desk, sess.ws_connect(ws_url) as ws_mob:
                    await ws_desk.send_json({"type": "hello", "clientId": "desk"})
                    await ws_mob.send_json({"type": "hello", "clientId": "mob"})

                    f_desk = {"clientId": "desk", "subscriptionId": 1, "agent": "manager"}
                    f_mob = {"clientId": "mob", "subscriptionId": 1, "agent": "manager"}

                    await ws_desk.send_json({
                        "type": "subscribe",
                        "agent": "manager",
                        "fence": f_desk,
                        "cursor": None,
                        "viewer": {"viewerId": "vd", "shown": True, "seq": 1},
                        "mobile": False,
                    })
                    await ws_mob.send_json({
                        "type": "subscribe",
                        "agent": "manager",
                        "fence": f_mob,
                        "cursor": None,
                        "viewer": {"viewerId": "vm", "shown": True, "seq": 1},
                        "mobile": True,
                    })

                    snap_d = await self._recv_kind(ws_desk, "snapshot")
                    snap_m = await self._recv_kind(ws_mob, "snapshot")

                    head_d = snap_d["events"][0]["output_head"]
                    head_m = snap_m["events"][0]["output_head"]
                    self.assertEqual(len(head_d.encode("utf-8")), B.DESKTOP_OUTPUT_HEAD_BYTES)
                    self.assertEqual(len(head_m.encode("utf-8")), B.MOBILE_OUTPUT_HEAD_BYTES)
                    self.assertEqual(snap_d["events"][0]["blob_sha256"], blob_sha)
                    self.assertEqual(snap_m["events"][0]["blob_sha256"], blob_sha)

                    # Hide mobile viewer (`seq=2`), then send stale `shown=True` with `seq=1` (must be ignored!)
                    await ws_mob.send_json({
                        "type": "liveTextShown",
                        "fence": f_mob,
                        "viewerId": "vm",
                        "shown": False,
                        "seq": 2,
                    })
                    await ws_mob.send_json({
                        "type": "liveTextShown",
                        "fence": f_mob,
                        "viewerId": "vm",
                        "shown": True,
                        "seq": 1,
                    })
                    await asyncio.sleep(0.05)

                    # Append seq 2 to manager + trigger state rev & agent status diff (pending_question)
                    _write_v2_events(self.run_dir, "manager", [{
                        "kind": "text",
                        "cursor": {"epoch": 0, "seq": 2},
                        "agent": "manager",
                        "turn": "t1",
                        "at": 101.0,
                        "text": "visible-only-update",
                    }], append=True)
                    self.rt.store.upsert_assignment("a1", title="State bump")
                    self.rt.store.ask("manager", "Approve rollout?", ["Yes", "No"], gate_id="g-ws-1")
                    self.board.invalidate_state()

                    # Desktop receives batch seq 2
                    batch_d = await self._recv_kind(ws_desk, "batch", predicate=lambda f: bool(f["events"]))
                    self.assertEqual([e["cursor"]["seq"] for e in batch_d["events"]], [2])

                    # Mobile (hidden) receives state + lightweight status diff, NO conversation frames
                    mob_frames = await self._drain_for(ws_mob, 0.35)
                    self.assertTrue(any(f.get("kind") == "state" for f in mob_frames), mob_frames)
                    self.assertTrue(
                        any(
                            f.get("kind") == "status"
                            and (f.get("event") or {}).get("agent") == "manager"
                            and (f.get("event") or {}).get("pending_question") is True
                            for f in mob_frames
                        ),
                        f"Hidden client missed status diff: {mob_frames}",
                    )
                    self.assertFalse(
                        any(f.get("kind") in ("snapshot", "batch", "reset") for f in mob_frames),
                        f"Hidden client leaked detailed frames: {mob_frames}",
                    )

                    # Re-show mobile with valid monotonic seq=3 -> immediately catches up seq 2
                    await ws_mob.send_json({
                        "type": "liveTextShown",
                        "fence": f_mob,
                        "viewerId": "vm",
                        "shown": True,
                        "seq": 3,
                    })
                    catch_m = await self._recv_kind(ws_mob, "batch", predicate=lambda f: bool(f["events"]))
                    self.assertEqual([e["cursor"]["seq"] for e in catch_m["events"]], [2])

                    # Switch desktop rapidly to worker-1 (subscriptionId=2) and write to both agents
                    f_desk_w = {"clientId": "desk", "subscriptionId": 2, "agent": "worker-1"}
                    await ws_desk.send_json({
                        "type": "subscribe",
                        "agent": "worker-1",
                        "fence": f_desk_w,
                        "cursor": None,
                        "viewer": {"viewerId": "vd", "shown": True, "seq": 2},
                    })
                    snap_w = await self._recv_kind(ws_desk, "snapshot")
                    self.assertEqual(snap_w["fence"], f_desk_w)

                    _write_v2_events(self.run_dir, "manager", [{
                        "kind": "text",
                        "cursor": {"epoch": 0, "seq": 3},
                        "agent": "manager",
                        "turn": "t1",
                        "at": 102.0,
                        "text": "should-not-bleed",
                    }], append=True)
                    _write_v2_events(self.run_dir, "worker-1", [{
                        "kind": "text",
                        "cursor": {"epoch": 0, "seq": 1},
                        "agent": "worker-1",
                        "turn": "tw1",
                        "at": 102.0,
                        "text": "worker-live",
                    }])
                    got_w = await self._recv_kind(ws_desk, "batch", predicate=lambda f: bool(f["events"]))
                    self.assertEqual(got_w["fence"], f_desk_w)
                    self.assertEqual(got_w["events"][0]["agent"], "worker-1")

                    # Unsubscribe desktop and confirm zero further conversation frames arrive
                    await ws_desk.send_json({"type": "unsubscribe", "fence": f_desk_w})
                    await asyncio.sleep(0.05)
                    _write_v2_events(self.run_dir, "worker-1", [{
                        "kind": "text",
                        "cursor": {"epoch": 0, "seq": 2},
                        "agent": "worker-1",
                        "turn": "tw1",
                        "at": 103.0,
                        "text": "after-unsub",
                    }], append=True)
                    after_unsub = await self._drain_for(ws_desk, 0.3)
                    self.assertFalse(any(f.get("kind") in ("snapshot", "batch", "reset") for f in after_unsub))

        asyncio.run(scenario())

        # Blob hydration check
        st_code, raw_blob, hdrs = http_call(self.port, "GET", f"/api/blob/{blob_sha}")
        self.assertEqual(st_code, 200)
        self.assertEqual(hdrs.get("content-type"), "text/plain; charset=utf-8")
        self.assertEqual(raw_blob.decode("utf-8"), big_output)

        # Fallback rounds/blobs/<sha>.txt
        alt_text = "fallback blob body"
        alt_sha = hashlib.sha256(alt_text.encode("utf-8")).hexdigest()
        (self.run_dir / "rounds" / "blobs").mkdir(parents=True, exist_ok=True)
        (self.run_dir / "rounds" / "blobs" / f"{alt_sha}.txt").write_text(alt_text, encoding="utf-8")
        st_code2, raw_blob2, _ = http_call(self.port, "GET", f"/api/blob/{alt_sha}")
        self.assertEqual(st_code2, 200)
        self.assertEqual(raw_blob2.decode("utf-8"), alt_text)
        self.assertEqual(http_call(self.port, "GET", "/api/blob/not-a-sha")[0], 404)

    def test_v1_to_v2_deterministic_stream_synthesis(self):
        rdir = self.run_dir / "rounds" / "r001"
        rdir.mkdir(parents=True, exist_ok=True)
        turn = {
            "turn_id": "r001-t01-worker-1",
            "agent": "worker-1",
            "role": "worker",
            "status": "ok",
            "started_at": "2026-12-25T08:00:00+00:00",
            "ended_at": "2026-12-25T08:00:05+00:00",
            "duration_s": 5.0,
            "input": "Implement feature X\n\n<system-reminder>\nKeep tests passing.\n</system-reminder>",
            "output": "Feature X implemented.",
        }
        (rdir / "turns.jsonl").write_text(json.dumps(turn) + "\n", encoding="utf-8")
        # Legacy live line for an in-progress next turn
        live_dir = self.run_dir / "live"
        live_dir.mkdir(parents=True, exist_ok=True)
        (live_dir / "worker-1.jsonl").write_text(
            json.dumps({"at": 1798185700.0, "k": "tool", "s": "run_tests", "turn": "r001-t02-worker-1", "tool_id": "t9"}) + "\n",
            encoding="utf-8",
        )

        async def scenario():
            ws_url = f"http://127.0.0.1:{self.port}/api/ws"
            async with aiohttp.ClientSession() as sess:
                async with sess.ws_connect(ws_url) as ws1, sess.ws_connect(ws_url) as ws2:
                    f1 = {"clientId": "c1", "subscriptionId": 1, "agent": "worker-1"}
                    f2 = {"clientId": "c2", "subscriptionId": 1, "agent": "worker-1"}
                    for ws, f in ((ws1, f1), (ws2, f2)):
                        await ws.send_json({
                            "type": "subscribe",
                            "agent": "worker-1",
                            "fence": f,
                            "cursor": None,
                            "viewer": {"viewerId": "v", "shown": True, "seq": 1},
                        })
                    s1 = await self._recv_kind(ws1, "snapshot")
                    s2 = await self._recv_kind(ws2, "snapshot")
                    self.assertEqual(s1["events"], s2["events"])
                    kinds = [e["kind"] for e in s1["events"]]
                    self.assertEqual(kinds, ["turn_start", "input", "text", "turn_end", "tool_start"])
                    self.assertEqual(s1["events"][1]["text"], "Implement feature X")
                    self.assertEqual(s1["events"][1]["reminders"], ["Keep tests passing."])
                    self.assertEqual(s1["events"][2]["text"], "Feature X implemented.")
                    self.assertEqual(s1["events"][4]["label"], "run_tests")
                    self.assertEqual([e["cursor"]["seq"] for e in s1["events"]], [1, 2, 3, 4, 5])

        asyncio.run(scenario())

    async def _recv_kind(self, ws, kind: str, *, predicate=None, timeout: float = 4.0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            rem = max(0.05, deadline - time.monotonic())
            msg = await ws.receive(timeout=rem)
            if msg.type != aiohttp.WSMsgType.TEXT:
                continue
            data = json.loads(msg.data)
            if data.get("kind") == kind and (predicate is None or predicate(data)):
                return data
        raise AssertionError(f"Timed out waiting for WS frame kind={kind!r}")

    async def _drain_for(self, ws, duration: float) -> list[dict]:
        frames = []
        deadline = time.monotonic() + duration
        while time.monotonic() < deadline:
            rem = max(0.02, deadline - time.monotonic())
            try:
                msg = await ws.receive(timeout=rem)
            except asyncio.TimeoutError:
                break
            if msg.type == aiohttp.WSMsgType.TEXT:
                frames.append(json.loads(msg.data))
        return frames


class TestV2TerminalWebSocket(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.ws = self.root / "ws"
        self.run_dir = self.root / "run"
        self.home_dir = self.root / "home"
        self.ws.mkdir()
        self.run_dir.mkdir()
        self.home_dir.mkdir()
        self.rt = StoreBackedRuntime(self.run_dir, self.ws)
        self.board = B.Board(self.rt, self.run_dir, home_dir=self.home_dir)
        self.srv, self.url = B.serve(self.board, "127.0.0.1", 0)
        self.port = self.srv.server_address[1]

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()
        self.rt.store.close()
        self.tmp.cleanup()

    def test_terminal_io_resize_reconnect_scrollback_and_close(self):
        async def scenario():
            url = f"http://127.0.0.1:{self.port}/api/ws/terminal?session=term-v2-1"
            async with aiohttp.ClientSession() as sess:
                # 1. Connect, run command, resize, then drop socket without closing PTY
                async with sess.ws_connect(url) as ws1:
                    ready1 = json.loads((await ws1.receive(timeout=5.0)).data)
                    self.assertEqual(ready1["type"], "ready")
                    self.assertEqual(ready1["session"], "term-v2-1")

                    await ws1.send_json({"type": "resize", "cols": 100, "rows": 30})
                    await ws1.send_json({"type": "input", "data": "echo PTY_TOKEN_42 && pwd\n"})

                    buf = ""
                    deadline = time.monotonic() + 5.0
                    while time.monotonic() < deadline and ("PTY_TOKEN_42" not in buf or str(self.ws.resolve()) not in buf):
                        msg = await ws1.receive(timeout=max(0.1, deadline - time.monotonic()))
                        if msg.type == aiohttp.WSMsgType.TEXT:
                            d = json.loads(msg.data)
                            if d.get("type") == "output":
                                buf += d["data"]
                    self.assertIn("PTY_TOKEN_42", buf)
                    self.assertIn(str(self.ws.resolve()), buf)

                    pty_sess = self.board.get_pty_host().get_session("term-v2-1")
                    self.assertEqual((pty_sess.cols, pty_sess.rows), (100, 30))

                # 2. Reconnect to same session -> scrollback replays PTY_TOKEN_42, then close cleanly
                async with sess.ws_connect(url) as ws2:
                    ready2 = json.loads((await ws2.receive(timeout=5.0)).data)
                    self.assertEqual(ready2["type"], "ready")
                    self.assertEqual(ready2["session"], "term-v2-1")

                    replay = ""
                    deadline = time.monotonic() + 3.0
                    while time.monotonic() < deadline and "PTY_TOKEN_42" not in replay:
                        msg = await ws2.receive(timeout=max(0.1, deadline - time.monotonic()))
                        if msg.type == aiohttp.WSMsgType.TEXT:
                            d = json.loads(msg.data)
                            if d.get("type") == "output":
                                replay += d["data"]
                    self.assertIn("PTY_TOKEN_42", replay)

                    await ws2.send_json({"type": "close"})
                    exited = False
                    deadline = time.monotonic() + 4.0
                    while time.monotonic() < deadline:
                        msg = await ws2.receive(timeout=max(0.1, deadline - time.monotonic()))
                        if msg.type == aiohttp.WSMsgType.TEXT:
                            d = json.loads(msg.data)
                            if d.get("type") == "exit":
                                exited = True
                                break
                        elif msg.type in (aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.CLOSED):
                            break
                    self.assertTrue(exited)

        asyncio.run(scenario())


class TestV2RestEndpoints(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.ws = self.root / "ws"
        self.run_dir = self.root / "run"
        self.home_dir = self.root / "home"
        self.ws.mkdir()
        self.run_dir.mkdir()
        self.home_dir.mkdir()

        settings = {
            "models": {
                "claude.sonnet": {
                    "backend": "claude",
                    "backend_options": {"model": "claude-sonnet-4", "effort": "high"},
                    "env": {"ANTHROPIC_API_KEY": "sk-secret-do-not-leak-123456"},
                    "label": "Claude Sonnet",
                    "aliases": ["sonnet"],
                    "tier": "deep",
                },
                "codex.gpt5": {
                    "backend": "codex",
                    "backend_options": {"model": "gpt-5", "effort": "medium"},
                    "env": {"OPENAI_API_KEY": "sk-openai-secret-999999"},
                    "label": "GPT-5",
                    "default_backup": ["claude.sonnet"],
                },
                "qwen.flash": {
                    "backend": "qwen",
                    "backend_options": {"model": "qwen3.8-flash"},
                    "tier": "fast",
                },
            }
        }
        self.rt = StoreBackedRuntime(self.run_dir, self.ws, settings=settings)
        self.board = B.Board(self.rt, self.run_dir, home_dir=self.home_dir)
        self.srv, self.url = B.serve(self.board, "127.0.0.1", 0)
        self.port = self.srv.server_address[1]

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()
        self.rt.store.close()
        self.tmp.cleanup()

    def test_state_and_command_chat_delivery_receipt(self):
        code, st, _ = http_call(self.port, "GET", "/api/state")
        self.assertEqual(code, 200)
        self.assertEqual(st["version"], 2)
        self.assertIn("rev", st)
        self.assertIn("work_board", st)
        self.assertIn("rubrics", st)
        self.assertIn("inbox_seqs", st)  # dashboard_state returned for file_backed v2 run

        code, res, _ = http_call(self.port, "POST", "/api/command", {
            "type": "Chat",
            "id": "cmd-chat-1",
            "agent": "manager",
            "text": "Status check",
            "delivery": "steer",
        })
        self.assertEqual(code, 200)
        self.assertTrue(res["ok"])
        self.assertGreaterEqual(self.rt.dashboard_submit_calls, 1)
        self.assertEqual(res["data"]["delivery_target"], "steer")
        self.assertEqual(res["data"]["receipt"], "pending")

    def test_models_endpoint_secret_free_and_backup_preview(self):
        code, data, _ = http_call(self.port, "GET", "/api/models?agent=manager")
        self.assertEqual(code, 200)
        raw_text = json.dumps(data)
        self.assertNotIn("sk-secret-do-not-leak", raw_text)
        self.assertNotIn("sk-openai-secret", raw_text)
        configured_ids = {m["id"] for m in data["models"] if m.get("source", "configured") == "configured"}
        self.assertEqual(configured_ids, {"claude.sonnet", "codex.gpt5", "qwen.flash"})
        # codex.gpt5 has explicit default_backup -> ["claude.sonnet"]
        self.assertEqual(data["backup_preview"]["codex.gpt5"], ["claude.sonnet"])
        # Switching manager from claude.sonnet -> qwen.flash rotates claude.sonnet to front (if healthy) or behind codex.gpt5
        self.assertIn("claude.sonnet", data["backup_preview"]["qwen.flash"])
        self.assertNotIn("qwen.flash", data["backup_preview"]["qwen.flash"])

    def test_skills_global_project_crud_and_native_readonly(self):
        # Create a read-only native skill under home/.claude/skills/native-one/SKILL.md
        native_dir = self.home_dir / ".claude" / "skills" / "native-one"
        native_dir.mkdir(parents=True)
        (native_dir / "SKILL.md").write_text("---\nname: native-one\ndescription: Native skill\n---\nHello native\n")

        # Create Global skill
        c1, r1, _ = http_call(self.port, "POST", "/api/skills", {
            "scope": "global",
            "name": "shared-skill",
            "description": "Global version",
            "content": "# Global body\n",
        })
        self.assertEqual(c1, 200)
        self.assertTrue(r1["ok"])
        self.assertEqual(r1["skill"]["scope"], "global")
        self.assertTrue(r1["skill"]["editable"])
        self.assertIn("Global body", r1["skill"]["content"])

        # Create Project skill shadowing Global
        c2, r2, _ = http_call(self.port, "POST", "/api/skills", {
            "scope": "project",
            "name": "shared-skill",
            "description": "Project override",
            "content": "# Project body\n",
        })
        self.assertEqual(c2, 200)
        self.assertEqual(r2["skill"]["scope"], "project")

        # List skills: project + global (with content) + native (read-only, no content)
        c3, listed, _ = http_call(self.port, "GET", "/api/skills")
        self.assertEqual(c3, 200)
        by_key = {(s["scope"], s["name"]): s for s in listed["skills"]}
        self.assertIn(("project", "shared-skill"), by_key)
        self.assertIn(("global", "shared-skill"), by_key)
        self.assertIn(("native", "native-one"), by_key)
        self.assertTrue(by_key[("global", "shared-skill")]["shadowed"])
        self.assertFalse(by_key[("project", "shared-skill")]["shadowed"])
        self.assertIn("Project body", by_key[("project", "shared-skill")]["content"])
        self.assertFalse(by_key[("native", "native-one")]["editable"])
        self.assertNotIn("content", by_key[("native", "native-one")])

        # Editable global Orch skill SKILL.md is readable via GET /api/file and writable via /api/file-save
        global_path = by_key[("global", "shared-skill")]["path"]
        cf, rf, _ = http_call(self.port, "GET", f"/api/file?path={quote(global_path, safe='')}")
        self.assertEqual(cf, 200)
        self.assertIn("Global body", rf["content"])
        cfs, _, _ = http_call(self.port, "POST", "/api/file-save", {
            "path": global_path,
            "content": rf["content"] + "\nEdited via file-save\n",
            "expected_sha256": rf["sha256"],
        })
        self.assertEqual(cfs, 200)

        # Read-only native skill SKILL.md is readable via GET /api/file and blocked (403) on /api/file-save
        native_path = by_key[("native", "native-one")]["path"]
        cfn, rfn, _ = http_call(self.port, "GET", f"/api/file?path={quote(native_path, safe='')}")
        self.assertEqual(cfn, 200)
        cfs_n, _, _ = http_call(self.port, "POST", "/api/file-save", {
            "path": native_path,
            "content": "hacked",
            "expected_sha256": rfn["sha256"],
        })
        self.assertEqual(cfs_n, 403)

        # Attempting to edit/delete native skill -> 403
        self.assertEqual(
            http_call(self.port, "POST", "/api/skills", {
                "scope": "claude",
                "name": "native-one",
                "content": "bad",
            })[0],
            403,
        )
        self.assertEqual(
            http_call(self.port, "DELETE", "/api/skills?scope=claude&name=native-one")[0],
            403,
        )

        # Delete project skill -> succeeds
        cd, rd, _ = http_call(self.port, "DELETE", "/api/skills?scope=project&name=shared-skill")
        self.assertEqual(cd, 200)
        self.assertTrue(rd["ok"])

    def test_assignments_upsert_move_and_stale_flow_revision_conflict(self):
        c1, r1, _ = http_call(self.port, "POST", "/api/assignments", {
            "action": "upsert",
            "id": "a1",
            "title": "First task",
            "description": "Step 1",
        })
        self.assertEqual(c1, 200)
        self.assertEqual(r1["item"]["id"], "a1")

        c2, r2, _ = http_call(self.port, "POST", "/api/assignments", {
            "action": "upsert",
            "id": "a2",
            "title": "Second task",
        })
        self.assertEqual(c2, 200)
        rev0 = r2["work_board"]["flow_revision"]

        # Valid move using current flow_revision
        cm, rm, _ = http_call(self.port, "POST", "/api/assignments", {
            "action": "move",
            "id": "a2",
            "target_id": "a1",
            "mode": "parallel",
            "flow_revision": rev0,
        })
        self.assertEqual(cm, 200)
        self.assertNotEqual(rm["work_board"]["flow_revision"], rev0)
        self.assertEqual(rm["work_board"]["items"]["a2"]["flow_after"], [])

        # Stale flow_revision -> 409
        cs, rs, _ = http_call(self.port, "POST", "/api/assignments", {
            "action": "move",
            "id": "a2",
            "target_id": "a1",
            "mode": "after",
            "flow_revision": rev0,
        })
        self.assertEqual(cs, 409)
        self.assertFalse(rs["ok"])

        # Concurrent move race with identical flow_revision -> exactly 1 succeeds (200), 1 fails (409)
        rev1 = rm["work_board"]["flow_revision"]

        def do_move(mode: str):
            return http_call(self.port, "POST", "/api/assignments", {
                "action": "move",
                "id": "a2",
                "target_id": "a1",
                "mode": mode,
                "flow_revision": rev1,
            })

        with ThreadPoolExecutor(max_workers=2) as pool:
            f1 = pool.submit(do_move, "before")
            f2 = pool.submit(do_move, "after")
            m1, m2 = f1.result(), f2.result()
        self.assertEqual(sorted([m1[0], m2[0]]), [200, 409])

    def test_rubrics_markdown_nodes_preserve_ids_approve_and_reject(self):
        http_call(self.port, "POST", "/api/assignments", {
            "action": "upsert",
            "id": "a1",
            "title": "Build API",
        })
        # v1 via markdown
        c1, r1, _ = http_call(self.port, "POST", "/api/rubrics", {
            "action": "edit",
            "assignment_id": "a1",
            "markdown": "- Root criterion\n  - Sub criterion",
            "reason": "Initial rubric",
            "base_version": 0,
        })
        self.assertEqual(c1, 200)
        v1 = r1["version"]
        self.assertEqual(v1["rubric_version"], 1)
        nodes_v1 = v1["nodes"]
        root_id = next(k for k, n in nodes_v1.items() if n["parent"] == "")
        child_id = next(k for k, n in nodes_v1.items() if n["parent"] == root_id)

        # Approve v1
        ca, ra, _ = http_call(self.port, "POST", "/api/rubrics", {
            "action": "approve",
            "assignment_id": "a1",
            "version": 1,
        })
        self.assertEqual(ca, 200)
        self.assertEqual(ra["version"]["approved_by"], "user")

        # v2 via Rubrics.tsx `nodes` map: rename existing root_id, keep child_id, add brand-new node with client uid
        edited_nodes = {
            root_id: {"id": root_id, "parent": "", "order": 0, "text": "Root criterion refined", "done": False},
            child_id: {"id": child_id, "parent": root_id, "order": 0, "text": "Sub criterion", "done": False},
            "client-generated-uid-999": {
                "id": "client-generated-uid-999",
                "parent": root_id,
                "order": 1,
                "text": "Brand new check",
                "done": False,
            },
        }
        c2, r2, _ = http_call(self.port, "POST", "/api/rubrics", {
            "action": "edit",
            "assignment_id": "a1",
            "nodes": edited_nodes,
            "reason": "Refined via mind map",
            "base_version": 1,
        })
        self.assertEqual(c2, 200)
        v2 = r2["version"]
        self.assertEqual(v2["rubric_version"], 2)
        self.assertIn(root_id, v2["nodes"])
        self.assertEqual(v2["nodes"][root_id]["text"], "Root criterion refined")
        self.assertIn(root_id, v2["diff"]["edited"])
        self.assertEqual(len(v2["diff"]["added"]), 1)

        # Reject pending v2 -> clears pending_version and notifies Manager
        cr, rr, _ = http_call(self.port, "POST", "/api/rubrics", {
            "action": "reject",
            "assignment_id": "a1",
            "version": 2,
            "reason": "Needs tighter scope",
        })
        self.assertEqual(cr, 200)
        self.assertEqual(rr["pending_version"], 0)
        snap = self.rt.store.snapshot()
        rubric = snap.rubrics["rubric-a1"]
        self.assertEqual(rubric.pending_version, 0)
        self.assertEqual(rubric.active_version, 1)
        mgr_msgs = [m for m in snap.messages.values() if m.recipient == "manager" and "rejected by user" in m.body]
        self.assertTrue(mgr_msgs)
        self.assertIn("Needs tighter scope", mgr_msgs[-1].body)

        # Rejecting again when nothing pending -> 409
        cr2, _, _ = http_call(self.port, "POST", "/api/rubrics", {
            "action": "reject",
            "assignment_id": "a1",
            "version": 2,
        })
        self.assertEqual(cr2, 409)

    def test_files_viewer_raw_csp_security_optimistic_lock_and_concurrency(self):
        # Populate workspace + special files + secret files + symlink escape
        (self.ws / ".orch").mkdir(parents=True, exist_ok=True)
        (self.ws / ".orch" / "golden.md").write_text("# Golden\n\n- Rule 1\n", encoding="utf-8")
        (self.ws / ".orch" / "settings.yaml").write_text("models:\n  secret: sk-123456\n", encoding="utf-8")
        (self.ws / ".env").write_text("API_KEY=supersecret\n", encoding="utf-8")
        (self.ws / ".hidden-note.md").write_text("# Hidden\n", encoding="utf-8")
        (self.ws / ".orch-backup-20261205").mkdir(parents=True, exist_ok=True)
        (self.ws / ".orch-backup-20261205" / "audit.md").write_text("# Backup audit\n", encoding="utf-8")
        (self.ws / "docs").mkdir()
        (self.ws / "docs" / "note.md").write_text("# Hello\n", encoding="utf-8")
        (self.ws / "docs" / "chart.html").write_text("<html><body><script>1</script></body></html>", encoding="utf-8")

        outside = self.root / "outside-secret.txt"
        outside.write_text("DO NOT READ", encoding="utf-8")
        os.symlink(outside, self.ws / "escape.txt")

        # GET /api/files lists special + safe workspace files, excludes hidden dot-dirs/dotfiles, .env, settings.yaml, escape symlink
        cl, rl, _ = http_call(self.port, "GET", "/api/files")
        self.assertEqual(cl, 200)
        paths = [f["path"] for f in rl["files"]]
        self.assertIn("milestones.md", paths)
        self.assertIn("task-board.md", paths)
        self.assertIn(".orch/golden.md", paths)
        self.assertIn("docs/note.md", paths)
        self.assertNotIn(".env", paths)
        self.assertNotIn(".orch/settings.yaml", paths)
        self.assertNotIn("escape.txt", paths)
        self.assertNotIn(".hidden-note.md", paths)
        self.assertNotIn(".orch-backup-20261205/audit.md", paths)

        # Explicit dot-prefixed query or direct /api/file lookup still finds non-secret hidden files while blocking secrets
        cl_b, rl_b, _ = http_call(self.port, "GET", "/api/files?q=.orch-backup")
        self.assertEqual(cl_b, 200)
        self.assertIn(".orch-backup-20261205/audit.md", [f["path"] for f in rl_b["files"]])
        cl_h, rl_h, _ = http_call(self.port, "GET", "/api/files?q=.hidden")
        self.assertEqual(cl_h, 200)
        self.assertIn(".hidden-note.md", [f["path"] for f in rl_h["files"]])
        cl_env, rl_env, _ = http_call(self.port, "GET", "/api/files?q=.env")
        self.assertEqual(cl_env, 200)
        self.assertNotIn(".env", [f["path"] for f in rl_env["files"]])
        cb_read, rb_read, _ = http_call(self.port, "GET", "/api/file?path=.orch-backup-20261205/audit.md")
        self.assertEqual(cb_read, 200)
        self.assertIn("Backup audit", rb_read["content"])

        # Security blocks on /api/file, /api/file-raw, /api/file-save
        for bad in ("../outside-secret.txt", "escape.txt", ".env", ".orch/settings.yaml"):
            enc = quote(bad, safe="")
            self.assertEqual(http_call(self.port, "GET", f"/api/file?path={enc}")[0], 403, bad)
            self.assertEqual(http_call(self.port, "GET", f"/api/file-raw?path={enc}")[0], 403, bad)
            self.assertEqual(
                http_call(self.port, "POST", "/api/file-save", {
                    "path": bad,
                    "content": "x",
                    "expected_sha256": "",
                })[0],
                403,
                bad,
            )

        # /api/file-raw for .html enforces sandbox CSP + nosniff (and does NOT send X-Frame-Options: DENY)
        ch, html_raw, hdrs = http_call(self.port, "GET", "/api/file-raw?path=docs/chart.html")
        self.assertEqual(ch, 200)
        self.assertEqual(hdrs.get("content-security-policy"), "sandbox allow-scripts")
        self.assertEqual(hdrs.get("x-content-type-options"), "nosniff")
        self.assertNotIn("x-frame-options", hdrs)
        self.assertIn(b"<script>", html_raw)

        # Optimistic locking on /api/file-save + concurrent save race
        cf, doc, _ = http_call(self.port, "GET", "/api/file?path=docs/note.md")
        self.assertEqual(cf, 200)
        sha0 = doc["sha256"]

        def do_save(label: str):
            return http_call(self.port, "POST", "/api/file-save", {
                "path": "docs/note.md",
                "content": f"# Updated by {label}\n",
                "expected_sha256": sha0,
            })

        with ThreadPoolExecutor(max_workers=2) as pool:
            f1 = pool.submit(do_save, "t1")
            f2 = pool.submit(do_save, "t2")
            r1, r2 = f1.result(), f2.result()

        statuses = sorted([r1[0], r2[0]])
        self.assertEqual(statuses, [200, 409])
        loser = r1[1] if r1[0] == 409 else r2[1]
        self.assertEqual(loser["error"], "FILE_CHANGED")
        self.assertTrue(loser["current_sha256"])
        self.assertIn("Updated by", loser["current_content"])

        # Saving special board file `milestones.md` triggers store.sync_boards()
        cm, mdoc, _ = http_call(self.port, "GET", "/api/file?path=milestones.md")
        self.assertEqual(cm, 200)
        before_sync = self.rt.sync_boards_calls
        cs, saved, _ = http_call(self.port, "POST", "/api/file-save", {
            "path": "milestones.md",
            "content": "## m1: Stage One [current]\nBuild core\n\n## m2: Stage Two [pending]\nVerify\n",
            "expected_sha256": mdoc["sha256"],
        })
        self.assertEqual(cs, 200)
        self.assertTrue(saved["ok"])
        self.assertGreater(self.rt.sync_boards_calls, before_sync)
        _, st_after, _ = http_call(self.port, "GET", "/api/state")
        self.assertEqual([m["id"] for m in st_after["milestones"]], ["m1", "m2"])

    def test_mirror_worktree_file_preview_diff_and_command_error_propagation(self) -> None:
        import subprocess
        git_env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        git_env.update(
            GIT_AUTHOR_NAME="Test", GIT_AUTHOR_EMAIL="test@example.com",
            GIT_COMMITTER_NAME="Test", GIT_COMMITTER_EMAIL="test@example.com",
            GIT_TERMINAL_PROMPT="0", LC_ALL="C",
        )
        def _g(cwd: Path, *args: str) -> str:
            r = subprocess.run(["git", "-C", str(cwd), *args], env=git_env, capture_output=True, text=True, check=True)
            return r.stdout.strip()

        # Use a dedicated workspace with standard `<ws>/.orch/runs/proj/r1` run_dir so both
        # `worktree_rel` (`.orch/runs/.../mirrors/...`) and `mirrors/...` are exercised live.
        ws = self.root / "mirror_ws"
        run_dir = ws / ".orch" / "runs" / "proj" / "r1"
        ws.mkdir(parents=True, exist_ok=True)
        run_dir.mkdir(parents=True, exist_ok=True)
        _g(ws, "init")
        (ws / "app.py").write_text("x = 1\n", encoding="utf-8")
        _g(ws, "add", "app.py")
        _g(ws, "commit", "-m", "base")
        base_sha = _g(ws, "rev-parse", "HEAD")

        wt = run_dir / "mirrors" / "mirror-1" / "worker-1"
        wt.parent.mkdir(parents=True, exist_ok=True)
        _g(ws, "worktree", "add", "-b", "orch/mirror/mirror-1/worker-1", str(wt), base_sha)
        (wt / "app.py").write_text("x = 42\n", encoding="utf-8")
        _g(wt, "add", "app.py")
        _g(wt, "commit", "-m", "candidate change")
        head_sha = _g(wt, "rev-parse", "HEAD")
        (wt / "new_note.md").write_text("# Candidate Note\n", encoding="utf-8")
        (wt / ".env").write_text("SECRET=1\n", encoding="utf-8")
        (wt / ".orch").mkdir(exist_ok=True)
        (wt / ".orch" / "secret.txt").write_text("nope\n", encoding="utf-8")

        m_rt = StoreBackedRuntime(run_dir, ws, {})
        wt_rel = os.path.relpath(wt, ws).replace(os.sep, "/")
        with m_rt.store._mutex, m_rt.store._change() as c:
            cand = C.MirrorCandidate(
                worker_id="worker-1",
                model="codex.gpt5",
                branch="orch/mirror/mirror-1/worker-1",
                worktree=str(wt),
                worktree_rel=wt_rel,
                base_commit=base_sha,
                head_commit=head_sha,
                changed_files=["app.py", "new_note.md"],
                status="completed",
            )
            c.s.mirror_groups["mirror-1"] = C.MirrorGroup(
                id="mirror-1",
                base_worker="worker-1",
                worker_ids=["worker-1"],
                status="awaiting_selection",
                rounds_remaining=0,
                candidates={"worker-1": cand},
            )
        m_board = B.Board(m_rt, run_dir, home_dir=self.home_dir)
        m_srv, _ = B.serve(m_board, host="127.0.0.1", port=0)
        m_port = m_srv.server_address[1]
        self.addCleanup(m_srv.shutdown)

        # Preview via worktree_rel AND run_dir-relative `mirrors/...` -> 200 with content & base_commit diff
        for path_arg in (f"{wt_rel}/app.py", "mirrors/mirror-1/worker-1/app.py"):
            code, doc, _ = http_call(m_port, "GET", f"/api/file?path={quote(path_arg, safe='')}")
            self.assertEqual(code, 200, path_arg)
            self.assertIn("x = 42", doc["content"])
            self.assertIn("-x = 1", doc.get("diff", ""))
            self.assertIn("+x = 42", doc.get("diff", ""))

        # Untracked file in candidate worktree also previews with diff
        code_new, doc_new, _ = http_call(m_port, "GET", f"/api/file?path={quote(f'{wt_rel}/new_note.md', safe='')}")
        self.assertEqual(code_new, 200)
        self.assertIn("# Candidate Note", doc_new["content"])
        self.assertIn("+# Candidate Note", doc_new.get("diff", ""))

        # Save inside mirror worktree succeeds with expected_sha256
        cs, saved, _ = http_call(m_port, "POST", "/api/file-save", {
            "path": f"{wt_rel}/new_note.md",
            "content": "# Candidate Note Edited\n",
            "expected_sha256": doc_new["sha256"],
        })
        self.assertEqual(cs, 200)
        self.assertTrue(saved["ok"])

        # Security: .orch/runs/.../state.json and .git / .orch / .env inside worktree remain 403 forbidden
        run_state_rel = os.path.relpath(run_dir / "state.json", ws).replace(os.sep, "/")
        for forbidden in (
            run_state_rel,
            f"{wt_rel}/.env",
            f"{wt_rel}/.orch/secret.txt",
            f"{wt_rel}/.git/HEAD",
            "mirrors/mirror-1/worker-1/.env",
        ):
            enc = quote(forbidden, safe="")
            self.assertEqual(http_call(m_port, "GET", f"/api/file?path={enc}")[0], 403, forbidden)
            self.assertEqual(http_call(m_port, "GET", f"/api/file-raw?path={enc}")[0], 403, forbidden)

        # Board.command populates "error" from reply["data"]["why"] or reply["shown"] when reply["ok"] is False
        orig_submit = m_rt.submit_dashboard
        try:
            m_rt.submit_dashboard = lambda cmd: {"ok": False, "shown": "", "data": {"why": "Worker is busy"}}
            code_err, body_err, _ = http_call(m_port, "POST", "/api/command", {
                "type": "MirrorCancel", "id": "mc-err-1", "mirror_id": "mirror-1",
            })
            self.assertEqual(code_err, 200)
            self.assertFalse(body_err["ok"])
            self.assertEqual(body_err["error"], "Worker is busy")

            m_rt.submit_dashboard = lambda cmd: {"ok": False, "shown": "Cannot cancel active round", "data": {}}
            code_err2, body_err2, _ = http_call(m_port, "POST", "/api/command", {
                "type": "MirrorCancel", "id": "mc-err-2", "mirror_id": "mirror-1",
            })
            self.assertEqual(code_err2, 200)
            self.assertEqual(body_err2["error"], "Cannot cancel active round")
        finally:
            m_rt.submit_dashboard = orig_submit


if __name__ == "__main__":
    unittest.main()
