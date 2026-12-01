// Local HTTP API and file watcher. Binds 127.0.0.1 only until phase 2 adds auth.
import type { DatabaseSync } from "node:sqlite";
import { createServer, type IncomingMessage } from "node:http";
import { readFileSync, watch } from "node:fs";
import { join } from "node:path";
import { indexAll, indexFile, CLAUDE_PROJECTS } from "./indexer.ts";
import { search, listSessions, sessionMessages } from "./search.ts";
import { groups } from "./groups.ts";
import { resolveRepos, resolvePath } from "./repo.ts";
import { moveSession, renameSession, trashSession, MoveError } from "./move.ts";
import { setArchived } from "./archive.ts";
import { getUsage } from "./usage.ts";
import { Talk, getTalk, targets } from "./talk.ts";
import { LiveError } from "./gptlive.ts";
import { handleWeb } from "./web.ts";

const VOICE_PAGE = new URL("../voice/index.html", import.meta.url);

export const DEFAULT_PORT = 7433;

const DEBOUNCE_MS = 400;
// FSEvents can drop events; a periodic pass catches what the watcher missed.
const RESCAN_MS = 5 * 60 * 1000;
// Browsers cannot send a custom header cross-origin without a CORS preflight, which this server
// never answers, so a web page cannot make the daemon write.
const WRITE_HEADER = "x-tether";

export function startWatcher(db: DatabaseSync, root = CLAUDE_PROJECTS, onChange?: (session_id: string) => void) {
  const pending = new Map<string, NodeJS.Timeout>();
  const w = watch(root, { recursive: true }, (_event, rel) => {
    if (!rel || !rel.endsWith(".jsonl") || rel.includes("/subagents/")) return;
    const path = join(root, rel);
    clearTimeout(pending.get(path));
    pending.set(
      path,
      setTimeout(() => {
        pending.delete(path);
        try {
          const added = indexFile(db, path);
          if (added !== null) resolveRepos(db);
          if (added) onChange?.(rel.split("/").pop()!.replace(/\.jsonl$/, ""));
        } catch (e) {
          console.error(`index failed: ${path}`, e);
        }
      }, DEBOUNCE_MS),
    );
  });
  const timer = setInterval(() => indexAll(db, root), RESCAN_MS);
  return () => {
    w.close();
    clearInterval(timer);
  };
}

async function readJson(req: IncomingMessage): Promise<any> {
  let body = "";
  for await (const chunk of req) body += chunk;
  return body ? JSON.parse(body) : {};
}

export function startServer(db: DatabaseSync, port = DEFAULT_PORT) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    // A web page that rebinds its own host name to 127.0.0.1 would pass the browser's same-origin
    // checks, but it still sends its own name in Host.
    const allowed = [`127.0.0.1:${port}`, `localhost:${port}`];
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
            return send(200, await moveSession(db, action[1], body.cwd));
          }
          if (action?.[2] === "trash") return send(200, trashSession(db, action[1]));
          if (action?.[2] === "rename") {
            if (typeof body.title !== "string") return send(400, { error: "bad_request", message: "title is required." });
            return send(200, renameSession(db, action[1], body.title));
          }
        } catch (e) {
          if (e instanceof MoveError) return send(409, { error: e.code, message: e.message });
          throw e;
        }
        if (url.pathname === "/talk") {
          if (typeof body.sdp !== "string" || typeof body.cwd !== "string") return send(400, { error: "bad_request", message: "sdp and cwd are required." });
          try {
            const talk = new Talk({ cwd: body.cwd, resume: typeof body.resume === "string" ? body.resume : undefined, title: body.title });
            return send(200, await talk.start(body.sdp));
          } catch (e) {
            const code = e instanceof LiveError ? e.code : "talk_failed";
            return send(code === "no_key" ? 409 : 502, { error: code, message: e instanceof Error ? e.message : String(e) });
          }
        }
        const t = url.pathname.match(/^\/talk\/([0-9a-f-]{36})\/(answer|interrupt|close)$/);
        if (t) {
          const talk = getTalk(t[1]);
          if (!talk) return send(404, { error: "not_found" });
          if (t[2] === "answer") return send(200, { ok: talk.answer(String(body.ask_id), body.allow === true) });
          if (t[2] === "interrupt") await talk.interrupt();
          else talk.end("The person ended the conversation.");
          return send(200, { ok: true });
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
      if (url.pathname === "/voice") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        return res.end(readFileSync(VOICE_PAGE));
      }
      if (url.pathname === "/talk/targets") return send(200, targets(db));
      const ev = url.pathname.match(/^\/talk\/([0-9a-f-]{36})\/events$/);
      if (ev) {
        const talk = getTalk(ev[1]);
        if (!talk) return send(404, { error: "not_found" });
        return talk.subscribe(res, Number(req.headers["last-event-id"] ?? 0) || 0);
      }
      if (url.pathname === "/usage") {
        return send(200, { providers: await getUsage(url.searchParams.get("refresh") === "1") });
      }
      if (url.pathname === "/groups") {
        return send(200, groups(db, url.searchParams.get("q") ?? undefined));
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
      if (url.pathname === "/health") return send(200, { ok: true });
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
