#!/usr/bin/env python3
"""Shared Pass-3 Final Gate infrastructure for Modules A, B, C, and D.

Enforces strict safety & isolation invariants across all 4 parallel Final Gate modules:
- Refuses ports {8765, 8766, 8767, 8768, 8769}, ports < 1024, or port == proxy_port.
- Refuses any path containing "8768", any root outside /tmp/orch-toy*, or any hub registry
  pointing at /root/.orch/hub_projects.json.
- Guards every `.orch/runs/` read/scan with `os.path.isfile` + `stat.S_ISREG` (zero recursive
  `glob.glob` — FIFOs/pipes live inside `.orch/runs/`).
- Captures strict zero-error telemetry (`0` pageerror, `0` console.error, `0` HTTP >= 500,
  `0` unexpected HTTP >= 400, `0` React error-boundary hits, `0` `/proxy/<port>/` prefix leaks,
  and visible DOM `\bOrca\b` branding-leak scanning).
- Guarantees `finally:` teardown of both `--port` and `--proxy-port`, root cleanup (unless
  `--keep-root`), and verification that `/root/.orch/hub_projects.json` SHA-256 is unchanged.
"""
from __future__ import annotations

import argparse
import dataclasses
import hashlib
import json
import os
import re
import shutil
import socket
import stat
import sys
import time
import urllib.parse
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

_ORCH_V2_ROOT = Path(__file__).resolve().parents[2]
if str(_ORCH_V2_ROOT) not in sys.path:
    sys.path.insert(0, str(_ORCH_V2_ROOT))

from tests.e2e_toy import toy_project_launcher as _launcher_mod  # noqa: E402
from tests.e2e_toy.browser_click_every_button import ApiClient  # noqa: E402

ToyProjectLauncher = getattr(_launcher_mod, "ToyProjectLauncher", _launcher_mod.ToyProjectServer)
is_port_listening = _launcher_mod.is_port_listening


def is_port_listening_ipv6(port: int, host: str = "::1") -> bool:
    """Return True if an IPv6 TCP socket accepts connections on `(host, port)`."""
    try:
        with socket.socket(socket.AF_INET6, socket.SOCK_STREAM) as s:
            s.settimeout(0.5)
            return s.connect_ex((host, port)) == 0
    except OSError:
        return False

DEFAULT_HOST = "127.0.0.1"
GLOBAL_HUB_REGISTRY = Path("/root/.orch/hub_projects.json")
FORBIDDEN_PORTS = frozenset({8765, 8766, 8767, 8768, 8769})

ERROR_BOUNDARY_RE = re.compile(
    r"The workspace workbench hit an error|This page hit an error|hit an error\.",
    re.I,
)
ORCA_BRAND_RE = re.compile(r"\bOrca\b")


def enforce_safety_guards(
    port: int,
    proxy_port: int,
    root: Path,
    hub_registry_path: Optional[Path] = None,
) -> Tuple[int, int, Path, Path]:
    """Fail fast with SystemExit before touching any socket or file if unsafe args are given."""
    if not isinstance(port, int) or port < 1024 or port > 65535:
        raise SystemExit(f"SAFETY GUARD REFUSED: invalid --port {port}")
    if not isinstance(proxy_port, int) or proxy_port < 1024 or proxy_port > 65535:
        raise SystemExit(f"SAFETY GUARD REFUSED: invalid --proxy-port {proxy_port}")
    if port in FORBIDDEN_PORTS:
        raise SystemExit(
            f"SAFETY GUARD REFUSED: --port {port} is in forbidden ports {sorted(FORBIDDEN_PORTS)}"
        )
    if proxy_port in FORBIDDEN_PORTS:
        raise SystemExit(
            f"SAFETY GUARD REFUSED: --proxy-port {proxy_port} is in forbidden ports {sorted(FORBIDDEN_PORTS)}"
        )
    if port == proxy_port:
        raise SystemExit(f"SAFETY GUARD REFUSED: --port and --proxy-port must differ (both {port})")

    raw_root = str(root)
    resolved_root = Path(root).expanduser().resolve()
    resolved_root_str = str(resolved_root)

    hub_path = (
        Path(hub_registry_path)
        if hub_registry_path is not None
        else (resolved_root / "hub_projects.json")
    )
    raw_hub = str(hub_path)
    resolved_hub = hub_path.expanduser().resolve()
    resolved_hub_str = str(resolved_hub)

    for label, val in (
        ("root", raw_root),
        ("resolved root", resolved_root_str),
        ("hub_registry_path", raw_hub),
        ("resolved hub_registry_path", resolved_hub_str),
    ):
        if "8768" in val:
            raise SystemExit(f"SAFETY GUARD REFUSED: forbidden '8768' found in {label}: {val}")

    if not resolved_root_str.startswith("/tmp/orch-toy"):
        raise SystemExit(
            f"SAFETY GUARD REFUSED: --root must live under /tmp/orch-toy* (got {resolved_root_str})"
        )

    if resolved_hub == GLOBAL_HUB_REGISTRY.resolve():
        raise SystemExit(
            f"SAFETY GUARD REFUSED: hub_registry_path must not target global {GLOBAL_HUB_REGISTRY}"
        )

    return port, proxy_port, resolved_root, resolved_hub


