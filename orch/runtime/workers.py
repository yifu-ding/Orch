"""Workers (WRK-2, 5, 6): the user adds, closes, reopens and deletes workers; nothing else changes the registry. Pure.

Closing or deleting a worker that has a running job asks the user (finish or stop). A closed worker is never revived
by late messages (WRK-4): what waits for it is dropped. Adding or reopening sends nothing: the critic sees it in its
next reminder (WRK-6). A worker without a critic gets one back on request (CriticAdd).
"""
from __future__ import annotations

import copy
from dataclasses import replace
import re
from typing import Any, Dict, List, Optional, Sequence

from .contracts import (
    Action, AdvanceSwitch, Agent, AddWorker, Choice, CommandReply, CriticAdd, Drop, DropReason, Event, JobsChoice, Lifecycle, MessageStatus,
    ORCH, Refusal, Role, SaveChoice, Send,
    SetLifecycle, Snapshot, StopJob, Switch, SwitchStep, TextKey, TextRef, USER, WorkerAdd, WorkerClose, WorkerDelete,
    WorkerReopen, WorkerRestore, clean_display_name)

NAME = "workers"
_ASK = {WorkerClose: TextKey.ASK_JOBS_CLOSE, WorkerDelete: TextKey.ASK_JOBS_DELETE}


def decide(snap: Snapshot, event: Event, prior: Sequence[Action] = (),
           models: Optional[Dict[str, Any]] = None) -> List[Action]:
    if isinstance(event, WorkerAdd):
        return _add(snap, event, models)
    if isinstance(event, CriticAdd):
        return _add_critic(snap, event)
    if isinstance(event, (WorkerClose, WorkerDelete)):
        return _end(snap, event)
    if isinstance(event, (WorkerReopen, WorkerRestore)):
        return _reopen(snap, event)
    # WRK-4: nothing another module sends now may reach a worker (or its critic) that is not open
    return [Drop(a.message.id, DropReason.WORKER_CLOSED) for a in prior
            if isinstance(a, Send) and a.message.recipient in snap.agents
            and snap.agents[a.message.recipient].role != Role.MANAGER
            and not snap.agents[a.message.recipient].is_open] + _pair_up(snap, prior)


def _critic_display(worker_display: str) -> str:
    m = re.fullmatch(r"worker-(\d+)", worker_display)
    if m:
        return f"critic-{m.group(1)}"
    return "critic" if worker_display == "worker" else f"critic-{worker_display}"


def _next_display(snap: Snapshot, role: Role = Role.WORKER, exclude: str = "") -> str:
    """Lowest free public slot name among non-deleted agents of `role`."""
    used = {snap.public_name(a.id).lower() for a in snap.by_role(role)
            if a.lifecycle != Lifecycle.DELETED and a.id != exclude}
    n = 1
    while f"{role}-{n}" in used:
        n += 1
    return f"{role}-{n}"


def critic_for(snap: Snapshot, worker: Agent, like: Optional[Agent] = None) -> Optional[Agent]:
    """A new critic for `worker` (docs/pairs.md), set up like `like`, or like the first critic."""
    if worker.worker_only:
        return None
    base = like or next(iter(snap.by_role(Role.CRITIC)), None)
    if base is None:
        return None
    cid = f"critic-{worker.id}"
    cdisplay = _critic_display(worker.display or worker.id)
    return Agent(cid, Role.CRITIC, cdisplay, base.cwd, base.fresh_session, worker.lifecycle, choice=base.choice,
                 choices=list(base.choices) or [base.choice], skills=list(base.skills))


def _pair_up(snap: Snapshot, prior: Sequence[Action]) -> List[Action]:
    """Fill missing critic slots for workers that requested a pair."""
    if not snap.by_role(Role.CRITIC):
        return []
    adding = {a.agent.id for a in prior if isinstance(a, AddWorker)}
    out: List[Action] = []
    for w in snap.by_role(Role.WORKER):
        if w.lifecycle == Lifecycle.DELETED or w.worker_only or snap.critic_slot(w.id) is not None or f"critic-{w.id}" in adding:
            continue
        c = critic_for(snap, w)
        if c is not None and c.id not in snap.agents:
            out.append(AddWorker(c, next(iter(snap.by_role(Role.CRITIC))).id))
    return out


def _refuse(cmd: Any, why: Refusal) -> List[Action]:
    return [CommandReply(cmd.id, False, TextRef(TextKey.COMMAND_REFUSED, {"why": why}))]


def _worker(snap: Snapshot, cmd: Any) -> Optional[Agent]:
    a = snap.agents.get(cmd.agent)
    if a and a.role in (Role.CRITIC, Role.MONITOR, Role.AUDITOR) and isinstance(cmd, (WorkerDelete, WorkerRestore)):
        return a
    return a if a is not None and a.role in (Role.WORKER, Role.FIXER, Role.ADVISOR) else None


