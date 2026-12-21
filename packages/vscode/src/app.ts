// The Tether web app (the daemon's page at /) in an editor tab. VS Code webviews cannot use the
// microphone, so there the voice uses the Mac's own through the daemon (macaudio.ts). See
// ../../DESIGN.md, "Web app".
import * as vscode from "vscode";
import { daemonUrl } from "./sessions";

let panel: vscode.WebviewPanel | undefined;
let extensionUri: vscode.Uri;

// The sidebar's order and filter (sidebar.ts): the page sorts its list the same way, and a change
// in the page's Sort and filter menu changes the sidebar too.
type Bridge = {
  settings: () => Promise<unknown>;
  set: (m: { sort?: unknown; showDeleted?: unknown }) => Promise<void>;
  // A session or group action from the page's list: the sidebar's own command runs.
  act: (m: { act?: unknown; session?: unknown; groupKey?: unknown; subKey?: unknown; path?: unknown }) => Promise<void>;
};
let bridge: Bridge | undefined;
export function connectSidebar(b: Omit<Bridge, "act">) {
  bridge = { ...b, act: bridge?.act ?? (async () => {}) };
}
export function setAppActions(act: Bridge["act"]) {
  if (bridge) bridge.act = act;
}
export async function pushAppSettings() {
  if (panel && bridge) void panel.webview.postMessage({ type: "sidebar", ...((await bridge.settings()) as object) });
}

export function initApp(context: vscode.ExtensionContext) {
  extensionUri = context.extensionUri;
}

// Opens the tab (or shows it), at a session or a new session in a folder.
export function openApp(target: { session?: string; cwd?: string } = {}) {
  const q = new URLSearchParams({ embed: "vscode" });
  // The page offers this window's folder first for a new session.
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (folder) q.set("workspace", folder);
  if (target.session) q.set("session", `tether_${target.session.replace(/^tether_/, "")}`);
  else if (target.cwd) q.set("cwd", target.cwd);
  const src = `${daemonUrl()}/?${q}`;
  if (panel) {
    panel.reveal();
    // Only a new target reloads the page; "Open Tether" keeps where the person is.
    if (target.session || target.cwd) void panel.webview.postMessage({ type: "navigate", src });
    return;
  }
  panel = vscode.window.createWebviewPanel("tether.app", "Tether", vscode.ViewColumn.Active, {
    enableScripts: true,
    retainContextWhenHidden: true,
  });
  panel.iconPath = vscode.Uri.joinPath(extensionUri, "media", "tether.svg");
  panel.webview.html = html(panel.webview, src);
  panel.onDidDispose(() => (panel = undefined));
  // The tab becomes the active editor (a closed terminal, a click on the tab): the page puts the
  // cursor in its message box.
  panel.onDidChangeViewState((e) => {
    if (e.webviewPanel.active) void e.webviewPanel.webview.postMessage({ type: "focus" });
  });
  panel.webview.onDidReceiveMessage((m) => {
    // A link in the page.
    if (m?.type === "open" && typeof m.url === "string" && /^https?:\/\//.test(m.url)) void vscode.env.openExternal(vscode.Uri.parse(m.url));
    if (m?.type === "ready") void pushAppSettings();
    // Paste in the page's right-click menu, when the frame may not read the clipboard itself.
    if (m?.type === "clipboard") void vscode.env.clipboard.readText().then((text) => panel?.webview.postMessage({ type: "clipboard", text }));
    if (m?.type === "settings") void bridge?.set(m);
    if (m?.type === "act") {
      void bridge
        ?.act(m)
        // The list in the page loads again after the change (the sidebar does the same).
        .finally(() => panel && void panel.webview.postMessage({ type: "changed" }));
    }
  });
}

function html(webview: vscode.Webview, src: string): string {
  const origin = new URL(src).origin;
  const nonce = Math.random().toString(36).slice(2);
  return `<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src ${origin}; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>html,body{margin:0;padding:0;height:100%;overflow:hidden}iframe{border:0;width:100%;height:100%;display:block}</style>
</head><body>
<iframe id="app" src="${src}" allow="clipboard-read; clipboard-write"></iframe>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const app = document.getElementById("app");
  // From the page (in the frame) to the extension, and back.
  // VS Code gives the focus to this frame; the page inside gets it, and its message box.
  const focusPage = () => {
    app.focus();
    app.contentWindow.postMessage({ type: "focus" }, ${JSON.stringify(origin)});
  };
  window.addEventListener("focus", focusPage);
  window.addEventListener("message", (e) => {
    if (e.source === app.contentWindow && e.origin === ${JSON.stringify(origin)}) {
      // A VS Code shortcut pressed in the page: VS Code listens to keys on this document (it takes
      // them from extension webviews even when a script makes them), so press it again here.
      if (e.data?.type === "key") {
        const k = e.data;
        window.dispatchEvent(new KeyboardEvent("keydown", { key: k.key, code: k.code, keyCode: k.keyCode, shiftKey: k.shiftKey, altKey: k.altKey, ctrlKey: k.ctrlKey, metaKey: k.metaKey, repeat: k.repeat, bubbles: true, cancelable: true }));
        window.dispatchEvent(new KeyboardEvent("keyup", { key: k.key, code: k.code, keyCode: k.keyCode, shiftKey: k.shiftKey, altKey: k.altKey, ctrlKey: k.ctrlKey, metaKey: k.metaKey, bubbles: true, cancelable: true }));
      } else vscode.postMessage(e.data);
    } else if (e.data?.type === "navigate") app.src = e.data.src;
    else if (e.data?.type === "sidebar" || e.data?.type === "changed" || e.data?.type === "clipboard") app.contentWindow.postMessage(e.data, ${JSON.stringify(origin)});
    else if (e.data?.type === "focus") focusPage();
  });
</script>
</body></html>`;
}
