"""Single-Service Multi-Project Hub, Deterministic Team Roster, Hierarchical FS & Git APIs (Task 16 / v2.1).

Allows one `aiohttp` Board/Hub service to register, list, add, browse, switch, and remove multiple
Projects/Workspaces via `GET / POST /api/hub/workspaces`, route `?project=<id>` / `X-Orch-Project`
across all HTTP and WebSocket endpoints (in-process slots or loopback forwarding to sibling v2
servers), serve hierarchical filesystem (`api/hub/fs`) and Git (`api/hub/git`) APIs, and enforce
deterministic Team Roster ordering (`Manager -> Workers+paired Critics -> Monitor/Fixer/Auditor`).

Safety invariants:
- Strictly refuses protected v1 fallback `/chatgpt_nas/jingzihao/lctx_agent/Orch` and active
  protected port `8767`.
- All proxy forwarding targets strictly loopback hosts (`127.0.0.1`, `localhost`, `::1`) and
  excludes protected ports.
- All filesystem and git operations are strictly confined to the project workspace root, blocking
  `..`, symlink escapes, `.git` internals, `.orch/settings.yaml`, `.orch/agents/*`, `.orch/runs/*`,
  and secret files.
"""
from __future__ import annotations

import difflib
import hashlib
import ipaddress
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Mapping, Optional, Sequence, Set, Tuple
from urllib.parse import quote, urlparse

from ..recorder import read_json
from .contracts import (
    CONTRACT_VERSION, Choice, CloseGate, CommandReply, Gate, GateKind, Lifecycle, Message, OpenGate,
    PauseRun, ResumeRun, Role, RunInfo, SetAgentAlias, SetFixerTimer, SwitchModel, WorkerAdd, WorkerClose,
    WorkerDelete, WorkerReopen, WorkerRestore, CriticAdd, clean_display_name, public_state,
    reply_json, to_dict, validate_agent_alias,
)

PROTECTED_WORKSPACES: Tuple[Path, ...] = (
    Path("/chatgpt_nas/jingzihao/lctx_agent/Orch").resolve(),
)
PROTECTED_PORTS: frozenset[int] = frozenset({8767})
DEFAULT_SIBLING_PORTS: Tuple[int, ...] = (8765, 8766)
_LOOPBACK_HOSTS: frozenset[str] = frozenset({"127.0.0.1", "localhost", "::1"})

MAX_FS_FILE_BYTES = 4 << 20  # 4 MiB
MAX_SEARCH_FILE_BYTES = 512 * 1024  # 512 KiB
FS_WALK_LIMIT = 4000
FS_SEARCH_DEFAULT_LIMIT = 100
FS_SEARCH_MAX_LIMIT = 200

_PROJECT_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")
_SAFE_ID_SUB_RE = re.compile(r"[^A-Za-z0-9_.-]+")
_SAFE_GIT_REF_RE = re.compile(r"^[A-Za-z0-9._/~^@\-]{1,128}$")
_NUM_SUFFIX_RE = re.compile(r"^(.+?)-(\d+)$")

_SECRET_BASENAMES = {
    ".env", ".npmrc", ".netrc", ".pypirc", ".git-credentials",
    "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa",
    "credentials.json", "secrets.yaml", "secrets.yml", "secrets.json",
}
_SECRET_SUFFIXES = (".pem", ".key", ".p12", ".pfx", ".jks", ".keystore")
_BLOCKED_DIRS = {".git", ".ssh", ".aws", ".gnupg"}
_HIDDEN_HARNESS_AND_TOOL_DIRS = {
    ".agents", ".claude", ".codex", ".qoder", ".qwen", ".opencode", ".gemini", ".cursor",
    ".vscode", ".idea", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".vitest",
}
_ORCH_DOCS = {"goal.md", "golden.md", "artifacts.json", "bug-notes.md"}
AUTO_CREATE_MD_DEFAULTS: Dict[str, str] = {
    ".orch/goal.md": "# Project Goal\n\n",
    ".orch/golden.md": "# Golden Board\n\n",
    "task-board.md": "# Task Board\n\n",
    "milestones.md": "# Milestones\n\n",
    ".orch/bug-notes.md": "# Bug Notes\n\n",
}


def ensure_auto_create_md(target: Path, disp: str) -> bool:
    """Auto-create one of the 5 canonical workspace Markdown files with its minimal heading if missing.
    FIFO/pipe-safe: checks `stat.S_ISREG` if the path already exists and never overwrites."""
    default_text = AUTO_CREATE_MD_DEFAULTS.get(disp)
    if default_text is None:
        return False
    try:
        st = os.stat(target)
        return stat.S_ISREG(st.st_mode)
    except FileNotFoundError:
        pass
    except OSError:
        return False
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        fh = tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=target.parent, delete=False)
        try:
            with fh:
                fh.write(default_text)
            os.replace(fh.name, target)
        finally:
            Path(fh.name).unlink(missing_ok=True)
        return True
    except OSError:
        return False
_SKIP_SEARCH_DIRS = {".git", "node_modules", "__pycache__", ".venv", "venv", "dist", "build"}


_IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico"}
_HTML_EXTS = {".html", ".htm", ".xhtml"}
_MD_EXTS = {".md", ".markdown"}
_CSV_EXTS = {".csv", ".tsv"}
_DIFF_EXTS = {".diff", ".patch"}


# --------------------------------------------------------------------------- safety helpers


def _harness_dir(name: str) -> bool:
    name = name.lower()
    return name in _HIDDEN_HARNESS_AND_TOOL_DIRS or (name.startswith(".") and name.endswith("_cache"))


_PRIVATE_RUN_SUBDIRS = frozenset({"cli", "engine", "locks", "commands", "inbox", "live", "rounds"})
_PRIVATE_RUN_FILES = frozenset({
    "state.json", "state.prev.json", "ledger.jsonl", "archive.jsonl", "update.json",
})
_WRITABLE_RUN_FILES = frozenset({"task-board.md", "milestones.md"})


def _private_orch_path(parts: Sequence[str], *, for_write: bool = False) -> bool:
    lowered = tuple(part.lower() for part in parts)
    if ".orch" not in lowered:
        return False
    if lowered[0] != ".orch" or ".orch" in lowered[1:]:
        return True
    if len(lowered) == 1:
        return for_write
    if lowered[1] == "skills":
        return for_write
    if lowered[1] == "runs" and len(lowered) >= 5:
        # `.orch/runs/<project>/<run_id>/<rest...>`
        rest = lowered[4:]
        if rest[0] in _PRIVATE_RUN_SUBDIRS:
            return True
        if len(rest) == 1 and rest[0] in _PRIVATE_RUN_FILES:
            return True
        if for_write:
            return not (len(rest) == 1 and rest[0] in _WRITABLE_RUN_FILES)
        return False
    return len(lowered) != 2 or lowered[1] not in _ORCH_DOCS


def _is_inside(child: Path, parent: Path) -> bool:
    try:
        rel = child.relative_to(parent)
    except ValueError:
        return False
    return rel != Path(".") and ".." not in rel.parts


def _is_same_or_inside(child: Path, parent: Path) -> bool:
    try:
        rel = child.relative_to(parent)
    except ValueError:
        return False
    return ".." not in rel.parts


def is_protected_workspace(path: Path, protected_workspaces: Sequence[Path] = PROTECTED_WORKSPACES) -> bool:
    try:
        res = path.expanduser().resolve()
    except OSError:
        return True
    for prot in protected_workspaces:
        try:
            pres = prot.expanduser().resolve()
        except OSError:
            continue
        if _is_same_or_inside(res, pres):
            return True
    return False


def validate_loopback_proxy_url(url: str, *, protected_ports: frozenset[int] = PROTECTED_PORTS) -> Optional[str]:
    """Validate that `url` is an http loopback URL not targeting a protected port. Returns normalized base URL or None."""
    raw = (url or "").strip().rstrip("/")
    if not raw:
        return None
    parsed = urlparse(raw)
    if parsed.scheme != "http" or not parsed.hostname or parsed.username or parsed.password:
        return None
    host = parsed.hostname.lower()
    if host not in _LOOPBACK_HOSTS:
        try:
            ip = ipaddress.ip_address(host)
            if not ip.is_loopback:
                return None
        except ValueError:
            return None
    port = parsed.port
    if port is None or port <= 0 or port > 65535 or port in protected_ports:
        return None
    if parsed.path not in ("", "/"):
        return None
    host_fmt = f"[{host}]" if ":" in host else host
    return f"http://{host_fmt}:{port}"


def _is_secret_path(rel_parts: Sequence[str]) -> bool:
    for part in rel_parts:
        if part.lower() in _BLOCKED_DIRS:
            return True
    if not rel_parts:
        return False
    name = rel_parts[-1].lower()
    if name in _SECRET_BASENAMES or name.startswith(".env."):
        return True
    if name.endswith(_SECRET_SUFFIXES):
        return True
    return False


def _file_kind(path: Path, raw: Optional[bytes] = None) -> str:
    ext = path.suffix.lower()
    if ext in _MD_EXTS:
        return "markdown"
    if ext in _HTML_EXTS:
        return "html"
    if ext in _IMAGE_EXTS:
        return "image"
    if ext in _CSV_EXTS:
        return "csv"
    if ext in _DIFF_EXTS:
        return "diff"
    if raw is not None:
        sample = raw[:8192]
        if b"\x00" in sample:
            return "binary"
        try:
            sample.decode("utf-8")
        except UnicodeDecodeError:
            return "binary"
    return "text"


def _git_env() -> Dict[str, str]:
    env = {
        k: v for k, v in os.environ.items()
        if k not in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX")
    }
    env.update(GIT_OPTIONAL_LOCKS="0", GIT_TERMINAL_PROMPT="0", LC_ALL="C")
    return env


def _git_quick_info(workspace: Optional[Path]) -> Tuple[bool, str]:
    """Return `(is_git, branch_name)` cheaply for a workspace directory."""
    if workspace is None or not workspace.is_dir():
        return False, ""
    if not (workspace / ".git").exists():
        # Could still be inside a parent git worktree; check via rev-parse quickly.
        try:
            p = subprocess.run(
                ["git", "-c", "core.hooksPath=/dev/null", "rev-parse", "--is-inside-work-tree"],
                cwd=str(workspace),
                env=_git_env(),
                capture_output=True,
                text=True,
                timeout=1.0,
                check=False,
            )
            if p.returncode != 0 or p.stdout.strip() != "true":
                return False, ""
        except Exception:
            return False, ""
    try:
        proc = subprocess.run(
            ["git", "-c", "core.hooksPath=/dev/null", "symbolic-ref", "--short", "HEAD"],
            cwd=str(workspace),
            env=_git_env(),
            capture_output=True,
            text=True,
            timeout=1.0,
            check=False,
        )
        if proc.returncode == 0 and proc.stdout.strip():
            return True, proc.stdout.strip()
        proc2 = subprocess.run(
            ["git", "-c", "core.hooksPath=/dev/null", "rev-parse", "--short", "HEAD"],
            cwd=str(workspace),
            env=_git_env(),
            capture_output=True,
            text=True,
            timeout=1.0,
            check=False,
        )
        if proc2.returncode == 0 and proc2.stdout.strip():
            return True, proc2.stdout.strip()
        return True, ""
    except Exception:
        return (workspace / ".git").exists(), ""


# --------------------------------------------------------------------------- Deterministic Team Roster


def _numeric_id_key(aid: str, base: str = "") -> Tuple[int, int, str]:
    """Sort `worker` < `worker-1` < `worker-2` < `worker-10` < `worker-alpha` deterministically."""
    low = (aid or "").lower()
    if base and low == base:
        return (0, 0, low)
    m = _NUM_SUFFIX_RE.match(low)
    if m:
        prefix, num = m.group(1), int(m.group(2))
        if not base or prefix == base:
            return (0, num, low)
    return (1, 0, low)


def _norm_role(raw: Any) -> str:
    s = str(raw or "worker").strip().lower()
    if s in ("verifier", "reviewer"):
        return Role.CRITIC.value
    return s


def _agent_is_open(a: Mapping[str, Any]) -> bool:
    lc = str(a.get("lifecycle") or "open").strip().lower()
    return lc == "open"


