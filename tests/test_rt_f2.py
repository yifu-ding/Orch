"""F2 recovery (docs/redesign.md 2.10, 2.11, MOD-6): REC-1…6, 8; SES-1…6; MOD-6. Scenarios 9 to 12 of 4.4.

`World` applies the actions as the store does (only what recovery reads back), so a scenario runs event by event.
"""
from rt_helpers import *  # noqa: F401,F403

import copy

from orch.runtime import models
from orch.runtime.recovery import module

SONNET = Choice("claude", model="sonnet", model_id="sonnet", name="sonnet")  # a backup that keeps the session
W = "worker-1"


class World:
    def __init__(self, snap: Snapshot):
        self.s, self.n, self.log = snap, 0, []

    def a(self, agent_id: str = W) -> Agent:
        return self.s.agents[agent_id]

    def do(self, ev: Event, mod: Any = None) -> List[Action]:
        self.n += 1
        if isinstance(ev, AgentEvent):
            ev = replace(ev, pos=f"p{self.n}")
        elif isinstance(ev, EngineEvent) and not isinstance(ev, Tick):
            ev = replace(ev, uid=ev.uid or f"u{self.n}")
        acts = decide(mod or module(), self.s, ev)
        self.apply(acts)
        self.log += acts
        return acts

    def later(self, dt: float) -> List[Action]:
        self.s.now += dt
        return self.do(Tick("", self.s.now))

    def ev(self, kind: type, agent_id: str = W, **kw: Any) -> List[Action]:
        return self.do(event(kind, self.s, agent_id, **kw))

    def end(self, agent_id: str = W, text: str = "Done.", status: str = "ok", error: Optional[str] = None,
            started_by: Sequence[str] = (), **kw: Any) -> List[Action]:
        """A turn of the agent ends (it took in `started_by`)."""
        self.n += 1
        kw.setdefault("id", f"r001-t{self.n:02d}-{agent_id}")
        self.s, ev = turn_ended(self.s, agent_id, text, error=error, started_by=list(started_by), **kw)
        if status == "stopped":
            self.s.turns[agent_id].status, ev = TurnStatus.STOPPED, replace(ev, status=TurnStatus.STOPPED)
        proc = self.a(agent_id).proc
        return self.do(replace(ev, stream=proc.stream) if proc else ev)

    def opened(self, change: str = "new", agent_id: str = W) -> List[Action]:
        """The engine opened the CLI: the store's part of SessionChanged."""
        a = self.a(agent_id)
        sw = a.switch
        key = sw.target.session_key if sw else a.session_key
        ref = a.sessions.get(key) if change == "resumed" else None
        if ref is None:
            self.n += 1
            ref = SessionRef(f"s{self.n}", key, sw.target if sw else a.choice, "/work", started=self.s.now)
        a.sessions[key] = ref
        if sw:
            sw.new = ref
        else:
            a.session_key = key
        a.proc = ProcRef(pid=200 + self.n, started=self.s.now, stream=f"{agent_id}-{self.n}")
        return self.ev(SessionChanged, agent_id, session_id=ref.session_id, change=change)

    def message(self, mid: str, to: str = W, sender: str = "manager", **kw: Any) -> Message:
        self.n += 1
        kw.setdefault("status", "waiting")
        m = message(mid, to, sender, created=self.s.now, seq=1000 + self.n, **kw)
        self.s.messages[mid] = m
        return m

    def sent(self, mid: str) -> None:
        m = self.s.messages[mid]
        m.sent_at = m.delivered_at = self.s.now
        m.status = MessageStatus.DELIVERED

    def taken(self, mid: str) -> None:
        self.sent(mid)
        self.s.messages[mid].taken_at = self.s.now

    def apply(self, actions: Sequence[Action]) -> None:
        s = self.s
        for x in actions:
            a = s.agents.get(getattr(x, "agent", "") or getattr(getattr(x, "switch", None), "agent", ""))
            if isinstance(x, Send):
                if x.message.id in s.messages:
                    s.messages[x.message.id].bypass = list(x.bypass)
                    continue
                m = replace(x.message, created=s.now, seq=len(s.messages) + 5000, bypass=list(x.bypass))
                if isinstance(x, ToUser):
                    m.status = MessageStatus.DELIVERED
                s.messages[m.id] = m
            elif isinstance(x, Drop):
                s.messages[x.message_id].drop, s.messages[x.message_id].status = x.reason, MessageStatus.FAILED
            elif isinstance(x, HoldAgent) and x.reason not in a.holds:
                a.holds.append(x.reason)
            elif isinstance(x, ReleaseAgent) and x.reason in a.holds:
                a.holds.remove(x.reason)
            elif isinstance(x, Retry):
                a.retry = copy.deepcopy(x.state)
            elif isinstance(x, (StartSwitch, AdvanceSwitch)):
                sw = copy.deepcopy(x.switch)
                a = s.agents[sw.agent]
                if isinstance(x, StartSwitch) and x.cancel:
                    a.switch = None
                elif sw.step == SwitchStep.DONE:
                    a.choice, a.session_key, a.switch = sw.target, sw.target.session_key, None
                elif sw.step == SwitchStep.FAILED:
                    a.switch = None
                else:
                    a.switch = sw
            elif isinstance(x, MarkFailed):
                a.failed_why = x.why
            elif isinstance(x, ClearFailed):
                a.failed_why = ""
            elif isinstance(x, OpenGate):
                s.gates[x.gate.id] = replace(x.gate, closed=0.0)
            elif isinstance(x, CloseGate):
                s.gates[x.gate_id].closed, s.gates[x.gate_id].withdrawn = s.now, x.withdrawn
            elif isinstance(x, SmokeTest):
                a.last_smoke = s.now

    def to(self, recipient: str = W) -> List[Message]:
        """What reached the recipient or waits for it, in order."""
        return sorted((m for m in self.s.messages.values() if m.recipient == recipient and m.drop is None),
                      key=lambda m: m.seq)


