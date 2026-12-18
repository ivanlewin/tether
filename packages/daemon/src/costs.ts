// What Tether's OpenAI API key really cost, from OpenAI's costs API. The API key cannot read costs
// (it has no api.usage.read scope), so this needs an OpenAI Admin key, kept in its own Keychain item
// (`tether set-openai-admin-key`) and used only for these reads. Without one, the web app shows
// only Tether's own count (spend.ts). The figures add up every key Tether used (the table
// openai_keys), so a key that was replaced keeps its history. See DESIGN.md, "OpenAI spend".
import type { DatabaseSync } from "node:sqlite";
import { readKey } from "./voice.ts";

const API = "https://api.openai.com/v1";
const TIMEOUT_MS = 15_000;
const OK_MS = 10 * 60_000; // OpenAI's costs change slowly, and today's bucket lags.
const ERROR_MS = 60_000;
const DAYS = 30;

export type KeyInfo = { id: string; name: string | null; project: string | null };
export type CostPeriod = { key: "today" | "week" | "month" | "days30"; label: string; usd: number };
export type OpenAISpend =
  | { status: "no_key" | "no_admin_key" }
  | { status: "error"; error: string }
  | {
      status: "ok";
      key: KeyInfo; // the key Tether uses now
      keys: (KeyInfo & { usd: number })[]; // all of them, with this month's cost; the current one first
      fetched_at: number;
      periods: CostPeriod[];
      // This month, by OpenAI's line item (for example "gpt-live-1.2, input"), largest first.
      lines: { name: string; usd: number }[];
      // The last 30 days in UTC, one entry a day, oldest first.
      days: { day: string; usd: number }[];
    };

type Keys = { api: string | null; admin: string | null };
type Deps = {
  keys: () => Promise<Keys>;
  fetch: typeof fetch;
  now: () => Date;
  // The keys Tether used before (the table), and a way to add one.
  known: () => KeyInfo[];
  remember: (k: KeyInfo) => void;
};
const realDeps: Deps = {
  keys: async () => ({ api: await readKey("api"), admin: await readKey("admin") }),
  fetch: (...a) => fetch(...a),
  now: () => new Date(),
  known: () => knownKeys(),
  remember: (k) => rememberKey(k),
};

// --- Tether's keys -------------------------------------------------------------------------------

let db: DatabaseSync | null = null;

// The table is not part of the index: an index rebuild keeps it.
export function configureCosts(database: DatabaseSync) {
  db = database;
  db.exec(`create table if not exists openai_keys (
    id text primary key,  -- OpenAI's tracking id, key_…
    name text,
    project text,
    added_at integer not null
  )`);
}

export function knownKeys(): KeyInfo[] {
  try {
    return (db?.prepare("select id, name, project from openai_keys order by added_at").all() ?? []) as KeyInfo[];
  } catch {
    return [];
  }
}

// Adds a key, or updates its name and project (a missing name does not replace a known one).
export function rememberKey(k: KeyInfo) {
  try {
    db?.prepare(
      `insert into openai_keys (id, name, project, added_at) values (?, ?, ?, ?)
       on conflict(id) do update set name = coalesce(excluded.name, name), project = coalesce(excluded.project, project)`,
    ).run(k.id, k.name, k.project, Date.now());
  } catch (e) {
    console.error(`costs: ${e instanceof Error ? e.message : String(e)}`);
  }
}

class OpenAIError extends Error {}

