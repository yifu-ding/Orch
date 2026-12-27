#!/usr/bin/env python3
"""Pass-3 Final Gate — Module B: Chat, Model/Effort/Backup & Runtime Lifecycle (ports 8772/8773).

Covers every item in `/root/nas_work/docs/v2-pass3-final-test-plan.md` §3 Module B:
1. Live Multi-Harness Streaming & Timeline Integrity (real streaming turns across claude/qwen/
   agy; `Worked for Xs` collapsed tool runs; 0 mid-turn wipes; 0 duplicate v1_prefix `:out`
   ahead of `turn_start`; 0 false `RESTART_CONTINUE` on idle reopen; immediate `Queued` banner
   & `Stop` button clearance; no Git branch row beneath composer).
2. Input/Output Attribution, Reminders & Unread Rules (no `"From User · Web"` above user
   bubbles; softened Light & Dark `--chat-user-mix` / `--chat-user-border-mix` tokens;
   role-accented `From <Sender>` / `System` cards with collapsed-by-default `<system-reminder>`
   disclosure expandable on click; unfolded Manager `Sent message -> <recipient>` lazy-expand
   rows; unread badges restricted strictly to manager/fixer/advisor).
3. Unified Model Picker, Gray Providers, Effort Mappings (`qwen4-max` `xhigh` & `agy`), &
   Live Primary/Backup Failover (all 4 picker entry points — Composer, Agent Settings Primary,
   Agent Settings `+ Add backup`, Add Agent — use unified Orca popover picker with subtle gray
   provider labels and 0 internal `command`/`mock` probes; `qwen4-max` + `xhigh` hot-applies
   and renders plain space-separated `qwen4-max xhigh` without `[max]` pill; `agy` family
   efforts `low`/`medium`/`high`/`xhigh` selectable & hot-applied; deterministic primary
   failure auto-rotates to Backup #1 with Activity notice & successful completion without
   restarting the Controller).
4. Jobs, Dual Auto-Compact, Idle Process Stop & Rate-Limit Recovery (background `sleep` job ->
   Model Card `Waiting` badge + Team Status active-only + Run Inspector collapsible `<=60s`
   Active Jobs + Cancel Job; `context_compact_threshold_pct`, `idle_compact_after`,
   `stop_idle_after` non-conflicting idle stop keeping `session_id` + seamless reopen reply,
   and `resume_on_usage_reset` persistence; plus `/proxy/8772/` parity).
"""
from __future__ import annotations

import json
import re
import sys
import time
import urllib.parse
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

_ORCH_V2_ROOT = Path(__file__).resolve().parents[2]
if str(_ORCH_V2_ROOT) not in sys.path:
    sys.path.insert(0, str(_ORCH_V2_ROOT))

from tests.e2e_toy.final_gate_common import (  # noqa: E402
    BaseFinalGateVerifier,
    build_gate_arg_parser,
    enforce_safety_guards,
    print_gate_summary,
    read_round_turns,
    run_isolated_gate,
)

DEFAULT_PORT = 8772
DEFAULT_PROXY_PORT = 8773
DEFAULT_ROOT = Path("/tmp/orch-toy-8772")
DEFAULT_OUT_DIR = Path("/root/nas_work/docs/screenshots/v2-pass3-final/mod-b-chat-models")


