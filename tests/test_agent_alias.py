from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from orch.runtime import contracts as C
from orch.runtime.engine import Engine
from orch.runtime.store import Store


class _FakeClock(C.Clock):
    def __init__(self, t: float = 1000.0):
        self._t = t

    def now(self) -> float:
        return self._t


class TestAgentAlias(unittest.TestCase):
    def test_validate_agent_alias_allows_numbered_and_custom_names(self) -> None:
        self.assertEqual(C.validate_agent_alias("  critic-1  "), "critic-1")
        self.assertEqual(C.validate_agent_alias("量化主责   Worker"), "量化主责 Worker")
        self.assertEqual(C.validate_agent_alias("   "), "")
        with self.assertRaises(ValueError):
            C.validate_agent_alias("x" * 65)

    def test_set_agent_alias_persists_without_changing_backend_id(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            run_dir = Path(td) / "run"
            run_dir.mkdir()
            clock = _FakeClock(1000.0)
            ch = C.Choice("claude", "", "glm-5.4", "high", "glm-5.4-glm")
            snap = C.Snapshot(
                file_backed=True,
                run=C.RunInfo(id="r1", run_dir=str(run_dir), workspace=td),
                agents={
                    "critic-worker-1": C.Agent(
                        id="critic-worker-1",
                        role=C.Role.CRITIC,
                        display="critic-worker-1",
                        choice=ch,
                        choices=[ch],
                    ),
                },
                now=1000.0,
            )
            store = Store.create(run_dir, clock, snap)
            try:
                eng = Engine(run_dir, clock, {}, {})
                eng.store = store
                acts = eng._engine_command(
                    C.SetAgentAlias(agent="critic-worker-1", at=1001.0, id="cmd-1", alias="critic-1"),
                    store.snapshot(),
                )
                rep = next(x for x in acts if isinstance(x, C.CommandReply))
                self.assertTrue(rep.ok)
                self.assertEqual(rep.data["alias"], "critic-1")
                updated = store.snapshot().agents["critic-worker-1"]
                self.assertEqual(updated.id, "critic-worker-1")
                self.assertEqual(updated.alias, "critic-1")
                pub = C.public_state(store.snapshot())
                self.assertEqual(pub["agents"]["critic-worker-1"]["alias"], "critic-1")
            finally:
                store.close()
