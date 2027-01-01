"""Standalone, stateless async Flash service outside `Monitor` (`D10`, `D6`, `OQ-7`, `W2`).

Implements Task 7 (`orch/runtime/summarizer.py`):
- Completely decoupled from `Monitor` and explicitly excluded from `status.md` / Team Status
  (`INCLUDE_IN_TEAM_STATUS = False`).
- Stateless, tool-free async Flash summarization producing validated
  `{phrase (<= 32 chars), sentence (<= 160 chars)}` summaries without blocking message dispatch,
  coalescing rapid updates per key, and falling back deterministically on timeout, error, or
  malformed/1-char outputs (`D10`).
- Two-step `OQ-7` open-job launch-only acknowledgement check:
    * Step 1 (deterministic Controller gate): ONLY turns that actually started a background job in
      that turn (`turn_started_job=True`) and contain zero urgent question/blocker/failure cues are
      candidates (`nature` seq 173 with an older open job is never a candidate and forwards immediately).
    * Step 2 (stateless Flash classification): `<= 3.0s` strict timeout, suppressing Manager
      delivery ONLY on a high-confidence `launch_only_ack` verdict while keeping the original
      message in Talk and Message Log, and fail-safe forwarding the full message promptly on
      mixed content, uncertainty, timeout, or any error.
"""
from __future__ import annotations

import asyncio
import concurrent.futures
import inspect
import json
import os
import re
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Awaitable, Callable, Dict, Mapping, Optional, Sequence, Tuple, Union

SERVICE_NAME = "flash_summarizer"
INCLUDE_IN_TEAM_STATUS = False  # D10: standalone internal service, never listed in Team Status

MAX_PHRASE_CHARS = 32
MAX_SENTENCE_CHARS = 160
MAX_ASSIGNMENT_CHARS = 120
MAX_JOB_LABEL_CHARS = 90
DEFAULT_SUMMARY_TIMEOUT_S = 15.0
MAX_LAUNCH_ACK_TIMEOUT_S = 3.0  # OQ-7 / checklist-1.md: strict <= 3s fail-safe forward bound

_REMINDER_RE = re.compile(r"\s*<system-reminder>.*?</system-reminder>\s*", re.DOTALL)
_CODE_FENCE_RE = re.compile(r"^```(?:json)?\s*|\s*```$", re.IGNORECASE | re.MULTILINE)
_XML_TAG_RE = re.compile(r"</?[A-Za-z_][A-Za-z0-9_.-]*(?:\s[^<>]*)?>")
_MD_PREFIX_RE = re.compile(r"^(?:#+\s*|[-*+]\s+|\d+[.)]\s+|>\s+)+")
_JSON_OBJECT_RE = re.compile(r"\{[\s\S]*\}")

# Step-1 deterministic urgent blocker / question / failure cues (`OQ-7`, verified on `nature` seq 173).
_URGENT_STEP1_RE = re.compile(
    r"(\?|？|"
    r"\b(?:block(?:ed|er|ing)?|need(?:s)?\s+your(?:\s+\w+)?\s*(?:decision|input|approval|answer|help)?|"
    r"awaiting\s+your\s+(?:decision|approval|input)|"
    r"cannot\s+proceed|can't\s+proceed|unable\s+to\s+(?:proceed|continue|run|start)|"
    r"permission\s+(?:denied|required)|access\s+denied|"
    r"fatal\s+error|failed\s+to\s+(?:start|launch|run)|missing\s+(?:weights|checkpoint|credentials|token|key|file)|"
    r"stuck\s+on)\b|"
    r"(?:阻塞|卡住|无法继续|无法运行|权限被拒|权限不足|需要您的?决定|需要你决定|缺少权重|启动失败))",
    re.IGNORECASE,
)

SUMMARY_SYSTEM_PROMPT = (
    "You are a stateless background summarizer. Do not call tools. "
    "Summarize the task or message in the same language as the input and reply with ONLY a JSON object:\n"
    '{"phrase": "<short verb+object card label, at most 32 characters>", '
    '"sentence": "<one concise full-sentence summary, at most 160 characters>"}'
)

ASSIGNMENT_SYSTEM_PROMPT = (
    "You are a stateless background summarizer. Do not call tools. "
    "Summarize the assigned task instruction into ONE concise, scannable task summary line "
    "(at most 90 characters) in the same language as the input. Focus on the concrete goal/action, "
    "omitting greetings, boilerplate, and markdown formatting. Reply with ONLY a JSON object:\n"
    '{"line": "<concise one-line task summary, at most 90 characters>"}'
)

JOB_SYSTEM_PROMPT = (
    "You are a stateless background summarizer. Do not call tools. "
    "Summarize the shell command of a background job into ONE concise, human-readable label "
    "(at most 72 characters) describing what the job actually runs (e.g., 'Run pytest on runtime suite', "
    "'Train LoRA stage-2 on GPU 0-3'), omitting boilerplate env vars, cd, nohup, and redirections. "
    "Reply with ONLY a JSON object:\n"
    '{"label": "<concise job label, at most 72 characters>"}'
)

LAUNCH_ACK_SYSTEM_PROMPT = (
    "You are a stateless classifier checking a worker reply from a turn that just started a background job. "
    "Determine whether the reply ONLY acknowledges launching the background job and waiting for it to finish, "
    "or whether it ALSO includes any question, blocker, error, warning, caveat, interim finding, or other substantive update.\n"
    "Reply with ONLY a JSON object:\n"
    '{"classification": "launch_only_ack" | "mixed" | "blocker_or_question" | "substantive", '
    '"confidence": "high" | "low", "reason": "<short reason>"}\n'
    "If there is any doubt, caveat, partial result, or mixed topic, do NOT output launch_only_ack."
)

