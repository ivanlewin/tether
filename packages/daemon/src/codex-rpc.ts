// Codex owns authentication and configuration; Tether speaks its app-server protocol over stdio.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export class CodexRpc {
  private child;
  private seq = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private ended = false;
  get pid() { return this.child.pid; }
  onMessage: (m: any) => void = () => {};
  onClose: (error: Error) => void = () => {};
  constructor(cwd: string) {
    // The browser plugin needs the Codex desktop app's own browser, which a Tether run does not
    // have: Codex then reports "browser access is unavailable" and writes ::browser-complete cards.
    // Off for Tether's runs only; config.toml and the desktop app keep it.
    const args = ["app-server", "-c", "plugins.browser@openai-bundled.enabled=false"];
    this.child = spawn(process.env.TETHER_CODEX_BIN ?? "codex", args, { cwd, stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, ...(process.env.TETHER_CODEX_HOME ? { CODEX_HOME: process.env.TETHER_CODEX_HOME } : {}) } });
    this.child.stdin.on("error", () => {});
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      let m: any;
      try { m = JSON.parse(line); } catch { return; }
      const p = !m.method && this.pending.get(m.id);
      if (p) {
        this.pending.delete(m.id);
        clearTimeout(p.timer);
        m.error ? p.reject(new Error(m.error.message ?? "Codex request failed.")) : p.resolve(m.result);
      } else this.onMessage(m);
    });
    this.child.on("error", (e) => this.finish(new Error(`Cannot start Codex: ${e.message}`)));
    this.child.on("exit", () => this.finish(new Error("Codex app-server ended.")));
  }
  private finish(error: Error) {
    if (this.ended) return;
    this.ended = true;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(error); }
    this.pending.clear();
    this.onClose(error);
  }
  request(method: string, params: unknown = {}): Promise<any> {
    if (this.ended) return Promise.reject(new Error("Codex app-server has ended."));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`Codex did not answer ${method}.`)); }, 60_000);
      this.pending.set(id, { resolve, reject, timer });
      this.write({ id, method, params });
    });
  }
  write(message: unknown) { this.child.stdin.write(JSON.stringify(message) + "\n"); }
  async initialize() {
    await this.request("initialize", { clientInfo: { name: "tether", version: "0.0.1" } });
    this.write({ method: "initialized", params: {} });
  }
  close() { this.child.kill(); }
}
