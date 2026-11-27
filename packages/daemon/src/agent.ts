// macOS launchd agent: keeps `tether serve` running across logins and crashes.
// launchd runs ~/.tether/Tether.app so Login Items and its notification say "Tether".
import { writeFileSync, rmSync, existsSync, realpathSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve, dirname } from "node:path";

const LABEL = "dev.tether.daemon";
const BUNDLE_ID = "dev.tether.app";
const HOME = join(homedir(), ".tether");
const APP = join(HOME, "Tether.app");
const APP_EXEC = join(APP, "Contents", "MacOS", "Tether");
const PLIST = join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
const LOG = join(HOME, "daemon.log");
const domain = () => `gui/${process.getuid!()}`;

export function installAgent() {
  // Resolve now: launchd has no PATH, and version managers (fnm, nvm) hand out temporary shims.
  // A Node upgrade that removes this version needs `tether install-agent` again.
  const node = realpathSync(process.execPath);
  const cli = resolve(import.meta.dirname, "cli.ts");
  mkdirSync(HOME, { recursive: true });
  buildApp();
  writeFileSync(
    PLIST,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>AssociatedBundleIdentifiers</key><array><string>${BUNDLE_ID}</string></array>
  <key>ProgramArguments</key>
  <array><string>${APP_EXEC}</string><string>${node}</string><string>${cli}</string><string>serve</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>${launchPath(node)}</string></dict>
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
  bootstrap();
  console.log(`installed ${PLIST}\napp: ${APP}\nnode: ${node}\nlog: ${LOG}`);
}

// launchd starts jobs with a bare PATH; the daemon runs git, security and codex.
function launchPath(node: string): string {
  const dirs = [
    dirname(node),
    join(homedir(), ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ];
  return [...new Set(dirs)].join(":");
}

export function uninstallAgent() {
  bootout();
  if (existsSync(PLIST)) rmSync(PLIST);
  rmSync(APP, { recursive: true, force: true });
  console.log(`removed ${PLIST} and ${APP}`);
}

function buildApp() {
  rmSync(APP, { recursive: true, force: true });
  mkdirSync(join(APP, "Contents", "MacOS"), { recursive: true });
  writeFileSync(
    join(APP, "Contents", "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>${BUNDLE_ID}</string>
  <key>CFBundleName</key><string>Tether</string>
  <key>CFBundleDisplayName</key><string>Tether</string>
  <key>CFBundleExecutable</key><string>Tether</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.0.1</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSBackgroundOnly</key><true/>
</dict>
</plist>
`,
  );
  const src = resolve(import.meta.dirname, "..", "macos", "launcher.swift");
  execFileSync("xcrun", ["swiftc", "-O", "-o", APP_EXEC, src], { stdio: "inherit" });
  execFileSync("codesign", ["--force", "--sign", "-", "--identifier", BUNDLE_ID, APP], { stdio: "inherit" });
}

// bootout returns before launchd has removed the job; a bootstrap in that window fails.
function bootstrap() {
  for (let attempt = 0; ; attempt++) {
    try {
      execFileSync("launchctl", ["bootstrap", domain(), PLIST], { stdio: "pipe" });
      return;
    } catch (e) {
      if (attempt >= 20) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    }
  }
}

function bootout() {
  try {
    execFileSync("launchctl", ["bootout", `${domain()}/${LABEL}`], { stdio: "ignore" });
  } catch {
    // Not loaded.
  }
}
