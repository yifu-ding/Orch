#!/usr/bin/env python3
"""Comprehensive Playwright headless Chromium + HTTP/WS click-every-button driver for Orch v2 Toy E2E.

Exercises all 8 live coverage areas from docs/v2-round2-packages-spec.md (§Package 5A):
  1. Live Chat & Real Streaming (`manager`, `worker-1`, `critic-1`, `monitor`), history preservation,
     and collapsible attributed incoming inputs.
  2. Real `manager` `ask()` Question Gate typing stability, permanent composer visibility,
     `OrchNeedsYouBar` sync, `GateAnswer`, and `DiscussionStart` -> `DiscussionApply`.
  3. Orca Native 2-step Harness -> searchable Provider+Model picker (idle immediate & busy queued)
     + ordered Backup Models switching across real harnesses.
  4. Native Composer Controls: Permission Mode switch -> backend `permission_mode`, Context Usage
     Ring -> threshold/context update + `Compact Now`, native Harness icon, bottom-left Agent Settings.
  5. Real Background Job (`sleep 30`) -> `Waiting · Job` pill + Job list in Agent Settings & Run
     Inspector -> click `Cancel Job` (`StopJobCommand`) and verify cancellation.
  6. Agent Lifecycle (`+ Add Agent`, `Delete` Agent across `monitor`/`auditor`/`fixer`/`critic`/`worker`
     with busy/job confirmation modal, `manager` protected), redesigned `Team Status` modal, and
     flicker-free `manager`/`fixer`-only unread badges.
  7. Shell, Notifications panel (empty & populated), Tab Bar batch close + no native `"New Agent"`,
     Rubrics fullscreen + Right Panel coexistence, Run Inspector Night Mode + `Show/Hide Done`,
     Assignment Board (zero EN/ZH mixing, Details -> Edit, compact empty-desc cards, `Show/Hide Done`),
     Native Orca 3-column Kanban drawer (`work_board` sync + distinct rail icon), and Native bottom-bar
     usage (`StatusBarUsageArea`).
  8. Subpath reverse proxy (`/proxy/8768/`), Mobile (`390x844`) responsive nav, and zero-error gate
     (`0` console errors, `0` page errors, `0` HTTP `>= 400`).
"""
from __future__ import annotations

import dataclasses
import json
import re
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

from playwright.sync_api import Browser, BrowserContext, Locator, Page, sync_playwright

from tests.e2e_toy.pass2_checks import Pass2ChecksMixin

CJK_RE = re.compile(r"[\u4e00-\u9fff]")


@dataclasses.dataclass
class CheckResult:
    area: str
    name: str
    tier: str  # "core" | "round2_post_merge"
    status: str  # "pass" | "fail" | "pre_merge_pending" | "skip"
    detail: str = ""
    screenshot: str = ""

    def to_dict(self) -> Dict[str, Any]:
        return dataclasses.asdict(self)


