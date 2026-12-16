/* Orch dashboard: pure helpers (no DOM, no network). Used by app.js; tested through node. */
(function (root) {
  "use strict";

  const STATUS = { idle: "Idle", writing: "Writing", waiting_job: "Waiting for job", failed: "Failed", closed: "Closed" };
  const MSG_STATUS = { waiting: "Waiting", delivered: "Delivered", answered: "Answered", failed: "Failed" };
  const HOLD = {
    question: "waits for your answer", gates: "waits for your answers", draft: "draft in a discussion",
    terminal: "a terminal is open", "switch": "model is being switched", turn: "waits for the end of the turn",
    send_failed: "could not be sent", stopped: "stopped by you",
  };
  const DROP = {
    answered_gates: "replaced by your answers", draft_ended: "draft dropped", silent: "kept here only",
    rejected: "no such worker", worker_closed: "worker is closed", replaced: "replaced", merged: "merged into a later one",
    not_needed: "no longer needed", user_removed: "removed by you",
  };
  const GATE_KIND = {
    question: "Question", pause: "Paused", plan: "Plan to approve", milestone: "Milestone to approve",
    milestone_change: "Milestone change to approve", operational: "Needs your attention",
  };
  const MS_STATUS = { pending: "Later", current: "Now", done: "Done", dropped: "Dropped" };
  // the text keys of notices Orch writes to the user (shown as notices, not as talk)
  const NOTE_KEYS = ["note_agent_failed", "note_wakeup_sent", "note_monitor_failed", "note_switched",
    "note_review_withdrawn", "note_finished", "note_migrated"];

  // an agent id such as "worker-2" is shown as a plain name
  function plainName(id) {
    if (!id) return "";
    if (id === "user") return "You";
    if (id === "orch") return "Orch";
    const s = String(id).replace(/[-_]+/g, " ").trim();
    return s.charAt(0).toUpperCase() + s.slice(1);
  }
  function agentName(agents, id) {
    const a = agents && agents[id];
    if (a?.team_name) return plainName(a.team_name);
    const d = a && a.display;
    if (d && d !== id && d.toLowerCase() !== "the " + String(id).toLowerCase() && d.toLowerCase() !== "the " + String((a && a.role) || "").toLowerCase()) {
      return d;
    }
    return plainName(id);
  }

  function pad(n) { return n < 10 ? "0" + n : "" + n; }
  function clock(t) {
    if (!t) return "";
    const d = new Date(t * 1000);
    return pad(d.getHours()) + ":" + pad(d.getMinutes());
  }
  function stamp(t, now) {
    if (!t) return "";
    const d = new Date(t * 1000), n = new Date((now || t) * 1000);
    const same = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
    return same ? clock(t) : pad(d.getDate()) + "." + pad(d.getMonth() + 1) + ". " + clock(t);
  }
  function ago(t, now) {
    if (!t || t <= 0) return "–";
    const s = Math.max(0, Math.floor(now - t));
    if (s < 45) return "just now";
    if (s < 3600) return Math.round(s / 60) + " min ago";
    if (s < 86400) return Math.round(s / 3600) + " h ago";
    return Math.round(s / 86400) + " d ago";
  }
  function duration(s) {
    s = Math.max(0, Math.floor(s));
    if (s < 60) return s + " s";
    if (s < 3600) return Math.floor(s / 60) + " min";
    return Math.floor(s / 3600) + " h " + pad(Math.floor((s % 3600) / 60)) + " min";
  }

  // the text of a Orch-worded record: TextRef.shown (added by the server), else nothing
  function shownOf(ref) { return (ref && typeof ref.shown === "string") ? ref.shown : ""; }

  // Keep Orch's delivery text separate from the author's words on the dashboard.
  function messageSections(m) {
    const body = m.body || "", shown = shownOf(m.text);
    const note = text => ({ orch: true, text });
    const authored = { orch: false, text: body };
    if (!shown || m.text.key === "critic_report") return [authored];
    if (!body) return [note(shown)];
    const at = shown.indexOf(body);
    if (at < 0) return [note(shown), authored];
    const before = shown.slice(0, at).trim(), after = shown.slice(at + body.length).trim();
    return [...(before ? [note(before)] : []), authored, ...(after ? [note(after)] : [])];
  }
  function messageText(m) {
    const w = shownOf(m.text), b = m.body || "";
    if (!w || m.text.key === "critic_report") return b;
    return b && !w.includes(b) ? w + "\n\n" + b : w;
  }

  function messageStatus(m) {
    if (m.drop === "cancelled") return "Cancelled";
    if (m.status === "delivered" && m.recipient !== "user" && m.taken_at) return "Read by CLI";
    if (m.status === "delivered" && m.recipient !== "user" && m.delivered_at) return "Accepted by CLI";
    if (m.drop) return "Not sent: " + (DROP[m.drop] || "dropped");
    if (m.status === "waiting" && m.holds && m.holds.length) {
      return "Waiting: " + m.holds.map(h => HOLD[h] || h).join(", ");
    }
    return MSG_STATUS[m.status] || "";
  }
  function messageTone(m) {
    if (m.drop || m.status === "failed") return "bad";
    if (m.status === "waiting") return "wait";
    return "ok";
  }
  function isNotice(m) {
    return m.sender === "orch" && m.recipient === "user" && !!(m.text && NOTE_KEYS.indexOf(m.text.key) >= 0);
  }

  const LEVELS = {
    you: ["You ↔ Manager", "Messages to or from you, and between Orch and the manager."],
    critic: ["Manager ↔ Critics", "Review requests from the manager and the critics' verdicts."],
    workers: ["Manager ↔ Workers", "Tasks from the manager and the workers' reports, including Orch's messages to workers."],
    monitor: ["Monitor", "Messages to or from the monitor."],
  };
  const MESSAGE_PAGE = 30;
  const LIST_PAGE = 15;
  function messageLevel(m, agents) {
    const role = id => (agents[id] || {}).role || id;
    const parties = [role(m.sender), role(m.recipient)];
    if (parties.includes("monitor")) return "monitor";
    if (parties.includes("user") || (parties.includes("orch") && parties.includes("manager"))) return "you";
    if (parties.includes("worker")) return "workers";
    return parties.includes("critic") ? "critic" : "you";
  }

  function latest(list, limit = LIST_PAGE) {
    return { rows: limit > 0 ? list.slice(-limit) : [], remaining: Math.max(0, list.length - limit) };
  }

  function pageQuery({ limit = MESSAGE_PAGE, before = 0, q = "", agent = "", levels = Object.keys(LEVELS), notes = true, discussions = true, off = [] }) {
    const p = new URLSearchParams({ timeline: "1", limit: String(limit), levels: levels.join(",") || "none", notes: notes ? "1" : "0" });
    if (!discussions) p.set("discussions", "0");
    if (off.length) p.set("off", off.join(","));
    if (before > 0) p.set("before", String(before));
    if (q.trim()) p.set("q", q.trim());
    if (agent) p.set("agent", agent);
    return p.toString();
  }

  function shortModel(model) { return String(model || "").trim().split("/").pop(); }

  function characterSize(n) {
    return n < 1000 ? String(n) : (n / 1000).toFixed(n < 10000 ? 1 : 0).replace(/\.0$/, "") + "k";
  }

  function messageException(m) {
    if (m.drop === "cancelled") return "Cancelled";
    if (m.drop) return "Dropped";
    if (m.status === "waiting" && (m.holds || []).length) return "Held";
    if (m.status === "waiting" || m.status === "failed") return messageStatus(m);
    return "";
  }

  // one line per agent output: the messages one turn of an agent wrote become one item, its parts in the order
  // written; the same text to several recipients is one part with all of them (rows: newest first)
  function activityTime(m) {
    return m.activity_at || Math.max(m.created || 0, m.ended || 0, m.sent_at || 0,
      m.delivered_at || 0, m.taken_at || 0, m.answered_at || 0);
  }
  function groupReplies(rows) {
    const out = [], byTurn = new Map();
    rows.forEach(m => {
      const key = m.turn && m.sender !== "orch" ? m.turn + "|" + m.sender : "";
      if (key && byTurn.has(key)) { byTurn.get(key).push(m); return; }
      const list = [m];
      if (key) byTurn.set(key, list);
      out.push(list);
    });
    return out.map(list => {
      if (list.length === 1) return list[0];
      const parts = [];
      list.slice().reverse().sort((a, b) => (a.seq || 0) - (b.seq || 0)).forEach(m => {
        const same = parts.find(p => m.body && p.body === m.body && !m.text && !p.text && p.status === m.status && !m.drop && !p.drop);
        if (same) same.also = (same.also || []).concat(m.recipient);
        else parts.push({ ...m });
      });
      const activity_at = Math.max(...list.map(activityTime));
      if (parts.length === 1) return { ...parts[0], activity_at };
      // the headline shows the part to the one above (you, the manager, the critic): it sums the output up
      const rank = p => ({ user: 0, manager: 1, critic: 2 })[p.recipient] ?? 3;
      const head = parts.reduce((a, b) => rank(b) < rank(a) ? b : a);
      return { ...head, id: parts[0].id, parts, activity_at };
    });
  }

  function awaitsAnswer(m) {
    return m.needs_answer && !m.drop && (m.status === "waiting" || m.status === "delivered");
  }

  function statusHint(m) {
    if (m.status === "answered" && !m.drop) return "Answered. The recipient replied to this message.";
    if (m.status === "delivered" && !m.drop) {
      if (m.recipient !== "user" && m.delivered_at && !m.taken_at) return "Accepted by CLI. Waiting for a model step.";
      return "Delivered. This message reached the recipient." + (awaitsAnswer(m) ? " Waiting for a reply." : "");
    }
    if (m.status === "waiting" && !(m.holds || []).length) return "Waiting. This message is queued to be sent.";
    if (m.status === "failed" && !m.drop) return "Failed. Orch could not send this message.";
    return messageStatus(m);
  }

  function switchStatus(a, snap) {
    const sw = a.switch;
    if (!sw) return "";
    if (sw.step === "confirming" && sw.new_session === false)
      return "Session reopened · awaiting confirmation";
    if (sw.step !== "pending") return ({testing: "Testing new model", handover: "Handing over context",
      opening: "Opening model session", confirming: "Confirming new model"})[sw.step] || "";
    if (a.stopped_by_user || (a.holds || []).includes("stopped")) return "Switch waiting for agent to resume";
    if (snap?.terminals?.[a.id] || (a.holds || []).includes("terminal")) return "Switch waiting for terminal release";
    if (!sw.forced) {
      if (a.status === "writing" || (a.holds || []).includes("turn")) return "Switch waiting for current turn";
      if (a.status === "waiting_job" || a.jobs?.length) return "Switch waiting for job";
    }
    return "Switch requested";
  }

  // one line about an agent beyond its status
  // each worker has its own critic (docs/pairs.md): `critic-<worker>`, else the config's critics in registry order
  function pairOf(a, agents) {
    const list = Object.values(agents || {});
    const isWorker = id => (agents[id] || {}).role === "worker";
    const named = id => (agents["critic-" + id] || {}).role === "critic";
    const free = list.filter(x => x.role === "worker" && !x.worker_only && !named(x.id));
    const loose = list.filter(x => x.role === "critic" && !(x.id.startsWith("critic-") && isWorker(x.id.slice(7))));
    if (a.detached || a.worker_only) return "";
    if (a.role === "worker") {
      if (named(a.id)) return agents["critic-" + a.id].detached ? "" : "critic-" + a.id;
      const i = free.findIndex(x => x.id === a.id);
      return i >= 0 && i < loose.length && !loose[i].detached ? loose[i].id : "";
    }
    if (a.role === "critic") {
      if (a.id.startsWith("critic-") && isWorker(a.id.slice(7))) return a.id.slice(7);
      const i = loose.findIndex(x => x.id === a.id);
      return i >= 0 && i < free.length ? free[i].id : "";
    }
    return "";
  }

  function preferredModel(a) {
    const preferred = a.choices?.[0], current = a.choice;
    if (!preferred || !current) return null;
    const same = preferred.model_id && current.model_id ? preferred.model_id === current.model_id :
      ["backend", "provider", "model"].every(k => (preferred[k] || "") === (current[k] || ""));
    return same ? null : preferred;
  }
  function fallbackNotice(a) {
    const last = a.model_history?.[a.model_history.length - 1];
    return last?.reason === "backup" ? {
      key: JSON.stringify([last.at, last.model, last.detail]),
      text: ["Fallback at " + clock(last.at), last.detail].filter(Boolean).join(" · "),
    } : null;
  }
  function preferredNotice(a) {
    const preferred = preferredModel(a);
    if (!preferred) return null;
    const route = c => [c.backend, c.provider, c.model_id, c.model];
    return {key: JSON.stringify([route(a.choice), route(preferred)]),
      text: "Preferred model: " + (preferred.model || preferred.label)};
  }
  function agentIssue(a, snap, now) {
    if (a.lifecycle === "closed" || a.status === "closed" || a.stopped_by_user ||
        a.holds?.includes("terminal")) return null;
    const jobs = Object.values(snap.jobs || {}).filter(j => j.agent === a.id);
    if (a.status === "waiting_job" || jobs.some(j => j.state === "running" || j.receipt?.transport_running) ||
        a.tools?.length) return null;
    const sw = a.switch, turn = snap.turns?.[a.id];
    if (a.status === "failed" || (a.retry && !a.retry.awaiting_reply && a.status !== "writing") || (sw?.error && a.status !== "writing"))
      return {kind: "connection", since: (sw?.error ? sw.step_at : turn?.status === "error" ? turn.ended : 0) || now};
    if (sw && ["testing", "opening", "confirming"].includes(sw.step) && a.status !== "writing")
      return {kind: "connection", since: sw.step_at || sw.created || now};
    if (a.status === "writing") {
      const since = Math.max(a.last_output || 0, a.writing_since || 0, turn?.started || 0);
      if (since && now - since >= 600) return {kind: "unresponsive", since};
    }
    return null;
  }
  function agentTags(a, snap, dismissedFallback = "", dismissedPreferred = "") {
    const t = [];
    if (a.stopped_by_user) t.push("stopped by you");
    const preferred = preferredNotice(a);
    if (preferred && preferred.key !== dismissedPreferred) t.push(preferred.text);
    const notice = fallbackNotice(a);
    if (notice && notice.key !== dismissedFallback) t.push(notice.text);
    const retry = a.retry;
    if (retry?.cli_resume && !a.proc) t.push([retry.why, "Reopening saved session on " +
      (a.choice?.model || a.choice?.label || "the selected model"), retry.attempt ? "Next try at " + clock(retry.until) : ""].filter(Boolean).join(" · "));
    else if (retry?.cli_resume && a.proc) t.push("Saved CLI session reopened");
    else if (retry?.repair_stage === "probe") t.push("Testing the repaired connection");
    else if (retry?.repair_stage === "verified") t.push("Connection test passed · waiting for the saved session to be idle");
    else if (retry?.repair_stage === "session") t.push("Connection test passed · waiting for the saved session to reply");
    else if (retry?.until || retry?.why) t.push([retry.why === "no_answer" ? "No answer" : retry.why,
      retry.until ? (retry.awaiting_reply ? "Waiting for reply until " : "Next retry at ") + clock(retry.until) : ""].filter(Boolean).join(" · "));
    if (snap && snap.terminals && snap.terminals[a.id]) t.push("terminal open");
    const discussion = snap && (snap.discussions || {})[a.id];
    if (discussion) {
      t.push(discussion.by_terminal && !(snap.terminals || {})[a.id] ? "Terminal discussion pending" : "discussing");
    }
    return t;
  }

  function jobStatus(j, now) {
    if (j.state === "running") return "Running · " + duration(now - j.started);
    if (j.state === "lost") return "Lost";
    return "Ended" + (j.exit_code == null ? "" : " · exit " + j.exit_code);
  }

  // the controls of one worker; a deleted worker shows nothing
  function workerActions(a) {
    if (a.lifecycle === "deleted") return [];
    if (a.role === "critic") return ["WorkerDelete"];
    return a.lifecycle === "closed" ? ["WorkerReopen", "WorkerDelete"] : ["WorkerClose", "WorkerDelete"];
  }

  function sortedMessages(map) {
    return Object.keys(map || {}).map(k => map[k]).sort((a, b) => (a.seq || 0) - (b.seq || 0));
  }
  function mergeMessages(lists) {
    const seen = {}, out = [];
    lists.forEach(l => (l || []).forEach(m => { if (!seen[m.id]) { seen[m.id] = 1; out.push(m); } }));
    return out.sort((a, b) => (a.seq || 0) - (b.seq || 0));
  }

  // messages of a talk with one agent: both directions; notices belong to the manager's talk
  function talkLog(messages, agentId, managerId) {
    return messages.filter(m =>
      (m.sender === "user" && m.recipient === agentId) ||
      (m.sender === agentId && m.recipient === "user") ||
      (agentId === managerId && m.sender === "orch" && m.recipient === "user"));
  }

  // Silence only replies whose turn was triggered exclusively by Orch patrols.
  function patrolReply(message, messages = {}) {
    if (!message.turn) return false;
    const inputs = Object.values(messages).filter(m => m.reply_turn === message.turn &&
      m.recipient === message.sender && (!message.seq || m.seq < message.seq));
    const patrolKeys = ["silence_check", "job_no_progress", "monitor_check", "fixer_check", "monitor_report"];
    return inputs.length > 0 && inputs.every(m => m.sender === "orch" && patrolKeys.includes(m.text?.key));
  }
  function talkSoundFor(message, agents = {}, messages = {}, sounds = {}) {
    const role = agents?.[message.sender]?.role || message.sender.replace(/-\d+$/, "");
    if (message.recipient !== "user" || ["user", "orch"].includes(role) || ["user", "orch"].includes(message.sender)) return null;
    if (role === "manager" && patrolReply(message, messages)) return null;
    if (Object.hasOwn(sounds, message.sender)) return sounds[message.sender] === "mute" ? null : sounds[message.sender];
    if (message.needs_answer || role === "critic") return "warning";
    if (role === "manager") return "terminalBell";
    return "responseReceived1";
  }

  // Establish a silent baseline per run; state refreshes and reconnects never replay old mail.
  function talkSoundUpdate(previous, state) {
    const seqs = state.inbox_seqs || sortedMessages(state.messages)
      .filter(m => m.recipient === "user" && m.sender !== "orch").map(m => m.seq);
    const seq = seqs.reduce((max, n) => Math.max(max, n), state.latest_seq || 0);
    const sameRun = previous && previous.run === state.run.id;
    return { run: state.run.id, seq: sameRun ? Math.max(previous.seq, seq) : seq,
      notify: !!sameRun && seqs.some(n => n > previous.seq) };
  }

  // LAB-6: the latest reply of a worker that went to the user can be sent on to the critic
  function openGates(gates) {
    const g = Object.keys(gates || {}).map(k => gates[k]).filter(x => !x.closed);
    const rank = { question: 0, plan: 1, milestone: 1, milestone_change: 1, pause: 2, operational: 3 };
    return g.sort((a, b) => (rank[a.kind] - rank[b.kind]) || (a.opened - b.opened));
  }
  // headline state of a live run: open gates suppress silence nudges just like paused
  function runState(snap) {
    if (snap && snap.finished) return { status: "finished", label: "Finished" };
    if (snap && snap.paused) return { status: "waiting_job", label: "Paused" };
    if (openGates(snap && snap.gates).length) return { status: "waiting_job", label: "Needs you" };
    return { status: "writing static", label: "Running" };
  }
  // answered, but the answer waits for the other gates (GATE-4)
  function answeredWaiting(gates) {
    return Object.keys(gates || {}).map(k => gates[k]).filter(x => x.closed && !x.withdrawn && !x.sent_in && x.answer);
  }

  // the body of GateAnswer for each way of answering
  function gateAnswer(gate, how) {
    const b = { type: "GateAnswer", gate_id: gate.id };
    if (how.text) b.text = how.text;
    if (how.option !== undefined && how.option !== null) b.option = how.option;
    if (how.approve !== undefined && how.approve !== null) b.approve = how.approve;
    return b;
  }

  function newId() {
    try { if (root.crypto && root.crypto.randomUUID) return root.crypto.randomUUID(); } catch (e) { /* fall through */ }
    return "c" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  }

  // delay before the n-th try to reconnect, in ms
  function backoff(n) { return Math.min(10000, 1000 * Math.pow(2, Math.max(0, n))); }

  // a command sent again after a choice: the choice's fields set, a new id
  function applyChoice(body, choice, id) {
    return Object.assign({}, body, choice.set || {}, { id: id });
  }

  // the effort levels of a catalog entry for the picker; [] hides it
  function efforts(catalog, modelId) {
    const m = (catalog || []).find(x => x.id === modelId);
    return m ? (m.efforts || []) : [];
  }

  // a small Markdown reading into plain data: blocks of {t:"p"|"ul"|"ol"|"code"|"h", ...}; spans of {t, s}
  // The page turns it into DOM nodes with textContent, never into HTML.
  // A file link displays its destination verbatim after file://. Parenthesized filename parts are common.
  const fileLink = /\[[^\]]*\]\(file:\/\/((?:[^()\n]|\([^()\n]*\))+)\)/g;
  const inline = /(`[^`]+`)|(\*\*[^*]+\*\*)|((?<![*\w])\*[^*\s](?:[^*]*[^*\s])?\*(?![*\w]))|(\[([^\]]+)\]\((https?:\/\/[^)\s]+)\))/;
  const reportLink = /\[Full report\]\(<rounds\/(r\d+)\/(t\d+-[\w-]+)\.output\.md>\)/;
  const localLink = /\[(?<label>[^\]\n]+)\]\((?:<(?<quoted>\/(?!\/)[^<>\n]+)>|(?<path>\/(?!\/)(?:[^()\s<>]|\([^()\s<>]*\))+))\)/g;
  const formula = /(?<math>\\\(.+?\\\)|\\\[.+?\\\]|(?<!\\)\$\$.+?\$\$|(?<![\\$])\$(?![\s$])(?:\\.|[^$\\])+?(?<!\s)\$(?![\d$]))/;
  const strike = /(?<del>~~[^~\s](?:[^~]*[^~\s])?~~)/;
  const inlineTokens = new RegExp([inline.source, fileLink.source, reportLink.source, localLink.source, formula.source, strike.source].join("|"), "g");
  function spans(line) {
    const out = [];
    let i = 0;
    for (const m of line.matchAll(inlineTokens)) {
      if (m.index > i) out.push({ t: "text", s: line.slice(i, m.index) });
      const tok = m[0];
      if (m[1]) out.push({ t: "code", s: tok.slice(1, -1) });
      else if (m[2]) out.push({ t: "b", children: spans(tok.slice(2, -2)) });
      else if (m[3]) out.push({ t: "i", children: spans(tok.slice(1, -1)) });
      else if (m.groups.math) {
        const display = tok.startsWith("$$") || tok.startsWith("\\[");
        const n = display || tok.startsWith("\\(") ? 2 : 1;
        out.push({ t: "math", s: tok.slice(n, -n), raw: tok, display });
      }
      else if (m.groups.del) out.push({ t: "del", children: spans(tok.slice(2, -2)) });
      else if (m[8]) out.push({ t: "report", turn: m[8] + "-" + m[9] });
      else {
        const boldLabel = /^\[\*\*[^*]+\*\*\]/.test(tok);
        const { label, quoted, path } = m.groups;
        const link = label ? { t: "path", s: boldLabel ? label.slice(2, -2) : label, path: quoted || path }
          : m[7] ? { t: "path", s: m[7] }
          : { t: "a", s: boldLabel ? m[5].slice(2, -2) : m[5], href: m[6] };
        out.push(boldLabel ? { t: "b", children: [link] } : link);
      }
      i = m.index + tok.length;
    }
    if (i < line.length) out.push({ t: "text", s: line.slice(i) });
    return out;
  }
  // Pipes inside code or math belong to the cell.
  const cellFormula = new RegExp(formula.source, "y");
  function tableCells(line) {
    let s = line.trim();
    if (s.startsWith("|")) s = s.slice(1);
    if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
    const cells = [];
    let cur = "", code = false;
    for (let k = 0; k < s.length; k++) {
      const c = s[k];
      if (!code && (c === "$" || c === "\\")) {
        cellFormula.lastIndex = k;
        const match = cellFormula.exec(s);
        if (match) { cur += match[0]; k = cellFormula.lastIndex - 1; continue; }
      }
      if (c === "\\" && s[k + 1] === "|") { cur += "|"; k++; continue; }
      if (c === "`") code = !code;
      if (c === "|" && !code) { cells.push(cur.trim()); cur = ""; continue; }
      cur += c;
    }
    cells.push(cur.trim());
    return cells;
  }
  const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
  function isTableStart(lines, i) {
    return /\|/.test(lines[i] || "") && TABLE_SEP.test(lines[i + 1] || "") && /\|/.test(lines[i + 1] || "");
  }
  const LI = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
  const displayStart = /^\s*(\$\$|\\\[)/;
  function markdown(src, depth = 0) {
    if (depth > 32) return [{ t: "code", s: src }];
    const L = String(src || "").replace(/\r\n?/g, "\n").split("\n"), out = [];
    let i = 0;
    while (i < L.length) {
      const l = L[i];
      if (/^\s*```/.test(l)) {
        const b = []; i++;
        while (i < L.length && !/^\s*```/.test(L[i])) b.push(L[i++]);
        i++; out.push({ t: "code", s: b.join("\n") }); continue;
      }
      if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(l)) { out.push({ t: "hr" }); i++; continue; }
      if (/^\s*>/.test(l)) {
        const q = [];
        while (i < L.length && /^\s*>/.test(L[i])) q.push(L[i++].replace(/^\s*>\s?/, ""));
        out.push({ t: "quote", blocks: markdown(q.join("\n"), depth + 1) }); continue;
      }
      if (isTableStart(L, i)) {
        const head = tableCells(L[i]);
        const align = tableCells(L[i + 1]).map(c => /^:-+:$/.test(c) ? "center" : /-:$/.test(c) ? "right" : "");
        const rows = [];
        i += 2;
        while (i < L.length && L[i].trim() && /\|/.test(L[i])) {
          const cells = tableCells(L[i++]);
          rows.push(head.map((_, k) => spans(cells[k] || "")));
        }
        out.push({ t: "table", head: head.map(spans), align: head.map((_, k) => align[k] || ""), rows: rows });
        continue;
      }
      const hm = l.match(/^(#{1,6})\s+(.*)/);
      if (hm) { out.push({ t: "h", level: hm[1].length, c: spans(hm[2]) }); i++; continue; }
      const marker = l.match(LI);
      if (marker) {
        const indent = marker[1].length, ordered = /^\d/.test(marker[2]), items = [];
        while (i < L.length) {
          const next = L[i].match(LI);
          if (!next || next[1].length !== indent || /^\d/.test(next[2]) !== ordered) break;
          const body = [next[3]], width = L[i++].length - next[3].length;
          // Keep indented paragraphs, nested lists and display math with their parent.
          while (i < L.length) {
            const pad = L[i].search(/\S/);
            if (pad >= 0 && pad <= indent) break;
            body.push(L[i++].slice(Math.min(width, Math.max(0, pad))));
          }
          items.push(markdown(body.join("\n"), depth + 1));
        }
        out.push({ t: ordered ? "ol" : "ul", start: ordered ? parseInt(marker[2], 10) : null, items });
        continue;
      }
      const open = l.match(displayStart);
      if (open) {
        const close = open[1] === "$$" ? "$$" : "\\]";
        let end = i;
        while (end < L.length && !L[end].includes(close, end === i ? open[0].length : 0)) end++;
        if (end < L.length && L[end].trimEnd().endsWith(close)) {
          const raw = L.slice(i, end + 1).join("\n").trim();
          out.push({ t: "math", s: raw.slice(2, -2), raw, display: true });
          i = end + 1; continue;
        }
      }
      if (!l.trim()) { i++; continue; }
      const p = [];
      while (i < L.length && L[i].trim() && !/^\s*```/.test(L[i]) && !/^#{1,6}\s/.test(L[i]) && !LI.test(L[i]) && (!p.length || !displayStart.test(L[i])) &&
        !isTableStart(L, i) && !/^\s*>/.test(L[i]) && !/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(L[i])) p.push(L[i++]);
      out.push({ t: "p", lines: p.map(spans) });
    }
    return out;
  }

  // the first line of a text, for a folded message
  function preview(text, n) {
    const s = String(text || "").split("\n")
      .filter(l => !/^\s*```/.test(l) && !TABLE_SEP.test(l) && !/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(l))
      .map(l => l.replace(/^\s*(#{1,6}|>)\s*/, "").replace(/^\s*\|(.*?)\|?\s*$/, (_, r) => r.split("|").map(c => c.trim()).join(" · ")))
      .join(" ").replace(fileLink, "$1").replace(localLink, "$<label>").replace(/\*\*([^*]+)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1")
      .replace(/\s+/g, " ").trim();
    return s.length > (n || 140) ? s.slice(0, n || 140) + "…" : s;
  }

  // progress of the checklist: [done, all]
  function progress(checklist) {
    let d = 0, n = 0;
    ((checklist && checklist.steps) || []).forEach(s => (s.items || []).forEach(it => { n++; if (it[0]) d++; }));
    return [d, n];
  }

  // Content + occurrence identify rows even when the critic ticks them or adds a new task.
  function checklistRows(checklist) {
    const sections = new Map();
    return (checklist?.steps || []).map(step => {
      const n = sections.get(step.title) || 0; sections.set(step.title, n + 1);
      const counts = new Map();
      return {...step, key: JSON.stringify([step.title, n]), rows: (step.items || []).map(item => {
        const count = counts.get(item[1]) || 0; counts.set(item[1], count + 1);
        return {key: JSON.stringify([item[1], count]), item};
      })};
    });
  }
  function orderedChecklist(checklist, order = {}) {
    const sorted = (rows, keys = []) => {
      const rank = new Map(keys.map((key, i) => [key, i]));
      return rows.slice().sort((a, b) => (rank.get(a.key) ?? Infinity) - (rank.get(b.key) ?? Infinity));
    };
    return {...checklist, steps: sorted(checklistRows(checklist), order.__steps__).map(step =>
      ({...step, items: sorted(step.rows, order[step.key]).map(row => row.item)}))};
  }

  // Initial plans live in the approval gate until accepted. Keep previews separate
  // from executable milestones so displaying a proposal cannot start work.
  function pendingPlan(state) {
    if ((state?.milestones || []).length) return null;
    return openGates(state?.gates).filter(g => g.kind === "plan" && g.new?.length).pop() || null;
  }

  const api = {
    STATUS, GATE_KIND, MS_STATUS, NOTE_KEYS, plainName, agentName, clock, stamp, ago, duration, shownOf, messageSections, messageText,
    messageStatus, messageTone, isNotice, agentTags, preferredModel, preferredNotice, fallbackNotice, agentIssue, pairOf, switchStatus, jobStatus, workerActions, sortedMessages, mergeMessages, talkLog,
    openGates, runState, pendingPlan, answeredWaiting, gateAnswer, newId, backoff, applyChoice, efforts, markdown, preview, talkSoundUpdate, talkSoundFor,
    progress, checklistRows, orderedChecklist, LEVELS, MESSAGE_PAGE, LIST_PAGE, messageLevel, latest, pageQuery, shortModel, characterSize,
    messageException, awaitsAnswer, statusHint, groupReplies, activityTime,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.OrchLogic = api;
})(typeof window !== "undefined" ? window : globalThis);
