#!/usr/bin/env python3
"""Pass-4 Final Gate Bilingual Full-Surface Playwright Crawler (`zh-CN` + `en` + `/proxy/8770/`).

Defaults:
  --port 8770 --proxy-port 8771 --root /tmp/orch-toy-8770
  --out-dir /root/nas_work/docs/screenshots/v2-pass4-final

Safety:
  - Enforces `enforce_safety_guards` (refuses ports 8765-8769, port == proxy_port,
    any '8768' path, roots outside /tmp/orch-toy*, and /root/.orch/hub_projects.json).
  - Never uses recursive globbing under `.orch/runs/`; all file reads use `is_regular_file`.
  - Guarantees `finally:` teardown with IPv4 + IPv6 (`::1`) closure verification.
"""
from __future__ import annotations

import json
import re
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

_ORCH_V2_ROOT = Path(__file__).resolve().parents[2]
if str(_ORCH_V2_ROOT) not in sys.path:
    sys.path.insert(0, str(_ORCH_V2_ROOT))

from tests.e2e_toy.final_gate_common import (  # noqa: E402
    BaseFinalGateVerifier,
    build_gate_arg_parser,
    enforce_safety_guards,
    is_regular_file,
    print_gate_summary,
    run_isolated_gate,
)

DEFAULT_PORT = 8770
DEFAULT_PROXY_PORT = 8771
DEFAULT_ROOT = Path("/tmp/orch-toy-8770")
DEFAULT_OUT_DIR = Path("/root/nas_work/docs/screenshots/v2-pass4-final")

FORBIDDEN_CONTEXT_COPY = (
    "当活跃轮次的上下文达到此百分比时自动压缩",
    "Auto-compacts when an active turn reaches",
)
FORBIDDEN_ADD_ASSIGNMENT_COPY = (
    "请填写清晰的标题并描述交付内容。",
    "Give a clear title and describe",
)
FORBIDDEN_SETTINGS_COPY = (
    "当提供商配额或速率限制重置时，自动故障转移到已配置的备用模型或恢复轮次。",
)
ERROR_BOUNDARY_BILINGUAL_RE = re.compile(
    r"The workspace workbench hit an error|This page hit an error|hit an error\.|遇到了错误",
    re.I,
)


