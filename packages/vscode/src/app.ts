// The Tether web app (the daemon's page at /) in an editor tab. Everything works there except the
// microphone: VS Code webviews cannot use it, so the voice opens in the browser. See ../../DESIGN.md,
// "Web app".
import * as vscode from "vscode";
import { daemonUrl } from "./sessions";

let panel: vscode.WebviewPanel | undefined;
let extensionUri: vscode.Uri;

export function initApp(context: vscode.ExtensionContext) {
  extensionUri = context.extensionUri;
}

// Opens the tab (or shows it), at a session or a new session in a folder.
export function openApp(target: { session?: string; cwd?: string } = {}) {
  const q = new URLSearchParams({ embed: "vscode" });
  if (target.session) q.set("session", target.session);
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
  panel.webview.onDidReceiveMessage((m) => {
    // A link in the page.
    if (m?.type === "open" && typeof m.url === "string" && /^https?:\/\//.test(m.url)) void vscode.env.openExternal(vscode.Uri.parse(m.url));
    // The voice button in the page: the voice runs in the browser.
    if (m?.type === "voice") {
      const q = new URLSearchParams({ voice: "1" });
      if (typeof m.session === "string") q.set("session", m.session);
      else if (typeof m.cwd === "string") q.set("cwd", m.cwd);
      void vscode.env.openExternal(vscode.Uri.parse(`${daemonUrl()}/?${q}`));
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
  window.addEventListener("message", (e) => {
    if (e.source === app.contentWindow && e.origin === ${JSON.stringify(origin)}) vscode.postMessage(e.data);
    else if (e.data?.type === "navigate") app.src = e.data.src;
  });
</script>
</body></html>`;
}
