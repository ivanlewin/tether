// Pull requests of the checkouts in the session list (DESIGN.md, "Pull requests"): a status chip,
// auto-archive when the pull request is merged or closed, and merge when ready. The daemon asks
// GitHub with the person's own `gh` login; it never stores a GitHub token.
import type { DatabaseSync } from "node:sqlite";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { archivedIds, setArchived } from "./archive.ts";
import { busy, queueOf } from "./queue.ts";

// Long-lived branches: a pull request from one of them (staging → main) is a release, and its
// sessions are not done when it merges.
const LONG_LIVED = new Set(["main", "master", "staging", "develop", "dev", "HEAD"]);
const POLL_MS = 2 * 60_000;
// While a pull request waits to merge, the daemon looks more often.
const POLL_WAITING_MS = 30_000;
const REPO_INFO_MS = 60 * 60_000;
// Sessions with activity in this window (or a wait for a merge) have their pull requests looked up.
const ACTIVE_DAYS = 14;
// After the merge, Claude often writes its summary: the sessions stay until they have been quiet
// for this long.
const ARCHIVE_QUIET_MS = 3 * 60_000;
// A pull request with no check at all merges when it has had none for this long.
const NO_CHECKS_MS = 5 * 60_000;
const PR_FIELDS = "number,title,url,state,isDraft,isCrossRepository,headRefName,baseRefName,headRefOid,createdAt,mergedAt,closedAt,mergeable,reviewDecision,statusCheckRollup";

export type Checks = "none" | "pending" | "passing" | "failing";

type CheckItem = { __typename?: string; name?: string; context?: string; status?: string; conclusion?: string | null; state?: string };
export type GhPr = {
  number: number;
  title: string;
  url: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  isDraft: boolean;
  isCrossRepository: boolean;
  headRefName: string;
  baseRefName: string;
  headRefOid: string;
  createdAt: string;
  mergedAt: string | null;
  closedAt: string | null;
  mergeable: string;
  reviewDecision: string;
  statusCheckRollup: CheckItem[] | null;
};

// What the page shows on a checkout.
export type PrView = {
  repo_root: string;
  number: number;
  title: string;
  url: string;
  state: "open" | "draft" | "merged" | "closed";
  head: string;
  base: string;
  checks: Checks;
  failing: string[];
  merge_when_ready: boolean;
  auto_archive: boolean;
  // false: the head is a long-lived branch (a release), so auto-archive does not apply.
  auto_archive_allowed: boolean;
  release: boolean;
  // Why a merge waits, the error of the last try, or what Tether did.
  note: string | null;
};

type Options = { merge_when_ready: number; auto_archive: number | null; archived_at: string | null; merged_at: string | null; note: string | null; failed_head: string | null };
type RepoInfo = { at: number; github: boolean; default_branch: string | null; method: string };
type RepoPrs = { at: number; byHead: Map<string, GhPr>; error: string | null };

let db: DatabaseSync | null = null;
const info = new Map<string, RepoInfo>();
const prs = new Map<string, RepoPrs>();
const noChecksSince = new Map<string, number>(); // repo\0number\0head → first time seen with no check
let timer: NodeJS.Timeout | null = null;
let polling: Promise<void> | null = null;

// Kept outside the schema rebuild in db.ts, as the archive is.
export function ensurePrTables(d: DatabaseSync) {
  d.exec(`create table if not exists pr_options (
      repo_root text not null,
      number integer not null,
      merge_when_ready integer not null default 0,
      auto_archive integer,
      archived_at text,
      merged_at text,
      note text,
      failed_head text,
      primary key (repo_root, number)
    );
    create table if not exists pr_settings (key text primary key, value text not null);`);
  // Auto-archive acts only on pull requests that close after this: turning the feature on does not
  // archive every old merged branch at once.
  d.prepare("insert or ignore into pr_settings(key, value) values ('watch_since', ?)").run(new Date().toISOString());
}

function watchSince(): string {
  return (db!.prepare("select value from pr_settings where key = 'watch_since'").get() as { value: string } | undefined)?.value ?? new Date().toISOString();
}

function optionsOf(repo: string, n: number): Options {
  return (db!.prepare("select merge_when_ready, auto_archive, archived_at, merged_at, note, failed_head from pr_options where repo_root = ? and number = ?").get(repo, n) as Options | undefined) ?? { merge_when_ready: 0, auto_archive: null, archived_at: null, merged_at: null, note: null, failed_head: null };
}

