# Tether

Work with the coding agents on your Mac from VS Code and from your phone: search every session,
control sessions remotely, and talk to them by voice.

## Decisions (2026-11-27)

| Topic             | Decision                                                                                   |
| ----------------- | ------------------------------------------------------------------------------------------ |
| Session ownership | Daemon owns remote sessions (Claude Agent SDK) + a "take it with me" resume handoff, with a lock |
| Agents in v1      | Claude Code only. Codex later.                                                             |
| Build order       | 1. daemon + search → 3a. voice on the Mac (read-only) → 2. iOS remote control → 3b. voice that acts |
| Network (phase 2) | Tailscale (private, no server)                                                             |
| Voice (phase 3)   | OpenAI Realtime over WebRTC; a dispatcher with tools, not a coder. First a web page on the Mac, later the native app |
| Repository        | `~/projects/tether`, `github.com/ivanlewin/tether` (private)                               |
| Usage figures     | Read them the way Orca reads them (Orca is MIT)                                            |

Why the daemon owns remote sessions: the official extension owns its own process, and another
program cannot type into its panel. The options were (A) the daemon runs sessions with the Agent
SDK, reliable but not shown in the official panel; (B) hand off by resume, which needs a lock
because two writers break a session; (C) `claude` in PTYs, as Orca does, which gives a terminal and
not the official panel. We chose A for remote and voice, plus B as a "take it with me" button.

## Architecture

```
 iPhone (SwiftUI) ◄── Tailscale ──► Daemon on the Mac (Node 24, TypeScript, no build step)
   └─ WebRTC ─► OpenAI Realtime       • Indexer: ~/.claude/projects/**/*.jsonl → SQLite FTS5
                                      • Session runner (phase 2): Claude Agent SDK
                                      • HTTP API (+ WebSocket in phase 2)
                                    ▲
 VS Code extension ─────────────────┘  search panel; opens a hit in the official Claude Code panel
```

## Facts this design relies on

- Claude Code writes one JSONL file per session: `~/.claude/projects/<cwd-slug>/<session_id>.jsonl`.
  Subagents write to `<session_id>/subagents/*.jsonl` (not indexed in v1).
- Useful records: `user` (index when not `isMeta` and not a `tool_result`), `assistant` (`text` and
  `tool_use` blocks), `ai-title`, `custom-title`. Most of the bytes are `attachment` and
  `api-request*` records, which the indexer skips before `JSON.parse`.
- The official extension opens any session by id: command `claude-vscode.editor.open(session_id,
  prompt?)` or URI `vscode://anthropic.claude-code/open?session=<id>&prompt=<text>`.
- Node 24's built-in `node:sqlite` has FTS5, so the daemon needs no native module.
- The project folder slug is the session's **first** `cwd` with every non-alphanumeric character
  replaced by `-`. A session that `cd`s keeps its first folder; that is what `sessions.cwd` holds.
- Each live Claude Code process writes `~/.claude/sessions/<pid>.json`: `sessionId`, `cwd`,
  `status` (`idle`/`busy`), `kind`, `entrypoint`, and `messagingSocketPath` (the peer socket that
  sessions use to message each other). Tether reads it to refuse moving a running session; phase 2
  can use the socket to reach a live VS Code session instead of resuming it.
- Codex writes `rate_limits` (5 h and weekly `used_percent`, `resets_at`) into its rollout JSONL.
  Claude Code keeps no usage figures on disk; the panel's numbers come from the API.

## Background service

`tether install-agent` writes the launchd agent `dev.tether.daemon` and builds `~/.tether/Tether.app`
(`Info.plist` with bundle id `dev.tether.app`, the Swift launcher `macos/launcher.swift` that
`execv`s Node, ad-hoc `codesign`). The plist names the app in `AssociatedBundleIdentifiers`, so
Login Items and the macOS notice say "Tether", not "Node.js Foundation".

- The Node path is resolved with `realpath` at install time: launchd has no PATH, and fnm/nvm give
  temporary shims. A Node upgrade that removes that version needs `install-agent` again.
