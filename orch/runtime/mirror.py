"""One user-armed comparison. Git writes are confined to setup and explicit deletion."""
from __future__ import annotations

import json
import os
import re
import subprocess
from dataclasses import replace
from pathlib import Path

from .. import boards
from . import contracts as C, models, workers


def _git(root, *args):
    env = {k: v for k, v in os.environ.items() if k not in (
        "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX")}
    env.update(GIT_OPTIONAL_LOCKS="0", GIT_TERMINAL_PROMPT="0", LC_ALL="C")
    try:
        proc = subprocess.run(["git", "-C", str(root), "-c", "core.hooksPath=/dev/null", *args],
                              env=env, capture_output=True, timeout=30)
    except subprocess.TimeoutExpired as exc:
        raise ValueError("Git timed out preparing the comparison") from exc
    except OSError as exc:
        raise ValueError(f"Cannot access Git worktree: {exc}") from exc
    if proc.returncode:
        raise ValueError(proc.stderr.decode(errors="replace").strip() or "Git operation failed")
    return proc.stdout.decode(errors="replace").rstrip("\n")


def _location(run_dir, mid, wid):
    if not re.fullmatch(r"mirror-[0-9]+", mid) or not re.fullmatch(r"[a-zA-Z0-9_-]+", wid):
        raise ValueError("Invalid comparison or worker ID")
    path = Path(run_dir).resolve() / "mirrors" / mid / wid
    if path.resolve() != path or path.is_symlink():
        raise ValueError("Unexpected symlink in mirror path")
    return path, f"orch/mirror/{mid}/{wid}"


def _check_tree(snap, group, c):
    path, branch = _location(snap.run.run_dir, group.id, c.worker_id)
    if (str(path) != c.worktree or branch != c.branch
            or Path(_git(path, "rev-parse", "--show-toplevel")).resolve() != path
            or _git(path, "symbolic-ref", "--short", "HEAD") != branch):
        raise ValueError("Candidate is no longer on its assigned worktree and branch")
    return path


def _remove(workspace, c):
    _git(workspace, "worktree", "remove", "--force", c.worktree)
    _git(workspace, "branch", "-D", "--", c.branch)


def _create_trees(workspace, group):
    created = []
    try:
        for c in group.candidates.values():
            # Pin one HEAD for the entire comparison, even if the main checkout moves.
            _git(workspace, "worktree", "add", "-b", c.branch, c.worktree, c.base_commit)
            created.append(c)
    except (OSError, ValueError):
        for c in reversed(created):
            _remove(workspace, c)
        raise


def _snapshot(snap, group, c):
    try:
        path = _check_tree(snap, group, c)
        opts = ("diff", "--no-ext-diff", "--no-textconv", "--no-renames")
        tracked = _git(path, *opts, "--name-only", "-z", c.base_commit, "--").split("\0")
        new = [p for p in _git(path, "ls-files", "--others", "--exclude-standard", "-z").split("\0") if p]
        stat = _git(path, *opts, "--shortstat", c.base_commit, "--").strip()
        if new:
            stat = (stat + ", " if stat else "") + f"{len(new)} untracked"
        return replace(c, head_commit=_git(path, "rev-parse", "HEAD"),
                       changed_files=sorted(set(tracked + new) - {""}), diff_stat=stat)
    except (OSError, ValueError) as exc:
        return replace(c, status="failed", diff_stat=f"Cannot inspect worktree: {C.redact(str(exc))}")


def _idle(snap, a, group_id=""):
    if (not a.is_open or a.mirror_group != group_id or a.holds or a.retry or a.switch or a.queued_model
            or a.stopped_by_user or a.compact_pending or a.id in snap.terminals
            or not snap.settled(a.id) or snap.waiting_for(a.id)
            or any(g.agent == a.id for g in snap.open_gates())
            or any(a.id in (r.worker, r.critic) for r in snap.reviews.values())):
        raise ValueError(f"Choose an idle, open agent without pending work ({a.id})")


