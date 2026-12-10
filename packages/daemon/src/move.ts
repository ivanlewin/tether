// Changes to a Claude Code session's files: rename, move to another folder, move to the Trash.
// Claude Code files a session under ~/.claude/projects/<slug of its cwd>/.
import type { DatabaseSync } from "node:sqlite";
import { appendFileSync, closeSync, createReadStream, createWriteStream, existsSync, openSync, readSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { homedir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { CLAUDE_PROJECTS, indexFile } from "./indexer.ts";
import { runningPid } from "./live.ts";
import { resolveRepos } from "./repo.ts";

const TRASH = process.env.TETHER_TRASH ?? join(homedir(), ".Trash");

export class MoveError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export function projectSlug(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

const MAX_TITLE = 200;

// Appends the record that Claude Code's own rename writes; the newest custom-title wins, in the
// Claude Code panel and here. A running session keeps its old name in its open tab.
export function renameSession(db: DatabaseSync, session_id: string, title: string) {
  requireClaude(db, session_id);
  const row = db.prepare("select path from sessions where id = ?").get(session_id) as { path: string } | undefined;
  if (!row) throw new MoveError("not_found", "No session with this id.");
  const clean = title.replace(/\s+/g, " ").trim().slice(0, MAX_TITLE);
  if (!clean) throw new MoveError("bad_title", "The name is empty.");
  const record = JSON.stringify({ type: "custom-title", sessionId: session_id, customTitle: clean }) + "\n";
  appendFileSync(row.path, (endsWithNewline(row.path) ? "" : "\n") + record);
  indexFile(db, row.path);
  return { session_id, title: clean, running: runningPid(session_id) !== null };
}

function endsWithNewline(path: string): boolean {
  const size = statSync(path).size;
  if (size === 0) return true;
  const fd = openSync(path, "r");
  try {
    const b = Buffer.alloc(1);
    readSync(fd, b, 0, 1, size - 1);
    return b[0] === 0x0a;
  } finally {
    closeSync(fd);
  }
}

export async function moveSession(db: DatabaseSync, session_id: string, target: string) {
  requireClaude(db, session_id);
  const row = db.prepare("select path, cwd from sessions where id = ?").get(session_id) as { path: string; cwd: string | null } | undefined;
  if (!row) throw new MoveError("not_found", "No session with this id.");
  const to = resolve(target);
  if (!existsSync(to) || !statSync(to).isDirectory()) throw new MoveError("bad_target", `${to} is not a folder.`);
  const from = row.cwd;
  if (!from) throw new MoveError("no_cwd", "The session has no folder recorded.");
  if (from === to) throw new MoveError("same_folder", "The session is already in this folder.");
  const pid = runningPid(session_id);
  if (pid) throw new MoveError("session_running", `The session is still open (process ${pid}). Close it, then move it.`);

  const srcDir = dirname(row.path);
  const dstDir = join(CLAUDE_PROJECTS, projectSlug(to));
  const dst = join(dstDir, `${session_id}.jsonl`);
  if (existsSync(dst)) throw new MoveError("exists", "The target folder already has this session.");
  mkdirSync(dstDir, { recursive: true });

  // Rewrite only the "cwd" fields: the old folder itself or anything under it. Every other byte
  // stays as Claude Code wrote it. JSON.stringify gives the exact escaped form in the file.
  const oldJson = JSON.stringify(from).slice(1, -1);
  const newJson = JSON.stringify(to).slice(1, -1);
  const re = new RegExp(`"cwd":"${oldJson.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=["/])`, "g");
  const tmp = dst + ".tmp";
  const out = createWriteStream(tmp);
  let rewritten = 0;
  for await (const line of createInterface({ input: createReadStream(row.path), crlfDelay: Infinity })) {
    const next = line.replace(re, () => {
      rewritten++;
      return `"cwd":"${newJson}`;
    });
    if (!out.write(next + "\n")) await once(out, "drain");
  }
  out.end();
  await once(out, "finish");
  renameSync(tmp, dst);

  // Subagent transcripts and tool outputs live in a folder named after the session.
  const sidecar = join(srcDir, session_id);
  if (existsSync(sidecar)) renameSync(sidecar, join(dstDir, session_id));
  rmSync(row.path);

  db.exec("begin");
  db.prepare("delete from files where path = ?").run(row.path);
  db.prepare("delete from messages where session_id = ?").run(session_id);
  db.prepare("delete from sessions where id = ?").run(session_id);
  db.exec("commit");
  indexFile(db, dst);
  resolveRepos(db);
  return { session_id, from, to, path: dst, rewritten };
}

// Puts a session's files in the macOS Trash (one folder per session), so a mistake can be undone
// from Finder. Claude Code then no longer lists the session.
export function trashSession(db: DatabaseSync, session_id: string) {
  requireClaude(db, session_id);
  const row = db.prepare("select path, coalesce(custom_title, ai_title, first_prompt) as title from sessions where id = ?").get(session_id) as
    | { path: string; title: string | null }
    | undefined;
  if (!row) throw new MoveError("not_found", "No session with this id.");
  const pid = runningPid(session_id);
  if (pid) throw new MoveError("session_running", `The session is still open (process ${pid}). Close it, then delete it.`);
  const label = (row.title ?? "session").replace(/[^\p{L}\p{N} _.-]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 60) || "session";
  let dest = join(TRASH, `Tether - ${label} - ${session_id.slice(0, 8)}`);
  for (let i = 2; existsSync(dest); i++) dest = join(TRASH, `Tether - ${label} - ${session_id.slice(0, 8)} ${i}`);
  mkdirSync(dest, { recursive: true });
  renameSync(row.path, join(dest, `${session_id}.jsonl`));
  const sidecar = join(dirname(row.path), session_id);
  if (existsSync(sidecar)) renameSync(sidecar, join(dest, session_id));

  db.exec("begin");
  db.prepare("delete from files where path = ?").run(row.path);
  db.prepare("delete from messages where session_id = ?").run(session_id);
  db.prepare("delete from sessions where id = ?").run(session_id);
  db.exec("commit");
  return { session_id, trashed_to: dest };
}

// Native Codex history also has its own metadata database. Claude file operations cannot edit it.
function requireClaude(db: DatabaseSync, id: string) {
  const row = db.prepare("select agent from sessions where id = ?").get(id) as { agent: string } | undefined;
  if (row?.agent === "codex") throw new MoveError("unsupported_agent", "Manage Codex session names and files in Codex. Tether can archive them here.");
  if (row?.agent === "agy") throw new MoveError("unsupported_agent", "Antigravity keeps this session in its own storage. Tether can archive it here.");
}
