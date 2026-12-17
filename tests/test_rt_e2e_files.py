"""The run folder as the engine keeps it: turn records, live activity, command answers, CLI streams archived."""
import gzip
import json
import os
import tempfile
import time
import unittest
from pathlib import Path

from rt_helpers import C
from rt_e2e_helpers import MANAGER, QUIET, W1, Reply, RuntimeCase, tell
from orch.runtime.engine import archive_cli_streams
from orch.runtime.store import read_reply, read_turns


class TestRunFolder(RuntimeCase):
    def test_turns_live_and_answers_while_the_engine_runs(self):
        self.cli(MANAGER).script(Reply("Plan ready." + tell(W1, "Build it."), after=2), QUIET)
        self.cli(W1).script(Reply("Built.", after=2))
        self.start()
        answer = self.chat(MANAGER, "Begin.")
        self.advance(4)
        self.wait_for(lambda: self.state.agents[W1].status == C.AgentStatus.IDLE, "the worker's turn")
        run = self.path / "run"
        rounds = run / "rounds"
        # turn records: one line per record in the round's turns.jsonl; agents get one output.md per turn
        records = {t["turn_id"]: t for rdir in sorted(rounds.glob("r*")) for t in read_turns(rdir)}
        self.assertIn("Built.", [t["output"] for t in records.values()])
        self.assertEqual([p.name for p in list(rounds.glob("r*/t*.json")) + list(rounds.glob("r*/t*.input.md"))], [])
        outputs = {p.name: p.read_text() for p in rounds.glob("r*/t*.output.md")}
        self.assertEqual(outputs, {f"t{t['seq']:02d}-{t['agent']}.output.md": t["output"] for t in records.values()
                                   if t["status"] != "running"})
        # live activity: one file per agent, complete lines while the engine is open
        live = [json.loads(line) for line in (run / "live" / f"{W1}.jsonl").read_text().splitlines()]
        self.assertEqual([item["s"] for item in live if item["k"] == "text"], ["Built."])
        # the answers of commands: one file for all of them, readable by the dashboard's reader
        lines = [json.loads(line) for line in (run / "commands" / "replies.jsonl").read_text().splitlines()]
        self.assertFalse((run / "commands" / "replies").exists())
        self.assertEqual([line["id"] for line in lines], [f"command-{n}" for n in range(1, len(lines) + 1)])
        self.assertEqual(read_reply(run, lines[0]["id"]), answer)


class TestArchiveCliStreams(unittest.TestCase):
    def test_the_output_of_a_cli_that_is_gone_is_compressed_and_a_running_one_stays(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        cli = Path(tmp.name) / "cli" / "worker-1"
        cli.mkdir(parents=True)
        old, recent = cli / "out-0001.jsonl", cli / "out-0002.jsonl"
        old.write_text("old stream\n")
        (cli / "err-0001.txt").write_text("old error\n")
        recent.write_text("a stream still written\n")
        two_days_ago = time.time() - 2 * 86400
        for p in (old, cli / "err-0001.txt", recent):
            os.utime(p, (two_days_ago, two_days_ago))
        (cli / "pid.json").write_text(json.dumps({"pid": os.getpid(), "out": str(recent)}))
        self.assertEqual(archive_cli_streams(Path(tmp.name), 86400), 1)
        self.assertEqual((old.exists(), (cli / "err-0001.txt").exists(), recent.read_text()),
                         (False, False, "a stream still written\n"))
        self.assertEqual(gzip.open(cli / "archive" / "out-0001.jsonl.gz", "rt").read(), "old stream\n")
        self.assertEqual(gzip.open(cli / "archive" / "err-0001.txt.gz", "rt").read(), "old error\n")
        (cli / "pid.json").write_text(json.dumps({"pid": 2 ** 22 + 7, "out": str(recent)}))  # that CLI is gone
        self.assertEqual(archive_cli_streams(Path(tmp.name), 86400), 1)
        self.assertEqual(sorted(p.name for p in cli.iterdir()), ["archive", "pid.json"])

    def test_live_agy_stream_protected_by_active_files_state_and_pid(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        run = Path(tmp.name)
        cli = run / "cli" / "worker-9"
        cli.mkdir(parents=True)
        old, live = cli / "out-11111111.jsonl", cli / "out-22222222.jsonl"
        old.write_text("old\n")
        live.write_text("live\n")
        two_days_ago = time.time() - 2 * 86400
        os.utime(old, (two_days_ago - 60, two_days_ago - 60))
        os.utime(live, (two_days_ago, two_days_ago))
        # 1) Explicit active_files protects live stream without pid.json
        self.assertEqual(archive_cli_streams(run, 86400, active_files=[str(live)]), 1)
        self.assertFalse(old.exists())
        self.assertTrue(live.exists())
        # 2) state.json fallback protects live stream when active_files is omitted
        (run / "state.json").write_text(json.dumps({
            "runtime": {"snap": {"agents": {"worker-9": {"proc": {"pid": os.getpid(), "output_file": str(live)}}}}}
        }))
        self.assertEqual(archive_cli_streams(run, 86400), 0)
        self.assertTrue(live.exists())
        # 3) Plain-text pid file fallback protects newest stream even without state.json
        (run / "state.json").unlink()
        (cli / "pid").write_text(f"{os.getpid()}\nTue Dec 15 04:20:40 2026\n")
        self.assertEqual(archive_cli_streams(run, 86400), 0)
        self.assertTrue(live.exists())
        # Once the pid is gone, it is archived
        (cli / "pid").write_text(f"{2 ** 22 + 7}\nTue Dec 15 04:20:40 2026\n")
        self.assertEqual(archive_cli_streams(run, 86400), 1)
        self.assertFalse(live.exists())
