// Tether web app: Claude Code sessions in the browser. See DESIGN.md, "Web app".
import { createModelPicker } from "/web/model-picker.js";
import { readApiResponse } from "/web/api.js";
import { markdown, codeBlock, copyText } from "/web/md.js";
import { richText, tidyPaste } from "/web/editor.js";
import { startVoice, stopVoice, voiceOn, voiceSession, toggleMute, chosenVoice, chooseVoice, prepareVoice, shareScreen, canShareScreen, askScreen } from "/web/voice.js";

const $ = (id) => document.getElementById(id);
// Inside the VS Code tab (packages/vscode/src/app.ts). The page does not reload when it moves
// between sessions, so the value from the first URL holds.
const EMBED = new URLSearchParams(location.search).get("embed");
// The folder of the VS Code window that shows the tab (for "New session").
const WORKSPACE = new URLSearchParams(location.search).get("workspace");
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

// A checkout's list shows the conversations with activity in the last 7 days (and the open and the
// running ones); the older ones are under "Show N older".
const RECENT_MS = 7 * 24 * 60 * 60 * 1000;
const recentSession = (x) => Date.now() - Date.parse(x.updated_at) <= RECENT_MS || x.id === current || live.has(x.id);
let data = { groups: [], archived: [] };
let live = new Map(); // session id → { status, entrypoint }
let dict = null; // the dictation that records or transcribes now (see "dictation")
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
  paintHeaderPr();
}

// --- list actions (in the VS Code tab) ------------------------------------------------------------
// The same actions as the VS Code sidebar: on a session Rename, Move and Archive on hover, and the
// rest in its "…" menu (also on a right click); on a group or a checkout, its "…" menu. The page asks
// the extension, which runs the sidebar's own command (its dialogs, its confirmations) and then says
// "changed" so that the list loads again.

const ICON = {
  rename: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
  move: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M10 13h6M13 10l3 3-3 3"/>',
  archive: '<rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8M10 12h4"/>',
  unarchive: '<rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8M12 17v-6M9.5 13.5 12 11l2.5 2.5"/>',
  more: '<circle cx="5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="19" cy="12" r="1.3"/>',
};

// The list's actions. In the VS Code tab the extension runs them (its dialogs and commands); in a
// browser the page runs them itself, with the daemon's routes and its own dialogs.
function listAct(name, extra) {
  if (EMBED === "vscode") return parent.postMessage({ type: "act", act: name, ...extra }, "*");
  pageAct(name, extra).catch((e) => listToast(e.message || String(e)));
}

async function postJson(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "x-tether": "1", "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.message || `The daemon returned ${r.status}.`);
  return j;
}

// The home folder, from the paths the list knows ("~" in a typed path).
const homeDir = () => (data?.groups ?? []).map((g) => g.repo_root.match(/^\/Users\/[^/]+/)?.[0]).find(Boolean) || "~";
const plural = (n, one) => `${n} ${one}${n === 1 ? "" : "s"}`;

// The sessions of a project (groupKey) or a folder (subKey), as the list shows them.
function membersOf({ groupKey, subKey }) {
  for (const g of data?.groups ?? []) {
    if (groupKey && g.repo_root === groupKey) return g.subgroups.flatMap((s) => s.sessions);
    for (const s of g.subgroups) if (subKey && s.key === subKey) return s.sessions;
  }
  return [];
}

// One action per session; the daemon refuses a running session, and the others go ahead.
// failVerb: the toast when none could be done, so that a refusal never starts with "Moved".
async function eachSession(list, act, verb, failVerb) {
  const failed = [];
  for (const x of list) {
    try { await act(x); } catch (e) { failed.push(`“${x.title}”: ${e.message}`); }
  }
  await loadGroups();
  const done = list.length - failed.length;
  if (!done && failed.length) return listToast(`${failVerb} ${failed.slice(0, 2).join(" ")}`);
  listToast(failed.length ? `${verb} ${plural(done, "session")}; ${failed.length} could not be: ${failed.slice(0, 2).join(" ")}` : `${verb} ${plural(done, "session")}.`);
}

async function archiveIds(ids, archived) {
  await postJson("/archive", { ids, archived });
  await loadGroups();
  listToast(`${archived ? "Archived" : "Unarchived"} ${plural(ids.length, "session")}.`, "Undo", async () => {
    await postJson("/archive", { ids, archived: !archived }).catch((e) => listToast(e.message));
    loadGroups();
  });
}

async function pageAct(name, extra) {
  const x = extra.session;
  const list = x ? [x] : membersOf(extra);
  const what = list.length === 1 ? `“${list[0].title}”` : plural(list.length, "session");
  switch (name) {
    case "copyId":
      // The Tether id: "tether_" + the agent's own id (daemon src/ids.ts).
      await navigator.clipboard.writeText(`tether_${x.id}`);
      return listToast("Session id copied.");
    case "openInClaude":
      // The Claude Code extension's own link: VS Code opens the session in its panel.
      location.href = `vscode://anthropic.claude-code/open?session=${encodeURIComponent(x.id)}`;
      return;
    case "rename": {
      const title = await pageDialog({ title: "Rename session", text: "Claude Code shows this name too.", input: x.title, ok: "Rename" });
      if (title == null || !title.trim() || title.trim() === x.title) return;
      await postJson(`/sessions/${x.id}/rename`, { title: title.trim() });
      await loadGroups();
      if (x.id === current) open(x.id, false);
      return;
    }
    case "archive":
    case "unarchive":
      return archiveIds([x.id], name === "archive");
    case "archiveAll":
      if (list.length) return archiveIds(list.map((s) => s.id), true);
      return;
    case "move":
    case "moveAll": {
      if (!list.length) return;
      const from = new Set(list.map((s) => s.cwd));
      const folders = [...new Set([...newFolders().map((f) => f.path), ...(data?.groups ?? []).filter((g) => g.exists !== false).map((g) => g.repo_root)])].filter((f) => !(from.size === 1 && from.has(f)));
      const target = await pageDialog({
        title: `Move ${what}`,
        text: list.length === 1 && x?.cwd ? `It is in ${home(x.cwd)}. Move it to:` : "Move them to:",
        choices: folders.map((f) => ({ label: f.split("/").pop(), sub: home(f), value: f })),
        input: "",
        placeholder: "Or type a folder path",
        ok: "Move",
      });
      if (!target?.trim()) return;
      const cwd = target.trim().replace(/^~(?=\/|$)/, homeDir());
      return eachSession(list, (s) => postJson(`/sessions/${s.id}/move`, { cwd }), `Moved to ${home(cwd)}:`, `Could not move to ${home(cwd)}:`);
    }
    case "trash":
    case "trashAll": {
      if (!list.length) return;
      const ok = await pageDialog({ title: `Move ${what} to the Trash?`, text: "The transcript files go to the macOS Trash, and Claude Code no longer lists them. You can restore them from the Trash.", ok: "Move to Trash", danger: true });
      if (!ok) return;
      return eachSession(list, (s) => postJson(`/sessions/${s.id}/trash`), "Moved to the Trash:", "Could not move to the Trash:");
    }
  }
}

// A small dialog in the page: a confirmation (resolves true), a text input (resolves the text), or
// a list of choices with an optional input (resolves the choice). Escape or Cancel resolves null.
function pageDialog({ title, text, input, placeholder, choices, ok = "OK", danger = false }) {
  return new Promise((resolve) => {
    const d = el("dialog", "dlg");
    const form = el("form");
    form.method = "dialog";
    form.appendChild(el("h3", null, title));
    if (text) form.appendChild(el("p", null, text));
    let field = null;
    if (choices?.length) {
      const box = el("div", "dlg-choices");
      for (const c of choices) {
        const b = el("button", null);
        b.type = "button";
        b.append(el("span", null, c.label), el("span", "p", c.sub || ""));
        b.onclick = () => done(c.value);
        box.appendChild(b);
      }
      form.appendChild(box);
    }
    if (input != null) {
      field = el("input");
      field.type = "text";
      field.value = input;
      field.placeholder = placeholder || "";
      field.spellcheck = false;
      form.appendChild(field);
    }
    const acts = el("div", "dlg-acts");
    const cancel = el("button", "qbtn", "Cancel");
    cancel.type = "button";
    cancel.onclick = () => done(null);
    const go = el("button", "qbtn strong" + (danger ? " danger" : ""), ok);
    go.type = "submit";
    acts.append(cancel, go);
    form.appendChild(acts);
    form.onsubmit = (e) => { e.preventDefault(); done(field ? field.value : true); };
    d.appendChild(form);
    let settled = false;
    function done(v) {
      if (settled) return;
      settled = true;
      d.close();
      d.remove();
      resolve(v);
    }
    d.addEventListener("cancel", (e) => { e.preventDefault(); done(null); });
    d.addEventListener("click", (e) => { if (e.target === d) done(null); });
    document.body.appendChild(d);
    d.showModal();
    if (field) { field.focus(); field.select(); } else go.focus();
  });
}
if (EMBED === "vscode") addEventListener("message", (e) => { if (e.source === parent && e.data?.type === "changed") loadGroups(); });

function iconButton(kind, label, onclick) {
  const b = el("button", "ract");
  b.type = "button";
  b.title = label;
  b.setAttribute("aria-label", label);
  b.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICON[kind]}</svg>`;
  b.onclick = (e) => { e.preventDefault(); e.stopPropagation(); onclick(e); };
  return b;
}

const sessionOf = (x) => ({ agent: x.agent, id: x.id, title: x.title, cwd: x.cwd ?? null, repo_root: x.repo_root ?? null, git_branch: x.git_branch ?? null, updated_at: x.updated_at ?? null });

function sessionItems(x) {
  const s = { session: sessionOf(x) };
  return [
    ...(x.agent === "codex" ? [] : [{ label: "Open in Claude Code", run: () => listAct("openInClaude", s) },
    ...(EMBED === "vscode" ? [{ label: "Open in Claude Code, new window", run: () => listAct("openInNewWindow", s) }] : [])]),
    null,
    ...(x.agent === "codex" ? [] : [{ label: "Rename…", run: () => listAct("rename", s) },
    { label: "Move to another folder…", run: () => listAct("move", s) }]),
    x.archived ? { label: "Unarchive", run: () => listAct("unarchive", s) } : { label: "Archive", run: () => listAct("archive", s) },
    { label: "Copy session id", run: () => listAct("copyId", s) },
    ...(x.cwd && EMBED === "vscode" ? [{ label: "Open a terminal in its folder", run: () => listAct("terminal", { path: x.cwd }) }] : []),
    null,
    ...(x.agent === "codex" ? [] : [{ label: "Move to Trash…", danger: true, run: () => listAct("trash", s) }]),
  ];
}

function sessionActs(a, x) {
  const s = { session: sessionOf(x) };
  const box = el("span", "racts");
  box.append(
    ...(x.agent === "codex" ? [] : [iconButton("rename", "Rename", () => listAct("rename", s)),
    iconButton("move", "Move to another folder", () => listAct("move", s))]),
    x.archived ? iconButton("unarchive", "Unarchive", () => listAct("unarchive", s)) : iconButton("archive", "Archive", () => listAct("archive", s)),
    iconButton("more", "More actions", (e) => popMenu(sessionItems(x), e.currentTarget)),
  );
  a.appendChild(box);
  a.addEventListener("contextmenu", (e) => { e.preventDefault(); popMenu(sessionItems(x), null, e.clientX, e.clientY); });
}

function groupMenu(head, g) {
  const scope = g.groupKey ? { groupKey: g.groupKey } : { subKey: g.subKey };
  const items = () => [
    ...(g.deleted ? [] : [{ label: "New session here", run: () => { newSession(g.path, true); document.body.classList.remove("side-open"); } },
      ...(EMBED === "vscode" ? [{ label: "Open a terminal here", run: () => listAct("terminal", { path: g.path }) }] : []), null]),
    { label: "Archive all sessions", run: () => listAct("archiveAll", scope) },
    { label: "Move all sessions to…", run: () => listAct("moveAll", scope) },
    null,
    { label: "Move all sessions to Trash…", danger: true, run: () => listAct("trashAll", scope) },
  ];
  const more = iconButton("more", "More actions", (e) => popMenu(items(), e.currentTarget));
  more.classList.add("hmore");
  head.insertBefore(more, head.querySelector(".n"));
  head.addEventListener("contextmenu", (e) => { e.preventDefault(); popMenu(items(), null, e.clientX, e.clientY); });
}

// --- pull requests (the daemon's prs.ts) ------------------------------------------------------------
// A checkout's pull request: a chip on its folder row and in the header of its open session. Its
// menu has the link and two choices that stay: merge when ready, and auto-archive on merge or close.

const PR_STATE = { open: "Open", draft: "Draft", merged: "Merged", closed: "Closed" };
const PR_CHECKS = { pending: "checks run", passing: "checks passed", failing: "checks failed", none: "" };

function prLabel(pr) {
  if (pr.state !== "open" && pr.state !== "draft") return PR_STATE[pr.state];
  if (pr.merge_when_ready) return pr.checks === "failing" ? "Checks failed" : "Merges when ready";
  return pr.checks === "none" ? PR_STATE[pr.state] : PR_CHECKS[pr.checks][0].toUpperCase() + PR_CHECKS[pr.checks].slice(1);
}

function prChip(pr) {
  const b = el("button", `prchip ${pr.state} ${pr.state === "open" || pr.state === "draft" ? pr.checks : ""}${pr.merge_when_ready ? " auto" : ""}`);
  b.type = "button";
  b.append(el("span", "num", `#${pr.number}`), el("span", "lbl", prLabel(pr)));
  b.title = `${pr.title}\n${pr.head} → ${pr.base}` + (pr.failing.length ? `\nFailed: ${pr.failing.join(", ")}` : "") + (pr.note ? `\n${pr.note}` : "");
  b.setAttribute("aria-label", `Pull request ${pr.number}: ${prLabel(pr)}. Open its menu.`);
  b.setAttribute("aria-haspopup", "menu");
  b.onclick = (e) => { e.preventDefault(); e.stopPropagation(); popMenu(prItems(pr), e.currentTarget); };
  return b;
}

function openUrl(url) {
  if (EMBED === "vscode") parent.postMessage({ type: "open", url }, "*");
  else window.open(url, "_blank", "noopener");
}

function prItems(pr) {
  const open = pr.state === "open" || pr.state === "draft";
  return [
    { label: "Open on GitHub", run: () => openUrl(pr.url) },
    { label: "Copy link", run: async () => { await copyText(pr.url); listToast("Link copied."); } },
    null,
    { label: "Merge when ready", checked: pr.merge_when_ready, disabled: !open, why: "The pull request is not open.", run: () => prToggle(pr, "merge_when_ready") },
    { label: "Auto-archive on merge or close", checked: pr.auto_archive, disabled: !pr.auto_archive_allowed, why: `${pr.head} is a long-lived branch: its sessions are not done when this pull request merges.`, run: () => prToggle(pr, "auto_archive") },
    ...(pr.note ? [{ note: pr.note }] : []),
    ...(!pr.auto_archive_allowed ? [{ note: `A release from ${pr.head}: auto-archive does not apply.` }] : []),
  ];
}

async function prToggle(pr, key) {
  const on = !pr[key];
  if (key === "merge_when_ready" && on && pr.release) {
    const ok = await pageDialog({ title: `Merge #${pr.number} when it is ready?`, text: `This pull request merges ${pr.head} into ${pr.base}. Tether merges it when the checks pass, with nobody to look at it then.`, ok: "Merge when ready" });
    if (!ok) return;
  }
  try {
    await postJson("/prs/options", { repo_root: pr.repo_root, number: pr.number, [key]: on });
    await loadGroups();
    listToast(key === "merge_when_ready"
      ? (on ? `Tether merges #${pr.number} when its checks pass.` : `Tether does not merge #${pr.number}.`)
      : (on ? `Sessions of #${pr.number} go to Archived when it merges or closes.` : `Sessions of #${pr.number} stay when it merges or closes.`));
  } catch (e) {
    listToast(e.message);
  }
}

// The pull request of the open session's checkout, from the list.
function prOfSession(id) {
  for (const g of data?.groups ?? []) for (const s of g.subgroups) if (s.pr && s.sessions.some((x) => x.id === id)) return s.pr;
  return null;
}

function paintHeaderPr() {
  const box = $("prBox");
  const pr = current ? prOfSession(current) : null;
  box.hidden = !pr;
  box.replaceChildren(...(pr ? [prChip(pr)] : []));
}

// The archived sessions, apart and closed at first, as in the sidebar.
function archivedSection(list, searching) {
  const key = "archived";
  const isClosed = !searching && !closed.has("o:" + key);
  const box = el("div", "group archived" + (isClosed ? " closed" : ""));
  const head = el("div", "ghead");
  head.innerHTML = SVG.chev;
  head.append(el("span", null, "Archived"), el("span", "n", String(list.length)));
  head.onclick = () => { if (closed.has("o:" + key)) closed.delete("o:" + key); else closed.add("o:" + key); renderGroups(); };
  const items = el("div", "items");
  for (const x of [...list].sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || ""))) items.appendChild(sessionRow({ ...x, archived: true }));
  const subs = el("div", "subs");
  subs.appendChild(items);
  box.append(head, subs);
  return box;
}

let popEl = null;
function popMenu(items, anchor, x, y) {
  popEl?.remove();
  const m = el("div", "pop");
  m.setAttribute("role", "menu");
  for (const it of items) {
    if (!it) { m.appendChild(el("div", "sep")); continue; }
    if (it.note) { m.appendChild(el("div", "pnote", it.note)); continue; }
    const b = el("button", it.danger ? "danger" : null);
    b.type = "button";
    if ("checked" in it) {
      // A choice that stays: a check box, as in Claude's pull request menu.
      b.classList.add("check");
      b.setAttribute("role", "menuitemcheckbox");
      b.setAttribute("aria-checked", String(!!it.checked));
      b.append(el("span", "cbox" + (it.checked ? " on" : "")), el("span", null, it.label));
      b.querySelector(".cbox").innerHTML = it.checked ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 5 5 9-10"/></svg>' : "";
    } else {
      b.textContent = it.label;
      b.setAttribute("role", "menuitem");
    }
    if (it.disabled) { b.disabled = true; b.title = it.why || ""; }
    b.onclick = (e) => { e.stopPropagation(); closePop(); it.run(); };
    m.appendChild(b);
  }
  document.body.appendChild(m);
  const r = anchor ? anchor.getBoundingClientRect() : { left: x, right: x, bottom: y, top: y };
  const w = m.offsetWidth, h = m.offsetHeight;
  m.style.left = Math.max(8, Math.min(innerWidth - w - 8, anchor ? r.right - w : r.left)) + "px";
  m.style.top = (r.bottom + h + 8 > innerHeight ? Math.max(8, r.top - h - 4) : r.bottom + 4) + "px";
  popEl = m;
  m.querySelector("button")?.focus();
}
function closePop() { popEl?.remove(); popEl = null; }
document.addEventListener("click", (e) => { if (popEl && !popEl.contains(e.target)) closePop(); });
document.addEventListener("keydown", (e) => {
  if (!popEl) return;
  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closePop(); }
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const bs = [...popEl.querySelectorAll("button:not(:disabled)")];
    const i = bs.indexOf(document.activeElement);
    bs[(i + (e.key === "ArrowDown" ? 1 : -1) + bs.length) % bs.length]?.focus();
  }
}, true);
window.addEventListener("blur", closePop);
$("groups").addEventListener("scroll", closePop, { passive: true });

async function loadLive() {
  try {
    const j = await (await fetch("/live")).json();
    const next = new Map(j.live.map((p) => [p.session_id, p]));
    const changed = JSON.stringify([...next]) !== JSON.stringify([...live]);
    live = next;
    if (changed) renderGroups();
  } catch {}
}