function saveOptions(repo: string, n: number, o: Partial<Options>) {
  const cur = optionsOf(repo, n);
  const v = { ...cur, ...o };
  db!.prepare(
    `insert into pr_options(repo_root, number, merge_when_ready, auto_archive, archived_at, merged_at, note, failed_head) values (?, ?, ?, ?, ?, ?, ?, ?)
     on conflict(repo_root, number) do update set merge_when_ready = excluded.merge_when_ready, auto_archive = excluded.auto_archive,
       archived_at = excluded.archived_at, merged_at = excluded.merged_at, note = excluded.note, failed_head = excluded.failed_head`,
  ).run(repo, n, v.merge_when_ready, v.auto_archive, v.archived_at, v.merged_at, v.note, v.failed_head);
}

function run(cmd: string, args: string[], cwd: string, timeout = 30_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, timeout, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" } }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message).toString().trim().split("\n")[0] || "failed"));
      else resolve(stdout.toString());
    });
  });
}

// --- decisions (pure, tested) ---------------------------------------------------------------------

// The pull request of a branch: the open one, else the newest. Pull requests from forks are not
// this checkout's.
export function pickPrs(list: GhPr[]): Map<string, GhPr> {
  const out = new Map<string, GhPr>();
  for (const p of list) {
    if (p.isCrossRepository) continue;
    const cur = out.get(p.headRefName);
    if (!cur || (p.state === "OPEN") > (cur.state === "OPEN") || ((p.state === "OPEN") === (cur.state === "OPEN") && p.number > cur.number)) out.set(p.headRefName, p);
  }
  return out;
}

const GOOD = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
export function checksOf(rollup: CheckItem[] | null): { checks: Checks; failing: string[] } {
  const items = rollup ?? [];
  if (!items.length) return { checks: "none", failing: [] };
  const failing: string[] = [];
  let pending = false;
  for (const c of items) {
    const name = c.name ?? c.context ?? "check";
    if (c.__typename === "StatusContext" || (c.state && !c.status)) {
      if (c.state === "PENDING" || c.state === "EXPECTED") pending = true;
      else if (c.state !== "SUCCESS") failing.push(name);
    } else if (c.status !== "COMPLETED") pending = true;
    else if (!GOOD.has(c.conclusion ?? "")) failing.push(name);
  }
  return { checks: failing.length ? "failing" : pending ? "pending" : "passing", failing };
}

// Why a pull request cannot merge now, or null when it can. `busy`: Claude Code works on a session
// of the branch; `unpushed`: the checkout has commits that GitHub does not have.
export function mergeBlock(p: GhPr, o: { busy: boolean; unpushed: boolean; noChecksFor: number }): string | null {
  if (p.state !== "OPEN") return "The pull request is not open.";
  if (p.isDraft) return "Waits: the pull request is a draft.";
  if (o.busy) return "Waits: Claude Code works on this branch.";
  if (o.unpushed) return "Waits: the checkout has commits that are not pushed.";
  const { checks, failing } = checksOf(p.statusCheckRollup);
  if (checks === "failing") return `Waits: ${failing.length === 1 ? "a check failed" : `${failing.length} checks failed`} (${failing.slice(0, 3).join(", ")}). A new push starts them again.`;
  if (checks === "pending") return "Waits for the checks.";
  if (checks === "none" && o.noChecksFor < NO_CHECKS_MS) return "Waits for the checks to start.";
  if (p.mergeable === "CONFLICTING") return "Waits: the pull request has conflicts.";
  if (p.mergeable !== "MERGEABLE") return "Waits: GitHub has not checked if it can merge.";
  if (p.reviewDecision === "CHANGES_REQUESTED") return "Waits: a reviewer asked for changes.";
  if (p.reviewDecision === "REVIEW_REQUIRED") return "Waits for a required review.";
  return null;
}

// The sessions to archive for a closed pull request, or "wait" while one of them is still in use.
// Only sessions that started before the pull request closed: a later session on the same branch is
// new work.
export function toArchive(
  sessions: { id: string; started_at: string | null; updated_at: string | null; busy: boolean }[],
  closedAt: string,
  now: number,
): string[] | "wait" {
  const mine = sessions.filter((s) => (s.started_at ?? "") <= closedAt);
  if (mine.some((s) => s.busy || now - Date.parse(s.updated_at ?? "") < ARCHIVE_QUIET_MS)) return "wait";
  return mine.map((s) => s.id);
}

// --- polling ---------------------------------------------------------------------------------------

async function repoInfo(repo: string): Promise<RepoInfo> {
  const cur = info.get(repo);
  if (cur && Date.now() - cur.at < REPO_INFO_MS) return cur;
  let github = false;
  try {
    github = /github\.com[:/]/.test(await run("git", ["-C", repo, "remote", "get-url", "origin"], repo, 5_000));
  } catch {}
  let out: RepoInfo = { at: Date.now(), github, default_branch: null, method: "squash" };
  if (github) {
    try {
      const j = JSON.parse(await run("gh", ["repo", "view", "--json", "defaultBranchRef,viewerDefaultMergeMethod"], repo));
      out = { ...out, default_branch: j.defaultBranchRef?.name ?? null, method: String(j.viewerDefaultMergeMethod || "SQUASH").toLowerCase() };
    } catch (e) {
      // gh missing or not logged in: try again at the next hour.
      out.github = false;
      console.error(`pull requests: ${repo}: ${e instanceof Error ? e.message : e}`);
    }
  }
  info.set(repo, out);
  return out;
}

