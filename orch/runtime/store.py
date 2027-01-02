"""The store (package B): the state of a run, and the only code that changes it.

Files in the run folder
  state.json        everything, replaced in one atomic write; `runtime` holds the records, the other keys are for the old
                    readers (report, audit, commands)
  state.prev.json   the write before it, used if state.json cannot be read
  ledger.jsonl      the ledger: closed messages that left the state (one line each; the last line of an id counts)
  archive.jsonl     gates, jobs and handled event keys that left the state
  rounds/rNNN/      turns.jsonl: each turn's record, one line when it starts and one when it ends (the last line of
                    a turn counts); tNN-<agent>.output.md: what agents are given the path of. Runs before this
                    layout have tNN-<agent>.{json,input.md,output.md} instead; readers take both.
  commands/replies.jsonl   the answers of the dashboard's commands, {"id", "reply"}; older ones are files in
                    commands/replies/
  locks/run.lock    one Orch per run

How the engine uses it, per event (steps of contracts.py)
  1. ev = store.begin(event)                      None: handled before. Saves it as pending, with its facts.
  2. modules decide on store.snapshot() and ev
  3. intents = store.apply(ev, actions)           one save: actions, intents, "handled"
  4. performs the intents; store.begin_send(id, text, given) right before Adapter.send(); store.intent_done(intent.id)
After a start: first decide store.pending (if any), then perform store.unfinished(), `in_doubt` messages with arrived().

A change is made on copies and takes effect only when its write succeeded, so a snapshot once given out never changes,
and an error in the middle changes nothing.
"""
from __future__ import annotations

import copy
import datetime as _dt
import errno
import hashlib
import json
import os
import re
import tempfile
import threading
import time
import uuid
from contextlib import contextmanager
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Callable, Dict, Iterator, List, Optional, Sequence, Set, Tuple, TypeVar

from .. import boards as B
from . import contracts as C, discussion, gates, golden, milestones
from ..recorder import Recorder
from ..report import cost_basis, endpoint_host
from .models import same_model
from . import remote_jobs
from .job_descriptions import description as job_description
from .contracts import AddRemoteJob, SetJobReceipt, JobReceiptChecked
from .contracts import (
    CONTRACT_VERSION, USER, InterruptTurn, Action, AddWorker, AdvanceSwitch, Agent, AgentEvent, AskManagerToCheck,
    Assignment, CheckSwitchSession, Checklist, Clock, CloseGate, CloseTerminal, CommandReply, CountRound, Discarded,
    DiscussionPhase, Drop, DropReason, Ending, Event, FailAgent, Gate, GateKind, GoldenBoard, Hold, HoldAgent, HoldDecision, HoldReason, Intent,
    IntentState, Job, JobEnded, JobNoticed, JobsChecked, JobStarted, JobState, MarkFailed, MarkLost, Message,
    MessageStatus, Milestone, ModelChange, ModelReported, OpenGate, OpenTerminal, ProcessExited, ProcRef,
    PrepareInsertion, QueueModel, Received, RecordDecision, RouteChanged, SwitchSessionChecked, CompactWorkerSession, RefreshSession, Reject, Release, ReleaseAgent, Reply, ReportJob, Resend, ResetSilence,
    RestartSession, Retry, Role, SaveChoice, Send, SendFailed, SessionChange, SessionChanged, SessionRef,
    AssignmentSummary, FixerSchedule, SetDiscussion, SetFinished, SetLifecycle, SetMilestones, SetWatch, Lifecycle, SmokeTest, Snapshot,
    StartAgents, StartSwitch, StopAgents, StopJob, SwitchReason, SwitchStep, Tell, Text, TextKey, Tick, ToolEnd,
    ToolStart, Trigger, Turn, TurnEnded, TurnStarted, TurnStatus, WakeWorker, ResumeAgents, from_dict, redact, to_dict)

KEEP_MESSAGES, KEEP_GATES, KEEP_JOBS, KEEP_INTENTS = 300, 50, 50, 50  # closed ones kept in the state
KEEP_KEYS = 2000  # handled event keys kept in the state; half of them move to the archive when it is full
PROTOCOL = "runtime-1"  # `communication_protocol` of the turn files

PASSING = (Text, ToolStart, ToolEnd, Tick)  # progress may repeat and is not saved one by one; a Tick has no replay
OPENING = (SwitchStep.OPENING, SwitchStep.CONFIRMING)
# the actions with an "Engine:" line (a Send to the user has none)
ENGINE_ACTIONS = (InterruptTurn, Send, Release, Resend, ReleaseAgent, RecordDecision, StartSwitch, AdvanceSwitch, RestartSession,
                  CompactWorkerSession, RefreshSession, SmokeTest, CheckSwitchSession, SaveChoice, FailAgent, AddWorker, SetLifecycle, StopJob,
                  OpenTerminal, CloseTerminal, CommandReply)
# what whoever creates a message fixes; the store raises if a known id comes with another content
FIXED = ("sender", "recipient", "body", "text", "needs_answer", "trigger", "turn", "gates", "continues", "when_idle", "via_cli",
         "question_id", "target_session_key", "target_session_id", "review", "critic_instructions",
         "skills", "urgent", "review_id", "combined", "mirror_id")

T = TypeVar("T")

PASSING_SAVE_INTERVAL = 30.0  # seconds: unsaved progress is written with the next saved change, or by a Tick after this


def command_reply_path(run_dir: Path, command_id: str) -> Path:
    """Where a run before replies.jsonl kept the answer of a command."""
    return run_dir / "commands" / "replies" / (hashlib.sha256(command_id.encode()).hexdigest() + ".json")


def replies_path(run_dir: Path) -> Path:
    return run_dir / "commands" / "replies.jsonl"


def append_reply(run_dir: Path, command_id: str, reply: Dict[str, Any]) -> None:
    """One line per answer; flushed, not fsynced: an answer is a courtesy copy of what the state records."""
    path = replies_path(run_dir)
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "ab") as f:
        f.write((json.dumps({"id": command_id, "reply": reply}, ensure_ascii=False, default=str) + "\n")
                .encode("utf-8", "replace"))
        f.flush()


def read_reply(run_dir: Path, command_id: str) -> Optional[Dict[str, Any]]:
    """The answer of a command: its file in an old run, else its last line in replies.jsonl."""
    old = _read_json(command_reply_path(run_dir, command_id))
    if old is not None:
        return old
    try:
        with replies_path(run_dir).open("rb") as f:
            lines = f.read().split(b"\n")
    except OSError:
        return None
    found = None
    for raw in lines:
        if not raw:  # the last line, or one a crash tore: nothing after it counts
            break
        try:
            d = json.loads(raw)
        except ValueError:
            continue
        if isinstance(d, dict) and d.get("id") == command_id and isinstance(d.get("reply"), dict):
            found = d["reply"]
    return found


def read_turns(rdir: Path) -> List[Dict[str, Any]]:
    """The records of one round's turns, by turn id: turns.jsonl and the t*.json files of runs before it. The last
    record of a turn counts."""
    out: Dict[str, Dict[str, Any]] = {}
    for p in sorted(rdir.glob("t*.json")) if rdir.is_dir() else []:
        d = _read_json(p)
        if d is not None and "turn_id" in d:
            out[str(d["turn_id"])] = d
    try:
        with (rdir / "turns.jsonl").open("rb") as f:
            for raw in f:
                if not raw.endswith(b"\n"):
                    break
                try:
                    d = json.loads(raw)
                except ValueError:
                    continue
                if isinstance(d, dict) and "turn_id" in d:
                    out[str(d["turn_id"])] = d
    except OSError:
        pass
    return [out[k] for k in sorted(out)]


class StoreError(Exception):
    """A broken state file, a run another Orch has open, or a call that breaks the order of one event."""


@dataclass
class State:
    """What state.json holds under `runtime`."""
    snap: Snapshot = field(default_factory=Snapshot)
    kept: Dict[str, Turn] = field(default_factory=dict)  # older turns somebody still needs, by id
    intents: Dict[str, Intent] = field(default_factory=dict)
    pending: Optional[Event] = None  # its facts are applied, the modules' actions not yet
    handled: List[str] = field(default_factory=list)  # event keys, oldest first; the rest: archive
    seq: int = 0  # Message.seq
    round: int = 1  # of the next turn's id; never goes back (Snapshot.rounds may)
    turn_no: int = 0  # turns in this round
    turn_counts: Dict[str, int] = field(default_factory=dict)
    session_turns: Dict[str, int] = field(default_factory=dict)  # by session id
    session_costs: Dict[str, float] = field(default_factory=dict)  # running total a CLI reported, by session id
    cost_usd: float = 0.0
    cost_estimate_usd: float = 0.0
    v2_migrated: bool = False
    slots_assigned: bool = False  # one-time migration of legacy raw-ID display names to stable slots


def _assign_initial_slots(snap: Snapshot) -> None:
    """Keep canonical numbered/legacy agents strictly mapped 1:1 (display == id); never renumber."""
    for a in snap.agents.values():
        if a.lifecycle != Lifecycle.DELETED and C.is_numbered_agent_id(a.id):
            a.display = a.id


def _clean(x: Any) -> Any:
    """Stored form without keys in the error texts."""
    if isinstance(x, dict):
        return {k: redact(v) if k in ("error", "detail", "why", "reason", "trigger_error") and isinstance(v, str) else _clean(v)
                for k, v in x.items()}
    return [_clean(v) for v in x] if isinstance(x, list) else x


def _take(obj: T) -> T:
    """An own copy exactly as it would be read back: no options, no keys."""
    return from_dict(type(obj), _clean(to_dict(obj)))


def _add(items: List[T], *new: T) -> None:
    items.extend(x for x in dict.fromkeys(new) if x not in items)


def _iso(t: float) -> Optional[str]:
    return _dt.datetime.fromtimestamp(t).astimezone().isoformat(timespec="seconds") if t else None


# ----------------------------------------------------------------------------------------------- the "Store:" lines


