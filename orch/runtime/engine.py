"""Run the runtime's event loop and perform the store's durable intents."""
from __future__ import annotations

import gzip
import hashlib
import inspect
import json
import logging
import math
import re
import os
import shutil
import threading
import time
import uuid
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import replace
from importlib import import_module
from pathlib import Path
from queue import Empty, SimpleQueue
from tempfile import NamedTemporaryFile, TemporaryDirectory
from typing import Any, Callable, Dict, Iterable, Optional, Sequence, Union

import yaml

from ..config import ConfigError
from . import contracts as C, discussion, mirror, model_picker, skills, summarizer
from . import remote_jobs
from . import recovery, routing, golden, labels, milestones, models, reminders, texts
from .adapters.base import (AdapterError, ProcessNotRunning, SteerRejected,
                            apply_permission_mode_options, normalize_permission_mode)
from .adapters.agy import AgyAdapter
from .adapters.claude import surviving_shell_jobs
from .adapters.codex import CodexAdapter, codex_env
from .adapters.opencode import OpenCodeAdapter
from .mcp_server import McpCallContext, OrchMcpHost, live_endpoint_path, validate_tool_call, write_live_endpoint
from .store import Store, StoreError, append_reply, command_reply_path, read_reply

LOG = logging.getLogger(__name__)


