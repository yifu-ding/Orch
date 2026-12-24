"""Package H: prompts, message texts, reminders. Pure; no CLI, no network."""
from __future__ import annotations

import random
from pathlib import Path
import re

from rt_helpers import *
from orch.runtime import reminders, texts
from orch.runtime.contracts import TEXT_VALUES, GoldenBoard
from orch.runtime.reminders import PROMPTS

# what an agent must never read; "orch" alone, as `.orch/` is a folder of the project
NEVER = {  # docs/pairs.md: both see their task's rubric, neither the golden board, the milestones or the others
    "critic": r"\bmanager|\bmilestone|\bscore\b|(?<!\.)\borch\b|\bupper|\bverifier|\bgolden|\bworker-?2|other workers?",
    "worker-1": r"\bmanager|\bmilestone|\bscore\b|(?<!\.)\borch\b|\bcritic|\bgolden|\bchecklist|\bworker-?2|"
                r"other workers?|\bverifier",
}
REMOVED = r"verdict|wait-job|<to\b|<workers|urgent|additive|blocking=|preference\.md|review file|step board|<plan>|" \
          r"<checklist>|CONTINUE\b|pipeline|controller"
VALUES = {
    "worker": "worker-1", "agent": "worker-1", "by": "critic", "monitor": "monitor", "sender": "critic",
    "jobs": ["train.py"], "available": ["worker-1"], "label": "<message>", "problem": "unclosed", "why": "billing",
    "assignment": "Check the labels", "question": "Done?", "to": "worker-9", "turns_dir": "/run/rounds", "since": T0,
    "latest": "r003-t01-manager", "goal": "Build it.", "milestone": "m1",
    "title": "Data", "text": "The data is clean.", "checklist_path": "/run/c.md", "rubric_path": "/run/rubric-1.md", "last_title": "Setup", "attempt": 1,
    "attempts": 3, "rubric": ["Correct"], "checklist": ["- [x] Labels checked"], "decide_again": "",
    "answers": [{"kind": "question", "question": "A or B?", "answer": "A"}], "unsent": [], "path": "/run/golden.md",
    "job": "train.py", "minutes": 40, "status": "writing", "live_file": "/run/live.md", "items": ["- [ ] Labels checked"],
    "health": "quiet", "request": "", "open_report": False, "idle_since": T0 - 720, "workers": ["worker-1", "worker-2"],
    "chars": 9000, "limit": 8000, "words": ["boss"], "gates": ["question (A or B?)"], "rules": ["Be brief."],
    "milestones": ["1. Data"], "score": 4.5, "pass_score": 4.8, "rounds": 5000, "choices": ["opus", "gpt"], "choice": "opus",
    "new_session": True, "files": ["a.yaml"], "milestone_change": False, "approved_plan": False, "full": "",
    "critic": "critic", "pair": {}, "message_id": "x1",
}
TO_WORKER = ("job_wakeup", "job_lost", "retry_continue", "restart_continue", "message_again", "session_return",
             "session_fresh", "handover_write", "handover_instruction")
TO_CRITIC = ("label_returned", "rem_discussion", "rem_discussion_over") + TO_WORKER  # what a critic can be sent
BOARD = GoldenBoard("/run/golden.md", "d1", chars=100)


def values(key: TextKey) -> dict:
    out = {n: VALUES[n] for n in TEXT_VALUES[key]}
    if key == TextKey.JOB_WAKEUP:
        out["jobs"] = [{"job": "train.py", "exit_code": 1}]
    if key == TextKey.MILESTONE_CHANGE_REQUEST:
        out["milestones"] = [{"id": "m1", "title": "Data", "text": "Clean.", "status": "current"}]
    return out


class Fixed:
    """A random source that always (or never) picks."""

    def __init__(self, on: bool):
        self.on = on

    def random(self) -> float:
        return 0.0 if self.on else 0.999

    def sample(self, xs, n):
        return list(xs)[:n]


def keys(snap, msg, on=False, pairs=False):
    """The reminder keys; the manager's status rows only with pairs=True."""
    refs, given = reminders.lines(snap, msg, Fixed(on))
    got = [str(r.key) for r in refs]
    if snap.agents[msg.recipient].role == Role.MANAGER and not pairs:
        got = [k for k in got if k != "rem_worker_line"]
    return got, given


def give(snap, agent_id, **given):
    snap.agents[agent_id].session.given.update(given)
    return snap


def seen_all(snap):
    pool = ",".join(w.id for w in snap.workers)
    roster = reminders.team_roster(snap)
    give(snap, "critic", workers=pool, golden=snap.golden.digest, checklist=snap.checklist.path)
    return give(snap, "manager", workers=pool, golden=snap.golden.digest, checklist=snap.checklist.path, team_roster=roster)