def world(*records: Any, choices: Sequence[Choice] = (CLAUDE, CODEX), workers: int = 2, **kw: Any) -> World:
    s = snapshot(*records, workers=workers, **kw)
    for a in s.agents.values():
        a.choices = list(choices)
    return World(s)


def smoke(w: World, ok: bool = True, choice: Optional[Choice] = None, **kw: Any) -> List[Action]:
    return w.ev(SmokeResult, choice=choice or w.a().switch.target, ok=ok, **kw)


def fail_five_times(test: Any, w: World) -> None:
    """REC-1: the first turn and four tries end with an API error."""
    w.message("m1", body="Train the model.")
    w.taken("m1")
    w.end(error="transient", started_by=["m1"])
    for attempt in range(2, 6):
        test.assertEqual(w.a().retry.attempt, attempt - 1)
        acts = w.later(w.a().retry.until - w.s.now)
        go = assert_has(test, acts, Send, key=TextKey.RETRY_CONTINUE)
        w.taken(go.message.id)
        w.end(error="transient", started_by=[go.message.id])


# ------------------------------------------------------------------------------------------------ retries, backups


class TestRetry(unittest.TestCase):
    def test_running_turn_clears_consumed_no_answer_retry_without_interrupting_it(self):
        for who in (W, "critic", "manager"):
            snap = snapshot(agent(who, status="writing", retry=RetryState(
                attempt=1, until=T0 - 1, why="no_answer", awaiting_reply=True)),
                turn(who, id="running-reply", status="running"))
            acts = decide(module(), snap, tick(snap))
            cleared = assert_has(self, acts, Retry, agent=who)
            self.assertIsNone(cleared.state)
            assert_none(self, acts, RestartSession)
            assert_none(self, acts, StartSwitch)

    def test_running_turn_does_not_clear_unrelated_or_held_recovery(self):
        for changes in ({"turn": "previous-turn"}, {"cli_resume": True}, {"why": "network failure"}):
            r = RetryState(attempt=1, until=T0 - 1, why="no_answer", awaiting_reply=True)
            snap = snapshot(agent(W, status="writing", retry=replace(r, **changes)),
                            turn(W, id="running-reply", status="running"))
            assert_none(self, decide(module(), snap, tick(snap)), Retry)
        snap.agents[W].retry = r
        snap.agents[W].holds = [HoldReason.TERMINAL]
        assert_none(self, decide(module(), snap, tick(snap)), Retry)

    def test_failed_turn_followed_by_cli_exit_keeps_retry_budget(self):
        w = world()
        w.a().caps = replace(w.a().caps, reconnects=True)
        w.s.settings.retries = 3
        w.message("task")
        w.taken("task")
        w.end(error="transient", started_by=["task"])
        w.a().proc = None
        w.ev(ProcessExited, exit_code=1)
        retry = w.a().retry
        self.assertEqual(retry.attempt, 1)
        self.assertGreater(retry.until, w.s.now)
        assert_none(self, w.later(1), Send)
        acts = w.later(retry.until - w.s.now)
        go = assert_has(self, acts, Send, key=TextKey.RETRY_CONTINUE)
        w.taken(go.message.id)
        assert_has(self, w.end(error="transient", started_by=[go.message.id]), StartSwitch)

    def test_dead_cli_reopen_is_bounded_and_honors_terminal_ownership(self):
        w = world()
        a = w.a()
        a.proc = None
        a.caps = replace(a.caps, reconnects=True)
        w.s.settings.retries = 1
        a.holds.append(HoldReason.TERMINAL)
        w.ev(ProcessExited, exit_code=134)
        self.assertTrue(a.retry.cli_resume)
        assert_none(self, w.later(1), RestartSession)
        a.holds.remove(HoldReason.TERMINAL)
        assert_has(self, w.later(1), RestartSession)
        self.assertEqual(a.retry.attempt, 1)
        acts = w.ev(ProcessExited, exit_code=134)
        assert_has(self, acts, StartSwitch)
        assert_none(self, acts, RestartSession)

    def test_route_repair_ignores_stale_probes_and_falls_back_on_the_failed_stage(self):
        for probe_ok in (False, True):
            with self.subTest(probe_ok=probe_ok):
                w = world()
                w.message("task")
                w.taken("task")
                w.end(error="transient", started_by=["task"])
                probe = assert_has(self, w.do(RetryAgent(W, w.s.now, "fix", repaired=True)), SmokeTest)
                def result(key, ok):
                    return w.do(SmokeResult(W, w.s.now, choice=CLAUDE, ok=ok, repair_id=key,
                                            why="" if ok else "offline", error=None if ok else ErrorClass.TRANSIENT))
                self.assertEqual(result("old", True), [])
                self.assertEqual(result("", True), [])
                acts = result(probe.repair_id, probe_ok)
                if probe_ok:
                    self.assertEqual(w.a().retry.repair_stage, "verified")
                    acts = w.later(1)
                    assert_has(self, acts, RestartSession)
                    mid = assert_has(self, acts, Send, key=TextKey.RETRY_CONTINUE).message.id
                    assert_none(self, w.later(1), Send)
                    w.taken(mid)
                    acts = w.end(error="transient", detail="timeout", started_by=[mid])
                else:
                    assert_none(self, acts, RestartSession)
                    assert_none(self, acts, Send)
                switch = assert_has(self, acts, StartSwitch).switch
                self.assertEqual(switch.target, CODEX)
                self.assertEqual(switch.error, "Saved session failed: timeout" if probe_ok else "Connection test failed: offline")

    def test_replaced_switch_ignores_previous_probe_for_the_same_model(self):
        w = world()
        sw = Switch(W, CODEX, step=SwitchStep.TESTING, created=w.s.now, step_at=w.s.now, command_id="new")
        w.a().switch = sw
        for key in ("", replace(sw, command_id="previous").probe_key):
            self.assertEqual(w.do(SmokeResult(W, w.s.now, choice=CODEX, ok=True, switch_probe=key)), [])

    def test_success_on_current_model_cancels_pending_backup_test(self):
        w = world(choices=[CLAUDE, CODEX])
        w.end(error="billing")
        self.assertEqual(w.a().switch.step, SwitchStep.TESTING)

        acts = w.end()
        assert_has(self, acts, StartSwitch, cancel=True)
        self.assertIsNone(w.a().switch)
        self.assertNotIn(HoldReason.SWITCH, w.a().holds)
        assert_none(self, smoke(w, ok=False, choice=CODEX), MarkFailed)

    def test_manual_retry_does_not_replay_an_old_turn_after_success(self):
        w = world()
        w.end()
        w.a().failed_why = "late backup timeout"
        w.a().holds.append(HoldReason.SEND_FAILED)
        w.a().retry = RetryState(turn="r001-t00-worker-1")

        acts = w.do(RetryAgent(W, w.s.now, id="recover"))
        assert_has(self, acts, ReleaseAgent, reason=HoldReason.SEND_FAILED)
        assert_none(self, acts, Send)

    def test_expired_manual_retry_without_a_turn_clears_the_failed_state(self):
        w = world()
        w.end()
        w.a().failed_why = "executable not found: claude"
        w.a().holds.append(HoldReason.SEND_FAILED)
        w.a().retry = RetryState(turn="r001-t00-worker-1")
        w.do(RetryAgent(W, w.s.now, id="recover"))
        self.assertTrue(w.a().retry.awaiting_reply)
        self.assertEqual(w.a().failed_why, "executable not found: claude")
        acts = w.later(w.a().retry.until - w.s.now + 1)
        assert_has(self, acts, ClearFailed, agent=W)
        self.assertIsNone(assert_has(self, acts, Retry, agent=W).state)
        self.assertEqual(w.a().failed_why, "")
        self.assertNotIn(HoldReason.SEND_FAILED, w.a().holds)

    def test_restart_heals_a_failed_agent_left_without_holds_or_retry(self):
        w = world()
        w.a().failed_why = "executable not found: claude"
        acts = w.do(OrchStarted("", w.s.now))
        assert_has(self, acts, ClearFailed, agent=W)
        self.assertEqual(w.a().failed_why, "")
        w.a().failed_why = "executable not found: claude"
        w.a().holds.append(HoldReason.SEND_FAILED)
        assert_none(self, w.do(OrchStarted("", w.s.now)), ClearFailed)

    def test_manual_retry_continues_failed_turn_once_on_current_model(self):
        w = world(choices=[CLAUDE])
        w.message("m1")
        w.taken("m1")
        w.end(error="billing", started_by=["m1"])
        self.assertTrue(public_state(w.s)["agents"][W]["can_retry"])
        acts = w.do(RetryAgent(W, w.s.now, id="click"))
        assert_has(self, acts, ReleaseAgent, reason=HoldReason.SEND_FAILED)
        assert_has(self, acts, Send, key=TextKey.RETRY_CONTINUE, continues=w.s.turns[W].id)
        assert_has(self, acts, CommandReply, ok=True)
        assert_none(self, acts, StartSwitch)
        self.assertFalse(w.s.can_retry(W))
        duplicate = w.do(RetryAgent(W, w.s.now, id="second-click"))
        assert_has(self, duplicate, CommandReply, ok=False)
        assert_none(self, duplicate, Send)

    def test_retry_now_advances_only_the_displayed_backoff(self):
        w = world()
        w.message("m1")
        w.taken("m1")
        w.end(error="transient", started_by=["m1"])
        due = w.a().retry.until
        self.assertGreater(due, w.s.now)
        self.assertTrue(public_state(w.s)["agents"][W]["can_retry_now"])
        click = RetryAgent(W, w.s.now, "retry-now", retry_until=due)
        assert_has(self, w.do(replace(click, retry_until=due - 1)), CommandReply, ok=False)
        w.a().holds.append(HoldReason.TERMINAL)
        assert_has(self, w.do(click), CommandReply, ok=False)
        w.a().holds.remove(HoldReason.TERMINAL)
        acts = w.do(click)
        assert_has(self, acts, CommandReply, ok=True)
        assert_has(self, acts, Send, key=TextKey.RETRY_CONTINUE, continues=w.s.turns[W].id)
        assert_none(self, acts, StartSwitch)
        self.assertFalse(w.s.can_retry_now(W))
        duplicate = w.do(replace(click, id="second-click"))
        assert_has(self, duplicate, CommandReply, ok=False)
        assert_none(self, duplicate, Send)

    def test_REC_1_five_tries_with_the_waits_then_the_backup(self):
        w = world()
        w.message("m1")
        w.taken("m1")
        acts = w.end(error="transient", started_by=["m1"])
        self.assertEqual(assert_has(self, acts, Retry).state.until, w.s.now + 60)
        assert_none(self, acts, HoldAgent)  # nothing is held after a failed turn
        fail_five_times(self, world())
        w = world()
        fail_five_times(self, w)
        sw = w.a().switch
        self.assertEqual((sw.target.name, sw.reason, sw.step), ("codex backup", SwitchReason.BACKUP, SwitchStep.TESTING))
        self.assertIn(HoldReason.SWITCH, w.a().holds)

    def test_REC_1_a_send_failure_holds_the_agent_until_the_try(self):
        w = world()
        w.message("m1")
        acts = w.ev(SendFailed, message_id="m1", error="transient")
        assert_has(self, acts, HoldAgent, reason=HoldReason.SEND_FAILED)
        acts = w.later(61)
        assert_has(self, acts, ReleaseAgent, reason=HoldReason.SEND_FAILED)
        assert_none(self, acts, Send)  # the message itself goes again

    def test_REC_1_a_cli_retry_limit_goes_straight_to_the_backup(self):
        w = world()
        acts = w.end(error="transient", detail="exceeded retry limit, last status: 429 Too Many Requests")
        assert_none(self, acts, Retry, state__until=w.s.now + 60)
        self.assertEqual(assert_has(self, acts, StartSwitch).switch.target.name, "codex backup")

    def test_REC_1_a_cli_retry_limit_without_a_backup_still_waits(self):
        w = world(choices=[CLAUDE])
        acts = w.end(error="transient", detail="exceeded retry limit, last status: 429 Too Many Requests")
        self.assertEqual(assert_has(self, acts, Retry).state.until, w.s.now + 60)
        assert_none(self, acts, StartSwitch)

    def test_REC_2_billing_goes_straight_to_a_backup_that_avoids_it(self):
        w = world(choices=[CLAUDE, SONNET, CODEX])
        acts = w.end(error="billing")
        assert_none(self, acts, Retry, state__until=w.s.now + 60)
        # BUG-065: local-router choices (no provider) are separate relays, so sonnet is tried too; a paid
        # account's choices (a provider set) still collapse into one, see test below.
        self.assertEqual(assert_has(self, acts, StartSwitch, switch__reason=SwitchReason.BACKUP).switch.target.name,
                         "sonnet")

    def test_REC_2_billing_skips_the_rest_of_one_paid_account(self):
        cch = Choice(backend="codex", model="gpt", model_id="gpt-cch", provider="cch", endpoint="https://x/v1")
        cch2 = Choice(backend="codex", model="gpt-5", model_id="gpt5-cch", provider="cch", endpoint="https://x/v1")
        other = Choice(backend="codex", model="m", model_id="m-cch2", provider="cch", endpoint="https://y/v1")
        w = world(choices=[cch, cch2, other])
        w.a().choice = cch
        acts = w.end(error="billing")
        self.assertEqual(assert_has(self, acts, StartSwitch, switch__reason=SwitchReason.BACKUP).switch.target.model_id,
                         "m-cch2")  # the second account, not the failed one's twin

    def test_REC_2_missing_cli_skips_the_same_backend(self):
        w = world(choices=[CLAUDE, SONNET])
        acts = w.end(error="missing_cli")
        assert_has(self, acts, OpenGate, gate__id=f"op-{GateCause.MISSING_CLI}-{W}")
        assert_none(self, acts, StartSwitch)

    def test_REC_2_REC_3_scenario_11_billing_stops_one_worker_only(self):
        w = world(choices=[CLAUDE])
        w.message("m1")
        w.taken("m1")
        acts = w.end(error="billing", started_by=["m1"])
        assert_has(self, acts, MarkFailed, agent=W)
        assert_has(self, acts, OpenGate, gate__id=f"op-{GateCause.BILLING}-{W}")
        told = assert_has(self, acts, Send, recipient="manager", key=TextKey.WORKER_FAILED)
        self.assertTrue(told.message.needs_answer)
        assert_has(self, acts, ToUser, key=TextKey.NOTE_AGENT_FAILED)
        self.assertFalse([x for x in acts if getattr(x, "agent", "") == "worker-2"])
        self.assertEqual(w.later(5), [])  # the others go on; nothing more for it
        acts = w.later(1800)  # REC-6: tested again every 30 minutes
        assert_has(self, acts, SmokeTest, agent=W)
        acts = smoke(w, choice=CLAUDE)
        assert_has(self, acts, ReleaseAgent, reason=HoldReason.SEND_FAILED)
        assert_has(self, acts, CloseGate, withdrawn=True)
        assert_has(self, acts, Send, key=TextKey.RETRY_CONTINUE, continues=w.s.turns[W].id)

    def test_REC_3_a_failed_critic_gets_a_gate(self):
        w = world(choices=[CLAUDE])
        acts = w.end("critic", error="transient")
        for _ in range(4):
            acts = w.later(w.a("critic").retry.until - w.s.now)
            go = find(acts, Send, key=TextKey.RETRY_CONTINUE)[0]
            w.taken(go.message.id)
            acts = w.end("critic", error="transient", started_by=[go.message.id])
        assert_has(self, acts, OpenGate, gate__id=f"op-{GateCause.AGENT_FAILED}-critic")
        assert_has(self, acts, Send, recipient="manager", key=TextKey.WORKER_FAILED)  # the manager runs the pair

    def test_REC_4_with_a_running_job_it_keeps_trying_in_the_open_program(self):
        w = world(job())
        w.a().retry = RetryState(4, 0.0, turn="")
        acts = w.end(error="transient")
        self.assertEqual(assert_has(self, acts, Retry).state.attempt, 5)
        assert_none(self, acts, StartSwitch)
        w.a().retry = replace(w.a().retry, attempt=4)
        acts = w.end(error="billing")
        self.assertEqual(assert_has(self, acts, StartSwitch).switch.step, SwitchStep.PENDING)  # until the job ends
        w.s.jobs["worker-1/j1"].state = JobState.ENDED
        self.assertEqual(assert_has(self, w.later(1), AdvanceSwitch).switch.step, SwitchStep.TESTING)

    def test_REC_6_all_choices_fail_gate_then_one_works(self):
        """Scenario 11: all choices fail -> gate -> a choice works -> gate closes."""
        w = world()
        fail_five_times(self, w)
        acts = smoke(w, ok=False, error="billing", why="no credit")
        assert_has(self, acts, MarkFailed)
        g = assert_has(self, acts, OpenGate, gate__id=f"op-{GateCause.ALL_FAILED}-{W}").gate
        self.assertEqual(g.words.values["choices"], ["opus", "codex backup"])
        acts = w.do(GateAnswer("", w.s.now, id="g1", gate_id=g.id))
        self.assertEqual(len(find(acts, SmokeTest)), 2)
        acts = smoke(w, choice=CODEX)
        self.assertEqual(assert_has(self, acts, StartSwitch).switch.step, SwitchStep.OPENING)
        w.opened()
        req = assert_has(self, w.log[-3:], Send, recipient="manager", key=TextKey.HANDOVER_REQUEST_CRITIC)
        w.taken(req.message.id)
        w.later(1)
        w.message("i1", body="Go on with step 3.")
        acts = w.later(1)
        assert_has(self, acts, Send, message__id="i1")
        w.taken("i1")
        acts = w.end(started_by=["i1"])
        assert_has(self, acts, CloseGate, gate_id=g.id)
        assert_has(self, acts, ToUser, key=TextKey.NOTE_SWITCHED)
        self.assertNotIn(HoldReason.SEND_FAILED, w.a().holds)

    def test_REC_5_returns_to_the_main_choice_only_when_the_session_goes_on(self):
        w = world(choices=[CLAUDE, SONNET], now=T0 + 20000)
        w.a().choice = SONNET
        acts = w.later(1)
        assert_has(self, acts, SmokeTest, choice=CLAUDE)
        acts = smoke(w, choice=CLAUDE)
        sw = assert_has(self, acts, StartSwitch).switch
        self.assertEqual((sw.reason, sw.step, sw.new_session), (SwitchReason.RETURN, SwitchStep.OPENING, False))
        w.opened("resumed")
        self.assertIsNone(w.a().switch)  # nothing to tell: the same session
        self.assertTrue(w.a().choice.same(CLAUDE))
        w = world(now=T0 + 20000)
        w.a().choice, w.a().session_key = CODEX, CODEX.session_key  # another session: stays
        w.a().sessions[CODEX.session_key] = SessionRef("s-codex", CODEX.session_key, CODEX, confirmed=True)
        self.assertEqual(w.later(1), [])


