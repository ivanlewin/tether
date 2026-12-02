// The Tether sidebar: repository → checkout (branch or worktree) → session, search over their
// content, and an Archived section. The webview never calls the daemon; it posts messages and
// this host does the fetches.
import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import { fetchGroups, resolveCheckout, subfolder, age, tilde, type Session, type Group, type Subgroup, type Result, type Checkout } from "./sessions";

export type SortMode = "recent" | "name" | "custom";

const SORT_KEY = "tether.groupSort";
const ORDER_KEY = "tether.groupOrder";
// Off by default: folders that no longer exist (merged worktrees) and their sessions are hidden.
const SHOW_DELETED_KEY = "tether.showDeleted";
const COLLAPSED_KEY = "tether.collapsed";
const SUB_OPEN_KEY = "tether.subgroupOpen";
const ARCHIVED_OPEN_KEY = "tether.archivedOpen";
const TICK_MS = 15_000;

type Toggle = { type: "toggle"; scope: "group" | "sub" | "archived"; key: string; open: boolean };
type FromWebview =
  | { type: "query"; seq: number; query: string }
  | { type: "open"; id: string }
  | { type: "rename"; id: string }
  // A hover button on a session row.
  | { type: "act"; act: "rename" | "move" | "archive" | "unarchive"; id: string }
  | Toggle
  | { type: "reorder"; order: string[] }
  | { type: "installAgent" };

type ViewRow = { id: string; title: string; meta: string; age: string; archived: boolean; hits: { who: string; snippet: string }[] };
type ViewSub = { key: string; kind: Subgroup["kind"]; name: string; detail: string; path: string; deleted: boolean; current: boolean; open: boolean; count: number; age: string; rows: ViewRow[] };
type ViewGroup = { key: string; name: string; path: string; deleted: boolean; current: boolean; open: boolean; count: number; flat: boolean; subs: ViewSub[] };

const WHO: Record<string, string> = { user: "You", assistant: "Claude", meta: "Title" };

