// Voice: the daemon mints a short-lived OpenAI Realtime key for the page at /voice, and runs the
// page's tool calls against the index. The standard API key stays in the Keychain and in this
// process; the browser only gets the short-lived one. See ../../../DESIGN.md, "Voice".
import type { DatabaseSync } from "node:sqlite";
import { execFile, spawn } from "node:child_process";
import { userInfo } from "node:os";
import { basename } from "node:path";
import { search, SESSION_COLUMNS, type SessionSummary } from "./search.ts";
import { liveProcesses } from "./live.ts";

const KEYCHAIN_SERVICE = "tether-openai";
const KEYCHAIN_LABEL = "Tether OpenAI API key";
const MODEL = process.env.TETHER_VOICE_MODEL ?? "gpt-realtime-2.1";
const VOICE = process.env.TETHER_VOICE ?? "marin";
const TRANSCRIBE_MODEL = process.env.TETHER_TRANSCRIBE_MODEL ?? "gpt-transcribe";
const TIMEOUT_MS = 15_000;

// Spoken answers must stay short, so tool results carry only what a reply can use.
const MAX_RESULTS = 8;
const MAX_MESSAGES = 30;
const MAX_TEXT = 700;

export class VoiceError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const INSTRUCTIONS = `You are Tether, a voice assistant for the person's coding agent sessions (Claude Code) on their Mac.

How to speak:
- Speak in the language the person speaks.
- Be brief: one to three short sentences, then stop. Offer more detail instead of giving it all.
- No lists, no markdown, no code. Never say session ids, full paths or long file names. Say project and branch names in a natural way.
- Times: say "two hours ago", not timestamps.

How to work:
- Use the tools to answer anything about sessions. Never invent what a session contains.
- To find a past conversation, use search_sessions with a few distinctive words. If nothing matches, try other words once, then say that you did not find it.
- To answer "what is running" or "what waits for me", use list_sessions with filter "live". Status "busy" means Claude is working; "idle" means it waits for the person.
- To tell what a session said or decided, use read_session (part "end" for the latest state), then summarize it in your own words.
- You can only look at sessions. You cannot send messages to them, start them or change them yet. If asked, say so in one sentence.`;

const TOOLS = [
  {
    type: "function",
    name: "search_sessions",
    description: "Full-text search over the content of all Claude Code sessions (prompts, replies, tool calls). Returns the best sessions with matching excerpts.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "A few distinctive words. All words must match; the last one also matches as a prefix." },
        project: { type: "string", description: "Optional. Only sessions of this project (repository folder name), for example \"endless\"." },
        limit: { type: "integer", description: `How many sessions to return, 1 to ${MAX_RESULTS}. Default 5.` },
      },
      required: ["query"],
    },
  },
  {
    type: "function",
    name: "list_sessions",
    description: "Sessions that are open now (\"live\", with status busy or idle) or the most recently active ones (\"recent\").",
    parameters: {
      type: "object",
      properties: {
        filter: { type: "string", enum: ["live", "recent"] },
        project: { type: "string", description: "Optional. Only sessions of this project (repository folder name)." },
        limit: { type: "integer", description: `1 to ${MAX_RESULTS}. Default 5.` },
      },
      required: ["filter"],
    },
  },
  {
    type: "function",
    name: "read_session",
    description: "The text messages of one session (the person's prompts and Claude's replies, no tool output).",
    parameters: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "From search_sessions or list_sessions." },
        part: { type: "string", enum: ["end", "start"], description: "\"end\" for the latest messages (default), \"start\" for the first ones." },
        max_messages: { type: "integer", description: `1 to ${MAX_MESSAGES}. Default 12.` },
      },
      required: ["session_id"],
    },
  },
];

// --- The API key ---------------------------------------------------------------------------------

function account(): string {
  return process.env.USER || userInfo().username;
}

function readKey(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "/usr/bin/security",
      ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account(), "-w"],
      { timeout: TIMEOUT_MS },
      (err, stdout) => resolve(err ? null : stdout.toString().trim() || null),
    );
  });
}

