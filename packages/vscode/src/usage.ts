// Plan usage for Claude and Codex: a view in the Tether sidebar and a status bar item.
// The daemon reads the figures (packages/daemon/src/usage.ts) and caches them.
import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import { daemonUrl } from "./sessions";

type UsageWindow = { label: string; used_percent: number; resets_at: number | null };
type ProviderUsage = {
  provider: "claude" | "codex";
  name: string;
  plan: string | null;
  windows: UsageWindow[];
  note: string | null;
  status: "ok" | "stale" | "unavailable";
  message: string | null;
  updated_at: number | null;
};

// The daemon polls Claude at most every 2 min (its endpoint rate-limits); asking more often
// returns the cached figures.
const POLL_MS = 60_000;

async function fetchUsage(force: boolean): Promise<ProviderUsage[]> {
  const res = await fetch(`${daemonUrl()}/usage${force ? "?refresh=1" : ""}`, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`daemon returned ${res.status}`);
  return ((await res.json()) as { providers: ProviderUsage[] }).providers;
}

export class UsageProvider implements vscode.WebviewViewProvider {
  static readonly viewId = "tether.usage";
  private view?: vscode.WebviewView;
  private last: ProviderUsage[] | null = null;
  private readonly status: vscode.StatusBarItem;
  private timer: NodeJS.Timeout;

  constructor(context: vscode.ExtensionContext) {
    this.status = vscode.window.createStatusBarItem("tether.usage", vscode.StatusBarAlignment.Right, 90);
    this.status.name = "Tether usage";
    // No Usage panel any more: a click loads the numbers again (the tooltip shows them).
    this.status.command = "tether.refreshUsage";
    this.timer = setInterval(() => void this.load(false), POLL_MS);
    context.subscriptions.push(this.status, { dispose: () => clearInterval(this.timer) });
    void this.load(false);
  }

  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [] };
    view.webview.html = html(randomBytes(16).toString("base64"));
    view.webview.onDidReceiveMessage((m: { type: string }) => {
      if (m.type === "ready" && this.last) this.post();
    });
    view.onDidChangeVisibility(() => view.visible && void this.load(false));
  }

  async load(force: boolean) {
    try {
      this.last = await fetchUsage(force);
    } catch {
      this.last = null;
    }
    this.post();
    this.updateStatus();
  }

  private post() {
    void this.view?.webview.postMessage({ type: "usage", providers: this.last });
  }

  private updateStatus() {
    const ps = (this.last ?? []).filter((p) => p.windows.length);
    if (!ps.length) {
      this.status.hide();
      return;
    }
    const top = (p: ProviderUsage) => Math.round(p.windows[0].used_percent);
    this.status.text = `$(pulse) ${ps.map((p) => `${p.name} ${top(p)}%`).join(" · ")}`;
    const max = Math.max(...ps.flatMap((p) => p.windows.map((w) => w.used_percent)));
    this.status.backgroundColor =
      max >= 95 ? new vscode.ThemeColor("statusBarItem.errorBackground") : max >= 80 ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
    const md = new vscode.MarkdownString();
    for (const p of ps) {
      md.appendMarkdown(`**${p.name}**${p.plan ? ` · ${p.plan}` : ""}${p.status === "stale" ? " · _not current_" : ""}\n\n`);
      for (const w of p.windows) {
        md.appendMarkdown(`${w.label}: **${Math.round(w.used_percent)}%**${w.resets_at ? ` · resets ${resetText(w.resets_at)}` : ""}  \n`);
      }
      md.appendMarkdown("\n");
    }
    this.status.tooltip = md;
    this.status.show();
  }
}

function resetText(ms: number): string {
  const d = new Date(ms);
  const today = d.toDateString() === new Date().toDateString();
  return today
    ? d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
    : d.toLocaleDateString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });
}

