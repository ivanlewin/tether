// Tether web app: Claude Code sessions in the browser. See DESIGN.md, "Web app".
import { markdown } from "/web/md.js";

const $ = (id) => document.getElementById(id);
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
const SVG = {
  branch: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="7" r="2"/><path d="M6 7v10M18 9c0 5-8 3-12 8"/></svg>',
  folder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2.5h8.5A1.5 1.5 0 0 1 21 9v9.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5Z"/></svg>',
  chev: '<svg class="chev" viewBox="0 0 10 10"><path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
};

function ago(ts) {
  if (!ts) return "";
  const m = Math.round((Date.now() - Date.parse(ts)) / 60000);
  return m < 1 ? "now" : m < 60 ? `${m}m` : m < 2880 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
}
const home = (p) => (p || "").replace(/^\/Users\/[^/]+/, "~");

// --- sidebar -------------------------------------------------------------------------------------

const SHOWN = 5;
let data = { groups: [], archived: [] };
let live = new Map(); // session id → { status, entrypoint }
let query = "";
const closed = new Set(); // keys of closed groups and subgroups
const expanded = new Set(); // subgroups that show all their sessions
let current = null; // the open session id

async function loadGroups() {
  try {
    const r = await fetch("/groups" + (query ? `?q=${encodeURIComponent(query)}` : ""));
    data = await r.json();
  } catch {
    $("groups").replaceChildren(el("div", "side-note", "The Tether daemon does not answer."));
    return;
  }
  renderGroups();
}

async function loadLive() {
  try {
    const j = await (await fetch("/live")).json();
    const next = new Map(j.live.map((p) => [p.session_id, p]));
    const changed = JSON.stringify([...next]) !== JSON.stringify([...live]);
    live = next;
    if (changed) renderGroups();
  } catch {}
}

function renderGroups() {
  const nav = $("groups");
  const out = [];
  const searching = !!query;
  for (const g of data.groups) {
    const gkey = "g:" + g.repo_root;
    const box = el("div", "group" + (closed.has(gkey) && !searching ? " closed" : ""));
    const head = el("div", "ghead");
    head.innerHTML = SVG.chev;
    head.append(el("span", null, g.name), el("span", "n", String(g.count)));
    head.onclick = () => toggle(gkey);
    const subs = el("div", "subs");
    g.subgroups.forEach((s, i) => {
      const skey = "s:" + s.key;
      const hasCurrent = s.sessions.some((x) => x.id === current);
      // Open by default: the newest checkout of the repo, the one with the open session, and all
      // of them while searching. A click wins over the default.
      const isOpen = searching || (closed.has(skey) ? false : closed.has("o:" + skey) || i === 0 || hasCurrent);
      const sb = el("div", "sub" + (isOpen ? "" : " closed"));
      const sh = el("div", "shead" + (s.exists ? "" : " gone"));
      sh.innerHTML = SVG.chev + (s.kind === "branch" ? SVG.branch : SVG.folder);
      sh.append(el("span", "name", s.name), el("span", "n", `${s.sessions.length} · ${ago(s.updated_at)}`));
      sh.onclick = () => {
        if (isOpen) { closed.add(skey); closed.delete("o:" + skey); } else { closed.delete(skey); closed.add("o:" + skey); }
        renderGroups();
      };
      const items = el("div", "items");
      const all = expanded.has(skey) || searching ? s.sessions : s.sessions.slice(0, SHOWN);
      for (const x of all) items.appendChild(sessionRow(x));
      if (all.length < s.sessions.length) {
        const more = el("button", "more", `Show ${s.sessions.length - all.length} more`);
        more.onclick = () => { expanded.add(skey); renderGroups(); };
        items.appendChild(more);
      }
      sb.append(sh, items);
      subs.appendChild(sb);
    });
    box.append(head, subs);
    out.push(box);
  }
  if (!out.length) out.push(el("div", "side-note", query ? "No session matches." : "No sessions."));
  nav.replaceChildren(...out);
}

function sessionRow(x) {
  const a = el("a", "sess");
  a.href = `/?session=${x.id}`;
  a.setAttribute("aria-current", String(x.id === current));
  const l = live.get(x.id);
  if (l) a.appendChild(el("span", "dot " + (l.status || "")));
  a.append(el("span", "t", x.title), el("span", "ago", ago(x.updated_at)));
  a.title = x.title;
  a.onclick = (e) => {
    if (e.metaKey || e.ctrlKey) return;
    e.preventDefault();
    open(x.id, true);
    document.body.classList.remove("side-open");
  };
  return a;
}

function toggle(key) {
  if (closed.has(key)) closed.delete(key);
  else closed.add(key);
  renderGroups();
}

