"""Host system status: native 5h/7d subscription quotas, host/workspace CPU & RAM snapshot,
and harness CLI update checks/runner (Task 56 — Pass-3 Modules 5–7 Backend).

Strictly read-only probes for quotas and resources; whitelisted-only npm updates for CLIs.
"""
from __future__ import annotations

import json
import math
import os
import re
import shutil
import socket
import stat
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Mapping, Optional, Sequence, Set, Tuple

# --------------------------------------------------------------------------- Constants & Caches

QUOTA_HTTP_TIMEOUT_S = 4.0
AGY_QUOTA_TIMEOUT_S = 15.0
QUOTA_CACHE_TTL_S = 60.0
CLI_UPDATE_HTTP_TIMEOUT_S = 3.0
CLI_UPDATE_CACHE_TTL_S = 600.0
HISTORY_MAX_SAMPLES = 30

CLAUDE_OAUTH_USAGE_URL = "https://api.anthropic.com/api/oauth/usage"
CODEX_BACKEND_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage"
OPENCODE_GO_USAGE_URL = "https://opencode.ai/zen/go/v1/usage"
NPM_REGISTRY_LATEST_URL = "https://registry.npmjs.org/{pkg}/latest"

AGY_MIN_USAGE_VERSION = (1, 1, 11)
AGY_MIN_SUBCOMMAND_VERSION = (1, 5, 22)

SESSION_WINDOW_MINUTES = 300
WEEKLY_WINDOW_MINUTES = 10_080
MONTHLY_WINDOW_MINUTES = 43_200

_VERSION_RE = re.compile(r"\b(\d+)\.(\d+)(?:\.(\d+))?(?:-[A-Za-z0-9._-]+)?\b")
_VERSION_STR_RE = re.compile(r"\b(\d+\.\d+(?:\.\d+)?(?:-[A-Za-z0-9._-]+)?)\b")
_POOL_DIRECTION_SUFFIX_RE = re.compile(r"\s*(?:limit\s+remaining|remaining|used)$", re.IGNORECASE)

_CACHE_LOCK = threading.Lock()
_QUOTA_CACHE: Dict[Tuple[str, str], Tuple[float, Dict[str, Any]]] = {}
_AGY_VERSION_CACHE: Dict[Tuple[str, int, int, int, int], str] = {}
_AGY_UNSUPPORTED_VERSIONS: Set[str] = set()
_CLI_UPDATE_CACHE: Dict[str, Tuple[float, Dict[str, Any]]] = {}
_APP_MEM_HISTORY: deque[int] = deque(maxlen=HISTORY_MAX_SAMPLES)
_WORKTREE_MEM_HISTORY: Dict[str, deque[int]] = {}


def clear_system_status_caches() -> None:
    """Clear all in-memory quota, CLI update, agy latch, and resource history caches (for tests)."""
    with _CACHE_LOCK:
        _QUOTA_CACHE.clear()
        _AGY_VERSION_CACHE.clear()
        _AGY_UNSUPPORTED_VERSIONS.clear()
        _CLI_UPDATE_CACHE.clear()
        _APP_MEM_HISTORY.clear()
        _WORKTREE_MEM_HISTORY.clear()


# --------------------------------------------------------------------------- Safe Helpers

def _is_regular_file(path: Path) -> bool:
    """FIFO/pipe-safe regular file check using stat.S_ISREG."""
    try:
        st = os.stat(path)
        return stat.S_ISREG(st.st_mode)
    except OSError:
        return False


def resolve_cli_binary(
    name: str,
    *,
    which_fn: Callable[[str], Optional[str]] = shutil.which,
    home_dir: Optional[Path] = None,
) -> str:
    """Resolve a CLI executable, falling back to standard user/nvm paths in daemonized environments.
    Only probes filesystem fallbacks when `which_fn is shutil.which` so unit-test mocks work cleanly."""
    exe = (name or "").strip()
    if not exe:
        return ""
    found = which_fn(exe)
    if found:
        return str(found)
    if which_fn is not shutil.which:
        return ""
    home = Path(home_dir).expanduser().resolve() if home_dir else Path.home().resolve()
    candidates: List[Path] = [
        home / ".local" / "bin" / exe,
        Path("/root/.local/bin") / exe,
        Path("/usr/local/bin") / exe,
    ]
    nvm_versions = home / ".nvm" / "versions" / "node"
    try:
        if nvm_versions.is_dir():
            for entry in sorted(nvm_versions.iterdir(), reverse=True):
                candidates.append(entry / "bin" / exe)
    except OSError:
        pass
    for cand in candidates:
        try:
            st = os.stat(cand)
            if stat.S_ISREG(st.st_mode) and os.access(cand, os.X_OK):
                return str(cand)
        except OSError:
            continue
    return ""


def _proxy_url_reachable(url: str) -> bool:
    """Validate a candidate proxy URL; if loopback with port, verify it is listening within 50ms."""
    raw = (url or "").strip()
    if not raw:
        return False
    try:
        parsed = urllib.parse.urlsplit(raw)
        host = (parsed.hostname or "").strip().lower()
        port = parsed.port
    except ValueError:
        return False
    if not parsed.scheme or not host:
        return False
    if host in ("127.0.0.1", "localhost", "::1"):
        if port is None:
            return False
        try:
            with socket.create_connection((host, port), timeout=0.05):
                return True
        except OSError:
            return False
    return True


def resolve_host_proxy_fallback(
    base_env: Mapping[str, str],
    home_dir: Optional[Path] = None,
) -> Dict[str, str]:
    """Return host proxy env overrides from `~/.claude/settings.json` when `base_env` lacks proxy vars."""
    for key in ("HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"):
        if str(base_env.get(key) or "").strip():
            return {}
    try:
        if home_dir is not None:
            home = Path(home_dir).expanduser().resolve()
        else:
            env_home = str(base_env.get("HOME") or "").strip()
            home = Path(env_home).expanduser().resolve() if env_home else Path.home().resolve()
        data = _read_json_file(home / ".claude" / "settings.json")
    except Exception:
        return {}
    if not isinstance(data, Mapping):
        return {}
    env_cfg = data.get("env")
    if not isinstance(env_cfg, Mapping):
        return {}

    http_p = str(env_cfg.get("HTTP_PROXY") or env_cfg.get("http_proxy") or "").strip()
    https_p = str(env_cfg.get("HTTPS_PROXY") or env_cfg.get("https_proxy") or "").strip()
    if http_p and not _proxy_url_reachable(http_p):
        http_p = ""
    if https_p and not _proxy_url_reachable(https_p):
        https_p = ""
    if not http_p and not https_p:
        return {}

    http_p = http_p or https_p
    https_p = https_p or http_p
    no_proxy = (
        str(
            env_cfg.get("NO_PROXY")
            or env_cfg.get("no_proxy")
            or base_env.get("NO_PROXY")
            or base_env.get("no_proxy")
            or ""
        ).strip()
        or "localhost,127.0.0.1,::1"
    )
    return {
        "HTTP_PROXY": http_p,
        "HTTPS_PROXY": https_p,
        "NO_PROXY": no_proxy,
        "no_proxy": no_proxy,
    }


def env_with_binary_path(
    binary: str,
    base_env: Optional[Mapping[str, str]] = None,
    *,
    disable_agy_auto_update: bool = False,
    apply_proxy_fallback: bool = True,
) -> Dict[str, str]:
    """Return a child process env dict with `binary`'s parent dir prepended to PATH."""
    probe_env = dict(os.environ if base_env is None else base_env)
    if binary:
        parent = str(Path(binary).parent)
        cur_path = probe_env.get("PATH", "")
        parts = [p for p in cur_path.split(os.pathsep) if p] if cur_path else []
        if not parts or parts[0] != parent:
            probe_env["PATH"] = os.pathsep.join([parent, *[p for p in parts if p != parent]])
    if disable_agy_auto_update:
        probe_env.setdefault("AGY_CLI_DISABLE_AUTO_UPDATE", "true")
    if apply_proxy_fallback:
        proxy_patch = resolve_host_proxy_fallback(probe_env)
        if proxy_patch:
            probe_env.update(proxy_patch)
    return probe_env


def _read_json_file(path: Path, max_bytes: int = 2 << 20) -> Optional[Dict[str, Any]]:
    try:
        st = os.stat(path)
        if not stat.S_ISREG(st.st_mode) or st.st_size > max_bytes:
            return None
        raw = path.read_text(encoding="utf-8", errors="replace").lstrip("\ufeff")
        data = json.loads(raw)
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def _read_text_file(path: Path, max_bytes: int = 512 << 10) -> str:
    try:
        st = os.stat(path)
        if not stat.S_ISREG(st.st_mode) or st.st_size > max_bytes:
            return ""
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""


def _parse_version_tuple(raw: str) -> Optional[Tuple[int, int, int]]:
    m = _VERSION_RE.search(raw or "")
    if not m:
        return None
    return (int(m.group(1)), int(m.group(2)), int(m.group(3) or 0))


def _extract_version_str(raw: str) -> str:
    m = _VERSION_STR_RE.search(raw or "")
    return m.group(1) if m else ""


def _compare_versions(installed: str, latest: str) -> int:
    """Return -1 if installed < latest, 0 if equal/uncomparable, 1 if installed > latest."""
    a = _parse_version_tuple(installed)
    b = _parse_version_tuple(latest)
    if a is None or b is None:
        return 0
    if a < b:
        return -1
    if a > b:
        return 1
    return 0


