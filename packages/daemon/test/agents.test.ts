import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, appendFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = mkdtempSync(join(tmpdir(), "tether-agents-"));
process.env.TETHER_DB = join(root, "index.db");
process.env.TETHER_CLAUDE_HOME = join(root, "claude");
process.env.TETHER_CODEX_HOME = join(root, "codex");
process.env.TETHER_CODEX_BIN = fileURLToPath(new URL("./fixtures/codex.mjs", import.meta.url));
const { openDb } = await import("../src/db.ts");
const { indexAll, indexFile } = await import("../src/indexer.ts");
const { transcript } = await import("../src/transcript.ts");
const { startServer } = await import("../src/server.ts");
const { send, stateOf, getRun, answer, interrupt } = await import("../src/runner.ts");
const { selectionOf } = await import("../src/selection.ts");
const { rootOf, membersOf } = await import("../src/conversation.ts");
const { search } = await import("../src/search.ts");
const { enqueue, queueOf } = await import("../src/queue.ts");
const { renameSession, moveSession, trashSession } = await import("../src/move.ts");
const db = openDb(process.env.TETHER_DB);
const claude = '11111111-1111-4111-8111-111111111111';
const codex = '22222222-2222-4222-8222-222222222222';
const sourceDir = join(process.env.TETHER_CLAUDE_HOME!, 'projects', 'fixture');
mkdirSync(sourceDir, { recursive: true });
writeFileSync(join(sourceDir, `${claude}.jsonl`), JSON.stringify({ type: 'user', uuid: claude, parentUuid: null, timestamp: new Date().toISOString(), cwd: root, message: { content: 'Fix the checkout issue' } }) + '\n');
indexAll(db);
const server = startServer(db, 0);
await new Promise<void>((r) => server.once('listening', r));
const port = (server.address() as { port: number }).port;
const call = (path: string, body?: unknown) => fetch(`http://127.0.0.1:${port}${path}`, { headers: { 'x-tether': '1', 'content-type': 'application/json' }, ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }) });
async function until(check: () => boolean) {
  const end = Date.now() + 5000;
  while (!check()) { if (Date.now() > end) throw new Error('Timed out'); await new Promise((r) => setTimeout(r, 20)); }
}

