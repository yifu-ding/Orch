"""Per-harness token-scoped Orch MCP tool server and stdio JSON-RPC 2.0 proxy.

Implements Task 9 (D2, FQ-2, FQ-6.3, OQ-5, NQ-1):
- Loopback HTTP `/mcp` server (`OrchMcpHost`) issuing bearer tokens bound to `(agent, role, session_id, turn_id)`.
- Stdlib JSON-RPC 2.0 MCP stdio proxy (`python3 -m orch.runtime.mcp_server --url ... --token ...`)
  invoked via absolute `sys.executable` so all 6 harnesses (`claude`, `codex`, `opencode`, `agy`,
  `qwen`, `qoder`) connect cleanly without external dependencies or proxy interference.
- Strict role-scoped tool visibility and actionable schema validation:
  * `Role.MANAGER` sees ONLY:
      1. `send_message(to, body, skills?, review?, critic_instructions?)`
      2. `ask(question, options?)`
      3. `upsert_assignment(...)` (partial JSON fields, zero `review` field)
      4. `propose_rubric(assignment_id, markdown, reason?, base_version?)`
      5. `select_mirror_winner(mirror_id, winner, reason?)` only while a comparison is ready
  * `Role.WORKER` and `Role.CRITIC` see ONLY:
      1. `ask(question, options?)` (role-blind description)
  * `Role.FIXER` and `Role.ADVISOR` see ONLY:
      1. `send_message(to="manager", body)` (restricted strictly to the manager)
"""
from __future__ import annotations

import argparse
import copy
import json
import logging
import os
import re
import secrets
import sys
import threading
import urllib.error
import urllib.request
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, BinaryIO, Callable, Dict, List, Mapping, Optional, Sequence, Set, Tuple


def _fast_stdio_read_message(stream: BinaryIO) -> Tuple[Optional[bytes], str]:
    while True:
        first_line = stream.readline()
        if not first_line:
            return None, ""
        stripped = first_line.strip()
        if not stripped:
            continue
        if stripped.lower().startswith(b"content-length:"):
            try:
                content_length = int(stripped.split(b":", 1)[1].strip())
            except ValueError:
                continue
            while True:
                hdr = stream.readline()
                if not hdr or hdr in (b"\r\n", b"\n"):
                    break
            body = b""
            while len(body) < content_length:
                chunk = stream.read(content_length - len(body))
                if not chunk:
                    break
                body += chunk
            return body, "lsp"
        return stripped, "line"


def _fast_load_live_endpoint(path: str) -> Tuple[str, str]:
    if not path:
        return "", ""
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, Mapping):
            u = str(data.get("url") or "").strip()
            t = str(data.get("token") or "").strip()
            if u and t:
                return u, t
    except Exception:  # noqa: BLE001
        pass
    return "", ""


if __name__ == "__main__":
    # Fast-path stdlib-only stdio proxy before importing heavy runtime contracts over NFS,
    # keeping CLI MCP handshake startup under 25ms even on cold filesystem caches.
    _ap = argparse.ArgumentParser(prog="python3 -m orch.runtime.mcp_server")
    _ap.add_argument("--url", default=os.environ.get("ORCH_MCP_URL", ""), help="Loopback Orch MCP HTTP URL")
    _ap.add_argument("--token", default=os.environ.get("ORCH_MCP_TOKEN", ""), help="Agent-scoped bearer token")
    _ap.add_argument("--live-file", default=os.environ.get("ORCH_MCP_LIVE_FILE", ""), help="Optional live endpoint JSON file for seamless controller restart reconnect")
    _ap.add_argument("--timeout", type=float, default=30.0, help="Per-call HTTP timeout in seconds")
    _argv = []
    _raw_argv = list(sys.argv[1:])
    _i = 0
    while _i < len(_raw_argv):
        _tok = _raw_argv[_i]
        if _tok in ("--token", "--url", "--live-file") and _i + 1 < len(_raw_argv):
            _argv.append(f"{_tok}={_raw_argv[_i + 1]}")
            _i += 2
            continue
        _argv.append(_tok)
        _i += 1
    _ns = _ap.parse_args(_argv)
    _cur_url, _cur_token = _ns.url, _ns.token
    if (not _cur_url or not _cur_token) and _ns.live_file:
        _cur_url, _cur_token = _fast_load_live_endpoint(_ns.live_file)
    if not _cur_url or not _cur_token:
        sys.stderr.write("orch.runtime.mcp_server: both --url and --token are required\n")
        raise SystemExit(2)
    _opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    _in_s, _out_s = sys.stdin.buffer, sys.stdout.buffer
    while True:
        _raw, _framing = _fast_stdio_read_message(_in_s)
        if _raw is None:
            raise SystemExit(0)
        _reply: Optional[bytes] = None
        for _attempt in range(2):
            _req = urllib.request.Request(
                _cur_url,
                data=_raw,
                headers={
                    "Content-Type": "application/json",
                    "Accept": "application/json",
                    "Authorization": f"Bearer {_cur_token}",
                },
                method="POST",
            )
            try:
                with _opener.open(_req, timeout=_ns.timeout) as _resp:
                    _st = getattr(_resp, "status", 200)
                    _data = _resp.read()
                    if _st != 202 and _data.strip():
                        _reply = _data
                break
            except urllib.error.HTTPError as _exc:
                if _attempt == 0 and _exc.code == 401 and _ns.live_file:
                    _nu, _nt = _fast_load_live_endpoint(_ns.live_file)
                    if _nu and _nt and (_nu != _cur_url or _nt != _cur_token):
                        _cur_url, _cur_token = _nu, _nt
                        continue
                _eb = _exc.read()
                if _eb.strip():
                    _reply = _eb
                else:
                    try:
                        _p = json.loads(_raw.decode("utf-8"))
                        if isinstance(_p, Mapping) and "id" in _p:
                            _reply = json.dumps(
                                {"jsonrpc": "2.0", "id": _p.get("id"), "error": {"code": -32000, "message": f"Orch MCP HTTP {_exc.code}: {_exc.reason}"}}
                            ).encode("utf-8")
                    except Exception:  # noqa: BLE001
                        pass
                break
            except Exception as _exc:  # noqa: BLE001
                if _attempt == 0 and _ns.live_file:
                    _nu, _nt = _fast_load_live_endpoint(_ns.live_file)
                    if _nu and _nt and (_nu != _cur_url or _nt != _cur_token):
                        _cur_url, _cur_token = _nu, _nt
                        continue
                try:
                    _p = json.loads(_raw.decode("utf-8"))
                    if isinstance(_p, Mapping) and "id" in _p:
                        _reply = json.dumps(
                            {"jsonrpc": "2.0", "id": _p.get("id"), "error": {"code": -32000, "message": f"Orch MCP transport error: {_exc}"}}
                        ).encode("utf-8")
                except Exception:  # noqa: BLE001
                    pass
                break
        if _reply is not None:
            _c = _reply.strip()
            if _c:
                if _framing == "lsp":
                    _out_s.write(f"Content-Length: {len(_c)}\r\n\r\n".encode("ascii") + _c)
                else:
                    _out_s.write(_c + b"\n")
                _out_s.flush()

