// Moves a Claude Code session to another folder, so `claude --resume` and the VS Code panel
// find it there. Claude Code files a session under ~/.claude/projects/<slug of its cwd>/.
import type { DatabaseSync } from "node:sqlite";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { join, dirname, resolve } from "node:path";
import { CLAUDE_HOME, CLAUDE_PROJECTS, indexFile } from "./indexer.ts";
import { resolveRepos } from "./repo.ts";

const RUNNING_DIR = join(CLAUDE_HOME, "sessions");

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

// Each live Claude Code process writes ~/.claude/sessions/<pid>.json with its sessionId.
export function runningPid(session_id: string): number | null {
  if (!existsSync(RUNNING_DIR)) return null;
  for (const f of readdirSync(RUNNING_DIR)) {
    if (!f.endsWith(".json")) continue;
    try {
      const s = JSON.parse(readFileSync(join(RUNNING_DIR, f), "utf8"));
      if (s.sessionId !== session_id || typeof s.pid !== "number") continue;
      process.kill(s.pid, 0);
      return s.pid;
    } catch {
      // Unreadable file, or the process is gone.
    }
  }
  return null;
}

export async function moveSession(db: DatabaseSync, session_id: string, target: string) {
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