def _next_id(snap: Snapshot, role: Role = Role.WORKER) -> str:
    """Ids are never reused: one more than the highest ever, deleted workers included."""
    nums = [int(m.group(1)) for a in snap.agents if (m := re.fullmatch(rf"{role}-(\d+)", a))]
    return f"{role}-{max(nums, default=0) + 1}"


def _default_choice(snap: Snapshot, models: Dict[str, Any]) -> Choice:
    if models:
        return copy.deepcopy(next(iter(models.values())))
    if snap.catalog:
        info = snap.catalog[0]
        return Choice(backend=info.backend, provider=info.provider, model=info.model,
                      effort=info.default_effort, model_id=info.id)
    return Choice()


def _add(snap: Snapshot, cmd: WorkerAdd, models: Optional[Dict[str, Any]] = None) -> List[Action]:
    """WRK-2. Set up like worker `like`, or like the first one (or workspace/catalog defaults when empty)."""
    if cmd.role not in (Role.WORKER, Role.CRITIC, Role.FIXER, Role.ADVISOR, Role.MANAGER, Role.MONITOR):
        return _refuse(cmd, Refusal.WRONG_ROLE)
    if cmd.role == Role.MANAGER:
        active_mgrs = [a for a in snap.by_role(Role.MANAGER) if a.lifecycle != Lifecycle.DELETED]
        if active_mgrs:
            return _refuse(cmd, Refusal.ALREADY)
    if cmd.role == Role.MONITOR:
        active_monitors = [a for a in snap.by_role(Role.MONITOR) if a.lifecycle != Lifecycle.DELETED]
        if active_monitors:
            return _refuse(cmd, Refusal.ALREADY)
    like: Optional[Agent] = None
    if cmd.like:
        like = snap.agents.get(cmd.like)
        if like is None or (cmd.role == Role.WORKER and like.role != Role.WORKER):
            return _refuse(cmd, Refusal.UNKNOWN)
    else:
        if cmd.role == Role.CRITIC:
            like = next(iter(snap.by_role(Role.CRITIC)), None) or next(iter(snap.by_role(Role.WORKER)), None)
        else:
            like = next(iter(snap.by_role(Role.WORKER)), None)
    if cmd.role == Role.MANAGER:
        wid = cmd.agent or ("manager" if "manager" not in snap.agents else _next_id(snap, Role.MANAGER))
        display = clean_display_name(cmd.agent or "Manager", Role.MANAGER, wid)
    elif cmd.role == Role.MONITOR:
        wid = cmd.agent or ("monitor" if "monitor" not in snap.agents else _next_id(snap, Role.MONITOR))
        display = clean_display_name(cmd.agent or "Monitor", Role.MONITOR, wid)
    else:
        wid = cmd.agent or _next_id(snap, cmd.role)
        display = clean_display_name(wid, cmd.role, wid)
    if cmd.worker_only and (cmd.role != Role.WORKER or f"critic-{wid}" in snap.agents):
        return _refuse(cmd, Refusal.NOT_POSSIBLE)
    reserved = {USER, ORCH} | {a.id for a in snap.agents.values() if a.role != Role.WORKER}
    if not re.fullmatch(r"[a-z0-9-]+", wid) or wid in reserved:
        return _refuse(cmd, Refusal.NOT_POSSIBLE)
    active_names = {snap.public_name(a.id).lower() for a in snap.agents.values() if a.lifecycle != Lifecycle.DELETED}
    if wid in snap.agents or display.lower() in active_names:
        return _refuse(cmd, Refusal.ALREADY)
    models_map = models or {}
    if like is not None:
        choices = [copy.deepcopy(c) for c in like.choices] or [copy.deepcopy(like.choice)]
        cwd = like.cwd
        fresh = like.fresh_session if cmd.role == Role.WORKER else "never"
        skills = list(like.skills)
    else:
        choices = [_default_choice(snap, models_map)]
        cwd = snap.run.workspace or "."
        fresh = "never"
        skills = []
    picked = None
    if cmd.model_id:
        picked = _picked_choice(snap, cmd.model_id, cmd.effort, models_map)
        if picked is None:
            return _refuse(cmd, Refusal.UNKNOWN)
        choices = [picked] + [c for c in choices[1:] if not c.model_id or c.model_id != picked.model_id]
    critic_picked = None
    if cmd.role == Role.WORKER and not cmd.worker_only and cmd.critic_model_id:
        critic_picked = _picked_choice(snap, cmd.critic_model_id, cmd.critic_effort, models_map)
        if critic_picked is None:
            return _refuse(cmd, Refusal.UNKNOWN)
    default_pm = getattr(snap.settings, "default_permission_mode", "bypassPermissions") or "bypassPermissions"
    agent = Agent(wid, cmd.role, display, cwd, fresh, Lifecycle.OPEN, choice=choices[0],
                  choices=list(choices), worker_only=cmd.worker_only, tier=cmd.tier, skills=skills,
                  permission_mode=default_pm)
    acts: List[Action] = [AddWorker(agent, like.id if like is not None else "")]
    if picked is not None:
        acts.append(SaveChoice(wid, picked))   # its agent.yaml names the chosen model
    if cmd.role == Role.WORKER and not cmd.worker_only:
        base = (snap.critic_of(like.id) if like is not None else None) or next(iter(snap.by_role(Role.CRITIC)), None)
        critic = critic_for(snap, agent, base) if base is not None else None
        if critic is None and critic_picked is not None:
            cid = f"critic-{agent.id}"
            cdisplay = _critic_display(agent.display or agent.id)
            critic = Agent(cid, Role.CRITIC, cdisplay, agent.cwd, "never", Lifecycle.OPEN,
                           choice=critic_picked, choices=[critic_picked], skills=[],
                           permission_mode=default_pm)
        elif critic is not None and critic_picked is not None:
            critic.choice = critic_picked
            critic.choices = [critic_picked] + [c for c in critic.choices[1:] if not c.model_id or c.model_id != critic_picked.model_id]
        if critic is not None:
            critic.permission_mode = default_pm
        if critic is not None and critic.id not in snap.agents:  # its own reviewer (docs/pairs.md)
            acts.append(AddWorker(critic, base.id if base is not None else agent.id))
            if critic_picked is not None:
                acts.append(SaveChoice(critic.id, critic_picked))
    return acts + [CommandReply(cmd.id, data={"agent": wid})]


