"""Gates (GATE-1, 3..9; MS-8, 9 gate part): questions, pauses, answers and the held review decision. Pure.

The manager's reply opens question and pause gates and holds an ACCEPT or REVISE while answer gates are open. A user's
answer closes its gate; once no answer gate is open, all answers go to the manager in one message (GATE-4), the
messages held for them are dropped, and a held decision is lifted. Plan, milestone and change gates are opened by
milestones; here only their answers are taken.
"""
from __future__ import annotations

from dataclasses import dataclass, field, replace

from typing import Any, Dict, List, Optional, Sequence

from . import contracts as C

from .contracts import (
    ANSWER_GATES, Action, Answer, CloseGate, CommandReply, Decision, Drop, DropReason, Event, Gate, GateAnswer,
    GateKind, Hold, HoldDecision, HoldReason, Message, OpenGate, Refusal, RecordDecision, Role, Send, Snapshot, Tell, TextKey,
    TextRef, Trigger, TurnEnded, TurnStatus, USER, new_id, ORCH)

NAME = "gates"


def decide(snap: Snapshot, event: Event, prior: Sequence[Action] = ()) -> List[Action]:
    if isinstance(event, TurnEnded):
        return [] if snap.file_backed else _manager_reply(snap, event, prior)
    if isinstance(event, GateAnswer):
        return _answer(snap, event)
    return _send_answers(snap, event, [], None)


# ------------------------------------------------------------------------------------------------ manager reply


def _manager_reply(snap: Snapshot, ev: TurnEnded, prior: Sequence[Action]) -> List[Action]:
    """GATE-1, 6, 7; MS-8, 9. Nothing has effect in a discussion (assumption 4); only the manager's words count
    (GATE-8)."""
    agent, turn = snap.agents.get(ev.agent), snap.turns.get(ev.agent)
    if (agent is None or agent.role != Role.MANAGER or turn is None or turn.reply is None
            or turn.status != TurnStatus.OK or snap.drafting(ev.agent)):
        return []
    reply, acts, n = turn.reply, [], 0
    ms = snap.milestone
    opened = 0
    context = []
    if reply.questions and not snap.night:
        inputs = (snap.messages[i] for i in turn.started_by + turn.joined if i in snap.messages)
        context = snap.question_context(ev.agent, inputs)
    for q in reply.questions:
        gid = new_id(NAME, ev, n)
        n += 1
        if snap.night:  # the manager's own recommendation acts at once
            acts.append(RecordDecision(_night_text(q.text, q.options), ev.agent, turn.id))
            continue
        acts.append(OpenGate(Gate(gid, GateKind.QUESTION, q.text, None, list(q.options), ev.at, 0.0, ev.agent,
                                  None, turn.id, ms.id if ms and reply.decision else "", reply.summary, context=context)))
        opened += 1
    pauses = list(reply.pauses) + ([""] if reply.decision == Decision.PAUSE and not reply.pauses else [])
    for text in pauses:  # every pause opens a pause gate (GATE-9); `decision PAUSE` works the same (MS-8)
        gid = new_id(NAME, ev, n)
        n += 1
        acts.append(OpenGate(Gate(gid, GateKind.PAUSE, text, None, [], ev.at, 0.0, ev.agent, None, turn.id,
                                  ms.id if ms and reply.decision else "", reply.summary)))
        opened += 1
    if ms and reply.decision:
        if reply.decision == Decision.PAUSE or opened or snap.open_gates(answer_only=True):
            acts.append(HoldDecision(ms.id, reply.decision))
            if reply.decision != Decision.PAUSE:  # the message of a held ACCEPT/REVISE waits too (MS-9)
                acts += [Hold(a.message.id, HoldReason.GATES) for a in prior
                         if type(a) in (Send, Tell) and a.message.recipient != USER
                         and (a.message.sender == ev.agent or a.message.key == TextKey.DIRECT_MESSAGE_NOTICE)]
    return acts


def _night_text(question: str, options: List[str]) -> str:
    return question + "".join(f"\n- {o}" for o in options)


# ------------------------------------------------------------------------------------------------ user answers


def _refuse(cmd: Any, why: Refusal) -> List[Action]:
    return [CommandReply(cmd.id, False, TextRef(TextKey.COMMAND_REFUSED, {"why": why}))]


