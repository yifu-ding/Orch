"""Regression tests for automatic backup smoke-test/failover on RetryLimit/429 and 5-hour quota errors."""
from __future__ import annotations

import tempfile
import time
import unittest
from pathlib import Path

from orch.runtime import contracts as C, recovery, routing
from orch.runtime.adapters.base import classify_error
from orch.runtime.adapters.mock import FakeClock, MockAdapter, MockCLI, Reply
from orch.runtime.engine import Engine
from orch.runtime.mcp_server import OrchMcpHost
from orch.runtime.summarizer import FlashSummarizerService


def _snap_with_worker(choices, *, settings: C.Settings | None = None, file_backed: bool = True,
                      turn_status: C.TurnStatus = C.TurnStatus.ERROR, turn_detail: str = "",
                      turn_error: C.ErrorClass = C.ErrorClass.TRANSIENT) -> C.Snapshot:
    primary = choices[0]
    mgr_choice = C.Choice("agy", "", "gemini-4-neon-high", "high", "gemini-4-neon-agy")
    worker = C.Agent(
        id="worker-1",
        role=C.Role.WORKER,
        display="worker-1",
        choice=primary,
        choices=list(choices),
        session_key=primary.session_key,
        sessions={primary.session_key: C.SessionRef("sess-w1", primary.session_key, primary, confirmed=True)},
    )
    manager = C.Agent(
        id="manager",
        role=C.Role.MANAGER,
        display="Manager",
        choice=mgr_choice,
        choices=[mgr_choice],
        session_key=mgr_choice.session_key,
    )
    advisor = C.Agent(
        id="advisor-1",
        role=C.Role.ADVISOR,
        display="advisor-1",
        choice=primary,
        choices=list(choices),
        session_key=primary.session_key,
        sessions={primary.session_key: C.SessionRef("sess-a1", primary.session_key, primary, confirmed=True)},
    )
    turn = C.Turn(
        id="r001-t01-worker-1",
        agent="worker-1",
        started=90.0,
        ended=100.0,
        status=turn_status,
        error=turn_error if turn_status == C.TurnStatus.ERROR else None,
        detail=turn_detail,
        text="" if turn_status == C.TurnStatus.ERROR else turn_detail,
        triggers=[C.Trigger.MANAGER],
    )
    adv_turn = C.Turn(
        id="r001-t01-advisor-1",
        agent="advisor-1",
        started=90.0,
        ended=100.0,
        status=turn_status,
        error=turn_error if turn_status == C.TurnStatus.ERROR else None,
        detail=turn_detail,
        text="" if turn_status == C.TurnStatus.ERROR else turn_detail,
        triggers=[C.Trigger.USER_CHAT],
    )
    return C.Snapshot(
        run=C.RunInfo(id="r1", run_dir="/tmp/run", workspace="/tmp/ws", goal="test"),
        file_backed=file_backed,
        settings=settings or C.Settings(retries=5, retry_waits=[60.0, 120.0, 240.0], resume_on_usage_reset=True),
        agents={"manager": manager, "worker-1": worker, "advisor-1": advisor},
        turns={"worker-1": turn, "advisor-1": adv_turn},
        now=100.0,
    )


