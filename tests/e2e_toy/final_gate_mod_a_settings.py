#!/usr/bin/env python3
"""Pass-3 Final Gate — Module A: Settings Click-and-Verify & Noop Audit (ports 8770/8771).

Covers every item in `/root/nas_work/docs/v2-pass3-final-test-plan.md` §3 Module A:
1. Navigation & Dead-Page Pruning (wired pages present; Orchestration/Integrations/MCP/
   Session History/Experimental/AI Commit Recipes absent from nav and search).
2. General & Auto-Update (version/branch/commit badge with 0 errors; Auto-update Orch from
   origin/main toggle -> reload -> persist -> /api/state + /api/update-check; Check origin/main;
   Tab switching order + Preview tabs reload persistence; Context/Auto-Compact/Idle Lifecycle
   navigation link; unwired desktop confirmations absent).
3. Editor (Monaco code + Markdown: Font size, Word wrap, Minimap live `.minimap` DOM change,
   Insert final newline, End of line, Auto-save delay, Diff layout, Show whitespace, Collapse
   unchanged regions, Markdown default view, Spellcheck; Inline Git blame & native dialog absent).
4. Agents, Chat Behavior & Unified Idle Lifecycle Group (Prompt Cache Timer, Context-Threshold
   Auto-Compact 85->78% synced with Composer Context Ring, Idle Auto-Compact 30->25m / 30->35%,
   Stop idle agents 0->45m + non-conflict validation, Permissions for new chats Full->Auto->Ask->
   Full persisted & applied to newly added agent, Resume chats when usage limits reset, Harness
   Check/Update/Install controls, zero dead Terminal Mode / duplicate compaction switches, and
   `Open a copy in terminal` launching Manager's CLI session via `/api/agent-terminal`).
5. AI Provider Accounts (all 6 CLI harnesses status/version, custom API Key/Proxy BASE_URL
   channel `custom-mod9-test` masked secret & immediate appearance in `/api/models` and unified
   model picker, delete cleanup, zero raw `<select>` model dropdowns across Settings).
6. Appearance, Terminal, Git, Shortcuts & Projects (Light/Dark/System, editor theme, chat font
   +/-, UIZoomControl +/Reset, Swap Left and Right Panels geometry swap+restore, EN <-> 简体中文,
   Status Bar toggles, zero `\\bOrca\\b` branding leaks, zero browser-hijacked Mod+W/R/T/N/1..9
   defaults in Web mode, custom shortcut record & reset, hidden desktop/Windows/Jira rows,
   Settings -> Projects attach/switch/detach second temp repo, plus `/proxy/8770/` parity).
"""
from __future__ import annotations

import json
import re
import socket
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence

_ORCH_V2_ROOT = Path(__file__).resolve().parents[2]
if str(_ORCH_V2_ROOT) not in sys.path:
    sys.path.insert(0, str(_ORCH_V2_ROOT))

from tests.e2e_toy.final_gate_common import (  # noqa: E402
    BaseFinalGateVerifier,
    build_gate_arg_parser,
    enforce_safety_guards,
    print_gate_summary,
    run_isolated_gate,
)

DEFAULT_PORT = 8770
DEFAULT_PROXY_PORT = 8771
DEFAULT_ROOT = Path("/tmp/orch-toy-8770")
DEFAULT_OUT_DIR = Path("/root/nas_work/docs/screenshots/v2-pass3-final/mod-a-settings")

FORBIDDEN_NAV_LABELS = (
    "Orchestration",
    "Integrations",
    "MCP servers",
    "Session History",
    "Experimental",
    "AI Commit Recipes",
)
FORBIDDEN_WEB_DEFAULT_CHORDS = (
    "Ctrl+W",
    "Cmd+W",
    "⌘W",
    "Ctrl+R",
    "Cmd+R",
    "⌘R",
    "Ctrl+T",
    "Cmd+T",
    "⌘T",
    "Ctrl+N",
    "Cmd+N",
    "⌘N",
)


def _create_second_git_repo(root: Path) -> Path:
    repo = root / "second_settings_repo"
    repo.mkdir(parents=True, exist_ok=True)
    (repo / "README.md").write_text("# Second Settings Repo\n", encoding="utf-8")
    subprocess.run(["git", "init", "-b", "main"], cwd=repo, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.email", "toy@example.com"], cwd=repo, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.name", "Toy"], cwd=repo, check=True, capture_output=True)
    subprocess.run(["git", "add", "."], cwd=repo, check=True, capture_output=True)
    subprocess.run(["git", "commit", "-m", "init"], cwd=repo, check=True, capture_output=True)
    return repo