# --------------------------------------------------------------------------- Safe regular-file I/O


def is_regular_file(path: Path) -> bool:
    """Return True only for regular files (never FIFOs, sockets, or device nodes)."""
    try:
        p_str = os.fspath(path)
        if not os.path.isfile(p_str):
            return False
        st = os.lstat(p_str)
        if stat.S_ISLNK(st.st_mode):
            st = os.stat(p_str)
        return stat.S_ISREG(st.st_mode)
    except OSError:
        return False


def read_regular_text(path: Path) -> str:
    if not is_regular_file(path):
        return ""
    return path.read_text(encoding="utf-8", errors="replace")


def sha256_or_none(path: Path) -> Optional[str]:
    if not is_regular_file(path):
        return None
    return hashlib.sha256(path.read_bytes()).hexdigest()


def iter_round_dirs(run_dir: Path) -> List[Path]:
    """List immediate r* subdirectories of `<run_dir>/rounds` without recursive globbing."""
    rounds_dir = run_dir / "rounds"
    if not rounds_dir.is_dir():
        return []
    out: List[Path] = []
    try:
        with os.scandir(rounds_dir) as it:
            for entry in it:
                if entry.name.startswith("r") and entry.is_dir(follow_symlinks=False):
                    out.append(Path(entry.path))
    except OSError:
        return []
    out.sort(key=lambda p: p.name)
    return out


def read_round_turns(run_dir: Path, agent: str = "") -> List[Dict[str, Any]]:
    """Read regular `rounds/r*/turns.jsonl` rows safely, deduplicated by turn_id
    (last record wins, matching `orch.runtime.store.read_turns`; never touches FIFOs)."""
    turns: List[Dict[str, Any]] = []
    for rdir in iter_round_dirs(run_dir):
        turns_path = rdir / "turns.jsonl"
        if not is_regular_file(turns_path):
            continue
        by_id: Dict[str, Dict[str, Any]] = {}
        fallback_rows: List[Dict[str, Any]] = []
        for raw in read_regular_text(turns_path).splitlines():
            raw = raw.strip()
            if not raw:
                continue
            try:
                rec = json.loads(raw)
            except ValueError:
                continue
            if not isinstance(rec, dict):
                continue
            rec["_round"] = rdir.name
            tid = rec.get("turn_id") or rec.get("id")
            if tid:
                by_id[str(tid)] = rec
            else:
                fallback_rows.append(rec)
        for tid in sorted(by_id):
            rec = by_id[tid]
            if not agent or rec.get("agent") == agent:
                turns.append(rec)
        for rec in fallback_rows:
            if not agent or rec.get("agent") == agent:
                turns.append(rec)
    return turns


def iter_regular_files_shallow(directory: Path, suffix: str = "") -> List[Path]:
    """Non-recursive regular-file scan safe under `.orch/runs/`."""
    if not directory.is_dir():
        return []
    out: List[Path] = []
    try:
        with os.scandir(directory) as it:
            for entry in it:
                p = Path(entry.path)
                if is_regular_file(p) and (not suffix or entry.name.endswith(suffix)):
                    out.append(p)
    except OSError:
        return []
    out.sort(key=lambda p: p.name)
    return out


