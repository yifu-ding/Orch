"""Recovery (F2): retries, backups, the steps of a switch, handovers and sessions (REC-1…6, 8, SES-1…6, MOD-6).

Retry (Agent.retry)
  A failure sets `until`, the time of the next try. Nothing is held after a failed turn: whatever message starts a turn
  meanwhile is a try too (contracts, TurnStarted). A failure without a turn (send failed, program gone, no answer) holds
  the agent (SEND_FAILED) until the try. At the try `until` moves on to the time when a try without any answer counts as
  failed. `until` 0: nothing is due; the state only carries the choices tried during a switch, or the unfinished turn of
  an agent that failed.
Switch (Agent.switch), each step saved before its effect, so a restart repeats the last one
  PENDING (user: until the agent is settled; automatic: until no job runs) -> TESTING (the agent is held from here on)
  -> HANDOVER, where the old model writes it -> OPENING -> HANDOVER, where the upper level writes it -> CONFIRMING: one
  first message goes out, the first output that answers it proves the session -> DONE. The upper level is asked only
  when the new program is open: then nothing runs on in the old or a wrong session, and it is not asked for nothing.
  While OPENING or CONFIRMING a failed try is repeated as above: `until` set: waiting; `until` 0: trying since step_at.
An unfinished turn is the agent's last one that ended with an error or was stopped. In the same session it is told to
go on; in another session its messages are sent again (MESSAGE_AGAIN), except those an instruction replaces (SES-6).
"""
from __future__ import annotations

import re
from dataclasses import replace
from typing import Any, Dict, List, Optional, Sequence, Tuple, Type

from .adapters.base import sanitize_error_detail
from .contracts import (Action, AdvanceSwitch, Agent, AgentFailed, CheckSwitchSession, Choice, CloseGate, CommandReply, Drop, DropReason,
                        AgentEvent, ErrorClass, Event, FailCause, ForceSwitch, Gate, GateAnswer, GateCause, GateKind, HoldAgent,
                        HoldReason, MarkFailed, Message, MessageStatus, OpenGate, OrchStarted, ProcessExited, QueueModel, Refusal, RouteChanged,
                        ReleaseAgent, Resend, RestartSession, Retry, RetryAgent, RetryState, Role, Send, SendFailed, SessionChange,
                        SessionChanged, SmokeResult, SmokeTest, Snapshot, StartSwitch, Switch, SwitchReason, SwitchSessionChecked, SwitchStep,
                        Text, TextKey, TextRef, Tick, ToolStart, ToUser, Trigger, Turn, TurnEnded, TurnStatus, USER,
                        new_id)

from .adapters.opencode import missing_signature_history
from . import model_picker
from .models import same_model

NAME = "recovery"
P, T, H, O, C, D, F = (SwitchStep.PENDING, SwitchStep.TESTING, SwitchStep.HANDOVER, SwitchStep.OPENING,
                       SwitchStep.CONFIRMING, SwitchStep.DONE, SwitchStep.FAILED)
WORKING = (Role.MANAGER, Role.CRITIC, Role.WORKER)  # the roles with a handover, notices and gates
GATES = (GateCause.ALL_FAILED, GateCause.AGENT_FAILED, GateCause.BILLING, GateCause.MISSING_CLI, GateCause.USER_ACTION)
CONTINUES = (TextKey.RETRY_CONTINUE, TextKey.RESTART_CONTINUE)
OWN = CONTINUES + (TextKey.MESSAGE_AGAIN, TextKey.HANDOVER_WRITE, TextKey.HANDOVER_INSTRUCTION,
                   TextKey.MANAGER_TAKEOVER, TextKey.SESSION_RETURN, TextKey.SESSION_FRESH)  # never sent again
_REMINDER = re.compile(r"\s*<system-reminder>.*?</system-reminder>\s*", re.S)


# Older adapters report authentication failures as OTHER or BILLING.
_AUTH_ERROR = re.compile(r"\b(?:401|403|unauthorized|unauthenticated|authentication[_ ](?:failed|error)|"
                         r"invalid[_ ](?:api[_ ]?key|access[_ ]token)|incorrect api key)\b", re.I)


_USAGE_LIMIT_ERROR = re.compile(
    r"rate[\s_-]*limit|usage[\s_-]*limit|retry[\s_-]*limit|exceeded retry limit|"
    r"resource[\s_-]*exhausted|5[\s-]*hour.{0,30}(?:limit|quota|cap)|"
    r"hit your .{0,40}limit|limit reached|quota|too many requests|\b429\b|overloaded|capacity|"
    r"5\s*小时.{0,20}(?:额度|限制|上限)|(?:额度|配额)(?:已满|用尽|已用完|不足|超限|达到上限)|"
    r"请求过于频繁|频率超限|限流",
    re.IGNORECASE,
)


def _is_usage_limit_error(error: ErrorClass, why: str, after: float = 0.0) -> bool:
    return error == ErrorClass.BILLING or after > 0 or bool(_USAGE_LIMIT_ERROR.search(why or ""))


def _failure_class(error: ErrorClass, why: str) -> ErrorClass:
    if error in (ErrorClass.OTHER, ErrorClass.BILLING, ErrorClass.TRANSIENT) and _AUTH_ERROR.search(why or ""):
        return ErrorClass.AUTH
    return error


def _auth_channel(c: Choice) -> Tuple[str, str, str, str]:
    # The account catalog uses backend.channel.model IDs. Never compare secret env values.
    parts = c.model_id.split(".", 2)
    channel = parts[1] if len(parts) == 3 and parts[0] == c.backend else ""
    return c.backend, c.provider, c.session_key, channel


class _Module:
    name = NAME

    def decide(self, snap: Snapshot, event: Event, prior: Sequence[Action] = ()) -> List[Action]:
        return _Decide(snap, event).run()


def module() -> _Module:
    return _Module()


