import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { configureSpend, recordVoice, recordSpeech, recordTranscription, spendSummary, mp3Seconds, PRICES } from "../src/spend.ts";

test("prices each call and keeps the largest voice usage", () => {
  configureSpend(new DatabaseSync(":memory:"));
  const now = Date.now();
  recordVoice("voice:a", "gpt-live-1.2", now, 60);
  recordVoice("voice:a", "gpt-live-1.2", now, 120, 60);
  recordVoice("voice:a", "gpt-live-1.2", now, 90); // an older, smaller figure does not win
  recordTranscription("d:1", "gpt-transcribe", 120);
  recordSpeech("s:1", "gpt-4o-mini-tts", 4000, 60);
  const s = spendSummary();
  const all = s.periods.find((p) => p.key === "all")!;
  assert.equal(all.total.count, 3);
  assert.ok(Math.abs(all.by.voice.usd - (2 * PRICES.live_per_min + PRICES.live_video_per_min)) < 1e-9);
  assert.ok(Math.abs(all.by.dictation.usd - 2 * PRICES.transcribe_per_min) < 1e-9);
  assert.ok(Math.abs(all.by.read_aloud.usd - (1000 * 0.6 + 1250 * 12) / 1e6) < 1e-9);
  assert.equal(s.periods.find((p) => p.key === "today")!.total.count, 3);
  assert.equal(s.days.length, 30);
  assert.ok(Math.abs(s.days[29].usd - all.total.usd) < 1e-9);
  assert.equal(s.since, now);
});

test("reads the length of an MP3 from its first frame", () => {
  // MPEG-1 Layer III, 64 kbit/s: FF FB 50 ..
  const head = new Uint8Array([0xff, 0xfb, 0x50, 0xc4, 0, 0, 0]);
  assert.equal(mp3Seconds(head, 8000), 1);
  assert.equal(mp3Seconds(new Uint8Array([1, 2, 3, 4]), 100), null);
});