class Pass4FullSweepVerifier(BaseFinalGateVerifier):
    module_id = "pass4_full_sweep"

    def _check_surface(self, page: Any, telemetry: Any, surface: str, mode: str = "direct") -> bool:
        ok_eb = telemetry.check_error_boundary(page, surface, mode=mode)
        body_text = ""
        try:
            body_text = str(page.evaluate("() => (document.body && document.body.innerText) || ''") or "")
        except Exception:
            body_text = ""
        zh_eb = bool(ERROR_BOUNDARY_BILINGUAL_RE.search(body_text))
        if zh_eb and ok_eb:
            telemetry.boundary_hits.append({"mode": mode, "surface": surface, "matched_text": "bilingual_error_boundary"})
            ok_eb = False
        telemetry.scan_orca_brand_leaks(page, surface, mode=mode)
        return ok_eb

    def _set_locale(self, page: Any, locale: str) -> None:
        """Switch UI language via Orca settings API (`window.api.settings.set`) and reload cleanly."""
        target = "zh" if locale.lower().startswith("zh") else "en"
        applied = page.evaluate(
            """async (lang) => {
              try {
                if (window.api && window.api.settings && typeof window.api.settings.set === 'function') {
                  await window.api.settings.set({ uiLanguage: lang });
                  return 'api';
                }
              } catch {}
              try {
                localStorage.setItem('i18nextLng', lang);
                localStorage.setItem('orch.language', lang);
              } catch {}
              return 'fallback';
            }""",
            target,
        )
        page.reload(wait_until="domcontentloaded")
        page.wait_for_timeout(1600)
        self.dismiss_onboarding(page)
        self.dismiss_setup_modal(page)
        self.ensure_workspaces_open(page, wait_ms=500)
        body_text = str(page.evaluate("() => (document.body && document.body.innerText) || ''") or "")
        has_cjk = bool(re.search(r"[\u4e00-\u9fff]", body_text))
        locale_ok = has_cjk if target == "zh" else bool(body_text.strip())
        self.record(
            f"locale_{locale}",
            "locale_switched_and_rendered",
            applied == "api" and locale_ok,
            detail=f"via={applied} target={target} has_cjk={has_cjk}",
        )

    def _measure_compact_buttons(self, page: Any) -> Dict[str, Any]:
        """Measure visible `[data-slot="button"]` heights inside headers/toolbars/dialogs."""
        return page.evaluate(
            """() => {
              const scope = document.querySelectorAll('header [data-slot="button"], [role="dialog"] [data-slot="button"], [data-toolbar] [data-slot="button"]');
              const offenders = [];
              let checked = 0;
              for (const btn of scope) {
                const r = btn.getBoundingClientRect();
                if (r.width <= 0 || r.height <= 0) continue;
                const txt = (btn.innerText || '').trim();
                if (txt.includes('\\n')) continue; // skip multi-line card buttons
                checked += 1;
                if (r.height > 32.5) {
                  offenders.push({ text: txt.slice(0, 40), height: Math.round(r.height * 10) / 10 });
                }
              }
              return { checked, offenders };
            }"""
        )

    def _check_status_bar_and_usage(self, page: Any, locale: str, idx_prefix: str) -> None:
        # (1) Bottom-Left 5h/7d Usage Widget & Status Bar Crawl
        usage_trigger = page.locator('[data-usage-trigger]').first
        try:
            usage_trigger.wait_for(state="visible", timeout=9000)
        except Exception:
            pass
        if usage_trigger.count() > 0:
            try:
                usage_trigger.hover(timeout=2000)
                page.wait_for_timeout(300)
            except Exception:
                pass
        opened = self.safe_click(usage_trigger, timeout=3500)
        page.wait_for_timeout(550)
        ok_usage_eb = self._check_surface(page, self.telemetry_direct, f"{locale}:usage_popover")

        # Try clicking any provider row / submenu inside the usage popover without triggering crash
        provider_rows = page.locator('[role="dialog"] button, [data-radix-popper-content-wrapper] button')
        row_count = min(provider_rows.count(), 4)
        for i in range(row_count):
            try:
                btn = provider_rows.nth(i)
                if btn.is_visible(timeout=500):
                    lbl = (btn.inner_text() or "").strip()
                    if re.search(r"Claude|Codex|Antigravity|OpenCode|Usage|用量|配额", lbl, re.I):
                        btn.click(timeout=1500)
                        page.wait_for_timeout(300)
                        ok_usage_eb = self._check_surface(page, self.telemetry_direct, f"{locale}:usage_row_{i}") and ok_usage_eb
            except Exception:
                continue

        shot = self.shot(page, f"{idx_prefix}-01-usage-popover-{locale}.png")
        self.record(
            f"status_bar_{locale}",
            "usage_widget_and_providers_no_crash",
            opened and ok_usage_eb,
            detail=f"opened={opened} rows_checked={row_count}",
            screenshot=shot,
        )
        self.close_overlays(page, presses=2)

        # Click Resources & Attention/Updates status-bar triggers
        status_ok = True
        for sel, label in (
            ('button[aria-label*="Resource" i], button[aria-label*="资源" i], [data-testid*="resource"]', "resources"),
            ('button[aria-label*="Update" i], button[aria-label*="更新" i], [data-testid*="attention"]', "updates"),
        ):
            if self.safe_click(page.locator(sel).first, timeout=1800):
                page.wait_for_timeout(350)
                status_ok = self._check_surface(page, self.telemetry_direct, f"{locale}:statusbar_{label}") and status_ok
                self.close_overlays(page, presses=1)
        self.record(
            f"status_bar_{locale}",
            "resources_and_updates_triggers_clean",
            status_ok,
            detail="status bar triggers crawled cleanly",
        )

    def _check_composer_context_and_model_confirm(self, page: Any, locale: str, idx_prefix: str) -> None:
        self.open_agent_chat(page, "manager")
        page.wait_for_timeout(450)

        # (3) Composer Context Usage Popover — verbose sentence gone
        ctx_trigger = page.locator(
            '[data-testid="orch-context-usage-ring-trigger"], [data-context-usage-trigger], button[aria-label*="Context" i], button[aria-label*="上下文" i]'
        ).first
        ctx_opened = self.safe_click(ctx_trigger, timeout=2500)
        page.wait_for_timeout(350)
        ctx_text = str(page.evaluate("() => (document.body && document.body.innerText) || ''") or "")
        verbose_found = [s for s in FORBIDDEN_CONTEXT_COPY if s in ctx_text]
        shot_ctx = self.shot(page, f"{idx_prefix}-02-context-popover-{locale}.png")
        self.record(
            f"composer_{locale}",
            "context_usage_popover_concise_copy",
            ctx_opened and (not verbose_found) and self._check_surface(page, self.telemetry_direct, f"{locale}:context_popover"),
            detail=f"opened={ctx_opened} verbose_found={verbose_found}",
            screenshot=shot_ctx,
        )
        self.close_overlays(page, presses=1)

        # (4) Primary Model Switch Explicit Confirm + Global Compact Button Geometry
        switch_requests: List[Dict[str, Any]] = []

        def _on_req(req: Any) -> None:
            if req.method == "POST" and "/api/command" in req.url:
                try:
                    data = json.loads(req.post_data or "{}")
                    if data.get("type") == "SwitchModel":
                        switch_requests.append(data)
                except Exception:
                    pass

        page.on("request", _on_req)
        try:
            picker_btn = page.locator(
                'button:has([data-composer-label]), '
                '[data-testid="orch-composer-model-trigger"], '
                '[data-testid*="model-picker"] button, '
                'button[aria-label*="Switch model" i], '
                'button[aria-label*="切换模型" i]'
            ).first
            picker_opened = self.safe_click(picker_btn, timeout=3000)
            page.wait_for_timeout(550)
            compact_info = self._measure_compact_buttons(page)

            confirm_bar = page.locator('[data-testid="orch-primary-model-confirm-bar"]').first
            confirm_btn = page.locator('[data-testid="orch-primary-model-confirm"]').first
            cancel_btn = page.locator('[data-testid="orch-primary-model-cancel"]').first

            def _pick_different_option() -> bool:
                # Try visible options in the current harness until the explicit Confirm bar appears
                options = page.locator('[data-radix-popper-content-wrapper] [role="option"], [role="option"]')
                for i in range(min(options.count(), 10)):
                    try:
                        opt = options.nth(i)
                        if not opt.is_visible(timeout=500):
                            continue
                        opt.click(timeout=1500)
                        page.wait_for_timeout(300)
                        if confirm_bar.count() > 0 and confirm_bar.is_visible(timeout=500):
                            return True
                    except Exception:
                        continue
                # Fallback: switch harness tab inside popover and pick first option there
                tabs = page.locator('[data-radix-popper-content-wrapper] [role="tab"]')
                for i in range(min(tabs.count(), 5)):
                    try:
                        tab = tabs.nth(i)
                        if tab.is_visible(timeout=400):
                            tab.click(timeout=1500)
                            page.wait_for_timeout(300)
                            opts = page.locator('[data-radix-popper-content-wrapper] [role="option"]')
                            for j in range(min(opts.count(), 4)):
                                o = opts.nth(j)
                                if o.is_visible(timeout=500):
                                    o.click(timeout=1500)
                                    page.wait_for_timeout(300)
                                    if confirm_bar.count() > 0 and confirm_bar.is_visible(timeout=500):
                                        return True
                    except Exception:
                        continue
                return False

            # Click a different model option and assert SwitchModel hasn't fired yet
            before_count = len(switch_requests)
            option_clicked = _pick_different_option()

            fired_prematurely = len(switch_requests) > before_count
            confirm_visible = confirm_bar.count() > 0 and confirm_btn.count() > 0 and confirm_btn.is_visible(timeout=1500)
            cancel_visible = cancel_btn.count() > 0 and cancel_btn.is_visible(timeout=1500)
            shot_confirm = self.shot(page, f"{idx_prefix}-03-model-confirm-{locale}.png")

            # Test Cancel first (no switch)
            cancel_ok = False
            if cancel_visible:
                cancel_btn.click(timeout=1500)
                page.wait_for_timeout(350)
                cancel_ok = len(switch_requests) == before_count and confirm_bar.count() == 0

            # Pick again and test Confirm
            confirm_ok = False
            if picker_opened and option_clicked:
                if confirm_bar.count() == 0:
                    _pick_different_option()
                if confirm_bar.count() > 0 and self.safe_click(confirm_btn, timeout=2000):
                    page.wait_for_timeout(700)
                    confirm_ok = len(switch_requests) > before_count

            self.record(
                f"composer_{locale}",
                "primary_model_switch_explicit_confirm_and_compact_buttons",
                picker_opened
                and option_clicked
                and confirm_visible
                and (not fired_prematurely)
                and cancel_ok
                and confirm_ok
                and len(compact_info.get("offenders") or []) == 0,
                detail=(
                    f"picker_opened={picker_opened} option_clicked={option_clicked} "
                    f"confirm_visible={confirm_visible} cancel_ok={cancel_ok} confirm_ok={confirm_ok} "
                    f"compact_checked={compact_info.get('checked')} offenders={compact_info.get('offenders')}"
                ),
                screenshot=shot_confirm,
            )
        finally:
            try:
                page.remove_listener("request", _on_req)
            except Exception:
                pass
            self.close_overlays(page, presses=2)

        # (5) 60fps Linear Spinner CSS Check
        spinner_timing = page.evaluate(
            """() => {
              const probe = document.createElement('span');
              probe.className = 'loading-spinner';
              probe.style.position = 'fixed';
              probe.style.left = '-9999px';
              document.body.appendChild(probe);
              const timing = getComputedStyle(probe).animationTimingFunction || '';
              probe.remove();
              return timing;
            }"""
        )
        self.record(
            f"css_{locale}",
            "spinner_60fps_linear_timing",
            "linear" in str(spinner_timing).lower() and "steps" not in str(spinner_timing).lower(),
            detail=f"animationTimingFunction={spinner_timing!r}",
        )

    def _open_inspector_tab(self, page: Any) -> bool:
        """Open right-sidebar Run Inspector tab in either English or Chinese UI."""
        if page.get_by_test_id("orch-inspector-panel").count() > 0:
            try:
                if page.get_by_test_id("orch-inspector-panel").first.is_visible(timeout=400):
                    return True
            except Exception:
                pass
        for loc in (
            page.locator('[data-right-sidebar-tab="orch-inspector"]'),
            page.locator('button[aria-label*="Inspector" i]'),
            page.locator('button[aria-label*="检查器"]'),
            page.locator('button[aria-label*="检视"]'),
            page.locator('button[title*="Inspector" i], button[title*="检查器"]'),
        ):
            if self.safe_click(loc.first, timeout=1800):
                page.wait_for_timeout(450)
                if page.get_by_test_id("orch-inspector-panel").count() > 0:
                    return True
        return self.ensure_right_sidebar_tab(page, "orch-inspector")

    def _check_assignment_board_and_inspector(self, page: Any, locale: str, idx_prefix: str) -> None:
        # Ensure we have an assignment with 4+ assignees for layout checks
        self.ensure_workspaces_open(page, wait_ms=350)
        board_btn = page.locator(
            '[data-testid="orch-launch-board"], [data-testid="orch-open-board-btn"], button:has-text("Board"), button:has-text("任务板")'
        ).first
        self.safe_click(board_btn, timeout=3000)
        page.wait_for_timeout(600)

        # (6) Open "New assignment" (+) and assert verbose subtitle is absent
        add_btn = page.locator(
            'button[aria-label="New assignment"], button[aria-label="新建任务"], button[aria-label*="Add assignment" i], [data-testid="orch-board-add-btn"]'
        ).first
        add_opened = self.safe_click(add_btn, timeout=3000)
        page.wait_for_timeout(400)
        create_dlg = page.locator('[data-testid="orch-create-assignment-dialog"]').first
        modal_text = str(page.evaluate("() => (document.body && document.body.innerText) || ''") or "")
        forbidden_add = [s for s in FORBIDDEN_ADD_ASSIGNMENT_COPY if s in modal_text]
        shot_add = self.shot(page, f"{idx_prefix}-04-add-assignment-{locale}.png")
        self.record(
            f"board_{locale}",
            "add_assignment_modal_redesigned_no_verbose_copy",
            add_opened
            and create_dlg.count() > 0
            and (not forbidden_add)
            and self._check_surface(page, self.telemetry_direct, f"{locale}:add_assignment"),
            detail=f"opened={add_opened} dlg={create_dlg.count()} forbidden_copy={forbidden_add}",
            screenshot=shot_add,
        )
        self.close_overlays(page, presses=2)

        # Update existing A-1 with 4 assignees (with live flow_revision) so DAG & detail checks are deterministic
        st_now = self.api.state()
        wb = st_now.get("work_board") if isinstance(st_now, dict) else {}
        flow_rev = wb.get("flow_revision", "") if isinstance(wb, dict) else ""
        card_id = "A-1"
        self.api.post_json(
            "api/assignments",
            {
                "action": "upsert",
                "id": card_id,
                "flow_revision": flow_rev,
                "assignees": ["worker-1", "worker-2", "critic-1", "manager"],
            },
        )
        page.wait_for_timeout(650)

        # Check DAG card aspect ratio (width / height > 1.75)
        ratios = page.evaluate(
            """() => {
              const cards = document.querySelectorAll('[data-assignment-id], [data-testid^="orch-board-card-"], [data-assignment-card]');
              const out = [];
              for (const el of cards) {
                const r = el.getBoundingClientRect();
                if (r.width > 40 && r.height > 20) {
                  out.push({
                    id: el.getAttribute('data-assignment-id') || '',
                    aspect: el.getAttribute('data-card-aspect') || '',
                    w: Math.round(r.width),
                    h: Math.round(r.height),
                    ratio: Math.round((r.width / r.height) * 100) / 100
                  });
                }
              }
              return out;
            }"""
        )
        landscape_ok = bool(ratios) and all(item["ratio"] > 1.75 for item in ratios)
        shot_dag = self.shot(page, f"{idx_prefix}-05-board-landscape-{locale}.png")
        self.record(
            f"board_{locale}",
            "dag_cards_landscape_aspect_ratio",
            landscape_ok,
            detail=f"cards={ratios[:5]}",
            screenshot=shot_dag,
        )

        # (8) Right-Panel Run Inspector + Task Board Click-Through -> Wide Detail Dialog + Same-Row Status & Assignee
        self._open_inspector_tab(page)
        # Refresh inspector state so updated A-1 assignees appear immediately
        refresh_btn = page.locator(
            '[data-testid="orch-inspector-panel"] button[aria-label*="Refresh" i], '
            '[data-testid="orch-inspector-panel"] button[aria-label*="刷新"]'
        ).first
        if refresh_btn.count() > 0:
            self.safe_click(refresh_btn, timeout=1500)
        page.wait_for_timeout(550)
        insp_info = page.evaluate(
            """() => {
              const panel = document.querySelector('[data-testid="orch-inspector-panel"]');
              const runCard = document.querySelector('[data-testid="orch-inspector-run-card"]');
              if (!panel || !runCard) return { found: false };
              const externalInfos = runCard.querySelectorAll('[data-testid^="orch-inspector-info-"]').length;
              const pausedExplainer = Boolean(runCard.querySelector('[data-testid="orch-inspector-paused-explainer"]'));
              const controlRow = runCard.querySelector('[data-testid="orch-inspector-control-row"]');
              const controlsCount = controlRow ? controlRow.querySelectorAll('button').length : 0;
              const runCardParagraphs = Array.from(runCard.querySelectorAll('p')).map(p => (p.innerText || '').trim()).filter(Boolean);
              return { found: true, externalInfos, pausedExplainer, controlsCount, runCardParagraphs };
            }"""
        )
        # Click A-1 title button in Right-Panel Task Board (avoid landing on middle assignee chip)
        card_link = page.locator(f'[data-testid="orch-inspector-assignment-{card_id}"] button').first
        clicked_through = self.safe_click(card_link, timeout=2500)
        page.wait_for_timeout(550)

        detail_geom = page.evaluate(
            """() => {
              const dlg = document.querySelector('[data-testid="orch-assignment-detail-dialog"], [role="dialog"]');
              if (!dlg) return { open: false };
              const dr = dlg.getBoundingClientRect();
              const metaRow = dlg.querySelector('[data-testid="orch-detail-meta-row"]');
              const scroller = dlg.querySelector('[data-testid="orch-detail-assignees-scroll"]');
              const labels = Array.from((metaRow || dlg).querySelectorAll('label, span, div'));
              let statusY = null, assigneeY = null;
              for (const el of labels) {
                const t = (el.innerText || '').trim();
                if (statusY === null && /^(Status|状态)$/i.test(t)) statusY = el.getBoundingClientRect().y;
                if (assigneeY === null && /^(Assignee|Assignees|执行者|负责人)$/i.test(t)) assigneeY = el.getBoundingClientRect().y;
              }
              return {
                open: true,
                width: Math.round(dr.width),
                hasMetaRow: Boolean(metaRow),
                hasScroller: Boolean(scroller),
                statusY,
                assigneeY,
                sameRow: statusY !== null && assigneeY !== null && Math.abs(statusY - assigneeY) < 14
              };
            }"""
        )
        shot_detail = self.shot(page, f"{idx_prefix}-06-assignment-detail-{locale}.png")
        inspector_clean = (
            bool(insp_info.get("found"))
            and int(insp_info.get("externalInfos") or 0) == 0
            and not bool(insp_info.get("pausedExplainer"))
            and int(insp_info.get("controlsCount") or 0) >= 3
            and len(insp_info.get("runCardParagraphs") or []) == 0
        )
        self.record(
            f"board_{locale}",
            "inspector_clickthrough_wide_detail_same_row_status_assignee",
            inspector_clean
            and clicked_through
            and bool(detail_geom.get("open"))
            and int(detail_geom.get("width") or 0) >= 560
            and bool(detail_geom.get("sameRow")),
            detail=f"clicked_through={clicked_through} inspector={insp_info} detail={detail_geom}",
            screenshot=shot_detail,
        )
        self.close_overlays(page, presses=2)

    def _check_artifacts_and_editor(self, page: Any, locale: str, idx_prefix: str) -> None:
        # (10 & 12) Artifacts Single-Row Header & File Editor No Top "标记为交付物" Row
        sample_md = self.repo_dir / "PASS4_ARTIFACT.md"
        sample_md.write_text("# Pass-4 Deliverable\n\nVerified artifact preview.\n", encoding="utf-8")
        self.api.post_json(
            "api/file-save",
            {"path": ".orch/artifacts.json", "content": json.dumps(["PASS4_ARTIFACT.md"], indent=2) + "\n"},
        )
        page.wait_for_timeout(400)

        self.click_rail_item(page, "artifacts", wait_ms=650)
        self.safe_click(page.locator(':text("PASS4_ARTIFACT.md")').first, timeout=2500)
        page.wait_for_timeout(450)
        header_geom = page.evaluate(
            """() => {
              const openEd = document.querySelector('[data-testid="artifact-open-editor"]');
              const header = (openEd && openEd.closest('header')) || document.querySelector('header');
              if (!header) return { found: false };
              const btns = Array.from(header.querySelectorAll('button')).filter(b => b.offsetParent !== null);
              const ys = btns.map(b => Math.round(b.getBoundingClientRect().y));
              const spread = ys.length ? (Math.max(...ys) - Math.min(...ys)) : 0;
              return { found: true, count: btns.length, spread, labels: btns.map(b => (b.innerText || '').trim()).slice(0, 8) };
            }"""
        )
        shot_art = self.shot(page, f"{idx_prefix}-07-artifacts-single-row-{locale}.png")
        spread_val = header_geom.get("spread")
        self.record(
            f"artifacts_{locale}",
            "artifacts_single_row_header",
            bool(header_geom.get("found")) and spread_val is not None and int(spread_val) < 14,
            detail=json.dumps(header_geom, ensure_ascii=False),
            screenshot=shot_art,
        )

        # Open in Editor and verify NO top "标记为交付物" / "Mark as Artifact" bar inside editor
        open_ed = page.locator('[data-testid="artifact-open-editor"], button:has-text("Open in Editor"), button:has-text("在编辑器中打开")').first
        self.safe_click(open_ed, timeout=2500)
        page.wait_for_timeout(650)
        editor_has_mark_bar = page.evaluate(
            """() => {
              const txt = (document.body && document.body.innerText) || '';
              return /标记为交付物|Mark as Artifact/i.test(txt);
            }"""
        )
        shot_ed = self.shot(page, f"{idx_prefix}-08-editor-no-mark-bar-{locale}.png")
        self.record(
            f"artifacts_{locale}",
            "file_editor_no_top_mark_as_artifact_bar",
            not bool(editor_has_mark_bar),
            detail=f"editor_has_mark_bar={editor_has_mark_bar}",
            screenshot=shot_ed,
        )

    def _check_skills_from_markdown_path(self, page: Any, locale: str, idx_prefix: str) -> None:
        # (11) "新建 Skill" (New Skill) Modal + Create from Markdown Path
        skill_slug = f"pass4-md-skill-{locale.lower().replace('-', '')}"
        src_md = self.repo_dir / "docs" / f"{skill_slug}.md"
        src_md.parent.mkdir(parents=True, exist_ok=True)
        src_md.write_text(
            f"---\nname: {skill_slug}\ndescription: Created from Markdown path in {locale}.\n---\n\n# {skill_slug}\nFollow checklist.\n",
            encoding="utf-8",
        )
        self.click_rail_item(page, "skills", wait_ms=650)
        new_btn = page.locator('[data-testid="orch-new-skill-button"], button:has-text("新建 Skill"), button:has-text("New Skill")').first
        opened = self.safe_click(new_btn, timeout=3000)
        page.wait_for_timeout(400)

        tab_path = page.locator(
            '[data-testid="orch-skill-mode-path"], button:has-text("从 Markdown 路径创建"), button:has-text("From Markdown Path")'
        ).first
        tab_switched = self.safe_click(tab_path, timeout=2500)
        page.wait_for_timeout(350)

        path_input = page.locator(
            '[data-testid="orch-skill-source-path-input"], [role="dialog"] input[placeholder*=".md" i]'
        ).first
        loaded_ok = False
        created_ok = False
        if path_input.count() > 0:
            path_input.fill(f"docs/{skill_slug}.md")
            page.wait_for_timeout(200)
            load_btn = page.locator('[data-testid="orch-skill-load-path-btn"]').first
            if self.safe_click(load_btn, timeout=2500):
                page.wait_for_timeout(550)
                loaded_ok = page.locator('[data-testid="orch-skill-resolved-path"]').count() > 0

        shot_sk = self.shot(page, f"{idx_prefix}-09-skills-md-path-{locale}.png")
        submit_btn = page.locator(
            '[data-testid="orch-new-skill-dialog"] button[type="submit"], '
            '[role="dialog"] button:has-text("创建"), [role="dialog"] button:has-text("Create"), '
            '[role="dialog"] button:has-text("保存"), [role="dialog"] button:has-text("Save")'
        ).last
        if self.safe_click(submit_btn, timeout=2500):
            page.wait_for_timeout(750)
            body_txt = str(page.evaluate("() => (document.body && document.body.innerText) || ''") or "")
            created_ok = skill_slug in body_txt

        self.record(
            f"skills_{locale}",
            "create_skill_from_markdown_path",
            opened and tab_switched and loaded_ok and created_ok and self._check_surface(page, self.telemetry_direct, f"{locale}:skills"),
            detail=f"opened={opened} tab_switched={tab_switched} loaded_ok={loaded_ok} created_ok={created_ok} slug={skill_slug}",
            screenshot=shot_sk,
        )
        self.close_overlays(page, presses=2)

    def _check_settings_all_tabs(self, page: Any, locale: str, idx_prefix: str) -> None:
        # (13) Settings All-Tabs Crawl & Copy De-cluttering
        self.click_rail_item(page, "orchSettings", wait_ms=650)
        sidebar = page.locator('[data-settings-sidebar]').first
        try:
            sidebar.wait_for(state="visible", timeout=4000)
        except Exception:
            pass
        nav_btns = sidebar.locator('button')
        tabs_visited = 0
        visited_labels: List[str] = []
        all_clean = True
        forbidden_found: List[str] = []
        for i in range(min(nav_btns.count(), 20)):
            try:
                btn = nav_btns.nth(i)
                if not btn.is_visible(timeout=400):
                    continue
                lbl = (btn.inner_text() or "").strip()
                if not lbl or len(lbl) > 40:
                    continue
                if re.search(r"^(?:\+\s*)?(Back|返回|Add|添加)", lbl, re.I):
                    continue
                btn.click(timeout=1500)
                page.wait_for_timeout(280)
                tabs_visited += 1
                visited_labels.append(lbl)
                all_clean = self._check_surface(page, self.telemetry_direct, f"{locale}:settings:{lbl}") and all_clean
                txt = str(page.evaluate("() => (document.body && document.body.innerText) || ''") or "")
                for s in FORBIDDEN_SETTINGS_COPY:
                    if s in txt and s not in forbidden_found:
                        forbidden_found.append(s)
            except Exception:
                continue

        # Capture Agents tab (where auto-compact & failover live) cleanly in screenshot
        agents_btn = sidebar.locator('button:has-text("Agents"), button:has-text("智能体")').first
        if agents_btn.count() > 0:
            self.safe_click(agents_btn, timeout=1500)
            page.wait_for_timeout(300)

        shot_set = self.shot(page, f"{idx_prefix}-10-settings-crawl-{locale}.png")
        self.record(
            f"settings_{locale}",
            "settings_all_tabs_clean_and_decluttered",
            tabs_visited >= 5 and all_clean and len(forbidden_found) == 0,
            detail=f"tabs_visited={tabs_visited} labels={visited_labels[:12]} all_clean={all_clean} forbidden_found={forbidden_found}",
            screenshot=shot_set,
        )
        # Return cleanly to workspace view after Settings crawl
        back_btn = sidebar.locator('button:has-text("Back"), button:has-text("返回")').first
        if back_btn.count() > 0:
            self.safe_click(back_btn, timeout=1500)
            page.wait_for_timeout(350)

    def _check_roster_badges_and_proxy(self, page: Any, context: Any) -> None:
        # (9) Verify roster availability_state projection via hub/workspaces API + Team Roster visibility
        self.ensure_workspaces_open(page, wait_ms=400)
        _, hub_ws = self.api.get_json("api/hub/workspaces")
        projects = (hub_ws or {}).get("projects") if isinstance(hub_ws, dict) else []
        roster = projects[0].get("roster", []) if isinstance(projects, list) and projects and isinstance(projects[0], dict) else []
        has_availability = isinstance(roster, list) and len(roster) > 0 and all(
            "availability_state" in m and "model_failed" in m for m in roster if isinstance(m, dict)
        )
        badge_count = page.locator('[data-testid^="orch-agent-status-"]').count()
        shot_roster = self.shot(page, "p4-roster-badges.png")
        self.record(
            "roster",
            "model_card_availability_state_projected",
            has_availability and badge_count > 0,
            detail=f"roster_len={len(roster) if isinstance(roster, list) else 0} dom_badges={badge_count}",
            screenshot=shot_roster,
        )

        # Subpath /proxy/<port>/ smoke
        proxy_page = context.new_page()
        self.telemetry_proxy.attach(proxy_page)
        try:
            proxy_page.goto(self.proxy_url, wait_until="domcontentloaded", timeout=25000)
            proxy_page.wait_for_timeout(1500)
            self.dismiss_onboarding(proxy_page)
            self.dismiss_setup_modal(proxy_page)
            ok_proxy = self._check_surface(proxy_page, self.telemetry_proxy, "proxy_root", mode="proxy")
            shot_px = self.shot(proxy_page, "p4-proxy-smoke.png")
            self.record(
                "proxy",
                "subpath_proxy_smoke_zero_prefix_leaks",
                ok_proxy and len(self.telemetry_proxy.prefix_leaks) == 0,
                detail=f"prefix_leaks={len(self.telemetry_proxy.prefix_leaks)}",
                screenshot=shot_px,
            )
        finally:
            proxy_page.close()

    def run(self) -> Dict[str, Any]:
        from playwright.sync_api import sync_playwright

        self.ensure_primary_resumed_api()
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True, args=["--no-sandbox"])
            context = browser.new_context(viewport={"width": 1440, "height": 900})
            page = context.new_page()
            self.telemetry_direct.attach(page)
            try:
                page.goto(self.direct_url, wait_until="domcontentloaded", timeout=25000)
                page.wait_for_timeout(1400)
                self.dismiss_onboarding(page)
                self.dismiss_setup_modal(page)

                for locale, prefix in (("zh-CN", "zh"), ("en", "en")):
                    self._set_locale(page, locale)
                    self._check_surface(page, self.telemetry_direct, f"{locale}:home")
                    self._check_status_bar_and_usage(page, locale, prefix)
                    self._check_composer_context_and_model_confirm(page, locale, prefix)
                    self._check_assignment_board_and_inspector(page, locale, prefix)
                    self._check_artifacts_and_editor(page, locale, prefix)
                    self._check_skills_from_markdown_path(page, locale, prefix)
                    self._check_settings_all_tabs(page, locale, prefix)

                self._check_roster_badges_and_proxy(page, context)
            finally:
                context.close()
                browser.close()

        return self.finalize_telemetry_and_report()

    def ensure_primary_resumed_api(self) -> None:
        st = self.api.state()
        if st.get("paused") is True:
            self.api.command("ResumeRun")
            time.sleep(0.5)


