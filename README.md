# Tether

Search Claude Code and Codex sessions on your Mac, choose an agent and model, and continue work
by text or voice from a VS Code tab or browser. Remote control from iOS comes next: see [DESIGN.md](DESIGN.md).

## Parts

- `packages/daemon`: indexes `~/.claude/projects/**/*.jsonl` and `~/.codex/sessions/**/*.jsonl` into SQLite FTS5 (`~/.tether/index.db`)
  and serves a local HTTP API on `127.0.0.1:7433`. Node 24, TypeScript, no build step.
  It also serves the web app at `/`: conversations from both agents, with text and voice.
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

## Agents and models

The model button beside the attachment icon opens a compact picker with **Claude Code** and
**Codex** tabs. Choose **Default**, pick an available model, or use **Use a model ID…**. Claude suggestions
use the `sonnet`, `opus`, and `haiku` aliases; Codex choices come from its own `model/list`
catalog. Choices are saved per session, including messages waiting in the queue.

Install and sign in to each CLI you want to use. Claude runs through the Claude Agent SDK;
Codex runs through [`codex app-server`](https://learn.chatgpt.com/docs/app-server), using its own
login and configuration. Coding tasks use those accounts; the OpenAI key below is for voice.

Antigravity (Google's `agy` CLI, Gemini 4 models) is the third agent: install it with Google's
script, run `agy` once to sign in, and pick it in the composer's picker. The models are those of
your plan.

To continue with the other agent (for example after a plan limit), choose it in the composer's
picker and send. The conversation stays one conversation: the first time, Tether starts the other
agent's native session in the same folder with the conversation so far as context (up to 60,000
characters, tool results included); when you go back to an agent, its own session continues with
only what happened since its last turn. A thin line shows where the agent changed. Hidden
reasoning and permission decisions are not transferred. Switching is manual. Close a session in its original app before continuing it in Tether; Codex
ownership detection uses open rollout files where available.

Codex sessions can be read, searched, continued, and archived in Tether. Manage their names and
files in Codex; Claude's rename/move/trash operations are blocked for Codex histories. Image
messages can be sent to Codex, but historical Codex images currently appear as attachment counts.

If a page is newer than the background service, the picker reports that Tether needs a restart
instead of showing a generic model or handoff failure. Restart only after active work finishes:
`launchctl kickstart -k gui/$(id -u)/dev.tether.daemon`, then reload the Tether tab.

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

## Session ids

Tether shows and copies a session as `tether_<id>`, for example
`tether_47438684-0ca6-4ee2-a35b-a754f8792450`. The part after `tether_` is the agent's own session
id: a Claude Code session UUID, a Codex thread UUID or an Antigravity session UUID. Tether does not
make new ids, because Claude Code resume, its panel link and the file names need the agent's id.
The page URL (`/?session=tether_…`), the HTTP API and the CLI take both forms.

## CLI

```
tether index              # index new lines once
tether search <query>     # search from the terminal
tether session <id>       # what a session id points to (agent, file, folder, title, page URL), as JSON
tether serve              # watcher + HTTP API (what the launchd agent runs)
tether install-agent      # install or update the launchd agent and Tether.app
tether uninstall-agent    # remove them
tether set-openai-key     # save the OpenAI key for voice in the Keychain
```

## Test without real data

Never test on your real `~/.claude` or `~/.codex`. These variables point the daemon at a sandbox:

| Variable                  | Default                        |
| ------------------------- | ------------------------------ |
| `TETHER_CLAUDE_HOME`      | `~/.claude`                    |
| `TETHER_CODEX_HOME`       | `~/.codex`                    |
| `TETHER_CODEX_BIN`        | `codex` on PATH               |
| `TETHER_DB`               | `~/.tether/index.db`           |
| `TETHER_PORT`             | `7433`                         |
| `TETHER_TRASH`            | `~/.Trash`                     |
| `TETHER_LIVE_MODEL`       | `gpt-live-1.2`                 |
| `TETHER_VOICE`            | `marin`                        |
| `TETHER_TRANSCRIBE_MODEL` | `gpt-transcribe`               |
| `TETHER_OPENAI_KEY_ID`    | found with the Admin key       |

For example: `TETHER_CLAUDE_HOME=/tmp/sandbox/claude TETHER_CODEX_HOME=/tmp/sandbox/codex TETHER_DB=/tmp/t.db TETHER_PORT=7498 tether serve`.

Run `pnpm --filter @tether/daemon test` for integration tests using temporary histories and a fake
Codex app-server; these tests make no model requests. `pnpm --filter @tether/daemon typecheck` and
`pnpm --filter tether build` check the daemon and VS Code extension.
