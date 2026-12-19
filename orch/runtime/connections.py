"""Saved connection-test results, keyed by model route like effort probes.

A test is an explicit user action on a model entry. Keeping the result by route means a
reopened dialog shows what was already tested without re-running it, and a changed route
never inherits an old result. Credentials and labels are never stored.
"""
from __future__ import annotations

from dataclasses import replace
from pathlib import Path
from typing import Any, Dict, List

import yaml

from .contracts import Choice, ModelInfo
from .efforts import effective_choice, identity


def cache_path(workspace: Path) -> Path:
    return workspace / ".orch" / "connection-tests.yaml"


def read_cache(workspace: Path) -> Dict[str, Any]:
    try:
        data = yaml.safe_load(cache_path(workspace).read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, yaml.YAMLError):
        return {}


def record(workspace: Path, route: str, *, ok: bool, detail: str, model_id: str, effort: str,
           checked_at: float) -> None:
    """Write the cache; the caller holds the workspace's connection-tests lock."""
    if not route:
        return
    cache = read_cache(workspace)
    cache[route] = {"ok": bool(ok), "detail": detail, "model_id": model_id, "effort": effort,
                    "checked_at": checked_at}
    cache_path(workspace).parent.mkdir(parents=True, exist_ok=True)
    cache_path(workspace).write_text(yaml.safe_dump(cache, sort_keys=True), encoding="utf-8")


def overlay(catalog: List[ModelInfo], choices: Dict[str, Choice], workspace: Path) -> List[ModelInfo]:
    cache = read_cache(workspace)
    result = []
    for model in catalog:
        choice = choices.get(model.id)
        if choice is None:
            result.append(model)
            continue
        try:
            route = identity(effective_choice(choice, workspace))
        except ValueError:
            route = ""  # broken CLI settings must not validate a stale route
        data = cache.get(route) if route else None
        if not isinstance(data, dict) or data.get("ok") is None:
            result.append(model)
            continue
        result.append(replace(model, connection_tested=True, connection_ok=bool(data.get("ok")),
                              connection_detail=str(data.get("detail") or ""),
                              connection_checked_at=float(data.get("checked_at") or 0)))
    return result