test('agent selection, native history, handoff, permissions, interruption and queued models', async (t) => {
  try {
    await t.test('reject invalid provider before launching', async () => {
      const r = await call('/run', { cwd: root, text: 'hello', agent: 'invalid' });
      assert.equal(r.status, 400);
    });
    await t.test('the served page and module use the current model API', async () => {
      const health = await (await call('/health')).json();
      assert.ok(health.capabilities.includes('models'));
      const html = await (await call('/')).text();
      assert.match(html, /id="modelTrigger"/);
      assert.doesNotMatch(html, /agent-controls|datalist/);
      for (const file of ['model-picker.js', 'api.js']) {
        const response = await call('/web/' + file);
        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-type')!, /javascript/);
      }
    });
    await t.test('models come from Codex catalog' , async () => {
      const r = await call('/models?agent=codex');
      assert.deepEqual((await r.json()).models, [{ id: 'test-model', name: 'Test model' }]);
    });
    await t.test('switching to Codex continues the same conversation with its history', async () => {
      const r = await call('/run', { cwd: root, session_id: claude, text: 'Please continue', agent: 'codex', model: 'test-model' });
      assert.equal(r.status, 200, await r.clone().text());
      const j = await r.json();
      assert.equal(j.session_id, claude);
      assert.equal(j.target, codex);
      await until(() => !stateOf(codex)?.busy);
      indexAll(db);
      const row = db.prepare('select * from sessions where id=?').get(codex) as any;
      assert.equal(row.agent, 'codex'); assert.equal(row.cwd, root);
      // Codex got the conversation so far, in a context block, and then the person's message.
      const first = transcript(row.path).find((i) => i.kind === 'user')!.text;
      assert.match(first, /^<tether-context from="claude">/);
      assert.match(first, /Person: Fix the checkout issue/);
      assert.match(first, /Please continue$/);
      assert.equal((db.prepare('select source_id from handoffs where session_id=?').get(codex) as any).source_id, claude);
      assert.equal(rootOf(codex), claude);
      assert.deepEqual(membersOf(claude), [claude, codex]);
      assert.equal(selectionOf(codex).model, 'test-model');
      // One conversation on screen: a switch line, and the person's words without the context.
      const view = await (await call(`/sessions/${codex}/transcript`)).json();
      assert.equal(view.session.id, claude);
      assert.equal(view.session.agent, 'codex');
      assert.deepEqual(view.items.filter((i: any) => i.kind === 'user').map((i: any) => i.text), ['Fix the checkout issue', 'Please continue']);
      assert.equal(view.items.filter((i: any) => i.kind === 'switch').length, 1);
      assert.ok(!JSON.stringify(view.items).includes('tether-context'));
      // One row in the session list.
      const list = await (await call('/groups')).json();
      const rows = list.groups.flatMap((g: any) => g.subgroups.flatMap((sg: any) => sg.sessions.map((x: any) => x.id)));
      assert.deepEqual(rows, [claude]);
      assert.equal(search(db, 'continued')[0].id, codex);
      // Re-indexing does not duplicate messages or remove either provider.
      indexAll(db); assert.equal((db.prepare('select count(*) as n from sessions').get() as any).n, 2);
    });
    await t.test('back to an agent: only what happened since its last turn', async () => {
      // Claude works on the conversation after Codex (its own session file grows).
      const file = join(sourceDir, `${claude}.jsonl`);
      const later = (s: number) => new Date(Date.now() + s * 1000).toISOString();
      appendFileSync(file, JSON.stringify({ type: 'user', uuid: 'u2', parentUuid: claude, timestamp: later(1), cwd: root, message: { content: 'Rename the button' } }) + '\n');
      appendFileSync(file, JSON.stringify({ type: 'assistant', uuid: 'a2', parentUuid: 'u2', timestamp: later(2), cwd: root, message: { content: [{ type: 'text', text: 'I renamed the button.' }] } }) + '\n');
      await new Promise((r) => setTimeout(r, 2100));
      const turns = () => readFileSync(join(process.env.TETHER_CODEX_HOME!, 'rpc.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((c) => c.method === 'turn/start').map((c) => c.params.input.map((b: any) => b.text).join(''));
      let r = await call('/run', { cwd: root, session_id: claude, text: 'Check it', agent: 'codex' });
      assert.equal(r.status, 200, await r.clone().text());
      await until(() => turns().at(-1)!.endsWith('Check it') && !stateOf(codex)?.busy);
      const delta = turns().at(-1)!;
      assert.match(delta, /since your last turn/);
      assert.match(delta, /Claude Code: I renamed the button\./);
      assert.doesNotMatch(delta, /Fix the checkout issue/);
      // Nobody else spoke since: the message goes alone.
      r = await call('/run', { cwd: root, session_id: claude, text: 'And now?', agent: 'codex' });
      assert.equal(r.status, 200);
      await until(() => turns().at(-1) === 'And now?' && !stateOf(codex)?.busy);
    });
    await t.test('Codex skills: in the / list, and sent as skill items', async () => {
      const list = await (await call(`/complete/commands?cwd=${encodeURIComponent(root)}&session=${claude}&agent=codex`)).json();
      assert.deepEqual(list.commands.map((c: any) => c.name), ['fixture-skill']);
      const r = await call('/run', { cwd: root, session_id: claude, text: '/fixture-skill do it', agent: 'codex' });
      assert.equal(r.status, 200, await r.clone().text());
      const starts = () => readFileSync(join(process.env.TETHER_CODEX_HOME!, 'rpc.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((c) => c.method === 'turn/start');
      await until(() => starts().some((c) => c.params.input.some((b: any) => b.type === 'skill')) && !stateOf(codex)?.busy);
      const input = starts().at(-1).params.input;
      assert.deepEqual(input.map((b: any) => b.type), ['skill', 'text']);
      assert.equal(input[0].name, 'fixture-skill');
      assert.equal(input[1].text, 'do it');
    });
    await t.test('permission requests wait for an explicit answer', async () => {
      await send({ cwd: root, session_id: codex, text: 'ask permission' });
      await until(() => !!stateOf(codex)?.asks.length);
      assert.equal(stateOf(codex)?.busy, true);
      assert.equal(answer(codex, stateOf(codex)!.asks[0].id, false), true);
      await until(() => !stateOf(codex)?.busy);
      const trace = readFileSync(join(process.env.TETHER_CODEX_HOME!, 'rpc.jsonl'), 'utf8');
      assert.match(trace, /"decision":"decline"/);
    });
    await t.test('a message to another agent waits while one agent works; Stop interrupts Codex', async () => {
      await send({ cwd: root, session_id: codex, text: 'wait' });
      await new Promise((r) => setTimeout(r, 30));
      const r = await call('/run', { cwd: root, session_id: codex, text: 'next, with Claude', agent: 'claude' });
      const j = await r.json();
      assert.equal(j.session_id, claude);
      assert.ok(j.queued);
      // Remove it before Codex finishes: the test must not start a real Claude Code.
      await call(`/sessions/${claude}/queue`, { op: 'remove', id: j.queued.id });
      assert.equal(queueOf(claude).entries.length, 0);
      await call(`/sessions/${codex}/interrupt`, {});
      await until(() => !stateOf(codex)?.busy);
    });
    await t.test('queued model choice survives delivery and native resume', async () => {
      enqueue(codex, root, 'use the next model', [], { agent: 'codex', model: 'next-model' });
      await until(() => !queueOf(codex).entries.length && !queueOf(codex).sending && selectionOf(codex).model === 'next-model' && !stateOf(codex)?.busy);
      const calls = readFileSync(join(process.env.TETHER_CODEX_HOME!, 'rpc.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.ok(calls.some((c) => c.method === 'thread/resume' && c.params.threadId === codex && c.params.model === 'next-model'));
      assert.ok(calls.some((c) => c.method === 'turn/start' && c.params.model === 'next-model'));
    });
    await t.test('native tool output indexes incrementally without duplicate chat messages', async () => {
      const row = db.prepare('select path from sessions where id=?').get(codex) as any;
      const rec = (payload: unknown) => JSON.stringify({ type: 'response_item', timestamp: new Date().toISOString(), payload }) + '\n';
      const call = rec({ type: 'function_call', call_id: 'tool-1', name: 'exec_command', arguments: JSON.stringify({ cmd: 'git status' }) });
      appendFileSync(row.path, call.slice(0, -1));
      indexFile(db, row.path);
      assert.equal(transcript(row.path).filter((i) => i.kind === 'tool').length, 0);
      appendFileSync(row.path, '\n' + rec({ type: 'function_call_output', call_id: 'tool-1', output: 'Clean working tree' }));
      indexFile(db, row.path);
      const items = transcript(row.path);
      const tool = items.find((i) => i.kind === 'tool');
      assert.equal(tool?.kind === 'tool' && tool.result?.text, 'Clean working tree');
      const count = (db.prepare('select count(*) as n from messages where session_id=?').get(codex) as any).n;
      indexAll(db);
      assert.equal((db.prepare('select count(*) as n from messages where session_id=?').get(codex) as any).n, count);
      const calls = readFileSync(join(process.env.TETHER_CODEX_HOME!, 'rpc.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      const start = calls.find((c) => c.method === 'thread/start');
      assert.match(start.params.developerInstructions, /Keep my project conventions/);
      assert.equal(start.params.approvalPolicy, undefined);
    });
    await t.test('provider mismatches and Claude file operations on Codex fail safely', async () => {
      await assert.rejects(send({ cwd: root, session_id: codex, text: 'continue', agent: 'claude' }), /belongs to another agent/);
      assert.throws(() => renameSession(db, codex, 'Oops'), /Manage Codex/);
      await assert.rejects(moveSession(db, codex, root), /Manage Codex/);
      assert.throws(() => trashSession(db, codex), /Manage Codex/);
    });
    await t.test('missing Codex binary reports a startup failure', async () => {
      const bin = process.env.TETHER_CODEX_BIN;
      process.env.TETHER_CODEX_BIN = join(root, 'missing-codex');
      try { await assert.rejects(send({ cwd: root, agent: 'codex', text: 'hello' }), /Cannot start Codex/); }
      finally { process.env.TETHER_CODEX_BIN = bin; }
    });
  } finally {
    await interrupt(codex);
    getRun(codex)?.claude.close();
    await until(() => !getRun(codex));
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
