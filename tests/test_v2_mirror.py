"""Offline Mirror tests with real temporary Git worktrees and authenticated in-memory MCP."""
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from orch.runtime import contracts as C, mirror
from orch.runtime.adapters.mock import FakeClock, MockAdapter, MockCLI, Reply
from orch.runtime.engine import Engine
from orch.runtime.mcp_server import build_client_config, tools_for_role
from orch.runtime.summarizer import FlashSummarizerService
from test_v2_routing_and_prompts import InMemoryHost, team


def git(root, *args):
    return subprocess.check_output(["git", "-C", str(root), "-c", "user.name=Test",
                                    "-c", "user.email=test@example.org", "-c", "core.hooksPath=/dev/null",
                                    *args], text=True).strip()


class Comparison(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        git(self.root, "init", "-q")
        (self.root / "file").write_text("original\n")
        git(self.root, "add", "file")
        git(self.root, "commit", "-qm", "fixture")
        self.head = git(self.root, "rev-parse", "HEAD")
        self.clock = FakeClock()
        self.seq = 0
        snap = team(self.root)
        self.run = Path(snap.run.run_dir)
        base = snap.agents["worker-1"]
        base.choice = C.Choice("mock", model_id="alpha", model="secret-alpha")
        base.choices = [base.choice, C.Choice("mock", model_id="beta", model="secret-beta")]
        base.session_key = base.choice.session_key
        self.flash = FlashSummarizerService(completion_fn=lambda *a: '{"phrase":"Done","sentence":"I checked."}')
        self.addCleanup(self.flash.close)
        clis = self.clis = {}

        class Adapter(MockAdapter):
            def start(self, spec, session):
                self.cli = clis.setdefault(spec.agent, MockCLI(self.clock, spec.agent))
                return super().start(spec, session)

            def reconnect(self, proc):
                self.cli = clis[proc.stream.rsplit("-", 1)[0]]
                return super().reconnect(proc)

        self.factories = {b: lambda: Adapter(self.clock) for b in ("manager", "mock", "critic-1")}
        self.start(snap)
        self.addCleanup(lambda: self.engine.close())

    def start(self, snap=None):
        self.engine = Engine(self.run, self.clock, self.factories, {"list_models": False},
                             mcp_host_factory=InMemoryHost, flash=self.flash)
        self.engine.start(snap)

    @property
    def snap(self):
        return self.engine.store.snapshot()

    @property
    def group(self):
        return self.snap.mirror_groups["mirror-1"]

    def step(self, seconds=0):
        self.clock.advance(seconds)
        self.engine.step()

    def cmd(self, kind, **fields):
        self.seq += 1
        cmd = C.from_dict(C.UserCommand, dict(type=kind, id=f"user-{self.seq}", at=self.clock.now(), **fields))
        return self.engine.submit(cmd)

    def arm(self, **fields):
        reply = self.cmd("MirrorActivate", base_worker="worker-1",
                         candidates=[{"model": "alpha", "effort": "high"}, {"model": "beta"}], **fields)
        self.assertTrue(reply["ok"], reply)
        self.assertEqual(reply["data"], {"mirror_id": "mirror-1", "worker_ids": ["worker-1", "worker-2"]})
        for name in self.snap.agents:
            self.clis.setdefault(name, MockCLI(self.clock, name))

    def send(self, to="worker-1", body="Build the result", **kw):
        return self.engine.handle_tool("manager", "send_message", dict(to=to, body=body, **kw))

    def choose(self, winner="worker-2"):
        return self.engine.handle_tool("manager", "select_mirror_winner",
                                       dict(mirror_id="mirror-1", winner=winner, reason="stronger evidence"))

    def tools(self, name):
        host = self.engine._host
        ctx = host._authenticate("Bearer " + self.clis[name].mounted_mcp["token"])
        _, result = host.dispatch_jsonrpc(ctx, {"jsonrpc": "2.0", "method": "tools/list", "id": 2})
        return [t["name"] for t in result["result"]["tools"]]

    def test_user_only_and_default_tools(self):
        self.cmd("Chat", agent="manager", text="Start")
        self.step(2)
        spec = self.clis["manager"].starts[-1][0]
        host = self.engine._host
        self.assertEqual(self.tools("manager"), ["send_message", "ask", "upsert_assignment", "propose_rubric"])
        for name in ("MirrorActivate", "mirror_activate", "activate_mirror", "select_mirror_winner",
                     "MirrorCancel", "MirrorDeleteCandidate"):
            self.assertTrue(host.call(spec, name)["isError"])
            with self.assertRaises(ValueError):
                self.engine.handle_tool("manager", name, {})
        self.assertFalse(self.snap.mirror_groups)
        self.assertEqual(len(tools_for_role(C.Role.MANAGER)), 4)
        cfg = build_client_config(backend="codex", url=host.url, token="offline")
        self.assertIn('mcp_servers.orch.tools.select_mirror_winner.approval_mode="approve"', cfg["toml_overrides"])

    def test_isolated_review_comparison_selection_retention_and_delete(self):
        store = self.engine.store
        store.upsert_assignment("a1", title="Build")
        store.propose_rubric("a1", "- Correct result\n  - Secret criterion")
        store.approve_rubric("a1", 1)
        store.propose_rubric("a1", "- Pending criterion")
        self.step()
        self.step(2)
        self.arm(assignment_id="a1", review_enabled=True)
        self.assertEqual(self.group.rounds_remaining, 1)
        self.assertEqual(len(set(self.group.critic_ids)), 2)
        skill = self.root / ".orch/skills/inspection/SKILL.md"
        skill.parent.mkdir(parents=True)
        skill.write_text("---\nname: inspection\ndescription: Inspect\n---\nRead it.")
        for wid, c in self.group.candidates.items():
            path = self.run / "mirrors/mirror-1" / wid
            self.assertEqual(c.worktree, str(path))
            self.assertEqual(self.root / c.worktree_rel, path)
            self.assertEqual(c.branch, f"orch/mirror/mirror-1/{wid}")
            self.assertEqual(git(path, "branch", "--show-current"), c.branch)
            self.assertEqual(c.base_commit, self.head)
            self.assertEqual(self.snap.critic_of(wid).id, c.critic_id)
            self.assertEqual(self.snap.agents[c.critic_id].cwd, str(path))
            self.clis[wid].script("result " + wid)
            self.clis[c.critic_id].script("findings " + wid)
        self.send(review=True, critic_instructions="Verify independently", skills=["inspection"])
        self.assertEqual(self.group.rounds_remaining, 0)
        self.assertEqual(self.group.status, "running")
        self.assertFalse(self.cmd("MirrorCancel", mirror_id="mirror-1")["ok"])
        with self.assertRaises(ValueError):
            self.choose()
        one, two = (Path(c.worktree) for c in self.group.candidates.values())
        self.assertEqual((two / "file").read_text(), "original\n")
        (one / "file").write_text("first\n")
        git(one, "commit", "-qam", "candidate")
        self.assertEqual((two / "file").read_text(), "original\n")
        (two / "file").write_text("second\n")
        (two / "report").write_text("figures")
        self.step(2)
        self.step(2)
        self.step(2)
        self.assertEqual(self.group.status, "awaiting_selection")
        self.assertEqual(self.clis["worker-1"].sent[0][1], self.clis["worker-2"].sent[0][1])
        inputs = []
        for wid, c in self.group.candidates.items():
            worker, critic = self.clis[wid], self.clis[c.critic_id]
            self.assertEqual(worker.starts[-1][0].cwd, c.worktree)
            self.assertEqual(critic.starts[-1][0].cwd, c.worktree)
            self.assertEqual(len(worker.sent), 1)
            self.assertEqual(len(critic.sent), 1)
            self.assertIn("inspection/SKILL.md", worker.sent[0][1])
            self.assertNotIn("criterion", worker.sent[0][1])
            self.assertNotIn("Verify independently", worker.sent[0][1])
            inputs.append(critic.sent[0][1])
            self.assertIn("Verify independently", inputs[-1])
            self.assertIn("Secret criterion", inputs[-1])
            self.assertNotIn("Pending criterion", inputs[-1])
            for token in ("alpha", "beta", "worker-1", "worker-2", "result worker"):
                self.assertNotIn(token, inputs[-1] + critic.starts[-1][0].system_prompt)
            self.assertEqual(c.head_commit, git(c.worktree, "rev-parse", "HEAD"))
            self.assertIn("file", c.changed_files)
            self.assertIn("changed", c.diff_stat)
        self.assertEqual(inputs[0], inputs[1])
        self.assertIn("report", self.group.candidates["worker-2"].changed_files)
        manager = self.clis["manager"]
        comparisons = [text for _, text in manager.sent if "select_mirror_winner" in text]
        self.assertEqual(len(comparisons), 1)
        for wid in self.group.worker_ids:
            self.assertIn("result " + wid, comparisons[0])
            self.assertIn("findings " + wid, comparisons[0])
        self.assertIn("select_mirror_winner", self.tools("manager"))
        self.assertEqual(self.tools("worker-2"), ["ask"])
        self.assertEqual(self.tools("critic-1"), ["ask"])
        call = self.engine._host.call
        args = dict(mirror_id="mirror-1", winner="worker-2", reason="stronger evidence")
        self.assertTrue(call(self.clis["worker-2"].starts[-1][0], "select_mirror_winner", **args)["isError"])
        spec = manager.starts[-1][0]
        self.assertTrue(call(spec, "select_mirror_winner", **args, extra=True)["isError"])
        self.assertTrue(call(spec, "select_mirror_winner", mirror_id="mirror-1", winner="other")["isError"])
        store.act("queue", [C.Send(C.Message("pending", "manager", "worker-1", "late"))])
        self.assertFalse(call(spec, "select_mirror_winner", **args)["isError"])
        self.assertEqual(len(self.tools("manager")), 4)
        self.assertEqual(self.snap.messages["pending"].drop, C.DropReason.WORKER_CLOSED)
        self.assertEqual(self.group.winner_id, "worker-2")
        self.assertEqual(self.group.selected_by, "manager")
        self.assertEqual(self.group.selection_reason, "stronger evidence")
        self.assertEqual(self.group.candidates["worker-1"].status, "retired")
        for name in ("worker-1", "critic-1"):
            self.assertEqual(self.snap.agents[name].lifecycle, C.Lifecycle.CLOSED)
            self.assertFalse(self.clis[name].alive)
        self.assertFalse(self.cmd("WorkerReopen", agent="worker-1")["ok"])
        self.assertFalse(self.cmd("WorkerDelete", agent="worker-1")["ok"])
        with self.assertRaises(ValueError):
            self.send()
        self.assertEqual(self.snap.agents["worker-2"].mirror_group, "")
        self.assertEqual(self.snap.agents["worker-2"].cwd, str(two))
        self.assertEqual(git(self.root, "rev-parse", "HEAD"), self.head)
        self.assertEqual((self.root / "file").read_text(), "original\n")
        self.assertFalse((self.root / "report").exists())
        self.assertEqual((one / "file").read_text(), "first\n")
        self.assertEqual((two / "file").read_text(), "second\n")
        self.send("worker-2", "Continue")
        self.step()
        self.step(2)
        self.assertEqual(len(self.clis["worker-2"].sent), 2)
        self.assertEqual(len(self.clis["worker-1"].sent), 1)
        self.engine.close()
        self.start()
        self.assertEqual(self.engine.dashboard_state()["mirror_groups"]["mirror-1"]["status"], "selected")
        self.assertFalse(self.cmd("MirrorDeleteCandidate", mirror_id="mirror-1", worker_id="worker-2")["ok"])
        self.assertTrue(self.cmd("MirrorDeleteCandidate", mirror_id="mirror-1", worker_id="worker-1")["ok"])
        c = self.group.candidates["worker-1"]
        self.assertEqual(c.status, "deleted")
        self.assertTrue(c.deleted_at)
        self.assertEqual(c.worker_output, "result worker-1")
        self.assertEqual(c.critic_output, "findings worker-1")
        self.assertEqual(self.group.selection_reason, "stronger evidence")
        self.assertFalse(one.exists())
        self.assertTrue(two.exists())
        self.assertFalse(git(self.root, "branch", "--list", c.branch))
        for name in ("worker-1", "critic-1"):
            self.assertEqual(self.snap.agents[name].lifecycle, C.Lifecycle.DELETED)
        self.assertFalse(self.cmd("WorkerRestore", agent="worker-1")["ok"])

    def test_questions_are_not_results_or_repeated_dispatches(self):
        self.arm(review_enabled=True)
        self.clis["worker-1"].script("Need input", "Built")
        self.clis["critic-1"].script("Need another answer", "PASS")
        self.send()
        self.step()
        self.step()
        ask = self.engine.handle_tool
        for _ in range(2):
            ask("worker-1", "ask", {"question": "Which file?", "options": ["A", "B"]}, call_id="same")
        self.step(2)
        self.assertEqual(len(self.snap.open_gates()), 1)
        self.assertEqual(len(self.clis["manager"].sent), 1)
        self.assertIn("Which file?", self.clis["manager"].sent[0][1])
        self.assertEqual(self.group.candidates["worker-1"].status, "running")
        self.assertFalse(self.clis["critic-1"].sent)
        self.send(body="Use B")
        self.step()
        self.step(2)
        self.step()
        self.assertEqual(self.group.candidates["worker-1"].status, "reviewing")
        ask("critic-1", "ask", {"question": "Check A?"})
        self.send("critic-1", "Check B")
        self.step(2)
        self.assertEqual(self.group.status, "running")
        self.step(2)
        self.assertEqual(self.group.status, "awaiting_selection")
        self.assertEqual(self.group.candidates["worker-1"].critic_output, "PASS")
        self.assertEqual(self.group.candidates["worker-1"].worker_output, "Built")
        self.assertEqual(len(self.clis["worker-1"].sent), 2)
        self.assertEqual(len(self.clis["critic-1"].sent), 2)
        self.assertEqual(len(self.clis["worker-2"].sent), 1)
        self.assertEqual(len(self.clis["critic-worker-2"].sent), 1)
        self.assertFalse(self.snap.open_gates())
        self.assertEqual(sum(m.trigger == C.Trigger.GATE_ANSWER for m in self.snap.messages.values()), 2)
        self.assertEqual(sum(bool(m.question_id) and m.recipient == "manager"
                             for m in self.snap.messages.values()), 2)

    def test_single_round_no_review_and_failure_recovery(self):
        self.arm()
        self.clis["worker-1"].script(Reply(error=C.ErrorClass.TRANSIENT, detail="unavailable"))
        self.clis["worker-2"].script("complete")
        self.send()
        self.step()
        self.step(2)
        self.assertEqual(self.group.status, "awaiting_selection")
        self.assertEqual(self.group.candidates["worker-1"].status, "failed")
        self.assertEqual(self.group.candidates["worker-1"].worker_output, "unavailable")
        self.assertFalse(self.clis["critic-1"].sent)
        self.assertFalse(self.snap.agents["worker-1"].retry)
        self.assertEqual(len(self.clis["manager"].sent), 1)
        with self.assertRaises(ValueError):
            self.send()
        self.step(2)
        self.engine.close()
        self.start()
        self.cmd("Chat", agent="manager", text="Compare")
        self.assertIn("select_mirror_winner", self.tools("manager"))
        self.choose()
        with self.assertRaises(ValueError):
            self.choose("worker-1")
        self.step(60)
        self.assertEqual(len(self.clis["worker-1"].sent), 1)
        self.assertFalse(self.clis["worker-1"].alive)
        self.assertEqual(len(self.clis["worker-2"].sent), 1)

    def test_late_review_with_job_and_restart(self):
        self.arm()
        self.clis["worker-2"].script(Reply("Started", jobs=["build"]))
        self.send(review=True, critic_instructions="Inspect evidence for secret-alpha and beta")
        self.step()
        self.step(2)
        self.assertEqual(self.group.candidates["worker-2"].status, "running")
        self.assertEqual(self.group.candidates["worker-1"].status, "reviewing")
        self.assertFalse(self.clis.get("critic-worker-2"))
        self.engine.close()
        self.start()
        self.clis["worker-2"].job_end("build", wake="Finished")
        self.step(2)
        self.step(2)
        self.assertEqual(self.group.status, "awaiting_selection")
        for cid in self.group.critic_ids:
            self.assertEqual(len(self.clis[cid].sent), 1)
            body = self.clis[cid].sent[0][1]
            self.assertIn("Inspect evidence", body)
            self.assertNotIn("alpha", body)
            self.assertNotIn("beta", body)
        self.assertEqual(len(self.clis["manager"].sent), 1)
        self.assertEqual(self.group.candidates["worker-2"].worker_output, "Finished")

    def test_cancel_and_fresh_archived_session(self):
        self.cmd("Chat", agent="worker-1", text="Prior conversation")
        self.assertFalse(self.cmd("MirrorActivate", base_worker="worker-1",
                                  candidates=[{"model": "alpha"}] * 2)["ok"])
        self.step(2)
        sid = self.snap.agents["worker-1"].session.session_id
        self.arm(review_enabled=True)
        a = self.snap.agents["worker-1"]
        self.assertIsNone(a.session)
        self.assertIsNone(a.proc)
        self.assertEqual(a.archived_sessions[-1].session_id, sid)
        self.cmd("Chat", agent="worker-1", text="Local question before dispatch")
        self.step(2)
        self.assertFalse(self.cmd("MirrorDeleteCandidate", mirror_id="mirror-1", worker_id="worker-2")["ok"])
        self.assertTrue(self.cmd("MirrorCancel", mirror_id="mirror-1")["ok"])
        self.assertEqual(self.group.status, "cancelled")
        self.assertEqual(self.group.candidates["worker-1"].status, "cancelled")
        self.assertEqual(self.group.candidates["worker-2"].status, "retired")
        self.assertEqual(self.snap.agents["worker-1"].cwd, str(self.root))
        self.assertEqual(self.snap.agents["critic-1"].cwd, str(self.root))
        for name in ("worker-2", "critic-worker-2"):
            self.assertEqual(self.snap.agents[name].lifecycle, C.Lifecycle.CLOSED)
        # Re-arming base_worker immediately after MirrorCancel succeeds cleanly
        rearm = self.cmd("MirrorActivate", base_worker="worker-1",
                         candidates=[{"model": "alpha"}, {"model": "beta"}])
        self.assertTrue(rearm["ok"], rearm)
        self.assertEqual(rearm["data"]["mirror_id"], "mirror-2")
        self.assertTrue(self.cmd("MirrorCancel", mirror_id="mirror-2")["ok"])
        self.send()
        self.step()
        self.step(2)
        self.assertEqual(self.clis["worker-1"].starts[-1][0].cwd, str(self.root))
        self.assertIsNone(self.clis["worker-1"].starts[-1][1])
        self.assertFalse(self.clis["worker-2"].sent)
        self.assertFalse(self.cmd("MirrorCancel", mirror_id="mirror-1")["ok"])

    def test_validation_before_side_effects_and_rollback(self):
        for candidates in ([], [{"model": "alpha"}], [{"model": "alpha"}] * 5,
                           [{"model": "alpha"}, {"model": "unknown"}],
                           [{"model": "alpha", "cwd": ".."}, {"model": "beta"}]):
            self.assertFalse(self.cmd("MirrorActivate", base_worker="worker-1", candidates=candidates)["ok"])
        with self.assertRaises(ValueError):
            C.from_dict(C.UserCommand, {"type": "MirrorActivate", "id": "bad", "candidates": ["bad"]})
        self.assertFalse(self.snap.mirror_groups)
        self.assertFalse((self.run / "mirrors").exists())
        git_impl = mirror._git

        def failing(root, *args):
            if args[:2] == ("worktree", "add") and args[3].endswith("worker-2"):
                raise ValueError("out of space")
            return git_impl(root, *args)

        with patch.object(mirror, "_git", failing):
            self.assertFalse(self.cmd("MirrorActivate", base_worker="worker-1",
                                      candidates=[{"model": "alpha"}] * 2)["ok"])
        self.assertFalse(self.snap.mirror_groups)
        self.assertFalse(git(self.root, "branch", "--list", "orch/mirror/*"))
        self.assertEqual(git(self.root, "worktree", "list", "--porcelain").count("worktree "), 1)

    def test_four_lanes_and_single_command_replay(self):
        cmd = C.MirrorActivate(id="activate", base_worker="worker-1", candidates=({"model": "alpha"},) * 4)
        first = self.engine.submit(cmd)
        self.assertTrue(first["ok"], first)
        self.assertEqual(self.engine.submit(cmd), first)
        self.assertEqual(len(self.snap.mirror_groups), 1)
        self.assertEqual(len(self.group.worker_ids), 4)
        with self.assertRaises(ValueError):
            self.send(skills=["does-not-exist"])
        self.assertEqual(self.group.rounds_remaining, 1)
        self.assertFalse(self.snap.messages)
        self.send()
        self.step()
        self.step(2)
        self.choose("worker-1")
        self.assertEqual([a.id for a in self.snap.workers], ["worker-1"])
        self.assertEqual(len(self.clis["manager"].sent), 1)
        for wid in self.group.worker_ids:
            self.assertEqual(len(self.clis[wid].sent), 1)
        self.assertEqual(git(self.root, "worktree", "list", "--porcelain").count("worktree "), 5)

    def test_identical_critic_configuration_and_approval_frozen_at_dispatch(self):
        path = self.root / ".orch/agents/critic-1/agent.yaml"
        path.parent.mkdir(parents=True)
        path.write_text("backend: critic-1\nbackend_options:\n  executable: special-reviewer\n")
        store = self.engine.store
        store.upsert_assignment("a1", title="Check")
        store.propose_rubric("a1", "- At dispatch")
        store.approve_rubric("a1", 1)
        self.arm(assignment_id="a1", review_enabled=True)
        self.clis["worker-2"].script(Reply("Done", after=8))
        self.send()
        self.step()
        self.step(2)
        store.propose_rubric("a1", "- After dispatch")
        store.approve_rubric("a1", 2)
        self.step(7)
        self.step(2)
        for cid in self.group.critic_ids:
            spec = self.clis[cid].starts[-1][0]
            self.assertEqual(spec.choice.options["executable"], "special-reviewer")
            self.assertIn("At dispatch", self.clis[cid].sent[0][1])
            self.assertNotIn("After dispatch", self.clis[cid].sent[0][1])
        self.assertFalse((path.parent.parent / "critic-worker-2").exists())
        self.assertEqual(self.group.status, "awaiting_selection")

    def test_crash_does_not_schedule_a_second_attempt(self):
        self.arm()
        self.clis["worker-1"].script(Reply(exit=1))
        self.send()
        self.step()
        self.step(2)
        self.assertEqual(self.group.candidates["worker-1"].status, "failed")
        self.engine.close()
        self.start()
        self.step(60)
        self.assertFalse(self.snap.agents["worker-1"].retry)
        self.assertEqual(len(self.clis["worker-1"].sent), 1)
        self.assertEqual(len(self.clis["manager"].sent), 1)

    def test_another_round_requires_new_user_activation(self):
        self.arm(review_enabled=True)
        self.send()
        self.step()
        self.step(2)
        self.step(2)
        self.choose()
        first = self.group
        prior = self.snap.agents["worker-2"].session
        second = self.cmd("MirrorActivate", base_worker="worker-2", review_enabled=True,
                          candidates=[{"model": "beta"}, {"model": "alpha"}])
        self.assertTrue(second["ok"], second)
        self.assertEqual(second["data"]["worker_ids"], ["worker-2", "worker-3"])
        self.assertIn(prior, self.snap.agents["worker-2"].archived_sessions)
        self.send("worker-2", "Next comparison")
        self.step()
        self.step(2)
        self.step(2)
        self.assertEqual(self.snap.mirror_groups["mirror-2"].status, "awaiting_selection")
        self.assertEqual(self.group, first)
        self.assertEqual(len(self.clis["worker-1"].sent), 1)
        self.assertEqual(len(self.clis["worker-2"].sent), 2)
        self.assertEqual(len(self.clis["worker-3"].sent), 1)
        self.assertIsNone(self.clis["worker-2"].starts[-1][1])

    def test_sibling_critic_can_receive_an_answer_by_its_wire_id(self):
        self.arm(review_enabled=True)
        cid = self.group.candidates["worker-2"].critic_id
        self.clis[cid].script("Need a decision", "Verified")
        self.send()
        self.step()
        self.step(2)
        self.step()
        self.engine.handle_tool(cid, "ask", {"question": "Check both files?"})
        self.step(2)
        self.send(cid, "Yes")
        self.step()
        self.step(2)
        self.assertEqual(self.group.candidates["worker-2"].critic_output, "Verified")
        self.assertEqual(len(self.clis["critic-1"].sent), 1)
        self.assertEqual(self.group.status, "awaiting_selection")

    def test_followup_stays_on_its_own_route(self):
        self.arm()
        self.clis["worker-2"].script(Reply("slow", after=20))
        self.send()
        self.step()
        self.step(2)
        self.send(body="One separate note")
        self.step()
        self.step(2)
        self.assertEqual(len(self.clis["worker-1"].sent), 2)
        self.assertEqual(len(self.clis["worker-2"].sent), 1)
        self.assertEqual(self.group.candidates["worker-1"].worker_output, "Done.")
        self.assertEqual(self.group.rounds_remaining, 0)
        self.step(20)
        self.assertEqual(self.group.status, "awaiting_selection")