class _Change:
    """One change of the state, on copies. Methods _on_<Event> are the facts, _do_<Action> the actions."""

    def __init__(self, store: "Store", now: float):
        st, s = store.state, store.state.snap
        self.store, self.now = store, now
        self.s = replace(s, agents=dict(s.agents), messages=dict(s.messages), turns=dict(s.turns), gates=dict(s.gates),
                         jobs=dict(s.jobs), discussions=dict(s.discussions), terminals=dict(s.terminals),
                         watch=dict(s.watch), milestones=copy.deepcopy(s.milestones), silence=replace(s.silence),
                         golden=replace(s.golden))
        self.st = replace(st, snap=self.s, kept=dict(st.kept), intents=dict(st.intents), handled=list(st.handled),
                          turn_counts=dict(st.turn_counts), session_turns=dict(st.session_turns),
                          session_costs=dict(st.session_costs))
        self.owned: Set[Tuple[int, str]] = set()
        self.created: List[str] = []  # message ids
        self.files: List[Dict[str, Any]] = []  # turn records to write
        self.save = True

    def _own(self, box: Dict[str, T], key: str) -> Optional[T]:
        """The record, as a copy this change may write to."""
        if key in box and (id(box), key) not in self.owned:
            box[key] = copy.deepcopy(box[key])
            self.owned.add((id(box), key))
        return box.get(key)

    def agent(self, i: str) -> Optional[Agent]:
        return self._own(self.s.agents, i)

    def known(self, i: str) -> Agent:
        a = self.agent(i)
        if a is None:
            raise StoreError(f"no agent {i}")
        return a

    def message(self, i: str) -> Optional[Message]:
        return self._own(self.s.messages, i)

    def job(self, i: str) -> Optional[Job]:
        return self._own(self.s.jobs, i)

    def gate(self, i: str) -> Optional[Gate]:
        return self._own(self.s.gates, i)

    def open_turn(self, agent: str) -> Optional[Turn]:
        t = self.s.turns.get(agent)
        return self._own(self.s.turns, agent) if t and t.status == TurnStatus.RUNNING else None

    def milestone(self, i: str) -> Optional[Milestone]:
        return next((m for m in self.s.milestones if m.id == i), None)

    # ------------------------------------------------------------------------------------------ facts

    def facts(self, ev: Event) -> None:
        do = getattr(self, "_on_" + type(ev).__name__, None)
        a = self.agent(ev.agent)
        if isinstance(ev, AgentEvent) and a:
            if ev.pos and a.proc and a.proc.stream == ev.stream:
                a.proc.read_pos = ev.pos
        if do and (a or not isinstance(ev, AgentEvent)):
            do(ev, a, ev.at or self.now)

    def _session(self, a: Agent) -> Optional[SessionRef]:
        """The session the agent's messages go to now."""
        return a.switch.new if a.switch and a.switch.step == SwitchStep.CONFIRMING else a.session

    # messages

    def _delivered(self, m: Message, a: Agent, at: float) -> None:
        if m.status == MessageStatus.WAITING:
            ref = self._session(a)
            m.status, m.delivered_at, m.session_id, m.error = (MessageStatus.DELIVERED, at,
                                                               ref.session_id if ref else "", "")

    def _taken(self, m: Message, a: Agent, at: float) -> None:
        self._delivered(m, a, at)
        if m.delivery_target:
            m.receipt = "acknowledged" if m.delivery_target == "steer" else "delivered"
        if not m.taken_at and m.drop is None:
            m.taken_at = at
            ref = self._session(a)
            if ref:
                ref.given.update(m.given)
                if m.given.get("tool_migration") == "2":
                    ref.tool_migration_pending = False
                if m.given.get("post_compact_memory"):
                    ref.post_compact_memory_pending = False
            if a.discussion_end_notice and a.discussion_end_notice == m.given.get("discussion_end"):
                a.discussion_end_notice = ""
            if m.given.get("board_ui_dirty"):
                self.s.board_ui_dirty = False

    def _answered(self, t: Turn, at: float) -> bool:
        """The turn went on: everything it took in is answered. A notice ends at delivered (MSG-4)."""
        any_ = False
        for i in t.started_by + t.joined:
            m = self.s.messages.get(i)
            if m and m.status == MessageStatus.DELIVERED and m.taken_at and m.needs_answer:
                m = self.message(i)
                m.status, m.answered_at, any_ = MessageStatus.ANSWERED, at, True
        return any_

    def _enter(self, t: Turn, i: str, ids: List[str], a: Agent, at: float) -> None:
        """Message i enters the turn; `ids` is its started_by or joined."""
        m = self.message(i)
        _add(ids, i)
        if m is None:  # the user's own, in a terminal; or a closed one that is in the ledger only
            old = self.store.message(i)
            _add(t.triggers, old.trigger if old else Trigger.USER_CHAT)
            return
        self._taken(m, a, at)
        m.reply_turn = m.reply_turn or t.id
        if not (m.continues and self._carry(t, m.continues)):
            _add(t.triggers, m.trigger)
            if m.key:
                _add(t.keys, m.key)
        self._learn(t, m.jobs)

    def _carry(self, t: Turn, old_id: str) -> bool:
        """The unfinished turn goes on in t (Message.continues)."""
        old = self.st.kept.get(old_id) or next((x for x in self.s.turns.values() if x.id == old_id), None)
        if old is None or old.id == t.id or old.cancelled:
            return False
        for name in ("started_by", "joined"):
            _add(getattr(t, name), *[i for i in getattr(old, name) if i not in t.started_by + t.joined])
        for name in ("jobs", "triggers", "keys"):
            _add(getattr(t, name), *getattr(old, name))
        t.discussion_turn = t.discussion_turn or old.discussion_turn
        t.draft = t.draft or old.draft
        return True

    def _learn(self, t: Turn, jobs: Sequence[str]) -> None:
        """The turn learned of the end of these jobs."""
        for i in jobs:
            j = self.job(i)
            if j:
                j.woke = True
                _add(t.jobs, i)
        if t.jobs:
            _add(t.triggers, Trigger.JOB)

    def _doubt(self, agent: str) -> None:
        """The CLI's queue is gone: what it had, but had not taken in, may be lost."""
        for i, m in list(self.s.messages.items()):
            if m.recipient == agent and m.status == MessageStatus.DELIVERED and not (m.taken_at or m.answered_at):
                self._doubtful(self.message(i))

    def _doubtful(self, m: Message) -> None:
        m.status, m.delivered_at, m.sent_at = MessageStatus.WAITING, 0.0, m.sent_at or self.now

    def _on_Received(self, ev: Received, a: Agent, at: float) -> None:
        m = self.message(ev.message_id)
        if m is None or m.recipient != a.id:
            return
        if m.insert_turn and ev.taken:
            target = m.insert_turn
            m.insert_turn = ""
            if not self.open_turn(a.id) or self.s.turns[a.id].id != target:
                # A late transcript receipt belongs to its original turn only.
                m.sent_at, m.reply_turn, m.error = at, target, ""
                m.attempts += 1
                self._taken(m, a, at)
                if m.needs_answer:
                    m.status, m.answered_at = MessageStatus.ANSWERED, at
                return
            m.sent_at = at
            m.attempts += 1
        self._delivered(m, a, at)
        if not ev.taken or m.drop is not None or m.status == MessageStatus.ANSWERED:
            return
        t = self.open_turn(a.id)
        if t is None:
            self._taken(m, a, at)
        elif m.id not in t.started_by + t.joined:
            self._enter(t, m.id, t.joined, a, at)
            self._draft(t)

    def _on_Discarded(self, ev: Discarded, a: Agent, at: float) -> None:
        m = self.message(ev.message_id)
        if m and m.recipient == a.id and m.status == MessageStatus.DELIVERED and not (m.taken_at or m.answered_at):
            self._doubtful(m)

    def _on_SendFailed(self, ev: SendFailed, a: Optional[Agent], at: float) -> None:
        if ev.dead_stream and a and a.proc and a.proc.stream == ev.dead_stream:
            a.proc = None
            self._doubt(a.id)
        m = self.message(ev.message_id)
        if m and m.status == MessageStatus.WAITING:
            m.error, m.sent_at, m.checked_at = ev.detail or str(ev.error), 0.0, 0.0

    # turns

    def _on_TurnStarted(self, ev: TurnStarted, a: Agent, at: float) -> None:
        t = self.open_turn(a.id)
        if t:
            if ev.cli_turn_id:
                t.cli_turn_id = ev.cli_turn_id
            for i in ev.message_ids:
                if i not in t.started_by + t.joined:
                    self._enter(t, i, t.joined, a, at)
            self._draft(t)
        else:
            self._start_turn(a, ev.message_ids, at).cli_turn_id = ev.cli_turn_id

    def _start_turn(self, a: Agent, ids: Sequence[str], at: float) -> Turn:
        last = self.s.turns.get(a.id)
        if last:
            self.st.kept[last.id] = last  # pruned if nobody needs it
        self.st.turn_no += 1
        t = Turn(f"r{self.st.round:03d}-t{self.st.turn_no:02d}-{a.id}", a.id, started=at)
        mine = [m for m in self.s.messages.values() if m.recipient == a.id and m.status == MessageStatus.DELIVERED]
        if not ids and not mine:
            # Adapters whose TurnStarted arrives before Received can leave the triggering
            # sent_at>0 message in WAITING; claim it so single_pending queues never deadlock.
            sent_waiting = sorted(
                (m for m in self.s.messages.values()
                 if m.recipient == a.id and m.status == MessageStatus.WAITING and m.sent_at and not m.drop and not m.taken_at),
                key=lambda m: (m.sent_at, m.seq),
            )
            if sent_waiting:
                first_sent = self.message(sent_waiting[0].id)
                first_sent.status = MessageStatus.DELIVERED
                first_sent.delivered_at = first_sent.delivered_at or at
                mine = [first_sent]
        first = list(ids) or [m.id for m in mine if not m.taken_at]
        for i in first + [m.id for m in mine if m.taken_at and not m.reply_turn]:
            if i not in t.started_by:
                self._enter(t, i, t.started_by, a, at)
        if a.retry and a.retry.turn and (not a.retry.repair_stage or a.retry.repair_message in t.started_by + t.joined):
            self._carry(t, a.retry.turn)
        if a.caps.wakes_itself:
            self._learn(t, [j.id for j in self.s.jobs.values()
                            if j.agent == a.id and j.state == JobState.ENDED and not j.woke
                            and not (j.receipt and j.receipt.detached)])
        if not t.triggers:
            t.triggers.append(Trigger.USER_CHAT if a.id in self.s.terminals else Trigger.JOB)
        if self.s.file_backed:
            t.discussion_turn = t.discussion_turn or any(
                self.s.messages[i].discussion_chat for i in t.started_by if i in self.s.messages)
        else:
            t.draft = t.draft or a.id in self.s.discussions
        self._draft(t)
        self.s.turns[a.id] = t
        self.owned.add((id(self.s.turns), a.id))
        self._answered(t, at)
        a.writing_since, a.idle_since, a.last_output, a.tools = at, 0.0, at, []
        a.resume_idle = False
        ref = self._session(a)
        if ref:
            ref.last_used = at
            ref.compacted_at = 0.0
        self._file(t, a)
        return t

    def _draft(self, t: Turn) -> None:
        """A turn that took in the apply message is no draft."""
        if TextKey.DISCUSSION_APPLY in t.keys:
            t.draft = False

    def _output(self, a: Agent, at: float, went_on: bool = True) -> None:
        a.last_output = max(a.last_output, at)
        t = self.open_turn(a.id)
        if t and went_on and self._answered(t, at):
            self.save = True

    def _on_Text(self, ev: Text, a: Agent, at: float) -> None:
        self._output(a, at, bool(ev.text))  # "" is the CLI's own retry, not an answer

    def _on_ToolStart(self, ev: ToolStart, a: Agent, at: float) -> None:
        _add(a.tools, ev.tool_id)
        if self.s.file_backed and a.role == Role.MANAGER:
            call = f"{ev.label} {ev.call}"
            if "task-board.md" in call and re.search(r"write|edit|patch|tee |sed -i|>+", call, re.I):
                turn = self.open_turn(a.id)
                if turn:
                    _add(turn.task_board_writes, ev.tool_id)
        self._output(a, at)

    def _on_ToolEnd(self, ev: ToolEnd, a: Agent, at: float) -> None:
        a.tools = [i for i in a.tools if i != ev.tool_id]
        if self.s.file_backed and a.role == Role.MANAGER:
            turn = self.open_turn(a.id)
            ref = self._session(a)
            if (turn and ref and ev.tool_id in turn.task_board_writes
                    and ev.status not in ("error", "failed", "cancelled")):
                ref.given["task_board"] = self.store._sync_files(self.s).task_board.digest
                turn.task_board_writes.remove(ev.tool_id)
        self._output(a, at, False)  # the model has not spoken yet

    def _on_TurnEnded(self, ev: TurnEnded, a: Agent, at: float) -> None:
        t = self.open_turn(a.id) or self._start_turn(a, (), at)
        # A last model step may finish before another invocation picks up the request.
        for m in self.s.messages.values():
            if (m.delivery_target == "steer" and not m.taken_at and not m.insert_turn
                    and m.recipient == a.id and m.open):
                # A native CLI may have buffered the steer without taking it.
                # Keep the original receipt and ID so a delivered input is never resent.
                m = self.message(m.id)
                m.delivery_target, m.receipt, m.when_idle = "send_next", "fallback_next_turn", True
            if m.insert_turn == t.id:
                m = self.message(m.id)
                # Reserve an unclaimed hook slot before allowing normal delivery.
                # A hook may already have read an older snapshot concurrently.
                if not a.proc or not a.caps.inserts_while_writing:
                    m.insert_turn = ""
                    continue
                root = self.store.run_dir / "cli" / a.id / (a.proc.stream + ".insert")
                claim = root / ("claim-" + m.id)
                try:
                    with claim.open("x") as f:
                        f.write("fallback")
                except FileNotFoundError:
                    pass  # no hook directory
                except FileExistsError:
                    try:
                        reserved = claim.read_bytes() == b"fallback"
                    except OSError:
                        reserved = False
                    if not reserved:
                        m.error = "Insertion unconfirmed. Waiting for the CLI transcript."
                        continue
                except OSError:
                    m.error = "Insertion unconfirmed. Cannot check the CLI receipt."
                    continue
                m.insert_turn = ""
                if m.delivery_target == "steer":
                    m.delivery_target, m.receipt, m.when_idle = "send_next", "fallback_next_turn", True
        if t.cancel_requested and ev.status == TurnStatus.STOPPED:
            t.cancelled = True
            a.retry, a.failed_why, a.frozen_restart = None, "", 0.0
            for mid in t.started_by + t.joined:
                m = self.message(mid)
                if m and not m.drop and m.needs_answer and (m.open or m.reply_turn == t.id):
                    m.status, m.drop, m.answered_at = MessageStatus.FAILED, DropReason.CANCELLED, 0.0
                if mid in self.s.reviews:
                    self._do_ReviewProgress(C.ReviewProgress(self.s.reviews[mid], complete=True))
                if a.assignment and a.assignment.message_id == mid:
                    a.assignment = None
        t.cancel_requested = False
        usage = ev.meta.get("context_usage_pct")
        if type(usage) in (int, float) and 0 <= usage <= 100:
            a.context_usage_pct = usage
        toks_used = ev.meta.get("context_tokens_used")
        if type(toks_used) is int and toks_used > 0:
            a.context_tokens_used = toks_used
        ctx_win = ev.meta.get("context_window")
        if type(ctx_win) is int and ctx_win > 0 and a.context_window <= 0:
            a.context_window = ctx_win
        denied = ev.meta.get("denied_tools")
        if isinstance(denied, list) and denied:
            a.denied_tools = [str(x) for x in denied if isinstance(x, str) and x]
        elif ev.status == TurnStatus.OK:
            a.denied_tools = []
        ok = ev.status == TurnStatus.OK
        t.status, t.ended, t.text, t.error, t.detail = ev.status, at, ev.text, ev.error, ev.detail
        t.ending = Ending.INTERMEDIATE if self.s.open_jobs(a.id) else Ending.FINAL
        a.tools, a.writing_since, a.idle_since, a.last_output = [], 0.0, at, max(a.last_output, at)
        ref = self._session(a)
        if ok:
            t.reply = self.store.parse(ev.text, a.role)
            self._answered(t, at)
            repair = a.retry
            ids = t.started_by + t.joined
            recovered = repair and repair.turn and (repair.turn == t.id or any(
                self.s.messages[i].continues == repair.turn for i in ids if i in self.s.messages))
            confirms = (not a.switch or a.switch.step != SwitchStep.CONFIRMING
                        or not a.switch.first_message or a.switch.first_message in ids)
            if confirms and (not repair or not repair.repair_stage or repair.repair_message in ids
                             or repair.repair_stage in ("probe", "verified") and recovered):
                a.retry, a.failed_why, a.frozen_restart = None, "", 0.0
            if confirms and ref and (not ev.session_id or not ref.session_id or ref.session_id == ev.session_id):
                ref.session_id = ref.session_id or ev.session_id
                ref.confirmed = True
        if ref:
            ref.last_used, ref.choice = at, (a.switch.target if ref is not a.session and a.switch else a.choice)
        self._count(t, a, ev, ref)
        self._file(t, a, ev)

    # sessions and process

    def _on_SessionChanged(self, ev: SessionChanged, a: Agent, at: float) -> None:
        sw = a.switch if a.switch and a.switch.step in OPENING else None
        if ev.change == SessionChange.COMPACTED:
            refs = [r for r in [sw.new if sw else None, *a.sessions.values()] if r]
            ref = next((r for r in refs if ev.session_id and r.session_id == ev.session_id), self._session(a))
            if ref:
                ref.given = {}
                ref.compacted_at = at
                a.stream_epoch += 1
                a.context_usage_pct = None
                a.context_tokens_used = 0
                if self.s.file_backed and a.role == Role.MANAGER:
                    ref.post_compact_memory_pending = True
            a.compact_pending, a.compact_request = False, ""
            return
        if ev.change not in (SessionChange.NEW, SessionChange.RESUMED):
            return
        choice = sw.target if sw else a.choice
        key = choice.session_key
        here, saved = sw.new if sw else a.sessions.get(key), a.sessions.get(key)
        ref = next((r for r in (here, saved) if r and ev.session_id and r.session_id == ev.session_id), None)
        if ref is None and here and not here.session_id and ev.session_id and ev.change == SessionChange.NEW:
            ref = here  # its id is known now
        if ref is None and here and not ev.session_id and ev.change == SessionChange.RESUMED:
            ref = here
        ref = copy.deepcopy(ref) if ref else SessionRef("", started=at, cwd=a.cwd)
        ref.session_id, ref.session_key, ref.choice, ref.last_used = (ev.session_id or ref.session_id, key,
                                                                      copy.deepcopy(choice), at)
        if sw:
            sw.new = ref
        else:
            a.sessions[key], a.session_key = ref, key

    def _on_RouteChanged(self, ev: RouteChanged, a: Agent, at: float) -> None:
        a.route_digest = ev.digest

    def _on_SwitchSessionChecked(self, ev: SwitchSessionChecked, a: Agent, at: float) -> None:
        sw = a.switch
        if (sw and sw.new and sw.created == ev.switch_created and sw.first_message == ev.first_message
                and sw.new.session_id == ev.session_id and ev.model and same_model(sw.target, ev.model)):
            a.actual_model = ev.model
            if ev.answered:
                sw.new.confirmed = True

    def _on_ModelReported(self, ev: ModelReported, a: Agent, at: float) -> None:
        a.actual_model = ev.model
        t = self.open_turn(a.id)
        if t:
            t.reported_model = ev.model

    def _on_ProcessExited(self, ev: ProcessExited, a: Agent, at: float) -> None:
        if a.proc is None or a.proc.stream in ("", ev.stream):  # else an old process: a new one runs already
            a.proc = None
            self._doubt(a.id)

    # jobs

    def _ended(self, j: Job, state: JobState, at: float, exit_code: Optional[int] = None) -> None:
        j.state, j.ended, j.exit_code = state, j.ended or at, exit_code if exit_code is not None else j.exit_code
        a = self.s.agents.get(j.agent)
        if a and not a.is_open:
            j.woke = True  # its result is only recorded

    def _add_job(self, job: Job, agent: str, at: float) -> None:
        if job.id in self.s.jobs or job.id in self.store.old_jobs:
            return
        j = replace(job, agent=job.agent or agent, started=job.started or at, command=redact(job.command),
                    description=job_description(job.command, job.description),
                    receipt=copy.deepcopy(job.receipt) if job.receipt else remote_jobs.from_command(job.command))
        if j.receipt:
            j.receipt.transport_running = j.state == JobState.RUNNING and not j.receipt.detached
        self.s.jobs[j.id] = j
        self.owned.add((id(self.s.jobs), j.id))
        if j.state != JobState.RUNNING:
            self._ended(j, j.state, at)

    def _on_JobStarted(self, ev: JobStarted, a: Agent, at: float) -> None:
        if ev.job:
            self._add_job(ev.job, a.id, at)
            turn = self.open_turn(a.id)
            if turn:
                _add(turn.started_jobs, ev.job.id)

    def _on_JobEnded(self, ev: JobEnded, a: Agent, at: float) -> None:
        j = self.job(ev.job_id)
        if j and j.receipt:
            j.receipt.transport_running = False
            if j.receipt.status == "completed":
                return  # the SSH exit cannot replace the verified remote result
        if j and j.state == JobState.RUNNING:
            self._ended(j, JobState.LOST if ev.lost else JobState.ENDED, at, ev.exit_code)
        elif j and not ev.lost:  # found lost, or seen in the list, before its event came
            self._ended(j, JobState.ENDED, at, ev.exit_code)

    def _on_JobNoticed(self, ev: JobNoticed, a: Agent, at: float) -> None:
        t = self.open_turn(a.id)
        if t:
            self._learn(t, [ev.job_id])

    def _on_JobsChecked(self, ev: JobsChecked, a: Optional[Agent], at: float) -> None:
        if a is None:
            return
        listed = {j.id for j in ev.jobs}
        for old in list(self.s.jobs.values()):
            if old.agent == a.id and old.receipt and old.id not in listed:
                self.job(old.id).receipt.transport_running = False
        for seen in ev.jobs:
            j = self.job(seen.id)
            if j is None:
                self._add_job(seen, a.id, at)
                continue
            if j.state == JobState.LOST and seen.state == JobState.RUNNING and j.agent == a.id:
                # The CLI found the same live job again. Its real completion still needs a wakeup.
                j.state, j.ended, j.exit_code = JobState.RUNNING, 0.0, None
                j.woke, j.fallback_sent = False, False
            if not j.command and seen.command:
                j.command = redact(seen.command)
            if not j.description:
                j.description = job_description(seen.command or j.command, seen.description)
            if not j.receipt:
                j.receipt = remote_jobs.from_command(seen.command or j.command)
            if j.receipt:
                j.receipt.transport_running = seen.state == JobState.RUNNING
            if seen.label and j.label in ("", j.id, j.id.split("/", 1)[-1]):
                j.label = redact(seen.label)
            j.last_progress = max(j.last_progress, seen.last_progress)
            if (j.state == JobState.RUNNING and seen.state != JobState.RUNNING) or \
                    (j.state == JobState.LOST and seen.state == JobState.ENDED):
                self._ended(j, seen.state, seen.ended or at, seen.exit_code)

    def _on_JobReceiptChecked(self, ev: JobReceiptChecked, _a: Optional[Agent], at: float) -> None:
        j = self.job(ev.job_id)
        result = ev.receipt
        if not j or not j.receipt or not result or j.receipt.status == "completed" \
                or remote_jobs.binding(j.receipt) != remote_jobs.binding(result):
            return
        if result.status == "completed":
            result = remote_jobs.validate(result, {"job_token": result.token, "returncode": result.exit_code,
                                                   "finished": result.finished}, at)
        j.receipt = replace(result, transport_running=j.receipt.transport_running, error=redact(result.error))
        if result.status == "completed" and j.state in (JobState.RUNNING, JobState.LOST):
            if j.state == JobState.LOST:
                j.woke, j.fallback_sent = False, False
            self._ended(j, JobState.ENDED, result.finished, result.exit_code)
            j.ended = result.finished
            # If the worker already completed a clean turn after this successful job finished
            # (e.g. checked the remote job and reported back before Orch polled receipt.json),
            # mark the job woke so we do not send a redundant late wakeup.
            if result.exit_code == 0 and result.finished > 0:
                t = self.s.turns.get(j.agent)
                if t is not None and t.status == TurnStatus.OK and t.ended >= result.finished:
                    mgr_id = self.s.manager.id if self.s.manager else ""
                    replied = any(
                        m.turn == t.id and m.sender == j.agent and m.recipient in (USER, mgr_id)
                        for m in self.s.messages.values()
                    )
                    if replied or bool((t.text or "").strip()):
                        j.woke = True

    # commands

    def _on_StopAgents(self, ev: StopAgents, _a: Optional[Agent], at: float) -> None:
        for i in ev.agents or list(self.s.agents):
            a = self.agent(i)
            if a:
                a.stopped_by_user = True
                for j in self.s.running_jobs(i):
                    self.job(j.id).stopped_by_user = True

    def _on_StartAgents(self, ev: StartAgents, _a: Optional[Agent], at: float) -> None:
        for i in ev.agents or list(self.s.agents):
            a = self.agent(i)
            if a:
                a.stopped_by_user = False

    def _on_ResumeAgents(self, ev: ResumeAgents, _a: Optional[Agent], at: float) -> None:
        for i in ev.agents or list(self.s.agents):
            a = self.agent(i)
            if a:
                a.stopped_by_user = False

    # ---------------------------------------------------------------------------------------- actions

    def actions(self, actions: Sequence[Action]) -> None:
        later = []
        for a in actions:
            if isinstance(a, (Hold, Release, Drop)) and a.message_id not in self.s.messages:
                later.append(a)  # its Send comes later in the list
            else:
                self._do(a)
        for a in later:
            self._do(a)
        self._after_creating()

    def _do(self, a: Action) -> None:
        if isinstance(a, Send):
            self._create(a)
        do = getattr(self, "_do_" + type(a).__name__, None)
        if do:
            do(a)

    # messages

    def _create(self, a: Send) -> None:
        m = a.message
        quiet = isinstance(a, Tell) or m.recipient == USER
        new = Message(m.id, holds=list(m.holds), bypass=list(a.bypass), created=self.now,
                      jobs=list(a.job_ids) if isinstance(a, WakeWorker) else [], **{n: getattr(m, n) for n in FIXED})
        new.delivery_target, new.receipt = m.delivery_target, m.receipt
        new.batch_until, new.classify_until = m.batch_until, m.classify_until
        if m.sender == USER and m.trigger == Trigger.USER_CHAT and m.key is None:
            d = self.s.discussions.get(m.recipient)
            new.discussion_chat = bool(d and d.phase == DiscussionPhase.OPEN)
        if self.s.file_backed and m.id not in self.s.messages and discussion.serialized(self.s, m.recipient):
            new.when_idle = True
        new.needs_answer = new.needs_answer and not quiet
        if not m.id:
            raise StoreError("a message without an id")
        if m.id in self.s.messages:
            old = self.message(m.id)
            if self.s.file_backed and old.when_idle:
                new.when_idle = True  # queue serialization at creation survives a replay
            changed = [n for n in FIXED if getattr(old, n) != getattr(new, n)]
            if changed:
                raise StoreError(f"message {m.id} exists with another {', '.join(changed)}")
            if old.status == MessageStatus.WAITING:
                _add(old.bypass, *a.bypass)
            return
        if m.id in self.store.old_messages:
            return
        if self.s.file_backed and (m.urgent or m.question_id or m.sender == USER or m.trigger == Trigger.GATE_ANSWER):
            self._do_FlushBatch(C.FlushBatch())
        if m.review:
            pair = self.s.critic_of(m.recipient)
            if not pair or not pair.is_open or self.s.agents[m.recipient].worker_only:
                raise ValueError("Choose a worker with an open paired critic")
            review = C.PendingReview(m.id, m.recipient, pair.id, m.critic_instructions)
            self._do_ReviewProgress(C.ReviewProgress(review))
        self._store_new(new)

    def _do_MirrorProgress(self, action: C.MirrorProgress) -> None:
        self.s.mirror_groups = {**self.s.mirror_groups, action.group.id: action.group}
        for agent in action.agents:
            self.s.agents[agent.id] = agent
            self.owned.add((id(self.s.agents), agent.id))

    def _do_ReviewProgress(self, action: C.ReviewProgress) -> None:
        review = action.review
        self.s.reviews = dict(self.s.reviews)
        if action.complete:
            self.s.reviews.pop(review.dispatch_id, None)
        else:
            self.s.reviews[review.dispatch_id] = review

    def _do_FlushBatch(self, action: C.FlushBatch) -> None:
        for msg in self.s.messages.values():
            if msg.batch_until and msg.open:
                self.message(msg.id).batch_until = 0.0

    def _store_new(self, m: Message) -> None:
        self.st.seq += 1
        m.seq = self.st.seq
        self.s.messages[m.id] = m
        self.owned.add((id(self.s.messages), m.id))
        self.created.append(m.id)
        for i in m.gates:
            g = self.gate(i)
            if g:
                g.sent_in = m.id

    def _after_creating(self) -> None:
        """What follows from the messages once every hold and drop of the event is known."""
        for i, m in list(self.s.messages.items()):  # to the user: delivered by being stored
            if m.recipient == USER and m.status == MessageStatus.WAITING and not m.holds:
                m = self.message(i)
                m.status, m.delivered_at = MessageStatus.DELIVERED, self.now
        for i in self.created:
            m = self.s.messages[i]
            frm, to = self.agent(m.sender), self.agent(m.recipient)
            if m.drop is not None or m.question_id or not (frm and to):
                continue
            if frm.role == Role.MANAGER and to.role in (Role.WORKER, Role.CRITIC):  # docs/pairs.md
                line = next((ln.strip() for ln in m.body.splitlines() if ln.strip()), "")
                if line:
                    to.assignment = Assignment(m.id, line[:160], self.now)
                to.open_report, to.open_report_at = "", 0.0
            elif frm.role in (Role.WORKER, Role.CRITIC) and to.role == Role.MANAGER \
                    and m.key in (TextKey.WORKER_FINAL, TextKey.CRITIC_REPORT):
                frm.open_report, frm.open_report_at = m.id, self.now

    def _do_Reject(self, a: Reject) -> None:
        m = a.rejected
        if not m.id or m.id in self.s.messages or m.id in self.store.old_messages:
            return
        self._store_new(Message(m.id, created=self.now, status=MessageStatus.FAILED, drop=DropReason.REJECTED,
                                **{n: getattr(m, n) for n in FIXED}))

    def _do_WakeWorker(self, a: WakeWorker) -> None:
        for i in a.job_ids:
            j = self.job(i)
            if j:
                j.fallback_sent = True

    def _do_AskManagerToCheck(self, a: AskManagerToCheck) -> None:
        self.s.silence.tries += 1
        self.s.silence.asked_at = self.now

    def _do_Hold(self, a: Hold) -> None:
        m = self.message(a.message_id)
        if m and m.status == MessageStatus.WAITING:
            _add(m.holds, a.reason)

    def _do_Release(self, a: Release) -> None:
        m = self.message(a.message_id)
        if m:
            m.holds = [h for h in m.holds if h != a.reason]

    def _do_Drop(self, a: Drop) -> None:
        m = self.message(a.message_id)
        if m and m.status != MessageStatus.ANSWERED and m.drop is None:
            m.status, m.drop = MessageStatus.FAILED, a.reason
            if m.review and m.id in self.s.reviews:
                self._do_ReviewProgress(C.ReviewProgress(self.s.reviews[m.id], complete=True))

    def _do_Resend(self, a: Resend) -> None:
        m = self.message(a.message_id)
        if m:
            m.checked_at = self.now

    def _do_HoldAgent(self, a: HoldAgent) -> None:
        g = self.agent(a.agent)
        if g:
            _add(g.holds, a.reason)
            if a.reason == HoldReason.TURN and g.session:
                g.session.compacted_at = 0.0

    def _do_ReleaseAgent(self, a: ReleaseAgent) -> None:
        g = self.agent(a.agent)
        if g:
            g.holds = [h for h in g.holds if h != a.reason]

    # gates

    def _do_OpenGate(self, a: OpenGate) -> None:
        g, old = a.gate, self.s.gates.get(a.gate.id)
        known = old is not None or g.id in self.store.old_gates
        if (old and old.is_open) or (known and not g.cause):
            return
        if g.answerer:
            self._do_FlushBatch(C.FlushBatch())
        self.s.gates.pop(g.id, None)  # opened again: it counts as a new one
        self.s.gates[g.id] = replace(g, opened=self.now, closed=0.0, answer=None, withdrawn=False, sent_in="")
        self.owned.add((id(self.s.gates), g.id))
        if g.kind in (GateKind.PAUSE, GateKind.OPERATIONAL):
            self.s.paused = True

    def _do_CloseGate(self, a: CloseGate) -> None:
        g = self.gate(a.gate_id)
        if g is None or not g.is_open:
            return
        g.closed, g.withdrawn = self.now or 1e-9, a.withdrawn
        g.resolution = a.resolution
        g.answer = replace(a.answer, at=a.answer.at or self.now) if a.answer else None
        if not g.answerer and not any(not x.answerer for x in self.s.open_gates()):
            self.s.paused = False

    def _do_HoldDecision(self, a: HoldDecision) -> None:
        ms = self.milestone(a.milestone_id)
        if ms:
            ms.held_decision = a.decision

    # recovery and sessions

    def _do_Retry(self, a: Retry) -> None:
        g = self.agent(a.agent)
        if g:
            if a.state is None and g.retry and g.retry.repair_stage == "verified":
                g.failed_why = ""
            g.retry = a.state

    def _do_InterruptTurn(self, action: InterruptTurn) -> None:
        t = self.open_turn(action.agent)
        if t and t.id == action.turn_id:
            t.cancel_requested = True

    def _do_PrepareInsertion(self, action: PrepareInsertion) -> None:
        m = self.message(action.message_id)
        m.insert_turn, m.rendered, m.given = action.turn_id, action.rendered, dict(action.given)

    def _do_QueueModel(self, action: QueueModel) -> None:
        self.known(action.agent).queued_model = action.target

    def _do_CheckSwitchSession(self, action: CheckSwitchSession) -> None:
        sw = self.known(action.agent).switch
        if sw and sw.created == action.switch_created:
            sw.checked_at = self.now

    def _do_StartSwitch(self, a: StartSwitch) -> None:
        g = self.agent(a.switch.agent)
        if g is None or (g.switch and g.switch.step in OPENING):
            return
        g.switch = None if a.cancel else replace(a.switch, created=a.switch.created or self.now,
                                             step_at=a.switch.step_at or self.now)

    def _do_AdvanceSwitch(self, a: AdvanceSwitch) -> None:
        g, sw = self.agent(a.switch.agent), a.switch
        if g is None:
            return
        g.switch = replace(sw, step_at=sw.step_at or self.now)
        if sw.step == SwitchStep.OPENING and not sw.first_message:
            g.actual_model = ""
        if sw.step == SwitchStep.DONE:
            g.choice, g.session_key = sw.target, sw.target.session_key
            g.choice_since, g.failed_why = self.now, ""
            model = "/".join(x for x in (sw.target.provider, sw.target.model) if x) or sw.target.label
            change = ModelChange(self.now, model, sw.reason.value, sw.trigger_error or sw.error,
                                 returned=bool(sw.old and sw.old.choice.name and not sw.target.name))
            g.model_history = [*g.model_history[-19:], change]
            # An idle switch need not start a turn. Its predecessor's last report
            # must not override the new session selection until the next output.
            if not same_model(sw.target, g.actual_model):
                g.actual_model = ""
            if sw.new:
                g.sessions[g.session_key] = replace(sw.new, session_key=g.session_key)
        if sw.step in (SwitchStep.DONE, SwitchStep.FAILED):
            g.switch = None

    def _do_RestartSession(self, a: RestartSession) -> None:
        g = self.agent(a.agent)
        if g:
            if a.frozen:
                g.frozen_restart = self.now
            g.resume_idle = a.idle

    def _do_SmokeTest(self, a: SmokeTest) -> None:
        g = self.agent(a.agent)
        if g:
            g.last_smoke = self.now

    def _do_SaveChoice(self, a: SaveChoice) -> None:
        g = self.agent(a.agent)
        if g:
            backups = g.pending_backups if g.pending_backups is not None else g.choices[1:]
            g.choices = [a.choice] + [b for b in backups if not b.model_id or b.model_id != a.choice.model_id]
            g.pending_backups = None

    def _do_MarkFailed(self, a: MarkFailed) -> None:
        g = self.agent(a.agent)
        if g:
            g.failed_why = a.why or "failed"

    # workers and jobs

    def _do_AddRemoteJob(self, a: AddRemoteJob) -> None:
        if a.job:
            self._add_job(a.job, a.job.agent, self.now)
            job = self.job(a.job.id)
            if job and job.receipt:
                # The launcher returns after starting a detached remote supervisor.
                job.receipt.transport_running = False
            turn = self.open_turn(a.job.agent)
            if turn:
                _add(turn.started_jobs, a.job.id)

    def _do_SetJobReceipt(self, a: SetJobReceipt) -> None:
        job = self.job(a.job_id)
        if job and a.receipt:
            detached = bool(job.receipt and job.receipt.detached)
            job.receipt = replace(a.receipt, detached=detached,
                                  transport_running=job.state == JobState.RUNNING and not detached)

    def _do_AddWorker(self, a: AddWorker) -> None:
        if a.agent.id not in self.s.agents:  # ids are never reused
            self.s.agents[a.agent.id] = copy.deepcopy(a.agent)
            self.owned.add((id(self.s.agents), a.agent.id))
            if a.agent.role == Role.CRITIC and a.agent.id.startswith("critic-"):
                owner = self.agent(a.agent.id[7:])
                if owner is not None and owner.role == Role.WORKER and owner.worker_only:
                    owner.worker_only = False

    def _do_SetLifecycle(self, a: SetLifecycle) -> None:
        g = self.agent(a.agent)
        if g is None or (g.lifecycle == Lifecycle.DELETED and not a.restore):
            return
        if a.display:
            g.display = a.display
        if g.role == Role.CRITIC:
            g.detached = a.detach
        g.lifecycle = a.lifecycle
        if not g.is_open:
            g.queued_model = None
            if self.open_turn(g.id) is None:
                g.resume_idle = True
            if a.lifecycle == Lifecycle.DELETED and g.sessions:
                g.archived_sessions.extend(g.sessions.values())
                g.sessions = {}
        elif a.restore and not g.sessions and g.archived_sessions:
            for sess in g.archived_sessions:
                key = sess.session_key or g.session_key or g.choice.session_key
                g.sessions[key] = sess
        for j in self.s.open_jobs(g.id):
            if not g.is_open and j.state != JobState.RUNNING:
                self.job(j.id).woke = True

    def _do_StopJob(self, a: StopJob) -> None:
        j = self.job(a.job_id)
        if j and not a.command_id:
            j.stopped_by_user = True

    def _do_MarkLost(self, a: MarkLost) -> None:
        j = self.job(a.job_id)
        if j and j.state == JobState.RUNNING:
            self._ended(j, JobState.LOST, self.now)

    def _do_ReportJob(self, a: ReportJob) -> None:
        j = self.job(a.job_id)
        if j:
            j.reported = True

    # the rest

    def _do_CountRound(self, a: CountRound) -> None:
        self.s.rounds = 0 if a.reset else self.s.rounds + 1
        if not a.reset:
            self.st.round, self.st.turn_no = self.st.round + 1, 0

    def _do_ResetSilence(self, a: ResetSilence) -> None:
        self.s.silence.tries = 0

    def _do_FixerSchedule(self, action: FixerSchedule) -> None:
        a = self.agent(action.agent)
        if a and a.role in (Role.FIXER, Role.ADVISOR):
            a.check_minutes, a.next_check = action.minutes, action.due
            if action.prompt is not None:
                a.check_prompt = action.prompt

    def _do_AssignmentSummary(self, action: AssignmentSummary) -> None:
        a = self.agent(action.agent)
        if a and a.assignment and a.assignment.message_id == action.message_id:
            a.assignment = replace(a.assignment, summary_requested=True, line=action.line or a.assignment.line)

    def _do_SetWatch(self, a: SetWatch) -> None:
        self.s.watch[a.watch.worker] = a.watch

    def _do_SetMilestones(self, a: SetMilestones) -> None:
        old = {m.id: m for m in self.s.milestones}
        new = list(a.milestones)
        for m in new:
            was = old.pop(m.id, None)
            if was:
                m.held_decision = was.held_decision
        self.s.milestones = new + list(old.values())  # an id never disappears (MS-12)

    def _do_SetFinished(self, a: SetFinished) -> None:
        self.s.finished = a.finished

    def _do_SetDiscussion(self, a: SetDiscussion) -> None:
        self.known(a.agent).discussion_end_notice = a.end_notice
        if a.discussion is None:
            self.s.discussions.pop(a.agent, None)
            return
        self.s.discussions[a.agent] = a.discussion
        t = self.open_turn(a.agent)
        if t and not self.s.file_backed:
            t.draft = True
            self._draft(t)

    def _do_OpenTerminal(self, a: OpenTerminal) -> None:
        self.s.terminals[a.terminal.agent] = replace(a.terminal, opened=a.terminal.opened or self.now)

    def _do_CloseTerminal(self, a: CloseTerminal) -> None:
        self.s.terminals.pop(a.agent, None)

    def intend(self, cause: str, actions: Sequence[Action], again: bool = False) -> List[Intent]:
        """One intent per action the engine performs. again: the cause may have been here before a crash."""
        out = []
        for n, a in enumerate(actions):
            if not isinstance(a, ENGINE_ACTIONS) or (isinstance(a, Send) and a.message.recipient == USER):
                continue
            key = f"{cause}#{n}"
            while key in self.st.intents and not again:  # two ticks at one time
                key += "'"
            out.append(self.st.intents.setdefault(key, Intent(key, a, created=self.now)))
        return out

    # ------------------------------------------------------------------------------------- turn files

    def _count(self, t: Turn, a: Agent, ev: TurnEnded, ref: Optional[SessionRef]) -> None:
        """Counts and costs. Some CLIs report a session's running total: a turn costs the increase."""
        counts, sid = self.st.turn_counts, ev.session_id or (ref.session_id if ref else "")
        counts["total"] = counts.get("total", 0) + 1
        counts[str(t.status)] = counts.get(str(t.status), 0) + 1
        cost, total = ev.meta.get("turn_cost_usd"), ev.meta.get("total_cost_usd")
        if cost is None and isinstance(total, (int, float)):
            before = self.st.session_costs.get(sid, 0.0) if sid else 0.0
            cost = ev.meta["turn_cost_usd"] = round(total - before if total >= before else total, 6)
            if sid:
                self.st.session_costs[sid] = total
        if isinstance(cost, (int, float)):
            self.st.cost_usd = round(self.st.cost_usd + cost, 6)
            if self._basis(a, ev) == "estimate":
                self.st.cost_estimate_usd = round(self.st.cost_estimate_usd + cost, 6)

    def _basis(self, a: Agent, ev: TurnEnded) -> str:
        return cost_basis(a.choice.backend, [a.choice.model] + list(ev.meta.get("models") or []),
                          endpoint_host(a.choice.env), ev.detail)

    def _file(self, t: Turn, a: Agent, ev: Optional[TurnEnded] = None) -> None:
        """The turn's record, with today's fields."""
        s, ref = self.s, self._session(a)
        choice = a.switch.target if a.switch and ref is a.switch.new and ref else a.choice
        rnd, no = re.match(r"r(\d+)-t(\d+)-", t.id).groups()
        taken = [s.messages[i] for i in t.started_by + t.joined if i in s.messages]
        # what it was given itself, not what an unfinished turn before it was
        given = [m.rendered or m.body for m in sorted(taken, key=lambda m: m.seq) if m.reply_turn == t.id]
        sid = (ev.session_id if ev else "") or (ref.session_id if ref else "")
        n = self.st.session_turns.get(sid, 0) if sid else 0
        rec: Dict[str, Any] = {
            "turn_id": t.id, "round": int(rnd), "seq": int(no), "agent": t.agent,
            "role": "verifier" if a.role == Role.CRITIC else str(a.role), "purpose": self._purpose(t, a),
            "backend": choice.backend, "model": a.actual_model or choice.model, "cwd": ref.cwd if ref else a.cwd,
            "endpoint": endpoint_host(choice.env), "session_id": sid or None, "resumed_session": n > 0,
            "session_turn": n + 1, "status": str(t.status), "started_at": _iso(t.started), "ended_at": _iso(t.ended),
            "duration_s": round(t.ended - t.started, 2) if t.ended else None,
            "system_prompt": self.store.system_prompts.get(a.id, ""), "input": "\n\n".join(given), "output": t.text,
            "milestone": next((i for i, m in enumerate(s.milestones) if m is s.milestone), None),
            "communication_protocol": "mcp" if s.file_backed else PROTOCOL, "triggers": [str(x) for x in t.triggers],
            "messages": t.started_by + t.joined, "jobs": t.jobs, "draft": t.draft, "cancelled": t.cancelled}
        if ev:
            rec.update(meta=ev.meta, stderr=t.detail, error=str(t.error) if t.error else None,
                       ending=str(t.ending), cost_basis=self._basis(a, ev))
            if sid:
                self.st.session_turns[sid] = n + 1
        self.files.append(rec)

    def _purpose(self, t: Turn, a: Agent) -> str:
        if t.triggers == [Trigger.USER_CHAT]:
            return "chat"
        if a.role == Role.MANAGER:
            return ("review" if {TextKey.CRITIC_REPORT, TextKey.REVIEW_RUBRIC_MISSING, TextKey.REVIEW_SCORE_LOW} & set(t.keys) else "plan" if TextKey.PLAN_REQUEST in t.keys
                    else "message")
        return {Role.CRITIC: "verify", Role.WORKER: "work", Role.MONITOR: "check"}.get(a.role, "audit")

    # ----------------------------------------------------------------------------------------- finish

    def status(self) -> None:
        for i in self.s.agents:
            status = self.s.status_of(i)
            if self.s.agents[i].status != status:
                self.agent(i).status = status

    def leaving(self) -> List[Tuple[str, Dict[str, Any]]]:
        """What leaves the state: [(archive file, record)]."""
        s, st, out = self.s, self.st, []
        need = {m.continues for m in s.messages.values()
                if m.drop is None and m.status in (MessageStatus.WAITING, MessageStatus.DELIVERED)}
        for a in s.agents.values():
            need |= {a.retry.turn if a.retry else "", a.switch.turn if a.switch else ""}
        current = {t.id for t in s.turns.values()}
        st.kept = {i: t for i, t in st.kept.items() if i in need and i not in current}

        turns = list(s.turns.values()) + list(st.kept.values())
        used = {i for t in turns for i in t.started_by + t.joined}
        for a in s.agents.values():
            used |= {a.open_report, a.assignment.message_id if a.assignment else ""}
            if a.switch:
                w = a.switch
                used |= {w.handover_request, w.handover_message, w.first_message, *w.unfinished}
        used |= {mid for r in s.reviews.values() for mid in (r.dispatch_id, r.critic_message)}
        used |= {d.apply_message for d in s.discussions.values()} | {w.asked for w in s.watch.values()}
        ids = {t.id for t in turns}
        closed = [m for m in s.messages.values() if m.id not in used and m.turn not in ids and not m.open
                  and (m.drop is not None or m.status == MessageStatus.ANSWERED
                       or (m.status == MessageStatus.DELIVERED and (m.recipient == USER or m.taken_at)))]
        # (a notice its agent has not taken in yet is needed: it may be in doubt later)
        for m in closed[:-KEEP_MESSAGES]:
            del s.messages[m.id]
            out.append(("ledger", to_dict(m)))
        for g in self._oldest([g for g in s.gates.values() if not g.is_open and not any(
                g.id in d.question_ids for d in s.discussions.values()) and not (
                g.is_answer_gate and g.answer and not g.sent_in and not g.withdrawn)], KEEP_GATES):
            del s.gates[g.id]
            out.append(("archive", {"gate": to_dict(g)}))
        busy = {i for t in turns for i in t.jobs}
        for j in self._oldest([j for j in s.jobs.values() if not j.open and j.id not in busy], KEEP_JOBS):
            del s.jobs[j.id]
            out.append(("archive", {"job": to_dict(j)}))
        for i in [i for i, x in st.intents.items() if x.state != IntentState.PLANNED][:-KEEP_INTENTS]:
            del st.intents[i]
        if len(st.handled) > KEEP_KEYS:
            half = KEEP_KEYS // 2
            out.append(("archive", {"keys": st.handled[:half]}))
            st.handled = st.handled[half:]
        return out

    @staticmethod
    def _oldest(items: List[Any], keep: int) -> List[Any]:
        return sorted(items, key=lambda x: getattr(x, "closed", 0) or getattr(x, "ended", 0))[:-keep]