// Refresh (the button at the top of the list): the daemon scans every session file again, then the
// list and the running sessions load again. The icon turns while it works.
const refreshBtn = $("refresh");
refreshBtn.onclick = async () => {
  if (refreshBtn.classList.contains("busy")) return;
  refreshBtn.classList.add("busy");
  try {
    const r = await fetch("/reindex", { method: "POST", headers: { "x-tether": "1" } });
    if (!r.ok) await readApiResponse(r, "Could not refresh the sessions");
    await Promise.all([loadGroups(), loadLive()]);
  } catch (e) {
    setStatus(e?.message || String(e), true);
  } finally {
    refreshBtn.classList.remove("busy");
  }
};

// Sort and filter (the button at the top of the list), kept in this browser. Folders that no
// longer exist (merged worktrees) are hidden unless the person shows them, or searches.
// In the VS Code tab, the list follows the VS Code sidebar (the extension sends its settings): the
// window's folders first, then the sidebar's order (recent, name, or the person's own drag order),
// deleted folders last; a change here changes the sidebar too.
let showDeleted = false, sortBy = "recent";
// "Show only": the states of the conversations to list (busy, waiting, idle); empty, all of them.
let statusFilter = new Set();
let pins = []; // the checkouts of the VS Code window's folders: { repo_root, worktree, branch }
let customOrder = []; // repo roots, in the order the person dragged them in the sidebar
try {
  showDeleted = localStorage.getItem("tether.showDeleted") === "1";
  sortBy = localStorage.getItem("tether.sort") === "name" ? "name" : "recent";
  const st = JSON.parse(localStorage.getItem("tether.status") || "[]");
  if (Array.isArray(st)) statusFilter = new Set(st.filter((x) => ["busy", "waiting", "idle"].includes(x)));
} catch {}
function keep(k, v) { try { localStorage.setItem(k, v); } catch {} }
if (EMBED === "vscode") {
  document.querySelector("[data-sort=custom]").hidden = false;
  addEventListener("message", (e) => {
    const m = e.data;
    if (e.source !== parent || m?.type !== "sidebar") return;
    if (["recent", "name", "custom"].includes(m.sort)) sortBy = m.sort;
    customOrder = Array.isArray(m.order) ? m.order : [];
    showDeleted = m.showDeleted === true;
    if (Array.isArray(m.current)) pins = m.current;
    if (data) renderGroups();
    if (!$("filterMenu").hidden) menu(true);
  });
  parent.postMessage({ type: "ready" }, "*");
}
// Until the extension answers (or outside VS Code with ?workspace=): the given folder is pinned.
if (WORKSPACE) {
  fetch(`/resolve?cwd=${encodeURIComponent(WORKSPACE)}`).then((r) => r.json()).then((c) => {
    if (!pins.length && c?.repo_root) { pins = [c]; if (data) renderGroups(); }
  }).catch(() => {});
}

function orderGroups(groups, searching) {
  const isPin = (g) => pins.some((c) => c.repo_root === g.repo_root);
  const pinned = groups.filter(isPin);
  const rest = groups.filter((g) => !isPin(g));
  if (!searching) {
    if (sortBy === "name") rest.sort((a, b) => a.name.localeCompare(b.name));
    else if (sortBy === "custom") {
      // Groups not placed yet (a new repo) go first, as in the sidebar.
      const rank = new Map(customOrder.map((r, i) => [r, i]));
      rest.sort((a, b) => (rank.get(a.repo_root) ?? -1) - (rank.get(b.repo_root) ?? -1));
    }
  }
  return [...pinned, ...rest.filter((g) => g.exists !== false), ...rest.filter((g) => g.exists === false)];
}

function isPinnedSub(g, s) {
  return pins.some((c) => c.repo_root === g.repo_root && (s.kind === "branch" ? c.worktree === c.repo_root && s.branch === c.branch : s.path === c.worktree));
}

const filterBtn = $("filter"), filterMenu = $("filterMenu");
function menu(open) {
  filterMenu.hidden = !open;
  filterBtn.setAttribute("aria-expanded", String(open));
  for (const b of filterMenu.querySelectorAll("[data-sort]")) b.setAttribute("aria-checked", String(b.dataset.sort === sortBy));
  filterMenu.querySelector("[data-filter=deleted]").setAttribute("aria-checked", String(showDeleted));
  for (const b of filterMenu.querySelectorAll("[data-status]")) b.setAttribute("aria-checked", String(statusFilter.has(b.dataset.status)));
  paintFilterBtn();
  if (open) filterMenu.querySelector("button").focus();
}
filterBtn.onclick = (e) => { e.stopPropagation(); menu(filterMenu.hidden); };
function paintFilterBtn() {
  filterBtn.classList.toggle("on", statusFilter.size > 0);
  filterBtn.title = statusFilter.size ? "Sort and filter (a filter is on)" : "Sort and filter";
}
paintFilterBtn();
// The state of a conversation for "Show only": null when it is not open anywhere.
function liveState(x) {
  const l = live.get(x.id);
  return l ? l.status || "idle" : null;
}
filterMenu.onclick = (e) => {
  e.stopPropagation();
  const b = e.target.closest("button");
  if (!b) return;
  if (b.dataset.status) {
    const k = b.dataset.status;
    if (!statusFilter.delete(k)) statusFilter.add(k);
    keep("tether.status", JSON.stringify([...statusFilter]));
    menu(true);
    return renderGroups();
  }
  if (b.dataset.sort) sortBy = b.dataset.sort;
  else showDeleted = !showDeleted;
  if (sortBy !== "custom") keep("tether.sort", sortBy);
  keep("tether.showDeleted", showDeleted ? "1" : "0");
  if (EMBED === "vscode") parent.postMessage({ type: "settings", sort: sortBy, showDeleted }, "*");
  menu(true);
  renderGroups();
};
// New session: a menu of folders. The open session's folder first, then the VS Code window's,
// then the folders with the newest sessions.
const newBtn = $("newBtn"), newMenu = $("newMenu");
function newFolders() {
  const out = [];
  const add = (path, name) => { if (path && !out.some((x) => x.path === path)) out.push({ path, name: name || path.split("/").pop() }); };
  const all = data.groups.flatMap((g) => g.subgroups.filter((s) => s.exists).map((s) => ({ ...s, group: g.name })));
  const named = (path) => all.find((s) => s.path === path);
  const here = sess?.cwd || startedIn || newCwd;
  const hereSub = here && all.find((s) => here === s.path || here.startsWith(s.path + "/"));
  if (hereSub) add(hereSub.path, `${hereSub.group} · ${hereSub.name}`);
  if (WORKSPACE) add(WORKSPACE, named(WORKSPACE) ? `${named(WORKSPACE).group} · ${named(WORKSPACE).name}` : null);
  for (const s of all.sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || ""))) {
    if (out.length >= 8) break;
    add(s.path, `${s.group} · ${s.name}`);
  }
  return out;
}
function newMenuOpen(open) {
  newMenu.hidden = !open;
  newBtn.setAttribute("aria-expanded", String(open));
  if (!open) return;
  const items = newFolders().map((f) => {
    const b = el("button");
    b.setAttribute("role", "menuitem");
    b.append(el("span", null, f.name), el("span", "p", home(f.path)));
    b.title = `${f.name}\n${home(f.path)}`; // the full text, when the menu cuts it
    b.onclick = () => { newMenuOpen(false); newSession(f.path, true); document.body.classList.remove("side-open"); };
    return b;
  });
  newMenu.replaceChildren(el("div", "mh", "New session in"), ...(items.length ? items : [el("div", "side-note", "No folders yet.")]));
  newMenu.querySelector("button")?.focus();
}
newBtn.onclick = (e) => { e.stopPropagation(); menu(false); newMenuOpen(newMenu.hidden); };
newMenu.onclick = (e) => e.stopPropagation();
filterBtn.addEventListener("click", () => newMenuOpen(false));

// --- OpenAI spend ----------------------------------------------------------------------------------
// What Tether's own calls with the OpenAI key cost (voice, read aloud, dictation), as the daemon
// counts them (spend.ts). The foot of the sidebar shows this month; a click shows more.
const spendBtn = $("spendBtn"), spendPanel = $("spendPanel");
let spend = null;
const FEATURE_NAMES = { voice: "Voice", read_aloud: "Read aloud", dictation: "Dictation" };
function usd(v) {
  if (!v) return "$0.00";
  if (v < 0.01) return "<$0.01";
  return "$" + v.toFixed(2);
}
function minutes(sec) {
  return sec < 60 ? `${Math.round(sec)} s` : `${Math.round(sec / 60)} min`;
}
async function loadSpend() {
  try {
    const r = await fetch("/spend");
    if (!r.ok) return;
    spend = await r.json();
  } catch { return; }
  const real = spend.openai?.status === "ok" ? spend.openai : null;
  const month = real ? real.periods.find((p) => p.key === "month").usd : spend.periods.find((p) => p.key === "month").total.usd;
  spendBtn.hidden = false;
  spendBtn.title = real ? "What your OpenAI key cost, from OpenAI" : "What Tether counted for your OpenAI key (not OpenAI's bill)";
  spendBtn.replaceChildren(el("span", null, real ? "OpenAI this month" : "OpenAI this month (counted)"), el("span", "amt", usd(month)));
  if (!spendPanel.hidden) paintSpend();
}
function paintSpend() {
  if (!spend) return;
  const row = (label, value, sub) => {
    const r = el("div", "sp-row");
    r.append(el("span", null, label));
    if (sub) r.append(el("span", "sub", sub));
    r.append(el("span", "n", value));
    return r;
  };
  const bars = (days) => {
    const max = Math.max(...days.map((d) => d.usd), 0.0001);
    const b = el("div", "sp-bars");
    for (const d of days) {
      const i = el("i", d.usd > 0 ? "on" : null);
      i.style.height = `${Math.max(2, (d.usd / max) * 40)}px`;
      i.title = `${d.day}: ${usd(d.usd)}`;
      b.append(i);
    }
    return b;
  };
  const link = (text, href) => {
    const a = el("a", null, text);
    a.href = href;
    a.target = "_blank";
    a.rel = "noopener";
    return a;
  };
  const month = spend.periods.find((p) => p.key === "month");
  const byFeature = Object.entries(FEATURE_NAMES).map(([k, name]) => row(name, usd(month.by[k]?.usd ?? 0), month.by[k]?.count ? minutes(month.by[k].seconds) : null));
  const since = spend.since ? new Date(spend.since).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : null;
  const o = spend.openai;
  if (o?.status === "ok") {
    const keys = o.keys ?? [{ ...o.key, usd: 0 }];
    const keyName = (k) => (k.name ? `“${k.name}”` : k.id) + (k.project ? ` (project ${k.project})` : "");
    const note = el("div", "sp-note");
    const whose = keys.length > 1
      ? `for the key ${keyName(o.key)} and ${keys.length - 1} earlier ${keys.length === 2 ? "key" : "keys"}`
      : `for the key ${keyName(o.key)}`;
    note.append(`From OpenAI's costs API, ${whose}. Days are UTC, and today can lag a few hours. Details: `, link("OpenAI's usage page", "https://platform.openai.com/usage"), ".");
    spendPanel.replaceChildren(
      el("h3", null, "OpenAI spend"),
      ...o.periods.map((p) => row(p.label, usd(p.usd))),
      ...(o.lines.length ? [el("div", "sp-h", "This month, by item"), ...o.lines.slice(0, 6).map((l) => row(l.name, usd(l.usd)))] : []),
      ...(keys.length > 1 ? [el("div", "sp-h", "This month, by key"), ...keys.map((k, i) => row(k.name ?? k.id, usd(k.usd), i === 0 ? "now" : k.id))] : []),
      el("div", "sp-h", "Last 30 days"),
      bars(o.days),
      el("div", "sp-h", since ? `Counted by Tether this month (since ${since})` : "Counted by Tether this month"),
      ...byFeature,
      note,
    );
    return;
  }
  const note = el("div", "sp-note");
  note.append(`Counted by Tether ${since ? `since ${since}` : "(nothing yet)"}, at OpenAI's list prices: not OpenAI's bill, and calls before that are not in it. `);
  if (o?.status === "no_admin_key") {
    note.append("For the real cost of the key, make an OpenAI Admin key (", link("Admin keys", "https://platform.openai.com/settings/organization/admin-keys"), ") and run ", el("code", null, "tether set-openai-admin-key"), ". Until then: ", link("OpenAI's usage page", "https://platform.openai.com/usage"), ".");
  } else {
    if (o?.status === "error") note.append(`OpenAI's costs could not be read: ${o.error} `);
    note.append("The exact bill: ", link("OpenAI's usage page", "https://platform.openai.com/usage"), ".");
  }
  spendPanel.replaceChildren(
    el("h3", null, "OpenAI spend (counted)"),
    ...spend.periods.map((p) => row(p.label, usd(p.total.usd))),
    el("div", "sp-h", "This month"),
    ...byFeature,
    el("div", "sp-h", "Last 30 days"),
    bars(spend.days),
    note,
  );
}
function spendOpen(open) {
  spendPanel.hidden = !open;
  spendBtn.setAttribute("aria-expanded", String(open));
  if (open) { paintSpend(); loadSpend(); }
}
spendBtn.onclick = (e) => { e.stopPropagation(); spendOpen(spendPanel.hidden); };
spendPanel.onclick = (e) => e.stopPropagation();
loadSpend();
setInterval(() => { if (!document.hidden) loadSpend(); }, 60_000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) loadSpend(); });

document.addEventListener("click", () => { if (!filterMenu.hidden) menu(false); if (!newMenu.hidden) newMenuOpen(false); if (!spendPanel.hidden) spendOpen(false); });
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!filterMenu.hidden) { menu(false); filterBtn.focus(); }
  if (!newMenu.hidden) { newMenuOpen(false); newBtn.focus(); }
  if (!spendPanel.hidden) { spendOpen(false); spendBtn.focus(); }
});

function renderGroups() {
  const nav = $("groups");
  const out = [];
  const searching = !!query;
  const hide = !searching && !showDeleted;
  // "Show only" works like a search: only the matches, in open folders.
  const filtering = statusFilter.size > 0;
  const shown = (x) => !filtering || statusFilter.has(liveState(x));
  const opened = searching || filtering;
  let hidden = 0;
  const groups = [];
  for (const g1 of data.groups) {
    const g0 = filtering ? { ...g1, subgroups: g1.subgroups.map((s) => ({ ...s, sessions: s.sessions.filter(shown) })).filter((s) => s.sessions.length) } : g1;
    if (filtering && !g0.subgroups.length) continue;
    if (filtering) g0.count = g0.subgroups.reduce((n, s) => n + s.sessions.length, 0);
    if (!hide) { groups.push(g0); continue; }
    const subgroups = g0.exists === false ? [] : g0.subgroups.filter((s) => s.exists);
    hidden += g0.subgroups.length - subgroups.length;
    if (subgroups.length) groups.push({ ...g0, subgroups, count: subgroups.reduce((n, s) => n + s.sessions.length, 0) });
  }
  for (const g0 of orderGroups(groups, searching)) {
    const subsOrdered = [...g0.subgroups.filter((s) => isPinnedSub(g0, s)), ...g0.subgroups.filter((s) => !isPinnedSub(g0, s) && s.exists !== false), ...g0.subgroups.filter((s) => !isPinnedSub(g0, s) && s.exists === false)];
    const g = { ...g0, subgroups: subsOrdered };
    const pinnedGroup = pins.some((c) => c.repo_root === g.repo_root);
    const gkey = "g:" + g.repo_root;
    // A project is closed by default when all its folders are; a click wins over the default.
    const gOpen = opened || (closed.has(gkey) ? false : closed.has("o:" + gkey) || g.subgroups.some((s) => subOpen(s, opened)));
    const box = el("div", "group" + (gOpen ? "" : " closed"));
    const head = el("div", "ghead");
    head.innerHTML = SVG.chev;
    head.append(el("span", null, g.name));
    if (pinnedGroup) head.appendChild(el("span", "badge", "current"));
    head.appendChild(el("span", "n", String(g.count)));
    head.onclick = () => {
      if (gOpen) { closed.add(gkey); closed.delete("o:" + gkey); } else { closed.delete(gkey); closed.add("o:" + gkey); }
      renderGroups();
    };
    groupMenu(head, { groupKey: g.repo_root, path: g.repo_root, deleted: g.exists === false });
    const subs = el("div", "subs");
    g.subgroups.forEach((s) => {
      const skey = "s:" + s.key;
      const pinnedSub = isPinnedSub(g, s);
      const isOpen = subOpen(s, opened);
      const sb = el("div", "sub" + (isOpen ? "" : " closed"));
      const sh = el("div", "shead" + (s.exists ? "" : " gone"));
      sh.innerHTML = SVG.chev + (s.kind === "branch" ? SVG.branch : SVG.folder);
      sh.append(el("span", "name", s.name));
      if (pinnedSub) sh.appendChild(el("span", "badge", "current"));
      if (s.pr) sh.appendChild(prChip(s.pr));
      sh.appendChild(el("span", "n", `${s.sessions.length} · ${ago(s.updated_at)}`));
      if (s.exists && EMBED === "vscode") {
        // A VS Code terminal in this folder (the extension opens it).
        const term = el("button", "add");
        term.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m5 17 5-5-5-5"/><path d="M12 19h7"/></svg>';
        term.title = `Open a terminal in ${home(s.path)}`;
        term.setAttribute("aria-label", term.title);
        term.onclick = (e) => { e.stopPropagation(); listAct("terminal", { path: s.path }); };
        sh.appendChild(term);
      }
      if (s.exists) {
        const add = el("button", "add");
        add.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>';
        add.title = `New session in ${home(s.path)}`;
        add.setAttribute("aria-label", add.title);
        add.onclick = (e) => { e.stopPropagation(); newSession(s.path, true); document.body.classList.remove("side-open"); };
        sh.appendChild(add);
      }
      sh.onclick = () => {
        if (isOpen) { closed.add(skey); closed.delete("o:" + skey); } else { closed.delete(skey); closed.add("o:" + skey); }
        renderGroups();
      };
      const items = el("div", "items");
      const all = expanded.has(skey) || opened ? s.sessions : s.sessions.filter(recentSession);
      for (const x of all) items.appendChild(sessionRow(x));
      const older = s.sessions.length - all.length;
      if (older) {
        const more = el("button", "more", `Show ${older} older`);
        more.title = "Conversations with no activity in the last 7 days";
        more.onclick = () => { expanded.add(skey); renderGroups(); };
        items.appendChild(more);
      } else if (expanded.has(skey) && !searching && !s.sessions.every(recentSession)) {
        const less = el("button", "more", "Show less");
        less.onclick = () => { expanded.delete(skey); renderGroups(); };
        items.appendChild(less);
      }
      groupMenu(sh, { subKey: s.key, path: s.path, deleted: !s.exists });
      sb.append(sh, items);
      subs.appendChild(sb);
    });
    box.append(head, subs);
    out.push(box);
  }
  const archived = (data.archived ?? []).filter(shown);
  if (archived.length) out.push(archivedSection(archived, opened));
  if (!out.length) out.push(el("div", "side-note", query ? "No session matches." : filtering ? "No conversation matches “Show only” in the filter menu." : "No sessions."));
  if (hide && hidden && !out.some((x) => x.classList.contains("group"))) out.push(el("div", "side-note", `${hidden} deleted folder${hidden === 1 ? "" : "s"} hidden.`));
  nav.replaceChildren(...out);
}

function sessionRow(x) {
  const a = el("a", "sess");
  a.href = `/?session=tether_${x.id}`;
  a.setAttribute("aria-current", String(x.id === current));
  const l = live.get(x.id);
  if (l) a.appendChild(el("span", "dot " + (l.status || "")));
  a.append(el("span", "t", x.title), el("span", "ago", ago(x.updated_at)));
  a.title = x.title;
  sessionActs(a, x);
  a.onclick = (e) => {
    if (e.metaKey || e.ctrlKey) return;
    e.preventDefault();
    open(x.id, true);
    document.body.classList.remove("side-open");
  };
  return a;
}

