"""Which reminder lines go with a message (PRM-3, 4, 5). Pure: the same snapshot, message and random source give the
same lines, so a replay or resend never changes them. texts.py words them and puts them into one tag.

An open discussion gets an entry reminder once. Apply shows the team and review handoffs show one pair.
"""
from __future__ import annotations

from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from .contracts import (Agent, AgentStatus, DiscussionPhase, Gate, Lifecycle, Message, Role, Snapshot, SwitchStep, TextKey,
                        redact, TextRef)
from .routing import turn_output_path

PROMPTS = Path(__file__).with_name("prompts")

# Keep the original draw order for worker and critic messages, including retired manager-only slots.
CHANCES: Dict[TextKey, float] = {
    TextKey.REM_GOLDEN_USE: 0.25,
    TextKey.REM_GOLDEN_KEEP: 0.25,
    TextKey.REM_MESSAGE_CRITIC: 0.3,  # also REM_OPEN_GATES
    TextKey.REM_WORKERS: 0.15,  # retained RNG slot for replay compatibility
    TextKey.REM_UNWATCHED: 0.25,
    TextKey.REM_DISCUSSION: 0.4,
    TextKey.REM_NIGHT: 0.25,
    TextKey.REM_ASK_AND_END: 0.1,
    TextKey.REM_WRITING: 0.25,
    TextKey.REM_GOLDEN_SIZE: 0.25,  # only while the board stays over its limit
    TextKey.REM_CRITIC_BOUNDARY: 0.25,
    TextKey.REM_CRITIC_SILENT: 0.25,
    TextKey.REM_MANAGER_PAUSE: 0.10,
    TextKey.REM_DEPENDENT_WORK: 0.30,
}

# messages that ask for nothing but a text to pass on
NONE_FOR = (TextKey.HANDOVER_WRITE,)


def writing_rules(role: Role) -> List[str]:
    """A role's rules in prompts/style.md: those for all first; the first one of all is the brevity line."""
    out: Dict[str, List[str]] = {}
    section = ""
    for line in (PROMPTS / "style.md").read_text(encoding="utf-8").splitlines():
        if line.startswith("## "):
            section = line[3:].strip().lower()
        elif line.startswith("- "):
            out.setdefault(section, []).append(line[2:].strip())
    return out.get("all", []) + out.get(role.value, [])


def given_to(agent: Agent) -> Dict[str, str]:
    """What the session that the next message enters was shown. During a switch that is the session being opened."""
    s = agent.switch
    if s is not None and s.step in (SwitchStep.OPENING, SwitchStep.CONFIRMING):
        ref = s.new
        return dict(ref.given) if ref else {}
    return dict(agent.session.given) if agent.session else {}


def short(text: str, limit: int = 120) -> str:
    line = " ".join((text or "").split())
    return line if len(line) <= limit else line[:limit - 1].rstrip() + "…"


def lines(snap: Snapshot, message: Message, rng: Any) -> Tuple[List[TextRef], Dict[str, str]]:
    """The reminder lines of a message, and what to remember as given. rng: anything with random() and sample()."""
    agent = snap.agents.get(message.recipient)
    if agent is None or message.key in NONE_FOR:
        return [], {}
    seen = given_to(agent)
    out: List[TextRef] = []
    given: Dict[str, str] = {}
    if agent.role == Role.MANAGER:
        discussion = snap.discussions.get(agent.id)
        if discussion and message.key != TextKey.DISCUSSION_APPLY:
            mark = str(discussion.started)
            if discussion.phase == DiscussionPhase.OPEN and seen.get("discussion") != mark:
                return [TextRef(TextKey.REM_DISCUSSION),
                        TextRef(TextKey.REM_TEAM_STATUS, {"path": str(status_path(snap))})], {
                            "discussion": mark}
            return [], {}
        _pairs(snap, message, out)
        _manager(snap, message, seen, out, given)
        if not out and rng.random() < 0.10:
            out.append(TextRef(TextKey.REM_TEAM_STATUS, {"path": str(status_path(snap)),
                                                     "brevity": writing_rules(agent.role)[0]}))
        return out, given
    due = {key: rng.random() < chance for key, chance in CHANCES.items()}
    if agent.role == Role.CRITIC:
        pass  # a critic sees its review request only: no state of the team
    elif agent.role == Role.WORKER:
        out.append(TextRef(TextKey.REM_SEARCH_LIMIT))
        if due[TextKey.REM_ASK_AND_END]:
            out.append(TextRef(TextKey.REM_ASK_AND_END))
    else:
        return [], {}
    if due[TextKey.REM_WRITING]:
        first, *rest = writing_rules(agent.role)
        out.append(TextRef(TextKey.REM_WRITING, {"rules": [first] + rng.sample(rest, 1)}))
    return out, given


