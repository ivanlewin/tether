import type { Ask, ClaudeEvent, ClaudeOptions } from "./claude.ts";
import { CodexRpc } from "./codex-rpc.ts";

export class CodexRun {
  session_id: string | null = null;
  busy = false;
  private rpc: CodexRpc;
  private ready: Promise<void>;
  private turn: string | null = null;
  private starting: Promise<void> = Promise.resolve();
  private pending = new Map<string, { id: string | number; method: string; questions?: any[] }>();
  private closing = false;
  private lastText = "";
  private opts: ClaudeOptions;
  constructor(opts: ClaudeOptions) {
    this.opts = opts;
    this.rpc = new CodexRpc(opts.cwd);
    this.rpc.onMessage = (m) => this.handle(m);
    this.rpc.onClose = (error) => { if (this.busy) this.opts.onEvent({ type: "error", message: error.message }); this.busy = false; this.opts.onEvent({ type: "closed" }); };
    this.ready = this.start();
    // A startup failure is reported even before the first send.
    void this.ready.catch((e) => this.fail(e));
  }
  private async start() {
    await this.rpc.initialize();
    const config = await this.rpc.request("config/read", { cwd: this.opts.cwd, includeLayers: false });
    const instructions = [config.config?.developer_instructions, this.opts.appendSystemPrompt].filter(Boolean).join("\n\n");
    const r = await this.rpc.request(this.opts.resume ? "thread/resume" : "thread/start", {
      ...(this.opts.resume ? { threadId: this.opts.resume } : {}), cwd: this.opts.cwd,
      ...(this.opts.model ? { model: this.opts.model } : {}),
      developerInstructions: instructions || undefined,
    });
    this.session_id = r.thread.id;
    this.opts.onEvent({ type: "started", session_id: r.thread.id, model: r.model, permission_mode: String(r.approvalPolicy) });
  }
  send(input: string | any[]) {
    if (this.busy) throw new Error("Codex is still working. Queue the message first.");
    this.busy = true;
    this.lastText = "";
    this.opts.onEvent({ type: "busy" });
    this.starting = this.ready.then(async () => {
      const blocks = typeof input === "string" ? [{ type: "text", text: input, text_elements: [] }] : input.map((b) => b.type === "image"
        ? { type: "image", url: `data:${b.source.media_type};base64,${b.source.data}` }
        : { type: "text", text: b.text, text_elements: [] });
      const r = await this.rpc.request("turn/start", { threadId: this.session_id, input: blocks, ...(this.opts.model ? { model: this.opts.model } : {}) });
      if (this.busy) this.turn = r.turn.id;
    }).catch((e) => this.fail(e));
  }
  get pid() { return this.rpc.pid; }
  commands() { return Promise.resolve([]); }
  async interrupt() {
    await this.starting.catch(() => {});
    if (this.turn) await this.rpc.request("turn/interrupt", { threadId: this.session_id, turnId: this.turn });
  }
  close() { this.closing = true; if (!this.busy) this.rpc.close(); }
  answer(id: string, allow: boolean, text?: string, answers?: Record<string, string>) {
    const p = this.pending.get(id);
    if (!p) return false;
    this.pending.delete(id);
    const result = p.questions ? { answers: Object.fromEntries(p.questions.map((q) => [q.id, { answers: allow ? [answers?.[q.question] ?? text ?? ""] : [] }])) }
      : { decision: allow ? "accept" : "decline" };
    this.rpc.write({ id: p.id, result });
    this.opts.onEvent({ type: "asked", id, allowed: allow });
    return true;
  }
  private fail(e: unknown) {
    this.busy = false;
    this.opts.onEvent({ type: "error", message: e instanceof Error ? e.message : String(e) });
    this.rpc.close();
  }
  private handle(m: any) {
    const p = m.params ?? {};
    if (m.method && m.id !== undefined) {
      const id = `codex_${m.id}`;
      let ask: Ask;
      if (m.method === "item/tool/requestUserInput") {
        const questions = p.questions ?? [];
        this.pending.set(id, { id: m.id, method: m.method, questions });
        ask = { kind: "question", id, questions: questions.map((q: any) => ({ question: q.question, header: q.header, options: (q.options ?? []).map((o: any) => o.label), descriptions: (q.options ?? []).map((o: any) => o.description ?? ""), multiSelect: false })) };
      } else if (["item/commandExecution/requestApproval", "item/fileChange/requestApproval"].includes(m.method)) {
        this.pending.set(id, { id: m.id, method: m.method });
        ask = { kind: "permission", id, tool: m.method.includes("commandExecution") ? "Bash" : "Edit", what: [p.command, p.reason, p.grantRoot].filter(Boolean).join("\n") || "Codex requests permission." };
      } else {
        // New request types fail closed instead of leaving the turn waiting forever.
        this.rpc.write({ id: m.id, error: { code: -32601, message: "Tether does not support this request." } });
        return;
      }
      this.opts.onEvent({ type: "ask", ask });
    } else if (m.method === "turn/started") this.turn = p.turn.id;
    else if (m.method === "item/completed") {
      const i = p.item;
      if (i?.type === "agentMessage") {
        this.lastText = i.text;
        this.opts.onEvent({ type: "text", text: i.text });
      } else if (i?.type === "commandExecution" || i?.type === "fileChange") {
        this.opts.onEvent({ type: "tool", tool: i.type === "commandExecution" ? "Bash" : "Edit", what: i.command ?? "File changes" });
      }
    } else if (m.method === "turn/completed") {
      this.busy = false;
      this.turn = null;
      for (const id of this.pending.keys()) this.opts.onEvent({ type: "asked", id, allowed: false });
      this.pending.clear();
      const error = p.turn.error?.message;
      this.opts.onEvent({ type: "done", ok: p.turn.status === "completed", text: this.lastText, ...(error ? { error } : {}) });
      if (error) this.opts.onEvent({ type: "error", message: error });
      this.opts.onEvent({ type: "idle" });
      if (this.closing) this.rpc.close();
    } else if (m.method === "error" && !p.willRetry) this.opts.onEvent({ type: "error", message: p.error?.message ?? "Codex failed." });
  }
}
