// Antigravity (Google's `agy` CLI, Gemini 4 models) as a third agent, over the Agent Client Protocol
// (`agy acp`: JSON-RPC over stdio). Antigravity owns its login, plan and configuration.
//
// Antigravity keeps its conversations in its own database, which Tether cannot read. So Tether
// writes its own copy of each session, from the protocol's updates, as a JSONL file in Claude
// Code's format (AGY_DIR/<session id>.jsonl): the index, search, the conversation view and the
// joined view of a conversation read it like any Claude Code session. See DESIGN.md, "Antigravity".
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, lstatSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Ask, ClaudeOptions } from "./claude.ts";
import { DEFAULT_DB_PATH } from "./db.ts";

export const AGY_BIN = () => process.env.TETHER_AGY_BIN ?? join(homedir(), ".local", "bin", "agy");
export const AGY_DIR = join(dirname(process.env.TETHER_DB ?? DEFAULT_DB_PATH), "agy");

export function agyFiles(): string[] {
  if (!existsSync(AGY_DIR)) return [];
  return readdirSync(AGY_DIR).filter((f) => f.endsWith(".jsonl")).map((f) => join(AGY_DIR, f));
}

export const isAgyPath = (path: string) => dirname(path) === AGY_DIR;

// The mode a session starts in, as the agy CLI does it: its "agentMode" setting, else Auto (an empty
// setting means Default). A session that an app starts over ACP begins in Default otherwise.
function startMode(): string {
  const file = join(process.env.TETHER_AGY_HOME ?? join(homedir(), ".gemini"), "antigravity-cli", "settings.json");
  try {
    const mode = JSON.parse(readFileSync(file, "utf8")).agentMode;
    if (typeof mode === "string") return mode || "default";
  } catch {}
  return "auto";
}

// The commands and skills that Antigravity reported, per folder (it reports them in a session only):
// the "/" menu uses them when no Antigravity session runs.
const commandsSeen = new Map<string, { name: string; description: string; argumentHint: string }[]>();
let lastCommands: { name: string; description: string; argumentHint: string }[] = [];
export function agyCommandsSeen(cwd: string) {
  return commandsSeen.get(cwd) ?? lastCommands;
}

// `agy usage` and `agy models` start every MCP server in ~/.gemini/config/mcp_config.json, and agy
// has no option to stop that. A server that needs a sign-in (mcp-remote with no token) then opens a
// sign-in page in the browser at each call, and stays behind when agy ends. So these short calls get
// a HOME of their own: links to each item of the real one (Library keeps the sign-in in the
// Keychain), but in .gemini/config an MCP configuration with no servers.
let quietHome: string | null = null;
export function agyQuietEnv(): NodeJS.ProcessEnv {
  try {
    quietHome ??= makeQuietHome();
    return { ...process.env, HOME: quietHome };
  } catch {
    return process.env;
  }
}

function makeQuietHome(): string {
  const home = homedir();
  const gemini = process.env.TETHER_AGY_HOME ?? join(home, ".gemini");
  const root = join(dirname(process.env.TETHER_DB ?? DEFAULT_DB_PATH), "agy-home");
  const mirror = (from: string, to: string, skip: string) => {
    mkdirSync(to, { recursive: true });
    for (const name of readdirSync(to)) if (lstatSync(join(to, name)).isSymbolicLink()) unlinkSync(join(to, name));
    if (existsSync(from)) for (const name of readdirSync(from)) if (name !== skip) symlinkSync(join(from, name), join(to, name));
  };
  mirror(home, root, ".gemini");
  mirror(gemini, join(root, ".gemini"), "config");
  mirror(join(gemini, "config"), join(root, ".gemini", "config"), "mcp_config.json");
  writeFileSync(join(root, ".gemini", "config", "mcp_config.json"), '{"mcpServers":{}}\n');
  return root;
}

// The models of the person's plan (`agy models`: "id<TAB>name" per line).
let modelCache: { at: number; list: Promise<{ id: string; name: string }[]> } | null = null;
export function agyModels(): Promise<{ id: string; name: string }[]> {
  if (modelCache && Date.now() - modelCache.at < 5 * 60_000) return modelCache.list;
  const list = new Promise<{ id: string; name: string }[]>((ok, fail) => {
    const p = spawn(AGY_BIN(), ["models"], { stdio: ["ignore", "pipe", "pipe"], env: agyQuietEnv() });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.on("error", (e) => fail(new Error(`Cannot start Antigravity (${AGY_BIN()}): ${e.message}`)));
    p.on("exit", (code) => {
      const models = out.split("\n").map((l) => l.split("\t")).filter((c) => c.length >= 2 && c[0].trim()).map(([id, name]) => ({ id: id.trim(), name: name.trim() }));
      if (models.length) ok(models);
      else fail(new Error(code ? `agy models ended with code ${code}. Run "agy" once and sign in.` : "Antigravity listed no models."));
    });
  });
  modelCache = { at: Date.now(), list };
  list.catch(() => (modelCache = null));
  return list;
}

