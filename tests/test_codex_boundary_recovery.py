"""Recover a completed Codex reply whose arrival was saved before its turn events."""
import tempfile
import unittest
from unittest.mock import Mock, patch

from rt_helpers import C, T0, agent, snapshot
from orch.runtime.adapters.codex import CodexAdapter
from orch.runtime.adapters.mock import FakeClock
from orch.runtime.engine import Engine


class TestCodexBoundaryRecovery(unittest.TestCase):
    def test_taken_message_recovers_reply_even_without_a_recorded_turn_start(self):
        self.check_recovery(reopening=False)

    def test_reopening_a_session_also_recovers_its_unreported_completed_reply(self):
        self.check_recovery(reopening=True)

    def check_recovery(self, *, reopening):
        with tempfile.TemporaryDirectory() as folder:
            clock = FakeClock(T0)
            choice = C.Choice('codex', model='test-model')
            worker = agent('worker-1', choice=choice, proc=C.ProcRef(
                pid=123, started=T0, stream='session', read_pos='completed-turn/'))
            proc = worker.proc
            worker.session_key = choice.session_key
            worker.sessions = {choice.session_key: C.SessionRef('session', choice.session_key, choice)}
            if reopening:
                worker.proc = None
            initial = snapshot(workers=0, agents={worker.id: worker})
            request = C.Message('x0000000000aa', 'user', worker.id, 'Check the existing job.',
                                status=C.MessageStatus.DELIVERED, sent_at=T0-600, taken_at=T0-500)
            initial.messages = {request.id: request}
            queued = []
            adapter = Mock(spec=CodexAdapter)
            adapter.caps, adapter.proc, adapter.exited = C.Caps(), proc, False
            adapter.cursor, adapter.thread_id = 'completed-turn/', 'session'
            adapter.start.return_value = proc
            adapter.jobs.return_value = []
            adapter.arrived.return_value = True

            def reconnect(proc, *, replay_boundary=False):
                if replay_boundary:
                    queued.extend([
                        C.TurnStarted(worker.id, T0, 'session', uid='turn:completed-turn:start',
                                      message_ids=(request.id,)),
                        C.TurnEnded(worker.id, T0, 'session', uid='turn:completed-turn:end',
                                    text='The existing job is healthy.', session_id='session'),
                    ])
                return True

            def events():
                result = list(queued)
                queued.clear()
                return result

            adapter.reconnect.side_effect = reconnect
            adapter._catch_up.side_effect = lambda **kwargs: reconnect(proc, **kwargs)
            adapter.events.side_effect = events
            engine = Engine(folder, clock, {}, {'list_models': False}, [])
            def make_adapter(name, choice):
                engine.adapters[name] = adapter
                return adapter
            try:
                with patch.object(engine, '_make_adapter', side_effect=make_adapter):
                    engine.start(initial)
                    if reopening:
                        self.assertTrue(engine._open(worker.id, choice, worker.session, 'restore-session'))
                current = engine.store.snapshot()
                self.assertEqual(current.messages[request.id].status, C.MessageStatus.ANSWERED)
                self.assertEqual(current.turns[worker.id].text, 'The existing job is healthy.')
                self.assertEqual(current.turns[worker.id].status, C.TurnStatus.OK)
                adapter.send.assert_not_called()
            finally:
                engine.close()
