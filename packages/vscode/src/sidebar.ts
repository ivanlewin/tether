// The Tether sidebar: a search box over every session, in the activity bar.
// The webview never calls the daemon; it posts messages and this host does the fetches.
import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import { searchSessions, recentSessions, openSession, where, age, type Session } from "./sessions";

type FromWebview =
  | { type: "query"; seq: number; query: string }
  | { type: "open"; id: string }
  | { type: "installAgent" };

type Row = { id: string; title: string; meta: string; age: string; hits: { who: string; snippet: string }[] };

const WHO: Record<string, string> = { user: "You", assistant: "Claude", meta: "Title" };

export class SidebarProvider implements vscode.WebviewViewProvider {
  static readonly viewId = "tether.sessions";
  private view?: vscode.WebviewView;
  private sessions = new Map<string, Session>();
  private inflight?: AbortController;

  constructor(private readonly context: vscode.ExtensionContext) {}

  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [] };
    view.webview.html = html(randomBytes(16).toString("base64"));
    view.webview.onDidReceiveMessage((m: FromWebview) => this.onMessage(m));
    view.onDidChangeVisibility(() => view.visible && this.post({ type: "refresh" }));
  }

  refresh() {
    this.post({ type: "refresh" });
  }

  focusSearch() {
    this.post({ type: "focus" });
  }

  private post(m: unknown) {
    void this.view?.webview.postMessage(m);
  }

  private async onMessage(m: FromWebview) {
    if (m.type === "open") {
      const s = this.sessions.get(m.id);
      if (s) await openSession(this.context, s);
    } else if (m.type === "installAgent") {
      const t = vscode.window.createTerminal("Tether");
      t.show();
      t.sendText("tether install-agent");
    } else if (m.type === "query") {
      await this.runQuery(m.seq, m.query);
    }
  }

  private async runQuery(seq: number, query: string) {
    this.inflight?.abort();
    const ac = (this.inflight = new AbortController());
    try {
      const q = query.trim();
      const rows: Row[] = [];
      if (q) {
        for (const r of await searchSessions(q, ac.signal)) {
          this.sessions.set(r.id, r);
          rows.push({
            id: r.id,
            title: r.title,
            meta: `${where(r)} · ${r.hit_count} ${r.hit_count === 1 ? "hit" : "hits"}`,
            age: age(r.updated_at),
            hits: r.hits.slice(0, 2).map((h) => ({ who: h.kind === "tool" ? "Tool" : (WHO[h.role] ?? h.role), snippet: h.snippet })),
          });
        }
      } else {
        for (const s of await recentSessions(ac.signal)) {
          this.sessions.set(s.id, s);
          rows.push({ id: s.id, title: s.title, meta: where(s), age: age(s.updated_at), hits: [] });
        }
      }
      if (!ac.signal.aborted) this.post({ type: "results", seq, query: q, rows });
    } catch {
      if (!ac.signal.aborted) this.post({ type: "offline", seq });
    }
  }
}

