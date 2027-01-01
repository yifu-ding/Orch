"""The dashboard server (UI-1 to UI-6 and Orch v2 HTTP + multiplexed WebSocket API).

Runs HTTP, static compiled React/Vite assets (`orch/runtime/page/dist/`), legacy API routes,
v2 REST endpoints, multiplexed conversation/status WebSocket (`/api/ws`), and workspace shell
PTY WebSocket (`/api/ws/terminal`) on the exact same port using `aiohttp.web` (zero hand-rolled
WebSocket framing).

    board = Board(runtime, run_dir, words=lambda ref: ..., runs_root=...)
    server, url = serve(board, host="127.0.0.1", port=8765)

Safety:
- Host and Origin header validation (`_host_ok`, plus optional VS Code proxy host on loopback bind).
- Strict path-traversal, symlink-escape, and secret-file (`.env*`, keys, `.orch/settings.yaml`,
  `.orch/agents/*`, `.git/*`) guards on all static and workspace file endpoints.
- `.html` previews on `/api/file-raw` are served with `Content-Security-Policy: sandbox allow-scripts`
  and `X-Content-Type-Options: nosniff`.
"""
from __future__ import annotations

import asyncio
import base64
from contextlib import nullcontext
import hashlib
import ipaddress
import json
import mimetypes
import os
import re
import shlex
import socket
import stat
import subprocess
import tempfile
import threading
import time
import uuid
from collections import deque
from dataclasses import dataclass, field, replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Mapping, Optional, Sequence, Set, Tuple, Union
from urllib.parse import parse_qs, quote, unquote, urlencode, urlparse

from aiohttp import ClientSession, ClientTimeout, WSMsgType, web

from .. import boards as B
from ..boards import digest as text_digest
from ..recorder import read_json
from . import accounts as rt_accounts, hub as rt_hub, model_picker, reports, skills as rt_skills, system_status as rt_sys, translate
from .contracts import (
    CONTRACT_VERSION,
    ORCH,
    USER,
    Agent,
    AgentStatus,
    AssignmentAction,
    Chat,
    CriticTell,
    EngineEvent,
    GateKind,
    Lifecycle,
    Message,
    MessageStatus,
    ModelInfo,
    Role,
    RunInfo,
    Send,
    SideChat,
    Snapshot,
    StreamKind,
    TextRef,
    UserCommand,
    from_dict,
    new_id,
    public_state,
    redact,
    to_dict,
)
from .golden import read_board
from .milestones import read_checklist
from .pty_host import PtyClosedError, PtyError, PtyHost
from .store import read_reply, read_turns

PAGE_DIR = Path(__file__).with_name("page")
PAGE_DIST_DIR = PAGE_DIR / "dist"
MAX_BODY = 1 << 20  # 1 MiB for /api/command
MAX_FILE = 4 << 20  # 4 MiB for text/edit file reads and saves
MAX_SKILL_ZIP_BODY = 16 << 20  # 16 MiB JSON payload for base64-encoded skill .zip uploads (<=10 MiB raw)
MAX_RAW_FILE = 64 << 20  # 64 MiB for binary/image/HTML/blob raw reads
MAX_SSE = 16  # open legacy SSE event streams
SSE_MAX_AGE = 120.0  # seconds before SSE sends `bye`
STATE_TTL = 0.25  # seconds a state snapshot is reused between requests
TICK = 0.4  # seconds between legacy SSE polls
WS_TICK = 0.15  # seconds between WebSocket background status/stream polls
LIVE_PAGE = 500  # most lines one /api/live answer holds
MESSAGE_PAGE = 100

SNAPSHOT_MAX_ITEMS = 75
SNAPSHOT_MAX_BYTES = 1 << 20  # 1 MiB JSON
BEFORE_MAX_ITEMS = 200
BEFORE_MAX_BYTES = 2 << 20  # 2 MiB JSON
DESKTOP_OUTPUT_HEAD_BYTES = 16 * 1024
MOBILE_OUTPUT_HEAD_BYTES = 4 * 1024
MAX_WS_MESSAGE_BYTES = 4 << 20
FILES_WALK_LIMIT = 2000
FILES_RESULT_LIMIT = 200

_NAME = re.compile(r"^[\w][\w.-]{0,63}$")
_SHA256_RE = re.compile(r"^[0-9a-fA-F]{64}$")
_SESSION_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
_NODE_ID_VALID = re.compile(r"^[\w.-]+$")
_LOOPBACK = ("localhost", "127.0.0.1", "::1")
_STREAM_KINDS = {k.value for k in StreamKind}

_FLOW = {  # old runs: purpose -> (from role, to role) of the turn's output
    "plan": ("manager", "user"), "kickoff": ("manager", "critic"), "restart": ("manager", "critic"),
    "answer": ("manager", "critic"), "review": ("manager", "user"), "feedback": ("manager", "critic"),
    "brief": ("critic", "worker"), "verify": ("critic", "worker"), "amend": ("critic", "worker"),
    "guidance": ("critic", "worker"), "report": ("critic", "manager"), "work": ("worker", "critic"),
    "par_assign": ("critic", "worker"), "par_review": ("critic", "worker"), "checkin": ("critic", "manager"),
    "ack": ("manager", "user"), "pause": ("manager", "user"),
}

_SECRET_BASENAMES = {
    ".env", ".npmrc", ".netrc", ".pypirc", ".git-credentials",
    "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa",
    "credentials.json", "secrets.yaml", "secrets.yml", "secrets.json",
}
_SECRET_SUFFIXES = (".pem", ".key", ".p12", ".pfx", ".jks", ".keystore")
_BLOCKED_DIRS = {".git", ".ssh", ".aws", ".gnupg"}
_SKIP_WALK_DIRS = {".git", ".orch", "node_modules", "__pycache__", ".venv", "venv"} | rt_hub._HIDDEN_HARNESS_AND_TOOL_DIRS

_IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico"}
_HTML_EXTS = {".html", ".htm", ".xhtml"}
_MD_EXTS = {".md", ".markdown"}
_CSV_EXTS = {".csv", ".tsv"}
_DIFF_EXTS = {".diff", ".patch"}


# ------------------------------------------------------------------------------------------------------- helpers


def _read(path: Path) -> str:
    try:
        if path.stat().st_size > MAX_FILE:
            return ""
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""


def _epoch(v: Any) -> float:
    if isinstance(v, (int, float)):
        return float(v)
    try:
        return datetime.fromisoformat(str(v)).timestamp()
    except ValueError:
        return 0.0


def _host_ok(header: str) -> bool:
    """A Host header, without its port, must be an IP literal, a loopback name, this computer's name or that name
    plus ".local". Anything else (a DNS name pointing here) is refused."""
    h = header.strip().lower()
    if h.startswith("["):
        h = h[1:].split("]", 1)[0]  # [::1] or [::1]:port
    elif h.count(":") == 1:
        h = h.split(":", 1)[0]  # name:port
    if not h:
        return False
    try:
        ipaddress.ip_address(h)
        return True
    except ValueError:
        pass
    me = socket.gethostname().lower()
    return h in (*_LOOPBACK, me, me + ".local")


def _role(v: Any) -> Role:
    """An old run's role; a role this code does not know is a worker."""
    try:
        return Role(str(v or "worker"))
    except ValueError:
        return Role.WORKER


def _is_secret_path(rel_parts: Sequence[str]) -> bool:
    for part in rel_parts:
        low = part.lower()
        if low in _BLOCKED_DIRS:
            return True
    if not rel_parts:
        return False
    name = rel_parts[-1].lower()
    if name in _SECRET_BASENAMES or name.startswith(".env."):
        return True
    if name.endswith(_SECRET_SUFFIXES):
        return True
    return False


def _is_inside(child: Path, parent: Path) -> bool:
    try:
        rel = child.relative_to(parent)
    except ValueError:
        return False
    return rel != Path(".") and ".." not in rel.parts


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


def _utf8_truncate_bytes(text: str, max_bytes: int) -> str:
    raw = text.encode("utf-8")
    if len(raw) <= max_bytes:
        return text
    return raw[:max_bytes].decode("utf-8", errors="ignore")


def _apply_viewport_limits(event: Dict[str, Any], *, mobile: bool = False) -> Dict[str, Any]:
    """Enforce 16 KiB desktop / 4 KiB mobile inline `output_head` truncation while preserving `blob_sha256`."""
    head = event.get("output_head")
    if not isinstance(head, str) or not head:
        return event
    limit = MOBILE_OUTPUT_HEAD_BYTES if mobile else DESKTOP_OUTPUT_HEAD_BYTES
    raw = head.encode("utf-8")
    if len(raw) <= limit:
        return event
    out = dict(event)
    out["output_head"] = raw[:limit].decode("utf-8", errors="ignore")
    # Preserve blob_sha256 untouched so "Show full output" can hydrate from /api/blob/<sha256>.
    return out


