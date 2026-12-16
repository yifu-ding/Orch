"""Run the runtime's event loop and perform the store's durable intents."""
from __future__ import annotations

import gzip
import hashlib
import json
import logging
import os
import re
import shutil
import threading
import time
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import replace
from importlib import import_module
from pathlib import Path
from queue import Empty, SimpleQueue
from tempfile import NamedTemporaryFile, TemporaryDirectory
from typing import Any, Callable, Dict, Iterable, Optional, Sequence, Union

import yaml

from ..config import ConfigError, project_settings, settings_path
from ..recorder import agent_lock
from . import contracts as C
from . import recovery, routing, golden, labels, milestones, models, reminders, texts
from . import remote_jobs, efforts, connections, connection_probe
from .adapters.base import AdapterError, ProcessNotRunning, SteerRejected
from .adapters.agy import AgyAdapter
from .adapters.claude import surviving_shell_jobs
from .adapters.codex import CodexAdapter, codex_env
from .adapters.opencode import OpenCodeAdapter
from .store import Store, StoreError, append_reply, read_reply

LOG = logging.getLogger(__name__)


class Engine:
    CLI_STREAM_KEEP_S = 86400  # a CLI's output is compressed once it is this old and its CLI is gone

    def __init__(self, run_dir, clock: C.Clock, adapters: Dict[str, Callable[[], C.Adapter]],
                 settings: Dict[str, Any], modules: Optional[Iterable[C.Module]] = None):
        self.run_dir, self.clock = Path(run_dir), clock
        self.factories, self.settings = adapters, settings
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
        self._connection_slots = threading.BoundedSemaphore(3)
        self._effort_slots = threading.BoundedSemaphore(3)
        self._effort_jobs: Dict[str, Dict[str, Any]] = {}
        self._effort_job_models: Dict[str, str] = {}
        self._connection_jobs: Dict[str, Dict[str, Any]] = {}
        self._connection_job_models: Dict[str, str] = {}
        self._pending_sends = {}
        self._attempted = set()
        self._awaiting_turn = set()
        self._last_jobs = {}
        self._receipt_results: SimpleQueue = SimpleQueue()
        self._receipt_inflight = {}
        self._receipt_pool: Optional[ThreadPoolExecutor] = None
        self._closing_workers = set()
        self._opening = set()
        self._status_markdown = None
        self._starting = True
        self._closed = True
        self._stop_requested = False
        self.update_requested = False  # UpdateOrch: the CLI takes in the new code and restarts; agents carry on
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
            if saved.run.side_chat:
                if side_role is not None and saved.run.side_role != side_role:
                    self.store.configure(run=replace(saved.run, side_role=side_role))
            elif snap_or_none is None and goal.strip() and not saved.run.goal.strip() and not saved.milestones:
                self.store.configure(run=replace(saved.run, goal=goal.strip()))
            self._starting, self._closed, self._stop_requested = True, False, False
            self._smoked = SimpleQueue()
            self._smoke_stop = threading.Event()
            self._smokes.clear()
            self._awaiting_turn.clear()
            self._pending_sends.clear()
            self._attempted.clear()
            self._last_jobs.clear()
            self._receipt_results = SimpleQueue()
            self._receipt_inflight.clear()
            self._last_tick = self.clock.now()
            try:
                self._recover()
                if snap_or_none is None:
                    self._refresh_agent_choices()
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

    def _refresh_agent_choices(self) -> None:
        """Read configured main and backup choices without switching the active sessions."""
        snap = self.store.snapshot()
        if not snap.run.workspace or not self.settings.get("models"):
            return
        for agent in snap.agents.values():
            path = self._agent_yaml(agent.id)
            if not path.is_file():
                continue
            try:
                data = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
                if not isinstance(data, dict):
                    raise ConfigError("Expected an agent configuration mapping")
                choices = models.choices(self.settings, data)
            except (OSError, ValueError, ConfigError, yaml.YAMLError) as exc:
                LOG.warning("Could not reload model choices for %s: %s", agent.id, type(exc).__name__)
                continue
            if C.to_dict(choices) != C.to_dict(agent.choices):
                self.store.set_agent(agent.id, choices=choices)

    def _reload_model_settings(self) -> Dict[str, Any]:
        """Validate the new files before publishing any changes to the live model list."""
        snap = self.store.snapshot()
        project = Path(snap.run.workspace) / ".orch"
        if snap.run.side_chat or not snap.run.workspace or settings_path(project) is None:
            return {"ok": False, "shown": "Model reload requires a project settings file."}
        try:
            raw = project_settings(project)
            settings = {**self.settings, "models": raw.get("models")}
            catalog = self._effort_catalog(settings, {})
            current_models, next_models = models.catalog_choices(self.settings), models.catalog_choices(settings)
            choices = {}
            for agent in snap.agents.values():
                if agent.lifecycle == C.Lifecycle.DELETED:
                    continue
                # A running or pending choice must still be resolvable when its CLI reconnects.
                active = (agent.choice, agent.queued_model, agent.switch.target if agent.switch else None)
                for choice in active:
                    if not choice or choice.model_id not in current_models:
                        continue
                    old, new = current_models[choice.model_id], next_models.get(choice.model_id)
                    if (not new or (old.model, old.session_key) != (new.model, new.session_key)):
                        raise ConfigError(f"{agent.id} is using or switching to {choice.model_id}. "
                                          "Switch to another model before removing it or changing its route.")
                path = self._agent_yaml(agent.id)
                if path.is_file():
                    data = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
                    if not isinstance(data, dict):
                        raise ConfigError(f"{agent.id}: expected an agent configuration mapping")
                    choices[agent.id] = models.choices(settings, data)
            modules = [import_module(f".{module.name}", __package__).module(settings)
                       if module.name in ("models", "workers") else module for module in self.modules]
        except yaml.YAMLError as exc:
            mark = getattr(exc, "problem_mark", None)
            where = f" at line {mark.line + 1}" if mark else ""
            return {"ok": False, "shown": f"Invalid YAML{where}. The existing models are still in use."}
        except ConfigError as exc:
            return {"ok": False, "shown": C.redact(str(exc))}
        except (OSError, ValueError, TypeError) as exc:
            return {"ok": False, "shown": f"Model settings could not be loaded ({type(exc).__name__})."}
        self.store.configure_models(catalog, choices)
        self.settings, self.modules = settings, modules
        self._fill_catalog(publish=False)
        return {"ok": True, "shown": f"Reloaded {len(catalog)} project models."}

    def _backup_choice(self, agent: str, model_id: str, effort: str) -> C.Choice:
        snap = self.store.snapshot()
        a = snap.agents.get(agent)
        if a is None or not a.is_open:
            raise ConfigError("This agent is no longer open.")
        if not model_id or model_id not in models.catalog_choices(self.settings):
            raise ConfigError("Choose a listed model.")
        choice = models.module(self.settings).target(snap, a, C.ChooseModel(
            agent, self.clock.now(), model_id=model_id, effort=effort))
        if choice is None:
            raise ConfigError("Choose a listed model and a supported effort.")
        return choice

    def _save_backups(self, cmd: C.SaveBackups) -> Dict[str, Any]:
        try:
            path = self._agent_yaml(cmd.agent)
            text = path.read_text(encoding="utf-8")
            current = models.choices(self.settings, yaml.safe_load(text) or {})
            base = [{"model_id": c.model_id, "effort": c.effort} for c in current[1:]]
            if base != cmd.base:
                raise ConfigError("Backups changed. Reopen the model window before saving.")
            if len(cmd.backups) > 30:
                raise ConfigError("Use at most 30 backup models.")
            entries = []
            for item in cmd.backups:
                c = self._backup_choice(cmd.agent, item.get("model_id", ""), item.get("effort", ""))
                if c.model_id in {b["model_id"] for b in entries}:
                    raise ConfigError("Each backup model can only appear once.")
                entries.append({"model_id": c.model_id, "effort": c.effort})
            updated = models.with_backups(text, entries)
            choices = models.choices(self.settings, yaml.safe_load(updated) or {})
            self._write(path, updated)
            self.store.set_agent(cmd.agent, choices=choices)
            return {"ok": True, "shown": "Backups saved.", "data": {"backups": entries}}
        except (OSError, ConfigError, ValueError, TypeError, AttributeError, yaml.YAMLError) as exc:
            return {"ok": False, "shown": C.redact(str(exc))}

    def _copy_backups(self, cmd: C.CopyBackups) -> Dict[str, Any]:
        try:
            with self._lock:
                snap = self.store.snapshot()
                source = snap.agents.get(cmd.agent)
                if source is None or source.lifecycle == C.Lifecycle.DELETED:
                    raise ConfigError("The source agent is no longer available.")
                if (not cmd.targets or len(cmd.targets) != len(set(cmd.targets)) or cmd.agent in cmd.targets
                        or len(cmd.targets) > len(snap.agents)):
                    raise ConfigError("Choose other agents to apply the backups to.")
                if len(cmd.backups) > 30:
                    raise ConfigError("Use at most 30 backup models.")
                prepared, choices = [], {}
                module = models.module(self.settings)
                for aid in cmd.targets:
                    target = snap.agents.get(aid)
                    if target is None or target.lifecycle == C.Lifecycle.DELETED:
                        raise ConfigError("A selected agent is no longer available.")
                    path = self._agent_yaml(aid)
                    text = path.read_text(encoding="utf-8")
                    current = models.choices(self.settings, yaml.safe_load(text) or {})
                    base = [{"model_id": c.model_id, "effort": c.effort} for c in current[1:]]
                    if aid not in cmd.bases or base != cmd.bases[aid]:
                        raise ConfigError(f"Backups changed for {aid}. Reopen the model window before applying.")
                    entries = []
                    for item in cmd.backups:
                        mid, effort = item.get("model_id", ""), item.get("effort", "")
                        choice = module.target(snap, target, C.ChooseModel(aid, self.clock.now(), model_id=mid, effort=effort)) if mid else None
                        if choice is None or mid in {c["model_id"] for c in entries}:
                            raise ConfigError("Choose unique listed backup models and accepted effort levels.")
                        entries.append({"model_id": mid, "effort": effort})
                    updated = models.with_backups(text, entries)
                    choices[aid] = models.choices(self.settings, yaml.safe_load(updated) or {})
                    prepared.append((path, text, updated))
                written = []
                try:
                    for path, before, after in prepared:
                        self._write(path, after)
                        written.append((path, before))
                    self.store.configure_models(snap.catalog, choices)
                except Exception:
                    for path, before in reversed(written):
                        self._write(path, before)
                    raise
                return {"ok": True, "shown": f"Backups applied to {len(cmd.targets)} agents.",
                        "data": {"targets": cmd.targets, "backups": cmd.backups}}
        except (OSError, ConfigError, ValueError, TypeError, AttributeError, yaml.YAMLError) as exc:
            return {"ok": False, "shown": C.redact(str(exc))}

    def test_model_connection(self, cmd: C.TestModelConnection) -> Dict[str, Any]:
        """Run a short probe outside the event loop and outside the agent's active session."""
        if not self._connection_slots.acquire(blocking=False):
            return {"ok": False, "shown": "Three connection tests are already running. Try again shortly."}
        try:
            with TemporaryDirectory(prefix="connection-", dir=self.run_dir) as folder:
                with self._lock:
                    choice = self._backup_choice(cmd.agent, cmd.model_id, cmd.effort)
                    spec = self._spec(cmd.agent, choice, None, Path(folder))
                    spec = C.AgentSpec(spec.agent, spec.role, spec.choice, spec.cwd,
                                       "Reply with OK. Do not use tools.", spec.run_dir)
                    factory = self.factories.get(choice.backend)
                if factory is None:
                    raise ConfigError(f"No adapter for {choice.backend}.")
                result = connection_probe.run(spec, self._smoke_stop)
                shown = "Connection successful." if result.ok else C.redact(result.why)
                self._save_connection_result(choice, cmd.model_id, result.ok, shown)
                return {"ok": result.ok, "shown": shown, "model_id": cmd.model_id, "effort": choice.effort}
        except Exception as exc:
            return {"ok": False, "shown": C.redact(str(exc))}
        finally:
            self._connection_slots.release()

    def _fill_catalog(self, *, publish: bool = True) -> None:
        """Publish the models now and look up available effort levels in the background."""
        settings = self.settings
        if not (settings or {}).get("models"):
            return
        if publish:
            self.store.configure(catalog=self._effort_catalog(settings, {}))
        backends = sorted({str(e.get("backend") or "") for e in (settings.get("models") or {}).values()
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
                with self._lock:
                    if not self._closed and self.settings is settings:
                        self.store.configure(catalog=self._effort_catalog(settings, listed))
            except Exception as exc:
                LOG.info("could not save the model list: %s", exc)
        threading.Thread(target=listing, name="orch-models", daemon=True).start()

    def _effort_catalog(self, settings: Dict[str, Any], listed: Dict[str, Any]) -> list:
        workspace = Path(self.store.snapshot().run.workspace)
        choices = models.catalog_choices(settings)
        return connections.overlay(efforts.overlay(models.catalog(settings, listed), choices, workspace),
                                   choices, workspace)

    def _overlay_catalog(self, catalog: list) -> list:
        """Add saved effort and connection results to an already published catalog."""
        workspace = Path(self.store.snapshot().run.workspace)
        choices = models.catalog_choices(self.settings)
        return connections.overlay(efforts.overlay(catalog, choices, workspace), choices, workspace)

    def _save_connection_result(self, choice: C.Choice, model_id: str, ok: bool, detail: str) -> None:
        """Keep the result by route so a reopened dialog shows it without testing again."""
        try:
            workspace = Path(self.store.snapshot().run.workspace)
            route = efforts.identity(efforts.effective_choice(choice, workspace))
            with self._lock:
                if self._closed:
                    return
                with agent_lock(workspace / ".orch", "connection-tests"):
                    connections.record(workspace, route, ok=ok, detail=detail, model_id=model_id,
                                       effort=choice.effort, checked_at=time.time())
                self.store.configure(catalog=self._overlay_catalog(self.store.snapshot().catalog))
        except (OSError, ValueError, TypeError) as exc:
            LOG.info("could not save the connection test of %s: %s", model_id, exc)

    def probe_model_efforts(self, model_id: str, expected_route: str = "") -> Dict[str, Any]:
        if not self._effort_slots.acquire(blocking=False):
            return {"ok": False, "shown": "Three effort probes are already running. Try again shortly."}
        try:
            with self._lock:
                choice = models.catalog_choices(self.settings).get(model_id)
                if choice is None:
                    return {"ok": False, "shown": "Choose a listed model."}
                factory = self.factories.get(choice.backend)
                workspace = Path(self.store.snapshot().run.workspace)
                choice = efforts.effective_choice(choice, workspace)
                if expected_route and efforts.identity(choice) != expected_route:
                    return {"ok": False, "shown": "The model route changed before probing started. Try again."}
            if factory is None:
                return {"ok": False, "shown": "No adapter for this model."}
            record = {**efforts.discover(choice, factory), "checked_at": time.time()}
            with self._lock:
                current = models.catalog_choices(self.settings).get(model_id)
                current = efforts.effective_choice(current, workspace) if current else None
                if self._closed or current is None or efforts.identity(current) != efforts.identity(choice):
                    return {"ok": False, "shown": "The model route changed during probing. Try again."}
                efforts.cache_path(workspace).parent.mkdir(parents=True, exist_ok=True)
                with agent_lock(workspace / ".orch", "effort-probes"):
                    cache = efforts.read_cache(workspace)
                    cache[efforts.identity(choice)] = record
                    self._write(efforts.cache_path(workspace), yaml.safe_dump(cache, sort_keys=True))
                catalog = self._overlay_catalog(self.store.snapshot().catalog)
                self.store.configure(catalog=catalog)
            if not record.get("validated"):
                accepted = ", ".join(record.get("accepted_levels", record["levels"])) or "none"
                shown = f"Probe completed. Accepted values: {accepted}. Effort effect is unconfirmed."
            else:
                shown = "Effort levels validated." if record["levels"] else "This model has no selectable effort levels."
            return {"ok": True, "shown": shown,
                    "catalog": C.to_dict(catalog), "probe": record}
        except Exception as exc:
            # Do not return provider responses: they can contain addresses or credentials.
            LOG.info("effort probe failed for %s (%s)", model_id, type(exc).__name__)
            detail = str(exc) if isinstance(exc, ValueError) else "Could not retrieve effort levels. Check the connection and try again."
            return {"ok": False, "shown": C.redact(detail)}
        finally:
            self._effort_slots.release()

    def start_effort_probe(self, model_id: str) -> Dict[str, Any]:
        """Acknowledge immediately; the worker and its saved result outlive any browser dialog."""
        with self._lock:
            choice = models.catalog_choices(self.settings).get(model_id)
            if self._closed or choice is None:
                return {"ok": False, "shown": "Choose a listed model in a running controller."}
            try:
                workspace = Path(self.store.snapshot().run.workspace)
                route = efforts.identity(efforts.effective_choice(choice, workspace))
            except ValueError as exc:
                return {"ok": False, "shown": str(exc)}
            existing = self._effort_jobs.get(route)
            self._effort_job_models[model_id] = route
            if existing and existing["status"] == "running":
                return {"ok": True, "job": dict(existing)}
            if sum(j["status"] == "running" for j in self._effort_jobs.values()) >= 3:
                return {"ok": False, "shown": "Three effort probes are already running. Try again shortly."}
            job = {"id": os.urandom(12).hex(), "model_id": model_id, "status": "running", "started_at": time.time(),
                   "shown": "Probing in the background. You can close this window."}
            self._effort_jobs[route] = job

        def work() -> None:
            reply = self.probe_model_efforts(model_id, expected_route=route)
            with self._lock:
                job.update(status="succeeded" if reply.get("ok") else "failed", finished_at=time.time(),
                           shown=reply.get("shown", "Could not complete the effort probe."))

        threading.Thread(target=work, name="orch-effort-probe", daemon=True).start()
        return {"ok": True, "job": dict(job)}

    def start_connection_test(self, agent: str, model_id: str, effort: str) -> Dict[str, Any]:
        """Acknowledge immediately; the test and its saved result outlive any browser dialog."""
        with self._lock:
            if self._closed:
                return {"ok": False, "shown": "Connection tests require a running controller."}
            try:
                choice = self._backup_choice(agent, model_id, effort)
                workspace = Path(self.store.snapshot().run.workspace)
                route = efforts.identity(efforts.effective_choice(choice, workspace))
            except (ConfigError, ValueError) as exc:
                return {"ok": False, "shown": str(exc)}
            self._connection_job_models[model_id] = route
            existing = self._connection_jobs.get(route)
            if existing and existing["status"] == "running":
                return {"ok": True, "job": dict(existing)}
            if sum(j["status"] == "running" for j in self._connection_jobs.values()) >= 3:
                return {"ok": False, "shown": "Three connection tests are already running. Try again shortly."}
            job = {"id": os.urandom(12).hex(), "model_id": model_id, "status": "running",
                   "started_at": time.time(),
                   "shown": "Testing in the background. You can close this window."}
            self._connection_jobs[route] = job

        def work() -> None:
            reply = self.test_model_connection(C.TestModelConnection(agent=agent, model_id=model_id, effort=effort))
            with self._lock:
                job.update(status="succeeded" if reply.get("ok") else "failed", finished_at=time.time(),
                           shown=reply.get("shown", "Could not complete the connection test."))

        threading.Thread(target=work, name="orch-connection-test", daemon=True).start()
        return {"ok": True, "job": dict(job)}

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
                        snap = self.store.snapshot()
                        turn = snap.turns.get(agent.id)
                        boundary = agent.proc.read_pos.partition("/")[0]
                        key = f"{agent.id}/{agent.proc.stream}/turn:{boundary}"
                        taken_without_reply = any(m.recipient == agent.id and m.open and m.taken_at
                                                  for m in snap.messages.values())
                        replay_boundary = bool(boundary and not self.store.handled(key + ":end") and (
                            taken_without_reply or turn and turn.status == C.TurnStatus.RUNNING
                            and self.store.handled(key + ":start")))
                        session = agent.switch.new if agent.switch and choice.same(agent.switch.target) else agent.session
                        adapter.spec = self._spec(agent.id, choice, session, self.run_dir)
                        connected = adapter.reconnect(agent.proc, replay_boundary=replay_boundary)
                    elif isinstance(adapter, AgyAdapter):
                        connected = adapter.reconnect(agent.proc, system_prompt=prompt)
                        turn = self.store.snapshot().turns.get(agent.id)
                        adapter.turn_open = bool(turn and turn.status == C.TurnStatus.RUNNING)
                    else:
                        connected = adapter.reconnect(agent.proc)
                    if connected:
                        self.store.set_agent(agent.id, caps=adapter.caps)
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
            for name in self.store.snapshot().agents:
                if (any(j.agent == name and (j.state == C.JobState.RUNNING or
                        j.receipt and j.receipt.transport_running) for j in self.store.snapshot().jobs.values())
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
            if self._receipt_pool:
                self._receipt_pool.shutdown(wait=False, cancel_futures=True)
                self._receipt_pool = None
            for side, stop, thread in self._side_engines.values():
                stop.set()
                thread.join()
                side.close()
            self._side_engines.clear()
            try:
                for name in list(self.adapters):
                    self._detach(name)
            finally:
                self.store.close()

    def stop_agents(self) -> None:
        self.submit(C.StopAgents(at=self.clock.now(), id=os.urandom(16).hex()))

    def state(self, *, dashboard: bool = False) -> Dict[str, Any]:
        with self._lock:
            snap = self.store.snapshot()
            state = C.public_state(snap, dashboard=dashboard)
            state["effort_probes"] = {mid: dict(self._effort_jobs[route])
                                      for mid, route in self._effort_job_models.items() if route in self._effort_jobs}
            state["connection_tests"] = {mid: dict(self._connection_jobs[route])
                                         for mid, route in self._connection_job_models.items()
                                         if route in self._connection_jobs}
            for name, agent in snap.agents.items():
                state["agents"][name]["reported_matches_choice"] = (
                    not agent.actual_model or models.same_model(agent.choice, agent.actual_model))
            return state

    def dashboard_state(self) -> Dict[str, Any]:
        return self.state(dashboard=True)

    def submit_dashboard(self, command: C.UserCommand) -> Dict[str, Any]:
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

    def _event(self, event: C.Event, *, record_live: bool = False) -> bool:
        if isinstance(event, C.TurnEnded):
            turn = self.store.snapshot().turns.get(event.agent)
            if turn and turn.cancel_requested and event.meta.get("interrupted"):
                event = replace(event, status=C.TurnStatus.STOPPED, error=None, text="")
        ev = self.store.begin(event)
        if ev is None:
            return False
        snap = self.store.snapshot()
        prior = []
        for module in self.modules:
            for action in module.decide(snap, ev, tuple(prior)):
                if C.may_emit(module.name, action):
                    prior.append(action)
                else:
                    reason = f"{module.name} may not emit {type(action).__name__}"
                    if self.strict:
                        raise AssertionError(reason)
                    LOG.error("%s", reason)
        if isinstance(ev, C.UserCommand) and ev.handler == "engine":
            prior.extend(self._engine_command(ev, snap))
        self._perform(self.store.apply(ev, prior))
        self._write_rubrics(snap.run.run_dir, prior)
        if record_live and isinstance(ev, (C.Text, C.ToolStart)):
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
        directory = self.run_dir / "live"
        try:
            f = self._live.get(event.agent)
            if f is None:
                directory.mkdir(exist_ok=True)
                fd = os.open(directory / f"{event.agent}.jsonl", os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
                f = os.fdopen(fd, "a", encoding="utf-8")
                self._live[event.agent] = f
            f.write(json.dumps(item) + "\n")
            f.flush()
        except OSError as exc:
            LOG.debug("Could not write live activity for %s: %s", event.agent, exc)
            self._close_live(event.agent)

    def _close_live(self, agent: str) -> None:
        f = self._live.pop(agent, None)
        if f is not None:
            try:
                f.close()
            except OSError:
                pass

    def _sweep_cli_streams(self) -> None:
        """Housekeeping in its own thread: once a day the output of CLIs that ended a day ago is compressed."""
        while True:
            try:
                archive_cli_streams(self.run_dir, self.CLI_STREAM_KEEP_S)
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
        if isinstance(command, (C.SaveBackups, C.CopyBackups)):
            saved = read_reply(self.run_dir, command.id)
            if saved is not None:
                return saved
            reply = self._copy_backups(command) if isinstance(command, C.CopyBackups) else self._save_backups(command)
            append_reply(self.run_dir, command.id, reply)
            return reply
        if isinstance(command, C.ReloadSettings):
            saved = read_reply(self.run_dir, command.id)
            if saved is not None:
                return saved
            reply = self._reload_model_settings()
            append_reply(self.run_dir, command.id, reply)
            return reply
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
            self._command(command)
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

    def _engine_command(self, ev: C.UserCommand, snap: C.Snapshot):
        if isinstance(ev, C.CancelTurn):
            t = snap.turns.get(ev.agent)
            why = snap.cancel_unavailable(ev.agent)
            if not t or t.id != ev.turn_id:
                why = "The turn has changed. Nothing was cancelled."
            if why:
                return [C.CommandReply(ev.id, ok=False, data={"why": why})]
            return [C.InterruptTurn(ev.agent, ev.turn_id, ev.id)]
        if isinstance(ev, C.InsertWaitingMessage):
            m = snap.messages.get(ev.message_id)
            if (not m or m.recipient != ev.agent or not snap.can_insert(m)
                    or snap.turns[ev.agent].id != ev.turn_id):
                return [C.CommandReply(ev.id, ok=False, data={"why": "This message cannot join that turn."})]
            r = texts.render(snap, m)
            return [C.PrepareInsertion(m.id, ev.turn_id, r.text, r.given), C.CommandReply(ev.id)]
        if isinstance(ev, C.RemoveWaitingMessage):
            m = snap.messages.get(ev.message_id)
            if ev.agent not in snap.agents or not m or m.recipient != ev.agent or not m.removable:
                return [C.CommandReply(ev.id, ok=False, data={"why": "This message can no longer be removed."})]
            return [C.Drop(m.id, C.DropReason.USER_REMOVED), C.CommandReply(ev.id)]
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
        if isinstance(ev, C.DescribeJob):
            if ev.job_id not in snap.jobs:
                return [C.CommandReply(ev.id, ok=False, data={"why": "unknown job"})]
            if not ev.description.strip() or len(ev.description) > 600:
                return [C.CommandReply(ev.id, ok=False, data={"why": "provide a description of 1–600 characters"})]
            return [C.SetJobDescription(ev.job_id, ev.description), C.CommandReply(ev.id)]
        if isinstance(ev, C.CompactWorker):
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
            models.save_choice(self._agent_yaml(a.agent), a.choice)
        elif isinstance(a, C.AddWorker):
            from .. import config
            add = getattr(config, "add_worker", None)
            if add is None:
                raise ValueError("orch.config.add_worker is unavailable")
            try:
                add(Path(self.store.snapshot().run.workspace), a.like, a.agent.id,
                    **({"role": "fixer"} if a.agent.role == C.Role.FIXER else {}))
            except config.ConfigError as exc:  # a critic of a pair keeps its choices in the state (docs/pairs.md)
                if a.agent.role != C.Role.CRITIC:
                    raise ValueError(str(exc)) from exc
                LOG.info("No agent.yaml for %s: %s", a.agent.id, exc)
        elif isinstance(a, C.StopJob):
            job = self.store.snapshot().jobs.get(a.job_id)
            if job and job.agent in self.adapters and not self.adapters[job.agent].stop_job(job.id):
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
        if snap.can_insert(msg):
            r = texts.render(snap, msg)
            tid = snap.turns[agent.id].id
            self.store.act(f"auto-insert/{tid}/{msg.id}", [C.PrepareInsertion(msg.id, tid, r.text, r.given)])
            return None
        if (agent.stopped_by_user or agent.id in self._opening or
                not agent.caps.sends_while_writing and (agent.status == C.AgentStatus.WRITING
                                                       or agent.id in self._awaiting_turn)):
            return None
        if agent.proc is None:
            if not self._open(agent.id, self._session_choice(agent), agent.session, f"send/{msg.id}/{msg.attempts}"):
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
            route["provider"] = ((choice.provider, choice.endpoint) if choice.provider else
                                 models.codex_route(env, inherited=True))
        digest = hashlib.sha256(json.dumps([choice.backend, choice.provider, route], sort_keys=True).encode()).hexdigest()
        if agent.route_digest == digest:
            return
        if agent.route_digest and not baseline:
            self._event(C.RouteChanged(agent.id, self.clock.now(), digest, digest))
        else:
            # Older snapshots have no comparison point. A restart alone is never evidence of a new route.
            self.store.set_agent(agent.id, route_digest=digest)

    def _resolved_choice(self, name: str, choice: C.Choice) -> C.Choice:
        path = self._agent_yaml(name)
        data = yaml.safe_load(path.read_text(encoding="utf-8")) if path.is_file() else {}
        if data is not None and not isinstance(data, dict):
            raise ConfigError("Expected an agent configuration mapping")
        return models.resolve(choice, self.settings, data or {})

    def _spec(self, name: str, choice: C.Choice, session: Optional[C.SessionRef], run_dir: Path) -> C.AgentSpec:
        snap = self.store.snapshot()
        agent = snap.agents[name]
        resolved = self._resolved_choice(name, choice)
        if agent.role == C.Role.FIXER:
            options = dict(resolved.options)
            if resolved.backend == "codex":
                options.update(sandbox="danger-full-access", approval_policy="never")
            elif resolved.backend == "agy":
                options.update(dangerously_skip_permissions=True, sandbox=False)
            elif resolved.backend in ("claude", "qoder", "qwen", "opencode"):
                options.update(permission_mode="bypassPermissions")
            resolved = replace(resolved, options=options)
        parent = snap.run.fork_from if not session and not agent.sessions else ""
        return C.AgentSpec(name, agent.role, resolved, (session.cwd if session else "") or agent.cwd,
                           texts.system_prompt(snap, name, resolved.backend), str(run_dir), parent)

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
                if isinstance(adapter, CodexAdapter) and session and any(
                        m.recipient == name and m.open and m.taken_at for m in self.store.snapshot().messages.values()):
                    boundary = adapter.cursor.partition("/")[0]
                    if boundary and not self.store.handled(f"{name}/{adapter.thread_id}/turn:{boundary}:end"):
                        adapter._catch_up(replay_boundary=True)
            except Exception as exc:
                self._detach(name)
                self._adapter_failed(name, exc, cause)
                return False
            self.store.set_agent(name, caps=adapter.caps)
            self.store.set_proc(name, proc)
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
        adapter = self.adapters.pop(name, None)
        if adapter is not None:
            try:
                adapter.detach()
            except Exception as exc:
                LOG.warning("Could not detach %s: %s", name, C.redact(str(exc)))
        self._awaiting_turn.discard(name)

    def _reconcile_lifecycle(self) -> bool:
        changed = False
        for agent in self.store.snapshot().agents.values():
            if agent.id not in self.adapters or agent.id in self._closing_workers:
                continue
            if agent.stopped_by_user or not agent.is_open and not self.store.snapshot().running_jobs(agent.id):
                self._closing_workers.add(agent.id)
                try:
                    self._stop(agent.id)
                finally:
                    self._closing_workers.discard(agent.id)
                changed = True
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
            if isinstance(ev, C.SessionChanged) and ev.change in (C.SessionChange.COMPACTED, C.SessionChange.COMPACT_FAILED):
                self._release_compact(name, ev.key)
            if isinstance(ev, C.ProcessExited):
                agent = self.store.snapshot().agents[name]
                if agent.proc is None and self.adapters.get(name) is adapter:
                    self._detach(name)
                    self._release_compact(name, ev.key)
                    if self.store.snapshot().running_jobs(name):
                        self._check_jobs(name, None, ev.key)
            if self.adapters.get(name) is not adapter:
                break
            # Never send into a process while reading its missed turns during startup.
            if flush and not isinstance(ev, C.ProcessExited):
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

    def _compact_idle(self, now: float) -> None:
        snap = self.store.snapshot()
        for a in snap.agents.values():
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
        if path.exists():
            self._perform(self.store.act(f"{cause}/compact-release", [C.ReleaseAgent(name, C.HoldReason.TURN)]))
            path.unlink(missing_ok=True)

    def _expire_compacts(self, now: float) -> None:
        snap = self.store.snapshot()
        for agent in snap.agents.values():
            if C.HoldReason.TURN in agent.holds:
                path = self._effect_path("compact", agent.id)
                if path.exists() and now - float(path.read_text(encoding="utf-8")) >= snap.settings.compact_wait:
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
            # Resolution may fill routing fields absent from a saved choice. Keep the request identity so
            # recovery can match this result to that choice and its scoped probe.
            results.put((intent, replace(result, choice=choice, at=intent.created, uid=intent.id, repair_id=repair,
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
        if agent.switch:
            return "the audit model is being changed; wait for its test to finish"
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


def archive_cli_streams(run_dir: Path, keep_s: float) -> int:
    """cli/<agent>/out-N.jsonl and err-N.txt of starts whose last write is older than keep_s go to
    cli/<agent>/archive/ as .gz. The file of a CLI that still runs stays: pid.json names it. The next start numbers
    its files by counting out-*.jsonl in the agent's folder, so the old ones must leave it. Returns how many went."""
    cutoff = time.time() - keep_s
    root = Path(run_dir) / "cli"
    done = 0
    for folder in sorted(p for p in root.glob("*") if p.is_dir()) if root.is_dir() else []:
        try:
            meta = json.loads((folder / "pid.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            meta = {}
        alive = False
        if isinstance(meta.get("pid"), int):
            try:
                os.kill(meta["pid"], 0)
                alive = True
            except OSError:
                alive = False
        current = os.path.basename(str(meta.get("out") or ""))
        for out in sorted(folder.glob("out-*.jsonl")):
            try:
                if out.stat().st_mtime >= cutoff or (alive and out.name == current):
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
