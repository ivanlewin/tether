// Plan usage for Claude Code and Codex, read the way Orca reads it (github.com/stablyai/orca,
// MIT: src/main/rate-limits/providers/{claude,codex}).
// - Claude: Claude Code's OAuth token from the macOS Keychain, then GET /api/oauth/usage. Tether
//   never refreshes the token: a refresh rotates it under Claude Code. An expired token waits for
//   Claude Code to run again.
// - Codex: `codex app-server` over JSON-RPC, account/rateLimits/read. Codex handles its own login.
// - Antigravity: `agy usage --json` (Gemini 4 models; a 5-hour and a weekly limit per model group).
import { execFile, spawn } from "node:child_process";
import { AGY_BIN, agyQuietEnv } from "./agy.ts";
import { tmpdir, userInfo } from "node:os";

type Provider = "claude" | "codex" | "agy";
export type UsageWindow = { label: string; used_percent: number; resets_at: number | null };
export type ProviderUsage = {
  provider: Provider;
  name: string;
  plan: string | null;
  windows: UsageWindow[];
  note: string | null;
  status: "ok" | "stale" | "unavailable";
  message: string | null;
  updated_at: number | null;
};

const CLAUDE_KEYCHAIN_SERVICE = "Claude Code-credentials";
const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
// The usage endpoint answers 429 to frequent polling (Orca moved to the statusline for this).
const MIN_INTERVAL_MS = { claude: 120_000, codex: 60_000, agy: 60_000 };
const TIMEOUT_MS = 15_000;

type Entry = { value: ProviderUsage; fetched_at: number; retry_at: number; inflight?: Promise<ProviderUsage> };
const cache = new Map<Provider, Entry>();

export async function getUsage(force = false): Promise<ProviderUsage[]> {
  return Promise.all([read("claude", fetchClaude, force), read("codex", fetchCodex, force), read("agy", fetchAgy, force)]);
}

async function read(p: Provider, fetcher: () => Promise<ProviderUsage>, force: boolean): Promise<ProviderUsage> {
  const e = cache.get(p);
  const now = Date.now();
  if (e?.inflight) return e.inflight;
  const fresh = e && now - e.fetched_at < (force ? 15_000 : MIN_INTERVAL_MS[p]);
  if (e && (fresh || now < e.retry_at)) return e.value;
  const inflight = fetcher()
    .then(
      (v) => ({ v, retry_ms: 0 }),
      (err) => ({ v: failed(p, err), retry_ms: err instanceof UsageError ? err.retry_after_ms : 0 }),
    )
    .then(({ v, retry_ms }) => {
      const prev = cache.get(p)?.value;
      // A failed read keeps the last good figures, marked stale, with the reason.
      const value = v.status !== "ok" && prev?.windows.length ? { ...prev, status: "stale" as const, message: v.message } : v;
      cache.set(p, { value, fetched_at: Date.now(), retry_at: Date.now() + retry_ms });
      return value;
    });
  cache.set(p, { ...(e ?? { value: empty(p), fetched_at: 0, retry_at: 0 }), inflight });
  return inflight;
}

class UsageError extends Error {
  retry_after_ms: number;
  constructor(message: string, retry_after_ms = 0) {
    super(message);
    this.retry_after_ms = retry_after_ms;
  }
}

function failed(p: Provider, err: unknown): ProviderUsage {
  return { ...empty(p), status: "unavailable", message: err instanceof Error ? err.message : String(err) };
}

function empty(p: Provider): ProviderUsage {
  return { provider: p, name: p === "claude" ? "Claude" : p === "codex" ? "Codex" : "Gemini", plan: null, windows: [], note: null, status: "unavailable", message: null, updated_at: null };
}

// --- Claude -------------------------------------------------------------------------------------

function keychainAccount(): string {
  // Claude Code 2.1+ falls back to this account name when the username has other characters.
  const user = process.env.USER || userInfo().username;
  return /^[a-zA-Z0-9._-]+$/.test(user) ? user : "claude-code-user";
}