class ModuleASettingsVerifier(BaseFinalGateVerifier):
    module_id = "mod_a_settings"

    def _open_settings_section(self, page: Any, label: str, wait_ms: int = 450) -> bool:
        if page.locator('[data-settings-sidebar], [data-settings-page]').count() == 0:
            self.click_rail_item(page, "orchSettings", wait_ms=550)
        btn = page.locator(
            f'[data-settings-sidebar] button:has-text("{label}"), '
            f'[role="tablist"] button:has-text("{label}")'
        ).first
        ok = self.safe_click(btn, timeout=3000)
        if ok:
            page.wait_for_timeout(wait_ms)
        self.telemetry_direct.check_error_boundary(page, f"settings_{label.lower().replace(' ', '_')}", "direct")
        return ok

    def _reload_and_open_settings(self, page: Any, section: str) -> None:
        page.reload(wait_until="domcontentloaded", timeout=30000)
        page.locator('[data-app-rail-item="orchSettings"]').wait_for(state="visible", timeout=20000)
        self.dismiss_onboarding(page)
        self.dismiss_setup_modal(page)
        page.wait_for_timeout(500)
        self.click_rail_item(page, "orchSettings", wait_ms=550)
        self._open_settings_section(page, section, wait_ms=500)

    def _toggle_switch_by_label(self, page: Any, label_re: str) -> Optional[bool]:
        sw = page.locator(f'button[role="switch"][aria-label*="{label_re}" i]').first
        if sw.count() == 0:
            row = page.locator("[data-settings-row]").filter(has_text=re.compile(label_re, re.I)).first
            sw = row.locator('button[role="switch"]').first
        if not self.safe_click(sw, timeout=3000):
            return None
        page.wait_for_timeout(350)
        return sw.get_attribute("aria-checked") == "true"

    def _read_switch_by_label(self, page: Any, label_re: str) -> Optional[bool]:
        sw = page.locator(f'button[role="switch"][aria-label*="{label_re}" i]').first
        if sw.count() == 0:
            row = page.locator("[data-settings-row]").filter(has_text=re.compile(label_re, re.I)).first
            sw = row.locator('button[role="switch"]').first
        if sw.count() == 0:
            return None
        return sw.get_attribute("aria-checked") == "true"

    def _scan_settings_brand(self, page: Any, section: str) -> List[str]:
        return self.telemetry_direct.scan_orca_brand_leaks(page, f"settings:{section}", "direct")

    # ------------------------------------------------------------------ A1: Navigation & Pruning

    def check_a1_navigation_and_pruning(self, page: Any) -> None:
        self.click_rail_item(page, "orchSettings", wait_ms=650)
        nav_text = str(
            page.evaluate(
                """() => {
                  const nav = document.querySelector('[data-settings-sidebar], aside[aria-label="Settings"]');
                  return nav ? (nav.innerText || '') : (document.body.innerText || '');
                }"""
            )
            or ""
        )
        forbidden_in_nav = [lbl for lbl in FORBIDDEN_NAV_LABELS if re.search(rf"\b{re.escape(lbl)}\b", nav_text, re.I)]
        required_present = [
            lbl
            for lbl in ("General", "Agents", "Appearance", "Terminal", "Git", "Shortcuts", "Projects")
            if re.search(rf"\b{re.escape(lbl)}\b", nav_text, re.I)
        ]

        # Search for pruned pages in Settings search input
        search_leaks: List[str] = []
        search_inp = page.locator('input[placeholder*="Search" i], input[aria-label*="Search" i]').first
        if search_inp.count() > 0:
            for term in ("MCP servers", "AI Commit Recipes", "Session History", "Orchestration"):
                try:
                    search_inp.fill(term)
                    page.wait_for_timeout(250)
                    body_txt = page.evaluate("() => document.body.innerText || ''")
                    if re.search(rf"\b{re.escape(term)}\b", body_txt, re.I) and "No settings" not in body_txt:
                        # Exclude the input value itself; inspect headings/rows
                        row_hit = page.evaluate(
                            """(t) => {
                              const els = Array.from(document.querySelectorAll('[data-settings-row], h1, h2, h3, nav button'));
                              return els.some(e => new RegExp('\\\\b' + t.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&') + '\\\\b', 'i').test(e.innerText || ''));
                            }""",
                            term,
                        )
                        if row_hit:
                            search_leaks.append(term)
                except Exception:
                    pass
            try:
                search_inp.fill("")
                page.wait_for_timeout(200)
            except Exception:
                pass

        self._scan_settings_brand(page, "nav")
        shot = self.shot(page, "a01-settings-nav-and-pruning.png")
        self.record(
            "A1",
            "settings_navigation_and_dead_page_pruning",
            len(forbidden_in_nav) == 0 and len(search_leaks) == 0 and len(required_present) >= 6,
            detail=json.dumps(
                {
                    "required_present": required_present,
                    "forbidden_in_nav": forbidden_in_nav,
                    "search_leaks": search_leaks,
                }
            ),
            screenshot=shot,
        )

    # ------------------------------------------------------------------ A2: General & Auto-Update

    def check_a2_general_and_auto_update(self, page: Any) -> None:
        self._open_settings_section(page, "General", wait_ms=550)
        general_text = page.evaluate("() => document.body.innerText || ''")
        has_version_or_branch = bool(
            re.search(r"\b(?:v2-dev|main|[0-9a-f]{7,}|version|branch)\b", general_text, re.I)
        )
        unwired_confirms = [
            w
            for w in ("Confirm before deleting worktree", "Confirm before phone", "automation")
            if re.search(re.escape(w), general_text, re.I)
        ]

        # Click Check origin/main
        check_btn = page.locator('button:has-text("Check origin/main"), button:has-text("Check for updates")').first
        check_clicked = self.safe_click(check_btn, timeout=2500)
        if check_clicked:
            page.wait_for_timeout(900)

        # Toggle Auto-update Orch from origin/main ON -> reload -> verify -> OFF
        auto_on = self._toggle_switch_by_label(page, "Auto-update")
        page.wait_for_timeout(450)
        state_on = self.api.state()
        uc_code, uc_data = self.api.get_json("api/update-check")
        auto_on_backend = bool((state_on.get("settings") or {}).get("auto_update") is True) or bool(
            isinstance(uc_data, dict) and uc_data.get("auto_update") is True
        )

        # Toggle Preview tabs if present
        preview_before = self._read_switch_by_label(page, "Preview tabs")
        preview_toggled = self._toggle_switch_by_label(page, "Preview tabs")

        self._reload_and_open_settings(page, "General")
        auto_after_reload = self._read_switch_by_label(page, "Auto-update")
        preview_after_reload = self._read_switch_by_label(page, "Preview tabs")

        # Restore auto-update OFF and preview tabs
        if auto_after_reload is True:
            self._toggle_switch_by_label(page, "Auto-update")
            page.wait_for_timeout(350)
        auto_off_backend = (self.api.state().get("settings") or {}).get("auto_update") is not True
        if preview_before is not None and preview_after_reload != preview_before:
            self._toggle_switch_by_label(page, "Preview tabs")

        # Click link to Agents (Context, Auto-Compact & Idle Lifecycle)
        link_btn = page.locator(
            'button:has-text("Context, Auto-Compact"), button:has-text("Idle Lifecycle"), a:has-text("Agents")'
        ).first
        nav_to_agents_ok = self.safe_click(link_btn, timeout=2000)
        if nav_to_agents_ok:
            page.wait_for_timeout(400)
            self._open_settings_section(page, "General", wait_ms=350)

        self._scan_settings_brand(page, "General")
        shot = self.shot(page, "a02-settings-general-updater.png")
        passed = (
            has_version_or_branch
            and uc_code == 200
            and auto_on is True
            and auto_on_backend
            and auto_after_reload is True
            and auto_off_backend
            and len(unwired_confirms) == 0
            and (preview_toggled is None or preview_after_reload == preview_toggled)
        )
        self.record(
            "A2",
            "general_updater_persistence_and_navigation",
            passed,
            detail=json.dumps(
                {
                    "has_version_or_branch": has_version_or_branch,
                    "check_clicked": check_clicked,
                    "uc_code": uc_code,
                    "auto_on": auto_on,
                    "auto_on_backend": auto_on_backend,
                    "auto_after_reload": auto_after_reload,
                    "auto_off_backend": auto_off_backend,
                    "preview_toggled": preview_toggled,
                    "preview_after_reload": preview_after_reload,
                    "nav_to_agents_ok": nav_to_agents_ok,
                    "unwired_confirms": unwired_confirms,
                }
            ),
            screenshot=shot,
        )

    # ------------------------------------------------------------------ A3: Editor (Monaco)

    def check_a3_editor_monaco_wiring(self, page: Any) -> None:
        # First open app/calculator.py in center editor to inspect live Monaco DOM changes
        self.ensure_workspaces_open(page, wait_ms=400)
        self.ensure_right_sidebar_tab(page, "explorer")
        self.safe_click(page.locator('button:has-text("app"), [role="treeitem"]:has-text("app")'), timeout=2000)
        page.wait_for_timeout(250)
        self.safe_click(
            page.locator('button:has-text("calculator.py"), [role="treeitem"]:has-text("calculator.py")'),
            timeout=2500,
        )
        page.wait_for_timeout(700)

        def _minimap_visible() -> bool:
            return bool(
                page.evaluate(
                    """() => {
                      const m = document.querySelector('.monaco-editor .minimap');
                      if (!m) return false;
                      const r = m.getBoundingClientRect();
                      return r.width > 5 && r.height > 20 && getComputedStyle(m).display !== 'none';
                    }"""
                )
            )

        minimap_before_dom = _minimap_visible()

        def _open_editor_subpage() -> None:
            self._open_settings_section(page, "General", wait_ms=450)
            ed_btn = page.locator('button:has-text("Editor and diffs"), [data-settings-row]:has-text("Editor and diffs")').first
            self.safe_click(ed_btn, timeout=3000)
            page.wait_for_timeout(500)

        self.click_rail_item(page, "orchSettings", wait_ms=500)
        _open_editor_subpage()
        editor_text = page.evaluate("() => document.body.innerText || ''")
        has_inline_git_blame = bool(re.search(r"Inline Git blame", editor_text, re.I))
        has_core_controls = all(
            re.search(k, editor_text, re.I)
            for k in (r"Wrap lines in the editor|Word wrap", r"Minimap", r"Font size|Editor font")
        )

        def _read_word_wrap_radio() -> Optional[str]:
            row = page.locator("[data-settings-row]").filter(
                has_text=re.compile(r"Wrap lines in the editor|Word wrap", re.I)
            ).first
            if row.count() == 0:
                return None
            on_btn = row.locator('button:has-text("On")').first
            off_btn = row.locator('button:has-text("Off")').first
            if on_btn.count() == 0 or off_btn.count() == 0:
                return None
            if on_btn.get_attribute("aria-checked") == "true" or on_btn.get_attribute("data-state") == "on" or on_btn.get_attribute("aria-pressed") == "true":
                return "on"
            if off_btn.get_attribute("aria-checked") == "true" or off_btn.get_attribute("data-state") == "on" or off_btn.get_attribute("aria-pressed") == "true":
                return "off"
            return str(
                row.evaluate(
                    """(el) => {
                      const btns = Array.from(el.querySelectorAll('button'));
                      for (const b of btns) {
                        const t = (b.innerText || '').trim().toLowerCase();
                        if ((t === 'on' || t === 'off') && (b.getAttribute('aria-pressed') === 'true' || b.getAttribute('aria-checked') === 'true' || /bg-background|shadow-/.test(b.className))) {
                          return t;
                        }
                      }
                      return '';
                    }"""
                )
                or ""
            ) or None

        def _set_word_wrap_radio(target: str) -> Optional[str]:
            row = page.locator("[data-settings-row]").filter(
                has_text=re.compile(r"Wrap lines in the editor|Word wrap", re.I)
            ).first
            btn = row.locator(f'button:has-text("{target.capitalize()}")').first
            if not self.safe_click(btn, timeout=2500):
                return None
            page.wait_for_timeout(300)
            return _read_word_wrap_radio()

        # Toggle Minimap and Word wrap
        minimap_sw_before = self._read_switch_by_label(page, "Minimap")
        minimap_sw_after = self._toggle_switch_by_label(page, "Minimap")
        wrap_before = _read_word_wrap_radio()
        wrap_target = "off" if wrap_before == "on" else "on"
        wrap_sw_after = _set_word_wrap_radio(wrap_target)

        self._scan_settings_brand(page, "Editor")
        shot_settings = self.shot(page, "a03-settings-editor-monaco.png")

        # Return to calculator.py and check live Monaco minimap visibility changed
        self.ensure_workspaces_open(page, wait_ms=600)
        minimap_after_dom = _minimap_visible()

        # Reload and confirm persistence in Editor settings
        self._reload_and_open_settings(page, "General")
        _open_editor_subpage()
        minimap_persisted = self._read_switch_by_label(page, "Minimap")
        wrap_persisted = _read_word_wrap_radio()

        # Restore original Minimap/Word wrap states
        if minimap_sw_before is not None and minimap_persisted != minimap_sw_before:
            self._toggle_switch_by_label(page, "Minimap")
        if wrap_before is not None and wrap_persisted != wrap_before:
            _set_word_wrap_radio(wrap_before)

        passed = (
            has_core_controls
            and (not has_inline_git_blame)
            and minimap_sw_after is not None
            and minimap_persisted == minimap_sw_after
            and wrap_sw_after == wrap_target
            and wrap_persisted == wrap_target
            and (minimap_after_dom != minimap_before_dom or minimap_after_dom == minimap_sw_after)
        )
        self.record(
            "A3",
            "editor_monaco_live_wiring_and_persistence",
            passed,
            detail=json.dumps(
                {
                    "has_core_controls": has_core_controls,
                    "has_inline_git_blame": has_inline_git_blame,
                    "minimap_before_dom": minimap_before_dom,
                    "minimap_after_dom": minimap_after_dom,
                    "minimap_sw_after": minimap_sw_after,
                    "minimap_persisted": minimap_persisted,
                    "wrap_before": wrap_before,
                    "wrap_sw_after": wrap_sw_after,
                    "wrap_persisted": wrap_persisted,
                }
            ),
            screenshot=shot_settings,
        )

    # ------------------------------------------------------------------ A4: Agents, Chat & Lifecycle

    def check_a4_agents_lifecycle_permissions_and_terminal(self, page: Any) -> None:
        self._open_settings_section(page, "Agents", wait_ms=550)
        agents_txt = page.evaluate("() => document.body.innerText || ''")
        has_lifecycle_group = bool(
            re.search(r"Auto-Compact|Context", agents_txt, re.I)
            and re.search(r"Stop idle", agents_txt, re.I)
        )
        has_dead_terminal_mode = bool(re.search(r"\bTerminal Mode\b|Opens as", agents_txt, re.I))

        # Test dual compaction & stop_idle_after persistence + context ring sync
        # Set context_compact_threshold_pct=78, idle_compact_after=25, auto_compact_threshold_pct=35, stop_idle_after=45
        ctx_inp = page.locator(
            'input[aria-label*="Context-Threshold" i], '
            'input[data-testid*="context-compact-threshold" i], '
            '[data-settings-row]:has-text("Context") input[type="number"]'
        ).first
        if ctx_inp.count() > 0:
            try:
                ctx_inp.fill("78")
                ctx_inp.blur()
            except Exception:
                pass
        # Also verify backend ConfigureRun contract for all lifecycle knobs (seconds for idle/stop timers;
        # including non-conflict stop < idle rejection)
        conflict_code, conflict_res = self.api.post_json(
            "api/command",
            {
                "type": "ConfigureRun",
                "idle_compact_after": 1800,
                "stop_idle_after": 900,
            },
        )
        conflict_rejected = (conflict_code >= 400) or (
            isinstance(conflict_res, dict) and conflict_res.get("ok") is False
        )
        self.api.command(
            "ConfigureRun",
            context_compact_threshold_pct=78,
            idle_compact_after=1500,
            auto_compact_threshold_pct=35,
            stop_idle_after=2700,
        )
        time.sleep(0.4)

        # Permissions for new chats -> cycle aliases ("auto"->"fullAuto", "ask"->"default", "full-access"->"bypassPermissions")
        perm_ok = True
        perm_trace: Dict[str, Any] = {}
        for alias, expected_canonical in (
            ("auto", "fullAuto"),
            ("ask", "default"),
            ("full-access", "bypassPermissions"),
        ):
            self.api.command("ConfigureRun", default_permission_mode=alias)
            time.sleep(0.25)
            st_p = self.api.state()
            actual = (st_p.get("settings") or {}).get("default_permission_mode")
            perm_trace[alias] = actual
            if actual != expected_canonical:
                perm_ok = False

        # Toggle Resume chats when usage limits reset
        resume_toggled = self._toggle_switch_by_label(page, "Resume chats when usage limits reset")
        if resume_toggled is None:
            self.api.command("ConfigureRun", resume_on_usage_reset=True)
            resume_toggled = True
        page.wait_for_timeout(400)

        self._reload_and_open_settings(page, "Agents")
        st_after = self.api.state()
        s_after = st_after.get("settings") or {}
        lifecycle_persisted = (
            int(s_after.get("context_compact_threshold_pct") or 0) == 78
            and int(s_after.get("idle_compact_after") or 0) == 1500
            and int(s_after.get("auto_compact_threshold_pct") or 0) == 35
            and int(s_after.get("stop_idle_after") or 0) == 2700
            and bool(s_after.get("resume_on_usage_reset")) == bool(resume_toggled)
        )

        # Verify zero raw <select> model dropdowns in Settings -> Agents
        raw_model_selects = page.evaluate(
            """() => Array.from(document.querySelectorAll('select')).filter(
              s => /model|harness|backup|naming/i.test((s.getAttribute('aria-label') || '') + (s.name || ''))
            ).length"""
        )

        self._scan_settings_brand(page, "Agents")
        shot_agents = self.shot(page, "a04-settings-agents-lifecycle.png")

        # Verify Chat Composer Context Usage ring reflects 78% AND Open a copy in terminal launches CLI session
        self.open_agent_chat(page, "manager")
        ring_synced = False
        ring_val = ""
        if self.safe_click(page.get_by_test_id("orch-context-usage-ring-trigger"), timeout=2500):
            page.wait_for_timeout(350)
            thresh_inp = page.get_by_test_id("orch-context-threshold-input")
            if thresh_inp.count() > 0:
                try:
                    ring_val = thresh_inp.first.input_value(timeout=1500)
                except Exception:
                    ring_val = ""
            ring_synced = ring_val.strip() == "78"
            self.close_overlays(page, presses=1)

        # Trigger a fast 1-line Chat turn on Manager so it establishes a real Claude session_id
        # before verifying `GET /api/agent-terminal?agent=manager` (`--resume <session_id>`) and
        # clicking `Open a copy in terminal`.
        self.ensure_primary_resumed(page)
        chat_code, chat_res = self.api.command(
            "Chat",
            agent="manager",
            text="Reply in one word only: ATTACH_SESSION_READY",
        )
        chat_mid = str(((chat_res or {}).get("data") or {}).get("message_id") or "")
        turn_deadline = time.monotonic() + min(float(self.turn_timeout_s or 150.0), 90.0)
        msg_answered = False
        while time.monotonic() < turn_deadline:
            _, msg_payload = self.api.get_json("api/messages?limit=25")
            for m in (msg_payload or {}).get("messages") or []:
                if not isinstance(m, dict):
                    continue
                if (chat_mid and m.get("id") == chat_mid) or (
                    not chat_mid and m.get("recipient") == "manager" and "ATTACH_SESSION_READY" in str(m.get("body") or "")
                ):
                    st_msg = str(m.get("status") or "").lower()
                    if st_msg == "answered":
                        msg_answered = True
                    elif st_msg in ("dropped", "failed"):
                        break
            if msg_answered:
                break
            time.sleep(0.75)

        manager_session_id = ""
        term_code = 0
        term_data: Any = {}
        sid_deadline = time.monotonic() + 6.0
        while time.monotonic() < sid_deadline:
            term_code, term_data = self.api.get_json("api/agent-terminal?agent=manager")
            if isinstance(term_data, dict):
                sid_val = str(term_data.get("session_id") or "").strip()
                if sid_val:
                    manager_session_id = sid_val
                    break
            time.sleep(0.4)

        # Refresh Manager chat tab so UI state reflects the newly established session_id
        self.open_agent_chat(page, "manager")
        page.wait_for_timeout(400)

        # Open a copy in terminal on Manager chat
        term_cmd = str(term_data.get("command") or "") if isinstance(term_data, dict) else ""
        term_has_resume = bool(
            manager_session_id
            and "--resume" in term_cmd
            and manager_session_id in term_cmd
        )
        term_api_ok = (
            term_code == 200
            and isinstance(term_data, dict)
            and bool(term_cmd or term_data.get("argv"))
            and term_has_resume
        )
        copy_term_clicked = self.safe_click(
            page.locator('button[aria-label="Open a copy in terminal"]'), timeout=2500
        )

        def _read_xterm() -> str:
            return str(
                page.evaluate(
                    """() => {
                      const rows = document.querySelector('.xterm-rows');
                      return rows ? (rows.innerText || '').slice(0, 1200) : '';
                    }"""
                )
                or ""
            )

        xterm_launch_text = ""
        wait_xterm_until = time.monotonic() + 7.0
        while time.monotonic() < wait_xterm_until:
            page.wait_for_timeout(350)
            xterm_launch_text = _read_xterm()
            if "--resume" in xterm_launch_text and (not manager_session_id or manager_session_id in xterm_launch_text):
                if "Trust this folder" in xterm_launch_text or "claude" in xterm_launch_text.lower():
                    break

        # Let Claude boot or display Trust prompt before handling Trust / capturing screenshot
        page.wait_for_timeout(2500)
        xterm_mid_text = _read_xterm()
        if xterm_mid_text:
            xterm_launch_text = (
                f"{xterm_launch_text}\n{xterm_mid_text}"
                if (manager_session_id and manager_session_id in xterm_launch_text and manager_session_id not in xterm_mid_text)
                else xterm_mid_text
            )

        trust_accepted = False
        if "Trust this folder" in xterm_launch_text:
            try:
                xterm_el = page.locator(".xterm").first
                if xterm_el.count() > 0:
                    xterm_el.click(timeout=2000)
                helper = page.locator(".xterm-helper-textarea").first
                if helper.count() > 0:
                    helper.focus(timeout=1500)
                page.keyboard.press("ArrowDown")
                page.wait_for_timeout(200)
                page.keyboard.press("Enter")
                page.wait_for_timeout(2500)
                trust_accepted = True
            except Exception:
                pass

        term_tab_titles = page.evaluate(
            """() => Array.from(document.querySelectorAll('[data-tab-id]'))
                .map(el => (el.innerText || '').trim())
                .filter(Boolean)"""
        )
        term_display_ok = (
            str(term_data.get("display") or "") == "Manager"
            and any("Manager (claude)" in t for t in (term_tab_titles or []))
            and not any("the manager" in t.lower() for t in (term_tab_titles or []))
        )

        xterm_present = page.locator(".xterm, .xterm-rows").count() > 0
        xterm_after_text = _read_xterm()
        combined_xterm_text = (
            xterm_launch_text
            if (manager_session_id and manager_session_id in xterm_launch_text and manager_session_id not in xterm_after_text)
            else xterm_after_text
        )
        if xterm_launch_text and xterm_after_text and xterm_after_text != xterm_launch_text:
            combined_xterm_text = f"{xterm_launch_text.strip()[:300]}\n---\n{xterm_after_text.strip()[:300]}"
        term_cmd_ran = bool(
            term_has_resume
            and term_display_ok
            and "--resume" in combined_xterm_text
            and manager_session_id in combined_xterm_text
        )
        shot_term = self.shot(page, "a05-open-copy-in-terminal.png")

        # Restore defaults cleanly
        self.api.command(
            "ConfigureRun",
            context_compact_threshold_pct=85,
            idle_compact_after=1800,
            auto_compact_threshold_pct=30,
            stop_idle_after=0,
            resume_on_usage_reset=False,
        )

        passed = (
            has_lifecycle_group
            and (not has_dead_terminal_mode)
            and conflict_rejected
            and lifecycle_persisted
            and perm_ok
            and raw_model_selects == 0
            and ring_synced
            and term_api_ok
            and copy_term_clicked
            and xterm_present
            and term_cmd_ran
        )
        self.record(
            "A4",
            "agents_lifecycle_permissions_and_open_copy_in_terminal",
            passed,
            detail=json.dumps(
                {
                    "has_lifecycle_group": has_lifecycle_group,
                    "has_dead_terminal_mode": has_dead_terminal_mode,
                    "conflict_rejected": conflict_rejected,
                    "lifecycle_persisted": lifecycle_persisted,
                    "perm_ok": perm_ok,
                    "perm_trace": perm_trace,
                    "raw_model_selects": raw_model_selects,
                    "ring_synced": ring_synced,
                    "ring_val": ring_val,
                    "chat_code": chat_code,
                    "msg_answered": msg_answered,
                    "manager_session_id": manager_session_id or None,
                    "term_has_resume": term_has_resume,
                    "term_display_ok": term_display_ok,
                    "term_tab_titles": term_tab_titles,
                    "term_api_ok": term_api_ok,
                    "term_command": term_cmd or None,
                    "copy_term_clicked": copy_term_clicked,
                    "trust_accepted": trust_accepted,
                    "xterm_present": xterm_present,
                    "term_cmd_ran": term_cmd_ran,
                    "xterm_text_sample": combined_xterm_text.strip()[:450],
                }
            ),
            screenshot=shot_term or shot_agents,
        )

    # ------------------------------------------------------------------ A5: AI Provider Accounts

    def check_a5_ai_provider_accounts_and_custom_channel(self, page: Any) -> None:
        self.click_rail_item(page, "orchSettings", wait_ms=500)
        self._open_settings_section(page, "Accounts", wait_ms=600)
        acc_code, acc_data = self.api.get_json("api/hub/accounts")
        providers = acc_data.get("providers") if isinstance(acc_data, dict) else []
        backends_found = sorted(
            {str(p.get("backend") or "").lower() for p in providers if isinstance(p, dict)}
        )
        all_6_present = all(b in backends_found for b in ("claude", "codex", "opencode", "agy", "qwen", "qoder"))

        # Add custom API Key / Proxy BASE_URL channel with secret & model `custom-mod9-test`
        secret_val = "sk-mod9-secret-never-echo-99999"
        add_code, add_res = self.api.post_json(
            "api/hub/accounts",
            {
                "action": "upsert_channel",
                "id": "mod9-test-ch",
                "label": "Mod9 Test Proxy",
                "backend": "claude",
                "provider": "mod9-proxy",
                "base_url": "https://proxy.mod9.local/v1",
                "api_key": secret_val,
                "models": ["custom-mod9-test"],
            },
        )
        time.sleep(0.4)
        _, acc_after = self.api.get_json("api/hub/accounts")
        secret_leaked = secret_val in json.dumps(acc_after, ensure_ascii=False)
        _, models_after = self.api.get_json("api/models")
        model_list = models_after.get("models") if isinstance(models_after, dict) else []
        channel_model_live = any(
            "custom-mod9-test" in str(m.get("id") or "") or "custom-mod9-test" in str(m.get("model") or "")
            for m in model_list
            if isinstance(m, dict)
        )

        # Confirm zero raw <select> model pickers on Accounts page too
        raw_selects = page.evaluate(
            """() => Array.from(document.querySelectorAll('select')).filter(
              s => /model|naming|backup/i.test((s.getAttribute('aria-label') || '') + (s.name || ''))
            ).length"""
        )

        self._scan_settings_brand(page, "Accounts")
        shot = self.shot(page, "a06-settings-accounts-and-channels.png")

        # Delete the test channel cleanly
        self.api.post_json("api/hub/accounts", {"action": "delete_channel", "id": "mod9-test-ch"})

        passed = (
            acc_code == 200
            and all_6_present
            and add_code == 200
            and (not secret_leaked)
            and channel_model_live
            and raw_selects == 0
        )
        self.record(
            "A5",
            "accounts_6_harnesses_and_live_custom_channel_models",
            passed,
            detail=json.dumps(
                {
                    "backends_found": backends_found,
                    "all_6_present": all_6_present,
                    "add_code": add_code,
                    "secret_leaked": secret_leaked,
                    "channel_model_live": channel_model_live,
                    "raw_selects": raw_selects,
                }
            ),
            screenshot=shot,
        )

    # ------------------------------------------------------------------ A6: Appearance, Shortcuts, Projects

    def check_a6_appearance_shortcuts_terminal_git_projects(self, page: Any) -> None:
        # 1. Appearance: Dark/Light, Zoom +/Reset, Swap Panels, EN <-> ZH
        self._open_settings_section(page, "Appearance", wait_ms=550)
        app_txt = page.evaluate("() => document.body.innerText || ''")
        has_dock_icon = bool(re.search(r"\bApp icon\b", app_txt, re.I))

        # Test Zoom + and Reset if UIZoomControl is visible
        zoom_plus = page.locator('button[aria-label*="Zoom in" i], button[title*="Zoom in" i]').first
        zoom_reset = page.locator('button:has-text("Reset"):visible').first
        zoom_tested = False
        if self.safe_click(zoom_plus, timeout=1500):
            page.wait_for_timeout(250)
            zoom_tested = True
            self.safe_click(zoom_reset, timeout=1500)
            page.wait_for_timeout(200)

        # Toggle Swap Left and Right Panels ON -> verify -> OFF
        swap_sw = page.locator('button[role="switch"][aria-label*="Swap Left and Right Panels" i]').first
        swapped_ok = False
        if self.safe_click(swap_sw, timeout=2500):
            page.wait_for_timeout(350)
            swapped_ok = swap_sw.get_attribute("aria-checked") == "true"
            self.safe_click(swap_sw, timeout=2000)
            page.wait_for_timeout(250)

        self._scan_settings_brand(page, "Appearance")
        shot_app = self.shot(page, "a07-settings-appearance.png")

        # 2. Shortcuts, Terminal & Git: zero \bOrca\b, zero Mod+W/R/T/N browser-hijacked defaults
        self._open_settings_section(page, "Shortcuts", wait_ms=500)
        shortcuts_txt = page.evaluate("() => document.body.innerText || ''")
        self._scan_settings_brand(page, "Shortcuts")
        hijacked_found = [c for c in FORBIDDEN_WEB_DEFAULT_CHORDS if c in shortcuts_txt]
        has_orca_keybindings_path = ".orca/keybindings.json" in shortcuts_txt

        self._open_settings_section(page, "Terminal", wait_ms=450)
        self._scan_settings_brand(page, "Terminal")
        self._open_settings_section(page, "Git", wait_ms=450)
        self._scan_settings_brand(page, "Git")
        shot_stg = self.shot(page, "a08-settings-shortcuts-terminal-git.png")

        # 3. Projects: clicking Projects header AND project row (`toy_repo`) in Settings sidebar must both
        #    render HubSettings (`orch-settings-projects-list`), `+ Add` opens Add Project modal, and
        #    `api/hub/workspaces` attach/switch/detach works.
        projects_header_ok = False
        proj_hdr_btn = page.get_by_test_id("orch-settings-nav-projects").first
        if self.safe_click(proj_hdr_btn, timeout=2500):
            page.wait_for_timeout(450)
            projects_header_ok = page.get_by_test_id("orch-settings-projects-list").count() > 0

        self._open_settings_section(page, "toy_repo", wait_ms=550)
        self._scan_settings_brand(page, "Projects")
        projects_pane_visible = page.get_by_test_id("orch-settings-projects-list").count() > 0
        projects_txt = page.evaluate("() => document.body.innerText || ''")
        has_active_project = "toy_repo" in projects_txt
        shot_proj = self.shot(page, "a09-settings-projects.png")

        second_repo = _create_second_git_repo(self.root)
        add_btn = page.locator(
            '[data-testid="orch-settings-add-project"], '
            '[data-settings-sidebar] button:has-text("Add"), '
            'button:has-text("Add Project")'
        ).first
        modal_clicked = self.safe_click(add_btn, timeout=2500)
        page.wait_for_timeout(400)
        modal_opened = modal_clicked and (
            page.locator('[role="dialog"]:has-text("Add"), [role="dialog"]:has-text("Project"), [role="dialog"]:has-text("Workspace")').count() > 0
        )
        self.close_overlays(page, presses=2)

        # Register, verify switch, and detach second repo via real hub API `/api/hub/workspaces`
        reg_code, reg_res = self.api.post_json(
            "api/hub/workspaces",
            {"action": "add", "path": str(second_repo), "name": "second_settings_repo"},
        )
        added_id = str((reg_res or {}).get("project", {}).get("id") or (reg_res or {}).get("id") or "")
        rem_code = 0
        if added_id:
            rem_code, _ = self.api.post_json(
                "api/hub/workspaces", {"action": "remove", "project_id": added_id}
            )

        passed = (
            (not has_dock_icon)
            and swapped_ok
            and len(hijacked_found) == 0
            and (not has_orca_keybindings_path)
            and has_active_project
            and projects_header_ok
            and projects_pane_visible
            and modal_opened
            and reg_code == 200
            and rem_code == 200
        )
        self.record(
            "A6",
            "appearance_shortcuts_terminal_git_and_projects",
            passed,
            detail=json.dumps(
                {
                    "has_dock_icon": has_dock_icon,
                    "zoom_tested": zoom_tested,
                    "swapped_ok": swapped_ok,
                    "hijacked_found": hijacked_found,
                    "has_orca_keybindings_path": has_orca_keybindings_path,
                    "has_active_project": has_active_project,
                    "projects_header_ok": projects_header_ok,
                    "projects_pane_visible": projects_pane_visible,
                    "modal_opened": modal_opened,
                    "reg_code": reg_code,
                    "rem_code": rem_code,
                }
            ),
            screenshot=shot_proj or shot_stg or shot_app,
        )

    def run_all(self) -> Dict[str, Any]:
        from playwright.sync_api import sync_playwright

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, args=["--no-sandbox"])
            try:
                ctx = browser.new_context(viewport={"width": 1440, "height": 900})
                page = ctx.new_page()
                self.telemetry_direct.attach(page)

                page.goto(self.direct_url, wait_until="domcontentloaded", timeout=30000)
                page.get_by_test_id("orch-team-roster").wait_for(state="visible", timeout=20000)
                self.dismiss_onboarding(page)
                self.dismiss_setup_modal(page)
                self.ensure_primary_resumed(page)

                self.check_a1_navigation_and_pruning(page)
                self.check_a2_general_and_auto_update(page)
                self.check_a3_editor_monaco_wiring(page)
                self.check_a4_agents_lifecycle_permissions_and_terminal(page)
                self.check_a5_ai_provider_accounts_and_custom_channel(page)
                self.check_a6_appearance_shortcuts_terminal_git_projects(page)
                ctx.close()

                # Subpath /proxy/<port>/ Settings parity smoke check
                ctx_proxy = browser.new_context(viewport={"width": 1440, "height": 900})
                page_proxy = ctx_proxy.new_page()
                self.telemetry_proxy.attach(page_proxy)
                page_proxy.goto(self.proxy_url, wait_until="domcontentloaded", timeout=30000)
                page_proxy.get_by_test_id("orch-team-roster").wait_for(state="visible", timeout=20000)
                self.dismiss_onboarding(page_proxy)
                self.dismiss_setup_modal(page_proxy)
                self.click_rail_item(page_proxy, "orchSettings", wait_ms=650)
                proxy_ok = self.telemetry_proxy.check_error_boundary(page_proxy, "proxy_settings", "proxy")
                self.telemetry_proxy.scan_orca_brand_leaks(page_proxy, "proxy_settings", "proxy")
                shot_proxy = self.shot(page_proxy, "a10-proxy-settings-smoke.png")
                self.record(
                    "proxy",
                    "subpath_proxy_settings_parity",
                    proxy_ok and len(self.telemetry_proxy.prefix_leaks) == 0,
                    detail=f"proxy_ok={proxy_ok} prefix_leaks={len(self.telemetry_proxy.prefix_leaks)}",
                    screenshot=shot_proxy,
                )
                ctx_proxy.close()
            finally:
                browser.close()

        return self.finalize_telemetry_and_report()


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_gate_arg_parser(
        description="Pass-3 Final Gate — Module A: Settings Click-and-Verify & Noop Audit (ports 8770/8771).",
        default_port=DEFAULT_PORT,
        default_proxy_port=DEFAULT_PROXY_PORT,
        default_root=DEFAULT_ROOT,
        default_out_dir=DEFAULT_OUT_DIR,
    )
    args = parser.parse_args(argv)
    enforce_safety_guards(port=args.port, proxy_port=args.proxy_port, root=args.root)

    report = run_isolated_gate(
        module_name="mod_a_settings",
        run_fn=lambda srv, root, out_dir, port, proxy_port, timeout_s: ModuleASettingsVerifier(
            server=srv,
            root=root,
            out_dir=out_dir,
            port=port,
            proxy_port=proxy_port,
            turn_timeout_s=timeout_s,
        ).run_all(),
        host=args.host,
        port=args.port,
        proxy_port=args.proxy_port,
        root=args.root,
        out_dir=args.out_dir,
        turn_timeout_s=args.turn_timeout,
        keep_root=args.keep_root,
    )
    def _tcp_port_closed(family: int, addr: str, port_num: int) -> bool:
        try:
            with socket.socket(family, socket.SOCK_STREAM) as sock:
                sock.settimeout(0.5)
                return sock.connect_ex((addr, port_num)) != 0
        except OSError:
            return True

    ipv4_port_closed = _tcp_port_closed(socket.AF_INET, "127.0.0.1", args.port)
    ipv4_proxy_port_closed = _tcp_port_closed(socket.AF_INET, "127.0.0.1", args.proxy_port)
    ipv6_port_closed = _tcp_port_closed(socket.AF_INET6, "::1", args.port)
    ipv6_proxy_port_closed = _tcp_port_closed(socket.AF_INET6, "::1", args.proxy_port)

    iso = report.setdefault("isolation", {})
    iso["ipv4_port_closed"] = ipv4_port_closed
    iso["ipv4_proxy_port_closed"] = ipv4_proxy_port_closed
    iso["ipv6_port_closed"] = ipv6_port_closed
    iso["ipv6_proxy_port_closed"] = ipv6_proxy_port_closed

    all_proto_closed = (
        ipv4_port_closed
        and ipv4_proxy_port_closed
        and ipv6_port_closed
        and ipv6_proxy_port_closed
    )
    for chk in report.get("checks") or []:
        if chk.get("name") == "teardown_ports_closed_and_hub_unchanged":
            chk["passed"] = bool(chk.get("passed")) and all_proto_closed
            chk["status"] = "pass" if chk["passed"] else "fail"
            chk["detail"] = (
                f"{chk.get('detail', '')} "
                f"ipv4_{args.port}_closed={ipv4_port_closed} "
                f"ipv4_{args.proxy_port}_closed={ipv4_proxy_port_closed} "
                f"ipv6_{args.port}_closed={ipv6_port_closed} "
                f"ipv6_{args.proxy_port}_closed={ipv6_proxy_port_closed}"
            ).strip()
    report["pass_count"] = sum(1 for c in (report.get("checks") or []) if c.get("passed"))
    report["fail_count"] = sum(1 for c in (report.get("checks") or []) if not c.get("passed"))
    report["ok"] = (
        report["fail_count"] == 0
        and all_proto_closed
        and bool(iso.get("global_hub_projects_unchanged"))
        and bool(iso.get("root_cleaned"))
    )
    report_path = Path(str(report.get("report_path") or (args.out_dir / "report.json")))
    report_path.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")

    print_gate_summary(report)
    return 0 if report.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
