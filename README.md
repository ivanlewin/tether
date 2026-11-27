# Tether

Search the content of every Claude Code session on your Mac, from a VS Code sidebar. Remote
control from iOS and a voice mode come next: see [DESIGN.md](DESIGN.md).

## Parts

- `packages/daemon`: indexes `~/.claude/projects/**/*.jsonl` into SQLite FTS5 (`~/.tether/index.db`)
  and serves a local HTTP API on `127.0.0.1:7433`. Node 24, TypeScript, no build step.
- `packages/vscode`: the Tether sidebar. Opens a hit in the official Claude Code panel.

## Install (macOS)

Requires Node 24+, pnpm, Xcode command line tools, and the Claude Code VS Code extension.

```sh
pnpm install
ln -sf "$PWD/packages/daemon/src/cli.ts" ~/.local/bin/tether   # any folder on your PATH
tether install-agent        # launchd keeps the daemon running; `tether uninstall-agent` removes it

cd packages/vscode
pnpm build
pnpm dlx @vscode/vsce package --no-dependencies --allow-missing-repository --skip-license
code --install-extension tether-0.0.1.vsix
```

Then reload VS Code and open Tether in the activity bar.

## CLI

```
tether index              # index new lines once
tether search <query>     # search from the terminal
tether serve              # watcher + HTTP API (what the launchd agent runs)
```
