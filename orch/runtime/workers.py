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
    Action, AdvanceSwitch, Agent, AddWorker, CommandReply, CriticAdd, Drop, DropReason, Event, JobsChoice, Lifecycle, MessageStatus,
    ORCH, Refusal, Role, SaveChoice, Send,
    SetLifecycle, Snapshot, StopJob, Switch, SwitchStep, TextKey, TextRef, USER, WorkerAdd, WorkerClose, WorkerDelete,
    WorkerReopen, WorkerRestore)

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
    return "critic-1" if worker_display == "worker" else f"critic-{worker_display}"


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
    return a if a is not None and a.role in (Role.WORKER, Role.FIXER) else None


def _next_id(snap: Snapshot, role: Role = Role.WORKER) -> str:
    """Ids are never reused: one more than the highest ever, deleted workers included."""
    nums = [int(m.group(1)) for a in snap.agents if (m := re.fullmatch(rf"{role}-(\d+)", a))]
    return f"{role}-{max(nums, default=0) + 1}"


def _add(snap: Snapshot, cmd: WorkerAdd, models: Optional[Dict[str, Any]] = None) -> List[Action]:
    """WRK-2. Set up like worker `like`, or like the first one."""
    like = snap.agents.get(cmd.like) if cmd.like else next(iter(snap.by_role(Role.WORKER)), None)
    if like is None or like.role != Role.WORKER:
        return _refuse(cmd, Refusal.UNKNOWN)
    if cmd.role not in (Role.WORKER, Role.FIXER):
        return _refuse(cmd, Refusal.WRONG_ROLE)
    wid = cmd.agent or _next_id(snap, cmd.role)
    display = cmd.agent or _next_display(snap, cmd.role)
    if cmd.worker_only and (cmd.role != Role.WORKER or f"critic-{wid}" in snap.agents):
        return _refuse(cmd, Refusal.NOT_POSSIBLE)
    reserved = {USER, ORCH} | {a.id for a in snap.agents.values() if a.role != Role.WORKER}
    if not re.fullmatch(r"[a-z0-9-]+", wid) or wid in reserved:
        return _refuse(cmd, Refusal.NOT_POSSIBLE)
    active_names = {snap.public_name(a.id).lower() for a in snap.agents.values() if a.lifecycle != Lifecycle.DELETED}
    if wid in snap.agents or display.lower() in active_names:
        return _refuse(cmd, Refusal.ALREADY)
    choices = [c for c in like.choices] or [like.choice]
    picked = None
    if cmd.model_id:
        picked = _picked(snap, cmd, models or {})
        if picked is None:
            return _refuse(cmd, Refusal.UNKNOWN)
        choices = [picked] + choices[1:]   # its own main model; the backups of `like` stay
    agent = Agent(wid, cmd.role, display, like.cwd, like.fresh_session if cmd.role == Role.WORKER else "never", Lifecycle.OPEN, choice=choices[0],
                  choices=list(choices), worker_only=cmd.worker_only, tier=cmd.tier, skills=list(like.skills))
    acts: List[Action] = [AddWorker(agent, like.id)]
    if picked is not None:
        acts.append(SaveChoice(wid, picked))   # its agent.yaml names the chosen model
    base = snap.critic_of(like.id) or next(iter(snap.by_role(Role.CRITIC)), None)
    critic = critic_for(snap, agent, base) if cmd.role == Role.WORKER else None
    if critic is not None and critic.id not in snap.agents:  # its own reviewer (docs/pairs.md)
        acts.append(AddWorker(critic, base.id))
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


def _picked(snap: Snapshot, cmd: WorkerAdd, models: Dict[str, Any]) -> Optional[Any]:
    """The catalog model asked for, with its effort; None when it is not listed or the effort does not fit it."""
    base = models.get(cmd.model_id)
    if base is None:
        return None
    c = copy.deepcopy(base)
    if cmd.effort:
        info = next((m for m in snap.catalog if m.id == cmd.model_id), None)
        if info is not None and cmd.effort not in info.efforts:
            return None
        c.effort = cmd.effort
    return c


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
    if restoring and a.role in (Role.WORKER, Role.FIXER):
        want = snap.public_name(a.id)
        taken = {snap.public_name(w.id).lower() for w in snap.by_role(a.role)
                 if w.lifecycle != Lifecycle.DELETED and w.id != a.id}
        if want.lower() in taken:
            display = _next_display(snap, a.role, exclude=a.id)
    critic = snap.critic_of(a.id) if a.role == Role.WORKER else None
    cdisplay = _critic_display(display or snap.public_name(a.id)) if restoring and critic is not None else ""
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