def _pairs(snap: Snapshot, message: Message, out: List[TextRef]) -> None:
    if message.key == TextKey.DISCUSSION_APPLY:
        workers = [w.id for w in snap.workers if w.status != AgentStatus.FAILED and not w.stopped_by_user]
        out.append(TextRef(TextKey.REM_WORKERS, {"workers": workers}))
        for w in snap.workers:
            out.append(TextRef(TextKey.REM_WORKER_LINE, worker_line(snap, w, message)))
    elif message.key in (TextKey.WORKER_FINAL, TextKey.CRITIC_REPORT):
        worker = snap.worker_of(message.sender) if message.key == TextKey.CRITIC_REPORT else snap.agents.get(message.sender)
        if worker and worker.role == Role.WORKER:
            out.append(TextRef(TextKey.REM_WORKER_LINE, worker_line(snap, worker, message)))
        if message.key == TextKey.WORKER_FINAL:
            out.append(TextRef(TextKey.REM_CRITIC_BOUNDARY))
        else:
            out.append(TextRef(TextKey.REM_REVIEW_NEXT))


def _manager(snap: Snapshot, message: Message, seen: Dict[str, str], out: List[TextRef], given: Dict[str, str]) -> None:
    g = snap.golden
    if message.key == TextKey.DISCUSSION_APPLY:
        given["discussion"] = ""
    else:
        agent = snap.agents[message.recipient]
        if agent.discussion_end_notice:
            out.append(TextRef(TextKey.REM_DISCUSSION_OVER))
            given["discussion_end"] = agent.discussion_end_notice
        if seen.get("discussion"):
            given["discussion"] = ""
    if message.key in (TextKey.REVIEW_RUBRIC_MISSING, TextKey.REVIEW_SCORE_LOW) or (
            message.key == TextKey.GATE_ANSWERS and message.text.values.get("decide_again")):
        out.append(TextRef(TextKey.REM_REVIEW_DECISION))
    gates = list(snap.open_gates())
    gate_ids = ",".join(sorted(g.id for g in gates))
    if seen.get("open_gates", "") != gate_ids:
        if gates:
            out.append(TextRef(TextKey.REM_OPEN_GATES, {"gates": [gate_line(g) for g in gates]}))
        given["open_gates"] = gate_ids
    roster = team_roster(snap)
    if "team_roster" in seen and seen["team_roster"] != roster:
        out.append(TextRef(TextKey.REM_TEAM_STATUS, {"path": str(status_path(snap)), "changed": True}))
    if seen.get("team_roster") != roster:
        given["team_roster"] = roster
    _checklist(snap, seen, out, given)
    if g.chars and seen.get("golden") != g.digest:
        out.append(TextRef(TextKey.REM_GOLDEN_PATH, {"path": g.path}))
        out.append(TextRef(TextKey.REM_GOLDEN_USE))
        given["golden"] = g.digest
    over = g.chars > snap.settings.golden_limit > 0
    if over and seen.get("golden_size") != "over":
        out.append(TextRef(TextKey.REM_GOLDEN_SIZE, {"path": g.path, "chars": g.chars,
                                                     "limit": snap.settings.golden_limit}))
        given["golden_size"] = "over"
    elif not over and seen.get("golden_size") == "over":
        given["golden_size"] = ""  # the next growth is told again
    if snap.night and seen.get("night") != "on":
        out.append(TextRef(TextKey.REM_NIGHT))
        given["night"] = "on"
    elif not snap.night and seen.get("night") == "on":
        out.append(TextRef(TextKey.REM_NIGHT_OVER))
        given["night"] = ""


