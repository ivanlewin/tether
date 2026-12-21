// The web app: Claude Code's conversations in the browser, with text and voice on top. This file
// serves the page and the conversation (read and live). See DESIGN.md, "Web app".
import { nativeBody } from "./ids.ts";
import type { DatabaseSync } from "node:sqlite";
import type { IncomingMessage, ServerResponse } from "node:http";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, isAbsolute, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { transcript, type Item } from "./transcript.ts";
import { liveProcesses, type Live } from "./live.ts";
import { SESSION_COLUMNS, type SessionSummary } from "./search.ts";
import { indexFile, CLAUDE_PROJECTS } from "./indexer.ts";
import { resolveRepos } from "./repo.ts";
import { send as sendMessage, subscribe, stateOf, interrupt, answer, heldBy, getRun, RunError } from "./runner.ts";
import { queueOf, shouldQueue, enqueue, act as queueAct, stopped, QueueError } from "./queue.ts";
import { saveAttachment, attachments, attachedPicture, AttachError, MAX_UPLOAD } from "./attach.ts";
import { imageOf } from "./transcript.ts";
import { codexFiles, codexId } from "./codex-history.ts";
import { syncCodexTitles } from "./codex-titles.ts";
import { selectionOf, validateSelection, type Agent } from "./selection.ts";
import { agyModels } from "./agy.ts";
import { mcpPanel, mcpAct, McpError } from "./mcp.ts";
import { rootOf, partsOf, conversationItems, conversationSelection, conversationState, sendInConversation, workingPart } from "./conversation.ts";
import { CodexRpc } from "./codex-rpc.ts";
import { commands, files, paths } from "./complete.ts";
import { speech, SpeechError } from "./speech.ts";
import { subagentOf } from "./subagents.ts";
import { transcribe, startMacDictation, stopMacDictation, cancelMacDictation, DictateError, MAX_AUDIO } from "./dictate.ts";

const WEB_DIR = fileURLToPath(new URL("../web/", import.meta.url));
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
};
// Items in the first answer, and in each older page.
const PAGE = 150;
// The live stream compares this many of the last items to find what changed.
const WINDOW = 400;
const POLL_MS = 500;
const PING_MS = 25_000;

type Session = SessionSummary & { path: string };

function session(db: DatabaseSync, id: string): Session | undefined {
  syncCodexTitles(db);
  const get = () => db.prepare(`select ${SESSION_COLUMNS}, s.path from sessions s where s.id = ?`).get(id) as Session | undefined;
  const s = get();
  if (s) return s;
  const codex = codexFiles().find((p) => codexId(p) === id);
  if (codex) { indexFile(db, codex); resolveRepos(db); return get(); }
  // A session that started a moment ago: the watcher has not indexed its file yet.
  for (const dir of existsSync(CLAUDE_PROJECTS) ? readdirSync(CLAUDE_PROJECTS) : []) {
    const path = join(CLAUDE_PROJECTS, dir, `${id}.jsonl`);
    if (existsSync(path)) {
      indexFile(db, path);
      resolveRepos(db);
      return get();
    }
  }
}

type Activity = { pid: number; status: string | null; entrypoint: string | null } | null;

function activity(id: string, live: Live[] = liveProcesses()): Activity {
  const p = live.find((x) => x.session_id === id) ?? heldBy(id);
  return p ? { pid: p.pid, status: p.status, entrypoint: p.entrypoint } : null;
}

// The items before `before` (an item id), at most `limit`, and whether older ones exist.
function page(items: Item[], before: string | null, limit = PAGE): { items: Item[]; more: boolean } {
  let end = items.length;
  if (before) {
    const i = items.findIndex((x) => x.id === before);
    if (i >= 0) end = i;
  }
  const start = Math.max(0, end - limit);
  return { items: items.slice(start, end), more: start > 0 };
}