class TestTexts(unittest.TestCase):
    def test_PRM_1_every_key_renders_with_its_values_and_leaves_no_placeholder(self):
        for key in TextKey:
            for reader in (USER, "manager", "critic", "worker-1"):
                t = texts._Text(snapshot(workers=2), C.TextRef(key, values(key)), reader, "The body.")
                out = texts._compose(t)
                self.assertTrue(out, key)
                self.assertNotRegex(out, r"\{[a-z_]+\}|None|TextKey|Problem\.", f"{key} to {reader}")
                self.assertIn("The body.", out, key)

    def test_PRM_1_each_text_uses_the_values_that_carry_content(self):
        free = {"agent", "attempts", "state_file", "turns_dir", "latest", "since", "available", "milestone",
                "decide_again", "unsent", "request", "open_report", "idle_since", "new_session", "jobs", "workers",
                "last_title", "score", "approved_plan", "pair", "message_id"}  # pair: in test_apply_lists_every_pair
        for key in TextKey:
            if key in (TextKey.COMMAND_REFUSED, TextKey.HANDOVER_WRITE):
                continue
            for name in set(TEXT_VALUES[key]) - free:
                v = values(key)
                one = texts.words(C.TextRef(key, v), snapshot())
                other = {"problem": "empty", "why": "frozen", "health": "stopped", "status": "idle", "sender": "worker-1",
                         "worker": "worker-2", "by": "manager", "monitor": "worker-2", "minutes": 77}.get(name)
                v[name] = other or (["x1"] if isinstance(v[name], list) and not isinstance(v[name][0], dict) else
                                    [{**v[name][0], "answer": "B", "title": "Zzz"}] if isinstance(v[name], list) else 1234)
                if key == TextKey.MONITOR_CHECK and name == "status":
                    v[name] = "waiting_job"
                if name == "why" and key in (TextKey.HANDOVER_REQUEST_CRITIC, TextKey.HANDOVER_REQUEST_MANAGER):
                    v[name] = "session_lost"  # the reason itself is not named; only a lost session reads differently
                self.assertNotEqual(one, texts.words(C.TextRef(key, v), snapshot()), f"{key}: {name}")

    def test_PRM_1_critic_texts_name_nothing_above_it(self):
        for k in TO_CRITIC:
            t = texts._Text(snapshot(workers=2), C.TextRef(TextKey(k), values(TextKey(k))), "critic", "Body.")
            self.assertNotRegex(texts._compose(t).lower(), NEVER["critic"], k)
    def test_WRK_7_worker_texts_name_no_one(self):
        for k in TO_WORKER:
            t = texts._Text(snapshot(workers=2), C.TextRef(TextKey(k), values(TextKey(k))), "worker-1", "Body.")
            self.assertNotRegex(texts._compose(t).lower(), NEVER["worker-1"], k)

    def test_LAB_5_a_broken_label_passed_on_names_its_sender_to_the_manager(self):
        ref = C.TextRef(TextKey.LABEL_BROKEN_PASSED, {"sender": "critic", "label": "<done/>", "problem": "removed"})
        self.assertIn("From critic", texts._compose(texts._Text(snapshot(), ref, "manager", "Do it.")))
    def test_a_body_is_passed_on_untouched_also_with_braces(self):
        m = message("x1", "critic", "worker-1", "Set {worker} and {{x}}.", key=TextKey.WORKER_FINAL,
                    values={"worker": "worker-1"})
        self.assertIn("Set {worker} and {{x}}.", texts.render(snapshot(), m).text)
        m = message("x1", "worker-1", "critic", "Do {this}.")
        self.assertTrue(texts.render(snapshot(), m).text.startswith("Do {this}."))

    def test_JOB_3_intermediate_reply_is_marked(self):
        m = message("x1", "manager", "worker-1", "Started.", key=TextKey.WORKER_INTERMEDIATE,
                    values={"worker": "worker-1", "jobs": ["train.py"], "full": ""})
        out = texts.render(snapshot(), m).text
        self.assertTrue(out.startswith("Job still running: worker-1's job is still running (`train.py`), so this is not "
                                        "ready for review."), out)
        self.assertNotIn("rem_job_update", keys(snapshot(), m, on=True)[0])

    def test_pairs_a_cut_report_names_the_whole_reply(self):
        m = message("x1", "manager", "worker-1", "Start of it.", key=TextKey.WORKER_FINAL,
                    values={"worker": "worker-1", "full": "/run/rounds/r001/t02-worker-1.output.md"})
        out = texts.render(snapshot(), m).text
        self.assertTrue(out.startswith("From worker-1 (cut; the whole reply is in "
                                       "`/run/rounds/r001/t02-worker-1.output.md`):\n\nStart of it."), out)
        m = message("x2", "manager", "critic", "Verdict: PASS", key=TextKey.CRITIC_REPORT,
                    values={"critic": "critic", "full": ""})
        self.assertTrue(texts.render(snapshot(), m).text.startswith("Review from critic-1:\n\nVerdict: PASS"))

    def test_worker_question_does_not_imply_readiness_for_review(self):
        question = message("ask", "manager", "worker-1", "Which file should I use?", key=TextKey.WORKER_FINAL,
                           values={"worker": "worker-1"})
        self.assertIn("If the work is ready for review", texts.render(snapshot(), question).text)
    def test_REC_10_monitor_report_gives_the_status_once(self):
        out = texts._compose(texts._Text(snapshot(), C.TextRef(TextKey.MONITOR_REPORT, {
            "worker": "worker-1", "health": "off_track", "minutes": 9}), "critic", "off-track\nIt edits the docs."))
        self.assertEqual(out, "The monitor checked worker-1's run, 9 minutes in, and finds it off track. What it saw:\n\n"
                              "It edits the docs.")

    def test_MS_6_an_accept_below_the_agreed_score_goes_back(self):
        out = texts.words(C.TextRef(TextKey.REVIEW_SCORE_LOW, {"milestone": "m1", "score": 3.5, "pass_score": 4.0}),
                          snapshot())
        self.assertEqual(out, "Your score of 3.5 out of 5 is below the pass score of 4.0, so the milestone is not "
                              "accepted. Write the workers what to fix.")

    def test_SIL_3_silence_check(self):
        out = texts.words(C.TextRef(TextKey.SILENCE_CHECK, {}), snapshot())
        for part in ("Find out why", "the state of the agents and their jobs", "write the workers", "Ask me only",
                     "<pause>what I need to do</pause>"):
            self.assertIn(part, out)


    def test_REC_10_the_monitor_sees_the_live_file_and_no_checklist(self):
        snap = snapshot(agent("monitor"))
        m = message("x1", "monitor", key=TextKey.MONITOR_CHECK, values=values(TextKey.MONITOR_CHECK), body="")
        out = texts.render(snap, m)
        self.assertIn("`/run/live.md`", out.text)
        self.assertNotIn("checklist", out.text.lower())
        self.assertNotIn("system-reminder", out.text)

    def test_SES_4_the_critic_and_workers_are_not_sent_into_others_turns(self):
        ref = C.TextRef(TextKey.SESSION_RETURN, {"turns_dir": "/run/rounds", "since": T0})
        self.assertIn("/run/rounds/**/t*-manager.*.md", texts._compose(texts._Text(snapshot(), ref, "manager")))
        for who in ("critic", "worker-1"):  # told what happened, never pointed into Orch's run folder
            out = texts._compose(texts._Text(snapshot(), ref, who))
            self.assertNotIn("/run", out)
            self.assertIn("another conversation of yours", out)


