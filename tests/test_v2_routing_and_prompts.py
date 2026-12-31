"""Offline controller integration. Real store, fake clock and no listening sockets."""
import json
import threading
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path
from unittest.mock import Mock, patch

from orch.runtime import contracts as C, labels, reminders, texts
from orch.runtime.adapters.mock import FakeClock, MockAdapter, MockCLI, Reply
from orch.runtime.engine import Engine
from orch.runtime.mcp_server import OrchMcpHost, extract_spec_mcp
from orch.runtime.summarizer import FlashSummarizerService, LaunchAckDecision


class InMemoryHost(OrchMcpHost):
    """Use the production token registry, schemas and JSON-RPC dispatcher without HTTP."""

    def start(self):
        self._url = "memory://test/mcp"
        return self.url

    def call(self, spec, name, **arguments):
        ctx = self._authenticate("Bearer " + extract_spec_mcp(spec)["token"])
        _, response = self.dispatch_jsonrpc(ctx, {"jsonrpc": "2.0", "method": "tools/call", "id": 1,
                                                  "params": {"name": name, "arguments": arguments}})
        return response["result"]


def team(root):
    run = root / ".orch/runs/sample/test"
    s = C.Snapshot(file_backed=True, run=C.RunInfo("test", "sample", workspace=str(root), run_dir=str(run)),
                   golden=C.GoldenBoard(str(root / ".orch/golden.md")))
    s.settings.delegated_review = True
    s.settings.silence_after = 10000
    for name, role in (("manager", C.Role.MANAGER), ("worker-1", C.Role.WORKER), ("critic-1", C.Role.CRITIC)):
        choice = C.Choice(name, model="local", model_id=name)
        s.agents[name] = C.Agent(name, role, choice=choice, choices=[choice], session_key=choice.session_key)
    return s