# ---------------------------------------------------------------------------------------------------- the store


class Store:
    """parse = labels.parse, read_checklist = milestones.read_checklist, read_board = golden.read_board; the engine
    passes them in. readonly: no lock, no writes (the dashboard of a run whose Orch is closed)."""

    def __init__(self, run_dir: Any, clock: Clock, parse: Optional[Callable[[str, Role], Reply]] = None,
                 read_checklist: Optional[Callable[..., Checklist]] = None,
                 read_board: Optional[Callable[..., GoldenBoard]] = None, readonly: bool = False):
        self.run_dir, self.clock, self.readonly = Path(run_dir), clock, readonly
        self.parse = parse or (lambda text, role: Reply(text=text, untagged=text))
        self.read_checklist, self.read_board = read_checklist, read_board or golden.read_board
        self.system_prompts: Dict[str, str] = {}  # by agent, for the turn files; the engine fills it
        self.old_messages: Set[str] = set()  # ids in the ledger
        self.old_gates: Set[str] = set()
        self.old_jobs: Set[str] = set()
        self._keys: Set[str] = set()  # every event ever handled
        self._mutex = threading.RLock()
        self._dirty = False  # progress that is not saved yet
        self._saved_at = 0.0  # when state.json was last written
        self._status = "running"
        self._rec: Optional[Recorder] = None
        self._ledger: Dict[str, Message] = {}
        self._ledger_pos = 0
        self._ledger_ino = 0
        if not readonly:
            self._claim()
        try:
            self.state = self._load()
            self._load_archives()
            if self.state.snap.file_backed:
                from .labels import parse_native
                self.parse = parse_native
            if self.state.snap.file_backed and not readonly:
                self._init_boards()
                self.state.snap = self._sync_files(self.state.snap)
        except BaseException:
            self._release()
            raise
        if not readonly:
            self.state.snap.orch_started = clock.now()

    @classmethod
    def create(cls, run_dir: Any, clock: Clock, snap: Snapshot, **kw: Any) -> "Store":
        """Start the record of a run (also of a migrated one: turn files in it are continued, its costs kept)."""
        run = Path(run_dir)
        run.mkdir(parents=True, exist_ok=True)
        old = _read_json(run / "state.json")
        if old is None and (run / "state.json").exists():
            raise StoreError(f"cannot read {run / 'state.json'}")
        old = old or {}
        if "runtime" in old or "runtime" in (_read_json(run / "state.prev.json") or {}):
            raise StoreError(f"{run} has a record already")
        rounds = [int(m.group(1)) for m in (re.match(r"r(\d+)$", p.name) for p in (run / "rounds").glob("r*")) if m]
        st = State(snap=replace(_take(snap), checklist=Checklist()), round=max(rounds, default=0) + 1)
        st.v2_migrated = True
        # The legacy engine explicitly supplies its XML checklist reader. Native
        # tool runs and migrated snapshots use the file-backed stage protocol.
        if not snap.run.side_chat and not kw.get("read_checklist"):
            st.snap.file_backed = True
        if st.snap.file_backed:
            st.snap.work_board.flow_revision = B.flow_revision(st.snap.work_board.items.values())
        st.seq = max((m.seq for m in st.snap.messages.values()), default=0)
        st.turn_counts = dict(old.get("turn_counts") or {})
        st.session_costs = dict(old.get("session_costs") or {})
        st.cost_usd, st.cost_estimate_usd = old.get("cost_usd") or 0.0, old.get("cost_estimate_usd") or 0.0
        for i in st.snap.agents:
            st.snap.agents[i].status = st.snap.status_of(i)
        _write(run, _dump(st, "running", clock.now()))
        return cls(run, clock, **kw)

    def close(self) -> None:
        """Orch closes; agents and jobs go on."""
        if not self.readonly and self._rec:
            with self._mutex:
                self._status = "stopped"
                self._write(self.state)
            self._release()

    # ------------------------------------------------------------------------------------- one event

    @property
    def pending(self) -> Optional[Event]:
        """The event that was begun and not decided when Orch stopped."""
        return self.state.pending

    def handled(self, key: str) -> bool:
        return key in self._keys

    def begin(self, event: Event) -> Optional[Event]:
        """Save the event as pending with its facts; returns it as the modules are to see it (without secrets). None: it
        was handled before. Progress is not saved one by one and a Tick not at all."""
        with self._mutex:
            st = self.state
            if st.pending and st.pending.key == event.key:
                return st.pending
            if self.handled(event.key):
                return None
            if st.pending:
                raise StoreError(f"{st.pending.key} is not decided yet")
            ev = _take(event)
            with self._change() as c:
                c.save = not isinstance(ev, PASSING)
                if c.save:
                    c.st.pending = ev
                c.facts(ev)
            return ev

    def apply(self, event: Event, actions: Sequence[Action]) -> List[Intent]:
        """The actions of all modules about this event, in one save with their intents and "handled"."""
        with self._mutex:
            passing = isinstance(event, PASSING)
            if not passing and self.handled(event.key):
                return []
            if not passing and (self.state.pending is None or self.state.pending.key != event.key):
                raise StoreError(f"{event.key} was not begun")
            if passing and not actions and not (self._dirty and isinstance(event, Tick)):
                return []
            if passing and not actions and self.clock.now() - self._saved_at < PASSING_SAVE_INTERVAL:
                return []  # progress only: it goes with the next saved change, or with a Tick after the interval
            own = [_take(a) for a in actions]
            with self._change() as c:
                c.actions(own)
                new = c.intend(event.key, own)
                if not passing:
                    c.st.pending = None
                    c.st.handled.append(event.key)
            if not passing:
                self._keys.add(event.key)
            return new

    def act(self, cause: str, actions: Sequence[Action]) -> List[Intent]:
        """Actions of the engine itself while it performs something; once per cause (the intent's id), so doing it again
        after a crash adds nothing."""
        with self._mutex:
            own = [_take(a) for a in actions]
            with self._change() as c:
                c.actions(own)
                return [i for i in c.intend(cause, own, again=True) if i.state == IntentState.PLANNED]

    def unfinished(self) -> List[Intent]:
        """Intents still to be performed, oldest first."""
        return [i for i in self.state.intents.values() if i.state == IntentState.PLANNED]

    def intent_done(self, intent_id: str, error: str = "") -> None:
        with self._mutex, self._change() as c:
            i = c.st.intents.get(intent_id)
            if i:
                c.st.intents[intent_id] = replace(i, state=IntentState.FAILED if error else IntentState.DONE,
                                                  done=c.now, error=redact(error))

    # --------------------------------------------------------------------------------------- sending

    def can_send(self, m: Message) -> bool:
        s = self.state.snap
        a = s.agents.get(m.recipient)
        if a is None or not a.is_open or not m.sendable or set(a.holds) - set(m.bypass):
            return False
        sw = a.switch
        user_switch_msg = bool(
            sw is not None
            and sw.reason == SwitchReason.USER
            and HoldReason.SWITCH in m.bypass
            and m.id in (sw.first_message, sw.handover_request, sw.handover_message)
        ) or any(
            other.switch is not None
            and other.switch.reason == SwitchReason.USER
            and other.switch.handover_by == a.id
            and m.id == other.switch.handover_request
            for other in s.agents.values()
        )
        if s.file_backed:
            if (s.paused and not user_switch_msg) or a.compact_pending or m.batch_until > self.clock.now() or m.classify_until > self.clock.now():
                return False
            if m.review and any(r.worker == a.id and r.dispatch_id != m.id and not r.critic_message
                                and s.messages[r.dispatch_id].seq < m.seq for r in s.reviews.values()):
                return False
            if m.review_id and a.role == Role.CRITIC and any(
                    r.critic == a.id and r.critic_message and r.critic_message != m.id
                    and s.messages[r.critic_message].seq < m.seq for r in s.reviews.values()):
                return False
        if m.target_session_key and m.target_session_key != a.session_key:
            return False
        if m.target_session_id and (not a.session or a.session.session_id != m.target_session_id):
            return False
        if s.file_backed and discussion.serialized(s, a.id):
            turn = s.turns.get(a.id)
            if turn and turn.status == TurnStatus.RUNNING:
                return False
            if any(x.id != m.id and x.recipient == a.id and not x.drop and
                   ((x.open and (x.sent_at or x.delivered_at)) or (x.sendable and x.seq < m.seq))
                   for x in s.messages.values()):
                return False
        # Without echoed IDs, only one input may be waiting inside the CLI. The next
        # TurnStarted consumes exactly that input, even after a controller reconnect.
        if a.caps.single_pending and a.proc and any(
                x.recipient == a.id and not x.drop and not x.taken_at and (x.sent_at or x.delivered_at)
                and x.status in (MessageStatus.WAITING, MessageStatus.DELIVERED)
                for x in s.messages.values() if x.id != m.id):
            return False
        if a.caps.queues_next_turn and a.proc and s.buffered_input(a.id):
            return False
        t = s.turns.get(a.id)
        if m.insert_turn or (t and t.cancel_requested):
            return False
        cur_sid = a.session.session_id if a.session else ""
        return not (m.when_idle and ((t and t.status == TurnStatus.RUNNING) or any(
            x.recipient == a.id and x.open and x.sent_at
            and not (x.session_id and cur_sid and x.session_id != cur_sid)
            for x in s.messages.values())))

    def to_send(self) -> List[Message]:
        """What may go now, in order."""
        return [m for m in self.state.snap.messages.values() if self.can_send(m)]

    def begin_send(self, message_id: str, rendered: str, given: Optional[Dict[str, str]] = None) -> bool:
        """Saved right before Adapter.send(). False: it may not go (held, closed or sent meanwhile): do not send."""
        with self._mutex:
            m = self.state.snap.messages.get(message_id)
            if m is None or not self.can_send(m):
                return False
            with self._change() as c:
                m = c.message(message_id)
                m.rendered, m.given, m.sent_at, m.error = rendered, dict(given or {}), c.now, ""
                m.attempts += 1
            return True

    def in_doubt(self, agent: str) -> List[Message]:
        """Handed to the CLI, and no word of it since: ask arrived()."""
        return [m for m in self.state.snap.waiting_for(agent) if m.sent_at]

    def not_arrived(self, message_id: str) -> None:
        """arrived() said no: it may go again."""
        with self._mutex, self._change() as c:
            m = c.message(message_id)
            if m and m.drop is None and not m.taken_at and m.status in (MessageStatus.WAITING, MessageStatus.DELIVERED):
                m.status, m.sent_at, m.checked_at, m.delivered_at = MessageStatus.WAITING, 0.0, 0.0, 0.0

    # -------------------------------------------------------------------------- what the engine writes

    # Native controller tools. A board and its rubric history live in the same
    # atomic .orch/runs/<project>/<run>/state.json as their notifications.
    def _run_dir_path(self) -> Optional[Path]:
        run_dir = getattr(self, "run_dir", None) or (self.path.parent if getattr(self, "path", None) else None)
        if not run_dir:
            return None
        p = Path(run_dir)
        return p if p.is_dir() else None

    def _sync_task_board_file(self, snap: Snapshot) -> Optional[Path]:
        run_dir = self._run_dir_path()
        if run_dir is None:
            return None
        tb_path = Path(snap.task_board.path) if snap.task_board.path else (run_dir / "task-board.md")
        if tb_path.is_symlink():
            return None
        try:
            existing = tb_path.read_text(encoding="utf-8") if tb_path.is_file() else ""
        except OSError:
            existing = ""
        rendered = B.sync_work_board_markdown(existing, snap.work_board)
        tb_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=tb_path.parent, delete=False)
        try:
            with tmp:
                tmp.write(rendered)
                tmp.flush()
                os.fsync(tmp.fileno())
            os.replace(tmp.name, tb_path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)
        snap.task_board = replace(
            snap.task_board,
            path=str(tb_path),
            digest=B.digest(rendered),
            chars=len(rendered),
        )
        return tb_path

    def set_board_ui_dirty(self, dirty: bool = True) -> None:
        with self._mutex, self._change() as c:
            c.s.board_ui_dirty = bool(dirty)

    def notify_manager_work_board(self, note: str = "") -> Tuple[bool, Optional[Path]]:
        with self._mutex, self._change() as c:
            tb_path = self._sync_task_board_file(c.s)
            c.s.board_ui_dirty = False
            mgr = c.s.manager
            if mgr is None:
                return False, tb_path
            path_str = str(tb_path) if tb_path else str(Path(c.s.run.run_dir or ".") / "task-board.md")
            body = f"The Assignment Board was updated. Review the current cards and dependencies in `{path_str}`."
            clean_note = (note or "").strip()
            if clean_note:
                body += f"\n\nNote: {clean_note}"
            mid = f"work-board-notify-{int(c.now * 1000)}-{c.s.assignment_updates}"
            c.actions([Send(Message(C.new_id("board", C.EngineEvent(uid=mid)), C.ORCH, mgr.id, body, urgent=True))])
            return True, tb_path

    def upsert_assignment(self, assignment_id="", *, mark_ui_dirty: bool = False, **patch) -> C.WorkItem:
        with self._mutex, self._change() as c:
            if patch.get("milestone_id"):
                snap = self._sync_files(c.s)
                if patch["milestone_id"] not in {m.id for m in snap.milestones}:
                    raise ValueError("Choose an existing milestone_id or omit it")
            c.s.assignment_updates += 1
            old = c.s.work_board
            c.s.work_board = B.upsert_assignment(old, assignment_id, now=c.now, **patch)
            if mark_ui_dirty:
                c.s.board_ui_dirty = True
            self._sync_task_board_file(c.s)
            key = assignment_id or next(k for k in c.s.work_board.items if k not in old.items)
            return copy.deepcopy(c.s.work_board.items[key])

    def update_flow(self, ids, dependencies, base, *, mark_ui_dirty: bool = False) -> C.WorkBoard:
        with self._mutex, self._change() as c:
            c.s.assignment_updates += 1
            c.s.work_board = B.update_flow(c.s.work_board, ids, dependencies, base)
            if mark_ui_dirty:
                c.s.board_ui_dirty = True
            self._sync_task_board_file(c.s)
            return copy.deepcopy(c.s.work_board)

    def move_stage(self, source, target, mode, base, *, mark_ui_dirty: bool = False) -> C.WorkBoard:
        with self._mutex:
            board = self.state.snap.work_board
            edges = B.flow_dependencies(board.items.values())
            ids, after = B.move_stage(list(board.items), edges, source, target, mode)
            return self.update_flow(ids, after, base, mark_ui_dirty=mark_ui_dirty)

    @staticmethod
    def _rubric(c, assignment_id):
        card = c.s.work_board.items.get(assignment_id)
        if not card:
            raise ValueError("Choose an existing assignment_id")
        rid = card.rubric_id or f"rubric-{assignment_id}"
        return c.s.rubrics.get(rid, C.MindMapRubric(rid, assignment_id))

    def _write_rubric_markdown(
        self,
        card_id: str,
        nodes: Dict[str, C.RubricNode],
        heading: str,
        reason: str = "",
    ) -> Optional[Path]:
        run_dir = self._run_dir_path()
        if run_dir is None:
            return None
        directory = run_dir / "rubrics"
        if directory.is_symlink() or not re.fullmatch(r"[\w.-]+", card_id):
            raise ValueError("Unsafe rubric path")
        directory.mkdir(parents=True, exist_ok=True)
        rubric_md_path = directory / f"{card_id}.md"
        markdown = B.format_rubric_markdown(nodes)
        reason_block = f"\n\nReason: {reason.strip()}" if (reason or "").strip() else ""
        tmp = tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=directory, delete=False)
        try:
            with tmp:
                tmp.write(f"{heading}{reason_block}\n\n{markdown}\n")
                tmp.flush()
                os.fsync(tmp.fileno())
            os.replace(tmp.name, rubric_md_path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)
        return rubric_md_path

    def _save_rubric(self, c, rubric, event):
        card = c.s.work_board.items[rubric.assignment_id]
        c.s.work_board = replace(c.s.work_board, items={**c.s.work_board.items,
                                 card.id: replace(card, rubric_id=rubric.id, updated=c.now)})
        c.s.rubrics = {**c.s.rubrics, rubric.id: rubric}
        v = rubric.versions[-1]
        recipient = USER if event in ("proposed", "night") else (c.s.manager.id if c.s.manager else None)
        label = {"proposed": "awaiting approval", "night": "activated in Night Mode",
                 "approved": "approved by user", "edited": "edited by user"}[event]
        rubric_md_path = self._write_rubric_markdown(
            card.id,
            v.nodes,
            f"# Rubric: {card.id} (v{v.rubric_version} — {label})",
            v.reason,
        )
        if recipient is not None:
            body = f"{card.id} rubric v{v.rubric_version} {label} ({B.format_rubric_diff_summary(v.diff)})."
            if v.reason:
                body += f" {v.reason}"
            if recipient != USER:
                markdown = B.format_rubric_markdown(v.nodes)
                body += f"\n\nRubric file: {rubric_md_path}\n" if rubric_md_path else "\n\n"
                body += markdown
            mid = f"{rubric.id}-{v.rubric_version}-{event}"
            c.actions([Send(Message(C.new_id("rubric", C.EngineEvent(uid=mid)), C.ORCH, recipient, body, urgent=True))])
        return copy.deepcopy(v)

    def save_rubric_draft(
        self,
        assignment_id: str,
        markdown: str,
        reason: str = "",
        *,
        base_version: Optional[int] = None,
    ) -> Tuple[C.RubricDraft, Optional[Path]]:
        with self._mutex, self._change() as c:
            rubric = self._rubric(c, assignment_id)
            if base_version is not None and base_version != len(rubric.versions):
                raise ValueError("Rubric changed. Reload the latest version")
            previous = rubric.draft.nodes if rubric.draft is not None else (
                rubric.versions[-1].nodes if rubric.versions else {}
            )
            used_ids = [k for v in rubric.versions for k in v.nodes]
            if rubric.draft is not None:
                used_ids.extend(rubric.draft.nodes.keys())
            nodes = B.parse_rubric(markdown, previous, used_ids=used_ids)
            md_path = self._write_rubric_markdown(
                assignment_id,
                nodes,
                f"# Rubric: {assignment_id} (draft)",
                reason,
            )
            draft = C.RubricDraft(
                nodes=nodes,
                base_version=base_version if base_version is not None else len(rubric.versions),
                reason=reason,
                updated_at=c.now,
                markdown_path=str(md_path) if md_path else "",
            )
            card = c.s.work_board.items[assignment_id]
            c.s.work_board = replace(
                c.s.work_board,
                items={**c.s.work_board.items, card.id: replace(card, rubric_id=rubric.id, updated=c.now)},
            )
            c.s.rubrics = {**c.s.rubrics, rubric.id: replace(rubric, draft=draft, updated=c.now)}
            return copy.deepcopy(draft), md_path

    def notify_manager_rubric(
        self,
        assignment_id: str,
        *,
        markdown: Optional[str] = None,
        reason: str = "",
        base_version: Optional[int] = None,
    ) -> Tuple[bool, Optional[Path]]:
        with self._mutex, self._change() as c:
            rubric = self._rubric(c, assignment_id)
            if markdown is not None:
                if base_version is not None and base_version != len(rubric.versions):
                    raise ValueError("Rubric changed. Reload the latest version")
                previous = rubric.draft.nodes if rubric.draft is not None else (
                    rubric.versions[-1].nodes if rubric.versions else {}
                )
                used_ids = [k for v in rubric.versions for k in v.nodes]
                if rubric.draft is not None:
                    used_ids.extend(rubric.draft.nodes.keys())
                nodes = B.parse_rubric(markdown, previous, used_ids=used_ids)
                md_path = self._write_rubric_markdown(
                    assignment_id,
                    nodes,
                    f"# Rubric: {assignment_id} (draft)",
                    reason,
                )
                draft = C.RubricDraft(
                    nodes=nodes,
                    base_version=base_version if base_version is not None else len(rubric.versions),
                    reason=reason,
                    updated_at=c.now,
                    markdown_path=str(md_path) if md_path else "",
                )
                rubric = replace(rubric, draft=draft, updated=c.now)
                card = c.s.work_board.items[assignment_id]
                c.s.work_board = replace(
                    c.s.work_board,
                    items={**c.s.work_board.items, card.id: replace(card, rubric_id=rubric.id, updated=c.now)},
                )
                c.s.rubrics = {**c.s.rubrics, rubric.id: rubric}
            else:
                if rubric.draft is not None:
                    nodes = rubric.draft.nodes
                    eff_reason = reason or rubric.draft.reason
                    heading = f"# Rubric: {assignment_id} (draft)"
                elif rubric.versions:
                    latest = rubric.versions[-1]
                    nodes = latest.nodes
                    eff_reason = reason or latest.reason
                    heading = f"# Rubric: {assignment_id} (v{latest.rubric_version})"
                else:
                    nodes = {}
                    eff_reason = reason
                    heading = f"# Rubric: {assignment_id} (draft)"
                md_path = self._write_rubric_markdown(assignment_id, nodes, heading, eff_reason)
                reason = eff_reason

            mgr = c.s.manager
            if mgr is None:
                return False, md_path
            path_str = str(md_path) if md_path else str(Path(c.s.run.run_dir or ".") / "rubrics" / f"{assignment_id}.md")
            body = (
                f"User updated the rubric draft for {assignment_id}.\n"
                f"Rubric Markdown: {path_str}\n"
                f"Read the Markdown file and revise using `propose_rubric`."
            )
            if (reason or "").strip():
                body += f"\n\nUser note: {reason.strip()}"
            mid = f"{rubric.id}-notify-{int(c.now * 1000)}"
            c.actions([Send(Message(C.new_id("rubric", C.EngineEvent(uid=mid)), C.ORCH, mgr.id, body, urgent=True))])
            return True, md_path

    def propose_rubric(self, assignment_id, markdown, reason="", *, author=None, base=None) -> C.RubricVersion:
        with self._mutex, self._change() as c:
            rubric = self._rubric(c, assignment_id)
            manager = c.s.manager
            if author != USER and (not manager or author not in (None, manager.id)):
                raise ValueError("Only the manager or user can edit a rubric")
            night = c.s.night and author != USER
            updated = B.propose_rubric(rubric, markdown, reason, author=author or (manager.id if manager else USER),
                                       night=night, now=c.now, base=base)
            updated = replace(updated, draft=None)
            return self._save_rubric(c, updated, "edited" if author == USER else "night" if night else "proposed")

    def approve_rubric(
        self,
        assignment_id,
        version: Optional[int] = None,
        *,
        actor=USER,
        markdown: Optional[str] = None,
        reason: str = "",
        use_draft: bool = True,
    ) -> C.RubricVersion:
        with self._mutex, self._change() as c:
            if actor != USER:
                raise ValueError("User approval required")
            rubric = self._rubric(c, assignment_id)
            promote_draft = (
                markdown is not None
                or (rubric.draft is not None and (use_draft or not rubric.pending_version or version != rubric.pending_version))
            )
            if promote_draft:
                if markdown is not None:
                    previous = rubric.draft.nodes if rubric.draft is not None else (
                        rubric.versions[-1].nodes if rubric.versions else {}
                    )
                    used_ids = [k for v in rubric.versions for k in v.nodes]
                    nodes = B.parse_rubric(markdown, previous, used_ids=used_ids)
                    eff_reason = reason
                else:
                    assert rubric.draft is not None
                    nodes = copy.deepcopy(rubric.draft.nodes)
                    eff_reason = reason or rubric.draft.reason
                number = len(rubric.versions) + 1
                ver_obj = C.RubricVersion(
                    rubric_version=number,
                    nodes=nodes,
                    base_version=rubric.active_version,
                    diff=B.rubric_diff(rubric.nodes, nodes),
                    author=USER,
                    reason=eff_reason,
                    night=False,
                    created=c.now,
                    approved_by=USER,
                    approved_at=c.now,
                )
                updated = replace(
                    rubric,
                    versions=rubric.versions + [ver_obj],
                    active_version=number,
                    pending_version=0,
                    draft=None,
                    updated=c.now,
                    edited_by=list(dict.fromkeys(rubric.edited_by + [USER])),
                )
                return self._save_rubric(c, updated, "approved")
            updated = replace(B.approve_rubric(rubric, version, c.now), draft=None)
            return self._save_rubric(c, updated, "approved")

    def record_verdict(self, assignment_id, rubric_version, node_id, verdict, critic, detail=""):
        with self._mutex, self._change() as c:
            rubric = self._rubric(c, assignment_id)
            if critic not in c.s.agents or c.s.agents[critic].role != Role.CRITIC:
                raise ValueError("Choose a critic")
            if type(rubric_version) is not int or not 1 <= rubric_version <= len(rubric.versions):
                raise ValueError("Specify the reviewed rubric_version")
            v = rubric.versions[rubric_version - 1]
            if not v.approved_by or node_id not in v.nodes or verdict not in ("PASS", "FAIL", "UNVERIFIED"):
                raise ValueError("Give PASS, FAIL or UNVERIFIED for a node in an approved version")
            result = C.RubricVerdict(rubric_version, node_id, verdict, critic, c.now, detail)
            updated = replace(rubric, verdicts=rubric.verdicts + [result])
            c.s.rubrics = {**c.s.rubrics, rubric.id: updated}

    def ask(self, agent, question, options=None, *, gate_id=None) -> Gate:
        """Pass the stable tool-call ID as gate_id to deduplicate retries."""
        with self._mutex, self._change() as c:
            gid = uuid.uuid4().hex if gate_id is None else gate_id
            if not isinstance(gid, str):
                raise ValueError("Question ID must be text")
            existing = c.s.gates.get(gid)
            if (existing and existing.agent == agent and existing.answerer and isinstance(question, str)
                    and existing.text == question.strip() and (options is None or isinstance(options, (list, tuple)))
                    and all(isinstance(o, str) for o in options or ())
                    and existing.options == [o.strip() for o in options or ()]):
                return copy.deepcopy(existing)
            if gid in self.old_gates:
                raise ValueError("Question already archived")
            c.actions(gates.ask(replace(c.s, now=c.now), agent, question, options, gate_id=gid))
            return copy.deepcopy(c.s.gates[gid])

    def answer_question(self, gate_id, actor, text="", option=None, *, skills=()) -> Message:
        with self._mutex, self._change() as c:
            actions = gates.answer_question(replace(c.s, now=c.now), gate_id, actor, text, option)
            for action in actions:
                if isinstance(action, Send):
                    action.message.skills = list(skills)
            c.actions(actions)
            return copy.deepcopy(c.s.messages[c.s.gates[gate_id].sent_in])

    def discuss(self, gate_id):
        with self._mutex, self._change() as c:
            c.actions(gates.discuss(c.s, gate_id))

    def send_message(self, message: Message) -> str:
        """Check the originating turn before recording any dispatch, intent or draft."""
        with self._mutex:
            snap = self.state.snap
            sender = snap.agents.get(message.sender)
            if sender and sender.is_open and sender.role in (Role.FIXER, Role.ADVISOR):
                if not snap.manager or message.recipient != snap.manager.id or not snap.manager.is_open:
                    raise ValueError("Fixer and advisor may only message an open manager")
                if message.review or message.skills or message.critic_instructions:
                    raise ValueError("Fixer and advisor send_message accepts only to and body")
            else:
                if not snap.manager or message.sender != snap.manager.id:
                    raise ValueError("Only the manager can dispatch")
                block = discussion.dispatch_block(snap, message.sender, message.recipient)
                if block:
                    return block
                if message.recipient not in snap.agents or not snap.agents[message.recipient].is_open:
                    raise ValueError("Choose an open recipient")
                if message.review and (not snap.settings.delegated_review or not message.critic_instructions.strip()):
                    raise ValueError("Enable delegated review and provide critic_instructions")
            with self._change() as c:
                c.actions([Send(_take(message))])
            return "sent"

    def resolve_ack(self, mid: str, suppress: bool) -> None:
        """Settle a launch check once. A late classifier can never retract a report."""
        with self._mutex, self._change() as c:
            m = c.message(mid)
            if not m or not m.classify_until or not m.sendable:
                return
            if suppress and c.now < m.classify_until:
                c.actions([Drop(mid, DropReason.SILENT)])
            else:
                c.actions([C.FlushBatch()])
            m.classify_until = 0.0

    def confirm_job_stop(self, job_id: str) -> None:
        with self._mutex, self._change() as c:
            job = c.job(job_id)
            if job:
                job.stopped_by_user = True

    def reset_session(self, name: str) -> None:
        with self._mutex, self._change() as c:
            a = c.known(name)
            a.archived_sessions.extend(a.sessions.values())
            a.sessions = {}
            a.session_key = a.choice.session_key
            a.stream_epoch += 1
            a.resume_idle = True
            a.context_usage_pct = None
            a.context_tokens_used = 0
            a.compact_pending, a.compact_request = False, ""

    def set_summary(self, agent: str, turn_id: str, summary: C.Summary) -> bool:
        """A late asynchronous result must never replace a newer turn's card."""
        with self._mutex:
            t = self.state.snap.turns.get(agent)
            if not t or t.id != turn_id or not t.reply:
                return False
            with self._change() as c:
                reply = replace(t.reply, split_summary=C.Summary(summary.phrase[:32], summary.sentence[:160],
                                                               summary.at or c.now))
                c.s.turns[agent] = replace(t, reply=reply)
            return True

    def set_assignment_line(self, agent: str, message_id: str, line: str, *, mark_requested: bool = True) -> bool:
        """Update an agent's current assignment summary line only if it still points to `message_id`."""
        with self._mutex:
            a = self.state.snap.agents.get(agent)
            if not a or not a.assignment or a.assignment.message_id != message_id:
                return False
            clean = redact(line.strip())[:160] if line and line.strip() else a.assignment.line
            requested = bool(mark_requested or a.assignment.summary_requested)
            if clean == a.assignment.line and requested == a.assignment.summary_requested:
                return False
            with self._change() as c:
                ca = c.agent(agent)
                if ca and ca.assignment and ca.assignment.message_id == message_id:
                    ca.assignment = replace(ca.assignment, summary_requested=requested, line=clean)
            return True

    def set_job_label(self, job_id: str, label: str) -> bool:
        """Replace a job's display label with a concise summary while preserving its raw command."""
        clean = redact((label or "").strip())[:120]
        if not clean:
            return False
        with self._mutex:
            j = self.state.snap.jobs.get(job_id)
            if not j or j.label == clean:
                return False
            with self._change() as c:
                cj = c.job(job_id)
                if cj:
                    cj.label = clean
            return True

    def configure(self, **kw: Any) -> None:
        """run, settings, catalog, night, orch_started; golden_path."""
        with self._mutex, self._change() as c:
            if "golden_path" in kw:
                c.s.golden.path = kw.pop("golden_path")
            for k, v in kw.items():
                if k not in ("run", "settings", "catalog", "night", "orch_started", "milestone_mode"):
                    raise StoreError(f"not the engine's: {k}")
                setattr(c.s, k, [_take(x) for x in v] if isinstance(v, (list, tuple)) else
                        _take(v) if hasattr(v, "__dataclass_fields__") else v)

    def add_agent(self, agent: Agent) -> None:
        """An agent of the config; a known id stays as it is."""
        with self._mutex, self._change() as c:
            taken = _take(agent)
            taken.display = C.clean_display_name(taken.display, taken.role, taken.id)
            c._do_AddWorker(AddWorker(agent=taken))
            c.st.slots_assigned = True

    def defer_input(self, mid: str) -> None:
        # Only after an explicit negative acknowledgement. Keep the original ID.
        with self._mutex, self._change() as c:
            m = c.message(mid)
            if m and m.status == MessageStatus.WAITING:
                m.sent_at, m.when_idle = 0.0, True
                if m.delivery_target:
                    m.delivery_target, m.receipt = "send_next", "fallback_next_turn"

    def interrupt_rejected(self, agent: str, turn_id: str) -> None:
        with self._mutex, self._change() as c:
            t = c.open_turn(agent)
            if t and t.id == turn_id:
                t.cancel_requested = False

    def set_agent(self, agent: str, **kw: Any) -> None:
        """caps and what the config says: choices, display, cwd, fresh_session."""
        with self._mutex, self._change() as c:
            a = c.known(agent)
            for k, v in kw.items():
                if k == "tier":
                    v = C.WorkerTier(v)
                if k not in ("caps", "choices", "display", "alias", "cwd", "fresh_session", "route_digest",
                             "tier", "compact_pending", "context_usage_pct", "context_tokens_used",
                             "context_window", "permission_mode", "denied_tools", "compact_request",
                             "skills", "unresolved_skills", "skills_dirty", "pending_backups",
                             "resume_idle"):
                    raise StoreError(f"not the engine's: {k}")
                if k == "permission_mode":
                    a.denied_tools = []
                if k == "display":
                    v = C.clean_display_name(str(v or ""), a.role, a.id)
                if k == "alias":
                    v = C.validate_agent_alias(str(v or ""))
                if k == "skills" and list(v) != a.skills:
                    a.skills_dirty = True
                if k in ("choices", "pending_backups") and v is not None:
                    v = [_take(x) for x in v]
                setattr(a, k, _take(v) if k == "caps" else copy.deepcopy(v))

    def set_proc(self, agent: str, proc: Optional[ProcRef]) -> None:
        """The CLI Adapter.start() opened (or None). Another process than before: messages it had are in doubt. A
        reconnect to the same one keeps the read position."""
        with self._mutex, self._change() as c:
            a = c.known(agent)
            old, new = a.proc, _take(proc) if proc else None
            if new:
                new.endpoint = redact(new.endpoint)
            if old and new and (old.pid, old.started, old.stream) == (new.pid, new.started, new.stream):
                new.read_pos = old.read_pos or new.read_pos
            else:
                c._doubt(agent)
            a.proc = new

    # --------------------------------------------------------------------------------------- reading

    def snapshot(self) -> Snapshot:
        """The state now, with the checklist and the golden board as they are on disk. Never changes afterwards; the
        records are the store's own, so nobody may change them either."""
        s = self.state.snap
        s = self._sync_files(s)
        ms, checklist = s.milestone, Checklist()
        if not s.file_backed and ms and ms.checklist_path and self.read_checklist:
            checklist = self.read_checklist(ms.checklist_path, self._text(ms.checklist_path))
        return replace(s, now=self.clock.now(), checklist=checklist)

    def _init_boards(self):
        s = self.state.snap
        initial = {"task-board.md": golden.initial_tasks(s.work_board.items.values()),
                   "milestones.md": milestones.render_milestones(s.milestones)}
        for name, body in initial.items():
            try:
                with (self.run_dir / name).open("x", encoding="utf-8") as out:
                    out.write(body)
            except FileExistsError:
                pass  # never overwrite a manager or user edit, even on migration retry

    def _sync_files(self, s):
        if s.golden.path:
            s = replace(s, golden=self.read_board(s.golden.path, self._text(s.golden.path), s.golden))
        if not s.file_backed:
            return s
        path = self.run_dir / "task-board.md"
        try:
            s = replace(s, task_board=golden.read_task_board(str(path), path.read_bytes()))
        except (OSError, UnicodeError):
            s = replace(s, task_board=GoldenBoard(str(path)))
        try:
            raw = (self.run_dir / "milestones.md").read_bytes()
        except FileNotFoundError:
            return replace(s, milestones_error="Missing milestones.md") if s.milestones_digest else s
        except OSError as exc:
            return replace(s, milestones_error=str(exc))
        return milestones.sync_milestones(s, raw, self.clock.now())

    def sync_boards(self):
        """Commit the current file projections, also available live via snapshot()."""
        with self._mutex, self._change():
            pass
        return self.snapshot()

    def _text(self, path: str) -> Optional[str]:
        try:
            return Path(self.state.snap.run.workspace, path).read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            return None

    def _sync_ledger(self) -> Dict[str, Message]:
        """Incrementally read newly appended lines of ledger.jsonl into an in-memory cache."""
        path = self.run_dir / "ledger.jsonl"
        try:
            st = path.stat()
        except OSError:
            self._ledger.clear()
            self._ledger_pos = 0
            self._ledger_ino = 0
            return self._ledger
        if st.st_ino != self._ledger_ino or st.st_size < self._ledger_pos:
            self._ledger.clear()
            self._ledger_pos = 0
            self._ledger_ino = st.st_ino
        if st.st_size > self._ledger_pos:
            with open(path, "rb") as f:
                f.seek(self._ledger_pos)
                chunk = f.read()
            cut = chunk.rfind(b"\n")
            if cut >= 0:
                self._ledger_pos += cut + 1
                for raw in chunk[:cut].splitlines():
                    try:
                        r = json.loads(raw)
                    except ValueError:
                        continue
                    if isinstance(r, dict) and r.get("id"):
                        self._ledger[r["id"]] = from_dict(Message, r)
            elif not self.readonly and chunk.strip():
                try:
                    r = json.loads(chunk)
                    if isinstance(r, dict) and r.get("id"):
                        self._ledger[r["id"]] = from_dict(Message, r)
                        self._ledger_pos += len(chunk)
                except ValueError:
                    pass
        return self._ledger

    def message(self, message_id: str) -> Optional[Message]:
        """Any message of the run."""
        with self._mutex:
            m = self.state.snap.messages.get(message_id)
            if m is None and (message_id in self.old_messages or self.readonly):
                m = self._sync_ledger().get(message_id)
            return m

    def messages(self, before: int = 0, limit: int = 50, q: str = "", agent: str = "") -> Tuple[List[Message], bool]:
        """The newest `limit` messages with seq < before (0: no limit), in order, and whether there are older ones."""
        with self._mutex:
            rows = dict(self._sync_ledger())
            rows.update(self.state.snap.messages)
        ql = q.lower() if q else ""
        out = []
        for m in rows.values():
            if before and m.seq >= before:
                continue
            if agent and agent not in (m.sender, m.recipient):
                continue
            if ql and ql not in f"{m.body}\n{m.rendered}".lower():
                continue
            out.append(m)
        out.sort(key=lambda m: m.seq)
        return out[-limit:] if limit else out, bool(limit) and len(out) > limit

    # --------------------------------------------------------------------------------------- writing

    @contextmanager
    def _change(self) -> Iterator[_Change]:
        """The change becomes the state when the block ended and its write succeeded, else nothing happened. Order of
        the writes: archives and turn files first (doing that again after a crash changes nothing), then state.json."""
        if self.readonly or not self._rec:
            raise StoreError("the record is not open for writing")
        c = _Change(self, self.clock.now())
        yield c
        c.status()
        c.s.rev += 1
        if c.save:
            self._archive(c.leaving())
            for rec in c.files:
                self._write_turn(rec)
            self._write(c.st)
            self._dirty = False
        else:
            self._dirty = self._dirty or bool(c.owned)
        self.state = c.st

    def _write(self, st: State) -> None:
        synced = self._sync_files(st.snap)
        if (synced.task_board.digest, synced.golden.digest) != (st.snap.task_board.digest, st.snap.golden.digest):
            synced = replace(synced, assignment_updates=0)
        _write(self.run_dir, _dump(replace(st, snap=synced), self._status, self.clock.now()))
        st.snap = synced
        self._saved_at = self.clock.now()

    def _write_turn(self, rec: Dict[str, Any]) -> None:
        d = self._rec.round_dir(rec["round"])
        _append_line(d / "turns.jsonl", json.dumps(rec, ensure_ascii=False, default=str))
        if rec["status"] != TurnStatus.RUNNING:
            # What agents read when a prompt gives them its path; the record above is the durable copy.
            _replace(d / f"t{rec['seq']:02d}-{rec['agent']}.output.md", rec["output"], sync=False)

    def _archive(self, rows: List[Tuple[str, Dict[str, Any]]]) -> None:
        for name in ("ledger", "archive"):
            mine = [r for n, r in rows if n == name]
            if not mine:
                continue
            with open(self.run_dir / f"{name}.jsonl", "ab+") as f:
                if f.seek(0, os.SEEK_END):  # a line torn by a crash must not swallow the next one
                    f.seek(-1, os.SEEK_END)
                    if f.read(1) != b"\n":
                        f.write(b"\n")
                f.write("".join(json.dumps(r, ensure_ascii=False, default=str) + "\n" for r in mine)
                        .encode("utf-8", "replace"))
                f.flush()
                os.fsync(f.fileno())
            for r in mine:
                self._archived(name, r)

    def _archived(self, name: str, r: Dict[str, Any]) -> None:
        if name == "ledger":
            self.old_messages.add(r.get("id", ""))
        elif "gate" in r:
            self.old_gates.add(r["gate"]["id"])
        elif "job" in r:
            self.old_jobs.add(r["job"]["id"])
        else:
            self._keys.update(r.get("keys") or [])

    # --------------------------------------------------------------------------------------- opening

    def _claim(self) -> None:
        if not (self.run_dir / "state.json").exists() and not (self.run_dir / "state.prev.json").exists():
            raise StoreError(f"no record in {self.run_dir}")
        self._rec = Recorder(self.run_dir, self.run_dir.parent.parent)
        holder = self._rec.claim()
        if holder:
            self._rec = None
            raise StoreError(f"another Orch has this run open: {holder}")

    def _release(self) -> None:
        if self._rec:
            self._rec.release()
            self._rec = None

    def _load(self) -> State:
        path, prev = self.run_dir / "state.json", self.run_dir / "state.prev.json"
        st = _read_state(path)
        if st:
            if not st.slots_assigned and st.snap.agents:
                _assign_initial_slots(st.snap)
                st.slots_assigned = True
            return st
        if "runtime" not in (_read_json(path) or {"runtime": 0}):
            raise StoreError(f"{path} is of an older Orch: it must be migrated first")
        st = _read_state(prev)
        if st is None:
            raise StoreError(f"cannot read {path}")
        if not self.readonly and path.exists():
            os.replace(path, self.run_dir / "state.broken.json")  # so it never becomes state.prev.json
        # One write is lost; it may be the one before a transmission. So nothing that could have gone out counts as not
        # sent: the engine asks arrived() first (MSG-6).
        for m in st.snap.messages.values():
            if m.sendable and m.recipient != USER:
                m.sent_at = m.created or self.clock.now()
        if not st.slots_assigned and st.snap.agents:
            _assign_initial_slots(st.snap)
            st.slots_assigned = True
        return st

    def _load_archives(self) -> None:
        for name in ("ledger", "archive"):
            for r in _read_lines(self.run_dir / f"{name}.jsonl"):
                self._archived(name, r)
        self._keys.update(self.state.handled)


