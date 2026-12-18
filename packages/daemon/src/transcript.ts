// A session's conversation as Claude Code shows it: the active branch of the JSONL file, turned into
// items for the web app. The file is read whole once, then only the bytes added since. See
// DESIGN.md, "Web app".
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { codexRecord } from "./codex-history.ts";
import { basename } from "node:path";
import { describeTool } from "./claude.ts";
import { FILES_MARK } from "./attach.ts";
import { queuedPrompt } from "./parse.ts";

export type ToolResult = { text: string; error: boolean; truncated: boolean; images: number };

// Tether's voice mode puts this before what the person said (runner.ts tells Claude Code what it means).
export const VOICE_MARK = "[voice] ";

export type Item =
  | { id: string; kind: "user"; ts: string | null; text: string; images: number; voice?: true; files?: string[] }
  | { id: string; kind: "command"; ts: string | null; name: string; args: string }
  | { id: string; kind: "assistant"; ts: string | null; text: string }
  | { id: string; kind: "thinking"; ts: string | null; text: string }
  | { id: string; kind: "tool"; ts: string | null; tool_id: string; name: string; input: Record<string, unknown>; summary: string; result: ToolResult | null }
  | { id: string; kind: "notice"; ts: string | null; text: string; level: "info" | "error"; detail?: string };

// Records with a uuid. Only user, assistant and system records are kept whole; the others
// (attachments) are only links in the parent chain.
type Rec = { uuid: string; parent: string | null; logicalParent: string | null; type: string; raw: any | null };

type Cache = { path: string; offset: number; recs: Map<string, Rec>; order: string[]; results: Map<string, ToolResult>; rest: string; used: number };

const MAX_RESULT = 12_000;
const MAX_INPUT_STRING = 20_000;
const CACHE_SIZE = 4;
const caches = new Map<string, Cache>();

// Wrappers the harness adds to user text. They are not what the person wrote.
const NOISE_RE = /<(system-reminder|local-command-caveat|command-message|task-notification|ide_opened_file|ide_selection)>[\s\S]*?<\/\1>/g;

function load(path: string): Cache {
  let c = caches.get(path);
  const size = statSync(path).size;
  if (!c || size < c.offset) {
    c = { path, offset: 0, recs: new Map(), order: [], results: new Map(), rest: "", used: 0 };
    caches.set(path, c);
    if (caches.size > CACHE_SIZE) {
      const oldest = [...caches.values()].sort((a, b) => a.used - b.used)[0];
      caches.delete(oldest.path);
    }
  }
  c.used = Date.now();
  if (size === c.offset) return c;
  const fd = openSync(path, "r");
  const buf = Buffer.alloc(size - c.offset);
  try {
    readSync(fd, buf, 0, buf.length, c.offset);
  } finally {
    closeSync(fd);
  }
  c.offset = size;
  const text = c.rest + buf.toString("utf8");
  const lines = text.split("\n");
  // The last line can still be in the middle of a write.
  c.rest = lines.pop() ?? "";
  for (const line of lines) add(c, line);
  return c;
}

function add(c: Cache, line: string) {
  if (!line) return;
  let r: any;
  try {
    r = JSON.parse(line);
  } catch {
    return;
  }
  if (basename(c.path).startsWith("rollout-")) {
    r = codexRecord(r, `codex:${c.order.length}`, c.order.at(-1) ?? null);
    if (!r) return;
  }
  // A subagent's own file (subagents.ts) is all sidechain; in a session file a sidechain is not
  // the conversation.
  if (typeof r.uuid !== "string" || (r.isSidechain && !c.path.includes("/subagents/"))) return;
  const keep = r.type === "user" || r.type === "assistant" || r.type === "system" || !!queuedPrompt(r);
  if (!c.recs.has(r.uuid)) c.order.push(r.uuid);
  c.recs.set(r.uuid, {
    uuid: r.uuid,
    parent: r.parentUuid ?? null,
    logicalParent: r.logicalParentUuid ?? null,
    type: r.type,
    raw: keep ? r : null,
  });
  if (r.type === "user" && Array.isArray(r.message?.content)) {
    for (const b of r.message.content) {
      if (b?.type === "tool_result" && typeof b.tool_use_id === "string") c.results.set(b.tool_use_id, toolResult(b));
    }
  }
}

function toolResult(b: any): ToolResult {
  let text = "";
  let images = 0;
  if (typeof b.content === "string") text = b.content;
  else if (Array.isArray(b.content)) {
    for (const x of b.content) {
      if (x?.type === "text") text += (text ? "\n" : "") + x.text;
      else if (x?.type === "image") images++;
    }
  }
  const truncated = text.length > MAX_RESULT;
  return { text: truncated ? text.slice(0, MAX_RESULT) : text, error: b.is_error === true, truncated, images };
}

// The records on the active branch, oldest first: from the last record back to the root, and
// across a compaction (its boundary has no parent, only a logical one).
function branch(c: Cache): Rec[] {
  let leaf: Rec | undefined;
  for (let i = c.order.length - 1; i >= 0 && !leaf; i--) {
    const r = c.recs.get(c.order[i])!;
    if (r.type === "user" || r.type === "assistant") leaf = r;
  }
  const out: Rec[] = [];
  const seen = new Set<string>();
  for (let r = leaf; r && !seen.has(r.uuid); ) {
    seen.add(r.uuid);
    out.push(r);
    const next: string | null = r.parent ?? r.logicalParent;
    r = next ? c.recs.get(next) : undefined;
  }
  return out.reverse();
}

function cleanUser(text: string): string {
  return text.replace(NOISE_RE, "").trim();
}

