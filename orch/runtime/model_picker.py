"""Tokenized cross-harness model/effort search, OQ-6 coupled backup updater & dead-model excerpt builder.

Implements Task 7 (D5, OQ-6, W6):
- Enriched cross-harness model/effort search metadata (`label`, `aliases`, `tier`, `available`,
  `efforts`, `level_variants`, `legacy`, `default_backup`) without exposing secrets.
- Orca-style tokenized cross-harness search (`extra-high` -> `xhigh`, exact=2 / prefix=1 scoring,
  effort tuple matching, fair per-harness interleaving, and highlight regex generation).
- Deterministic coupled primary + backup update algorithm (`OQ-6`):
    1. Explicit user backup edits in the Model Card;
    2. Configured `default_backup` on the newly selected primary model;
    3. Otherwise rotate previous healthy primary to front, or place unhealthy previous primary
       behind healthy backups;
    Always deduplicating and excluding the new primary.
- Deterministic `<= 48 KiB` UTF-8 dead-model handover excerpt builder (framing preamble, active
  assignment, open/recent background jobs, and chronological recent turns with `<system-reminder>`
  blocks stripped).
"""
from __future__ import annotations

import json
import os
import re
import shutil
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Collection, Dict, Iterable, List, Mapping, Optional, Sequence, Set, Tuple, Union

from .contracts import Choice, JobState, ModelInfo, redact
from .models import FIXED_EFFORTS

AGENT_PICKER_SEARCH_LIMIT = 60
MAX_DEAD_MODEL_EXCERPT_BYTES = 48 * 1024  # 49,152 bytes
MAX_EXCERPT_SCAN_TURNS = 64
MAX_SINGLE_TURN_BYTES = 12 * 1024
INTERNAL_BACKENDS = frozenset({"command", "mock"})
_CLI_DEFAULT_EFFORT_BACKENDS = frozenset({"qwen", "qoder", "opencode"})
_CLI_DEFAULT_EFFORTS: Tuple[str, ...] = ("low", "medium", "high")

_AGY_LEVEL_RE = re.compile(r"-(low|medium|high|xhigh|max)$", re.IGNORECASE)
_EXTRA_HIGH_RE = re.compile(r"extra[\s_-]*high", re.IGNORECASE)
_TOKEN_SPLIT_RE = re.compile(r"[\s_\-/·.:#@]+")
_REMINDER_BLOCK_RE = re.compile(r"\s*<system-reminder>.*?</system-reminder>\s*", re.DOTALL)
_FAST_MODEL_HINT_RE = re.compile(
    r"(?:^|[\s_\-/·.])(flash|haiku|mini|nano|lite|efficient|fast|instant|turbo)(?:$|[\s_\-/·.\d])",
    re.IGNORECASE,
)

HARNESS_METADATA: Dict[str, Dict[str, Any]] = {
    "claude": {
        "label": "Claude",
        "exe": "claude",
        "aliases": ("claude-code", "anthropic"),
    },
    "codex": {
        "label": "Codex",
        "exe": "codex",
        "aliases": ("codex-cli", "openai"),
    },
    "agy": {
        "label": "AGY",
        "exe": "agy",
        "aliases": ("antigravity", "antigravity-cli", "gemini"),
    },
    "opencode": {
        "label": "OpenCode",
        "exe": "opencode",
        "aliases": ("open-code",),
    },
    "qwen": {
        "label": "Qwen",
        "exe": "qwen",
        "aliases": ("qwen-code",),
    },
    "qoder": {
        "label": "Qoder",
        "exe": "qodercli",
        "aliases": ("qodercli", "qoder-cli"),
    },
    "command": {
        "label": "Command",
        "exe": "",
        "aliases": ("shell", "custom-cli"),
    },
    "mock": {
        "label": "Mock",
        "exe": "",
        "aliases": ("test-mock",),
    },
}


@dataclass(frozen=True)
class PickerModel:
    """Enriched, secret-free model entry for Talk and Model Card search/configuration."""

    id: str
    backend: str
    harness_label: str = ""
    provider: str = ""
    model: str = ""
    label: str = ""
    description: str = ""
    aliases: Tuple[str, ...] = ()
    efforts: Tuple[str, ...] = ()
    default_effort: str = ""
    level_variants: bool = False
    tier: str = "deep"  # "fast" | "deep"
    tags: Tuple[str, ...] = ()
    legacy: bool = False
    available: bool = True
    unavailable_reason: str = ""
    default_backup: Tuple[str, ...] = ()
    context_window: int = 0
    source: str = "configured"  # "configured" | "discovered"

    def to_dict(self) -> Dict[str, Any]:
        return {
            "id": self.id,
            "backend": self.backend,
            "harness_label": self.harness_label,
            "provider": self.provider,
            "model": self.model,
            "label": self.label,
            "description": self.description,
            "aliases": list(self.aliases),
            "efforts": list(self.efforts),
            "default_effort": self.default_effort,
            "level_variants": self.level_variants,
            "tier": self.tier,
            "tags": list(self.tags),
            "legacy": self.legacy,
            "available": self.available,
            "unavailable_reason": self.unavailable_reason,
            "default_backup": list(self.default_backup),
            "context_window": self.context_window,
            "source": self.source,
        }


@dataclass(frozen=True)
class ModelSearchHit:
    """One ranked `(model, matched_effort)` hit from `search_models`."""

    model: PickerModel
    score: int
    matched_effort: str = ""
    matched_tokens: Tuple[str, ...] = ()
    display_label: str = ""

    def to_dict(self) -> Dict[str, Any]:
        return {
            "model": self.model.to_dict(),
            "score": self.score,
            "matched_effort": self.matched_effort,
            "matched_tokens": list(self.matched_tokens),
            "display_label": self.display_label,
        }


@dataclass(frozen=True)
class BackupUpdatePlan:
    """Result of the OQ-6 deterministic coupled primary + backup update algorithm."""

    primary: str
    backups: Tuple[str, ...]
    source: str  # "explicit" | "unchanged" | "default_backup" | "rotated_healthy" | "rotated_unhealthy"
    old_primary: str = ""
    old_primary_healthy: bool = True

    def to_dict(self) -> Dict[str, Any]:
        return {
            "primary": self.primary,
            "backups": list(self.backups),
            "source": self.source,
            "old_primary": self.old_primary,
            "old_primary_healthy": self.old_primary_healthy,
        }


