// SQLite index of agent sessions. See DESIGN.md.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { ensureArchiveTable } from "./archive.ts";

export const DEFAULT_DB_PATH = join(homedir(), ".tether", "index.db");

// Bump when the schema or the parse rules change: the index is rebuilt from the JSONL files.
const SCHEMA_VERSION = 5;

export function openDb(path = DEFAULT_DB_PATH): DatabaseSync {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("pragma journal_mode = wal; pragma synchronous = normal;");
  const { user_version } = db.prepare("pragma user_version").get() as { user_version: number };
  if (user_version !== SCHEMA_VERSION) {
    db.exec(`
      drop table if exists messages_fts;
      drop table if exists messages;
      drop table if exists sessions;
      drop table if exists files;
      drop table if exists dirs;
    `);
    createSchema(db);
    db.exec(`pragma user_version = ${SCHEMA_VERSION}`);
  }
  ensureArchiveTable(db);
  return db;
}

function createSchema(db: DatabaseSync) {
  db.exec(`
    create table files (
      path text primary key,
      session_id text not null,
      size integer not null,
      mtime_ms real not null,
      offset integer not null
    );

    -- The repository a session folder belongs to, resolved once (see repo.ts).
    create table dirs (
      cwd text primary key,
      repo_root text not null,
      -- The checkout the folder is in: the main checkout or a worktree (git --show-toplevel).
      worktree text not null,
      how text not null
    );

    create table sessions (
      id text primary key,
      agent text not null,
      path text not null,
      -- The folder the session started in: Claude Code files the session under it.
      cwd text,
      repo_root text,
      worktree text,
      git_branch text,
      entrypoint text,
      ai_title text,
      custom_title text,
      first_prompt text,
      started_at text,
      updated_at text,
      message_count integer not null default 0
    );
    create index sessions_updated on sessions(updated_at desc);

    create table messages (
      id integer primary key,
      session_id text not null,
      uuid text,
      ts text,
      role text not null,
      kind text not null,
      text text not null
    );
    create index messages_session on messages(session_id, ts);

    create virtual table messages_fts using fts5(
      text,
      content = 'messages',
      content_rowid = 'id',
      tokenize = 'unicode61 remove_diacritics 2'
    );

    create trigger messages_ai after insert on messages begin
      insert into messages_fts(rowid, text) values (new.id, new.text);
    end;
    create trigger messages_ad after delete on messages begin
      insert into messages_fts(messages_fts, rowid, text) values ('delete', old.id, old.text);
    end;
  `);
}
