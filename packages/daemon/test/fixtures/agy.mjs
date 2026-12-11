#!/usr/bin/env node
// A deterministic Antigravity ACP peer: no account, network, or model calls.
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
if (process.argv[2] === 'models') {
  process.stdout.write('gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\ngemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n');
  process.exit(0);
}
const id = '33333333-3333-4333-8333-333333333333';
const emit = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
const update = (u) => emit({ method: 'session/update', params: { sessionId: id, update: u } });
let promptId = null, permission = null;
const finish = (stopReason = 'end_turn') => {
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Gemini ' } });
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'continued.' } });
  emit({ id: promptId, result: { stopReason } });
  promptId = null;
};
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  appendFileSync(join(process.env.TETHER_AGY_TRACE, 'acp.jsonl'), line + '\n');
  const reply = (result) => emit({ id: m.id, result });
  if (m.method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } });
  else if (m.method === 'session/new' || m.method === 'session/resume') {
    reply({ sessionId: id, models: { currentModelId: 'gemini-4-hydrogen-high' }, modes: { currentModeId: 'default' } });
    update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'goal', description: 'Run until done.' }] });
  } else if (m.method === 'session/set_model' || m.method === 'session/set_mode') reply({});
  else if (m.method === 'session/prompt') {
    promptId = m.id;
    const text = m.params.prompt.filter((b) => b.type === 'text').map((b) => b.text).join('');
    update({ sessionUpdate: 'session_info_update', title: 'Fixture conversation' });
    const mcp = text.endsWith('call mcp');
    if (text.endsWith('ask permission') || mcp) {
      const call = mcp
        ? { sessionUpdate: 'tool_call', toolCallId: 'call-2', name: 'call_mcp_tool', kind: 'execute', title: 'MCP Tool resolve-library-id', status: 'pending', rawInput: { ServerName: 'context7', ToolName: 'resolve-library-id', Arguments: { libraryName: 'react' } } }
        : { sessionUpdate: 'tool_call', toolCallId: 'call-1', name: 'run_command', kind: 'execute', title: 'git status', status: 'pending', rawInput: { CommandLine: 'git status', toolSummary: 'Show the status' } };
      update(call);
      permission = mcp ? 901 : 900;
      emit({ id: permission, method: 'session/request_permission', params: { sessionId: id, toolCall: call, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } });
    } else finish();
  } else if (m.method === 'session/cancel') { if (promptId !== null) finish('cancelled'); }
  else if (m.id === permission && m.result) {
    const allowed = m.result.outcome?.optionId === 'allow';
    update({ sessionUpdate: 'tool_call_update', toolCallId: m.id === 901 ? 'call-2' : 'call-1', status: allowed ? 'completed' : 'failed', rawOutput: { output: allowed ? 'On branch main' : 'Denied' } });
    permission = null;
    finish();
  }
});
