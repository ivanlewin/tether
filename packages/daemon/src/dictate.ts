// Dictation (the web app's microphone button): speech to text only, into the message box. Nothing
// is sent and no agent hears it; voice mode (talk.ts) is the two-way conversation. A browser records
// with its own microphone and gives the audio here; the VS Code tab cannot use the microphone, so
// there the daemon records with the Mac's (macaudio.ts). The key stays in the daemon (voice.ts).
import { readKey } from "./voice.ts";
import { MacAudio } from "./macaudio.ts";
import { randomUUID } from "node:crypto";
import { recordTranscription } from "./spend.ts";

const MODEL = process.env.TETHER_TRANSCRIBE_MODEL ?? "gpt-transcribe";
// The API's limit for one file.
export const MAX_AUDIO = 25 * 1024 * 1024;
// The Mac helper gives PCM16LE mono at 24 kHz. 8 minutes of it stays under MAX_AUDIO.
const RATE = 24000;
const MAX_SECONDS = 8 * 60;

export class DictateError extends Error {
  code: "bad_request" | "no_key" | "upstream" | "mic";
  constructor(code: DictateError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

// The words in the audio. type: the file's MIME type (audio/webm, audio/mp4, audio/wav…).
// seconds: the recording's length, for the spend meter (spend.ts), when OpenAI gives none.
export async function transcribe(audio: Buffer, type: string, seconds?: number): Promise<string> {
  if (!audio.length) throw new DictateError("bad_request", "No audio.");
  if (audio.length > MAX_AUDIO) throw new DictateError("bad_request", "The recording is too long.");
  const key = await readKey();
  if (!key) throw new DictateError("no_key", "Dictation needs an OpenAI API key. Run `tether set-openai-key`.");
  const ext = { "audio/webm": "webm", "audio/ogg": "ogg", "audio/mp4": "m4a", "audio/mpeg": "mp3", "audio/wav": "wav" }[type.split(";")[0].trim()] ?? "webm";
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(audio)], { type }), `dictation.${ext}`);
  form.append("model", MODEL);
  // The person speaks Spanish and English.
  if (MODEL === "gpt-transcribe") {
    form.append("languages[]", "es");
    form.append("languages[]", "en");
  }
  const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: { authorization: `Bearer ${key}` },
    body: form,
    signal: AbortSignal.timeout(120_000),
  });
  const body = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) throw new DictateError("upstream", `OpenAI could not transcribe the recording: ${body?.error?.message ?? `HTTP ${res.status}`}`);
  const billed = body?.usage?.type === "duration" && typeof body.usage.seconds === "number" ? body.usage.seconds : null;
  recordTranscription(`dictation:${randomUUID()}`, MODEL, billed ?? (seconds && seconds > 0 ? seconds : audio.length / 4000)); // else about 32 kbit/s
  return typeof body.text === "string" ? body.text.trim() : "";
}

// --- The Mac's microphone (the VS Code tab) --------------------------------------------------------

let rec: { mic: MacAudio; chunks: Buffer[]; bytes: number; ended: string | null; timer: NodeJS.Timeout } | null = null;

// Starts to record. A live voice conversation in the VS Code tab uses the same microphone: the
// helper allows one, so the page does not offer dictation while the voice is on.
export function startMacDictation(): Promise<void> {
  cancelMacDictation();
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let ready = false;
    const r = {
      chunks,
      bytes: 0,
      ended: null as string | null,
      // A recording that nobody stops: the microphone goes off after the limit; stop still gives the text.
      timer: setTimeout(() => r.mic.close(), MAX_SECONDS * 1000),
      mic: null as unknown as MacAudio,
    };
    try {
      r.mic = new MacAudio({
        onMic: (b64) => {
          const b = Buffer.from(b64, "base64");
          r.chunks.push(b);
          r.bytes += b.length;
        },
        onReady: () => {
          ready = true;
          resolve();
        },
        onLevel: () => {},
        onEnd: (why) => {
          clearTimeout(r.timer);
          r.ended = why ?? "";
          if (!ready) reject(new DictateError("mic", why ?? "The microphone did not start."));
        },
      });
    } catch (e) {
      clearTimeout(r.timer);
      return reject(new DictateError("mic", e instanceof Error ? e.message : String(e)));
    }
    rec = r;
  });
}

// Stops the recording and gives its words.
export async function stopMacDictation(): Promise<string> {
  const r = rec;
  if (!r) throw new DictateError("bad_request", "No dictation is recording.");
  rec = null;
  clearTimeout(r.timer);
  r.mic.close();
  if (r.ended && !r.bytes) throw new DictateError("mic", r.ended);
  return transcribe(wav(Buffer.concat(r.chunks, r.bytes)), "audio/wav", r.bytes / (RATE * 2));
}

export function cancelMacDictation() {
  if (!rec) return;
  clearTimeout(rec.timer);
  rec.mic.close();
  rec = null;
}

function wav(pcm: Buffer): Buffer {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0, "latin1");
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write("WAVEfmt ", 8, "latin1");
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(RATE, 24);
  h.writeUInt32LE(RATE * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36, "latin1");
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}