def _checklist(snap: Snapshot, seen: Dict[str, str], out: List[TextRef], given: Dict[str, str]) -> None:
    """The manager's task board (the milestone's checklist file), once per session and again when it moves."""
    path = snap.checklist.path or (snap.milestone.checklist_path if snap.milestone else "")
    if path and seen.get("checklist") != path:
        out.append(TextRef(TextKey.REM_CHECKLIST, {"path": path}))
        given["checklist"] = path


def status_path(snap: Snapshot) -> Path:
    # The run directory is private to this monitor, even in a shared workspace.
    return Path(snap.run.run_dir) / "status.md"


def _team_state(agent: Agent) -> str:
    if not agent.is_open:
        return str(agent.lifecycle)
    if agent.stopped_by_user:
        return "stopped"
    if agent.status != AgentStatus.FAILED:
        if agent.switch and agent.switch.step != SwitchStep.PENDING:
            return "switching"
        if agent.retry:
            return "retrying"
    return str(agent.status)


def team_roster(snap: Snapshot) -> str:
    """Fingerprint of active workers and critics (internal id, public name, lifecycle) to detect any change."""
    return ",".join(sorted(
        f"{a.id}:{snap.public_name(a.id)}:{a.alias}:{a.lifecycle.value}" +
        (f":{a.tier}:{a.detached}:{bool(a.failed_why)}" if snap.file_backed else "")
        for a in snap.agents.values()
        if a.role in (Role.WORKER, Role.CRITIC) and a.lifecycle != Lifecycle.DELETED
    ))


def team_status(snap: Snapshot) -> str:
    lines = ["# Team status", "", f"Run `{snap.run.id}`"]
    for a in snap.agents.values():
        if a.role not in (Role.WORKER, Role.CRITIC) or not a.is_open:
            continue
        pair = snap.critic_of(a.id) if a.role == Role.WORKER else snap.worker_of(a.id)
        tier = f" ({a.tier.title()})" if snap.file_backed and a.role == Role.WORKER else ""
        alias_suffix = f" [alias: {a.alias}]" if a.alias else ""
        lines.extend(["", f"## {snap.public_name(a.id)}{alias_suffix}{tier}", "", f"- Status: {_team_state(a)}"])
        if a.alias:
            lines.append(f"- Alias: {a.alias}")
        if pair:
            lines.append(f"- Paired with: {snap.public_name(pair.id)}")
        if a.assignment:
            lines.append(f"- Assignment: {a.assignment.line}")
        if a.open_report:
            report = snap.messages.get(a.open_report)
            line = "- No direct reply from the manager since this report."
            if report:
                excerpt = short(redact(report.body.strip().split("\n\n", 1)[0]), 180)
                if excerpt:
                    line += f" Report excerpt: {excerpt}"
                path = turn_output_path(report.turn)
                if path:
                    line += f" [Full report](<{path}>)"
            lines.append(line)
        jobs = snap.open_jobs(a.id)
        latest = max((j for j in snap.jobs.values() if j.agent == a.id and not j.open),
                     key=lambda j: j.ended, default=None)
        if latest:
            jobs.append(latest)
        for job in jobs:
            outcome = f", exit {job.exit_code}" if job.exit_code is not None else ""
            lines.append(f"- Job ({job.state}{outcome}): {job.label or job.id}")
    return redact("\n".join(lines) + "\n")


def worker_line(snap: Snapshot, w: Agent, message: Optional[Message] = None) -> Dict[str, Any]:
    """The values of REM_WORKER_LINE. The report this very message holds does not count as unanswered."""
    status = _team_state(w)
    out = {"worker": w.id, "status": status, "assignment": w.assignment.line if w.assignment else "",
           "open_report": bool(w.open_report) and not (message and message.id == w.open_report),
           "idle_since": w.idle_since, "jobs": [short(j.label or j.id, 60) for j in snap.running_jobs(w.id)], "pair": {}}
    c = snap.critic_of(w.id) if w.role == Role.WORKER else None
    if c is not None:  # its own critic (docs/pairs.md)
        out["pair"] = {"id": c.id, "status": _team_state(c),
                         "assignment": c.assignment.line if c.assignment else "",
                         "jobs": [short(j.label or j.id, 60) for j in snap.running_jobs(c.id)],
                         "open_report": bool(c.open_report) and not (message and message.id == c.open_report)}
    return out