def _split_str_seq(raw: Any) -> Tuple[str, ...]:
    if raw is None:
        return ()
    if isinstance(raw, str):
        parts = [x.strip() for x in raw.split(",")]
    elif isinstance(raw, Iterable):
        parts = [str(x).strip() for x in raw if x is not None]
    else:
        parts = [str(raw).strip()]
    return tuple(x for x in parts if x)


def infer_model_tier(model_id: str, model_name: str = "", explicit_tier: str = "") -> str:
    norm = (explicit_tier or "").strip().lower()
    if norm in ("fast", "deep"):
        return norm
    haystack = f"{model_id} {model_name}"
    return "fast" if _FAST_MODEL_HINT_RE.search(haystack) else "deep"


def infer_provider_from_label(label: str) -> str:
    """Extract the serving provider from a trailing fullwidth `（...）` suffix in a model label.

    Matches legacy Orch's `modelParts()` convention (e.g. `qwen4-max（CNY 10/30 /1M，千问）` -> `千问`,
    `qwen4-max（千问AI平台（按量付费））` -> `千问AI平台（按量付费）`). ASCII parentheses such as
    `(1M context)` or `(High)` are ignored.
    """
    text = (label or "").strip()
    if not text.endswith("）"):
        return ""
    depth = 0
    start = -1
    for i in range(len(text) - 1, -1, -1):
        ch = text[i]
        if ch == "）":
            depth += 1
        elif ch == "（":
            depth -= 1
            if depth == 0:
                start = i
                break
    if start < 0:
        return ""
    inner = text[start + 1 : -1].strip()
    if not inner:
        return ""
    depth = 0
    last_comma = -1
    for i, ch in enumerate(inner):
        if ch == "（":
            depth += 1
        elif ch == "）":
            depth = max(0, depth - 1)
        elif ch == "，" and depth == 0:
            last_comma = i
    return inner[last_comma + 1 :].strip() if last_comma >= 0 else inner


def infer_provider_from_model_id(backend: str, raw_model: str) -> str:
    """Extract a provider slug from a cc-switch wrapped Claude model name (`ccs-claude-<provider>--<model>`)."""
    model = (raw_model or "").strip()
    if backend == "claude" and model.startswith("ccs-claude-") and "--" in model:
        return model[len("ccs-claude-"):].partition("--")[0].strip()
    return ""


def _infer_provider_and_model(
    model_id: str, backend: str, raw_opts: Mapping[str, Any], label: str = ""
) -> Tuple[str, str, str]:
    raw_model = str(raw_opts.get("model") or "").strip()
    raw_effort = str(raw_opts.get("effort") or "").strip()
    provider = str(raw_opts.get("provider") or "").strip()
    label_provider = infer_provider_from_label(label)

    if backend == "claude":
        # Prefer the explicit human-readable provider in the label over the ccs-claude-* slug.
        provider = provider or label_provider or infer_provider_from_model_id(backend, raw_model)
    if backend == "codex" and not provider:
        provider = label_provider
    if backend == "codex" and not provider:
        for arg in raw_opts.get("app_server_args") or ():
            if isinstance(arg, str) and arg.startswith("model_provider="):
                provider = arg.partition("=")[2].strip().strip('"')
                break
    if backend == "opencode" and raw_model:
        base_model, _, variant = raw_model.partition("#")
        prov, _, rest = base_model.partition("/")
        if rest:
            provider = provider or prov
            raw_model = rest
        else:
            raw_model = base_model
        raw_effort = raw_effort or variant
    elif "/" in raw_model:
        prov, _, rest = raw_model.partition("/")
        if rest:
            provider = provider or prov
            raw_model = rest

    if not provider and label_provider:
        provider = label_provider

    # Many settings.yaml IDs follow `<backend>.<provider>.<model>` (e.g. `codex.llmchat.gpt-6.2-astra-high`).
    if not provider and "." in model_id:
        parts = model_id.split(".")
        if len(parts) >= 3 and parts[0].lower() == backend.lower():
            provider = parts[1]
    return provider, raw_model or model_id, raw_effort


def _human_label(model_id: str, backend: str, provider: str, model_name: str, explicit_label: str) -> str:
    if explicit_label.strip():
        return explicit_label.strip()
    if provider and model_name and not model_name.startswith(provider):
        return f"{model_name} ({provider})"
    return model_name or model_id


def _check_backend_available(
    backend: str,
    raw_opts: Mapping[str, Any],
    which_fn: Callable[[str], Optional[str]],
) -> Tuple[bool, str]:
    meta = HARNESS_METADATA.get(backend, {})
    custom_exe = str(raw_opts.get("executable") or "").strip()
    if backend == "command":
        cmd = raw_opts.get("command")
        if isinstance(cmd, list) and cmd:
            exe = str(cmd[0]).strip()
        elif isinstance(cmd, str) and cmd.strip():
            exe = cmd.strip().split()[0]
        else:
            return False, "No command configured"
    else:
        exe = custom_exe or str(meta.get("exe") or "")
    if not exe:
        return True, ""
    expanded = os.path.expanduser(exe)
    if os.path.sep in expanded:
        ok = os.path.isfile(expanded) and os.access(expanded, os.X_OK)
        return (True, "") if ok else (False, f"Executable not found: {exe}")
    found = which_fn(expanded)
    return (True, "") if found else (False, f"CLI binary '{exe}' is not installed on PATH")


def _agy_family_efforts(model_name: str, cli_info: Optional[ModelInfo] = None) -> Tuple[str, ...]:
    """Resolve selectable reasoning efforts for an AGY model (including suffixed level-variant families)."""
    m_low = (model_name or "").strip().lower()
    if "orchestrator" in m_low:
        return ()
    if cli_info is not None:
        return tuple(cli_info.efforts)
    stem = _AGY_LEVEL_RE.sub("", m_low)
    if _AGY_LEVEL_RE.search(m_low) or stem in (
        "gemini-4-neon",
        "gemini-4-carbon",
        "gemini-helium",
        "gemini-4-hydrogen",
        "claude-opus-5-5",
        "claude-sonnet-5-5",
    ):
        if stem.startswith("claude-") or "carbon" in stem:
            return ("low", "medium", "high")
        return ("low", "medium", "high", "xhigh")
    return tuple(FIXED_EFFORTS.get("agy", ("low", "medium", "high", "xhigh", "max")))