// Folders are closed by default. Open: a folder with a conversation in progress (working, or
// waiting for an answer), the one with the conversation on screen, and all of them while searching.
// A click wins over the default.
function subOpen(s, searching) {
  const skey = "s:" + s.key;
  if (searching) return true;
  if (closed.has(skey)) return false;
  return closed.has("o:" + skey) || s.sessions.some((x) => x.id === current || ["busy", "waiting"].includes(live.get(x.id)?.status));
}

let qTimer;
$("q").addEventListener("input", (e) => {
  clearTimeout(qTimer);
  qTimer = setTimeout(() => { query = e.target.value.trim(); loadGroups(); }, 200);
});
// Cmd B (Ctrl B) shows or hides the session list, as Cmd B does with VS Code's side bar. In the VS
// Code tab the key goes to VS Code (below). On a narrow window the list opens over the page.
const narrow = matchMedia("(max-width: 760px)");
function toggleSide() {
  if (narrow.matches) return document.body.classList.toggle("side-open");
  keep("tether.sideHidden", document.body.classList.toggle("side-hidden") ? "1" : "0");
}
if (EMBED !== "vscode") {
  try { if (localStorage.getItem("tether.sideHidden") === "1") document.body.classList.add("side-hidden"); } catch {}
  document.addEventListener("keydown", (e) => {
    if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.isComposing || e.key.toLowerCase() !== "b") return;
    e.preventDefault();
    toggleSide();
  });
}
$("openSide").onclick = () => (narrow.matches ? document.body.classList.add("side-open") : toggleSide());
$("closeSide").onclick = () => document.body.classList.remove("side-open");

// --- conversation --------------------------------------------------------------------------------

const conv = $("conv"), scroller = $("scroller");
const nodes = new Map(); // item id → element
let es = null, firstId = null, more = false;
let sess = null; // the open session's summary
// The voice's own conversation: it stays with it while the person opens other conversations.
// { session_id (null until a new session has one), cwd, title, agent, model }
let vt = null;
let act = null; // the Claude Code process that has the session open
let run = null; // the daemon's own run of it: { busy, asks, error }
let newCwd = null; // the folder of a new session that has no message yet
let pending = []; // messages sent and not yet in the transcript
let queue = null; // the messages that wait their turn (the daemon's queue.ts): { entries, paused, reason, sending, error }
let startedIn = null; // the folder of a session that this page started (the index may not know it yet)

const agentPick = $("agentPick"), modelPick = $("modelPick");
const AGENT_NAMES = { claude: "Claude Code", codex: "Codex", agy: "Antigravity" };
const agentName = () => AGENT_NAMES[agentPick.value] ?? "Claude Code";
const selection = () => ({ agent: agentPick.value, model: modelPick.value.trim() });
const changingAgent = () => !!sess && agentPick.value !== sess.agent;
const modelPicker = createModelPicker((selected) => {
  agentPick.value = selected.agent;
  modelPick.value = selected.model;
  setStatus(""); compose();
}, () => newCwd || sess?.cwd || startedIn);
function selectAgent(agent, model = "") {
  agentPick.value = agent || "claude";
  modelPick.value = model;
  modelPicker.setSelection(agentPick.value, model);
}
// The picker chooses who gets the next message, in this same conversation (the daemon's
// conversation.ts): another agent gets the conversation so far, or what happened since its last turn.
$("cancelHandoff").onclick = () => { selectAgent(sess?.agent || "claude", sess?.model || ""); setStatus(""); compose(); };

function open(id, push, replace) {
  if (push) history[replace ? "replaceState" : "pushState"](null, "", `/?session=tether_${id}`);
  // The voice talks to one session; it ends when another one opens.
  // The voice goes on with its own conversation while another one is open (see talk()).
  saveDraft();
  modelPicker.close();
  current = id;
  newCwd = null;
  // Measure the draft only after layout exists; hidden textareas report scrollHeight = 0.
  $("composer").hidden = false;
  loadDraft();
  closeFind();
  $("findBtn").hidden = false;
  newCwd = null;
  startedIn = null;
  sess = null; act = null; run = null; pending = [];
  resetQueue();
  stopReading();
  stopDictation(true); // its words would go to the other session's message box
  renderGroups();
  es?.close();
  nodes.clear();
  firstId = null;
  conv.replaceChildren();
  setStatus("");
  compose();
  $("title").textContent = "Loading…";
  $("where").textContent = "";
  $("act").hidden = true;
  es = new EventSource(`/sessions/${id}/live`);
  es.addEventListener("reset", (m) => reset(JSON.parse(m.data)));
  es.addEventListener("items", (m) => upsert(JSON.parse(m.data).items));
  es.addEventListener("activity", (m) => setActivity(JSON.parse(m.data)));
  es.addEventListener("session", (m) => { header(JSON.parse(m.data)); loadGroups(); });
  es.addEventListener("run", (m) => { run = JSON.parse(m.data); refreshAllSteps(); compose(); });
  es.addEventListener("queue", (m) => { queue = JSON.parse(m.data); renderQueue(); compose(); });
  es.addEventListener("error", (m) => { if (m.data) setStatus(JSON.parse(m.data).message, true); });
  const stream = es;
  stream.onerror = async () => {
    if (stream.readyState !== EventSource.CLOSED || es !== stream || current !== id) return;
    $("where").textContent = "The live connection closed.";
    const response = await fetch(`/sessions/${id}/transcript`).catch(() => null);
    if (response?.status !== 404 || es !== stream || current !== id) return;
    // A tab can still hold a session removed by an index migration or filtering rule.
    saveDraft();
    stream.close(); es = null;
    sess = null; act = null; run = null; pending = [];
    nodes.clear(); conv.replaceChildren();
    const empty = el("div", "empty");
    empty.append(el("h2", null, "Choose a conversation"), el("p", null, "This session is no longer available. Choose a conversation from the session list."));
    conv.appendChild(empty);
    $("composer").hidden = true;
    $("findBtn").hidden = true;
    $("title").textContent = "Choose a session";
    $("where").textContent = "";
    $("act").hidden = true;
    document.title = "Tether";
    loadGroups();
  };
}

function header(s) {
  const changed = sess?.id !== s.id;
  sess = s;
  if (changed) selectAgent(s.agent, s.model || "");
  $("title").textContent = s.title;
  document.title = `${s.title} · Tether`;
  const branch = s.git_branch && !(s.cwd || "").endsWith("/" + s.git_branch) ? s.git_branch : null;
  $("where").textContent = [home(s.cwd), branch].filter(Boolean).join(" · ");
  paintHeaderPr();
}

function setActivity(a) {
  const p = $("act");
  p.hidden = false;
  p.className = "pill " + (a?.status || "");
  const where = { "claude-vscode": "VS Code", cli: "a terminal", "sdk-ts": "Tether", "sdk-py": "an SDK app", codex: "Codex" }[a?.entrypoint] || "Claude Code";
  p.textContent = !a ? "Not running" : a.status === "busy" ? `Working in ${where}` : a.status === "waiting" ? `Waiting for you in ${where}` : `Open in ${where}`;
  act = a;
  for (const f of conv.querySelectorAll(".foot.waiting")) f.textContent = waitingText();
  refreshAllSteps();
  compose();
}

function reset(d) {
  header(d.session);
  nodes.clear();
  conv.replaceChildren();
  more = d.more;
  firstId = d.items[0]?.id ?? null;
  if (more) conv.appendChild(olderButton());
  for (const it of d.items) place(conv, render(it));
  settle(d.items);
  scroller.scrollTop = scroller.scrollHeight;
  findSoon();
}

// Earlier messages load on their own when the person scrolls near the top (and stay where they
// read). The button is a fallback for a failed load.
const olderSeen = new IntersectionObserver((list) => {
  for (const x of list) if (x.isIntersecting) x.target.onclick?.();
}, { root: scroller, rootMargin: "800px 0px 0px 0px" });

function olderButton() {
  const b = el("button", "btn older quiet", "Loading earlier messages…");
  b.setAttribute("aria-label", "Load earlier messages");
  requestAnimationFrame(() => b.isConnected && olderSeen.observe(b));
  let busy = null;
  b.onclick = () => (busy ??= load().finally(() => (busy = null)));
  const load = async () => {
    olderSeen.unobserve(b);
    b.disabled = true;
    b.textContent = "Loading earlier messages…";
    const id = current;
    let d;
    try {
      const r = await fetch(`/sessions/${id}/transcript?before=${encodeURIComponent(firstId)}`);
      if (!r.ok) throw new Error();
      d = await r.json();
    } catch {
      b.disabled = false;
      b.textContent = "Could not load earlier messages. Try again";
      return;
    }
    if (id !== current || !b.isConnected) return;
    const h = scroller.scrollHeight;
    const frag = document.createDocumentFragment();
    if (d.more) frag.appendChild(olderButton());
    for (const it of d.items) if (!nodes.has(it.id)) place(frag, render(it));
    b.replaceWith(frag);
    stampDays();
    firstId = d.items[0]?.id ?? firstId;
    scroller.scrollTop += scroller.scrollHeight - h;
  };
  return b;
}

function upsert(items) {
  findSoon();
  workEl.remove(); // so that a new step joins the steps block before it
  const stick = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
  for (const it of items) {
    const old = nodes.get(it.id);
    const node = render(it);
    if (old) {
      if (old.tagName === "DETAILS" && old.open) { node.open = true; fill(node, it); }
      old.replaceWith(node);
      refreshSteps(node.closest(".steps"));
    } else place(conv, node);
  }
  settle(items);
  if (stick) scroller.scrollTop = scroller.scrollHeight;
}

// Tool calls and thoughts in a row fold into one block, as in the Endless chat: "Worked through
// 5 steps" when done; the step that runs now, with a spinner, while Claude Code works. Open, the
// steps show as a timeline, and each one opens to its details.
function place(parent, node) {
  if (!node.classList.contains("row")) return parent.appendChild(node);
  let g = parent.lastElementChild;
  if (!g?.classList.contains("steps")) {
    g = el("details", "steps");
    const s = el("summary");
    s.append(el("span", "chev"), el("span", "spin"), el("span", "head"));
    g.append(s, el("div", "slist"));
    parent.appendChild(g);
  }
  g.lastElementChild.appendChild(node);
  refreshSteps(g);
}

function refreshSteps(g) {
  if (!g) return;
  const rows = [...g.lastElementChild.children];
  const working = !!(run?.busy || act?.status === "busy");
  const live = working ? rows.findLast((r) => r.classList.contains("pending")) : null;
  const failed = rows.filter((r) => r.classList.contains("err")).length;
  g.classList.toggle("live", !!live);
  const head = g.querySelector(".head");
  if (live) head.textContent = [...live.querySelectorAll("summary > .name, summary > .what")].map((x) => x.textContent).filter(Boolean).join(" · ") || "Working…";
  else head.textContent = `Worked through ${rows.length} step${rows.length === 1 ? "" : "s"}${failed ? ` · ${failed} failed` : ""}`;
}
const refreshAllSteps = () => conv.querySelectorAll(".steps").forEach(refreshSteps);

function render(it) {
  const n = build(it);
  n.dataset.id = it.id;
  if (it.ts) n.dataset.ts = it.ts;
  nodes.set(it.id, n);
  return n;
}

function build(it) {
  switch (it.kind) {
    case "user": {
      const uuid = it.id.split(":")[0];
      // A conversation has a session per agent: the picture is in the item's own session.
      const pics = Array.from({ length: it.images || 0 }, (_, n) => `/sessions/${it.sid || current}/image/${uuid}/${n}`);
      return userMessage(it.text, pics, (it.files || []).map((p) => ({ name: p.split("/").pop(), title: p })), it.voice);
    }
    case "switch":
      // Another agent took over the conversation here.
      return el("div", "switch", `Continued with ${AGENT_NAMES[it.agent] ?? "Claude Code"}`);
    case "command": {
      // "/name args": the person's message, with the command in front (line breaks kept).
      const d = userMessage(it.args || " ", [], [], false);
      d.querySelector(".btext")?.prepend(el("span", "cmdname", it.name), it.args ? " " : "");
      return d;
    }
    case "assistant": {
      const d = el("div", "msg-assistant");
      d.appendChild(markdown(it.text));
      d.appendChild(msgActions("assistant", it.text));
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
    case "tool":
      if (it.name === "AskUserQuestion" && Array.isArray(it.input?.questions)) return questionRecord(it);
      if (it.name === "Agent" || it.name === "Task") return agentCard(it);
      if (it.name === "ExitPlanMode" && typeof it.input?.plan === "string") {
        const d = el("div", "plan");
        d.append(el("div", "label", it.result?.error ? "Plan (not accepted)" : "Plan"), markdown(it.input.plan));
        return d;
      }
    // falls through
    case "thinking": {
      const det = el("details", "row " + it.kind + (it.kind === "tool" ? (!it.result ? " pending" : it.result.error ? " err" : "") : ""));
      const sum = el("summary");
      if (it.kind === "thinking") sum.append(el("span", "mark"), el("span", "name", "Thinking"));
      else sum.append(el("span", "mark"), el("span", "name", toolName(it.name)), el("span", "what", toolLine(it)));
      det.appendChild(sum);
      det.addEventListener("toggle", () => { if (det.open) fill(det, it); });
      return det;
    }
  }
  return el("div");
}

// A subagent (an Agent call) shows on its own, not folded among the steps: its task, its kind and
// its state. Open, it shows the prompt, the subagent's steps (subagentSteps) and its report.
function agentCard(it) {
  const i = it.input || {};
  const det = el("details", "agent" + (!it.result ? " pending" : it.result.error ? " err" : ""));
  const sum = el("summary");
  const state = !it.result ? "Working…" : it.result.error ? "Failed" : i.run_in_background ? "In the background" : "Done";
  sum.append(el("span", "chev"), el("span", "name", "Subagent"), el("span", "what", i.description || toolLine(it) || ""), el("span", "kind", [i.subagent_type, i.model].filter(Boolean).join(" · ")), el("span", "state", state));
  det.appendChild(sum);
  det.addEventListener("toggle", () => { if (det.open) fill(det, it); });
  return det;
}

// The details of a tool call or a thought, built when it is opened.
function fill(det, it) {
  if (det.querySelector(".body")) return;
  const body = el("div", "body");
  if (it.kind === "thinking") body.appendChild(el("div", "think", it.text));
  else {
    body.append(...toolInput(it));
    if ((it.name === "Agent" || it.name === "Task") && it.tool_id) body.appendChild(subagentSteps(it));
    const r = it.result;
    if (r) {
      body.appendChild(el("div", "label", r.error ? "Error" : "Result"));
      const agent = it.name === "Agent" || it.name === "Task";
      if (r.text) body.appendChild(agent && !r.error ? markBox(r.text) : codeBlock(r.text));
      if (r.images) body.appendChild(el("div", "cut", `${r.images} image${r.images > 1 ? "s" : ""}`));
      if (!r.text && !r.images) body.appendChild(el("div", "cut", "(no output)"));
      if (r.truncated) body.appendChild(el("div", "cut", "The result is cut here."));
    } else body.appendChild(el("div", "cut", "Running…"));
  }
  det.appendChild(body);
}

const markBox = (text) => {
  const d = el("div", "mdbox");
  d.appendChild(markdown(text));
  return d;
};

// The steps of a subagent (an Agent call), from its own transcript (the daemon's subagents.ts):
// built when the Agent step is opened, and loaded again every few seconds while the subagent works
// and its step is open. Its steps open like the others; an Agent step among them shows its own
// subagent. The first message is the prompt, which the Agent step already shows.
function subagentSteps(it) {
  const box = el("div", "subagent");
  const list = el("div", "slist");
  const note = el("div", "cut", "Loading the subagent's steps…");
  box.append(el("div", "label", "Steps"), list, note);
  const sid = it.sid || current;
  const shown = new Map(); // item id → { node, key }
  let first = true;
  const again = () => setTimeout(load, 2500);
  const load = async () => {
    if (!first && !box.isConnected) return; // the step was drawn again: its new box loads
    if (!first && box.closest("details:not([open])")) return again(); // closed: no need to load now
    first = false;
    let d;
    try {
      const r = await fetch(`/sessions/${sid}/subagent/${encodeURIComponent(it.tool_id)}`);
      if (r.status === 404) {
        note.textContent = it.result ? "Claude Code did not save this subagent's steps." : "The subagent has not started yet.";
        if (!it.result) again();
        return;
      }
      d = await readApiResponse(r, "Could not load the subagent's steps");
    } catch (e) {
      note.textContent = e?.message || String(e);
      return;
    }
    d.items.forEach((x, i) => {
      if (i === 0 && x.kind === "user") return;
      const key = JSON.stringify(x);
      const had = shown.get(x.id);
      if (had?.key === key) return;
      const node = subagentStep({ ...x, sid });
      if (had) {
        if (had.node.open) { node.open = true; fill(node, { ...x, sid }); }
        had.node.replaceWith(node);
      } else list.appendChild(node);
      shown.set(x.id, { node, key });
    });
    // A background subagent's card says "Done" once it is (its Agent call ended at once).
    const card = box.closest("details.agent");
    if (card && !it.result?.error) card.querySelector(":scope > summary .state").textContent = d.finished ? "Done" : "Working…";
    if (d.finished) note.remove();
    else {
      note.textContent = "Working…";
      again();
    }
  };
  load();
  return box;
}

function subagentStep(x) {
  if (x.kind === "assistant") {
    const d = el("div", "subtext");
    d.appendChild(markdown(x.text));
    return d;
  }
  if (x.kind === "user") return el("div", "subtext note", x.text);
  return build(x);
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
  const code = (text, copy) => codeBlock(text, copy);
  switch (it.name) {
    case "Bash":
      out.push(code("$ " + (i.command ?? ""), i.command ?? ""));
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
    case "Agent": case "Task":
      // The prompt as the subagent reads it: Markdown, in a box that scrolls when it is long.
      out.push(el("div", "label", "Prompt"), markBox(String(i.prompt ?? "")));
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

// --- working --------------------------------------------------------------------------------------
// While Claude Code works on the open session, the end of the conversation says so: pulsing dots,
// "Thinking…" (right after a message) or "Working…", and the time so far. A steps block that runs
// now shows its own step instead.

const workEl = el("div", "working");
workEl.setAttribute("role", "status");
workEl.append(el("span", "dots"), el("span", "wlabel"), el("span", "wtime"));
workEl.querySelector(".dots").append(el("i"), el("i"), el("i"));
let busySince = null, expecting = 0, workTimer = null;

function updateWorking() {
  if (run?.busy) expecting = 0;
  const busy = !!current && !!(run?.busy || act?.status === "busy" || Date.now() - expecting < 15000);
  busySince = busy ? busySince ?? Date.now() : null;
  workEl.remove();
  const last = conv.lastElementChild;
  const show = busy && !(last?.classList.contains("steps") && last.classList.contains("live"));
  clearInterval(workTimer);
  if (!show) return;
  workEl.querySelector(".wlabel").textContent = last?.classList.contains("msg-user") ? "Thinking…" : "Working…";
  const tick = () => {
    const s = Math.floor((Date.now() - busySince) / 1000);
    workEl.querySelector(".wtime").textContent = s < 2 ? "" : s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
  };
  tick();
  workTimer = setInterval(tick, 1000);
  const stick = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
  conv.appendChild(workEl);
  if (stick) scroller.scrollTop = scroller.scrollHeight;
}

// --- move between messages -----------------------------------------------------------------------
// Up and down go to the person's previous and next message (the start of each turn); past the
// last one, down goes to the newest part. At the top, up loads the earlier messages.

const GAP = 16; // the message stops this far below the top of the view
let navTick = 0;

function anchors() {
  return [...conv.querySelectorAll(":scope > .msg-user")];
}

function topOf(e) {
  return e.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
}

// The message that the last press chose. While the smooth scroll to it moves, the next press
// counts from it, not from where the page is at that moment (that chose the same message again).
let navAt = null;
scroller.addEventListener("scrollend", () => (navAt = null));

async function navMove(d) {
  const list = anchors();
  const line = navAt?.isConnected ? topOf(navAt) : GAP;
  let to;
  if (d < 0) {
    to = list.filter((e) => topOf(e) < line - 4).at(-1);
    if (!to) {
      const older = conv.querySelector(".older");
      if (older?.onclick) {
        await older.onclick();
        return navMove(-1);
      }
      navAt = null;
      return scroller.scrollTo({ top: 0, behavior: "smooth" });
    }
  } else {
    to = list.find((e) => topOf(e) > line + 4);
    if (!to) {
      navAt = null;
      return scroller.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" });
    }
  }
  navAt = to;
  scroller.scrollTo({ top: scroller.scrollTop + topOf(to) - GAP, behavior: "smooth" });
}

function navState() {
  cancelAnimationFrame(navTick);
  navTick = requestAnimationFrame(() => {
    const nav = $("nav");
    const scrolls = scroller.scrollHeight > scroller.clientHeight + 40;
    nav.hidden = !current || !scrolls;
    if (nav.hidden) return;
    const atTop = scroller.scrollTop < 4 && !conv.querySelector(".older");
    const atEnd = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 4;
    $("navUp").disabled = atTop;
    $("navDown").disabled = atEnd;
  });
}

$("navUp").onclick = () => navMove(-1);
$("navDown").onclick = () => navMove(1);
scroller.addEventListener("scroll", navState, { passive: true });
new ResizeObserver(navState).observe(conv);
document.addEventListener("keydown", (e) => {
  if (!e.altKey || e.metaKey || e.ctrlKey || e.shiftKey || !current) return;
  if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
  // In a text box with words in it, Option ↑ and ↓ move the cursor.
  const t = e.target;
  if (t.closest?.("input, select") || (t.tagName === "TEXTAREA" && t.value) || (text.contains(t) && text.value)) return;
  e.preventDefault();
  navMove(e.key === "ArrowUp" ? -1 : 1);
});

// --- find ----------------------------------------------------------------------------------------
// Find in conversation, as in the Endless chat: Cmd F, "3 of 12", Enter and Shift Enter, Esc. It
// searches what the page shows, folded steps too (it opens the fold of the current match), and
// can load the earlier messages to search them as well.

const findBox = $("find"), findText = $("findText");
let hits = [], hit = -1, findTimer = null;
const canHighlight = typeof Highlight === "function" && !!CSS.highlights;

function openFind() {
  if (!current) return;
  findBox.hidden = false;
  findText.focus();
  findText.select();
  runFind(false);
}

function closeFind() {
  if (findBox.hidden) return;
  findBox.hidden = true;
  hits = [];
  hit = -1;
  if (canHighlight) { CSS.highlights.delete("find"); CSS.highlights.delete("find-current"); }
}

function findSoon() {
  if (findBox.hidden) return;
  clearTimeout(findTimer);
  findTimer = setTimeout(() => runFind(true), 250);
}

// keep: the conversation changed; stay at the same match if it is still there.
function runFind(keep) {
  const q = findText.value.trim().toLowerCase();
  const was = keep ? hits[hit] : null;
  hits = [];
  if (q) {
    const walk = document.createTreeWalker(conv, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.parentElement.closest(".older, .more, button.x, svg, .working") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    for (let n; (n = walk.nextNode()); ) {
      const t = n.data.toLowerCase();
      for (let i = t.indexOf(q); i >= 0; i = t.indexOf(q, i + q.length)) {
        const r = new Range();
        r.setStart(n, i);
        r.setEnd(n, i + q.length);
        hits.push(r);
      }
    }
  }
  if (was) hit = hits.findIndex((r) => r.startContainer === was.startContainer && r.startOffset === was.startOffset);
  // A new search starts at the newest match (the conversation reads from the bottom).
  if (!was || hit < 0) hit = hits.length - 1;
  showFind(!keep);
}

function showFind(scroll) {
  $("findCount").textContent = !findText.value.trim() ? "" : hits.length ? `${hit + 1} of ${hits.length}` : "No matches";
  $("findPrev").disabled = $("findNext").disabled = hits.length < 2;
  $("findOlder").hidden = !more || !findText.value.trim();
  if (canHighlight) {
    CSS.highlights.set("find", new Highlight(...hits.filter((_, i) => i !== hit)));
    if (hits[hit]) CSS.highlights.set("find-current", new Highlight(hits[hit]));
    else CSS.highlights.delete("find-current");
  }
  if (scroll && hits[hit]) reveal(hits[hit]);
}

function reveal(r) {
  // Open the folds that hide it: a steps block, a step, a long message.
  for (let e = r.startContainer.parentElement; e && e !== conv; e = e.parentElement) {
    if (e.tagName === "DETAILS" && !e.open && !e.querySelector(":scope > summary")?.contains(r.startContainer)) e.open = true;
    if (e.classList.contains("folded")) e.querySelector(":scope > .more")?.click();
  }
  const box = r.getBoundingClientRect(), view = scroller.getBoundingClientRect();
  if (box.top < view.top + 40 || box.bottom > view.bottom - 40) scroller.scrollTop += box.top - view.top - scroller.clientHeight / 3;
}

function stepFind(d) {
  if (!hits.length) return;
  hit = (hit + d + hits.length) % hits.length;
  showFind(true);
}

findText.addEventListener("input", () => runFind(false));
findText.addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); stepFind(e.shiftKey ? -1 : 1); }
  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeFind(); text.focus(); }
});
$("findNext").onclick = () => stepFind(1);
$("findPrev").onclick = () => stepFind(-1);
$("findClose").onclick = () => { closeFind(); text.focus(); };
$("findBtn").onclick = () => (findBox.hidden ? openFind() : closeFind());
$("findOlder").onclick = async () => {
  const b = $("findOlder");
  b.disabled = true;
  b.textContent = "Loading earlier messages…";
  for (let o; (o = conv.querySelector(".older")) && o.onclick; ) await o.onclick();
  b.disabled = false;
  b.textContent = "Search earlier messages too";
  runFind(false);
};
document.addEventListener("keydown", (e) => {
  if (!(e.metaKey || e.ctrlKey) || e.altKey || !current) return;
  const k = e.key.toLowerCase();
  if (k === "f" && !e.shiftKey) { e.preventDefault(); openFind(); }
  else if (k === "g" && !findBox.hidden) { e.preventDefault(); stepFind(e.shiftKey ? -1 : 1); }
});