let qTimer;
$("q").addEventListener("input", (e) => {
  clearTimeout(qTimer);
  qTimer = setTimeout(() => { query = e.target.value.trim(); loadGroups(); }, 200);
});
$("openSide").onclick = () => document.body.classList.add("side-open");
$("closeSide").onclick = () => document.body.classList.remove("side-open");

// --- conversation --------------------------------------------------------------------------------

const conv = $("conv"), scroller = $("scroller");
const nodes = new Map(); // item id → element
let es = null, firstId = null, more = false;

function open(id, push) {
  if (push) history.pushState(null, "", `/?session=${id}`);
  current = id;
  renderGroups();
  es?.close();
  nodes.clear();
  firstId = null;
  conv.replaceChildren();
  $("composer").hidden = false;
  $("title").textContent = "Loading…";
  $("where").textContent = "";
  $("act").hidden = true;
  es = new EventSource(`/sessions/${id}/live`);
  es.addEventListener("reset", (m) => reset(JSON.parse(m.data)));
  es.addEventListener("items", (m) => upsert(JSON.parse(m.data).items));
  es.addEventListener("activity", (m) => setActivity(JSON.parse(m.data)));
  es.onerror = () => { if (es.readyState === EventSource.CLOSED) $("where").textContent = "The live connection closed."; };
}

function header(s) {
  $("title").textContent = s.title;
  document.title = `${s.title} · Tether`;
  const branch = s.git_branch && !(s.cwd || "").endsWith("/" + s.git_branch) ? s.git_branch : null;
  $("where").textContent = [home(s.cwd), branch].filter(Boolean).join(" · ");
}

function setActivity(a) {
  const p = $("act");
  p.hidden = false;
  p.className = "pill " + (a?.status || "");
  const where = { "claude-vscode": "VS Code", cli: "a terminal", "sdk-ts": "Tether", "sdk-py": "an SDK app" }[a?.entrypoint] || "Claude Code";
  p.textContent = !a ? "Not running" : a.status === "busy" ? `Working in ${where}` : a.status === "waiting" ? `Waiting for you in ${where}` : `Open in ${where}`;
}

function reset(d) {
  header(d.session);
  nodes.clear();
  conv.replaceChildren();
  more = d.more;
  firstId = d.items[0]?.id ?? null;
  if (more) conv.appendChild(olderButton());
  for (const it of d.items) conv.appendChild(render(it));
  scroller.scrollTop = scroller.scrollHeight;
}

function olderButton() {
  const b = el("button", "btn older", "Show earlier messages");
  b.onclick = async () => {
    b.disabled = true;
    const r = await fetch(`/sessions/${current}/transcript?before=${encodeURIComponent(firstId)}`);
    const d = await r.json();
    const h = scroller.scrollHeight;
    const frag = document.createDocumentFragment();
    if (d.more) frag.appendChild(olderButton());
    for (const it of d.items) if (!nodes.has(it.id)) frag.appendChild(render(it));
    b.replaceWith(frag);
    firstId = d.items[0]?.id ?? firstId;
    scroller.scrollTop += scroller.scrollHeight - h;
  };
  return b;
}

function upsert(items) {
  const stick = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
  for (const it of items) {
    const old = nodes.get(it.id);
    const node = render(it);
    if (old) {
      if (old.tagName === "DETAILS" && old.open) { node.open = true; fill(node, it); }
      old.replaceWith(node);
    } else conv.appendChild(node);
  }
  if (stick) scroller.scrollTop = scroller.scrollHeight;
}

function render(it) {
  const n = build(it);
  n.dataset.id = it.id;
  nodes.set(it.id, n);
  return n;
}

function build(it) {
  switch (it.kind) {
    case "user": {
      const d = el("div", "msg-user", it.text);
      if (it.images) d.appendChild(el("div", "img", `${it.images} image${it.images > 1 ? "s" : ""}`));
      return d;
    }
    case "command":
      return el("div", "cmd", `${it.name}${it.args ? " " + it.args : ""}`);
    case "assistant": {
      const d = el("div", "msg-assistant");
      d.appendChild(markdown(it.text));
      return d;
    }
    case "notice": {
      const d = el("div", "notice" + (it.level === "error" ? " error" : ""));
      if (!it.detail) { d.textContent = it.text; return d; }
      const det = el("details");
      det.appendChild(el("summary", null, it.text));
      det.addEventListener("toggle", () => {
        if (det.open && det.childElementCount === 1) {
          const box = el("div", "detail");
          box.appendChild(it.text === "Command output" ? el("pre", "code", it.detail) : markdown(it.detail));
          det.appendChild(box);
        }
      });
      d.appendChild(det);
      return d;
    }
    case "thinking":
    case "tool": {
      const det = el("details", "row " + it.kind + (it.kind === "tool" ? (!it.result ? " pending" : it.result.error ? " err" : "") : ""));
      const sum = el("summary");
      if (it.kind === "thinking") sum.append(el("span", "what", "Thinking"));
      else sum.append(el("span", "mark"), el("span", "name", toolName(it.name)), el("span", "what", toolLine(it)));
      det.appendChild(sum);
      det.addEventListener("toggle", () => { if (det.open) fill(det, it); });
      return det;
    }
  }
  return el("div");
}