def _clamp_percent(value: float) -> float:
    return round(max(0.0, min(100.0, float(value))), 2)


def _parse_reset_ms(value: Any) -> Optional[int]:
    """Normalize epoch seconds, epoch ms, or ISO-8601 timestamp into epoch milliseconds."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        if not math.isfinite(value) or value <= 0:
            return None
        return int(value if value > 10_000_000_000 else value * 1000)
    if isinstance(value, str):
        s = value.strip()
        if not s:
            return None
        try:
            num = float(s)
            if math.isfinite(num) and num > 0:
                return int(num if num > 10_000_000_000 else num * 1000)
        except ValueError:
            pass
        try:
            ts = datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
            if math.isfinite(ts) and ts > 0:
                return int(ts * 1000)
        except (ValueError, OverflowError, OSError):
            return None
    return None


def _proxy_dict_from_env(
    env: Optional[Mapping[str, str]] = None,
    settings_proxy: Optional[Mapping[str, str]] = None,
) -> Dict[str, str]:
    src = os.environ if env is None else env
    proxies: Dict[str, str] = {}
    for scheme, keys in (
        ("http", ("HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy")),
        ("https", ("HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy")),
    ):
        for k in keys:
            val = (settings_proxy or {}).get(k) or src.get(k)
            if isinstance(val, str) and val.strip():
                proxies[scheme] = val.strip()
                break
    return proxies


def _default_http_get(
    url: str,
    headers: Mapping[str, str],
    timeout: float = QUOTA_HTTP_TIMEOUT_S,
    *,
    env: Optional[Mapping[str, str]] = None,
    settings_proxy: Optional[Mapping[str, str]] = None,
) -> Tuple[int, str, Dict[str, str]]:
    """Perform a bounded HTTP GET honoring environment/settings proxies.
    Returns `(status_code, body_text, response_headers_lower)`."""
    req = urllib.request.Request(url, headers=dict(headers), method="GET")
    proxies = _proxy_dict_from_env(env=env, settings_proxy=settings_proxy)
    opener = (
        urllib.request.build_opener(urllib.request.ProxyHandler(proxies))
        if proxies
        else urllib.request.build_opener()
    )
    try:
        with opener.open(req, timeout=timeout) as resp:
            status = int(getattr(resp, "status", 200) or 200)
            body = resp.read(512 * 1024).decode("utf-8", errors="replace")
            hdrs = {str(k).lower(): str(v) for k, v in resp.headers.items()} if resp.headers else {}
            return status, body, hdrs
    except urllib.error.HTTPError as exc:
        body = ""
        try:
            body = exc.read(64 * 1024).decode("utf-8", errors="replace")
        except Exception:
            pass
        hdrs = {str(k).lower(): str(v) for k, v in exc.headers.items()} if exc.headers else {}
        return int(exc.code), body, hdrs


def _default_run_cmd(
    args: Sequence[str],
    timeout: float = QUOTA_HTTP_TIMEOUT_S,
    env: Optional[Mapping[str, str]] = None,
) -> Tuple[int, str, str]:
    try:
        proc = subprocess.run(
            list(args),
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
            env=dict(env) if env is not None else None,
        )
        return proc.returncode, (proc.stdout or ""), (proc.stderr or "")
    except subprocess.TimeoutExpired as exc:
        out = exc.stdout.decode("utf-8", "replace") if isinstance(exc.stdout, bytes) else (exc.stdout or "")
        err = exc.stderr.decode("utf-8", "replace") if isinstance(exc.stderr, bytes) else (exc.stderr or "")
        return -1, out, err or "timeout"
    except (OSError, subprocess.SubprocessError) as exc:
        return -1, "", str(exc)


# --------------------------------------------------------------------------- 1. Native 5h/7d Quota Collectors

def _read_claude_plan(subscription: Any, tier: Any) -> str:
    plan = subscription.strip() if isinstance(subscription, str) else ""
    if not plan:
        return ""
    if plan.lower() == "max" and isinstance(tier, str):
        m = re.search(r"(?:^|_)max_(\d+x)$", tier.strip(), re.IGNORECASE)
        if m:
            return f"max_{m.group(1).lower()}"
    return plan


def _read_claude_settings_proxy(claude_dir: Path) -> Dict[str, str]:
    data = _read_json_file(claude_dir / "settings.json")
    if not data:
        return {}
    env_block = data.get("env")
    if not isinstance(env_block, Mapping):
        return {}
    out: Dict[str, str] = {}
    for k in ("HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"):
        v = env_block.get(k)
        if isinstance(v, str) and v.strip():
            out[k] = v.strip()
    return out


def _map_claude_window(raw: Any, window_minutes: int) -> Optional[Dict[str, Any]]:
    if not isinstance(raw, Mapping):
        return None
    used = raw.get("utilization")
    if not isinstance(used, (int, float)) or isinstance(used, bool):
        used = raw.get("used_percentage")
    if not isinstance(used, (int, float)) or isinstance(used, bool) or not math.isfinite(used):
        return None
    return {
        "used_percent": _clamp_percent(used),
        "window_minutes": int(window_minutes),
        "resets_at": _parse_reset_ms(raw.get("resets_at")),
    }


def _money_to_major(money: Any) -> Optional[float]:
    if isinstance(money, (int, float)) and not isinstance(money, bool):
        return float(money) if math.isfinite(money) else None
    if not isinstance(money, Mapping):
        return None
    minor = money.get("amount_minor")
    if not isinstance(minor, (int, float)) or isinstance(minor, bool) or not math.isfinite(minor):
        return None
    exp = money.get("exponent", 2)
    if not isinstance(exp, int) or isinstance(exp, bool) or exp < 0 or exp > 6:
        return None
    return float(minor) / (10 ** exp)


def _map_claude_extra_usage(data: Mapping[str, Any]) -> Optional[Dict[str, Any]]:
    spend = data.get("spend")
    if isinstance(spend, Mapping):
        spent = _money_to_major(spend.get("used"))
        cap = spend.get("cap")
        cap_money = cap.get("money") if isinstance(cap, Mapping) else None
        spend_limit = _money_to_major(spend.get("limit"))
        if spend_limit is None:
            spend_limit = _money_to_major(cap_money)
        balance = _money_to_major(spend.get("balance"))
        if spend_limit is not None or balance is not None:
            raw_pct = spend.get("percent")
            if isinstance(raw_pct, (int, float)) and not isinstance(raw_pct, bool) and math.isfinite(raw_pct):
                spent_pct: Optional[float] = _clamp_percent(raw_pct)
            elif spend_limit and spend_limit > 0 and spent is not None:
                spent_pct = _clamp_percent((spent / spend_limit) * 100.0)
            else:
                spent_pct = None
            currency = (
                (spend.get("used") or {}).get("currency") if isinstance(spend.get("used"), Mapping) else None
            ) or (
                (spend.get("limit") or {}).get("currency") if isinstance(spend.get("limit"), Mapping) else None
            ) or "USD"
            return {
                "unit": "currency",
                "currency_code": str(currency),
                "enabled": spend.get("enabled") is True,
                "disabled_reason": spend.get("disabled_reason"),
                "balance": balance,
                "spent": spent,
                "spend_limit": spend_limit,
                "spent_percent": spent_pct,
                "resets_at": None,
            }

    extra = data.get("extra_usage")
    if isinstance(extra, Mapping):
        exp = extra.get("decimal_places", 2)
        spend_limit = _money_to_major({"amount_minor": extra.get("monthly_limit"), "exponent": exp})
        if spend_limit is None:
            return None
        spent = _money_to_major({"amount_minor": extra.get("used_credits"), "exponent": exp})
        raw_util = extra.get("utilization")
        if spend_limit > 0 and spent is not None:
            spent_pct = _clamp_percent((spent / spend_limit) * 100.0)
        elif isinstance(raw_util, (int, float)) and not isinstance(raw_util, bool) and math.isfinite(raw_util):
            spent_pct = _clamp_percent(raw_util)
        else:
            spent_pct = None
        return {
            "unit": "currency",
            "currency_code": str(extra.get("currency") or "USD").strip() or "USD",
            "enabled": extra.get("is_enabled") is True,
            "disabled_reason": extra.get("disabled_reason"),
            "balance": None,
            "spent": spent,
            "spend_limit": spend_limit,
            "spent_percent": spent_pct,
            "resets_at": None,
        }
    return None


def collect_claude_quota(
    *,
    home_dir: Optional[Path] = None,
    env: Optional[Mapping[str, str]] = None,
    http_get_fn: Optional[Callable[..., Tuple[int, str, Dict[str, str]]]] = None,
    timeout: float = QUOTA_HTTP_TIMEOUT_S,
) -> Dict[str, Any]:
    now_ms = int(time.time() * 1000)
    home = Path(home_dir).expanduser().resolve() if home_dir else Path.home().resolve()
    env_map = os.environ if env is None else env
    config_dir_env = env_map.get("CLAUDE_CONFIG_DIR")
    claude_dir = Path(config_dir_env).expanduser().resolve() if config_dir_env else (home / ".claude")
    creds = _read_json_file(claude_dir / ".credentials.json") or {}
    oauth = creds.get("claudeAiOauth") if isinstance(creds.get("claudeAiOauth"), Mapping) else {}
    token = str(oauth.get("accessToken") or "").strip()
    plan = _read_claude_plan(oauth.get("subscriptionType"), oauth.get("rateLimitTier"))
    tier = str(oauth.get("rateLimitTier") or "").strip()

    if not token:
        return {
            "provider": "claude",
            "session": None,
            "weekly": None,
            "monthly": None,
            "plan": plan,
            "tier": tier,
            "extra_usage": None,
            "spend": None,
            "credits": None,
            "status": "unavailable",
            "error": "No Claude OAuth credentials found",
            "failure_kind": "missing-credentials",
            "updated_at": now_ms,
        }

    headers = {
        "Authorization": f"Bearer {token}",
        "anthropic-beta": "oauth-2025-04-20",
        "Accept": "application/json",
    }
    settings_proxy = _read_claude_settings_proxy(claude_dir)
    getter = http_get_fn or _default_http_get
    try:
        if http_get_fn is not None:
            status_code, body, _hdrs = getter(CLAUDE_OAUTH_USAGE_URL, headers, timeout)
        else:
            status_code, body, _hdrs = _default_http_get(
                CLAUDE_OAUTH_USAGE_URL, headers, timeout, env=env_map, settings_proxy=settings_proxy
            )
    except Exception as exc:
        return {
            "provider": "claude",
            "session": None,
            "weekly": None,
            "monthly": None,
            "plan": plan,
            "tier": tier,
            "extra_usage": None,
            "spend": None,
            "credits": None,
            "status": "error",
            "error": f"Claude usage request failed: {exc}",
            "failure_kind": "network",
            "updated_at": now_ms,
        }

    if status_code == 429:
        return {
            "provider": "claude",
            "session": None,
            "weekly": None,
            "monthly": None,
            "plan": plan,
            "tier": tier,
            "extra_usage": None,
            "spend": None,
            "credits": None,
            "status": "error",
            "error": "Claude usage is temporarily rate limited (429)",
            "failure_kind": "rate-limited",
            "updated_at": now_ms,
        }
    if status_code in (401, 403):
        return {
            "provider": "claude",
            "session": None,
            "weekly": None,
            "monthly": None,
            "plan": plan,
            "tier": tier,
            "extra_usage": None,
            "spend": None,
            "credits": None,
            "status": "error",
            "error": f"Claude OAuth usage unauthorized ({status_code})",
            "failure_kind": "stale-token",
            "updated_at": now_ms,
        }
    if status_code < 200 or status_code >= 300:
        return {
            "provider": "claude",
            "session": None,
            "weekly": None,
            "monthly": None,
            "plan": plan,
            "tier": tier,
            "extra_usage": None,
            "spend": None,
            "credits": None,
            "status": "error",
            "error": f"Claude usage HTTP {status_code}",
            "failure_kind": "server",
            "updated_at": now_ms,
        }

    try:
        data = json.loads(body)
        if not isinstance(data, dict):
            raise ValueError("non-object JSON")
    except ValueError:
        return {
            "provider": "claude",
            "session": None,
            "weekly": None,
            "monthly": None,
            "plan": plan,
            "tier": tier,
            "extra_usage": None,
            "spend": None,
            "credits": None,
            "status": "error",
            "error": "Invalid JSON from Claude usage endpoint",
            "failure_kind": "parse",
            "updated_at": now_ms,
        }

    session = _map_claude_window(data.get("five_hour"), SESSION_WINDOW_MINUTES)
    weekly = _map_claude_window(data.get("seven_day"), WEEKLY_WINDOW_MINUTES)
    extra_usage = _map_claude_extra_usage(data)
    monthly = None
    if not session and not weekly and extra_usage and extra_usage.get("spent_percent") is not None:
        monthly = {
            "used_percent": extra_usage["spent_percent"],
            "window_minutes": MONTHLY_WINDOW_MINUTES,
            "resets_at": extra_usage.get("resets_at"),
        }

    return {
        "provider": "claude",
        "session": session,
        "weekly": weekly,
        "monthly": monthly,
        "plan": plan or str(data.get("plan") or "").strip(),
        "tier": tier,
        "extra_usage": extra_usage,
        "spend": data.get("spend") if isinstance(data.get("spend"), Mapping) else None,
        "credits": None,
        "status": "ok",
        "error": None,
        "failure_kind": None,
        "updated_at": now_ms,
    }


def _map_codex_window(raw: Any, fallback_minutes: int) -> Optional[Dict[str, Any]]:
    if not isinstance(raw, Mapping):
        return None
    used = raw.get("used_percent")
    if not isinstance(used, (int, float)) or isinstance(used, bool) or not math.isfinite(used):
        return None
    secs = raw.get("limit_window_seconds")
    if isinstance(secs, (int, float)) and not isinstance(secs, bool) and math.isfinite(secs) and secs > 0:
        mins = int(math.ceil(secs / 60.0))
    else:
        mins = int(fallback_minutes)
    return {
        "used_percent": _clamp_percent(used),
        "window_minutes": mins,
        "resets_at": _parse_reset_ms(raw.get("reset_at") or raw.get("resets_at")),
    }


def _map_codex_credits(raw: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(raw, Mapping):
        return None
    has_credits = raw.get("has_credits") is True
    unlimited = raw.get("unlimited") is True
    if not has_credits and not unlimited:
        return None
    bal_raw = raw.get("balance")
    bal: Optional[float] = None
    if isinstance(bal_raw, (int, float)) and not isinstance(bal_raw, bool) and math.isfinite(bal_raw):
        bal = max(0.0, float(bal_raw))
    elif isinstance(bal_raw, str) and bal_raw.strip():
        try:
            parsed = float(bal_raw.strip())
            if math.isfinite(parsed):
                bal = max(0.0, parsed)
        except ValueError:
            bal = None
    if bal is None and not unlimited:
        return None
    return {
        "unit": "credits",
        "balance": bal if bal is not None else 0.0,
        "unlimited": unlimited,
        "enabled": has_credits or unlimited,
        "disabled_reason": None,
        "resets_at": None,
    }


def collect_codex_quota(
    *,
    home_dir: Optional[Path] = None,
    env: Optional[Mapping[str, str]] = None,
    http_get_fn: Optional[Callable[..., Tuple[int, str, Dict[str, str]]]] = None,
    timeout: float = QUOTA_HTTP_TIMEOUT_S,
) -> Dict[str, Any]:
    now_ms = int(time.time() * 1000)
    home = Path(home_dir).expanduser().resolve() if home_dir else Path.home().resolve()
    env_map = os.environ if env is None else env
    codex_home_env = env_map.get("CODEX_HOME")
    codex_dir = Path(codex_home_env).expanduser().resolve() if codex_home_env else (home / ".codex")
    auth = _read_json_file(codex_dir / "auth.json") or {}
    tokens = auth.get("tokens") if isinstance(auth.get("tokens"), Mapping) else {}
    access_token = str(tokens.get("access_token") or "").strip()
    account_id = str(tokens.get("account_id") or "").strip()

    if not access_token:
        return {
            "provider": "codex",
            "session": None,
            "weekly": None,
            "monthly": None,
            "plan": "",
            "tier": "",
            "extra_usage": None,
            "spend": None,
            "credits": None,
            "status": "unavailable",
            "error": "No Codex subscription OAuth token found",
            "failure_kind": "missing-credentials",
            "updated_at": now_ms,
        }

    headers: Dict[str, str] = {
        "Authorization": f"Bearer {access_token}",
        "User-Agent": "Orca",
        "OpenAI-Beta": "codex-1",
        "originator": "orca",
        "Accept": "application/json",
    }
    if account_id:
        headers["ChatGPT-Account-Id"] = account_id

    getter = http_get_fn or _default_http_get
    try:
        if http_get_fn is not None:
            status_code, body, _hdrs = getter(CODEX_BACKEND_USAGE_URL, headers, timeout)
        else:
            status_code, body, _hdrs = _default_http_get(
                CODEX_BACKEND_USAGE_URL, headers, timeout, env=env_map
            )
    except Exception as exc:
        return {
            "provider": "codex",
            "session": None,
            "weekly": None,
            "monthly": None,
            "plan": "",
            "tier": "",
            "extra_usage": None,
            "spend": None,
            "credits": None,
            "status": "error",
            "error": f"Codex usage request failed: {exc}",
            "failure_kind": "network",
            "updated_at": now_ms,
        }

    if status_code == 429:
        return {
            "provider": "codex",
            "session": None,
            "weekly": None,
            "monthly": None,
            "plan": "",
            "tier": "",
            "extra_usage": None,
            "spend": None,
            "credits": None,
            "status": "error",
            "error": "Codex usage is temporarily rate limited.",
            "failure_kind": "rate-limited",
            "updated_at": now_ms,
        }
    if status_code in (401, 403):
        return {
            "provider": "codex",
            "session": None,
            "weekly": None,
            "monthly": None,
            "plan": "",
            "tier": "",
            "extra_usage": None,
            "spend": None,
            "credits": None,
            "status": "error",
            "error": f"Codex usage unauthorized ({status_code})",
            "failure_kind": "stale-token",
            "updated_at": now_ms,
        }
    if status_code < 200 or status_code >= 300:
        return {
            "provider": "codex",
            "session": None,
            "weekly": None,
            "monthly": None,
            "plan": "",
            "tier": "",
            "extra_usage": None,
            "spend": None,
            "credits": None,
            "status": "error",
            "error": f"Codex usage HTTP {status_code}",
            "failure_kind": "server",
            "updated_at": now_ms,
        }

    try:
        payload = json.loads(body)
        if not isinstance(payload, dict):
            raise ValueError("non-object JSON")
    except ValueError:
        return {
            "provider": "codex",
            "session": None,
            "weekly": None,
            "monthly": None,
            "plan": "",
            "tier": "",
            "extra_usage": None,
            "spend": None,
            "credits": None,
            "status": "error",
            "error": "Invalid JSON from Codex usage endpoint",
            "failure_kind": "parse",
            "updated_at": now_ms,
        }

    plan = str(payload.get("plan_type") or "").strip()
    rate_limit = payload.get("rate_limit") if isinstance(payload.get("rate_limit"), Mapping) else {}
    primary = _map_codex_window(rate_limit.get("primary_window"), SESSION_WINDOW_MINUTES)
    secondary = _map_codex_window(rate_limit.get("secondary_window"), WEEKLY_WINDOW_MINUTES)

    # Classify by duration if swapped, else fall back to primary=session, secondary=weekly.
    session: Optional[Dict[str, Any]] = None
    weekly: Optional[Dict[str, Any]] = None
    for win in (primary, secondary):
        if not win:
            continue
        wm = win["window_minutes"]
        if abs(wm - SESSION_WINDOW_MINUTES) <= 1 and session is None:
            session = win
        elif abs(wm - WEEKLY_WINDOW_MINUTES) <= 1 and weekly is None:
            weekly = win
    if session is None and primary is not None and primary is not weekly:
        session = primary
    if weekly is None and secondary is not None and secondary is not session:
        weekly = secondary

    monthly = None
    if not session and not weekly:
        sc = payload.get("spend_control")
        ind = sc.get("individual_limit") if isinstance(sc, Mapping) else None
        if isinstance(ind, Mapping):
            rem = ind.get("remaining_percent")
            if isinstance(rem, (int, float)) and not isinstance(rem, bool) and math.isfinite(rem):
                monthly = {
                    "used_percent": _clamp_percent(100.0 - float(rem)),
                    "window_minutes": MONTHLY_WINDOW_MINUTES,
                    "resets_at": _parse_reset_ms(ind.get("reset_at")),
                }

    credits = _map_codex_credits(payload.get("credits"))
    return {
        "provider": "codex",
        "session": session,
        "weekly": weekly,
        "monthly": monthly,
        "plan": plan,
        "tier": "",
        "extra_usage": credits,
        "spend": None,
        "credits": credits,
        "status": "ok",
        "error": None,
        "failure_kind": None,
        "updated_at": now_ms,
    }


def _agy_did_run_model_turn(envelope: Mapping[str, Any]) -> bool:
    turns = envelope.get("num_turns")
    if isinstance(turns, (int, float)) and not isinstance(turns, bool) and turns > 0:
        return True
    denied = envelope.get("denied_actions")
    if isinstance(denied, list) and len(denied) > 0:
        return True
    cid = envelope.get("conversation_id")
    if isinstance(cid, str) and cid.strip():
        return True
    return False


def _parse_agy_usage_stdout(stdout: str) -> Tuple[Optional[Dict[str, Any]], Optional[str], bool]:
    """Parse agy JSON envelopes from stdout.
    Returns `(reading_dict_or_none, error_text_or_none, ran_model_turn)`."""
    ran_turn = False
    error_text: Optional[str] = None
    for line in (stdout or "").splitlines():
        trimmed = line.strip()
        if not trimmed.startswith("{"):
            continue
        try:
            env_obj = json.loads(trimmed)
        except ValueError:
            continue
        if not isinstance(env_obj, dict):
            continue
        if _agy_did_run_model_turn(env_obj):
            ran_turn = True
        status = env_obj.get("status")
        if status == "ERROR" and isinstance(env_obj.get("error"), str):
            error_text = env_obj["error"]
            continue
        if status != "SUCCESS":
            continue
        cmd = env_obj.get("command")
        if not isinstance(cmd, dict) or cmd.get("name") != "usage":
            continue
        data = cmd.get("data")
        if not isinstance(data, dict) or not isinstance(data.get("groups"), list):
            continue
        buckets: List[Dict[str, Any]] = []
        for grp in data["groups"]:
            if not isinstance(grp, dict):
                continue
            gname = str(grp.get("name") or "").strip()
            raw_buckets = grp.get("buckets")
            if not gname or not isinstance(raw_buckets, list):
                continue
            enabled = [b for b in raw_buckets if isinstance(b, dict) and b.get("disabled") is not True]
            for b in enabled:
                bid = str(b.get("id") or "").strip()
                frac = b.get("remaining_fraction")
                if not bid or not isinstance(frac, (int, float)) or isinstance(frac, bool) or not math.isfinite(frac):
                    continue
                used_pct = _clamp_percent((1.0 - float(frac)) * 100.0)
                w_raw = str(b.get("window") or "").strip()
                w_mins = SESSION_WINDOW_MINUTES if w_raw == "5h" else (WEEKLY_WINDOW_MINUTES if w_raw == "weekly" else 0)
                resets_at = _parse_reset_ms(b.get("reset_time"))
                bname = str(b.get("name") or "").strip()
                clean_bname = _POOL_DIRECTION_SUFFIX_RE.sub("", bname).strip()
                label = f"{gname} · {clean_bname}" if (len(enabled) > 1 and clean_bname) else gname
                buckets.append({
                    "id": bid,
                    "name": label,
                    "group": gname,
                    "window_name": bname,
                    "used_percent": used_pct,
                    "window_minutes": w_mins,
                    "resets_at": resets_at,
                })
        session_cands = [b for b in buckets if b["window_minutes"] == SESSION_WINDOW_MINUTES]
        weekly_cands = [b for b in buckets if b["window_minutes"] == WEEKLY_WINDOW_MINUTES]
        session_win = max(session_cands, key=lambda b: b["used_percent"]) if session_cands else None
        weekly_win = max(weekly_cands, key=lambda b: b["used_percent"]) if weekly_cands else None
        return (
            {
                "session": (
                    {
                        "used_percent": session_win["used_percent"],
                        "window_minutes": SESSION_WINDOW_MINUTES,
                        "resets_at": session_win["resets_at"],
                    }
                    if session_win
                    else None
                ),
                "weekly": (
                    {
                        "used_percent": weekly_win["used_percent"],
                        "window_minutes": WEEKLY_WINDOW_MINUTES,
                        "resets_at": weekly_win["resets_at"],
                    }
                    if weekly_win
                    else None
                ),
                "buckets": buckets,
            },
            None,
            ran_turn,
        )
    return None, error_text, ran_turn


def _agy_binary_fingerprint(binary: str) -> Optional[Tuple[str, int, int, int, int]]:
    """Return a stat-based cache key for `binary`, or None if it is not a regular file."""
    try:
        st = os.stat(binary)
        if stat.S_ISREG(st.st_mode):
            return (binary, st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns)
    except OSError:
        pass
    return None


def collect_agy_quota(
    *,
    which_fn: Callable[[str], Optional[str]] = shutil.which,
    run_cmd_fn: Optional[Callable[..., Tuple[int, str, str]]] = None,
    env: Optional[Mapping[str, str]] = None,
    timeout: float = AGY_QUOTA_TIMEOUT_S,
) -> Dict[str, Any]:
    now_ms = int(time.time() * 1000)
    env_home = Path(str(env["HOME"])) if (env and str(env.get("HOME") or "").strip()) else None
    binary = resolve_cli_binary("agy", which_fn=which_fn, home_dir=env_home)
    if not binary:
        return {
            "provider": "agy",
            "session": None,
            "weekly": None,
            "monthly": None,
            "plan": "",
            "tier": "",
            "extra_usage": None,
            "spend": None,
            "credits": None,
            "status": "unavailable",
            "error": "agy CLI not installed",
            "failure_kind": "cli-unavailable",
            "updated_at": now_ms,
        }

    probe_env = env_with_binary_path(
        binary,
        env,
        disable_agy_auto_update=True,
        apply_proxy_fallback=(run_cmd_fn is None),
    )
    runner = run_cmd_fn or _default_run_cmd

    fp = _agy_binary_fingerprint(binary)
    ver_str = ""
    if fp is not None:
        with _CACHE_LOCK:
            ver_str = _AGY_VERSION_CACHE.get(fp, "")
    if not ver_str:
        rc_v, out_v, err_v = runner([binary, "--version"], min(timeout, 4.0), probe_env)
        ver_str = _extract_version_str(out_v if out_v.strip() else err_v) if rc_v == 0 else ""
        if ver_str and fp is not None:
            with _CACHE_LOCK:
                _AGY_VERSION_CACHE[fp] = ver_str

    ver_tuple = _parse_version_tuple(ver_str)
    latch_key = f"{binary}@{ver_str or 'unknown'}"

    with _CACHE_LOCK:
        if latch_key in _AGY_UNSUPPORTED_VERSIONS:
            return {
                "provider": "agy",
                "session": None,
                "weekly": None,
                "monthly": None,
                "plan": "",
                "tier": "",
                "extra_usage": None,
                "spend": None,
                "credits": None,
                "status": "unavailable",
                "error": f"agy version {ver_str or 'unknown'} does not support non-billed usage probes",
                "failure_kind": "usage-unavailable",
                "updated_at": now_ms,
            }

    if ver_tuple is None or ver_tuple < AGY_MIN_USAGE_VERSION:
        with _CACHE_LOCK:
            _AGY_UNSUPPORTED_VERSIONS.add(latch_key)
        return {
            "provider": "agy",
            "session": None,
            "weekly": None,
            "monthly": None,
            "plan": "",
            "tier": "",
            "extra_usage": None,
            "spend": None,
            "credits": None,
            "status": "unavailable",
            "error": f"Antigravity usage needs agy 1.1.11+ (found {ver_str or 'unknown'})",
            "failure_kind": "usage-unavailable",
            "updated_at": now_ms,
        }

    if ver_tuple >= AGY_MIN_SUBCOMMAND_VERSION:
        args = [binary, "usage", "--output-format", "json"]
    else:
        args = [binary, "-p", "/usage", "--output-format", "json", "--print-timeout", "20s"]

    rc, out, err = runner(args, timeout, probe_env)
    reading, env_err, ran_turn = _parse_agy_usage_stdout(out)
    if ran_turn:
        with _CACHE_LOCK:
            _AGY_UNSUPPORTED_VERSIONS.add(latch_key)
        return {
            "provider": "agy",
            "session": None,
            "weekly": None,
            "monthly": None,
            "plan": "",
            "tier": "",
            "extra_usage": None,
            "spend": None,
            "credits": None,
            "status": "unavailable",
            "error": "agy usage probe unexpectedly triggered a model turn; latched as unsupported",
            "failure_kind": "usage-unavailable",
            "updated_at": now_ms,
        }

    if reading is not None:
        return {
            "provider": "agy",
            "session": reading["session"],
            "weekly": reading["weekly"],
            "monthly": None,
            "buckets": reading["buckets"],
            "plan": "",
            "tier": "",
            "extra_usage": None,
            "spend": None,
            "credits": None,
            "status": "ok",
            "error": None,
            "failure_kind": None,
            "updated_at": now_ms,
        }

    return {
        "provider": "agy",
        "session": None,
        "weekly": None,
        "monthly": None,
        "plan": "",
        "tier": "",
        "extra_usage": None,
        "spend": None,
        "credits": None,
        "status": "error" if (rc != 0 or env_err) else "unavailable",
        "error": env_err or (err.strip()[:240] if err.strip() else "agy usage output unavailable"),
        "failure_kind": "usage-unavailable",
        "updated_at": now_ms,
    }


def _read_opencode_api_key(home: Path, env_map: Mapping[str, str]) -> Tuple[str, str]:
    """Return `(api_key, org_id)` for OpenCode Go usage endpoint if configured."""
    env_key = str(env_map.get("OPENCODE_API_KEY") or env_map.get("OPENCODE_GO_API_KEY") or "").strip()
    env_org = str(env_map.get("OPENCODE_ORG_ID") or "").strip()
    if env_key:
        return env_key, env_org
    for candidate in (
        home / ".local" / "share" / "opencode" / "auth.json",
        home / ".config" / "opencode" / "auth.json",
    ):
        data = _read_json_file(candidate)
        if not isinstance(data, Mapping):
            continue
        for section in ("opencode", "opencode-go", "zen"):
            entry = data.get(section)
            if isinstance(entry, Mapping):
                key = str(entry.get("key") or entry.get("apiKey") or entry.get("api_key") or entry.get("access") or "").strip()
                org = str(entry.get("orgId") or entry.get("org_id") or "").strip()
                if key:
                    return key, org or env_org
        top_key = str(data.get("key") or data.get("apiKey") or data.get("api_key") or "").strip()
        if top_key:
            return top_key, env_org
    return "", env_org


def collect_opencode_quota(
    *,
    home_dir: Optional[Path] = None,
    env: Optional[Mapping[str, str]] = None,
    http_get_fn: Optional[Callable[..., Tuple[int, str, Dict[str, str]]]] = None,
    timeout: float = QUOTA_HTTP_TIMEOUT_S,
) -> Dict[str, Any]:
    now_ms = int(time.time() * 1000)
    home = Path(home_dir).expanduser().resolve() if home_dir else Path.home().resolve()
    env_map = os.environ if env is None else env
    api_key, org_id = _read_opencode_api_key(home, env_map)
    if not api_key:
        return {
            "provider": "opencode",
            "session": None,
            "weekly": None,
            "monthly": None,
            "plan": "",
            "tier": "",
            "extra_usage": None,
            "spend": None,
            "credits": None,
            "status": "unavailable",
            "error": "No OpenCode Go credentials found",
            "failure_kind": "missing-credentials",
            "updated_at": now_ms,
        }

    headers: Dict[str, str] = {
        "Authorization": f"Bearer {api_key}",
        "Accept": "application/json",
    }
    if org_id:
        headers["x-opencode-org-id"] = org_id

    getter = http_get_fn or _default_http_get
    try:
        if http_get_fn is not None:
            status_code, body, _hdrs = getter(OPENCODE_GO_USAGE_URL, headers, timeout)
        else:
            status_code, body, _hdrs = _default_http_get(
                OPENCODE_GO_USAGE_URL, headers, timeout, env=env_map
            )
    except Exception as exc:
        return {
            "provider": "opencode",
            "session": None,
            "weekly": None,
            "monthly": None,
            "plan": "",
            "tier": "",
            "extra_usage": None,
            "spend": None,
            "credits": None,
            "status": "error",
            "error": f"OpenCode usage request failed: {exc}",
            "failure_kind": "network",
            "updated_at": now_ms,
        }

    if status_code == 429:
        return {
            "provider": "opencode",
            "session": None,
            "weekly": None,
            "monthly": None,
            "plan": "",
            "tier": "",
            "extra_usage": None,
            "spend": None,
            "credits": None,
            "status": "error",
            "error": "OpenCode usage is temporarily rate limited (429)",
            "failure_kind": "rate-limited",
            "updated_at": now_ms,
        }
    if status_code == 401:
        return {
            "provider": "opencode",
            "session": None,
            "weekly": None,
            "monthly": None,
            "plan": "",
            "tier": "",
            "extra_usage": None,
            "spend": None,
            "credits": None,
            "status": "error",
            "error": "OpenCode usage unauthorized (401)",
            "failure_kind": "stale-token",
            "updated_at": now_ms,
        }
    if status_code == 403:
        return {
            "provider": "opencode",
            "session": None,
            "weekly": None,
            "monthly": None,
            "plan": "",
            "tier": "",
            "extra_usage": None,
            "spend": None,
            "credits": None,
            "status": "unavailable",
            "error": "OpenCode Go subscription not active (403)",
            "failure_kind": "no-subscription",
            "updated_at": now_ms,
        }
    if status_code < 200 or status_code >= 300:
        return {
            "provider": "opencode",
            "session": None,
            "weekly": None,
            "monthly": None,
            "plan": "",
            "tier": "",
            "extra_usage": None,
            "spend": None,
            "credits": None,
            "status": "error",
            "error": f"OpenCode usage HTTP {status_code}",
            "failure_kind": "server",
            "updated_at": now_ms,
        }

    try:
        data = json.loads(body)
        if not isinstance(data, dict):
            raise ValueError("non-object JSON")
    except ValueError:
        return {
            "provider": "opencode",
            "session": None,
            "weekly": None,
            "monthly": None,
            "plan": "",
            "tier": "",
            "extra_usage": None,
            "spend": None,
            "credits": None,
            "status": "error",
            "error": "Invalid JSON from OpenCode usage endpoint",
            "failure_kind": "parse",
            "updated_at": now_ms,
        }

    def _map_oc_win(raw: Any, mins: int) -> Optional[Dict[str, Any]]:
        if not isinstance(raw, Mapping):
            return None
        used = raw.get("used_percent")
        if not isinstance(used, (int, float)) or isinstance(used, bool):
            used = raw.get("utilization")
        if not isinstance(used, (int, float)) or isinstance(used, bool):
            used = raw.get("percent")
        if not isinstance(used, (int, float)) or isinstance(used, bool) or not math.isfinite(used):
            return None
        return {
            "used_percent": _clamp_percent(used),
            "window_minutes": int(mins),
            "resets_at": _parse_reset_ms(raw.get("resets_at") or raw.get("reset_at")),
        }

    session = _map_oc_win(data.get("five_hour") or data.get("session") or data.get("rolling_5h"), SESSION_WINDOW_MINUTES)
    weekly = _map_oc_win(data.get("seven_day") or data.get("weekly"), WEEKLY_WINDOW_MINUTES)
    monthly = _map_oc_win(data.get("thirty_day") or data.get("monthly"), MONTHLY_WINDOW_MINUTES)
    return {
        "provider": "opencode",
        "session": session,
        "weekly": weekly,
        "monthly": monthly,
        "plan": str(data.get("plan") or "").strip(),
        "tier": "",
        "extra_usage": None,
        "spend": None,
        "credits": None,
        "status": "ok",
        "error": None,
        "failure_kind": None,
        "updated_at": now_ms,
    }


def _has_quota_windows(row: Mapping[str, Any]) -> bool:
    return bool(
        row.get("session")
        or row.get("weekly")
        or row.get("monthly")
        or (isinstance(row.get("buckets"), list) and len(row["buckets"]) > 0)
    )


def get_cached_provider_quotas(
    *,
    home_dir: Optional[Path] = None,
    backends: Optional[Sequence[str]] = None,
) -> Dict[str, Dict[str, Any]]:
    """Return existing in-memory `_QUOTA_CACHE` entries without performing any live probes."""
    home = Path(home_dir).expanduser().resolve() if home_dir else Path.home().resolve()
    target_backends = list(backends) if backends else ["claude", "codex", "agy", "opencode"]
    out: Dict[str, Dict[str, Any]] = {}
    with _CACHE_LOCK:
        for backend in target_backends:
            b = (backend or "").strip().lower()
            if b == "antigravity":
                b = "agy"
            if b not in ("claude", "codex", "agy", "opencode") or b in out:
                continue
            hit = _QUOTA_CACHE.get((str(home), b))
            if hit is not None:
                out[b] = dict(hit[1])
    return out


def _merge_with_prior_ok(prev: Optional[Mapping[str, Any]], row: Dict[str, Any]) -> Dict[str, Any]:
    """If a live refresh fails transiently, preserve prior valid cached windows with `stale=True`."""
    if row.get("status") == "ok" or not isinstance(prev, Mapping):
        return row
    if prev.get("status") == "ok" and _has_quota_windows(prev):
        preserved = dict(prev)
        preserved["stale"] = True
        preserved["error"] = row.get("error")
        preserved["failure_kind"] = row.get("failure_kind")
        return preserved
    return row


def collect_provider_quotas(
    *,
    home_dir: Optional[Path] = None,
    backends: Optional[Sequence[str]] = None,
    refresh: bool = False,
    env: Optional[Mapping[str, str]] = None,
    which_fn: Callable[[str], Optional[str]] = shutil.which,
    http_get_fn: Optional[Callable[..., Tuple[int, str, Dict[str, str]]]] = None,
    run_cmd_fn: Optional[Callable[..., Tuple[int, str, str]]] = None,
    timeout: Optional[float] = None,
    agy_timeout: Optional[float] = None,
) -> Dict[str, Dict[str, Any]]:
    """Collect real subscription quotas concurrently for requested providers with 60s TTL cache."""
    home = Path(home_dir).expanduser().resolve() if home_dir else Path.home().resolve()
    target_backends = list(backends) if backends else ["claude", "codex", "agy"]
    use_cache = (http_get_fn is None and run_cmd_fn is None and which_fn is shutil.which and env is None)
    now = time.monotonic()
    http_t = QUOTA_HTTP_TIMEOUT_S if timeout is None else float(timeout)
    agy_t = (
        float(agy_timeout)
        if agy_timeout is not None
        else (AGY_QUOTA_TIMEOUT_S if timeout is None else float(timeout))
    )

    results: Dict[str, Dict[str, Any]] = {}
    to_fetch: List[str] = []
    seen: Set[str] = set()

    for backend in target_backends:
        b = (backend or "").strip().lower()
        if b == "antigravity":
            b = "agy"
        if b not in ("claude", "codex", "agy", "opencode") or b in seen:
            continue
        seen.add(b)
        ckey = (str(home), b)
        if use_cache and not refresh:
            with _CACHE_LOCK:
                hit = _QUOTA_CACHE.get(ckey)
                if hit is not None and (now - hit[0]) < QUOTA_CACHE_TTL_S:
                    results[b] = dict(hit[1])
                    continue
        to_fetch.append(b)

    def _collect_one(b: str) -> Dict[str, Any]:
        try:
            if b == "claude":
                return collect_claude_quota(home_dir=home, env=env, http_get_fn=http_get_fn, timeout=http_t)
            if b == "codex":
                return collect_codex_quota(home_dir=home, env=env, http_get_fn=http_get_fn, timeout=http_t)
            if b == "opencode":
                return collect_opencode_quota(home_dir=home, env=env, http_get_fn=http_get_fn, timeout=http_t)
            return collect_agy_quota(which_fn=which_fn, run_cmd_fn=run_cmd_fn, env=env, timeout=agy_t)
        except Exception as exc:
            return {
                "provider": b,
                "session": None,
                "weekly": None,
                "monthly": None,
                "plan": "",
                "tier": "",
                "extra_usage": None,
                "spend": None,
                "credits": None,
                "status": "error",
                "error": f"{b} quota collection failed: {exc}",
                "failure_kind": "unknown",
                "updated_at": int(time.time() * 1000),
            }

    def _store_and_merge(b: str, row: Dict[str, Any]) -> Dict[str, Any]:
        ckey = (str(home), b)
        with _CACHE_LOCK:
            prev_hit = _QUOTA_CACHE.get(ckey)
            prev_row = prev_hit[1] if prev_hit is not None else None
            merged = _merge_with_prior_ok(prev_row, row)
            if use_cache:
                _QUOTA_CACHE[ckey] = (now, dict(merged))
        return merged

    if len(to_fetch) == 1:
        b = to_fetch[0]
        results[b] = _store_and_merge(b, _collect_one(b))
    elif len(to_fetch) > 1:
        with ThreadPoolExecutor(max_workers=min(4, len(to_fetch))) as pool:
            futs = {b: pool.submit(_collect_one, b) for b in to_fetch}
            for b, fut in futs.items():
                results[b] = _store_and_merge(b, fut.result())

    return results


collect_all_quotas = collect_provider_quotas


# --------------------------------------------------------------------------- 2. Host & Workspace CPU/RAM Snapshot

def _read_proc_meminfo(meminfo_path: str = "/proc/meminfo") -> Tuple[int, int, int, str]:
    """Return `(total_bytes, free_bytes, available_bytes, source)`."""
    p = Path(meminfo_path)
    text = _read_text_file(p, max_bytes=256 * 1024)
    values: Dict[str, int] = {}
    for line in text.splitlines():
        if ":" not in line:
            continue
        key, _, rest = line.partition(":")
        parts = rest.strip().split()
        if not parts:
            continue
        try:
            kb = int(parts[0])
        except ValueError:
            continue
        values[key.strip()] = kb * 1024

    total = values.get("MemTotal", 0)
    free = values.get("MemFree", 0)
    if "MemAvailable" in values:
        return total, free, values["MemAvailable"], "proc-meminfo"
    return total, free, free, "free-memory"


def _default_ps_snapshot() -> List[Dict[str, Any]]:
    rc, out, _err = _default_run_cmd(["ps", "-eo", "pid,ppid,pcpu,rss,comm,args"], timeout=3.0)
    if rc != 0 or not out:
        return []
    procs: List[Dict[str, Any]] = []
    for idx, line in enumerate(out.splitlines()):
        s = line.strip()
        if not s or (idx == 0 and s.upper().startswith("PID")):
            continue
        parts = s.split(None, 5)
        if len(parts) < 5:
            continue
        try:
            pid = int(parts[0])
            ppid = int(parts[1])
            pcpu = float(parts[2])
            rss_bytes = int(parts[3]) * 1024
        except ValueError:
            continue
        comm = parts[4]
        args = parts[5] if len(parts) > 5 else comm
        procs.append({
            "pid": pid,
            "ppid": ppid,
            "cpu": pcpu,
            "memory": rss_bytes,
            "comm": comm,
            "args": args,
        })
    return procs


def _subtree_usage(
    root_pid: int,
    by_pid: Mapping[int, Mapping[str, Any]],
    children: Mapping[int, Sequence[int]],
    exclude_roots: Optional[Set[int]] = None,
) -> Tuple[float, int, Set[int]]:
    """Sum `(cpu_pct, rss_bytes, visited_pids)` for `root_pid` and its descendants."""
    if root_pid <= 0 or root_pid not in by_pid:
        return 0.0, 0, set()
    visited: Set[int] = set()
    stack = [root_pid]
    total_cpu = 0.0
    total_mem = 0
    excluded = exclude_roots or set()
    while stack:
        cur = stack.pop()
        if cur in visited or (cur != root_pid and cur in excluded):
            continue
        visited.add(cur)
        info = by_pid.get(cur)
        if info is not None:
            total_cpu += float(info.get("cpu") or 0.0)
            total_mem += int(info.get("memory") or 0)
        for ch in children.get(cur, ()):
            if ch not in visited:
                stack.append(ch)
    return round(total_cpu, 2), total_mem, visited


def _agent_pid_from_run_dir(run_dir: Optional[Path], agent_id: str) -> int:
    if run_dir is None or not agent_id:
        return 0
    folder = run_dir / "cli" / agent_id
    pid_json = folder / "pid.json"
    if _is_regular_file(pid_json):
        data = _read_json_file(pid_json)
        if isinstance(data, dict):
            pid = data.get("pid")
            if isinstance(pid, int) and not isinstance(pid, bool) and pid > 0:
                return pid
    pid_txt = folder / "pid"
    if _is_regular_file(pid_txt):
        raw = _read_text_file(pid_txt, max_bytes=128).strip().splitlines()
        if raw:
            try:
                pid = int(raw[0].strip())
                if pid > 0:
                    return pid
            except ValueError:
                pass
    return 0


def collect_resource_snapshot(
    hub: Any = None,
    board_server: Any = None,
    *,
    ps_fn: Optional[Callable[[], List[Dict[str, Any]]]] = None,
    meminfo_path: str = "/proc/meminfo",
    cpu_count_fn: Callable[[], Optional[int]] = os.cpu_count,
    loadavg_fn: Callable[[], Tuple[float, float, float]] = os.getloadavg,
    self_pid: Optional[int] = None,
) -> Dict[str, Any]:
    """Build Orca-compatible `MemorySnapshot` + `ptySessions` inventory."""
    now_ms = int(time.time() * 1000)
    total_mem, free_mem, avail_mem, avail_src = _read_proc_meminfo(meminfo_path)
    used_mem = max(0, total_mem - avail_mem)
    mem_pct = round((used_mem / total_mem) * 100.0, 2) if total_mem > 0 else 0.0
    cores = int(cpu_count_fn() or 1)
    try:
        load1m = round(float(loadavg_fn()[0]), 2)
    except (OSError, IndexError, ValueError):
        load1m = 0.0

    procs = ps_fn() if ps_fn is not None else _default_ps_snapshot()
    by_pid: Dict[int, Dict[str, Any]] = {}
    children: Dict[int, List[int]] = {}
    for p in procs:
        pid = int(p.get("pid") or 0)
        ppid = int(p.get("ppid") or 0)
        if pid <= 0:
            continue
        by_pid[pid] = p
        children.setdefault(ppid, []).append(pid)

    # Gather registered Hub projects and their PTY sessions & active agent CLI processes.
    worktree_entries: List[Tuple[str, str, Any]] = []
    if hub is not None:
        all_boards: Dict[str, Any] = {}
        try:
            for pid, b in hub.all_local_boards():
                all_boards[str(pid)] = b
        except Exception:
            pass
        try:
            ws_list = hub.list_workspaces()
            projects = ws_list.get("projects") if isinstance(ws_list, Mapping) else []
            for proj in projects or ():
                if not isinstance(proj, Mapping):
                    continue
                pid = str(proj.get("id") or "")
                name = str(proj.get("name") or pid)
                if pid:
                    worktree_entries.append((pid, name, all_boards.get(pid)))
        except Exception:
            for pid, b in all_boards.items():
                worktree_entries.append((pid, pid, b))

    # First pass: collect all session/chat root PIDs so we exclude them from `app` subtree.
    pty_sessions_inventory: List[Dict[str, Any]] = []
    excluded_from_app: Set[int] = set()
    raw_worktree_data: List[Dict[str, Any]] = []

    for pid, name, board in worktree_entries:
        sessions_raw: List[Dict[str, Any]] = []
        chats_raw: List[Dict[str, Any]] = []

        if board is not None:
            pty_host = getattr(board, "_pty_host", None)
            if pty_host is not None and hasattr(pty_host, "list_sessions"):
                try:
                    for s in pty_host.list_sessions() or ():
                        spid = int(s.get("pid") or 0)
                        if spid > 0:
                            excluded_from_app.add(spid)
                        sessions_raw.append(s)
                        pty_sessions_inventory.append({
                            "id": str(s.get("session_id") or ""),
                            "pid": spid,
                            "cwd": str(s.get("cwd") or ""),
                            "cols": int(s.get("cols") or 0),
                            "rows": int(s.get("rows") or 0),
                            "createdAt": s.get("created_at"),
                            "alive": bool(s.get("alive", False)),
                            "projectId": pid,
                        })
                except Exception:
                    pass

            # Active agent CLI processes from board snapshot / run_dir.
            run_dir = getattr(board, "run_dir", None)
            snap = None
            rt = getattr(board, "runtime", None)
            if rt is not None and hasattr(rt, "snapshot"):
                try:
                    snap = rt.snapshot()
                except Exception:
                    snap = None
            agents_map = getattr(snap, "agents", None) if snap is not None else None
            if isinstance(agents_map, Mapping):
                for aid, ag in agents_map.items():
                    proc = getattr(ag, "proc", None)
                    apid = int(getattr(proc, "pid", 0) or 0)
                    if apid <= 0:
                        apid = _agent_pid_from_run_dir(run_dir, str(aid))
                    if apid > 0 and apid in by_pid:
                        excluded_from_app.add(apid)
                        backend = str(getattr(getattr(ag, "choice", None), "backend", "") or getattr(ag, "role", "") or aid)
                        display = str(getattr(ag, "display", "") or aid)
                        chats_raw.append({
                            "aid": str(aid),
                            "pid": apid,
                            "agent": backend,
                            "name": display,
                        })

        raw_worktree_data.append({
            "pid": pid,
            "name": name,
            "sessions_raw": sessions_raw,
            "chats_raw": chats_raw,
        })

    # Compute controller `app` process tree usage.
    controller_pid = int(self_pid if self_pid is not None else os.getpid())
    app_cpu, app_mem, _ = _subtree_usage(controller_pid, by_pid, children, exclude_roots=excluded_from_app)
    with _CACHE_LOCK:
        _APP_MEM_HISTORY.append(app_mem)
        app_history = list(_APP_MEM_HISTORY)

    # Build worktree entries and aggregate totals.
    worktrees: List[Dict[str, Any]] = []
    total_agent_cpu = 0.0
    total_agent_mem = 0
    total_session_cpu = 0.0
    total_session_mem = 0

    for item in raw_worktree_data:
        pid = item["pid"]
        name = item["name"]
        wt_sessions: List[Dict[str, Any]] = []
        wt_chats: List[Dict[str, Any]] = []
        wt_cpu = 0.0
        wt_mem = 0

        for s in item["sessions_raw"]:
            spid = int(s.get("pid") or 0)
            scpu, smem, _ = _subtree_usage(spid, by_pid, children)
            wt_sessions.append({
                "sessionId": str(s.get("session_id") or ""),
                "paneKey": None,
                "pid": spid,
                "cpu": scpu,
                "memory": smem,
            })
            wt_cpu += scpu
            wt_mem += smem
            total_session_cpu += scpu
            total_session_mem += smem

        for c in item["chats_raw"]:
            cpid = int(c["pid"])
            ccpu, cmem, _ = _subtree_usage(cpid, by_pid, children)
            wt_chats.append({
                "agentSessionId": f"orch:{pid}:{c['aid']}",
                "agent": c["agent"],
                "name": c["name"],
                "cpu": ccpu,
                "memory": cmem,
            })
            wt_cpu += ccpu
            wt_mem += cmem
            total_agent_cpu += ccpu
            total_agent_mem += cmem

        wt_id = f"id:{pid}"
        with _CACHE_LOCK:
            hist = _WORKTREE_MEM_HISTORY.setdefault(wt_id, deque(maxlen=HISTORY_MAX_SAMPLES))
            hist.append(wt_mem)
            wt_history = list(hist)

        worktrees.append({
            "worktreeId": wt_id,
            "worktreeName": name,
            "repoId": pid,
            "repoName": name,
            "cpu": round(wt_cpu, 2),
            "memory": wt_mem,
            "sessions": wt_sessions,
            "chats": wt_chats,
            "history": wt_history,
        })

    total_cpu = round(app_cpu + total_agent_cpu + total_session_cpu, 2)
    total_memory = app_mem + total_agent_mem + total_session_mem

    return {
        "host": {
            "totalMemory": total_mem,
            "freeMemory": free_mem,
            "availableMemory": avail_mem,
            "availableMemorySource": avail_src,
            "usedMemory": used_mem,
            "memoryUsagePercent": mem_pct,
            "cpuCoreCount": cores,
            "loadAverage1m": load1m,
        },
        "app": {
            "cpu": app_cpu,
            "memory": app_mem,
            "main": {"cpu": app_cpu, "memory": app_mem},
            "renderer": {"cpu": 0.0, "memory": 0},
            "other": {"cpu": 0.0, "memory": 0},
            "history": app_history,
        },
        "worktrees": worktrees,
        "agentProcesses": {
            "cpu": round(total_agent_cpu, 2),
            "memory": total_agent_mem,
        },
        "processMemoryMetric": "rss",
        "totalCpu": total_cpu,
        "totalMemory": total_memory,
        "collectedAt": now_ms,
        "ptySessions": pty_sessions_inventory,
    }


# --------------------------------------------------------------------------- 3. Harness CLI Update Check & Runner

CLI_UPDATE_SPECS: Dict[str, Dict[str, Any]] = {
    "claude": {
        "exe": "claude",
        "npm_pkg": "@anthropic-ai/claude-code",
        "command": "npm install -g @anthropic-ai/claude-code@latest",
        "argv": ["npm", "install", "-g", "@anthropic-ai/claude-code@latest"],
        "runnable": True,
    },
    "codex": {
        "exe": "codex",
        "npm_pkg": "@openai/codex",
        "command": "npm install -g @openai/codex@latest",
        "argv": ["npm", "install", "-g", "@openai/codex@latest"],
        "runnable": True,
    },
    "opencode": {
        "exe": "opencode",
        "npm_pkg": "opencode-ai",
        "command": "npm install -g opencode-ai@latest",
        "argv": ["npm", "install", "-g", "opencode-ai@latest"],
        "runnable": True,
    },
    "qwen-code": {
        "exe": "qwen",
        "npm_pkg": "@qwen-code/qwen-code",
        "command": "npm install -g @qwen-code/qwen-code@latest",
        "argv": ["npm", "install", "-g", "@qwen-code/qwen-code@latest"],
        "runnable": True,
    },
    "antigravity": {
        "exe": "agy",
        "npm_pkg": None,
        "command": "agy update",
        "argv": None,
        "runnable": False,
    },
}

_CLI_AGENT_ALIASES: Dict[str, str] = {
    "claude": "claude",
    "codex": "codex",
    "opencode": "opencode",
    "qwen": "qwen-code",
    "qwen-code": "qwen-code",
    "agy": "antigravity",
    "antigravity": "antigravity",
}


def _fetch_npm_latest_version(
    pkg: str,
    *,
    http_get_fn: Optional[Callable[..., Tuple[int, str, Dict[str, str]]]] = None,
    env: Optional[Mapping[str, str]] = None,
    timeout: float = CLI_UPDATE_HTTP_TIMEOUT_S,
) -> Optional[str]:
    url = NPM_REGISTRY_LATEST_URL.format(pkg=pkg)
    headers = {"Accept": "application/json", "User-Agent": "Orch-CLI-Updater"}
    try:
        if http_get_fn is not None:
            status_code, body, _hdrs = http_get_fn(url, headers, timeout)
        else:
            status_code, body, _hdrs = _default_http_get(url, headers, timeout, env=env)
        if status_code < 200 or status_code >= 300:
            return None
        data = json.loads(body)
        if isinstance(data, dict) and isinstance(data.get("version"), str):
            return data["version"].strip()
    except Exception:
        return None
    return None


def _probe_cli_installed_version(
    binary: str,
    *,
    run_cmd_fn: Optional[Callable[..., Tuple[int, str, str]]] = None,
) -> str:
    runner = run_cmd_fn or _default_run_cmd
    rc, out, err = runner([binary, "--version"], 2.5, None)
    if rc != 0:
        return ""
    return _extract_version_str(out if out.strip() else err)


def check_cli_updates(
    agents: Optional[Sequence[str]] = None,
    *,
    refresh: bool = False,
    which_fn: Callable[[str], Optional[str]] = shutil.which,
    run_cmd_fn: Optional[Callable[..., Tuple[int, str, str]]] = None,
    http_get_fn: Optional[Callable[..., Tuple[int, str, Dict[str, str]]]] = None,
    env: Optional[Mapping[str, str]] = None,
) -> Dict[str, Any]:
    """Return Orca's `AgentCliUpdateCheckResult`: `{updates: [...], current: [...]}`."""
    if agents:
        requested: List[str] = []
        for raw in agents:
            canon = _CLI_AGENT_ALIASES.get(str(raw or "").strip().lower())
            if canon and canon not in requested:
                requested.append(canon)
    else:
        requested = list(CLI_UPDATE_SPECS.keys())

    use_cache = (which_fn is shutil.which and run_cmd_fn is None and http_get_fn is None and env is None)
    now = time.monotonic()
    updates: List[Dict[str, Any]] = []
    current: List[str] = []

    for agent_id in requested:
        spec = CLI_UPDATE_SPECS.get(agent_id)
        if spec is None:
            continue
        if use_cache and not refresh:
            with _CACHE_LOCK:
                hit = _CLI_UPDATE_CACHE.get(agent_id)
                if hit is not None and (now - hit[0]) < CLI_UPDATE_CACHE_TTL_S:
                    cached = hit[1]
                    if cached.get("status") == "update" and cached.get("entry"):
                        updates.append(dict(cached["entry"]))
                    elif cached.get("status") == "current":
                        current.append(agent_id)
                    continue

        binary = which_fn(str(spec["exe"])) or ""
        if not binary:
            if use_cache:
                with _CACHE_LOCK:
                    _CLI_UPDATE_CACHE[agent_id] = (now, {"status": "missing"})
            continue

        installed_ver = _probe_cli_installed_version(binary, run_cmd_fn=run_cmd_fn)
        npm_pkg = spec.get("npm_pkg")
        if not npm_pkg:
            # Non-npm binary (e.g. agy): degrade gracefully and list as current.
            current.append(agent_id)
            if use_cache:
                with _CACHE_LOCK:
                    _CLI_UPDATE_CACHE[agent_id] = (now, {"status": "current"})
            continue

        latest_ver = _fetch_npm_latest_version(str(npm_pkg), http_get_fn=http_get_fn, env=env)
        if installed_ver and latest_ver and _compare_versions(installed_ver, latest_ver) < 0:
            entry = {
                "agent": agent_id,
                "installedVersion": installed_ver,
                "latestVersion": latest_ver,
                "command": str(spec["command"]),
                "runnable": bool(spec["runnable"]),
            }
            updates.append(entry)
            if use_cache:
                with _CACHE_LOCK:
                    _CLI_UPDATE_CACHE[agent_id] = (now, {"status": "update", "entry": entry})
        else:
            current.append(agent_id)
            if use_cache:
                with _CACHE_LOCK:
                    _CLI_UPDATE_CACHE[agent_id] = (now, {"status": "current"})

    return {
        "updates": updates,
        "current": current,
    }