# ------------------------------------------------------------------------------------------------ switches


class TestSwitch(unittest.TestCase):
    def test_auditor_probe_selects_without_opening_a_persistent_session(self):
        for ok in (True, False):
            a = agent("auditor", sessions={}, session_key="", proc=None)
            a.switch = Switch(a.id, CODEX, step=SwitchStep.TESTING)
            w = World(snapshot(a))
            acts = w.ev(SmokeResult, a.id, choice=CODEX, ok=ok, why="" if ok else "unrecognized_model")
            self.assertIsNone(a.switch)
            self.assertEqual(a.choice, CODEX if ok else CLAUDE)
            self.assertIsNone(a.proc)
            self.assertEqual(a.sessions, {})
            self.assertFalse(any(isinstance(x, AdvanceSwitch) and x.switch.step in
                                 (SwitchStep.OPENING, SwitchStep.CONFIRMING, SwitchStep.HANDOVER) for x in acts))
            self.assertFalse(any(isinstance(x, Send) and x.message.recipient == a.id for x in acts))
            assert_has(self, acts, ToUser, key=TextKey.NOTE_SWITCHED if ok else TextKey.SMOKE_FAILED)

    def user_switch(self, w: World, target: Choice, **kw: Any) -> List[Action]:
        return w.do(event(ChooseModel, w.s, W, backup=target.name, model_id=target.model_id if not target.name else "",
                          id=f"c{w.n}", **kw), models.module({}))

    def test_MOD_6_waits_until_idle_with_no_job(self):
        w = world(job())
        self.user_switch(w, CODEX)
        self.assertEqual(w.a().switch.step, SwitchStep.PENDING)
        self.assertEqual(w.later(5), [])
        del w.s.jobs["worker-1/j1"]  # ended, and its agent knows
        acts = w.later(5)
        self.assertEqual(assert_has(self, acts, AdvanceSwitch).switch.step, SwitchStep.TESTING)

    def test_MOD_6_SES_5_the_old_model_writes_the_handover(self):
        w = world()
        self.user_switch(w, CODEX)
        w.later(1)
        acts = smoke(w)
        ask = assert_has(self, acts, Send, key=TextKey.HANDOVER_WRITE)
        self.assertEqual(ask.bypass, (HoldReason.SWITCH,))
        self.assertEqual(w.a().switch.handover_by, W)
        w.taken(ask.message.id)
        acts = w.end(text="Step 3 is next; tests pass.", started_by=[ask.message.id])
        self.assertEqual(w.a().switch.step, SwitchStep.OPENING)
        acts = w.opened()
        first = assert_has(self, acts, Send, key=TextKey.HANDOVER_INSTRUCTION)
        self.assertEqual(first.message.body, "Step 3 is next; tests pass.")
        w.taken(first.message.id)
        acts = w.end(started_by=[first.message.id])
        self.assertTrue(w.a().choice.same(CODEX))
        assert_has(self, acts, ReleaseAgent, reason=HoldReason.SWITCH)

    def test_MOD_7_a_failed_smoke_test_switches_nothing(self):
        w = world()
        self.user_switch(w, CODEX)
        w.later(1)
        acts = smoke(w, ok=False, why="model not found")
        assert_has(self, acts, ToUser, key=TextKey.SMOKE_FAILED)
        self.assertIsNone(w.a().switch)
        self.assertEqual(w.a().holds, [])

    def test_SES_1_a_backup_with_the_same_session_key_keeps_the_session(self):
        w = world(choices=[CLAUDE, SONNET])
        self.user_switch(w, SONNET)
        w.later(1)
        acts = smoke(w)
        self.assertFalse(w.a().switch.new_session)
        assert_none(self, acts, Send)
        w.opened("resumed")
        self.assertTrue(w.a().choice.same(SONNET))
        self.assertEqual(w.a().session.session_id, f"s-{W}")

    def test_SES_2_SES_3_a_lost_session_gets_one_new_one(self):
        w = world()
        w.end(error="session_lost")
        sw = w.a().switch
        self.assertEqual((sw.reason, sw.step, sw.tried_new), (SwitchReason.SESSION_LOST, SwitchStep.OPENING, True))
        w.opened()
        w.later(1)
        self.assertEqual(w.a().switch.step, SwitchStep.HANDOVER)  # the critic writes it
        acts = w.ev(SessionChanged, change="lost")  # SES-3: it failed again: the choice failed
        sw = w.a().switch
        self.assertEqual((sw.target.name, sw.step), ("codex backup", SwitchStep.TESTING))

    def test_frozen_confirming_backup_keeps_handover_session_for_next_route(self):
        b = Choice("opencode", provider="p", model="b", name="b")
        c = Choice("opencode", provider="q", model="c", name="c")
        w = world(turn(W), choices=(CLAUDE, b, c))
        a = w.a()
        t = w.s.turns[W]
        t.status, t.started = TurnStatus.RUNNING, w.s.now
        ref = SessionRef("handover", b.session_key, b)
        a.switch = Switch(W, b, new=ref, step=SwitchStep.CONFIRMING, step_at=w.s.now)
        a.holds = [HoldReason.SWITCH]
        assert_none(self, w.later(1), AdvanceSwitch)
        w.s.paused = True
        assert_none(self, w.later(w.s.settings.frozen_after), AdvanceSwitch)
        w.s.paused = False
        a.tools = ["read"]
        assert_none(self, w.later(1), AdvanceSwitch)
        a.tools = []
        sw = assert_has(self, w.later(1), AdvanceSwitch).switch
        self.assertEqual((sw.target, sw.new.session_id, sw.turn, sw.forced), (c, "handover", t.id, True))

    def test_only_the_matching_switch_thread_and_input_can_confirm_a_stall(self):
        w = world()
        a = w.a()
        ref = SessionRef("saved", CODEX.session_key, CODEX)
        a.switch = Switch(W, CODEX, step=SwitchStep.CONFIRMING, new=ref, first_message="confirm", created=w.s.now)
        ev = SwitchSessionChecked(W, w.s.now, session_id="saved", model=CODEX.model, answered=True,
                                  switch_created=w.s.now, first_message="confirm")
        for other in [replace(ev, switch_created=1), replace(ev, first_message="foreign"),
                      replace(ev, session_id="other"), replace(ev, model="wrong"), replace(ev, answered=False)]:
            assert_none(self, w.do(other), AdvanceSwitch)
        w.message("unrelated")
        assert_none(self, w.end(started_by=["unrelated"]), AdvanceSwitch)
        self.assertEqual(assert_has(self, w.do(ev), AdvanceSwitch).switch.step, SwitchStep.DONE)

    def test_opencode_confirms_only_a_successful_turn_on_target(self):
        target = Choice(backend="opencode", provider="p", model="gemini")
        for reported, error, passed in [("p/gemini", None, True), ("old/gemini", None, False),
                                        ("", None, False), ("p/gemini", "session_lost", False)]:
            with self.subTest(reported=reported, error=error):
                w = world()
                w.a().actual_model = "p/gemini"  # a previous turn cannot prove this one
                w.a().switch = Switch(W, target, step=SwitchStep.CONFIRMING)
                acts = w.end(reported_model=reported, error=error)
                self.assertEqual(any(isinstance(x, ToUser) and x.message.key == TextKey.NOTE_SWITCHED
                                     for x in acts), passed)
                if error:
                    self.assertTrue(w.a().switch.tried_new)

    def test_older_signature_retry_waits_until_user_terminal_closes(self):
        w = world()
        w.a().choice = Choice(backend="opencode", provider="p", model="gemini")
        w.a().retry = RetryState(attempt=1, until=w.s.now, error=ErrorClass.TRANSIENT,
                                 why="provider.internal: Error: Missing Gemini tool thought signature history",
                                 turn="interrupted")
        w.a().holds.append(HoldReason.TERMINAL)
        assert_none(self, w.later(1), StartSwitch)
        w.a().holds.remove(HoldReason.TERMINAL)
        sw = assert_has(self, w.later(1), StartSwitch).switch
        self.assertEqual(sw.target, w.a().choice)
        self.assertTrue(sw.tried_new)
        self.assertEqual(sw.turn, "interrupted")

    def test_SES_2_a_different_session_id_is_a_rejection(self):
        w = world()
        acts = w.ev(SessionChanged, session_id="other", change="different")
        self.assertEqual(assert_has(self, acts, StartSwitch).switch.reason, SwitchReason.SESSION_LOST)

    def test_SES_5_upper_level_silent_then_a_gate_and_the_users_text(self):
        w = world()
        fail_five_times(self, w)
        smoke(w)
        w.opened()
        req = [m for m in w.to("manager") if m.key == TextKey.HANDOVER_REQUEST_CRITIC][0]
        self.assertEqual(req.text.values["agent"], W)
        acts = w.later(w.s.settings.handover_wait)
        g = assert_has(self, acts, OpenGate, gate__cause=GateCause.HANDOVER).gate
        w.s.gates[g.id].closed = w.s.now
        w.s.gates[g.id].answer = Answer(text="Go on with the tests.")
        acts = w.later(1)
        first = assert_has(self, acts, Send, key=TextKey.HANDOVER_INSTRUCTION)
        self.assertEqual(first.message.body, "Go on with the tests.")

    def test_SES_5_a_new_manager_reads_its_saved_turns(self):
        w = world()
        w.message("m1", "manager", "user")
        w.taken("m1")
        w.end("manager", error="transient", started_by=["m1"])
        for _ in range(4):
            acts = w.later(w.a("manager").retry.until - w.s.now)
            go = find(acts, Send, key=TextKey.RETRY_CONTINUE)[0]
            w.taken(go.message.id)
            w.end("manager", error="transient", started_by=[go.message.id])
        w.ev(SmokeResult, "manager", choice=CODEX, ok=True)
        acts = w.opened(agent_id="manager")
        first = assert_has(self, acts, Send, key=TextKey.MANAGER_TAKEOVER)
        self.assertTrue(first.message.text.values["turns_dir"].endswith("/rounds"))

    def test_SES_4_SES_6_scenario_10_retries_backup_critic_handover_and_return(self):
        """Scenario 10: transient errors -> retries -> backup with a new session -> handover by the critic -> return
        to the main session (SES-4)."""
        w = world()
        w.message("old", body="Earlier note.")  # the critic's own unanswered message: replaced
        w.message("u1", sender=USER, body="Also log the loss.", trigger="user_chat")
        w.taken("u1")
        fail_five_times(self, w)
        w.s.turns[W].started_by.append("u1")
        w.s.messages["u1"].status = MessageStatus.ANSWERED
        smoke(w)
        acts = w.opened()
        req = assert_has(self, acts, Send, recipient="manager", key=TextKey.HANDOVER_REQUEST_CRITIC)
        w.taken(req.message.id)
        w.message("i1", body="Continue at step 3.")
        acts = w.later(1)
        assert_has(self, acts, Send, message__id="i1", bypass=(HoldReason.SWITCH,))
        w.taken("i1")
        acts = w.end(started_by=["i1"])
        assert_has(self, acts, Drop, message_id="old", reason=DropReason.REPLACED)
        again = assert_has(self, acts, Send, key=TextKey.MESSAGE_AGAIN)
        self.assertIn("Also log the loss.", again.message.body)
        self.assertNotIn("Train the model.", again.message.body)  # the manager's: the instruction replaces it
        self.assertIn(HoldReason.SWITCH, w.a().holds)  # until MESSAGE_AGAIN is out
        w.sent(again.message.id)
        assert_has(self, w.later(1), ReleaseAgent, reason=HoldReason.SWITCH)
        # back to the main choice: its saved session is reopened and told what happened since (SES-4)
        w.taken(again.message.id)
        w.end(started_by=[again.message.id])
        w.do(event(ChooseModel, w.s, W, id="back"), models.module({}))
        self.assertFalse(w.a().switch.new_session)
        w.later(1)
        smoke(w)
        self.assertEqual(w.a().switch.step, SwitchStep.OPENING)
        acts = w.opened("resumed")
        ret = assert_has(self, acts, Send, key=TextKey.SESSION_RETURN)
        w.taken(ret.message.id)
        w.end(started_by=[ret.message.id])
        self.assertTrue(w.a().choice.same(CLAUDE))
        self.assertEqual(w.a().session.session_id, f"s-{W}")

    def test_REC_8_a_failed_switch_keeps_the_old_session(self):
        w = world()
        self.user_switch(w, CODEX, force=True, confirmed=True)
        w.later(1)
        smoke(w)
        w.opened()
        req = [m for m in w.to("manager") if m.key == TextKey.HANDOVER_REQUEST_CRITIC][0]
        w.taken(req.id)
        w.message("i1", body="Go on.")
        w.later(1)
        self.assertEqual(w.a().switch.step, SwitchStep.CONFIRMING)
        w.taken("i1")
        acts = w.end(error="billing", started_by=["i1"])
        assert_has(self, acts, AdvanceSwitch, switch__step=SwitchStep.FAILED)
        assert_has(self, acts, ToUser, key=TextKey.SMOKE_FAILED)
        self.assertTrue(w.a().choice.same(CLAUDE))
        self.assertEqual(w.a().session.session_id, f"s-{W}")

    def test_REC_8_a_backup_on_another_backend_is_reopened_as_it_is(self):
        """Scenario 9: Orch stops while agents work and a worker is on a backup on another backend."""
        w = world()
        w.a().choice = CODEX
        w.a("worker-2").proc = None
        w.s.turns["worker-2"] = turn("worker-2", status="stopped", started_by=["m2"], ended=T0 - 5)
        w.message("m2", "worker-2")
        w.s.messages["m2"].status = MessageStatus.ANSWERED
        acts = w.do(OrchStarted("", w.s.now))
        assert_actions(self, acts, [(RestartSession, {"agent": "worker-2"})])  # worker-1 goes on where it is
        acts = w.opened("resumed", "worker-2")
        assert_has(self, acts, Send, key=TextKey.RESTART_CONTINUE, continues=w.s.turns["worker-2"].id)
        stored = from_dict(Choice, to_dict(CODEX))
        self.assertEqual(models.resolve(stored, {}, {"backend": "claude"}).backend, "codex")

    def test_MOD_6_scenario_12_forced_switch_during_a_job(self):
        w = world(job())
        acts = self.user_switch(w, CODEX, force=True)
        self.assertEqual(assert_has(self, acts, CommandReply, ok=False).text.key, TextKey.ASK_FORCE_SWITCH)
        self.user_switch(w, CODEX, force=True, confirmed=True)
        acts = w.later(1)
        assert_has(self, acts, AdvanceSwitch, switch__step=SwitchStep.TESTING)
        acts = smoke(w)
        assert_none(self, acts, Send, key=TextKey.HANDOVER_WRITE)  # forced: the old model writes nothing
        self.assertEqual(w.a().switch.step, SwitchStep.OPENING)

    def test_MOD_6_force_switch_command(self):
        w = world(job())
        self.user_switch(w, CODEX)
        acts = w.do(ForceSwitch(W, w.s.now, id="f1"))
        assert_has(self, acts, CommandReply, ok=False, text__key=TextKey.ASK_FORCE_SWITCH)
        acts = w.do(ForceSwitch(W, w.s.now, id="f2", confirmed=True))
        assert_has(self, acts, CommandReply, ok=True)
        self.assertEqual((w.a().switch.step, w.a().switch.forced), (SwitchStep.TESTING, True))
        acts = w.do(ForceSwitch("worker-2", w.s.now, id="f3"))
        self.assertEqual(assert_has(self, acts, CommandReply).text.values["why"], Refusal.NOT_OPEN)


