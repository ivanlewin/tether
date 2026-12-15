// The subagents that a Claude Code session started with the Agent tool. Each one writes its own
// transcript in <session>/subagents/agent-<id>.jsonl, and agent-<id>.meta.json names the Agent call
// that started it (toolUseId). A subagent's own Agent calls write to the same folder, so one lookup
// by call id also finds nested subagents. See DESIGN.md, "Facts".
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";
import { transcript, type Item } from "./transcript.ts";

export type Subagent = { items: Item[]; finished: boolean; agent_type: string | null };

export function subagentOf(sessionPath: string, toolUseId: string): Subagent | null {
  const dir = join(sessionPath.replace(/\.jsonl$/, ""), "subagents");
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir);
  for (const f of files) {
    if (!f.endsWith(".meta.json")) continue;
    let meta: any;
    try {
      meta = JSON.parse(readFileSync(join(dir, f), "utf8"));
    } catch {
      continue;
    }
    if (meta?.toolUseId !== toolUseId) continue;
    const path = join(dir, f.replace(/\.meta\.json$/, ".jsonl"));
    if (!existsSync(path)) return null;
    return { items: transcript(path), finished: meta.finished === true, agent_type: typeof meta.agentType === "string" ? meta.agentType : null };
  }
  // Older Claude Code wrote no meta file: the subagent's first message is the Agent call's prompt.
  const call = findCall(sessionPath, toolUseId, dir, files);
  if (!call) return null;
  const prompt = String(call.input.prompt ?? "").replace(/\n…$/, "");
  if (!prompt) return null;
  for (const f of files) {
    if (!f.endsWith(".jsonl")) continue;
    const path = join(dir, f);
    const content = firstMessage(path);
    if (typeof content === "string" && content.startsWith(prompt)) {
      return { items: transcript(path), finished: call.result !== null, agent_type: typeof call.input.subagent_type === "string" ? call.input.subagent_type : null };
    }
  }
  return null;
}

type ToolItem = Extract<Item, { kind: "tool" }>;

// The Agent call: in the session, or in one of its subagents (a nested one).
function findCall(sessionPath: string, toolUseId: string, dir: string, files: string[]): ToolItem | null {
  const paths = [sessionPath, ...files.filter((f) => f.endsWith(".jsonl")).map((f) => join(dir, f))];
  for (const p of paths) {
    const it = transcript(p).find((i): i is ToolItem => i.kind === "tool" && i.tool_id === toolUseId);
    if (it) return it;
  }
  return null;
}

// The text of a transcript's first record, without reading the whole file.
function firstMessage(path: string): unknown {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(256 * 1024);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const line = buf.subarray(0, n).toString("utf8").split("\n")[0];
    return JSON.parse(line)?.message?.content;
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}