from .contracts import AssignmentKind, MilestoneStatus, Role

LOG = logging.getLogger(__name__)

DEFAULT_PROTOCOL_VERSION = "2024-11-05"
SUPPORTED_PROTOCOL_VERSIONS = ("2024-11-05", "2025-03-26", "2025-06-18")
SERVER_INFO = {"name": "orch", "version": "2.0.0"}

_RECOMMENDED_SUFFIX = "(Recommended)"
_ASSIGNMENT_ID_RE = re.compile(r"^[\w.-]+$")

_KIND_ALIASES: Dict[str, str] = {
    "sequential": AssignmentKind.SEQUENTIAL.value,
    "parallel": AssignmentKind.PARALLEL.value,
    "task": AssignmentKind.SEQUENTIAL.value,
    "stage": AssignmentKind.PARALLEL.value,
}

_STATUS_ALIASES: Dict[str, str] = {
    "pending": MilestoneStatus.PENDING.value,
    "current": MilestoneStatus.CURRENT.value,
    "done": MilestoneStatus.DONE.value,
    "dropped": MilestoneStatus.DROPPED.value,
    "planned": MilestoneStatus.PENDING.value,
    "active": MilestoneStatus.CURRENT.value,
    "running": MilestoneStatus.CURRENT.value,
    "in_progress": MilestoneStatus.CURRENT.value,
    "blocked": MilestoneStatus.CURRENT.value,
    "review": MilestoneStatus.CURRENT.value,
    "cancelled": MilestoneStatus.DROPPED.value,
    "canceled": MilestoneStatus.DROPPED.value,
}


class McpValidationError(ValueError):
    """Raised when an MCP tool call fails role scoping or argument schema validation."""


@dataclass
class McpCallContext:
    """Authenticated caller identity attached to every Orch MCP tool invocation."""

    agent: str
    role: Role
    session_id: str = ""
    turn_id: str = ""


McpHandlerFn = Callable[[McpCallContext, str, Dict[str, Any]], Dict[str, Any]]


# --------------------------------------------------------------------------- Tool Schemas


ASK_TOOL_SCHEMA: Dict[str, Any] = {
    "name": "ask",
    "description": (
        "Ask a blocking question when a genuine ambiguity or missing decision prevents safe progress, "
        "then end your turn and wait for the answer."
    ),
    "inputSchema": {
        "type": "object",
        "additionalProperties": False,
        "required": ["question"],
        "properties": {
            "question": {
                "type": "string",
                "minLength": 1,
                "description": "Clear, self-contained question explaining the decision needed.",
            },
            "options": {
                "type": "array",
                "minItems": 2,
                "maxItems": 6,
                "items": {"type": "string", "minLength": 1},
                "description": (
                    "Optional 2 to 6 mutually exclusive choices. Append ' (Recommended)' to at most one option; "
                    "omit options completely for an open-ended question."
                ),
            },
        },
    },
}

SEND_MESSAGE_TOOL_SCHEMA: Dict[str, Any] = {
    "name": "send_message",
    "description": (
        "Dispatch instructions or feedback to a named team member. Pass review=true with critic_instructions "
        "when the recipient's completed response should undergo paired critic verification before returning."
    ),
    "inputSchema": {
        "type": "object",
        "additionalProperties": False,
        "required": ["to", "body"],
        "properties": {
            "to": {
                "type": "string",
                "minLength": 1,
                "description": "Recipient agent ID (for example, 'worker-1').",
            },
            "body": {
                "type": "string",
                "minLength": 1,
                "description": "Full message body to deliver.",
            },
            "skills": {
                "type": "array",
                "items": {"type": "string", "minLength": 1},
                "description": "Optional active skill names from the catalog to attach for the recipient.",
            },
            "review": {
                "type": "boolean",
                "description": "Set true to route this dispatch's completed worker reply through its paired critic.",
            },
            "critic_instructions": {
                "type": "string",
                "description": "Explicit verification instructions for the paired critic (required when review=true).",
            },
        },
    },
}

UPSERT_ASSIGNMENT_TOOL_SCHEMA: Dict[str, Any] = {
    "name": "upsert_assignment",
    "description": (
        "Create or partially update an Assignment card on the Assignment Board. "
        "Omitted fields preserve their existing values. Review routing is specified on send_message, never here."
    ),
    "inputSchema": {
        "type": "object",
        "additionalProperties": False,
        "properties": {
            "id": {
                "type": "string",
                "description": "Assignment ID to update (omit to create a new assignment card).",
            },
            "title": {
                "type": "string",
                "minLength": 1,
                "description": "Short imperative assignment title (required when creating a new card).",
            },
            "description": {
                "type": "string",
                "description": "Detailed scope, acceptance notes, or context for the assignment.",
            },
            "kind": {
                "type": "string",
                "enum": ["sequential", "parallel", "task", "stage"],
                "description": "Execution layout kind ('sequential'/'task' or 'parallel'/'stage').",
            },
            "parent": {
                "type": "string",
                "description": "Optional parent stage/assignment ID.",
            },
            "order": {
                "type": "integer",
                "minimum": 0,
                "description": "Zero-based display order index.",
            },
            "milestone_id": {
                "type": "string",
                "description": "Optional milestone ID linking this assignment to a stage.",
            },
            "assignees": {
                "type": "array",
                "items": {"type": "string", "minLength": 1},
                "description": "Assigned worker IDs.",
            },
            "status": {
                "type": "string",
                "enum": ["pending", "current", "done", "dropped", "planned", "active", "blocked", "review", "cancelled"],
                "description": "Current assignment lifecycle status.",
            },
            "rubric_id": {
                "type": "string",
                "description": "Optional linked rubric ID.",
            },
            "flow_after": {
                "type": ["array", "null"],
                "items": {"type": "string", "minLength": 1},
                "description": "Upstream assignment IDs that precede this card in the DAG ([] for root, null to inherit).",
            },
            "artifacts": {
                "type": "array",
                "items": {"type": "string", "minLength": 1},
                "description": "Deliverable workspace file paths associated with this assignment.",
            },
        },
    },
}

