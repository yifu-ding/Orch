"""Boards: long-lived state in files that agents edit in place, instead of re-writing it in every reply (batch B3).

The golden board (one file per project, `.orch/golden.md` by default) holds the rules, the user's preferences and the
key decisions. The manager owns it and edits it in place; every agent reads it (orch adds it at the end of a message
when it changed, at a new session, and now and then; orch/reminders.py `golden_board`).

The step checklist (one file per milestone, `checklist-m<N>.md` in the critic's folder) holds the critic's plan and
its checklist together. The critic edits it in place:

    ## Standing rules              items that hold for every step
    - [x] protected files unchanged

    ## Step 1: validate the labels  one section per step, in order
    - [x] 40 of 40 labels checked
    - [ ] disagreements listed

A step is done when every one of its items is `[x]`; a step with no items yet counts as done only when its heading is
marked (`## [x] Step 1: …`). PASS needs every step done and every standing item ticked. The worker never sees it.
"""
from __future__ import annotations

import copy
import hashlib
import json
from collections import defaultdict, deque
from dataclasses import replace
import re
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from .report import CHECKBOX
from .runtime import contracts as C

GOLDEN_LIMIT = 8000  # characters; above it the board warns and the manager is asked once to prune
CHECKLIST_CAP = 25  # items in the current step's list (standing rules included); above it the critic is asked once to merge

GOLDEN_HEAD = ("# Golden board\n\n"
               "<!-- The rules, preferences and key decisions for this work. Every agent reads it as standing rules. "
               "One short line per entry, written about the work; merge entries that overlap and remove what no "
               "longer holds. -->\n\n"
               "## Boundaries\n\n"
               "<!-- Hard limits the worker must keep (read-only sources, no commits or pushes). Only this section "
               "goes to the worker. -->\n")

CHECKLIST_HEAD = ("# Checklist\n\n"
                  "Reminder: Use one level-two heading named Step N: … per step, in order, with items written "
                  "as - [ ] or - [x] lines. A step is done when all its items are [x]. For a step with no items, "
                  "put [x] before Step in its heading to mark it done. Items in the Standing rules section "
                  "apply to every step. Edit this file in place; don't paste it into replies.\n")

_COMMENT = re.compile(r"<!--.*?(?:-->|\Z)", re.S)
_HEADING = re.compile(r"^\s{0,3}#{2,4}\s+(.*?)\s*#*\s*$")
_CHECKLIST_HEADING = re.compile(r"^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$")
_MARK = re.compile(r"^\[( |x|X|✓|✔)\]\s*")
_STEP = re.compile(r"(?i)^(?:step|task)\b")  # a task of the manager's board is a step (docs/pairs.md)


def digest(text: str) -> str:
    return hashlib.sha1((text or "").encode("utf-8")).hexdigest()[:16]


def read(path: Optional[Path]) -> str:
    try:
        return Path(path).read_text(encoding="utf-8") if path else ""
    except OSError:
        return ""


# --------------------------------------------------------------------------- the golden board


def ensure_golden(path: Path) -> bool:
    """Create the golden board with its header if it does not exist yet (True when created)."""
    path = Path(path)
    if path.exists():
        return False
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(GOLDEN_HEAD, encoding="utf-8")
    return True


def golden_body(text: str) -> str:
    """The board as agents read it: no comments, no top title; '' when nothing is on it yet."""
    body = _COMMENT.sub("", text or "").strip()
    lines = body.split("\n")
    if lines and re.match(r"^#\s+\S", lines[0]):
        lines = lines[1:]
    # a board of only headings (the template's empty Boundaries section) holds nothing yet
    if not any(l.strip() and not _HEADING.match(l) for l in lines):
        return ""
    return "\n".join(lines).strip()


def boundaries(body: str) -> str:
    """The "## Boundaries" section of a board body (without its heading): what the worker is sent; '' when none."""
    out: List[str] = []
    on = False
    for line in (body or "").split("\n"):
        m = _HEADING.match(line)
        if m and line.lstrip().startswith("##") and not line.lstrip().startswith("###"):
            on = m.group(1).strip().lower() == "boundaries"
            continue
        if on:
            out.append(line)
    return "\n".join(out).strip()


# --------------------------------------------------------------------------- the step checklist


