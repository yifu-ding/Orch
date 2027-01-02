from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from orch.runtime import contracts as C
from orch.runtime.adapters.claude import ClaudeAdapter, NO_BACKGROUND
from orch.runtime.engine import Engine


class _FakeClock(C.Clock):
    def __init__(self, t: float = 1000.0):
        self._t = t

    def now(self) -> float:
        return self._t


class TestClaudeAdapterBugfixes(unittest.TestCase):
    def _spec(self, options=None) -> C.AgentSpec:
        ch = C.Choice("claude", "", "ccs-claude-glm-flash--glm-5.3-flash", "high", "glm-5.3-flash-glm", options=options or {})
        return C.AgentSpec(agent="critic-worker-1", role=C.Role.CRITIC, cwd="/tmp", run_dir="/tmp", choice=ch)

    def test_no_background_does_not_include_ampersand_globs(self) -> None:
        self.assertIn("Bash(nohup *)", NO_BACKGROUND)
        self.assertIn("Bash(setsid *)", NO_BACKGROUND)
        self.assertIn("Bash(disown *)", NO_BACKGROUND)
        self.assertNotIn("Bash(*&)", NO_BACKGROUND)
        self.assertNotIn("Bash(* & *)", NO_BACKGROUND)
        args = ClaudeAdapter(_FakeClock())._args(self._spec(), "sid-1", False, False)
        rules = args[args.index("--disallowedTools") + 1]
        self.assertNotIn("Bash(*&)", rules)
        self.assertNotIn("Bash(* & *)", rules)

    def test_headless_claude_disables_user_hooks_by_default(self) -> None:
        ad = ClaudeAdapter(_FakeClock())
        args = ad._args(self._spec(), "sid-1", False, False)
        self.assertIn("--settings", args)
        self.assertEqual(json.loads(args[args.index("--settings") + 1]), {"disableAllHooks": True})

        # Terminal mode or explicit opt-in should not inject disableAllHooks.
        args_term = ad._args(self._spec(), "sid-1", False, True)
        self.assertNotIn("--settings", args_term)
        args_opt = ad._args(self._spec(options={"enable_user_hooks": True}), "sid-1", False, False)
        self.assertNotIn("--settings", args_opt)

    def test_claude_thinking_and_redacted_thinking_never_emit_retry(self) -> None:
        ad = ClaudeAdapter(_FakeClock())
        ad._agent = "critic-worker-1"
        ad._open = True

        evs = ad._assistant({
            "message": {
                "model": "glm-5.3-flash",
                "content": [
                    {"type": "thinking", "thinking": "Inspecting metrics"},
                    {"type": "redacted_thinking", "data": "opaque"},
                    {"type": "text", "text": "Final verdict"},
                ],
            }
        })
        text_evs = [e for e in evs if isinstance(e, C.Text)]
        self.assertEqual(len(text_evs), 3)
        self.assertTrue(text_evs[0].thinking)
        self.assertEqual(text_evs[0].text, "Inspecting metrics")
        self.assertTrue(text_evs[1].thinking)
        self.assertEqual(text_evs[1].text, "")
        self.assertFalse(text_evs[2].thinking)
        self.assertEqual(text_evs[2].text, "Final verdict")

        with tempfile.TemporaryDirectory() as td:
            run_dir = Path(td)
            (run_dir / "live").mkdir()
            ch = C.Choice("claude", "", "glm-5.3-flash", "high", "glm-5.3-flash-glm")
            snap = C.Snapshot(
                run=C.RunInfo(id="r1", run_dir=str(run_dir), workspace=td),
                agents={"critic-worker-1": C.Agent("critic-worker-1", C.Role.CRITIC, choice=ch, choices=[ch])},
                turns={"critic-worker-1": C.Turn("t1", "critic-worker-1", started=1.0)},
            )
            eng = Engine(run_dir, _FakeClock(), {}, {}, modules=[])
            try:
                for ev in text_evs:
                    eng._stream_event(snap, ev)
            finally:
                eng._close_live("critic-worker-1")
            lines = [json.loads(ln) for ln in (run_dir / "live" / "critic-worker-1.jsonl").read_text().splitlines()]
            kinds = [x["kind"] for x in lines]
            self.assertEqual(kinds, ["thinking", "text"])
            self.assertNotIn("retry", kinds)
            self.assertEqual(lines[0]["text"], "Inspecting metrics")

    def test_tail_filters_unrecognized_model_warning(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            out_path = Path(td) / "out-0001.jsonl"
            err_path = Path(td) / "err-0001.txt"
            err_path.write_text(
                '[claude-code:unrecognized_model] {"model":"ccs-claude-glm-flash--glm-5.3-flash","query_source":"sdk"}\n'
                '[claude-code:unrecognized_model] {"model":"ccs-claude-glm--glm-5.4[1M]","query_source":"web_fetch_apply"}\n',
                encoding="utf-8",
            )
            ad = ClaudeAdapter(_FakeClock())
            ad._out = str(out_path)
            self.assertEqual(ad._tail(), "")

            err_path.write_text(
                '[claude-code:unrecognized_model] {"model":"ccs-claude-glm-flash--glm-5.3-flash","query_source":"sdk"}\n'
                'Error: connection refused\n',
                encoding="utf-8",
            )
            self.assertEqual(ad._tail(), "Error: connection refused")
