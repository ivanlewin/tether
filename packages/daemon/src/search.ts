// Full-text search over the index, with hits grouped by session.
import type { DatabaseSync } from "node:sqlite";

export type SessionSummary = {
  id: string;
  agent: string;
  title: string;
  cwd: string | null;
  repo_root: string | null;
  git_branch: string | null;
  entrypoint: string | null;
  started_at: string | null;
  updated_at: string | null;
  message_count: number;
};

export type SearchHit = { uuid: string | null; ts: string | null; role: string; kind: string; snippet: string };

export type SearchResult = SessionSummary & { hit_count: number; hits: SearchHit[] };

export type SearchOptions = { limit?: number; hits_per_session?: number; include_tools?: boolean; cwd_prefix?: string };

const MAX_ROWS = 2000;

// Every word must match; the last word also matches as a prefix ("migra" finds "migration").
// Quotes keep the person's text out of FTS5 query syntax.
export function toFtsQuery(input: string): string | null {
  const words = input.match(/[\p{L}\p{N}_]+/gu);
  if (!words?.length) return null;
  return words.map((w, i) => `"${w}"${i === words.length - 1 ? "*" : ""}`).join(" ");
}

const SESSION_COLUMNS = `s.id, s.agent, coalesce(s.custom_title, s.ai_title, s.first_prompt, s.id) as title,
  s.cwd, s.repo_root, s.git_branch, s.entrypoint, s.started_at, s.updated_at, s.message_count`;

export function search(db: DatabaseSync, input: string, opts: SearchOptions = {}): SearchResult[] {
  const q = toFtsQuery(input);
  if (!q) return [];
  const limit = opts.limit ?? 30;
  const per = opts.hits_per_session ?? 3;
  const rows = db
    .prepare(
      `select m.session_id, m.uuid, m.ts, m.role, m.kind,
              snippet(messages_fts, 0, '«', '»', '…', 16) as snippet,
              bm25(messages_fts) as rank
         from messages_fts
         join messages m on m.id = messages_fts.rowid
        where messages_fts match ? ${opts.include_tools === false ? "and m.kind != 'tool'" : ""}
        order by rank
        limit ${MAX_ROWS}`,
    )
    .all(q) as (SearchHit & { session_id: string; rank: number })[];

  const groups = new Map<string, { best: number; hits: SearchHit[]; count: number }>();
  for (const r of rows) {
    let g = groups.get(r.session_id);
    if (!g) groups.set(r.session_id, (g = { best: r.rank, hits: [], count: 0 }));
    g.count++;
    if (g.hits.length < per) g.hits.push({ uuid: r.uuid, ts: r.ts, role: r.role, kind: r.kind, snippet: r.snippet });
  }

  const getSession = db.prepare(`select ${SESSION_COLUMNS} from sessions s where s.id = ?`);
  const out: SearchResult[] = [];
  for (const [id, g] of [...groups].sort((a, b) => a[1].best - b[1].best)) {
    const s = getSession.get(id) as SessionSummary | undefined;
    if (!s) continue;
    if (opts.cwd_prefix && !s.cwd?.startsWith(opts.cwd_prefix)) continue;
    out.push({ ...s, hit_count: g.count, hits: g.hits });
    if (out.length >= limit) break;
  }
  return out;
}

export type Group = {
  repo_root: string;
  name: string;
  updated_at: string | null;
  sessions: (SessionSummary | SearchResult)[];
};

// Sessions grouped by repository. Without a query: every session, newest first, groups by
// latest activity. With a query: the matches, groups by their best hit.
export function groups(db: DatabaseSync, q?: string): Group[] {
  const list: (SessionSummary | SearchResult)[] = q?.trim()
    ? search(db, q, { limit: 500 })
    : (db.prepare(`select ${SESSION_COLUMNS} from sessions s where s.message_count > 0 order by s.updated_at desc`).all() as SessionSummary[]);
  const byRepo = new Map<string, Group>();
  for (const s of list) {
    const key = s.repo_root ?? s.cwd ?? "?";
    let g = byRepo.get(key);
    if (!g) byRepo.set(key, (g = { repo_root: key, name: "", updated_at: s.updated_at, sessions: [] }));
    g.sessions.push(s);
    if ((s.updated_at ?? "") > (g.updated_at ?? "")) g.updated_at = s.updated_at;
  }
  const out = [...byRepo.values()];
  nameGroups(out);
  return out;
}

// The folder name, or parent/name where two groups would share one.
function nameGroups(gs: Group[]) {
  const home = process.env.HOME ?? "";
  const base = (p: string) => p.split("/").filter(Boolean).pop() ?? p;
  const counts = new Map<string, number>();
  for (const g of gs) counts.set(base(g.repo_root), (counts.get(base(g.repo_root)) ?? 0) + 1);
  for (const g of gs) {
    if (g.repo_root === home) g.name = "~";
    else if (counts.get(base(g.repo_root))! > 1) g.name = g.repo_root.split("/").slice(-2).join("/");
    else g.name = base(g.repo_root);
  }
}

export function listSessions(db: DatabaseSync, opts: { limit?: number; before?: string } = {}): SessionSummary[] {
  return db
    .prepare(
      `select ${SESSION_COLUMNS} from sessions s
        where s.message_count > 0 and (? is null or s.updated_at < ?)
        order by s.updated_at desc limit ?`,
    )
    .all(opts.before ?? null, opts.before ?? null, opts.limit ?? 50) as SessionSummary[];
}

export function sessionMessages(db: DatabaseSync, id: string, opts: { after_id?: number; limit?: number } = {}) {
  return db
    .prepare(
      `select id, uuid, ts, role, kind, text from messages
        where session_id = ? and id > ? order by id limit ?`,
    )
    .all(id, opts.after_id ?? 0, opts.limit ?? 500);
}