def gate_line(g: Gate) -> Any:
    """The gate's own words cut to one line; Orch's words as {"key", "values"}, rendered for the reader by texts."""
    first = next((x for x in g.text.splitlines() if x.strip()), "")
    if first:
        return short(first, 80)
    if g.words is not None:
        return {"key": g.words.key.value, "values": dict(g.words.values)}
    return {"kind": g.kind.value}


# V2 uses session receipts for once-only reminders. Rendering alone consumes nothing.
BH_TIERS = ("Match tasks to worker tiers. Use Deep workers for reports, analysis, logical judgment, and substantial "
            "development. Use Fast workers for launching jobs, simple tasks, running code, and monitoring.")
BH_BOARDS = ("Review and update the Golden Board and Task Board as work progresses. Keep both concise. "
             "Replace superseded decisions, merge duplicates and remove stale information from the active view. "
             "Keep current agreements on the Golden Board and reflect actual progress, open work and blockers on the Task Board.")
BH_RESULT = ("Be concise. Lead with the result, any blockers and material caveats or unverified items, "
             "then link file paths and test commands for detailed evidence.")
CC_INSTRUCTIONS = ("Write as the user, using “I” and “you”. Give a self-contained request with relevant paths and "
                   "concrete criteria for success. Do not point to a Rubric file. Assess the findings and give "
                   "specific guidance only where needed.")
CC_EVIDENCE = ("Please check each criterion against the files and any tests you can run. Report PASS, FAIL or "
               "UNVERIFIED with supporting evidence. If you cannot verify something, explain why.")
CC_PATHS = "When I give you file paths, start with those files and avoid broad searches."
ROSTER_CHANGED = "The team has changed. Check Team Status before assigning work."


def project_memory(snap: Snapshot) -> str:
    """OQ-3. Read both documents verbatim, including Markdown headings and comments."""
    def document(path):
        if not path:
            return ""
        try:
            return Path(snap.run.workspace, path).read_text(encoding="utf-8")
        except (OSError, UnicodeError):
            return f"Could not read {path}"

    stages = "\n".join(f"{m.id} [{m.status}] {m.title}\n{m.text}\n{m.summary}" for m in snap.milestones)
    cards = "\n".join(f"{m.id} [{m.status}] {m.title} ({', '.join(m.assignees)}) after {', '.join(m.flow_after or [])}"
                      for m in snap.work_board.items.values() if m.status not in ("done", "dropped"))
    sections = [("Goal", snap.run.goal), ("Stage summaries", stages or "Single Milestone"),
                ("Golden Board", document(snap.golden.path or ".orch/golden.md")),
                ("Task Board", document(snap.task_board.path or str(Path(snap.run.run_dir) / "task-board.md"))),
                ("Assignment summary", cards or "No active assignments"), ("Team Status", team_status(snap))]
    return "\n\n".join(f"## {title}\n{body}" for title, body in sections)