def _add_critic(snap: Snapshot, cmd: CriticAdd) -> List[Action]:
    """A worker without a critic gets one: its own from Trash when it is there, else a new one like the first critic."""
    w = snap.agents.get(cmd.agent)
    if w is None or w.role != Role.WORKER:
        return _refuse(cmd, Refusal.UNKNOWN)
    if w.lifecycle == Lifecycle.DELETED:
        return _refuse(cmd, Refusal.DELETED)
    if snap.critic_of(w.id) is not None:
        return _refuse(cmd, Refusal.ALREADY)
    saved = snap.critic_slot(w.id)
    chain = copy.deepcopy(w.choices or [w.choice]) if cmd.inherit_worker_model else []
    actions: List[Action] = []
    if saved is not None:
        cid = saved.id
        if chain and (saved.proc or saved.switch or snap.running_jobs(cid)):
            return _refuse(cmd, Refusal.NOT_POSSIBLE)
        actions.append(SetLifecycle(cid, w.lifecycle, restore=True, display=_critic_display(snap.public_name(w.id))))
        if chain:
            # No live CLI to switch. Commit the new session key, leaving the old session in history.
            primary = chain[0]
            session = saved.sessions.get(primary.session_key)
            actions.append(AdvanceSwitch(Switch(cid, primary, step=SwitchStep.DONE,
                                                new=replace(session, choice=primary) if session else None)))
    else:
        base = next(iter(snap.by_role(Role.CRITIC)), None)
        if base is None and chain:
            base = w
        critic = critic_for(snap, replace(w, worker_only=False), base)
        if critic is None or critic.id in snap.agents:
            return _refuse(cmd, Refusal.NOT_POSSIBLE)
        cid = critic.id
        if chain:
            critic.choice, critic.choices = chain[0], chain
            critic.session_key = chain[0].session_key
        actions.append(AddWorker(critic, base.id))
    if chain:
        actions.append(SaveChoice(cid, chain[0], inherited_backups=tuple(chain[1:])))
    return actions + [CommandReply(cmd.id, data={"agent": cid})]


def _picked_choice(snap: Snapshot, model_id: str, effort: str, models: Dict[str, Any]) -> Optional[Choice]:
    """The catalog model asked for, with its effort; None when it is not listed or the effort does not fit it."""
    base = models.get(model_id)
    info = next((m for m in snap.catalog if m.id == model_id), None)
    if base is None:
        if info is not None:
            base = Choice(backend=info.backend, provider=info.provider, model=info.model,
                          effort=info.default_effort, model_id=info.id)
        else:
            from . import models as rt_models
            base = rt_models._resolve_discovered_choice(model_id)
            if base is None:
                return None
    c = copy.deepcopy(base)
    if effort:
        if info is not None and info.efforts and effort not in info.efforts:
            return None
        c.effort = effort
    return c


