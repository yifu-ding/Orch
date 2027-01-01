"""Regression tests for live MCP reconnect across restarts, CancelTurn/AGY interrupt, compact hold cleanup, and ForceSwitch."""
from __future__ import annotations

import json
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from orch.runtime import contracts as C, recovery
from orch.runtime.adapters.agy import AgyAdapter
from orch.runtime.adapters.base import AdapterError
from orch.runtime.engine import Engine
from orch.runtime.mcp_server import (
    OrchMcpHost,
    build_client_config,
    live_endpoint_path,
    write_live_endpoint,
)
from orch.runtime.store import Store


class _FakeClock:
    def __init__(self, now: float = 1000.0):
        self.t = now

    def now(self) -> float:
        return self.t


class TestMcpLiveReconnect(unittest.TestCase):
    def test_stdio_proxy_auto_reconnects_after_controller_restart_and_token_rotation(self) -> None:
        calls: list[tuple[str, str]] = []

        def handler(ctx, name, args):
            calls.append((ctx.agent, name))
            return {"ok": True, "echo": args}

        with tempfile.TemporaryDirectory() as td:
            live_file = live_endpoint_path(td, "manager")
            host1 = OrchMcpHost(handler)
            url1 = host1.start()
            tok1 = host1.issue_token("manager", C.Role.MANAGER, "sess-1")
            write_live_endpoint(live_file, url1, tok1)

            cfg = build_client_config(backend="agy", url=url1, token=tok1, run_dir=td, agent="manager")
            self.assertIn("--live-file", cfg["args"])
            self.assertIn(live_file, cfg["args"])

            proc = subprocess.Popen(
                [cfg["command"], *cfg["args"]],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env={**cfg["env"]},
            )
            try:
                assert proc.stdin and proc.stdout

                def rpc(req_id: int, method: str, params: dict) -> dict:
                    line = json.dumps({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params}) + "\n"
                    proc.stdin.write(line.encode("utf-8"))
                    proc.stdin.flush()
                    resp_line = proc.stdout.readline()
                    return json.loads(resp_line.decode("utf-8"))

                # 1. Initial call hits host1 cleanly.
                r1 = rpc(1, "tools/list", {})
                self.assertIn("result", r1)

                # 2. Simulate controller restart: host1 dies, host2 starts on a brand-new port & token,
                #    and writes the new {url, token} to mcp-live.json.
                host1.stop()
                host2 = OrchMcpHost(handler)
                url2 = host2.start()
                try:
                    self.assertNotEqual(url1, url2)
                    tok2 = host2.issue_token("manager", C.Role.MANAGER, "sess-1")
                    write_live_endpoint(live_file, url2, tok2)

                    # Same surviving stdio proxy transparently reconnects without Connection refused!
                    r2 = rpc(2, "tools/call", {"name": "send_message", "arguments": {"to": "worker-1", "body": "hi"}})
                    self.assertIn("result", r2, r2)
                    self.assertNotIn("error", r2)
                    self.assertEqual(calls[-1], ("manager", "send_message"))

                    # 3. Simulate token rotation (401 on old token) -> stdio proxy refreshes & retries!
                    host2.revoke_agent("manager")
                    tok3 = host2.issue_token("manager", C.Role.MANAGER, "sess-1")
                    write_live_endpoint(live_file, url2, tok3)
                    r3 = rpc(3, "tools/call", {"name": "send_message", "arguments": {"to": "worker-1", "body": "again"}})
                    self.assertIn("result", r3, r3)
                    self.assertNotIn("error", r3)
                    self.assertEqual(len(calls), 2)
                finally:
                    host2.stop()
            finally:
                if proc.stdin:
                    proc.stdin.close()
                proc.wait(timeout=5)