def _item(line: str) -> Optional[Tuple[bool, str]]:
    m = CHECKBOX.match(line)
    return (m.group(1) != " ", line[m.end():].strip()) if m else None


def parse_checklist(text: str) -> Dict[str, Any]:
    """{"steps": [{title, mark, items: [(done, text)]}], "standing": [(done, text)]}. A file without step sections
    is one step (the whole list)."""
    steps: List[Dict[str, Any]] = []
    standing: List[Tuple[bool, str]] = []
    # Each task owns its deeper rubric subsections, until a sibling or ancestor heading.
    sections: List[Tuple[int, List[Tuple[bool, str]]]] = []
    for ln in _COMMENT.sub("", text or "").split("\n"):
        h = _CHECKLIST_HEADING.match(ln)
        if h:
            level = len(h.group(1))
            while sections and sections[-1][0] >= level:
                sections.pop()
            title = h.group(2).strip()
            m = _MARK.match(title)
            plain = title[m.end():].strip() if m else title
            if level > 1 and _STEP.match(plain):
                cur = {"title": plain, "mark": (m.group(1) != " ") if m else None, "items": []}
                steps.append(cur)
                sections.append((level, cur["items"]))
            elif plain.casefold() == "standing rules":
                sections.append((level, standing))
            continue
        it = _item(ln)
        if it:
            (sections[-1][1] if sections else standing).append(it)
    if not steps and standing:  # a plain list, without steps: the whole list is the current step's
        steps, standing = [{"title": "the current step", "mark": None, "items": standing, "implicit": True}], []
    return {"steps": steps, "standing": standing}


def step_done(s: Dict[str, Any]) -> bool:
    """All its items are [x]. A heading marked `[ ]` keeps a step open (written for an older-protocol plan that had
    not ticked it); a step without items is done only when its heading is marked `[x]`."""
    items = s.get("items") or []
    if s.get("mark") is False:
        return False
    return all(d for d, _ in items) if items else bool(s.get("mark"))


def current_index(ck: Dict[str, Any]) -> int:
    """The step the work is on: the first one not done (the last one when all are done); -1 without steps."""
    steps = ck.get("steps") or []
    for i, s in enumerate(steps):
        if not step_done(s):
            return i
    return len(steps) - 1


def plan_lines(ck: Dict[str, Any]) -> str:
    """The steps as plan lines ("- [x] Step 1: …"), '' without steps (a plain list is no plan)."""
    if all(s.get("implicit") for s in ck.get("steps") or []):
        return ""
    return "\n".join(f"- [{'x' if step_done(s) else ' '}] {s['title']}" for s in ck.get("steps") or [])


def current_list(ck: Dict[str, Any]) -> str:
    """The checklist that gates the current step: the standing rules and the current step's items."""
    i = current_index(ck)
    items = list(ck.get("standing") or []) + (list(ck["steps"][i]["items"]) if i >= 0 else [])
    return "\n".join(f"- [{'x' if d else ' '}] {t}" for d, t in items)


def _lines(items: List[Tuple[bool, str]]) -> str:
    return "\n".join(f"- [{'x' if d else ' '}] {t}" for d, t in items or [])


def render_checklist(ck: Dict[str, Any]) -> str:
    out = [CHECKLIST_HEAD]
    steps = ck.get("steps") or []
    if steps and all(s.get("implicit") for s in steps):  # a plain list stays a plain list
        return CHECKLIST_HEAD + "\n" + _lines(list(ck.get("standing") or []) + list(steps[0]["items"])) + "\n"
    if ck.get("standing"):
        out.append("## Standing rules\n\n" + "\n".join(f"- [{'x' if d else ' '}] {t}" for d, t in ck["standing"]) + "\n")
    for s in steps:
        mark = "[ ] " if s.get("mark") is False else "[x] " if s.get("mark") and not s.get("items") else ""
        body = "\n".join(f"- [{'x' if d else ' '}] {t}" for d, t in s.get("items") or [])
        out.append(f"## {mark}{s['title']}\n" + (f"\n{body}\n" if body else ""))
    return "\n".join(out)


def _norm(title: str) -> str:
    t = re.sub(r"(?i)^step\s*\d*\s*[:.)–—-]?\s*", "", title or "")
    return re.sub(r"\W+", " ", t.lower()).strip()