def _coalesce_text_events(events: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Merge adjacent `kind == 'text'` delta chunks from the same (agent, turn, block_id, epoch).

    `agy` streams ~24-char `text_delta` lines; without coalescing, `SNAPSHOT_MAX_ITEMS` cuts
    long replies mid-message by raw line count instead of by logical message count.
    Each merged event keeps the last chunk's cursor so incremental `batch` resume stays exact.
    """
    if len(events) < 2:
        return events
    merged: List[Dict[str, Any]] = []
    for ev in events:
        if (
            merged
            and ev.get("kind") == "text"
            and merged[-1].get("kind") == "text"
            and ev.get("agent") == merged[-1].get("agent")
            and ev.get("turn") == merged[-1].get("turn")
            and ev.get("block_id") == merged[-1].get("block_id")
            and ev.get("block_id")
            and (ev.get("cursor") or {}).get("epoch") == (merged[-1].get("cursor") or {}).get("epoch")
        ):
            prev = merged[-1]
            combined = dict(ev)
            combined["text"] = f"{prev.get('text') or ''}{ev.get('text') or ''}"
            merged[-1] = combined
        else:
            merged.append(ev)
    return merged


def _fit_json_budget(events: List[Dict[str, Any]], max_items: int, max_bytes: int) -> Tuple[List[Dict[str, Any]], bool]:
    """Take up to `max_items` newest events fitting within `max_bytes` of serialized JSON."""
    if not events:
        return [], False
    events = _coalesce_text_events(events)
    window = events[-max_items:] if len(events) > max_items else events
    kept_rev: List[Dict[str, Any]] = []
    used = 2  # []
    for ev in reversed(window):
        size = len(json.dumps(ev, ensure_ascii=False, separators=(",", ":")).encode("utf-8")) + (1 if kept_rev else 0)
        if kept_rev and used + size > max_bytes:
            break
        kept_rev.append(ev)
        used += size
    kept_rev.reverse()
    has_older = len(kept_rev) < len(events)
    return kept_rev, has_older


def _split_reminders(text: str) -> Tuple[str, List[str]]:
    """Decompose trailing `<system-reminder>` blocks from raw turn input text."""
    reminders: List[str] = []
    body = text or ""
    marker = "\n\n<system-reminder>\n"
    while marker in body and body.rstrip().endswith("</system-reminder>"):
        head, tail = body.rsplit(marker, 1)
        inner = tail.rstrip()
        if inner.endswith("</system-reminder>"):
            inner = inner[:-len("</system-reminder>")].strip("\n")
        if inner:
            reminders.insert(0, redact(inner))
        body = head
    return body, reminders


def _rubric_nodes_to_markdown(nodes: Dict[str, Any], previous_ids: Set[str]) -> str:
    """Serialize Rubrics.tsx's flat `nodes` map into nested Markdown preserving `<!-- id:<node_id> -->` markers
    for existing nodes so `boards.parse_rubric` retains stable IDs while assigning fresh IDs to new nodes."""
    if not isinstance(nodes, dict):
        raise ValueError("nodes must be an object mapping node_id to criterion")
    if not nodes:
        return ""
    norm: Dict[str, Dict[str, Any]] = {}
    for key, val in nodes.items():
        if not isinstance(val, dict):
            raise ValueError(f"Invalid rubric node {key!r}")
        nid = str(val.get("id") or key)
        if not nid:
            raise ValueError("Rubric node id must not be empty")
        text = " ".join(str(val.get("text") or "").splitlines()).strip()
        if not text:
            raise ValueError(f"Criterion {nid!r} text must not be empty")
        parent = str(val.get("parent") or "")
        try:
            order = int(val.get("order") or 0)
        except (TypeError, ValueError):
            order = 0
        norm[nid] = {"id": nid, "text": text, "parent": parent, "order": order}

    children: Dict[str, List[str]] = {}
    for nid, node in norm.items():
        parent = node["parent"]
        if parent not in norm or parent == nid:
            parent = ""
        children.setdefault(parent, []).append(nid)
    for sibs in children.values():
        sibs.sort(key=lambda k: (norm[k]["order"], k))

    lines: List[str] = []
    visited: Set[str] = set()
    # Iterative DFS to handle arbitrary depth without Python recursion limits.
    stack: List[Tuple[str, int]] = [(nid, 0) for nid in reversed(children.get("", []))]
    while stack:
        nid, depth = stack.pop()
        if nid in visited:
            continue
        visited.add(nid)
        node = norm[nid]
        marker = f" <!-- id:{nid} -->" if (nid in previous_ids and _NODE_ID_VALID.fullmatch(nid)) else ""
        lines.append(f"{'  ' * depth}- {node['text']}{marker}")
        for child_id in reversed(children.get(nid, [])):
            if child_id not in visited:
                stack.append((child_id, depth + 1))

    # Any nodes stuck in an accidental cycle are attached at root so nothing is silently lost.
    for nid in sorted(norm, key=lambda k: (norm[k]["order"], k)):
        if nid not in visited:
            node = norm[nid]
            marker = f" <!-- id:{nid} -->" if (nid in previous_ids and _NODE_ID_VALID.fullmatch(nid)) else ""
            lines.append(f"- {node['text']}{marker}")
            visited.add(nid)

    return "\n".join(lines)


def _live_lines(path: Path, start: int, default_agent: str = "") -> Tuple[List[Dict[str, Any]], int, bool]:
    """Items of the complete lines from index `start` on (at most LIVE_PAGE), the index after the last line read,
    and whether the file has fewer complete lines than `start`. Read line by line, so no size cap."""
    items: List[Dict[str, Any]] = []
    n, nxt = 0, start  # n: complete lines seen so far
    try:
        with path.open("rb") as fh:
            for raw in fh:
                if not raw.endswith(b"\n"):
                    break  # the line being written
                i, n = n, n + 1
                if i < start:
                    continue
                if len(items) >= LIVE_PAGE:
                    break
                nxt = i + 1
                decoded = raw.decode("utf-8", "replace")
                item = _live_item(decoded) or _v2_stream_item(decoded, default_agent=default_agent)
                if item:
                    items.append({"n": i, **item})
    except OSError:
        pass
    return items, nxt, n < start


def _count_lines(path: Path, end: int) -> int:
    """Newlines in the first `end` bytes of a file, counted in pieces (the text is not kept)."""
    n, left = 0, end
    with path.open("rb") as fh:
        while left > 0:
            piece = fh.read(min(left, 1 << 20))
            if not piece:
                break
            n += piece.count(b"\n")
            left -= len(piece)
    return n


def _chat_rows(rd: Path) -> List[Dict[str, Any]]:
    """chat.jsonl of an old run, the lines of each conversation merged by id. Read only: no lease, no recovery."""
    rows: Dict[str, Dict[str, Any]] = {}
    for ln in _read(rd / "chat.jsonl").splitlines():
        try:
            c = json.loads(ln)
        except ValueError:
            continue
        if isinstance(c, dict):
            rows.setdefault(str(c.get("id") or ""), {}).update(c)
    return list(rows.values())


def _message_level(m: Message, roles: Dict[str, str]) -> str:
    parties = (roles.get(m.sender, m.sender), roles.get(m.recipient, m.recipient))
    if "monitor" in parties:
        return "monitor"
    if "user" in parties or ("orch" in parties and "manager" in parties):
        return "you"
    if "worker" in parties:
        return "workers"
    return "critic" if "critic" in parties else "you"


_STARTED_COMMIT: Optional[str] = None


def _update_info(run_dir: Path) -> Dict[str, Any]:
    global _STARTED_COMMIT
    from .. import __version__, update
    if _STARTED_COMMIT is None:
        _STARTED_COMMIT = (update.head() or "")[:7]
    info: Dict[str, Any] = {"version": __version__, "commit": _STARTED_COMMIT}
    status = update.read_status(run_dir)
    if status:
        info["status"] = status
    return info


def _owner(m: Message) -> str:
    """Whose line a message is on the page: its writer; Orch's messages count toward the one they went to."""
    return m.recipient if m.sender == "orch" else m.sender


def _orch_note(m: Message) -> bool:
    key = str(m.text.key) if m.text else ""
    return m.sender == "orch" and (key.startswith(("note_", "rem_")) or key in {
        "silence_check", "gate_answers", "direct_message_notice", "checklist_unreadable",
        "job_wakeup", "job_lost", "job_no_progress", "monitor_check", "monitor_report", "fixer_check",
        "assignment_summary", "nobody_watches", "review_rubric_missing",
    })


def _live_item(line: str) -> Optional[Dict[str, Any]]:
    try:
        d = json.loads(line)
    except ValueError:
        return None
    if not isinstance(d, dict) or d.get("k") not in ("text", "tool"):
        return None
    item = {"at": d.get("at", 0), "k": d["k"], "s": str(d.get("s", ""))}
    for key in ("turn", "tool_id", "call", "block_id"):
        if isinstance(d.get(key), str):
            item[key] = d[key]
    return item


def _v2_stream_item(line: str, default_agent: str = "") -> Optional[Dict[str, Any]]:
    try:
        d = json.loads(line)
    except ValueError:
        return None
    if not isinstance(d, dict):
        return None
    kind = d.get("kind")
    cursor = d.get("cursor")
    if kind not in _STREAM_KINDS or not isinstance(cursor, dict):
        return None
    try:
        epoch = int(cursor.get("epoch", 0))
        seq = int(cursor.get("seq", 0))
    except (TypeError, ValueError):
        return None
    if seq <= 0:
        return None
    d["cursor"] = {"epoch": epoch, "seq": seq}
    if not d.get("agent") and default_agent:
        d["agent"] = default_agent
    return d


def _old_snapshot(rd: Path, st: Dict[str, Any]) -> Snapshot:
    """An old run (rounds/r*/t*.json) as a snapshot: its agents closed, one message per turn output (UI-6)."""
    agents: Dict[str, Agent] = {}
    messages: Dict[str, Message] = {}
    turns = [t for t in (read_json(p) for p in sorted(rd.glob("rounds/r*/t*.json"))) if isinstance(t, dict)]
    turns = sorted((t for t in turns if t.get("agent") and t.get("turn_id")),
                   key=lambda t: _epoch(t.get("started_at")))  # by time, not by file name
    for t in turns:
        aid, role = str(t["agent"]), _role(t.get("role"))
        a = agents.setdefault(aid, Agent(aid, role=role, display=aid, lifecycle=Lifecycle.CLOSED,
                                         status=AgentStatus.CLOSED))
        a.actual_model = str((t.get("meta") or {}).get("model") or a.actual_model)
        src, dst = _FLOW.get(str(t.get("purpose")), (role.value, "user"))
        messages[t["turn_id"]] = Message(
            t["turn_id"], sender=aid, recipient=dst if src == role.value else src, body=str(t.get("output") or ""),
            needs_answer=False, turn=t["turn_id"], created=_epoch(t.get("ended_at")) or _epoch(t.get("started_at")),
            seq=0, status=MessageStatus.ANSWERED)
    for c in _chat_rows(rd):  # the board chat, merged in by id
        cid, peer = str(c.get("id") or ""), str(c.get("who") or c.get("with") or "")
        if not cid or c.get("status") == "running" or c.get("role") not in ("human", "agent", "manager"):
            continue
        sender, recipient = ("user", peer) if c.get("role") == "human" else (peer, "user")
        messages[cid] = Message(cid, sender=sender, recipient=recipient, body=str(c.get("text") or ""),
                                needs_answer=False, turn="", created=_epoch(c.get("ts")), seq=0,
                                status=MessageStatus.ANSWERED)
    ordered = sorted(messages.values(), key=lambda m: m.created)  # the sort is stable: ties keep their order
    messages = {m.id: replace(m, seq=i) for i, m in enumerate(ordered, 1)}
    run = RunInfo(id=str(st.get("run_id") or rd.name), project=str(st.get("monitor") or ""),
                  goal=str(st.get("goal") or ""), started=_epoch(st.get("started_at")))
    return Snapshot(now=_epoch(st.get("updated_at")), run=run, agents=agents, messages=messages, finished=True)


# ------------------------------------------------------------------------------------------------------- Board


class Board:
    """What the server shows. `runtime`: the engine (state, submit; optionally message(id) for one full message).
    `words`: renders a TextRef. `runs_root`: folder of <project>/<run>/ folders (old runs, UI-6)."""

    def __init__(
        self,
        runtime: Any,
        run_dir: Path,
        words: Optional[Callable[[TextRef], str]] = None,
        runs_root: Optional[Path] = None,
        *,
        home_dir: Optional[Path] = None,
    ):
        self.runtime = runtime
        self.run_dir = Path(run_dir)
        self.words = words
        self.runs_root = runs_root
        self.home_dir = Path(home_dir).expanduser().resolve() if home_dir else Path.home().resolve()
        self._lock = threading.Lock()
        self._file_lock = threading.Lock()
        self._at, self._state, self._hash, self.rev = -1e9, None, "", 0
        self._compact_cache: Dict[str, Any] = {}
        self._stream_cache: Dict[str, Dict[str, Any]] = {}
        self._side_views: Dict[str, Any] = {}
        self._finished_turns: Dict[str, Dict[str, Any]] = {}
        self.streams = threading.BoundedSemaphore(MAX_SSE)
        self._pty_host: Optional[PtyHost] = None
        self._wake_callbacks: List[Callable[[], None]] = []
        self._fs_changes: deque[Tuple[int, str, float]] = deque(maxlen=256)
        self._fs_seq: int = 0

    def record_fs_change(self, paths: Sequence[str]) -> None:
        cleaned = [str(p).strip().lstrip("/") for p in paths if str(p).strip()]
        if not cleaned:
            return
        now = time.time()
        with self._lock:
            for p in cleaned:
                self._fs_seq += 1
                self._fs_changes.append((self._fs_seq, p, now))
        self.invalidate_state()

    def fs_change_seq(self) -> int:
        with self._lock:
            return self._fs_seq

    def fs_changes_since(self, since_seq: int) -> Tuple[int, List[str]]:
        with self._lock:
            cur = self._fs_seq
            if cur <= since_seq:
                return cur, []
            paths: List[str] = []
            seen: Set[str] = set()
            for seq, p, _at in self._fs_changes:
                if seq > since_seq and p not in seen:
                    seen.add(p)
                    paths.append(p)
            return cur, paths

    def close(self) -> None:
        """Close any workspace PTY sessions owned by this Board."""
        with self._lock:
            host = self._pty_host
            self._pty_host = None
        if host is not None:
            host.close_all()

    def register_wake(self, fn: Callable[[], None]) -> None:
        with self._lock:
            self._wake_callbacks.append(fn)

    def unregister_wake(self, fn: Callable[[], None]) -> None:
        with self._lock:
            self._wake_callbacks = [cb for cb in self._wake_callbacks if cb is not fn]

    def invalidate_state(self) -> None:
        with self._lock:
            self._at = -1e9
            if self._compact_cache:
                self._compact_cache["until"] = -1e9
            callbacks = list(self._wake_callbacks)
        for cb in callbacks:
            try:
                cb()
            except Exception:
                pass

    def _runtime_lock(self):
        return getattr(self.runtime, "_lock", None) or nullcontext()

    def _store(self) -> Any:
        st = getattr(self.runtime, "store", None)
        if st is not None:
            return st
        return getattr(self.runtime, "_store", None)

    def _workspace_dir(self) -> Optional[Path]:
        st = self.dashboard_state()
        ws = str((st.get("run") or {}).get("workspace") or "").strip()
        return Path(ws).expanduser().resolve() if ws else None

    def _peek_workspace_dir(self) -> Optional[Path]:
        """Resolve workspace path without populating or mutating `dashboard_state()` cache."""
        ws = ""
        store = self._store()
        if store is not None and hasattr(store, "snapshot"):
            try:
                ws = str(getattr(getattr(store.snapshot(), "run", None), "workspace", "") or "").strip()
            except Exception:
                ws = ""
        if not ws:
            snap = getattr(self.runtime, "snap", None)
            ws = str(getattr(getattr(snap, "run", None), "workspace", "") or "").strip()
        if not ws and self.run_dir is not None:
            parts = self.run_dir.parts
            if ".orch" in parts:
                idx = parts.index(".orch")
                if idx > 0:
                    ws = str(Path(*parts[:idx]))
        return Path(ws).expanduser().resolve() if ws else None

    def translate_status(self) -> Dict[str, Any]:
        """The local translator model's state and the project's auto-translate switch."""
        ws = self._workspace_dir()
        out = translate.model_status()
        out["auto_translate"] = translate.read_auto_translate(ws) if ws else True
        return out

    def translate(self, body: Dict[str, Any]) -> Dict[str, Any]:
        if not isinstance(body, dict) or not isinstance(body.get("text"), str):
            return {"ok": False, "code": "invalid", "detail": "text required"}
        target = body.get("target", "zh")
        if target == "en":
            return translate.translate_draft(body["text"])
        if target != "zh":
            return {"ok": False, "code": "invalid", "detail": "unsupported target"}
        return translate.translate_text(body["text"])

    def translate_pref(self, body: Dict[str, Any]) -> Dict[str, Any]:
        ws = self._workspace_dir()
        if not ws:
            return {"ok": False, "error": "no workspace"}
        if not isinstance(body, dict) or not isinstance(body.get("on"), bool):
            return {"ok": False, "error": "boolean on required"}
        on = body["on"]
        translate.write_auto_translate(ws, on)
        return {"ok": True, "auto_translate": on}

    def _settings_dict(self) -> Dict[str, Any]:
        s = getattr(self.runtime, "settings", None)
        base: Dict[str, Any] = dict(s) if isinstance(s, dict) else {}
        ws = self._workspace_dir()
        if ws is not None:
            cfg = ws / ".orch" / "settings.yaml"
            if cfg.is_file():
                try:
                    import yaml
                    loaded = yaml.safe_load(cfg.read_text(encoding="utf-8"))
                    if isinstance(loaded, dict):
                        if not base:
                            return loaded
                        merged = dict(base)
                        if isinstance(loaded.get("models"), dict):
                            merged["models"] = {**(base.get("models") or {}), **loaded["models"]}
                        return merged
                except Exception:
                    pass
        return base

    def get_pty_host(self) -> PtyHost:
        with self._lock:
            if self._pty_host is not None:
                return self._pty_host
        ws: Optional[Path] = None
        try:
            ws = self._workspace_dir()
        except Exception:
            ws = None
        default_cwd = ws if (ws and ws.is_dir()) else self.run_dir
        with self._lock:
            if self._pty_host is None:
                self._pty_host = PtyHost(default_cwd=default_cwd)
            return self._pty_host

    # -- state
    def state(self) -> Dict[str, Any]:
        """The latest public state with `rev`, and `shown` next to every TextRef. Reused for STATE_TTL seconds."""
        with self._lock:
            if self._state is None or time.monotonic() - self._at >= STATE_TTL:
                try:
                    st = self.shown(self.runtime.state())
                    st["update"] = _update_info(self.run_dir)
                except Exception:  # the engine is busy or stopping: show the last state
                    if self._state is None:
                        raise
                else:
                    body = {k: v for k, v in st.items() if k != "now"}  # rev counts content changes only
                    h = hashlib.sha1(json.dumps(body, sort_keys=True, default=str).encode()).hexdigest()
                    if h != self._hash:
                        self._hash, self.rev = h, self.rev + 1
                    self._state = st
                self._at = time.monotonic()
            return {**self._state, "rev": self.rev}

    def dashboard_state(self) -> Dict[str, Any]:
        read = getattr(self.runtime, "dashboard_state", None)
        if read is None:
            return self.state()
        with self._lock:
            cache = self._compact_cache
            if cache and time.monotonic() < cache["until"]:
                return cache["state"]
            try:
                st = self.shown(read())
                st["update"] = _update_info(self.run_dir)
            except Exception:
                if not cache:
                    raise
                cache["until"] = time.monotonic() + STATE_TTL
                return cache["state"]
            digest = hashlib.sha1(json.dumps({k: v for k, v in st.items() if k != "now"},
                                             sort_keys=True, default=str).encode()).digest()
            st["rev"] = (cache["state"]["rev"] if cache else 0) + (cache.get("digest") != digest)
            cache.update(state=st, digest=digest, until=time.monotonic() + STATE_TTL)
            return st

    def shown(self, obj: Any) -> Any:
        """Adds `shown` (the rendered words) to every TextRef in obj, in place."""
        if isinstance(obj, dict):
            if set(obj) == {"key", "values"}:
                obj["shown"] = self._say(obj)
            else:
                for v in obj.values():
                    self.shown(v)
        elif isinstance(obj, list):
            for v in obj:
                self.shown(v)
        return obj

    def _say(self, ref: Dict[str, Any]) -> str:
        try:
            return str(self.words(from_dict(TextRef, ref))) if self.words else ""
        except Exception:
            return ""

    # -- commands
    def command(self, body: Any) -> Tuple[int, Dict[str, Any]]:
        try:
            cmd = from_dict(UserCommand, body)
            if isinstance(cmd, CriticTell):
                return 400, {"ok": False, "error": "Use orch tell for critic dispatch."}
        except (ValueError, TypeError, KeyError, AttributeError) as e:
            return 400, {"ok": False, "error": str(e)[:200] or "bad command"}
        try:
            reply = getattr(self.runtime, "submit_dashboard", self.runtime.submit)(cmd)
        except Exception:
            return 500, {"ok": False, "error": "the command failed"}
        if reply.get("text") and not reply.get("shown"):
            reply["shown"] = self._say(reply["text"])
        if reply.get("ok") is False and not reply.get("error"):
            err_data = reply.get("data") if isinstance(reply.get("data"), dict) else {}
            reply["error"] = str(err_data.get("why") or reply.get("shown") or reply.get("text") or "command failed").strip()
        if isinstance(cmd, Chat) and reply.get("ok"):
            data = dict(reply.get("data") or {})
            mid = data.get("message_id")
            if mid and ("delivery_target" not in data or "receipt" not in data):
                try:
                    msg = self.runtime.message(mid)
                except Exception:
                    msg = None
                if msg is not None:
                    dt = getattr(msg, "delivery_target", "")
                    rc = getattr(msg, "receipt", "")
                    if dt:
                        data.setdefault("delivery_target", dt)
                    if rc:
                        data.setdefault("receipt", rc)
            if cmd.delivery and "delivery_target" not in data:
                data["delivery_target"] = cmd.delivery
            reply["data"] = data
        self.invalidate_state()
        return 200, reply

    # -- v2 blobs
    def blob(self, sha256: str) -> Optional[bytes]:
        if not _SHA256_RE.fullmatch(sha256 or ""):
            return None
        digest = sha256.lower()
        root = self.run_dir.resolve()
        candidates = (
            self.run_dir / "blobs" / digest,
            self.run_dir / "rounds" / "blobs" / f"{digest}.txt",
            self.run_dir / "rounds" / "blobs" / digest,
        )
        for cand in candidates:
            if not cand.exists() or cand.is_symlink():
                continue
            resolved = cand.resolve()
            if not _is_inside(resolved, root) or not resolved.is_file():
                continue
            try:
                if resolved.stat().st_size > MAX_RAW_FILE:
                    return None
                return resolved.read_bytes()
            except OSError:
                return None
        return None

    # -- v2 models
    def models_catalog(
        self,
        agent_id: str = "",
        *,
        include_discovered: bool = True,
        include_internal: bool = False,
    ) -> Dict[str, Any]:
        st = self.dashboard_state()
        settings = self._settings_dict()
        listed: Dict[str, List[ModelInfo]] = {}
        raw_catalog = st.get("catalog") or []
        for entry in raw_catalog:
            if not isinstance(entry, dict):
                continue
            try:
                info = from_dict(ModelInfo, entry)
            except Exception:
                continue
            if not info.provider:
                inferred = (
                    model_picker.infer_provider_from_label(info.label)
                    or model_picker.infer_provider_from_model_id(info.backend, info.model)
                )
                if inferred:
                    info = replace(info, provider=inferred)
            if info.backend:
                listed.setdefault(info.backend, []).append(info)

        agents_map = st.get("agents") or {}
        target_agent = agents_map.get(agent_id) if agent_id else None
        active_ids: Set[str] = set()
        if isinstance(target_agent, dict):
            ch = target_agent.get("choice") or {}
            for key in ("model_id", "model"):
                v = str(ch.get(key) or "").strip()
                if v:
                    active_ids.add(v)

        if include_discovered:
            picker_models = model_picker.build_unified_picker_catalog(
                settings,
                listed,
                home_dir=self.home_dir,
                include_internal=include_internal,
                active_ids=active_ids,
            )
        else:
            picker_models = model_picker.build_picker_catalog(
                settings,
                listed,
                include_discovered=False,
                include_internal=include_internal,
                active_ids=active_ids,
            )
        known_ids = {m.id for m in picker_models}
        fallback_keys: Set[Tuple[str, str, str]] = set()
        # Fallback for runtimes/tests that populate snap.catalog without settings.yaml.
        for entry in raw_catalog:
            if not isinstance(entry, dict):
                continue
            mid = str(entry.get("id") or "").strip()
            if not mid or mid in known_ids:
                continue
            backend = str(entry.get("backend") or "claude").strip().lower()
            if backend in model_picker.INTERNAL_BACKENDS and not include_internal and mid not in active_ids:
                continue
            known_ids.add(mid)
            h_meta = model_picker.HARNESS_METADATA.get(backend, {"label": backend.title(), "aliases": ()})
            m_name = str(entry.get("model") or mid)
            m_label = str(entry.get("label") or m_name)
            m_provider = (
                str(entry.get("provider") or "").strip()
                or model_picker.infer_provider_from_label(m_label)
                or model_picker.infer_provider_from_model_id(backend, m_name)
            )
            effs = tuple(entry.get("efforts") or ())
            def_eff = str(entry.get("default_effort") or "")
            if not effs and backend in model_picker._CLI_DEFAULT_EFFORT_BACKENDS:
                effs = model_picker._CLI_DEFAULT_EFFORTS
                if not def_eff:
                    def_eff = "high"
            fallback_keys.add((backend, m_provider.lower(), m_name.lower()))
            picker_models.append(
                model_picker.PickerModel(
                    id=mid,
                    backend=backend,
                    harness_label=str(h_meta.get("label") or backend),
                    provider=m_provider,
                    model=m_name,
                    label=m_label,
                    aliases=tuple(h_meta.get("aliases", ())),
                    efforts=effs,
                    default_effort=def_eff,
                    tier=model_picker.infer_model_tier(mid, m_name),
                    available=True,
                )
            )
        if fallback_keys:
            picker_models = [
                m for m in picker_models
                if not (
                    m.source == "discovered"
                    and (m.backend, m.provider.lower(), m.model.lower()) in fallback_keys
                )
            ]

        out_models: List[Dict[str, Any]] = []
        for m in picker_models:
            out_models.append({
                "id": m.id,
                "backend": m.backend,
                "harness_label": m.harness_label,
                "provider": m.provider,
                "model": m.model,
                "effort": m.default_effort,
                "default_effort": m.default_effort,
                "efforts": list(m.efforts),
                "label": m.label,
                "aliases": list(m.aliases),
                "tier": m.tier,
                "legacy": m.legacy,
                "available": m.available,
                "unavailable_reason": m.unavailable_reason,
                "default_backup": list(m.default_backup),
                "source": m.source,
            })

        # Compute OQ-6 backup_preview:
        # - If ?agent=<id> is provided, compute the full coupled backup order for every candidate model for that agent.
        # - Otherwise, populate agent-independent `default_backup` previews so Models.tsx's per-agent rotation
        #   is preserved while configured default_backup overrides are still previewed directly from the backend.
        backup_preview: Dict[str, List[str]] = {}
        agents_map = st.get("agents") or {}
        target_agent = agents_map.get(agent_id) if agent_id else None
        unhealthy = {m.id for m in picker_models if not m.available}
        if target_agent:
            choice = target_agent.get("choice") or {}
            old_primary = str(choice.get("model_id") or choice.get("model") or "")
            raw_choices = target_agent.get("choices") or []
            current_backups = [
                str(c.get("model_id") or c.get("model") or "")
                for c in raw_choices[1:]
                if isinstance(c, dict)
            ]
            old_healthy = not bool(target_agent.get("failed_why")) and (old_primary not in unhealthy)
            for m in picker_models:
                plan = model_picker.compute_coupled_backups(
                    m.id,
                    old_primary=old_primary,
                    current_backups=current_backups,
                    default_backups=m.default_backup or None,
                    settings=settings,
                    old_primary_healthy=old_healthy,
                    unhealthy_models=unhealthy,
                )
                backup_preview[m.id] = list(plan.backups)
        else:
            for m in picker_models:
                if m.default_backup:
                    plan = model_picker.compute_coupled_backups(
                        m.id,
                        default_backups=m.default_backup,
                        settings=settings,
                        unhealthy_models=unhealthy,
                    )
                    backup_preview[m.id] = list(plan.backups)

        return {"models": out_models, "backup_preview": backup_preview}

    # -- v2 skills
    def _format_skill(self, entry: rt_skills.SkillEntry) -> Dict[str, Any]:
        if entry.source_tag == rt_skills.SOURCE_ORCH_PROJECT:
            scope = "project"
        elif entry.source_tag == rt_skills.SOURCE_ORCH_GLOBAL:
            scope = "global"
        elif entry.source_tag == rt_skills.SOURCE_ORCH_BUILTIN:
            scope = "orch_builtin"
        else:
            scope = "native"
        source_category = rt_skills.classify_skill_source(entry)
        item: Dict[str, Any] = {
            "id": entry.id,
            "name": entry.name,
            "slug": entry.slug,
            "scope": scope,
            "source": entry.source_label,
            "source_tag": source_category,
            "raw_source_tag": entry.source_tag,
            "description": entry.description,
            "path": entry.skill_file,
            "editable": bool(entry.editable),
            "shadowed": bool(entry.shadowed),
        }
        if entry.editable:
            try:
                item["content"] = Path(entry.skill_file).read_text(encoding="utf-8", errors="replace")
            except OSError:
                item["content"] = ""
        return item

    def list_skills(self, *, include_harness_builtin: bool = True) -> Dict[str, Any]:
        ws = self._workspace_dir()
        entries = rt_skills.discover_skills(workspace=ws, home_dir=self.home_dir, refresh=True)
        items = [self._format_skill(e) for e in entries]
        if not include_harness_builtin:
            items = [item for item in items if item.get("source_tag") != rt_skills.SOURCE_CATEGORY_HARNESS_BUILTIN]
        return {"skills": items}

    def update_check(self) -> Dict[str, Any]:
        """Check origin/main update availability for Orch safely using `orch.update.check`."""
        from .. import __version__, update as orch_update

        run_status = ""
        auto_update = False
        try:
            dash = self.dashboard_state()
            run_info = dash.get("run") if isinstance(dash, dict) else None
            if isinstance(run_info, dict):
                run_status = str(run_info.get("status") or ("paused" if run_info.get("paused") else ""))
            st_settings = dash.get("settings") if isinstance(dash, dict) else None
            if isinstance(st_settings, dict):
                auto_update = bool(st_settings.get("auto_update", False))
        except Exception:
            run_status = ""
        result = dict(orch_update.check(run_status))
        result.setdefault("version", __version__)
        result["auto_update"] = auto_update
        status_info = orch_update.read_status(self.run_dir)
        if status_info:
            result["status"] = status_info
        return result

    def update_check_post(self, body: Any) -> Tuple[int, Dict[str, Any]]:
        """Handle `POST /api/update-check`: `set_auto_update` or `pull_and_restart`."""
        from .. import update as orch_update

        if not isinstance(body, dict):
            return 400, {"ok": False, "error": "Invalid update-check request"}
        action = str(body.get("action") or "").strip().lower()
        if action == "set_auto_update":
            enabled = bool(body.get("enabled"))
            cmd_payload = {
                "type": "ConfigureRun",
                "agent": "",
                "id": f"upd-{int(time.time() * 1000)}",
                "at": time.time(),
                "auto_update": enabled,
            }
            status, reply = self.command(cmd_payload)
            if status != 200 or (isinstance(reply, dict) and reply.get("ok") is False):
                return status, reply if isinstance(reply, dict) else {"ok": False, "error": "Failed to update auto_update"}
            self.invalidate_state()
            payload = self.update_check()
            payload["auto_update"] = enabled
            return 200, payload
        if action == "pull_and_restart":
            try:
                orch_update.request(self.run_dir)
            except OSError as exc:
                return 500, {"ok": False, "error": f"Could not write update request: {exc}"}
            try:
                self.command({"type": "UpdateOrch", "agent": "", "id": f"upd-{int(time.time() * 1000)}", "at": time.time()})
            except Exception:
                pass
            payload = self.update_check()
            payload["requested"] = True
            return 200, payload
        return 400, {"ok": False, "error": f"Unknown update-check action: {action!r}"}

    def _live_snapshot(self) -> Optional[Snapshot]:
        """Return the freshest runtime Snapshot across in-process Engine (`runtime.store`) and RunView (`runtime`)."""
        for candidate in (
            getattr(self.runtime, "store", None),
            self.runtime,
            getattr(self, "view", None),
        ):
            snap_fn = getattr(candidate, "snapshot", None)
            if callable(snap_fn):
                try:
                    snap = snap_fn()
                except Exception:
                    continue
                if snap is not None:
                    return snap
        return None

    def agent_terminal(self, agent_id: str) -> Tuple[int, Dict[str, Any]]:
        """Build a safe interactive CLI attach/resume command for `GET /api/agent-terminal?agent=<id>`."""
        aid = (agent_id or "").strip()
        if not aid or not _NAME.fullmatch(aid):
            return 400, {"ok": False, "error": "Invalid agent id"}

        dash = self.dashboard_state()
        agents_map = dash.get("agents") if isinstance(dash, dict) else {}
        a_dict = agents_map.get(aid) if isinstance(agents_map, dict) else None

        snap = self._live_snapshot()
        a_obj = snap.agents.get(aid) if (snap is not None and isinstance(snap.agents, Mapping)) else None

        if a_dict is None and a_obj is None:
            return 404, {"ok": False, "error": f"Unknown agent: {aid}"}

        ws = self._workspace_dir()
        cwd_str = ""
        display = aid
        backend = ""
        provider = ""
        model = ""
        effort = ""
        options: Dict[str, Any] = {}
        sid = ""

        if a_obj is not None:
            raw_disp = str((a_dict or {}).get("display") or a_obj.display or aid).strip()
            display = raw_disp
            cwd_str = str(a_obj.cwd or "")
            ch = a_obj.choice
            backend = str(getattr(ch, "backend", "") or "").strip().lower()
            provider = str(getattr(ch, "provider", "") or "").strip()
            model = str(getattr(ch, "model", "") or "").strip()
            effort = str(getattr(ch, "effort", "") or "").strip()
            options = dict(getattr(ch, "options", None) or {})
            if a_obj.session and a_obj.session.session_id:
                sid = str(a_obj.session.session_id).strip()
        elif isinstance(a_dict, dict):
            display = str(a_dict.get("display") or aid).strip()
            cwd_str = str(a_dict.get("cwd") or "")
            ch_d = a_dict.get("choice") if isinstance(a_dict.get("choice"), dict) else {}
            backend = str(ch_d.get("backend") or "").strip().lower()
            provider = str(ch_d.get("provider") or "").strip()
            model = str(ch_d.get("model") or "").strip()
            effort = str(ch_d.get("effort") or "").strip()
            sess_d = a_dict.get("session") if isinstance(a_dict.get("session"), dict) else {}
            sid = str(sess_d.get("session_id") or "").strip()
            if not sid and isinstance(a_dict.get("sessions"), dict):
                skey = str(a_dict.get("session_key") or "")
                sref = a_dict["sessions"].get(skey)
                if isinstance(sref, dict):
                    sid = str(sref.get("session_id") or "").strip()

        display = re.sub(r"(?i)^the\s+", "", display or aid).strip() or aid
        if display.lower() in {"manager", "advisor", "monitor", "fixer", "auditor"}:
            display = display.capitalize()

        if not cwd_str:
            cwd_str = str(ws) if ws is not None else str(self.run_dir)
        if not backend:
            backend = "claude"

        parts: List[str] = []
        if backend == "claude":
            parts = ["claude"]
            if sid:
                parts += ["--resume", sid]
            elif model:
                parts += ["--model", model]
        elif backend == "codex":
            parts = ["codex"]
            if sid:
                parts += ["resume", sid]
            elif model:
                parts += ["-m", model]
        elif backend == "agy":
            parts = ["agy"]
            if sid:
                parts += ["--conversation", sid]
            resolved_model = model
            eff_low = effort.lower()
            agy_efforts = ("low", "medium", "high", "xhigh", "max")
            if resolved_model:
                base, _, suffix = resolved_model.rpartition("-")
                if suffix.lower() in agy_efforts:
                    if eff_low in agy_efforts:
                        resolved_model = f"{base}-{eff_low}"
                    parts += ["--model", resolved_model]
                else:
                    parts += ["--model", resolved_model]
                    if eff_low in agy_efforts:
                        parts += ["--effort", eff_low]
        elif backend == "qwen":
            parts = ["qwen"]
            if sid:
                parts += ["--resume", sid]
            if model:
                parts += ["--model", model]
            auth_type = str(options.get("auth_type") or "").strip()
            if not auth_type:
                mid = str(getattr(a_obj.choice, "model_id", "") if a_obj is not None else "")
                raw_models = (self._settings_dict() or {}).get("models")
                if isinstance(raw_models, Mapping) and mid in raw_models and isinstance(raw_models[mid], Mapping):
                    bopts = raw_models[mid].get("backend_options")
                    if isinstance(bopts, Mapping):
                        auth_type = str(bopts.get("auth_type") or "").strip()
            if not auth_type and model:
                routes = rt_accounts.discover_qwen_provider_routes(home_dir=self.home_dir)
                for hint in routes.values():
                    if hint.get("model") == model and (not provider or hint.get("provider", "").lower() == provider.lower()):
                        auth_type = str(hint.get("auth_type") or "").strip()
                        break
            if auth_type:
                parts += ["--auth-type", auth_type]
        elif backend == "opencode":
            parts = ["opencode"]
            if sid:
                parts += ["-s", sid]
            elif model:
                full_m = f"{provider}/{model}" if (provider and "/" not in model) else model
                parts += ["-m", full_m]
        elif backend == "qoder":
            parts = ["qodercli"]
            if sid:
                parts += ["--resume", sid]
            if model:
                parts += ["--model", model]
        else:
            parts = [backend]
            if sid:
                parts += ["--resume", sid]

        cmd_str = " ".join(shlex.quote(p) for p in parts)
        return 200, {
            "ok": True,
            "agent": aid,
            "display": display,
            "backend": backend,
            "cwd": cwd_str,
            "session_id": sid,
            "has_session": bool(sid),
            "command": cmd_str,
        }

    def save_skill(self, body: Any) -> Tuple[int, Dict[str, Any]]:
        if not isinstance(body, dict):
            return 400, {"ok": False, "error": "Invalid skill payload"}
        ws = self._workspace_dir()
        action = str(body.get("action") or "").strip().lower()
        source_path = body.get("source_path")
        if source_path is not None and not isinstance(source_path, str):
            return 400, {"ok": False, "error": "Skill source_path must be text"}

        if action == "preview_path":
            if not isinstance(source_path, str) or not source_path.strip():
                return 400, {"ok": False, "error": "source_path is required"}
            try:
                raw_preview = rt_skills.read_markdown_skill_source(
                    source_path,
                    workspace=ws,
                    home_dir=self.home_dir,
                )
            except rt_skills.SkillPermissionError as exc:
                return 403, {"ok": False, "error": str(exc)}
            except rt_skills.SkillValidationError as exc:
                return 400, {"ok": False, "error": str(exc)}
            except rt_skills.SkillNotFoundError as exc:
                return 404, {"ok": False, "error": str(exc)}
            preview = {
                "name": raw_preview["name"],
                "description": raw_preview["description"],
                "content": raw_preview["content"],
                "resolved_path": raw_preview["resolved_path"],
            }
            return 200, {"ok": True, "preview": preview}

        if action == "preview_zip":
            zip_b64 = body.get("zip_base64")
            filename = str(body.get("filename") or "").strip()
            if not isinstance(zip_b64, str) or not zip_b64.strip():
                return 400, {"ok": False, "error": "zip_base64 is required"}
            try:
                zip_bytes = base64.b64decode(zip_b64, validate=True)
            except Exception:
                return 400, {"ok": False, "error": "Invalid base64 zip payload"}
            try:
                preview = rt_skills.preview_zip_skill_source(zip_bytes, filename=filename)
            except rt_skills.SkillValidationError as exc:
                return 400, {"ok": False, "error": str(exc)}
            return 200, {"ok": True, "preview": preview}

        if action == "import_zip" or body.get("zip_base64") is not None:
            zip_b64 = body.get("zip_base64")
            filename = str(body.get("filename") or "").strip()
            if not isinstance(zip_b64, str) or not zip_b64.strip():
                return 400, {"ok": False, "error": "zip_base64 is required"}
            try:
                zip_bytes = base64.b64decode(zip_b64, validate=True)
            except Exception:
                return 400, {"ok": False, "error": "Invalid base64 zip payload"}
            scope = str(body.get("scope") or "").strip()
            name = str(body.get("name") or "").strip()
            description = str(body.get("description") or "")
            content = body.get("content")
            overwrite = body.get("overwrite", True)
            if content is not None and not isinstance(content, str):
                return 400, {"ok": False, "error": "Skill content must be text"}
            try:
                entry = rt_skills.save_managed_skill_from_zip(
                    zip_bytes,
                    scope=scope,
                    name=name,
                    description=description,
                    content=content,
                    filename=filename,
                    overwrite=bool(overwrite),
                    workspace=ws,
                    home_dir=self.home_dir,
                )
            except rt_skills.SkillPermissionError as exc:
                return 403, {"ok": False, "error": str(exc)}
            except rt_skills.SkillConflictError as exc:
                return 409, {"ok": False, "error": str(exc)}
            except rt_skills.SkillValidationError as exc:
                return 400, {"ok": False, "error": str(exc)}
            except rt_skills.SkillNotFoundError as exc:
                return 404, {"ok": False, "error": str(exc)}
            self.invalidate_state()
            return 200, {"ok": True, "skill": self._format_skill(entry)}

        scope = str(body.get("scope") or "").strip()
        name = str(body.get("name") or "").strip()
        description = str(body.get("description") or "")
        content = body.get("content")
        text_body = body.get("body")
        overwrite = body.get("overwrite", True)
        if content is not None and not isinstance(content, str):
            return 400, {"ok": False, "error": "Skill content must be text"}
        if text_body is not None and not isinstance(text_body, str):
            return 400, {"ok": False, "error": "Skill body must be text"}
        try:
            entry = rt_skills.save_managed_skill(
                scope=scope,
                name=name,
                description=description,
                content=content,
                body=text_body,
                source_path=source_path,
                overwrite=bool(overwrite),
                workspace=ws,
                home_dir=self.home_dir,
            )
        except rt_skills.SkillPermissionError as exc:
            return 403, {"ok": False, "error": str(exc)}
        except rt_skills.SkillConflictError as exc:
            return 409, {"ok": False, "error": str(exc)}
        except rt_skills.SkillValidationError as exc:
            return 400, {"ok": False, "error": str(exc)}
        except rt_skills.SkillNotFoundError as exc:
            return 404, {"ok": False, "error": str(exc)}
        self.invalidate_state()
        return 200, {"ok": True, "skill": self._format_skill(entry)}

    def delete_skill(self, scope: str, name: str) -> Tuple[int, Dict[str, Any]]:
        ws = self._workspace_dir()
        try:
            result = rt_skills.delete_skill(
                name,
                scope=scope or None,
                workspace=ws,
                home_dir=self.home_dir,
            )
        except rt_skills.SkillPermissionError as exc:
            return 403, {"ok": False, "error": str(exc)}
        except rt_skills.SkillValidationError as exc:
            return 400, {"ok": False, "error": str(exc)}
        except rt_skills.SkillNotFoundError as exc:
            return 404, {"ok": False, "error": str(exc)}
        self.invalidate_state()
        return 200, {"ok": True, **result}

    def _sync_task_board_fallback(self, snap: Any) -> Path:
        tb_path = Path(snap.task_board.path) if snap.task_board.path else (self.run_dir / "task-board.md")
        existing = tb_path.read_text(encoding="utf-8") if tb_path.is_file() else ""
        rendered = B.sync_work_board_markdown(existing, snap.work_board)
        tb_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=tb_path.parent, delete=False)
        try:
            with tmp:
                tmp.write(rendered)
            os.replace(tmp.name, tb_path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)
        snap.task_board = replace(snap.task_board, path=str(tb_path), digest=B.digest(rendered), chars=len(rendered))
        return tb_path

    # -- v2 assignments
    def handle_assignments(self, body: Any) -> Tuple[int, Dict[str, Any]]:
        if not isinstance(body, dict):
            return 400, {"ok": False, "error": "Invalid assignment request"}
        action = str(body.get("action") or "").strip().lower()
        store = self._store()
        if store is not None and getattr(store, "readonly", False):
            if action not in ("upsert", "move", "notify_manager"):
                return 400, {"ok": False, "error": f"Unknown assignment action: {action!r}"}
            cmd = AssignmentAction(
                id=f"board-{int(time.time() * 1000)}-{uuid.uuid4().hex[:8]}",
                action=action,
                payload=dict(body),
            )
            reply = getattr(self.runtime, "submit_dashboard", self.runtime.submit)(cmd)
            if not reply.get("ok"):
                data = reply.get("data") if isinstance(reply.get("data"), dict) else {}
                raw_status = data.get("status")
                code = int(raw_status) if isinstance(raw_status, int) else 503
                err_msg = str(data.get("why") or reply.get("error") or reply.get("shown") or "Assignment update failed")
                return code, {"ok": False, "error": err_msg}
            self.invalidate_state()
            data = reply.get("data") if isinstance(reply.get("data"), dict) else {}
            return 200, {"ok": True, **data}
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
            try:
                with self._runtime_lock():
                    if store is not None:
                        item = store.upsert_assignment(assignment_id, mark_ui_dirty=True, **patch)
                        wb = store.snapshot().work_board
                    else:
                        snap = self.runtime.snap
                        old_wb = snap.work_board
                        new_wb = B.upsert_assignment(old_wb, assignment_id, now=time.time(), **patch)
                        snap.work_board = new_wb
                        snap.board_ui_dirty = True
                        self._sync_task_board_fallback(snap)
                        key = assignment_id or next(k for k in new_wb.items if k not in old_wb.items)
                        item, wb = new_wb.items[key], new_wb
            except ValueError as exc:
                msg = str(exc)
                code = 409 if "flow_revision" in msg.lower() or "stale" in msg.lower() else 400
                return code, {"ok": False, "error": msg}
            self.invalidate_state()
            return 200, {"ok": True, "item": to_dict(item), "work_board": to_dict(wb)}

        if action == "move":
            source = str(body.get("id") or body.get("source") or "").strip()
            target = str(body.get("target_id") or body.get("target") or "").strip()
            mode = str(body.get("mode") or "").strip()
            base = body.get("flow_revision")
            if base is None:
                base = body.get("base", "")
            try:
                with self._runtime_lock():
                    if store is not None:
                        wb = store.move_stage(source, target, mode, base, mark_ui_dirty=True)
                    else:
                        snap = self.runtime.snap
                        edges = B.flow_dependencies(snap.work_board.items.values())
                        ids, after = B.move_stage(list(snap.work_board.items), edges, source, target, mode)
                        wb = B.update_flow(snap.work_board, ids, after, base)
                        snap.work_board = wb
                        snap.board_ui_dirty = True
                        self._sync_task_board_fallback(snap)
            except ValueError as exc:
                msg = str(exc)
                code = 409 if "flow_revision" in msg.lower() or "stale" in msg.lower() else 400
                return code, {"ok": False, "error": msg}
            self.invalidate_state()
            return 200, {"ok": True, "work_board": to_dict(wb)}

        if action == "notify_manager":
            note = str(body.get("note") or "")
            with self._runtime_lock():
                if store is not None:
                    notified, tb_path = store.notify_manager_work_board(note=note)
                    path_str = str(tb_path) if tb_path else str(self.run_dir / "task-board.md")
                else:
                    snap = self.runtime.snap
                    tb_path = self._sync_task_board_fallback(snap)
                    snap.board_ui_dirty = False
                    mgr = snap.manager
                    notified = mgr is not None
                    path_str = str(tb_path)
                    if mgr is not None:
                        msg_body = f"The Assignment Board was updated. Review the current cards and dependencies in `{path_str}`."
                        if note.strip():
                            msg_body += f"\n\nNote: {note.strip()}"
                        seq = max((m.seq for m in snap.messages.values()), default=0) + 1
                        mid = f"board-notify-{seq}"
                        snap.messages[mid] = Message(mid, ORCH, mgr.id, msg_body, seq=seq, urgent=True)
            self.invalidate_state()
            return 200, {"ok": True, "notified": bool(notified), "path": path_str}

        return 400, {"ok": False, "error": f"Unknown assignment action: {action!r}"}

    def _write_rubric_md_fallback(self, assignment_id: str, nodes: Dict[str, Any], heading: str, reason: str = "") -> Path:
        directory = self.run_dir / "rubrics"
        directory.mkdir(parents=True, exist_ok=True)
        md_path = directory / f"{assignment_id}.md"
        md_body = B.format_rubric_markdown(nodes)
        reason_block = f"\n\nReason: {reason.strip()}" if reason.strip() else ""
        tmp = tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=directory, delete=False)
        try:
            with tmp:
                tmp.write(f"{heading}{reason_block}\n\n{md_body}\n")
            os.replace(tmp.name, md_path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)
        return md_path

    # -- v2 rubrics
    def handle_rubrics(self, body: Any) -> Tuple[int, Dict[str, Any]]:
        if not isinstance(body, dict):
            return 400, {"ok": False, "error": "Invalid rubric request"}
        action = str(body.get("action") or "").strip().lower()
        assignment_id = str(body.get("assignment_id") or "").strip()
        if not assignment_id:
            return 400, {"ok": False, "error": "assignment_id is required"}
        store = self._store()

        if action == "save_draft" or (action == "edit" and body.get("draft_only")):
            reason = str(body.get("reason") or "")
            base_version = body.get("base_version")
            if base_version is not None and type(base_version) is not int:
                return 400, {"ok": False, "error": "base_version must be an integer"}
            markdown = body.get("markdown")
            nodes = body.get("nodes")
            if markdown is None and nodes is None:
                return 400, {"ok": False, "error": "Provide markdown or nodes for rubric draft"}
            try:
                with self._runtime_lock():
                    if store is not None:
                        snap = store.snapshot()
                        card = snap.work_board.items.get(assignment_id)
                        if not card:
                            raise ValueError("Choose an existing assignment_id")
                        rid = card.rubric_id or f"rubric-{assignment_id}"
                        existing = snap.rubrics.get(rid)
                        prev_nodes = (
                            existing.draft.nodes if (existing and existing.draft is not None)
                            else (existing.versions[-1].nodes if (existing and existing.versions) else {})
                        )
                        md = markdown if isinstance(markdown, str) else _rubric_nodes_to_markdown(nodes, set(prev_nodes))
                        draft, md_path = store.save_rubric_draft(
                            assignment_id, md, reason, base_version=base_version
                        )
                    else:
                        from .contracts import MindMapRubric, RubricDraft
                        snap = self.runtime.snap
                        card = snap.work_board.items.get(assignment_id)
                        if not card:
                            raise ValueError("Choose an existing assignment_id")
                        rid = card.rubric_id or f"rubric-{assignment_id}"
                        existing = snap.rubrics.get(rid) or MindMapRubric(rid, assignment_id)
                        if base_version is not None and base_version != len(existing.versions):
                            raise ValueError("Rubric changed. Reload the latest version")
                        prev_nodes = (
                            existing.draft.nodes if existing.draft is not None
                            else (existing.versions[-1].nodes if existing.versions else {})
                        )
                        md = markdown if isinstance(markdown, str) else _rubric_nodes_to_markdown(nodes, set(prev_nodes))
                        parsed = B.parse_rubric(md, prev_nodes, used_ids=(k for v in existing.versions for k in v.nodes))
                        md_path = self._write_rubric_md_fallback(assignment_id, parsed, f"# Rubric: {assignment_id} (draft)", reason)
                        draft = RubricDraft(
                            nodes=parsed,
                            base_version=base_version if base_version is not None else len(existing.versions),
                            reason=reason,
                            updated_at=time.time(),
                            markdown_path=str(md_path),
                        )
                        snap.rubrics[rid] = replace(existing, draft=draft, updated=draft.updated_at)
                        snap.work_board.items[assignment_id] = replace(card, rubric_id=rid)
            except ValueError as exc:
                msg = str(exc)
                code = 409 if "changed" in msg.lower() or "reload" in msg.lower() else 400
                return code, {"ok": False, "error": msg}
            self.invalidate_state()
            return 200, {"ok": True, "draft": to_dict(draft), "markdown_path": str(md_path or "")}

        if action == "notify_manager":
            reason = str(body.get("reason") or body.get("note") or "")
            base_version = body.get("base_version")
            if base_version is not None and type(base_version) is not int:
                return 400, {"ok": False, "error": "base_version must be an integer"}
            markdown = body.get("markdown")
            nodes = body.get("nodes")
            try:
                with self._runtime_lock():
                    if store is not None:
                        snap = store.snapshot()
                        card = snap.work_board.items.get(assignment_id)
                        if not card:
                            raise ValueError("Choose an existing assignment_id")
                        rid = card.rubric_id or f"rubric-{assignment_id}"
                        existing = snap.rubrics.get(rid)
                        md: Optional[str] = None
                        if isinstance(markdown, str):
                            md = markdown
                        elif nodes is not None:
                            prev_nodes = (
                                existing.draft.nodes if (existing and existing.draft is not None)
                                else (existing.versions[-1].nodes if (existing and existing.versions) else {})
                            )
                            md = _rubric_nodes_to_markdown(nodes, set(prev_nodes))
                        notified, md_path = store.notify_manager_rubric(
                            assignment_id, markdown=md, reason=reason, base_version=base_version
                        )
                    else:
                        from .contracts import MindMapRubric, RubricDraft
                        snap = self.runtime.snap
                        card = snap.work_board.items.get(assignment_id)
                        if not card:
                            raise ValueError("Choose an existing assignment_id")
                        rid = card.rubric_id or f"rubric-{assignment_id}"
                        existing = snap.rubrics.get(rid) or MindMapRubric(rid, assignment_id)
                        if isinstance(markdown, str) or nodes is not None:
                            prev_nodes = (
                                existing.draft.nodes if existing.draft is not None
                                else (existing.versions[-1].nodes if existing.versions else {})
                            )
                            md = markdown if isinstance(markdown, str) else _rubric_nodes_to_markdown(nodes, set(prev_nodes))
                            parsed = B.parse_rubric(md, prev_nodes, used_ids=(k for v in existing.versions for k in v.nodes))
                            md_path = self._write_rubric_md_fallback(assignment_id, parsed, f"# Rubric: {assignment_id} (draft)", reason)
                            draft = RubricDraft(
                                nodes=parsed,
                                base_version=base_version if base_version is not None else len(existing.versions),
                                reason=reason,
                                updated_at=time.time(),
                                markdown_path=str(md_path),
                            )
                            existing = replace(existing, draft=draft, updated=draft.updated_at)
                            snap.rubrics[rid] = existing
                            snap.work_board.items[assignment_id] = replace(card, rubric_id=rid)
                        else:
                            cur_nodes = (
                                existing.draft.nodes if existing.draft is not None
                                else (existing.versions[-1].nodes if existing.versions else {})
                            )
                            reason = reason or (existing.draft.reason if existing.draft else "")
                            md_path = self._write_rubric_md_fallback(assignment_id, cur_nodes, f"# Rubric: {assignment_id} (draft)", reason)
                        mgr = snap.manager
                        notified = mgr is not None
                        if mgr is not None:
                            body_txt = (
                                f"User updated the rubric draft for {assignment_id}.\n"
                                f"Rubric Markdown: {md_path}\n"
                                f"Read the Markdown file and revise using `propose_rubric`."
                            )
                            if reason.strip():
                                body_txt += f"\n\nUser note: {reason.strip()}"
                            seq = max((m.seq for m in snap.messages.values()), default=0) + 1
                            mid = f"rubric-notify-{rid}-{seq}"
                            snap.messages[mid] = Message(mid, ORCH, mgr.id, body_txt, seq=seq, urgent=True)
            except ValueError as exc:
                msg = str(exc)
                code = 409 if "changed" in msg.lower() or "reload" in msg.lower() else 400
                return code, {"ok": False, "error": msg}
            self.invalidate_state()
            return 200, {"ok": True, "notified": bool(notified), "markdown_path": str(md_path or "")}

        if action == "edit":
            reason = str(body.get("reason") or "")
            base_version = body.get("base_version")
            if base_version is not None and type(base_version) is not int:
                return 400, {"ok": False, "error": "base_version must be an integer"}
            markdown = body.get("markdown")
            nodes = body.get("nodes")
            if markdown is None and nodes is None:
                return 400, {"ok": False, "error": "Provide markdown or nodes for rubric edit"}
            try:
                with self._runtime_lock():
                    if store is not None:
                        snap = store.snapshot()
                        card = snap.work_board.items.get(assignment_id)
                        if not card:
                            raise ValueError("Choose an existing assignment_id")
                        rid = card.rubric_id or f"rubric-{assignment_id}"
                        existing = snap.rubrics.get(rid)
                        prev_ids = set(existing.versions[-1].nodes) if (existing and existing.versions) else set()
                        md = markdown if isinstance(markdown, str) else _rubric_nodes_to_markdown(nodes, prev_ids)
                        version = store.propose_rubric(
                            assignment_id, md, reason, author=USER, base=base_version
                        )
                    else:
                        snap = self.runtime.snap
                        card = snap.work_board.items.get(assignment_id)
                        if not card:
                            raise ValueError("Choose an existing assignment_id")
                        rid = card.rubric_id or f"rubric-{assignment_id}"
                        existing = snap.rubrics.get(rid)
                        prev_ids = set(existing.versions[-1].nodes) if (existing and existing.versions) else set()
                        md = markdown if isinstance(markdown, str) else _rubric_nodes_to_markdown(nodes, prev_ids)
                        from .contracts import MindMapRubric
                        rubric = existing or MindMapRubric(rid, assignment_id)
                        updated = B.propose_rubric(rubric, md, reason, author=USER, night=False,
                                                   now=time.time(), base=base_version)
                        snap.rubrics[rid] = updated
                        snap.work_board.items[assignment_id] = replace(card, rubric_id=rid)
                        version = updated.versions[-1]
            except ValueError as exc:
                msg = str(exc)
                code = 409 if "changed" in msg.lower() or "reload" in msg.lower() else 400
                return code, {"ok": False, "error": msg}
            self.invalidate_state()
            return 200, {"ok": True, "version": to_dict(version)}

        if action == "approve":
            ver = body.get("version")
            if ver is not None and type(ver) is not int:
                return 400, {"ok": False, "error": "version must be an integer"}
            reason = str(body.get("reason") or "")
            use_draft = bool(body.get("use_draft", True))
            markdown = body.get("markdown")
            nodes = body.get("nodes")
            try:
                with self._runtime_lock():
                    if store is not None:
                        snap = store.snapshot()
                        card = snap.work_board.items.get(assignment_id)
                        if not card:
                            raise ValueError("Choose an existing assignment_id")
                        rid = card.rubric_id or f"rubric-{assignment_id}"
                        existing = snap.rubrics.get(rid)
                        md: Optional[str] = None
                        if isinstance(markdown, str):
                            md = markdown
                        elif nodes is not None:
                            prev_nodes = (
                                existing.draft.nodes if (existing and existing.draft is not None)
                                else (existing.versions[-1].nodes if (existing and existing.versions) else {})
                            )
                            md = _rubric_nodes_to_markdown(nodes, set(prev_nodes))
                        if md is None and (existing is None or existing.draft is None or not use_draft) and type(ver) is not int:
                            return 400, {"ok": False, "error": "version must be an integer"}
                        version = store.approve_rubric(
                            assignment_id, ver, actor=USER, markdown=md, reason=reason, use_draft=use_draft
                        )
                        md_path = self.run_dir / "rubrics" / f"{assignment_id}.md"
                    else:
                        from .contracts import MindMapRubric, RubricVersion
                        snap = self.runtime.snap
                        card = snap.work_board.items.get(assignment_id)
                        if not card:
                            raise ValueError("Choose an existing assignment_id")
                        rid = card.rubric_id or f"rubric-{assignment_id}"
                        rubric = snap.rubrics.get(rid) or MindMapRubric(rid, assignment_id)
                        promote = (
                            isinstance(markdown, str)
                            or nodes is not None
                            or (rubric.draft is not None and (use_draft or not rubric.pending_version or ver != rubric.pending_version))
                        )
                        now = time.time()
                        if promote:
                            if isinstance(markdown, str) or nodes is not None:
                                prev_nodes = (
                                    rubric.draft.nodes if rubric.draft is not None
                                    else (rubric.versions[-1].nodes if rubric.versions else {})
                                )
                                md = markdown if isinstance(markdown, str) else _rubric_nodes_to_markdown(nodes, set(prev_nodes))
                                parsed = B.parse_rubric(md, prev_nodes, used_ids=(k for v in rubric.versions for k in v.nodes))
                                eff_reason = reason
                            else:
                                assert rubric.draft is not None
                                parsed = rubric.draft.nodes
                                eff_reason = reason or rubric.draft.reason
                            number = len(rubric.versions) + 1
                            version = RubricVersion(
                                number, parsed, rubric.active_version, B.rubric_diff(rubric.nodes, parsed),
                                USER, eff_reason, False, now, USER, now,
                            )
                            updated = replace(
                                rubric,
                                versions=rubric.versions + [version],
                                active_version=number,
                                pending_version=0,
                                draft=None,
                                updated=now,
                            )
                        else:
                            if type(ver) is not int:
                                return 400, {"ok": False, "error": "version must be an integer"}
                            updated = replace(B.approve_rubric(rubric, ver, now), draft=None)
                            version = updated.versions[-1]
                        snap.rubrics[rid] = updated
                        snap.work_board.items[assignment_id] = replace(card, rubric_id=rid)
                        md_path = self._write_rubric_md_fallback(
                            assignment_id, version.nodes,
                            f"# Rubric: {assignment_id} (v{version.rubric_version} — approved by user)",
                            version.reason,
                        )
            except ValueError as exc:
                msg = str(exc)
                code = 409 if "pending" in msg.lower() else 400
                return code, {"ok": False, "error": msg}
            self.invalidate_state()
            return 200, {"ok": True, "version": to_dict(version), "markdown_path": str(md_path)}

        if action == "reject":
            ver = body.get("version")
            if type(ver) is not int:
                return 400, {"ok": False, "error": "version must be an integer"}
            reason = str(body.get("reason") or "").strip()
            try:
                with self._runtime_lock():
                    if store is not None:
                        with store._mutex, store._change() as c:
                            rubric = store._rubric(c, assignment_id)
                            if not rubric.pending_version or ver != rubric.pending_version:
                                raise ValueError("Reject only the current pending rubric version")
                            updated = replace(rubric, pending_version=0, updated=c.now)
                            c.s.rubrics = {**c.s.rubrics, rubric.id: updated}
                            if c.s.manager:
                                body_txt = f"{assignment_id} rubric v{ver} rejected by user."
                                if reason:
                                    body_txt += f" Reason: {reason}"
                                mid = f"{rubric.id}-{ver}-rejected-{int(c.now * 1000)}"
                                msg_obj = Message(
                                    new_id("rubric", EngineEvent(uid=mid)),
                                    ORCH,
                                    c.s.manager.id,
                                    body_txt,
                                    urgent=True,
                                )
                                c.actions([Send(msg_obj)])
                    else:
                        snap = self.runtime.snap
                        card = snap.work_board.items.get(assignment_id)
                        if not card:
                            raise ValueError("Choose an existing assignment_id")
                        rid = card.rubric_id or f"rubric-{assignment_id}"
                        rubric = snap.rubrics.get(rid)
                        if not rubric or not rubric.pending_version or ver != rubric.pending_version:
                            raise ValueError("Reject only the current pending rubric version")
                        snap.rubrics[rid] = replace(rubric, pending_version=0, updated=time.time())
                        mgr = snap.manager
                        if mgr:
                            body_txt = f"{assignment_id} rubric v{ver} rejected by user."
                            if reason:
                                body_txt += f" Reason: {reason}"
                            seq = max((m.seq for m in snap.messages.values()), default=0) + 1
                            mid = f"rej-{rid}-{ver}-{seq}"
                            snap.messages[mid] = Message(mid, ORCH, mgr.id, body_txt, seq=seq, urgent=True)
            except ValueError as exc:
                msg = str(exc)
                code = 409 if "pending" in msg.lower() else 400
                return code, {"ok": False, "error": msg}
            self.invalidate_state()
            return 200, {"ok": True, "assignment_id": assignment_id, "rejected_version": ver, "pending_version": 0}

        return 400, {"ok": False, "error": f"Unknown rubric action: {action!r}"}

    # -- v2 workspace & special file viewer / editor
    def _special_paths(self) -> Dict[str, Tuple[str, Path]]:
        """Map special keys (`golden`, `task_board`, `milestones`) to `(display_path, resolved_path)`."""
        st = self.dashboard_state()
        ws_str = str((st.get("run") or {}).get("workspace") or "").strip()
        ws = Path(ws_str).expanduser().resolve() if ws_str else None
        out: Dict[str, Tuple[str, Path]] = {}

        g_raw = str((st.get("golden") or {}).get("path") or "").strip()
        if g_raw:
            gp = Path(g_raw)
            if not gp.is_absolute() and ws is not None:
                gp = ws / gp
            out["golden"] = (g_raw, gp)
        elif ws is not None:
            out["golden"] = (".orch/golden.md", ws / ".orch" / "golden.md")

        tb_raw = str((st.get("task_board") or {}).get("path") or "").strip()
        tb_path = Path(tb_raw) if tb_raw else (self.run_dir / "task-board.md")
        out["task_board"] = ("task-board.md", tb_path)
        out["milestones"] = ("milestones.md", self.run_dir / "milestones.md")
        if ws is not None:
            out["goal"] = (".orch/goal.md", ws / ".orch" / "goal.md")
            out["bug_notes"] = (".orch/bug-notes.md", ws / ".orch" / "bug-notes.md")
        return out

    def _mirror_worktree_parts(self, resolved: Path) -> Optional[Tuple[str, str, Path, Path]]:
        """If `resolved` points to a safe file inside `<run_dir>/mirrors/<mirror_id>/<worker_id>/<inner_path>`,
        return `(mirror_id, worker_id, worktree_root, inner_rel)`. Rejects `.orch`, `.git`, secret files,
        and symlink escapes outside the candidate worktree."""
        mirrors_root = (self.run_dir / "mirrors").resolve()
        if not _is_inside(resolved, mirrors_root):
            return None
        try:
            mrel = resolved.relative_to(mirrors_root)
        except ValueError:
            return None
        if len(mrel.parts) < 3:
            return None
        mirror_id, worker_id = mrel.parts[0], mrel.parts[1]
        if not (_NAME.fullmatch(mirror_id) and _NAME.fullmatch(worker_id)):
            return None
        inner_parts = mrel.parts[2:]
        if any(p.lower() in (".orch", ".git") for p in inner_parts) or _is_secret_path(inner_parts):
            return None
        try:
            worktree_root = (mirrors_root / mirror_id / worker_id).resolve()
        except OSError:
            return None
        if not _is_inside(resolved, worktree_root):
            return None
        return mirror_id, worker_id, worktree_root, Path(*inner_parts)

    def _match_discovered_skill_file(
        self,
        raw: str,
        *,
        for_write: bool = False,
    ) -> Tuple[Optional[Path], str, int, str]:
        """Check if `raw` resolves to an exact regular file from `discover_skills`.
        Returns `(resolved_path, display_path, error_status, error_msg)`.
        `(None, '', 0, '')` means `raw` does not match any discovered skill file."""
        expanded = Path(raw).expanduser()
        if not expanded.is_absolute():
            ws = self._workspace_dir()
            if ws is None:
                return None, "", 0, ""
            expanded = ws / expanded
        try:
            res = expanded.resolve()
            st = os.stat(res)
            if not stat.S_ISREG(st.st_mode):
                return None, "", 0, ""
        except OSError:
            return None, "", 0, ""

        res_str = str(res)
        ws = self._workspace_dir()
        matched: Optional[rt_skills.SkillEntry] = None
        for do_refresh in (False, True):
            try:
                entries = rt_skills.discover_skills(workspace=ws, home_dir=self.home_dir, refresh=do_refresh)
            except Exception:
                entries = []
            for entry in entries:
                try:
                    sf_res = str(Path(entry.skill_file).resolve())
                except OSError:
                    sf_res = entry.skill_file
                if res_str == sf_res or res_str == entry.canonical_file:
                    matched = entry
                    break
            if matched is not None:
                break

        if matched is None:
            return None, "", 0, ""
        if for_write and not matched.editable:
            return None, "", 403, "forbidden: skill is read-only"
        if ws is not None and _is_inside(res, ws):
            return res, res.relative_to(ws).as_posix(), 0, ""
        return res, res_str, 0, ""

    def _resolve_safe_file(
        self,
        raw_path: str,
        *,
        for_write: bool = False,
    ) -> Tuple[Optional[Path], str, Optional[str], int, str]:
        """Resolve `raw_path` safely without `..`, symlink escapes, or secret exposure.
        Returns `(path, display_path, special_tag, error_status, error_msg)`."""
        raw = (raw_path or "").strip()
        if not raw or "\x00" in raw:
            return None, "", None, 400, "Invalid path"
        raw_parts = re.split(r"[\\/]+", raw)
        if any(p == ".." for p in raw_parts):
            return None, "", None, 403, "forbidden"

        rd = self.run_dir.resolve()
        ws = self._workspace_dir()
        specials = self._special_paths()

        # 1. Exact special run/board files (`milestones.md`, `task-board.md`, `.orch/golden.md`, or configured golden/task_board path)
        for tag, (disp, target) in specials.items():
            # Reject symlinks on special targets that point outside their owning root.
            own_root = rd if tag in ("milestones", "task_board") else (ws if ws is not None else target.parent.resolve())
            try:
                target_res = target.resolve()
            except OSError:
                continue
            cand_matches = raw in (disp, str(target), str(target_res))
            if not cand_matches and tag == "golden" and raw == ".orch/golden.md":
                cand_matches = True
            if not cand_matches and ws is not None:
                try:
                    if str(target_res.relative_to(ws)) == raw.lstrip("/"):
                        cand_matches = True
                except ValueError:
                    pass
            if cand_matches:
                # Ensure golden path stays inside workspace (unless explicitly configured as absolute path on snap.golden)
                if (target.is_relative_to(own_root) or target.is_symlink()) and not _is_inside(target_res, own_root):
                    return None, "", None, 403, "forbidden"
                if _is_inside(target_res, own_root):
                    parts = target_res.relative_to(own_root).parts
                    if _is_secret_path(parts) or (target_res != target and rt_hub._private_orch_path(parts)):
                        return None, "", None, 403, "forbidden"
                return target_res, disp, tag, 0, ""

        # 2. Discovered skill files (global, project, builtin): read allowed for all discovered
        # skills; write allowed ONLY when `entry.editable == True` (refuses 403 for built-ins).
        sk_res, sk_disp, sk_err, sk_msg = self._match_discovered_skill_file(raw, for_write=for_write)
        if sk_err:
            return None, "", None, sk_err, sk_msg
        if sk_res is not None:
            return sk_res, sk_disp, None, 0, ""

        # 2a. Read-only global skills (`~/.orch/skills/**/SKILL.md`) fallback
        global_skills_root = (self.home_dir / ".orch" / "skills").resolve()
        if not for_write:
            expanded = Path(raw).expanduser()
            if expanded.is_absolute():
                try:
                    res = expanded.resolve()
                    is_reg = stat.S_ISREG(os.stat(res).st_mode)
                except OSError:
                    res, is_reg = None, False
                if res is not None and is_reg and _is_inside(res, global_skills_root):
                    rel_parts = res.relative_to(global_skills_root).parts
                    if not _is_secret_path(rel_parts) and res.name == rt_skills.SKILL_FILENAME:
                        return res, str(res), None, 0, ""

        # 2b. Candidate Mirror worktree files (`<run_dir>/mirrors/<mirror_id>/<worker_id>/<inner_path>`),
        # accepted via `worktree_rel` (workspace-relative), `run_dir`-relative (`mirrors/...`), or absolute path.
        mirror_candidates: List[Path] = []
        if os.path.isabs(raw):
            mirror_candidates.append(Path(raw))
        else:
            if raw_parts and raw_parts[0] == "mirrors":
                mirror_candidates.append(rd / raw)
            if ws is not None:
                mirror_candidates.append(ws / raw)
        mirrors_root = (rd / "mirrors").resolve()
        for mcand in mirror_candidates:
            try:
                mres = mcand.resolve()
            except OSError:
                continue
            if not _is_inside(mres, mirrors_root):
                continue
            parts = self._mirror_worktree_parts(mres)
            if parts is None:
                return None, "", None, 403, "forbidden"
            _mid, _wid, wt_root, _inner = parts
            if for_write and mcand.is_symlink() and not _is_inside(mres, wt_root):
                return None, "", None, 403, "forbidden"
            disp = mres.relative_to(ws).as_posix() if (ws is not None and _is_inside(mres, ws)) else mres.relative_to(rd).as_posix()
            return mres, disp, None, 0, ""

        # 3. Workspace files
        if ws is None:
            return None, "", None, 403, "forbidden"
        cand = Path(raw) if os.path.isabs(raw) else (ws / raw)
        try:
            resolved = cand.resolve()
        except OSError:
            return None, "", None, 403, "forbidden"
        if not _is_inside(resolved, ws):
            return None, "", None, 403, "forbidden"
        rel = resolved.relative_to(ws)
        rel_parts = rel.parts
        if _is_secret_path(rel_parts):
            return None, "", None, 403, "forbidden"

        # Restrict `.orch/` inside workspace: allow `.orch/golden.md` (already matched above),
        # `.orch/artifacts.json` (#29), `.orch/goal.md` (#11), `.orch/bug-notes.md`, read-only `.orch/skills/**`,
        # and read-only user-facing report/preview artifacts inside `self.run_dir` (e.g. HTML viewers/images/PDFs)
        # while continuing to block settings.yaml, agents/*, cli/*, state.json, ledger.jsonl, etc.
        if rel_parts and rel_parts[0] == ".orch":
            if len(rel_parts) == 2 and rel_parts[1] in ("artifacts.json", "goal.md", "bug-notes.md"):
                if for_write and cand.is_symlink() and not _is_inside(resolved, ws):
                    return None, "", None, 403, "forbidden"
                return resolved, rel.as_posix(), None, 0, ""
            if len(rel_parts) >= 3 and rel_parts[1] == "skills":
                if for_write:
                    return None, "", None, 403, "Use /api/skills to modify Orch skills"
                return resolved, rel.as_posix(), None, 0, ""
            if not for_write and _is_inside(resolved, rd):
                rd_rel = resolved.relative_to(rd).parts
                _PRIVATE_RUN_DIRS = frozenset({"cli", "engine", "locks", "commands", "inbox", "live", "rounds"})
                _PRIVATE_RUN_FILES = frozenset({
                    "state.json", "state.prev.json", "ledger.jsonl", "archive.jsonl", "update.json",
                })
                if (
                    rd_rel
                    and rd_rel[0].lower() not in _PRIVATE_RUN_DIRS
                    and resolved.name.lower() not in _PRIVATE_RUN_FILES
                ):
                    return resolved, rel.as_posix(), None, 0, ""
            return None, "", None, 403, "forbidden"

        # If writing, also ensure the lexical target itself is not a symlink escaping workspace.
        if for_write and cand.is_symlink() and not _is_inside(resolved, ws):
            return None, "", None, 403, "forbidden"
        return resolved, rel.as_posix(), None, 0, ""

    def list_files(self, query: str = "", *, include_harness_dirs: bool = False) -> Dict[str, Any]:
        q = (query or "").strip().lower()
        entries: List[Dict[str, Any]] = []
        seen: Set[str] = set()

        for tag, (disp, target) in self._special_paths().items():
            if not target.is_file():
                continue
            if q and q not in disp.lower() and q not in tag:
                continue
            try:
                st = target.stat()
            except OSError:
                continue
            seen.add(disp)
            entries.append({
                "path": disp,
                "kind": _file_kind(target),
                "size": st.st_size,
                "mtime": st.st_mtime,
                "special": tag,
            })

        ws = self._workspace_dir()
        if ws is not None and ws.is_dir():
            include_hidden = q.startswith(".")
            skip = _SKIP_WALK_DIRS - rt_hub._HIDDEN_HARNESS_AND_TOOL_DIRS if include_harness_dirs else _SKIP_WALK_DIRS
            walked = 0
            ws_entries: List[Dict[str, Any]] = []
            for dirpath, dirnames, filenames in os.walk(ws, followlinks=False):
                directory = Path(dirpath)
                orch_root = directory == ws and ".orch" in dirnames
                dirnames[:] = sorted(
                    d for d in dirnames
                    if d not in skip and d.lower() not in _BLOCKED_DIRS
                    and (include_hidden or not d.startswith((".orch-backup", ".orch-legacy")))
                    and (include_harness_dirs or not rt_hub._harness_dir(d.lower()))
                    and (include_hidden or not d.startswith(".") or d == ".github"
                         or (include_harness_dirs and rt_hub._harness_dir(d.lower())))
                )
                if orch_root:
                    # Only the safe documents and project skills, never private run state.
                    dirnames.insert(0, ".orch")
                if directory == ws / ".orch":
                    dirnames[:] = [d for d in dirnames if d == "skills"]
                    filenames = [f for f in filenames if f in rt_hub._ORCH_DOCS]
                for fname in sorted(filenames):
                    if not include_hidden and fname.startswith(".") and fname != ".gitignore":
                        continue
                    walked += 1
                    if walked > FILES_WALK_LIMIT:
                        break
                    fpath = Path(dirpath) / fname
                    try:
                        resolved = fpath.resolve()
                    except OSError:
                        continue
                    if not _is_inside(resolved, ws) or not resolved.is_file():
                        continue
                    rel = resolved.relative_to(ws)
                    if (_is_secret_path(rel.parts) or rt_hub._private_orch_path(rel.parts)
                            or (not include_harness_dirs and any(rt_hub._harness_dir(p) for p in rel.parts[:-1]))):
                        continue
                    rel_str = rel.as_posix()
                    if rel_str in seen:
                        continue
                    if q and q not in rel_str.lower():
                        continue
                    try:
                        st = resolved.stat()
                    except OSError:
                        continue
                    ws_entries.append({
                        "path": rel_str,
                        "kind": _file_kind(resolved),
                        "size": st.st_size,
                        "mtime": st.st_mtime,
                    })
                    if len(ws_entries) >= FILES_RESULT_LIMIT:
                        break
                if walked > FILES_WALK_LIMIT or len(ws_entries) >= FILES_RESULT_LIMIT:
                    break
            entries.extend(ws_entries)

        return {"files": entries[:FILES_RESULT_LIMIT]}

    def read_file(self, raw_path: str) -> Tuple[int, Dict[str, Any]]:
        resolved, disp, special, err_code, err_msg = self._resolve_safe_file(raw_path, for_write=False)
        if err_code:
            return err_code, {"ok": False, "error": err_msg}
        assert resolved is not None
        auto_key = disp if disp in rt_hub.AUTO_CREATE_MD_DEFAULTS else {
            "goal": ".orch/goal.md",
            "golden": ".orch/golden.md",
            "task_board": "task-board.md",
            "milestones": "milestones.md",
            "bug_notes": ".orch/bug-notes.md",
        }.get(special or "", "")
        if not resolved.is_file():
            if auto_key and not resolved.exists():
                rt_hub.ensure_auto_create_md(resolved, auto_key)
        if not resolved.is_file():
            if disp == ".orch/artifacts.json":
                return 200, {
                    "path": disp,
                    "kind": "text",
                    "content": "[]\n",
                    "sha256": "",
                    "size": 0,
                    "mtime": 0.0,
                }
            return 404, {"ok": False, "error": "not found"}
        try:
            st = resolved.stat()
        except OSError:
            return 404, {"ok": False, "error": "not found"}

        ext = resolved.suffix.lower()
        if ext in _IMAGE_EXTS:
            # Avoid reading giant images just to check text; still hash up to MAX_RAW_FILE.
            if st.st_size > MAX_RAW_FILE:
                return 413, {"ok": False, "error": "file too large"}
            raw = resolved.read_bytes()
            return 200, {
                "path": disp,
                "kind": "image",
                "raw_url": f"/api/file-raw?path={quote(disp, safe='')}",
                "sha256": hashlib.sha256(raw).hexdigest(),
                "size": len(raw),
                "mtime": st.st_mtime,
            }

        if st.st_size > MAX_FILE:
            return 200, {
                "path": disp,
                "kind": "binary",
                "raw_url": f"/api/file-raw?path={quote(disp, safe='')}",
                "sha256": "",
                "size": st.st_size,
                "mtime": st.st_mtime,
            }

        try:
            raw = resolved.read_bytes()
        except OSError:
            return 404, {"ok": False, "error": "not found"}
        kind = _file_kind(resolved, raw)
        sha = hashlib.sha256(raw).hexdigest()
        out: Dict[str, Any] = {
            "path": disp,
            "kind": kind,
            "sha256": sha,
            "size": len(raw),
            "mtime": st.st_mtime,
        }
        if kind == "binary":
            out["raw_url"] = f"/api/file-raw?path={quote(disp, safe='')}"
            return 200, out

        out["content"] = raw.decode("utf-8", errors="replace")
        if kind == "html":
            out["raw_url"] = f"/api/file-raw?path={quote(disp, safe='')}"
        diff = self._git_diff_for(resolved)
        if diff:
            out["diff"] = diff
        return 200, out

    def _git_diff_for(self, resolved: Path) -> str:
        m_info = self._mirror_worktree_parts(resolved)
        if m_info is not None:
            mirror_id, worker_id, wt_root, inner_rel = m_info
            rel_s = inner_rel.as_posix()
            base_commit = ""
            try:
                groups = self.dashboard_state().get("mirror_groups") or {}
                cand = ((groups.get(mirror_id) or {}).get("candidates") or {}).get(worker_id) or {}
                raw_base = str(cand.get("base_commit") or "").strip()
                if re.fullmatch(r"[0-9a-fA-F]{7,64}", raw_base):
                    base_commit = raw_base
            except Exception:
                base_commit = ""
            git_env = {k: v for k, v in os.environ.items() if k not in (
                "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX"
            )}
            git_env.update(GIT_OPTIONAL_LOCKS="0", GIT_TERMINAL_PROMPT="0", LC_ALL="C")
            refs = [base_commit, "HEAD"] if base_commit else ["HEAD"]
            for ref in refs:
                try:
                    proc = subprocess.run(
                        ["git", "-c", "core.hooksPath=/dev/null", "diff", "--no-ext-diff", "--no-textconv",
                         "--no-renames", ref, "--", rel_s],
                        cwd=str(wt_root),
                        env=git_env,
                        capture_output=True,
                        text=True,
                        timeout=1.5,
                        check=False,
                    )
                    if proc.returncode == 0:
                        if proc.stdout:
                            return proc.stdout
                        break
                except Exception:
                    return ""
            # Fallback for brand-new untracked candidate files inside the Mirror worktree.
            try:
                chk = subprocess.run(
                    ["git", "-c", "core.hooksPath=/dev/null", "ls-files", "--others", "--exclude-standard", "--", rel_s],
                    cwd=str(wt_root),
                    env=git_env,
                    capture_output=True,
                    text=True,
                    timeout=1.5,
                    check=False,
                )
                if chk.returncode == 0 and chk.stdout.strip():
                    no_idx = subprocess.run(
                        ["git", "-c", "core.hooksPath=/dev/null", "diff", "--no-index", "--", "/dev/null", rel_s],
                        cwd=str(wt_root),
                        env=git_env,
                        capture_output=True,
                        text=True,
                        timeout=1.5,
                        check=False,
                    )
                    if no_idx.returncode in (0, 1) and no_idx.stdout:
                        return no_idx.stdout
            except Exception:
                pass
            return ""

        ws = self._workspace_dir()
        if ws is None or not (ws / ".git").exists() or not _is_inside(resolved, ws):
            return ""
        rel = resolved.relative_to(ws).as_posix()
        try:
            proc = subprocess.run(
                ["git", "diff", "--", rel],
                cwd=str(ws),
                capture_output=True,
                text=True,
                timeout=1.5,
                check=False,
            )
            return proc.stdout if proc.returncode == 0 else ""
        except Exception:
            return ""

    def read_file_raw(self, raw_path: str) -> Tuple[int, bytes, str, Dict[str, str]]:
        resolved, _disp, _special, err_code, err_msg = self._resolve_safe_file(raw_path, for_write=False)
        if err_code:
            return err_code, json.dumps({"ok": False, "error": err_msg}).encode("utf-8"), "application/json", {}
        assert resolved is not None
        if not resolved.is_file():
            return 404, json.dumps({"ok": False, "error": "not found"}).encode("utf-8"), "application/json", {}
        try:
            if resolved.stat().st_size > MAX_RAW_FILE:
                return 413, json.dumps({"ok": False, "error": "file too large"}).encode("utf-8"), "application/json", {}
            data = resolved.read_bytes()
        except OSError:
            return 404, json.dumps({"ok": False, "error": "not found"}).encode("utf-8"), "application/json", {}

        ext = resolved.suffix.lower()
        ctype = mimetypes.guess_type(resolved.name)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype.endswith(("javascript", "json", "xml")):
            ctype = ctype + "; charset=utf-8"
        extra_headers: Dict[str, str] = {
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        }
        if ext in _HTML_EXTS or "html" in ctype.lower():
            extra_headers["Content-Security-Policy"] = "sandbox allow-scripts allow-forms allow-downloads"
            extra_headers["Referrer-Policy"] = "no-referrer"
        elif ext == ".svg":
            extra_headers["Content-Security-Policy"] = "sandbox"
        return 200, data, ctype, extra_headers

    def save_file(self, body: Any, *, hub_write: bool = False) -> Tuple[int, Dict[str, Any]]:
        if not isinstance(body, dict):
            return 400, {"ok": False, "error": "Invalid file-save request"}
        raw_path = body.get("path")
        content = body.get("content")
        expected_sha = body.get("expected_sha256")
        if not isinstance(raw_path, str) or not isinstance(content, str):
            return 400, {"ok": False, "error": "path and content must be strings"}
        if expected_sha is not None and not isinstance(expected_sha, str):
            return 400, {"ok": False, "error": "expected_sha256 must be a string"}
        new_bytes = content.encode("utf-8")
        if len(new_bytes) > MAX_FILE:
            return 413, {"ok": False, "error": "file too large"}

        resolved, _disp, special, err_code, err_msg = self._resolve_safe_file(raw_path, for_write=True)
        if err_code:
            return err_code, {"ok": False, "error": err_msg}
        assert resolved is not None

        with self._file_lock:
            if resolved.exists():
                if not resolved.is_file():
                    return 400, {"ok": False, "error": "target is not a regular file"}
                try:
                    cur_bytes = resolved.read_bytes()
                except OSError:
                    return 500, {"ok": False, "error": "could not read target file"}
                cur_sha = hashlib.sha256(cur_bytes).hexdigest()
                if expected_sha != cur_sha and (not hub_write or expected_sha is not None):
                    return 409, {
                        "ok": False,
                        "error": "FILE_CHANGED",
                        "current_sha256": cur_sha,
                        "current_content": cur_bytes.decode("utf-8", errors="replace"),
                    }
            else:
                if expected_sha:
                    return 409, {
                        "ok": False,
                        "error": "FILE_CHANGED",
                        "current_sha256": "",
                        "current_content": "",
                    }
                resolved.parent.mkdir(parents=True, exist_ok=True)

            # Atomic write in target's parent directory.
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
                return 500, {"ok": False, "error": "could not save file"}

            mtime = resolved.stat().st_mtime if hub_write else None

        new_sha = hashlib.sha256(new_bytes).hexdigest()
        if special in ("golden", "task_board", "milestones"):
            store = self._store()
            if store is not None and hasattr(store, "sync_boards"):
                try:
                    with self._runtime_lock():
                        store.sync_boards()
                except Exception:
                    pass
        elif special == "goal" or _disp == ".orch/goal.md":
            store = self._store()
            if store is not None:
                try:
                    with self._runtime_lock():
                        snap = store.snapshot()
                        store.configure(run=replace(snap.run, goal=content.strip()))
                except Exception:
                    pass
            elif hasattr(self.runtime, "snap") and hasattr(self.runtime.snap, "run"):
                try:
                    self.runtime.snap.run = replace(self.runtime.snap.run, goal=content.strip())
                except Exception:
                    pass
            self.invalidate_state()
        self.record_fs_change([_disp])
        if hub_write:
            return 200, {"ok": True, "path": raw_path, "sha256": new_sha, "mtime": mtime}
        return 200, {"ok": True, "sha256": new_sha}

    # -- v2.1 hub helpers (roster, hierarchical fs, git, accounts)
    def team_roster(self) -> List[Dict[str, Any]]:
        ws = self._workspace_dir()
        return rt_hub.build_team_roster(self.dashboard_state(), goal_text=rt_hub._read_goal(ws) if ws else "")

    def _hub_special(self, path: str) -> Optional[str]:
        """Recognize virtual editor paths without enabling arbitrary absolute hub paths."""
        if not path or "\x00" in path or ".." in Path(path).parts:
            return None
        ws = self._workspace_dir()
        normalized = Path(path).as_posix()
        for tag, (display, target) in self._special_paths().items():
            if normalized == display or (tag == "golden" and normalized == ".orch/golden.md"):
                return display
            if tag == "golden" and ws and target.is_relative_to(ws) and normalized == target.relative_to(ws).as_posix():
                return display
        return None

    def hub_fs_get(self, q: Dict[str, List[str]]) -> Tuple[int, Dict[str, Any]]:
        def one(k: str, default: str = "") -> str:
            return (q.get(k) or [default])[0]

        def flag(key: str) -> bool:
            return one(key).lower() in ("1", "true", "yes")

        action = (one("action") or one("op")).strip().lower()
        ws = self._workspace_dir()
        path = one("path").strip()
        include = flag("include_harness_dirs")
        if action == "readdir":
            return rt_hub.fs_readdir(ws, path, show_hidden=flag("show_hidden"), include_harness_dirs=include)
        if action in ("stat", "read", "read_file"):
            special = self._hub_special(path)
            if special:
                target, _, _, code, error = self._resolve_safe_file(special, for_write=False)
                if code:
                    return code, {"ok": False, "error": error}
                if action == "stat":
                    if target is not None and not target.exists() and special in rt_hub.AUTO_CREATE_MD_DEFAULTS:
                        rt_hub.ensure_auto_create_md(target, special)
                    entry = rt_hub._entry_dict(target.parent, target, include_sha=True)
                    if entry:
                        entry["path"] = path
                    return 200, {"ok": True, "exists": entry is not None, "entry": entry}
                return self.read_file(special)
            if action == "stat":
                return rt_hub.fs_stat(ws, path)
            _, disp, code, error = rt_hub._resolve_hub_fs_path(ws, path, allow_nonexistent=True)
            if code:
                return code, {"ok": False, "error": error}
            return self.read_file(disp)
        if action == "search":
            try:
                limit = int(one("limit") or rt_hub.FS_SEARCH_DEFAULT_LIMIT)
            except ValueError:
                limit = rt_hub.FS_SEARCH_DEFAULT_LIMIT
            return rt_hub.fs_search(ws, one("q"), limit=limit, mode=one("mode", "all"),
                                    case_sensitive=flag("case_sensitive") or flag("caseSensitive"),
                                    whole_word=flag("whole_word") or flag("wholeWord"),
                                    regex=flag("regex"), include_harness_dirs=include)
        return 400, {"ok": False, "error": f"Unknown filesystem action: {action!r}"}

    def hub_fs_post(self, body: Any) -> Tuple[int, Dict[str, Any]]:
        ws = self._workspace_dir()
        if isinstance(body, dict) and str(body.get("action")).strip().lower() == "write":
            path = str(body.get("path") or "").strip()
            special = self._hub_special(path)
            if special:
                status, payload = self.save_file({**body, "path": special}, hub_write=True)
                if status == 200:
                    payload["path"] = path
                return status, payload
        status, payload, changed = rt_hub.fs_mutate(ws, body, self._file_lock)
        if status == 200 and changed:
            self.record_fs_change(changed)
        return status, payload

    def hub_git_get(self, q: Dict[str, List[str]]) -> Tuple[int, Dict[str, Any]]:
        def one(k: str, default: str = "") -> str:
            return (q.get(k) or [default])[0]

        action = (one("action") or one("op")).strip().lower()
        ws = self._workspace_dir()
        if action == "status":
            return rt_hub.git_status(ws)
        if action == "diff":
            staged_raw = one("staged").strip().lower()
            if staged_raw in ("1", "true"):
                staged: Optional[bool] = True
            elif staged_raw in ("0", "false"):
                staged = False
            else:
                staged = None
            return rt_hub.git_diff(ws, one("path"), staged=staged, base=one("base"))
        return 400, {"ok": False, "error": f"Unknown git action: {action!r}"}

    def get_review_comments(self) -> Tuple[int, Dict[str, Any]]:
        ws = self._workspace_dir()
        if ws is None:
            return 404, {"ok": False, "error": "workspace not found"}
        path = ws / ".orch" / "review-comments.json"
        with self._file_lock:
            if not path.is_file():
                return 200, {"ok": True, "diffComments": []}
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
                comments = data if isinstance(data, list) else (data.get("diffComments") if isinstance(data, dict) else [])
                if not isinstance(comments, list):
                    comments = []
                return 200, {"ok": True, "diffComments": comments}
            except (OSError, ValueError):
                return 200, {"ok": True, "diffComments": []}

    def post_review_comments(self, body: Any) -> Tuple[int, Dict[str, Any]]:
        if not isinstance(body, dict):
            return 400, {"ok": False, "error": "Invalid review-comments payload"}
        ws = self._workspace_dir()
        if ws is None:
            return 404, {"ok": False, "error": "workspace not found"}
        orch_dir = ws / ".orch"
        path = orch_dir / "review-comments.json"
        with self._file_lock:
            existing: List[Dict[str, Any]] = []
            if path.is_file():
                try:
                    raw = json.loads(path.read_text(encoding="utf-8"))
                    if isinstance(raw, list):
                        existing = [x for x in raw if isinstance(x, dict)]
                    elif isinstance(raw, dict) and isinstance(raw.get("diffComments"), list):
                        existing = [x for x in raw["diffComments"] if isinstance(x, dict)]
                except (OSError, ValueError):
                    existing = []

            if "diffComments" in body and isinstance(body["diffComments"], list):
                next_comments = [x for x in body["diffComments"] if isinstance(x, dict)]
            elif "deliveredDiffCommentSnapshots" in body and isinstance(body["deliveredDiffCommentSnapshots"], list):
                delivered_ids = {
                    str(item.get("id") or "")
                    for item in body["deliveredDiffCommentSnapshots"]
                    if isinstance(item, dict) and item.get("id")
                }
                next_comments = [c for c in existing if str(c.get("id") or "") not in delivered_ids]
            else:
                next_comments = existing

            try:
                orch_dir.mkdir(parents=True, exist_ok=True)
                tmp = path.with_suffix(".json.tmp")
                tmp.write_text(json.dumps(next_comments, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
                os.replace(tmp, path)
            except OSError as exc:
                return 500, {"ok": False, "error": f"Failed to write review-comments.json: {exc}"}
            return 200, {"ok": True, "diffComments": next_comments}

    def get_bug_notes(self) -> Tuple[int, Dict[str, Any]]:
        resolved, disp, _special, err_code, err_msg = self._resolve_safe_file(".orch/bug-notes.md", for_write=False)
        if err_code or resolved is None:
            return err_code or 403, {"ok": False, "error": err_msg or "forbidden"}
        with self._file_lock:
            if not resolved.exists():
                rt_hub.ensure_auto_create_md(resolved, ".orch/bug-notes.md")
            try:
                st = os.stat(resolved)
                if not stat.S_ISREG(st.st_mode):
                    return 400, {"ok": False, "error": "target is not a regular file"}
                text = resolved.read_text(encoding="utf-8", errors="replace")
            except OSError:
                return 500, {"ok": False, "error": "could not read bug notes"}
        return 200, {"ok": True, "path": disp or ".orch/bug-notes.md", "abs_path": str(resolved), "content": text}

    def post_bug_notes(self, body: Any) -> Tuple[int, Dict[str, Any]]:
        if not isinstance(body, dict):
            return 400, {"ok": False, "error": "Invalid bug-notes request"}
        raw_note = body.get("note")
        if not isinstance(raw_note, str) or not raw_note.strip():
            return 400, {"ok": False, "error": "note must be a non-empty string"}
        resolved, disp, _special, err_code, err_msg = self._resolve_safe_file(".orch/bug-notes.md", for_write=True)
        if err_code or resolved is None:
            return err_code or 403, {"ok": False, "error": err_msg or "forbidden"}
        utc_ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        entry_block = f"## {utc_ts}\n\n{raw_note.strip()}\n\n"
        with self._file_lock:
            if not resolved.exists():
                rt_hub.ensure_auto_create_md(resolved, ".orch/bug-notes.md")
            try:
                st = os.stat(resolved)
                if not stat.S_ISREG(st.st_mode):
                    return 400, {"ok": False, "error": "target is not a regular file"}
                existing = resolved.read_text(encoding="utf-8", errors="replace")
            except OSError:
                return 500, {"ok": False, "error": "could not read bug notes"}
            sep = "" if (not existing or existing.endswith("\n\n")) else ("\n" if existing.endswith("\n") else "\n\n")
            updated = f"{existing}{sep}{entry_block}"
            try:
                resolved.parent.mkdir(parents=True, exist_ok=True)
                fh = tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=resolved.parent, delete=False)
                try:
                    with fh:
                        fh.write(updated)
                    os.replace(fh.name, resolved)
                finally:
                    Path(fh.name).unlink(missing_ok=True)
            except OSError:
                return 500, {"ok": False, "error": "could not save bug notes"}
        return 200, {"ok": True, "path": disp or ".orch/bug-notes.md", "abs_path": str(resolved), "content": updated}

    def hub_accounts_get(self, q: Optional[Mapping[str, Any]] = None) -> Dict[str, Any]:
        refresh = False
        provider = ""
        include_quotas = True
        if isinstance(q, Mapping):
            raw_ref = q.get("refresh")
            if isinstance(raw_ref, (list, tuple)):
                raw_ref = raw_ref[0] if raw_ref else ""
            refresh = str(raw_ref or "").strip().lower() in ("1", "true", "yes")
            raw_prov = q.get("provider")
            if isinstance(raw_prov, (list, tuple)):
                raw_prov = raw_prov[0] if raw_prov else ""
            provider = str(raw_prov or "").strip().lower()
            raw_quotas = q.get("quotas")
            if isinstance(raw_quotas, (list, tuple)):
                raw_quotas = raw_quotas[0] if raw_quotas else ""
            if str(raw_quotas or "").strip().lower() in ("0", "false", "no"):
                include_quotas = False
        return rt_accounts.get_accounts_payload(
            self._workspace_dir(),
            settings=self._settings_dict(),
            home_dir=self.home_dir,
            refresh=refresh,
            provider=provider,
            include_quotas=include_quotas,
        )

    def hub_cli_updates_get(self, q: Optional[Mapping[str, Any]] = None) -> Dict[str, Any]:
        agents: Optional[List[str]] = None
        refresh = False
        if isinstance(q, Mapping):
            raw_agents = q.get("agents")
            if isinstance(raw_agents, (list, tuple)):
                raw_agents = ",".join(str(x) for x in raw_agents)
            if isinstance(raw_agents, str) and raw_agents.strip():
                agents = [a.strip() for a in raw_agents.split(",") if a.strip()]
            raw_ref = q.get("refresh")
            if isinstance(raw_ref, (list, tuple)):
                raw_ref = raw_ref[0] if raw_ref else ""
            refresh = str(raw_ref or "").strip().lower() in ("1", "true", "yes")
        return rt_sys.check_cli_updates(agents=agents, refresh=refresh)

    def hub_cli_updates_post(self, body: Any) -> Tuple[int, Dict[str, Any]]:
        if not isinstance(body, dict):
            return 400, {"ok": False, "error": "Invalid cli-updates request"}
        action = str(body.get("action") or "").strip().lower()
        if action == "check":
            raw_agents = body.get("agents")
            agents = [str(x).strip() for x in raw_agents if str(x).strip()] if isinstance(raw_agents, list) else None
            return 200, rt_sys.check_cli_updates(agents=agents, refresh=bool(body.get("refresh")))
        if action == "run":
            agent = str(body.get("agent") or "").strip()
            if not agent:
                return 400, {"ok": False, "output": "agent is required"}
            return 200, rt_sys.run_cli_update(agent)
        if action == "install":
            agent = str(body.get("agent") or "").strip()
            if not agent:
                return 400, {"ok": False, "output": "agent is required"}
            return 200, rt_sys.install_cli_harness(agent)
        return 400, {"ok": False, "error": f"Unknown cli-updates action: {action!r}"}

    def hub_accounts_post(self, body: Any) -> Tuple[int, Dict[str, Any]]:
        if not isinstance(body, dict):
            return 400, {"ok": False, "error": "Invalid accounts request"}
        action = str(body.get("action") or "").strip().lower()
        ws = self._workspace_dir()
        if action == "switch_cli_account":
            status, payload = rt_accounts.switch_cli_account(
                str(body.get("backend") or ""),
                str(body.get("account_id") or ""),
                home_dir=self.home_dir,
            )
            if status == 200:
                rt_accounts.clear_discovery_caches()
            return status, payload
        if action == "upsert_channel":
            status, payload = rt_accounts.upsert_channel(ws, body)
            if status == 200:
                rt_accounts.clear_discovery_caches()
                self._sync_runtime_settings_from_disk()
                self.invalidate_state()
            return status, payload
        if action == "delete_channel":
            status, payload = rt_accounts.delete_channel(ws, str(body.get("id") or ""))
            if status == 200:
                rt_accounts.clear_discovery_caches()
                self._sync_runtime_settings_from_disk()
                self.invalidate_state()
            return status, payload
        if action == "set_naming_model":
            setter = getattr(rt_accounts, "set_naming_model", None)
            if callable(setter):
                status, payload = setter(ws, body)
                if status == 200:
                    self._sync_runtime_settings_from_disk()
                    self.invalidate_state()
                return status, payload
            return 501, {"ok": False, "error": "set_naming_model is not implemented"}
        return 400, {"ok": False, "error": f"Unknown accounts action: {action!r}"}

    def _sync_runtime_settings_from_disk(self) -> None:
        ws = self._workspace_dir()
        rt_settings = getattr(self.runtime, "settings", None)
        if ws is None or not isinstance(rt_settings, dict):
            return
        cfg = ws / ".orch" / "settings.yaml"
        if not cfg.is_file():
            return
        try:
            import yaml
            loaded = yaml.safe_load(cfg.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                if isinstance(loaded.get("models"), dict):
                    from ..config import with_shared_models
                    rt_settings["models"] = with_shared_models(loaded)["models"]
                if "naming_model" in loaded:
                    rt_settings["naming_model"] = loaded["naming_model"]
        except Exception:
            pass

    def _sender_info_for_message(self, st: Dict[str, Any], m: Message) -> Tuple[str, str]:
        if m.sender == USER:
            return "user", "user"
        if m.sender == ORCH:
            trig = str(m.trigger or "")
            if trig in ("user_chat", "gate_answer"):
                return "user", "user"
            return "orch", "system"
        agents = st.get("agents") or {}
        a = agents.get(m.sender)
        if isinstance(a, dict):
            disp = str(a.get("display") or m.sender)
            role = str(a.get("role") or "worker")
            return disp, role
        return str(m.sender or "orch"), "system"

    @staticmethod
    def _sender_info_from_triggers(st: Dict[str, Any], triggers: Sequence[Any]) -> Tuple[str, str]:
        trigs = [str(x or "").lower() for x in (triggers or ())]
        if "user_chat" in trigs or "gate_answer" in trigs:
            return "user", "user"
        agents = st.get("agents") or {}
        if "manager" in trigs:
            mgr = next((a for a in agents.values() if isinstance(a, dict) and a.get("role") == "manager"), None)
            return str((mgr or {}).get("display") or "Manager"), "manager"
        if "critic" in trigs:
            return "critic", "critic"
        if "worker" in trigs:
            return "worker", "worker"
        if "monitor" in trigs:
            return "monitor", "monitor"
        return "orch", "system"

    def _lookup_runtime_message(self, mid: str) -> Optional[Message]:
        if not mid:
            return None
        fn = getattr(self.runtime, "message", None)
        if not callable(fn):
            store = self._store()
            fn = getattr(store, "message", None) if store is not None else None
        if not callable(fn):
            return None
        try:
            return fn(mid)
        except Exception:
            return None

    def _enrich_input_event(self, ev: Dict[str, Any], st: Dict[str, Any]) -> Dict[str, Any]:
        if ev.get("kind") != StreamKind.INPUT.value or ev.get("sender"):
            return ev
        mid = str(ev.get("message_id") or "")
        m = self._lookup_runtime_message(mid)
        if m is None:
            return ev
        sender_name, sender_role = self._sender_info_for_message(st, m)
        return {**ev, "sender": sender_name, "sender_role": sender_role}

    def _pending_input_events(
        self,
        agent: str,
        st: Dict[str, Any],
        covered_mids: Set[str],
    ) -> List[Dict[str, Any]]:
        """Incoming queued/waiting/delivered messages to `agent` that have not yet entered a turn in `live/*.jsonl`."""
        fn = getattr(self.runtime, "messages", None)
        if not callable(fn):
            store = self._store()
            fn = getattr(store, "messages", None) if store is not None else None
        if not callable(fn):
            return []
        try:
            msgs, _more = fn(limit=100, agent=agent)
        except Exception:
            return []
        out: List[Dict[str, Any]] = []
        for m in msgs:
            if m.recipient != agent or m.drop is not None or m.id in covered_mids or m.reply_turn:
                continue
            body_raw = m.body or (self._say(to_dict(m.text)) if m.text else "")
            clean_in, rems = _split_reminders(body_raw)
            if not clean_in.strip():
                continue
            sender_name, sender_role = self._sender_info_for_message(st, m)
            status_val = m.status.value if hasattr(m.status, "value") else str(m.status or "")
            is_steering = (
                bool(m.insert_turn)
                or (status_val == "waiting" and (m.delivery_target == "steer" or bool(m.sent_at)))
            )
            if is_steering:
                delivery_state = "steering"
            elif status_val == "waiting":
                delivery_state = "queued"
            else:
                delivery_state = "sent"
            out.append({
                "kind": StreamKind.INPUT.value,
                "agent": agent,
                "turn": "",
                "at": m.created,
                "message_id": m.id,
                "text": redact(clean_in),
                "reminders": rems,
                "skills": list(m.skills),
                "delivery_target": m.delivery_target,
                "receipt": m.receipt,
                "sender": sender_name,
                "sender_role": sender_role,
                "pending": True,
                "message_status": status_val,
                "insert_turn": m.insert_turn or "",
                "sent_at": float(m.sent_at or 0.0),
                "taken_at": float(m.taken_at or 0.0),
                "delivery_state": delivery_state,
            })
        return out

    def _synthesize_v1_prefix(
        self,
        agent: str,
        legacy_items: List[Dict[str, Any]],
        *,
        exclude_turns: Optional[Set[str]] = None,
        state: Optional[Dict[str, Any]] = None,
    ) -> List[Dict[str, Any]]:
        """Deterministically synthesize historical v1 turns from `rounds/r*` and uncovered legacy
        `live/<agent>.jsonl` lines, excluding any turn already natively emitted as v2 `StreamEvent`s."""
        st = state if state is not None else self.dashboard_state()
        excluded = exclude_turns or set()
        synthesized: List[Dict[str, Any]] = []
        covered_turns: Set[str] = set(excluded)
        legacy_by_turn: Dict[str, List[Tuple[int, Dict[str, Any]]]] = {}
        for idx, item in enumerate(legacy_items):
            tid = str(item.get("turn") or "")
            if tid:
                legacy_by_turn.setdefault(tid, []).append((idx, item))

        rounds_dir = self.run_dir / "rounds"
        had_round_turns = False
        if rounds_dir.is_dir():
            round_turns: List[Tuple[float, str, str, Dict[str, Any]]] = []
            for rdir in sorted(rounds_dir.glob("r*")):
                if not rdir.is_dir():
                    continue
                for t in read_turns(rdir):
                    if t.get("agent") != agent:
                        continue
                    had_round_turns = True
                    tid = str(t.get("turn_id") or "")
                    if tid and tid in excluded:
                        continue
                    started = _epoch(t.get("started_at"))
                    round_turns.append((started, rdir.name, tid, t))
            round_turns.sort(key=lambda item: (item[0], item[1], item[2]))
            for started, _rname, tid, t in round_turns:
                t_status = str(t.get("status") or "ok")
                is_running = t_status == "running"
                if tid:
                    covered_turns.add(tid)
                ended = _epoch(t.get("ended_at")) or started
                dur_s = t.get("duration_s")
                if isinstance(dur_s, (int, float)):
                    dur_ms = max(0, round(float(dur_s) * 1000))
                else:
                    dur_ms = max(0, round(max(0.0, ended - started) * 1000))

                synthesized.append({
                    "kind": StreamKind.TURN_START.value,
                    "agent": agent,
                    "turn": tid,
                    "at": started,
                    "text": "",
                })
                turn_mids = [str(x) for x in (t.get("messages") or ()) if str(x)]
                found_msgs = [m for mid in turn_mids if (m := self._lookup_runtime_message(mid)) is not None]
                if found_msgs:
                    for m in found_msgs:
                        raw_m = m.rendered or m.body or (self._say(to_dict(m.text)) if m.text else "")
                        clean_in, rems = _split_reminders(raw_m)
                        if not clean_in.strip():
                            continue
                        s_name, s_role = self._sender_info_for_message(st, m)
                        synthesized.append({
                            "kind": StreamKind.INPUT.value,
                            "agent": agent,
                            "turn": tid,
                            "at": m.taken_at or m.created or started,
                            "message_id": m.id,
                            "text": redact(clean_in),
                            "reminders": rems,
                            "sender": s_name,
                            "sender_role": s_role,
                        })
                else:
                    raw_in = str(t.get("input") or "")
                    if raw_in:
                        clean_in, rems = _split_reminders(raw_in)
                        s_name, s_role = self._sender_info_from_triggers(st, t.get("triggers") or ())
                        synthesized.append({
                            "kind": StreamKind.INPUT.value,
                            "agent": agent,
                            "turn": tid,
                            "at": started,
                            "text": redact(clean_in),
                            "reminders": rems,
                            "sender": s_name,
                            "sender_role": s_role,
                        })

                raw_out = str(t.get("output") or "")
                if is_running and tid in legacy_by_turn:
                    for l_idx, l_item in legacy_by_turn[tid]:
                        at_l = _epoch(l_item.get("at")) or started
                        if l_item["k"] == "text":
                            synthesized.append({
                                "kind": StreamKind.TEXT.value,
                                "agent": agent,
                                "turn": tid,
                                "at": at_l,
                                "text": redact(str(l_item.get("s") or "")),
                                "block_id": str(l_item.get("block_id") or f"{tid}:live"),
                            })
                        elif l_item["k"] == "tool":
                            synthesized.append({
                                "kind": StreamKind.TOOL_START.value,
                                "agent": agent,
                                "turn": tid,
                                "at": at_l,
                                "text": "",
                                "tool_id": str(l_item.get("tool_id") or f"legacy-tool-{l_idx}"),
                                "label": redact(str(l_item.get("s") or "")),
                                "call": redact(str(l_item.get("call") or "")),
                            })
                elif raw_out:
                    synthesized.append({
                        "kind": StreamKind.TEXT.value,
                        "agent": agent,
                        "turn": tid,
                        "at": ended,
                        "text": redact(raw_out),
                        "block_id": f"{tid}:out" if tid else "out",
                    })
                if not is_running:
                    synthesized.append({
                        "kind": StreamKind.TURN_END.value,
                        "agent": agent,
                        "turn": tid,
                        "at": ended,
                        "text": "",
                        "status": t_status,
                        "duration_ms": dur_ms,
                    })

        for idx, item in enumerate(legacy_items):
            tid = str(item.get("turn") or "")
            if tid and tid in covered_turns:
                continue
            at = _epoch(item.get("at"))
            if item["k"] == "text":
                synthesized.append({
                    "kind": StreamKind.TEXT.value,
                    "agent": agent,
                    "turn": tid,
                    "at": at,
                    "text": redact(str(item.get("s") or "")),
                    "block_id": str(item.get("block_id") or ""),
                })
            elif item["k"] == "tool":
                synthesized.append({
                    "kind": StreamKind.TOOL_START.value,
                    "agent": agent,
                    "turn": tid,
                    "at": at,
                    "text": "",
                    "tool_id": str(item.get("tool_id") or f"legacy-tool-{idx}"),
                    "label": redact(str(item.get("s") or "")),
                    "call": redact(str(item.get("call") or "")),
                })

        # A fully covered native stream also has an empty prefix. Only runs
        # without turn history need the message ledger as a last resort.
        if not synthesized and not had_round_turns and not excluded:
            fn = getattr(self.runtime, "messages", None)
            if callable(fn):
                try:
                    hist_msgs, _ = fn(limit=200, agent=agent)
                except Exception:
                    hist_msgs = []
                for m in hist_msgs:
                    if m.drop is not None or m.turn in covered_turns or m.reply_turn in covered_turns:
                        continue
                    if m.recipient == agent and (m.taken_at or m.answered_at or m.reply_turn):
                        raw_m = m.body or (self._say(to_dict(m.text)) if m.text else "")
                        clean_in, rems = _split_reminders(raw_m)
                        if not clean_in.strip():
                            continue
                        s_name, s_role = self._sender_info_for_message(st, m)
                        synthesized.append({
                            "kind": StreamKind.INPUT.value,
                            "agent": agent,
                            "turn": m.reply_turn or "",
                            "at": m.taken_at or m.created,
                            "message_id": m.id,
                            "text": redact(clean_in),
                            "reminders": rems,
                            "sender": s_name,
                            "sender_role": s_role,
                        })
                    elif m.sender == agent and m.recipient == USER and m.body.strip():
                        synthesized.append({
                            "kind": StreamKind.TEXT.value,
                            "agent": agent,
                            "turn": m.turn or m.id,
                            "at": m.created,
                            "text": redact(m.body),
                            "block_id": f"{m.turn or m.id}:out",
                        })

        for seq_num, ev in enumerate(synthesized, 1):
            ev["cursor"] = {"epoch": 0, "seq": seq_num}
        return synthesized

    @staticmethod
    def _visible_stream_slice(
        v2_events: List[Dict[str, Any]],
        state_epoch: int,
        v1_prefix: List[Dict[str, Any]],
    ) -> Tuple[int, List[Dict[str, Any]], List[Dict[str, Any]]]:
        """Build `(effective_epoch, active_v1_prefix, ordered_events)` keeping history across compactions.

        `COMPACTED` bumps `stream_epoch` in the controller so each compaction boundary starts a new
        raw epoch in `live/<agent>.jsonl`, whereas `RESET` starts a fresh conversation. Keep all events
        from the latest `status == "reset"` boundary onward (or from epoch 0 when none exists) and
        expose them under a single monotonic `effective_epoch` so compacting never clears the UI feed.
        """
        if not v2_events:
            active_v1 = list(v1_prefix) if state_epoch == 0 else []
            return state_epoch, active_v1, active_v1

        max_ev_epoch = max(e["cursor"]["epoch"] for e in v2_events)
        max_epoch = max(state_epoch, max_ev_epoch)
        reset_epochs = [
            e["cursor"]["epoch"]
            for e in v2_events
            if e.get("kind") == "boundary"
            and e.get("status") == "reset"
            and e["cursor"]["epoch"] <= max_epoch
        ]
        effective_epoch = max(reset_epochs) if reset_epochs else 0
        active_v1 = list(v1_prefix) if effective_epoch == 0 else []
        shift = len(active_v1)

        visible = [
            e for e in v2_events
            if effective_epoch <= e["cursor"]["epoch"] <= max_epoch
        ]
        visible.sort(key=lambda e: (e["cursor"]["epoch"], e["cursor"]["seq"]))

        spans_multiple = any(e["cursor"]["epoch"] != effective_epoch for e in visible)
        if spans_multiple:
            mapped = [
                {**e, "cursor": {"epoch": effective_epoch, "seq": shift + idx}}
                for idx, e in enumerate(visible, 1)
            ]
        elif shift:
            mapped = [
                {**e, "cursor": {"epoch": effective_epoch, "seq": shift + e["cursor"]["seq"]}}
                for e in visible
            ]
        else:
            mapped = visible

        return effective_epoch, active_v1, (active_v1 + mapped if active_v1 else mapped)

    # -- v2 StreamEvent reading & deterministic v1-to-v2 synthesis
    def stream_events(self, agent: str) -> Tuple[int, List[Dict[str, Any]]]:
        """Return `(current_epoch, events_for_current_epoch)` for `agent`.
        Reads native v2 `StreamEvent` lines from `<run_dir>/live/<agent>.jsonl` incrementally
        (O(delta) on append, O(1) on unchanged stat). For migrated v1 runs still on `epoch == 0`,
        prepends deterministically synthesized historical turns from `rounds/r*` and uncovered
        legacy `live/<agent>.jsonl` lines so pre-upgrade history remains intact even after v2
        begins appending native `StreamEvent`s."""
        if not _NAME.match(agent or ""):
            return 0, []
        st = self.dashboard_state()
        agent_pub = (st.get("agents") or {}).get(agent) or {}
        state_epoch = int(agent_pub.get("stream_epoch") or 0)

        live_path = self.run_dir / "live" / f"{agent}.jsonl"
        try:
            lst = live_path.stat()
            live_sig: Tuple[int, int, int] = (lst.st_ino, lst.st_size, lst.st_mtime_ns)
        except OSError:
            live_sig = (0, 0, 0)

        with self._lock:
            entry = self._stream_cache.get(agent)

        if entry is not None and entry.get("mode") == "v2":
            c_ino, c_size, c_mtime = entry["live_sig"]
            if live_sig == (c_ino, c_size, c_mtime):
                if entry["state_epoch"] == state_epoch:
                    return entry["epoch"], entry["epoch_events"]
                current_epoch, v1_prefix, epoch_events = self._visible_stream_slice(
                    entry["v2_events"], state_epoch, entry["v1_prefix"]
                )
                with self._lock:
                    entry["state_epoch"] = state_epoch
                    entry["epoch"] = current_epoch
                    entry["epoch_events"] = epoch_events
                return current_epoch, epoch_events
            if live_sig[0] == c_ino and live_sig[0] != 0 and live_sig[1] > c_size:
                # Append-only fast path: parse only newly written complete lines.
                appended: List[Dict[str, Any]] = []
                new_offset = entry["offset"]
                try:
                    with live_path.open("rb") as fh:
                        fh.seek(new_offset)
                        while True:
                            pos = fh.tell()
                            raw = fh.readline()
                            if not raw or not raw.endswith(b"\n"):
                                fh.seek(pos)
                                break
                            new_offset = fh.tell()
                            line = raw.decode("utf-8", errors="replace")
                            ev = _v2_stream_item(line, default_agent=agent)
                            if ev is not None:
                                appended.append(self._enrich_input_event(ev, st))
                except OSError:
                    appended = []
                if appended:
                    v2_events = list(entry["v2_events"])
                    v2_events.extend(appended)
                    max_ev_epoch = max(entry["max_ev_epoch"], *(e["cursor"]["epoch"] for e in appended))
                    current_epoch, v1_prefix, epoch_events = self._visible_stream_slice(
                        v2_events, state_epoch, entry["v1_prefix"]
                    )
                    with self._lock:
                        self._stream_cache[agent] = {
                            "mode": "v2",
                            "live_sig": live_sig,
                            "offset": new_offset,
                            "state_epoch": state_epoch,
                            "max_ev_epoch": max_ev_epoch,
                            "epoch": current_epoch,
                            "v1_prefix": entry["v1_prefix"],
                            "v2_events": v2_events,
                            "epoch_events": epoch_events,
                        }
                    return current_epoch, epoch_events

        # Full read / synthesis path
        v2_events: List[Dict[str, Any]] = []
        legacy_items: List[Dict[str, Any]] = []
        offset = 0
        if live_sig[0] != 0:
            try:
                with live_path.open("rb") as fh:
                    while True:
                        pos = fh.tell()
                        raw = fh.readline()
                        if not raw or not raw.endswith(b"\n"):
                            fh.seek(pos)
                            break
                        offset = fh.tell()
                        line = raw.decode("utf-8", errors="replace")
                        ev = _v2_stream_item(line, default_agent=agent)
                        if ev is not None:
                            v2_events.append(self._enrich_input_event(ev, st))
                        else:
                            leg = _live_item(line)
                            if leg is not None:
                                legacy_items.append(leg)
            except OSError:
                pass

        if v2_events:
            max_ev_epoch = max(e["cursor"]["epoch"] for e in v2_events)
            epoch_zero_turns = {
                str(e.get("turn") or "")
                for e in v2_events
                if e["cursor"]["epoch"] == 0 and e.get("turn")
            }
            v1_prefix = self._synthesize_v1_prefix(agent, legacy_items, exclude_turns=epoch_zero_turns, state=st)
            current_epoch, active_v1, epoch_events = self._visible_stream_slice(
                v2_events, state_epoch, v1_prefix
            )
            with self._lock:
                self._stream_cache[agent] = {
                    "mode": "v2",
                    "live_sig": live_sig,
                    "offset": offset,
                    "state_epoch": state_epoch,
                    "max_ev_epoch": max_ev_epoch,
                    "epoch": current_epoch,
                    "v1_prefix": v1_prefix,
                    "v2_events": v2_events,
                    "epoch_events": epoch_events,
                }
            return current_epoch, epoch_events

        rounds_dir = self.run_dir / "rounds"
        rounds_sig: Tuple[Any, ...] = ()
        if rounds_dir.is_dir():
            try:
                rdirs = sorted(p for p in rounds_dir.glob("r*") if p.is_dir())
                last_turns_mtime = 0
                if rdirs:
                    tj = rdirs[-1] / "turns.jsonl"
                    last_turns_mtime = tj.stat().st_mtime_ns if tj.is_file() else rdirs[-1].stat().st_mtime_ns
                rounds_sig = (
                    rounds_dir.stat().st_mtime_ns,
                    len(rdirs),
                    last_turns_mtime,
                    str(st.get("message_version") or ""),
                )
            except OSError:
                rounds_sig = ()
        else:
            rounds_sig = (str(st.get("message_version") or ""),)
        if (
            entry is not None
            and entry.get("mode") == "v1"
            and entry.get("live_sig") == live_sig
            and entry.get("rounds_sig") == rounds_sig
            and entry.get("state_epoch") == state_epoch
        ):
            return entry["epoch"], entry["epoch_events"]

        synthesized = self._synthesize_v1_prefix(agent, legacy_items, state=st)
        if state_epoch != 0:
            for ev in synthesized:
                ev["cursor"] = {"epoch": state_epoch, "seq": ev["cursor"]["seq"]}
        with self._lock:
            self._stream_cache[agent] = {
                "mode": "v1",
                "live_sig": live_sig,
                "rounds_sig": rounds_sig,
                "state_epoch": state_epoch,
                "epoch": state_epoch,
                "epoch_events": synthesized,
            }
        return state_epoch, synthesized

    def agent_working(self, agent: str, st: Optional[Dict[str, Any]] = None) -> bool:
        data = st if st is not None else self.dashboard_state()
        a = (data.get("agents") or {}).get(agent) or {}
        if a.get("status") == AgentStatus.WRITING.value:
            return True
        t = (data.get("turns") or {}).get(agent) or {}
        return t.get("status") == "running"

    def status_events(self, st: Optional[Dict[str, Any]] = None) -> Dict[str, Dict[str, Any]]:
        """Build lightweight per-agent `AgentSessionStatusEvent` payloads for background WebSocket diffs."""
        data = st if st is not None else self.dashboard_state()
        now = float(data.get("now") or time.time())
        agents = data.get("agents") or {}
        turns = data.get("turns") or {}
        inbox_by_agent = data.get("inbox_by_agent") or {}
        open_q_agents: Set[str] = set()
        for g in (data.get("gates") or {}).values():
            if not isinstance(g, dict):
                continue
            if (g.get("kind") == GateKind.QUESTION.value and not g.get("closed")
                    and not g.get("resolution") and g.get("answerer") != "manager"):
                if g.get("agent"):
                    open_q_agents.add(str(g["agent"]))

        out: Dict[str, Dict[str, Any]] = {}
        for aid, a in agents.items():
            if not isinstance(a, dict):
                continue
            status = str(a.get("status") or "idle")
            tools = a.get("tools") or []
            active_tool = str(tools[-1]) if tools else ""
            jobs = a.get("jobs") or []
            job_id = str(jobs[0]) if jobs else ""
            writing_since = float(a.get("writing_since") or 0.0)
            elapsed = int(max(0.0, now - writing_since)) if (status == "writing" and writing_since > 0) else 0
            role_str = str(a.get("role") or "").lower()
            unread = len(inbox_by_agent.get(aid) or ()) if role_str in ("manager", "fixer", "advisor") else 0
            t = turns.get(aid) or {}
            reply = t.get("reply") if isinstance(t, dict) else None
            split_summary = reply.get("split_summary") if isinstance(reply, dict) else None
            ev: Dict[str, Any] = {
                "agent": aid,
                "status": status,
                "active_tool": active_tool,
                "job_id": job_id,
                "elapsed": elapsed,
                "unread": unread,
                "pending_question": aid in open_q_agents,
            }
            if isinstance(split_summary, dict) and (split_summary.get("phrase") or split_summary.get("sentence")):
                ev["summary"] = {
                    "phrase": str(split_summary.get("phrase") or ""),
                    "sentence": str(split_summary.get("sentence") or ""),
                }
            out[aid] = ev
        return out

    # -- messages (legacy & v2 Message Log)
    def side_chat(self, agent: str, limit: str = "", opening: str = "") -> Tuple[int, Dict[str, Any]]:
        if Path(agent).name != agent or agent not in self.dashboard_state().get("agents", {}):
            return 404, {"error": "Unknown agent"}
        directory = self.run_dir / "side-chats" / agent
        empty = {"messages": [], "status": "", "more": False}
        receipt = read_reply(self.run_dir, opening) if opening else None
        if opening and receipt is None:  # A standalone viewer queued the open on disk.
            return 200, {**empty, "status": "Opening…"}
        if not (directory / "state.json").is_file():
            return 200, {**empty, "closed": True}
        with self._lock:
            if agent not in self._side_views:
                self._side_views[agent] = Viewer(directory)
            view = self._side_views[agent]
        snap = view.snapshot()
        a = snap.agents.get(agent)
        if not a or opening and snap.run.id != receipt.get("branch"):
            return 200, {**empty, "closed": True}
        try:
            count = max(1, int(limit or MESSAGE_PAGE))
        except ValueError:
            count = MESSAGE_PAGE
        messages, more = view.messages(limit=count)
        if view.snapshot().run.id != snap.run.id:
            return 200, {**empty, "closed": True}
        rows = [{"sender": m.sender, "body": m.body, "id": m.id} for m in messages if m.body]
        return 200, {"messages": rows, "more": more, "status": a.failed_why or str(a.status)}

    def messages(self, q: Dict[str, List[str]]) -> Dict[str, Any]:
        """Paged messages with full input + turn output lookup, multi-agent filter, and timeline metadata."""
        def one(k: str, default: str = "") -> str:
            return (q.get(k) or [default])[0]
        try:
            before = int(one("before") or 0)
            limit = max(1, min(int(one("limit") or MESSAGE_PAGE), 500))
        except ValueError:
            before, limit = 0, MESSAGE_PAGE
        search = one("q")

        # Multi-agent filter: accept `?agents=a,b` and/or comma-separated `?agent=a,b`.
        raw_agent_tokens: List[str] = []
        for raw_list in (q.get("agents") or []) + (q.get("agent") or []):
            for tok in str(raw_list).split(","):
                t = tok.strip()
                if t and t not in raw_agent_tokens:
                    raw_agent_tokens.append(t)
        agent_set: Set[str] = set(raw_agent_tokens)
        single_agent = raw_agent_tokens[0] if len(raw_agent_tokens) == 1 else ""

        # Single-message full lookup by `?seq=<int>` (with optional `&full=1`).
        seq_raw = one("seq").strip()
        if seq_raw:
            try:
                target_seq = int(seq_raw)
            except ValueError:
                return {"messages": [], "message": None, "more": False}
            found: Optional[Message] = None
            cursor = target_seq + 1
            while found is None:
                batch, more = self.runtime.messages(before=cursor, limit=200, q="", agent="")
                if not batch:
                    break
                for m in batch:
                    if m.seq == target_seq:
                        found = m
                        break
                next_cursor = min(m.seq for m in batch)
                if found is not None or not more or next_cursor <= 0 or next_cursor >= cursor or next_cursor < target_seq:
                    break
                cursor = next_cursor
            if found is None:
                return {"messages": [], "message": None, "more": False}
            row = self._message_row(found)
            return {"messages": [row], "message": row, "more": False}

        talk = one("talk")
        if talk:
            agents = self.dashboard_state().get("agents", {})
            manager = agents.get(talk, {}).get("role") == "manager"
            query_agent = "user" if manager else talk
            rows, more = [], True
            cursor = before
            while more and len(rows) <= limit:
                batch, more = self.runtime.messages(before=cursor, limit=5000, agent=query_agent)
                if not batch:
                    break
                rows.extend(sorted((m for m in batch if
                                    (m.sender == "user" and m.recipient == talk) or
                                    (m.recipient == "user" and (m.sender == talk or (manager and m.sender == "orch")))),
                                   key=lambda m: -m.seq))
                cursor = min(m.seq for m in batch)
            return {"messages": [self._message_row(m) for m in reversed(rows[:limit])], "more": len(rows) > limit}

        if one("timeline") != "1":
            if len(agent_set) > 1:
                matched: List[Message] = []
                cursor = before
                more = True
                while more and len(matched) <= limit:
                    batch, more = self.runtime.messages(before=cursor, limit=500, q=search, agent="")
                    if not batch:
                        break
                    for m in reversed(batch):
                        if m.sender in agent_set or m.recipient in agent_set:
                            matched.append(m)
                            if len(matched) > limit:
                                break
                    next_cursor = min(m.seq for m in batch)
                    if next_cursor <= 0 or (cursor and next_cursor >= cursor):
                        break
                    cursor = next_cursor
                page = list(reversed(matched[:limit]))
                return {"messages": [self._message_row(m) for m in page], "more": len(matched) > limit}
            rows, more = self.runtime.messages(before=before, limit=limit, q=search, agent=single_agent)
            return {"messages": [self._message_row(m) for m in rows], "more": more}

        supported = {"you", "critic", "workers", "monitor"}
        levels = set(one("levels", "you,critic,workers,monitor").split(",")) & supported
        notes = one("notes") != "0"
        discussions = one("discussions") != "0"
        hidden = {x for x in one("off").split(",") if x}
        roles = {aid: a.get("role", "") for aid, a in (self.dashboard_state().get("agents") or {}).items()}
        matches = []
        cursor = 0
        while levels:
            batch, more = self.runtime.messages(before=cursor, limit=5000, q=search, agent=single_agent)
            for m in batch:
                if len(agent_set) > 1 and m.sender not in agent_set and m.recipient not in agent_set:
                    continue
                if _message_level(m, roles) not in levels or _owner(m) in hidden:
                    continue
                if not notes and _orch_note(m) and not (m.key == "monitor_check" and m.reply_turn
                        and self._turn_summary(m.reply_turn).get("monitor_output")):
                    continue
                summary = self._turn_summary(m.turn) if m.turn else {}
                if not discussions:
                    if summary.get("draft") or m.drop == "draft_ended":
                        continue
                    if m.sender == "user" and m.key is None:
                        in_discussion = m.discussion_chat
                        if in_discussion is None and m.reply_turn:
                            in_discussion = self._turn_summary(m.reply_turn).get("draft")
                        if in_discussion:
                            continue
                activity = self._activity_time(m, summary, discussions)
                matches.append((activity, m.seq, m, summary))
            if not batch or not more:
                break
            next_cursor = min(m.seq for m in batch)
            if next_cursor <= 0 or (cursor and next_cursor >= cursor):
                break
            cursor = next_cursor

        matches.sort(key=lambda item: item[:2])
        if before:
            end = next((i for i, item in enumerate(matches) if item[1] == before), 0)
            matches = matches[:end]
        rows = []
        for activity, _, m, summary in matches[-limit:]:
            row = self._message_row(m)
            row["activity_at"] = activity
            if _orch_note(m):
                row["orch_note"] = True
            if summary:
                row["written_by"] = {k: summary[k] for k in ("model", "input_chars", "output_chars")}
                row["ended"] = summary.get("ended", 0)
            if m.reply_turn and roles.get(m.recipient) in ("critic", "fixer", "advisor"):
                reply = self._turn_summary(m.reply_turn)
                if reply.get("silent_only"):
                    row["silent_reply"] = reply
            if m.key == "monitor_check" and m.reply_turn:
                reply = self._turn_summary(m.reply_turn)
                if reply.get("monitor_output"):
                    row["monitor_reply"] = reply["monitor_output"]
            rows.append(row)
        return {"messages": rows, "more": len(matches) > limit, "remaining": len(matches) - len(rows)}

    def _read_regular_text(self, path: Path, max_bytes: int = MAX_FILE) -> str:
        try:
            st = os.stat(path)
            if not stat.S_ISREG(st.st_mode) or st.st_size > max_bytes:
                return ""
            return path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return ""

    def _resolve_turn_detail(self, tid: str) -> Dict[str, Any]:
        """Resolve `(turn_output, turn_status, turn_duration_ms)` for a reply_turn id safely."""
        out_text = ""
        status_str = ""
        duration_ms: Optional[int] = None
        output_file = ""
        rec_seq: Optional[int] = None
        rec_agent = ""
        round_hint = tid.partition("-")[0] if "-" in tid else ""

        def _find_turn_in_map(tmap: Any) -> Any:
            if not isinstance(tmap, Mapping):
                return None
            hit = tmap.get(tid)
            if hit is not None:
                return hit
            for v in tmap.values():
                if isinstance(v, Mapping):
                    if str(v.get("id") or "") == tid or str(v.get("turn_id") or "") == tid:
                        return v
                elif str(getattr(v, "id", "") or "") == tid:
                    return v
            return None

        # 1. Check live runtime snapshot turns (keyed by agent ID or turn ID) and kept turns first.
        try:
            snap = self._live_snapshot()
            t = _find_turn_in_map(getattr(snap, "turns", None))
            if t is None:
                for kept_candidate in (
                    getattr(getattr(self.runtime, "state", None), "kept", None),
                    getattr(getattr(getattr(self.runtime, "store", None), "state", None), "kept", None),
                    getattr(getattr(getattr(self.runtime, "_store", None), "state", None), "kept", None),
                ):
                    t = _find_turn_in_map(kept_candidate)
                    if t is not None:
                        break
            if t is not None:
                if isinstance(t, Mapping):
                    out_text = str(t.get("output") or t.get("text") or "")
                    status_str = str(t.get("status") or "")
                    output_file = str(t.get("output_file") or "")
                    if t.get("duration_ms") is not None:
                        duration_ms = int(t["duration_ms"])
                    elif t.get("duration_s") is not None:
                        duration_ms = int(round(float(t["duration_s"]) * 1000))
                    else:
                        started = float(t.get("started") or 0.0)
                        ended = float(t.get("ended") or 0.0)
                        if started > 0 and ended >= started:
                            duration_ms = int(round((ended - started) * 1000))
                else:
                    out_text = str(getattr(t, "output", "") or getattr(t, "text", "") or "")
                    st_val = getattr(t, "status", "")
                    status_str = str(getattr(st_val, "value", st_val) or "")
                    output_file = str(getattr(t, "output_file", "") or "")
                    dms = getattr(t, "duration_ms", None)
                    if dms is not None:
                        duration_ms = int(dms)
                    else:
                        started = float(getattr(t, "started", 0.0) or 0.0)
                        ended = float(getattr(t, "ended", 0.0) or 0.0)
                        if started > 0 and ended >= started:
                            duration_ms = int(round((ended - started) * 1000))
        except Exception:
            pass

        # 2. Fallback / supplement from `<run_dir>/rounds/*/turns.jsonl` (FIFO/pipe guarded).
        rounds_dir = self.run_dir / "rounds"
        found_rdir: Optional[Path] = None
        if (not out_text or not status_str or duration_ms is None) and rounds_dir.is_dir():
            candidates: List[Path] = []
            if round_hint and _NAME.fullmatch(round_hint):
                hint_dir = rounds_dir / round_hint
                if hint_dir.is_dir():
                    candidates.append(hint_dir)
            try:
                for entry in sorted(os.scandir(rounds_dir), key=lambda e: e.name):
                    if entry.is_dir(follow_symlinks=False):
                        p = Path(entry.path)
                        if p not in candidates:
                            candidates.append(p)
            except OSError:
                pass
            for rdir in candidates:
                tj = rdir / "turns.jsonl"
                try:
                    if not stat.S_ISREG(os.stat(tj).st_mode):
                        continue
                except OSError:
                    continue
                matched_rec: Optional[Dict[str, Any]] = None
                try:
                    with tj.open("rb") as fh:
                        for raw in fh:
                            if not raw.endswith(b"\n"):
                                break
                            try:
                                rec = json.loads(raw)
                            except ValueError:
                                continue
                            if isinstance(rec, dict) and (
                                str(rec.get("turn_id") or "") == tid or str(rec.get("id") or "") == tid
                            ):
                                matched_rec = rec
                except OSError:
                    continue
                if matched_rec is not None:
                    found_rdir = rdir
                    if not out_text:
                        out_text = str(matched_rec.get("output") or matched_rec.get("text") or "")
                    if not status_str:
                        status_str = str(matched_rec.get("status") or "")
                    if not output_file:
                        output_file = str(matched_rec.get("output_file") or "")
                    if matched_rec.get("seq") is not None:
                        try:
                            rec_seq = int(matched_rec["seq"])
                        except (TypeError, ValueError):
                            pass
                    if not rec_agent:
                        rec_agent = str(matched_rec.get("agent") or "")
                    if duration_ms is None:
                        if matched_rec.get("duration_ms") is not None:
                            try:
                                duration_ms = int(matched_rec["duration_ms"])
                            except (TypeError, ValueError):
                                pass
                        elif matched_rec.get("duration_s") is not None:
                            try:
                                duration_ms = int(round(float(matched_rec["duration_s"]) * 1000))
                            except (TypeError, ValueError):
                                pass
                    break

        # 3. If output is stored in `<run_dir>/rounds/<round>/<output_file>` or `t{seq:02d}-{agent}.output.md`, read safely.
        if not out_text:
            cand_names: List[str] = []
            if output_file:
                cand_names.extend([output_file] if output_file.endswith(".md") else [output_file, f"{output_file}.md"])
            if rec_seq is not None and rec_agent:
                cand_names.append(f"t{rec_seq:02d}-{rec_agent}.output.md")
            if "-" in tid:
                tail = tid.partition("-")[2]
                if tail:
                    cand_names.append(f"{tail}.output.md")
            if cand_names:
                rd_res = self.run_dir.resolve()
                search_bases: List[Path] = []
                if found_rdir is not None:
                    search_bases.append(found_rdir)
                if round_hint and _NAME.fullmatch(round_hint):
                    hint_base = rounds_dir / round_hint
                    if hint_base not in search_bases:
                        search_bases.append(hint_base)
                search_bases.append(self.run_dir)
                seen_names = list(dict.fromkeys(cand_names))
                for base in search_bases:
                    for cname in seen_names:
                        cp = Path(cname) if os.path.isabs(cname) else (base / cname)
                        try:
                            cres = cp.resolve()
                        except OSError:
                            continue
                        if not _is_inside(cres, rd_res):
                            continue
                        text = self._read_regular_text(cres)
                        if text:
                            out_text = text
                            break
                    if out_text:
                        break

        return {
            "turn_output": out_text,
            "turn_status": status_str,
            "turn_duration_ms": duration_ms,
        }

    def _message_row(self, m: Message) -> Dict[str, Any]:
        d = to_dict(m)
        d.pop("rendered", None)
        row = self.shown(d)
        row["full_input"] = m.rendered or m.body
        row["skills"] = list(m.skills)
        row["reply_turn"] = m.reply_turn or ""
        row["delivery_target"] = str(getattr(m, "delivery_target", "") or "")
        if m.reply_turn:
            detail = self._resolve_turn_detail(m.reply_turn)
            row["turn_output"] = detail["turn_output"]
            row["turn_status"] = detail["turn_status"]
            row["turn_duration_ms"] = detail["turn_duration_ms"]
        else:
            row["turn_output"] = ""
            row["turn_status"] = ""
            row["turn_duration_ms"] = None
        return row

    def _activity_time(self, m: Message, summary: Dict[str, Any], discussions: bool = True) -> float:
        reply = self._turn_summary(m.reply_turn) if m.reply_turn else {}
        reply_end = reply.get("ended", 0) if discussions or not reply.get("draft") else 0
        return max(m.created, m.sent_at, m.delivered_at, m.taken_at, m.answered_at,
                   summary.get("ended", 0), reply_end)

    def _turn_summary(self, tid: str) -> Dict[str, Any]:
        if tid in self._finished_turns:
            return self._finished_turns[tid]
        match = re.fullmatch(r"(r[0-9]+)-(t[0-9]+-[A-Za-z0-9_-]+)", tid)
        if not match:
            return {}
        folder, _name = match.groups()
        t = next((t for t in read_turns(self.run_dir / "rounds" / folder) if t.get("turn_id") == tid), {})
        summary = {"model": t.get("model") or "", "input_chars": len(t.get("input") or ""),
                   "output_chars": len(t.get("output") or ""), "ended": _epoch(t.get("ended_at")),
                   "draft": bool(t.get("draft")),
                   "silent_only": bool(re.fullmatch(r"<silent\s*/>", (t.get("output") or "").strip()))}
        if summary["ended"]:
            if t.get("role") == "monitor" and t.get("output"):
                summary["monitor_output"] = t["output"]
            self._finished_turns[tid] = summary
        return summary

    def message(self, mid: str) -> Optional[Dict[str, Any]]:
        """One full message, with `rendered`: runtime.message(id); None if the engine does not know it."""
        try:
            m = self.runtime.message(mid)
        except Exception:
            return None
        return self.shown(to_dict(m)) if m is not None else None

    # -- files of the run (legacy endpoints)
    def turn(self, tid: str, run: str = "") -> Dict[str, Any]:
        rd = self._run_folder(run) if run else self.run_dir
        if not rd:
            return {"error": "not found"}
        rounds = rd / "rounds"
        mine = rounds / tid.partition("-")[0]
        folders = [mine] + [p for p in sorted(rounds.glob("r*")) if p != mine] if rounds.is_dir() else []
        for rdir in folders:
            for t in read_turns(rdir):
                if t.get("turn_id") == tid:
                    out = {k: t.get(k) for k in ("turn_id", "agent", "purpose", "status", "input", "output",
                                                 "system_prompt", "stderr", "session_id", "duration_s", "ended_at",
                                                 "model", "draft")}
                    out["stderr"] = redact(str(out["stderr"] or ""))
                    return out
        return {"error": "not found"}

    def live(self, agent: str, start: int, tail: int = 0, before: Optional[int] = None) -> Dict[str, Any]:
        """Lines from index `start` on of live/<agent>.jsonl, each with its index `n`."""
        if not _NAME.match(agent):
            return {"items": [], "next": start}
        path = self.run_dir / "live" / f"{agent}.jsonl"
        if tail:
            st = self.dashboard_state()
            has_v2_or_rounds = bool(st.get("file_backed")) or (self.run_dir / "rounds").is_dir()
            last = deque(maxlen=min(LIVE_PAGE, tail))
            total, nxt = 0, 0
            saw_v2_line = False
            if not has_v2_or_rounds:
                try:
                    with path.open("rb") as fh:
                        for i, raw in enumerate(fh):
                            if (before is not None and i >= before) or not raw.endswith(b"\n"):
                                break
                            nxt = i + 1
                            decoded = raw.decode("utf-8", "replace")
                            item = _live_item(decoded)
                            if item:
                                total += 1
                                last.append({"n": i, **item})
                            elif _v2_stream_item(decoded, default_agent=agent) is not None:
                                saw_v2_line = True
                                break
                except OSError:
                    pass
                if not saw_v2_line and (total > 0 or agent not in (st.get("agents") or {})):
                    return {"items": list(last), "next": nxt, "more": total > len(last)}

            epoch, events = self.stream_events(agent)
            end_idx = len(events) if before is None else max(0, min(len(events), before))
            page_cap = min(LIVE_PAGE, tail)
            start_idx = max(0, end_idx - page_cap)
            page_items = [
                {"n": idx, **_apply_viewport_limits(events[idx], mobile=False)}
                for idx in range(start_idx, end_idx)
            ]
            covered_mids = {str(e.get("message_id") or "") for e in events if e.get("message_id")}
            pending_inputs = self._pending_input_events(agent, st, covered_mids) if before is None else []
            out: Dict[str, Any] = {
                "items": page_items,
                "next": end_idx,
                "more": start_idx > 0,
                "epoch": epoch,
            }
            if pending_inputs:
                out["pending_inputs"] = pending_inputs
            return out
        items, nxt, short = _live_lines(path, start, default_agent=agent)
        if short:
            items, nxt, _ = _live_lines(path, 0, default_agent=agent)
            return {"items": items, "next": nxt, "reset": True}
        return {"items": items, "next": nxt}

    def text_file(self, path: str) -> Dict[str, Any]:
        text = _read(Path(path)) if path else ""
        return {"text": text, "digest": text_digest(text), "path": path}

    def golden(self) -> Dict[str, Any]:
        """The golden board; a relative path is taken from the run's workspace, as the store does."""
        st = self.dashboard_state()
        p = str((st.get("golden") or {}).get("path") or "")
        ws = str((st.get("run") or {}).get("workspace") or "")
        return self.text_file(str(Path(ws, p)) if p else "")

    def checklist(self, milestone: str) -> Dict[str, Any]:
        """The critic's checklist of one milestone, done ones too: its steps and items as read from the file now."""
        st = self.dashboard_state()
        ms = next((m for m in st.get("milestones") or [] if m.get("id") == milestone), None)
        if ms is None:
            return {"error": "not found"}
        p = str(ms.get("checklist_path") or "")
        if not p:
            return {"path": "", "steps": [], "complete": False, "error": "none"}
        f = Path(p) if Path(p).is_absolute() else Path(str((st.get("run") or {}).get("workspace") or ""), p)
        text = _read(f) if f.is_file() else None
        return to_dict(read_checklist(p, text))

    def audit_notes(self) -> Dict[str, Any]:
        """The file run.audit_notes_path names (the one the auditor reads); nothing if the run names none."""
        p = str((self.dashboard_state().get("run") or {}).get("audit_notes_path") or "")
        return self.text_file(p) if p else {"text": "", "digest": "", "path": ""}

    def audit(self, record: str = "", history: bool = False) -> Dict[str, Any]:
        """Read one audit reply, with an index so older replies can be opened on demand."""
        files = sorted((self.run_dir / "audits").glob("*.md"), reverse=True)
        selected = next((p for p in files if p.stem == record), None) if record else (files[0] if files else None)
        if record and selected is None:
            return {"error": "not found"}
        text = _read(selected) if selected else ""
        reply = text.split("## Reply\n\n", 1)[1] if "## Reply\n\n" in text else ""
        reply = re.split(r"\n## stderr\n", reply, 1)[0].strip()
        running = bool((self.dashboard_state().get("run") or {}).get("audit_running"))
        result: Dict[str, Any] = {"report": redact(reply)[:60000], "running": running}
        if history and not record:
            records = []
            for p in files:
                try:
                    records.append({"id": p.stem, "at": p.stat().st_mtime})
                except OSError:
                    continue
            result["records"] = records
        return result

    # -- runs (UI-6)
    def runs(self) -> Dict[str, Any]:
        out = []
        for key, rd in self._run_folders().items():
            st = read_json(rd / "state.json", {}) or {}
            out.append({"id": key, "project": key.split("/")[0], "status": str(st.get("status") or ""),
                        "old": "runtime" not in st, "started": _epoch(st.get("started_at"))})
        return {"runs": sorted(out, key=lambda r: -r["started"])}

    def run(self, key: str, limit: int = 0, before: int = 0) -> Dict[str, Any]:
        rd = self._run_folder(key)
        if rd is None:
            return {"error": "not found"}
        st = read_json(rd / "state.json", {}) or {}
        old = "runtime" not in st
        try:
            snap = _old_snapshot(rd, st) if old else from_dict(Snapshot, st["runtime"]["snap"])
            archive = Board(self.runtime, rd)
            remaining = 0
            if limit:
                def order(m):
                    summary = archive._turn_summary(m.turn) if m.turn else {}
                    return archive._activity_time(m, summary), m.seq
                items = sorted(snap.messages.values(), key=order)
                if before:
                    end = next((i for i, m in enumerate(items) if m.seq == before), 0)
                    items = items[:end]
                remaining = max(0, len(items) - limit)
                d = {} if before else public_state(snap, dashboard=True)
                d["messages"] = {m.id: archive._message_row(m) for m in items[-limit:]}
            else:
                d = public_state(snap)
            for m in d.get("messages", {}).values():
                summary = {}
                if m.get("turn"):
                    summary = archive._turn_summary(m["turn"])
                    m["ended"] = summary.get("ended", 0)
                m["activity_at"] = archive._activity_time(snap.messages[m["id"]], summary)
        except (ValueError, TypeError, KeyError, AttributeError):
            return {"error": "unreadable run"}
        return {**self.shown(d), "old": old, "rev": 0, "remaining": remaining}

    def _run_folders(self) -> Dict[str, Path]:
        found = {}
        if not self.runs_root or not self.runs_root.is_dir():
            return found
        try:
            with os.scandir(self.runs_root) as mon_entries:
                for mon in sorted(mon_entries, key=lambda e: e.name):
                    if mon.is_symlink() or not mon.is_dir(follow_symlinks=False):
                        continue
                    try:
                        with os.scandir(mon.path) as run_entries:
                            for run in sorted(run_entries, key=lambda e: e.name):
                                if run.is_symlink() or not run.is_dir(follow_symlinks=False):
                                    continue
                                sf = os.path.join(run.path, "state.json")
                                if os.path.isfile(sf):
                                    found[f"{mon.name}/{run.name}"] = Path(run.path)
                    except OSError:
                        continue
        except OSError:
            pass
        return found

    def _run_folder(self, key: str) -> Optional[Path]:
        return self._run_folders().get(key)


# ------------------------------------------------------------------------------------------------------- Viewer


class Viewer:
    """A saved run shown without its Orch (`orch serve`): read again when state.json changes, since an `orch run` may be
    writing it. A command goes into the run's commands/ folder, where the Orch that runs it (if any) takes it."""

    def __init__(self, run_dir: Path):
        self.run_dir = Path(run_dir)
        self._key: Any = None
        self._store: Any = None
        self._snap: Optional[Snapshot] = None
        self._lock = threading.Lock()

    def snapshot(self) -> Snapshot:
        from .adapters.base import SystemClock
        from .store import Store
        f = self.run_dir / "state.json"
        try:
            st = f.stat()
            key = (st.st_ino, st.st_mtime_ns, st.st_size)
        except OSError:
            key = None
        with self._lock:
            if self._snap is None or key != self._key:
                st = read_json(f, {}) or {}
                if "runtime" in st:
                    self._store = Store(self.run_dir, SystemClock(), readonly=True, read_checklist=read_checklist,
                                        read_board=read_board)
                    self._snap = self._store.snapshot()
                else:
                    self._store, self._snap = None, _old_snapshot(self.run_dir, st)
                self._key = key
            return self._snap

    def dashboard_state(self) -> Dict[str, Any]:
        return self.state(dashboard=True)

    def state(self, *, dashboard: bool = False) -> Dict[str, Any]:
        snap = self.snapshot()
        out = public_state(snap, dashboard=dashboard)
        if not out.get("catalog") and snap.run.workspace:
            out["catalog"] = to_dict(self.catalog(Path(snap.run.workspace)))
        out["viewer"] = {"orch_running": self.orch_running()}
        out["update"] = _update_info(self.run_dir)
        return out

    def catalog(self, workspace: Path) -> List[Any]:
        """A run saved before Orch kept its model list: the models of the project's settings file now."""
        import yaml
        from .models import catalog
        try:
            settings = yaml.safe_load((workspace / ".orch" / "settings.yaml").read_text(encoding="utf-8")) or {}
            return catalog({"models": settings.get("models")}, {}) if isinstance(settings, dict) else []
        except Exception:
            return []

    def orch_running(self) -> bool:
        """Whether an Orch holds this run: the pid its run lock names is alive."""
        info = read_json(self.run_dir / "locks" / "run.lock", {}) or {}
        try:
            pid = int(info.get("pid") or 0)
        except (TypeError, ValueError):
            return False
        if pid <= 0:
            return False
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        except PermissionError:
            return True
        return True

    def submit(self, command: Any) -> Dict[str, Any]:
        self.snapshot()
        if self._store is None:
            return {"ok": False, "error": "an old run: it can be read, not changed"}
        if not self.orch_running():
            return {"ok": False, "shown": "No Orch is running this run, so nothing was done. To change it, start it: "
                                          "orch run <project> --resume --serve"}
        from ..cli import write_command
        write_command(self.run_dir, command)
        if isinstance(command, SideChat) and command.close:
            deadline = time.monotonic() + 20
            while time.monotonic() < deadline and self.orch_running():
                reply = read_reply(self.run_dir, command.id)
                if reply is not None:
                    return reply
                time.sleep(0.1)
            return {"ok": False, "shown": "Still waiting for Orch to confirm the side chat ended. Try Close again."}
        if isinstance(command, AssignmentAction):
            deadline = time.monotonic() + 15
            while time.monotonic() < deadline and self.orch_running():
                reply = read_reply(self.run_dir, command.id)
                if reply is not None:
                    return reply
                time.sleep(0.05)
            return {"ok": False, "error": "Timed out waiting for the project controller to update the task board."}
        return {"ok": True, "queued": True}

    def message(self, id: str) -> Optional[Message]:
        self.snapshot()
        return self._store.message(id) if self._store is not None else self._snap.messages.get(id)

    def messages(self, before: int = 0, limit: int = 50, q: str = "", agent: str = "") -> Tuple[List[Message], bool]:
        self.snapshot()
        if self._store is not None:
            return self._store.messages(before, limit, q, agent)
        ms = [m for m in sorted(self._snap.messages.values(), key=lambda m: m.seq)
              if (not before or m.seq < before) and (not q or q.lower() in m.body.lower())
              and (not agent or agent in (m.sender, m.recipient))]
        return (ms[-limit:] if limit else ms), bool(limit) and len(ms) > limit


# ------------------------------------------------------------------------------------------------------- WebSocket state


@dataclass
class _WsSub:
    agent: str
    fence: Dict[str, Any]
    viewer_id: str = ""
    shown: bool = True
    viewer_seq: int = 0
    mobile: bool = False
    limit: int = SNAPSHOT_MAX_ITEMS
    last_cursor: Optional[Tuple[int, int]] = None
    last_working: Optional[bool] = None


@dataclass(eq=False)
class _WsClient:
    ws: web.WebSocketResponse
    project_id: str = ""
    board: Optional[Board] = None
    client_id: str = ""
    subs: Dict[str, _WsSub] = field(default_factory=dict)
    last_rev: int = -1
    last_status: Dict[str, Dict[str, Any]] = field(default_factory=dict)
    watched_files: Dict[str, Tuple[bool, int, int, str]] = field(default_factory=dict)
    last_fs_seq: int = 0
    send_lock: asyncio.Lock = field(default_factory=asyncio.Lock)

    def has_sub(self, sub: _WsSub) -> bool:
        key = sub.viewer_id or "_default"
        return self.subs.get(key) is sub

    def find_sub(self, fence: Dict[str, Any], agent: str = "") -> Optional[_WsSub]:
        sub_id = fence.get("subscriptionId")
        want_agent = agent or str(fence.get("agent") or "")
        for s in list(self.subs.values()):
            if s.fence.get("subscriptionId") == sub_id and (not want_agent or s.agent == want_agent):
                return s
        return None

    async def send_json(self, payload: Dict[str, Any]) -> bool:
        if self.ws.closed:
            return False
        async with self.send_lock:
            if self.ws.closed:
                return False
            try:
                await self.ws.send_str(json.dumps(payload, ensure_ascii=False, default=str))
                return True
            except Exception:
                return False


# ------------------------------------------------------------------------------------------------------- aiohttp server


def _stat_watched_path(workspace: Optional[Path], rel_path: str) -> Tuple[bool, int, int, str]:
    """Snapshot `(exists, size, mtime_ns, digest)` for a watched workspace path."""
    if workspace is None:
        return (False, 0, 0, "")
    ws = workspace.expanduser().resolve()
    target = ws if rel_path == "" else (ws / rel_path)
    try:
        resolved = target.resolve()
        if resolved != ws and not _is_inside(resolved, ws):
            return (False, 0, 0, "")
        st = resolved.stat()
    except OSError:
        return (False, 0, 0, "")
    if resolved.is_dir():
        try:
            count = sum(1 for _ in os.scandir(resolved))
        except OSError:
            count = 0
        return (True, count, st.st_mtime_ns, "dir")
    digest = ""
    if st.st_size <= 256 * 1024:
        try:
            digest = hashlib.sha256(resolved.read_bytes()).hexdigest()[:16]
        except OSError:
            digest = ""
    return (True, st.st_size, st.st_mtime_ns, digest)


def _watched_matches(watched_key: str, changed_path: str) -> bool:
    if watched_key == "":
        return True
    if changed_path == watched_key:
        return True
    if changed_path.startswith(watched_key + "/"):
        return True
    if watched_key.startswith(changed_path + "/"):
        return True
    return False


def _strip_project_query(query_string: str) -> str:
    if not query_string:
        return ""
    pairs = [(k, v) for k, vals in parse_qs(query_string, keep_blank_values=True).items() if k != "project" for v in vals]
    return urlencode(pairs)


def _sse_live_lines(run_dir: Path, offsets: Dict[str, Any]) -> bytes:
    """New complete lines of live/*.jsonl since the last look, each as a legacy SSE `live` event."""
    first = "_" not in offsets
    offsets.setdefault("_", True)
    out = []
    for f in sorted((run_dir / "live").glob("*.jsonl")):
        try:
            size = f.stat().st_size
            if f.name not in offsets:
                offsets[f.name] = (size, None) if first else (0, 0)
            off, n = offsets[f.name]
            if size < off:
                off, n = 0, 0
            if size > off:
                with f.open("rb") as fh:
                    fh.seek(off)
                    chunk = fh.read(min(size - off, MAX_FILE))
                cut = chunk.rfind(b"\n") + 1
                if cut:
                    if n is None:
                        n = _count_lines(f, off)
                    for ln in chunk[:cut].split(b"\n")[:-1]:
                        item = _live_item(ln.decode("utf-8", "replace"))
                        if item:
                            out.append(b"event: live\ndata: " + json.dumps(
                                {"agent": f.stem, "n": n, **item}, ensure_ascii=False).encode() + b"\n\n")
                        n += 1
                off += cut
            offsets[f.name] = (off, n)
        except OSError:
            continue
    return b"".join(out)


def _security_headers() -> Dict[str, str]:
    return {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
    }


def _json_response(data: Any, status: int = 200, *, force_close: bool = False) -> web.Response:
    body = json.dumps(data, ensure_ascii=False, default=str).encode("utf-8")
    resp = web.Response(status=status, body=body, content_type="application/json", headers=_security_headers())
    if force_close:
        resp.force_close()
    return resp


def _allowed(request: web.Request, preview_host: str) -> bool:
    host = request.headers.get("Host") or ""
    if not _host_ok(host) and not (preview_host and host.lower() == preview_host):
        return False
    origin = request.headers.get("Origin")
    return not origin or urlparse(origin).netloc.lower() == host.lower()


async def _read_json_body(request: web.Request, max_bytes: int = MAX_BODY) -> Tuple[Optional[Any], Optional[web.Response]]:
    ctype = (request.headers.get("Content-Type") or "").lower()
    if not ctype.startswith("application/json"):
        return None, _json_response({"ok": False, "error": "send application/json"}, 415)
    cl_header = request.headers.get("Content-Length")
    if cl_header is not None:
        try:
            length = int(cl_header)
        except ValueError:
            return None, _json_response({"ok": False, "error": "length required"}, 411)
        if not 0 <= length <= max_bytes:
            return None, _json_response({"ok": False, "error": "too large"}, 413, force_close=True)
    try:
        raw = await request.read()
    except Exception:
        return None, _json_response({"ok": False, "error": "bad request"}, 400)
    if len(raw) > max_bytes:
        return None, _json_response({"ok": False, "error": "too large"}, 413, force_close=True)
    try:
        body = json.loads(raw or b"{}")
    except (ValueError, UnicodeDecodeError):
        return None, _json_response({"ok": False, "error": "bad json"}, 400)
    return body, None


class _RawStreamResponse(web.StreamResponse):
    """SSE StreamResponse with `Connection: close` and no chunked framing (for raw SSE readers)."""
    _length_check = False


def _build_app(
    hub: rt_hub.ProjectHub,
    preview_host: str,
    shutdown_ev: asyncio.Event,
    wake_ev: asyncio.Event,
    register_board_wake: Optional[Callable[[Board], None]] = None,
) -> web.Application:
    clients: Set[_WsClient] = set()
    active_ws: Set[web.WebSocketResponse] = set()
    broadcaster_task: List[Optional[asyncio.Task[None]]] = [None]

    def _guard(request: web.Request) -> Optional[web.Response]:
        if not _allowed(request, preview_host):
            return _json_response({"error": "forbidden"}, 403)
        return None

    def _project_id_from_request(request: web.Request) -> str:
        qp = (request.query.get("project") or "").strip()
        if qp:
            return qp
        return (request.headers.get("X-Orch-Project") or "").strip()

    def _resolve_project(request: web.Request) -> Tuple[Optional[rt_hub.ProjectSlot], Optional[web.Response]]:
        pid = _project_id_from_request(request)
        slot = hub.resolve_slot(pid)
        if slot is None and pid == "default":
            slot = hub.resolve_slot("")
        if slot is None:
            return None, _json_response({"ok": False, "error": f"Unknown project: {pid}"}, 404)
        return slot, None

    async def _proxy_http(request: web.Request, slot: rt_hub.ProjectSlot) -> web.StreamResponse:
        base = rt_hub.validate_loopback_proxy_url(slot.proxy_url, protected_ports=hub.protected_ports)
        if not base:
            return _json_response({"ok": False, "error": "Invalid proxy upstream"}, 502)
        qs = _strip_project_query(request.query_string)
        target_url = f"{base}{request.path}" + (f"?{qs}" if qs else "")
        parsed = urlparse(base)
        headers: Dict[str, str] = {"Host": parsed.netloc}
        ctype = request.headers.get("Content-Type")
        if ctype:
            headers["Content-Type"] = ctype
        body = await request.read() if request.method in ("POST", "PUT", "PATCH") else None
        timeout = ClientTimeout(total=15.0)
        try:
            async with ClientSession(timeout=timeout) as sess:
                async with sess.request(request.method, target_url, headers=headers, data=body) as up:
                    data = await up.read()
                    out_headers: Dict[str, str] = {}
                    for hk in ("Content-Type", "Cache-Control", "X-Content-Type-Options",
                               "X-Frame-Options", "Content-Security-Policy", "Referrer-Policy"):
                        hv = up.headers.get(hk)
                        if hv:
                            out_headers[hk] = hv
                    return web.Response(status=up.status, body=data, headers=out_headers)
        except Exception:
            return _json_response({"ok": False, "error": f"Upstream project server unavailable ({slot.id})"}, 502)

    async def _proxy_ws(request: web.Request, slot: rt_hub.ProjectSlot) -> web.StreamResponse:
        base = rt_hub.validate_loopback_proxy_url(slot.proxy_url, protected_ports=hub.protected_ports)
        if not base:
            return _json_response({"ok": False, "error": "Invalid proxy upstream"}, 502)
        qs = _strip_project_query(request.query_string)
        target_url = f"{base}{request.path}" + (f"?{qs}" if qs else "")
        parsed = urlparse(base)
        ws_client = web.WebSocketResponse(heartbeat=25.0, max_msg_size=MAX_WS_MESSAGE_BYTES)
        await ws_client.prepare(request)
        active_ws.add(ws_client)
        try:
            async with ClientSession() as sess:
                async with sess.ws_connect(
                    target_url,
                    headers={"Host": parsed.netloc},
                    heartbeat=25.0,
                    max_msg_size=MAX_WS_MESSAGE_BYTES,
                ) as ws_up:
                    async def c2u() -> None:
                        async for m in ws_client:
                            if m.type == WSMsgType.TEXT:
                                await ws_up.send_str(m.data)
                            elif m.type == WSMsgType.BINARY:
                                await ws_up.send_bytes(m.data)
                            elif m.type in (WSMsgType.CLOSE, WSMsgType.CLOSING, WSMsgType.CLOSED):
                                break

                    async def u2c() -> None:
                        async for m in ws_up:
                            if m.type == WSMsgType.TEXT:
                                payload_str = m.data
                                if '"fs_changed"' in payload_str:
                                    try:
                                        parsed_ev = json.loads(payload_str)
                                        if isinstance(parsed_ev, dict) and parsed_ev.get("kind") == "fs_changed":
                                            parsed_ev["project"] = slot.id
                                            payload_str = json.dumps(parsed_ev, ensure_ascii=False, default=str)
                                    except ValueError:
                                        pass
                                await ws_client.send_str(payload_str)
                            elif m.type == WSMsgType.BINARY:
                                await ws_client.send_bytes(m.data)
                            elif m.type in (WSMsgType.CLOSE, WSMsgType.CLOSING, WSMsgType.CLOSED):
                                break

                    t1 = asyncio.create_task(c2u())
                    t2 = asyncio.create_task(u2c())
                    done, pending = await asyncio.wait({t1, t2}, return_when=asyncio.FIRST_COMPLETED)
                    for p in pending:
                        p.cancel()
                        try:
                            await p
                        except BaseException:
                            pass
        except Exception:
            pass
        finally:
            active_ws.discard(ws_client)
            if not ws_client.closed:
                await ws_client.close()
        return ws_client

    async def _send_status_diffs(client: _WsClient, statuses: Dict[str, Dict[str, Any]]) -> None:
        for aid, ev in statuses.items():
            if client.last_status.get(aid) != ev:
                if await client.send_json({"kind": "status", "event": ev}):
                    client.last_status[aid] = dict(ev)

    async def _deliver_sub_initial(client: _WsClient, sub: _WsSub, cursor_in: Any) -> None:
        target_board = client.board
        if target_board is None or not sub.shown or not client.has_sub(sub):
            return
        st = target_board.dashboard_state()
        epoch, events = target_board.stream_events(sub.agent)
        working = target_board.agent_working(sub.agent, st)
        latest_seq = events[-1]["cursor"]["seq"] if events else 0
        covered_mids = {str(e.get("message_id") or "") for e in events if e.get("message_id")}
        pending_inputs = target_board._pending_input_events(sub.agent, st, covered_mids)

        req_epoch: Optional[int] = None
        req_seq: Optional[int] = None
        if isinstance(cursor_in, dict) and "epoch" in cursor_in and "seq" in cursor_in:
            try:
                req_epoch = int(cursor_in["epoch"])
                req_seq = int(cursor_in["seq"])
            except (TypeError, ValueError):
                req_epoch, req_seq = None, None

        if req_epoch is None or req_seq is None:
            clipped = [_apply_viewport_limits(e, mobile=sub.mobile) for e in events]
            selected, has_older = _fit_json_budget(clipped, sub.limit, SNAPSHOT_MAX_BYTES)
            frame_cursor = selected[-1]["cursor"] if selected else {"epoch": epoch, "seq": 0}
            frame = {
                "kind": "snapshot",
                "fence": sub.fence,
                "cursor": frame_cursor,
                "working": working,
                "hasOlder": has_older,
                "events": selected,
                **({"pendingInputs": pending_inputs} if pending_inputs else {}),
            }
        elif req_epoch != epoch or (req_seq > latest_seq and latest_seq == 0):
            clipped = [_apply_viewport_limits(e, mobile=sub.mobile) for e in events]
            selected, has_older = _fit_json_budget(clipped, sub.limit, SNAPSHOT_MAX_BYTES)
            frame_cursor = selected[-1]["cursor"] if selected else {"epoch": epoch, "seq": 0}
            frame = {
                "kind": "reset",
                "fence": sub.fence,
                "cursor": frame_cursor,
                "working": working,
                "hasOlder": has_older,
                "events": selected,
                **({"pendingInputs": pending_inputs} if pending_inputs else {}),
            }
        else:
            eff_req_seq = min(req_seq, latest_seq)
            missed = [_apply_viewport_limits(e, mobile=sub.mobile) for e in events if e["cursor"]["seq"] > eff_req_seq]
            frame_cursor = {"epoch": epoch, "seq": latest_seq if missed else eff_req_seq}
            has_older = bool(events and events[0]["cursor"]["seq"] < (missed[0]["cursor"]["seq"] if missed else eff_req_seq))
            frame = {
                "kind": "batch",
                "fence": sub.fence,
                "cursor": frame_cursor,
                "working": working,
                "hasOlder": has_older,
                "events": missed,
                **({"pendingInputs": pending_inputs} if pending_inputs else {}),
            }

        if not client.has_sub(sub) or not sub.shown:
            return
        if await client.send_json(frame):
            sub.last_cursor = (int(frame["cursor"]["epoch"]), int(frame["cursor"]["seq"]))
            sub.last_working = working

    async def _deliver_sub_live(client: _WsClient, sub: _WsSub, st: Dict[str, Any]) -> None:
        target_board = client.board
        if target_board is None or not sub.shown or not client.has_sub(sub):
            return
        epoch, events = target_board.stream_events(sub.agent)
        working = target_board.agent_working(sub.agent, st)
        latest_seq = events[-1]["cursor"]["seq"] if events else 0

        if sub.last_cursor is None:
            await _deliver_sub_initial(client, sub, None)
            return

        last_epoch, last_seq = sub.last_cursor
        if epoch != last_epoch or (last_seq > latest_seq and latest_seq == 0):
            clipped = [_apply_viewport_limits(e, mobile=sub.mobile) for e in events]
            selected, has_older = _fit_json_budget(clipped, sub.limit, SNAPSHOT_MAX_BYTES)
            frame_cursor = selected[-1]["cursor"] if selected else {"epoch": epoch, "seq": 0}
            frame = {
                "kind": "reset",
                "fence": sub.fence,
                "cursor": frame_cursor,
                "working": working,
                "hasOlder": has_older,
                "events": selected,
            }
            if not client.has_sub(sub) or not sub.shown:
                return
            if await client.send_json(frame):
                sub.last_cursor = (int(frame_cursor["epoch"]), int(frame_cursor["seq"]))
                sub.last_working = working
            return

        new_events = [_apply_viewport_limits(e, mobile=sub.mobile) for e in events if e["cursor"]["seq"] > last_seq]
        if not new_events and working == sub.last_working:
            return
        frame_cursor = {"epoch": epoch, "seq": new_events[-1]["cursor"]["seq"] if new_events else min(last_seq, latest_seq)}
        frame = {
            "kind": "batch",
            "fence": sub.fence,
            "cursor": frame_cursor,
            "working": working,
            "hasOlder": bool(events and events[0]["cursor"]["seq"] > 1),
            "events": new_events,
        }
        if not client.has_sub(sub) or not sub.shown:
            return
        if await client.send_json(frame):
            sub.last_cursor = (int(frame_cursor["epoch"]), int(frame_cursor["seq"]))
            sub.last_working = working

    async def _deliver_fs_watch(client: _WsClient) -> None:
        target_board = client.board
        if target_board is None or not client.watched_files:
            return
        ws_dir = target_board._workspace_dir()
        changed: List[str] = []
        seen: Set[str] = set()

        new_seq, api_paths = target_board.fs_changes_since(client.last_fs_seq)
        client.last_fs_seq = new_seq
        for ap in api_paths:
            if any(_watched_matches(wk, ap) for wk in client.watched_files):
                if ap not in seen:
                    seen.add(ap)
                    changed.append(ap)
                if ap in client.watched_files:
                    client.watched_files[ap] = _stat_watched_path(ws_dir, ap)

        for wk, prev_sig in list(client.watched_files.items()):
            cur_sig = _stat_watched_path(ws_dir, wk)
            if cur_sig != prev_sig:
                client.watched_files[wk] = cur_sig
                if wk and wk not in seen:
                    seen.add(wk)
                    changed.append(wk)
                elif not wk and "." not in seen and not changed:
                    seen.add(".")
                    changed.append(".")

        if changed:
            await client.send_json({
                "kind": "fs_changed",
                "project": client.project_id,
                "paths": changed,
                "at": time.time(),
            })

    async def _broadcast_loop() -> None:
        while not shutdown_ev.is_set():
            try:
                if clients:
                    by_board: Dict[Board, List[_WsClient]] = {}
                    for client in list(clients):
                        if client.ws.closed or client.board is None:
                            clients.discard(client)
                            continue
                        by_board.setdefault(client.board, []).append(client)

                    for target_board, b_clients in by_board.items():
                        st = target_board.dashboard_state()
                        rev = int(st.get("rev") or 0)
                        statuses = target_board.status_events(st)
                        for client in b_clients:
                            if client.ws.closed:
                                clients.discard(client)
                                continue
                            if client.last_rev != rev:
                                if await client.send_json({"kind": "state", "rev": rev}):
                                    client.last_rev = rev
                            await _send_status_diffs(client, statuses)
                            for sub in list(client.subs.values()):
                                if sub.shown:
                                    await _deliver_sub_live(client, sub, st)
                            if client.watched_files:
                                await _deliver_fs_watch(client)
            except Exception:
                pass
            wake_ev.clear()
            try:
                await asyncio.wait_for(wake_ev.wait(), timeout=WS_TICK)
            except asyncio.TimeoutError:
                pass

    # -- WebSocket: /api/ws
    async def handle_ws(request: web.Request) -> web.StreamResponse:
        denied = _guard(request)
        if denied is not None:
            return denied
        slot, err_resp = _resolve_project(request)
        if err_resp is not None or slot is None:
            return err_resp or _json_response({"ok": False, "error": "Unknown project"}, 404)
        if slot.mode == "proxy":
            return await _proxy_ws(request, slot)
        target_board: Board = slot.board

        ws = web.WebSocketResponse(heartbeat=25.0, max_msg_size=MAX_WS_MESSAGE_BYTES)
        await ws.prepare(request)
        active_ws.add(ws)
        client = _WsClient(ws=ws, project_id=slot.id, board=target_board, last_fs_seq=target_board.fs_change_seq())
        try:
            st = target_board.dashboard_state()
            client.last_rev = int(st.get("rev") or 0)
        except Exception:
            client.last_rev = -1
        clients.add(client)
        try:
            async for msg in ws:
                if msg.type != WSMsgType.TEXT:
                    continue
                if len(msg.data) > MAX_WS_MESSAGE_BYTES:
                    continue
                try:
                    data = json.loads(msg.data)
                except ValueError:
                    continue
                if not isinstance(data, dict):
                    continue
                mtype = data.get("type")

                if mtype == "hello":
                    client.client_id = str(data.get("clientId") or "")
                    try:
                        await _send_status_diffs(client, target_board.status_events())
                    except Exception:
                        pass

                elif mtype == "watchFiles":
                    raw_paths = data.get("paths")
                    if not isinstance(raw_paths, list):
                        continue
                    ws_dir = target_board._workspace_dir()
                    new_watched: Dict[str, Tuple[bool, int, int, str]] = {}
                    for rp in raw_paths[:256]:
                        if not isinstance(rp, str):
                            continue
                        _res, disp, ecode, _emsg = rt_hub._resolve_hub_fs_path(
                            ws_dir, rp, allow_root=True, for_write=False, allow_nonexistent=True
                        )
                        if ecode == 0:
                            new_watched[disp] = _stat_watched_path(ws_dir, disp)
                    client.watched_files = new_watched
                    client.last_fs_seq = target_board.fs_change_seq()

                elif mtype == "subscribe":
                    agent = str(data.get("agent") or "")
                    fence = data.get("fence")
                    if not _NAME.match(agent) or not isinstance(fence, dict):
                        continue
                    viewer = data.get("viewer") if isinstance(data.get("viewer"), dict) else {}
                    viewer_id = str(viewer.get("viewerId") or "")
                    shown = bool(viewer.get("shown", True))
                    try:
                        viewer_seq = int(viewer.get("seq") or 0)
                    except (TypeError, ValueError):
                        viewer_seq = 0
                    try:
                        limit = max(1, min(int(data.get("limit") or SNAPSHOT_MAX_ITEMS), BEFORE_MAX_ITEMS))
                    except (TypeError, ValueError):
                        limit = SNAPSHOT_MAX_ITEMS
                    mobile = bool(data.get("mobile", False))
                    sub = _WsSub(
                        agent=agent,
                        fence=dict(fence),
                        viewer_id=viewer_id,
                        shown=shown,
                        viewer_seq=viewer_seq,
                        mobile=mobile,
                        limit=limit,
                    )
                    cursor_in = data.get("cursor")
                    if isinstance(cursor_in, dict) and "epoch" in cursor_in and "seq" in cursor_in:
                        try:
                            sub.last_cursor = (int(cursor_in["epoch"]), int(cursor_in["seq"]))
                        except (TypeError, ValueError):
                            sub.last_cursor = None
                    client.subs[viewer_id or "_default"] = sub
                    if sub.shown:
                        await _deliver_sub_initial(client, sub, cursor_in)

                elif mtype == "liveTextShown":
                    fence = data.get("fence")
                    if not isinstance(fence, dict):
                        continue
                    sub = client.find_sub(fence)
                    if sub is None:
                        continue
                    viewer_id = str(data.get("viewerId") or "")
                    try:
                        seq = int(data.get("seq") or 0)
                    except (TypeError, ValueError):
                        continue
                    if viewer_id and viewer_id == sub.viewer_id and seq < sub.viewer_seq:
                        continue
                    was_shown = sub.shown
                    if viewer_id and viewer_id != sub.viewer_id:
                        client.subs.pop(sub.viewer_id or "_default", None)
                        sub.viewer_id = viewer_id
                        client.subs[viewer_id] = sub
                    sub.viewer_seq = seq
                    sub.shown = bool(data.get("shown", False))
                    if sub.shown and not was_shown:
                        cur = {"epoch": sub.last_cursor[0], "seq": sub.last_cursor[1]} if sub.last_cursor else None
                        await _deliver_sub_initial(client, sub, cur)

                elif mtype == "before":
                    fence = data.get("fence")
                    before = data.get("before")
                    agent = str(data.get("agent") or "")
                    if not isinstance(fence, dict) or not isinstance(before, dict):
                        continue
                    sub = client.find_sub(fence, agent)
                    if sub is None:
                        continue
                    try:
                        req_epoch = int(before["epoch"])
                        req_seq = int(before["seq"])
                        limit = max(1, min(int(data.get("limit") or BEFORE_MAX_ITEMS), BEFORE_MAX_ITEMS))
                    except (KeyError, TypeError, ValueError):
                        continue
                    st = target_board.dashboard_state()
                    epoch, events = target_board.stream_events(sub.agent)
                    if req_epoch != epoch:
                        older: List[Dict[str, Any]] = []
                    else:
                        cutoff = req_seq
                        # If req_seq points to the tail cursor of a coalesced text run, skip
                        # earlier chunks from the same (agent, turn, block_id, epoch) run so
                        # scrolling up never duplicates that message.
                        idx_match = next(
                            (i for i, e in enumerate(events) if e["cursor"]["seq"] == req_seq),
                            None,
                        )
                        if idx_match is not None and events[idx_match].get("kind") == "text" and events[idx_match].get("block_id"):
                            ref = events[idx_match]
                            key = (ref.get("agent"), ref.get("turn"), ref.get("block_id"), (ref.get("cursor") or {}).get("epoch"))
                            first_i = idx_match
                            while first_i > 0:
                                pe = events[first_i - 1]
                                pkey = (pe.get("agent"), pe.get("turn"), pe.get("block_id"), (pe.get("cursor") or {}).get("epoch"))
                                if pe.get("kind") == "text" and pkey == key:
                                    first_i -= 1
                                else:
                                    break
                            cutoff = events[first_i]["cursor"]["seq"]
                        older = [
                            _apply_viewport_limits(e, mobile=sub.mobile)
                            for e in events
                            if e["cursor"]["seq"] < cutoff
                        ]
                    page, has_older = _fit_json_budget(older, limit, BEFORE_MAX_BYTES)
                    frame_cursor = {"epoch": req_epoch, "seq": page[-1]["cursor"]["seq"] if page else 0}
                    if client.has_sub(sub):
                        await client.send_json({
                            "kind": "before",
                            "fence": sub.fence,
                            "cursor": frame_cursor,
                            "working": target_board.agent_working(sub.agent, st),
                            "hasOlder": has_older,
                            "events": page,
                        })

                elif mtype == "unsubscribe":
                    fence = data.get("fence")
                    if isinstance(fence, dict):
                        sub = client.find_sub(fence)
                        if sub is not None:
                            client.subs.pop(sub.viewer_id or "_default", None)
        finally:
            clients.discard(client)
            active_ws.discard(ws)
            client.subs.clear()
        return ws

    # -- WebSocket: /api/ws/terminal?session=<id>
    async def handle_ws_terminal(request: web.Request) -> web.StreamResponse:
        denied = _guard(request)
        if denied is not None:
            return denied
        slot, err_resp = _resolve_project(request)
        if err_resp is not None or slot is None:
            return err_resp or _json_response({"ok": False, "error": "Unknown project"}, 404)
        if slot.mode == "proxy":
            return await _proxy_ws(request, slot)
        target_board: Board = slot.board

        raw_sid = (request.query.get("session") or "").strip()
        if raw_sid and not _SESSION_ID_RE.fullmatch(raw_sid):
            return _json_response({"ok": False, "error": "invalid session id"}, 400)
        initial_cmd = (request.query.get("cmd") or "").strip() or None

        ws_dir = target_board._workspace_dir()
        cwd = ws_dir if (ws_dir is not None and ws_dir.is_dir()) else target_board.run_dir
        pty_host = target_board.get_pty_host()
        try:
            pty_sess = pty_host.open_session(session_id=raw_sid or None, cwd=cwd, initial_command=initial_cmd)
        except PtyError as exc:
            return _json_response({"ok": False, "error": str(exc)}, 503)

        ws = web.WebSocketResponse(heartbeat=25.0, max_msg_size=MAX_WS_MESSAGE_BYTES)
        await ws.prepare(request)
        active_ws.add(ws)

        loop = asyncio.get_running_loop()
        out_q: asyncio.Queue[Tuple[bytes, bool]] = asyncio.Queue()
        send_lock = asyncio.Lock()

        async def send_msg(payload: Dict[str, Any]) -> bool:
            if ws.closed:
                return False
            async with send_lock:
                if ws.closed:
                    return False
                try:
                    await ws.send_str(json.dumps(payload, ensure_ascii=False))
                    return True
                except Exception:
                    return False

        def on_pty_data(chunk: bytes, _s: int, _e: int, is_eof: bool) -> None:
            if not loop.is_closed():
                try:
                    loop.call_soon_threadsafe(out_q.put_nowait, (chunk, is_eof))
                except RuntimeError:
                    pass

        sub_id, catch_up = pty_sess.subscribe(on_pty_data, since_offset=None)
        pump_task: Optional[asyncio.Task[None]] = None

        async def pump() -> None:
            while not ws.closed and not shutdown_ev.is_set():
                try:
                    chunk, is_eof = await asyncio.wait_for(out_q.get(), timeout=0.5)
                except asyncio.TimeoutError:
                    continue
                if chunk:
                    await send_msg({"type": "output", "data": chunk.decode("utf-8", errors="replace")})
                if is_eof:
                    code = pty_sess.exit_code
                    await send_msg({"type": "exit", "code": 0 if code is None else int(code)})
                    await ws.close()
                    return

        try:
            await send_msg({
                "type": "ready",
                "session": pty_sess.session_id,
                "cols": pty_sess.cols,
                "rows": pty_sess.rows,
            })
            if catch_up.data:
                await send_msg({"type": "output", "data": catch_up.data.decode("utf-8", errors="replace")})
            if not pty_sess.alive:
                code = pty_sess.exit_code
                await send_msg({"type": "exit", "code": 0 if code is None else int(code)})
                await ws.close()
                return

            pump_task = asyncio.create_task(pump())
            async for msg in ws:
                if msg.type != WSMsgType.TEXT:
                    continue
                try:
                    data = json.loads(msg.data)
                except ValueError:
                    continue
                if not isinstance(data, dict):
                    continue
                mtype = data.get("type")
                if mtype == "input":
                    text = data.get("data")
                    if isinstance(text, str) and text:
                        try:
                            pty_sess.write(text)
                        except PtyClosedError:
                            code = pty_sess.exit_code
                            await send_msg({"type": "exit", "code": 0 if code is None else int(code)})
                            break
                elif mtype == "resize":
                    try:
                        cols = int(data.get("cols") or 0)
                        rows = int(data.get("rows") or 0)
                    except (TypeError, ValueError):
                        continue
                    if cols > 0 and rows > 0:
                        try:
                            pty_sess.resize(cols, rows)
                        except PtyClosedError:
                            pass
                elif mtype == "ping":
                    await send_msg({"type": "pong"})
                elif mtype == "close":
                    code = await asyncio.to_thread(pty_host.close_session, pty_sess.session_id)
                    await send_msg({"type": "exit", "code": 0 if code is None else int(code)})
                    await ws.close()
                    break
        finally:
            pty_sess.unsubscribe(sub_id)
            if pump_task is not None:
                pump_task.cancel()
                try:
                    await pump_task
                except BaseException:
                    pass
            active_ws.discard(ws)
        return ws

    # -- SSE: /api/events (legacy compatibility)
    async def handle_events(request: web.Request, target_board: Board) -> web.StreamResponse:
        if not target_board.streams.acquire(blocking=False):
            return _json_response({"error": "too many streams"}, 503)
        try:
            resp = _RawStreamResponse(
                status=200,
                headers={
                    "Content-Type": "text/event-stream",
                    "Cache-Control": "no-store",
                    "X-Accel-Buffering": "no",
                    "Connection": "close",
                },
            )
            resp.force_close()
            await resp.prepare(request)
            offsets: Dict[str, Any] = {}
            rev, started, ping = -1, time.monotonic(), time.monotonic()
            while time.monotonic() - started < SSE_MAX_AGE and not shutdown_ev.is_set():
                out = b""
                try:
                    now_rev = target_board.dashboard_state()["rev"]
                except Exception:
                    now_rev = rev
                if now_rev != rev:
                    rev = now_rev
                    out = b"event: state\ndata: " + json.dumps({"rev": rev}).encode() + b"\n\n"
                out += _sse_live_lines(target_board.run_dir, offsets)
                if not out and time.monotonic() - ping > 15:
                    out = b": ping\n\n"
                if out:
                    ping = time.monotonic()
                    await resp.write(out)
                try:
                    await asyncio.wait_for(shutdown_ev.wait(), timeout=TICK)
                    break
                except asyncio.TimeoutError:
                    pass
            if not shutdown_ev.is_set():
                await resp.write(b"event: bye\ndata: {}\n\n")
            await resp.write_eof()
            return resp
        except (BrokenPipeError, ConnectionResetError, ConnectionError, asyncio.CancelledError, OSError):
            return web.Response(status=200)
        finally:
            target_board.streams.release()

    # -- GET /api/*
    async def handle_api_get(request: web.Request) -> web.StreamResponse:
        denied = _guard(request)
        if denied is not None:
            return denied
        path = request.path

        if path in ("/api/hub/workspaces", "/api/hub/projects"):
            payload = await asyncio.to_thread(hub.list_workspaces)
            return _json_response(payload, 200)
        if path == "/api/hub/resources":
            payload = await asyncio.to_thread(rt_sys.collect_resource_snapshot, hub, None)
            return _json_response(payload, 200)
        if path == "/api/hub/cli-updates":
            q_cli = parse_qs(request.query_string)
            raw_agents = ",".join(q_cli.get("agents") or [])
            agents_arg = [a.strip() for a in raw_agents.split(",") if a.strip()] or None
            refresh_arg = str((q_cli.get("refresh") or [""])[0]).strip().lower() in ("1", "true", "yes")
            payload = await asyncio.to_thread(rt_sys.check_cli_updates, agents=agents_arg, refresh=refresh_arg)
            return _json_response(payload, 200)

        slot, err_resp = _resolve_project(request)
        if err_resp is not None or slot is None:
            return err_resp or _json_response({"ok": False, "error": "Unknown project"}, 404)
        if slot.mode == "proxy":
            return await _proxy_http(request, slot)
        target_board: Board = slot.board

        q = parse_qs(request.query_string)

        def one(k: str) -> str:
            return (q.get(k) or [""])[0]

        try:
            if path == "/api/events":
                return await handle_events(request, target_board)
            if path.startswith("/api/blob/"):
                sha = path[len("/api/blob/"):]
                data = target_board.blob(sha)
                if data is None:
                    return _json_response({"error": "not found"}, 404)
                return web.Response(
                    status=200,
                    body=data,
                    headers={
                        "Content-Type": "text/plain; charset=utf-8",
                        **_security_headers(),
                    },
                )
            api = path[5:]
            if api == "hub/fs":
                status, payload = await asyncio.to_thread(target_board.hub_fs_get, q)
                return _json_response(payload, status)
            if api == "hub/git":
                status, payload = await asyncio.to_thread(target_board.hub_git_get, q)
                return _json_response(payload, status)
            if api == "hub/accounts":
                payload = await asyncio.to_thread(target_board.hub_accounts_get, q)
                return _json_response(payload, 200)
            if api == "translate-status":
                return _json_response(await asyncio.to_thread(target_board.translate_status))
            if api == "reports":
                try:
                    info = await asyncio.to_thread(reports.describe, target_board.dashboard_state(),
                                                   one("scope"), one("key"))
                    return _json_response(info)
                except (ValueError, OSError) as exc:
                    return _json_response({"error": str(exc)}, 400)
            if api == "state":
                view = one("view")
                if view == "board":
                    return _json_response(target_board.dashboard_state())
                if view == "full":
                    return _json_response(target_board.state())
                dash = target_board.dashboard_state()
                return _json_response(dash if dash.get("file_backed") else target_board.state())
            if api == "models":
                inc_raw = one("include_discovered").strip().lower()
                include_discovered = inc_raw not in ("0", "false", "no")
                include_internal = one("include_internal").strip().lower() in ("1", "true", "yes")
                payload = await asyncio.to_thread(
                    target_board.models_catalog,
                    one("agent"),
                    include_discovered=include_discovered,
                    include_internal=include_internal,
                )
                return _json_response(payload)
            if api == "skills":
                inc_raw = one("include_harness_builtin").strip().lower()
                include_harness_builtin = inc_raw not in ("0", "false", "no")
                return _json_response(target_board.list_skills(include_harness_builtin=include_harness_builtin))
            if api == "update-check":
                payload = await asyncio.to_thread(target_board.update_check)
                return _json_response(payload, 200)
            if api == "agent-terminal":
                status, payload = target_board.agent_terminal(one("agent"))
                return _json_response(payload, status)
            if api == "files":
                include = one("include_harness_dirs").lower() in ("1", "true", "yes")
                return _json_response(target_board.list_files(one("q"), include_harness_dirs=include))
            if api == "file":
                status, payload = target_board.read_file(one("path"))
                return _json_response(payload, status)
            if api == "bug-notes":
                status, payload = target_board.get_bug_notes()
                return _json_response(payload, status)
            if api == "review-comments":
                status, payload = target_board.get_review_comments()
                return _json_response(payload, status)
            if api == "file-raw":
                status, data, ctype, hdrs = target_board.read_file_raw(one("path"))
                headers = {"Content-Type": ctype, **hdrs}
                return web.Response(status=status, body=data, headers=headers)
            if api == "team-status":
                p = target_board.run_dir / "status.md"
                text = _read(p) if not p.is_symlink() else ""
                return _json_response({"text": text} if text else {"error": "not found"}, 200 if text else 404)
            if api == "side-chat":
                status, data = target_board.side_chat(one("agent"), one("limit"), one("opening"))
                return _json_response(data, status)
            if api == "messages":
                return _json_response(target_board.messages(q))
            if api == "message":
                m = target_board.message(one("id"))
                return _json_response({"message": m}, 200 if m else 404)
            if api == "turn":
                t = target_board.turn(one("id"), one("run"))
                return _json_response(t, 404 if "error" in t else 200)
            if api == "live":
                before = one("before")
                return _json_response(target_board.live(
                    one("agent"),
                    max(0, int(one("from") or 0)),
                    max(0, int(one("tail") or 0)),
                    max(0, int(before)) if before else None,
                ))
            if api == "golden":
                return _json_response(target_board.golden())
            if api == "checklist":
                c = target_board.checklist(one("milestone"))
                return _json_response(c, 404 if c.get("error") == "not found" else 200)
            if api == "audit_notes":
                return _json_response(target_board.audit_notes())
            if api == "audit":
                audit = target_board.audit(one("id"), one("history") == "1")
                return _json_response(audit, 404 if "error" in audit else 200)
            if api == "runs":
                return _json_response(target_board.runs())
            if api == "run":
                r = target_board.run(one("id"), min(500, max(0, int(one("limit") or 0))), int(one("before") or 0))
                return _json_response(r, 404 if "error" in r else 200)
            return _json_response({"error": "not found"}, 404)
        except ValueError:
            return _json_response({"error": "bad request"}, 400)
        except Exception:
            return _json_response({"error": "failed"}, 500)

    # -- POST /api/*
    async def handle_api_post(request: web.Request) -> web.StreamResponse:
        denied = _guard(request)
        if denied is not None:
            return denied
        path = request.path

        if path == "/api/hub/workspaces":
            body, err = await _read_json_body(request, max_bytes=MAX_BODY)
            if err is not None:
                return err
            status, payload = await asyncio.to_thread(hub.handle_workspaces_post, body)
            if status == 200 and register_board_wake is not None:
                for _pid, b in hub.all_local_boards():
                    register_board_wake(b)
            return _json_response(payload, status)
        if path == "/api/hub/cli-updates":
            body, err = await _read_json_body(request, max_bytes=MAX_BODY)
            if err is not None:
                return err
            if not isinstance(body, dict):
                return _json_response({"ok": False, "error": "Invalid cli-updates request"}, 400)
            action = str(body.get("action") or "").strip().lower()
            if action == "check":
                raw_agents = body.get("agents")
                agents_arg = [str(x).strip() for x in raw_agents if str(x).strip()] if isinstance(raw_agents, list) else None
                payload = await asyncio.to_thread(
                    rt_sys.check_cli_updates,
                    agents=agents_arg,
                    refresh=bool(body.get("refresh")),
                )
                return _json_response(payload, 200)
            if action == "run":
                agent_arg = str(body.get("agent") or "").strip()
                if not agent_arg:
                    return _json_response({"ok": False, "output": "agent is required"}, 400)
                payload = await asyncio.to_thread(rt_sys.run_cli_update, agent_arg)
                return _json_response(payload, 200)
            if action == "install":
                agent_arg = str(body.get("agent") or "").strip()
                if not agent_arg:
                    return _json_response({"ok": False, "output": "agent is required"}, 400)
                payload = await asyncio.to_thread(rt_sys.install_cli_harness, agent_arg)
                return _json_response(payload, 200)
            return _json_response({"ok": False, "error": f"Unknown cli-updates action: {action!r}"}, 400)

        slot, err_resp = _resolve_project(request)
        if err_resp is not None or slot is None:
            return err_resp or _json_response({"ok": False, "error": "Unknown project"}, 404)
        if slot.mode == "proxy":
            return await _proxy_http(request, slot)
        target_board: Board = slot.board

        if path == "/api/hub/fs":
            body, err = await _read_json_body(request, max_bytes=MAX_FILE + 65536)
            if err is not None:
                return err
            status, payload = await asyncio.to_thread(target_board.hub_fs_post, body)
            return _json_response(payload, status)
        if path == "/api/hub/accounts":
            body, err = await _read_json_body(request, max_bytes=MAX_BODY)
            if err is not None:
                return err
            status, payload = await asyncio.to_thread(target_board.hub_accounts_post, body)
            return _json_response(payload, status)
        if path in ("/api/translate", "/api/translate-pref", "/api/reports"):
            body, err = await _read_json_body(request, max_bytes=MAX_BODY)
            if err is not None:
                return err
            if path == "/api/reports":
                try:
                    cmd = reports.request_command(target_board.dashboard_state(), body)
                except (ValueError, OSError) as exc:
                    return _json_response({"error": str(exc)}, 400)
                status, payload = target_board.command(cmd)
                return _json_response(payload, status)
            handler = target_board.translate if path == "/api/translate" else target_board.translate_pref
            return _json_response(await asyncio.to_thread(handler, body))
        if path == "/api/command":
            body, err = await _read_json_body(request, max_bytes=MAX_BODY)
            if err is not None:
                return err
            if (
                isinstance(body, dict)
                and body.get("type") == "ResumeRun"
                and isinstance(getattr(target_board, "runtime", None), rt_hub.PausedProjectRuntime)
            ):
                status, payload = await asyncio.to_thread(
                    hub.start_paused_project, slot.id, str(body.get("id") or "")
                )
                return _json_response(payload, status)
            status, payload = target_board.command(body)
            return _json_response(payload, status)
        if path == "/api/skills":
            body, err = await _read_json_body(request, max_bytes=MAX_SKILL_ZIP_BODY)
            if err is not None:
                return err
            status, payload = target_board.save_skill(body)
            return _json_response(payload, status)
        if path == "/api/assignments":
            body, err = await _read_json_body(request, max_bytes=MAX_BODY)
            if err is not None:
                return err
            status, payload = await asyncio.to_thread(target_board.handle_assignments, body)
            return _json_response(payload, status)
        if path == "/api/rubrics":
            body, err = await _read_json_body(request, max_bytes=MAX_BODY)
            if err is not None:
                return err
            status, payload = target_board.handle_rubrics(body)
            return _json_response(payload, status)
        if path == "/api/update-check":
            body, err = await _read_json_body(request, max_bytes=MAX_BODY)
            if err is not None:
                return err
            status, payload = await asyncio.to_thread(target_board.update_check_post, body)
            return _json_response(payload, status)
        if path == "/api/file-save":
            body, err = await _read_json_body(request, max_bytes=MAX_FILE + 65536)
            if err is not None:
                return err
            status, payload = target_board.save_file(body)
            return _json_response(payload, status)
        if path == "/api/bug-notes":
            body, err = await _read_json_body(request, max_bytes=MAX_BODY)
            if err is not None:
                return err
            status, payload = target_board.post_bug_notes(body)
            return _json_response(payload, status)
        if path == "/api/review-comments":
            body, err = await _read_json_body(request, max_bytes=MAX_FILE)
            if err is not None:
                return err
            status, payload = target_board.post_review_comments(body)
            return _json_response(payload, status)
        return _json_response({"error": "not found"}, 404)

    # -- DELETE /api/skills
    async def handle_api_delete(request: web.Request) -> web.StreamResponse:
        denied = _guard(request)
        if denied is not None:
            return denied
        slot, err_resp = _resolve_project(request)
        if err_resp is not None or slot is None:
            return err_resp or _json_response({"ok": False, "error": "Unknown project"}, 404)
        if slot.mode == "proxy":
            return await _proxy_http(request, slot)
        target_board: Board = slot.board

        if request.path == "/api/skills":
            scope = (request.query.get("scope") or "").strip()
            name = (request.query.get("name") or "").strip()
            status, payload = target_board.delete_skill(scope, name)
            return _json_response(payload, status)
        return _json_response({"error": "not found"}, 404)

    # -- Static page files (`orch/runtime/page/dist/`, fallback `orch/runtime/page/`)
    async def handle_page_file(request: web.Request) -> web.StreamResponse:
        denied = _guard(request)
        if denied is not None:
            return denied
        raw_path_only = request.raw_path.split("?", 1)[0]
        decoded_raw = unquote(raw_path_only)
        if "\x00" in decoded_raw or ".." in re.split(r"[\\/]+", decoded_raw):
            return web.Response(status=404, body=b"not found", content_type="text/plain", headers=_security_headers())

        rel = request.path.lstrip("/") or "index.html"
        roots: List[Path] = []
        if (PAGE_DIST_DIR / "index.html").is_file():
            roots.append(PAGE_DIST_DIR.resolve())
        roots.append(PAGE_DIR.resolve())

        for root in roots:
            f = (root / rel).resolve()
            if root not in f.parents:
                continue
            parts = f.relative_to(root).parts
            if any(p.startswith(".") for p in parts):
                continue
            if f.is_file():
                ctype = mimetypes.guess_type(f.name)[0] or "application/octet-stream"
                if ctype.startswith("text/") or ctype.endswith(("javascript", "json", "svg+xml")):
                    ctype = ctype + "; charset=utf-8"
                return web.Response(
                    status=200,
                    body=f.read_bytes(),
                    headers={"Content-Type": ctype, **_security_headers()},
                )

        # Direct project path links, e.g. `http://127.0.0.1:8771/rl-quant` (or `/rl-quant/`).
        clean_rel = unquote(request.path).lstrip("/")
        has_trailing_slash = clean_rel.endswith("/")
        candidate_seg = clean_rel.rstrip("/")

        def _matches_project_route(seg: str) -> bool:
            if not seg or "/" in seg or seg.lower() in rt_hub._RESERVED_URL_SLUGS:
                return False
            if hub is not None:
                return hub.resolve_slot_by_slug(seg) is not None
            try:
                st = board.dashboard_state()
                run_info = st.get("run") if isinstance(st.get("run"), Mapping) else {}
                candidates = {
                    str(run_info.get("project") or "").strip().lower(),
                    str(run_info.get("id") or "").strip().lower(),
                    rt_hub.project_url_slug(str(run_info.get("project") or "")).lower(),
                }
                ws = str(run_info.get("workspace") or "").strip()
                if ws:
                    candidates.add(Path(ws).name.lower())
                candidates.discard("")
                return seg.lower() in candidates or rt_hub.project_url_slug(seg).lower() in candidates
            except Exception:
                return False

        if candidate_seg and _matches_project_route(candidate_seg):
            if has_trailing_slash:
                qs = f"?{request.query_string}" if request.query_string else ""
                raise web.HTTPFound(
                    f"/{quote(candidate_seg, safe='')}{qs}",
                    headers=_security_headers(),
                )
            for root in roots:
                idx = (root / "index.html").resolve()
                if root in idx.parents and idx.is_file():
                    return web.Response(
                        status=200,
                        body=idx.read_bytes(),
                        headers={"Content-Type": "text/html; charset=utf-8", **_security_headers()},
                    )

        return web.Response(status=404, body=b"not found", content_type="text/plain", headers=_security_headers())

    async def on_startup(app: web.Application) -> None:
        broadcaster_task[0] = asyncio.create_task(_broadcast_loop())

    async def on_shutdown(app: web.Application) -> None:
        shutdown_ev.set()
        wake_ev.set()
        task = broadcaster_task[0]
        if task is not None:
            task.cancel()
            try:
                await task
            except BaseException:
                pass
        for ws in list(active_ws):
            try:
                await ws.close()
            except Exception:
                pass

    app = web.Application(client_max_size=max(MAX_BODY, MAX_FILE, MAX_SKILL_ZIP_BODY) + 131072)
    app.on_startup.append(on_startup)
    app.on_shutdown.append(on_shutdown)
    app.router.add_get("/api/ws", handle_ws)
    app.router.add_get("/api/ws/terminal", handle_ws_terminal)
    app.router.add_get("/api/{tail:.*}", handle_api_get)
    app.router.add_post("/api/{tail:.*}", handle_api_post)
    app.router.add_delete("/api/{tail:.*}", handle_api_delete)
    app.router.add_get("/{tail:.*}", handle_page_file)
    return app


class _AioServer:
    """Thread-hosted `aiohttp.web` server exposing the same lifecycle interface as `ThreadingHTTPServer`."""

    def __init__(self, hub: rt_hub.ProjectHub, host: str, port: int, preview_host: str):
        self.hub = hub
        self._board: Board = hub.primary_board
        self._host = host
        self._port = port
        self._preview_host = preview_host
        self._loop = asyncio.new_event_loop()
        self._ready = threading.Event()
        self._error: Optional[BaseException] = None
        self._runner: Optional[web.AppRunner] = None
        self._site: Optional[web.TCPSite] = None
        self._shutdown_ev: Optional[asyncio.Event] = None
        self._wake_ev: Optional[asyncio.Event] = None
        self._closed = False
        self._close_lock = threading.Lock()
        self.server_address: Tuple[str, int] = (host, port)
        self._wake_cb: Optional[Callable[[], None]] = None
        self._wake_boards: Set[Board] = set()
        self._thread = threading.Thread(target=self._run, name="orch-board-aio", daemon=True)
        self._thread.start()
        self._ready.wait(timeout=15.0)
        if self._error is not None:
            self.server_close()
            raise self._error

    def _run(self) -> None:
        asyncio.set_event_loop(self._loop)
        try:
            self._loop.run_until_complete(self._start())
        except BaseException as exc:
            self._error = exc
            self._ready.set()
            return
        self._ready.set()
        try:
            self._loop.run_forever()
        finally:
            try:
                self._loop.run_until_complete(self._cleanup())
            except Exception:
                pass
            try:
                pending = asyncio.all_tasks(self._loop)
                for t in pending:
                    t.cancel()
                if pending:
                    self._loop.run_until_complete(asyncio.gather(*pending, return_exceptions=True))
            except Exception:
                pass

    def _register_board_wake(self, board: Board) -> None:
        cb = self._wake_cb
        if cb is None or board in self._wake_boards:
            return
        self._wake_boards.add(board)
        board.register_wake(cb)

    async def _start(self) -> None:
        self._shutdown_ev = asyncio.Event()
        self._wake_ev = asyncio.Event()
        wake_ev = self._wake_ev
        loop = self._loop

        def wake() -> None:
            if not loop.is_closed():
                try:
                    loop.call_soon_threadsafe(wake_ev.set)
                except RuntimeError:
                    pass

        self._wake_cb = wake
        warm_boards = list(self.hub.all_local_boards())
        for _pid, b in warm_boards:
            self._register_board_wake(b)

        def _bg_warm() -> None:
            warmed_quota_homes: Set[str] = set()
            for _pid, b in warm_boards:
                try:
                    rt_accounts.warm_discovery_caches(
                        b._peek_workspace_dir(),
                        home_dir=b.home_dir,
                        probe_cli=(b.home_dir is None),
                    )
                except Exception:
                    pass
                if b.home_dir is None:
                    hkey = str(Path.home().resolve())
                    if hkey not in warmed_quota_homes:
                        warmed_quota_homes.add(hkey)
                        try:
                            rt_sys.collect_provider_quotas(
                                backends=["claude", "codex", "agy", "opencode"],
                                refresh=False,
                            )
                        except Exception:
                            pass

        threading.Thread(target=_bg_warm, name="orch-board-warm", daemon=True).start()
        app = _build_app(self.hub, self._preview_host, self._shutdown_ev, self._wake_ev, self._register_board_wake)
        runner = web.AppRunner(app, access_log=None, shutdown_timeout=2.0)
        await runner.setup()

        last_err: Optional[OSError] = None
        site: Optional[web.TCPSite] = None
        for p in ([0] if self._port == 0 else range(self._port, self._port + 20)):
            try:
                cand = web.TCPSite(runner, self._host, p)
                await cand.start()
                site = cand
                break
            except OSError as exc:
                last_err = exc
        if site is None:
            await runner.cleanup()
            raise OSError(f"no free port from {self._port}: {last_err}")

        self._runner = runner
        self._site = site
        sockets = site._server.sockets if site._server else ()
        if sockets:
            sockname = sockets[0].getsockname()
            self.server_address = (str(sockname[0]), int(sockname[1]))
            self.hub.set_self_port(self.server_address[1])

    async def _cleanup(self) -> None:
        if self._shutdown_ev is not None:
            self._shutdown_ev.set()
        if self._wake_ev is not None:
            self._wake_ev.set()
        if self._site is not None:
            try:
                await self._site.stop()
            except Exception:
                pass
            self._site = None
        if self._runner is not None:
            try:
                await self._runner.cleanup()
            except Exception:
                pass
            self._runner = None

    def shutdown(self) -> None:
        with self._close_lock:
            if self._closed:
                return
            self._closed = True
        if self._wake_cb is not None:
            for b in list(self._wake_boards):
                b.unregister_wake(self._wake_cb)
            self._wake_boards.clear()
        if not self._loop.is_closed():
            def _stop() -> None:
                if self._shutdown_ev is not None:
                    self._shutdown_ev.set()
                if self._wake_ev is not None:
                    self._wake_ev.set()
                self._loop.stop()
            try:
                self._loop.call_soon_threadsafe(_stop)
            except RuntimeError:
                pass
        if self._thread.is_alive() and threading.current_thread() is not self._thread:
            self._thread.join(timeout=5.0)
        self.hub.close()
        self._board.close()

    def server_close(self) -> None:
        self.shutdown()
        if not self._loop.is_closed() and not self._thread.is_alive():
            try:
                self._loop.close()
            except Exception:
                pass


def serve(
    board: Union[Board, rt_hub.ProjectHub],
    host: str = "127.0.0.1",
    port: int = 8765,
    *,
    hub_registry_path: Optional[Path] = None,
    sibling_ports: Optional[Sequence[int]] = None,
    enable_sibling_probe: Optional[bool] = None,
) -> Tuple[_AioServer, str]:
    """Start the dashboard / multi-project Hub in a background thread; returns `(server_handle, url)`.
    Port 0: any free port; else the next free one (up to 20 tries). `server.shutdown()` stops it."""
    if isinstance(board, rt_hub.ProjectHub):
        project_hub = board
    else:
        project_hub = rt_hub.ProjectHub(
            board,
            hub_registry_path=hub_registry_path,
            home_dir=board.home_dir,
            sibling_ports=rt_hub.DEFAULT_SIBLING_PORTS if sibling_ports is None else sibling_ports,
            enable_sibling_probe=True if enable_sibling_probe is None else enable_sibling_probe,
        )
    preview_host = ""
    if host in _LOOPBACK:
        preview = urlparse(os.environ.get("VSCODE_PROXY_URI", ""))
        if preview.scheme in ("http", "https") and preview.hostname and preview.username is None:
            preview_host = preview.netloc.lower()
    srv = _AioServer(project_hub, host, port, preview_host)
    shown = host if host not in ("0.0.0.0", "::", "") else _lan_ip()
    return srv, f"http://{shown}:{srv.server_address[1]}/"


def _lan_ip() -> str:
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("10.255.255.255", 1))
            return s.getsockname()[0]
    except OSError:
        return "127.0.0.1"