FlashCompletionFn = Callable[[str, str, float], Union[str, Awaitable[str]]]


@dataclass(frozen=True)
class SummaryResult:
    """Validated `{phrase (<=32 chars), sentence (<=160 chars)}` summary (`D10`, `contracts §3.7`)."""

    phrase: str
    sentence: str
    source: str = "flash"  # "flash" | "fallback"
    at: float = 0.0

    def to_dict(self) -> Dict[str, Any]:
        return {
            "phrase": self.phrase,
            "sentence": self.sentence,
            "source": self.source,
            "at": self.at,
        }


@dataclass(frozen=True)
class LaunchAckDecision:
    """Outcome of the `OQ-7` 2-step open-job launch-only acknowledgement check."""

    suppress_manager_delivery: bool
    urgent: bool = False
    classification: str = "forward"  # "launch_only_ack" | "mixed" | "blocker_or_question" | "substantive" | "not_candidate" | "fallback_forward"
    step: int = 1  # 1 (deterministic gate) or 2 (stateless Flash check)
    reason: str = ""
    keep_in_talk_and_log: bool = True  # OQ-7 invariant: Talk and Message Log ALWAYS keep original messages

    def to_dict(self) -> Dict[str, Any]:
        return {
            "suppress_manager_delivery": self.suppress_manager_delivery,
            "urgent": self.urgent,
            "classification": self.classification,
            "step": self.step,
            "reason": self.reason,
            "keep_in_talk_and_log": self.keep_in_talk_and_log,
        }


# --------------------------------------------------------------------------- Text normalization & fallback


def _clean_input_lines(text: str) -> List[str]:
    without_rem = _REMINDER_RE.sub("\n", text or "")
    lines: List[str] = []
    in_fence = False
    for raw_line in without_rem.splitlines():
        s = raw_line.strip()
        if s.startswith(("```", "~~~")):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        s = _XML_TAG_RE.sub(" ", s)
        s = _MD_PREFIX_RE.sub("", s)
        s = re.sub(r"`([^`]+)`", r"\1", s)
        s = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", s)
        s = " ".join(s.split())
        if s:
            lines.append(s)
    return lines