def _answer(snap: Snapshot, cmd: GateAnswer) -> List[Action]:
    g = snap.gates.get(cmd.gate_id)
    if g is None:
        return _refuse(cmd, Refusal.UNKNOWN)
    if not g.is_open:
        return _refuse(cmd, Refusal.CLOSED)
    if cmd.discuss:
        if cmd.text or cmd.option is not None or cmd.approve is not None:
            return _refuse(cmd, Refusal.UNKNOWN)
        try:
            return discuss(snap, g.id) + [CommandReply(cmd.id)]
        except ValueError:
            return _refuse(cmd, Refusal.WRONG_ROLE)
    if g.answerer:
        if cmd.approve is not None:
            return _refuse(cmd, Refusal.UNKNOWN)
        try:
            return answer_question(snap, g.id, USER, cmd.text, cmd.option) + [CommandReply(cmd.id)]
        except ValueError:
            return _refuse(cmd, Refusal.WRONG_ROLE if g.answerer != USER else Refusal.EMPTY)
    text = cmd.text.strip()
    if cmd.option is not None and not 0 <= cmd.option < len(g.options):
        return _refuse(cmd, Refusal.UNKNOWN)
    given = bool(text) or cmd.option is not None or cmd.approve is not None
    if g.kind in (GateKind.QUESTION, GateKind.PLAN, GateKind.MILESTONE, GateKind.MILESTONE_CHANGE) and not given:
        return _refuse(cmd, Refusal.EMPTY)
    approve = cmd.approve
    if approve is None and g.kind in (GateKind.PLAN, GateKind.MILESTONE, GateKind.MILESTONE_CHANGE):
        approve = False  # words only: a request for changes
    answer = Answer(text, cmd.option, approve, cmd.at)
    acts: List[Action] = [CloseGate(g.id, answer)]
    if g.kind in (GateKind.QUESTION, GateKind.PLAN, GateKind.MILESTONE, GateKind.MILESTONE_CHANGE):
        acts.append(RecordDecision(_answer_text(g, answer), USER, g.id))
    acts.append(CommandReply(cmd.id))
    return _send_answers(snap, cmd, acts, g.id, answer)


def _words(g: Gate, a: Answer) -> str:
    """The option and the text both: "option: text"."""
    option = g.options[a.option] if a.option is not None and a.option < len(g.options) else ""
    return ": ".join(x for x in (option, a.text) if x)


def _answer_text(g: Gate, a: Answer) -> str:
    verdict = {True: "approved", False: "not approved", None: ""}[a.approve]
    return ": ".join(x for x in (g.text, _words(g, a), verdict) if x)


def _entry(g: Gate, a: Answer) -> Dict[str, Any]:
    return {"kind": g.kind, "question": g.text, "answer": _words(g, a), "approve": a.approve}


# -------------------------------------------------------------------------------------- the one answer message


def _send_answers(snap: Snapshot, ev: Event, acts: List[Action], closing: Optional[str],
                  answer: Optional[Answer] = None) -> List[Action]:
    """GATE-4: once no answer gate is open and an answer is unsent (or a decision waits), one message to the manager."""
    manager = snap.manager
    if manager is None:
        return acts
    still_open = [g for g in snap.open_gates(answer_only=True) if g.id != closing and not g.answerer]
    if still_open:
        return acts
    entries, ids = [], []
    for g in sorted(snap.gates.values(), key=lambda g: (g.opened, g.id)):
        if g.answerer:
            continue
        a = answer if g.id == closing else g.answer
        if g.id == closing or (g.closed and not g.withdrawn):
            if a is not None and not g.sent_in and _carries(g, a):
                entries.append(_entry(g, a))
                ids.append(g.id)
    held = [m for m in snap.messages.values()
            if m.drop is None and (HoldReason.QUESTION in m.holds or HoldReason.GATES in m.holds)]
    waiting = [m for m in snap.milestones if m.held_decision is not None]
    approved = {snap.gates[i].milestone for i in ids if snap.gates[i].kind == GateKind.MILESTONE
                and (answer if i == closing else snap.gates[i].answer).approve}
    again_ms = [m for m in waiting if m.id not in approved]  # an approved milestone needs no new decision
    if not entries and not waiting:
        return acts
    unsent = [{"to": m.recipient, "body": m.body} for m in held if m.sender != ORCH]
    again = again_ms[0].title if again_ms else ""
    msg = Message(new_id(NAME, ev, 10), ORCH, manager.id, "",
                  TextRef(TextKey.GATE_ANSWERS, {"answers": entries, "unsent": unsent, "decide_again": again}),
                  True, Trigger.GATE_ANSWER, gates=ids)
    acts = acts + [Send(msg)]
    acts += [Drop(m.id, DropReason.ANSWERED_GATES) for m in held]
    acts += [HoldDecision(m.id, None) for m in waiting]
    return acts


def _carries(g: Gate, a: Answer) -> bool:
    """An answer gate's answer goes to the manager (a pause only when words came with it); so does any text."""
    return (g.kind in ANSWER_GATES and (g.kind != GateKind.PAUSE or bool(a.text))) or bool(a.text)


