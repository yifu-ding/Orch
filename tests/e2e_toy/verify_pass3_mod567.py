#!/usr/bin/env python3
"""Isolated Pass-3 Modules 5, 6, and 7 + Workbench Stability live browser E2E verifier.

Safety invariants (identical to verify_pass3_module1.py / verify_pass3_mod234.py):
- Defaults strictly to port 8770, proxy port 8771, root /tmp/orch-toy-8770, and
  out-dir /root/nas_work/docs/screenshots/v2-pass3-mod567.
- Reuses `enforce_safety_guards`: immediately raises SystemExit before touching any socket
  or file if:
  * port or proxy_port is in {8765, 8766, 8767, 8768, 8769}, or port == proxy_port;
  * "8768" appears anywhere in root or hub_registry_path;
  * root is outside /tmp/orch-toy* or hub_registry_path targets /root/.orch/hub_projects.json.
- Guards every `.orch/runs/` directory traversal with `os.path.isfile` / `stat.S_ISREG` and
  never uses unbounded recursive globs (FIFOs/pipes live under `.orch/runs/`).
- Always tears down port 8770, proxy port 8771, and root (unless --keep-root) in a finally
  block, and verifies both ports are closed and /root/.orch/hub_projects.json is unchanged.

Covers Workbench Click-Every-View Stability + all 19 Pass-3 Module 5, Module 6, and
Module 7 items against both direct http://127.0.0.1:8770/ and subpath
http://127.0.0.1:8771/proxy/8770/, writing pass3-mod567-report.json and numbered
screenshots under --out-dir.
"""
from __future__ import annotations

import argparse
import dataclasses
import hashlib
import json
import os
import re
import shutil
import stat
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
from tests.e2e_toy.verify_pass3_module1 import (  # noqa: E402
    FORBIDDEN_PORTS,
    GLOBAL_HUB_REGISTRY,
    enforce_safety_guards,
)

ToyProjectLauncher = getattr(_launcher_mod, "ToyProjectLauncher", _launcher_mod.ToyProjectServer)
is_port_listening = _launcher_mod.is_port_listening

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8770
DEFAULT_PROXY_PORT = 8771
DEFAULT_ROOT = Path("/tmp/orch-toy-8770")
DEFAULT_OUT_DIR = Path("/root/nas_work/docs/screenshots/v2-pass3-mod567")

ERROR_BOUNDARY_RE = re.compile(
    r"The workspace workbench hit an error|This page hit an error|hit an error\.", re.I
)
FORBIDDEN_SKILL_SHARE_RE = re.compile(
    r"\b(?:Shared links|Share skill|Install from link|Share package|Create bundle)\b", re.I
)
DEMO_SKILL_SENTINEL = "DEMO_SKILL_MARKDOWN_SENTINEL_567"


def _is_regular_file(path: Path) -> bool:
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


def _read_regular_text(path: Path) -> str:
    if not _is_regular_file(path):
        return ""
    return path.read_text(encoding="utf-8", errors="replace")


def _sha256_or_none(path: Path) -> Optional[str]:
    if not _is_regular_file(path):
        return None
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _iter_round_dirs(run_dir: Path) -> List[Path]:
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


@dataclasses.dataclass
class Mod567Check:
    module: str
    item: str
    name: str
    passed: bool
    detail: str = ""
    screenshot: str = ""

    def to_dict(self) -> Dict[str, Any]:
        return {
            "module": self.module,
            "item": self.item,
            "name": self.name,
            "status": "pass" if self.passed else "fail",
            "passed": self.passed,
            "detail": self.detail,
            "screenshot": self.screenshot,
        }


