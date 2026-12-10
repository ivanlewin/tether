import type { DatabaseSync } from "node:sqlite";
export type Agent = "claude" | "codex" | "agy";
export type Selection = { agent?: Agent; model?: string };
let db: DatabaseSync;
export function configureSelection(database: DatabaseSync) {
  db = database;
  db.exec(`create table if not exists session_models (session_id text primary key, agent text not null, model text);
    create table if not exists handoffs (session_id text primary key, source_id text not null);`);
}
export function selectionOf(id?: string): { agent: Agent; model?: string } {
  if (!id) return { agent: "claude" };
  const row = db?.prepare("select agent, model from session_models where session_id = ?").get(id) as { agent: Agent; model: string | null } | undefined;
  if (row) return { agent: row.agent, ...(row.model ? { model: row.model } : {}) };
  const session = db?.prepare("select agent from sessions where id = ?").get(id) as { agent: Agent } | undefined;
  return { agent: session?.agent ?? "claude" };
}
export function rememberSelection(id: string, selection: { agent: Agent; model?: string }) {
  db?.prepare("insert into session_models values (?, ?, ?) on conflict(session_id) do update set agent=excluded.agent, model=excluded.model").run(id, selection.agent, selection.model ?? null);
}
export function validateSelection(value: { agent?: unknown; model?: unknown }): Selection {
  if (value.agent !== undefined && value.agent !== "claude" && value.agent !== "codex" && value.agent !== "agy") throw new Error("Choose Claude Code, Codex or Antigravity.");
  if (value.model !== undefined && (typeof value.model !== "string" || value.model.length > 200 || /[\r\n\0]/.test(value.model))) throw new Error("The model must be a model name.");
  return { ...(value.agent ? { agent: value.agent as Agent } : {}), ...(value.model !== undefined ? { model: value.model as string } : {}) };
}

export function sessionLocation(id: string): { path: string; cwd: string | null } | undefined {
  return db?.prepare("select path, cwd from sessions where id = ?").get(id) as { path: string; cwd: string | null } | undefined;
}