class _Module:
    name = NAME

    def decide(self, snap: Snapshot, event: Event, prior: Sequence[Action] = ()) -> List[Action]:
        return decide(snap, event, prior)


def module() -> _Module:
    return _Module()


@dataclass
class StopStatus:
    paused: bool = False
    causes: List[C.GateCause] = field(default_factory=list)
    since: float = 0.0

    @classmethod
    def of(cls, snap: Snapshot):
        stops = [g for g in snap.open_gates() if g.kind in (GateKind.PAUSE, GateKind.OPERATIONAL)]
        return cls(snap.paused, [g.cause for g in stops if g.cause], min((g.opened for g in stops), default=0.0))


def ask(snap: Snapshot, agent: str, question: str, options=None, *, gate_id: str) -> List[Action]:
    """Nonblocking tool receipt. The tool caller supplies identity, never the recipient."""
    asker = snap.agents.get(agent)
    if not asker or not asker.is_open or asker.role not in (Role.MANAGER, Role.WORKER, Role.CRITIC):
        raise ValueError("Only an open manager, worker or critic can ask")
    if not isinstance(question, str) or not question.strip():
        raise ValueError("Provide a nonempty question")
    if options is not None and (not isinstance(options, (list, tuple)) or not 2 <= len(options) <= 6
                                or any(not isinstance(o, str) or not o.strip() for o in options)):
        raise ValueError("Omit options or provide 2–6 nonempty strings")
    choices = [o.strip() for o in options or ()]
    recommendations = [i for i, o in enumerate(choices) if o.endswith("(Recommended)")]
    if len(recommendations) > 1 or any(not o.removesuffix("(Recommended)").strip() for o in choices):
        raise ValueError("Use (Recommended) after at most one nonempty choice")
    if not isinstance(gate_id, str) or not gate_id.strip() or gate_id in snap.gates:
        raise ValueError("Question ID is missing or already used")
    if not snap.manager or not snap.manager.is_open:
        raise ValueError("No manager available to answer")
    recipient = USER if asker.role == Role.MANAGER else snap.manager.id
    turn = snap.turns.get(agent)
    ref = asker.switch.new if asker.switch and asker.switch.step == C.SwitchStep.CONFIRMING else asker.session
    gate = Gate(gate_id, text=question.strip(), agent=agent, options=choices, answerer=recipient,
                opened=snap.now, source_turn=turn.id if turn else "",
                session_key=ref.session_key if ref else asker.session_key, session_id=ref.session_id if ref else "",
                recommended=recommendations[0] if recommendations else None)
    out = [OpenGate(gate)]
    if recipient != USER:
        body = "\n".join([gate.text] + [f"- {o}" for o in choices])
        out.append(Send(Message(new_id("ask", C.EngineEvent(uid=gate.id)), agent, recipient, body, question_id=gate.id,
                                trigger=Trigger.CRITIC if asker.role == Role.CRITIC else Trigger.WORKER)))
    return out


def answer_question(snap: Snapshot, gate_id: str, actor: str, text="", option=None) -> List[Action]:
    g = snap.gates.get(gate_id)
    if not g or not g.is_open or not g.answerer or g.kind != GateKind.QUESTION or actor != g.answerer:
        raise ValueError("Open question required for this answerer")
    if not isinstance(text, str) or (not text.strip() and option is None):
        raise ValueError("Choose an option or enter an answer")
    if option is not None and (type(option) is not int or not 0 <= option < len(g.options)):
        raise ValueError("Choose one of the listed options")
    answer = Answer(text.strip(), option, at=snap.now)
    msg = Message(new_id("answer", C.EngineEvent(uid=g.id)), actor, g.agent, _answer_text(g, answer),
                  gates=[g.id],
                  question_id=g.id, trigger=Trigger.GATE_ANSWER, when_idle=True,
                  target_session_key=g.session_key, target_session_id=g.session_id)
    return [CloseGate(g.id, answer, resolution="answered"), Send(msg)]


def discuss(snap: Snapshot, gate_id: str) -> List[Action]:
    g = snap.gates.get(gate_id)
    if (not g or not g.is_open or g.kind != GateKind.QUESTION or g.answerer not in ("", USER)
            or not snap.manager or g.agent != snap.manager.id):
        raise ValueError("Choose an open user-facing manager question")
    d = snap.discussions.get(g.agent) or C.Discussion(g.agent, started=snap.now)
    if d.phase != C.DiscussionPhase.OPEN:
        raise ValueError("Discussion is already closing")
    return [CloseGate(g.id, withdrawn=True, resolution="moved_to_discussion"),
            C.SetDiscussion(g.agent, replace(d, question_ids=d.question_ids + [g.id]))]
