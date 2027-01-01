"""Unified Provider Accounts & Auto-Discovered CLI Model Catalog (Task 16 / v2.1).

Provides:
- Non-secret auto-discovery of the 6 local CLI harnesses (`claude`, `codex`, `opencode`, `agy`,
  `qwen`, `qoder`): installed status, binary path, version, logged-in state, non-secret local
  account profiles, and `switch_cli_account` profile switching.
- Auto-discovery of available models & efforts from installed local CLIs (fast local config /
  cached CLI probes + well-known fallback defaults) so `GET /api/models` works out of the box
  even when a workspace has no pre-authored `.orch/settings.yaml`.
- Optional `<workspace>/.orch/settings.yaml` custom API key / proxy `*_BASE_URL` channel CRUD
  (`upsert_channel`, `delete_channel`), storing entries cleanly inside `settings.yaml`'s `models:`
  mapping (100% compatible with `orch.config.parse_models` and `orch.runtime.models` failover
  chains), enforcing `0600` permissions when secrets are written, and masking API keys as
  `sk-...****` so raw secrets are NEVER returned by `GET` endpoints.
"""
from __future__ import annotations

import fnmatch
import json
import math
import sqlite3
from concurrent.futures import Future, ThreadPoolExecutor, TimeoutError as FutureTimeout
from contextlib import closing
import os
import re
import shutil
import stat
import subprocess
import tempfile
import threading
import time
from datetime import datetime
from itertools import islice
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Mapping, Optional, Sequence, Tuple

import yaml

from .contracts import ModelInfo
from .models import FIXED_EFFORTS

SUPPORTED_BACKENDS: Tuple[str, ...] = ("claude", "codex", "opencode", "agy", "qwen", "qoder")

PROVIDER_SPECS: Dict[str, Dict[str, Any]] = {
    "claude": {
        "label": "Claude Code",
        "exe": "claude",
        "default_provider": "Anthropic",
        "base_url_env": "ANTHROPIC_BASE_URL",
        "api_key_env": "ANTHROPIC_AUTH_TOKEN",
        "alt_key_envs": ("ANTHROPIC_API_KEY",),
        "default_efforts": list(FIXED_EFFORTS.get("claude", ())),
        "default_models": (
            ("claude-opus-5-6", "Claude Opus 5.6"),
            ("claude-fable-5-2", "Claude Fable 5.2"),
            ("claude-sonnet-5-6", "Claude Sonnet 5.6"),
            ("claude-opus-5-5", "Claude Opus 5.5"),
            ("claude-sonnet-5-5", "Claude Sonnet 5.5"),
            ("claude-haiku-5-5", "Claude Haiku 5.5"),
            ("claude-opus-4-6", "Claude Opus 4.6"),
            ("claude-sonnet-4-6", "Claude Sonnet 4.6"),
            ("claude-haiku-4-5", "Claude Haiku 4.5"),
        ),
    },
    "codex": {
        "label": "Codex",
        "exe": "codex",
        "default_provider": "OpenAI",
        "base_url_env": "OPENAI_BASE_URL",
        "api_key_env": "OPENAI_API_KEY",
        "alt_key_envs": ("CODEX_API_KEY",),
        "default_efforts": ["low", "medium", "high", "xhigh"],
        "default_models": (
            ("gpt-5.4", "GPT-5.4"),
            ("gpt-5.3-codex", "GPT-5.3 Codex"),
            ("gpt-5.2-codex", "GPT-5.2 Codex"),
            ("gpt-5.1-codex-mini", "GPT-5.1 Codex Mini"),
            ("o3", "o3"),
            ("o4-mini", "o4-mini"),
        ),
    },
    "opencode": {
        "label": "OpenCode",
        "exe": "opencode",
        "default_provider": "",
        "base_url_env": "OPENAI_BASE_URL",
        "api_key_env": "OPENAI_API_KEY",
        "alt_key_envs": ("ANTHROPIC_API_KEY", "OPENROUTER_API_KEY"),
        "default_efforts": ["low", "medium", "high"],
        "default_models": (
            ("opencode/deepseek-v4.1-flash-free", "DeepSeek v4.1 Flash (Free)"),
            ("anthropic/claude-sonnet-4-6", "Claude Sonnet 4.6"),
            ("openai/gpt-5.3-codex", "GPT-5.3 Codex"),
        ),
    },
    "agy": {
        "label": "AGY",
        "exe": "agy",
        "default_provider": "Google",
        "base_url_env": "GEMINI_BASE_URL",
        "api_key_env": "GEMINI_API_KEY",
        "alt_key_envs": ("GOOGLE_API_KEY",),
        "default_efforts": list(FIXED_EFFORTS.get("agy", ())) or ["low", "medium", "high", "xhigh", "max"],
        "default_models": (
            ("gemini-4-neon-high", "Gemini Neon"),
            ("gemini-4-carbon-high", "Gemini Carbon"),
            ("gemini-helium-high", "Gemini Helium"),
            ("gemini-4-hydrogen-high", "Gemini Hydrogen"),
            ("gemini-pro-orchestrator-neon", "Orchestrator (Neon)"),
            ("gemini-pro-orchestrator", "Orchestrator (Carbon)"),
            ("claude-opus-5-5-high", "Claude Opus 5.5"),
            ("claude-sonnet-5-5-high", "Claude Sonnet 5.5"),
        ),
    },
    "qwen": {
        "label": "Qwen Code",
        "exe": "qwen",
        "default_provider": "DashScope",
        "base_url_env": "OPENAI_BASE_URL",
        "api_key_env": "OPENAI_API_KEY",
        "alt_key_envs": ("DASHSCOPE_API_KEY",),
        "default_efforts": ["low", "medium", "high", "xhigh"],
        "default_models": (
            ("qwen4-max", "Qwen4-Max"),
            ("qwen3-coder-plus", "Qwen3 Coder Plus"),
            ("qwen3-max", "Qwen3 Max"),
            ("qwen3-flash", "Qwen3 Flash"),
        ),
    },
    "qoder": {
        "label": "Qoder",
        "exe": "qodercli",
        "default_provider": "Qoder",
        "base_url_env": "OPENAI_BASE_URL",
        "api_key_env": "OPENAI_API_KEY",
        "alt_key_envs": ("QODER_API_KEY",),
        "default_efforts": list(FIXED_EFFORTS.get("qoder", ())),
        "default_models": (
            ("Qwen4-Max", "Qwen4-Max"),
            ("auto", "Qoder Auto"),
        ),
    },
}

_VERSION_RE = re.compile(r"\b(\d+\.\d+(?:\.\d+)?(?:-[A-Za-z0-9._-]+)?)\b")
_CHANNEL_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")
_SAFE_ID_CHARS_RE = re.compile(r"[^A-Za-z0-9_.-]+")
_KEY_ENV_RE = re.compile(r"_(API_KEY|AUTH_TOKEN|ACCESS_TOKEN|TOKEN|SECRET)$", re.IGNORECASE)
_URL_ENV_RE = re.compile(r"_BASE_URL$", re.IGNORECASE)
_JSONC_LINE_COMMENT_RE = re.compile(r"(?m)//[^\n]*$")
_JSONC_BLOCK_COMMENT_RE = re.compile(r"/\*.*?\*/", re.DOTALL)
_JSONC_TRAILING_COMMA_RE = re.compile(r",(\s*[}\]])")

_PROBE_CACHE_LOCK = threading.Lock()
_VERSION_CACHE: Dict[Tuple[str, str], Tuple[float, str]] = {}
_CLI_MODELS_CACHE: Dict[Tuple[str, str, str], Tuple[float, List[ModelInfo]]] = {}
_CACHE_TTL_S = 300.0
_DAILY_CACHE_TTL_S = 300.0
_DAILY_COLD_WAIT_S = 1.0
_DAILY_POOL = ThreadPoolExecutor(max_workers=2, thread_name_prefix="orch-usage")
_WARM_POOL = ThreadPoolExecutor(max_workers=4, thread_name_prefix="orch-warm")
_DAILY_CACHE: Dict[Tuple[str, str, str], Tuple[float, Future]] = {}
_DAILY_LAST: Dict[Tuple[str, str, str], Dict[str, Dict[str, Any]]] = {}
_WARM_MODEL_HOMES: Dict[str, float] = {}


def clear_discovery_caches() -> None:
    """Clear in-memory CLI version, model discovery, and daily usage caches (useful in tests)."""
    with _PROBE_CACHE_LOCK:
        _VERSION_CACHE.clear()
        _CLI_MODELS_CACHE.clear()
        _DAILY_CACHE.clear()
        _DAILY_LAST.clear()
        _WARM_MODEL_HOMES.clear()


def mask_api_key(value: str) -> str:
    """Mask an API key or secret token so raw credentials are never returned over HTTP."""
    s = (value or "").strip()
    if not s:
        return ""
    if s.lower().startswith("sk-"):
        return "sk-...****"
    if s.startswith("${") and s.endswith("}"):
        return "${...}****"
    return "****"


def _sanitize_model_id_segment(raw: str) -> str:
    cleaned = _SAFE_ID_CHARS_RE.sub("-", (raw or "").strip()).strip("-.")
    return cleaned or "default"


def _slugify_channel_id(raw: str, backend: str) -> str:
    cleaned = _SAFE_ID_CHARS_RE.sub("-", (raw or "").strip().lower()).strip("-.")
    if not cleaned:
        cleaned = f"{backend}-custom"
    if not cleaned[0].isalnum():
        cleaned = f"ch-{cleaned}"
    return cleaned[:64]


def _default_run_cmd(args: Sequence[str], timeout: float = 2.5) -> Tuple[int, str]:
    from . import system_status as rt_sys

    arg_list = list(args)
    binary = str(arg_list[0]) if arg_list else ""
    is_agy = Path(binary).name == "agy" if binary else False
    child_env = rt_sys.env_with_binary_path(binary, disable_agy_auto_update=is_agy) if binary else None
    try:
        proc = subprocess.run(
            arg_list,
            capture_output=True,
            text=True,
            timeout=timeout,
            env=child_env,
            check=False,
        )
        return proc.returncode, (proc.stdout or proc.stderr or "")
    except (OSError, subprocess.SubprocessError, TypeError):
        return 1, ""