def _build_picker_model_id_slug(raw: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9_.-]+", "-", (raw or "").strip().lower()).strip("-.")
    return cleaned or "default"


def build_picker_catalog(
    settings: Optional[Mapping[str, Any]],
    listed: Optional[Mapping[str, Sequence[ModelInfo]]] = None,
    *,
    include_discovered: bool = False,
    include_internal: bool = False,
    active_ids: Collection[str] = (),
    which_fn: Callable[[str], Optional[str]] = shutil.which,
) -> List[PickerModel]:
    """Build enriched `PickerModel` entries from `settings.yaml` (`models:`) and optional CLI probes."""
    from . import accounts as rt_accounts

    raw_models = (settings or {}).get("models")
    entries_map = raw_models if isinstance(raw_models, Mapping) else {}
    listed_map = listed or {}
    availability_cache: Dict[Tuple[str, str], Tuple[bool, str]] = {}
    active_set = {str(x).strip() for x in (active_ids or ()) if str(x or "").strip()}

    out: List[PickerModel] = []
    configured_ids: Set[str] = set()
    configured_keys: Set[Tuple[str, str, str]] = set()
    configured_no_prov: Set[Tuple[str, str]] = set()

    for raw_id, entry in entries_map.items():
        if not isinstance(entry, Mapping):
            continue
        mid = str(raw_id).strip()
        if not mid:
            continue
        raw_tags = _split_str_seq(entry.get("tags"))
        if "channel_placeholder" in raw_tags:
            continue
        backend = str(entry.get("backend") or "claude").strip().lower()
        if backend in INTERNAL_BACKENDS and not include_internal and mid not in active_set:
            continue
        opts = entry.get("backend_options")
        raw_opts = opts if isinstance(opts, Mapping) else {}
        h_meta = HARNESS_METADATA.get(backend, {"label": backend.title(), "exe": backend, "aliases": ()})

        exe_key = (backend, str(raw_opts.get("executable") or raw_opts.get("command") or ""))
        if exe_key not in availability_cache:
            availability_cache[exe_key] = _check_backend_available(backend, raw_opts, which_fn)
        available, unavailable_reason = availability_cache[exe_key]

        raw_label = str(entry.get("label") or "")
        provider, model_name, cfg_effort = _infer_provider_and_model(mid, backend, raw_opts, label=raw_label)
        configured_ids.add(mid)
        configured_keys.add((backend, provider.lower(), model_name.lower()))
        if not provider:
            configured_no_prov.add((backend, model_name.lower()))

        cli_info = next(
            (
                m for m in listed_map.get(backend, ())
                if m.model == model_name and (not provider or not m.provider or m.provider.lower() == provider.lower())
            ),
            None,
        )
        if cli_info is None and backend == "agy":
            stem = _AGY_LEVEL_RE.sub("", model_name).lower()
            cli_info = next(
                (
                    m for m in listed_map.get("agy", ())
                    if _AGY_LEVEL_RE.sub("", m.model).lower() == stem
                ),
                None,
            )

        level_match = _AGY_LEVEL_RE.search(model_name) if backend == "agy" else None
        level_variants = bool(level_match)
        baked_effort = level_match.group(1).lower() if level_match else ""

        if backend == "agy":
            efforts = _agy_family_efforts(model_name, cli_info)
        elif backend == "qwen":
            raw_efforts = _split_str_seq(entry.get("efforts"))
            if raw_efforts:
                efforts = raw_efforts
            elif cli_info is not None and cli_info.efforts:
                efforts = tuple(cli_info.efforts)
            else:
                q_effs, _ = rt_accounts.qwen_efforts_for_model(model_name)
                efforts = tuple(q_effs)
        elif backend in FIXED_EFFORTS:
            efforts = tuple(FIXED_EFFORTS[backend])
        elif cli_info is not None and cli_info.efforts:
            efforts = tuple(cli_info.efforts)
        else:
            raw_efforts = _split_str_seq(entry.get("efforts"))
            efforts = raw_efforts

        if not efforts and backend in _CLI_DEFAULT_EFFORT_BACKENDS:
            efforts = _CLI_DEFAULT_EFFORTS

        default_effort = cfg_effort or baked_effort or (cli_info.default_effort if cli_info else "")
        if not default_effort and efforts and backend in (*_CLI_DEFAULT_EFFORT_BACKENDS, "agy"):
            default_effort = "high" if "high" in efforts else efforts[0]
        if efforts and default_effort and default_effort not in efforts:
            efforts = (default_effort, *efforts)

        explicit_aliases = _split_str_seq(entry.get("aliases"))
        aliases_list: List[str] = []
        for al in (*h_meta.get("aliases", ()), *explicit_aliases):
            if al and al not in aliases_list:
                aliases_list.append(al)

        tier = infer_model_tier(mid, model_name, str(entry.get("tier") or ""))
        tags = _split_str_seq(entry.get("tags"))
        legacy = bool(entry.get("legacy") is True)
        default_backup = _split_str_seq(entry.get("default_backup"))
        try:
            ctx_win = int(entry.get("context_window") or 0)
        except (TypeError, ValueError):
            ctx_win = 0

        label = _human_label(mid, backend, provider, model_name, str(entry.get("label") or ""))
        desc = str(entry.get("description") or "").strip()

        out.append(
            PickerModel(
                id=mid,
                backend=backend,
                harness_label=str(h_meta.get("label") or backend),
                provider=provider,
                model=model_name,
                label=label,
                description=desc,
                aliases=tuple(aliases_list),
                efforts=efforts,
                default_effort=default_effort,
                level_variants=level_variants,
                tier=tier,
                tags=tags,
                legacy=legacy,
                available=available,
                unavailable_reason=unavailable_reason,
                default_backup=default_backup,
                context_window=ctx_win,
                source="configured",
            )
        )

    if include_discovered:
        for backend, infos in listed_map.items():
            b_low = str(backend).strip().lower()
            if b_low in INTERNAL_BACKENDS and not include_internal:
                continue
            h_meta = HARNESS_METADATA.get(b_low, {"label": b_low.title(), "exe": b_low, "aliases": ()})
            exe_key = (b_low, "")
            if exe_key not in availability_cache:
                availability_cache[exe_key] = _check_backend_available(b_low, {}, which_fn)
            available, unavailable_reason = availability_cache[exe_key]

            for info in infos:
                m_name = (info.model or info.id).strip()
                prov = (info.provider or "").strip()
                if not m_name:
                    continue
                if info.id and info.id in configured_ids:
                    continue
                if (b_low, prov.lower(), m_name.lower()) in configured_keys:
                    continue
                if not prov and (b_low, m_name.lower()) in configured_no_prov:
                    continue
                configured_keys.add((b_low, prov.lower(), m_name.lower()))
                disc_id = f"discovered:{b_low}:{prov + '/' if prov else ''}{m_name}"
                level_match = _AGY_LEVEL_RE.search(m_name) if b_low == "agy" else None
                level_variants = bool(level_match)
                if b_low == "agy":
                    efforts = _agy_family_efforts(m_name, info)
                elif b_low == "qwen":
                    if info.efforts:
                        efforts = tuple(info.efforts)
                    else:
                        q_effs, _ = rt_accounts.qwen_efforts_for_model(m_name)
                        efforts = tuple(q_effs)
                else:
                    efforts = tuple(info.efforts or FIXED_EFFORTS.get(b_low, ()))
                if not efforts and b_low in _CLI_DEFAULT_EFFORT_BACKENDS:
                    efforts = _CLI_DEFAULT_EFFORTS
                def_eff = info.default_effort or (level_match.group(1).lower() if level_match else "")
                if not def_eff and efforts and b_low in (*_CLI_DEFAULT_EFFORT_BACKENDS, "agy"):
                    def_eff = "high" if "high" in efforts else efforts[0]
                out.append(
                    PickerModel(
                        id=disc_id,
                        backend=b_low,
                        harness_label=str(h_meta.get("label") or b_low),
                        provider=prov,
                        model=m_name,
                        label=info.label or m_name,
                        aliases=tuple(h_meta.get("aliases", ())),
                        efforts=efforts,
                        default_effort=def_eff,
                        level_variants=level_variants,
                        tier=infer_model_tier(disc_id, m_name),
                        available=available,
                        unavailable_reason=unavailable_reason,
                        source="discovered",
                    )
                )

    return out


