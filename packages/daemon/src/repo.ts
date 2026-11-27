// Maps a session folder to the repository it belongs to, so worktrees and subfolders group
// under their repo. A deleted worktree can no longer ask git, so it falls back to guesses.
import type { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { basename, dirname } from "node:path";

// Every repo has these, so they say nothing about which repo a worktree came from.
const COMMON_BRANCHES = new Set(["main", "master", "staging", "develop", "dev", "HEAD"]);

function git(cwd: string, ...args: string[]): string | null {
  try {
    return execFileSync("git", ["-C", cwd, ...args], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    return null;
  }
}

// The main worktree's folder, for any folder inside a repo or one of its worktrees.
export function gitRoot(cwd: string): string | null {
  const common = git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
  return common ? common.replace(/\/\.git\/?$/, "") : null;
}

export function resolvePath(cwd: string): string {
  return (existsSync(cwd) && gitRoot(cwd)) || cwd;
}

// Resolves the folders not seen before, then stamps repo_root on their sessions.
export function resolveRepos(db: DatabaseSync): number {
  const pending = db
    .prepare(
      `select s.cwd, group_concat(distinct s.git_branch) as branches
         from sessions s left join dirs d on d.cwd = s.cwd
        where s.cwd is not null and d.cwd is null
        group by s.cwd`,
    )
    .all() as { cwd: string; branches: string | null }[];
  if (pending.length === 0) return 0;

  const save = db.prepare("insert or replace into dirs(cwd, repo_root, how) values (?, ?, ?)");
  const known = new Set(
    (db.prepare("select distinct repo_root from dirs where how = 'git'").all() as { repo_root: string }[]).map((r) => r.repo_root),
  );
  const gone: typeof pending = [];
  for (const p of pending) {
    if (!existsSync(p.cwd)) {
      gone.push(p);
      continue;
    }
    const root = gitRoot(p.cwd);
    save.run(p.cwd, root ?? p.cwd, root ? "git" : "folder");
    if (root) known.add(root);
  }

  const refs = new Map<string, Set<string>>();
  const refsOf = (repo: string) => {
    let s = refs.get(repo);
    if (!s) {
      s = new Set();
      // Branch names, local (refs/heads/<b>) and remote (refs/remotes/<remote>/<b>).
      for (const ref of (git(repo, "for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes") ?? "").split("\n")) {
        if (ref.startsWith("refs/heads/")) s.add(ref.slice("refs/heads/".length));
        else if (ref.startsWith("refs/remotes/")) s.add(ref.split("/").slice(3).join("/"));
      }
      refs.set(repo, s);
    }
    return s;
  };

  for (const p of gone) {
    const branches = (p.branches ?? "").split(",").filter((b) => b && !COMMON_BRANCHES.has(b));
    const byBranch = [...known].filter((repo) => branches.some((b) => refsOf(repo).has(b)));
    if (byBranch.length === 1) {
      save.run(p.cwd, byBranch[0], "branch");
      continue;
    }
    // Worktree managers keep worktrees in a folder named after the repo (…/<repo>/<worktree>).
    const byParent = [...known].filter((repo) => basename(repo) === basename(dirname(p.cwd)));
    if (byParent.length === 1) {
      save.run(p.cwd, byParent[0], "parent");
      continue;
    }
    save.run(p.cwd, p.cwd, "gone");
  }

  db.exec(`update sessions set repo_root = (select repo_root from dirs where dirs.cwd = sessions.cwd)
            where cwd is not null and repo_root is not (select repo_root from dirs where dirs.cwd = sessions.cwd)`);
  return pending.length;
}
