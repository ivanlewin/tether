// The sessions that the daemon runs itself (Agent SDK), one ClaudeRun per session, shared by the
// web app and (later) voice. A session that another Claude Code process holds is not run here: two
// writers fork a session (DESIGN.md, Phase 2 findings, 2). See DESIGN.md, "Web app".
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { codexHolder } from "./codex-history.ts";
import { CodexRun } from "./codex.ts";
import { AgyRun } from "./agy.ts";
import { rememberSelection, selectionOf, sessionLocation, type Agent, type Selection } from "./selection.ts";
import { ClaudeRun, type Ask, type ClaudeEvent } from "./claude.ts";
import { liveProcesses, type Live } from "./live.ts";
import { VOICE_MARK } from "./transcript.ts";
import { ATTACH_DIR, content, type Attachment } from "./attach.ts";

// A run with nothing to do ends after this long; the next message resumes the session.
const IDLE_CLOSE_MS = 15 * 60 * 1000;
const START_TIMEOUT_MS = 60_000;
// How often a run checks if the person opened its session again in VS Code.
const GUARD_MS = 2000;
const HANDOFF_WAIT_MS = 5000;

export type RunState = { agent: Agent; model: string | null; busy: boolean; asks: Ask[]; error: string | null };
type Listener = (e: ClaudeEvent, state: RunState) => void;

export class RunError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

// Added to Claude Code's own system prompt in every run (it stays the full Claude Code prompt).
const TETHER_PROMPT = `# Tether

The person uses this session through Tether, a companion app on their Mac and their phone. They can
type, or talk to you through Tether's voice mode.

Messages that start with "${VOICE_MARK.trim()}" come from the voice mode. A voice assistant turned the person's speech
into text for you, and it speaks your replies to them in its own words. For those messages:

- Expect transcription mistakes, filler words and unfinished sentences. When a risky request is
  unclear, ask one short question instead of guessing.
- Start the final message of the turn with a short spoken-style summary: one to three plain
  sentences that say what you did or found and what comes next. Details can follow below it.
- In that summary, no code, tables, long lists, file paths or ids: the person hears it. They can
  see your full reply on screen.
- They do not watch your tool calls, so say anything they must know (a failure, a decision you made).`;

// Listeners per session id, so a page that is open before a run starts gets its events.
const watchers = new Map<string, Set<Listener>>();

class Run {
  claude: ClaudeRun | CodexRun | AgyRun;
  selection: { agent: Agent; model?: string };
  cwd: string;
  id: string | null;
  asks = new Map<string, Ask>();
  error: string | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private guard: NodeJS.Timeout;
  private started: Promise<string>;

  constructor(cwd: string, resume: string | undefined, selection: { agent: Agent; model?: string }) {
    this.selection = selection;
    this.cwd = cwd;
    this.id = resume ?? null;
    let ok!: (id: string) => void, fail!: (e: Error) => void;
    this.started = new Promise<string>((a, b) => ((ok = a), (fail = b)));
    void this.started.catch(() => {});
    if (resume) ok(resume);
    const Backend = selection.agent === "codex" ? CodexRun : selection.agent === "agy" ? AgyRun : ClaudeRun;
    this.claude = new Backend({
      model: selection.model,
      cwd,
      resume,
      appendSystemPrompt: TETHER_PROMPT,
      additionalDirectories: [ATTACH_DIR],
      onEvent: (e) => {
        if (e.type === "started") {
          this.id ??= e.session_id;
          ok(e.session_id);
        }
        if (e.type === "error") this.error = e.message;
        if (e.type === "closed") fail(new RunError("closed", this.error ?? "The agent ended before the session started."));
        if (e.type === "busy") this.error = null;
        if (e.type === "ask") this.asks.set(e.ask.id, e.ask);
        if (e.type === "asked") this.asks.delete(e.id);
        if (e.type === "closed") this.asks.clear();
        if (e.type === "idle" || e.type === "done") this.armIdle();
        if (e.type === "busy") this.disarmIdle();
        if (e.type === "closed") {
          clearInterval(this.guard);
          this.disarmIdle();
          this.onClosed();
        }
        const state = this.state();
        for (const l of (this.id && watchers.get(this.id)) || []) l(e, state);
      },
    });
    // The person opened the session again in VS Code (or a terminal): VS Code has it back, so this
    // run ends. Two writers fork a session.
    this.guard = setInterval(() => {
      if (this.id && !this.claude.busy && this.asks.size === 0 && otherHolder(this.id)) this.claude.close();
    }, GUARD_MS);
  }

