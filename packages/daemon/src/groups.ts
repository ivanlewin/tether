// Sessions for the sidebar: repository → checkout (a branch of the main checkout, or a worktree)
// → session, plus the archived sessions apart. See DESIGN.md, "Grouping".
import type { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { search, SESSION_COLUMNS, type SessionSummary, type SearchResult } from "./search.ts";
import { syncCodexTitles } from "./codex-titles.ts";
import { archivedIds } from "./archive.ts";

export type Item = (SessionSummary | SearchResult) & { archived: boolean };

export type Subgroup = {
  key: string;
  // branch: a branch of the main checkout. worktree: a worktree folder. folder: not a git repo.
  kind: "branch" | "worktree" | "folder";
  name: string;
  path: string;
  branch: string | null;
  exists: boolean;
  updated_at: string | null;
  sessions: Item[];
};

export type Group = {
  repo_root: string;
  name: string;
  exists: boolean;
  updated_at: string | null;
  count: number;
  subgroups: Subgroup[];
};

// Without a query: every session, newest first, groups by latest activity. With a query: the
// matches, groups by their best hit. Archived sessions are listed apart, in the same order.
export function groups(db: DatabaseSync, q?: string): { groups: Group[]; archived: Item[] } {
  syncCodexTitles(db);
  const found: (SessionSummary | SearchResult)[] = q?.trim()
    ? search(db, q, { limit: 500 })
    : (db.prepare(`select ${SESSION_COLUMNS} from sessions s where s.message_count > 0 order by s.updated_at desc`).all() as SessionSummary[]);
  const list = oneRowPerConversation(db, found, !!q?.trim());
  const archivedSet = archivedIds(db);
  const exists = memo((p: string) => existsSync(p));
  const byRepo = new Map<string, Group>();
  const subs = new Map<string, Subgroup>();
  const archived: Item[] = [];

  for (const s of list) {
    const item: Item = { ...s, archived: archivedSet.has(s.id) };
    if (item.archived) {
      archived.push(item);
      continue;
    }
    const repo = s.repo_root ?? s.cwd ?? "?";
    let g = byRepo.get(repo);
    if (!g) byRepo.set(repo, (g = { repo_root: repo, name: "", exists: exists(repo), updated_at: s.updated_at, count: 0, subgroups: [] }));
    g.count++;
    if ((s.updated_at ?? "") > (g.updated_at ?? "")) g.updated_at = s.updated_at;

    const worktree = s.worktree ?? s.cwd ?? repo;
    const main = worktree === repo;
    const isGit = main ? s.git_branch !== null : true;
    const key = `${repo}\u0000${main ? `branch:${s.git_branch ?? ""}` : `dir:${worktree}`}`;
    let sg = subs.get(key);
    if (!sg) {
      sg = {
        key,
        kind: !isGit ? "folder" : main ? "branch" : "worktree",
        name: main ? branchLabel(s.git_branch) : basename(worktree),
        path: worktree,
        branch: s.git_branch,
        exists: exists(worktree),
        updated_at: s.updated_at,
        sessions: [],
      };
      subs.set(key, sg);
      g.subgroups.push(sg);
    }
    sg.sessions.push(item);
    if ((s.updated_at ?? "") > (sg.updated_at ?? "")) sg.updated_at = s.updated_at;
  }

  const out = [...byRepo.values()];
  nameGroups(out);
  return { groups: out, archived };
}

function branchLabel(b: string | null): string {
  if (!b) return "no branch";
  return b === "HEAD" ? "detached" : b;
}

function memo<T>(fn: (k: string) => T): (k: string) => T {
  const m = new Map<string, T>();
  return (k) => {
    if (!m.has(k)) m.set(k, fn(k));
    return m.get(k)!;
  };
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

// A conversation that changed agent is a chain of native sessions (conversation.ts): it shows as one
// row, its first session, with the time of its newest one. A search hit in a later session shows
// that first session too.
function oneRowPerConversation(db: DatabaseSync, list: (SessionSummary | SearchResult)[], searching: boolean): (SessionSummary | SearchResult)[] {
  let links: { session_id: string; source_id: string }[] = [];
  try {
    links = db.prepare("select session_id, source_id from handoffs").all() as typeof links;
  } catch {
    return list;
  }
  if (!links.length) return list;
  const source = new Map(links.map((l) => [l.session_id, l.source_id]));
  const rootOf = (id: string) => {
    const seen = new Set<string>();
    while (source.has(id) && !seen.has(id)) {
      seen.add(id);
      id = source.get(id)!;
    }
    return id;
  };
  const newest = new Map<string, string>();
  for (const s of list) {
    const r = rootOf(s.id);
    if ((s.updated_at ?? "") > (newest.get(r) ?? "")) newest.set(r, s.updated_at ?? "");
  }
  const out: (SessionSummary | SearchResult)[] = [];
  const shown = new Set<string>();
  const one = db.prepare(`select ${SESSION_COLUMNS} from sessions s where s.id = ?`);
  for (const s of list) {
    const r = rootOf(s.id);
    if (shown.has(r)) continue;
    shown.add(r);
    const row = r === s.id ? s : searching ? { ...(one.get(r) as SessionSummary | undefined), ...("hits" in s ? { hits: s.hits, hit_count: s.hit_count } : {}) } : (one.get(r) as SessionSummary | undefined);
    if (!row || !("id" in row) || !row.id) continue;
    out.push({ ...row, updated_at: newest.get(r) ?? row.updated_at } as SessionSummary);
  }
  if (!searching) out.sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? ""));
  return out;
}