def _choice_id(choice: Any) -> str:
    if isinstance(choice, Mapping):
        mid = str(choice.get("model_id") or choice.get("id") or choice.get("model") or "")
        effort = str(choice.get("effort") or "").strip().lower()
        if mid and effort and "@" not in mid and not mid.lower().endswith(f"-{effort}"):
            return f"{mid}@{effort}"
        return mid
    return choice if isinstance(choice, str) else ""


def _roster_jobs(state: Mapping[str, Any]) -> List[Dict[str, Any]]:
    """The snapshot already retains all active jobs and up to 50 recent completions."""
    now = state.get("now") or time.time()
    rows: Dict[str, Dict[str, Any]] = {}
    for source in ("jobs", "open_jobs"):
        jobs = state.get(source)
        pairs = jobs.items() if isinstance(jobs, Mapping) else enumerate(jobs if isinstance(jobs, list) else [])
        for key, job in pairs:
            if not isinstance(job, Mapping):
                continue
            jid = str(job.get("id") or job.get("job_id") or key)
            job = {**rows.get(jid, {}), **job}
            owner = job.get("agent") or job.get("owner")
            if not owner:
                continue
            started, ended = job.get("started") or 0, job.get("ended") or 0
            status = job.get("state") or job.get("status") or "running"
            if job.get("stopped_by_user"):
                status = "stopped"
            elif ended and status == "running":
                status = "ended"
            elapsed = job.get("elapsed_sec", 0)
            if started and (ended or status == "running"):
                elapsed = (ended or now) - started
            rows[jid] = {
                "id": jid, "agent": owner, "label": job.get("label") or "",
                "command": job.get("command") or "", "state": status,
                "started": started, "ended": ended, "elapsed_sec": max(0, int(elapsed or 0)),
                "exit_code": job.get("exit_code"),
            }
    return sorted(rows.values(), key=lambda j: (j["state"] != "running", -j["ended"]))


_DUTIES = {
    "monitor": "Standing watch over active workers & background jobs",
    "fixer": "On-demand troubleshooting & runtime repair",
    "auditor": "Independent progress & rubric compliance audit",
}
_DONE = {"done", "completed", "passed", "archived"}
_ACTIVE = {"current", "in_progress", "in-progress", "active", "review", "blocked", "running"}
_ASSIGNED = _ACTIVE | {"next", "queued", "pending"}


