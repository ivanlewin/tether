// Completion for the composer, as in Claude Code: "/" for commands and skills, "@" for the files of
// the session's folder, and paths ("~/", "./", "/…") for any folder. See DESIGN.md, "Web app".
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { probeCommands } from "./claude.ts";
import { runCommands } from "./runner.ts";
import { partFor } from "./conversation.ts";
import { CodexRpc } from "./codex-rpc.ts";
import { agyCommandsSeen } from "./agy.ts";
import type { Agent } from "./selection.ts";

export type Command = { name: string; description: string; hint: string; builtin: boolean };

const COMMANDS_TTL = 5 * 60_000;
const FILES_TTL = 20_000;
const MAX_FILES = 30_000;
const commandCache = new Map<string, { at: number; list: Promise<Command[]> }>();
const fileCache = new Map<string, { at: number; list: string[] }>();

function clean(list: { name: string; description?: string; argumentHint?: string; builtin?: boolean }[]): Command[] {
  const seen = new Set<string>();
  const out: Command[] = [];
  for (const c of list) {
    const d = c.description ?? "";
    // Internal commands, and the ones Claude Code keeps only to say that they moved.
    if (!c.name || c.name.startsWith("__") || /^\(removed\)|^Renamed to /.test(d) || seen.has(c.name)) continue;
    seen.add(c.name);
    out.push({ name: c.name, description: d, hint: c.argumentHint ?? "", builtin: !!c.builtin });
  }
  return out;
}

// The commands of the agent in the picker: the list of its session when Tether runs it now;
// otherwise, for Claude Code, its list for the folder, and for Antigravity the last list it reported.
// Codex offers no slash commands to apps.
export async function commands(cwd: string, session_id?: string, agent: Agent = "claude"): Promise<Command[]> {
  if (agent === "codex") return codexSkills(cwd);
  // The agent's own session in the conversation (another agent's session has other commands).
  const part = session_id ? partFor(session_id, agent) : null;
  const live = part ? runCommands(part) : null;
  if (live) {
    const list = clean(await live);
    if (list.length) return list;
  }
  if (agent === "agy") return clean(agyCommandsSeen(cwd));
  const hit = commandCache.get(cwd);
  if (hit && Date.now() - hit.at < COMMANDS_TTL) return hit.list;
  const list = probeCommands(cwd).then(clean);
  commandCache.set(cwd, { at: Date.now(), list });
  list.catch(() => commandCache.delete(cwd));
  return list;
}

// Codex's skills for the folder (its app-server's skills/list), as "/" items.
const codexCache = new Map<string, { at: number; list: Promise<Command[]> }>();
function codexSkills(cwd: string): Promise<Command[]> {
  const hit = codexCache.get(cwd);
  if (hit && Date.now() - hit.at < COMMANDS_TTL) return hit.list;
  const list = (async () => {
    const rpc = new CodexRpc(cwd);
    try {
      await rpc.initialize();
      const r: any = await rpc.request("skills/list", { cwds: [cwd] });
      const skills = (r.data ?? []).flatMap((e: any) => e.skills ?? []).filter((k: any) => k.enabled !== false);
      return clean(skills.map((k: any) => ({ name: k.name, description: k.shortDescription ?? k.description ?? "" })));
    } finally {
      rpc.close();
    }
  })();
  codexCache.set(cwd, { at: Date.now(), list });
  list.catch(() => codexCache.delete(cwd));
  return list;
}

function listFiles(cwd: string): string[] {
  const hit = fileCache.get(cwd);
  if (hit && Date.now() - hit.at < FILES_TTL) return hit.list;
  let list: string[] = [];
  try {
    // Tracked and new files, without the ignored ones.
    const out = execFileSync("git", ["-C", cwd, "ls-files", "-co", "--exclude-standard"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
    list = out.split("\n").filter(Boolean).slice(0, MAX_FILES);
  } catch {
    // Not a git folder: walk it, without the usual large folders.
    const skip = new Set([".git", "node_modules", ".next", "dist", "build", ".venv", "__pycache__"]);
    const walk = (rel: string, depth: number) => {
      if (list.length >= MAX_FILES || depth > 8) return;
      let names: string[] = [];
      try {
        names = readdirSync(join(cwd, rel));
      } catch {
        return;
      }
      for (const n of names) {
        if (skip.has(n)) continue;
        const r = rel ? `${rel}/${n}` : n;
        let dir = false;
        try {
          dir = statSync(join(cwd, r)).isDirectory();
        } catch {
          continue;
        }
        if (dir) walk(r, depth + 1);
        else list.push(r);
        if (list.length >= MAX_FILES) return;
      }
    };
    walk("", 0);
  }
  // The folders too, so that "@src/" can name a folder.
  const dirs = new Set<string>();
  for (const f of list) for (let d = dirname(f); d !== "." && !dirs.has(d); d = dirname(d)) dirs.add(d);
  const all = [...[...dirs].map((d) => d + "/"), ...list];
  fileCache.set(cwd, { at: Date.now(), list: all });
  return all;
}

// A score for a path against what the person typed: the file name first, then the whole path,
// then the letters in order. Higher is better; -1 is no match.
function score(path: string, q: string): number {
  if (!q) return 1;
  const p = path.toLowerCase();
  const base = p.replace(/\/$/, "").split("/").pop()!;
  if (base.startsWith(q)) return 400 - base.length;
  if (base.includes(q)) return 300 - base.length;
  if (p.includes(q)) return 200 - p.length / 10;
  let i = 0;
  for (const ch of p) if (ch === q[i]) i++;
  return i === q.length ? 100 - p.length / 10 : -1;
}

export function files(cwd: string, q: string, limit = 40): { path: string; dir: boolean }[] {
  if (!existsSync(cwd)) return [];
  const query = q.toLowerCase();
  const scored: [number, string][] = [];
  for (const f of listFiles(cwd)) {
    const s = score(f, query);
    if (s >= 0) scored.push([s, f]);
  }
  // With nothing typed: the top folders and files, short paths first.
  if (!query) scored.sort((a, b) => a[1].split("/").length - b[1].split("/").length || a[1].localeCompare(b[1]));
  else scored.sort((a, b) => b[0] - a[0] || a[1].length - b[1].length);
  return scored.slice(0, limit).map(([, f]) => ({ path: f, dir: f.endsWith("/") }));
}

// The entries of the folder in a typed path ("~/pro" → the entries of ~ that start with "pro").
export function paths(cwd: string, typed: string, limit = 50): { name: string; dir: boolean }[] {
  const full = typed.startsWith("~") ? homedir() + typed.slice(1) : isAbsolute(typed) ? typed : resolve(cwd, typed);
  const folder = typed.endsWith("/") ? full : dirname(full);
  const start = typed.endsWith("/") ? "" : full.slice(folder.length + 1).toLowerCase();
  let names: string[] = [];
  try {
    names = readdirSync(folder);
  } catch {
    return [];
  }
  const out: { name: string; dir: boolean }[] = [];
  for (const n of names.sort((a, b) => a.localeCompare(b))) {
    if (!n.toLowerCase().startsWith(start)) continue;
    if (n.startsWith(".") && !start.startsWith(".")) continue;
    let dir = false;
    try {
      dir = statSync(join(folder, n)).isDirectory();
    } catch {}
    out.push({ name: n, dir });
  }
  out.sort((a, b) => Number(b.dir) - Number(a.dir));
  return out.slice(0, limit);
}