def _picked(snap: Snapshot, cmd: WorkerAdd, models: Dict[str, Any]) -> Optional[Any]:
    return _picked_choice(snap, cmd.model_id, cmd.effort, models)


def _end(snap: Snapshot, cmd: Any) -> List[Action]:
    """WRK-5: close or delete. With a running job: ask first; finish lets it run, stop ends it and tells the critic."""
    a = _worker(snap, cmd)
    if a is None:
        return _refuse(cmd, Refusal.UNKNOWN)
    target = Lifecycle.CLOSED if isinstance(cmd, WorkerClose) else Lifecycle.DELETED
    if a.lifecycle == Lifecycle.DELETED:
        return _refuse(cmd, Refusal.DELETED)
    if a.lifecycle == target:
        return _refuse(cmd, Refusal.ALREADY)
    critic = snap.critic_of(a.id) if a.role == Role.WORKER else None
    running = snap.running_jobs(a.id)
    if critic and isinstance(cmd, WorkerDelete):
        running += snap.running_jobs(critic.id)
    if running and cmd.jobs is None:
        choices = tuple({"label": c.value, "set": {"jobs": c.value}} for c in (JobsChoice.FINISH, JobsChoice.STOP))
        return [CommandReply(cmd.id, False, TextRef(_ASK[type(cmd)], {"worker": a.id,
                                                                      "jobs": [j.label or j.id for j in running]}),
                             choices)]
    acts: List[Action] = []
    if running and cmd.jobs == JobsChoice.STOP:
        acts += [StopJob(j.id) for j in running]  # no notice to the critic: its reminder shows the worker as stopped
    acts.append(SetLifecycle(a.id, target, detach=a.role == Role.CRITIC))
    pair = {a.id} | ({critic.id} if critic else set())
    if critic is not None and critic.lifecycle != Lifecycle.DELETED:  # its critic goes with it
        acts.append(SetLifecycle(critic.id, target))
    # WRK-4: what is still on its way to it is recorded, never sent; late results of it are not routed
    acts += [Drop(m.id, DropReason.WORKER_CLOSED) for m in snap.messages.values()
             if m.recipient in pair and (m.open or m.status == MessageStatus.WAITING) and m.drop is None]
    acts.append(CommandReply(cmd.id))
    return acts


def _reopen(snap: Snapshot, cmd: WorkerReopen) -> List[Action]:
    """WRK-3, 6: the saved session goes on with the next message; the critic is not woken."""
    a = _worker(snap, cmd)
    if a is None:
        return _refuse(cmd, Refusal.UNKNOWN)
    restoring = isinstance(cmd, WorkerRestore)
    if a.role == Role.CRITIC:
        if not a.detached or a.lifecycle != Lifecycle.DELETED:
            return _refuse(cmd, Refusal.NOT_POSSIBLE)
        owner = next((w for w in snap.by_role(Role.WORKER) if snap.critic_slot(w.id) is a), None)
        if owner and owner.lifecycle == Lifecycle.DELETED:
            return _refuse(cmd, Refusal.DELETED)
        cdisplay = _critic_display(snap.public_name(owner.id)) if owner else ""
        return [SetLifecycle(a.id, owner.lifecycle if owner else Lifecycle.OPEN, restore=True, display=cdisplay),
                CommandReply(cmd.id)]
    if restoring and a.lifecycle != Lifecycle.DELETED:
        return _refuse(cmd, Refusal.NOT_POSSIBLE)
    if a.lifecycle == Lifecycle.DELETED and not restoring:
        return _refuse(cmd, Refusal.DELETED)
    if a.is_open:
        return _refuse(cmd, Refusal.ALREADY)
    display = ""
    if restoring and a.role in (Role.WORKER, Role.FIXER, Role.ADVISOR):
        display = a.id
    critic = snap.critic_of(a.id) if a.role == Role.WORKER else None
    cdisplay = (critic.id if critic is not None else "") if restoring else ""
    again = ([SetLifecycle(critic.id, Lifecycle.OPEN, restore=restoring, display=cdisplay)]
             if critic is not None and critic.lifecycle == a.lifecycle else [])
    return [SetLifecycle(a.id, Lifecycle.OPEN, restore=restoring, display=display)] + again + [CommandReply(cmd.id)]


class _Module:
    name = NAME

    def __init__(self, settings: Optional[Dict[str, Any]] = None):
        from .models import catalog_choices
        self.models = catalog_choices(settings) if settings else {}   # for a new worker's own model

    def decide(self, snap: Snapshot, event: Event, prior: Sequence[Action] = ()) -> List[Action]:
        return decide(snap, event, prior, self.models)


def module(settings: Optional[Dict[str, Any]] = None) -> _Module:
    return _Module(settings)
