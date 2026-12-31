from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock

from orch.runtime import contracts as C, models, recovery
from orch.runtime.engine import Engine
from orch.runtime.store import Store


class FakeClock:
    def __init__(self, now: float = 1000.0):
        self._now = now

    def now(self) -> float:
        return self._now

    def advance(self, dt: float) -> float:
        self._now += dt
        return self._now


def _file_backed_store(tmp: Path, clock: FakeClock) -> Store:
    run_dir = tmp / "run"
    run_dir.mkdir(parents=True, exist_ok=True)
    ws = tmp / "ws"
    ws.mkdir(parents=True, exist_ok=True)
    primary = C.Choice("codex", "", "gpt-6.3-astra", "high", "gpt-6.3-astra-cch")
    snap = C.Snapshot(
        run=C.RunInfo(run_dir=str(run_dir), workspace=str(ws), goal="Ship it"),
        file_backed=True,
        now=clock.now(),
        agents={
            "manager": C.Agent(
                id="manager",
                role=C.Role.MANAGER,
                choice=primary,
                choices=[primary],
                session_key=primary.session_key,
                sessions={
                    primary.session_key: C.SessionRef("codex-sess-1", primary, confirmed=True),
                },
            )
        },
    )
    return Store.create(run_dir, clock, snap)


