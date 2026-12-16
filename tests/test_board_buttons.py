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
            const body = url.startsWith('api/state') ? snapshot : {messages: [], items: [],
              text: url.startsWith('api/team-status') ? '# Team status\n\n## Worker 1\nReviewing results.' : ''};
            return new Response(JSON.stringify(body));
          };
        """)
        self.page.goto('http://board.test/')
        expect(self.page.locator('#title')).to_have_text('demo')

    def test_fullscreen_talk_docks_live_team_and_keeps_detailed_actions(self):
        page = self.page
        page.evaluate("""
          Object.assign(snapshot.agents.manager, {cancel_turn: "current", cancel_unavailable: "", status: "writing",
            removable_messages: [{id:"test", seq: 11, sender:"user", preview:"hello"}],
            insertable_messages: {test:"current"}});
          window.events.dispatchEvent(new Event("state"));
        """)
        page.locator("#talkbtn").click()
        self.assertEqual(page.evaluate("document.documentElement.dataset.talkFullscreen"), "true")
        expect(page.locator("#talkfullscreen")).to_have_text("Exit Full Screen")
        expect(page.locator("#talkfullscreen")).to_have_attribute("title", "Close Talk and return to the board")
        expect(page.locator("#talkclose")).to_be_hidden()
        team = page.locator(".team-card")
        expect(team).to_be_visible()
        rect = team.bounding_box()
        talk = page.locator("#talk .win").bounding_box()
        self.assertGreaterEqual(rect["x"], talk["x"] + talk["width"] - 1)
        expect(page.locator("#teamfold")).to_be_hidden()
        card = team.locator(".agent").filter(has_text="Manager").first
        worker = team.locator(".agent").filter(has_text="Worker 1").first
        worker.locator(".agent-quick-talk").click()
        expect(page.locator("#talkwho")).to_have_value("worker-1")
        self.assertEqual(page.evaluate("document.documentElement.dataset.talkFullscreen"), "true")
        expect(worker.locator(".agent-quick-talk")).to_be_visible()
        card.locator(".agent-quick-talk").click()
        expect(page.locator("#talkwho")).to_have_value("manager")
        self.assertEqual(card.locator(".cancel-turn").count(), 0, "no cancel button on the card")
        worker.locator(".agent-sum").click()
        row = worker.locator(".agent-actions")
        expect(row.locator("button", has_text="Talk").first).to_be_visible()
        buttons = row.locator("button").evaluate_all("(buttons) => buttons.map(b => b.getBoundingClientRect().y)")
        self.assertLess(max(buttons) - min(buttons), 2)
        worker.locator(".agent-sum").click()
        expect(worker.locator(".agent-quick-talk")).to_be_visible()
        card.locator(".agent-details-button").click()
        expect(page.locator("#dlg-b .term")).to_have_count(0)
        actions = page.locator("#dlg-b .waiting-actions button")
        first, second = [actions.nth(i).bounding_box() for i in (0, 1)]
        self.assertGreaterEqual(second["x"] - first["x"] - first["width"], 10)
        page.keyboard.press("Escape")
        card.locator(".agent-details-button").click()
        cancel = page.locator("#dlg-b button", has_text="Cancel turn")
        expect(cancel).to_be_enabled()
        cancel.click()
        body = page.evaluate("requests.at(-1)")
        self.assertEqual((body["type"], body["agent"], body["turn_id"]), ("CancelTurn", "manager", "current"))

    def test_fullscreen_status_switches_with_talk_and_jumps(self):
        page = self.page
        page.locator("#talkbtn").click()
        self.assertEqual(page.evaluate("document.documentElement.dataset.talkFullscreen"), "true")
        page.locator("#talkin").fill("Keep my manager draft")
        page.locator("#teamstatus").click()
        expect(page.locator("#talk-status-view")).to_be_visible()
        expect(page.locator("#talklog")).to_be_hidden()
        expect(page.locator("#talk-compose")).to_be_hidden()
        expect(page.locator("#talk-h")).to_have_text("Jump to")
        expect(page.locator("#teamstatus")).to_have_text("Talk")
        expect(page.locator("#talk-status-content")).to_contain_text("Reviewing results")
        expect(page.locator("#talkwho")).to_be_visible()
        page.locator("#talkwho").select_option("worker-1")
        expect(page.locator("#talkwindow")).to_have_attribute("data-view", "status")
        expect(page.locator("#talk-h")).to_have_text("Jump to")
        expect(page.locator("#talkwho")).to_have_value("worker-1")
        page.locator("#teamstatus").click()
        expect(page.locator("#talk-h")).to_have_text("Talk to")
        expect(page.locator("#talkwho")).to_have_value("manager")
        expect(page.locator("#talkin")).to_have_value("Keep my manager draft")
        page.locator("#talkwho").select_option("worker-1")
        expect(page.locator("#talkwindow")).to_have_attribute("data-view", "chat")
        expect(page.locator("#talkwho")).to_have_value("worker-1")
        page.locator("#teamstatus").click()
        expect(page.locator("#talkwindow")).to_have_attribute("data-view", "status")
        page.locator("#talkfullscreen").click()
        expect(page.locator("#talk")).to_be_hidden()
        self.assertEqual(page.evaluate("document.documentElement.dataset.talkFullscreen"), "false")
        expect(page.locator("#talkfullscreen")).to_have_text("Full Screen")

    def test_talk_nested_lists_and_equations(self):
        body = r"""3. **Options**
   - Compare $x^2$ and \(y^2\)
   - **Next steps**
     1. Calculate
     2. Verify