def validate(snap, cmd, settings):
    if not snap.file_backed or snap.run.side_chat or not snap.manager or not snap.manager.is_open:
        raise ValueError("Mirror requires an active v2 manager")
    base = snap.agents.get(cmd.base_worker)
    if not base or base.role != C.Role.WORKER:
        raise ValueError("Choose a base worker")
    _idle(snap, base)
    pair = snap.critic_of(base.id)
    if pair:
        _idle(snap, pair)
    if cmd.assignment_id and cmd.assignment_id not in snap.work_board.items:
        raise ValueError("Choose an existing assignment")
    if not snap.run.workspace or not snap.run.run_dir:
        raise ValueError("Mirror requires a workspace and run directory")
    if not 2 <= len(cmd.candidates) <= 4:
        raise ValueError("Choose two to four candidates")
    available = models.catalog_choices(settings)
    for a in snap.agents.values():
        for choice in [a.choice, *a.choices]:
            available.setdefault(choice.model_id or choice.label, choice)
    for info in snap.catalog:
        if info.backend:
            available.setdefault(info.id, C.Choice(info.backend, info.provider, info.model, info.default_effort, info.id))
    choices = []
    for row in cmd.candidates:
        mid, effort = row.get("model"), row.get("effort", "")
        if (set(row) - {"model", "effort"} or not isinstance(mid, str) or not mid.strip()
                or mid not in available or not isinstance(effort, str)):
            raise ValueError("Choose a listed model and optional effort")
        info = next((m for m in snap.catalog if m.id == mid), None)
        if effort and info and info.efforts and effort not in info.efforts:
            raise ValueError(f"Invalid effort for {mid}")
        choices.append(replace(available[mid], effort=effort or available[mid].effort, name=""))
    return base, pair, choices


def _fresh(a, cwd, group_id, choice):
    return C.Agent(a.id, a.role, a.display, str(cwd), a.fresh_session, choice=choice, choices=[choice],
                   session_key=choice.session_key, tier=a.tier, skills=list(a.skills), worker_only=a.worker_only,
                   mirror_group=group_id, config_like=a.config_like, resume_idle=True, stream_epoch=a.stream_epoch + 1,
                   archived_sessions=[*a.archived_sessions, *a.sessions.values()], model_history=a.model_history)


def _pair(snap, group, agents):
    """Use the same reviewer configuration for every lane, including review opted into at send time."""
    base = agents[group.base_worker]
    template = snap.critic_of(base.id) or next((a for a in snap.by_role(C.Role.CRITIC) if a.is_open), None)
    if not template:
        raise ValueError("Configure a critic before requesting Mirror review")
    for wid, candidate in group.candidates.items():
        if candidate.critic_id:
            continue
        w = agents[wid] = replace(agents[wid], worker_only=False)
        critic = workers.critic_for(snap, w, template)
        if critic.id in snap.agents:
            raise ValueError("Restore the paired critic before requesting review")
        critic.config_like = template.config_like or template.id
        agents[critic.id] = _fresh(critic, w.cwd, group.id, template.choice)
        group.critic_ids.append(critic.id)
        candidate.critic_id = critic.id