function html(nonce: string): string {
  return /* html */ `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<style nonce="${nonce}">
  :root { color-scheme: light dark; }
  body { margin: 0; padding: 6px 12px 10px; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); }
  .p + .p { margin-top: 14px; }
  .ph { display: flex; align-items: baseline; gap: 6px; margin-bottom: 6px; }
  .pname { font-weight: 600; }
  .plan { font-size: 11px; color: var(--vscode-descriptionForeground); }
  .w + .w { margin-top: 8px; }
  .wh { display: flex; align-items: baseline; gap: 8px; }
  .wl { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .pct { font-variant-numeric: tabular-nums; font-weight: 600; }
  .bar { height: 4px; margin-top: 4px; border-radius: 2px; overflow: hidden;
    background: var(--vscode-editorWidget-border, var(--vscode-input-background)); }
  .fill { height: 100%; border-radius: 2px; background: var(--vscode-progressBar-background); }
  .fill.warn { background: var(--vscode-editorWarning-foreground); }
  .fill.err { background: var(--vscode-errorForeground); }
  .reset { margin-top: 3px; font-size: 11px; color: var(--vscode-descriptionForeground); font-variant-numeric: tabular-nums; }
  .msg { margin-top: 6px; font-size: 11px; color: var(--vscode-descriptionForeground); line-height: 1.4; }
  .msg.warn { color: var(--vscode-editorWarning-foreground); }
  .empty { color: var(--vscode-descriptionForeground); line-height: 1.5; }
</style>
</head>
<body>
<div id="root"><div class="empty">Loading usage…</div></div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const root = document.getElementById("root");
  let providers = null;

  function esc(s) { return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]); }
  function when(ms) {
    const d = new Date(ms), now = new Date();
    const t = d.toDateString() === now.toDateString()
      ? d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
      : d.toLocaleDateString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });
    const min = Math.round((ms - Date.now()) / 60000);
    const rel = min <= 0 ? "now" : min < 60 ? "in " + min + "m" : min < 48 * 60 ? "in " + Math.floor(min / 60) + "h " + (min % 60) + "m" : "in " + Math.round(min / 1440) + "d";
    return "Resets " + t + " (" + rel + ")";
  }
  function ago(ms) {
    const min = Math.round((Date.now() - ms) / 60000);
    return min < 1 ? "just now" : min < 60 ? min + "m ago" : Math.round(min / 60) + "h ago";
  }

  function render() {
    if (providers === null) {
      root.innerHTML = '<div class="empty">The Tether daemon is not running.</div>';
      return;
    }
    root.innerHTML = providers.map(p => {
      const windows = p.windows.map(w => {
        const pct = Math.round(w.used_percent);
        const cls = w.used_percent >= 95 ? "err" : w.used_percent >= 80 ? "warn" : "";
        return '<div class="w" role="meter" aria-label="' + esc(p.name + " " + w.label) + '" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + pct + '">' +
          '<div class="wh"><span class="wl">' + esc(w.label) + '</span><span class="pct">' + pct + '%</span></div>' +
          '<div class="bar"><div class="fill ' + cls + '" data-pct="' + Math.max(w.used_percent, 0.5) + '"></div></div>' +
          (w.resets_at ? '<div class="reset">' + esc(when(w.resets_at)) + '</div>' : "") +
        '</div>';
      }).join("");
      const msgs = [];
      if (p.message) msgs.push('<div class="msg' + (p.status === "stale" ? " warn" : "") + '">' + esc(p.message) + '</div>');
      if (p.note) msgs.push('<div class="msg">' + esc(p.note) + '</div>');
      if (p.updated_at && p.status === "stale") msgs.push('<div class="msg">Last read ' + esc(ago(p.updated_at)) + '</div>');
      return '<div class="p"><div class="ph"><span class="pname">' + esc(p.name) + '</span>' +
        (p.plan ? '<span class="plan">' + esc(p.plan) + '</span>' : "") + '</div>' + windows + msgs.join("") + '</div>';
    }).join("");
    // The CSP refuses style="" attributes; CSSOM writes are allowed.
    for (const f of root.querySelectorAll(".fill")) f.style.width = f.dataset.pct + "%";
  }

  window.addEventListener("message", ({ data: m }) => {
    if (m.type === "usage") { providers = m.providers; render(); }
  });
  // Reset countdowns age while the view stays open.
  setInterval(() => providers && render(), 60000);
  vscode.postMessage({ type: "ready" });
</script>
</body>
</html>`;
}
