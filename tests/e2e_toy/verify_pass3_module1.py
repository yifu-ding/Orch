#!/usr/bin/env python3
"""Isolated Pass-3 Module 1 live browser & real-turn E2E verification script.

Safety invariants:
- Defaults strictly to port 8770, proxy port 8771, root /tmp/orch-toy-8770, and
  out-dir /root/nas_work/docs/screenshots/v2-pass3-module1.
- Refuses to start (raises SystemExit before touching any socket or file) if:
  * port or proxy_port is in {8765, 8766, 8767, 8768, 8769}, or port == proxy_port;
  * "8768" appears anywhere in root or hub_registry_path;
  * root is outside /tmp/orch-toy* or hub_registry_path points to /root/.orch/hub_projects.json.
- Always tears down port 8770, proxy port 8771, and root (unless --keep-root) in a finally block,
  and verifies both ports are closed and /root/.orch/hub_projects.json is unchanged on exit.

Covers all 7 Pass-3 Module 1 checks against both http://127.0.0.1:8770/ and
http://127.0.0.1:8771/proxy/8770/ using real logged-in CLI models and headless Chromium:
  - Check 6 & 7: Markdown rubric notification (no raw JSON dumps), rubrics/A-1.md on disk,
    zero duplicate v1_prefix :out items ahead of turn_start, and settled "Worked for ..."
    bar paired with visible Manager assistant reply prose.
  - Check 1 & 5: No "From User" / "From User · Web" above right-aligned user bubble,
    styled OrchInputAttributionCard for System + From worker-1 (in Manager) and From Manager
    (in worker-1) without <hr> dividers, and softened --chat-user-mix / --chat-user-border-mix
    in both Light (2.6% / 4.5%) and Dark (4.5% / 4%) themes.
  - Check 2: Agent Settings modal cleanup on manager and worker-1 (>= 540px wide, hidden Tier
    on manager, inline Deep/Fast ToggleGroup on worker-1 Tier row, hidden empty jobs section,
    merged Assignment row without separate Summary row, no Compact/Reset buttons, Provider shown
    on Model & Backups, and native searchable Harness + Model picker popover with [cmdk-input]).
  - Check 3: Context Usage popover cleanup (no "Messages " breakdown row, no "Compact Now",
    non-wrapping labels & 128k/200k/400k/1M presets, and clean Set -> orch-context-feedback).
  - Check 4: "Open a copy in terminal" in Web mode on /proxy/8770/ opens a live center Web
    Terminal connected to /api/ws/terminal with zero error toasts and live xterm rows.
"""
from __future__ import annotations

import argparse
import dataclasses
import hashlib
import json
import re
import shutil
import sys
import time
import urllib.parse
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

_ORCH_V2_ROOT = Path(__file__).resolve().parents[2]
if str(_ORCH_V2_ROOT) not in sys.path:
    sys.path.insert(0, str(_ORCH_V2_ROOT))

from tests.e2e_toy import toy_project_launcher as _launcher_mod  # noqa: E402
from tests.e2e_toy.browser_click_every_button import (  # noqa: E402
    ApiClient,
    PageTelemetry,
)

# Reuse ToyProjectLauncher (aliased to ToyProjectServer in toy_project_launcher.py).
ToyProjectLauncher = getattr(_launcher_mod, "ToyProjectLauncher", _launcher_mod.ToyProjectServer)
is_port_listening = _launcher_mod.is_port_listening

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8770
DEFAULT_PROXY_PORT = 8771
DEFAULT_ROOT = Path("/tmp/orch-toy-8770")
DEFAULT_OUT_DIR = Path("/root/nas_work/docs/screenshots/v2-pass3-module1")
GLOBAL_HUB_REGISTRY = Path("/root/.orch/hub_projects.json")

FORBIDDEN_PORTS = frozenset({8765, 8766, 8767, 8768, 8769})

RAW_MODEL_ID_RE = re.compile(
    r"\b(?:claude|codex|agy|qwen|opencode|qoder|command)\.[a-z0-9_-]+\.[a-z0-9._-]+\b",
    re.I,
)
PROVIDER_HINT_RE = re.compile(
    r"\b(?:Anthropic|Google|OpenAI|Alibaba|Ali|Qwen|Claude|Codex|Antigravity|OpenCode|Qoder|DeepSeek|Zhipu|GLM|Token\s*Plan)\b",
    re.I,
)


def enforce_safety_guards(
    port: int,
    proxy_port: int,
    root: Path,
    hub_registry_path: Optional[Path] = None,
) -> Tuple[int, int, Path, Path]:
    """Fail fast with SystemExit before touching any socket or file if unsafe args are given."""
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

    hub_path = Path(hub_registry_path) if hub_registry_path is not None else (resolved_root / "hub_projects.json")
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
            raise SystemExit(
                f"SAFETY GUARD REFUSED: forbidden '8768' found in {label}: {val}"
            )

    if not resolved_root_str.startswith("/tmp/orch-toy"):
        raise SystemExit(
            f"SAFETY GUARD REFUSED: --root must live under /tmp/orch-toy* (got {resolved_root_str})"
        )

    if resolved_hub == GLOBAL_HUB_REGISTRY.resolve():
        raise SystemExit(
            f"SAFETY GUARD REFUSED: hub_registry_path must not target global {GLOBAL_HUB_REGISTRY}"
        )

    return port, proxy_port, resolved_root, resolved_hub


def _sha256_or_none(path: Path) -> Optional[str]:
    if not path.is_file():
        return None
    return hashlib.sha256(path.read_bytes()).hexdigest()


@dataclasses.dataclass
class Module1Check:
    group: str
    name: str
    passed: bool
    detail: str = ""
    screenshot: str = ""

    def to_dict(self) -> Dict[str, Any]:
        return {
            "group": self.group,
            "name": self.name,
            "status": "pass" if self.passed else "fail",
            "passed": self.passed,
            "detail": self.detail,
            "screenshot": self.screenshot,
        }