// --- composer ------------------------------------------------------------------------------------

// The message box: plain Markdown, shown formatted while the person types (editor.js).
const text = richText($("text")), form = $("form");

function setStatus(msg, error) {
  const st = $("status");
  st.textContent = msg || "";
  st.classList.toggle("error", !!error);
}

// The composer follows who holds the session: nobody or this daemon → it can send. VS Code, idle →
// it can send, and the daemon takes the session over (the handoff). VS Code at work, a terminal, or
// another SDK app → a message waits in the queue until the session is free, because two writers
// fork a session. While Claude Code works here, a message waits in the queue too.
function compose() {
  voiceWhere();
  const other = !newCwd && act && !run;
  const handoff = other && act.entrypoint === "claude-vscode" && act.status === "idle";
  const held = other && !handoff;
  const h = $("held");
  h.hidden = !other;
  if (handoff) h.textContent = "This session is open in VS Code. When you send, it continues here and stops in VS Code. Open it again in VS Code to continue there.";
  else if (held && act.entrypoint === "claude-vscode") h.textContent = "Claude Code works on this session in VS Code. A message you send waits in the queue, and goes here when it finishes there.";
  else if (held) h.textContent = `This session is open in ${act.entrypoint === "codex" ? "Codex" : act.entrypoint === "cli" ? "a terminal" : "another Claude Code"}. A message you send waits in the queue until you close it there.`;
  form.classList.remove("off");
  text.disabled = false;
  const busy = !!run?.busy;
  const change = changingAgent();
  text.disabled = !newCwd && !sess;
  modelPicker.setDisabled(voiceOn());
  $("handoffNotice").hidden = !change;
  $("handoffText").textContent = `Your next message goes to ${agentName()}, in this conversation.`;
  text.placeholder = `Message ${agentName()}`;
  sendOrStop();
  const talk = $("talk");
  talk.setAttribute("aria-pressed", String(voiceOn()));
  talk.disabled = !voiceOn() && (!!held || !(newCwd || sess?.cwd || startedIn));
  talk.title = voiceOn() ? "End the voice" : "Talk (voice mode)";
  // In the VS Code tab, Share continues the voice in the browser (VS Code gives the tab no screen).
  $("share").hidden = !voiceOn() || !(EMBED === "vscode" || canShareScreen());
  // The connection for the mic, made before the press (voice.js, Instant Connect).
  prepareVoice(voiceOn() || talk.disabled ? null : voiceTarget());
  paintDictate();
  if (!held && !$("status").classList.contains("error")) setStatus(run?.asks?.length ? `${agentName()} waits for your answer.` : "");
  updateWorking();
  if (run?.error && !change && !$("status").classList.contains("error")) setStatus(run.error, true);
  renderAsks(run?.asks || []);
}

function grow() {
  text.style.height = "auto";
  text.style.height = Math.min(text.scrollHeight, innerHeight * 0.4) + "px";
  sendOrStop();
}
text.addEventListener("input", grow);
text.addEventListener("keydown", (e) => {
  if (acKey(e)) return;
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); }
});

// Type to write: a key that types a character, pressed outside a text field (after a click in the
// conversation, for example), goes to the message box. "Dead" is the first key of an accent (´ a).
document.addEventListener("keydown", (e) => {
  if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
  if (e.key.length !== 1 && e.key !== "Dead") return;
  const t = e.target;
  if (t.closest?.("input, textarea, select, [contenteditable=''], [contenteditable=true]")) return;
  // Space and Enter keep their work on a button, a link or a fold.
  if ((e.key === " ") && t.closest?.("button, a, summary, [role=button]")) return;
  if ($("composer").hidden || text.disabled) return;
  // M mutes the voice while it is on (see the voice section).
  if (voiceOn() && (e.key === "m" || e.key === "M")) return;
  if (document.querySelector(".lightbox")) return;
  text.focus();
  const end = text.value.length;
  text.setSelectionRange(end, end);
});

// A click on an empty part of the message box (its bar, its padding) puts the cursor in the text.
form.addEventListener("mousedown", (e) => {
  if (e.button !== 0 || text.contains(e.target)) return;
  if (e.target.closest("button, a, input, select, textarea, label, .chip, .ac, .model-control, [role=option]")) return;
  e.preventDefault();
  if (document.activeElement !== text) {
    text.focus();
    text.setSelectionRange(text.value.length, text.value.length);
  }
});

// The VS Code tab got the focus (a closed terminal, a click on the tab): the cursor goes to the
// message box, unless the person was in another field or has text selected.
function focusComposer() {
  if ($("composer").hidden || text.disabled) return;
  const a = document.activeElement;
  if (a && a !== document.body && !text.contains(a) && a.closest?.("input, textarea, select, [contenteditable=true], .pop, .menu, .find, .ac")) return;
  if (getSelection()?.toString().trim()) return;
  text.focus();
}
// The first click in the tab gives it the focus while the mouse is still down (it can start a text
// selection): the message box takes the focus after the mouse lets go, if no text is selected then.
let mouseDown = false, focusLater = false;
addEventListener("mousedown", () => { mouseDown = true; }, true);
addEventListener("mouseup", () => {
  mouseDown = false;
  if (focusLater) { focusLater = false; setTimeout(focusComposer, 0); }
}, true);
addEventListener("blur", () => { mouseDown = false; focusLater = false; });
if (EMBED === "vscode") addEventListener("message", (e) => {
  if (e.source !== parent || e.data?.type !== "focus") return;
  if (mouseDown) focusLater = true;
  else focusComposer();
});

// Copy from the conversation: the same text, without the extra line breaks that each block adds,
// and without what is folded (the browser copies the text of a closed steps block or step too).
const FOLDED = "details.steps:not([open]), .steps details:not([open]), details.agent:not([open])";
conv.addEventListener("copy", (e) => {
  const sel = getSelection();
  if (!sel || sel.isCollapsed || !e.clipboardData) return;
  const box = document.createElement("div");
  let folded = false;
  for (let i = 0; i < sel.rangeCount; i++) {
    const r = sel.getRangeAt(i).cloneRange();
    const at = (n) => (n.nodeType === 1 ? n : n.parentElement)?.closest("details.steps:not([open])");
    const a = at(r.startContainer), b = at(r.endContainer);
    if (a && a === b) continue; // all of it is in one folded block
    if (a) { r.setStartAfter(a); folded = true; }
    if (b) { r.setEndBefore(b); folded = true; }
    box.appendChild(r.cloneContents());
  }
  for (const d of box.querySelectorAll(FOLDED)) {
    folded = true;
    if (d.matches(".steps")) d.remove();
    else for (const c of [...d.children]) if (c.tagName !== "SUMMARY") c.remove();
  }
  let plain = sel.toString();
  if (folded) {
    // innerText needs layout to give the line breaks of the blocks.
    box.style.cssText = "position:fixed;left:-99999px;top:0;width:800px;white-space:normal";
    conv.appendChild(box);
    plain = box.innerText;
    box.remove();
    box.style.cssText = "";
  }
  const tidy = tidyPaste(plain);
  if (tidy === plain && !folded) return;
  e.clipboardData.setData("text/plain", tidy);
  e.clipboardData.setData("text/html", box.innerHTML);
  e.preventDefault();
});

// --- message actions ------------------------------------------------------------------------------
// On hover under a message: Copy; for a reply also Read aloud and Quote; for the person's message
// Edit (back into the message box, to change and send again). Read aloud uses OpenAI's speech model
// in the voice chosen for voice mode (the daemon's speech.ts).

const MSG_ICON = {
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/>',
  done: '<path d="m5 12 5 5 9-10"/>',
  speak: '<path d="M11 5 6 9H3v6h3l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/>',
  stop: '<rect x="7" y="7" width="10" height="10" rx="2"/>',
  quote: '<path d="M4 7h7M4 12h16M4 17h16"/><path d="M15 4v6"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
};

