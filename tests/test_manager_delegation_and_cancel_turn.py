from __future__ import annotations

import signal
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from orch.runtime import contracts as C
from orch.runtime.adapters.agy import AgyAdapter
from orch.runtime.engine import Engine
from orch.runtime.store import Store


class _FakeClock(C.Clock):
    def __init__(self, t: float = 1000.0):
        self._t = t

    def now(self) -> float:
        return self._t


class TestCancelTurnMultiTurnStarted(unittest.TestCase):
    def test_store_updates_cli_turn_id_on_repeated_turn_started(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            run_dir = Path(td) / "run"
            run_dir.mkdir()
            clock = _FakeClock(1000.0)
            ch = C.Choice("agy", "", "gemini-4-neon-high", "high", "gemini-4-neon-agy")
            snap = C.Snapshot(
                file_backed=True,
                run=C.RunInfo(id="r1", run_dir=str(run_dir), workspace=td),
                agents={
                    "manager": C.Agent(
                        id="manager",
                        role=C.Role.MANAGER,
                        choice=ch,
                        choices=[ch],
                        proc=C.ProcRef(pid=123, stream="out-1234"),
                        caps=C.Caps(interrupts_turn=True),
                    ),
                },
                now=1000.0,
            )
            store = Store.create(run_dir, clock, snap)
            try:
                ev1 = C.TurnStarted("manager", 1001.0, "out-1234", "10", "u1", cli_turn_id="out-1234:10")
                store.begin(ev1)
                store.apply(ev1, [])
                self.assertEqual(store.snapshot().turns["manager"].cli_turn_id, "out-1234:10")
                # Mid-turn steer/input emits a second TurnStarted with a newer step index.
                ev2 = C.TurnStarted("manager", 1005.0, "out-1234", "25", "u2", cli_turn_id="out-1234:25")
                store.begin(ev2)
                store.apply(ev2, [])
                self.assertEqual(store.snapshot().turns["manager"].cli_turn_id, "out-1234:25")
            finally:
                store.close()

    def test_agy_interrupt_turn_accepts_same_stream_token_and_rejects_other_stream(self) -> None:
        ad = AgyAdapter(_FakeClock(1000.0))
        ad.agent = "manager"
        ad.stream = "out-1234"
        ad.joined = True
        ad.pid = 54321
        ad.turn_open = True
        ad.turn_token = "out-1234:25"

        with patch.object(ad, "_alive_now", return_value=True), patch("os.killpg") as killpg:
            self.assertFalse(ad.interrupt_turn("wrong-token"))
            self.assertFalse(ad.interrupt_turn("out-9999:10"))
            # Earlier step token on the same active stream still interrupts safely.
            self.assertTrue(ad.interrupt_turn("out-1234:10"))
            killpg.assert_called_once_with(54321, signal.SIGTERM)


class TestManagerDelegationWatchdog(unittest.TestCase):
    def _make_engine(self, td: str, *, worker_status: C.AgentStatus = C.AgentStatus.IDLE, discussion: bool = False):
        run_dir = Path(td) / "run"
        run_dir.mkdir()
        clock = _FakeClock(2000.0)
        ch = C.Choice("agy", "", "gemini-4-neon-high", "high", "gemini-4-neon-agy")
        msgs = {}
        if discussion:
            msgs["m-disc"] = C.Message(
                id="m-disc", sender=C.USER, recipient="manager", body="discuss plan",
                status=C.MessageStatus.ANSWERED, reply_turn="r001-t01-manager", discussion_chat=True,
            )
        turns = {"manager": C.Turn(id="r001-t01-manager", agent="manager", status=C.TurnStatus.RUNNING)}
        if worker_status == C.AgentStatus.WRITING:
            turns["worker"] = C.Turn(id="r001-t02-worker", agent="worker", status=C.TurnStatus.RUNNING)
            turns["worker-1"] = C.Turn(id="r001-t03-worker-1", agent="worker-1", status=C.TurnStatus.RUNNING)
        snap = C.Snapshot(
            file_backed=True,
            run=C.RunInfo(id="r1", run_dir=str(run_dir), workspace=td),
            agents={
                "manager": C.Agent(
                    id="manager", role=C.Role.MANAGER, status=C.AgentStatus.WRITING,
                    choice=ch, choices=[ch], proc=C.ProcRef(pid=111, stream="out-1"),
                    session_key=ch.session_key,
                    sessions={ch.session_key: C.SessionRef("c1", ch.session_key, ch, confirmed=True)},
                    caps=C.Caps(inserts_while_writing=True),
                ),
                "worker": C.Agent(
                    id="worker", role=C.Role.WORKER, status=worker_status,
                    choice=ch, choices=[ch],
                ),
                "worker-1": C.Agent(
                    id="worker-1", role=C.Role.WORKER, status=worker_status,
                    choice=ch, choices=[ch],
                ),
            },
            turns=turns,
            messages=msgs,
            now=2000.0,
        )
        store = Store.create(run_dir, clock, snap)
        eng = Engine(run_dir, clock, {}, {})
        eng.store = store
        return eng, store

    def test_steers_once_after_hands_on_threshold_with_idle_workers(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            eng, store = self._make_engine(td)
            try:
                # Board edits & MCP calls must not count toward hands-on limit.
                for i in range(5):
                    eng._maybe_steer_manager_delegation(
                        "manager", C.ToolStart("manager", 2001.0, tool_id=f"c{i}", label="call_mcp_tool", call="call_mcp_tool\n{}")
                    )
                    eng._maybe_steer_manager_delegation(
                        "manager", C.ToolStart("manager", 2001.0, tool_id=f"b{i}", label="edit_file", call='edit_file\n{"Path":"/ws/.orch/task-board.md"}')
                    )
                self.assertEqual(len(store.snapshot().messages), 0)

                # 2 hands-on edits/commands stay within threshold.
                for i in range(2):
                    eng._maybe_steer_manager_delegation(
                        "manager", C.ToolStart("manager", 2002.0, tool_id=f"h{i}", label="edit_file", call='edit_file\n{"Path":"/ws/train.py"}')
                    )
                self.assertEqual(len(store.snapshot().messages), 0)

                # 3rd hands-on tool call triggers exactly one steer reminder listing idle workers.
                eng._maybe_steer_manager_delegation(
                    "manager", C.ToolStart("manager", 2003.0, tool_id="h3", label="ssh H20 python", call='run_command\n{"CommandLine":"ssh H20 python"}')
                )
                msgs = list(store.snapshot().messages.values())
                self.assertEqual(len(msgs), 1)
                self.assertEqual(msgs[0].recipient, "manager")
                self.assertEqual(msgs[0].delivery_target, "steer")
                self.assertIn("worker", msgs[0].body)
                self.assertIn("worker-1", msgs[0].body)

                # Further hands-on calls in the same turn do NOT spam additional steers.
                eng._maybe_steer_manager_delegation(
                    "manager", C.ToolStart("manager", 2004.0, tool_id="h4", label="run_command", call='run_command\n{"CommandLine":"pytest"}')
                )
                self.assertEqual(len(store.snapshot().messages), 1)
            finally:
                store.close()

    def test_steers_after_total_tool_threshold_and_skips_when_workers_busy_or_discussion(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            eng, store = self._make_engine(td)
            try:
                for i in range(8):
                    eng._maybe_steer_manager_delegation(
                        "manager", C.ToolStart("manager", 2001.0 + i, tool_id=f"r{i}", label="read_file", call='read_file\n{"Path":"/ws/a.py"}')
                    )
                self.assertEqual(len(store.snapshot().messages), 0)
                # 9th non-coord read_file triggers steer.
                eng._maybe_steer_manager_delegation(
                    "manager", C.ToolStart("manager", 2010.0, tool_id="r9", label="read_file", call='read_file\n{"Path":"/ws/b.py"}')
                )
                self.assertEqual(len(store.snapshot().messages), 1)
            finally:
                store.close()

        # When workers are busy (WRITING), no steer is sent.
        with tempfile.TemporaryDirectory() as td:
            eng, store = self._make_engine(td, worker_status=C.AgentStatus.WRITING)
            try:
                for i in range(5):
                    eng._maybe_steer_manager_delegation(
                        "manager", C.ToolStart("manager", 2001.0 + i, tool_id=f"h{i}", label="edit_file", call='edit_file\n{"Path":"/ws/train.py"}')
                    )
                self.assertEqual(len(store.snapshot().messages), 0)
            finally:
                store.close()

        # During a discussion turn, no steer is sent.
        with tempfile.TemporaryDirectory() as td:
            eng, store = self._make_engine(td, discussion=True)
            try:
                for i in range(5):
                    eng._maybe_steer_manager_delegation(
                        "manager", C.ToolStart("manager", 2001.0 + i, tool_id=f"h{i}", label="edit_file", call='edit_file\n{"Path":"/ws/train.py"}')
                    )
                self.assertEqual(len(store.snapshot().messages), 1)  # only the initial discussion message
            finally:
                store.close()
