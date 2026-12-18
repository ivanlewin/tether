// GPT-Live (OpenAI) over WebRTC: the browser sends its SDP offer through the daemon, which makes a
// connection ticket (Instant Connect) or a session with the API key, and then attaches a server-side
// WebSocket to the same session to receive delegations and send Claude Code's updates. See
// DESIGN.md, "Voice".
import { readKey } from "./voice.ts";

const API = "https://api.openai.com/v1/live/sessions";
const CONNECTIONS = "https://api.openai.com/v1/live/connections";
const TIMEOUT_MS = 20_000;
// 3 s of 40 ms microphone pieces.
const AUDIO_WAIT = 75;
// GPT-Live limits each append to 500 tokens; this many characters stays under it.
export const MAX_APPEND_CHARS = 1800;

export class LiveError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

async function key(): Promise<string> {
  const k = await readKey();
  if (!k) throw new LiveError("no_key", "No OpenAI API key. Run `tether set-openai-key` in a terminal.");
  return k;
}

export async function createWebrtcSession(session: Record<string, unknown>, sdp: string): Promise<{ id: string; sdp: string }> {
  const res = await fetch(API, {
    method: "POST",
    headers: { authorization: `Bearer ${await key()}`, "content-type": "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
    body: JSON.stringify({ session, transport: { type: "webrtc", sdp } }),
  });
  const body = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) {
    const msg = body?.error?.message ?? `OpenAI returned ${res.status}.`;
    throw new LiveError(res.status === 401 || res.status === 403 ? "bad_key" : "openai_error", `GPT-Live: ${msg}`);
  }
  const id = body?.session?.id ?? body?.id;
  const answer = body?.transport?.sdp ?? body?.sdp;
  if (typeof id !== "string" || typeof answer !== "string") throw new LiveError("openai_error", "GPT-Live returned no session id or SDP answer.");
  return { id, sdp: answer };
}

// Instant Connect: a connection ticket for the page's SDP offer, made before the person presses the
// mic. A ticket costs nothing until the page activates it (it applies the answer, and ICE connects);
// it lasts 5 hours (measured 2026-12-18). The session's id comes later, from session.started on the
// page's data channel. With `session` in the request the session starts by itself.
export async function prepareConnection(session: Record<string, unknown>, sdp: string): Promise<{ id: string; sdp: string; expires_at: number }> {
  const res = await fetch(CONNECTIONS, {
    method: "POST",
    headers: { authorization: `Bearer ${await key()}`, "content-type": "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
    body: JSON.stringify({ session, transport: { type: "webrtc", sdp } }),
  });
  const body = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) {
    const msg = body?.error?.message ?? `OpenAI returned ${res.status}.`;
    throw new LiveError(res.status === 401 || res.status === 403 ? "bad_key" : "openai_error", `GPT-Live: ${msg}`);
  }
  const answer = body?.transport?.sdp;
  if (typeof body?.id !== "string" || typeof answer !== "string" || typeof body?.expires_at !== "number") throw new LiveError("openai_error", "GPT-Live returned no connection ticket.");
  return { id: body.id, sdp: answer, expires_at: body.expires_at };
}

// Mac audio: an open primary WebSocket, made before the person presses the mic, saves its TLS and
// WebSocket handshake (about 0.7 s of the 1.1 s to session.started, measured 2026-12-18). It costs
// nothing until session.start. It is replaced after SPARE_MS, and kept only while a page asked for
// it in the last WARM_MS.
const PRIMARY = "wss://api.openai.com/v1/live/sessions";
const SPARE_MS = 4 * 60_000;
const WARM_MS = 30 * 60_000;
let spare: { ws: WebSocket; at: number } | null = null;
let warmUntil = 0;
let warmTimer: NodeJS.Timeout | null = null;

export function warmLive() {
  warmUntil = Date.now() + WARM_MS;
  if (!warmTimer) refreshSpare().catch(() => {});
}

async function refreshSpare() {
  warmTimer = null;
  if (Date.now() > warmUntil) return dropSpare();
  if (!spare || spare.ws.readyState > WebSocket.OPEN || Date.now() - spare.at > SPARE_MS) {
    dropSpare();
    const k = await readKey();
    if (!k) return;
    const ws = new WebSocket(PRIMARY, { headers: { authorization: `Bearer ${k}` } } as any);
    const mine = { ws, at: Date.now() };
    spare = mine;
    ws.onerror = () => {};
    ws.onclose = () => {
      if (spare === mine) spare = null;
    };
  }
  warmTimer = setTimeout(() => refreshSpare().catch(() => {}), Math.min(SPARE_MS, warmUntil - Date.now()) + 1000);
  warmTimer.unref();
}

function dropSpare() {
  const s = spare;
  spare = null;
  if (s && s.ws.readyState <= WebSocket.OPEN) s.ws.close();
}