- launchd gives a bare PATH, so the plist sets one (the Node folder, `~/.local/bin`, Homebrew,
  system folders). The daemon runs `git`, `security` and `codex`.
- `RunAtLoad`, `KeepAlive`, `ThrottleInterval` 10 s; log in `~/.tether/daemon.log`.
- `launchctl bootstrap` right after `bootout` can fail ("Bad request", I/O error 5), so install
  retries it.
- The `tether` command is a symlink from `~/.local/bin/tether` to `src/cli.ts`, so new code takes
  effect with no reinstall (restart the agent for the daemon).

## Search

- One FTS5 row per message: user prompts, assistant text, tool calls (name and a summary of at most
  2,000 characters, so long shell commands are searchable), and titles. Large tool outputs are not
  indexed.
- Tokenizer `unicode61 remove_diacritics 2`: `migracion` finds "Migración".
- Every word must match; the last word also matches as a prefix. Ranked by `bm25`; hits are grouped
  by session, with snippets labelled You, Claude, Tool or Title.
- Speed on 280 sessions (1.4 GB): first index about 2.5 s, an incremental run with no changes 6 ms,
  a search 1–4 ms.

## Grouping

Sessions group by repository: `git rev-parse --git-common-dir` folds worktrees and subfolders into
their repo. Inside a repo, sessions subgroup by checkout (`--show-toplevel`): the main checkout
splits by branch, each worktree is one subgroup. A repo with one subgroup shows flat.

A deleted folder cannot ask git, so `repo.ts` guesses, in order: inside a known repo's folder; a
branch only one known repo has; next to a repo named like its parent folder (`…/<repo>/<worktree>`)
**and** on a feature branch. Otherwise it is its own repo: a deleted clone on `main` must not merge
into a sibling. Each folder is resolved once into `dirs`; `how` records which rule decided.

Groups and subgroups whose folder no longer exists are marked "folder deleted" and sorted last; their
menu archives, moves or trashes all their sessions. Trash moves the files into `~/.Trash`.

Inside a repo, the main checkout has one subgroup per branch; each worktree is one subgroup (it
also shows the branch when the name differs from the folder). Subgroups sort by latest activity and
start collapsed. The current subgroup is pinned first, marked "current", and starts open. A search
opens all of them. A group or subgroup shows 8 sessions and a "Show N more" button.

## Archive

Archived = archived in Tether, or in the Claude Code extension (`hiddenSessionIds` in its VS Code
globalState, read from `state.vscdb`) and not unarchived in Tether since. Tether never writes
Claude's list, so Claude's panel does not see Tether's archive. Tether's own state is the `archive`
table, kept across index rebuilds. Claude's auto-archive setting does not apply in Tether: Tether
only sees the sessions that Claude has already archived. Archived sessions show in a collapsed
"Archived" section at the bottom; archive gives an Undo button.

## Usage

Read the way Orca reads it (github.com/stablyai/orca, MIT, `src/main/rate-limits/providers`):

- Claude: the OAuth token from the Keychain item `Claude Code-credentials`, then
  `GET api.anthropic.com/api/oauth/usage`; its `limits[]` list becomes the windows (session, weekly,
  weekly per model). Tether never refreshes the token (that would rotate it under Claude Code); a
  401 waits for Claude Code to run. The endpoint 429s under frequent polling: at most every 2 min.
- Codex: `codex app-server` over JSON-RPC (`initialize`, `initialized`,
  `account/rateLimits/read`). Codex keeps its own login; Tether touches no Codex credential.
- Not done yet: Orca's passive Claude source, a statusline script that receives `rate_limits` from
  Claude Code ≥ 2.1.80. It needs a terminal session; the VS Code panel does not run statuslines.

## Renaming a session

`POST /sessions/:id/rename {title}` appends `{"type":"custom-title","sessionId","customTitle"}`,
the record that Claude Code's own rename writes; the newest one wins in Claude's panel too. The name is
trimmed, inner whitespace becomes one space, it is cut at 200 characters, and an empty name is
refused. Earlier bytes of the file do not change. An open Claude Code tab keeps the old name in
memory until the session opens again; the reply has `running` so the extension can say so.

