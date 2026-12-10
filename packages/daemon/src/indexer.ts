// Incremental indexer: reads only the bytes appended since the last run of each JSONL file.
import type { DatabaseSync } from "node:sqlite";
import { openSync, readSync, closeSync, statSync, readdirSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, basename } from "node:path";
import { codexFiles, codexId, codexRecord, codexUserSession } from "./codex-history.ts";
import { agyFiles, isAgyPath } from "./agy.ts";
import { syncCodexTitles } from "./codex-titles.ts";
import { parseLine } from "./parse.ts";
import { resolveRepos } from "./repo.ts";

// TETHER_CLAUDE_HOME points tests at a copy instead of the real ~/.claude.
export const CLAUDE_HOME = process.env.TETHER_CLAUDE_HOME ?? join(homedir(), ".claude");
export const CLAUDE_PROJECTS = join(CLAUDE_HOME, "projects");

const CHUNK = 4 * 1024 * 1024;
const NEWLINE = 0x0a;
const FIRST_PROMPT_MAX = 300;

type FileRow = { path: string; session_id: string; size: number; mtime_ms: number; offset: number };

export type IndexStats = { files_seen: number; files_indexed: number; messages_added: number; ms: number };

// Main session files only: <projects>/<slug>/<session_id>.jsonl. Subagent files are one level deeper.
export function listSessionFiles(root = CLAUDE_PROJECTS): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const dir of readdirSync(root, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const full = join(root, dir.name);
    for (const f of readdirSync(full, { withFileTypes: true })) {
      if (f.isFile() && f.name.endsWith(".jsonl")) out.push(join(full, f.name));
    }
  }
  return out;
}

export function indexAll(db: DatabaseSync, root = CLAUDE_PROJECTS): IndexStats {
  const t0 = performance.now();
  const files = [...listSessionFiles(root), ...codexFiles(), ...agyFiles()];
  let files_indexed = 0;
  let messages_added = 0;
  for (const path of files) {
    const added = indexFile(db, path);
    if (added !== null) {
      files_indexed++;
      messages_added += added;
    }
  }
  pruneMissing(db, new Set(files));
  syncCodexTitles(db);
  resolveRepos(db);
  return { files_seen: files.length, files_indexed, messages_added, ms: Math.round(performance.now() - t0) };
}

// Returns the number of messages added, or null when the file had not changed.
export function indexFile(db: DatabaseSync, path: string): number | null {
  let st;
  try {
    st = statSync(path);
  } catch {
    return null;
  }
  const isCodex = basename(path).startsWith("rollout-");
  const session_id = isCodex ? codexId(path) : basename(path, ".jsonl");
  if (!session_id) return null;
  if (isCodex && !codexUserSession(path)) {
    deleteSession(db, session_id);
    db.prepare("delete from files where path = ?").run(path);
    return null;
  }
  const prev = db.prepare("select * from files where path = ?").get(path) as FileRow | undefined;
  if (prev && prev.size === st.size && prev.mtime_ms === st.mtimeMs) return null;

  let offset = prev?.offset ?? 0;
  db.exec("begin");
  try {
    if (prev && st.size < prev.offset) {
      // The file was rewritten, not appended to: start again.
      deleteSession(db, session_id);
      offset = 0;
    }
    ensureSession(db, session_id, path, isCodex ? "codex" : isAgyPath(path) ? "agy" : "claude");
    const { consumed, added } = readFrom(db, path, session_id, offset, st.size);
    db.prepare(
      `insert into files(path, session_id, size, mtime_ms, offset) values (?, ?, ?, ?, ?)
       on conflict(path) do update set size = excluded.size, mtime_ms = excluded.mtime_ms, offset = excluded.offset`,
    ).run(path, session_id, st.size, st.mtimeMs, offset + consumed);
    db.exec("commit");
    return added;
  } catch (e) {
    db.exec("rollback");
    throw e;
  }
}

