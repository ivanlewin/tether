// Maps a session folder to its repository and checkout, so worktrees and subfolders group under
// their repo. A deleted worktree can no longer ask git, so it falls back to guesses.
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

export type Checkout = { repo_root: string; worktree: string };

// repo_root: the main checkout's folder. worktree: the checkout this folder is in, which is
// repo_root itself for the main checkout.
export function gitCheckout(cwd: string): Checkout | null {
  const out = git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel");
  if (!out) return null;
  const [common, top] = out.split("\n");
  return { repo_root: common.replace(/\/\.git\/?$/, ""), worktree: top || cwd };
}

export function resolvePath(cwd: string): Checkout & { branch: string | null } {
  const c = existsSync(cwd) ? gitCheckout(cwd) : null;
  if (!c) return { repo_root: cwd, worktree: cwd, branch: null };
  return { ...c, branch: git(cwd, "branch", "--show-current") || null };
}

// Resolves the folders not seen before, then stamps repo_root and worktree on their sessions.
export function resolveRepos(db: DatabaseSync): number {
  const pending = db
    .prepare(
      `select s.cwd, group_concat(distinct s.git_branch) as branches
         from sessions s left join dirs d on d.cwd = s.cwd
        where s.cwd is not null and d.cwd is null
        group by s.cwd`,
    )
    .all() as { cwd: string; branches: string | null }[];
  if (pending.length === 0) {
    // A new session in a folder seen before: its folder is resolved, but the session is not stamped.
    stamp(db, "repo_root is null");
    return 0;
  }

  const save = db.prepare("insert or replace into dirs(cwd, repo_root, worktree, how) values (?, ?, ?, ?)");
  const known = new Set(
    (db.prepare("select distinct repo_root from dirs where how = 'git'").all() as { repo_root: string }[]).map((r) => r.repo_root),
  );
  const gone: typeof pending = [];
  for (const p of pending) {
    if (!existsSync(p.cwd)) {
      gone.push(p);
      continue;
    }
    const c = gitCheckout(p.cwd);
    save.run(p.cwd, c?.repo_root ?? p.cwd, c?.worktree ?? p.cwd, c ? "git" : "folder");
    if (c) known.add(c.repo_root);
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

  // A deleted folder is taken to be its own worktree: that is what deleted folders usually are.
  for (const p of gone) {
    const inside = [...known].filter((repo) => p.cwd.startsWith(repo + "/"));
    if (inside.length) {
      save.run(p.cwd, inside.sort((a, b) => b.length - a.length)[0], p.cwd, "inside");
      continue;
    }
    const branches = (p.branches ?? "").split(",").filter((b) => b && !COMMON_BRANCHES.has(b));
    const byBranch = [...known].filter((repo) => branches.some((b) => refsOf(repo).has(b)));
    if (byBranch.length === 1) {
      save.run(p.cwd, byBranch[0], p.cwd, "branch");
      continue;
    }
    // Worktree managers keep worktrees in a folder named after the repo (…/<repo>/<worktree>).
    // Only a feature branch says "worktree": a deleted clone on main is a repo of its own.
    const byParent = branches.length ? [...known].filter((repo) => basename(repo) === basename(dirname(p.cwd))) : [];
    if (byParent.length === 1) {
      save.run(p.cwd, byParent[0], p.cwd, "parent");
      continue;
    }
    save.run(p.cwd, p.cwd, p.cwd, "gone");
  }

  stamp(db, "1");
  return pending.length;
}

function stamp(db: DatabaseSync, where: string): void {
  db.exec(`update sessions set
             repo_root = (select repo_root from dirs where dirs.cwd = sessions.cwd),
             worktree = (select worktree from dirs where dirs.cwd = sessions.cwd)
           where cwd is not null and (${where})`);
}