def run_cli_update(
    agent: str,
    *,
    which_fn: Callable[[str], Optional[str]] = shutil.which,
    run_cmd_fn: Optional[Callable[..., Tuple[int, str, str]]] = None,
    http_get_fn: Optional[Callable[..., Tuple[int, str, Dict[str, str]]]] = None,
    env: Optional[Mapping[str, str]] = None,
) -> Dict[str, Any]:
    """Execute the whitelisted npm global update command for one known agent."""
    canon = _CLI_AGENT_ALIASES.get(str(agent or "").strip().lower(), "")
    spec = CLI_UPDATE_SPECS.get(canon)
    if spec is None:
        return {"ok": False, "output": f"Unknown or unsupported CLI agent: {agent!r}"}
    if not spec.get("runnable") or not spec.get("argv"):
        return {
            "ok": False,
            "output": f"Automatic update is not supported for {canon}; run `{spec['command']}` manually.",
            "command": str(spec["command"]),
        }

    argv = list(spec["argv"])
    npm_bin = which_fn(argv[0]) or ""
    if not npm_bin:
        return {
            "ok": False,
            "output": "npm executable not found on PATH",
            "command": str(spec["command"]),
        }
    argv[0] = npm_bin

    runner = run_cmd_fn or _default_run_cmd
    rc, out, err = runner(argv, 180.0, env)
    with _CACHE_LOCK:
        _CLI_UPDATE_CACHE.pop(canon, None)

    if rc == 0:
        return {"ok": True}

    combined = "\n".join(x for x in (out.strip(), err.strip()) if x).strip()
    latest = _fetch_npm_latest_version(str(spec["npm_pkg"]), http_get_fn=http_get_fn, env=env) if spec.get("npm_pkg") else None
    result: Dict[str, Any] = {
        "ok": False,
        "output": combined or f"Update command exited with code {rc}",
        "command": str(spec["command"]),
    }
    if latest:
        result["latestVersion"] = latest
    return result