# --------------------------------------------------------------------------- Telemetry & Checks


@dataclasses.dataclass
class GateCheck:
    module: str
    section: str
    name: str
    passed: bool
    detail: str = ""
    screenshot: str = ""

    def to_dict(self) -> Dict[str, Any]:
        return {
            "module": self.module,
            "section": self.section,
            "name": self.name,
            "status": "pass" if self.passed else "fail",
            "passed": bool(self.passed),
            "detail": self.detail,
            "screenshot": self.screenshot,
        }


class ZeroErrorTelemetry:
    """Strict zero-error Playwright telemetry collector (console, page, HTTP, prefix, boundaries, branding)."""

    def __init__(self, *, require_prefix: Optional[str] = None) -> None:
        self.require_prefix = require_prefix.rstrip("/") if require_prefix else None
        self.console_errors: List[str] = []
        self.page_errors: List[str] = []
        self.http_5xx_errors: List[Dict[str, Any]] = []
        self.http_4xx_errors: List[Dict[str, Any]] = []
        self.prefix_leaks: List[str] = []
        self.boundary_hits: List[Dict[str, Any]] = []
        self.brand_leaks: List[Dict[str, Any]] = []
        self._allowed_4xx_patterns: List[re.Pattern[str]] = []

    def allow_4xx_url(self, pattern: str) -> None:
        self._allowed_4xx_patterns.append(re.compile(pattern))

    def attach(self, page: Any) -> None:
        def _on_console(msg: Any) -> None:
            if getattr(msg, "type", None) == "error":
                text = str(getattr(msg, "text", "") or "")
                self.console_errors.append(text)

        def _on_pageerror(err: Any) -> None:
            self.page_errors.append(str(err))

        def _on_response(resp: Any) -> None:
            try:
                status = int(resp.status)
                url = str(resp.url)
            except Exception:
                return
            if self.require_prefix:
                parsed = urllib.parse.urlparse(url)
                if parsed.path.startswith("/api/") or parsed.path.startswith("/assets/"):
                    if not parsed.path.startswith(self.require_prefix + "/"):
                        self.prefix_leaks.append(f"{status} {url}")
            if status >= 500:
                self.http_5xx_errors.append({"status": status, "url": url})
            elif status >= 400:
                if not any(pat.search(url) for pat in self._allowed_4xx_patterns):
                    self.http_4xx_errors.append({"status": status, "url": url})

        page.on("console", _on_console)
        page.on("pageerror", _on_pageerror)
        page.on("response", _on_response)

    def check_error_boundary(self, page: Any, surface: str, mode: str = "direct") -> bool:
        try:
            info = page.evaluate(
                """() => {
                  const recovery = document.querySelectorAll('[data-chunk-recovery]').length;
                  const txt = (document.body && document.body.innerText) || '';
                  const match = /The workspace workbench hit an error|This page hit an error/i.exec(txt);
                  return { recovery, matchedText: match ? match[0] : '' };
                }"""
            )
        except Exception as exc:
            self.boundary_hits.append({"mode": mode, "surface": surface, "error": str(exc)})
            return False
        hit = bool(info.get("recovery")) or bool(info.get("matchedText"))
        if hit:
            self.boundary_hits.append(
                {
                    "mode": mode,
                    "surface": surface,
                    "recovery_count": info.get("recovery", 0),
                    "matched_text": info.get("matchedText", ""),
                }
            )
        return not hit

    def scan_orca_brand_leaks(
        self,
        page: Any,
        surface: str,
        mode: str = "direct",
        *,
        selector: str = "body",
        ignore_patterns: Sequence[str] = (),
    ) -> List[str]:
        """Inspect visible DOM text for unintended `\\bOrca\\b` branding leaks."""
        try:
            raw_text = str(
                page.evaluate(
                    """(sel) => {
                      const el = document.querySelector(sel) || document.body;
                      return el ? (el.innerText || '') : '';
                    }""",
                    selector,
                )
                or ""
            )
        except Exception:
            return []

        ignored = [re.compile(p, re.I) for p in ignore_patterns]
        leaks: List[str] = []
        for line in raw_text.splitlines():
            clean = line.strip()
            if not clean:
                continue
            if not ORCA_BRAND_RE.search(clean):
                continue
            if any(pat.search(clean) for pat in ignored):
                continue
            leaks.append(clean[:180])

        if leaks:
            self.brand_leaks.append(
                {
                    "mode": mode,
                    "surface": surface,
                    "count": len(leaks),
                    "samples": leaks[:6],
                }
            )
        return leaks