def clamp_chars(text: str, limit: int) -> str:
    """Normalize whitespace to a single line and clamp cleanly to `<= limit` visible characters."""
    if limit <= 0:
        return ""
    single = " ".join((text or "").split()).strip()
    if len(single) <= limit:
        return single
    if limit <= 1:
        return single[:limit]
    window = single[: limit - 1]
    if " " in window:
        word_cut = window.rsplit(" ", 1)[0].rstrip(" ,;:-—·.")
        if len(word_cut) >= max(4, limit // 2):
            return word_cut + "…"
    return window.rstrip(" ,;:-—·.") + "…"


def _meaningful_text(value: str) -> bool:
    """Reject empty, 1-char, or punctuation-only LLM glitches (e.g. '只', '3') found in v1 monitor runs."""
    s = " ".join((value or "").split()).strip()
    if len(s) < 2:
        return False
    alnum_count = sum(1 for ch in s if ch.isalnum())
    return alnum_count >= 2


def deterministic_summary(
    text: str,
    *,
    fallback_title: str = "",
    now: Optional[float] = None,
) -> SummaryResult:
    """Deterministic zero-LLM `{phrase <= 32, sentence <= 160}` fallback (`D10`)."""
    ts = float(time.time() if now is None else now)
    title_clean = " ".join(_XML_TAG_RE.sub(" ", fallback_title or "").split()).strip()
    lines = _clean_input_lines(text)

    first_line = title_clean or (lines[0] if lines else "Task update")
    # Split first clause for phrase if long
    clause = re.split(r"(?:[.!?;。！？；]|\s+—\s+|\s+-\s+)", first_line, maxsplit=1)[0].strip() or first_line
    phrase = clamp_chars(clause, MAX_PHRASE_CHARS)
    if not phrase:
        phrase = "Task update"

    if lines:
        joined = " ".join(lines[:3])
        if title_clean and not joined.lower().startswith(title_clean.lower()):
            joined = f"{title_clean}: {joined}"
        sentence = clamp_chars(joined, MAX_SENTENCE_CHARS)
    elif title_clean:
        sentence = clamp_chars(title_clean, MAX_SENTENCE_CHARS)
    else:
        sentence = phrase

    return SummaryResult(
        phrase=phrase,
        sentence=sentence or phrase,
        source="fallback",
        at=ts,
    )


def _extract_json_dict(raw: str) -> Optional[Dict[str, Any]]:
    cleaned = _CODE_FENCE_RE.sub("", (raw or "").strip()).strip()
    if not cleaned:
        return None
    for candidate in (cleaned,):
        try:
            obj = json.loads(candidate)
            if isinstance(obj, dict):
                return obj
        except ValueError:
            pass
    m = _JSON_OBJECT_RE.search(cleaned)
    if m:
        try:
            obj = json.loads(m.group(0))
            if isinstance(obj, dict):
                return obj
        except ValueError:
            return None
    return None


def parse_summary_response(
    raw_response: str,
    *,
    original_text: str = "",
    fallback_title: str = "",
    now: Optional[float] = None,
) -> SummaryResult:
    """Validate and clamp Flash summarizer JSON; falls back deterministically on malformed output."""
    ts = float(time.time() if now is None else now)
    fallback = deterministic_summary(original_text, fallback_title=fallback_title, now=ts)
    parsed = _extract_json_dict(raw_response)
    if not parsed:
        return fallback

    raw_phrase = str(parsed.get("phrase") or "").strip()
    raw_sentence = str(parsed.get("sentence") or "").strip()

    phrase = clamp_chars(raw_phrase, MAX_PHRASE_CHARS) if _meaningful_text(raw_phrase) else ""
    sentence = clamp_chars(raw_sentence, MAX_SENTENCE_CHARS) if _meaningful_text(raw_sentence) else ""

    if not phrase and not sentence:
        return fallback
    return SummaryResult(
        phrase=phrase or fallback.phrase,
        sentence=sentence or fallback.sentence,
        source="flash",
        at=ts,
    )


def deterministic_assignment_line(text: str) -> str:
    lines = _clean_input_lines(text)
    if not lines:
        return ""
    return clamp_chars(lines[0], MAX_ASSIGNMENT_CHARS)


def parse_assignment_response(raw_response: str, *, original_text: str = "") -> str:
    """Validate and clamp a one-line assignment summary; falls back deterministically on malformed output."""
    fallback = deterministic_assignment_line(original_text)
    parsed = _extract_json_dict(raw_response)
    if not parsed:
        return fallback
    raw_line = str(parsed.get("line") or parsed.get("summary") or parsed.get("sentence") or "").strip()
    if not _meaningful_text(raw_line):
        return fallback
    return clamp_chars(raw_line, MAX_ASSIGNMENT_CHARS)


def deterministic_job_label(command: str, *, fallback_label: str = "") -> str:
    base = " ".join((fallback_label or "").split()).strip()
    if base and not base.startswith("job-"):
        return clamp_chars(base, MAX_JOB_LABEL_CHARS)
    cmd = " ".join((command or "").split()).strip()
    return clamp_chars(cmd or base or "Background job", MAX_JOB_LABEL_CHARS)


def parse_job_label_response(
    raw_response: str,
    *,
    command: str = "",
    fallback_label: str = "",
) -> str:
    """Validate and clamp a concise background job label; falls back deterministically on malformed output."""
    fallback = deterministic_job_label(command, fallback_label=fallback_label)
    parsed = _extract_json_dict(raw_response)
    if not parsed:
        return fallback
    raw_label = str(parsed.get("label") or parsed.get("phrase") or parsed.get("summary") or "").strip()
    if not _meaningful_text(raw_label):
        return fallback
    return clamp_chars(raw_label, MAX_JOB_LABEL_CHARS)


# --------------------------------------------------------------------------- Stateless HTTP Flash transport


def build_http_flash_client(
    *,
    base_url: str,
    api_key: str,
    model: str,
    protocol: str = "openai",  # "openai" | "anthropic"
    extra_headers: Optional[Mapping[str, str]] = None,
    proxy_url: str = "",
) -> FlashCompletionFn:
    """Build a zero-dependency, tool-free stateless HTTP Flash completion callable."""
    clean_base = base_url.rstrip("/")
    proto = (protocol or "openai").strip().lower()
    headers_extra = dict(extra_headers or {})
    clean_proxy = (proxy_url or "").strip()
    opener = (
        urllib.request.build_opener(urllib.request.ProxyHandler({"http": clean_proxy, "https": clean_proxy}))
        if clean_proxy
        else urllib.request.build_opener()
    )

    def _call(system_prompt: str, user_prompt: str, timeout_s: float) -> str:
        eff_timeout = max(0.1, float(timeout_s))
        if proto == "anthropic":
            url = clean_base if clean_base.endswith("/messages") else (
                f"{clean_base}/messages" if clean_base.endswith("/v1") else f"{clean_base}/v1/messages"
            )
            payload = {
                "model": model,
                "max_tokens": 512,
                "temperature": 0,
                "system": system_prompt,
                "messages": [{"role": "user", "content": user_prompt}],
            }
            headers = {
                "Content-Type": "application/json",
                "User-Agent": "claude-cli/2.1",
                "anthropic-version": "2023-06-01",
                "x-api-key": api_key,
                "Authorization": f"Bearer {api_key}",
                **headers_extra,
            }
        else:
            url = clean_base if clean_base.endswith("/chat/completions") else (
                f"{clean_base}/chat/completions" if clean_base.endswith("/v1") else f"{clean_base}/v1/chat/completions"
            )
            payload = {
                "model": model,
                "max_tokens": 512,
                "temperature": 0,
                "messages": [
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_prompt},
                ],
            }
            headers = {
                "Content-Type": "application/json",
                "User-Agent": "claude-cli/2.1",
                "Authorization": f"Bearer {api_key}",
                **headers_extra,
            }

        req = urllib.request.Request(
            url,
            data=json.dumps(payload).encode("utf-8"),
            headers=headers,
            method="POST",
        )
        with opener.open(req, timeout=eff_timeout) as resp:
            body = json.loads(resp.read().decode("utf-8", errors="replace"))

        if proto == "anthropic":
            blocks = body.get("content") or []
            if isinstance(blocks, list):
                return "".join(
                    str(b.get("text") or "")
                    for b in blocks
                    if isinstance(b, dict) and b.get("type") == "text"
                ).strip()
            return ""

        choices = body.get("choices") or []
        if isinstance(choices, list) and choices:
            msg = choices[0].get("message") if isinstance(choices[0], dict) else None
            if isinstance(msg, dict):
                return str(msg.get("content") or "").strip()
        return ""

    return _call


def _lookup_env_secret(
    key_name: str,
    local_env: Optional[Mapping[str, Any]] = None,
    settings: Optional[Mapping[str, Any]] = None,
) -> str:
    if not key_name:
        return ""
    if isinstance(local_env, Mapping):
        val = local_env.get(key_name)
        if isinstance(val, str) and val.strip():
            return os.path.expandvars(val).strip()
    env_val = os.environ.get(key_name, "").strip()
    if env_val:
        return env_val
    models_cfg = (settings or {}).get("models")
    if isinstance(models_cfg, Mapping):
        for entry in models_cfg.values():
            if isinstance(entry, Mapping) and isinstance(entry.get("env"), Mapping):
                val = entry["env"].get(key_name)
                if isinstance(val, str) and val.strip():
                    expanded = os.path.expandvars(val).strip()
                    if expanded and not expanded.startswith("$"):
                        return expanded
    return ""


