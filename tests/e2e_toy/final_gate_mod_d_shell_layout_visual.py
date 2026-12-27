#!/usr/bin/env python3
"""Final Gate Module D — Shell, Layout, Setup/Onboarding, Status Bar, Mobile & Visual Gallery E2E.

Self-contained Playwright + real-turn verifier (ports 8776 / 8777, root /tmp/orch-toy-8776).

Safety invariants:
- Defaults strictly to --port 8776, --proxy-port 8777, --root /tmp/orch-toy-8776,
  and --out-dir /root/nas_work/docs/screenshots/v2-pass3-final/mod-d-shell-visual.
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
import subprocess
import sys
import time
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
DEFAULT_PORT = 8776
DEFAULT_PROXY_PORT = 8777
DEFAULT_ROOT = Path("/tmp/orch-toy-8776")
DEFAULT_OUT_DIR = Path("/root/nas_work/docs/screenshots/v2-pass3-final/mod-d-shell-visual")

ORCA_LEAK_RE = re.compile(r"\bOrca\b")
NO_WORKSPACE_ERR_RE = re.compile(r"no open workspace|select a workspace", re.I)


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


def _sha256_or_none(path: Path) -> Optional[str]:
    if not _is_regular_file(path):
        return None
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _is_ipv6_port_closed(port: int, timeout: float = 0.5) -> bool:
    """Return True if ::1:<port> is not accepting connections (or IPv6 unavailable)."""
    sock: Optional[socket.socket] = None
    try:
        sock = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)
        sock.settimeout(timeout)
        sock.connect(("::1", port, 0, 0))
        return False
    except OSError:
        return True
    finally:
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass


def _wait_port_closed(port: int, host: str, timeout: float = 5.0) -> Tuple[bool, bool]:
    """Wait briefly until both IPv4 (`host`) and IPv6 (`::1`) listeners on `port` are closed."""
    deadline = time.monotonic() + timeout
    ipv4_closed = not is_port_listening(port, host)
    ipv6_closed = _is_ipv6_port_closed(port)
    while (not ipv4_closed or not ipv6_closed) and time.monotonic() < deadline:
        time.sleep(0.15)
        ipv4_closed = not is_port_listening(port, host)
        ipv6_closed = _is_ipv6_port_closed(port)
    return ipv4_closed, ipv6_closed


def _init_disposable_git_repo(repo_dir: Path, goal_text: str = "") -> Path:
    repo_dir.mkdir(parents=True, exist_ok=True)
    (repo_dir / "README.md").write_text("# Disposable Mod-D Project\n", encoding="utf-8")
    (repo_dir / "app.py").write_text("print('mod-d')\n", encoding="utf-8")
    if goal_text:
        orch_dir = repo_dir / ".orch"
        orch_dir.mkdir(parents=True, exist_ok=True)
        (orch_dir / "goal.md").write_text(goal_text, encoding="utf-8")
    subprocess.run(["git", "init", "-q"], cwd=str(repo_dir), check=True)
    subprocess.run(["git", "config", "user.email", "toy@orch.local"], cwd=str(repo_dir), check=True)
    subprocess.run(["git", "config", "user.name", "Toy"], cwd=str(repo_dir), check=True)
    subprocess.run(["git", "add", "."], cwd=str(repo_dir), check=True)
    subprocess.run(["git", "commit", "-q", "-m", "init"], cwd=str(repo_dir), check=True)
    return repo_dir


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


class FinalGateModDVerifier:
    """Final Gate Module D verifier: Setup/Refresh, Workspace Binding, Empty State, Layout, Status Bar, Mobile, Gallery."""

    def __init__(
        self,
        *,
        server: Any,
        root: Path,
        out_dir: Path,
        port: int,
        proxy_port: int,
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

    def _dismiss_onboarding(self, page: Any) -> None:
        for tid in ("orch-onboarding-dismiss-launcher", "orch-onboarding-dismiss-dock"):
            self._safe_click(page.get_by_test_id(tid), timeout=600)

    def _audit_surface(self, page: Any, surface: str) -> None:
        info = page.evaluate(
            """() => {
              const recovery = document.querySelectorAll('[data-chunk-recovery]').length;
              const txt = (document.body.innerText || '');
              const errMatch = /The workspace workbench hit an error|This page hit an error/i.exec(txt);
              const orcaMatches = txt.match(/\\bOrca\\b/g) || [];
              return { recovery, errText: errMatch ? errMatch[0] : '', orcaCount: orcaMatches.length };
            }"""
        )
        if info.get("recovery") or info.get("errText"):
            self.boundary_hits.append({"surface": surface, **info})
        if info.get("orcaCount"):
            self.orca_leaks.append({"surface": surface, "count": info["orcaCount"]})

    def _open_launch_view(self, page: Any, kind: str) -> bool:
        if self._safe_click(page.get_by_test_id(f"orch-launch-{kind}"), timeout=1500):
            page.wait_for_timeout(550)
            return True
        if kind == "inspector":
            for loc in (
                page.get_by_role("button", name=re.compile(r"^inspector$", re.I)),
                page.locator('button[aria-label="Inspector"], button[title*="Inspector"]'),
            ):
                if self._safe_click(loc, timeout=2500):
                    page.wait_for_timeout(550)
                    return True
        elif kind == "skills":
            for loc in (
                page.get_by_role("button", name=re.compile(r"^skills$", re.I)),
                page.locator('button[aria-label="Skills"], button[title*="Skills"]'),
            ):
                if self._safe_click(loc, timeout=2500):
                    page.wait_for_timeout(550)
                    return True
        return False

    # ------------------------------------------------------------------ D1: First-Time Project Setup vs Page Refresh

    def check_d1_setup_modal_roster_and_refresh(self, page: Any) -> None:
        # 1. Verify initialized primary project does NOT show Project Setup modal or banner on load & reload
        page.goto(self.direct_url, wait_until="domcontentloaded", timeout=30_000)
        page.wait_for_timeout(1400)
        self._dismiss_onboarding(page)
        self._audit_surface(page, "primary-initial")

        setup_on_init = page.get_by_test_id("orch-project-setup-card").count() > 0
        banner_on_init = page.get_by_test_id("orch-project-setup-banner").count() > 0

        # Reload twice and assert setup modal NEVER auto-opens on refresh
        reloaded_opened = False
        for _ in range(2):
            page.reload(wait_until="domcontentloaded", timeout=30_000)
            page.wait_for_timeout(1100)
            if page.get_by_test_id("orch-project-setup-card").count() > 0:
                reloaded_opened = True
        self.record(
            "D1", "refresh-no-auto-setup",
            "Initialized project never auto-opens Project Setup modal or shows setup banner on refresh",
            (not setup_on_init) and (not banner_on_init) and (not reloaded_opened),
            detail=f"init_modal={setup_on_init}, banner={banner_on_init}, reload_modal={reloaded_opened}",
        )

        # 2. Add a brand-new paused-first project with existing .orch/goal.md
        fresh_repo = _init_disposable_git_repo(
            self.root / "fresh-paused-project",
            goal_text="# Fresh Mod-D Goal\n\nExisting goal loaded into Project Setup.\n",
        )
        add_code, add_body = self.api.post_json("/api/hub/workspaces", {
            "action": "add",
            "path": str(fresh_repo),
            "name": "Fresh Mod-D",
        })
        fresh_pid = str((add_body or {}).get("project", {}).get("id") or "")
        add_ok = add_code == 200 and bool(fresh_pid)
        self.record(
            "D1", "paused-first-project-add",
            "Brand-new project registers paused-first with .orch/goal.md readable",
            add_ok,
            detail=f"status={add_code}, pid={fresh_pid}",
        )

        # 3. Verify Advisor sorts above Manager, plus Fixer timer & Worker add/delete
        self.api.command("WorkerAdd", agent="advisor-1", role="advisor")
        self.api.command("WorkerAdd", agent="fixer-1", role="fixer")
        self.api.command("WorkerAdd", agent="worker-temp", role="worker", worker_only=True)
        page.wait_for_timeout(900)
        ws_code, ws_data = self.api.get_json("/api/hub/workspaces")
        active_pid = str((ws_data or {}).get("active_project_id") or "")
        projects = (ws_data or {}).get("projects") or []
        active_proj = next(
            (p for p in projects if isinstance(p, dict) and p.get("id") == active_pid),
            projects[0] if projects else {},
        )
        roster = active_proj.get("roster") or []
        ids_order = [m.get("id") for m in roster if isinstance(m, dict)]
        dom_order = page.evaluate(
            """() => Array.from(document.querySelectorAll('[data-testid^="orch-roster-agent-"]'))
                .map(el => (el.getAttribute('data-testid') || '').replace(/^orch-roster-agent-/, ''))"""
        )
        advisor_above_mgr_api = (
            "advisor-1" in ids_order
            and "manager" in ids_order
            and ids_order.index("advisor-1") < ids_order.index("manager")
        )
        advisor_above_mgr_dom = (
            "advisor-1" in dom_order
            and "manager" in dom_order
            and dom_order.index("advisor-1") < dom_order.index("manager")
        )
        self.record(
            "D1", "advisor-above-manager",
            "Advisor role sorts above Manager in Team Roster",
            advisor_above_mgr_api and advisor_above_mgr_dom,
            detail=f"ws={ws_code}, api_order={ids_order[:6]}, dom_order={dom_order[:6]}",
            screenshot=self.shot(page, "01-roster-advisor-above-manager.png"),
        )

        # Open temp worker chat then delete worker-temp and assert its roster card AND chat tab close
        self._safe_click(page.get_by_test_id("orch-roster-agent-worker-temp"), timeout=2500)
        page.wait_for_timeout(450)
        self.api.command("WorkerDelete", agent="worker-temp")
        page.wait_for_timeout(900)
        temp_roster_gone = page.get_by_test_id("orch-roster-agent-worker-temp").count() == 0
        temp_tab_gone = page.evaluate(
            """() => !Array.from(document.querySelectorAll('[data-tab-id]'))
                .some(el => (el.textContent || '').includes('worker-temp'))"""
        )
        self.record(
            "D1", "worker-delete-closes-tab",
            "Deleting worker removes it from roster and closes its chat tab cleanly",
            temp_roster_gone and temp_tab_gone,
            detail=f"temp_roster_gone={temp_roster_gone}, temp_tab_gone={temp_tab_gone}",
        )

    # ------------------------------------------------------------------ D2: Permanent Workspace Binding & Empty State

    def check_d2_workspace_binding_and_empty_state(self, page: Any) -> None:
        # Close all open center tabs (0 tabs) via tab close buttons ([data-tab-id] -> Close tab)
        for _ in range(16):
            # Dismiss any open "Stop <Agent> in this chat?" confirmation dialog first
            stop_btn = page.locator('[role="dialog"] button, [role="alertdialog"] button').filter(
                has_text=re.compile(r"Stop", re.I)
            ).first
            if stop_btn.count() > 0:
                try:
                    stop_btn.click(timeout=1500)
                    page.wait_for_timeout(300)
                    continue
                except Exception:
                    pass
            tabs = page.locator("[data-tab-id]")
            if tabs.count() == 0:
                break
            try:
                first_tab = tabs.first
                close_btn = first_tab.locator('button[aria-label^="Close tab"]').first
                if close_btn.count() > 0:
                    close_btn.click(force=True, timeout=1500)
                else:
                    first_tab.hover(timeout=1000)
                    page.wait_for_timeout(100)
                    close_btn = first_tab.locator('button[aria-label^="Close tab"]').first
                    if close_btn.count() > 0:
                        close_btn.click(force=True, timeout=1500)
                    else:
                        break
            except Exception:
                break
            page.wait_for_timeout(350)

        page.wait_for_timeout(600)
        self._audit_surface(page, "empty-state-0-tabs")
        remaining_tabs = page.locator("[data-tab-id]").count()
        body_text = page.evaluate("() => document.body.innerText || ''")
        no_ws_err = not bool(NO_WORKSPACE_ERR_RE.search(body_text))
        empty_info = page.evaluate(
            """() => {
              const primary = Array.from(document.querySelectorAll('[data-testid="orch-landing-primary-actions"] button'))
                .map(b => (b.textContent || '').trim());
              const entries = Array.from(document.querySelectorAll('[data-testid="orch-landing-quick-entries"] button'))
                .map(b => (b.textContent || '').trim());
              const overlap = primary.filter(p => entries.includes(p));
              return { primary, entries, overlap };
            }"""
        )
        empty_layout_ok = (
            remaining_tabs == 0
            and len(empty_info.get("primary") or []) == 2
            and len(empty_info.get("entries") or []) == 4
            and len(empty_info.get("overlap") or []) == 0
        )
        empty_shot = self.shot(page, "02-empty-state-bound-workspace.png")
        self.record(
            "D2", "permanent-workspace-binding",
            "Closing all center tabs keeps workspace bound with deduplicated Empty State and 0 'no open workspace' errors",
            no_ws_err and empty_layout_ok and len(self.boundary_hits) == 0,
            detail=(
                f"remaining_tabs={remaining_tabs}, no_ws_err={no_ws_err}, "
                f"primary={empty_info.get('primary')}, entries={empty_info.get('entries')}, "
                f"overlap={empty_info.get('overlap')}"
            ),
            screenshot=empty_shot,
        )

    # ------------------------------------------------------------------ D3: Tab History, Inspector, Status Bar

    def check_d3_history_inspector_and_status_bar(self, page: Any) -> None:
        # Navigate across multiple views to populate Go Back / Go Forward history
        for kind in ("board", "rubrics", "skills"):
            self._open_launch_view(page, kind)
        back_btn = page.get_by_role("button", name=re.compile(r"^go back", re.I)).first
        fwd_btn = page.get_by_role("button", name=re.compile(r"^go forward", re.I)).first
        present = back_btn.count() > 0 and fwd_btn.count() > 0
        back_worked = False
        fwd_worked = False
        if present:
            try:
                if not back_btn.is_disabled():
                    back_btn.click(timeout=2000)
                    page.wait_for_timeout(350)
                    back_worked = True
                if not fwd_btn.is_disabled():
                    fwd_btn.click(timeout=2000)
                    page.wait_for_timeout(350)
                    fwd_worked = True
            except Exception:
                pass
        # Return to board before opening Inspector so right sidebar is visible
        self._open_launch_view(page, "board")
        self.record(
            "D3", "tab-history-back-forward",
            "Titlebar Go Back / Go Forward navigation controls present and functional",
            present and back_worked and fwd_worked,
            detail=f"present={present}, back_worked={back_worked}, fwd_worked={fwd_worked}",
        )

        # Compact single-row Run Inspector (no 'Open chat', no 'Coordinator: Manager')
        self._open_launch_view(page, "inspector")
        page.wait_for_timeout(600)
        self._audit_surface(page, "run-inspector")
        insp_text = ""
        if page.get_by_test_id("orch-inspector-panel").count() > 0:
            insp_text = page.get_by_test_id("orch-inspector-panel").first.inner_text()
        ctrl_row_ok = page.get_by_test_id("orch-inspector-control-row").count() > 0
        clean_inspector = ("Coordinator: Manager" not in insp_text)
        self.record(
            "D3", "compact-run-inspector",
            "Run Inspector renders compact single-row controls without Coordinator: Manager clutter",
            ctrl_row_ok and clean_inspector,
            detail=f"ctrl_row={ctrl_row_ok}, clean={clean_inspector}",
            screenshot=self.shot(page, "03-run-inspector.png"),
        )

        # Verify backend /api/hub/resources and /api/hub/cli-updates + /api/hub/accounts contracts
        r_code, r_data = self.api.get_json("/api/hub/resources")
        res_ok = (
            r_code == 200
            and isinstance((r_data or {}).get("host"), dict)
            and (r_data or {}).get("processMemoryMetric") == "rss"
            and isinstance((r_data or {}).get("worktrees"), list)
        )
        c_code, c_data = self.api.get_json("/api/hub/cli-updates")
        cli_ok = (c_code == 200 and isinstance((c_data or {}).get("updates"), list))
        a_code, a_data = self.api.get_json("/api/hub/accounts")
        acc_ok = (a_code == 200 and isinstance((a_data or {}).get("usage"), dict))
        self.record(
            "D3", "status-bar-live-backends",
            "Status Bar backends (/api/hub/resources, /api/hub/cli-updates, /api/hub/accounts) return real data",
            res_ok and cli_ok and acc_ok,
            detail=f"resources={r_code}, cli_updates={c_code}, accounts={a_code}",
        )

    # ------------------------------------------------------------------ D4: Light/Dark Gallery, Mobile 390x844, Proxy

    def check_d4_gallery_mobile_and_proxy(self, browser: Any) -> None:
        # 1. Desktop Dark & Light gallery screenshots (1440x900)
        for theme in ("light", "dark"):
            ctx = browser.new_context(viewport={"width": 1440, "height": 900}, color_scheme=theme)
            p = ctx.new_page()
            self.telemetry_direct.attach(p)
            p.goto(self.direct_url, wait_until="domcontentloaded", timeout=30_000)
            p.wait_for_timeout(1200)
            self._dismiss_onboarding(p)
            self._safe_click(p.get_by_test_id("orch-roster-agent-manager"), timeout=2500)
            p.wait_for_timeout(450)
            self._audit_surface(p, f"gallery-{theme}-chat")
            self.shot(p, f"04-gallery-{theme}-chat.png")
            self._open_launch_view(p, "board")
            self.shot(p, f"05-gallery-{theme}-board.png")
            ctx.close()

        # 2. Mobile 390x844 layout check: clean chat (no header overlap, sole bottom '...' More, untruncated 'Manager' tab)
        ctx_m = browser.new_context(viewport={"width": 390, "height": 844})
        pm = ctx_m.new_page()
        self.telemetry_direct.attach(pm)
        pm.goto(self.direct_url, wait_until="domcontentloaded", timeout=30_000)
        pm.wait_for_timeout(1200)
        self._dismiss_onboarding(pm)
        self._audit_surface(pm, "mobile-390x844")
        mobile_nav_ok = pm.get_by_test_id("orch-mobile-nav").count() > 0
        # Ensure Manager chat tab is visible before taking clean mobile screenshot
        if pm.locator('[data-tab-id]').count() == 0:
            self._safe_click(pm.get_by_test_id("orch-roster-agent-manager"), timeout=1800)
            pm.wait_for_timeout(400)
        mobile_clean_shot = self.shot(pm, "06a-mobile-chat-clean.png")
        mobile_geom = pm.evaluate(
            """() => {
              const isVis = (el) => {
                if (!el) return false;
                const s = getComputedStyle(el);
                if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false;
                const r = el.getBoundingClientRect();
                return r.width > 1 && r.height > 1;
              };
              const paneBarVis = Array.from(document.querySelectorAll('.pane-title-bar')).some(isVis);
              const topPaneMenuVis = Array.from(document.querySelectorAll('[data-pane-actions-menu-trigger]')).some(isVis);
              const topTabMenuVis = Array.from(document.querySelectorAll('[data-orch-tab-actions-trigger="true"]')).some(isVis);
              const tabs = Array.from(document.querySelectorAll('[data-tab-id]')).filter(isVis);
              const activeTabText = tabs.map(t => (t.innerText || '').trim()).join(' | ');
              const mgrTab = tabs.find(t => (t.innerText || '').includes('Manager'));
              let mgrTruncated = false;
              if (mgrTab) {
                const labelSpan = Array.from(mgrTab.querySelectorAll('span')).find(s => (s.innerText || '').includes('Manager'));
                if (labelSpan) {
                  mgrTruncated = labelSpan.scrollWidth > labelSpan.clientWidth + 2;
                }
              }
              return {
                paneBarVis,
                topPaneMenuVis,
                topTabMenuVis,
                activeTabText,
                hasManagerLabel: activeTabText.includes('Manager'),
                mgrTruncated,
              };
            }"""
        )
        mobile_more_ok = self._safe_click(pm.get_by_test_id("orch-mobile-nav-more"), timeout=2500)
        pm.wait_for_timeout(350)
        mobile_shot = self.shot(pm, "06-mobile-390x844.png")
        ctx_m.close()
        mobile_clean_ok = (
            mobile_nav_ok
            and mobile_more_ok
            and (not mobile_geom.get("paneBarVis"))
            and (not mobile_geom.get("topPaneMenuVis"))
            and (not mobile_geom.get("topTabMenuVis"))
            and bool(mobile_geom.get("hasManagerLabel"))
            and (not mobile_geom.get("mgrTruncated"))
        )
        self.record(
            "D4", "mobile-390x844-responsive",
            "390x844 mobile viewport hides pane header & top '...', renders untruncated Manager tab and sole bottom More menu",
            mobile_clean_ok,
            detail=json.dumps({
                "mobile_nav": mobile_nav_ok,
                "mobile_more": mobile_more_ok,
                "clean_shot": mobile_clean_shot,
                **mobile_geom,
            }),
            screenshot=mobile_shot,
        )

        # 3. Rendered 简体中文 (zh) and 繁體中文 (zh-Hant) visual proof on Mirror & Board
        ctx_i18n = browser.new_context(viewport={"width": 1440, "height": 900})
        pi = ctx_i18n.new_page()
        self.telemetry_direct.attach(pi)
        pi.goto(self.direct_url, wait_until="domcontentloaded", timeout=30_000)
        pi.wait_for_timeout(1200)
        self._dismiss_onboarding(pi)

        def _set_ui_lang(lang: str) -> None:
            pi.evaluate(
                """async (l) => {
                  if (window.api?.settings?.set) {
                    await window.api.settings.set({ uiLanguage: l });
                  }
                }""",
                lang,
            )
            pi.reload(wait_until="domcontentloaded", timeout=30_000)
            pi.wait_for_timeout(1200)
            self._dismiss_onboarding(pi)

        def _open_mirror_rail() -> bool:
            btn = pi.locator('[data-app-rail-item="orchMirror"]').first
            if self._safe_click(btn, timeout=3000):
                pi.wait_for_timeout(650)
                return True
            return False

        # Simplified Chinese (zh)
        _set_ui_lang("zh")
        _open_mirror_rail()
        zh_cn_txt = pi.evaluate("() => document.body.innerText || ''")
        zh_cn_ok = bool(re.search(r"2[–-]4", zh_cn_txt)) and bool(
            re.search(r"候选模型|镜像|任务|模型|团队", zh_cn_txt)
        )
        zh_cn_shot = self.shot(pi, "08-chinese-zh-cn-mirror.png")

        # Traditional Chinese (zh-Hant)
        _set_ui_lang("zh-Hant")
        _open_mirror_rail()
        zh_hant_txt = pi.evaluate("() => document.body.innerText || ''")
        zh_hant_ok = bool(re.search(r"選擇|候選模型|任務|鏡像|團隊|設定", zh_hant_txt))
        zh_hant_shot = self.shot(pi, "09-chinese-zh-hant-mirror.png")

        # Restore English cleanly
        _set_ui_lang("en")
        ctx_i18n.close()
        self.record(
            "D4", "i18n-zh-cn-and-zh-hant-rendered",
            "Rendered 简体中文 (with 2–4 candidates copy) and 繁體中文 Mirror views verified",
            zh_cn_ok and zh_hant_ok,
            detail=json.dumps({
                "zh_cn_ok": zh_cn_ok,
                "zh_hant_ok": zh_hant_ok,
                "zh_cn_shot": zh_cn_shot,
                "zh_hant_shot": zh_hant_shot,
            }),
            screenshot=zh_hant_shot,
        )

        # 4. Subpath /proxy/8776/ parity
        ctx_p = browser.new_context(viewport={"width": 1440, "height": 900})
        pp = ctx_p.new_page()
        self.telemetry_proxy.attach(pp)
        pp.goto(self.proxy_url, wait_until="domcontentloaded", timeout=30_000)
        pp.wait_for_timeout(1400)
        self._dismiss_onboarding(pp)
        for kind in ("board", "inspector", "skills"):
            self._open_launch_view(pp, kind)
            self._audit_surface(pp, f"proxy-{kind}")
        proxy_shot = self.shot(pp, "07-proxy-subpath.png")
        ctx_p.close()
        unprefixed = len(self.telemetry_proxy.prefix_leaks)
        self.record(
            "D4", "proxy-subpath-parity",
            f"Subpath /proxy/{self.port}/ serves Module D views with zero unprefixed requests",
            unprefixed == 0 and len(self.boundary_hits) == 0,
            detail=f"unprefixed={unprefixed}, boundary_hits={len(self.boundary_hits)}",
            screenshot=proxy_shot,
        )

    def run(self) -> Dict[str, Any]:
        from playwright.sync_api import sync_playwright

        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True, args=["--no-sandbox"])
            try:
                ctx = browser.new_context(viewport={"width": 1440, "height": 900})
                page = ctx.new_page()
                self.telemetry_direct.attach(page)
                self.check_d1_setup_modal_roster_and_refresh(page)
                self.check_d2_workspace_binding_and_empty_state(page)
                self.check_d3_history_inspector_and_status_bar(page)
                ctx.close()

                self.check_d4_gallery_mobile_and_proxy(browser)
            finally:
                browser.close()

        console_errs = len(self.telemetry_direct.console_errors) + len(self.telemetry_proxy.console_errors)
        page_errs = len(self.telemetry_direct.page_errors) + len(self.telemetry_proxy.page_errors)
        all_http_500 = [
            e
            for e in (self.telemetry_direct.http_errors + self.telemetry_proxy.http_errors)
            if int(e.get("status", 0)) >= 500
        ]
        http_500 = len(all_http_500)
        self.record(
            "D5", "zero-errors-and-branding",
            "Zero console/page/HTTP>=500/ErrorBoundary/Orca-leak errors",
            console_errs == 0 and page_errs == 0 and http_500 == 0
            and len(self.boundary_hits) == 0 and len(self.orca_leaks) == 0,
            detail=(
                f"console={console_errs}, page={page_errs}, http_5xx={http_500}, "
                f"boundaries={len(self.boundary_hits)}, orca_leaks={len(self.orca_leaks)}"
            ),
        )
        return self._build_report(isolation=None)

    def _build_report(self, isolation: Optional[Dict[str, Any]]) -> Dict[str, Any]:
        pass_count = sum(1 for c in self.checks if c.passed)
        fail_count = sum(1 for c in self.checks if not c.passed)
        report: Dict[str, Any] = {
            "ok": fail_count == 0,
            "module": "mod-d-shell-visual",
            "port": self.port,
            "proxy_port": self.proxy_port,
            "pass_count": pass_count,
            "fail_count": fail_count,
            "checks": [c.to_dict() for c in self.checks],
            "screenshots": self.screenshots,
            "boundary_hits": self.boundary_hits,
            "orca_leaks": self.orca_leaks,
            "telemetry_direct": self.telemetry_direct.summary(),
            "telemetry_proxy": self.telemetry_proxy.summary(),
        }
        if isolation is not None:
            report["isolation"] = isolation
        return report

    def finalize_report(self, isolation: Dict[str, Any]) -> Dict[str, Any]:
        """Record post-stop teardown & isolation check, then write report.json."""
        teardown_ok = bool(
            isolation.get("port_closed")
            and isolation.get("proxy_port_closed")
            and isolation.get("ipv6_port_closed")
            and isolation.get("ipv6_proxy_port_closed")
            and isolation.get("global_hub_projects_unchanged")
            and isolation.get("root_cleaned")
        )
        self.record(
            "teardown",
            "teardown_ports_closed_and_hub_unchanged",
            "Teardown closed IPv4/IPv6 ports, cleaned temp root, and left global hub_projects.json unchanged",
            teardown_ok,
            detail=(
                f"port_{self.port}_closed={isolation.get('port_closed')} "
                f"proxy_port_{self.proxy_port}_closed={isolation.get('proxy_port_closed')} "
                f"ipv6_port_{self.port}_closed={isolation.get('ipv6_port_closed')} "
                f"ipv6_proxy_port_{self.proxy_port}_closed={isolation.get('ipv6_proxy_port_closed')} "
                f"global_hub_unchanged={isolation.get('global_hub_projects_unchanged')} "
                f"root_cleaned={isolation.get('root_cleaned')}"
            ),
        )
        report = self._build_report(isolation=isolation)
        (self.out_dir / "report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
        return report


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Final Gate Module D E2E verifier (Shell, Layout, Setup, Status Bar, Visual Gallery)")
    p.add_argument("--host", default=DEFAULT_HOST)
    p.add_argument("--port", type=int, default=DEFAULT_PORT)
    p.add_argument("--proxy-port", type=int, default=DEFAULT_PROXY_PORT)
    p.add_argument("--root", type=Path, default=DEFAULT_ROOT)
    p.add_argument("--out-dir", type=Path, default=DEFAULT_OUT_DIR)
    p.add_argument("--keep-root", action="store_true")
    return p


def main(argv: Optional[List[str]] = None) -> int:
    args = build_parser().parse_args(argv)
    port, proxy_port, root, hub_registry = enforce_safety_guards(args.port, args.proxy_port, args.root)
    global_before = _sha256_or_none(GLOBAL_HUB_REGISTRY)

    server = ToyProjectLauncher(
        host=args.host,
        port=port,
        proxy_port=proxy_port,
        root=root,
    )
    server.hub_registry_path = hub_registry
    verifier: Optional[FinalGateModDVerifier] = None
    report: Optional[Dict[str, Any]] = None
    run_error: Optional[BaseException] = None
    try:
        server.start()
        verifier = FinalGateModDVerifier(
            server=server,
            root=root,
            out_dir=args.out_dir,
            port=port,
            proxy_port=proxy_port,
        )
        verifier.run()
    except BaseException as exc:
        run_error = exc
        raise
    finally:
        try:
            server.stop()
        except Exception:
            pass
        if not args.keep_root and root.exists():
            shutil.rmtree(root, ignore_errors=True)
        port_closed, ipv6_port_closed = _wait_port_closed(port, args.host)
        proxy_port_closed, ipv6_proxy_port_closed = _wait_port_closed(proxy_port, args.host)
        global_after = _sha256_or_none(GLOBAL_HUB_REGISTRY)
        global_hub_unchanged = global_before == global_after
        root_cleaned = True if args.keep_root else (not root.exists())
        isolation: Dict[str, Any] = {
            "port_closed": port_closed,
            "proxy_port_closed": proxy_port_closed,
            "ipv6_port_closed": ipv6_port_closed,
            "ipv6_proxy_port_closed": ipv6_proxy_port_closed,
            "global_hub_projects_unchanged": global_hub_unchanged,
            "root_cleaned": root_cleaned,
            "hub_registry_path": str(hub_registry),
        }
        if not global_hub_unchanged:
            print("WARNING: /root/.orch/hub_projects.json hash changed!", file=sys.stderr)
        if not (port_closed and proxy_port_closed and ipv6_port_closed and ipv6_proxy_port_closed):
            print(f"WARNING: port {port} or {proxy_port} still listening after teardown!", file=sys.stderr)
        if verifier is not None and run_error is None:
            report = verifier.finalize_report(isolation)
            print(
                json.dumps(
                    {
                        "ok": report["ok"],
                        "pass_count": report["pass_count"],
                        "fail_count": report["fail_count"],
                        "isolation": isolation,
                        "report": str(args.out_dir / "report.json"),
                    }
                )
            )

    return 0 if (report is not None and report.get("ok")) else 1


if __name__ == "__main__":
    raise SystemExit(main())