class TestPrompts(unittest.TestCase):
    def prompts(self, **kw):
        snap = snapshot(agent("monitor"), BOARD, workers=2, **kw)
        return {i: texts.system_prompt(snap, i) for i in ("manager", "critic", "worker-1", "monitor")}

    def test_PRM_1_shorter_than_before_and_without_removed_controls(self):
        p = self.prompts()
        self.assertLess(len(p["critic"]), 12500 * 0.6)
        self.assertLess(len(p["manager"]), 3200)
        for who, text in p.items():
            self.assertNotRegex(text, r"\{[a-z_]+\}", who)
            self.assertNotRegex(text, REMOVED.replace("verdict|", ""), who)
            self.assertNotRegex(text, r"NIW|authors|rebuttal|ICLR", who)
            lines = [x.strip() for x in text.splitlines() if len(x.strip()) > 30]
            self.assertEqual(len(lines), len(set(lines)), who)
    def test_LAB_1_2_3_labels_per_role(self):
        p = self.prompts()
        names = lambda t: set(re.findall(r"<([a-z-]+)(?=[ >/])", t))  # noqa: E731
        self.assertEqual(names(p["critic"]), set())
        self.assertEqual(names(p["manager"]), {"message", "question", "pause", "decision", "summary"})
        self.assertEqual(names(p["worker-1"]), set())
    def test_labels_are_not_shown_inside_code_where_they_would_not_be_read(self):
        for text in self.prompts().values():
            self.assertNotRegex(text, r"`<(?:message|silent|question)")

    def test_PRM_5_WRK_7_who_knows_whom(self):
        p = self.prompts()
        self.assertNotRegex(p["critic"].lower(), NEVER["critic"])
        self.assertNotRegex(p["worker-1"].lower(), NEVER["worker-1"])
        self.assertIn("/run/golden.md", p["manager"])
        self.assertNotIn("/run/golden.md", p["critic"])  # the board is the manager's alone
        self.assertIn("golden board", p["manager"].lower())
        self.assertIn("rubric", p["worker-1"])
        self.assertIn("rubric", p["critic"])
    def test_WRK_9_10_11_rules_are_in_the_prompts(self):
        p = self.prompts()
        self.assertIn("one at a time per worker", p["manager"])
        self.assertIn("Never pass on the worker's", p["manager"])  # the critic judges the files
        self.assertIn("never write to each other", p["manager"])
        self.assertIn("Don't ask me to change or soften a rubric", p["manager"])
        self.assertIn("at most five lines", p["worker-1"])
        self.assertIn("Never change the project's files", p["critic"])
        self.assertIn("Verdict: PASS", p["critic"])
        self.assertRegex(p["worker-1"], r"ask me in plain text and end your turn. Don't guess")
        self.assertIn("Never use nohup", p["worker-1"])
        self.assertIn("How to write", p["worker-1"])
        self.assertLess(len(p["worker-1"]), 2500)  # a worker gets little system prompt
    def test_MS_7_PRM_8(self):
        p = self.prompts()
        self.assertIn("task board", p["manager"])
        self.assertIn("During the day, ask me to confirm", p["manager"])
        self.assertIn("In night mode, choose the rubric and proceed.", p["manager"])
        self.assertIn("every requested item passes", p["critic"])
        self.assertIn("at most 3 lines", p["monitor"])
    def test_JOB_1_one_line_for_the_backend_of_the_worker(self):
        marks = {"claude": "run_in_background: true`.", "qoder": "up to 7200000", "qwen": "is_background: true",
                 "agy": "WaitMsBeforeAsync: 0", "codex": "yield_time_ms", "opencode": "`background: true`"}
        for backend in marks:
            p = texts.system_prompt(snapshot(agent("worker-1", choice=C.Choice(backend=backend))), "worker-1")
            self.assertIn("nohup, setsid, a trailing &", p)
            self.assertEqual([b for b, m in marks.items() if m in p], [backend])
        p = texts.system_prompt(snapshot(agent("worker-1", choice=C.Choice(backend="command"))), "worker-1")
        self.assertIn("background option", p)

    def test_a_projects_writing_rules_end_three_prompts_and_are_read_each_time(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / ".orch").mkdir()
            rules = Path(d) / ".orch" / "writing.md"
            rules.write_text("<!-- note -->\n- Tables have units in the header.", encoding="utf-8")
            snap = snapshot(agent("monitor"), run=C.RunInfo(workspace=d))
            for who in ("manager", "critic", "worker-1"):
                p = texts.system_prompt(snap, who)
                self.assertTrue(p.rstrip().endswith("This project's writing rules\n\n- Tables have units in the header."), who)
                self.assertNotIn("note -->", p)
            self.assertNotIn("units in the header", texts.system_prompt(snap, "monitor"))
            rules.write_text("- Cite every number.", encoding="utf-8")
            self.assertIn("Cite every number.", texts.system_prompt(snap, "critic"))
            snap.settings.writing = "off"
            self.assertNotIn("writing rules", texts.system_prompt(snap, "critic").split("How to write")[1])
            other = Path(d) / "paper-rules.md"
            other.write_text("- One claim per sentence.", encoding="utf-8")
            snap.settings.writing = str(other)
            self.assertIn("One claim per sentence.", texts.system_prompt(snap, "manager"))
        self.assertNotIn("This project's writing rules", texts.system_prompt(snapshot(), "manager"))

    def test_the_manager_addresses_workers_and_critics_by_id(self):
        snap = snapshot(agent("critic", display="Mira"), workers=1)
        out = texts.render(snap, message("x1", "manager", key=TextKey.DISCUSSION_APPLY,
                                         values={"request": ""})).text
        self.assertIn("worker-1: ", out)
        self.assertIn("| critic-1: idle", out)
        p = texts.system_prompt(snap, "manager")
        self.assertIn('<message to="worker-1">', p)
    def test_PRM_7_research_rules_are_an_asset_and_in_no_prompt(self):
        rules = (ROOT / "assets" / "research-rules.md").read_text(encoding="utf-8")
        self.assertEqual(len(re.findall(r"(?m)^- ", rules)), 10)
        for text in self.prompts().values():
            self.assertNotIn("Purpose first", text)

    def test_PRM_2_PRM_6_prompts_come_only_from_orch(self):
        self.assertTrue((PROMPTS / "protocol" / "critic.md").exists())
        self.assertTrue(all("preference.md" not in f.read_text(encoding="utf-8") for f in PROMPTS.rglob("*.md")))