def activate(snap, cmd, settings):
    base, pair, choices = validate(snap, cmd, settings)
    if base.proc or (pair and pair.proc):
        raise ValueError("Could not release the prior session")
    workspace = Path(snap.run.workspace).resolve()
    if Path(_git(workspace, "rev-parse", "--show-toplevel")).resolve() != workspace:
        raise ValueError("Mirror requires a Git workspace root")
    head = _git(workspace, "rev-parse", "--verify", "HEAD")
    branches = _git(workspace, "for-each-ref", "--format=%(refname:short)", "refs/heads/orch/mirror").splitlines()
    number = 1
    while (f"mirror-{number}" in snap.mirror_groups or
           any(b.startswith(f"orch/mirror/mirror-{number}/") for b in branches) or
           (Path(snap.run.run_dir) / "mirrors" / f"mirror-{number}").exists()):
        number += 1
    group = C.MirrorGroup(f"mirror-{number}", base_worker=base.id, assignment_id=cmd.assignment_id,
                          task_ref=cmd.assignment_id, review_enabled=cmd.review_enabled, created_at=snap.now)
    agents = {}
    for i, choice in enumerate(choices):
        w = base
        if i:
            roster = replace(snap, agents={**snap.agents, **agents})
            # Legacy runs can have "worker" displayed as "worker-1". Avoid
            # assigning that same public address to another lane as its ID.
            reserved = {roster.public_name(a.id): a for a in roster.by_role(C.Role.WORKER)}
            wid = workers._next_id(replace(roster, agents={**reserved, **roster.agents}))
            w = C.Agent(wid, display=workers._next_display(roster), tier=base.tier,
                        fresh_session=base.fresh_session, skills=base.skills, worker_only=True,
                        config_like=base.config_like or base.id)
        path, branch = _location(snap.run.run_dir, group.id, w.id)
        agents[w.id] = _fresh(w, path, group.id, choice)
        c = C.MirrorCandidate(w.id, model=cmd.candidates[i]["model"], effort=choice.effort,
                              branch=branch, worktree=str(path), worktree_rel=os.path.relpath(path, workspace),
                              base_commit=head)
        if not i and pair:
            agents[pair.id] = _fresh(pair, path, group.id, pair.choice)
            c.critic_id = pair.id
            group.critic_ids.append(pair.id)
        group.worker_ids.append(w.id)
        group.candidates[w.id] = c
    if cmd.review_enabled:
        _pair(snap, group, agents)
    _create_trees(workspace, group)
    data = {"mirror_id": group.id, "worker_ids": group.worker_ids}
    return [C.MirrorProgress(group, tuple(agents.values())), C.CommandReply(cmd.id, data=data)]


def _group(snap, mid, status):
    group = snap.mirror_groups.get(mid)
    if not group or group.status != status:
        raise ValueError(f"Choose a mirror group in state {status}")
    return group


def _members(c):
    return [c.worker_id] + ([c.critic_id] if c.critic_id else [])


def _retire(snap, c, lifecycle=C.Lifecycle.CLOSED):
    ids = _members(c)
    return ([C.SetLifecycle(aid, lifecycle) for aid in ids] +
            [C.Drop(m.id, C.DropReason.WORKER_CLOSED) for m in snap.messages.values()
             if m.recipient in ids and (m.open or m.status == C.MessageStatus.WAITING) and not m.drop])


def cancel_members(snap, cmd):
    group = _group(snap, cmd.mirror_id, "armed")
    for c in group.candidates.values():
        for aid in _members(c):
            _idle(snap, snap.agents[aid], group.id)
    return [snap.agents[i] for i in _members(group.candidates[group.base_worker])]


def cancel(snap, cmd):
    members = cancel_members(snap, cmd)
    if any(a.proc for a in members):
        raise ValueError("Could not release the comparison session")
    group = snap.mirror_groups[cmd.mirror_id]
    restored = tuple(_fresh(a, snap.run.workspace, "", a.choice) for a in members)
    actions, candidates = [], {}
    for wid, c in group.candidates.items():
        if wid != group.base_worker:
            actions.extend(_retire(snap, c))
            candidates[wid] = replace(c, status="retired")
        else:
            candidates[wid] = replace(c, status="cancelled")
    group = replace(group, status="cancelled", rounds_remaining=0, candidates=candidates, completed_at=snap.now)
    return [C.MirrorProgress(group, restored), *actions, C.CommandReply(cmd.id)]