class Pass3Module1Verifier:
    """Runs all 7 Pass-3 Module 1 real-turn + Chromium UI checks against an isolated Toy instance."""

    def __init__(
        self,
        *,
        server: Any,
        out_dir: Path,
        port: int,
        proxy_port: int,
        turn_timeout_s: float = 150.0,
    ) -> None:
        self.server = server
        self.direct_url = str(server.direct_url).rstrip("/") + "/"
        self.proxy_url = str(server.proxy_url).rstrip("/") + "/"
        self.run_dir: Path = Path(server.run_dir)
        self.out_dir = out_dir
        self.out_dir.mkdir(parents=True, exist_ok=True)
        self.port = port
        self.proxy_port = proxy_port
        self.turn_timeout_s = turn_timeout_s

        self.api = ApiClient(self.direct_url)
        self.checks: List[Module1Check] = []
        self.screenshots: List[str] = []
        self.telemetry_direct = PageTelemetry()
        self.telemetry_proxy = PageTelemetry(require_prefix=f"/proxy/{port}")

    # ------------------------------------------------------------------ Recording & UI helpers

    def record(
        self,
        group: str,
        name: str,
        passed: bool,
        *,
        detail: str = "",
        screenshot: str = "",
    ) -> Module1Check:
        item = Module1Check(
            group=group,
            name=name,
            passed=bool(passed),
            detail=detail,
            screenshot=screenshot,
        )
        self.checks.append(item)
        return item

    def shot(self, page: Any, filename: str) -> str:
        dest = self.out_dir / filename
        page.screenshot(path=str(dest), full_page=False)
        path_str = str(dest)
        self.screenshots.append(path_str)
        return path_str

    def _safe_click(self, locator: Any, timeout: float = 3500) -> bool:
        try:
            if locator.count() > 0:
                first = locator.first
                if first.is_visible(timeout=timeout):
                    first.click(timeout=timeout)
                    return True
        except Exception:
            pass
        return False

    def _close_overlays(self, page: Any, presses: int = 2) -> None:
        for _ in range(presses):
            try:
                page.keyboard.press("Escape")
                page.wait_for_timeout(180)
            except Exception:
                break

    def _dismiss_onboarding(self, page: Any) -> None:
        for tid in ("orch-onboarding-dismiss-launcher", "orch-onboarding-dismiss-dock"):
            self._safe_click(page.get_by_test_id(tid), timeout=800)

    def _open_agent_chat(self, page: Any, agent_id: str) -> bool:
        clicked = self._safe_click(page.get_by_test_id(f"orch-roster-agent-{agent_id}"), timeout=6000)
        if not clicked:
            clicked = self._safe_click(
                page.get_by_role("button", name=re.compile(rf"\b{re.escape(agent_id)}\b", re.I)),
                timeout=3000,
            )
        if clicked:
            page.wait_for_timeout(600)
        return clicked

    def _find_composer_input(self, page: Any) -> Optional[Any]:
        candidates = [
            page.locator('[contenteditable="true"][role="textbox"]'),
            page.locator('.ProseMirror[contenteditable="true"]'),
            page.locator('textarea[placeholder*="Message"], textarea[placeholder*="Ask"], textarea[placeholder*="Type"]'),
            page.locator("textarea"),
        ]
        for loc in candidates:
            try:
                cnt = loc.count()
                for idx in range(cnt):
                    el = loc.nth(idx)
                    if el.is_visible(timeout=500):
                        box = el.bounding_box()
                        if box and box["width"] > 120 and box["height"] >= 18:
                            return el
            except Exception:
                continue
        return None

    def _send_ui_chat_message(self, page: Any, text: str) -> bool:
        inp = self._find_composer_input(page)
        if inp is None:
            return False
        try:
            inp.click(timeout=3000)
            tag = inp.evaluate("el => el.tagName.toLowerCase()")
            if tag in ("textarea", "input"):
                inp.fill(text)
            else:
                page.keyboard.insert_text(text)
            page.wait_for_timeout(150)
            page.keyboard.press("Enter")
            page.wait_for_timeout(450)
            return True
        except Exception:
            return False

    def _api_live_tail(self, agent: str, tail: int = 500) -> Dict[str, Any]:
        _, data = self.api.get_json(f"api/live?agent={urllib.parse.quote(agent)}&tail={tail}")
        return data if isinstance(data, dict) else {}

    def _live_items_count(self, agent: str) -> int:
        return len(self.api.live_items(self._api_live_tail(agent, tail=500)))

    def _read_round_turns(self, agent: str = "", round_name: Optional[str] = None) -> List[Dict[str, Any]]:
        rounds_dir = self.run_dir / "rounds"
        if not rounds_dir.is_dir():
            return []
        dirs = [rounds_dir / round_name] if round_name else sorted(rounds_dir.glob("r*"))
        by_turn_key: Dict[str, Dict[str, Any]] = {}
        order_keys: List[str] = []
        seq_idx = 0
        for rdir in dirs:
            turns_path = rdir / "turns.jsonl"
            if not turns_path.is_file():
                continue
            for raw in turns_path.read_text(encoding="utf-8", errors="replace").splitlines():
                raw = raw.strip()
                if not raw:
                    continue
                try:
                    rec = json.loads(raw)
                except ValueError:
                    continue
                if isinstance(rec, dict) and (not agent or rec.get("agent") == agent):
                    rec["_round"] = rdir.name
                    seq_idx += 1
                    tid = str(rec.get("turn_id") or rec.get("id") or rec.get("turn") or f"idx-{seq_idx}")
                    key = f"{rdir.name}:{tid}"
                    if key not in by_turn_key:
                        order_keys.append(key)
                    by_turn_key[key] = rec
        return [by_turn_key[k] for k in order_keys]

    def _wait_agent_turn_settled(
        self,
        agent: str,
        *,
        prev_live_len: int,
        prev_turn_count: int = 0,
        timeout: Optional[float] = None,
        auto_answer_gates: bool = True,
    ) -> Tuple[bool, Dict[str, Any], Dict[str, Any]]:
        """Wait until `agent` starts and finishes at least one turn (auto-answering any ask() gate if enabled)."""
        limit = timeout or self.turn_timeout_s
        deadline = time.monotonic() + limit
        saw_activity = False
        answered_gates: set[str] = set()
        last_state: Dict[str, Any] = {}
        last_live: Dict[str, Any] = {}

        while time.monotonic() < deadline:
            last_state = self.api.state()
            last_live = self._api_live_tail(agent, tail=500)
            items = self.api.live_items(last_live)
            st = self.api.agent_status(last_state, agent)
            turns_now = len(self._read_round_turns(agent=agent))

            if auto_answer_gates:
                for gate in self.api.open_gates(last_state):
                    gid = str(gate.get("id") or "")
                    if gid and gid not in answered_gates and gate.get("agent") == agent:
                        answered_gates.add(gid)
                        self.api.command(
                            "GateAnswer",
                            gate_id=gid,
                            text=(
                                "Proceed now: dispatch A-1 to worker-1 using send_message "
                                "(have worker-1 inspect app/calculator.py and report back in 2 short lines) "
                                "and write a short 2-paragraph status summary."
                            ),
                        )

            if (
                st in {"running", "working", "thinking", "streaming", "busy", "writing"}
                or len(items) > prev_live_len
                or turns_now > prev_turn_count
            ):
                saw_activity = True

            if saw_activity and st in {"idle", "ready", "stopped", "waiting_job", "waiting", ""}:
                # Also make sure no turn is still marked running in turns.jsonl.
                turns = self._read_round_turns(agent=agent)
                still_running = any(str(t.get("status") or "").lower() == "running" for t in turns)
                if not still_running:
                    time.sleep(0.9)
                    last_state = self.api.state()
                    last_live = self._api_live_tail(agent, tail=500)
                    return True, last_state, last_live
            time.sleep(0.8)

        return False, last_state, last_live

    def _wait_team_idle(self, agents: Sequence[str], *, timeout: float = 90.0) -> Dict[str, Any]:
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

    def _open_settings(self, page: Any) -> bool:
        if self._settings_is_open(page):
            return True
        account_btn = page.locator('[data-app-rail-item="account"]')
        if self._safe_click(account_btn, timeout=2500):
            page.wait_for_timeout(350)
            menu_settings = page.locator('[role="menuitem"]').filter(
                has_text=re.compile(r"^Settings$|^设置$|Settings|设置", re.I)
            )
            if self._safe_click(menu_settings, timeout=2500):
                page.wait_for_timeout(650)
                if self._settings_is_open(page):
                    return True
            page.keyboard.press("Escape")
            page.wait_for_timeout(150)
        for sel in (
            page.locator('[data-app-rail-item="settings"]'),
            page.locator('button[aria-label="Settings"], button[aria-label="设置"]'),
        ):
            if self._safe_click(sel, timeout=1500):
                page.wait_for_timeout(600)
                if self._settings_is_open(page):
                    return True
        return self._settings_is_open(page)

    def _settings_is_open(self, page: Any) -> bool:
        try:
            shell = page.locator(".settings-view-shell")
            return shell.count() > 0 and shell.first.is_visible(timeout=500)
        except Exception:
            return False

    def _close_settings(self, page: Any) -> None:
        if not self._settings_is_open(page):
            return
        for sel in (
            page.locator(
                '.settings-view-shell button[aria-label*="Back" i], '
                '.settings-view-shell button:has-text("Back"), '
                '.settings-view-shell button:has-text("返回")'
            ),
            page.locator(".settings-view-shell aside button, .settings-view-shell header button").first,
        ):
            if self._safe_click(sel, timeout=1500):
                page.wait_for_timeout(450)
                if not self._settings_is_open(page):
                    return
        self._close_overlays(page, presses=2)

    def _set_theme(self, page: Any, target: str) -> bool:
        """Switch UI theme ('light' or 'dark') via Settings -> Appearance."""
        if not self._open_settings(page):
            return False
        try:
            self._safe_click(
                page.locator(
                    '.settings-view-shell button:has-text("Appearance"), '
                    '.settings-view-shell button:has-text("外观")'
                ),
                timeout=2000,
            )
            page.wait_for_timeout(500)
            pat = re.compile(r"^light$|浅色", re.I) if target == "light" else re.compile(r"^dark$|深色", re.I)
            clicked = self._safe_click(
                page.locator(".settings-view-shell").get_by_role("button", name=pat),
                timeout=2000,
            )
            if not clicked:
                clicked = self._safe_click(
                    page.locator(".settings-view-shell").get_by_role("radio", name=pat),
                    timeout=1500,
                )
            page.wait_for_timeout(450)
            return clicked
        finally:
            self._close_settings(page)

    def _open_agent_settings_modal(self, page: Any, agent_id: str) -> Optional[Any]:
        """Select `agent_id` and open its Agent Settings modal, returning the dialog locator."""
        self._close_overlays(page, presses=2)
        self._open_agent_chat(page, agent_id)
        page.wait_for_timeout(400)

        opened = False
        for trigger in (
            page.locator('[data-testid="orch-agent-settings-trigger"]'),
            page.locator('button[aria-label*="Agent Settings" i], button[title*="Agent Settings" i]'),
            page.locator('[data-composer-action="orch-agent-settings"], button[data-action-id="orch-agent-settings"]'),
        ):
            if self._safe_click(trigger, timeout=1800):
                page.wait_for_timeout(500)
                if page.locator('[role="dialog"]').count() > 0:
                    opened = True
                    break

        if not opened:
            # Fallback: right-click roster card -> Agent Settings
            card = page.get_by_test_id(f"orch-roster-agent-{agent_id}")
            if card.count() > 0:
                try:
                    card.first.scroll_into_view_if_needed(timeout=2000)
                    card.first.click(button="right", timeout=2500)
                    page.wait_for_timeout(350)
                    menu_item = page.locator('[role="menuitem"]').filter(
                        has_text=re.compile(r"Agent Settings", re.I)
                    )
                    if menu_item.count() == 0:
                        card.first.evaluate(
                            """el => {
                              const r = el.getBoundingClientRect();
                              el.dispatchEvent(new MouseEvent('contextmenu', {
                                bubbles: true, cancelable: true, view: window, button: 2,
                                clientX: r.left + r.width / 2, clientY: r.top + r.height / 2
                              }));
                            }"""
                        )
                        page.wait_for_timeout(350)
                    if self._safe_click(
                        page.locator('[role="menuitem"]').filter(has_text=re.compile(r"Agent Settings", re.I)),
                        timeout=2500,
                    ):
                        page.wait_for_timeout(500)
                        opened = page.locator('[role="dialog"]').count() > 0
                except Exception:
                    pass

        if not opened:
            return None
        dlg = page.locator('[role="dialog"]').filter(has_text=re.compile(r"Agent Settings", re.I))
        if dlg.count() > 0:
            return dlg.first
        return page.locator('[role="dialog"]').last

    # ------------------------------------------------------------------ Seed & Check 6 + 7

    def run_checks_6_and_7_rubric_and_worked_for(self, page: Any) -> None:
        group = "checks_6_7_rubric_and_worked_for"

        # 1. Seed A-1 assignment + propose & approve Rubric v1 via real REST endpoints
        #    reproducing the exact r001 flow where ORCH notifies manager of user rubric edit/approval.
        code_a1, resp_a1 = self.api.post_json(
            "api/assignments",
            {
                "action": "upsert",
                "id": "A-1",
                "title": "Verify calculator edge cases and unit test coverage",
                "description": (
                    "Inspect app/calculator.py and tests/test_calculator.py, dispatch verification of A-1 "
                    "to worker-1 using send_message (ask worker-1 to inspect app/calculator.py and report back "
                    "in 2 short lines), and reply with a concise 2-paragraph status summary."
                ),
                "status": "current",
                "assignees": ["worker-1"],
                "artifacts": ["app/calculator.py", "tests/test_calculator.py"],
            },
        )
        rubric_md = (
            "- Correctness\n"
            "  - Arithmetic operations match unit tests\n"
            "  - Division by zero raises ZeroDivisionError\n"
            "- Code Quality\n"
            "  - Clean type annotations and concise helpers\n"
        )
        prev_mgr_live = self._live_items_count("manager")
        prev_mgr_turns = len(self._read_round_turns(agent="manager"))

        code_edit, resp_edit = self.api.post_json(
            "api/rubrics",
            {
                "action": "edit",
                "assignment_id": "A-1",
                "markdown": rubric_md,
                "reason": "Initial Pass-3 Module 1 rubric",
            },
        )
        # Approve if pending_version is set (propose_rubric by USER may leave v1 pending or auto-approved).
        st_after_edit = self.api.state()
        rubrics_map = st_after_edit.get("rubrics") or {}
        pending_ver = 0
        for r_obj in (rubrics_map.values() if isinstance(rubrics_map, dict) else []):
            if isinstance(r_obj, dict) and r_obj.get("assignment_id") == "A-1":
                pending_ver = int(r_obj.get("pending_version") or 0)
                break
        code_appr, resp_appr = 200, {"skipped": "already_approved"}
        if pending_ver > 0:
            code_appr, resp_appr = self.api.post_json(
                "api/rubrics",
                {
                    "action": "approve",
                    "assignment_id": "A-1",
                    "version": pending_ver,
                },
            )

        seeded_ok = (code_a1 == 200) and (code_edit == 200) and (code_appr == 200)
        self.record(
            group,
            "seed_a1_and_rubric_v1",
            seeded_ok,
            detail=f"a1={code_a1} edit={code_edit} approve={code_appr} pending_ver={pending_ver}",
        )

        # Wait for Manager's real r001 turn triggered by ORCH rubric notification to settle.
        settled, _, live_mgr = self._wait_agent_turn_settled(
            "manager",
            prev_live_len=prev_mgr_live,
            prev_turn_count=prev_mgr_turns,
            timeout=self.turn_timeout_s,
            auto_answer_gates=True,
        )
        # If manager dispatched worker-1 during r001, wait for worker-1 and manager's follow-up to settle too.
        self._wait_team_idle(["manager", "worker-1"], timeout=self.turn_timeout_s)

        # Check 7a: <run_dir>/rubrics/A-1.md exists on disk with clean Markdown & zero raw JSON dumps.
        rubric_file = self.run_dir / "rubrics" / "A-1.md"
        rubric_file_text = rubric_file.read_text(encoding="utf-8", errors="replace") if rubric_file.is_file() else ""
        rubric_file_ok = (
            rubric_file.is_file()
            and ("- Correctness" in rubric_file_text or "- " in rubric_file_text)
            and ('{"added":' not in rubric_file_text)
            and ('{"n1":' not in rubric_file_text)
        )
        self.record(
            group,
            "rubric_md_file_on_disk",
            rubric_file_ok,
            detail=f"path={rubric_file} exists={rubric_file.is_file()} len={len(rubric_file_text)}",
        )

        # Check 7b: Inspect /api/live?agent=manager&tail=500 AND rounds/r001/turns.jsonl
        live_mgr = self._api_live_tail("manager", tail=500)
        live_items = self.api.live_items(live_mgr)
        r001_turns = self._read_round_turns(agent="manager", round_name="r001")
        if not r001_turns:
            r001_turns = self._read_round_turns(agent="manager")

        input_texts: List[str] = []
        for it in live_items:
            if isinstance(it, dict) and str(it.get("kind") or it.get("k") or "").lower() == "input":
                txt = str(it.get("text") or it.get("s") or "")
                if txt:
                    input_texts.append(txt)
        for tr in r001_turns:
            inp_txt = str(tr.get("input") or "")
            if inp_txt:
                input_texts.append(inp_txt)

        combined_inputs = "\n".join(input_texts)
        has_nested_bullets = bool(
            re.search(r"(?m)^-\s+\S", combined_inputs)
            and re.search(r"(?m)^[ \t]{2,}-\s+\S", combined_inputs)
        )
        has_rubric_file_ref = "rubrics/A-1.md" in combined_inputs
        has_raw_json_dump = ('{"added":' in combined_inputs) or ('{"n1":' in combined_inputs)
        self.record(
            group,
            "rubric_notification_clean_markdown_no_raw_json",
            settled and has_nested_bullets and has_rubric_file_ref and (not has_raw_json_dump),
            detail=(
                f"settled={settled} r001_turns={len(r001_turns)} nested_bullets={has_nested_bullets} "
                f"rubric_ref={has_rubric_file_ref} raw_json_dump={has_raw_json_dump} "
                f"sample={combined_inputs[:260]!r}"
            ),
        )

        # Check 6a: stream_events("manager") has zero duplicate v1_prefix :out items ahead of turn_start.
        stream_epoch, stream_evs = self.server.board.stream_events("manager")
        first_turn_start_idx: Optional[int] = None
        seen_turn_starts: set[str] = set()
        out_before_first_start: List[Dict[str, Any]] = []
        out_ahead_of_own_start: List[Dict[str, Any]] = []
        out_counts_by_turn: Dict[str, int] = {}

        for idx, ev in enumerate(stream_evs):
            if not isinstance(ev, dict):
                continue
            kind = str(ev.get("kind") or "")
            turn = str(ev.get("turn") or "")
            block_id = str(ev.get("block_id") or "")
            if kind == "turn_start":
                if first_turn_start_idx is None:
                    first_turn_start_idx = idx
                if turn:
                    seen_turn_starts.add(turn)
            if block_id.endswith(":out"):
                if first_turn_start_idx is None:
                    out_before_first_start.append({"idx": idx, "turn": turn, "block_id": block_id})
                if turn and turn not in seen_turn_starts:
                    out_ahead_of_own_start.append({"idx": idx, "turn": turn, "block_id": block_id})
                if turn:
                    out_counts_by_turn[turn] = out_counts_by_turn.get(turn, 0) + 1

        duplicate_out_turns = {t: c for t, c in out_counts_by_turn.items() if c > 1}
        stream_clean = (
            len(stream_evs) > 0
            and len(out_before_first_start) == 0
            and len(out_ahead_of_own_start) == 0
            and len(duplicate_out_turns) == 0
        )
        self.record(
            group,
            "stream_events_zero_duplicate_v1_prefix_out",
            stream_clean,
            detail=(
                f"epoch={stream_epoch} total_events={len(stream_evs)} "
                f"before_first_start={out_before_first_start} "
                f"ahead_of_own_start={out_ahead_of_own_start} "
                f"duplicate_out_turns={duplicate_out_turns}"
            ),
        )

        # Check 6b: Open direct URL in headless Chromium (1440x900) and verify Manager's settled
        #           r001 turn displays BOTH "Worked for ..." bar AND visible assistant reply prose.
        page.goto(self.direct_url, wait_until="domcontentloaded", timeout=30000)
        page.get_by_test_id("orch-team-roster").wait_for(state="visible", timeout=20000)
        self._dismiss_onboarding(page)
        self._open_agent_chat(page, "manager")
        page.wait_for_timeout(1200)

        turn_dom_info = page.evaluate(
            """() => {
              const statusEls = Array.from(document.querySelectorAll('[data-native-chat-turn-status="settled"]'));
              const workedBars = statusEls.filter(el => /Worked for/i.test(el.innerText || el.textContent || ''));
              const mdEls = Array.from(document.querySelectorAll('.native-chat-markdown'));
              const visibleAssistantProse = [];
              for (const el of mdEls) {
                if (el.closest('[data-native-chat-user-bubble]')) continue;
                if (el.closest('[data-testid^="orch-input-card-"]')) continue;
                const r = el.getBoundingClientRect();
                const txt = (el.innerText || '').trim();
                if (r.width > 0 && r.height > 0 && txt.length > 0) {
                  visibleAssistantProse.push(txt.slice(0, 200));
                }
              }
              // Check every worked bar has visible assistant reply prose in its turn slice
              // (across virtualized [data-index] rows between this worked bar and the next worked bar).
              const isVisibleAssistantMd = (m) => {
                if (m.closest('[data-native-chat-user-bubble]')) return false;
                if (m.closest('[data-testid^="orch-input-card-"]')) return false;
                const r = m.getBoundingClientRect();
                return r.width > 0 && r.height > 0 && (m.innerText || '').trim().length > 0;
              };
              const indexedRows = Array.from(
                document.querySelectorAll('[data-native-chat-window] [data-index], [data-native-chat-waiting-index]')
              );
              const orphanedBars = [];
              for (let bIdx = 0; bIdx < workedBars.length; bIdx++) {
                const bar = workedBars[bIdx];
                const nextBar = workedBars[bIdx + 1] || null;
                let hasReply = false;
                const barRow = bar.closest('[data-index], [data-native-chat-waiting-index]');
                if (barRow && indexedRows.length > 0) {
                  const startPos = indexedRows.indexOf(barRow);
                  const nextRow = nextBar ? nextBar.closest('[data-index], [data-native-chat-waiting-index]') : null;
                  const endPos = nextRow ? indexedRows.indexOf(nextRow) : indexedRows.length;
                  for (let rPos = Math.max(0, startPos); rPos < (endPos > startPos ? endPos : indexedRows.length); rPos++) {
                    const rowMds = Array.from(indexedRows[rPos].querySelectorAll('.native-chat-markdown'));
                    if (rowMds.some(isVisibleAssistantMd)) {
                      hasReply = true;
                      break;
                    }
                  }
                } else {
                  const container = bar.parentElement?.parentElement || bar.parentElement;
                  if (container) {
                    const rowMds = Array.from(container.querySelectorAll('.native-chat-markdown'));
                    hasReply = rowMds.some(isVisibleAssistantMd);
                  }
                }
                if (!hasReply) {
                  orphanedBars.push((bar.innerText || '').trim());
                }
              }
              return {
                settled_count: statusEls.length,
                worked_bar_count: workedBars.length,
                worked_bar_texts: workedBars.map(b => (b.innerText || '').trim()),
                visible_assistant_prose_count: visibleAssistantProse.length,
                visible_assistant_prose_sample: visibleAssistantProse[0] || '',
                orphaned_worked_bars: orphanedBars,
              };
            }"""
        )

        worked_for_ok = (
            turn_dom_info["worked_bar_count"] >= 1
            and turn_dom_info["visible_assistant_prose_count"] >= 1
            and len(turn_dom_info["orphaned_worked_bars"]) == 0
        )
        self.record(
            group,
            "worked_for_bar_with_visible_assistant_reply",
            worked_for_ok,
            detail=json.dumps(turn_dom_info, ensure_ascii=False)[:420],
        )

    # ------------------------------------------------------------------ Check 1 + Check 5

    def run_checks_1_and_5_attribution_and_bubbles(self, page: Any) -> None:
        group = "checks_1_5_attribution_and_bubbles"

        # Ensure worker-1 received a From Manager task and reported back to Manager, AND Manager has a real user bubble.
        worker_turns_before = len(self._read_round_turns(agent="worker-1"))
        self._open_agent_chat(page, "manager")
        prev_mgr_live = self._live_items_count("manager")
        prev_mgr_turns = len(self._read_round_turns(agent="manager"))

        if worker_turns_before == 0:
            user_prompt = (
                "Dispatch a quick check of app/calculator.py to worker-1 via send_message "
                "(tell worker-1 to reply back to you in 1 short sentence), and reply to me with "
                "one short sentence confirming A-1 status."
            )
        else:
            user_prompt = "Reply with one short sentence confirming A-1 status."

        sent_ok = self._send_ui_chat_message(page, user_prompt)
        if not sent_ok:
            code, _ = self.api.command("Chat", agent="manager", text=user_prompt)
            sent_ok = code == 200

        self._wait_agent_turn_settled(
            "manager",
            prev_live_len=prev_mgr_live,
            prev_turn_count=prev_mgr_turns,
            timeout=self.turn_timeout_s,
            auto_answer_gates=True,
        )
        # Wait for worker-1 turn and any manager follow-up turn triggered by worker-1's report.
        self._wait_team_idle(["manager", "worker-1"], timeout=self.turn_timeout_s)

        # If manager still didn't dispatch worker-1 on its own, send one explicit follow-up so
        # both "From Manager" (in worker-1) and "From worker-1" (in manager) are exercised live.
        if len(self._read_round_turns(agent="worker-1")) == 0:
            prev_w = self._live_items_count("worker-1")
            prev_wt = len(self._read_round_turns(agent="worker-1"))
            prev_m = self._live_items_count("manager")
            self._send_ui_chat_message(
                page,
                "Please call send_message(to='worker-1', body='Inspect app/calculator.py and report back to manager in 1 short sentence.') now.",
            )
            self._wait_agent_turn_settled(
                "worker-1",
                prev_live_len=prev_w,
                prev_turn_count=prev_wt,
                timeout=self.turn_timeout_s,
            )
            self._wait_agent_turn_settled(
                "manager",
                prev_live_len=prev_m,
                timeout=self.turn_timeout_s,
            )
            self._wait_team_idle(["manager", "worker-1"], timeout=self.turn_timeout_s)

        # Switch to Light theme first for Check 1 + Check 5 Light assertions & screenshot 01.
        self._set_theme(page, "light")
        self._open_agent_chat(page, "manager")
        page.wait_for_timeout(900)

        # Inspect user bubble, forbidden "From User" labels, input attribution cards, and Light CSS vars.
        mgr_chat_audit = page.evaluate(
            """() => {
              const readVar = (el, name) => {
                let cur = el;
                while (cur) {
                  const val = getComputedStyle(cur).getPropertyValue(name).trim();
                  if (val) return val;
                  cur = cur.parentElement;
                }
                return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
              };

              const bubbles = Array.from(document.querySelectorAll('[data-native-chat-user-bubble]'));
              const visibleBubbles = bubbles.filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });

              const badges = Array.from(document.querySelectorAll('[data-testid="orch-input-attribution-badge"]'))
                .map(el => (el.innerText || '').trim());

              const chatSurface =
                document.querySelector('[data-native-chat-surface]') ||
                document.querySelector('.native-chat-surface') ||
                (visibleBubbles[0] ? visibleBubbles[0].closest('main, section, [class*="chat"]') : null) ||
                document.body;
              const chatText = (chatSurface.innerText || '');
              const forbiddenUserLabels = [];
              for (const pat of [/From User\\s*·\\s*Web/i, /\\bFrom User\\b/i, /来自用户/]) {
                const m = chatText.match(pat);
                if (m) forbiddenUserLabels.push(m[0]);
              }

              const cards = Array.from(document.querySelectorAll('[data-testid^="orch-input-card-"]')).map(el => {
                const cs = getComputedStyle(el);
                const badgeEl = el.querySelector('[data-testid="orch-input-attribution-badge"]');
                const prevHr = el.previousElementSibling && el.previousElementSibling.tagName === 'HR';
                const nextHr = el.nextElementSibling && el.nextElementSibling.tagName === 'HR';
                return {
                  testid: el.getAttribute('data-testid') || '',
                  senderRole: el.getAttribute('data-orch-sender-role') || '',
                  badge: badgeEl ? (badgeEl.innerText || '').trim() : '',
                  borderTopWidth: parseFloat(cs.borderTopWidth) || 0,
                  borderLeftWidth: parseFloat(cs.borderLeftWidth) || 0,
                  borderLeftColor: cs.borderLeftColor || '',
                  backgroundColor: cs.backgroundColor || '',
                  adjacentHr: Boolean(prevHr || nextHr),
                };
              });

              const refBubble = visibleBubbles[0] || chatSurface;
              return {
                user_bubble_count: visibleBubbles.length,
                forbidden_user_labels: forbiddenUserLabels,
                badges,
                cards,
                light_chat_user_mix: readVar(refBubble, '--chat-user-mix'),
                light_chat_user_border_mix: readVar(refBubble, '--chat-user-border-mix'),
                theme_class: document.documentElement.className,
              };
            }"""
        )

        shot_light = self.shot(page, "01-chat-attribution-and-turn-output-light.png")

        # 1a. No "From User" / "From User · Web" / "来自用户" above right-aligned user bubble
        no_from_user_ok = (
            mgr_chat_audit["user_bubble_count"] >= 1
            and len(mgr_chat_audit["forbidden_user_labels"]) == 0
        )
        self.record(
            group,
            "no_from_user_above_user_bubble",
            no_from_user_ok,
            detail=(
                f"user_bubbles={mgr_chat_audit['user_bubble_count']} "
                f"forbidden={mgr_chat_audit['forbidden_user_labels']} "
                f"badges={mgr_chat_audit['badges']}"
            ),
            screenshot=shot_light,
        )

        # 1b. Manager incoming System (rubric) + From worker-1 cards styled cleanly without <hr> dividers
        cards = mgr_chat_audit["cards"]
        has_system_card = any(
            ("orch" in c["testid"].lower() or "system" in c["testid"].lower() or re.search(r"system|orch|系统", c["badge"], re.I))
            for c in cards
        )
        has_worker_card = any(
            ("worker-1" in c["testid"].lower() or re.search(r"worker-1", c["badge"], re.I))
            for c in cards
        )
        all_cards_styled = len(cards) > 0 and all(
            c["borderTopWidth"] > 0
            and c["borderLeftWidth"] > 0
            and c["backgroundColor"] not in ("", "rgba(0, 0, 0, 0)", "transparent")
            and bool(c["badge"])
            and (not c["adjacentHr"])
            for c in cards
        )
        self.record(
            group,
            "manager_input_attribution_cards_styled",
            has_system_card and has_worker_card and all_cards_styled,
            detail=(
                f"system={has_system_card} worker1={has_worker_card} styled={all_cards_styled} "
                f"cards={json.dumps(cards, ensure_ascii=False)[:420]}"
            ),
            screenshot=shot_light,
        )

        # 1c. Worker-1 chat renders incoming "From Manager" inside OrchInputAttributionCard
        self._open_agent_chat(page, "worker-1")
        page.wait_for_timeout(800)
        worker_cards = page.evaluate(
            """() => Array.from(document.querySelectorAll('[data-testid^="orch-input-card-"]')).map(el => {
              const cs = getComputedStyle(el);
              const badgeEl = el.querySelector('[data-testid="orch-input-attribution-badge"]');
              const prevHr = el.previousElementSibling && el.previousElementSibling.tagName === 'HR';
              const nextHr = el.nextElementSibling && el.nextElementSibling.tagName === 'HR';
              return {
                testid: el.getAttribute('data-testid') || '',
                badge: badgeEl ? (badgeEl.innerText || '').trim() : '',
                borderTopWidth: parseFloat(cs.borderTopWidth) || 0,
                borderLeftWidth: parseFloat(cs.borderLeftWidth) || 0,
                backgroundColor: cs.backgroundColor || '',
                adjacentHr: Boolean(prevHr || nextHr),
              };
            })"""
        )
        has_mgr_card_in_worker = any(
            ("manager" in c["testid"].lower() or re.search(r"manager", c["badge"], re.I))
            and c["borderTopWidth"] > 0
            and c["borderLeftWidth"] > 0
            and c["backgroundColor"] not in ("", "rgba(0, 0, 0, 0)", "transparent")
            and (not c["adjacentHr"])
            for c in worker_cards
        )
        self.record(
            group,
            "worker_input_attribution_card_from_manager",
            has_mgr_card_in_worker,
            detail=f"worker_cards={json.dumps(worker_cards, ensure_ascii=False)[:380]}",
        )

        # 5. Softened user bubble CSS variables in Light (2.6% / 4.5%) and Dark (4.5% / 4%) themes
        self._set_theme(page, "dark")
        self._open_agent_chat(page, "manager")
        page.wait_for_timeout(800)
        dark_vars = page.evaluate(
            """() => {
              const readVar = (el, name) => {
                let cur = el;
                while (cur) {
                  const val = getComputedStyle(cur).getPropertyValue(name).trim();
                  if (val) return val;
                  cur = cur.parentElement;
                }
                return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
              };
              const bubble = document.querySelector('[data-native-chat-user-bubble]') || document.body;
              return {
                dark_chat_user_mix: readVar(bubble, '--chat-user-mix'),
                dark_chat_user_border_mix: readVar(bubble, '--chat-user-border-mix'),
                theme_class: document.documentElement.className,
              };
            }"""
        )
        shot_dark = self.shot(page, "02-chat-user-bubble-dark.png")

        light_mix_ok = mgr_chat_audit["light_chat_user_mix"] == "2.6%"
        light_border_ok = mgr_chat_audit["light_chat_user_border_mix"] == "4.5%"
        dark_mix_ok = dark_vars["dark_chat_user_mix"] == "4.5%"
        dark_border_ok = dark_vars["dark_chat_user_border_mix"] == "4%"
        self.record(
            group,
            "softened_user_bubble_light_and_dark_vars",
            light_mix_ok and light_border_ok and dark_mix_ok and dark_border_ok,
            detail=(
                f"light=({mgr_chat_audit['light_chat_user_mix']!r}, {mgr_chat_audit['light_chat_user_border_mix']!r}) "
                f"dark=({dark_vars['dark_chat_user_mix']!r}, {dark_vars['dark_chat_user_border_mix']!r})"
            ),
            screenshot=shot_dark,
        )

    # ------------------------------------------------------------------ Check 2

    def run_check_2_agent_settings_modal(self, page: Any) -> None:
        group = "check_2_agent_settings_modal"

        # 2a. Manager Agent Settings modal
        dlg_mgr = self._open_agent_settings_modal(page, "manager")
        if dlg_mgr is None:
            self.record(group, "manager_agent_settings_cleanup", False, detail="Could not open manager Agent Settings modal")
        else:
            page.wait_for_timeout(500)
            mgr_info = dlg_mgr.evaluate(
                """el => {
                  const box = el.getBoundingClientRect();
                  const rows = {};
                  for (const dt of Array.from(el.querySelectorAll('dl dt'))) {
                    const label = (dt.innerText || '').trim();
                    const dd = dt.nextElementSibling;
                    rows[label] = dd ? (dd.innerText || '').trim() : '';
                  }
                  const buttons = Array.from(el.querySelectorAll('button')).map(b => (b.innerText || '').trim());
                  const fullText = (el.innerText || '');
                  return {
                    width: Math.round(box.width),
                    rows,
                    buttons,
                    hasJobsHeading: /Active\\s*&\\s*Recent\\s*Jobs/i.test(fullText),
                    hasNoJobsText: /\\bNo jobs\\b/i.test(fullText),
                    fullText: fullText.slice(0, 700),
                  };
                }"""
            )
            shot_mgr = self.shot(page, "03-agent-settings-manager.png")
            rows = mgr_info["rows"]
            btns_lower = [b.lower() for b in mgr_info["buttons"]]
            model_val = rows.get("Model", "")
            backups_val = rows.get("Backups", "")
            mgr_ok = (
                mgr_info["width"] >= 540
                and ("Tier" not in rows)
                and (not mgr_info["hasJobsHeading"])
                and (not mgr_info["hasNoJobsText"])
                and ("Summary" not in rows)
                and ("Assignment" in rows)
                and not any("compact session" in b for b in btns_lower)
                and not any("reset session" in b for b in btns_lower)
                and bool(PROVIDER_HINT_RE.search(model_val))
                and bool(PROVIDER_HINT_RE.search(backups_val))
                and not bool(RAW_MODEL_ID_RE.search(model_val))
                and not bool(RAW_MODEL_ID_RE.search(backups_val))
            )
            self.record(
                group,
                "manager_agent_settings_cleanup",
                mgr_ok,
                detail=(
                    f"width={mgr_info['width']} rows={list(rows.keys())} "
                    f"hasJobs={mgr_info['hasJobsHeading']}/{mgr_info['hasNoJobsText']} "
                    f"model={model_val!r} backups={backups_val!r} buttons={mgr_info['buttons']}"
                ),
                screenshot=shot_mgr,
            )
            self._close_overlays(page, presses=2)

        # 2b. Worker-1 Agent Settings modal + native searchable Harness + Model picker popover
        dlg_w = self._open_agent_settings_modal(page, "worker-1")
        if dlg_w is None:
            self.record(group, "worker_agent_settings_and_native_picker", False, detail="Could not open worker-1 Agent Settings modal")
            return

        page.wait_for_timeout(500)
        worker_info = dlg_w.evaluate(
            """el => {
              const box = el.getBoundingClientRect();
              const rows = {};
              let tierHasDeepFastToggle = false;
              for (const dt of Array.from(el.querySelectorAll('dl dt'))) {
                const label = (dt.innerText || '').trim();
                const dd = dt.nextElementSibling;
                rows[label] = dd ? (dd.innerText || '').trim() : '';
                if (label === 'Tier' && dd) {
                  const group = dd.querySelector('[role="group"], [role="radiogroup"]') || dd;
                  const items = Array.from(group.querySelectorAll('button, [role="radio"]'))
                    .map(b => (b.innerText || '').trim().toLowerCase());
                  tierHasDeepFastToggle = items.some(t => t.includes('deep')) && items.some(t => t.includes('fast'));
                }
              }
              const buttons = Array.from(el.querySelectorAll('button')).map(b => (b.innerText || '').trim());
              return {
                width: Math.round(box.width),
                rows,
                tierHasDeepFastToggle,
                buttons,
              };
            }"""
        )

        # Click inline Model switcher inside the Model row to open Orca's native searchable Harness+Model popover.
        clicked_model_switcher = False
        for trigger in (
            dlg_w.locator('dl dt:has-text("Model") + dd button'),
            dlg_w.locator('[data-testid*="model-picker"], [data-testid*="model-switch"]'),
            dlg_w.locator('button[aria-haspopup]').filter(has_text=re.compile(r"gemini|claude|gpt|qwen|switch|model", re.I)),
            dlg_w.locator('button:has-text("Switch Model")'),
        ):
            if self._safe_click(trigger, timeout=2000):
                clicked_model_switcher = True
                page.wait_for_timeout(500)
                break

        cmdk_input = page.locator("[cmdk-input]")
        cmdk_visible = False
        try:
            cmdk_input.first.wait_for(state="visible", timeout=4000)
            cmdk_visible = cmdk_input.first.is_visible()
        except Exception:
            cmdk_visible = False

        shot_worker = self.shot(page, "04-agent-settings-worker-native-picker.png")
        w_rows = worker_info["rows"]
        w_btns_lower = [b.lower() for b in worker_info["buttons"]]
        w_model = w_rows.get("Model", "")
        w_backups = w_rows.get("Backups", "")

        worker_ok = (
            worker_info["width"] >= 540
            and ("Tier" in w_rows)
            and bool(worker_info["tierHasDeepFastToggle"])
            and ("Summary" not in w_rows)
            and ("Assignment" in w_rows)
            and not any("compact session" in b for b in w_btns_lower)
            and not any("reset session" in b for b in w_btns_lower)
            and bool(PROVIDER_HINT_RE.search(w_model))
            and bool(PROVIDER_HINT_RE.search(w_backups))
            and not bool(RAW_MODEL_ID_RE.search(w_model))
            and not bool(RAW_MODEL_ID_RE.search(w_backups))
            and clicked_model_switcher
            and cmdk_visible
        )
        self.record(
            group,
            "worker_agent_settings_and_native_picker",
            worker_ok,
            detail=(
                f"width={worker_info['width']} tierToggle={worker_info['tierHasDeepFastToggle']} "
                f"rows={list(w_rows.keys())} model={w_model!r} backups={w_backups!r} "
                f"clickedSwitcher={clicked_model_switcher} cmdkVisible={cmdk_visible}"
            ),
            screenshot=shot_worker,
        )
        self._close_overlays(page, presses=3)

    # ------------------------------------------------------------------ Check 3

    def run_check_3_context_usage_popover(self, page: Any) -> None:
        group = "check_3_context_usage_popover"
        self._close_overlays(page, presses=2)
        self._open_agent_chat(page, "manager")
        page.wait_for_timeout(400)

        ring_btn = page.get_by_test_id("orch-context-usage-ring-trigger")
        if not self._safe_click(ring_btn, timeout=4000):
            self.record(group, "context_usage_popover_cleanup", False, detail="Context usage ring trigger not visible")
            return

        page.wait_for_timeout(500)
        pop_audit = page.evaluate(
            """() => {
              const pop =
                document.querySelector('[data-radix-popper-content-wrapper]') ||
                document.querySelector('[data-slot="popover-content"]') ||
                document.querySelector('[role="dialog"]');
              if (!pop) return { found: false };

              const text = pop.innerText || '';
              const hasMessagesRow = /(?:^|\\n)\\s*Messages\\s+/i.test(text);
              const compactBtn = pop.querySelector('[data-testid="orch-context-compact-now"]');
              const compactVisible = Boolean(
                compactBtn && compactBtn.getBoundingClientRect().width > 0 && compactBtn.getBoundingClientRect().height > 0
              );

              const checkNoWrap = (el) => {
                const scrollOverflow = el.scrollHeight > el.clientHeight + 2;
                let lineCount = 1;
                const range = document.createRange();
                const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
                let node;
                while ((node = walker.nextNode())) {
                  if (!(node.nodeValue || '').trim()) continue;
                  range.selectNodeContents(node);
                  const rects = Array.from(range.getClientRects()).filter(r => r.width > 0 && r.height > 0);
                  if (rects.length > lineCount) lineCount = rects.length;
                }
                const h = Math.round(el.getBoundingClientRect().height);
                return {
                  text: (el.innerText || '').trim(),
                  scrollOverflow,
                  lineCount,
                  height: h,
                  wrapped: scrollOverflow || lineCount > 1,
                };
              };

              const labels = Array.from(pop.querySelectorAll('label')).map(checkNoWrap);
              const presets = ['128k', '200k', '400k', '1M'].map(lbl => {
                const el =
                  pop.querySelector(`[data-testid="orch-context-preset-${lbl}"]`) ||
                  Array.from(pop.querySelectorAll('button')).find(b => (b.innerText || '').trim() === lbl);
                return el ? checkNoWrap(el) : { text: lbl, missing: true, wrapped: true };
              });

              return {
                found: true,
                hasMessagesRow,
                compactVisible,
                compactCount: pop.querySelectorAll('[data-testid="orch-context-compact-now"]').length,
                labels,
                presets,
                textSample: text.slice(0, 320),
              };
            }"""
        )

        # Click Set button and verify [data-testid="orch-context-feedback"] appears cleanly.
        clicked_set = False
        for set_btn in (
            page.get_by_test_id("orch-context-threshold-apply"),
            page.get_by_test_id("orch-context-window-apply"),
            page.locator('[data-radix-popper-content-wrapper] button:has-text("Set")'),
        ):
            if self._safe_click(set_btn, timeout=2000):
                clicked_set = True
                break

        feedback_text = ""
        if clicked_set:
            fb = page.get_by_test_id("orch-context-feedback")
            try:
                fb.first.wait_for(state="visible", timeout=5000)
                feedback_text = (fb.first.inner_text() or "").strip()
            except Exception:
                feedback_text = ""

        shot_ctx = self.shot(page, "05-context-usage-popover.png")

        labels_ok = bool(pop_audit.get("found")) and all(not l.get("wrapped") for l in pop_audit.get("labels", []))
        presets_ok = bool(pop_audit.get("found")) and all(
            (not p.get("missing")) and (not p.get("wrapped")) for p in pop_audit.get("presets", [])
        )
        ctx_ok = (
            bool(pop_audit.get("found"))
            and (not pop_audit.get("hasMessagesRow"))
            and (not pop_audit.get("compactVisible"))
            and (pop_audit.get("compactCount", 1) == 0)
            and labels_ok
            and presets_ok
            and clicked_set
            and bool(feedback_text)
        )
        self.record(
            group,
            "context_usage_popover_cleanup",
            ctx_ok,
            detail=(
                f"found={pop_audit.get('found')} hasMessages={pop_audit.get('hasMessagesRow')} "
                f"compactCount={pop_audit.get('compactCount')} labelsOk={labels_ok} presetsOk={presets_ok} "
                f"clickedSet={clicked_set} feedback={feedback_text!r} "
                f"presets={pop_audit.get('presets')}"
            ),
            screenshot=shot_ctx,
        )
        self._close_overlays(page, presses=2)

    # ------------------------------------------------------------------ Check 4

    def run_check_4_open_copy_in_terminal_subpath(self, proxy_page: Any) -> None:
        group = "check_4_open_copy_in_terminal"
        terminal_ws_urls: List[str] = []

        def _on_ws(ws: Any) -> None:
            url = str(getattr(ws, "url", "") or "")
            if "/api/ws/terminal" in url:
                terminal_ws_urls.append(url)

        proxy_page.on("websocket", _on_ws)

        proxy_page.goto(self.proxy_url, wait_until="domcontentloaded", timeout=30000)
        proxy_page.get_by_test_id("orch-team-roster").wait_for(state="visible", timeout=20000)
        self._dismiss_onboarding(proxy_page)
        self._open_agent_chat(proxy_page, "manager")
        proxy_page.wait_for_timeout(800)

        btn = proxy_page.locator('button[aria-label="Open a copy in terminal"]')
        clicked = self._safe_click(btn, timeout=5000)
        if not clicked:
            shot_fail = self.shot(proxy_page, "06-open-copy-in-terminal-subpath.png")
            self.record(
                group,
                "open_copy_in_terminal_web_mode",
                False,
                detail='Button button[aria-label="Open a copy in terminal"] not found or not visible on subpath proxy',
                screenshot=shot_fail,
            )
            return

        # Wait for xterm terminal tab to mount & connect to /api/ws/terminal
        xterm_visible = False
        try:
            proxy_page.locator(".xterm-screen, .xterm, .xterm-rows").first.wait_for(state="visible", timeout=12000)
            xterm_visible = True
        except Exception:
            xterm_visible = False

        proxy_page.wait_for_timeout(1800)

        # Optionally send a quick echo marker to prove live interactive PTY output in xterm rows.
        if xterm_visible:
            try:
                screen = (
                    proxy_page.locator(".xterm-screen").first
                    if proxy_page.locator(".xterm-screen").count() > 0
                    else proxy_page.locator(".xterm").first
                )
                screen.click(timeout=2500)
                proxy_page.wait_for_timeout(200)
                proxy_page.keyboard.type("echo PASS3_TERM_OK", delay=15)
                proxy_page.keyboard.press("Enter")
                proxy_page.wait_for_timeout(1500)
            except Exception:
                pass

        dom_check = proxy_page.evaluate(
            """() => {
              const rows = Array.from(document.querySelectorAll('.xterm-rows'));
              const xtermText = rows.map(r => r.innerText || r.textContent || '').join('\\n').trim();
              const bodyText = (document.body.innerText || '');
              const badToasts = [];
              for (const pat of [/server connection/i, /cannot be opened/i]) {
                const m = bodyText.match(pat);
                if (m) badToasts.push(m[0]);
              }
              return {
                xterm_rows_count: rows.length,
                xterm_text_len: xtermText.length,
                xterm_has_marker: xtermText.includes('PASS3_TERM_OK'),
                xterm_sample: xtermText.slice(-240),
                bad_toasts: badToasts,
              };
            }"""
        )
        shot_term = self.shot(proxy_page, "06-open-copy-in-terminal-subpath.png")

        expected_ws_prefix = f"/proxy/{self.port}/api/ws/terminal"
        ws_connected = any(expected_ws_prefix in u for u in terminal_ws_urls)
        ok = (
            xterm_visible
            and ws_connected
            and dom_check["xterm_rows_count"] > 0
            and dom_check["xterm_text_len"] > 0
            and len(dom_check["bad_toasts"]) == 0
        )
        self.record(
            group,
            "open_copy_in_terminal_web_mode",
            ok,
            detail=(
                f"xterm_visible={xterm_visible} ws_urls={terminal_ws_urls} "
                f"rows={dom_check['xterm_rows_count']} len={dom_check['xterm_text_len']} "
                f"marker={dom_check['xterm_has_marker']} bad_toasts={dom_check['bad_toasts']}"
            ),
            screenshot=shot_term,
        )

    # ------------------------------------------------------------------ Run All

    def run_all(self) -> Dict[str, Any]:
        from playwright.sync_api import sync_playwright

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, args=["--no-sandbox"])
            try:
                ctx_direct = browser.new_context(viewport={"width": 1440, "height": 900})
                page_direct = ctx_direct.new_page()
                self.telemetry_direct.attach(page_direct)
                try:
                    self.run_checks_6_and_7_rubric_and_worked_for(page_direct)
                    self.run_checks_1_and_5_attribution_and_bubbles(page_direct)
                    self.run_check_2_agent_settings_modal(page_direct)
                    self.run_check_3_context_usage_popover(page_direct)
                finally:
                    ctx_direct.close()

                ctx_proxy = browser.new_context(viewport={"width": 1440, "height": 900})
                page_proxy = ctx_proxy.new_page()
                self.telemetry_proxy.attach(page_proxy)
                try:
                    self.run_check_4_open_copy_in_terminal_subpath(page_proxy)
                finally:
                    ctx_proxy.close()
            finally:
                browser.close()

        console_errors = self.telemetry_direct.console_errors + self.telemetry_proxy.console_errors
        page_errors = self.telemetry_direct.page_errors + self.telemetry_proxy.page_errors
        http_errors = self.telemetry_direct.http_errors + self.telemetry_proxy.http_errors
        prefix_leaks = list(self.telemetry_proxy.prefix_leaks)

        self.record(
            "telemetry",
            "zero_console_page_http_and_prefix_errors",
            len(console_errors) == 0
            and len(page_errors) == 0
            and len(http_errors) == 0
            and len(prefix_leaks) == 0,
            detail=(
                f"console={len(console_errors)} page={len(page_errors)} "
                f"http={len(http_errors)} prefix_leaks={len(prefix_leaks)}"
            ),
        )

        pass_count = sum(1 for c in self.checks if c.passed)
        fail_count = sum(1 for c in self.checks if not c.passed)
        return {
            "ok": fail_count == 0,
            "pass_count": pass_count,
            "fail_count": fail_count,
            "checks": [c.to_dict() for c in self.checks],
            "console_errors": console_errors,
            "page_errors": page_errors,
            "http_errors": http_errors,
            "prefix_leaks": prefix_leaks,
            "screenshots": list(self.screenshots),
        }