function html(nonce: string): string {
  return /* html */ `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<style nonce="${nonce}">
  :root { color-scheme: light dark; }
  body { margin: 0; padding: 0; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); }
  .bar { position: sticky; top: 0; z-index: 1; padding: 8px 12px; background: var(--vscode-sideBar-background); }
  .search { display: flex; align-items: center; gap: 6px; padding: 3px 6px; border-radius: 4px;
    background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); }
  .search:focus-within { border-color: var(--vscode-focusBorder); }
  .search svg { flex: none; opacity: .7; }
  input { flex: 1; min-width: 0; border: 0; outline: 0; padding: 2px 0; background: transparent; color: var(--vscode-input-foreground); font: inherit; }
  input::placeholder { color: var(--vscode-input-placeholderForeground); }
  .label { padding: 6px 12px 4px; font-size: 11px; text-transform: uppercase; letter-spacing: .04em; color: var(--vscode-descriptionForeground); }
  ul { list-style: none; margin: 0; padding: 0 0 12px; }
  li { padding: 6px 12px; cursor: pointer; border-left: 2px solid transparent; }
  li:hover { background: var(--vscode-list-hoverBackground); }
  li.sel { background: var(--vscode-list-inactiveSelectionBackground); border-left-color: var(--vscode-focusBorder); }
  .top { display: flex; align-items: baseline; gap: 8px; }
  .title { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .age { flex: none; font-size: 11px; color: var(--vscode-descriptionForeground); font-variant-numeric: tabular-nums; }
  .meta { font-size: 11px; color: var(--vscode-descriptionForeground); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-top: 1px; }
  .hit { font-size: 12px; margin-top: 4px; color: var(--vscode-foreground); opacity: .85;
    display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .who { font-size: 10px; text-transform: uppercase; letter-spacing: .04em; color: var(--vscode-descriptionForeground); margin-right: 4px; }
  mark { background: var(--vscode-editor-findMatchHighlightBackground); color: inherit; border-radius: 2px; }
  .empty { padding: 16px 12px; color: var(--vscode-descriptionForeground); line-height: 1.5; }
  .empty code { font-family: var(--vscode-editor-font-family); }
  button { margin-top: 10px; padding: 4px 10px; border: 0; border-radius: 2px; cursor: pointer; font: inherit;
    background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  button:hover { background: var(--vscode-button-hoverBackground); }
</style>
</head>
<body>
<div class="bar">
  <div class="search">
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5 14 14" stroke-linecap="round"/></svg>
    <input id="q" type="search" placeholder="Search all sessions" autocomplete="off" spellcheck="false" aria-label="Search all sessions">
  </div>
</div>
<div id="label" class="label"></div>
<ul id="list" role="listbox"></ul>
<div id="empty" class="empty" hidden></div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const q = document.getElementById("q");
  const list = document.getElementById("list");
  const label = document.getElementById("label");
  const empty = document.getElementById("empty");
  let seq = 0, latest = 0, rows = [], sel = -1, timer;

  q.value = (vscode.getState() || {}).query || "";

  function send() { latest = ++seq; vscode.postMessage({ type: "query", seq: latest, query: q.value }); }
  function esc(s) { return s.replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]); }
  function marks(s) { return esc(s.replace(/\\s+/g, " ")).replace(/«/g, "<mark>").replace(/»/g, "</mark>"); }

  function render(query) {
    label.textContent = query ? rows.length + (rows.length === 1 ? " session" : " sessions") : "Recent";
    empty.hidden = rows.length > 0;
    if (!rows.length) empty.textContent = query ? "No sessions match." : "No sessions yet.";
    list.innerHTML = rows.map((r, i) =>
      '<li role="option" data-i="' + i + '" title="' + esc(r.title) + '">' +
        '<div class="top"><span class="title">' + esc(r.title) + '</span><span class="age">' + esc(r.age) + '</span></div>' +
        '<div class="meta">' + esc(r.meta) + '</div>' +
        r.hits.map(h => '<div class="hit"><span class="who">' + esc(h.who) + '</span>' + marks(h.snippet) + '</div>').join("") +
      '</li>').join("");
    select(-1);
  }

  function select(i) {
    sel = i;
    list.querySelectorAll("li").forEach((li, j) => li.classList.toggle("sel", j === i));
    const li = list.children[i];
    if (li) li.scrollIntoView({ block: "nearest" });
  }

  function open(i) { const r = rows[i]; if (r) vscode.postMessage({ type: "open", id: r.id }); }

  q.addEventListener("input", () => {
    vscode.setState({ query: q.value });
    clearTimeout(timer);
    timer = setTimeout(send, 120);
  });
  q.addEventListener("keydown", e => {
    if (e.key === "ArrowDown") { e.preventDefault(); select(Math.min(sel + 1, rows.length - 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); select(Math.max(sel - 1, 0)); }
    else if (e.key === "Enter") { e.preventDefault(); open(sel < 0 ? 0 : sel); }
    else if (e.key === "Escape" && q.value) { e.preventDefault(); q.value = ""; vscode.setState({ query: "" }); send(); }
  });
  list.addEventListener("click", e => {
    const li = e.target.closest("li");
    if (li) { select(+li.dataset.i); open(+li.dataset.i); }
  });
  empty.addEventListener("click", e => {
    if (e.target.id === "install") vscode.postMessage({ type: "installAgent" });
  });

  window.addEventListener("message", ({ data: m }) => {
    if (m.type === "refresh") send();
    else if (m.type === "focus") q.focus();
    else if (m.seq !== latest) return;
    else if (m.type === "results") { rows = m.rows; render(m.query); }
    else if (m.type === "offline") {
      rows = []; list.innerHTML = ""; label.textContent = "";
      empty.hidden = false;
      empty.innerHTML = "The Tether daemon is not running.<br>Install the background service to keep it on." +
        '<br><button id="install">Install background service</button>';
    }
  });

  send();
  q.focus();
</script>
</body>
</html>`;
}