// The repositories of the checkouts that the list shows.
function watchedRepos(): Set<string> {
  const since = new Date(Date.now() - ACTIVE_DAYS * 86_400_000).toISOString();
  const archived = archivedIds(db!);
  const out = new Set<string>();
  const rows = db!
    .prepare("select id, repo_root from sessions where repo_root is not null and git_branch is not null and git_branch != 'HEAD' and updated_at >= ?")
    .all(since) as { id: string; repo_root: string }[];
  for (const r of rows) if (!archived.has(r.id)) out.add(r.repo_root);
  for (const r of db!.prepare("select distinct repo_root from pr_options where merge_when_ready = 1").all() as { repo_root: string }[]) out.add(r.repo_root);
  return new Set([...out].filter((r) => existsSync(r)));
}

async function pollRepo(repo: string) {
  const ri = await repoInfo(repo);
  if (!ri.github) return;
  let list: GhPr[];
  try {
    list = JSON.parse(await run("gh", ["pr", "list", "--state", "all", "--limit", "50", "--json", PR_FIELDS], repo));
  } catch (e) {
    const prev = prs.get(repo);
    prs.set(repo, { at: Date.now(), byHead: prev?.byHead ?? new Map(), error: e instanceof Error ? e.message : String(e) });
    return;
  }
  const byHead = pickPrs(list);
  prs.set(repo, { at: Date.now(), byHead, error: null });
  for (const p of byHead.values()) {
    try {
      if (p.state === "OPEN") await maybeMerge(repo, ri, p);
      else await maybeArchive(repo, ri, p);
    } catch (e) {
      console.error(`pull request ${repo} #${p.number}:`, e);
    }
  }
}

function branchSessions(repo: string, branch: string) {
  return db!.prepare("select id, worktree, started_at, updated_at from sessions where repo_root = ? and git_branch = ?").all(repo, branch) as { id: string; worktree: string | null; started_at: string | null; updated_at: string | null }[];
}

const isRelease = (ri: RepoInfo, branch: string) => LONG_LIVED.has(branch) || branch === ri.default_branch;

async function maybeArchive(repo: string, ri: RepoInfo, p: GhPr) {
  const o = optionsOf(repo, p.number);
  const closedAt = p.mergedAt ?? p.closedAt;
  // auto_archive 1: the person turned it on for this pull request, also for one that closed before
  // Tether watched.
  if (o.archived_at || !closedAt || o.auto_archive === 0 || isRelease(ri, p.headRefName)) return;
  if (o.auto_archive !== 1 && closedAt < watchSince()) return;
  const archived = archivedIds(db!);
  // A session that the person unarchived after the close stays.
  const kept = new Set((db!.prepare("select session_id from archive where archived = 0 and at >= ?").all(closedAt) as { session_id: string }[]).map((r) => r.session_id));
  const open = branchSessions(repo, p.headRefName).filter((s) => !archived.has(s.id) && !kept.has(s.id)).map((s) => ({ ...s, busy: busy(s.id) }));
  const ids = toArchive(open, closedAt, Date.now());
  if (ids === "wait") return;
  if (ids.length) setArchived(db!, ids, true);
  saveOptions(repo, p.number, { archived_at: new Date().toISOString(), merge_when_ready: 0, note: ids.length ? `Archived ${ids.length} session${ids.length === 1 ? "" : "s"} when the pull request ${p.state === "MERGED" ? "merged" : "closed"}.` : o.note });
}

// The checkout of the branch has commits that GitHub does not have.
async function unpushed(repo: string, p: GhPr): Promise<boolean> {
  const wts = new Set(branchSessions(repo, p.headRefName).map((s) => s.worktree ?? repo).filter(existsSync));
  for (const wt of wts) {
    try {
      const branch = (await run("git", ["-C", wt, "branch", "--show-current"], wt, 5_000)).trim();
      if (branch !== p.headRefName) continue;
      const head = (await run("git", ["-C", wt, "rev-parse", "HEAD"], wt, 5_000)).trim();
      if (head === p.headRefOid) continue;
      // Behind GitHub is fine (the local head is in the pull request); ahead or apart is not.
      try {
        await run("git", ["-C", wt, "merge-base", "--is-ancestor", head, p.headRefOid], wt, 5_000);
      } catch {
        return true;
      }
    } catch {}
  }
  return false;
}