def merge_blocks(old: Optional[Dict[str, Any]], plan: str, checklist: str) -> Dict[str, Any]:
    """The file after a reply that still wrote a `<plan>` and/or `<checklist>` block (the older protocol): the plan
    sets the steps (done steps keep only their mark; open ones keep their items, matched by title), the checklist
    becomes the current step's items."""
    ck = copy.deepcopy(old) if old else {"steps": [], "standing": []}
    cur: Optional[int] = None
    if plan.strip():
        by = {_norm(s["title"]): s for s in ck.get("steps") or []}
        steps = []
        for i, ln in enumerate(x for x in plan.split("\n") if CHECKBOX.match(x)):
            done, title = _item(ln)
            title = title if _STEP.match(title) else f"Step {i + 1}: {title}"
            o = by.get(_norm(title))
            # the plan's own mark holds: a done step needs no items, an open one stays open until the plan ticks it
            steps.append({"title": title, "mark": done, "items": [] if done else list((o or {}).get("items") or [])})
            if not done and cur is None:
                cur = i
        ck["steps"] = steps
    if checklist.strip():
        items = [it for it in (_item(x) for x in checklist.split("\n")) if it]
        if not ck["steps"]:
            ck["steps"] = [{"title": "the current step", "mark": None, "items": [], "implicit": True}]
        if cur is None:
            cur = current_index(ck) if not plan.strip() else len(ck["steps"]) - 1
        ck["steps"][cur]["items"] = items
    return ck


# Assignment order is a presentation order. Edges alone control readiness.
def flow_dependencies(items):
    """Project implicit v1 lanes as in zihao-jing/Orch#7. A parallel card joins its predecessor."""
    result, previous, active = {}, [], []
    for item in items:
        if item.status == C.MilestoneStatus.DROPPED:
            continue
        if item.kind == C.AssignmentKind.PARALLEL and result:
            peer = next(reversed(result))
            if not active:
                active = [peer]
            inherited = result[peer]
            active.append(item.id)
        elif item.status == C.MilestoneStatus.CURRENT:
            inherited = previous
            active.append(item.id)
        else:
            inherited = active or previous
            previous, active = [item.id], []
        result[item.id] = list(inherited if item.flow_after is None else item.flow_after)
    return result


def ready_assignments(board: C.WorkBoard) -> List[str]:
    """Stages and approval gates have no bearing on dependency readiness."""
    edges = flow_dependencies(board.items.values())
    done = {k for k, v in board.items.items() if v.status == C.MilestoneStatus.DONE}
    return [k for k, parents in edges.items()
            if board.items[k].status == C.MilestoneStatus.PENDING and done.issuperset(parents)]