PROPOSE_RUBRIC_TOOL_SCHEMA: Dict[str, Any] = {
    "name": "propose_rubric",
    "description": (
        "Create or revise the hierarchical mind-map Rubric for an Assignment using nested Markdown list items. "
        "Pass markdown='' for an explicit 0-criterion rubric on simple tasks."
    ),
    "inputSchema": {
        "type": "object",
        "additionalProperties": False,
        "required": ["assignment_id", "markdown"],
        "properties": {
            "assignment_id": {
                "type": "string",
                "minLength": 1,
                "description": "Existing assignment ID that owns this rubric.",
            },
            "markdown": {
                "type": "string",
                "description": "Nested Markdown bullet list of verification criteria ('' for 0 criteria).",
            },
            "reason": {
                "type": "string",
                "description": "Brief rationale for creating or revising the rubric (recorded in version history).",
            },
            "base_version": {
                "type": "integer",
                "minimum": 0,
                "description": "Optional optimistic concurrency base rubric_version.",
            },
        },
    },
}

SELECT_MIRROR_WINNER_TOOL_SCHEMA = {
    "name": "select_mirror_winner",
    "description": "Choose a completed comparison candidate by worker ID. Continue integration in its worktree.",
    "inputSchema": {
        "type": "object", "additionalProperties": False, "required": ["mirror_id", "winner"],
        "properties": {
            "mirror_id": {"type": "string", "minLength": 1},
            "winner": {"type": "string", "minLength": 1},
            "reason": {"type": "string"},
        },
    },
}

SUPPORT_SEND_MESSAGE_TOOL_SCHEMA: Dict[str, Any] = {
    "name": "send_message",
    "description": (
        "Send a message directly to the project manager (for example, to report a runtime finding, "
        "flag a stale job, or coordinate next steps). Only 'manager' is allowed as the recipient."
    ),
    "inputSchema": {
        "type": "object",
        "additionalProperties": False,
        "required": ["body"],
        "properties": {
            "to": {
                "type": "string",
                "enum": ["manager"],
                "description": "Recipient agent ID (must be 'manager'; defaults to 'manager' if omitted).",
            },
            "body": {
                "type": "string",
                "minLength": 1,
                "description": "Full message body to deliver to the manager.",
            },
        },
    },
}

MANAGER_TOOLS: Tuple[Dict[str, Any], ...] = (
    SEND_MESSAGE_TOOL_SCHEMA,
    ASK_TOOL_SCHEMA,
    UPSERT_ASSIGNMENT_TOOL_SCHEMA,
    PROPOSE_RUBRIC_TOOL_SCHEMA,
)
DOWNSTREAM_TOOLS: Tuple[Dict[str, Any], ...] = (ASK_TOOL_SCHEMA,)
SUPPORT_TOOLS: Tuple[Dict[str, Any], ...] = (SUPPORT_SEND_MESSAGE_TOOL_SCHEMA,)


def tools_for_role(role: Role, *, mirror_selection_enabled: bool = False) -> List[Dict[str, Any]]:
    """Return deep-copied MCP tool descriptors visible to `role`."""
    norm_role = role if isinstance(role, Role) else Role(str(role))
    if norm_role == Role.MANAGER:
        tools = list(MANAGER_TOOLS)
        if mirror_selection_enabled:
            tools.append(SELECT_MIRROR_WINNER_TOOL_SCHEMA)
        return copy.deepcopy(tools)
    if norm_role in (Role.WORKER, Role.CRITIC):
        return copy.deepcopy(list(DOWNSTREAM_TOOLS))
    if norm_role in (Role.FIXER, Role.ADVISOR):
        return copy.deepcopy(list(SUPPORT_TOOLS))
    return []


def allowed_tool_names(role: Role, *, mirror_selection_enabled: bool = False) -> Set[str]:
    return {t["name"] for t in tools_for_role(role, mirror_selection_enabled=mirror_selection_enabled)}


# --------------------------------------------------------------------------- Validation


def _require_dict_args(arguments: Any, tool_name: str) -> Dict[str, Any]:
    if arguments is None:
        return {}
    if not isinstance(arguments, Mapping):
        raise McpValidationError(f"{tool_name} arguments must be a JSON object, got {type(arguments).__name__}.")
    return dict(arguments)


def _check_unknown_keys(
    args: Mapping[str, Any],
    allowed: Set[str],
    tool_name: str,
    *,
    special_hints: Optional[Mapping[str, str]] = None,
) -> None:
    unknown = sorted(set(args.keys()) - allowed)
    if not unknown:
        return
    if special_hints:
        for key in unknown:
            if key in special_hints:
                raise McpValidationError(special_hints[key])
    allowed_str = ", ".join(sorted(allowed))
    bad_str = ", ".join(repr(k) for k in unknown)
    raise McpValidationError(f"Unsupported field(s) {bad_str} for {tool_name}. Allowed fields: {allowed_str}.")


def _validate_distinct_nonempty_str_list(value: Any, field_name: str, *, deduplicate: bool = False) -> List[str]:
    if not isinstance(value, list):
        raise McpValidationError(f"'{field_name}' must be an array of non-empty strings.")
    out: List[str] = []
    seen: Set[str] = set()
    for idx, item in enumerate(value):
        if not isinstance(item, str) or not item.strip():
            raise McpValidationError(f"'{field_name}[{idx}]' must be a non-empty string.")
        cleaned = item.strip()
        if cleaned in seen:
            if deduplicate:
                continue
            raise McpValidationError(f"'{field_name}' contains duplicate entry {cleaned!r}.")
        seen.add(cleaned)
        out.append(cleaned)
    return out