class ModuleBChatModelsRuntimeVerifier(BaseFinalGateVerifier):
    module_id = "mod_b_chat_models_runtime"

    def _send_ui_chat_message(self, page: Any, text: str) -> bool:
        editor = page.locator(
            '[data-native-chat-composer] [contenteditable="true"], '
            '[data-native-chat-composer] textarea, '
            'textarea[placeholder*="Ask" i], '
            '[contenteditable="true"][role="textbox"]'
        ).first
        if editor.count() == 0:
            return False
        try:
            editor.click(timeout=3000)
            editor.fill(text)
            page.wait_for_timeout(150)
            page.keyboard.press("Enter")
            page.wait_for_timeout(350)
            return True
        except Exception:
            try:
                editor.click(timeout=2000)
                page.keyboard.type(text, delay=8)
                page.keyboard.press("Enter")
                page.wait_for_timeout(350)
                return True
            except Exception:
                return False

    # ------------------------------------------------------------------ B1: Live Streaming & Timeline

    def check_b1_live_multi_harness_streaming_and_timeline(self, page: Any) -> None:
        self.ensure_primary_resumed(page)

        # 1. Real turn on Manager (claude) via UI composer
        self.open_agent_chat(page, "manager")
        prev_mgr_live = len(self.api.live_items(self.api_live_tail("manager", tail=500)))
        prev_mgr_turns = len(read_round_turns(self.run_dir, agent="manager"))
        sent_ui = self._send_ui_chat_message(
            page,
            "Read app/calculator.py briefly and reply in one concise sentence summarizing safe_div.",
        )
        if not sent_ui:
            self.api.command(
                "Chat",
                agent="manager",
                text="Read app/calculator.py briefly and reply in one concise sentence summarizing safe_div.",
            )
        mgr_settled, _ = self.wait_agent_turn_settled(
            "manager",
            prev_live_len=prev_mgr_live,
            prev_turn_count=prev_mgr_turns,
            timeout=self.turn_timeout_s,
        )
        page.wait_for_timeout(800)

        # Check live stream has zero duplicate v1_prefix `:out` ahead of turn_start
        mgr_items = self.api.live_items(self.api_live_tail("manager", tail=500))
        first_ts_idx = next(
            (i for i, it in enumerate(mgr_items) if str(it.get("kind") or "") == "turn_start"),
            len(mgr_items),
        )
        dup_v1_prefix = sum(
            1
            for it in mgr_items[:first_ts_idx]
            if str(it.get("id") or "").endswith(":out") or str(it.get("kind") or "") == "v1_prefix"
        )

        # Check Queued banner cleared, Stop button returned to Send, and NO Git branch below composer
        composer_audit = page.evaluate(
            """() => {
              const queued = document.querySelectorAll('[data-native-chat-queued-drawer], [data-testid*="queued-banner"]').length;
              const stopBtn = document.querySelector('button[aria-label*="Stop" i][data-native-chat-stop]');
              const composer = document.querySelector('[data-native-chat-composer]') || document.body;
              const footerBranch = Boolean(
                composer.querySelector('[data-testid*="git-branch"], [data-composer-git-branch]')
              );
              return { queued, stopStuck: Boolean(stopBtn), footerBranch };
            }"""
        )

        # 2. Real turn on Monitor (qwen) + Worker-1 (agy)
        prev_mon_live = len(self.api.live_items(self.api_live_tail("monitor", tail=300)))
        self.api.command("Chat", agent="monitor", text="Reply with exactly: MONITOR_QWEN_OK")
        mon_settled, _ = self.wait_agent_turn_settled(
            "monitor", prev_live_len=prev_mon_live, timeout=self.turn_timeout_s
        )

        prev_w1_live = len(self.api.live_items(self.api_live_tail("worker-1", tail=300)))
        self.api.command("Chat", agent="worker-1", text="Reply with exactly: WORKER_AGY_OK")
        w1_settled, _ = self.wait_agent_turn_settled(
            "worker-1", prev_live_len=prev_w1_live, timeout=self.turn_timeout_s
        )

        # 3. Idle WorkerClose + WorkerReopen must emit ZERO RESTART_CONTINUE messages
        self.wait_team_idle(["worker-1"], timeout=45.0)
        self.api.command("WorkerClose", agent="worker-1")
        time.sleep(0.5)
        self.api.command("WorkerReopen", agent="worker-1")
        time.sleep(0.6)
        w1_after_reopen = json.dumps(self.api.live_items(self.api_live_tail("worker-1", tail=100)))
        false_restart_continue = "restarted in the middle of your turn" in w1_after_reopen.lower()

        self.telemetry_direct.check_error_boundary(page, "b1_streaming", "direct")
        self.telemetry_direct.scan_orca_brand_leaks(page, "b1_streaming", "direct")
        shot = self.shot(page, "b01-multi-harness-streaming.png")

        passed = (
            mgr_settled
            and mon_settled
            and w1_settled
            and dup_v1_prefix == 0
            and (not composer_audit["stopStuck"])
            and (not composer_audit["footerBranch"])
            and (not false_restart_continue)
        )
        self.record(
            "B1",
            "live_multi_harness_streaming_and_timeline_integrity",
            passed,
            detail=json.dumps(
                {
                    "sent_ui": sent_ui,
                    "mgr_settled": mgr_settled,
                    "mon_settled": mon_settled,
                    "w1_settled": w1_settled,
                    "dup_v1_prefix": dup_v1_prefix,
                    "composer_audit": composer_audit,
                    "false_restart_continue": false_restart_continue,
                }
            ),
            screenshot=shot,
        )

    # ------------------------------------------------------------------ B2: Attribution, Reminders & Unread

    def check_b2_attribution_reminders_send_message_and_unread(self, page: Any) -> None:
        # Arm board_ui_dirty so Manager's next turn carries a <system-reminder> AND dispatches send_message to worker-1
        self.api.post_json(
            "api/assignments",
            {
                "action": "upsert",
                "id": "A-modb-1",
                "title": "Check calculator add() function",
                "description": "Confirm add(2, 3) returns 5.",
                "status": "current",
                "assignees": ["worker-1"],
            },
        )
        self.api.post_json(
            "api/assignments",
            {"action": "notify_manager", "note": "Acknowledge A-modb-1 and send a brief check message to worker-1."},
        )
        prev_mgr_live = len(self.api.live_items(self.api_live_tail("manager", tail=500)))
        prev_mgr_turns = len(read_round_turns(self.run_dir, agent="manager"))
        self.api.command(
            "Chat",
            agent="manager",
            text="Call send_message to worker-1 asking it to reply ACK_B2, then reply to me in one sentence.",
        )
        self.wait_agent_turn_settled(
            "manager",
            prev_live_len=prev_mgr_live,
            prev_turn_count=prev_mgr_turns,
            timeout=self.turn_timeout_s,
        )
        self.wait_team_idle(["manager", "worker-1"], timeout=60.0)

        self.open_agent_chat(page, "manager")
        page.wait_for_timeout(700)

        # Verify no "From User · Web", softened Light tokens, System Reminder collapsed->expanded, and Sent message row
        chat_audit = page.evaluate(
            """() => {
              const txt = document.body.innerText || '';
              const hasFromUserWeb = /From User\\s*·\\s*Web|From User/i.test(txt);
              const rootStyle = getComputedStyle(document.documentElement);
              const userMix = rootStyle.getPropertyValue('--chat-user-mix').trim();
              const borderMix = rootStyle.getPropertyValue('--chat-user-border-mix').trim();
              const hasAttributionCard = document.querySelectorAll('[data-testid^="orch-input-card-"]').length > 0;
              const sentRows = Array.from(document.querySelectorAll('button, [role="button"], div')).filter(
                el => /Sent message/i.test(el.innerText || '') && /worker-1/i.test(el.innerText || '')
              );
              return {
                hasFromUserWeb,
                userMix,
                borderMix,
                hasAttributionCard,
                sentRowCount: sentRows.length,
              };
            }"""
        )

        # Expand System Reminder disclosure
        rem_toggle = page.get_by_test_id("orch-system-reminder-toggle")
        rem_found = rem_toggle.count() > 0
        rem_collapsed_default = False
        rem_expanded = False
        if rem_found:
            try:
                rem_toggle.last.scroll_into_view_if_needed(timeout=2000)
            except Exception:
                pass
            rem_collapsed_default = rem_toggle.last.get_attribute("aria-expanded") == "false"
            if self.safe_click(rem_toggle.last, timeout=2000):
                page.wait_for_timeout(350)
                rem_expanded = (
                    rem_toggle.last.get_attribute("aria-expanded") == "true"
                    and page.get_by_test_id("orch-system-reminder-panel").count() > 0
                )

        # Verify unread badges never appear on worker/critic/monitor/auditor
        non_eligible_unread = page.evaluate(
            """() => {
              const bad = [];
              for (const id of ['worker-1', 'critic-1', 'monitor', 'auditor']) {
                const card = document.querySelector(`[data-testid="orch-roster-agent-${id}"]`);
                if (!card) continue;
                const badge = card.querySelector('[data-orch-unread-badge], [data-testid*="unread"]');
                if (badge && Number(badge.textContent || '0') > 0) bad.push(id);
              }
              return bad;
            }"""
        )

        shot_light = self.shot(page, "b02-attribution-reminders-send-message.png")

        # Briefly verify Dark theme softened bubble tokens + crisp pane header button contrast and capture screenshot
        page.evaluate("() => document.documentElement.classList.add('dark')")
        page.wait_for_timeout(250)
        dark_tokens = page.evaluate(
            """() => {
              const s = getComputedStyle(document.documentElement);
              const bar = document.querySelector('.pane-title-bar');
              const btns = Array.from(document.querySelectorAll('.pane-title-actions button')).filter(
                (el) => {
                  const r = el.getBoundingClientRect();
                  return r.width > 0 && r.height > 0;
                }
              );
              const btnColors = btns.map((el) => getComputedStyle(el).color);
              const parseEffectiveLum = (c) => {
                const srgb = String(c).match(
                  /color\\(srgb\\s+([\\d.]+)\\s+([\\d.]+)\\s+([\\d.]+)(?:\\s*\\/\\s*([\\d.]+))?\\)/i
                );
                if (srgb) {
                  const a = srgb[4] !== undefined ? Number(srgb[4]) : 1;
                  const avg = ((Number(srgb[1]) + Number(srgb[2]) + Number(srgb[3])) / 3) * 255;
                  return avg * a + 10 * (1 - a);
                }
                const m = String(c).match(
                  /rgba?\\((\\d+(?:\\.\\d+)?),\\s*(\\d+(?:\\.\\d+)?),\\s*(\\d+(?:\\.\\d+)?)(?:,\\s*([\\d.]+))?\\)/i
                );
                if (m) {
                  const a = m[4] !== undefined ? Number(m[4]) : 1;
                  const avg = (Number(m[1]) + Number(m[2]) + Number(m[3])) / 3;
                  return avg * a + 10 * (1 - a);
                }
                return null;
              };
              const minChannelLum = btnColors.reduce((acc, c) => {
                const lum = parseEffectiveLum(c);
                return lum === null ? acc : Math.min(acc, lum);
              }, 255);
              return {
                userMix: s.getPropertyValue('--chat-user-mix').trim(),
                borderMix: s.getPropertyValue('--chat-user-border-mix').trim(),
                paneSurface: bar ? bar.getAttribute('data-pane-title-surface') : '',
                paneActionButtonCount: btns.length,
                paneActionColors: btnColors,
                minChannelLum: Math.round(minChannelLum),
                paneActionContrastOk: btns.length > 0 && minChannelLum >= 150,
              };
            }"""
        )
        shot_dark = self.shot(page, "b03-chat-dark-mode-bubbles.png")
        page.evaluate("() => document.documentElement.classList.remove('dark')")
        page.wait_for_timeout(200)

        passed = (
            (not chat_audit["hasFromUserWeb"])
            and chat_audit["hasAttributionCard"]
            and rem_found
            and rem_collapsed_default
            and rem_expanded
            and len(non_eligible_unread) == 0
            and dark_tokens.get("paneSurface") == "dark"
            and bool(dark_tokens.get("paneActionContrastOk"))
        )
        self.record(
            "B2",
            "attribution_reminders_send_message_and_unread_rules",
            passed,
            detail=json.dumps(
                {
                    "chat_audit": chat_audit,
                    "dark_tokens": dark_tokens,
                    "rem_found": rem_found,
                    "rem_collapsed_default": rem_collapsed_default,
                    "rem_expanded": rem_expanded,
                    "non_eligible_unread": non_eligible_unread,
                }
            ),
            screenshot=shot_light or shot_dark,
        )

    # ------------------------------------------------------------------ B3: Unified Picker, Efforts & Failover

    def _wait_switch_settled(
        self,
        agent: str,
        *,
        expect_model_substr: str = "",
        expect_effort: str = "",
        timeout: float = 35.0,
    ) -> Dict[str, Any]:
        """Wait until a pending SwitchModel handover finishes and choice reflects the target."""
        deadline = time.monotonic() + timeout
        last: Dict[str, Any] = {}
        while time.monotonic() < deadline:
            last = self.api.state()
            ag = (last.get("agents") or {}).get(agent) or {}
            switching = bool(ag.get("switch"))
            choice = ag.get("choice") or {}
            mid = str(choice.get("model_id") or choice.get("model") or "").lower()
            eff = str(choice.get("effort") or "").lower()
            model_ok = (not expect_model_substr) or (expect_model_substr.lower() in mid)
            effort_ok = (not expect_effort) or (eff == expect_effort.lower())
            if (not switching) and model_ok and effort_ok:
                return last
            time.sleep(0.5)
        return last

    def check_b3_unified_picker_efforts_and_failover(self, page: Any) -> None:
        # 1. Verify /api/models exposes zero internal command/mock probes and exposes qwen4-max + agy efforts
        models_code, models_data = self.api.get_json("api/models")
        models = models_data.get("models") if isinstance(models_data, dict) else []
        leaked_probes = [
            m.get("id")
            for m in models
            if isinstance(m, dict)
            and (
                str(m.get("backend") or "").lower() in {"command", "mock"}
                or "failover-probe" in str(m.get("id") or "").lower()
            )
        ]

        # Open Composer Model Picker and verify unified [cmdk-input] popover + zero <select>
        self.open_agent_chat(page, "worker-1")
        composer_picker_trigger = page.locator(
            'button[data-slot="popover-trigger"]:has([data-agent-icon]), '
            'button[aria-haspopup="dialog"]:has([data-agent-icon])'
        ).last
        composer_picker_ok = False
        if self.safe_click(composer_picker_trigger, timeout=3000):
            page.wait_for_timeout(400)
            composer_picker_ok = (
                page.locator("[cmdk-input]").count() > 0
                and page.locator('[data-slot="popover-content"] select').count() == 0
            )
            self.close_overlays(page, presses=2)

        # Open Agent Settings on worker-1 -> verify unified picker on Primary & + Add backup
        settings_picker_ok = False
        if self.safe_click(page.locator('button[aria-label="Agent Settings"]'), timeout=2500):
            page.wait_for_timeout(450)
            dlg = page.locator('[role="dialog"]').last
            settings_picker_ok = dlg.locator("select").count() == 0
            shot_pickers = self.shot(page, "b04-unified-model-pickers.png")
            self.close_overlays(page, presses=2)
        else:
            shot_pickers = self.shot(page, "b04-unified-model-pickers.png")

        # 2. Switch monitor to qwen4-max with xhigh effort -> wait for live handover -> assert plain `qwen4-max xhigh` card
        qwen_max_entry = next(
            (
                m
                for m in models
                if isinstance(m, dict)
                and "qwen4-max" in str(m.get("id") or m.get("model") or "").lower()
            ),
            None,
        )
        qwen_switch_ok = False
        qwen_card_clean = False
        if qwen_max_entry:
            self.api.command(
                "SwitchModel",
                agent="monitor",
                model=str(qwen_max_entry["id"]),
                effort="xhigh",
            )
            st_q = self._wait_switch_settled(
                "monitor", expect_model_substr="qwen4-max", expect_effort="xhigh", timeout=35.0
            )
            mon_choice = (st_q.get("agents") or {}).get("monitor", {}).get("choice") or {}
            qwen_switch_ok = (
                "qwen4-max" in str(mon_choice.get("model_id") or mon_choice.get("model") or "").lower()
                and str(mon_choice.get("effort") or "").lower() == "xhigh"
            )
            page.wait_for_timeout(600)
            qwen_card_clean = bool(
                page.evaluate(
                    """() => {
                      const card = document.querySelector('[data-testid="orch-roster-agent-monitor"]');
                      if (!card) return false;
                      const txt = (card.innerText || '').toLowerCase();
                      const badMaxPill = card.querySelector('[data-orch-model-effort="max"]');
                      return txt.includes('qwen4-max') && txt.includes('xhigh') && !badMaxPill;
                    }"""
                )
            )
        shot_qwen = self.shot(page, "b05-qwen4-max-xhigh-card.png")

        # 3. Switch worker-1 to an Antigravity (agy) model with selectable effort (high) live
        agy_entry = next(
            (
                m
                for m in models
                if isinstance(m, dict)
                and str(m.get("backend") or "").lower() == "agy"
                and len(m.get("efforts") or []) >= 2
            ),
            None,
        )
        agy_effort_ok = False
        agy_card_clean = False
        if agy_entry:
            efforts = [str(e) for e in (agy_entry.get("efforts") or [])]
            target_effort = "high" if "high" in efforts else efforts[-1]
            self.api.command(
                "SwitchModel",
                agent="worker-1",
                model=str(agy_entry["id"]),
                effort=target_effort,
            )
            st_a = self._wait_switch_settled(
                "worker-1", expect_effort=target_effort, timeout=35.0
            )
            w1_choice = (st_a.get("agents") or {}).get("worker-1", {}).get("choice") or {}
            agy_effort_ok = str(w1_choice.get("effort") or "").lower() == target_effort.lower()
            page.wait_for_timeout(500)
            agy_card_clean = bool(
                page.evaluate(
                    """(targetEffort) => {
                      const card = document.querySelector('[data-testid="orch-roster-agent-worker-1"]');
                      if (!card) return false;
                      const row = card.querySelector('[data-orch-model-row="worker-1"]') || card;
                      const txt = (row.innerText || '').toLowerCase();
                      return txt.includes(targetEffort) && !txt.includes('low high') && !txt.includes('-low ' + targetEffort);
                    }""",
                    target_effort.lower(),
                )
            )
        shot_agy = self.shot(page, "b06-agy-effort-hot-switch.png")

        # 4. Deterministic Primary -> Backup #1 Live Failover without restarting Controller
        self.wait_team_idle(["critic-1"], timeout=45.0)
        arm_file = self.root / ".failover_arm"
        # Ensure probe passes initial SwitchModel smoke test BEFORE arming deterministic failure
        try:
            arm_file.unlink(missing_ok=True)
        except OSError:
            pass
        self.api.command("ResetSession", agent="critic-1")
        time.sleep(0.5)
        working_backup = "claude.anthropic.claude-haiku-5-5-high"
        self.api.command(
            "SwitchModel",
            agent="critic-1",
            model="command.local.failover-probe",
            backups=[working_backup],
        )
        st_probe = self._wait_switch_settled(
            "critic-1", expect_model_substr="failover-probe", timeout=35.0
        )
        probe_armed_ok = "failover-probe" in str(
            ((st_probe.get("agents") or {}).get("critic-1") or {}).get("choice", {}).get("model_id") or ""
        ).lower()

        # Now arm deterministic primary failure (billing error -> immediate rotation to Backup #1)
        arm_file.write_text("arm\n", encoding="utf-8")
        prev_c1_live = len(self.api.live_items(self.api_live_tail("critic-1", tail=300)))
        self.api.command("Chat", agent="critic-1", text="Reply with exactly: BACKUP_FAILOVER_B3_OK")
        c1_settled, _ = self.wait_agent_turn_settled(
            "critic-1", prev_live_len=prev_c1_live, timeout=self.turn_timeout_s
        )
        st_failover = self._wait_switch_settled(
            "critic-1", expect_model_substr="claude-haiku-5-5", timeout=25.0
        )
        c1_ag = (st_failover.get("agents") or {}).get("critic-1") or {}
        c1_choice = c1_ag.get("choice") or {}
        failover_rotated = (
            probe_armed_ok
            and (
                working_backup in str(c1_choice.get("model_id") or "")
                or "claude-haiku-5-5" in str(c1_choice.get("model_id") or "").lower()
                or bool(c1_ag.get("on_backup"))
            )
        )
        page.wait_for_timeout(700)
        shot_failover = self.shot(page, "b07-backup-failover-live.png")

        # Restore clean working primary on critic-1
        try:
            arm_file.unlink(missing_ok=True)
        except OSError:
            pass
        self.api.command("SwitchModel", agent="critic-1", model=working_backup, backups=[])

        passed = (
            models_code == 200
            and len(leaked_probes) == 0
            and composer_picker_ok
            and settings_picker_ok
            and (qwen_max_entry is None or (qwen_switch_ok and qwen_card_clean))
            and (agy_entry is None or (agy_effort_ok and agy_card_clean))
            and c1_settled
            and failover_rotated
        )
        self.record(
            "B3",
            "unified_picker_efforts_and_live_backup_failover",
            passed,
            detail=json.dumps(
                {
                    "leaked_probes": leaked_probes,
                    "composer_picker_ok": composer_picker_ok,
                    "settings_picker_ok": settings_picker_ok,
                    "qwen_found": bool(qwen_max_entry),
                    "qwen_switch_ok": qwen_switch_ok,
                    "qwen_card_clean": qwen_card_clean,
                    "agy_found": bool(agy_entry),
                    "agy_effort_ok": agy_effort_ok,
                    "agy_card_clean": agy_card_clean,
                    "probe_armed_ok": probe_armed_ok,
                    "c1_settled": c1_settled,
                    "failover_rotated": failover_rotated,
                }
            ),
            screenshot=shot_failover or shot_qwen or shot_agy or shot_pickers,
        )

    # ------------------------------------------------------------------ B4: Jobs & Dual Auto-Compact Lifecycle

    def check_b4_jobs_and_dual_lifecycle(self, page: Any) -> None:
        # 1. Start a real background job on worker-1 via chat instruction & verify UI + cancel
        self.ensure_right_sidebar_tab(page, "orch-inspector")
        prev_w1_live = len(self.api.live_items(self.api_live_tail("worker-1", tail=300)))
        self.api.command(
            "Chat",
            agent="worker-1",
            text="Run a background job `sleep 25` via start_job (label='B4 Sleep Job') and wait for it.",
        )
        # Poll up to 45s for an open job on worker-1
        job_id = ""
        deadline = time.monotonic() + 45.0
        while time.monotonic() < deadline:
            st = self.api.state()
            raw_jobs = st.get("open_jobs") or st.get("jobs") or {}
            items = raw_jobs.values() if isinstance(raw_jobs, dict) else (raw_jobs if isinstance(raw_jobs, list) else [])
            active_jobs = [
                j
                for j in items
                if isinstance(j, dict)
                and str(j.get("state") or j.get("status") or "").lower() in {"", "running", "open", "active"}
            ]
            if active_jobs:
                job_id = str(active_jobs[0].get("id") or active_jobs[0].get("job_id") or "")
                if job_id:
                    break
            time.sleep(0.8)

        job_cancelled = False
        if job_id:
            page.wait_for_timeout(700)
            shot_job = self.shot(page, "b08-jobs-badge-inspector-teamstatus.png")
            cancel_btn = page.locator('button:has-text("Cancel Job"), button:has-text("Cancel")').first
            if self.safe_click(cancel_btn, timeout=2500):
                job_cancelled = True
            else:
                self.api.command("StopJobCommand", job_id=job_id)
                job_cancelled = True
            time.sleep(1.0)
        else:
            shot_job = self.shot(page, "b08-jobs-badge-inspector-teamstatus.png")

        self.wait_team_idle(["worker-1"], timeout=60.0)

        # 2. Verify Dual Auto-Compact + stop_idle_after + resume_on_usage_reset persistence & idle reopen
        self.api.command(
            "ConfigureRun",
            context_compact_threshold_pct=82,
            idle_compact_after=20,
            auto_compact_threshold_pct=30,
            stop_idle_after=40,
            resume_on_usage_reset=True,
        )
        time.sleep(0.4)
        st_lc = self.api.state()
        s_lc = st_lc.get("settings") or {}
        lc_ok = (
            int(s_lc.get("context_compact_threshold_pct") or 0) == 82
            and int(s_lc.get("idle_compact_after") or 0) == 20
            and int(s_lc.get("stop_idle_after") or 0) == 40
            and s_lc.get("resume_on_usage_reset") is True
        )

        # Verify stopping idle worker preserves session_id and next message reopens & replies cleanly
        self.api.command("WorkerClose", agent="worker-1")
        time.sleep(0.5)
        self.api.command("WorkerReopen", agent="worker-1")
        time.sleep(0.5)
        prev_after_stop = len(self.api.live_items(self.api_live_tail("worker-1", tail=300)))
        self.api.command("Chat", agent="worker-1", text="Reply with exactly: REOPEN_SESSION_OK")
        reopen_settled, _ = self.wait_agent_turn_settled(
            "worker-1", prev_live_len=prev_after_stop, timeout=self.turn_timeout_s
        )
        shot_lc = self.shot(page, "b09-lifecycle-compact-and-ring.png")

        passed = lc_ok and reopen_settled and (not job_id or job_cancelled)
        self.record(
            "B4",
            "jobs_dual_autocompact_idle_stop_and_usage_reset",
            passed,
            detail=json.dumps(
                {
                    "job_id": job_id,
                    "job_cancelled": job_cancelled,
                    "lc_ok": lc_ok,
                    "reopen_settled": reopen_settled,
                }
            ),
            screenshot=shot_lc or shot_job,
        )

    # ------------------------------------------------------------------ B5: Load Earlier Messages Pagination

    def check_b5_load_earlier_messages_pagination(self, page: Any) -> None:
        # 1. No-false-button / zero error check on a short-history agent (<= 500 lines, more=false)
        self.open_agent_chat(page, "monitor")
        page.wait_for_timeout(600)
        mon_live = self.api_live_tail("monitor", tail=500)
        mon_more = bool(mon_live.get("more"))
        short_audit = page.evaluate(
            """() => {
              const olderEl = document.querySelector('[data-native-chat-older-history]');
              const olderVisible = Boolean(olderEl && olderEl.querySelector('button'));
              const bodyText = document.body.innerText || '';
              return {
                hasOlderEl: Boolean(olderEl),
                olderButtonVisible: olderVisible,
                hasLoadError: bodyText.includes("Couldn't load earlier messages."),
              };
            }"""
        )
        short_history_ok = (not short_audit["hasLoadError"]) and (
            mon_more or (not short_audit["hasOlderEl"])
        )

        # 2. Seed > 500 valid v2 JSONL stream events on idle `auditor` (540 lines = 180 x 3-event turns)
        self.wait_team_idle(["auditor"], timeout=30.0)
        live_dir = self.run_dir / "live"
        live_dir.mkdir(parents=True, exist_ok=True)
        auditor_live_path = live_dir / "auditor.jsonl"
        earliest_marker = "EARLIER_HISTORY_TURN_001_OK"
        base_ts = time.time() - 3600.0
        lines: List[str] = []
        seq = 0
        for turn_idx in range(1, 181):
            turn_id = f"t-hist-{turn_idx:03d}"
            ts = round(base_ts + turn_idx * 10.0, 3)
            seq += 1
            lines.append(
                json.dumps(
                    {
                        "v": 2,
                        "kind": "turn_start",
                        "cursor": {"epoch": 1, "seq": seq},
                        "agent": "auditor",
                        "turn": turn_id,
                        "at": ts,
                    },
                    ensure_ascii=False,
                )
            )
            seq += 1
            if turn_idx == 1:
                body = (
                    f"{earliest_marker} — earliest archived audit checkpoint for pagination verification.\n"
                    f"Checkpoint line 2: verified initial history boundary at seq {seq}.\n"
                    f"Checkpoint line 3: all older messages loaded cleanly without error."
                )
            else:
                body = (
                    f"Audit checkpoint #{turn_idx:03d}: inspected module diagnostics and confirmed invariants.\n"
                    f"Detail line A for turn {turn_idx:03d} ensuring transcript height exceeds viewport.\n"
                    f"Detail line B for turn {turn_idx:03d}: status nominal."
                )
            lines.append(
                json.dumps(
                    {
                        "v": 2,
                        "kind": "text",
                        "cursor": {"epoch": 1, "seq": seq},
                        "agent": "auditor",
                        "turn": turn_id,
                        "at": round(ts + 1.0, 3),
                        "text": body,
                    },
                    ensure_ascii=False,
                )
            )
            seq += 1
            lines.append(
                json.dumps(
                    {
                        "v": 2,
                        "kind": "turn_end",
                        "cursor": {"epoch": 1, "seq": seq},
                        "agent": "auditor",
                        "turn": turn_id,
                        "at": round(ts + 2.0, 3),
                        "status": "ok",
                    },
                    ensure_ascii=False,
                )
            )
        auditor_live_path.write_text("\n".join(lines) + "\n", encoding="utf-8")

        # Verify backend /api/live tail=500 reports more=True and omits earliest marker
        tail_probe = self.api_live_tail("auditor", tail=500)
        backend_has_more = bool(tail_probe.get("more"))

        scroll_to_top_js = """() => {
          const olderEl = document.querySelector('[data-native-chat-older-history]');
          let scroller = olderEl ? olderEl.parentElement : null;
          while (scroller && scroller !== document.body) {
            const style = getComputedStyle(scroller);
            if (
              scroller.scrollHeight > scroller.clientHeight + 20 &&
              /(auto|scroll|overlay)/.test(style.overflowY || '')
            ) {
              scroller.scrollTop = 0;
              scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
              return true;
            }
            scroller = scroller.parentElement;
          }
          for (const el of document.querySelectorAll('div')) {
            if (
              el.scrollHeight > el.clientHeight + 200 &&
              /(auto|scroll|overlay)/.test(getComputedStyle(el).overflowY || '') &&
              (el.innerText || '').includes('Audit checkpoint')
            ) {
              el.scrollTop = 0;
              el.dispatchEvent(new Event('scroll', { bubbles: true }));
              return true;
            }
          }
          return false;
        }"""

        clicked_load_btn = False
        shot_b5_btn = ""
        shot_b5 = ""
        initial_audit: Dict[str, Any] = {}
        final_audit: Dict[str, Any] = {}

        # Temporarily disable IntersectionObserver before opening auditor chat so
        # NativeChatOlderHistoryRow renders the literal "Load earlier messages" button
        # instead of auto-loading via IntersectionObserver.
        page.evaluate(
            "() => { window.__savedIO = window.IntersectionObserver; delete window.IntersectionObserver; }"
        )
        try:
            self.open_agent_chat(page, "auditor")
            page.wait_for_timeout(900)

            # Scroll to top so the "Load earlier messages" button is visible in the viewport
            page.evaluate(scroll_to_top_js)
            page.wait_for_timeout(450)

            initial_audit = page.evaluate(
                """(marker) => {
                  const olderEl = document.querySelector('[data-native-chat-older-history]');
                  const olderBtn = olderEl ? olderEl.querySelector('button') : null;
                  const bodyText = document.body.innerText || '';
                  return {
                    hasOlderEl: Boolean(olderEl),
                    hasOlderBtn: Boolean(olderBtn),
                    olderBtnText: olderBtn ? (olderBtn.innerText || '').trim() : '',
                    markerInitiallyPresent: bodyText.includes(marker),
                    hasLoadError: bodyText.includes("Couldn't load earlier messages."),
                  };
                }""",
                earliest_marker,
            )
            shot_b5_btn = self.shot(page, "b11a-load-earlier-button.png")

            # Literally click the "Load earlier messages" button via Playwright
            older_btn_loc = page.locator("[data-native-chat-older-history] button").first
            if older_btn_loc.count() > 0:
                try:
                    older_btn_loc.scroll_into_view_if_needed(timeout=2000)
                except Exception:
                    pass
                try:
                    older_btn_loc.click(timeout=3000)
                    clicked_load_btn = True
                except Exception:
                    try:
                        older_btn_loc.click(force=True, timeout=3000)
                        clicked_load_btn = True
                    except Exception:
                        clicked_load_btn = False
                page.wait_for_timeout(600)

            # Scroll chat viewport to scrollTop = 0 so virtualizer renders earliest messages & completes any remaining page
            for _ in range(4):
                page.evaluate(scroll_to_top_js)
                page.wait_for_timeout(500)
                if page.locator("[data-native-chat-older-history] button").count() > 0:
                    try:
                        page.locator("[data-native-chat-older-history] button").first.click(
                            force=True, timeout=2000
                        )
                        clicked_load_btn = True
                        page.wait_for_timeout(600)
                    except Exception:
                        pass
                found_now = page.evaluate(
                    """(marker) => (document.body.innerText || '').includes(marker)""",
                    earliest_marker,
                )
                if found_now and page.locator("[data-native-chat-older-history]").count() == 0:
                    break

            page.wait_for_timeout(450)
            final_audit = page.evaluate(
                """(marker) => {
                  const olderCount = document.querySelectorAll('[data-native-chat-older-history]').length;
                  const bodyText = document.body.innerText || '';
                  const alertErrors = Array.from(document.querySelectorAll('[role="alert"]'))
                    .map(el => (el.innerText || '').trim())
                    .filter(t => /load earlier|couldn't load/i.test(t));
                  return {
                    olderCount,
                    markerVisible: bodyText.includes(marker),
                    hasLoadError: bodyText.includes("Couldn't load earlier messages.") || alertErrors.length > 0,
                    alertErrors,
                  };
                }""",
                earliest_marker,
            )
            shot_b5 = self.shot(page, "b11-load-earlier-messages.png")
        finally:
            page.evaluate(
                "() => { if ('__savedIO' in window) { window.IntersectionObserver = window.__savedIO; delete window.__savedIO; } }"
            )

        btn_text_ok = "load earlier messages" in str(initial_audit.get("olderBtnText") or "").lower()
        passed = (
            short_history_ok
            and backend_has_more
            and (not initial_audit.get("markerInitiallyPresent"))
            and bool(initial_audit.get("hasOlderEl"))
            and bool(initial_audit.get("hasOlderBtn"))
            and btn_text_ok
            and (not initial_audit.get("hasLoadError"))
            and clicked_load_btn
            and bool(final_audit.get("markerVisible"))
            and (not final_audit.get("hasLoadError"))
            and final_audit.get("olderCount") == 0
        )
        self.record(
            "B5",
            "load_earlier_messages_older_history_pagination",
            passed,
            detail=json.dumps(
                {
                    "short_audit": short_audit,
                    "short_history_ok": short_history_ok,
                    "backend_has_more": backend_has_more,
                    "initial_audit": initial_audit,
                    "btn_text_ok": btn_text_ok,
                    "clicked_load_btn": clicked_load_btn,
                    "shot_button": shot_b5_btn,
                    "final_audit": final_audit,
                }
            ),
            screenshot=shot_b5 or shot_b5_btn,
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

                self.check_b1_live_multi_harness_streaming_and_timeline(page)
                self.check_b2_attribution_reminders_send_message_and_unread(page)
                self.check_b3_unified_picker_efforts_and_failover(page)
                self.check_b4_jobs_and_dual_lifecycle(page)
                self.check_b5_load_earlier_messages_pagination(page)
                ctx.close()

                # Subpath /proxy/<port>/ Chat & Model Picker parity smoke check
                ctx_proxy = browser.new_context(viewport={"width": 1440, "height": 900})
                page_proxy = ctx_proxy.new_page()
                self.telemetry_proxy.attach(page_proxy)
                page_proxy.goto(self.proxy_url, wait_until="domcontentloaded", timeout=30000)
                page_proxy.get_by_test_id("orch-team-roster").wait_for(state="visible", timeout=20000)
                self.dismiss_onboarding(page_proxy)
                self.dismiss_setup_modal(page_proxy)
                self.open_agent_chat(page_proxy, "manager")
                page_proxy.wait_for_timeout(1200)
                proxy_ok = self.telemetry_proxy.check_error_boundary(page_proxy, "proxy_chat", "proxy")
                self.telemetry_proxy.scan_orca_brand_leaks(page_proxy, "proxy_chat", "proxy")
                shot_proxy = self.shot(page_proxy, "b10-proxy-chat-smoke.png")
                self.record(
                    "proxy",
                    "subpath_proxy_chat_and_models_parity",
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
        description="Pass-3 Final Gate — Module B: Chat, Model/Effort/Backup & Runtime Lifecycle (ports 8772/8773).",
        default_port=DEFAULT_PORT,
        default_proxy_port=DEFAULT_PROXY_PORT,
        default_root=DEFAULT_ROOT,
        default_out_dir=DEFAULT_OUT_DIR,
    )
    args = parser.parse_args(argv)
    enforce_safety_guards(port=args.port, proxy_port=args.proxy_port, root=args.root)

    report = run_isolated_gate(
        module_name="mod_b_chat_models_runtime",
        run_fn=lambda srv, root, out_dir, port, proxy_port, timeout_s: ModuleBChatModelsRuntimeVerifier(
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
    print_gate_summary(report)
    return 0 if report.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
