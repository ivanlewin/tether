// GPT-Live (OpenAI) over WebRTC: the browser sends its SDP offer through the daemon, which creates
// the session with the API key and then attaches a server-side WebSocket to the same session to
// receive delegations and send Claude Code's updates. See DESIGN.md, "Voice".
import { readKey } from "./voice.ts";

const API = "https://api.openai.com/v1/live/sessions";
const TIMEOUT_MS = 20_000;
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
    const ws = new WebSocket(`wss://api.openai.com/v1/live/sessions/${encodeURIComponent(session_id)}/attach`, {
      headers: { authorization: `Bearer ${await key()}` },
    } as any);
    this.ws = ws;
    ws.onopen = () => {
      for (const m of this.queue.splice(0)) ws.send(m);
    };
    ws.onmessage = (m) => {
      let e: LiveEvent;
      try {
        e = JSON.parse(String(m.data));
      } catch {
        return;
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