def _dump(st: State, status: str, now: float) -> str:
    """state.json: `runtime`, and what the readers of old runs look at."""
    s = st.snap
    sessions = {}
    for a in s.agents.values():
        t = s.turns.get(a.id)
        sid = a.session.session_id if a.session else ""
        sessions[a.id] = {"session_id": sid or None, "role": "verifier" if a.role == Role.CRITIC else str(a.role),
                          "backend": a.choice.backend, "model": a.choice.label, "session_key": a.session_key,
                          "turns": st.session_turns.get(sid, 0), "last_turn": t.id if t else None,
                          "last_status": str(t.status) if t else None}
    counts = {"total": 0, "ok": 0, "error": 0, "timeout": 0, "stopped": 0, **st.turn_counts}
    runtime = to_dict(st)
    runtime["snap"].pop("checklist")  # read anew
    return json.dumps({
        "monitor": s.run.project, "run_id": s.run.id, "run_dir": s.run.run_dir, "mode": "managed",
        "status": "completed" if s.finished else status, "goal": s.run.goal, "workspace": s.run.workspace,
        "working_dir": s.run.workspace, "max_rounds": s.settings.round_limit, "started_at": _iso(s.run.started),
        "updated_at": _iso(now), "ended_at": None, "round": st.round, "sessions": sessions, "rounds": [],
        "turn_counts": counts, "cost_usd": st.cost_usd, "cost_estimate_usd": st.cost_estimate_usd,
        "runtime_version": CONTRACT_VERSION, "runtime": runtime}, ensure_ascii=False, default=str)