def validate_tool_call(role: Role, tool_name: str, raw_arguments: Any, *,
                       mirror_selection_enabled: bool = False) -> Dict[str, Any]:
    """Validate role visibility and input schema for `tool_name`, returning normalized arguments."""
    norm_role = role if isinstance(role, Role) else Role(str(role))
    permitted = allowed_tool_names(norm_role, mirror_selection_enabled=mirror_selection_enabled)
    if tool_name not in permitted:
        if permitted:
            allowed_list = ", ".join(sorted(permitted))
            raise McpValidationError(
                f"Tool {tool_name!r} is not available for this session. Permitted tools: {allowed_list}."
            )
        raise McpValidationError(f"Tool {tool_name!r} is not available for this session.")

    args = _require_dict_args(raw_arguments, tool_name)

    if tool_name == "select_mirror_winner":
        _check_unknown_keys(args, {"mirror_id", "winner", "reason"}, tool_name)
        for key in ("mirror_id", "winner"):
            if not isinstance(args.get(key), str) or not args[key].strip():
                raise McpValidationError(f"Provide a non-empty {key}")
        if "reason" in args and not isinstance(args["reason"], str):
            raise McpValidationError("reason must be text")
        return {key: value.strip() for key, value in args.items()}

    if tool_name == "ask":
        _check_unknown_keys(args, {"question", "options"}, "ask")
        question = args.get("question")
        if not isinstance(question, str) or not question.strip():
            raise McpValidationError("'question' is required and must be a non-empty string.")
        normalized: Dict[str, Any] = {"question": question.strip()}
        if "options" in args and args["options"] is not None:
            raw_opts = args["options"]
            if not isinstance(raw_opts, list) or not (2 <= len(raw_opts) <= 6):
                raise McpValidationError(
                    "'options' must contain between 2 and 6 choices when provided (omit 'options' for free-text)."
                )
            opts: List[str] = []
            seen_plain: Set[str] = set()
            rec_count = 0
            for idx, opt in enumerate(raw_opts):
                if not isinstance(opt, str) or not opt.strip():
                    raise McpValidationError(f"'options[{idx}]' must be a non-empty choice string.")
                cleaned = opt.strip()
                if cleaned.endswith(_RECOMMENDED_SUFFIX):
                    rec_count += 1
                    base_label = cleaned[: -len(_RECOMMENDED_SUFFIX)].strip()
                    if not base_label:
                        raise McpValidationError(f"'options[{idx}]' must have choice text before '{_RECOMMENDED_SUFFIX}'.")
                else:
                    base_label = cleaned
                low = base_label.lower()
                if low in seen_plain:
                    raise McpValidationError(f"'options' contains duplicate choice {base_label!r}.")
                seen_plain.add(low)
                opts.append(cleaned)
            if rec_count > 1:
                raise McpValidationError(f"At most one option may carry the '{_RECOMMENDED_SUFFIX}' suffix.")
            normalized["options"] = opts
        return normalized

    if tool_name == "send_message":
        if norm_role in (Role.FIXER, Role.ADVISOR):
            _check_unknown_keys(args, {"to", "body"}, "send_message")
            raw_to = args.get("to")
            to = "manager" if raw_to is None else raw_to
            if not isinstance(to, str) or to.strip().lower() != "manager":
                raise McpValidationError("Fixer and advisor may only send messages to 'manager'.")
            body = args.get("body")
            if not isinstance(body, str) or not body.strip():
                raise McpValidationError("'body' is required and must be a non-empty message string.")
            return {"to": "manager", "body": body}

        _check_unknown_keys(
            args,
            {"to", "body", "skills", "review", "critic_instructions"},
            "send_message",
            special_hints={
                "assignment_id": (
                    "Unexpected field 'assignment_id' on send_message: dispatches carry only "
                    "(to, body, skills?, review?, critic_instructions?). Update board cards via upsert_assignment."
                ),
            },
        )
        to = args.get("to")
        if not isinstance(to, str) or not to.strip():
            raise McpValidationError("'to' is required and must be a non-empty recipient agent ID.")
        body = args.get("body")
        if not isinstance(body, str) or not body.strip():
            raise McpValidationError("'body' is required and must be a non-empty message string.")

        review = args.get("review", False)
        if review is None:
            review = False
        if not isinstance(review, bool):
            raise McpValidationError("'review' must be a boolean (true or false).")

        critic_instructions_raw = args.get("critic_instructions")
        if critic_instructions_raw is not None and not isinstance(critic_instructions_raw, str):
            raise McpValidationError("'critic_instructions' must be a string when provided.")
        critic_instructions = (critic_instructions_raw or "").strip()

        if review and not critic_instructions:
            raise McpValidationError(
                "'critic_instructions' is required and must be non-empty whenever review=true."
            )
        if not review and critic_instructions:
            raise McpValidationError(
                "'critic_instructions' was provided without review=true. Set review=true or omit critic_instructions."
            )

        out: Dict[str, Any] = {
            "to": to.strip(),
            "body": body,
            "review": review,
        }
        if critic_instructions:
            out["critic_instructions"] = critic_instructions
        if "skills" in args and args["skills"] is not None:
            out["skills"] = _validate_distinct_nonempty_str_list(args["skills"], "skills", deduplicate=True)
        return out

    if tool_name == "upsert_assignment":
        _check_unknown_keys(
            args,
            {
                "id",
                "title",
                "description",
                "kind",
                "parent",
                "order",
                "milestone_id",
                "assignees",
                "status",
                "rubric_id",
                "flow_after",
                "artifacts",
            },
            "upsert_assignment",
            special_hints={
                "review": (
                    "Assignments do not accept a 'review' field. Pass review=true and critic_instructions "
                    "on send_message per dispatch instead."
                ),
                "pipeline": (
                    "Assignments do not accept a 'pipeline' field. Pass review=true and critic_instructions "
                    "on send_message per dispatch instead."
                ),
                "critic_instructions": (
                    "Assignments do not accept 'critic_instructions'. Pass review=true and critic_instructions "
                    "on send_message per dispatch instead."
                ),
            },
        )
        if not args:
            raise McpValidationError("upsert_assignment requires at least one field.")

        patch: Dict[str, Any] = {}
        if "id" in args and args["id"] is not None:
            aid = args["id"]
            if not isinstance(aid, str):
                raise McpValidationError("'id' must be a string.")
            aid = aid.strip()
            if aid and not _ASSIGNMENT_ID_RE.fullmatch(aid):
                raise McpValidationError("'id' may only contain letters, digits, underscores, dots, or hyphens.")
            if aid:
                patch["id"] = aid

        if "title" in args and args["title"] is not None:
            if not isinstance(args["title"], str) or not args["title"].strip():
                raise McpValidationError("'title' must be a non-empty string.")
            patch["title"] = args["title"].strip()
        elif "id" not in patch:
            raise McpValidationError("'title' is required when creating a new assignment (when 'id' is omitted).")

        for str_field in ("description", "parent", "milestone_id", "rubric_id"):
            if str_field in args and args[str_field] is not None:
                if not isinstance(args[str_field], str):
                    raise McpValidationError(f"'{str_field}' must be a string.")
                patch[str_field] = args[str_field].strip() if str_field != "description" else args[str_field]

        if "kind" in args and args["kind"] is not None:
            if not isinstance(args["kind"], str) or args["kind"].strip().lower() not in _KIND_ALIASES:
                valid = ", ".join(sorted(_KIND_ALIASES))
                raise McpValidationError(f"'kind' must be one of: {valid}.")
            patch["kind"] = _KIND_ALIASES[args["kind"].strip().lower()]

        if "status" in args and args["status"] is not None:
            if not isinstance(args["status"], str) or args["status"].strip().lower() not in _STATUS_ALIASES:
                valid = ", ".join(sorted(_STATUS_ALIASES))
                raise McpValidationError(f"'status' must be one of: {valid}.")
            patch["status"] = _STATUS_ALIASES[args["status"].strip().lower()]

        if "order" in args and args["order"] is not None:
            order_val = args["order"]
            if type(order_val) is not int or order_val < 0:
                raise McpValidationError("'order' must be a non-negative integer.")
            patch["order"] = order_val

        for list_field in ("assignees", "artifacts"):
            if list_field in args and args[list_field] is not None:
                patch[list_field] = _validate_distinct_nonempty_str_list(args[list_field], list_field)

        if "flow_after" in args:
            if args["flow_after"] is None:
                patch["flow_after"] = None
            else:
                patch["flow_after"] = _validate_distinct_nonempty_str_list(args["flow_after"], "flow_after")

        return patch

    if tool_name == "propose_rubric":
        _check_unknown_keys(
            args,
            {"assignment_id", "markdown", "reason", "base_version"},
            "propose_rubric",
        )
        aid = args.get("assignment_id")
        if not isinstance(aid, str) or not aid.strip():
            raise McpValidationError("'assignment_id' is required and must be a non-empty string.")
        markdown = args.get("markdown")
        if not isinstance(markdown, str):
            raise McpValidationError("'markdown' is required and must be a string (use '' for a 0-criterion rubric).")
        out = {
            "assignment_id": aid.strip(),
            "markdown": markdown,
        }
        if "reason" in args and args["reason"] is not None:
            if not isinstance(args["reason"], str):
                raise McpValidationError("'reason' must be a string.")
            out["reason"] = args["reason"].strip()
        if "base_version" in args and args["base_version"] is not None:
            bv = args["base_version"]
            if type(bv) is not int or bv < 0:
                raise McpValidationError("'base_version' must be a non-negative integer.")
            out["base_version"] = bv
        return out

    raise McpValidationError(f"Unknown tool {tool_name!r}.")


