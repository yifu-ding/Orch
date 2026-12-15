import base64
import os
import tempfile
import unittest
from pathlib import Path
from urllib.parse import quote

from rt_helpers import RunInfo, milestone, snapshot
from test_rt_j import call, make
from orch.runtime import reports

try:
    from playwright.sync_api import sync_playwright, expect
except ImportError:
    sync_playwright = None


class TestReports(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / "project"
        self.notes = self.root / "subpages"
        self.notes.mkdir(parents=True)
        self.path = self.notes / "Pilot-report.md"
        self.path.write_text("# The pilot\n\n![[chart.png]]", encoding="utf-8")
        self.image = self.notes / "chart.png"
        self.image.write_bytes(base64.b64decode(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2MxsAAAAASUVORK5CYII="))
        self.rt, self.board, server, self.port = make(temp.name)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.rt.snap = snapshot(RunInfo(id="run1", project="demo", workspace=str(self.root)),
                                milestone("m8", "current", title="Pilot：first cohort"),
                                milestone("m9", "current", title="Experiment"),
                                milestone("m4", "done", title="Analysis"),
                                milestone("m7", "pending", title="Replication"))
        self.url = "/api/report?run=run1&milestone=m8"
        self.request = {"run": "run1", "milestone": "m4", "request": "Write in English.", "id": "report1"}

    def get(self, url):
        return call(self.port, "GET", url)

    def post(self, **fields):
        return call(self.port, "POST", "/api/reports", {**self.request, **fields})

    def test_discovery_is_read_only_and_run_scoped(self):
        self.assertEqual(self.get(self.url)[1]["text"], self.path.read_text())
        self.assertEqual(self.get("/api/reports?run=run1")[1]["items"]["m4"],
                         {"path": "reports/run1/m4.md", "status": "missing"})
        self.assertEqual(self.get("/api/reports?run=other")[0], 404)
        self.assertEqual(self.get(self.url.replace("m8", "unknown"))[0], 404)
        self.assertFalse((self.root / "reports").exists())
        self.assertFalse(self.rt.got)

    def test_image_must_be_embedded_and_stay_in_project(self):
        self.assertEqual(self.get(self.url + "&image=chart.png"), (200, self.image.read_bytes()))
        (self.notes / "private.png").write_bytes(b"secret")
        (self.root.parent / "outside.png").write_bytes(b"secret")
        (self.notes / "link.png").symlink_to(self.root.parent / "outside.png")
        self.path.write_text("![[../../outside.png]] ![[link.png]] ![[./note.md]] ![[.env/keys.png]]")
        for target in ["private.png", "../../outside.png", "link.png", "./note.md", ".env/keys.png"]:
            self.assertEqual(self.get(self.url + "&image=" + quote(target))[0], 404)
        self.path.unlink()
        self.path.symlink_to(self.root.parent / "outside.png")
        self.assertEqual(self.get(self.url)[0], 404)

    def test_generation_only_for_missing_report(self):
        for key in ("m8", "m100"):
            self.assertEqual(self.post(milestone=key)[0], 409)
        self.assertEqual(self.post(run="other")[0], 409)
        self.assertEqual(self.post(request=" ")[0], 409)
        self.assertFalse(self.rt.got)
        self.assertEqual(self.post()[0], 200)
        command, = self.rt.got
        self.assertEqual(command.agent, "manager")
        for part in ["m4", "Analysis", "Write in English.", "reports/run1/m4.md", "report/SKILL.md",
                     "direct and concrete", "does not verify numbers or source files"]:
            self.assertIn(part, command.text)
        output = self.root / "reports/run1/m4.md"
        output.parent.mkdir(parents=True)
        output.write_text("# Result")
        self.assertEqual(self.get(self.url.replace("m8", "m4"))[1]["text"], "# Result")
        self.assertEqual(self.post(id="report2")[0], 409)
        self.assertEqual(len(self.rt.got), 1)

    def test_partial_report_does_not_start_or_finish_work(self):
        for key in ("m7", "m9"):
            self.assertEqual(self.post(milestone=key, id="report-" + key)[0], 200)
            command = self.rt.got[-1]
            self.assertEqual(command.agent, "manager")
            self.assertIn(f"reports/run1/{key}.md", command.text)
            self.assertIn("current progress", command.text)
            self.assertIn("milestone status", command.text)
        self.assertEqual([type(command).__name__ for command in self.rt.got], ["Chat", "Chat"])

    def test_revision_targets_the_existing_file_and_preserves_the_prompt(self):
        report = self.get(self.url)[1]
        prompt = "只改结论第二段。\n保留 {alpha} 和原表。"
        status, _ = self.post(milestone="m8", action="revise", base=report["digest"], request=prompt,
                              agent="worker-1", path="wrong.md")
        self.assertEqual(status, 200)
        command, = self.rt.got
        self.assertEqual(command.agent, "manager")
        for part in ("m8", "Pilot：first cohort", "subpages/Pilot-report.md", prompt, "verbatim", "instead of creating a new report",
                     "does not verify numbers or source files", "milestone status"):
            self.assertIn(part, command.text)
        self.assertNotIn("wrong.md", command.text)
        self.assertEqual(self.path.read_text(), report["text"])

    def test_revision_requires_the_same_readable_report(self):
        digest = self.get(self.url)[1]["digest"]
        for fields in ({"request": "  "}, {"milestone": "m4"}, {"action": "other"}, {"base": ""}):
            self.assertEqual(self.post(**{"milestone": "m8", "action": "revise", "base": digest, **fields})[0], 409)
        self.path.write_text("# Edited")
        self.assertEqual(self.post(milestone="m8", action="revise", base=digest)[0], 409)
        self.path.unlink()
        self.assertEqual(self.post(milestone="m8", action="revise", base=digest)[0], 409)
        self.assertFalse(self.rt.got)

    def test_switch_workspace_and_ambiguous_legacy_names(self):
        state = self.rt.state()
        other = self.root.parent / "second"
        other.mkdir()
        state["run"]["workspace"] = str(other)
        self.assertEqual(reports.catalog(state, "run1")["m8"].status, "missing")
        state["run"]["workspace"] = str(self.root)
        (self.notes / "Pilot-实验报告.md").write_text("# Other results")
        self.assertEqual(reports.catalog(state, "run1")["m8"].status, "blocked")
        self.assertEqual(self.get(self.url)[0], 404)
        state["milestones"][0]["title"] = "Pilotage"
        self.assertEqual(reports.catalog(state, "run1")["m8"].status, "missing")

    def test_completed_run_can_request_without_reopening(self):
        self.rt.snap.finished = True
        self.assertEqual(self.post()[0], 200)
        self.assertTrue(self.rt.snap.finished)
        self.assertEqual([type(command).__name__ for command in self.rt.got], ["Chat"])

    def test_shared_legacy_prefix_does_not_block_generation(self):
        self.rt.snap.milestones[1].title = "Pilot：continued training"
        entries = self.get("/api/reports?run=run1")[1]["items"]
        for key in ("m8", "m9"):
            self.assertEqual(entries[key], {"path": f"reports/run1/{key}.md", "status": "missing"})
            self.assertEqual(self.post(milestone=key, id="generate-" + key)[0], 200)
            self.assertIn(f"reports/run1/{key}.md", self.rt.got[-1].text)
        self.assertEqual(self.path.read_text(), "# The pilot\n\n![[chart.png]]")

    def test_exact_legacy_title_wins_over_shared_prefix(self):
        self.rt.snap.milestones[1].title = "Pilot"
        entries = self.get("/api/reports?run=run1")[1]["items"]
        self.assertEqual(entries["m8"]["status"], "missing")
        self.assertEqual(entries["m9"], {"path": "subpages/Pilot-report.md", "status": "ready"})

    def open_reader(self):
        driver = sync_playwright().start()
        self.addCleanup(driver.stop)
        browser = driver.chromium.launch(headless=True, executable_path=os.environ.get("ORCH_TEST_CHROMIUM"))
        self.addCleanup(browser.close)
        page = browser.new_page(viewport={"width": 1440, "height": 960})
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        self.addCleanup(self.assertFalse, errors)
        page.goto(f"http://127.0.0.1:{self.port}/")
        page.locator("#openreports").click()
        return page

    @unittest.skipUnless(sync_playwright, "Playwright required")
    def test_change_request_stays_with_report_and_survives_conflict(self):
        page = self.open_reader()
        ask = page.get_by_role("button", name="Ask for changes")
        send = page.get_by_role("button", name="Send request")
        field = page.get_by_label("Requested changes")
        ask.click()
        expect(field).to_be_focused()
        field.fill("  ")
        expect(send).to_be_disabled()
        field.fill("Keep only the first table.")
        page.get_by_role("button", name="Cancel").click()
        page.set_viewport_size({"width": 390, "height": 844})
        page.locator(".report-picker").select_option("m7")
        expect(ask).to_have_count(0)
        page.locator(".report-picker").select_option("m8")
        ask.click()
        expect(field).to_have_value("Keep only the first table.")
        self.path.write_text("# Revised by another writer")
        send.click()
        expect(page.locator(".report-feedback")).to_contain_text("Refresh")
        expect(field).to_be_enabled()
        self.assertFalse(self.rt.got)
        page.keyboard.press("Escape")
        page.get_by_role("button", name="Refresh", exact=True).click()
        expect(page.locator(".report-paper h1")).to_have_text("Revised by another writer")
        ask.click()
        expect(field).to_have_value("Keep only the first table.")
        send.click()
        expect(page.locator(".report-changes")).to_contain_text("Request sent")
        page.get_by_role("button", name="Done", exact=True).click()
        ask.click()
        expect(field).to_have_value("")
        self.assertEqual(len(self.rt.got), 1)
        self.assertIn("Keep only the first table.", self.rt.got[0].text)

    @unittest.skipUnless(sync_playwright, "Playwright required")
    def test_report_reader_and_generation(self):
        self.path.write_text("""---
sort_index: 1
---
# Pilot
> [!summary] Summary
> 1. Refer to @tbl:metrics, @fig:trend and $x^2$ [^note].

<!-- vml {"v":2,"width":0.42,"rows":[{"width":0.9,"captions":["Results {#fig:trend}"]}]} -->
|Metric|Score|
|---|---:|
|Accuracy|65%|

Scores {#tbl:metrics}

![[chart.png]]
<!-- /vml -->

<!-- vml {"v":2,"type":"text","cols":2} -->
Left

Right
<!-- /vml -->

[^note]: <script>bad()</script>

    |Note|Value|
    |---|---|
    |Score|65%|
""")
        page = self.open_reader()
        article = page.locator(".report-paper")
        expect(article.locator("h1")).to_have_text("Pilot")
        expect(article.locator("figcaption")).to_have_text(["Table 1. Scores", "Figure 1. Results"])
        expect(article.locator("math")).to_have_count(1)
        expect(article.locator(".report-ref")).to_have_count(3)
        expect(article).not_to_contain_text("sort_index")
        expect(article.locator("script")).to_have_count(0)
        expect(article.locator(".report-notes table")).to_have_count(1)
        table, chart = article.locator("figure").all()
        self.assertLess(table.bounding_box()["x"], chart.bounding_box()["x"])
        article.locator(".report-image").click()
        expect(page.locator(".report-zoom")).to_be_visible()
        page.keyboard.press("Escape")
        page.set_viewport_size({"width": 390, "height": 844})
        self.assertLess(table.bounding_box()["y"], chart.bounding_box()["y"])
        generate = page.get_by_role("button", name="Generate Report")
        expect(generate).to_have_count(0)
        for key in ("m7", "m4", "m9"):
            page.locator(".report-picker").select_option(key)
            expect(generate).to_be_visible()
            expect(page.locator(".report-empty")).to_contain_text(f"reports/run1/{key}.md")
        self.assertFalse(self.rt.got)
        page.get_by_label("Request to manager").fill("Write in English.")
        generate.click()
        expect(page.locator(".report-empty")).to_contain_text("Request sent")
        self.assertEqual(len(self.rt.got), 1)
        self.assertIn("Write in English.", self.rt.got[0].text)
        self.assertIn("reports/run1/m9.md", self.rt.got[0].text)