CLI_INSTALL_SPECS: Dict[str, Dict[str, Any]] = {
    "claude": {
        "exe": "claude",
        "argv": ["npm", "install", "-g", "@anthropic-ai/claude-code@latest"],
        "command": "npm install -g @anthropic-ai/claude-code@latest",
    },
    "codex": {
        "exe": "codex",
        "argv": ["npm", "install", "-g", "@openai/codex@latest"],
        "command": "npm install -g @openai/codex@latest",
    },
    "opencode": {
        "exe": "opencode",
        "argv": ["npm", "install", "-g", "opencode-ai@latest"],
        "command": "npm install -g opencode-ai@latest",
    },
    "qwen": {
        "exe": "qwen",
        "argv": ["npm", "install", "-g", "@qwen-code/qwen-code@latest"],
        "command": "npm install -g @qwen-code/qwen-code@latest",
    },
    "qoder": {
        "exe": "qodercli",
        "argv": ["npm", "install", "-g", "@qoder-ai/qodercli@latest"],
        "command": "npm install -g @qoder-ai/qodercli@latest",
    },
    "agy": {
        "exe": "agy",
        "argv": ["agy", "update"],
        "command": "agy update",
    },
}

_CLI_INSTALL_ALIASES: Dict[str, str] = {
    "claude": "claude",
    "claude-code": "claude",
    "codex": "codex",
    "opencode": "opencode",
    "qwen": "qwen",
    "qwen-code": "qwen",
    "qoder": "qoder",
    "qodercli": "qoder",
    "agy": "agy",
    "antigravity": "agy",
}