// Returns true when it answered the request (or will answer it).
export function handleWeb(db: DatabaseSync, req: IncomingMessage, res: ServerResponse, url: URL): boolean {
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };
  if (req.method === "POST") {
    const action = url.pathname.match(/^\/sessions\/([0-9a-f-]{36})\/(interrupt|answer|queue)$/);
    if (url.pathname !== "/run" && url.pathname !== "/attachments" && url.pathname !== "/mcp" && url.pathname !== "/speech" && url.pathname !== "/transcribe" && !url.pathname.startsWith("/dictation/") && !action) return false;
    // The same rule as every other write: a header that a cross-site page cannot send.
    if (req.headers["x-tether"] !== "1") {
      send(403, { error: "forbidden" });
      return true;
    }
    if (url.pathname === "/mcp") {
      void (async () => {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const b = raw ? JSON.parse(raw) : {};
        if (!["claude", "codex", "agy"].includes(b.agent) || typeof b.cwd !== "string" || !isAbsolute(b.cwd)) throw new McpError("agent and cwd are required.");
        if (!["reconnect", "enable", "disable", "login", "reload"].includes(b.action)) throw new McpError("Unknown action.");
        send(200, await mcpAct(b.agent, b.cwd, typeof b.session === "string" ? b.session : undefined, b.action, typeof b.name === "string" ? b.name : undefined));
      })().catch((e) => send(e instanceof McpError ? 400 : 502, { error: "mcp", message: e instanceof Error ? e.message : String(e) }));
      return true;
    }
    // Dictation: the words of a recording, for the message box (dictate.ts).
    const dictateFailed = (e: unknown) => {
      const code = e instanceof DictateError ? e.code : "upstream";
      send(code === "bad_request" ? 400 : code === "no_key" ? 409 : code === "mic" ? 503 : 502, { error: "dictation", message: e instanceof Error ? e.message : String(e) });
    };
    if (url.pathname === "/transcribe") {
      void (async () => {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > MAX_AUDIO) throw new DictateError("bad_request", "The recording is too long.");
          chunks.push(chunk);
        }
        send(200, { text: await transcribe(Buffer.concat(chunks), String(req.headers["content-type"] ?? "audio/webm"), Number(req.headers["x-seconds"]) || undefined) });
      })().catch(dictateFailed);
      return true;
    }
    if (url.pathname === "/dictation/start") {
      req.resume();
      void startMacDictation().then(() => send(200, { ok: true }), dictateFailed);
      return true;
    }
    if (url.pathname === "/dictation/stop") {
      req.resume();
      if (url.searchParams.get("cancel") === "1") {
        cancelMacDictation();
        send(200, { ok: true });
        return true;
      }
      void stopMacDictation().then((text) => send(200, { text }), dictateFailed);
      return true;
    }
    if (url.pathname.startsWith("/dictation/")) {
      send(404, { error: "not_found" });
      return true;
    }
    if (url.pathname === "/speech") {
      // Read aloud: the audio streams to the page as OpenAI makes it.
      const ac = new AbortController();
      res.on("close", () => ac.abort());
      void (async () => {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const b = raw ? JSON.parse(raw) : {};
        const audio = await speech(b.text, b.voice, ac.signal);
        res.writeHead(200, { "content-type": "audio/mpeg", "cache-control": "no-store" });
        for await (const chunk of audio) res.write(chunk);
        res.end();
      })().catch((e) => {
        if (res.headersSent) return void res.destroy();
        if (ac.signal.aborted) return;
        const code = e instanceof SpeechError ? e.code : "upstream";
        send(code === "bad_request" ? 400 : code === "no_key" ? 409 : 502, { error: "speech", message: e instanceof Error ? e.message : String(e) });
      });
      return true;
    }
    if (url.pathname === "/attachments") {
      void upload(req, url, send).catch((e) => send(e instanceof AttachError ? 400 : 500, { error: "attachment", message: e instanceof Error ? e.message : String(e) }));
      return true;
    }
    void post(db, req, action, send).catch((e) => {
      if (e instanceof QueueError || e instanceof AttachError) send(409, { error: e instanceof QueueError ? "queue" : "attachment", message: e.message });
      else if (e instanceof RunError) send(e.code === "held" ? 409 : e.code === "bad_request" || e.code === "no_folder" ? 400 : 502, { error: e.code, message: e.message });
      else send(500, { error: "internal", message: e instanceof Error ? e.message : String(e) });
    });
    return true;
  }
  if (req.method !== "GET") return false;

  if (url.pathname === "/" || url.pathname.startsWith("/web/")) {
    const rel = url.pathname === "/" ? "index.html" : url.pathname.slice("/web/".length);
    const file = normalize(WEB_DIR + rel);
    if (!file.startsWith(WEB_DIR) || !TYPES[extname(file)] || !existsSync(file)) {
      send(404, { error: "not_found" });
      return true;
    }
    res.writeHead(200, { "content-type": TYPES[extname(file)], "cache-control": "no-store" });
    res.end(readFileSync(file));
    return true;
  }

  if (url.pathname === "/models") {
    if (url.searchParams.get("agent") === "agy") {
      agyModels().then((models) => send(200, { models })).catch((e) => send(502, { message: e instanceof Error ? e.message : String(e) }));
    } else if (url.searchParams.get("agent") !== "codex") {
      send(200, { models: [{ id: "sonnet", name: "Sonnet" }, { id: "opus", name: "Opus" }, { id: "haiku", name: "Haiku" }] });
    } else {
      const cwd = url.searchParams.get("cwd");
      const modelCwd = cwd && isAbsolute(cwd) && existsSync(cwd) && statSync(cwd).isDirectory() ? cwd : WEB_DIR;
      const rpc = new CodexRpc(modelCwd);
      void (async () => {
        try {
          await rpc.initialize();
          const models = [];
          let cursor: string | null = null;
          do {
            const r = await rpc.request("model/list", { cursor });
            models.push(...r.data.map((m: any) => ({ id: m.model, name: m.displayName })));
            cursor = r.nextCursor ?? null;
          } while (cursor);
          send(200, { models });
        } catch (e) { send(502, { message: e instanceof Error ? e.message : String(e) }); }
        finally { rpc.close(); }
      })();
    }
    return true;
  }

  // Tether's /mcp panel (mcp.ts).
  if (url.pathname === "/mcp") {
    const agent = url.searchParams.get("agent") ?? "claude";
    const cwd = url.searchParams.get("cwd") ?? "";
    if (!["claude", "codex", "agy"].includes(agent) || !isAbsolute(cwd)) {
      send(400, { error: "bad_request" });
      return true;
    }
    mcpPanel(agent as Agent, cwd, url.searchParams.get("session") ?? undefined)
      .then((p) => send(200, p))
      .catch((e) => send(502, { error: "mcp", message: e instanceof Error ? e.message : String(e) }));
    return true;
  }

  // Completion for the composer (complete.ts).
  if (url.pathname.startsWith("/complete/")) {
    const cwd = url.searchParams.get("cwd") ?? "";
    if (!cwd || !isAbsolute(cwd)) {
      send(400, { error: "bad_request" });
      return true;
    }
    const what = url.pathname.slice("/complete/".length);
    if (what === "commands")
      commands(cwd, url.searchParams.get("session") ?? undefined, (["claude", "codex", "agy"].includes(url.searchParams.get("agent") ?? "") ? url.searchParams.get("agent") : "claude") as Agent)
        .then((list) => send(200, { commands: list }))
        .catch((e) => send(502, { error: "commands", message: e instanceof Error ? e.message : String(e) }));
    else if (what === "files") send(200, { files: files(cwd, url.searchParams.get("q") ?? "") });
    else if (what === "path") send(200, { entries: paths(cwd, url.searchParams.get("p") ?? "") });
    else send(404, { error: "not_found" });
    return true;
  }

  if (url.pathname === "/live") {
    send(200, { live: liveProcesses().map((p) => ({ session_id: p.session_id, status: p.status, entrypoint: p.entrypoint })) });
    return true;
  }

  // An attached picture of a draft (the page shows it again after a reload).
  const ap = url.pathname.match(/^\/attachments\/([0-9a-f-]{36})$/);
  if (ap) {
    const img = attachedPicture(ap[1]);
    if (!img) send(404, { error: "not_found" });
    else {
      res.writeHead(200, { "content-type": img.mime, "cache-control": "private, max-age=86400", "x-content-type-options": "nosniff" });
      res.end(img.data);
    }
    return true;
  }

  // A picture in a message of the session (the transcript only counts them).
  const im = url.pathname.match(/^\/sessions\/([0-9a-f-]{36})\/image\/([0-9a-f-]{36})\/(\d+)$/);
  if (im) {
    const s = session(db, im[1]);
    const img = s && existsSync(s.path) ? imageOf(s.path, im[2], Number(im[3])) : null;
    if (!img) send(404, { error: "not_found" });
    else {
      res.writeHead(200, { "content-type": img.mime, "cache-control": "private, max-age=86400", "x-content-type-options": "nosniff" });
      res.end(img.data);
    }
    return true;
  }

  // The steps of a subagent that an Agent call of the session started (subagents.ts).
  const sa = url.pathname.match(/^\/sessions\/([0-9a-f-]{36})\/subagent\/([A-Za-z0-9_-]{1,100})$/);
  if (sa) {
    const s = session(db, sa[1]);
    const sub = s && existsSync(s.path) ? subagentOf(s.path, sa[2]) : null;
    if (!sub) send(404, { error: "not_found" });
    else send(200, sub);
    return true;
  }

  const m = url.pathname.match(/^\/sessions\/([0-9a-f-]{36})\/(transcript|live)$/);
  if (!m) return false;
  const s = session(db, m[1]);
  if ((!s || !existsSync(s.path)) && getRun(m[1])) {
    // Native sessions may receive an id before their first rollout is flushed to disk.
    void (async () => {
      const deadline = Date.now() + 15_000;
      let pending = s;
      while ((!pending || !existsSync(pending.path)) && Date.now() < deadline && !res.destroyed) {
        await new Promise((r) => setTimeout(r, 100));
        pending = session(db, m[1]);
      }
      if (res.destroyed) return;
      if (!pending || !existsSync(pending.path)) return send(503, { message: "The agent has not saved its session yet. Open it again in a moment." });
      if (m[2] === "live") live(db, pending, req, res);
      else send(200, { session: { ...pending, ...selectionOf(pending.id) }, activity: activity(pending.id), ...page(transcript(pending.path), url.searchParams.get("before")) });
    })().catch((e) => send(500, { message: String(e) }));
    return true;
  }
  if (!s || !existsSync(s.path)) {
    send(404, { error: "not_found" });
    return true;
  }
  // A session that continued another one with a different agent opens as that conversation.
  const root = rootOf(s.id);
  const rs = root === s.id ? s : session(db, root) ?? s;
  if (m[2] === "transcript") {
    const limit = Number(url.searchParams.get("limit")) || PAGE;
    send(200, { session: { ...rs, ...conversationSelection(rs.id) }, activity: conversationActivity(rs.id), ...page(conversationItems(rs.id) as Item[], url.searchParams.get("before"), limit) });
    return true;
  }
  live(db, rs, req, res);
  return true;
}