  onClosed = () => {};

  state(): RunState {
    return { agent: this.selection.agent, model: this.selection.model ?? null, busy: this.claude.busy, asks: [...this.asks.values()], error: this.error };
  }

  async sessionId(): Promise<string> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([this.started, new Promise<string>((_, reject) => {
        timer = setTimeout(() => reject(new RunError("start_timeout", "The agent did not start in time.")), START_TIMEOUT_MS);
      })]);
    } catch (e) { this.claude.close(); throw e; }
    finally { clearTimeout(timer); }
  }

  private armIdle() {
    this.disarmIdle();
    this.idleTimer = setTimeout(() => {
      if (!this.claude.busy && this.asks.size === 0) this.claude.close();
    }, IDLE_CLOSE_MS);
  }

  private disarmIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }
}

const runs = new Map<string, Run>();

export function getRun(session_id: string): Run | undefined {
  return runs.get(session_id);
}

// The Claude Code process that holds a session, when it is not one of the daemon's runs.
export function heldBy(session_id: string): Live | null {
  if (runs.has(session_id)) return null;
  if (selectionOf(session_id).agent === "codex") {
    const location = sessionLocation(session_id);
    return location ? codexHolder(location.path, session_id, location.cwd) : null;
  }
  // Antigravity's own CLI cannot be seen from here; Tether's runs are the ones it knows.
  if (selectionOf(session_id).agent === "agy") return null;
  return liveProcesses().find((x) => x.session_id === session_id) ?? null;
}

// A Claude Code that the person uses directly: the VS Code panel or a terminal.
function otherHolder(session_id: string): Live | null {
  const run = runs.get(session_id);
  if (run?.claude instanceof CodexRun) {
    const location = sessionLocation(session_id);
    return location ? codexHolder(location.path, session_id, location.cwd, run.claude.pid) : null;
  }
  if (run?.claude instanceof AgyRun) return null;
  return liveProcesses().find((x) => x.session_id === session_id && (x.entrypoint === "claude-vscode" || x.entrypoint === "cli")) ?? null;
}

// The handoff (DESIGN.md, "One session in two places"): a session that is idle in VS Code moves
// here. Its VS Code process ends (the panel shows that it stopped); the person gets the session
// back when they open it again in VS Code. A terminal session is not ended: the terminal is the
// person's own window.
async function takeOver(p: Live): Promise<void> {
  if (p.entrypoint === "codex") throw new RunError("held", "This session is open in Codex. Close it there first.");
  if (p.entrypoint !== "claude-vscode") throw new RunError("held", "This session is open in a terminal. Close it there first.");
  if (p.status !== "idle") throw new RunError("held", "Claude Code works on this session in VS Code. Send when it finishes.");
  // The pid comes from a file: make sure that it is still Claude Code before it gets a signal.
  let command = "";
  try {
    command = execFileSync("ps", ["-p", String(p.pid), "-o", "command="], { encoding: "utf8" });
  } catch {
    return; // It ended meanwhile.
  }
  if (!/claude/i.test(command)) return;
  process.kill(p.pid, "SIGTERM");
  const end = Date.now() + HANDOFF_WAIT_MS;
  while (Date.now() < end) {
    await new Promise((r) => setTimeout(r, 100));
    try {
      process.kill(p.pid, 0);
    } catch {
      return;
    }
  }
  throw new RunError("held", "VS Code did not let go of the session. Close it there first.");
}

