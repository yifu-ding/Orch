"""User-triggered capability discovery. Never send an agent prompt or reuse an agent session.

Prefer model metadata. Otherwise test each level, even when an invalid control is accepted.
Keep request acceptance separate from verified capability; never treat network or quota errors
as unsupported effort levels. Requests never reuse an agent conversation.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shlex
from dataclasses import replace
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener

import yaml

from .contracts import Choice, ModelInfo

LEVELS = ("none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra")
_SUFFIX = re.compile(r"-(none|minimal|low|medium|high|xhigh|max|ultra)$")


def split_model(choice: Choice) -> Tuple[str, str]:
    match = _SUFFIX.search(choice.model) if choice.backend == "agy" else None
    return (choice.model[:match.start()], match[1]) if match else (choice.model, "")


def effective_choice(choice: Choice, workspace: Path) -> Choice:
    """Resolve Claude's settings layers without changing its files or the running agent.

    CC Switch puts its proxy route in Claude's user settings, which need not be repeated
    in Orch's model entry. Cache identity must use that effective route too.
    """
    if choice.backend != "claude":
        return choice
    inherited = {k: v for k, v in os.environ.items() if k.startswith("ANTHROPIC_")}
    args = choice.options.get("extra_args") or []
    args = shlex.split(args) if isinstance(args, str) else list(args)
    sources = {"user", "project", "local"}
    extra = []
    for i, arg in enumerate(args):
        if arg == "--setting-sources" and i + 1 < len(args):
            sources = set(args[i + 1].split(","))
        elif arg.startswith("--setting-sources="):
            sources = set(arg.split("=", 1)[1].split(","))
        elif arg == "--settings" and i + 1 < len(args):
            extra.append(args[i + 1])
        elif arg.startswith("--settings="):
            extra.append(arg.split("=", 1)[1])
    home = Path(choice.env.get("CLAUDE_CONFIG_DIR") or os.environ.get("CLAUDE_CONFIG_DIR") or Path.home()/".claude").expanduser()
    paths = [("user", home/"settings.json"), ("project", workspace/".claude/settings.json"),
             ("local", workspace/".claude/settings.local.json")]
    data = {}
    for source, path in paths:
        if source in sources and path.is_file():
            try:
                raw = json.loads(path.read_text(encoding="utf-8"))
                data.update(raw.get("env") or {})
            except (OSError, ValueError, TypeError, AttributeError):
                raise ValueError("Could not read Claude settings for effort probing.") from None
    for value in extra:
        try:
            raw = json.loads(value if value.lstrip().startswith("{") else (workspace/Path(value).expanduser()).read_text(encoding="utf-8"))
            data.update(raw.get("env") or {})
        except (OSError, ValueError, TypeError, AttributeError):
            raise ValueError("Could not read the selected Claude settings for effort probing.") from None
    env = {str(k): str(v) for k, v in data.items() if v is not None}
    return replace(choice, env={**env, **inherited, **choice.env})


def identity(choice: Choice) -> str:
    # Include route and request overrides, not labels or credentials. The hash keeps config details private.
    route = [choice.backend, choice.provider, split_model(choice)[0], choice.session_key,
             choice.options.get("app_server_args", []), choice.options.get("executable", "")]
    return hashlib.sha256(json.dumps(route, sort_keys=True).encode()).hexdigest()


def cache_path(workspace: Path) -> Path:
    return workspace / ".orch" / "effort-probes.yaml"


def read_cache(workspace: Path) -> Dict[str, Any]:
    try:
        data = yaml.safe_load(cache_path(workspace).read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, yaml.YAMLError):
        return {}


def overlay(catalog: List[ModelInfo], choices: Dict[str, Choice], workspace: Path) -> List[ModelInfo]:
    cache = read_cache(workspace)
    result = []
    for model in catalog:
        choice = choices.get(model.id)
        if choice is None:
            result.append(model)
            continue
        try:
            choice = effective_choice(choice, workspace)
            route = identity(choice)
        except ValueError:
            route = ""  # broken CLI settings must not stop the controller or validate a stale route
        base, suffix = split_model(choice)
        record = cache.get(route)
        saved_levels = record.get("accepted_levels", record.get("levels")) if isinstance(record, dict) else None
        probed = (isinstance(record, dict) and (record.get("probed") is True or record.get("validated") is True)
                 and isinstance(saved_levels, list)
                 and all(isinstance(e, str) and re.fullmatch(r"[a-z][a-z0-9_-]{0,39}", e)
                         for e in saved_levels))
        valid = bool(probed and record.get("validated") is True)
        levels = saved_levels if probed else list(dict.fromkeys([*LEVELS, *model.efforts]))
        default = model.default_effort or choice.effort or suffix
        if default not in levels:
            default = levels[0] if probed and levels else ""
        result.append(replace(model, efforts=levels, default_effort=default, base_model=base,
                              effort_validated=valid, effort_probed=bool(probed),
                              effort_source=str(record.get("source", "")) if probed else "",
                              effort_note=str(record.get("note", "")) if probed else "",
                              effort_results=list(record.get("results") or []) if probed else []))
    return result


def _levels(value: Any) -> Optional[List[str]]:
    if not isinstance(value, list):
        return None
    levels = [v.get("reasoningEffort", v.get("id")) if isinstance(v, dict) else v for v in value]
    if any(not isinstance(v, str) or not re.fullmatch(r"[a-z][a-z0-9_-]{0,39}", v) for v in levels):
        return None
    return list(dict.fromkeys(levels))


def metadata_levels(model: Dict[str, Any]) -> Optional[List[str]]:
    for key in ("supportedReasoningEfforts", "supported_effort_levels", "reasoning_efforts", "efforts"):
        if key in model:
            return _levels(model[key])
    return None


def _http(choice: Choice, method: str, path: str, body: Optional[Dict[str, Any]] = None) -> Tuple[int, Any]:
    env = {**os.environ, **choice.env}
    base = env.get("ANTHROPIC_BASE_URL", "").rstrip("/")
    if not base:
        raise ValueError("This route does not expose model effort metadata or an API address for probing.")
    token = env.get("ANTHROPIC_AUTH_TOKEN") or env.get("ANTHROPIC_API_KEY")
    if not token:
        raise ValueError("This route does not expose credentials for a small API probe. No inference was sent.")
    url = base + (path[3:] if base.endswith("/v1") and path.startswith("/v1/") else path)
    headers = {"Content-Type": "application/json", "anthropic-version": "2023-06-01"}
    headers["Authorization" if env.get("ANTHROPIC_AUTH_TOKEN") else "x-api-key"] = (
        "Bearer " + token if env.get("ANTHROPIC_AUTH_TOKEN") else token)
    proxies = {k: env[k + "_proxy"] for k in ("http", "https") if env.get(k + "_proxy")}
    opener = build_opener(ProxyHandler(proxies))
    request = Request(url, data=json.dumps(body).encode() if body is not None else None, headers=headers, method=method)
    try:
        with opener.open(request, timeout=12) as response:
            return response.status, json.loads(response.read(2 << 20))
    except HTTPError as exc:
        try:
            data = json.loads(exc.read(65536))
        except ValueError:
            data = {}
        return exc.code, data


def _effort_error(status: int, data: Any) -> str:
    error = data.get("error", {}) if isinstance(data, dict) else {}
    text = error.get("message", "") if isinstance(error, dict) else str(error)
    if not isinstance(text, str) or re.search(r"max_tokens|budget|quota|credit|billing|authenticat", text, re.I):
        return ""
    return text if status in (400, 422) and re.search(r"\beffort\b", text, re.I) else ""


def discover(choice: Choice, factory: Callable[[], Any]) -> Dict[str, Any]:
    """Return a complete capability set or fail. Partial results never replace a saved set."""
    if choice.backend in ("agy", "codex", "opencode"):
        adapter = factory()
        listed = (adapter.catalog_for(choice) if hasattr(adapter, "catalog_for") else adapter.catalog())
        if choice.backend == "agy":
            base = split_model(choice)[0]
            family = [m for m in listed if split_model(Choice(backend="agy", model=m.model))[0] == base]
            if not family:
                raise ValueError("Could not retrieve this model's effort variants. Check the connection and try again.")
            levels = [split_model(Choice(backend="agy", model=m.model))[1] for m in family]
            levels = [e for e in LEVELS if e in levels]
            if not levels:
                raise ValueError("The model list does not publish effort variants for this model. Effort levels remain unvalidated.")
        else:
            info = next((m for m in listed if m.model == choice.model and
                         (choice.backend != "opencode" or m.provider == choice.provider)), None)
            if info is None:
                raise ValueError("This model was not found in the selected route's model metadata.")
            levels = info.efforts
        return {"validated": True, "levels": list(dict.fromkeys(levels)), "source": "Model metadata", "inference_requests": 0}
    if choice.backend != "claude":
        raise ValueError("This backend does not expose effort discovery yet. Effort levels remain unvalidated.")

    status, data = _http(choice, "GET", "/v1/models")
    if status == 200 and isinstance(data, dict):
        entry = next((m for m in data.get("data", []) if isinstance(m, dict) and m.get("id") == choice.model), None)
        levels = metadata_levels(entry) if entry else None
        if levels is not None:
            return {"validated": True, "levels": levels, "source": "Provider metadata", "inference_requests": 0}
    elif status not in (404, 405, 501):
        raise ValueError(f"Model metadata request failed (HTTP {status}). Effort levels remain unvalidated.")

    def request(level: str) -> Tuple[int, Any]:
        return _http(choice, "POST", "/v1/messages", {"model": choice.model, "max_tokens": 1,
                     "messages": [{"role": "user", "content": "OK"}], "output_config": {"effort": level}})

    status, data = request("__orch_probe__")
    error = _effort_error(status, data)
    invalid_accepted = status == 200 and isinstance(data, dict) and data.get("type") == "message"
    if not error and not invalid_accepted:
        raise ValueError(f"The provider did not validate the effort parameter (HTTP {status}). No effort levels were saved.")
    # An enum can describe API syntax rather than this model's capability. Use it to narrow
    # the sweep, but still check each value against the selected model.
    candidates = list(LEVELS)
    if re.search(r"(?:one of|allowed|supported|expected|valid values|must be)", error, re.I):
        advertised = [e for e in LEVELS if re.search(r"[\"'`]" + e + r"[\"'`]", error)]
        if advertised:
            candidates = advertised
    levels, results = [], []
    for level in candidates:
        status, data = request(level)
        if status == 200 and isinstance(data, dict) and data.get("type") == "message":
            levels.append(level)
            result = {"level": level, "status": "accepted", "http_status": status}
            usage = data.get("usage") or {}
            if isinstance(usage, dict):
                for key in ("input_tokens", "output_tokens", "reasoning_tokens"):
                    if isinstance(usage.get(key), int) and usage[key] >= 0:
                        result[key] = usage[key]
            results.append(result)
        elif _effort_error(status, data):
            results.append({"level": level, "status": "rejected", "http_status": status})
        else:
            raise ValueError(f"Probe interrupted (HTTP {status}). Effort levels remain unvalidated; previous results were kept.")
    note = "The route also accepts unknown effort values. These requests succeeded; whether effort takes effect is unconfirmed." if invalid_accepted else ""
    return {"validated": not invalid_accepted, "probed": True, "levels": levels, "accepted_levels": levels,
            "results": results, "invalid_value_accepted": invalid_accepted, "note": note,
            "source": "Request acceptance probes" if invalid_accepted else "Provider parameter probes",
            "inference_requests": 1 + len(candidates)}
