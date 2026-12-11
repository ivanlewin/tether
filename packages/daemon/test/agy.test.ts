import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Antigravity (agy acp) through a fake ACP peer: no Google account or model calls.
const root = mkdtempSync(join(tmpdir(), "tether-agy-"));
process.env.TETHER_DB = join(root, "index.db");
process.env.TETHER_CLAUDE_HOME = join(root, "claude");
process.env.TETHER_CODEX_HOME = join(root, "codex");
process.env.TETHER_AGY_BIN = fileURLToPath(new URL("./fixtures/agy.mjs", import.meta.url));
process.env.TETHER_AGY_TRACE = root;
process.env.TETHER_AGY_HOME = join(root, "gemini");
const { openDb } = await import("../src/db.ts");
const { indexAll } = await import("../src/indexer.ts");
const { transcript } = await import("../src/transcript.ts");
const { startServer } = await import("../src/server.ts");
const { stateOf, getRun, answer, interrupt } = await import("../src/runner.ts");
const { selectionOf } = await import("../src/selection.ts");
const { AGY_DIR } = await import("../src/agy.ts");
const db = openDb(process.env.TETHER_DB);
const claude = "11111111-1111-4111-8111-111111111111";
const agy = "33333333-3333-4333-8333-333333333333";
const dir = join(process.env.TETHER_CLAUDE_HOME!, "projects", "fixture");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, `${claude}.jsonl`), JSON.stringify({ type: "user", uuid: claude, parentUuid: null, timestamp: new Date(Date.now() - 60_000).toISOString(), cwd: root, message: { content: "Fix the checkout issue" } }) + "\n");
indexAll(db);
const server = startServer(db, 0);
await new Promise<void>((r) => server.once("listening", r));
const port = (server.address() as { port: number }).port;
const call = (path: string, body?: unknown) => fetch(`http://127.0.0.1:${port}${path}`, { headers: { "x-tether": "1", "content-type": "application/json" }, ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }) });
async function until(check: () => boolean) {
  const end = Date.now() + 5000;
  while (!check()) { if (Date.now() > end) throw new Error("Timed out"); await new Promise((r) => setTimeout(r, 20)); }
}
const trace = () => readFileSync(join(root, "acp.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

test("Antigravity as a third agent", async (t) => {
  try {
    await t.test("models come from agy models", async () => {
      const r = await call("/models?agent=agy");
      assert.deepEqual((await r.json()).models, [{ id: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" }, { id: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)" }]);
    });
    await t.test("a conversation switches to Antigravity, and Tether keeps its log", async () => {
      const r = await call("/run", { cwd: root, session_id: claude, text: "Please continue", agent: "agy", model: "gemini-4-hydrogen-low" });
      assert.equal(r.status, 200, await r.clone().text());
      assert.equal((await r.json()).target, agy);
      await until(() => !stateOf(agy)?.busy && existsSync(join(AGY_DIR, `${agy}.jsonl`)));
      const calls = trace();
      assert.ok(calls.some((c) => c.method === "session/new" && /Tether/.test(c.params._meta?.antigravity?.systemPrompt?.append ?? "")));
      assert.ok(calls.some((c) => c.method === "session/set_model" && c.params.modelId === "gemini-4-hydrogen-low"));
      // Auto mode, as the agy CLI starts (no agentMode setting in the test home).
      assert.ok(calls.some((c) => c.method === "session/set_mode" && c.params.modeId === "auto"));
      const prompt = calls.find((c) => c.method === "session/prompt").params.prompt[0].text;
      assert.match(prompt, /^<tether-context from="claude">/);
      assert.match(prompt, /Please continue$/);
      indexAll(db);
      const row = db.prepare("select * from sessions where id=?").get(agy) as any;
      assert.equal(row.agent, "agy");
      assert.equal(row.ai_title, "Fixture conversation");
      assert.equal(selectionOf(agy).model, "gemini-4-hydrogen-low");
      assert.equal(transcript(row.path).filter((i) => i.kind === "assistant").map((i: any) => i.text).join(), "Gemini continued.");
      const view = await (await call(`/sessions/${claude}/transcript`)).json();
      assert.equal(view.session.agent, "agy");
      assert.deepEqual(view.items.filter((i: any) => i.kind === "switch").map((i: any) => i.agent), ["agy"]);
      assert.deepEqual(view.items.filter((i: any) => i.kind === "user").map((i: any) => i.text), ["Fix the checkout issue", "Please continue"]);
    });
    await t.test("permission requests wait for an answer, and the tool shows in the log", async () => {
      await call("/run", { cwd: root, session_id: claude, text: "ask permission", agent: "agy" });
      await until(() => !!stateOf(agy)?.asks.length);
      const ask = stateOf(agy)!.asks[0];
      assert.equal(ask.kind === "permission" && ask.tool, "Bash");
      assert.equal(answer(agy, ask.id, true), true);
      await until(() => !stateOf(agy)?.busy);
      assert.ok(trace().some((c) => c.id === 900 && c.result?.outcome?.optionId === "allow"));
      const tool = transcript(join(AGY_DIR, `${agy}.jsonl`)).find((i) => i.kind === "tool") as any;
      assert.equal(tool.name, "Bash");
      assert.equal(tool.result.text, "On branch main");
    });
    await t.test("MCP calls go through without a question, named as Claude Code names them", async () => {
      await call("/run", { cwd: root, session_id: claude, text: "call mcp", agent: "agy" });
      await until(() => trace().some((c) => c.id === 901 && c.result));
      await until(() => !stateOf(agy)?.busy);
      assert.equal(stateOf(agy)?.asks.length ?? 0, 0);
      assert.ok(trace().some((c) => c.id === 901 && c.result?.outcome?.optionId === "allow"));
      const tools = transcript(join(AGY_DIR, `${agy}.jsonl`)).filter((i) => i.kind === "tool") as any[];
      assert.equal(tools.at(-1).name, "mcp__context7__resolve-library-id");
    });
    await t.test("Antigravity sessions cannot be renamed or moved as Claude files", async () => {
      const r = await call(`/sessions/${agy}/rename`, { title: "Oops" });
      assert.equal(r.status, 409);
    });
  } finally {
    await interrupt(agy);
    getRun(agy)?.claude.close();
    await until(() => !getRun(agy)).catch(() => {});
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
