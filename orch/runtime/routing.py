"""Native tool runs route whole reports. The legacy router remains for v1 checklist runs."""
from __future__ import annotations

import re
from dataclasses import replace
from typing import Any, List, Optional, Sequence, Tuple

from ..templates import combined_review
from . import contracts as C, skills, summarizer
from .adapters.base import describe_delivery_target

from .contracts import (
    Action, Agent, BrokenLabel, Chat, CriticTell, CommandReply, Decision, Drop, DropReason, Ending, Event, HoldReason, Hold, Lifecycle,
    Message, Problem, Refusal, Reject, ReturnToSender, Role, Send, SendToCritic, Snapshot,
    Tell, TextKey, TextRef, ToUser, Trigger, TurnEnded, TurnStatus, USER, new_id)

NAME = "routing"
_USER_WORDS = ("user", "you")
REPORT_LIMIT = 1500  # v1 checklist compatibility only
REVIEW_LIMIT = 4000  # of a critic's review


def turn_output_path(turn_id: str) -> str:
    """Where the store keeps a turn's output: rounds/rNNN/tNN-agent.output.md."""
    rnd, _, stem = turn_id.partition("-")
    return f"rounds/{rnd}/{stem}.output.md" if stem else ""


def turn_file(snap: Snapshot, turn_id: str) -> str:
    path = turn_output_path(turn_id)
    return f"{snap.run.run_dir}/{path}" if path else ""