## New session

The sidebar's + button runs `claude-vscode.editor.open` with no session id, which starts a new
session. "New session here" on a group or subgroup does the same in that folder, in a new window
when this window does not have the folder.

## Moving a session

`POST /sessions/:id/move {cwd}` (header `x-tether: 1`) refuses a running session, writes the JSONL
under the target's slug with only the `"cwd"` fields rewritten (byte-for-byte otherwise), moves the
`<id>/` sidecar folder (subagents, tool results), and removes the original.

`POST /sessions/:id/trash` also refuses a running session. It moves the JSONL and the sidecar
folder into a folder `~/.Trash/Tether - <title> - <id8>`, so you can restore them from Finder.

## HTTP API

The daemon listens on `127.0.0.1:7433` only. Every request must carry `Host: 127.0.0.1:7433` or
`localhost:7433` (403 `forbidden_host` otherwise). Every POST must carry `x-tether: 1`, so a plain
web form cannot write.

| Route                          | Does                                                          |
| ------------------------------ | ------------------------------------------------------------- |
| `GET /health`                  | `{ok: true}`                                                  |
| `GET /search?q=`               | hits grouped by session                                       |
| `GET /sessions`                | recent sessions                                               |
| `GET /sessions/:id/messages`   | the indexed messages of one session                           |
| `GET /groups?q=`               | `{groups, archived}`: repos, subgroups, sessions              |
| `GET /resolve?cwd=`            | `{repo_root, worktree, branch}` for a folder                  |
| `GET /usage?refresh=1`         | Claude and Codex limits                                       |
| `GET /voice`                   | the voice page                                                |
| `POST /sessions/:id/move`      | `{cwd}`; 409 when the session runs                            |
| `POST /sessions/:id/trash`     | 409 when the session runs                                     |
| `POST /sessions/:id/rename`    | `{title}`                                                     |
| `POST /archive`                | `{ids, archived}`                                             |
| `POST /voice/session`          | a short-lived OpenAI client secret; 409 `no_key`              |
| `POST /voice/tool`             | `{name, arguments}`; tool errors come back as `{error}`, 200  |

## VS Code extension

- Two webview views in the `tether` activity bar container: `tether.usage` and `tether.sessions`.
  The setting `tether.daemonUrl` (default `http://127.0.0.1:7433`) names the daemon.
- The webview never calls the daemon; the extension host fetches and posts results to it.
- The webview CSP uses a nonce, which blocks inline `style` attributes: set styles from script
  (CSSOM). Context menus use `data-vscode-context` (`webviewSection` = `session`, `group` or
  `subgroup`, plus `archived` and `deleted`).
- A session from a folder that this window does not have opens in a new window for that folder.
  The extension saves a pending open in `globalState` (valid 2 minutes); Tether in the new window
  opens it on activation. "New session here" uses the same path.
- The Usage view polls every 60 s while it is visible; the status bar item shows the 5-hour figures
  and opens the view.
- The sessions list refreshes when the view becomes visible or on Refresh; there is no push yet.
- The mic button opens `/voice` in the browser (`openExternal`).

## Voice

A web page served by the daemon at `http://127.0.0.1:7433/voice` (a browser, because VS Code
webviews cannot use the microphone; localhost is a secure context, so `getUserMedia` works).

```
 page ── POST /voice/session ─► daemon ── API key from Keychain ─► POST /v1/realtime/client_secrets
  │  ◄── short-lived key ───────┘          (model, instructions, tools, semantic VAD, voice)
  ├── WebRTC (SDP to /v1/realtime/calls, data channel "oai-events") ──► OpenAI Realtime
  └── function_call in response.done ─► POST /voice/tool ─► index ─► function_call_output, response.create
```

- The standard API key lives in the Keychain item `tether-openai` (label "Tether OpenAI API key";
  `tether set-openai-key`); only the daemon reads it. The browser gets a short-lived client secret
  (`ek_…`, valid 10 minutes).
