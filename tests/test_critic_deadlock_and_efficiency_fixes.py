from __future__ import annotations

import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from unittest.mock import MagicMock, patch

from orch.runtime import contracts as C
from orch.runtime import supervisor
from orch.runtime.engine import Engine
from orch.runtime.store import Store


class _FakeClock(C.Clock):
    def __init__(self, t: float = 5000.0):
        self._t = t

    def now(self) -> float:
        return self._t


class TestCriticRefreshMcpDeadlock(unittest.TestCase):
    def test_idle_unconfirmed_critic_restarts_and_delivers_instead_of_deadlocking(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            run_dir = Path(td) / "run"
            run_dir.mkdir()
            clock = _FakeClock(5000.0)
            ch = C.Choice("claude", "", "glm-5.3-flash", "high", "glm-5.3-flash-glm")
            msg = C.Message(
                id="xmcritic00001",
                sender="manager",
                recipient="critic",
                body="Please audit m17",
                trigger=C.Trigger.MANAGER,
            )
            snap = C.Snapshot(
                file_backed=True,
                run=C.RunInfo(id="r1", run_dir=str(run_dir), workspace=td),
                agents={
                    "critic": C.Agent(
                        id="critic",
                        role=C.Role.CRITIC,
                        status=C.AgentStatus.IDLE,
                        choice=ch,
                        choices=[ch],
                        proc=C.ProcRef(pid=49103, stream="out-0001"),
                        session_key=ch.session_key,
                        sessions={ch.session_key: C.SessionRef("unconfirmed-sid", ch.session_key, ch, confirmed=False)},
                    ),
                },
                messages={msg.id: msg},
                now=5000.0,
            )
            store = Store.create(run_dir, clock, snap)
            try:
                eng = Engine(run_dir, clock, {}, {})
                eng.store = store
                eng._refresh_mcp.add("critic")

                opened_sessions = []

                def fake_stop(name: str) -> None:
                    store.set_proc(name, None)

                def fake_open(name: str, choice, session, cause: str) -> bool:
                    opened_sessions.append(session)
                    store.set_proc(name, C.ProcRef(pid=55555, stream="out-0002"))
                    eng._refresh_mcp.discard(name)
                    adapter = MagicMock()
                    adapter.send = MagicMock()
                    eng.adapters[name] = adapter
                    return True

                with patch.object(eng, "_stop", side_effect=fake_stop) as stop_mock, \
                     patch.object(eng, "_open", side_effect=fake_open):
                    err = eng._transmit(msg.id)
                    self.assertEqual(err, "")
                    stop_mock.assert_called_once_with("critic")
                    # Must open a fresh session (None), not --resume an unconfirmed session.
                    self.assertEqual(opened_sessions, [None])
                    eng.adapters["critic"].send.assert_called_once()
                    self.assertNotIn("critic", eng._refresh_mcp)
            finally:
                store.close()


class TestStaleSessionTargetedMessageReclaim(unittest.TestCase):
    def test_drops_waiting_message_bound_to_old_session_key_after_switch(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            run_dir = Path(td) / "run"
            run_dir.mkdir()
            clock = _FakeClock(5000.0)
            agy_ch = C.Choice("agy", "", "gemini-helium-high", "high", "gemini-helium-agy")
            stale_msg = C.Message(
                id="xmstale000001",
                sender="manager",
                recipient="worker",
                body="old codex prompt",
                trigger=C.Trigger.MANAGER,
                target_session_key="codex:gpt-6.2-sol",
            )
            valid_msg = C.Message(
                id="xmvalid000002",
                sender="manager",
                recipient="worker",
                body="current agy prompt",
                trigger=C.Trigger.MANAGER,
                target_session_key=agy_ch.session_key,
            )
            snap = C.Snapshot(
                file_backed=True,
                run=C.RunInfo(id="r1", run_dir=str(run_dir), workspace=td),
                agents={
                    "worker": C.Agent(
                        id="worker",
                        role=C.Role.WORKER,
                        choice=agy_ch,
                        choices=[agy_ch],
                        session_key=agy_ch.session_key,
                        sessions={agy_ch.session_key: C.SessionRef("conv-1", agy_ch.session_key, agy_ch, confirmed=True)},
                    ),
                },
                messages={stale_msg.id: stale_msg, valid_msg.id: valid_msg},
                now=5000.0,
            )
            store = Store.create(run_dir, clock, snap)
            try:
                eng = Engine(run_dir, clock, {}, {})
                eng.store = store
                eng._drop_stale_session_messages()
                s = store.snapshot()
                self.assertEqual(s.messages[stale_msg.id].drop, C.DropReason.NOT_NEEDED)
                self.assertIsNone(s.messages[valid_msg.id].drop)
            finally:
                store.close()


class TestLateReceiptDedupeAndMonitorGrace(unittest.TestCase):
    def test_late_receipt_marked_woke_when_worker_already_reported_after_finish(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            run_dir = Path(td) / "run"
            run_dir.mkdir()
            clock = _FakeClock(5100.0)
            ch = C.Choice("agy", "", "gemini-helium-high", "high", "gemini-helium-agy")
            receipt = C.JobReceipt(host="H20", path="/tmp/r.json", token="a" * 32, started_after=4900.0, detached=True)
            job = C.Job(id="worker/remote-1", agent="worker", label="train", state=C.JobState.RUNNING, started=4900.0, receipt=receipt)
            report_msg = C.Message(
                id="xmrep00000001", sender="worker", recipient="manager", body="Done training!",
                turn="r001-t02-worker", status=C.MessageStatus.DELIVERED,
            )
            snap = C.Snapshot(
                file_backed=True,
                run=C.RunInfo(id="r1", run_dir=str(run_dir), workspace=td),
                agents={
                    "manager": C.Agent(id="manager", role=C.Role.MANAGER, choice=ch, choices=[ch]),
                    "worker": C.Agent(id="worker", role=C.Role.WORKER, choice=ch, choices=[ch], idle_since=5050.0),
                },
                turns={
                    "worker": C.Turn(id="r001-t02-worker", agent="worker", status=C.TurnStatus.OK, started=5010.0, ended=5050.0, text="Done training!"),
                },
                jobs={job.id: job},
                messages={report_msg.id: report_msg},
                now=5100.0,
            )
            store = Store.create(run_dir, clock, snap)
            try:
                done_receipt = replace(receipt, status="completed", exit_code=0, finished=5000.0, checked_at=5100.0)
                ev = C.JobReceiptChecked("worker", 5100.0, uid="j1", job_id=job.id, receipt=done_receipt)
                store.begin(ev)
                store.apply(ev, [])
                j_after = store.snapshot().jobs[job.id]
                self.assertEqual(j_after.state, C.JobState.ENDED)
                self.assertTrue(j_after.woke)
            finally:
                store.close()

    def test_remote_receipt_wakeup_does_not_emit_user_chatter_note(self) -> None:
        ch = C.Choice("agy", "", "gemini-helium-high", "high", "gemini-helium-agy")
        receipt = C.JobReceipt(host="H20", path="/tmp/r.json", token="a" * 32, status="completed", exit_code=0, finished=4950.0, detached=True)
        job = C.Job(id="worker/remote-2", agent="worker", label="gpu run", state=C.JobState.ENDED, started=4800.0, ended=4950.0, receipt=receipt)
        snap = C.Snapshot(
            agents={
                "worker": C.Agent(
                    id="worker", role=C.Role.WORKER, choice=ch, choices=[ch],
                    caps=C.Caps(wakes_itself=True), idle_since=4850.0,
                ),
            },
            jobs={job.id: job},
            now=5000.0,
        )
        acts = supervisor.module().decide(snap, C.Tick(5000.0))
        self.assertTrue(any(isinstance(a, C.WakeWorker) for a in acts))
        self.assertFalse(any(isinstance(a, C.ToUser) and a.message.key == C.TextKey.NOTE_WAKEUP_SENT for a in acts))

    def test_monitor_respects_grace_period_after_recent_worker_output(self) -> None:
        ch = C.Choice("agy", "", "gemini-helium-high", "high", "gemini-helium-agy")
        job = C.Job(id="worker/j1", agent="worker", label="run", state=C.JobState.RUNNING, started=4995.0)
        # Worker just spoke 4s ago and is WAITING_JOB; stale watch.checked_at is old -> must NOT trigger Monitor!
        snap_recent = C.Snapshot(
            agents={
                "monitor": C.Agent(id="monitor", role=C.Role.MONITOR, choice=ch, choices=[ch]),
                "worker": C.Agent(
                    id="worker", role=C.Role.WORKER, status=C.AgentStatus.WAITING_JOB,
                    choice=ch, choices=[ch], last_output=4996.0,
                ),
            },
            jobs={job.id: job},
            watch={"worker": C.Watch(worker="worker", checked_at=3000.0)},
            now=5000.0,
        )
        acts_recent = supervisor.module().decide(snap_recent, C.Tick(5000.0))
        self.assertFalse(any(isinstance(a, C.Send) and a.message.key == C.TextKey.MONITOR_CHECK for a in acts_recent))

        # After 3 minutes (180s) of silence in WAITING_JOB, Monitor triggers normally.
        snap_quiet = replace(snap_recent, now=5200.0)
        acts_quiet = supervisor.module().decide(snap_quiet, C.Tick(5200.0))
        self.assertTrue(any(isinstance(a, C.Send) and a.message.key == C.TextKey.MONITOR_CHECK for a in acts_quiet))