def _plain_text(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    text = re.sub(r"!?\[([^\]]+)\]\([^)]*\)", r"\1", value)
    text = re.sub(r"\*{1,3}([^\s*\n][^*\n]*)\*{1,3}", r"\1", text)
    text = re.sub(r"(?m)^[ \t*#>]+", "", text)
    return " ".join(text.replace("`", "").strip(" *").split())


def _manager_summary(state: Mapping[str, Any], goal: str, cards: Sequence[Mapping[str, Any]]) -> str:
    head = ""
    for line in goal.splitlines():
        if line.lstrip().startswith("#"):
            continue
        head = _plain_text(re.sub(r"^\s*(?:[-+]|\d+[.)])\s+", "", line))
        if head.strip(" -_="):
            break
        head = ""
    milestones = (state.get("milestone_board") or {}).get("milestones") or state.get("milestones") or []
    if isinstance(milestones, Mapping):
        milestones = milestones.values()
    current = next((_plain_text(m.get("title")) for m in milestones if m.get("status") == "current"), "")
    parts = []
    if cards:
        done = sum(item.get("status") in _DONE for item in cards)
        parts.append(f"{len(cards) - done} active · {done}/{len(cards)} done")
    if current:
        parts.insert(0, "Milestone: " + current[:65])
    if head:
        room = 160 - sum(len(part) + 3 for part in parts)
        parts.insert(0, head[:min(100, room)].rstrip())
    return " · ".join(parts) or "Coordinating project run"


def _assignment_summary(state: Mapping[str, Any], aid: str, agent: Mapping[str, Any],
                        paired: str, busy: bool, goal: str, cards: Sequence[Mapping[str, Any]]) -> str:
    role = _norm_role(agent.get("role"))
    if role == "manager":
        return _manager_summary(state, goal, cards)
    assignment = agent.get("assignment") or {}
    line = _plain_text(assignment.get("line") if isinstance(assignment, Mapping) else assignment)
    if role in _DUTIES:
        return line if busy and line else _DUTIES[role]
    assigned = (item for item in cards if aid in (item.get("assignees") or [])
                and item.get("status", "pending") in _ASSIGNED)
    card = max(assigned, key=lambda item: item.get("status") in _ACTIVE, default=None)
    if card:
        return ": ".join(str(x) for x in (card.get("id"), card.get("title")) if x)
    if role == "critic":
        writing = agent.get("status") == "writing"
        review = (state.get("active_reviews") or {}).get(aid)
        if review and (review.get("active") or writing):
            return f"Reviewing {review.get('worker') or paired}".strip()
        for item in cards:
            if item.get("status") == "review" and paired and paired in (item.get("assignees") or []):
                return f"Reviewing {item.get('title') or paired}"
        return line if writing else ""
    return line if busy else ""


def build_team_roster(state_dict: Mapping[str, Any], *, jobs: Optional[List[Dict[str, Any]]] = None,
                      goal_text: str = "") -> List[Dict[str, Any]]:
    """Build deterministic Team Roster ordering (`v2-orca-preload-wire-api.md` §2):
      1. `group = "manager"`: `Role.MANAGER`
      2. `group = "workers"`: `Role.WORKER` sorted numerically, each immediately followed by its paired
         open `Role.CRITIC`, then any remaining unpaired/detached open `Role.CRITIC`
      3. `group = "support"`: `Role.MONITOR`, then `Role.FIXER`, then `Role.AUDITOR` (sorted numerically).
    Closed/deleted agents are excluded from the active roster."""
    raw_agents = state_dict.get("agents")
    if not isinstance(raw_agents, Mapping):
        return []
    inbox_by_agent = state_dict.get("inbox_by_agent")
    if not isinstance(inbox_by_agent, Mapping):
        inbox_by_agent = {}

    if jobs is None:
        jobs = _roster_jobs(state_dict)
    known_jobs = {job["id"] for job in jobs}
    turns = state_dict.get("turns") or {}
    goal_text = goal_text or (state_dict.get("run") or {}).get("goal") or ""
    items = (state_dict.get("work_board") or {}).get("items") or {}
    cards = [item for item in (items.values() if isinstance(items, Mapping) else items)
             if isinstance(item, Mapping) and item.get("status") != "dropped"]
    gates = state_dict.get("gates") or {}
    questions = {g.get("agent") for g in gates.values()
                 if isinstance(g, Mapping) and g.get("kind") == "question" and not g.get("closed")
                 and not g.get("resolution") and g.get("answerer") != "manager"}

    open_agents: Dict[str, Mapping[str, Any]] = {}
    all_workers: List[str] = []
    for aid, info in raw_agents.items():
        if not isinstance(info, Mapping):
            continue
        aid_s = str(aid)
        if _norm_role(info.get("role")) == Role.WORKER.value:
            all_workers.append(aid_s)
        if _agent_is_open(info):
            open_agents[aid_s] = info

    def _model_catalog_entry(model_id: str, choice_map: Mapping[str, Any]) -> Optional[Mapping[str, Any]]:
        if isinstance(choice_map, Mapping) and "available" in choice_map:
            return choice_map
        raw_model = str(choice_map.get("model") or "") if isinstance(choice_map, Mapping) else ""
        for key in ("models", "catalog"):
            container = state_dict.get(key)
            if isinstance(container, Mapping):
                for cand_id in (model_id, raw_model):
                    if cand_id and isinstance(container.get(cand_id), Mapping):
                        return container[cand_id]
            elif isinstance(container, (list, tuple)):
                for item in container:
                    if not isinstance(item, Mapping):
                        continue
                    item_id = str(item.get("id") or item.get("model_id") or "")
                    item_model = str(item.get("model") or "")
                    if (model_id and item_id == model_id) or (raw_model and item_model == raw_model):
                        return item
        return None

    def make_entry(aid: str, group: str, order_key: List[Any], paired_with: str = "") -> Dict[str, Any]:
        a = open_agents[aid]
        choice = a.get("choice") if isinstance(a.get("choice"), Mapping) else {}
        model = str(choice.get("model_id") or choice.get("model") or a.get("actual_model") or "")
        backend = str(choice.get("backend") or "")
        effort = str(choice.get("effort") or "")
        display = clean_display_name(str(a.get("display") or aid), agent_id=aid)
        role = _norm_role(a.get("role"))
        tier = ""
        if role == Role.WORKER.value:
            tier = str(a.get("tier") or "deep").strip().lower() or "deep"
        status = str(a.get("status") or "idle").strip().lower() or "idle"
        unread = len(inbox_by_agent.get(aid) or ())
        owned = [job for job in jobs if job["agent"] == aid]
        running = [job["id"] for job in owned if job["state"] == "running"]
        ids = list(dict.fromkeys(running + [
            j for j in (a.get("open_job_ids") or a.get("jobs") or []) if isinstance(j, str) and j and j not in known_jobs
        ]))
        choices = a.get("choices") or []
        backups = a.get("backups") if a.get("backups") is not None else choices[1:]
        tools = a.get("tools") or []
        turn = turns.get(aid) if isinstance(turns.get(aid), Mapping) else {}
        reply = turn.get("reply") or {}
        summary = a.get("summary") if isinstance(a.get("summary"), Mapping) else {}
        split = reply.get("split_summary") if isinstance(reply.get("split_summary"), Mapping) else {}
        phrase = a.get("summary_phrase") or summary.get("phrase") or split.get("phrase") or ""
        last_report = _plain_text(summary.get("sentence") or split.get("sentence") or phrase)
        turn_status = str(turn.get("status") or "").strip().lower()
        busy = (bool(ids) or status in ("writing", "waiting_job", "waiting_for_job", "busy", "running")
                or turn_status == "running")
        switch = a.get("switch") if isinstance(a.get("switch"), Mapping) else {}
        switching_model = _choice_id(switch.get("target"))
        queued_model = _choice_id(a.get("queued_model"))
        on_backup = bool(choice.get("name"))

        # Project model failure / availability state for UI Model Cards
        retry = a.get("retry") if isinstance(a.get("retry"), Mapping) else {}
        failed_why = _plain_text(a.get("failed_why") or "")
        turn_err = str(turn.get("error") or "").strip()
        turn_detail = _plain_text(turn.get("detail") or "")
        retry_err = _plain_text(retry.get("trigger_error") or retry.get("error") or "")
        active_working = turn_status == "running" or status in ("writing", "busy", "running")

        model_failed = False
        model_error = ""
        if status in ("error", "failed"):
            model_failed = True
            model_error = failed_why or turn_detail or turn_err or retry_err or f"Agent {status}"
        elif not active_working and turn_status in ("error", "failed"):
            model_failed = True
            model_error = turn_detail or turn_err or failed_why or retry_err or "Turn failed"
        elif not active_working and failed_why and turn_status != "ok":
            model_failed = True
            model_error = failed_why
        else:
            cat_entry = _model_catalog_entry(model, choice)
            if isinstance(cat_entry, Mapping) and cat_entry.get("available") is False:
                model_failed = True
                model_error = _plain_text(
                    cat_entry.get("error") or cat_entry.get("reason") or f"Model {model or 'active'} is unavailable"
                )

        if not model_failed:
            model_error = ""
        elif len(model_error) > 240:
            model_error = model_error[:237].rstrip() + "..."

        if switching_model or queued_model:
            availability_state = "switching"
        elif model_failed:
            availability_state = "fail"
        else:
            availability_state = "ok"

        return {
            "id": aid,
            "display": display,
            "role": role,
            "group": group,
            "order_key": order_key,
            "tier": tier,
            "status": status,
            "model": model,
            "backend": backend,
            "effort": effort,
            "paired_with": paired_with,
            "unread": unread,
            "waiting_for_job": bool(ids or status in ("waiting_job", "waiting_for_job")),
            "open_job_ids": ids,
            "jobs": owned,
            "assignment_summary": _assignment_summary(state_dict, aid, a, paired_with, busy, goal_text, cards),
            "last_report": last_report,
            "model_name": choice.get("model") or a.get("actual_model") or model,
            "backups": [mid for c in backups if (mid := _choice_id(c))],
            "queued_model": queued_model,
            "on_backup": on_backup,
            "switching_model": switching_model,
            "switch_reason": switch.get("reason", ""),
            "model_failed": model_failed,
            "model_error": model_error,
            "availability_state": availability_state,
            "active_tool": str(a.get("active_tool") or (tools[-1] if tools else "")),
            "summary_phrase": _plain_text(phrase),
            "pending_question": bool(a.get("pending_question") or aid in questions),
            "stopped_by_user": bool(a.get("stopped_by_user")),
            "check_minutes": int(a.get("check_minutes") or 0),
            "check_prompt": str(a.get("check_prompt") or ""),
            "waiting": int(a.get("waiting") or 0),
            "batch_until": float(a.get("batch_until") or 0.0),
        }

    roster: List[Dict[str, Any]] = []

    # 0. Advisor (always sorts at the top, above Manager)
    advisors = sorted(
        (aid for aid, a in open_agents.items() if _norm_role(a.get("role")) == Role.ADVISOR.value),
        key=lambda aid: _numeric_id_key(aid, "advisor"),
    )
    for idx, aid in enumerate(advisors):
        roster.append(make_entry(aid, "advisor", [-1, idx, aid], paired_with=""))

    # 1. Manager
    managers = sorted(
        (aid for aid, a in open_agents.items() if _norm_role(a.get("role")) == Role.MANAGER.value),
        key=lambda aid: _numeric_id_key(aid, "manager"),
    )
    for idx, aid in enumerate(managers):
        roster.append(make_entry(aid, "manager", [0, idx, aid], paired_with=""))

    # 2. Workers sorted numerically + paired Critics, then unpaired open Critics
    workers = sorted(
        (aid for aid, a in open_agents.items() if _norm_role(a.get("role")) == Role.WORKER.value),
        key=lambda aid: _numeric_id_key(aid, "worker"),
    )
    open_critics = [aid for aid, a in open_agents.items() if _norm_role(a.get("role")) == Role.CRITIC.value]
    all_worker_set = set(all_workers)

    def _is_named_pair_critic(cid: str) -> bool:
        return cid.startswith("critic-") and cid[len("critic-"):] in all_worker_set

    # Mirror `Snapshot.critic_slot` pairing deterministically.
    loose_critics = sorted(
        (cid for cid in open_critics if not open_agents[cid].get("detached") and not _is_named_pair_critic(cid)),
        key=lambda cid: _numeric_id_key(cid, "critic"),
    )
    free_workers = [
        wid for wid in workers
        if not open_agents[wid].get("worker_only") and f"critic-{wid}" not in raw_agents
    ]
    loose_pair_map: Dict[str, str] = {}
    for wid, cid in zip(free_workers, loose_critics):
        loose_pair_map[wid] = cid

    emitted_critics: Set[str] = set()
    for slot_idx, wid in enumerate(workers):
        paired_cid = ""
        named_cid = f"critic-{wid}"
        if (
            named_cid in open_agents
            and _norm_role(open_agents[named_cid].get("role")) == Role.CRITIC.value
            and not open_agents[named_cid].get("detached")
            and named_cid not in emitted_critics
        ):
            paired_cid = named_cid
        elif wid in loose_pair_map and loose_pair_map[wid] not in emitted_critics:
            paired_cid = loose_pair_map[wid]

        roster.append(make_entry(wid, "workers", [1, slot_idx * 2, wid], paired_with=paired_cid))
        if paired_cid:
            emitted_critics.add(paired_cid)
            roster.append(make_entry(paired_cid, "workers", [1, slot_idx * 2 + 1, paired_cid], paired_with=wid))

    remaining_critics = sorted(
        (cid for cid in open_critics if cid not in emitted_critics),
        key=lambda cid: _numeric_id_key(cid, "critic"),
    )
    for idx, cid in enumerate(remaining_critics):
        roster.append(make_entry(cid, "workers", [1, 10000 + idx, cid], paired_with=""))

    # 3. Support roles: Monitor -> Fixer -> Auditor
    support_order = (
        (Role.MONITOR.value, 0),
        (Role.FIXER.value, 1),
        (Role.AUDITOR.value, 2),
    )
    for role_val, sub_rank in support_order:
        members = sorted(
            (aid for aid, a in open_agents.items() if _norm_role(a.get("role")) == role_val),
            key=lambda aid: _numeric_id_key(aid, role_val),
        )
        for idx, aid in enumerate(members):
            roster.append(make_entry(aid, "support", [2, sub_rank * 1000 + idx, aid], paired_with=""))

    return roster


# --------------------------------------------------------------------------- Hierarchical Filesystem APIs


def _resolve_hub_fs_path(
    workspace: Optional[Path],
    raw_path: str,
    *,
    allow_root: bool = False,
    for_write: bool = False,
    allow_nonexistent: bool = False,
) -> Tuple[Optional[Path], str, int, str]:
    """Safely resolve a workspace-relative path for `/api/hub/fs`.
    Blocks `..`, null bytes, symlink escapes outside workspace, `.git`, `.ssh`/`.aws`/`.gnupg`,
    `.orch/settings.yaml`, `.orch/agents/*`, `.orch/runs/*`, and secret files."""
    if workspace is None:
        return None, "", 400, "No workspace configured"
    ws = Path(workspace).expanduser().resolve()
    if not ws.is_dir():
        return None, "", 404, "Workspace directory not found"

    raw = (raw_path or "").strip()
    if "\x00" in raw:
        return None, "", 400, "Invalid path"

    if raw in ("", ".", "/"):
        if allow_root and not for_write:
            return ws, "", 0, ""
        return None, "", 403, "forbidden"

    if os.path.isabs(raw):
        return None, "", 403, "Path must be relative to workspace root"

    parts = [p for p in re.split(r"[\\/]+", raw) if p and p != "."]
    if not parts:
        if allow_root and not for_write:
            return ws, "", 0, ""
        return None, "", 403, "forbidden"
    if any(p == ".." for p in parts):
        return None, "", 403, "forbidden"

    # Apply the same policy to lexical paths and symlink targets.
    if _is_secret_path(parts) or _private_orch_path(parts, for_write=for_write):
        return None, "", 403, "forbidden"

    cand = ws.joinpath(*parts)
    try:
        resolved = cand.resolve()
    except OSError:
        return None, "", 403, "forbidden"

    if resolved == ws:
        if allow_root and not for_write:
            return ws, "", 0, ""
        return None, "", 403, "forbidden"
    if not _is_inside(resolved, ws):
        return None, "", 403, "forbidden"

    rel = resolved.relative_to(ws)
    rel_parts = rel.parts
    if _is_secret_path(rel_parts) or _private_orch_path(rel_parts, for_write=for_write):
        return None, "", 403, "forbidden"

    if not allow_nonexistent and not cand.exists() and not cand.is_symlink():
        return None, "", 404, "not found"

    return resolved, rel.as_posix(), 0, ""


def _entry_dict(ws: Path, path: Path, *, include_sha: bool = False) -> Optional[Dict[str, Any]]:
    is_sym = path.is_symlink()
    try:
        resolved = path.resolve()
        if resolved != ws and not _is_inside(resolved, ws):
            return None
        st = resolved.stat()
    except OSError:
        return None
    rel = path.relative_to(ws).as_posix()
    is_dir = resolved.is_dir()
    item: Dict[str, Any] = {
        "name": path.name,
        "path": rel,
        "kind": "directory" if is_dir else "file",
        "is_symlink": is_sym,
        "size": 0 if is_dir else st.st_size,
        "mtime": st.st_mtime,
    }
    if not is_dir:
        item["file_kind"] = _file_kind(resolved)
        if include_sha and st.st_size <= MAX_FS_FILE_BYTES:
            try:
                item["sha256"] = hashlib.sha256(resolved.read_bytes()).hexdigest()
            except OSError:
                pass
    return item


def fs_readdir(workspace: Optional[Path], rel_dir: str = "", *, show_hidden: bool = False,
               include_harness_dirs: bool = False) -> Tuple[int, Dict[str, Any]]:
    """Single-directory hierarchical listing (`GET /api/hub/fs?action=readdir`)."""
    target, disp, err_code, err_msg = _resolve_hub_fs_path(
        workspace, rel_dir, allow_root=True, for_write=False, allow_nonexistent=False
    )
    if err_code:
        return err_code, {"ok": False, "error": err_msg}
    assert target is not None and workspace is not None
    ws = Path(workspace).expanduser().resolve()
    if not target.is_dir():
        return 400, {"ok": False, "error": "Target is not a directory"}

    if not include_harness_dirs and any(_harness_dir(part.lower()) for part in Path(disp).parts):
        return 200, {"ok": True, "path": disp, "entries": []}
    entries: List[Dict[str, Any]] = []
    try:
        with os.scandir(target) as it:
            for de in it:
                name = de.name
                if not show_hidden and name.startswith(".") and not (include_harness_dirs and _harness_dir(name)):
                    continue
                low_name = name.lower()
                if low_name in _BLOCKED_DIRS or (not include_harness_dirs and _harness_dir(low_name)):
                    continue
                if low_name.startswith((".orch-backup", ".orch-legacy")):
                    continue
                child = target / name
                try:
                    rel_parts = child.relative_to(ws).parts
                except ValueError:
                    continue
                if _is_secret_path(rel_parts) or _private_orch_path(rel_parts):
                    continue
                if de.is_symlink():
                    _, actual, code, _ = _resolve_hub_fs_path(ws, child.relative_to(ws).as_posix())
                    if code or (not include_harness_dirs and any(_harness_dir(p) for p in Path(actual).parts)):
                        continue
                item = _entry_dict(ws, child)
                if item is not None:
                    entries.append(item)
    except OSError as exc:
        return 500, {"ok": False, "error": str(exc)}

    entries.sort(key=lambda e: (0 if e["kind"] == "directory" else 1, e["name"].lower(), e["name"]))
    return 200, {"ok": True, "path": disp, "entries": entries}


def fs_stat(workspace: Optional[Path], rel_path: str) -> Tuple[int, Dict[str, Any]]:
    """Stat one workspace path (`GET /api/hub/fs?action=stat`)."""
    target, disp, err_code, err_msg = _resolve_hub_fs_path(
        workspace, rel_path, allow_root=True, for_write=False, allow_nonexistent=True
    )
    if err_code:
        return err_code, {"ok": False, "error": err_msg}
    assert target is not None and workspace is not None
    ws = Path(workspace).expanduser().resolve()
    if not target.exists():
        if disp in AUTO_CREATE_MD_DEFAULTS:
            ensure_auto_create_md(target, disp)
        if not target.exists():
            return 200, {"ok": True, "exists": False, "entry": None}
    if target == ws:
        st = ws.stat()
        return 200, {
            "ok": True,
            "exists": True,
            "entry": {
                "name": ws.name,
                "path": "",
                "kind": "directory",
                "is_symlink": False,
                "size": 0,
                "mtime": st.st_mtime,
            },
        }
    cand = ws / disp if disp else target
    entry = _entry_dict(ws, cand, include_sha=True)
    if entry is None:
        return 200, {"ok": True, "exists": False, "entry": None}
    return 200, {"ok": True, "exists": True, "entry": entry}


def fs_search(workspace: Optional[Path], query: str, *, limit: int = FS_SEARCH_DEFAULT_LIMIT,
              mode: str = "all", case_sensitive: bool = False, whole_word: bool = False,
              regex: bool = False, include_harness_dirs: bool = False) -> Tuple[int, Dict[str, Any]]:
    """Search path names and/or content. Coordinates refer to the original untrimmed line."""
    if workspace is None:
        return 400, {"ok": False, "error": "No workspace configured"}
    ws = Path(workspace).expanduser().resolve()
    if not ws.is_dir():
        return 404, {"ok": False, "error": "Workspace directory not found"}
    if mode not in ("files", "content", "all"):
        return 400, {"ok": False, "error": "Invalid search mode"}
    if not query:
        return 200, {"ok": True, "results": [], "truncated": False}
    pattern = query if regex else re.escape(query)
    if whole_word:
        pattern = r"(?<!\w)(?:" + pattern + r")(?!\w)"
    try:
        matcher = re.compile(pattern, 0 if case_sensitive else re.I)
    except (re.error, RecursionError, OverflowError):
        return 400, {"ok": False, "error": "Invalid regular expression"}
    cap = max(1, min(int(limit or FS_SEARCH_DEFAULT_LIMIT), FS_SEARCH_MAX_LIMIT))
    files: List[Dict[str, Any]] = []
    hits: List[Dict[str, Any]] = []
    walked = 0

    def result(truncated: bool) -> Tuple[int, Dict[str, Any]]:
        return 200, {"ok": True, "results": (files + hits)[:cap], "truncated": truncated}

    for dirpath, dirs, names in os.walk(ws, followlinks=False):
        directory = Path(dirpath)
        parent = directory.relative_to(ws).parts
        dirs[:] = sorted(d for d in dirs if d not in _SKIP_SEARCH_DIRS and d.lower() not in _BLOCKED_DIRS
                         and (not d.startswith(".") or d in (".orch", ".github")
                              or (include_harness_dirs and _harness_dir(d.lower())))
                         and (parent != (".orch",) or d == "skills")
                         and (not parent or d != ".orch"))
        for name in sorted(names):
            parts = (*parent, name)
            if _is_secret_path(parts) or _private_orch_path(parts):
                continue
            walked += 1
            if walked > FS_WALK_LIMIT:
                return result(True)
            path = directory / name
            if path.is_symlink() or not path.is_file():
                continue
            rel = path.relative_to(ws).as_posix()
            if mode != "content" and matcher.search(rel):
                files.append({"path": rel, "line": 0, "preview": rel, "kind": "file"})
                if len(files) > cap:
                    return result(True)
            if mode == "files" or path.suffix.lower() in _IMAGE_EXTS or len(hits) > cap:
                continue
            try:
                if not 0 < path.stat().st_size <= MAX_SEARCH_FILE_BYTES:
                    continue
                raw = path.read_bytes()
            except OSError:
                continue
            if b"\x00" in raw[:4096]:
                continue
            for number, line in enumerate(raw.decode("utf-8", errors="replace").splitlines(), 1):
                for match in matcher.finditer(line):
                    if match.end() == match.start():
                        continue
                    hits.append({"path": rel, "kind": "content", "line": number,
                                 "column": match.start() + 1, "match_length": match.end() - match.start(),
                                 "preview": line[:300]})
                    if len(hits) > cap:
                        if mode == "content":
                            return result(True)
                        break
                if len(hits) > cap:
                    break
    return result(len(files) + len(hits) > cap)


def fs_mutate(
    workspace: Optional[Path],
    body: Any,
    file_lock: threading.Lock,
) -> Tuple[int, Dict[str, Any], List[str]]:
    """Execute `POST /api/hub/fs` mutation (`write`, `create_file`, `mkdir`, `rename`, `delete`).
    Returns `(http_status, payload, changed_rel_paths)`."""
    if not isinstance(body, dict):
        return 400, {"ok": False, "error": "Invalid filesystem request"}, []
    action = str(body.get("action") or "").strip().lower()
    raw_path = str(body.get("path") or "")

    if action == "write":
        content = body.get("content")
        expected_sha = body.get("expected_sha256")
        if not isinstance(content, str):
            return 400, {"ok": False, "error": "content must be a string"}, []
        if expected_sha is not None and not isinstance(expected_sha, str):
            return 400, {"ok": False, "error": "expected_sha256 must be a string"}, []
        new_bytes = content.encode("utf-8")
        if len(new_bytes) > MAX_FS_FILE_BYTES:
            return 413, {"ok": False, "error": "file too large"}, []

        resolved, disp, err_code, err_msg = _resolve_hub_fs_path(
            workspace, raw_path, allow_root=False, for_write=True, allow_nonexistent=True
        )
        if err_code:
            return err_code, {"ok": False, "error": err_msg}, []
        assert resolved is not None

        with file_lock:
            if resolved.exists():
                if not resolved.is_file():
                    return 400, {"ok": False, "error": "Target is not a regular file"}, []
                try:
                    cur_bytes = resolved.read_bytes()
                except OSError:
                    return 500, {"ok": False, "error": "Could not read target file"}, []
                cur_sha = hashlib.sha256(cur_bytes).hexdigest()
                if expected_sha is not None and expected_sha != cur_sha:
                    return 409, {
                        "ok": False,
                        "error": "FILE_CHANGED",
                        "current_sha256": cur_sha,
                        "current_content": cur_bytes.decode("utf-8", errors="replace"),
                    }, []
            else:
                if expected_sha:
                    return 409, {
                        "ok": False,
                        "error": "FILE_CHANGED",
                        "current_sha256": "",
                        "current_content": "",
                    }, []
                resolved.parent.mkdir(parents=True, exist_ok=True)

            fd, tmp_name = tempfile.mkstemp(dir=str(resolved.parent), prefix=f".{resolved.name}.")
            try:
                with os.fdopen(fd, "wb") as fh:
                    fh.write(new_bytes)
                    fh.flush()
                    os.fsync(fh.fileno())
                os.replace(tmp_name, resolved)
            except BaseException:
                try:
                    os.unlink(tmp_name)
                except OSError:
                    pass
                return 500, {"ok": False, "error": "Could not write file"}, []
            mtime = resolved.stat().st_mtime

        new_sha = hashlib.sha256(new_bytes).hexdigest()
        return 200, {"ok": True, "path": disp, "sha256": new_sha, "mtime": mtime}, [disp]

    if action == "create_file":
        content = body.get("content", "")
        if not isinstance(content, str):
            return 400, {"ok": False, "error": "content must be a string"}, []
        new_bytes = content.encode("utf-8")
        if len(new_bytes) > MAX_FS_FILE_BYTES:
            return 413, {"ok": False, "error": "file too large"}, []
        resolved, disp, err_code, err_msg = _resolve_hub_fs_path(
            workspace, raw_path, allow_root=False, for_write=True, allow_nonexistent=True
        )
        if err_code:
            return err_code, {"ok": False, "error": err_msg}, []
        assert resolved is not None
        with file_lock:
            if resolved.exists():
                return 409, {"ok": False, "error": "FILE_EXISTS"}, []
            resolved.parent.mkdir(parents=True, exist_ok=True)
            fd, tmp_name = tempfile.mkstemp(dir=str(resolved.parent), prefix=f".{resolved.name}.")
            try:
                with os.fdopen(fd, "wb") as fh:
                    fh.write(new_bytes)
                    fh.flush()
                    os.fsync(fh.fileno())
                os.replace(tmp_name, resolved)
            except BaseException:
                try:
                    os.unlink(tmp_name)
                except OSError:
                    pass
                return 500, {"ok": False, "error": "Could not create file"}, []
            mtime = resolved.stat().st_mtime
        return 200, {
            "ok": True,
            "path": disp,
            "sha256": hashlib.sha256(new_bytes).hexdigest(),
            "mtime": mtime,
        }, [disp]

    if action == "mkdir":
        resolved, disp, err_code, err_msg = _resolve_hub_fs_path(
            workspace, raw_path, allow_root=False, for_write=True, allow_nonexistent=True
        )
        if err_code:
            return err_code, {"ok": False, "error": err_msg}, []
        assert resolved is not None
        with file_lock:
            if resolved.exists() and not resolved.is_dir():
                return 409, {"ok": False, "error": "Path exists and is not a directory"}, []
            resolved.mkdir(parents=True, exist_ok=True)
        return 200, {"ok": True, "path": disp}, [disp]

    if action == "rename":
        new_path = str(body.get("new_path") or "")
        src, src_disp, err_code, err_msg = _resolve_hub_fs_path(
            workspace, raw_path, allow_root=False, for_write=True, allow_nonexistent=False
        )
        if err_code:
            return err_code, {"ok": False, "error": err_msg}, []
        dst, dst_disp, err_code2, err_msg2 = _resolve_hub_fs_path(
            workspace, new_path, allow_root=False, for_write=True, allow_nonexistent=True
        )
        if err_code2:
            return err_code2, {"ok": False, "error": err_msg2}, []
        assert src is not None and dst is not None
        with file_lock:
            if not src.exists():
                return 404, {"ok": False, "error": "not found"}, []
            if dst.exists():
                return 409, {"ok": False, "error": "FILE_EXISTS"}, []
            dst.parent.mkdir(parents=True, exist_ok=True)
            os.replace(src, dst)
        return 200, {"ok": True, "path": src_disp, "new_path": dst_disp}, [src_disp, dst_disp]

    if action == "delete":
        resolved, disp, err_code, err_msg = _resolve_hub_fs_path(
            workspace, raw_path, allow_root=False, for_write=True, allow_nonexistent=False
        )
        if err_code:
            return err_code, {"ok": False, "error": err_msg}, []
        assert resolved is not None
        with file_lock:
            if not resolved.exists() and not resolved.is_symlink():
                return 404, {"ok": False, "error": "not found"}, []
            if resolved.is_dir() and not resolved.is_symlink():
                shutil.rmtree(resolved)
            else:
                resolved.unlink()
        return 200, {"ok": True, "path": disp}, [disp]

    return 400, {"ok": False, "error": f"Unknown filesystem action: {action!r}"}, []


# --------------------------------------------------------------------------- Workspace Git APIs


def _parse_porcelain_branch(header: str) -> Tuple[str, int, int]:
    """Parse `## main...origin/main [ahead 2, behind 1]` or `## No commits yet on main`."""
    h = header[3:] if header.startswith("## ") else header
    ahead, behind = 0, 0
    bracket_m = re.search(r"\[([^\]]+)\]\s*$", h)
    if bracket_m:
        meta = bracket_m.group(1)
        am = re.search(r"ahead\s+(\d+)", meta)
        bm = re.search(r"behind\s+(\d+)", meta)
        if am:
            ahead = int(am.group(1))
        if bm:
            behind = int(bm.group(1))
        h = h[:bracket_m.start()].strip()
    if h.startswith("No commits yet on "):
        return h[len("No commits yet on "):].strip(), ahead, behind
    if h.startswith("Initial commit on "):
        return h[len("Initial commit on "):].strip(), ahead, behind
    if "..." in h:
        return h.split("...", 1)[0].strip(), ahead, behind
    if h.startswith("HEAD"):
        return "HEAD", ahead, behind
    return h.strip(), ahead, behind


def git_status(workspace: Optional[Path]) -> Tuple[int, Dict[str, Any]]:
    """Return workspace Git status (`GET /api/hub/git?action=status`)."""
    if workspace is None:
        return 400, {"ok": False, "error": "No workspace configured"}
    ws = Path(workspace).expanduser().resolve()
    if not ws.is_dir():
        return 404, {"ok": False, "error": "Workspace directory not found"}

    env = _git_env()
    try:
        chk = subprocess.run(
            ["git", "-c", "core.hooksPath=/dev/null", "rev-parse", "--is-inside-work-tree"],
            cwd=str(ws),
            env=env,
            capture_output=True,
            text=True,
            timeout=2.0,
            check=False,
        )
    except Exception:
        chk = None

    if chk is None or chk.returncode != 0 or chk.stdout.strip() != "true":
        return 200, {
            "ok": True,
            "is_git": False,
            "branch": "",
            "head_commit": "",
            "ahead": 0,
            "behind": 0,
            "entries": [],
        }

    head_commit = ""
    try:
        hp = subprocess.run(
            ["git", "-c", "core.hooksPath=/dev/null", "rev-parse", "--short", "HEAD"],
            cwd=str(ws),
            env=env,
            capture_output=True,
            text=True,
            timeout=2.0,
            check=False,
        )
        if hp.returncode == 0:
            head_commit = hp.stdout.strip()
    except Exception:
        pass

    try:
        proc = subprocess.run(
            ["git", "-c", "core.hooksPath=/dev/null", "status", "--porcelain=v1", "-z", "-b"],
            cwd=str(ws),
            env=env,
            capture_output=True,
            timeout=5.0,
            check=False,
        )
    except Exception as exc:
        return 500, {"ok": False, "error": f"git status failed: {exc}"}

    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="replace").strip()
        return 500, {"ok": False, "error": err or "git status failed"}

    tokens = proc.stdout.split(b"\x00")
    branch = ""
    ahead = 0
    behind = 0
    entries: List[Dict[str, Any]] = []

    i = 0
    while i < len(tokens):
        raw_tok = tokens[i]
        i += 1
        if not raw_tok:
            continue
        tok = raw_tok.decode("utf-8", errors="replace")
        if tok.startswith("## "):
            branch, ahead, behind = _parse_porcelain_branch(tok)
            continue
        if len(tok) < 4:
            continue
        idx_st = tok[0]
        wt_st = tok[1]
        rel_path = tok[3:]
        orig_path = ""
        if idx_st in ("R", "C") or wt_st in ("R", "C"):
            if i < len(tokens):
                orig_path = tokens[i].decode("utf-8", errors="replace")
                i += 1
        untracked = (idx_st == "?" and wt_st == "?")
        staged = idx_st not in (" ", "?", "!")
        entries.append({
            "path": rel_path,
            "orig_path": orig_path,
            "index_status": idx_st,
            "worktree_status": wt_st,
            "staged": staged,
            "untracked": untracked,
        })

    return 200, {
        "ok": True,
        "is_git": True,
        "branch": branch,
        "head_commit": head_commit,
        "ahead": ahead,
        "behind": behind,
        "entries": entries,
    }


