"""Milestones (docs/redesign.md 2.5): the list and its ids, the checklist file, the review trigger, the manager's
decision, approvals, changes and the end of a run. Pure: `decide(snapshot, event, prior)`. `state.json` (the snapshot's
milestone list) is the only store (MS-15); the checklist file is read by `read_checklist`, which the engine calls.

Text is never written here: messages carry text keys and values.
"""
from __future__ import annotations

import hashlib
import json
import re
from dataclasses import replace
from typing import Any, List, Optional, Sequence, Tuple

from .. import boards as B
from . import contracts as C
from .contracts import (Checklist, ChecklistStep, Milestone, MilestoneStatus as S, Snapshot, TextKey as K, TextRef)

NAME = "milestones"


# ------------------------------------------------------------------------------------------------ the checklist file


def read_checklist(path: str, text: Optional[str]) -> Checklist:
    """MS-1, 2: a step passes by itself when all its items are ticked; a missing, unreadable or empty file is not
    complete and says why in `error`."""
    if text is None:
        return Checklist(path=path, error="missing")
    parsed = B.parse_checklist(text)
    steps: List[ChecklistStep] = []
    if parsed["standing"]:  # items that hold for every step: shown as a step of their own
        steps.append(ChecklistStep("Standing rules", all(d for d, _ in parsed["standing"]), list(parsed["standing"])))
    for s in parsed["steps"]:
        steps.append(ChecklistStep(s["title"], B.step_done(s), list(s["items"])))
    if not steps:
        return Checklist(path=path, error="empty")
    # the digest follows the content that counts, not comments or spacing
    body = "\n".join(f"{s.title}|{int(s.done)}|" + "|".join(f"{int(d)}{t}" for d, t in s.items) for s in steps)
    return Checklist(path=path, digest=hashlib.sha1(body.encode("utf-8")).hexdigest()[:16], steps=steps,
                     complete=all(s.done for s in steps))


# ----------------------------------------------------------------------------------------------- reading a list

_LINE = re.compile(r"^\s*(?:\*\*)?(\d{1,3})[.)](?:\*\*)?\s+(\S.*)$")
_ID = re.compile(r"^[\[(]?\**(m\d+)\**[\])]?\s*[:—–-]?\s*(\S.*)$", re.I)


def parse_list(text: str) -> List[Tuple[str, str, str]]:
    """The first (longest) numbered list that starts at 1, as [(id or "", title, text)], text being what comes after "title -" (never the title again). Each line may start with an
    id (`m3`, `[m3]`, `(m3)`, `**m3**`), as in the list a change request shows (MS-10)."""
    best: List[str] = []
    cur: List[Tuple[int, str]] = []

    def close() -> None:
        nonlocal best, cur
        if len(cur) > len(best):
            best = [t for _, t in cur]
        cur = []

    for ln in (text or "").split("\n"):
        m = _LINE.match(ln)
        if m:
            n = int(m.group(1))
            if n == 1:
                close()
                cur = [(1, m.group(2))]
            elif cur and n == cur[-1][0] + 1:
                cur.append((n, m.group(2)))
        elif cur and ln.strip():
            if ln.startswith((" ", "\t")):
                cur[-1] = (cur[-1][0], cur[-1][1] + " " + ln.strip())  # a wrapped line
            else:
                close()
    close()
    out = []
    for line in best:
        mid = _ID.match(line.strip())
        mid_, clean = (mid.group(1).lower(), mid.group(2).strip()) if mid else ("", line.strip())
        parts = re.split(r"\s+[—–-]\s+|:\s+", clean, maxsplit=1)
        out.append((mid_, re.sub(r"[*_`]", "", parts[0]).strip(), parts[1].strip() if len(parts) > 1 else ""))
    return out


def rubric_path(run_dir: str, ms: Sequence[Milestone], m: Milestone) -> str:
    """In the run's folder, named by the milestone's position, as checklist_path (MS-12): the critic sees no id."""
    return f"{run_dir}/rubric-{m.file_index or [x.id for x in ms].index(m.id) + 1}.md"


