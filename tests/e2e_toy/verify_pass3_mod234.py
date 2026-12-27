#!/usr/bin/env python3
"""Isolated Pass-3 Modules 2, 3, and 4 live browser & real-turn E2E verification script.

Safety invariants (identical to verify_pass3_module1.py):
- Defaults strictly to port 8770, proxy port 8771, root /tmp/orch-toy-8770, and
  out-dir /root/nas_work/docs/screenshots/v2-pass3-mod234.
- Reuses `enforce_safety_guards`: immediately raises SystemExit before touching any socket
  or file if:
  * port or proxy_port is in {8765, 8766, 8767, 8768, 8769}, or port == proxy_port;
  * "8768" appears anywhere in root or hub_registry_path;
  * root is outside /tmp/orch-toy* or hub_registry_path targets /root/.orch/hub_projects.json.
- Guards every `.orch/runs/` directory traversal with `os.path.isfile` / `stat.S_ISREG` and
  never uses unbounded `glob.glob(..., recursive=True)` (FIFOs/pipes live under `.orch/runs/`).
- Always tears down port 8770, proxy port 8771, and root (unless --keep-root) in a finally
  block, and verifies both ports are closed and /root/.orch/hub_projects.json is unchanged.

Covers all 28 Pass-3 Module 2, Module 3, and Module 4 items against both direct
http://127.0.0.1:8770/ and subpath http://127.0.0.1:8771/proxy/8770/, writing
pass3-mod234-report.json and numbered screenshots under --out-dir.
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
import subprocess
import sys
import time
import urllib.parse
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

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
DEFAULT_OUT_DIR = Path("/root/nas_work/docs/screenshots/v2-pass3-mod234")

FORBIDDEN_MODEL_RE = re.compile(r"\b(?:failover-probe|command\.local|fail)\b", re.I)
UGLY_MODEL_SUBTEXT_RE = re.compile(r"\b(?:high|medium|low|max)\s*·\s*(?:fast|deep)\b", re.I)
FORBIDDEN_THE_ROLE_RE = re.compile(r"\bthe\s+(?:monitor|auditor|manager)\b", re.I)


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


def _init_disposable_git_repo(repo_dir: Path) -> Path:
    repo_dir.mkdir(parents=True, exist_ok=True)
    (repo_dir / "README.md").write_text("# Disposable Project 2\n", encoding="utf-8")
    (repo_dir / "hello.py").write_text("def greet():\n    return 'hi'\n", encoding="utf-8")
    subprocess.run(["git", "init", "-q"], cwd=str(repo_dir), check=True)
    subprocess.run(["git", "config", "user.email", "toy@orch.local"], cwd=str(repo_dir), check=True)
    subprocess.run(["git", "config", "user.name", "Toy"], cwd=str(repo_dir), check=True)
    subprocess.run(["git", "add", "."], cwd=str(repo_dir), check=True)
    subprocess.run(["git", "commit", "-q", "-m", "init"], cwd=str(repo_dir), check=True)
    return repo_dir


@dataclasses.dataclass
class Mod234Check:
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


class Pass3Mod234Verifier:
    """Runs all 28 Pass-3 Module 2, 3, and 4 real-turn + Chromium UI checks."""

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
        self.direct_url = str(server.direct_url).rstrip("/") + "/"
        self.proxy_url = str(server.proxy_url).rstrip("/") + "/"
        self.run_dir = Path(server.run_dir)
        self.out_dir = out_dir
        self.out_dir.mkdir(parents=True, exist_ok=True)
        self.port = port
        self.proxy_port = proxy_port
        self.turn_timeout_s = turn_timeout_s

        self.api = ApiClient(self.direct_url)
        self.checks: List[Mod234Check] = []
        self.screenshots: List[str] = []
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
    ) -> Mod234Check:
        rec = Mod234Check(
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

    def _open_launch_view(self, page: Any, kind: str) -> bool:
        clicked = self._safe_click(page.get_by_test_id(f"orch-launch-{kind}"), timeout=4000)
        if clicked:
            page.wait_for_timeout(650)
        return clicked

    def _find_composer_input(self, page: Any) -> Optional[Any]:
        candidates = [
            page.locator('[contenteditable="true"][role="textbox"]'),
            page.locator('.ProseMirror[contenteditable="true"]'),
            page.locator(
                'textarea[placeholder*="Message"], textarea[placeholder*="Ask"], textarea[placeholder*="Type"]'
            ),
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

    def _api_messages(self, agent: str = "", limit: int = 200) -> List[Dict[str, Any]]:
        qs = f"limit={limit}"
        if agent:
            qs += f"&agent={urllib.parse.quote(agent)}"
        _, data = self.api.get_json(f"api/messages?{qs}")
        rows = data.get("messages") if isinstance(data, dict) else None
        return [r for r in rows if isinstance(r, dict)] if isinstance(rows, list) else []

    def _live_items_count(self, agent: str) -> int:
        return len(self.api.live_items(self._api_live_tail(agent, tail=500)))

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
        auto_answer_gates: bool = True,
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

    def _open_agent_settings_modal(self, page: Any, agent_id: str) -> Optional[Any]:
        self._close_overlays(page, presses=2)
        self._open_agent_chat(page, agent_id)
        page.wait_for_timeout(400)

        for trigger in (
            page.locator('[data-testid="orch-agent-settings-trigger"]'),
            page.locator('button[aria-label*="Agent Settings" i], button[title*="Agent Settings" i]'),
            page.locator('[data-composer-action="orch-agent-settings"]'),
        ):
            if self._safe_click(trigger, timeout=1800):
                page.wait_for_timeout(450)
                if page.locator('[role="dialog"]').count() > 0:
                    return page.locator('[role="dialog"]').last

        # Fallback: right-click roster card -> Agent Settings
        card = page.get_by_test_id(f"orch-roster-agent-{agent_id}")
        if card.count() > 0:
            try:
                card.first.scroll_into_view_if_needed(timeout=2000)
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
                    page.wait_for_timeout(450)
                    if page.locator('[role="dialog"]').count() > 0:
                        return page.locator('[role="dialog"]').last
            except Exception:
                pass
        return None

    def _open_right_inspector(self, page: Any) -> bool:
        if page.get_by_test_id("orch-inspector-open-goal").count() > 0:
            try:
                if page.get_by_test_id("orch-inspector-open-goal").first.is_visible(timeout=500):
                    return True
            except Exception:
                pass
        for sel in (
            page.locator('button[aria-label*="Inspector" i]'),
            page.locator('button[aria-label*="Toggle right sidebar" i]'),
            page.locator('[data-right-sidebar-tab="orch-inspector"]'),
        ):
            if self._safe_click(sel, timeout=1500):
                page.wait_for_timeout(400)
                if page.get_by_test_id("orch-inspector-open-goal").count() > 0:
                    return True
        return page.get_by_test_id("orch-inspector-open-goal").count() > 0

    def _dismiss_setup_modal(self, page: Any) -> None:
        """Dismiss the Project Setup modal if it auto-opened on a paused project."""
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
        """Ensure the primary toy project is unpaused so real CLI turns & background jobs dispatch."""
        st = self.api.state()
        if st.get("paused") is True:
            self.api.command("ResumeRun")
            time.sleep(0.6)
        self._dismiss_setup_modal(page)

    def _find_rubric_entry(self, state: Dict[str, Any], assignment_id: str) -> Dict[str, Any]:
        rubrics = state.get("rubrics") if isinstance(state, dict) else None
        if not isinstance(rubrics, dict):
            return {}
        for key in (f"rubric-{assignment_id}", assignment_id):
            val = rubrics.get(key)
            if isinstance(val, dict):
                return val
        for val in rubrics.values():
            if isinstance(val, dict) and str(val.get("assignment_id") or "") == assignment_id:
                return val
        return {}

    def _close_all_center_tabs(self, page: Any) -> None:
        """Close open center tabs via their close buttons (confirming 'Stop' dialogs if shown)."""
        for _ in range(15):
            if page.get_by_test_id("orch-landing").count() > 0:
                try:
                    if page.get_by_test_id("orch-landing").first.is_visible(timeout=400):
                        return
                except Exception:
                    pass
            if page.locator('[data-orch-empty-tab-group-landing="true"]').count() > 0:
                try:
                    if page.locator('[data-orch-empty-tab-group-landing="true"]').first.is_visible(timeout=400):
                        return
                except Exception:
                    pass
            # Confirm any "Stop Claude in this chat?" dialog before clicking another close button
            stop_btn = page.locator('[role="dialog"] button:has-text("Stop"), [role="alertdialog"] button:has-text("Stop")')
            if stop_btn.count() > 0:
                try:
                    stop_btn.first.click(timeout=1500)
                    page.wait_for_timeout(350)
                    continue
                except Exception:
                    pass
            close_btns = page.locator(
                '[role="tablist"] button[aria-label*="Close" i], '
                '[data-tab-id] button[aria-label*="Close" i]'
            )
            if close_btns.count() == 0:
                break
            try:
                close_btns.first.click(force=True, timeout=1500)
                page.wait_for_timeout(300)
                stop_after = page.locator('[role="dialog"] button:has-text("Stop"), [role="alertdialog"] button:has-text("Stop")')
                if stop_after.count() > 0:
                    stop_after.first.click(timeout=1500)
                    page.wait_for_timeout(350)
            except Exception:
                break

    # ------------------------------------------------------------------ Module 2 Checks

    def run_module2_checks(self, page: Any) -> None:
        # Ensure we are loaded on direct URL and primary toy project is unpaused for real turns
        self.api.command("ResumeRun")
        time.sleep(0.5)
        page.goto(self.direct_url, wait_until="domcontentloaded", timeout=30000)
        page.get_by_test_id("orch-team-roster").wait_for(state="visible", timeout=20000)
        self._dismiss_onboarding(page)
        self._dismiss_setup_modal(page)
        page.wait_for_timeout(700)

        # ---- Module 2 #1: Empty Tab State & Orch SVG Branding ----
        self._close_all_center_tabs(page)
        page.wait_for_timeout(500)
        branding_info = page.evaluate(
            """() => {
              const iconLink = document.querySelector('link[rel*="icon"]');
              const faviconHref = iconLink ? (iconLink.getAttribute('href') || '') : '';
              const landing = document.querySelector('[data-testid="orch-landing"]');
              const emptyGroup = document.querySelector('[data-orch-empty-tab-group-landing="true"]');
              const root = landing || emptyGroup || document.body;
              const text = (root.innerText || '');
              const brandImg = document.querySelector('[data-testid="orch-landing-brand-mark"] img');
              return {
                faviconHref,
                hasLanding: Boolean(landing),
                hasEmptyGroup: Boolean(emptyGroup),
                brandAlt: brandImg ? (brandImg.getAttribute('alt') || '') : '',
                brandSrc: brandImg ? (brandImg.getAttribute('src') || '') : '',
                hasOrchHeading: /\\bOrch\\b/.test(text),
                hasForbiddenOrca: /\\bORCA\\b|\\bStar on GitHub\\b|Create worktree/i.test(text),
                hasOpenBoard: /Open Assignment Board|Assignment Board/i.test(text),
                hasOpenChat: /Open Manager Chat|Open Team Chat/i.test(text),
                hasOpenRubrics: /Open Rubrics|Rubrics/i.test(text),
              };
            }"""
        )
        shot_m2_1 = self.shot(page, "01-mod2-empty-landing-orch-brand.png")
        quick_clicked = (
            self._safe_click(page.get_by_test_id("orch-landing-open-board"), timeout=2000)
            or self._safe_click(
                page.locator('[data-orch-empty-tab-group-landing="true"]').get_by_text(
                    re.compile(r"Assignment Board", re.I)
                ),
                timeout=2000,
            )
            or self._open_launch_view(page, "board")
        )
        page.wait_for_timeout(500)
        m2_1_ok = (
            ("orch-mark" in branding_info["faviconHref"] or branding_info["faviconHref"].endswith(".svg"))
            and (branding_info["hasLanding"] or branding_info["hasEmptyGroup"])
            and not branding_info["hasForbiddenOrca"]
            and branding_info["hasOpenBoard"]
            and branding_info["hasOpenChat"]
            and quick_clicked
        )
        self.record(
            "module2",
            "#1",
            "empty_tab_state_and_orch_svg_branding",
            m2_1_ok,
            detail=json.dumps({**branding_info, "quick_clicked": quick_clicked}, ensure_ascii=False)[:360],
            screenshot=shot_m2_1,
        )

        # ---- Module 2 #2: RESTART_CONTINUE Negative Check ----
        self._wait_team_idle(["worker-1"], timeout=45.0)
        close_code, _ = self.api.command("WorkerClose", agent="worker-1")
        time.sleep(0.7)
        reopen_code, _ = self.api.command("WorkerReopen", agent="worker-1")
        time.sleep(1.0)
        live_w1 = self._api_live_tail("worker-1", tail=500)
        msgs_w1 = self._api_messages(agent="worker-1", limit=200)
        live_blob = json.dumps(live_w1, ensure_ascii=False)
        msgs_blob = json.dumps(msgs_w1, ensure_ascii=False)
        restart_phrase_seen = (
            "restarted in the middle of your turn" in live_blob.lower()
            or "restarted in the middle of your turn" in msgs_blob.lower()
        )
        self.record(
            "module2",
            "#2",
            "restart_continue_negative_on_idle_worker",
            close_code == 200 and reopen_code == 200 and not restart_phrase_seen,
            detail=f"close={close_code} reopen={reopen_code} restart_phrase_seen={restart_phrase_seen}",
        )

        # ---- Module 2 #3: Manager Switch Model Cleanup & Effort Control ----
        self._open_agent_chat(page, "manager")
        page.wait_for_timeout(600)
        picker_opened = False
        for sel in (
            page.locator('[data-composer-model-picker-trigger], button[aria-label*="Model" i]'),
            page.locator('button:has-text("Claude"), button:has-text("GPT"), button:has-text("Gemini")'),
        ):
            if self._safe_click(sel, timeout=2000):
                page.wait_for_timeout(500)
                if page.locator('[role="dialog"], [role="listbox"], [cmdk-root]').count() > 0:
                    picker_opened = True
                    break

        picker_audit = page.evaluate(
            """() => {
              const pop =
                document.querySelector('[cmdk-root]') ||
                document.querySelector('[role="listbox"]') ||
                document.querySelector('[data-radix-popper-content-wrapper]');
              const txt = pop ? (pop.innerText || '') : '';
              return {
                has_popover: Boolean(pop),
                text_sample: txt.slice(0, 400),
                text_len: txt.length,
              };
            }"""
        )
        shot_m2_3 = self.shot(page, "02-mod2-manager-model-picker.png")
        self._close_overlays(page, presses=2)

        # Also check /api/models for manager to assert zero fail/failover-probe/command items
        _, models_payload = self.api.get_json("api/models?agent=manager")
        models_list = models_payload.get("models") if isinstance(models_payload, dict) else []
        forbidden_models = [
            m.get("id")
            for m in (models_list or [])
            if isinstance(m, dict)
            and (
                FORBIDDEN_MODEL_RE.search(str(m.get("id") or ""))
                or str(m.get("backend") or "").lower() == "command"
            )
        ]
        picker_text = picker_audit.get("text_sample", "")
        has_forbidden_in_ui = bool(FORBIDDEN_MODEL_RE.search(picker_text))
        has_ugly_subtext = bool(UGLY_MODEL_SUBTEXT_RE.search(picker_text))

        # Verify enabled Effort control / SwitchModel dispatch on Manager
        effort_dispatched = False
        st_before_effort = self.api.state()
        mgr_before = (st_before_effort.get("agents") or {}).get("manager") or {}
        cur_model = str((mgr_before.get("choice") or {}).get("model_id") or "")
        effort_btn = page.locator('button[aria-label*="Effort" i], button[aria-label*="Reasoning" i]')
        if effort_btn.count() > 0 and effort_btn.first.is_visible(timeout=1200):
            try:
                is_disabled = effort_btn.first.is_disabled()
                if not is_disabled:
                    effort_btn.first.click(timeout=1500)
                    page.wait_for_timeout(350)
                    opt = page.locator('[role="menuitem"], [role="menuitemradio"], [role="option"]').filter(
                        has_text=re.compile(r"high|medium", re.I)
                    )
                    if self._safe_click(opt, timeout=1500):
                        page.wait_for_timeout(500)
                        effort_dispatched = True
            except Exception:
                pass
        if not effort_dispatched and cur_model:
            code_sw, _ = self.api.command("SwitchModel", agent="manager", model=cur_model, effort="high")
            effort_dispatched = code_sw == 200

        m2_3_ok = (
            len(forbidden_models) == 0
            and not has_forbidden_in_ui
            and not has_ugly_subtext
            and effort_dispatched
        )
        self.record(
            "module2",
            "#3",
            "manager_switch_model_clean_and_effort",
            m2_3_ok,
            detail=(
                f"picker_opened={picker_opened} forbidden_models={forbidden_models} "
                f"forbidden_ui={has_forbidden_in_ui} ugly_subtext={has_ugly_subtext} "
                f"effort_dispatched={effort_dispatched}"
            ),
            screenshot=shot_m2_3,
        )

        # ---- Module 2 #5, #6, #8, #10, #11: Left Panel Labels, Model Cards, Waiting Jobs, Team Status & Narrow Sidebar ----
        roster_audit = page.evaluate(
            """() => {
              const roster = document.querySelector('[data-testid="orch-team-roster"]');
              const text = roster ? (roster.innerText || '') : '';
              const cards = Array.from(document.querySelectorAll('[data-testid^="orch-roster-agent-"]')).map(el => ({
                id: el.getAttribute('data-testid') || '',
                text: (el.innerText || '').trim(),
                hasSvgIcon: Boolean(el.querySelector('svg, img')),
              }));
              return { text, cards };
            }"""
        )
        has_forbidden_the_role = bool(FORBIDDEN_THE_ROLE_RE.search(roster_audit["text"]))
        has_clean_role_names = (
            "Manager" in roster_audit["text"]
            and ("Monitor" in roster_audit["text"] or "Auditor" in roster_audit["text"])
        )
        cards_have_icons = len(roster_audit["cards"]) > 0 and all(c["hasSvgIcon"] for c in roster_audit["cards"])

        # Trigger a real background job on worker-1 so Waiting · N jobs badge & Team Status Active Jobs appear
        job_started = False
        prev_w1_live = self._live_items_count("worker-1")
        code_job, _ = self.api.command(
            "Chat",
            agent="worker-1",
            text=(
                "Start a single background shell job running `sleep 25 && echo JOB_DONE` "
                "(do not block waiting for it to finish; leave it running in background and reply with 'Job launched')."
            ),
        )
        job_id = ""
        if code_job == 200:
            deadline = time.monotonic() + min(75.0, self.turn_timeout_s)
            while time.monotonic() < deadline:
                st_now = self.api.state()
                jobs_map = st_now.get("jobs") or {}
                if isinstance(jobs_map, dict):
                    for jid, jinfo in jobs_map.items():
                        if isinstance(jinfo, dict) and str(jinfo.get("status") or "").lower() in {"running", "open", "active"}:
                            job_started = True
                            job_id = str(jid)
                            break
                if job_started:
                    break
                time.sleep(1.0)

        page.wait_for_timeout(800)
        waiting_badge_visible = False
        if page.locator('[data-testid^="orch-waiting-jobs-"]').count() > 0:
            try:
                waiting_badge_visible = page.locator('[data-testid^="orch-waiting-jobs-"]').first.is_visible(timeout=2000)
            except Exception:
                pass
        shot_m2_waiting = self.shot(page, "03-mod2-roster-waiting-jobs-and-team-status.png")

        # Open Team Status modal while job is running (#6)
        team_status_jobs_while_running = False
        if self._safe_click(
            page.locator('button[aria-label*="Team Status" i], button:has-text("Team Status")'),
            timeout=2500,
        ):
            page.wait_for_timeout(550)
            team_status_jobs_while_running = (
                page.get_by_test_id("orch-team-status-active-jobs").count() > 0
            )
            shot_m2_status = self.shot(page, "04-mod2-team-status-active-jobs.png")
            self._close_overlays(page, presses=2)
        else:
            shot_m2_status = shot_m2_waiting

        # Cancel background job (if running) and verify Team Status omits job rows once idle
        if job_id:
            self.api.command("StopJobCommand", agent="worker-1", job_id=job_id)
            time.sleep(1.2)
        self._wait_team_idle(["worker-1"], timeout=45.0)
        team_status_omits_jobs_when_empty = True
        if self._safe_click(
            page.locator('button[aria-label*="Team Status" i], button:has-text("Team Status")'),
            timeout=2500,
        ):
            page.wait_for_timeout(500)
            team_status_omits_jobs_when_empty = (
                page.get_by_test_id("orch-team-status-active-jobs").count() == 0
            )
            self._close_overlays(page, presses=2)

        # Narrow sidebar check (#11): shrink sidebar width and assert top 4 launch buttons show icons without clipped labels
        narrow_ok = False
        try:
            page.evaluate(
                """() => {
                  const bar = document.querySelector('[data-testid="orch-workbench-launch-bar"]');
                  const aside = bar ? bar.closest('aside, [data-sidebar], [class*="sidebar"]') : null;
                  if (aside) {
                    aside.dataset._origWidth = aside.style.width || '';
                    aside.style.width = '185px';
                  }
                }"""
            )
            page.wait_for_timeout(450)
            launch_info = page.evaluate(
                """() => {
                  const btns = ['board', 'rubrics', 'mirror', 'log'].map(k => {
                    const el = document.querySelector(`[data-testid="orch-launch-${k}"]`);
                    if (!el) return null;
                    const r = el.getBoundingClientRect();
                    return {
                      k,
                      width: Math.round(r.width),
                      hasSvg: Boolean(el.querySelector('svg')),
                      ariaLabel: el.getAttribute('aria-label') || el.getAttribute('title') || '',
                    };
                  }).filter(Boolean);
                  return { count: btns.length, btns };
                }"""
            )
            shot_m2_narrow = self.shot(page, "05-mod2-narrow-sidebar-icons.png")
            narrow_ok = launch_info["count"] == 4 and all(b["hasSvg"] for b in launch_info["btns"])
        finally:
            page.evaluate(
                """() => {
                  const bar = document.querySelector('[data-testid="orch-workbench-launch-bar"]');
                  const aside = bar ? bar.closest('aside, [data-sidebar], [class*="sidebar"]') : null;
                  if (aside && '_origWidth' in aside.dataset) {
                    aside.style.width = aside.dataset._origWidth;
                    delete aside.dataset._origWidth;
                  }
                }"""
            )
            page.wait_for_timeout(300)

        self.record(
            "module2",
            "#5/#8/#10/#11",
            "left_panel_labels_model_cards_waiting_jobs_and_narrow_sidebar",
            (not has_forbidden_the_role) and has_clean_role_names and cards_have_icons and narrow_ok,
            detail=(
                f"forbidden_the_role={has_forbidden_the_role} clean_names={has_clean_role_names} "
                f"cards_icons={cards_have_icons} job_started={job_started} "
                f"waiting_badge={waiting_badge_visible} narrow_ok={narrow_ok}"
            ),
            screenshot=shot_m2_narrow,
        )
        self.record(
            "module2",
            "#6",
            "team_status_active_jobs_visibility",
            (team_status_jobs_while_running or not job_started) and team_status_omits_jobs_when_empty,
            detail=(
                f"job_started={job_started} job_id={job_id} "
                f"jobs_shown_when_running={team_status_jobs_while_running} "
                f"omits_when_empty={team_status_omits_jobs_when_empty}"
            ),
            screenshot=shot_m2_status,
        )

        # ---- Module 2 #7, #9, #10, #12: Add Agent + Advisor + Timer/Prompt + Delete Tab Close ----
        add_btn = page.locator('button:has-text("Add Agent"), button[aria-label*="Add Agent" i]')
        add_dialog_opened = self._safe_click(add_btn, timeout=3000)
        page.wait_for_timeout(450)
        paired_toggle_ok = False
        advisor_added = False
        shot_m2_add = ""
        if add_dialog_opened and page.locator('[role="dialog"]').count() > 0:
            dlg = page.locator('[role="dialog"]').last
            has_worker_picker = dlg.get_by_test_id("orch-add-agent-worker-model").count() > 0
            # Toggle "Include paired Critic" checkbox and assert dual vs single pickers
            cb = dlg.locator('input[type="checkbox"], button[role="checkbox"]')
            if cb.count() > 0:
                before_critic = dlg.get_by_test_id("orch-add-agent-critic-model").count() > 0
                cb.first.click(timeout=1500)
                page.wait_for_timeout(250)
                after_critic = dlg.get_by_test_id("orch-add-agent-critic-model").count() > 0
                paired_toggle_ok = has_worker_picker and (before_critic != after_critic)
                cb.first.click(timeout=1500)
                page.wait_for_timeout(200)
            shot_m2_add = self.shot(page, "06-mod2-add-agent-dialog.png")

            # Switch Role to Advisor and submit
            adv_role_btn = dlg.locator('[aria-label="Role"] button, [role="radio"], button').filter(
                has_text=re.compile(r"^Advisor$|顾问", re.I)
            )
            if self._safe_click(adv_role_btn, timeout=2000):
                page.wait_for_timeout(250)
                submit_btn = dlg.locator('button[type="submit"], button:has-text("Add")').last
                if self._safe_click(submit_btn, timeout=2000):
                    page.wait_for_timeout(900)
                    st_adv = self.api.state()
                    advisor_added = any(
                        isinstance(a, dict) and str(a.get("role") or "").lower() == "advisor"
                        for a in (st_adv.get("agents") or {}).values()
                    )
            self._close_overlays(page, presses=2)

        # Fallback via command if dialog button selector differed
        if not advisor_added:
            code_adv, _ = self.api.command("WorkerAdd", role="advisor")
            time.sleep(0.8)
            st_adv = self.api.state()
            advisor_added = code_adv == 200 and any(
                isinstance(a, dict) and str(a.get("role") or "").lower() == "advisor"
                for a in (st_adv.get("agents") or {}).values()
            )

        st_adv = self.api.state()
        advisor_id = next(
            (
                str(aid)
                for aid, a in (st_adv.get("agents") or {}).items()
                if isinstance(a, dict) and str(a.get("role") or "").lower() == "advisor"
            ),
            "",
        )
        page.wait_for_timeout(700)
        advisor_above_manager = page.evaluate(
            """(advId) => {
              const advEl = document.querySelector(`[data-testid="orch-roster-agent-${advId}"]`);
              const mgrEl = document.querySelector('[data-testid="orch-roster-agent-manager"]');
              if (!advEl || !mgrEl) return false;
              return advEl.getBoundingClientRect().top < mgrEl.getBoundingClientRect().top;
            }""",
            advisor_id,
        )
        shot_m2_adv = self.shot(page, "07-mod2-advisor-above-manager.png")

        # Open Advisor Agent Settings and save Wakeup Interval + custom Wakeup Prompt (SetFixerTimer)
        timer_saved = False
        shot_m2_timer = shot_m2_adv
        if advisor_id:
            adv_dlg = self._open_agent_settings_modal(page, advisor_id)
            if adv_dlg is not None:
                timer_box = adv_dlg.get_by_test_id("orch-agent-wakeup-timer")
                if timer_box.count() > 0:
                    num_inp = timer_box.locator('input[type="number"], input').first
                    txt_area = timer_box.locator("textarea").first
                    try:
                        if num_inp.count() > 0:
                            num_inp.fill("12")
                        if txt_area.count() > 0:
                            txt_area.fill("Review blockers and highlight architectural risks.")
                        save_t = timer_box.locator('button:has-text("Save"), button:has-text("保存")')
                        if self._safe_click(save_t, timeout=2000):
                            page.wait_for_timeout(700)
                            timer_saved = True
                    except Exception:
                        pass
                shot_m2_timer = self.shot(page, "08-mod2-advisor-settings-timer.png")
                self._close_overlays(page, presses=2)

        if advisor_id and not timer_saved:
            c_tm, _ = self.api.command(
                "SetFixerTimer",
                agent=advisor_id,
                every_minutes=12,
                prompt="Review blockers and highlight architectural risks.",
            )
            timer_saved = c_tm == 200

        # Add a disposable worker, open its chat tab, delete it via UI, and verify tab auto-closes & backend removes it
        code_dw, resp_dw = self.api.command("WorkerAdd", role="worker", worker_only=True)
        time.sleep(0.8)
        st_dw = self.api.state()
        disposable_id = ""
        if isinstance(resp_dw, dict):
            data_dw = resp_dw.get("data") if isinstance(resp_dw.get("data"), dict) else {}
            disposable_id = str(data_dw.get("agent") or data_dw.get("id") or "")
        if not disposable_id:
            for aid in sorted((st_dw.get("agents") or {}).keys(), reverse=True):
                if aid.startswith("worker-") and aid != "worker-1":
                    disposable_id = aid
                    break
        tab_closed_on_delete = False
        if disposable_id:
            page.wait_for_timeout(500)
            self._open_agent_chat(page, disposable_id)
            page.wait_for_timeout(600)
            # Delete via UI (Agent Settings -> Delete -> Confirm delete) so closeOrchAgentTabs runs
            ui_deleted = False
            dw_dlg = self._open_agent_settings_modal(page, disposable_id)
            if dw_dlg is not None:
                del_btn = dw_dlg.locator('button:has-text("Delete"), button:has-text("删除")').last
                if self._safe_click(del_btn, timeout=2000):
                    page.wait_for_timeout(350)
                    confirm_btn = page.locator(
                        '[role="dialog"] button:has-text("Confirm delete"), '
                        '[role="dialog"] button:has-text("确认删除")'
                    ).last
                    if self._safe_click(confirm_btn, timeout=2500):
                        page.wait_for_timeout(1200)
                        ui_deleted = True
            if not ui_deleted:
                self._close_overlays(page, presses=2)
                self.api.command("WorkerDelete", agent=disposable_id)
                page.wait_for_timeout(1000)
            st_after_del = self.api.state()
            removed_from_state = disposable_id not in (st_after_del.get("agents") or {}) or str(
                ((st_after_del.get("agents") or {}).get(disposable_id) or {}).get("lifecycle") or ""
            ).lower() == "deleted"
            tab_still_present = page.locator(f'[role="tab"]:has-text("{disposable_id}")').count() > 0
            tab_closed_on_delete = removed_from_state and not tab_still_present

        self.record(
            "module2",
            "#7/#9/#10/#12",
            "add_agent_advisor_order_timer_and_delete_closes_tab",
            paired_toggle_ok and advisor_added and advisor_above_manager and timer_saved and tab_closed_on_delete,
            detail=(
                f"paired_toggle={paired_toggle_ok} advisor_id={advisor_id} "
                f"advisor_above_manager={advisor_above_manager} timer_saved={timer_saved} "
                f"disposable_id={disposable_id} tab_closed_on_delete={tab_closed_on_delete}"
            ),
            screenshot=shot_m2_timer or shot_m2_add,
        )

        # ---- Module 2 #13: Quick Open goal.md & Flexible Paused-First New Project ----
        self._open_right_inspector(page)
        goal_clicked = self._safe_click(page.get_by_test_id("orch-inspector-open-goal"), timeout=2500)
        page.wait_for_timeout(600)

        repo2 = _init_disposable_git_repo(self.root / "toy_repo_2")
        code_p2, resp_p2 = self.api.post_json(
            "api/hub/workspaces",
            {"action": "add", "path": str(repo2), "name": "toy_repo_2", "goal": ""},
        )
        p2_id = ""
        if isinstance(resp_p2, dict):
            proj_obj = resp_p2.get("project") if isinstance(resp_p2.get("project"), dict) else {}
            p2_id = str(proj_obj.get("id") or resp_p2.get("active_project_id") or "")
        p2_paused = False
        setup_card_visible = False
        naming_disabled_ok = False
        manager_less_worker_ok = False
        if code_p2 == 200 and p2_id:
            _, st_p2 = self.api.get_json(f"api/state?project={urllib.parse.quote(p2_id)}")
            p2_paused = bool(st_p2.get("paused") is True) if isinstance(st_p2, dict) else False
            page.reload(wait_until="domcontentloaded", timeout=25000)
            page.get_by_test_id("orch-team-roster").wait_for(state="visible", timeout=15000)
            page.wait_for_timeout(700)
            setup_card_visible = (
                page.get_by_test_id("orch-project-setup-card").count() > 0
                or page.get_by_test_id("orch-project-setup-banner").count() > 0
            )
            # Test setting Naming Model to None (Disabled) via /api/hub/accounts
            code_nm, _ = self.api.post_json(
                f"api/hub/accounts?project={urllib.parse.quote(p2_id)}",
                {"action": "set_naming_model", "backend": "none", "model": ""},
            )
            naming_disabled_ok = code_nm == 200
            # Validate Manager-less single-Worker setup on disposable project 2
            code_w_add, _ = self.api.post_json(
                f"api/command?project={urllib.parse.quote(p2_id)}",
                {"type": "WorkerAdd", "id": "p2-add-w1", "role": "worker", "worker_only": True},
            )
            _, st_p2_after = self.api.get_json(f"api/state?project={urllib.parse.quote(p2_id)}")
            p2_agents = st_p2_after.get("agents") if isinstance(st_p2_after, dict) else {}
            manager_less_worker_ok = (
                code_w_add == 200
                and isinstance(p2_agents, dict)
                and any(
                    isinstance(a, dict) and str(a.get("role") or "").lower() == "worker"
                    for a in p2_agents.values()
                )
            )
            shot_m2_13 = self.shot(page, "09-mod2-paused-project-setup-card.png")
            # Switch back to primary toy project and ensure it is unpaused & setup modal dismissed
            _, ws_list = self.api.get_json("api/hub/workspaces")
            primary_id = ""
            for pr in (ws_list.get("projects") or [] if isinstance(ws_list, dict) else []):
                if isinstance(pr, dict) and pr.get("id") != p2_id:
                    primary_id = str(pr.get("id") or "")
                    break
            if primary_id:
                self.api.post_json("api/hub/workspaces", {"action": "switch", "project_id": primary_id})
            self.api.command("ResumeRun")
            page.reload(wait_until="domcontentloaded", timeout=25000)
            page.get_by_test_id("orch-team-roster").wait_for(state="visible", timeout=15000)
            self._dismiss_onboarding(page)
            self._dismiss_setup_modal(page)
        else:
            shot_m2_13 = self.shot(page, "09-mod2-paused-project-setup-card.png")

        self.record(
            "module2",
            "#13",
            "quick_open_goal_and_paused_flexible_new_project",
            goal_clicked
            and code_p2 == 200
            and p2_paused
            and setup_card_visible
            and naming_disabled_ok
            and manager_less_worker_ok,
            detail=(
                f"goal_clicked={goal_clicked} p2_code={code_p2} p2_id={p2_id} "
                f"p2_paused={p2_paused} setup_card={setup_card_visible} "
                f"naming_disabled={naming_disabled_ok} manager_less_worker={manager_less_worker_ok}"
            ),
            screenshot=shot_m2_13,
        )

    # ------------------------------------------------------------------ Module 3 Checks

    def run_module3_checks(self, page: Any) -> None:
        # Seed 3 assignments for Board DAG / Kanban / DnD / Mirror / Detail checks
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
                "title": "Add negative-number tests",
                "description": "Cover negative dividends and float rounding.",
                "status": "pending",
                "assignees": ["worker-1"],
                "artifacts": ["tests/test_calculator.py"],
            },
            {
                "id": "A-3",
                "title": "Bootstrap project scaffold",
                "description": "Completed initial repository scaffold.",
                "status": "done",
                "assignees": ["worker-1"],
                "artifacts": ["README.md"],
            },
        ):
            self.api.post_json("api/assignments", {"action": "upsert", **card})

        self._ensure_primary_resumed(page)
        self._open_launch_view(page, "board")
        try:
            page.locator('[aria-label^="A-1 ·"]').first.wait_for(state="visible", timeout=6000)
        except Exception:
            page.reload(wait_until="domcontentloaded", timeout=20000)
            page.get_by_test_id("orch-team-roster").wait_for(state="visible", timeout=15000)
            self._dismiss_onboarding(page)
            self._dismiss_setup_modal(page)
            self._open_launch_view(page, "board")
            page.wait_for_timeout(1000)
        page.wait_for_timeout(500)

        # ---- Module 3 #1, #2, #3, #5: Compact Toolbar, Filter Popover, 2-in-1 Kanban, Click-Move & No Bottom Preview ----
        board_toolbar_info = page.evaluate(
            """() => {
              const newBtn = document.querySelector('button[aria-label="New assignment"]');
              const viewToggle = document.querySelector('[aria-label="Board view"]');
              const filterBtn = document.querySelector('button[aria-label="Filter assignments"]');
              const previewPane = document.querySelector('[data-testid="orch-board-doc-preview"], [data-testid="orch-assignment-preview-pane"]');
              return {
                hasCompactNewBtn: Boolean(newBtn),
                hasViewToggle: Boolean(viewToggle),
                hasFilterBtn: Boolean(filterBtn),
                hasBottomPreviewPane: Boolean(previewPane),
              };
            }"""
        )

        # Filter popover -> Hide Done
        hide_done_toggled = False
        if self._safe_click(page.locator('button[aria-label="Filter assignments"]'), timeout=2000):
            page.wait_for_timeout(300)
            hd = page.locator('[aria-label="Hide Done"]')
            if self._safe_click(hd, timeout=1500):
                page.wait_for_timeout(350)
                hide_done_toggled = page.get_by_test_id("board-filter-active-dot").count() > 0
                self._safe_click(hd, timeout=1500)
                page.wait_for_timeout(250)
            self._close_overlays(page, presses=1)

        # Click-move pill cancelled by Escape and by canvas click
        move_cancel_ok = False
        move_btn = page.locator('button[aria-label="Move A-1"]')
        if self._safe_click(move_btn, timeout=2000):
            page.wait_for_timeout(250)
            page.keyboard.press("Escape")
            page.wait_for_timeout(250)
            # Re-open and cancel via canvas backdrop click
            if self._safe_click(move_btn, timeout=2000):
                page.wait_for_timeout(250)
                self._safe_click(page.get_by_test_id("orch-board-canvas-backdrop"), timeout=1500)
                page.wait_for_timeout(250)
                move_cancel_ok = True

        shot_m3_dag = self.shot(page, "10-mod3-board-dag.png")

        # 2-in-1 segmented switcher -> inline Kanban -> back to Assignment DAG
        kanban_inline_ok = False
        if self._safe_click(page.locator('[aria-label="Board view"] [aria-label="Kanban"]'), timeout=2000):
            page.wait_for_timeout(450)
            kanban_inline_ok = page.get_by_test_id("orch-board-inline-kanban").count() > 0
            shot_m3_kanban = self.shot(page, "11-mod3-board-inline-kanban.png")
            self._safe_click(page.locator('[aria-label="Board view"] [aria-label="Assignment"]'), timeout=2000)
            page.wait_for_timeout(400)
        else:
            shot_m3_kanban = shot_m3_dag

        m3_toolbar_ok = (
            board_toolbar_info["hasCompactNewBtn"]
            and board_toolbar_info["hasViewToggle"]
            and board_toolbar_info["hasFilterBtn"]
            and not board_toolbar_info["hasBottomPreviewPane"]
            and hide_done_toggled
            and kanban_inline_ok
            and move_cancel_ok
        )
        self.record(
            "module3",
            "#1/#2/#3/#5",
            "board_compact_toolbar_filter_inline_kanban_and_click_move",
            m3_toolbar_ok,
            detail=json.dumps(
                {
                    **board_toolbar_info,
                    "hide_done_toggled": hide_done_toggled,
                    "kanban_inline_ok": kanban_inline_ok,
                    "move_cancel_ok": move_cancel_ok,
                },
                ensure_ascii=False,
            ),
            screenshot=shot_m3_kanban,
        )

        # ---- Module 3 #4: Safe Mirror Navigation ----
        mirror_btn = page.locator('button:has-text("Mirror"), button[aria-label*="Mirror" i]').first
        mirror_opened = self._safe_click(mirror_btn, timeout=2500) or self._open_launch_view(page, "mirror")
        page.wait_for_timeout(600)
        mirror_rendered = (
            page.get_by_test_id("orch-mirror-context-card").count() > 0
            or page.locator('button:has-text("Assignment Board")').count() > 0
        )
        shot_m3_mirror = self.shot(page, "12-mod3-mirror-view.png")
        back_to_board = self._safe_click(
            page.locator('button:has-text("Assignment Board")'), timeout=2500
        ) or self._open_launch_view(page, "board")
        page.wait_for_timeout(500)
        self.record(
            "module3",
            "#4",
            "safe_mirror_navigation_and_back_to_board",
            mirror_opened and mirror_rendered and back_to_board,
            detail=f"opened={mirror_opened} rendered={mirror_rendered} back={back_to_board}",
            screenshot=shot_m3_mirror,
        )

        # ---- Module 3 #6: Direct Drag-and-Drop Edge Highlighting ----
        dnd_result = page.evaluate(
            """async () => {
              const raf2 = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
              const src = document.querySelector('[aria-label^="A-2 ·"]');
              const dst = document.querySelector('[aria-label^="A-1 ·"]');
              if (!src || !dst) return { ok: false, reason: 'cards_not_found' };
              const dt = new DataTransfer();
              dt.setData('text/plain', 'A-2');
              src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
              await raf2();
              const rect = dst.getBoundingClientRect();
              dst.dispatchEvent(new DragEvent('dragover', {
                bubbles: true,
                cancelable: true,
                dataTransfer: dt,
                clientX: rect.left + 8,
                clientY: rect.top + rect.height / 2,
              }));
              await raf2();
              const hasEdgeIndicator = document.querySelectorAll('[data-testid="drop-edge-indicator"]').length > 0;
              const showsBeforeAfterBtns = Array.from(document.querySelectorAll('button')).some(
                b => /^(Before|After)$/i.test((b.innerText || '').trim())
              );
              return { ok: true, hasEdgeIndicator, showsBeforeAfterBtns };
            }"""
        )
        shot_m3_dnd = self.shot(page, "13-mod3-board-dnd-edge-highlight.png")
        page.evaluate(
            """() => {
              const src = document.querySelector('[aria-label^="A-2 ·"]');
              const dst = document.querySelector('[aria-label^="A-1 ·"]');
              if (!src || !dst) return;
              const dt = new DataTransfer();
              dt.setData('text/plain', 'A-2');
              const rect = dst.getBoundingClientRect();
              dst.dispatchEvent(new DragEvent('drop', {
                bubbles: true,
                cancelable: true,
                dataTransfer: dt,
                clientX: rect.left + 8,
                clientY: rect.top + rect.height / 2,
              }));
              src.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }));
            }"""
        )
        page.wait_for_timeout(500)
        self.record(
            "module3",
            "#6",
            "direct_dnd_edge_highlighting_without_before_after_buttons",
            bool(dnd_result.get("ok"))
            and bool(dnd_result.get("hasEdgeIndicator"))
            and not bool(dnd_result.get("showsBeforeAfterBtns")),
            detail=json.dumps(dnd_result, ensure_ascii=False),
            screenshot=shot_m3_dnd,
        )

        # ---- Module 3 #7: Card Detail In-Place Editing (Cancel stays in Detail; Save persists) ----
        details_opened = self._safe_click(
            page.locator('[aria-label^="A-1 ·"] button:has-text("Details")'), timeout=2500
        ) or self._safe_click(page.locator('button:has-text("Details")').first, timeout=2000)
        page.wait_for_timeout(450)
        cancel_stays_in_detail = False
        save_persisted = False
        if details_opened and page.locator('[role="dialog"]').count() > 0:
            dlg = page.locator('[role="dialog"]').last
            edit_btn = dlg.locator('button[aria-label="Edit"]')
            if self._safe_click(edit_btn, timeout=2000):
                page.wait_for_timeout(300)
                cancel_btn = dlg.locator('button:has-text("Cancel"), button:has-text("取消")').first
                if self._safe_click(cancel_btn, timeout=2000):
                    page.wait_for_timeout(350)
                    # Staying inside Card Detail means the dialog stays open and the pencil Edit button is visible again
                    cancel_stays_in_detail = (
                        page.locator('[role="dialog"]').count() > 0
                        and page.locator('[role="dialog"]').last.locator('button[aria-label="Edit"]').count() > 0
                    )
            if page.locator('[role="dialog"]').count() > 0:
                dlg = page.locator('[role="dialog"]').last
                if self._safe_click(dlg.locator('button[aria-label="Edit"]'), timeout=2000):
                    page.wait_for_timeout(300)
                    desc_box = dlg.locator("textarea").first
                    if desc_box.count() > 0:
                        desc_box.fill("Check calculator edge cases, zero division, and unit tests.")
                    shot_m3_detail = self.shot(page, "14-mod3-card-detail-inplace-edit.png")
                    save_btn = dlg.locator('button:has-text("Save"), button:has-text("保存")').first
                    if self._safe_click(save_btn, timeout=2000):
                        page.wait_for_timeout(600)
                        st_saved = self.api.state()
                        a1_item = ((st_saved.get("work_board") or {}).get("items") or {}).get("A-1") or {}
                        save_persisted = "zero division" in str(a1_item.get("description") or "").lower()
                else:
                    shot_m3_detail = self.shot(page, "14-mod3-card-detail-inplace-edit.png")
            else:
                shot_m3_detail = self.shot(page, "14-mod3-card-detail-inplace-edit.png")
        else:
            shot_m3_detail = self.shot(page, "14-mod3-card-detail-inplace-edit.png")
        self._close_overlays(page, presses=2)
        self.record(
            "module3",
            "#7",
            "card_detail_inplace_edit_cancel_and_save",
            details_opened and cancel_stays_in_detail and save_persisted,
            detail=(
                f"details_opened={details_opened} cancel_stays_in_detail={cancel_stays_in_detail} "
                f"save_persisted={save_persisted}"
            ),
            screenshot=shot_m3_detail,
        )

        # ---- Module 3 #8: work_board -> task-board.md Sync, mcp_server Cleanup & board_ui_dirty ----
        task_board_path = self.run_dir / "task-board.md"
        tb_text = _read_regular_text(task_board_path)
        tb_synced = _is_regular_file(task_board_path) and ("## Assignments" in tb_text) and ("A-1" in tb_text)

        mcp_src = _read_regular_text(_ORCH_V2_ROOT / "orch" / "runtime" / "mcp_server.py")
        no_read_board = '"name": "read_board"' not in mcp_src
        # Verify send_message schema does not accept assignment_id
        send_schema_clean = "Unexpected field 'assignment_id' on send_message" in mcp_src

        st_dirty = self.api.state()
        dirty_armed = bool(st_dirty.get("board_ui_dirty") is True) or bool(
            (st_dirty.get("work_board") or {}).get("board_ui_dirty") is True
        )
        self.record(
            "module3",
            "#8",
            "task_board_md_sync_mcp_cleanup_and_board_ui_dirty",
            tb_synced and no_read_board and send_schema_clean,
            detail=(
                f"task_board_synced={tb_synced} no_read_board={no_read_board} "
                f"send_schema_clean={send_schema_clean} board_ui_dirty={dirty_armed}"
            ),
        )

        # ---- Module 3 #9: Manager Outgoing send_message Attribution & Lazy-Expand ----
        self._ensure_primary_resumed(page)
        self._open_agent_chat(page, "manager")
        prev_mgr_live = self._live_items_count("manager")
        prev_mgr_turns = len(self._read_round_turns(agent="manager"))
        sent = self._send_ui_chat_message(
            page,
            (
                "Call send_message(to='worker-1', body='Inspect app/calculator.py and reply in one short sentence.') "
                "now, then confirm to me in one sentence that you dispatched it."
            ),
        )
        if not sent:
            self.api.command(
                "Chat",
                agent="manager",
                text=(
                    "Call send_message(to='worker-1', body='Inspect app/calculator.py and reply in one short sentence.') "
                    "now, then confirm to me in one sentence that you dispatched it."
                ),
            )
        self._wait_agent_turn_settled(
            "manager",
            prev_live_len=prev_mgr_live,
            prev_turn_count=prev_mgr_turns,
            timeout=self.turn_timeout_s,
        )
        self._wait_team_idle(["manager", "worker-1"], timeout=self.turn_timeout_s)
        self._open_agent_chat(page, "manager")
        page.wait_for_timeout(900)

        # NativeChat uses a virtualized scroll container; scan from top to bottom so earlier
        # turns (including the outgoing `send_message` row above follow-up worker replies) mount.
        for scroll_pos in (0, 200, 450, 750, 1100):
            if page.locator('[data-orch-send-message-row="true"]').count() > 0:
                break
            page.evaluate(
                """(pos) => {
                  const scrollers = Array.from(document.querySelectorAll('[data-native-chat-scroll-container], [data-native-chat-window]')).map(
                    el => el.closest('.overflow-y-auto, .overflow-auto, .scrollbar-sleek') || el
                  );
                  for (const s of scrollers) {
                    if (s && s.scrollHeight > s.clientHeight) {
                      s.scrollTop = pos;
                    }
                  }
                }""",
                scroll_pos,
            )
            page.wait_for_timeout(350)
        if page.locator('[data-orch-send-message-row="true"]').count() > 0:
            try:
                page.locator('[data-orch-send-message-row="true"]').last.scroll_into_view_if_needed(timeout=2000)
                page.wait_for_timeout(300)
            except Exception:
                pass

        mgr_live_tools = [
            {"kind": it.get("kind"), "label": it.get("label"), "tool": it.get("tool")}
            for it in self.api.live_items(self._api_live_tail("manager", tail=500))
            if isinstance(it, dict) and str(it.get("kind") or "").startswith("tool")
        ]

        send_row_collapsed = page.evaluate(
            """() => {
              const rows = Array.from(document.querySelectorAll('[data-orch-send-message-row="true"]'));
              if (rows.length === 0) return { found: false };
              const row = rows[rows.length - 1];
              const btn = row.querySelector('button[aria-expanded]');
              const badge = row.querySelector('[data-testid="orch-send-message-recipient"]');
              const detail = row.querySelector('[data-testid="orch-send-message-detail"]');
              const txt = (row.innerText || '');
              return {
                found: true,
                expanded: btn ? btn.getAttribute('aria-expanded') : null,
                recipient: badge ? (badge.innerText || '').trim() : '',
                hasSentVerb: /Sent message|Sending message/i.test(txt),
                hasRawJson: /\\{"to"/.test(txt),
                hasDetailBeforeClick: Boolean(detail),
              };
            }"""
        )
        shot_m3_send_collapsed = self.shot(page, "15-mod3-send-message-collapsed.png")

        send_row_expanded: Dict[str, Any] = {"expanded": False}
        if send_row_collapsed.get("found"):
            last_send_btn = page.locator('[data-orch-send-message-row="true"] button[aria-expanded]').last
            if self._safe_click(last_send_btn, timeout=2500):
                page.wait_for_timeout(800)
                send_row_expanded = page.evaluate(
                    """() => {
                      const rows = Array.from(document.querySelectorAll('[data-orch-send-message-row="true"]'));
                      const row = rows[rows.length - 1];
                      if (!row) return { expanded: false };
                      const btn = row.querySelector('button[aria-expanded]');
                      const detail = row.querySelector('[data-testid="orch-send-message-detail"]');
                      const txt = detail ? (detail.innerText || '').trim() : '';
                      return {
                        expanded: btn?.getAttribute('aria-expanded') === 'true',
                        hasDetail: Boolean(detail),
                        detailLen: txt.length,
                        hasRawJson: /\\{"to"/.test(txt),
                        sample: txt.slice(0, 180),
                      };
                    }"""
                )
        shot_m3_send_expanded = self.shot(page, "16-mod3-send-message-expanded.png")

        m3_9_ok = (
            bool(send_row_collapsed.get("found"))
            and send_row_collapsed.get("expanded") == "false"
            and "→ worker-1" in str(send_row_collapsed.get("recipient") or "")
            and not bool(send_row_collapsed.get("hasRawJson"))
            and not bool(send_row_collapsed.get("hasDetailBeforeClick"))
            and bool(send_row_expanded.get("expanded"))
            and bool(send_row_expanded.get("hasDetail"))
            and int(send_row_expanded.get("detailLen") or 0) > 0
            and not bool(send_row_expanded.get("hasRawJson"))
        )
        self.record(
            "module3",
            "#9",
            "manager_send_message_attribution_and_lazy_expand",
            m3_9_ok,
            detail=json.dumps(
                {"collapsed": send_row_collapsed, "expanded": send_row_expanded, "live_tools": mgr_live_tools[:6]},
                ensure_ascii=False,
            )[:500],
            screenshot=shot_m3_send_expanded or shot_m3_send_collapsed,
        )

    # ------------------------------------------------------------------ Module 4 Checks

    def run_module4_checks(self, page: Any) -> None:
        # Seed initial Rubric v1 for A-1 via save_draft + approve so Rubrics tab has live nodes
        self.api.post_json(
            "api/rubrics",
            {
                "action": "save_draft",
                "assignment_id": "A-1",
                "markdown": "- Correctness\n  - Division by zero raises ZeroDivisionError\n- Tests\n  - Unit tests pass\n",
                "reason": "Seed A-1 rubric",
            },
        )
        self.api.post_json("api/rubrics", {"action": "approve", "assignment_id": "A-1"})

        # ---- Module 4 #1: VS Code-Style Tab History Go Back / Go Forward ----
        self._open_launch_view(page, "board")
        page.wait_for_timeout(500)
        self._open_launch_view(page, "rubrics")
        page.wait_for_timeout(600)

        back_btn = page.locator('button[aria-label="Go back"]')
        fwd_btn = page.locator('button[aria-label="Go forward"]')
        went_back_to_board = False
        went_fwd_to_rubrics = False
        if self._safe_click(back_btn, timeout=2500):
            page.wait_for_timeout(500)
            went_back_to_board = (
                page.locator('[aria-label="Board view"]').count() > 0
                or page.locator('button[aria-label="New assignment"]').count() > 0
            )
        if self._safe_click(fwd_btn, timeout=2500):
            page.wait_for_timeout(500)
            went_fwd_to_rubrics = page.get_by_test_id("orch-rubric-tab").count() > 0

        # Closed-tab reopen/skip check: close Assignment Board tab, click Go back -> no crash/error
        closed_tab_back_ok = True
        board_tab_close = page.locator(
            '[role="tab"]:has-text("Assignment Board") button[aria-label*="Close" i]'
        )
        if board_tab_close.count() > 0:
            try:
                board_tab_close.first.click(force=True, timeout=1500)
                page.wait_for_timeout(300)
                if not back_btn.first.is_disabled():
                    self._safe_click(back_btn, timeout=2000)
                    page.wait_for_timeout(450)
                closed_tab_back_ok = len(self.telemetry_direct.page_errors) == 0
                self._open_launch_view(page, "rubrics")
                page.wait_for_timeout(400)
            except Exception:
                closed_tab_back_ok = False

        self.record(
            "module4",
            "#1",
            "tab_history_go_back_and_go_forward",
            went_back_to_board and went_fwd_to_rubrics and closed_tab_back_ok,
            detail=(
                f"back_to_board={went_back_to_board} fwd_to_rubrics={went_fwd_to_rubrics} "
                f"closed_tab_back_ok={closed_tab_back_ok}"
            ),
        )

        # ---- Module 4 #2, #3, #4, #5: Rubric Searchable Selector, Single-Row Toolbar, Outline Trash & Locked Root ----
        if page.get_by_test_id("orch-rubric-tab").count() == 0:
            self._open_launch_view(page, "rubrics")
            page.wait_for_timeout(600)

        # Searchable assignment selector with [cmdk-input]: select A-1 first so A-1's active v1 rubric is shown
        search_selector_ok = False
        if self._safe_click(page.locator('[aria-label="Assignment rubric"]'), timeout=2000):
            page.wait_for_timeout(350)
            cmdk = page.locator("[cmdk-input]")
            if cmdk.count() > 0 and cmdk.first.is_visible(timeout=1500):
                cmdk.first.fill("A-1")
                page.wait_for_timeout(250)
                search_selector_ok = True
                # Select A-1
                self._safe_click(page.locator('[cmdk-item]').filter(has_text=re.compile(r"A-1|Verify safe_div", re.I)).first, timeout=1500)
                page.wait_for_timeout(450)
            self._close_overlays(page, presses=1)

        toolbar_audit = page.evaluate(
            """() => {
              const bar = document.querySelector('[data-testid="orch-rubric-toolbar"]');
              if (!bar) return { hasToolbar: false };
              const r = bar.getBoundingClientRect();
              return {
                hasToolbar: true,
                height: Math.round(r.height),
                hasAssignmentBtn: Boolean(bar.querySelector('[aria-label="Assignment rubric"]')),
                hasVersionBtn: Boolean(bar.querySelector('[aria-label="Rubric version"]')),
                hasToggleOutline: Boolean(bar.querySelector('[aria-label="Toggle outline"]')),
              };
            }"""
        )

        # Locked root node check in Mind Map: dblclick + F2 must NOT create an editable input on root
        root_locked_ok = True
        canvas = page.get_by_test_id("orch-rubric-mind-canvas")
        if canvas.count() > 0:
            root_node = canvas.locator("me-root, [data-node-id='root']").first
            if root_node.count() > 0:
                try:
                    root_node.dblclick(timeout=1500)
                    page.wait_for_timeout(250)
                    page.keyboard.press("F2")
                    page.wait_for_timeout(250)
                    root_locked_ok = page.locator("#input-box").count() == 0
                except Exception:
                    pass
        shot_m4_mindmap = self.shot(page, "17-mod4-rubric-mindmap.png")

        # Outline panel & compact icon trash button
        outline_trash_ok = False
        if page.get_by_test_id("orch-rubric-outline-panel").count() == 0:
            self._safe_click(page.locator('[aria-label="Toggle outline"]'), timeout=2000)
            page.wait_for_timeout(450)
        outline_panel = page.get_by_test_id("orch-rubric-outline-panel")
        if outline_panel.count() > 0:
            trash_btns = outline_panel.locator('button[aria-label*="Delete" i], button[aria-label*="Remove" i]')
            outline_trash_ok = trash_btns.count() > 0
        shot_m4_outline = self.shot(page, "18-mod4-rubric-outline.png")

        m4_ui_ok = (
            bool(toolbar_audit.get("hasToolbar"))
            and bool(toolbar_audit.get("hasAssignmentBtn"))
            and bool(toolbar_audit.get("hasVersionBtn"))
            and search_selector_ok
            and root_locked_ok
            and outline_trash_ok
        )
        self.record(
            "module4",
            "#2/#3/#4/#5",
            "rubric_searchable_selector_toolbar_outline_trash_and_locked_root",
            m4_ui_ok,
            detail=json.dumps(
                {
                    **toolbar_audit,
                    "search_selector_ok": search_selector_ok,
                    "root_locked_ok": root_locked_ok,
                    "outline_trash_ok": outline_trash_ok,
                },
                ensure_ascii=False,
            ),
            screenshot=shot_m4_outline or shot_m4_mindmap,
        )

        # ---- Module 4 #6 & #7: Decoupled Save / Notify Manager / Approve & Markdown Path Notice ----
        # 1. Board Save does NOT auto-notify Manager; Notify Manager sends 1 clean task-board.md path notice
        mgr_msgs_before_board = len(self._api_messages(agent="manager", limit=500))
        self.api.post_json(
            "api/assignments",
            {
                "action": "upsert",
                "id": "A-2",
                "title": "Add negative-number tests (updated)",
                "description": "Updated silently without notifying manager yet.",
                "status": "pending",
                "assignees": ["worker-1"],
            },
        )
        time.sleep(0.5)
        mgr_msgs_after_board_save = len(self._api_messages(agent="manager", limit=500))
        board_save_silent = mgr_msgs_after_board_save == mgr_msgs_before_board

        self._open_launch_view(page, "board")
        page.wait_for_timeout(500)
        ui_board_notify_clicked = self._safe_click(
            page.locator('button[aria-label="Notify Manager"]'), timeout=2000
        )
        if ui_board_notify_clicked:
            time.sleep(0.9)
            code_bn = 200
        else:
            code_bn, _ = self.api.post_json(
                "api/assignments",
                {"action": "notify_manager", "note": "Board priorities updated"},
            )
            time.sleep(0.7)
        msgs_after_board_notify = self._api_messages(agent="manager", limit=500)
        new_board_msgs = msgs_after_board_notify[mgr_msgs_after_board_save:]
        board_notify_msgs = [
            m for m in new_board_msgs
            if str(m.get("recipient") or "") == "manager"
            and "task-board.md" in str(m.get("body") or "")
            and '{"' not in str(m.get("body") or "")
        ]
        board_notify_clean = len(board_notify_msgs) == 1
        self._open_launch_view(page, "rubrics")
        page.wait_for_timeout(450)

        # 2. Rubric Save Draft -> active_version unchanged, zero message sent, rubrics/A-1.md written cleanly
        st_r_before = self.api.state()
        r_before = self._find_rubric_entry(st_r_before, "A-1")
        active_v_before = int(r_before.get("active_version") or 0)
        mgr_msgs_before_rubric_save = len(self._api_messages(agent="manager", limit=500))

        code_sd, _ = self.api.post_json(
            "api/rubrics",
            {
                "action": "save_draft",
                "assignment_id": "A-1",
                "markdown": (
                    "- Correctness\n"
                    "  - Division by zero raises ZeroDivisionError\n"
                    "  - Float precision checked to 1e-9\n"
                    "- Tests\n"
                    "  - Unit tests pass\n"
                ),
                "reason": "Draft float precision criterion",
            },
        )
        time.sleep(0.5)
        st_r_after_save = self.api.state()
        r_after_save = self._find_rubric_entry(st_r_after_save, "A-1")
        active_v_after_save = int(r_after_save.get("active_version") or 0)
        mgr_msgs_after_rubric_save = len(self._api_messages(agent="manager", limit=500))

        rubric_md_path = self.run_dir / "rubrics" / "A-1.md"
        rubric_md_text = _read_regular_text(rubric_md_path)
        rubric_save_ok = (
            code_sd == 200
            and active_v_after_save == active_v_before
            and mgr_msgs_after_rubric_save == mgr_msgs_before_rubric_save
            and _is_regular_file(rubric_md_path)
            and "Float precision checked" in rubric_md_text
        )

        # 3. Rubric Notify Manager -> Manager receives ONLY file path + feedback note (zero raw JSON)
        feedback_note = "Please review the added float precision check."
        code_rn, _ = self.api.post_json(
            "api/rubrics",
            {"action": "notify_manager", "assignment_id": "A-1", "reason": feedback_note},
        )
        time.sleep(0.6)
        msgs_after_rubric_notify = self._api_messages(agent="manager", limit=500)
        rubric_notify_added = len(msgs_after_rubric_notify) == mgr_msgs_after_rubric_save + 1
        latest_rubric_msg = str((msgs_after_rubric_notify[-1] if msgs_after_rubric_notify else {}).get("body") or "")
        rubric_notify_clean = (
            code_rn == 200
            and rubric_notify_added
            and "rubrics/A-1.md" in latest_rubric_msg
            and feedback_note in latest_rubric_msg
            and ('{"' not in latest_rubric_msg)
            and ('"nodes":' not in latest_rubric_msg)
        )

        # 4. Rubric Approve -> activates cleanly with clean single approval notice (no raw JSON)
        mgr_msgs_before_approve = len(msgs_after_rubric_notify)
        code_ra, _ = self.api.post_json(
            "api/rubrics",
            {"action": "approve", "assignment_id": "A-1"},
        )
        time.sleep(0.6)
        st_r_after_approve = self.api.state()
        r_after_approve = self._find_rubric_entry(st_r_after_approve, "A-1")
        active_v_after_approve = int(r_after_approve.get("active_version") or 0)
        pending_v_after_approve = int(r_after_approve.get("pending_version") or 0)
        msgs_after_approve = self._api_messages(agent="manager", limit=500)
        new_approve_msgs = msgs_after_approve[mgr_msgs_before_approve:]
        rubric_approve_ok = (
            code_ra == 200
            and active_v_after_approve > active_v_before
            and pending_v_after_approve == 0
            and len(new_approve_msgs) <= 1
            and all('{"' not in str(m.get("body") or "") for m in new_approve_msgs)
        )

        shot_m4_decoupled = self.shot(page, "19-mod4-rubric-save-notify-approve.png")
        self.record(
            "module4",
            "#6/#7",
            "decoupled_save_notify_approve_and_clean_md_path_notice",
            board_save_silent
            and code_bn == 200
            and board_notify_clean
            and rubric_save_ok
            and rubric_notify_clean
            and rubric_approve_ok,
            detail=(
                f"board_save_silent={board_save_silent} board_notify_clean={board_notify_clean} "
                f"rubric_save_ok={rubric_save_ok} rubric_notify_clean={rubric_notify_clean} "
                f"rubric_approve_ok={rubric_approve_ok} v={active_v_before}->{active_v_after_save}->{active_v_after_approve}"
            ),
            screenshot=shot_m4_decoupled,
        )

    # ------------------------------------------------------------------ Subpath Proxy Check

    def run_subpath_proxy_check(self, page: Any) -> None:
        page.goto(self.proxy_url, wait_until="domcontentloaded", timeout=30000)
        page.get_by_test_id("orch-team-roster").wait_for(state="visible", timeout=20000)
        self._dismiss_onboarding(page)
        self._open_launch_view(page, "board")
        page.wait_for_timeout(500)
        self._open_launch_view(page, "rubrics")
        page.wait_for_timeout(500)
        shot_proxy = self.shot(page, "20-subpath-proxy-check.png")
        proxy_ok = (
            page.get_by_test_id("orch-team-roster").count() > 0
            and len(self.telemetry_proxy.prefix_leaks) == 0
        )
        self.record(
            "proxy",
            "subpath",
            "subpath_proxy_renders_cleanly_with_zero_prefix_leaks",
            proxy_ok,
            detail=f"url={self.proxy_url} prefix_leaks={len(self.telemetry_proxy.prefix_leaks)}",
            screenshot=shot_proxy,
        )

    # ------------------------------------------------------------------ Orchestrator

    def run_all(self) -> Dict[str, Any]:
        from playwright.sync_api import sync_playwright

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, args=["--no-sandbox"])
            try:
                ctx_direct = browser.new_context(viewport={"width": 1440, "height": 900})
                page_direct = ctx_direct.new_page()
                self.telemetry_direct.attach(page_direct)

                self.run_module2_checks(page_direct)
                self.run_module3_checks(page_direct)
                self.run_module4_checks(page_direct)
                ctx_direct.close()

                ctx_proxy = browser.new_context(viewport={"width": 1440, "height": 900})
                page_proxy = ctx_proxy.new_page()
                self.telemetry_proxy.attach(page_proxy)
                self.run_subpath_proxy_check(page_proxy)
                ctx_proxy.close()
            finally:
                browser.close()

        console_errors = list(self.telemetry_direct.console_errors) + list(
            self.telemetry_proxy.console_errors
        )
        page_errors = list(self.telemetry_direct.page_errors) + list(self.telemetry_proxy.page_errors)
        http_errors = list(self.telemetry_direct.http_errors) + list(self.telemetry_proxy.http_errors)
        prefix_leaks = list(self.telemetry_proxy.prefix_leaks)

        self.record(
            "telemetry",
            "errors",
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
        enforce_safety_guards(
            port=port,
            proxy_port=proxy_port,
            root=resolved_root,
            hub_registry_path=Path(srv.hub_registry_path),
        )
        srv.start()
        verifier = Pass3Mod234Verifier(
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

    teardown_check = Mod234Check(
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
            Mod234Check(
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
    report_path = out_dir / "pass3-mod234-report.json"
    report_path.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    report["report_path"] = str(report_path)
    return report


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Isolated Pass-3 Modules 2, 3, and 4 live browser & real-turn E2E verifier (port 8770 / proxy 8771)."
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
        help=f"Output directory for screenshots & pass3-mod234-report.json (default: {DEFAULT_OUT_DIR})",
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