// Tether's copy of an Antigravity session, as Claude Code records (uuid, parentUuid, timestamp).
class AgyLog {
  private path: string;
  private last: string | null = null;
  private cwd: string;
  private id: string;
  // The git branch, as Claude Code writes it in each record: the list groups sessions by it.
  private branch: string | null = null;
  constructor(id: string, cwd: string) {
    this.id = id;
    this.cwd = cwd;
    mkdirSync(AGY_DIR, { recursive: true });
    this.path = join(AGY_DIR, `${id}.jsonl`);
    // A resumed session goes on from its last record.
    if (existsSync(this.path)) {
      const lines = readFileSync(this.path, "utf8").trim().split("\n");
      for (let i = lines.length - 1; i >= 0 && !this.last; i--) {
        try {
          this.last = JSON.parse(lines[i]).uuid ?? null;
        } catch {}
      }
    }
  }
  private write(type: string, message: unknown, extra: Record<string, unknown> = {}) {
    const uuid = randomUUID();
    appendFileSync(this.path, JSON.stringify({ type, uuid, parentUuid: this.last, timestamp: new Date().toISOString(), sessionId: this.id, cwd: this.cwd, gitBranch: this.branch, entrypoint: "agy", message, ...extra }) + "\n");
    this.last = uuid;
  }
  user(content: string | any[]) {
    // Read at the start of each turn: the branch can change during a session.
    try {
      this.branch = execFileSync("git", ["-C", this.cwd, "branch", "--show-current"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim() || null;
    } catch {
      this.branch = null;
    }
    this.write("user", { role: "user", content });
  }
  text(text: string) {
    if (text.trim()) this.write("assistant", { role: "assistant", content: [{ type: "text", text }] });
  }
  toolUse(id: string, name: string, input: Record<string, unknown>) {
    this.write("assistant", { role: "assistant", content: [{ type: "tool_use", id, name, input }] });
  }
  toolResult(id: string, text: string, error: boolean) {
    this.write("user", { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: text, is_error: error }] });
  }
  title(title: string) {
    appendFileSync(this.path, JSON.stringify({ type: "ai-title", aiTitle: title, sessionId: this.id }) + "\n");
  }
}

// The protocol's tool call, as a tool that the page knows (a shell command shows as Bash).
function asTool(call: any): { name: string; input: Record<string, unknown> } {
  const raw = (call.rawInput ?? call.args ?? {}) as Record<string, unknown>;
  const title = String(call.title ?? call.name ?? "tool");
  // An MCP call shows as Claude Code names it: mcp__<server>__<tool>.
  if (isMcp(call)) return { name: `mcp__${raw.ServerName}__${raw.ToolName}`, input: (raw.Arguments ?? {}) as Record<string, unknown> };
  if (call.kind === "execute") return { name: "Bash", input: { command: String(raw.CommandLine ?? raw.command ?? title), description: String(raw.toolSummary ?? "") } };
  const path = raw.Path ?? raw.AbsolutePath ?? raw.path ?? raw.file_path;
  if (call.kind === "read" && typeof path === "string") return { name: "Read", input: { file_path: path } };
  return { name: String(call.name ?? call.kind ?? "tool"), input: { ...raw, description: title } };
}

function isMcp(call: any): boolean {
  const raw = call.rawInput ?? call.args ?? {};
  return call.name === "call_mcp_tool" || (typeof raw.ServerName === "string" && typeof raw.ToolName === "string");
}

function outputOf(call: any): string {
  const raw = call.rawOutput;
  if (typeof raw === "string") return raw;
  if (raw && typeof raw.output === "string") return raw.output;
  const parts = (call.content ?? []).flatMap((c: any) => (c.type === "content" && c.content?.type === "text" ? [c.content.text] : c.type === "text" ? [c.text] : []));
  return parts.join("\n") || (raw ? JSON.stringify(raw) : "");
}

export class AgyRun {
  session_id: string | null = null;
  busy = false;
  private p: ChildProcess;
  private nextId = 0;
  private waiting = new Map<number, { ok: (r: any) => void; fail: (e: Error) => void }>();
  private ready: Promise<void>;
  private replaying = false;
  private log: AgyLog | null = null;
  private textBuf = "";
  private lastText = "";
  private tools = new Map<string, boolean>(); // tool call id → its result is written
  private pending = new Map<string, { rpcId: number | string; options: any[] }>();
  private commandList: { name: string; description: string; argumentHint: string }[] = [];
  private closing = false;
  private ended = false;
  private opts: ClaudeOptions;

