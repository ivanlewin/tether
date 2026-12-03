// Tether for VS Code: the sidebar over the daemon's index, and its session actions.
// See ../../DESIGN.md.
import * as vscode from "vscode";
import { SidebarProvider, type SortMode } from "./sidebar";
import { UsageProvider } from "./usage";
import { openApp, initApp, connectSidebar, pushAppSettings, setAppActions } from "./app";
import { consumePending, openSession, moveSessionTo, renameSession, trashSession, setArchived, tilde, DaemonError, type Session, type Result } from "./sessions";

// What VS Code passes to a webview/context menu command: the element's data-vscode-context.
type MenuContext = { sessionId?: string; groupKey?: string; subKey?: string; path?: string };

export function activate(context: vscode.ExtensionContext) {
  initApp(context);
  // A click on a session opens it in the Tether tab (the web app), with text and voice.
  const sidebar = new SidebarProvider(context, (s) => openApp({ session: s.id }));
  connectSidebar({
    settings: () => sidebar.settings(),
    set: async (m) => {
      if (m.sort === "recent" || m.sort === "name" || m.sort === "custom") await sidebar.setSort(m.sort);
      if (typeof m.showDeleted === "boolean" && m.showDeleted !== sidebar.showDeleted) await sidebar.setShowDeleted(m.showDeleted);
    },
  });
  sidebar.onSettings = () => void pushAppSettings();
  // The page's list in the Tether tab has the sidebar's actions; they run the same commands.
  const ACTS: Record<string, string> = {
    rename: "tether.renameSession",
    move: "tether.moveSession",
    archive: "tether.archiveSession",
    unarchive: "tether.unarchiveSession",
    trash: "tether.trashSession",
    copyId: "tether.copySessionId",
    openInClaude: "tether.openSessionInClaude",
    openInNewWindow: "tether.openSessionInNewWindow",
    archiveAll: "tether.archiveAll",
    moveAll: "tether.moveAll",
    trashAll: "tether.trashAll",
  };
  setAppActions(async (m) => {
    const command = typeof m.act === "string" ? ACTS[m.act] : undefined;
    if (!command) return;
    const s = m.session as Session | undefined;
    // A session that the sidebar has not listed (a search in the page, a long list): it learns it here.
    if (s && typeof s.id === "string" && !sidebar.sessions.has(s.id)) sidebar.sessions.set(s.id, s);
    const arg: MenuContext = {
      sessionId: s?.id,
      groupKey: typeof m.groupKey === "string" ? m.groupKey : undefined,
      subKey: typeof m.subKey === "string" ? m.subKey : undefined,
      path: typeof m.path === "string" ? m.path : undefined,
    };
    await vscode.commands.executeCommand(command, arg);
  });
  const usage = new UsageProvider(context);
  const sessionOf = (arg: MenuContext | undefined): Session | undefined =>
    arg?.sessionId ? sidebar.sessions.get(arg.sessionId) : undefined;
  const membersOf = async (arg: MenuContext): Promise<Result[]> =>
    arg.groupKey ? sidebar.members("group", arg.groupKey) : arg.subKey ? sidebar.members("sub", arg.subKey) : [];
  const cmd = (id: string, fn: (arg: MenuContext) => unknown) =>
    vscode.commands.registerCommand(id, async (arg: MenuContext) => {
      try {
        await fn(arg ?? {});
      } catch (e) {
        vscode.window.showWarningMessage(e instanceof DaemonError ? e.message : `Tether: ${String(e)}`);
      }
    });

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(SidebarProvider.viewId, sidebar, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.window.registerWebviewViewProvider(UsageProvider.viewId, usage),
    vscode.commands.registerCommand("tether.refresh", () => sidebar.refresh()),
    vscode.commands.registerCommand("tether.refreshUsage", () => usage.load(true)),
    vscode.commands.registerCommand("tether.search", async () => {
      await vscode.commands.executeCommand(`${SidebarProvider.viewId}.focus`);
      sidebar.focusSearch();
    }),
    vscode.commands.registerCommand("tether.sortGroups", () => pickSort(sidebar)),
    // A new session starts in the Tether tab, in the folder of this window (or the group's folder).
    cmd("tether.newSession", () => openApp({ cwd: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath })),
    cmd("tether.newSessionHere", (arg) => openApp({ cwd: arg.path })),
    // The web app in an editor tab (text, questions, voice, the handoff).
    cmd("tether.openApp", () => openApp()),

    cmd("tether.openSession", (arg) => {
      const s = sessionOf(arg);
      if (s) openApp({ session: s.id });
    }),
    cmd("tether.openSessionInClaude", (arg) => {
      const s = sessionOf(arg);
      if (s) return openSession(context, s, "here");
    }),
    cmd("tether.openSessionInNewWindow", (arg) => {
      const s = sessionOf(arg);
      if (s) return openSession(context, s, "window");
    }),
    cmd("tether.copySessionId", async (arg) => {
      if (!arg.sessionId) return;
      await vscode.env.clipboard.writeText(arg.sessionId);
      vscode.window.setStatusBarMessage("Session id copied", 2000);
    }),
    cmd("tether.renameSession", async (arg) => {
      const s = sessionOf(arg);
      if (s) await renameFlow(sidebar, s);
    }),
    cmd("tether.moveSession", async (arg) => {
      const s = sessionOf(arg);
      if (s) await moveFlow(context, sidebar, [s]);
    }),
    cmd("tether.archiveSession", (arg) => arg.sessionId && archive(sidebar, [arg.sessionId], true)),
    cmd("tether.unarchiveSession", (arg) => arg.sessionId && archive(sidebar, [arg.sessionId], false)),
    cmd("tether.trashSession", async (arg) => {
      const s = sessionOf(arg);
      if (s) await trashFlow(sidebar, [s]);
    }),

    cmd("tether.archiveAll", async (arg) => {
      const ids = (await membersOf(arg)).map((s) => s.id);
      if (ids.length) await archive(sidebar, ids, true);
    }),
    cmd("tether.moveAll", async (arg) => {
      const ss = await membersOf(arg);
      if (ss.length) await moveFlow(context, sidebar, ss);
    }),
    cmd("tether.trashAll", async (arg) => {
      const ss = await membersOf(arg);
      if (ss.length) await trashFlow(sidebar, ss);
    }),
  );
  void consumePending(context);
}