def _replace(path: Path, text: str, sync: bool = True) -> None:
    """The whole file or nothing, also when the computer stops. sync=False: whole, but only as durable as a rename."""
    data = text.encode("utf-8", "replace")
    tmp = path.with_name(path.name + ".tmp")
    last_err: Optional[OSError] = None
    for attempt in range(8):
        try:
            with open(tmp, "wb") as f:
                f.write(data)
                f.flush()
                if sync:
                    os.fsync(f.fileno())
            os.replace(tmp, path)
            return
        except OSError as exc:
            if exc.errno not in (errno.EDQUOT, errno.ENOSPC):
                raise
            last_err = exc
            time.sleep(0.1 * (attempt + 1))
    if path.exists():
        with open(path, "r+b") as f:
            f.seek(0)
            f.write(data)
            f.truncate()
            f.flush()
            if sync:
                os.fsync(f.fileno())
        return
    assert last_err is not None
    raise last_err


def _append_line(path: Path, line: str) -> None:
    with open(path, "ab+") as f:
        if f.seek(0, os.SEEK_END):  # a line torn by a crash must not swallow the next one
            f.seek(-1, os.SEEK_END)
            if f.read(1) != b"\n":
                f.write(b"\n")
        f.write((line + "\n").encode("utf-8", "replace"))
        f.flush()
        os.fsync(f.fileno())