class TestRateLimitAndQuotaFailover(unittest.TestCase):
    def test_classify_error_recognizes_retry_limit_429_and_5hour_quota_errors(self) -> None:
        samples = [
            "exceeded retry limit, last status: 429 Too Many Requests, request id: 892131c7",
            "RetryLimit: request failed after retries",
            "5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 1h47m21s.",
            "RESOURCE_EXHAUSTED (code 429): quota reached",
            "You've hit your 5-hour limit · resets 12am",
            "5 小时额度满了，请稍后再试",
            "5小时额度已满",
            "当前模型额度已用完",
        ]
        for msg in samples:
            self.assertEqual(classify_error(msg), C.ErrorClass.TRANSIENT, msg)

    def test_429_retry_limit_immediately_tests_backup_and_never_notifies_manager(self) -> None:
        primary = C.Choice("codex", "", "gpt-6.2-sol", "high", "gpt-6.2-sol-cch")
        backup = C.Choice("agy", "", "gemini-4-neon-high", "high", "gemini-4-neon-agy")
        detail = "exceeded retry limit, last status: 429 Too Many Requests, request id: b44dd6b9"
        snap = _snap_with_worker([primary, backup], turn_detail=detail)
        ev = C.TurnEnded("worker-1", 100.0, "e1", status=C.TurnStatus.ERROR, error=C.ErrorClass.TRANSIENT, detail=detail)

        rec_acts = recovery.module().decide(snap, ev)
        route_acts = routing.module().decide(snap, ev, tuple(rec_acts))

        sw = next((a.switch for a in rec_acts if isinstance(a, C.StartSwitch)), None)
        self.assertIsNotNone(sw)
        self.assertEqual(sw.reason, C.SwitchReason.BACKUP)
        self.assertEqual(sw.step, C.SwitchStep.TESTING)
        self.assertTrue(sw.target.same(backup))
        # Must NOT schedule a timed retry on the rate-limited primary.
        self.assertFalse(any(isinstance(a, C.Retry) and a.state and a.state.until > 0 for a in rec_acts))
        # Must NOT forward the 429 / RetryLimit error to manager or user.
        self.assertEqual(route_acts, [])
        self.assertFalse(any(isinstance(a, (C.Send, C.ToUser)) for a in rec_acts))

    def test_5hour_third_party_limit_chains_backup_smoke_tests_on_same_backend(self) -> None:
        primary = C.Choice("agy", "", "claude-sonnet-5-5-high", "high", "claude-sonnet-5-5-agy")
        backup_3p = C.Choice("agy", "", "claude-opus-5-5-high", "high", "claude-opus-5-5-agy")
        backup_gemini = C.Choice("agy", "", "gemini-4-neon-high", "high", "gemini-4-neon-agy")
        detail = "5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 1h47m21s."
        snap = _snap_with_worker([primary, backup_3p, backup_gemini], turn_detail=detail)
        ev = C.TurnEnded("worker-1", 100.0, "e1", status=C.TurnStatus.ERROR, error=C.ErrorClass.TRANSIENT, detail=detail)

        # Step 1: immediately starts TESTING backup #1 (claude-opus-5-5-agy), no manager notification.
        rec_acts = recovery.module().decide(snap, ev)
        route_acts = routing.module().decide(snap, ev, tuple(rec_acts))
        self.assertEqual(route_acts, [])
        start = next((a for a in rec_acts if isinstance(a, C.StartSwitch)), None)
        self.assertIsNotNone(start)
        self.assertEqual(start.switch.step, C.SwitchStep.TESTING)
        self.assertTrue(start.switch.target.same(backup_3p))

        # Step 2: backup #1 fails smoke test with the same 5-hour third-party error -> advances to backup #2 (gemini-4-neon-agy).
        snap.agents["worker-1"].switch = start.switch
        retry_act = next((a for a in rec_acts if isinstance(a, C.Retry)), None)
        snap.agents["worker-1"].retry = retry_act.state if retry_act else None
        smoke_fail = C.SmokeResult(
            "worker-1",
            105.0,
            "s1",
            choice=backup_3p,
            ok=False,
            why=detail,
            error=C.ErrorClass.TRANSIENT,
            switch_probe=start.switch.probe_key,
        )
        rec_acts2 = recovery.module().decide(snap, smoke_fail)
        adv = next((a for a in rec_acts2 if isinstance(a, C.AdvanceSwitch)), None)
        self.assertIsNotNone(adv)
        self.assertEqual(adv.switch.step, C.SwitchStep.TESTING)
        self.assertTrue(adv.switch.target.same(backup_gemini))

    def test_chinese_5hour_quota_error_triggers_backup_and_hides_error_from_user_and_manager(self) -> None:
        primary = C.Choice("claude", "", "glm-5.4", "high", "glm-5.4-glm")
        backup = C.Choice("agy", "", "gemini-4-neon-high", "high", "gemini-4-neon-agy")
        detail = "5 小时额度满了，请等待重置"
        snap = _snap_with_worker([primary, backup], turn_detail=detail)

        # Worker error -> backup switch, zero manager messages.
        ev_w = C.TurnEnded("worker-1", 100.0, "ew", status=C.TurnStatus.ERROR, error=C.ErrorClass.TRANSIENT, detail=detail)
        rec_w = recovery.module().decide(snap, ev_w)
        route_w = routing.module().decide(snap, ev_w, tuple(rec_w))
        self.assertTrue(any(isinstance(a, C.StartSwitch) and a.switch.target.same(backup) for a in rec_w))
        self.assertEqual(route_w, [])

        # Advisor error -> backup switch, zero fake user chat replies.
        ev_a = C.TurnEnded("advisor-1", 100.0, "ea", status=C.TurnStatus.ERROR, error=C.ErrorClass.TRANSIENT, detail=detail)
        rec_a = recovery.module().decide(snap, ev_a)
        route_a = routing.module().decide(snap, ev_a, tuple(rec_a))
        self.assertTrue(any(isinstance(a, C.StartSwitch) and a.switch.target.same(backup) for a in rec_a))
        self.assertEqual(route_a, [])

    def test_backup_hitting_rate_limit_during_confirming_advances_to_next_backup(self) -> None:
        primary = C.Choice("codex", "", "gpt-6.2-sol", "high", "gpt-6.2-sol-cch")
        backup1 = C.Choice("claude", "", "deepseek-v4.1", "high", "deepseek-v4.1")
        backup2 = C.Choice("agy", "", "gemini-4-neon-high", "high", "gemini-4-neon-agy")
        snap = _snap_with_worker([primary, backup1, backup2], turn_detail="RetryLimit")
        sw = C.Switch(
            "worker-1",
            backup1,
            C.SwitchReason.BACKUP,
            step=C.SwitchStep.CONFIRMING,
            created=95.0,
            step_at=96.0,
            first_message="m-confirm",
        )
        snap.agents["worker-1"].switch = sw
        snap.agents["worker-1"].retry = C.RetryState(attempt=0, until=0.0, tried=[primary.label])
        snap.turns["worker-1"].started_by = ["m-confirm"]

        ev = C.TurnEnded("worker-1", 100.0, "ec", status=C.TurnStatus.ERROR, error=C.ErrorClass.TRANSIENT, detail="RetryLimit")
        rec_acts = recovery.module().decide(snap, ev)
        adv = next((a for a in rec_acts if isinstance(a, C.AdvanceSwitch)), None)
        self.assertIsNotNone(adv)
        self.assertEqual(adv.switch.step, C.SwitchStep.TESTING)
        self.assertTrue(adv.switch.target.same(backup2))

    def test_no_backup_preserves_usage_reset_retry_behavior(self) -> None:
        primary = C.Choice("codex", "", "gpt-6.2-sol", "high", "gpt-6.2-sol-cch")
        detail = "exceeded retry limit, last status: 429 Too Many Requests"
        snap = _snap_with_worker([primary], turn_detail=detail)
        ev = C.TurnEnded("worker-1", 100.0, "e1", status=C.TurnStatus.ERROR, error=C.ErrorClass.TRANSIENT, detail=detail)

        rec_acts = recovery.module().decide(snap, ev)
        route_acts = routing.module().decide(snap, ev, tuple(rec_acts))
        self.assertTrue(any(isinstance(a, C.Retry) and a.state and a.state.until > 100.0 for a in rec_acts))
        self.assertFalse(any(isinstance(a, C.StartSwitch) for a in rec_acts))
        self.assertEqual(route_acts, [])

    def test_e2e_engine_429_and_5hour_limit_auto_smoke_tests_and_switches_without_notifying_manager(self) -> None:
        class _InMemoryHost(OrchMcpHost):
            def start(self):
                self._url = "memory://test/mcp"
                return self.url

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            run_dir = root / ".orch/runs/sample/test"
            clock = FakeClock()
            primary = C.Choice("codex", "", "gpt-6.2-sol", "high", "gpt-6.2-sol-cch")
            backup_3p = C.Choice("agy", "", "claude-opus-5-5-high", "high", "claude-opus-5-5-agy")
            backup_ok = C.Choice("agy", "", "gemini-4-neon-high", "high", "gemini-4-neon-agy")
            mgr_choice = C.Choice("claude", "", "claude-sonnet-5-5", "high", "mgr-model")
            snap = C.Snapshot(
                file_backed=True,
                run=C.RunInfo("test", "sample", workspace=str(root), run_dir=str(run_dir)),
                golden=C.GoldenBoard(str(root / ".orch/golden.md")),
                settings=C.Settings(retries=5, retry_waits=[60.0, 120.0, 240.0], silence_after=10000, batch_window_s=0.0),
                agents={
                    "manager": C.Agent("manager", C.Role.MANAGER, choice=mgr_choice, choices=[mgr_choice], session_key=mgr_choice.session_key),
                    "worker-1": C.Agent(
                        "worker-1",
                        C.Role.WORKER,
                        choice=primary,
                        choices=[primary, backup_3p, backup_ok],
                        session_key=primary.session_key,
                    ),
                },
            )
            mgr_cli = MockCLI(clock, "manager")
            mgr_cli.script(Reply("Acknowledged.", after=0.0))
            codex_cli = MockCLI(clock, "worker-1")
            codex_cli.script(
                Reply(
                    error=C.ErrorClass.TRANSIENT,
                    detail="exceeded retry limit, last status: 429 Too Many Requests, request id: r-123",
                    after=0.0,
                )
            )
            agy_work_cli = MockCLI(clock, "worker-1")
            agy_work_cli.pid = 10
            agy_work_cli.script(
                Reply("Task completed cleanly on backup model gemini-4-neon-agy.", after=0.0, model="gemini-4-neon-high"),
                Reply("Task completed cleanly on backup model gemini-4-neon-agy.", after=0.0, model="gemini-4-neon-high"),
            )

            smoke_models_seen: list[str] = []

            class _RoutingAgyAdapter(MockAdapter):
                def start(self, spec, session):
                    if session is None and spec.choice.model == "claude-opus-5-5-high":
                        smoke_models_seen.append(spec.choice.model)
                        self.cli = MockCLI(clock, "worker-1")
                        self.cli.script(
                            Reply(
                                error=C.ErrorClass.TRANSIENT,
                                detail="5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset.",
                                after=0.0,
                            )
                        )
                    elif session is None and spec.choice.model == "gemini-4-neon-high" and "gemini-4-neon-high" not in smoke_models_seen:
                        smoke_models_seen.append(spec.choice.model)
                        self.cli = MockCLI(clock, "worker-1")
                        self.cli.script(Reply("OK", after=0.0, model="gemini-4-neon-high"))
                    else:
                        self.cli = agy_work_cli
                    return super().start(spec, session)

            factories = {
                "claude": lambda: MockAdapter(clock, mgr_cli),
                "codex": lambda: MockAdapter(clock, codex_cli),
                "agy": lambda: _RoutingAgyAdapter(clock, MockCLI(clock, "worker-1")),
            }
            settings = {
                "list_models": False,
                "models": {
                    "mgr-model": {"backend": "claude", "backend_options": {"model": "claude-sonnet-5-5", "effort": "high"}},
                    "gpt-6.2-sol-cch": {"backend": "codex", "backend_options": {"model": "gpt-6.2-sol", "effort": "high"}},
                    "claude-opus-5-5-agy": {"backend": "agy", "backend_options": {"model": "claude-opus-5-5-high", "effort": "high"}},
                    "gemini-4-neon-agy": {"backend": "agy", "backend_options": {"model": "gemini-4-neon-high", "effort": "high"}},
                },
            }
            flash = FlashSummarizerService(completion_fn=lambda *a: '{"phrase":"Done","sentence":"Done."}')
            engine = Engine(run_dir, clock, factories, settings, mcp_host_factory=_InMemoryHost, flash=flash)
            try:
                engine.start(snap)
                # Manager dispatches work to worker-1.
                engine.handle_tool("manager", "send_message", {"to": "worker-1", "body": "Run evaluation"})
                deadline = time.monotonic() + 5.0
                while time.monotonic() < deadline:
                    clock.advance(0.5)
                    engine.step()
                    cur = engine.store.snapshot()
                    mgr_msgs = [m for m in cur.messages.values() if m.recipient == "manager"]
                    if cur.agents["worker-1"].choice.model_id == "gemini-4-neon-agy" and mgr_msgs:
                        break
                    time.sleep(0.02)

                final = engine.store.snapshot()
                self.assertEqual(smoke_models_seen, ["claude-opus-5-5-high", "gemini-4-neon-high"],
                                 f"worker={final.agents['worker-1']}, turns={final.turns}")
                self.assertEqual(final.agents["worker-1"].choice.model_id, "gemini-4-neon-agy")
                self.assertEqual(final.agents["worker-1"].failed_why, "")
                # Manager must ONLY see the real completed answer, NEVER the 429 / RetryLimit / 5-hour error!
                mgr_msgs = [m for m in final.messages.values() if m.recipient == "manager"]
                self.assertEqual(len(mgr_msgs), 1)
                self.assertEqual(mgr_msgs[0].sender, "worker-1")
                self.assertIn("Task completed cleanly on backup model gemini-4-neon-agy.", mgr_msgs[0].body)
                self.assertNotIn("429", mgr_msgs[0].body)
                self.assertNotIn("retry limit", mgr_msgs[0].body.lower())
                self.assertNotIn("5-hour", mgr_msgs[0].body.lower())
                # User receives only NOTE_SWITCHED (no error/failure notice).
                user_msgs = [m for m in final.messages.values() if m.recipient == C.USER]
                self.assertTrue(any(m.key == C.TextKey.NOTE_SWITCHED for m in user_msgs))
                self.assertFalse(any(m.key == C.TextKey.NOTE_AGENT_FAILED for m in user_msgs))
            finally:
                engine.close()
                flash.close()


if __name__ == "__main__":
    unittest.main()