export function deactivate() {}

async function pickSort(sidebar: SidebarProvider) {
  type Item = vscode.QuickPickItem & { mode?: SortMode; deleted?: boolean };
  const items: Item[] = [
    { label: "Sort groups", kind: vscode.QuickPickItemKind.Separator },
    { mode: "recent", label: "Recent activity", description: "The group with the newest session first" },
    { mode: "name", label: "Name", description: "A to Z" },
    { mode: "custom", label: "Custom", description: "Drag a group header to move it" },
    { label: "Filter", kind: vscode.QuickPickItemKind.Separator },
    { deleted: true, label: "Show deleted folders", description: "Folders that no longer exist, and their sessions" },
  ];
  for (const i of items) {
    const on = i.mode ? i.mode === sidebar.sort : i.deleted ? sidebar.showDeleted : false;
    if (on) i.label = `$(check) ${i.label}`;
  }
  const pick = await vscode.window.showQuickPick(items, { title: "Sort and filter", placeHolder: "The current workspace always comes first" });
  if (pick?.mode) await sidebar.setSort(pick.mode);
  else if (pick?.deleted) await sidebar.setShowDeleted(!sidebar.showDeleted);
}

function plural(n: number, one: string) {
  return `${n} ${one}${n === 1 ? "" : "s"}`;
}

async function renameFlow(sidebar: SidebarProvider, s: Session) {
  const title = await vscode.window.showInputBox({
    title: "Rename session",
    value: s.title,
    prompt: "Claude Code shows this name too.",
    validateInput: (v) => (v.trim() ? undefined : "Type a name."),
  });
  if (title === undefined || title.trim() === s.title) return;
  const r = await renameSession(s.id, title);
  sidebar.refresh();
  if (r.running) vscode.window.showInformationMessage("Renamed. The open Claude Code tab shows the new name when you open the session again.");
}

