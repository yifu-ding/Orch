import json
import unittest
from urllib.parse import urlparse

from test_rt_k import state_fixture
from pathlib import Path

try:
    from playwright.sync_api import Error, expect, sync_playwright
except ImportError:
    sync_playwright = None


@unittest.skipUnless(sync_playwright, 'browser tests require Playwright')
class TestBoardButtons(unittest.TestCase):
    def setUp(self):
        driver = sync_playwright().start()
        self.addCleanup(driver.stop)
        try:
            browser = driver.chromium.launch()
        except Error as exc:
            if 'Executable doesn\'t exist' in str(exc):
                self.skipTest('Playwright Chromium is not installed')
            raise
        self.addCleanup(browser.close)
        self.page = browser.new_page()
        assets = Path(__file__).resolve().parents[1] / "orch/runtime/page"
        def asset(route):
            name = urlparse(route.request.url).path.lstrip("/") or "index.html"
            route.fulfill(path=assets / name)
        self.page.route("http://board.test/**", asset)
        state, _ = state_fixture()
        self.page.add_init_script("window.snapshot = " + json.dumps(state) + ";")
        self.page.add_init_script("""
          window.requests = [];
          window.EventSource = class extends EventTarget { constructor(){ super(); window.events = this; } close(){} };
          window.fetch = async (url, options) => {
            if (options?.method === 'POST') {
              requests.push(JSON.parse(options.body));
              return new Promise(resolve => window.reply = (body, status = 200) => resolve(
                new Response(JSON.stringify(body), {status})));
            }
            const body = url.startsWith('api/state') ? snapshot : {messages: [], items: [], text: ''};
            return new Response(JSON.stringify(body));
          };
        """)
        self.page.goto('http://board.test/')
        expect(self.page.locator('#title')).to_have_text('demo')

    def test_reload_settings_waits_for_reply_and_shows_the_result(self):
        button = self.page.get_by_role("button", name="Reload settings")
        button.click()
        expect(button).to_be_disabled()
        self.assertEqual(self.page.evaluate("requests.at(-1).type"), "ReloadSettings")
        self.page.evaluate("reply({ok:true, shown:'Reloaded 2 project models.'})")
        expect(self.page.get_by_text("Reloaded 2 project models.")).to_be_visible()
        expect(button).to_be_enabled()

    def test_job_explanation_is_gray_text_beneath_id_and_above_command(self):
        self.page.evaluate("""() => {
          snapshot.jobs['worker-1/j7'].command = 'ssh gpu29 python train.py';
          snapshot.jobs['worker-1/j7'].description = '在 GPU1 上训练 BF16 对照组；<img src=x> 是说明文字。';
          snapshot.rev += 1;
          events.dispatchEvent(new MessageEvent('state', {data:'{}'}));
        }""")
        self.page.get_by_role('button', name='Open Worker 1 details', exact=True).click()
        block = self.page.locator('.job-detail').filter(has_text='worker-1/j7')
        line = block.locator('.job-description')
        expect(line).to_have_class('detail-hint job-description')
        expect(line).to_contain_text('在 GPU1 上训练 BF16 对照组；<img src=x> 是说明文字。')
        expect(line.locator('img')).to_have_count(0)
        self.assertEqual(line.evaluate('(el) => el.previousElementSibling.textContent.startsWith("Job ID:")'), True)
        self.assertEqual(line.evaluate('(el) => el.nextElementSibling.tagName'), 'PRE')

    def test_remote_completion_remains_visible_while_ssh_is_still_open(self):
        self.page.evaluate("""() => {
          Object.assign(snapshot.jobs['worker-1/j7'], {state:'ended', exit_code:0, woke:true,
            receipt:{host:'H20', path:'/run/r.json', token:'one', status:'completed', exit_code:0,
              checked_at:snapshot.now, transport_running:true}});
          snapshot.rev += 1;
          events.dispatchEvent(new MessageEvent('state', {data:'{}'}));
        }""")
        self.page.get_by_role('button', name='Open Worker 1 details', exact=True).click()
        block = self.page.locator('.job-detail').filter(has_text='worker-1/j7')
        expect(block.locator('.job-receipt')).to_contain_text('Remote task finished (exit 0)')
        expect(block.locator('.job-receipt')).to_contain_text('SSH command still listed')
        expect(block.locator('.job-receipt')).to_contain_text('H20:/run/r.json')

    def test_pending_milestone_can_start_alongside_current_ones(self):
        self.page.evaluate("""() => {
          snapshot.milestones = [
            {id:'m2', title:'Base direction', status:'current'},
            {id:'m3', title:'Activation direction', status:'pending'}
          ];
          snapshot.rev += 1;
          events.dispatchEvent(new MessageEvent('state', {data: JSON.stringify({rev:snapshot.rev})}));
        }""")
        self.page.locator('.ms-pending').get_by_role('button', name='Start', exact=True).click()
        self.assertEqual(self.page.evaluate("requests.at(-1).type"), "StartMilestone")
        self.assertEqual(self.page.evaluate("requests.at(-1).milestone_id"), "m3")
        self.page.evaluate("reply({ok:true})")

    def test_parallel_milestones_show_their_own_progress_and_board(self):
        self.page.evaluate("""() => {
          snapshot.milestones = [
            {id:'m2', title:'Base direction', status:'current'},
            {id:'m3', title:'Activation direction', status:'current'}
          ];
          snapshot.checklists = {
            m2:{steps:[{title:'Base task', done:false, items:[[false,'Base item']]}]},
            m3:{steps:[{title:'Activation task', done:true, items:[[true,'Activation item']]}]}
          };
          snapshot.rev += 1;
          events.dispatchEvent(new MessageEvent('state', {data: JSON.stringify({rev:snapshot.rev})}));
        }""")
        expect(self.page.locator('.mscard').nth(0)).to_contain_text('0 of 1 done')
        expect(self.page.locator('.mscard').nth(1)).to_contain_text('1 of 1 done')
        self.page.locator('.mscard').nth(1).click()
        board = self.page.locator('.ck-list')
        expect(board).to_have_attribute('open', '')
        expect(board.locator('h3')).to_have_text('Task board · Milestone 2')
        expect(board).to_contain_text('Activation item')
        expect(board).not_to_contain_text('Base item')
        self.page.evaluate("events.dispatchEvent(new MessageEvent('state', {data:'{}'}))")
        expect(board).to_contain_text('Activation item')
        self.page.locator('.mscard').nth(0).click()
        expect(board).to_contain_text('Base item')
        expect(board).not_to_contain_text('Activation item')

    def test_night_waits_for_confirmation(self):
        night = self.page.locator('#nightbtn')
        night.click()
        expect(night).to_be_disabled()
        expect(night).to_have_attribute('aria-pressed', 'false')
        self.page.evaluate("reply({ok:true, confirmed:{run:snapshot.run.id, at:snapshot.now+1, night:true}})")
        expect(night).to_have_attribute('aria-pressed', 'true')
        expect(night).to_be_enabled()

    def test_apply_locks_discussion_actions_and_recovers_from_error(self):
        self.page.locator("#talkbtn").click()
        self.page.locator("#talkwho").select_option("critic")
        apply = self.page.get_by_role("button", name="Apply discussion")
        end = self.page.get_by_role("button", name="End without applying")
        apply.click()
        self.page.get_by_role("button", name="Apply", exact=True).click()
        expect(self.page.get_by_role("button", name="Applying…")).to_be_disabled()
        expect(end).to_be_disabled()
        self.assertEqual(len(self.page.evaluate("requests")), 1)
        self.page.evaluate("reply({ok:false, shown:'Changed discussion'},409)")
        expect(apply).to_be_enabled()
        expect(end).to_be_enabled()

    def test_talk_is_centered_with_send_inside_composer(self):
        self.page.locator("#talkbtn").click()
        box = self.page.locator("#talkin")
        dialog = self.page.get_by_role("dialog")
        send = dialog.get_by_role("button", name="Send", exact=True)
        for width, viewport_height in [(1440, 1080), (390, 844)]:
            self.page.set_viewport_size({"width": width, "height": viewport_height})
            box.fill("two lines\nof text")
            window = dialog.bounding_box()
            self.assertGreater(window["y"], 0)
            self.assertLessEqual(window["width"], 850)
            self.assertLess(window["height"], viewport_height)
            self.assertAlmostEqual(window["x"] * 2 + window["width"], width, delta=1)
            self.assertAlmostEqual(window["y"] * 2 + window["height"], viewport_height, delta=1)
            composer = self.page.locator(".talk-compose").bounding_box()
            button = send.bounding_box()
            self.assertEqual(button["width"], button["height"])
            for axis, size in [("x", "width"), ("y", "height")]:
                gap = composer[axis] + composer[size] - button[axis] - button[size]
                self.assertTrue(0 < gap < 10)
            textarea = box.bounding_box()
            self.assertLessEqual(textarea["x"] + textarea["width"], button["x"])
        send.click()
        expect(send).to_be_disabled()
        self.assertEqual(self.page.evaluate("requests.at(-1).text"), "two lines\nof text")
        self.page.evaluate("reply({ok:true})")
        expect(box).to_have_value("")

    def test_talk_grows_on_wrap_shrinks_and_caps_height(self):
        self.page.locator("#talkbtn").click()
        box = self.page.locator("#talkin")
        height = lambda: box.bounding_box()["height"]
        small = height()
        box.fill("Wrapped words " * 50)
        self.assertGreater(height(), small)
        box.fill("many lines\n" * 200)
        self.assertLessEqual(height(), self.page.viewport_size["height"] * 0.48 + 1)
        box.fill("x")
        self.assertEqual(height(), small)

    def test_messages_share_a_page_with_milestones_and_scroll_for_content(self):
        self.page.locator("#msearch").fill("unmatched-search-value")
        for width, height in [(1280, 900), (390, 844)]:
            self.page.set_viewport_size({"width": width, "height": height})
            workspace = self.page.locator("#workspace")
            timeline = self.page.locator(".timeline")
            self.assertAlmostEqual(workspace.bounding_box()["height"], height, delta=1)
            self.assertLess(timeline.bounding_box()["height"], height - self.page.locator(".progress-card").bounding_box()["height"])
            before = timeline.bounding_box()["height"]
            messages = self.page.locator("#messages")
            messages.evaluate("""(el, h) => {
              el.innerHTML = '<details class="msg"><summary>Message</summary><p>Expanded text</p></details><div></div>';
              el.lastChild.style.height = h + 'px';
              el.querySelector('p').style.height = h + 'px';
            }""", height)
            self.assertEqual(timeline.bounding_box()["height"], before)
            self.assertGreater(messages.evaluate("el => el.scrollHeight - el.clientHeight"), 0)
            summary = messages.locator("summary")
            summary.click()
            self.assertAlmostEqual(timeline.bounding_box()["height"], height, delta=1)
            self.assertGreater(messages.evaluate("el => el.scrollHeight - el.clientHeight"), 0)
            summary.click()
            self.assertEqual(timeline.bounding_box()["height"], before)
            messages.evaluate("el => el.replaceChildren()")

    def test_hide_finished_tasks_and_restore_from_trash(self):
        board = self.page.locator(".ck-list")
        toggle = board.get_by_label("Hide finished tasks")
        toggle.check()
        self.assertFalse(board.evaluate("el => el.open"))
        board.get_by_role("heading", name="Task board").click()
        expect(board.get_by_text("write", exact=True)).to_be_visible()
        expect(board.get_by_text("read", exact=True)).to_have_count(0)
        toggle.uncheck()
        expect(board.get_by_text("read", exact=True)).to_be_visible()
        self.page.evaluate("""snapshot.agents['worker-2'].lifecycle = 'deleted';
                              events.dispatchEvent(new MessageEvent('state', {data:'{}'}))""")
        self.page.locator("#trash").click()
        self.page.get_by_role("button", name="Restore").click()
        self.assertEqual(self.page.evaluate("requests.at(-1).type"), "WorkerRestore")
        self.assertEqual(self.page.evaluate("requests.at(-1).agent"), "worker-2")
