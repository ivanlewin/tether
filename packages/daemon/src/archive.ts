// Archived sessions. A session is archived when Tether archived it, or when the Claude Code
// extension did and Tether has not unarchived it since. Claude's list lives in that extension's
// private VS Code storage: Tether reads it and never writes it.
import type { DatabaseSync } from "node:sqlite";
import { DatabaseSync as Sqlite } from "node:sqlite";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// VS Code keeps each extension's globalState as one JSON value in this SQLite file.
const VSCODE_STATE = join(homedir(), "Library", "Application Support", "Code", "User", "globalStorage", "state.vscdb");
const CLAUDE_STATE_KEY = "Anthropic.claude-code";

let claudeCache: { mtime: number; ids: Set<string> } | null = null;

export function claudeArchivedIds(): Set<string> {
  let mtime: number;
  try {
    mtime = statSync(VSCODE_STATE).mtimeMs;
  } catch {
    return new Set();
  }
  if (claudeCache?.mtime === mtime) return claudeCache.ids;
  let ids = new Set<string>();
  try {
    const db = new Sqlite(VSCODE_STATE, { readOnly: true });
    const row = db.prepare("select value from ItemTable where key = ?").get(CLAUDE_STATE_KEY) as { value: string } | undefined;
    db.close();
    const hidden = row ? JSON.parse(row.value)?.hiddenSessionIds : null;
    if (Array.isArray(hidden)) ids = new Set(hidden.filter((x: unknown): x is string => typeof x === "string"));
  } catch {
    // VS Code is mid-write or the format changed: keep the last list.
    return claudeCache?.ids ?? ids;
  }
  claudeCache = { mtime, ids };
  return ids;
}

// Kept outside the schema rebuild in db.ts: an index rebuild must not forget what was archived.
export function ensureArchiveTable(db: DatabaseSync) {
  db.exec(`create table if not exists archive (
    session_id text primary key,
    archived integer not null,
    at text not null
  )`);
}

export function archivedIds(db: DatabaseSync): Set<string> {
  const out = new Set(claudeArchivedIds());
  for (const r of db.prepare("select session_id, archived from archive").all() as { session_id: string; archived: number }[]) {
    if (r.archived) out.add(r.session_id);
    else out.delete(r.session_id);
  }
  return out;
}

export function setArchived(db: DatabaseSync, ids: string[], archived: boolean) {
  const at = new Date().toISOString();
  const up = db.prepare(
    "insert into archive(session_id, archived, at) values (?, ?, ?) on conflict(session_id) do update set archived = excluded.archived, at = excluded.at",
  );
  db.exec("begin");
  for (const id of ids) up.run(id, archived ? 1 : 0, at);
  db.exec("commit");
}
