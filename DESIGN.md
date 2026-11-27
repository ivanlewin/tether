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

## Archive

Archived = archived in Tether, or in the Claude Code extension (`hiddenSessionIds` in its VS Code
globalState, read from `state.vscdb`) and not unarchived in Tether since. Tether never writes
Claude's list, so Claude's panel does not see Tether's archive. Tether's own state is the `archive`
table, kept across index rebuilds.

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
the record that Claude Code's own rename writes; the newest one wins in Claude's panel too. An open
Claude Code tab keeps the old name in memory until the session opens again.

## New session

The sidebar's + button runs `claude-vscode.editor.open` with no session id, which starts a new
session. "New session here" on a group or subgroup does the same in that folder, in a new window
when this window does not have the folder.

## Moving a session

`POST /sessions/:id/move {cwd}` (header `x-tether: 1`) refuses a running session, writes the JSONL
under the target's slug with only the `"cwd"` fields rewritten (byte-for-byte otherwise), moves the
`<id>/` sidecar folder (subagents, tool results), and removes the original.

## Voice

A web page served by the daemon at `http://127.0.0.1:7433/voice` (a browser, because VS Code
webviews cannot use the microphone; localhost is a secure context, so `getUserMedia` works).

```
 page ── POST /voice/session ─► daemon ── API key from Keychain ─► POST /v1/realtime/client_secrets
  │  ◄── short-lived key ───────┘          (model, instructions, tools, semantic VAD, voice)
  ├── WebRTC (SDP to /v1/realtime/calls, data channel "oai-events") ──► OpenAI Realtime
  └── function_call in response.done ─► POST /voice/tool ─► index ─► function_call_output, response.create
```

- The standard API key lives in the Keychain item `tether-openai` (`tether set-openai-key`); only the
  daemon reads it. The browser gets a short-lived client secret.
- Tools are read-only for now: `search_sessions` (prefers prompt and reply text over tool output),
  `list_sessions` (`live` from `~/.claude/sessions/*.json`: busy or idle; or `recent`),
  `read_session` (text messages, code replaced by `[code]`). Results are short, made to be spoken.
- Model, voice and transcription model: `TETHER_VOICE_MODEL` (`gpt-realtime-2.1`), `TETHER_VOICE`
  (`marin`), `TETHER_TRANSCRIBE_MODEL` (`gpt-transcribe`).
- Every request must carry `Host: 127.0.0.1:7433` or `localhost:7433`, so a DNS-rebinding page
  cannot read sessions or spend the key.
- Next: tools that act (send a prompt, start a session, answer a permission request) need the
  phase-2 session runner; the iPhone needs the native app for a locked screen.

## Phase 1 (this phase)

- `tether index`: incremental index (byte offset per file; a shrunk file is indexed again).
- `tether search <query>`: hits grouped by session, ranked by bm25, with snippets.
- `tether serve`: watches the folder and serves `GET /search`, `GET /sessions`,
  `GET /sessions/:id/messages` on `127.0.0.1`.
- VS Code extension: a search command that opens the hit in the official panel.

The index lives in `~/.tether/index.db`.

## Open questions

- Phase 2: how does the daemon know that a session is open in the official panel (the lock)?
- Phase 2: does Claude Code's own Remote Control already cover the phone part?
- Phase 3: iOS background audio with a locked screen (see `~/projects/talk/PLAN.md`).