def _git_show_bytes(ws: Path, spec: str, env: Mapping[str, str]) -> Optional[bytes]:
    try:
        proc = subprocess.run(
            ["git", "-c", "core.hooksPath=/dev/null", "show", spec],
            cwd=str(ws),
            env=dict(env),
            capture_output=True,
            timeout=3.0,
            check=False,
        )
        return proc.stdout if proc.returncode == 0 else None
    except Exception:
        return None


def _is_binary_bytes(raw: bytes, path: Path) -> bool:
    if path.suffix.lower() in _IMAGE_EXTS:
        return True
    sample = raw[:8192]
    if b"\x00" in sample:
        return True
    try:
        sample.decode("utf-8")
    except UnicodeDecodeError:
        return True
    return False


def git_diff(
    workspace: Optional[Path],
    rel_path: str,
    *,
    staged: Optional[bool] = None,
    base: str = "",
) -> Tuple[int, Dict[str, Any]]:
    """Return original/modified contents and unified diff for a workspace file (`GET /api/hub/git?action=diff`)."""
    resolved, disp, err_code, err_msg = _resolve_hub_fs_path(
        workspace, rel_path, allow_root=False, for_write=False, allow_nonexistent=True
    )
    if err_code:
        return err_code, {"ok": False, "error": err_msg}
    assert resolved is not None and workspace is not None
    ws = Path(workspace).expanduser().resolve()

    base_ref = (base or "").strip()
    if base_ref:
        if base_ref.startswith("-") or not _SAFE_GIT_REF_RE.fullmatch(base_ref):
            return 400, {"ok": False, "error": "Invalid git ref"}

    env = _git_env()

    def run_diff(args: List[str]) -> str:
        try:
            p = subprocess.run(
                ["git", "-c", "core.hooksPath=/dev/null", *args],
                cwd=str(ws),
                env=env,
                capture_output=True,
                text=True,
                timeout=3.0,
                check=False,
            )
            return p.stdout if p.returncode in (0, 1) else ""
        except Exception:
            return ""

    disk_bytes = b""
    if resolved.is_file():
        try:
            if resolved.stat().st_size <= MAX_FS_FILE_BYTES:
                disk_bytes = resolved.read_bytes()
        except OSError:
            disk_bytes = b""

    old_bytes: bytes = b""
    new_bytes: bytes = b""
    unified = ""

    if base_ref:
        old_bytes = _git_show_bytes(ws, f"{base_ref}:{disp}", env) or b""
        if staged:
            new_bytes = _git_show_bytes(ws, f":{disp}", env) or b""
            unified = run_diff(["diff", "--cached", "--no-ext-diff", "--no-textconv", base_ref, "--", disp])
        else:
            new_bytes = disk_bytes
            unified = run_diff(["diff", "--no-ext-diff", "--no-textconv", base_ref, "--", disp])
    elif staged is True:
        old_bytes = _git_show_bytes(ws, f"HEAD:{disp}", env) or b""
        new_bytes = _git_show_bytes(ws, f":{disp}", env) or b""
        unified = run_diff(["diff", "--cached", "--no-ext-diff", "--no-textconv", "--", disp])
    else:
        # Check whether untracked first.
        untracked = False
        try:
            ut = subprocess.run(
                ["git", "-c", "core.hooksPath=/dev/null", "ls-files", "--others", "--exclude-standard", "--", disp],
                cwd=str(ws),
                env=env,
                capture_output=True,
                text=True,
                timeout=2.0,
                check=False,
            )
            untracked = (ut.returncode == 0 and bool(ut.stdout.strip()))
        except Exception:
            untracked = False

        if untracked:
            old_bytes = b""
            new_bytes = disk_bytes
            if resolved.is_file():
                unified = run_diff(["diff", "--no-index", "--no-ext-diff", "--no-textconv", "--", "/dev/null", disp])
        else:
            idx_bytes = _git_show_bytes(ws, f":{disp}", env)
            head_bytes = _git_show_bytes(ws, f"HEAD:{disp}", env)
            unified = run_diff(["diff", "--no-ext-diff", "--no-textconv", "--", disp])
            old_bytes = idx_bytes if idx_bytes is not None else (head_bytes or b"")
            new_bytes = disk_bytes
            # When caller did not explicitly force staged=0 and working tree matches index while staged diff exists,
            # show HEAD -> working tree so clicking a staged-only entry in Git Changes renders its diff immediately.
            if staged is None and not unified and head_bytes != idx_bytes:
                old_bytes = head_bytes or b""
                unified = run_diff(["diff", "--cached", "--no-ext-diff", "--no-textconv", "--", disp])

    is_bin = _is_binary_bytes(old_bytes, resolved) or _is_binary_bytes(new_bytes, resolved)
    if is_bin:
        raw_new = f"api/file-raw?path={quote(disp, safe='')}" if resolved.is_file() else ""
        return 200, {
            "ok": True,
            "path": disp,
            "is_binary": True,
            "original_content": "",
            "modified_content": "",
            "unified_diff": "",
            "raw_old_url": "",
            "raw_new_url": raw_new,
        }

    orig_text = old_bytes.decode("utf-8", errors="replace")
    mod_text = new_bytes.decode("utf-8", errors="replace")
    if not unified and orig_text != mod_text:
        unified = "".join(
            difflib.unified_diff(
                orig_text.splitlines(keepends=True),
                mod_text.splitlines(keepends=True),
                fromfile=f"a/{disp}",
                tofile=f"b/{disp}",
            )
        )
    return 200, {
        "ok": True,
        "path": disp,
        "is_binary": False,
        "original_content": orig_text,
        "modified_content": mod_text,
        "unified_diff": unified,
        "raw_old_url": "",
        "raw_new_url": "",
    }