def flow_revision(items):
    body = [(m.id, m.status, m.flow_after) for m in items]
    return hashlib.sha256(json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


def stages(ids, after):
    """Topological columns with stable row order inside each column."""
    if not isinstance(after, dict) or len(set(ids)) != len(ids) or set(ids) != set(after):
        raise ValueError("Include every live assignment exactly once")
    children = defaultdict(list)
    counts = {}
    for key, parents in after.items():
        if (not isinstance(parents, list) or any(not isinstance(p, str) or p not in after for p in parents)
                or key in parents or len(set(parents)) != len(parents)):
            raise ValueError(f"{key}: choose distinct existing predecessors other than itself")
        counts[key] = len(parents)
        for p in parents:
            children[p].append(key)
    ready = deque(k for k in ids if not counts[k])
    level = {}
    while ready:
        key = ready.popleft()
        level[key] = 1 + max((level[p] for p in after[key]), default=-1)
        for child in children[key]:
            counts[child] -= 1
            if counts[child] == 0:
                ready.append(child)
    if len(level) != len(ids):
        raise ValueError("Assignments form a cycle. Remove a dependency")
    columns = [[] for _ in range(max(level.values(), default=-1) + 1)]
    for key in ids:
        columns[level[key]].append(key)
    return columns


def valid_flow(ids, dependencies):
    try:
        stages(ids, dependencies)
        return True
    except (ValueError, TypeError):
        return False


def _bypass(edges, source):
    for key, parents in edges.items():
        if source in parents:
            rest = [p for p in parents if p != source]
            edges[key] = rest + [p for p in edges[source] if not any(r == p or p in edges[r] for r in rest)]


def move_stage(ids, after, source, target, mode):
    """Splice only incident edges. Rebuilding whole columns would connect independent branches."""
    if mode not in ("before", "after", "parallel", "parallel-above", "number-above", "number-below"):
        raise ValueError("Unknown drag mode")
    live = [i for i in ids if i in after]
    columns = stages(live, after)
    if source not in after or target not in after:
        raise ValueError("Choose two live assignments")
    edges = copy.deepcopy(after)
    if source == target:
        return list(ids), edges
    peers = next(group for group in columns if target in group)
    parallel = mode.startswith("parallel")
    below = mode in ("after", "parallel", "number-below")
    slots = live
    if parallel and source in peers:
        slots = peers
    elif not mode.startswith("number-"):
        _bypass(edges, source)
        if mode == "before":
            edges[source], edges[target] = edges[target][:], [source]
        else:
            edges[source] = edges[target][:] if parallel else [target]
            for key, parents in edges.items():
                if key != source and target in parents:
                    i = parents.index(target)
                    if parallel:
                        parents.insert(i + int(below), source)
                    else:
                        parents[i] = source
    rows = [k for k in slots if k != source]
    rows.insert(rows.index(target) + int(below), source)
    it, selected = iter(rows), set(slots)
    order = [next(it) if k in selected else k for k in ids]
    stages(live, edges)
    return order, edges


def update_flow(board, ids, dependencies, base):
    if base != board.flow_revision:
        raise ValueError("Stale flow_revision. Reload the assignment board")
    if len(ids) != len(board.items) or set(ids) != set(board.items):
        raise ValueError("Include every assignment ID exactly once")
    stages([k for k in ids if board.items[k].status != C.MilestoneStatus.DROPPED], dependencies)
    items = {k: replace(board.items[k], order=i, flow_after=list(dependencies.get(k, [])))
             for i, k in enumerate(ids)}
    return replace(board, items=items, flow_revision=flow_revision(items.values()))


def upsert_assignment(board, assignment_id="", *, now=0.0, base=None, **patch):
    """Create or patch one named card. Omitted keys survive, including user-edited dependencies."""
    if base is not None and base != board.flow_revision:
        raise ValueError("Stale flow_revision. Reload the assignment board")
    if assignment_id == "":
        n = len(board.items) + 1
        while f"a{n}" in board.items:
            n += 1
        assignment_id = f"a{n}"
    if not isinstance(assignment_id, str) or not re.fullmatch(r"[\w.-]+", assignment_id):
        raise ValueError("Use letters, digits, underscores, dots or hyphens in assignment_id")
    extra = patch.keys() - {"title", "kind", "status", "parent", "order", "description", "milestone_id",
                            "assignees", "flow_after", "artifacts"}
    if extra:
        raise ValueError(f"Unsupported assignment fields: {sorted(extra)}. Review belongs on send_message")
    old = board.items.get(assignment_id)
    card = replace(old or C.WorkItem(assignment_id, created=now, order=len(board.items)),
                   updated=now, **copy.deepcopy(patch))
    for field in ("title", "parent", "description", "milestone_id"):
        if not isinstance(getattr(card, field), str):
            raise ValueError(f"{field} must be text")
    if not card.title.strip():
        raise ValueError("Provide a nonempty title for a new assignment")
    for field in ("assignees", "artifacts", "flow_after"):
        values = getattr(card, field)
        if field == "flow_after" and values is None:
            continue
        if (not isinstance(values, list) or any(not isinstance(v, str) or not v.strip() for v in values)
                or len(set(values)) != len(values)):
            raise ValueError(f"{field} must be a list of distinct nonempty strings")
    if old and "kind" in patch and "flow_after" not in patch and card.kind != old.kind:
        card.flow_after = None
    if type(card.order) is not int or card.order < 0:
        raise ValueError("order must be a nonnegative integer")
    card.kind, card.status = C.AssignmentKind(card.kind), C.MilestoneStatus(card.status)
    parent, seen = card.parent, {card.id}
    while parent:
        if parent in seen or parent not in board.items:
            raise ValueError("parent must name an existing assignment without creating a cycle")
        seen.add(parent)
        parent = board.items[parent].parent
    items = dict(board.items)
    items[card.id] = card
    if "order" in patch:
        keys = [k for k in items if k != card.id]
        keys.insert(card.order, card.id)
        items = {k: replace(items[k], order=i) for i, k in enumerate(keys)}
    if old and old.status != card.status and card.status == C.MilestoneStatus.DROPPED:
        edges = flow_dependencies(board.items.values())
        _bypass(edges, card.id)
        for key, parents in edges.items():
            if key != card.id:
                items[key] = replace(items[key], flow_after=parents)
    edges = flow_dependencies(items.values())
    stages(list(edges), edges)
    # Freeze defaults so later status changes cannot silently alter the graph.
    items = {k: replace(v, flow_after=edges.get(k, [])) for k, v in items.items()}
    return replace(board, items=items, flow_revision=flow_revision(items.values()))


# Rubrics are flat maps keyed by stable IDs. Even very deep trees serialize without recursion.
_LIST_ITEM = re.compile(r"^( *)(?:[-*+]|\d+[.)])\s+(.*)$")
_NODE_ID = re.compile(r"\s*<!--\s*id:\s*([\w.-]+)\s*-->\s*$")


def parse_rubric(markdown, previous=None, *, used_ids=()):
    """Match explicit editor IDs, then unchanged labels, then edits at the same parent/position."""
    if not isinstance(markdown, str):
        raise ValueError("Provide a nested Markdown list, or empty text for zero criteria")
    previous = previous or {}
    rows, stack, counts, reserved = [], [], defaultdict(int), set()
    for line_no, line in enumerate(markdown.splitlines(), 1):
        if not line.strip():
            continue
        match = _LIST_ITEM.match(line.expandtabs(4))
        if not match:
            raise ValueError(f"Line {line_no}: expected a Markdown list item")
        indent, text = len(match[1]), match[2].strip()
        while stack and stack[-1][0] > indent:
            stack.pop()
        if stack and stack[-1][0] == indent:
            stack.pop()
        elif rows and indent <= rows[-1][0]:
            raise ValueError(f"Line {line_no}: align with a previous list level")
        parent = stack[-1][1] if stack else None
        marker = _NODE_ID.search(text)
        key = marker[1] if marker else ""
        if marker:
            if key not in previous or key in reserved:
                raise ValueError(f"Line {line_no}: unknown or duplicate rubric node ID")
            reserved.add(key)
            text = text[:marker.start()].strip()
        if not text:
            raise ValueError(f"Line {line_no}: empty criterion")
        stack.append((indent, len(rows)))
        rows.append((indent, parent, counts[parent], text, key))
        counts[parent] += 1
    by_text, by_position = defaultdict(deque), {}
    for node in previous.values():
        if node.id not in reserved:
            by_text[node.text].append(node.id)
        by_position[node.parent, node.order] = node.id
    keys = []
    for _, _, _, text, key in rows:
        key = key or (by_text[text].popleft() if by_text[text] else "")
        keys.append(key)
        if key:
            reserved.add(key)
    taken = set(used_ids) | set(previous)
    nodes, n = {}, 0
    for i, (_, p, order, text, _) in enumerate(rows):
        parent = keys[p] if p is not None else ""
        key = keys[i] or by_position.get((parent, order))
        if not keys[i] and (not key or key in reserved):
            n += 1
            while f"n{n}" in taken:
                n += 1
            key = f"n{n}"
        keys[i] = key
        nodes[key] = C.RubricNode(key, text, parent, order)
    return nodes


def format_rubric_markdown(nodes: Dict[str, C.RubricNode], *, include_ids: bool = False) -> str:
    """Render criteria in outline order without recursing down deep trees."""
    if not nodes:
        return "*(No criteria)*"
    children = defaultdict(list)
    for node in sorted(nodes.values(), key=lambda n: (n.order, n.id)):
        children[node.parent].append(node)
    stack = [(node, 0) for node in reversed(children[""])]
    lines = []
    while stack:
        node, depth = stack.pop()
        marker = f"[{node.id}] " if include_ids else ""
        lines.append(f"{'  ' * depth}- {marker}{node.text}")
        stack.extend((child, depth + 1) for child in reversed(children.get(node.id, ())))
    return "\n".join(lines)


def format_rubric_diff_summary(diff: C.RubricDiff) -> str:
    # Rewording criteria retains their IDs. Make clear that the scope did not grow.
    if diff.edited and not (diff.added or diff.moved or diff.removed):
        return f"0 added, {len(diff.edited)} edited"
    changes = (("added", diff.added), ("edited", diff.edited),
               ("moved", diff.moved), ("removed", diff.removed))
    return ", ".join(f"{len(ids)} {label}" for label, ids in changes if ids) or "no structural changes"


def rubric_diff(old, new):
    diff = C.RubricDiff(added=[i for i in new if i not in old], removed=[i for i in old if i not in new])
    for key, node in new.items():
        prior = old.get(key)
        if prior:
            if node.text != prior.text:
                diff.edited.append(key)
            if (node.parent, node.order) != (prior.parent, prior.order):
                diff.moved.append(key)
    return diff


def propose_rubric(rubric, markdown, reason="", *, author="manager", night=False, now=0.0, base=None):
    """Append a version. Day proposals are compared to the last active tree even after several edits."""
    if base is not None and base != len(rubric.versions):
        raise ValueError("Rubric changed. Reload the latest version")
    if not isinstance(reason, str) or (night and not reason.strip()):
        raise ValueError("Provide a reason for a Night Mode proposal")
    latest = rubric.versions[-1].nodes if rubric.versions else {}
    nodes = parse_rubric(markdown, latest, used_ids=(k for v in rubric.versions for k in v.nodes))
    number = len(rubric.versions) + 1
    version = C.RubricVersion(number, nodes, rubric.active_version, rubric_diff(rubric.nodes, nodes),
                              author, reason, night, now, author if night else "", now if night else 0.0)
    return replace(rubric, versions=rubric.versions + [version], pending_version=0 if night else number,
                   active_version=number if night else rubric.active_version, updated=now,
                   edited_by=list(dict.fromkeys(rubric.edited_by + [author])))


def approve_rubric(rubric, version, now):
    if type(version) is not int or not rubric.pending_version or version != rubric.pending_version:
        raise ValueError("Approve only the current pending rubric version")
    approved = replace(rubric.versions[-1], approved_by=C.USER, approved_at=now)
    return replace(rubric, versions=rubric.versions[:-1] + [approved], updated=now,
                   active_version=version, pending_version=0)


def format_work_board_markdown(work_board: C.WorkBoard) -> str:
    """Render `work_board` into a clean `## Assignments` Markdown section."""
    items = sorted(work_board.items.values(), key=lambda it: (it.order, it.id))
    lines = ["## Assignments"]
    if not items:
        lines.append("")
        lines.append("*(No assignments yet)*")
        return "\n".join(lines) + "\n"
    for item in items:
        status = item.status.value if hasattr(item.status, "value") else str(item.status)
        meta: List[str] = [f"status: {status}"]
        if item.assignees:
            meta.append(f"assignees: {', '.join(item.assignees)}")
        if item.flow_after:
            meta.append(f"after: {', '.join(item.flow_after)}")
        lines.append(f"- **{item.id}** — {item.title} ({'; '.join(meta)})")
        desc = (item.description or "").strip()
        if desc:
            for dline in desc.splitlines():
                lines.append(f"  {dline}")
    return "\n".join(lines) + "\n"


_H2_HEADING_RE = re.compile(r"(?m)^##\s+(.*?)\s*$")


def sync_work_board_markdown(existing_text: str, work_board: C.WorkBoard) -> str:
    """Replace or insert the `## Assignments` section in `task-board.md`, preserving all other sections."""
    section = format_work_board_markdown(work_board).rstrip() + "\n"
    text = existing_text or ""
    if not text.strip():
        return "# Task Board\n\n" + section
    matches = list(_H2_HEADING_RE.finditer(text))
    for i, m in enumerate(matches):
        if m.group(1).strip().lower() == "assignments":
            start = m.start()
            end = matches[i + 1].start() if i + 1 < len(matches) else len(text)
            before = text[:start].rstrip("\n")
            after = text[end:].lstrip("\n")
            parts = []
            if before:
                parts.append(before)
            parts.append(section.rstrip("\n"))
            if after:
                parts.append(after.rstrip("\n"))
            return "\n\n".join(parts) + "\n"
    return text.rstrip("\n") + "\n\n" + section


def rubric_for(rubric, role, *, assigned=False):
    """The review caller must establish the specific assignment. Never infer it from a dispatch."""
    if role in (C.USER, C.Role.FIXER, C.Role.MANAGER):
        return copy.deepcopy(rubric.versions)
    if role == C.Role.CRITIC and assigned and rubric.active_version:
        return [copy.deepcopy(rubric.versions[rubric.active_version - 1])]
    return []
