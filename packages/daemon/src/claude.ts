// One Claude Code session run by the daemon through the Agent SDK, fed one message at a time.
// It uses the person's own Claude Code: their login, their settings (permission rules and default
// mode), and the same session files, so the session also shows in the VS Code panel.
import { query, type CanUseTool, type PermissionResult, type Query, type SDKMessage, type SDKUserMessage, type SlashCommand } from "@anthropic-ai/claude-agent-sdk";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

const CLAUDE_BIN = process.env.TETHER_CLAUDE_BIN ?? join(homedir(), ".local", "bin", "claude");

export type Ask =
  | { kind: "permission"; id: string; tool: string; what: string }
  | { kind: "question"; id: string; questions: { question: string; header: string; options: string[]; descriptions: string[]; multiSelect: boolean }[] };

export type ClaudeEvent =
  | { type: "started"; session_id: string; model: string; permission_mode: string }
  | { type: "busy" }
  | { type: "idle" }
  | { type: "text"; text: string }
  | { type: "tool"; tool: string; what: string }
  | { type: "ask"; ask: Ask }
  | { type: "asked"; id: string; allowed: boolean }
  | { type: "done"; ok: boolean; text: string; error?: string }
  | { type: "error"; message: string }
  | { type: "closed" };

type Pending = { ask: Ask; input: Record<string, unknown>; resolve: (r: PermissionResult) => void };

export type ClaudeOptions = {
  cwd: string;
  resume?: string;
  // Added to Claude Code's own system prompt (it stays the full Claude Code prompt).
  appendSystemPrompt?: string;
  // Folders outside cwd that Claude Code may read without asking (Tether's attachments).
  additionalDirectories?: string[];
  // Default: the person's own default model.
  model?: string;
  // Default: the mode the person's settings give. Tests force "default" to see permission asks.
  permissionMode?: "default" | "acceptEdits" | "plan";
  onEvent: (e: ClaudeEvent) => void;
};

export class ClaudeRun {
  session_id: string | null = null;
  busy = false;
  private q: Query;
  private inbox: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;
  private ended = false;
  private closing = false;
  private pending = new Map<string, Pending>();
  private lastText = "";
  private seq = 0;
  private opts: ClaudeOptions;

  constructor(opts: ClaudeOptions) {
    this.opts = opts;
    this.session_id = opts.resume ?? null;
    if (!existsSync(CLAUDE_BIN)) throw new Error(`Claude Code is not at ${CLAUDE_BIN}. Set TETHER_CLAUDE_BIN.`);
    this.q = query({
      prompt: this.messages(),
      options: {
        cwd: opts.cwd,
        resume: opts.resume,
        additionalDirectories: opts.additionalDirectories,
        model: opts.model,
        permissionMode: opts.permissionMode,
        pathToClaudeCodeExecutable: CLAUDE_BIN,
        // No permissionMode: Claude Code starts in the mode the person's settings give, as `claude -p`.
        systemPrompt: { type: "preset", preset: "claude_code", append: opts.appendSystemPrompt },
        canUseTool: this.canUseTool,
        // session_state_changed (running/idle) is the reliable "turn is over" signal; one result
        // can cover several queued messages.
        env: childEnv(),
      },
    });
    void this.read();
  }

  // A string, or content blocks (pictures and text).
  send(content: string | any[]) {
    if (this.ended) throw new Error("The Claude Code session has ended.");
    this.inbox.push({ type: "user", message: { role: "user", content }, parent_tool_use_id: null });
    if (!this.busy) {
      this.busy = true;
      this.opts.onEvent({ type: "busy" });
    }
    this.wake?.();
  }

  // The slash commands and skills that this session accepts (for the composer's menu).
  commands(): Promise<SlashCommand[]> {
    return this.q.supportedCommands();
  }

  // The session's MCP servers (Tether's /mcp panel, mcp.ts).
  mcp(): Query {
    return this.q;
  }

  get asking(): Ask | null {
    return [...this.pending.values()][0]?.ask ?? null;
  }