class _Decide:
    def __init__(self, snap: Snapshot, event: Event):
        self.s, self.ev = snap, event
        # an agent's own event may be decided long after it happened (replay): its time stays its own
        self.now = event.at or snap.now
        self.out: List[Action] = []
        self.n = 0
        self.holds = {a.id: set(a.holds) for a in snap.agents.values()}

    def run(self) -> List[Action]:
        ev, a = self.ev, self.s.agents.get(self.ev.agent)
        if isinstance(ev, Tick):
            for x in self.s.agents.values():
                self.tick(x)
        elif isinstance(ev, OrchStarted):
            for x in self.s.agents.values():
                self.started(x)
        elif isinstance(ev, GateAnswer):
            self.gate_answered(ev)
        elif isinstance(ev, ForceSwitch):
            self.force(ev, a)
        elif isinstance(ev, RetryAgent):
            if ev.repaired and a and self.can_probe_route(a) and not a.retry.repair_stage:
                self.probe_route(a)
                self.add(CommandReply(ev.id))
            elif (ev.retry_until and a and self.s.can_retry_now(a.id) and a.retry.until == ev.retry_until):
                if a.switch:
                    self.switch_again(a, a.switch, a.retry)
                else:
                    self.try_again(a)
                self.add(CommandReply(ev.id))
            elif not ev.repaired and not ev.retry_until and a is not None and self.s.can_retry(a.id):
                self.works_again(a, a.choice)
                self.add(CommandReply(ev.id))
            else:
                why = Refusal.UNKNOWN if a is None else Refusal.NOT_RETRYABLE
                self.add(CommandReply(ev.id, False, TextRef(TextKey.COMMAND_REFUSED, {"why": why})))
        elif isinstance(ev, RouteChanged) and a and self.can_probe_route(a):
            self.probe_route(a)
        elif isinstance(ev, SwitchSessionChecked) and a:
            self.session_checked(a, ev)
        elif a is not None:
            self.agent_event(a, ev)
        return self.out

    def agent_event(self, a: Agent, ev: Event) -> None:
        t = self.s.turns.get(a.id)
        if isinstance(ev, SmokeResult):
            self.smoked(a, ev)
        elif not a.is_open:
            return
        elif isinstance(ev, TurnEnded):
            self.turn_ended(a, ev)
        elif isinstance(ev, (Text, ToolStart)):
            if (a.switch and a.switch.step == C and a.switch.target.backend != "opencode"
                    and (not t or same_model(a.switch.target, t.reported_model or a.actual_model))
                    and _running(t) and self.confirmation_turn(a, t, ev) and (isinstance(ev, ToolStart) or ev.text.strip())):
                self.done(a, a.switch)
        elif isinstance(ev, SessionChanged):
            self.session(a, ev)
        elif isinstance(ev, SendFailed):
            if ev.dead_stream and a.proc is None and self.can_resume_cli(a):
                return self.cli_gone(a, ev.detail)
            self.failure(a, ev.error, ev.detail, hold=True)
        elif isinstance(ev, AgentFailed):
            if (a.retry and a.retry.cli_resume and a.proc is None and self.can_resume_cli(a)
                    and ev.error in (ErrorClass.TRANSIENT, ErrorClass.OTHER)):
                return self.cli_gone(a, ev.why)
            self.failure(a, ev.error, ev.why, self.cut(a), hold=True)
        elif isinstance(ev, ProcessExited):
            if ev.asked or a.proc is not None:
                return
            if self.can_resume_cli(a) and (not ev.reported or ev.interrupted_turn) and (
                    ev.exit_code != 0 or self.waiting(a) or self.s.running_jobs(a.id) or self.unfinished(a)):
                why = f"CLI exited (code {ev.exit_code})" if ev.exit_code is not None else "CLI process exited"
                return self.cli_gone(a, ev.detail or why)
            if ev.reported or self.s.running_jobs(a.id):  # with a job: the supervisor wakes the agent
                return
            if a.switch or self.waiting(a):  # an idle program with nothing to do opens again with the next message
                self.failure(a, ErrorClass.TRANSIENT, ev.detail, self.cut(a), hold=True)

    # -------------------------------------------------------------------------------------------- small things

    def add(self, action: Action) -> None:
        self.out.append(action)

    def hold(self, a: Agent, reason: HoldReason) -> None:
        if reason not in self.holds[a.id]:
            self.holds[a.id].add(reason)
            self.add(HoldAgent(a.id, reason))

    def release(self, a: Agent, reason: HoldReason) -> None:
        if reason in self.holds[a.id]:
            self.holds[a.id].discard(reason)
            self.add(ReleaseAgent(a.id, reason))

    def send(self, to: str, key: TextKey, values: Optional[Dict[str, Any]] = None, body: str = "", continues: str = "",
             bypass: Tuple[HoldReason, ...] = (), kind: Type[Send] = Send) -> str:
        mid = new_id(NAME, self.ev, self.n)
        self.n += 1
        self.add(kind(message=Message(mid, recipient=to, body=body, text=TextRef(key, values or {}), continues=continues,
                                      needs_answer=to != USER, trigger=Trigger.ORCH), bypass=bypass))
        return mid

    def retry(self, a: Agent, state: Optional[RetryState]) -> None:
        if state != a.retry:
            self.add(Retry(a.id, state))

    def waiting(self, a: Agent) -> List[Message]:
        """Messages to it that still need an answer."""
        return [m for m in self.s.messages.values() if m.recipient == a.id and m.open]

    def unfinished(self, a: Agent) -> Optional[Turn]:
        if a.resume_idle or not a.is_open:
            return None
        t = self.s.turns.get(a.id)
        if t is None or t.cancelled or t.status not in (TurnStatus.ERROR, TurnStatus.STOPPED) or TextKey.HANDOVER_WRITE in t.keys:
            return None
        if not (t.started_by or t.joined or t.jobs):
            if t.triggers == [Trigger.USER_CHAT] or t.status == TurnStatus.STOPPED:
                return None  # user stopped in a terminal, or synthetic idle stop with no active turn inputs
        return t

    def cut(self, a: Agent) -> str:
        """Id of the turn that is cut off: the open one (frozen), or the unfinished one."""
        t = self.s.turns.get(a.id)
        if _running(t):
            return t.id  # type: ignore[union-attr]
        t = self.unfinished(a)
        return t.id if t else ""

    def down(self, a: Agent) -> bool:
        """Failed, with nothing left to try."""
        return bool(a.failed_why) and HoldReason.SEND_FAILED in a.holds and a.switch is None

    def blocked(self, a: Agent) -> bool:
        """Its program is not Orch's to restart now."""
        return (not a.is_open or a.stopped_by_user or a.id in self.s.terminals
                or HoldReason.STOPPED in a.holds or HoldReason.TERMINAL in a.holds)

    def upper(self, a: Agent) -> Optional[Agent]:
        """Workers and critics answer to the manager (docs/pairs.md)."""
        return self.s.manager if a.role in (Role.WORKER, Role.CRITIC) else None

    def history(self, a: Agent) -> bool:
        return a.session is not None and a.id in self.s.turns

    # ----------------------------------------------------------------------------------------------- failures

    def can_resume_cli(self, a: Agent) -> bool:
        return bool(a.caps.reconnects and a.session and a.session.session_id and not a.switch
                    and not a.failed_why and not (a.retry and a.retry.repair_stage))

    def cli_gone(self, a: Agent, detail: str) -> None:
        # Keep the original retry budget across crashes of replacement processes and controller restarts.
        r = a.retry
        if not r or not (r.cli_resume or r.turn):
            r = RetryState(turn=self.cut(a))
        if r.attempt >= max(1, self.s.settings.retries) and not self.s.running_jobs(a.id):
            return self.choice_failed(a, replace(r, cli_resume=False, why=detail))
        delay = self.wait(r.attempt, 0, True) if r.attempt else 0
        self.hold(a, HoldReason.SEND_FAILED)
        self.retry(a, replace(r, cli_resume=True, awaiting_reply=False, why=detail, until=self.now + delay))

    def confirmation_turn(self, a: Agent, turn: Optional[Turn], ev: AgentEvent) -> bool:
        sw = a.switch
        if not sw or not turn:
            return False
        if sw.first_message and sw.first_message not in turn.started_by + turn.joined:
            return False
        if ev.stream and a.proc and ev.stream != a.proc.stream:
            return False
        if isinstance(ev, TurnEnded) and ev.session_id and sw.new and ev.session_id != sw.new.session_id:
            return False
        return True

    def turn_ended(self, a: Agent, ev: TurnEnded) -> None:
        sw, t = a.switch, self.s.turns.get(a.id)
        writing = sw is not None and sw.step == H and sw.handover_by == a.id and t is not None \
            and TextKey.HANDOVER_WRITE in t.keys
        if sw and sw.step == C and not self.confirmation_turn(a, t, ev):
            return
        if a.retry and a.retry.repair_stage == "session" and t and a.retry.repair_message not in t.started_by + t.joined:
            return
        if ev.status == TurnStatus.ERROR:
            if ev.meta.get("cli_exit") and self.can_resume_cli(a):
                return  # ProcessExited follows with the death of this specific process.
            self.failure(a, ev.error or ErrorClass.OTHER, ev.detail, t.id if t else "", ev.retry_after)
        elif ev.status == TurnStatus.STOPPED:
            if writing:
                self.handover_missing(a, sw)  # type: ignore[arg-type]
        elif writing:
            text = (t.reply.text if t and t.reply else t.text if t else "").strip()
            if text:
                self.handed_over(a, replace(sw, handover=text))
            else:
                self.handover_missing(a, sw)  # type: ignore[arg-type]
        elif sw is not None and sw.step == C:
            reported = t.reported_model if t else ""
            if sw.target.backend == "codex":
                reported = reported or a.actual_model
            if (sw.target.backend == "opencode" and not reported) or (reported and not same_model(sw.target, reported)):
                why = f"{sw.target.backend} reported {reported or 'no model'}, expected {sw.target.label}"
                self.test_failed(a, sw, SmokeResult(a.id, self.now, choice=sw.target, ok=False,
                                                    error=ErrorClass.OTHER, why=why))
            else:
                self.done(a, sw)
        elif sw is not None and sw.reason == SwitchReason.BACKUP and sw.step in (P, T):
            # The current session recovered before the backup opened.
            self.add(StartSwitch(sw, cancel=True))
            self.release(a, HoldReason.SWITCH)
            self.release(a, HoldReason.SEND_FAILED)
            self.close_gates(a)
        elif sw is None and not (a.retry and a.retry.repair_stage):
            self.release(a, HoldReason.SEND_FAILED)
            self.close_gates(a)

    def failure(self, a: Agent, error: ErrorClass, why: str, turn: str = "", after: float = 0.0,
                hold: bool = False) -> None:
        """One failed try. turn: the turn it cut off; hold: a try without a turn."""
        error = _failure_class(error, why)
        sw = a.switch
        if sw is not None and (sw.step in (O, C) or sw.step == H and sw.handover_by != a.id):  # the new one is open
            return self.switch_failed(a, sw, error, why, after, hold)
        if sw is not None and sw.step == H and sw.handover_by == a.id:
            return self.handover_missing(a, sw)
        if sw is not None and not (sw.step == P and sw.reason == SwitchReason.USER):
            return  # it is being switched anyway; what was cut off goes on after it
        if a.retry and a.retry.repair_stage == "session":
            return self.choice_failed(a, replace(a.retry, attempt=1, repair_stage="",
                                                 why=f"Saved session failed: {why or error.value}", error=error))
        if a.retry and a.retry.repair_stage in ("probe", "verified"):
            return
        if self.down(a):
            return
        r = a.retry or RetryState()
        turn, attempt = turn or r.turn, r.attempt + 1
        state = RetryState(attempt, 0.0, error, why, turn, list(r.tried))
        tries = self.s.settings.retries
        if error == ErrorClass.SESSION_LOST and (attempt == 1 or a.session is not None and a.session.confirmed):
            if self.blocked(a):  # a user terminal owns this session until it closes
                return self.retry(a, replace(state, until=self.now))
            return self.new_session(a, state)
        if error in (ErrorClass.AUTH, ErrorClass.BILLING, ErrorClass.MISSING_CLI):
            return self.choice_failed(a, state)
        if _is_usage_limit_error(error, why, after):
            if self.candidate(a, error, state.tried, a.choice) is not None:
                # Immediately smoke-test and fail over to configured backups instead of
                # burning multiple timed retries on a rate-limited or quota-exhausted model.
                return self.choice_failed(a, state)
            if not getattr(self.s.settings, "resume_on_usage_reset", True):
                # When auto-resume on usage reset is disabled and no backups remain,
                # do NOT schedule automatic timed retries; open an operational gate for manual resume.
                return self.choice_failed(a, state)
        if why == FailCause.FROZEN.value:  # SIL-4: frozen again after its one restart: no retry here, a backup or failed
            return self.choice_failed(a, state)
        if attempt >= tries and not self.s.running_jobs(a.id):  # REC-4: with a job, go on in the open program
            return self.choice_failed(a, state)
        if hold:
            self.hold(a, HoldReason.SEND_FAILED)
        others = self.candidate(a, error, state.tried, a.choice) is not None
        self.retry(a, replace(state, until=self.now + self.wait(attempt, after, others)))

    def wait(self, attempt: int, after: float, others: bool) -> float:
        """The existing waits; with no backup left, at least as long as the provider says."""
        waits = self.s.settings.retry_waits
        wait = waits[min(attempt, len(waits)) - 1] if waits else 0.0
        return wait if others else max(wait, after)

    def can_probe_route(self, a: Agent) -> bool:
        return bool(a.retry and a.session and not a.on_backup and not a.switch and a.is_open
                    and not a.retry.cli_resume and a.retry.error in (ErrorClass.TRANSIENT, ErrorClass.OTHER))

    def probe_route(self, a: Agent) -> None:
        # Tag the asynchronous result: an older probe may finish after another route change.
        key = new_id(NAME, self.ev)
        self.retry(a, replace(a.retry, repair_id=key, repair_stage="probe", repair_message="", until=0))
        self.add(SmokeTest(a.id, a.choice, repair_id=key))

    def attempt_repaired_session(self, a: Agent, r: RetryState) -> None:
        if self.blocked(a) or self.s.running_jobs(a.id) or _running(self.s.turns.get(a.id)):
            return
        waiting = self.waiting(a)
        pending = next((m for m in waiting if not m.taken_at and (not r.turn or m.continues == r.turn)), None)
        original = self.s.turns.get(a.id)
        if not pending and (not r.turn or original and original.id == r.turn and original.status == TurnStatus.OK):
            self.release(a, HoldReason.SEND_FAILED)
            self.close_gates(a)
            self.retry(a, None)
            return
        self.release(a, HoldReason.SEND_FAILED)
        self.add(RestartSession(a.id))
        if pending:
            mid = pending.id
            if pending.sent_at:
                self.add(Resend(mid, True))
        else:
            mid = self.send(a.id, TextKey.RETRY_CONTINUE, continues=r.turn)
        self.retry(a, replace(r, repair_stage="session", attempt=0, repair_message=mid,
                              until=self.now + self.s.settings.unanswered_after))

    def try_again(self, a: Agent) -> None:
        """The time `until` has come, outside a switch."""
        r, t = a.retry, self.s.turns.get(a.id)
        assert r is not None
        frozen = _running(t) and t is not None and t.id == r.turn
        if frozen and a.last_output > r.until:  # it writes again
            return self.retry(a, None)
        if self.blocked(a) or (_running(t) and not frozen) or HoldReason.TURN in a.holds and not frozen:
            return
        waiting = self.waiting(a)
        if r.cli_resume and a.proc is None:
            self.release(a, HoldReason.SEND_FAILED)
            self.retry(a, replace(r, attempt=r.attempt + 1, awaiting_reply=True, until=self.now + self.s.settings.unanswered_after))
            self.add(RestartSession(a.id))
            if r.turn and not any(m.continues == r.turn for m in waiting):
                self.send(a.id, TextKey.RETRY_CONTINUE, continues=r.turn)
            return
        cur_sid = a.session.session_id if a.session else ""
        active_waiting = [m for m in waiting if not (m.session_id and cur_sid and m.session_id != cur_sid)]
        if not r.turn and not active_waiting:
            self.release(a, HoldReason.SEND_FAILED)
            return self.retry(a, None)
        if (not r.turn and not frozen and not self.s.running_jobs(a.id)
                and not any(m.sent_at and not m.taken_at for m in active_waiting)):
            # Only unsent messages (or stale-session already-taken leftovers) remain: let flush_sends deliver them.
            self.release(a, HoldReason.SEND_FAILED)
            if a.proc is None:
                self.add(RestartSession(a.id))
            return self.retry(a, None)
        asked = next((m for m in waiting if m.continues and m.continues == r.turn), None)
        held = HoldReason.SEND_FAILED in a.holds
        if not held and (asked.sent_at if asked else not r.turn):  # the last try got no answer
            r = replace(r, attempt=r.attempt + 1)
            if r.attempt >= self.s.settings.retries and not self.s.running_jobs(a.id):
                return self.choice_failed(a, r)
        if r.error == ErrorClass.SESSION_LOST or (a.choice.backend == "opencode" and missing_signature_history(r.why)):
            # Also recover pending retries classified as transient by older controllers.
            return self.new_session(a, replace(r, error=ErrorClass.SESSION_LOST))
        restart = a.proc is None or frozen or (r.why in (FailCause.NO_ANSWER.value, FailCause.FROZEN.value)
                                               and not self.s.running_jobs(a.id))
        self.release(a, HoldReason.SEND_FAILED)
        if restart:
            self.add(RestartSession(a.id))
        else:
            for m in waiting:
                if m.sent_at and not m.taken_at and m.status != MessageStatus.ANSWERED and not held:
                    self.add(Resend(m.id, True))
        if r.turn and asked is None:
            self.send(a.id, TextKey.RETRY_CONTINUE, continues=r.turn)
        self.retry(a, replace(r, awaiting_reply=True, until=self.now + self.s.settings.unanswered_after))

    def choice_failed(self, a: Agent, state: RetryState, sw: Optional[Switch] = None) -> None:
        """The choice (a switch: its target) does not work: the next one, in order, or the agent has failed."""
        failed = sw.target if sw else a.choice
        tried = state.tried + [failed.label] * (failed.label not in state.tried)
        queued = (a.queued_model if sw and sw.reason == SwitchReason.BACKUP and not self.blocked(a)
                   and not self.s.running_jobs(a.id) and not _running(self.s.turns.get(a.id)) else None)
        c = queued or self.candidate(a, state.error, tried, failed)
        if queued:
            self.add(QueueModel(a.id))
        turn = state.turn or (sw.turn if sw else "")
        if c is None:
            return self.fail(a, replace(state, tried=tried, turn=turn), sw)
        # no turn here: the switch has it, and must not make its first message's turn look like the unfinished one
        self.retry(a, RetryState(0, 0.0, state.error, state.why, "", tried))
        self.hold(a, HoldReason.SWITCH)
        step = P if not sw and self.s.running_jobs(a.id) else T
        base = replace(self.fresh(a, c, SwitchReason.USER if queued else SwitchReason.BACKUP), step=step, turn=turn, error=state.why,
                       trigger_error=(sw.trigger_error or sw.error) if sw else state.why)
        if sw is None:
            return self.add(StartSwitch(base))
        if (state.why == FailCause.FROZEN.value and sw.new and sw.new.session_id
                and c.session_key == sw.new.session_key):
            # The interrupted handover and its work live here, not in the last committed session.
            base = replace(base, new=sw.new, new_session=False)
        self.drop_first(sw)
        kept = self.s.messages.get(sw.handover_message)
        # what was written for the new session serves the next one too
        text = sw.handover or (kept.body if kept and not kept.open else "")
        self.add(AdvanceSwitch(replace(base, created=sw.created, unfinished=list(sw.unfinished), forced=sw.forced,
                                       old=sw.old, handover=text, handover_by=sw.handover_by,
                                       handover_request=sw.handover_request,
                                       handover_message=sw.handover_message if kept and kept.open else "")))

    def candidate(self, a: Agent, error: ErrorClass, tried: Sequence[str], failed: Choice) -> Optional[Choice]:
        for c in a.choices:
            if c.label in tried or c.same(failed) or c.same(a.choice):
                continue
            if error == ErrorClass.AUTH and _auth_channel(c) == _auth_channel(failed):
                continue
            if error == ErrorClass.MISSING_CLI and c.backend == failed.backend:
                continue
            if error == ErrorClass.BILLING and (c.backend, c.provider, c.session_key) == (
                    failed.backend, failed.provider, failed.session_key):
                continue
            return c
        return None

    def fail(self, a: Agent, state: RetryState, sw: Optional[Switch] = None) -> None:
        """REC-2, 3, 6: nothing is left to try."""
        why = sanitize_error_detail(state.why or str(state.error))
        self.add(MarkFailed(a.id, why))
        self.retry(a, replace(state, until=0.0) if state.turn else None)
        if sw is not None:
            self.drop_first(sw)
            self.add(AdvanceSwitch(replace(sw, step=F, step_at=self.now, error=why)))
        self.hold(a, HoldReason.SEND_FAILED)
        self.release(a, HoldReason.SWITCH)
        if a.role in (Role.FIXER, Role.ADVISOR) and not a.failed_why:
            self.send(USER, TextKey.NOTE_AGENT_FAILED, {"agent": a.id, "why": why}, kind=ToUser)
        if a.role not in WORKING:  # the monitor: the supervisor tells the manager (REC-10)
            return
        if not a.failed_why:  # else it never worked since they were told
            lead = self.s.manager
            if a.role in (Role.WORKER, Role.CRITIC) and lead is not None and lead.is_open:
                self.send(lead.id, TextKey.WORKER_FAILED, {
                    "worker": a.id, "why": why, "assignment": a.assignment.line if a.assignment else ""})
            self.send(USER, TextKey.NOTE_AGENT_FAILED, {"agent": a.id, "why": why}, kind=ToUser)
        values: Dict[str, Any] = {"agent": a.id, "why": why}
        one = len(state.tried) == 1
        if state.error == ErrorClass.AUTH:
            cause, key = GateCause.USER_ACTION, TextKey.GATE_AGENT_FAILED
        elif one and state.error in (ErrorClass.BILLING, ErrorClass.MISSING_CLI):
            billing = state.error == ErrorClass.BILLING
            cause, key = ((GateCause.BILLING, TextKey.GATE_BILLING) if billing
                          else (GateCause.MISSING_CLI, TextKey.GATE_MISSING_CLI))
        elif len(a.choices) > 1:
            cause, key = GateCause.ALL_FAILED, TextKey.GATE_ALL_FAILED
            values["choices"] = [c.label for c in a.choices]
        else:
            cause, key = GateCause.AGENT_FAILED, TextKey.GATE_AGENT_FAILED
        self.add(OpenGate(self.op_gate(a, cause, key, values)))

    def op_gate(self, a: Agent, cause: GateCause, key: TextKey, values: Dict[str, Any]) -> Gate:
        return Gate(f"op-{cause}-{a.id}", GateKind.OPERATIONAL, words=TextRef(key, values), opened=self.now, agent=a.id,
                    cause=cause)

    def close_gates(self, a: Agent, causes: Sequence[GateCause] = GATES) -> None:
        for g in self.s.gates.values():
            if g.is_open and g.agent == a.id and g.cause in causes:
                self.add(CloseGate(g.id, withdrawn=True))

    # --------------------------------------------------------------------------------- smoke tests, ways back

    def gate_answered(self, ev: GateAnswer) -> None:
        """The user closed the gate of a failed agent (the account is paid, ...): test its choices now."""
        g = self.s.gates.get(ev.gate_id)
        a = self.s.agents.get(g.agent) if g else None
        if g and g.is_open and a and g.cause in GATES and self.down(a):
            self.test_all(a)

    def test_all(self, a: Agent) -> None:
        for c in a.choices or [a.choice]:
            self.add(SmokeTest(a.id, c))

    def smoked(self, a: Agent, ev: SmokeResult) -> None:
        sw = a.switch
        if not ev.applies_to(sw):
            return
        if ev.repair_id:
            r = a.retry
            if sw or not r or r.repair_id != ev.repair_id or r.repair_stage != "probe" or not ev.choice.same(a.choice):
                return
            if ev.ok:
                self.retry(a, replace(r, repair_stage="verified", until=0))
            else:
                self.choice_failed(a, replace(r, repair_stage="", why=f"Connection test failed: {ev.why}",
                                              error=ev.error or ErrorClass.TRANSIENT))
            return
        if a.retry and a.retry.repair_stage and not sw:
            return
        if sw is not None and sw.step == T and ev.choice.same(sw.target):
            return self.tested(a, sw) if ev.ok else self.test_failed(a, sw, ev)
        if not ev.ok or sw is not None or self.blocked(a):
            return
        if self.down(a):
            self.works_again(a, ev.choice)
        elif self.may_return(a) and ev.choice.same(a.choices[0]):  # REC-5
            s = replace(self.fresh(a, a.choices[0], SwitchReason.RETURN), step=O)
            self.hold(a, HoldReason.SWITCH)
            self.add(StartSwitch(s))

    def works_again(self, a: Agent, c: Choice) -> None:
        """REC-6: one of a failed agent's choices works."""
        r = a.retry or RetryState()
        latest = self.s.turns.get(a.id)
        turn = "" if latest is not None and latest.status == TurnStatus.OK else r.turn or self.cut(a)
        if not c.same(a.choice):
            self.hold(a, HoldReason.SWITCH)
            self.retry(a, RetryState(0, 0.0, r.error, r.why))
            jobs = self.s.running_jobs(a.id)
            if not jobs:
                self.release(a, HoldReason.SEND_FAILED)
            return self.add(StartSwitch(replace(self.fresh(a, c, SwitchReason.BACKUP), step=P if jobs else O, turn=turn)))
        self.release(a, HoldReason.SEND_FAILED)
        self.close_gates(a)
        if a.proc is None:
            self.add(RestartSession(a.id))
        if turn and not any(m.continues == turn for m in self.waiting(a)):
            self.send(a.id, TextKey.RETRY_CONTINUE, continues=turn)
        self.retry(a, RetryState(0, self.now + self.s.settings.unanswered_after, r.error, r.why, turn, awaiting_reply=True))

    def may_return(self, a: Agent) -> bool:
        """REC-5: on a backup, idle, and the session goes on with the main choice."""
        return bool(a.on_backup and a.choices and not a.choices[0].name and a.session is not None
                    and a.choices[0].session_key == a.session_key and a.switch is None and a.retry is None
                    and not a.failed_why and not a.holds and not self.blocked(a) and self.s.settled(a.id)
                    and a.id not in self.s.discussions)

    def return_due(self, a: Agent) -> bool:
        # CONTRACT: the time a backup came into use is not recorded; the notice about the switch, or the last test, tells
        told = [m.created for m in self.s.messages.values() if m.key == TextKey.NOTE_SWITCHED and m.text
                and m.text.values.get("agent") == a.id]
        return self.now - max([a.last_smoke] + told) >= self.s.settings.return_after

    # ---------------------------------------------------------------------------------------- steps of a switch

    def fresh(self, a: Agent, target: Choice, reason: SwitchReason) -> Switch:
        new = a.sessions.get(target.session_key)
        return Switch(a.id, target, reason, created=self.now, step_at=self.now, old=a.session, new=new,
                      new_session=new is None and self.history(a))

    def step(self, sw: Switch, step: SwitchStep, **kw: Any) -> None:
        self.add(AdvanceSwitch(replace(sw, step=step, step_at=self.now, checked_at=0, **kw)))

    def ready(self, a: Agent, sw: Switch) -> bool:
        if self.blocked(a):
            return False
        if sw.forced:
            return True
        if _running(self.s.turns.get(a.id)) or HoldReason.TURN in a.holds:
            return False
        if sw.reason == SwitchReason.USER and not (a.retry or a.failed_why):
            return self.s.settled(a.id)
        # it fails now: what it did not answer moves with it, only its jobs count
        return not (self.s.open_jobs(a.id) if sw.reason == SwitchReason.USER else self.s.running_jobs(a.id))

    def test(self, a: Agent, sw: Switch, **kw: Any) -> None:
        self.hold(a, HoldReason.SWITCH)
        self.step(sw, T, **kw)

    def tested(self, a: Agent, sw: Switch) -> None:
        if not self.ready(a, sw):
            if sw.reason == SwitchReason.USER:
                self.release(a, HoldReason.SWITCH)
            return self.step(sw, P)
        if (sw.reason == SwitchReason.USER and sw.new_session and not sw.forced and a.role in WORKING
                and not (a.retry or a.failed_why)):
            mid = self.send(a.id, TextKey.HANDOVER_WRITE, {"agent": a.id}, bypass=(HoldReason.SWITCH,))
            return self.step(sw, H, handover_by=a.id, handover_request=mid)
        self.open(a, sw)

    def test_failed(self, a: Agent, sw: Switch, ev: SmokeResult) -> None:
        if sw.reason != SwitchReason.USER:
            r = a.retry or RetryState()
            error = _failure_class(ev.error or ErrorClass.OTHER, ev.why)
            return self.choice_failed(a, RetryState(0, 0.0, error, ev.why, sw.turn or r.turn, list(r.tried)), sw)
        self.give_up(a, sw, ev.why)

    def give_up(self, a: Agent, sw: Switch, why: str) -> None:
        """A user's switch, or the way back to the main choice, failed: the agent goes on as before."""
        self.drop_first(sw)
        self.step(sw, F, error=why)
        self.send(USER, TextKey.SMOKE_FAILED, {"agent": a.id, "choice": sw.target.label, "why": why}, kind=ToUser)
        m = self.s.messages.get(sw.handover_message)
        if m is not None and m.status == MessageStatus.ANSWERED:
            self.add(Resend(m.id))  # the old session has not seen it
        opened = sw.step in (O, C) or sw.step == H and sw.handover_by != a.id
        turn = sw.turn or (a.retry.turn if a.retry else "") or ("" if opened and sw.step != O else self.cut(a))
        if a.failed_why and (opened or HoldReason.SEND_FAILED in a.holds):
            self.hold(a, HoldReason.SEND_FAILED)
            self.retry(a, RetryState(0, 0.0, why=why, turn=turn) if turn else None)
        elif opened:
            self.retry(a, None)
            if turn and not any(m.trigger == Trigger.USER_CHAT for m in self.waiting(a)):
                self.send(a.id, TextKey.RESTART_CONTINUE, continues=turn)
        elif turn and not a.retry and not _running(self.s.turns.get(a.id)):  # it failed meanwhile
            self.retry(a, RetryState(1, self.now + self.wait(1, 0.0, True), turn=turn))
        self.release(a, HoldReason.SWITCH)

    def open(self, a: Agent, sw: Switch, kind: Optional[type] = None, **kw: Any) -> None:
        """OPENING: from here on the switch carries what was cut off."""
        turn = sw.turn or (a.retry.turn if a.retry else "")
        for m in self.waiting(a):
            if m.key in CONTINUES + (TextKey.HANDOVER_WRITE,) and m.id != sw.first_message:
                turn = turn or m.continues
                self.add(Drop(m.id, DropReason.REPLACED))
        if a.retry is not None:
            self.retry(a, replace(a.retry, attempt=a.retry.attempt if sw.step in (O, C) else 0, until=0.0, turn=""))
        self.hold(a, HoldReason.SWITCH)
        self.release(a, HoldReason.SEND_FAILED)
        sw = replace(sw, step=O, step_at=self.now, checked_at=0, turn=turn, **kw)
        self.add(StartSwitch(sw) if kind is StartSwitch else AdvanceSwitch(sw))

    def new_session(self, a: Agent, state: RetryState) -> None:
        """SES-2, 3: the CLI lost or refuses the session: the same choice, a new session, once."""
        sw = replace(self.fresh(a, a.choice, SwitchReason.SESSION_LOST), new=None, new_session=self.history(a),
                     tried_new=True, turn=state.turn, error=state.why)
        for m in self.waiting(a):
            if m.key in CONTINUES:
                self.add(Drop(m.id, DropReason.REPLACED))
        self.retry(a, replace(state, until=0.0, turn=""))
        self.hold(a, HoldReason.SWITCH)
        self.release(a, HoldReason.SEND_FAILED)
        self.add(StartSwitch(replace(sw, step=O)))

    def session(self, a: Agent, ev: SessionChanged) -> None:
        sw = a.switch
        if ev.change in (SessionChange.LOST, SessionChange.DIFFERENT):
            if sw is None or sw.step in (O, C, H):
                self.failure(a, ErrorClass.SESSION_LOST, ev.detail, self.cut(a))
        elif ev.change in (SessionChange.NEW, SessionChange.RESUMED):
            if sw is not None and sw.step == O:
                self.opened(a, sw)
            elif sw is not None and sw.step == C:
                if ev.change == SessionChange.RESUMED and not self.is_open(sw.first_message):
                    self.go_on(a, sw)
            elif sw is None:
                self.resumed(a)

    def resumed(self, a: Agent) -> None:
        """The program is open again (SIL-4, StartAgents, after a terminal, ...): an unfinished turn goes on, unless
        the user asked to resume the session idle (ResumeAgents): then nothing is sent."""
        if a.resume_idle:
            return
        if any(m.trigger == Trigger.USER_CHAT for m in self.waiting(a)):
            return
        t = self.unfinished(a)
        if t is None or a.retry or a.failed_why or any(m.continues for m in self.waiting(a)):
            return
        for i in t.started_by + t.joined:
            m = self.s.messages.get(i)
            if m and m.session_id and a.session and m.session_id != a.session.session_id:
                return  # it ran in the session of a switch that failed
        self.send(a.id, TextKey.RESTART_CONTINUE, continues=t.id)

    def is_open(self, mid: str) -> bool:
        m = self.s.messages.get(mid)
        return m is not None and m.open

    def opened(self, a: Agent, sw: Switch) -> None:
        """The new program is open. What is needed now: the first message, a handover for it, or nothing."""
        t = self.unfinished(a)
        turn = sw.turn or (t.id if t else "")
        ids = list(sw.unfinished)
        for i in (t.started_by + t.joined if t else []) + [m.id for m in self.s.messages.values()
                                                         if turn and m.reply_turn == turn and m.recipient == a.id]:
            m = self.s.messages.get(i)
            if m is not None and m.key not in OWN and i not in ids and i != sw.handover_message:
                ids.append(i)
        sw = replace(sw, turn=turn, unfinished=ids)
        if sw.first_message:  # opened again during CONFIRMING
            if self.is_open(sw.first_message):
                return self.step(sw, C)
            return self.go_on(a, sw)
        if sw.new_session:
            return self.start_new(a, sw)
        old, new = sw.old, a.sessions.get(sw.target.session_key)
        if old is not None and new is not None and new.session_id != old.session_id and sw.new is not None:  # SES-4
            mid = self.send(a.id, TextKey.SESSION_RETURN, {"turns_dir": self.turns_dir(), "since": new.last_used},
                            bypass=(HoldReason.SWITCH,))
            return self.step(sw, C, first_message=mid)
        if not sw.turn or old is None:
            return self.done(a, sw)  # nothing to say: a rejection would follow with the next message (SES-2)
        key = TextKey.MESSAGE_AGAIN if sw.forced else TextKey.RETRY_CONTINUE
        mid = self.send(a.id, key, continues=sw.turn, bypass=(HoldReason.SWITCH,))
        self.step(sw, C, first_message=mid)

    def go_on(self, a: Agent, sw: Switch) -> None:
        """The first message was taken in, but its turn was cut off."""
        t = self.unfinished(a)
        if t is None:
            return self.done(a, sw) if sw.step == O else None
        mid = self.send(a.id, TextKey.RETRY_CONTINUE, continues=t.id, bypass=(HoldReason.SWITCH,))
        self.step(sw, C, first_message=mid)

    def turns_dir(self) -> str:
        return f"{self.s.run.run_dir}/rounds"

    def start_new(self, a: Agent, sw: Switch) -> None:
        """A new session: its first message, or who is to write it (SES-5; v2 D5 dead-model excerpt fallback)."""
        m = self.s.messages.get(sw.handover_message)
        if m is not None and m.status == MessageStatus.WAITING and not m.sent_at and m.drop is None:
            self.add(Send(message=m, bypass=(HoldReason.SWITCH,)))
            return self.step(sw, C, first_message=m.id)
        body = sw.handover or (m.body if m is not None else "")
        if not body and self.s.file_backed and a.role in WORKING:
            failed_label = sw.old.choice.label if sw.old and sw.old.choice else a.choice.label
            reason = sw.error or sw.trigger_error or (sw.reason.value if isinstance(sw.reason, SwitchReason) else str(sw.reason))
            body = model_picker.build_dead_model_excerpt(
                snap=self.s,
                agent_id=a.id,
                failed_model=failed_label,
                reason=reason,
            )
            sw = replace(sw, handover=body)
        if body:
            mid = self.send(a.id, TextKey.HANDOVER_INSTRUCTION, body=body, bypass=(HoldReason.SWITCH,))
        elif a.role == Role.MANAGER:
            last = self.s.turns.get(a.id)
            mid = self.send(a.id, TextKey.MANAGER_TAKEOVER, {"turns_dir": self.turns_dir(),
                                                             "latest": last.id if last else ""},
                            bypass=(HoldReason.SWITCH,))
        elif a.role in WORKING:
            return self.ask_upper(a, sw)
        else:
            return self.done(a, sw)
        self.step(sw, C, first_message=mid)

    def done(self, a: Agent, sw: Switch) -> None:
        up = self.upper(a)
        instructed = sw.handover_by not in ("", a.id) and up is not None  # by the upper level, or the user for it
        self.step(sw, D)
        given = self.s.messages.get(sw.handover_message) or self.s.messages.get(sw.handover_request)
        if instructed and given is not None:  # SES-6
            for m in self.waiting(a):
                if m.sender == up.id and m.seq < given.seq and m.id != sw.first_message:  # type: ignore[union-attr]
                    self.add(Drop(m.id, DropReason.REPLACED))
        again = [m for m in (self.s.messages.get(i) for i in sw.unfinished) if m is not None
                 and not (instructed and up is not None and m.sender == up.id)
                 and (sw.new is None or m.session_id != sw.new.session_id)]
        other = sw.new_session or (sw.new is not None and sw.old is not None
                                   and sw.new.session_id != sw.old.session_id)
        if other and again:
            self.send(a.id, TextKey.MESSAGE_AGAIN, body="\n\n".join(_again(m) for m in again), continues=sw.turn,
                      bypass=(HoldReason.SWITCH,))  # before the ones that waited: the hold is lifted once it is out
            new_sid = sw.new.session_id if sw.new else ""
            for m in again:
                if (m.open and m.status == MessageStatus.DELIVERED and m.id != sw.first_message
                        and m.session_id and new_sid and m.session_id != new_sid):
                    self.add(Drop(m.id, DropReason.REPLACED))
        else:
            self.release(a, HoldReason.SWITCH)
        self.release(a, HoldReason.SEND_FAILED)
        self.close_gates(a, GATES + (GateCause.HANDOVER,))
        if a.retry is not None:
            self.retry(a, None)
        self.send(USER, TextKey.NOTE_SWITCHED, {"agent": a.id, "choice": sw.target.label, "new_session": sw.new_session},
                  kind=ToUser)

    def switch_failed(self, a: Agent, sw: Switch, error: ErrorClass, why: str, after: float, hold: bool) -> None:
        """OPENING or CONFIRMING failed: a new session (once), another try, or the choice does not work."""
        r = a.retry or RetryState()
        if error == ErrorClass.SESSION_LOST and not sw.tried_new:
            self.drop_first(sw)
            return self.open(a, replace(sw, first_message="", step=T), new=None, tried_new=True, error=why,
                             new_session=self.history(a))
        state = replace(r, attempt=r.attempt + 1, error=error, why=why, until=0.0, awaiting_reply=False)
        if sw.reason == SwitchReason.BACKUP and _is_usage_limit_error(error, why, after):
            next_tried = state.tried + [sw.target.label] * (sw.target.label not in state.tried)
            if self.candidate(a, error, next_tried, sw.target) is not None:
                return self.choice_failed(a, state, sw)
        if error in (ErrorClass.TRANSIENT, ErrorClass.OTHER) and state.attempt < self.s.settings.retries:
            if hold:
                self.hold(a, HoldReason.SEND_FAILED)
            return self.retry(a, replace(state, until=self.now + self.wait(state.attempt, after, False)))
        if sw.reason in (SwitchReason.USER, SwitchReason.RETURN):
            return self.give_up(a, sw, why)
        self.choice_failed(a, state, sw)

    def drop_first(self, sw: Switch) -> None:
        """Orch's own words to a session that is given up."""
        if sw.first_message != sw.handover_message and self.is_open(sw.first_message):
            self.add(Drop(sw.first_message, DropReason.REPLACED))

    # ------------------------------------------------------------------------------------------------ handover

    def handover_missing(self, a: Agent, sw: Switch) -> None:
        """The old model does not write it."""
        self.open(a, replace(sw, handover_by="", handover_request=""))

    def handed_over(self, a: Agent, sw: Switch) -> None:
        if self.ready(a, sw):
            return self.open(a, sw)
        self.add(AdvanceSwitch(sw))  # opened by a Tick once it is settled

    def ask_upper(self, a: Agent, sw: Switch) -> None:
        up = self.upper(a)
        if up is None or not up.is_open or self.down(up):
            return self.ask_user(a, sw, up)
        why = sw.error or str(sw.reason)
        if a.role in (Role.WORKER, Role.CRITIC):
            mid = self.send(up.id, TextKey.HANDOVER_REQUEST_CRITIC, {
                "agent": a.id, "why": why, "assignment": a.assignment.line if a.assignment else ""})
        else:
            mid = self.send(up.id, TextKey.HANDOVER_REQUEST_MANAGER, {"agent": a.id, "why": why})
        self.step(sw, H, handover_by=up.id, handover_request=mid)

    def ask_user(self, a: Agent, sw: Switch, up: Optional[Agent]) -> None:
        by = up.id if up else "manager"
        self.add(OpenGate(self.op_gate(a, GateCause.HANDOVER, TextKey.GATE_HANDOVER, {"agent": a.id, "by": by})))
        self.step(sw, H, handover_by=USER)

    def instruction(self, a: Agent, sw: Switch) -> Optional[Message]:
        """The upper level's message to the agent, written once it knew of the request."""
        req = self.s.messages.get(sw.handover_request)
        if req is None or not req.taken_at:
            return None
        return next((m for m in self.s.messages.values()
                     if m.sender == req.recipient and m.recipient == a.id and m.created >= req.taken_at
                     and m.status == MessageStatus.WAITING and not m.sent_at and not m.holds and m.drop is None), None)

    def handover_tick(self, a: Agent, sw: Switch) -> None:
        since = max(sw.step_at, self.s.orch_started)
        if sw.handover_by == a.id:
            if sw.handover:
                if self.ready(a, sw):
                    self.open(a, sw)
            elif not _running(self.s.turns.get(a.id)) and self.now - since >= self.s.settings.handover_wait:
                self.handover_missing(a, sw)
            return
        m = self.instruction(a, sw)
        if m is not None:
            return self.begin(a, replace(sw, handover_message=m.id))
        if sw.handover_by == USER:
            g = self.s.gates.get(f"op-{GateCause.HANDOVER}-{a.id}")
            if g is None or not g.is_open:
                text = g.answer.text.strip() if g and g.answer else ""
                return self.begin(a, replace(sw, handover=text)) if text else self.ask_upper(a, sw)
            return
        up = self.s.agents.get(sw.handover_by)
        if up is None or not up.is_open or self.down(up):
            return self.ask_user(a, sw, up)
        if up.switch or up.retry or up.holds or _running(self.s.turns.get(up.id)) or up.id in self.s.discussions:
            return
        if self.now - max(since, up.idle_since) >= self.s.settings.handover_wait:
            self.ask_user(a, sw, up)

    def begin(self, a: Agent, sw: Switch) -> None:
        """There is an instruction now."""
        self.close_gates(a, (GateCause.HANDOVER,))
        if a.proc is None:  # the new program ended while it waited
            self.open(a, sw, new=sw.new)
        else:
            self.start_new(a, sw)

    # ------------------------------------------------------------------------------------- time, start, command

    def tick(self, a: Agent) -> None:
        sw, r = a.switch, a.retry
        if not a.is_open:
            if sw is not None:
                self.drop_first(sw)
                self.step(sw, F)
                self.release(a, HoldReason.SWITCH)
            if r is not None:
                self.retry(a, None)
            return
        if self.s.paused:
            if sw is not None and sw.reason == SwitchReason.USER:
                return self.switch_tick(a, sw)
            if sw is None and a.queued_model and not self.blocked(a) and not _running(self.s.turns.get(a.id)) and not self.s.running_jobs(a.id):
                target = a.queued_model
                self.add(QueueModel(a.id))
                if not (a.choice.same(target) and same_model(target, a.actual_model)):
                    self.add(StartSwitch(self.fresh(a, target, SwitchReason.USER)))
            return
        if sw is not None:
            return self.switch_tick(a, sw)
        if a.queued_model and not self.blocked(a) and not _running(self.s.turns.get(a.id)) and not self.s.running_jobs(a.id):
            target = a.queued_model
            self.add(QueueModel(a.id))
            if not (a.choice.same(target) and same_model(target, a.actual_model)):
                self.add(StartSwitch(self.fresh(a, target, SwitchReason.USER)))
            return
        if r and r.repair_stage == "probe":
            return
        if r and r.repair_stage == "verified":
            return self.attempt_repaired_session(a, r)
        if r and r.repair_stage == "session":
            if (self.now >= r.until and not self.blocked(a) and not _running(self.s.turns.get(a.id))
                    and not self.s.running_jobs(a.id)):
                msg = self.s.messages.get(r.repair_message)
                if msg and msg.sent_at and not msg.holds:
                    self.choice_failed(a, replace(r, repair_stage="", attempt=1, why="Saved session did not answer"))
            return
        if HoldReason.SWITCH in a.holds and not any(HoldReason.SWITCH in m.bypass and m.sendable for m in self.waiting(a)):
            self.release(a, HoldReason.SWITCH)
        if self.down(a):
            opened = [g.opened for g in self.s.gates.values() if g.agent == a.id and g.cause in GATES]
            if not self.blocked(a) and self.now - max([a.last_smoke] + opened) >= self.s.settings.smoke_every:
                self.test_all(a)
        elif r is not None:
            if 0 < r.until <= self.now:
                self.try_again(a)
        elif self.may_return(a) and self.return_due(a):
            self.add(SmokeTest(a.id, a.choices[0]))

    def session_checked(self, a: Agent, ev: SwitchSessionChecked) -> None:
        sw = a.switch
        if (not sw or not sw.new or ev.switch_created != sw.created or ev.first_message != sw.first_message
                or ev.session_id != sw.new.session_id or not ev.model or not same_model(sw.target, ev.model)):
            return
        if sw.step == O and sw.first_message and ev.answered:
            self.done(a, sw)
        elif sw.step == O:
            self.opened(a, sw)
        elif sw.step == C and ev.answered:
            self.done(a, sw)

    def switch_tick(self, a: Agent, sw: Switch) -> None:
        r = a.retry
        reads_session = (sw.step in (O, C) and sw.target.backend == "codex"
                         or sw.step == O and sw.target.backend == "opencode")
        if (reads_session and sw.new and a.proc
                and a.proc.stream == sw.new.session_id and not self.blocked(a)):
            since = max(sw.step_at, self.s.orch_started)
            due = r.until if r and r.until else since + self.s.settings.unanswered_after
            if self.now >= due and (sw.checked_at < since or sw.checked_at == 0
                                    or _running(self.s.turns.get(a.id))
                                    and self.now - sw.checked_at >= self.s.settings.unanswered_after):
                self.add(CheckSwitchSession(a.id, sw.created, sw.first_message))
                return
        if sw.step == P:
            if self.ready(a, sw):
                return self.test(a, sw)
            if sw.reason == SwitchReason.USER and r is not None and 0 < r.until <= self.now:
                self.try_again(a)
        elif sw.step == H:
            if not self.blocked(a):
                self.handover_tick(a, sw)
        elif sw.step == C and sw.target.name and sw.target.backend == "opencode" and a.role == Role.WORKER and _running(self.s.turns.get(a.id)):
            # A named backup's first turn can hang inside provider retries. The switch
            # hold prevents the normal freeze supervisor from handling it.
            t = self.s.turns[a.id]
            if (self.blocked(a) or self.s.paused or self.s.finished or self.s.open_gates()
                    or a.id in self.s.discussions or a.tools or self.s.open_jobs(a.id)
                    or set(a.holds) - {HoldReason.SWITCH, HoldReason.TURN}):
                return
            if self.now - max(a.last_output, t.started, sw.step_at) >= self.s.settings.frozen_after:
                state = RetryState(error=ErrorClass.TRANSIENT, why=FailCause.FROZEN.value, turn=t.id,
                                   tried=list(r.tried) if r else [])
                self.choice_failed(a, state, replace(sw, forced=True))
        elif sw.step in (O, C) and not self.blocked(a) and not _running(self.s.turns.get(a.id)):
            if r is not None and r.until > 0:
                if r.until <= self.now:
                    self.switch_again(a, sw, r)
            elif self.now - max(sw.step_at, self.s.orch_started) >= self.s.settings.unanswered_after:
                self.switch_failed(a, sw, ErrorClass.TRANSIENT, FailCause.NO_ANSWER.value, 0.0, False)

    def switch_again(self, a: Agent, sw: Switch, r: RetryState) -> None:
        self.release(a, HoldReason.SEND_FAILED)
        self.retry(a, replace(r, until=0.0))
        if sw.step == O or a.proc is None:
            return self.step(sw, O)
        m = self.s.messages.get(sw.first_message)
        if m is None or not m.open:
            return self.go_on(a, sw)
        if m.sent_at:
            self.add(Resend(m.id, True))
        self.step(sw, C)

    def started(self, a: Agent) -> None:
        """OrchStarted (REC-7): the effect of the last step may not have happened, or its result is lost."""
        sw = a.switch
        if not a.is_open:
            return
        if self.s.paused:
            if sw is not None and sw.reason == SwitchReason.USER and (
                sw.step == T or sw.step == O and not (a.retry and a.retry.until)
            ):
                self.step(sw, sw.step)
            return
        if sw is not None:
            if sw.step == T or sw.step == O and not (a.retry and a.retry.until):
                self.step(sw, sw.step)
        elif (a.proc is None and not self.blocked(a) and not a.retry and not a.failed_why and self.unfinished(a)
              and not any(m.continues for m in self.waiting(a))):
            self.add(RestartSession(a.id))

    def force(self, cmd: ForceSwitch, a: Optional[Agent]) -> None:
        def refuse(why: Refusal) -> None:
            self.add(CommandReply(cmd.id, False, TextRef(TextKey.COMMAND_REFUSED, {"why": why})))

        if a is None:
            return refuse(Refusal.UNKNOWN)
        sw = a.switch
        if sw is None:
            if a.queued_model is not None:
                target = a.queued_model
                base = replace(self.fresh(a, target, SwitchReason.USER), forced=True)
                if not cmd.confirmed:
                    jobs = [j.label or j.id for j in self.s.running_jobs(a.id)]
                    return self.add(CommandReply(cmd.id, False, TextRef(TextKey.ASK_FORCE_SWITCH, {
                        "agent": a.id, "jobs": jobs, "new_session": base.new_session}),
                        ({"label": "force", "set": {"confirmed": True}},)))
                self.add(QueueModel(a.id))
                if not (a.choice.same(target) and same_model(target, a.actual_model)):
                    if self.blocked(a):
                        self.add(StartSwitch(base))
                    else:
                        self.hold(a, HoldReason.SWITCH)
                        self.add(StartSwitch(replace(base, step=T)))
                return self.add(CommandReply(cmd.id))
            return refuse(Refusal.NOT_OPEN)
        if sw.step in (O, C):
            if a.queued_model is not None and not a.queued_model.same(sw.target):
                target = a.queued_model
                kept = self.s.messages.get(sw.handover_message)
                text = sw.handover or (kept.body if kept and not kept.open else "")
                base = replace(
                    self.fresh(a, target, SwitchReason.USER),
                    forced=True,
                    step=P if self.blocked(a) else T,
                    turn=sw.turn,
                    old=sw.old,
                    unfinished=list(sw.unfinished),
                    handover=text,
                    handover_by=sw.handover_by,
                    handover_request=sw.handover_request,
                    handover_message=sw.handover_message if kept and kept.open else "",
                )
                if not cmd.confirmed:
                    jobs = [j.label or j.id for j in self.s.running_jobs(a.id)]
                    return self.add(CommandReply(cmd.id, False, TextRef(TextKey.ASK_FORCE_SWITCH, {
                        "agent": a.id, "jobs": jobs, "new_session": base.new_session}),
                        ({"label": "force", "set": {"confirmed": True}},)))
                self.drop_first(sw)
                self.add(QueueModel(a.id))
                if a.retry is not None:
                    self.retry(a, None)
                self.hold(a, HoldReason.SWITCH)
                self.add(AdvanceSwitch(base))
                return self.add(CommandReply(cmd.id))
            if a.retry is not None and a.retry.until > 0:
                self.switch_again(a, sw, a.retry)
                return self.add(CommandReply(cmd.id))
            # Stalled OPENING/CONFIRMING with no retry timer: allow confirmed ForceSwitch to re-trigger immediately.
            if not cmd.confirmed:
                jobs = [j.label or j.id for j in self.s.running_jobs(a.id)]
                return self.add(CommandReply(cmd.id, False, TextRef(TextKey.ASK_FORCE_SWITCH, {
                    "agent": a.id, "jobs": jobs, "new_session": sw.new_session}),
                    ({"label": "force", "set": {"confirmed": True}},)))
            self.switch_again(a, sw, a.retry or RetryState())
            return self.add(CommandReply(cmd.id))
        own = sw.step == H and sw.handover_by == a.id
        if sw.step == T and sw.forced:
            return self.add(CommandReply(cmd.id))
        if sw.forced or not (sw.step in (P, T) or own):
            return refuse(Refusal.SWITCHING)
        if not cmd.confirmed:
            jobs = [j.label or j.id for j in self.s.running_jobs(a.id)]
            return self.add(CommandReply(cmd.id, False, TextRef(TextKey.ASK_FORCE_SWITCH, {
                "agent": a.id, "jobs": jobs, "new_session": sw.new_session}),
                ({"label": "force", "set": {"confirmed": True}},)))
        forced = replace(sw, forced=True)
        if sw.step == P:
            if self.blocked(a):  # done once it is Orch's again
                self.add(AdvanceSwitch(forced))
            else:
                self.test(a, forced)
        elif own:
            self.handover_missing(a, forced)
        else:
            self.add(AdvanceSwitch(forced))
        self.add(CommandReply(cmd.id))


def _running(t: Optional[Turn]) -> bool:
    return t is not None and t.status == TurnStatus.RUNNING


def _again(m: Message) -> str:
    """Its text as it was sent, without the old reminder."""
    return _REMINDER.sub("", m.rendered).strip() or m.body
