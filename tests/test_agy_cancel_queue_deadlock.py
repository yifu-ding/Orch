from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from orch.runtime import contracts as C
from orch.runtime.adapters.agy import AgyAdapter
from orch.runtime.adapters.base import ProcessNotRunning
from orch.runtime.engine import Engine
from orch.runtime.store import Store


class _FakeClock(C.Clock):
    def __init__(self, t: float = 6000.0):
        self._t = t

    def now(self) -> float:
        return self._t


class TestAgyCancelQueueDeadlock(unittest.TestCase):
    def test_agy_write_rejects_when_stopping(self) -> None:
        ad = AgyAdapter(_FakeClock())
        ad.joined = True
        ad.fifo_in = 999
        ad.stopping = True
        with patch.object(ad, "_alive_now", return_value=True):
            with self.assertRaises(ProcessNotRunning):
                ad._write("queued after cancel")

    def test_process_exited_releases_in_doubt_message_so_when_idle_queue_never_blocks(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            run_dir = Path(td) / "run"
            run_dir.mkdir()
            clock = _FakeClock(6000.0)
            ch = C.Choice("agy", "", "gemini-4-neon-high", "high", "gemini-4-neon-agy")
            m1 = C.Message(
                id="xmfirst000001",
                sender=C.USER,
                recipient="manager",
                body="first queued msg",
                trigger=C.Trigger.USER_CHAT,
                when_idle=True,
                sent_at=5999.0,
                attempts=1,
            )
            m2 = C.Message(
                id="xmsecond00002",
                sender=C.USER,
                recipient="manager",
                body="second queued msg",
                trigger=C.Trigger.USER_CHAT,
                when_idle=True,
            )
            proc = C.ProcRef(pid=77777, started=5900.0, endpoint="/tmp/in.fifo", stream="out-1")
            snap = C.Snapshot(
                file_backed=True,
                run=C.RunInfo(id="r1", run_dir=str(run_dir), workspace=td),
                agents={
                    "manager": C.Agent(
                        id="manager",
                        role=C.Role.MANAGER,
                        choice=ch,
                        choices=[ch],
                        proc=proc,
                        session_key=ch.session_key,
                        sessions={ch.session_key: C.SessionRef("c1", ch.session_key, ch, confirmed=True)},
                    ),
                },
                messages={m1.id: m1, m2.id: m2},
                now=6000.0,
            )
            store = Store.create(run_dir, clock, snap)
            try:
                # Before ProcessExited, m1 has sent_at > 0 so m2 (when_idle=True) is blocked!
                self.assertFalse(store.can_send(store.message(m2.id)))

                ad = AgyAdapter(clock)
                ad.agent = "manager"
                ad.proc = proc
                ad.stream = "out-1"
                ad.queue.append(m1.id)

                eng = Engine(run_dir, clock, {}, {})
                eng.store = store
                eng.adapters["manager"] = ad

                exit_ev = C.ProcessExited("manager", 6000.0, "out-1", "", "exit:77777", exit_code=-15, asked=True)
                with patch.object(ad, "events", return_value=iter([exit_ev])), \
                     patch.object(ad, "_alive_now", return_value=False):
                    eng._drain("manager", ad, flush=False)

                # ProcessExited probed the dead adapter BEFORE detaching -> m1.sent_at reset to 0!
                m1_after = store.message(m1.id)
                self.assertEqual(m1_after.sent_at, 0.0)
                self.assertTrue(store.can_send(m1_after))
                self.assertTrue(store.can_send(store.message(m2.id)))
            finally:
                store.close()