  // `answers`: one answer per question text (the web app); without it, `text` answers all (voice).
  answer(id: string, allow: boolean, text?: string, answers?: Record<string, string>): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    this.pending.delete(id);
    if (p.ask.kind === "question") {
      // AskUserQuestion takes the answers in its input, keyed by question text.
      const all = answers ?? Object.fromEntries(p.ask.questions.map((q) => [q.question, text ?? ""]));
      p.resolve(allow ? { behavior: "allow", updatedInput: { ...p.input, answers: all } } : { behavior: "deny", message: text || "The person did not answer." });
    } else {
      p.resolve(allow ? { behavior: "allow", updatedInput: p.input } : { behavior: "deny", message: text ? `The person said: ${text}` : "The person denied this." });
    }
    this.opts.onEvent({ type: "asked", id, allowed: allow });
    return true;
  }

  async interrupt() {
    for (const id of [...this.pending.keys()]) this.answer(id, false, "The person stopped the task.");
    if (this.busy) await this.q.interrupt().catch(() => {});
  }

  // Lets a running turn finish, then ends the process.
  close() {
    this.closing = true;
    if (!this.busy) this.end();
  }

  private end() {
    if (this.ended) return;
    this.ended = true;
    this.wake?.();
    this.q.close?.();
  }

  private async *messages(): AsyncGenerator<SDKUserMessage> {
    while (!this.ended) {
      const m = this.inbox.shift();
      if (m) {
        yield m;
        continue;
      }
      await new Promise<void>((r) => (this.wake = r));
      this.wake = null;
    }
  }

  private canUseTool: CanUseTool = (tool, input, { signal }) =>
    new Promise<PermissionResult>((resolve) => {
      const id = `ask_${++this.seq}`;
      const ask: Ask =
        tool === "AskUserQuestion"
          ? {
              kind: "question",
              id,
              questions: ((input.questions as any[]) ?? []).map((q) => ({
                question: String(q.question ?? ""),
                header: String(q.header ?? ""),
                options: ((q.options as any[]) ?? []).map((o) => String(o.label ?? o)),
                descriptions: ((q.options as any[]) ?? []).map((o) => String(o.description ?? "")),
                multiSelect: Boolean(q.multiSelect),
              })),
            }
          : { kind: "permission", id, tool, what: describeTool(tool, input) };
      this.pending.set(id, { ask, input, resolve });
      signal.addEventListener("abort", () => {
        if (this.pending.delete(id)) resolve({ behavior: "deny", message: "Cancelled." });
      });
      this.opts.onEvent({ type: "ask", ask });
    });

  private async read() {
    try {
      for await (const m of this.q) this.handle(m);
    } catch (e) {
      this.opts.onEvent({ type: "error", message: e instanceof Error ? e.message : String(e) });
    }
    this.ended = true;
    this.busy = false;
    this.opts.onEvent({ type: "closed" });
  }

  private handle(m: SDKMessage) {
    if (m.type === "system" && m.subtype === "init") {
      const first = this.session_id === null || this.session_id !== m.session_id;
      this.session_id = m.session_id;
      if (first) this.opts.onEvent({ type: "started", session_id: m.session_id, model: m.model, permission_mode: m.permissionMode });
      return;
    }
    if (m.type === "assistant" && m.parent_tool_use_id === null) {
      for (const c of m.message.content as any[]) {
        if (c.type === "text" && c.text.trim()) {
          this.lastText = c.text.trim();
          this.opts.onEvent({ type: "text", text: this.lastText });
        } else if (c.type === "tool_use") {
          this.opts.onEvent({ type: "tool", tool: c.name, what: describeTool(c.name, c.input ?? {}) });
        }
      }
      return;
    }
    if (m.type === "system" && m.subtype === "session_state_changed") {
      if (m.state === "running" && !this.busy) {
        this.busy = true;
        this.opts.onEvent({ type: "busy" });
      } else if (m.state === "idle" && this.busy && this.inbox.length === 0) {
        this.busy = false;
        this.opts.onEvent({ type: "idle" });
        if (this.closing) this.end();
      }
      return;
    }
    if (m.type === "result") {
      const ok = m.subtype === "success" && !m.is_error;
      const text = (m.subtype === "success" ? m.result : "") || this.lastText;
      this.lastText = "";
      this.opts.onEvent({ type: "done", ok, text, error: ok ? undefined : m.subtype });
    }
  }
}

// The child inherits the daemon's environment, minus what would make it look like the Claude Code
// that started the daemon (a test daemon run from a VS Code session has these).
// The commands that Claude Code accepts in a folder, without a session: Claude Code starts, says
// what it has, and ends. No prompt goes to the model.
export async function probeCommands(cwd: string): Promise<SlashCommand[]> {
  return probe(cwd, (q) => q.supportedCommands());
}

// Claude Code for a moment in a folder, without a session and without a prompt to the model: for
// its command list, or its MCP servers.
export async function probe<T>(cwd: string, fn: (q: Query) => Promise<T>, timeoutMs = 20_000): Promise<T> {
  async function* none(): AsyncGenerator<SDKUserMessage> {
    await new Promise(() => {});
  }
  const q = query({ prompt: none(), options: { cwd, pathToClaudeCodeExecutable: CLAUDE_BIN, env: childEnv() } });
  try {
    return await Promise.race([fn(q), new Promise<never>((_, b) => setTimeout(() => b(new Error("Claude Code did not answer.")), timeoutMs))]);
  } finally {
    q.close?.();
  }
}

function childEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env, CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1" };
  for (const k of ["CLAUDE_CODE_ENTRYPOINT", "CLAUDECODE", "CLAUDE_CODE_SSE_PORT"]) delete env[k];
  return env;
}

// A short, speakable description of a tool call.
export function describeTool(tool: string, input: Record<string, unknown>): string {
  const s = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : "");
  const file = (k: string) => (s(k) ? basename(s(k)) : "");
  switch (tool) {
    case "Bash":
      return s("description") ? `${s("description")} (\`${s("command").slice(0, 160)}\`)` : `run \`${s("command").slice(0, 160)}\``;
    case "Read":
      return `read ${file("file_path")}`;
    case "Edit":
    case "MultiEdit":
      return `edit ${file("file_path")}`;
    case "Write":
      return `write ${file("file_path")}`;
    case "Grep":
      return `search the code for "${s("pattern").slice(0, 80)}"`;
    case "Glob":
      return `find files ${s("pattern")}`;
    case "WebFetch":
      return `fetch ${s("url")}`;
    case "WebSearch":
      return `search the web for "${s("query")}"`;
    case "Agent":
    case "Task":
      return `start a subagent: ${s("description")}`;
    case "TodoWrite":
      return "update its task list";
    default:
      return tool.startsWith("mcp__") ? `use ${tool.split("__").slice(1).join(" ")}` : `use ${tool}`;
  }
}
