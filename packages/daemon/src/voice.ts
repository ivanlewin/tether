// The OpenAI API key for voice. It lives in the Keychain and only the daemon reads it; the
// browser never gets it. See DESIGN.md, "Voice".
import { execFile, spawn } from "node:child_process";
import { userInfo } from "node:os";

const KEYCHAIN_SERVICE = "tether-openai";
const KEYCHAIN_LABEL = "Tether OpenAI API key";
const TIMEOUT_MS = 15_000;

// --- The API key ---------------------------------------------------------------------------------

function account(): string {
  return process.env.USER || userInfo().username;
}

export function readKey(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "/usr/bin/security",
      ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account(), "-w"],
      { timeout: TIMEOUT_MS },
      (err, stdout) => resolve(err ? null : stdout.toString().trim() || null),
    );
  });
}

// The key goes to `security` on stdin (its interactive mode), never in a command line, where other
// processes could see it. `security`'s own -w prompt cuts input at 128 characters, and OpenAI
// project keys are longer, so Tether reads the key itself.
export async function saveKeyInteractively(): Promise<boolean> {
  const key = (await readSecret("OpenAI API key (input is hidden): ")).trim();
  if (!/^sk-[A-Za-z0-9_-]{20,}$/.test(key)) {
    console.error(`That does not look like an OpenAI API key (${key.length} characters). Nothing was saved.`);
    return false;
  }
  const ok = await new Promise<boolean>((resolve) => {
    const p = spawn("/usr/bin/security", ["-i"], { stdio: ["pipe", "ignore", "inherit"] });
    p.on("exit", (code) => resolve(code === 0));
    p.stdin.end(`add-generic-password -U -s ${KEYCHAIN_SERVICE} -a "${account()}" -l "${KEYCHAIN_LABEL}" -w "${key}"\n`);
  });
  if (!ok || (await readKey()) !== key) {
    console.error("The Keychain did not keep the key.");
    return false;
  }
  console.log(`Saved ${key.length} characters in the Keychain item "${KEYCHAIN_LABEL}".`);
  return true;
}

// Reads one line without echo. A pipe works too: pbpaste | tether set-openai-key
function readSecret(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    return new Promise((resolve) => {
      let s = "";
      stdin.setEncoding("utf8");
      stdin.on("data", (d) => (s += d)).on("end", () => resolve(s.split("\n")[0]));
    });
  }
  process.stdout.write(prompt);
  stdin.setRawMode(true);
  stdin.setEncoding("utf8");
  stdin.resume();
  return new Promise((resolve, reject) => {
    let buf = "";
    const finish = (err?: Error) => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write("\n");
      if (err) reject(err);
      else resolve(buf);
    };
    const onData = (chunk: string) => {
      // Some terminals wrap a paste in bracketed-paste markers.
      for (const ch of chunk.replace(/\x1b\[20[01]~/g, "")) {
        if (ch === "\r" || ch === "\n") return finish();
        if (ch === "\u0003") return finish(new Error("Cancelled."));
        if (ch === "\u007f" || ch === "\b") buf = buf.slice(0, -1);
        else if (ch === "\u0015") buf = "";
        else if (ch >= " ") buf += ch;
      }
    };
    stdin.on("data", onData);
  });
}

// Asks OpenAI to accept the key, without starting anything that costs money.
export async function checkKey(): Promise<string | null> {
  const key = await readKey();
  if (!key) return "No key in the Keychain.";
  const res = await fetch("https://api.openai.com/v1/realtime/client_secrets", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
    body: JSON.stringify({ session: { type: "realtime", model: "gpt-realtime-2.1" } }),
  });
  if (res.ok) return null;
  const body = (await res.json().catch(() => ({}))) as any;
  return body?.error?.message ?? `OpenAI returned ${res.status}.`;
}
