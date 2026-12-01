// Live Claude Code processes. Each one writes ~/.claude/sessions/<pid>.json and keeps it current.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CLAUDE_HOME } from "./indexer.ts";

const RUNNING_DIR = join(CLAUDE_HOME, "sessions");

export type Live = {
  pid: number;
  session_id: string;
  cwd: string | null;
  // "busy": Claude is working. "idle": it waits for the person.
  status: string | null;
  entrypoint: string | null;
  updated_at: number | null;
  // The Remote Control session (claude.ai/code, the Claude app) when Remote Control is on.
  bridge: string | null;
};

export function liveProcesses(): Live[] {
  if (!existsSync(RUNNING_DIR)) return [];
  const out: Live[] = [];
  for (const f of readdirSync(RUNNING_DIR)) {
    if (!f.endsWith(".json")) continue;
    try {
      const s = JSON.parse(readFileSync(join(RUNNING_DIR, f), "utf8"));
      if (typeof s.pid !== "number" || typeof s.sessionId !== "string") continue;
      process.kill(s.pid, 0);
      out.push({
        pid: s.pid,
        session_id: s.sessionId,
        cwd: s.cwd ?? null,
        status: s.status ?? null,
        entrypoint: s.entrypoint ?? null,
        updated_at: s.statusUpdatedAt ?? s.updatedAt ?? null,
        bridge: typeof s.bridgeSessionId === "string" && /^session_[A-Za-z0-9]+$/.test(s.bridgeSessionId) ? s.bridgeSessionId : null,
      });
    } catch {
      // Unreadable file, or the process is gone.
    }
  }
  return out;
}

export function runningPid(session_id: string): number | null {
  return liveProcesses().find((p) => p.session_id === session_id)?.pid ?? null;
}