def run_verification(
    *,
    host: str = DEFAULT_HOST,
    port: int = DEFAULT_PORT,
    proxy_port: int = DEFAULT_PROXY_PORT,
    root: Path = DEFAULT_ROOT,
    out_dir: Path = DEFAULT_OUT_DIR,
    turn_timeout_s: float = 150.0,
    keep_root: bool = False,
) -> Dict[str, Any]:
    port, proxy_port, resolved_root, hub_registry_path = enforce_safety_guards(
        port=port,
        proxy_port=proxy_port,
        root=root,
    )

    started_ts = time.monotonic()
    started_utc = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    global_hub_before = _sha256_or_none(GLOBAL_HUB_REGISTRY)

    srv: Optional[Any] = None
    report: Dict[str, Any] = {
        "ok": False,
        "pass_count": 0,
        "fail_count": 0,
        "checks": [],
        "console_errors": [],
        "page_errors": [],
        "http_errors": [],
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
            seed_fixtures=False,
            auto_start_goal=False,
        )
        # Double-check hub_registry_path belongs inside resolved_root.
        enforce_safety_guards(
            port=port,
            proxy_port=proxy_port,
            root=resolved_root,
            hub_registry_path=Path(srv.hub_registry_path),
        )
        srv.start()
        verifier = Pass3Module1Verifier(
            server=srv,
            out_dir=out_dir,
            port=port,
            proxy_port=proxy_port,
            turn_timeout_s=turn_timeout_s,
        )
        report = verifier.run_all()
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
        # Wait briefly for sockets to release.
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            if not is_port_listening(port, host) and not is_port_listening(proxy_port, host):
                break
            time.sleep(0.2)
        if not keep_root and resolved_root.exists():
            shutil.rmtree(resolved_root, ignore_errors=True)

    port_closed = not is_port_listening(port, host)
    proxy_port_closed = not is_port_listening(proxy_port, host)
    global_hub_after = _sha256_or_none(GLOBAL_HUB_REGISTRY)
    hub_unchanged = global_hub_before == global_hub_after
    root_cleaned = keep_root or (not resolved_root.exists())
    isolation_ok = port_closed and proxy_port_closed and hub_unchanged and root_cleaned

    teardown_check = Module1Check(
        group="isolation",
        name="teardown_ports_closed_and_hub_unchanged",
        passed=isolation_ok,
        detail=(
            f"port_{port}_closed={port_closed} proxy_port_{proxy_port}_closed={proxy_port_closed} "
            f"global_hub_unchanged={hub_unchanged} root_cleaned={root_cleaned}"
        ),
    )
    report.setdefault("checks", []).append(teardown_check.to_dict())
    if fatal_error:
        report["checks"].append(
            Module1Check(group="runtime", name="no_fatal_exception", passed=False, detail=fatal_error).to_dict()
        )

    report["pass_count"] = sum(1 for c in report["checks"] if c.get("passed"))
    report["fail_count"] = sum(1 for c in report["checks"] if not c.get("passed"))
    report["ok"] = (report["fail_count"] == 0) and isolation_ok and (not fatal_error)
    report["isolation"] = {
        "port_closed": port_closed,
        "proxy_port_closed": proxy_port_closed,
        "global_hub_projects_unchanged": hub_unchanged,
        "root_cleaned": root_cleaned,
        "hub_registry_path": str(hub_registry_path),
    }
    report["started_at_utc"] = started_utc
    report["finished_at_utc"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    report["duration_sec"] = round(time.monotonic() - started_ts, 2)

    out_dir.mkdir(parents=True, exist_ok=True)
    report_path = out_dir / "pass3-module1-report.json"
    report_path.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    report["report_path"] = str(report_path)
    return report


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Isolated Pass-3 Module 1 live browser & real-turn E2E verifier (port 8770 / proxy 8771)."
    )
    parser.add_argument("--host", default=DEFAULT_HOST, help=f"Bind host (default: {DEFAULT_HOST})")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help=f"Direct server port (default: {DEFAULT_PORT})")
    parser.add_argument(
        "--proxy-port",
        type=int,
        default=DEFAULT_PROXY_PORT,
        help=f"Subpath reverse proxy port (default: {DEFAULT_PROXY_PORT})",
    )
    parser.add_argument(
        "--root",
        type=Path,
        default=DEFAULT_ROOT,
        help=f"Isolated toy workspace root (default: {DEFAULT_ROOT})",
    )
    parser.add_argument(
        "--out-dir",
        type=Path,
        default=DEFAULT_OUT_DIR,
        help=f"Output directory for screenshots & pass3-module1-report.json (default: {DEFAULT_OUT_DIR})",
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


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    # Enforce strict port and directory safety guards BEFORE touching any socket or file.
    enforce_safety_guards(port=args.port, proxy_port=args.proxy_port, root=args.root)

    report = run_verification(
        host=args.host,
        port=args.port,
        proxy_port=args.proxy_port,
        root=args.root,
        out_dir=args.out_dir,
        turn_timeout_s=args.turn_timeout,
        keep_root=args.keep_root,
    )
    summary = {
        "ok": report.get("ok"),
        "pass_count": report.get("pass_count"),
        "fail_count": report.get("fail_count"),
        "duration_sec": report.get("duration_sec"),
        "isolation": report.get("isolation"),
        "console_errors": len(report.get("console_errors") or []),
        "page_errors": len(report.get("page_errors") or []),
        "http_errors": len(report.get("http_errors") or []),
        "prefix_leaks": len(report.get("prefix_leaks") or []),
        "screenshots_count": len(report.get("screenshots") or []),
        "report_path": report.get("report_path"),
    }
    print(json.dumps(summary, indent=2, ensure_ascii=False))
    return 0 if report.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