async function post(db: DatabaseSync, req: IncomingMessage, action: RegExpMatchArray | null, send: (status: number, body: unknown) => void) {
  let body: any = {};
  try {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    body = nativeBody(raw ? JSON.parse(raw) : {});
  } catch {
    throw new RunError("bad_request", "The body is not JSON.");
  }
  let selection;
  try { selection = validateSelection(body); } catch (e) { throw new RunError("bad_request", (e as Error).message); }
  if (!action) {
    if (typeof body.cwd !== "string" || typeof body.text !== "string") throw new RunError("bad_request", "cwd and text are required.");
    const files = attachments(body.attachments);
    // The conversation (its root session): the picker's agent gets the message (conversation.ts).
    const cid = typeof body.session_id === "string" ? rootOf(body.session_id) : undefined;
    // An agent of the conversation is at work (here, in VS Code or in a terminal): the message waits its turn.
    if (cid && shouldQueue(cid)) return send(200, { session_id: cid, queued: enqueue(cid, body.cwd, body.text, files, selection) });
    const target = await sendInConversation({ cwd: body.cwd, session_id: cid, text: body.text, attachments: files, ...selection });
    return send(200, { session_id: cid ?? target, target });
  }
  const [, sid, what] = action;
  const id = rootOf(sid);
  if (what === "interrupt") {
    stopped(id);
    return send(200, { ok: await interrupt(workingPart(id) ?? sid) });
  }
  if (what === "queue") {
    const done = await queueAct(id, String(body.op), { ...body, attachments: body.op === "restore" ? attachments(body.attachments?.map((x: any) => x?.id)) : undefined });
    return send(200, { ...queueOf(id), ...(done?.steered ? { steered: done.steered } : {}) });
  }
  const answers = body.answers && typeof body.answers === "object" ? (body.answers as Record<string, string>) : undefined;
  const askId = String(body.ask_id);
  send(200, { ok: answer(workingPart(id, askId) ?? sid, askId, body.allow === true, typeof body.text === "string" ? body.text : undefined, answers) });
}

