import base64
import os
import tempfile
import json
import shutil
import subprocess
import shlex
from unittest.mock import patch
import unittest
from pathlib import Path
from urllib.parse import quote

from rt_helpers import RunInfo, milestone, snapshot
from test_rt_j import call, make
from orch.runtime import reports, report_history

REQUEST_TEXT = "请让负责这项工作的 worker 按当前进度汇总已有结果，用 report/SKILL.md 写中文报告。"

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
        result = subprocess.run(shlex.split(command.text.splitlines()[-1]), capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)
        receipt = json.loads((self.root / ".orch/report-history/run1.json").read_text())
        self.assertGreater(receipt["m4"]["report"]["generated_at"], 0)
        self.assertEqual(self.post(id="report2")[0], 409)
        self.assertEqual(len(self.rt.got), 1)

    def test_request_text_uses_the_owner_sentence_for_generate_and_update(self):
        self.assertEqual(reports.REQUEST, REQUEST_TEXT)
        board = self.taskboard()
        self.assertEqual(self.get("/api/reports?run=run1")[1]["request"], REQUEST_TEXT)
        self.assertEqual(self.post(request=REQUEST_TEXT)[0], 200)
        command, = self.rt.got
        self.assertEqual(command.agent, "manager")
        self.assertIn(REQUEST_TEXT, command.text)
        self.assertIn("reports/run1/m4.md", command.text)
        with patch.object(report_history.time, "time", return_value=100):
            report_history.record(self.root, "run1", "m8", "subpages/Pilot-report.md", "checklist.md")
        board.write_text(board.read_text().replace("[ ]", "[x]"))
        latest = self.get(self.url)[1]
        self.assertTrue(latest["update_available"])
        self.assertEqual(self.post(milestone="m8", action="update", base=latest["digest"],
                                  request=REQUEST_TEXT, id="update1")[0], 200)
        update_command = self.rt.got[-1]
        self.assertEqual(update_command.agent, "manager")
        self.assertIn(REQUEST_TEXT, update_command.text)
        for part in ("corresponding worker", "do not create a new Markdown file", "report/SKILL.md",
                     "orch.runtime.report_history"):
            self.assertIn(part, update_command.text)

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

    def taskboard(self):
        board = self.root / "checklist.md"
        board.write_text("## Task 1: Results\n- [x] First result\n- [ ] Second result\n")
        self.rt.snap.milestones[0].checklist_path = "checklist.md"
        return board

    def test_generation_receipts_ignore_manual_edits_and_survive_reload(self):
        board = self.taskboard()
        with patch.object(report_history.time, "time", return_value=100):
            report_history.record(self.root, "run1", "m8", "subpages/Pilot-report.md", "checklist.md")
        document = self.get(self.url)[1]
        self.assertEqual(document["generated_at"], 100)
        self.assertFalse(document["update_available"])
        self.path.write_text("# Manually edited by user")
        os.utime(self.path, (900, 900))
        self.assertFalse(self.get(self.url)[1]["update_available"])
        with patch.object(report_history.time, "time", return_value=200):
            board.write_text(board.read_text().replace("[ ]", "[x]"))
            latest = self.get(self.url)[1]
        self.assertTrue(latest["update_available"])
        self.assertEqual(latest["new_completed_count"], 1)
        self.assertEqual(latest["generated_at"], 100)
        # Requests must not mark an unfinished update as generated.
        self.assertEqual(self.post(milestone="m8", action="update", base=latest["digest"])[0], 200)
        self.assertEqual(self.get(self.url)[1]["generated_at"], 100)
        command = self.rt.got[-1].text
        for text in ("corresponding worker", "checklist.md", "m8", "subpages/Pilot-report.md",
                     "report/SKILL.md", "do not create a new Markdown file", "orch.runtime.report_history"):
            self.assertIn(text, command)
        with patch.object(report_history.time, "time", return_value=300):
            report_history.record(self.root, "run1", "m8", "subpages/Pilot-report.md", "checklist.md")
        self.assertFalse(self.get(self.url)[1]["update_available"])
        self.assertEqual(self.post(milestone="m8", action="update", base=latest["digest"])[0], 409)
        saved = json.loads((self.root / ".orch/report-history/run1.json").read_text())
        self.assertEqual([r["generated_at"] for r in saved["m8"]["generations"]], [100, 300])

    def test_unchecking_and_rechecking_is_new_completion(self):
        board = self.taskboard()
        with patch.object(report_history.time, "time", return_value=100):
            report_history.record(self.root, "run1", "m8", "subpages/Pilot-report.md", "checklist.md")
        board.write_text(board.read_text().replace("[x]", "[ ]"))
        self.assertFalse(self.get(self.url)[1]["update_available"])
        board.write_text(board.read_text().replace("[ ] First", "[x] First"))
        self.assertTrue(self.get(self.url)[1]["update_available"])

    def test_legacy_and_conflicting_update(self):
        self.taskboard()
        document = self.get(self.url)[1]
        self.assertIsNone(document["generated_at"])
        self.assertTrue(document["update_available"])
        self.path.write_text("# New user edits")
        self.assertEqual(self.post(milestone="m8", action="update", base=document["digest"])[0], 409)
        self.assertFalse(self.rt.got)
        fresh = self.get(self.url + "&freshness=1")[1]
        self.assertTrue(fresh["update_available"])
        self.assertNotIn("text", fresh)

    def test_missing_taskboard_cannot_update_or_record(self):
        self.assertFalse(self.get(self.url)[1]["update_available"])
        report_history.record(self.root, "run1", "m8", "subpages/Pilot-report.md", "")
        saved = json.loads((self.root / ".orch/report-history/run1.json").read_text())
        self.assertGreater(saved["m8"]["report"]["generated_at"], 0)

    @unittest.skipUnless(shutil.which("node"), "Node required")
    def test_update_button_polling_and_submission_without_browser(self):
        from test_rt_k import DOM_JS, PAGE
        # Reuse the page test's fake DOM, exercising reports.js itself.
        script = DOM_JS[:DOM_JS.index("const registry = {};")] + r"""
const doc = {documentElement: new El('html'), body: new El('body')};
const intervals = new Map(); let sequence = 0;
const win = {OrchReportMarkdown: {render: async () => {
  const article = new El('article'); const heading = new El('h1');
  heading.append('Report'); article.append(heading); return article;
}}};
const h = (tag, attrs = {}, ...children) => {
  const el = new El(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'on') for (const [event, callback] of Object.entries(value)) el.addEventListener(event, callback);
    else if (key === 'class') el.className = value;
    else if (key === 'data') Object.assign(el.dataset, value);
    else el[key] = value;
  }
  el.append(...children.flat(Infinity).filter(x => x != null)); return el;
};
const sandbox = {window: win, document: doc, URLSearchParams, console,
  setInterval: fn => {const id = ++sequence; intervals.set(id, fn); return id;},
  clearInterval: id => intervals.delete(id)};
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(dir, 'reports.js'), 'utf8'), sandbox);
const REQUEST = __REQUEST_TEXT__;
let fresh = {generated_at: 100, update_available: false, update_reason: 'Up to date'};
const requests = [], state = {run: {id: 'run1'}, agents: {manager: {id: 'manager', role: 'manager'}},
  milestones: [{id: 'm1', title: 'Results', status: 'current'}, {id: 'm2', title: 'Next', status: 'pending'},
    {id: 'm3', title: 'Blocked', status: 'pending'}]};
const reports = win.OrchReports.create({h, state: () => state, toast: text => assert.fail(text), md: x => x,
  getJson: async url => url.startsWith('api/reports?')
    ? {items: {m1: {status: 'ready'}, m2: {status: 'missing'}, m3: {status: 'blocked'}}, request: REQUEST}
    : url.includes('freshness=1') ? fresh : {...fresh, path: 'reports/run1/m1.md', text: '# Results', digest: 'abc'},
  sendRequest: async fields => {requests.push(fields); return {ok: true};}});
const settle = async () => {for (let i=0; i<15; i++) await new Promise(r => setImmediate(r));};
const button = name => doc.body.all().find(el => el.tagName === 'BUTTON' && el.textContent === name);
(async () => {
  reports.open('m1'); await settle();
  const update = button('Already latest'), ask = button('Ask for changes');
  assert.ok(update && ask); assert.equal(update.disabled, true);
  assert.equal(update.className.includes('report-ask'), true);
  assert.ok(update.parent.children.indexOf(update) < update.parent.children.indexOf(ask));
  fresh = {...fresh, update_available: true};
  for (const tick of intervals.values()) await tick();
  assert.equal(update.disabled, false);
  assert.equal(update.textContent, 'Update Report');
  update.fire('click'); await settle();
  assert.equal(requests.length, 1); assert.equal(requests[0].action, 'update');
  assert.equal(requests[0].request, REQUEST);
  assert.equal(requests[0].base, 'abc'); assert.equal(requests[0].milestone, 'm1');
  assert.equal(update.disabled, true);
  assert.equal(update.textContent, 'Update requested');
  fresh = {...fresh, generated_at: 200, update_available: false};
  for (const tick of intervals.values()) await tick();
  assert.equal(update.disabled, true);
  assert.equal(update.textContent, 'Already latest');
  fresh = {...fresh, update_available: true};
  for (const tick of intervals.values()) await tick();
  assert.equal(update.disabled, false);
  assert.equal(update.textContent, 'Update Report');
  button('Close').fire('click'); assert.equal(intervals.size, 0);
  for (const id of ['m2', 'm3']) {
    reports.open(id); await settle();
    const missing = button('No report yet');
    assert.ok(missing); assert.equal(missing.disabled, true);
    assert.equal(missing.className.includes('report-ask'), true);
    if (id === 'm2') {
      const input = doc.body.all().find(el => el.tagName === 'TEXTAREA');
      assert.equal(input.value, REQUEST);
    }
    button('Close').fire('click'); assert.equal(intervals.size, 0);
  }
})().catch(error => {console.error(error); process.exitCode = 1;});
"""
        with tempfile.TemporaryDirectory() as tmp:
            script_path = Path(tmp) / "reports-ui.js"
            script_path.write_text(script.replace("__REQUEST_TEXT__", json.dumps(REQUEST_TEXT, ensure_ascii=False)))
            fixture = Path(tmp) / "fixture.json"
            fixture.write_text("{}")
            result = subprocess.run([shutil.which("node"), str(script_path), str(PAGE), str(fixture)],
                                    capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 0, result.stderr)

    @unittest.skipUnless(sync_playwright, "Playwright required")
    def test_update_report_button(self):
        board = self.taskboard()
        report_history.record(self.root, "run1", "m8", "subpages/Pilot-report.md", "checklist.md")
        page = self.open_reader()
        update = page.locator(".report-update")
        expect(update).to_be_disabled()
        expect(update).to_have_text("Already latest")
        self.path.write_text("# User edits")
        page.get_by_role("button", name="Refresh", exact=True).click()
        expect(update).to_be_disabled()
        expect(update).to_have_text("Already latest")
        board.write_text(board.read_text().replace("[ ]", "[x]"))
        expect(update).to_be_enabled(timeout=8000)
        expect(update).to_have_text("Update Report")
        update.click()
        expect(page.locator(".report-update-feedback")).to_contain_text("Update requested")
        expect(update).to_be_disabled()
        expect(update).to_have_text("Update requested")
        self.assertEqual(len(self.rt.got), 1)
        self.assertEqual(self.rt.got[0].agent, "manager")
        self.assertIn("corresponding worker", self.rt.got[0].text)
        self.assertIn(REQUEST_TEXT, self.rt.got[0].text)
        report_history.record(self.root, "run1", "m8", "subpages/Pilot-report.md", "checklist.md")
        expect(update).to_have_text("Already latest", timeout=8000)
        expect(update).to_be_disabled()
        page.locator('.report-item[data-id="m7"]').click()
        expect(update).to_be_disabled()
        expect(update).to_have_text("No report yet")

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
            update = page.locator(".report-update")
            expect(update).to_have_count(1)
            expect(update).to_be_disabled()
            expect(update).to_have_text("No report yet")
            expect(page.get_by_label("Request to manager")).to_have_value(reports.REQUEST)
        self.assertFalse(self.rt.got)
        page.get_by_label("Request to manager").fill("Write in English.")
        generate.click()
        expect(page.locator(".report-empty")).to_contain_text("Request sent")
        self.assertEqual(len(self.rt.got), 1)
        self.assertIn("Write in English.", self.rt.got[0].text)
        self.assertIn("reports/run1/m9.md", self.rt.got[0].text)