def _resolve_naming_model_endpoint(
    backend: str,
    model: str,
    settings: Optional[Mapping[str, Any]] = None,
) -> Optional[Tuple[str, str, str, str]]:
    """Resolve `(base_url, api_key, protocol, model_id)` from local harness CLI settings."""
    b = (backend or "").strip().lower()
    m = (model or "").strip()
    if not b or not m:
        return None
    home = Path.home()

    if b == "qwen":
        qwen_path = home / ".qwen" / "settings.json"
        if not qwen_path.is_file():
            return None
        try:
            data = json.loads(qwen_path.read_text(encoding="utf-8", errors="replace"))
        except (OSError, ValueError):
            return None
        if not isinstance(data, Mapping):
            return None
        qwen_env = data.get("env") if isinstance(data.get("env"), Mapping) else {}
        providers = data.get("modelProviders") if isinstance(data.get("modelProviders"), Mapping) else {}
        # Prefer exact match across protocols, then case-insensitive / suffix match.
        candidates: list[Tuple[int, str, Mapping[str, Any]]] = []
        m_low = m.lower()
        for proto_name in ("anthropic", "openai"):
            items = providers.get(proto_name)
            if not isinstance(items, list):
                continue
            for item in items:
                if not isinstance(item, Mapping):
                    continue
                item_id = str(item.get("id") or "").strip()
                if not item_id:
                    continue
                if item_id == m:
                    candidates.append((0, proto_name, item))
                elif item_id.lower() == m_low:
                    candidates.append((1, proto_name, item))
                elif item_id.lower().endswith("/" + m_low) or m_low.endswith("/" + item_id.lower()):
                    candidates.append((2, proto_name, item))
        candidates.sort(key=lambda x: x[0])
        for _, proto_name, item in candidates:
            base_url = str(item.get("baseUrl") or item.get("base_url") or "").strip()
            api_key = os.path.expandvars(str(item.get("apiKey") or item.get("api_key") or "")).strip()
            if not api_key or api_key.startswith("$"):
                env_key = str(item.get("envKey") or item.get("env_key") or "").strip()
                api_key = _lookup_env_secret(env_key, qwen_env, settings)
            if base_url and api_key and not api_key.startswith("$"):
                return base_url, api_key, proto_name, str(item.get("id") or m).strip()
        return None

    if b == "claude":
        claude_path = home / ".claude" / "settings.json"
        claude_env: Mapping[str, Any] = {}
        if claude_path.is_file():
            try:
                data = json.loads(claude_path.read_text(encoding="utf-8", errors="replace"))
                if isinstance(data, Mapping) and isinstance(data.get("env"), Mapping):
                    claude_env = data["env"]
            except (OSError, ValueError):
                claude_env = {}
        base_url = (
            _lookup_env_secret("ANTHROPIC_BASE_URL", claude_env, settings)
            or "https://api.anthropic.com"
        )
        api_key = (
            _lookup_env_secret("ANTHROPIC_AUTH_TOKEN", claude_env, settings)
            or _lookup_env_secret("ANTHROPIC_API_KEY", claude_env, settings)
        )
        if base_url and api_key and not api_key.startswith("$"):
            return base_url, api_key, "anthropic", m
        return None

    if b == "codex":
        base_url = "https://api.openai.com/v1"
        env_key = "OPENAI_API_KEY"
        codex_cfg = home / ".codex" / "config.toml"
        if codex_cfg.is_file():
            try:
                import tomllib
                parsed = tomllib.loads(codex_cfg.read_text(encoding="utf-8", errors="replace"))
                if isinstance(parsed, Mapping):
                    prov_name = str(parsed.get("model_provider") or "").strip()
                    provs = parsed.get("model_providers")
                    if prov_name and isinstance(provs, Mapping) and isinstance(provs.get(prov_name), Mapping):
                        p = provs[prov_name]
                        if p.get("base_url"):
                            base_url = str(p["base_url"]).strip()
                        if p.get("env_key"):
                            env_key = str(p["env_key"]).strip()
            except Exception:
                pass
        api_key = _lookup_env_secret(env_key, None, settings)
        if base_url and api_key and not api_key.startswith("$"):
            return base_url, api_key, "openai", m
        return None

    return None