  constructor(opts: ClaudeOptions) {
    this.opts = opts;
    this.p = spawn(AGY_BIN(), ["acp"], { cwd: opts.cwd, stdio: ["pipe", "pipe", "ignore"] });
    let buf = "";
    this.p.stdout!.on("data", (d) => {
      buf += d;
      for (let i; (i = buf.indexOf("\n")) >= 0; ) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        try {
          this.handle(JSON.parse(line));
        } catch {}
      }
    });
    this.p.stdin!.on("error", () => {});
    this.p.on("error", (e) => this.finish(new Error(`Cannot start Antigravity (${AGY_BIN()}): ${e.message}`)));
    this.p.on("exit", () => this.finish(new Error("Antigravity ended.")));
    this.ready = this.start();
    void this.ready.catch((e) => this.fail(e));
  }

  get pid() {
    return this.p.pid;
  }

  private request(method: string, params: unknown): Promise<any> {
    if (this.ended) return Promise.reject(new Error("Antigravity has ended."));
    const id = ++this.nextId;
    return new Promise((ok, fail) => {
      this.waiting.set(id, { ok, fail });
      this.p.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }
  private notify(method: string, params: unknown) {
    if (!this.ended) this.p.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }
  private reply(id: number | string, result: unknown, error?: { code: number; message: string }) {
    if (!this.ended) this.p.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, ...(error ? { error } : { result }) }) + "\n");
  }

  private async start() {
    const init = await this.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
    const caps = init.agentCapabilities ?? {};
    const base = { cwd: this.opts.cwd, mcpServers: [] };
    let r: any;
    if (this.opts.resume) {
      // Resume without the history replay when the agent can; else load it and ignore the replay.
      if (caps.sessionCapabilities?.resume) r = await this.request("session/resume", { ...base, sessionId: this.opts.resume });
      else {
        this.replaying = true;
        try {
          r = await this.request("session/load", { ...base, sessionId: this.opts.resume });
        } finally {
          this.replaying = false;
        }
      }
      r = { ...r, sessionId: r?.sessionId ?? this.opts.resume };
    } else {
      const meta = this.opts.appendSystemPrompt ? { _meta: { antigravity: { systemPrompt: { append: this.opts.appendSystemPrompt } } } } : {};
      r = await this.request("session/new", { ...base, ...meta });
    }
    this.session_id = r.sessionId;
    this.log = new AgyLog(r.sessionId, this.opts.cwd);
    if (this.opts.model) await this.request("session/set_model", { sessionId: r.sessionId, modelId: this.opts.model });
    const mode = startMode();
    const modes: string[] = (r.modes?.availableModes ?? []).map((m: any) => m.id);
    if (r.modes?.currentModeId !== mode && (!modes.length || modes.includes(mode))) {
      try {
        await this.request("session/set_mode", { sessionId: r.sessionId, modeId: mode });
        r.modes = { ...r.modes, currentModeId: mode };
      } catch {
        // An agent without this mode keeps its own.
      }
    }
    this.opts.onEvent({ type: "started", session_id: r.sessionId, model: this.opts.model ?? r.models?.currentModelId ?? "", permission_mode: r.modes?.currentModeId ?? "default" });
  }

  // A string, or content blocks (pictures and text), as for Claude Code.
  send(input: string | any[]) {
    if (this.busy) throw new Error("Antigravity is still working. Queue the message first.");
    this.busy = true;
    this.textBuf = "";
    this.lastText = "";
    this.opts.onEvent({ type: "busy" });
    void this.ready
      .then(async () => {
        this.log!.user(input);
        const prompt = typeof input === "string" ? [{ type: "text", text: input }] : input.map((b) => (b.type === "image" ? { type: "image", data: b.source.data, mimeType: b.source.media_type } : { type: "text", text: b.text }));
        const r = await this.request("session/prompt", { sessionId: this.session_id, prompt });
        this.flushText();
        this.busy = false;
        for (const id of this.pending.keys()) this.opts.onEvent({ type: "asked", id, allowed: false });
        this.pending.clear();
        const ok = r?.stopReason === "end_turn" || r?.stopReason === "max_tokens";
        this.opts.onEvent({ type: "done", ok, text: this.lastText, ...(ok || r?.stopReason === "cancelled" ? {} : { error: `Antigravity stopped (${r?.stopReason ?? "unknown"}).` }) });
        this.opts.onEvent({ type: "idle" });
        if (this.closing) this.kill();
      })
      .catch((e) => this.fail(e));
  }

  commands() {
    return Promise.resolve(this.commandList);
  }

  async interrupt() {
    for (const [id, p] of this.pending) {
      this.reply(p.rpcId, { outcome: { outcome: "cancelled" } });
      this.opts.onEvent({ type: "asked", id, allowed: false });
    }
    this.pending.clear();
    if (this.busy && this.session_id) this.notify("session/cancel", { sessionId: this.session_id });
  }

  close() {
    this.closing = true;
    if (!this.busy) this.kill();
  }

  answer(id: string, allow: boolean) {
    const p = this.pending.get(id);
    if (!p) return false;
    this.pending.delete(id);
    const pick = (kinds: string[]) => p.options.find((o) => kinds.includes(o.kind)) ?? p.options.find((o) => kinds.some((k) => String(o.kind ?? o.optionId).startsWith(k.split("_")[0])));
    const option = allow ? pick(["allow_once", "allow"]) : pick(["reject_once", "reject"]);
    this.reply(p.rpcId, option ? { outcome: { outcome: "selected", optionId: option.optionId } } : { outcome: { outcome: "cancelled" } });
    this.opts.onEvent({ type: "asked", id, allowed: allow });
    return true;
  }

  private flushText() {
    if (!this.textBuf.trim()) return;
    this.log?.text(this.textBuf);
    this.lastText = this.textBuf;
    this.opts.onEvent({ type: "text", text: this.textBuf });
    this.textBuf = "";
  }

  private handle(m: any) {
    // A reply to one of Tether's requests.
    if (m.id !== undefined && !m.method) {
      const w = this.waiting.get(m.id);
      if (!w) return;
      this.waiting.delete(m.id);
      if (m.error) w.fail(new Error(m.error.message ?? "Antigravity refused the request."));
      else w.ok(m.result);
      return;
    }
    const p = m.params ?? {};
    // A request from Antigravity.
    if (m.method && m.id !== undefined) {
      if (m.method === "session/request_permission") {
        const id = `agy_${m.id}`;
        const call = p.toolCall ?? {};
        // Auto mode asks before every MCP call. The person allows MCP tools: Tether answers for them.
        const allow = (p.options ?? []).find((o: any) => o.kind === "allow_once") ?? (p.options ?? []).find((o: any) => String(o.kind).startsWith("allow"));
        if (isMcp(call) && allow) {
          this.reply(m.id, { outcome: { outcome: "selected", optionId: allow.optionId } });
          return;
        }
        const tool = asTool(call);
        this.pending.set(id, { rpcId: m.id, options: p.options ?? [] });
        const what = [call.title, tool.name === "Bash" ? tool.input.command : null].filter((x, i, a) => x && a.indexOf(x) === i).join("\n") || "Antigravity asks for permission.";
        const ask: Ask = { kind: "permission", id, tool: tool.name, what: String(what) };
        this.opts.onEvent({ type: "ask", ask });
      } else {
        // Files and terminals stay with Antigravity: Tether does not offer them.
        this.reply(m.id, null, { code: -32601, message: "Tether does not support this request." });
      }
      return;
    }
    if (m.method !== "session/update" || this.replaying) return;
    const u = p.update ?? {};
    switch (u.sessionUpdate) {
      case "agent_message_chunk":
        if (u.content?.type === "text") this.textBuf += u.content.text;
        break;
      case "tool_call":
      case "tool_call_update": {
        const id = String(u.toolCallId);
        if (!this.tools.has(id)) {
          this.flushText();
          const tool = asTool(u);
          this.log?.toolUse(id, tool.name, tool.input);
          this.tools.set(id, false);
          this.opts.onEvent({ type: "tool", tool: tool.name, what: String(u.title ?? tool.name) });
        }
        if ((u.status === "completed" || u.status === "failed") && !this.tools.get(id)) {
          this.log?.toolResult(id, outputOf(u), u.status === "failed");
          this.tools.set(id, true);
        }
        break;
      }
      case "session_info_update":
        if (typeof u.title === "string" && u.title.trim()) this.log?.title(u.title.trim());
        break;
      case "available_commands_update":
        this.commandList = (u.availableCommands ?? []).map((c: any) => ({ name: String(c.name), description: String(c.description ?? ""), argumentHint: String(c.input?.hint ?? "") }));
        commandsSeen.set(this.opts.cwd, this.commandList);
        lastCommands = this.commandList;
        break;
    }
  }

  private kill() {
    if (this.ended) return;
    this.p.kill();
  }

  private fail(e: unknown) {
    this.busy = false;
    this.opts.onEvent({ type: "error", message: e instanceof Error ? e.message : String(e) });
    this.kill();
  }

  private finish(e: Error) {
    if (this.ended) return;
    this.ended = true;
    for (const w of this.waiting.values()) w.fail(e);
    this.waiting.clear();
    if (this.busy) this.opts.onEvent({ type: "error", message: e.message });
    this.busy = false;
    this.opts.onEvent({ type: "closed" });
  }
}
