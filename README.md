# Tether

Search the content of every Claude Code session on your Mac, from a VS Code sidebar, and ask about
them by voice. Remote control from iOS comes next: see [DESIGN.md](DESIGN.md).

## Parts

- `packages/daemon`: indexes `~/.claude/projects/**/*.jsonl` into SQLite FTS5 (`~/.tether/index.db`)
  and serves a local HTTP API on `127.0.0.1:7433`. Node 24, TypeScript, no build step.
  It also serves the web app at `/`: every Claude Code conversation, live, with text and voice.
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

`install-agent` writes `~/Library/LaunchAgents/dev.tether.daemon.plist` and builds
`~/.tether/Tether.app`, so macOS shows "Tether" in Login Items. The log is `~/.tether/daemon.log`.
The agent points at the Node binary that ran `install-agent`. If you remove that Node version
(fnm, nvm), run `tether install-agent` again.

After a change to the daemon code, restart it:

```sh
launchctl kickstart -k gui/$(id -u)/dev.tether.daemon
```

## Voice

Talk to Claude Code like you talk to ChatGPT's voice mode: you speak, Claude Code does the work,
and a voice (OpenAI GPT-Live) tells you what it did. You can interrupt at any time, say "stop" to
stop a task, and answer Claude Code's permission questions with "yes" or "no".

Make an OpenAI API key (platform.openai.com/api-keys) with **Realtime** and **Live** = Request
(optional: **Responses** = Write, so long conversations keep their full history). Leave the other
permissions on None. Then save it in the Keychain:

```sh
tether set-openai-key            # asks for the key with hidden input
pbpaste | tether set-openai-key  # or read it from the clipboard
```

The key goes to the Keychain through `security`'s stdin, never on a command line. The command
then tests the key with OpenAI.

Push the mic button in the Sessions title bar (or right-click a session → Continue by voice). The
page opens in the browser, because VS Code webviews cannot use the microphone. Choose the folder
and a new or earlier session, then push Space. Claude Code runs with your own login, settings and
permission rules; the session shows in the Claude Code panel afterwards. Voice audio costs money
per minute: end the conversation when you do not use it.

## The sidebar

- **Usage**: Claude and Codex plan limits. The status bar shows the 5-hour figures.
- **Sessions**: an empty box shows recent sessions; type to search the content of all sessions.
  ↑/↓ selects, Enter opens, F2 renames, Esc clears.
- Sessions group by repository, and inside it by branch (main checkout) or worktree. The current
  folder comes first. The filter button sorts the other groups (recent, name, or drag to order).
- Right-click a session: Open, Open in new window, Rename…, Move to another folder…,
  Archive/Unarchive, Copy session id, Move to Trash….
- Right-click a group or subgroup: New session here, Archive all, Move all sessions to…,
  Move all sessions to Trash….
- Title bar: mic (voice page), + (new Claude Code session), sort, refresh.

## CLI

```
tether index              # index new lines once
tether search <query>     # search from the terminal
tether serve              # watcher + HTTP API (what the launchd agent runs)
tether install-agent      # install or update the launchd agent and Tether.app
tether uninstall-agent    # remove them
tether set-openai-key     # save the OpenAI key for voice in the Keychain
```

## Test without real data

Never test on your real `~/.claude`. These variables point the daemon at a sandbox:

| Variable                  | Default                        |
| ------------------------- | ------------------------------ |
| `TETHER_CLAUDE_HOME`      | `~/.claude`                    |
| `TETHER_DB`               | `~/.tether/index.db`           |
| `TETHER_PORT`             | `7433`                         |
| `TETHER_TRASH`            | `~/.Trash`                     |
| `TETHER_VOICE_MODEL`      | `gpt-realtime-2.1`             |
| `TETHER_VOICE`            | `marin`                        |
| `TETHER_TRANSCRIBE_MODEL` | `gpt-transcribe`               |

For example: `TETHER_CLAUDE_HOME=/tmp/sandbox TETHER_DB=/tmp/t.db TETHER_PORT=7498 tether serve`.
