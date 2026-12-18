// What Tether's OpenAI API key really cost, from OpenAI's costs API. The API key cannot read costs
// (it has no api.usage.read scope), so this needs an OpenAI Admin key, kept in its own Keychain item
// (`tether set-openai-admin-key`) and used only for these reads. Without one, the web app shows
// only Tether's own count (spend.ts). See DESIGN.md, "OpenAI spend".
import { readKey } from "./voice.ts";

const API = "https://api.openai.com/v1";
const TIMEOUT_MS = 15_000;
const OK_MS = 10 * 60_000; // OpenAI's costs change slowly, and today's bucket lags.
const ERROR_MS = 60_000;
const DAYS = 30;

export type CostPeriod = { key: "today" | "week" | "month" | "days30"; label: string; usd: number };
export type OpenAISpend =
  | { status: "no_key" | "no_admin_key" }
  | { status: "error"; error: string }
  | {
      status: "ok";
      key: { id: string; name: string | null; project: string | null };
      fetched_at: number;
      periods: CostPeriod[];
      // This month, by OpenAI's line item (for example "gpt-live-1.2, input"), largest first.
      lines: { name: string; usd: number }[];
      // The last 30 days in UTC, one entry a day, oldest first.
      days: { day: string; usd: number }[];
    };

type Keys = { api: string | null; admin: string | null };
type Deps = { keys: () => Promise<Keys>; fetch: typeof fetch; now: () => Date };
const realDeps: Deps = {
  keys: async () => ({ api: await readKey("api"), admin: await readKey("admin") }),
  fetch: (...a) => fetch(...a),
  now: () => new Date(),
};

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
  const found: { id: string; name: string | null; project: string | null }[] = [];
  for (const p of await list(deps, admin, "/organization/projects")) {
    if (typeof p?.id !== "string") continue;
    for (const k of await list(deps, admin, `/organization/projects/${encodeURIComponent(p.id)}/api_keys`)) {
      if (typeof k?.id === "string" && matchesRedacted(k.redacted_value, api)) {
        found.push({ id: k.id, name: k.name ?? null, project: p.name ?? p.id });
      }
    }
  }
  if (found.length !== 1) {
    throw new OpenAIError(
      found.length
        ? `${found.length} keys in the organization look like Tether's key. Set TETHER_OPENAI_KEY_ID to its tracking id (key_…).`
        : "The Admin key cannot see Tether's API key in any project of its organization. Is it the same organization?",
    );
  }
  keyIds.set(api, found[0]);
  return found[0];
}

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export async function fetchOpenAISpend(deps: Deps = realDeps): Promise<OpenAISpend> {
  const { api, admin } = await deps.keys();
  if (!api) return { status: "no_key" };
  if (!admin) return { status: "no_admin_key" };
  try {
    const key = await findKey(deps, admin, api);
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
        ["api_key_ids", key.id],
        ["group_by", "line_item"],
      ];
      if (page) params.push(["page", page]);
      const body = await get(deps, admin, "/organization/costs", params);
      for (const b of Array.isArray(body?.data) ? body.data : []) {
        const t = Number(b?.start_time) * 1000;
        if (!Number.isFinite(t)) continue;
        const day = utcDay(t);
        for (const r of Array.isArray(b?.results) ? b.results : []) {
          // The filter is enough; this also keeps other keys out if OpenAI ignores it.
          if (r?.api_key_id && r.api_key_id !== key.id) continue;
          const v = Number(r?.amount?.value);
          if (!Number.isFinite(v)) continue;
          byDay.set(day, (byDay.get(day) ?? 0) + v);
          if (t >= monthStart) {
            const name = typeof r?.line_item === "string" && r.line_item ? r.line_item : "Other";
            byLine.set(name, (byLine.get(name) ?? 0) + v);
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