def install_cli_harness(
    agent: str,
    *,
    which_fn: Callable[[str], Optional[str]] = shutil.which,
    run_cmd_fn: Optional[Callable[..., Tuple[int, str, str]]] = None,
    env: Optional[Mapping[str, str]] = None,
) -> Dict[str, Any]:
    """Install or update one of the 6 whitelisted CLI harnesses, clearing discovery caches afterward."""
    from . import accounts as rt_accounts

    canon = _CLI_INSTALL_ALIASES.get(str(agent or "").strip().lower(), "")
    spec = CLI_INSTALL_SPECS.get(canon)
    if spec is None:
        return {
            "ok": False,
            "agent": str(agent or ""),
            "installed": False,
            "version": "",
            "binary_path": "",
            "output": f"Unknown or unsupported CLI harness: {agent!r}",
        }

    runner = run_cmd_fn or _default_run_cmd
    argv = list(spec["argv"])
    exe_name = str(spec["exe"])
    tool_bin = which_fn(argv[0]) or ""
    ok = False
    output = ""

    if not tool_bin:
        output = f"{argv[0]} executable not found on PATH; run `{spec['command']}` manually."
    else:
        argv[0] = tool_bin
        rc, out, err = runner(argv, 180.0, env)
        output = "\n".join(x for x in (out.strip(), err.strip()) if x).strip()
        ok = (rc == 0)
        if not ok and not output:
            output = f"Install command exited with code {rc}"

    with _CACHE_LOCK:
        _CLI_UPDATE_CACHE.clear()
    try:
        rt_accounts.clear_discovery_caches()
    except Exception:
        pass

    binary_path = which_fn(exe_name) or ""
    version = _probe_cli_installed_version(binary_path, run_cmd_fn=run_cmd_fn) if binary_path else ""
    return {
        "ok": ok,
        "agent": canon,
        "installed": bool(binary_path),
        "version": version,
        "binary_path": binary_path,
        "output": output,
    }