class TestReview(unittest.TestCase):
    def test_GATE_4_approval_gates_say_approved_or_not_without_quoting_the_reply(self):
        out = texts.words(C.TextRef(TextKey.GATE_ANSWERS, {"answers": [
            {"kind": "plan", "question": "1. Data\n2. Model", "answer": "", "approve": True},
            {"kind": "milestone", "question": "long reply", "answer": "More tests.", "approve": False},
            {"kind": "pause", "question": "Stop?", "answer": "", "approve": None}], "unsent": [], "decide_again": ""}),
            snapshot())
        self.assertIn("- The plan: approved", out)
        self.assertIn("- The milestone: not approved: More tests.", out)
        self.assertIn("- The pause (“Stop?”): done", out)
        self.assertNotIn("long reply", out)

    def test_MS_10_dropped_milestones_are_left_out_and_a_new_rubric_asked_for(self):
        out = texts.words(C.TextRef(TextKey.MILESTONE_CHANGE_REQUEST, {"milestones": [
            {"id": "m1", "title": "Data", "text": "Clean.", "status": "current"},
            {"id": "m2", "title": "Old", "text": "", "status": "dropped"}]}), snapshot())
        self.assertIn("1. [m1] Data — Clean. (current)", out)
        self.assertNotIn("Old", out)
        self.assertIn("add its new <rubric>", out)

    def test_WRK_failed_and_stopped_workers_keep_a_line(self):
        snap = seen_all(snapshot(agent("worker-1", status="failed"), agent("worker-2"), workers=2))
        snap.agents["worker-2"].stopped_by_user = True
        refs, _ = reminders.lines(snap, message("x1", "manager", key=TextKey.DISCUSSION_APPLY), Fixed(False))
        out = texts.reminder(snap, "manager", refs)
        self.assertIn("worker-1: failed", out)
        self.assertIn("worker-2: stopped", out)
    def test_PRM_9_the_manager_is_told_the_checklist_once(self):
        snap = snapshot()
        snap.checklist.path = "/run/checklist-2.md"
        refs, given = reminders.lines(snap, message("x1", "manager"), Fixed(False))
        self.assertIn("Your task board, with each task's rubric, is `/run/checklist-2.md`.",
                      texts.reminder(snap, "manager", refs))
        give(snap, "manager", **given)
        self.assertNotIn("rem_checklist", keys(snap, message("x2", "manager"))[0])

    def test_discussion_apply_asks_the_critic_for_a_plain_summary(self):
        snap = snapshot(C.Discussion("critic", T0))
        out = texts.render(snap, message("x1", "critic", key=TextKey.DISCUSSION_APPLY, values={"request": "Include the deadline."})).text
        self.assertIn("one plain-text reply", out)
        self.assertIn("Include the deadline.", out)
        self.assertNotIn("Write to the others", out)

    def test_plan_and_rubric_approval_wording_tracks_runtime_settings(self):
        for night in (False, True):
            for approve_plan in (False, True):
                with self.subTest(night=night, approve_plan=approve_plan):
                    snap = snapshot(night=night, settings=C.Settings(approve_plan=approve_plan))
                    plan = texts.words(C.TextRef(TextKey.PLAN_REQUEST, {"goal": "Build it."}), snap)
                    self.assertEqual("once I approve" in plan, approve_plan and not night)
                    self.assertEqual("starts automatically" in plan, not approve_plan or night)
                    start = texts.words(C.TextRef(TextKey.MILESTONE_START, values(TextKey.MILESTONE_START)), snap)
                    self.assertEqual("Ask me to confirm" in start, not night)
                    self.assertEqual("assign the work now" in start, night)