- `set-openai-key` reads the key itself (hidden input, or stdin) and sends
  `add-generic-password` to `security -i` on stdin. `security`'s own `-w` prompt cuts input at 128
  characters, and OpenAI project keys are longer (about 164).
- The key needs only the **Realtime** (`/v1/realtime`) permission = Request. If the transcript shows
  "(not heard clearly)", check if Audio is also needed.
- Tools are read-only for now: `search_sessions` (prefers prompt and reply text over tool output),
  `list_sessions` (`live` from `~/.claude/sessions/*.json`: busy or idle; or `recent`),
  `read_session` (text messages, code replaced by `[code]`). Results are short, made to be spoken.
- Model, voice and transcription model: `TETHER_VOICE_MODEL` (`gpt-realtime-2.1`), `TETHER_VOICE`
  (`marin`), `TETHER_TRANSCRIBE_MODEL` (`gpt-transcribe`).
- Every request must carry `Host: 127.0.0.1:7433` or `localhost:7433`, so a DNS-rebinding page
  cannot read sessions or spend the key.
- Next: tools that act (send a prompt, start a session, answer a permission request) need the
  phase-2 session runner; the iPhone needs the native app for a locked screen.

## Status (2026-11-27)

Done: phase 1 (daemon, incremental index with a byte offset per file, search, sidebar, grouping,
move, archive, trash, rename, new session, usage) and phase 3a (voice page, read-only tools). The
index lives in `~/.tether/index.db`; a schema change (`SCHEMA_VERSION` in `db.ts`) rebuilds it on
start, and keeps the `archive` table.

Not tested by an agent (needs a person): opening a hit in the official panel from another folder,
the WebRTC voice call, the context menus and the + button in a real VS Code window.

## Known limits

- Subagent sessions and Codex sessions are not indexed.
- Tether's archive does not show in Claude's panel (see Archive).
- A deleted folder's repo is a guess (see Grouping). Four deleted folders are their own groups
  today: `test-reportes`, `endless.messaging` and two old Orca worktrees.
- The voice tools only read; acting needs the phase-2 session runner.

## Phase 2 plan (iPhone remote)

There is no spec yet. Step 1 is to investigate, write the answers and a spec (API, events, lock
states, screens) here, and get an OK before building:

1. Does Claude Code's own Remote Control (or claude.ai/code) already control a local session from
   the phone? If yes, what must Tether still do?
2. The lock: how does the daemon know that a session is open in VS Code or a terminal (`live.ts`)?
   On handoff: ask the open one to stop, refuse, or something else? Can `messagingSocketPath` send
   a prompt to a live session without a resume? Find its protocol first.
3. Session runner: resume by session id in the session's cwd with the Agent SDK
   (`@anthropic-ai/claude-agent-sdk`); stream events to the phone; send permission requests
   (`canUseTool`) to the phone; what happens when the phone disconnects.
4. Transport and auth: WebSocket (or SSE) over Tailscale (tailnet interface or `tailscale serve`).
   Keep the 127.0.0.1 API and the Host check. Real auth: a paired device token in the iOS Keychain.
5. The app (SwiftUI): session list grouped like the sidebar, a live session view, a composer,
   permission prompts, a new session in a folder, notifications (idle, permission), and what the
   phone needs when the Mac sleeps. Leave room for voice later.

Step 2: thin vertical slices (list → read live → prompt an idle daemon-owned session → permission
prompts → handoff from VS Code → notifications), each tested against a sandbox
(`TETHER_CLAUDE_HOME`, `TETHER_DB`, `TETHER_PORT`). Ask before costs: Apple developer account,
TestFlight, paid Tailscale features.

## Later

- Index Codex sessions (`~/.codex/sessions`) and subagent sessions.
- Orca's passive Claude usage source (statusline), for terminal sessions.
- Push updates from the daemon to the sidebar.

## Open questions

- Phase 2: how does the daemon know that a session is open in the official panel (the lock)?
- Phase 2: does Claude Code's own Remote Control already cover the phone part?
- Phase 3: iOS background audio with a locked screen (see `~/projects/talk/PLAN.md`).
