"""Discussion turns share a session with independent background turns.
The old draft and XML transitions remain solely for legacy controllers.
"""
from __future__ import annotations

from dataclasses import replace
from typing import List, Sequence

from . import contracts as C
from .contracts import (Discussion, DiscussionPhase as P, DropReason, HoldReason, Refusal, Role, Snapshot,
                        TextKey as K, TextRef)

NAME = "discussion"
ROLES = (Role.MANAGER, Role.CRITIC)


def _refusal(event: C.UserCommand, why: Refusal) -> C.CommandReply:
    return C.CommandReply(event.id, False, TextRef(K.COMMAND_REFUSED, {"why": why.value}))


def _drafts(snap: Snapshot, agent: str) -> List[C.Message]:
    """What the agent wrote while the discussion was open, held until it ends."""
    return [m for m in snap.messages.values()
            if m.sender == agent and HoldReason.DRAFT in m.holds and m.drop is None]


def _asked_change(snap: Snapshot, agent: str) -> bool:
    """A milestone change request to the manager is still unanswered (MS-10, 11)."""
    return any(m.key == K.MILESTONE_CHANGE_REQUEST and m.recipient == agent and m.open for m in snap.messages.values())


class _Module:
    name = NAME

    def decide(self, snap: Snapshot, event: C.Event, prior: Sequence[C.Action] = ()) -> List[C.Action]:
        if isinstance(event, C.DiscussionStart):
            return self.start(snap, event)
        if isinstance(event, (C.DiscussionApply, C.DiscussionEnd)):
            return self.finish(snap, event)
        if isinstance(event, C.TerminalOpen):
            return self.terminal(snap, event, prior)
        if isinstance(event, C.TerminalRead):
            return self.terminal_read(snap, event)
        if isinstance(event, C.ChangeMilestones):
            return self.change(snap, event, prior)
        if isinstance(event, C.TurnEnded):
            return self.turn_ended(snap, event, prior)
        return []

    def target(self, snap: Snapshot, event: C.UserCommand):
        """(agent, refusal): the agent a command is about, or why it cannot be."""
        a = snap.agents.get(event.agent)
        if a is None:
            return None, Refusal.UNKNOWN
        if a.role not in ROLES:
            return None, Refusal.WRONG_ROLE  # DISC-6
        if not a.is_open:
            return None, Refusal.CLOSED
        return a, None

    def start(self, snap: Snapshot, ev: C.DiscussionStart) -> List[C.Action]:
        a, why = self.target(snap, ev)
        if why is None and a.id in snap.discussions:
            why = Refusal.ALREADY
        if why:
            return [_refusal(ev, why)]
        return [C.SetDiscussion(a.id, Discussion(a.id, started=snap.now, milestone_change=_asked_change(snap, a.id))),
                C.CommandReply(ev.id)]

    def finish(self, snap: Snapshot, ev) -> List[C.Action]:
        """Apply (DISC-3) or end (DISC-4). A discussion opened by a terminal stays while the terminal is open."""
        a, why = self.target(snap, ev)
        d = snap.discussions.get(ev.agent)
        if why is None and d is None:
            why = Refusal.NOT_OPEN
        elif why is None and d.phase != P.OPEN:
            why = Refusal.ALREADY
        elif why is None and ev.agent in snap.terminals:
            why = Refusal.TERMINAL_OPEN
        if why:
            return [_refusal(ev, why)]
        if snap.file_backed:
            actions = [C.SetDiscussion(a.id, None)]
            if isinstance(ev, C.DiscussionApply):
                for g in snap.open_gates():
                    if g.kind == C.GateKind.QUESTION:
                        actions.append(C.CloseGate(g.id, withdrawn=True))
                prompt = TextRef(K.DISCUSSION_APPLY, {"request": ev.text.strip(), "milestone_change": False})
                actions.append(C.Send(C.Message(C.new_id(NAME, ev), C.USER, a.id, text=prompt,
                                                trigger=C.Trigger.USER_CHAT, when_idle=True)))
            return actions + [C.CommandReply(ev.id)]
        drops = [C.Drop(m.id, DropReason.DRAFT_ENDED) for m in _drafts(snap, a.id)]  # the new message replaces them
        if isinstance(ev, C.DiscussionEnd):
            return drops + [C.SetDiscussion(a.id, None, end_notice=ev.id if a.role == Role.MANAGER else ""),
                            C.CommandReply(ev.id)]
        msg = C.Message(C.new_id(NAME, ev), C.USER, a.id, text=TextRef(K.DISCUSSION_APPLY, {"request": ev.text.strip(), "milestone_change": d.milestone_change}),
                        trigger=C.Trigger.USER_CHAT, when_idle=True)  # never joins a draft turn
        # The user settled the open prompts in discussion. Withdraw them rather than inventing
        # individual answers (especially an approval), and retire work held for the old decision.
        gates = snap.open_gates()
        if gates:
            drops.extend(C.CloseGate(g.id, withdrawn=True) for g in gates)
            drops.extend(C.Drop(m.id, DropReason.ANSWERED_GATES) for m in snap.messages.values()
                         if m.drop is None and not (m.sender == a.id and HoldReason.DRAFT in m.holds)
                         and (HoldReason.QUESTION in m.holds or HoldReason.GATES in m.holds))
            drops.extend(C.HoldDecision(m.id, None) for m in snap.milestones if m.held_decision is not None)
        return drops + [C.Send(msg), C.SetDiscussion(a.id, replace(d, phase=P.APPLYING, apply_message=msg.id)),
                        C.CommandReply(ev.id)]

    def terminal(self, snap: Snapshot, ev: C.TerminalOpen, prior: Sequence[C.Action]) -> List[C.Action]:
        """TERM-2: a terminal on the manager or critic starts a discussion."""
        a = snap.agents.get(ev.agent)
        opened = next((x.terminal for x in prior if isinstance(x, C.OpenTerminal) and x.terminal.agent == ev.agent), None)
        if not (opened and a and a.role in ROLES) or ev.agent in snap.discussions:
            return []
        return [C.SetDiscussion(a.id, Discussion(a.id, started=opened.opened, by_terminal=True,
                                                 milestone_change=_asked_change(snap, a.id)))]

    def terminal_read(self, snap: Snapshot, ev: C.TerminalRead) -> List[C.Action]:
        d = snap.discussions.get(ev.agent)
        if (not d or not d.by_terminal or d.phase != P.OPEN or ev.opened != d.started
                or ev.said or d.milestone_change or _drafts(snap, ev.agent)):
            return []
        if any(m.recipient == ev.agent and m.discussion_chat and m.created >= d.started
               for m in snap.messages.values()):
            return []
        return [C.SetDiscussion(ev.agent, None)]

    def change(self, snap: Snapshot, ev: C.ChangeMilestones, prior: Sequence[C.Action]) -> List[C.Action]:
        """MS-11: the user asked for a milestone change while a discussion with the manager is open (also one being
        applied): applying it opens the gate. Judged from the command itself, as milestones decides after this."""
        m = snap.manager
        d = snap.discussions.get(m.id) if m else None
        if not (d and not d.milestone_change and ev.text.strip() and snap.milestones):
            return []
        return [C.SetDiscussion(m.id, replace(d, milestone_change=True))]

    def turn_ended(self, snap: Snapshot, ev: C.TurnEnded, prior: Sequence[C.Action]) -> List[C.Action]:
        a, d = snap.agents.get(ev.agent), snap.discussions.get(ev.agent)
        t = snap.turns.get(ev.agent)
        if a is None or a.role not in ROLES or t is None:
            return []
        out: List[C.Action] = []
        if snap.file_backed:
            return []
        if snap.drafting(a.id):
            # DISC-1, 5: what it wrote to others during the discussion is dropped at once
            dropped = {x.message_id for x in prior if isinstance(x, C.Drop)}
            for x in prior:
                m = x.message if isinstance(x, C.Send) else None
                if m and m.sender == a.id and m.recipient not in (C.USER, a.id) and m.id not in dropped:
                    out.append(C.Drop(m.id, DropReason.DRAFT_ENDED))
        elif d and d.phase == P.APPLYING and d.apply_message in t.started_by + t.joined \
                and t.status == C.TurnStatus.OK:
            # the reply to the apply message ended: the discussion is over, drafts that were still being written go
            out += [C.Drop(m.id, DropReason.DRAFT_ENDED) for m in _drafts(snap, a.id)]
            out.append(C.SetDiscussion(a.id, None))
        return out


def module() -> _Module:
    return _Module()


def dispatch_block(snap: Snapshot, sender: str, recipient: str) -> str:
    """Check send_message at invocation time, even if the user just clicked End."""
    turn = snap.turns.get(sender)
    if turn and turn.status == C.TurnStatus.RUNNING and turn.discussion_turn:
        return f"not sent to {recipient}: discussion turn"
    return ""


def serialized(snap: Snapshot, agent: str) -> bool:
    """Keep the queue serialized through the last discussion turn and any queued Apply."""
    turn = snap.turns.get(agent)
    return bool(agent in snap.discussions or
                (turn and turn.status == C.TurnStatus.RUNNING and turn.discussion_turn) or
                any(m.recipient == agent and m.open and (m.discussion_chat or m.key == K.DISCUSSION_APPLY)
                    for m in snap.messages.values()))