# --------------------------------------------------------------------------- Workspace-Only Runtime


class WorkspaceOnlyRuntime:
    """In-process read/browse runtime for a workspace directory without an `.orch/runs/` folder yet."""

    def __init__(self, workspace: Path, name: str = ""):
        self.workspace = Path(workspace).expanduser().resolve()
        self.name = name or self.workspace.name

    @property
    def settings(self) -> Dict[str, Any]:
        from ..config import with_shared_models
        from .accounts import _load_settings_yaml
        return with_shared_models(_load_settings_yaml(self.workspace))

    def state(self) -> Dict[str, Any]:
        return {
            "version": CONTRACT_VERSION,
            "now": time.time(),
            "paused": True,
            "finished": False,
            "night": False,
            "run": {
                "id": "",
                "project": self.name,
                "workspace": str(self.workspace),
                "goal": "",
            },
            "agents": {},
            "turns": {},
            "messages": {},
            "gates": {},
            "milestones": [],
            "jobs": {},
            "work_board": {"items": {}, "flow_revision": ""},
            "rubrics": {},
            "mirror_groups": {},
            "catalog": [],
            "inbox_by_agent": {},
            "file_backed": False,
            "viewer": {"orch_running": False, "workspace_only": True},
        }

    def dashboard_state(self) -> Dict[str, Any]:
        return self.state()

    def submit(self, command: Any) -> Dict[str, Any]:
        return {
            "ok": False,
            "error": "No Orch run is active in this workspace yet. Run `orch init --project` and `orch run . --serve` to start agents.",
        }

    def message(self, id: str) -> Optional[Message]:
        return None

    def messages(self, before: int = 0, limit: int = 50, q: str = "", agent: str = "") -> Tuple[List[Message], bool]:
        return [], False


# --------------------------------------------------------------------------- ProjectHub


def bootstrap_paused_run(workspace: Path, name: str = "", goal: str = "") -> Path:
    """Create a real paused v2 run (`paused=True` via an open `PAUSE` gate, `file_backed=True`)
    inside `<workspace>/.orch/runs/<project>/<run_id>/` so the Web UI can configure team/models/goal/board
    immediately without manual CLI `orch init`."""
    from .adapters.base import SystemClock
    from .contracts import Snapshot
    from .store import Store

    ws = Path(workspace).expanduser().resolve()
    proj = _slugify_project_id(name or ws.name)
    stamp = time.strftime("%Y%m%d-%H%M%S", time.localtime())
    run_id = f"{stamp}-init"
    run_dir = ws / ".orch" / "runs" / proj / run_id
    run_dir.mkdir(parents=True, exist_ok=True)

    goal_text = (goal or "").strip() or _read_goal(ws)
    clock = SystemClock()
    now = clock.now()
    init_snap = Snapshot(
        now=now,
        run=RunInfo(
            id=run_id,
            project=name or ws.name,
            workspace=str(ws),
            run_dir=str(run_dir),
            goal=goal_text,
        ),
        file_backed=True,
    )
    store = Store.create(run_dir, clock, init_snap)
    try:
        store.act(
            "bootstrap-pause",
            [
                OpenGate(
                    Gate(
                        id="pause-init",
                        kind=GateKind.PAUSE,
                        text="Project created — configure your team and goal, then resume.",
                        opened=now,
                    )
                )
            ],
        )
    finally:
        store.close()
    return run_dir


