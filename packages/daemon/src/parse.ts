// Turns one Claude Code JSONL record into the rows the index keeps. See DESIGN.md, "Facts".

export type ParsedMessage = {
  uuid: string | null;
  ts: string | null;
  role: "user" | "assistant";
  kind: "text" | "tool";
  text: string;
};

export type ParsedRecord =
  | { type: "messages"; messages: ParsedMessage[]; meta: RecordMeta; human_prompt: string | null }
  | { type: "ai_title"; title: string }
  | { type: "custom_title"; title: string }
  | null;

export type RecordMeta = {
  ts: string | null;
  cwd: string | null;
  git_branch: string | null;
  entrypoint: string | null;
};

// Most bytes are attachments and API request blobs; skip them before JSON.parse. A message that the
// person sent while Claude Code worked is an attachment (queued_command): it is kept.
const WANTED = /"type":"(user|assistant|ai-title|custom-title|queued_command)"/;

// A message that the person sent while Claude Code was at work (typed in VS Code or a terminal, or
// Tether's "Send now"): Claude Code reads it at its next step and writes it as an attachment record,
// not as a user record. Its content (a string, or text and image blocks), or null for other records
// (task notifications and the like are queued commands too, but not the person's words).
export function queuedPrompt(r: any): string | any[] | null {
  const a = r?.type === "attachment" ? r.attachment : null;
  if (a?.type !== "queued_command" || (a.commandMode ?? "prompt") !== "prompt") return null;
  if (a.origin?.kind && a.origin.kind !== "human") return null;
  return typeof a.prompt === "string" || Array.isArray(a.prompt) ? a.prompt : null;
}

// Wrappers the harness adds around or inside user text. They are not what the person wrote.
const NOISE_TAGS = [
  "system-reminder",
  "local-command-caveat",
  "local-command-stdout",
  "local-command-stderr",
  "command-message",
  "command-args",
  "task-notification",
  "ide_opened_file",
  "ide_selection",
];
const NOISE_RE = new RegExp(`<(${NOISE_TAGS.join("|")})>[\\s\\S]*?</\\1>`, "g");

// Long enough to keep a whole shell command searchable.
const MAX_TOOL_SUMMARY = 2000;

export function parseLine(line: string): ParsedRecord {
  if (!WANTED.test(line)) return null;
  let r: any;
  try {
    r = JSON.parse(line);
  } catch {
    return null;
  }
  switch (r.type) {
    case "ai-title":
      return typeof r.aiTitle === "string" ? { type: "ai_title", title: r.aiTitle } : null;
    case "custom-title":
      return typeof r.customTitle === "string" ? { type: "custom_title", title: r.customTitle } : null;
    case "user":
      return parseUser(r);
    case "assistant":
      return parseAssistant(r);
    case "attachment": {
      const prompt = queuedPrompt(r);
      return prompt ? parseUser({ ...r, type: "user", message: { role: "user", content: prompt } }) : null;
    }
  }
  return null;
}

function metaOf(r: any): RecordMeta {
  return {
    ts: r.timestamp ?? null,
    cwd: r.cwd ?? null,
    git_branch: r.gitBranch ?? null,
    entrypoint: r.entrypoint ?? null,
  };
}

function parseUser(r: any): ParsedRecord {
  if (r.isMeta || r.isSidechain) return null;
  if (r.origin?.kind && r.origin.kind !== "human") return null;
  const content = r.message?.content;
  const parts: string[] = [];
  if (typeof content === "string") parts.push(content);
  else if (Array.isArray(content)) {
    for (const b of content) if (b?.type === "text" && typeof b.text === "string") parts.push(b.text);
  }
  const text = clean(parts.join("\n"));
  if (!text) return null;
  const message: ParsedMessage = { uuid: r.uuid ?? null, ts: r.timestamp ?? null, role: "user", kind: "text", text };
  return { type: "messages", messages: [message], meta: metaOf(r), human_prompt: text };
}

function parseAssistant(r: any): ParsedRecord {
  if (r.isSidechain) return null;
  const content = r.message?.content;
  if (!Array.isArray(content)) return null;
  const messages: ParsedMessage[] = [];
  for (const b of content) {
    if (b?.type === "text" && typeof b.text === "string" && b.text.trim()) {
      messages.push({ uuid: r.uuid ?? null, ts: r.timestamp ?? null, role: "assistant", kind: "text", text: b.text.trim() });
    } else if (b?.type === "tool_use") {
      messages.push({
        uuid: r.uuid ?? null,
        ts: r.timestamp ?? null,
        role: "assistant",
        kind: "tool",
        text: `${b.name}: ${summarizeToolInput(b.input)}`,
      });
    }
  }
  if (messages.length === 0) return null;
  return { type: "messages", messages, meta: metaOf(r), human_prompt: null };
}

function summarizeToolInput(input: any): string {
  if (!input || typeof input !== "object") return "";
  const key = ["command", "file_path", "pattern", "url", "query", "description", "prompt", "skill"].find(
    (k) => typeof input[k] === "string",
  );
  const s = key ? input[key] : JSON.stringify(input);
  return s.length > MAX_TOOL_SUMMARY ? s.slice(0, MAX_TOOL_SUMMARY) + "…" : s;
}

function clean(s: string): string {
  return s.replace(NOISE_RE, "").trim();
}