// The key goes to `security` on stdin (its interactive mode), never in a command line, where other
// processes could see it. `security`'s own -w prompt cuts input at 128 characters, and OpenAI
// project keys are longer, so Tether reads the key itself.
export async function saveKeyInteractively(): Promise<boolean> {
  const key = (await readSecret("OpenAI API key (input is hidden): ")).trim();
  if (!/^sk-[A-Za-z0-9_-]{20,}$/.test(key)) {
    console.error(`That does not look like an OpenAI API key (${key.length} characters). Nothing was saved.`);
    return false;
  }
  const ok = await new Promise<boolean>((resolve) => {
    const p = spawn("/usr/bin/security", ["-i"], { stdio: ["pipe", "ignore", "inherit"] });
    p.on("exit", (code) => resolve(code === 0));
    p.stdin.end(`add-generic-password -U -s ${KEYCHAIN_SERVICE} -a "${account()}" -l "${KEYCHAIN_LABEL}" -w "${key}"\n`);
  });
  if (!ok || (await readKey()) !== key) {
    console.error("The Keychain did not keep the key.");
    return false;
  }
  console.log(`Saved ${key.length} characters in the Keychain item "${KEYCHAIN_LABEL}".`);
  return true;
}

// Reads one line without echo. A pipe works too: pbpaste | tether set-openai-key
function readSecret(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    return new Promise((resolve) => {
      let s = "";
      stdin.setEncoding("utf8");
      stdin.on("data", (d) => (s += d)).on("end", () => resolve(s.split("\n")[0]));
    });
  }
  process.stdout.write(prompt);
  stdin.setRawMode(true);
  stdin.setEncoding("utf8");
  stdin.resume();
  return new Promise((resolve, reject) => {
    let buf = "";
    const finish = (err?: Error) => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write("\n");
      if (err) reject(err);
      else resolve(buf);
    };
    const onData = (chunk: string) => {
      // Some terminals wrap a paste in bracketed-paste markers.
      for (const ch of chunk.replace(/\x1b\[20[01]~/g, "")) {
        if (ch === "\r" || ch === "\n") return finish();
        if (ch === "\u0003") return finish(new Error("Cancelled."));
        if (ch === "\u007f" || ch === "\b") buf = buf.slice(0, -1);
        else if (ch === "\u0015") buf = "";
        else if (ch >= " ") buf += ch;
      }
    };
    stdin.on("data", onData);
  });
}

// --- The short-lived key for the page ------------------------------------------------------------

export async function mintClientSecret(): Promise<{ value: string; expires_at: number | null; model: string }> {
  const key = await readKey();
  if (!key) throw new VoiceError("no_key", "No OpenAI API key. Run `tether set-openai-key` in a terminal.");
  const res = await fetch("https://api.openai.com/v1/realtime/client_secrets", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
    body: JSON.stringify({
      session: {
        type: "realtime",
        model: MODEL,
        instructions: INSTRUCTIONS,
        tools: TOOLS,
        tool_choice: "auto",
        audio: {
          input: { transcription: { model: TRANSCRIBE_MODEL }, turn_detection: { type: "semantic_vad" } },
          output: { voice: VOICE },
        },
      },
    }),
  });
  const body = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) {
    const msg = body?.error?.message ?? `OpenAI returned ${res.status}.`;
    throw new VoiceError(res.status === 401 ? "bad_key" : "openai_error", res.status === 401 ? `OpenAI refused the key: ${msg}` : msg);
  }
  const value = body.value ?? body.client_secret?.value;
  if (typeof value !== "string") throw new VoiceError("openai_error", "OpenAI returned no client secret.");
  return { value, expires_at: body.expires_at ?? body.client_secret?.expires_at ?? null, model: MODEL };
}

// --- Tools ---------------------------------------------------------------------------------------

export function runTool(db: DatabaseSync, name: string, args: any): unknown {
  switch (name) {
    case "search_sessions":
      return searchSessions(db, String(args?.query ?? ""), args?.project, args?.limit);
    case "list_sessions":
      return listSessions(db, args?.filter === "recent" ? "recent" : "live", args?.project, args?.limit);
    case "read_session":
      return readSession(db, String(args?.session_id ?? ""), args?.part === "start" ? "start" : "end", args?.max_messages);
    default:
      throw new VoiceError("unknown_tool", `No tool named ${name}.`);
  }
}

function clamp(n: unknown, dflt: number, max: number): number {
  const v = typeof n === "number" && Number.isFinite(n) ? Math.round(n) : dflt;
  return Math.max(1, Math.min(max, v));
}

function project(s: SessionSummary): string {
  return basename(s.repo_root ?? s.cwd ?? "") || "unknown";
}

function inProject(s: SessionSummary, p: unknown): boolean {
  return typeof p !== "string" || !p.trim() || project(s).toLowerCase().includes(p.trim().toLowerCase());
}

