// Read aloud (the web app's message actions): OpenAI's speech model reads a reply in the voice the
// person picked for voice mode. The key stays in the daemon (voice.ts); the page gets only the
// audio. The page sends a long reply in parts (web/app.js readAloud).
import { readKey } from "./voice.ts";
import { VOICES, DEFAULT_VOICE } from "./talk.ts";
import { randomUUID } from "node:crypto";
import { recordSpeech, mp3Seconds } from "./spend.ts";

const MODEL = process.env.TETHER_SPEECH_MODEL ?? "gpt-4o-mini-tts";
// The API's own limit for one request.
const MAX_INPUT = 4096;
const INSTRUCTIONS =
  "Read this chat reply aloud to the person who asked for it, in a natural, calm and clear voice, at a normal pace. Speak in the language of the text.";

export class SpeechError extends Error {
  code: "bad_request" | "no_key" | "upstream";
  constructor(code: SpeechError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

// The audio (MP3) as OpenAI streams it. signal: the page went away or stopped reading.
export async function speech(text: unknown, voice: unknown, signal: AbortSignal): Promise<ReadableStream<Uint8Array>> {
  if (typeof text !== "string" || !text.trim()) throw new SpeechError("bad_request", "text is required.");
  if (text.length > MAX_INPUT) throw new SpeechError("bad_request", `text is longer than ${MAX_INPUT} characters.`);
  const key = await readKey();
  if (!key) throw new SpeechError("no_key", "Read aloud needs an OpenAI API key. Run `tether set-openai-key`.");
  const res = await fetch("https://api.openai.com/v1/audio/speech", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    signal,
    body: JSON.stringify({
      model: MODEL,
      voice: typeof voice === "string" && VOICES.includes(voice) ? voice : DEFAULT_VOICE,
      input: text,
      instructions: INSTRUCTIONS,
      response_format: "mp3",
    }),
  });
  if (!res.ok || !res.body) {
    const body = (await res.json().catch(() => ({}))) as any;
    throw new SpeechError("upstream", `OpenAI could not read the reply aloud: ${body?.error?.message ?? `HTTP ${res.status}`}`);
  }
  return metered(res.body, text);
}

// The audio passes through unchanged; at its end (or when the page stops it) its length goes to
// the spend meter (spend.ts). Without a frame header, 150 words a minute.
function metered(body: ReadableStream<Uint8Array>, text: string): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const ref = `speech:${randomUUID()}`;
  let head = new Uint8Array(0);
  let bytes = 0;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    const words = text.split(/\s+/).filter(Boolean).length;
    const seconds = bytes ? (mp3Seconds(head, bytes) ?? (words / 150) * 60) : 0;
    recordSpeech(ref, MODEL, text.length, seconds);
  };
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      try {
        const r = await reader.read();
        if (r.done) {
          finish();
          return c.close();
        }
        if (head.length < 4096) head = Buffer.concat([head, r.value]).subarray(0, 4096);
        bytes += r.value.length;
        c.enqueue(r.value);
      } catch (e) {
        finish();
        c.error(e);
      }
    },
    cancel(why) {
      finish();
      return reader.cancel(why);
    },
  });
}