function readKeychain(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "/usr/bin/security",
      ["find-generic-password", "-s", CLAUDE_KEYCHAIN_SERVICE, "-a", keychainAccount(), "-w"],
      { timeout: TIMEOUT_MS },
      (err, stdout) => resolve(err ? null : stdout.toString()),
    );
  });
}

function claudePlan(subscription: unknown, tier: unknown): string | null {
  if (typeof subscription !== "string" || !subscription) return null;
  const mult = typeof tier === "string" ? /(?:^|_)max_(\d+x)$/i.exec(tier)?.[1] : null;
  const name = subscription.charAt(0).toUpperCase() + subscription.slice(1);
  return subscription === "max" && mult ? `Max ${mult}` : name;
}

function epoch(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v > 1e10 ? v : v * 1000;
  if (typeof v === "string" && v) {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

type ClaudeLimit = { kind?: string; percent?: number; resets_at?: string | number; scope?: { model?: { display_name?: string } | null } | null };

function claudeWindows(data: any): UsageWindow[] {
  const out: UsageWindow[] = [];
  const limits: ClaudeLimit[] = Array.isArray(data?.limits) ? data.limits : [];
  for (const l of limits) {
    if (typeof l.percent !== "number") continue;
    const model = l.scope?.model?.display_name?.trim();
    const label =
      l.kind === "session" ? "Session (5h)" : l.kind === "weekly_all" ? "Weekly" : model ? `Weekly · ${model}` : (l.kind ?? "Limit");
    out.push({ label, used_percent: clamp(l.percent), resets_at: epoch(l.resets_at) });
  }
  if (out.length) return out;
  // Older responses carry only the named windows.
  for (const [key, label] of [["five_hour", "Session (5h)"], ["seven_day", "Weekly"]] as const) {
    const w = data?.[key];
    const pct = typeof w?.utilization === "number" ? w.utilization : w?.used_percentage;
    if (typeof pct === "number") out.push({ label, used_percent: clamp(pct), resets_at: epoch(w.resets_at) });
  }
  return out;
}

async function fetchClaude(): Promise<ProviderUsage> {
  const raw = await readKeychain();
  if (!raw) throw new UsageError("Sign in to Claude Code to see usage.");
  let oauth: any;
  try {
    oauth = JSON.parse(raw).claudeAiOauth;
  } catch {
    throw new UsageError("Claude Code's saved login could not be read.");
  }
  if (!oauth?.accessToken) throw new UsageError("No Claude subscription login (API key billing has no plan limits).");
  const res = await fetch(CLAUDE_USAGE_URL, {
    headers: { Authorization: `Bearer ${oauth.accessToken}`, "anthropic-beta": "oauth-2025-04-20", "User-Agent": "claude-code/2.1.0" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.status === 401) throw new UsageError("Claude usage updates the next time Claude runs.");
  if (res.status === 429) {
    const s = Number(res.headers.get("retry-after"));
    throw new UsageError("Claude usage is rate limited; it retries shortly.", Number.isFinite(s) && s > 0 ? s * 1000 : 5 * 60_000);
  }
  if (!res.ok) throw new UsageError(`Claude usage is unavailable (${res.status}).`);
  const data = await res.json();
  return {
    ...empty("claude"),
    plan: claudePlan(oauth.subscriptionType, oauth.rateLimitTier),
    windows: claudeWindows(data),
    note: data?.extra_usage?.is_enabled ? "Extra usage on" : null,
    status: "ok",
    updated_at: Date.now(),
  };
}

// --- Codex --------------------------------------------------------------------------------------

type CodexWindow = { usedPercent?: number; windowDurationMins?: number; resetsAt?: number };

function codexLabel(mins: number | undefined): string {
  if (mins === 300) return "Session (5h)";
  if (mins === 10080) return "Weekly";
  if (!mins) return "Limit";
  return mins % 1440 === 0 ? `${mins / 1440}-day` : mins % 60 === 0 ? `${mins / 60}h` : `${mins}m`;
}

function fetchCodex(): Promise<ProviderUsage> {
  return new Promise((resolve, reject) => {
    const child = spawn("codex", ["app-server"], { cwd: tmpdir(), stdio: ["pipe", "pipe", "ignore"] });
    let buf = "";
    let id = 0;
    let rateId = -1;
    const send = (method: string, params: unknown = {}) => {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
      return id;
    };
    const done = (fn: () => void) => {
      clearTimeout(timer);
      child.kill();
      fn();
    };
    const timer = setTimeout(() => done(() => reject(new UsageError("Codex did not answer."))), TIMEOUT_MS);
    child.on("error", (e: NodeJS.ErrnoException) =>
      done(() => reject(new UsageError(e.code === "ENOENT" ? "Codex is not installed." : `Codex failed: ${e.message}`))),
    );
    child.stdin.on("error", () => {});
    const initId = send("initialize", { clientInfo: { name: "tether", version: "0.0.1" } });
    child.stdout.on("data", (d) => {
      buf += d;
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let m: any;
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        if (m.id === initId) {
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} }) + "\n");
          rateId = send("account/rateLimits/read");
        } else if (m.id === rateId) {
          if (m.error) return done(() => reject(new UsageError(m.error.message ?? "Sign in to Codex to see usage.")));
          const rl = m.result?.rateLimits ?? {};
          const windows = [rl.primary, rl.secondary]
            .filter((w: CodexWindow | null): w is CodexWindow => typeof w?.usedPercent === "number")
            .sort((a, b) => (a.windowDurationMins ?? 0) - (b.windowDurationMins ?? 0))
            .map((w) => ({ label: codexLabel(w.windowDurationMins), used_percent: clamp(w.usedPercent!), resets_at: w.resetsAt ? w.resetsAt * 1000 : null }));
          const resets = m.result?.rateLimitResetCredits?.availableCount;
          done(() =>
            resolve({
              ...empty("codex"),
              plan: typeof rl.planType === "string" ? rl.planType.charAt(0).toUpperCase() + rl.planType.slice(1) : null,
              windows,
              note: resets ? `${resets} free ${resets === 1 ? "reset" : "resets"} available` : null,
              status: "ok",
              updated_at: Date.now(),
            }),
          );
        }
      }
    });
  });
}