def resolve_discovered_model_map(
    settings: Optional[Mapping[str, Any]] = None,
    *,
    home_dir: Optional[Path] = None,
    which_fn: Callable[[str], Optional[str]] = shutil.which,
    run_fn: Optional[Callable[[Sequence[str], float], Tuple[int, str]]] = None,
    probe_cli: bool = True,
) -> Dict[str, Choice]:
    """Build a lookup map of synthesized `cli_discovered` model IDs -> `Choice` (including non-secret
    Qwen provider routing hints). Supports both `discovered:<backend>:<prov>/<model>` and
    `<backend>.<prov_slug>.<model>` ID formats so SwitchModel/ChooseModel/WorkerAdd/restart work seamlessly."""
    from . import accounts as rt_accounts

    discovered = rt_accounts.discover_cli_models(
        home_dir=home_dir,
        which_fn=which_fn,
        run_fn=run_fn,
        probe_cli=probe_cli,
    )
    qwen_routes = rt_accounts.discover_qwen_provider_routes(home_dir=home_dir)
    out: Dict[str, Choice] = {}

    for backend, infos in discovered.items():
        b_low = str(backend).strip().lower()
        for info in infos:
            m_name = (info.model or info.id).strip()
            if not m_name:
                continue
            prov = (info.provider or "").strip()
            prov_slug = _build_picker_model_id_slug(prov) if prov else ""
            m_slug = _build_picker_model_id_slug(m_name)
            disc_id = f"discovered:{b_low}:{prov + '/' if prov else ''}{m_name}"

            opts: Dict[str, Any] = {}
            if b_low == "qwen":
                hint = (
                    qwen_routes.get(disc_id)
                    or qwen_routes.get(disc_id.lower())
                    or (qwen_routes.get(f"qwen.{prov_slug}.{m_slug}") if prov_slug else None)
                )
                if isinstance(hint, Mapping):
                    if hint.get("auth_type"):
                        opts["auth_type"] = str(hint["auth_type"])
                    if hint.get("base_url"):
                        opts["base_url"] = str(hint["base_url"])
                    if hint.get("env_key"):
                        opts["env_key"] = str(hint["env_key"])

            def_eff = info.default_effort or ""
            if not def_eff and b_low == "agy":
                lm = _AGY_LEVEL_RE.search(m_name)
                if lm:
                    def_eff = lm.group(1).lower()

            keys = [disc_id]
            if prov_slug:
                keys.append(f"{b_low}.{prov_slug}.{m_name}")
                if m_slug != m_name:
                    keys.append(f"{b_low}.{prov_slug}.{m_slug}")
            else:
                keys.append(f"{b_low}.{m_name}")

            for k in keys:
                if k not in out:
                    out[k] = Choice(
                        backend=b_low,
                        provider=prov,
                        model=m_name,
                        effort=def_eff,
                        model_id=k,
                        options=dict(opts),
                        env={},
                    )

    return out


def build_unified_picker_catalog(
    settings: Optional[Mapping[str, Any]],
    listed: Optional[Mapping[str, Sequence[ModelInfo]]] = None,
    *,
    home_dir: Optional[Path] = None,
    include_internal: bool = False,
    active_ids: Collection[str] = (),
    which_fn: Callable[[str], Optional[str]] = shutil.which,
    run_fn: Optional[Callable[[Sequence[str], float], Tuple[int, str]]] = None,
    probe_cli: bool = True,
) -> List[PickerModel]:
    """Build a unified cross-harness catalog combining configured YAML / custom channel overlays
    with auto-discovered models & efforts from locally installed CLIs (`Task 16`)."""
    from . import accounts as rt_accounts

    merged_listed: Dict[str, List[ModelInfo]] = {}
    for backend, infos in (listed or {}).items():
        b_low = str(backend or "").strip().lower()
        if b_low:
            merged_listed[b_low] = list(infos)

    discovered = rt_accounts.discover_cli_models(
        home_dir=home_dir,
        which_fn=which_fn,
        run_fn=run_fn,
        probe_cli=probe_cli,
    )
    for backend, infos in discovered.items():
        bucket = merged_listed.setdefault(backend, [])
        existing = {(m.provider.lower(), (m.model or m.id).lower()) for m in bucket}
        for info in infos:
            key = (info.provider.lower(), (info.model or info.id).lower())
            if key not in existing:
                existing.add(key)
                bucket.append(info)

    return build_picker_catalog(
        settings,
        merged_listed,
        include_discovered=True,
        include_internal=include_internal,
        active_ids=active_ids,
        which_fn=which_fn,
    )


