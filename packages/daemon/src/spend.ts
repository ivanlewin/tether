// OpenAI spend: what Tether's own calls with the OpenAI key cost (voice, read aloud, dictation).
// OpenAI gives no costs to this key (the costs API needs the api.usage.read scope), so Tether
// counts each call itself and prices it with the list prices below. It counts from the first call
// after this file was added; earlier calls are only in OpenAI's dashboard. See DESIGN.md, "OpenAI
// spend".
import type { DatabaseSync } from "node:sqlite";

// USD list prices, from developers.openai.com/api/docs/pricing (read 2026-12-18).
export const PRICES = {
  // GPT-Live bills by the second: active audio, plus video while the screen is shared. Standby
  // ($0.02/min) is cheaper, but the usage events give one number of seconds, so all of it is priced
  // as active: the figure is at most a little high.
  live_per_min: 0.05,
  live_video_per_min: 0.02,
  // gpt-4o-mini-tts: per 1M tokens. OpenAI gives about $0.015 per minute of audio, so 1250 audio
  // tokens a minute.
  tts_text_per_mtok: 0.6,
  tts_audio_per_mtok: 12,
  tts_audio_tok_per_min: 1250,
  // gpt-transcribe, per minute of audio.
  transcribe_per_min: 0.0045,
};

export type Feature = "voice" | "read_aloud" | "dictation";
export const FEATURES: Feature[] = ["voice", "read_aloud", "dictation"];

let db: DatabaseSync | null = null;

// The table is not part of the index: an index rebuild keeps it.
export function configureSpend(database: DatabaseSync) {
  db = database;
  db.exec(`create table if not exists openai_spend (
    -- One row per call; a voice session updates its row as its usage grows.
    ref text primary key,
    feature text not null,
    model text not null,
    started_at integer not null,
    seconds real not null,
    usd real not null
  );
  create index if not exists openai_spend_at on openai_spend(started_at)`);
}

function put(ref: string, feature: Feature, model: string, started_at: number, seconds: number, usd: number) {
  if (!db || !(usd >= 0) || !Number.isFinite(usd)) return;
  try {
    db.prepare(
      `insert into openai_spend (ref, feature, model, started_at, seconds, usd) values (?, ?, ?, ?, ?, ?)
       on conflict(ref) do update set seconds = max(seconds, excluded.seconds), usd = max(usd, excluded.usd)`,
    ).run(ref, feature, model, started_at, seconds, usd);
  } catch (e) {
    console.error(`spend: ${e instanceof Error ? e.message : String(e)}`);
  }
}

// A voice session's usage so far. GPT-Live's usage is cumulative, so the row only grows.
export function recordVoice(ref: string, model: string, started_at: number, seconds: number, video_seconds = 0) {
  const s = Math.max(0, seconds);
  const v = Math.min(Math.max(0, video_seconds), s);
  put(ref, "voice", model, started_at, s, (s / 60) * PRICES.live_per_min + (v / 60) * PRICES.live_video_per_min);
}

// One read aloud request: the text in, and the audio out (its length in seconds).
export function recordSpeech(ref: string, model: string, chars: number, audio_seconds: number) {
  const textTok = Math.ceil(chars / 4);
  const audioTok = (audio_seconds / 60) * PRICES.tts_audio_tok_per_min;
  put(ref, "read_aloud", model, Date.now(), audio_seconds, (textTok * PRICES.tts_text_per_mtok + audioTok * PRICES.tts_audio_per_mtok) / 1e6);
}

export function recordTranscription(ref: string, model: string, seconds: number) {
  put(ref, "dictation", model, Date.now(), seconds, (seconds / 60) * PRICES.transcribe_per_min);
}

// --- The summary ---------------------------------------------------------------------------------

type Totals = { usd: number; seconds: number; count: number };
export type SpendSummary = {
  since: number | null;
  periods: { key: "today" | "week" | "month" | "all"; label: string; total: Totals; by: Record<Feature, Totals> }[];
  days: { day: string; usd: number }[];
};

const zero = (): Totals => ({ usd: 0, seconds: 0, count: 0 });

export function spendSummary(now = new Date()): SpendSummary {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const from = {
    today,
    week: today - 6 * 86_400_000,
    month: new Date(now.getFullYear(), now.getMonth(), 1).getTime(),
    all: 0,
  };
  const labels = { today: "Today", week: "Last 7 days", month: "This month", all: "All time" };
  const rows = (db?.prepare("select feature, started_at, seconds, usd from openai_spend order by started_at").all() ?? []) as {
    feature: Feature;
    started_at: number;
    seconds: number;
    usd: number;
  }[];
  const periods = (Object.keys(from) as (keyof typeof from)[]).map((key) => {
    const total = zero();
    const by = Object.fromEntries(FEATURES.map((f) => [f, zero()])) as Record<Feature, Totals>;
    for (const r of rows) {
      if (r.started_at < from[key]) continue;
      for (const t of [total, by[r.feature] ?? (by[r.feature] = zero())]) {
        t.usd += r.usd;
        t.seconds += r.seconds;
        t.count++;
      }
    }
    return { key, label: labels[key], total, by };
  });
  // The last 30 days, one bar a day (local time).
  const days: { day: string; usd: number }[] = [];
  for (let i = 29; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    const start = d.getTime();
    const end = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
    days.push({ day: localDay(d), usd: rows.reduce((s, r) => (r.started_at >= start && r.started_at < end ? s + r.usd : s), 0) });
  }
  return { since: rows[0]?.started_at ?? null, periods, days };
}

function localDay(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// --- MP3 length ----------------------------------------------------------------------------------

// The length of an MP3 stream from its byte count and the bitrate of its first frame (OpenAI's
// speech MP3 has one bitrate). null when no frame header is found.
const BITRATES_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const BITRATES_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

export function mp3Seconds(head: Uint8Array, bytes: number): number | null {
  let i = 0;
  // An ID3v2 tag before the first frame.
  if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33 && head.length > 10) {
    i = 10 + ((head[6] << 21) | (head[7] << 14) | (head[8] << 7) | head[9]);
  }
  for (; i + 3 < head.length; i++) {
    if (head[i] !== 0xff || (head[i + 1] & 0xe0) !== 0xe0) continue;
    const version = (head[i + 1] >> 3) & 3; // 3 = MPEG-1, 2 = MPEG-2, 0 = MPEG-2.5
    const layer = (head[i + 1] >> 1) & 3; // 1 = Layer III
    const idx = head[i + 2] >> 4;
    if (version === 1 || layer !== 1 || idx === 0 || idx === 15) continue;
    const kbps = (version === 3 ? BITRATES_V1 : BITRATES_V2)[idx];
    return ((bytes - i) * 8) / (kbps * 1000);
  }
  return null;
}
