// The message queue ("Up next"), like the one in the Endless chat: a message sent while Claude Code
// is at work waits here, and one message goes after each finished turn. It lives in the daemon, so
// it goes on when the page closes, and it can wait for VS Code (or a terminal) to finish with the
// session. It is saved next to the index, so a restart keeps it (paused). See DESIGN.md, "Web app".
import type { Selection } from "./selection.ts";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { interrupt, stateOf, RunError } from "./runner.ts";
import { sendInConversation, conversationState, conversationHolder, workingPart } from "./conversation.ts";
import { DEFAULT_DB_PATH } from "./db.ts";
import type { Attachment } from "./attach.ts";

export type Entry = { id: string; text: string; attachments?: Attachment[] } & Selection;
// reason: why it is paused ("stopped", "failed", "editing", "restored", "restarted", "person"), or
// null. error: why the last send failed.
export type QueueState = { entries: Entry[]; paused: boolean; reason: string | null; sending: boolean; error: string | null };

type Queue = QueueState & { cwd: string; resumeAfterEdit: boolean };

const TICK_MS = 500;
const FILE = join(dirname(process.env.TETHER_DB ?? DEFAULT_DB_PATH), "queue.json");
const queues = new Map<string, Queue>();
let timer: NodeJS.Timeout | null = null;

export class QueueError extends Error {}

export function queueOf(session_id: string): QueueState {
  const q = queues.get(session_id);
  if (!q) return { entries: [], paused: false, reason: null, sending: false, error: null };
  return { entries: q.entries.map((e) => ({ ...e })), paused: q.paused, reason: q.reason, sending: q.sending, error: q.error };
}

// Busy: the daemon's own run works or waits for an answer, or another Claude Code holds the session
// and cannot hand it over now (VS Code at work or waiting, a terminal, another SDK app).
// A queue belongs to a conversation (its root session): any of its agents at work counts.
export function busy(session_id: string): boolean {
  const s = conversationState(session_id);
  if (s && (s.busy || s.asks.length)) return true;
  const p = conversationHolder(session_id);
  return !!p && !(p.entrypoint === "claude-vscode" && p.status === "idle");
}

// A message waits when the session is busy, or when others already wait (the order stays).
export function shouldQueue(session_id: string): boolean {
  const q = queues.get(session_id);
  return busy(session_id) || !!(q && (q.entries.length || q.sending));
}

export function enqueue(session_id: string, cwd: string, text: string, attachments: Attachment[] = [], selection: Selection = {}): Entry {
  const t = text.trim();
  if (!t && !attachments.length) throw new QueueError("The message is empty.");
  let q = queues.get(session_id);
  if (!q) queues.set(session_id, (q = { entries: [], paused: false, reason: null, sending: false, error: null, cwd, resumeAfterEdit: false }));
  q.cwd = cwd;
  const e: Entry = { id: randomUUID(), text: t, ...selection, ...(attachments.length ? { attachments } : {}) };
  q.entries.push(e);
  changed();
  return e;
}