def _probe_version(
    backend: str,
    binary_path: str,
    *,
    run_fn: Optional[Callable[[Sequence[str], float], Tuple[int, str]]] = None,
) -> str:
    if not binary_path:
        return ""
    use_cache = run_fn is None
    cache_key = (backend, binary_path)
    now = time.monotonic()
    if use_cache:
        with _PROBE_CACHE_LOCK:
            hit = _VERSION_CACHE.get(cache_key)
            if hit is not None and now - hit[0] < _CACHE_TTL_S:
                return hit[1]

    runner = run_fn or _default_run_cmd
    rc, out = runner([binary_path, "--version"], 2.5)
    version = ""
    if rc == 0 and out.strip():
        first_line = out.strip().splitlines()[0].strip()
        m = _VERSION_RE.search(first_line)
        version = m.group(1) if m else first_line[:64]
    if use_cache:
        with _PROBE_CACHE_LOCK:
            _VERSION_CACHE[cache_key] = (now, version)
    return version


def _read_json_safe(path: Path) -> Optional[Dict[str, Any]]:
    try:
        st = os.stat(path)
        if not stat.S_ISREG(st.st_mode) or st.st_size > 2 << 20:
            return None
        raw = path.read_text(encoding="utf-8", errors="replace")
        data = json.loads(raw)
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def _read_jsonc_safe(path: Path) -> Optional[Dict[str, Any]]:
    try:
        if not path.is_file() or path.stat().st_size > 2 << 20:
            return None
        raw = path.read_text(encoding="utf-8", errors="replace")
        # Strip comments outside of strings conservatively (line comments not after http(s):)
        cleaned = _JSONC_BLOCK_COMMENT_RE.sub("", raw)
        lines: List[str] = []
        for ln in cleaned.splitlines():
            # Keep URLs like "https://..." intact while stripping standalone/trailing `//` comments.
            idx = ln.find("//")
            if idx != -1:
                prefix = ln[:idx]
                if not prefix.rstrip().endswith((":", "http:", "https:")) and prefix.count('"') % 2 == 0:
                    ln = prefix
            lines.append(ln)
        cleaned = _JSONC_TRAILING_COMMA_RE.sub(r"\1", "\n".join(lines))
        data = json.loads(cleaned)
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def _read_toml_safe(path: Path) -> Optional[Dict[str, Any]]:
    try:
        if not path.is_file() or path.stat().st_size > 2 << 20:
            return None
        try:
            import tomllib
        except ImportError:  # pragma: no cover
            import tomli as tomllib  # type: ignore[no-redef]
        with path.open("rb") as fh:
            data = tomllib.load(fh)
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def _nonempty_file(path: Path) -> bool:
    try:
        return path.is_file() and path.stat().st_size > 0
    except OSError:
        return False


def _cli_accounts_state_path(home_dir: Path) -> Path:
    return home_dir / ".orch" / "cli_accounts.json"


def _load_selected_accounts(home_dir: Path) -> Dict[str, str]:
    data = _read_json_safe(_cli_accounts_state_path(home_dir)) or {}
    sel = data.get("selected")
    if isinstance(sel, dict):
        return {str(k): str(v) for k, v in sel.items() if isinstance(k, str) and isinstance(v, str)}
    return {}


def _save_selected_accounts(home_dir: Path, selected: Dict[str, str]) -> None:
    path = _cli_accounts_state_path(home_dir)
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {"version": 1, "selected": dict(selected)}
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=".cli_accounts.")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, indent=2, ensure_ascii=False)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _discover_backend_profiles(
    backend: str,
    home_dir: Path,
    env: Mapping[str, str],
) -> Tuple[bool, List[Dict[str, Any]]]:
    """Return `(logged_in, non_secret_profiles)` for one CLI harness. Never reads raw secrets."""
    profiles: List[Dict[str, Any]] = []
    seen_ids: set[str] = set()

    def add_profile(pid: str, label: str, email: str = "", auth_kind: str = "cli_login") -> None:
        clean_id = (pid or "").strip()
        if not clean_id or clean_id in seen_ids:
            return
        seen_ids.add(clean_id)
        profiles.append({
            "id": clean_id,
            "label": label.strip() or clean_id,
            "email": email.strip(),
            "auth_kind": auth_kind,
            "active": False,
        })

    if backend == "claude":
        cred = home_dir / ".claude" / ".credentials.json"
        settings = home_dir / ".claude" / "settings.json"
        if _nonempty_file(cred):
            add_profile("default", "Local CLI session", "", "cli_login")
        elif _nonempty_file(settings):
            add_profile("default", "Claude settings profile", "", "cli_login")
        if env.get("ANTHROPIC_API_KEY") or env.get("ANTHROPIC_AUTH_TOKEN"):
            add_profile("env-api-key", "Environment API key", "", "api_key")

    elif backend == "codex":
        codex_dir = home_dir / ".codex"
        cfg = _read_toml_safe(codex_dir / "config.toml") or {}
        if _nonempty_file(codex_dir / "auth.json"):
            add_profile("default", "Local CLI session", "", "cli_login")
        active_prov = str(cfg.get("model_provider") or "").strip()
        providers_map = cfg.get("model_providers")
        if isinstance(providers_map, dict):
            for pname in sorted(providers_map.keys()):
                ps = str(pname).strip()
                if ps:
                    add_profile(f"provider:{ps}", f"Codex provider ({ps})", "", "profile")
        elif active_prov:
            add_profile(f"provider:{active_prov}", f"Codex provider ({active_prov})", "", "profile")
        if not profiles and _nonempty_file(codex_dir / "config.toml"):
            add_profile("default", "Local CLI config", "", "cli_login")
        if env.get("OPENAI_API_KEY"):
            add_profile("env-api-key", "Environment OpenAI key", "", "api_key")

    elif backend == "opencode":
        oc_dir = home_dir / ".config" / "opencode"
        oc_cfg = _read_jsonc_safe(oc_dir / "opencode.jsonc") or _read_jsonc_safe(oc_dir / "opencode.json") or {}
        auth_file = home_dir / ".local" / "share" / "opencode" / "auth.json"
        if _nonempty_file(auth_file):
            add_profile("default", "Local CLI session", "", "cli_login")
        prov_map = oc_cfg.get("provider")
        if isinstance(prov_map, dict):
            for pname in sorted(prov_map.keys()):
                ps = str(pname).strip()
                if ps:
                    add_profile(f"provider:{ps}", f"OpenCode provider ({ps})", "", "profile")
        if not profiles and bool(oc_cfg):
            add_profile("default", "Local OpenCode config", "", "cli_login")

    elif backend == "agy":
        agy_dir = home_dir / ".gemini" / "antigravity-cli"
        # Check existence/non-empty ONLY; never read OAuth token file contents.
        if _nonempty_file(agy_dir / "antigravity-oauth-token"):
            add_profile("default", "Local Antigravity OAuth", "", "cli_login")
        if env.get("GEMINI_API_KEY") or env.get("GOOGLE_API_KEY"):
            add_profile("env-api-key", "Environment Gemini key", "", "api_key")

    elif backend == "qwen":
        qwen_dir = home_dir / ".qwen"
        if _nonempty_file(qwen_dir / "oauth_creds.json") or _nonempty_file(qwen_dir / "settings.json"):
            add_profile("default", "Local Qwen session", "", "cli_login")
        elif _nonempty_file(qwen_dir / "model-registry.json"):
            add_profile("default", "Local Qwen registry", "", "cli_login")
        if env.get("DASHSCOPE_API_KEY") or env.get("OPENAI_API_KEY"):
            add_profile("env-api-key", "Environment Qwen key", "", "api_key")

    elif backend == "qoder":
        user_file = home_dir / ".qoder" / ".auth" / "user"
        # The login blob is opaque. Its presence is enough, never decode credentials.
        try:
            if user_file.is_file() and user_file.stat().st_size > 32:
                add_profile("default", "Local Qoder session", "", "cli_login")
        except OSError:
            pass
        if env.get("QODER_API_KEY"):
            add_profile("env-api-key", "Environment Qoder key", "", "api_key")

    return bool(profiles), profiles


def discover_providers(
    *,
    home_dir: Optional[Path] = None,
    which_fn: Callable[[str], Optional[str]] = shutil.which,
    run_fn: Optional[Callable[[Sequence[str], float], Tuple[int, str]]] = None,
    env: Optional[Mapping[str, str]] = None,
) -> List[Dict[str, Any]]:
    """Auto-discover all 6 local CLI harnesses and their non-secret account profiles."""
    from . import system_status as rt_sys

    home = Path(home_dir).expanduser().resolve() if home_dir else Path.home().resolve()
    env_map = os.environ if env is None else env
    selected_map = _load_selected_accounts(home)

    out: List[Dict[str, Any]] = []
    for backend in SUPPORTED_BACKENDS:
        spec = PROVIDER_SPECS[backend]
        binary = rt_sys.resolve_cli_binary(str(spec["exe"]), which_fn=which_fn, home_dir=home)
        installed = bool(binary)
        version = _probe_version(backend, binary, run_fn=run_fn) if installed else ""
        logged_in, accounts = _discover_backend_profiles(backend, home, env_map)

        active_id = ""
        if accounts:
            saved = selected_map.get(backend, "")
            if saved and any(a["id"] == saved for a in accounts):
                active_id = saved
            else:
                active_id = accounts[0]["id"]
            for acc in accounts:
                acc["active"] = (acc["id"] == active_id)

        out.append({
            "backend": backend,
            "label": str(spec["label"]),
            "installed": installed,
            "binary_path": binary,
            "version": version,
            "logged_in": logged_in,
            "active_account_id": active_id,
            "accounts": accounts,
        })
    return out


def switch_cli_account(
    backend: str,
    account_id: str,
    *,
    home_dir: Optional[Path] = None,
    which_fn: Callable[[str], Optional[str]] = shutil.which,
    run_fn: Optional[Callable[[Sequence[str], float], Tuple[int, str]]] = None,
    env: Optional[Mapping[str, str]] = None,
) -> Tuple[int, Dict[str, Any]]:
    """Select an active non-secret local CLI account profile for `backend`."""
    b = (backend or "").strip().lower()
    aid = (account_id or "").strip()
    if b not in SUPPORTED_BACKENDS:
        return 400, {"ok": False, "error": f"Unknown backend: {backend!r}"}
    if not aid:
        return 400, {"ok": False, "error": "account_id is required"}

    home = Path(home_dir).expanduser().resolve() if home_dir else Path.home().resolve()
    providers = discover_providers(home_dir=home, which_fn=which_fn, run_fn=run_fn, env=env)
    prov = next((p for p in providers if p["backend"] == b), None)
    if prov is None:
        return 404, {"ok": False, "error": f"Provider not found: {b}"}
    known_ids = {a["id"] for a in prov["accounts"]}
    if known_ids and aid not in known_ids:
        return 404, {"ok": False, "error": f"Unknown account_id {aid!r} for {b}"}

    selected = _load_selected_accounts(home)
    selected[b] = aid
    _save_selected_accounts(home, selected)

    updated_providers = discover_providers(home_dir=home, which_fn=which_fn, run_fn=run_fn, env=env)
    updated_prov = next(p for p in updated_providers if p["backend"] == b)
    return 200, {"ok": True, "provider": updated_prov}


