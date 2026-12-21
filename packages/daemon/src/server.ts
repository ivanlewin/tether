// Local HTTP API and file watcher. Binds 127.0.0.1 only until phase 2 adds auth.
import { nativeBody, nativeUrl } from "./ids.ts";
import type { DatabaseSync } from "node:sqlite";
import { createServer, type IncomingMessage } from "node:http";
import { existsSync, mkdirSync, watch } from "node:fs";
import { join } from "node:path";
import { indexAll, indexFile, CLAUDE_PROJECTS } from "./indexer.ts";
import { search, listSessions, sessionMessages } from "./search.ts";
import { groups } from "./groups.ts";
import { resolveRepos, resolvePath } from "./repo.ts";
import { moveSession, renameSession, trashSession, MoveError } from "./move.ts";
import { setArchived } from "./archive.ts";
import { getUsage } from "./usage.ts";
import { configureSpend, spendSummary } from "./spend.ts";
import { configureCosts, openaiSpend } from "./costs.ts";
import { Talk, getTalk, talkOn, prepareTalk, VOICES, DEFAULT_VOICE, type TalkTarget } from "./talk.ts";
import { LiveError, warmLive } from "./gptlive.ts";
import { handleWeb } from "./web.ts";
import { release, RunError } from "./runner.ts";
import { CODEX_SESSIONS, codexId } from "./codex-history.ts";
import { AGY_DIR } from "./agy.ts";
import { configureSelection, validateSelection } from "./selection.ts";
import { loadQueues } from "./queue.ts";
import { configureConversations } from "./conversation.ts";
import { startPrWatch, prView, setPrOptions, PrError } from "./prs.ts";


export const DEFAULT_PORT = 7433;

const DEBOUNCE_MS = 400;
// FSEvents can drop events; a periodic pass catches what the watcher missed.
const RESCAN_MS = 5 * 60 * 1000;
// Browsers cannot send a custom header cross-origin without a CORS preflight, which this server
// never answers, so a web page cannot make the daemon write.
const WRITE_HEADER = "x-tether";

export function startWatcher(db: DatabaseSync, root = CLAUDE_PROJECTS, onChange?: (session_id: string) => void) {
  const pending = new Map<string, NodeJS.Timeout>();
  mkdirSync(root, { recursive: true });
  mkdirSync(AGY_DIR, { recursive: true });
  const roots = [root, CODEX_SESSIONS, AGY_DIR].filter(existsSync);
  const watchers = roots.map((watchRoot) => watch(watchRoot, { recursive: true }, (_event, rel) => {
    if (!rel || !rel.endsWith(".jsonl") || rel.includes("/subagents/")) return;
    const path = join(watchRoot, rel);
    clearTimeout(pending.get(path));
    pending.set(
      path,
      setTimeout(() => {
        pending.delete(path);
        try {
          const added = indexFile(db, path);
          if (added !== null) resolveRepos(db);
          if (added) onChange?.(codexId(path) ?? rel.split("/").pop()!.replace(/\.jsonl$/, ""));
        } catch (e) {
          console.error(`index failed: ${path}`, e);
        }
      }, DEBOUNCE_MS),
    );
  }));
  const timer = setInterval(() => indexAll(db, root), RESCAN_MS);
  return () => {
    for (const w of watchers) w.close();
    clearInterval(timer);
  };
}

async function readJson(req: IncomingMessage): Promise<any> {
  let body = "";
  for await (const chunk of req) body += chunk;
  return nativeBody(body ? JSON.parse(body) : {});
}