def delete(snap, cmd):
    group = _group(snap, cmd.mirror_id, "selected")
    c = group.candidates.get(cmd.worker_id)
    if not c or c.worker_id != cmd.worker_id or c.status != "retired" or group.winner_id == c.worker_id:
        raise ValueError("Choose an inactive losing candidate")
    for aid in _members(c):
        a = snap.agents[aid]
        if a.lifecycle != C.Lifecycle.CLOSED or a.proc or snap.open_jobs(aid) or a.mirror_group != group.id:
            raise ValueError("Candidate is still active")
    _check_tree(snap, group, c)
    _remove(snap.run.workspace, c)
    updated = replace(c, status="deleted", deleted_at=snap.now)
    group = replace(group, candidates={**group.candidates, c.worker_id: updated})
    return [C.MirrorProgress(group), *_retire(snap, c, C.Lifecycle.DELETED), C.CommandReply(cmd.id)]


def _review_prompt(snap, group):
    text = group.critic_instructions or f"Check the result against this request.\n{group.instruction}"
    card = snap.work_board.items.get(group.assignment_id)
    rubric = snap.rubrics.get(card.rubric_id or f"rubric-{card.id}") if card else None
    if rubric and rubric.assignment_id == card.id:
        for v in boards.rubric_for(rubric, C.Role.CRITIC, assigned=True):
            if v.approved_by:
                nodes = [dict(id=n.id, parent=n.parent, order=n.order, text=n.text, weight=n.weight)
                         for n in v.nodes.values()]
                text += f"\n\nApproved criteria v{v.rubric_version}\n" + json.dumps(nodes, ensure_ascii=False)
    # Never include a report, model label or per-lane roster in a review request.
    names = {c.model for c in group.candidates.values()}
    names.update(snap.agents[w].choice.model for w in group.worker_ids)
    for name in sorted(filter(bool, names), key=len, reverse=True):
        text = re.sub(r"(?<!\w)" + re.escape(name) + r"(?!\w)", "[redacted]", text, flags=re.I)
    return text


def dispatch(snap, message):
    """Consume the round and create all inputs atomically. Only the initial assignment fans out."""
    base = snap.agents[message.recipient]
    original = _group(snap, base.mirror_group, "armed")
    if original.base_worker != base.id or original.rounds_remaining != 1:
        raise ValueError("Dispatch the comparison to its base worker")
    group = replace(original, status="running", rounds_remaining=0, started_at=snap.now,
                    instruction=message.body, critic_instructions=message.critic_instructions,
                    review_enabled=original.review_enabled or message.review,
                    critic_ids=list(original.critic_ids),
                    candidates={w: replace(c, status="running", started_at=snap.now)
                                for w, c in original.candidates.items()})
    agents = {wid: snap.agents[wid] for wid in group.worker_ids}
    if group.review_enabled:
        _pair(snap, group, agents)
        group.review_prompt = _review_prompt(snap, group)
    sends = []
    for wid, c in group.candidates.items():
        _check_tree(snap, group, c)
        mid = message.id if wid == base.id else f"{message.id}-{wid}"
        sends.append(C.Send(replace(message, id=mid, recipient=wid, review=False, critic_instructions="",
                                    mirror_id=group.id)))
    return [C.MirrorProgress(group, tuple(agents.values())), *sends]


def _comparison(group):
    lines = [f"Mirror {group.id} comparison for {group.assignment_id or group.base_worker}", group.instruction]
    for c in group.candidates.values():
        lines.extend([f"{c.worker_id} ({c.model} {c.effort}) — {c.status}",
                      f"{c.branch} at {c.head_commit} in {c.worktree}",
                      c.diff_stat, "\n".join(c.changed_files),
                      f"=== Worker Response ({c.worker_id}) ===\n{c.worker_output}"])
        if c.critic_output:
            lines.append(f"=== Critic Review ({c.critic_id}) ===\n{c.critic_output}")
    lines.append(f'Compare the evidence and call select_mirror_winner(mirror_id="{group.id}", '
                 'winner=<worker ID>, reason=<why>). Ask the winner to integrate any needed changes '
                 'through the normal workflow. Selection leaves the main workspace unchanged.')
    return "\n\n".join(filter(None, lines))


