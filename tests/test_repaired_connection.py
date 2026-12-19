"""Connection results must retain the identity of the saved recovery request."""
import tempfile
import threading
import unittest
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

from rt_helpers import C, CLAUDE, T0, agent, snapshot
from orch.runtime import recovery
from orch.runtime.adapters.mock import FakeClock, MockAdapter, MockCLI
from orch.runtime.engine import Engine


class TestRepairedConnection(unittest.TestCase):
    def test_resolved_route_does_not_leave_recovery_testing_forever(self):
        for passed in (True, False):
            with self.subTest(passed=passed), tempfile.TemporaryDirectory() as folder:
                clock = FakeClock(T0)
                cli = MockCLI(clock, "worker-1")
                worker = agent("worker-1", proc=None, choice=CLAUDE, choices=[CLAUDE])
                worker.session_key = CLAUDE.session_key
                worker.sessions = {worker.session_key: C.SessionRef("saved", worker.session_key, CLAUDE)}
                worker.failed_why = "old connection error"
                worker.holds = [C.HoldReason.SEND_FAILED]
                worker.retry = C.RetryState(error=C.ErrorClass.TRANSIENT)
                initial = snapshot(workers=0, agents={worker.id: worker})
                entered, release = threading.Event(), threading.Event()
                threads = []

                def smoke(adapter, spec, probe_clock, wait):
                    threads.append(threading.current_thread())
                    entered.set()
                    release.wait(2)
                    return C.SmokeResult(spec.agent, probe_clock.now(), choice=spec.choice, ok=passed,
                                         why="" if passed else "still offline",
                                         error=None if passed else C.ErrorClass.TRANSIENT)

                def resolved(engine, name, choice):
                    return replace(choice, env={"ANTHROPIC_BASE_URL": "https://resolved.example.test/v1"})

                with patch.object(Engine, "_resolved_choice", resolved), patch(
                        "orch.runtime.engine.models.smoke_test", smoke):
                    engine = Engine(Path(folder), clock, {"claude": lambda: MockAdapter(clock, cli)},
                                    {"list_models": False}, [recovery.module()])
                    try:
                        engine.start(initial)
                        reply = engine.submit(C.RetryAgent(worker.id, clock.now(), "repair", repaired=True))
                        self.assertTrue(reply["ok"])
                        self.assertTrue(entered.wait(1))
                        self.assertEqual(engine.store.snapshot().agents[worker.id].retry.repair_stage, "probe")
                        release.set()
                        threads[0].join(2)
                        self.assertFalse(threads[0].is_alive())
                        engine.step()
                        clock.advance(6)
                        engine.step()
                        state = engine.store.snapshot()
                        current = state.agents[worker.id]
                        self.assertIsNone(current.retry)
                        self.assertEqual(current.choice, CLAUDE)
                        if passed:
                            self.assertEqual(current.failed_why, "")
                            self.assertEqual(C.public_state(state)["agents"][worker.id]["status"], "idle")
                            self.assertNotIn(C.HoldReason.SEND_FAILED, current.holds)
                        else:
                            self.assertIn("still offline", current.failed_why)
                            self.assertEqual(C.public_state(state)["agents"][worker.id]["status"], "failed")
                        self.assertEqual(current.session.session_id, "saved")
                        self.assertFalse(cli.sent)
                    finally:
                        release.set()
                        engine.close()