class Engine:
    CLI_STREAM_KEEP_S = 86400  # a CLI's output is compressed once it is this old and its CLI is gone

    def __init__(self, run_dir, clock: C.Clock, adapters: Dict[str, Callable[[], C.Adapter]],
                 settings: Dict[str, Any], modules: Optional[Iterable[C.Module]] = None, *,
                 mcp_host_factory=None, flash=None):
        self.run_dir, self.clock = Path(run_dir), clock
        self.factories, self.settings = adapters, settings
        self._host_factory, self._host = mcp_host_factory, None
        self._injected_flash, self._flash = flash, None
        self._ack_pool = None
        self._flash_results = SimpleQueue()
        self._summarized_jobs: set[str] = set()
        self._naming_sig: Any = None
        self._idle_compactions = {}
        self._refresh_mcp = set()
        self._live_seq = {}
        self._tool_started = {}
        self._mgr_turn_tools: Dict[str, Tuple[int, int, bool]] = {}
        self._turn_emitted_text: set[tuple[str, str]] = set()
        self._input_generation = 0
        self.strict = settings.get("strict_actions", modules is not None)
        if modules is None:
            modules = [import_module(f".{name}", __package__).module(settings) if name in ("models", "workers")
                       else import_module(f".{name}", __package__).module() for name in C.MODULE_ORDER]
        by_name = {m.name: m for m in modules}
        self.modules = [by_name[name] for name in C.MODULE_ORDER if name in by_name]
        self.store: Store
        self.adapters: Dict[str, C.Adapter] = {}
        self._lock = threading.RLock()
        self._commands: SimpleQueue = SimpleQueue()
        self._board_guard = threading.Lock()
        self._board_active = False
        self._receipt_results: SimpleQueue = SimpleQueue()
        self._receipt_inflight = {}
        self._receipt_pool: Optional[ThreadPoolExecutor] = None
        self._smoked: SimpleQueue = SimpleQueue()
        self._audited: SimpleQueue = SimpleQueue()  # (record) from the audit thread
        self._audit_stop = threading.Event()
        self._audit_rounds: Optional[int] = None  # snap.rounds when the last audit started
        self._side_engines = {}
        self._live: Dict[str, Any] = {}  # open live/<agent>.jsonl, one handle per agent
        self._sweep_stop = threading.Event()
        self._audit_final = False  # the last audit started while the run was finished
        self._smoke_stop = threading.Event()
        self._smokes = set()
        self._pending_sends = {}
        self._attempted = set()
        self._awaiting_turn = set()
        self._last_jobs = {}
        self._closing_workers = set()
        self._interrupted_closed_turns = set()
        self._opening = set()
        self._status_markdown = None
        self._starting = True
        self._closed = True
        self._stop_requested = False
        self.update_requested = False  # UpdateOrch: the CLI takes in the new code and restarts; agents carry on
        self._last_auto_update_check = 0.0
        self._last_tick = clock.now()
        self.tick_s = settings.get("tick_s", 5)
        self.jobs_check_s = settings.get("jobs_check_s", 60)

    def start(self, snap_or_none: Optional[C.Snapshot], goal: str = "", *, side_role: Optional[C.Role] = None) -> None:
        """`goal`: the monitor's goal from its config. A saved run that began with no goal takes it now, as long as
        the manager has not planned anything yet."""
        with self._lock:
            if not self._closed:
                raise RuntimeError("the engine is already open")
            options = dict(parse=labels.parse, read_checklist=milestones.read_checklist, read_board=golden.read_board)
            self.store = (Store(self.run_dir, self.clock, **options) if snap_or_none is None else
                          Store.create(self.run_dir, self.clock, snap_or_none, **options))
            saved = self.store.snapshot()
            if saved.file_backed:
                self._flash_results = SimpleQueue()
                self._summarized_jobs.clear()
                self._naming_sig = self._current_naming_sig()
                self._flash = self._injected_flash or summarizer.FlashSummarizerService(settings=self.settings)
                self._ack_pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="orch-ack")
                self._idle_compactions.clear()
                self._refresh_mcp.clear()
                self._live_seq.clear()
                self._tool_started.clear()
                self._mgr_turn_tools.clear()
                # A crash can lose an in-flight classification. Recover by forwarding.
                for m in saved.messages.values():
                    if m.classify_until and m.sendable:
                        self.store.resolve_ack(m.id, False)
            if saved.run.side_chat:
                if side_role is not None and saved.run.side_role != side_role:
                    self.store.configure(run=replace(saved.run, side_role=side_role))
            elif snap_or_none is None and goal.strip() and not saved.run.goal.strip() and not saved.milestones:
                self.store.configure(run=replace(saved.run, goal=goal.strip()))
            self._starting, self._closed, self._stop_requested = True, False, False
            self._receipt_results = SimpleQueue()
            self._receipt_inflight.clear()
            self._smoked = SimpleQueue()
            self._smoke_stop = threading.Event()
            self._smokes.clear()
            self._awaiting_turn.clear()
            self._pending_sends.clear()
            self._attempted.clear()
            self._last_jobs.clear()
            self._last_tick = self.clock.now()
            try:
                self._recover()
            except BaseException:
                self.close()
                raise
            self._sync_team_status()
            self._fill_catalog()
            if not saved.run.side_chat:
                self._sweep_stop = threading.Event()
                threading.Thread(target=self._sweep_cli_streams, name="cli-sweep", daemon=True).start()
            if snap_or_none is None and not saved.run.side_chat:
                for a in saved.agents.values():
                    if (self.run_dir / "side-chats" / a.id / "state.json").is_file():
                        try:
                            side = self._open_side_chat(a)
                            if side.store.snapshot().agents[a.id].stopped_by_user or not a.is_open:
                                self._end_side_chat(a.id)
                        except (OSError, StoreError, RuntimeError, ValueError, KeyError) as exc:
                            LOG.warning("Could not reopen side chat for %s: %s", a.id, type(exc).__name__)

    def _fill_catalog(self) -> None:
        """MOD-1, 2: the models of the settings for the page now; their effort levels as each CLI lists them come later,
        from a background thread (a CLI may take seconds to answer, or not answer)."""
        if not (self.settings or {}).get("models"):
            return
        self.store.configure(catalog=models.catalog(self.settings, {}))
        backends = sorted({str(e.get("backend") or "") for e in (self.settings.get("models") or {}).values()
                           if isinstance(e, dict)} & set(self.factories))
        if not backends or self.settings.get("list_models", True) is False:
            return

        def listing() -> None:
            listed: Dict[str, Any] = {}
            for b in backends:
                try:
                    listed[b] = list(self.factories[b]().catalog())
                except Exception as exc:  # a CLI that cannot list: its models keep the settings' effort
                    LOG.info("could not list the models of %s: %s", b, exc)
            try:
                if not self._closed:
                    self.store.configure(catalog=models.catalog(self.settings, listed))
            except Exception as exc:
                LOG.info("could not save the model list: %s", exc)
        threading.Thread(target=listing, name="orch-models", daemon=True).start()

    def _recover(self) -> None:
        # Attach first so replayed process operations can act on the saved CLI. Replay its output after pending facts.
        attached, failures = {}, {}
        for agent in self.store.snapshot().agents.values():
            if agent.proc:
                try:
                    choice = self._proc_choice(agent)
                    adapter = self._make_adapter(agent.id, choice)
                    prompt = texts.system_prompt(self.store.snapshot(), agent.id, choice.backend)
                    if isinstance(adapter, CodexAdapter):
                        turn = self.store.snapshot().turns.get(agent.id)
                        boundary = agent.proc.read_pos.partition("/")[0]
                        key = f"{agent.id}/{agent.proc.stream}/turn:{boundary}"
                        replay_boundary = bool(boundary and turn and turn.status == C.TurnStatus.RUNNING
                                               and self.store.handled(key + ":start")
                                               and not self.store.handled(key + ":end"))
                        session = agent.switch.new if agent.switch and choice.same(agent.switch.target) else agent.session
                        adapter.spec = self._spec(agent.id, choice, session, self.run_dir)
                        connected = adapter.reconnect(agent.proc, replay_boundary=replay_boundary)
                    elif isinstance(adapter, AgyAdapter):
                        connected = adapter.reconnect(agent.proc, system_prompt=prompt)
                        turn = self.store.snapshot().turns.get(agent.id)
                        adapter.turn_open = bool(turn and turn.status == C.TurnStatus.RUNNING)
                        adapter.turn_token = turn.cli_turn_id if (turn and turn.status == C.TurnStatus.RUNNING) else ""
                    else:
                        connected = adapter.reconnect(agent.proc)
                    if connected:
                        self.store.set_agent(agent.id, caps=adapter.caps)
                        # Eagerly start the new OrchMcpHost and publish live {url, token} to
                        # `<run_dir>/cli/<agent>/mcp-live.json` so surviving CLI stdio proxies
                        # seamlessly reconnect mid-turn without `Connection refused`.
                        if (self.store.state.snap.file_backed and agent.role in
                                (C.Role.MANAGER, C.Role.WORKER, C.Role.CRITIC, C.Role.FIXER, C.Role.ADVISOR)):
                            try:
                                self._publish_live_mcp(agent, agent.session)
                            except Exception as exc:
                                LOG.warning("Could not publish live MCP endpoint for %s: %s", agent.id, exc)
                            self._refresh_mcp.add(agent.id)
                    attached[agent.id] = (adapter, agent.proc, connected)
                    self.store.system_prompts[agent.id] = prompt
                except Exception as exc:
                    failures[agent.id] = (agent.proc, exc)
        if self.store.pending is not None:
            self._event(self.store.pending)
        self._perform(self.store.unfinished(), replay=True)
        started = C.OrchStarted(at=self._last_tick)
        while self.store.handled(started.key):
            started = replace(started, uid=C.new_id("engine", started))
        self._reconcile_lifecycle()
        for name, (adapter, proc, connected) in attached.items():
            agent = self.store.snapshot().agents[name]
            if self.adapters.get(name) is not adapter or agent.proc is None or agent.proc.stream != proc.stream:
                continue
            if adapter.caps.queues_next_turn:
                # Recover a completed pipe write before missed anonymous turn starts
                # are replayed. Otherwise the reply would have no associated input.
                self._check_doubt(name, adapter, replaced=False)
            self._drain(name, adapter, catching_up=True)
            current = self.store.snapshot().agents[name].proc
            if connected and current and current.stream == proc.stream:
                cause = f"{proc.stream}/{started.key}"
                self._event(C.Reconnected(name, self._last_tick, cause))
                self._check_jobs(name, adapter, cause, recover_lost=True)
                self._check_doubt(name, adapter, replaced=False, skip_resends=True)
        for name, (proc, exc) in failures.items():
            if self.store.snapshot().agents[name].proc == proc:
                self._adapter_failed(name, exc, proc.stream)
        for agent in self.store.snapshot().agents.values():
            if agent.proc is None and any(j.agent == agent.id and j.state != C.JobState.ENDED
                                          for j in self.store.snapshot().jobs.values()):
                self._check_jobs(agent.id, None, started.key, recover_lost=True)
        self._event(started)
        self._starting = False
        if self.store.snapshot().run.audit_running:  # an audit cut off by the end of Orch
            self._audit_done(None)
        self._flush_sends()

    def step(self) -> bool:
        with self._lock:
            if self._closed or self._stop_requested:
                return False
            self._attempted.clear()
            if self.store.pending is not None:
                self._event(self.store.pending)
                happened = True
            else:
                happened = False
            unfinished = [i for i in self.store.unfinished()
                          if i.id not in self._smokes and i.id not in self._pending_sends]
            if unfinished:
                self._perform(unfinished, replay=True)
                happened = self._flush_sends() or happened
            happened = self._read_commands() or bool(unfinished) or happened
            if self._stop_requested:
                return True
            while True:
                try:
                    intent, result = self._smoked.get_nowait()
                except Empty:
                    break
                self._event(result)
                self.store.intent_done(intent.id)
                self._smokes.discard(intent.id)
                happened = True
            while True:
                try:
                    record = self._audited.get_nowait()
                except Empty:
                    break
                self._audit_done(record)
                happened = True
            for name, adapter in list(self.adapters.items()):
                if not self._commands.empty():
                    happened = self._read_commands() or happened
                    if self._stop_requested:
                        return True
                if self.adapters.get(name) is adapter:
                    happened = self._drain(name, adapter) or happened
            happened = self._reconcile_lifecycle() or happened
            now = self.clock.now()
            self._expire_compacts(now)
            self._drop_stale_session_messages()
            if self._flash:
                happened = self._drain_flash() or happened
                self._schedule_flash_summaries()
                self._pending_compacts()
            for name in self.store.snapshot().agents:
                if (self.store.snapshot().running_jobs(name)
                        and now - self._last_jobs.get(name, self._last_tick) >= self.jobs_check_s):
                    happened = self._check_jobs(name, self.adapters.get(name), f"periodic/{now}") or happened
            happened = self._check_receipts() or happened
            if now - self._last_tick >= self.tick_s:
                self._last_tick = now
                for agent in self.store.snapshot().agents.values():
                    if agent.retry and agent.is_open and agent.session and not agent.switch and not agent.on_backup:
                        try:
                            self._observe_route(agent, self._resolved_choice(agent.id, agent.choice))
                        except (OSError, ValueError, ConfigError, yaml.YAMLError) as exc:
                            LOG.warning("Could not read route for %s (%s)", agent.id, type(exc).__name__)
                self._event(C.Tick(at=now))
                self._auto_audit()
                self._compact_idle(now)
                happened = True
            happened = self._flush_sends() or happened
            if happened:
                self._sync_team_status()
            return happened

    def run(self, stop_event: threading.Event) -> None:
        with self._board_guard:
            self._board_active = True
        try:
            while not (stop_event.is_set() or self._stop_requested or self._closed):
                if not self.step():
                    stop_event.wait(0.2)
        finally:
            with self._lock, self._board_guard:
                self._board_active = False
                while not self._commands.empty():
                    _, future, _ = self._commands.get_nowait()
                    future.set_exception(RuntimeError("the engine is stopping"))
        if self._stop_requested:
            self.close()

    def close(self) -> None:
        with self._lock:
            if self._closed:
                return
            self._closed = True
            self._smoke_stop.set()
            self._audit_stop.set()
            self._sweep_stop.set()
            for agent in list(self._live):
                self._close_live(agent)
            for side, stop, thread in self._side_engines.values():
                stop.set()
                thread.join()
                side.close()
            self._side_engines.clear()
            if self._host:
                for agent in self.store.state.snap.agents:
                    self._host.revoke_agent(agent)
                self._host.stop()
                self._host = None
            if self._receipt_pool:
                self._receipt_pool.shutdown(wait=False, cancel_futures=True)
                self._receipt_pool = None
            if self._ack_pool:
                self._ack_pool.shutdown(wait=False, cancel_futures=True)
                self._ack_pool = None
            if self._flash and not self._injected_flash:
                self._flash.close()
            self._flash = None
            try:
                for name in list(self.adapters):
                    self._detach(name)
            finally:
                self.store.close()

    def stop_agents(self) -> None:
        self.submit(C.StopAgents(at=self.clock.now(), id=os.urandom(16).hex()))

    def state(self, *, dashboard: bool = False) -> Dict[str, Any]:
        with self._lock:
            out = C.public_state(self.store.snapshot(), dashboard=dashboard)
            if self._flash and hasattr(self._flash, "status"):
                out["naming_model_status"] = self._flash.status()
            return out

    def dashboard_state(self) -> Dict[str, Any]:
        return self.state(dashboard=True)

    def submit_dashboard(self, command: C.UserCommand) -> Dict[str, Any]:
        self._input_generation += 1
        # Queue under a separate guard so the engine can see a click between adapter polls.
        if type(command) in (C.DiscussionStart, C.DiscussionApply, C.DiscussionEnd, C.SetNight, C.Chat, C.GateAnswer):
            with self._board_guard:
                if self._board_active:
                    future = Future()
                    self._commands.put((command, future, True))
                else:
                    future = None
            if future is not None:
                return future.result()
        return self.submit(command)

    def submit(self, command: C.UserCommand) -> Dict[str, Any]:
        self._input_generation += 1
        future: Future = Future()
        with self._lock:
            if self._closed or self._stop_requested:
                raise RuntimeError("the engine is closed")
            self._commands.put((command, future, False))
            self._attempted.clear()
            self._read_commands()
        return future.result()

    def message(self, id: str) -> Optional[C.Message]:
        with self._lock:
            return self.store.message(id)

    def messages(self, before: int = 0, limit: int = 50, q: str = "", agent: str = ""):
        with self._lock:
            return self.store.messages(before, limit, q, agent)

    # Event and command handling

    def _sync_mirror_selection(self):
        if not self._host:
            return
        snap = self.store.state.snap
        enabled = any(g.status == "awaiting_selection" for g in snap.mirror_groups.values())
        if enabled != getattr(self._host, "mirror_selection_enabled", False):
            self._host.mirror_selection_enabled = enabled
            # Some harnesses discover tools only at startup. Refresh at a safe turn boundary.
            if snap.manager and snap.manager.proc and snap.manager.session:
                self._refresh_mcp.add(snap.manager.id)

    def _ensure_mcp_host(self):
        if self._host is None:
            host = (self._host_factory or OrchMcpHost)(self._mcp_call)
            host.start()
            self._host = host
            self._sync_mirror_selection()
        return self._host

    def _publish_live_mcp(self, agent, session=None) -> str:
        host = self._ensure_mcp_host()
        host.revoke_agent(agent.id)
        turn = self.store.snapshot().turns.get(agent.id)
        tid = turn.id if turn and turn.status == C.TurnStatus.RUNNING else ""
        token = host.issue_token(agent.id, agent.role, session.session_id if session else "", turn_id=tid)
        live_path = live_endpoint_path(str(self.run_dir), agent.id)
        if live_path and host.url:
            try:
                write_live_endpoint(live_path, host.url, token)
            except OSError as exc:
                LOG.warning("Could not write live MCP endpoint file %s: %s", live_path, exc)
        return token

    def _connection(self, agent, backend, session):
        token = self._publish_live_mcp(agent, session)
        return self._host.client_config_for(backend, token, str(self.run_dir), agent.id)

    def _mcp_call(self, ctx: McpCallContext, name: str, arguments: dict) -> dict:
        with self._lock:
            snap = self.store.snapshot()
            agent = snap.agents.get(ctx.agent)
            turn = snap.turns.get(ctx.agent)
            if not agent or agent.role != ctx.role or self._closed:
                raise ValueError("Tool unavailable")
            if ctx.turn_id and (not turn or turn.id != ctx.turn_id or turn.status != C.TurnStatus.RUNNING):
                raise ValueError("That turn has finished")
            session = agent.switch.new if agent.switch and agent.switch.new else agent.session
            if ctx.session_id and (not session or session.session_id != ctx.session_id):
                raise ValueError("That session has changed")
            try:
                return self.handle_tool(ctx.agent, name, arguments)
            except ValueError as exc:
                if name != "send_message":
                    raise
                return {"ok": False, "status": "not_sent", "error": str(exc)}

    def handle_tool(self, agent: str, name: str, arguments: Dict[str, Any], call_id: str = "") -> Dict[str, Any]:
        """Called by the authenticated host. Never take identity or role from arguments."""
        self._input_generation += 1
        with self._lock:
            if self._closed or not isinstance(arguments, dict):
                raise ValueError("Cannot handle a tool call")
            snap = self.store.snapshot()
            a = snap.agents.get(agent)
            if not a or not a.is_open or not snap.file_backed:
                raise ValueError("Tool unavailable")
            uid = C.new_id(name, C.EngineEvent(agent, uid=call_id or uuid.uuid4().hex))
            args = dict(arguments)
            if name == "ask":
                if a.role not in (C.Role.MANAGER, C.Role.WORKER, C.Role.CRITIC):
                    raise ValueError("Tool unavailable")
                if set(args) - {"question", "options"}:
                    raise ValueError("Provide question and optional options")
                self.store.ask(agent, args.get("question"), args.get("options"), gate_id=uid)
                return {"ok": True, "status": "queued", "message": "Question saved. End this turn without waiting."}
            if name == "send_message" and a.role in (C.Role.FIXER, C.Role.ADVISOR):
                if set(args) - {"to", "body"}:
                    raise ValueError("Fixer and advisor send_message accepts only to and body")
                raw_to = args.get("to")
                to = "manager" if raw_to is None else raw_to
                msg = routing.dispatch(snap, agent, uid, to, args.get("body"))
                self.store.send_message(msg)
                return {"ok": True, "status": "queued", "message_id": msg.id}
            if a.role != C.Role.MANAGER:
                raise ValueError("Tool unavailable")
            if name == "select_mirror_winner":
                ready = any(g.status == "awaiting_selection" for g in snap.mirror_groups.values())
                args = validate_tool_call(a.role, name, args, mirror_selection_enabled=ready)
                actions = mirror.select(snap, agent, **args)
                self._perform(self.store.act(uid, actions))
                self._sync_mirror_selection()
                self._sync_team_status()
                return {"ok": True, "mirror_id": args["mirror_id"], "winner_id": args["winner"]}
            if name == "send_message":
                to = args.get("to", "")
                block = discussion.dispatch_block(snap, agent, to)
                # Some adapters publish the tool call before we poll TurnStarted.
                if any(m.recipient == agent and m.discussion_chat and m.open and m.sent_at
                       and not m.taken_at for m in snap.messages.values()):
                    block = f"not sent to {to}: discussion turn"
                if block:
                    return {"ok": False, "status": "not_sent", "message": block, "error": block}
                if set(args) - {"to", "body", "skills", "review", "critic_instructions"}:
                    raise ValueError("Use to, body and optional skills, review and critic_instructions")
                msg = routing.dispatch(snap, agent, uid, to, args.get("body"), args.get("skills", ()),
                                       args.get("review", False), args.get("critic_instructions", ""))
                # Answer the oldest outstanding question for this recipient, without exposing gate IDs.
                gate = next((g for g in snap.open_gates() if g.answerer == agent and g.agent == msg.recipient), None)
                target = snap.agents[msg.recipient]
                group = snap.mirror_groups.get(target.mirror_group)
                if gate and (group or not msg.review):
                    msg = self.store.answer_question(gate.id, agent, msg.body, skills=msg.skills)
                elif group and group.status == "armed":
                    for wid in group.worker_ids:
                        routing.checked_skills(snap, snap.agents[wid], msg.skills)
                    self._perform(self.store.act(uid, mirror.dispatch(snap, msg)))
                elif group and (msg.review or group.status != "running"):
                    raise ValueError("Finish the current comparison and select a winner first")
                else:
                    self.store.send_message(msg)
                return {"ok": True, "status": "queued", "message_id": msg.id}
            if name == "upsert_assignment":
                if "id" in args:
                    if "assignment_id" in args:
                        raise ValueError("Supply just one assignment ID")
                    args["assignment_id"] = args.pop("id")
                if set(args) & {"now", "board"}:
                    raise ValueError("Only supply editable assignment fields")
                card = self.store.upsert_assignment(**args)
                return {"ok": True, "assignment_id": card.id, "item": C.to_dict(card)}
            if name == "propose_rubric":
                if not {"assignment_id", "markdown"} <= args.keys() or set(args) - {
                        "assignment_id", "markdown", "reason", "base_version"}:
                    raise ValueError("Provide assignment_id, markdown and optional reason")
                if "base_version" in args:
                    args["base"] = args.pop("base_version")
                v = self.store.propose_rubric(**args)
                return {"ok": True, "rubric_version": v.rubric_version, "diff": C.to_dict(v.diff),
                        "status": "active" if v.approved_by else "pending"}
            raise ValueError("Unknown tool")

    def _after_turn(self, snap, ev, actions):
        turn = snap.turns.get(ev.agent)
        if not turn or not self._flash:
            return
        results, flash = self._flash_results, self._flash
        for action in actions:
            if isinstance(action, C.Send) and action.message.classify_until:
                m = action.message
                def classify(message=m):
                    suppress = False
                    try:
                        # The classifier's payload window is 4000 characters. Never judge just a prefix.
                        if len(message.body) <= 4000:
                            verdict = flash.classify_launch_ack_sync(
                                message.body, turn_started_job=True, timeout_s=3,
                                job_descriptions=[snap.jobs[j].label for j in turn.started_jobs if j in snap.jobs])
                            suppress = (verdict.step == 2 and verdict.classification == "launch_only_ack"
                                        and verdict.suppress_manager_delivery is True)
                    except Exception:
                        LOG.warning("Launch check unavailable. Forwarding original report.")
                    results.put(("ack", message.id, "", suppress))
                self._ack_pool.submit(classify)
        if turn.reply and turn.text.strip() and snap.agents[ev.agent].role != C.Role.MONITOR:
            def callback(result):
                results.put(("summary", ev.agent, turn.id, result))

            try:
                initial, _ = flash.summarize_in_background(turn.text, key=ev.agent, on_result=callback)
            except Exception:
                initial = summarizer.deterministic_summary(turn.text)
            self.store.set_summary(ev.agent, turn.id, C.Summary(initial.phrase, initial.sentence))

    def _current_naming_sig(self):
        nm = self.settings.get("naming_model")
        if isinstance(nm, dict):
            raw_backups = nm.get("backups")
            backups_sig = tuple(
                (
                    str(b.get("backend") or "").strip().lower(),
                    str(b.get("model") or "").strip(),
                    str(b.get("effort") or "").strip(),
                )
                for b in (raw_backups if isinstance(raw_backups, list) else [])
                if isinstance(b, dict)
            )
            return (
                str(nm.get("backend") or "").strip().lower(),
                str(nm.get("model") or "").strip(),
                str(nm.get("effort") or "").strip(),
                backups_sig,
            )
        return None

    def _sync_flash_client(self):
        if not self._flash or self._injected_flash is not None:
            return
        sig = self._current_naming_sig()
        if sig != self._naming_sig:
            self._naming_sig = sig
            try:
                self._flash.reconfigure(self.settings)
            except Exception:
                LOG.warning("Could not refresh naming model client.")

    def _schedule_flash_summaries(self):
        if not self._flash:
            return
        self._sync_flash_client()
        if not getattr(self._flash, "is_configured", True):
            return
        snap = self.store.snapshot()
        now = self.clock.now()
        results, flash = self._flash_results, self._flash

        for agent in snap.agents.values():
            assign = agent.assignment
            if not assign or assign.summary_requested:
                continue
            msg = self.store.message(assign.message_id)
            source_text = (msg.body if msg and msg.body else assign.line) or ""
            self.store.set_assignment_line(agent.id, assign.message_id, "", mark_requested=True)
            if not source_text.strip():
                continue
            def on_assign(line, aid=agent.id, mid=assign.message_id):
                results.put(("assignment", aid, mid, line))
            try:
                flash.summarize_assignment_in_background(source_text, key=f"assign:{agent.id}", on_result=on_assign)
            except Exception:
                pass

        for job in snap.jobs.values():
            if job.id in self._summarized_jobs:
                continue
            self._summarized_jobs.add(job.id)
            cmd = (job.command or "").strip()
            if not cmd:
                continue
            if job.state != C.JobState.RUNNING and (now - (job.ended or job.started or 0.0)) > 600:
                continue
            def on_job(label, jid=job.id):
                results.put(("job", jid, "", label))
            try:
                flash.summarize_job_in_background(
                    cmd,
                    key=f"job:{job.id}",
                    fallback_label=job.label,
                    on_result=on_job,
                )
            except Exception:
                pass

    def _drain_flash(self):
        happened = False
        now = self.clock.now()
        for m in self.store.state.snap.messages.values():
            if m.sendable and m.classify_until and m.classify_until <= now:
                self.store.resolve_ack(m.id, False)
                happened = True
        while True:
            try:
                kind, key, turn_id, result = self._flash_results.get_nowait()
            except Empty:
                break
            if kind == "ack":
                self.store.resolve_ack(key, result)
            elif kind == "assignment":
                self.store.set_assignment_line(key, turn_id, str(result or ""), mark_requested=True)
            elif kind == "job":
                self.store.set_job_label(key, str(result or ""))
            else:
                self.store.set_summary(key, turn_id, C.Summary(result.phrase, result.sentence))
            happened = True
        return happened

    def _slash(self, cmd):
        word, _, value = cmd.text.strip().partition(" ")
        args = (cmd.agent, cmd.at, cmd.id)
        if not value and word in ("/reset", "/clear"):
            return C.ResetSession(*args)
        if word == "/compact" and not value:
            return C.CompactWorker(*args)
        if word in ("/model", "/effort") and value and cmd.agent in self.store.state.snap.agents:
            a = self.store.state.snap.agents[cmd.agent]
            if word == "/effort":
                return C.SwitchModel(*args, model=a.choice.model_id, effort=value.strip())
            return C.SwitchModel(*args, model=value.strip())
        return cmd

    def _native_command(self, ev, snap):
        ok = C.CommandReply(ev.id)
        if isinstance(ev, (C.MirrorActivate, C.MirrorDeleteCandidate)):
            if Path(snap.run.run_dir).resolve() != self.run_dir.resolve():
                raise ValueError("Mirror requires the current run directory")
        if isinstance(ev, C.MirrorActivate):
            return mirror.activate(snap, ev, self.settings)
        if isinstance(ev, C.MirrorCancel):
            return mirror.cancel(snap, ev)
        if isinstance(ev, C.MirrorDeleteCandidate):
            return mirror.delete(snap, ev)
        if isinstance(ev, C.ConfigureRun):
            norm_pm: Optional[str] = None
            if ev.permission_mode is not None:
                norm_pm = normalize_permission_mode(ev.permission_mode)
            norm_default_pm: Optional[str] = None
            if ev.default_permission_mode is not None:
                norm_default_pm = normalize_permission_mode(ev.default_permission_mode)
            norm_cw: Optional[int] = None
            if ev.context_window is not None:
                if type(ev.context_window) is not int or ev.context_window < 0 or (0 < ev.context_window < 1000):
                    raise ValueError("Invalid context_window")
                norm_cw = ev.context_window
            patch = {k: getattr(ev, k) for k in ("delegated_review", "idle_compact_after",
                     "auto_compact_threshold_pct", "context_compact_threshold_pct", "stop_idle_after",
                     "auto_update", "resume_on_usage_reset", "batch_window_s") if getattr(ev, k) is not None}
            for key, value in list(patch.items()):
                if key in ("delegated_review", "auto_update", "resume_on_usage_reset"):
                    patch[key] = bool(value)
                elif key == "context_compact_threshold_pct":
                    if type(value) is not int or value < 0 or value > 100:
                        raise ValueError(f"Invalid {key}")
                elif (not math.isfinite(value) or value < 0 or
                        (key == "auto_compact_threshold_pct" and value > 100)):
                    raise ValueError(f"Invalid {key}")
            if norm_default_pm is not None:
                patch["default_permission_mode"] = norm_default_pm
            if norm_cw is not None and not ev.agent:
                patch["context_window"] = norm_cw
            if ev.round_limit is not None:
                if type(ev.round_limit) is not int or ev.round_limit < 1:
                    raise ValueError("Invalid round_limit")
                patch["round_limit"] = ev.round_limit
            options = {k: getattr(ev, k) for k in ("night", "milestone_mode") if getattr(ev, k) is not None}
            if patch or options:
                self.store.configure(settings=replace(snap.settings, **patch), **options)
            close_round_gates: List[C.Action] = []
            if ev.round_limit is not None and ev.round_limit > snap.rounds:
                close_round_gates = [
                    C.CloseGate(g.id, withdrawn=True)
                    for g in snap.open_gates()
                    if g.kind == C.GateKind.OPERATIONAL and g.cause == C.StopReason.ROUND_LIMIT
                ]
            if norm_default_pm is not None and ev.apply_to_existing:
                for ag in snap.agents.values():
                    if ag.is_open:
                        prev_pm = ag.permission_mode
                        self.store.set_agent(ag.id, permission_mode=norm_default_pm)
                        if norm_default_pm != prev_pm and ag.proc:
                            self._refresh_mcp.add(ag.id)
            target_agent_id = ev.agent or (snap.manager.id if (norm_pm is not None and snap.manager) else "")
            if target_agent_id:
                target_agent = snap.agents.get(target_agent_id)
                if not target_agent or not target_agent.is_open:
                    raise ValueError("Choose an open agent")
                agent_patch: Dict[str, Any] = {}
                if norm_pm is not None:
                    agent_patch["permission_mode"] = norm_pm
                if norm_cw is not None and ev.agent:
                    agent_patch["context_window"] = norm_cw
                if agent_patch:
                    prev_pm = target_agent.permission_mode
                    self.store.set_agent(target_agent_id, **agent_patch)
                    if norm_pm is not None and norm_pm != prev_pm and target_agent.proc:
                        self._refresh_mcp.add(target_agent_id)
            return close_round_gates + [ok]
        if isinstance(ev, C.PauseRun):
            if snap.paused:
                return [ok]
            return [C.OpenGate(C.Gate(C.new_id("pause", ev), C.GateKind.PAUSE, "Paused by user")), ok]
        if isinstance(ev, C.ResumeRun):
            close = [C.CloseGate(g.id, withdrawn=True) for g in snap.open_gates() if g.kind == C.GateKind.PAUSE]
            blockers = []
            for g in snap.open_gates():
                if g.kind != C.GateKind.OPERATIONAL:
                    continue
                if g.agent and g.cause in recovery.GATES:
                    ag = snap.agents.get(g.agent)
                    if ag is None or not ag.is_open or not ag.failed_why:
                        close.append(C.CloseGate(g.id, withdrawn=True))
                        continue
                blockers.append(g)
            blocker = blockers[0] if blockers else None
            if blocker:
                detail = blocker.text or (blocker.words.values.get("why") if blocker.words else "")
                why = f"Resolve operational issue first: {detail or blocker.cause or blocker.id}"
                return close + [C.CommandReply(ev.id, False, data={"why": C.redact(why)})]
            return close + [ok]
        if isinstance(ev, C.RegisterRemoteJob):
            agent = snap.agents.get(ev.agent)
            if not agent or agent.role != C.Role.WORKER or not agent.is_open or agent.stopped_by_user:
                return [C.CommandReply(ev.id, ok=False, data={"why": "choose an open, unstopped worker"})]
            try:
                ref = remote_jobs.reference(ev.host, ev.path, ev.token)
                if not re.fullmatch(r"[a-f0-9]{32}", ev.token):
                    raise ValueError("use a launcher-generated job token")
                if not ev.description.strip() or len(ev.description) > 600 or not ev.command.strip():
                    raise ValueError("a description of 1–600 characters and a command are required")
            except ValueError as exc:
                return [C.CommandReply(ev.id, ok=False, data={"why": str(exc)})]
            jid = f"{agent.id}/remote-{ev.token}"
            if jid in snap.jobs:
                return [C.CommandReply(ev.id, ok=False, data={"why": "remote job is already registered"})]
            job = C.Job(jid, agent.id, label=ev.description, command=ev.command,
                        description=ev.description, receipt=replace(ref, detached=True), started=snap.now)
            return [C.AddRemoteJob(job), C.CommandReply(ev.id, data={"job_id": jid})]
        if isinstance(ev, C.WatchJobReceipt):
            job = snap.jobs.get(ev.job_id)
            if not job or job.state not in (C.JobState.RUNNING, C.JobState.LOST):
                return [C.CommandReply(ev.id, ok=False, data={"why": "choose a running or lost job"})]
            if job.receipt and job.receipt.status == "completed":
                return [C.CommandReply(ev.id, ok=False, data={"why": "remote completion is already verified"})]
            try:
                ref = remote_jobs.reference(ev.host, ev.path, ev.token, 0.0 if ev.token else job.started)
            except ValueError as exc:
                return [C.CommandReply(ev.id, ok=False, data={"why": str(exc)})]
            return [C.SetJobReceipt(ev.job_id, ref), C.CommandReply(ev.id)]
        if isinstance(ev, C.StopJobCommand):
            job = snap.jobs.get(ev.job_id)
            if not job or job.state != C.JobState.RUNNING or job.agent not in self.adapters:
                raise ValueError("Choose a running job with an active connection")
            if job.receipt and job.receipt.detached:
                raise ValueError("Detached remote jobs must be stopped on their host")
            if not snap.agents[job.agent].caps.stops_jobs:
                raise ValueError("This session cannot stop an individual job")
            return [C.StopJob(ev.job_id, command_id=ev.id)]
        a = snap.agents.get(ev.agent)
        if not a or not a.is_open:
            raise ValueError("Choose an open agent")
        if isinstance(ev, C.ResetSession):
            if ev.force:
                for m in snap.waiting_for(a.id):
                    self._perform(self.store.act(f"cmd/{ev.id}/drop/{m.id}", [C.Drop(m.id, C.DropReason.USER_REMOVED)]))
                adapter = self.adapters.pop(a.id, None)
                if adapter is not None:
                    try:
                        adapter.stop()
                    except Exception:
                        pass
                self.store.set_agent(a.id, compact_pending=False, compact_request="", resume_idle=True)
                self._perform(self.store.act(
                    f"cmd/{ev.id}/clear",
                    [C.ReleaseAgent(a.id, C.HoldReason.SEND_FAILED), C.Retry(a.id, None)],
                ))
                return [C.CommandReply(ev.id, data={"reset": a.id, "epoch": a.stream_epoch, "forced": True})]
            if (not snap.settled(a.id) or a.holds or a.compact_pending or snap.waiting_for(a.id)
                    or any(g.agent == a.id for g in snap.open_gates())):
                raise ValueError("Finish pending input, questions, jobs and turns before resetting")
            return [C.CommandReply(ev.id, data={"reset": a.id, "epoch": a.stream_epoch})]
        if isinstance(ev, C.SetWorkerTier):
            if a.role != C.Role.WORKER:
                raise ValueError("Choose a worker")
            self.store.set_agent(a.id, tier=ev.tier)
            self._sync_team_status()
            return [ok]
        if isinstance(ev, C.SetAgentAlias):
            clean = C.validate_agent_alias(ev.alias)
            self.store.set_agent(a.id, alias=clean)
            self._sync_team_status()
            return [C.CommandReply(ev.id, data={"agent": a.id, "alias": clean})]
        if isinstance(ev, C.SwitchModel):
            return self._switch_model(snap, a, ev)
        raise ValueError("Unknown command")

    def _switch_model(self, snap, a, cmd):
        catalog = models.catalog_choices(self.settings, include_discovered=True)
        primary = a.choices[0] if a.choices else a.choice
        mid = cmd.model or primary.model_id
        same_current = (mid == a.choice.model_id and (not cmd.effort or cmd.effort == a.choice.effort))
        unchanged = (not a.on_backup and not a.queued_model and not a.switch and same_current)
        backups_only_while_pending = (
            not a.on_backup and (a.queued_model is not None or a.switch is not None)
            and same_current and cmd.backups is not None
        )
        restore_primary = a.on_backup and mid == primary.model_id and not cmd.effort
        target = a.choice if (unchanged or backups_only_while_pending) else (primary if restore_primary else catalog.get(mid))
        if not target:
            raise ValueError("Choose a listed model")
        if unchanged and cmd.backups is None:
            if cmd.skills is not None:
                self.store.set_agent(a.id, skills=routing.checked_skills(snap, a, cmd.skills))
            return [C.CommandReply(cmd.id)]
        old = [c.model_id for c in a.choices[1:] if c.model_id]
        plan = model_picker.compute_coupled_backups(mid, old_primary=primary.model_id, current_backups=old,
                explicit_backups=cmd.backups, settings=self.settings, old_primary_healthy=not (a.failed_why or a.on_backup))
        available = {**{c.model_id: c for c in a.choices}, **catalog}
        backups = []
        for raw_k in plan.backups:
            base_k, _, inline_effort = raw_k.partition("@")
            base_k = base_k.strip()
            inline_effort = inline_effort.strip().lower()
            entry = available.get(raw_k) or available.get(base_k)
            if entry is None:
                raise ValueError("Choose listed backups")
            resolved_name = entry.model_id or base_k
            if inline_effort:
                backups.append(replace(entry, name=resolved_name, effort=inline_effort))
            else:
                backups.append(replace(entry, name=resolved_name))
        changes = {}
        if cmd.skills is not None:
            changes["skills"] = routing.checked_skills(snap, replace(a, choice=target), cmd.skills)
        if unchanged or backups_only_while_pending:
            changes["choices"] = [a.choice] + backups
            if backups_only_while_pending:
                changes["pending_backups"] = backups
            actions = [C.CommandReply(cmd.id)]
            self._persist_backups(a.id, a.choice, backups)
        else:
            # A blank ChooseModel ID selects the saved primary, including its effort and route.
            choose = C.ChooseModel(a.id, cmd.at, cmd.id, model_id="" if restore_primary else mid, effort=cmd.effort)
            actions = models.module(self.settings).decide(snap, choose)
            if any(isinstance(x, C.CommandReply) and not x.ok for x in actions):
                return actions
            changes["pending_backups"] = backups
        self.store.set_agent(a.id, **changes)
        return actions

    def _persist_backups(self, agent_id: str, primary: C.Choice, backups: List[C.Choice]) -> None:
        try:
            path = self._agent_yaml(agent_id)
        except Exception:
            return
        if not path or not path.is_file() or not primary.model_id:
            return
        if not all(c.model_id for c in backups):
            return
        backup_ids = [c.model_id for c in backups]
        backup_efforts = {c.model_id: c.effort for c in backups if c.effort}
        try:
            models.save_choice(path, primary, backups=backup_ids, backup_efforts=backup_efforts)
        except Exception as exc:
            LOG.warning("Could not persist backup models for %s: %s", agent_id, exc)

    def _event(self, event: C.Event, *, record_live: bool = False) -> bool:
        if isinstance(event, C.TurnEnded):
            turn = self.store.snapshot().turns.get(event.agent)
            if turn and turn.cancel_requested and event.meta.get("interrupted"):
                event = replace(event, status=C.TurnStatus.STOPPED, error=None, text="")
        ev = self.store.begin(event)
        if ev is None:
            return False
        snap = self.store.snapshot()
        # Mirror results replace routine reports and retries. End failures in the
        # comparison instead of silently trying the same lane on a backup model.
        result = mirror.result(snap, ev) if snap.mirror_groups else None
        prior = result or []
        subject = snap.agents.get(ev.agent)
        locked = (subject and subject.mirror_group and isinstance(ev, (
            C.WorkerClose, C.WorkerDelete, C.WorkerReopen, C.WorkerRestore, C.CriticAdd,
            C.ChooseModel, C.SwitchModel, C.SetWorkerTier, C.ResetSession)))
        if locked:
            prior.append(C.CommandReply(ev.id, False, data={"why": "This agent belongs to a Mirror comparison"}))
        for module in self.modules:
            if locked or (result is not None and module.name in ("routing", "recovery")):
                continue
            for action in module.decide(snap, ev, tuple(prior)):
                if isinstance(action, C.RestartSession) and isinstance(ev, C.OrchStarted):
                    agent = snap.agents[action.agent]
                    if agent.mirror_group:
                        # Failed turns in a comparison are final. Pending sends
                        # open their own CLI and job continuations use the usual wake route.
                        continue
                if C.may_emit(module.name, action):
                    prior.append(action)
                else:
                    reason = f"{module.name} may not emit {type(action).__name__}"
                    if self.strict:
                        raise AssertionError(reason)
                    LOG.error("%s", reason)
        if not locked and isinstance(ev, C.UserCommand) and ev.handler == "engine":
            prior.extend(self._engine_command(ev, snap))
        if isinstance(ev, C.CriticAdd) and ev.inherit_worker_model:
            # Restored slots already exist. Stage the ordered chain for Store's SaveChoice,
            # exactly as with SwitchModel. New slots receive their chain through AddWorker.
            for action in prior:
                if isinstance(action, C.SaveChoice) and action.agent in snap.agents:
                    self.store.set_agent(action.agent, pending_backups=action.inherited_backups)
        self._perform(self.store.apply(ev, prior))
        if any(isinstance(action, C.MirrorProgress) for action in prior):
            self._sync_mirror_selection()
            self._sync_team_status()
        if snap.file_backed:
            if self._host and isinstance(ev, (C.TurnStarted, C.TurnEnded, C.SessionChanged)):
                turn = snap.turns.get(ev.agent)
                if isinstance(ev, C.SessionChanged):
                    if ev.session_id:
                        self._host.update_agent_context(ev.agent, session_id=ev.session_id)
                else:
                    tid = turn.id if turn and turn.status == C.TurnStatus.RUNNING else ""
                    self._host.update_agent_context(ev.agent, turn_id=tid)
            if isinstance(ev, C.TurnEnded):
                self._after_turn(snap, ev, prior)
                self._pending_compacts()
        else:
            self._write_rubrics(snap.run.run_dir, prior)
        if record_live and snap.file_backed and isinstance(ev, C.AgentEvent):
            self._stream_event(snap, ev)
        elif record_live and isinstance(ev, (C.Text, C.ToolStart)):
            turn = snap.turns.get(ev.agent)
            if turn and turn.status == C.TurnStatus.RUNNING:
                self._write_live(ev, turn.id)
        return True

    def _sync_team_status(self) -> None:
        snap = self.store.snapshot()
        status = reminders.team_status(snap)
        path = self.run_dir / "status.md"
        if status != self._status_markdown or not path.exists():
            try:
                self._write(path, status)
                self._status_markdown = status
            except OSError as exc:
                LOG.warning("Cannot write team status %s: %s", path, exc)

    def _write_live(self, event: Union[C.Text, C.ToolStart], turn_id: str) -> None:
        kind, text = ("text", event.text) if isinstance(event, C.Text) else ("tool", event.label)
        if not text:
            return
        item = {"at": event.at, "k": kind, "s": C.redact(text), "turn": turn_id}
        if isinstance(event, C.Text) and event.block_id:
            item["block_id"] = event.block_id
        if isinstance(event, C.ToolStart):
            item.update(tool_id=event.tool_id, call=C.redact(event.call))
        self._append_live(event.agent, item)

    @staticmethod
    def _sender_attribution(snap: C.Snapshot, msg: C.Message):
        if msg.sender == C.USER:
            return "user", "user"
        if msg.sender == C.ORCH:
            if msg.trigger in (C.Trigger.USER_CHAT, C.Trigger.GATE_ANSWER):
                return "user", "user"
            return "orch", "system"
        sender_agent = snap.agents.get(msg.sender)
        if sender_agent is not None:
            return snap.public_name(msg.sender), str(sender_agent.role)
        return str(msg.sender or "orch"), "system"

    def _stream_event(self, snap, ev):
        """Record what actually entered a session, including mid-turn receipts."""
        name = ev.agent
        turn = snap.turns.get(name)
        kind = C.StreamKind
        if isinstance(ev, C.SessionChanged) and ev.change == C.SessionChange.COMPACTED:
            self._stream(snap, name, kind.BOUNDARY, ev.at, text="Context compacted", status="compacted")
            return
        if not turn:
            return

        def emit(k, **fields):
            self._stream(snap, name, k, ev.at, turn=turn.id, **fields)

        if isinstance(ev, (C.TurnStarted, C.Received)):
            if isinstance(ev, C.TurnStarted):
                self._turn_emitted_text.discard((name, turn.id))
                emit(kind.TURN_START)
                ids = turn.started_by
            elif ev.taken and ev.message_id in turn.joined:
                ids = [ev.message_id]
            else:
                return
            for mid in ids:
                msg = snap.messages.get(mid)
                if not msg or msg.reply_turn != turn.id:
                    continue
                body = msg.rendered or msg.body
                reminders = ()
                marker = "\n\n<system-reminder>\n"
                if marker in body and body.endswith("\n</system-reminder>") and body != msg.body:
                    body, block = body.rsplit(marker, 1)
                    reminders = (C.redact(block.removesuffix("\n</system-reminder>")),)
                sender_name, sender_role = self._sender_attribution(snap, msg)
                emit(kind.INPUT, message_id=mid, text=C.redact(body), skills=tuple(msg.skills),
                     reminders=reminders, delivery_target=msg.delivery_target, receipt=msg.receipt,
                     sender=sender_name, sender_role=sender_role)
        elif isinstance(ev, C.Text):
            if ev.thinking:
                if ev.text:
                    emit(kind.THINKING, text=C.redact(ev.text), block_id=ev.block_id)
            elif ev.text:
                self._turn_emitted_text.add((name, turn.id))
                emit(kind.TEXT, text=C.redact(ev.text), block_id=ev.block_id)
            else:
                emit(kind.RETRY, text="", block_id=ev.block_id)
        elif isinstance(ev, C.ToolStart):
            self._tool_started[name, ev.tool_id] = ev.at
            emit(kind.TOOL_START, tool_id=ev.tool_id, label=C.redact(ev.label), call=C.redact(ev.call))
        elif isinstance(ev, C.ToolEnd):
            start = self._tool_started.pop((name, ev.tool_id), None)
            duration = ev.duration_ms
            if duration is None and start is not None:
                duration = max(0, round((ev.at - start) * 1000))
            output = C.redact(ev.output_head).encode("utf-8")
            digest = ev.blob_sha256
            if not digest and len(output) > 4096:
                digest = hashlib.sha256(output).hexdigest()
                try:
                    self._write(self.run_dir / "blobs" / digest, output.decode("utf-8"))
                except OSError:
                    digest = ""
            emit(kind.TOOL_END, tool_id=ev.tool_id, status=ev.status, duration_ms=duration,
                 output_head=output[:16384].decode("utf-8", "ignore"), blob_sha256=digest)
        elif isinstance(ev, C.TurnEnded):
            for key in list(self._tool_started):
                if key[0] == name:
                    del self._tool_started[key]
            streamed = (name, turn.id) in self._turn_emitted_text
            self._turn_emitted_text.discard((name, turn.id))
            # The store persists Turn.text as "output" in the round record.
            output = getattr(turn, "output", None) or getattr(turn, "text", "")
            if not streamed and (output or "").strip():
                emit(kind.TEXT, text=C.redact(output), block_id="final")
            emit(kind.TURN_END, status=str(turn.status), duration_ms=max(0, round((turn.ended - turn.started) * 1000)))

    def _stream(self, snap, agent, kind, at, **fields):
        epoch = snap.agents[agent].stream_epoch
        if agent not in self._live_seq:
            # Recover the last cursor without loading a workspace's entire history.
            try:
                with (self.run_dir / "live" / f"{agent}.jsonl").open("rb") as f:
                    end = f.seek(0, os.SEEK_END)
                    size = 4096
                    while True:
                        f.seek(max(0, end - size))
                        data = f.read().rstrip(b"\n")
                        if size >= end or b"\n" in data:
                            break
                        size *= 2
                    last = json.loads(data.rsplit(b"\n", 1)[-1])
                    self._live_seq[agent] = C.from_dict(C.Cursor, last.get("cursor", {}))
            except (OSError, ValueError):
                self._live_seq[agent] = C.Cursor()
        previous = self._live_seq[agent]
        cursor = C.Cursor(epoch, previous.seq + 1 if previous.epoch == epoch else 1)
        self._live_seq[agent] = cursor
        event = C.StreamEvent(kind=kind, cursor=cursor, agent=agent, at=at, **fields)
        self._append_live(agent, C.to_dict(event))

    def _append_live(self, agent, item):
        directory = self.run_dir / "live"
        try:
            f = self._live.get(agent)
            if f is None:
                directory.mkdir(exist_ok=True)
                fd = os.open(directory / f"{agent}.jsonl", os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
                f = os.fdopen(fd, "a", encoding="utf-8")
                self._live[agent] = f
            f.write(json.dumps(item) + "\n")
            f.flush()
        except OSError as exc:
            LOG.debug("Could not write live activity for %s: %s", agent, exc)
            self._close_live(agent)

    def _close_live(self, agent: str) -> None:
        f = self._live.pop(agent, None)
        if f is not None:
            try:
                f.close()
            except OSError:
                pass

    def _live_cli_outputs(self) -> set[str]:
        with self._lock:
            if self._closed:
                return set()
            snap = self.store.snapshot()
            return {
                os.path.abspath(a.proc.output_file)
                for a in snap.agents.values()
                if a.proc and a.proc.output_file
            }

    def _sweep_cli_streams(self) -> None:
        """Housekeeping in its own thread: once a day the output of CLIs that ended a day ago is compressed."""
        while True:
            try:
                archive_cli_streams(self.run_dir, self.CLI_STREAM_KEEP_S, self._live_cli_outputs())
            except Exception as exc:  # never a reason to stop
                LOG.warning("Could not archive CLI streams: %s", exc)
            if self._sweep_stop.wait(self.CLI_STREAM_KEEP_S):
                return

    def _write_rubrics(self, run_dir: str, actions: Sequence[C.Action]) -> None:
        """MS-12: each milestone's rubric is kept in its own file, which the critic reads; written when it differs from
        the file on disk. The content is the title and one line per criterion."""
        for a in actions:
            if not isinstance(a, C.SetMilestones):
                continue
            for m in a.milestones:
                if not m.rubric:
                    continue
                path = Path(milestones.rubric_path(run_dir, a.milestones, m))
                text = f"# Rubric: {m.title}\n\n" + "".join(f"- {c}\n" for c in m.rubric)
                try:
                    if not path.exists() or path.read_text(encoding="utf-8") != text:
                        self._write(path, text)
                except OSError as exc:
                    LOG.warning("Cannot write the rubric %s: %s", path, exc)

    def _command_dir(self) -> Path:
        return self.run_dir / "commands"

    def _end_side_chat(self, agent: str) -> None:
        side, stop, thread = self._side_engines[agent]
        history = self.run_dir / "side-chat-history"
        history.mkdir(exist_ok=True)
        if not side._closed:
            side.stop_agents()
            if side.store.snapshot().agents[agent].proc or side.adapters:
                raise RuntimeError("The private CLI is still stopping.")
            stop.set()
            thread.join()
            side.close()
        side.run_dir.rename(history / (agent + "-" + os.urandom(8).hex()))
        del self._side_engines[agent]

    def _side_chat(self, command: C.SideChat) -> Dict[str, Any]:
        snap = self.store.snapshot()
        a = snap.agents.get(command.agent)
        if command.close or command.opening:
            if not command.opening:
                return {"ok": False, "shown": "Choose the side chat to close."}
            opened = self._saved_reply(C.SideChat(id=command.opening))
            active = self._side_engines.get(command.agent)
            if not active or active[0].store.snapshot().run.id != opened.get("branch"):
                return {"ok": True, "closed": True} if command.close else {"ok": False, "shown": "This side chat has ended."}
            if command.close:
                try:
                    self._end_side_chat(command.agent)
                except (OSError, RuntimeError, StoreError):
                    LOG.exception("Could not close side chat for %s", command.agent)
                    return {"ok": False, "shown": "Could not finish closing the side chat. Try Close again."}
                return {"ok": True, "closed": True}
        if snap.run.side_chat or not a or not a.is_open:
            return {"ok": False, "shown": "This agent is closed."}
        side = self._open_side_chat(a)
        if command.text.strip():
            return side.submit(C.Chat(a.id, command.at, command.id, text=command.text))
        return {"ok": True, "branch": side.store.snapshot().run.id}

    def _open_side_chat(self, a: C.Agent) -> Engine:
        if a.id in self._side_engines:
            return self._side_engines[a.id][0]
        snap = self.store.snapshot()
        directory = self.run_dir / "side-chats" / a.id
        side = Engine(directory, self.clock, self.factories,
                      {**self.settings, "audit_every": 0, "list_models": False}, [routing.module(), recovery.module()])
        initial = None
        if not (directory / "state.json").exists():
            # Capture context at branch creation even when the first question comes later.
            recent, _ = self.store.messages(limit=8, agent=a.id)
            context = [f"Private side chat with {a.display or a.id}. Answer the user directly. "
                       "Your answers stay in this conversation.", "Project goal: " + snap.run.goal]
            if a.assignment:
                original = self.store.message(a.assignment.message_id)
                context.append("Current assignment: " + C.redact(original.body if original else a.assignment.line)[:2400])
            context.extend(f"{m.sender} to {m.recipient}: {C.redact(m.body)[:1200]}" for m in recent if m.body)
            turn = snap.turns.get(a.id)
            if turn and turn.text:
                context.append("Latest output: " + C.redact(turn.text)[-2400:])
            run = C.RunInfo(id=snap.run.id + "-side-" + a.id + "-" + os.urandom(8).hex(), project=snap.run.project,
                            workspace=snap.run.workspace, run_dir=str(directory), started=self.clock.now(),
                            side_chat=True, side_role=a.role, fork_from=a.session.session_id if a.session else "",
                            goal="\n".join(context))
            role = C.Role.FIXER if a.role == C.Role.FIXER else C.Role.WORKER
            copy = C.Agent(a.id, role, a.display, a.cwd, choice=self._session_choice(a), choices=list(a.choices),
                           idle_since=self.clock.now())
            initial = C.Snapshot(run=run, agents={a.id: copy})
        side.start(initial, side_role=a.role)
        stop = threading.Event()
        thread = threading.Thread(target=side.run, args=(stop,), daemon=True)
        try:
            if initial:
                side._open(a.id, initial.agents[a.id].choice, None, "side-open")
            thread.start()
        except BaseException:
            side.close()
            raise
        self._side_engines[a.id] = side, stop, thread
        return side

    def _command(self, command: C.UserCommand, confirm: Optional[Future] = None) -> Dict[str, Any]:
        # Stopping an idle CLI can itself emit events. Drain them before beginning
        # the durable command, then revalidate the resulting snapshot in activate().
        if isinstance(command, (C.MirrorActivate, C.MirrorCancel)) and not self.store.handled(command.key):
            try:
                if isinstance(command, C.MirrorActivate):
                    base, pair, _ = mirror.validate(self.store.snapshot(), command, self.settings)
                    members = [base, pair]
                else:
                    members = mirror.cancel_members(self.store.snapshot(), command)
            except (ValueError, ConfigError):
                pass  # Normal command handling records the refusal.
            else:
                for member in members:
                    if member and member.proc:
                        self._stop(member.id)
        if type(command) is C.Chat and self.store.state.snap.file_backed:
            command = self._slash(command)
        if isinstance(command, C.SideChat):
            saved = read_reply(self.run_dir, command.id)
            if saved is not None:
                return saved
            reply = self._side_chat(command)
            append_reply(self.run_dir, command.id, reply)
            return reply
        gates = ()
        if confirm is not None and isinstance(command, (C.DiscussionApply, C.GateAnswer)):
            gates = [g.id for g in self.store.snapshot().open_gates()]
        self._event(command)
        if confirm is not None:
            reply = self._saved_reply(command)
            if reply.get("ok"):
                snap = self.store.snapshot()
                update = {"run": snap.run.id, "at": snap.now}
                if isinstance(command, C.SetNight):
                    update["night"] = snap.night
                if isinstance(command, (C.DiscussionStart, C.DiscussionApply, C.DiscussionEnd)):
                    update["discussion"] = C.to_dict(snap.discussions.get(command.agent))
                if isinstance(command, (C.DiscussionApply, C.GateAnswer)):
                    update["closed_gates"] = [gid for gid in gates if gid in snap.gates and snap.gates[gid].closed]
                if type(command) is C.Chat:
                    msg = self.store.message(reply["data"].get("message_id", ""))
                    if msg is not None:
                        update["message"] = C.to_dict(msg)
                        update["message"].pop("rendered", None)
                reply["confirmed"] = update
            confirm.set_result(reply)
        self._reconcile_lifecycle()
        self._flush_sends()
        return reply if confirm is not None else self._saved_reply(command)

    def _saved_reply(self, command: C.UserCommand) -> Dict[str, Any]:
        saved = read_reply(self.run_dir, command.id)
        if saved is not None:
            return saved
        return C.reply_json(C.CommandReply(command.id, ok=False), "The command produced no reply.")

    def _read_commands(self) -> bool:
        happened = False
        # names are <time>-<id>.json and sort in the order they were written (orch.cli.write_command)
        for path in sorted(self._command_dir().glob("*.json"), key=lambda p: p.name):
            try:
                command = C.from_dict(C.UserCommand, json.loads(path.read_text(encoding="utf-8")))
                if not isinstance(command, C.UserCommand):
                    raise ValueError("expected a user command")
            except (OSError, ValueError, TypeError, KeyError) as exc:
                LOG.warning("Cannot read command %s: %s", path.name, exc)
                continue
            reply = self._command(command)
            if isinstance(command, (C.RegisterRemoteJob, C.AssignmentAction)):
                # Synchronous callers wait on the reply file.
                self._write(command_reply_path(self.run_dir, command.id), json.dumps(reply))
            path.unlink(missing_ok=True)
            happened = True
            if self._stop_requested:
                break
        while True:
            try:
                command, future, early = self._commands.get_nowait()
            except Empty:
                break
            try:
                if self._stop_requested:
                    raise RuntimeError("the engine is closing")
                reply = self._command(command, future if early else None)
                if not early:
                    future.set_result(reply)
            except Exception as exc:
                if not future.done():
                    future.set_exception(exc)
                else:
                    raise  # The reply was committed; let normal engine recovery handle a later failure.
            happened = True
        return happened

    def _assignment_command(self, ev: C.AssignmentAction) -> List[C.Action]:
        action = str(ev.action or "").strip().lower()
        body = ev.payload if isinstance(ev.payload, dict) else {}
        try:
            if action == "upsert":
                assignment_id = str(body.get("id") or body.get("assignment_id") or "")
                allowed = {
                    "title", "kind", "status", "parent", "order", "description",
                    "milestone_id", "assignees", "flow_after", "artifacts",
                }
                patch: Dict[str, Any] = {}
                for k in allowed:
                    if k in body:
                        if body[k] is None and k != "flow_after":
                            continue
                        patch[k] = body[k]
                if "flow_revision" in body and body["flow_revision"] is not None:
                    patch["base"] = body["flow_revision"]
                elif "base" in body and body["base"] is not None:
                    patch["base"] = body["base"]
                item = self.store.upsert_assignment(assignment_id, mark_ui_dirty=True, **patch)
                wb = self.store.snapshot().work_board
                return [C.CommandReply(ev.id, ok=True, data={"item": C.to_dict(item), "work_board": C.to_dict(wb)})]
            if action == "move":
                source = str(body.get("id") or body.get("source") or "").strip()
                target = str(body.get("target_id") or body.get("target") or "").strip()
                mode = str(body.get("mode") or "").strip()
                base = body.get("flow_revision")
                if base is None:
                    base = body.get("base", "")
                wb = self.store.move_stage(source, target, mode, base, mark_ui_dirty=True)
                return [C.CommandReply(ev.id, ok=True, data={"work_board": C.to_dict(wb)})]
            if action == "notify_manager":
                note = str(body.get("note") or "")
                notified, tb_path = self.store.notify_manager_work_board(note=note)
                path_str = str(tb_path) if tb_path else str(self.run_dir / "task-board.md")
                return [C.CommandReply(ev.id, ok=True, data={"notified": bool(notified), "path": path_str})]
            return [C.CommandReply(ev.id, ok=False, data={"why": f"Unknown assignment action: {action!r}", "status": 400})]
        except ValueError as exc:
            msg = str(exc)
            code = 409 if "flow_revision" in msg.lower() or "stale" in msg.lower() else 400
            return [C.CommandReply(ev.id, ok=False, data={"why": msg, "status": code})]

    def _engine_command(self, ev: C.UserCommand, snap: C.Snapshot):
        if isinstance(ev, C.AssignmentAction):
            return self._assignment_command(ev)
        if isinstance(ev, (C.RegisterRemoteJob, C.WatchJobReceipt, C.StopJobCommand, C.ResetSession, C.SwitchModel, C.SetWorkerTier, C.SetAgentAlias,
                           C.ConfigureRun, C.PauseRun, C.ResumeRun, C.MirrorActivate, C.MirrorCancel,
                           C.MirrorDeleteCandidate)):
            try:
                return self._native_command(ev, snap)
            except (ValueError, ConfigError, OSError, skills.SkillError) as exc:
                return [C.CommandReply(ev.id, False, data={"why": C.redact(str(exc))})]
        if isinstance(ev, C.CancelTurn):
            t = snap.turns.get(ev.agent)
            if t and not ev.turn_id:
                ev = replace(ev, turn_id=t.id)
            why = snap.cancel_unavailable(ev.agent)
            if not t or t.id != ev.turn_id:
                why = "The turn has changed. Nothing was cancelled."
            if why:
                return [C.CommandReply(ev.id, ok=False, data={"why": why})]
            return [C.InterruptTurn(ev.agent, ev.turn_id, ev.id)]
        if isinstance(ev, C.InsertWaitingMessage):
            if not ev.turn_id and ev.agent in snap.turns:
                ev = replace(ev, turn_id=snap.turns[ev.agent].id)
            m = snap.messages.get(ev.message_id)
            if (not m or m.recipient != ev.agent or not snap.can_insert(m)
                    or snap.turns[ev.agent].id != ev.turn_id):
                return [C.CommandReply(ev.id, ok=False, data={"why": "This message cannot join that turn."})]
            r = texts.render(snap, m)
            return [C.PrepareInsertion(m.id, ev.turn_id, r.text, r.given), C.CommandReply(ev.id)]
        if isinstance(ev, C.RemoveWaitingMessage):
            m = snap.messages.get(ev.message_id)
            a = snap.agents.get(ev.agent)
            stuck_retry = bool(
                a and m and m.status == C.MessageStatus.WAITING and m.drop is None
                and (C.HoldReason.SEND_FAILED in a.holds or a.retry is not None or bool(m.error)
                     or (m.sent_at and not m.taken_at and a.proc is None))
            )
            if not a or not m or m.recipient != ev.agent or (not m.removable and not stuck_retry):
                return [C.CommandReply(ev.id, ok=False, data={"why": "This message can no longer be removed."})]
            acts: List[C.Action] = [C.Drop(m.id, C.DropReason.USER_REMOVED)]
            if stuck_retry:
                other_waiting = [w for w in snap.waiting_for(ev.agent) if w.id != m.id]
                if not other_waiting and C.HoldReason.SEND_FAILED in a.holds:
                    acts.append(C.ReleaseAgent(ev.agent, C.HoldReason.SEND_FAILED))
                    if a.retry is not None:
                        acts.append(C.Retry(ev.agent, None))
            acts.append(C.CommandReply(ev.id))
            return acts
        if isinstance(ev, C.CompactWorker):
            a = snap.agents.get(ev.agent)
            if snap.file_backed and a:
                if a.compact_pending or self._effect_path("compact", a.id).exists():
                    return [C.CommandReply(ev.id, data={"queued": True})]
                if a.status == C.AgentStatus.WRITING and a.caps.compacts:
                    self.store.set_agent(a.id, compact_pending=True, compact_request=ev.id)
                    return [C.CommandReply(ev.id, data={"queued": True})]
            why = snap.compact_unavailable(ev.agent)
            if why:
                return [C.CommandReply(ev.id, ok=False, data={"why": why})]
            return [C.CompactWorkerSession(ev.agent, snap.agents[ev.agent].session.session_id, ev.id)]
        if isinstance(ev, C.StopOrch):
            return [C.CommandReply(ev.id, data={"stop_orch": True, "stop_agents": ev.agents})]
        if isinstance(ev, (C.StopAgents, C.StartAgents, C.ResumeAgents)):
            agents = getattr(ev, "agents", ()) or tuple(snap.agents)
            if isinstance(ev, (C.StartAgents, C.ResumeAgents)):
                idle = isinstance(ev, C.ResumeAgents)
                return [C.RestartSession(i, idle=idle) for i in agents if i in snap.agents and snap.agents[i].is_open
                        and C.HoldReason.STOPPED in snap.agents[i].holds] + [
                            C.ReleaseAgent(i, C.HoldReason.STOPPED) for i in agents if i in snap.agents
                        ] + [C.CommandReply(ev.id)]
            for i in agents:
                a = snap.agents.get(i)
                if a is not None:
                    t = snap.turns.get(i)
                    if not (t and t.status == C.TurnStatus.RUNNING):
                        self.store.set_agent(i, resume_idle=True)
            return [C.HoldAgent(i, C.HoldReason.STOPPED) for i in agents if i in snap.agents] + [
                C.CommandReply(ev.id)]
        if isinstance(ev, C.UpdateOrch):
            return [C.CommandReply(ev.id, data={"update_orch": True})]
        if isinstance(ev, C.SetNight):
            self.store.configure(night=ev.on)
            return [C.CommandReply(ev.id)]
        if isinstance(ev, C.AuditRun):
            why = self._audit(snap)
            return [C.CommandReply(ev.id, ok=not why, data={"why": why} if why else {"audit": "started"})]
        if isinstance(ev, C.AuditNotes) and snap.run.audit_notes_path:
            path = Path(snap.run.workspace, snap.run.audit_notes_path)
            old = path.read_text(encoding="utf-8") if path.exists() else ""
            if old == ev.text or hashlib.sha256(old.encode()).hexdigest() == ev.base:
                self._write(path, ev.text)
                return [C.CommandReply(ev.id)]
        return [C.CommandReply(ev.id, ok=False)]

    # Intent execution and transmission

    def _perform(self, intents: Iterable[C.Intent], replay: bool = False) -> None:
        for intent in intents:
            action = intent.action
            if isinstance(action, C.Resend) and intent.id.startswith("engine/resend-check/"):
                # This helper intent records the check without asking the CLI again.
                self.store.intent_done(intent.id)
            elif isinstance(action, (C.Send, C.Resend, C.Release, C.ReleaseAgent)):
                self._pending_sends.setdefault(intent.id, (intent, replay))
            elif intent.id not in self._smokes:
                self._effect(intent, replay)

    def _effect(self, intent: C.Intent, replay: bool) -> None:
        try:
            done = self._effect_action(intent, replay)
        except (AdapterError, OSError, ValueError) as exc:
            LOG.warning("Intent %s failed: %s", intent.id, C.redact(str(exc)))
            self.store.intent_done(intent.id, str(exc))
        else:
            if done:
                self.store.intent_done(intent.id)

    def _effect_action(self, intent: C.Intent, replay: bool) -> bool:
        a = intent.action
        if isinstance(a, C.CommandReply):
            if a.data.get("stop_orch"):
                if a.data.get("stop_agents"):
                    # StopAgents supplies the facts for the combined command.
                    self._event(C.StopAgents(at=intent.created, id=f"stop/{a.command_id}"))
                self._reconcile_lifecycle()
            if read_reply(self.run_dir, a.command_id) is None:
                if a.data.get("reset"):
                    name = a.data["reset"]
                    if self.store.snapshot().agents[name].stream_epoch == a.data["epoch"]:
                        self._stop(name)
                        if self.store.snapshot().agents[name].proc:
                            a = replace(a, ok=False, data={"why": "Could not stop the current session"})
                        else:
                            self.store.reset_session(name)
                            self._stream(self.store.snapshot(), name, C.StreamKind.BOUNDARY,
                                         self.clock.now(), text="New session", status="reset")
                shown = texts.words(a.text, self.store.snapshot()) if a.text else ""
                extra = self._effect_path("command", a.command_id)
                if extra.exists():
                    a = replace(a, data={**a.data, **json.loads(extra.read_text(encoding="utf-8"))})
                append_reply(self.run_dir, a.command_id, C.reply_json(a, shown))
                extra.unlink(missing_ok=True)
            if a.data.get("stop_orch"):
                self._stop_requested = True
            if a.data.get("update_orch") and not replay:
                self.update_requested = True
        elif isinstance(a, C.FailAgent):
            self._event(C.AgentFailed(a.agent, intent.created, intent.id, a.error, str(a.why)))
        elif isinstance(a, C.CheckSwitchSession):
            agent = self.store.snapshot().agents[a.agent]
            sw = agent.switch
            if sw and sw.created == a.switch_created and sw.first_message == a.first_message:
                self._check_switch_session(intent, agent, sw)
        elif isinstance(a, C.RestartSession):
            self._restart(a.agent, intent, replay)
        elif isinstance(a, (C.StartSwitch, C.AdvanceSwitch)):
            return self._switch(intent, a.switch, replay)
        elif isinstance(a, C.InterruptTurn):
            # Interrupt is edge-triggered. Never replay it against a potentially newer turn.
            if read_reply(self.run_dir, a.command_id) is not None:
                return True
            snap = self.store.snapshot()
            turn = snap.turns.get(a.agent)
            agent = snap.agents.get(a.agent)
            adapter = self.adapters.get(a.agent)
            why = "The CLI turn has changed or cannot be interrupted safely."
            if replay:
                why = "Interrupt was not replayed after restart. Check the current turn."
            elif (turn and turn.id == a.turn_id and turn.cancel_requested and agent and agent.proc
                  and adapter and adapter.proc and adapter.proc.stream == agent.proc.stream):
                try:
                    if adapter.interrupt_turn(turn.cli_turn_id):
                        why = ""
                except (AdapterError, OSError, ValueError, AttributeError) as exc:
                    why = "Could not confirm interruption: " + C.redact(str(exc))
            if why and not replay:
                self.store.interrupt_rejected(a.agent, a.turn_id)
            reply = C.CommandReply(a.command_id, ok=not why, data={"why": why} if why else {})
            self._perform(self.store.act(intent.id + "/reply", [reply]))
        elif isinstance(a, C.CompactWorkerSession):
            if read_reply(self.run_dir, a.command_id) is None:
                snap = self.store.snapshot()
                agent = snap.agents.get(a.agent)
                why = snap.compact_unavailable(a.agent)
                if not agent or not agent.session or agent.session.session_id != a.session_id:
                    why = "The agent session changed."
                elif replay and self._effect_path("compact", a.agent).exists():
                    why = "The previous compaction request is still pending."
                elif not why:
                    try:
                        if not self._start_compact(agent, intent):
                            why = "The CLI did not accept the compaction request."
                    except (AdapterError, OSError, ValueError) as exc:
                        why = C.redact(str(exc)) or "The CLI could not start compaction."
                reply = C.CommandReply(a.command_id, ok=not why, data={"why": why} if why else {})
                self._perform(self.store.act(intent.id + "/reply", [reply]))
        elif isinstance(a, C.RefreshSession):
            self._refresh(intent, a, replay)
        elif isinstance(a, C.SmokeTest):
            return self._smoke(intent, a.agent, a.choice)
        elif isinstance(a, C.SaveChoice):
            path = self._agent_yaml(a.agent)
            if a.inherited_backups is None:
                snap_agent = self.store.snapshot().agents.get(a.agent)
                bk = list(snap_agent.choices[1:]) if snap_agent else None
                if bk is not None and a.choice.model_id and all(c.model_id for c in bk):
                    models.save_choice(
                        path,
                        a.choice,
                        backups=[c.model_id for c in bk],
                        backup_efforts={c.model_id: c.effort for c in bk if c.effort},
                    )
                else:
                    models.save_choice(path, a.choice)
            elif path.is_file() and a.choice.model_id and all(c.model_id for c in a.inherited_backups):
                # Paired critics without a YAML file and inline choices live in the run state.
                models.save_choice(
                    path,
                    a.choice,
                    backups=[c.model_id for c in a.inherited_backups],
                    backup_efforts={c.model_id: c.effort for c in a.inherited_backups if c.effort},
                )
        elif isinstance(a, C.AddWorker):
            from .. import config
            add = getattr(config, "add_worker", None)
            if add is None:
                raise ValueError("orch.config.add_worker is unavailable")
            try:
                snap = self.store.snapshot()
                role = (
                    "fixer" if a.agent.role == C.Role.FIXER
                    else "advisor" if a.agent.role == C.Role.ADVISOR
                    else ""
                )
                if a.agent.role == C.Role.CRITIC and a.like in snap.agents and snap.agents[a.like].role == C.Role.WORKER:
                    role = "verifier"  # First Critic, explicitly inheriting from a Worker template.
                add(Path(snap.run.workspace), a.like, a.agent.id, **({"role": role} if role else {}))
            except config.ConfigError as exc:  # a critic of a pair keeps its choices in the state (docs/pairs.md)
                if a.agent.role != C.Role.CRITIC:
                    raise ValueError(str(exc)) from exc
                LOG.info("No agent.yaml for %s: %s", a.agent.id, exc)
        elif isinstance(a, C.StopJob):
            job = self.store.snapshot().jobs.get(a.job_id)
            if a.command_id:
                if read_reply(self.run_dir, a.command_id) is not None:
                    return True
                why = "Could not stop the job"
                try:
                    if not job or job.state != C.JobState.RUNNING:
                        stopped = bool(job)
                    else:
                        adapter = self.adapters.get(job.agent)
                        if adapter is None:
                            stopped = False
                            why = "Could not stop the job (agent is not running)"
                        elif not getattr(getattr(adapter, "caps", None), "stops_jobs", True):
                            stopped = False
                            backend = str(getattr(adapter, "backend", "") or getattr(job, "backend", "") or "this backend")
                            why = f"Could not stop the job ({backend} does not support canceling individual background jobs)"
                        else:
                            stopped = bool(adapter.stop_job(job.id))
                except (AdapterError, OSError, ValueError) as exc:
                    stopped = False
                    why = f"Could not stop the job: {exc}"
                actions = [C.CommandReply(a.command_id, ok=stopped,
                                          data={} if stopped else {"why": why})]
                if stopped:
                    self.store.confirm_job_stop(a.job_id)
                self._perform(self.store.act(intent.id + "/reply", actions))
            elif job and job.agent in self.adapters and not self.adapters[job.agent].stop_job(job.id):
                raise AdapterError(f"could not stop job {job.id}")
        elif isinstance(a, C.SetLifecycle):
            self._reconcile_lifecycle()
        elif isinstance(a, C.RecordDecision):
            self._decision(intent, a)
        elif isinstance(a, C.OpenTerminal):
            self._open_terminal(a)
        elif isinstance(a, C.CloseTerminal):
            self._close_terminal(intent, a.agent)
        return True

    def _flush_sends(self) -> bool:
        if self._starting or self._stop_requested:
            return False
        happened = False
        while self._pending_sends or self.store.to_send():
            pending, self._pending_sends = self._pending_sends, {}
            errors = {}
            for intent, replay in pending.values():
                action = intent.action
                try:
                    if isinstance(action, C.Resend):
                        self._resend(intent, action)
                    elif replay and isinstance(action, C.Send):
                        msg = self.store.message(action.message.id)
                        if msg and msg.sent_at and msg.status == C.MessageStatus.WAITING:
                            self._probe(msg, self.adapters.get(msg.recipient))
                except (AdapterError, OSError) as exc:
                    errors[intent.id] = str(exc)
                    LOG.warning("Transmission check failed: %s", C.redact(str(exc)))
            for msg in self.store.to_send():
                error = self._transmit(msg.id)
                if error is not None:
                    errors[msg.id] = error
                    happened = True
            for intent, _ in pending.values():
                error = errors.get(intent.id, "")
                if isinstance(intent.action, C.Send):
                    error = error or errors.get(intent.action.message.id, "")
                if isinstance(intent.action, C.Resend):
                    error = error or errors.get(intent.action.message_id, "")
                self.store.intent_done(intent.id, error)
            if not self._pending_sends:
                break
        return happened

    def _transmit(self, message_id: str) -> Optional[str]:
        msg = self.store.message(message_id)
        if not msg or message_id in self._attempted or not self.store.can_send(msg):
            return None
        snap = self.store.snapshot()
        agent = snap.agents[msg.recipient]
        sw = agent.switch
        in_switch_handshake = bool(
            sw and sw.step in (C.SwitchStep.OPENING, C.SwitchStep.CONFIRMING) and C.HoldReason.SWITCH in msg.bypass
        )
        if snap.can_insert(msg):
            r = texts.render(snap, msg)
            tid = snap.turns[agent.id].id
            self.store.act(f"auto-insert/{tid}/{msg.id}", [C.PrepareInsertion(msg.id, tid, r.text, r.given)])
            return None
        mid_turn_steer = bool(
            agent.status == C.AgentStatus.WRITING and not msg.when_idle and agent.caps.sends_while_writing
        )
        if (agent.skills_dirty or agent.id in self._refresh_mcp) and agent.proc and not mid_turn_steer:
            # Leave a busy CLI and its jobs intact. Its next activation can
            # reload the prompt once the session is resumable.
            # A detached job survives CLI replacement. A completed job may itself
            # be waiting for this message, so requiring settled() would deadlock.
            active_session = sw.new if in_switch_handshake else agent.session
            cur_sid = active_session.session_id if active_session else ""
            if in_switch_handshake and (not active_session or not active_session.confirmed):
                pass  # Confirm the switch first; MCP refresh runs once the new session is confirmed.
            elif (agent.status == C.AgentStatus.WRITING or snap.buffered_input(agent.id)
                    or any(m.recipient == agent.id and m.open and m.sent_at
                           and not (m.session_id and cur_sid and m.session_id != cur_sid)
                           for m in snap.messages.values())
                    or any(not (j.receipt and j.receipt.detached) for j in snap.running_jobs(agent.id))):
                return None
            else:
                # Idle CLI (including unconfirmed sessions that never ran a turn) has no active
                # turn/jobs to lose; restart cleanly so fresh MCP/skills mount and delivery proceeds.
                self._stop(agent.id)
                snap = self.store.snapshot()
                agent = snap.agents[msg.recipient]
                if agent.proc:
                    return None
        if (agent.stopped_by_user or agent.id in self._opening or
                not agent.caps.sends_while_writing and (agent.status == C.AgentStatus.WRITING
                                                       or agent.id in self._awaiting_turn)):
            return None
        if agent.proc is None:
            open_choice = sw.target if in_switch_handshake else self._session_choice(agent)
            open_session = sw.new if in_switch_handshake else agent.session
            if open_session is not None and not open_session.confirmed and not in_switch_handshake:
                open_session = None  # Never `--resume` an unconfirmed session that never completed a turn.
            if not self._open(agent.id, open_choice, open_session, f"send/{msg.id}/{msg.attempts}"):
                self._attempted.add(msg.id)
                return f"could not open {agent.id}'s session"
            msg = self.store.message(message_id)
            agent = self.store.snapshot().agents[agent.id]
            if not msg or not self.store.can_send(msg) or agent.proc is None:
                return None
        adapter = self.adapters.get(agent.id)
        if adapter is None:
            return None
        if agent.role == C.Role.MANAGER:
            self._sync_team_status()
        r = C.Rendered(msg.rendered, msg.given) if msg.attempts else texts.render(self.store.snapshot(), msg)
        if not self.store.begin_send(msg.id, r.text, r.given):
            return None
        self._attempted.add(msg.id)
        msg = self.store.message(msg.id)
        try:
            # Older adapters expose only send(id, text). Never retry a send
            # after a TypeError: the CLI may already have accepted that ID.
            if msg.delivery_target and "delivery" in inspect.signature(adapter.send).parameters:
                adapter.send(msg.id, r.text, delivery=msg.delivery_target)
            else:
                adapter.send(msg.id, r.text)
        except SteerRejected:
            self.store.defer_input(msg.id)
            return ""
        except Exception as exc:
            self._event(C.SendFailed(agent.id, self.clock.now(), f"{msg.id}/{msg.attempts}", msg.id,
                                     self._error(exc), str(exc),
                                     agent.proc.stream if isinstance(exc, ProcessNotRunning) else ""))
            return str(exc) or type(exc).__name__
        if not adapter.caps.sends_while_writing:
            self._awaiting_turn.add(agent.id)
        if not adapter.caps.receipts:
            self._received(msg, taken=False)
        return ""

    def _received(self, msg: C.Message, taken: bool) -> None:
        proc = self.store.snapshot().agents[msg.recipient].proc
        self._event(C.Received(msg.recipient, self.clock.now(), proc.stream if proc else "",
                               uid=f"engine/received/{msg.id}/{msg.attempts}/{taken}", message_id=msg.id, taken=taken))

    def _probe(self, msg: C.Message, adapter: Optional[C.Adapter], *, replaced: bool = False,
               if_unknown: bool = False) -> bool:
        if adapter is None:
            return False
        try:
            arrived = adapter.arrived(msg.id)
        except Exception as exc:
            self._adapter_failed(msg.recipient, exc, f"arrived/{msg.id}/{msg.attempts}")
            raise AdapterError(str(exc), self._error(exc)) from exc
        if arrived is True or arrived is None and replaced and not msg.needs_answer and not if_unknown:
            self._received(msg, taken=replaced)
        elif arrived is False or arrived is None and if_unknown:
            self.store.not_arrived(msg.id)
            self._awaiting_turn.discard(msg.recipient)
            return True
        return False

    def _resend(self, intent: C.Intent, action: C.Resend) -> None:
        msg = self.store.message(action.message_id)
        if msg and not msg.taken_at and msg.drop is None and msg.status in (
                C.MessageStatus.WAITING, C.MessageStatus.DELIVERED):
            if msg.sent_at and not self._probe(msg, self.adapters.get(msg.recipient), if_unknown=action.if_unknown):
                return
            if msg.attempts:
                # not_arrived clears checked_at; reapply the check so the next timeout fails the agent.
                for saved in self.store.act(f"engine/resend-check/{intent.id}", [action]):
                    self.store.intent_done(saved.id)

    def _check_doubt(self, name: str, adapter: C.Adapter, *, replaced: bool, skip_resends: bool = False) -> None:
        pending = {i.action.message_id for i, _ in self._pending_sends.values() if isinstance(i.action, C.Resend)}
        pending.update(i.action.message.id for i, replay in self._pending_sends.values()
                       if replay and isinstance(i.action, C.Send))
        for msg in self.store.in_doubt(name):
            if not skip_resends or msg.id not in pending:
                try:
                    self._probe(msg, adapter, replaced=replaced)
                except AdapterError:
                    pass  # _probe has already reported the failure

    # Adapter lifecycle and facts

    @staticmethod
    def _proc_choice(agent: C.Agent) -> C.Choice:
        """The choice the saved process runs on: during a switch, a process started after the new session was made is
        the new one (whatever step was saved last), an older one is the old CLI."""
        sw, proc = agent.switch, agent.proc
        if sw and sw.step in (C.SwitchStep.PENDING, C.SwitchStep.TESTING):
            return Engine._session_choice(agent)  # nothing new is open before OPENING
        if sw and sw.step == C.SwitchStep.HANDOVER and sw.new and proc and proc.started >= sw.new.started:
            return sw.new.choice  # the session that is writing or receiving the handover
        if (sw and sw.step == C.SwitchStep.OPENING and sw.target.backend == "codex" and sw.new and proc
                and sw.old and sw.old.session_id != sw.new.session_id and proc.stream == sw.new.session_id):
            return sw.target  # a reused Codex server can predate the switch; its stream identifies the thread
        if sw and proc and (sw.step == C.SwitchStep.CONFIRMING
                            or sw.step == C.SwitchStep.OPENING and proc.started >= sw.step_at):
            return sw.target  # OPENING saved, then the new CLI started; a crash before that leaves the old one
        return Engine._session_choice(agent)

    @staticmethod
    def _session_choice(agent: C.Agent) -> C.Choice:
        return agent.session.choice if agent.session else agent.choice

    def _agent_yaml(self, name: str) -> Path:
        snap = self.store.snapshot()
        return Path(snap.run.workspace, ".orch", "agents", name, "agent.yaml")

    def _observe_route(self, agent: C.Agent, choice: C.Choice, *, baseline: bool = False) -> None:
        env = codex_env(choice.env) if choice.backend == "codex" else {**os.environ, **choice.env}
        route = {key: value for key, value in env.items()
                 if key.lower().endswith(("_proxy", "_base_url", "_api_base"))}
        if choice.backend == "codex":
            route["provider"] = models.codex_endpoint(env)
        digest = hashlib.sha256(json.dumps([choice.backend, choice.provider, route], sort_keys=True).encode()).hexdigest()
        if agent.route_digest == digest:
            return
        if agent.route_digest and not baseline:
            self._event(C.RouteChanged(agent.id, self.clock.now(), digest, digest))
        else:
            # Older snapshots have no comparison point. A restart alone is never evidence of a new route.
            self.store.set_agent(agent.id, route_digest=digest)

    def _resolved_choice(self, name: str, choice: C.Choice) -> C.Choice:
        agent = self.store.state.snap.agents[name]
        # Clones share launch configuration without copying agent files or
        # persisting credentials. A later explicit configuration takes precedence.
        path = self._agent_yaml(name)
        if agent.config_like and (agent.mirror_group or not path.is_file()):
            path = self._agent_yaml(agent.config_like)
        data = yaml.safe_load(path.read_text(encoding="utf-8")) if path.is_file() else {}
        if data is not None and not isinstance(data, dict):
            raise ConfigError("Expected an agent configuration mapping")
        return models.resolve(choice, self.settings, data or {})

    def _spec(self, name: str, choice: C.Choice, session: Optional[C.SessionRef], run_dir: Path) -> C.AgentSpec:
        snap = self.store.snapshot()
        agent = snap.agents[name]
        resolved = self._resolved_choice(name, choice)
        options = dict(resolved.options)
        eff_pm = agent.permission_mode or (
            "bypassPermissions" if agent.role == C.Role.FIXER else snap.settings.default_permission_mode
        )
        if eff_pm:
            options = apply_permission_mode_options(resolved.backend, options, eff_pm)
        eff_cw = agent.context_window or snap.settings.context_window
        if eff_cw > 0:
            options["context_window"] = eff_cw
        if options != resolved.options:
            resolved = replace(resolved, options=options)
        connection = {}
        if (snap.file_backed and run_dir == self.run_dir and
                agent.role in (C.Role.MANAGER, C.Role.WORKER, C.Role.CRITIC, C.Role.FIXER, C.Role.ADVISOR)):
            connection = self._connection(agent, resolved.backend, session)
            resolved = replace(resolved, options={**resolved.options, "orch_mcp": connection})
        parent = (snap.run.fork_from if not session and not agent.sessions and not agent.archived_sessions
                  and not agent.mirror_group else "")
        return C.AgentSpec(name, agent.role, resolved, (session.cwd if session else "") or agent.cwd,
                           texts.system_prompt(snap, name, resolved.backend), str(run_dir), parent,
                           mcp=connection, skills=list(agent.skills))

    def _make_adapter(self, name: str, choice: C.Choice) -> C.Adapter:
        if choice.backend not in self.factories:
            raise AdapterError(f"no adapter for {choice.backend}", C.ErrorClass.MISSING_CLI)
        adapter = self.factories[choice.backend]()
        self.adapters[name] = adapter
        self.store.set_agent(name, caps=adapter.caps)
        return adapter

    def _open(self, name: str, choice: C.Choice, session: Optional[C.SessionRef], cause: str) -> bool:
        self._opening.add(name)
        try:
            try:
                spec = self._spec(name, choice, session, self.run_dir)
                agent = self.store.snapshot().agents[name]
                self._observe_route(agent, spec.choice, baseline=bool(agent.switch))
                adapter = self._make_adapter(name, choice)
                proc = adapter.start(spec, session)
            except Exception as exc:
                self._detach(name)
                self._adapter_failed(name, exc, cause)
                return False
            self.store.set_agent(name, caps=adapter.caps)
            self.store.set_proc(name, proc)
            if self.store.state.snap.file_backed:
                resolved = skills.resolve_skills_for_harness(agent.skills, target_harness=spec.choice.backend,
                                                             workspace=self.store.state.snap.run.workspace)
                self._refresh_mcp.discard(name)
                self.store.set_agent(name, skills_dirty=False,
                                     unresolved_skills=[r.requested for r in resolved if not r.resolved])
            self.store.system_prompts[name] = spec.system_prompt
            self._last_jobs[name] = self.clock.now()
            self._drain(name, adapter, flush=False)
            if self.adapters.get(name) is adapter:
                self._check_doubt(name, adapter, replaced=True)
            return self.store.snapshot().agents[name].proc is not None
        finally:
            self._opening.discard(name)

    def _stop(self, name: str) -> None:
        adapter = self.adapters.get(name)
        if adapter is not None:
            try:
                adapter.stop()
                if isinstance(adapter, OpenCodeAdapter) and self.store.snapshot().run.side_chat and not adapter.wait_stopped():
                    raise AdapterError("The private OpenCode server is still stopping")
            except Exception as exc:
                self._adapter_failed(name, exc, "stop")
                return
            self._drain(name, adapter, flush=False)
            if self.adapters.get(name) is adapter:
                self.store.set_proc(name, None)
                self._detach(name)
        self._awaiting_turn.discard(name)

    def _detach(self, name: str) -> None:
        if self._host:
            self._host.revoke_agent(name)
        self._idle_compactions.pop(name, None)
        self._refresh_mcp.discard(name)
        adapter = self.adapters.pop(name, None)
        if adapter is not None:
            try:
                adapter.detach()
            except Exception as exc:
                LOG.warning("Could not detach %s: %s", name, C.redact(str(exc)))
        self._awaiting_turn.discard(name)

    def _reconcile_lifecycle(self) -> bool:
        changed = False
        snap = self.store.snapshot()
        for agent in snap.agents.values():
            if agent.lifecycle == C.Lifecycle.DELETED:
                if agent.id in self._side_engines:
                    try:
                        self._end_side_chat(agent.id)
                        changed = True
                    except Exception as exc:
                        LOG.warning("Could not close side chat for deleted agent %s: %s", agent.id, C.redact(str(exc)))
                if self._host:
                    self._host.revoke_agent(agent.id)
            if agent.id not in self.adapters or agent.id in self._closing_workers:
                continue
            active_jobs = [j for j in snap.running_jobs(agent.id) if not j.stopped_by_user]
            if agent.stopped_by_user or (not agent.is_open and not active_jobs):
                turn = snap.turns.get(agent.id)
                if not (turn and turn.status == C.TurnStatus.RUNNING):
                    self.store.set_agent(agent.id, resume_idle=True)
                self._closing_workers.add(agent.id)
                try:
                    self._stop(agent.id)
                finally:
                    self._closing_workers.discard(agent.id)
                self._interrupted_closed_turns.discard(agent.id)
                changed = True
            elif not agent.is_open and active_jobs:
                turn = snap.turns.get(agent.id)
                adapter = self.adapters.get(agent.id)
                if (turn and turn.status == C.TurnStatus.RUNNING and turn.cli_turn_id
                        and adapter and adapter.caps.interrupts_turn
                        and (agent.id, turn.id) not in self._interrupted_closed_turns):
                    self._interrupted_closed_turns.add((agent.id, turn.id))
                    try:
                        adapter.interrupt_turn(turn.cli_turn_id)
                        changed = True
                    except Exception:
                        pass
        return changed

    def _drain(self, name: str, adapter: C.Adapter, *, catching_up: bool = False, flush: bool = True) -> bool:
        happened = False
        try:
            events = iter(adapter.events())
        except Exception as exc:
            self._adapter_failed(name, exc, "events")
            return True
        while True:
            try:
                ev = next(events)
            except StopIteration:
                break
            except Exception as exc:
                self._adapter_failed(name, exc, "events")
                return True
            if isinstance(ev, C.TurnEnded):
                meta_patch: Dict[str, Any] = {}
                if "context_usage_pct" not in ev.meta:
                    usage = getattr(adapter, "context_usage_pct", None)
                    if type(usage) in (int, float) and 0 <= usage <= 100:
                        meta_patch["context_usage_pct"] = usage
                if "context_tokens_used" not in ev.meta:
                    toks = getattr(adapter, "context_tokens_used", 0)
                    if type(toks) is int and toks > 0:
                        meta_patch["context_tokens_used"] = toks
                if "context_window" not in ev.meta:
                    cwin = getattr(adapter, "context_window", 0)
                    if type(cwin) is int and cwin > 0:
                        meta_patch["context_window"] = cwin
                if meta_patch:
                    ev = replace(ev, meta={**ev.meta, **meta_patch})
            if isinstance(ev, C.TurnEnded) and not catching_up and ev.status != C.TurnStatus.STOPPED:
                if not self.store.handled(ev.key):
                    self._check_jobs(name, adapter, ev.key)
            if isinstance(ev, (C.TurnStarted, C.TurnEnded, C.ProcessExited)):
                self._awaiting_turn.discard(name)
            if (isinstance(ev, C.ProcessExited) and self.store.handled(ev.key)
                    and self.adapters.get(name) is adapter and adapter.exited):
                # An older ledger can already contain this PID's exit while still referencing the dead CLI.
                current = self.store.snapshot().agents[name].proc
                if (current and adapter.proc and current.stream == ev.stream == adapter.proc.stream
                        and (current.pid, current.started) == (adapter.proc.pid, adapter.proc.started)):
                    uid = f"reconcile/{current.started}/{ev.uid}"
                    ev = replace(ev, uid=uid)
                    generation = 0
                    while self.store.handled(ev.key):
                        generation += 1
                        ev = replace(ev, uid=f"{uid}/{generation}")
            happened = self._event(ev, record_live=not catching_up) or happened
            if isinstance(ev, C.ToolStart) and not catching_up:
                self._maybe_steer_manager_delegation(name, ev)
            if isinstance(ev, C.TurnEnded):
                self._clear_mgr_turn_tools(name)
                if not catching_up and ev.status == C.TurnStatus.OK:
                    self._maybe_context_threshold_compact(name, ev.key)
            if isinstance(ev, C.SessionChanged) and ev.change in (C.SessionChange.COMPACTED, C.SessionChange.COMPACT_FAILED):
                self._release_compact(name, ev.key)
                idle = self._idle_compactions.pop(name, None)
                if idle and ev.change == C.SessionChange.COMPACTED and ev.session_id == idle[0]:
                    cur_snap = self.store.snapshot()
                    if cur_snap.settings.stop_idle_after > 0:
                        self._release_idle(name, idle)
            if isinstance(ev, C.ProcessExited):
                self._clear_mgr_turn_tools(name)
                agent = self.store.snapshot().agents[name]
                if agent.proc is None and self.adapters.get(name) is adapter:
                    # Release any unconsumed messages queued on the dying adapter (`arrived() is False`)
                    # BEFORE detaching it, so `sent_at` resets to 0 instead of blocking `when_idle` messages.
                    self._check_doubt(name, adapter, replaced=False)
                    self._detach(name)
                    self._release_compact(name, ev.key)
                    if self.store.snapshot().running_jobs(name):
                        self._check_jobs(name, None, ev.key)
            if self.adapters.get(name) is not adapter:
                break
            # Never send into a process while reading its missed turns during startup,
            # or into an adapter that is already shutting down (e.g. after CancelTurn).
            if flush and not isinstance(ev, C.ProcessExited) and not getattr(adapter, "stopping", False):
                happened = self._flush_sends() or happened
        return happened

    def _check_receipts(self) -> bool:
        """Apply asynchronous results, then schedule bounded probes without blocking the coordinator."""
        happened = False
        while True:
            try:
                jid, result = self._receipt_results.get_nowait()
            except Empty:
                break
            self._receipt_inflight.pop(jid, None)
            job = self.store.snapshot().jobs.get(jid)
            if job:
                self._event(C.JobReceiptChecked(job.agent, self.clock.now(), uid=f"{jid}/{result.checked_at}",
                                                job_id=jid, receipt=result))
                happened = True
        now = self.clock.now()
        # Least recently checked first: long-lived jobs cannot starve newer ones.
        jobs = sorted((j for j in self.store.snapshot().jobs.values() if j.receipt),
                      key=lambda j: j.receipt.checked_at)
        for job in jobs:
            if len(self._receipt_inflight) >= remote_jobs.MAX_CHECKS:
                break
            ref, agent = job.receipt, self.store.snapshot().agents.get(job.agent)
            if (not agent or not agent.is_open or agent.stopped_by_user or job.stopped_by_user
                    or job.state not in (C.JobState.RUNNING, C.JobState.LOST) or ref.status == "completed"
                    or job.id in self._receipt_inflight
                    or ref.checked_at and now - ref.checked_at < remote_jobs.CHECK_INTERVAL):
                continue
            if self._receipt_pool is None:
                self._receipt_pool = ThreadPoolExecutor(max_workers=remote_jobs.MAX_CHECKS,
                                                        thread_name_prefix="orch-receipt")
            results, clock = self._receipt_results, self.clock

            def probe(jid: str, expected: C.JobReceipt) -> None:
                try:
                    result = remote_jobs.check(expected, clock.now())
                except Exception as exc:
                    result = replace(expected, checked_at=clock.now(), status="unreachable",
                                     error=f"receipt probe failed ({type(exc).__name__})")
                results.put((jid, result))

            self._receipt_inflight[job.id] = self._receipt_pool.submit(probe, job.id, replace(ref))
        return happened

    def _check_jobs(self, name: str, adapter: Optional[C.Adapter], cause: str, *, recover_lost: bool = False) -> bool:
        if adapter and not adapter.caps.job_record:
            return False
        now = self.clock.now()
        self._last_jobs[name] = now
        try:
            jobs = list(adapter.jobs()) if adapter else []
        except Exception as exc:
            self._adapter_failed(name, exc, f"jobs/{cause}")
            return True
        snap = self.store.snapshot()
        sessions = [ref.session_id for ref in snap.agents[name].sessions.values() if ref.choice.backend == "claude"]
        if sessions:
            listed = {j.id for j in jobs}
            missing = [j for j in snap.jobs.values() if j.agent == name and j.id not in listed and
                       not (j.receipt and j.receipt.detached) and
                       (j.state == C.JobState.RUNNING or recover_lost and j.state == C.JobState.LOST)]
            jobs.extend(surviving_shell_jobs(sessions, missing))
        return self._event(C.JobsChecked(name, now, cause, tuple(jobs)))

    @staticmethod
    def _error(exc: Exception) -> C.ErrorClass:
        return exc.error if isinstance(exc, AdapterError) else C.ErrorClass.TRANSIENT

    def _adapter_failed(self, name: str, exc: Exception, cause: str) -> None:
        self._event(C.AgentFailed(name, self.clock.now(), cause, self._error(exc), str(exc)))

    def _restarted(self, name: str, intent: C.Intent, replay: bool) -> bool:
        """Remember the old process before stopping it so replay can recognize the replacement."""
        proc = self.store.snapshot().agents[name].proc
        identity = [proc.pid, proc.started, proc.stream] if proc else None
        path = self._effect_path("restart", intent.id)
        if replay and path.exists():
            return identity is not None and identity != json.loads(path.read_text(encoding="utf-8"))
        self._write(path, json.dumps(identity))
        return False

    def _restart(self, name: str, intent: C.Intent, replay: bool) -> None:
        agent = self.store.snapshot().agents[name]
        if not agent.is_open or agent.stopped_by_user or self._restarted(name, intent, replay):
            return
        self._stop(name)
        if self.store.snapshot().agents[name].proc is not None:
            raise AdapterError(f"could not stop {name}'s process")
        if not self._open(name, self._session_choice(agent), agent.session, intent.id):
            raise AdapterError(f"could not reopen {name}'s session")

    def _switch(self, intent: C.Intent, switch: C.Switch, replay: bool) -> bool:
        agent = self.store.snapshot().agents[switch.agent]
        current = agent.switch
        if switch.step != C.SwitchStep.FAILED:
            if current is None or current.step != switch.step or not current.target.same(switch.target):
                return True  # a later step already took effect
            switch = current
        if switch.step == C.SwitchStep.TESTING:
            return self._smoke(intent, agent.id, switch.target)
        if not agent.is_open or agent.stopped_by_user:
            return True
        recovering = replay or intent.id.startswith("OrchStarted/")
        if (switch.step == C.SwitchStep.OPENING and switch.new and recovering
                and self._check_switch_session(intent, agent, switch)):
            return True
        if switch.step == C.SwitchStep.OPENING and not self._restarted(agent.id, intent, replay):
            self._stop(agent.id)
            if self.store.snapshot().agents[agent.id].proc is None:
                # Reuse the conversation, not the model it used last time.
                self._open(agent.id, switch.target, switch.new, intent.id)
        elif switch.step == C.SwitchStep.FAILED and switch.old:
            if agent.proc and switch.first_message and not self._restarted(agent.id, intent, replay):
                self._stop(agent.id)  # failed after opening the target; put the old session and route back
            if self.store.snapshot().agents[agent.id].proc is None:
                self._open(agent.id, switch.old.choice, switch.old, intent.id)
        return True

    def _check_switch_session(self, intent: C.Intent, agent: C.Agent, sw: C.Switch) -> bool:
        adapter = self.adapters.get(agent.id)
        if not agent.proc or not sw.new or agent.proc.stream != sw.new.session_id:
            return False
        if isinstance(adapter, CodexAdapter) and sw.target.backend == "codex" and adapter.thread_id == sw.new.session_id:
            session, model, answered = adapter.check_session(sw.first_message, sw.target)
        elif (isinstance(adapter, OpenCodeAdapter) and sw.target.backend == "opencode"
              and sw.step == C.SwitchStep.OPENING and adapter.sid == sw.new.session_id):
            session, model, answered = adapter.sid, adapter.session_model(sw.target), False
        else:
            return False
        if session != sw.new.session_id or not model or not models.same_model(sw.target, model):
            return False
        self._event(C.SwitchSessionChecked(agent.id, intent.created, intent.id, session, model, answered,
                                           sw.created, sw.first_message))
        return True

    def _refresh(self, intent: C.Intent, action: C.RefreshSession, replay: bool) -> None:
        snap = self.store.snapshot()
        agent = snap.agents[action.agent]
        if not agent.is_open or agent.stopped_by_user or not snap.settled(agent.id):
            return
        if action.mode == "compact" and self._start_compact(agent, intent):
            return
        if not self._restarted(agent.id, intent, replay):
            self._stop(agent.id)
            if self.store.snapshot().agents[agent.id].proc is not None:
                return
            if not self._open(agent.id, self._session_choice(agent), None, intent.id):
                return
        if agent.role == C.Role.MANAGER:  # a critic or worker gets its next message from its lead, not this
            ev = C.EngineEvent(agent.id, intent.created, intent.id)
            message = C.Message(C.new_id("engine", ev), recipient=agent.id, text=C.TextRef(C.TextKey.SESSION_FRESH))
            self._perform(self.store.act(intent.id, [C.Send(message)]))

    def _pending_compacts(self):
        snap = self.store.snapshot()
        for a in snap.agents.values():
            if not a.compact_pending or (a.proc and snap.compact_unavailable(a.id)):
                continue
            # Reserve the head slot before any next-turn message can be sent.
            self.store.set_agent(a.id, compact_pending=False, compact_request="")
            if a.session and a.proc and a.caps.compacts and not a.switch:
                self._event(C.CompactWorker(a.id, self.clock.now(), f"queued-compact/{a.compact_request}"))

    def _idle_safe(self, snap, a):
        return (a.is_open and a.proc and a.id in self.adapters and a.session and a.session.session_id
                and a.session.confirmed and not a.stopped_by_user and not a.holds and not a.retry
                and not a.failed_why and not a.switch and not a.compact_pending and a.id not in snap.terminals
                and a.id not in self._awaiting_turn and snap.settled(a.id) and not snap.open_jobs(a.id)
                and not snap.waiting_for(a.id) and self._commands.empty()
                and not any(m.recipient == a.id and m.open for m in snap.messages.values()))

    _MGR_COORD_TOOLS = frozenset({
        "call_mcp_tool", "update_steps", "send_message", "upsert_assignment",
        "propose_rubric", "ask", "select_mirror_winner",
    })
    _MGR_HANDS_ON_TOOLS = frozenset({
        "edit_file", "write_file", "run_command", "bash", "edit", "write",
        "notebookedit", "multi_edit", "multiedit", "replace_file_content",
        "multi_replace_file_content", "write_to_file", "exec_command",
        "shell", "run_shell_command",
    })
    _MGR_BOARD_MARKERS = (
        "/.orch/", "\\.orch\\", "milestones.md", "task-board.md", "golden.md", "goal.md",
    )

    def _clear_mgr_turn_tools(self, name: str) -> None:
        if not self._mgr_turn_tools:
            return
        suffix = f"-{name}"
        for tid in [k for k in self._mgr_turn_tools if k.endswith(suffix)]:
            self._mgr_turn_tools.pop(tid, None)

    @classmethod
    def _classify_manager_tool(cls, ev: C.ToolStart) -> Tuple[bool, bool]:
        """Return (count_as_non_coord, count_as_hands_on) for a manager ToolStart."""
        raw_call = (ev.call or "").strip()
        first_line = raw_call.splitlines()[0].strip() if raw_call else ""
        tool_name = first_line.lower()
        label_low = (ev.label or "").strip().lower()
        if not tool_name:
            tool_name = label_low.split()[0] if label_low else ""
        if tool_name in cls._MGR_COORD_TOOLS or tool_name.startswith("mcp__orch__"):
            return False, False
        if tool_name in cls._MGR_HANDS_ON_TOOLS:
            # Allow board/plan file edits without counting them as hands-on coding.
            if tool_name not in ("run_command", "bash", "exec_command", "shell", "run_shell_command"):
                call_low = raw_call.lower()
                if any(m in call_low for m in cls._MGR_BOARD_MARKERS):
                    return False, False
            return True, True
        return True, False

    def _maybe_steer_manager_delegation(self, name: str, ev: C.ToolStart) -> None:
        """Steer the manager once per turn when it runs heavy hands-on tools while workers are idle."""
        snap = self.store.snapshot()
        a = snap.agents.get(name)
        if (a is None or a.role != C.Role.MANAGER or not a.is_open or not a.proc
                or not (a.caps.inserts_while_writing or a.caps.sends_while_writing)):
            return
        t = snap.turns.get(name)
        if t is None or t.status != C.TurnStatus.RUNNING:
            return
        if any(m.discussion_chat for m in snap.messages.values() if m.reply_turn == t.id):
            return
        count_tool, is_hands_on = self._classify_manager_tool(ev)
        if not count_tool:
            return
        total, hands_on, steered = self._mgr_turn_tools.get(t.id, (0, 0, False))
        total += 1
        if is_hands_on:
            hands_on += 1
        self._mgr_turn_tools[t.id] = (total, hands_on, steered)
        if steered:
            return
        max_tools = int(self.settings.get("manager_max_tools_before_steer", 8) or 8)
        max_hands_on = int(self.settings.get("manager_max_hands_on_before_steer", 2) or 2)
        if total <= max_tools and hands_on <= max_hands_on:
            return
        idle_workers = [
            w for w in snap.by_role(C.Role.WORKER)
            if (w.is_open and not w.stopped_by_user and not w.failed_why
                and w.status == C.AgentStatus.IDLE
                and not ((wt := snap.turns.get(w.id)) and wt.status == C.TurnStatus.RUNNING)
                and not snap.running_jobs(w.id)
                and not snap.waiting_for(w.id))
        ]
        if not idle_workers:
            return
        self._mgr_turn_tools[t.id] = (total, hands_on, True)
        worker_list = ", ".join(w.id for w in idle_workers)
        body = (
            f"Delegation reminder: you have run {total} tool calls ({hands_on} hands-on edit/shell) "
            f"in this turn while idle workers are available ({worker_list}). "
            "Stop doing hands-on coding, editing, searching, or shell work yourself and delegate tasks "
            "via send_message (with critic review where appropriate)."
        )
        cause = f"mgr-delegate/{t.id}"
        if self.store.handled(cause):
            return
        eng_ev = C.EngineEvent(a.id, self.clock.now(), cause)
        msg = C.Message(
            C.new_id("engine", eng_ev),
            sender=C.ORCH,
            recipient=a.id,
            body=body,
            needs_answer=False,
            trigger=C.Trigger.ORCH,
            when_idle=False,
            delivery_target="steer",
        )
        self._perform(self.store.act(cause, [C.Send(msg)]))

    def _maybe_context_threshold_compact(self, name: str, turn_key: str) -> None:
        """Context-Threshold Auto-Compact: immediately compact at turn boundary when context_usage_pct >= threshold."""
        snap = self.store.snapshot()
        thresh = int(getattr(snap.settings, "context_compact_threshold_pct", 0) or 0)
        if thresh <= 0:
            return
        a = snap.agents.get(name)
        if (a is None or not a.is_open or not a.proc or not a.session or not a.caps.compacts
                or a.compact_pending or a.switch or snap.compact_unavailable(name)
                or self._effect_path("compact", name).exists()):
            return
        if (a.context_usage_pct or 0) < thresh:
            return
        cmd = C.CompactWorker(name, self.clock.now(), f"ctx-compact/{name}/{turn_key}")
        if not self.store.handled(cmd.key):
            self._event(cmd)

    def _idle_tick(self, snap, a, now):
        since = max([a.idle_since] + [j.ended for j in snap.jobs.values() if j.agent == a.id])
        if not since or not self._idle_safe(snap, a) or self._effect_path("compact", a.id).exists():
            return
        idle_s = now - since
        idle_compact_after = float(snap.settings.idle_compact_after or 0.0)
        stop_idle_after = float(getattr(snap.settings, "stop_idle_after", 0.0) or 0.0)
        idle_compact_enabled = idle_compact_after > 0
        stop_enabled = stop_idle_after > 0
        # Non-conflict guarantee: when both idle compact and idle stop are enabled, effective stop delay >= idle compact delay.
        eff_stop_after = max(stop_idle_after, idle_compact_after) if (stop_enabled and idle_compact_enabled) else stop_idle_after
        fence = (a.session.session_id, self._input_generation, a.proc.stream, a.idle_since)
        compact_key = f"idle-compact/{a.id}/{a.session.session_id}/{since}"
        compact_due = (
            idle_compact_enabled
            and idle_s >= idle_compact_after
            and (a.context_usage_pct or 0) > snap.settings.auto_compact_threshold_pct
            and a.caps.compacts
            and not self.store.handled(compact_key)
        )
        if compact_due and a.id not in self._idle_compactions:
            cmd = C.CompactWorker(a.id, now, compact_key)
            self._idle_compactions[a.id] = fence
            self._event(cmd)
            if not self._effect_path("compact", a.id).exists():
                self._idle_compactions.pop(a.id, None)
            return
        if stop_enabled and idle_s >= eff_stop_after and a.id not in self._idle_compactions and not a.compact_pending:
            self._release_idle(a.id, fence)

    def _release_idle(self, name, fence):
        def safe():
            snap = self.store.snapshot()
            a = snap.agents[name]
            return self._idle_safe(snap, a) and fence == (
                a.session.session_id, self._input_generation, a.proc.stream, a.idle_since)

        if not safe():
            return
        try:
            # Adapters with native checkpoint support may veto release. All
            # sessions must also be durably recorded before stopping the CLI.
            save = getattr(self.adapters[name], "save_session", None)
            if save and save() is False:
                return
            self.store.sync_boards()
        except Exception:
            LOG.warning("Could not save %s. Keeping its process open.", name)
            return
        if safe():
            self.store.set_agent(name, resume_idle=True)
            self._stop(name)

    def _check_auto_update(self, snap: C.Snapshot, now: float) -> None:
        if not getattr(snap.settings, "auto_update", False) or self.update_requested:
            return
        if self._last_auto_update_check and (now - self._last_auto_update_check) < 1800.0:
            return
        # Only check at a safe idle/paused point: no running turns and no running jobs.
        if any(t.ended == 0.0 for t in snap.turns.values()):
            return
        if any(j.state == C.JobState.RUNNING for j in snap.jobs.values()):
            return
        self._last_auto_update_check = now
        try:
            from .. import update as orch_update
            status = "paused" if snap.paused else "awaiting_approval"
            res = orch_update.check(status)
            if res.get("update") is True:
                self.update_requested = True
                orch_update.write_status(self.run_dir, {"state": "requested", "message": "auto-update requested"})
        except Exception:
            LOG.debug("auto-update check skipped", exc_info=True)

    def _compact_idle(self, now: float) -> None:
        snap = self.store.snapshot()
        self._check_auto_update(snap, now)
        for a in snap.agents.values():
            if snap.file_backed:
                self._idle_tick(snap, a, now)
                continue
            since = max([a.idle_since] + [j.ended for j in snap.jobs.values() if j.agent == a.id])
            if not since or now - since < 29 * 60 or not a.session or a.session.compacted_at:
                continue
            if snap.compact_unavailable(a.id) or snap.waiting_for(a.id):
                continue
            cmd = C.CompactWorker(a.id, now, f"idle-compact/{a.id}/{a.session.session_id}/{since}")
            if not self.store.handled(cmd.key):
                self._event(cmd)

    def _start_compact(self, agent: C.Agent, intent: C.Intent) -> bool:
        adapter = self.adapters.get(agent.id)
        if not (agent.proc and adapter and adapter.caps.compacts):
            return False
        path = self._effect_path("compact", agent.id)
        in_progress = path.exists()
        if not in_progress:
            self._write(path, str(self.clock.now()))
        self.store.act(f"{intent.id}/hold", [C.HoldAgent(agent.id, C.HoldReason.TURN)])
        try:
            if in_progress or adapter.compact():
                return True
        except (AdapterError, OSError, ValueError):
            self._release_compact(agent.id, intent.id)
            raise
        self._release_compact(agent.id, intent.id)
        return False

    def _release_compact(self, name: str, cause: str) -> None:
        path = self._effect_path("compact", name)
        snap = self.store.snapshot()
        agent = snap.agents.get(name)
        has_hold = bool(agent and C.HoldReason.TURN in agent.holds)
        if path.exists() or has_hold:
            if has_hold:
                self._perform(self.store.act(f"{cause}/compact-release", [C.ReleaseAgent(name, C.HoldReason.TURN)]))
            path.unlink(missing_ok=True)

    def _drop_stale_session_messages(self) -> None:
        """Reclaim WAITING messages bound to an obsolete session_key/session_id after a model switch."""
        snap = self.store.snapshot()
        stale_ids: List[str] = []
        for m in snap.messages.values():
            if m.status != C.MessageStatus.WAITING or m.drop is not None or m.sent_at or m.attempts:
                continue
            if not m.target_session_key and not m.target_session_id:
                continue
            a = snap.agents.get(m.recipient)
            if a is None or not a.is_open or a.switch is not None:
                continue
            key_mismatch = bool(m.target_session_key and a.session_key and m.target_session_key != a.session_key)
            sid_mismatch = bool(
                m.target_session_id and a.session and a.session.confirmed
                and m.target_session_id != a.session.session_id
            )
            if key_mismatch or sid_mismatch:
                stale_ids.append(m.id)
        for mid in stale_ids:
            cause = f"stale-session/{mid}"
            if not self.store.handled(cause):
                self._perform(self.store.act(cause, [C.Drop(mid, C.DropReason.NOT_NEEDED)]))

    def _expire_compacts(self, now: float) -> None:
        snap = self.store.snapshot()
        for agent in snap.agents.values():
            if C.HoldReason.TURN in agent.holds:
                path = self._effect_path("compact", agent.id)
                expired = not path.exists() or agent.proc is None
                if not expired:
                    try:
                        started = float(path.read_text(encoding="utf-8").strip())
                    except (OSError, ValueError):
                        expired = True
                    else:
                        expired = now - started >= snap.settings.compact_wait
                if expired:
                    self._idle_compactions.pop(agent.id, None)
                    self._release_compact(agent.id, f"compact-timeout/{now}")

    def _smoke(self, intent: C.Intent, name: str, choice: C.Choice) -> bool:
        if intent.id in self._smokes:
            return False
        self._smokes.add(intent.id)
        results, stop = self._smoked, self._smoke_stop
        deadline = time.monotonic() + models.SMOKE_WAIT

        def wait(seconds: float) -> None:
            if stop.wait(seconds) or time.monotonic() >= deadline:
                raise AdapterError("smoke test stopped or timed out")

        def test() -> None:
            try:
                # Probe streams are transient. Open descriptors on an NFS run directory
                # can keep .nfs files alive during cleanup and mask a successful reply.
                with TemporaryDirectory(prefix="orch-smoke-") as folder:
                    spec = self._spec(name, choice, None, Path(folder))
                    if spec.choice.backend not in self.factories:
                        raise AdapterError(f"no adapter for {spec.choice.backend}", C.ErrorClass.MISSING_CLI)
                    adapter = self.factories[spec.choice.backend]()
                    result = models.smoke_test(adapter, spec, self.clock, wait)
            except Exception as exc:
                result = C.SmokeResult(name, intent.created, choice=choice, why=str(exc), error=self._error(exc))
            repair = intent.action.repair_id if isinstance(intent.action, C.SmokeTest) else ""
            switch = intent.action.switch if isinstance(intent.action, (C.StartSwitch, C.AdvanceSwitch)) else None
            results.put((intent, replace(result, at=intent.created, uid=intent.id, repair_id=repair,
                                         switch_probe=switch.probe_key if switch else "")))

        threading.Thread(target=test, name=f"orch-smoke-{name}", daemon=True).start()
        return False

    # The audit (AUD): one auditor process per audit, in a thread of its own; the record comes back through step()

    def _audit(self, snap: C.Snapshot) -> str:
        """Start an audit; "" when started, else why not."""
        from . import audit
        if snap.run.audit_running:
            return "an audit is already running"
        agent = next(iter(snap.by_role(C.Role.AUDITOR)), None) or next(iter(snap.by_role(C.Role.CRITIC)), None)
        if agent is None:
            return "no auditor and no critic to take its settings from"
        choice = agent.choice
        if choice.backend not in self.factories:
            return f"no adapter for {choice.backend}"
        path = self._agent_yaml(agent.id)
        data = yaml.safe_load(path.read_text(encoding="utf-8")) if path.is_file() else {}
        prompt = (texts.PROMPTS / "auditor.md").read_text(encoding="utf-8")
        spec = C.AgentSpec("auditor", C.Role.AUDITOR, models.resolve(choice, self.settings, data or {}),
                           str(self.run_dir / "audits"), prompt, str(self.run_dir))
        messages, _ = self.store.messages(limit=0)
        adapter = self.factories[choice.backend]()
        self.store.configure(run=replace(snap.run, audit_running=True))
        self._audit_rounds, self._audit_final = snap.rounds, snap.finished
        done, stop = self._audited, self._audit_stop
        points = int(self.settings.get("audit_points", audit.POINTS) or audit.POINTS)

        def work() -> None:
            try:
                record = audit.run_audit(self.run_dir, snap, messages, adapter, spec, stop=stop.is_set, points=points)
            except Exception as exc:
                LOG.exception("audit failed")
                record = {"status": "error", "reply": f"{type(exc).__name__}: {exc}"}
            done.put(record)

        (self.run_dir / "audits").mkdir(parents=True, exist_ok=True)
        threading.Thread(target=work, name="orch-audit", daemon=True).start()
        return ""

    def _auto_audit(self) -> None:
        """Every `audit_every` rounds, and once more when the run is finished (0: only when asked)."""
        every = int(self.settings.get("audit_every", 0) or 0)
        snap = self.store.snapshot()
        if every <= 0 or snap.run.audit_running:
            return
        if self._audit_rounds is None:
            from . import audit
            last = max(audit.records(self.run_dir), key=lambda r: int(r.get("rounds_at") or 0), default={})
            self._audit_rounds, self._audit_final = int(last.get("rounds_at") or 0), bool(last.get("finished"))
        new = snap.rounds - self._audit_rounds
        # once when the run finishes; what happens after that (a switch, a chat) waits for a full stretch
        if new >= every or (snap.finished and new > 0 and not self._audit_final):
            why = self._audit(snap)
            if why:
                LOG.info("automatic audit not started: %s", why)
                self._audit_rounds = snap.rounds  # not again before the next stretch

    def _audit_done(self, record: Optional[Dict[str, Any]]) -> None:
        run = self.store.snapshot().run
        if run.audit_running:
            self.store.configure(run=replace(run, audit_running=False))
        if record is not None:
            LOG.info("audit ended: %s", record.get("status"))

    def _open_terminal(self, action: C.OpenTerminal) -> None:
        terminal = action.terminal
        agent = self.store.snapshot().agents[terminal.agent]
        if not terminal.shared:
            self._stop(agent.id)
        if agent.session is None:
            raise ValueError(f"{agent.id} has no saved session")
        choice = agent.session.choice
        adapter = self.adapters.get(agent.id) or self.factories[choice.backend]()
        spec = self._spec(agent.id, choice, agent.session, self.run_dir)
        info = {"command": adapter.terminal_command(spec, agent.session)}
        self._write(self._effect_path("terminal", agent.id), json.dumps(C.to_dict(terminal)))
        self._write(self._effect_path("command", action.command_id), json.dumps(info))

    def _close_terminal(self, intent: C.Intent, name: str) -> None:
        agent = self.store.snapshot().agents[name]
        path = self._effect_path("terminal", name)
        terminal = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
        event = C.TerminalRead(name, intent.created, intent.id)
        if not self.store.handled(event.key) and agent.session:
            if not terminal.get("shared") and agent.proc is None:
                if not self._open(name, agent.session.choice, agent.session, intent.id):
                    raise AdapterError(f"could not reopen {name}'s session")
            adapter = self.adapters.get(name)
            if adapter and terminal:
                said = adapter.transcript(agent.session, terminal["opened"])
                if said is not None:
                    if terminal.get("shared"):
                        said = [line for line in said if line.by == C.USER]
                    event = replace(event, said=tuple(said), opened=terminal["opened"])
        self._event(event)
        path.unlink(missing_ok=True)

    def _decision(self, intent: C.Intent, action: C.RecordDecision) -> None:
        run = self.store.snapshot().run
        if not run.decisions_path:
            return
        path = Path(run.workspace, run.decisions_path)
        marker = f"<!-- orch:{hashlib.sha256(intent.id.encode()).hexdigest()} -->"
        old = path.read_text(encoding="utf-8") if path.exists() else ""
        if marker not in old:
            self._write(path, f"{old}\n{marker}\n- {action.by} ({action.source}): {action.text}\n")

    def _effect_path(self, kind: str, key: str) -> Path:
        return self.run_dir / "engine" / kind / hashlib.sha256(key.encode()).hexdigest()

    @staticmethod
    def _write(path: Path, text: str) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        with NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as f:
            temp = Path(f.name)
            try:
                f.write(text)
                f.flush()
                os.fsync(f.fileno())
                os.replace(temp, path)
            finally:
                temp.unlink(missing_ok=True)


def _pid_alive(pid: Any) -> bool:
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def _state_live_outputs(run_dir: Path) -> set[str]:
    """Read live proc.output_file paths from state.json for CLIs whose PID is still running."""
    try:
        data = json.loads((Path(run_dir) / "state.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return set()
    agents = (((data or {}).get("runtime") or {}).get("snap") or {}).get("agents") or {}
    out: set[str] = set()
    for a in agents.values():
        proc = (a or {}).get("proc") if isinstance(a, dict) else None
        if isinstance(proc, dict) and proc.get("output_file") and _pid_alive(proc.get("pid")):
            out.add(os.path.abspath(str(proc["output_file"])))
    return out


def archive_cli_streams(run_dir: Path, keep_s: float, active_files: Optional[Iterable[str]] = None) -> int:
    """cli/<agent>/out-N.jsonl and err-N.txt of starts whose last write is older than keep_s go to
    cli/<agent>/archive/ as .gz. The file of a CLI that still runs stays: active_files / state.json, pid.json,
    and plain-text pid files (used by agy) protect live streams. The next start numbers its files by counting
    out-*.jsonl in the agent's folder, so the old ones must leave it. Returns how many went."""
    cutoff = time.time() - keep_s
    root = Path(run_dir) / "cli"
    protected = (
        {os.path.abspath(str(p)) for p in active_files if p}
        if active_files is not None
        else _state_live_outputs(run_dir)
    )
    done = 0
    for folder in sorted(p for p in root.glob("*") if p.is_dir()) if root.is_dir() else []:
        try:
            meta = json.loads((folder / "pid.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            meta = {}
        alive = _pid_alive(meta.get("pid"))
        current = os.path.basename(str(meta.get("out") or ""))
        outs = sorted(folder.glob("out-*.jsonl"))
        # Fallback for adapters (e.g. agy) that write a plain-text `pid` file instead of `pid.json`.
        if not alive and outs and not any(os.path.abspath(str(o)) in protected for o in outs):
            try:
                first_line = (folder / "pid").read_text(encoding="utf-8").splitlines()[0].strip()
                if _pid_alive(int(first_line)):
                    alive = True
                    current = max(outs, key=lambda p: p.stat().st_mtime).name
            except (OSError, ValueError, IndexError):
                pass
        for out in outs:
            try:
                if (
                    out.stat().st_mtime >= cutoff
                    or os.path.abspath(str(out)) in protected
                    or (alive and out.name == current)
                ):
                    continue
                (folder / "archive").mkdir(exist_ok=True)
                err = folder / (out.name.replace("out-", "err-", 1)[:-len(".jsonl")] + ".txt")
                for src in (out, err):
                    if src.is_file():
                        with src.open("rb") as f, gzip.open(folder / "archive" / (src.name + ".gz"), "wb") as z:
                            shutil.copyfileobj(f, z)
                        src.unlink()
                done += 1
            except OSError as exc:
                LOG.debug("Could not archive %s: %s", out, exc)
    return done
