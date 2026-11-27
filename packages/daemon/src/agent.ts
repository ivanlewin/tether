// macOS launchd agent: keeps `tether serve` running across logins and crashes.
import { writeFileSync, rmSync, existsSync, realpathSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const LABEL = "dev.tether.daemon";
const PLIST = join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
const LOG = join(homedir(), ".tether", "daemon.log");
const domain = () => `gui/${process.getuid!()}`;

export function installAgent() {
  // Resolve now: launchd has no PATH, and version managers (fnm, nvm) hand out temporary shims.
  // A Node upgrade that removes this version needs `tether install-agent` again.
  const node = realpathSync(process.execPath);
  const cli = resolve(import.meta.dirname, "cli.ts");
  mkdirSync(join(homedir(), ".tether"), { recursive: true });
  writeFileSync(
    PLIST,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>${node}</string><string>${cli}</string><string>serve</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${LOG}</string>
  <key>StandardErrorPath</key><string>${LOG}</string>
</dict>
</plist>
`,
  );
  bootout();
  execFileSync("launchctl", ["bootstrap", domain(), PLIST]);
  console.log(`installed ${PLIST}\nnode: ${node}\nlog: ${LOG}`);
}

export function uninstallAgent() {
  bootout();
  if (existsSync(PLIST)) rmSync(PLIST);
  console.log(`removed ${PLIST}`);
}

function bootout() {
  try {
    execFileSync("launchctl", ["bootout", `${domain()}/${LABEL}`], { stdio: "ignore" });
  } catch {
    // Not loaded.
  }
}