class PausedProjectRuntime:
    """In-process Store-backed runtime for a paused-first bootstrapped v2 project.
    Supports WorkerAdd, SwitchModel, SetFixerTimer, ResumeRun, PauseRun, /api/file, /api/assignments,
    and /api/rubrics directly without requiring a separate CLI daemon."""

    def __init__(self, run_dir: Path, workspace: Path, name: str = ""):
        from .adapters.base import SystemClock
        from .store import Store

        self.run_dir = Path(run_dir).expanduser().resolve()
        self.workspace = Path(workspace).expanduser().resolve()
        self.name = name or self.workspace.name
        self.clock = SystemClock()
        self.store = Store(self.run_dir, self.clock)

    @property
    def settings(self) -> Dict[str, Any]:
        from ..config import with_shared_models
        from .accounts import _load_settings_yaml
        return with_shared_models(_load_settings_yaml(self.workspace))

    def state(self) -> Dict[str, Any]:
        snap = self.store.snapshot()
        out = public_state(snap, dashboard=False)
        out["viewer"] = {"orch_running": False, "bootstrapped": True}
        return out

    def dashboard_state(self) -> Dict[str, Any]:
        snap = self.store.snapshot()
        out = public_state(snap, dashboard=True)
        out["viewer"] = {"orch_running": False, "bootstrapped": True}
        return out

    def submit(self, command: Any) -> Dict[str, Any]:
        from . import models as rt_models, routing as rt_routing, supervisor as rt_supervisor, workers as rt_workers
        if self.store.readonly:
            return {"ok": False, "error": "Controller is starting"}

        snap = self.store.snapshot()
        now = self.clock.now()
        if isinstance(command, (WorkerAdd, WorkerClose, WorkerReopen, WorkerDelete, WorkerRestore, CriticAdd)):
            choices = rt_models.catalog_choices(self.settings)
            actions = rt_workers.decide(snap, command, (), choices)
            self.store.act(f"cmd/{command.id}", actions)
            reply = next((a for a in actions if isinstance(a, CommandReply)), CommandReply(command.id))
            return reply_json(reply)
        if isinstance(command, SetFixerTimer):
            actions = rt_supervisor.decide(snap, command, ())
            self.store.act(f"cmd/{command.id}", actions)
            reply = next((a for a in actions if isinstance(a, CommandReply)), CommandReply(command.id))
            return reply_json(reply)
        if isinstance(command, SetAgentAlias):
            a = snap.agents.get(command.agent)
            if a is None:
                return {"ok": False, "error": f"Unknown agent: {command.agent}"}
            try:
                clean = validate_agent_alias(command.alias)
            except ValueError as exc:
                return {"ok": False, "error": str(exc)}
            self.store.set_agent(a.id, alias=clean)
            return {"ok": True, "agent": a.id, "alias": clean}
        if isinstance(command, SwitchModel):
            a = snap.agents.get(command.agent)
            if a is None:
                return {"ok": False, "error": f"Unknown agent: {command.agent}"}
            choices_map = rt_models.catalog_choices(self.settings)

            def _resolve_choice(raw_id: str, explicit_effort: str = "", fallback_choice: Optional[Choice] = None) -> Choice:
                base_id, _, inline_effort = (raw_id or "").strip().partition("@")
                eff = (explicit_effort or inline_effort or "").strip()
                c = choices_map.get(base_id) or rt_models._resolve_discovered_choice(base_id, self.settings)
                if c is None:
                    fb = fallback_choice or a.choice
                    backend = base_id.split(".", 1)[0] if "." in base_id else (fb.backend or "claude")
                    c = Choice(
                        backend=backend,
                        model=base_id or fb.model,
                        effort=eff or fb.effort,
                        model_id=base_id or fb.model_id,
                    )
                elif eff:
                    c = Choice(
                        backend=c.backend,
                        provider=c.provider,
                        model=c.model,
                        effort=eff,
                        model_id=c.model_id,
                        options=dict(c.options),
                        env=dict(c.env),
                    )
                return c

            want_model = (command.model or "").strip() or a.choice.model_id
            chosen = _resolve_choice(want_model, command.effort or "", a.choice)
            if command.backups is not None:
                backup_choices = [
                    _resolve_choice(bid)
                    for bid in command.backups
                    if isinstance(bid, str) and bid.strip() and bid.strip().partition("@")[0] != chosen.model_id
                ]
            else:
                backup_choices = [ch for ch in a.choices[1:] if ch.model_id != chosen.model_id]
            with self.store._mutex, self.store._change() as c:
                ag = c.known(command.agent)
                ag.choice = chosen
                ag.choices = [chosen] + backup_choices
                ag.session_key = chosen.session_key
            return {"ok": True, "data": {"agent": command.agent, "choice": chosen.public(), "backups": [_choice_id(b.public()) for b in backup_choices]}}
        if isinstance(command, ResumeRun):
            closes = [CloseGate(g.id, answer="Resumed") for g in snap.open_gates() if g.kind == GateKind.PAUSE]
            if closes:
                self.store.act(f"cmd/{command.id}", closes)
            return {"ok": True}
        if isinstance(command, PauseRun):
            gate = Gate(id=f"pause-{int(now * 1000)}", kind=GateKind.PAUSE, text="Paused by user", opened=now)
            self.store.act(f"cmd/{command.id}", [OpenGate(gate)])
            return {"ok": True}
        actions = rt_routing.decide(snap, command, ())
        if actions:
            self.store.act(f"cmd/{command.id}", actions)
            reply = next((a for a in actions if isinstance(a, CommandReply)), CommandReply(command.id))
            return reply_json(reply)
        return {"ok": False, "error": f"Unsupported command in paused bootstrap mode: {type(command).__name__}"}

    def message(self, id: str) -> Optional[Message]:
        return self.store.snapshot().messages.get(id)

    def messages(self, before: int = 0, limit: int = 50, q: str = "", agent: str = "") -> Tuple[List[Message], bool]:
        return self.store.messages(before=before, limit=limit, q=q, agent=agent)