export class SidebarProvider implements vscode.WebviewViewProvider {
  static readonly viewId = "tether.sessions";
  private view?: vscode.WebviewView;
  private inflight?: AbortController;
  readonly sessions = new Map<string, Session>();
  knownFolders: string[] = [];
  // Called when the order or the filter changes: the Tether tab follows the sidebar (app.ts).
  onSettings: () => void = () => {};

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly onOpen: (s: Session) => void,
  ) {
    context.subscriptions.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.refresh();
        this.onSettings();
      }),
    );
  }

  // How the sidebar orders and filters the groups, for the Tether tab.
  async settings() {
    return {
      sort: this.sort,
      order: this.context.globalState.get<string[]>(ORDER_KEY) ?? [],
      showDeleted: this.showDeleted,
      current: await this.currentCheckouts(),
    };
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
  get showDeleted(): boolean {
    return this.context.globalState.get<boolean>(SHOW_DELETED_KEY) ?? false;
  }

  async setShowDeleted(on: boolean) {
    await this.context.globalState.update(SHOW_DELETED_KEY, on);
    this.refresh();
    this.onSettings();
  }


  async setSort(mode: SortMode) {
    await this.context.globalState.update(SORT_KEY, mode);
    this.refresh();
    this.onSettings();
  }

  // The live (not archived) sessions of a group or subgroup, read fresh: during a search the
  // view only holds the matches.
  async members(scope: "group" | "sub", key: string): Promise<Result[]> {
    const { groups } = await fetchGroups("");
    for (const g of groups) {
      if (scope === "group" && g.repo_root === key) return g.subgroups.flatMap((s) => s.sessions);
      for (const s of g.subgroups) if (scope === "sub" && s.key === key) return s.sessions;
    }
    return [];
  }

  private post(m: unknown) {
    void this.view?.webview.postMessage(m);
  }

  // Where the open workspace folders are: their group and checkout are pinned and opened.
  async currentCheckouts(): Promise<Checkout[]> {
    const out: Checkout[] = [];
    for (const f of vscode.workspace.workspaceFolders ?? []) {
      try {
        out.push(await resolveCheckout(f.uri.fsPath));
      } catch {
        out.push({ repo_root: f.uri.fsPath, worktree: f.uri.fsPath, branch: null });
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
      case "rename":
        await vscode.commands.executeCommand("tether.renameSession", { sessionId: m.id });
        break;
      case "act": {
        const command = { rename: "tether.renameSession", move: "tether.moveSession", archive: "tether.archiveSession", unarchive: "tether.unarchiveSession" }[m.act];
        if (command) await vscode.commands.executeCommand(command, { sessionId: m.id });
        break;
      }
      case "toggle":
        await this.saveToggle(m);
        break;
      case "reorder":
        await this.context.globalState.update(ORDER_KEY, m.order);
        await this.context.globalState.update(SORT_KEY, "custom");
        this.refresh();
        this.onSettings();
        break;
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

  private async saveToggle(m: Toggle) {
    const gs = this.context.globalState;
    if (m.scope === "archived") return gs.update(ARCHIVED_OPEN_KEY, m.open);
    if (m.scope === "group") {
      const set = new Set(gs.get<string[]>(COLLAPSED_KEY) ?? []);
      if (m.open) set.delete(m.key);
      else set.add(m.key);
      return gs.update(COLLAPSED_KEY, [...set]);
    }
    return gs.update(SUB_OPEN_KEY, { ...(gs.get<Record<string, boolean>>(SUB_OPEN_KEY) ?? {}), [m.key]: m.open });
  }

  private async runQuery(seq: number, query: string) {
    this.inflight?.abort();
    const ac = (this.inflight = new AbortController());
    try {
      const searching = query.trim() !== "";
      const [data, current] = await Promise.all([fetchGroups(query, ac.signal), this.currentCheckouts()]);
      if (ac.signal.aborted) return;
      if (!searching) this.knownFolders = data.groups.map((g) => g.repo_root);
      const gs = this.context.globalState;
      const collapsed = new Set(gs.get<string[]>(COLLAPSED_KEY) ?? []);
      const subOpen = gs.get<Record<string, boolean>>(SUB_OPEN_KEY) ?? {};
      const groupNames = new Map(data.groups.map((g) => [g.repo_root, g.name]));

      // A search shows everything; the list hides deleted folders unless the person turns them on.
      const hide = !searching && !this.showDeleted;
      const shown = hide
        ? data.groups.filter((g) => g.exists).map((g) => ({ ...g, subgroups: g.subgroups.filter((sg) => sg.exists) })).filter((g) => g.subgroups.length)
        : data.groups;
      const groups: ViewGroup[] = this.order(shown, current, searching).map((g) => {
        const isCurrent = current.some((c) => c.repo_root === g.repo_root);
        const flat = g.subgroups.length === 1;
        const subs = orderSubs(
          g.subgroups.map((sg): ViewSub => {
            const cur = isCurrent && current.some((c) => isCurrentSub(c, g, sg));
            return {
              key: sg.key,
              kind: sg.kind,
              name: sg.name,
              detail: sg.kind === "worktree" && sg.branch && !sg.name.startsWith(sg.branch.slice(0, 24)) ? sg.branch : "",
              path: tilde(sg.path),
              deleted: !sg.exists && g.exists,
              current: cur,
              open: searching || flat || (subOpen[sg.key] ?? cur),
              count: sg.sessions.length,
              age: age(sg.updated_at),
              rows: sg.sessions.map((s) => this.row(s, flat ? [subfolder(s), s.git_branch && s.git_branch !== "HEAD" ? s.git_branch : ""] : [subfolder(s)])),
            };
          }),
        );
        return {
          key: g.repo_root,
          name: g.name,
          path: tilde(g.repo_root),
          deleted: !g.exists,
          current: isCurrent,
          open: searching || !collapsed.has(g.repo_root),
          count: hide ? g.subgroups.reduce((n, sg) => n + sg.sessions.length, 0) : g.count,
          flat,
          subs,
        };
      });
      const archived = {
        open: searching || (gs.get<boolean>(ARCHIVED_OPEN_KEY) ?? false),
        rows: data.archived.map((s) => this.row(s, [groupNames.get(s.repo_root ?? "") ?? (s.repo_root ? tilde(s.repo_root).split("/").pop()! : ""), s.git_branch ?? ""])),
      };
      this.post({ type: "results", seq, query: query.trim(), groups, archived, sortable: !searching });
    } catch {
      if (!ac.signal.aborted) this.post({ type: "offline", seq });
    }
  }

  private row(s: Result, meta: string[]): ViewRow {
    this.sessions.set(s.id, s);
    const hits = s.hit_count ? [`${s.hit_count} ${s.hit_count === 1 ? "hit" : "hits"}`] : [];
    return {
      id: s.id,
      title: s.title,
      meta: [...meta, ...hits].filter(Boolean).join(" · "),
      age: age(s.updated_at),
      archived: s.archived,
      hits: (s.hits ?? []).slice(0, 2).map((h) => ({ who: h.kind === "tool" ? "Tool" : (WHO[h.role] ?? h.role), snippet: h.snippet })),
    };
  }

  // Current workspace first, folders that no longer exist last. A search keeps the daemon's
  // relevance order in between.
  private order(groups: Group[], current: Checkout[], searching: boolean): Group[] {
    const isCur = (g: Group) => current.some((c) => c.repo_root === g.repo_root);
    const pinned = groups.filter(isCur);
    const rest = groups.filter((g) => !isCur(g));
    if (!searching) {
      const mode = this.sort;
      if (mode === "name") rest.sort((a, b) => a.name.localeCompare(b.name));
      else if (mode === "custom") {
        const rank = new Map((this.context.globalState.get<string[]>(ORDER_KEY) ?? []).map((r, i) => [r, i]));
        // Groups not placed yet (a new repo) go first, newest first, so they are seen.
        rest.sort((a, b) => (rank.get(a.repo_root) ?? -1) - (rank.get(b.repo_root) ?? -1));
      }
    }
    return [...pinned, ...rest.filter((g) => g.exists), ...rest.filter((g) => !g.exists)];
  }
}

function isCurrentSub(c: Checkout, g: Group, sg: Subgroup): boolean {
  if (c.repo_root !== g.repo_root) return false;
  if (sg.kind === "branch") return c.worktree === c.repo_root && sg.branch === c.branch;
  return sg.path === c.worktree;
}

function orderSubs(subs: ViewSub[]): ViewSub[] {
  return [...subs.filter((s) => s.current), ...subs.filter((s) => !s.current && !s.deleted), ...subs.filter((s) => !s.current && s.deleted)];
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
  section { padding-bottom: 2px; }
  section.drop-before { box-shadow: inset 0 2px 0 var(--vscode-focusBorder); }
  section.dragging { opacity: .4; }
  .gh, .sh { display: flex; align-items: center; gap: 4px; cursor: pointer; user-select: none; }
  .gh { padding: 4px 12px 4px 6px; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .04em;
    color: var(--vscode-sideBarSectionHeader-foreground, var(--vscode-foreground)); }
  .sh { padding: 3px 12px 3px 18px; font-size: 12px; }
  .gh:hover, .sh:hover { background: var(--vscode-list-hoverBackground); }
  .gh[draggable="true"] { cursor: grab; }
  .chev { width: 16px; height: 16px; flex: none; opacity: .8; transition: transform .1s; }
  .closed > .gh .chev, .sub.closed > .sh .chev { transform: rotate(-90deg); }
  .ico { width: 14px; height: 14px; flex: none; opacity: .75; }
  .name { min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .detail { min-width: 0; flex: 0 1 auto; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-size: 11px; color: var(--vscode-descriptionForeground); }
  .badge { flex: none; font-weight: 400; text-transform: none; letter-spacing: 0; font-size: 10px; padding: 0 5px; border-radius: 8px;
    background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); }
  .badge.gone { background: transparent; color: var(--vscode-descriptionForeground); border: 1px solid var(--vscode-widget-border, var(--vscode-descriptionForeground)); }
  .deleted > .gh .name, .deleted > .sh .name { opacity: .6; text-decoration: line-through; text-decoration-thickness: 1px; }
  .count { margin-left: auto; flex: none; font-weight: 400; color: var(--vscode-descriptionForeground); font-variant-numeric: tabular-nums; font-size: 11px; }
  ul { list-style: none; margin: 0; padding: 0; }
  li { padding: 5px 12px 5px 26px; cursor: pointer; border-left: 2px solid transparent; }
  .sub li { padding-left: 40px; }
  li:hover { background: var(--vscode-list-hoverBackground); }
  li.sel { background: var(--vscode-list-inactiveSelectionBackground); border-left-color: var(--vscode-focusBorder); }
  .top { display: flex; align-items: baseline; gap: 8px; }
  .title { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .age { flex: none; font-size: 11px; color: var(--vscode-descriptionForeground); font-variant-numeric: tabular-nums; }
  /* Rename, Move and Archive: buttons on the row while the pointer is on it (or it has focus). */
  .acts { display: none; flex: none; gap: 2px; margin: -3px -4px -3px 0; align-self: center; }
  li:hover .acts, li:focus-within .acts { display: flex; }
  li:hover .age, li:focus-within .age { display: none; }
  .acts button { width: 20px; height: 20px; padding: 0; border: 0; border-radius: 4px; background: none; color: var(--vscode-icon-foreground, var(--vscode-foreground)); cursor: pointer; display: grid; place-items: center; }
  .acts button:hover { background: var(--vscode-toolbar-hoverBackground); }
  .acts button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  .acts svg { width: 14px; height: 14px; }
  .meta { font-size: 11px; color: var(--vscode-descriptionForeground); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-top: 1px; }
  .hit { font-size: 12px; margin-top: 4px; opacity: .85; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .who { font-size: 10px; text-transform: uppercase; letter-spacing: .04em; color: var(--vscode-descriptionForeground); margin-right: 4px; }
  mark { background: var(--vscode-editor-findMatchHighlightBackground); color: inherit; border-radius: 2px; }
  .more { display: block; padding: 3px 12px 3px 28px; font-size: 11px; color: var(--vscode-textLink-foreground); cursor: pointer; background: none; border: 0; font-family: inherit; }
  .sub .more { padding-left: 42px; }
  .more:hover { color: var(--vscode-textLink-activeForeground); text-decoration: underline; }
  .archived-sec { margin-top: 6px; border-top: 1px solid var(--vscode-sideBarSectionHeader-border, transparent); }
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
<div id="archived"></div>
<div id="empty" class="empty" hidden></div>
<script nonce="${nonce}">
  const PAGE = 8;
  const vscode = acquireVsCodeApi();
  const q = document.getElementById("q");
  const root = document.getElementById("groups");
  const arch = document.getElementById("archived");
  const empty = document.getElementById("empty");
  const st = vscode.getState() || {};
  const expanded = new Set(st.expanded || []);
  let seq = 0, latest = 0, data = null, query = "", sel = null, timer, dragging = null;

  q.value = st.query || "";
  const save = () => vscode.setState({ query: q.value, expanded: [...expanded] });

  function send() { latest = ++seq; vscode.postMessage({ type: "query", seq: latest, query: q.value }); }
  function esc(s) { return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]); }
  function marks(s) { return esc(s.replace(/\\s+/g, " ")).replace(/«/g, "<mark>").replace(/»/g, "</mark>"); }
  function ctx(o) { return ' data-vscode-context="' + esc(JSON.stringify({ ...o, preventDefaultContextMenuItems: true })) + '"'; }
  const CHEV = '<svg class="chev" viewBox="0 0 16 16" fill="currentColor"><path d="M4 6l4 4 4-4z"/></svg>';
  const ICON = {
    branch: '<svg class="ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="4.5" cy="3.5" r="1.5"/><circle cx="4.5" cy="12.5" r="1.5"/><circle cx="11.5" cy="5.5" r="1.5"/><path d="M4.5 5v6M11.5 7c0 2.5-2 3-7 4"/></svg>',
    worktree: '<svg class="ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M1.5 4.5v8h13v-7H7.5l-1.5-2h-4.5z"/></svg>',
    folder: '<svg class="ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M1.5 4.5v8h13v-7H7.5l-1.5-2h-4.5z"/></svg>',
  };

  const ACT = {
    rename: ["Rename", '<path d="M10.5 2.5l3 3L6 13H3v-3z"/>'],
    move: ["Move to another folder", '<path d="M1.5 4.5v8h13v-7H7.5l-1.5-2h-4.5z"/><path d="M6 9h5M9 7l2 2-2 2"/>'],
    archive: ["Archive", '<rect x="1.5" y="2.5" width="13" height="3" rx=".5"/><path d="M2.5 5.5v8h11v-8M6.5 8.5h3"/>'],
    unarchive: ["Unarchive", '<rect x="1.5" y="2.5" width="13" height="3" rx=".5"/><path d="M2.5 5.5v8h11v-8M8 12.5v-4M6 10.5l2-2 2 2"/>'],
  };
  function actsHtml(r) {
    return '<span class="acts">' + ["rename", "move", r.archived ? "unarchive" : "archive"].map(a =>
      '<button data-act="' + a + '" title="' + ACT[a][0] + '" aria-label="' + ACT[a][0] + '">' +
        '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" stroke-linecap="round">' + ACT[a][1] + '</svg></button>').join("") +
    '</span>';
  }

  function rowHtml(r) {
    return '<li role="option" data-id="' + esc(r.id) + '"' + ctx({ webviewSection: "session", sessionId: r.id, archived: r.archived }) + ' title="' + esc(r.title) + '">' +
      '<div class="top"><span class="title">' + esc(r.title) + '</span><span class="age">' + esc(r.age) + '</span>' + actsHtml(r) + '</div>' +
      (r.meta ? '<div class="meta">' + esc(r.meta) + '</div>' : "") +
      r.hits.map(h => '<div class="hit"><span class="who">' + esc(h.who) + '</span>' + marks(h.snippet) + '</div>').join("") +
    '</li>';
  }

  function paged(key, items, render, cls) {
    const all = query || expanded.has(key);
    const shown = all ? items : items.slice(0, PAGE);
    const hidden = items.length - shown.length;
    return shown.map(render).join("") +
      (hidden > 0 ? '<button class="more" data-more="' + esc(key) + '">Show ' + hidden + ' more</button>' : "") +
      (all && !query && items.length > PAGE ? '<button class="more" data-less="' + esc(key) + '">Show less</button>' : "");
  }

  function subHtml(g, s, gi, si) {
    return '<div class="sub' + (s.open ? "" : " closed") + (s.deleted ? " deleted" : "") + '" data-gi="' + gi + '" data-si="' + si + '">' +
      '<div class="sh" title="' + esc(s.path) + '"' + ctx({ webviewSection: "subgroup", subKey: s.key, path: s.path, deleted: s.deleted }) + '>' + CHEV + ICON[s.kind] +
        '<span class="name">' + esc(s.name) + '</span>' +
        (s.detail ? '<span class="detail">' + esc(s.detail) + '</span>' : "") +
        (s.current ? '<span class="badge">current</span>' : "") +
        (s.deleted ? '<span class="badge gone">folder deleted</span>' : "") +
        '<span class="count">' + s.count + (s.age ? ' · ' + esc(s.age) : "") + '</span></div>' +
      (s.open ? '<ul role="listbox">' + paged("s:" + s.key, s.rows, rowHtml) + '</ul>' : "") +
    '</div>';
  }

  function render() {
    const groups = data.groups;
    empty.hidden = groups.length > 0 || data.archived.rows.length > 0;
    if (!empty.hidden) empty.textContent = query ? "No sessions match." : "No sessions yet.";
    const scroller = document.scrollingElement || document.documentElement;
    const scroll = scroller.scrollTop;
    root.innerHTML = groups.map((g, gi) => {
      const body = !g.open ? "" : g.flat
        ? '<ul role="listbox">' + paged("g:" + g.key, g.subs[0].rows, rowHtml) + '</ul>'
        : paged("g:" + g.key, g.subs, (s, si) => subHtml(g, s, gi, g.subs.indexOf(s)));
      return '<section data-gi="' + gi + '" class="' + (g.open ? "" : "closed") + (g.deleted ? " deleted" : "") + '">' +
        '<div class="gh" title="' + esc(g.path) + '"' + (data.sortable && !g.current ? ' draggable="true"' : "") +
          ctx({ webviewSection: "group", groupKey: g.key, path: g.path, deleted: g.deleted }) + '>' + CHEV +
          '<span class="name">' + esc(g.name) + '</span>' + (g.current ? '<span class="badge">current</span>' : "") +
          (g.deleted ? '<span class="badge gone">folder deleted</span>' : "") +
          '<span class="count">' + g.count + '</span></div>' + body +
      '</section>';
    }).join("");
    const a = data.archived;
    arch.innerHTML = !a.rows.length ? "" :
      '<section class="archived-sec' + (a.open ? "" : " closed") + '" data-archived="1">' +
        '<div class="gh">' + CHEV + '<span class="name">Archived</span><span class="count">' + a.rows.length + '</span></div>' +
        (a.open ? '<ul role="listbox">' + paged("archived", a.rows, rowHtml) + '</ul>' : "") +
      '</section>';
    scroller.scrollTop = scroll;
    highlight();
  }

  function rows() { return [...document.querySelectorAll("li[data-id]")]; }
  function highlight() { for (const li of rows()) li.classList.toggle("sel", li.dataset.id === sel); }
  function move(delta) {
    const rs = rows();
    if (!rs.length) return;
    const i = rs.findIndex(li => li.dataset.id === sel);
    const next = rs[Math.max(0, Math.min(rs.length - 1, i < 0 ? 0 : i + delta))];
    sel = next.dataset.id; highlight(); next.scrollIntoView({ block: "nearest" });
  }
  function open(id) { if (id) vscode.postMessage({ type: "open", id }); }
  function toggle(scope, key, open) { vscode.postMessage({ type: "toggle", scope, key, open }); }

  q.addEventListener("input", () => { save(); clearTimeout(timer); timer = setTimeout(send, 120); });
  q.addEventListener("keydown", e => {
    if (e.key === "ArrowDown") { e.preventDefault(); move(1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); move(-1); }
    else if (e.key === "Enter") { e.preventDefault(); open(sel || rows()[0]?.dataset.id); }
    else if (e.key === "F2" && sel) { e.preventDefault(); vscode.postMessage({ type: "rename", id: sel }); }
    else if (e.key === "Escape" && q.value) { e.preventDefault(); q.value = ""; save(); send(); }
  });

  document.body.addEventListener("click", e => {
    const more = e.target.closest(".more");
    if (more) {
      if (more.dataset.more) expanded.add(more.dataset.more); else expanded.delete(more.dataset.less);
      save(); render(); return;
    }
    const act = e.target.closest("[data-act]");
    const li = e.target.closest("li[data-id]");
    if (act && li) { vscode.postMessage({ type: "act", act: act.dataset.act, id: li.dataset.id }); return; }
    if (li) { sel = li.dataset.id; highlight(); open(sel); return; }
    if (query) return;
    const sh = e.target.closest(".sh");
    if (sh) {
      const s = data.groups[+sh.parentElement.dataset.gi].subs[+sh.parentElement.dataset.si];
      s.open = !s.open; render(); toggle("sub", s.key, s.open); return;
    }
    const gh = e.target.closest(".gh");
    if (!gh) return;
    const sec = gh.parentElement;
    if (sec.dataset.archived) { data.archived.open = !data.archived.open; render(); toggle("archived", "", data.archived.open); return; }
    const g = data.groups[+sec.dataset.gi];
    g.open = !g.open; render(); toggle("group", g.key, g.open);
  });
  document.body.addEventListener("contextmenu", e => {
    const li = e.target.closest("li[data-id]");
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
    if (!sec || data.groups[+sec.dataset.gi].current) return;
    e.preventDefault();
    for (const s of root.querySelectorAll(".drop-before")) s.classList.remove("drop-before");
    if (sec !== dragging) sec.classList.add("drop-before");
  });
  root.addEventListener("drop", e => {
    if (!dragging) return;
    e.preventDefault();
    const target = e.target.closest("section");
    const groups = data.groups;
    const order = groups.filter(g => !g.current).map(g => g.key);
    const moved = groups[+dragging.dataset.gi].key;
    order.splice(order.indexOf(moved), 1);
    const to = target ? order.indexOf(groups[+target.dataset.gi].key) : -1;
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
    else if (m.type === "results") { data = m; query = m.query; render(); }
    else if (m.type === "offline") {
      data = null; root.innerHTML = ""; arch.innerHTML = "";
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
