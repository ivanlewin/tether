import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchOpenAISpend, matchesRedacted } from "../src/costs.ts";

const API_KEY = "sk-proj-abcdefghijklmnopqrstuvwxyzC3YA";
const DAY = 86_400;
const now = new Date("2026-12-18T15:00:00Z");
const today = Date.UTC(2026, 11, 18) / 1000;

// A fake OpenAI: two projects, the costs of one key. It records the costs query.
function fakeOpenAI() {
  const seen: URL[] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const f = async (input: any) => {
    const url = new URL(String(input));
    seen.push(url);
    if (url.pathname === "/v1/organization/projects") {
      return json({ data: [{ id: "proj_a", name: "Default" }, { id: "proj_b", name: "Tether" }], has_more: false });
    }
    if (url.pathname === "/v1/organization/projects/proj_a/api_keys") {
      return json({ data: [{ id: "key_other", name: "Other", redacted_value: "sk-proj-zz...C3YB" }], has_more: false });
    }
    if (url.pathname === "/v1/organization/projects/proj_b/api_keys") {
      return json({ data: [{ id: "key_tether", name: "Tether", redacted_value: "sk-proj-ab...C3YA" }], has_more: false });
    }
    if (url.pathname === "/v1/organization/costs") {
      const r = (v: number, line: string, key = "key_tether") => ({ object: "organization.costs.result", amount: { value: v, currency: "usd" }, line_item: line, api_key_id: key });
      return json({
        data: [
          { start_time: today - 20 * DAY, results: [r(1, "gpt-live-1.2, audio")] }, // November
          { start_time: today - 3 * DAY, results: [r(0.5, "gpt-live-1.2, audio"), r(0.25, "gpt-4o-mini-tts", "key_old")] },
          { start_time: today, results: [r(0.1, "gpt-live-1.2, audio")] },
        ],
        has_more: false,
      });
    }
    return json({ error: { message: "not found" } }, 404);
  };
  return { seen, fetch: f as typeof fetch };
}

// The table of known keys, in memory.
function memory(start: { id: string; name: string | null; project: string | null }[] = []) {
  const table = [...start];
  return {
    known: () => table,
    remember: (k: (typeof table)[number]) => {
      if (!table.some((x) => x.id === k.id)) table.push(k);
    },
  };
}

test("matchesRedacted compares the start and the end", () => {
  assert.ok(matchesRedacted("sk-proj-ab...C3YA", API_KEY));
  assert.ok(!matchesRedacted("sk-proj-ab...C3YB", API_KEY));
  assert.ok(!matchesRedacted("sk-proj-xx...C3YA", API_KEY));
  assert.ok(!matchesRedacted("sk-...YA", API_KEY));
  assert.ok(!matchesRedacted(undefined, API_KEY));
});

test("the costs of the matching key, by period, line item and day", async () => {
  const o = fakeOpenAI();
  const m = memory([{ id: "key_old", name: "Old", project: "Default" }]);
  const r = await fetchOpenAISpend({ keys: async () => ({ api: API_KEY, admin: "sk-admin-x" }), fetch: o.fetch, now: () => now, ...m });
  assert.equal(r.status, "ok");
  if (r.status !== "ok") return;
  assert.deepEqual(r.key, { id: "key_tether", name: "Tether", project: "Tether" });
  // The found key is remembered; the earlier key counts too, after the current one.
  assert.deepEqual(m.known().map((k) => k.id), ["key_old", "key_tether"]);
  assert.deepEqual(r.keys.map((k) => [k.id, k.usd]), [["key_tether", 0.6], ["key_old", 0.25]]);
  const p = Object.fromEntries(r.periods.map((x) => [x.key, Math.round(x.usd * 100) / 100]));
  assert.deepEqual(p, { today: 0.1, week: 0.85, month: 0.85, days30: 1.85 });
  assert.deepEqual(r.lines.map((l) => l.name), ["gpt-live-1.2, audio", "gpt-4o-mini-tts"]);
  assert.equal(r.days.length, 30);
  assert.equal(r.days.at(-1)!.day, "2026-12-18");
  const q = o.seen.find((u) => u.pathname === "/v1/organization/costs")!.searchParams;
  assert.deepEqual(q.getAll("api_key_ids"), ["key_tether", "key_old"]);
  assert.equal(q.get("bucket_width"), "1d");
  assert.deepEqual(q.getAll("group_by"), ["line_item", "api_key_id"]);
  assert.equal(Number(q.get("start_time")), today - 29 * DAY);
});

test("no Admin key, and a refused one", async () => {
  const o = fakeOpenAI();
  assert.deepEqual(await fetchOpenAISpend({ keys: async () => ({ api: API_KEY, admin: null }), fetch: o.fetch, now: () => now, ...memory() }), { status: "no_admin_key" });
  assert.equal(o.seen.length, 0);
  const refused = (async () => new Response(JSON.stringify({ error: { message: "Incorrect API key" } }), { status: 401 })) as unknown as typeof fetch;
  const r = await fetchOpenAISpend({ keys: async () => ({ api: API_KEY + "Z", admin: "sk-admin-y" }), fetch: refused, now: () => now, ...memory() });
  assert.equal(r.status, "error");
  assert.match((r as any).error, /refused the Admin key/);
});