class TestCancelTurnAndCompactHoldFixes(unittest.TestCase):
    def _make_snap(self, *, switch: C.Switch | None = None, holds: list[C.HoldReason] | None = None) -> C.Snapshot:
        ch = C.Choice("claude", "", "glm-5.4", "high", "glm-5.4-glm")
        a = C.Agent(
            id="worker-1",
            role=C.Role.WORKER,
            choice=ch,
            choices=[ch],
            caps=C.Caps(interrupts_turn=True),
            proc=C.ProcRef(pid=123, stream="s1"),
            session_key=ch.session_key,
            sessions={ch.session_key: C.SessionRef("sess-1", ch.session_key, ch, confirmed=True)},
            switch=switch,
            holds=list(holds or []),
        )
        t = C.Turn(id="t1", agent="worker-1", status=C.TurnStatus.RUNNING, cli_turn_id="s1:10")
        return C.Snapshot(file_backed=True, agents={"worker-1": a}, turns={"worker-1": t}, now=100.0)

    def test_cancel_allowed_during_pending_switch_and_nonblocking_holds(self) -> None:
        target = C.Choice("agy", "", "gemini-4-neon-high", "high", "gemini-4-neon-agy")
        # Pending switch + SWITCH/TURN/SEND_FAILED holds must NOT block cancelling the running turn.
        sw_pending = C.Switch("worker-1", target, C.SwitchReason.USER, step=C.SwitchStep.PENDING)
        snap_ok = self._make_snap(
            switch=sw_pending,
            holds=[C.HoldReason.SWITCH, C.HoldReason.TURN, C.HoldReason.SEND_FAILED],
        )
        self.assertEqual(snap_ok.cancel_unavailable("worker-1"), "")

        # Active mid-switch (OPENING) or TERMINAL/STOPPED holds still block single-turn cancel.
        sw_open = C.Switch("worker-1", target, C.SwitchReason.USER, step=C.SwitchStep.OPENING)
        self.assertEqual(
            self._make_snap(switch=sw_open).cancel_unavailable("worker-1"),
            "This session is not available for interruption.",
        )
        self.assertEqual(
            self._make_snap(holds=[C.HoldReason.TERMINAL]).cancel_unavailable("worker-1"),
            "This session is not available for interruption.",
        )

    def test_expire_compacts_releases_orphaned_turn_hold_without_lock_file(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            run_dir = Path(td) / "run"
            run_dir.mkdir()
            clock = _FakeClock(2000.0)
            ch = C.Choice("claude", "", "glm-5.4", "high", "glm-5.4-glm")
            snap = C.Snapshot(
                file_backed=True,
                run=C.RunInfo(id="r1", run_dir=str(run_dir), workspace=td),
                agents={
                    "critic-worker-1": C.Agent(
                        id="critic-worker-1",
                        role=C.Role.CRITIC,
                        choice=ch,
                        choices=[ch],
                        proc=C.ProcRef(pid=999, stream="s1"),
                        holds=[C.HoldReason.TURN],
                    ),
                },
                now=2000.0,
            )
            store = Store.create(run_dir, clock, snap)
            try:
                eng = Engine(run_dir, clock, {}, {})
                eng.store = store
                # No engine/compact/<hash> lock file exists -> orphaned TURN hold must be released immediately.
                eng._expire_compacts(2001.0)
                self.assertNotIn(C.HoldReason.TURN, store.snapshot().agents["critic-worker-1"].holds)
            finally:
                store.close()


class TestAgyInterruptTurn(unittest.TestCase):
    def test_agy_interrupt_turn_signals_process_and_blocks_on_local_job(self) -> None:
        clock = _FakeClock(1000.0)
        ad = AgyAdapter(clock)
        self.assertTrue(ad.caps.interrupts_turn)
        ad.agent = "worker-1"
        ad.stream = "out-abcd1234"
        ad.joined = True
        ad.pid = 43210
        ad.lstart = "Thu Jan 1 00:00:00 2027"

        # 1. Parsing user_input DONE sets turn_token and emits cli_turn_id on TurnStarted.
        ad.queue.append("m1")
        parsed = ad._parse({"event": "step_update", "step_update": {"step_type": "user_input", "state": "DONE", "step_index": 7}})
        self.assertEqual(len(parsed), 1)
        kind, kw = parsed[0]
        self.assertIs(kind, C.TurnStarted)
        token = kw["cli_turn_id"]
        self.assertEqual(token, "out-abcd1234:7")
        self.assertEqual(ad.turn_token, token)

        # 2. Wrong turn token returns False.
        with patch.object(ad, "_alive_now", return_value=True):
            self.assertFalse(ad.interrupt_turn("wrong-token"))

            # 3. Active local background job raises AdapterError rather than killing the job.
            ad.job_map["worker-1/task-1"] = C.Job("worker-1/task-1", "worker-1", "sleep 60", command="sleep 60", state=C.JobState.RUNNING)
            with self.assertRaises(AdapterError):
                ad.interrupt_turn(token)
            ad.job_map.clear()

            # 3b. In-process AGY schedule timer (cannot be killed by stop_job) MUST NOT block interrupt_turn.
            ad.job_map["worker-1/timer-1"] = C.Job("worker-1/timer-1", "worker-1", "Timer: 25m", command="Timer: 25m, Prompt: check", state=C.JobState.RUNNING)
            with patch("os.killpg") as mock_killpg:
                self.assertTrue(ad.interrupt_turn(token))
                mock_killpg.assert_called_once_with(43210, signal.SIGTERM)
                self.assertTrue(ad.stopping)
            ad.stopping = False
            ad.job_map.clear()

            # 4. No local background job -> sends SIGTERM, marks stopping=True, and result emits STOPPED+interrupted.
            with patch("os.killpg") as mock_killpg:
                self.assertTrue(ad.interrupt_turn(token))
                mock_killpg.assert_called_once_with(43210, signal.SIGTERM)
                self.assertTrue(ad.stopping)

        res = ad._parse({
            "event": "result",
            "result": {"conversation_id": "conv-1", "status": "ERROR", "response": "", "error": "stream input cancelled: context canceled"},
        })
        self.assertEqual(len(res), 1)
        r_kind, r_kw = res[0]
        self.assertIs(r_kind, C.TurnEnded)
        self.assertEqual(r_kw["status"], C.TurnStatus.STOPPED)
        self.assertTrue(r_kw["meta"].get("interrupted"))


class TestForceSwitchStalledOpeningConfirming(unittest.TestCase):
    def test_force_switch_unsticks_stalled_opening_and_is_idempotent_on_forced_testing(self) -> None:
        primary = C.Choice("codex", "", "gpt-6.2-sol", "high", "gpt-6.2-sol-cch")
        target = C.Choice("agy", "", "gemini-4-neon-high", "high", "gemini-4-neon-agy")
        sw_open = C.Switch("worker-1", target, C.SwitchReason.USER, step=C.SwitchStep.OPENING, created=100.0, step_at=100.0)
        a = C.Agent(
            id="worker-1",
            role=C.Role.WORKER,
            choice=primary,
            choices=[primary, target],
            switch=sw_open,
            holds=[C.HoldReason.SWITCH],
        )
        snap = C.Snapshot(file_backed=True, agents={"worker-1": a}, now=120.0)

        # Unconfirmed ForceSwitch asks confirmation instead of refusing with Refusal.SWITCHING.
        acts1 = recovery.module().decide(snap, C.ForceSwitch("worker-1", 120.0, "f1", confirmed=False))
        rep1 = next(x for x in acts1 if isinstance(x, C.CommandReply))
        self.assertFalse(rep1.ok)
        self.assertEqual(rep1.text.key, C.TextKey.ASK_FORCE_SWITCH)

        # Confirmed ForceSwitch re-triggers OPENING cleanly.
        acts2 = recovery.module().decide(snap, C.ForceSwitch("worker-1", 121.0, "f2", confirmed=True))
        rep2 = next(x for x in acts2 if isinstance(x, C.CommandReply))
        self.assertTrue(rep2.ok)
        self.assertTrue(any(isinstance(x, C.AdvanceSwitch) and x.switch.step == C.SwitchStep.OPENING for x in acts2))

        # Repeated ForceSwitch while already forced TESTING succeeds idempotently.
        a.switch = C.Switch("worker-1", target, C.SwitchReason.USER, step=C.SwitchStep.TESTING, forced=True, created=100.0, step_at=100.0)
        acts3 = recovery.module().decide(snap, C.ForceSwitch("worker-1", 122.0, "f3", confirmed=True))
        rep3 = next(x for x in acts3 if isinstance(x, C.CommandReply))
        self.assertTrue(rep3.ok)


class TestSteerNotBlockedByRefreshMcp(unittest.TestCase):
    def test_can_insert_steer_runs_even_when_agent_pending_refresh_mcp(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            run_dir = Path(td) / "run"
            run_dir.mkdir()
            clock = _FakeClock(3000.0)
            ch = C.Choice("agy", "", "gemini-4-neon-high", "high", "gemini-4-neon-agy")
            msg = C.Message(
                id="xmsteer000001",
                sender=C.USER,
                recipient="manager",
                body="Delegate to workers instead of doing everything yourself",
                trigger=C.Trigger.USER_CHAT,
                delivery_target="steer",
                when_idle=False,
            )
            snap = C.Snapshot(
                file_backed=True,
                run=C.RunInfo(id="r1", run_dir=str(run_dir), workspace=td),
                agents={
                    "manager": C.Agent(
                        id="manager",
                        role=C.Role.MANAGER,
                        status=C.AgentStatus.WRITING,
                        choice=ch,
                        choices=[ch],
                        caps=C.Caps(sends_while_writing=False, inserts_while_writing=True),
                        proc=C.ProcRef(pid=123, stream="out-abc"),
                        session_key=ch.session_key,
                        sessions={ch.session_key: C.SessionRef("conv-1", ch.session_key, ch, confirmed=True)},
                    ),
                },
                turns={"manager": C.Turn(id="r001-t01-manager", agent="manager", status=C.TurnStatus.RUNNING)},
                messages={msg.id: msg},
                now=3000.0,
            )
            store = Store.create(run_dir, clock, snap)
            try:
                eng = Engine(run_dir, clock, {}, {})
                eng.store = store
                eng._refresh_mcp.add("manager")
                self.assertTrue(store.snapshot().can_insert(store.message(msg.id)))
                eng._transmit(msg.id)
                updated = store.message(msg.id)
                self.assertEqual(updated.insert_turn, "r001-t01-manager")
                self.assertIn("manager", eng._refresh_mcp)  # still deferred until idle
            finally:
                store.close()


if __name__ == "__main__":
    unittest.main()
