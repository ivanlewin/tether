// The Mac's microphone and speaker for the voice, through the tether-audio helper (macos/audio.swift),
// for pages that cannot use the microphone themselves (the VS Code tab). The helper is built on
// first use, and again when its source changes. See DESIGN.md, "Voice".
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("../macos/audio.swift", import.meta.url));
const PLIST = fileURLToPath(new URL("../macos/audio-Info.plist", import.meta.url));
// Outside Tether.app: `tether install-agent` rebuilds that bundle, and a new build of the helper
// makes macOS ask for the microphone again.
const BIN = process.env.TETHER_AUDIO_BIN ?? join(homedir(), ".tether", "tether-audio");
// 40 ms of PCM16 mono at 24 kHz: the size of each piece sent to GPT-Live.
const CHUNK = 24000 * 2 * 0.04;

export type MacAudioEvents = {
  // base64 PCM16LE mono 24 kHz from the microphone.
  onMic: (base64: string) => void;
  onReady: () => void;
  onLevel: (mic: number, out: number) => void;
  // Something the person should know, not an error (no echo cancellation).
  onNotice?: (message: string) => void;
  onEnd: (why: string | null) => void;
};

function build() {
  const fresh = existsSync(BIN) && statSync(BIN).mtimeMs > Math.max(statSync(SRC).mtimeMs, statSync(PLIST).mtimeMs);
  if (fresh) return;
  mkdirSync(join(BIN, ".."), { recursive: true });
  execFileSync("xcrun", ["swiftc", "-O", "-suppress-warnings", "-o", BIN, SRC, "-Xlinker", "-sectcreate", "-Xlinker", "__TEXT", "-Xlinker", "__info_plist", "-Xlinker", PLIST], { stdio: "pipe" });
  // A stable identifier, so that macOS shows "Tether Voice" in Privacy & Security.
  execFileSync("codesign", ["--force", "--sign", "-", "--identifier", "dev.tether.audio", BIN], { stdio: "pipe" });
}

let current: MacAudio | null = null;

export class MacAudio {
  private p: ChildProcess;
  private pending = Buffer.alloc(0);
  private ended = false;
  private ev: MacAudioEvents;

  constructor(ev: MacAudioEvents) {
    this.ev = ev;
    // One microphone: a new conversation ends the one before it.
    current?.close("Another voice conversation started.");
    current = this;
    try {
      build();
    } catch (e) {
      throw new Error(`The audio helper did not build: ${e instanceof Error ? e.message : String(e)}`);
    }
    this.p = spawn(BIN, [], { stdio: ["pipe", "pipe", "pipe"] });
    this.p.stdout!.on("data", (d: Buffer) => {
      this.pending = Buffer.concat([this.pending, d]);
      while (this.pending.length >= CHUNK) {
        this.ev.onMic(this.pending.subarray(0, CHUNK).toString("base64"));
        this.pending = this.pending.subarray(CHUNK);
      }
    });
    let line = "";
    let why: string | null = null;
    this.p.stderr!.on("data", (d: Buffer) => {
      line += d.toString();
      for (let i; (i = line.indexOf("\n")) >= 0; line = line.slice(i + 1)) {
        let m: any;
        try {
          m = JSON.parse(line.slice(0, i));
        } catch {
          continue;
        }
        if (m.event === "ready") this.ev.onReady();
        else if (m.event === "level") this.ev.onLevel(m.mic ?? 0, m.out ?? 0);
        else if (m.event === "noecho") this.ev.onNotice?.(String(m.message));
        else if (m.event === "denied") why = "macOS did not give Tether Voice the microphone. Allow it in System Settings → Privacy & Security → Microphone.";
        else if (m.event === "error") why = String(m.message);
      }
    });
    this.p.stdin!.on("error", () => {});
    this.p.on("exit", (code) => this.finish(why ?? (code ? `The audio helper stopped (${code}).` : null)));
    this.p.on("error", (e) => this.finish(`The audio helper did not start: ${e.message}`));
  }

  play(pcm: Buffer) {
    this.frame("A", pcm);
  }

  clear() {
    this.frame("C", Buffer.alloc(0));
  }

  close(why: string | null = null) {
    if (this.ended) return;
    this.frame("Q", Buffer.alloc(0));
    this.p.stdin!.end();
    const p = this.p;
    setTimeout(() => p.exitCode === null && p.kill(), 1500);
    this.finish(why);
  }

  private frame(kind: string, body: Buffer) {
    if (this.ended || !this.p.stdin!.writable) return;
    const head = Buffer.alloc(5);
    head.write(kind, 0, "latin1");
    head.writeUInt32LE(body.length, 1);
    this.p.stdin!.write(Buffer.concat([head, body]));
  }

  private finish(why: string | null) {
    if (this.ended) return;
    this.ended = true;
    if (current === this) current = null;
    this.ev.onEnd(why);
  }
}
