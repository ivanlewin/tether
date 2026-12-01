// The web app: Claude Code's conversations in the browser, with text and voice on top. This file
// serves the page and the conversation (read and live). See DESIGN.md, "Web app".
import type { DatabaseSync } from "node:sqlite";
import type { IncomingMessage, ServerResponse } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { transcript, type Item } from "./transcript.ts";
import { liveProcesses, type Live } from "./live.ts";
import { SESSION_COLUMNS, type SessionSummary } from "./search.ts";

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
  return db.prepare(`select ${SESSION_COLUMNS}, s.path from sessions s where s.id = ?`).get(id) as Session | undefined;
}

type Activity = { pid: number; status: string | null; entrypoint: string | null } | null;

function activity(id: string, live: Live[] = liveProcesses()): Activity {
  const p = live.find((x) => x.session_id === id);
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

// Returns true when it answered the request.
export function handleWeb(db: DatabaseSync, req: IncomingMessage, res: ServerResponse, url: URL): boolean {
  if (req.method !== "GET") return false;
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };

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

  if (url.pathname === "/live") {
    send(200, { live: liveProcesses().map((p) => ({ session_id: p.session_id, status: p.status, entrypoint: p.entrypoint })) });
    return true;
  }

  const m = url.pathname.match(/^\/sessions\/([0-9a-f-]{36})\/(transcript|live)$/);
  if (!m) return false;
  const s = session(db, m[1]);
  if (!s || !existsSync(s.path)) {
    send(404, { error: "not_found" });
    return true;
  }
  if (m[2] === "transcript") {
    const limit = Number(url.searchParams.get("limit")) || PAGE;
    send(200, { session: s, activity: activity(s.id), ...page(transcript(s.path), url.searchParams.get("before"), limit) });
    return true;
  }
  live(s, req, res);
  return true;
}

// Server-sent events for one open session: "reset" (the last page), then "items" (new or changed
// items, and the ids that left the branch), "activity" (the Claude Code process that holds it).
function live(s: Session, req: IncomingMessage, res: ServerResponse) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
  const emit = (type: string, data: unknown) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);

  let sent = new Map<string, string>();
  let lastAct = "";
  let lastSize = -1;
  const remember = (items: Item[]) => {
    sent = new Map(items.slice(-WINDOW).map((x) => [x.id, JSON.stringify(x)]));
  };

  try {
    const all = transcript(s.path);
    remember(all);
    emit("reset", { session: s, ...page(all, null) });
  } catch (e) {
    emit("error", { message: String(e) });
  }

  const poll = () => {
    try {
      const act = JSON.stringify(activity(s.id));
      if (act !== lastAct) {
        lastAct = act;
        emit("activity", JSON.parse(act));
      }
      const size = statSync(s.path).size;
      if (size === lastSize) return;
      lastSize = size;
      const all = transcript(s.path);
      const tail = all.slice(-WINDOW);
      const changed: Item[] = [];
      for (const x of tail) if (sent.get(x.id) !== JSON.stringify(x)) changed.push(x);
      // An item that is not on the branch now: a rewind or a fork. The page starts again.
      const ids = new Set(all.map((x) => x.id));
      if ([...sent.keys()].some((id) => !ids.has(id))) {
        remember(all);
        emit("reset", { session: s, ...page(all, null) });
      } else if (changed.length) {
        remember(all);
        emit("items", { items: changed });
      }
    } catch {
      // The file can be replaced while it is read; the next poll reads it again.
    }
  };
  const timer = setInterval(poll, POLL_MS);
  const ping = setInterval(() => res.write(": ping\n\n"), PING_MS);
  poll();
  req.on("close", () => {
    clearInterval(timer);
    clearInterval(ping);
  });
}