def cut_report(text: str, limit: int = REPORT_LIMIT) -> Tuple[str, bool]:
    """The start of a long report, cut at a line or word break; True when something was left out."""
    text = (text or "").strip()
    if len(text) <= limit:
        return text, False
    head = text[:limit]
    cut = max(head.rfind("\n"), head.rfind(" "))
    return head[:cut if cut > limit // 2 else limit].rstrip(), True


def _norm(s: str) -> str:
    return re.sub(r"^the\s+", "", (s or "").strip().lower())


def _open_workers(snap: Snapshot) -> List[Agent]:
    return snap.workers


def recipients(to: str) -> List[str]:
    """The names in one `to`: `worker-1, worker-2` or `worker-1 and worker-2` gives each its own copy."""
    names = [n for n in re.split(r"\s*(?:,|;|&|\band\b)\s*", to or "") if n.strip()]
    return list(dict.fromkeys(names)) or [to]


def resolve(snap: Snapshot, sender: str, to: str) -> Tuple[Optional[str], Optional[Problem]]:
    """(recipient id or USER, None), (None, NO_RECIPIENT) for an address this sender may not use, or (None, None)
    for a name that is no open worker or agent (MSG-8)."""
    want = _norm(to)
    role = snap.agents[sender].role
    if want in _USER_WORDS:
        return (USER, None) if role == Role.MANAGER else (None, Problem.NO_RECIPIENT)
    active = [a for a in snap.agents.values() if a.lifecycle != Lifecycle.DELETED]
    found = next((a for a in active if _norm(a.id) == want), None)
    if found is None:
        found = next((a for a in active if a.alias and _norm(a.alias) == want), None)
    if found is None:
        found = next((a for a in active if _norm(snap.public_name(a.id)) == want), None)
    if found is None:
        found = next((a for a in active if want == _norm(a.display)), None)
    critics = [c for c in snap.by_role(Role.CRITIC) if c.is_open]
    if found is None and want == "manager":
        found = snap.manager
    if found is None and want == "critic":
        found = critics[0] if len(critics) == 1 else None
    if found is None and want == "worker":
        found = snap.workers[0] if len(snap.workers) == 1 else None
    if found is None:
        return None, None
    if found.id == sender or found.role in (Role.MONITOR, Role.AUDITOR, Role.FIXER, Role.ADVISOR):
        return None, Problem.NO_RECIPIENT
    if role != Role.MANAGER:  # workers and critics answer the manager only, in plain text
        return None, Problem.NO_RECIPIENT
    if found.role in (Role.WORKER, Role.CRITIC):
        return (found.id, None) if found.is_open else (None, None)
    return found.id, None


class _Out:
    """The actions of one event, with ids counted in order."""

    def __init__(self, event: Event):
        self.event, self.n, self.actions = event, 0, []  # type: Event, int, List[Action]

    def message(self, sender: str, recipient: str, body: str = "", key: Optional[TextKey] = None,
                values: Optional[dict] = None, trigger: Trigger = Trigger.ORCH, needs_answer: bool = True,
                turn: str = "") -> Message:
        m = Message(new_id(NAME, self.event, self.n), sender, recipient, body,
                    TextRef(key, values or {}) if key else None, needs_answer and recipient != USER, trigger,
                    turn=turn)
        self.n += 1
        return m

    def add(self, kind: type, message: Message, **kw: Any) -> Message:
        self.actions.append(kind(message=message, **kw))
        return message


def decide(snap: Snapshot, event: Event, prior: Sequence[Action] = ()) -> List[Action]:
    if isinstance(event, TurnEnded):
        return native_reply(snap, event) if snap.file_backed else _reply(snap, event)
    if snap.file_backed and isinstance(event, C.OrchStarted) and snap.run.goal.strip() and snap.manager:
        # No v1 plan-request gate. Do not repeat a goal on resume.
        if not (snap.paused or snap.finished or snap.messages or snap.turns or snap.manager.sessions):
            return [Send(Message(new_id(NAME, event), USER, snap.manager.id, snap.run.goal, trigger=Trigger.USER_CHAT))]
    if isinstance(event, Chat):
        return _chat(snap, event)
    if isinstance(event, SendToCritic):
        return _to_critic(snap, event)
    return []


# --------------------------------------------------------------------------------------------------- replies


def _user_chat_only(turn) -> bool:
    return set(turn.triggers) == {Trigger.USER_CHAT} and TextKey.DISCUSSION_APPLY not in turn.keys


def _reply(snap: Snapshot, ev: TurnEnded) -> List[Action]:
    agent, turn = snap.agents.get(ev.agent), snap.turns.get(ev.agent)
    if (agent is None or turn is None or turn.reply is None or turn.status != TurnStatus.OK
            or agent.role not in (Role.MANAGER, Role.CRITIC, Role.WORKER, Role.FIXER, Role.ADVISOR)):
        return []
    out = _Out(ev)
    denied_tools = ev.meta.get("denied_tools")
    if isinstance(denied_tools, list) and denied_tools:
        tools = ", ".join(str(t) for t in denied_tools)
        who = agent.display or agent.id
        empty = not turn.text.strip()
        notice = (f"Permission denied on {who} ({tools}). No reply was returned."
                  if empty else f"Permission denied on {who} ({tools}) during this turn.")
        out.add(ToUser, out.message(ORCH_ID, USER, notice, turn=turn.id))
        if empty:
            if agent.role in (Role.WORKER, Role.CRITIC) and snap.manager is not None and not _user_chat_only(turn):
                key = TextKey.CRITIC_REPORT if agent.role == Role.CRITIC else TextKey.WORKER_FINAL
                val_key = "critic" if agent.role == Role.CRITIC else "worker"
                out.add(Send, out.message(
                    agent.id, snap.manager.id,
                    f"Permission denied for {tools}; {agent.id} returned no reply.",
                    key, {val_key: agent.id}, Trigger(agent.role.value), turn=turn.id,
                ))
            return out.actions
    if TextKey.HANDOVER_WRITE in turn.keys:
        return []
    if agent.role in (Role.FIXER, Role.ADVISOR):
        text = turn.reply.text.strip()
        if text and text != "<silent/>":
            out.add(ToUser, out.message(agent.id, USER, text, turn=turn.id))
        return out.actions
    if agent.role == Role.CRITIC and not snap.drafting(agent.id):
        _worker(snap, out, agent, turn)  # a critic reports to the manager as a worker does
        if not _user_chat_only(turn):
            _broken(snap, out, agent, turn, list(turn.reply.broken))
    elif agent.role == Role.WORKER:
        _worker(snap, out, agent, turn)
    else:
        _upper(snap, out, agent, turn)
    return out.actions


def _worker(snap: Snapshot, out: _Out, agent: Agent, turn) -> None:
    """LAB-2, LAB-6, WRK-4, JOB-3, WRK-8: to the manager unless only the user's chat started it. A long report reaches
    it cut, with the path of the whole reply; a reply while a job runs is only recorded (the worker is woken when the job
    ends and reports then)."""
    text, manager = turn.reply.text, snap.manager
    if _user_chat_only(turn) or snap.run.side_chat:
        m = out.message(agent.id, USER, text, trigger=Trigger(agent.role.value), turn=turn.id)
        out.add(ToUser, m)
    elif manager is not None:
        if turn.ending == Ending.INTERMEDIATE:
            key, values = TextKey.WORKER_INTERMEDIATE, {"worker": agent.id,
                                                       "jobs": [j.label or j.id for j in snap.open_jobs(agent.id)]}
        else:
            key, values = TextKey.WORKER_FINAL, {"worker": agent.id}
        if agent.role == Role.CRITIC:
            key, values = TextKey.CRITIC_REPORT, {"critic": agent.id}
        short, cut = cut_report(text, REVIEW_LIMIT if agent.role == Role.CRITIC else REPORT_LIMIT)
        values = {**values, "full": turn_file(snap, turn.id) if cut else ""}
        m = out.add(Send, out.message(agent.id, manager.id, short, key, values, Trigger(agent.role.value), turn=turn.id))
        if not agent.is_open:  # recorded, never routed (WRK-4, WRK-5)
            out.actions.append(Drop(m.id, DropReason.WORKER_CLOSED))
        elif turn.ending == Ending.INTERMEDIATE:  # shown on the dashboard only
            out.actions.append(Drop(m.id, DropReason.SILENT))


def _upper(snap: Snapshot, out: _Out, agent: Agent, turn) -> None:
    reply, me = turn.reply, agent.id
    trigger = Trigger(agent.role.value)
    drafting = snap.drafting(me)
    held_by_question = bool(reply.questions) and not drafting and not snap.night and agent.role == Role.MANAGER
    broken = list(reply.broken)
    sent: List[Message] = []
    for om, name in ((om, name) for om in reply.messages for name in recipients(om.to)):
        to, problem = resolve(snap, me, name)
        if problem:
            broken.append(BrokenLabel(f'<message to="{name}">', problem, om.body))
        elif to is None:
            if not drafting:  # a draft is not sent, so nothing is rejected
                _reject(snap, out, agent, name, om.body, trigger, turn.id)
        elif to == USER:
            out.add(ToUser, out.message(me, USER, om.body, trigger=trigger, turn=turn.id))
        else:
            sent.append(out.add(Send, out.message(me, to, om.body, trigger=trigger, turn=turn.id)))
    if held_by_question:  # GATE-2: nothing of this reply goes to the critic or workers
        out.actions += [Hold(m.id, HoldReason.QUESTION) for m in sent]
    if agent.role == Role.CRITIC and not drafting:
        if reply.untagged and snap.manager is not None:
            m = out.add(Send, out.message(me, snap.manager.id, reply.untagged, TextKey.CRITIC_REPORT, None, trigger,
                                          turn=turn.id))
            if reply.silent:  # LAB-4: shown on the dashboard only
                out.actions.append(Drop(m.id, DropReason.SILENT))
    else:  # the manager's words, or a critic's in a discussion (DISC-5), are for the user
        if reply.untagged:
            out.add(ToUser, out.message(me, USER, reply.untagged, trigger=trigger, turn=turn.id))
        if reply.summary and not (reply.questions or reply.pauses or reply.decision in (Decision.ACCEPT, Decision.PAUSE)):
            out.add(ToUser, out.message(me, USER, reply.summary, trigger=trigger, turn=turn.id))  # no gate carries it
    if not drafting:
        _broken(snap, out, agent, turn, broken)


ORCH_ID = "orch"


def _reject(snap: Snapshot, out: _Out, agent: Agent, to: str, body: str, trigger: Trigger, turn_id: str) -> None:
    """MSG-8: tell the sender who is available; with no workers the manager asks the user."""
    available = [w.id for w in snap.workers]
    key = TextKey.NO_WORKERS if not available and agent.role == Role.MANAGER else TextKey.UNKNOWN_WORKER
    values = {} if key == TextKey.NO_WORKERS else {"to": to, "available": available}
    note = out.message(ORCH_ID, agent.id, "", key, values)
    rejected = Message(new_id(NAME, out.event, out.n), agent.id, to, body, trigger=trigger, turn=turn_id)
    out.n += 1
    out.actions.append(Reject(message=note, rejected=rejected))


def _broken(snap: Snapshot, out: _Out, agent: Agent, turn, broken: List[BrokenLabel]) -> None:
    """LAB-5: back to the sender once; the second time passed on, marked as broken."""
    again = TextKey.LABEL_RETURNED in turn.keys
    for b in broken:
        if not again:
            note = out.message(ORCH_ID, agent.id, b.body, TextKey.LABEL_RETURNED,
                               {"label": b.label, "problem": b.problem})
            out.actions.append(ReturnToSender(message=note, turn=turn.id))
            continue
        values = {"sender": agent.id, "label": b.label, "problem": b.problem}
        if agent.role == Role.CRITIC and snap.manager:
            out.add(Send, out.message(agent.id, snap.manager.id, b.body, TextKey.LABEL_BROKEN_PASSED, values,
                                      Trigger.CRITIC, turn=turn.id))
        elif agent.role == Role.MANAGER:
            out.add(ToUser, out.message(agent.id, USER, b.body, TextKey.LABEL_BROKEN_PASSED, values,
                                        Trigger.MANAGER, turn=turn.id))


# ----------------------------------------------------------------------------------------------------- chat


def _refuse(cmd: Any, why: Refusal) -> List[Action]:
    return [CommandReply(cmd.id, False, TextRef(TextKey.COMMAND_REFUSED, {"why": why}))]


def _chat(snap: Snapshot, cmd: Chat) -> List[Action]:
    """The user writes to an agent: at once (MSG-1). A chat with a worker stays between the two: the critic is not told.
    Gates stay open and the chat closes none (GATE-5)."""
    a = snap.agents.get(cmd.agent)
    if a is None:
        return _refuse(cmd, Refusal.UNKNOWN)
    if not cmd.text.strip():
        return _refuse(cmd, Refusal.EMPTY)
    if a.lifecycle != Lifecycle.OPEN:
        return _refuse(cmd, Refusal.CLOSED if a.lifecycle == Lifecycle.CLOSED else Refusal.DELETED)
    if not snap.file_backed and a.role in (Role.AUDITOR, Role.MONITOR):
        return _refuse(cmd, Refusal.WRONG_ROLE)
    out = _Out(cmd)
    if isinstance(cmd, CriticTell):  # a critic never writes to a worker (docs/pairs.md)
        return _refuse(cmd, Refusal.WRONG_ROLE)
    else:
        m = out.add(Send, out.message(USER, a.id, cmd.text.strip(), trigger=Trigger.USER_CHAT))
        if snap.file_backed:
            if cmd.delivery not in ("", "steer", "send_next"):
                return [CommandReply(cmd.id, False, data={"why": "Choose steer or send_next"})]
            try:
                m.skills = checked_skills(snap, a, cmd.skills)
            except ValueError as exc:
                return [CommandReply(cmd.id, False, data={"why": str(exc)})]
            m.urgent = True
            active = a.status == C.AgentStatus.WRITING
            target = describe_delivery_target(a.choice.backend, a.caps, cmd.delivery, turn_running=active)
            steer = active and cmd.delivery == "steer" and target["delivery_target"] == "steer"
            downgrade_reason = ""
            if active and cmd.delivery == "steer":
                if not steer:
                    downgrade_reason = "backend_unsupported"
                elif a.id in snap.discussions:
                    steer = False
                    downgrade_reason = "open_discussion"
                elif a.compact_pending:
                    steer = False
                    downgrade_reason = "compact_pending"
                elif C.HoldReason.TURN in a.holds:
                    steer = False
                    downgrade_reason = "turn_hold"
            m.delivery_target = "steer" if steer else "send_next"
            m.when_idle = not steer
            m.receipt = "unsupported_next_turn" if active and cmd.delivery == "steer" and not steer else "pending"
    reply_data: Dict[str, Any] = {} if isinstance(cmd, CriticTell) else {"message_id": m.id}
    if snap.file_backed and not isinstance(cmd, CriticTell):
        reply_data["delivery_target"] = m.delivery_target
        reply_data["receipt"] = m.receipt
        if downgrade_reason:
            reply_data["downgrade_reason"] = downgrade_reason
    out.actions.append(CommandReply(cmd.id, data=reply_data))
    return out.actions


def _to_critic(snap: Snapshot, cmd: SendToCritic) -> List[Action]:
    """LAB-6 is no longer done: a worker's reply to the user's chat stays with the user, so nothing goes to the
    critic and nothing waits for it. The command is refused, so an old dashboard button gets an answer."""
    return _refuse(cmd, Refusal.NOT_POSSIBLE)


class _Module:
    name = NAME

    def decide(self, snap: Snapshot, event: Event, prior: Sequence[Action] = ()) -> List[Action]:
        return decide(snap, event, prior)


def module() -> _Module:
    return _Module()


def checked_skills(snap, agent, refs):
    if not isinstance(refs, (list, tuple)) or any(not isinstance(r, str) or not r.strip() for r in refs):
        raise ValueError("skills must be an array of skill names")
    _, errors = skills.validate_skill_refs(refs, target_harness=agent.choice.backend, workspace=snap.run.workspace)
    if errors:
        raise ValueError("Unresolved skills. " + " ".join(errors))
    return list(dict.fromkeys(refs))


def dispatch(snap, sender, message_id, to, body, skills=(), review=False, critic_instructions=""):
    """Validate the native tool at the controller boundary. No assignment-to-rubric lookup."""
    sender_agent = snap.agents.get(sender)
    if sender_agent and sender_agent.is_open and sender_agent.role in (Role.FIXER, Role.ADVISOR):
        manager = snap.manager
        if not manager or not manager.is_open:
            raise ValueError("Manager is not open")
        want = _norm(to) if isinstance(to, str) else ""
        allowed_names = {"manager", _norm(manager.id)}
        if manager.alias:
            allowed_names.add(_norm(manager.alias))
        if manager.display:
            allowed_names.add(_norm(manager.display))
        if want not in allowed_names:
            raise ValueError("Fixer and advisor may only send messages to manager")
        if not isinstance(body, str) or not body.strip():
            raise ValueError("Provide a nonempty body")
        if skills or review or critic_instructions:
            raise ValueError("Fixer and advisor send_message accepts only to and body")
        turn = snap.turns.get(sender)
        return Message(
            message_id,
            sender,
            manager.id,
            body,
            trigger=Trigger(sender_agent.role.value),
            turn=turn.id if turn else "",
            when_idle=True,
        )
    if not snap.manager or sender != snap.manager.id:
        raise ValueError("This tool is unavailable")
    target, _ = resolve(snap, sender, to) if isinstance(to, str) else (None, None)
    a = snap.agents.get(target)
    if not a or a.role not in (Role.WORKER, Role.CRITIC) or not a.is_open:
        raise ValueError("Choose an open recipient from Team Status")
    if not isinstance(body, str) or not body.strip():
        raise ValueError("Provide a nonempty body")
    if type(review) is not bool or not isinstance(critic_instructions, str):
        raise ValueError("review must be boolean and critic_instructions must be text")
    group = snap.mirror_groups.get(a.mirror_group)
    if review and group and group.status == "armed" and group.base_worker == target:
        if not critic_instructions.strip():
            raise ValueError("Provide self-contained critic_instructions")
    elif review:
        if not snap.settings.delegated_review:
            raise ValueError("Enable Delegated Review first")
        critic = snap.critic_of(target)
        if a.role != Role.WORKER or a.worker_only or not critic or not critic.is_open or critic.detached:
            raise ValueError("Choose a worker with an available paired critic")
        if not critic_instructions.strip():
            raise ValueError("Provide self-contained critic_instructions")
    elif critic_instructions:
        raise ValueError("Use review=true with critic_instructions")
    turn = snap.turns.get(sender)
    return Message(message_id, sender, target, body, trigger=Trigger.MANAGER,
                   turn=turn.id if turn else "", skills=checked_skills(snap, a, skills),
                   review=review, critic_instructions=critic_instructions, when_idle=True)


def _review_for(snap, agent, turn):
    # A separate direct assignment must never inherit another dispatch's pipeline.
    inputs = [snap.messages[i] for i in turn.started_by + turn.joined if i in snap.messages]
    for m in inputs:
        if m.trigger == Trigger.MANAGER:
            return snap.reviews.get(m.review_id or m.id)
    for review in snap.reviews.values():
        mid = review.critic_message or review.dispatch_id
        if agent.id == (review.critic if review.critic_message else review.worker):
            original = snap.messages.get(mid)
            if original and original.taken_at:
                return review
    return None


_NEGATED_FAILURE = re.compile(
    r"\b(?:0|zero|no)\s+(?:tests?\s+)?(?:failed|failures?|errors?|blockers?)\b|"
    r"\b(?:errors?|failed|failures?|blockers?)\s*[:=]\s*0\b|\b(?:not|no longer) blocked\b", re.I)
_FAILURE = re.compile(r"\b(?:blocked|failures?|failed|fail|fatal|errors?|cannot continue|unable to proceed)\b|失败|出错|受阻", re.I)


def native_reply(snap: Snapshot, ev: TurnEnded) -> List[Action]:
    a, turn = snap.agents.get(ev.agent), snap.turns.get(ev.agent)
    if not a or not turn or turn.cancelled or turn.status == TurnStatus.STOPPED or TextKey.HANDOVER_WRITE in turn.keys:
        return []
    user_direct = _user_chat_only(turn) or snap.run.side_chat
    if a.role in (Role.MONITOR, Role.AUDITOR):
        if not user_direct:
            return []
    elif a.role not in (Role.WORKER, Role.CRITIC, Role.MANAGER, Role.FIXER, Role.ADVISOR):
        return []
    body = turn.text or turn.detail
    failed = turn.status != TurnStatus.OK
    if failed and not body:
        body = str(turn.error or "Turn failed")
    if not body.strip():
        return []
    out = _Out(ev)
    if (a.role in (Role.MANAGER, Role.FIXER, Role.ADVISOR, Role.MONITOR, Role.AUDITOR) or user_direct or not snap.manager):
        out.add(ToUser, out.message(a.id, USER, body, turn=turn.id))
        return out.actions

    manager = snap.manager.id
    msg = out.message(a.id, manager, body, trigger=Trigger(a.role.value), turn=turn.id)
    asked = any(g.agent == a.id and g.source_turn == turn.id and g.answerer for g in snap.gates.values())
    open_question = any(g.agent == a.id and g.kind == C.GateKind.QUESTION for g in snap.open_gates())
    review = _review_for(snap, a, turn)
    # A negative verdict is review evidence, not a failed execution.
    cues = _NEGATED_FAILURE.sub("", body)
    issue = failed or (a.role == Role.WORKER and bool(_FAILURE.search(cues)))
    candidate, decision = summarizer.is_step1_launch_ack_candidate(
        cues, turn_started_job=bool(turn.started_jobs), called_ask=asked, turn_failed=issue)
    if not a.is_open:
        return [Send(msg), Drop(msg.id, DropReason.WORKER_CLOSED)]
    verdict = (a.role == Role.CRITIC and not failed and not asked
               and re.search(r"\b(?:PASS|FAIL|UNVERIFIED)\b", body))
    if open_question or (decision.urgent and not verdict):
        msg.urgent = True
    elif candidate and a.role == Role.WORKER and snap.open_jobs(a.id):
        # A durable deadline fails open after timeout, crash or restart.
        msg.classify_until = snap.now + summarizer.MAX_LAUNCH_ACK_TIMEOUT_S
    elif review and not snap.open_jobs(a.id):
        if a.role == Role.WORKER:
            critic = snap.agents.get(review.critic)
            if not critic or not critic.is_open or critic.detached:
                msg.urgent = True
                msg.body += "\n\nPaired review unavailable."
            else:
                request = out.message(manager, critic.id, review.instructions, trigger=Trigger.MANAGER)
                request.when_idle, request.review_id = True, review.dispatch_id
                progress = replace(review, worker_response=body, critic_message=request.id)
                return [Send(msg), Drop(msg.id, DropReason.SILENT), C.ReviewProgress(progress), Send(request)]
        elif review.critic_message:
            msg.body = combined_review(review.worker, review.worker_response, a.id, body)
            msg.combined = True
            out.actions.append(C.ReviewProgress(review, complete=True))
    if not msg.urgent and not msg.classify_until:
        pending = [m.batch_until for m in snap.messages.values() if m.open and m.batch_until > snap.now]
        msg.batch_until = min(pending, default=snap.now + snap.settings.batch_window_s)
    out.add(Send, msg)
    return out.actions