// The spare, when it is open and fresh; the next one opens at once for the next conversation.
function takeSpare(): WebSocket | null {
  const s = spare;
  if (!s || s.ws.readyState !== WebSocket.OPEN || Date.now() - s.at > SPARE_MS) return null;
  spare = null;
  if (Date.now() < warmUntil) {
    if (warmTimer) clearTimeout(warmTimer);
    refreshSpare().catch(() => {});
  }
  return s.ws;
}

export type LiveEvent = { type: string; event_id?: string; [k: string]: any };

// The server-side connection to a running session.
export class Sideband {
  private ws: WebSocket | null = null;
  private seen = new Set<string>();
  private queue: string[] = [];
  private n = 0;
  private closed = false;
  private onEvent: (e: LiveEvent) => void;
  private onClose: (why: string) => void;

  constructor(onEvent: (e: LiveEvent) => void, onClose: (why: string) => void) {
    this.onEvent = onEvent;
    this.onClose = onClose;
  }

  async attach(session_id: string) {
    await this.connect(`wss://api.openai.com/v1/live/sessions/${encodeURIComponent(session_id)}/attach`);
  }

  // The primary connection, for audio over the WebSocket (no WebRTC: the Mac's own microphone and
  // speaker, see macaudio.ts). It starts the session and returns its id.
  async start(session: Record<string, unknown>): Promise<string> {
    const started = new Promise<string>((ok, fail) => {
      this.onStarted = ok;
      this.onStartFailed = fail;
    });
    const ws = takeSpare();
    if (ws) this.use(ws);
    else await this.connect(PRIMARY);
    this.send("session.start", { session });
    return Promise.race([started, new Promise<string>((_, b) => setTimeout(() => b(new LiveError("openai_error", "GPT-Live did not start in time.")), TIMEOUT_MS))]);
  }

  // Raw PCM16LE mono 24 kHz, base64. No event id: audio is not acknowledged. The microphone can be
  // ready before session.started: its audio waits (at most AUDIO_WAIT pieces), so no words are lost.
  audio(base64: string) {
    const msg = JSON.stringify({ type: "session.input_audio.append", audio: base64 });
    if (this.live && this.ws?.readyState === WebSocket.OPEN) this.ws.send(msg);
    else if (!this.closed && this.audioWait.push(msg) > AUDIO_WAIT) this.audioWait.shift();
  }

  private live = false;
  private audioWait: string[] = [];
  private onStarted: ((id: string) => void) | null = null;
  private onStartFailed: ((e: Error) => void) | null = null;

  private async connect(url: string) {
    this.use(new WebSocket(url, { headers: { authorization: `Bearer ${await key()}` } } as any));
  }

  private use(ws: WebSocket) {
    this.ws = ws;
    const flush = () => {
      for (const m of this.queue.splice(0)) ws.send(m);
    };
    if (ws.readyState === WebSocket.OPEN) queueMicrotask(flush);
    ws.onopen = flush;
    ws.onmessage = (m) => {
      let e: LiveEvent;
      try {
        e = JSON.parse(String(m.data));
      } catch {
        return;
      }
      if (e.type === "session.started" && !this.live) {
        this.live = true;
        for (const a of this.audioWait.splice(0)) ws.send(a);
      }
      if (e.type === "session.started" && this.onStarted) {
        this.onStarted(e.session?.id);
        this.onStarted = this.onStartFailed = null;
      } else if (e.type === "error" && this.onStartFailed) {
        this.onStartFailed(new LiveError("openai_error", `GPT-Live: ${e.error?.message ?? "error"}`));
        this.onStarted = this.onStartFailed = null;
      }
      // Attaching replays the last 3 seconds.
      if (e.event_id) {
        if (this.seen.has(e.event_id)) return;
        this.seen.add(e.event_id);
      }
      this.onEvent(e);
    };
    ws.onerror = () => {};
    ws.onclose = (ev) => {
      this.onStartFailed?.(new LiveError("openai_error", `GPT-Live closed the connection: ${ev.reason || ev.code}`));
      this.onStarted = this.onStartFailed = null;
      if (this.closed) return;
      this.closed = true;
      this.onClose(ev.reason || `closed (${ev.code})`);
    };
  }

  send(type: string, fields: Record<string, unknown> = {}): string {
    const event_id = `tether_${Date.now().toString(36)}_${++this.n}`;
    const msg = JSON.stringify({ type, event_id, ...fields });
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(msg);
    else if (!this.closed) this.queue.push(msg);
    return event_id;
  }

  // delegation_id null = context for the whole session.
  commentary(content: string, delegation_id: string | null) {
    return this.send("session.commentary.append", { delegation_id, content: clip(content) });
  }
  thinking(content: string, delegation_id: string | null) {
    return this.send("session.thinking.append", { delegation_id, content: clip(content) });
  }
  instructions(content: string, delegation_id: string | null = null) {
    return this.send("session.instructions.append", { delegation_id, content: clip(content) });
  }

  close() {
    if (this.closed) return;
    this.send("session.close");
    // Wait briefly for session.closed, then drop the socket.
    setTimeout(() => this.ws?.close(), 3000);
  }
}

export function clip(s: string, max = MAX_APPEND_CHARS): string {
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}