4. Result
   $$
   \frac{a}{b}
   $$

- Keep `$literal$` and $5 to $10
- Invalid $\invalidcommand$"""
        self.page.evaluate("""body => {
            snapshot.messages.mr.body = body;
            window.events.dispatchEvent(new Event("state"));
        }""", body)
        self.page.locator("#talkbtn").click()
        self.page.locator("#talkwho").select_option("manager")
        msg = self.page.locator("#talklog .cm .md").filter(has_text="Options")
        expect(msg.locator(":scope > ol")).to_have_attribute("start", "3")
        expect(msg.locator(":scope > ol > li")).to_have_count(2)
        expect(msg.locator("ol > li > ul > li > ol > li")).to_have_count(2)
        expect(msg.locator(":scope > ul > li")).to_have_count(2)
        expect(msg.locator("math msup")).to_have_count(2)
        expect(msg.locator("li .display math mfrac")).to_be_visible()
        expect(msg.locator("code")).to_have_text("$literal$")
        expect(msg).to_contain_text("$5 to $10")
        expect(msg).to_contain_text(r"$\invalidcommand$")

    def test_insert_waiting_talk_message_targets_the_disclosed_turn(self):
        self.page.evaluate("""
          snapshot.agents.manager.insertable_messages = {mu: "current-turn"};
          window.events.dispatchEvent(new Event("state"));
        """)
        self.page.locator("#talkbtn").click()
        self.page.locator("#talkwho").select_option("manager")
        self.page.locator("#talklog").get_by_role("button", name="Insert into turn").click()
        body = self.page.evaluate("requests.at(-1)")
        self.assertEqual((body["type"], body["agent"], body["message_id"], body["turn_id"]),
                         ("InsertWaitingMessage", "manager", "mu", "current-turn"))

    def test_dispatched_input_shows_starting_reply_before_output(self):
        self.page.evaluate("""
          const a = snapshot.agents.critic;
          Object.assign(a, {status: 'idle', holds: [], retry: null, switch: null,
            stopped_by_user: false, buffered_at: snapshot.now});
          window.events.dispatchEvent(new Event('state'));
        """)
        expect(self.page.locator('.agent-state').filter(has_text='Starting reply').first).to_be_visible()

    def test_qwen_status_and_model_mismatch(self):
        def update(status, buffered, model):
            self.page.evaluate("""([status, buffered, model]) => {
              Object.assign(snapshot.agents.critic, {status, holds: [], retry: null, switch: null,
                choice: {backend: 'qwen', model: 'deepseek'}, proc: true, actual_model: model,
                stopped_by_user: false, buffered_at: buffered ? snapshot.now : 0});
              window.events.dispatchEvent(new Event('state'));
            }""", [status, buffered, model])
        card = self.page.locator(".agent").filter(has=self.page.locator(".agent-name", has_text="Critic")).first
        update("idle", True, "qwen4-max")
        expect(card.locator(".agent-state")).to_have_attribute("title", "Awaiting CLI")
        expect(card.locator(".status-pending")).to_be_visible()
        warning = card.get_by_text("Model mismatch", exact=False)
        expect(warning).to_have_count(0)
        name = card.locator(".model-name")
        expect(name).to_have_attribute("title", "Model mismatch · running qwen4-max · selected deepseek")
        update("writing", False, "deepseek")
        expect(card.locator(".agent-state")).to_have_attribute("title", "Writing")
        expect(name).to_have_attribute("title", "Last reported by CLI: deepseek")
        update("waiting_job", True, "deepseek")
        expect(card.locator(".agent-state")).to_have_attribute("title", "Waiting for job")
        expect(card.get_by_text("Input sent", exact=False)).to_be_visible()
        update("idle", False, "deepseek")
        expect(card.get_by_text("Input sent", exact=False)).to_have_count(0)
        expect(card.locator(".agent-state")).to_have_attribute("title", "Idle")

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
        manager = self.page.locator("#team .agent").filter(has_text="Manager").first
        manager.locator(".agent-sum").click()
        manager.locator(".agent-actions button").filter(has_text="Talk").first.click()
        expect(self.page.locator("#talk")).to_be_visible()
        self.assertEqual(self.page.evaluate("document.documentElement.dataset.talkFullscreen"), "false")
        expect(self.page.locator("#talkfullscreen")).to_have_text("Full Screen")
        expect(self.page.locator("#talkclose")).to_be_visible()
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

    def test_live_tool_lists_open_at_latest_and_follow_independently(self):
        self.page.evaluate("""() => {
            snapshot.agents.manager.status = 'writing';
            snapshot.turns.manager = {id: 'current', status: 'running', started: snapshot.now};
            events.dispatchEvent(new Event('state'));
            window.emitTool = n => events.dispatchEvent(new MessageEvent('live', {data: JSON.stringify({
                agent: 'manager', turn: 'current', k: 'tool', n, s: 'call ' + n
            })}));
        }""")
        messages = self.page.locator('#messages .writing-tools')
        expect(messages).to_have_count(1)
        self.page.evaluate("Array.from({length: 40}, (_, n) => emitTool(n))")
        at_bottom = "el => el.scrollTop > 0 && el.scrollHeight - el.clientHeight - el.scrollTop < 2"
        self.assertTrue(messages.evaluate(at_bottom))
        self.page.locator('#msearch').fill('no match')
        expect(messages).to_have_count(0)
        self.page.locator('#msearch').fill('')
        expect(messages).to_be_visible()
        self.assertTrue(messages.evaluate(at_bottom))
        self.page.locator('#talkbtn').click()
        talk = self.page.locator('#talklog .writing-tools')
        expect(talk).to_be_visible()
        self.assertTrue(talk.evaluate(at_bottom))
        talk.evaluate('el => el.scrollTop = 0')
        self.page.evaluate('emitTool(40)')
        self.assertEqual(talk.evaluate('el => el.scrollTop'), 0)
        self.assertTrue(messages.evaluate(at_bottom))
        self.page.locator('#talkfullscreen').click()
        self.page.locator('#talkbtn').click()
        self.assertTrue(talk.evaluate(at_bottom))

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