function msgActions(kind, md) {
  const bar = el("div", "mact");
  const btn = (icon, label, fn) => {
    const b = el("button", "mbtn");
    b.type = "button";
    b.title = label;
    b.setAttribute("aria-label", label);
    b.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${MSG_ICON[icon]}</svg>`;
    b.onclick = (e) => { e.stopPropagation(); fn(b); };
    bar.appendChild(b);
    return b;
  };
  const setIcon = (b, icon) => (b.querySelector("svg").innerHTML = MSG_ICON[icon]);
  btn("copy", kind === "user" ? "Copy the message" : "Copy the reply", async (b) => {
    const ok = await copyText(md);
    setIcon(b, ok ? "done" : "copy");
    b.classList.toggle("ok", ok);
    setTimeout(() => { setIcon(b, "copy"); b.classList.remove("ok"); }, 1500);
  });
  if (kind === "assistant") {
    const speak = btn("speak", "Read aloud", (b) => readAloud(md, b.closest(".msg-assistant")));
    speak.classList.add("speak");
    speakText.set(speak, md);
    paintSpeaker(speak);
    btn("quote", "Quote in the message box", () => {
      const quote = tidyPaste(md).split("\n").map((l) => (l.trim() ? "> " + l : ">")).join("\n");
      const before = text.value.replace(/\s+$/, "");
      text.value = (before ? before + "\n\n" : "") + quote + "\n\n";
      text.focus();
      text.setSelectionRange(text.value.length, text.value.length);
      text.dispatchEvent(new Event("input"));
    });
  } else {
    btn("edit", "Edit and send again", () => {
      text.value = md;
      text.focus();
      text.setSelectionRange(md.length, md.length);
      text.dispatchEvent(new Event("input"));
    });
  }
  return bar;
}

// Read aloud, as a player (after the Endless transcript player). The reply's own words are read:
// each word on the page gets a span, sentences end at . ! ? … : or at the end of a block, and a
// code block is one word, read as "code block". The sentences go to the speech model in short
// parts (POST /speech), each asked for before its turn. The time of each word in its part is an
// estimate from the part's length in seconds, by the word's characters, with pauses at
// punctuation. While a reply reads, its words that are not read yet are grey, the word that the
// voice says now is marked, and a click on a word goes to it. The play bar above the message box
// has back and forward by sentence, play and pause, the speed, and stop. One reply reads at a time.
// Each Read aloud button shows the state of its own reply (a second click stops it).
let reading = null; // see readAloud
let readError = null; // the last Read aloud error in the status line, cleared by the next read
const speakText = new WeakMap(); // Read aloud button → the reply it reads
const RATES = [1, 1.25, 1.5, 1.75, 2, 0.75];
let readRate = Number(localStorage.getItem("tether.readRate")) || 1;

function paintSpeaker(b) {
  const on = reading?.md === speakText.get(b);
  const label = on ? "Stop reading" : "Read aloud";
  b.querySelector("svg").innerHTML = MSG_ICON[on ? "stop" : "speak"];
  b.title = label;
  b.setAttribute("aria-label", label);
  b.classList.toggle("on", on);
}
const paintSpeakers = () => document.querySelectorAll(".mbtn.speak").forEach(paintSpeaker);

const BLOCK = "p, li, h1, h2, h3, h4, h5, h6, blockquote, td, th, pre, dt, dd";

// The words of a reply on the page, in order: a span per word (made the first time), and the
// <pre> of each code block.
function replyWords(msg) {
  const box = msg.firstElementChild?.classList.contains("mact") ? null : msg.firstElementChild;
  if (!box) return [];
  if (!box.querySelector(".w")) {
    for (const pre of box.querySelectorAll("pre")) pre.classList.add("w", "wcode");
    const walk = document.createTreeWalker(box, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.parentElement.closest("pre, button, svg, .katex-mathml") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    const texts = [];
    for (let n; (n = walk.nextNode()); ) if (/\S/.test(n.data)) texts.push(n);
    for (const t of texts) {
      const frag = document.createDocumentFragment();
      let at = 0;
      for (const m of t.data.matchAll(/\S+/g)) {
        if (m.index > at) frag.appendChild(document.createTextNode(t.data.slice(at, m.index)));
        frag.appendChild(el("span", "w", m[0]));
        at = m.index + m[0].length;
      }
      if (at < t.data.length) frag.appendChild(document.createTextNode(t.data.slice(at)));
      t.replaceWith(frag);
    }
  }
  return [...box.querySelectorAll(".w")];
}

// Sentences and parts from the words. A word: { say, weight, sentence, part }. A part: { text,
// first, last (word indexes), url (a promise), times (the start of each word, in seconds) }.
function readPlan(spans) {
  const words = [];
  const sentences = []; // index of each sentence's first word
  const ends = new Set(); // indexes of words that end a sentence
  let count = 0; // words in this sentence
  spans.forEach((s, i) => {
    const code = s.classList.contains("wcode");
    const say = code ? "(code block)" : s.textContent;
    const block = s.closest(BLOCK);
    const nextBlock = spans[i + 1]?.closest(BLOCK);
    count = !words.length || ends.has(i - 1) ? 1 : count + 1;
    // A very long sentence (a long list without stops) is cut, for the speech model's limit.
    const end = code || i === spans.length - 1 || nextBlock !== block || count >= 80 || /[.!?…:;]["'”’)\]]*$/.test(say);
    if (count === 1) sentences.push(i);
    if (end) ends.add(i);
    // A word's share of its part's time: its letters, and a pause after a comma or a sentence.
    const weight = say.length + 1 + (end ? 6 : /[,;)]$/.test(say) ? 3 : 0);
    words.push({ say: end && !/[.!?…:;]["'”’)\]]*$/.test(say) ? say + "." : say, weight, sentence: sentences.length - 1 });
  });
  const parts = [];
  let part = null;
  sentences.forEach((first, n) => {
    const last = (sentences[n + 1] ?? words.length) - 1;
    const len = words.slice(first, last + 1).reduce((a, w) => a + w.say.length + 1, 0);
    // A short first part, so the voice starts soon; then about 280 characters each (the API takes
    // 4096; short parts are ready soon after a jump, and keep the word times near the truth).
    const max = parts.length ? 280 : 120;
    if (!part || (part.len + len > max && part.len > 0)) parts.push((part = { first, last, len: 0 }));
    part.last = last;
    part.len += len;
  });
  for (const [p, x] of parts.entries()) {
    for (let i = x.first; i <= x.last; i++) words[i].part = p;
    x.text = words.slice(x.first, x.last + 1).map((w) => w.say).join(" ");
  }
  return { words, sentences, parts };
}

// The reply that reads, again after it is drawn again (a new node with new spans).
function readingMsg(r) {
  if (r.msg.isConnected) return r.msg;
  const n = nodes.get(r.id);
  if (!n?.isConnected) return null;
  r.msg = n;
  r.spans = replyWords(n);
  n.classList.add("reading");
  paintWords(r, -1);
  return n;
}

// Marks the words: before `r.word` read, `r.word` now, the rest not yet.
function paintWords(r, from) {
  const spans = r.spans;
  if (from < 0) {
    spans.forEach((s, i) => { s.classList.toggle("done", i < r.word); s.classList.toggle("now", i === r.word); });
    return;
  }
  const [a, b] = from < r.word ? [from, r.word] : [r.word, from];
  for (let i = a; i <= b && i < spans.length; i++) {
    spans[i].classList.toggle("done", i < r.word);
    spans[i].classList.toggle("now", i === r.word);
  }
}

function stopReading() {
  if (!reading) return;
  const r = reading;
  reading = null;
  r.ac.abort();
  cancelAnimationFrame(r.raf);
  r.audio.pause();
  r.audio.removeAttribute("src");
  for (const p of r.plan.parts) p.url?.then((u) => URL.revokeObjectURL(u), () => {});
  // The words go back to plain text (find in the conversation looks for text across words).
  if (r.msg.isConnected) {
    r.msg.classList.remove("reading");
    for (const pre of r.msg.querySelectorAll("pre.w")) pre.classList.remove("w", "wcode", "done", "now");
    for (const w of r.msg.querySelectorAll("span.w")) w.replaceWith(w.textContent);
    r.msg.normalize();
  }
  $("readbar").hidden = true;
  paintSpeakers();
}

function readAloud(md, msg) {
  const same = reading?.md === md;
  stopReading();
  if (same || !msg) return;
  const spans = replyWords(msg);
  if (!spans.length) return;
  const plan = readPlan(spans);
  const r = {
    md, msg, id: msg.dataset.id, spans, plan,
    ac: new AbortController(), audio: new Audio(),
    part: -1, // the part in the audio element
    word: 0, // the word that is read now
    paused: false, loading: false, raf: 0, token: 0,
  };
  reading = r;
  msg.classList.add("reading");
  paintWords(r, -1);
  paintSpeakers();
  if (readError && $("status").textContent === readError) setStatus("");
  r.audio.onended = () => {
    if (reading !== r) return;
    if (r.part + 1 < plan.parts.length) playPart(r, r.part + 1, plan.parts[r.part + 1].first);
    else stopReading();
  };
  r.audio.onplay = r.audio.onpause = () => paintReadbar();
  $("readbar").hidden = false;
  playPart(r, 0, 0);
}

function partAudio(r, p) {
  const part = r.plan.parts[p];
  if (!part) return null;
  if (!part.url) {
    const voice = chosenVoice();
    part.url = fetch("/speech", {
      method: "POST",
      headers: { "x-tether": "1", "content-type": "application/json" },
      body: JSON.stringify({ text: part.text, ...(voice ? { voice } : {}) }),
      signal: r.ac.signal,
    }).then(async (res) => {
      if (!res.ok) await readApiResponse(res, "Could not read the reply aloud");
      return URL.createObjectURL(await res.blob());
    });
    part.url.catch(() => {}); // its error shows when its turn comes
  }
  return part.url;
}

// Plays part `p` from word `at`.
async function playPart(r, p, at) {
  const part = r.plan.parts[p];
  setWord(r, at);
  const token = ++r.token; // a later go-to wins
  if (r.part === p && !r.loading && part.times) {
    r.audio.currentTime = part.times[at - part.first];
    if (!r.paused) r.audio.play().catch(() => {});
    return;
  }
  r.part = p;
  r.loading = true;
  paintReadbar();
  r.audio.pause();
  try {
    const url = await partAudio(r, p);
    if (reading !== r || r.token !== token) return;
    await new Promise((resolve, reject) => {
      r.audio.onloadedmetadata = resolve;
      r.audio.onerror = () => reject(new Error("The audio did not play."));
      r.audio.src = url;
      r.audio.defaultPlaybackRate = r.audio.playbackRate = readRate;
    });
    if (reading !== r || r.token !== token) return;
    part.times ??= wordTimes(r.plan, part, r.audio.duration);
    r.audio.currentTime = part.times[r.word - part.first] ?? 0;
    r.loading = false;
    if (!r.paused) await r.audio.play();
    paintReadbar();
    follow(r);
    partAudio(r, p + 1); // the next parts are ready when their turn comes
    partAudio(r, p + 2);
  } catch (e) {
    if (reading === r && e?.name !== "AbortError") {
      setStatus((readError = e?.message || String(e)), true);
      stopReading();
    }
  }
}

// The estimated start of each word of a part: a short silence first and last, and the rest by
// each word's weight.
function wordTimes(plan, part, duration) {
  const ws = plan.words.slice(part.first, part.last + 1);
  const total = ws.reduce((a, w) => a + w.weight, 0) || 1;
  const lead = Math.min(0.15, duration * 0.05);
  const span = Math.max(0, duration - lead - Math.min(0.35, duration * 0.08));
  let at = 0;
  return ws.map((w) => {
    const t = lead + (at / total) * span;
    at += w.weight;
    return t;
  });
}

function setWord(r, i) {
  if (i === r.word) return;
  const from = r.word;
  r.word = i;
  if (readingMsg(r)) paintWords(r, from);
  paintReadbar();
}

// While the audio plays: the word that the voice says now.
function follow(r) {
  cancelAnimationFrame(r.raf);
  const tick = () => {
    if (reading !== r) return;
    const part = r.plan.parts[r.part];
    if (part?.times && !r.loading && !r.audio.paused) {
      const t = r.audio.currentTime + 0.04; // a jump to a word can land a little before it
      let i = 0;
      while (i + 1 < part.times.length && part.times[i + 1] <= t) i++;
      const was = r.spans[r.word];
      const visible = was?.isConnected && inView(was);
      setWord(r, part.first + i);
      // The page follows the voice, if the person looks at the words that it reads.
      const now = r.spans[r.word];
      if (visible && now && now !== was && !inView(now)) now.scrollIntoView({ block: "center", behavior: "smooth" });
    }
    r.raf = requestAnimationFrame(tick);
  };
  r.raf = requestAnimationFrame(tick);
}

function inView(n) {
  const a = n.getBoundingClientRect();
  const b = scroller.getBoundingClientRect();
  return a.bottom > b.top && a.top < b.bottom - 40;
}

// Go to word `i` (a click on it, or back and forward).
function seekWord(i) {
  const r = reading;
  if (!r) return;
  i = Math.max(0, Math.min(i, r.plan.words.length - 1));
  playPart(r, r.plan.words[i].part, i);
  follow(r);
}

function paintReadbar() {
  const r = reading;
  if (!r) return;
  const playing = !r.paused;
  const play = $("readPlay");
  // Drawn again only when it changes: this runs at each word, and a click whose icon is replaced
  // between the press and the release is lost (more often at a faster speed).
  const icon = r.loading && playing ? "spin" : playing ? "pause" : "play";
  if (play.dataset.icon !== icon) {
    play.dataset.icon = icon;
    play.innerHTML = icon === "spin" ? '<span class="spin"></span>' : READ_ICON[icon];
    play.title = playing ? "Pause" : "Play";
    play.setAttribute("aria-label", play.title);
  }
  const s = r.plan.words[r.word]?.sentence ?? 0;
  $("readWhere").textContent = `Sentence ${s + 1} of ${r.plan.sentences.length}`;
  $("readProgress").style.setProperty("--p", String(r.plan.words.length > 1 ? r.word / (r.plan.words.length - 1) : 0));
  $("readRate").textContent = `${readRate}×`;
}

const READ_ICON = {
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6.5" y="5" width="4" height="14" rx="1"/><rect x="13.5" y="5" width="4" height="14" rx="1"/></svg>',
};

$("readPlay").onclick = () => {
  const r = reading;
  if (!r) return;
  r.paused = !r.paused;
  if (r.paused) r.audio.pause();
  else if (!r.loading) r.audio.play().catch(() => {});
  paintReadbar();
};
$("readBack").onclick = () => {
  const r = reading;
  if (!r) return;
  const s = r.plan.words[r.word].sentence;
  const start = r.plan.sentences[s];
  // Back to the start of this sentence; at its start (the first second), to the one before.
  const part = r.plan.parts[r.part];
  const into = part?.times ? r.audio.currentTime - part.times[start - part.first] : 0;
  seekWord(r.word === start || (Number.isFinite(into) && into < 1) ? r.plan.sentences[Math.max(0, s - 1)] : start);
};
$("readNext").onclick = () => {
  const r = reading;
  if (!r) return;
  const s = r.plan.words[r.word].sentence;
  if (s + 1 < r.plan.sentences.length) seekWord(r.plan.sentences[s + 1]);
  else stopReading();
};
$("readRate").onclick = () => {
  readRate = RATES[(RATES.indexOf(readRate) + 1) % RATES.length];
  localStorage.setItem("tether.readRate", String(readRate));
  if (reading) reading.audio.playbackRate = readRate;
  paintReadbar();
};
$("readStop").onclick = () => stopReading();
$("readWhere").onclick = () => {
  const n = reading && readingMsg(reading) && reading.spans[reading.word];
  n?.scrollIntoView({ block: "center", behavior: "smooth" });
};
$("readProgress").onclick = (e) => {
  const r = reading;
  if (!r) return;
  const b = e.currentTarget.getBoundingClientRect();
  seekWord(Math.round(((e.clientX - b.left) / b.width) * (r.plan.words.length - 1)));
};
// A click on a word of the reply that reads goes to it (not when the click selects text or opens
// a link).
conv.addEventListener("click", (e) => {
  const r = reading;
  if (!r || e.button !== 0 || !getSelection()?.isCollapsed) return;
  const w = e.target.closest?.(".reading .w");
  if (!w || e.target.closest("a, button")) return;
  readingMsg(r);
  const i = r.spans.indexOf(w);
  if (i >= 0) seekWord(i);
});

// --- quote a selection -----------------------------------------------------------------------------
// Select text in the conversation: an "Ask Claude" button shows above it (as in ChatGPT). A click
// adds the text to the message box, each line after "> ", and puts the cursor after it.

const quoteBtn = el("button", "quote", "Ask Claude");
quoteBtn.type = "button";
quoteBtn.hidden = true;
document.body.appendChild(quoteBtn);

function selectedInConv() {
  const sel = getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const r = sel.getRangeAt(0);
  if (!conv.contains(r.commonAncestorContainer)) return null;
  const t = sel.toString().trim();
  return t ? { text: t, range: r } : null;
}

function placeQuote() {
  const s = selectedInConv();
  if (!s || $("composer").hidden || text.disabled) return (quoteBtn.hidden = true);
  const rects = [...s.range.getClientRects()].filter((r) => r.width > 0);
  // The first selected character that is not a space: a selection can start at the end of the
  // paragraph before it, and that place is not where the person sees the selection begin.
  let first = null;
  const walk = document.createTreeWalker(s.range.commonAncestorContainer.nodeType === 3 ? s.range.commonAncestorContainer.parentNode : s.range.commonAncestorContainer, NodeFilter.SHOW_TEXT);
  for (let n; !first && (n = walk.nextNode()); ) {
    if (!s.range.intersectsNode(n)) continue;
    const from = n === s.range.startContainer ? s.range.startOffset : 0;
    const to = n === s.range.endContainer ? s.range.endOffset : n.data.length;
    const i = n.data.slice(from, to).search(/\S/);
    if (i < 0) continue;
    const c = document.createRange();
    c.setStart(n, from + i);
    c.setEnd(n, from + i + 1);
    const r = c.getBoundingClientRect();
    if (r.width || r.height) first = r;
  }
  first ??= rects[0] ?? s.range.getBoundingClientRect();
  const view = scroller.getBoundingClientRect();
  quoteBtn.hidden = false;
  const h = quoteBtn.offsetHeight, w = quoteBtn.offsetWidth;
  // Above the start of the selection; below it when there is no room above.
  let top = first.top - h - 8;
  if (top < view.top + 4) top = (rects.at(-1) ?? first).bottom + 8;
  quoteBtn.style.top = Math.max(view.top + 4, Math.min(top, view.bottom - h - 4)) + "px";
  quoteBtn.style.left = Math.max(view.left + 4, Math.min(first.left, view.right - w - 8)) + "px";
}

// After the mouse lets go (a drag is still choosing while it is down), and after a keyboard selection.
document.addEventListener("mouseup", () => setTimeout(placeQuote, 0));
document.addEventListener("keyup", (e) => { if (e.shiftKey || e.key === "Shift") placeQuote(); });
document.addEventListener("selectionchange", () => { if (!selectedInConv()) quoteBtn.hidden = true; });
scroller.addEventListener("scroll", () => { if (!quoteBtn.hidden) placeQuote(); }, { passive: true });
// Keep the selection when the button is pressed.
quoteBtn.addEventListener("mousedown", (e) => e.preventDefault());
quoteBtn.onclick = () => {
  const s = selectedInConv();
  if (!s) return;
  const quote = tidyPaste(s.text).split("\n").map((l) => (l.trim() ? "> " + l : ">")).join("\n");
  const before = text.value.replace(/\s+$/, "");
  text.value = (before ? before + "\n\n" : "") + quote + "\n\n";
  getSelection().removeAllRanges();
  quoteBtn.hidden = true;
  text.focus();
  text.setSelectionRange(text.value.length, text.value.length);
  text.dispatchEvent(new Event("input")); // the box grows, and the draft is saved
};

// --- right click (the VS Code tab) ------------------------------------------------------------------
// VS Code gives a webview's own document a Cut, Copy and Paste menu, but not a page in its frame,
// like this one: a right click here showed nothing. So the page shows its own menu. Paste reads the
// clipboard itself, or through the extension when the frame may not (vscode/src/app.ts).
let clipAsk = null; // the extension's answer to "clipboard"
if (EMBED === "vscode") addEventListener("message", (e) => {
  if (e.source === parent && e.data?.type === "clipboard") { clipAsk?.(String(e.data.text ?? "")); clipAsk = null; }
});
async function clipboardText() {
  try {
    return await navigator.clipboard.readText();
  } catch {
    return new Promise((resolve) => {
      clipAsk = resolve;
      parent.postMessage({ type: "clipboard" }, "*");
      setTimeout(() => { if (clipAsk === resolve) { clipAsk = null; resolve(""); } }, 2000);
    });
  }
}

if (EMBED === "vscode") document.addEventListener("contextmenu", (e) => {
  if (e.defaultPrevented) return; // a session or a group has its own menu
  const t = e.target instanceof Element ? e.target : e.target.parentElement;
  const field = t?.closest("input, textarea, [contenteditable=true]");
  // The message box is a rich editor with a textarea's API (editor.js): its own offsets survive
  // its redraws, DOM ranges do not.
  const isInput = field && (field.tagName === "INPUT" || field.tagName === "TEXTAREA" || field === text);
  const editable = !!field && !field.disabled && !field.readOnly && (field.isContentEditable || field.tagName === "TEXTAREA" || /^(text|search|url|email|)$/.test(field.type));
  const sel = getSelection();
  // Pressing a menu item moves the focus and the selection: each item puts them back first.
  const saved = isInput ? [field.selectionStart ?? 0, field.selectionEnd ?? 0] : sel.rangeCount ? sel.getRangeAt(0).cloneRange() : null;
  const hasSel = isInput ? saved[0] !== saved[1] : !!saved && !saved.collapsed && !!sel.toString().trim();
  const restore = () => {
    if (isInput) { field.focus(); field.setSelectionRange(saved[0], saved[1]); return; }
    field?.focus();
    if (saved) { sel.removeAllRanges(); sel.addRange(saved); }
  };
  const selected = () => (isInput ? field.value.slice(saved[0], saved[1]) : String(sel));
  // Puts words in place of the selection, the way the page's other changes to a field do.
  const replace = (words) => {
    const v = field.value;
    field.value = v.slice(0, saved[0]) + words + v.slice(saved[1]);
    field.focus();
    field.setSelectionRange(saved[0] + words.length, saved[0] + words.length);
    field.dispatchEvent(new Event("input", { bubbles: true })); // the box grows, the draft is saved
  };
  const link = t?.closest("a[href]");
  if (!field && !hasSel && !link && !conv.contains(t)) return; // nothing to offer here
  const items = [];
  if (editable && hasSel) items.push({ label: "Cut", run: async () => {
    if (isInput) { if (await copyText(selected())) replace(""); return; }
    restore();
    document.execCommand("cut");
  } });
  if (hasSel) items.push({ label: "Copy", run: () => { restore(); if (!document.execCommand("copy")) copyText(selected()); } });
  if (editable) items.push({ label: "Paste", run: async () => {
    const p = await clipboardText();
    if (!p) return;
    if (isInput) return replace(p);
    restore();
    document.execCommand("insertText", false, p);
  } });
  if (hasSel && !field && saved && conv.contains(saved.commonAncestorContainer)) items.push({ label: "Ask Claude", run: () => { restore(); quoteBtn.onclick(); } });
  if (link && /^https?:/.test(link.href)) items.push(null, { label: "Open link", run: () => parent.postMessage({ type: "open", url: link.href }, "*") }, { label: "Copy link", run: () => copyText(link.href) });
  items.push(null, { label: "Select all", run: () => {
    if (isInput) { field.focus(); field.setSelectionRange(0, field.value.length); return; }
    if (field) { field.focus(); document.execCommand("selectAll"); return; }
    const r = document.createRange();
    r.selectNodeContents(conv);
    sel.removeAllRanges();
    sel.addRange(r);
  } });
  const clean = items.filter((x, i, a) => x || (i > 0 && i < a.length - 1 && a[i - 1]));
  e.preventDefault();
  popMenu(clean, null, e.clientX, e.clientY);
});

// --- drafts --------------------------------------------------------------------------------------
// What is in the message box and not sent stays in this browser, one draft per session (and one
// per folder for a new session), so a closed window or a reload does not lose it. Sending clears it.
// Attachments are not kept.

const DRAFT = "tether.draft.";
const DRAFT_DAYS = 30;
let draftFor = null, draftTimer = null;

const draftKey = () => (current ? DRAFT + current : newCwd ? DRAFT + "new:" + newCwd : null);

// The pictures and files of each draft, as live lists: an upload goes on after a switch to another
// session, and lands in its own draft.
const draftAtts = new Map();

function readDraft(key) {
  try { return key ? JSON.parse(localStorage.getItem(key) || "null") : null; } catch { return null; }
}

function writeDraft(key, value, list) {
  const kept = list.filter((a) => a.state === "ok" && a.id).map(({ id, name, mime }) => ({ id, name, mime }));
  try {
    if (value.trim() || kept.length) localStorage.setItem(key, JSON.stringify({ text: value, atts: kept, at: Date.now() }));
    else localStorage.removeItem(key);
  } catch {}
}

function saveDraft() {
  clearTimeout(draftTimer);
  if (!draftFor) return;
  draftAtts.set(draftFor, atts);
  writeDraft(draftFor, text.value, atts);
}

// An upload ended: save the draft it belongs to (maybe not the open one).
function saveDraftOf(key) {
  if (!key) return;
  if (key === draftFor) return saveDraft();
  writeDraft(key, readDraft(key)?.text ?? "", draftAtts.get(key) ?? []);
}

function loadDraft() {
  draftFor = draftKey();
  const d = readDraft(draftFor);
  text.value = d?.text ?? "";
  atts =
    (draftFor && draftAtts.get(draftFor)) ||
    (d?.atts ?? []).map((x) => ({ key: Math.random().toString(36).slice(2), id: x.id, name: x.name, mime: x.mime, state: "ok", done: Promise.resolve(), url: IMG.test(x.mime) ? `/attachments/${x.id}` : undefined }));
  if (draftFor) draftAtts.set(draftFor, atts);
  renderTray();
  grow();
}

text.addEventListener("input", () => {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(saveDraft, 300);
});
addEventListener("pagehide", saveDraft);
document.addEventListener("visibilitychange", () => { if (document.hidden) saveDraft(); });
// Old drafts go away.
try {
  for (const k of Object.keys(localStorage)) {
    if (!k.startsWith(DRAFT)) continue;
    const d = JSON.parse(localStorage.getItem(k) || "null");
    if (!d?.at || Date.now() - d.at > DRAFT_DAYS * 86400000) localStorage.removeItem(k);
  }
} catch {}

// --- MCP panel (/mcp) ---------------------------------------------------------------------------
// The MCP servers of the agent in the picker, with the actions that the agent offers to apps
// (the daemon's mcp.ts): Claude Code reconnects, enables and disables; Codex signs in and reads its
// configuration again; Antigravity enables and disables.

const MCP_STATUS = { connected: "Connected", failed: "Failed", "needs-auth": "Needs sign-in", pending: "Connecting", disabled: "Disabled", configured: "Configured" };

async function openMcp() {
  const cwd = acCwd();
  if (!cwd) return setStatus("Open a session or choose a folder first.", true);
  document.querySelector(".mcp-back")?.remove();
  const agent = agentPick.value;
  const back = el("div", "mcp-back");
  const box = el("div", "mcp");
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-label", `MCP servers of ${AGENT_NAMES[agent]}`);
  const head = el("div", "mcp-head");
  head.appendChild(el("h2", null, `MCP servers · ${AGENT_NAMES[agent]}`));
  const refresh = el("button", "qbtn", "Refresh");
  refresh.type = "button";
  const shut = el("button", "qicon", "×");
  shut.type = "button";
  shut.setAttribute("aria-label", "Close");
  head.append(refresh, shut);
  const note = el("div", "mcp-note");
  const list = el("div", "mcp-list");
  box.append(head, note, list);
  back.appendChild(box);
  document.body.appendChild(back);
  const close = () => { back.remove(); document.removeEventListener("keydown", esc, true); text.focus(); };
  const esc = (e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); } };
  document.addEventListener("keydown", esc, true);
  back.onclick = (e) => { if (e.target === back) close(); };
  shut.onclick = close;
  const session = !newCwd && current ? current : null;

  const act = async (action, name, b) => {
    if (b) b.disabled = true;
    note.textContent = "Working…";
    const r = await post("/mcp", { agent, cwd, session, action, name }).catch(() => null);
    const j = r ? await r.json().catch(() => ({})) : { message: "The Tether daemon does not answer." };
    if (!r?.ok) { note.textContent = j.message || `Error ${r?.status}`; note.classList.add("err"); if (b) b.disabled = false; return; }
    if (j.url) {
      if (EMBED === "vscode") parent.postMessage({ type: "open", url: j.url }, "*");
      else window.open(j.url, "_blank", "noopener");
    }
    await load(j.message);
  };

  async function load(message) {
    note.classList.remove("err");
    note.textContent = "Loading the servers…";
    list.replaceChildren();
    refresh.disabled = true;
    const q = new URLSearchParams({ agent, cwd });
    if (session) q.set("session", session);
    let p;
    try {
      const r = await fetch(`/mcp?${q}`);
      p = await r.json();
      if (!r.ok) throw new Error(p.message || `Error ${r.status}`);
    } catch (e) {
      note.textContent = e.message;
      note.classList.add("err");
      refresh.disabled = false;
      return;
    }
    refresh.disabled = false;
    note.textContent = [message, p.note].filter(Boolean).join(" ");
    if (p.actions.includes("reload")) {
      const rl = el("button", "qbtn", "Read the configuration again");
      rl.type = "button";
      rl.onclick = () => act("reload", undefined, rl);
      list.appendChild(rl);
    }
    if (!p.servers.length) list.appendChild(el("div", "mcp-empty", `${AGENT_NAMES[agent]} has no MCP servers here.`));
    for (const sv of p.servers) {
      const row = el("div", "mcp-row");
      const dot = el("span", "mcp-dot " + sv.status);
      const main = el("div", "mcp-main");
      const meta = [MCP_STATUS[sv.status] ?? sv.status, sv.tools != null ? `${sv.tools} tool${sv.tools === 1 ? "" : "s"}` : null, sv.source, sv.url].filter(Boolean).join(" · ");
      main.append(el("div", "mcp-name", sv.name), el("div", "mcp-meta", meta));
      if (sv.error) main.appendChild(el("div", "mcp-error", sv.error));
      const btns = el("div", "mcp-btns");
      const add = (label, action) => { const b = el("button", "qbtn", label); b.type = "button"; b.onclick = () => act(action, sv.name, b); btns.appendChild(b); };
      if (p.actions.includes("login") && sv.status === "needs-auth") add("Sign in", "login");
      if (p.actions.includes("reconnect") && sv.status !== "disabled") add("Reconnect", "reconnect");
      if (p.actions.includes("enable") && sv.status === "disabled") add("Enable", "enable");
      else if (p.actions.includes("disable") && sv.status !== "disabled") add("Disable", "disable");
      row.append(dot, main, btns);
      list.appendChild(row);
    }
  }
  refresh.onclick = () => load();
  await load();
}

// Paste to write: a paste outside a text field (after a click in the conversation, for example)
// goes to the message box, as typing does. Pictures and files become attachments.
document.addEventListener("paste", (e) => {
  const t = e.target;
  if (t.closest?.("input, textarea, select, [contenteditable=''], [contenteditable=true]") || text.contains(t)) return;
  if ($("composer").hidden || text.disabled || document.querySelector(".lightbox, .mcp-back")) return;
  const files = [...(e.clipboardData?.files || [])];
  const pasted = e.clipboardData?.getData("text/plain") ?? "";
  if (!files.length && !pasted) return;
  e.preventDefault();
  text.focus();
  if (files.length) addFiles(files);
  else {
    const at = text.value.length;
    text.value = text.value + pasted;
    text.setSelectionRange(at + pasted.length, at + pasted.length);
    text.dispatchEvent(new Event("input")); // the box grows, and the draft is saved
  }
});

// --- completion ----------------------------------------------------------------------------------
// As in Claude Code: "/" for commands and skills (at the start, or after a space or a line break
// in the message), "@" for the files and folders of the session's folder (Claude Code attaches the
// file), and "~/", "./" or "/…" for any path. Inside the message, "/abc" can also start a path: when
// no command or skill matches, the menu lists paths. The daemon gives the lists (complete.ts).

const acBox = $("ac");
let ac = null; // { kind: "cmd" | "file" | "path", from, to, query, items, sel }
let acSeq = 0, acTimer = null;
const cmdCache = new Map(); // "cwd\0session" → Promise<commands>

const acCwd = () => newCwd || sess?.cwd || startedIn;

// The word at the cursor that asks for completion, or null.
function acToken() {
  const at = text.selectionStart;
  if (at !== text.selectionEnd) return null;
  const before = text.value.slice(0, at);
  let m = before.match(/(^|\s)\/([^\s/]*)$/);
  if (m) return { kind: "cmd", from: at - m[2].length - 1, to: at, query: m[2] };
  m = before.match(/(^|\s)@([^\s@]*)$/);
  if (m) return { kind: "file", from: at - m[2].length - 1, to: at, query: m[2] };
  m = before.match(/(^|\s)(~\S*|\.\.?\/\S*|\/\S*)$/);
  if (m) return { kind: "path", from: at - m[2].length, to: at, query: m[2] === "~" ? "~/" : m[2] };
  return null;
}

function acUpdate() {
  clearTimeout(acTimer);
  const t = acToken();
  const cwd = acCwd();
  if (!t || !cwd) return acClose();
  acTimer = setTimeout(() => acLoad(t, cwd), t.kind === "cmd" ? 0 : 90);
}

async function acLoad(t, cwd) {
  const seq = ++acSeq;
  let items = [];
  try {
    if (t.kind === "cmd") {
      // The commands of the agent in the picker (for Codex: its skills).
      const agent = agentPick.value;
      const key = cwd + "\0" + (newCwd ? "" : current || "") + "\0" + agent;
      if (!cmdCache.has(key)) {
        acShow(t, null); // "Loading…" the first time (Claude Code starts to tell its list)
        const q = new URLSearchParams({ cwd, agent });
        if (!newCwd && current) q.set("session", current);
        const p = fetch(`/complete/commands?${q}`).then((r) => r.json()).then((j) => j.commands || []);
        cmdCache.set(key, p);
        // An empty or failed list is asked for again next time.
        p.then((list) => { if (!list.length) cmdCache.delete(key); }, () => cmdCache.delete(key));
      }
      const all = await cmdCache.get(key);
      // Tether's own commands, for every agent: they open a panel here, they do not go to the agent.
      const own = TETHER_COMMANDS.filter((c) => cmdScore(c, t.query.toLowerCase()) < Infinity).map((c) => ({ label: "/" + c.name, desc: c.description.replace("AGENT", AGENT_NAMES[agent]), group: "Tether", icon: "cmd", insert: "", action: c.name }));
      if (!all.length && !own.length) return acShow(t, [], agent === "agy" ? "Antigravity's commands show after its first message here." : agent === "codex" ? "Codex has no skills in this folder." : "No command or skill matches.");
      const q = t.query.toLowerCase();
      const rank = (c) => cmdScore(c, q);
      // Your own skills (user and project) first, then Claude Code's commands, then plugin skills
      // ("plugin:skill"). Grouped when nothing is typed; one list, best match first, when something is.
      const kind = (c) => (c.builtin ? 1 : c.name.includes(":") ? 2 : 0);
      const GROUP = ["Your skills", "Commands", "Plugins"];
      items = all
        .map((c) => [rank(c), c])
        .filter(([r]) => r < Infinity)
        .sort((a, b) => (q ? a[0] - b[0] : 0) || kind(a[1]) - kind(b[1]) || a[1].name.localeCompare(b[1].name))
        .slice(0, q ? 80 : 1000)
        .map(([, c]) => ({ label: "/" + c.name, hint: c.hint, desc: c.description, group: q ? "Commands and skills" : GROUP[kind(c)], icon: c.builtin ? "cmd" : "skill", insert: "/" + c.name + " " }));
      // The agent's own command with a Tether command's name (Claude Code's /mcp is a terminal menu).
      items = [...own, ...items.filter((it) => !TETHER_COMMANDS.some((c) => it.label === "/" + c.name))];
      // Inside the message and no command matches: the person may be typing a path ("/Users").
      if (!items.length && t.from > 0 && t.query) {
        const j = await (await fetch(`/complete/path?${new URLSearchParams({ cwd, p: "/" + t.query })}`)).json();
        items = (j.entries || []).map((e) => ({ label: e.name + (e.dir ? "/" : ""), group: "/", icon: e.dir ? "dir" : "file", insert: "/" + e.name + (e.dir ? "/" : " "), more: e.dir }));
      }
    } else if (t.kind === "file") {
      const j = await (await fetch(`/complete/files?${new URLSearchParams({ cwd, q: t.query })}`)).json();
      items = (j.files || []).filter((f) => f.path !== t.query).map((f) => ({ label: f.path, group: "Files in " + home(cwd), icon: f.dir ? "dir" : "file", insert: "@" + f.path + (f.dir ? "" : " "), more: f.dir }));
    } else {
      const j = await (await fetch(`/complete/path?${new URLSearchParams({ cwd, p: t.query })}`)).json();
      const folder = t.query.endsWith("/") ? t.query : t.query.slice(0, t.query.lastIndexOf("/") + 1);
      items = (j.entries || []).map((e) => ({ label: e.name + (e.dir ? "/" : ""), group: folder || "./", icon: e.dir ? "dir" : "file", insert: folder + e.name + (e.dir ? "/" : " "), more: e.dir }));
    }
  } catch {
    items = [];
  }
  if (seq !== acSeq) return;
  const now = acToken();
  if (!now || now.kind !== t.kind || now.from !== t.from) return acClose();
  acShow(now, items);
}

// How well a command matches what the person typed: lower is better, Infinity is no match.
// Hyphens and colons do not count ("updatebranch" finds "update-branch"), the part after
// "plugin:" counts alone, and small typos are forgiven (a letter missing, extra, wrong or swapped).
const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

// The letters of q in order in s, close together: the shortest stretch of s that holds them is
// at most a third longer than q. Returns that stretch's length, or 0.
function inOrder(s, q) {
  let best = 0;
  for (let start = s.indexOf(q[0]); start >= 0; start = s.indexOf(q[0], start + 1)) {
    let i = 0, j = start;
    for (; j < s.length && i < q.length; j++) if (s[j] === q[i]) i++;
    if (i === q.length && (!best || j - start < best)) best = j - start;
  }
  return best && best <= Math.ceil(q.length * 1.34) ? best : 0;
}

// Edits from a to b (insert, delete, change, swap two letters), stopping early above max.
function edits(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev2 = null, prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let low = i;
    for (let j = 1; j <= b.length; j++) {
      let d = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (prev2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, prev2[j - 2] + 1);
      row.push(d);
      low = Math.min(low, d);
    }
    if (low > max) return max + 1;
    prev2 = prev;
    prev = row;
  }
  return prev[b.length];
}

function cmdScore(c, typed) {
  const q = norm(typed);
  if (!q) return 0;
  const names = [norm(c.name), norm(c.name.split(":").pop())];
  if (names.some((n) => n === q)) return -1;
  if (names.some((n) => n.startsWith(q))) return 0;
  if (names.some((n) => n.includes(q))) return 1;
  const tol = q.length <= 3 ? 0 : q.length <= 6 ? 1 : 2;
  if (tol) {
    let best = tol + 1;
    // Against the start of the name (the person is still typing) and the whole name.
    for (const n of names) for (const len of [q.length - 1, q.length, q.length + 1, n.length]) if (len > 0) best = Math.min(best, edits(q, n.slice(0, len), tol));
    if (best <= tol) return 2 + best / 10;
  }
  if (q.length >= 4) {
    const span = Math.min(...names.map((n) => inOrder(n, q) || Infinity));
    if (span < Infinity) return 3 + (span - q.length) / 10;
  }
  if (typed.length >= 3 && c.description.toLowerCase().includes(typed.toLowerCase())) return 4;
  return Infinity;
}

// Tether's own "/" commands (they open a panel in the page).
const TETHER_COMMANDS = [{ name: "mcp", description: "MCP servers of AGENT: status, reconnect, enable or disable", builtin: true }];

const AC_ICON = {
  cmd: '<path d="M10 20 14 4"/>',
  skill: '<path d="M12 3l2.5 5.5L20 9l-4 4 1 6-5-3-5 3 1-6-4-4 5.5-.5z"/>',
  file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>',
  dir: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
};

function acShow(t, items, empty) {
  ac = { ...t, items: items || [], sel: 0, loading: !items };
  acBox.hidden = false;
  text.setAttribute("aria-expanded", "true");
  if (!items) return acBox.replaceChildren(el("div", "ac-note", "Loading…"));
  if (!items.length) return acBox.replaceChildren(el("div", "ac-note", empty ?? (t.kind === "cmd" ? "No command or skill matches." : "Nothing matches.")));
  const out = [];
  let group = null;
  items.forEach((it, i) => {
    if (it.group !== group) out.push(el("div", "ac-head", (group = it.group)));
    const row = el("div", "ac-row");
    row.id = "ac-" + i;
    row.setAttribute("role", "option");
    const ic = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    ic.setAttribute("viewBox", "0 0 24 24");
    ic.setAttribute("fill", "none");
    ic.setAttribute("stroke", "currentColor");
    ic.setAttribute("stroke-width", "2");
    ic.setAttribute("stroke-linecap", "round");
    ic.setAttribute("stroke-linejoin", "round");
    ic.innerHTML = AC_ICON[it.icon];
    row.append(ic, el("span", "ac-name", it.label));
    if (it.hint) row.appendChild(el("span", "ac-hint", it.hint));
    if (it.desc) row.appendChild(el("span", "ac-desc", it.desc));
    row.title = it.desc || it.label;
    row.onmousedown = (e) => { e.preventDefault(); acAccept(i); };
    row.onmousemove = () => { if (ac && ac.sel !== i) { ac.sel = i; acMark(); } };
    out.push(row);
  });
  acBox.replaceChildren(...out);
  acMark();
}

function acMark() {
  for (const r of acBox.querySelectorAll(".ac-row")) r.setAttribute("aria-selected", String(r.id === "ac-" + ac.sel));
  const cur = $("ac-" + ac.sel);
  cur?.scrollIntoView({ block: "nearest" });
  if (cur) text.setAttribute("aria-activedescendant", cur.id);
}

function acClose() {
  clearTimeout(acTimer);
  acSeq++;
  ac = null;
  acBox.hidden = true;
  text.setAttribute("aria-expanded", "false");
  text.removeAttribute("aria-activedescendant");
}

function acAccept(i) {
  const it = ac?.items[i];
  if (!it) return;
  if (it.action) {
    // A Tether command: take its word out of the box and open its panel.
    const v = text.value;
    text.value = v.slice(0, ac.from) + v.slice(ac.to);
    text.setSelectionRange(ac.from, ac.from);
    grow();
    acClose();
    if (it.action === "mcp") openMcp();
    return;
  }
  const v = text.value;
  text.value = v.slice(0, ac.from) + it.insert + v.slice(ac.to);
  const at = ac.from + it.insert.length;
  text.setSelectionRange(at, at);
  grow();
  acClose();
  // A folder: go on into it.
  if (it.more) acUpdate();
  text.focus();
}

// Keys while the menu is open. Returns true when it used the key.
function acKey(e) {
  if (!ac || acBox.hidden || e.isComposing) return false;
  const n = ac.items.length;
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    if (!n) return false;
    e.preventDefault();
    ac.sel = (ac.sel + (e.key === "ArrowDown" ? 1 : -1) + n) % n;
    acMark();
    return true;
  }
  if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
    // While the list still loads, Enter does not send the half-typed command.
    if (!n && ac.loading) {
      e.preventDefault();
      return true;
    }
    if (!n) return false;
    e.preventDefault();
    acAccept(ac.sel);
    return true;
  }
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    acClose();
    return true;
  }
  return false;
}

text.setAttribute("aria-autocomplete", "list");
text.setAttribute("aria-controls", "ac");
text.addEventListener("input", acUpdate);
text.addEventListener("click", acUpdate);
text.addEventListener("keyup", (e) => { if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End") acUpdate(); });
text.addEventListener("blur", () => setTimeout(() => { if (document.activeElement !== text) acClose(); }, 120));
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && run?.busy) { e.preventDefault(); stop(); }
});
$("stop").onclick = stop;

// One button: Send when there is something to send (while Claude Code works, it goes to the queue);
// Stop while Claude Code works and the box is empty. Esc stops too.
function sendOrStop() {
  const working = !!run?.busy;
  const stopNow = working && !canSend();
  $("stop").hidden = !stopNow;
  $("go").hidden = stopNow;
  $("go").disabled = text.disabled || !canSend();
  const tip = working ? "Add to the queue (Enter)" : "Send (Enter)";
  $("go").title = tip;
  $("go").setAttribute("aria-label", working ? "Add to the queue" : "Send");
}

// --- attachments ---------------------------------------------------------------------------------
// Pictures and files, pasted, dropped or picked, as in Claude Code. Each one uploads at once
// (attach.ts); the message names them. Pictures go to Claude Code as pictures; other files stay on
// the Mac and Claude Code reads them from there.

const IMG = /^image\/(png|jpeg|gif|webp)$/;
// The API takes pictures of at most 5 MB, and sees no more than about this many pixels per side.
const MAX_SIDE = 2000, MAX_IMG = 3.5 * 1024 * 1024;
let atts = []; // { key, name, mime, url?, id?, state: "up" | "ok" | "err", error?, done }

const canSend = () => !!text.value.trim() || atts.length > 0;

// A large picture gets smaller before it goes (as Claude Code does).
async function shrink(file) {
  if (!IMG.test(file.type) || file.type === "image/gif") return file;
  let bmp;
  try { bmp = await createImageBitmap(file); } catch { return file; }
  const scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  if (scale === 1 && file.size <= MAX_IMG) return file;
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * scale);
  c.height = Math.round(bmp.height * scale);
  c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
  const encode = (type, q) => new Promise((r) => c.toBlob(r, type, q));
  let blob = await encode(file.type === "image/png" ? "image/png" : "image/jpeg", 0.9);
  if (!blob || blob.size > MAX_IMG) blob = await encode("image/jpeg", 0.85);
  if (!blob) return file;
  const name = blob.type === "image/jpeg" ? (file.name || "image").replace(/\.\w+$/, "") + ".jpg" : file.name;
  return new File([blob], name, { type: blob.type });
}

function addFiles(list) {
  for (const f of list) {
    const a = { key: Math.random().toString(36).slice(2), name: f.name || "file", mime: f.type, state: "up", draft: draftFor };
    if (IMG.test(f.type)) a.url = URL.createObjectURL(f);
    a.done = (async () => {
      const file = await shrink(f);
      const r = await fetch("/attachments", {
        method: "POST",
        headers: { "x-tether": "1", "content-type": file.type || "application/octet-stream", "x-name": encodeURIComponent(file.name || "file") },
        body: file,
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.message || `Error ${r.status}`);
      Object.assign(a, { id: j.id, name: j.name, state: "ok" });
    })()
      .catch((e) => {
        a.state = "err";
        a.error = e.message || String(e);
        setStatus(`${a.name}: ${a.error}`, true);
      })
      .finally(() => {
        renderTray();
        saveDraftOf(a.draft);
      });
    atts.push(a);
  }
  renderTray();
}

function renderTray() {
  const tray = $("tray");
  tray.hidden = !atts.length;
  tray.replaceChildren(...atts.map((a) => {
    const c = el("div", "chip " + a.state + (a.url ? " pic" : ""));
    c.title = a.state === "err" ? `${a.name}: ${a.error}` : a.name;
    if (a.url) {
      const img = el("img");
      img.src = a.url;
      img.alt = a.name;
      // A click shows the picture large, as in Claude Code.
      img.onclick = () => showPicture(a.url);
      c.appendChild(img);
    } else c.append(fileIcon(), el("span", "name", a.name));
    const x = el("button", "x", "×");
    x.type = "button";
    x.setAttribute("aria-label", `Remove ${a.name}`);
    x.onclick = () => {
      atts = atts.filter((b) => b !== a);
      if (a.url?.startsWith("blob:")) URL.revokeObjectURL(a.url);
      renderTray();
      saveDraft();
      text.focus();
    };
    c.appendChild(x);
    return c;
  }));
  sendOrStop();
}

function fileIcon() {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 24 24");
  s.setAttribute("fill", "none");
  s.setAttribute("stroke", "currentColor");
  s.setAttribute("stroke-width", "2");
  s.setAttribute("stroke-linecap", "round");
  s.setAttribute("stroke-linejoin", "round");
  s.innerHTML = '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>';
  return s;
}

// A message from the person, as in the Endless chat: a bubble on the right, its pictures and files
// above it, and a long text folded at seven lines.
function userMessage(text, pics, files, voice) {
  const d = el("div", "msg-user");
  if (pics.length || files.length) d.appendChild(attachView(pics, files));
  if (text) {
    const b = el("div", "bubble");
    const t = el("div", "btext", text);
    b.appendChild(t);
    if (voice) voiceMark(t);
    d.appendChild(b);
    d.appendChild(msgActions("user", text));
    requestAnimationFrame(() => {
      b.classList.add("folded");
      if (t.scrollHeight <= t.clientHeight + 2) return b.classList.remove("folded");
      const more = el("button", "more", "Show more");
      more.type = "button";
      more.setAttribute("aria-expanded", "false");
      more.onclick = () => {
        const open = b.classList.toggle("folded");
        more.textContent = open ? "Show more" : "Show less";
        more.setAttribute("aria-expanded", String(!open));
      };
      b.appendChild(more);
    });
  }
  return d;
}

// The pictures and files of a message: thumbnails (a click shows the picture large) and file names.
function attachView(pics, files) {
  const box = el("div", "atts");
  for (const src of pics) {
    const b = el("button", "pic");
    b.type = "button";
    b.setAttribute("aria-label", "Show the picture");
    const img = el("img");
    img.src = src;
    img.alt = "";
    img.loading = "lazy";
    b.appendChild(img);
    b.onclick = () => showPicture(src);
    box.appendChild(b);
  }
  for (const f of files) {
    const c = el("span", "chip ok");
    c.title = f.title || f.name;
    c.append(fileIcon(), el("span", "name", f.name));
    box.appendChild(c);
  }
  return box;
}

function showPicture(src) {
  const o = el("div", "lightbox");
  o.setAttribute("role", "dialog");
  o.setAttribute("aria-label", "Picture");
  const img = el("img");
  img.src = src;
  o.appendChild(img);
  const close = () => { o.remove(); document.removeEventListener("keydown", esc, true); };
  const esc = (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
  o.onclick = close;
  document.addEventListener("keydown", esc, true);
  document.body.appendChild(o);
}

$("attach").onclick = () => $("files").click();
$("files").onchange = () => {
  addFiles([...$("files").files]);
  $("files").value = "";
  text.focus();
};
text.addEventListener("paste", (e) => {
  const files = [...(e.clipboardData?.files || [])];
  if (!files.length) return;
  e.preventDefault();
  addFiles(files);
});
const dock = $("composer");
dock.addEventListener("dragover", (e) => {
  if (![...(e.dataTransfer?.types || [])].includes("Files")) return;
  e.preventDefault();
  form.classList.add("drop");
});
dock.addEventListener("dragleave", (e) => { if (!dock.contains(e.relatedTarget)) form.classList.remove("drop"); });
dock.addEventListener("drop", (e) => {
  form.classList.remove("drop");
  if (!e.dataTransfer?.files?.length) return;
  e.preventDefault();
  addFiles([...e.dataTransfer.files]);
  text.focus();
});

// --- voice ---------------------------------------------------------------------------------------

function voiceMark(node) {
  const m = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  m.setAttribute("viewBox", "0 0 24 24");
  m.setAttribute("class", "mic");
  m.setAttribute("fill", "none");
  m.setAttribute("stroke", "currentColor");
  m.setAttribute("stroke-width", "2.2");
  m.setAttribute("stroke-linecap", "round");
  m.innerHTML = '<path d="M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4"/>';
  m.setAttribute("aria-label", "Said by voice");
  node.prepend(m);
}

// Is the voice's conversation the one on screen?
function voiceHere() {
  return !!vt && (vt.session_id ? current === vt.session_id : !current && newCwd === vt.cwd);
}

// The strip says where the voice is when another conversation is on screen, with a way back.
function voiceWhere() {
  const b = $("vwhere");
  const away = voiceOn() && vt && !voiceHere();
  b.hidden = !away;
  if (away) b.textContent = `Voice in “${vt.title || "a new session"}” · Go there`;
}
$("vwhere").onclick = () => {
  if (!vt) return;
  if (vt.session_id) open(vt.session_id, true);
  else newSession(vt.cwd, true);
};

// The conversation that the mic would talk to now.
function voiceTarget() {
  return { session_id: newCwd ? null : current, cwd: newCwd || sess?.cwd || startedIn, title: sess?.title, ...selection(), native: EMBED === "vscode" };
}

// target: the conversation to talk to (a restart with another voice keeps the voice's own).
function talk(target) {
  if (voiceOn() && !target) return stopVoice();
  const t = target ?? voiceTarget();
  if (!t.cwd || (!target && $("talk").disabled)) return;
  vt = t;
  setStatus("");
  stopReading(); // two voices at once cannot be followed
  stopDictation(true); // and the Mac has one microphone for both
  startVoice(
    // VS Code tabs cannot use the microphone: there the daemon uses the Mac's own (macaudio.ts).
    { agent: t.agent, model: t.model, cwd: t.cwd, session_id: t.session_id ?? undefined, title: t.title, native: EMBED === "vscode" },
    {
      onChange: () => { compose(); voiceWhere(); },
      onNotice: (msg, isError) => setStatus(msg, isError),
      // The words that went to the agent show at once, as a typed message does: only in the
      // voice's own conversation.
      onHeard: (said) => {
        if (!voiceHere()) return;
        const bubble = userMessage(said, [], [], true);
        bubble.classList.add("pending");
        pending.push({ text: said.trim(), node: bubble });
        conv.appendChild(bubble);
        $("empty")?.remove();
        stampDays();
        scroller.scrollTop = scroller.scrollHeight;
      },
      // A new session started by voice: open it when its page is on screen (keep the words), else
      // only remember it.
      onSession: (id) => {
        const here = voiceHere();
        vt = { ...vt, session_id: id };
        if (here) {
          const keep = pending;
          open(id, true, true);
          startedIn = t.cwd;
          pending = keep;
          for (const p of pending) conv.appendChild(p.node);
        }
        loadGroups();
        voiceWhere();
      },
    },
  );
}
$("talk").onclick = () => talk();

// --- dictation -----------------------------------------------------------------------------------
// The microphone button: speech to text only (the daemon's dictate.ts, an OpenAI transcription
// model). A click starts to record; a second click stops, and the words go into the message box at
// the cursor. Nothing is sent. Esc while it records cancels. The VS Code tab cannot use the
// microphone, so there the daemon records with the Mac's.
const MAX_DICTATION_MS = 8 * 60 * 1000;

function paintDictate() {
  const b = $("dictate");
  const st = dict?.state ?? "";
  b.dataset.state = st;
  b.setAttribute("aria-pressed", String(st === "rec"));
  b.title = st === "rec" ? "Stop and put the text in the message box (Esc cancels)" : st === "work" ? "Transcribing…" : "Dictate (speech to text)";
  b.setAttribute("aria-label", b.title);
  b.disabled = st === "work" || (!st && voiceOn());
}

async function dictPost(path, body, type, seconds) {
  const r = await fetch(path, { method: "POST", headers: { "x-tether": "1", ...(type ? { "content-type": type } : {}), ...(seconds ? { "x-seconds": String(seconds) } : {}) }, body });
  return readApiResponse(r, "Dictation failed");
}

function startDictation() {
  const d = { state: "rec", native: EMBED === "vscode" || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder !== "function", failed: false };
  dict = d;
  paintDictate();
  if ($("status").classList.contains("error")) setStatus("");
  d.started = (async () => {
    try {
      if (d.native) await dictPost("/dictation/start");
      else {
        d.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        d.chunks = [];
        d.rec = new MediaRecorder(d.stream);
        d.rec.ondataavailable = (e) => e.data.size && d.chunks.push(e.data);
        d.rec.start();
        d.recAt = Date.now();
      }
      d.timer = setTimeout(() => dict === d && stopDictation(), MAX_DICTATION_MS);
    } catch (e) {
      d.failed = true;
      d.stream?.getTracks().forEach((t) => t.stop());
      if (dict === d) {
        dict = null;
        paintDictate();
        setStatus(e?.name === "NotAllowedError" ? "The browser did not give the page the microphone." : e?.message || String(e), true);
      }
    }
  })();
}

async function stopDictation(cancel = false) {
  const d = dict;
  if (!d || d.state !== "rec") return;
  clearTimeout(d.timer);
  const release = () => d.stream?.getTracks().forEach((t) => t.stop());
  if (cancel) {
    dict = null;
    paintDictate();
    await d.started;
    if (d.failed) return;
    if (d.native) fetch("/dictation/stop?cancel=1", { method: "POST", headers: { "x-tether": "1" } }).catch(() => {});
    else { if (d.rec.state !== "inactive") d.rec.stop(); release(); }
    return;
  }
  d.state = "work";
  paintDictate();
  try {
    await d.started;
    if (d.failed) return;
    let j;
    if (d.native) j = await dictPost("/dictation/stop");
    else {
      const blob = await new Promise((resolve) => {
        d.rec.onstop = () => resolve(new Blob(d.chunks, { type: d.rec.mimeType || "audio/webm" }));
        d.rec.stop();
      });
      release();
      // The length, for the OpenAI spend meter.
      j = await dictPost("/transcribe", blob, blob.type || "audio/webm", d.recAt ? (Date.now() - d.recAt) / 1000 : 0);
    }
    if (dict !== d) return; // the person moved on (another session, voice mode)
    if (j.text) insertWords(j.text);
    else setStatus("No words were heard.", true);
  } catch (e) {
    release();
    if (dict === d) setStatus(e?.message || String(e), true);
  } finally {
    if (dict === d) { dict = null; paintDictate(); }
  }
}

// The words at the cursor, with a space on each side where they touch other words.
function insertWords(words) {
  const v = text.value;
  const a = text.selectionStart ?? v.length, b = text.selectionEnd ?? a;
  const before = v.slice(0, a), after = v.slice(b);
  const add = (before && !/\s$/.test(before) ? " " : "") + words + (after && !/^\s/.test(after) ? " " : "");
  text.value = before + add + after;
  text.focus();
  text.setSelectionRange(a + add.length, a + add.length);
  text.dispatchEvent(new Event("input"));
}

$("dictate").onclick = () => (dict ? stopDictation() : startDictation());
// Capture: Esc also stops the agent, and here it only cancels the recording.
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || dict?.state !== "rec") return;
  e.preventDefault();
  e.stopImmediatePropagation();
  stopDictation(true);
}, true);

// The voice picker. A change during a conversation restarts the voice with the new one; the
// session with Claude Code goes on as it is.
async function loadVoices() {
  const pick = $("vpick");
  try {
    const j = await (await fetch("/talk/voices")).json();
    const mine = j.voices.includes(chosenVoice()) ? chosenVoice() : j.default;
    pick.replaceChildren(...j.voices.map((name) => {
      const o = el("option", null, name);
      o.value = name;
      o.selected = name === mine;
      return o;
    }));
  } catch {
    pick.closest(".vpick").hidden = true;
  }
}
if (EMBED === "vscode") {
  // Zoom is VS Code's: Cmd +, Cmd − and Cmd 0 go to VS Code with the other shortcuts (below), and
  // the tab follows the window's zoom level. No zoom of the page's own, and no pinch.
  try { localStorage.removeItem("tether.zoom"); } catch {}
  // VS Code's shortcuts (Cmd B, Cmd P, Cmd Shift P, Ctrl Tab, F1…): the keys stop in this frame, so
  // the page gives them to the tab (vscode/src/app.ts), which presses them again where VS Code
  // listens. Keys that edit text or move in it stay here.
  const KEEP = new Set(["c", "v", "x", "a", "z", "y", "arrowleft", "arrowright", "arrowup", "arrowdown", "backspace", "delete", "home", "end", "pageup", "pagedown", "enter", "escape", "meta", "control", "shift", "alt"]);
  document.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || e.isComposing) return;
    const fkey = /^F\d{1,2}$/.test(e.key);
    if (!fkey && !(e.metaKey || e.ctrlKey)) return;
    const k = e.key.toLowerCase();
    if (!fkey && KEEP.has(k)) return;
    // The page's own: Cmd F (find in the conversation), and Cmd G while its find bar is open.
    // Cmd Shift F (VS Code's search) and the rest go to VS Code.
    if (k === "f" && !e.shiftKey && !e.altKey) return;
    if (k === "g" && !$("find").hidden) return;
    e.preventDefault();
    parent.postMessage({ type: "key", key: e.key, code: e.code, keyCode: e.keyCode, shiftKey: e.shiftKey, altKey: e.altKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey, repeat: e.repeat }, "*");
  });
  // Links leave the tab: the extension opens them in the browser.
  document.addEventListener("click", (e) => {
    const a = e.target.closest?.("a[href]");
    if (!a || a.origin === location.origin || !/^https?:$/.test(a.protocol)) return;
    e.preventDefault();
    parent.postMessage({ type: "open", url: a.href }, "*");
  });
}
$("vpick").onchange = () => {
  chooseVoice($("vpick").value);
  if (!voiceOn()) return compose();
  // The same conversation, with the new voice (also when another conversation is on screen).
  const again = vt;
  stopVoice();
  setTimeout(() => talk(again), 300);
};
loadVoices();
$("hang").onclick = () => stopVoice();
$("mute").onclick = () => toggleMute();
$("share").onclick = () => {
  if (EMBED !== "vscode") return shareScreen();
  // The browser page starts the voice again in the same conversation, with the screen.
  const t = vt;
  if (!t) return;
  const q = new URLSearchParams(t.session_id ? { session: t.session_id, video: "1" } : { cwd: t.cwd, video: "1" });
  stopVoice();
  parent.postMessage({ type: "open", url: `${location.origin}/?${q}` }, "*");
  setStatus("The voice continues in your browser, with your screen. Press “Share your screen and talk” there.");
};
// ?video=1 (from the VS Code tab): one click starts the voice and the screen picker (browsers allow
// the picker only in a click).
$("shareStart").onclick = () => {
  $("shareStart").hidden = true;
  const asked = askScreen();
  asked.catch(() => {});
  if (!voiceOn()) talk();
  shareScreen(asked);
};
document.addEventListener("keydown", (e) => {
  if (e.target.closest?.("input, textarea, select") || e.metaKey || e.ctrlKey || e.altKey) return;
  if ((e.key === "m" || e.key === "M") && voiceOn()) toggleMute();
});

function post(path, body) {
  return fetch(path, { method: "POST", headers: { "x-tether": "1", "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
}

async function stop() {
  if (current) await post(`/sessions/${current}/interrupt`);
}

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const msg = text.value.trim();
  // The picker's agent gets the message, in this conversation (no confirmation any more).
  if ((!msg && !atts.length) || text.disabled) return;
  // Tether's own command, typed and sent: open its panel, send nothing.
  if (msg === "/mcp" && !atts.length) {
    text.value = "";
    grow();
    saveDraft();
    return openMcp();
  }
  const cwd = newCwd || sess?.cwd || startedIn;
  if (!cwd) return setStatus("The folder of this session is not known yet. Try again in a moment.", true);
  if (atts.some((a) => a.state === "up")) {
    setStatus("Uploading…");
    await Promise.all(atts.map((a) => a.done));
  }
  if (atts.some((a) => a.state === "err")) return setStatus("An attachment did not upload. Remove it, then send again.", true);
  const sent = atts;
  atts = [];
  renderTray();
  text.value = "";
  grow();
  saveDraft();
  // A message that will wait shows in the queue, not in the conversation.
  const waits = !newCwd && queueLikely();
  setStatus(newCwd ? `Starting ${agentName()}…` : !waits && act && !run ? "Moving the session from VS Code…" : "");
  const bubble = userMessage(msg, sent.filter((a) => a.url).map((a) => a.url), sent.filter((a) => !a.url).map((a) => ({ name: a.name })));
  bubble.classList.add("pending");
  const show = () => {
    pending.push({ text: msg, node: bubble });
    conv.appendChild(bubble);
    $("empty")?.remove();
    stampDays();
    scroller.scrollTop = scroller.scrollHeight;
  };
  const hide = () => {
    bubble.remove();
    pending = pending.filter((p) => p.node !== bubble);
  };
  if (!waits) {
    show();
    expecting = Date.now();
    updateWorking();
  }
  const r = await post("/run", { cwd, session_id: newCwd ? undefined : current, text: msg, attachments: sent.map((a) => a.id), ...selection() }).catch(() => null);
  const j = r ? await r.json().catch(() => ({})) : { message: "The Tether daemon does not answer." };
  if (!r?.ok) {
    expecting = 0;
    updateWorking();
    hide();
    atts = [...sent, ...atts];
    renderTray();
    text.value = msg;
    saveDraft();
    grow();
    setStatus(j.message || `Error ${r?.status}`, true);
    return;
  }
  setStatus("");
  if (j.queued) {
    hide();
    if (j.session_id === current && !queue?.entries.some((e) => e.id === j.queued.id)) {
      queue = { ...(queue ?? emptyQueue()), entries: [...(queue?.entries ?? []), j.queued] };
      renderQueue();
    }
    return;
  }
  if (waits) show();
  if (newCwd) {
    // The new session has an id now: open it, and keep the message on screen until it is in the file.
    const keep = pending;
    open(j.session_id, true, true);
    startedIn = cwd;
    pending = keep;
    for (const p of pending) conv.appendChild(p.node);
    loadGroups();
  }
});

// A message sent from here shows at once; it leaves when the same text is in the transcript.
function settle(items) {
  for (const it of items) {
    if (it.kind !== "user" && it.kind !== "command") continue;
    // Spaces and line breaks do not count: Claude Code stores "/name args" without the line
    // breaks between the command and its text.
    const flat = (t) => t.replace(/\s+/g, " ").trim();
    const said = flat(it.kind === "command" ? `${it.name} ${it.args}` : it.text);
    const i = pending.findIndex((p) => flat(p.text) === said);
    if (i >= 0) { pending[i].node.remove(); pending.splice(i, 1); }
  }
  for (const p of pending) conv.appendChild(p.node);
  stampDays();
  updateWorking();
}

// When each day's first message was sent, centered above it ("Tue, Dec 1, 1:28 PM"), as in the
// Endless chat: always on the first message, then on each one sent on a later day than the message
// before it. A message with no time does not change the day; a message sent from here that is not
// in the transcript yet was sent now.
const dayOf = (d) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
function stampDays() {
  for (const s of conv.querySelectorAll(":scope > .daystamp")) s.remove();
  let previous;
  for (const n of conv.querySelectorAll(":scope > .msg-user")) {
    const at = n.dataset.ts ? new Date(n.dataset.ts) : n.classList.contains("pending") ? new Date() : null;
    if (!at || Number.isNaN(at.getTime())) continue;
    const day = dayOf(at);
    if (day !== previous) n.before(dayStamp(at));
    previous = day;
  }
}

function dayStamp(at) {
  const other = at.getFullYear() !== new Date().getFullYear();
  const t = el("time", "daystamp", new Intl.DateTimeFormat("en-US", {
    weekday: "short", month: "short", day: "numeric", ...(other ? { year: "numeric" } : {}), hour: "numeric", minute: "2-digit",
  }).format(at));
  t.dateTime = at.toISOString();
  t.title = at.toLocaleString();
  return t;
}

function newSession(cwd, push) {
  if (push) history.pushState(null, "", `/?cwd=${encodeURIComponent(cwd)}`);
  saveDraft();
  es?.close(); es = null;
  current = null; sess = null; act = null; run = null; pending = [];
  paintHeaderPr();
  resetQueue();
  stopReading();
  stopDictation(true);
  closeFind();
  $("findBtn").hidden = true;
  newCwd = cwd;
  // Measure the draft only after layout exists; hidden textareas report scrollHeight = 0.
  $("composer").hidden = false;
  loadDraft();
  renderGroups();
  nodes.clear();
  conv.replaceChildren();
  const empty = el("div", "empty");
  empty.id = "empty";
  empty.append(el("h2", null, "New session"), el("p", null, `Your selected agent starts in ${home(cwd)} when you send the first message.`));
  conv.appendChild(empty);
  $("title").textContent = "New session";
  document.title = "New session · Tether";
  $("where").textContent = home(cwd);
  $("act").hidden = true;
  setStatus("");
  compose();
  text.focus();
}

// --- queue ---------------------------------------------------------------------------------------
// "Up next", as in the Endless chat: messages that wait for Claude Code to finish. The daemon keeps
// the queue (queue.ts) and sends one message after each turn; this page shows it and changes it.

const QICON = {
  up: '<path d="M12 19V5M5 12l7-7 7 7"/>',
  down: '<path d="M12 5v14M19 12l-7 7-7-7"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
  remove: '<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6"/>',
};
const PAUSED = {
  stopped: "Paused because you stopped the reply",
  failed: "Paused because a message could not be sent",
  busy: "Paused because the session is still busy",
  restored: "Paused after you restored a message",
  restarted: "Paused because Tether restarted",
};
let editing = null; // the id of the entry in the editor

const emptyQueue = () => ({ entries: [], paused: false, reason: null, sending: false, error: null });

function resetQueue() {
  queue = null;
  editing = null;
  hideToast();
  renderQueue();
}

// Will the daemon put a message in the queue? (It decides; this only keeps the page calm.)
function queueLikely() {
  const handoff = act && !run && act.entrypoint === "claude-vscode" && act.status === "idle";
  return !!(run?.busy || run?.asks?.length || (act && !run && !handoff) || queue?.entries.length || queue?.sending);
}

function say(msg) {
  const s = $("qsay");
  s.textContent = "";
  requestAnimationFrame(() => (s.textContent = msg));
}

async function queueOp(op, args, done) {
  if (!current) return;
  const id = current;
  const r = await post(`/sessions/${id}/queue`, { op, ...args }).catch(() => null);
  const j = r ? await r.json().catch(() => ({})) : { message: "The Tether daemon does not answer." };
  if (!r?.ok) {
    setStatus(j.message || `Error ${r?.status}`, true);
    return false;
  }
  if (id === current && j.entries) {
    queue = j;
    renderQueue();
    compose();
  }
  if (done) say(done);
  return j;
}

function qbutton(kind, label, onclick, disabled) {
  const b = el("button", "qicon");
  b.type = "button";
  b.title = label;
  b.setAttribute("aria-label", label);
  b.disabled = !!disabled;
  b.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${QICON[kind]}</svg>`;
  b.onclick = onclick;
  return b;
}

// Send now stops the reply that runs here; Tether cannot stop VS Code or a terminal.
function canSendNow() {
  return !(act && !run && !(act.entrypoint === "claude-vscode" && act.status === "idle"));
}

function renderQueue() {
  const box = $("queue");
  const q = queue;
  const entries = q?.entries ?? [];
  if (editing && !entries.some((e) => e.id === editing)) editing = null;
  if (!entries.length && !editing) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  // Keep what the person types in the editor when the queue changes under it.
  const draft = box.querySelector(".qedit textarea")?.value;
  box.hidden = false;
  const head = el("div", "qhead");
  const label = editing ? "Editing message" : q.paused ? PAUSED[q.reason] ?? "Paused" : `Up next · ${entries.length}`;
  head.appendChild(el("span", "qlabel", label));
  if (editing) {
    const c = el("button", "qbtn", "Cancel");
    c.type = "button";
    c.onclick = () => {
      editing = null;
      renderQueue();
      queueOp("edit_cancel", {}, "Queue updated");
      text.focus();
    };
    head.appendChild(c);
  } else {
    const b = el("button", "qbtn", q.paused ? "Continue queue" : "Pause queue");
    b.type = "button";
    b.onclick = () => queueOp(q.paused ? "resume" : "pause", {}, "Queue updated");
    head.appendChild(b);
  }
  const parts = [head];
  if (q.error) parts.push(el("div", "qerr", `Could not send a queued message. It is back in the queue. ${q.error}`));
  const list = el("div", "qlist");
  list.setAttribute("role", "list");
  list.setAttribute("aria-label", "Up next");
  entries.forEach((e, i) => {
    const row = el("div", "qitem" + (q.paused ? " paused" : ""));
    row.setAttribute("role", "listitem");
    if (e.id === editing) {
      row.classList.add("qedit");
      const ta = el("textarea");
      ta.rows = 2;
      ta.value = draft ?? e.text;
      ta.setAttribute("aria-label", "Queued message");
      const save = el("button", "qbtn strong", "Save changes");
      save.type = "button";
      const commit = async () => {
        const t = ta.value.trim();
        if (!t && !e.attachments?.length) return;
        if (await queueOp("edit", { id: e.id, text: t }, "Queue updated")) {
          editing = null;
          renderQueue();
          text.focus();
        }
      };
      save.onclick = commit;
      ta.addEventListener("keydown", (k) => {
        if (k.key === "Enter" && !k.shiftKey && !k.isComposing) { k.preventDefault(); commit(); }
        if (k.key === "Escape") { k.preventDefault(); k.stopPropagation(); head.querySelector("button").click(); }
      });
      row.append(ta, save);
      list.appendChild(row);
      requestAnimationFrame(() => { if (document.activeElement !== ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); } });
      return;
    }
    const files = e.attachments || [];
    const more = files.length ? `${files.length} attachment${files.length > 1 ? "s" : ""}` : "";
    const t = el("p", "qtext", e.text || more);
    if (e.text && more) t.appendChild(el("span", "qmore", ` · ${more}`));
    t.title = [e.text, ...files.map((f) => f.name)].filter(Boolean).join("\n");
    const acts = el("div", "qacts");
    if (entries.length > 1) {
      acts.append(
        qbutton("up", "Move up", () => queueOp("move", { id: e.id, delta: -1 }, `Message moved to position ${i}`), i === 0 || !!editing),
        qbutton("down", "Move down", () => queueOp("move", { id: e.id, delta: 1 }, `Message moved to position ${i + 2}`), i === entries.length - 1 || !!editing),
      );
    }
    acts.append(
      qbutton("edit", "Edit queued message", async () => {
        if (await queueOp("edit_start", { id: e.id }, "Queue paused for editing")) {
          editing = e.id;
          renderQueue();
        }
      }, !!editing),
      qbutton("remove", "Remove queued message", async () => {
        if (await queueOp("remove", { id: e.id }, "Queued message removed")) {
          const u = { entry: e, index: i, session: current, cwd: sess?.cwd || startedIn };
          showToast("Queued message removed", "Undo", async () => {
            if (u.session !== current) return;
            await queueOp("restore", { agent: u.entry.agent, model: u.entry.model, id: u.entry.id, text: u.entry.text, attachments: u.entry.attachments, index: u.index, cwd: u.cwd }, "Message restored. Queue paused");
          });
        }
      }, !!editing),
    );
    const now = el("button", "qbtn", "Send now");
    now.type = "button";
    now.disabled = !!editing || !canSendNow();
    now.title = canSendNow() ? (steers() ? "Send it now: Claude reads it at its next step, and nothing stops" : run?.busy ? "Stop the reply and send this message next" : "Send this message next") : "Tether cannot stop Claude Code in VS Code or in a terminal";
    now.onclick = async () => {
      const j = await queueOp("send_now", { id: e.id }, steers() ? "Sent. Claude reads it at its next step" : run?.busy ? "Stopping the reply. This message goes next" : "Sending this message next");
      if (j?.steered) showSteered(j.steered);
    };
    row.append(t, acts, now);
    list.appendChild(row);
  });
  parts.push(list);
  box.replaceChildren(...parts);
}

