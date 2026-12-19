"""Flow edits are durable, conflict-checked and preserve milestone/checklist identity."""
import json
import shutil
import subprocess
import tempfile
from pathlib import Path
from types import SimpleNamespace

from rt_helpers import *
from orch.runtime import milestones as M, texts
from orch.runtime.store import Store
from test_rt_g1 import by_id, ms_of, pipeline


class TestTaskFlow(unittest.TestCase):
    def test_start_refusal_explains_incomplete_dependencies_without_starting_work(self):
        s = snapshot(milestone("m1", "done", flow_after=[]),
                     milestone("m2", "current", flow_after=[]),
                     milestone("m3", "pending", flow_after=["m1", "m2"]), RunInfo(run_dir="/run"))
        acts = decide(M.module(), s, event(StartMilestone, s, milestone_id="m3"))
        reply = assert_has(self, acts, CommandReply, ok=False)
        self.assertEqual(reply.text.key, TextKey.MILESTONE_START_DEPENDENCIES)
        self.assertEqual(reply.text.values["dependencies"], "m2")
        shown = texts.render(s, message("refusal", "orch", key=reply.text.key, values=reply.text.values)).text
        self.assertIn("Cannot start m3", shown)
        self.assertIn("not complete: m2", shown)
        self.assertNotIn("agent's program", shown)
        assert_none(self, acts, SetMilestones)
        assert_none(self, acts, Send)
        assert_none(self, acts, RefreshSession)

    def test_start_refusal_explains_non_pending_status(self):
        s = snapshot(milestone("m1", "done", flow_after=[]), RunInfo(run_dir="/run"))
        acts = decide(M.module(), s, event(StartMilestone, s, milestone_id="m1"))
        reply = assert_has(self, acts, CommandReply, ok=False)
        shown = texts.render(s, message("refusal", "orch", key=reply.text.key, values=reply.text.values)).text
        self.assertIn("Cannot start m1: its status is done", shown)
        assert_none(self, acts, SetMilestones)
        assert_none(self, acts, Send)

    def plan(self):
        return snapshot(milestone("m1", "done"), milestone("m2", "current", checklist_path="/run/checklist-2.md"),
                        milestone("m3", "pending"), milestone("m4", "pending"), RunInfo(run_dir="/run"))

    def edit(self, s, ids=None, edges=None, **kw):
        return decide(M.module(), s, event(UpdateTaskFlow, s, milestone_ids=tuple(ids or [m.id for m in s.milestones]),
                      dependencies=edges if edges is not None else M.flow_dependencies(s.milestones),
                      base=kw.get("base", M.flow_revision(s.milestones))))

    def test_reorder_preserves_files_statuses_and_sessions_without_starting_work(self):
        s = self.plan()
        edges = {"m1": [], "m2": ["m1"], "m3": ["m1"], "m4": ["m2", "m3"]}
        acts = self.edit(s, ["m1", "m3", "m2", "m4"], edges)
        ms = ms_of(acts)
        self.assertEqual([m.id for m in ms], ["m1", "m3", "m2", "m4"])
        self.assertEqual(by_id(ms, "m2").checklist_path, "/run/checklist-2.md")
        self.assertEqual(M.rubric_path("/run", ms, by_id(ms, "m2")), "/run/rubric-2.md")
        self.assertEqual(by_id(ms, "m3").file_index, 3)
        self.assertEqual([m.status for m in ms], ["done", "pending", "current", "pending"])
        assert_none(self, acts, Send)
        assert_none(self, acts, RefreshSession)
        assert_has(self, acts, CommandReply, ok=True)
        # Round-trip the same structure the store writes and restores.
        loaded = from_dict(Snapshot, json.loads(json.dumps(to_dict(replace(s, milestones=list(ms))))))
        self.assertEqual(M.flow_dependencies(loaded.milestones), edges)

    def test_invalid_or_stale_edits_are_atomic(self):
        for ids, edges in [
            (["m1", "m2", "m3", "m3"], M.flow_dependencies(self.plan().milestones)),
            (None, {"m1": [], "m2": ["m1"], "m3": ["m4"], "m4": ["m3"]}),
            (None, {"m1": [], "m2": ["m1"], "m3": ["missing"], "m4": []}),
            (None, {"m1": [], "m2": ["m1"], "m3": ["m3"], "m4": []}),
        ]:
            acts = self.edit(self.plan(), ids, edges)
            assert_has(self, acts, CommandReply, ok=False)
            assert_none(self, acts, SetMilestones)
        acts = self.edit(self.plan(), base="stale")
        assert_has(self, acts, CommandReply, ok=False)
        assert_none(self, acts, SetMilestones)

    def test_completion_status_does_not_constrain_order(self):
        # A finished milestone may be placed after one that is still pending: order is display, not a start gate.
        s = self.plan()
        edges = {"m1": ["m3"], "m2": [], "m3": [], "m4": ["m1"]}
        acts = self.edit(s, ["m3", "m1", "m2", "m4"], edges)
        assert_has(self, acts, CommandReply, ok=True)
        assert_none(self, acts, Send)
        ms = ms_of(acts)
        self.assertEqual(by_id(ms, "m1").flow_after, ["m3"])
        self.assertEqual(by_id(ms, "m1").status, "done")

    def test_graph_progression_starts_all_ready_branches_and_waits_for_join(self):
        s = self.plan()
        edges = {"m1": [], "m2": ["m1"], "m3": ["m2"], "m4": ["m2"]}
        s.milestones = list(ms_of(self.edit(s, edges=edges)))
        m = by_id(s.milestones, "m2"); m.accepted = True
        s.gates["finish"] = gate("finish", "milestone", milestone="m2")
        acts = pipeline(s, event(GateAnswer, s, gate_id="finish", approve=True))
        self.assertEqual([m.id for m in ms_of(acts) if m.status == "current"], ["m3", "m4"])
        self.assertEqual({a.message.text.values["milestone"] for a in find(acts, Send)
                          if a.message.key == TextKey.MILESTONE_START}, {"m3", "m4"})
        # A join cannot start while one prerequisite is still running.
        s = snapshot(milestone("m1", "current", flow_after=[]), milestone("m2", "current", flow_after=[]),
                     milestone("m3", "pending", flow_after=["m1", "m2"]), RunInfo(run_dir="/run"))
        by_id(s.milestones, "m1").accepted = True
        s.gates["one"] = gate("one", "milestone", milestone="m1")
        acts = pipeline(s, event(GateAnswer, s, gate_id="one", approve=True))
        self.assertEqual(by_id(ms_of(acts), "m3").status, "pending")

    def test_explicit_start_respects_saved_dependencies_and_stable_new_checklist(self):
        s = self.plan()
        acts = self.edit(s, ["m1", "m4", "m2", "m3"], {"m1": [], "m2": ["m1"], "m3": ["m2"], "m4": ["m1"]})
        s.milestones = list(ms_of(acts))
        refused = decide(M.module(), s, event(StartMilestone, s, milestone_id="m3"))
        assert_has(self, refused, CommandReply, ok=False)
        started = decide(M.module(), s, event(StartMilestone, s, milestone_id="m4"))
        self.assertEqual(by_id(ms_of(started), "m4").checklist_path, "/run/checklist-4.md")
        self.assertEqual(by_id(ms_of(started), "m2").status, "current")

    def test_task_order_preserves_checklist_and_rejects_concurrent_reordering(self):
        s = self.plan()
        order = {'["Step 1",0]': ['["second",0]', '["first",0]']}
        acts = decide(M.module(), s, event(UpdateTaskOrder, s, milestone_id="m2", order=order))
        m = by_id(ms_of(acts), "m2")
        self.assertEqual(m.task_order, order)
        self.assertEqual(m.checklist_path, by_id(s.milestones, "m2").checklist_path)
        assert_none(self, acts, Send)
        s.milestones = list(ms_of(acts))
        refused = decide(M.module(), s, event(UpdateTaskOrder, s, milestone_id="m2", order={}))
        assert_has(self, refused, CommandReply, ok=False)
        assert_none(self, refused, SetMilestones)

    def test_manager_plan_change_keeps_unique_files_and_bypasses_dropped_nodes(self):
        s = self.plan()
        s.milestones = list(ms_of(self.edit(s)))
        ms = M.merge(s.milestones, [("m2", "Keep current", ""), ("", "New milestone", ""), ("m4", "Keep join", "")])
        live = [m for m in ms if m.status != "dropped"]
        self.assertEqual(len({m.file_index for m in ms}), len(ms))
        self.assertNotIn("m3", by_id(ms, "m4").flow_after)
        self.assertTrue(M.valid_flow([m.id for m in live], M.flow_dependencies(ms)))

    def test_store_restart_restores_both_flow_and_task_order(self):
        with tempfile.TemporaryDirectory() as directory:
            clock = SimpleNamespace(now=lambda: T0)
            store = Store.create(directory, clock, self.plan())
            try:
                s = store.snapshot()
                command = event(UpdateTaskFlow, s, milestone_ids=("m1", "m3", "m2", "m4"),
                    dependencies={"m1": [], "m2": ["m1"], "m3": ["m1"], "m4": ["m2", "m3"]}, base=M.flow_revision(s.milestones))
                ev = store.begin(command)
                store.apply(ev, M.module().decide(store.snapshot(), ev))
                s = store.snapshot()
                ev = store.begin(event(UpdateTaskOrder, s, id="c2", milestone_id="m2", order={"section": ["second", "first"]}))
                store.apply(ev, M.module().decide(store.snapshot(), ev))
            finally:
                store.close()
            restored = Store(directory, clock)
            try:
                ms = restored.snapshot().milestones
                self.assertEqual([m.id for m in ms], ["m1", "m3", "m2", "m4"])
                self.assertEqual(by_id(ms, "m4").flow_after, ["m2", "m3"])
                self.assertEqual(by_id(ms, "m2").task_order, {"section": ["second", "first"]})
                self.assertEqual(by_id(ms, "m2").file_index, 2)
            finally:
                restored.close()

    @unittest.skipUnless(shutil.which("node"), "node required")
    def test_browser_graph_and_task_identity_helpers(self):
        page = Path(__file__).resolve().parents[1] / "orch/runtime/page"
        script = r'''
const assert = require('node:assert/strict');
const F = require('./taskflow.js'), L = require('./logic.js');
const ms = [{id:'a',status:'done'}, {id:'b',status:'current'}, {id:'c',status:'current'}, {id:'d',status:'pending'}];
assert.deepEqual(F.dependencies(ms), {a:[],b:['a'],c:['a'],d:['b','c']});
assert.deepEqual(F.stages(ms.map(m=>m.id), F.dependencies(ms)), [['a'],['b','c'],['d']]);
const moved = F.moveStage(['a','b','c','d'], {a:[],b:['a'],c:['b'],d:['c']}, 'c','b','parallel');
assert.deepEqual(moved.after, {a:[],b:['a'],c:['a'],d:['b','c']});
const ids = ['a','b','one','other','three','two','join'];
const branches = {a:[],b:[],one:['a'],three:['b'],two:['a','b'],join:['one','two']};
const peers = F.moveStage(ids,branches,'two','three','parallel-above');
assert.deepEqual(peers.ids,['a','b','one','other','two','three','join']);
assert.deepEqual(peers.after,branches);
assert.deepEqual(F.moveStage(peers.ids,branches,'two','three','parallel').ids,ids);
const renumbered = F.moveStage(ids,branches,'join','one','number-below');
assert.deepEqual(renumbered.ids,['a','b','one','other','join','three','two']);
assert.deepEqual(renumbered.after,branches);
const stage = F.moveStage(['a','one','three','two','five'], {a:[],one:['a'],three:['a'],two:['one','three'],five:['one','three']},'two','one','parallel');
assert.deepEqual(stage.ids,['a','one','two','three','five']);
assert.deepEqual(stage.after.two,['a']);
assert.deepEqual(stage.after.five,['one','two','three']);
const branch = F.moveStage(['a','b','c','d','e','f'], {a:[],b:[],c:['a'],d:['b'],e:['c'],f:['d']},'e','b','parallel-above');
assert.deepEqual(branch.after,{a:[],b:[],c:['a'],d:['e','b'],e:[],f:['d']});
assert.ok(F.flowError([{id:'a',status:'pending'},{id:'b',status:'pending'}],{a:['b'],b:['a']}).includes('loop'));
assert.equal(F.flowError([{id:'a',status:'done'},{id:'b',status:'pending'}],{a:['b'],b:[]}), '');
assert.deepEqual(F.moveRows(['a','b','c','d'],new Set(['a','b']),'d',true),['c','d','a','b']);
const ck = {steps:[{title:'Step',items:[[false,'one'],[false,'two'],[false,'one']]}]};
const rows = L.checklistRows(ck)[0], order = {[rows.key]:[rows.rows[2].key,rows.rows[1].key,rows.rows[0].key]};
ck.steps[0].items[2][0] = true; ck.steps[0].items.push([false,'new task']);
assert.deepEqual(L.orderedChecklist(ck,order).steps[0].items,[[true,'one'],[false,'two'],[false,'one'],[false,'new task']]);
assert.equal(ck.steps[0].items[0][1],'one');
'''
        result = subprocess.run([shutil.which("node"), "-e", script], cwd=page, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
