"""Real Chromium interaction tests against isolated milestones and the real command handler."""
from __future__ import annotations

import json
import os
from pathlib import Path
import unittest
from urllib.parse import urlparse

from rt_helpers import *
from orch.runtime import milestones as M
from test_rt_k import state_fixture

try:
    from playwright.sync_api import sync_playwright, expect
except ImportError:
    sync_playwright = None


@unittest.skipUnless(sync_playwright, "Playwright required")
class TestTaskFlowBrowser(unittest.TestCase):
    def setUp(self):
        driver = sync_playwright().start()
        self.addCleanup(driver.stop)
        opts = {"headless": True}
        if os.environ.get("ORCH_TEST_CHROMIUM"):
            opts["executable_path"] = os.environ["ORCH_TEST_CHROMIUM"]
        browser = driver.chromium.launch(**opts)
        self.addCleanup(browser.close)
        self.page = browser.new_page(viewport={"width": 1440, "height": 960})
        self.errors, self.posts = [], []
        self.page.on("pageerror", lambda error: self.errors.append(str(error)))
        self.shown, self.snap = state_fixture()
        self.snap.milestones = [
            milestone("m1", "done", title="Data readiness", text="Sources, quality checks and cohort definitions.", checklist_path="/run/checklist-1.md"),
            milestone("m2", "current", title="Baseline reproduction", text="Reproduce methods and record their training setup.", checklist_path="/run/checklist-2.md"),
            milestone("m3", "pending", title="Multicenter training", text="Compare centers and build a shared training pipeline.", checklist_path="/run/checklist-3.md"),
            milestone("m4", "pending", title="Independent evaluation", text="Validate results across centers with independent review.", checklist_path="/run/checklist-4.md"),
        ]
        self.ck = {"path": "/run/checklist-2.md", "digest": "ck1", "complete": False, "error": "", "steps": [
            {"title": "Preparation", "done": False, "items": [[True, "Confirm dataset versions"], [False, "Record baseline configuration"],
                [False, "Run the baseline experiment"], [False, "Compare reported and reproduced metrics"]]},
            {"title": "Review", "done": False, "items": [[False, "~~Archived protocol~~"], [False, "Independent review and sign-off"]]},
        ]}
        self.assets = Path(__file__).resolve().parents[1] / "orch/runtime/page"
        self.page.add_init_script("window.EventSource = class extends EventTarget { close(){} };")
        self.page.route("http://board.test/**", self.route)
        self.page.goto("http://board.test/", wait_until="networkidle")

    def state(self):
        self.shown["milestones"] = to_dict(self.snap.milestones)
        self.shown["task_flow_revision"] = M.flow_revision(self.snap.milestones)
        self.shown["checklist"] = self.ck
        self.shown["checklists"] = {"m2": self.ck}
        self.shown["gates"] = getattr(self, "plan_gates", {})
        return self.shown

    def route(self, route):
        url = urlparse(route.request.url)
        if not url.path.startswith("/api/"):
            route.fulfill(path=self.assets / (url.path.lstrip("/") or "index.html")); return
        if url.path == "/api/command":
            body = route.request.post_data_json
            self.posts.append(body)
            command = from_dict(UserCommand, body)
            acts = M.module().decide(self.snap, command)
            reply = next(a for a in acts if isinstance(a, CommandReply))
            for a in acts:
                if isinstance(a, SetMilestones):
                    self.snap.milestones = list(a.milestones)
            self.shown["rev"] += 1
            route.fulfill(json={"ok": reply.ok, "shown": "Saved." if reply.ok else "Plan changed; reopen the editor."}); return
        data = {"/api/state": self.state(), "/api/messages": {"messages": [], "remaining": 0},
                "/api/checklist": self.ck, "/api/live": {"items": [], "next": 0},
                "/api/golden": {"text": "", "digest": ""}, "/api/audit_notes": {"text": "", "digest": ""},
                "/api/audit": {"report": "", "running": False}}.get(url.path, {})
        route.fulfill(json=data)

    def open(self):
        self.page.locator("#opentaskflow").click()
        expect(self.page.locator("#taskflow")).to_be_visible()
        expect(self.page.locator(".flow-node")).to_have_count(4)

    def test_unapproved_plan_is_visible_without_starting_work(self):
        proposed = to_dict(self.snap.milestones)
        proposed += [{**proposed[-1], "id": "m5", "title": "Full evaluation"},
                     {**proposed[-1], "id": "m6", "title": "Clinical sign-off"}]
        self.snap.milestones = []
        self.plan_gates = {"plan1": {"id": "plan1", "kind": "plan", "new": proposed,
            "opened": 1, "closed": 0, "options": [],
            "text": "\n".join(f"{i}. {m['title']} — Run `baseline` and check **results**."
                              for i, m in enumerate(proposed, 1))}}
        self.page.reload(wait_until="networkidle")
        expect(self.page.locator("#needs .gate ol > li")).to_have_count(6)
        expect(self.page.locator("#progress .mscard")).to_have_count(6)
        expect(self.page.locator("#progress")).to_contain_text("Awaiting approval")
        expect(self.page.locator("#progress .ms-start")).to_have_count(0)
        expect(self.page.locator("#progress details")).to_have_count(0)
        self.page.locator("#progress .mscard").nth(1).click()
        expect(self.page.locator("#progress .proposed-content h3")).to_have_text(proposed[1]["title"])
        self.page.locator("#progress").get_by_role("button", name="Review plan", exact=True).click()
        expect(self.page.locator("#dlg")).to_be_visible()
        expect(self.page.locator("#dlg-b ol > li")).to_have_count(6)
        expect(self.page.locator("#dlg-b li b").first).to_have_text(proposed[0]["title"])
        expect(self.page.locator("#dlg").get_by_role("button", name="Approve", exact=True)).to_be_visible()
        expect(self.page.locator("#dlg").get_by_role("button", name="Ask for changes", exact=True)).to_be_visible()
        self.page.locator("#dlg-a").get_by_role("button", name="Close", exact=True).click()
        self.page.locator("#opentaskflow").click()
        expect(self.page.locator("#taskflow li")).to_have_count(6)
        expect(self.page.locator("#taskflow")).to_contain_text("Awaiting approval")
        expect(self.page.get_by_role("button", name="Edit flow", exact=True)).to_have_count(0)
        self.page.locator("#taskflow").get_by_role("button", name="Review plan", exact=True).click()
        expect(self.page.locator("#taskflow")).to_be_hidden()
        expect(self.page.locator("#dlg")).to_be_visible()
        self.page.locator("#dlg-a").get_by_role("button", name="Close", exact=True).click()
        self.assertEqual(self.posts, [])
        self.assertEqual(self.snap.milestones, [])
        # Once withdrawn, a proposal must no longer appear as a live plan.
        self.plan_gates["plan1"]["closed"] = 2
        self.plan_gates["plan1"]["withdrawn"] = True
        self.page.reload(wait_until="networkidle")
        expect(self.page.locator("#progress .mscard")).to_have_count(0)
        expect(self.page.locator("#progress")).to_contain_text("No milestones yet.")
        self.assertEqual(self.errors, [])


    def test_team_status_refreshes_reports_and_stops_polling_on_close(self):
        requests = []
        text = ["# Team status\n\n## Worker 1\n\n- Status: Writing\n- Assignment: ~~Old~~ Current task\n\n## Critic 1\n\n- Status: Idle\n- [Full report](<rounds/r1/t2-worker-1.output.md>)\n"]
        def status(route):
            requests.append(route.request.url)
            route.fulfill(json={"text": text[0]})
        self.page.route("**/api/team-status", status)
        self.page.route("**/api/turn?*", lambda route: route.fulfill(json={"output": "# Review result\nAll checks passed."}))
        self.page.clock.install()
        button = self.page.get_by_role("button", name="Status", exact=True)
        button.click()
        panel = self.page.locator("#status-panel")
        expect(panel).to_be_visible()
        expect(panel.locator("h2")).to_have_text(["Team status", "Worker 1", "Critic 1"])
        expect(panel.locator("del")).to_have_text("Old")
        panel.get_by_role("button", name="Full report").click()
        expect(self.page.locator("#dlg-b")).to_contain_text("All checks passed.")
        self.page.locator("#dlg").get_by_role("button", name="Close").click()
        text[0] = "# Team status\n\n## Worker 1\n\n- Status: Idle\n"
        self.page.clock.run_for(5100)
        expect(panel).to_contain_text("Status: Idle")
        self.assertEqual(len(requests), 2)
        panel.get_by_role("button", name="Close", exact=True).click()
        expect(button).to_have_attribute("aria-expanded", "false")
        self.page.clock.run_for(10000)
        self.assertEqual(len(requests), 2)
        button.click()
        expect(panel).to_be_visible()
        self.page.keyboard.press("Escape")
        expect(panel).not_to_be_visible()
        self.assertEqual(self.posts, [])
        self.assertEqual(self.errors, [])

    def test_card_report_opens_the_selected_milestone_and_returns_to_flow(self):
        items = {item.id: {"path": item.id + ".md", "status": "ready" if item.id == "m1" else "missing"}
                 for item in self.snap.milestones}
        self.page.route("**/api/reports?*", lambda route: route.fulfill(json={"items": items, "request": "Collect results"}))
        self.page.route("**/api/report?*milestone=m1", lambda route: route.fulfill(json={**items["m1"], "text": "# Findings"}))
        self.open()
        for footer in self.page.locator(".flow-node-bottom").all():
            expect(footer.locator("button.link")).to_have_text(["Report ↗", "Open ↗"])
        self.page.get_by_role("button", name="Report for Data readiness").click()
        expect(self.page.locator(".report-paper h1")).to_have_text("Findings")
        self.page.keyboard.press("Escape")
        expect(self.page.locator(".flow-viewport")).to_be_visible()
        self.page.get_by_role("button", name="Report for Multicenter training").click()
        expect(self.page.locator(".report-empty")).to_contain_text("m3.md")
        self.page.get_by_role("button", name="Close reports").click()
        expect(self.page.locator(".flow-viewport")).to_be_visible()
        self.assertEqual(self.posts, [])
        self.assertEqual(self.errors, [])

    def test_milestone_selection_preserves_horizontal_scroll(self):
        self.page.add_style_tag(content="#progress .ms {width: 420px; max-width: 100%;}")
        strip = self.page.locator("#progress .ms")
        position = strip.evaluate("el => {el.scrollLeft = el.scrollWidth; return el.scrollLeft;}")
        self.assertGreater(position, 0)
        self.page.locator(".mscard").nth(3).click()
        expect(self.page.locator(".ck-list summary")).to_contain_text("Task board · Milestone 4")
        self.assertAlmostEqual(strip.evaluate("el => el.scrollLeft"), position, delta=1)
        self.page.get_by_label("Hide finished tasks").check()
        self.assertAlmostEqual(strip.evaluate("el => el.scrollLeft"), position, delta=1)
        self.page.locator(".mscard").nth(3).press("Enter")
        self.assertAlmostEqual(strip.evaluate("el => el.scrollLeft"), position, delta=1)
        self.assertEqual(self.posts, [])
        self.assertEqual(self.errors, [])

    def test_full_page_connections_cancel_save_and_reload(self):
        self.open()
        self.assertEqual(self.posts, [])
        self.page.get_by_role("button", name="Edit flow", exact=True).click()
        self.page.get_by_role("button", name="Move Multicenter training", exact=True).click()
        panel = self.page.locator(".flow-inspector")
        panel.get_by_label("Baseline reproduction").uncheck()
        panel.get_by_label("Data readiness").check()
        expect(self.page.locator(".flow-stage-label").filter(has_text="2 in parallel")).to_be_visible()
        self.assertEqual(self.posts, [])
        self.page.get_by_role("button", name="Cancel", exact=True).click()
        expect(self.page.locator(".flow-stage-label")).to_have_count(4)
        self.page.get_by_role("button", name="Edit flow", exact=True).click()
        self.page.get_by_role("button", name="Move Multicenter training", exact=True).click()
        panel.get_by_label("Baseline reproduction").uncheck()
        panel.get_by_label("Data readiness").check()
        self.page.get_by_role("button", name="Save flow", exact=True).click()
        expect(self.page.get_by_role("button", name="Edit flow", exact=True)).to_be_visible()
        self.assertEqual(len(self.posts), 1)
        self.assertEqual(self.posts[0]["dependencies"]["m3"], ["m1"])
        self.page.reload(wait_until="networkidle")
        self.open()
        expect(self.page.locator(".flow-stage-label").filter(has_text="2 in parallel")).to_be_visible()
        self.page.screenshot(path="/private/tmp/orch-task-flow.png")
        self.page.evaluate("document.documentElement.dataset.theme='dark'")
        self.page.screenshot(path="/private/tmp/orch-task-flow-dark.png")
        self.assertEqual(self.errors, [])

    def test_drag_milestone_parallel_then_order_tasks_and_keep_completion(self):
        self.open()
        handle = self.page.get_by_role("button", name="Move Multicenter training", exact=True)
        handle.scroll_into_view_if_needed()
        source = handle.bounding_box()
        self.page.mouse.move(source["x"] + 10, source["y"] + 10)
        self.page.mouse.down()
        self.page.mouse.move(source["x"] + 20, source["y"] + 20, steps=5)
        zone = self.page.locator('[data-milestone="m2"] .flow-drop-parallel')
        expect(zone).to_be_visible()
        target = zone.bounding_box()
        self.page.mouse.move(target["x"] + target["width"] / 2, target["y"] + target["height"] / 2, steps=12)
        self.page.mouse.up()
        expect(self.page.get_by_role("button", name="Save flow", exact=True)).to_be_enabled()
        expect(self.page.locator(".flow-stage-label").filter(has_text="2 in parallel")).to_be_visible()
        self.page.get_by_role("button", name="Save flow", exact=True).click()
        expect(self.page.get_by_role("button", name="Edit flow", exact=True)).to_be_visible()
        self.page.get_by_role("button", name="Open tasks for Baseline reproduction").click()
        expect(self.page.locator(".flow-task-row")).to_have_count(6)
        self.page.get_by_role("button", name="To do: Record baseline configuration", exact=True).click()
        self.page.get_by_role("button", name="To do: Run the baseline experiment", exact=True).click()
        expect(self.page.locator(".flow-task-row.selected")).to_have_count(2)
        self.page.get_by_role("button", name="Move selected tasks up", exact=True).click()
        expect(self.page.locator(".flow-task-copy").nth(0)).to_have_text("Record baseline configuration")
        expect(self.page.locator(".flow-task-copy").nth(1)).to_have_text("Run the baseline experiment")
        self.page.get_by_role("button", name="Cancel", exact=True).click()
        expect(self.page.locator(".flow-task-copy").nth(0)).to_have_text("Confirm dataset versions")
        self.page.get_by_role("button", name="To do: Record baseline configuration", exact=True).click()
        self.page.get_by_role("button", name="Move selected tasks up", exact=True).click()
        self.page.get_by_role("button", name="Save order", exact=True).click()
        expect(self.page.get_by_role("button", name="Save order", exact=True)).to_be_disabled()
        self.assertEqual(self.posts[-1]["type"], "UpdateTaskOrder")
        self.assertTrue(self.ck["steps"][0]["items"][0][0])
        expect(self.page.locator(".flow-task-row.completed")).to_have_count(1)
        expect(self.page.locator(".flow-task-copy del")).to_have_text("Archived protocol")
        self.page.screenshot(path="/private/tmp/orch-task-flow-tasks.png")
        self.page.get_by_role("button", name="Close Task flow", exact=True).click()
        self.page.locator("#opentaskflow").click()
        self.page.get_by_role("button", name="Open tasks for Baseline reproduction").click()
        expect(self.page.locator(".flow-task-copy").first).to_have_text("Record baseline configuration")
        # Dragging a multi-selection preserves its internal order.
        self.page.get_by_role("button", name="To do: Run the baseline experiment", exact=True).click()
        self.page.get_by_role("button", name="To do: Compare reported and reproduced metrics", exact=True).click()
        self.page.locator(".flow-task-row.selected").first.drag_to(self.page.locator(".flow-task-row").first,
            target_position={"x": 40, "y": 2})
        expect(self.page.locator(".flow-task-copy").first).to_have_text("Run the baseline experiment")
        self.page.get_by_role("button", name="Cancel", exact=True).click()
        self.page.get_by_role("button", name="Multicenter training", exact=False).last.click()
        expect(self.page.locator(".flow-task-intro h1")).to_have_text("Multicenter training")
        self.page.keyboard.press("Escape")
        expect(self.page.locator(".flow-node")).to_have_count(4)
        self.page.keyboard.press("Escape")
        expect(self.page.locator("#taskflow")).to_be_hidden()
        self.assertEqual(self.errors, [])

    def test_toggle_range_and_group_selections_leave_completion_unchanged(self):
        self.open()
        self.page.get_by_role("button", name="Open tasks for Baseline reproduction").click()
        rows = self.page.locator(".flow-task-row")
        selected = self.page.locator(".flow-task-row.selected")
        expect(rows.locator("input")).to_have_count(0)
        rows.first.locator(".flow-task-copy").click()
        rows.nth(2).click()
        expect(selected).to_have_count(2)
        expect(rows.first).to_have_attribute("aria-pressed", "true")
        expect(rows.first.locator(".flow-task-done")).to_have_text("✓")
        rows.nth(2).click()
        expect(selected).to_have_count(1)
        rows.nth(1).press("Space")
        rows.nth(3).click(modifiers=["Shift"])
        expect(selected).to_have_count(4)
        rows.nth(4).click()
        expect(selected).to_have_count(5)
        expect(self.page.locator(".flow-selection-count")).to_have_text("5 selected in 2 groups")
        self.page.get_by_role("button", name="Collapse all").click()
        expect(self.page.locator(".flow-folded-selection")).to_have_text(["4 selected", "1 selected"])
        self.page.get_by_role("button", name="Clear selection").click()
        self.page.get_by_role("button", name="Expand all").click()
        expect(selected).to_have_count(0)
        rows.nth(1).click()
        rows.nth(5).click()
        self.page.get_by_role("button", name="Move selected tasks up").click()
        expect(rows.first).to_contain_text("Record baseline configuration")
        expect(rows.nth(4)).to_contain_text("Independent review")
        expect(selected).to_have_count(2)
        self.page.get_by_role("button", name="Move group down: Preparation").click()
        self.page.get_by_role("button", name="Undo", exact=True).click()
        expect(rows.first).to_contain_text("Record baseline configuration")
        self.page.keyboard.press("Control+z")
        expect(rows.first).to_contain_text("Confirm dataset versions")
        expect(selected).to_have_count(2)
        expect(self.page.get_by_role("button", name="Save order", exact=True)).to_be_disabled()
        self.page.keyboard.press("Escape")
        expect(selected).to_have_count(0)
        expect(self.page.locator(".flow-task-main")).to_be_visible()
        expect(self.page.locator(".flow-task-row.completed")).to_have_count(1)
        self.assertEqual(self.posts, [])
        self.assertEqual(self.errors, [])

    def test_drag_nonadjacent_selection_shows_stack_and_keeps_order(self):
        self.open()
        self.page.get_by_role("button", name="Open tasks for Baseline reproduction").click()
        rows = self.page.locator(".flow-task-row")
        rows.nth(2).click()
        rows.first.click()
        rows.nth(4).click()
        start, end = rows.nth(2).bounding_box(), rows.nth(3).bounding_box()
        mouse = self.page.mouse
        mouse.move(start["x"] + 18, start["y"] + 20)
        mouse.down()
        mouse.move(end["x"] + 100, end["y"] + end["height"] - 5, steps=12)
        expect(self.page.locator(".flow-drag-source")).to_have_count(2)
        expect(self.page.locator(".flow-drag-preview")).to_be_visible()
        expect(self.page.locator(".flow-drag-count")).to_have_text("2 tasks")
        expect(self.page.locator(".flow-drag-sheet")).to_have_count(1)
        mouse.up()
        expect(self.page.locator(".flow-drag-preview, .flow-drag-source")).to_have_count(0)
        expect(rows.nth(2)).to_contain_text("Confirm dataset versions")
        expect(rows.nth(3)).to_contain_text("Run the baseline experiment")
        expect(self.page.locator(".flow-task-row.selected")).to_have_count(3)
        expect(rows.nth(4)).to_contain_text("Archived protocol")
        self.page.get_by_role("button", name="Save order", exact=True).click()
        expect(self.page.get_by_role("button", name="Save order", exact=True)).to_be_disabled()
        self.assertEqual(list(self.posts[-1]["order"]), ['["Preparation",0]'])
        self.assertEqual(self.errors, [])

    def test_parallel_insert_and_number_only_preserve_dependencies(self):
        for m in self.snap.milestones:
            m.flow_after = [] if m.id == "m1" else ["m1"]
        edges = M.flow_dependencies(self.snap.milestones)
        self.page.reload(wait_until="networkidle")
        self.open()
        card = lambda mid: self.page.locator('.flow-node[data-milestone="' + mid + '"]')
        card("m4").locator(".flow-grip").drag_to(card("m3"), target_position={"x": 120, "y": 22})
        expect(card("m4").locator(".flow-number")).to_have_text("03")
        expect(card("m3").locator(".flow-number")).to_have_text("04")
        self.page.get_by_role("button", name="Undo", exact=True).click()
        card("m4").locator(".flow-grip").drag_to(card("m2"), target_position={"x": 120, "y": 174})
        expect(card("m4").locator(".flow-number")).to_have_text("03")
        self.page.get_by_role("button", name="Save flow", exact=True).click()
        expect(self.page.get_by_role("button", name="Edit flow", exact=True)).to_be_visible()
        self.assertEqual(self.posts[-1]["milestone_ids"], ["m1", "m2", "m4", "m3"])
        self.assertEqual(self.posts[-1]["dependencies"], edges)
        self.page.reload(wait_until="networkidle")
        self.open()
        expect(card("m4").locator(".flow-number")).to_have_text("03")
        card("m3").locator(".flow-number").drag_to(card("m1"), target_position={"x": 120, "y": 160})
        expect(card("m3").locator(".flow-number")).to_have_text("02")
        self.page.get_by_role("button", name="Save flow", exact=True).click()
        expect(self.page.get_by_role("button", name="Edit flow", exact=True)).to_be_visible()
        self.assertEqual(self.posts[-1]["milestone_ids"], ["m1", "m3", "m2", "m4"])
        self.assertEqual(self.posts[-1]["dependencies"], edges)
        self.assertEqual(self.errors, [])

    def test_collapse_and_move_whole_groups_both_directions(self):
        self.open()
        self.page.get_by_role("button", name="Open tasks for Baseline reproduction").click()
        heads = self.page.locator(".flow-task-section-head")
        titles = heads.locator("h2")
        tasks = self.page.locator(".flow-task-row")
        self.page.get_by_role("button", name="Collapse all").click()
        expect(tasks).to_have_count(0)
        self.assertEqual(self.posts, [])
        heads.first.locator(".flow-task-section-grip").drag_to(heads.last)
        expect(titles).to_have_text(["Review", "Preparation"])
        expect(tasks).to_have_count(0)
        heads.last.locator(".flow-section-toggle").click()
        expect(tasks).to_have_count(4)
        heads.last.locator("h2").drag_to(heads.first)
        expect(titles).to_have_text(["Preparation", "Review"])
        expect(tasks).to_have_count(4)
        self.page.get_by_role("button", name="Move group down: Preparation").click()
        expect(titles).to_have_text(["Review", "Preparation"])
        self.page.get_by_role("button", name="Save order", exact=True).click()
        expect(self.page.get_by_role("button", name="Save order", exact=True)).to_be_disabled()
        self.assertEqual(self.posts[-1]["order"], {"__steps__": ['["Review",0]', '["Preparation",0]']})
        self.page.reload(wait_until="networkidle")
        self.open()
        self.page.get_by_role("button", name="Open tasks for Baseline reproduction").click()
        expect(titles).to_have_text(["Review", "Preparation"])
        expect(tasks).to_have_count(6)
        expect(tasks.nth(2)).to_have_class("flow-task-row completed")
        self.page.get_by_role("button", name="Collapse all").click()
        self.page.get_by_role("searchbox", name="Find a task").fill("dataset")
        expect(tasks).to_have_count(1)
        expect(heads.first).to_have_attribute("draggable", "false")
        self.page.get_by_role("searchbox", name="Find a task").fill("")
        expect(tasks).to_have_count(0)
        self.page.get_by_role("button", name="Expand all").click()
        expect(tasks).to_have_count(6)
        self.assertEqual(self.errors, [])

    def test_mobile_and_cycle_rejection_and_unsaved_close(self):
        self.page.set_viewport_size({"width": 390, "height": 844})
        self.open()
        self.page.get_by_role("button", name="Edit flow", exact=True).click()
        self.page.get_by_role("button", name="Move Baseline reproduction", exact=True).click()
        self.page.locator(".flow-inspector").get_by_label("Independent evaluation").click()
        expect(self.page.locator("#toast")).to_contain_text("loop")
        self.assertEqual(self.posts, [])
        self.page.locator(".flow-inspector").get_by_label("Data readiness").uncheck()
        self.page.get_by_role("button", name="Close connections", exact=True).click()
        self.page.get_by_role("button", name="Close Task flow", exact=True).click()
        expect(self.page.locator("#dlg[open]")).to_be_visible()
        self.page.locator("#dlg-a").get_by_role("button", name="Cancel", exact=True).click()
        expect(self.page.locator("#taskflow")).to_be_visible()
        self.page.get_by_role("button", name="Cancel", exact=True).click()
        self.page.screenshot(path="/private/tmp/orch-task-flow-mobile.png")
        self.assertEqual(self.page.evaluate("document.documentElement.scrollWidth <= innerWidth"), True)
        self.assertEqual(self.errors, [])
