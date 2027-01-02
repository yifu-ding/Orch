from __future__ import annotations

import signal
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from orch.runtime import contracts as C
from orch.runtime import recovery
from orch.runtime.adapters.agy import AgyAdapter
from orch.runtime.adapters.base import AdapterError
from orch.runtime.engine import Engine
from orch.runtime.store import Store


class _FakeClock(C.Clock):
    def __init__(self, t: float = 1000.0):
        self._t = t

    def now(self) -> float:
        return self._t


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
        sw_pending = C.Switch("worker-1", target, C.SwitchReason.USER, step=C.SwitchStep.PENDING)
        snap_ok = self._make_snap(
            switch=sw_pending,
            holds=[C.HoldReason.SWITCH, C.HoldReason.TURN, C.HoldReason.SEND_FAILED],
        )
        self.assertEqual(snap_ok.cancel_unavailable("worker-1"), "")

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
                eng._expire_compacts(2001.0)
                self.assertNotIn(C.HoldReason.TURN, store.snapshot().agents["critic-worker-1"].holds)
            finally:
                store.close()


class TestAgyInterruptTurn(unittest.TestCase):
    def test_agy_interrupt_turn_signals_process_and_allows_in_process_schedule_jobs(self) -> None:
        clock = _FakeClock(1000.0)
        ad = AgyAdapter(clock)
        self.assertTrue(ad.caps.interrupts_turn)
        ad.agent = "worker-1"
        ad.stream = "out-abcd1234"
        ad.joined = True
        ad.pid = 43210
        ad.lstart = "Thu Jan 1 00:00:00 2027"

        ad.queue.append("m1")
        parsed = ad._parse(
            {"event": "step_update", "step_update": {"step_type": "user_input", "state": "DONE", "step_index": 7}}
        )
        self.assertEqual(len(parsed), 1)
        kind, kw = parsed[0]
        self.assertIs(kind, C.TurnStarted)
        token = kw["cli_turn_id"]
        self.assertEqual(token, "out-abcd1234:7")
        self.assertEqual(ad.turn_token, token)

        with patch.object(ad, "_alive_now", return_value=True):
            self.assertFalse(ad.interrupt_turn("wrong-token"))

            # Real running background shell job blocks interruption.
            ad.job_map["j1"] = C.Job(
                id="j1", agent="worker-1", label="pytest", command="pytest -q",
                state=C.JobState.RUNNING, started=1000.0,
            )
            with self.assertRaises(AdapterError):
                ad.interrupt_turn(token)

            # In-process Cron/Timer/Schedule task does NOT block interruption.
            ad.job_map.clear()
            ad.job_map["j-cron"] = C.Job(
                id="j-cron", agent="worker-1", label="Cron: check", command="Cron: check",
                state=C.JobState.RUNNING, started=1000.0,
            )
            with patch("os.killpg") as mock_killpg:
                self.assertTrue(ad.interrupt_turn(token))
                mock_killpg.assert_called_once_with(43210, signal.SIGTERM)
                self.assertTrue(ad.stopping)

        res = ad._parse({
            "event": "result",
            "result": {
                "conversation_id": "conv-1",
                "status": "ERROR",
                "response": "",
                "error": "stream input cancelled: context canceled",
            },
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
        sw_open = C.Switch(
            "worker-1", target, C.SwitchReason.USER, step=C.SwitchStep.OPENING, created=100.0, step_at=100.0
        )
        a = C.Agent(
            id="worker-1",
            role=C.Role.WORKER,
            choice=primary,
            choices=[primary, target],
            switch=sw_open,
            holds=[C.HoldReason.SWITCH],
        )
        snap = C.Snapshot(file_backed=True, agents={"worker-1": a}, now=120.0)

        acts1 = recovery.module().decide(snap, C.ForceSwitch("worker-1", 120.0, "f1", confirmed=False))
        rep1 = next(x for x in acts1 if isinstance(x, C.CommandReply))
        self.assertFalse(rep1.ok)
        self.assertEqual(rep1.text.key, C.TextKey.ASK_FORCE_SWITCH)

        acts2 = recovery.module().decide(snap, C.ForceSwitch("worker-1", 121.0, "f2", confirmed=True))
        rep2 = next(x for x in acts2 if isinstance(x, C.CommandReply))
        self.assertTrue(rep2.ok)
        self.assertTrue(any(isinstance(x, C.AdvanceSwitch) and x.switch.step == C.SwitchStep.OPENING for x in acts2))

        a.switch = C.Switch(
            "worker-1", target, C.SwitchReason.USER, step=C.SwitchStep.TESTING, forced=True, created=100.0, step_at=100.0
        )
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
                self.assertIn("manager", eng._refresh_mcp)
            finally:
                store.close()