// The details of a tool call or a thought, built when it is opened.
function fill(det, it) {
  if (det.querySelector(".body")) return;
  const body = el("div", "body");
  if (it.kind === "thinking") body.appendChild(el("div", "think", it.text));
  else {
    body.append(...toolInput(it));
    const r = it.result;
    if (r) {
      body.appendChild(el("div", "label", r.error ? "Error" : "Result"));
      if (r.text) body.appendChild(el("pre", null, r.text));
      if (r.images) body.appendChild(el("div", "cut", `${r.images} image${r.images > 1 ? "s" : ""}`));
      if (!r.text && !r.images) body.appendChild(el("div", "cut", "(no output)"));
      if (r.truncated) body.appendChild(el("div", "cut", "The result is cut here."));
    } else body.appendChild(el("div", "cut", "Running…"));
  }
  det.appendChild(body);
}

function toolName(name) {
  if (name.startsWith("mcp__")) {
    const [, server, tool] = name.split("__");
    return `${server.replace(/^(claude_ai_|plugin_[^_]+_)/, "")} · ${tool}`;
  }
  return name;
}

function toolLine(it) {
  const i = it.input || {};
  const s = (k) => (typeof i[k] === "string" ? i[k] : "");
  switch (it.name) {
    case "Bash": return s("description") || s("command");
    case "Read": case "Write": case "Edit": case "MultiEdit": case "NotebookEdit": return home(s("file_path") || s("notebook_path"));
    case "Grep": return `${s("pattern")}${s("path") ? "  in " + home(s("path")) : ""}`;
    case "Glob": return s("pattern");
    case "WebFetch": return s("url");
    case "WebSearch": return s("query");
    case "Agent": case "Task": return s("description");
    case "Skill": return s("skill");
    case "TodoWrite": return "Update the task list";
    case "AskUserQuestion": return (i.questions || []).map((q) => q.question).join(" · ");
    default: return it.summary.replace(/`/g, "");
  }
}

function toolInput(it) {
  const i = it.input || {};
  const out = [];
  const code = (text) => el("pre", null, text);
  switch (it.name) {
    case "Bash":
      out.push(code("$ " + (i.command ?? "")));
      break;
    case "Edit":
      out.push(diff(i.file_path, [{ old_string: i.old_string, new_string: i.new_string }]));
      break;
    case "MultiEdit":
      out.push(diff(i.file_path, i.edits || []));
      break;
    case "Write": {
      const lines = String(i.content ?? "").split("\n");
      out.push(el("div", "label", home(i.file_path)), code(lines.slice(0, 200).join("\n")));
      if (lines.length > 200) out.push(el("div", "cut", `${lines.length - 200} more lines`));
      break;
    }
    case "Read":
      out.push(el("div", "label", home(i.file_path) + (i.offset ? `  from line ${i.offset}` : "") + (i.limit ? `, ${i.limit} lines` : "")));
      break;
    case "TodoWrite": {
      const ul = el("ul", "md");
      for (const t of i.todos || []) ul.appendChild(el("li", null, `${t.status === "completed" ? "✓" : t.status === "in_progress" ? "→" : "·"} ${t.content}`));
      out.push(ul);
      break;
    }
    default:
      out.push(code(JSON.stringify(i, null, 2)));
  }
  return out;
}

function diff(file, edits) {
  const box = el("div", "diff");
  box.appendChild(el("div", "file", home(file)));
  for (const e of edits) {
    // Lines that stay the same at the start and the end are context, not changes.
    const a = String(e.old_string ?? "").split("\n"), b = String(e.new_string ?? "").split("\n");
    let head = 0, tail = 0;
    while (head < a.length && head < b.length && a[head] === b[head]) head++;
    while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
    for (const l of a.slice(0, head)) box.appendChild(el("div", null, "  " + l));
    for (const l of a.slice(head, a.length - tail)) box.appendChild(el("div", "d", "- " + l));
    for (const l of b.slice(head, b.length - tail)) box.appendChild(el("div", "a", "+ " + l));
    for (const l of a.slice(a.length - tail)) box.appendChild(el("div", null, "  " + l));
  }
  return box;
}

// --- start ---------------------------------------------------------------------------------------

function fromUrl() {
  const id = new URLSearchParams(location.search).get("session");
  if (id && id !== current) open(id, false);
}
window.addEventListener("popstate", fromUrl);
await loadGroups();
fromUrl();
setInterval(loadLive, 3000);
setInterval(() => { if (!document.hidden && document.activeElement !== $("q")) loadGroups(); }, 20000);
loadLive();
