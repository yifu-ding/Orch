"""Job explanations survive CLI refreshes/restarts and stay separate from shell commands."""
import unittest
import shlex

from rt_helpers import *
from orch.runtime import job_descriptions as D, reminders, texts
from orch.runtime.engine import Engine
from orch.runtime.adapters import claude as X
from test_rt_b_store import Base
from test_rt_h import Fixed
from test_rt_x1 import Feed, queued, init, echo, task_started, tool_done, result, j, A1


class TestDescriptions(unittest.TestCase):
    def test_explicit_command_comment_can_follow_preparation_commands(self):
        self.assertEqual(D.description("# job: 每 60 秒检查空闲卡，有容量就启动 Ours。\nssh gpu29 run"),
                         "每 60 秒检查空闲卡，有容量就启动 Ours。")
        self.assertEqual(D.description("#!/bin/bash\n# job: Train the model.\npython train.py"), "Train the model.")
        self.assertEqual(D.description("mkdir -p logs\n# job: Monitor progress.\npython watch.py"), "Monitor progress.")
        self.assertEqual(D.description("echo '# job: quoted text'"), "")
        self.assertEqual(D.description("# job: fallback\nrun", "  Actual\n purpose.  "), "Actual purpose.")

    def test_worker_prompt_and_existing_session_reminder_use_user_language(self):
        for goal, language in (("训练模型。", "Chinese"), ("Train the model.", "English")):
            s = snapshot(RunInfo(goal=goal))
            self.assertIn("one sentence in " + language, texts.system_prompt(s, "worker-1"))
            refs, given = reminders.lines(s, message("in", "worker-1"), Fixed(False))
            ref = next(r for r in refs if r.key == TextKey.REM_JOB_DESCRIPTION)
            self.assertIn("one sentence in " + language, texts.words(ref, s))
            self.assertEqual(given["job_description"], language)

    def test_legacy_job_loads_without_description(self):
        old = from_dict(Job, {"id": "worker-1/old", "command": "sleep 20"})
        self.assertEqual(old.description, "")

    def test_codex_shell_wrappers_preserve_the_workers_explanation(self):
        inner = '# job: 每120秒检查进度，完成或报错即结束。\npython watch.py'
        for shell in ('/bin/zsh -lc ', 'bash -c ', '/bin/sh -c '):
            self.assertEqual(D.description(shell + shlex.quote(inner)), '每120秒检查进度，完成或报错即结束。')
        self.assertEqual(D.description('echo ' + shlex.quote(inner)), '')
        self.assertEqual(D.description('/bin/zsh -lc "unterminated'), '')

    def test_job_rule_is_repeated_even_after_this_session_has_seen_it(self):
        s = snapshot(RunInfo(goal='训练模型。'))
        s.agents['worker-1'].session.given['job_description'] = 'Chinese'
        refs, _ = reminders.lines(s, message('again', 'worker-1'), Fixed(False))
        self.assertIn(TextKey.REM_JOB_DESCRIPTION, [r.key for r in refs])

    def test_annotation_command_checks_job_and_text_without_process_actions(self):
        s = snapshot(job("worker-1/j1"))
        command = DescribeJob(id="explain", job_id="worker-1/j1", description="训练 BF16 对照组。")
        actions = Engine._engine_command(None, command, s)
        self.assertEqual(actions, [SetJobDescription(command.job_id, command.description), CommandReply(command.id)])
        for invalid in (replace(command, job_id="missing"), replace(command, description="  "),
                        replace(command, description="x" * 601)):
            self.assertFalse(Engine._engine_command(None, invalid, s)[0].ok)


class TestStoreDescriptions(Base):
    def test_description_survives_refresh_manual_correction_and_restart(self):
        self.make()
        command = "# job: 每 120 秒检查训练步数，到 50 步或报错时结束。\nssh gpu29 check"
        self.fact(JobStarted, job=job("worker-1/j1", command=command))
        saved = self.s.jobs["worker-1/j1"]
        self.assertIn("120 秒", saved.description)
        self.assertEqual(saved.command, command)
        self.fact(JobsChecked, jobs=(job("worker-1/j1", command=command, description="stale label"),))
        self.assertIn("120 秒", self.s.jobs[saved.id].description)
        self.act(SetJobDescription(saved.id, "每两分钟检查进度；完成条件满足后通知 worker。"))
        self.reopen()
        self.assertEqual(self.s.jobs[saved.id].description, "每两分钟检查进度；完成条件满足后通知 worker。")
        self.assertEqual(self.s.jobs[saved.id].command, command)
        self.assertEqual(self.s.jobs[saved.id].state, JobState.RUNNING)

    def test_refresh_fills_a_legacy_jobs_missing_description(self):
        self.make(job("worker-1/j1", command="python train.py"))
        self.fact(JobsChecked, jobs=(job("worker-1/j1", description="训练 BF16 对照组。"),))
        self.assertEqual(self.s.jobs["worker-1/j1"].description, "训练 BF16 对照组。")


class TestClaudeDescription(Feed):
    def test_tool_description_is_kept_even_when_job_has_a_full_command(self):
        command = "ssh gpu29 python train.py"
        start = j(type="assistant", message={"content": [{"type": "tool_use", "id": "tool1", "name": "Bash",
                  "input": {"command": command, "description": "在 GPU1 上训练 BF16 对照组。", "run_in_background": True}}]})
        ad, events = self.read([queued(A1), init(), echo(A1), start, task_started("bg", "tool1", desc="CLI preview"),
                                tool_done("tool1"), result("Started")])
        job = next(e.job for e in events if isinstance(e, JobStarted))
        self.assertEqual(job.description, "在 GPU1 上训练 BF16 对照组。")
        self.assertEqual(job.command, command)