def flow_dependencies(ms: Sequence[Milestone]) -> dict:
    """Project older sequential plans, including consecutive active parallel lanes, into a DAG."""
    result, previous, active = {}, [], []
    for m in ms:
        if m.status == S.DROPPED:
            continue
        if m.status == S.CURRENT:
            result[m.id] = list(m.flow_after) if m.flow_after is not None else list(previous)
            active.append(m.id)
        else:
            if active:
                previous, active = active, []
            result[m.id] = list(m.flow_after) if m.flow_after is not None else list(previous)
            previous = [m.id]
    return result


def flow_revision(ms: Sequence[Milestone]) -> str:
    body = [(m.id, m.status.value, m.flow_after) for m in ms]
    return hashlib.sha256(json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


def valid_flow(ids: Sequence[str], dependencies: dict) -> bool:
    """Every live milestone is named once and all dependencies lead forward through an acyclic graph."""
    if set(ids) != set(dependencies):
        return False
    remaining = set(ids)
    if any(len(parents) != len(set(parents)) or not set(parents) <= remaining or mid in parents
           for mid, parents in dependencies.items()):
        return False
    while remaining:
        ready = {mid for mid in remaining if not remaining.intersection(dependencies[mid])}
        if not ready:
            return False
        remaining -= ready
    return True


def _number(ms: Sequence[Milestone]) -> int:
    return max([int(m.id[1:]) for m in ms if m.id[1:].isdigit()] or [0]) + 1


def merge(old: Sequence[Milestone], listed: Sequence[Tuple[str, str, str]]) -> List[Milestone]:
    """MS-12: the list after a change. Finished milestones stay as they are; the current one is rewritten in place and
    stays first of the open ones; later ones follow the new order; new ones get the next ids; later ones left out are
    marked dropped (kept, ids never reused)."""
    graph_enabled = any(m.flow_after is not None for m in old)
    if graph_enabled:
        old = [replace(m, file_index=m.file_index or i + 1) for i, m in enumerate(old)]
    next_file = max([m.file_index for m in old] or [0]) + 1
    by_id = {m.id: m for m in old}
    nxt, seen, listed_open = _number(old), set(), []
    for mid, title, text in listed:
        o = by_id.get(mid)
        if o is not None and o.id not in seen:
            seen.add(o.id)
            if o.status != S.DONE:
                listed_open.append(replace(o, title=title, text=text, status=S.PENDING if o.status == S.DROPPED else o.status))
        else:
            listed_open.append(Milestone(f"m{nxt}", title, text, file_index=next_file if graph_enabled else 0))
            next_file += 1
            nxt += 1
    done = [m for m in old if m.status == S.DONE]
    current = [next((m for m in listed_open if m.id == o.id), o) for o in old if o.status == S.CURRENT]
    current_ids = {m.id for m in current}
    rest = [m for m in listed_open if m.id not in current_ids]
    dropped = [replace(m, status=S.DROPPED) for m in old if m.status in (S.PENDING, S.DROPPED) and m.id not in seen]
    result = done + current + rest + dropped
    if graph_enabled:
        live = {m.id for m in result if m.status != S.DROPPED}
        previous = flow_dependencies(old)

        def surviving_parents(parents: Sequence[str], seen: frozenset = frozenset()) -> List[str]:
            found = []
            for parent in parents:
                if parent in live:
                    found.append(parent)
                elif parent not in seen:
                    found.extend(surviving_parents(previous.get(parent, []), seen | {parent}))
            return list(dict.fromkeys(found))

        projected = flow_dependencies(result)
        result = [replace(m, flow_after=surviving_parents(projected.get(m.id, []))) for m in result]
    return result


# ----------------------------------------------------------------------------------------------------- the module


# the messages whose answer is a review of the milestone they name
REVIEW_ASKS = (K.GATE_ANSWERS, K.REVIEW_RUBRIC_MISSING, K.REVIEW_SCORE_LOW)

class _Module:
    name = NAME

    def decide(self, snap: Snapshot, event: C.Event, prior: Sequence[C.Action] = ()) -> List[C.Action]:
        return _Run(snap, event, prior).go()


def module() -> _Module:
    return _Module()


class _Run:
    """One event. `ms` is the list as it becomes; `out` the actions; a changed list is written once, at the end."""

    def __init__(self, snap: Snapshot, event: C.Event, prior: Sequence[C.Action]):
        self.snap, self.ev, self.prior = snap, event, prior
        self.ms: List[Milestone] = list(snap.milestones)
        self.out: List[C.Action] = []
        self.dirty, self.finished, self.n = False, snap.finished, 0
        self.approved_plan = False  # this event: the plan was approved (the start message says so)
        mgr = snap.manager
        self.manager = mgr.id if mgr else ""

    # ---- helpers
    def new_id(self) -> str:
        self.n += 1
        return C.new_id(NAME, self.ev, self.n - 1)

    def cur(self) -> Optional[Milestone]:
        return next((m for m in self.ms if m.status == S.CURRENT), None)

    def put(self, m: Milestone) -> None:
        self.ms = [m if x.id == m.id else x for x in self.ms]
        self.dirty = True

    def tell_manager(self, key: K, values: dict) -> None:
        msg = C.Message(self.new_id(), C.ORCH, self.manager, text=TextRef(key, values), trigger=C.Trigger.ORCH)
        self.out.append(C.Send(msg))

    def note(self, key: K, values: dict) -> None:
        self.out.append(C.ToUser(C.Message(self.new_id(), C.ORCH, C.USER, text=TextRef(key, values), needs_answer=False)))

    def checklist_path(self, m: Milestone) -> str:
        """In the run's folder, named by the milestone's position: the critic sees no id (MS-12)."""
        return f"{self.snap.run.run_dir}/checklist-{m.file_index or [x.id for x in self.ms].index(m.id) + 1}.md"

    def last_before(self, m: Milestone) -> str:
        """Title of the nearest finished milestone before `m`, or ""."""
        before = self.ms[:[x.id for x in self.ms].index(m.id)]
        return next((x.title for x in reversed(before) if x.status == S.DONE), "")

    def start_message(self, m: Milestone) -> None:
        self.tell_manager(K.MILESTONE_START, {"milestone": m.id, "title": m.title, "text": m.text,
                                              "checklist_path": m.checklist_path, "last_title": self.last_before(m),
                                              "approved_plan": self.approved_plan})

    def open_gate(self, kind: C.GateKind, mid: str = "") -> List[C.Gate]:
        return [g for g in self.snap.gates.values() if g.is_open and g.kind == kind and (not mid or g.milestone == mid)]

    # ---- the run
    def go(self) -> List[C.Action]:
        ev = self.ev
        if not self.manager:
            return []
        if isinstance(ev, C.ChangeMilestones):
            self.change_request(ev)
        elif isinstance(ev, C.UpdateTaskFlow):
            self.update_flow(ev)
        elif isinstance(ev, C.UpdateTaskOrder):
            self.update_task_order(ev)
        elif isinstance(ev, C.StartMilestone):
            self.start_request(ev)
        elif isinstance(ev, C.ReopenMilestone):
            self.reopen(ev)
        elif isinstance(ev, C.TurnEnded) and ev.agent == self.manager:
            self.manager_turn(ev)
        self.gate_closed()
        self.upkeep()
        if self.dirty:
            self.out.append(C.SetMilestones(tuple(self.ms)))
        if self.finished != self.snap.finished:
            self.out.append(C.SetFinished(self.finished))
        return self.out

    # ---- commands
    def refuse(self, why: C.Refusal) -> None:
        self.out.append(C.CommandReply(self.ev.id, False, TextRef(K.COMMAND_REFUSED, {"why": why.value})))

    def change_request(self, ev: C.ChangeMilestones) -> None:
        """MS-10: the user's words and the current list with ids, in one message to the manager."""
        if not ev.text.strip():
            return self.refuse(C.Refusal.EMPTY)
        if not self.ms:
            return self.refuse(C.Refusal.NOT_POSSIBLE)
        shown = [{"id": m.id, "title": m.title, "text": m.text, "status": m.status.value} for m in self.ms]
        msg = C.Message(self.new_id(), C.USER, self.manager, body=ev.text.strip(),
                        text=TextRef(K.MILESTONE_CHANGE_REQUEST, {"milestones": shown}), trigger=C.Trigger.USER_CHAT)
        self.out += [C.Send(msg), C.CommandReply(ev.id)]

    def start_request(self, ev: C.StartMilestone) -> None:
        m = next((x for x in self.ms if x.id == ev.milestone_id), None)
        if m is None:
            return self.refuse(C.Refusal.UNKNOWN)
        if m.status != S.PENDING:
            self.out.append(C.CommandReply(ev.id, False, TextRef(K.MILESTONE_START_STATUS,
                            {"milestone": m.id, "status": m.status.value})))
            return
        if m.flow_after is not None and not self.ready(m):
            done = {x.id for x in self.ms if x.status == S.DONE}
            waiting = ", ".join(mid for mid in flow_dependencies(self.ms).get(m.id, []) if mid not in done)
            self.out.append(C.CommandReply(ev.id, False, TextRef(K.MILESTONE_START_DEPENDENCIES,
                            {"milestone": m.id, "dependencies": waiting})))
            return
        self.start(m)
        self.out.append(C.CommandReply(ev.id))

    def update_flow(self, ev: C.UpdateTaskFlow) -> None:
        if ev.base != flow_revision(self.ms):
            return self.refuse(C.Refusal.FILE_CHANGED)
        ids = [m.id for m in self.ms]
        live = [m.id for m in self.ms if m.status != S.DROPPED]
        if len(ev.milestone_ids) != len(ids) or set(ev.milestone_ids) != set(ids) \
                or not valid_flow(live, ev.dependencies):
            return self.refuse(C.Refusal.NOT_POSSIBLE)
        stable = {m.id: replace(m, file_index=m.file_index or index + 1,
                  flow_after=list(ev.dependencies[m.id]) if m.id in ev.dependencies else [])
                  for index, m in enumerate(self.ms)}
        self.ms = [stable[mid] for mid in ev.milestone_ids]
        self.dirty = True
        self.out.append(C.CommandReply(ev.id))

    def update_task_order(self, ev: C.UpdateTaskOrder) -> None:
        m = next((m for m in self.ms if m.id == ev.milestone_id), None)
        if m is None:
            return self.refuse(C.Refusal.UNKNOWN)
        if ev.base != m.task_order:
            return self.refuse(C.Refusal.FILE_CHANGED)
        if len(ev.order) > 1000 or any(len(key) > 20000 or len(items) > 5000
                or len(items) != len(set(items)) or any(len(item) > 20000 for item in items)
                for key, items in ev.order.items()):
            return self.refuse(C.Refusal.NOT_POSSIBLE)
        self.put(replace(m, task_order={key: list(items) for key, items in ev.order.items()}))
        self.out.append(C.CommandReply(ev.id))

    def ready(self, m: Milestone) -> bool:
        done = {x.id for x in self.ms if x.status == S.DONE}
        return set(flow_dependencies(self.ms).get(m.id, [])) <= done

    def reopen(self, ev: C.ReopenMilestone) -> None:
        """MS-12, 14: a finished milestone becomes the current one again; the manager decides it again (docs/pairs.md)."""
        m = next((x for x in self.ms if x.id == ev.milestone_id), None)
        if m is None:
            return self.refuse(C.Refusal.UNKNOWN)
        if m.status != S.DONE:
            return self.refuse(C.Refusal.NOT_POSSIBLE)
        self.start(m)
        self.out.append(C.CommandReply(ev.id))

    # ---- what the manager wrote
    def took(self, t: C.Turn) -> List[C.Message]:
        return [self.snap.messages[i] for i in t.started_by + t.joined if i in self.snap.messages]

    def carried(self, msgs: List[C.Message]) -> List[C.Gate]:
        """The gates whose answers the turn's messages carried."""
        return [self.snap.gates[g] for m in msgs for g in m.gates if g in self.snap.gates]

    def in_change(self, t: C.Turn, msgs: List[C.Message]) -> Optional[str]:
        """Does the reply answer a milestone change request (MS-10)? "ask": the turn took the request itself or the
        apply message of a discussion that wants a change; "carried": it follows a gate answer; None: no."""
        snap, d = self.snap, self.snap.discussions.get(self.manager)
        def wants(m: C.Message) -> bool:  # a request, or the apply message of a discussion that wanted a change
            return m.key == K.MILESTONE_CHANGE_REQUEST or (m.key == K.DISCUSSION_APPLY and bool(m.text.values.get("milestone_change")))

        if any(wants(m) for m in msgs) or (d and d.milestone_change and any(m.id == d.apply_message for m in msgs)):
            return "ask"
        if any(m.key == K.MILESTONE_CHANGE_UNREADABLE for m in msgs):
            return "carried"
        for g in self.carried(msgs):
            if g.kind == C.GateKind.MILESTONE_CHANGE:
                return "carried"
            if g.kind == C.GateKind.QUESTION and any(
                    wants(x) and x.reply_turn == g.source_turn
                    for x in snap.messages.values()):
                return "carried"  # the manager asked first, the answer came back
        return None

    def manager_turn(self, ev: C.TurnEnded) -> None:
        snap, t = self.snap, self.snap.turns.get(self.manager)
        if t is None or t.reply is None or t.status != C.TurnStatus.OK or snap.drafting(self.manager):
            return
        r, msgs = t.reply, self.took(t)
        if not self.ms:
            return self.plan_reply(t, r, msgs)
        way = self.in_change(t, msgs)
        if way:
            return self.change_reply(t, r, msgs, way)
        self.decision(t, r, msgs)

    def plan_reply(self, t: C.Turn, r: C.Reply, msgs: List[C.Message]) -> None:
        """Until there is a plan, any reply with a numbered list (and no question) is read as one: a gate to approve,
        or at once by night (assumption 2)."""
        if r.questions:
            return
        listed = parse_list(r.untagged)
        if not listed:
            if any(m.key in (K.PLAN_REQUEST, K.PLAN_LIST_MISSING) for m in msgs):
                self.tell_manager(K.PLAN_LIST_MISSING, {})
            return
        plan = [Milestone(f"m{i + 1}", title, text) for i, (_, title, text) in enumerate(listed)]
        for g in self.open_gate(C.GateKind.PLAN):
            self.out.append(C.CloseGate(g.id, withdrawn=True))
        if self.snap.night or not self.snap.settings.approve_plan:
            if self.snap.night:
                self.out.append(C.RecordDecision("plan approved by night mode", self.manager, t.id))
            return self.start_plan(plan)
        self.out.append(C.OpenGate(C.Gate(
            self.new_id(), C.GateKind.PLAN, text=r.untagged, opened=self.snap.now, agent=self.manager,
            words=TextRef(K.GATE_PLAN, {"milestones": [f"{m.title} \u2014 {m.text}" if m.text else m.title for m in plan]}),
            source_turn=t.id, summary=r.summary, new=plan)))

    def start_plan(self, plan: List[Milestone]) -> None:
        self.ms, self.dirty = plan, True
        self.start(plan[0])

    def change_reply(self, t: C.Turn, r: C.Reply, msgs: List[C.Message], way: str) -> None:
        """MS-10, 11: the reply to a change request; nothing changes before the gate is approved. The rubric of a
        rewritten current milestone lives in the gate until then."""
        if r.questions:
            return  # the answer comes back (carried) and its reply is read
        listed = parse_list(r.untagged)
        known = {m.id for m in self.snap.milestones}
        if not any(i in known for i, _, _ in listed):  # no id of ours: it would duplicate everything
            if way == "ask" and not any(m.key == K.MILESTONE_CHANGE_UNREADABLE for m in msgs):
                self.tell_manager(K.MILESTONE_CHANGE_UNREADABLE, {"problem": C.Problem.EMPTY.value})
            return
        new = merge(self.snap.milestones, listed)
        old_cur = self.snap.review_milestone(r)
        new = [replace(m, rubric=list(r.rubric)) if old_cur and m.id == old_cur.id
               and (m.title, m.text) != (old_cur.title, old_cur.text) else m for m in new]
        for g in self.open_gate(C.GateKind.MILESTONE_CHANGE):
            self.out.append(C.CloseGate(g.id, withdrawn=True))
        self.out.append(C.OpenGate(C.Gate(
            self.new_id(), C.GateKind.MILESTONE_CHANGE, text=r.untagged, words=TextRef(K.GATE_MILESTONE_CHANGE, {}),
            opened=self.snap.now, agent=self.manager, source_turn=t.id, summary=r.summary,
            old=list(self.snap.milestones), new=new)))

    def asked(self, m: Milestone, msgs: List[C.Message], keys: tuple) -> bool:
        """Did the turn take in a message of these keys about this milestone (or answers that decide it again)?"""
        for x in msgs:
            v = x.text.values if x.text else {}
            if x.key in keys and v.get("milestone") == m.id \
                    and (v.get("title", m.title), v.get("text", m.text)) == (m.title, m.text):
                return True  # an old one of a rewritten milestone does not count (MS-13)
            if x.key == K.GATE_ANSWERS and K.GATE_ANSWERS in keys and v.get("decide_again") == m.title:
                return True
        return False

    def decision(self, t: C.Turn, r: C.Reply, msgs: List[C.Message]) -> None:
        """MS-6, 9: rubric and score are kept; ACCEPT opens the approval gate; REVISE changes nothing here. The manager
        runs the pairs and so says itself when a milestone is done (docs/pairs.md): a turn that began before the milestone
        never decides it. A PAUSE is held by gates and decided again."""
        m = self.snap.review_milestone(r)
        if m is None:
            if r.decision and any(x.status == S.CURRENT for x in self.ms):
                self.out.append(C.Send(C.Message(self.new_id(), C.ORCH, self.manager,
                    body='Name one active milestone in your decision, for example '
                         '<decision milestone="m3">ACCEPT</decision>. No milestone was accepted.',
                    trigger=C.Trigger.ORCH)))
            return
        if r.rubric:
            m = replace(m, rubric=list(r.rubric))
            self.put(m)
        if r.decision is None or m.accepted or self.open_gate(C.GateKind.MILESTONE, m.id):
            return
        if t.started < m.started:
            return
        if any(isinstance(a, C.HoldDecision) and a.milestone_id == m.id and a.decision is not None for a in self.prior):
            return
        if r.rubric:
            m = replace(m, rubric=list(r.rubric))
        m = replace(m, score=r.score if r.score is not None else m.score)
        self.put(m)
        if r.decision == C.Decision.ACCEPT:
            self.accept(m, t, r)

    def accept(self, m: Milestone, t: C.Turn, r: C.Reply) -> None:
        s = self.snap.settings
        if s.pass_score is not None and m.score is not None and m.score < s.pass_score:
            return self.tell_manager(K.REVIEW_SCORE_LOW, {"milestone": m.id,
                                                          "score": m.score, "pass_score": s.pass_score})
        m = replace(m, accepted=True, summary=r.summary or r.untagged)
        self.put(m)
        if s.approve_milestones and not self.snap.night:
            self.out.append(C.OpenGate(C.Gate(
                self.new_id(), C.GateKind.MILESTONE, text=r.untagged or r.text,
                words=TextRef(K.GATE_MILESTONE, {"milestone": m.id, "title": m.title, "score": m.score}),
                opened=self.snap.now, agent=self.manager, source_turn=t.id, milestone=m.id, summary=r.summary)))
        else:
            if self.snap.night:
                self.out.append(C.RecordDecision(f"{m.id} {m.title} approved by night mode", self.manager, t.id))
            self.advance(m)

    # ---- gates closed (read from `prior`)
    def gate_closed(self) -> None:
        """An approved change takes effect with its CloseGate; plan and milestone answers with the message that carries
        them to the manager (gates sends it once all answer gates are closed), so nothing moves while another gate
        is still open."""
        snap = self.snap
        if isinstance(self.ev, C.DiscussionApply):
            # An accepted milestone awaiting user review is editable again; only a later
            # decision can advance it.
            for m in [x for x in self.ms if x.status == S.CURRENT]:
                if any(isinstance(a, C.CloseGate) and a.withdrawn and
                         snap.gates[a.gate_id].kind == C.GateKind.MILESTONE and
                         snap.gates[a.gate_id].milestone == m.id for a in self.prior):
                    self.put(replace(m, accepted=False, held_decision=None))
        closing = {a.gate_id: a.answer for a in self.prior
                   if isinstance(a, C.CloseGate) and not a.withdrawn and a.answer is not None}
        for gid, ans in closing.items():
            g = snap.gates.get(gid)
            if g and g.is_open and g.kind == C.GateKind.MILESTONE_CHANGE and ans.approve:
                self.apply_change(g)
            elif g and g.is_open and g.kind == C.GateKind.MILESTONE \
                    and sum(m.status == S.CURRENT for m in snap.milestones) > 1:
                self.answered(g, bool(ans.approve))
        for a in self.prior:
            if isinstance(a, C.Send) and a.message.key == K.GATE_ANSWERS:
                started = []
                for gid in a.message.gates:
                    g = snap.gates.get(gid)
                    ans = closing.get(gid) or (g.answer if g else None)
                    if g and ans:
                        started.append(self.answered(g, bool(ans.approve)) and not (ans.text or "").strip())
                if len(started) == 1 and started[0]:  # a bare approval: the start message says it, in one turn
                    self.out.append(C.Drop(a.message.id, C.DropReason.MERGED))

    def answered(self, g: C.Gate, ok: bool) -> bool:
        """True when the approval started a milestone (its start message then tells the manager)."""
        if g.kind == C.GateKind.PLAN and ok and not self.ms and g.new:
            self.approved_plan = True
            self.start_plan([replace(m) for m in g.new])
            return True
        elif g.kind == C.GateKind.MILESTONE:
            m = next((m for m in self.ms if m.id == g.milestone and m.status == S.CURRENT), None)
            if m is None:
                return False
            if ok and m.accepted:
                return self.advance(m)
            elif not ok:
                self.put(replace(m, accepted=False))
        return False

    def apply_change(self, g: C.Gate) -> None:
        """MS-11 to 14: apply the approved list on what is there now."""
        old_current = [m for m in self.ms if m.status == S.CURRENT]
        listed = [(m.id, m.title, m.text) for m in g.new if m.status != S.DROPPED]
        self.ms, self.dirty = merge(self.ms, listed), True
        for old_cur in old_current:
            m = next(x for x in self.ms if x.id == old_cur.id)
            if (m.title, m.text) != (old_cur.title, old_cur.text):
                proposed = next((x for x in g.new if x.id == m.id), None)
                open_gates = self.open_gate(C.GateKind.MILESTONE, m.id)
                reviewing = bool(m.accepted or open_gates)
                for og in open_gates:  # MS-13
                    self.out.append(C.CloseGate(og.id, withdrawn=True))
                if reviewing:
                    self.note(K.NOTE_REVIEW_WITHDRAWN, {"milestone": m.id, "title": m.title})
                # a rewritten milestone is decided again from the start
                self.put(replace(m, rubric=list(proposed.rubric) if proposed else [], score=None, accepted=False,
                                 summary=""))
        if self.cur() is None:  # added after the last one (MS-14): starts like any other
            if any(x.flow_after is not None for x in self.ms):
                for nxt in [x for x in self.ms if x.status == S.PENDING and self.ready(x)]:
                    self.start(nxt)
            else:
                nxt = next((x for x in self.ms if x.status == S.PENDING), None)
                if nxt:
                    self.start(nxt)

    # ---- starting and ending milestones
    def start(self, m: Milestone) -> None:
        """The milestone becomes the current one; the manager gets the usual first message (its reply carries the
        rubric)."""
        # Starting another lane must not compact the sessions doing the existing work.
        refreshed = list(self.snap.agents) if self.cur() or not any(x.status == S.DONE for x in self.ms) else []
        m = replace(m, status=S.CURRENT, started=self.snap.now, ended=0.0, accepted=False,
                    refreshed=refreshed)
        m = replace(m, checklist_path=m.checklist_path or self.checklist_path(m))
        self.put(m)
        self.finished = False
        self.start_message(m)

    def advance(self, m: Milestone) -> bool:
        self.put(replace(m, status=S.DONE, ended=self.snap.now))
        if any(x.flow_after is not None for x in self.ms):
            ready = [x for x in self.ms if x.status == S.PENDING and self.ready(x)]
            for nxt in ready:
                self.start(nxt)
            if not any(x.status in (S.CURRENT, S.PENDING) for x in self.ms):
                self.finished = True
                self.note(K.NOTE_FINISHED, {})
            return bool(ready)
        if self.cur():
            return False  # finish the active lanes before starting the next pending milestone
        nxt = next((x for x in self.ms if x.status == S.PENDING), None)
        if nxt:
            self.start(nxt)
            return True
        self.finished = True  # MS-14: the run stays open
        self.note(K.NOTE_FINISHED, {})
        return False

    # ---- what holds in any event
    def upkeep(self) -> None:
        snap, m = self.snap, self.cur()
        if m is None:
            # no goal yet: the manager waits for it (the goal file is read when the run starts)
            if snap.run.goal.strip() and not self.ms and not self.open_gate(C.GateKind.PLAN) \
                    and not any(x.key == K.PLAN_REQUEST for x in snap.messages.values()):
                self.tell_manager(K.PLAN_REQUEST, {"goal": snap.run.goal})
            return
        if m.id not in {x.id for x in snap.milestones} or snap.milestone is None or snap.milestone.id != m.id:
            return  # started in this event: it is looked at in the next one
        self.refresh()

    def refresh(self) -> None:
        """Assumption 3: at a milestone start, each agent's session is compacted or renewed once it is settled. An agent
        with no session, or one that began after the milestone, needs none; one that is busy with something else
        (held, switching, retrying, in a terminal or a discussion) is left for later."""
        snap, m, done = self.snap, self.cur(), []
        if sum(x.status == S.CURRENT for x in self.ms) > 1:
            return  # parallel work shares sessions; do not compact them between lanes
        if not any(x.status == S.DONE and 0 < x.ended <= m.started for x in self.ms):
            return  # the first milestone starts on new sessions
        for a in snap.agents.values():
            if a.id in m.refreshed or a.role in (C.Role.MONITOR, C.Role.AUDITOR):
                continue
            mode = a.fresh_session or ("never" if a.role == C.Role.MANAGER else "compact")
            if mode == "never" or not a.is_open or a.session is None or a.session.started > m.started:
                done.append(a.id)
            elif a.holds or a.switch or a.retry or a.id in snap.terminals or a.id in snap.discussions:
                continue
            elif snap.settled(a.id):
                self.out.append(C.RefreshSession(a.id, mode))
                done.append(a.id)
        if done:
            self.put(replace(m, refreshed=m.refreshed + done))