# --------------------------------------------------------------------------- Tokenized search


def tokenize_query(value: str) -> List[str]:
    """Tokenize a model/harness/effort query (`extra-high` -> `xhigh`, split on separators)."""
    normalized = _EXTRA_HIGH_RE.sub("xhigh", (value or "").lower())
    return [tok for tok in _TOKEN_SPLIT_RE.split(normalized) if tok]


def highlight_pattern(query: str) -> Optional[re.Pattern[str]]:
    """Compile a case-insensitive highlight regex matching the tokenized search terms."""
    words = sorted(set(tokenize_query(query)), key=len, reverse=True)
    if not words:
        return None
    return re.compile("|".join(re.escape(w) for w in words), re.IGNORECASE)


def _token_score(word: str, candidates: Sequence[str]) -> int:
    if word in candidates:
        return 2
    if len(word) >= 2 and any(c.startswith(word) for c in candidates):
        return 1
    if len(word) >= 3 and any(word in c for c in candidates):
        return 1
    return 0


def _baked_effort_of(model: PickerModel) -> str:
    if model.level_variants:
        m = _AGY_LEVEL_RE.search(model.model)
        if m:
            return m.group(1).lower()
    return ""


def search_models(
    catalog: Sequence[PickerModel],
    query: str = "",
    *,
    harness: str = "",
    include_legacy: bool = False,
    available_only: bool = False,
    tier: str = "",
    active_ids: Collection[str] = (),
    limit: int = AGENT_PICKER_SEARCH_LIMIT,
) -> List[ModelSearchHit]:
    """Search and rank `(PickerModel, matched_effort)` tuples across harnesses (`D5`)."""
    wanted_harness = (harness or "").strip().lower()
    if wanted_harness in ("all", "*"):
        wanted_harness = ""
    wanted_tier = (tier or "").strip().lower()
    active_set = set(active_ids or ())
    words = tokenize_query(query)

    filtered: List[PickerModel] = []
    for item in catalog:
        if wanted_harness and item.backend != wanted_harness and wanted_harness not in [a.lower() for a in item.aliases]:
            continue
        if available_only and not item.available:
            continue
        if wanted_tier and item.tier != wanted_tier:
            continue
        if item.legacy and not include_legacy and item.id not in active_set and not words:
            continue
        filtered.append(item)

    if not words:
        hits: List[ModelSearchHit] = []
        for item in filtered[: max(0, limit)]:
            eff = item.default_effort
            disp = " · ".join(x for x in (item.harness_label, item.label, eff) if x)
            hits.append(ModelSearchHit(model=item, score=0, matched_effort=eff, display_label=disp))
        return hits

    per_harness_hits: Dict[str, List[Tuple[int, int, ModelSearchHit]]] = {}
    harness_order: List[str] = []

    for cat_index, item in enumerate(filtered):
        if item.legacy and not include_legacy and item.id not in active_set:
            # Allow explicit query match to surface a legacy model only if all words match it strongly;
            # keep folded out unless include_legacy=True or active.
            continue

        harness_tokens = tokenize_query(
            " ".join([item.backend, item.harness_label, *item.aliases])
        )
        model_tokens = tokenize_query(
            " ".join([item.id, item.provider, item.model, item.label, item.tier, *item.tags])
        )
        base_tokens = list(dict.fromkeys([*harness_tokens, *model_tokens]))

        base_scores = [_token_score(w, base_tokens) for w in words]

        baked = _baked_effort_of(item)
        candidate_efforts: List[str] = list(item.efforts) if item.efforts else ([baked] if baked else [])

        # Check whether any query token specifically targets an effort level better than base model/harness tokens.
        matching_efforts: List[Tuple[str, List[int]]] = []
        for eff in candidate_efforts:
            eff_tokens = tokenize_query(eff)
            combined = [max(base_scores[i], _token_score(w, eff_tokens)) for i, w in enumerate(words)]
            if any(combined[i] > base_scores[i] for i in range(len(words))) and 0 not in combined:
                matching_efforts.append((eff, combined))

        rows_to_add: List[Tuple[str, List[int]]] = []
        if matching_efforts:
            rows_to_add.extend(matching_efforts)
        elif 0 not in base_scores:
            rows_to_add.append((item.default_effort or baked, base_scores))

        if not rows_to_add:
            continue

        if item.backend not in per_harness_hits:
            per_harness_hits[item.backend] = []
            harness_order.append(item.backend)

        for eff, word_scores in rows_to_add:
            # Small bonus when model itself (not solely harness name) matched, and when available.
            model_only_bonus = 1 if any(_token_score(w, model_tokens) > 0 for w in words) else 0
            avail_bonus = 1 if item.available else 0
            total_score = sum(word_scores) * 10 + model_only_bonus * 2 + avail_bonus
            disp = " · ".join(x for x in (item.harness_label, item.label, eff) if x)
            hit = ModelSearchHit(
                model=item,
                score=total_score,
                matched_effort=eff,
                matched_tokens=tuple(words),
                display_label=disp,
            )
            per_harness_hits[item.backend].append((total_score, -cat_index, hit))

    for b in harness_order:
        per_harness_hits[b].sort(key=lambda row: (row[0], row[1]), reverse=True)

    # Fair interleaving across harnesses when scores tie so one 40-model harness never crowds out others.
    merged: List[ModelSearchHit] = []
    cursors = {b: 0 for b in harness_order}
    while len(merged) < limit:
        best_backend = ""
        best_tuple: Optional[Tuple[int, int]] = None
        for b in harness_order:
            idx = cursors[b]
            bucket = per_harness_hits[b]
            if idx >= len(bucket):
                continue
            sc, neg_idx, _ = bucket[idx]
            # Compare score first (across all harnesses); on equal score, round-robin!
            if best_tuple is None or sc > best_tuple[0]:
                best_backend = b
                best_tuple = (sc, neg_idx)
        if not best_backend:
            break
        top_score = best_tuple[0]  # type: ignore[index]
        # Take one item from every harness that currently has `top_score` at its head (fair round-robin).
        for b in harness_order:
            if len(merged) >= limit:
                break
            idx = cursors[b]
            bucket = per_harness_hits[b]
            if idx < len(bucket) and bucket[idx][0] == top_score:
                merged.append(bucket[idx][2])
                cursors[b] = idx + 1

    return merged