def _run_module(
    srv: Any,
    root: Path,
    out_dir: Path,
    port: int,
    proxy_port: int,
    turn_timeout_s: float,
) -> Dict[str, Any]:
    verifier = Pass4FullSweepVerifier(
        server=srv,
        root=root,
        out_dir=out_dir,
        port=port,
        proxy_port=proxy_port,
        turn_timeout_s=turn_timeout_s,
    )
    return verifier.run()


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_gate_arg_parser(
        description="Pass-4 Final Gate Bilingual Full-Surface Playwright Crawler (zh-CN + en + /proxy/).",
        default_port=DEFAULT_PORT,
        default_proxy_port=DEFAULT_PROXY_PORT,
        default_root=DEFAULT_ROOT,
        default_out_dir=DEFAULT_OUT_DIR,
    )
    args = parser.parse_args(list(argv) if argv is not None else None)
    enforce_safety_guards(port=args.port, proxy_port=args.proxy_port, root=args.root)
    report = run_isolated_gate(
        module_name="pass4_full_sweep",
        run_fn=_run_module,
        host=args.host,
        port=args.port,
        proxy_port=args.proxy_port,
        root=args.root,
        out_dir=args.out_dir,
        turn_timeout_s=args.turn_timeout,
        keep_root=args.keep_root,
        seed_fixtures=True,
    )
    print_gate_summary(report)
    return 0 if report.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