def result(snap, ev):
    """Return None for unrelated events. A question or background job defers completion."""
    if not isinstance(ev, (C.TurnEnded, C.AgentFailed, C.SendFailed, C.ProcessExited)):
        return None
    a = snap.agents.get(ev.agent)
    group = snap.mirror_groups.get(a.mirror_group) if a else None
    if not group:
        return None
    # A CLI death can emit both a failed TurnEnded and a ProcessExited. The
    # second event must never schedule recovery for a terminal candidate.
    if isinstance(ev, C.ProcessExited) and ev.reported and group.status in ("running", "awaiting_selection"):
        return []
    if group.status != "running":
        return None
    worker = a.role == C.Role.WORKER
    c = next((c for c in group.candidates.values() if a.id in _members(c)), None)
    if not c or c.status != ("running" if worker else "reviewing"):
        return None
    if isinstance(ev, C.ProcessExited) and (ev.asked or a.proc):
        return None
    if isinstance(ev, C.TurnEnded):
        t = snap.turns[a.id]
        if t.triggers == [C.Trigger.USER_CHAT] or C.TextKey.HANDOVER_WRITE in t.keys:
            return None
        if C.Trigger.MANAGER in t.triggers and not any(
                snap.messages[mid].mirror_id == group.id for mid in t.started_by + t.joined if mid in snap.messages):
            return None  # A direct follow-up keeps its normal reply route.
        if (any(g.agent == a.id and (g.is_open or g.source_turn == t.id) and g.answerer
                for g in snap.gates.values()) or snap.open_jobs(a.id)
                or any(m.question_id and not m.taken_at for m in snap.waiting_for(a.id))):
            return []
        failed = t.status != C.TurnStatus.OK or not t.text.strip()
        body = t.text or t.detail or str(t.error or "No result returned")
    else:
        failed = True
        body = getattr(ev, "detail", "") or getattr(ev, "why", "") or "Session failed"
    c = replace(c, worker_output=body) if worker else replace(c, critic_output=body)
    actions = []
    if failed:
        actions.extend(C.Drop(m.id, C.DropReason.CANCELLED) for m in snap.messages.values()
                       if m.recipient == a.id and m.open)
    if worker and not failed and group.review_enabled:
        c.status = "reviewing"
        actions.append(C.Send(C.Message(C.new_id("mirror-review", ev), snap.manager.id, c.critic_id,
                                        group.review_prompt, trigger=C.Trigger.MANAGER, when_idle=True,
                                        mirror_id=group.id)))
    else:
        c.status = "failed" if failed else "completed"
        c.completed_at = snap.now
    group = replace(group, candidates={**group.candidates, c.worker_id: c})
    if all(x.status in ("completed", "failed") for x in group.candidates.values()):
        group.status, group.completed_at = "awaiting_selection", snap.now
        group.candidates = {w: _snapshot(snap, group, x) for w, x in group.candidates.items()}
        actions.append(C.Send(C.Message(C.new_id("mirror-comparison", ev), C.ORCH, snap.manager.id,
                                        _comparison(group), urgent=True, combined=True, when_idle=True)))
    return [C.MirrorProgress(group), *actions]


def select(snap, actor, mirror_id, winner, reason=""):
    if not snap.manager or snap.manager.id != actor:
        raise ValueError("Only the manager can choose a winner")
    group = _group(snap, mirror_id, "awaiting_selection")
    if winner not in group.candidates:
        raise ValueError("Choose a worker ID from this comparison")
    _check_tree(snap, group, group.candidates[winner])
    actions, candidates, active = [], {}, []
    for wid, c in group.candidates.items():
        if wid == winner:
            active = [replace(snap.agents[i], mirror_group="") for i in _members(c)]
        else:
            actions.extend(_retire(snap, c))
        candidates[wid] = replace(c, status="selected" if wid == winner else "retired")
    group = replace(group, status="selected", candidates=candidates, winner_id=winner,
                    selection_reason=reason, selected_by=actor, selected_at=snap.now)
    return [C.MirrorProgress(group, tuple(active)), *actions]
