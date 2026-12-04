// Translate public Codex rollout records into the conversation format used by Tether's index/view.
import { execFileSync } from "node:child_process";
import type { Live } from "./live.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync, readdirSync, openSync, closeSync, readSync, statSync } from "node:fs";
export const CODEX_HOME = process.env.TETHER_CODEX_HOME ?? process.env.CODEX_HOME ?? join(homedir(), ".codex");
export const CODEX_SESSIONS = join(CODEX_HOME, "sessions");
export function codexFiles(root = CODEX_SESSIONS): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && /^rollout-.*\.jsonl$/.test(f.name)).map((f) => join(f.parentPath, f.name)).filter(codexUserSession);
}
export function codexId(path: string): string | null { return /([0-9a-f-]{36})\.jsonl$/.exec(path)?.[1] ?? null; }

// Rollout headers are immutable while turns append. Read just the first record, not the transcript.
const headers = new Map<string, { ino: number; bytes: number; user: boolean }>();
export function codexUserSession(path: string): boolean {
  let st;
  try { st = statSync(path); } catch { return false; }
  const cached = headers.get(path);
  if (cached && cached.ino === st.ino && st.size >= cached.bytes) return cached.user;
  let fd: number;
  try { fd = openSync(path, "r"); } catch { return true; }
  let data = Buffer.alloc(0);
  try {
    while (data.length < Math.min(st.size, 4 * 1024 * 1024)) {
      const chunk = Buffer.alloc(Math.min(64 * 1024, st.size - data.length));
      const n = readSync(fd, chunk, 0, chunk.length, data.length);
      if (!n) break;
      data = Buffer.concat([data, chunk.subarray(0, n)]);
      const end = data.indexOf(10);
      if (end < 0) continue;
      const r = JSON.parse(data.toString("utf8", 0, end));
      const p = r.type === "session_meta" ? r.payload : null;
      const user = !(p?.source?.subagent || p?.parent_thread_id || p?.thread_source === "guardian_review");
      headers.set(path, { ino: st.ino, bytes: end + 1, user });
      if (headers.size > 5000) headers.delete(headers.keys().next().value!);
      return user;
    }
  } catch { /* A partial header can be retried after the next append. */ }
  finally { closeSync(fd); }
  return true;
}

export function cleanCodexUserText(text: string): string {
  let result = text.trim();
  // Strip only leading runtime wrappers. Mentioning these tags in a request stays searchable.
  const setup = /^<(environment_context|user_instructions|permissions_instructions)>[\s\S]*?<\/\1>\s*/;
  const agents = /^# AGENTS\.md instructions for [^\n]*\n+<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>\s*/;
  while (setup.test(result) || agents.test(result)) result = result.replace(setup, "").replace(agents, "").trim();
  const reply = /^<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>\s*$/.exec(result);
  if (reply) {
    try {
      const answers = JSON.parse(reply[1]);
      if (Array.isArray(answers) && answers.length && answers.every((a) => typeof a.answer === "string")) {
        return answers.map((a) => answers.length === 1 ? a.answer : `${a.question || "Question"}: ${a.answer}`).join("\n\n");
      }
    } catch { /* An unrecognized reply remains visible rather than losing the person's text. */ }
  }
  return result;
}

export function codexRecord(r: any, uuid: string, parent: string | null): any | null {
  const p = r.payload;
  if (!p) return null;
  const base = { uuid, parentUuid: parent, timestamp: r.timestamp };
  if (r.type === "session_meta") return { ...base, type: "user", cwd: p.cwd, gitBranch: p.git?.branch, entrypoint: "codex", message: { content: "" } };
  if (r.type === "event_msg" && p.type === "user_message") return null;
  // response_item messages are the durable source; event_msg repeats these.
  if (r.type !== "response_item") return null;
  if (p.type === "message" && ["user", "assistant"].includes(p.role)) {
    const content = (p.content ?? []).flatMap((b: any) => {
      if (b.type === "input_text" || b.type === "output_text") return [{ type: "text", text: p.role === "user" ? cleanCodexUserText(b.text) : b.text }];
      if (b.type === "input_image") return [{ type: "image" }];
      return [];
    });
    if (!content.some((b: any) => b.type === "image" || b.text?.trim())) return null;
    return { ...base, type: p.role, message: { content } };
  }
  if (p.type === "function_call" || p.type === "custom_tool_call") {
    let input: any;
    try { input = JSON.parse(p.arguments); } catch { input = { command: p.input ?? p.arguments ?? "" }; }
    return { ...base, type: "assistant", message: { content: [{ type: "tool_use", id: p.call_id, name: p.name, input }] } };
  }
  if (p.type === "function_call_output" || p.type === "custom_tool_call_output") return { ...base, type: "user", message: { content: [{ type: "tool_result", tool_use_id: p.call_id, content: typeof p.output === "string" ? p.output : JSON.stringify(p.output) }] } };
  return null;
}

// Codex keeps its rollout open while a local client owns it. Do not start a second writer.
const holders = new Map<string, { at: number; processes: { pid: number; command: string }[] }>();
export function codexHolder(path: string, id: string, cwd: string | null, except?: number): Live | null {
  let cached = holders.get(path);
  if (!cached || Date.now() - cached.at > 1000) {
    const processes: { pid: number; command: string }[] = [];
    try {
      const output = execFileSync("/usr/sbin/lsof", ["-Fpc", "--", path], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] });
      let pid = 0;
      for (const line of output.split("\n")) {
        if (line.startsWith("p")) pid = Number(line.slice(1));
        if (line.startsWith("c") && /codex/i.test(line.slice(1))) processes.push({ pid, command: line.slice(1) });
      }
    } catch { /* No open file, or process inspection unavailable. */ }
    cached = { at: Date.now(), processes };
    holders.set(path, cached);
    if (holders.size > 100) holders.delete(holders.keys().next().value!);
  }
  const process = cached.processes.find((p) => p.pid !== except);
  return process ? { pid: process.pid, session_id: id, cwd, status: null, entrypoint: "codex", updated_at: null } : null;
}
