// A voice conversation with Claude Code. GPT-Live is the voice: it listens, takes turns, lets the
// person interrupt, and speaks. Claude Code is the agent: every real request is delegated to it.
//
//   browser ──WebRTC audio──► GPT-Live ──session.delegation.created──► daemon (sideband WebSocket)
//      ▲                          ▲                                       │ the person's words since
//      │ SSE: Claude's progress,  │ commentary (spoken) / thinking (quiet)  ▼ the last delegation
//      └── asks, results ─────────┴──────────────────────────────────── ClaudeRun (Agent SDK)
//
// See DESIGN.md, "Voice".
import type { ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { ClaudeRun, type Ask, type ClaudeEvent } from "./claude.ts";
import { createWebrtcSession, Sideband, clip, type LiveEvent } from "./gptlive.ts";
import { liveProcesses, runningPid } from "./live.ts";
import { groups } from "./groups.ts";

const LIVE_MODEL = process.env.TETHER_LIVE_MODEL ?? "gpt-live-1.1";
const VOICE = process.env.TETHER_VOICE ?? "marin";
// Transcript fragments can arrive just after the delegation event.
const SETTLE_MS = 500;
// A fragment that starts this long after the delegation mark belongs to the next request.
const SLACK_MS = 300;
// Quiet progress for GPT-Live at most this often, so it can answer "what is it doing?".
const PROGRESS_MS = 4000;
const HISTORY = 300;

const YES = /^\W*(yes|yeah|yep|sure|ok(ay)?|go( ahead)?|do it|allow( it)?|approve[d]?|fine|s[ií]|dale|ok dale|hazlo|adelante|claro|perfecto|de una)\b/i;
const NO = /^\W*(no|nope|don'?t|do not|deny|stop|cancel|wait|nah|negativo|para|par[aá]|detente|cancela|no lo hagas|esper[aá])\b/i;
const STOP = /^\W*(stop|cancel|abort|wait|hold on|para|par[aá]|detente|cancel[aá]|esper[aá]|basta|frena)\b/i;

export const CLAUDE_VOICE = `# Voice mode

The person is talking to you by voice. A voice assistant turns their speech into text for you and
speaks your replies to them in its own words.

- Their messages are speech transcripts: expect transcription mistakes, filler words and unfinished
  sentences. When a risky request is unclear, ask one short question instead of guessing.
- Start the final message of every turn with a short spoken-style summary: one to three plain
  sentences that say what you did or found and what comes next. Details can follow below it.
- In that summary, no code, tables, long lists, file paths or ids: the person hears it. They can
  see your full reply on screen.
- They do not watch your tool calls, so say anything they must know (a failure, a decision you made).`;

export type TalkTarget = { cwd: string; resume?: string; title?: string };

type Delta = { text: string; start_ms: number; end_ms: number };
type Wire = { seq: number; type: string; [k: string]: unknown };

const talks = new Map<string, Talk>();

export function getTalk(id: string): Talk | undefined {
  return talks.get(id);
}

export class Talk {
  readonly id = randomUUID();
  live_id: string | null = null;
  private target: TalkTarget;
  private sideband: Sideband;
  private claude: ClaudeRun | null = null;
  private input: Delta[] = [];
  private inputCursor = -1;
  private current: string | null = null;
  private progress: string[] = [];
  private progressAt = 0;
  private progressTimer: NodeJS.Timeout | null = null;
  private history: Wire[] = [];
  private seq = 0;
  private clients = new Set<ServerResponse>();
  private ended = false;
  // Set when the person stops Claude Code; the turn's "stopped early" result is then not spoken.
  private stopping = false;
  // Delegations are handled one at a time, in order.
  private chain: Promise<void> = Promise.resolve();

  constructor(target: TalkTarget) {
    if (!existsSync(target.cwd)) throw new Error(`${target.cwd} does not exist.`);
    this.target = target;
    this.sideband = new Sideband(
      (e) => this.onLive(e),
      (why) => this.end(`The voice connection closed: ${why}`),
    );
  }

  async start(sdp: string): Promise<{ talk_id: string; live_id: string; sdp: string }> {
    const { cwd, resume } = this.target;
    if (resume) {
      const pid = runningPid(resume);
      if (pid) throw new Error(`This session is open in another Claude Code (process ${pid}). Close it there first, or start a new session.`);
    }
    const project = basename(cwd);
    const instructions = `You are the voice of Claude Code, a coding agent that works on the person's computer.
Project: ${project}. ${resume ? `Session: "${this.target.title ?? "an earlier session"}" (continued).` : "A new session."}

You do not do the work yourself and you cannot see the code. Claude Code does all the work. Your job is the conversation.

Delegate (hand the request to Claude Code) whenever the person:
- asks for anything about the code, the project, files, git, commands, tests, bugs, plans or explanations;
- answers a question or a permission request from Claude Code (yes, no, an option, more details);
- asks to stop, cancel or change what Claude Code is doing;
- asks what Claude Code is doing and you have no recent update.
When you delegate, say only a very short acknowledgment, such as "On it." or "Let me ask Claude." Never make up results or details.

When an update from Claude Code arrives:
- Say it briefly and naturally, in the person's language, as Claude Code's result ("Claude says…", "It found…"). One to three sentences.
- Do not read code, file paths, ids, commands or long lists aloud. Say that the details are on screen, and offer more.
- If Claude Code asks a question or asks for permission, ask the person clearly and wait. Then delegate the answer.

You may answer small talk and questions about this conversation yourself. Keep every turn short: the person can interrupt you at any time.`;

    const created = await createWebrtcSession(
      {
        model: LIVE_MODEL,
        instructions,
        audio: { output: { voice: VOICE } },
        delegation: { type: "client" },
        input: [
          {
            role: "developer",
            content: [{ type: "input_text", text: `Greet the person in one short sentence: Claude Code is ready in ${project}${resume ? ", in the continued session" : ""}.` }],
          },
        ],
      },
      sdp,
    );
    this.live_id = created.id;
    talks.set(this.id, this);
    await this.sideband.attach(created.id);
    this.claude = new ClaudeRun({ cwd, resume, appendSystemPrompt: CLAUDE_VOICE, onEvent: (e) => this.onClaude(e) });
    this.emit({ type: "started", cwd, project, resume: resume ?? null, live_model: LIVE_MODEL });
    return { talk_id: this.id, live_id: created.id, sdp: created.sdp };
  }

  // --- GPT-Live ----------------------------------------------------------------------------------

  private onLive(e: LiveEvent) {
    switch (e.type) {
      case "session.input_transcript.delta":
        this.input.push({ text: e.delta ?? "", start_ms: e.start_ms ?? 0, end_ms: e.end_ms ?? 0 });
        if (this.input.length > 2000) this.input.splice(0, 1000);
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
      case "session.closed":
        this.end(`The voice session ended (${e.reason ?? "closed"}).`);
        break;
    }
  }

  // GPT-Live says that work is needed, but not what: the task is what the person said between the
  // last delegation and this one (offset_ms marks where this one was made).
  private async delegated(delegation_id: string, offset_ms: number) {
    this.current = delegation_id;
    await new Promise((r) => setTimeout(r, SETTLE_MS));
    const fresh = this.input.filter((d) => d.end_ms > this.inputCursor && d.start_ms <= offset_ms + SLACK_MS);
    const text = fresh.map((d) => d.text).join("").replace(/\s+/g, " ").trim();
    if (fresh.length) this.inputCursor = Math.max(...fresh.map((d) => d.end_ms));
    if (!text) {
      this.sideband.thinking("No new words from the person reached Claude Code. Ask them to say the request again.", delegation_id);
      return;
    }
    this.emit({ type: "heard", text });
    const claude = this.claude;
    if (!claude) return;

    const ask = claude.asking;
    if (ask) return this.answerByVoice(ask, text, delegation_id);
    if (claude.busy && STOP.test(text)) {
      this.stopping = true;
      await claude.interrupt();
      this.emit({ type: "stopped" });
      this.sideband.commentary("Claude Code stopped what it was doing.", delegation_id);
      return;
    }
    const queued = claude.busy;
    claude.send(text);
    this.emit({ type: "sent", text, queued });
    if (queued) this.sideband.thinking(`Claude Code is still on the earlier request. This one waits until then: "${clip(text, 300)}"`, delegation_id);
  }

  private answerByVoice(ask: Ask, text: string, delegation_id: string) {
    const claude = this.claude!;
    if (ask.kind === "question") {
      claude.answer(ask.id, true, text);
      this.sideband.thinking("Your answer went to Claude Code. It continues.", delegation_id);
      return;
    }
    const allow = YES.test(text) && !NO.test(text);
    claude.answer(ask.id, allow, allow ? undefined : text);
    this.sideband.thinking(allow ? `Allowed: ${ask.what}. Claude Code continues.` : `Not allowed. Claude Code got the person's words: "${clip(text, 300)}"`, delegation_id);
  }

  // --- Claude Code -------------------------------------------------------------------------------

  private onClaude(e: ClaudeEvent) {
    this.emit({ type: "claude", event: e });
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
          this.sideband.commentary(`Claude Code asks for permission to ${e.ask.what}. Ask the person whether to allow it.`, d);
        } else {
          const qs = e.ask.questions.map((q) => `${q.question}${q.options.length ? ` Options: ${q.options.join("; ")}.` : ""}`).join(" ");
          this.sideband.commentary(`Claude Code asks: ${qs}`, d);
        }
        break;
      case "done":
        this.progress = [];
        if (this.stopping && !e.ok) break;
        this.sideband.commentary(
          e.ok ? `Claude Code finished. Its reply: ${speakable(e.text) || "(no text)"}` : `Claude Code stopped early (${e.error}). ${speakable(e.text)}`,
          d,
        );
        break;
      case "error":
        this.sideband.commentary(`Claude Code had an error: ${clip(e.message, 300)}`, d);
        break;
      case "idle":
        this.stopping = false;
        break;
      case "closed":
        if (!this.ended) this.sideband.commentary("Claude Code's process ended. Start a new conversation to continue.", d);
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
      this.sideband.thinking(`Claude Code is working. Latest steps: ${items.slice(-6).join("; ")}. No result yet.`, this.current);
    }, wait);
  }

  // --- The page ----------------------------------------------------------------------------------

  answer(ask_id: string, allow: boolean): boolean {
    const ok = this.claude?.answer(ask_id, allow) ?? false;
    if (ok) this.sideband.thinking(allow ? "The person allowed it on screen. Claude Code continues." : "The person denied it on screen.", this.current);
    return ok;
  }

  async interrupt() {
    this.stopping = true;
    await this.claude?.interrupt();
    this.emit({ type: "stopped" });
    this.sideband.thinking("The person stopped Claude Code on screen.", this.current);
  }

  subscribe(res: ServerResponse, after = 0) {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    for (const w of this.history) if (w.seq > after) res.write(sse(w));
    this.clients.add(res);
    res.on("close", () => this.clients.delete(res));
  }

  private emit(e: { type: string; [k: string]: unknown }) {
    const w: Wire = { seq: ++this.seq, ...e };
    this.history.push(w);
    if (this.history.length > HISTORY) this.history.splice(0, this.history.length - HISTORY);
    for (const c of this.clients) c.write(sse(w));
  }

  end(reason = "Ended.") {
    if (this.ended) return;
    this.ended = true;
    this.sideband.close();
    // A running turn finishes; the session stays in ~/.claude/projects and can be continued.
    this.claude?.close();
    this.emit({ type: "ended", reason, session_id: this.claude?.session_id ?? null });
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

// What the page offers: folders that exist, and their recent sessions (running ones cannot be
// continued from here).
export function targets(db: DatabaseSync) {
  const running = new Set(liveProcesses().map((l) => l.session_id));
  const folders: { path: string; label: string; sessions: { id: string; title: string; updated_at: string | null; running: boolean }[] }[] = [];
  for (const g of groups(db).groups) {
    for (const sub of g.subgroups) {
      if (!sub.exists || folders.some((f) => f.path === sub.path)) continue;
      // Branch subgroups of the main checkout share its folder.
      const label = sub.kind === "worktree" ? `${g.name} · ${sub.name}` : g.name;
      const sessions = g.subgroups
        .filter((x) => x.path === sub.path)
        .flatMap((x) => x.sessions)
        .sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? ""))
        .slice(0, 25)
        .map((x) => ({ id: x.id, title: x.title, updated_at: x.updated_at, running: running.has(x.id) }));
      folders.push({ path: sub.path, label, sessions });
    }
  }
  return { folders };
}