// "Send now" while Claude Code works: the message goes into the running turn (queue.ts), and Claude
// reads it at its next step; nothing stops. Codex and Antigravity cannot take it, so their turn stops.
function steers() {
  return !!run?.busy && !run.asks?.length && (run.agent ?? "claude") === "claude";
}

// A message sent into the running turn: shown at once, as a sent message that waits, until the
// transcript has it (Claude Code writes it when it reads it).
function showSteered(e) {
  const bubble = userMessage(e.text, [], (e.attachments ?? []).map((a) => ({ name: a.name })));
  bubble.classList.add("pending");
  bubble.title = "Claude reads this message at its next step";
  pending.push({ text: e.text, node: bubble });
  conv.appendChild(bubble);
  stampDays();
  scroller.scrollTop = scroller.scrollHeight;
}

const toastTimers = {};
// id: "toast" (over the message box) or "ltoast" (the list's actions: at the foot of the list, also
// when no conversation is open).
function showToast(msg, actLabel, onAct, id = "toast") {
  const t = $(id);
  const hideToast = () => hideToastIn(id);
  t.replaceChildren(el("span", null, msg));
  if (actLabel) {
    const b = el("button", "qbtn strong", actLabel);
    b.type = "button";
    b.onclick = () => { hideToast(); onAct(); };
    t.appendChild(b);
  }
  const x = el("button", "qicon", "×");
  x.type = "button";
  x.setAttribute("aria-label", "Close");
  x.onclick = hideToast;
  t.appendChild(x);
  t.hidden = false;
  clearTimeout(toastTimers[id]);
  toastTimers[id] = setTimeout(hideToast, 15000);
}
function hideToastIn(id) {
  clearTimeout(toastTimers[id]);
  $(id).hidden = true;
}
const hideToast = () => hideToastIn("toast");
const listToast = (msg, actLabel, onAct) => showToast(msg, actLabel, onAct, "ltoast");