# --------------------------------------------------------------------------- CLI model auto-discovery


_AGY_SUFFIX_RE = re.compile(r"-(low|medium|high|xhigh|max)$", re.IGNORECASE)
_AGY_LEVEL_LABEL_RE = re.compile(r"\s*\((?:low|medium|high|xhigh|max)\)\s*$", re.IGNORECASE)
_AGY_LEVEL_ORDER: Tuple[str, ...] = ("low", "medium", "high", "xhigh", "max")
_QWEN_FLASH_RE = re.compile(r"(?:^|[\s_\-/·.])(flash|lite|mini|haiku|nano)(?:$|[\s_\-/·.\d])", re.IGNORECASE)
_QWEN_FLAGSHIP_RE = re.compile(
    r"(?:^|/)((?:qwen4-max|qwen3(?:\.\d+)?-max|qwen-max|qwq|deepseek-v4-pro|glm-5|claude-opus|gpt-6|kimi-k3))",
    re.IGNORECASE,
)
_TRAILING_PAREN_RE = re.compile(r"\s*\(([^()]{1,64})\)\s*$")


def qwen_efforts_for_model(model_name: str) -> Tuple[List[str], str]:
    """Return `(efforts, default_effort)` for a Qwen Code model.
    Never treats `-max` in model names (`qwen4-max`, `qwen3.8-max`, `glm-4-max`) as an effort suffix."""
    m = (model_name or "").strip()
    if _QWEN_FLAGSHIP_RE.search(m):
        return ["low", "medium", "high", "xhigh"], "high"
    if _QWEN_FLASH_RE.search(m):
        return ["low", "medium", "high"], "high"
    return ["low", "medium", "high", "xhigh"], "high"


def _strip_redundant_provider_suffix(label: str, provider: str) -> str:
    clean = (label or "").strip()
    if not clean or not provider:
        return clean
    m = _TRAILING_PAREN_RE.search(clean)
    if not m:
        return clean
    paren = m.group(1).strip()
    p_norm = re.sub(r"[^a-z0-9]+", "", provider.lower())
    paren_norm = re.sub(r"[^a-z0-9]+", "", paren.lower())
    if paren_norm and p_norm and (paren_norm == p_norm or paren_norm in p_norm or p_norm in paren_norm):
        stripped = clean[:m.start()].strip()
        if stripped:
            return stripped
    return clean


def _derive_qwen_provider_and_label(
    raw_id: str,
    raw_name: str,
    base_url: str,
    protocol: str,
) -> Tuple[str, str]:
    """Derive a clean human-readable provider label and clean model label for Qwen `modelProviders`."""
    url_low = (base_url or "").strip().lower()
    name_str = (raw_name or "").strip()
    paren_match = _TRAILING_PAREN_RE.search(name_str)
    paren_text = paren_match.group(1).strip() if paren_match else ""
    paren_low = paren_text.lower()

    provider = ""
    if "token-plan" in url_low or "token plan" in paren_low or "token-plan" in paren_low:
        provider = "Token Plan"
    elif "dashscope.aliyuncs.com" in url_low or "dashscope" in paren_low:
        provider = "DashScope"
    elif "zenmux.ai" in url_low or "zenmux" in paren_low:
        provider = "ZenMux"
    elif "llm-chat-api" in url_low or "llmchat" in paren_low or "llm chat" in paren_low:
        provider = "LLM Chat"
    elif "primus-gateway" in url_low or "primus" in paren_low:
        provider = "Primus Gateway"
    elif paren_text:
        provider = paren_text if any(c.isupper() for c in paren_text) else paren_text.title()
    elif "/" in raw_id:
        prefix = raw_id.partition("/")[0].strip()
        provider = {
            "openai": "OpenAI",
            "anthropic": "Anthropic",
            "google": "Google",
            "qwen": "Qwen",
            "deepseek": "DeepSeek",
        }.get(prefix.lower(), prefix)
    else:
        proto = (protocol or "").strip().lower()
        provider = {"anthropic": "Anthropic", "openai": "OpenAI", "gemini": "Google"}.get(proto, protocol or "DashScope")

    base_label = name_str or raw_id
    label = _strip_redundant_provider_suffix(base_label, provider)
    return provider, label


def discover_qwen_provider_routes(home_dir: Optional[Path] = None) -> Dict[str, Dict[str, str]]:
    """Read non-secret Qwen provider routing hints (`auth_type`, `base_url`, `env_key`) from `~/.qwen/settings.json`.
    NEVER reads or returns raw API key values."""
    home = Path(home_dir).expanduser().resolve() if home_dir else Path.home().resolve()
    cfg = _read_json_safe(home / ".qwen" / "settings.json") or {}
    mp = cfg.get("modelProviders")
    if not isinstance(mp, dict):
        return {}
    proto_map = cfg.get("providerProtocol") if isinstance(cfg.get("providerProtocol"), dict) else {}
    routes: Dict[str, Dict[str, str]] = {}
    for protocol, entries in mp.items():
        if not isinstance(entries, list):
            continue
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            mid = str(entry.get("id") or "").strip()
            if not mid:
                continue
            raw_name = str(entry.get("name") or "").strip()
            base_url = str(entry.get("baseUrl") or "").strip()
            env_key = str(entry.get("envKey") or "").strip()
            wire_api = str(entry.get("wireApi") or "").strip()
            provider, _label = _derive_qwen_provider_and_label(mid, raw_name, base_url, str(protocol))
            auth = str(proto_map.get(protocol) or protocol or "").strip()
            if auth in ("openai", "openai-responses"):
                auth = {"responses": "openai-responses", "chat-completions": "openai"}.get(wire_api, auth)
            hint = {
                "auth_type": auth,
                "base_url": base_url,
                "env_key": env_key,
                "provider": provider,
                "model": mid,
            }
            prov_slug = _sanitize_model_id_segment(provider.lower())
            mid_slug = _sanitize_model_id_segment(mid.lower())
            for key in (
                f"discovered:qwen:{provider}/{mid}",
                f"discovered:qwen:{provider.lower()}/{mid.lower()}",
                f"qwen.{prov_slug}.{mid_slug}",
                f"qwen.{prov_slug}.{mid}",
            ):
                routes.setdefault(key, hint)
                routes.setdefault(key.lower(), hint)
    return routes


_CLAUDE_LIST_MODELS_STDIN = (
    json.dumps({
        "type": "control_request",
        "request_id": "orch-model-discovery",
        "request": {"subtype": "list_models"},
    })
    + "\n"
)


def _claude_label_from_id(model_id: str) -> str:
    clean = re.sub(r"-\d{8}(?=$|\[)", "", model_id.strip())
    win_suffix = ""
    m_win = re.search(r"\[([^\]]+)\]$", clean)
    if m_win:
        win_suffix = f" ({m_win.group(1).upper()} context)"
        clean = clean[:m_win.start()]
    parts = [p for p in clean.split("-") if p]
    if not parts:
        return model_id
    out_parts: List[str] = []
    i = 0
    while i < len(parts):
        p = parts[i]
        if p.isdigit() and i + 1 < len(parts) and parts[i + 1].isdigit():
            out_parts.append(f"{p}.{parts[i + 1]}")
            i += 2
            continue
        out_parts.append(p.capitalize())
        i += 1
    return " ".join(out_parts) + win_suffix


def parse_claude_model_list(stdout: str) -> List[Tuple[str, str, List[str], str]]:
    """Parse Claude Code `control_response` for `list_models` into `(model_id, label, efforts, default_effort)`."""
    for raw_line in (stdout or "").splitlines():
        line = raw_line.strip()
        if not line.startswith("{") or "control_response" not in line:
            continue
        try:
            parsed = json.loads(line)
        except ValueError:
            continue
        if not isinstance(parsed, dict) or parsed.get("type") != "control_response":
            continue
        resp = parsed.get("response")
        if not isinstance(resp, dict) or resp.get("subtype") != "success":
            continue
        inner = resp.get("response")
        models = inner.get("models") if isinstance(inner, dict) else None
        if not isinstance(models, list):
            continue

        out: List[Tuple[str, str, List[str], str]] = []
        seen_ids: set[str] = set()
        for entry in models:
            if not isinstance(entry, dict) or entry.get("disabled") is True:
                continue
            val = str(entry.get("value") or "").strip()
            resolved = str(entry.get("resolvedModel") or "").strip()
            if not val:
                continue
            # Use versioned resolvedModel when value is a short alias (default/sonnet/haiku/opus) without [1m] suffix.
            if val == "default":
                if not resolved or resolved == "default":
                    continue
                canon_id = resolved
            elif resolved and "[" not in val and resolved.lower() != val.lower():
                canon_id = resolved
            else:
                canon_id = val

            low = canon_id.lower()
            if low in seen_ids:
                continue
            seen_ids.add(low)

            disp = str(entry.get("displayName") or "").strip()
            if not disp or val == "default" or (canon_id != val and disp.lower() in ("default", "sonnet", "haiku", "opus")):
                label = _claude_label_from_id(canon_id)
            else:
                label = disp

            raw_efforts = entry.get("supportedEffortLevels")
            supports_effort = entry.get("supportsEffort")
            if isinstance(raw_efforts, list) and raw_efforts:
                efforts = [str(e).strip().lower() for e in raw_efforts if isinstance(e, str) and e.strip()]
            elif supports_effort is False:
                efforts = []
            else:
                efforts = list(FIXED_EFFORTS.get("claude", ()))

            def_eff = "high" if "high" in efforts else (efforts[0] if efforts else "")
            out.append((canon_id, label, efforts, def_eff))
        if out:
            return out
    return []


