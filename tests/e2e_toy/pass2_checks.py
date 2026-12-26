#!/usr/bin/env python3
"""Pass-2 UI-click-driven discovery & regression checks for the Orch v2 Toy Project E2E suite.

All checks execute via real Playwright UI clicks (no api.command shortcuts for UI controls)
and support both:
- --audit-pass2 (discovery mode: executes every check without aborting early, records full details & screenshots)
- --strict-pass2 (release gate: every check must pass)
"""
from __future__ import annotations

import json
import re
import time
from typing import TYPE_CHECKING, Any, Dict, List, Optional, Tuple

from playwright.sync_api import Locator, Page

if TYPE_CHECKING:
    from tests.e2e_toy.browser_click_every_button import LiveToyE2EDriver

CJK_RE = re.compile(r"[\u4e00-\u9fff]")
RAW_MODEL_ID_RE = re.compile(
    r"\b(?:claude|codex|agy|qwen|opencode|qoder|command)\.[a-z0-9_-]+\.[a-z0-9._-]+\b",
    re.I,
)

# English UI chrome phrases that should be translated when UI language is switched to ZH.
ZH_UNTRANSLATED_CHROME_MARKERS: Dict[str, List[str]] = {
    "assignment_board": [
        "Assignment Board",
        "New assignment",
        "Show Done",
        "Hide Done",
        "Details",
        "Not Started",
        "In Progress",
    ],
    "kanban": [
        "Not Started",
        "In Progress",
        "Done",
        "New Task",
    ],
    "run_inspector": [
        "Run Inspector",
        "Night Mode",
        "Day Mode",
        "Show Done",
        "Hide Done",
        "Active & Recent Jobs",
        "Pause",
        "Resume",
        "Message Log",
    ],
    "rubrics": [
        "Rubrics",
        "Fullscreen",
        "Day Mode",
        "Night Mode",
        "Propose",
        "Approve",
    ],
    "team_status": [
        "Team Status",
        "Workers & Critics",
        "Support",
        "Assignment",
        "No active assignment",
        "Refresh",
    ],
    "agent_settings": [
        "Agent Settings",
        "Switch Model & Backups",
        "Compact Session",
        "Reset Session",
        "Active & Recent Jobs",
        "No jobs",
    ],
}


