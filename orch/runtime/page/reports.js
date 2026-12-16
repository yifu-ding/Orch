(function () {
  "use strict";

  function create({h, md, state, getJson, toast, sendRequest}) {
    let dialog, run, selected, entries, prompt, list, pick, reader, count, epoch = 0, signature;
    let timer, refreshUpdate;
    const sent = new Set(), drafts = new Map(), updateBases = new Map();
    const isOpen = () => !!dialog?.open;
    const milestones = () => (state()?.milestones || []).filter(item => item.status !== "dropped");
    const revision = () => JSON.stringify(milestones().map(item => [item.id, item.title, item.status]));
    const ready = item => entries[item.id]?.status === "ready";
    const button = (label, click, cls = "", attrs = {}) => h("button", {type: "button", class: cls, on: {click}, ...attrs}, label);
    const message = text => h("p", {class: "report-message", role: "status"}, text);

    function navigation(items) {
      count.textContent = items.filter(ready).length + " reports · " + items.length + " milestones";
      const status = item => ready(item) ? "Available" : entries[item.id]?.status !== "missing" ? "Unavailable"
        : sent.has(run + "/" + item.id) ? "Requested" : "Not generated";
      list.replaceChildren(...items.map(item => button([
        h("span", {class: "report-name"}, item.title),
        h("span", {class: "report-state"}, status(item))], () => show(item.id),
        "report-item", {data: {id: item.id, ready: ready(item)}})));
      pick.replaceChildren(...items.map(item => h("option", {value: item.id}, item.title + " · " + status(item))));
      pick.disabled = !items.length;
    }

    async function request(item, input, send, feedback, fields) {
      const manager = Object.values(state().agents).find(agent => agent.role === "manager");
      if (!manager || state().discussions?.[manager.id]) {
        feedback.textContent = "The manager is unavailable or in a discussion.";
        return false;
      }
      input.disabled = true;
      feedback.textContent = "";
      const reply = await sendRequest({run, milestone: item.id, agent: manager.id, request: input.value.trim(), ...fields}, send);
      if (reply?.ok) return true;
      input.disabled = false;
      feedback.textContent = reply?.shown || "Could not send the request. Refresh and try again.";
      return false;
    }

    function askForChanges(item, report) {
      const key = run + "/" + item.id + "/revise";
      const input = h("textarea", {rows: 5, value: drafts.get(key) || "", autofocus: true,
        placeholder: "Describe what to change and which section it affects.",
        on: {input: () => { drafts.set(key, input.value); send.disabled = !input.value.trim(); }}});
      const feedback = h("p", {role: "status", class: "report-feedback"});
      const cancel = button("Cancel", () => editor.close());
      const send = button("Send request", async () => {
        if (send.disabled || !input.value.trim()) return;
        cancel.disabled = true;
        const ok = await request(item, input, send, feedback, {action: "revise", base: report.digest});
        cancel.disabled = false;
        if (!ok) return;
        drafts.delete(key);
        editor.replaceChildren(h("h2", {}, "Request sent to the manager"),
          h("p", {}, "Refresh the report after the worker finishes the changes."),
          h("div", {class: "report-send"}, button("Done", () => editor.close(), "pri")));
        editor.querySelector("button").focus();
      }, "pri", {disabled: !input.value.trim()});
      const editor = h("dialog", {class: "report-changes", "aria-label": "Ask for changes", on: {
        close: () => editor.remove(), cancel: event => { if (cancel.disabled) event.preventDefault(); }
      }}, h("h2", {}, "Ask for changes"), h("p", {class: "mute"}, "The manager will ask the responsible worker to update ",
        h("strong", {}, report.path.split("/").pop()), " in place."),
        h("label", {}, "Requested changes", input), feedback, h("div", {class: "report-send"}, cancel, send));
      dialog.append(editor);
      editor.showModal();
    }

    function missing(item, entry) {
      const key = run + "/" + item.id;
      const box = h("div", {class: "report-empty"}, h("h2", {}, item.title));
      box.append(h("div", {class: "report-meta"}, button("No report yet", () => {},
        "report-ask report-update", {disabled: true,
          title: "Generate or open a readable report before requesting an update."})));
      if (entry?.status !== "missing") {
        box.append(message("No unique, readable report path. Check the project’s report files."));
      } else if (sent.has(key)) {
        box.append(message("Request sent to the manager. Refresh to check for the report."));
      } else {
        const input = h("textarea", {rows: 3, value: drafts.get(key) ?? prompt, "aria-label": "Request to manager",
          on: {input: event => drafts.set(key, event.target.value)}});
        const feedback = h("div", {role: "status", class: "mute"});
        const send = button("Generate Report", async () => {
          if (send.disabled || !input.value.trim()) { input.focus(); return; }
          const id = run;
          sent.add(key);
          if (!await request(item, input, send, feedback, {action: "generate"})) {
            sent.delete(key);
          } else {
            drafts.delete(key);
            if (isOpen() && run === id && selected === item.id) refresh(selected);
          }
        }, "pri");
        box.append(h("p", {class: "mute"}, "The worker will summarize progress so far in ", h("code", {}, entry.path), "."),
          h("label", {}, "Request to manager", input), h("div", {class: "report-send"}, feedback, send));
      }
      return box;
    }

    async function show(id) {
      refreshUpdate = null;
      const ticket = ++epoch;
      selected = id;
      pick.value = id;
      for (const row of list.children) row.setAttribute("aria-current", String(row.dataset.id === id));
      reader.scrollTop = 0;
      const item = milestones().find(item => item.id === id);
      if (!item) return reader.replaceChildren(message("No milestones yet."));
      if (!ready(item)) return reader.replaceChildren(missing(item, entries[id]));
      reader.replaceChildren(message("Loading report…"));
      const url = "api/report?" + new URLSearchParams({run, milestone: id});
      try {
        const report = await getJson(url);
        if (ticket !== epoch) return;
        const article = await window.OrchReportMarkdown.render({h, md, text: report.text, url});
        if (ticket !== epoch) return;
        const headings = [...article.querySelectorAll("h4")];
        if (!article.querySelector("h1")) article.prepend(h("h1", {}, item.title));
        const contents = h("select", {class: "sm", "aria-label": "Jump to section",
          on: {change: event => {
            headings[event.target.value]?.scrollIntoView({block: "start"});
            event.target.selectedIndex = 0;
          }}}, h("option", {value: ""}, "Sections"), headings.map((heading, index) => h("option", {value: index}, heading.textContent)));
        const feedback = h("p", {role: "status", class: "report-update-feedback mute"});
        let busy = false, checking = false;
        const updateKey = fresh => run + "/" + id + "/update/" + fresh.generated_at;
        const currentKey = updateKey(report);
        if (sent.has(currentKey) && updateBases.get(currentKey) !== report.digest) {
          sent.delete(currentKey);
          updateBases.delete(currentKey);
        }
        const setUpdate = fresh => {
          report.generated_at = fresh.generated_at;
          const pending = busy || sent.has(updateKey(fresh));
          update.disabled = pending || !fresh.update_available;
          update.textContent = pending ? "Update requested" : fresh.update_available ? "Update Report" : "Already latest";
          update.title = pending ? "Update requested; waiting for the worker." : fresh.update_reason || "";
        };
        const update = button("Update Report", async () => {
          if (update.disabled) return;
          busy = true;
          update.disabled = true;
          const key = updateKey(report);
          try {
            if (await request(item, {value: prompt}, update,
              feedback, {action: "update", base: report.digest})) {
              sent.add(key);
              updateBases.set(key, report.digest);
              feedback.textContent = "Update requested. Refresh after the worker finishes.";
            }
          } finally {
            busy = false;
            setUpdate(report);
            await refreshUpdate?.();
          }
        }, "report-ask report-update");
        setUpdate(report);
        refreshUpdate = async () => {
          if (checking || busy || ticket !== epoch) return;
          checking = true;
          try {
            const fresh = await getJson(url + "&freshness=1");
            if (ticket === epoch) setUpdate(fresh);
          } catch { /* Retain the last known status until the next refresh. */ }
          finally { checking = false; }
        };
        const top = h("div", {class: "report-meta"}, h("span", {title: report.path}, report.path.split("/").pop()),
          headings.length ? contents : null, update, button("Ask for changes", () => askForChanges(item, report),
            "report-ask", {"aria-haspopup": "dialog"}));
        reader.replaceChildren(top, feedback, article);
      } catch {
        if (ticket === epoch) reader.replaceChildren(message("Could not open this report. Refresh to try again."));
      }
    }

    async function refresh(preferred) {
      const ticket = ++epoch;
      signature = revision();
      try {
        const data = await getJson("api/reports?run=" + encodeURIComponent(run));
        if (ticket !== epoch) return;
        entries = data.items;
        prompt = data.request;
        const items = milestones();
        navigation(items);
        const initial = items.find(item => item.id === preferred) || items.find(item => ready(item) && item.status === "current")
          || items.find(ready) || items.find(item => item.status === "done") || items[0];
        show(initial?.id);
        list.querySelector('[aria-current="true"]')?.scrollIntoView({block: "nearest"});
      } catch {
        if (ticket === epoch) reader.replaceChildren(message("Report service unavailable. Refresh after the controller reloads."));
      }
    }

    function open(preferred) {
      if (!state()) return toast("Reports are available for the current run.");
      if (isOpen()) return;
      run = state().run.id;
      selected = preferred;
      list = h("nav", {class: "report-list", "aria-label": "Milestone reports"});
      pick = h("select", {class: "report-picker", "aria-label": "Milestone report", on: {change: () => show(pick.value)}});
      count = h("span", {class: "mute small"});
      reader = h("section", {class: "report-reader", tabindex: "0", "aria-label": "Report content"}, message("Loading…"));
      dialog = h("dialog", {id: "reports", "aria-label": "Milestone reports", on: {close: () => {
        epoch++;
        clearInterval(timer);
        refreshUpdate = null;
        dialog.remove();
        document.documentElement.classList.remove("reports-open");
      }}}, h("div", {class: "flow-header"},
        h("span", {class: "flow-brand-icon", "aria-hidden": "true"}, h("span", {class: "report-symbol"})),
        h("div", {class: "flow-heading"}, h("h1", {}, "Reports"), count),
        h("span", {class: "grow"}), button("Refresh", () => refresh(selected)),
        button("Close", () => dialog.close(), "", {"aria-label": "Close reports"})), pick,
        h("div", {class: "report-body"}, list, reader));
      document.body.append(dialog);
      document.documentElement.classList.add("reports-open");
      dialog.showModal();
      refresh(preferred);
      timer = setInterval(() => refreshUpdate?.(), 5000);
    }
    function update() {
      if (!isOpen()) return;
      if (state()?.run.id !== run) dialog.close();
      else if (signature !== revision()) refresh(selected);
    }
    return {open, update, isOpen};
  }
  window.OrchReports = {create};
})();
