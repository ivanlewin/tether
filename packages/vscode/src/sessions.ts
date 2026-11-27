// Daemon client and session opening, shared by the sidebar and the quick pick.
import * as vscode from "vscode";

// The official Claude Code extension opens a session by id with this command.
const CLAUDE_OPEN = "claude-vscode.editor.open";
const PENDING_KEY = "tether.pendingOpen";
const PENDING_TTL_MS = 2 * 60 * 1000;

export type Session = {
  id: string;
  title: string;
  cwd: string | null;
  git_branch: string | null;
  updated_at: string | null;
};
export type Hit = { role: string; kind: string; snippet: string };
export type Result = Session & { hit_count: number; hits: Hit[] };
type Pending = { session_id: string; cwd: string; at: number };

export function daemonUrl(): string {
  return vscode.workspace.getConfiguration("tether").get<string>("daemonUrl") ?? "http://127.0.0.1:7433";
}

async function fetchJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(daemonUrl() + path, { signal });
  if (!res.ok) throw new Error(`daemon returned ${res.status}`);
  return (await res.json()) as T;
}

export async function searchSessions(query: string, signal?: AbortSignal): Promise<Result[]> {
  return (await fetchJson<{ results: Result[] }>(`/search?q=${encodeURIComponent(query)}&limit=40`, signal)).results;
}

export async function recentSessions(signal?: AbortSignal): Promise<Session[]> {
  return (await fetchJson<{ sessions: Session[] }>("/sessions?limit=50", signal)).sessions;
}

function workspaceContains(cwd: string): boolean {
  return (vscode.workspace.workspaceFolders ?? []).some(
    (f) => cwd === f.uri.fsPath || cwd.startsWith(f.uri.fsPath + "/"),
  );
}

// Claude Code finds a session through the folder it ran in. A session from another folder opens
// in a window for that folder; that window's Tether picks the pending session up on activation.
export async function openSession(context: vscode.ExtensionContext, s: Session) {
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

export async function consumePending(context: vscode.ExtensionContext) {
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

export function where(s: Session): string {
  const folder = s.cwd?.split("/").pop() ?? "?";
  return s.git_branch && s.git_branch !== "HEAD" ? `${folder} (${s.git_branch})` : folder;
}

export function age(ts: string | null): string {
  if (!ts) return "";
  const min = Math.round((Date.now() - Date.parse(ts)) / 60000);
  if (min < 1) return "now";
  if (min < 60) return `${min}m`;
  if (min < 48 * 60) return `${Math.round(min / 60)}h`;
  return `${Math.round(min / 1440)}d`;
}