def _probe_claude_models(
    binary_path: str,
    *,
    run_fn: Optional[Callable[[Sequence[str], float], Tuple[int, str]]] = None,
    timeout: float = 4.0,
) -> List[Tuple[str, str, List[str], str]]:
    """Run zero-turn Claude Code `list_models` control_request over `--print stream-json`."""
    from . import system_status as rt_sys

    cmd = [binary_path, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"]
    if run_fn is not None:
        rc, out = run_fn(cmd, timeout)
        return parse_claude_model_list(out) if (rc == 0 and out) else []

    import select

    child_env = rt_sys.env_with_binary_path(binary_path)
    proc: Optional[subprocess.Popen[str]] = None
    lines: List[str] = []
    try:
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            env=child_env,
        )
        if proc.stdin is not None:
            proc.stdin.write(_CLAUDE_LIST_MODELS_STDIN)
            proc.stdin.flush()
        deadline = time.monotonic() + max(0.5, float(timeout))
        while proc.stdout is not None and time.monotonic() < deadline:
            remaining = max(0.05, deadline - time.monotonic())
            ready, _, _ = select.select([proc.stdout], [], [], min(0.25, remaining))
            if not ready:
                if proc.poll() is not None:
                    break
                continue
            line = proc.stdout.readline()
            if not line:
                break
            lines.append(line)
            if "control_response" in line:
                parsed = parse_claude_model_list(line)
                if parsed:
                    return parsed
    except (OSError, ValueError, subprocess.SubprocessError):
        pass
    finally:
        if proc is not None:
            try:
                proc.terminate()
            except OSError:
                pass
            try:
                proc.wait(timeout=0.5)
            except subprocess.SubprocessError:
                try:
                    proc.kill()
                    proc.wait(timeout=0.5)
                except (OSError, subprocess.SubprocessError):
                    pass
    return parse_claude_model_list("".join(lines))


def _agy_default_efforts_for_model(model_id: str) -> Tuple[List[str], str]:
    low = (model_id or "").strip().lower()
    if "orchestrator" in low:
        return [], ""
    if low.startswith("claude-") or "carbon" in low:
        return ["low", "medium", "high"], "high"
    return ["low", "medium", "high", "xhigh"], "high"


def _collapse_agy_models(out_text: str) -> List[Tuple[str, str, str, List[str], str]]:
    """Parse `agy models` output (`<id>\\t<label>` or block format) and collapse `-(low|medium|high|xhigh|max)` families.
    Returns list of `(model_id, provider, clean_label, efforts, default_effort)`."""
    order: List[str] = []
    families: Dict[str, Dict[str, Any]] = {}
    standalone: List[Tuple[str, str, str, List[str], str]] = []

    def _add_pair(mid: str, label: str, *, explicit_provider: str = "", explicit_efforts: Optional[List[str]] = None) -> None:
        m = _AGY_SUFFIX_RE.search(mid)
        if m:
            level = m.group(1).lower()
            stem = mid[:m.start()]
            if stem not in families:
                order.append(f"fam:{stem}")
                families[stem] = {
                    "stem": stem,
                    "variants": {},
                    "label": _AGY_LEVEL_LABEL_RE.sub("", label).strip() or stem,
                    "provider": explicit_provider,
                }
            families[stem]["variants"][level] = mid
            if explicit_provider and not families[stem]["provider"]:
                families[stem]["provider"] = explicit_provider
            clean_lbl = _AGY_LEVEL_LABEL_RE.sub("", label).strip()
            if clean_lbl and level == "high":
                families[stem]["label"] = clean_lbl
        else:
            order.append(f"one:{len(standalone)}")
            prov = explicit_provider or ("Anthropic" if mid.lower().startswith("claude-") else "Google")
            if explicit_efforts is not None:
                effs = list(explicit_efforts)
                def_eff = "high" if "high" in effs else (effs[0] if effs else "")
            else:
                effs, def_eff = ([], "")
            standalone.append((mid, prov, label, effs, def_eff))

    cur_block: Dict[str, str] = {}

    def _flush_block() -> None:
        mid = cur_block.get("model_id", "").strip()
        if not mid:
            cur_block.clear()
            return
        label = cur_block.get("label", "").strip() or mid
        prov = cur_block.get("provider", "").strip()
        raw_eff = cur_block.get("efforts", "").strip()
        effs: Optional[List[str]] = None
        if raw_eff:
            effs = [e.strip().lower() for e in re.split(r"[,\s]+", raw_eff) if e.strip().lower() in _AGY_LEVEL_ORDER]
        elif cur_block.get("supports_thinking", "").strip().lower() == "false":
            effs = []
        _add_pair(mid, label, explicit_provider=prov, explicit_efforts=effs)
        cur_block.clear()

    for line in (out_text or "").splitlines():
        if "\t" in line:
            _flush_block()
            mid, _, raw_label = line.partition("\t")
            mid = mid.strip()
            if not mid or " " in mid:
                continue
            _add_pair(mid, raw_label.strip() or mid)
            continue
        stripped = line.strip()
        if not stripped:
            _flush_block()
            continue
        if ":" in stripped:
            k, _, v = stripped.partition(":")
            kl = k.strip().lower()
            vl = v.strip()
            if kl == "model id":
                _flush_block()
                cur_block["model_id"] = vl
            elif kl in ("name", "display name", "label"):
                cur_block["label"] = vl
            elif kl == "provider":
                cur_block["provider"] = vl
            elif kl == "supports thinking":
                cur_block["supports_thinking"] = vl
            elif kl in ("thinking efforts", "efforts", "supported efforts"):
                cur_block["efforts"] = vl
    _flush_block()

    results: List[Tuple[str, str, str, List[str], str]] = []
    for token in order:
        if token.startswith("fam:"):
            fam = families[token[4:]]
            variants: Dict[str, str] = fam["variants"]
            efforts = [lvl for lvl in _AGY_LEVEL_ORDER if lvl in variants]
            if not efforts:
                continue
            if "high" in variants:
                canon_id = variants["high"]
                def_eff = "high"
            elif "medium" in variants:
                canon_id = variants["medium"]
                def_eff = "medium"
            else:
                def_eff = efforts[-1]
                canon_id = variants[def_eff]
            provider = fam.get("provider") or ("Anthropic" if canon_id.lower().startswith("claude-") else "Google")
            results.append((canon_id, provider, fam["label"], efforts, def_eff))
        else:
            idx = int(token[4:])
            results.append(standalone[idx])
    return results


def _discover_models_for_backend(
    backend: str,
    binary_path: str,
    home_dir: Path,
    *,
    run_fn: Optional[Callable[[Sequence[str], float], Tuple[int, str]]] = None,
    probe_cli: bool = True,
) -> List[ModelInfo]:
    """Discover models for one installed CLI harness via fast local metadata and optional CLI probe."""
    spec = PROVIDER_SPECS[backend]
    default_efforts = list(spec.get("default_efforts") or ())
    default_provider = str(spec.get("default_provider") or "")
    found: List[ModelInfo] = []
    seen: set[Tuple[str, str]] = set()

    def add_model(
        model_name: str,
        *,
        provider: str = "",
        label: str = "",
        efforts: Optional[Sequence[str]] = None,
        default_effort: str = "",
    ) -> None:
        m = (model_name or "").strip()
        p = (provider or default_provider).strip()
        if not m:
            return
        key = (p.lower(), m.lower())
        if key in seen:
            return
        seen.add(key)
        eff = list(default_efforts if efforts is None else efforts)
        mid = f"{p}/{m}" if (backend == "opencode" and p and "/" not in m) else m
        clean_lbl = _strip_redundant_provider_suffix((label or m).strip(), p) if label else m
        found.append(
            ModelInfo(
                id=mid,
                backend=backend,
                provider=p,
                model=m,
                label=clean_lbl or m,
                efforts=eff,
                default_effort=default_effort or (eff[0] if eff and backend == "claude" else ("high" if "high" in eff and backend in ("qwen", "agy", "opencode") else "")),
            )
        )

    if backend == "codex":
        cfg = _read_toml_safe(home_dir / ".codex" / "config.toml") or {}
        cfg_model = str(cfg.get("model") or "").strip()
        cfg_eff = str(cfg.get("model_reasoning_effort") or "").strip()
        cfg_prov = str(cfg.get("model_provider") or "").strip() or "OpenAI"
        if cfg_model:
            add_model(cfg_model, provider=cfg_prov, label=cfg_model, default_effort=cfg_eff)
        mcache = _read_json_safe(home_dir / ".codex" / "models_cache.json") or {}
        raw_cached = mcache.get("models")
        if isinstance(raw_cached, list):
            for entry in raw_cached:
                if not isinstance(entry, dict):
                    continue
                slug = str(entry.get("slug") or entry.get("id") or "").strip()
                if not slug:
                    continue
                disp = str(entry.get("display_name") or entry.get("name") or slug).strip()
                levels_raw = entry.get("supported_reasoning_levels")
                effs: Optional[List[str]] = None
                if isinstance(levels_raw, list) and levels_raw:
                    parsed_lvls: List[str] = []
                    for lv in levels_raw:
                        if isinstance(lv, str) and lv.strip():
                            parsed_lvls.append(lv.strip().lower())
                        elif isinstance(lv, dict) and str(lv.get("effort") or "").strip():
                            parsed_lvls.append(str(lv["effort"]).strip().lower())
                    if parsed_lvls:
                        effs = parsed_lvls
                def_lvl = str(entry.get("default_reasoning_level") or "").strip().lower()
                add_model(slug, provider=cfg_prov, label=disp, efforts=effs, default_effort=def_lvl)

    elif backend == "opencode":
        oc_dir = home_dir / ".config" / "opencode"
        oc_cfg = _read_jsonc_safe(oc_dir / "opencode.jsonc") or _read_jsonc_safe(oc_dir / "opencode.json") or {}
        top_model = str(oc_cfg.get("model") or "").strip()
        if top_model and "/" in top_model:
            p, _, m = top_model.partition("/")
            add_model(m, provider=p, label=m)
        prov_map = oc_cfg.get("provider")
        if isinstance(prov_map, dict):
            for pname, pval in prov_map.items():
                if not isinstance(pval, dict):
                    continue
                models_map = pval.get("models")
                if isinstance(models_map, dict):
                    for mkey, mval in models_map.items():
                        mlabel = str(mval.get("name") or mkey) if isinstance(mval, dict) else str(mkey)
                        variants = mval.get("variants") if isinstance(mval, dict) else None
                        effs = list(variants.keys()) if isinstance(variants, dict) else default_efforts
                        add_model(str(mkey), provider=str(pname), label=mlabel, efforts=effs)
        if probe_cli and binary_path:
            runner = run_fn or _default_run_cmd
            rc, out = runner([binary_path, "models"], 3.0)
            if rc == 0 and out:
                for line in out.splitlines():
                    tok = line.strip()
                    if not tok or " " in tok or "/" not in tok:
                        continue
                    p, _, m = tok.partition("/")
                    p, m = p.strip(), m.strip()
                    if p and m:
                        add_model(m, provider=p, label=m, efforts=default_efforts, default_effort="high")

    elif backend == "qwen":
        qwen_cfg = _read_json_safe(home_dir / ".qwen" / "settings.json") or {}
        mp = qwen_cfg.get("modelProviders")
        if isinstance(mp, dict):
            for protocol, entries in mp.items():
                if not isinstance(entries, list):
                    continue
                for entry in entries:
                    if not isinstance(entry, dict):
                        continue
                    mid = str(entry.get("id") or "").strip()
                    if not mid:
                        continue
                    raw_name = str(entry.get("name") or "").strip()
                    base_url = str(entry.get("baseUrl") or "").strip()
                    prov, clean_label = _derive_qwen_provider_and_label(mid, raw_name, base_url, str(protocol))
                    effs, def_eff = qwen_efforts_for_model(mid)
                    add_model(mid, provider=prov, label=clean_label, efforts=effs, default_effort=def_eff)

        reg = _read_json_safe(home_dir / ".qwen" / "model-registry.json") or {}
        raw_models = reg.get("models")
        if isinstance(raw_models, list):
            for entry in raw_models:
                if isinstance(entry, dict):
                    mid = str(entry.get("id") or entry.get("model") or "").strip()
                    mlabel = str(entry.get("name") or entry.get("label") or mid).strip()
                    mprov = str(entry.get("provider") or "").strip() or default_provider
                    if mid:
                        effs, def_eff = qwen_efforts_for_model(mid)
                        add_model(mid, provider=mprov, label=mlabel, efforts=effs, default_effort=def_eff)
        elif isinstance(raw_models, dict):
            for mid, entry in raw_models.items():
                mlabel = str(entry.get("name") or entry.get("label") or mid) if isinstance(entry, dict) else str(mid)
                mprov = str(entry.get("provider") or "").strip() if isinstance(entry, dict) else ""
                effs, def_eff = qwen_efforts_for_model(str(mid))
                add_model(str(mid), provider=mprov or default_provider, label=mlabel, efforts=effs, default_effort=def_eff)

    elif backend == "claude" and probe_cli and binary_path:
        from . import model_picker as rt_model_picker

        for cid, clbl, ceffs, cdef in _probe_claude_models(binary_path, run_fn=run_fn, timeout=4.0):
            cprov = (
                rt_model_picker.infer_provider_from_label(clbl)
                or rt_model_picker.infer_provider_from_model_id("claude", cid)
                or default_provider
            )
            add_model(cid, provider=cprov, label=clbl, efforts=ceffs, default_effort=cdef)

    elif backend == "agy" and probe_cli and binary_path:
        runner = run_fn or _default_run_cmd
        rc, out = runner([binary_path, "models"], 8.0)
        if rc == 0 and out:
            for canon_id, prov, clean_lbl, effs, def_eff in _collapse_agy_models(out):
                add_model(canon_id, provider=prov, label=clean_lbl, efforts=effs, default_effort=def_eff)

    elif backend == "qoder" and probe_cli and binary_path:
        runner = run_fn or _default_run_cmd
        rc, out = runner([binary_path, "--list-models"], 3.0)
        if rc == 0 and out:
            for line in out.splitlines():
                tok = line.strip()
                if tok and " " not in tok and not tok.startswith(("Error", "Warning", "-")):
                    add_model(tok, provider=default_provider, label=tok)

    # Always supplement with well-known default models for installed harnesses so zero-YAML works out of the box.
    seen_agy_stems = {
        _AGY_SUFFIX_RE.sub("", item.model.lower()) for item in found if item.backend == "agy"
    }
    for m_id, m_label in spec.get("default_models", ()):
        if backend == "opencode" and "/" in m_id:
            p, _, m = m_id.partition("/")
            add_model(m, provider=p, label=m_label)
        elif backend == "qwen":
            effs, def_eff = qwen_efforts_for_model(m_id)
            add_model(m_id, provider=default_provider, label=m_label, efforts=effs, default_effort=def_eff)
        elif backend == "agy":
            stem = _AGY_SUFFIX_RE.sub("", m_id.lower())
            if stem in seen_agy_stems:
                continue
            seen_agy_stems.add(stem)
            prov = "Anthropic" if m_id.lower().startswith("claude-") else "Google"
            effs, def_eff = _agy_default_efforts_for_model(m_id)
            add_model(m_id, provider=prov, label=m_label, efforts=effs, default_effort=def_eff)
        else:
            add_model(m_id, provider=default_provider, label=m_label)

    return found