// --- questions -----------------------------------------------------------------------------------

// One question with its options, as Claude Code shows it. `pick(i)` makes the options buttons.
function questionBlock(q, opts) {
  const box = el("div", "qq");
  if (q.header) box.appendChild(el("span", "chip", q.header));
  box.appendChild(el("div", "qt", q.question));
  const list = el("div", "opts");
  q.options.forEach((label, i) => {
    const o = el(opts.pick ? "button" : "div", "opt" + (q.multiSelect ? " multi" : "") + (opts.chosen?.has(label) ? " chosen" : ""));
    if (opts.pick) { o.type = "button"; o.setAttribute("aria-pressed", "false"); o.onclick = () => opts.pick(i, o); }
    o.append(el("span", "tick"), el("span", "l", label));
    if (q.descriptions?.[i]) o.appendChild(el("span", "d", q.descriptions[i]));
    list.appendChild(o);
  });
  box.appendChild(list);
  return box;
}

const asQuestion = (q) => ({
  question: String(q.question ?? ""),
  header: String(q.header ?? ""),
  multiSelect: !!q.multiSelect,
  options: (q.options || []).map((o) => String(o?.label ?? o)),
  descriptions: (q.options || []).map((o) => String(o?.description ?? "")),
});

const waitingText = () => {
  const where = act && !run ? { "claude-vscode": " in VS Code", cli: " in the terminal" }[act.entrypoint] || "" : "";
  return `Waiting for an answer${where}.`;
};

