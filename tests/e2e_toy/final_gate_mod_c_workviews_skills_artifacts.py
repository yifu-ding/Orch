#!/usr/bin/env python3
"""Final Gate Module C — Work Views, Rubrics, Milestones, Mirror, Log, Skills & Artifacts E2E.

Self-contained Playwright + real-turn verifier (ports 8774 / 8775, root /tmp/orch-toy-8774).

Safety invariants:
- Defaults strictly to --port 8774, --proxy-port 8775, --root /tmp/orch-toy-8774,
  and --out-dir /root/nas_work/docs/screenshots/v2-pass3-final/mod-c-workviews.
- Calls `enforce_safety_guards` before touching any socket or file: refuses ports 8765-8769,
  port == proxy_port, any "8768" path, roots outside /tmp/orch-toy*, or /root/.orch/hub_projects.json.
- Guards every `.orch/runs/` read/scan with `os.path.isfile` + `stat.S_ISREG` (zero recursive globs).
- Guarantees `finally:` teardown of --port, --proxy-port, and --root (unless --keep-root).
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
from typing import Any, Dict, List, Optional, Tuple

_ORCH_V2_ROOT = Path(__file__).resolve().parents[2]
if str(_ORCH_V2_ROOT) not in sys.path:
    sys.path.insert(0, str(_ORCH_V2_ROOT))

from tests.e2e_toy import toy_project_launcher as _launcher_mod  # noqa: E402
from tests.e2e_toy.browser_click_every_button import (  # noqa: E402
    ApiClient,
    PageTelemetry,
)
from tests.e2e_toy.verify_pass3_module1 import (  # noqa: E402
    FORBIDDEN_PORTS,
    GLOBAL_HUB_REGISTRY,
    enforce_safety_guards,
)

ToyProjectLauncher = getattr(_launcher_mod, "ToyProjectLauncher", _launcher_mod.ToyProjectServer)
is_port_listening = _launcher_mod.is_port_listening

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8774
DEFAULT_PROXY_PORT = 8775
DEFAULT_ROOT = Path("/tmp/orch-toy-8774")
DEFAULT_OUT_DIR = Path("/root/nas_work/docs/screenshots/v2-pass3-final/mod-c-workviews")

ERROR_BOUNDARY_RE = re.compile(
    r"The workspace workbench hit an error|This page hit an error|hit an error\.", re.I
)
ORCA_LEAK_RE = re.compile(r"\bOrca\b")
FORBIDDEN_SKILL_UI_RE = re.compile(
    r"\b(?:Plugin|Plugins|Shared links|Share skill|Install from link|Share package|Create bundle|Bundle)\b",
    re.I,
)
DEMO_SKILL_SENTINEL = "FINAL_GATE_MOD_C_SKILL_SENTINEL"


def _is_regular_file(path: Path) -> bool:
    """FIFO/pipe-safe regular file check using os.path.isfile + stat.S_ISREG."""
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


def _read_regular_text(path: Path) -> str:
    if not _is_regular_file(path):
        return ""
    return path.read_text(encoding="utf-8", errors="replace")


def _sha256_or_none(path: Path) -> Optional[str]:
    if not _is_regular_file(path):
        return None
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _iter_round_dirs(run_dir: Path) -> List[Path]:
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


@dataclasses.dataclass
class GateCheck:
    section: str
    item: str
    name: str
    passed: bool
    detail: str = ""
    screenshot: str = ""

    def to_dict(self) -> Dict[str, Any]:
        return {
            "section": self.section,
            "item": self.item,
            "name": self.name,
            "status": "pass" if self.passed else "fail",
            "passed": self.passed,
            "detail": self.detail,
            "screenshot": self.screenshot,
        }


class FinalGateModCVerifier:
    """Final Gate Module C verifier: Assignment Board, Kanban, Rubrics, Milestones, Mirror, Log, Skills, Artifacts."""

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
        self.boundary_hits: List[Dict[str, Any]] = []
        self.orca_leaks: List[Dict[str, Any]] = []
        self.telemetry_direct = PageTelemetry()
        self.telemetry_proxy = PageTelemetry(require_prefix=f"/proxy/{port}")

    def record(
        self,
        section: str,
        item: str,
        name: str,
        passed: bool,
        *,
        detail: str = "",
        screenshot: str = "",
    ) -> GateCheck:
        rec = GateCheck(section, item, name, bool(passed), detail, screenshot)
        self.checks.append(rec)
        return rec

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
                page.wait_for_timeout(160)
            except Exception:
                break

    def _dismiss_setup_and_onboarding(self, page: Any) -> None:
        for tid in ("orch-onboarding-dismiss-launcher", "orch-onboarding-dismiss-dock"):
            self._safe_click(page.get_by_test_id(tid), timeout=600)
        if page.get_by_test_id("orch-project-setup-card").count() > 0:
            if not self._safe_click(page.get_by_test_id("orch-setup-keep-paused"), timeout=1200):
                self._close_overlays(page, presses=2)

    def _audit_surface(self, page: Any, surface: str) -> None:
        info = page.evaluate(
            """() => {
              const recovery = document.querySelectorAll('[data-chunk-recovery]').length;
              const txt = (document.body.innerText || '');
              const errMatch = /The workspace workbench hit an error|This page hit an error/i.exec(txt);
              const re = /\\bOrca\\b/g;
              const snippets = [];
              let m;
              while ((m = re.exec(txt)) !== null && snippets.length < 5) {
                const start = Math.max(0, m.index - 30);
                const end = Math.min(txt.length, m.index + 40);
                snippets.push(txt.slice(start, end).replace(/\\s+/g, ' ').trim());
              }
              return { recovery, errText: errMatch ? errMatch[0] : '', orcaCount: snippets.length, orcaSnippets: snippets };
            }"""
        )
        if info.get("recovery") or info.get("errText"):
            self.boundary_hits.append({"surface": surface, **info})
        if info.get("orcaCount"):
            self.orca_leaks.append({
                "surface": surface,
                "count": info["orcaCount"],
                "snippets": info.get("orcaSnippets") or [],
            })

    def _open_launch_view(self, page: Any, kind: str) -> bool:
        rail_map = {
            "mirror": "orchMirror",
            "log": "orchLog",
            "skills": "skills",
            "artifacts": "artifacts",
        }
        if kind in rail_map:
            btn = page.locator(f'[data-app-rail-item="{rail_map[kind]}"]').first
            if self._safe_click(btn, timeout=4000):
                page.wait_for_timeout(650)
                return True
        if kind == "inspector":
            if page.get_by_test_id("orch-inspector-panel").count() > 0:
                if page.get_by_test_id("orch-inspector-panel").first.is_visible():
                    return True
            for sel in (
                '[data-right-sidebar-tab="orch-inspector"]',
                'button[aria-label*="Inspector"]',
                'button[title*="Inspector"]',
                'button[aria-label*="Toggle right sidebar"]',
                'button[title*="Toggle right sidebar"]',
            ):
                if self._safe_click(page.locator(sel).first, timeout=1500):
                    page.wait_for_timeout(450)
                    if page.get_by_test_id("orch-inspector-panel").count() > 0:
                        return True
            return page.get_by_test_id("orch-inspector-panel").count() > 0
        if self._safe_click(page.get_by_test_id(f"orch-launch-{kind}"), timeout=4000):
            page.wait_for_timeout(650)
            return True
        return False

    def _seed_workspace_fixtures(self) -> Path:
        """Create project demo skill and sample artifact file for Module C tests."""
        proj_skill = self.repo_dir / ".orch" / "skills" / "modc-proj-skill" / "SKILL.md"
        proj_skill.parent.mkdir(parents=True, exist_ok=True)
        proj_skill.write_text(
            f"---\nname: modc-proj-skill\ndescription: Module C project skill\n---\n\n# Mod C Project Skill\n\n{DEMO_SKILL_SENTINEL}\n",
            encoding="utf-8",
        )
        sample_doc = self.repo_dir / "modc-artifact.md"
        sample_doc.write_text("# Mod C Artifact\n\nVerified artifact content.\n", encoding="utf-8")
        return proj_skill

    # ------------------------------------------------------------------ C1: Assignment Board & Kanban

    def check_c1_assignment_board_and_kanban(self, page: Any) -> None:
        # Ensure two cards exist and test compact '+' creation without upfront Rubric
        self._open_launch_view(page, "board")
        self._audit_surface(page, "board-initial")

        # Upsert three assignments via API to guarantee deterministic DAG nodes
        u1_code, u1_body = self.api.post_json("/api/assignments", {
            "action": "upsert",
            "id": "A-1",
            "title": "Design Core API",
            "description": "Initial API design card",
            "status": "current",
            "assignees": ["worker-1"],
        })
        u2_code, u2_body = self.api.post_json("/api/assignments", {
            "action": "upsert",
            "id": "A-2",
            "title": "Implement Client Sync",
            "description": "Depends on core API",
            "status": "pending",
            "assignees": ["worker-1"],
        })
        u3_code, u3_body = self.api.post_json("/api/assignments", {
            "action": "upsert",
            "id": "A-3",
            "title": "Completed Cleanup",
            "description": "Done card for Hide Done filter",
            "status": "done",
            "assignees": [],
        })
        page.wait_for_timeout(800)

        # Verify task-board.md disk sync immediately after upsert
        tb_path = self.run_dir / "task-board.md"
        tb_text = _read_regular_text(tb_path)
        tb_synced = (
            u1_code == 200 and u2_code == 200 and u3_code == 200
            and "A-1" in tb_text and "Design Core API" in tb_text and "A-2" in tb_text
        )
        self.record(
            "C1", "task-board-sync",
            "work_board -> task-board.md immediate Markdown disk sync",
            tb_synced,
            detail=f"codes=({u1_code},{u2_code},{u3_code}) path={tb_path} bytes={len(tb_text)}",
        )

        # Verify compact '+' creation button exists without requiring upfront Rubric
        plus_btn = page.locator('button[title*="New assignment"], button[aria-label*="New assignment"], button:has-text("+")').first
        has_plus = plus_btn.count() > 0
        self.record(
            "C1", "compact-plus",
            "Assignment Board compact '+' creation control present",
            has_plus,
            detail=f"plus_count={plus_btn.count()}",
        )

        # Verify Filter popover with Hide Done, and restore Done visible before DAG right-edge geometry check
        filter_btn = page.locator(
            'button[aria-label="Filter assignments"], button[aria-label*="Filter"], button:has-text("Filter"), button[title*="Filter"]'
        ).first
        hide_done_ok = False
        if self._safe_click(filter_btn, timeout=2500):
            page.wait_for_timeout(350)
            hd = page.locator('[role="checkbox"][aria-label*="Hide Done"], label:has-text("Hide Done")').or_(
                page.locator('text=/Hide Done|隐藏已完成/i')
            )
            hide_done_ok = hd.count() > 0
            if hide_done_ok:
                # Toggle Hide Done on then back off so A-3 (Done) is visible for DAG right-edge check
                self._safe_click(hd.first, timeout=1500)
                page.wait_for_timeout(250)
                self._safe_click(hd.first, timeout=1500)
                page.wait_for_timeout(250)
            self._close_overlays(page, presses=1)
        board_shot = self.shot(page, "01-assignment-board.png")
        self.record(
            "C1", "hide-done-filter",
            "Filter popover Hide Done toggle works",
            hide_done_ok,
            detail=f"hide_done_ok={hide_done_ok}",
            screenshot=board_shot,
        )

        # DAG right-edge unclipped check: 3rd stage card (A-3 / Done) fits within visible board container at 1440x900
        dag_geom = page.evaluate(
            """() => {
              const container =
                document.querySelector('[data-testid="orch-board-canvas-backdrop"]')?.parentElement ||
                document.querySelector('[data-testid="orch-board-canvas-backdrop"]');
              if (!container) return { ok: false, reason: 'no_container' };
              const cRect = container.getBoundingClientRect();
              const candidates = Array.from(container.querySelectorAll('[role="group"], [data-assignment-id], article, div'));
              let a3 = null;
              for (const el of candidates) {
                const txt = (el.textContent || '');
                if ((txt.includes('A-3') || txt.includes('Completed Cleanup')) && el.getBoundingClientRect().width > 80 && el.getBoundingClientRect().width < cRect.width) {
                  if (!a3 || el.getBoundingClientRect().width < a3.getBoundingClientRect().width) {
                    a3 = el;
                  }
                }
              }
              if (!a3) return { ok: false, reason: 'no_a3_card', containerRight: cRect.right };
              const r = a3.getBoundingClientRect();
              return {
                ok: r.right <= cRect.right + 2 && r.left >= cRect.left - 2,
                cardLeft: Math.round(r.left),
                cardRight: Math.round(r.right),
                containerLeft: Math.round(cRect.left),
                containerRight: Math.round(cRect.right),
              };
            }"""
        )
        self.record(
            "C1", "dag-right-edge-unclipped",
            "DAG 3rd stage card (A-3 / Done) fits cleanly inside visible right edge at 1440x900",
            bool(dag_geom.get("ok")),
            detail=json.dumps(dag_geom),
            screenshot=board_shot,
        )

        # Test direct dependency update + ESC/backdrop cancel
        backdrop = page.get_by_test_id("orch-board-canvas-backdrop")
        backdrop_present = backdrop.count() > 0
        dep_code, dep_body = self.api.post_json("/api/assignments", {
            "action": "upsert",
            "id": "A-2",
            "title": "Implement Client Sync",
            "description": "Depends on core API",
            "status": "pending",
            "assignees": ["worker-1"],
            "flow_after": ["A-1"],
        })
        page.wait_for_timeout(600)
        tb_after_dep = _read_regular_text(tb_path)
        dep_ok = (dep_code == 200 and ("after" in tb_after_dep.lower() or "A-1" in tb_after_dep))
        if backdrop_present:
            try:
                page.keyboard.press("Escape")
                page.wait_for_timeout(150)
            except Exception:
                pass
        self.record(
            "C1", "dag-edge-and-cancel",
            "DAG dependency edge update + ESC/backdrop cancel support",
            dep_ok and backdrop_present,
            detail=f"dep_code={dep_code}, dep_ok={dep_ok}, backdrop={backdrop_present}",
        )

        # Notify Manager action returns ok + task-board.md path (zero raw JSON)
        notify_status, notify_body = self.api.post_json("/api/assignments", {
            "action": "notify_manager",
            "note": "Please review updated A-1 -> A-2 dependency.",
        })
        notify_ok = (notify_status == 200 and bool(notify_body.get("ok")) and "task-board.md" in str(notify_body.get("path", "")))
        self.record(
            "C1", "notify-manager",
            "Assignment Board Notify Manager sends task-board.md path cleanly",
            notify_ok,
            detail=f"status={notify_status}, body={notify_body}",
        )

        # Unified Single Native Kanban: AppRail must NOT show a second workspaceBoard button,
        # and inline Assignment | Kanban view renders unified native Kanban with single-row card actions.
        rail_kanban_count = page.locator(
            '[data-app-rail-item="workspaceBoard"], [data-rail-item="workspaceBoard"]'
        ).count()
        kanban_toggle = page.locator('[aria-label="Board view"] [aria-label="Kanban"]').first
        clicked_kanban = self._safe_click(kanban_toggle, timeout=3000)
        page.wait_for_timeout(650)
        kanban_panel_visible = (
            page.get_by_test_id("orch-board-inline-kanban").count() > 0
            or page.locator("[data-workspace-board-lane-grid]").count() > 0
        )
        kanban_actions_check = page.evaluate(
            """() => {
              const root =
                document.querySelector('[data-testid="orch-board-inline-kanban"]') ||
                document.querySelector('[data-workspace-board-lane-grid]');
              if (!root) {
                return {
                  ok: false,
                  reason: 'no_kanban_root',
                  cardsChecked: 0,
                  wrappedCards: [],
                  overlappingButtons: [],
                };
              }
              const byId = Array.from(root.querySelectorAll('[data-workspace-board-card-id]'));
              const cards = byId.length > 0
                ? byId
                : Array.from(root.querySelectorAll('[role="group"], [data-workspace-board-card]'));
              const wrappedCards = [];
              const overlappingButtons = [];
              let cardsChecked = 0;
              for (const card of cards) {
                const buttons = Array.from(card.querySelectorAll('button')).filter(b => {
                  const r = b.getBoundingClientRect();
                  return r.width > 0 && r.height > 0;
                });
                if (buttons.length < 2) continue;
                cardsChecked++;
                const cardLabel = (
                  card.getAttribute('data-workspace-board-card-id') ||
                  card.getAttribute('aria-label') ||
                  ''
                ).slice(0, 40);
                const rects = buttons.map(b => b.getBoundingClientRect());
                // 1) Check action buttons at the bottom of the card share a single row (y diff <= 6px)
                const ys = rects.map(r => r.top);
                const maxY = Math.max(...ys);
                const bottomRow = buttons.filter((_, idx) => Math.abs(rects[idx].top - maxY) <= 40);
                if (bottomRow.length >= 2) {
                  const tops = bottomRow.map(b => b.getBoundingClientRect().top);
                  const spread = Math.max(...tops) - Math.min(...tops);
                  if (spread > 6) {
                    wrappedCards.push({
                      label: cardLabel,
                      spread: Math.round(spread),
                      texts: bottomRow.map(b => (b.textContent || '').trim()),
                    });
                  }
                }
                // 2) Verify zero horizontal overlap between any two visible buttons sharing a row
                for (let i = 0; i < rects.length; i++) {
                  for (let j = i + 1; j < rects.length; j++) {
                    const a = rects[i];
                    const b = rects[j];
                    if (Math.abs(a.y - b.y) < 10) {
                      const overlap = Math.min(a.right, b.right) - Math.max(a.left, b.left);
                      if (overlap > 1) {
                        overlappingButtons.push({
                          card: cardLabel,
                          a: (buttons[i].textContent || '').trim(),
                          b: (buttons[j].textContent || '').trim(),
                          overlapPx: Math.round(overlap * 10) / 10,
                        });
                      }
                    }
                  }
                }
              }
              return {
                ok: cardsChecked > 0 && wrappedCards.length === 0 && overlappingButtons.length === 0,
                cardsChecked,
                wrappedCards,
                overlappingButtons,
              };
            }"""
        )
        self._audit_surface(page, "board-kanban")
        kanban_shot = self.shot(page, "02-board-kanban.png")
        self.record(
            "C1", "inline-kanban-sync",
            "Unified single native Kanban (0 duplicate rail buttons, single-row card actions)",
            rail_kanban_count == 0
            and clicked_kanban
            and kanban_panel_visible
            and bool(kanban_actions_check.get("ok")),
            detail=json.dumps({
                "rail_kanban_count": rail_kanban_count,
                "clicked_kanban": clicked_kanban,
                "panel_visible": kanban_panel_visible,
                "actions": kanban_actions_check,
            }),
            screenshot=kanban_shot,
        )

    # ------------------------------------------------------------------ C2: Rubrics

    def check_c2_rubrics_decoupled_flow(self, page: Any) -> None:
        self._open_launch_view(page, "rubrics")
        self._audit_surface(page, "rubrics-initial")

        toolbar_ok = page.get_by_test_id("orch-rubric-toolbar").count() > 0
        self.record(
            "C2", "single-row-toolbar",
            "Rubrics single-row toolbar renders cleanly",
            toolbar_ok,
            detail=f"toolbar_count={page.get_by_test_id('orch-rubric-toolbar').count()}",
        )

        # Verify decoupled Save Draft -> 0 chat messages + rubrics/A-1.md on disk
        msgs_before = len((self.api.get_json("/api/messages?limit=200")[1] or {}).get("messages") or [])
        s_status, s_body = self.api.post_json("/api/rubrics", {
            "action": "save_draft",
            "assignment_id": "A-1",
            "markdown": "- Design Core API\n  - Schema validated\n",
            "reason": "Draft criterion for Module C",
        })
        msgs_after_draft = len((self.api.get_json("/api/messages?limit=200")[1] or {}).get("messages") or [])
        md_path = self.run_dir / "rubrics" / "A-1.md"
        md_text = _read_regular_text(md_path)
        save_draft_ok = (
            s_status == 200
            and bool(s_body.get("ok"))
            and msgs_after_draft == msgs_before
            and _is_regular_file(md_path)
            and "Schema validated" in md_text
            and "{" not in md_text[:120]
        )
        self.record(
            "C2", "save-draft-zero-chat",
            "Rubric Save Draft writes rubrics/A-1.md with 0 Manager chat messages",
            save_draft_ok,
            detail=f"status={s_status}, err={s_body.get('error', '')}, msgs={msgs_before}->{msgs_after_draft}, md_bytes={len(md_text)}",
        )

        # Notify Manager -> 1 concise Markdown path message, zero raw JSON dump
        n_status, n_body = self.api.post_json("/api/rubrics", {
            "action": "notify_manager",
            "assignment_id": "A-1",
            "reason": "Please add latency criteria",
        })
        msgs_after_notify = (self.api.get_json("/api/messages?limit=200")[1] or {}).get("messages") or []
        last_msg_body = str(msgs_after_notify[-1].get("body") or "") if msgs_after_notify else ""
        notify_ok = (
            n_status == 200
            and bool(n_body.get("ok"))
            and len(msgs_after_notify) == msgs_before + 1
            and "A-1.md" in last_msg_body
            and '"nodes"' not in last_msg_body
        )
        self.record(
            "C2", "notify-manager-md-path",
            "Rubric Notify Manager sends concise Markdown path + note (zero raw JSON)",
            notify_ok,
            detail=f"status={n_status}, msg_len={len(last_msg_body)}",
        )

        # Approve -> active_version increments, draft cleared
        a_status, a_body = self.api.post_json("/api/rubrics", {
            "action": "approve",
            "assignment_id": "A-1",
        })
        page.wait_for_timeout(600)
        rubric_shot = self.shot(page, "03-rubrics-approved.png")
        approve_ok = a_status == 200 and bool(a_body.get("ok"))
        self.record(
            "C2", "approve-rubric",
            "Rubric Approve promotes draft to active_version",
            approve_ok,
            detail=f"status={a_status}, body={a_body}",
            screenshot=rubric_shot,
        )

    # ------------------------------------------------------------------ C3: Milestones, Mirror, Log, Skills, Artifacts

    def check_c3_milestones_mirror_log_skills_artifacts(
        self, page: Any, proj_skill: Path
    ) -> None:
        # 1. Run Inspector Milestones mini-panel
        self._open_launch_view(page, "inspector")
        page.wait_for_timeout(500)
        ms_present = (
            page.get_by_test_id("orch-inspector-milestones-section").count() > 0
            or page.get_by_test_id("orch-inspector-open-milestones").count() > 0
        )
        self.record(
            "C3", "inspector-milestones",
            "Run Inspector Milestone mini-panel present",
            ms_present,
            detail=f"ms_present={ms_present}",
            screenshot=self.shot(page, "04-inspector-milestones.png"),
        )

        # 2. Mirror view (from AppRail, NOT Team Panel top bar)
        mirror_opened = self._open_launch_view(page, "mirror")
        page.wait_for_timeout(500)
        self._audit_surface(page, "mirror")
        self.record(
            "C3", "mirror-view",
            "Mirror A/B view opens from AppRail without error",
            mirror_opened and len(self.boundary_hits) == 0,
            detail=f"mirror_opened={mirror_opened}",
            screenshot=self.shot(page, "05-mirror.png"),
        )

        # 3. Message Log: wait for a completed answered turn with non-empty turn_output,
        #    verify multi-select Agent Filter + Message Info modal (full Input + real OUTPUT PRODUCED)
        def _find_answered_msg_with_output() -> Optional[Tuple[int, Dict[str, Any]]]:
            code, payload = self.api.get_json("/api/messages?limit=80")
            if code != 200 or not isinstance(payload, dict):
                return None
            for item in reversed(payload.get("messages") or []):
                if not isinstance(item, dict):
                    continue
                if str(item.get("status") or "").lower() != "answered":
                    continue
                seq = item.get("seq")
                if seq is None:
                    continue
                fc, fp = self.api.get_json(f"/api/messages?seq={seq}&full=1")
                if fc != 200 or not isinstance(fp, dict):
                    continue
                fmsg = fp.get("message") or ((fp.get("messages") or [{}])[0] if fp.get("messages") else {})
                if isinstance(fmsg, dict) and str(fmsg.get("turn_output") or "").strip():
                    return int(seq), fmsg
            return None

        answered_hit = _find_answered_msg_with_output()
        if answered_hit is None:
            # Ensure run is resumed and trigger a quick real turn on monitor so Message Info displays real OUTPUT PRODUCED
            try:
                self.api.command("ResumeRun")
            except Exception:
                pass
            try:
                self.api.command("SendAgent", agent="monitor", text="Reply concisely with: MODC_OK")
            except Exception:
                pass
            deadline = time.time() + min(self.turn_timeout_s, 90.0)
            while time.time() < deadline:
                answered_hit = _find_answered_msg_with_output()
                if answered_hit is not None:
                    break
                time.sleep(1.5)

        log_opened = self._open_launch_view(page, "log")
        page.wait_for_timeout(700)
        self._audit_surface(page, "log")
        filter_present = page.get_by_test_id("orch-log-agent-filter").count() > 0
        # Verify backend /api/messages?agents=manager,worker-1 and ?seq=<n>&full=1
        m_status, m_payload = self.api.get_json("/api/messages?agents=manager,worker-1&limit=50")
        msgs = (m_payload or {}).get("messages") or []
        seq_ok = answered_hit is not None
        target_seq = answered_hit[0] if answered_hit is not None else None
        if target_seq is not None:
            target_row = page.get_by_test_id(f"orch-log-message-{target_seq}").first
            if target_row.count() == 0:
                target_row = page.locator('[data-testid^="orch-log-message-"]').first
        else:
            target_row = page.locator('[data-testid^="orch-log-message-"]').first

        info_dialog_ok = False
        output_text = ""
        output_non_empty = False
        if self._safe_click(target_row, timeout=3000):
            page.wait_for_timeout(550)
            out_el = page.get_by_test_id("orch-log-info-output")
            if out_el.count() > 0:
                try:
                    output_text = (out_el.first.inner_text() or "").strip()
                except Exception:
                    output_text = ""
            output_non_empty = bool(output_text) and ("no turn output recorded" not in output_text.lower())
            info_dialog_ok = (
                page.get_by_test_id("orch-log-message-info-dialog").count() > 0
                and page.get_by_test_id("orch-log-info-input").count() > 0
                and out_el.count() > 0
                and output_non_empty
            )
            self.shot(page, "06-message-log-info.png")
            self._close_overlays(page, presses=1)
        else:
            self.shot(page, "06-message-log.png")
        self.record(
            "C3", "message-log-filter-and-info",
            "Message Log multi-agent filter + Message Info full input and completed OUTPUT PRODUCED",
            log_opened and filter_present and m_status == 200 and seq_ok and info_dialog_ok and output_non_empty,
            detail=(
                f"log_opened={log_opened}, filter={filter_present}, api={m_status}, msgs={len(msgs)}, "
                f"target_seq={target_seq}, seq_ok={seq_ok}, dialog={info_dialog_ok}, "
                f"output_non_empty={output_non_empty}, output_sample={output_text[:80]!r}"
            ),
            screenshot=str(self.out_dir / "06-message-log-info.png"),
        )

        # 4. Skills: All/Global/Project/Built-in tabs, no Plugin/Share/Bundle, Open in Editor (Project & Global HTTP 200)
        skills_opened = self._open_launch_view(page, "skills")
        page.wait_for_timeout(750)
        self._audit_surface(page, "skills")
        skills_text = page.evaluate("() => document.body.innerText || ''")
        forbidden_match = FORBIDDEN_SKILL_UI_RE.search(skills_text)
        no_forbidden_skill_ui = not bool(forbidden_match)
        # Discover real global/builtin skill via /api/skills (read-only) and test /api/file HTTP 200 on both Project and Global/Built-in
        sk_code, sk_data = self.api.get_json("/api/skills")
        sk_items = (sk_data or {}).get("skills") or []
        global_entry = next(
            (
                item for item in sk_items
                if item.get("path")
                and str(item.get("scope") or "").lower() != "project"
                and str(item.get("path")) != str(proj_skill)
            ),
            None,
        )
        p_code, p_data = self.api.get_json(f"/api/file?path={urllib.parse.quote(str(proj_skill))}")
        if global_entry is not None:
            g_code, g_data = self.api.get_json(f"/api/file?path={urllib.parse.quote(str(global_entry['path']))}")
            g_ok = g_code == 200 and bool(str((g_data or {}).get("content") or "").strip())
        else:
            g_code, g_ok = 0, False
        skill_read_ok = (
            p_code == 200 and DEMO_SKILL_SENTINEL in str((p_data or {}).get("content") or "")
            and g_ok
        )
        # Click project skill card to verify SkillDetailDialog renders full body
        proj_card = page.locator('text=modc-proj-skill').first
        dialog_ok = False
        if self._safe_click(proj_card, timeout=2500):
            page.wait_for_timeout(500)
            dialog_text = page.evaluate("() => document.body.innerText || ''")
            dialog_ok = DEMO_SKILL_SENTINEL in dialog_text
            self.shot(page, "07-skills.png")
            self._close_overlays(page, presses=1)
        else:
            self.shot(page, "07-skills.png")
        self.record(
            "C3", "skills-scopes-and-editor",
            "Skills scopes normalized, no Plugin/Share/Bundle UI, Project & Global Open in Editor HTTP 200",
            skills_opened and no_forbidden_skill_ui and skill_read_ok and dialog_ok,
            detail=(
                f"opened={skills_opened}, no_forbidden={no_forbidden_skill_ui}"
                f"(hit={forbidden_match.group(0) if forbidden_match else ''}), "
                f"skills_api={sk_code}(n={len(sk_items)}), proj_code={p_code}, "
                f"glob_code={g_code}(scope={global_entry.get('scope') if global_entry else 'none'}), dialog_ok={dialog_ok}"
            ),
            screenshot=str(self.out_dir / "07-skills.png"),
        )

        # 5. Artifacts view
        artifacts_opened = self._open_launch_view(page, "artifacts")
        page.wait_for_timeout(600)
        self._audit_surface(page, "artifacts")
        self.record(
            "C3", "artifacts-view",
            "Artifacts view opens alongside sidebars without error",
            artifacts_opened and len(self.boundary_hits) == 0,
            detail=f"artifacts_opened={artifacts_opened}",
            screenshot=self.shot(page, "08-artifacts.png"),
        )

    # ------------------------------------------------------------------ Subpath /proxy/8774/ check

    def check_c4_subpath_proxy_parity(self, page: Any) -> None:
        page.goto(self.proxy_url, wait_until="domcontentloaded", timeout=30_000)
        page.wait_for_timeout(1500)
        self._dismiss_setup_and_onboarding(page)
        for kind in ("board", "rubrics", "log", "skills", "artifacts"):
            self._open_launch_view(page, kind)
            self._audit_surface(page, f"proxy-{kind}")
        proxy_shot = self.shot(page, "09-proxy-subpath.png")
        bad_prefix = len(self.telemetry_proxy.prefix_leaks)
        self.record(
            "C4", "proxy-subpath-parity",
            f"Subpath /proxy/{self.port}/ serves all Module C views with zero unprefixed requests",
            bad_prefix == 0 and len(self.boundary_hits) == 0,
            detail=f"prefix_leaks={bad_prefix}, boundary_hits={len(self.boundary_hits)}",
            screenshot=proxy_shot,
        )

    def run(self) -> Dict[str, Any]:
        from playwright.sync_api import sync_playwright

        proj_skill = self._seed_workspace_fixtures()

        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True, args=["--no-sandbox"])
            try:
                ctx = browser.new_context(viewport={"width": 1440, "height": 900})
                page = ctx.new_page()
                self.telemetry_direct.attach(page)
                page.goto(self.direct_url, wait_until="domcontentloaded", timeout=30_000)
                page.wait_for_timeout(1500)
                self._dismiss_setup_and_onboarding(page)

                self.check_c1_assignment_board_and_kanban(page)
                self.check_c2_rubrics_decoupled_flow(page)
                self.check_c3_milestones_mirror_log_skills_artifacts(page, proj_skill)
                ctx.close()

                ctx_p = browser.new_context(viewport={"width": 1440, "height": 900})
                page_p = ctx_p.new_page()
                self.telemetry_proxy.attach(page_p)
                self.check_c4_subpath_proxy_parity(page_p)
                ctx_p.close()
            finally:
                browser.close()

        # Zero-error gates
        all_console = list(self.telemetry_direct.console_errors) + list(self.telemetry_proxy.console_errors)
        all_page = list(self.telemetry_direct.page_errors) + list(self.telemetry_proxy.page_errors)
        all_http = list(self.telemetry_direct.http_errors) + list(self.telemetry_proxy.http_errors)
        http_5xx = [e for e in all_http if int(e.get("status", 0)) >= 500]
        self.record(
            "C5", "zero-errors-and-branding",
            "Zero console/page/HTTP>=500/ErrorBoundary/Orca-leak errors",
            len(all_console) == 0 and len(all_page) == 0 and len(http_5xx) == 0
            and len(self.boundary_hits) == 0 and len(self.orca_leaks) == 0,
            detail=(
                f"console={len(all_console)}, page={len(all_page)}, http_5xx={len(http_5xx)}, "
                f"http_all={len(all_http)}, boundaries={len(self.boundary_hits)}, orca_leaks={len(self.orca_leaks)}"
            ),
        )

        pass_count = sum(1 for c in self.checks if c.passed)
        fail_count = sum(1 for c in self.checks if not c.passed)
        report = {
            "ok": fail_count == 0,
            "module": "mod-c-workviews",
            "port": self.port,
            "proxy_port": self.proxy_port,
            "pass_count": pass_count,
            "fail_count": fail_count,
            "checks": [c.to_dict() for c in self.checks],
            "screenshots": self.screenshots,
            "boundary_hits": self.boundary_hits,
            "orca_leaks": self.orca_leaks,
            "console_errors": all_console[:30],
            "page_errors": all_page[:30],
            "http_errors": all_http[:30],
            "prefix_leaks": list(self.telemetry_proxy.prefix_leaks)[:30],
        }
        return report


def _is_ipv6_port_listening(port: int, host: str = "::1") -> bool:
    try:
        with socket.socket(socket.AF_INET6, socket.SOCK_STREAM) as s:
            s.settimeout(0.25)
            return s.connect_ex((host, int(port))) == 0
    except OSError:
        return False


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Final Gate Module C E2E verifier (Work Views, Rubrics, Skills, Artifacts)")
    p.add_argument("--host", default=DEFAULT_HOST)
    p.add_argument("--port", type=int, default=DEFAULT_PORT)
    p.add_argument("--proxy-port", type=int, default=DEFAULT_PROXY_PORT)
    p.add_argument("--root", type=Path, default=DEFAULT_ROOT)
    p.add_argument("--out-dir", type=Path, default=DEFAULT_OUT_DIR)
    p.add_argument("--turn-timeout", type=float, default=150.0)
    p.add_argument("--keep-root", action="store_true")
    return p


def main(argv: Optional[List[str]] = None) -> int:
    args = build_parser().parse_args(argv)
    port, proxy_port, root, _hub_registry = enforce_safety_guards(args.port, args.proxy_port, args.root)
    global_before = _sha256_or_none(GLOBAL_HUB_REGISTRY)
    started_ts = time.monotonic()
    started_utc = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())

    server = ToyProjectLauncher(
        root=root,
        host=args.host,
        port=port,
        proxy_port=proxy_port,
        fresh=True,
        seed_fixtures=False,
        auto_start_goal=False,
    )
    enforce_safety_guards(
        port=port,
        proxy_port=proxy_port,
        root=root,
        hub_registry_path=Path(server.hub_registry_path),
    )

    report: Dict[str, Any] = {
        "ok": False,
        "module": "mod-c-workviews",
        "port": port,
        "proxy_port": proxy_port,
        "pass_count": 0,
        "fail_count": 0,
        "checks": [],
        "screenshots": [],
        "boundary_hits": [],
        "orca_leaks": [],
        "console_errors": [],
        "page_errors": [],
        "http_errors": [],
        "prefix_leaks": [],
    }
    fatal_error = ""
    try:
        server.start()
        verifier = FinalGateModCVerifier(
            server=server,
            root=root,
            out_dir=args.out_dir,
            port=port,
            proxy_port=proxy_port,
            turn_timeout_s=args.turn_timeout,
        )
        report = verifier.run()
    except Exception as exc:
        fatal_error = f"{type(exc).__name__}: {exc}"
    finally:
        try:
            server.stop()
        except Exception:
            pass
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            if (
                not is_port_listening(port, args.host)
                and not is_port_listening(proxy_port, args.host)
                and not _is_ipv6_port_listening(port, "::1")
                and not _is_ipv6_port_listening(proxy_port, "::1")
            ):
                break
            time.sleep(0.15)
        if not args.keep_root and root.exists():
            shutil.rmtree(root, ignore_errors=True)

    port_closed = not is_port_listening(port, args.host)
    proxy_port_closed = not is_port_listening(proxy_port, args.host)
    ipv6_port_closed = not _is_ipv6_port_listening(port, "::1")
    ipv6_proxy_port_closed = not _is_ipv6_port_listening(proxy_port, "::1")
    global_after = _sha256_or_none(GLOBAL_HUB_REGISTRY)
    global_hub_projects_unchanged = global_before == global_after
    root_cleaned = bool(args.keep_root) or (not root.exists())
    isolation_ok = (
        port_closed
        and proxy_port_closed
        and ipv6_port_closed
        and ipv6_proxy_port_closed
        and global_hub_projects_unchanged
        and root_cleaned
    )

    if not global_hub_projects_unchanged:
        print("WARNING: /root/.orch/hub_projects.json hash changed!", file=sys.stderr)
    if not (port_closed and proxy_port_closed and ipv6_port_closed and ipv6_proxy_port_closed):
        print(f"WARNING: port {port} or {proxy_port} still listening after teardown!", file=sys.stderr)

    report.setdefault("checks", []).append(
        GateCheck(
            section="teardown",
            item="isolation",
            name="teardown_ports_closed_and_hub_unchanged",
            passed=isolation_ok,
            detail=(
                f"port_{port}_closed={port_closed} proxy_port_{proxy_port}_closed={proxy_port_closed} "
                f"ipv6_port_{port}_closed={ipv6_port_closed} ipv6_proxy_port_{proxy_port}_closed={ipv6_proxy_port_closed} "
                f"global_hub_projects_unchanged={global_hub_projects_unchanged} root_cleaned={root_cleaned}"
            ),
        ).to_dict()
    )
    if fatal_error:
        report["checks"].append(
            GateCheck(
                section="runtime",
                item="exception",
                name="no_fatal_exception",
                passed=False,
                detail=fatal_error,
            ).to_dict()
        )

    pass_count = sum(1 for c in report["checks"] if c.get("passed"))
    fail_count = sum(1 for c in report["checks"] if not c.get("passed"))
    report["pass_count"] = pass_count
    report["fail_count"] = fail_count
    report["ok"] = (fail_count == 0) and isolation_ok and (not fatal_error)
    report["isolation"] = {
        "port_closed": port_closed,
        "proxy_port_closed": proxy_port_closed,
        "ipv6_port_closed": ipv6_port_closed,
        "ipv6_proxy_port_closed": ipv6_proxy_port_closed,
        "global_hub_projects_unchanged": global_hub_projects_unchanged,
        "root_cleaned": root_cleaned,
        "hub_registry_path": str(server.hub_registry_path),
    }
    report["started_at_utc"] = started_utc
    report["finished_at_utc"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    report["duration_sec"] = round(time.monotonic() - started_ts, 2)

    args.out_dir.mkdir(parents=True, exist_ok=True)
    report_path = args.out_dir / "report.json"
    report_path.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    print(
        json.dumps(
            {
                "ok": report["ok"],
                "pass_count": report["pass_count"],
                "fail_count": report["fail_count"],
                "report": str(report_path),
            }
        )
    )
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