// One attachment, as the raw body. Its name comes in x-name (URI-encoded), its type in content-type.
async function upload(req: IncomingMessage, url: URL, send: (status: number, body: unknown) => void) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_UPLOAD) throw new AttachError("The file is larger than 50 MB.");
    chunks.push(chunk);
  }
  let name = "file";
  try {
    name = decodeURIComponent(String(req.headers["x-name"] ?? "file"));
  } catch {}
  send(200, saveAttachment(name, String(req.headers["content-type"] ?? "").split(";")[0].trim(), Buffer.concat(chunks)));
}

// Server-sent events for one open session: "reset" (the last page), then "items" (new or changed
// items, and the ids that left the branch), "activity" (the Claude Code process that holds it),
// "run" (the daemon's own run of it: busy, open questions; null when it has none), "queue" (the
// messages that wait, queue.ts), "error".
function live(db: DatabaseSync, s: Session, req: IncomingMessage, res: ServerResponse) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
  const emit = (type: string, data: unknown) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  // `s` is the conversation's root session; its items come from all its sessions (conversation.ts).
  const summary = () => ({ ...s, ...conversationSelection(s.id) });
  let lastSummary = "";
  // The summary (title, folder, the agent that spoke last) only when it changed: the page loads the
  // session list again on each one.
  const emitSummary = () => {
    const now = JSON.stringify(summary());
    if (now !== lastSummary) {
      lastSummary = now;
      emit("session", JSON.parse(now));
    }
  };

  let sent = new Map<string, string>();
  let lastAct = "";
  let lastQueue = "";
  let lastSizes = "";
  let lastRun = "";
  const remember = (items: Item[]) => {
    sent = new Map(items.slice(-WINDOW).map((x) => [x.id, JSON.stringify(x)]));
  };
  const items = () => conversationItems(s.id) as Item[];

  try {
    const all = items();
    remember(all);
    emit("reset", { session: summary(), ...page(all, null) });
    lastSummary = JSON.stringify(summary());
  } catch (e) {
    emit("error", { message: String(e) });
  }

  // The runs of all sessions of the conversation; a session that joins (another agent) is added.
  const stops = new Map<string, () => void>();
  const emitRun = () => {
    const st = JSON.stringify(conversationState(s.id));
    if (st !== lastRun) {
      lastRun = st;
      emit("run", JSON.parse(st));
    }
  };
  const follow = () => {
    for (const p of partsOf(s.id)) {
      if (stops.has(p.id)) continue;
      stops.set(p.id, subscribe(p.id, (e) => {
        if (e.type === "error") emit("error", { message: e.message });
        if (["busy", "idle", "ask", "asked", "done", "error", "started", "closed"].includes(e.type)) emitRun();
        // The agent writes its file as it goes; read it now, not at the next poll.
        if (e.type === "text" || e.type === "tool" || e.type === "done") setTimeout(poll, 50);
      }));
    }
  };

  const poll = () => {
    try {
      const q = JSON.stringify(queueOf(s.id));
      if (q !== lastQueue) {
        lastQueue = q;
        emit("queue", JSON.parse(q));
      }
      const act = JSON.stringify(conversationActivity(s.id));
      if (act !== lastAct) {
        lastAct = act;
        emit("activity", JSON.parse(act));
      }
      follow();
      emitRun();
      const parts = partsOf(s.id);
      const sizes = parts.map((p) => p.id + ":" + statSync(p.path).size).join(",");
      if (sizes === lastSizes) return;
      lastSizes = sizes;
      // The index learns the title and the folder of a new session after its first records.
      for (const p of parts) indexFile(db, p.path);
      resolveRepos(db);
      const fresh = session(db, s.id);
      if (fresh) s = fresh;
      const all = items();
      const tail = all.slice(-WINDOW);
      const changed: Item[] = [];
      for (const x of tail) if (sent.get(x.id) !== JSON.stringify(x)) changed.push(x);
      // An item that is not there now: a rewind, a fork, or an item that moved in time order.
      const ids = new Set(all.map((x) => x.id));
      const order = tail.map((x) => x.id).filter((id) => sent.has(id));
      const before = [...sent.keys()].filter((id) => ids.has(id));
      if ([...sent.keys()].some((id) => !ids.has(id)) || order.join() !== before.slice(-order.length).join()) {
        remember(all);
        emit("reset", { session: summary(), ...page(all, null) });
      } else if (changed.length) {
        remember(all);
        emit("items", { items: changed });
      }
      // The title, or the agent that spoke last (the picker follows it), can change.
      emitSummary();
    } catch {
      // A file can be replaced while it is read; the next poll reads it again.
    }
  };
  follow();
  emitRun();

  const timer = setInterval(poll, POLL_MS);
  const ping = setInterval(() => res.write(": ping\n\n"), PING_MS);
  poll();
  req.on("close", () => {
    clearInterval(timer);
    clearInterval(ping);
    for (const stop of stops.values()) stop();
  });
}

// The Claude Code or Codex process that holds a session of the conversation.
function conversationActivity(id: string): Activity {
  const live = liveProcesses();
  for (const p of partsOf(id)) {
    const a = activity(p.id, live);
    if (a) return a;
  }
  return null;
}
