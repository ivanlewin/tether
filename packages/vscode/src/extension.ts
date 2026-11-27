// Tether for VS Code: a search box over the daemon's index. See ../../DESIGN.md.
import * as vscode from "vscode";

// The official Claude Code extension opens a session by id with this command.
const CLAUDE_OPEN = "claude-vscode.editor.open";
const PENDING_KEY = "tether.pendingOpen";
const PENDING_TTL_MS = 2 * 60 * 1000;
const DEBOUNCE_MS = 150;

type Session = {
  id: string;
  title: string;
  cwd: string | null;
  git_branch: string | null;
  updated_at: string | null;
};
type Result = Session & { hit_count: number; hits: { role: string; kind: string; snippet: string }[] };
type Pending = { session_id: string; cwd: string; at: number };

type Item = vscode.QuickPickItem & { session?: Session };

export function activate(context: vscode.ExtensionContext) {
  context.subscriptions.push(vscode.commands.registerCommand("tether.search", () => openSearch(context)));
  void consumePending(context);
}

export function deactivate() {}

function daemonUrl(): string {
  return vscode.workspace.getConfiguration("tether").get<string>("daemonUrl") ?? "http://127.0.0.1:7433";
}

async function fetchJson<T>(path: string, signal: AbortSignal): Promise<T> {
  const res = await fetch(daemonUrl() + path, { signal });
  if (!res.ok) throw new Error(`daemon returned ${res.status}`);
  return (await res.json()) as T;
}

function openSearch(context: vscode.ExtensionContext) {
  const qp = vscode.window.createQuickPick<Item>();
  qp.placeholder = "Search the content of your Claude Code sessions";
  qp.matchOnDescription = false;
  qp.matchOnDetail = false;
  let timer: NodeJS.Timeout | undefined;
  let inflight: AbortController | undefined;

  const run = async (query: string) => {
    inflight?.abort();
    const ac = (inflight = new AbortController());
    qp.busy = true;
    try {
      const items = query.trim()
        ? (await fetchJson<{ results: Result[] }>(`/search?q=${encodeURIComponent(query)}&limit=40`, ac.signal)).results.map(resultItem)
        : (await fetchJson<{ sessions: Session[] }>("/sessions?limit=40", ac.signal)).sessions.map(sessionItem);
      if (ac.signal.aborted) return;
      // QuickPick filters items by its own fuzzy match; alwaysShow keeps the daemon's ranking.
      qp.items = items.length ? items : [{ label: "No sessions match", alwaysShow: true }];
    } catch (e) {
      if (ac.signal.aborted) return;
      qp.items = [
        {
          label: "$(error) Tether daemon is not running",
          detail: `Start it with: tether serve   (${daemonUrl()})`,
          alwaysShow: true,
        },
      ];
    } finally {
      if (!ac.signal.aborted) qp.busy = false;
    }
  };

  qp.onDidChangeValue((v) => {
    clearTimeout(timer);
    timer = setTimeout(() => void run(v), DEBOUNCE_MS);
  });
  qp.onDidAccept(() => {
    const s = qp.selectedItems[0]?.session;
    qp.hide();
    if (s) void openSession(context, s);
  });
  qp.onDidHide(() => {
    inflight?.abort();
    qp.dispose();
  });
  qp.show();
  void run("");
}

function resultItem(r: Result): Item {
  const hit = r.hits[0];
  const snippet = hit ? hit.snippet.replace(/\s+/g, " ") : "";
  return {
    label: r.title,
    description: `${where(r)} · ${age(r.updated_at)} · ${r.hit_count} ${r.hit_count === 1 ? "hit" : "hits"}`,
    detail: hit ? `${hit.role === "user" ? "You" : hit.kind === "tool" ? "Tool" : "Claude"}: ${snippet}` : undefined,
    alwaysShow: true,
    session: r,
  };
}

function sessionItem(s: Session): Item {
  return { label: s.title, description: `${where(s)} · ${age(s.updated_at)}`, alwaysShow: true, session: s };
}

function where(s: Session): string {
  const folder = s.cwd?.split("/").pop() ?? "?";
  return s.git_branch && s.git_branch !== "HEAD" ? `${folder} (${s.git_branch})` : folder;
}

function age(ts: string | null): string {
  if (!ts) return "";
  const min = Math.round((Date.now() - Date.parse(ts)) / 60000);
  if (min < 60) return `${min} min ago`;
  if (min < 48 * 60) return `${Math.round(min / 60)} h ago`;
  return `${Math.round(min / 1440)} d ago`;
}

function workspaceContains(cwd: string): boolean {
  return (vscode.workspace.workspaceFolders ?? []).some(
    (f) => cwd === f.uri.fsPath || cwd.startsWith(f.uri.fsPath + "/"),
  );
}

// Claude Code finds a session through the folder it ran in. A session from another folder opens
// in a window for that folder; that window's Tether picks the pending session up on activation.
async function openSession(context: vscode.ExtensionContext, s: Session) {
  if (!s.cwd || workspaceContains(s.cwd)) {
    await openInClaude(s.id);
    return;
  }
  const choice = await vscode.window.showInformationMessage(
    `This session ran in ${s.cwd}.`,
    "Open in a new window",
    "Open here",
  );
  if (choice === "Open here") await openInClaude(s.id);
  else if (choice === "Open in a new window") {
    const pending: Pending = { session_id: s.id, cwd: s.cwd, at: Date.now() };
    await context.globalState.update(PENDING_KEY, pending);
    await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(s.cwd), { forceNewWindow: true });
  }
}

async function consumePending(context: vscode.ExtensionContext) {
  const p = context.globalState.get<Pending>(PENDING_KEY);
  if (!p || Date.now() - p.at > PENDING_TTL_MS || !workspaceContains(p.cwd)) return;
  await context.globalState.update(PENDING_KEY, undefined);
  await openInClaude(p.session_id);
}

async function openInClaude(session_id: string) {
  try {
    await vscode.commands.executeCommand(CLAUDE_OPEN, session_id);
  } catch (e) {
    vscode.window.showErrorMessage(`Claude Code could not open the session: ${String(e)}`);
  }
}