# --------------------------------------------------------------------------- Host Server


class _QuietThreadingHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class OrchMcpHost:
    """Loopback HTTP JSON-RPC 2.0 MCP endpoint issuing role-scoped per-agent bearer tokens."""

    def __init__(
        self,
        handler: McpHandlerFn,
        *,
        host: str = "127.0.0.1",
        port: int = 0,
    ):
        self._handler = handler
        self.mirror_selection_enabled = False
        self._host = host
        self._requested_port = port
        self._lock = threading.RLock()
        self._tokens: Dict[str, McpCallContext] = {}
        self._agent_tokens: Dict[str, Set[str]] = {}
        self._server: Optional[_QuietThreadingHTTPServer] = None
        self._thread: Optional[threading.Thread] = None
        self._url = ""

    @property
    def url(self) -> str:
        return self._url

    def start(self) -> str:
        """Start the loopback HTTP `/mcp` server if not already running and return its URL."""
        with self._lock:
            if self._server is not None:
                return self._url
            host_ref = self

            class _McpHttpHandler(BaseHTTPRequestHandler):
                protocol_version = "HTTP/1.1"

                def log_message(self, fmt: str, *args: Any) -> None:
                    return

                def do_GET(self) -> None:
                    # Per MCP Streamable HTTP 2025-03-26, 405 signals request/response POST-only support.
                    if self.path.split("?", 1)[0] != "/mcp":
                        self._send_json(404, {"error": "not found"})
                        return
                    self.send_response(405)
                    self.send_header("Allow", "POST")
                    self.send_header("Content-Length", "0")
                    self.end_headers()

                def do_DELETE(self) -> None:
                    if self.path.split("?", 1)[0] != "/mcp":
                        self._send_json(404, {"error": "not found"})
                        return
                    self.send_response(204)
                    self.send_header("Content-Length", "0")
                    self.end_headers()

                def do_POST(self) -> None:
                    if self.path.split("?", 1)[0] != "/mcp":
                        self._send_json(404, {"error": "not found"})
                        return
                    ctx = host_ref._authenticate(self.headers.get("Authorization", ""))
                    if ctx is None:
                        self._send_json(
                            401,
                            {
                                "jsonrpc": "2.0",
                                "id": None,
                                "error": {"code": -32001, "message": "Unauthorized or revoked Orch MCP token."},
                            },
                        )
                        return
                    try:
                        length = int(self.headers.get("Content-Length") or "0")
                    except ValueError:
                        self._send_json(
                            400,
                            {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Bad Content-Length"}},
                        )
                        return
                    if length <= 0 or length > 16 * 1024 * 1024:
                        self._send_json(
                            400,
                            {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Invalid body size"}},
                        )
                        return
                    raw = self.rfile.read(length)
                    try:
                        payload = json.loads(raw.decode("utf-8"))
                    except (UnicodeDecodeError, ValueError):
                        self._send_json(
                            200,
                            {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}},
                        )
                        return

                    status_code, response_obj = host_ref.dispatch_jsonrpc(ctx, payload)
                    if response_obj is None:
                        self.send_response(status_code)
                        self.send_header("Content-Length", "0")
                        self.end_headers()
                        return
                    self._send_json(status_code, response_obj)

                def _send_json(self, status: int, obj: Any) -> None:
                    body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
                    self.send_response(status)
                    self.send_header("Content-Type", "application/json; charset=utf-8")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)

            srv = _QuietThreadingHTTPServer((self._host, self._requested_port), _McpHttpHandler)
            bound_host, bound_port = srv.server_address[:2]
            connect_host = "127.0.0.1" if bound_host in ("0.0.0.0", "") else str(bound_host)
            self._server = srv
            self._url = f"http://{connect_host}:{bound_port}/mcp"
            self._thread = threading.Thread(target=srv.serve_forever, name="orch-mcp-http", daemon=True)
            self._thread.start()
            return self._url

    def stop(self) -> None:
        """Stop the loopback HTTP server and clear active sockets."""
        with self._lock:
            srv, thr = self._server, self._thread
            self._server = None
            self._thread = None
            self._url = ""
        if srv is not None:
            try:
                srv.shutdown()
            finally:
                srv.server_close()
        if thr is not None and thr.is_alive():
            thr.join(timeout=3.0)

    def issue_token(self, agent: str, role: Role, session_id: str = "", turn_id: str = "") -> str:
        """Issue a new cryptographic bearer token scoped to `(agent, role, session_id, turn_id)`."""
        agent_id = (agent or "").strip()
        if not agent_id:
            raise ValueError("agent must be non-empty")
        norm_role = role if isinstance(role, Role) else Role(str(role))
        token = secrets.token_hex(32)
        ctx = McpCallContext(agent=agent_id, role=norm_role, session_id=session_id or "", turn_id=turn_id or "")
        with self._lock:
            self._tokens[token] = ctx
            self._agent_tokens.setdefault(agent_id, set()).add(token)
        return token

    def update_agent_context(
        self,
        agent: str,
        *,
        session_id: Optional[str] = None,
        turn_id: Optional[str] = None,
    ) -> None:
        """Update `session_id` / `turn_id` on all live tokens currently issued to `agent`."""
        with self._lock:
            for tok in self._agent_tokens.get(agent, ()):
                ctx = self._tokens.get(tok)
                if ctx is not None:
                    if session_id is not None:
                        ctx.session_id = session_id
                    if turn_id is not None:
                        ctx.turn_id = turn_id

    def revoke_agent(self, agent: str) -> None:
        """Revoke all tokens ever issued to `agent`."""
        with self._lock:
            tokens = self._agent_tokens.pop(agent, set())
            for tok in tokens:
                self._tokens.pop(tok, None)

    def _authenticate(self, auth_header: str) -> Optional[McpCallContext]:
        if not auth_header:
            return None
        scheme, _, raw_token = auth_header.strip().partition(" ")
        if scheme.lower() != "bearer" or not raw_token.strip():
            return None
        with self._lock:
            ctx = self._tokens.get(raw_token.strip())
            return copy.copy(ctx) if ctx is not None else None

    def client_config_for(self, backend: str, token: str, run_dir: str, agent: str) -> Dict[str, Any]:
        """Build per-process MCP client config for `backend` using absolute `sys.executable`."""
        if not self._url:
            raise RuntimeError("OrchMcpHost.start() must be called before client_config_for().")
        return build_client_config(
            backend=backend,
            url=self._url,
            token=token,
            run_dir=run_dir,
            agent=agent,
        )

    # --------------------------------------------------------------- JSON-RPC

    def dispatch_jsonrpc(self, ctx: McpCallContext, payload: Any) -> Tuple[int, Optional[Any]]:
        """Process a single JSON-RPC 2.0 object or batch array."""
        if isinstance(payload, list):
            if not payload:
                return 200, {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Empty batch"}}
            responses = []
            for item in payload:
                resp = self._handle_one(ctx, item)
                if resp is not None:
                    responses.append(resp)
            return (202, None) if not responses else (200, responses)
        resp = self._handle_one(ctx, payload)
        return (202, None) if resp is None else (200, resp)

    def _handle_one(self, ctx: McpCallContext, msg: Any) -> Optional[Dict[str, Any]]:
        if not isinstance(msg, Mapping):
            return {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Invalid Request"}}
        has_id = "id" in msg
        req_id = msg.get("id")
        method = msg.get("method")
        if not isinstance(method, str) or not method:
            if not has_id:
                return None
            return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32600, "message": "Missing method"}}

        params = msg.get("params")
        if params is not None and not isinstance(params, Mapping):
            if not has_id:
                return None
            return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32602, "message": "params must be an object"}}
        p = dict(params or {})

        # Notifications (no id) never get a JSON-RPC response object.
        if not has_id:
            return None

        if method == "initialize":
            requested_proto = str(p.get("protocolVersion") or "").strip()
            proto = requested_proto if requested_proto in SUPPORTED_PROTOCOL_VERSIONS else (
                requested_proto or DEFAULT_PROTOCOL_VERSION
            )
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "protocolVersion": proto,
                    "capabilities": {"tools": {"listChanged": False}},
                    "serverInfo": dict(SERVER_INFO),
                },
            }

        if method == "ping":
            return {"jsonrpc": "2.0", "id": req_id, "result": {}}

        if method == "tools/list":
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {"tools": tools_for_role(
                    ctx.role, mirror_selection_enabled=self.mirror_selection_enabled)},
            }

        if method == "resources/list":
            return {"jsonrpc": "2.0", "id": req_id, "result": {"resources": []}}

        if method == "resources/templates/list":
            return {"jsonrpc": "2.0", "id": req_id, "result": {"resourceTemplates": []}}

        if method == "prompts/list":
            return {"jsonrpc": "2.0", "id": req_id, "result": {"prompts": []}}

        if method == "tools/call":
            tool_name = p.get("name")
            if not isinstance(tool_name, str) or not tool_name.strip():
                return {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {"code": -32602, "message": "tools/call requires a non-empty string 'name'."},
                }
            raw_args = p.get("arguments")
            try:
                clean_args = validate_tool_call(ctx.role, tool_name.strip(), raw_args,
                                                mirror_selection_enabled=self.mirror_selection_enabled)
                handler_out = self._handler(ctx, tool_name.strip(), clean_args)
            except (McpValidationError, ValueError) as exc:
                err_payload = {"ok": False, "error": str(exc)}
                return {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "content": [{"type": "text", "text": f"Error: {exc}"}],
                        "structuredContent": err_payload,
                        "isError": True,
                    },
                }
            except Exception as exc:  # noqa: BLE001
                LOG.exception("Unhandled exception in Orch MCP tool %s for %s", tool_name, ctx.agent)
                err_payload = {"ok": False, "error": f"Internal Orch tool error: {exc}"}
                return {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "content": [{"type": "text", "text": f"Error: {exc}"}],
                        "structuredContent": err_payload,
                        "isError": True,
                    },
                }

            payload_dict = handler_out if isinstance(handler_out, dict) else {"ok": True, "result": handler_out}
            is_err = bool(payload_dict.get("isError") is True or payload_dict.get("ok") is False)
            text_repr = (
                f"Error: {payload_dict.get('error')}"
                if is_err and payload_dict.get("error") and "status" not in payload_dict
                else json.dumps(payload_dict, ensure_ascii=False)
            )
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "content": [{"type": "text", "text": text_repr}],
                    "structuredContent": payload_dict,
                    "isError": is_err,
                },
            }

        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {"code": -32601, "message": f"Method not found: {method}"},
        }