def discover_cli_models(
    *,
    home_dir: Optional[Path] = None,
    which_fn: Callable[[str], Optional[str]] = shutil.which,
    run_fn: Optional[Callable[[Sequence[str], float], Tuple[int, str]]] = None,
    probe_cli: bool = True,
) -> Dict[str, List[ModelInfo]]:
    """Return `{backend: [ModelInfo, ...]}` for every installed local CLI harness."""
    from . import system_status as rt_sys

    home = Path(home_dir).expanduser().resolve() if home_dir else Path.home().resolve()
    use_cache = run_fn is None and which_fn is shutil.which
    now = time.monotonic()

    result: Dict[str, List[ModelInfo]] = {}
    for backend in SUPPORTED_BACKENDS:
        exe = str(PROVIDER_SPECS[backend]["exe"])
        binary = rt_sys.resolve_cli_binary(exe, which_fn=which_fn, home_dir=home)
        if not binary:
            continue
        cache_key = (backend, binary, str(home))
        if use_cache:
            with _PROBE_CACHE_LOCK:
                hit = _CLI_MODELS_CACHE.get(cache_key)
                if hit is not None and now - hit[0] < _CACHE_TTL_S:
                    result[backend] = list(hit[1])
                    continue
        models = _discover_models_for_backend(backend, binary, home, run_fn=run_fn, probe_cli=probe_cli)
        if use_cache:
            with _PROBE_CACHE_LOCK:
                _CLI_MODELS_CACHE[cache_key] = (now, list(models))
        result[backend] = models
    return result


# --------------------------------------------------------------------------- Custom channels in .orch/settings.yaml


def _settings_file(workspace: Path) -> Path:
    return Path(workspace).expanduser().resolve() / ".orch" / "settings.yaml"


def _load_settings_yaml(workspace: Optional[Path]) -> Dict[str, Any]:
    if workspace is None:
        return {}
    path = _settings_file(workspace)
    if not path.is_file():
        return {}
    try:
        data = yaml.safe_load(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _write_settings_yaml(workspace: Path, data: Dict[str, Any], *, has_secrets: bool = False) -> Path:
    path = _settings_file(workspace)
    path.parent.mkdir(parents=True, exist_ok=True)
    rendered = yaml.safe_dump(data, sort_keys=False, allow_unicode=True, width=10 ** 6)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=".settings.")
    try:
        if has_secrets:
            try:
                os.fchmod(fd, 0o600)
            except OSError:
                pass
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(rendered)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
        if has_secrets:
            try:
                os.chmod(path, 0o600)
            except OSError:
                pass
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    return path


def _parse_channel_tags(tags: Any) -> Dict[str, str]:
    out: Dict[str, str] = {}
    if not isinstance(tags, (list, tuple)):
        return out
    for raw in tags:
        s = str(raw or "")
        if s == "channel_placeholder":
            out["placeholder"] = "1"
        elif ":" in s:
            k, _, v = s.partition(":")
            if k in ("channel", "channel_label", "channel_provider"):
                out[k] = v
    return out


def _extract_env_url_and_key(env: Mapping[str, Any]) -> Tuple[str, str]:
    base_url = ""
    api_key = ""
    for k, v in env.items():
        ks = str(k or "")
        vs = str(v or "").strip()
        if not vs:
            continue
        if not base_url and _URL_ENV_RE.search(ks):
            base_url = vs
        if not api_key and _KEY_ENV_RE.search(ks):
            api_key = vs
    return base_url, api_key


def _entry_model_name(backend: str, entry: Mapping[str, Any], mid: str) -> str:
    opts = entry.get("backend_options")
    raw_model = str((opts if isinstance(opts, Mapping) else {}).get("model") or "").strip()
    if backend == "opencode" and "/" in raw_model:
        raw_model = raw_model.partition("/")[2]
    if "#" in raw_model:
        raw_model = raw_model.partition("#")[0]
    return raw_model or mid


def list_channels(
    workspace: Optional[Path],
    settings: Optional[Mapping[str, Any]] = None,
) -> List[Dict[str, Any]]:
    """List custom API key / proxy `*_BASE_URL` channels from `<workspace>/.orch/settings.yaml`.

    NEVER returns raw API keys or tokens; keys are masked as `sk-...****` / `****`.
    """
    cfg = dict(settings) if isinstance(settings, Mapping) and settings else _load_settings_yaml(workspace)
    raw_models = cfg.get("models")
    if not isinstance(raw_models, Mapping):
        return []

    grouped: Dict[str, Dict[str, Any]] = {}
    order: List[str] = []

    for mid, entry in raw_models.items():
        if not isinstance(entry, Mapping):
            continue
        backend = str(entry.get("backend") or "claude").strip().lower()
        env = entry.get("env")
        env_map = env if isinstance(env, Mapping) else {}
        base_url, api_key = _extract_env_url_and_key(env_map)
        tag_info = _parse_channel_tags(entry.get("tags"))

        cid = tag_info.get("channel", "")
        if not cid:
            # Also surface hand-authored settings.yaml models that declare *_BASE_URL or *_API_KEY/*_AUTH_TOKEN.
            if not base_url and not api_key:
                continue
            parts = str(mid).split(".")
            inferred_prov = parts[1] if len(parts) >= 3 and parts[0].lower() == backend else ""
            cid = _slugify_channel_id(f"{backend}-{inferred_prov or 'custom'}", backend)
            label = f"{PROVIDER_SPECS.get(backend, {}).get('label', backend.title())} ({inferred_prov or 'Custom'})"
            provider = inferred_prov
        else:
            label = tag_info.get("channel_label") or cid
            provider = tag_info.get("channel_provider") or ""

        if cid not in grouped:
            order.append(cid)
            grouped[cid] = {
                "id": cid,
                "label": label,
                "backend": backend,
                "provider": provider,
                "base_url": base_url,
                "has_api_key": bool(api_key),
                "api_key_masked": mask_api_key(api_key),
                "models": [],
            }
        else:
            ch = grouped[cid]
            if base_url and not ch["base_url"]:
                ch["base_url"] = base_url
            if api_key and not ch["has_api_key"]:
                ch["has_api_key"] = True
                ch["api_key_masked"] = mask_api_key(api_key)
            if provider and not ch["provider"]:
                ch["provider"] = provider

        if tag_info.get("placeholder") != "1":
            m_name = _entry_model_name(backend, entry, str(mid))
            if m_name and m_name not in grouped[cid]["models"]:
                grouped[cid]["models"].append(m_name)

    return [grouped[cid] for cid in order]