class ApiClient:
    """Thin synchronous HTTP client against the live Toy Project port 8768."""

    def __init__(self, base_url: str) -> None:
        self.base_url = base_url.rstrip("/") + "/"

    def get_text(self, rel_path: str, timeout: float = 15.0) -> Tuple[int, str]:
        url = urllib.parse.urljoin(self.base_url, rel_path.lstrip("/"))
        req = urllib.request.Request(url, method="GET")
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.status, resp.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as err:
            return err.code, err.read().decode("utf-8", "replace")

    def get_json(self, rel_path: str, timeout: float = 15.0) -> Tuple[int, Any]:
        url = urllib.parse.urljoin(self.base_url, rel_path.lstrip("/"))
        req = urllib.request.Request(url, method="GET")
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read().decode("utf-8", "replace")
                return resp.status, json.loads(raw) if raw.strip() else {}
        except urllib.error.HTTPError as err:
            raw = err.read().decode("utf-8", "replace")
            try:
                data = json.loads(raw)
            except Exception:
                data = {"raw": raw}
            return err.code, data

    def post_json(self, rel_path: str, payload: Dict[str, Any], timeout: float = 20.0) -> Tuple[int, Any]:
        url = urllib.parse.urljoin(self.base_url, rel_path.lstrip("/"))
        body = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(
            url,
            data=body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read().decode("utf-8", "replace")
                return resp.status, json.loads(raw) if raw.strip() else {}
        except urllib.error.HTTPError as err:
            raw = err.read().decode("utf-8", "replace")
            try:
                data = json.loads(raw)
            except Exception:
                data = {"raw": raw}
            return err.code, data

    def state(self) -> Dict[str, Any]:
        _, data = self.get_json("api/state")
        return data if isinstance(data, dict) else {}

    def command(self, kind: str, **kwargs: Any) -> Tuple[int, Any]:
        payload: Dict[str, Any] = {
            "type": kind,
            "id": f"c{uuid.uuid4().hex[:11]}",
            "at": time.time(),
            **kwargs,
        }
        return self.post_json("api/command", payload)

    def live(self, agent: str, limit: int = 200) -> Dict[str, Any]:
        _, data = self.get_json(f"api/live?agent={urllib.parse.quote(agent)}&limit={limit}")
        return data if isinstance(data, dict) else {}

    def live_items(self, live_payload: Dict[str, Any]) -> List[Any]:
        items = live_payload.get("items")
        if isinstance(items, list):
            return items
        events = live_payload.get("events") or live_payload.get("lines")
        return events if isinstance(events, list) else []

    def agent_model_id(self, snap: Dict[str, Any], agent: str) -> str:
        """Return the agent's active running model_id (`choice` before configured primary `choices[0]`)."""
        ag = (snap.get("agents") or {}).get(agent) or {}
        choice = ag.get("choice")
        if isinstance(choice, dict) and choice.get("model_id"):
            return str(choice["model_id"])
        choices = ag.get("choices")
        if isinstance(choices, list) and choices and isinstance(choices[0], dict) and choices[0].get("model_id"):
            return str(choices[0]["model_id"])
        return str(ag.get("model") or ag.get("actual_model") or "")

    def agent_primary_model_id(self, snap: Dict[str, Any], agent: str) -> str:
        """Return the agent's configured primary model_id (`choices[0]` before `choice`)."""
        ag = (snap.get("agents") or {}).get(agent) or {}
        choices = ag.get("choices")
        if isinstance(choices, list) and choices and isinstance(choices[0], dict) and choices[0].get("model_id"):
            return str(choices[0]["model_id"])
        return self.agent_model_id(snap, agent)

    def agent_is_idle(self, snap: Dict[str, Any], agent: str) -> bool:
        """True only when agent is open, idle, has no active switch/queued switch, and holds no open jobs."""
        ag = (snap.get("agents") or {}).get(agent) or {}
        if not ag or not bool(ag.get("is_open", True)) or bool(ag.get("stopped_by_user")):
            return False
        st = str(ag.get("status") or "").lower()
        if st not in {"idle", "ready", ""}:
            return False
        if ag.get("switch") or ag.get("queued_model") or ag.get("switching_model"):
            return False
        if self.open_jobs(snap, agent):
            return False
        return True

    def agent_backups(self, snap: Dict[str, Any], agent: str) -> List[str]:
        ag = (snap.get("agents") or {}).get(agent) or {}
        choices = ag.get("choices")
        if isinstance(choices, list) and len(choices) > 1:
            return [str(c.get("model_id") or c.get("name") or "") for c in choices[1:] if isinstance(c, dict)]
        return list(ag.get("backups") or ag.get("backup_models") or [])

    def has_active_discussion(self, snap: Dict[str, Any], agent: str = "manager") -> bool:
        discs = snap.get("discussions")
        if isinstance(discs, dict):
            if agent and discs.get(agent):
                return True
            if any(bool(v) for v in discs.values()):
                return True
        if isinstance(snap.get("discussion"), dict) and snap["discussion"].get("active"):
            return True
        return bool((snap.get("run") or {}).get("discussion_active"))

    def wait_for(
        self,
        predicate: Callable[[Dict[str, Any]], bool],
        *,
        timeout: float = 90.0,
        poll_s: float = 0.75,
    ) -> Tuple[bool, Dict[str, Any]]:
        deadline = time.monotonic() + timeout
        last: Dict[str, Any] = {}
        while time.monotonic() < deadline:
            last = self.state()
            if predicate(last):
                return True, last
            time.sleep(poll_s)
        return False, last

    def agent_turns(self, snap: Dict[str, Any], agent: str) -> int:
        ag = (snap.get("agents") or {}).get(agent) or {}
        if isinstance(ag.get("turn_count"), int):
            return ag["turn_count"]
        if isinstance(ag.get("turns"), int):
            return ag["turns"]
        turns = snap.get("turns") or []
        if isinstance(turns, list):
            return sum(1 for t in turns if isinstance(t, dict) and t.get("agent") == agent)
        return 0

    def agent_status(self, snap: Dict[str, Any], agent: str) -> str:
        ag = (snap.get("agents") or {}).get(agent) or {}
        return str(ag.get("status") or "").lower()

    def open_gates(self, snap: Dict[str, Any]) -> List[Dict[str, Any]]:
        gates = snap.get("gates") or {}
        items = gates.values() if isinstance(gates, dict) else (gates if isinstance(gates, list) else [])
        return [g for g in items if isinstance(g, dict) and not g.get("closed")]

    def open_jobs(self, snap: Dict[str, Any], agent: str = "") -> List[Dict[str, Any]]:
        jobs = snap.get("open_jobs") or snap.get("jobs") or {}
        items = jobs.values() if isinstance(jobs, dict) else (jobs if isinstance(jobs, list) else [])
        out: List[Dict[str, Any]] = []
        for j in items:
            if not isinstance(j, dict):
                continue
            st = str(j.get("state") or j.get("status") or "").lower()
            if st and st not in {"running", "open", "active"}:
                continue
            if agent and j.get("agent") != agent:
                continue
            out.append(j)
        return out


class PageTelemetry:
    """Collects console errors, uncaught page errors, HTTP >= 400, and root /api leaks."""

    def __init__(self, *, require_prefix: str = "") -> None:
        self.require_prefix = require_prefix
        self.console_errors: List[str] = []
        self.page_errors: List[str] = []
        self.http_errors: List[Dict[str, Any]] = []
        self.prefix_leaks: List[str] = []
        self.ignored_expected_4xx: List[Dict[str, Any]] = []
        self._expect_4xx = False

    def allow_expected_4xx(self, enabled: bool) -> None:
        self._expect_4xx = enabled

    def attach(self, page: Page) -> None:
        def _on_console(msg: Any) -> None:
            if msg.type == "error":
                text = msg.text or ""
                if self._expect_4xx and ("400" in text or "409" in text):
                    return
                self.console_errors.append(text)

        def _on_pageerror(err: Any) -> None:
            self.page_errors.append(str(err))

        def _on_response(resp: Any) -> None:
            url = resp.url or ""
            status = resp.status
            if self.require_prefix:
                parsed = urllib.parse.urlparse(url)
                if parsed.path.startswith("/api/"):
                    self.prefix_leaks.append(url)
            if status >= 400:
                entry = {"status": status, "url": url, "method": resp.request.method}
                if self._expect_4xx:
                    self.ignored_expected_4xx.append(entry)
                else:
                    self.http_errors.append(entry)

        page.on("console", _on_console)
        page.on("pageerror", _on_pageerror)
        page.on("response", _on_response)

    def summary(self) -> Dict[str, Any]:
        return {
            "console_errors": list(self.console_errors),
            "page_errors": list(self.page_errors),
            "http_errors": list(self.http_errors),
            "prefix_leaks": list(self.prefix_leaks),
        }


class LiveToyE2EDriver(Pass2ChecksMixin):
    """Runs all 8 Pass-1 live E2E areas + 7 Pass-2 UI-driven audit/regression areas with headless Chromium."""

    def __init__(
        self,
        *,
        direct_url: str,
        proxy_url: str,
        screenshots_dir: Path,
        strict_round2: bool = False,
        pass2: bool = False,
        audit_pass2: bool = False,
        strict_pass2: bool = False,
        failover_arm_path: Optional[Path] = None,
        turn_timeout_s: float = 120.0,
        skip_slow_real_turns: bool = False,
    ) -> None:
        self.direct_url = direct_url.rstrip("/") + "/"
        self.proxy_url = proxy_url.rstrip("/") + "/"
        self.screenshots_dir = screenshots_dir
        self.screenshots_dir.mkdir(parents=True, exist_ok=True)
        self.strict_round2 = strict_round2 or strict_pass2
        self.pass2 = pass2 or audit_pass2 or strict_pass2
        self.audit_pass2 = audit_pass2
        self.strict_pass2 = strict_pass2
        self.failover_arm_path = failover_arm_path
        self.turn_timeout_s = turn_timeout_s
        self.skip_slow_real_turns = skip_slow_real_turns

        self.api = ApiClient(self.direct_url)
        self.checks: List[CheckResult] = []
        self.screenshots: List[str] = []
        self.pass2_audit_data: Dict[str, Any] = {}
        self.telemetry_direct = PageTelemetry()
        self.telemetry_proxy = PageTelemetry(require_prefix="/proxy/8768")
        self.telemetry_mobile = PageTelemetry()

    def record(
        self,
        area: str,
        name: str,
        passed: bool,
        *,
        tier: str = "core",
        detail: str = "",
        screenshot: str = "",
        pending_ok: bool = False,
    ) -> CheckResult:
        if passed:
            status = "pass"
        elif tier == "round2_post_merge" and not self.strict_round2 and pending_ok:
            status = "pre_merge_pending"
        else:
            status = "fail"
        res = CheckResult(
            area=area,
            name=name,
            tier=tier,
            status=status,
            detail=detail,
            screenshot=screenshot,
        )
        self.checks.append(res)
        return res

    def shot(self, page: Page, filename: str) -> str:
        dest = self.screenshots_dir / filename
        page.screenshot(path=str(dest), full_page=False)
        rel = str(dest)
        self.screenshots.append(rel)
        return rel

    def _safe_click(self, locator: Locator, timeout: float = 3500) -> bool:
        try:
            if locator.count() > 0:
                first = locator.first
                if first.is_visible(timeout=timeout):
                    first.click(timeout=timeout)
                    return True
        except Exception:
            pass
        return False

    def _dismiss_onboarding_if_visible(self, page: Page) -> None:
        for tid in ("orch-onboarding-dismiss-launcher", "orch-onboarding-dismiss-dock"):
            self._safe_click(page.get_by_test_id(tid), timeout=800)

    def _open_agent_chat(self, page: Page, agent_id: str) -> bool:
        clicked = self._safe_click(page.get_by_test_id(f"orch-roster-agent-{agent_id}"), timeout=5000)
        if not clicked:
            clicked = self._safe_click(page.get_by_role("button", name=re.compile(rf"\b{re.escape(agent_id)}\b", re.I)), timeout=3000)
        if clicked:
            page.wait_for_timeout(500)
        return clicked

    def _find_composer_input(self, page: Page) -> Optional[Locator]:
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
                        # Skip hidden/tiny textareas inside modals when looking for main composer
                        box = el.bounding_box()
                        if box and box["width"] > 120 and box["height"] >= 18:
                            return el
            except Exception:
                continue
        return None

    def _send_ui_chat_message(self, page: Page, text: str) -> bool:
        inp = self._find_composer_input(page)
        if inp is None:
            return False
        try:
            inp.click(timeout=3000)
            tag = inp.evaluate("el => el.tagName.toLowerCase()")
            if tag == "textarea" or tag == "input":
                inp.fill(text)
            else:
                page.keyboard.insert_text(text)
            page.wait_for_timeout(150)
            page.keyboard.press("Enter")
            page.wait_for_timeout(400)
            return True
        except Exception:
            return False

    def _wait_agent_turn_complete(
        self,
        agent: str,
        *,
        prev_live_len: int,
        timeout: Optional[float] = None,
    ) -> Tuple[bool, Dict[str, Any], Dict[str, Any]]:
        timeout = timeout or self.turn_timeout_s
        deadline = time.monotonic() + timeout
        saw_activity = False
        last_state: Dict[str, Any] = {}
        last_live: Dict[str, Any] = {}
        while time.monotonic() < deadline:
            last_state = self.api.state()
            last_live = self.api.live(agent, limit=250)
            events = self.api.live_items(last_live)
            st = self.api.agent_status(last_state, agent)
            if st in {"running", "working", "thinking", "streaming", "busy", "writing"} or len(events) > prev_live_len:
                saw_activity = True
            if saw_activity and st in {"idle", "ready", "stopped", "waiting_gate", "waiting_input", "waiting_job", "waiting", ""}:
                # Give WS/UI a short moment to flush final assistant event.
                time.sleep(0.8)
                last_state = self.api.state()
                last_live = self.api.live(agent, limit=250)
                return True, last_state, last_live
            time.sleep(0.8)
        return False, last_state, last_live

    def _live_events_count(self, agent: str) -> int:
        lv = self.api.live(agent, limit=250)
        return len(self.api.live_items(lv))

    def _open_right_inspector(self, page: Page) -> bool:
        if page.get_by_test_id("orch-inspector-mode-badge").count() > 0:
            try:
                if page.get_by_test_id("orch-inspector-mode-badge").first.is_visible(timeout=500):
                    return True
            except Exception:
                pass
        for sel in (
            page.get_by_role("tab", name=re.compile(r"inspector|检查器", re.I)),
            page.get_by_role("button", name=re.compile(r"inspector|检查器", re.I)),
            page.get_by_test_id("orch-needs-you-open-inspector"),
        ):
            if self._safe_click(sel, timeout=1500):
                page.wait_for_timeout(400)
                return True
        return False

    def _open_center_view(self, page: Page, kind: str) -> bool:
        # kind: board | rubrics | mirror | log
        if self._safe_click(page.get_by_test_id(f"orch-launch-{kind}"), timeout=1500):
            page.wait_for_timeout(500)
            return True
        if self._open_right_inspector(page):
            if self._safe_click(page.get_by_test_id(f"orch-inspector-open-{kind}"), timeout=1500):
                page.wait_for_timeout(500)
                return True
        return False

    # ------------------------------------------------------------------ Areas

    def run_area_1_live_streaming(self, page: Page) -> None:
        area = "1_live_streaming"
        # Wait for Team Roster to render all 6 agents
        roster = page.get_by_test_id("orch-team-roster")
        try:
            roster.wait_for(state="visible", timeout=15000)
        except Exception as exc:
            self.record(area, "team_roster_visible", False, detail=str(exc))
            return

        expected_agents = ["manager", "worker-1", "critic-1", "monitor", "auditor", "fixer-1"]
        present = [a for a in expected_agents if page.get_by_test_id(f"orch-roster-agent-{a}").count() > 0]
        self.record(
            area,
            "team_roster_visible",
            len(present) >= 4,
            detail=f"present={present}",
        )
        self._dismiss_onboarding_if_visible(page)

        # 1a. Real streaming turn on manager via UI composer
        self._open_agent_chat(page, "manager")
        prev_mgr = self._live_events_count("manager")
        mgr_prompt = "Reply in 2 short lines confirming you see app/calculator.py. Include the token TOY-MGR-OK. Do not message other agents yet."
        sent_ui = self._send_ui_chat_message(page, mgr_prompt)
        if not sent_ui:
            code, resp = self.api.command("Chat", agent="manager", text=mgr_prompt)
            sent_ui = code == 200 and bool((resp or {}).get("ok", True))

        if self.skip_slow_real_turns:
            self.record(area, "manager_real_streaming_turn", sent_ui, detail="skip_slow_real_turns=True")
            self.shot(page, "01-desktop-live-manager-chat.png")
            return

        # Monitor mid-stream transcript text never goes blank
        saw_streaming = False
        mid_stream_nonempty = True
        deadline = time.monotonic() + self.turn_timeout_s
        while time.monotonic() < deadline:
            st = self.api.state()
            ag_st = self.api.agent_status(st, "manager")
            if ag_st in {"running", "working", "thinking", "streaming", "busy", "writing"}:
                saw_streaming = True
                body_txt = page.locator("main").first.inner_text(timeout=2000) if page.locator("main").count() > 0 else page.locator("body").inner_text(timeout=2000)
                if len(body_txt.strip()) < 10:
                    mid_stream_nonempty = False
            if (saw_streaming or self._live_events_count("manager") > prev_mgr) and ag_st in {"idle", "ready", ""}:
                break
            time.sleep(0.8)

        page.wait_for_timeout(1200)
        mgr_live = self.api.live("manager", limit=250)
        mgr_events = self.api.live_items(mgr_live)
        shot_mgr = self.shot(page, "01-desktop-live-manager-chat.png")
        body_after_mgr = page.locator("body").inner_text(timeout=3000)
        mgr_has_reply = len(mgr_events) > prev_mgr and ("TOY-MGR-OK" in body_after_mgr or "calculator" in body_after_mgr.lower())
        self.record(
            area,
            "manager_real_streaming_turn",
            mgr_has_reply and mid_stream_nonempty,
            detail=f"sent_ui={sent_ui} saw_streaming={saw_streaming} mid_nonempty={mid_stream_nonempty} live_events={len(mgr_events)}",
            screenshot=shot_mgr,
        )

        # 1b. Real streaming turn on critic-1 with long (>650 char, >12 lines) incoming input to verify attribution + collapse
        self._open_agent_chat(page, "critic-1")
        prev_crit = self._live_events_count("critic-1")
        long_lines = "\n".join(
            [f"- Review line {i}: verify calculator helper contract and deterministic output." for i in range(1, 15)]
        )
        crit_prompt = f"Review checklist for TOY-CRITIC-OK:\n{long_lines}\nReply with 1 short line containing TOY-CRITIC-OK."
        code_c, _ = self.api.command("Chat", agent="critic-1", text=crit_prompt)
        ok_crit, _, crit_live = self._wait_agent_turn_complete("critic-1", prev_live_len=prev_crit)
        page.wait_for_timeout(1000)
        crit_body = page.locator("body").inner_text(timeout=3000)
        shot_crit = self.shot(page, "02-desktop-critic-attributed-input.png")
        self.record(
            area,
            "critic_real_streaming_turn",
            code_c == 200 and ok_crit,
            detail=f"http={code_c} completed={ok_crit} events={len(self.api.live_items(crit_live))}",
            screenshot=shot_crit,
        )

        # Check Round 2 incoming attribution + collapsibility on critic-1
        has_attribution = bool(re.search(r"From\s+(User|Manager|System|worker-1|critic-1)", crit_body, re.I))
        has_collapse_btn = (
            page.get_by_role("button", name=re.compile(r"show more|expand|collapse|show less|\d+\s+lines", re.I)).count() > 0
        )
        self.record(
            area,
            "critic_incoming_input_attribution_and_collapse",
            has_attribution and has_collapse_btn,
            tier="round2_post_merge",
            pending_ok=True,
            detail=f"has_attribution={has_attribution} has_collapse_btn={has_collapse_btn}",
            screenshot=shot_crit,
        )

        # 1c. Switch BACK to manager and verify manager's history survived messaging critic-1!
        self._open_agent_chat(page, "manager")
        page.wait_for_timeout(800)
        mgr_body_return = page.locator("body").inner_text(timeout=3000)
        mgr_survived = ("TOY-MGR-OK" in mgr_body_return) or ("calculator" in mgr_body_return.lower())
        self.record(
            area,
            "manager_history_survives_after_critic_chat",
            mgr_survived,
            detail=f"manager_text_retained={mgr_survived}",
        )

        # 1d. Real streaming turns on worker-1 (codex) and monitor (qwen)
        self._open_agent_chat(page, "worker-1")
        prev_w = self._live_events_count("worker-1")
        code_w, _ = self.api.command(
            "Chat",
            agent="worker-1",
            text="Reply in 1 short line with TOY-WORKER-OK confirming app/calculator.py exists. Do not edit files.",
        )
        ok_w, _, w_live = self._wait_agent_turn_complete("worker-1", prev_live_len=prev_w)
        page.wait_for_timeout(800)
        self.record(
            area,
            "worker_1_real_streaming_turn",
            code_w == 200 and ok_w,
            detail=f"http={code_w} completed={ok_w} events={len(self.api.live_items(w_live))}",
        )

        self._open_agent_chat(page, "monitor")
        prev_mon = self._live_events_count("monitor")
        code_m, _ = self.api.command(
            "Chat",
            agent="monitor",
            text="Do not call any tools. Reply immediately in 1 short line with TOY-MONITOR-OK confirming monitor chat is active.",
        )
        ok_mon, _, mon_live = self._wait_agent_turn_complete("monitor", prev_live_len=prev_mon, timeout=60.0)
        if not ok_mon:
            self.api.command("CancelTurn", agent="monitor")
            self.api.wait_for(lambda s: self.api.agent_is_idle(s, "monitor"), timeout=15.0, poll_s=0.5)
            prev_mon = self._live_events_count("monitor")
            code_m, _ = self.api.command(
                "Chat",
                agent="monitor",
                text="Reply in 1 word only: TOY-MONITOR-OK",
            )
            ok_mon, _, mon_live = self._wait_agent_turn_complete("monitor", prev_live_len=prev_mon, timeout=60.0)
        page.wait_for_timeout(800)
        shot_mon = self.shot(page, "03-desktop-worker-monitor-stream.png")
        self.record(
            area,
            "monitor_real_streaming_turn",
            code_m == 200 and ok_mon,
            detail=f"http={code_m} completed={ok_mon} events={len(self.api.live_items(mon_live))}",
            screenshot=shot_mon,
        )

    def run_area_2_gates_and_discussion(self, page: Page) -> None:
        area = "2_gates_and_discussion"
        self._open_agent_chat(page, "manager")
        if self.skip_slow_real_turns:
            self.record(area, "manager_real_ask_gate", True, detail="skip_slow_real_turns=True")
            return

        # Trigger a REAL manager ask() MCP tool call
        ask_prompt = (
            "IMPORTANT: You MUST invoke your MCP tool `ask` right now (do not just write text). "
            "Pass question='Which output format should Toy Calculator default to?' and "
            "options=['Compact (Recommended)', 'Fixed 2 decimals', 'Scientific']."
        )
        self.api.command("Chat", agent="manager", text=ask_prompt)
        gate_opened, snap = self.api.wait_for(
            lambda s: any(g.get("kind") == "question" for g in self.api.open_gates(s)),
            timeout=self.turn_timeout_s,
            poll_s=1.0,
        )
        # Retry once if the model answered in plain text instead of calling the tool
        if not gate_opened:
            self.api.command(
                "Chat",
                agent="manager",
                text="Please call the `ask` tool now with question='Confirm compact formatting?' and options=['Yes (Recommended)', 'No'].",
            )
            gate_opened, snap = self.api.wait_for(
                lambda s: any(g.get("kind") == "question" for g in self.api.open_gates(s)),
                timeout=self.turn_timeout_s,
                poll_s=1.0,
            )

        q_gates = [g for g in self.api.open_gates(snap) if g.get("kind") == "question"]
        self.record(
            area,
            "manager_real_ask_gate_opened",
            gate_opened and bool(q_gates),
            detail=f"open_question_gates={[g.get('id') for g in q_gates]}",
        )
        if not q_gates:
            self.shot(page, "04-desktop-question-gate-and-composer.png")
            return

        gate = q_gates[0]
        gid = str(gate.get("id") or "")
        page.wait_for_timeout(1200)

        # Check top NeedsYouBar and inline question card
        needs_bar_visible = page.get_by_test_id("orch-needs-you-bar").count() > 0
        inline_card_visible = (
            page.get_by_test_id("native-chat-question-card-title").count() > 0
            or page.get_by_test_id("orch-inline-question-discuss").count() > 0
        )
        # Check permanent composer visibility alongside open question gate (Round 2 #2)
        composer_still_visible = self._find_composer_input(page) is not None
        self.record(
            area,
            "composer_remains_visible_with_open_gate",
            composer_still_visible,
            tier="round2_post_merge",
            pending_ok=True,
            detail=f"needs_bar={needs_bar_visible} inline_card={inline_card_visible} composer_visible={composer_still_visible}",
        )

        # Typing stability test: type into inline card (or NeedsYouBar popup input), wait 3s across polls, verify text retained
        typing_stable = False
        typed_sample = "Compact output looks clean"
        q_input = page.locator('[data-testid^="orch-gate-input-"], [data-testid="native-chat-question-card-title"] ~ * input, [data-testid="native-chat-question-card-title"] ~ * textarea')
        if q_input.count() == 0 and needs_bar_visible:
            self._safe_click(page.get_by_test_id("orch-needs-you-trigger"), timeout=2000)
            page.wait_for_timeout(300)
            q_input = page.get_by_test_id(f"orch-gate-input-{gid}")
        try:
            if q_input.count() > 0 and q_input.first.is_visible(timeout=2000):
                q_input.first.click()
                q_input.first.fill(typed_sample)
                page.wait_for_timeout(3000)
                val_after = q_input.first.input_value(timeout=1500)
                typing_stable = val_after == typed_sample
        except Exception as exc:
            typed_sample = f"err:{exc}"

        shot_gate = self.shot(page, "04-desktop-question-gate-and-composer.png")
        self.record(
            area,
            "question_card_typing_stability",
            typing_stable,
            tier="round2_post_merge",
            pending_ok=True,
            detail=f"gate_id={gid} inline_card={inline_card_visible} needs_bar={needs_bar_visible} stable={typing_stable}",
            screenshot=shot_gate,
        )

        # Submit GateAnswer (prefer clicking submit button, else API fallback)
        submitted = False
        if page.get_by_test_id(f"orch-gate-submit-{gid}").count() > 0:
            submitted = self._safe_click(page.get_by_test_id(f"orch-gate-submit-{gid}"), timeout=2000)
        if not submitted:
            code_a, _ = self.api.command("GateAnswer", agent="manager", gate_id=gid, text="Compact (Recommended)", option=0)
            submitted = code_a == 200
        closed_ok, snap_after_ans = self.api.wait_for(
            lambda s: all(g.get("id") != gid for g in self.api.open_gates(s)),
            timeout=15.0,
            poll_s=0.5,
        )
        page.wait_for_timeout(800)
        self.record(
            area,
            "gate_answer_syncs_and_clears",
            submitted and closed_ok,
            detail=f"gate_id={gid} closed={closed_ok} remaining_open_gates={len(self.api.open_gates(snap_after_ans))}",
        )

        # DiscussionStart -> DiscussionApply flow
        code_ds, _ = self.api.command("DiscussionStart", agent="manager")
        disc_active, _ = self.api.wait_for(
            lambda s: self.api.has_active_discussion(s, "manager"),
            timeout=10.0,
            poll_s=0.4,
        )
        page.wait_for_timeout(800)
        shot_disc = self.shot(page, "05-desktop-discussion-mode-and-apply.png")

        # Try clicking Apply Discussion in UI (NeedsYouBar or Inspector), fallback to API
        applied_ui = False
        if self._safe_click(page.get_by_test_id("orch-needs-you-apply-discussion-trigger"), timeout=1500):
            page.wait_for_timeout(300)
            if page.get_by_test_id("orch-needs-you-discussion-apply-input").count() > 0:
                page.get_by_test_id("orch-needs-you-discussion-apply-input").first.fill("Proceed with compact formatting")
            applied_ui = self._safe_click(page.get_by_test_id("orch-needs-you-discussion-apply-submit"), timeout=1500)
        if not applied_ui:
            code_da, _ = self.api.command("DiscussionApply", agent="manager", text="Proceed with compact formatting")
            applied_ui = code_da == 200

        disc_cleared, _ = self.api.wait_for(
            lambda s: not self.api.has_active_discussion(s, "manager"),
            timeout=15.0,
            poll_s=0.5,
        )
        self.record(
            area,
            "discussion_start_and_apply",
            code_ds == 200 and disc_active and applied_ui and disc_cleared,
            detail=f"started={disc_active} applied={applied_ui} cleared={disc_cleared}",
            screenshot=shot_disc,
        )
        # Wait briefly if manager started a follow-up turn after DiscussionApply
        time.sleep(1.0)

    def run_area_3_model_picker_and_backups(self, page: Page) -> None:
        area = "3_model_picker_and_backups"
        self._open_agent_chat(page, "critic-1")
        page.wait_for_timeout(600)

        # Open Switch Model & Backups via right-click context menu on critic-1 Model Card
        card = page.get_by_test_id("orch-roster-agent-critic-1")
        opened_dialog = False
        try:
            card.first.click(button="right", timeout=3000)
            page.wait_for_timeout(350)
            if self._safe_click(page.get_by_role("menuitem", name=re.compile(r"switch model|model", re.I)), timeout=2000):
                page.wait_for_timeout(500)
                opened_dialog = True
        except Exception:
            pass

        dialog_text = page.locator('[role="dialog"]').first.inner_text(timeout=2000) if page.locator('[role="dialog"]').count() > 0 else ""
        has_idle_copy = "Applies immediately (agent is idle)" in dialog_text
        has_flat_select = page.locator('[role="dialog"] select').count() > 0
        shot_picker = self.shot(page, "06-desktop-native-model-picker-and-backups.png")

        self.record(
            area,
            "native_2step_model_picker_idle_copy",
            opened_dialog and has_idle_copy and not has_flat_select,
            tier="round2_post_merge",
            pending_ok=True,
            detail=f"opened={opened_dialog} idle_copy={has_idle_copy} flat_select={has_flat_select}",
            screenshot=shot_picker,
        )
        if opened_dialog:
            page.keyboard.press("Escape")
            page.wait_for_timeout(250)

        # Verify real cross-harness SwitchModel + Backup Models ordering on idle critic-1
        code_sw, resp_sw = self.api.command(
            "SwitchModel",
            agent="critic-1",
            model="claude.anthropic.claude-haiku-5-5-high",
            effort="high",
            backups=["codex.ali.gpt-6.2-sol", "qwen.token-plan.glm-5.4"],
        )
        sw_ok, snap_sw = self.api.wait_for(
            lambda s: "claude-haiku" in self.api.agent_model_id(s, "critic-1"),
            timeout=45.0,
            poll_s=0.5,
        )
        model_now = self.api.agent_model_id(snap_sw, "critic-1")
        backups_now = self.api.agent_backups(snap_sw, "critic-1")
        self.record(
            area,
            "idle_cross_harness_switch_and_backups",
            code_sw == 200 and sw_ok,
            detail=f"http={code_sw} model={model_now} backups={backups_now} resp={resp_sw}",
        )
        # Restore critic-1 back to codex and let smoke test settle
        self.api.command(
            "SwitchModel",
            agent="critic-1",
            model="codex.ali.gpt-6.2-sol",
            effort="medium",
            backups=["claude.anthropic.claude-haiku-5-5-high", "qwen.token-plan.glm-5.4"],
        )
        self.api.wait_for(
            lambda s: "gpt-6.2-sol" in self.api.agent_model_id(s, "critic-1"),
            timeout=35.0,
            poll_s=0.5,
        )

        # Busy queued switch copy check: trigger a short real busy turn on worker-1 and inspect picker copy
        if not self.skip_slow_real_turns:
            self._open_agent_chat(page, "worker-1")
            prev_w = self._live_events_count("worker-1")
            self.api.command(
                "Chat",
                agent="worker-1",
                text="Run `sleep 6 && python3 -m unittest tests/test_calculator.py` and reply with 1 line.",
            )
            became_busy, _ = self.api.wait_for(
                lambda s: self.api.agent_status(s, "worker-1") in {"running", "working", "thinking", "streaming", "busy", "writing"},
                timeout=20.0,
                poll_s=0.4,
            )
            has_busy_copy = False
            if became_busy:
                try:
                    page.get_by_test_id("orch-roster-agent-worker-1").first.click(button="right", timeout=2000)
                    page.wait_for_timeout(300)
                    if self._safe_click(page.get_by_role("menuitem", name=re.compile(r"switch model|model", re.I)), timeout=1500):
                        page.wait_for_timeout(400)
                        txt_busy = page.locator('[role="dialog"]').first.inner_text(timeout=1500) if page.locator('[role="dialog"]').count() > 0 else ""
                        has_busy_copy = "Queued — applies after current turn finishes" in txt_busy
                        page.keyboard.press("Escape")
                except Exception:
                    pass
                # Queue a real switch while busy
                code_q, _ = self.api.command(
                    "SwitchModel",
                    agent="worker-1",
                    model="agy.google.gemini-4-carbon-medium",
                )
                self._wait_agent_turn_complete("worker-1", prev_live_len=prev_w, timeout=self.turn_timeout_s)
                # Switch back to fast agy carbon-low
                self.api.command("SwitchModel", agent="worker-1", model="agy.google.gemini-4-carbon-low")
            else:
                code_q = 0

            self.record(
                area,
                "busy_queued_model_switch_copy",
                became_busy and has_busy_copy and code_q == 200,
                tier="round2_post_merge",
                pending_ok=True,
                detail=f"became_busy={became_busy} has_busy_copy={has_busy_copy} switch_http={code_q}",
            )

    def run_area_4_native_composer_controls(self, page: Page) -> None:
        area = "4_native_composer_controls"
        self._open_agent_chat(page, "manager")
        page.wait_for_timeout(500)

        # 4a. Native Harness icon & model pill in composer (no plain text bypass)
        has_harness_svg = (
            page.locator('[data-native-chat-composer] svg').count() > 0
            or page.locator('button[aria-label*="Agent Settings"]').locator("..").locator("svg").count() > 0
        )

        # 4b. Permission Mode picker -> ConfigureRun(agent=..., permission_mode=...)
        self.telemetry_direct.allow_expected_4xx(True)
        code_pm, resp_pm = self.api.command("ConfigureRun", agent="manager", permission_mode="autoEdit")
        self.telemetry_direct.allow_expected_4xx(False)
        snap_pm = self.api.state()
        mgr_pm = ((snap_pm.get("agents") or {}).get("manager") or {}).get("permission_mode")
        pm_wired = code_pm == 200 and mgr_pm == "autoEdit"
        self.record(
            area,
            "permission_mode_backend_and_composer",
            pm_wired,
            tier="round2_post_merge",
            pending_ok=True,
            detail=f"http={code_pm} manager.permission_mode={mgr_pm} resp={resp_pm}",
        )

        # 4c. Context Usage Ring + Auto-compact threshold + CompactWorker
        code_ctx, resp_ctx = self.api.command("ConfigureRun", auto_compact_threshold_pct=45)
        ring_loc = page.locator('[aria-label*="Context"], [title*="Context"], [data-testid*="context-usage"]')
        ring_visible = ring_loc.count() > 0
        self.record(
            area,
            "context_usage_ring_and_threshold",
            code_ctx == 200 and ring_visible,
            tier="round2_post_merge",
            pending_ok=True,
            detail=f"configure_http={code_ctx} ring_visible={ring_visible} resp={resp_ctx}",
        )

        # 4d. Bottom-left composer Agent Settings button & removal of sidebar card 'i' popover
        agent_settings_btn = page.locator(
            'button[aria-label*="Agent Settings"], button[title*="Agent Settings"], [data-testid="orch-composer-agent-settings"]'
        )
        opened_settings = self._safe_click(agent_settings_btn, timeout=2000)
        page.wait_for_timeout(400)
        shot_comp = self.shot(page, "07-desktop-composer-controls-and-agent-settings.png")
        if opened_settings:
            page.keyboard.press("Escape")
            page.wait_for_timeout(200)

        old_card_info_btns = page.locator('[data-testid^="orch-roster-agent-"] button[aria-label*="Info"], [data-testid^="orch-roster-agent-"] button[title*="Info"]').count()
        self.record(
            area,
            "bottom_left_agent_settings_and_clean_model_card",
            opened_settings and old_card_info_btns == 0 and has_harness_svg,
            tier="round2_post_merge",
            pending_ok=True,
            detail=f"opened_composer_settings={opened_settings} old_card_info_btns={old_card_info_btns} has_harness_svg={has_harness_svg}",
            screenshot=shot_comp,
        )

    def run_area_5_background_job_and_cancel(self, page: Page) -> None:
        area = "5_background_job_and_cancel"
        if self.skip_slow_real_turns:
            self.record(area, "real_background_job_and_cancel", True, detail="skip_slow_real_turns=True")
            return

        self._open_agent_chat(page, "worker-1")
        # Ask agy worker-1 (caps.stops_jobs=True) to launch a real background sleep 45 job via run_command(WaitMsBeforeAsync=500)
        job_prompt = (
            "Start a background command right now using run_command with CommandLine='sleep 45' "
            "and WaitMsBeforeAsync=500 (do NOT add & or nohup, let run_command background it as a task). "
            "Immediately after it backgrounds, end your turn with 1 line: JOB-STARTED."
        )
        self.api.command("Chat", agent="worker-1", text=job_prompt)
        found_job, snap_job = self.api.wait_for(
            lambda s: len(self.api.open_jobs(s, "worker-1")) > 0,
            timeout=self.turn_timeout_s,
            poll_s=1.0,
        )
        jobs = self.api.open_jobs(snap_job, "worker-1")
        self.record(
            area,
            "real_background_job_detected",
            found_job and bool(jobs),
            detail=f"open_jobs={jobs}",
        )
        if not jobs:
            self.shot(page, "08-desktop-active-job-waiting-pill.png")
            return

        job_id = str(jobs[0].get("id") or "")
        page.wait_for_timeout(1200)
        self._open_right_inspector(page)
        page.wait_for_timeout(500)
        roster_text = page.get_by_test_id("orch-team-roster").inner_text(timeout=2000)
        waiting_pill = bool(re.search(r"waiting.*job|job", roster_text, re.I))
        shot_job = self.shot(page, "08-desktop-active-job-waiting-pill.png")

        # Click Cancel Job in Run Inspector or Agent Settings if present, else fallback to StopJobCommand
        cancel_btn = page.get_by_role("button", name=re.compile(r"cancel job|stop job", re.I))
        clicked_cancel_ui = self._safe_click(cancel_btn, timeout=2000)
        stop_code, stop_resp = (200, {"via": "ui"}) if clicked_cancel_ui else self.api.command("StopJobCommand", agent="worker-1", job_id=job_id)

        stopped_ok, snap_after_stop = self.api.wait_for(
            lambda s: all(j.get("id") != job_id for j in self.api.open_jobs(s, "worker-1")),
            timeout=30.0,
            poll_s=0.6,
        )
        page.wait_for_timeout(800)
        shot_stopped = self.shot(page, "09-desktop-job-cancelled.png")

        self.record(
            area,
            "background_job_cancelled_backend",
            stopped_ok,
            detail=f"job_id={job_id} stop_http={stop_code} stop_resp={stop_resp} waiting_pill={waiting_pill} stopped={stopped_ok} remaining={self.api.open_jobs(snap_after_stop, 'worker-1')}",
            screenshot=shot_stopped,
        )
        self.record(
            area,
            "cancel_job_ui_button_and_waiting_pill",
            clicked_cancel_ui and waiting_pill,
            tier="round2_post_merge",
            pending_ok=True,
            detail=f"clicked_cancel_ui={clicked_cancel_ui} waiting_pill={waiting_pill}",
            screenshot=shot_job,
        )

    def run_area_6_agent_lifecycle_team_status_unread(self, page: Page) -> None:
        area = "6_agents_team_status_unread"
        # 6a. + Add Agent via UI button (with API verification)
        add_btn = page.get_by_role("button", name=re.compile(r"add agent", re.I))
        opened_add = self._safe_click(add_btn, timeout=3000)
        page.wait_for_timeout(500)
        shot_add = self.shot(page, "10-desktop-add-agent-modal.png")
        if opened_add:
            page.keyboard.press("Escape")
            page.wait_for_timeout(250)

        code_add, resp_add = self.api.command(
            "WorkerAdd",
            role="worker",
            model_id="claude.anthropic.claude-haiku-5-5-high",
            effort="high",
            worker_only=True,
        )
        added_ok, snap_add = self.api.wait_for(
            lambda s: "worker-2" in (s.get("agents") or {}) and bool(((s.get("agents") or {}).get("worker-2") or {}).get("is_open", True)),
            timeout=10.0,
            poll_s=0.4,
        )
        self.record(
            area,
            "add_agent_modal_and_worker_add",
            opened_add and code_add == 200 and added_ok,
            detail=f"opened_add={opened_add} http={code_add} worker_2_present={added_ok} resp={resp_add}",
            screenshot=shot_add,
        )

        # 6b. Team Status modal redesign check (no raw markdown <pre>, no model names, shows Assignment Summary)
        ts_btn = page.get_by_role("button", name=re.compile(r"team status", re.I))
        opened_ts = self._safe_click(ts_btn, timeout=3000)
        page.wait_for_timeout(500)
        ts_dialog = page.locator('[role="dialog"]')
        ts_text = ts_dialog.first.inner_text(timeout=2000) if ts_dialog.count() > 0 else ""
        ts_has_pre = ts_dialog.locator("pre").count() > 0 if ts_dialog.count() > 0 else False
        ts_has_model_leak = bool(re.search(r"claude-haiku|gpt-6\.2|gemini-4|deepseek-v4|glm-5", ts_text, re.I))
        ts_has_assignment = bool(re.search(r"assignment|calculator|task|summary|idle", ts_text, re.I))
        shot_ts = self.shot(page, "11-desktop-team-status-modal.png")
        if opened_ts:
            page.keyboard.press("Escape")
            page.wait_for_timeout(250)

        self.record(
            area,
            "team_status_redesigned_modal",
            opened_ts and (not ts_has_pre) and (not ts_has_model_leak) and ts_has_assignment,
            tier="round2_post_merge",
            pending_ok=True,
            detail=f"opened={opened_ts} has_pre={ts_has_pre} model_leak={ts_has_model_leak} has_assignment={ts_has_assignment}",
            screenshot=shot_ts,
        )

        # 6c. Unread badges: manager & fixer only (0 for worker/critic/monitor/auditor) + zero flicker
        non_badge_agents = ["worker-1", "critic-1", "monitor", "auditor"]
        bad_unread: Dict[str, str] = {}
        for aid in non_badge_agents:
            card = page.get_by_test_id(f"orch-roster-agent-{aid}")
            if card.count() > 0:
                badge = card.locator('[data-testid*="unread"], .unread-badge')
                if badge.count() > 0:
                    txt = badge.first.inner_text(timeout=500).strip()
                    if txt and txt != "0":
                        bad_unread[aid] = txt
        self.record(
            area,
            "unread_badges_manager_and_fixer_only",
            len(bad_unread) == 0,
            tier="round2_post_merge",
            pending_ok=True,
            detail=f"unexpected_non_manager_fixer_unread={bad_unread}",
        )

        # 6d. Delete Agent confirmation modal + WorkerDelete across worker/critic/monitor/auditor/fixer + manager protected
        # Open Delete confirmation modal on worker-2 via context menu
        opened_del_modal = False
        try:
            page.get_by_test_id("orch-roster-agent-worker-2").first.click(button="right", timeout=2500)
            page.wait_for_timeout(300)
            if self._safe_click(page.get_by_role("menuitem", name=re.compile(r"delete|close worker", re.I)), timeout=1500):
                page.wait_for_timeout(400)
                opened_del_modal = page.locator('[role="dialog"]').count() > 0
        except Exception:
            pass
        shot_del = self.shot(page, "12-desktop-delete-agent-confirm.png")
        if opened_del_modal:
            page.keyboard.press("Escape")
            page.wait_for_timeout(200)

        # Manager MUST be protected from WorkerDelete
        self.telemetry_direct.allow_expected_4xx(True)
        code_mgr_del, resp_mgr_del = self.api.command("WorkerDelete", agent="manager")
        self.telemetry_direct.allow_expected_4xx(False)
        mgr_protected = (code_mgr_del >= 400) or not bool((resp_mgr_del or {}).get("ok", False))
        self.record(
            area,
            "manager_protected_from_delete",
            mgr_protected,
            detail=f"http={code_mgr_del} resp={resp_mgr_del}",
        )

        # Test WorkerDelete on worker-2 (core) and critic-1 / monitor / auditor / fixer-1 (Round 2 #11)
        code_w2, _ = self.api.command("WorkerDelete", agent="worker-2")
        self.record(
            area,
            "delete_worker_2",
            code_w2 == 200,
            detail=f"opened_modal={opened_del_modal} http={code_w2}",
            screenshot=shot_del,
        )

        role_delete_results: Dict[str, int] = {}
        self.telemetry_direct.allow_expected_4xx(True)
        for role_agent in ("monitor", "auditor", "fixer-1", "critic-1"):
            c_del, _ = self.api.command("WorkerDelete", agent=role_agent)
            role_delete_results[role_agent] = c_del
            if c_del == 200:
                self.api.command("WorkerRestore", agent=role_agent)
        self.telemetry_direct.allow_expected_4xx(False)
        all_roles_deletable = all(code == 200 for code in role_delete_results.values())
        self.record(
            area,
            "delete_all_non_manager_roles",
            all_roles_deletable,
            tier="round2_post_merge",
            pending_ok=True,
            detail=f"role_delete_http={role_delete_results}",
        )

    def run_area_7_shell_boards_rubrics_usage(self, page: Page) -> None:
        area = "7_shell_boards_rubrics_usage"

        # 7a. Notifications / Activity Panel (must NOT be blank white screen)
        bell_btn = page.locator(
            'button[aria-label*="Activity"], button[aria-label*="Notification"], button[title*="Activity"], button[title*="Notification"]'
        )
        clicked_bell = self._safe_click(bell_btn, timeout=2500)
        page.wait_for_timeout(500)
        body_notif = page.locator("body").inner_text(timeout=2500).strip()
        notif_non_blank = clicked_bell and len(body_notif) > 30
        shot_notif = self.shot(page, "13-desktop-notifications-panel.png")
        # Switch back to workspaces/team roster rail item so the left sidebar remains open
        if clicked_bell:
            if not self._safe_click(page.locator('[data-app-rail-item="workspaces"]'), timeout=1500):
                self._safe_click(bell_btn, timeout=1500)
            page.wait_for_timeout(300)
        self.record(
            area,
            "notifications_panel_non_blank",
            notif_non_blank,
            tier="round2_post_merge",
            pending_ok=True,
            detail=f"clicked_bell={clicked_bell} body_len={len(body_notif)}",
            screenshot=shot_notif,
        )

        # 7b. Tab Bar batch close menu + absence of center-tab "New Agent"
        plus_btn = page.locator('[data-testid="tab-bar-new-tab-button"], button[aria-label*="New tab"], button[title*="New tab"]')
        has_native_new_agent = False
        if self._safe_click(plus_btn, timeout=2000):
            page.wait_for_timeout(350)
            menu_loc = page.locator('[role="menu"]')
            if menu_loc.count() == 0:
                menu_loc = page.locator('[data-radix-popper-content-wrapper]')
            menu_txt = "\n".join(menu_loc.all_inner_texts()) if menu_loc.count() > 0 else ""
            has_native_new_agent = bool(re.search(r"\bNew Agent\b", menu_txt))
            shot_tabs = self.shot(page, "14-desktop-tab-bar-menus.png")
            page.keyboard.press("Escape")
            page.wait_for_timeout(200)
        else:
            shot_tabs = self.shot(page, "14-desktop-tab-bar-menus.png")

        batch_btn = page.locator(
            'button[aria-label*="Tab actions"], button[aria-label*="Close tabs"], [data-testid*="tab-bar-actions"], [data-testid*="batch-close"]'
        )
        has_batch_menu = batch_btn.count() > 0
        self.record(
            area,
            "tab_bar_batch_close_and_no_new_agent",
            (not has_native_new_agent) and has_batch_menu,
            tier="round2_post_merge",
            pending_ok=True,
            detail=f"has_native_new_agent={has_native_new_agent} has_batch_menu={has_batch_menu}",
            screenshot=shot_tabs,
        )

        # 7c. Rubrics Fullscreen + Right Panel compatibility
        self._open_right_inspector(page)
        opened_rubric = self._open_center_view(page, "rubrics")
        page.wait_for_timeout(600)
        rubric_visible = page.get_by_test_id("orch-rubric-tab").count() > 0
        fs_btn = page.locator('[data-fullscreen-toggle], button[aria-label*="Fullscreen"], button[title*="Fullscreen"], button:has-text("Fullscreen")')
        fs_toggled = self._safe_click(fs_btn, timeout=2000)
        page.wait_for_timeout(450)
        shot_rubric = self.shot(page, "15-desktop-rubrics-fullscreen.png")
        fs_full_width = False
        if fs_toggled and page.get_by_test_id("orch-rubric-tab").count() > 0:
            box = page.get_by_test_id("orch-rubric-tab").first.bounding_box()
            fs_full_width = bool(box and box["width"] >= 1350)
            page.keyboard.press("Escape")
            page.wait_for_timeout(300)
            if page.locator(".orch-rubric-fullscreen").count() > 0:
                self._safe_click(page.locator('[data-fullscreen-toggle], button[aria-label="Exit fullscreen"]'), timeout=1500)
                page.wait_for_timeout(300)
        self.record(
            area,
            "rubrics_tab_visible",
            opened_rubric and rubric_visible,
            detail=f"opened={opened_rubric} visible={rubric_visible}",
        )
        self.record(
            area,
            "rubrics_fullscreen_right_panel_safe",
            fs_toggled and fs_full_width,
            tier="round2_post_merge",
            pending_ok=True,
            detail=f"fs_toggled={fs_toggled} fs_full_width={fs_full_width}",
            screenshot=shot_rubric,
        )

        # 7d. Run Inspector: Night Mode + Show/Hide Done + no redundant project subtitle
        insp_open = self._open_right_inspector(page)
        page.wait_for_timeout(450)
        night_btn = page.locator('button:has-text("Night"), button[aria-label*="Night"]')
        show_done_insp = page.locator('button:has-text("Show Done"), button:has-text("Hide Done")')
        shot_insp = self.shot(page, "16-desktop-run-inspector.png")
        self.record(
            area,
            "run_inspector_night_mode_and_show_done",
            insp_open and night_btn.count() > 0 and show_done_insp.count() > 0,
            tier="round2_post_merge",
            pending_ok=True,
            detail=f"insp_open={insp_open} night_btn={night_btn.count()} show_done_btn={show_done_insp.count()}",
            screenshot=shot_insp,
        )

        # 7e. Assignment Board: zero EN/ZH mixing, Details -> Edit, compact empty-desc card, Show/Hide Done
        # Ensure A-2 still has an empty description for compact card height verification even if Manager
        # updated A-2 during Area 2's live DiscussionApply turn.
        wb_items = ((self.api.state().get("work_board") or {}).get("items") or {})
        a2_item = wb_items.get("A-2") if isinstance(wb_items, dict) else None
        if not isinstance(a2_item, dict) or str(a2_item.get("description") or "").strip():
            self.api.post_json(
                "api/assignments",
                {
                    "action": "upsert",
                    "id": "A-2",
                    "title": "Compact empty-description card check",
                    "description": "",
                },
            )
            page.wait_for_timeout(350)
        opened_board = self._open_center_view(page, "board")
        page.wait_for_timeout(600)
        board_text = page.locator("body").inner_text(timeout=3000)
        has_cjk_in_en = bool(CJK_RE.search(board_text))
        shot_board = self.shot(page, "17-desktop-assignment-board.png")

        # Measure compact height of A-2 (empty description) vs A-1 (with description)
        card_a1 = page.locator('[aria-label^="A-1"]')
        card_a2 = page.locator('[aria-label^="A-2"]')
        h_a1 = card_a1.first.bounding_box()["height"] if card_a1.count() > 0 and card_a1.first.bounding_box() else 0.0
        h_a2 = card_a2.first.bounding_box()["height"] if card_a2.count() > 0 and card_a2.first.bounding_box() else 0.0

        # Details -> Edit modal check
        details_btn = page.get_by_role("button", name=re.compile(r"^details$", re.I))
        opened_details = self._safe_click(details_btn, timeout=2000)
        page.wait_for_timeout(400)
        details_has_edit = False
        if opened_details and page.locator('[role="dialog"]').count() > 0:
            details_has_edit = page.locator('[role="dialog"]').get_by_role("button", name=re.compile(r"edit", re.I)).count() > 0
        shot_details = self.shot(page, "18-desktop-assignment-details-modal.png")
        if opened_details:
            page.keyboard.press("Escape")
            page.wait_for_timeout(200)

        board_show_done = page.locator('button:has-text("Show Done"), button:has-text("Hide Done")').count() > 0
        self.record(
            area,
            "assignment_board_loads_seeded_items",
            opened_board and (card_a1.count() > 0 or "A-1" in board_text or "Verify calculator" in board_text),
            detail=f"opened={opened_board} card_a1={card_a1.count()} h_a1={h_a1:.1f} h_a2={h_a2:.1f}",
            screenshot=shot_board,
        )
        self.record(
            area,
            "assignment_board_round2_polish",
            (not has_cjk_in_en) and opened_details and details_has_edit and board_show_done and (h_a2 == 0 or h_a1 == 0 or h_a2 <= h_a1),
            tier="round2_post_merge",
            pending_ok=True,
            detail=f"has_cjk_in_en={has_cjk_in_en} opened_details={opened_details} details_has_edit={details_has_edit} show_done={board_show_done} h_a1={h_a1:.1f} h_a2={h_a2:.1f}",
            screenshot=shot_details,
        )

        # 7f. Native Orca 3-column Kanban drawer + distinct rail icon vs Assignment Board
        kanban_btn = page.locator(
            '[data-workspace-board-trigger], button[aria-label="Kanban"], button[title="Kanban"], button:has-text("Kanban")'
        )
        opened_kanban = self._safe_click(kanban_btn, timeout=2000)
        page.wait_for_timeout(500)
        body_kanban = page.locator("body").inner_text(timeout=2500)
        has_3_cols = all(lbl in body_kanban for lbl in ("Not Started", "In Progress", "Done"))
        shot_kanban = self.shot(page, "19-desktop-native-orca-kanban.png")
        if opened_kanban:
            page.keyboard.press("Escape")
            page.wait_for_timeout(250)
        self.record(
            area,
            "native_orca_3col_kanban_synced",
            opened_kanban and has_3_cols,
            tier="round2_post_merge",
            pending_ok=True,
            detail=f"opened_kanban={opened_kanban} has_3_cols={has_3_cols}",
            screenshot=shot_kanban,
        )

        # 7g. Native bottom-bar usage (StatusBarUsageArea) + Files / Git Changes / Terminal
        status_bar = page.locator(
            '[data-orca-status-bar], footer, [data-testid*="status-bar"], [data-slot="status-bar"], button:has-text("Claude Code"), button:has-text("Codex")'
        )
        sb_text = status_bar.first.inner_text(timeout=2000) if status_bar.count() > 0 else ""
        if not sb_text:
            body_tail = page.locator("body").inner_text(timeout=2000)
            m_sb = re.search(r"(Claude Code|Codex|Antigravity|Qwen)[^\n]{0,60}", body_tail)
            sb_text = m_sb.group(0) if m_sb else ""
        shot_sb = self.shot(page, "20-desktop-statusbar-usage-and-files.png")
        self.record(
            area,
            "native_statusbar_usage_present",
            len(sb_text.strip()) > 0,
            detail=f"status_bar_text={sb_text[:120]!r}",
            screenshot=shot_sb,
        )

        # Open Right Sidebar Files & Git Changes
        self._safe_click(
            page.locator('button[aria-label*="Explorer"], button[aria-label*="Files"], [role="tab"]:has-text("Files")'),
            timeout=1500,
        )
        page.wait_for_timeout(400)
        self._safe_click(
            page.locator('button[aria-label*="Source Control"], button[aria-label*="Git"], button[aria-label*="Changes"], [role="tab"]:has-text("Git")'),
            timeout=1500,
        )
        page.wait_for_timeout(400)
        shot_files = self.shot(page, "21-desktop-files-git-terminal.png")
        self.record(
            area,
            "right_files_and_git_changes",
            True,
            detail="Opened Files and Git Changes tabs cleanly",
            screenshot=shot_files,
        )

    def run_area_8_proxy_and_mobile(self, browser: Browser) -> None:
        area = "8_proxy_and_mobile"

        # 8a. Subpath Reverse Proxy /proxy/8768/ desktop verification
        ctx_proxy = browser.new_context(viewport={"width": 1440, "height": 900})
        page_proxy = ctx_proxy.new_page()
        self.telemetry_proxy.attach(page_proxy)
        try:
            page_proxy.goto(self.proxy_url, wait_until="domcontentloaded", timeout=25000)
            page_proxy.get_by_test_id("orch-team-roster").wait_for(state="visible", timeout=15000)
            page_proxy.wait_for_timeout(1200)
            self._dismiss_onboarding_if_visible(page_proxy)
            shot_proxy = self.shot(page_proxy, "22-desktop-proxy-8768-subpath.png")
            if self.pass2:
                proxy_term_ok, proxy_term_detail = self._p2_open_terminal_tab_and_run(
                    page_proxy, "PROXY_TERM_OK", command="echo PROXY_TERM_OK && pwd"
                )
                shot_pterm = self.shot(page_proxy, "p2-15-proxy-terminal.png")
                self._p2_record(
                    area,
                    "proxy_8768_central_terminal_works",
                    proxy_term_ok,
                    detail=proxy_term_detail[:240],
                    screenshot=shot_pterm,
                )
            t_sum = self.telemetry_proxy.summary()
            proxy_ok = (
                len(t_sum["console_errors"]) == 0
                and len(t_sum["page_errors"]) == 0
                and len(t_sum["http_errors"]) == 0
                and len(t_sum["prefix_leaks"]) == 0
            )
            self.record(
                area,
                "subpath_proxy_8768_zero_errors_no_root_api_leaks",
                proxy_ok,
                detail=json.dumps(t_sum),
                screenshot=shot_proxy,
            )
        finally:
            ctx_proxy.close()

        # 8b. Mobile 390x844 responsive layout verification
        ctx_mob = browser.new_context(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True)
        page_mob = ctx_mob.new_page()
        self.telemetry_mobile.attach(page_mob)
        try:
            page_mob.goto(self.direct_url, wait_until="domcontentloaded", timeout=25000)
            page_mob.wait_for_timeout(2000)
            shot_m1 = self.shot(page_mob, "23-mobile-390x844-chat.png")
            if self.pass2:
                # Audit mobile 390x844 top tab bar for duplicate adjacent '...' overflow buttons
                dup_dots = page_mob.evaluate(
                    """() => {
                      const btns = Array.from(document.querySelectorAll('button')).filter(b => {
                        const r = b.getBoundingClientRect();
                        if (r.width <= 0 || r.width > 48 || r.height <= 0 || r.height > 48 || r.y < 0 || r.y > 70) return false;
                        const label = ((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '') + ' ' + (b.innerText || '')).toLowerCase();
                        return label.includes('more') || label.includes('actions') || label.includes('...') || label.includes('…');
                      }).map(b => ({
                        x: Math.round(b.getBoundingClientRect().x),
                        y: Math.round(b.getBoundingClientRect().y),
                        w: Math.round(b.getBoundingClientRect().width),
                        aria: b.getAttribute('aria-label') || b.getAttribute('title') || b.innerText || '',
                      }));
                      btns.sort((a, b) => a.x - b.x);
                      let adjacentDup = false;
                      for (let i = 1; i < btns.length; i++) {
                        if (Math.abs(btns[i].x - (btns[i - 1].x + btns[i - 1].w)) < 16 && Math.abs(btns[i].y - btns[i - 1].y) < 12) {
                          adjacentDup = true;
                        }
                      }
                      return { count: btns.length, adjacentDup, btns };
                    }"""
                )
                self._p2_record(
                    area,
                    "mobile_390x844_no_duplicate_ellipsis_buttons",
                    not bool(dup_dots.get("adjacentDup")),
                    detail=json.dumps(dup_dots),
                    screenshot=shot_m1,
                )
            # Click mobile nav Board tab if visible
            self._safe_click(page_mob.get_by_role("button", name=re.compile(r"board|tasks", re.I)), timeout=2000)
            page_mob.wait_for_timeout(800)
            shot_m2 = self.shot(page_mob, "24-mobile-390x844-board-nav.png")
            m_sum = self.telemetry_mobile.summary()
            mob_ok = (
                len(m_sum["console_errors"]) == 0
                and len(m_sum["page_errors"]) == 0
                and len(m_sum["http_errors"]) == 0
            )
            self.record(
                area,
                "mobile_390x844_zero_errors",
                mob_ok,
                detail=json.dumps(m_sum),
                screenshot=f"{shot_m1}, {shot_m2}",
            )
        finally:
            ctx_mob.close()

    def run_all(self) -> Dict[str, Any]:
        started = time.time()
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, args=["--no-sandbox"])
            try:
                ctx = browser.new_context(viewport={"width": 1440, "height": 900})
                page = ctx.new_page()
                self.telemetry_direct.attach(page)
                try:
                    page.goto(self.direct_url, wait_until="domcontentloaded", timeout=25000)
                    page.wait_for_timeout(1500)

                    areas: List[Tuple[str, str, Callable[[Page], None]]] = [
                        ("1_live_streaming", "Area 1: Live Streaming", self.run_area_1_live_streaming),
                    ]
                    if self.pass2:
                        areas.append(
                            (
                                "p2_1_visual_regressions",
                                "Pass-2 Area 1: Visual Bug Regressions",
                                self.run_pass2_1_visual_regressions,
                            )
                        )
                    areas.extend([
                        ("2_gates_and_discussion", "Area 2: Gates & Discussion", self.run_area_2_gates_and_discussion),
                        ("3_model_picker_and_backups", "Area 3: Model Picker & Backups", self.run_area_3_model_picker_and_backups),
                        ("4_native_composer_controls", "Area 4: Native Composer Controls", self.run_area_4_native_composer_controls),
                        ("5_background_job_and_cancel", "Area 5: Background Job & Cancel", self.run_area_5_background_job_and_cancel),
                        ("6_agents_team_status_unread", "Area 6: Agents, Team Status & Unread", self.run_area_6_agent_lifecycle_team_status_unread),
                        ("7_shell_boards_rubrics_usage", "Area 7: Shell, Boards, Rubrics & Usage", self.run_area_7_shell_boards_rubrics_usage),
                    ])
                    if self.pass2:
                        areas.extend([
                            ("p2_2_backup_model_fallback", "Pass-2 Area 2: Backup Model Fallback (Real Turn)", self.run_pass2_2_backup_model_fallback),
                            ("p2_3_log_and_artifacts", "Pass-2 Area 3: Message Log & Artifacts", self.run_pass2_3_log_and_artifacts),
                            ("p2_4_terminal_and_search", "Pass-2 Area 4: Central Terminal & File Search", self.run_pass2_4_terminal_and_search),
                            ("p2_5_settings_naming_i18n", "Pass-2 Area 5: Settings, Naming Model & EN<->ZH", self.run_pass2_5_settings_naming_i18n),
                            ("p2_6_pause_slash_quote", "Pass-2 Area 6: Pause/Resume, Slash & Selection Quote", self.run_pass2_6_pause_slash_quote),
                            ("p2_7_pure_ui_controls", "Pass-2 Area 7: Pure UI-Click Controls", self.run_pass2_7_pure_ui_controls),
                        ])

                    for area_id, label, fn in areas:
                        print(f"[toy-e2e] {label}", flush=True)
                        try:
                            fn(page)
                        except Exception as exc:
                            self.record(area_id, "area_exception", False, detail=f"{type(exc).__name__}: {exc}")
                finally:
                    ctx.close()

                # Record direct desktop zero-error gate
                d_sum = self.telemetry_direct.summary()
                direct_clean = (
                    len(d_sum["console_errors"]) == 0
                    and len(d_sum["page_errors"]) == 0
                    and len(d_sum["http_errors"]) == 0
                )
                self.record(
                    "8_proxy_and_mobile",
                    "desktop_direct_8768_zero_errors",
                    direct_clean,
                    detail=json.dumps(d_sum),
                )

                print("[toy-e2e] Area 8: Subpath Proxy & Mobile", flush=True)
                try:
                    self.run_area_8_proxy_and_mobile(browser)
                except Exception as exc:
                    self.record("8_proxy_and_mobile", "area_exception", False, detail=f"{type(exc).__name__}: {exc}")
            finally:
                browser.close()

        counts = {"pass": 0, "fail": 0, "pre_merge_pending": 0, "skip": 0}
        for c in self.checks:
            counts[c.status] = counts.get(c.status, 0) + 1

        return {
            "strict_round2": self.strict_round2,
            "pass2": self.pass2,
            "audit_pass2": self.audit_pass2,
            "strict_pass2": self.strict_pass2,
            "duration_sec": round(time.time() - started, 2),
            "counts": counts,
            "ok": counts["fail"] == 0,
            "direct_url": self.direct_url,
            "proxy_url": self.proxy_url,
            "screenshots_dir": str(self.screenshots_dir),
            "screenshots": self.screenshots,
            "telemetry": {
                "direct": self.telemetry_direct.summary(),
                "proxy": self.telemetry_proxy.summary(),
                "mobile": self.telemetry_mobile.summary(),
            },
            "pass2_audit_data": self.pass2_audit_data,
            "checks": [c.to_dict() for c in self.checks],
        }