async function maybeMerge(repo: string, ri: RepoInfo, p: GhPr) {
  const o = optionsOf(repo, p.number);
  // The last try failed on this commit: keep its error until a new push.
  if (!o.merge_when_ready || o.failed_head === p.headRefOid) return;
  const key = `${repo}\0${p.number}\0${p.headRefOid}`;
  if (!(p.statusCheckRollup ?? []).length) { if (!noChecksSince.has(key)) noChecksSince.set(key, Date.now()); } else noChecksSince.delete(key);
  // A message that waits in the queue is more work for the branch.
  const anyBusy = branchSessions(repo, p.headRefName).some((s) => busy(s.id) || queueOf(s.id).entries.length > 0);
  const block = mergeBlock(p, { busy: anyBusy, unpushed: await unpushed(repo, p), noChecksFor: Date.now() - (noChecksSince.get(key) ?? Date.now()) });
  if (block) {
    if (block !== o.note) saveOptions(repo, p.number, { note: block });
    return;
  }
  try {
    await run("gh", ["pr", "merge", String(p.number), `--${ri.method}`, "--match-head-commit", p.headRefOid], repo, 60_000);
    saveOptions(repo, p.number, { merge_when_ready: 0, merged_at: new Date().toISOString(), note: "Merged by Tether when it was ready.", failed_head: null });
    // The next look shows it merged (and auto-archive starts its wait).
    setTimeout(() => pollSoon(repo), 5_000);
  } catch (e) {
    saveOptions(repo, p.number, { note: `Could not merge: ${e instanceof Error ? e.message : e}. Tether tries again after a new push.`, failed_head: p.headRefOid });
  }
}

async function pollAll() {
  for (const repo of watchedRepos()) await pollRepo(repo);
}

function schedule() {
  if (timer) clearTimeout(timer);
  const waiting = (db!.prepare("select count(*) as n from pr_options where merge_when_ready = 1").get() as { n: number }).n > 0;
  timer = setTimeout(tick, waiting ? POLL_WAITING_MS : POLL_MS);
  timer.unref?.();
}

async function tick() {
  if (!polling) polling = pollAll().catch((e) => console.error("pull requests:", e)).finally(() => (polling = null));
  await polling;
  schedule();
}

// One repository now (a changed option, a merge), without waiting for the next round.
async function pollSoon(repo: string) {
  await polling;
  polling = pollRepo(repo).catch((e) => console.error("pull requests:", e)).finally(() => (polling = null));
  await polling;
}

export function startPrWatch(d: DatabaseSync) {
  db = d;
  ensurePrTables(d);
  setTimeout(tick, 3_000).unref?.();
}

// --- the page's view and options ------------------------------------------------------------------

export function prView(repo: string, branch: string | null): PrView | null {
  if (!db || !branch) return null;
  const p = prs.get(repo)?.byHead.get(branch);
  const ri = info.get(repo);
  if (!p || !ri) return null;
  const o = optionsOf(repo, p.number);
  const { checks, failing } = checksOf(p.statusCheckRollup);
  const release = isRelease(ri, p.headRefName);
  // A long-lived branch (staging) is not done when its release merges: only an open one shows.
  if (release && p.state !== "OPEN") return null;
  return {
    repo_root: repo,
    number: p.number,
    title: p.title,
    url: p.url,
    state: p.state === "MERGED" ? "merged" : p.state === "CLOSED" ? "closed" : p.isDraft ? "draft" : "open",
    head: p.headRefName,
    base: p.baseRefName,
    checks,
    failing,
    merge_when_ready: !!o.merge_when_ready,
    auto_archive: !release && o.auto_archive !== 0,
    auto_archive_allowed: !release,
    release,
    note: o.note,
  };
}

export class PrError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export async function setPrOptions(repo: string, number: number, opts: { merge_when_ready?: boolean; auto_archive?: boolean }): Promise<PrView | null> {
  const p = [...(prs.get(repo)?.byHead.values() ?? [])].find((x) => x.number === number);
  if (!p) throw new PrError("not_found", "Tether does not know this pull request. Refresh the list, then try again.");
  const o: Partial<Options> = {};
  if (typeof opts.merge_when_ready === "boolean") {
    if (opts.merge_when_ready && p.state !== "OPEN") throw new PrError("not_open", "The pull request is not open.");
    // A new choice clears the last error, so the merge tries again.
    Object.assign(o, { merge_when_ready: opts.merge_when_ready ? 1 : 0, failed_head: null, note: opts.merge_when_ready ? "Waits for the checks." : null });
  }
  if (typeof opts.auto_archive === "boolean") o.auto_archive = opts.auto_archive ? 1 : 0;
  saveOptions(repo, number, o);
  await pollSoon(repo);
  schedule();
  return prView(repo, p.headRefName);
}
