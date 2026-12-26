"""Mid-turn `Steer` hook for Qoder (`1.2.4+`) and Qwen (`0.29.8+`).

Invoked on `PostToolUse` and `PostToolUseFailure` via per-process harness settings:
- Qoder: `--settings <agent_dir>/qoder-settings.json`
- Qwen: `QWEN_CODE_SYSTEM_SETTINGS_PATH=<agent_dir>/qwen-system-settings.json`

Protocol (verified live in `docs/probes/v2-steer-hooks.md` per `FQ-5 — A`):
1. Guards against subagent tool calls (`parent_tool_use_id` / mismatched `agent_id` / foreign `session_id`).
2. Collects pending mid-turn `Steer` items in FIFO order from:
   - `<insert_dir>/steer-queue.json` or `<agent_dir>/steer-queue.json` (adapter-queued `delivery="steer"`), and
   - `<run_dir>/state.json` (`runtime.snap.messages` with `insert_turn == turn.id`).
3. Atomically claims each message ID once via `O_CREAT | O_EXCL` on `<insert_dir>/claim-<id>`
   (shared with `Store._on_TurnEnded` and the adapter's turn-end FIFO fallback so a message is never
   delivered twice).
4. Enforces `< 32 KiB` combined `additionalContext` payload per hook invocation and formats each
   message strictly with square-bracket headers (`[Orch message <id>]\\n<body>`) so neither harness
   strips XML-like angle-bracket tags.
5. Appends durable claim records to `<insert_dir>/steer-receipts.jsonl` and exits `0`.
"""
from __future__ import annotations

import json
import os
import re
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Tuple

MAX_ADDITIONAL_CONTEXT_BYTES = 32 * 1024  # 32 KiB per hook step
_VALID_ID_RE = re.compile(r"^[a-zA-Z0-9_-]+$")
_VALID_HOOK_EVENTS = ("PostToolUse", "PostToolUseFailure")


def _read_json(path: Path) -> Dict[str, Any]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _resolve_dirs(root: Path) -> Tuple[Path, Path]:
    """Return `(agent_dir, insert_dir)` given either `<agent_dir>/<stream>.insert` or `<agent_dir>`."""
    if root.name.endswith(".insert"):
        return root.parent, root
    pid_meta = _read_json(root / "pid.json")
    out_file = str(pid_meta.get("out") or "").strip()
    if out_file:
        stream_name = os.path.basename(out_file)
        cand = root / f"{stream_name}.insert"
        if cand.is_dir():
            return root, cand
    return root, root / "claims"