class Controller(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.clock = FakeClock()
        snap = team(self.root)
        self.run = Path(snap.run.run_dir)
        self.flash = FlashSummarizerService(completion_fn=lambda *a: '{"phrase":"Checked","sentence":"Tests passed."}')
        self.addCleanup(self.flash.close)
        self.clis = {name: MockCLI(self.clock, name) for name in snap.agents}
        self.factories = {n: lambda cli=c: MockAdapter(self.clock, cli) for n, c in self.clis.items()}
        self.seq = 0
        self.start(snap)
        self.addCleanup(lambda: self.engine.close())

    def start(self, snap):
        self.engine = Engine(self.run, self.clock, self.factories, {"list_models": False},
                             mcp_host_factory=InMemoryHost, flash=self.flash)
        self.engine.start(snap)

    @property
    def snap(self):
        return self.engine.store.snapshot()

    def cmd(self, kind, agent="manager", **kw):
        self.seq += 1
        ev = C.from_dict(C.UserCommand, dict(type=kind, id=f"cmd{self.seq}", at=self.clock.now(), agent=agent, **kw))
        return self.engine.submit(ev)

    def step(self, seconds=0):
        self.clock.advance(seconds)
        self.engine.step()

    def dispatch(self, **kw):
        return self.engine.handle_tool("manager", "send_message", dict(to="worker-1", body="Build it", **kw))

    def test_mcp_registration_and_no_xml_fallback(self):
        self.clis["manager"].script('<message to="worker-1">Do it</message><question>?</question>')
        self.cmd("Chat", text="Hello")
        self.step(2)
        spec = self.clis["manager"].starts[0][0]
        self.assertEqual(spec.mcp["url"], "memory://test/mcp")
        self.assertEqual(spec.choice.options["orch_mcp"], spec.mcp)
        self.assertNotIn(spec.mcp["token"], (self.run / "state.json").read_text())
        self.assertFalse(self.clis["worker-1"].sent)
        self.assertFalse(self.snap.gates)
        self.assertFalse(labels.parse_native("<decision>ACCEPT</decision>", C.Role.MANAGER).decision)
        host = self.engine._host
        created = host.call(spec, "upsert_assignment", title="Check")
        aid = created["structuredContent"]["assignment_id"]
        self.assertFalse(host.call(spec, "propose_rubric", assignment_id=aid, markdown="- Verified", base_version=0)["isError"])
        self.assertTrue(host.call(spec, "send_message", to="worker-1", body="Go", assignment_id=aid)["isError"])
        self.assertFalse(host.call(spec, "send_message", to="worker-1", body="Go")["isError"])
        self.step()
        worker = self.clis["worker-1"].starts[0][0]
        self.assertTrue(host.call(worker, "upsert_assignment", title="No")["isError"])
        self.assertTrue(host.call(worker, "ask", question="Which?")["structuredContent"]["ok"])
        self.assertEqual(self.snap.turns["manager"].reply.text[:8], "<message")

    def test_review_only_instructions_exactly_once_and_restart(self):
        report, verdict = "built " + "w" * 5200, "PASS " + "v" * 6700
        self.clis["worker-1"].script(report)
        self.clis["critic-1"].script(verdict)
        self.dispatch(review=True, critic_instructions="Check src/a.py")
        self.step()
        self.step(2)
        self.assertEqual(len(self.clis["critic-1"].sent), 1)
        received = self.clis["critic-1"].sent[0][1]
        self.assertEqual(received.split("\n\n")[0], "Check src/a.py")
        self.assertNotIn(report, received)
        self.assertIn(reminders.CC_EVIDENCE, received)
        self.assertFalse(self.clis["manager"].sent)
        self.engine.close()
        self.start(None)
        self.step(2)
        self.assertFalse(self.snap.reviews)
        self.step(30)
        self.assertEqual(len(self.clis["manager"].sent), 1)
        self.assertIn(f"=== Worker Response (worker-1) ===\n{report}\n\n=== Critic Review (critic-1) ===\n{verdict}",
                      self.clis["manager"].sent[0][1])
        self.assertEqual(len(self.clis["critic-1"].sent), 1)

    def test_review_validation(self):
        for kw in (dict(review=True), dict(review=True, critic_instructions="  "), dict(skills=["missing-test-skill"]),
                   dict(assignment_id="a"), dict(review="true")):
            with self.assertRaises(ValueError):
                self.dispatch(**kw)
        self.cmd("ConfigureRun", delegated_review=False)
        with self.assertRaisesRegex(ValueError, "Enable"):
            self.dispatch(review=True, critic_instructions="test")
        self.assertFalse(self.snap.messages)

    def test_fixed_batch_and_user_flush(self):
        self.clis["worker-1"].script("First", "Second")
        self.dispatch()
        self.step()
        self.step(2)
        self.step(10)
        self.dispatch()
        self.step()
        self.step(2)
        queued = self.snap.waiting_for("manager")
        self.assertEqual([m.batch_until for m in queued], [1032, 1032])
        self.assertFalse(self.clis["manager"].sent)
        self.cmd("Chat", text="Update?")
        self.assertTrue(self.clis["manager"].sent)
        self.assertFalse(any(m.batch_until for m in self.snap.messages.values()))

    def test_discussion_direct_edits_live_and_background_independent(self):
        self.cmd("DiscussionStart")
        self.cmd("Chat", text="Discuss")
        self.step()
        before = len(self.snap.messages)
        result = self.dispatch()
        self.assertIn("not sent to worker-1", result["message"])
        self.assertEqual(before, len(self.snap.messages))
        call = self.engine.handle_tool
        call("manager", "upsert_assignment", {"id": "a", "title": "Plan"})
        call("manager", "propose_rubric", {"assignment_id": "a", "markdown": "- Verified"})
        self.engine.store.approve_rubric("a", 1)
        self.step(2)
        self.step()
        self.assertFalse(self.snap.turns["manager"].discussion_turn)
        self.assertEqual(self.dispatch()["status"], "queued")
        self.cmd("DiscussionEnd")
        self.assertFalse(self.snap.discussions)

    def test_question_does_not_consume_review(self):
        self.clis["worker-1"].script("Need input", "Done")
        self.dispatch(review=True, critic_instructions="test")
        self.step()
        self.step()
        self.engine.handle_tool("worker-1", "ask", {"question": "Which file?"})
        self.step(2)
        self.assertTrue(self.snap.reviews)
        self.assertFalse(self.clis["critic-1"].sent)
        self.assertIn("Which file?", self.clis["manager"].sent[0][1])
        self.dispatch()
        self.step()
        self.step(2)
        self.assertEqual(len(self.clis["critic-1"].sent), 1)

    def test_launch_only_suppression_is_audited(self):
        self.flash.classify_launch_ack_sync = Mock(return_value=LaunchAckDecision(True, classification="launch_only_ack", step=2))
        cli = self.clis["worker-1"]
        cli.script("Started training, waiting.")
        self.dispatch()
        self.step()
        self.step()
        cli.job_start("train")
        self.step(2)
        self.engine._ack_pool.shutdown(wait=True)
        self.step()
        self.flash.classify_launch_ack_sync.assert_called_once()
        self.assertFalse(self.clis["manager"].sent)
        original = next(m for m in self.snap.messages.values() if m.body.startswith("Started training"))
        self.assertEqual(original.drop, C.DropReason.SILENT)

    def test_idle_compact_and_memory(self):
        self.cmd("ConfigureRun", stop_idle_after=1800)
        self.cmd("Chat", text="Start")
        self.step(2)
        self.engine.store.set_agent("manager", context_usage_pct=31)
        self.step(1799)
        self.assertTrue(self.snap.manager.proc)
        self.step(5)
        self.step()
        self.assertIsNone(self.snap.manager.proc)
        self.assertTrue(self.snap.manager.session.post_compact_memory_pending)
        self.cmd("Chat", text="Continue")
        sent = self.clis["manager"].sent[-1][1]
        self.assertIn("## Stage summaries", sent)
        self.step(2)
        self.assertFalse(self.snap.manager.session.post_compact_memory_pending)

    def test_idle_threshold_and_failed_save(self):
        self.cmd("ConfigureRun", stop_idle_after=1800)
        self.cmd("Chat", text="Start")
        self.step(2)
        self.engine.store.set_agent("manager", context_usage_pct=30)
        with patch.object(self.engine.store, "sync_boards", side_effect=OSError("disk full")):
            self.step(1800)
            self.assertTrue(self.snap.manager.proc)
        self.step(5)
        self.assertIsNone(self.snap.manager.proc)
        self.assertFalse(self.snap.manager.session.post_compact_memory_pending)

    def test_compact_head_slot_then_reset(self):
        self.cmd("Chat", text="Start")
        self.step()
        self.cmd("CompactWorker")
        self.cmd("CompactWorker")
        self.assertTrue(self.snap.manager.compact_pending)
        self.cmd("Chat", text="Next", delivery="send_next")
        self.step(2)
        self.step()
        self.assertEqual(self.snap.manager.stream_epoch, 1)
        self.step(2)
        self.assertTrue(self.cmd("Chat", text="/reset")["ok"])
        self.assertIsNone(self.snap.manager.session)
        self.assertEqual(len(self.snap.manager.archived_sessions), 1)
        self.assertNotIn("archived_sessions", self.engine.dashboard_state()["agents"]["manager"])

    def test_nature_173_older_job_never_qualifies_for_suppression(self):
        # nature/20261215-090559/ledger.jsonl seq 173 (r011-t29-worker).
        # Two older downloads were running. There was no JobStarted in this turn.
        blocker = ("Task 3 is blocked on the model weights, and I need your decision.\n\n"
                   "- **Blocker:** at the current ~1.4 MB/s, the ~200 GB takes about 40 hours. "
                   "Nothing has been scored yet.")
        self.flash.classify_launch_ack_sync = Mock()
        self.clis["worker-1"].script(Reply("Live", jobs=["gemma", "worldpm"]), blocker)
        self.cmd("Chat", "worker-1", text="Start")
        self.step(2)
        self.assertFalse(self.clis["manager"].sent)
        self.dispatch(review=True, critic_instructions="Verify files")
        self.step()
        self.step(2)
        self.assertEqual(self.snap.turns["worker-1"].started_jobs, [])
        self.assertEqual(len(self.snap.running_jobs("worker-1")), 2)
        self.assertIn(blocker, self.clis["manager"].sent[0][1])
        self.flash.classify_launch_ack_sync.assert_not_called()
        self.assertTrue(self.snap.reviews)
        self.assertFalse(self.clis["critic-1"].sent)

    def test_urgent_failure_then_clean_job_completion_uses_pending_review(self):
        cli = self.clis["worker-1"]
        cli.script(Reply("Build failed. Retrying.", jobs=["build"]))
        self.dispatch(review=True, critic_instructions="Run checks")
        self.step()
        self.step(2)
        self.assertIn("Build failed", self.clis["manager"].sent[0][1])
        self.assertTrue(self.snap.reviews)
        self.assertFalse(self.clis["critic-1"].sent)
        cli.job_end("build", wake="All tests passed, 0 failed.")
        self.step(2)
        self.assertEqual(len(self.clis["critic-1"].sent), 1)

    def test_mixed_or_failed_flash_forwards_immediately(self):
        cli = self.clis["worker-1"]
        check = Mock(side_effect=[LaunchAckDecision(False, classification="mixed", step=2),
                                 ValueError("invalid JSON"), TimeoutError()])
        self.flash.classify_launch_ack_sync = check
        self.engine._ack_pool.shutdown(wait=True)
        self.engine._ack_pool = ThreadPoolExecutor(max_workers=1)
        for i in range(3):
            body = f"Started run {i}. " + "results " * 260 + "Important caveat."
            cli.script(Reply(body, jobs=[str(i)]))
            self.dispatch()
            self.step()
            self.step(2)
            self.engine._ack_pool.submit(lambda: None).result(timeout=1)
            self.step()
            self.assertIn(body, self.clis["manager"].sent[-1][1])
        self.assertEqual(check.call_count, 3)

    def test_deadline_and_async_summary_do_not_block(self):
        ready = threading.Event()
        self.addCleanup(ready.set)

        def slow(*args, **kwargs):
            ready.wait(3)
            return LaunchAckDecision(True, classification="launch_only_ack", step=2)

        self.flash.classify_launch_ack_sync = slow
        self.clis["worker-1"].script(Reply("Started.", jobs=["train"]))
        self.dispatch()
        self.step()
        self.step(2)
        self.assertFalse(self.clis["manager"].sent)
        self.assertTrue(self.snap.turns["worker-1"].reply.split_summary.phrase)
        self.step(3)
        self.assertIn("Started.", self.clis["manager"].sent[0][1])
        ready.set()
        self.engine._ack_pool.shutdown(wait=True)
        self.step()
        self.assertEqual(len(self.clis["manager"].sent), 1)
        self.assertFalse(self.engine.store.message(self.clis["manager"].sent[0][0]).drop)

    def test_batch_delivers_both_originals_at_first_deadline(self):
        self.clis["worker-1"].script("First", "Second")
        for _ in range(2):
            self.dispatch()
            self.step()
            self.step(2)
        self.step(27)
        self.assertFalse(self.clis["manager"].sent)
        self.step(1)
        self.assertEqual(["First", "Second"], [self.engine.message(i).body for i, _ in self.clis["manager"].sent])

    def test_user_talk_unsupported_steer_and_ask_route(self):
        cli = self.clis["worker-1"]
        cli.script("Private", "More private")
        self.cmd("Chat", "worker-1", text="Hello")
        self.step()
        m = self.cmd("Chat", "worker-1", text="Next", delivery="steer")
        mid = m["data"]["message_id"]
        self.assertEqual(self.snap.messages[mid].receipt, "unsupported_next_turn")
        self.step(2)
        self.step(2)
        self.assertEqual(["Hello", "Next"], [text for _, text in cli.sent])
        self.assertFalse(self.clis["manager"].sent)
        self.engine.handle_tool("worker-1", "ask", {"question": "Which?"})
        self.step()
        self.assertIn("Which?", self.clis["manager"].sent[0][1])

    def test_settings_tier_pause_and_jobs(self):
        self.assertTrue(self.cmd("ConfigureRun", night=True, batch_window_s=18, idle_compact_after=100)["ok"])
        self.cmd("SetWorkerTier", "worker-1", tier="fast")
        self.cmd("PauseRun")
        self.clis["worker-1"].script(Reply("Started", jobs=["train"]))
        self.cmd("Chat", "worker-1", text="Start")
        self.step()
        dashboard = self.engine.dashboard_state()
        self.assertTrue(dashboard["paused"])
        self.assertTrue(dashboard["stop"])
        self.assertTrue(dashboard["settings"]["night"])
        self.assertEqual(dashboard["settings"]["batch_window_s"], 18)
        self.assertEqual(dashboard["agents"]["worker-1"]["tier"], "fast")
        self.assertIn("worker-1 (Fast)", (self.run / "status.md").read_text())
        self.assertFalse(self.clis["worker-1"].sent)
        self.cmd("ResumeRun")
        self.step(2)
        self.step(100)
        self.assertTrue(self.snap.agents["worker-1"].proc)
        job = self.snap.running_jobs("worker-1")[0]
        self.assertTrue(self.cmd("StopJobCommand", job_id=job.id)["ok"])
        self.step()
        self.assertFalse(self.snap.running_jobs("worker-1"))

    def test_idle_compaction_fenced_by_new_input(self):
        self.cmd("Chat", text="Begin")
        self.step(2)
        self.engine.store.set_agent("manager", context_usage_pct=95)
        self.step(1800)
        self.cmd("Chat", text="Incoming")
        self.step()
        self.assertTrue(self.snap.manager.proc)
        self.assertEqual(len(self.clis["manager"].starts), 1)
        self.assertIn("## Goal", self.clis["manager"].sent[-1][1])

    def test_idle_refused_compact_and_unconfirmed_session(self):
        self.cmd("Chat", text="Begin")
        self.step(2)
        snap = self.snap
        a = snap.manager
        unconfirmed = replace(a, sessions={a.session_key: replace(a.session, confirmed=False)})
        self.assertFalse(self.engine._idle_safe(snap, unconfirmed))
        self.engine.store.set_agent("manager", context_usage_pct=90)
        with patch.object(self.engine.adapters["manager"], "compact", return_value=False):
            self.step(1800)
        self.step(10)
        self.assertTrue(self.snap.manager.proc)
        self.assertFalse(self.snap.manager.holds)
        self.assertFalse(self.snap.manager.session.post_compact_memory_pending)

    def test_active_skills_and_message_attachments_are_distinct(self):
        for name in ("check-source", "one-off"):
            path = self.root / ".orch/skills" / name / "SKILL.md"
            path.parent.mkdir(parents=True)
            path.write_text(f"---\nname: {name}\ndescription: Check files\n---\nRead the source.")
        cli = self.clis["worker-1"]
        self.cmd("Chat", "worker-1", text="Initial")
        self.step(2)
        reply = self.cmd("SwitchModel", "worker-1", model="worker-1", skills=["check-source"])
        self.assertTrue(reply["ok"], reply)
        self.step()
        self.assertTrue(self.snap.agents["worker-1"].skills_dirty)
        self.assertEqual(len(cli.starts), 1)
        self.dispatch(skills=["one-off"])
        self.step()
        self.assertEqual(len(cli.starts), 2)
        spec = cli.starts[-1][0]
        self.assertIn("check-source/SKILL.md", spec.system_prompt)
        self.assertNotIn("one-off", spec.system_prompt)
        self.assertIn("one-off/SKILL.md", cli.sent[-1][1])
        self.assertFalse(self.snap.agents["worker-1"].skills_dirty)
        self.assertIn("check-source", texts.system_prompt(self.snap, "manager"))
        self.step(2)
        self.dispatch()
        self.step()
        self.assertNotIn("one-off", cli.sent[-1][1])

    def test_stream_inputs_tools_and_boundaries(self):
        self.clis["manager"].script(Reply("Answer", tools=["Read"]))
        self.cmd("Chat", text="Input")
        self.step(2)
        self.cmd("Chat", text="/compact")
        self.step()
        self.cmd("Chat", text="/clear")
        path = self.run / "live/manager.jsonl"
        rows = [C.from_dict(C.StreamEvent, json.loads(line)) for line in path.read_text().splitlines()]
        self.assertEqual([e.kind for e in rows],
                         ["turn_start", "input", "tool_start", "text", "tool_end", "turn_end", "boundary", "boundary"])
        self.assertEqual(rows[1].text, "Input")
        self.assertIn(reminders.CC_INSTRUCTIONS, rows[1].reminders[0])
        self.assertEqual((rows[1].receipt, rows[1].delivery_target), ("delivered", "send_next"))
        self.assertEqual(rows[4].duration_ms, 1000)
        self.assertEqual(rows[-1].cursor, C.Cursor(2, 1))
        self.assertEqual(rows[-1].status, "reset")

    def test_apply_is_a_fresh_turn_end_is_silent(self):
        self.cmd("DiscussionStart")
        self.cmd("DiscussionEnd")
        self.assertFalse(self.clis["manager"].sent)
        self.cmd("DiscussionStart")
        self.cmd("Chat", text="Plan")
        self.step()
        self.cmd("DiscussionApply", text="Use plan B")
        self.assertEqual(self.dispatch()["status"], "not_sent")
        self.step(2)
        self.step()
        self.assertIn("Use plan B", self.clis["manager"].sent[-1][1])
        self.assertFalse(self.snap.turns["manager"].discussion_turn)
        self.assertEqual(self.dispatch()["status"], "queued")

    def test_questions_night_and_coalesced_team_changes(self):
        self.cmd("Chat", text="Hello")
        self.step(2)
        self.engine.handle_tool("manager", "ask", {"question": "Open?"})
        self.engine.handle_tool("manager", "ask", {"question": "Discuss this?"})
        gid = next(g.id for g in self.snap.open_gates() if g.text == "Discuss this?")
        self.cmd("GateAnswer", gate_id=gid, discuss=True)
        self.cmd("SetWorkerTier", "worker-1", tier="fast")
        self.assertEqual(len(self.clis["manager"].sent), 1)
        self.cmd("Chat", text="Discuss")
        prompt = self.clis["manager"].sent[-1][1]
        self.assertEqual(prompt.count(reminders.ROSTER_CHANGED), 1)
        self.assertIn("Still awaiting your response on Open?", prompt)
        self.assertEqual(prompt.count("Discuss this?"), 1)
        self.assertEqual(self.snap.gates[gid].resolution, "moved_to_discussion")
        self.step(2)
        self.cmd("DiscussionEnd")
        self.cmd("ConfigureRun", night=True)
        self.cmd("Chat", text="Continue")
        prompt = self.clis["manager"].sent[-1][1]
        self.assertIn("Night Mode is on", prompt)
        self.assertNotIn(reminders.ROSTER_CHANGED, prompt)
        self.assertNotIn("Open?", prompt)

    def test_full_memory_no_clipping(self):
        golden = "<!-- Full agreement -->\n" + "x" * 15000 + " Golden end"
        board = "y" * 12500 + " Task end"
        Path(self.snap.golden.path).write_text(golden)
        (self.run / "task-board.md").write_text(board)
        self.engine.store.upsert_assignment("a", title="Open card")
        snap = replace(self.snap, run=replace(self.snap.run, goal="Project goal"),
                       milestones=[C.Milestone("m1", "First", summary="Stage complete")])
        memory = reminders.project_memory(snap)
        for expected in ("Project goal", "Stage complete", golden, board, "Open card", "worker-1 (Deep)"):
            self.assertIn(expected, memory)

    def test_digest_changes_own_writes_and_limit_rearm(self):
        path = Path(self.snap.golden.path)
        path.write_text("a" * (self.snap.settings.golden_limit + 1))
        self.clis["manager"].script(Reply("Updated", tools=["Edit task-board.md"]))
        self.cmd("Chat", text="Start")
        self.step()
        first = self.clis["manager"].sent[-1][1]
        self.assertIn("changed", first)
        self.assertIn("exceeds", first)
        task = self.run / "task-board.md"
        task.write_text("My own changes")
        self.step(2)
        path.write_text("Small")
        self.cmd("Chat", text="Continue")
        self.assertNotIn("Review the current stage", self.clis["manager"].sent[-1][1])
        self.step(2)
        path.write_text("b" * (self.snap.settings.golden_limit + 1))
        task.write_text("User changes")
        self.cmd("Chat", text="Continue")
        latest = self.clis["manager"].sent[-1][1]
        self.assertIn("Review the current stage", latest)
        self.assertIn("exceeds", latest)

    def test_role_blind_prompts_and_deterministic_habit_boundaries(self):
        snap = replace(self.snap, agents=dict(self.snap.agents), turns=dict(self.snap.turns))
        for name in ("worker-1", "critic-1"):
            for backend in ("codex", "claude", "qwen", "qoder", "opencode", "agy"):
                text = texts.system_prompt(snap, name, backend)
                self.assertNotRegex(text.lower(), r"manager|worker|critic|peer|hierarchy|routing|send_message|upsert_assignment")
                for phrase in (".orch/", "session directories", "ask(", "“I”", "“you”"):
                    self.assertIn(phrase, text)
        manager = texts.system_prompt(snap, "manager")
        for phrase in ("“I”", "“you”", "1–3", "3–5", "5–10", "fewest checks", "critic_instructions"):
            self.assertIn(phrase, manager)

        def lines(agent, value, trigger=C.Trigger.MANAGER):
            rng = Mock()
            rng.random.return_value = value
            return reminders.native_lines(snap, C.Message("m", recipient=agent, trigger=trigger), rng)[0]

        snap.agents["worker-2"] = C.Agent("worker-2", tier=C.WorkerTier.FAST)
        self.assertIn(reminders.BH_TIERS, lines("manager", .04999))
        self.assertNotIn(reminders.BH_TIERS, lines("manager", .05))
        for trigger in (C.Trigger.WORKER, C.Trigger.CRITIC):
            fired = lines("manager", .04999, trigger)
            self.assertIn(reminders.BH_BOARDS, fired)
            self.assertNotIn(reminders.BH_TIERS, fired)
            self.assertNotIn(reminders.BH_BOARDS, lines("manager", .05, trigger))
        snap.assignment_updates = 5
        self.assertIn(reminders.BH_BOARDS, lines("manager", .01))
        self.assertIn(reminders.CC_PATHS, lines("worker-1", .99))
        self.assertIn(reminders.CC_EVIDENCE, lines("critic-1", .99))
        self.assertIn(reminders.BH_RESULT, lines("worker-1", .09999))
        self.assertNotIn(reminders.BH_RESULT, lines("worker-1", .10))
        self.assertNotIn(reminders.BH_RESULT, lines("worker-1", .01, C.Trigger.USER_CHAT))
        snap.turns["worker-1"] = C.Turn("prev", "worker-1", status=C.TurnStatus.OK, text="w" * 2501)
        self.assertIn(reminders.BH_RESULT, lines("worker-1", .99))

    def test_rubric_updates_notify_and_never_leak_into_review(self):
        store = self.engine.store
        store.upsert_assignment("a", title="Build")
        store.propose_rubric("a", "- Original")
        store.approve_rubric("a", 1)
        store.propose_rubric("a", "- User changes", author=C.USER)
        self.step()
        notifications = [x for _, x in self.clis["manager"].sent]
        self.assertTrue(any("approved by user" in x for x in notifications))
        self.assertTrue(any("edited by user" in x and "User changes" in x and "added" in x for x in notifications))
        self.dispatch(review=True, critic_instructions="Inspect files")
        self.step()
        self.step(2)
        prompt = self.clis["critic-1"].sent[0][1]
        self.assertNotIn("User changes", prompt)
        self.assertNotIn("Original", prompt)

    def test_explicit_backup_order_and_skill_state_persist(self):
        a = self.snap.agents["worker-1"]
        self.engine.store.set_agent(a.id, choices=[a.choice, C.Choice("a", model_id="a"), C.Choice("b", model_id="b")])
        reply = self.cmd("SwitchModel", a.id, model="worker-1", backups=["b", "a", "b"], skills=[])
        self.assertTrue(reply["ok"], reply)
        self.engine.close()
        self.start(None)
        public = self.engine.dashboard_state()["agents"][a.id]
        self.assertEqual([c["model_id"] for c in public["choices"]], ["worker-1", "b", "a"])
        self.assertEqual(public["skills"], [])
        self.assertNotIn("pending_backups", public)

    def test_cancel_turn_preserves_running_job_and_next_input(self):
        cli = self.clis["worker-1"]
        cli.script(Reply("Working", jobs=["build"], after=100), "Next answer")
        self.cmd("Chat", "worker-1", text="Start")
        self.step()
        self.cmd("Chat", "worker-1", text="Keep this", delivery="send_next")
        result = self.cmd("CancelTurn", "worker-1")
        self.assertTrue(result["ok"], result)
        self.step()
        self.assertEqual(len(self.snap.running_jobs("worker-1")), 1)
        self.assertEqual(cli.sent[-1][1], "Keep this")
        self.assertFalse(self.clis["manager"].sent)

    def test_refused_stop_job_preserves_wakeup(self):
        cli = self.clis["worker-1"]
        cli.script(Reply("Live", jobs=["train"]))
        self.cmd("Chat", "worker-1", text="Start")
        self.step(2)
        job = self.snap.running_jobs("worker-1")[0]
        with patch.object(self.engine.adapters["worker-1"], "stop_job", return_value=False):
            self.assertFalse(self.cmd("StopJobCommand", job_id=job.id)["ok"])
        self.assertFalse(self.snap.jobs[job.id].stopped_by_user)

    def test_summary_callback_supersedes_fallback_only_for_its_turn(self):
        callbacks = []
        original = self.flash.summarize_in_background

        def capture(body, *, key, on_result):
            immediate, future = original(body, key=key)
            callbacks.append((on_result, future))
            return immediate, future

        self.flash.summarize_in_background = capture
        self.clis["manager"].script("First answer", "Second answer")
        self.cmd("Chat", text="Start")
        self.step(2)
        self.cmd("Chat", text="More")
        self.step(2)
        callbacks[0][0](callbacks[0][1].result(timeout=2))
        self.step()
        self.assertEqual(self.snap.turns["manager"].reply.split_summary.phrase, "Second answer")
        callbacks[1][0](callbacks[1][1].result(timeout=2))
        self.step()
        summary = self.engine.dashboard_state()["turns"]["manager"]["reply"]["split_summary"]
        self.assertEqual((summary["phrase"], summary["sentence"]), ("Checked", "Tests passed."))

    def test_steer_hook_claim_or_turn_end_fallback_exactly_once(self):
        cli = self.clis["worker-1"]
        cli.caps = replace(cli.caps, inserts_while_writing=True)
        cli.script(Reply("Busy", after=5), "Finished")
        self.cmd("Chat", "worker-1", text="Begin")
        self.step()
        accepted = self.cmd("Chat", "worker-1", text="Claimed", delivery="steer")["data"]["message_id"]
        self.assertTrue(self.snap.messages[accepted].insert_turn)
        cli.emit(C.Received, message_id=accepted, taken=True)
        self.step()
        self.assertEqual(self.snap.messages[accepted].receipt, "acknowledged")
        missed = self.cmd("Chat", "worker-1", text="Fallback", delivery="steer")["data"]["message_id"]
        self.step(6)
        self.assertEqual(self.snap.messages[missed].delivery_target, "send_next")
        self.step(2)
        self.assertEqual([body for _, body in cli.sent], ["Begin", "Fallback"])
        self.assertEqual(self.snap.messages[missed].receipt, "delivered")

    def test_direct_and_reviewed_dispatches_keep_separate_reports(self):
        self.clis["worker-1"].script("Reviewed result", "Plain result")
        self.clis["critic-1"].script("FAIL. Missing file in the output.")
        self.dispatch(review=True, critic_instructions="Check paths")
        self.dispatch()
        self.step()
        self.step(2)
        self.step(2)
        self.step(30)
        self.assertEqual(len(self.clis["critic-1"].sent), 1)
        self.assertFalse(self.snap.reviews)
        reports = [self.engine.message(mid).body for mid, _ in self.clis["manager"].sent]
        self.assertCountEqual(reports, ["Plain result", "=== Worker Response (worker-1) ===\nReviewed result\n\n"
                                        "=== Critic Review (critic-1) ===\nFAIL. Missing file in the output."])

    def test_async_compact_failure_keeps_session_open(self):
        cli = self.clis["manager"]
        cli.script(Reply("Heavy", context_usage_pct=75))
        self.cmd("Chat", text="Begin")
        self.step(2)
        self.assertEqual(self.engine.dashboard_state()["agents"]["manager"]["context_usage_pct"], 75)
        with patch.object(self.engine.adapters["manager"], "compact", return_value=True):
            self.step(1800)
            cli.emit(C.SessionChanged, change=C.SessionChange.COMPACT_FAILED, session_id=cli.session_id)
            self.step()
        self.assertTrue(self.snap.manager.proc)
        self.assertFalse(self.snap.manager.holds)
        self.assertFalse(self.snap.manager.session.post_compact_memory_pending)

    def test_mcp_token_revocation_and_pending_skill_resolution(self):
        cli = self.clis["manager"]
        self.cmd("Chat", text="Begin")
        self.step(2)
        host = self.engine._host
        token = cli.mounted_mcp["token"]
        ctx = host._authenticate("Bearer " + token)
        self.assertEqual(ctx.session_id, cli.session_id)
        self.cmd("ResetSession")
        self.assertIsNone(host._authenticate("Bearer " + token))
        self.engine.store.set_agent("manager", skills=["missing-active-skill"])
        self.cmd("Chat", text="Fresh")
        self.assertNotEqual(token, cli.mounted_mcp["token"])
        self.assertEqual(self.engine.dashboard_state()["agents"]["manager"]["unresolved_skills"],
                         ["missing-active-skill"])
        self.assertNotIn("## Stage summaries", cli.sent[-1][1])

    def test_fixer_and_advisor_send_message_only_to_manager(self):
        for name, role in (("fixer-1", C.Role.FIXER), ("advisor-1", C.Role.ADVISOR)):
            choice = C.Choice(name, model="local", model_id=name)
            self.clis[name] = MockCLI(self.clock, name)
            self.factories[name] = lambda cli=self.clis[name]: MockAdapter(self.clock, cli)
            self.engine.store.add_agent(
                C.Agent(name, role, display=name, choice=choice, choices=[choice], session_key=choice.session_key)
            )

        self.cmd("Chat", "fixer-1", text="Check health")
        self.cmd("Chat", "advisor-1", text="Advise team")
        self.step(2)

        host = self.engine._host
        fixer_spec = self.clis["fixer-1"].starts[0][0]
        advisor_spec = self.clis["advisor-1"].starts[0][0]

        for name, spec in (("fixer-1", fixer_spec), ("advisor-1", advisor_spec)):
            self.assertEqual(spec.mcp["url"], "memory://test/mcp")
            self.assertEqual(spec.choice.options["orch_mcp"], spec.mcp)
            self.assertIn('send_message(to="manager"', spec.system_prompt)
            # Reject other agents at MCP layer
            for forbidden in ("worker-1", "critic-1", "user", "fixer-1", "advisor-1"):
                res = host.call(spec, "send_message", to=forbidden, body="Unauthorized")
                self.assertTrue(res["isError"], f"{name} must not message {forbidden}")
            # Reject other agents at engine.handle_tool layer too
            with self.assertRaisesRegex(ValueError, "manager"):
                self.engine.handle_tool(name, "send_message", {"to": "worker-1", "body": "Direct bypass"})
            with self.assertRaisesRegex(ValueError, "unavailable"):
                self.engine.handle_tool(name, "ask", {"question": "No"})

        # Both succeed when messaging manager (explicit to and omitted to)
        r_fx = host.call(fixer_spec, "send_message", to="manager", body="Stale K2.7 job detected")
        r_ad = host.call(advisor_spec, "send_message", body="Prioritize milestone 2")
        self.assertFalse(r_fx["isError"])
        self.assertFalse(r_ad["isError"])
        self.step()
        self.step(2)

        # Zero messages went to worker-1 or critic-1
        self.assertFalse(self.clis["worker-1"].sent)
        self.assertFalse(self.clis["critic-1"].sent)
        # Manager received both with sender attribution
        mgr_received = [body for _, body in self.clis["manager"].sent]
        self.assertTrue(any("Stale K2.7 job detected" in m and "From " in m for m in mgr_received), mgr_received)
        self.assertTrue(any("Prioritize milestone 2" in m and "From " in m for m in mgr_received), mgr_received)

    def test_agent_alias_allows_reserved_and_numbered_names_without_hijacking_id(self):
        from orch.runtime import routing

        self.assertEqual(C.validate_agent_alias("critic-1"), "critic-1")
        self.assertEqual(C.validate_agent_alias("  Critic-1  "), "Critic-1")
        self.assertEqual(C.validate_agent_alias("worker-1"), "worker-1")
        self.assertEqual(C.validate_agent_alias("manager"), "manager")
        with self.assertRaises(ValueError):
            C.validate_agent_alias("x" * 65)

        # Setting critic-worker-1's alias to critic-1 works and resolves cleanly;
        # setting another agent's alias to worker-1 never hijacks exact ID match.
        self.engine.store.set_agent("critic-1", alias="worker-1")
        snap = self.engine.store.snapshot()
        self.assertEqual(snap.agents["critic-1"].alias, "worker-1")
        self.assertEqual(routing.resolve(snap, "manager", "worker-1"), ("worker-1", None))

        # Rename critic-1's alias to critic-2 (a numbered slot name) and resolve via alias
        self.engine.store.set_agent("critic-1", alias="critic-2")
        snap = self.engine.store.snapshot()
        self.assertEqual(routing.resolve(snap, "manager", "critic-2"), ("critic-1", None))
