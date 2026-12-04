import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const root = mkdtempSync(join(tmpdir(), "tether-titles-"));
process.env.TETHER_CODEX_HOME = join(root, "codex");
process.env.TETHER_CLAUDE_HOME = join(root, "claude");
const { openDb } = await import("../src/db.ts");
const { indexAll } = await import("../src/indexer.ts");
const { listSessions } = await import("../src/search.ts");
const { cleanCodexUserText } = await import("../src/codex-history.ts");
const { transcript } = await import("../src/transcript.ts");
const dir = join(process.env.TETHER_CODEX_HOME!, "sessions", "2026", "12", "04");
mkdirSync(dir, { recursive: true });
const id = "11111111-1111-4111-8111-111111111111";
const fallback = "22222222-2222-4222-8222-222222222222";
const guardian = "33333333-3333-4333-8333-333333333333";
const native = new DatabaseSync(join(process.env.TETHER_CODEX_HOME!, "state_5.sqlite"));
native.exec("create table threads(id text primary key, title text, name text, first_user_message text)");
native.prepare("insert into threads values (?, ?, ?, ?)").run(id, "First request", "Add model selection and Codex support", "Add model selection");
const record = (type: string, payload: unknown) => JSON.stringify({ type, timestamp: "2026-12-04T10:00:00Z", payload }) + "\n";
const user = (text: string) => record("response_item", { type: "message", role: "user", content: [{ type: "input_text", text }] });
const environment = "<environment_context>\n<cwd>/tmp/project</cwd>\n</environment_context>";
function rollout(sid: string, source: unknown = "vscode") {
  const path = join(dir, `rollout-2026-12-04-${sid}.jsonl`);
  writeFileSync(path, record("session_meta", { id: sid, cwd: root, source }) + user(environment) + user("Fix the model picker"));
  return path;
}
const path = rollout(id); rollout(fallback); rollout(guardian, { subagent: { other: "guardian" } });
const db = openDb(join(root, "index.db"));

test("Codex titles use saved names, fall back to the request, and exclude internal review sessions", () => {
  try {
    indexAll(db);
    const sessions = listSessions(db);
    assert.equal(sessions.find((s) => s.id === id)?.title, "Add model selection and Codex support");
    assert.equal(sessions.find((s) => s.id === fallback)?.title, "Fix the model picker");
    assert.equal(sessions.some((s) => s.id === guardian), false);
    assert.equal(transcript(path).some((i) => i.kind === "user" && i.text.includes("<environment_context>")), false);
    // A rename in Codex must update Tether even if no conversation bytes changed.
    native.prepare("update threads set name=? where id=?").run("Model picker cleanup", id);
    indexAll(db);
    assert.equal(listSessions(db).find((s) => s.id === id)?.title, "Model picker cleanup");
    // A name chosen explicitly in Tether keeps precedence.
    db.prepare("update sessions set custom_title=? where id=?").run("My custom title", id);
    indexAll(db);
    assert.equal(listSessions(db).find((s) => s.id === id)?.title, "My custom title");
  } finally { db.close(); native.close(); rmSync(root, { recursive: true, force: true }); }
});

test("runtime wrappers are removed without eating the actual request", () => {
  assert.equal(cleanCodexUserText(environment + "\n\nFix the picker"), "Fix the picker");
  assert.equal(cleanCodexUserText("Explain the <environment_context> tag"), "Explain the <environment_context> tag");
  assert.equal(cleanCodexUserText("# AGENTS.md instructions for /tmp\n\n<INSTRUCTIONS>Use TypeScript</INSTRUCTIONS>\n\nFix the picker"), "Fix the picker");
});

test("structured question replies show the person's answer, not the transport XML", () => {
  const reply = '<send_user_message_question_reply>\n' + JSON.stringify([{ questionItemId: 'internal-id', question: 'Restart now?', answer: 'Wait for the tasks to finish' }]) + '\n</send_user_message_question_reply>';
  assert.equal(cleanCodexUserText(reply), 'Wait for the tasks to finish');
});