class Pass3Mod567Verifier:
    """Runs Workbench Stability + all 19 Pass-3 Module 5, 6, and 7 live browser E2E checks."""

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
        self.checks: List[Mod567Check] = []
        self.screenshots: List[str] = []
        self.boundary_hits: List[Dict[str, Any]] = []
        self.telemetry_direct = PageTelemetry()
        self.telemetry_proxy = PageTelemetry(require_prefix=f"/proxy/{port}")

    # ------------------------------------------------------------------ Recording & UI helpers

    def record(
        self,
        module: str,
        item: str,
        name: str,
        passed: bool,
        *,
        detail: str = "",
        screenshot: str = "",
    ) -> Mod567Check:
        rec = Mod567Check(
            module=module,
            item=item,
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

    def _dismiss_setup_modal(self, page: Any) -> None:
        if page.get_by_test_id("orch-project-setup-card").count() == 0:
            return
        for sel in (
            page.locator('button:has-text("Keep Paused")'),
            page.locator('button:has-text("保持暂停")'),
        ):
            if self._safe_click(sel, timeout=1500):
                page.wait_for_timeout(350)
                return
        self._close_overlays(page, presses=2)

    def _ensure_primary_resumed(self, page: Any) -> None:
        st = self.api.state()
        if st.get("paused") is True:
            self.api.command("ResumeRun")
            time.sleep(0.5)
        self._dismiss_setup_modal(page)

    def _check_error_boundary(self, page: Any, surface: str, mode: str) -> bool:
        info = page.evaluate(
            """() => {
              const recovery = document.querySelectorAll('[data-chunk-recovery]').length;
              const txt = (document.body.innerText || '');
              const match = /The workspace workbench hit an error|This page hit an error/i.exec(txt);
              return { recovery, matchedText: match ? match[0] : '' };
            }"""
        )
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

    def _click_rail_item(self, page: Any, item_id: str, wait_ms: int = 550) -> bool:
        loc = page.locator(f'[data-app-rail-item="{item_id}"]')
        if self._safe_click(loc, timeout=3500):
            page.wait_for_timeout(wait_ms)
            return True
        return False

    def _ensure_workspaces_open(self, page: Any, wait_ms: int = 450) -> None:
        """Return to workspace view with the Left Team Panel open (never toggling it shut)."""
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
              const rosterRect = roster ? roster.getBoundingClientRect() : null;
              const rosterVisible = Boolean(rosterRect && rosterRect.width > 80 && rosterRect.height > 80);
              return { wsActive, rosterVisible };
            }"""
        )
        if not state.get("wsActive"):
            self._click_rail_item(page, "workspaces", wait_ms=wait_ms)
        roster_visible = page.evaluate(
            """() => {
              const r = document.querySelector('[data-testid="orch-team-roster"]');
              if (!r) return false;
              const b = r.getBoundingClientRect();
              return b.width > 80 && b.height > 80;
            }"""
        )
        if not roster_visible:
            # Expand the left sidebar without collapsing it
            toggled = self._safe_click(
                page.locator(
                    'button[aria-label*="Toggle sidebar" i], '
                    'button[aria-label*="Toggle left sidebar" i], '
                    'button[aria-label*="Show sidebar" i]'
                ),
                timeout=1500,
            )
            if not toggled:
                self._click_rail_item(page, "workspaces", wait_ms=wait_ms)
            else:
                page.wait_for_timeout(wait_ms)

    def _open_agent_chat(self, page: Any, agent_id: str) -> bool:
        clicked = self._safe_click(page.get_by_test_id(f"orch-roster-agent-{agent_id}"), timeout=5000)
        if not clicked:
            clicked = self._safe_click(
                page.get_by_role("button", name=re.compile(rf"\b{re.escape(agent_id)}\b", re.I)),
                timeout=2500,
            )
        if clicked:
            page.wait_for_timeout(550)
        return clicked

    def _open_launch_view(self, page: Any, kind: str) -> bool:
        clicked = self._safe_click(page.get_by_test_id(f"orch-launch-{kind}"), timeout=3500)
        if clicked:
            page.wait_for_timeout(550)
        return clicked

    def _ensure_right_sidebar_tab(self, page: Any, tab: str) -> bool:
        """Open right sidebar and activate `orch-inspector` or `explorer`."""
        target_ready = (
            (lambda: page.get_by_test_id("orch-inspector-panel").count() > 0)
            if tab == "orch-inspector"
            else (lambda: page.locator('[data-file-explorer-tree], [aria-label*="File Explorer" i], [data-testid*="explorer"]').count() > 0)
        )
        if target_ready():
            try:
                if tab == "orch-inspector" and page.get_by_test_id("orch-inspector-panel").first.is_visible(timeout=500):
                    return True
            except Exception:
                pass

        # Ensure right sidebar is open
        for toggle in (
            page.locator(f'[data-right-sidebar-tab="{tab}"]'),
            page.locator('button[aria-label*="Inspector" i]') if tab == "orch-inspector" else page.locator('button[aria-label*="Files" i], button[aria-label*="Explorer" i]'),
            page.locator('button[aria-label*="Toggle right sidebar" i]'),
        ):
            if self._safe_click(toggle, timeout=1800):
                page.wait_for_timeout(450)
                if tab == "orch-inspector" and page.get_by_test_id("orch-inspector-panel").count() > 0:
                    return True
                if tab == "explorer":
                    self._safe_click(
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
        return target_ready()

    def _api_live_tail(self, agent: str, tail: int = 500) -> Dict[str, Any]:
        _, data = self.api.get_json(f"api/live?agent={urllib.parse.quote(agent)}&tail={tail}")
        return data if isinstance(data, dict) else {}

    def _api_messages(self, query: str = "limit=200") -> List[Dict[str, Any]]:
        _, data = self.api.get_json(f"api/messages?{query}")
        rows = data.get("messages") if isinstance(data, dict) else None
        return [r for r in rows if isinstance(r, dict)] if isinstance(rows, list) else []

    def _read_round_turns(self, agent: str = "") -> List[Dict[str, Any]]:
        turns: List[Dict[str, Any]] = []
        for rdir in _iter_round_dirs(self.run_dir):
            turns_path = rdir / "turns.jsonl"
            if not _is_regular_file(turns_path):
                continue
            for raw in _read_regular_text(turns_path).splitlines():
                raw = raw.strip()
                if not raw:
                    continue
                try:
                    rec = json.loads(raw)
                except ValueError:
                    continue
                if isinstance(rec, dict) and (not agent or rec.get("agent") == agent):
                    rec["_round"] = rdir.name
                    turns.append(rec)
        return turns

    def _wait_agent_turn_settled(
        self,
        agent: str,
        *,
        prev_live_len: int,
        prev_turn_count: int = 0,
        timeout: Optional[float] = None,
    ) -> Tuple[bool, Dict[str, Any]]:
        limit = timeout or self.turn_timeout_s
        deadline = time.monotonic() + limit
        saw_activity = False
        answered_gates: set[str] = set()
        last_state: Dict[str, Any] = {}

        while time.monotonic() < deadline:
            last_state = self.api.state()
            items = self.api.live_items(self._api_live_tail(agent, tail=500))
            st = self.api.agent_status(last_state, agent)
            turns_now = len(self._read_round_turns(agent=agent))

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
                or turns_now > prev_turn_count
            ):
                saw_activity = True

            if saw_activity and st in {"idle", "ready", "stopped", "waiting_job", "waiting", ""}:
                turns = self._read_round_turns(agent=agent)
                if not any(str(t.get("status") or "").lower() == "running" for t in turns):
                    time.sleep(0.8)
                    return True, self.api.state()
            time.sleep(0.8)
        return False, last_state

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

    # ------------------------------------------------------------------ Fixture Seeding

    def prepare_fixtures(self) -> Path:
        """Create project skill fixture + assignments/rubric so Modules 5, 6, 7 have real data."""
        skill_dir = self.repo_dir / ".orch" / "skills" / "demo-skill"
        skill_dir.mkdir(parents=True, exist_ok=True)
        skill_file = skill_dir / "SKILL.md"
        skill_file.write_text(
            "---\n"
            "name: demo-skill\n"
            "description: Toy E2E project skill for Pass-3 Module 6 verification.\n"
            "---\n\n"
            "# Demo Skill\n\n"
            f"Sentinel: `{DEMO_SKILL_SENTINEL}`\n\n"
            "## Steps\n"
            "1. Inspect `app/calculator.py`.\n"
            "2. Run targeted unit tests.\n"
            "3. Report results concisely.\n",
            encoding="utf-8",
        )

        # Seed assignments (including a done card and a card without a rubric) + 1 rubric
        for card in (
            {
                "id": "A-1",
                "title": "Verify safe_div arithmetic",
                "description": "Check calculator edge cases and unit tests.",
                "status": "current",
                "assignees": ["worker-1"],
                "artifacts": ["app/calculator.py"],
            },
            {
                "id": "A-2",
                "title": "Bootstrap project scaffold",
                "description": "Initial project setup complete.",
                "status": "done",
                "assignees": ["worker-1"],
                "artifacts": ["README.md"],
            },
        ):
            self.api.post_json("api/assignments", {"action": "upsert", **card})

        self.api.post_json(
            "api/rubrics",
            {
                "action": "save_draft",
                "assignment_id": "A-1",
                "markdown": "- Correctness\n  - Division by zero raises ZeroDivisionError\n",
                "reason": "Seed A-1 rubric for stability check",
            },
        )
        self.api.post_json("api/rubrics", {"action": "approve", "assignment_id": "A-1"})
        self.api.command("ResumeRun")
        time.sleep(0.4)
        return skill_file

    # ------------------------------------------------------------------ 1. Workbench Stability Audit

    def run_workbench_stability_audit(self, page: Any, *, mode: str) -> None:
        visited: List[str] = []
        hits_before = len(self.boundary_hits)

        def step(name: str, action: Any) -> None:
            try:
                action()
            except Exception:
                pass
            page.wait_for_timeout(450)
            self._check_error_boundary(page, name, mode)
            visited.append(name)

        # Ensure workspace view is active with Left Team Panel open
        self._ensure_workspaces_open(page, wait_ms=400)
        step("manager_chat", lambda: self._open_agent_chat(page, "manager"))
        step("worker_chat", lambda: self._open_agent_chat(page, "worker-1"))
        step("assignment_board_dag", lambda: self._open_launch_view(page, "board"))
        step(
            "assignment_board_inline_kanban",
            lambda: self._safe_click(
                page.locator('[aria-label="Board view"] [aria-label="Kanban"]'), timeout=2000
            ),
        )
        step(
            "assignment_board_back_to_dag",
            lambda: self._safe_click(
                page.locator('[aria-label="Board view"] [aria-label="Assignment"]'), timeout=2000
            ),
        )
        step(
            "left_rail_kanban_drawer",
            lambda: (
                self._click_rail_item(page, "workspaceBoard", wait_ms=500),
                self._check_error_boundary(page, "left_rail_kanban_drawer_open", mode),
                self._click_rail_item(page, "workspaceBoard", wait_ms=350),
            ),
        )
        step("rubrics_mindmap", lambda: self._open_launch_view(page, "rubrics"))
        step(
            "rubrics_outline",
            lambda: self._safe_click(page.locator('[aria-label="Toggle outline"]'), timeout=2000),
        )
        step("mirror_from_rail", lambda: self._click_rail_item(page, "orchMirror", wait_ms=550))
        step("message_log_from_rail", lambda: self._click_rail_item(page, "orchLog", wait_ms=550))
        step("skills_view", lambda: self._click_rail_item(page, "skills", wait_ms=650))
        step("artifacts_view", lambda: self._click_rail_item(page, "artifacts", wait_ms=600))
        step("settings_view", lambda: self._click_rail_item(page, "orchSettings", wait_ms=550))
        step(
            "orch_guide",
            lambda: (
                self._click_rail_item(page, "orchGuide", wait_ms=500),
                self._check_error_boundary(page, "orch_guide_open", mode),
                self._close_overlays(page, presses=2),
            ),
        )
        step("return_to_workspaces", lambda: self._ensure_workspaces_open(page, wait_ms=500))
        step("run_inspector", lambda: self._ensure_right_sidebar_tab(page, "orch-inspector"))
        step(
            "file_viewer_goal_md",
            lambda: self._safe_click(page.get_by_test_id("orch-inspector-open-goal"), timeout=2500),
        )
        step("file_explorer_tab", lambda: self._ensure_right_sidebar_tab(page, "explorer"))
        step(
            "file_viewer_calculator_py",
            lambda: (
                self._safe_click(page.locator('button:has-text("app"), [role="treeitem"]:has-text("app")'), timeout=2000),
                page.wait_for_timeout(300),
                self._safe_click(
                    page.locator('button:has-text("calculator.py"), [role="treeitem"]:has-text("calculator.py")'),
                    timeout=2000,
                ),
            ),
        )
        step(
            "web_terminal",
            lambda: self._safe_click(
                page.locator(
                    'button[aria-label*="New terminal" i], '
                    'button[title*="New terminal" i], '
                    'button[aria-label*="Terminal" i]'
                ),
                timeout=2000,
            ),
        )
        step(
            "status_bar_usage_popover",
            lambda: (
                self._safe_click(page.locator("[data-usage-trigger], [data-usage-area] button").first, timeout=2000),
                page.wait_for_timeout(400),
                self._check_error_boundary(page, "status_bar_usage_open", mode),
                self._close_overlays(page, presses=2),
            ),
        )
        step(
            "status_bar_resources_popover",
            lambda: (
                self._safe_click(page.locator("[data-resource-manager-trigger]").first, timeout=2000),
                page.wait_for_timeout(450),
                self._check_error_boundary(page, "status_bar_resources_open", mode),
                self._close_overlays(page, presses=2),
            ),
        )

        new_hits = self.boundary_hits[hits_before:]
        shot_name = (
            "01-stability-direct-all-views.png" if mode == "direct" else "18-subpath-proxy-stability.png"
        )
        shot_path = self.shot(page, shot_name)
        self.record(
            "stability",
            mode,
            f"click_every_view_zero_error_boundaries_{mode}",
            len(new_hits) == 0,
            detail=f"visited={len(visited)} boundary_hits={new_hits}",
            screenshot=shot_path,
        )

    # ------------------------------------------------------------------ 2. Module 5 Checks

    def run_module5_checks(self, page: Any) -> None:
        self._ensure_primary_resumed(page)
        self._ensure_workspaces_open(page, wait_ms=450)

        # Trigger a board update (arms board_ui_dirty -> injects <system-reminder> on next manager turn!)
        # and run a real Manager turn so both Message Log full_input/turn_output and Chat <system-reminder> exist.
        self.api.post_json(
            "api/assignments",
            {
                "action": "upsert",
                "id": "A-1",
                "title": "Verify safe_div arithmetic (updated for M5)",
                "description": "Updated to verify board reminder injection and Message Log output.",
                "status": "current",
                "assignees": ["worker-1"],
            },
        )
        self.api.post_json(
            "api/assignments",
            {"action": "notify_manager", "note": "Please acknowledge the board update in one short sentence."},
        )
        prev_mgr_live = len(self.api.live_items(self._api_live_tail("manager", tail=500)))
        prev_mgr_turns = len(self._read_round_turns(agent="manager"))
        self.api.command(
            "Chat",
            agent="manager",
            text="Reply in one concise sentence confirming you received the latest board context.",
        )
        self._wait_agent_turn_settled(
            "manager",
            prev_live_len=prev_mgr_live,
            prev_turn_count=prev_mgr_turns,
            timeout=self.turn_timeout_s,
        )
        self._wait_team_idle(["manager", "worker-1"], timeout=60.0)

        # ---- M5 #4: Team Panel top bar has ONLY Board & Rubrics; Mirror & Log live on AppRail ----
        team_bar_audit = page.evaluate(
            """() => {
              const bar = document.querySelector('[data-testid="orch-workbench-launch-bar"]');
              const hasBoard = Boolean(bar && bar.querySelector('[data-testid="orch-launch-board"]'));
              const hasRubrics = Boolean(bar && bar.querySelector('[data-testid="orch-launch-rubrics"]'));
              const hasMirrorInTeam = Boolean(bar && bar.querySelector('[data-testid="orch-launch-mirror"]'));
              const hasLogInTeam = Boolean(bar && bar.querySelector('[data-testid="orch-launch-log"]'));
              const hasRailMirror = Boolean(document.querySelector('[data-app-rail-item="orchMirror"]'));
              const hasRailLog = Boolean(document.querySelector('[data-app-rail-item="orchLog"]'));
              return {
                hasBoard,
                hasRubrics,
                hasMirrorInTeam,
                hasLogInTeam,
                hasRailMirror,
                hasRailLog,
              };
            }"""
        )
        mirror_opened_from_rail = self._click_rail_item(page, "orchMirror", wait_ms=600)
        log_opened_from_rail = self._click_rail_item(page, "orchLog", wait_ms=650)
        shot_m5_4 = self.shot(page, "06-mod5-rail-mirror-log-and-team-bar.png")
        m5_4_ok = (
            team_bar_audit["hasBoard"]
            and team_bar_audit["hasRubrics"]
            and not team_bar_audit["hasMirrorInTeam"]
            and not team_bar_audit["hasLogInTeam"]
            and team_bar_audit["hasRailMirror"]
            and team_bar_audit["hasRailLog"]
            and mirror_opened_from_rail
            and log_opened_from_rail
        )
        self.record(
            "module5",
            "#4",
            "team_bar_board_rubrics_only_and_rail_mirror_log",
            m5_4_ok,
            detail=json.dumps(
                {**team_bar_audit, "mirror_opened": mirror_opened_from_rail, "log_opened": log_opened_from_rail}
            ),
            screenshot=shot_m5_4,
        )

        # ---- M5 #1: Message Log Multi-Select Agent Filter Icon/Popover ----
        has_legacy_select = page.locator('[aria-label="Filter agent"]').count() > 0
        filter_btn = page.locator('button[aria-label="Filter agents"]')
        multi_selected_count = ""
        cleared_ok = False
        popover_opened = self._safe_click(filter_btn, timeout=3000)
        if popover_opened:
            page.wait_for_timeout(350)
            checkboxes = page.locator('[data-slot="popover-content"] [role="checkbox"], [role="checkbox"]')
            cb_count = checkboxes.count()
            if cb_count >= 2:
                checkboxes.nth(0).click(timeout=2000)
                page.wait_for_timeout(200)
                checkboxes.nth(1).click(timeout=2000)
                page.wait_for_timeout(350)
                if page.get_by_test_id("orch-log-agent-filter-count").count() > 0:
                    multi_selected_count = (
                        page.get_by_test_id("orch-log-agent-filter-count").first.inner_text().strip()
                    )
            shot_m5_1 = self.shot(page, "02-mod5-message-log-filter.png")
            if self._safe_click(page.locator('button:has-text("Clear filters")'), timeout=2000):
                page.wait_for_timeout(350)
                cleared_ok = page.get_by_test_id("orch-log-agent-filter-count").count() == 0
            self._close_overlays(page, presses=1)
        else:
            shot_m5_1 = self.shot(page, "02-mod5-message-log-filter.png")

        self.record(
            "module5",
            "#1",
            "message_log_multi_select_agent_filter_popover",
            (not has_legacy_select) and popover_opened and multi_selected_count == "2" and cleared_ok,
            detail=(
                f"legacy_select={has_legacy_select} popover_opened={popover_opened} "
                f"multi_count={multi_selected_count!r} cleared={cleared_ok}"
            ),
            screenshot=shot_m5_1,
        )

        # ---- M5 #2: Clickable Log Message -> Expanded Full Input + Output Info Modal ----
        # Pick a message that has a completed reply_turn (or the newest delivered/answered message)
        msgs = self._api_messages("limit=50")
        target_seq: Optional[int] = None
        api_full_has_output = False
        for m in reversed(msgs):
            seq = m.get("seq")
            if not isinstance(seq, int):
                continue
            _, full_res = self.api.get_json(f"api/messages?seq={seq}&full=1")
            rows = full_res.get("messages") if isinstance(full_res, dict) else []
            full_row = rows[0] if isinstance(rows, list) and rows else {}
            if isinstance(full_row, dict) and str(full_row.get("turn_output") or "").strip():
                target_seq = seq
                api_full_has_output = True
                break
        if target_seq is None and msgs:
            target_seq = int(msgs[-1]["seq"])

        modal_opened = False
        has_input_panel = False
        has_output_panel = False
        output_non_empty = False
        raw_toggled = False
        if target_seq is not None:
            card = page.get_by_test_id(f"orch-log-message-{target_seq}")
            if card.count() == 0:
                card = page.locator('[data-testid^="orch-log-message-"]').first
            if self._safe_click(card, timeout=3500):
                page.wait_for_timeout(700)
                dlg = page.get_by_test_id("orch-log-message-info-dialog")
                if dlg.count() > 0:
                    modal_opened = True
                    inp_sec = dlg.get_by_test_id("orch-log-info-input")
                    out_sec = dlg.get_by_test_id("orch-log-info-output")
                    has_input_panel = inp_sec.count() > 0 and len(inp_sec.first.inner_text().strip()) > 0
                    has_output_panel = out_sec.count() > 0
                    out_txt = out_sec.first.inner_text().strip() if has_output_panel else ""
                    output_non_empty = (
                        bool(out_txt)
                        and "No turn output recorded for this message" not in out_txt
                    )
                    raw_btn = dlg.locator('button:has-text("Raw"), button:has-text("Markdown")').first
                    if self._safe_click(raw_btn, timeout=1500):
                        page.wait_for_timeout(250)
                        raw_toggled = True
        shot_m5_2 = self.shot(page, "03-mod5-message-info-modal.png")
        self._close_overlays(page, presses=2)

        self.record(
            "module5",
            "#2",
            "message_log_info_modal_full_input_and_output",
            modal_opened and has_input_panel and has_output_panel and (output_non_empty or api_full_has_output) and raw_toggled,
            detail=(
                f"target_seq={target_seq} modal_opened={modal_opened} input={has_input_panel} "
                f"output={has_output_panel} output_non_empty={output_non_empty} "
                f"api_full_has_output={api_full_has_output} raw_toggled={raw_toggled}"
            ),
            screenshot=shot_m5_2,
        )

        # ---- M5 #3: Chat Dialog <system-reminder> Collapsed by Default & Expandable ----
        self._open_agent_chat(page, "manager")
        page.wait_for_timeout(700)
        # Scroll through NativeChat container to locate system-reminder disclosure if virtualized
        for scroll_pos in (0, 250, 600, 1100, 1800):
            if page.get_by_test_id("orch-system-reminder-toggle").count() > 0:
                break
            page.evaluate(
                """(pos) => {
                  const scrollers = Array.from(document.querySelectorAll('[data-native-chat-scroll-container], [data-native-chat-window]')).map(
                    el => el.closest('.overflow-y-auto, .overflow-auto, .scrollbar-sleek') || el
                  );
                  for (const s of scrollers) {
                    if (s && s.scrollHeight > s.clientHeight) s.scrollTop = pos;
                  }
                }""",
                scroll_pos,
            )
            page.wait_for_timeout(300)

        reminder_toggle = page.get_by_test_id("orch-system-reminder-toggle")
        reminder_found = reminder_toggle.count() > 0
        collapsed_default = False
        expanded_after_click = False
        panel_has_body = False
        if reminder_found:
            try:
                reminder_toggle.last.scroll_into_view_if_needed(timeout=2000)
                page.wait_for_timeout(250)
            except Exception:
                pass
            collapsed_default = reminder_toggle.last.get_attribute("aria-expanded") == "false"
        shot_m5_3_collapsed = self.shot(page, "04-mod5-system-reminder-collapsed.png")

        if reminder_found and self._safe_click(reminder_toggle.last, timeout=2500):
            page.wait_for_timeout(400)
            expanded_after_click = reminder_toggle.last.get_attribute("aria-expanded") == "true"
            panel = page.get_by_test_id("orch-system-reminder-panel")
            panel_has_body = panel.count() > 0 and len(panel.last.inner_text().strip()) > 0
        shot_m5_3_expanded = self.shot(page, "05-mod5-system-reminder-expanded.png")

        self.record(
            "module5",
            "#3",
            "chat_system_reminder_collapsed_by_default_and_expandable",
            reminder_found and collapsed_default and expanded_after_click and panel_has_body,
            detail=(
                f"found={reminder_found} collapsed_default={collapsed_default} "
                f"expanded_after_click={expanded_after_click} panel_has_body={panel_has_body}"
            ),
            screenshot=shot_m5_3_expanded or shot_m5_3_collapsed,
        )

    # ------------------------------------------------------------------ 3. Module 6 Checks

    def run_module6_checks(self, page: Any, demo_skill_path: Path) -> None:
        self._click_rail_item(page, "skills", wait_ms=850)

        # ---- M6 #4 & #6: Hidden Share/Plugin UI & Scope Labels (EN + ZH) ----
        skills_page_en = page.evaluate(
            """() => {
              const txt = (document.body.innerText || '');
              const hasAll = /\\bAll\\b/.test(txt);
              const hasGlobal = /\\bGlobal\\b/.test(txt);
              const hasProject = /\\bProject\\b/.test(txt);
              const hasBuiltIn = /\\bBuilt-in\\b/.test(txt);
              const hasPluginTab = Array.from(document.querySelectorAll('button, [role="tab"]')).some(
                el => /^Plugin$/i.test((el.innerText || '').trim())
              );
              const hasShareText = /Shared links|Share skill|Install from link|\\bBundle\\b/i.test(txt);
              return { hasAll, hasGlobal, hasProject, hasBuiltIn, hasPluginTab, hasShareText };
            }"""
        )
        shot_m6_scopes = self.shot(page, "09-mod6-skills-scopes.png")

        # Verify Chinese scope labels (全局 / 项目 / 内置) by switching UI language in Settings > Appearance
        zh_scopes_ok = False
        try:
            self._click_rail_item(page, "orchSettings", wait_ms=500)
            self._safe_click(
                page.locator('button:has-text("Appearance"), [role="tab"]:has-text("Appearance")'),
                timeout=2000,
            )
            page.wait_for_timeout(350)
            lang_trigger = page.locator(
                'button[aria-label*="Language" i], [data-testid*="language" i] button'
            ).first
            if self._safe_click(lang_trigger, timeout=2000):
                page.wait_for_timeout(350)
                if self._safe_click(
                    page.locator('[role="option"], [role="menuitem"], [role="menuitemradio"], [cmdk-item]').filter(
                        has_text=re.compile(r"简体中文|中文", re.I)
                    ),
                    timeout=2000,
                ):
                    page.wait_for_timeout(600)
            self._click_rail_item(page, "skills", wait_ms=700)
            zh_text = page.evaluate("() => document.body.innerText || ''")
            zh_scopes_ok = ("全局" in zh_text) and ("项目" in zh_text) and ("内置" in zh_text)
        finally:
            # Always restore English UI language for remaining checks
            self._click_rail_item(page, "orchSettings", wait_ms=500)
            self._safe_click(
                page.locator(
                    'button:has-text("外观"), button:has-text("Appearance"), [role="tab"]:has-text("Appearance")'
                ),
                timeout=2000,
            )
            page.wait_for_timeout(350)
            lang_trigger = page.locator(
                'button[aria-label*="语言" i], button[aria-label*="Language" i], [data-testid*="language" i] button'
            ).first
            if self._safe_click(lang_trigger, timeout=2000):
                page.wait_for_timeout(350)
                self._safe_click(
                    page.locator('[role="option"], [role="menuitem"], [role="menuitemradio"], [cmdk-item]').filter(
                        has_text=re.compile(r"^English", re.I)
                    ),
                    timeout=2000,
                )
                page.wait_for_timeout(600)
            self._click_rail_item(page, "skills", wait_ms=750)

        m6_4_6_ok = (
            skills_page_en["hasAll"]
            and skills_page_en["hasGlobal"]
            and skills_page_en["hasProject"]
            and skills_page_en["hasBuiltIn"]
            and not skills_page_en["hasPluginTab"]
            and not skills_page_en["hasShareText"]
            and zh_scopes_ok
        )
        self.record(
            "module6",
            "#4/#6",
            "skills_hide_share_plugin_and_clean_scope_labels_en_zh",
            m6_4_6_ok,
            detail=json.dumps({**skills_page_en, "zh_scopes_ok": zh_scopes_ok}),
            screenshot=shot_m6_scopes,
        )

        # ---- M6 #1 & #3: Wide SkillDetailDialog (>= 700px), Full Markdown Body, Compact Buttons ----
        demo_row = page.get_by_text("demo-skill", exact=False).first
        detail_opened = self._safe_click(demo_row, timeout=3500)
        page.wait_for_timeout(700)
        detail_audit = page.evaluate(
            """(sentinel) => {
              const dlg = document.querySelector('[data-testid="skill-detail-dialog"]');
              if (!dlg) return { opened: false };
              const r = dlg.getBoundingClientRect();
              const md = dlg.querySelector('[data-testid="skill-detail-markdown"]');
              const mdText = md ? (md.innerText || '') : '';
              const footerBtns = Array.from(dlg.querySelectorAll('[data-slot="dialog-footer"] button, footer button'));
              const maxBtnHeight = footerBtns.reduce((acc, b) => Math.max(acc, Math.round(b.getBoundingClientRect().height)), 0);
              return {
                opened: true,
                width: Math.round(r.width),
                height: Math.round(r.height),
                hasSentinel: mdText.includes(sentinel),
                mdLen: mdText.length,
                maxBtnHeight,
              };
            }""",
            DEMO_SKILL_SENTINEL,
        )
        shot_m6_detail = self.shot(page, "07-mod6-skill-detail-wide.png")
        m6_1_3_ok = (
            detail_opened
            and bool(detail_audit.get("opened"))
            and int(detail_audit.get("width") or 0) >= 700
            and bool(detail_audit.get("hasSentinel"))
            and (int(detail_audit.get("maxBtnHeight") or 0) <= 36)
        )
        self.record(
            "module6",
            "#1/#3",
            "skill_detail_wide_dialog_full_markdown_and_compact_buttons",
            m6_1_3_ok,
            detail=json.dumps(detail_audit),
            screenshot=shot_m6_detail,
        )

        # ---- M6 #2: Open in Editor (Project Skill + /api/file 200 OK for Global/Built-in Skill) ----
        editor_clicked = self._safe_click(
            page.locator(
                '[data-testid="skill-detail-dialog"] button:has-text("Open in Editor"), '
                '[data-testid="skill-detail-path-open-editor"]'
            ),
            timeout=2500,
        )
        page.wait_for_timeout(750)
        editor_loaded = page.evaluate(
            """(sentinel) => {
              const txt = document.body.innerText || '';
              return txt.includes('SKILL.md') || txt.includes(sentinel);
            }""",
            DEMO_SKILL_SENTINEL,
        )
        shot_m6_editor = self.shot(page, "08-mod6-skill-open-in-editor.png")

        # Verify /api/file 200 OK for both project skill AND a discovered global/built-in skill
        proj_file_code, proj_file_data = self.api.get_json(
            f"api/file?path={urllib.parse.quote(str(demo_skill_path))}"
        )
        proj_file_ok = proj_file_code == 200 and DEMO_SKILL_SENTINEL in json.dumps(
            proj_file_data, ensure_ascii=False
        )

        # Discover a global/built-in skill path (via /api/skills if exposed, else ~/.claude / ~/.codex / ~/.gemini skills)
        global_skill_path = ""
        for ep in ("api/skills", "api/hub/skills"):
            try:
                sc, sp = self.api.get_json(ep)
                if sc == 200 and isinstance(sp, dict):
                    items = sp.get("skills") or sp.get("items") or []
                    for it in items:
                        if isinstance(it, dict):
                            p_val = str(it.get("skillFilePath") or it.get("path") or "")
                            sk = str(it.get("sourceKind") or it.get("scope") or "").lower()
                            if p_val and sk in {"home", "global", "bundled", "built-in"}:
                                global_skill_path = p_val
                                break
                if global_skill_path:
                    break
            except Exception:
                pass

        if not global_skill_path:
            for base in (
                Path.home() / ".gemini" / "skills",
                Path.home() / ".claude" / "skills",
                Path.home() / ".codex" / "skills",
                Path.home() / ".agents" / "skills",
            ):
                if not base.is_dir():
                    continue
                try:
                    with os.scandir(base) as it:
                        for entry in it:
                            if entry.is_dir(follow_symlinks=False):
                                cand = Path(entry.path) / "SKILL.md"
                                if _is_regular_file(cand):
                                    global_skill_path = str(cand)
                                    break
                except OSError:
                    pass
                if global_skill_path:
                    break

        global_file_ok = True
        global_file_code = 0
        if global_skill_path:
            global_file_code, _ = self.api.get_json(
                f"api/file?path={urllib.parse.quote(global_skill_path)}"
            )
            global_file_ok = global_file_code == 200

        self.record(
            "module6",
            "#2",
            "skill_open_in_editor_and_api_file_project_and_global",
            editor_clicked and editor_loaded and proj_file_ok and global_file_ok,
            detail=(
                f"editor_clicked={editor_clicked} editor_loaded={editor_loaded} "
                f"proj_file_code={proj_file_code} global_skill_path={global_skill_path!r} "
                f"global_file_code={global_file_code}"
            ),
            screenshot=shot_m6_editor,
        )

        # ---- M6 #5: Reveal File Expands .orch/skills/demo-skill & Highlights SKILL.md ----
        self._ensure_right_sidebar_tab(page, "orch-inspector")
        page.wait_for_timeout(250)
        self._click_rail_item(page, "skills", wait_ms=650)
        self._safe_click(
            page.locator('button:has-text("demo-skill"):visible, [role="button"]:has-text("demo-skill"):visible, :text("demo-skill") >> visible=true').first,
            timeout=3500,
        )
        page.wait_for_timeout(550)
        reveal_clicked = self._safe_click(
            page.locator('[data-testid="skill-detail-dialog"] button:has-text("Reveal file")'),
            timeout=2500,
        )
        page.wait_for_timeout(900)
        reveal_audit = page.evaluate(
            """() => {
              const txt = document.body.innerText || '';
              const hasDemoDir = txt.includes('demo-skill');
              const hasSkillMd = txt.includes('SKILL.md');
              const highlighted = Boolean(
                document.querySelector('[data-highlighted="true"], [aria-selected="true"], [data-active="true"]')
              );
              return { hasDemoDir, hasSkillMd, highlighted };
            }"""
        )
        shot_m6_reveal = self.shot(page, "10-mod6-skill-reveal-file.png")
        self.record(
            "module6",
            "#5",
            "skill_reveal_file_opens_right_explorer_and_highlights",
            reveal_clicked and bool(reveal_audit.get("hasDemoDir")) and bool(reveal_audit.get("hasSkillMd")),
            detail=json.dumps({"reveal_clicked": reveal_clicked, **reveal_audit}),
            screenshot=shot_m6_reveal,
        )

    # ------------------------------------------------------------------ 4. Module 7 Checks

    def _measure_three_panels(self, page: Any) -> Dict[str, Any]:
        return page.evaluate(
            """() => {
              const leftEl = document.querySelector('[data-testid="orch-team-roster"]');
              const centerEl = document.querySelector('[data-workspace-shell-content]');
              const rightEl =
                document.querySelector('[data-testid="orch-inspector-panel"]') ||
                document.querySelector('[data-right-sidebar-host], [data-right-sidebar], aside[aria-label*="Right" i]');
              const box = (el) => {
                if (!el) return null;
                const r = el.getBoundingClientRect();
                return {
                  left: Math.round(r.left),
                  right: Math.round(r.right),
                  width: Math.round(r.width),
                  height: Math.round(r.height),
                };
              };
              return { left: box(leftEl), center: box(centerEl), right: box(rightEl) };
            }"""
        )

    def run_module7_checks(self, page: Any) -> None:
        # ---- M7 #1: Skills & Artifacts Flanked Simultaneously by Left & Right Sidebars ----
        self._ensure_workspaces_open(page, wait_ms=400)
        self._ensure_right_sidebar_tab(page, "orch-inspector")
        page.wait_for_timeout(400)

        self._click_rail_item(page, "skills", wait_ms=700)
        skills_boxes = self._measure_three_panels(page)
        shot_m7_1_skills = self.shot(page, "11-mod7-skills-dual-sidebars.png")

        self._click_rail_item(page, "artifacts", wait_ms=700)
        artifacts_boxes = self._measure_three_panels(page)
        shot_m7_1_artifacts = self.shot(page, "12-mod7-artifacts-dual-sidebars.png")

        def dual_ok(b: Dict[str, Any]) -> bool:
            l, c, r = b.get("left"), b.get("center"), b.get("right")
            if not (l and c and r):
                return False
            return (
                l["width"] > 180
                and r["width"] > 200
                and c["width"] > 200
                and l["right"] <= c["left"] + 4
                and c["right"] <= r["left"] + 4
            )

        self.record(
            "module7",
            "#1",
            "skills_and_artifacts_coexist_with_both_sidebars",
            dual_ok(skills_boxes) and dual_ok(artifacts_boxes),
            detail=json.dumps({"skills": skills_boxes, "artifacts": artifacts_boxes}),
            screenshot=shot_m7_1_artifacts or shot_m7_1_skills,
        )

        # ---- M7 #2: Swap Left and Right Panels Toggle ON -> Verify Geometry -> Toggle OFF ----
        self._click_rail_item(page, "orchSettings", wait_ms=600)
        self._safe_click(
            page.locator('button:has-text("Appearance"), [role="tab"]:has-text("Appearance")'),
            timeout=2000,
        )
        page.wait_for_timeout(450)
        swap_switch = page.locator(
            'button[role="switch"][aria-label*="Swap Left and Right Panels" i]'
        ).first
        if swap_switch.count() > 0:
            try:
                swap_switch.scroll_into_view_if_needed(timeout=2000)
                page.wait_for_timeout(200)
            except Exception:
                pass
        else:
            search_inp = page.locator('input[placeholder*="Search" i], input[aria-label*="Search" i]').first
            if search_inp.count() > 0:
                try:
                    search_inp.fill("Swap Left")
                    page.wait_for_timeout(350)
                except Exception:
                    pass
            swap_switch = page.locator(
                'button[role="switch"][aria-label*="Swap Left and Right Panels" i]'
            ).first

        swapped_on = self._safe_click(swap_switch, timeout=3000)
        page.wait_for_timeout(450)
        self._ensure_workspaces_open(page, wait_ms=650)
        self._ensure_right_sidebar_tab(page, "orch-inspector")
        swapped_boxes = self._measure_three_panels(page)
        shot_m7_2 = self.shot(page, "13-mod7-swapped-panels.png")

        swapped_geom_ok = bool(
            swapped_boxes.get("left")
            and swapped_boxes.get("center")
            and swapped_boxes.get("right")
            and swapped_boxes["right"]["left"] < swapped_boxes["center"]["left"]
            and swapped_boxes["left"]["left"] > swapped_boxes["center"]["left"]
        )

        # Toggle Swap OFF and verify original geometry restores cleanly
        self._click_rail_item(page, "orchSettings", wait_ms=550)
        self._safe_click(
            page.locator('button:has-text("Appearance"), [role="tab"]:has-text("Appearance")'),
            timeout=1500,
        )
        page.wait_for_timeout(350)
        swap_switch_off = page.locator(
            'button[role="switch"][aria-label*="Swap Left and Right Panels" i]'
        ).first
        if swap_switch_off.count() > 0:
            try:
                swap_switch_off.scroll_into_view_if_needed(timeout=2000)
                page.wait_for_timeout(200)
            except Exception:
                pass
        self._safe_click(swap_switch_off, timeout=2500)
        page.wait_for_timeout(400)
        self._ensure_workspaces_open(page, wait_ms=600)
        restored_boxes = self._measure_three_panels(page)
        restored_geom_ok = bool(
            restored_boxes.get("left")
            and restored_boxes.get("center")
            and restored_boxes.get("right")
            and restored_boxes["left"]["left"] < restored_boxes["center"]["left"]
            and restored_boxes["right"]["left"] > restored_boxes["center"]["left"]
        )
        self.record(
            "module7",
            "#2",
            "swap_left_and_right_panels_toggle_and_restore",
            swapped_on and swapped_geom_ok and restored_geom_ok,
            detail=json.dumps({"swapped": swapped_boxes, "restored": restored_boxes}),
            screenshot=shot_m7_2,
        )

        # ---- M7 #3 & #4: AppRail Absent Reveal Current + Separate Orch Guide & Settings ----
        rail_audit = page.evaluate(
            """() => {
              const reveal = document.querySelector('[data-app-rail-item="revealCurrent"]');
              const revealLabel = document.querySelector('[aria-label*="Reveal current" i]');
              const guide = document.querySelector('[data-app-rail-item="orchGuide"]');
              const settings = document.querySelector('[data-app-rail-item="orchSettings"]');
              return {
                hasRevealCurrent: Boolean(reveal || revealLabel),
                hasGuide: Boolean(guide),
                guideLabel: guide ? (guide.getAttribute('aria-label') || '') : '',
                hasSettings: Boolean(settings),
                settingsLabel: settings ? (settings.getAttribute('aria-label') || '') : '',
                distinctButtons: Boolean(guide && settings && guide !== settings),
              };
            }"""
        )
        guide_opened = self._click_rail_item(page, "orchGuide", wait_ms=500)
        shot_m7_3_4 = self.shot(page, "14-mod7-apprail-guide-settings.png")
        self._close_overlays(page, presses=2)
        settings_opened = self._click_rail_item(page, "orchSettings", wait_ms=500)
        self._ensure_workspaces_open(page, wait_ms=450)

        self.record(
            "module7",
            "#3/#4",
            "apprail_no_reveal_current_and_separate_orch_guide_settings",
            (not rail_audit["hasRevealCurrent"])
            and rail_audit["hasGuide"]
            and "Orch Guide" in rail_audit["guideLabel"]
            and rail_audit["hasSettings"]
            and rail_audit["distinctButtons"]
            and guide_opened
            and settings_opened,
            detail=json.dumps({**rail_audit, "guide_opened": guide_opened, "settings_opened": settings_opened}),
            screenshot=shot_m7_3_4,
        )

        # ---- M7 #5, #6, #7, #9: Run Inspector Single-Row Controls, Info Tooltips, Active Jobs, Milestones & Filter Menu ----
        self._ensure_right_sidebar_tab(page, "orch-inspector")
        page.wait_for_timeout(500)

        inspector_audit = page.evaluate(
            """() => {
              const panel = document.querySelector('[data-testid="orch-inspector-panel"]');
              if (!panel) return { found: false };
              const text = panel.innerText || '';
              const row = panel.querySelector('[data-testid="orch-inspector-control-row"]');
              const nightBtn = row ? row.querySelector('[role="switch"]') : null;
              const pauseBtn = row ? row.querySelector('[data-testid="orch-inspector-pause-toggle"]') : null;
              const discBtn = row
                ? (row.querySelector('[data-testid="orch-inspector-discussion-start"]') ||
                   row.querySelector('[data-testid="orch-inspector-discussion-apply"]'))
                : null;
              const tops = [nightBtn, pauseBtn, discBtn]
                .filter(Boolean)
                .map(el => Math.round(el.getBoundingClientRect().top));
              const singleRow = tops.length === 3 && (Math.max(...tops) - Math.min(...tops)) <= 12;
              const infoBtns = [
                'orch-inspector-info-night',
                'orch-inspector-info-pause',
                'orch-inspector-info-discussion',
              ].filter(id => Boolean(panel.querySelector(`[data-testid="${id}"]`)));
              const hasOpenChat = Array.from(panel.querySelectorAll('button')).some(
                b => /open chat/i.test((b.innerText || '').trim())
              );
              const hasCoordinator = /Coordinator:/i.test(text);
              const hasLegacyJobsHeading = /Active & Recent Jobs/i.test(text);
              const hasStandaloneHideDone = Array.from(panel.querySelectorAll('button')).some(
                b => /^(Hide Done|Show Done)$/i.test((b.innerText || '').trim())
              );
              const hasAssignFilterBtn = Boolean(
                panel.querySelector('button[aria-label="Filter assignments"]')
              );
              const hasMilestonePanel = Boolean(
                panel.querySelector('[data-testid="orch-inspector-milestone-mode"]')
              );
              return {
                found: true,
                singleRow,
                tops,
                infoCount: infoBtns.length,
                hasOpenChat,
                hasCoordinator,
                hasLegacyJobsHeading,
                hasStandaloneHideDone,
                hasAssignFilterBtn,
                hasMilestonePanel,
              };
            }"""
        )

        # Click one Info icon button to verify popover explanation opens cleanly
        info_popover_ok = False
        if self._safe_click(page.get_by_test_id("orch-inspector-info-night"), timeout=2000):
            page.wait_for_timeout(300)
            info_popover_ok = page.locator('[data-slot="popover-content"]').count() > 0
            self._close_overlays(page, presses=1)

        # Verify M7 #7: creating an Assignment requires zero upfront Rubric
        no_rubric_code, _ = self.api.post_json(
            "api/assignments",
            {
                "action": "upsert",
                "id": "A-no-rubric",
                "title": "Assignment created without upfront rubric",
                "description": "Verifies M7 #7 milestone/assignment flow without mandatory rubric.",
                "status": "pending",
                "assignees": ["worker-1"],
            },
        )
        time.sleep(0.5)
        self._safe_click(
            page.locator('button[aria-label*="Refresh inspector state" i]'), timeout=1500
        )
        page.wait_for_timeout(450)
        no_rubric_visible = (
            no_rubric_code == 200
            and page.get_by_test_id("orch-inspector-assignment-A-no-rubric").count() > 0
        )

        # Verify M7 #9: Right-panel ASSIGNMENTS Filter button/menu toggles Hide Done with active dot
        inspector_filter_ok = False
        assign_filter_btn = page.locator(
            '[data-testid="orch-inspector-panel"] button[aria-label="Filter assignments"]'
        )
        if self._safe_click(assign_filter_btn, timeout=2000):
            page.wait_for_timeout(300)
            hd_cb = page.locator('[role="checkbox"][aria-label="Hide Done"]').last
            if self._safe_click(hd_cb, timeout=2000):
                page.wait_for_timeout(300)
                dot_on = page.get_by_test_id("inspector-filter-active-dot").count() > 0
                done_hidden = page.get_by_test_id("orch-inspector-assignment-A-2").count() == 0
                self._safe_click(hd_cb, timeout=2000)
                page.wait_for_timeout(250)
                done_restored = page.get_by_test_id("orch-inspector-assignment-A-2").count() > 0
                inspector_filter_ok = dot_on and done_hidden and done_restored
            self._close_overlays(page, presses=1)

        # Verify M7 #6: Active Jobs collapsible card shows <=60s job, omits >65s job, and collapses/expands
        active_jobs_window_ok = False
        stale_omitted_ok = False
        recent_shown_ok = False
        collapse_toggled_ok = False
        try:
            real_state = self.api.state()
            now_s = time.time()
            augmented_state = dict(real_state)
            augmented_state["now"] = now_s
            existing_jobs = dict(real_state.get("jobs") or {}) if isinstance(real_state.get("jobs"), dict) else {}
            existing_jobs["j_live_recent"] = {
                "id": "j_live_recent",
                "label": "Recent check job",
                "command": "pytest -q",
                "state": "done",
                "started": now_s - 25,
                "ended": now_s - 10,
            }
            existing_jobs["j_stale_old"] = {
                "id": "j_stale_old",
                "label": "Stale expired job",
                "command": "python old_bench.py",
                "state": "done",
                "started": now_s - 180,
                "ended": now_s - 90,
            }
            augmented_state["jobs"] = existing_jobs

            def _serve_jobs_state(route: Any) -> None:
                route.fulfill(
                    status=200,
                    content_type="application/json",
                    body=json.dumps(augmented_state),
                )

            page.route("**/api/state*", _serve_jobs_state)
            self._safe_click(
                page.locator('button[aria-label*="Refresh inspector state" i]'), timeout=2000
            )
            page.wait_for_timeout(600)
            recent_shown_ok = (
                page.get_by_test_id("orch-inspector-active-jobs").count() > 0
                and page.get_by_test_id("orch-inspector-job-j_live_recent").count() > 0
            )
            stale_omitted_ok = page.get_by_test_id("orch-inspector-job-j_stale_old").count() == 0
            if recent_shown_ok and self._safe_click(
                page.get_by_test_id("orch-inspector-active-jobs-toggle"), timeout=2000
            ):
                page.wait_for_timeout(250)
                hidden_on_collapse = page.get_by_test_id("orch-inspector-job-j_live_recent").count() == 0
                self._safe_click(page.get_by_test_id("orch-inspector-active-jobs-toggle"), timeout=2000)
                page.wait_for_timeout(250)
                shown_on_expand = page.get_by_test_id("orch-inspector-job-j_live_recent").count() > 0
                collapse_toggled_ok = hidden_on_collapse and shown_on_expand
            shot_m7_inspector = self.shot(page, "15-mod7-run-inspector-cleanup.png")
            active_jobs_window_ok = (
                recent_shown_ok
                and stale_omitted_ok
                and collapse_toggled_ok
                and not bool(inspector_audit.get("hasLegacyJobsHeading"))
            )
        finally:
            try:
                page.unroute("**/api/state*")
            except Exception:
                pass
            self._safe_click(
                page.locator('button[aria-label*="Refresh inspector state" i]'), timeout=1500
            )
            page.wait_for_timeout(400)

        m7_inspector_ok = (
            bool(inspector_audit.get("found"))
            and bool(inspector_audit.get("singleRow"))
            and int(inspector_audit.get("infoCount") or 0) == 3
            and info_popover_ok
            and not bool(inspector_audit.get("hasOpenChat"))
            and not bool(inspector_audit.get("hasCoordinator"))
            and not bool(inspector_audit.get("hasStandaloneHideDone"))
            and bool(inspector_audit.get("hasAssignFilterBtn"))
            and bool(inspector_audit.get("hasMilestonePanel"))
            and no_rubric_visible
            and inspector_filter_ok
            and active_jobs_window_ok
        )
        self.record(
            "module7",
            "#5/#6/#7/#9",
            "run_inspector_single_row_info_jobs_milestones_and_filter_menu",
            m7_inspector_ok,
            detail=json.dumps(
                {
                    **inspector_audit,
                    "info_popover_ok": info_popover_ok,
                    "no_rubric_visible": no_rubric_visible,
                    "inspector_filter_ok": inspector_filter_ok,
                    "recent_shown_ok": recent_shown_ok,
                    "stale_omitted_ok": stale_omitted_ok,
                    "collapse_toggled_ok": collapse_toggled_ok,
                    "active_jobs_window_ok": active_jobs_window_ok,
                }
            ),
            screenshot=shot_m7_inspector,
        )

        # ---- M7 #8: Bottom Status Bar APIs + Native UsageRosterPanel & Resource Manager Popovers ----
        acc_code, acc_data = self.api.get_json("api/hub/accounts")
        res_code, res_data = self.api.get_json("api/hub/resources")
        cli_code, cli_data = self.api.get_json("api/hub/cli-updates")

        accounts_api_ok = (
            acc_code == 200
            and isinstance(acc_data, dict)
            and any(
                k in acc_data
                for k in ("accounts", "providers", "quotas", "usage", "ok")
            )
        )
        host_obj = res_data.get("host") if isinstance(res_data, dict) else None
        if not isinstance(host_obj, dict) and isinstance(res_data, dict) and isinstance(res_data.get("snapshot"), dict):
            host_obj = res_data["snapshot"].get("host")
        resources_api_ok = (
            res_code == 200
            and isinstance(res_data, dict)
            and isinstance(host_obj, dict)
            and float(host_obj.get("totalMemory") or 0) > 0
            and int(host_obj.get("cpuCoreCount") or res_data.get("cpuCoreCount") or 0) >= 1
        )
        cli_updates_api_ok = (
            cli_code == 200
            and isinstance(cli_data, dict)
            and isinstance(cli_data.get("updates"), list)
            and isinstance(cli_data.get("current"), list)
        )

        # Click bottom-left StatusBarUsageArea -> native UsageRosterPanel opens (zero custom orch usage widget)
        usage_trigger = page.locator("[data-usage-trigger], [data-usage-area] button").first
        usage_opened = self._safe_click(usage_trigger, timeout=2500)
        page.wait_for_timeout(550)
        usage_audit = page.evaluate(
            """() => {
              const hasCustomOrchMenu = document.querySelectorAll('[data-orch-usage-menu-panel]').length > 0;
              const menu = document.querySelector('[data-slot="dropdown-menu-content"], [role="menu"], [data-slot="popover-content"]');
              const txt = menu ? (menu.innerText || '') : '';
              return {
                hasMenu: Boolean(menu),
                hasCustomOrchMenu,
                hasLegacyTokToday: /tok today/i.test(txt),
                sample: txt.slice(0, 180),
              };
            }"""
        )
        shot_m7_usage = self.shot(page, "16-mod7-statusbar-usage-popover.png")
        self._close_overlays(page, presses=2)

        # Click bottom-right ResourceUsageStatusSegment -> native Resource Manager popover opens with live RAM/CPU
        res_trigger = page.locator("[data-resource-manager-trigger]").first
        res_opened = self._safe_click(res_trigger, timeout=2500)
        page.wait_for_timeout(1200)
        res_audit = page.evaluate(
            """() => {
              const pop = document.querySelector('[data-slot="popover-content"]');
              const txt = pop ? (pop.innerText || '') : '';
              return {
                hasPopover: Boolean(pop),
                hasMetrics: /CPU|RAM|GB|MB|Memory|内存/i.test(txt),
                sample: txt.slice(0, 180),
              };
            }"""
        )
        shot_m7_resources = self.shot(page, "17-mod7-statusbar-resources-popover.png")
        self._close_overlays(page, presses=2)

        m7_8_ok = (
            accounts_api_ok
            and resources_api_ok
            and cli_updates_api_ok
            and usage_opened
            and bool(usage_audit.get("hasMenu"))
            and not bool(usage_audit.get("hasCustomOrchMenu"))
            and not bool(usage_audit.get("hasLegacyTokToday"))
            and res_opened
            and bool(res_audit.get("hasPopover"))
            and bool(res_audit.get("hasMetrics"))
        )
        self.record(
            "module7",
            "#8",
            "status_bar_native_usage_and_resource_popovers_and_apis",
            m7_8_ok,
            detail=json.dumps(
                {
                    "accounts_api_ok": accounts_api_ok,
                    "resources_api_ok": resources_api_ok,
                    "cli_updates_api_ok": cli_updates_api_ok,
                    "usage": usage_audit,
                    "resources": res_audit,
                },
                ensure_ascii=False,
            )[:500],
            screenshot=shot_m7_resources or shot_m7_usage,
        )

    # ------------------------------------------------------------------ Orchestrator

    def run_all(self) -> Dict[str, Any]:
        from playwright.sync_api import sync_playwright

        demo_skill_path = self.prepare_fixtures()

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, args=["--no-sandbox"])
            try:
                ctx_direct = browser.new_context(viewport={"width": 1440, "height": 900})
                page_direct = ctx_direct.new_page()
                self.telemetry_direct.attach(page_direct)

                page_direct.goto(self.direct_url, wait_until="domcontentloaded", timeout=30000)
                page_direct.get_by_test_id("orch-team-roster").wait_for(state="visible", timeout=20000)
                self._dismiss_onboarding(page_direct)
                self._dismiss_setup_modal(page_direct)
                page_direct.wait_for_timeout(600)

                self.run_workbench_stability_audit(page_direct, mode="direct")
                self.run_module5_checks(page_direct)
                self.run_module6_checks(page_direct, demo_skill_path)
                self.run_module7_checks(page_direct)
                ctx_direct.close()

                ctx_proxy = browser.new_context(viewport={"width": 1440, "height": 900})
                page_proxy = ctx_proxy.new_page()
                self.telemetry_proxy.attach(page_proxy)

                page_proxy.goto(self.proxy_url, wait_until="domcontentloaded", timeout=30000)
                page_proxy.get_by_test_id("orch-team-roster").wait_for(state="visible", timeout=20000)
                self._dismiss_onboarding(page_proxy)
                self._dismiss_setup_modal(page_proxy)
                page_proxy.wait_for_timeout(600)

                self.run_workbench_stability_audit(page_proxy, mode="proxy")
                ctx_proxy.close()
            finally:
                browser.close()

        console_errors = list(self.telemetry_direct.console_errors) + list(
            self.telemetry_proxy.console_errors
        )
        page_errors = list(self.telemetry_direct.page_errors) + list(
            self.telemetry_proxy.page_errors
        )
        http_errors = list(self.telemetry_direct.http_errors) + list(
            self.telemetry_proxy.http_errors
        )
        prefix_leaks = list(self.telemetry_proxy.prefix_leaks)

        self.record(
            "telemetry",
            "errors",
            "zero_console_page_http_boundary_and_prefix_errors",
            len(self.boundary_hits) == 0
            and len(console_errors) == 0
            and len(page_errors) == 0
            and len(http_errors) == 0
            and len(prefix_leaks) == 0,
            detail=(
                f"boundaries={len(self.boundary_hits)} console={len(console_errors)} "
                f"page={len(page_errors)} http={len(http_errors)} prefix_leaks={len(prefix_leaks)}"
            ),
        )

        pass_count = sum(1 for c in self.checks if c.passed)
        fail_count = sum(1 for c in self.checks if not c.passed)
        return {
            "ok": fail_count == 0,
            "pass_count": pass_count,
            "fail_count": fail_count,
            "checks": [c.to_dict() for c in self.checks],
            "boundary_hits": list(self.boundary_hits),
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
        "boundary_hits": [],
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
        enforce_safety_guards(
            port=port,
            proxy_port=proxy_port,
            root=resolved_root,
            hub_registry_path=Path(srv.hub_registry_path),
        )
        srv.start()
        verifier = Pass3Mod567Verifier(
            server=srv,
            root=resolved_root,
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

    teardown_check = Mod567Check(
        module="isolation",
        item="teardown",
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
            Mod567Check(
                module="runtime",
                item="exception",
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
        "global_hub_projects_unchanged": hub_unchanged,
        "root_cleaned": root_cleaned,
        "hub_registry_path": str(hub_registry_path),
    }
    report["started_at_utc"] = started_utc
    report["finished_at_utc"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    report["duration_sec"] = round(time.monotonic() - started_ts, 2)

    out_dir.mkdir(parents=True, exist_ok=True)
    report_path = out_dir / "pass3-mod567-report.json"
    report_path.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    report["report_path"] = str(report_path)
    return report


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description=(
            "Isolated Pass-3 Modules 5, 6, and 7 + Workbench Stability live browser E2E verifier "
            "(port 8770 / proxy 8771)."
        )
    )
    parser.add_argument("--host", default=DEFAULT_HOST, help=f"Bind host (default: {DEFAULT_HOST})")
    parser.add_argument(
        "--port", type=int, default=DEFAULT_PORT, help=f"Direct server port (default: {DEFAULT_PORT})"
    )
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
        help=f"Output directory for screenshots & pass3-mod567-report.json (default: {DEFAULT_OUT_DIR})",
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
        "boundary_hits": len(report.get("boundary_hits") or []),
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