export function ago(ts: string | number | null): string | null {
  if (ts === null) return null;
  const t = typeof ts === "number" ? ts : Date.parse(ts);
  if (!Number.isFinite(t)) return null;
  const min = Math.round((Date.now() - t) / 60000);
  const unit = (n: number, u: string) => `${n} ${u}${n === 1 ? "" : "s"} ago`;
  if (min < 1) return "just now";
  if (min < 60) return unit(min, "minute");
  if (min < 48 * 60) return unit(Math.round(min / 60), "hour");
  return unit(Math.round(min / 1440), "day");
}

function brief(s: SessionSummary) {
  const checkout = s.worktree && s.repo_root && s.worktree !== s.repo_root ? basename(s.worktree) : null;
  return {
    session_id: s.id,
    title: s.title,
    project: project(s),
    ...(checkout ? { worktree: checkout } : {}),
    branch: s.git_branch,
    last_active: ago(s.updated_at),
  };
}

// Code and long text read badly aloud; the model gets a marker instead.
function speakable(text: string, max = MAX_TEXT): string {
  const t = text
    .replace(/```[\s\S]*?```/g, " [code] ")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > max ? t.slice(0, max) + "…" : t;
}

function searchSessions(db: DatabaseSync, query: string, p: unknown, limit: unknown) {
  const n = clamp(limit, 5, MAX_RESULTS);
  const live = new Map(liveProcesses().map((l) => [l.session_id, l.status]));
  // Prompts and replies read better aloud than tool output; tool output only when nothing else matches.
  const find = (include_tools: boolean) => search(db, query, { limit: 60, hits_per_session: 2, include_tools }).filter((s) => inProject(s, p)).slice(0, n);
  let results = find(false);
  if (!results.length) results = find(true);
  return {
    count: results.length,
    sessions: results.map((s) => ({
      ...brief(s),
      ...(live.has(s.id) ? { status: live.get(s.id) } : {}),
      matches: s.hits.map((h) => `${h.role === "user" ? "Person" : h.role === "assistant" ? "Claude" : "Title"}: ${speakable(h.snippet.replace(/[«»]/g, ""), 300)}`),
    })),
  };
}

function getSession(db: DatabaseSync, id: string): SessionSummary | undefined {
  return db.prepare(`select ${SESSION_COLUMNS} from sessions s where s.id = ?`).get(id) as SessionSummary | undefined;
}

function lastText(db: DatabaseSync, id: string): string | null {
  const r = db
    .prepare("select role, text from messages where session_id = ? and kind = 'text' order by id desc limit 1")
    .get(id) as { role: string; text: string } | undefined;
  return r ? `${r.role === "user" ? "Person" : "Claude"}: ${speakable(r.text, 300)}` : null;
}

function listSessions(db: DatabaseSync, filter: "live" | "recent", p: unknown, limit: unknown) {
  const n = clamp(limit, 5, MAX_RESULTS);
  if (filter === "live") {
    const out = [];
    for (const l of liveProcesses().sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0))) {
      const s = getSession(db, l.session_id);
      if (!s || !inProject(s, p)) continue;
      out.push({ ...brief(s), status: l.status, status_since: ago(l.updated_at), where: l.entrypoint === "cli" ? "terminal" : "VS Code", last_message: lastText(db, s.id) });
      if (out.length >= n) break;
    }
    return { count: out.length, sessions: out };
  }
  const rows = db
    .prepare(`select ${SESSION_COLUMNS} from sessions s where s.message_count > 0 order by s.updated_at desc limit 200`)
    .all() as SessionSummary[];
  const out = rows.filter((s) => inProject(s, p)).slice(0, n).map((s) => ({ ...brief(s), last_message: lastText(db, s.id) }));
  return { count: out.length, sessions: out };
}

function readSession(db: DatabaseSync, id: string, part: "start" | "end", max: unknown) {
  const s = getSession(db, id);
  if (!s) throw new VoiceError("not_found", "No session with this id.");
  const n = clamp(max, 12, MAX_MESSAGES);
  const rows = db
    .prepare(`select role, text from messages where session_id = ? and kind = 'text' order by id ${part === "end" ? "desc" : "asc"} limit ?`)
    .all(id, n) as { role: string; text: string }[];
  if (part === "end") rows.reverse();
  const total = (db.prepare("select count(*) as n from messages where session_id = ? and kind = 'text'").get(id) as { n: number }).n;
  const status = liveProcesses().find((l) => l.session_id === id)?.status ?? "closed";
  return {
    ...brief(s),
    status,
    text_messages_total: total,
    showing: `${part === "end" ? "last" : "first"} ${rows.length}`,
    messages: rows.map((r) => ({ from: r.role === "user" ? "person" : "claude", text: speakable(r.text) })),
  };
}