def _find_channel_model_keys(raw_models: Mapping[str, Any], channel_id: str) -> Tuple[List[str], str]:
    """Return `(matching_model_ids, existing_secret_key)` owned by `channel_id`."""
    keys: List[str] = []
    existing_secret = ""
    for mid, entry in raw_models.items():
        if not isinstance(entry, Mapping):
            continue
        tag_info = _parse_channel_tags(entry.get("tags"))
        backend = str(entry.get("backend") or "claude").strip().lower()
        env = entry.get("env") if isinstance(entry.get("env"), Mapping) else {}
        base_url, api_key = _extract_env_url_and_key(env)
        cid = tag_info.get("channel", "")
        if not cid and (base_url or api_key):
            parts = str(mid).split(".")
            inferred_prov = parts[1] if len(parts) >= 3 and parts[0].lower() == backend else ""
            cid = _slugify_channel_id(f"{backend}-{inferred_prov or 'custom'}", backend)
        if cid == channel_id:
            keys.append(str(mid))
            if api_key and not existing_secret:
                existing_secret = api_key
    return keys, existing_secret


def upsert_channel(
    workspace: Optional[Path],
    body: Mapping[str, Any],
) -> Tuple[int, Dict[str, Any]]:
    """Create or update a custom API key / proxy `*_BASE_URL` channel in `<workspace>/.orch/settings.yaml`."""
    if workspace is None:
        return 400, {"ok": False, "error": "No workspace configured for this project"}
    ws = Path(workspace).expanduser().resolve()
    if not ws.is_dir():
        return 400, {"ok": False, "error": "Workspace directory does not exist"}

    backend = str(body.get("backend") or "").strip().lower()
    if backend not in SUPPORTED_BACKENDS:
        return 400, {"ok": False, "error": f"Unsupported backend {backend!r}; choose one of {', '.join(SUPPORTED_BACKENDS)}"}

    raw_id = str(body.get("id") or "").strip()
    label = str(body.get("label") or "").strip()
    provider = str(body.get("provider") or "").strip()
    base_url = str(body.get("base_url") or "").strip()
    raw_api_key = body.get("api_key")
    if raw_api_key is not None and not isinstance(raw_api_key, str):
        return 400, {"ok": False, "error": "api_key must be a string"}
    api_key_in = raw_api_key.strip() if isinstance(raw_api_key, str) else None

    if raw_id:
        if not _CHANNEL_ID_RE.fullmatch(raw_id):
            return 400, {"ok": False, "error": "Channel id may only use letters, digits, '_', '.', '-'"}
        cid = raw_id
    else:
        cid = _slugify_channel_id(label or provider or f"{backend}-custom", backend)
    if not label:
        label = cid

    raw_models_list = body.get("models")
    models_list: List[str] = []
    if raw_models_list is not None:
        if not isinstance(raw_models_list, list):
            return 400, {"ok": False, "error": "models must be a list of model names"}
        for m in raw_models_list:
            ms = str(m or "").strip()
            if ms and ms not in models_list:
                models_list.append(ms)

    cfg = _load_settings_yaml(ws)
    models_map = dict(cfg.get("models") or {}) if isinstance(cfg.get("models"), Mapping) else {}

    old_keys, existing_secret = _find_channel_model_keys(models_map, cid)
    for k in old_keys:
        models_map.pop(k, None)

    effective_key = existing_secret if api_key_in is None else api_key_in
    spec = PROVIDER_SPECS[backend]
    env_dict: Dict[str, str] = {}
    if base_url:
        env_dict[str(spec["base_url_env"])] = base_url
    if effective_key:
        env_dict[str(spec["api_key_env"])] = effective_key

    base_tags = [f"channel:{cid}", f"channel_label:{label}"]
    if provider:
        base_tags.append(f"channel_provider:{provider}")

    if models_list:
        prov_seg = _sanitize_model_id_segment(provider or cid)
        for m_name in models_list:
            m_seg = _sanitize_model_id_segment(m_name)
            mid = f"{backend}.{prov_seg}.{m_seg}"
            if mid in models_map:
                mid = f"{backend}.{_sanitize_model_id_segment(cid)}.{m_seg}"
            opts: Dict[str, Any] = {}
            if backend == "opencode" and provider and "/" not in m_name:
                opts["model"] = f"{provider}/{m_name}"
            else:
                opts["model"] = m_name
            entry: Dict[str, Any] = {
                "backend": backend,
                "backend_options": opts,
                "label": f"{m_name} ({label})",
                "tags": list(base_tags),
            }
            if env_dict:
                entry["env"] = dict(env_dict)
            models_map[mid] = entry
    else:
        placeholder_id = f"{backend}.{_sanitize_model_id_segment(cid)}"
        entry = {
            "backend": backend,
            "backend_options": {},
            "label": label,
            "tags": [*base_tags, "channel_placeholder"],
        }
        if env_dict:
            entry["env"] = dict(env_dict)
        models_map[placeholder_id] = entry

    cfg["models"] = models_map
    any_secret = bool(effective_key) or any(
        bool(_extract_env_url_and_key(v.get("env") or {})[1])
        for v in models_map.values()
        if isinstance(v, Mapping)
    )
    _write_settings_yaml(ws, cfg, has_secrets=any_secret)

    channels = list_channels(ws, cfg)
    saved = next((c for c in channels if c["id"] == cid), None)
    return 200, {"ok": True, "channel": saved, "channels": channels}


def delete_channel(
    workspace: Optional[Path],
    channel_id: str,
) -> Tuple[int, Dict[str, Any]]:
    """Delete a custom channel and its entries from `<workspace>/.orch/settings.yaml`."""
    if workspace is None:
        return 400, {"ok": False, "error": "No workspace configured for this project"}
    cid = (channel_id or "").strip()
    if not cid:
        return 400, {"ok": False, "error": "Channel id is required"}
    ws = Path(workspace).expanduser().resolve()
    cfg = _load_settings_yaml(ws)
    models_map = dict(cfg.get("models") or {}) if isinstance(cfg.get("models"), Mapping) else {}
    old_keys, _ = _find_channel_model_keys(models_map, cid)
    if not old_keys:
        return 404, {"ok": False, "error": f"Channel not found: {cid}"}
    for k in old_keys:
        models_map.pop(k, None)
    cfg["models"] = models_map
    any_secret = any(
        bool(_extract_env_url_and_key(v.get("env") or {})[1])
        for v in models_map.values()
        if isinstance(v, Mapping)
    )
    _write_settings_yaml(ws, cfg, has_secrets=any_secret)
    return 200, {"ok": True, "deleted": cid, "channels": list_channels(ws, cfg)}


_DEFAULT_NAMING = {"backend": "qwen", "model": "deepseek-v4.1-flash", "effort": "", "backups": []}


def _naming_entry(value: Any) -> Optional[Dict[str, str]]:
    if not isinstance(value, Mapping):
        return None
    fields: Dict[str, str] = {}
    for key in ("backend", "model", "effort"):
        raw = value.get(key, "")
        if raw is None:
            raw = ""
        if not isinstance(raw, str) or not re.fullmatch(r"[a-zA-Z0-9._:/@+-]{0,200}", raw.strip()):
            return None
        fields[key] = raw.strip()
    backend_low = fields["backend"].lower()
    if backend_low in ("none", "disabled", "") or not fields["model"]:
        return None
    if backend_low not in SUPPORTED_BACKENDS:
        return None
    fields["backend"] = backend_low
    return fields