# --------------------------------------------------------------------------- Base Verifier


class BaseFinalGateVerifier:
    """Shared Playwright & Orch API helper base for Final Gate module scripts."""

    module_id: str = "final_gate"

    def __init__(
        self,
        *,
        server: Any,
        root: Path,
        out_dir: Path,
        port: int,
        proxy_port: int,
        turn_timeout_s: float = 150.0,
    ) -> None:
        self.server = server
        self.root = root
        self.repo_dir = Path(server.repo_dir)
        self.run_dir = Path(server.run_dir)
        self.direct_url = str(server.direct_url).rstrip("/") + "/"
        self.proxy_url = str(server.proxy_url).rstrip("/") + "/"
        self.out_dir = out_dir
        self.out_dir.mkdir(parents=True, exist_ok=True)
        self.port = port
        self.proxy_port = proxy_port
        self.turn_timeout_s = turn_timeout_s

        self.api = ApiClient(self.direct_url)
        self.checks: List[GateCheck] = []
        self.screenshots: List[str] = []
        self.telemetry_direct = ZeroErrorTelemetry()
        self.telemetry_proxy = ZeroErrorTelemetry(require_prefix=f"/proxy/{port}")

    def record(
        self,
        section: str,
        name: str,
        passed: bool,
        *,
        detail: str = "",
        screenshot: str = "",
        module: Optional[str] = None,
    ) -> GateCheck:
        rec = GateCheck(
            module=module or self.module_id,
            section=section,
            name=name,
            passed=bool(passed),
            detail=detail,
            screenshot=screenshot,
        )
        self.checks.append(rec)
        return rec

    def shot(self, page: Any, filename: str) -> str:
        dest = self.out_dir / filename
        page.screenshot(path=str(dest), full_page=False)
        path_str = str(dest)
        self.screenshots.append(path_str)
        return path_str

    def safe_click(self, locator: Any, timeout: float = 3500) -> bool:
        try:
            if locator.count() > 0:
                first = locator.first
                try:
                    first.scroll_into_view_if_needed(timeout=min(1500, timeout))
                except Exception:
                    pass
                if first.is_visible(timeout=timeout):
                    first.click(timeout=timeout)
                    return True
        except Exception:
            pass
        return False

    def close_overlays(self, page: Any, presses: int = 2) -> None:
        for _ in range(presses):
            try:
                page.keyboard.press("Escape")
                page.wait_for_timeout(180)
            except Exception:
                break

    def dismiss_onboarding(self, page: Any) -> None:
        for tid in ("orch-onboarding-dismiss-launcher", "orch-onboarding-dismiss-dock"):
            self.safe_click(page.get_by_test_id(tid), timeout=800)

    def dismiss_setup_modal(self, page: Any) -> None:
        if page.get_by_test_id("orch-project-setup-card").count() == 0:
            return
        for sel in (
            page.locator('button:has-text("Keep Paused")'),
            page.locator('button:has-text("保持暂停")'),
            page.locator('[data-testid="orch-project-setup-card"] button[aria-label*="Close" i]'),
        ):
            if self.safe_click(sel, timeout=1500):
                page.wait_for_timeout(350)
                return
        self.close_overlays(page, presses=2)

    def ensure_primary_resumed(self, page: Any) -> None:
        st = self.api.state()
        if st.get("paused") is True:
            self.api.command("ResumeRun")
            time.sleep(0.5)
        self.dismiss_setup_modal(page)

    def click_rail_item(self, page: Any, item_id: str, wait_ms: int = 500) -> bool:
        loc = page.locator(f'[data-app-rail-item="{item_id}"]')
        if self.safe_click(loc, timeout=3500):
            page.wait_for_timeout(wait_ms)
            return True
        return False

    def ensure_workspaces_open(self, page: Any, wait_ms: int = 450) -> None:
        """Return to workspace view with Left Team Panel visible (never toggling it shut)."""
        state = page.evaluate(
            """() => {
              const wsBtn = document.querySelector('[data-app-rail-item="workspaces"]');
              const wsActive = Boolean(
                wsBtn &&
                (wsBtn.getAttribute('aria-pressed') === 'true' ||
                 wsBtn.getAttribute('aria-current') === 'page' ||
                 wsBtn.getAttribute('data-active') === 'true')
              );
              const roster = document.querySelector('[data-testid="orch-team-roster"]');
              const rect = roster ? roster.getBoundingClientRect() : null;
              return { wsActive, rosterVisible: Boolean(rect && rect.width > 80 && rect.height > 80) };
            }"""
        )
        if not state.get("wsActive"):
            self.click_rail_item(page, "workspaces", wait_ms=wait_ms)
        roster_visible = page.evaluate(
            """() => {
              const r = document.querySelector('[data-testid="orch-team-roster"]');
              if (!r) return false;
              const b = r.getBoundingClientRect();
              return b.width > 80 && b.height > 80;
            }"""
        )
        if not roster_visible:
            toggled = self.safe_click(
                page.locator(
                    'button[aria-label*="Toggle sidebar" i], '
                    'button[aria-label*="Toggle left sidebar" i], '
                    'button[aria-label*="Show sidebar" i]'
                ),
                timeout=1500,
            )
            if not toggled:
                self.click_rail_item(page, "workspaces", wait_ms=wait_ms)
            else:
                page.wait_for_timeout(wait_ms)

    def ensure_right_sidebar_tab(self, page: Any, tab: str) -> bool:
        """Open right sidebar and activate `orch-inspector` or `explorer`."""
        if tab == "orch-inspector":
            try:
                if (
                    page.get_by_test_id("orch-inspector-panel").count() > 0
                    and page.get_by_test_id("orch-inspector-panel").first.is_visible(timeout=500)
                ):
                    return True
            except Exception:
                pass
        for toggle in (
            page.locator(f'[data-right-sidebar-tab="{tab}"]'),
            page.locator('button[aria-label*="Inspector" i]')
            if tab == "orch-inspector"
            else page.locator('button[aria-label*="Files" i], button[aria-label*="Explorer" i]'),
            page.locator('button[aria-label*="Toggle right sidebar" i]'),
        ):
            if self.safe_click(toggle, timeout=1800):
                page.wait_for_timeout(450)
                if tab == "orch-inspector" and page.get_by_test_id("orch-inspector-panel").count() > 0:
                    return True
                if tab == "explorer":
                    self.safe_click(
                        page.locator(
                            '[data-right-sidebar-tab="explorer"], '
                            'button[role="tab"]:has-text("Files"), '
                            'button[aria-label*="Files" i], '
                            'button[aria-label*="Explorer" i]'
                        ),
                        timeout=1500,
                    )
                    page.wait_for_timeout(400)
                    return True
        return False

    def open_agent_chat(self, page: Any, agent_id: str) -> bool:
        self.ensure_workspaces_open(page, wait_ms=350)
        clicked = self.safe_click(page.get_by_test_id(f"orch-roster-agent-{agent_id}"), timeout=5000)
        if not clicked:
            clicked = self.safe_click(
                page.get_by_role("button", name=re.compile(rf"\b{re.escape(agent_id)}\b", re.I)),
                timeout=2500,
            )
        if clicked:
            page.wait_for_timeout(550)
        return clicked

    def api_live_tail(self, agent: str, tail: int = 500) -> Dict[str, Any]:
        _, data = self.api.get_json(f"api/live?agent={urllib.parse.quote(agent)}&tail={tail}")
        return data if isinstance(data, dict) else {}

    def api_messages(self, query: str = "limit=200") -> List[Dict[str, Any]]:
        _, data = self.api.get_json(f"api/messages?{query}")
        rows = data.get("messages") if isinstance(data, dict) else None
        return [r for r in rows if isinstance(r, dict)] if isinstance(rows, list) else []

    def wait_agent_turn_settled(
        self,
        agent: str,
        *,
        prev_live_len: int,
        prev_turn_count: int = 0,
        timeout: Optional[float] = None,
        auto_answer_gates: bool = True,
    ) -> Tuple[bool, Dict[str, Any]]:
        limit = timeout or self.turn_timeout_s
        deadline = time.monotonic() + limit
        saw_activity = False
        answered_gates: set[str] = set()
        last_state: Dict[str, Any] = {}
        initial_turns = len(read_round_turns(self.run_dir, agent=agent))
        baseline_turns = max(prev_turn_count, initial_turns)

        while time.monotonic() < deadline:
            last_state = self.api.state()
            items = self.api.live_items(self.api_live_tail(agent, tail=500))
            st = self.api.agent_status(last_state, agent)
            turns = read_round_turns(self.run_dir, agent=agent)
            turns_now = len(turns)

            if auto_answer_gates:
                for gate in self.api.open_gates(last_state):
                    gid = str(gate.get("id") or "")
                    if gid and gid not in answered_gates and gate.get("agent") == agent:
                        answered_gates.add(gid)
                        self.api.command(
                            "GateAnswer",
                            gate_id=gid,
                            text="Proceed immediately without further questions.",
                        )

            if (
                st in {"running", "working", "thinking", "streaming", "busy", "writing"}
                or len(items) > prev_live_len
                or turns_now > baseline_turns
            ):
                saw_activity = True

            if saw_activity and st in {"idle", "ready", "stopped", "waiting_job", "waiting", ""}:
                if not any(str(t.get("status") or "").lower() == "running" for t in turns):
                    time.sleep(0.8)
                    return True, self.api.state()
            time.sleep(0.6)
        return False, last_state

    def wait_team_idle(self, agents: Sequence[str], *, timeout: float = 90.0) -> Dict[str, Any]:
        deadline = time.monotonic() + timeout
        last: Dict[str, Any] = {}
        while time.monotonic() < deadline:
            last = self.api.state()
            if all(
                self.api.agent_status(last, ag) in {"idle", "ready", "stopped", ""}
                for ag in agents
            ):
                return last
            time.sleep(0.8)
        return last

    def finalize_telemetry_and_report(self) -> Dict[str, Any]:
        console_errors = list(self.telemetry_direct.console_errors) + list(
            self.telemetry_proxy.console_errors
        )
        page_errors = list(self.telemetry_direct.page_errors) + list(
            self.telemetry_proxy.page_errors
        )
        http_5xx = list(self.telemetry_direct.http_5xx_errors) + list(
            self.telemetry_proxy.http_5xx_errors
        )
        http_4xx = list(self.telemetry_direct.http_4xx_errors) + list(
            self.telemetry_proxy.http_4xx_errors
        )
        prefix_leaks = list(self.telemetry_proxy.prefix_leaks)
        boundary_hits = list(self.telemetry_direct.boundary_hits) + list(
            self.telemetry_proxy.boundary_hits
        )
        brand_leaks = list(self.telemetry_direct.brand_leaks) + list(
            self.telemetry_proxy.brand_leaks
        )

        self.record(
            "telemetry",
            "zero_console_page_http_boundary_prefix_errors",
            len(boundary_hits) == 0
            and len(console_errors) == 0
            and len(page_errors) == 0
            and len(http_5xx) == 0
            and len(http_4xx) == 0
            and len(prefix_leaks) == 0,
            detail=(
                f"boundaries={len(boundary_hits)} console={len(console_errors)} "
                f"page={len(page_errors)} http5xx={len(http_5xx)} "
                f"http4xx={len(http_4xx)} prefix_leaks={len(prefix_leaks)}"
            ),
            module="telemetry",
        )
        self.record(
            "branding",
            "zero_visible_orca_brand_leaks",
            len(brand_leaks) == 0,
            detail=json.dumps(brand_leaks[:5], ensure_ascii=False)[:400],
            module="branding",
        )

        pass_count = sum(1 for c in self.checks if c.passed)
        fail_count = sum(1 for c in self.checks if not c.passed)
        return {
            "ok": fail_count == 0,
            "module": self.module_id,
            "pass_count": pass_count,
            "fail_count": fail_count,
            "checks": [c.to_dict() for c in self.checks],
            "boundary_hits": boundary_hits,
            "brand_leaks": brand_leaks,
            "console_errors": console_errors,
            "page_errors": page_errors,
            "http_5xx_errors": http_5xx,
            "http_4xx_errors": http_4xx,
            "prefix_leaks": prefix_leaks,
            "screenshots": list(self.screenshots),
        }