class TestBillingSwitchAndResume(unittest.TestCase):
    def test_can_send_allows_user_switch_first_message_while_paused_by_billing_gate(self):
        with tempfile.TemporaryDirectory() as td:
            clock = FakeClock(1000.0)
            store = _file_backed_store(Path(td), clock)
            target = C.Choice("agy", "", "gemini-4-neon-high", "high", "gemini-4-neon-agy")
            sw = C.Switch(
                "manager",
                target,
                C.SwitchReason.USER,
                step=C.SwitchStep.CONFIRMING,
                created=1000.0,
                step_at=1000.0,
                first_message="m-confirm",
            )
            store.act(
                "setup",
                [
                    C.OpenGate(C.Gate("op-billing-manager", C.GateKind.OPERATIONAL, agent="manager", cause=C.GateCause.BILLING)),
                    C.HoldAgent("manager", C.HoldReason.SWITCH),
                    C.StartSwitch(sw),
                    C.Send(
                        C.Message("m-confirm", C.ORCH, "manager", text=C.TextRef(C.TextKey.SESSION_RETURN)),
                        bypass=(C.HoldReason.SWITCH,),
                    ),
                    C.Send(C.Message("m-normal", C.USER, "manager", body="regular chat")),
                ],
            )
            self.assertTrue(store.snapshot().paused)
            self.assertTrue(store.can_send(store.message("m-confirm")))
            self.assertFalse(store.can_send(store.message("m-normal")))

            # Automatic backup switches remain paused while the run is paused.
            backup_sw = C.Switch(
                "manager",
                target,
                C.SwitchReason.BACKUP,
                step=C.SwitchStep.CONFIRMING,
                created=1001.0,
                step_at=1001.0,
                first_message="m-backup-confirm",
            )
            store.act(
                "backup-setup",
                [
                    C.AdvanceSwitch(backup_sw),
                    C.Send(
                        C.Message("m-backup-confirm", C.ORCH, "manager", text=C.TextRef(C.TextKey.SESSION_RETURN)),
                        bypass=(C.HoldReason.SWITCH,),
                    ),
                ],
            )
            self.assertFalse(store.can_send(store.message("m-backup-confirm")))

    def test_billing_hit_then_user_switch_completes_and_allows_resume(self):
        with tempfile.TemporaryDirectory() as td:
            clock = FakeClock(2000.0)
            store = _file_backed_store(Path(td), clock)
            alt = C.Choice("agy", "", "gemini-4-neon-high", "high", "gemini-4-neon-agy")
            settings = {
                "models": {
                    "gpt-6.3-astra-cch": {"backend": "codex", "backend_options": {"model": "gpt-6.3-astra", "effort": "high"}},
                    "gemini-4-neon-agy": {"backend": "agy", "backend_options": {"model": "gemini-4-neon-high", "effort": "high"}},
                }
            }
            # 1. Manager hits usage limit (billing) and also has a user pause gate.
            fail_ev = C.AgentFailed("manager", clock.now(), "fail-1", C.ErrorClass.BILLING, "You’ve hit your usage limit.")
            store.begin(fail_ev)
            acts = recovery.module().decide(store.snapshot(), fail_ev)
            store.apply(fail_ev, acts + [C.OpenGate(C.Gate("pause-1", C.GateKind.PAUSE, "Paused by user"))])
            snap = store.snapshot()
            self.assertTrue(snap.paused)
            self.assertIn("op-billing-manager", snap.gates)
            self.assertTrue(snap.gates["op-billing-manager"].is_open)

            # 2. User switches manager to gemini-4-neon-agy.
            choose_ev = C.ChooseModel("manager", clock.advance(1), "cmd-switch", model_id="gemini-4-neon-agy")
            store.begin(choose_ev)
            acts = models.module(settings).decide(store.snapshot(), choose_ev)
            store.apply(choose_ev, acts)

            # 3. Tick advances PENDING -> TESTING even while paused.
            tick_ev = C.Tick(at=clock.advance(1))
            store.begin(tick_ev)
            acts = recovery.module().decide(store.snapshot(), tick_ev)
            store.apply(tick_ev, acts)
            self.assertEqual(store.snapshot().agents["manager"].switch.step, C.SwitchStep.TESTING)

            # 4. Smoke test passes -> OPENING.
            sw = store.snapshot().agents["manager"].switch
            smoke_ev = C.SmokeResult("manager", clock.advance(1), "smoke-1", choice=alt, ok=True, switch_probe=sw.probe_key)
            store.begin(smoke_ev)
            acts = models.module(settings).decide(store.snapshot(), smoke_ev) + recovery.module().decide(store.snapshot(), smoke_ev)
            store.apply(smoke_ev, acts)
            self.assertEqual(store.snapshot().agents["manager"].switch.step, C.SwitchStep.OPENING)

            # 5. New session opens -> CONFIRMING with first_message sendable despite paused=True!
            sess_ev = C.SessionChanged("manager", clock.advance(1), "sess-1", session_id="agy-sess-1", change=C.SessionChange.NEW)
            store.begin(sess_ev)
            acts = recovery.module().decide(store.snapshot(), sess_ev)
            store.apply(sess_ev, acts)
            sw = store.snapshot().agents["manager"].switch
            self.assertEqual(sw.step, C.SwitchStep.CONFIRMING)
            self.assertTrue(sw.first_message)
            self.assertTrue(store.can_send(store.message(sw.first_message)))

            # 6. First message is sent and answered -> DONE closes op-billing-manager!
            store.begin_send(sw.first_message, "takeover", {})
            ts_ev = C.TurnStarted("manager", clock.advance(1), "ts-1", message_ids=(sw.first_message,))
            store.begin(ts_ev)
            store.apply(ts_ev, [])
            te_ev = C.TurnEnded("manager", clock.advance(1), "te-1", status=C.TurnStatus.OK, text="Ready.", session_id="agy-sess-1")
            store.begin(te_ev)
            acts = recovery.module().decide(store.snapshot(), te_ev)
            store.apply(te_ev, acts)

            snap = store.snapshot()
            self.assertIsNone(snap.agents["manager"].switch)
            self.assertEqual(snap.agents["manager"].choice.model_id, "gemini-4-neon-agy")
            self.assertEqual(snap.agents["manager"].failed_why, "")
            self.assertFalse(snap.gates["op-billing-manager"].is_open)

            # 7. Because manual pause gate is still open, clicking ResumeRun now succeeds!
            eng = Engine.__new__(Engine)
            eng.store = store
            eng.settings = settings
            eng.run_dir = Path(td) / "run"
            eng._refresh_mcp = set()
            resume_acts = eng._native_command(C.ResumeRun(id="resume-1"), snap)
            reply = next(a for a in resume_acts if isinstance(a, C.CommandReply))
            self.assertTrue(reply.ok)

    def test_force_switch_unblocks_retrying_or_queued_confirming_switch(self):
        with tempfile.TemporaryDirectory() as td:
            clock = FakeClock(3000.0)
            store = _file_backed_store(Path(td), clock)
            alt1 = C.Choice("agy", "", "gemini-4-neon-high", "high", "gemini-4-neon-agy")
            alt2 = C.Choice("claude", "", "claude-opus-4-6", "high", "claude-opus")
            sw = C.Switch(
                "manager",
                alt1,
                C.SwitchReason.USER,
                step=C.SwitchStep.CONFIRMING,
                created=3000.0,
                step_at=3000.0,
                first_message="m-1",
            )
            store.act(
                "setup",
                [
                    C.HoldAgent("manager", C.HoldReason.SWITCH),
                    C.StartSwitch(sw),
                    C.Send(C.Message("m-1", C.ORCH, "manager", text=C.TextRef(C.TextKey.SESSION_RETURN)), bypass=(C.HoldReason.SWITCH,)),
                    C.Retry("manager", C.RetryState(attempt=2, until=3500.0, error=C.ErrorClass.TRANSIENT, why="no_answer")),
                ],
            )
            # ForceSwitch while retrying in CONFIRMING retries immediately instead of Refusal.SWITCHING.
            f1 = C.ForceSwitch("manager", clock.advance(1), "f1", confirmed=True)
            acts = recovery.module().decide(store.snapshot(), f1)
            reply = next(a for a in acts if isinstance(a, C.CommandReply))
            self.assertTrue(reply.ok)
            self.assertTrue(any(isinstance(a, C.AdvanceSwitch) for a in acts))

            # Queue a second model and click ForceSwitch -> aborts stuck switch and moves to TESTING for alt2.
            store.act("queue-alt2", [C.QueueModel("manager", alt2)])
            f2 = C.ForceSwitch("manager", clock.advance(1), "f2", confirmed=True)
            acts = recovery.module().decide(store.snapshot(), f2)
            reply = next(a for a in acts if isinstance(a, C.CommandReply))
            self.assertTrue(reply.ok)
            adv = next(a for a in acts if isinstance(a, C.AdvanceSwitch))
            self.assertEqual(adv.switch.step, C.SwitchStep.TESTING)
            self.assertTrue(adv.switch.target.same(alt2))
            self.assertTrue(any(isinstance(a, C.Drop) and a.message_id == "m-1" for a in acts))

    def test_paused_tick_promotes_queued_model(self):
        with tempfile.TemporaryDirectory() as td:
            clock = FakeClock(4000.0)
            store = _file_backed_store(Path(td), clock)
            alt = C.Choice("agy", "", "gemini-4-neon-high", "high", "gemini-4-neon-agy")
            store.act(
                "setup",
                [
                    C.OpenGate(C.Gate("op-billing-manager", C.GateKind.OPERATIONAL, agent="manager", cause=C.GateCause.BILLING)),
                    C.QueueModel("manager", alt),
                ],
            )
            acts = recovery.module().decide(store.snapshot(), C.Tick(at=clock.advance(1)))
            start = next((a for a in acts if isinstance(a, C.StartSwitch)), None)
            self.assertIsNotNone(start)
            self.assertTrue(start.switch.target.same(alt))
            self.assertEqual(start.switch.reason, C.SwitchReason.USER)

    def test_resume_run_clears_stale_agent_operational_gate(self):
        with tempfile.TemporaryDirectory() as td:
            clock = FakeClock(5000.0)
            store = _file_backed_store(Path(td), clock)
            store.act(
                "setup",
                [
                    C.OpenGate(C.Gate("op-billing-manager", C.GateKind.OPERATIONAL, agent="manager", cause=C.GateCause.BILLING)),
                ],
            )
            # Agent has no failed_why (already recovered/switched), so the operational gate is stale.
            eng = Engine.__new__(Engine)
            eng.store = store
            eng.settings = {}
            eng.run_dir = Path(td) / "run"
            eng._refresh_mcp = set()
            acts = eng._native_command(C.ResumeRun(id="res-stale"), store.snapshot())
            self.assertTrue(any(isinstance(a, C.CloseGate) and a.gate_id == "op-billing-manager" for a in acts))
            self.assertTrue(next(a for a in acts if isinstance(a, C.CommandReply)).ok)


if __name__ == "__main__":
    unittest.main()