class TestReminders(unittest.TestCase):
    def test_status_board_explains_outstanding_reports(self):
        for sender in ("worker-1", "critic"):
            report = message("x123", "manager", sender, "Both pages passed.\n\nMore details.", turn=f"r057-t05-{sender}")
            snap = snapshot(agent(sender, open_report=report.id), report)
            status = reminders.team_status(snap)
            self.assertIn("No direct reply from the manager since this report. Report excerpt: Both pages passed.", status)
            self.assertIn(f"[Full report](<rounds/r057/t05-{sender}.output.md>)", status)
            self.assertNotIn("x123", status)
            del snap.messages[report.id]
            self.assertIn("No direct reply from the manager since this report.", reminders.team_status(snap))

    def test_apply_lists_every_pair(self):
        snap = seen_all(snapshot(
            agent("worker-1", idle_since=T0 - 720, open_report="x9", assignment=C.Assignment("m", "Check the labels.")),
            agent("worker-2", status="waiting_job"), job("worker-2/j1"), BOARD, workers=2))
        refs, given = reminders.lines(snap, message("x1", "manager", key=TextKey.DISCUSSION_APPLY), Fixed(False))
        self.assertEqual(given, {"discussion": ""})
        self.assertEqual(texts.reminder(snap, "manager", refs), "\n".join([
            "<system-reminder>",
            "2 workers: worker-1, worker-2.",
            "worker-1: idle for 12 min; assigned: Check the labels; you have not written to it since its last report"
            " | critic-1: idle",
            "worker-2: waiting for a job (`train.py`); nothing assigned yet",
            "</system-reminder>"]))

    def test_pairs_a_critic_gets_no_team_lines(self):
        snap = snapshot(BOARD, workers=2)
        for key in (None, TextKey.HANDOVER_INSTRUCTION):
            m = message("x1", "critic", key=key, values=values(key) if key else {})
            got, _ = keys(snap, m, True)
            self.assertEqual([k for k in got if k != "rem_writing"], [])
    def test_handoffs_only_show_the_reporting_pair(self):
        snap = snapshot(agent("critic-worker-2"), workers=2)
        for sender, key in [("worker-2", TextKey.WORKER_FINAL), ("critic-worker-2", TextKey.CRITIC_REPORT)]:
            m = message("x1", "manager", sender, key=key, values=values(key))
            refs, _ = reminders.lines(snap, m, Fixed(False))
            pairs = [r.values for r in refs if r.key == TextKey.REM_WORKER_LINE]
            self.assertEqual([(p["worker"], p["pair"]["id"]) for p in pairs], [("worker-2", "critic-worker-2")])

    def test_discussion_links_status_only_on_entry(self):
        snap = seen_all(snapshot(C.Discussion("manager", T0), workers=2))
        chat = message("chat", "manager")
        got, given = keys(snap, chat, on=True, pairs=True)
        self.assertIn("rem_team_status", got)
        self.assertFalse({"rem_worker_line", "rem_workers", "rem_unwatched", "rem_job_update"} & set(got))
        give(snap, "manager", **given)
        self.assertNotIn("rem_team_status", keys(snap, chat, on=True)[0])
        snap.agents["worker-2"].stopped_by_user = True
        got, _ = keys(snap, chat, pairs=True)
        self.assertEqual(got, [])
        self.assertNotIn("<system-reminder>", texts.render(snap, chat).text)

    def test_the_report_in_this_message_is_not_called_unanswered(self):
        snap = snapshot(agent("worker-1", open_report="x1"))
        m = message("x1", "manager", "worker-1", key=TextKey.WORKER_FINAL, values={"worker": "worker-1"})
        self.assertNotIn("since its last report", texts.render(snap, m).text)

    def test_team_roster_change_reminds_manager_to_check_status_board(self):
        snap = seen_all(snapshot(BOARD, workers=2))
        self.assertEqual(keys(snap, message("x1", "manager"))[0], [])
        # Deleting worker-1 and replacing it with worker-3 in slot "worker-1" changes internal id -> reminder fires.
        snap.agents["worker-1"].lifecycle = C.Lifecycle.DELETED
        snap.agents["worker-3"] = agent("worker-3", display="worker-1")
        refs, given = reminders.lines(snap, message("x2", "manager"), Fixed(False))
        self.assertEqual([r.key for r in refs], [TextKey.REM_TEAM_STATUS])
        self.assertIn("Team changed. See team status:", texts.reminder(snap, "manager", refs))
        give(snap, "manager", **given)
        self.assertEqual(keys(snap, message("x3", "manager"))[0], [])
        # Monitor also sees public slot name, never the hidden internal id.
        mon_msg = message("m1", "monitor", key=TextKey.MONITOR_CHECK, values={
            "worker": "worker-3", "status": "writing", "minutes": 5, "assignment": "Run check",
            "live_file": "/run/live/worker-3.jsonl"})
        rendered = texts.render(snap, mon_msg).text
        self.assertIn("worker-1", rendered)
        self.assertNotIn("worker-3 is", rendered)

    def test_no_worker(self):
        out = texts.render(snapshot(workers=0), message("x1", "manager", key=TextKey.DISCUSSION_APPLY)).text
        self.assertIn("No workers.", out)

    def test_PRM_4_PRM_5_golden_board_path_when_new_changed_or_compacted(self):
        snap = snapshot(BOARD)
        got, given = keys(snap, message("x1", "manager"))
        self.assertTrue({"rem_golden_path", "rem_golden_use"} <= set(got))
        give(snap, "manager", **given)
        self.assertFalse({"rem_golden_path", "rem_golden_use"} & set(keys(snap, message("x2", "manager"))[0]))
        self.assertEqual(keys(snap, message("x2", "manager"), True)[0], ["rem_team_status"])
        snap.golden = replace(snap.golden, digest="d2")
        self.assertIn("rem_golden_path", keys(snap, message("x3", "manager"))[0])
        snap.agents["manager"].session.given.clear()  # compacted
        self.assertIn("rem_golden_path", keys(snap, message("x3", "manager"))[0])

    def test_PRM_5_never_to_workers_and_never_to_the_critic(self):
        snap = snapshot(BOARD)
        self.assertEqual([k for k in keys(snap, message("x1", "worker-1"), True)[0] if "golden" in k], [])
        self.assertEqual([k for k in keys(snap, message("x1", "critic"), True)[0] if "golden" in k], [])
        self.assertIn("rem_golden_path", keys(snap, message("x1", "manager"), True)[0])

    def test_SES_the_session_being_opened_by_a_switch_has_seen_nothing(self):
        snap = seen_all(snapshot(BOARD))
        snap.agents["manager"].switch = C.Switch("manager", step=C.SwitchStep.CONFIRMING, new_session=True)
        self.assertIn("rem_golden_path", keys(snap, message("x1", "manager"))[0])
        snap.agents["manager"].switch.new = snap.agents["manager"].session
        self.assertNotIn("rem_golden_path", keys(snap, message("x1", "manager"))[0])

    def test_PRM_4_manager_lines(self):
        snap = seen_all(snapshot(gate("g1", text="Which split?"), BOARD))
        m = message("x1", "manager")
        refs, given = reminders.lines(snap, m, Fixed(True))
        self.assertEqual([r.key for r in refs], [TextKey.REM_OPEN_GATES])
        self.assertIn("Still waiting for me: “Which split?”. Don't ask again", texts.reminder(snap, "manager", refs))
        give(snap, "manager", **given)
        self.assertEqual(keys(snap, m)[0], [])
        self.assertEqual(keys(snap, m, True)[0], ["rem_team_status"])

    def test_decision_reminder_for_initial_and_followup_reviews_only(self):
        snap = seen_all(snapshot())
        for key in (TextKey.REVIEW_RUBRIC_MISSING, TextKey.REVIEW_SCORE_LOW,
                    TextKey.GATE_ANSWERS):
            m = message("review", "manager", key=key, values={"decide_again": "Build"})
            self.assertIn("rem_review_decision", keys(snap, m)[0])
        m = message("answer", "manager", key=TextKey.GATE_ANSWERS, values={"decide_again": ""})
        self.assertNotIn("rem_review_decision", keys(snap, m, True)[0])

    def test_discussion_entry_omits_routine_reminders(self):
        snap = seen_all(snapshot(gate("g1"), BOARD, C.Discussion("manager", T0)))
        got, given = keys(snap, message("x1", "manager"), True)
        self.assertFalse({"rem_manager_pause", "rem_message_critic", "rem_open_gates"} & set(got))
        self.assertEqual(got, ["rem_discussion", "rem_team_status"])
        self.assertEqual(given["discussion"], str(T0))

    def test_a_stale_discussion_mark_alone_does_not_imply_end_without_applying(self):
        snap = give(seen_all(snapshot(BOARD)), "manager", discussion="1")
        got, given = keys(snap, message("x1", "manager"))
        self.assertEqual((got, given), ([], {"discussion": ""}))
        m = message("x1", "manager", key=TextKey.DISCUSSION_APPLY, values={"request": ""})
        self.assertEqual(keys(snap, m), (["rem_workers"], {"discussion": ""}))

    def test_golden_size_is_told_once_per_growth(self):
        big = GoldenBoard("/run/golden.md", "d1", chars=9000)
        snap = seen_all(snapshot(big))
        got, given = keys(snap, message("x1", "manager"))
        self.assertEqual(got, ["rem_golden_size"])
        give(snap, "manager", **given)
        self.assertEqual(keys(snap, message("x2", "manager"))[0], [])
        snap.golden = GoldenBoard("/run/golden.md", "d1", chars=100)
        give(snap, "manager", **keys(snap, message("x3", "manager"))[1])
        snap.golden = big
        self.assertEqual(keys(snap, message("x4", "manager"))[0], ["rem_golden_size"])

    def test_golden_size_is_quiet_while_it_stays_over(self):
        snap = seen_all(snapshot(GoldenBoard("/run/golden.md", "d1", chars=9000)))
        give(snap, "manager", golden_size="over")
        self.assertNotIn("rem_golden_size", keys(snap, message("x1", "manager"))[0])
        self.assertNotIn("rem_golden_size", keys(snap, message("x2", "manager"), on=True)[0])
        snap.golden = GoldenBoard("/run/golden.md", "d1", chars=100)
        self.assertNotIn("rem_golden_size", keys(snap, message("x3", "manager"), on=True)[0])

    def test_night_mode_start_and_end(self):
        snap = seen_all(snapshot(night=True))
        got, given = keys(snap, message("x1", "manager"))
        self.assertEqual(got, ["rem_night"])
        give(snap, "manager", **given)
        self.assertEqual(keys(snap, message("x2", "manager"))[0], [])
        snap.night = False
        self.assertEqual(keys(snap, message("x3", "manager"))[0], ["rem_night_over"])

    def test_WRK_11_PRM_4_worker_is_reminded_rarely(self):
        snap = snapshot()
        n = sum("ask me concisely in plain text" in texts.render(snap, message(f"x{i}", "worker-1")).text for i in range(2000))
        self.assertTrue(120 < n < 300, n)

    def test_search_limit_is_always_in_worker_reminders(self):
        snap = snapshot()
        for role in ("worker-1", "manager", "critic"):
            for on in (False, True):
                refs, _ = reminders.lines(snap, message("x1", role), Fixed(on))
                reminder = texts.reminder(snap, role, refs)
                self.assertEqual("timeout -k 5s 30s rg" in reminder, role == "worker-1")

    def test_manager_routine_messages_get_one_status_line_one_time_in_ten(self):
        snap = seen_all(snapshot(BOARD))
        refs, _ = reminders.lines(snap, message("sample", "manager"), Fixed(True))
        line = f"Team status: `{reminders.status_path(snap)}`. {reminders.writing_rules(Role.MANAGER)[0]}"
        line += " Keep each <message> to a worker or critic short: give the next action and cite the relevant rubric or file."
        self.assertEqual(texts.reminder(snap, "manager", refs).splitlines(), ["<system-reminder>", line, "</system-reminder>"])
        selected = 0
        for i in range(2000):
            snap.agents["worker-1"].assignment = C.Assignment(str(i), f"New task {i}")
            refs, _ = reminders.lines(snap, message(f"x{i}", "manager"), random.Random(f"x{i}"))
            self.assertIn([r.key for r in refs], ([], [TextKey.REM_TEAM_STATUS]))
            selected += bool(refs)
        self.assertAlmostEqual(selected / 2000, 0.10, delta=0.025)

    def test_PRM_4_random_picks_come_from_the_given_source_and_repeat_on_replay(self):
        snap = snapshot(BOARD, workers=2)
        for i in range(50):
            m = message(f"x{i}", "critic")
            self.assertEqual(texts.render(snap, m), texts.render(copy.deepcopy(snap), m))
            self.assertEqual(reminders.lines(snap, m, random.Random(i)), reminders.lines(snap, m, random.Random(i)))

    def test_PRM_3_one_tag_at_the_end_one_line_each_no_duplicates(self):
        snap = snapshot(gate("g1"), GoldenBoard("/run/golden.md", "d1", 9000), night=True, workers=3)
        for i in range(200):
            for who in ("manager", "critic", "worker-1"):
                text = texts.render(snap, message(f"x{i}", who, body="Hello.")).text
                self.assertLessEqual(text.count("<system-reminder>"), 1)
                if "<system-reminder>" in text:
                    self.assertTrue(text.endswith("\n</system-reminder>"))
                    lines = text.split("<system-reminder>\n")[1].splitlines()[:-1]
                    self.assertEqual(len(lines), len(set(lines)))
                    self.assertTrue(all(x.strip() for x in lines))

    def test_PRM_4_writing_rules_one_brevity_line_and_one_sampled(self):
        refs, _ = reminders.lines(snapshot(), message("x1", "worker-1"), Fixed(True))
        rules = refs[-1].values["rules"]
        self.assertEqual(len(rules), 2)
        self.assertTrue(rules[0].startswith("Be brief"))
        brief = [r for w in (Role.MANAGER, Role.CRITIC, Role.WORKER) for r in reminders.writing_rules(w) if "brief" in r]
        self.assertEqual(len(set(brief)), 1)

    def test_the_manager_is_told_where_its_board_is_once(self):
        snap = seen_all(snapshot(C.Checklist("/run/c1.md")))
        self.assertNotIn("rem_checklist", keys(snap, message("x1", "manager"))[0])
        snap.checklist = C.Checklist("/run/c2.md")
        self.assertIn("rem_checklist", keys(snap, message("x1", "manager"))[0])
        self.assertNotIn("rem_checklist", keys(snap, message("x1", "critic"))[0])
    def test_SES_5_a_handover_is_asked_for_without_a_reminder(self):
        m = message("x1", "worker-1", key=TextKey.HANDOVER_WRITE, values={"agent": "worker-1"}, body="")
        self.assertNotIn("reminder", texts.render(snapshot(), m).text)

    def test_PRM_4_reminders_to_each_role_name_nothing_it_must_not_know(self):
        snap = snapshot(gate("g1"), BOARD, C.Checklist("/run/c1.md"), workers=2)
        for who in ("critic", "worker-1"):
            refs, _ = reminders.lines(snap, message("x1", who), Fixed(True))
            self.assertNotRegex(texts.reminder(snap, who, refs).lower(), NEVER[who])


if __name__ == "__main__":
    unittest.main()
