// Markdown as Claude Code writes it, built as DOM nodes from text, so no HTML in a message runs.
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// A code block with a Copy button (on hover, top right). `copy`: the text to copy, when it is not
// the text shown (a shell command without its "$ ").
export function codeBlock(text, copy = text) {
  const box = el("div", "codebox");
  const pre = el("pre");
  pre.appendChild(el("code", null, text));
  const b = el("button", "copy");
  b.type = "button";
  b.title = "Copy";
  b.setAttribute("aria-label", "Copy the code");
  b.innerHTML = COPY;
  b.onclick = async (e) => {
    e.stopPropagation();
    const ok = await copyText(copy);
    b.innerHTML = ok ? DONE : COPY;
    b.title = ok ? "Copied" : "Could not copy";
    b.classList.toggle("done", ok);
    setTimeout(() => { b.innerHTML = COPY; b.title = "Copy"; b.classList.remove("done"); }, 1500);
  };
  box.append(pre, b);
  return box;
}

const COPY = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></svg>';
const DONE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 5 5 9-10"/></svg>';

export async function copyText(t) {
  try {
    await navigator.clipboard.writeText(t);
    return true;
  } catch {
    // The clipboard API can be blocked in a frame: the old way still works there.
    const ta = document.createElement("textarea");
    ta.value = t;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  }
}

export function markdown(src) {
  const root = el("div", "md");
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const LIST = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
  const isRow = (l) => /^\s*\|.*\|\s*$/.test(l);
  const isSep = (l) => /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(l) && l.includes("-");
  const cells = (l) => l.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
  const starts = (l, next) =>
    /^::[a-z][\w-]*\{.*\}\s*$/.test(l) || /^\s*(```|~~~)/.test(l) || /^#{1,6}\s/.test(l) || /^\s*>/.test(l) || LIST.test(l) ||
    /^\s*([-*_])(\s*\1){2,}\s*$/.test(l) || (isRow(l) && next != null && isSep(next));
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    let m;
    if ((m = l.match(/^::([a-z][\w-]*)\{(.*)\}\s*$/))) {
      // A Codex app card ("::browser-complete{title=…}"): a quiet line with its title.
      const title = m[2].match(/title=(?:"((?:[^"\\]|\\.)*)"|(\S+))/);
      const d = el("div", "directive", (title ? (title[1] ?? title[2]).replace(/\\(.)/g, "$1") : m[1].replace(/-/g, " ")));
      d.title = "::" + m[1];
      root.appendChild(d);
      i++;
    } else if ((m = l.match(/^\s*(```|~~~)/))) {
      const code = [];
      for (i++; i < lines.length && !lines[i].trim().startsWith(m[1]); i++) code.push(lines[i]);
      i++;
      root.appendChild(codeBlock(code.join("\n")));
    } else if ((m = l.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/))) {
      root.appendChild(inline(el("h" + m[1].length), m[2]));
      i++;
    } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) {
      root.appendChild(el("hr"));
      i++;
    } else if (isRow(l) && i + 1 < lines.length && isSep(lines[i + 1])) {
      const wrap = el("div", "table"), table = el("table"), head = el("tr");
      for (const c of cells(l)) head.appendChild(inline(el("th"), c));
      table.appendChild(el("thead")).appendChild(head);
      const body = table.appendChild(el("tbody"));
      for (i += 2; i < lines.length && isRow(lines[i]); i++) {
        const tr = body.appendChild(el("tr"));
        for (const c of cells(lines[i])) tr.appendChild(inline(el("td"), c));
      }
      wrap.appendChild(table);
      root.appendChild(wrap);
    } else if (/^\s*>/.test(l)) {
      const quote = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]); i++) quote.push(lines[i].replace(/^\s*>\s?/, ""));
      const bq = el("blockquote");
      bq.append(...markdown(quote.join("\n")).childNodes);
      root.appendChild(bq);
    } else if (LIST.test(l)) {
      // Items with their indent; a deeper indent opens a list inside the last item.
      const items = [];
      for (; i < lines.length; i++) {
        const x = lines[i];
        if ((m = x.match(LIST))) items.push({ indent: m[1].length, ordered: /\d/.test(m[2]), start: parseInt(m[2]), text: m[3] });
        else if (x.trim() && /^\s+/.test(x) && items.length) items.at(-1).text += " " + x.trim();
        else if (!x.trim() && i + 1 < lines.length && LIST.test(lines[i + 1])) continue;
        else break;
      }
      const stack = [];
      for (const it of items) {
        while (stack.length && it.indent < stack.at(-1).indent) stack.pop();
        let top = stack.at(-1);
        if (!top || it.indent > top.indent) {
          const list = el(it.ordered ? "ol" : "ul");
          if (it.ordered && it.start !== 1) list.start = it.start;
          (top ? top.list.lastChild : root).appendChild(list);
          stack.push((top = { indent: it.indent, list }));
        }
        top.list.appendChild(inline(el("li"), it.text));
      }
    } else {
      const para = [];
      for (; i < lines.length && lines[i].trim() && !starts(lines[i], lines[i + 1]); i++) para.push(lines[i].trim());
      const p = el("p");
      para.forEach((t, k) => { if (k) p.appendChild(el("br")); inline(p, t); });
      root.appendChild(p);
    }
  }
  return root;
}

function inline(parent, text) {
  const RX = /(`+)([\s\S]*?[^`])\1(?!`)|\*\*(?=\S)([\s\S]*?\S)\*\*|__(?=\S)([\s\S]*?\S)__|~~(?=\S)([\s\S]*?\S)~~|\*(?=[^\s*])([\s\S]*?[^\s*])\*|(?<![\w])_(?=\S)([\s\S]*?\S)_(?![\w])|\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)|(https?:\/\/[^\s<>()]*[^\s<>().,;:!?'"])/;
  let rest = text, m;
  while ((m = rest.match(RX))) {
    if (m.index) parent.appendChild(document.createTextNode(rest.slice(0, m.index)));
    if (m[1]) parent.appendChild(el("code", null, m[2].trim() ? m[2].replace(/^ (.*) $/, "$1") : m[2]));
    else if (m[3] != null) parent.appendChild(inline(el("strong"), m[3]));
    else if (m[4] != null) parent.appendChild(inline(el("strong"), m[4]));
    else if (m[5] != null) parent.appendChild(inline(el("del"), m[5]));
    else if (m[6] != null) parent.appendChild(inline(el("em"), m[6]));
    else if (m[7] != null) parent.appendChild(inline(el("em"), m[7]));
    else if (m[8] != null) parent.appendChild(link(m[8], m[9]));
    else parent.appendChild(link(m[10], m[10]));
    rest = rest.slice(m.index + m[0].length);
  }
  if (rest) parent.appendChild(document.createTextNode(rest));
  return parent;
}

// Web links open in a new tab. A file path (Claude Code links files) stays as code.
function link(label, href) {
  if (!/^https?:\/\//i.test(href)) return label === href ? el("code", null, href) : inline(el("span"), label);
  const a = label === href ? el("a", null, href) : inline(el("a"), label);
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  return a;
}