function clipInput(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input ?? {})) {
    out[k] = typeof v === "string" && v.length > MAX_INPUT_STRING ? v.slice(0, MAX_INPUT_STRING) + "\n…" : v;
  }
  return out;
}

// A user message's content: a string, or text and image blocks.
function userContent(content: unknown, ts: string | null, id: (i: number) => string): Item[] {
  if (typeof content === "string") return userText(content, ts, id(0));
  if (!Array.isArray(content)) return [];
  let text = "";
  let images = 0;
  for (const b of content) {
    if (b?.type === "text") text += (text ? "\n\n" : "") + b.text;
    else if (b?.type === "image") images++;
  }
  if (!text && !images) return [];
  const items = userText(text, ts, id(0));
  if (images && items[0]?.kind === "user") items[0].images = images;
  else if (images) items.push({ id: id(1), kind: "user", ts, text: "", images });
  return items;
}

function itemsOf(rec: Rec, results: Map<string, ToolResult>): Item[] {
  const r = rec.raw;
  if (!r) return [];
  const ts: string | null = r.timestamp ?? null;
  const id = (i: number) => `${rec.uuid}:${i}`;

  if (r.type === "system") {
    switch (r.subtype) {
      case "compact_boundary":
        return [{ id: id(0), kind: "notice", ts, level: "info", text: "Conversation compacted" }];
      case "api_error":
        return [{ id: id(0), kind: "notice", ts, level: "error", text: r.error?.formatted ?? r.error?.message ?? "API error" }];
      case "away_summary":
      case "informational":
      case "scheduled_task_fire":
        return typeof r.content === "string" ? [{ id: id(0), kind: "notice", ts, level: "info", text: r.content }] : [];
      default:
        return [];
    }
  }

  // A message sent while Claude Code worked: the person's words, as a user message.
  const queued = queuedPrompt(r);
  if (queued) return userContent(queued, ts, id);

  if (r.type === "user") {
    const content = r.message?.content;
    if (r.isCompactSummary) {
      const text = typeof content === "string" ? content : "";
      return [{ id: id(0), kind: "notice", ts, level: "info", text: "Summary of the earlier conversation", detail: text }];
    }
    if (r.isMeta) return [];
    return userContent(content, ts, id);
  }

  if (r.type === "assistant") {
    const content = r.message?.content;
    if (!Array.isArray(content)) return [];
    const out: Item[] = [];
    content.forEach((b: any, i: number) => {
      if (b?.type === "text" && b.text?.trim()) {
        if (r.isApiErrorMessage) out.push({ id: id(i), kind: "notice", ts, level: "error", text: b.text });
        else out.push({ id: id(i), kind: "assistant", ts, text: b.text });
      } else if (b?.type === "thinking" && b.thinking?.trim()) out.push({ id: id(i), kind: "thinking", ts, text: b.thinking });
      else if (b?.type === "tool_use") {
        const input = b.input ?? {};
        out.push({
          id: id(i),
          kind: "tool",
          ts,
          tool_id: b.id,
          name: b.name,
          input: clipInput(input),
          summary: describeTool(b.name, input),
          result: results.get(b.id) ?? null,
        });
      }
    });
    return out;
  }
  return [];
}

function userText(raw: string, ts: string | null, id: string): Item[] {
  const cmd = raw.match(/<command-name>([\s\S]*?)<\/command-name>/);
  if (cmd) {
    const args = raw.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1] ?? "";
    return [{ id, kind: "command", ts, name: cmd[1].trim(), args: args.trim() }];
  }
  const out = raw.match(/<local-command-(stdout|stderr)>([\s\S]*?)<\/local-command-\1>/);
  if (out) {
    const text = out[2].replace(/\x1b\[[0-9;]*m/g, "").trim();
    return text ? [{ id, kind: "notice", ts, level: out[1] === "stderr" ? "error" : "info", text: "Command output", detail: text }] : [];
  }
  const text = cleanUser(raw);
  if (!text) return [];
  if (/^\[Request interrupted by user/.test(text)) return [{ id, kind: "notice", ts, level: "info", text: "Interrupted" }];
  if (text.startsWith(VOICE_MARK)) return [{ id, kind: "user", ts, text: text.slice(VOICE_MARK.length).trim(), images: 0, voice: true }];
  // Files attached in Tether: their paths follow FILES_MARK (attach.ts).
  const at = text.lastIndexOf(FILES_MARK);
  if (at >= 0) {
    const files = text.slice(at + FILES_MARK.length).split("\n").map((l) => l.replace(/^- /, "").trim()).filter(Boolean);
    return [{ id, kind: "user", ts, text: text.slice(0, at).trim(), images: 0, files }];
  }
  return [{ id, kind: "user", ts, text, images: 0 }];
}

// The n-th picture in a user record (GET /sessions/:id/image/:uuid/:n).
export function imageOf(path: string, uuid: string, n: number): { mime: string; data: Buffer } | null {
  const content = load(path).recs.get(uuid)?.raw?.message?.content;
  if (!Array.isArray(content)) return null;
  const img = content.filter((b: any) => b?.type === "image" && b.source?.type === "base64")[n];
  if (!img || !/^image\/(png|jpeg|gif|webp)$/.test(img.source.media_type)) return null;
  return { mime: img.source.media_type, data: Buffer.from(img.source.data, "base64") };
}

// All items on the active branch, oldest first.
export function transcript(path: string): Item[] {
  const c = load(path);
  const out: Item[] = [];
  for (const rec of branch(c)) out.push(...itemsOf(rec, c.results));
  return out;
}