# ------------------------------------------------------------------------------------------------ restarts


def scenario_12() -> Tuple[World, List[Any]]:
    """A forced switch to the backup during a job, with the critic writing the handover: one step per entry."""
    w = world(job())
    w.message("u1", sender=USER, body="Check the plot.", trigger="user_chat")
    w.sent("u1")
    t = turn(W, status="running", started_by=["u1"])
    w.s.turns[W] = t
    w.a().status = AgentStatus.WRITING

    def choose(w: World) -> None:
        w.do(event(ChooseModel, w.s, W, backup=CODEX.name, force=True, confirmed=True, id="c1"), models.module({}))

    def stopped(w: World) -> None:  # the engine stopped it for the switch
        w.taken("u1")
        w.a().status = AgentStatus.IDLE
        w.end(status="stopped", started_by=["u1"])

    def request_taken(w: World) -> None:
        req = [m for m in w.to("manager") if m.key == TextKey.HANDOVER_REQUEST_CRITIC][0]
        w.taken(req.id)
        w.later(1)

    def written(w: World) -> None:
        if "i1" not in w.s.messages:
            w.message("i1", body="Go on with the plot.")
        w.later(1)

    def answered(w: World) -> None:
        w.taken("i1")
        w.end(started_by=["i1"])

    def again_out(w: World) -> None:
        for m in w.to():
            if m.key == TextKey.MESSAGE_AGAIN:
                w.sent(m.id)
        w.later(1)

    steps = [choose, lambda w: w.later(1), stopped, lambda w: smoke(w), lambda w: w.opened(), request_taken, written,
             answered, again_out]
    return w, steps