// An AskUserQuestion call in the conversation, with the answer when there is one.
function questionRecord(it) {
  const card = el("div", "qcard" + (it.result ? "" : " open-q"));
  // The result reads: Your questions have been answered: "question"="answer", ...
  const answers = new Map();
  for (const m of (it.result?.text || "").matchAll(/"((?:[^"\\]|\\.)*)"="((?:[^"\\]|\\.)*)"/g)) answers.set(m[1], m[2]);
  for (const raw of it.input.questions) {
    const q = asQuestion(raw);
    const a = answers.get(q.question);
    const chosen = new Set(a == null ? [] : q.options.filter((o) => a === o || a.split(", ").includes(o)));
    card.appendChild(questionBlock(q, { chosen }));
    if (a != null && !chosen.size) {
      const own = el("div", "own");
      own.append(el("b", null, "Answer: "), document.createTextNode(a));
      card.appendChild(own);
    }
  }
  if (!it.result) card.appendChild(el("div", "foot waiting", waitingText())); else if (!answers.size) card.appendChild(el("div", "foot", it.result.text || "Not answered."));
  return card;
}

// --- questions and permission requests -----------------------------------------------------------

let askKey = "";
function renderAsks(asks) {
  const key = asks.map((a) => a.id).join(",");
  if (key === askKey) return;
  askKey = key;
  // A question that this page can answer shows only in the composer.
  document.body.classList.toggle("answering", asks.some((a) => a.kind === "question"));
  $("asks").replaceChildren(...asks.map(askCard));
  if (asks.length) scroller.scrollTop = scroller.scrollHeight;
}

function askCard(a) {
  const box = el("div", "ask");
  const reply = (body) => post(`/sessions/${current}/answer`, { ask_id: a.id, ...body });
  if (a.kind === "permission") {
    box.append(el("div", "q", `${agentName()} asks to use ${toolName(a.tool)}`), el("div", "what", a.what.replace(/`/g, "")));
    const why = el("input");
    why.type = "text";
    why.placeholder = "Optional: tell the agent what to do instead";
    const yes = el("button", "btn primary", "Allow"), no = el("button", "btn", "Deny");
    yes.onclick = () => reply({ allow: true });
    no.onclick = () => reply({ allow: false, text: why.value.trim() || undefined });
    why.addEventListener("keydown", (e) => { if (e.key === "Enter") no.click(); });
    const btns = el("div", "btns");
    btns.append(yes, no, why);
    box.appendChild(btns);
    return box;
  }
  // AskUserQuestion: one choice per question (several when multiSelect), or text of your own.
  box.classList.add("qcard");
  const picked = a.questions.map(() => new Set());
  const own = [];
  const submit = el("button", "btn primary", "Answer");
  const ready = () => a.questions.every((q, i) => picked[i].size || own[i].value.trim());
  const refresh = () => (submit.disabled = !ready());
  const send = () => {
    const answers = {};
    a.questions.forEach((q, i) => (answers[q.question] = own[i].value.trim() || [...picked[i]].join(", ")));
    reply({ allow: true, answers });
  };
  a.questions.forEach((q, i) => {
    const block = questionBlock(q, {
      pick: (k, button) => {
        const label = q.options[k];
        if (!q.multiSelect) {
          picked[i].clear();
          block.querySelectorAll(".opt").forEach((x) => x.setAttribute("aria-pressed", "false"));
        }
        if (picked[i].has(label)) picked[i].delete(label); else picked[i].add(label);
        button.setAttribute("aria-pressed", String(picked[i].has(label)));
        own[i].value = "";
        // One question with one choice: the click is the answer.
        if (a.questions.length === 1 && !q.multiSelect) send();
        refresh();
      },
    });
    const other = el("input");
    other.type = "text";
    other.placeholder = "Other: write your own answer";
    other.addEventListener("input", () => {
      if (other.value.trim()) { picked[i].clear(); block.querySelectorAll(".opt").forEach((x) => x.setAttribute("aria-pressed", "false")); }
      refresh();
    });
    other.addEventListener("keydown", (e) => { if (e.key === "Enter" && ready()) send(); });
    own[i] = other;
    block.appendChild(other);
    box.appendChild(block);
  });
  submit.onclick = send;
  const skip = el("button", "btn", "Skip");
  skip.onclick = () => reply({ allow: false, text: "The person skipped the question." });
  const btns = el("div", "btns");
  btns.append(submit, skip);
  box.appendChild(btns);
  refresh();
  return box;
}

// --- start ---------------------------------------------------------------------------------------

function fromUrl() {
  const p = new URLSearchParams(location.search);
  const id = p.get("session")?.replace(/^tether_/, ""), cwd = p.get("cwd");
  if (id && id !== current) open(id, false);
  else if (!id && cwd && cwd !== newCwd) newSession(cwd, false);
  if (p.get("video") === "1" && EMBED !== "vscode") {
    p.delete("video");
    history.replaceState(null, "", `/?${p}`);
    $("shareStart").hidden = !canShareScreen();
  }
  // ?voice=1 (the VS Code command "Talk"): start the voice once the page knows the folder.
  if (p.get("voice") === "1" && EMBED !== "vscode") {
    p.delete("voice");
    history.replaceState(null, "", `/?${p}`);
    const t0 = Date.now();
    const go = () => (!$("talk").disabled ? talk() : Date.now() - t0 < 5000 && setTimeout(go, 100));
    go();
  }
}
window.addEventListener("popstate", fromUrl);
await loadGroups();
fromUrl();
setInterval(loadLive, 3000);
setInterval(() => { if (!document.hidden && document.activeElement !== $("q")) loadGroups(); }, 20000);
loadLive();
