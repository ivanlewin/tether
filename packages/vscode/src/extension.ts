// Tether for VS Code: the sidebar search over the daemon's index. See ../../DESIGN.md.
import * as vscode from "vscode";
import { SidebarProvider } from "./sidebar";
import { consumePending } from "./sessions";

export function activate(context: vscode.ExtensionContext) {
  const sidebar = new SidebarProvider(context);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(SidebarProvider.viewId, sidebar, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand("tether.refresh", () => sidebar.refresh()),
    vscode.commands.registerCommand("tether.search", async () => {
      await vscode.commands.executeCommand(`${SidebarProvider.viewId}.focus`);
      sidebar.focusSearch();
    }),
  );
  void consumePending(context);
}

export function deactivate() {}
