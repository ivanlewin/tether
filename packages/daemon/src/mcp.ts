// Tether's /mcp panel: the MCP servers of the agent in the picker, with the actions that the agent
// offers to apps. Claude Code: the Agent SDK (status, reconnect, enable or disable) on the session's
// run, or on a short probe in the folder. Codex: its app-server (status, sign in, reload the
// configuration). Antigravity: its configuration file and `agy mcp enable|disable`.
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { ClaudeRun, probe } from "./claude.ts";
import { CodexRun } from "./codex.ts";
import { CodexRpc } from "./codex-rpc.ts";
import { AGY_BIN } from "./agy.ts";
import { getRun } from "./runner.ts";
import { partFor } from "./conversation.ts";
import type { Agent } from "./selection.ts";

const run = promisify(execFile);

export type McpServer = {
  name: string;
  // connected | failed | needs-auth | pending | disabled | configured (not started here)
  status: string;
  source?: string;
  tools?: number;
  error?: string;
  url?: string;
};
export type McpAction = "reconnect" | "enable" | "disable" | "login" | "reload";
export type McpPanel = { agent: Agent; servers: McpServer[]; actions: McpAction[]; live: boolean; note?: string };

export class McpError extends Error {}

const AGY_MCP = join(process.env.TETHER_AGY_HOME ?? join(homedir(), ".gemini"), "config", "mcp_config.json");

// The run of this agent's session in the conversation, when Tether runs it now.
function liveRun(agent: Agent, session?: string) {
  const part = session ? partFor(session, agent) : null;
  return part ? getRun(part)?.claude : undefined;
}

async function claudeStatus(q: { mcpServerStatus(): Promise<any[]> }, wait: boolean): Promise<McpServer[]> {
  let list = await q.mcpServerStatus();
  // A new process connects its servers in the background: wait a little for them.
  for (let i = 0; wait && i < 20 && list.some((s) => s.status === "pending"); i++) {
    await new Promise((r) => setTimeout(r, 500));
    list = await q.mcpServerStatus();
  }
  return list.map((s) => ({
    name: s.name,
    status: s.status,
    source: s.source ?? s.scope,
    tools: Array.isArray(s.tools) ? s.tools.length : undefined,
    error: s.error,
    url: s.config && "url" in s.config ? String(s.config.url) : undefined,
  }));
}

function codexServers(list: any[]): McpServer[] {
  return list.map((s) => {
    const rt = String(s.runtimeStatus ?? "");
    const status = s.authStatus === "notLoggedIn" ? "needs-auth" : !rt ? "configured" : /ready|connected|running/i.test(rt) ? "connected" : /fail|error/i.test(rt) ? "failed" : /start|pending/i.test(rt) ? "pending" : rt;
    return { name: s.name, status, source: s.pluginId ?? (s.environmentId ? "config" : undefined), tools: s.tools ? Object.keys(s.tools).length : undefined, error: s.toolsError ?? undefined, url: s.httpOrigin ?? undefined };
  });
}

async function codexRequest<T>(cwd: string, fn: (rpc: CodexRpc) => Promise<T>): Promise<T> {
  const rpc = new CodexRpc(cwd);
  try {
    await rpc.initialize();
    return await fn(rpc);
  } finally {
    rpc.close();
  }
}

async function codexList(rpc: CodexRpc, threadId?: string | null): Promise<any[]> {
  const out: any[] = [];
  let cursor: string | null = null;
  do {
    const r: any = await rpc.request("mcpServerStatus/list", { cursor, ...(threadId ? { threadId } : {}) });
    out.push(...(r.data ?? []));
    cursor = r.nextCursor ?? null;
  } while (cursor);
  return out;
}

function agyServers(): McpServer[] {
  if (!existsSync(AGY_MCP)) return [];
  let config: any = {};
  try {
    const text = readFileSync(AGY_MCP, "utf8").trim();
    config = text ? JSON.parse(text) : {};
  } catch {
    throw new McpError(`${AGY_MCP} is not valid JSON.`);
  }
  const servers = config.mcpServers ?? config.servers ?? {};
  return Object.entries(servers).map(([name, c]: [string, any]) => ({
    name,
    status: c?.disabled || c?.enabled === false ? "disabled" : "configured",
    url: typeof c?.url === "string" ? c.url : typeof c?.serverUrl === "string" ? c.serverUrl : undefined,
    source: typeof c?.command === "string" ? c.command : undefined,
  }));
}

export async function mcpPanel(agent: Agent, cwd: string, session?: string): Promise<McpPanel> {
  const r = liveRun(agent, session);
  if (agent === "claude") {
    if (r instanceof ClaudeRun) return { agent, live: true, servers: await claudeStatus(r.mcp(), false), actions: ["reconnect", "enable", "disable"] };
    return { agent, live: false, servers: await probe(cwd, (q) => claudeStatus(q, true), 30_000), actions: ["enable", "disable"], note: "Claude Code is not running this conversation now: the status comes from a new start in this folder." };
  }
  if (agent === "codex") {
    const threadId = r instanceof CodexRun ? r.session_id : null;
    const servers = codexServers(await codexRequest(cwd, (rpc) => codexList(rpc, threadId)));
    return { agent, live: !!threadId, servers, actions: ["login", "reload"], ...(threadId ? {} : { note: "Codex starts its servers in a session; these are the configured servers." }) };
  }
  return { agent, live: false, servers: agyServers(), actions: ["enable", "disable"], note: `From ${AGY_MCP.replace(homedir(), "~")}. Add servers with "agy mcp add".` };
}

export async function mcpAct(agent: Agent, cwd: string, session: string | undefined, action: McpAction, name?: string): Promise<{ message?: string; url?: string }> {
  const r = liveRun(agent, session);
  const need = () => {
    if (!name) throw new McpError("Choose a server.");
    return name;
  };
  if (agent === "claude") {
    const act = async (q: any) => {
      if (action === "reconnect") await q.reconnectMcpServer(need());
      else if (action === "enable" || action === "disable") await q.toggleMcpServer(need(), action === "enable");
      else throw new McpError("Claude Code cannot do that here.");
    };
    if (r instanceof ClaudeRun) await act(r.mcp());
    // A new start in the folder: Claude Code saves the change in its project settings at once, then
    // waits for the server to connect; a server that is slow to answer must not hold the panel.
    else await probe(cwd, (q) => Promise.race([act(q), new Promise((ok) => setTimeout(ok, 8000))]), 30_000);
    return action === "enable" && !(r instanceof ClaudeRun) ? { message: "Enabled. It connects at the next start of Claude Code here." } : {};
  }
  if (agent === "codex") {
    if (action === "reload") {
      await codexRequest(cwd, (rpc) => rpc.request("config/mcpServer/reload", {}));
      return { message: "Codex read its MCP configuration again." };
    }
    if (action === "login") {
      const res: any = await codexRequest(cwd, (rpc) => rpc.request("mcpServer/oauth/login", { name: need(), ...(r instanceof CodexRun && r.session_id ? { threadId: r.session_id } : {}) }));
      return { url: res.authorizationUrl, message: "Sign in in the browser." };
    }
    throw new McpError("Codex cannot do that here.");
  }
  if (action === "enable" || action === "disable") {
    await run(AGY_BIN(), ["mcp", action, need()], { timeout: 20_000 });
    return {};
  }
  throw new McpError("Antigravity cannot do that here.");
}