def _write(run_dir: Path, text: str) -> None:
    path, prev = run_dir / "state.json", run_dir / "state.prev.json"
    if path.exists():
        link = run_dir / "state.prev.json.tmp"
        try:
            if link.exists():
                link.unlink()
            os.link(path, link)
            os.replace(link, prev)
        except OSError:
            pass  # a file system without links: no second copy
    _replace(path, text)
    try:
        fd = os.open(run_dir, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    except OSError:
        pass


def _read_json(path: Path) -> Optional[Dict[str, Any]]:
    try:
        d = json.loads(path.read_text(encoding="utf-8"))
        return d if isinstance(d, dict) else None
    except (OSError, ValueError):
        return None


def _read_state(path: Path) -> Optional[State]:
    """None: missing, torn, or not of this runtime."""
    record = _read_json(path) or {}
    version = record.get("runtime_version", 1)
    if type(version) is not int or version not in (1, CONTRACT_VERSION):
        raise StoreError(f"Unsupported runtime_version {version!r} in {path}")
    d = record.get("runtime")
    if not isinstance(d, dict) or "snap" not in d:
        return None
    try:
        intents = {}
        for i, x in (d.get("intents") or {}).items():
            try:
                intents[i] = from_dict(Intent, x)
            except ValueError:  # an action of another version of Orch
                intents[i] = from_dict(Intent, {**x, "action": None, "state": IntentState.FAILED.value})
        try:
            pending = from_dict(Event, d["pending"]) if d.get("pending") else None
        except ValueError:
            pending = None
        st = from_dict(State, {**d, "intents": {}, "pending": None})
        st.intents, st.pending = intents, pending
    except (ValueError, TypeError, KeyError, AttributeError):
        return None
    if version == 1 and not st.v2_migrated:
        from .migrate import migrate_v1_to_v2
        return migrate_v1_to_v2(st, path.parent, d["snap"].get("milestones", []))
    return st


def _read_lines(path: Path) -> Iterator[Dict[str, Any]]:
    try:
        lines = path.read_bytes().split(b"\n")
    except OSError:
        return
    for ln in lines:
        try:
            r = json.loads(ln) if ln.strip() else None
        except ValueError:  # torn by a crash
            continue
        if isinstance(r, dict):
            yield r