# --------------------------------------------------------------------------- OQ-6 Coupled Backup Update


def _dedup_excluding(items: Iterable[str], excluded: str) -> Tuple[str, ...]:
    out: List[str] = []
    seen: Set[str] = {excluded} if excluded else set()
    for raw in items:
        mid = str(raw or "").strip()
        if not mid or mid in seen:
            continue
        seen.add(mid)
        out.append(mid)
    return tuple(out)


def compute_coupled_backups(
    new_primary: str,
    *,
    old_primary: str = "",
    current_backups: Sequence[str] = (),
    explicit_backups: Optional[Sequence[str]] = None,
    default_backups: Optional[Sequence[str]] = None,
    settings: Optional[Mapping[str, Any]] = None,
    old_primary_healthy: Optional[bool] = None,
    unhealthy_models: Collection[str] = (),
) -> BackupUpdatePlan:
    """Compute the deterministic coupled backup list for manual switch `old_primary -> new_primary` (`OQ-6`).

    Priority order (`OQ-6` Option C):
      1. Explicit user backup edits (`explicit_backups is not None`);
      2. Same primary (e.g. effort-only change in Talk without editing backups) preserves current backups;
      3. Configured `default_backup` on `new_primary` (via `default_backups` or `settings['models'][new_primary]`);
      4. Otherwise rotate `old_primary`:
         - If `old_primary` is healthy: `[old_primary, *remaining_backups]`;
         - If `old_primary` is unhealthy: `[*healthy_remaining_backups, old_primary, *unhealthy_remaining_backups]`.
      Always deduplicates and excludes `new_primary`.
    """
    primary = (new_primary or "").strip()
    if not primary:
        raise ValueError("new_primary model_id must not be empty.")
    prev = (old_primary or "").strip()

    unhealthy_set: Set[str] = {str(x).strip() for x in (unhealthy_models or ()) if str(x or "").strip()}
    if old_primary_healthy is False and prev:
        unhealthy_set.add(prev)
    elif old_primary_healthy is True and prev:
        unhealthy_set.discard(prev)
    prev_healthy = prev not in unhealthy_set

    # 1. Explicit user edits in the Model Card win unconditionally (still deduplicated & excluding new_primary).
    if explicit_backups is not None:
        return BackupUpdatePlan(
            primary=primary,
            backups=_dedup_excluding(explicit_backups, primary),
            source="explicit",
            old_primary=prev,
            old_primary_healthy=prev_healthy,
        )

    # Same primary (effort-only change): preserve existing backup list excluding new_primary.
    if prev and prev == primary:
        return BackupUpdatePlan(
            primary=primary,
            backups=_dedup_excluding(current_backups, primary),
            source="unchanged",
            old_primary=prev,
            old_primary_healthy=prev_healthy,
        )

    # 2. New primary's configured `default_backup` list in settings.yaml (if present).
    cfg_default: Optional[Tuple[str, ...]] = None
    if default_backups is not None:
        cfg_default = _split_str_seq(default_backups)
    elif isinstance((settings or {}).get("models"), Mapping):
        model_cfg = (settings or {})["models"].get(primary)
        if isinstance(model_cfg, Mapping) and model_cfg.get("default_backup") is not None:
            cfg_default = _split_str_seq(model_cfg.get("default_backup"))

    if cfg_default:
        return BackupUpdatePlan(
            primary=primary,
            backups=_dedup_excluding(cfg_default, primary),
            source="default_backup",
            old_primary=prev,
            old_primary_healthy=prev_healthy,
        )

    # 3. Rotate previous primary relative to current backups based on health.
    remaining = [b for b in _dedup_excluding(current_backups, primary) if b != prev]
    if not prev:
        return BackupUpdatePlan(
            primary=primary,
            backups=tuple(remaining),
            source="rotated_healthy",
            old_primary="",
            old_primary_healthy=True,
        )

    if prev_healthy:
        rotated = _dedup_excluding([prev, *remaining], primary)
        return BackupUpdatePlan(
            primary=primary,
            backups=rotated,
            source="rotated_healthy",
            old_primary=prev,
            old_primary_healthy=True,
        )

    healthy_backups = [b for b in remaining if b not in unhealthy_set]
    unhealthy_backups = [b for b in remaining if b in unhealthy_set]
    rotated = _dedup_excluding([*healthy_backups, prev, *unhealthy_backups], primary)
    return BackupUpdatePlan(
        primary=primary,
        backups=rotated,
        source="rotated_unhealthy",
        old_primary=prev,
        old_primary_healthy=False,
    )


# --------------------------------------------------------------------------- <= 48 KiB Dead-Model Excerpt Builder


def strip_system_reminders(text: str) -> str:
    return _REMINDER_BLOCK_RE.sub("\n", text or "").strip()


def _utf8_truncate(text: str, max_bytes: int, suffix: str = "\n...[truncated]") -> str:
    """Truncate `text` cleanly on a UTF-8 codepoint boundary so encoded length <= `max_bytes`."""
    if max_bytes <= 0:
        return ""
    encoded = text.encode("utf-8")
    if len(encoded) <= max_bytes:
        return text
    suf_bytes = suffix.encode("utf-8")
    if len(suf_bytes) >= max_bytes:
        return encoded[:max_bytes].decode("utf-8", errors="ignore")
    budget = max_bytes - len(suf_bytes)
    head = encoded[:budget].decode("utf-8", errors="ignore")
    return head + suffix