def native_lines(snap: Snapshot, message: Message, rng: Any) -> Tuple[List[str], Dict[str, str]]:
    from . import contracts as C, skills

    a = snap.agents[message.recipient]
    if message.key in NONE_FOR:
        return [], {}
    seen, given, out = given_to(a), {}, []
    # A second message joining an in-flight turn must not add another habit.
    current = snap.turns.get(a.id)
    joining = bool(current and current.status == C.TurnStatus.RUNNING and not message.when_idle)
    # A CLI can accept several batched inputs before echoing its first TurnStarted.
    ahead = [m for m in snap.messages.values() if m.recipient == a.id and m.id != message.id
             and m.open and m.sent_at and not m.taken_at]
    for queued in ahead:
        seen.update(queued.given)
    joining = joining or bool(ahead)
    casual = message.trigger == C.Trigger.USER_CHAT
    urgent = message.question_id or (message.urgent and not casual)
    if a.role == Role.MANAGER:
        ref = a.session
        recovery = bool(ref and ref.post_compact_memory_pending and
                        not any(m.given.get("post_compact_memory") for m in ahead))
        if ref and ref.tool_migration_pending and not seen.get("tool_migration"):
            out.append("Use send_message, ask, upsert_assignment and propose_rubric instead of XML tags.")
            given["tool_migration"] = "2"
        roster = team_roster(snap)
        over = snap.golden.chars > snap.settings.golden_limit
        changed = snap.golden.chars > 0 and seen.get("golden") != snap.golden.digest
        large = over and seen.get("golden_large") != "1"
        stage = snap.milestone.id if snap.milestone else ""
        questions = [g for g in snap.needs_you() if g.kind in (C.GateKind.QUESTION, C.GateKind.PAUSE)]
        pending = ",".join(sorted(g.id for g in questions))
        given.update(golden=snap.golden.digest, golden_large=str(int(over)), team_roster=roster,
                     task_board=snap.task_board.digest, stage=stage, open_gates=pending, night=str(snap.night))
        if recovery:
            out.append(project_memory(snap))
            given["post_compact_memory"] = "1"
        else:
            if changed:
                out.append(f"The Golden Board ({snap.golden.path}) changed. Read it before acting.")
            if large:
                out.append(f"The Golden Board exceeds {snap.settings.golden_limit} characters. Merge stale entries.")
            if "team_roster" in seen and seen["team_roster"] != roster and team_status(snap) not in message.body:
                out.append(ROSTER_CHANGED)
            if (snap.task_board.digest and seen.get("task_board") != snap.task_board.digest
                    or stage != seen.get("stage", "")):
                out.append(f"Review the current stage and Task Board at {snap.task_board.path}.")
        if snap.board_ui_dirty and not any(m.given.get("board_ui_dirty") for m in ahead):
            out.append("The Assignment Board was updated; check task-board.md for current cards and dependencies.")
            given["board_ui_dirty"] = "1"
        if questions and not snap.night and seen.get("open_gates") != pending:
            out.append("Still awaiting your response on " + " | ".join(g.text for g in questions))
        if ("night" in seen or snap.night) and seen.get("night") != str(snap.night):
            out.append("Night Mode is on. Proceed autonomously on routine decisions." if snap.night else
                       "Night Mode is off. Confirm major decisions with me.")
        if message.discussion_chat:
            d = snap.discussions.get(a.id)
            carried = [snap.gates[i].text for i in d.question_ids if i in snap.gates] if d else []
            out.append("Discuss with me. Edit the plan directly and leave dispatch until Apply.")
            out.extend(carried)
        if not joining and not recovery and not urgent:
            completion = (message.trigger in (C.Trigger.WORKER, C.Trigger.CRITIC)
                          and not snap.open_jobs(message.sender))
            if (completion or (snap.assignment_updates >= 5 and not casual)) and not (changed or large) and rng.random() < .05:
                out.append(BH_BOARDS)
            elif len({w.tier for w in snap.workers}) > 1 and rng.random() < .05:
                out.append(BH_TIERS)
        if not seen.get("voice") or recovery or message.combined:
            out.append(CC_INSTRUCTIONS)
            given["voice"] = "1"
    elif a.role in (Role.CRITIC, Role.WORKER) and not casual:
        long_report = bool(current and len(current.text) > 2500 and current.triggers != [C.Trigger.USER_CHAT]
                           and seen.get("long_report") != current.id)
        if not joining and not urgent and (long_report or rng.random() < .10):
            out.append(BH_RESULT)
            if long_report:
                given["long_report"] = current.id
        if a.role == Role.CRITIC and message.trigger == C.Trigger.MANAGER:
            out.append(CC_EVIDENCE)
        if a.role == Role.WORKER and (not seen.get("paths") or
                                      (a.tier == C.WorkerTier.FAST and message.trigger == C.Trigger.MANAGER)):
            out.append(CC_PATHS)
            given["paths"] = "1"
    if message.skills:
        resolved = skills.resolve_skills_for_harness(message.skills, target_harness=a.choice.backend,
                                                     workspace=snap.run.workspace)
        attached = skills.format_message_skills_reminder(resolved)
        if attached:
            out.append(attached)
        out.extend(f"Unavailable skill: {r.requested}" for r in resolved if not r.resolved)
    return out, given