export function startServer(db: DatabaseSync, port = DEFAULT_PORT) {
  configureSelection(db);
  configureSpend(db);
  configureCosts(db);
  configureConversations(db);
  loadQueues();
  startPrWatch(db);
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    nativeUrl(url); // tether_<id> → the agent's own id (ids.ts)
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    // A web page that rebinds its own host name to 127.0.0.1 would pass the browser's same-origin
    // checks, but it still sends its own name in Host.
    const boundPort = (server.address() as { port: number } | null)?.port ?? port;
    const allowed = [`127.0.0.1:${boundPort}`, `localhost:${boundPort}`];
    if (!allowed.includes(req.headers.host ?? "")) return send(403, { error: "forbidden_host" });
    try {
      // The web app (DESIGN.md, "Web app").
      if (handleWeb(db, req, res, url)) return;
      if (req.method === "POST") {
        if (req.headers[WRITE_HEADER] !== "1") return send(403, { error: "forbidden" });
        const body = await readJson(req);
        const action = url.pathname.match(/^\/sessions\/([0-9a-f-]{36})\/(move|trash|rename)$/);
        try {
          if (action?.[2] === "move") {
            if (typeof body.cwd !== "string") return send(400, { error: "bad_request", message: "cwd is required." });
            await releaseFiles(action[1]);
            return send(200, await moveSession(db, action[1], body.cwd));
          }
          if (action?.[2] === "trash") {
            await releaseFiles(action[1]);
            return send(200, trashSession(db, action[1]));
          }
          if (action?.[2] === "rename") {
            if (typeof body.title !== "string") return send(400, { error: "bad_request", message: "title is required." });
            return send(200, renameSession(db, action[1], body.title));
          }
        } catch (e) {
          if (e instanceof MoveError || (action && e instanceof RunError)) return send(409, { error: e.code, message: e.message });
          throw e;
        }
        // Before the person presses the mic (Instant Connect): with an SDP offer, a connection ticket
        // for this conversation; with native, an open WebSocket for the Mac audio. Neither costs.
        if (url.pathname === "/talk/prepare") {
          if (body.native === true) {
            warmLive();
            return send(200, { ok: true });
          }
          if (typeof body.sdp !== "string" || typeof body.cwd !== "string") return send(400, { error: "bad_request", message: "cwd and sdp, or native, are required." });
          try {
            return send(200, await prepareTalk({ ...validateSelection(body), ...talkTarget(body) }, body.sdp));
          } catch (e) {
            const code = e instanceof LiveError ? e.code : "talk_failed";
            return send(code === "no_key" ? 409 : 502, { error: code, message: e instanceof Error ? e.message : String(e) });
          }
        }
        if (url.pathname === "/talk") {
          // native: the Mac's microphone and speaker (the VS Code tab), instead of the page's WebRTC.
          // prepared: a ticket from /talk/prepare, whose answer the page applies itself.
          const how = body.native === true ? { native: true as const } : typeof body.prepared === "string" ? { prepared: body.prepared } : typeof body.sdp === "string" ? { sdp: body.sdp } : null;
          if (!how || typeof body.cwd !== "string") return send(400, { error: "bad_request", message: "cwd, and sdp, prepared or native, are required." });
          let talk: Talk | undefined;
          try {
            talk = new Talk({ ...validateSelection(body), ...talkTarget(body) });
            return send(200, await talk.start(how));
          } catch (e) {
            // A start that failed is not a live voice.
            talk?.end(e instanceof Error ? e.message : String(e));
            const code = e instanceof LiveError ? e.code : "talk_failed";
            return send(code === "no_key" || code === "stale_ticket" ? 409 : 502, { error: code, message: e instanceof Error ? e.message : String(e) });
          }
        }
        // Answers and Stop go to the session (web.ts); the voice only ends here.
        const t = url.pathname.match(/^\/talk\/([0-9a-f-]{36})\/(close|mute|attach|screen|frame)$/);
        if (t) {
          const talk = getTalk(t[1]);
          if (!talk) return send(404, { error: "not_found" });
          if (t[2] === "mute") return send(200, { ok: talk.mute(body.muted === true) });
          if (t[2] === "screen") {
            talk.setScreen(body.on === true, typeof body.label === "string" ? body.label : undefined);
            return send(200, { ok: true });
          }
          if (t[2] === "frame") {
            // A JPEG of the shared screen, base64, for the request that asked for it (n).
            const jpeg = typeof body.jpeg === "string" && body.jpeg.length < 12_000_000 ? Buffer.from(body.jpeg, "base64") : null;
            const ok = !!jpeg && jpeg.length > 3 && jpeg[0] === 0xff && jpeg[1] === 0xd8;
            if (typeof body.n !== "number") return send(400, { error: "bad_request" });
            talk.frame(body.n, ok ? jpeg : null);
            return send(ok ? 200 : 400, ok ? { ok: true } : { error: "bad_request", message: "jpeg is required." });
          }
          if (t[2] === "attach") {
            if (typeof body.live_id !== "string" || !/^live_[A-Za-z0-9_-]{8,200}$/.test(body.live_id)) return send(400, { error: "bad_request", message: "live_id is required." });
            try {
              await talk.attach(body.live_id);
              return send(200, { ok: true });
            } catch (e) {
              return send(409, { error: "attach_failed", message: e instanceof Error ? e.message : String(e) });
            }
          }
          talk.end("The person ended the conversation.");
          return send(200, { ok: true });
        }
        // The Refresh button in the session list: scan every session file now, not at the next
        // change or the five-minute rescan.
        if (url.pathname === "/reindex") return send(200, indexAll(db));
        // Merge when ready and auto-archive of one pull request (prs.ts).
        if (url.pathname === "/prs/options") {
          if (typeof body.repo_root !== "string" || typeof body.number !== "number") return send(400, { error: "bad_request", message: "repo_root and number are required." });
          try {
            return send(200, { pr: await setPrOptions(body.repo_root, body.number, body) });
          } catch (e) {
            if (e instanceof PrError) return send(409, { error: e.code, message: e.message });
            throw e;
          }
        }
        if (url.pathname === "/archive") {
          const ids = Array.isArray(body.ids) ? body.ids.filter((x: unknown) => typeof x === "string") : [];
          if (!ids.length || typeof body.archived !== "boolean") return send(400, { error: "bad_request" });
          setArchived(db, ids, body.archived);
          return send(200, { ok: true, count: ids.length });
        }
        return send(404, { error: "not_found" });
      }
      if (req.method !== "GET") return send(405, { error: "method_not_allowed" });
      // The voice is in the web app now.
      if (url.pathname === "/talk/voices") return send(200, { voices: VOICES, default: DEFAULT_VOICE });
      if (url.pathname === "/voice") {
        const q = new URLSearchParams(url.search);
        q.set("voice", "1");
        res.writeHead(302, { location: `/?${q}` });
        return res.end();
      }
      const ev = url.pathname.match(/^\/talk\/([0-9a-f-]{36})\/events$/);
      if (ev) {
        const talk = getTalk(ev[1]);
        if (!talk) return send(404, { error: "not_found" });
        return talk.subscribe(res, Number(req.headers["last-event-id"] ?? 0) || 0);
      }
      if (url.pathname === "/spend") {
        return send(200, { ...spendSummary(), openai: await openaiSpend(url.searchParams.get("refresh") === "1") });
      }
      if (url.pathname === "/usage") {
        return send(200, { providers: await getUsage(url.searchParams.get("refresh") === "1") });
      }
      if (url.pathname === "/groups") {
        const out = groups(db, url.searchParams.get("q") ?? undefined);
        // Each checkout's pull request, from the last look at GitHub (prs.ts).
        for (const g of out.groups) for (const s of g.subgroups) (s as typeof s & { pr?: unknown }).pr = prView(g.repo_root, s.branch);
        return send(200, out);
      }
      if (url.pathname === "/resolve") {
        const cwd = url.searchParams.get("cwd");
        return cwd ? send(200, resolvePath(cwd)) : send(400, { error: "bad_request" });
      }
      if (url.pathname === "/search") {
        const q = url.searchParams.get("q") ?? "";
        return send(200, {
          results: search(db, q, {
            limit: num(url.searchParams.get("limit")),
            include_tools: url.searchParams.get("include_tools") !== "false",
            cwd_prefix: url.searchParams.get("cwd_prefix") ?? undefined,
          }),
        });
      }
      if (url.pathname === "/sessions") {
        return send(200, {
          sessions: listSessions(db, {
            limit: num(url.searchParams.get("limit")),
            before: url.searchParams.get("before") ?? undefined,
          }),
        });
      }
      const m = url.pathname.match(/^\/sessions\/([0-9a-f-]{36})\/messages$/);
      if (m) {
        return send(200, {
          messages: sessionMessages(db, m[1], {
            after_id: num(url.searchParams.get("after_id")),
            limit: num(url.searchParams.get("limit")),
          }),
        });
      }
      if (url.pathname === "/health") return send(200, { ok: true, api_version: 3, capabilities: ["models", "conversations", "antigravity", "codex_titles", "codex_message_cleanup"] });
      send(404, { error: "not_found" });
    } catch (e) {
      console.error(e);
      send(500, { error: "internal" });
    }
  });
  server.listen(port, "127.0.0.1");
  return server;
}

function num(v: string | null): number | undefined {
  const n = v === null ? NaN : Number(v);
  return Number.isFinite(n) ? n : undefined;
}

// The conversation that a voice request names (without the agent and model: validateSelection).
function talkTarget(body: any): Pick<TalkTarget, "cwd" | "session_id" | "title" | "voice"> {
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  return { cwd: body.cwd, session_id: str(body.session_id), title: str(body.title), voice: str(body.voice) };
}

// Before a session's files move or go to the Trash: a live voice conversation keeps its folder, and
// Tether's own idle Claude Code process for the session ends (it is only kept warm; the next
// message resumes the session). A process in VS Code or a terminal stays: move.ts refuses then.
async function releaseFiles(session_id: string) {
  if (talkOn(session_id)) throw new MoveError("talk_live", "A voice conversation uses this session. End it, then try again.");
  await release(session_id);
}
