// Tether for VS Code: the sidebar over the daemon's index, and its session actions.
// See ../../DESIGN.md.
import * as vscode from "vscode";
import { SidebarProvider, type SortMode } from "./sidebar";
import { UsageProvider } from "./usage";
import { consumePending, openSession, moveSessionTo, tilde, DaemonError, type Session } from "./sessions";

// What VS Code passes to a webview/context menu command: the row's data-vscode-context.
type RowContext = { sessionId?: string };

export function activate(context: vscode.ExtensionContext) {
  const sidebar = new SidebarProvider(context, (s) => void openSession(context, s));
  const usage = new UsageProvider(context);
  const sessionOf = (arg: RowContext | undefined): Session | undefined =>
    arg?.sessionId ? sidebar.sessions.get(arg.sessionId) : undefined;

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
    vscode.commands.registerCommand("tether.openSession", (arg: RowContext) => {
      const s = sessionOf(arg);
      if (s) void openSession(context, s, "here");
    }),
    vscode.commands.registerCommand("tether.openSessionInNewWindow", (arg: RowContext) => {
      const s = sessionOf(arg);
      if (s) void openSession(context, s, "window");
    }),
    vscode.commands.registerCommand("tether.copySessionId", async (arg: RowContext) => {
      if (!arg?.sessionId) return;
      await vscode.env.clipboard.writeText(arg.sessionId);
      vscode.window.setStatusBarMessage("Session id copied", 2000);
    }),
    vscode.commands.registerCommand("tether.moveSession", async (arg: RowContext) => {
      const s = sessionOf(arg);
      if (s) await moveFlow(context, sidebar, s);
    }),
  );
  void consumePending(context);
}

export function deactivate() {}

async function pickSort(sidebar: SidebarProvider) {
  const items: (vscode.QuickPickItem & { mode: SortMode })[] = [
    { mode: "recent", label: "Recent activity", description: "The group with the newest session first" },
    { mode: "name", label: "Name", description: "A to Z" },
    { mode: "custom", label: "Custom", description: "Drag a group header to move it" },
  ];
  for (const i of items) if (i.mode === sidebar.sort) i.label = `$(check) ${i.label}`;
  const pick = await vscode.window.showQuickPick(items, { title: "Sort groups", placeHolder: "The current workspace always comes first" });
  if (pick) await sidebar.setSort(pick.mode);
}

async function moveFlow(context: vscode.ExtensionContext, sidebar: SidebarProvider, s: Session) {
  const BROWSE = "browse";
  const workspace = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
  const folders = [...new Set([...workspace, ...sidebar.knownFolders])].filter((f) => f !== s.cwd);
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
  const pick = await vscode.window.showQuickPick(items, {
    title: `Move “${s.title}”`,
    placeHolder: `It is in ${s.cwd ? tilde(s.cwd) : "an unknown folder"}. Move it to…`,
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
      defaultUri: s.cwd ? vscode.Uri.file(s.cwd) : undefined,
    });
    if (!uri?.[0]) return;
    target = uri[0].fsPath;
  }
  try {
    await moveSessionTo(s.id, target);
  } catch (e) {
    const msg = e instanceof DaemonError ? e.message : `Tether could not move the session: ${String(e)}`;
    vscode.window.showWarningMessage(msg);
    return;
  }
  sidebar.refresh();
  const moved: Session = { ...s, cwd: target };
  const choice = await vscode.window.showInformationMessage(`Moved “${s.title}” to ${tilde(target)}.`, "Open");
  if (choice === "Open") await openSession(context, moved);
}