// Sends a message to a session (resumed when needed), or starts a new session in `cwd`.
// Returns the session id. `attachments`: pictures and files from attach.ts.
export async function send(opts: { cwd: string; session_id?: string; text: string; attachments?: Attachment[] } & Selection): Promise<string> {
  if (!opts.text.trim() && !opts.attachments?.length) throw new RunError("bad_request", "The message is empty.");
  const previous = selectionOf(opts.session_id);
  const selection = { agent: opts.agent ?? previous.agent, model: opts.model === undefined ? previous.model : opts.model || undefined };
  // A native session keeps its agent; a conversation switches agent by its own sessions (conversation.ts).
  if (opts.session_id && selection.agent !== previous.agent) throw new RunError("bad_request", "This session belongs to another agent. Send through the conversation to switch agents.");
  const text = content(opts.text, opts.attachments ?? []);
  if (!existsSync(opts.cwd)) throw new RunError("no_folder", `${opts.cwd} does not exist.`);
  if (opts.session_id) {
    const other = heldBy(opts.session_id);
    if (other) await takeOver(other);
    let run = runs.get(opts.session_id);
    if (run && run.selection.model !== selection.model) {
      if (run.claude.busy || run.asks.size) throw new RunError("held", "Wait for the current turn before changing models.");
      run.claude.close();
      const deadline = Date.now() + HANDOFF_WAIT_MS;
      while (runs.get(opts.session_id) === run && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      if (runs.get(opts.session_id) === run) throw new RunError("held", "The previous model is still closing. Try again.");
      run = undefined;
    }
    if (!run) run = track(new Run(opts.cwd, opts.session_id, selection), opts.session_id);
    rememberSelection(opts.session_id, selection);
    run.claude.send(text);
    return opts.session_id;
  }
  const run = new Run(opts.cwd, undefined, selection);
  run.claude.send(text);
  const id = await run.sessionId();
  track(run, id);
  rememberSelection(id, selection);
  return id;
}

function track(run: Run, id: string): Run {
  runs.set(id, run);
  run.onClosed = () => {
    if (runs.get(id) === run) runs.delete(id);
  };
  return run;
}

export function subscribe(session_id: string, l: Listener): () => void {
  let set = watchers.get(session_id);
  if (!set) watchers.set(session_id, (set = new Set()));
  set.add(l);
  return () => {
    set.delete(l);
    if (!set.size && watchers.get(session_id) === set) watchers.delete(session_id);
  };
}

export function runCommands(session_id: string) {
  return runs.get(session_id)?.claude.commands() ?? null;
}

export function stateOf(session_id: string): RunState | null {
  return runs.get(session_id)?.state() ?? null;
}

// Ends the daemon's own run of a session before its files move or go to the Trash (move.ts): an
// idle run is only kept warm, so it closes and the next message resumes the session in its new
// place. A run at work, or one that waits for an answer, stays.
export async function release(session_id: string): Promise<void> {
  const run = runs.get(session_id);
  if (!run) return;
  if (run.claude.busy || run.asks.size) throw new RunError("held", "Claude works on this session in Tether. Wait until it finishes, or stop it.");
  // The run's Claude Code process (Agent SDK) must end too: until then it can still write the file.
  const pids = new Set(liveProcesses().filter((x) => x.session_id === session_id && x.entrypoint === "sdk-ts").map((x) => x.pid));
  run.claude.close();
  const deadline = Date.now() + HANDOFF_WAIT_MS;
  const open = () => runs.get(session_id) === run || liveProcesses().some((x) => pids.has(x.pid));
  while (open() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  if (open()) throw new RunError("held", "Tether's Claude Code process for this session is still closing. Try again.");
}

export async function interrupt(session_id: string): Promise<boolean> {
  const run = runs.get(session_id);
  if (!run) return false;
  await run.claude.interrupt();
  return true;
}

export function answer(session_id: string, ask_id: string, allow: boolean, text?: string, answers?: Record<string, string>): boolean {
  return runs.get(session_id)?.claude.answer(ask_id, allow, text, answers) ?? false;
}