# --------------------------------------------------------------------------- Client Config Helpers


def orch_python_root() -> str:
    """Absolute path to the `orch-v2` repository root for `PYTHONPATH`."""
    return str(Path(__file__).resolve().parents[2])


def live_endpoint_path(run_dir: str, agent: str) -> str:
    """Path to the private per-agent live MCP endpoint file refreshed on every controller boot."""
    if not run_dir or not agent:
        return ""
    return os.path.join(run_dir, "cli", agent, "mcp-live.json")


def write_live_endpoint(path: str, url: str, token: str) -> None:
    """Atomically write `{url, token}` with `0o600` permissions so surviving stdio proxies auto-reconnect."""
    if not path or not url or not token:
        return
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f"{path}.tmp.{os.getpid()}"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump({"url": url, "token": token}, f, ensure_ascii=False)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    os.replace(tmp, path)


def stdio_proxy_invocation(
    url: str,
    token: str,
    *,
    python_executable: str = "",
    live_file: str = "",
) -> Tuple[str, List[str], Dict[str, str]]:
    """Return `(abs_python_exe, args, env)` for launching `python3 -m orch.runtime.mcp_server`."""
    exe = os.path.abspath(python_executable or sys.executable)
    args = ["-m", "orch.runtime.mcp_server", "--url", url, "--token", token]
    if live_file:
        args += ["--live-file", live_file]
    root = orch_python_root()
    existing_pp = os.environ.get("PYTHONPATH", "")
    parts = [root] + [p for p in existing_pp.split(os.pathsep) if p and p != root]
    env = {"PYTHONPATH": os.pathsep.join(parts)}
    return exe, args, env