def _utf8_tail_truncate(text: str, max_bytes: int, prefix: str = "...[earlier text omitted]\n") -> str:
    """Keep the newest UTF-8 tail of `text` within `max_bytes` on a clean codepoint boundary."""
    if max_bytes <= 0:
        return ""
    encoded = text.encode("utf-8")
    if len(encoded) <= max_bytes:
        return text
    pre_bytes = prefix.encode("utf-8")
    if len(pre_bytes) >= max_bytes:
        return encoded[-max_bytes:].decode("utf-8", errors="ignore")
    budget = max_bytes - len(pre_bytes)
    # Decode from tail; `errors="ignore"` safely skips any leading continuation bytes of a split codepoint.
    tail = encoded[-budget:].decode("utf-8", errors="ignore")
    return prefix + tail


def _read_recent_turns_from_run_dir(
    run_dir: Union[str, Path],
    agent_id: str,
    max_scan: int = MAX_EXCERPT_SCAN_TURNS,
) -> List[Dict[str, Any]]:
    """Read up to `max_scan` most recent turn records for `agent_id` from `<run_dir>/rounds/r*/turns.jsonl`."""
    base = Path(run_dir) / "rounds"
    if not base.is_dir():
        return []
    round_dirs = sorted([d for d in base.iterdir() if d.is_dir()], key=lambda p: p.name)
    collected: List[Dict[str, Any]] = []
    for rdir in reversed(round_dirs):
        tfile = rdir / "turns.jsonl"
        if not tfile.is_file():
            continue
        try:
            lines = tfile.read_text(encoding="utf-8", errors="replace").splitlines()
        except OSError:
            continue
        for line in reversed(lines):
            if not line.strip():
                continue
            try:
                rec = json.loads(line)
            except ValueError:
                continue
            if not isinstance(rec, dict) or rec.get("agent") != agent_id:
                continue
            output_text = str(rec.get("output") or "")
            out_file = rec.get("output_file")
            if not output_text and out_file:
                op = Path(out_file) if Path(str(out_file)).is_absolute() else (rdir / str(out_file))
                if op.is_file():
                    try:
                        output_text = op.read_text(encoding="utf-8", errors="replace")
                    except OSError:
                        output_text = ""
            collected.append(
                {
                    "id": str(rec.get("id") or rec.get("turn") or ""),
                    "status": str(rec.get("status") or ""),
                    "input": str(rec.get("input") or ""),
                    "output": output_text,
                }
            )
            if len(collected) >= max_scan:
                break
        if len(collected) >= max_scan:
            break
    collected.reverse()
    return collected


def _extract_from_snapshot(
    snap: Any,
    agent_id: str,
    run_dir: Optional[Union[str, Path]] = None,
) -> Tuple[str, List[Dict[str, Any]], List[Dict[str, Any]]]:
    """Extract `(assignment_text, jobs_list, turns_list)` for `agent_id` from an Orch `Snapshot`."""
    agent = snap.agents.get(agent_id) if hasattr(snap, "agents") else None
    assignment_text = ""
    if agent is not None and getattr(agent, "assignment", None) is not None:
        asg = agent.assignment
        msg = snap.messages.get(asg.message_id) if getattr(asg, "message_id", "") and hasattr(snap, "messages") else None
        if msg is not None and getattr(msg, "body", ""):
            assignment_text = str(msg.body)
        elif getattr(asg, "line", ""):
            assignment_text = str(asg.line)

    jobs_out: List[Dict[str, Any]] = []
    if hasattr(snap, "jobs"):
        agent_jobs = [j for j in snap.jobs.values() if getattr(j, "agent", "") == agent_id]
        agent_jobs.sort(key=lambda j: float(getattr(j, "started", 0.0) or 0.0))
        # Keep all running/open jobs plus the last few recently ended jobs.
        open_jobs = [j for j in agent_jobs if getattr(j, "state", "") == JobState.RUNNING or getattr(j, "open", False)]
        closed_jobs = [j for j in agent_jobs if j not in open_jobs][-4:]
        for j in [*open_jobs, *closed_jobs]:
            jobs_out.append(
                {
                    "id": str(getattr(j, "id", "")),
                    "state": str(getattr(j, "state", "")),
                    "command": str(getattr(j, "command", "") or getattr(j, "label", "")),
                    "exit_code": getattr(j, "exit_code", None),
                }
            )

    resolved_run_dir = run_dir or (getattr(getattr(snap, "run", None), "run_dir", "") or "")
    turns_out: List[Dict[str, Any]] = []
    if resolved_run_dir:
        turns_out = _read_recent_turns_from_run_dir(resolved_run_dir, agent_id)

    # Supplement with in-memory messages / active turn if not yet flushed to rounds/turns.jsonl
    seen_turn_ids = {t.get("id") for t in turns_out if t.get("id")}
    if hasattr(snap, "turns") and agent_id in snap.turns:
        live_t = snap.turns[agent_id]
        tid = str(getattr(live_t, "id", ""))
        if tid and tid not in seen_turn_ids:
            inp_parts: List[str] = []
            if hasattr(snap, "messages"):
                for mid in tuple(getattr(live_t, "started_by", ())) + tuple(getattr(live_t, "joined", ())):
                    m = snap.messages.get(mid)
                    if m is not None and (getattr(m, "body", "") or getattr(m, "rendered", "")):
                        inp_parts.append(str(m.body or m.rendered))
            turns_out.append(
                {
                    "id": tid,
                    "status": str(getattr(live_t, "status", "")),
                    "input": "\n\n".join(inp_parts),
                    "output": str(getattr(live_t, "text", "")),
                }
            )
    elif not turns_out and hasattr(snap, "messages"):
        msgs = [
            m for m in snap.messages.values()
            if getattr(m, "recipient", "") == agent_id or getattr(m, "sender", "") == agent_id
        ]
        msgs.sort(key=lambda m: int(getattr(m, "seq", 0) or 0))
        for m in msgs[-MAX_EXCERPT_SCAN_TURNS:]:
            sender = str(getattr(m, "sender", ""))
            body = str(getattr(m, "body", "") or getattr(m, "rendered", ""))
            if not body:
                continue
            if sender == agent_id:
                turns_out.append({"id": str(getattr(m, "id", "")), "status": "reply", "input": "", "output": body})
            else:
                turns_out.append({"id": str(getattr(m, "id", "")), "status": "input", "input": body, "output": ""})

    return assignment_text, jobs_out, turns_out


