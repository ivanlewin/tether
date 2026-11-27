// Daemon client and session actions, shared by the sidebar and the commands.
import * as vscode from "vscode";

// The official Claude Code extension opens a session by id with this command.
const CLAUDE_OPEN = "claude-vscode.editor.open";
const PENDING_KEY = "tether.pendingOpen";
const PENDING_TTL_MS = 2 * 60 * 1000;

export type Session = {
  id: string;
  title: string;
  cwd: string | null;
  repo_root: string | null;
  git_branch: string | null;
  updated_at: string | null;
};
export type Hit = { role: string; kind: string; snippet: string };
export type Result = Session & { worktree: string | null; archived: boolean; hit_count?: number; hits?: Hit[] };
export type Subgroup = {
  key: string;
  kind: "branch" | "worktree" | "folder";
  name: string;
  path: string;
  branch: string | null;
  exists: boolean;
  updated_at: string | null;
  sessions: Result[];
};
export type Group = { repo_root: string; name: string; exists: boolean; updated_at: string | null; count: number; subgroups: Subgroup[] };
export type Checkout = { repo_root: string; worktree: string; branch: string | null };
// No session_id: start a new session.
type Pending = { session_id?: string; cwd: string; at: number };

export class DaemonError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export function daemonUrl(): string {
  return vscode.workspace.getConfiguration("tether").get<string>("daemonUrl") ?? "http://127.0.0.1:7433";
}

async function call<T>(path: string, init?: RequestInit & { signal?: AbortSignal }): Promise<T> {
  const res = await fetch(daemonUrl() + path, init);
  const body = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) throw new DaemonError(body.error ?? "http_" + res.status, body.message ?? `The daemon returned ${res.status}.`);
  return body as T;
}

export async function fetchGroups(query: string, signal?: AbortSignal): Promise<{ groups: Group[]; archived: Result[] }> {
  const q = query.trim();
  return call(`/groups${q ? "?q=" + encodeURIComponent(q) : ""}`, { signal });
}

export async function resolveCheckout(cwd: string): Promise<Checkout> {
  return call(`/resolve?cwd=${encodeURIComponent(cwd)}`);
}

// The daemon only accepts writes that carry this header (a web page cannot add it).
function post<T>(path: string, body: unknown): Promise<T> {
  return call<T>(path, {
    method: "POST",
    headers: { "content-type": "application/json", "x-tether": "1" },
    body: JSON.stringify(body),
  });
}

export function moveSessionTo(id: string, cwd: string) {
  return post<{ from: string; to: string }>(`/sessions/${id}/move`, { cwd });
}

export function trashSession(id: string) {
  return post<{ trashed_to: string }>(`/sessions/${id}/trash`, {});
}

export function renameSession(id: string, title: string) {
  return post<{ title: string; running: boolean }>(`/sessions/${id}/rename`, { title });
}

export function setArchived(ids: string[], archived: boolean) {
  return post<{ count: number }>("/archive", { ids, archived });
}

export function workspaceContains(cwd: string): boolean {
  return (vscode.workspace.workspaceFolders ?? []).some(
    (f) => cwd === f.uri.fsPath || cwd.startsWith(f.uri.fsPath + "/"),
  );
}

// Claude Code finds a session through the folder it ran in. A session from another folder opens
// in a window for that folder; that window's Tether picks the pending session up on activation.
export async function openSession(context: vscode.ExtensionContext, s: Session, where?: "here" | "window") {
  if (!s.cwd || where === "here" || (where === undefined && workspaceContains(s.cwd))) {
    await openInClaude(s.id);
    return;
  }
  if (where === undefined) {
    const choice = await vscode.window.showInformationMessage(
      `This session ran in ${tilde(s.cwd)}.`,
      "Open in a new window",
      "Open here",
    );
    if (choice === "Open here") return openInClaude(s.id);
    if (choice !== "Open in a new window") return;
  }
  const pending: Pending = { session_id: s.id, cwd: s.cwd, at: Date.now() };
  await context.globalState.update(PENDING_KEY, pending);
  await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(s.cwd), { forceNewWindow: true });
}

// A new Claude Code session in a folder: here when this window has the folder, else in a new
// window for it (picked up by consumePending there).
export async function newSession(context: vscode.ExtensionContext, cwd?: string) {
  if (!cwd || workspaceContains(cwd)) return openInClaude();
  const pending: Pending = { cwd, at: Date.now() };
  await context.globalState.update(PENDING_KEY, pending);
  await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(cwd), { forceNewWindow: true });
}

export async function consumePending(context: vscode.ExtensionContext) {
  const p = context.globalState.get<Pending>(PENDING_KEY);
  if (!p || Date.now() - p.at > PENDING_TTL_MS || !workspaceContains(p.cwd)) return;
  await context.globalState.update(PENDING_KEY, undefined);
  await openInClaude(p.session_id);
}

// Without a session id, Claude Code opens a new session.
async function openInClaude(session_id?: string) {
  try {
    await vscode.commands.executeCommand(CLAUDE_OPEN, session_id);
  } catch (e) {
    vscode.window.showErrorMessage(`Claude Code could not open the session: ${String(e)}`);
  }
}

export function tilde(p: string): string {
  const home = process.env.HOME;
  return home && (p === home || p.startsWith(home + "/")) ? "~" + p.slice(home.length) : p;
}

// A subfolder of its checkout, when the session ran in one (apps/api, packages/chat).
export function subfolder(s: Result): string {
  const top = s.worktree ?? s.repo_root;
  return s.cwd && top && s.cwd.startsWith(top + "/") ? s.cwd.slice(top.length + 1) : "";
}

export function age(ts: string | null): string {
  if (!ts) return "";
  const min = Math.round((Date.now() - Date.parse(ts)) / 60000);
  if (min < 1) return "now";
  if (min < 60) return `${min}m`;
  if (min < 48 * 60) return `${Math.round(min / 60)}h`;
  return `${Math.round(min / 1440)}d`;
}