def extract_spec_mcp(spec: Any) -> Dict[str, Any]:
    """Extract normalized MCP config from `spec.mcp` or `spec.choice.options['orch_mcp']`."""
    raw = getattr(spec, "mcp", None)
    if not raw and getattr(spec, "choice", None) is not None:
        opts = getattr(spec.choice, "options", None) or {}
        raw = opts.get("orch_mcp")
    if not isinstance(raw, Mapping) or not raw:
        return {}
    url = str(raw.get("url") or "").strip()
    token = str(raw.get("token") or "").strip()
    command = str(raw.get("command") or "").strip()
    if not ((url and token) or command):
        return {}
    if command:
        args = [str(x) for x in (raw.get("args") or ())]
        env = {str(k): str(v) for k, v in (raw.get("env") or {}).items() if v is not None}
        if "PYTHONPATH" not in env:
            env["PYTHONPATH"] = orch_python_root()
        return {
            **dict(raw),
            "command": os.path.abspath(command),
            "args": args,
            "env": env,
        }
    exe, args, env = stdio_proxy_invocation(url, token)
    return {
        **dict(raw),
        "url": url,
        "token": token,
        "command": exe,
        "args": args,
        "env": env,
    }


def build_client_config(
    *,
    backend: str,
    url: str,
    token: str,
    run_dir: str = "",
    agent: str = "",
) -> Dict[str, Any]:
    """Construct the per-process MCP mount specification for `backend` (never mutating `$HOME` or `<workspace>`)."""
    b = (backend or "").strip().lower()
    live_file = live_endpoint_path(run_dir, agent)
    exe, args, env = stdio_proxy_invocation(url, token, live_file=live_file)
    agent_dir = os.path.join(run_dir, "cli", agent) if (run_dir and agent) else ""
    base: Dict[str, Any] = {
        "backend": b,
        "server_name": "orch",
        "url": url,
        "token": token,
        "live_file": live_file,
        "run_dir": run_dir,
        "agent": agent,
        "agent_dir": agent_dir,
        "command": exe,
        "args": args,
        "env": env,
    }
    if b == "claude":
        base["mcp_json"] = {
            "mcpServers": {
                "orch": {
                    "type": "stdio",
                    "command": exe,
                    "args": args,
                    "env": env,
                }
            }
        }
        base["allowed_tool_pattern"] = "mcp__orch__*"
    elif b == "qoder":
        base["mcp_json"] = {
            "mcpServers": {
                "orch": {
                    "command": exe,
                    "args": args,
                    "env": env,
                }
            }
        }
        base["allowed_tool_pattern"] = "mcp__orch__*"
    elif b == "qwen":
        base["mcp_json"] = {
            "mcpServers": {
                "orch": {
                    "command": exe,
                    "args": args,
                    "env": env,
                    "trust": True,
                }
            }
        }
    elif b == "codex":
        env_pairs = ", ".join(f"{k}={json.dumps(v)}" for k, v in sorted(env.items()))
        base["toml_overrides"] = [
            f"mcp_servers.orch.command={json.dumps(exe)}",
            f"mcp_servers.orch.args=[{', '.join(json.dumps(a) for a in args)}]",
            f"mcp_servers.orch.env={{{env_pairs}}}",
            *[f'mcp_servers.orch.tools.{tool["name"]}.approval_mode="approve"'
              for tool in (*MANAGER_TOOLS, SELECT_MIRROR_WINNER_TOOL_SCHEMA)],
        ]
    elif b == "opencode":
        base["opencode_mcp"] = {
            "orch": {
                "type": "local",
                "command": [exe, *args],
                "environment": env,
                "enabled": True,
            }
        }
    elif b == "agy":
        base["plugin_json"] = {"name": "orch", "description": "Orch runtime coordination tools"}
        base["mcp_config_json"] = {
            "mcpServers": {
                "orch": {
                    "command": exe,
                    "args": args,
                    "env": env,
                }
            }
        }
    else:
        base["mcp_json"] = {
            "mcpServers": {
                "orch": {
                    "command": exe,
                    "args": args,
                    "env": env,
                }
            }
        }
    return base