function readFrom(db: DatabaseSync, path: string, session_id: string, start: number, end: number) {
  const insert = db.prepare(
    "insert into messages(session_id, uuid, ts, role, kind, text) values (?, ?, ?, ?, ?, ?)",
  );
  const s = sessionUpdater(db, session_id);
  const fd = openSync(path, "r");
  let pos = start;
  let carry: Buffer = Buffer.alloc(0);
  let consumed = 0;
  let added = 0;
  try {
    while (pos < end) {
      const buf = Buffer.allocUnsafe(Math.min(CHUNK, end - pos));
      const n = readSync(fd, buf, 0, buf.length, pos);
      if (n === 0) break;
      pos += n;
      let data = carry.length ? Buffer.concat([carry, buf.subarray(0, n)]) : buf.subarray(0, n);
      let lineStart = 0;
      let nl: number;
      while ((nl = data.indexOf(NEWLINE, lineStart)) !== -1) {
        const line = data.toString("utf8", lineStart, nl);
        consumed += nl + 1 - lineStart;
        lineStart = nl + 1;
        let rec;
        if (basename(path).startsWith("rollout-")) {
          let raw;
          try { raw = JSON.parse(line); } catch { continue; }
          const normalized = codexRecord(raw, `${session_id}:${start + consumed}`, null);
          if (raw.type === "session_meta") s.meta({ ts: raw.timestamp, cwd: raw.payload.cwd, git_branch: raw.payload.git?.branch ?? null, entrypoint: "codex" }, null, 0);
          rec = normalized ? parseLine(JSON.stringify(normalized)) : null;
        } else rec = parseLine(line);
        if (!rec) continue;
        if (rec.type === "ai_title") s.aiTitle(rec.title);
        else if (rec.type === "custom_title") s.customTitle(rec.title);
        else {
          for (const m of rec.messages) {
            insert.run(session_id, m.uuid, m.ts, m.role, m.kind, m.text);
            added++;
          }
          s.meta(rec.meta, rec.human_prompt, rec.messages.length);
        }
      }
      // A line without its newline yet is still being written: keep it for the next chunk or run.
      carry = Buffer.from(data.subarray(lineStart));
    }
  } finally {
    closeSync(fd);
  }
  return { consumed, added };
}

function sessionUpdater(db: DatabaseSync, id: string) {
  return {
    aiTitle: (t: string) => setTitle(db, id, "ai_title", t),
    customTitle: (t: string) => setTitle(db, id, "custom_title", t),
    meta: (m: { ts: string | null; cwd: string | null; git_branch: string | null; entrypoint: string | null }, prompt: string | null, count: number) => {
      db.prepare(
        `update sessions set
           cwd = coalesce(cwd, ?),
           git_branch = coalesce(?, git_branch),
           entrypoint = coalesce(entrypoint, ?),
           first_prompt = coalesce(first_prompt, ?),
           started_at = coalesce(started_at, ?),
           updated_at = max(coalesce(updated_at, ''), coalesce(?, '')),
           message_count = message_count + ?
         where id = ?`,
      ).run(m.cwd, m.git_branch, m.entrypoint, prompt?.slice(0, FIRST_PROMPT_MAX) ?? null, m.ts, m.ts, count, id);
    },
  };
}

// Titles are searchable too. A session rewrites its title many times; keep one row per kind.
function setTitle(db: DatabaseSync, id: string, kind: "ai_title" | "custom_title", title: string) {
  const row = db.prepare(`select ${kind} as t from sessions where id = ?`).get(id) as { t: string | null };
  if (row.t === title) return;
  db.prepare(`update sessions set ${kind} = ? where id = ?`).run(title, id);
  db.prepare("delete from messages where session_id = ? and kind = ?").run(id, kind);
  db.prepare("insert into messages(session_id, role, kind, text) values (?, 'meta', ?, ?)").run(id, kind, title);
}

function ensureSession(db: DatabaseSync, id: string, path: string, agent: string) {
  db.prepare("insert into sessions(id, agent, path) values (?, ?, ?) on conflict(id) do update set path = excluded.path, agent = excluded.agent").run(id, agent, path);
}

function deleteSession(db: DatabaseSync, id: string) {
  db.prepare("delete from messages where session_id = ?").run(id);
  db.prepare("delete from sessions where id = ?").run(id);
}

function pruneMissing(db: DatabaseSync, present: Set<string>) {
  const rows = db.prepare("select path, session_id from files").all() as { path: string; session_id: string }[];
  for (const r of rows) {
    if (present.has(r.path)) continue;
    db.exec("begin");
    deleteSession(db, r.session_id);
    db.prepare("delete from files where path = ?").run(r.path);
    db.exec("commit");
  }
}