function clamp(n: number): number {
  return Math.min(100, Math.max(0, n));
}

// --- Antigravity ---------------------------------------------------------------------------------

// `agy usage --json`: per model group ("Gemini Models", "Claude and GPT models"), a weekly and a
// 5-hour bucket with the part that remains. Gemini always; another group only when it was used.
function fetchAgy(): Promise<ProviderUsage> {
  return new Promise((resolve, reject) => {
    execFile(AGY_BIN(), ["usage", "--json"], { timeout: TIMEOUT_MS, env: agyQuietEnv() }, (err, stdout) => {
      if (err) return reject(new UsageError((err as NodeJS.ErrnoException).code === "ENOENT" ? "Antigravity is not installed." : "Run agy once and sign in to see its usage."));
      let data: any;
      try {
        data = JSON.parse(stdout);
      } catch {
        return reject(new UsageError("Antigravity gave no usage."));
      }
      const groups: any[] = data?.command?.data?.groups ?? [];
      const windows: UsageWindow[] = [];
      for (const g of groups) {
        const gemini = /gemini/i.test(g.name ?? "");
        const buckets = (g.buckets ?? []).filter((b: any) => typeof b.remaining_fraction === "number");
        if (!gemini && buckets.every((b: any) => b.remaining_fraction >= 1)) continue;
        const group = gemini ? "" : `${String(g.name).replace(/ models$/i, "")} · `;
        for (const b of buckets.sort((a: any, c: any) => (a.window === "5h" ? -1 : 0) - (c.window === "5h" ? -1 : 0)))
          windows.push({ label: group + (b.window === "5h" ? "Session (5h)" : b.window === "weekly" ? "Weekly" : String(b.name ?? b.window)), used_percent: clamp(Math.round((1 - b.remaining_fraction) * 1000) / 10), resets_at: b.reset_time ? Date.parse(b.reset_time) : null });
      }
      resolve({ ...empty("agy"), plan: "Antigravity", windows, status: "ok", updated_at: Date.now() });
    });
  });
}