class TestRestart(unittest.TestCase):
    def outcome(self, w: World) -> List[Tuple[str, Any, str]]:
        return [(m.recipient, m.key, m.body) for r in (W, "manager") for m in w.to(r)]

    def test_REC_7_scenario_12_a_restart_at_each_step_loses_and_doubles_nothing(self):
        w, steps = scenario_12()
        for step in steps:
            step(w)
        want = self.outcome(w)
        self.assertTrue(w.a().choice.same(CODEX))
        self.assertEqual(w.a().holds, [])
        self.assertIn((W, TextKey.MESSAGE_AGAIN, ""), [(r, k, "") for r, k, _ in want])
        for i in range(1, len(steps)):
            w, steps = scenario_12()
            for step in steps[:i]:
                step(w)
            before = w.a().switch
            acts = w.do(OrchStarted("", w.s.now))
            if before is not None and before.step in (SwitchStep.TESTING, SwitchStep.OPENING):
                assert_has(self, acts, AdvanceSwitch, switch__step=before.step)  # the last step is repeated
            assert_none(self, acts, Send)
            for step in steps[i:]:
                step(w)
            self.assertEqual(self.outcome(w), want, f"restart after step {i}")
            self.assertTrue(w.a().choice.same(CODEX))

    def test_REC_7_the_engine_opening_twice_sends_one_first_message(self):
        w, steps = scenario_12()
        for step in steps[:5]:
            step(w)
        before = self.outcome(w)
        w.ev(SessionChanged, session_id=w.a().switch.new.session_id, change="new")
        self.assertEqual(self.outcome(w), before)