def _naming_choice(value: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(value, Mapping):
        return None
    fields: Dict[str, Any] = {}
    for key in ("backend", "model", "effort"):
        raw = value.get(key, "")
        if raw is None:
            raw = ""
        if not isinstance(raw, str) or not re.fullmatch(r"[a-zA-Z0-9._:/@+-]{0,200}", raw.strip()):
            return None
        fields[key] = raw.strip()
    backend_low = fields["backend"].lower()
    if backend_low in ("none", "disabled", "") or not fields["model"]:
        return {"backend": "none", "model": "", "effort": ""}
    if backend_low not in SUPPORTED_BACKENDS:
        return None
    fields["backend"] = backend_low
    raw_backups = value.get("backups")
    backups: List[Dict[str, str]] = []
    if isinstance(raw_backups, list):
        seen = {(backend_low, fields["model"])}
        for item in raw_backups[:8]:
            parsed = _naming_entry(item)
            if not parsed:
                continue
            key_pair = (parsed["backend"], parsed["model"])
            if key_pair in seen:
                continue
            seen.add(key_pair)
            backups.append(parsed)
    if backups:
        fields["backups"] = backups
    return fields


def get_naming_model(workspace: Optional[Path], settings: Optional[Mapping[str, Any]] = None) -> Dict[str, Any]:
    # A just-saved workspace preference takes precedence over the running controller's settings.
    local = _load_settings_yaml(workspace)
    return (_naming_choice(local.get("naming_model")) or
            _naming_choice((settings or {}).get("naming_model")) or
            {"backend": _DEFAULT_NAMING["backend"], "model": _DEFAULT_NAMING["model"], "effort": _DEFAULT_NAMING["effort"]})


def set_naming_model(workspace: Optional[Path], body: Mapping[str, Any]) -> Tuple[int, Dict[str, Any]]:
    if not workspace or not workspace.is_dir():
        return 400, {"ok": False, "error": "Workspace required"}
    choice = _naming_choice(body.get("naming_model", body))
    if choice is None:
        return 400, {"ok": False, "error": "Choose a backend, model and optional effort"}
    path = _settings_file(workspace)
    if path.parent.is_symlink() or path.is_symlink():
        return 403, {"ok": False, "error": "Cannot save through a symbolic link"}
    try:
        data = yaml.safe_load(path.read_text(encoding="utf-8")) if path.exists() else {}
        if data is None:
            data = {}
        if not isinstance(data, dict):
            return 400, {"ok": False, "error": "Expected a settings mapping"}
        data["naming_model"] = choice
        _write_settings_yaml(workspace, data, has_secrets=True)
    except (OSError, UnicodeError, yaml.YAMLError):
        return 400, {"ok": False, "error": "Cannot read or write workspace settings"}
    return 200, {"ok": True, "naming_model": choice}


# Only project whitelisted labels and numeric counters. Never return or decode a token.
_USAGE_FILES = {
    "claude": (".claude", (".credentials.json", "account.json")),
    "codex": (".codex", ("auth.json", "account.json")),
    "opencode": (".local/share/opencode", ("account.json",)),
    "qoder": (".qoder", ("account.json",)),
    "qwen": (".qwen", ("oauth_creds.json", "settings.json")),
    "agy": (".gemini/antigravity-cli", ("account.json", "user.json", "settings.json")),
}


def _usage_window(value: Any, minutes: int) -> Optional[Dict[str, Any]]:
    if not isinstance(value, dict):
        return None

    def number(*keys: str) -> Optional[float]:
        for key in keys:
            n = value.get(key)
            if type(n) in (int, float) and 0 <= n <= 10**15:
                return n
        return None

    percent = number("used_percent", "usedPercent", "utilization", "percent_used")
    used, limit = number("used", "requests_used"), number("limit", "total", "quota", "requests_limit")
    if percent is None and limit and used is not None:
        percent = 100 * used / limit
    if percent is None and (fraction := number("remainingFraction", "remaining_fraction")) is not None:
        percent = 100 * (1 - fraction)
    if percent is None:
        return None
    reset = number("resets_at", "resetsAt", "reset_at", "resetTime")
    if reset is None:
        stamp = value.get("resets_at") or value.get("resetsAt") or value.get("resetTime")
        if isinstance(stamp, str):
            try:
                reset = datetime.fromisoformat(stamp.replace("Z", "+00:00")).timestamp()
            except (ValueError, OverflowError, OSError):
                pass
    return {
        "used_percent": round(max(0, min(100, percent)), 2),
        "window_minutes": number("window_minutes", "windowMinutes", "window_duration_mins") or minutes,
        "resets_at": reset * 1000 if reset and reset < 10**11 else reset,
    }


def _log_paths(root: Path, pattern: str, since: float = 0) -> List[Path]:
    """Only traverse known log locations. Do not follow links to unrelated files."""
    paths = [root]
    for part in pattern.split("/"):
        found = []
        for directory in paths:
            try:
                if not any(ch in part for ch in "*?"):
                    child = directory / part
                    if not child.is_symlink():
                        found.append(child)
                    continue
                with os.scandir(directory) as entries:
                    found.extend(Path(e.path) for e in entries if not e.is_symlink() and fnmatch.fnmatchcase(e.name, part))
            except OSError:
                continue
        paths = found
    files = []
    for path in paths:
        try:
            mtime = path.stat().st_mtime
            if mtime >= since and path.is_file():
                files.append((mtime, path))
        except OSError:
            continue
    return [path for _, path in sorted(files, reverse=True)]


def _log_lines(path: Path, *, tail: bool) -> Iterable[bytes]:
    """Newest records first, keeping only a block and one incomplete line in memory."""
    with path.open("rb") as stream:
        end = os.fstat(stream.fileno()).st_size
        block = 256 << 10
        fragments: List[bytes] = []
        while end:
            start = max(0, end - block)
            stream.seek(start)
            lines = stream.read(end - start).split(b"\n")
            if start and len(lines) == 1:
                fragments.append(lines[0])
            else:
                if fragments:
                    lines[-1] += b"".join(reversed(fragments))
                    fragments.clear()
                if start:
                    fragments.append(lines.pop(0))
                yield from reversed(lines)
            if tail:
                break
            end = start


def _usage_records(path: Path, marker: bytes, *, tail: bool = False) -> Iterable[dict]:
    """Skip partial writes and non-counter events."""
    try:
        for line in _log_lines(path, tail=tail):
            if marker not in line:
                continue
            try:
                obj = json.loads(line)
            except (ValueError, RecursionError):
                continue
            if isinstance(obj, dict):
                yield obj
    except OSError:
        return


def _codex_counts(path: Path, *, tail: bool = False) -> Iterable[dict]:
    for event in _usage_records(path, b'"token_count"', tail=tail):
        payload = event.get("payload")
        if (event.get("type", "event_msg") == "event_msg" and isinstance(payload, dict)
                and payload.get("type") == "token_count"):
            yield payload


def _codex_usage_tail(root: Path) -> Optional[Dict[str, Any]]:
    """A custom provider can report null limits while an older OAuth rollout has real windows."""
    if root.is_symlink():
        return None
    # Walk date folders newest first, including yesterday when today has fewer than eight.
    def recent(directory: Path, levels: Tuple[int, ...]) -> Iterable[Path]:
        if not levels:
            yield from _log_paths(directory, "rollout-*.jsonl")
            return
        try:
            with os.scandir(directory) as entries:
                folders = sorted((e.name for e in entries if len(e.name) == levels[0] and e.name.isdigit()
                                  and e.is_dir(follow_symlinks=False)), reverse=True)
        except OSError:
            return
        for name in folders:
            yield from recent(directory / name, levels[1:])

    sessions = root / "sessions"
    if not sessions.is_symlink():
        for path in islice(recent(sessions, (4, 2, 2)), 8):
            for payload in _codex_counts(path, tail=True):
                limits = payload.get("rate_limits")
                if isinstance(limits, dict) and (limits.get("primary") or limits.get("secondary")):
                    return limits
    return None


def _empty_spend(day: str) -> Dict[str, Any]:
    return {backend: {"day": day, "tokens": 0, "cost_usd": None, "prices_known": False, "turns_today": 0}
            for backend in SUPPORTED_BACKENDS}


def _tokens(value: Any) -> int:
    if isinstance(value, float) and value.is_integer():
        value = int(value)
    return value if type(value) is int and value > 0 else 0


def _today(stamp: Any, day: str) -> bool:
    if not stamp:  # Some versions only have a file date.
        return True
    try:
        dt = (datetime.fromtimestamp(stamp) if isinstance(stamp, (int, float))
              else datetime.fromisoformat(stamp.replace("Z", "+00:00")))
        return dt.astimezone().date().isoformat() == day
    except (AttributeError, TypeError, OverflowError, OSError, ValueError):
        return False


def _scan_daily(home: Path, workspace: Optional[Path], day: str) -> Dict[str, Any]:
    start = datetime.fromisoformat(day).timestamp()
    rows = _empty_spend(day)
    seen = set()
    for path in _log_paths(home, ".claude/projects/*/*.jsonl", start)[:40]:
        for event in _usage_records(path, b'"usage"'):
            message = event.get("message")
            if not isinstance(message, dict) or not _today(event.get("timestamp"), day):
                continue
            mid, usage = message.get("id"), message.get("usage")
            if not isinstance(usage, dict) or not isinstance(mid, str) or not mid or mid in seen:
                continue
            seen.add(mid)
            rows["claude"]["tokens"] += sum(_tokens(usage.get(k)) for k in (
                "input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens"))
            rows["claude"]["turns_today"] += 1

    for path in _log_paths(home, ".codex/sessions/" + day.replace("-", "/") + "/rollout-*.jsonl"):
        for payload in _codex_counts(path):
            info = payload.get("info")
            usage = info.get("total_token_usage") if isinstance(info, dict) else None
            if isinstance(usage, dict) and "total_tokens" in usage:
                rows["codex"]["tokens"] += _tokens(usage["total_tokens"])
                rows["codex"]["turns_today"] += 1
                break  # cumulative through the final sample

    for db in _log_paths(home, ".local/share/opencode/opencode.db"):
        try:
            with closing(sqlite3.connect(db.absolute().as_uri() + "?mode=ro", uri=True, timeout=0)) as conn:
                tokens, cost, count = conn.execute("""
                    SELECT sum(json_extract(data, '$.tokens.total')), sum(json_extract(data, '$.cost')),
                           count(json_extract(data, '$.tokens.total'))
                    FROM message WHERE time_created >= ? AND json_valid(data)
                """, (int(start * 1000),)).fetchone()
                known = bool(cost and math.isfinite(cost) and cost > 0)
                rows["opencode"].update(tokens=_tokens(tokens), cost_usd=float(cost) if known else None,
                                        prices_known=known, turns_today=count)
        except sqlite3.Error:
            pass  # CLI may be upgrading or holding its DB

    for path in _log_paths(home, f".qwen/usage/token-usage-{day[:7]}.jsonl"):
        try:
            large = path.stat().st_size > 2 << 20
        except OSError:
            continue
        for event in _usage_records(path, b'"totalTokens"', tail=large):
            if event.get("localDate") == day:
                rows["qwen"]["tokens"] += _tokens(event.get("totalTokens"))
                rows["qwen"]["turns_today"] += 1

    if workspace:
        local = _empty_spend(day)
        for path in _log_paths(workspace, ".orch/runs/*/*/rounds/r*/turns.jsonl", start):
            for event in _usage_records(path, b'"backend"'):
                backend = event.get("backend")
                if not isinstance(backend, str) or backend not in rows:
                    continue
                if not _today(event.get("ended_at") or event.get("started_at"), day):
                    continue
                meta = event.get("meta")
                usage = meta.get("usage") if isinstance(meta, dict) else None
                if not isinstance(usage, dict):
                    continue
                total = _tokens(usage.get("total_tokens"))
                local[backend]["tokens"] += total or (_tokens(usage.get("input_tokens")) +
                                                       _tokens(usage.get("output_tokens")))
                local[backend]["turns_today"] += 1
        for backend, counters in local.items():
            for key in ("tokens", "turns_today"):
                rows[backend][key] = max(rows[backend][key], counters[key])
    return rows


def _normalize_daily_key(home: Path, workspace: Optional[Path], day: str) -> Tuple[Path, Optional[Path], Tuple[str, str, str]]:
    home_norm = Path(home).expanduser().resolve()
    ws_norm = Path(workspace).expanduser().resolve() if workspace is not None else None
    return home_norm, ws_norm, (str(home_norm), str(ws_norm), day)


def _record_daily_future(key: Tuple[str, str, str], fut: Future) -> None:
    try:
        res = fut.result()
    except BaseException:
        return
    if isinstance(res, Mapping):
        with _PROBE_CACHE_LOCK:
            _DAILY_LAST[key] = {str(b): dict(r) for b, r in res.items() if isinstance(r, Mapping)}


def _submit_daily_scan_locked(
    key: Tuple[str, str, str],
    home_norm: Path,
    ws_norm: Optional[Path],
    day: str,
    now: float,
) -> Future:
    job = _DAILY_POOL.submit(_scan_daily, home_norm, ws_norm, day)
    _DAILY_CACHE[key] = (now + _DAILY_CACHE_TTL_S, job)
    job.add_done_callback(lambda f, k=key: _record_daily_future(k, f))
    return job


def _collect_daily_token_usage(home: Path, workspace: Optional[Path]) -> Dict[str, Any]:
    """Share a daily token scan per `(home, workspace, day)` with 300s fresh TTL and stale-while-revalidate.

    - Cold first call (no prior completed scan): waits up to `_DAILY_COLD_WAIT_S` (1.0s) so call 1
      returns real daily token counts on normal disks without blocking indefinitely on hung storage.
    - Fresh cache hit (`now < expiry`): returns `_DAILY_LAST[key]` immediately in 0ms.
    - Expired cache hit (`now >= expiry`, prior completed scan exists): triggers background `_scan_daily`
      revalidation and immediately returns the prior completed result in 0ms (never regressing to 0).
    """
    now = time.monotonic()
    day = datetime.now().date().isoformat()
    home_norm, ws_norm, key = _normalize_daily_key(home, workspace, day)
    with _PROBE_CACHE_LOCK:
        for old_k in [k for k in _DAILY_LAST if k[2] != day]:
            del _DAILY_LAST[old_k]
        for old_k, (expiry, job) in list(_DAILY_CACHE.items()):
            if job.done():
                try:
                    done_res = job.result()
                    if isinstance(done_res, Mapping) and old_k[2] == day:
                        _DAILY_LAST[old_k] = {
                            str(b): dict(r) for b, r in done_res.items() if isinstance(r, Mapping)
                        }
                except BaseException:
                    pass
                if expiry <= now or job.exception() is not None:
                    del _DAILY_CACHE[old_k]

        prior = _DAILY_LAST.get(key)
        entry = _DAILY_CACHE.get(key)
        if entry is not None:
            expiry, future = entry
            if future.done() and now < expiry and prior is not None:
                return {backend: dict(row) for backend, row in prior.items()}
            if future.done() and now >= expiry:
                future = _submit_daily_scan_locked(key, home_norm, ws_norm, day, now)
        else:
            future = _submit_daily_scan_locked(key, home_norm, ws_norm, day, now)

        if prior is not None:
            return {backend: dict(row) for backend, row in prior.items()}

    try:
        result = future.result(timeout=max(0.0, now + _DAILY_COLD_WAIT_S - time.monotonic()))
    except (FutureTimeout, Exception):
        return _empty_spend(day)
    with _PROBE_CACHE_LOCK:
        _DAILY_LAST[key] = {backend: dict(row) for backend, row in result.items()}
    return {backend: dict(row) for backend, row in result.items()}


def warm_discovery_caches(
    workspace: Optional[Path] = None,
    *,
    home_dir: Optional[Path] = None,
    probe_cli: bool = True,
) -> None:
    """Non-blocking background pre-warm for daily CLI token usage and CLI model/version discovery."""
    now = time.monotonic()
    day = datetime.now().date().isoformat()
    home = Path(home_dir).expanduser() if home_dir else Path.home()
    home_norm, ws_norm, key = _normalize_daily_key(home, workspace, day)
    should_warm_models = False
    with _PROBE_CACHE_LOCK:
        existing = _DAILY_CACHE.get(key)
        if existing is None or (existing[1].done() and now >= existing[0]):
            _submit_daily_scan_locked(key, home_norm, ws_norm, day, now)
        home_key = f"{home_norm}::probe={int(bool(probe_cli))}"
        last_warm = _WARM_MODEL_HOMES.get(home_key)
        if last_warm is None or (now - last_warm) >= _CACHE_TTL_S:
            _WARM_MODEL_HOMES[home_key] = now
            should_warm_models = True

    if should_warm_models:
        def _warm_cli() -> None:
            try:
                discover_providers(home_dir=home_norm)
                discover_cli_models(home_dir=home_norm, probe_cli=probe_cli)
            except Exception:
                pass

        _WARM_POOL.submit(_warm_cli)


def _cached_usage(home: Path, providers: Sequence[Mapping[str, Any]]) -> Dict[str, Any]:
    usage: Dict[str, Any] = {}
    for provider in providers:
        backend = provider["backend"]
        if backend not in _USAGE_FILES:
            continue
        folder, metadata = _USAGE_FILES[backend]
        root = home / folder
        row: Dict[str, Any] = {"logged_in": provider["logged_in"], "plan": "", "tier": ""}
        usage[backend] = row
        files = [root / name for name in (*metadata, "quota.json", "usage-cache.json", "usage.json",
                                          "rate-limits.json", "rate_limits.json")]
        if backend == "claude":
            files.insert(0, home / ".claude.json")
        for path in files + ([None] if backend == "codex" else []):
            if path is None:
                if row.get("session") or row.get("weekly"):
                    continue
                data = _codex_usage_tail(root)
            else:
                data = _read_json_safe(path)
            if not data:
                continue
            for key in ("claudeAiOauth", "oauthAccount", "account", "subscription", "usage", "quota", "rate_limits", "rateLimits"):
                if isinstance(data.get(key), dict):
                    data.update(data[key])
            for label, keys in (("plan", ("plan", "plan_label", "plan_type", "planType", "subscriptionType", "subscription_type")),
                                ("tier", ("tier", "rateLimitTier", "rate_limit_tier", "auth_tier"))):
                for key in keys:
                    text = data.get(key)
                    if isinstance(text, str) and re.fullmatch(r"[a-zA-Z0-9 _+.-]{1,64}", text):
                        row[label] = text.strip()
                        break
            for window, keys, minutes in (
                ("session", ("session", "primary", "five_hour", "fiveHour"), 300),
                ("weekly", ("weekly", "secondary", "seven_day", "sevenDay"), 10080),
                ("monthly", ("monthly", "thirty_day"), 43200),
            ):
                raw = next((data[k] for k in keys if k in data), data if window == "session" else None)
                reading = _usage_window(raw, minutes)
                if reading:
                    row[window] = reading
                    if path is not None:
                        try:
                            row["updated_at"] = max(row.get("updated_at", 0), int(path.stat().st_mtime * 1000))
                        except OSError:
                            pass
    return usage


def get_accounts_payload(
    workspace: Optional[Path],
    *,
    settings: Optional[Mapping[str, Any]] = None,
    home_dir: Optional[Path] = None,
    which_fn: Callable[[str], Optional[str]] = shutil.which,
    run_fn: Optional[Callable[[Sequence[str], float], Tuple[int, str]]] = None,
    env: Optional[Mapping[str, str]] = None,
    refresh: bool = False,
    provider: str = "",
    http_get_fn: Optional[Callable[..., Tuple[int, str, Dict[str, str]]]] = None,
    quota_run_fn: Optional[Callable[..., Tuple[int, str, str]]] = None,
    collect_live_quotas: bool = True,
    include_quotas: bool = True,
) -> Dict[str, Any]:
    """Build the complete `GET /api/hub/accounts` response payload (strictly secret-free)."""
    from . import system_status as rt_sys

    providers = discover_providers(home_dir=home_dir, which_fn=which_fn, run_fn=run_fn, env=env)
    home = Path(home_dir).expanduser() if home_dir else Path.home()
    usage = _cached_usage(home, providers)

    prov_filter = (provider or "").strip().lower()
    if prov_filter == "antigravity":
        prov_filter = "agy"
    all_quota_targets = ["claude", "codex", "agy", "opencode"]
    live_quotas: Dict[str, Dict[str, Any]] = {}
    if not include_quotas or not collect_live_quotas:
        live_quotas = rt_sys.get_cached_provider_quotas(home_dir=home, backends=all_quota_targets)
    elif prov_filter:
        # Preserve cached quota snapshots for all sibling providers while refreshing `prov_filter`.
        live_quotas = rt_sys.get_cached_provider_quotas(home_dir=home, backends=all_quota_targets)
        try:
            refreshed = rt_sys.collect_provider_quotas(
                home_dir=home,
                backends=[prov_filter],
                refresh=refresh,
                env=env,
                which_fn=which_fn,
                http_get_fn=http_get_fn,
                run_cmd_fn=quota_run_fn,
            )
            live_quotas.update(refreshed)
        except Exception:
            pass
    else:
        try:
            live_quotas = rt_sys.collect_provider_quotas(
                home_dir=home,
                backends=all_quota_targets,
                refresh=refresh,
                env=env,
                which_fn=which_fn,
                http_get_fn=http_get_fn,
                run_cmd_fn=quota_run_fn,
            )
        except Exception:
            live_quotas = rt_sys.get_cached_provider_quotas(home_dir=home, backends=all_quota_targets)

    now_ms = int(time.time() * 1000)
    for backend, row in usage.items():
        row.setdefault("session", None)
        row.setdefault("weekly", None)
        row.setdefault("monthly", None)
        row.setdefault("extra_usage", None)
        row.setdefault("spend", None)
        row.setdefault("credits", None)
        live = live_quotas.get(backend)
        if isinstance(live, Mapping):
            has_live_windows = bool(
                live.get("session")
                or live.get("weekly")
                or live.get("monthly")
                or (isinstance(live.get("buckets"), list) and len(live["buckets"]) > 0)
            )
            if live.get("status") == "ok" or (live.get("stale") and has_live_windows):
                row["session"] = live.get("session")
                row["weekly"] = live.get("weekly")
                row["monthly"] = live.get("monthly")
                if live.get("plan"):
                    row["plan"] = live["plan"]
                if live.get("tier"):
                    row["tier"] = live["tier"]
                row["extra_usage"] = live.get("extra_usage")
                row["spend"] = live.get("spend")
                row["credits"] = live.get("credits")
                if "buckets" in live:
                    row["buckets"] = live["buckets"]
                row["status"] = "ok"
                row["stale"] = bool(live.get("stale", False))
                row["error"] = live.get("error") if row["stale"] else None
                row["failure_kind"] = live.get("failure_kind") if row["stale"] else None
                row["updated_at"] = live.get("updated_at") or now_ms
            else:
                if live.get("plan") and not row.get("plan"):
                    row["plan"] = live["plan"]
                if live.get("tier") and not row.get("tier"):
                    row["tier"] = live["tier"]
                row["status"] = str(live.get("status") or "unavailable")
                row["error"] = live.get("error")
                row["failure_kind"] = live.get("failure_kind")
                row["updated_at"] = live.get("updated_at") or row.get("updated_at") or now_ms
        else:
            has_cached = bool(row.get("session") or row.get("weekly") or row.get("monthly"))
            row.setdefault("status", "ok" if has_cached else "unavailable")
            row.setdefault("error", None)
            row.setdefault("failure_kind", None)
            row.setdefault("updated_at", now_ms)

    for backend, spend in _collect_daily_token_usage(home, workspace).items():
        usage[backend]["api_spend"] = spend
    return {
        "ok": True,
        "providers": providers,
        "usage": usage,
        "naming_model": get_naming_model(workspace, settings),
        "channels": list_channels(workspace, settings),
    }