// The page's actions on one entry or on the whole queue.
// steered: the message went into the running turn (send_now with Claude Code at work).
export async function act(session_id: string, op: string, a: { id?: string; text?: string; delta?: number; index?: number; cwd?: string; attachments?: Attachment[] } & Selection): Promise<{ steered?: Entry } | void> {
  let q = queues.get(session_id);
  if (!q && op === "restore" && a.cwd) queues.set(session_id, (q = { entries: [], paused: false, reason: null, sending: false, error: null, cwd: a.cwd, resumeAfterEdit: false }));
  if (!q) throw new QueueError("This session has no queue.");
  const i = q.entries.findIndex((e) => e.id === a.id);
  const need = () => {
    if (i < 0) throw new QueueError("This message is not in the queue any more.");
  };
  switch (op) {
    case "remove":
      need();
      q.entries.splice(i, 1);
      break;
    case "restore": {
      // Undo of a remove: back at its place, and the queue pauses (as in Endless).
      if (!a.id || typeof a.text !== "string" || (!a.text.trim() && !a.attachments?.length)) throw new QueueError("Nothing to restore.");
      if (i >= 0) return;
      const back: Entry = { id: a.id, text: a.text.trim(), agent: a.agent, model: a.model, ...(a.attachments?.length ? { attachments: a.attachments } : {}) };
      q.entries.splice(Math.min(Math.max(a.index ?? 0, 0), q.entries.length), 0, back);
      pause(q, "restored");
      break;
    }
    case "move": {
      need();
      const j = i + Math.sign(a.delta ?? 0);
      if (j < 0 || j >= q.entries.length) return;
      [q.entries[i], q.entries[j]] = [q.entries[j], q.entries[i]];
      break;
    }
    case "edit_start":
      need();
      if (q.reason !== "editing") q.resumeAfterEdit = !q.paused;
      pause(q, "editing");
      break;
    case "edit":
      need();
      if (!a.text?.trim() && !q.entries[i].attachments?.length) throw new QueueError("The message is empty.");
      q.entries[i].text = (a.text ?? "").trim();
      if (q.reason === "editing") q.resumeAfterEdit ? resume(q) : pause(q, "person");
      break;
    case "edit_cancel":
      if (q.reason === "editing") q.resumeAfterEdit ? resume(q) : pause(q, "person");
      break;
    case "pause":
      pause(q, "person");
      break;
    case "resume":
      resume(q);
      break;
    case "send_now": {
      need();
      // First in line, then stop the reply that runs now; the queue sends it when the turn ends.
      const p = conversationHolder(session_id);
      if (p && !(p.entrypoint === "claude-vscode" && p.status === "idle"))
        throw new QueueError(p.entrypoint === "claude-vscode" ? "Claude Code works on this session in VS Code. Tether cannot stop it there." : "This session is open in a terminal. Close it there first.");
      const [e] = q.entries.splice(i, 1);
      // Claude Code at work takes the message at its next step (it reads a message that arrives
      // during its turn, tested 2026-12-18): the step that runs, a subagent too, finishes, and
      // nothing stops. Codex and Antigravity take no message during a turn, so there the turn stops
      // and the queue sends the message when it ends.
      const part = workingPart(session_id);
      const st = part ? stateOf(part) : null;
      if (part && st?.busy && !st.asks.length && st.agent === "claude" && (!e.agent || e.agent === "claude")) {
        changed();
        try {
          await sendInConversation({ cwd: q.cwd, session_id, text: e.text, attachments: e.attachments, agent: e.agent, model: e.model });
          return { steered: e };
        } catch {
          // A model change, for example, waits for the turn: it stops, as for the other agents.
        }
      }
      q.entries.unshift(e);
      resume(q);
      changed();
      await interrupt(part ?? session_id);
      return;
    }
    default:
      throw new QueueError(`Unknown action ${op}.`);
  }
  changed();
}

// The person pressed Stop: what waits does not go on its own (as in Endless).
export function stopped(session_id: string) {
  const q = queues.get(session_id);
  if (q?.entries.length) {
    pause(q, "stopped");
    changed();
  }
}

function pause(q: Queue, reason: string) {
  q.paused = true;
  q.reason = reason;
}

function resume(q: Queue) {
  q.paused = false;
  q.reason = null;
  q.error = null;
}

function changed() {
  save();
  timer ??= setInterval(tick, TICK_MS);
}

function tick() {
  for (const [id, q] of queues) {
    if (q.sending) continue;
    if (!q.entries.length) {
      if (q.reason !== "editing") {
        queues.delete(id);
        save();
      }
      continue;
    }
    if (q.paused || busy(id)) continue;
    const e = q.entries.shift()!;
    q.sending = true;
    save();
    sendInConversation({ cwd: q.cwd, session_id: id, text: e.text, attachments: e.attachments, agent: e.agent, model: e.model })
      .then(() => {
        q.error = null;
      })
      .catch((err) => {
        // Back at the front, and the queue waits for the person.
        q.entries.unshift(e);
        q.error = err instanceof Error ? err.message : String(err);
        pause(q, err instanceof RunError && err.code === "held" ? "busy" : "failed");
      })
      .finally(() => {
        q.sending = false;
        save();
      });
  }
  if (!queues.size && timer) {
    clearInterval(timer);
    timer = null;
  }
}

// --- on disk ---------------------------------------------------------------------------------------

function save() {
  const out: Record<string, { cwd: string; entries: Entry[] }> = {};
  for (const [id, q] of queues) if (q.entries.length) out[id] = { cwd: q.cwd, entries: q.entries };
  try {
    writeFileSync(FILE + ".tmp", JSON.stringify(out));
    renameSync(FILE + ".tmp", FILE);
  } catch {
    // The queue still works in memory.
  }
}

// At start: what waited before the restart comes back paused, so nothing goes without the person.
export function loadQueues() {
  if (!existsSync(FILE)) return;
  try {
    const saved = JSON.parse(readFileSync(FILE, "utf8")) as Record<string, { cwd: string; entries: Entry[] }>;
    for (const [id, s] of Object.entries(saved)) {
      if (!s?.entries?.length || typeof s.cwd !== "string") continue;
      queues.set(id, { entries: s.entries, paused: true, reason: "restarted", sending: false, error: null, cwd: s.cwd, resumeAfterEdit: false });
    }
    if (queues.size) timer ??= setInterval(tick, TICK_MS);
  } catch {
    // A damaged file: start with no queue.
  }
}