def resolve_flash_client_from_settings(
    settings: Optional[Mapping[str, Any]] = None,
) -> Optional[FlashCompletionFn]:
    """Resolve a stateless HTTP Flash endpoint from `settings['summarizer']`, `ORCH_FLASH_*` env vars,
    or `settings['naming_model']` (via local CLI provider configs).
    Returns `None` when the auxiliary naming/summarizer model is explicitly disabled (`none`, `disabled`, or empty)."""
    naming = (settings or {}).get("naming_model")
    n_backend = ""
    n_model = ""
    if isinstance(naming, Mapping):
        n_backend = str(naming.get("backend") or "").strip().lower()
        n_model = str(naming.get("model") or "").strip()
        if n_backend in ("none", "disabled", "") or not n_model:
            return None
    elif naming is None and settings is not None:
        # When naming_model is omitted from settings, fall back to Orch's default auxiliary naming model.
        n_backend = "qwen"
        n_model = "deepseek-v4.1-flash"

    cfg = (settings or {}).get("summarizer")
    cfg_map = cfg if isinstance(cfg, Mapping) else {}
    if cfg_map.get("enabled") is False:
        return None
    if "backend" in cfg_map and str(cfg_map.get("backend") or "").strip().lower() in ("none", "disabled", ""):
        return None
    if "model" in cfg_map and not str(cfg_map.get("model") or "").strip():
        return None

    base_url = str(cfg_map.get("base_url") or os.environ.get("ORCH_FLASH_BASE_URL") or "").strip()
    api_key = os.path.expandvars(str(cfg_map.get("api_key") or os.environ.get("ORCH_FLASH_API_KEY") or "")).strip()
    model = str(cfg_map.get("model") or os.environ.get("ORCH_FLASH_MODEL") or n_model or "deepseek-v4.1-flash").strip()
    protocol = str(cfg_map.get("protocol") or os.environ.get("ORCH_FLASH_PROTOCOL") or "openai").strip()

    proxy_url = (
        _lookup_env_secret("HTTPS_PROXY", None, settings)
        or _lookup_env_secret("https_proxy", None, settings)
        or _lookup_env_secret("HTTP_PROXY", None, settings)
        or _lookup_env_secret("http_proxy", None, settings)
    )

    if base_url and api_key and not api_key.startswith("$"):
        return build_http_flash_client(
            base_url=base_url,
            api_key=api_key,
            model=model,
            protocol=protocol,
            proxy_url=proxy_url,
        )

    if n_backend and n_model:
        chain_specs: list[Tuple[str, str, bool]] = [(n_backend, n_model, False)]
        raw_backups = naming.get("backups") if isinstance(naming, Mapping) else None
        if isinstance(raw_backups, list):
            for item in raw_backups:
                if not isinstance(item, Mapping):
                    continue
                bb = str(item.get("backend") or "").strip().lower()
                bm = str(item.get("model") or "").strip()
                if bb and bb not in ("none", "disabled") and bm:
                    chain_specs.append((bb, bm, True))

        resolved_clients: list[Tuple[str, FlashCompletionFn, bool]] = []
        for cand_backend, cand_model, is_backup in chain_specs:
            resolved = _resolve_naming_model_endpoint(cand_backend, cand_model, settings)
            if resolved is not None:
                r_base, r_key, r_proto, r_model = resolved
                resolved_clients.append((
                    r_model,
                    build_http_flash_client(
                        base_url=r_base,
                        api_key=r_key,
                        model=r_model,
                        protocol=r_proto,
                        proxy_url=proxy_url,
                    ),
                    is_backup,
                ))

        if len(resolved_clients) == 1 and not resolved_clients[0][2]:
            return resolved_clients[0][1]
        if resolved_clients:
            def _failover_call(system_prompt: str, user_prompt: str, timeout_s: float) -> str:
                last_exc: Optional[Exception] = None
                for _, client_fn, _ in resolved_clients:
                    try:
                        out = client_fn(system_prompt, user_prompt, timeout_s)
                        if isinstance(out, str) and out.strip():
                            return out
                    except Exception as exc:  # noqa: BLE001
                        last_exc = exc
                if last_exc is not None:
                    raise last_exc
                return ""
            return _failover_call
    return None


# --------------------------------------------------------------------------- OQ-7 Two-Step Launch-Ack Logic


def is_step1_launch_ack_candidate(
    reply_text: str,
    *,
    turn_started_job: bool,
    called_ask: bool = False,
    turn_failed: bool = False,
    is_direct_user_talk: bool = False,
) -> Tuple[bool, LaunchAckDecision]:
    """Execute `OQ-7` Step 1 deterministic Controller eligibility check.

    Returns `(is_candidate_for_step2, immediate_decision_if_not_candidate)`.
    Key invariant (`OQ-7`, `nature` seq 173):
      - ONLY turns where `turn_started_job is True` are ever eligible for suppression.
      - An open job from an earlier turn, a short reply, or missing keywords NEVER makes a turn
        a candidate for suppression.
      - Clear questions (`ask()` or `?`/`？`), blockers, and failures forward immediately (`urgent=True`).
    """
    if is_direct_user_talk:
        return False, LaunchAckDecision(
            suppress_manager_delivery=False,
            urgent=True,
            classification="not_candidate",
            step=1,
            reason="Direct user Talk exchange stays on OQ-4 Talk route.",
        )

    if turn_failed:
        return False, LaunchAckDecision(
            suppress_manager_delivery=False,
            urgent=True,
            classification="blocker_or_question",
            step=1,
            reason="Turn reported failure; forward immediately.",
        )

    if called_ask:
        return False, LaunchAckDecision(
            suppress_manager_delivery=False,
            urgent=True,
            classification="blocker_or_question",
            step=1,
            reason="Turn invoked ask(); forward question immediately.",
        )

    cleaned = _REMINDER_RE.sub("\n", reply_text or "").strip()
    urgent_match = bool(_URGENT_STEP1_RE.search(cleaned))

    if not turn_started_job:
        return False, LaunchAckDecision(
            suppress_manager_delivery=False,
            urgent=urgent_match,
            classification="blocker_or_question" if urgent_match else "not_candidate",
            step=1,
            reason="Turn did not emit JobStarted; open jobs alone never justify suppression (OQ-7).",
        )

    if not cleaned:
        # Empty text after starting a background job carries nothing to suppress/forward; fail-safe check:
        return True, LaunchAckDecision(
            suppress_manager_delivery=False,
            urgent=False,
            classification="not_candidate",
            step=1,
            reason="Candidate empty launch turn.",
        )

    if urgent_match:
        return False, LaunchAckDecision(
            suppress_manager_delivery=False,
            urgent=True,
            classification="blocker_or_question",
            step=1,
            reason="Candidate turn contains an explicit question, blocker, or failure cue; forward immediately.",
        )

    return True, LaunchAckDecision(
        suppress_manager_delivery=False,
        urgent=False,
        classification="candidate",
        step=1,
        reason="Turn started a background job with no deterministic urgent signal; eligible for Step-2 Flash check.",
    )