async function get(deps: Deps, admin: string, path: string, params: [string, string][] = []): Promise<any> {
  const qs = params.length ? "?" + new URLSearchParams(params).toString() : "";
  let res: Response;
  try {
    res = await deps.fetch(`${API}${path}${qs}`, {
      headers: { authorization: `Bearer ${admin}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    throw new OpenAIError(`OpenAI did not answer (${e instanceof Error ? e.message : String(e)}).`);
  }
  const body = (await res.json().catch(() => null)) as any;
  if (res.ok) return body;
  const msg = typeof body?.error === "string" ? body.error : body?.error?.message;
  if (res.status === 401) throw new OpenAIError(`OpenAI refused the Admin key${msg ? `: ${msg}` : "."}`);
  throw new OpenAIError(msg ? `OpenAI: ${msg}` : `OpenAI returned ${res.status}.`);
}

// Every page of a list route (the `after` cursor).
async function list(deps: Deps, admin: string, path: string): Promise<any[]> {
  const all: any[] = [];
  let after: string | null = null;
  for (let i = 0; i < 50; i++) {
    const params: [string, string][] = [["limit", "100"]];
    if (after) params.push(["after", after]);
    const page = await get(deps, admin, path, params);
    const data = Array.isArray(page?.data) ? page.data : [];
    all.push(...data);
    if (!page?.has_more || !data.length) break;
    after = page.last_id ?? data[data.length - 1]?.id ?? null;
    if (!after) break;
  }
  return all;
}

// OpenAI shows a key as "sk-abc...wxyz": its start and its end.
export function matchesRedacted(redacted: unknown, key: string): boolean {
  if (typeof redacted !== "string") return false;
  const m = redacted.match(/^(.*?)(?:\.{3}|…|\*{3,})(.*)$/);
  if (!m || m[2].length < 4) return false;
  return key.startsWith(m[1]) && key.endsWith(m[2]);
}

// The tracking id (key_…) of the API key: TETHER_OPENAI_KEY_ID, else the one key in the
// organization's projects whose redacted value matches.
const keyIds = new Map<string, { id: string; name: string | null; project: string | null }>();
async function findKey(deps: Deps, admin: string, api: string) {
  const env = process.env.TETHER_OPENAI_KEY_ID;
  if (env) return { id: env, name: null, project: null };
  const known = keyIds.get(api);
  if (known) return known;
  const found = (await allKeys(deps, admin)).filter((k) => matchesRedacted(k.redacted, api));
  if (found.length !== 1) {
    throw new OpenAIError(
      found.length
        ? `${found.length} keys in the organization look like Tether's key. Set TETHER_OPENAI_KEY_ID to its tracking id (key_…).`
        : "The Admin key cannot see Tether's API key in any project of its organization. Is it the same organization?",
    );
  }
  const k = { id: found[0].id, name: found[0].name, project: found[0].project };
  keyIds.set(api, k);
  deps.remember(k);
  return k;
}

// Every API key in the organization's projects.
async function allKeys(deps: Deps, admin: string) {
  const out: (KeyInfo & { redacted: unknown })[] = [];
  for (const p of await list(deps, admin, "/organization/projects")) {
    if (typeof p?.id !== "string") continue;
    for (const k of await list(deps, admin, `/organization/projects/${encodeURIComponent(p.id)}/api_keys`)) {
      if (typeof k?.id === "string") out.push({ id: k.id, name: k.name ?? null, project: p.name ?? p.id, redacted: k.redacted_value });
    }
  }
  return out;
}

// For `tether add-openai-key-id`: the name and project of a key, when the Admin key can still see it
// (a deleted key is gone from the list, but its costs stay).
export async function describeKey(id: string, deps: Deps = realDeps): Promise<KeyInfo> {
  const { admin } = await deps.keys();
  if (!admin) return { id, name: null, project: null };
  try {
    const k = (await allKeys(deps, admin)).find((x) => x.id === id);
    return { id, name: k?.name ?? null, project: k?.project ?? null };
  } catch {
    return { id, name: null, project: null };
  }
}

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export async function fetchOpenAISpend(deps: Deps = realDeps): Promise<OpenAISpend> {
  const { api, admin } = await deps.keys();
  if (!api) return { status: "no_key" };
  if (!admin) return { status: "no_admin_key" };
  try {
    const key = await findKey(deps, admin, api);
    const keys = [key, ...deps.known().filter((k) => k.id !== key.id)];
    const ids = new Set(keys.map((k) => k.id));
    const byKey = new Map<string, number>();
    const now = deps.now();
    const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
    const start = Math.min(today - (DAYS - 1) * 86_400_000, monthStart);
    const byDay = new Map<string, number>();
    const byLine = new Map<string, number>();
    let page: string | null = null;
    for (let i = 0; i < 10; i++) {
      const params: [string, string][] = [
        ["start_time", String(start / 1000)],
        ["bucket_width", "1d"],
        ["limit", "40"],
        ...keys.map((k): [string, string] => ["api_key_ids", k.id]),
        ["group_by", "line_item"],
        ["group_by", "api_key_id"],
      ];
      if (page) params.push(["page", page]);
      const body = await get(deps, admin, "/organization/costs", params);
      for (const b of Array.isArray(body?.data) ? body.data : []) {
        const t = Number(b?.start_time) * 1000;
        if (!Number.isFinite(t)) continue;
        const day = utcDay(t);
        for (const r of Array.isArray(b?.results) ? b.results : []) {
          // The filter is enough; this also keeps other keys out if OpenAI ignores it.
          if (r?.api_key_id && !ids.has(r.api_key_id)) continue;
          const v = Number(r?.amount?.value);
          if (!Number.isFinite(v)) continue;
          byDay.set(day, (byDay.get(day) ?? 0) + v);
          if (t >= monthStart) {
            const name = typeof r?.line_item === "string" && r.line_item ? r.line_item : "Other";
            byLine.set(name, (byLine.get(name) ?? 0) + v);
            if (r?.api_key_id) byKey.set(r.api_key_id, (byKey.get(r.api_key_id) ?? 0) + v);
          }
        }
      }
      page = body?.has_more && body?.next_page ? String(body.next_page) : null;
      if (!page) break;
    }
    const sumFrom = (from: number) => {
      let s = 0;
      for (const [day, v] of byDay) if (Date.parse(day) >= from) s += v;
      return s;
    };
    const days: { day: string; usd: number }[] = [];
    for (let i = DAYS - 1; i >= 0; i--) {
      const day = utcDay(today - i * 86_400_000);
      days.push({ day, usd: byDay.get(day) ?? 0 });
    }
    return {
      status: "ok",
      key,
      keys: keys.map((k) => ({ ...k, usd: byKey.get(k.id) ?? 0 })),
      fetched_at: now.getTime(),
      periods: [
        { key: "today", label: "Today (UTC)", usd: sumFrom(today) },
        { key: "week", label: "Last 7 days", usd: sumFrom(today - 6 * 86_400_000) },
        { key: "month", label: "This month", usd: sumFrom(monthStart) },
        { key: "days30", label: "Last 30 days", usd: sumFrom(today - (DAYS - 1) * 86_400_000) },
      ],
      lines: [...byLine].map(([name, usd]) => ({ name, usd })).filter((l) => l.usd > 0).sort((a, b) => b.usd - a.usd),
      days,
    };
  } catch (e) {
    if (e instanceof OpenAIError) return { status: "error", error: e.message };
    return { status: "error", error: e instanceof Error ? e.message : String(e) };
  }
}

// The daemon's copy: one request at a time, kept for a while.
let cache: { at: number; value: OpenAISpend } | null = null;
let inflight: Promise<OpenAISpend> | null = null;
export async function openaiSpend(refresh = false): Promise<OpenAISpend> {
  if (cache && !refresh) {
    const ttl = cache.value.status === "ok" ? OK_MS : ERROR_MS;
    if (Date.now() - cache.at < ttl) return cache.value;
  }
  inflight ??= fetchOpenAISpend()
    .catch((e): OpenAISpend => ({ status: "error", error: e instanceof Error ? e.message : String(e) }))
    .then((value) => {
      cache = { at: Date.now(), value };
      inflight = null;
      return value;
    });
  return inflight;
}
