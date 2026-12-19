/* Task flow: the milestone graph and a full-page task browser. No outside dependencies. */
(function (root) {
  "use strict";
  const clone = value => JSON.parse(JSON.stringify(value));
  function dependencies(milestones) {
    const result = {}; let previous = [], active = [];
    for (const m of milestones) {
      if (m.status === "dropped") continue;
      if (m.status === "current") {
        result[m.id] = m.flow_after == null ? previous.slice() : m.flow_after.slice();
        active.push(m.id);
      } else {
        if (active.length) { previous = active; active = []; }
        result[m.id] = m.flow_after == null ? previous.slice() : m.flow_after.slice();
        previous = [m.id];
      }
    }
    return result;
  }
  function stages(ids, after) {
    const remaining = new Set(ids), level = new Map(), groups = [];
    while (remaining.size) {
      const ready = ids.filter(id => remaining.has(id) && (after[id] || []).every(p => level.has(p)));
      if (!ready.length) throw new Error("These connections form a loop. Remove a connection to continue.");
      for (const id of ready) {
        const n = Math.max(-1, ...(after[id] || []).map(p => level.get(p))) + 1;
        (groups[n] ||= []).push(id); level.set(id, n); remaining.delete(id);
      }
    }
    return groups;
  }
  function moveStage(ids, after, source, target, mode) {
    if (source === target) return {ids, after};
    const parallel = mode === "parallel" || mode === "parallel-above";
    const below = mode === "parallel" || mode === "number-below";
    const live = ids.filter(id => id in after), columns = stages(live, after);
    const peers = columns.find(group => group.includes(target));
    if (!peers || !(source in after)) return {ids, after};
    // Reordering peers must preserve custom branches and the positions of unrelated cards.
    if (mode.startsWith("number-") || (parallel && peers.includes(source))) {
      const slots = new Set(mode.startsWith("number-") ? Object.keys(after) : peers);
      const order = moveRows(ids.filter(id => slots.has(id)), new Set([source]), target, below);
      let i = 0;
      return {ids: ids.map(id => slots.has(id) ? order[i++] : id), after};
    }
    if (parallel) {
      // Bypass the old position, then give the moved card the target's incoming
      // and outgoing connections. Leave unrelated branches and numbering intact.
      const edges = {...after};
      for (const id of live) {
        if (!after[id].includes(source)) continue;
        const rest = after[id].filter(p => p !== source);
        const bypass = after[source].filter(p => !rest.some(r => r === p || after[r].includes(p)));
        edges[id] = [...rest, ...bypass];
      }
      edges[source] = edges[target].slice();
      for (const id of live) {
        if (edges[id].includes(target)) {
          edges[id] = edges[id].slice();
          edges[id].splice(edges[id].indexOf(target) + Number(below), 0, source);
        }
      }
      return {ids: moveRows(ids, new Set([source]), target, below), after: edges};
    }
    const groups = columns.map(group => group.filter(id => id !== source)).filter(g => g.length);
    const at = groups.findIndex(g => g.includes(target));
    if (at < 0) return {ids, after};
    groups.splice(at + (mode === "after" ? 1 : 0), 0, [source]);
    const edges = {};
    groups.forEach((group, i) => group.forEach(id => { edges[id] = i ? groups[i - 1].slice() : []; }));
    return {ids: [...groups.flat(), ...ids.filter(id => !(id in edges))], after: edges};
  }
  function moveRows(keys, selected, target, below = false) {
    const moved = keys.filter(key => selected.has(key)), rest = keys.filter(key => !selected.has(key));
    if (selected.has(target) || !moved.length) return keys;
    const at = rest.indexOf(target);
    if (at < 0) return keys;
    rest.splice(at + (below ? 1 : 0), 0, ...moved);
    return rest;
  }
  function flowError(ms, after) {
    const live = ms.filter(m => m.status !== "dropped"), ids = live.map(m => m.id), known = new Set(ids);
    if (Object.keys(after).length !== ids.length || ids.some(id => !Array.isArray(after[id]) ||
        new Set(after[id]).size !== after[id].length || after[id].some(p => !known.has(p) || p === id))) return "Choose valid milestone connections.";
    try { stages(ids, after); } catch (e) { return e.message; }
    return "";
  }

  function create({h, md, logic: L, state, getJson, toast, confirmBox, reviewPlan, openReport, saveFlow, saveTasks}) {
    let layer, content, open = false, run = "", selected = null, editing = false, draft = null, base = "", original = "";
    let inspector = null, linking = null, dragging = null, dragKind = null, busy = false, request = 0, fetched = new Map();
    let pendingRender = false;
    let taskDraft = null, taskBase = null, taskDirty = false, taskAnchor = null;
    const taskSelected = new Map(); // Row keys are unique only within a section.
    let taskDrag = null;
    let zoom = 1, hiddenDone = false, signature = "", previousFocus, scrollLock = "", taskFilter = "";
    const history = [], taskHistory = [], folded = new Map();
    const button = (text, click, cls = "quiet", attrs = {}) => h("button", {type: "button", class: cls, on: {click}, ...attrs}, text);
    const milestoneList = () => state()?.milestones || [];
    const currentMilestone = () => milestoneList().find(m => m.id === selected);
    const ids = () => draft?.ids || milestoneList().map(m => m.id);
    const after = () => draft?.after || dependencies(milestoneList());
    function ensureLayer() {
      if (layer) return;
      content = h("div", {class: "flow-shell"});
      layer = h("div", {id: "taskflow", role: "dialog", "aria-modal": "true", "aria-label": "Task flow", hidden: true,
        on: {keydown, dragover: movePreview}}, content);
      document.body.append(layer);
    }
    function begin() {
      if (editing) return;
      draft = {ids: milestoneList().map(m => m.id), after: dependencies(milestoneList())};
      original = JSON.stringify(draft); base = state().task_flow_revision || "";
      history.length = 0; editing = true;
    }
    const dirty = () => editing && JSON.stringify(draft) !== original;
    function change(next) {
      const error = flowError(milestoneList(), next.after);
      if (error) { toast(error); return false; }
      history.push(clone(draft)); draft = next; signature = ""; render(); return true;
    }
    async function save() {
      if (busy || !dirty()) return;
      busy = true; render();
      try {
        const reply = await saveFlow({milestone_ids: draft.ids, dependencies: draft.after, base});
        if (reply?.ok && !reply.queued) { editing = false; draft = null; inspector = null; linking = null; toast("Task flow saved."); }
        else if (reply?.queued) toast("The flow change is queued. Reopen after the controller confirms it.");
      } finally { busy = false; signature = ""; render(); }
    }
    function cancelEdit() {
      editing = false; draft = null; inspector = null; linking = null; history.length = 0; signature = ""; render();
    }
    async function mayLeaveTasks() {
      return !taskDirty || await confirmBox("Discard task order changes?", "The saved order will be kept.", "Discard");
    }
    async function showMilestone(id) {
      if (busy || id === selected || !await mayLeaveTasks()) return;
      if (dirty()) { toast("Save or cancel your flow changes before opening tasks."); return; }
      selected = id; taskDraft = clone(currentMilestone()?.task_order || {}); taskBase = clone(taskDraft);
      taskDirty = false; taskHistory.length = 0; taskSelected.clear(); taskAnchor = null; taskFilter = "";
      inspector = null; cancelEdit(); signature = ""; render();
      const serial = ++request;
      try {
        const ck = await getJson("api/checklist?milestone=" + encodeURIComponent(id));
        if (!open || serial !== request || selected !== id) return;
        fetched.set(id, ck); signature = ""; render();
      } catch { if (selected === id && serial === request) { fetched.set(id, {error: "unreadable"}); signature = ""; render(); } }
    }
    async function back() {
      if (busy || !await mayLeaveTasks()) return;
      selected = null; taskDirty = false; taskDraft = null; taskSelected.clear(); request++; signature = ""; render();
    }
    async function close() {
      if (busy || !await mayLeaveTasks()) return;
      if (dirty() && !await confirmBox("Discard flow changes?", "The saved milestone connections will be kept.", "Discard")) return;
      open = false; endDrag(); layer.hidden = true; document.documentElement.style.overflow = scrollLock;
      delete document.documentElement.dataset.taskFlow;
      document.querySelector(".wrap")?.removeAttribute("inert");
      document.getElementById("talk")?.removeAttribute("inert");
      previousFocus?.focus(); request++;
    }
    function keydown(event) {
      if (document.querySelector("dialog[open]")) return;
      if (selected && (event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === "z" &&
          !event.target.closest("input,textarea,[contenteditable]") && taskHistory.length) {
        event.preventDefault(); undoOrder(); return;
      }
      if (event.key === "Escape") {
        event.preventDefault(); event.stopImmediatePropagation();
        if (dragKind) endDrag();
        else if (selected && taskSelected.size) clearSelection();
        else if (linking) { linking = null; render(); }
        else if (selected) back(); else close();
      }
      if (event.key === "Tab") {
        const nodes = [...layer.querySelectorAll("button:not(:disabled), input, select, [tabindex='0']")].filter(el => el.getClientRects().length);
        const first = nodes[0], last = nodes[nodes.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    }
    function boardFor(m) {
      const s = state();
      return s.checklists?.[m.id] || (s.milestones.find(x => x.status === "current")?.id === m.id ? s.checklist : null) || fetched.get(m.id);
    }
    function beginDrag(event, kind, id) {
      if (busy) { event.preventDefault(); return; }
      dragging = id; dragKind = kind;
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", id);
      layer.classList.add("flow-dragging");
      layer.dataset.dragKind = kind;
      event.currentTarget.closest(".flow-node, .flow-task-row, .flow-task-section")?.classList.add("flow-drag-source");
    }
    function endDrag() {
      taskDrag?.preview.remove();
      taskDrag = null;
      dragging = null; dragKind = null; layer.classList.remove("flow-dragging"); delete layer.dataset.dragKind;
      layer.querySelectorAll(".flow-drag-source, .drop-over, .drop-below").forEach(el => el.classList.remove("flow-drag-source", "drop-over", "drop-below"));
      if (pendingRender) queueMicrotask(() => { if (pendingRender) render(); });
    }
    function beginTaskDrag(e, step, row) {
      if (busy || e.target !== e.currentTarget) { e.preventDefault(); return; }
      const selectedKeys = taskSelected.get(step.key);
      const keys = selectedKeys?.has(row.key) ? selectedKeys : new Set([row.key]);
      const moving = step.rows.filter(r => keys.has(r.key));
      beginDrag(e, "task", row.key);
      const group = e.currentTarget.closest(".flow-task-section");
      for (const el of group.querySelectorAll("[data-task]")) {
        if (keys.has(el.dataset.task)) el.classList.add("flow-drag-source");
      }
      // Keep the overlay compact even when a single task spans several paragraphs.
      const preview = h("div", {class: "flow-drag-preview", "aria-hidden": "true"},
        moving.length > 2 ? h("div", {class: "flow-drag-sheet back"}) : null,
        moving.length > 1 ? h("div", {class: "flow-drag-sheet"}) : null,
        h("div", {class: "flow-drag-card"},
          h("span", {class: "flow-drag-count"}, moving.length + (moving.length === 1 ? " task" : " tasks")),
          h("div", {class: "flow-drag-lines"}, moving.slice(0, 2).map(r => h("div", {}, L.preview(r.item[1], 80))))));
      layer.append(preview);
      taskDrag = {section: step.key, keys, preview, width: preview.offsetWidth, height: preview.offsetHeight};
      e.dataTransfer.setDragImage(h("canvas", {width: 1, height: 1}), 0, 0);
      movePreview(e);
    }
    function movePreview(e) {
      if (!taskDrag) return;
      const {preview, width, height} = taskDrag;
      const x = Math.min(e.clientX + 16, window.innerWidth - width - 18);
      const y = e.clientY + height + 32 < window.innerHeight ? e.clientY + 14 : e.clientY - height - 24;
      preview.style.transform = "translate3d(" + x + "px," + y + "px,0)";
    }
    function dropZone(label, target, mode) {
      const kind = mode.startsWith("number-") ? "number" : "milestone";
      const highlight = e => {
        if (dragKind !== kind || dragging === target) return;
        e.preventDefault(); e.dataTransfer.dropEffect = "move";
        e.currentTarget.classList.add("drop-over");
      };
      return h("div", {class: "flow-drop flow-drop-" + mode, data: {kind}, on: {
        dragenter: highlight, dragover: highlight,
        dragleave: e => e.currentTarget.classList.remove("drop-over"),
        drop: e => {
          e.preventDefault(); e.stopPropagation();
          if (dragKind !== kind || !dragging || dragging === target) return;
          const next = moveStage(ids(), after(), dragging, target, mode);
          endDrag();
          if (JSON.stringify(next) === JSON.stringify({ids: ids(), after: after()})) return;
          begin(); change(next);
        }}}, label);
    }
    function connect(source, target) {
      if (source === target) { linking = null; render(); return; }
      begin(); const next = clone(draft);
      if (next.after[target].includes(source)) { toast("These milestones are already connected."); return; }
      next.after[target].push(source);
      if (change(next)) { linking = null; render(); }
    }
    function graphNode(m, index, x, y) {
      const ck = boardFor(m), [done, total] = L.progress(ck);
      const ratio = total ? Math.round(100 * done / total) : m.status === "done" ? 100 : 0;
      const node = h("article", {class: "flow-node flow-state-" + m.status + (linking === m.id ? " flow-link-source" : ""),
        style: "left:" + x + "px;top:" + y + "px", data: {milestone: m.id}},
        dropZone("Stage before", m.id, "before"), dropZone("Stage after", m.id, "after"),
        dropZone("↑ Parallel above", m.id, "parallel-above"), dropZone("↓ Parallel below", m.id, "parallel"),
        dropZone("↑ Number before", m.id, "number-above"), dropZone("↓ Number after", m.id, "number-below"),
        h("div", {class: "flow-node-top"}, h("span", {class: "flow-number", draggable: String(!busy),
          title: "Drag to change numbering only. Connections stay the same.",
          on: {dragstart: e => beginDrag(e, "number", m.id), dragend: endDrag}}, String(index + 1).padStart(2, "0")),
          h("span", {class: "flow-state"}, L.MS_STATUS[m.status] || m.status), h("span", {class: "grow"}),
          button("⠿", () => { begin(); inspector = m.id; render(); }, "flow-grip", {draggable: String(!busy),
            title: "Drag to place before, after, or in parallel. Click to edit connections.", "aria-label": "Move " + m.title,
            on: {click: () => { begin(); inspector = m.id; render(); }, dragstart: e => beginDrag(e, "milestone", m.id), dragend: endDrag}})),
        button(m.title, () => linking ? connect(linking, m.id) : showMilestone(m.id), "flow-node-title", {title: linking ? "Connect to this milestone" : "Open tasks"}),
        h("p", {class: "flow-node-description"}, L.preview(m.text || "", 100)),
        h("div", {class: "flow-progress", role: "progressbar", "aria-label": "Task progress", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(ratio)}, h("i", {style: "width:" + ratio + "%"})),
        h("div", {class: "flow-node-bottom"}, h("span", {class: "grow"}, total ? done + " / " + total + " tasks" : "Tasks not written yet"),
          button("Report ↗", () => openReport(m.id), "link", {"aria-label": "Report for " + m.title, "aria-haspopup": "dialog"}),
          button("Open ↗", () => showMilestone(m.id), "link", {"aria-label": "Open tasks for " + m.title})),
        editing ? [button("", () => {
          if (linking && linking !== m.id) connect(linking, m.id);
          else { inspector = m.id; linking = null; render(); }
        }, "flow-port flow-port-in", {title: linking ? "Connect here" : "Edit prerequisites", "aria-label": "Prerequisites for " + m.title}),
        button("+", () => { linking = linking === m.id ? null : m.id; render(); }, "flow-port flow-port-out",
          {title: "Connect to another milestone", "aria-label": "Connect from " + m.title})] : null);
      return node;
    }
    function svgElement(tag, attrs) {
      const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
      for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, String(value));
      return el;
    }
    function graph() {
      const ms = milestoneList(), byId = new Map(ms.map(m => [m.id, m]));
      const liveIds = ids().filter(id => byId.get(id)?.status !== "dropped"), edges = after();
      if (!liveIds.length) return h("div", {class: "flow-empty"}, h("h2", {}, "Your milestones will appear here"), h("p", {}, "Once the plan is ready, explore its tasks and arrange how the work flows."));
      let groups;
      try { groups = stages(liveIds, edges); } catch (e) { return h("p", {class: "flow-empty"}, e.message); }
      const maxRows = Math.max(...groups.map(g => g.length)), width = Math.max(840, groups.length * 348 + 100), height = Math.max(440, maxRows * 240 + 140);
      const positions = new Map();
      groups.forEach((group, col) => group.forEach((id, row) => positions.set(id,
        {x: 58 + col * 348, y: 82 + (maxRows - group.length) * 120 + row * 240})));
      const canvas = h("div", {class: "flow-canvas", style: "width:" + width + "px;height:" + height + "px;transform:scale(" + zoom + ")"});
      const svg = svgElement("svg", {class: "flow-wires", width, height, "aria-label": "Milestone dependencies"});
      const defs = svgElement("defs", {}), marker = svgElement("marker", {id: "flow-arrow", viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 6, markerHeight: 6, orient: "auto-start-reverse"});
      marker.append(svgElement("path", {d: "M 0 0 L 10 5 L 0 10 z", fill: "currentColor"})); defs.append(marker); svg.append(defs);
      for (const target of liveIds) for (const source of edges[target] || []) {
        const p = positions.get(source), q = positions.get(target); if (!p || !q) continue;
        const x1 = p.x + 264, y1 = p.y + 96, x2 = q.x, y2 = q.y + 96, dx = Math.max(32, (x2 - x1) * .5);
        const d = "M " + x1 + " " + y1 + " C " + (x1 + dx) + " " + y1 + ", " + (x2 - dx) + " " + y2 + ", " + x2 + " " + y2;
        const wire = svgElement("g", {class: "flow-wire", "data-source": source, "data-target": target});
        wire.append(svgElement("path", {d, class: "flow-wire-line", "marker-end": "url(#flow-arrow)"}));
        if (editing) {
          const hit = svgElement("path", {d, class: "flow-wire-hit", tabindex: 0, role: "button", "aria-label": "Edit connection from " + byId.get(source).title + " to " + byId.get(target).title});
          const edit = () => { inspector = target; linking = null; render(); };
          hit.addEventListener("click", edit); hit.addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); edit(); } });
          wire.append(hit);
        }
        svg.append(wire);
      }
      canvas.append(svg);
      groups.forEach((group, i) => canvas.append(h("div", {class: "flow-stage-label", style: "left:" + (58 + i * 348) + "px"},
        "STAGE " + String(i + 1).padStart(2, "0"), group.length > 1 ? h("span", {}, group.length + " in parallel") : null)));
      liveIds.forEach(id => { const p = positions.get(id); canvas.append(graphNode(byId.get(id), ids().indexOf(id), p.x, p.y)); });
      return h("div", {class: "flow-viewport", tabindex: 0, "aria-label": "Task flow canvas. Scroll to explore."},
        h("div", {style: "width:" + width * zoom + "px;height:" + height * zoom + "px;position:relative"}, canvas));
    }
    function connectionPanel() {
      if (!editing || !inspector) return null;
      const m = milestoneList().find(m => m.id === inspector); if (!m) return null;
      const parents = after()[m.id] || [];
      return h("aside", {class: "flow-inspector", "aria-label": "Milestone connections"},
        h("div", {class: "section-head"}, h("h2", {}, "Connections"), button("×", () => { inspector = null; render(); }, "icon", {"aria-label": "Close connections"})),
        h("h3", {}, m.title), h("p", {class: "mute"}, "Starts after all selected milestones finish. No prerequisites means it can run in parallel."),
        h("div", {class: "flow-parents"}, milestoneList().filter(p => p.id !== m.id && p.status !== "dropped").map(parent => {
          const check = h("input", {type: "checkbox", checked: parents.includes(parent.id), disabled: busy,
            on: {change: ev => {
              const next = clone(draft);
              next.after[m.id] = ev.target.checked ? [...next.after[m.id], parent.id] : next.after[m.id].filter(id => id !== parent.id);
              if (!change(next)) ev.target.checked = !ev.target.checked;
            }}});
          return h("label", {class: "flow-parent"}, check, h("span", {}, parent.title), h("small", {class: "mute"}, L.MS_STATUS[parent.status]));
        })),
        button("Clear prerequisites", () => { const next = clone(draft); next.after[m.id] = []; change(next); }, "link", {disabled: !parents.length || busy}),
        h("div", {class: "flow-tip"}, "Drag ⠿ above or below a card for parallel work, or left or right for a separate stage. Drag the number to keep all connections."));
    }
    function orderedRows(ck) {
      const order = taskDraft || {}, rank = keys => new Map((keys || []).map((key, i) => [key, i]));
      const sort = (rows, keys) => { const r = rank(keys); return rows.slice().sort((a, b) => (r.get(a.key) ?? Infinity) - (r.get(b.key) ?? Infinity)); };
      return sort(L.checklistRows(ck), order.__steps__).map(step => ({...step, rows: sort(step.rows, order[step.key])}));
    }
    function saveOrder(changes) {
      taskHistory.push(taskDraft);
      taskDraft = {...taskDraft, ...changes};
      taskDirty = JSON.stringify(taskDraft) !== JSON.stringify(taskBase);
      if (!taskDirty) taskHistory.length = 0;
      signature = ""; render();
    }
    function undoOrder() {
      if (busy || dragKind || !taskHistory.length) return;
      taskDraft = taskHistory.pop();
      taskDirty = taskHistory.length > 0;
      signature = ""; render();
    }
    async function saveTaskOrder() {
      if (busy || !taskDirty) return;
      busy = true; render();
      try {
        const reply = await saveTasks({milestone_id: selected, order: taskDraft, base: taskBase});
        if (reply?.ok && !reply.queued) { taskBase = clone(taskDraft); taskDirty = false; taskHistory.length = 0; toast("Task order saved."); }
        else if (reply?.queued) toast("The task order is queued. Reopen after the controller confirms it.");
      } finally { busy = false; signature = ""; render(); }
    }
    function clearSelection() {
      taskSelected.clear(); taskAnchor = null;
      render();
    }
    function selectRow(section, keys, key, shift) {
      const chosen = taskSelected.get(section) || new Set();
      if (shift && taskAnchor?.section === section && keys.includes(taskAnchor.key)) {
        const from = keys.indexOf(taskAnchor.key), to = keys.indexOf(key);
        keys.slice(Math.min(from, to), Math.max(from, to) + 1).forEach(k => chosen.add(k));
      } else {
        if (chosen.has(key)) chosen.delete(key); else chosen.add(key);
        taskAnchor = {section, key};
      }
      if (chosen.size) taskSelected.set(section, chosen);
      else taskSelected.delete(section);
    }
    // Move each selected run one position, keeping gaps and group membership intact.
    function nudged(rows, delta) {
      const changes = {};
      for (const step of rows) {
        const selectedKeys = taskSelected.get(step.key);
        if (!selectedKeys) continue;
        const keys = step.rows.map(row => row.key);
        for (let i = delta < 0 ? 1 : keys.length - 2; i >= 0 && i < keys.length; i -= delta) {
          if (!selectedKeys.has(keys[i]) || selectedKeys.has(keys[i + delta])) continue;
          [keys[i], keys[i + delta]] = [keys[i + delta], keys[i]];
          changes[step.key] = keys;
        }
      }
      return changes;
    }
    function sortEvents(kind, stepKey, keys, target) {
      const allowed = () => dragKind === kind && !busy && !taskFilter && !hiddenDone &&
        (kind === "section" ? dragging !== target : taskDrag?.section === stepKey && !taskDrag.keys.has(target));
      function below(e) {
        const el = e.currentTarget;
        const box = (kind === "section" ? el.firstElementChild : el).getBoundingClientRect();
        const offset = e.clientY - box.top - box.height / 2;
        // A drop near the middle should swap adjacent rows in either direction.
        if (Math.abs(offset) <= Math.min(12, box.height / 6)) return keys.indexOf(dragging) < keys.indexOf(target);
        return offset > 0;
      }
      return {
        dragover: e => {
          if (!allowed()) return;
          e.preventDefault(); e.dataTransfer.dropEffect = "move";
          e.currentTarget.classList.add("drop-over");
          e.currentTarget.classList.toggle("drop-below", below(e));
        },
        dragleave: e => {
          if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.classList.remove("drop-over", "drop-below");
        },
        drop: e => {
          if (!allowed()) return;
          e.preventDefault(); e.stopPropagation();
          const chosen = kind === "section" ? new Set([dragging]) : taskDrag.keys;
          const next = moveRows(keys, chosen, target, below(e));
          endDrag();
          if (next.some((key, i) => key !== keys[i])) saveOrder({[stepKey]: next});
        }
      };
    }
    function tasks() {
      const m = currentMilestone();
      if (!m) return h("div", {class: "flow-empty"}, "This milestone is no longer available.");
      const ck = boardFor(m);
      if (!ck) return h("div", {class: "flow-empty", role: "status"}, "Loading tasks…");
      const [done, total] = L.progress(ck), rows = orderedRows(ck);
      // A live checklist refresh can remove tasks or entire groups.
      for (const [section, chosen] of taskSelected) {
        const valid = new Set(rows.find(step => step.key === section)?.rows.map(row => row.key));
        for (const key of chosen) if (!valid.has(key)) chosen.delete(key);
        if (!chosen.size) taskSelected.delete(section);
      }
      const sectionKeys = rows.map(step => step.key);
      const groups = rows.filter(step => step.rows.length).map(step => step.key);
      if (!folded.has(m.id)) folded.set(m.id, new Set());
      const collapsed = folded.get(m.id);
      const allFolded = () => groups.length && groups.every(key => collapsed.has(key));
      const foldAll = button("", () => {
        if (allFolded()) collapsed.clear();
        else groups.forEach(key => collapsed.add(key));
        renderTaskList();
      }, "sm flow-fold-all");
      const search = h("input", {type: "search", value: taskFilter, placeholder: "Find a task…", "aria-label": "Find a task",
        on: {input: e => { taskFilter = e.target.value; renderTaskList(); }}});
      const count = h("span", {class: "flow-selection-count", role: "status"});
      const clear = button("Clear", clearSelection, "sm flow-selection-clear", {"aria-label": "Clear selection", title: "Clear selection (Esc)"});
      const moveButtons = [-1, 1].map(delta => {
        const label = "Move selected tasks " + (delta < 0 ? "up" : "down");
        return button(delta < 0 ? "↑" : "↓", () => saveOrder(nudged(rows, delta)), "sm", {title: label, "aria-label": label});
      });
      function syncSelection() {
        let total = 0;
        for (const chosen of taskSelected.values()) total += chosen.size;
        count.textContent = total ? total + " selected" : "Click to select · Shift for a range";
        if (taskSelected.size > 1) count.textContent += " in " + taskSelected.size + " groups";
        clear.hidden = !total;
        moveButtons.forEach((el, i) => {
          el.disabled = !total || busy || !!taskFilter || hiddenDone || !Object.keys(nudged(rows, i ? 1 : -1)).length;
        });
        for (const group of main.querySelectorAll(".flow-task-section")) {
          const chosen = taskSelected.get(group.dataset.section);
          const badge = group.querySelector(".flow-folded-selection");
          if (badge) {
            badge.hidden = !chosen;
            badge.textContent = chosen ? chosen.size + " selected" : "";
          }
          for (const el of group.querySelectorAll("[data-task]")) {
            const pressed = !!chosen?.has(el.dataset.task);
            el.classList.toggle("selected", pressed);
            el.setAttribute("aria-pressed", String(pressed));
          }
        }
      }
      const main = h("section", {class: "flow-task-main"},
        h("div", {class: "flow-task-intro"}, h("div", {class: "flow-eyebrow"}, "MILESTONE " + String(milestoneList().indexOf(m) + 1).padStart(2, "0")),
          h("h1", {}, m.title), h("div", {class: "flow-task-meta"}, h("span", {class: "flow-state"}, L.MS_STATUS[m.status]), total ? done + " of " + total + " tasks complete" : "No tasks yet"),
          m.text ? h("details", {class: "flow-task-details"}, h("summary", {}, "Milestone details"), md(m.text)) : null),
        h("div", {class: "flow-task-tools"}, foldAll, search,
          h("label", {class: "notes-switch"}, h("input", {type: "checkbox", checked: hiddenDone, on: {change: e => { hiddenDone = e.target.checked; renderTaskList(); }}}), "Hide completed"),
          h("span", {class: "grow"}), h("div", {class: "flow-selection-tools"}, count, clear, moveButtons)),
        h("div", {id: "flow-task-list", class: "flow-task-list"}));
      function renderTaskList() {
        const list = main.querySelector("#flow-task-list");
        foldAll.textContent = allFolded() && !taskFilter ? "Expand all" : "Collapse all";
        foldAll.disabled = !groups.length || !!taskFilter;
        if (ck.error) { syncSelection(); list.replaceChildren(h("p", {class: "flow-empty"}, ck.error === "missing" || ck.error === "none" ? "The manager has not written the task board yet." : "The task board cannot be read.")); return; }
        const canSort = !taskFilter && !hiddenDone && !busy;
        const sections = rows.map(step => {
          const visible = step.rows.filter(row => (!hiddenDone || !row.item[0]) && row.item[1].toLowerCase().includes(taskFilter.toLowerCase()));
          if (!visible.length) return null;
          const closed = !taskFilter && collapsed.has(step.key);
          const index = groups.indexOf(step.key), keys = visible.map(row => row.key);
          function moveSection(delta) {
            const target = groups[index + delta];
            if (!canSort || !target) return;
            saveOrder({__steps__: moveRows(sectionKeys, new Set([step.key]), target, delta > 0)});
            const head = [...content.querySelectorAll(".flow-task-section")].find(el => el.dataset.section === step.key)?.firstElementChild;
            head?.scrollIntoView({block: "nearest"});
          }
          const arrow = (delta, direction) => button(delta < 0 ? "↑" : "↓", () => moveSection(delta), "flow-section-move", {
            disabled: !canSort || !groups[index + delta], title: "Move group " + direction,
            "aria-label": "Move group " + direction + ": " + step.title
          });
          return h("section", {class: "flow-task-section", data: {section: step.key},
            on: sortEvents("section", "__steps__", sectionKeys, step.key)},
            h("div", {class: "flow-task-section-head", draggable: String(canSort), on: {
              dragstart: e => beginDrag(e, "section", step.key), dragend: endDrag,
              keydown: e => {
                if (e.altKey && ["ArrowUp", "ArrowDown"].includes(e.key)) {
                  e.preventDefault(); moveSection(e.key === "ArrowUp" ? -1 : 1);
                }
              }
            }},
              h("span", {class: "flow-task-section-grip", title: "Drag group or press Alt + ↑ / ↓", tabindex: canSort ? 0 : -1,
                "aria-label": "Reorder section " + step.title}, "⠿"),
              h("h2", {}, button(step.title, () => {
                if (closed) collapsed.delete(step.key); else collapsed.add(step.key);
                render();
              }, "flow-section-toggle", {"aria-expanded": String(!closed), disabled: !!taskFilter,
                title: taskFilter ? "Clear search to collapse groups" : closed ? "Expand group" : "Collapse group"})),
              closed ? h("span", {class: "flow-folded-selection"}) : null,
              h("span", {class: "small mute"}, step.rows.filter(r => r.item[0]).length + " / " + step.rows.length),
              arrow(-1, "up"), arrow(1, "down")),
            closed ? null : h("div", {role: "group", "aria-label": step.title}, visible.map(row => {
              const toggle = e => {
                selectRow(step.key, keys, row.key, e.shiftKey);
                syncSelection();
              };
              return h("div", {class: "flow-task-row" + (row.item[0] ? " completed" : ""),
                data: {task: row.key}, tabindex: 0, draggable: String(canSort), role: "button",
                "aria-label": (row.item[0] ? "Completed: " : "To do: ") + L.preview(row.item[1], 100), on: {
                  click: e => { if (!e.target.closest("a,button")) toggle(e); },
                  keydown: e => {
                    if ((e.key === " " || e.key === "Enter") && e.target === e.currentTarget) {
                      e.preventDefault(); if (!e.repeat) toggle(e);
                    }
                  },
                  dragstart: e => beginTaskDrag(e, step, row), dragend: endDrag,
                  ...sortEvents("task", step.key, keys, row.key)
                }},
                h("span", {class: "flow-row-grip", "aria-hidden": "true"}, "⠿"),
                h("span", {class: "flow-task-done", title: row.item[0] ? "Completed" : "To do"}, row.item[0] ? "✓" : "○"),
                h("div", {class: "flow-task-copy"}, md(row.item[1])));
            })));
        }).filter(Boolean);
        list.replaceChildren(...(sections.length ? sections : [h("p", {class: "flow-empty"}, total ? "No matching tasks." : "The task board has no tasks yet.")]));
        syncSelection();
      }
      renderTaskList();
      const nav = h("aside", {class: "flow-task-nav", "aria-label": "Milestones"}, h("div", {class: "flow-eyebrow"}, "MILESTONES"),
        milestoneList().filter(other => other.status !== "dropped").map((other, index) => button(
          [h("span", {class: "flow-nav-number"}, String(index + 1).padStart(2, "0")), h("span", {}, other.title),
            h("span", {class: "flow-nav-dot flow-state-" + other.status, title: L.MS_STATUS[other.status]})],
          () => showMilestone(other.id), "flow-nav-item" + (selected === other.id ? " on" : ""), {"aria-current": selected === other.id ? "page" : null, disabled: busy})),
        h("p", {class: "flow-tip"}, "Click tasks to select or deselect them. Drag a selected task to move the selection in its group. Use the top arrows to move selections in all groups. Drag a heading to move a whole group."));
      return h("div", {class: "flow-task-workspace"}, main, nav);
    }
    function render() {
      if (!open || !state()) return;
      // Checklist fetches and live updates must not detach the drag source.
      if (dragKind) { pendingRender = true; return; }
      pendingRender = false;
      const active = document.activeElement;
      const view = content.querySelector(".flow-viewport"), list = content.querySelector(".flow-task-main");
      const position = view ? [view.scrollLeft, view.scrollTop] : list ? [list.scrollLeft, list.scrollTop] : [0, 0];
      const proposal = L.pendingPlan(state());
      if (proposal) {
        content.replaceChildren(
          h("div", {class: "flow-header"}, h("div", {class: "flow-heading"}, h("h1", {}, "Task flow"),
            h("span", {class: "mute small"}, proposal.new.length + " proposed milestones · Awaiting approval")),
            h("span", {class: "grow"}), button("Review plan", async () => {
              await close();
              reviewPlan();
            }, "pri"), button("Close", close, "quiet", {"aria-label": "Close Task flow"})),
          h("div", {class: "flow-task-main"},
            h("p", {class: "mute"}, "Proposed plan. Review and approve it in Needs you to start work. Flow editing is available after approval."),
            h("ol", {}, proposal.new.map(m => h("li", {}, h("h2", {}, m.title), md(m.text || ""))))));
        return;
      }
      const ms = milestoneList().filter(m => m.status !== "dropped");
      const changedElsewhere = editing && base !== state().task_flow_revision;
      const header = h("div", {class: "flow-header"},
        selected ? button("← Task flow", back, "quiet", {disabled: busy}) : h("span", {class: "flow-brand-icon", "aria-hidden": "true"}, "⤴"),
        h("div", {class: "flow-heading"}, h("h1", {}, selected ? "Tasks" : "Task flow"),
          h("span", {class: "mute small"}, selected ? "Milestone task board" : ms.length + " milestones · " + ms.filter(m => m.status === "current").length + " active")),
        h("span", {class: "grow"}),
        selected ? [taskDirty ? h("span", {class: "flow-unsaved"}, "Unsaved order") : null,
          taskDirty ? button("Undo", undoOrder, "quiet", {disabled: busy, title: "Undo last move (⌘ / Ctrl + Z)"}) : null,
          button("Cancel", () => { taskDraft = clone(taskBase); taskDirty = false; taskHistory.length = 0; clearSelection(); }, "quiet", {disabled: !taskDirty || busy}),
          button(busy ? "Saving…" : "Save order", saveTaskOrder, "pri", {disabled: !taskDirty || busy})] : editing ? [
          dirty() ? h("span", {class: "flow-unsaved"}, "Unsaved changes") : null,
          button("Undo", () => { if (history.length) { draft = history.pop(); render(); } }, "quiet", {disabled: !history.length || busy}),
          button("Cancel", cancelEdit, "quiet", {disabled: busy}), button(busy ? "Saving…" : "Save flow", save, "pri", {disabled: !dirty() || busy || changedElsewhere})
        ] : button("Edit flow", () => { begin(); render(); }, "pri", {disabled: !ms.length || !state().task_flow_revision,
          title: state().task_flow_revision ? "Arrange milestones and their connections" : "The controller needs to reload to enable flow editing"}),
        button("Close", close, "quiet", {disabled: busy, "aria-label": "Close Task flow"}));
      const bar = selected ? null : h("div", {class: "flow-toolbar"}, h("p", {},
        linking ? "Choose the milestone that should follow “" + milestoneList().find(m => m.id === linking)?.title + "”. Esc cancels." :
        "Drag ⠿ above or below for parallel work, left or right for a separate stage. Drag a number to change numbering only."),
        h("span", {class: "grow"}), button("−", () => { zoom = Math.max(.45, +(zoom - .15).toFixed(2)); render(); }, "sm", {"aria-label": "Zoom out"}),
        button(Math.round(zoom * 100) + "%", () => { zoom = 1; render(); }, "sm", {title: "Reset zoom"}),
        button("+", () => { zoom = Math.min(1.6, +(zoom + .15).toFixed(2)); render(); }, "sm", {"aria-label": "Zoom in"}),
        button("Fit", () => {
          const viewport = content.querySelector(".flow-viewport"), canvas = content.querySelector(".flow-canvas");
          if (viewport && canvas) { zoom = Math.max(.25, Math.min(1, (viewport.clientWidth - 32) / canvas.offsetWidth, (viewport.clientHeight - 24) / canvas.offsetHeight)); render(); }
        }, "sm", {"aria-label": "Fit flow to screen"}));
      content.replaceChildren(header, ...(bar ? [bar] : []),
        ...(changedElsewhere ? [h("div", {class: "flow-conflict", role: "alert"}, "The plan changed while you were editing. Cancel and reopen Edit flow to use the latest plan.")] : []),
        selected ? tasks() : h("div", {class: "flow-body"}, graph(), connectionPanel()),
        h("div", {class: "flow-footer"}, selected ? "Order changes affect this task board. Completion is still reported by the team." :
          "Connections set milestone prerequisites. Changes apply after Save; running work keeps its sessions.",
          h("span", {class: "grow"}), selected ? "Esc clears selection or returns" : "Esc to close"));
      const scroll = content.querySelector(selected ? ".flow-task-main" : ".flow-viewport");
      if (scroll) { scroll.scrollLeft = position[0]; scroll.scrollTop = position[1]; }
      if (!content.contains(active) && active !== document.body && !document.querySelector("dialog[open]")) {
        const row = active.closest?.("[data-task]");
        const group = active.closest?.(".flow-task-section");
        const nextGroup = group && [...content.querySelectorAll(".flow-task-section")].find(el => el.dataset.section === group.dataset.section);
        const replacement = row ? [...(nextGroup?.querySelectorAll("[data-task]") || [])].find(el => el.dataset.task === row.dataset.task)
          : nextGroup?.querySelector(active.matches(".flow-section-toggle") ? ".flow-section-toggle" : ".flow-task-section-grip");
        (replacement || content.querySelector("button:not(:disabled)"))?.focus({preventScroll: true});
      }
    }
    return {
      open() {
        if (!state()) { toast("Task flow is available for the current run."); return; }
        ensureLayer(); previousFocus = document.activeElement; run = state().run.id;
        selected = null; editing = false; draft = null; inspector = null; linking = null; taskDirty = false; busy = false;
        fetched.clear(); folded.clear(); zoom = 1; open = true; layer.hidden = false;
        document.documentElement.dataset.taskFlow = "true";
        scrollLock = document.documentElement.style.overflow; document.documentElement.style.overflow = "hidden";
        document.querySelector(".wrap")?.setAttribute("inert", ""); document.getElementById("talk")?.setAttribute("inert", "");
        signature = ""; render(); content.querySelector("button")?.focus();
        const token = ++request;
        // Read each checklist once, with a small concurrency cap, so completed cards have real progress too.
        const queue = milestoneList().filter(m => m.checklist_path && !state().checklists?.[m.id]);
        const load = async () => {
          while (queue.length && open && token === request) {
            const m = queue.shift();
            try { const ck = await getJson("api/checklist?milestone=" + encodeURIComponent(m.id));
              if (open && token === request) { fetched.set(m.id, ck); signature = ""; render(); }
            } catch { /* A card can still be opened to retry. */ }
          }
        };
        Promise.all([load(), load(), load()]);
      },
      update() {
        if (!open) return;
        if (!state() || state().run.id !== run) { taskDirty = false; editing = false; close(); return; }
        if (selected && !taskDirty && !busy) { taskDraft = clone(currentMilestone()?.task_order || {}); taskBase = clone(taskDraft); }
        const sig = JSON.stringify([state().milestones, L.pendingPlan(state()), state().checklists, state().checklist, state().task_flow_revision]);
        if (sig !== signature) { signature = sig; render(); }
      }
    };
  }
  const api = {dependencies, stages, moveStage, moveRows, flowError, create};
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.OrchTaskFlow = api;
})(typeof window !== "undefined" ? window : globalThis);