class TestREC6cCooldowns(unittest.TestCase):
    """BUG-065: tried labels were permanent, and one 402 hid every other local-router choice forever."""

    ZENMUX = Choice(backend="claude", model="flash", model_id="flash-zenmux")
    ARK = Choice(backend="claude", model="flash-ark", model_id="flash-ark")

    def test_billing_does_not_skip_the_other_local_router_choices(self):
        w = world(choices=[self.ZENMUX, self.ARK])
        w.a().choice = self.ZENMUX
        acts = w.end(error="billing")
        sw = assert_has(self, acts, StartSwitch, switch__reason=SwitchReason.BACKUP).switch
        self.assertTrue(sw.target.same(self.ARK))
        assert_none(self, acts, MarkFailed)

    def test_a_choice_returns_after_its_cooldown(self):
        w = world(choices=[self.ZENMUX, self.ARK])
        w.a().choice = self.ZENMUX
        w.a().retry = RetryState(1, 0.0, ErrorClass.BILLING, "402", "", [self.ARK.label], [w.s.now - 3600])
        acts = w.end(error="billing")
        sw = assert_has(self, acts, StartSwitch, switch__reason=SwitchReason.BACKUP).switch
        self.assertTrue(sw.target.same(self.ARK))  # its 30-minute cooldown has passed: offered again

    def test_a_choice_within_its_cooldown_stays_out_and_the_failed_agent_keeps_its_next_probe(self):
        w = world(choices=[self.ZENMUX, self.ARK])
        w.a().choice = self.ZENMUX
        w.a().retry = RetryState(1, 0.0, ErrorClass.BILLING, "402", "", [self.ARK.label], [w.s.now - 60])
        acts = w.end(error="billing")
        assert_has(self, acts, MarkFailed)
        r = w.a().retry
        self.assertIsNotNone(r)
        self.assertEqual(r.until, w.s.now + 1740)  # the earliest failed choice's remaining cooldown
        self.assertEqual(r.tried, [self.ARK.label, self.ZENMUX.label])
        self.assertEqual(r.tried_at[1], w.s.now)

    def test_a_failed_choice_is_offered_again_when_its_cooldown_passes(self):
        """REC-6 end to end: failed -> probes -> one works -> the agent comes back."""
        w = world(choices=[self.ZENMUX, self.ARK])
        w.a().choice = self.ZENMUX
        w.a().retry = RetryState(1, 0.0, ErrorClass.BILLING, "402", "", [self.ARK.label], [w.s.now - 60])
        w.end(error="billing")
        acts = w.later(1800)
        self.assertEqual(len(find(acts, SmokeTest, agent=W)), 2)  # REC-6 still probes a failed agent's choices
        acts = smoke(w, ok=False, choice=self.ARK, error="billing", why="still no credit")
        at = w.a().retry.tried_at[w.a().retry.tried.index(self.ARK.label)]
        self.assertEqual(at, w.s.now)  # the failed probe restarts the cooldown
        acts = smoke(w, ok=True, choice=self.ARK)
        sw = assert_has(self, acts, StartSwitch, switch__reason=SwitchReason.BACKUP).switch
        self.assertTrue(sw.target.same(self.ARK))


if __name__ == "__main__":
    unittest.main()