def _atomic_claim(claims_dir: Path, mid: str) -> bool:
    claims_dir.mkdir(parents=True, exist_ok=True)
    claim_path = claims_dir / f"claim-{mid}"
    try:
        fd = os.open(str(claim_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError:
        return False
    except OSError:
        return False
    try:
        os.write(fd, f"hook:{time.time():.6f}\n".encode("ascii"))
    finally:
        os.close(fd)
    return True


def _append_receipt(insert_dir: Path, agent_dir: Path, record: Dict[str, Any]) -> None:
    line = json.dumps(record, ensure_ascii=False) + "\n"
    targets = [insert_dir / "steer-receipts.jsonl"]
    if agent_dir != insert_dir:
        targets.append(agent_dir / "steer-receipts.jsonl")
    for path in targets:
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            with open(path, "a", encoding="utf-8") as f:
                f.write(line)
                f.flush()
        except OSError:
            pass


def _is_subagent_or_foreign_session(agent_dir: Path, event: Dict[str, Any]) -> bool:
    if event.get("parent_tool_use_id"):
        return True
    if event.get("subagent_id") or event.get("parent_session_id"):
        return True
    ev_agent = str(event.get("agent_id") or "").strip()
    if ev_agent and ev_agent != agent_dir.name:
        return True
    pid_meta = _read_json(agent_dir / "pid.json")
    expected_sid = str(pid_meta.get("session") or "").strip()
    ev_sid = str(event.get("session_id") or "").strip()
    if expected_sid and ev_sid and ev_sid != expected_sid:
        return True
    return False


def _collect_candidates(agent_dir: Path, insert_dir: Path) -> List[Tuple[str, str]]:
    """Return `[(message_id, body_text), ...]` eligible for mid-turn `Steer` injection."""
    candidates: List[Tuple[str, str]] = []
    seen: set = set()

    pid_meta = _read_json(agent_dir / "pid.json")
    current_pid = int(pid_meta.get("pid") or 0)

    # 1. Adapter-local steer queue (<insert_dir>/steer-queue.json or <agent_dir>/steer-queue.json)
    for q_path in (insert_dir / "steer-queue.json", agent_dir / "steer-queue.json"):
        q_data = _read_json(q_path)
        items = q_data.get("items")
        if not isinstance(items, list):
            continue
        for row in items:
            if not isinstance(row, dict):
                continue
            mid = str(row.get("id") or "").strip()
            text = str(row.get("text") or "")
            row_pid = int(row.get("pid") or 0)
            if not mid or not _VALID_ID_RE.fullmatch(mid) or mid in seen or not text:
                continue
            if current_pid and row_pid and row_pid != current_pid:
                continue
            seen.add(mid)
            candidates.append((mid, text))

    # 2. Controller state.json `insert_turn` messages (<run_dir>/state.json)
    state_path = agent_dir.parents[1] / "state.json" if len(agent_dir.parents) >= 2 else None
    if state_path is not None and state_path.is_file():
        st = _read_json(state_path)
        snap = ((st.get("runtime") or {}).get("snap") or {}) if isinstance(st, dict) else {}
        if isinstance(snap, dict):
            agent = agent_dir.name
            a = (snap.get("agents") or {}).get(agent) or {}
            turn = (snap.get("turns") or {}).get(agent) or {}
            terminals = snap.get("terminals") or {}
            proc_stream = str((a.get("proc") or {}).get("stream") or "")
            stream_matches = (
                not insert_dir.name.endswith(".insert")
                or not proc_stream
                or f"{proc_stream}.insert" == insert_dir.name
            )
            if (
                isinstance(a, dict)
                and isinstance(turn, dict)
                and stream_matches
                and turn.get("status") == "running"
                and not a.get("holds")
                and not a.get("stopped_by_user")
                and not a.get("switch")
                and not a.get("retry")
                and a.get("lifecycle") == "open"
                and agent not in terminals
            ):
                msgs = (snap.get("messages") or {}).values()
                ordered = sorted(
                    (m for m in msgs if isinstance(m, dict)),
                    key=lambda row: int(row.get("seq") or 0),
                )
                for m in ordered:
                    mid = str(m.get("id") or "").strip()
                    if (
                        not mid
                        or mid in seen
                        or not _VALID_ID_RE.fullmatch(mid)
                        or m.get("insert_turn") != turn.get("id")
                        or m.get("recipient") != agent
                        or m.get("status") != "waiting"
                        or m.get("when_idle")
                        or m.get("holds")
                        or m.get("drop")
                        or m.get("sent_at")
                    ):
                        continue
                    rendered = str(m.get("rendered") or m.get("body") or "")
                    if not rendered:
                        continue
                    seen.add(mid)
                    candidates.append((mid, rendered))

    return candidates


def claim_pending_steers(root: Path, event: Dict[str, Any], backend: str = "") -> Dict[str, Any]:
    """Evaluate one `PostToolUse` / `PostToolUseFailure` hook event and return hook JSON output."""
    agent_dir, insert_dir = _resolve_dirs(root)
    hook_name = str(event.get("hook_event_name") or "PostToolUse").strip()
    if hook_name not in _VALID_HOOK_EVENTS:
        hook_name = "PostToolUse"

    if _is_subagent_or_foreign_session(agent_dir, event):
        return {}

    candidates = _collect_candidates(agent_dir, insert_dir)
    if not candidates:
        return {}

    injected_blocks: List[str] = []
    used_bytes = 0
    now = time.time()

    for mid, body in candidates:
        if (insert_dir / f"claim-{mid}").exists():
            continue
        block = f"[Orch message {mid}]\n{body}"
        sep_bytes = 2 if injected_blocks else 0
        block_bytes = len(block.encode("utf-8"))
        if used_bytes + sep_bytes + block_bytes >= MAX_ADDITIONAL_CONTEXT_BYTES:
            continue
        if not _atomic_claim(insert_dir, mid):
            continue
        injected_blocks.append(block)
        used_bytes += sep_bytes + block_bytes
        _append_receipt(
            insert_dir,
            agent_dir,
            {
                "id": mid,
                "at": now,
                "backend": backend,
                "hook_event_name": hook_name,
                "tool_name": str(event.get("tool_name") or ""),
                "tool_use_id": str(event.get("tool_use_id") or ""),
                "session_id": str(event.get("session_id") or ""),
                "delivery_target": "steer",
                "receipt": "claimed_mid_turn",
            },
        )

    if not injected_blocks:
        return {}

    return {
        "hookSpecificOutput": {
            "hookEventName": hook_name,
            "additionalContext": "\n\n".join(injected_blocks),
        }
    }


def main(argv: List[str]) -> int:
    if len(argv) < 2:
        return 0
    root = Path(argv[1]).resolve()
    backend = argv[2] if len(argv) >= 3 else ""
    try:
        raw = sys.stdin.read()
        event = json.loads(raw) if raw.strip() else {}
    except Exception:  # noqa: BLE001
        return 0
    if not isinstance(event, dict):
        return 0
    result = claim_pending_steers(root, event, backend=backend)
    if result:
        sys.stdout.write(json.dumps(result, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