// Reversible, so no confirmation: the message offers Undo instead.
async function archive(sidebar: SidebarProvider, ids: string[], archived: boolean) {
  await setArchived(ids, archived);
  sidebar.refresh();
  const msg = `${archived ? "Archived" : "Unarchived"} ${plural(ids.length, "session")}.`;
  if ((await vscode.window.showInformationMessage(msg, "Undo")) === "Undo") {
    await setArchived(ids, !archived);
    sidebar.refresh();
  }
}

// Runs one action per session; a running session is refused by the daemon and reported, the
// others go ahead.
async function eachSession(ss: Session[], act: (s: Session) => Promise<unknown>): Promise<{ done: number; failed: string[] }> {
  let done = 0;
  const failed: string[] = [];
  for (const s of ss) {
    try {
      await act(s);
      done++;
    } catch (e) {
      failed.push(`“${s.title}”: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { done, failed };
}

function report(verb: string, r: { done: number; failed: string[] }) {
  if (!r.failed.length) return vscode.window.showInformationMessage(`${verb} ${plural(r.done, "session")}.`);
  return vscode.window.showWarningMessage(
    `${verb} ${plural(r.done, "session")}; ${r.failed.length} could not be: ${r.failed.slice(0, 3).join(" ")}${r.failed.length > 3 ? " …" : ""}`,
  );
}

async function trashFlow(sidebar: SidebarProvider, ss: Session[]) {
  const what = ss.length === 1 ? `“${ss[0].title}”` : plural(ss.length, "session");
  const ok = await vscode.window.showWarningMessage(
    `Move ${what} to the Trash?`,
    { modal: true, detail: "The transcript files go to the macOS Trash, and Claude Code no longer lists them. You can restore them from the Trash." },
    "Move to Trash",
  );
  if (ok !== "Move to Trash") return;
  const r = await eachSession(ss, (s) => trashSession(s.id));
  sidebar.refresh();
  await report("Moved to the Trash:", r);
}

async function moveFlow(context: vscode.ExtensionContext, sidebar: SidebarProvider, ss: Session[]) {
  const BROWSE = "browse";
  const from = new Set(ss.map((s) => s.cwd));
  const workspace = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
  const folders = [...new Set([...workspace, ...sidebar.knownFolders])].filter((f) => !(from.size === 1 && from.has(f)));
  const items: (vscode.QuickPickItem & { path?: string })[] = [
    ...folders.map((f) => ({
      label: `$(folder) ${f.split("/").pop() ?? f}`,
      description: tilde(f),
      detail: workspace.includes(f) ? "Open in this window" : undefined,
      path: f,
    })),
    { label: "", kind: vscode.QuickPickItemKind.Separator },
    { label: "$(folder-opened) Choose a folder…", path: BROWSE },
  ];
  const first = ss[0];
  const pick = await vscode.window.showQuickPick(items, {
    title: ss.length === 1 ? `Move “${first.title}”` : `Move ${plural(ss.length, "session")}`,
    placeHolder: ss.length === 1 && first.cwd ? `It is in ${tilde(first.cwd)}. Move it to…` : "Move them to…",
    matchOnDescription: true,
  });
  if (!pick?.path) return;
  let target = pick.path;
  if (target === BROWSE) {
    const uri = await vscode.window.showOpenDialog({
      canSelectFolders: true,
      canSelectFiles: false,
      canSelectMany: false,
      openLabel: "Move here",
      defaultUri: first.cwd ? vscode.Uri.file(first.cwd) : undefined,
    });
    if (!uri?.[0]) return;
    target = uri[0].fsPath;
  }
  const r = await eachSession(ss, (s) => moveSessionTo(s.id, target));
  sidebar.refresh();
  if (ss.length > 1 || r.failed.length) {
    await report(`Moved to ${tilde(target)}:`, r);
    return;
  }
  const choice = await vscode.window.showInformationMessage(`Moved “${first.title}” to ${tilde(target)}.`, "Open");
  if (choice === "Open") await openSession(context, { ...first, cwd: target });
}
