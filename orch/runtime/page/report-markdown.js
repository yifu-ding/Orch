(function () {
  "use strict";
  const media = /!\[\[([^\]\n|]+)(?:\|([^\]\n]*))?\]\]|!\[([^\]\n]*)\]\((<[^>\n]+>|[^)\n]+)\)/g;
  const tag = /\s*\{#((?:tbl|fig):[\w.-]+)\}\s*$/;
  const clamp = (value, min, max, fallback) => Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
  const percent = value => clamp(value, .2, 1, 1) * 100 + "%";
  let typesetter;

  async function render({h, md, text, url}) {
    if (text.includes("$") && !window.katex) {
      typesetter ||= new Promise(resolve => document.head.append(h("script", {src: "katex/katex.min.js",
        on: {load: resolve, error: resolve}})));
      await typesetter;
    }
    const article = h("article", {class: "report-paper"});
    const targets = new Map(), notes = new Map(), links = [], numbers = {fig: 0, tbl: 0};
    const tokens = new RegExp([/`[^`\n]*`/.source, media.source, /\[\[[^\]\n]+\]\]|\[\^[^\]\n]+\]|@(?:fig|tbl):[\w-]+(?:\.[\w-]+)*/.source,
      /\$\$[\s\S]+?\$\$|\$[^$\n]+\$/.source].join("|"), "g");

    function jump(element) {
      for (let parent = element.parentElement; parent; parent = parent.parentElement) {
        if (parent.tagName === "DETAILS") parent.open = true;
      }
      element.scrollIntoView({block: "start"});
      element.animate([{backgroundColor: "var(--accent-wash)"}, {backgroundColor: "transparent"}], 950);
    }

    function image(match, caption, height) {
      const path = (match[1] || match[4]).replace(/^[ <]+|[ >]+$/g, "");
      const alt = caption?.replace(tag, "") || match[3] || path.split("/").pop();
      const src = url + "&image=" + encodeURIComponent(path);
      const picture = h("img", {src, alt, decoding: "async"});
      if (height) picture.style.height = clamp(height, 80, 900, 240) + "px";
      const button = h("button", {type: "button", class: "report-image", title: "Enlarge image", on: {click: () => {
        const large = h("img", {src, alt});
        const overlay = h("dialog", {class: "report-zoom", "aria-label": alt, on: {
          close: () => overlay.remove(), click: event => {
            if (event.target === large) large.classList.toggle("actual");
            else overlay.close();
          }}}, h("button", {type: "button", "aria-label": "Close image"}, "×"), large);
        article.append(overlay);
        overlay.showModal();
      }}}, picture);
      if (/^\d+$/.test(match[2])) button.style.width = Number(match[2]) + "px";
      picture.addEventListener("error", () => button.replaceWith(h("span", {class: "mute"}, "Image unavailable · " + path)));
      return button;
    }

    function inline(token) {
      if (token.startsWith("!")) return image([...token.matchAll(media)][0]);
      if (token.startsWith("$")) {
        const block = token.startsWith("$$"), size = block ? 2 : 1;
        const box = h("span", {class: block ? "report-equation" : "report-math"});
        try {
          window.katex.render(token.slice(size, -size), box, {output: "mathml", displayMode: block,
            trust: false, maxSize: 12, maxExpand: 500, strict: "ignore"});
          return box;
        } catch { return token; }
      }
      let key = token.slice(1), label = token;
      if (token.startsWith("[[")) {
        const [destination, alias] = token.slice(2, -2).split("|");
        label = alias || destination.replace(/^#/, "");
        if (!destination.startsWith("#")) return h("span", {class: "report-wiki", title: destination}, label);
        key = destination;
      } else if (token.startsWith("[^")) {
        key = token.slice(1, -1);
        const note = notes.get(key);
        if (!note) return token;
        label = String(note.number);
      }
      const link = h("button", {class: "link report-ref", type: "button"}, label);
      links.push({key, link});
      if (!key.startsWith("^")) return link;
      notes.get(key).origin ||= link;
      return h("sup", {}, link);
    }

    function prose(source) {
      const values = [];
      const box = md(source.replace(tokens, token => token.startsWith("`") ? token : `\uE000${values.push(token) - 1}\uE001`));
      const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
      const nodes = [];
      while (walker.nextNode()) if (walker.currentNode.data.includes("\uE000")) nodes.push(walker.currentNode);
      for (const node of nodes) {
        const parts = node.data.split(/\uE000(\d+)\uE001/);
        node.replaceWith(...parts.map((part, index) => index % 2 && values[part] ? inline(values[part]) : part));
      }
      for (const quote of box.querySelectorAll("blockquote")) {
        const first = quote.firstElementChild, line = first?.firstChild;
        const match = line?.nodeValue?.match(/^\[!([\w-]+)\]([+-]?)\s*(.*)$/);
        if (!match) continue;
        if (line.nextSibling?.nodeName === "BR") line.nextSibling.remove();
        line.remove();
        if (!first.hasChildNodes()) first.remove();
        quote.replaceWith(h("details", {class: "report-callout", open: match[2] !== "-", data: {kind: match[1].toLowerCase()}},
          h("summary", {}, match[3] || match[1]), ...quote.childNodes));
      }
      for (const table of box.querySelectorAll(".table-wrap")) {
        const caption = table.nextElementSibling;
        if (caption?.tagName === "P" && tag.test(caption.textContent)) {
          const figure = h("figure");
          table.replaceWith(figure);
          figure.append(table, h("figcaption", {}, ...caption.childNodes));
          caption.remove();
        }
      }
      return box;
    }

    function layout(options, body) {
      const block = h("div", {class: "report-layout"});
      block.style.width = percent(options.frameWidth);
      block.style.alignItems = ({top: "start", bottom: "end"})[options.valign] || "center";
      const columns = Math.round(clamp(options.cols, 1, 4, 1));
      if (options.type === "text") {
        const content = prose(body);
        if (columns > 1) {
          content.classList.add("report-columns");
          content.style.gridTemplateColumns = `repeat(${columns}, minmax(0,1fr))`;
          content.style.gap = clamp(options.gap, 0, 6, 1.5) + "em";
          content.style.alignItems = block.style.alignItems;
        }
        block.append(content);
        return block;
      }
      const gallery = h("div", {class: "report-gallery"}), before = [], after = [];
      for (const line of body.split("\n")) {
        const items = [...line.matchAll(media)];
        if (!items.length || line.replace(media, "").trim()) {
          (gallery.childElementCount ? after : before).push(line);
          continue;
        }
        const row = options.rows?.[gallery.childElementCount] || {};
        const strip = h("div", {class: "report-row"});
        strip.style.width = percent(row.width);
        strip.style.gridTemplateColumns = items.map((item, index) => `minmax(0,${clamp(row.widths?.[index], .01, 100, 1)}fr)`).join(" ");
        items.forEach((item, index) => {
          const caption = row.captions?.[index];
          const label = typeof caption === "string" ? caption : "";
          strip.append(h("figure", {}, image(item, label, row.height), label ? h("figcaption", {}, prose(label)) : null));
        });
        gallery.append(strip);
      }
      const left = before.join("\n").trim(), right = after.join("\n").trim();
      if (left) block.append(prose(left));
      if (gallery.childElementCount) block.append(gallery);
      if (right) block.append(prose(right));
      if (block.childElementCount > 1) {
        const share = clamp(options.width, .2, .95, .4);
        const rest = (1 - share) / (block.childElementCount - 1);
        block.style.gridTemplateColumns = [...block.children].map(child => `minmax(0,${child === gallery ? share : rest}fr)`).join(" ");
      }
      return block;
    }

    const lines = text.replace(/\r\n?/g, "\n").replace(/^---\n[\s\S]*?\n---(?:\n|$)/, "").split("\n");
    const pending = [];
    function flush() {
      if (pending.length) article.append(prose(pending.splice(0).join("\n")));
    }
    const sections = [];
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index], note = line.match(/^\[\^([^\]]+)\]:\s*(.*)$/);
      if (note) {
        const body = [note[2]];
        while (index + 1 < lines.length) {
          if (!lines[index + 1].trim()) { body.push(""); index++; }
          else if (/^(?:\t| {4})/.test(lines[index + 1])) body.push(lines[++index].replace(/^(?:\t| {4})/, ""));
          else break;
        }
        notes.set("^" + note[1], {number: notes.size + 1, text: body.join("\n")});
      } else if (/^\s*```/.test(line)) {
        const start = index;
        while (index + 1 < lines.length && !/^\s*```/.test(lines[++index])) {}
        sections.push({code: lines.slice(start, index + 1).join("\n")});
      } else {
        const opening = line.match(/^\s*<!--\s*vml\s+(\{.*\})\s*-->\s*$/);
        if (!opening) { sections.push(line); continue; }
        let options;
        try { options = JSON.parse(opening[1]); } catch { options = {}; }
        const start = ++index;
        while (index < lines.length && !/^\s*<!--\s*\/vml\s*-->\s*$/.test(lines[index])) index++;
        sections.push({options, body: lines.slice(start, index).join("\n")});
      }
    }
    for (const section of sections) {
      if (typeof section === "string") { pending.push(section); continue; }
      flush();
      article.append(section.code ? md(section.code) : layout(section.options, section.body));
    }
    flush();
    if (notes.size) {
      const list = h("ol", {class: "report-notes"});
      for (const [key, note] of notes) {
        const entry = h("li", {}, prose(note.text));
        targets.set(key, entry);
        if (note.origin) entry.append(h("button", {class: "link", type: "button", "aria-label": "Back to reference",
          on: {click: () => jump(note.origin)}}, "↩"));
        list.append(entry);
      }
      article.append(list);
    }
    const title = article.querySelector("h4");
    if (title && /^# /m.test(text)) title.replaceWith(h("h1", {}, ...title.childNodes));
    for (const heading of article.querySelectorAll("h1,h4")) targets.set("#" + heading.textContent, heading);
    for (const caption of article.querySelectorAll("figcaption")) {
      const key = caption.textContent.match(tag)?.[1];
      if (!key) continue;
      const kind = key.split(":")[0];
      const label = (kind === "fig" ? "Figure " : "Table ") + ++numbers[kind];
      const line = caption.querySelector("p") || caption;
      if (line.lastChild?.nodeType === Node.TEXT_NODE) line.lastChild.data = line.lastChild.data.replace(tag, "");
      line.prepend(h("strong", {}, label + ". "));
      targets.set(key, caption.closest("figure"));
      caption.closest("figure").dataset.label = label;
    }
    for (const {link, key} of links) {
      const target = targets.get(key);
      if (!target) { link.replaceWith(link.textContent); continue; }
      if (target.dataset.label) link.textContent = target.dataset.label;
      link.addEventListener("click", () => jump(target));
    }
    return article;
  }
  window.OrchReportMarkdown = {render};
})();
