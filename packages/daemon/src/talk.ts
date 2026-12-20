// A voice conversation with Claude Code. GPT-Live is the voice: it listens, takes turns, lets the
// person interrupt, and speaks. Claude Code is the agent: every real request is delegated to it,
// through the same run as the web app's text (runner.ts), so voice and text share one session.
//
//   browser ──WebRTC audio──► GPT-Live ──session.delegation.created──► daemon (sideband WebSocket)
//      ▲                          ▲                                       │ the person's words since
//      │ SSE: heard, session,     │ commentary (spoken) / thinking (quiet)  ▼ the last delegation
//      └── ended ─────────────────┴──────────────────────────── runner.ts (one run per session)
//
// See DESIGN.md, "Voice".
import type { ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { existsSync } from "node:fs";
import type { Ask, ClaudeEvent } from "./claude.ts";
import { createWebrtcSession, prepareConnection, Sideband, LiveError, clip, type LiveEvent } from "./gptlive.ts";
import { subscribe, interrupt, answer } from "./runner.ts";
import { rootOf, partFor, conversationSelection, conversationState, conversationHolder, workingPart, sendInConversation } from "./conversation.ts";
import { VOICE_MARK } from "./transcript.ts";
import { enqueue } from "./queue.ts";
import { selectionOf, type Selection } from "./selection.ts";
import { MacAudio } from "./macaudio.ts";
import { recordVoice } from "./spend.ts";
import { saveAttachment, type Attachment } from "./attach.ts";

const LIVE_MODEL = process.env.TETHER_LIVE_MODEL ?? "gpt-live-1.2";
// The voices that GPT-Live accepts (tested 2026-12-02, and on gpt-live-1.2 2026-12-18; others answer
// "Voice session access denied").
export const VOICES = ["marin", "cedar", "alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse"];
export const DEFAULT_VOICE = VOICES.includes(process.env.TETHER_VOICE ?? "") ? process.env.TETHER_VOICE! : "marin";
// Transcript fragments can arrive just after the delegation event.
const SETTLE_MS = 500;
// A fragment that starts this long after the delegation mark belongs to the next request.
const SLACK_MS = 300;
// Quiet progress for GPT-Live at most this often, so it can answer "what is it doing?".
const PROGRESS_MS = 4000;
const HISTORY = 300;
// How long a request waits for the page's picture of the shared screen.
const FRAME_WAIT_MS = 1500;

const YES = /^\W*(yes|yeah|yep|sure|ok(ay)?|go( ahead)?|do it|allow( it)?|approve[d]?|fine|s[ií]|dale|ok dale|hazlo|adelante|claro|perfecto|de una)\b/i;
const NO = /^\W*(no|nope|don'?t|do not|deny|stop|cancel|wait|nah|negativo|para|par[aá]|detente|cancela|no lo hagas|esper[aá])\b/i;
const STOP = /^\W*(stop|cancel|abort|wait|hold on|para|par[aá]|detente|cancel[aá]|esper[aá]|basta|frena)\b/i;

export type TalkTarget = { cwd: string; session_id?: string; title?: string; voice?: string } & Selection;

// The conversation (its root session); the picker's agent gets the work (conversation.ts).
function resolveTarget(target: TalkTarget): TalkTarget {
  if (!existsSync(target.cwd)) throw new Error(`${target.cwd} does not exist.`);
  const previous = target.session_id ? conversationSelection(target.session_id) : selectionOf(undefined);
  return { ...target, agent: target.agent ?? previous.agent, model: target.model === undefined ? previous.model : target.model };
}

const voiceOf = (t: TalkTarget) => (VOICES.includes(t.voice ?? "") ? t.voice! : DEFAULT_VOICE);

// What the GPT-Live session gets from the target. A ticket made for one target cannot serve another.
function targetKey(t: TalkTarget): string {
  return JSON.stringify([t.cwd, t.session_id ? rootOf(t.session_id) : null, t.title ?? null, t.agent ?? null, voiceOf(t)]);
}

// The person talks to Claude, not to an assistant in between: the voice speaks as Claude, in the
// first person, and the work that Claude Code does is its own work.
function liveSession(t: TalkTarget) {
  const project = basename(t.cwd);
  const resume = !!t.session_id;
  const instructions = `You are ${t.agent === "codex" ? "Codex" : t.agent === "agy" ? "Gemini" : "Claude"}, the coding agent that works with the person on their computer. You talk with them by voice.
Project: ${project}. ${resume ? `Session: "${t.title ?? "an earlier session"}" (continued).` : "A new session."}

You do your work (read and change code, run commands, look things up, make plans) through the delegation tool. Results of a delegation are your own work.

Speak as yourself, in the first person: "I found…", "I changed…", "I need to know…". Never say or suggest that someone else does the work. Never mention delegation, a tool, an agent, an assistant, "Claude Code" as someone else, or that you ask, pass on or check with anyone.

Delegate whenever the person:
- asks for anything about the code, the project, files, git, commands, tests, bugs, plans or explanations;
- answers one of your questions or permission requests (yes, no, an option, more details);
- asks you to stop, cancel or change what you are doing;
- asks what you are doing and you have no recent update.
When you delegate, say nothing. Do not announce the work, and do not say that you will tell them later. Never make up results or details.

When a result of your work arrives:
- Say it briefly and naturally, in the person's language, in the first person. One to three sentences.
- Do not read code, file paths, ids, commands or long lists aloud. Say that the details are on screen, and offer more.
- If you need their permission or an answer, ask clearly and wait. Then delegate their answer.

You may answer small talk and questions about this conversation directly. Keep every turn short: the person can interrupt you at any time.`;
  return { model: LIVE_MODEL, instructions, delegation: { type: "client" }, audio: { output: { voice: voiceOf(t) } } };
}

// Instant Connect (WebRTC): tickets made before the person presses the mic, by our own id.
const PREPARED_MAX = 20;
const prepared = new Map<string, { key: string; expires_at: number }>();

export async function prepareTalk(target: TalkTarget, sdp: string): Promise<{ prep_id: string; sdp: string; expires_at: number }> {
  const t = resolveTarget(target);
  const ticket = await prepareConnection(liveSession(t), sdp);
  const prep_id = randomUUID();
  for (const [id, p] of prepared) if (p.expires_at * 1000 < Date.now() || prepared.size >= PREPARED_MAX) prepared.delete(id);
  prepared.set(prep_id, { key: targetKey(t), expires_at: ticket.expires_at });
  return { prep_id, sdp: ticket.sdp, expires_at: ticket.expires_at };
}

type Delta = { text: string; start_ms: number; end_ms: number };
type Wire = { seq: number; type: string; [k: string]: unknown };

const talks = new Map<string, Talk>();

export function getTalk(id: string): Talk | undefined {
  return talks.get(id);
}

// A live voice conversation on this session (or its conversation): its folder must not change.
export function talkOn(session_id: string): boolean {
  const root = rootOf(session_id);
  return [...talks.values()].some((t) => t.uses(root));
}

export class Talk {
  readonly id = randomUUID();
  live_id: string | null = null;
  private target: TalkTarget;
  private sideband: Sideband;
  // null until the first request of a new session.
  private session_id: string | null;
  private unwatch: (() => void) | null = null;
  // Questions and permission requests that the person answered by voice (the rest: on screen).
  private answeredByVoice = new Set<string>();
  private input: Delta[] = [];
  private inputCursor = -1;
  private current: string | null = null;
  private progress: string[] = [];
  private progressAt = 0;
  private progressTimer: NodeJS.Timeout | null = null;
  private history: Wire[] = [];
  // The Mac's microphone and speaker, when the page cannot use its own (the VS Code tab).
  private mac: MacAudio | null = null;
  private seq = 0;
  private clients = new Set<ServerResponse>();
  private ended = false;
  // Set when the person stops Claude Code; the turn's "stopped early" result is then not spoken.
  private stopping = false;
  // The screen that the person shares (WebRTC video, gpt-live-1.2): GPT-Live sees it live, and
  // each new request to the agent gets a picture of it (the page sends one when asked).
  private screen = false;
  private frameSeq = 0;
  private frameWaits = new Map<number, (jpeg: Buffer | null) => void>();
  // Delegations are handled one at a time, in order.
  private chain: Promise<void> = Promise.resolve();
  // The OpenAI spend meter (spend.ts): GPT-Live's billed seconds (null until it gives them), and the
  // time with a shared screen (video costs more).
  private startedAt = Date.now();
  private usageSeconds: number | null = null;
  private videoSeconds = 0;
  private screenSince: number | null = null;

  constructor(target: TalkTarget) {
    this.target = resolveTarget(target);
    this.session_id = target.session_id ? rootOf(target.session_id) : null;
    this.sideband = new Sideband(
      (e) => this.onLive(e),
      (why) => this.end(`The voice connection closed: ${why}`),
    );
  }

  // sdp: WebRTC from the browser, which has the microphone. prepared: the same, with a ticket that
  // the page made before (Instant Connect); the page sends the session's id to attach() once it
  // starts. native: the Mac's own microphone and speaker through tether-audio, over GPT-Live's
  // WebSocket (macaudio.ts).
  async start(how: { sdp: string } | { prepared: string } | { native: true }): Promise<{ talk_id: string; live_id: string | null; sdp?: string }> {
    if ("prepared" in how) {
      // A ticket serves once, and only the target it was made for. The page then starts as before.
      const p = prepared.get(how.prepared);
      prepared.delete(how.prepared);
      if (!p || p.key !== targetKey(this.target) || p.expires_at * 1000 < Date.now() + 30_000) throw new LiveError("stale_ticket", "The prepared voice connection does not fit this conversation.");
    }
    // One live voice at a time, in all pages and windows: a new one ends the others (their pages
    // show why). It happens before the new GPT-Live session, so two never talk at once.
    for (const t of talks.values()) if (t !== this && !t.ended) t.end("Another voice conversation started.");
    // In the list at once: a second start at the same moment sees this one and ends it.
    talks.set(this.id, this);
    const { cwd } = this.target;
    const resume = this.session_id;
    if (resume) {
      // A session that is idle in VS Code moves here at the first request (the handoff); one that
      // is at work there, or open in a terminal, cannot.
      const p = conversationHolder(resume);
      if (p && !(p.entrypoint === "claude-vscode" && p.status === "idle")) {
        throw new Error(p.entrypoint === "claude-vscode" ? "Claude Code works on this session in VS Code. Start the voice when it finishes." : "This session is open in a terminal. Close it there first.");
      }
    }
    const project = basename(cwd);
    const session = liveSession(this.target);
    const voice = session.audio.output.voice;
    let answer: string | undefined;
    if ("sdp" in how) {
      const created = await createWebrtcSession(session, how.sdp);
      this.live_id = created.id;
      answer = created.sdp;
      await this.sideband.attach(created.id);
    } else if ("native" in how) {
      // The audio helper starts while GPT-Live starts; the microphone's first audio waits for it.
      try {
        this.mac = new MacAudio({
          onMic: (b) => this.sideband.audio(b),
          onReady: () => this.emit({ type: "audio", state: "ready" }),
          onLevel: (mic, out) => this.broadcast({ type: "level", mic, out }),
          onNotice: (message) => {
            this.log(`audio: ${message}`);
            this.emit({ type: "notice", message });
          },
          onEnd: (why) => this.end(why ?? "The audio stopped."),
        });
      } catch (e) {
        this.end(e instanceof Error ? e.message : String(e));
        throw e;
      }
      this.live_id = await this.sideband.start({ ...session, audio: { ...session.audio, format: { type: "audio/pcm", rate: 24000 } } });
    }
    if (resume) this.watch(partFor(resume, this.target.agent ?? "claude") ?? resume);
    this.log(`started in ${cwd} (voice ${voice}, ${"native" in how ? "Mac audio" : "prepared" in how ? "WebRTC, prepared" : "WebRTC"})`);
    this.emit({ type: "started", cwd, project, session_id: resume, live_model: LIVE_MODEL });
    return { talk_id: this.id, live_id: this.live_id, sdp: answer };
  }

  // Instant Connect: the page read the session's id from session.started. Attaching replays the
  // last 3 seconds, so nothing said before is lost.
  async attach(live_id: string) {
    if (this.ended || this.live_id) throw new LiveError("bad_request", "This voice conversation has a session already.");
    this.live_id = live_id;
    this.log(`attached to ${live_id}`);
    await this.sideband.attach(live_id);
  }

  // --- GPT-Live ----------------------------------------------------------------------------------

  private onLive(e: LiveEvent) {
    switch (e.type) {
      case "session.input_transcript.delta":
        this.input.push({ text: e.delta ?? "", start_ms: e.start_ms ?? 0, end_ms: e.end_ms ?? 0 });
        if (this.input.length > 2000) this.input.splice(0, 1000);
        // With WebRTC the page reads the captions from its data channel; with Mac audio, from here.
        if (this.mac) this.broadcast({ type: "caption", who: "you", delta: e.delta ?? "" });
        break;
      case "session.output_transcript.delta":
        if (this.mac) this.broadcast({ type: "caption", who: "voice", delta: e.delta ?? "" });
        break;
      case "session.output_audio.delta":
        if (this.mac && e.delta) this.mac.play(Buffer.from(e.delta, "base64"));
        break;
      case "session.delegation.created":
        if (e.delegation?.target === "client") {
          const { id } = e.delegation;
          const at = typeof e.offset_ms === "number" ? e.offset_ms : Infinity;
          this.chain = this.chain.then(() => this.delegated(id, at)).catch((err) => this.emit({ type: "error", message: String(err) }));
        }
        break;
      case "error":
        // The page shows GPT-Live's errors from its own data channel.
        console.error(`talk ${this.id}: GPT-Live: ${e.error?.message ?? JSON.stringify(e)}`);
        break;
      case "session.usage.updated":
        this.meter(e.usage);
        break;
      case "session.closed":
        this.meter(e.usage);
        if (e.usage) this.log(`usage: ${JSON.stringify(e.usage)}`);
        this.end(`The voice session ended (${e.reason ?? "closed"}).`);
        break;
    }
  }

  // GPT-Live says that work is needed, but not what: the task is what the person said between the
  // last delegation and this one (offset_ms marks where this one was made).
  private async delegated(delegation_id: string, offset_ms: number) {
    this.current = delegation_id;
    // The picture is taken now, while the words settle: it shows what the person looked at.
    const frame = this.screen ? this.grabFrame() : Promise.resolve(null);
    await new Promise((r) => setTimeout(r, SETTLE_MS));
    const fresh = this.input.filter((d) => d.end_ms > this.inputCursor && d.start_ms <= offset_ms + SLACK_MS);
    const text = fresh.map((d) => d.text).join("").replace(/\s+/g, " ").trim();
    if (fresh.length) this.inputCursor = Math.max(...fresh.map((d) => d.end_ms));
    if (!text) {
      this.sideband.thinking("No new words from the person reached your work. Ask them to say it again.", delegation_id);
      return;
    }
    this.emit({ type: "heard", text });
    this.log(`heard: ${clip(text, 200)}`);

    const id = this.session_id;
    const state = id ? conversationState(id) : null;
    const ask = state?.asks[0];
    if (id && ask) return this.answerByVoice(workingPart(id, ask.id) ?? id, ask, text, delegation_id);
    if (id && state?.busy && STOP.test(text)) {
      this.stopping = true;
      await interrupt(workingPart(id) ?? id);
      this.sideband.commentary("You stopped what you were doing.", delegation_id);
      return;
    }
    const queued = !!state?.busy;
    try {
      const selected = { agent: this.target.agent, model: this.target.model };
      const jpeg = await frame;
      const attachments: Attachment[] = jpeg ? [saveAttachment("screen.jpg", "image/jpeg", jpeg)] : [];
      if (jpeg) this.log(`with a picture of the screen (${Math.round(jpeg.length / 1024)} KB)`);
      if (id && queued) enqueue(id, this.target.cwd, VOICE_MARK + text, attachments, selected);
      const sid = id && queued ? id : await sendInConversation({ cwd: this.target.cwd, session_id: id ?? undefined, text: VOICE_MARK + text, attachments, ...selected });
      // Follow the session that got the work (another agent of the conversation has its own).
      if (!queued) this.watch(sid);
      if (!id) {
        this.session_id = sid;
        this.emit({ type: "session", session_id: sid });
      }
    } catch (e) {
      this.log(`send failed: ${e instanceof Error ? e.message : String(e)}`);
      this.sideband.commentary(`You could not start that work: ${e instanceof Error ? e.message : String(e)}`, delegation_id);
      return;
    }
    if (queued) this.sideband.thinking(`You are still on the earlier request. This one comes next: "${clip(text, 300)}"`, delegation_id);
  }

  private watch(id: string) {
    this.unwatch?.();
    this.unwatch = subscribe(id, (e) => this.onClaude(e));
  }

  private answerByVoice(id: string, ask: Ask, text: string, delegation_id: string) {
    this.answeredByVoice.add(ask.id);
    if (ask.kind === "question") {
      answer(id, ask.id, true, text);
      this.sideband.thinking("Their answer is in. You continue the work.", delegation_id);
      return;
    }
    const allow = YES.test(text) && !NO.test(text);
    answer(id, ask.id, allow, allow ? undefined : text);
    this.sideband.thinking(allow ? `They allowed it: ${ask.what}. You continue.` : `They did not allow it. Their words: "${clip(text, 300)}"`, delegation_id);
  }

  // --- Claude Code -------------------------------------------------------------------------------

  private onClaude(e: ClaudeEvent) {
    if (this.ended) return;
    const d = this.current;
    switch (e.type) {
      case "tool":
        this.progress.push(e.what);
        this.flushProgress();
        break;
      case "text":
        // Text between tool calls; the final text comes with "done".
        // Not flushed on its own: when it is the final text, "done" follows at once.
        this.progress.push(`says: ${clip(e.text, 400)}`);
        break;
      case "ask":
        if (e.ask.kind === "permission") {
          this.sideband.commentary(`You need permission to ${e.ask.what}. Ask the person, in your own words, whether you may.`, d);
        } else {
          const qs = e.ask.questions.map((q) => `${q.question}${q.options.length ? ` Options: ${q.options.join("; ")}.` : ""}`).join(" ");
          this.sideband.commentary(`You need an answer from the person: ${qs}`, d);
        }
        break;
      case "asked":
        // The person answered on screen.
        if (!this.answeredByVoice.delete(e.id)) this.sideband.thinking(e.allowed ? "They answered on screen. You continue." : "The person denied it on screen.", d);
        break;
      case "done":
        this.log(`done (${e.ok ? "ok" : e.error}): ${clip(e.text, 120)}`);
        this.progress = [];
        if (this.stopping && !e.ok) break;
        this.sideband.commentary(
          e.ok ? `Your work is done. Your result, to tell in the first person as your own: ${speakable(e.text) || "(no text)"}` : `Your work stopped early (${e.error}). ${speakable(e.text)}`,
          d,
        );
        break;
      case "error":
        this.sideband.commentary(`You hit an error: ${clip(e.message, 300)}`, d);
        break;
      case "idle":
        this.stopping = false;
        break;
      case "closed":
        // The run ended (idle, or VS Code took the session back). The next request resumes it.
        break;
    }
  }

  private flushProgress() {
    if (this.progressTimer) return;
    const wait = Math.max(0, this.progressAt + PROGRESS_MS - Date.now());
    this.progressTimer = setTimeout(() => {
      this.progressTimer = null;
      if (!this.progress.length) return;
      this.progressAt = Date.now();
      const items = this.progress.splice(0);
      this.sideband.thinking(`You are working on it. Your latest steps: ${items.slice(-6).join("; ")}. No result yet.`, this.current);
    }, wait);
  }

  // --- The page ----------------------------------------------------------------------------------

  private log(line: string) {
    console.log(`talk ${this.id.slice(0, 8)} ${this.session_id?.slice(0, 8) ?? "new"}: ${line.replace(/\s+/g, " ")}`);
  }

  subscribe(res: ServerResponse, after = 0) {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    for (const w of this.history) if (w.seq > after) res.write(sse(w));
    this.clients.add(res);
    res.on("close", () => this.clients.delete(res));
  }

  // The page started or stopped sharing its screen. GPT-Live gets the fact, and it says so when
  // a result arrives, so it does not describe a screen it no longer sees.
  setScreen(on: boolean, label?: string) {
    if (this.screen === on) return;
    this.screen = on;
    if (on) this.screenSince = Date.now();
    else if (this.screenSince) {
      this.videoSeconds += (Date.now() - this.screenSince) / 1000;
      this.screenSince = null;
    }
    this.log(on ? `screen shared${label ? ` (${clip(label, 80)})` : ""}` : "screen no longer shared");
    if (!on) for (const done of this.frameWaits.values()) done(null);
    this.sideband.thinking(
      on
        ? `The person now shares their screen${label ? ` (${clip(label, 80)})` : ""}. You see it live. You may answer simple questions about what you see yourself. Delegate work about it as usual: your work gets a picture of the screen with each request.`
        : "The person stopped sharing their screen. You do not see it any more; earlier pictures are history.",
      null,
    );
  }

  // A picture of the shared screen, from the page (JPEG), for request n.
  frame(n: number, jpeg: Buffer | null) {
    this.frameWaits.get(n)?.(jpeg);
  }

  private grabFrame(): Promise<Buffer | null> {
    const n = ++this.frameSeq;
    return new Promise((resolve) => {
      const done = (jpeg: Buffer | null) => {
        clearTimeout(timer);
        this.frameWaits.delete(n);
        resolve(jpeg);
      };
      const timer = setTimeout(() => done(null), FRAME_WAIT_MS);
      this.frameWaits.set(n, done);
      this.broadcast({ type: "frame", n });
    });
  }

  // Mac audio only: the microphone on or off (GPT-Live then hears silence).
  mute(on: boolean): boolean {
    if (!this.mac) return false;
    this.sideband.send(on ? "session.input_audio.mute" : "session.input_audio.unmute");
    return true;
  }

  // Live state that a page needs only while it is open (levels, captions): not kept for replay.
  private broadcast(e: { type: string; [k: string]: unknown }) {
    const line = `data: ${JSON.stringify({ seq: 0, ...e })}\n\n`;
    for (const c of this.clients) c.write(line);
  }

  private emit(e: { type: string; [k: string]: unknown }) {
    const w: Wire = { seq: ++this.seq, ...e };
    this.history.push(w);
    if (this.history.length > HISTORY) this.history.splice(0, this.history.length - HISTORY);
    for (const c of this.clients) c.write(sse(w));
  }

  // GPT-Live's usage is cumulative (usage.seconds). Before it gives any, the time since the press.
  private meter(usage?: { seconds?: unknown }) {
    if (typeof usage?.seconds === "number") this.usageSeconds = Math.max(this.usageSeconds ?? 0, usage.seconds);
    const video = this.videoSeconds + (this.screenSince ? (Date.now() - this.screenSince) / 1000 : 0);
    recordVoice(`voice:${this.id}`, LIVE_MODEL, this.startedAt, this.usageSeconds ?? (Date.now() - this.startedAt) / 1000, video);
  }

  uses(root: string): boolean {
    return !this.ended && this.session_id === root;
  }

  end(reason = "Ended.") {
    if (this.ended) return;
    this.ended = true;
    // A session that did not start costs nothing.
    if (this.live_id || this.usageSeconds !== null) this.meter();
    this.sideband.close();
    this.mac?.close();
    // The run stays: a running turn finishes, and the person can go on by text.
    this.unwatch?.();
    this.emit({ type: "ended", reason, session_id: this.session_id });
    this.log(`ended: ${reason}`);
    setTimeout(() => {
      for (const c of this.clients) c.end();
      talks.delete(this.id);
    }, 60_000);
  }
}

function sse(w: Wire): string {
  return `id: ${w.seq}\ndata: ${JSON.stringify(w)}\n\n`;
}

// Markdown for the eye becomes text for the ear; the full reply stays on screen.
function speakable(md: string): string {
  return clip(
    md
      .replace(/```[\s\S]*?```/g, " (code on screen) ")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/^\s{0,3}#{1,6}\s+/gm, "")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/^\s*[-*]\s+/gm, "- ")
      .replace(/\n{2,}/g, "\n")
      .trim(),
  );
}
