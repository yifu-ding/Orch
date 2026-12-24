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
        f"{a.id}:{snap.public_name(a.id)}:{a.lifecycle.value}"
        for a in snap.agents.values()
        if a.role in (Role.WORKER, Role.CRITIC) and a.lifecycle != Lifecycle.DELETED
    ))


def team_status(snap: Snapshot) -> str:
    lines = ["# Team status", "", f"Run `{snap.run.id}`"]
    for a in snap.agents.values():
        if a.role not in (Role.WORKER, Role.CRITIC) or not a.is_open:
            continue
        pair = snap.critic_of(a.id) if a.role == Role.WORKER else snap.worker_of(a.id)
        lines.extend(["", f"## {snap.public_name(a.id)}", "", f"- Status: {_team_state(a)}"])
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