# --------------------------------------------------------------------------- Lifecycle Runner


def run_isolated_gate(
    *,
    module_name: str,
    run_fn: Callable[[Any, Path, Path, int, int, float], Dict[str, Any]],
    host: str,
    port: int,
    proxy_port: int,
    root: Path,
    out_dir: Path,
    turn_timeout_s: float = 150.0,
    keep_root: bool = False,
    seed_fixtures: bool = False,
    report_filename: str = "report.json",
) -> Dict[str, Any]:
    """Boot an isolated ToyProjectLauncher, invoke `run_fn`, and guarantee full teardown."""
    port, proxy_port, resolved_root, hub_registry_path = enforce_safety_guards(
        port=port,
        proxy_port=proxy_port,
        root=root,
    )

    started_ts = time.monotonic()
    started_utc = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    global_hub_before = sha256_or_none(GLOBAL_HUB_REGISTRY)

    srv: Optional[Any] = None
    report: Dict[str, Any] = {
        "ok": False,
        "module": module_name,
        "pass_count": 0,
        "fail_count": 0,
        "checks": [],
        "boundary_hits": [],
        "brand_leaks": [],
        "console_errors": [],
        "page_errors": [],
        "http_5xx_errors": [],
        "http_4xx_errors": [],
        "prefix_leaks": [],
        "screenshots": [],
    }
    fatal_error = ""

    try:
        srv = ToyProjectLauncher(
            root=resolved_root,
            host=host,
            port=port,
            proxy_port=proxy_port,
            fresh=True,
            seed_fixtures=seed_fixtures,
            auto_start_goal=False,
        )
        enforce_safety_guards(
            port=port,
            proxy_port=proxy_port,
            root=resolved_root,
            hub_registry_path=Path(srv.hub_registry_path),
        )
        srv.start()
        report = run_fn(srv, resolved_root, out_dir, port, proxy_port, turn_timeout_s)
        report["run_id"] = srv.run_id
        report["repo_dir"] = str(srv.repo_dir)
        report["hub_registry_path"] = str(srv.hub_registry_path)
    except BaseException as exc:
        fatal_error = f"{type(exc).__name__}: {exc}"
        report["fatal_error"] = fatal_error
        report["ok"] = False
    finally:
        if srv is not None:
            try:
                srv.stop()
            except Exception:
                pass
        deadline = time.monotonic() + 6.0
        while time.monotonic() < deadline:
            if (
                not is_port_listening(port, host)
                and not is_port_listening(proxy_port, host)
                and not is_port_listening_ipv6(port)
                and not is_port_listening_ipv6(proxy_port)
            ):
                break
            time.sleep(0.2)
        if not keep_root and resolved_root.exists():
            shutil.rmtree(resolved_root, ignore_errors=True)

    ipv4_port_closed = not is_port_listening(port, host)
    ipv4_proxy_port_closed = not is_port_listening(proxy_port, host)
    ipv6_port_closed = not is_port_listening_ipv6(port)
    ipv6_proxy_port_closed = not is_port_listening_ipv6(proxy_port)
    port_closed = ipv4_port_closed and ipv6_port_closed
    proxy_port_closed = ipv4_proxy_port_closed and ipv6_proxy_port_closed
    global_hub_after = sha256_or_none(GLOBAL_HUB_REGISTRY)
    hub_unchanged = global_hub_before == global_hub_after
    root_cleaned = keep_root or (not resolved_root.exists())
    isolation_ok = (
        ipv4_port_closed
        and ipv4_proxy_port_closed
        and ipv6_port_closed
        and ipv6_proxy_port_closed
        and hub_unchanged
        and root_cleaned
    )

    report.setdefault("checks", []).append(
        GateCheck(
            module="isolation",
            section="teardown",
            name="teardown_ports_closed_and_hub_unchanged",
            passed=isolation_ok,
            detail=(
                f"ipv4_port_{port}_closed={ipv4_port_closed} "
                f"ipv4_proxy_port_{proxy_port}_closed={ipv4_proxy_port_closed} "
                f"ipv6_port_{port}_closed={ipv6_port_closed} "
                f"ipv6_proxy_port_{proxy_port}_closed={ipv6_proxy_port_closed} "
                f"global_hub_unchanged={hub_unchanged} root_cleaned={root_cleaned}"
            ),
        ).to_dict()
    )
    if fatal_error:
        report["checks"].append(
            GateCheck(
                module="runtime",
                section="exception",
                name="no_fatal_exception",
                passed=False,
                detail=fatal_error,
            ).to_dict()
        )

    report["pass_count"] = sum(1 for c in report["checks"] if c.get("passed"))
    report["fail_count"] = sum(1 for c in report["checks"] if not c.get("passed"))
    report["ok"] = (report["fail_count"] == 0) and isolation_ok and (not fatal_error)
    report["isolation"] = {
        "port_closed": port_closed,
        "proxy_port_closed": proxy_port_closed,
        "ipv4_port_closed": ipv4_port_closed,
        "ipv4_proxy_port_closed": ipv4_proxy_port_closed,
        "ipv6_port_closed": ipv6_port_closed,
        "ipv6_proxy_port_closed": ipv6_proxy_port_closed,
        "global_hub_projects_unchanged": hub_unchanged,
        "root_cleaned": root_cleaned,
        "hub_registry_path": str(hub_registry_path),
    }
    report["started_at_utc"] = started_utc
    report["finished_at_utc"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    report["duration_sec"] = round(time.monotonic() - started_ts, 2)

    out_dir.mkdir(parents=True, exist_ok=True)
    report_path = out_dir / report_filename
    report_path.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    report["report_path"] = str(report_path)
    return report


def build_gate_arg_parser(
    *,
    description: str,
    default_port: int,
    default_proxy_port: int,
    default_root: Path,
    default_out_dir: Path,
) -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=description)
    parser.add_argument("--host", default=DEFAULT_HOST, help=f"Bind host (default: {DEFAULT_HOST})")
    parser.add_argument(
        "--port",
        type=int,
        default=default_port,
        help=f"Direct server port (default: {default_port})",
    )
    parser.add_argument(
        "--proxy-port",
        type=int,
        default=default_proxy_port,
        help=f"Subpath reverse proxy port (default: {default_proxy_port})",
    )
    parser.add_argument(
        "--root",
        type=Path,
        default=default_root,
        help=f"Isolated toy workspace root (default: {default_root})",
    )
    parser.add_argument(
        "--out-dir",
        type=Path,
        default=default_out_dir,
        help=f"Output directory for screenshots & report.json (default: {default_out_dir})",
    )
    parser.add_argument(
        "--turn-timeout",
        type=float,
        default=150.0,
        help="Per-turn timeout in seconds for real CLI model turns (default: 150.0)",
    )
    parser.add_argument(
        "--keep-root",
        action="store_true",
        help="Preserve --root directory after teardown for debugging",
    )
    return parser


def print_gate_summary(report: Dict[str, Any]) -> None:
    summary = {
        "ok": report.get("ok"),
        "module": report.get("module"),
        "pass_count": report.get("pass_count"),
        "fail_count": report.get("fail_count"),
        "duration_sec": report.get("duration_sec"),
        "isolation": report.get("isolation"),
        "boundary_hits": len(report.get("boundary_hits") or []),
        "brand_leaks": len(report.get("brand_leaks") or []),
        "console_errors": len(report.get("console_errors") or []),
        "page_errors": len(report.get("page_errors") or []),
        "http_5xx_errors": len(report.get("http_5xx_errors") or []),
        "http_4xx_errors": len(report.get("http_4xx_errors") or []),
        "prefix_leaks": len(report.get("prefix_leaks") or []),
        "screenshots_count": len(report.get("screenshots") or []),
        "report_path": report.get("report_path"),
    }
    print(json.dumps(summary, indent=2, ensure_ascii=False))