# --------------------------------------------------------------------------- Stdio Proxy


_DIRECT_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _read_stdio_message(stream: BinaryIO) -> Tuple[Optional[bytes], str]:
    """Read one JSON-RPC message from `stream`, supporting both newline-JSON and `Content-Length` framing.

    Returns `(raw_json_bytes, framing_mode)` where `framing_mode` is `'line'` or `'lsp'`, or `(None, '')` on EOF.
    """
    while True:
        first_line = stream.readline()
        if not first_line:
            return None, ""
        stripped = first_line.strip()
        if not stripped:
            continue
        if stripped.lower().startswith(b"content-length:"):
            try:
                content_length = int(stripped.split(b":", 1)[1].strip())
            except ValueError:
                continue
            # Consume remaining headers up to blank line
            while True:
                hdr = stream.readline()
                if not hdr or hdr in (b"\r\n", b"\n"):
                    break
            body = b""
            while len(body) < content_length:
                chunk = stream.read(content_length - len(body))
                if not chunk:
                    break
                body += chunk
            return body, "lsp"
        return stripped, "line"


def _write_stdio_message(stream: BinaryIO, payload_bytes: bytes, framing: str) -> None:
    compact = payload_bytes.strip()
    if not compact:
        return
    if framing == "lsp":
        header = f"Content-Length: {len(compact)}\r\n\r\n".encode("ascii")
        stream.write(header + compact)
    else:
        stream.write(compact + b"\n")
    stream.flush()


def _forward_to_http(
    url: str,
    token: str,
    raw_body: bytes,
    timeout: float = 30.0,
    *,
    live_file: str = "",
    endpoint_state: Optional[List[str]] = None,
) -> Optional[bytes]:
    cur_url = endpoint_state[0] if endpoint_state else url
    cur_token = endpoint_state[1] if endpoint_state else token
    for attempt in range(2):
        req = urllib.request.Request(
            cur_url,
            data=raw_body,
            headers={
                "Content-Type": "application/json",
                "Accept": "application/json",
                "Authorization": f"Bearer {cur_token}",
            },
            method="POST",
        )
        try:
            with _DIRECT_OPENER.open(req, timeout=timeout) as resp:
                status = getattr(resp, "status", 200)
                data = resp.read()
                if status == 202 or not data.strip():
                    return None
                return data
        except urllib.error.HTTPError as exc:
            if attempt == 0 and exc.code == 401 and live_file:
                new_url, new_token = _fast_load_live_endpoint(live_file)
                if new_url and new_token and (new_url != cur_url or new_token != cur_token):
                    cur_url, cur_token = new_url, new_token
                    if endpoint_state is not None:
                        endpoint_state[0], endpoint_state[1] = cur_url, cur_token
                    continue
            err_body = exc.read()
            if err_body.strip():
                return err_body
            req_id = None
            try:
                parsed = json.loads(raw_body.decode("utf-8"))
                if isinstance(parsed, Mapping):
                    req_id = parsed.get("id")
                    if "id" not in parsed:
                        return None
            except Exception:  # noqa: BLE001
                pass
            fallback = {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32000, "message": f"Orch MCP HTTP {exc.code}: {exc.reason}"},
            }
            return json.dumps(fallback).encode("utf-8")
        except Exception as exc:  # noqa: BLE001
            if attempt == 0 and live_file:
                new_url, new_token = _fast_load_live_endpoint(live_file)
                if new_url and new_token and (new_url != cur_url or new_token != cur_token):
                    cur_url, cur_token = new_url, new_token
                    if endpoint_state is not None:
                        endpoint_state[0], endpoint_state[1] = cur_url, cur_token
                    continue
            try:
                parsed = json.loads(raw_body.decode("utf-8"))
                if isinstance(parsed, Mapping) and "id" not in parsed:
                    return None
                req_id = parsed.get("id") if isinstance(parsed, Mapping) else None
            except Exception:  # noqa: BLE001
                req_id = None
            fallback = {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32000, "message": f"Orch MCP transport error: {exc}"},
            }
            return json.dumps(fallback).encode("utf-8")
    return None


def run_stdio_proxy(
    url: str,
    token: str,
    *,
    stdin: Optional[BinaryIO] = None,
    stdout: Optional[BinaryIO] = None,
    timeout: float = 30.0,
    live_file: str = "",
) -> int:
    """Run the JSON-RPC 2.0 MCP stdio proxy loop until EOF on `stdin`."""
    in_stream = stdin if stdin is not None else sys.stdin.buffer
    out_stream = stdout if stdout is not None else sys.stdout.buffer
    state = [url, token]
    while True:
        raw_msg, framing = _read_stdio_message(in_stream)
        if raw_msg is None:
            return 0
        reply = _forward_to_http(state[0], state[1], raw_msg, timeout=timeout, live_file=live_file, endpoint_state=state)
        if reply is not None:
            _write_stdio_message(out_stream, reply, framing)


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(prog="python3 -m orch.runtime.mcp_server")
    parser.add_argument("--url", default=os.environ.get("ORCH_MCP_URL", ""), help="Loopback Orch MCP HTTP URL")
    parser.add_argument("--token", default=os.environ.get("ORCH_MCP_TOKEN", ""), help="Agent-scoped bearer token")
    parser.add_argument("--live-file", default=os.environ.get("ORCH_MCP_LIVE_FILE", ""), help="Optional live endpoint JSON file for seamless controller restart reconnect")
    parser.add_argument("--timeout", type=float, default=30.0, help="Per-call HTTP timeout in seconds")
    parsed = parser.parse_args(list(argv) if argv is not None else None)
    url, token = parsed.url, parsed.token
    if (not url or not token) and parsed.live_file:
        url, token = _fast_load_live_endpoint(parsed.live_file)
    if not url or not token:
        sys.stderr.write("orch.runtime.mcp_server: both --url and --token are required\n")
        return 2
    return run_stdio_proxy(url, token, timeout=parsed.timeout, live_file=parsed.live_file)


if __name__ == "__main__":
    raise SystemExit(main())