def build_dead_model_excerpt(
    *,
    snap: Any = None,
    agent_id: str = "",
    run_dir: Optional[Union[str, Path]] = None,
    assignment: str = "",
    jobs: Sequence[Mapping[str, Any]] = (),
    turns: Sequence[Mapping[str, Any]] = (),
    failed_model: str = "",
    reason: str = "",
    max_bytes: int = MAX_DEAD_MODEL_EXCERPT_BYTES,
) -> str:
    """Build a deterministic `<= 48 KiB` handover excerpt when failing over from an unavailable model (`D5`).

    Strictly enforces `len(result.encode('utf-8')) <= min(max_bytes, 48 KiB)` (unless caller passes a
    smaller `max_bytes`), strips `<system-reminder>` blocks from historical turns, and preserves
    active assignment instructions, open background jobs, and the newest chronological turn history.
    """
    hard_cap = min(int(max_bytes), MAX_DEAD_MODEL_EXCERPT_BYTES) if max_bytes > 0 else 0
    if hard_cap <= 0:
        return ""

    snap_assignment, snap_jobs, snap_turns = ("", [], [])
    if snap is not None and agent_id:
        snap_assignment, snap_jobs, snap_turns = _extract_from_snapshot(snap, agent_id, run_dir=run_dir)

    eff_assignment = redact(strip_system_reminders(assignment or snap_assignment))
    eff_jobs = list(jobs) if jobs else snap_jobs
    eff_turns = list(turns) if turns else snap_turns

    preamble_lines = [
        "[Prior session context recovered automatically after switching from an unavailable model. "
        "Use the historical excerpt as background context only and continue from the active state below.]"
    ]
    if failed_model or reason:
        why = f" ({redact(reason)[:240]})" if reason else ""
        model_note = f"Previous model: {failed_model}{why}" if failed_model else f"Switch reason: {redact(reason)[:240]}"
        preamble_lines.append(model_note)
    preamble = "\n".join(preamble_lines)
    closer = "[End of recovered session context.]"

    # Fixed framing budget check
    framing_bytes = len((preamble + "\n\n" + closer).encode("utf-8"))
    if framing_bytes >= hard_cap:
        return _utf8_truncate(preamble, hard_cap, suffix="")

    remaining_budget = hard_cap - framing_bytes

    state_sections: List[str] = []
    if eff_assignment:
        asg_cap = min(12 * 1024, max(512, remaining_budget // 3))
        asg_body = _utf8_truncate(eff_assignment, asg_cap)
        state_sections.append(f"## Active Assignment\n{asg_body}")

    if eff_jobs:
        job_lines = ["## Background Jobs"]
        for j in eff_jobs[:16]:
            jid = str(j.get("id") or "job")
            jstate = str(j.get("state") or "running")
            jcmd = " ".join(str(j.get("command") or j.get("label") or "").split())[:200]
            ec = j.get("exit_code")
            ec_note = f" (exit_code={ec})" if ec is not None else ""
            job_lines.append(f"- {jid} [{jstate}]{ec_note}: {redact(jcmd)}")
        jobs_block = _utf8_truncate("\n".join(job_lines), min(6 * 1024, max(384, remaining_budget // 5)))
        state_sections.append(jobs_block)

    state_text = "\n\n".join(state_sections)
    state_bytes = len((state_text + "\n\n").encode("utf-8")) if state_text else 0
    if state_bytes > remaining_budget:
        state_text = _utf8_truncate(state_text, max(0, remaining_budget - 4))
        state_bytes = len((state_text + "\n\n").encode("utf-8")) if state_text else 0

    history_budget = max(0, remaining_budget - state_bytes)
    recent_slice = eff_turns[-MAX_EXCERPT_SCAN_TURNS:] if eff_turns else []

    rendered_turns_rev: List[str] = []
    header_str = "## Recent Conversation Excerpt\n"
    header_bytes = len(header_str.encode("utf-8"))

    if recent_slice and history_budget > header_bytes + 64:
        avail_for_turns = history_budget - header_bytes - 4
        per_turn_cap = min(MAX_SINGLE_TURN_BYTES, max(1024, avail_for_turns // 2))

        for idx, t in enumerate(reversed(recent_slice)):
            t_num = len(recent_slice) - idx
            tid = str(t.get("id") or f"turn-{t_num}")
            tstatus = str(t.get("status") or "").strip()
            raw_in = redact(strip_system_reminders(str(t.get("input") or "")))
            raw_out = redact(strip_system_reminders(str(t.get("output") or "")))
            if not raw_in and not raw_out:
                continue

            parts = [f"### Turn {tid}" + (f" ({tstatus})" if tstatus else "")]
            if raw_in:
                parts.append("Input:\n" + _utf8_truncate(raw_in, per_turn_cap // 2))
            if raw_out:
                parts.append("Output:\n" + _utf8_tail_truncate(raw_out, per_turn_cap // 2))
            block = "\n".join(parts)
            block_bytes = len((block + "\n\n").encode("utf-8"))

            if block_bytes > avail_for_turns:
                # Fit a tail-truncated version of the newest turn if nothing else was added yet.
                if not rendered_turns_rev and avail_for_turns > 160:
                    fitted = _utf8_tail_truncate(block, avail_for_turns - 4)
                    rendered_turns_rev.append(fitted)
                break
            rendered_turns_rev.append(block)
            avail_for_turns -= block_bytes
            if avail_for_turns < 128:
                break

    rendered_turns_rev.reverse()
    sections = [preamble]
    if state_text:
        sections.append(state_text)
    if rendered_turns_rev:
        sections.append(header_str + "\n\n".join(rendered_turns_rev))
    sections.append(closer)

    final_text = "\n\n".join(sections)
    if len(final_text.encode("utf-8")) > hard_cap:
        # Defensive hard-cap enforcement guaranteeing <= 48 KiB UTF-8 under all edge cases.
        body_budget = max(0, hard_cap - len(("\n\n" + closer).encode("utf-8")))
        body_only = "\n\n".join(sections[:-1])
        final_text = _utf8_truncate(body_only, body_budget) + "\n\n" + closer
        if len(final_text.encode("utf-8")) > hard_cap:
            final_text = _utf8_truncate(final_text, hard_cap, suffix="")
    return final_text