def materialize_paused_project_config(workspace: Path, snap: Any) -> bool:
    """Write `.orch/settings.yaml` (`models:`) and `.orch/agents/<id>/agent.yaml` from a
    UI-bootstrapped `PausedProjectRuntime` snapshot so `orch run . --resume` can launch cleanly.
    Returns True if agents exist and config is ready."""
    import yaml

    ws = Path(workspace).expanduser().resolve()
    orch_dir = ws / ".orch"
    orch_dir.mkdir(parents=True, exist_ok=True)
    agents = getattr(snap, "agents", {}) or {}
    active = {aid: a for aid, a in agents.items() if getattr(a, "lifecycle", None) != Lifecycle.DELETED}
    if not active:
        return False

    settings_path = orch_dir / "settings.yaml"
    settings: Dict[str, Any] = {}
    if settings_path.is_file():
        try:
            loaded = yaml.safe_load(settings_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                settings = loaded
        except Exception:
            settings = {}
    from ..config import with_shared_models
    shared = with_shared_models({}).get("models", {})
    if not shared:
        settings.setdefault("agy_dangerously_skip_permissions", True)
    models_cfg = settings.setdefault("models", {})
    if not isinstance(models_cfg, dict):
        models_cfg = {}
        settings["models"] = models_cfg

    def _slug(s: str) -> str:
        return re.sub(r"[^a-z0-9._-]+", "-", (s or "").strip().lower()).strip("-") or "default"

    goal_path = orch_dir / "goal.md"
    if not goal_path.is_file():
        goal_text = str(getattr(getattr(snap, "run", None), "goal", "") or "").strip()
        goal_path.write_text((goal_text + "\n") if goal_text else "# Project Goal\n", encoding="utf-8")

    for aid, a in active.items():
        role = str(getattr(a, "role", "worker") or "worker")
        ch = getattr(a, "choice", None)
        backend = str(getattr(ch, "backend", "") or "agy").strip().lower()
        provider = str(getattr(ch, "provider", "") or "").strip()
        model = str(getattr(ch, "model", "") or "").strip()
        effort = str(getattr(ch, "effort", "") or "").strip()
        if not model:
            continue
        mid = f"{backend}.{_slug(provider)}.{_slug(model)}" if provider else f"{backend}.{_slug(model)}"
        if effort and not mid.endswith(f"-{_slug(effort)}"):
            mid = f"{mid}-{_slug(effort)}"
        # Reference a selected catalog entry by ID. Synthesizing it from the
        # display name loses provider routing, executable and environment.
        selected = str(getattr(ch, "model_id", "") or "")
        if selected and (selected in shared or selected in models_cfg):
            mid = selected
        elif mid not in models_cfg:
            bo: Dict[str, Any] = {"model": model}
            if backend == "agy":
                bo["dangerously_skip_permissions"] = True
            elif backend == "claude" and effort:
                bo["effort"] = effort
            elif backend == "codex":
                cfg: List[str] = []
                if provider:
                    cfg.append(f'model_provider="{provider}"')
                if effort:
                    cfg.append(f'model_reasoning_effort="{effort}"')
                if cfg:
                    bo["config"] = cfg
            models_cfg[mid] = {"backend": backend, "backend_options": bo}

        adir = orch_dir / "agents" / aid
        adir.mkdir(parents=True, exist_ok=True)
        ayaml = adir / "agent.yaml"
        if not ayaml.is_file():
            doc: Dict[str, Any] = {
                "role": "verifier" if role == "critic" else role,
                "model": mid,
            }
            if mid == selected and effort:
                doc["backend_options"] = {"effort": effort}
            tier = str(getattr(a, "tier", "") or "").strip()
            if role == "worker" and tier:
                doc["tier"] = tier
            if role == "manager":
                doc["goal_file"] = str(goal_path)
                doc["max_rounds"] = 400
            ayaml.write_text(yaml.safe_dump(doc, sort_keys=False, allow_unicode=True), encoding="utf-8")

    settings_path.write_text(yaml.safe_dump(settings, sort_keys=False, allow_unicode=True), encoding="utf-8")
    return True


def _pick_free_loopback_port() -> int:
    import socket

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def find_latest_run_dir(workspace: Path) -> Optional[Path]:
    """Find the most recent `<workspace>/.orch/runs/<monitor>/<run_id>` containing `state.json`, if any."""
    runs_root = Path(workspace).expanduser().resolve() / ".orch" / "runs"
    if not runs_root.is_dir():
        return None
    candidates: List[Tuple[float, str, Path]] = []
    try:
        with os.scandir(runs_root) as mon_entries:
            for mon in mon_entries:
                if mon.is_symlink() or not mon.is_dir(follow_symlinks=False):
                    continue
                try:
                    with os.scandir(mon.path) as run_entries:
                        for run in run_entries:
                            if run.is_symlink() or not run.is_dir(follow_symlinks=False):
                                continue
                            state_file = os.path.join(run.path, "state.json")
                            if not os.path.isfile(state_file):
                                continue
                            try:
                                mtime = os.stat(state_file).st_mtime
                            except OSError:
                                mtime = 0.0
                            candidates.append((mtime, run.name, Path(run.path)))
                except OSError:
                    continue
    except OSError:
        return None
    if not candidates:
        return None
    candidates.sort(key=lambda item: (item[0], item[1]))
    return candidates[-1][2]


_RESERVED_URL_SLUGS = frozenset({"api", "assets", "sounds", "katex", "index.html", "favicon.ico", "log"})


def project_url_slug(name_or_id: str) -> str:
    """Normalize a project name/id into a single URL path segment (preserving Unicode)."""
    cleaned = re.sub(r"[/\\?#]+", "", (name_or_id or "").strip())
    cleaned = re.sub(r"\s+", "-", cleaned).strip("-")
    return cleaned


def _slugify_project_id(raw: str) -> str:
    cleaned = _SAFE_ID_SUB_RE.sub("-", (raw or "").strip().lower()).strip("-.")
    if not cleaned:
        cleaned = "project"
    if not cleaned[0].isalnum():
        cleaned = f"p-{cleaned}"
    return cleaned[:64]


def _probe_sibling_v2_server(
    workspace: Path,
    sibling_ports: Sequence[int],
    *,
    self_port: Optional[int] = None,
    protected_ports: frozenset[int] = PROTECTED_PORTS,
    timeout: float = 0.35,
) -> Optional[str]:
    """Check loopback sibling preview ports for a v2 server already hosting `workspace`.
    Never probes `protected_ports` (e.g. 8767) or `self_port`."""
    import urllib.request

    target_ws = str(workspace.expanduser().resolve())
    for port in sibling_ports:
        if port in protected_ports or (self_port is not None and port == self_port):
            continue
        url = f"http://127.0.0.1:{port}/api/state?view=board"
        try:
            req = urllib.request.Request(url, headers={"Host": f"127.0.0.1:{port}"})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                if resp.status != 200:
                    continue
                data = json.loads(resp.read().decode("utf-8", errors="replace"))
        except Exception:
            continue
        if not isinstance(data, dict):
            continue
        if int(data.get("version") or 0) < 2:
            continue
        ws_str = str((data.get("run") or {}).get("workspace") or "").strip()
        if not ws_str:
            continue
        try:
            if str(Path(ws_str).expanduser().resolve()) == target_ws:
                return f"http://127.0.0.1:{port}"
        except OSError:
            continue
    return None


def _fetch_proxy_state_sync(proxy_url: str, timeout: float = 0.6) -> Optional[Dict[str, Any]]:
    import urllib.request

    parsed = urlparse(proxy_url)
    host_hdr = parsed.netloc
    try:
        req = urllib.request.Request(f"{proxy_url}/api/state?view=board", headers={"Host": host_hdr})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            if resp.status != 200:
                return None
            data = json.loads(resp.read().decode("utf-8", errors="replace"))
            return data if isinstance(data, dict) else None
    except Exception:
        return None


@dataclass
class ProjectSlot:
    """One registered project managed by `ProjectHub`."""

    id: str
    name: str
    workspace: Path
    mode: str  # "local" | "proxy" | "workspace_only"
    board: Optional[Any] = None  # Board instance for "local" and "workspace_only"
    proxy_url: str = ""  # loopback URL for "proxy"
    is_primary: bool = False
    has_orch_run: bool = False
    run_id: str = ""
    run_dir: str = ""


def _read_goal(workspace: Path) -> str:
    path = workspace / ".orch" / "goal.md"
    try:
        if not path.parent.is_symlink() and not path.is_symlink() and path.is_file():
            return path.read_text(encoding="utf-8")
    except (OSError, UnicodeError):
        pass
    return ""


class ProjectHub:
    """Manages multiple Projects/Workspaces behind one Python `aiohttp` Board server."""

    def __init__(
        self,
        primary_board: Any,
        *,
        hub_registry_path: Optional[Path] = None,
        home_dir: Optional[Path] = None,
        sibling_ports: Sequence[int] = DEFAULT_SIBLING_PORTS,
        self_port: Optional[int] = None,
        protected_workspaces: Sequence[Path] = PROTECTED_WORKSPACES,
        protected_ports: frozenset[int] = PROTECTED_PORTS,
        enable_sibling_probe: bool = True,
    ):
        self._lock = threading.RLock()
        self.home_dir = Path(home_dir).expanduser().resolve() if home_dir else getattr(primary_board, "home_dir", Path.home().resolve())
        self.registry_path = (
            Path(hub_registry_path).expanduser().resolve()
            if hub_registry_path is not None
            else (self.home_dir / ".orch" / "hub_projects.json")
        )
        self.sibling_ports = tuple(int(p) for p in sibling_ports if int(p) not in protected_ports)
        self.self_port = self_port
        self.protected_workspaces = tuple(Path(p).expanduser().resolve() for p in protected_workspaces)
        self.protected_ports = frozenset(protected_ports)
        self.enable_sibling_probe = bool(enable_sibling_probe)

        self._slots: Dict[str, ProjectSlot] = {}
        self._order: List[str] = []
        self._primary_id: str = ""
        self._active_id: str = ""

        self._register_primary(primary_board)
        self._load_registry()

    def _register_primary(self, board: Any) -> None:
        st: Dict[str, Any] = {}
        try:
            rt = getattr(board, "runtime", None)
            if rt is not None and hasattr(rt, "dashboard_state"):
                st = rt.dashboard_state()
            elif rt is not None and hasattr(rt, "state"):
                st = rt.state()
            else:
                st = board.dashboard_state()
        except Exception:
            st = {}
        run_info = st.get("run") if isinstance(st.get("run"), Mapping) else {}
        ws_str = str(run_info.get("workspace") or "").strip()
        ws = Path(ws_str).expanduser().resolve() if ws_str else Path(board.run_dir).expanduser().resolve()
        proj_name = str(run_info.get("project") or ws.name or "default").strip()
        pid = _slugify_project_id(proj_name)
        run_id = str(run_info.get("id") or "")
        run_dir = str(getattr(board, "run_dir", "") or "")
        is_ws_only = isinstance(getattr(board, "runtime", None), WorkspaceOnlyRuntime)
        slot = ProjectSlot(
            id=pid,
            name=proj_name,
            workspace=ws,
            mode="workspace_only" if is_ws_only else "local",
            board=board,
            proxy_url="",
            is_primary=True,
            has_orch_run=not is_ws_only,
            run_id=run_id,
            run_dir="" if is_ws_only else run_dir,
        )
        self._slots[pid] = slot
        self._order.append(pid)
        self._primary_id = pid
        self._active_id = pid

    @property
    def primary_board(self) -> Any:
        return self._slots[self._primary_id].board

    @property
    def active_project_id(self) -> str:
        with self._lock:
            return self._active_id

    def set_self_port(self, port: int) -> None:
        with self._lock:
            self.self_port = int(port)

    def close(self) -> None:
        with self._lock:
            boards = [
                slot.board for slot in self._slots.values()
                if slot.board is not None and not slot.is_primary
            ]
        for b in boards:
            try:
                b.close()
            except Exception:
                pass

    def all_local_boards(self) -> List[Tuple[str, Any]]:
        """Return `(project_id, board)` for every in-process project slot."""
        with self._lock:
            return [
                (pid, self._slots[pid].board)
                for pid in self._order
                if pid in self._slots and self._slots[pid].board is not None
            ]

    def resolve_slot_by_slug(self, raw_slug: str) -> Optional[ProjectSlot]:
        """Resolve a project slot from a URL path segment or alias (id, name, slugified name, or workspace basename)."""
        seg = (raw_slug or "").strip()
        if not seg or seg.lower() in _RESERVED_URL_SLUGS:
            return None
        key = seg.lower()
        slug_key = project_url_slug(seg).lower()
        with self._lock:
            slots = [self._slots[pid] for pid in self._order if pid in self._slots]
        for slot in slots:
            if slot.id.lower() == key:
                return slot
        for slot in slots:
            if (slot.name or "").strip().lower() == key:
                return slot
        if slug_key:
            for slot in slots:
                if project_url_slug(slot.name or "").lower() == slug_key:
                    return slot
        for slot in slots:
            if slot.workspace.name and slot.workspace.name.lower() == key:
                return slot
        return None

    def resolve_slot(self, project_id: str = "") -> Optional[ProjectSlot]:
        with self._lock:
            pid = (project_id or "").strip()
            if not pid:
                return self._slots.get(self._active_id)
            exact = self._slots.get(pid)
            if exact is not None:
                return exact
        return self.resolve_slot_by_slug(pid)

    def _unique_id(self, base_name: str) -> str:
        base = _slugify_project_id(base_name)
        if base not in self._slots:
            return base
        n = 2
        while f"{base}-{n}" in self._slots:
            n += 1
        return f"{base}-{n}"

    def _make_inprocess_board(self, ws: Path, name: str, *, goal: str = "") -> Tuple[Any, str, bool, str, str]:
        from . import board as rt_board
        from . import texts as rt_texts

        latest_run = find_latest_run_dir(ws)
        if latest_run is not None:
            viewer = rt_board.Viewer(latest_run)
            words = (lambda ref, v=viewer: rt_texts.words(ref, v.snapshot()))
            runs_root = latest_run.parent.parent if latest_run.parent and latest_run.parent.parent else None
            b = rt_board.Board(viewer, latest_run, words=words, runs_root=runs_root, home_dir=self.home_dir)
            st = b.dashboard_state()
            run_id = str((st.get("run") or {}).get("id") or latest_run.name)
            return b, "local", True, run_id, str(latest_run)

        try:
            run_dir = bootstrap_paused_run(ws, name=name, goal=goal)
            rt = PausedProjectRuntime(run_dir, ws, name=name)
            words = (lambda ref, s=rt.store: rt_texts.words(ref, s.snapshot()))
            runs_root = run_dir.parent.parent
            b = rt_board.Board(rt, run_dir, words=words, runs_root=runs_root, home_dir=self.home_dir)
            return b, "local", True, run_dir.name, str(run_dir)
        except OSError:
            rt = WorkspaceOnlyRuntime(ws, name=name)
            virtual_rd = ws / ".orch" / "workspace_slot"
            b = rt_board.Board(rt, virtual_rd, home_dir=self.home_dir)
            return b, "workspace_only", False, "", ""

    def _load_registry(self) -> None:
        if not self.registry_path.is_file():
            return
        try:
            data = json.loads(self.registry_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return
        if not isinstance(data, dict):
            return
        entries = data.get("projects")
        if not isinstance(entries, list):
            return
        for item in entries:
            if not isinstance(item, dict):
                continue
            ws_raw = str(item.get("workspace") or "").strip()
            if not ws_raw:
                continue
            ws = Path(ws_raw).expanduser()
            if not ws.is_dir():
                continue
            ws_res = ws.resolve()
            if is_protected_workspace(ws_res, self.protected_workspaces):
                continue
            # Skip if already registered by workspace path (e.g. primary project)
            if any(s.workspace == ws_res for s in self._slots.values()):
                continue
            raw_proxy = str(item.get("proxy_url") or "").strip()
            proxy_url = validate_loopback_proxy_url(raw_proxy, protected_ports=self.protected_ports) if raw_proxy else None
            name = str(item.get("name") or ws_res.name).strip() or ws_res.name
            want_id = str(item.get("id") or "").strip()
            pid = want_id if (want_id and _PROJECT_ID_RE.fullmatch(want_id) and want_id not in self._slots) else self._unique_id(name)

            if proxy_url:
                slot = ProjectSlot(
                    id=pid,
                    name=name,
                    workspace=ws_res,
                    mode="proxy",
                    board=None,
                    proxy_url=proxy_url,
                    is_primary=False,
                    has_orch_run=True,
                )
            else:
                b, mode, has_run, run_id, run_dir = self._make_inprocess_board(ws_res, name)
                slot = ProjectSlot(
                    id=pid,
                    name=name,
                    workspace=ws_res,
                    mode=mode,
                    board=b,
                    proxy_url="",
                    is_primary=False,
                    has_orch_run=has_run,
                    run_id=run_id,
                    run_dir=run_dir,
                )
            self._slots[pid] = slot
            self._order.append(pid)

    def _save_registry(self) -> None:
        with self._lock:
            payload = {
                "version": 1,
                "active_project_id": self._active_id,
                "projects": [
                    {
                        "id": self._slots[pid].id,
                        "name": self._slots[pid].name,
                        "workspace": str(self._slots[pid].workspace),
                        "proxy_url": self._slots[pid].proxy_url,
                    }
                    for pid in self._order
                    if pid in self._slots and not self._slots[pid].is_primary
                ],
            }
        self.registry_path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=str(self.registry_path.parent), prefix=".hub_projects.")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                json.dump(payload, fh, indent=2, ensure_ascii=False)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp, self.registry_path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise

    def _serialize_slot(self, slot: ProjectSlot, *, proxy_state: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        is_git, branch = _git_quick_info(slot.workspace)
        state_dict: Dict[str, Any] = {}
        run_id = slot.run_id
        run_dir = slot.run_dir
        paused = True
        has_run = slot.has_orch_run

        if slot.mode == "proxy":
            st = proxy_state if proxy_state is not None else _fetch_proxy_state_sync(slot.proxy_url)
            if isinstance(st, dict):
                state_dict = st
                run_info = st.get("run") if isinstance(st.get("run"), Mapping) else {}
                run_id = str(run_info.get("id") or run_id)
                run_dir = str(run_info.get("run_dir") or run_dir)
                paused = bool(st.get("paused", True))
                has_run = True
        elif slot.board is not None:
            try:
                state_dict = slot.board.dashboard_state()
                run_info = state_dict.get("run") if isinstance(state_dict.get("run"), Mapping) else {}
                run_id = str(run_info.get("id") or run_id)
                if slot.mode == "local":
                    run_dir = str(slot.board.run_dir)
                paused = bool(state_dict.get("paused", True))
            except Exception:
                state_dict = {}

        jobs = _roster_jobs(state_dict)
        goal = _read_goal(slot.workspace)
        naming_model: Dict[str, Any] = {}
        try:
            from . import accounts as rt_accounts

            nm = rt_accounts.get_naming_model(slot.workspace)
            if isinstance(nm, Mapping):
                naming_model = {
                    "model": str(nm.get("model") or ""),
                    "provider": str(nm.get("provider") or nm.get("backend") or ""),
                    "effort": str(nm.get("effort") or ""),
                    "backend": str(nm.get("backend") or ""),
                    "disabled": bool(nm.get("disabled", False)),
                    "backups": list(nm.get("backups") or []),
                }
        except Exception:
            naming_model = {}
        return {
            "id": slot.id,
            "name": slot.name,
            "workspace": str(slot.workspace),
            "goal": goal,
            "run_id": run_id,
            "run_dir": run_dir,
            "is_git": is_git,
            "branch": branch,
            "paused": paused,
            "has_orch_run": has_run,
            "mode": slot.mode,
            "is_primary": slot.is_primary,
            "naming_model": naming_model,
            "jobs": jobs,
            "roster": build_team_roster(state_dict, jobs=jobs, goal_text=goal),
        }

    def list_workspaces(self) -> Dict[str, Any]:
        with self._lock:
            slots = [self._slots[pid] for pid in self._order if pid in self._slots]
            active_id = self._active_id
        return {
            "ok": True,
            "active_project_id": active_id,
            "projects": [self._serialize_slot(slot) for slot in slots],
        }

    def add_workspace(
        self,
        raw_path: str,
        *,
        name: str = "",
        proxy_url: str = "",
        goal: str = "",
    ) -> Tuple[int, Dict[str, Any]]:
        path_str = (raw_path or "").strip()
        if not path_str or "\x00" in path_str:
            return 400, {"ok": False, "error": "Absolute workspace path is required"}
        p = Path(path_str).expanduser()
        if not p.is_absolute():
            return 400, {"ok": False, "error": "Workspace path must be an absolute path"}
        try:
            ws = p.resolve()
        except OSError:
            return 400, {"ok": False, "error": "Invalid workspace path"}
        if not ws.is_dir():
            return 404, {"ok": False, "error": f"Directory not found: {ws}"}
        if is_protected_workspace(ws, self.protected_workspaces):
            return 403, {"ok": False, "error": "Protected fallback repository cannot be registered in the Hub"}

        validated_proxy: Optional[str] = None
        if proxy_url:
            validated_proxy = validate_loopback_proxy_url(proxy_url, protected_ports=self.protected_ports)
            if validated_proxy is None:
                return 403, {"ok": False, "error": "Proxy URL must be a non-protected loopback HTTP server"}

        if not isinstance(goal, str):
            return 400, {"ok": False, "error": "Goal must be text"}
        if goal.strip():
            path = ws / ".orch" / "goal.md"
            if path.parent.is_symlink() or path.is_symlink():
                return 403, {"ok": False, "error": "Cannot write goal through a symbolic link"}
            try:
                path.parent.mkdir(exist_ok=True)
                file = tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False)
                try:
                    with file:
                        file.write(goal)
                    os.replace(file.name, path)
                finally:
                    Path(file.name).unlink(missing_ok=True)
            except (OSError, UnicodeError):
                return 400, {"ok": False, "error": "Could not save project goal"}

        with self._lock:
            # Idempotent: if already registered by resolved workspace path, return existing slot.
            for existing in self._slots.values():
                if existing.workspace == ws:
                    return 200, {
                        "ok": True,
                        "project": self._serialize_slot(existing),
                        "active_project_id": self._active_id,
                    }

        if validated_proxy is None and self.enable_sibling_probe and self.sibling_ports:
            validated_proxy = _probe_sibling_v2_server(
                ws,
                self.sibling_ports,
                self_port=self.self_port,
                protected_ports=self.protected_ports,
            )

        label = (name or "").strip() or ws.name
        with self._lock:
            pid = self._unique_id(label)
            if validated_proxy:
                slot = ProjectSlot(
                    id=pid,
                    name=label,
                    workspace=ws,
                    mode="proxy",
                    board=None,
                    proxy_url=validated_proxy,
                    is_primary=False,
                    has_orch_run=True,
                )
            else:
                b, mode, has_run, run_id, run_dir = self._make_inprocess_board(ws, label, goal=goal)
                slot = ProjectSlot(
                    id=pid,
                    name=label,
                    workspace=ws,
                    mode=mode,
                    board=b,
                    proxy_url="",
                    is_primary=False,
                    has_orch_run=has_run,
                    run_id=run_id,
                    run_dir=run_dir,
                )
            self._slots[pid] = slot
            self._order.append(pid)
            self._save_registry()
            active_id = self._active_id
        return 200, {
            "ok": True,
            "project": self._serialize_slot(slot),
            "active_project_id": active_id,
        }

    def start_paused_project(self, project_id: str, command_id: str = "") -> Tuple[int, Dict[str, Any]]:
        """Promote a UI-bootstrapped `PausedProjectRuntime` slot to a live background Orch controller
        on ResumeRun/Start, upgrade the slot to proxy mode, and nudge Manager on fresh runs."""
        import sys
        import urllib.request
        import uuid

        slot = self.resolve_slot(project_id)
        if slot is None or slot.board is None:
            return 404, {"ok": False, "error": f"Unknown project: {project_id}"}
        rt = getattr(slot.board, "runtime", None)
        if not isinstance(rt, PausedProjectRuntime):
            return 400, {"ok": False, "error": "Project is already running"}

        snap = rt.store.snapshot()
        has_messages = bool(snap.messages)
        has_manager = "manager" in snap.agents and snap.agents["manager"].lifecycle != Lifecycle.DELETED

        resume = ResumeRun(id=command_id or f"resume-{int(time.time() * 1000)}")
        if os.environ.get("ORCH_HUB_NO_AUTO_SPAWN") == "1":
            return 200, rt.submit(resume)

        if not materialize_paused_project_config(slot.workspace, snap):
            return 200, {"ok": True, "warning": "No agents configured yet"}

        port = _pick_free_loopback_port()
        log_path = slot.workspace / ".orch" / f"orch-v2-{port}.log"
        iso_reg = slot.workspace / ".orch" / "hub_projects.json"
        cmd = [
            sys.executable, "-m", "orch", "run", ".",
            "--resume", "--serve",
            "--host", "127.0.0.1", "--port", str(port),
            "--hub-registry", str(iso_reg),
        ]
        # Hand the exclusive run lock to the controller. While it starts, the
        # hub may read the last snapshot but must not write a second copy.
        with self._lock:
            if rt.store.readonly:
                return 409, {"ok": False, "error": "Controller is starting"}
            rt.submit(resume)
            rt.store.close()
            rt.store.readonly = True

        def restore_paused() -> None:
            from .store import Store, StoreError
            try:
                rt.store = Store(rt.run_dir, rt.clock)
            except StoreError:
                return  # A live controller owns the lock.
            rt.submit(PauseRun(id="failed-start-" + uuid.uuid4().hex))

        try:
            with open(log_path, "ab") as lf:
                subprocess.Popen(
                    cmd,
                    cwd=str(slot.workspace),
                    stdout=lf,
                    stderr=subprocess.STDOUT,
                    start_new_session=True,
                )
        except OSError as exc:
            restore_paused()
            return 500, {"ok": False, "error": f"Failed to spawn project controller: {exc}"}

        base_url = f"http://127.0.0.1:{port}"
        ready = False
        for _ in range(30):
            time.sleep(0.4)
            try:
                with urllib.request.urlopen(f"{base_url}/api/state", timeout=2) as r:
                    if r.status == 200:
                        ready = True
                        break
            except Exception:
                pass
        if not ready:
            restore_paused()
            return 502, {"ok": False, "error": f"Controller failed to start on port {port}; see {log_path}"}

        with self._lock:
            slot.mode = "proxy"
            slot.proxy_url = base_url
            slot.board = None
            slot.has_orch_run = True
        self._save_registry()

        # Nudge manager automatically on a brand-new run so it reads goal.md and begins
        if has_manager and not has_messages:
            nudge = {
                "type": "Chat",
                "id": "x" + uuid.uuid4().hex[:12],
                "agent": "manager",
                "text": "The project has started. Please read `.orch/goal.md`, inspect the current workspace progress and existing deliverables, and lay out your plan and initial assignments.",
            }
            try:
                req = urllib.request.Request(
                    f"{base_url}/api/command",
                    data=json.dumps(nudge).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req, timeout=5):
                    pass
            except Exception:
                pass

        return 200, {"ok": True, "data": {"port": port, "proxy_url": base_url, "nudged_manager": has_manager and not has_messages}}

    def switch_workspace(self, project_id: str) -> Tuple[int, Dict[str, Any]]:
        pid = (project_id or "").strip()
        with self._lock:
            slot = self._slots.get(pid)
            if slot is None:
                return 404, {"ok": False, "error": f"Unknown project_id: {pid!r}"}
            self._active_id = pid
            self._save_registry()
        return 200, {
            "ok": True,
            "active_project_id": pid,
            "project": self._serialize_slot(slot),
        }

    def rename_workspace(self, project_id: str, new_name: str) -> Tuple[int, Dict[str, Any]]:
        pid = (project_id or "").strip()
        label = (new_name or "").strip()
        if not label:
            return 400, {"ok": False, "error": "Project name cannot be empty"}
        with self._lock:
            slot = self._slots.get(pid)
            if slot is None:
                return 404, {"ok": False, "error": f"Unknown project_id: {pid!r}"}
            slot.name = label
            self._save_registry()
            active_id = self._active_id
        return 200, {
            "ok": True,
            "project": self._serialize_slot(slot),
            "active_project_id": active_id,
        }

    def remove_workspace(self, project_id: str) -> Tuple[int, Dict[str, Any]]:
        pid = (project_id or "").strip()
        with self._lock:
            slot = self._slots.get(pid)
            if slot is None:
                return 404, {"ok": False, "error": f"Unknown project_id: {pid!r}"}
            if slot.is_primary:
                return 400, {"ok": False, "error": "Cannot remove the primary project of this Hub"}
            self._slots.pop(pid, None)
            self._order = [x for x in self._order if x != pid]
            if self._active_id == pid:
                self._active_id = self._primary_id
            self._save_registry()
            active_id = self._active_id
        if slot.board is not None:
            try:
                slot.board.close()
            except Exception:
                pass
        return 200, {"ok": True, "removed": pid, "active_project_id": active_id}

    def browse_dir(self, raw_path: str = "", *, show_hidden: bool = False) -> Tuple[int, Dict[str, Any]]:
        """Browse directories on the host for the browser-based 'Add Project' modal."""
        if (raw_path or "").strip():
            cand = Path(raw_path.strip()).expanduser()
            if not cand.is_absolute():
                return 400, {"ok": False, "error": "Browse path must be absolute"}
        else:
            active = self.resolve_slot()
            cand = active.workspace.parent if active is not None else self.home_dir
        try:
            resolved = cand.resolve()
        except OSError:
            return 400, {"ok": False, "error": "Invalid directory path"}
        if not resolved.is_dir():
            return 404, {"ok": False, "error": f"Directory not found: {resolved}"}

        entries: List[Dict[str, Any]] = []
        try:
            with os.scandir(resolved) as it:
                for de in it:
                    name = de.name
                    if not show_hidden and name.startswith("."):
                        continue
                    try:
                        if not de.is_dir(follow_symlinks=False):
                            continue
                        sub = Path(de.path).resolve()
                    except OSError:
                        continue
                    if is_protected_workspace(sub, self.protected_workspaces):
                        continue
                    entries.append({
                        "name": name,
                        "path": str(sub),
                        "is_git": (sub / ".git").exists(),
                        "has_orch": (sub / ".orch").is_dir(),
                    })
        except OSError as exc:
            return 403, {"ok": False, "error": str(exc)}

        entries.sort(key=lambda e: (e["name"].lower(), e["name"]))
        parent = str(resolved.parent) if resolved.parent != resolved else ""
        return 200, {
            "ok": True,
            "path": str(resolved),
            "parent": parent,
            "entries": entries,
        }

    def handle_workspaces_post(self, body: Any) -> Tuple[int, Dict[str, Any]]:
        if not isinstance(body, dict):
            return 400, {"ok": False, "error": "Invalid workspaces payload"}
        action = str(body.get("action") or "").strip().lower()
        if action == "add":
            return self.add_workspace(
                str(body.get("path") or ""),
                name=str(body.get("name") or ""),
                proxy_url=str(body.get("proxy_url") or ""),
                goal=body.get("goal", ""),
            )
        if action == "switch":
            return self.switch_workspace(str(body.get("project_id") or ""))
        if action == "rename":
            return self.rename_workspace(
                str(body.get("project_id") or ""),
                str(body.get("name") or ""),
            )
        if action == "remove":
            return self.remove_workspace(str(body.get("project_id") or ""))
        if action == "browse_dir":
            return self.browse_dir(
                str(body.get("path") or ""),
                show_hidden=bool(body.get("show_hidden", False)),
            )
        return 400, {"ok": False, "error": f"Unknown workspaces action: {action!r}"}