def parse_launch_ack_response(raw_response: str) -> LaunchAckDecision:
    """Parse Step-2 Flash classification JSON; any ambiguity or malformed output fails safe to forward."""
    parsed = _extract_json_dict(raw_response)
    if not parsed:
        return LaunchAckDecision(
            suppress_manager_delivery=False,
            urgent=False,
            classification="fallback_forward",
            step=2,
            reason="Invalid or non-JSON Flash classifier output; fail-safe forwarding original reply.",
        )

    cls = str(parsed.get("classification") or "").strip().lower()
    conf = str(parsed.get("confidence") or "").strip().lower()
    why = " ".join(str(parsed.get("reason") or "").split())[:200]

    if cls == "launch_only_ack" and conf in ("high", "certain", "confirmed"):
        return LaunchAckDecision(
            suppress_manager_delivery=True,
            urgent=False,
            classification="launch_only_ack",
            step=2,
            reason=why or "Confirmed launch-and-wait-only acknowledgement.",
        )

    if cls == "blocker_or_question":
        return LaunchAckDecision(
            suppress_manager_delivery=False,
            urgent=True,
            classification="blocker_or_question",
            step=2,
            reason=why or "Flash detected blocker or question; forwarding immediately.",
        )

    if cls in ("mixed", "substantive"):
        return LaunchAckDecision(
            suppress_manager_delivery=False,
            urgent=False,
            classification=cls,
            step=2,
            reason=why or f"Flash classified reply as {cls}; forwarding full message.",
        )

    return LaunchAckDecision(
        suppress_manager_delivery=False,
        urgent=False,
        classification="fallback_forward",
        step=2,
        reason=why or f"Uncertain Flash verdict ({cls!r}, confidence={conf!r}); fail-safe forwarding.",
    )


# --------------------------------------------------------------------------- Standalone Async Flash Service


