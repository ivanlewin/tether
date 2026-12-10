#!/usr/bin/env node
// A deterministic app-server peer: no account, network, or model calls.
import { createInterface } from 'node:readline';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
const id = '22222222-2222-4222-8222-222222222222';
const dir = join(process.env.TETHER_CODEX_HOME, 'sessions', '2026', '12', '04');
mkdirSync(dir, { recursive: true });
const path = join(dir, `rollout-2026-12-04-${id}.jsonl`);
let turn = 0, ask;
const emit = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const record = (type, payload) => appendFileSync(path, JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + '\n');
const done = (status = 'completed') => {
  record('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Work continued.' }] });
  emit({ method: 'item/completed', params: { item: { type: 'agentMessage', text: 'Work continued.' } } });
  emit({ method: 'turn/completed', params: { turn: { id: `t${turn}`, status } } });
};
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  appendFileSync(join(process.env.TETHER_CODEX_HOME, 'rpc.jsonl'), line + '\n');
  const reply = (result) => emit({ id: m.id, result });
  if (m.method === 'initialize') reply({});
  else if (m.method === 'config/read') reply({ config: { developer_instructions: 'Keep my project conventions.' } });
  else if (m.method === 'skills/list') reply({ data: [{ cwd: m.params.cwds?.[0] ?? '', skills: [{ name: 'fixture-skill', description: 'A test skill', path: '/tmp/fixture-skill/SKILL.md', scope: 'repo', enabled: true }] }] });
  else if (m.method === 'model/list') reply({ data: [{ model: 'test-model', displayName: 'Test model' }], nextCursor: null });
  else if (m.method === 'thread/start' || m.method === 'thread/resume') {
    if (m.method === 'thread/start') record('session_meta', { id, cwd: m.params.cwd, git: { branch: 'main' } });
    reply({ thread: { id, path }, model: m.params.model || 'default', approvalPolicy: 'on-request' });
  } else if (m.method === 'turn/start') {
    ++turn;
    reply({ turn: { id: `t${turn}` } });
    const text = m.params.input.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
    record('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
    emit({ method: 'turn/started', params: { turn: { id: `t${turn}` } } });
    if (text === 'ask permission') {
      ask = `permission-${turn}`;
      emit({ id: ask, method: 'item/commandExecution/requestApproval', params: { command: 'echo test', reason: 'Test approval' } });
    } else if (text === 'wait') {} else done();
  } else if (m.method === 'turn/interrupt') { reply({}); done('interrupted'); }
  else if (ask !== undefined && m.id === ask) { done(); ask = undefined; }
});