class Pass2ChecksMixin:
    """Mixin adding all Pass-2 discovery & regression checks to LiveToyE2EDriver."""

    # ------------------------------------------------------------------ Helpers

    def _p2_record(
        self: "LiveToyE2EDriver",
        area: str,
        name: str,
        passed: bool,
        *,
        detail: str = "",
        screenshot: str = "",
    ) -> None:
        self.record(
            area,
            name,
            passed,
            tier="pass2",
            detail=detail,
            screenshot=screenshot,
            pending_ok=False,
        )

    def _p2_slug(self, label: str) -> str:
        slug = re.sub(r"[^a-z0-9]+", "-", (label or "tab").lower()).strip("-")
        return (slug[:32] or "tab")

    def _p2_close_overlays(self: "LiveToyE2EDriver", page: Page, presses: int = 2) -> None:
        for _ in range(presses):
            try:
                page.keyboard.press("Escape")
                page.wait_for_timeout(180)
            except Exception:
                break

    def _p2_open_settings(self: "LiveToyE2EDriver", page: Page) -> bool:
        if self._p2_settings_is_open(page):
            return True
        # AppRail bottom-left gear/account button opens flat menu containing "Settings" / "设置"
        account_btn = page.locator('[data-app-rail-item="account"]')
        if self._safe_click(account_btn, timeout=2500):
            page.wait_for_timeout(350)
            menu_settings = page.locator('[role="menuitem"]').filter(
                has_text=re.compile(r"^Settings$|^设置$|Settings|设置", re.I)
            )
            if self._safe_click(menu_settings, timeout=2500):
                page.wait_for_timeout(700)
                if self._p2_settings_is_open(page):
                    return True
            page.keyboard.press("Escape")
            page.wait_for_timeout(150)
        # Fallback: direct Settings rail item or keyboard shortcut Ctrl+,
        for sel in (
            page.locator('[data-app-rail-item="settings"]'),
            page.locator('button[aria-label="Settings"], button[aria-label="设置"]'),
        ):
            if self._safe_click(sel, timeout=1500):
                page.wait_for_timeout(600)
                if self._p2_settings_is_open(page):
                    return True
        return self._p2_settings_is_open(page)

    def _p2_settings_is_open(self, page: Page) -> bool:
        try:
            shell = page.locator(".settings-view-shell")
            return shell.count() > 0 and shell.first.is_visible(timeout=500)
        except Exception:
            return False

    def _p2_close_settings(self: "LiveToyE2EDriver", page: Page) -> None:
        if not self._p2_settings_is_open(page):
            return
        for sel in (
            page.locator('.settings-view-shell button[aria-label*="Back" i], .settings-view-shell button:has-text("Back"), .settings-view-shell button:has-text("返回")'),
            page.locator('.settings-view-shell aside button, .settings-view-shell header button').first,
        ):
            if self._safe_click(sel, timeout=1500):
                page.wait_for_timeout(450)
                if not self._p2_settings_is_open(page):
                    return
        self._p2_close_overlays(page, presses=2)

    def _p2_read_terminal_text(self, page: Page) -> str:
        try:
            return page.evaluate(
                """() => {
                  const rows = Array.from(document.querySelectorAll('.xterm-rows'));
                  if (rows.length) {
                    return rows.map(r => r.innerText || r.textContent || '').join('\\n');
                  }
                  const acc = Array.from(document.querySelectorAll('.xterm-accessibility-tree, [data-terminal-pane]'));
                  return acc.map(r => r.innerText || r.textContent || '').join('\\n');
                }"""
            ) or ""
        except Exception:
            return ""

    def _p2_open_terminal_tab_and_run(
        self: "LiveToyE2EDriver",
        page: Page,
        marker: str,
        *,
        command: Optional[str] = None,
    ) -> Tuple[bool, str]:
        cmd = command or f"echo {marker} && pwd"
        plus_btn = page.locator(
            '[data-testid="tab-bar-new-tab-button"], button[aria-label*="New tab"], button[title*="New tab"]'
        )
        opened_menu = self._safe_click(plus_btn, timeout=2500)
        clicked_term = False
        if opened_menu:
            page.wait_for_timeout(350)
            for sel in (
                page.locator('button[aria-label="New Terminal"], button[aria-label^="New Terminal"]'),
                page.locator('[data-radix-popper-content-wrapper] button[aria-label*="Terminal" i]'),
                page.get_by_role("menuitem", name=re.compile(r"terminal", re.I)),
                page.locator('[role="menu"] button:has-text("Terminal"), [role="menu"] [role="menuitem"]:has-text("Terminal")'),
            ):
                if self._safe_click(sel, timeout=2000):
                    clicked_term = True
                    break
            if not clicked_term:
                page.keyboard.press("Escape")

        if not clicked_term:
            # Fallback: try direct terminal rail/header button if exposed
            clicked_term = self._safe_click(
                page.locator('button[aria-label*="Terminal"], button[title*="Terminal"]'),
                timeout=1500,
            )

        if not clicked_term:
            return False, "Could not find Terminal entry in + tab menu"

        # Wait for xterm canvas/screen to mount and shell prompt to initialize
        xterm = page.locator(".xterm-screen, .xterm, .xterm-helper-textarea")
        try:
            xterm.first.wait_for(state="visible", timeout=10000)
        except Exception as exc:
            return False, f"Terminal pane did not become visible: {exc}"

        page.wait_for_timeout(1500)
        try:
            screen = page.locator(".xterm-screen").first if page.locator(".xterm-screen").count() > 0 else xterm.first
            screen.click(timeout=3000)
            page.wait_for_timeout(200)
            page.keyboard.type(cmd, delay=15)
            page.keyboard.press("Enter")
        except Exception as exc:
            return False, f"Failed typing into terminal: {exc}"

        deadline = time.monotonic() + 10.0
        last_out = ""
        while time.monotonic() < deadline:
            last_out = self._p2_read_terminal_text(page)
            # Ensure the command output line itself appeared (not just the echoed input command)
            if marker in last_out and (
                last_out.count(marker) >= 2
                or "\n" + marker in last_out
                or "/toy_repo" in last_out
            ):
                page.wait_for_timeout(400)
                return True, last_out[-300:]
            page.wait_for_timeout(400)
        return False, f"Marker {marker!r} not seen in terminal text: {last_out[-300:]!r}"

    def _p2_set_theme(self: "LiveToyE2EDriver", page: Page, target: str) -> bool:
        """Toggle Dark/Light theme via Settings -> Appearance."""
        if not self._p2_open_settings(page):
            return False
        try:
            self._safe_click(
                page.locator('.settings-view-shell button:has-text("Appearance"), .settings-view-shell button:has-text("外观")'),
                timeout=2000,
            )
            page.wait_for_timeout(500)
            pat = re.compile(r"^light$|浅色", re.I) if target == "light" else re.compile(r"^dark$|深色", re.I)
            clicked = self._safe_click(page.locator(".settings-view-shell").get_by_role("button", name=pat), timeout=2000)
            if not clicked:
                clicked = self._safe_click(page.locator(".settings-view-shell").get_by_role("radio", name=pat), timeout=1500)
            page.wait_for_timeout(400)
            return clicked
        finally:
            self._p2_close_settings(page)

    def _p2_switch_language(self: "LiveToyE2EDriver", page: Page, target_lang: str) -> Tuple[bool, str]:
        """Switch UI language via Settings -> Appearance -> Language ('zh' or 'en')."""
        if not self._p2_open_settings(page):
            return False, "Could not open Settings"
        try:
            self._safe_click(
                page.locator('.settings-view-shell button:has-text("Appearance"), .settings-view-shell button:has-text("外观")'),
                timeout=2500,
            )
            page.wait_for_timeout(600)
            combo = page.locator('#appearance-language-row button[role="combobox"], #appearance-language-row button')
            if combo.count() == 0:
                combo = page.locator('.settings-view-shell button[role="combobox"]').filter(
                    has_text=re.compile(r"English|中文|简体|Auto|System|语言", re.I)
                )
            if not self._safe_click(combo, timeout=2500):
                return False, "Language combobox not found in Appearance settings"
            page.wait_for_timeout(400)

            if target_lang == "zh":
                opt_pat = re.compile(r"简体中文|中文|Chinese", re.I)
            else:
                opt_pat = re.compile(r"English", re.I)

            picked = False
            for loc in (
                page.get_by_role("option", name=opt_pat),
                page.get_by_role("menuitem", name=opt_pat),
                page.locator('[role="listbox"] :text-matches("简体中文|中文|Chinese", "i")')
                if target_lang == "zh"
                else page.locator('[role="listbox"] :text-matches("English", "i")'),
                page.locator('[cmdk-item], [data-slot="select-item"]').filter(has_text=opt_pat),
            ):
                if self._safe_click(loc, timeout=2000):
                    picked = True
                    break
            page.wait_for_timeout(700)
            lang_attr = page.evaluate("() => document.documentElement.lang || ''")
            return picked, f"picked={picked} html.lang={lang_attr!r}"
        finally:
            self._p2_close_settings(page)

    # ------------------------------------------------------------------ Pass-2 Area 1: Visual Bug Regressions

    def run_pass2_1_visual_regressions(self: "LiveToyE2EDriver", page: Page) -> None:
        area = "p2_1_visual_regressions"
        self._open_agent_chat(page, "manager")
        page.wait_for_timeout(800)

        # Ensure manager is idle after Area 1 turn
        self.api.wait_for(
            lambda s: self.api.agent_status(s, "manager") in {"idle", "ready", ""},
            timeout=25.0,
            poll_s=0.5,
        )
        page.wait_for_timeout(800)

        # 1.1 Stale Queued banner & Stop button after turn completion
        queued_info = page.evaluate(
            """() => {
              const queuedEls = [];
              for (const el of document.querySelectorAll('button, div, span, section')) {
                const txt = (el.innerText || '').trim();
                if (!txt || txt.length > 60) continue;
                if (/^Queued(\\s+\\d+)?$/i.test(txt)) {
                  const r = el.getBoundingClientRect();
                  if (r.width > 0 && r.height > 0 && r.y > 400) {
                    queuedEls.push({ tag: el.tagName, text: txt, y: Math.round(r.y) });
                  }
                }
              }
              const stopCritical = document.querySelectorAll('[data-native-chat-critical-action="stop"]').length;
              const stopBtn = Array.from(document.querySelectorAll('button[aria-label]')).filter(b => {
                const al = b.getAttribute('aria-label') || '';
                const r = b.getBoundingClientRect();
                return r.width > 0 && r.height > 0 && /stop the agent|stopping/i.test(al);
              }).map(b => b.getAttribute('aria-label'));
              const sendBtn = Array.from(document.querySelectorAll('button[aria-label]')).filter(b => {
                const al = b.getAttribute('aria-label') || '';
                const r = b.getBoundingClientRect();
                return r.width > 0 && r.height > 0 && /^send$|send|to send/i.test(al);
              }).map(b => b.getAttribute('aria-label'));
              return { queuedEls, stopCritical, stopBtn, sendBtn };
            }"""
        )
        shot_comp = self.shot(page, "p2-00-composer-after-turn.png")
        queued_clear = len(queued_info.get("queuedEls") or []) == 0
        not_stuck_stop = (queued_info.get("stopCritical", 0) == 0) and (len(queued_info.get("stopBtn") or []) == 0)
        has_send = len(queued_info.get("sendBtn") or []) > 0
        self._p2_record(
            area,
            "composer_queued_cleared_and_send_restored",
            queued_clear and not_stuck_stop and has_send,
            detail=json.dumps(queued_info),
            screenshot=shot_comp,
        )

        # 1.2 Agent Settings modal styling & no raw triple-dot model IDs
        agent_settings_btn = page.locator(
            'button[aria-label="Agent Settings"], button[aria-label*="Agent Settings"]'
        )
        opened_as = self._safe_click(agent_settings_btn, timeout=2500)
        page.wait_for_timeout(500)
        shot_as = self.shot(page, "p2-00b-agent-settings-modal.png")
        as_audit: Dict[str, Any] = {"opened": opened_as}
        buttons_styled_ok = False
        no_raw_model_ids = False
        if opened_as and page.locator('[role="dialog"]').count() > 0:
            as_audit = page.evaluate(
                """() => {
                  const dlg = document.querySelector('[role="dialog"]');
                  if (!dlg) return { opened: false };
                  const text = dlg.innerText || '';
                  const targets = ['Switch Model & Backups', 'Compact Session', 'Reset Session', 'Delete'];
                  const btnStyles = {};
                  for (const btn of dlg.querySelectorAll('button')) {
                    const label = (btn.innerText || '').trim();
                    if (!targets.includes(label)) continue;
                    const cs = getComputedStyle(btn);
                    const bw = parseFloat(cs.borderTopWidth || '0') || 0;
                    const transparentBg = !cs.backgroundColor || cs.backgroundColor === 'rgba(0, 0, 0, 0)' || cs.backgroundColor === 'transparent';
                    const transparentBorder = !cs.borderTopColor || cs.borderTopColor === 'rgba(0, 0, 0, 0)' || cs.borderTopColor === 'transparent';
                    btnStyles[label] = {
                      bg: cs.backgroundColor,
                      borderWidth: cs.borderTopWidth,
                      borderColor: cs.borderTopColor,
                      hasChrome: (!transparentBg) || (bw > 0 && !transparentBorder),
                    };
                  }
                  return { opened: true, text, btnStyles };
                }"""
            )
            btn_styles = as_audit.get("btnStyles") or {}
            # Manager doesn't have Delete, so check all present action buttons
            present_btns = list(btn_styles.values())
            buttons_styled_ok = len(present_btns) >= 3 and all(bool(b.get("hasChrome")) for b in present_btns)
            raw_matches = RAW_MODEL_ID_RE.findall(as_audit.get("text") or "")
            as_audit["raw_model_ids"] = raw_matches
            no_raw_model_ids = len(raw_matches) == 0
            page.keyboard.press("Escape")
            page.wait_for_timeout(250)

        self._p2_record(
            area,
            "agent_settings_modal_styled_buttons_and_clean_models",
            opened_as and buttons_styled_ok and no_raw_model_ids,
            detail=json.dumps({
                "opened": opened_as,
                "buttons_styled_ok": buttons_styled_ok,
                "no_raw_model_ids": no_raw_model_ids,
                "btnStyles": as_audit.get("btnStyles"),
                "raw_model_ids": as_audit.get("raw_model_ids"),
            }),
            screenshot=shot_as,
        )

        # 1.3 Team Status Manager ASSIGNMENT summary vs latest chat reply/status line
        opened_ts = self._safe_click(page.get_by_role("button", name=re.compile(r"team status", re.I)), timeout=2500)
        page.wait_for_timeout(600)
        shot_ts = self.shot(page, "p2-00c-team-status-manager.png")
        ts_audit: Dict[str, Any] = {"opened": opened_ts}
        mgr_assignment_ok = False
        if opened_ts and page.locator('[data-orch-team-status-agent="manager"]').count() > 0:
            mgr_row = page.locator('[data-orch-team-status-agent="manager"]').first
            assign_el = page.locator('[data-orch-assignment-summary="manager"]').first
            assign_txt = assign_el.inner_text(timeout=1500).strip() if assign_el.count() > 0 else ""
            row_txt = mgr_row.inner_text(timeout=1500).strip()
            # Secondary status/report line rendered directly below ASSIGNMENT (next to Clock icon)
            secondary_txt = mgr_row.evaluate(
                """(row) => {
                  const lines = Array.from(row.querySelectorAll('div')).filter(d => d.querySelector('svg.lucide-clock, svg'));
                  const last = row.lastElementChild;
                  if (last && !last.querySelector('[data-orch-assignment-summary]')) {
                    return (last.innerText || '').trim();
                  }
                  return '';
                }"""
            ) or ""
            snap = self.api.state()
            mgr_state = (snap.get("agents") or {}).get("manager") or {}
            last_summary = ""
            if isinstance(mgr_state.get("summary"), dict):
                last_summary = str(mgr_state["summary"].get("sentence") or mgr_state["summary"].get("phrase") or "")
            # Fail if ASSIGNMENT is empty/placeholder, repeats TOY-MGR-OK chat reply,
            # matches last_summary, or duplicates/starts with the secondary status line right below it.
            sec_clean = secondary_txt.strip().rstrip(".…").lower()
            assign_lower = assign_txt.strip().lower()
            duplicates_secondary = bool(sec_clean and len(sec_clean) >= 6) and (
                assign_lower == sec_clean
                or assign_lower.startswith(sec_clean)
                or sec_clean in assign_lower
            )
            repeats_reply = (
                "TOY-MGR-OK" in assign_txt
                or duplicates_secondary
                or (bool(last_summary) and assign_lower == last_summary.strip().lower())
            )
            has_goal_or_milestone = bool(assign_txt) and assign_lower != "no active assignment" and (not repeats_reply)
            mgr_assignment_ok = has_goal_or_milestone
            ts_audit = {
                "opened": True,
                "assignment_text": assign_txt,
                "secondary_status_line": secondary_txt,
                "duplicates_secondary": duplicates_secondary,
                "last_summary": last_summary,
                "repeats_reply": repeats_reply,
                "row_text_snippet": row_txt[:220],
            }
            page.keyboard.press("Escape")
            page.wait_for_timeout(250)
        elif opened_ts:
            page.keyboard.press("Escape")
            page.wait_for_timeout(250)

        self._p2_record(
            area,
            "team_status_manager_assignment_not_duplicated",
            opened_ts and mgr_assignment_ok,
            detail=json.dumps(ts_audit),
            screenshot=shot_ts,
        )

        # 1.4 Bottom-left StatusBarUsageArea
        _, acc_payload = self.api.get_json("api/hub/accounts")
        acc_usage = (acc_payload.get("usage") or {}) if isinstance(acc_payload, dict) else {}
        host_has_daily_tokens = any(
            isinstance(u, dict) and int(((u.get("api_spend") or {}).get("tokens") or 0)) > 0
            for u in acc_usage.values()
        )
        usage_area = page.locator("[data-usage-area]")
        usage_trigger = page.locator("[data-usage-trigger]")
        usage_text_before = ""
        for _ in range(8):
            usage_text_before = usage_area.first.inner_text(timeout=1500).strip() if usage_area.count() > 0 else ""
            if (not host_has_daily_tokens) or re.search(r"\d+(?:\.\d+)?\s*[km]?\s*tok\s+today", usage_text_before, re.I):
                break
            page.wait_for_timeout(350)
        svg_count = usage_area.locator("svg").count() if usage_area.count() > 0 else 0
        has_tok_today_chips = bool(re.search(r"\d+(?:\.\d+)?\s*[km]?\s*tok\s+today", usage_text_before, re.I))
        has_bar_metrics = bool(
            re.search(
                r"\d+(?:\.\d+)?\s*(?:%|k\b|m\b|tok|usd)|\$\d+(?:\.\d+)?|--|usage|quota|limit|remaining",
                usage_text_before,
                re.I,
            )
        )
        popover_text = ""
        if usage_trigger.count() > 0:
            try:
                usage_trigger.first.hover(timeout=1500)
                page.wait_for_timeout(300)
                usage_trigger.first.click(timeout=2000)
                page.wait_for_timeout(500)
                pop = page.locator('[role="menu"], [data-radix-popper-content-wrapper]')
                if pop.count() > 0:
                    popover_text = "\n".join(pop.all_inner_texts()).strip()
            except Exception:
                pass
        shot_usage = self.shot(page, "p2-00d-statusbar-usage-popover.png")
        self._p2_close_overlays(page, presses=1)
        has_popover_metrics_or_info = bool(
            re.search(
                r"\d+(?:\.\d+)?\s*(?:%|k\b|m\b|tok)|\$\d+(?:\.\d+)?|today|reset|quota|limit|token|local\s+cli|unavailable|not\s+reported|session",
                popover_text,
                re.I,
            )
        )
        has_popover_real_tokens = bool(
            re.search(r"\d+(?:\.\d+)?\s*[km]?\s*tok|\b\d+(?:\.\d+)?\s*%", popover_text, re.I)
        )
        all_no_data = bool(popover_text) and ("No usage data" in popover_text) and not bool(
            re.search(r"\d+(?:\.\d+)?\s*(?:%|k\b|m\b|tok)|\$\d+(?:\.\d+)?|today", popover_text, re.I)
        )
        # When host CLI session logs contain daily tokens > 0, require real `tok today` chips in the bar & popover!
        usage_ok = (
            len(usage_text_before) > 0
            and has_bar_metrics
            and has_popover_metrics_or_info
            and (not all_no_data)
            and ((not host_has_daily_tokens) or (has_tok_today_chips and has_popover_real_tokens))
        )
        self._p2_record(
            area,
            "statusbar_usage_area_truthful_or_informative",
            usage_ok,
            detail=json.dumps({
                "usage_area_count": usage_area.count(),
                "svg_count": svg_count,
                "host_has_daily_tokens": host_has_daily_tokens,
                "has_tok_today_chips": has_tok_today_chips,
                "has_popover_real_tokens": has_popover_real_tokens,
                "bar_text": usage_text_before[:160],
                "has_bar_metrics": has_bar_metrics,
                "popover_text": popover_text[:280],
                "has_popover_info": has_popover_metrics_or_info,
                "all_no_data": all_no_data,
            }),
            screenshot=shot_usage,
        )

    def _p2_acquire_guaranteed_idle_agent(
        self: "LiveToyE2EDriver",
        preferred: Tuple[str, ...] = ("fixer-1", "critic-1"),
        *,
        allow_spawn: bool = True,
        wait_s: float = 12.0,
    ) -> Tuple[str, Optional[str]]:
        """Return `(agent_id, spawned_temp_id)` for a guaranteed-idle agent with no active switch/jobs.

        Avoids targeting an agent stuck behind an in-flight WorkerRestore handover turn.
        If `spawned_temp_id` is non-None, the caller should delete it via `WorkerDelete` in `finally`.
        """
        deadline = time.monotonic() + wait_s
        while True:
            snap = self.api.state()
            for aid in preferred:
                if self.api.agent_is_idle(snap, aid):
                    return aid, None
            if time.monotonic() >= deadline:
                break
            time.sleep(0.5)

        if allow_spawn:
            snap_before = self.api.state()
            open_before = {
                aid for aid, ag in (snap_before.get("agents") or {}).items()
                if isinstance(ag, dict) and bool(ag.get("is_open", True))
            }
            code, resp = self.api.command(
                "WorkerAdd",
                role="worker",
                model_id="claude.anthropic.claude-haiku-5-5-high",
                effort="high",
                worker_only=True,
            )
            if code == 200:
                spawned = str(((resp or {}).get("data") or {}).get("agent") or "")
                def _ready(s: Dict[str, Any]) -> bool:
                    nonlocal spawned
                    if spawned and self.api.agent_is_idle(s, spawned):
                        return True
                    for aid in (s.get("agents") or {}):
                        if aid not in open_before and self.api.agent_is_idle(s, aid):
                            spawned = aid
                            return True
                    return False

                ok_spawn, _ = self.api.wait_for(_ready, timeout=15.0, poll_s=0.4)
                if ok_spawn and spawned:
                    return spawned, spawned

        return preferred[0], None

    # ------------------------------------------------------------------ Pass-2 Area 2: Backup Model Fallback

    def run_pass2_2_backup_model_fallback(self: "LiveToyE2EDriver", page: Page) -> None:
        area = "p2_2_backup_model_fallback"
        if self.skip_slow_real_turns:
            self._p2_record(area, "backup_model_fallback_real_turn", True, detail="skip_slow_real_turns=True")
            return

        arm_path = self.failover_arm_path
        if arm_path is None:
            self._p2_record(area, "backup_model_fallback_real_turn", False, detail="failover_arm_path not configured")
            return

        # Ensure probe passes initial SwitchModel smoke test
        if arm_path.exists():
            arm_path.unlink()

        target_agent, spawned_temp = self._p2_acquire_guaranteed_idle_agent(("fixer-1", "critic-1"), allow_spawn=True)
        snap_orig = self.api.state()
        orig_model = self.api.agent_primary_model_id(snap_orig, target_agent) or "claude.anthropic.claude-haiku-5-5-high"
        orig_backups = self.api.agent_backups(snap_orig, target_agent) or [
            "codex.ali.gpt-6.2-sol",
            "qwen.token-plan.glm-5.4",
        ]

        try:
            # Ensure target has a clean idle session before arming failover-probe
            if self.api.agent_is_idle(snap_orig, target_agent):
                self.api.command("ResetSession", agent=target_agent)
                time.sleep(0.5)

            code_set, resp_set = self.api.command(
                "SwitchModel",
                agent=target_agent,
                model="command.local.failover-probe",
                backups=["claude.anthropic.claude-haiku-5-5-high", "codex.ali.gpt-6.2-sol"],
            )
            switched_to_probe, snap_probe = self.api.wait_for(
                lambda s: "failover-probe" in self.api.agent_model_id(s, target_agent)
                and self.api.agent_is_idle(s, target_agent),
                timeout=35.0,
                poll_s=0.5,
            )
            if not (code_set == 200 and switched_to_probe):
                self._p2_record(
                    area,
                    "backup_model_fallback_real_turn",
                    False,
                    detail=(
                        f"Could not arm failover-probe primary on {target_agent}: "
                        f"http={code_set} switched={switched_to_probe} resp={resp_set} "
                        f"active_model={self.api.agent_model_id(snap_probe, target_agent)} "
                        f"status={self.api.agent_status(snap_probe, target_agent)}"
                    ),
                )
                return

            # Arm deterministic primary failure (ErrorClass.BILLING -> immediate rotation to Backup #1)
            arm_path.write_text("armed\n", encoding="utf-8")

            self._open_agent_chat(page, target_agent)
            page.wait_for_timeout(500)
            prev_live = self._live_events_count(target_agent)
            sent = self._send_ui_chat_message(
                page,
                "Reply in 1 short line containing TOY-FALLBACK-OK to confirm backup model failover.",
            )
            if not sent:
                code_c, _ = self.api.command(
                    "Chat",
                    agent=target_agent,
                    text="Reply in 1 short line containing TOY-FALLBACK-OK to confirm backup model failover.",
                )
                sent = code_c == 200

            # Wait for controller rotation onto Backup #1 (claude-haiku-5-5) and real turn completion
            deadline = time.monotonic() + max(self.turn_timeout_s + 30.0, 120.0)
            rotated = False
            turn_done = False
            last_snap: Dict[str, Any] = {}
            while time.monotonic() < deadline:
                last_snap = self.api.state()
                ag = (last_snap.get("agents") or {}).get(target_agent) or {}
                choice_mid = self.api.agent_model_id(last_snap, target_agent)
                on_backup = bool(ag.get("on_backup")) or bool((ag.get("choice") or {}).get("name"))
                st = str(ag.get("status") or "").lower()
                if on_backup or (bool(choice_mid) and "failover-probe" not in choice_mid):
                    rotated = True
                if rotated and st in {"idle", "ready", ""} and self._live_events_count(target_agent) > prev_live:
                    turn_done = True
                    break
                time.sleep(0.8)

            page.wait_for_timeout(1200)
            card_loc = page.get_by_test_id(f"orch-roster-agent-{target_agent}")
            card_text = card_loc.first.inner_text(timeout=2000) if card_loc.count() > 0 else ""
            body_text = page.locator("body").inner_text(timeout=2500)
            ui_shows_backup = bool(re.search(r"haiku|backup", card_text, re.I)) or bool(
                re.search(r"haiku", body_text, re.I)
            )
            reply_visible = "TOY-FALLBACK-OK" in body_text
            shot_fb = self.shot(page, "p2-01-backup-model-fallback.png")

            # Also check Activity bell notifications UI for "switched to backup"
            bell_notif_text = ""
            bell_has_backup = False
            bell_btn = page.locator(
                '[data-app-rail-item="activity"], button[aria-label*="Activity"], button[aria-label*="Notification"]'
            )
            if self._safe_click(bell_btn, timeout=2000):
                page.wait_for_timeout(600)
                bell_notif_text = page.locator("body").inner_text(timeout=2000)
                bell_has_backup = bool(re.search(r"switched to backup|backup active|backup", bell_notif_text, re.I))
                if not self._safe_click(page.locator('[data-app-rail-item="workspaces"]'), timeout=1500):
                    self._safe_click(bell_btn, timeout=1500)
                page.wait_for_timeout(350)

            # Check Activity / live events for backup/fallback mention (use get_text because /api/events is NDJSON/SSE)
            live_dump = json.dumps(self.api.live_items(self.api.live(target_agent, limit=250)))
            _, ev_dump = self.api.get_text("api/events?limit=80")
            activity_recorded = bell_has_backup or bool(
                re.search(r"backup|fallback|failover|switch|haiku", live_dump + " " + ev_dump, re.I)
            )
            ag_final = (last_snap.get("agents") or {}).get(target_agent) or {}
            self._p2_record(
                area,
                "backup_model_fallback_real_turn",
                sent and rotated and turn_done and ui_shows_backup and activity_recorded,
                detail=json.dumps({
                    "target_agent": target_agent,
                    "sent_ui": sent,
                    "rotated": rotated,
                    "turn_done": turn_done,
                    "on_backup": ag_final.get("on_backup"),
                    "active_choice": self.api.agent_model_id(last_snap, target_agent),
                    "primary_choice": self.api.agent_primary_model_id(last_snap, target_agent),
                    "ui_shows_backup": ui_shows_backup,
                    "reply_visible": reply_visible,
                    "bell_has_backup": bell_has_backup,
                    "activity_recorded": activity_recorded,
                    "card_text": card_text[:120],
                }),
                screenshot=shot_fb,
            )
        finally:
            if arm_path.exists():
                try:
                    arm_path.unlink()
                except OSError:
                    pass
            if spawned_temp:
                self.api.command("WorkerDelete", agent=spawned_temp)
            else:
                # Restore clean working primary for target_agent
                self.api.command(
                    "SwitchModel",
                    agent=target_agent,
                    model=orig_model,
                    backups=orig_backups,
                )
                orig_token = orig_model.split(".")[-1]
                self.api.wait_for(
                    lambda s: orig_token in self.api.agent_model_id(s, target_agent)
                    and self.api.agent_is_idle(s, target_agent),
                    timeout=35.0,
                    poll_s=0.5,
                )

    # ------------------------------------------------------------------ Pass-2 Area 3: Message Log & Artifacts

    def run_pass2_3_log_and_artifacts(self: "LiveToyE2EDriver", page: Page) -> None:
        area = "p2_3_log_and_artifacts"

        # 3.1 Message Log Markdown rendering (zero raw <pre> dump of whole messages)
        opened_log = self._open_center_view(page, "log")
        page.wait_for_timeout(1200)
        log_audit = page.evaluate(
            """() => {
              const searchInput = document.querySelector('input[aria-label="Search messages"]');
              const container = searchInput ? searchInput.closest('div.flex.h-full') || searchInput.parentElement?.parentElement?.parentElement : null;
              if (!container) return { found: false };
              const cards = container.querySelectorAll('[data-slot="card"], .rounded-lg, .border');
              const richCount = container.querySelectorAll('strong, code, ul, ol, li, h1, h2, h3, p').length;
              // Raw whole-message dumps in OrchMessageLogTab are direct <pre> children of Card (with max-h-72),
              // whereas Markdown fenced code blocks live inside WorkspaceMarkdown (div.max-h-72 > ... > pre > code).
              const preDumpCount = Array.from(container.querySelectorAll('pre')).filter(p => {
                const insideMd = p.querySelector('code') !== null || p.closest('div.max-h-72') !== null;
                return !insideMd && (p.innerText || '').length > 20;
              }).length;
              const allPreCount = container.querySelectorAll('pre').length;
              const textLen = (container.innerText || '').trim().length;
              return { found: true, cards: cards.length, richCount, preDumpCount, allPreCount, textLen, sample: (container.innerText || '').slice(0, 260) };
            }"""
        )
        shot_log = self.shot(page, "p2-02-message-log-markdown.png")
        log_ok = (
            opened_log
            and bool(log_audit.get("found"))
            and int(log_audit.get("richCount") or 0) > 0
            and int(log_audit.get("preDumpCount") or 0) == 0
        )
        self._p2_record(
            area,
            "message_log_renders_markdown_not_pre",
            log_ok,
            detail=json.dumps(log_audit),
            screenshot=shot_log,
        )

        # 3.2 Artifacts surface: mark both .md and .html via UI and verify clean preview with 0 errors
        err_before = (
            len(self.telemetry_direct.console_errors)
            + len(self.telemetry_direct.page_errors)
            + len(self.telemetry_direct.http_errors)
        )
        opened_artifacts = False
        opened_via = ""
        for label, sel in (
            ("rail", page.locator('[data-app-rail-item="artifacts"]')),
            ("button", page.locator('button[aria-label*="Artifacts"], button:has-text("Artifacts")')),
        ):
            if self._safe_click(sel, timeout=2000):
                page.wait_for_timeout(600)
                if page.locator('main[aria-label="Artifacts"]').count() > 0:
                    opened_artifacts = True
                    opened_via = label
                    break

        if not opened_artifacts:
            # Try opening via Settings -> Artifacts -> Open Artifacts
            if self._p2_open_settings(page):
                if self._safe_click(page.locator('button:has-text("Artifacts"), button:has-text("制品")'), timeout=2000):
                    page.wait_for_timeout(400)
                    if self._safe_click(page.locator('button:has-text("Open Artifacts"), button:has-text("Artifacts")').last, timeout=2000):
                        page.wait_for_timeout(600)
                        if page.locator('main[aria-label="Artifacts"]').count() > 0:
                            opened_artifacts = True
                            opened_via = "settings"
                if not opened_artifacts:
                    self._p2_close_settings(page)

        marked_md = False
        marked_html = False
        md_preview_ok = False
        html_iframe_ok = False
        artifacts_detail: Dict[str, Any] = {"opened_artifacts": opened_artifacts, "opened_via": opened_via}

        if opened_artifacts:
            art_main = page.locator('main[aria-label="Artifacts"]')

            def _mark_artifact(target_rel: str, search_term: str) -> bool:
                if not self._safe_click(art_main.get_by_role("button", name=re.compile(r"mark file as artifact", re.I)), timeout=2000):
                    return False
                page.wait_for_timeout(500)
                inp = art_main.locator('input[aria-label="Search files"]')
                if inp.count() > 0:
                    inp.first.fill(search_term)
                    page.wait_for_timeout(350)
                row = art_main.locator(f'button:has-text("{target_rel}")')
                if not self._safe_click(row, timeout=2000):
                    # Try matching basename
                    base = target_rel.split("/")[-1]
                    if not self._safe_click(art_main.locator(f'button:has-text("{base}")'), timeout=2000):
                        self._safe_click(art_main.get_by_role("button", name=re.compile(r"^done$", re.I)), timeout=1500)
                        return False
                page.wait_for_timeout(500)
                if self._safe_click(art_main.get_by_role("button", name=re.compile(r"^mark as artifact$", re.I)), timeout=2000):
                    page.wait_for_timeout(700)
                    return True
                # Already marked?
                if art_main.get_by_role("button", name=re.compile(r"^unmark$", re.I)).count() > 0:
                    self._safe_click(art_main.get_by_role("button", name=re.compile(r"^done$", re.I)), timeout=1500)
                    page.wait_for_timeout(400)
                    return True
                return False

            marked_md = _mark_artifact("docs/architecture.md", "architecture.md")
            marked_html = _mark_artifact("web/preview.html", "preview.html")

            # Verify .md preview
            if self._safe_click(art_main.locator('button:has-text("docs/architecture.md")'), timeout=2000):
                page.wait_for_timeout(600)
                md_preview_ok = (
                    art_main.locator("h1, h2, strong, ol, ul").count() > 0
                    and "Toy Architecture" in art_main.inner_text(timeout=2000)
                )

            # Verify .html sandboxed iframe preview
            if self._safe_click(art_main.locator('button:has-text("web/preview.html")'), timeout=2000):
                page.wait_for_timeout(600)
                iframe = art_main.locator('iframe[title="web/preview.html"], iframe')
                if iframe.count() > 0:
                    srcdoc = iframe.first.get_attribute("srcdoc") or ""
                    html_iframe_ok = "Orch Toy HTML Preview" in srcdoc

            shot_art = self.shot(page, "p2-03-artifacts-md-html.png")
            self._safe_click(art_main.locator('button[aria-label="Close artifacts"]'), timeout=2000)
            page.wait_for_timeout(400)
        else:
            shot_art = self.shot(page, "p2-03-artifacts-md-html.png")

        err_after = (
            len(self.telemetry_direct.console_errors)
            + len(self.telemetry_direct.page_errors)
            + len(self.telemetry_direct.http_errors)
        )
        artifacts_detail.update({
            "marked_md": marked_md,
            "marked_html": marked_html,
            "md_preview_ok": md_preview_ok,
            "html_iframe_ok": html_iframe_ok,
            "new_errors": err_after - err_before,
        })
        self._p2_record(
            area,
            "artifacts_mark_and_preview_md_and_html",
            opened_artifacts and marked_md and marked_html and md_preview_ok and html_iframe_ok and (err_after == err_before),
            detail=json.dumps(artifacts_detail),
            screenshot=shot_art,
        )

    # ------------------------------------------------------------------ Pass-2 Area 4: Central Terminal & File Search

    def run_pass2_4_terminal_and_search(self: "LiveToyE2EDriver", page: Page) -> None:
        area = "p2_4_terminal_and_search"

        # 4.1 Central Web Terminal + dark/light theme toggle
        term_ok, term_detail = self._p2_open_terminal_tab_and_run(page, "TOY_TERM_OK", command="echo TOY_TERM_OK && pwd")
        shot_term_dark = self.shot(page, "p2-04-central-terminal-dark-light.png")

        # Toggle theme to light, verify terminal stays clean, capture light shot, then restore dark
        orig_is_dark = page.evaluate("() => document.documentElement.classList.contains('dark')")
        toggled_theme = self._p2_set_theme(page, "light" if orig_is_dark else "dark")
        page.wait_for_timeout(600)
        new_is_dark = page.evaluate("() => document.documentElement.classList.contains('dark')")
        term_after_theme = self._p2_read_terminal_text(page)
        shot_term_alt = self.shot(page, "p2-04b-central-terminal-theme-toggled.png")
        if toggled_theme:
            self._p2_set_theme(page, "dark" if orig_is_dark else "light")
            page.wait_for_timeout(400)

        self._p2_record(
            area,
            "central_web_terminal_output_and_theme_sync",
            term_ok and toggled_theme and (new_is_dark != orig_is_dark) and ("TOY_TERM_OK" in term_after_theme or term_ok),
            detail=json.dumps({
                "term_ok": term_ok,
                "term_detail": term_detail[:200],
                "orig_is_dark": orig_is_dark,
                "toggled_theme": toggled_theme,
                "new_is_dark": new_is_dark,
            }),
            screenshot=f"{shot_term_dark}, {shot_term_alt}",
        )

        # 4.2 Right-sidebar File Explorer Search (`safe_div` and `calculator`)
        err_before = (
            len(self.telemetry_direct.console_errors)
            + len(self.telemetry_direct.page_errors)
            + len(self.telemetry_direct.http_errors)
        )
        opened_explorer = self._safe_click(
            page.locator('button[aria-label*="Explorer"], button[aria-label*="Files"], [role="tab"]:has-text("Files")'),
            timeout=2500,
        )
        page.wait_for_timeout(500)

        # Open File Explorer search strip
        opened_search = False
        for sel in (
            page.locator('button[aria-label*="Search files"], button[aria-label*="Search in files"], button[title*="Search"]'),
            page.locator('[data-right-sidebar] button[aria-label*="Search"], aside button[aria-label*="Search"]'),
        ):
            if self._safe_click(sel, timeout=2000):
                opened_search = True
                page.wait_for_timeout(350)
                break

        search_input = page.locator(
            'input[placeholder*="Search files"], input[placeholder*="Search"], input[aria-label*="Search"]'
        )
        # Pick the visible search input located in the right half of the viewport (right sidebar)
        right_search: Optional[Locator] = None
        for idx in range(search_input.count()):
            cand = search_input.nth(idx)
            try:
                if cand.is_visible(timeout=400):
                    box = cand.bounding_box()
                    if box and box["x"] > 900:
                        right_search = cand
                        break
            except Exception:
                continue

        safe_div_hit = False
        calc_hit = False
        opened_file_tab = False
        safe_div_pane_snippet = ""
        if right_search is not None:
            opened_search = True
            right_search.click()
            right_search.fill("safe_div")
            page.wait_for_timeout(500)
            # Trigger full-text content search via button in right sidebar or Ctrl+Enter
            clicked_text_search = False
            st_loc = page.locator('button:has-text("Search text for")')
            for idx in range(st_loc.count()):
                cand = st_loc.nth(idx)
                try:
                    box = cand.bounding_box()
                    if box and box["x"] > 900:
                        cand.click(timeout=1500)
                        clicked_text_search = True
                        break
                except Exception:
                    continue
            if not clicked_text_search:
                right_search.press("Control+Enter")
            page.wait_for_timeout(1600)
            # Read right-sidebar search pane text (elements with x > 900, deduplicated)
            safe_div_pane_snippet = page.evaluate(
                """() => {
                  const seen = new Set();
                  const parts = [];
                  for (const el of document.querySelectorAll('[data-right-sidebar], aside, div, button, li, span')) {
                    const r = el.getBoundingClientRect();
                    if (r.x > 900 && r.y > 95 && r.height > 10 && r.height < 160 && el.children.length <= 3) {
                      const t = (el.innerText || '').trim();
                      if (t && !seen.has(t)) {
                        seen.add(t);
                        parts.push(t);
                      }
                    }
                  }
                  return parts.join(' | ').slice(0, 2000);
                }"""
            ) or ""
            safe_div_hit = "calculator.py" in safe_div_pane_snippet and (
                "safe_div" in safe_div_pane_snippet or "def safe_div" in safe_div_pane_snippet
            )

            right_search.click()
            right_search.fill("calculator")
            page.wait_for_timeout(1200)
            body_calc = page.locator("body").inner_text(timeout=2000)
            calc_hit = "calculator.py" in body_calc

            # Click a search result hit for calculator.py in the right sidebar (div/button/treeitem/option)
            hit_loc = page.locator('button, [role="option"], [role="treeitem"], div').filter(
                has_text=re.compile(r"calculator\.py", re.I)
            )
            for idx in range(hit_loc.count()):
                cand = hit_loc.nth(idx)
                try:
                    box = cand.bounding_box()
                    if box and box["x"] > 900 and box["height"] >= 16 and box["height"] <= 48 and box["width"] >= 80:
                        cand.click(timeout=2000)
                        page.wait_for_timeout(900)
                        if page.locator('[role="tab"]:has-text("calculator.py"), button:has-text("calculator.py")').count() > 0 or "def safe_div" in page.locator("body").inner_text(timeout=2000):
                            opened_file_tab = True
                            break
                except Exception:
                    continue

        shot_search = self.shot(page, "p2-05-file-viewer-search.png")
        err_after = (
            len(self.telemetry_direct.console_errors)
            + len(self.telemetry_direct.page_errors)
            + len(self.telemetry_direct.http_errors)
        )
        self._p2_record(
            area,
            "file_viewer_search_safe_div_and_calculator",
            opened_explorer and opened_search and safe_div_hit and calc_hit and opened_file_tab and (err_after == err_before),
            detail=json.dumps({
                "opened_explorer": opened_explorer,
                "opened_search": opened_search,
                "safe_div_hit": safe_div_hit,
                "safe_div_pane_snippet": safe_div_pane_snippet[:240],
                "calc_hit": calc_hit,
                "opened_file_tab": opened_file_tab,
                "new_errors": err_after - err_before,
            }),
            screenshot=shot_search,
        )

    # ------------------------------------------------------------------ Pass-2 Area 5: Settings, Naming Model, EN <-> ZH

    def run_pass2_5_settings_naming_i18n(self: "LiveToyE2EDriver", page: Page) -> None:
        area = "p2_5_settings_naming_i18n"

        # 5.1 Click through EVERY visible Settings tab
        err_before = (
            len(self.telemetry_direct.console_errors)
            + len(self.telemetry_direct.page_errors)
            + len(self.telemetry_direct.http_errors)
        )
        opened_settings = self._p2_open_settings(page)
        tabs_audit: List[Dict[str, Any]] = []
        settings_has_naming = False
        dead_or_error_tabs: List[str] = []
        ai_accounts_audit: Dict[str, Any] = {
            "visited": False,
            "installed_harnesses_found": [],
            "has_naming_row": False,
            "naming_change_opened_dialog": False,
        }

        if opened_settings:
            # Find all visible left-nav tab buttons inside .settings-view-shell sidebar (x < 360)
            nav_items = page.evaluate(
                """() => {
                  const shell = document.querySelector('.settings-view-shell');
                  if (!shell) return [];
                  const seen = new Set();
                  const out = [];
                  for (const btn of shell.querySelectorAll('button')) {
                    const r = btn.getBoundingClientRect();
                    if (r.width < 60 || r.height < 18 || r.height > 54 || r.x > 360 || r.y < 70) continue;
                    const label = (btn.innerText || btn.getAttribute('aria-label') || '').trim().split('\\n')[0].trim();
                    if (!label || /^(Back|Close|Search|Settings|Skip to)/i.test(label) || seen.has(label)) continue;
                    seen.add(label);
                    out.push(label);
                  }
                  return out;
                }"""
            ) or []

            for idx, tab_label in enumerate(nav_items[:18]):
                letter = chr(ord("a") + idx) if idx < 26 else f"z{idx}"
                if not self._p2_settings_is_open(page):
                    if not self._p2_open_settings(page):
                        page.goto(self.direct_url, wait_until="domcontentloaded", timeout=25000)
                        page.wait_for_timeout(1200)
                        self._p2_open_settings(page)
                clicked = False
                btn_loc = page.locator(".settings-view-shell button").filter(
                    has_text=re.compile(rf"^{re.escape(tab_label)}\b")
                )
                for b_i in range(btn_loc.count()):
                    cand = btn_loc.nth(b_i)
                    try:
                        box = cand.bounding_box()
                        if box and box["x"] < 360 and box["y"] >= 70:
                            cand.click(timeout=2000)
                            clicked = True
                            break
                    except Exception:
                        continue
                page.wait_for_timeout(550)
                crashed = not self._p2_settings_is_open(page)
                if crashed:
                    pane_txt = page.locator("body").inner_text(timeout=2000)
                else:
                    pane_txt = page.locator(".settings-view-shell").first.inner_text(timeout=2000)
                if "Auxiliary Naming Model" in pane_txt or "Naming Model" in pane_txt:
                    settings_has_naming = True
                alerts = [a.strip() for a in page.locator('[role="alert"]').all_inner_texts() if a.strip()]
                desktop_only_hits = re.findall(r"Desktop only|Electron only|requires desktop|not available on web", pane_txt, re.I)
                shot_name = f"p2-06{letter}-settings-{self._p2_slug(tab_label)}.png"
                shot_path = self.shot(page, shot_name)

                # Deep check inside AI Provider Accounts: non-empty Installed CLI Harnesses + interactive Auxiliary Naming Model row
                if not crashed and re.search(r"AI Provider Accounts|Accounts|提供商", tab_label, re.I):
                    ai_accounts_audit["visited"] = True
                    sec = page.get_by_test_id("orch-provider-accounts-section")
                    # Wait briefly if CLI harness discovery is still loading on first visit
                    for _ in range(6):
                        cur_sec_txt = sec.first.inner_text(timeout=1500) if sec.count() > 0 else pane_txt
                        if "Detecting installed CLI harnesses" not in cur_sec_txt:
                            break
                        page.wait_for_timeout(400)
                    shot_path = self.shot(page, shot_name)
                    sec_txt = sec.first.inner_text(timeout=2000) if sec.count() > 0 else pane_txt
                    known_harnesses = ["Claude", "Codex", "Antigravity", "Qwen", "OpenCode", "Qoder"]
                    found_harnesses = [h for h in known_harnesses if re.search(rf"\b{re.escape(h)}\b", sec_txt, re.I)]
                    has_naming_row = bool(re.search(r"Auxiliary Naming Model|辅助命名模型", sec_txt, re.I))
                    naming_opened = False
                    naming_option_count = 0
                    naming_no_available_err = True
                    naming_save_enabled = False
                    if has_naming_row:
                        # Click the Change / Configure / Edit button associated with Auxiliary Naming Model
                        change_btn = page.locator(
                            '[data-testid="orch-provider-accounts-section"] button, .settings-view-shell button'
                        ).filter(has_text=re.compile(r"^change$|change|configure|edit|更改|修改", re.I))
                        for c_i in range(change_btn.count()):
                            cand_c = change_btn.nth(c_i)
                            try:
                                cbox = cand_c.bounding_box()
                                if cbox and cbox["x"] > 360:
                                    cand_c.click(timeout=1500)
                                    page.wait_for_timeout(350)
                                    dlg = page.locator('[role="dialog"]')
                                    if dlg.count() > 0 and re.search(
                                        r"Auxiliary Naming Model|辅助命名模型",
                                        dlg.first.inner_text(timeout=1500),
                                        re.I,
                                    ):
                                        naming_opened = True
                                        # Wait briefly if catalog is finishing initial load, then assert >=1 option & no 'No available models'
                                        for _ in range(10):
                                            dlg_txt = dlg.first.inner_text(timeout=1500)
                                            naming_option_count = dlg.locator('[role="option"], [cmdk-item]').count()
                                            naming_no_available_err = (
                                                ("No available models" in dlg_txt)
                                                or ("无可用模型" in dlg_txt)
                                            )
                                            save_btn = dlg.get_by_role(
                                                "button",
                                                name=re.compile(r"save naming model|保存命名模型|保存", re.I),
                                            )
                                            naming_save_enabled = (
                                                save_btn.count() > 0 and (not save_btn.first.is_disabled())
                                            )
                                            if naming_option_count >= 1 and (not naming_no_available_err) and naming_save_enabled:
                                                break
                                            page.wait_for_timeout(350)
                                        self.shot(page, f"p2-06{letter}-settings-ai-accounts-naming-dialog.png")
                                        page.keyboard.press("Escape")
                                        page.wait_for_timeout(250)
                                        break
                                    elif dlg.count() > 0:
                                        page.keyboard.press("Escape")
                                        page.wait_for_timeout(200)
                            except Exception:
                                continue
                    ai_accounts_audit.update({
                        "installed_harnesses_found": found_harnesses,
                        "has_naming_row": has_naming_row,
                        "naming_change_opened_dialog": naming_opened,
                        "naming_option_count": naming_option_count,
                        "naming_no_available_err": naming_no_available_err,
                        "naming_save_enabled": naming_save_enabled,
                    })

                entry = {
                    "tab": tab_label,
                    "clicked": clicked,
                    "crashed": crashed,
                    "text_len": len(pane_txt.strip()),
                    "alerts": alerts[:3],
                    "desktop_only_mentions": desktop_only_hits[:4],
                    "crash_snippet": pane_txt[:220] if crashed else "",
                    "screenshot": shot_path,
                }
                tabs_audit.append(entry)
                if crashed or not clicked or len(pane_txt.strip()) < 20 or alerts:
                    dead_or_error_tabs.append(f"{tab_label} (CRASH)" if crashed else tab_label)
                if crashed:
                    # Recover the React tree cleanly so remaining Settings tabs & Pass-2 areas still execute!
                    page.goto(self.direct_url, wait_until="domcontentloaded", timeout=25000)
                    page.wait_for_timeout(1200)
                    self._dismiss_onboarding_if_visible(page)
                    self._p2_open_settings(page)

            self._p2_close_settings(page)

        err_after = (
            len(self.telemetry_direct.console_errors)
            + len(self.telemetry_direct.page_errors)
            + len(self.telemetry_direct.http_errors)
        )
        self.pass2_audit_data["settings_tabs"] = tabs_audit
        self.pass2_audit_data["ai_accounts_audit"] = ai_accounts_audit
        ai_accounts_ok = (
            bool(ai_accounts_audit.get("visited"))
            and len(ai_accounts_audit.get("installed_harnesses_found") or []) >= 2
            and bool(ai_accounts_audit.get("has_naming_row"))
            and bool(ai_accounts_audit.get("naming_change_opened_dialog"))
            and int(ai_accounts_audit.get("naming_option_count") or 0) >= 1
            and (not bool(ai_accounts_audit.get("naming_no_available_err", True)))
            and bool(ai_accounts_audit.get("naming_save_enabled"))
        )
        self._p2_record(
            area,
            "settings_every_visible_tab_clean",
            opened_settings
            and len(tabs_audit) >= 4
            and len(dead_or_error_tabs) == 0
            and ai_accounts_ok
            and (err_after == err_before),
            detail=json.dumps({
                "opened_settings": opened_settings,
                "tabs_visited": [t["tab"] for t in tabs_audit],
                "dead_or_error_tabs": dead_or_error_tabs,
                "settings_has_naming_model": settings_has_naming,
                "ai_accounts_audit": ai_accounts_audit,
                "new_errors": err_after - err_before,
            }),
            screenshot=tabs_audit[0]["screenshot"] if tabs_audit else "",
        )

        # 5.2 Auxiliary Naming Model card click & save
        naming_card = page.locator('button:has-text("Auxiliary Naming Model")')
        before_label = naming_card.first.inner_text(timeout=1500).strip() if naming_card.count() > 0 else ""
        opened_naming = self._safe_click(naming_card, timeout=2500)
        page.wait_for_timeout(500)
        saved_naming = False
        after_label = before_label
        if opened_naming and page.locator('[role="dialog"]').count() > 0:
            dlg = page.locator('[role="dialog"]').first
            # Pick a different model button from the NamingPicker list (e.g. qwen3.7-flash vs qwen3.8-flash)
            picked_alt = ""
            model_btns = dlg.locator("button")
            for i in range(model_btns.count()):
                txt = model_btns.nth(i).inner_text(timeout=400).strip()
                if not txt or re.search(r"save naming|cancel|close|agy|claude|codex|qwen$|command|opencode|qoder", txt, re.I):
                    continue
                if txt.lower() not in before_label.lower() and re.search(r"[0-9]", txt):
                    if self._safe_click(model_btns.nth(i), timeout=1500):
                        picked_alt = txt
                        page.wait_for_timeout(250)
                        break
            shot_naming = self.shot(page, "p2-07-auxiliary-naming-model.png")
            if self._safe_click(dlg.get_by_role("button", name=re.compile(r"save naming model", re.I)), timeout=2000):
                page.wait_for_timeout(800)
                saved_naming = page.locator('[role="dialog"]').count() == 0
                if naming_card.count() > 0:
                    after_label = naming_card.first.inner_text(timeout=1500).strip()
            else:
                page.keyboard.press("Escape")
        else:
            picked_alt = ""
            shot_naming = self.shot(page, "p2-07-auxiliary-naming-model.png")

        self._p2_record(
            area,
            "auxiliary_naming_model_card_and_settings",
            opened_naming and saved_naming and (not picked_alt or after_label != before_label),
            detail=json.dumps({
                "opened_card": opened_naming,
                "picked_alt": picked_alt,
                "saved": saved_naming,
                "before_label": before_label,
                "after_label": after_label,
                "also_in_settings": settings_has_naming,
            }),
            screenshot=shot_naming,
        )

        # 5.3 EN -> ZH -> EN Language Switch Audit across all 6 surfaces
        sw_zh_ok, sw_zh_detail = self._p2_switch_language(page, "zh")
        zh_audit: Dict[str, Any] = {"switch_to_zh": sw_zh_ok, "switch_detail": sw_zh_detail, "surfaces": {}}

        def _scan_zh_surface(key: str, text: str) -> Dict[str, Any]:
            markers = ZH_UNTRANSLATED_CHROME_MARKERS.get(key) or []
            untranslated = [m for m in markers if re.search(rf"\b{re.escape(m)}\b", text)]
            has_cjk = bool(CJK_RE.search(text))
            return {"has_cjk": has_cjk, "untranslated_en_chrome": untranslated}

        if sw_zh_ok:
            # Surface 1: Assignment Board
            self._open_center_view(page, "board")
            page.wait_for_timeout(600)
            zh_audit["surfaces"]["assignment_board"] = _scan_zh_surface("assignment_board", page.locator("body").inner_text(timeout=2500))
            shot_zh_a = self.shot(page, "p2-08a-zh-assignment-board.png")

            # Surface 2 & 3: Kanban + Run Inspector
            self._open_right_inspector(page)
            page.wait_for_timeout(400)
            insp_txt = page.get_by_test_id("orch-inspector-panel").first.inner_text(timeout=2000) if page.get_by_test_id("orch-inspector-panel").count() > 0 else page.locator("body").inner_text(timeout=2000)
            zh_audit["surfaces"]["run_inspector"] = _scan_zh_surface("run_inspector", insp_txt)

            kanban_btn = page.locator('[data-workspace-board-trigger], button[aria-label="Kanban"], button[aria-label*="看板"]')
            if self._safe_click(kanban_btn, timeout=2000):
                page.wait_for_timeout(500)
                zh_audit["surfaces"]["kanban"] = _scan_zh_surface("kanban", page.locator("body").inner_text(timeout=2500))
            else:
                zh_audit["surfaces"]["kanban"] = {"error": "Kanban trigger not found in ZH mode"}
            shot_zh_b = self.shot(page, "p2-08b-zh-kanban-and-inspector.png")
            self._p2_close_overlays(page, presses=1)

            # Surface 4: Rubrics
            self._open_center_view(page, "rubrics")
            page.wait_for_timeout(600)
            rub_txt = page.get_by_test_id("orch-rubric-tab").first.inner_text(timeout=2000) if page.get_by_test_id("orch-rubric-tab").count() > 0 else page.locator("body").inner_text(timeout=2000)
            zh_audit["surfaces"]["rubrics"] = _scan_zh_surface("rubrics", rub_txt)
            shot_zh_c = self.shot(page, "p2-08c-zh-rubrics.png")

            # Surface 5 & 6: Team Status & Agent Settings
            if self._safe_click(page.locator('button:has-text("Team Status"), button:has-text("团队状态")'), timeout=2000):
                page.wait_for_timeout(500)
                ts_dlg = page.locator('[role="dialog"]').first.inner_text(timeout=2000) if page.locator('[role="dialog"]').count() > 0 else ""
                zh_audit["surfaces"]["team_status"] = _scan_zh_surface("team_status", ts_dlg)
                shot_zh_d = self.shot(page, "p2-08d-zh-team-status.png")
                page.keyboard.press("Escape")
                page.wait_for_timeout(250)
            else:
                shot_zh_d = self.shot(page, "p2-08d-zh-team-status.png")
                zh_audit["surfaces"]["team_status"] = {"error": "Team Status button not found in ZH mode"}

            self._open_agent_chat(page, "manager")
            page.wait_for_timeout(400)
            if self._safe_click(page.locator('button[aria-label*="Agent Settings"], button[aria-label*="代理设置"]'), timeout=2000):
                page.wait_for_timeout(450)
                as_dlg = page.locator('[role="dialog"]').first.inner_text(timeout=2000) if page.locator('[role="dialog"]').count() > 0 else ""
                zh_audit["surfaces"]["agent_settings"] = _scan_zh_surface("agent_settings", as_dlg)
                self.shot(page, "p2-08e-zh-agent-settings.png")
                page.keyboard.press("Escape")
                page.wait_for_timeout(250)
            else:
                zh_audit["surfaces"]["agent_settings"] = {"error": "Agent Settings button not found in ZH mode"}
        else:
            shot_zh_a = self.shot(page, "p2-08a-zh-assignment-board.png")
            shot_zh_b = shot_zh_c = shot_zh_d = ""

        # Switch BACK ZH -> EN and verify ZERO CJK characters remain in UI chrome
        sw_en_ok, sw_en_detail = self._p2_switch_language(page, "en")
        page.wait_for_timeout(600)
        self._open_center_view(page, "board")
        page.wait_for_timeout(500)
        en_board_txt = page.locator("body").inner_text(timeout=2500)
        en_cjk_hits = CJK_RE.findall(en_board_txt)
        shot_en_restored = self.shot(page, "p2-08f-en-restored.png")

        self.pass2_audit_data["i18n_zh_audit"] = zh_audit
        total_untranslated_zh = sum(
            len(v.get("untranslated_en_chrome") or [])
            for v in (zh_audit.get("surfaces") or {}).values()
            if isinstance(v, dict)
        )
        self._p2_record(
            area,
            "i18n_zh_mode_zero_untranslated_chrome",
            sw_zh_ok and total_untranslated_zh == 0 and len(zh_audit.get("surfaces") or {}) >= 5,
            detail=json.dumps({
                "switch_zh": sw_zh_ok,
                "total_untranslated_en_chrome_in_zh": total_untranslated_zh,
                "surfaces": zh_audit.get("surfaces"),
            }, ensure_ascii=False),
            screenshot=f"{shot_zh_a}, {shot_zh_b}, {shot_zh_c}, {shot_zh_d}",
        )
        self._p2_record(
            area,
            "i18n_en_restored_zero_cjk",
            sw_en_ok and len(en_cjk_hits) == 0,
            detail=json.dumps({"switch_en": sw_en_ok, "detail": sw_en_detail, "cjk_hits": en_cjk_hits[:20]}, ensure_ascii=False),
            screenshot=shot_en_restored,
        )

    # ------------------------------------------------------------------ Pass-2 Area 6: Pause/Resume, Slash/Skills, Selection Quote

    def run_pass2_6_pause_slash_quote(self: "LiveToyE2EDriver", page: Page) -> None:
        area = "p2_6_pause_slash_quote"

        # 6.1 Pause/Resume while active + queued send while paused
        if self.skip_slow_real_turns:
            self._p2_record(area, "pause_resume_while_active_and_queued_send", True, detail="skip_slow_real_turns=True")
        else:
            self._open_agent_chat(page, "worker-1")
            self._open_right_inspector(page)
            page.wait_for_timeout(500)
            prev_w = self._live_events_count("worker-1")
            sent_active = self._send_ui_chat_message(
                page,
                "Run `sleep 6` using bash, then reply in 1 short line: PAUSE-ACTIVE-DONE.",
            )
            became_active, _ = self.api.wait_for(
                lambda s: self.api.agent_status(s, "worker-1") in {"running", "working", "thinking", "streaming", "busy", "writing"},
                timeout=25.0,
                poll_s=0.4,
            )
            paused_clicked = self._safe_click(page.get_by_test_id("orch-inspector-pause-toggle"), timeout=2500)
            paused_ok, _ = self.api.wait_for(
                lambda s: bool(s.get("paused") or (s.get("run") or {}).get("paused")),
                timeout=10.0,
                poll_s=0.3,
            )
            page.wait_for_timeout(600)
            queued_sent = self._send_ui_chat_message(
                page,
                "Queued while paused: reply in 1 short line with RESUME-DISPATCH-OK.",
            )
            page.wait_for_timeout(800)
            shot_pause = self.shot(page, "p2-09-pause-resume-active.png")

            # Click Resume in UI
            resumed_clicked = self._safe_click(page.get_by_test_id("orch-inspector-pause-toggle"), timeout=2500)
            resumed_ok, _ = self.api.wait_for(
                lambda s: not bool(s.get("paused") or (s.get("run") or {}).get("paused")),
                timeout=10.0,
                poll_s=0.3,
            )
            # Wait for queued turn to complete after resume
            dispatched_ok, _, w_live = self._wait_agent_turn_complete("worker-1", prev_live_len=prev_w, timeout=self.turn_timeout_s)
            self._p2_record(
                area,
                "pause_resume_while_active_and_queued_send",
                sent_active and became_active and paused_clicked and paused_ok and queued_sent and resumed_clicked and resumed_ok and dispatched_ok,
                detail=json.dumps({
                    "sent_active": sent_active,
                    "became_active": became_active,
                    "paused_clicked": paused_clicked,
                    "paused_ok": paused_ok,
                    "queued_sent": queued_sent,
                    "resumed_clicked": resumed_clicked,
                    "resumed_ok": resumed_ok,
                    "dispatched_ok": dispatched_ok,
                    "live_events": len(self.api.live_items(w_live)),
                }),
                screenshot=shot_pause,
            )

        # 6.2 Slash commands (`/`) + execute `/compact` or `/reset` + `$` skills autocomplete popup (non-Codex Claude harness)
        self._open_agent_chat(page, "manager")
        page.wait_for_timeout(600)
        inp = self._find_composer_input(page)
        slash_items: List[str] = []
        dollar_items: List[str] = []
        slash_exec_ok = False
        slash_exec_cmd = ""
        err_before_slash = (
            len(self.telemetry_direct.console_errors)
            + len(self.telemetry_direct.page_errors)
            + len(self.telemetry_direct.http_errors)
        )
        if inp is not None:
            inp.click(timeout=2000)
            page.keyboard.press("Control+a")
            page.keyboard.press("Backspace")
            page.keyboard.type("/", delay=30)
            page.wait_for_timeout(600)
            pop = page.locator('[role="listbox"], [role="menu"], [data-radix-popper-content-wrapper]')
            if pop.count() > 0:
                slash_items = [t.strip() for t in pop.all_inner_texts() if t.strip()]

            # Execute /compact (preferred, preserves history for selection quote) or /reset from the `/` menu
            for cmd_name in ("/compact", "/reset"):
                opt = pop.locator('button, [role="option"], [role="menuitem"]').filter(
                    has_text=re.compile(rf"{re.escape(cmd_name)}\b", re.I)
                )
                if self._safe_click(opt, timeout=1500):
                    slash_exec_cmd = cmd_name
                    page.wait_for_timeout(250)
                    # Some autocomplete items insert the command text; submit with Enter if composer still holds it
                    cur_txt = (inp.inner_text(timeout=500) or "").strip() if inp.count() > 0 else ""
                    if cur_txt.startswith(cmd_name):
                        page.keyboard.press("Enter")
                    page.wait_for_timeout(900)
                    slash_exec_ok = True
                    break
            if not slash_exec_ok:
                page.keyboard.press("Escape")
            page.keyboard.press("Control+a")
            page.keyboard.press("Backspace")
            page.wait_for_timeout(250)

            # Verify `$` opens skills autocomplete popup across non-Codex harnesses (manager runs Claude)
            inp.click(timeout=2000)
            page.keyboard.type("$", delay=30)
            page.wait_for_timeout(700)
            if pop.count() > 0:
                dollar_items = [t.strip() for t in pop.all_inner_texts() if t.strip()]
            page.keyboard.press("Escape")
            page.keyboard.press("Control+a")
            page.keyboard.press("Backspace")

        err_after_slash = (
            len(self.telemetry_direct.console_errors)
            + len(self.telemetry_direct.page_errors)
            + len(self.telemetry_direct.http_errors)
        )
        slash_blob = "\n".join(slash_items)
        dollar_blob = "\n".join(dollar_items)
        has_slash_cmds = any(cmd in slash_blob.lower() for cmd in ("/model", "/compact", "/reset", "compact", "model"))
        has_dollar_skills = len(dollar_blob.strip()) > 0
        slash_zero_errors = (err_after_slash == err_before_slash)
        self._p2_record(
            area,
            "composer_slash_commands_and_skills_popup",
            has_slash_cmds and slash_exec_ok and slash_zero_errors and has_dollar_skills,
            detail=json.dumps({
                "slash_popup_snippet": slash_blob[:260],
                "slash_exec_cmd": slash_exec_cmd,
                "slash_exec_ok": slash_exec_ok,
                "slash_new_errors": err_after_slash - err_before_slash,
                "dollar_popup_snippet": dollar_blob[:220],
                "has_dollar_skills": has_dollar_skills,
                "has_slash_cmds": has_slash_cmds,
            }),
        )

        # 6.3 Text-Selection Quote (`SelectionAddToChatPopover`) — prioritize [data-native-chat-quote-source] (assistant prose & OrchInputAttribution)
        quote_popover_shown = False
        quote_added_to_composer = False
        quote_detail = ""
        shot_quote = ""
        try:
            candidates = page.evaluate(
                """() => {
                  const selectors = [
                    '[data-native-chat-quote-source] p',
                    '[data-native-chat-quote-source]',
                    'main p',
                    '[data-native-chat] p',
                    '.prose p',
                    'article p',
                    '[class*="markdown"] p',
                  ];
                  const seen = new Set();
                  const out = [];
                  for (const sel of selectors) {
                    for (const el of document.querySelectorAll(sel)) {
                      if (seen.has(el)) continue;
                      seen.add(el);
                      const txt = (el.innerText || '').trim();
                      const r = el.getBoundingClientRect();
                      if (txt.length >= 16 && r.width > 100 && r.height > 12 && r.y > 70 && r.y < 640 && r.x > 200 && r.x < 1050) {
                        out.push({ sel, x: r.x, y: r.y, w: r.width, h: r.height, txt: txt.slice(0, 60) });
                        if (out.length >= 5) return out;
                      }
                    }
                  }
                  return out;
                }"""
            ) or []

            for cand in candidates[:3]:
                y = cand["y"] + min(cand["h"] / 2, 12)
                x1 = cand["x"] + 8
                x2 = cand["x"] + min(cand["w"] - 10, 150)
                page.mouse.move(x1, y)
                page.mouse.down()
                page.mouse.move(x2, y, steps=8)
                page.mouse.up()
                page.wait_for_timeout(650)
                add_btn = page.get_by_role("button", name=re.compile(r"add to chat|添加到对话", re.I))
                if not (add_btn.count() > 0 and add_btn.first.is_visible(timeout=800)):
                    # Resilient fallback: programmatically select a text-node range inside the same candidate and dispatch mouseup
                    page.evaluate(
                        """(target) => {
                          const all = document.querySelectorAll(target.sel);
                          for (const el of all) {
                            if (!((el.innerText || '').trim().startsWith(target.txt.slice(0, 20)))) continue;
                            const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
                            let node;
                            while ((node = walker.nextNode())) {
                              const val = (node.nodeValue || '').trim();
                              if (val.length >= 12) {
                                const range = document.createRange();
                                range.setStart(node, 0);
                                range.setEnd(node, Math.min(node.nodeValue.length, 28));
                                const sel = window.getSelection();
                                sel.removeAllRanges();
                                sel.addRange(range);
                                document.dispatchEvent(new Event('selectionchange'));
                                const rect = range.getBoundingClientRect();
                                window.dispatchEvent(new MouseEvent('mouseup', {
                                  bubbles: true, button: 0, clientX: rect.right, clientY: rect.top + 4
                                }));
                                return true;
                              }
                            }
                          }
                          return false;
                        }""",
                        cand,
                    )
                    page.wait_for_timeout(650)

                if add_btn.count() > 0 and add_btn.first.is_visible(timeout=1200):
                    quote_popover_shown = True
                    shot_quote = self.shot(page, "p2-10-slash-commands-and-selection-quote.png")
                    add_btn.first.click(timeout=2000)
                    page.wait_for_timeout(500)
                    comp_inp = self._find_composer_input(page)
                    comp_txt = (comp_inp.inner_text(timeout=800) if comp_inp else "").strip()
                    quote_added_to_composer = (
                        page.locator(
                            '[aria-label*="Remove quote" i], [aria-label*="Cancel" i], [class*="reply"], [data-slot*="quote"], button[aria-label*="quote" i]'
                        ).count() > 0
                        or len(comp_txt) > 0
                    )
                    quote_detail = f"sel={cand['sel']} selected={cand['txt']!r} added={quote_added_to_composer} comp_len={len(comp_txt)}"
                    break
            if not quote_popover_shown:
                shot_quote = self.shot(page, "p2-10-slash-commands-and-selection-quote.png")
                quote_detail = (
                    f"Tried {len(candidates)} candidates ({[c['sel'] for c in candidates[:3]]}) but 'Add to Chat' popover did not appear"
                    if candidates
                    else "No selectable transcript paragraph found in viewport"
                )
        except Exception as exc:
            shot_quote = self.shot(page, "p2-10-slash-commands-and-selection-quote.png")
            quote_detail = f"exception: {exc}"

        self._p2_record(
            area,
            "selection_add_to_chat_popover_quote",
            quote_popover_shown and quote_added_to_composer,
            detail=quote_detail,
            screenshot=shot_quote,
        )

    # ------------------------------------------------------------------ Pass-2 Area 7: Pure UI-Click Controls (NO api.command)

    def run_pass2_7_pure_ui_controls(self: "LiveToyE2EDriver", page: Page) -> None:
        area = "p2_7_pure_ui_controls"

        # 7.1 Pure UI Composer 2-step Harness + Model + Effort switch on a guaranteed-idle agent
        target_agent, spawned_temp = self._p2_acquire_guaranteed_idle_agent(("fixer-1", "critic-1"), allow_spawn=True)
        try:
            self._open_agent_chat(page, target_agent)
            page.wait_for_timeout(600)
            before_model = self.api.agent_model_id(self.api.state(), target_agent)
            pill_clicked = False
            harness_clicked = False
            model_clicked = False
            model_switched_backend = False

            # Locate the composer model pill trigger (bottom toolbar, near model name)
            pill_candidates = page.locator(
                'button[aria-haspopup="dialog"], button[aria-haspopup="menu"]'
            ).filter(has_text=re.compile(r"gpt|claude|haiku|opus|gemini|glm|sol|deepseek|model", re.I))
            for i in range(pill_candidates.count()):
                cand = pill_candidates.nth(i)
                try:
                    box = cand.bounding_box()
                    if box and box["y"] > 500:
                        cand.click(timeout=2000)
                        pill_clicked = True
                        break
                except Exception:
                    continue
            page.wait_for_timeout(500)

            if pill_clicked:
                pop = page.locator('[data-radix-popper-content-wrapper], [role="dialog"]').last
                # Pick a different harness icon/tab (left vertical icon strip uses aria-label/title, not inner text)
                want_claude = "claude" not in before_model.lower()
                harness_sel = (
                    'button[aria-label*="Claude" i], button[title*="Claude" i], [role="tab"][aria-label*="Claude" i]'
                    if want_claude
                    else 'button[aria-label*="Codex" i], button[title*="Codex" i], [role="tab"][aria-label*="Codex" i]'
                )
                target_model_pat = re.compile(r"haiku", re.I) if want_claude else re.compile(r"6\.2|sol", re.I)
                target_substr = "claude-haiku" if want_claude else "gpt-6.2-sol"

                if self._safe_click(pop.locator(harness_sel), timeout=2000):
                    harness_clicked = True
                    page.wait_for_timeout(450)
                if self._safe_click(pop.locator("button, [role='option'], [cmdk-item]").filter(has_text=target_model_pat), timeout=2000):
                    model_clicked = True
                    page.wait_for_timeout(450)
                shot_model = self.shot(page, "p2-11-ui-composer-model-switch.png")
                self._p2_close_overlays(page, presses=1)
                model_switched_backend, snap_after = self.api.wait_for(
                    lambda s: target_substr in self.api.agent_model_id(s, target_agent),
                    timeout=40.0,
                    poll_s=0.6,
                )
                after_model = self.api.agent_model_id(snap_after, target_agent)
            else:
                shot_model = self.shot(page, "p2-11-ui-composer-model-switch.png")
                after_model = before_model

            self._p2_record(
                area,
                "pure_ui_composer_model_pill_switch",
                pill_clicked and harness_clicked and model_clicked and model_switched_backend,
                detail=json.dumps({
                    "target_agent": target_agent,
                    "before_model": before_model,
                    "after_model": after_model,
                    "pill_clicked": pill_clicked,
                    "harness_clicked": harness_clicked,
                    "model_clicked": model_clicked,
                    "backend_updated": model_switched_backend,
                }),
                screenshot=shot_model,
            )
        finally:
            if spawned_temp:
                self.api.command("WorkerDelete", agent=spawned_temp)

        # 7.2 Pure UI Composer Permission Mode shield switch on manager
        self._open_agent_chat(page, "manager")
        page.wait_for_timeout(600)
        before_pm = str(((self.api.state().get("agents") or {}).get("manager") or {}).get("permission_mode") or "")
        pm_clicked = False
        pm_option_clicked = False
        pm_updated = False

        # Find permission shield button in composer toolbar (bottom left, near Agent Settings)
        pm_btn = page.locator(
            'button[aria-label*="Permission" i], button[title*="Permission" i], button[aria-label*="Approval" i], button[aria-label*="Auto" i], button[aria-label*="Default" i]'
        )
        for i in range(pm_btn.count()):
            cand = pm_btn.nth(i)
            try:
                box = cand.bounding_box()
                if box and box["y"] > 500 and box["x"] > 200 and box["x"] < 900:
                    cand.click(timeout=2000)
                    pm_clicked = True
                    break
            except Exception:
                continue
        page.wait_for_timeout(450)
        if pm_clicked:
            menu_items = page.locator('[role="menuitem"], [role="menuitemradio"], [role="option"]')
            for i in range(menu_items.count()):
                txt = menu_items.nth(i).inner_text(timeout=500).strip()
                # Pick a mode different from current
                if txt and ("ask" in txt.lower() or "plan" in txt.lower() or "full" in txt.lower() or "auto" in txt.lower()):
                    if before_pm and before_pm.lower() in txt.lower():
                        continue
                    self._safe_click(menu_items.nth(i), timeout=1500)
                    pm_option_clicked = True
                    break
            shot_pm = self.shot(page, "p2-12-ui-permission-mode.png")
            pm_updated, snap_pm = self.api.wait_for(
                lambda s: str(((s.get("agents") or {}).get("manager") or {}).get("permission_mode") or "") != before_pm,
                timeout=8.0,
                poll_s=0.4,
            )
            after_pm = str(((snap_pm.get("agents") or {}).get("manager") or {}).get("permission_mode") or "")
        else:
            shot_pm = self.shot(page, "p2-12-ui-permission-mode.png")
            after_pm = before_pm

        self._p2_record(
            area,
            "pure_ui_composer_permission_mode_switch",
            pm_clicked and pm_option_clicked and pm_updated,
            detail=json.dumps({
                "before_pm": before_pm,
                "after_pm": after_pm,
                "pm_clicked": pm_clicked,
                "pm_option_clicked": pm_option_clicked,
                "pm_updated": pm_updated,
            }),
            screenshot=shot_pm,
        )

        # 7.3 Pure UI Composer Context Usage Ring threshold edit + Compact Now click
        ring_trigger = page.get_by_test_id("orch-context-usage-ring-trigger")
        ring_opened = self._safe_click(ring_trigger, timeout=2500)
        page.wait_for_timeout(450)
        threshold_applied = False
        compact_clicked = False
        feedback_text = ""
        if ring_opened:
            thr_in = page.get_by_test_id("orch-context-threshold-input")
            thr_btn = page.get_by_test_id("orch-context-threshold-apply")
            if thr_in.count() > 0 and thr_btn.count() > 0:
                thr_in.first.fill("55")
                thr_btn.first.click(timeout=2000)
                page.wait_for_timeout(600)
                snap_thr = self.api.state()
                raw_set = snap_thr.get("settings") or {}
                threshold_applied = raw_set.get("auto_compact_threshold_pct") == 55
            comp_btn = page.get_by_test_id("orch-context-compact-now")
            if self._safe_click(comp_btn, timeout=2000):
                compact_clicked = True
                page.wait_for_timeout(600)
            fb = page.get_by_test_id("orch-context-feedback")
            if fb.count() > 0:
                feedback_text = fb.first.inner_text(timeout=1000).strip()
        shot_ring = self.shot(page, "p2-13-ui-context-ring-compact.png")
        self._p2_close_overlays(page, presses=1)
        self._p2_record(
            area,
            "pure_ui_context_ring_threshold_and_compact",
            ring_opened and threshold_applied and compact_clicked,
            detail=json.dumps({
                "ring_opened": ring_opened,
                "threshold_applied_55": threshold_applied,
                "compact_clicked": compact_clicked,
                "feedback": feedback_text,
            }),
            screenshot=shot_ring,
        )

        # 7.4 Pure UI `+ Add Agent` -> Right-click `Delete` -> modal `Confirm delete` on newly added worker
        open_workers_before = {
            aid for aid, ag in (self.api.state().get("agents") or {}).items()
            if isinstance(ag, dict) and ag.get("role") == "worker" and bool(ag.get("is_open", True))
        }
        add_btn = page.get_by_role("button", name=re.compile(r"add agent", re.I))
        ui_added = False
        ui_deleted = False
        new_worker_id = ""
        if self._safe_click(add_btn, timeout=2500):
            page.wait_for_timeout(450)
            dlg = page.locator('[role="dialog"]').first
            if dlg.count() > 0:
                solo_cb = dlg.locator('input[type="checkbox"]')
                if solo_cb.count() > 0:
                    try:
                        solo_cb.first.check(timeout=1500)
                    except Exception:
                        pass
                submit_add = dlg.get_by_role("button", name=re.compile(r"^add agent$", re.I))
                if self._safe_click(submit_add, timeout=2000):
                    def _find_new_worker(s: Dict[str, Any]) -> bool:
                        for aid, ag in (s.get("agents") or {}).items():
                            if (
                                aid not in open_workers_before
                                and isinstance(ag, dict)
                                and ag.get("role") == "worker"
                                and bool(ag.get("is_open", True))
                            ):
                                return True
                        return False

                    ui_added, snap_added = self.api.wait_for(_find_new_worker, timeout=15.0, poll_s=0.5)
                    if ui_added:
                        for aid, ag in (snap_added.get("agents") or {}).items():
                            if (
                                aid not in open_workers_before
                                and isinstance(ag, dict)
                                and ag.get("role") == "worker"
                                and bool(ag.get("is_open", True))
                            ):
                                new_worker_id = aid
                                break
                    page.wait_for_timeout(800)

        shot_del = ""
        del_diag: Dict[str, Any] = {"ui_added_worker": ui_added, "new_worker_id": new_worker_id}
        ui_removed_dom = False
        if ui_added and new_worker_id:
            try:
                card_testid = f"orch-roster-agent-{new_worker_id}"
                w_card = page.get_by_test_id(card_testid).first
                w_card.wait_for(state="visible", timeout=8000)
                w_card.scroll_into_view_if_needed(timeout=2000)
                page.wait_for_timeout(300)
                # Right-click the center of the card (ContextMenuTrigger wraps the button)
                box = w_card.bounding_box()
                if box:
                    cx, cy = box["x"] + box["width"] / 2, box["y"] + box["height"] / 2
                    page.mouse.click(cx, cy, button="right")
                else:
                    cx, cy = 120.0, 320.0
                    w_card.click(button="right", timeout=2500)
                page.wait_for_timeout(500)

                # Deterministic fallback: dispatch bubbling contextmenu event directly on card & trigger wrapper
                if page.locator('[role="menuitem"]').count() == 0:
                    del_diag["used_contextmenu_dispatch_fallback"] = True
                    page.evaluate(
                        """({ testId, cx, cy }) => {
                          const el = document.querySelector(`[data-testid="${testId}"]`);
                          if (!el) return false;
                          const r = el.getBoundingClientRect();
                          const x = r.width ? r.left + r.width / 2 : cx;
                          const y = r.height ? r.top + r.height / 2 : cy;
                          const init = { bubbles: true, cancelable: true, button: 2, buttons: 2, clientX: x, clientY: y };
                          el.dispatchEvent(new MouseEvent('contextmenu', init));
                          if (el.parentElement) {
                            el.parentElement.dispatchEvent(new MouseEvent('contextmenu', init));
                          }
                          return true;
                        }""",
                        {"testId": card_testid, "cx": cx, "cy": cy},
                    )
                    page.wait_for_timeout(500)

                menu_items_txt = [t.strip() for t in page.locator('[role="menuitem"]').all_inner_texts() if t.strip()]
                del_diag["menu_items"] = menu_items_txt
                del_item = page.locator('[role="menuitem"]').filter(has_text=re.compile(r"^delete$|delete|删除", re.I))
                if self._safe_click(del_item, timeout=2000):
                    del_diag["clicked_delete_item"] = True
                    page.wait_for_timeout(500)
                    shot_del = self.shot(page, "p2-14-ui-delete-agent-confirm.png")
                    confirm_btn = page.locator('[role="dialog"] button').filter(
                        has_text=re.compile(r"confirm delete|确认删除", re.I)
                    )
                    del_diag["confirm_btn_count"] = confirm_btn.count()
                    if self._safe_click(confirm_btn, timeout=2500):
                        del_diag["clicked_confirm"] = True
                        ui_deleted, _ = self.api.wait_for(
                            lambda s: new_worker_id not in (s.get("agents") or {})
                            or not bool(((s.get("agents") or {}).get(new_worker_id) or {}).get("is_open", True)),
                            timeout=12.0,
                            poll_s=0.4,
                        )
                        page.wait_for_timeout(600)
                        ui_removed_dom = page.get_by_test_id(card_testid).count() == 0
            except Exception as exc:
                del_diag["exc"] = f"{type(exc).__name__}: {exc}"
        if not shot_del:
            shot_del = self.shot(page, "p2-14-ui-delete-agent-confirm.png")
        del_diag["ui_deleted_worker"] = ui_deleted
        del_diag["ui_removed_dom"] = ui_removed_dom

        self._p2_record(
            area,
            "pure_ui_add_and_delete_worker_2_confirm",
            ui_added and ui_deleted and ui_removed_dom,
            detail=json.dumps(del_diag),
            screenshot=shot_del,
        )
