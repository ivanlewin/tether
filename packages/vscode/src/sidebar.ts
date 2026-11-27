// The Tether sidebar: every session, grouped by repository, with search over their content.
// The webview never calls the daemon; it posts messages and this host does the fetches.
import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import { fetchGroups, resolveRepo, where, age, tilde, type Session, type Group } from "./sessions";

export type SortMode = "recent" | "name" | "custom";

const SORT_KEY = "tether.groupSort";
const ORDER_KEY = "tether.groupOrder";
const COLLAPSED_KEY = "tether.collapsed";
const TICK_MS = 15_000;

type FromWebview =
  | { type: "query"; seq: number; query: string }
  | { type: "open"; id: string }
  | { type: "toggle"; repo_root: string; collapsed: boolean }
  | { type: "reorder"; order: string[] }
  | { type: "installAgent" };

type Row = { id: string; title: string; meta: string; age: string; hits: { who: string; snippet: string }[] };
type ViewGroup = { repo_root: string; name: string; path: string; current: boolean; collapsed: boolean; rows: Row[] };

const WHO: Record<string, string> = { user: "You", assistant: "Claude", meta: "Title" };

export class SidebarProvider implements vscode.WebviewViewProvider {
  static readonly viewId = "tether.sessions";
  private view?: vscode.WebviewView;
  private inflight?: AbortController;
  private currentRepos: Promise<Set<string>>;
  readonly sessions = new Map<string, Session>();
  knownFolders: string[] = [];

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly onOpen: (s: Session) => void,
  ) {
    this.currentRepos = this.resolveCurrent();
    context.subscriptions.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.currentRepos = this.resolveCurrent();
        this.refresh();
      }),
    );
  }

  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [] };
    view.webview.html = html(randomBytes(16).toString("base64"));
    view.webview.onDidReceiveMessage((m: FromWebview) => this.onMessage(m));
    view.onDidChangeVisibility(() => view.visible && this.refresh());
    const tick = setInterval(() => view.visible && this.post({ type: "tick" }), TICK_MS);
    view.onDidDispose(() => clearInterval(tick));
  }

  refresh() {
    this.post({ type: "refresh" });
  }

  focusSearch() {
    this.post({ type: "focus" });
  }

  get sort(): SortMode {
    return this.context.globalState.get<SortMode>(SORT_KEY) ?? "recent";
  }

  async setSort(mode: SortMode) {
    await this.context.globalState.update(SORT_KEY, mode);
    this.refresh();
  }

  private post(m: unknown) {
    void this.view?.webview.postMessage(m);
  }

  // The repos of the open workspace folders: their group is pinned first.
  private async resolveCurrent(): Promise<Set<string>> {
    const out = new Set<string>();
    for (const f of vscode.workspace.workspaceFolders ?? []) {
      out.add(f.uri.fsPath);
      try {
        out.add(await resolveRepo(f.uri.fsPath));
      } catch {
        // Daemon down: the folder path alone still matches a non-git group.
      }
    }
    return out;
  }

  private async onMessage(m: FromWebview) {
    switch (m.type) {
      case "open": {
        const s = this.sessions.get(m.id);
        if (s) this.onOpen(s);
        break;
      }
      case "toggle": {
        const set = new Set(this.context.globalState.get<string[]>(COLLAPSED_KEY) ?? []);
        if (m.collapsed) set.add(m.repo_root);
        else set.delete(m.repo_root);
        await this.context.globalState.update(COLLAPSED_KEY, [...set]);
        break;
      }
      case "reorder": {
        await this.context.globalState.update(ORDER_KEY, m.order);
        await this.context.globalState.update(SORT_KEY, "custom");
        this.refresh();
        break;
      }
      case "installAgent": {
        const t = vscode.window.createTerminal("Tether");
        t.show();
        t.sendText("tether install-agent");
        break;
      }
      case "query":
        await this.runQuery(m.seq, m.query);
        break;
    }
  }

  private async runQuery(seq: number, query: string) {
    this.inflight?.abort();
    const ac = (this.inflight = new AbortController());
    try {
      const [groups, current] = await Promise.all([fetchGroups(query, ac.signal), this.currentRepos]);
      if (ac.signal.aborted) return;
      const searching = query.trim() !== "";
      if (!searching) this.knownFolders = groups.map((g) => g.repo_root);
      const collapsed = new Set(this.context.globalState.get<string[]>(COLLAPSED_KEY) ?? []);
      const view: ViewGroup[] = this.order(groups, current, searching).map((g) => ({
        repo_root: g.repo_root,
        name: g.name,
        path: tilde(g.repo_root),
        current: current.has(g.repo_root),
        collapsed: !searching && collapsed.has(g.repo_root),
        rows: g.sessions.map((s) => {
          this.sessions.set(s.id, s);
          const meta = [where(s), s.hit_count ? `${s.hit_count} ${s.hit_count === 1 ? "hit" : "hits"}` : ""].filter(Boolean).join(" · ");
          return {
            id: s.id,
            title: s.title,
            meta,
            age: age(s.updated_at),
            hits: (s.hits ?? []).slice(0, 2).map((h) => ({ who: h.kind === "tool" ? "Tool" : (WHO[h.role] ?? h.role), snippet: h.snippet })),
          };
        }),
      }));
      this.post({ type: "results", seq, query: query.trim(), groups: view, sortable: !searching });
    } catch {
      if (!ac.signal.aborted) this.post({ type: "offline", seq });
    }
  }

  // Current workspace first. A search keeps the daemon's relevance order after that.
  private order(groups: Group[], current: Set<string>, searching: boolean): Group[] {
    const pinned = groups.filter((g) => current.has(g.repo_root));
    const rest = groups.filter((g) => !current.has(g.repo_root));
    if (!searching) {
      const mode = this.sort;
      if (mode === "name") rest.sort((a, b) => a.name.localeCompare(b.name));
      else if (mode === "custom") {
        const order = this.context.globalState.get<string[]>(ORDER_KEY) ?? [];
        const rank = new Map(order.map((r, i) => [r, i]));
        // Groups not placed yet (a new repo) go first, newest first, so they are seen.
        rest.sort((a, b) => (rank.get(a.repo_root) ?? -1) - (rank.get(b.repo_root) ?? -1));
      }
    }
    return [...pinned, ...rest];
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
  .bar { position: sticky; top: 0; z-index: 2; padding: 8px 12px; background: var(--vscode-sideBar-background); }
  .search { display: flex; align-items: center; gap: 6px; padding: 3px 6px; border-radius: 4px;
    background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); }
  .search:focus-within { border-color: var(--vscode-focusBorder); }
  .search svg { flex: none; opacity: .7; }
  input { flex: 1; min-width: 0; border: 0; outline: 0; padding: 2px 0; background: transparent; color: var(--vscode-input-foreground); font: inherit; }
  input::placeholder { color: var(--vscode-input-placeholderForeground); }
  section { padding-bottom: 4px; }
  section.drop-before { box-shadow: inset 0 2px 0 var(--vscode-focusBorder); }
  section.dragging { opacity: .4; }
  .gh { display: flex; align-items: center; gap: 4px; padding: 4px 12px 4px 6px; cursor: pointer; user-select: none;
    font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .04em; color: var(--vscode-sideBarSectionHeader-foreground, var(--vscode-foreground)); }
  .gh:hover { background: var(--vscode-list-hoverBackground); }
  .gh[draggable="true"] { cursor: grab; }
  .chev { width: 16px; height: 16px; flex: none; transition: transform .1s; opacity: .8; }
  section.collapsed .chev { transform: rotate(-90deg); }
  .gname { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .badge { flex: none; font-weight: 400; text-transform: none; letter-spacing: 0; font-size: 10px; padding: 0 5px; border-radius: 8px;
    background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); }
  .count { margin-left: auto; flex: none; font-weight: 400; color: var(--vscode-descriptionForeground); font-variant-numeric: tabular-nums; }
  section.collapsed ul, section.collapsed .more { display: none; }
  ul { list-style: none; margin: 0; padding: 0; }
  li { padding: 5px 12px 5px 26px; cursor: pointer; border-left: 2px solid transparent; }
  li:hover { background: var(--vscode-list-hoverBackground); }
  li.sel { background: var(--vscode-list-inactiveSelectionBackground); border-left-color: var(--vscode-focusBorder); }
  .top { display: flex; align-items: baseline; gap: 8px; }
  .title { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .age { flex: none; font-size: 11px; color: var(--vscode-descriptionForeground); font-variant-numeric: tabular-nums; }
  .meta { font-size: 11px; color: var(--vscode-descriptionForeground); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-top: 1px; }
  .hit { font-size: 12px; margin-top: 4px; opacity: .85; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .who { font-size: 10px; text-transform: uppercase; letter-spacing: .04em; color: var(--vscode-descriptionForeground); margin-right: 4px; }
  mark { background: var(--vscode-editor-findMatchHighlightBackground); color: inherit; border-radius: 2px; }
  .more { display: block; padding: 3px 12px 3px 28px; font-size: 11px; color: var(--vscode-textLink-foreground); cursor: pointer; background: none; border: 0; font-family: inherit; }
  .more:hover { color: var(--vscode-textLink-activeForeground); text-decoration: underline; }
  .empty { padding: 16px 12px; color: var(--vscode-descriptionForeground); line-height: 1.5; }
  .empty button { margin-top: 10px; padding: 4px 10px; border: 0; border-radius: 2px; cursor: pointer; font: inherit;
    background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  .empty button:hover { background: var(--vscode-button-hoverBackground); }
</style>
</head>
<body>
<div class="bar">
  <div class="search">
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5 14 14" stroke-linecap="round"/></svg>
    <input id="q" type="search" placeholder="Search all sessions" autocomplete="off" spellcheck="false" aria-label="Search all sessions">
  </div>
</div>
<div id="groups"></div>
<div id="empty" class="empty" hidden></div>
<script nonce="${nonce}">
  const PAGE = 8;
  const vscode = acquireVsCodeApi();
  const q = document.getElementById("q");
  const root = document.getElementById("groups");
  const empty = document.getElementById("empty");
  const st = vscode.getState() || {};
  const expanded = new Set(st.expanded || []);
  let seq = 0, latest = 0, groups = [], sel = null, timer, dragging = null, sortable = true;

  q.value = st.query || "";
  const save = () => vscode.setState({ query: q.value, expanded: [...expanded] });

  function send() { latest = ++seq; vscode.postMessage({ type: "query", seq: latest, query: q.value }); }
  function esc(s) { return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]); }
  function marks(s) { return esc(s.replace(/\\s+/g, " ")).replace(/«/g, "<mark>").replace(/»/g, "</mark>"); }
  const CHEV = '<svg class="chev" viewBox="0 0 16 16" fill="currentColor"><path d="M4 6l4 4 4-4z"/></svg>';

  function rowHtml(r) {
    const ctx = esc(JSON.stringify({ webviewSection: "session", sessionId: r.id, preventDefaultContextMenuItems: true }));
    return '<li role="option" data-id="' + esc(r.id) + '" data-vscode-context="' + ctx + '" title="' + esc(r.title) + '">' +
      '<div class="top"><span class="title">' + esc(r.title) + '</span><span class="age">' + esc(r.age) + '</span></div>' +
      (r.meta ? '<div class="meta">' + esc(r.meta) + '</div>' : "") +
      r.hits.map(h => '<div class="hit"><span class="who">' + esc(h.who) + '</span>' + marks(h.snippet) + '</div>').join("") +
    '</li>';
  }

  function render(query) {
    empty.hidden = groups.length > 0;
    if (!groups.length) empty.textContent = query ? "No sessions match." : "No sessions yet.";
    const scroller = document.scrollingElement || document.documentElement;
    const scroll = scroller.scrollTop;
    root.innerHTML = groups.map((g, gi) => {
      const all = query || expanded.has(g.repo_root);
      const rows = all ? g.rows : g.rows.slice(0, PAGE);
      const hidden = g.rows.length - rows.length;
      return '<section data-gi="' + gi + '" class="' + (g.collapsed ? "collapsed" : "") + '">' +
        '<div class="gh" title="' + esc(g.path) + '"' + (sortable && !g.current ? ' draggable="true"' : "") + '>' + CHEV +
          '<span class="gname">' + esc(g.name) + '</span>' + (g.current ? '<span class="badge">current</span>' : "") +
          '<span class="count">' + g.rows.length + '</span></div>' +
        '<ul role="listbox">' + rows.map(rowHtml).join("") + '</ul>' +
        (hidden > 0 ? '<button class="more">Show ' + hidden + ' more</button>' : "") +
        (all && !query && g.rows.length > PAGE ? '<button class="more less">Show less</button>' : "") +
      '</section>';
    }).join("");
    scroller.scrollTop = scroll;
    highlight();
  }

  function visibleRows() { return [...root.querySelectorAll("section:not(.collapsed) li")]; }
  function highlight() {
    for (const li of root.querySelectorAll("li")) li.classList.toggle("sel", li.dataset.id === sel);
  }
  function move(delta) {
    const rows = visibleRows();
    if (!rows.length) return;
    const i = rows.findIndex(li => li.dataset.id === sel);
    const next = rows[Math.max(0, Math.min(rows.length - 1, i < 0 ? 0 : i + delta))];
    sel = next.dataset.id; highlight(); next.scrollIntoView({ block: "nearest" });
  }
  function open(id) { if (id) vscode.postMessage({ type: "open", id }); }

  q.addEventListener("input", () => { save(); clearTimeout(timer); timer = setTimeout(send, 120); });
  q.addEventListener("keydown", e => {
    if (e.key === "ArrowDown") { e.preventDefault(); move(1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); move(-1); }
    else if (e.key === "Enter") { e.preventDefault(); open(sel || visibleRows()[0]?.dataset.id); }
    else if (e.key === "Escape" && q.value) { e.preventDefault(); q.value = ""; save(); send(); }
  });

  root.addEventListener("click", e => {
    const sec = e.target.closest("section");
    if (!sec) return;
    const g = groups[+sec.dataset.gi];
    if (e.target.closest(".gh")) {
      g.collapsed = !g.collapsed;
      sec.classList.toggle("collapsed", g.collapsed);
      vscode.postMessage({ type: "toggle", repo_root: g.repo_root, collapsed: g.collapsed });
    } else if (e.target.closest(".more")) {
      if (e.target.classList.contains("less")) expanded.delete(g.repo_root); else expanded.add(g.repo_root);
      save(); render(q.value.trim());
    } else {
      const li = e.target.closest("li");
      if (li) { sel = li.dataset.id; highlight(); open(sel); }
    }
  });
  root.addEventListener("contextmenu", e => {
    const li = e.target.closest("li");
    if (li) { sel = li.dataset.id; highlight(); }
  });

  // Drag a group header to reorder; the current workspace's group stays pinned first.
  root.addEventListener("dragstart", e => {
    const sec = e.target.closest("section");
    if (!sec) return;
    dragging = sec; sec.classList.add("dragging");
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", sec.dataset.gi);
  });
  root.addEventListener("dragover", e => {
    if (!dragging) return;
    const sec = e.target.closest("section");
    if (!sec || groups[+sec.dataset.gi].current) return;
    e.preventDefault();
    for (const s of root.querySelectorAll(".drop-before")) s.classList.remove("drop-before");
    if (sec !== dragging) sec.classList.add("drop-before");
  });
  root.addEventListener("drop", e => {
    if (!dragging) return;
    e.preventDefault();
    const target = e.target.closest("section");
    const from = +dragging.dataset.gi;
    const order = groups.filter(g => !g.current).map(g => g.repo_root);
    const moved = groups[from].repo_root;
    order.splice(order.indexOf(moved), 1);
    const to = target ? order.indexOf(groups[+target.dataset.gi].repo_root) : -1;
    order.splice(to < 0 ? order.length : to, 0, moved);
    vscode.postMessage({ type: "reorder", order });
  });
  root.addEventListener("dragend", () => {
    for (const s of root.querySelectorAll(".drop-before, .dragging")) s.classList.remove("drop-before", "dragging");
    dragging = null;
  });

  window.addEventListener("message", ({ data: m }) => {
    if (m.type === "refresh") send();
    else if (m.type === "tick") { if (!q.value.trim() && !dragging) send(); }
    else if (m.type === "focus") q.focus();
    else if (m.seq !== latest) return;
    else if (m.type === "results") { groups = m.groups; sortable = m.sortable; render(m.query); }
    else if (m.type === "offline") {
      groups = []; root.innerHTML = "";
      empty.hidden = false;
      empty.innerHTML = "The Tether daemon is not running.<br>Install the background service to keep it on." +
        '<br><button id="install">Install background service</button>';
    }
  });
  empty.addEventListener("click", e => { if (e.target.id === "install") vscode.postMessage({ type: "installAgent" }); });

  send();
  q.focus();
</script>
</body>
</html>`;
}