class FlashSummarizerService:
    """Stateless async background Flash service for `{phrase, sentence}` summaries & `OQ-7` checks (`D10`).

    - Never creates an `Agent`, never uses `Monitor`, and sets `include_in_team_status = False`.
    - Coalesces rapid `summarize` requests sharing the same `key` (e.g. `agent_id`) via generation
      fences so out-of-order network completions never overwrite newer summaries.
    - Enforces `<= 3.0s` strict timeout on `OQ-7` Step-2 launch-ack classification with guaranteed
      fail-safe forward on timeout, exception, mixed content, or uncertainty.
    """

    include_in_team_status: bool = INCLUDE_IN_TEAM_STATUS

    def __init__(
        self,
        completion_fn: Optional[FlashCompletionFn] = None,
        *,
        settings: Optional[Mapping[str, Any]] = None,
        max_workers: int = 4,
        summary_timeout_s: float = DEFAULT_SUMMARY_TIMEOUT_S,
        launch_ack_timeout_s: float = MAX_LAUNCH_ACK_TIMEOUT_S,
    ) -> None:
        self._completion_fn = completion_fn or resolve_flash_client_from_settings(settings)
        self.summary_timeout_s = max(0.1, float(summary_timeout_s))
        self.launch_ack_timeout_s = min(MAX_LAUNCH_ACK_TIMEOUT_S, max(0.05, float(launch_ack_timeout_s)))
        self._executor = concurrent.futures.ThreadPoolExecutor(
            max_workers=max(1, int(max_workers)),
            thread_name_prefix="orch-flash",
        )
        self._gen_lock = threading.Lock()
        self._generations: Dict[str, int] = {}
        self._latest_summaries: Dict[str, SummaryResult] = {}
        self._inflight: int = 0
        self._last_active_at: float = 0.0
        self._ok_count: int = 0
        self._error_count: int = 0
        self._last_ok_at: float = 0.0
        self._last_error: str = ""
        self._closed = False

    @property
    def is_configured(self) -> bool:
        return self._completion_fn is not None and not self._closed

    def status(self) -> Dict[str, Any]:
        with self._gen_lock:
            inflight = self._inflight
            last_at = self._last_active_at
            ok_count = self._ok_count
            error_count = self._error_count
            last_ok_at = self._last_ok_at
            last_error = self._last_error
        return {
            "active": inflight > 0,
            "inflight": inflight,
            "configured": self.is_configured,
            "last_active_at": last_at,
            "ok_count": ok_count,
            "error_count": error_count,
            "last_ok_at": last_ok_at,
            "last_error": last_error,
        }

    def _begin_call(self) -> None:
        with self._gen_lock:
            self._inflight += 1
            self._last_active_at = time.time()

    def _end_call(self) -> None:
        with self._gen_lock:
            self._inflight = max(0, self._inflight - 1)
            self._last_active_at = time.time()

    def _record_ok(self) -> None:
        with self._gen_lock:
            self._ok_count += 1
            self._last_ok_at = time.time()
            self._last_error = ""

    def _record_error(self, err: Any) -> None:
        msg = str(err or "unknown error").strip()
        if len(msg) > 160:
            msg = msg[:157] + "..."
        with self._gen_lock:
            self._error_count += 1
            self._last_error = msg

    def reconfigure(self, settings: Optional[Mapping[str, Any]]) -> None:
        """Hot-reload the Flash client when `settings['naming_model']` changes at runtime."""
        self._completion_fn = resolve_flash_client_from_settings(settings)
        with self._gen_lock:
            self._last_error = ""

    def next_generation(self, key: str) -> int:
        if not key:
            return 0
        with self._gen_lock:
            gen = self._generations.get(key, 0) + 1
            self._generations[key] = gen
            return gen

    def is_current_generation(self, key: str, generation: int) -> bool:
        if not key:
            return True
        with self._gen_lock:
            return self._generations.get(key, 0) == generation

    def latest_summary(self, key: str) -> Optional[SummaryResult]:
        with self._gen_lock:
            return self._latest_summaries.get(key)

    async def _invoke_flash(self, system_prompt: str, user_prompt: str, timeout_s: float) -> str:
        if self._closed or self._completion_fn is None:
            raise RuntimeError("Flash completion provider is not configured or service is closed.")
        fn = self._completion_fn
        loop = asyncio.get_running_loop()
        self._begin_call()
        try:
            if inspect.iscoroutinefunction(fn):
                return await asyncio.wait_for(fn(system_prompt, user_prompt, timeout_s), timeout=timeout_s)

            def _run_sync() -> Any:
                return fn(system_prompt, user_prompt, timeout_s)

            result = await asyncio.wait_for(loop.run_in_executor(self._executor, _run_sync), timeout=timeout_s)
            if inspect.isawaitable(result):
                return await asyncio.wait_for(result, timeout=timeout_s)
            return str(result or "")
        finally:
            self._end_call()

    async def summarize(
        self,
        text: str,
        *,
        key: str = "",
        fallback_title: str = "",
        timeout_s: Optional[float] = None,
        on_result: Optional[Callable[[SummaryResult], None]] = None,
    ) -> SummaryResult:
        """Asynchronously generate `{phrase <= 32, sentence <= 160}` with deterministic fallback (`D10`)."""
        gen = self.next_generation(key)
        immediate_fallback = deterministic_summary(text, fallback_title=fallback_title)
        if key:
            with self._gen_lock:
                if key not in self._latest_summaries:
                    self._latest_summaries[key] = immediate_fallback

        eff_timeout = max(0.05, float(self.summary_timeout_s if timeout_s is None else timeout_s))
        cleaned_prompt = _REMINDER_RE.sub("\n", text or "").strip()[:6000]

        if not cleaned_prompt or self._completion_fn is None or self._closed:
            result = immediate_fallback
        else:
            try:
                raw = await self._invoke_flash(SUMMARY_SYSTEM_PROMPT, cleaned_prompt, eff_timeout)
                result = parse_summary_response(
                    raw,
                    original_text=text,
                    fallback_title=fallback_title,
                )
            except Exception:  # noqa: BLE001
                result = deterministic_summary(text, fallback_title=fallback_title)

        if self.is_current_generation(key, gen):
            if key:
                with self._gen_lock:
                    self._latest_summaries[key] = result
            if on_result is not None:
                try:
                    on_result(result)
                except Exception:  # noqa: BLE001
                    pass
        elif key:
            existing = self.latest_summary(key)
            if existing is not None:
                return existing
        return result

    def summarize_in_background(
        self,
        text: str,
        *,
        key: str = "",
        fallback_title: str = "",
        timeout_s: Optional[float] = None,
        on_result: Optional[Callable[[SummaryResult], None]] = None,
    ) -> Tuple[SummaryResult, concurrent.futures.Future[SummaryResult]]:
        """Non-blocking fire-and-forget dispatch returning `(immediate_t0_fallback, future)` (`D10`)."""
        gen = self.next_generation(key)
        immediate = deterministic_summary(text, fallback_title=fallback_title)
        if key:
            with self._gen_lock:
                self._latest_summaries[key] = immediate

        eff_timeout = max(0.05, float(self.summary_timeout_s if timeout_s is None else timeout_s))
        cleaned_prompt = _REMINDER_RE.sub("\n", text or "").strip()[:6000]

        def _worker() -> SummaryResult:
            if not cleaned_prompt or self._completion_fn is None or self._closed:
                res = immediate
            else:
                self._begin_call()
                try:
                    out = self._completion_fn(SUMMARY_SYSTEM_PROMPT, cleaned_prompt, eff_timeout)
                    if inspect.isawaitable(out):
                        out = asyncio.run(asyncio.wait_for(out, timeout=eff_timeout))  # type: ignore[arg-type]
                    res = parse_summary_response(
                        str(out or ""),
                        original_text=text,
                        fallback_title=fallback_title,
                    )
                except Exception:  # noqa: BLE001
                    res = deterministic_summary(text, fallback_title=fallback_title)
                finally:
                    self._end_call()

            if self.is_current_generation(key, gen):
                if key:
                    with self._gen_lock:
                        self._latest_summaries[key] = res
                if on_result is not None:
                    try:
                        on_result(res)
                    except Exception:  # noqa: BLE001
                        pass
            return res

        fut = self._executor.submit(_worker)
        return immediate, fut

    def summarize_assignment_in_background(
        self,
        text: str,
        *,
        key: str = "",
        timeout_s: Optional[float] = None,
        on_result: Optional[Callable[[str], None]] = None,
    ) -> Tuple[str, concurrent.futures.Future[str]]:
        """Non-blocking background summarization of an agent's assignment instruction into one concise line."""
        gen = self.next_generation(key)
        immediate = deterministic_assignment_line(text)
        eff_timeout = max(0.05, float(self.summary_timeout_s if timeout_s is None else timeout_s))
        cleaned_prompt = _REMINDER_RE.sub("\n", text or "").strip()[:4000]

        def _worker() -> str:
            fn = self._completion_fn
            if not cleaned_prompt or fn is None or self._closed:
                line = immediate
            else:
                self._begin_call()
                try:
                    out = fn(ASSIGNMENT_SYSTEM_PROMPT, cleaned_prompt, eff_timeout)
                    if inspect.isawaitable(out):
                        out = asyncio.run(asyncio.wait_for(out, timeout=eff_timeout))  # type: ignore[arg-type]
                    raw_str = str(out or "").strip()
                    if not raw_str:
                        self._record_error("empty response")
                        line = immediate
                    else:
                        line = parse_assignment_response(raw_str, original_text=text)
                        self._record_ok()
                except Exception as exc:  # noqa: BLE001
                    self._record_error(f"{type(exc).__name__}: {exc}")
                    line = immediate
                finally:
                    self._end_call()

            if line and self.is_current_generation(key, gen) and on_result is not None:
                try:
                    on_result(line)
                except Exception:  # noqa: BLE001
                    pass
            return line

        fut = self._executor.submit(_worker)
        return immediate, fut

    def summarize_job_in_background(
        self,
        command: str,
        *,
        key: str = "",
        fallback_label: str = "",
        timeout_s: Optional[float] = None,
        on_result: Optional[Callable[[str], None]] = None,
    ) -> Tuple[str, concurrent.futures.Future[str]]:
        """Non-blocking background summarization of a background job's shell command into a concise label."""
        gen = self.next_generation(key)
        immediate = deterministic_job_label(command, fallback_label=fallback_label)
        eff_timeout = max(0.05, float(self.summary_timeout_s if timeout_s is None else timeout_s))
        cleaned_cmd = (command or "").strip()[:2000]

        def _worker() -> str:
            fn = self._completion_fn
            if not cleaned_cmd or fn is None or self._closed:
                label = immediate
            else:
                self._begin_call()
                try:
                    out = fn(JOB_SYSTEM_PROMPT, cleaned_cmd, eff_timeout)
                    if inspect.isawaitable(out):
                        out = asyncio.run(asyncio.wait_for(out, timeout=eff_timeout))  # type: ignore[arg-type]
                    raw_str = str(out or "").strip()
                    if not raw_str:
                        self._record_error("empty response")
                        label = immediate
                    else:
                        label = parse_job_label_response(
                            raw_str,
                            command=command,
                            fallback_label=fallback_label,
                        )
                        self._record_ok()
                except Exception as exc:  # noqa: BLE001
                    self._record_error(f"{type(exc).__name__}: {exc}")
                    label = immediate
                finally:
                    self._end_call()

            if label and self.is_current_generation(key, gen) and on_result is not None:
                try:
                    on_result(label)
                except Exception:  # noqa: BLE001
                    pass
            return label

        fut = self._executor.submit(_worker)
        return immediate, fut

    async def classify_launch_ack(
        self,
        reply_text: str,
        *,
        turn_started_job: bool,
        job_descriptions: Sequence[str] = (),
        called_ask: bool = False,
        turn_failed: bool = False,
        is_direct_user_talk: bool = False,
        timeout_s: Optional[float] = None,
    ) -> LaunchAckDecision:
        """Run the complete `OQ-7` 2-step open-job launch-only acknowledgement check (`<= 3s` fail-safe)."""
        is_candidate, step1_decision = is_step1_launch_ack_candidate(
            reply_text,
            turn_started_job=turn_started_job,
            called_ask=called_ask,
            turn_failed=turn_failed,
            is_direct_user_talk=is_direct_user_talk,
        )
        if not is_candidate:
            return step1_decision

        # Step 2: stateless Flash classifier with strict <= 3.0s timeout (`OQ-7`).
        req_timeout = self.launch_ack_timeout_s if timeout_s is None else float(timeout_s)
        eff_timeout = min(MAX_LAUNCH_ACK_TIMEOUT_S, max(0.05, req_timeout))

        if self._completion_fn is None or self._closed:
            return LaunchAckDecision(
                suppress_manager_delivery=False,
                urgent=False,
                classification="fallback_forward",
                step=2,
                reason="Flash classifier unconfigured; fail-safe forwarding original reply.",
            )

        cleaned_reply = _REMINDER_RE.sub("\n", reply_text or "").strip()[:4000]
        jobs_header = (
            "Jobs started in this turn:\n" + "\n".join(f"- {j}" for j in job_descriptions[:8]) + "\n\n"
            if job_descriptions
            else ""
        )
        user_payload = f"{jobs_header}Worker reply:\n{cleaned_reply}"

        try:
            raw = await self._invoke_flash(LAUNCH_ACK_SYSTEM_PROMPT, user_payload, eff_timeout)
            return parse_launch_ack_response(raw)
        except asyncio.TimeoutError:
            return LaunchAckDecision(
                suppress_manager_delivery=False,
                urgent=False,
                classification="fallback_forward",
                step=2,
                reason=f"Flash launch-ack check timed out after {eff_timeout:.2f}s (<= 3s cap); fail-safe forwarding.",
            )
        except Exception as exc:  # noqa: BLE001
            return LaunchAckDecision(
                suppress_manager_delivery=False,
                urgent=False,
                classification="fallback_forward",
                step=2,
                reason=f"Flash launch-ack check error ({type(exc).__name__}); fail-safe forwarding.",
            )

    def classify_launch_ack_sync(
        self,
        reply_text: str,
        *,
        turn_started_job: bool,
        job_descriptions: Sequence[str] = (),
        called_ask: bool = False,
        turn_failed: bool = False,
        is_direct_user_talk: bool = False,
        timeout_s: Optional[float] = None,
    ) -> LaunchAckDecision:
        """Synchronous wrapper for `classify_launch_ack` enforcing the same `<= 3.0s` fail-safe timeout."""
        return asyncio.run(
            self.classify_launch_ack(
                reply_text,
                turn_started_job=turn_started_job,
                job_descriptions=job_descriptions,
                called_ask=called_ask,
                turn_failed=turn_failed,
                is_direct_user_talk=is_direct_user_talk,
                timeout_s=timeout_s,
            )
        )

    def close(self) -> None:
        self._closed = True
        self._executor.shutdown(wait=False)
