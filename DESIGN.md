# Tether

Work with the coding agents on your Mac from VS Code and from your phone: search every session,
control sessions remotely, and talk to them by voice.

## Decisions (2026-11-27)

| Topic             | Decision                                                                                   |
| ----------------- | ------------------------------------------------------------------------------------------ |
| Session ownership | Daemon owns remote sessions (Claude Agent SDK) + a "take it with me" resume handoff, with a lock |
| Agents in v1      | Claude Code + Codex + Antigravity (Gemini 4), selectable models; one conversation can change agent with the picker.              |
| Build order       | 1. daemon + search → 3. voice on the Mac (talks to Claude Code) → 2. iOS remote control → voice in the iOS app |
| Network (phase 2) | Tailscale (private, no server)                                                             |
| Voice (phase 3)   | Like ChatGPT voice, but the agent is Claude Code: GPT-Live (client delegation) is only the voice; every task goes to Claude Code. A web page on the Mac first, later the iOS app |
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
   └─ WebRTC ─► OpenAI GPT-Live       • Indexer: ~/.claude/projects/**/*.jsonl → SQLite FTS5
                                      • Session runner (phase 2): Claude Agent SDK
                                      • HTTP API (+ SSE and a token-auth listener in phase 2)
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
  `status` (`idle`/`busy`/`waiting` + `waitingFor`), `kind`, `entrypoint`, `bridgeSessionId` (when
  Remote Control is on), and `messagingSocketPath` (the peer socket that sessions use to message
  each other). Tether reads it to refuse moving a running session. The peer socket cannot drive a
  session: see "Phase 2 findings", question 2.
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

## Pull requests (2026-12-20)

As the pull request menu in Claude Desktop, for the checkouts in the list (`prs.ts`). The daemon
uses the person's own `gh` login; it keeps no GitHub token.

- Every 2 minutes (30 s while a pull request waits to merge), for each repository with a GitHub
  `origin` and a session in the last 14 days: one `gh pr list --state all --limit 50`. The pull
  request of a branch is its open one, else its newest; pull requests from forks do not count.
  `gh repo view` gives the default branch and the merge method (`viewerDefaultMergeMethod`), read
  again each hour.
- The list: a chip on the folder row (`#1123` and a coloured dot) and in the header of the open
  session (`#1123 Checks passed`). The chip opens a menu: Open on GitHub, Copy link, and two check
  boxes. A long-lived branch (`main`, `staging`, the default branch, …) shows only an open pull
  request: that is a release, and its sessions are not done when it merges.
- Auto-archive on merge or close: on by default, not for a release. When the pull request merges
  or closes, the sessions of its branch that started before the close go to Archived, after all of
  them have been quiet for 3 minutes and none works (Claude often writes its summary after the
  merge). Tether does it once for each pull request: a session that the person unarchives stays.
  It acts only on pull requests that close after Tether started to watch (`pr_settings.watch_since`),
  so the first start does not archive every old branch; a check that the person sets on an older
  pull request acts at once.
- Merge when ready: off by default, for one pull request; a release asks first. Tether merges with
  `gh pr merge <n> --<method> --match-head-commit <sha>` when the pull request is not a draft, every
  check passed (a cancelled check is a failure; with no check at all, after 5 minutes), GitHub says
  `MERGEABLE`, no review asks for changes, no session of the branch works or has a queue, and the
  checkout has no commit that GitHub does not have. Not `gh pr merge --auto`: Endless requires no
  check, so GitHub would merge at once. A failed merge shows its error and waits for a new push.
- The options are the table `pr_options`, kept across index rebuilds; `GET /groups` puts `pr` on
  each subgroup; `POST /prs/options {repo_root, number, merge_when_ready?, auto_archive?}` changes
  them and looks at GitHub again at once.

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

## OpenAI spend

What Tether's own calls with the OpenAI key cost: voice (GPT-Live), read aloud (`gpt-4o-mini-tts`)
and dictation (`gpt-transcribe`). The key cannot read OpenAI's costs API (it lacks the
`api.usage.read` scope), so `spend.ts` counts each call and prices it with OpenAI's list prices
(read 2026-12-18). Rows are in the `openai_spend` table, kept across index rebuilds. Counting
started on 2026-12-18; earlier calls are only on OpenAI's usage page.

- Voice: `session.usage.updated` and `session.closed` give the billed `usage.seconds` (cumulative).
  All seconds are priced at the active rate ($0.05/min; standby is $0.02/min), plus $0.02/min of
  video while the screen is shared. A session with no usage event is priced by its time from the
  press to the end. `session.closed` writes its raw `usage` to the log.
- Read aloud: text tokens (characters / 4) and audio tokens (1250 a minute; the length comes from
  the MP3's bytes and its bitrate).
- Dictation: OpenAI's `usage.seconds` when it gives it, else the recording's length.
- `GET /spend`: today, last 7 days, this month and all time, by feature, and 30 days. The web app
  shows this month at the foot of the sidebar; a click opens the details.

OpenAI's own figures (`costs.ts`) need an OpenAI Admin key. `tether set-openai-admin-key` keeps
it in its own Keychain item (`tether-openai-admin`); Tether uses it only for these reads. The
daemon finds the tracking id (`key_…`) of the API key: it lists the organization's projects and
their API keys and takes the one key whose redacted value ("sk-…...C3YA") has the same start and
end (`TETHER_OPENAI_KEY_ID` sets it instead). Each key it finds goes into the table
`openai_keys` (kept across index rebuilds), and the figures add up all keys in it, so a replaced
key keeps its history; `tether add-openai-key-id key_…` adds a key that Tether never used with
the Admin key. Then `GET /v1/organization/costs` with one `api_key_ids` per key, `bucket_width=1d`
and `group_by=line_item` and `group_by=api_key_id`, from the earlier of 30 days ago and the first
of the month (UTC days). The result is kept 10 minutes (1 minute for an error).
`GET /spend` adds `openai`: `{status: "ok", key, keys, periods, lines, days}`, or `no_key`,
`no_admin_key` or `{status: "error", error}`. With OpenAI's figures the sidebar line shows them;
without, it says "(counted)" and the panel tells how to add the Admin key.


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
| `GET /spend`                   | OpenAI spend that Tether counted, and OpenAI's costs of the key (`?refresh=1`) |
| `GET /voice?cwd=&session=`     | the voice page                                                |
| `GET /talk/targets`            | folders that exist, with their recent sessions (`running`)    |
| `GET /talk/:id/events`         | SSE: Claude Code's side of a voice conversation               |
| `POST /sessions/:id/move`      | `{cwd}`; 409 when the session runs                            |
| `POST /sessions/:id/trash`     | 409 when the session runs                                     |
| `POST /sessions/:id/rename`    | `{title}`                                                     |
| `POST /archive`                | `{ids, archived}`                                             |
| `POST /prs/options`            | `{repo_root, number, merge_when_ready?, auto_archive?}`: a pull request's choices |
| `POST /talk/prepare`           | `{sdp, cwd, session_id?, title?, voice?}` → `{prep_id, sdp, expires_at}` (Instant Connect); `{native: true}` opens a spare WebSocket |
| `POST /talk`                   | `{sdp \| prepared \| native, cwd, session_id?, title?, voice?}` → `{talk_id, live_id, sdp?}`; 409 `no_key`, `stale_ticket` |
| `POST /talk/:id/attach`        | `{live_id}`: the session id that a prepared connection got (`session.started`) |
| `POST /talk/:id/answer`        | `{ask_id, allow}`: a permission answer from the page          |
| `POST /talk/:id/interrupt`     | stops Claude Code's current turn                              |
| `POST /talk/:id/close`         | ends the voice session; a running turn finishes               |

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
- The mic button opens `/voice?cwd=<workspace folder>` in the browser (`openExternal`); "Continue
  by voice" on a session adds `&session=<id>`.

## Voice

Voice like ChatGPT's (talk naturally, interrupt at any time), but the agent is Claude Code. GPT-Live
(OpenAI) is only the voice: it listens, takes turns and speaks. With **client delegation** it hands
every real request to Tether, and Tether gives it to Claude Code.

```
 browser ──WebRTC audio, data channel "oai-events" (transcripts)──► GPT-Live (gpt-live-1.2)
   │  POST /talk {sdp, cwd, session_id?} ─► daemon ── POST /v1/live/sessions {session, transport:{webrtc, sdp}}
   │  ◄── SDP answer ─────────────────┘   └── WebSocket /v1/live/sessions/{id}/attach (sideband)
   │                                          ├─ ◄ session.input_transcript.delta, session.delegation.created
   │                                          └─ ► session.thinking.append (quiet) / session.commentary.append (spoken)
   └── GET /talk/:id/events (SSE) ◄── talk.ts ◄──► runner.ts (the same run as the web app's text)
```

- `session.delegation.created` has no task text. `talk.ts` takes the person's words between the
  last delegation and this one (`offset_ms` marks it; fragments that start later belong to the next
  one), waits 500 ms for late fragments, and handles delegations one at a time.
- Routing of the words: a pending permission request → allow on "yes / sí / dale…", otherwise deny
  with the person's words as the message; a pending `AskUserQuestion` → the words are the answer;
  "stop / para / cancel…" while busy → `interrupt()`; otherwise a new user message (queued while
  Claude Code is busy; Claude Code reads queued messages together).
- Back to the voice: tool steps as `thinking` at most every 4 s (so it can answer "what is it
  doing?" without speaking unprompted); permission requests, questions and the final reply as
  `commentary`, which GPT-Live speaks in its own words. Markdown is made speakable and cut to
  1800 characters (the 500-token limit per append). The page shows the full reply.
- Claude Code runs with the person's own login, settings, permission rules and default mode (no
  `permissionMode` is passed, so it is what `claude -p` would use; "auto" here) and the installed
  `~/.local/bin/claude`. Its sessions are normal sessions in `~/.claude/projects`.
- In the web app (2026-12-01): the voice is a mode of the open session, not a page of its own. The
  mic button in the composer starts it; a strip over the composer shows the state (listening,
  speaking, muted), a live caption, Mute (M) and End. The person can still type while it is on.
  `/voice` and the VS Code command open the web app with `?voice=1`.
- One run per session: `talk.ts` sends through `runner.ts`, so voice and text share the run, its
  questions and Stop, and the VS Code handoff (a session that is idle in VS Code moves here at the
  first request). The voice also speaks the results of typed messages. Ending the voice does not
  end the run.
- A message from the voice starts with `[voice] ` (`VOICE_MARK`). Every run's system prompt
  addition (`TETHER_PROMPT` in `runner.ts`) tells Claude Code that such a message is a speech
  transcript and asks for a short spoken summary first (no code in it). The transcript strips the
  mark and the page shows a voice mark.
- Mac audio (2026-12-02), for the VS Code tab: `POST /talk {native: true, …}`. The daemon opens
  GPT-Live's primary WebSocket (`session.start` with `audio/pcm` 24 kHz; delegations and transcripts
  arrive on it too) and runs `tether-audio` (`macos/audio.swift`): AVAudioEngine with voice
  processing (echo cancellation), microphone PCM on stdout, audio to play on stdin. GPT-Live sends
  its audio at speaking speed, silence included (measured: 22.1 s of audio over 22.4 s), and it has
  no "stop playback" event: when the person interrupts it simply sends other audio, so the helper
  keeps a short queue (at most 0.6 s). Levels and captions go to the page over the talk's SSE. The
  helper is built on first use (`xcrun swiftc`, embedded Info.plist with a microphone text, ad hoc
  signature `dev.tether.audio`) into `~/.tether/tether-audio`. Because Tether.app's launcher
  `execv`s node, macOS would treat a child of the daemon as node for the microphone; so the helper
  starts itself again with responsibility disclaimed (`responsibility_spawnattrs_setdisclaim`, as
  Terminal and VS Code do), and macOS asks for "Tether Voice". One Mac-audio conversation at a time.
- Answers and Stop on screen go through the session routes (`web.ts`); the voice hears of an
  answer on screen through the run's `asked` event.
- Tested end to end (2026-11-27) in headless Chrome with a recorded voice as a fake microphone
  (`--use-file-for-fake-audio-capture` needs `--disable-features=AudioServiceOutOfProcess,AudioServiceSandbox`
  to read the file): the request was transcribed, delegated, done by Claude Code, and spoken back
  about 20 s after the start. Permission answers by voice, the word split between quick
  delegations, and "stop" were tested with simulated GPT-Live events.
- The key: Keychain item `tether-openai` (`tether set-openai-key`, which reads the key itself,
  because `security`'s own prompt cuts input at 128 characters). It needs **Realtime** and **Live**
  = Request. Without **Responses: Write**, GPT-Live cannot compact a long conversation and keeps
  only the recent part (the page shows a notice).
- Instant Connect (2026-12-18). The page prepares the connection before the person presses the
  mic, so the press only applies an SDP answer that the page has already:
  - WebRTC: when the mic can start, the page makes a peer connection with an audio transceiver and
    no microphone, and sends its offer to `POST /talk/prepare`. The daemon builds the GPT-Live
    session for that conversation (instructions, voice) and calls `POST /v1/live/connections`. A
    ticket costs nothing until it is used, and lasts 5 hours; the page makes a new one after 30
    minutes (the offer's network addresses can change) or when the conversation, agent or voice
    changes. On the press, the page sends `POST /talk {prepared}`, applies the answer and asks for
    the microphone at the same time, and puts the microphone on the connection with
    `replaceTrack`. The session starts by itself; the page sends its id (`session.started`) to
    `POST /talk/:id/attach`, and the daemon attaches the sideband (the replay of the last 3 seconds
    covers anything said before). A ticket for another target gets 409 `stale_ticket`, and the page
    connects as before.
  - Mac audio: there is no ticket for the WebSocket path. `POST /talk/prepare {native}` opens
    GPT-Live's primary WebSocket without `session.start`, which saves its handshake. GPT-Live
    closes an idle one after 5 minutes, so the daemon replaces it every 4 minutes, while a page
    asked for it in the last 30 minutes. `session.warm` is not enabled for Tether's key. The audio
    helper now starts while GPT-Live starts; microphone audio before `session.started` waits (at
    most 3 s).
  - Measured (2026-12-18): in the browser, press to "Listening" 1.25 s with a ticket, 1.75 s
    without. Mac audio, press to `session.started`: 0.4 s with the spare WebSocket, 1.36 s
    without. gpt-live-1.2 also starts faster than 1.1 (WebSocket: about 1.2 s against 2.1 s).
- Screen sharing (2026-12-18, gpt-live-1.2). GPT-Live sees video only over WebRTC (H.264); its
  WebSocket has no video. Every WebRTC offer (prepared or not) has a `sendonly` video transceiver
  with no source, when the browser has H.264. Share in the voice strip asks for a screen or a window
  (`getDisplayMedia`, 10 to 15 frames a second, `contentHint` "detail") and puts it on that
  transceiver (`replaceTrack`); Share again, the browser's own Stop bar, or the end of the voice
  takes it off. `POST /talk/:id/screen {on, label}` tells the daemon, which tells GPT-Live with
  `session.thinking.append`. GPT-Live then answers simple questions about the screen itself.
  - Claude Code sees it too: while the screen is shared, each new request (not an answer or a
    stop) asks the page for a picture (SSE `frame`), during the 500 ms that the words settle. The
    page sends a JPEG at most 1568 px on the long edge (`ImageCapture` when the browser has it, so a
    window in the background still gives new frames) to `POST /talk/:id/frame {n, jpeg}`, and the
    message goes to Claude Code with the picture as an attachment. A request waits at most 1.5 s
    for it.
  - The VS Code tab cannot share (VS Code gives its page no screen and no microphone), so Share
    there ends the Mac-audio voice and opens the conversation in the browser with `?video=1`. That
    page shows "Share your screen and talk": one click starts the voice and the screen picker
    (browsers allow the picker only in a click).
  - Video costs $0.07 a minute while shared (audio alone $0.05). Tested in the sandbox with a fake
    screen (green): the voice answered "green" by itself, and a request went with a 1280×720
    picture.
- Settings: `TETHER_LIVE_MODEL` (`gpt-live-1.2`; 1.1 before 2026-12-18, at the same price), `TETHER_VOICE` (the default voice, `marin`),
  `TETHER_CLAUDE_BIN`.
- Voices: GPT-Live accepts marin, cedar, alloy, ash, ballad, coral, echo, sage, shimmer, verse
  (tested 2026-12-02, and on gpt-live-1.2 on 2026-12-18; fable, onyx and nova answer "Voice
  session access denied"). The composer has
  a picker (`GET /talk/voices`); the browser keeps the choice, and a change during a conversation
  restarts the voice with the new one.

## Web app (2026-12-01)

The person's request: the voice page becomes "mainly a Claude Code web app, with voice mode on
top". It shows the full conversation of any session, as Claude Code does, and it can drive a session
by text or by voice. Served by the daemon at `/` (no build step: plain HTML and JavaScript modules
in `packages/daemon/web/`). Later the iPhone can use the same page over Tailscale, so it is also
the first client of phase 2.

- Conversation: `transcript.ts` reads the session JSONL (the whole file once, then only new bytes),
  follows the active branch from the last record back through `parentUuid` (and across a compaction
  through `logicalParentUuid`), and turns it into items: user, command, assistant (Markdown),
  thinking, tool (call + result, an Edit as a diff), notice (compaction, errors, interrupts).
- Live: an SSE stream per open session sends changed items (the file is polled) and the activity
  from the pid file (busy, idle, waiting), also for sessions that VS Code runs.
- Routes (`web.ts`): `GET /` and `/web/*` (the page), `GET /sessions/:id/transcript?before=&limit=`
  (older items), `GET /sessions/:id/live` (SSE: `reset`, `items`, `session`, `activity`, `run`,
  `error`), `GET /live` (open Claude Code processes, for the sidebar dots), `POST /run {cwd,
  session_id?, text}` (send a message; without `session_id` it starts a new session and returns its
  id), `POST /sessions/:id/interrupt`, `POST /sessions/:id/answer {ask_id, allow, text?, answers?}`.
  POSTs need `x-tether: 1`, as all writes.
- In VS Code (2026-12-02): a click on a session in the sidebar opens it in the Tether tab ("Open";
  "Open in Claude Code" is in the session menu). "+" and "New session here" open the tab on a new
  session in that folder; "Open Tether" in the sidebar title opens the tab. Rename, Move and
  Archive are buttons on the row on hover, not menu items. The tab shows the web app: a webview with an iframe of the daemon's page
  and `?embed=vscode`. Everything works there except the microphone: VS Code webviews cannot use it
  (the Claude Code extension also records audio natively in the extension host, not in its
  webview). So in the tab the voice uses the Mac's own microphone and speaker through the daemon
  ("Mac audio", below), and links open in the browser.
- No side bar list in VS Code (2026-12-04): the Tether icon in the activity bar opens the Tether
  tab and closes the side bar again (a small "tether.launcher" panel does it). The tab's own list
  has the sidebar's actions and follows its saved sort settings. Usage stays in the status bar.
- The same list in a browser (2026-12-18): the rows and the project and folder headers have the
  same buttons and menus as in the VS Code tab. There the extension runs the actions with its own
  dialogs; in a browser the page runs them itself with the daemon's routes (`/sessions/:id/rename`,
  `/move`, `/trash`, `/archive`) and its own dialogs, and Archive offers Undo in a toast at the foot
  of the list. "Open in Claude Code" opens the Claude Code extension's link
  (`vscode://anthropic.claude-code/open?session=`). Only the VS Code terminal and "new window"
  items are not in a browser.
- Runs (`runner.ts`): one `ClaudeRun` per session that the daemon runs, with the person's own
  settings and login. A run with nothing to do for 15 minutes ends; the next message resumes the
  session. A message to a session that is busy (Tether's own run at work or waiting for an answer,
  VS Code at work, a terminal, another SDK app) goes to the queue.
- Attachments (`attach.ts`, 2026-12-02), as in Claude Code: paste, drop or pick pictures and files
  in the composer. Each one uploads at once (`POST /attachments`, the raw body, its name in
  `x-name`) to `attachments/<id>/` next to the index; `/run` and the queue take their ids. Pictures
  (PNG, JPEG, GIF, WebP up to 5 MB; the page makes a picture larger than 2000 px smaller) go as
  image blocks, as Claude Code sends a pasted picture. Other files stay on disk, and the message
  ends with "Attached files (from Tether):" and their paths; the runs have that folder in
  `additionalDirectories`, so Claude Code reads them without asking. The page shows the pictures of
  a message from `GET /sessions/:id/image/:uuid/:n` (from the session file) and the files by name.
  Tether does not delete old attachments yet.
- The queue ("Up next", `queue.ts`, 2026-12-02), like the one in the Endless chat: the daemon keeps
  one per session and sends one message after each finished turn; when VS Code holds the session,
  the next message waits until VS Code is idle, then the handoff runs. In the page: Pause and
  Continue, Move up and Move down, Edit (pauses while the editor is open), Remove with Undo (Undo
  pauses), and Send now. Tether cannot stop VS Code or a terminal.
  - Send now while Claude Code works in Tether's own run (2026-12-18): the message goes into the
    running turn (the run's streaming input), and nothing stops. Claude Code reads it at its next
    step: the step that runs (a command, a subagent) finishes first. Tested: a message sent while a
    subagent read files came after the subagent's report, in the same turn. The page shows it at
    once as a sent message that waits (`steered` in the answer). Codex and Antigravity take no
    message during a turn, so for them, and when the turn waits for an answer or the message
    changes the model, Send now stops the reply, and the queue sends the message when it ends.
  - Claude Code writes a message that arrives during a turn (Send now, or typed in VS Code or a
    terminal while it works) as an `attachment` record of type `queued_command` (`commandMode`
    "prompt", `origin.kind` "human"), not as a user record. The transcript shows it as the person's
    message, and the index makes it searchable (`queuedPrompt` in `parse.ts`; files indexed before
    2026-12-18 get it only after an index rebuild).
  Stop pauses the queue. It is in the daemon, not in the browser, so it goes on when the page
  closes; it is saved in `queue.json` next to the index and comes back paused after a restart.
  `POST /run` answers `{session_id, queued}` when the message waits; `POST /sessions/:id/queue`
  `{op: remove | restore | move | edit_start | edit | edit_cancel | pause | resume | send_now}`;
  the live stream sends `queue` events.
- Slices:
  1. Sidebar (groups and search from `/groups`) and the full conversation, live, read only.
  2. A text box: `runner.ts` keeps one `ClaudeRun` per session that the daemon runs; prompt,
     interrupt, permission requests and questions in the conversation; a new session in a folder.
     A session that another process holds is read only.
  3. Voice on top: the mic in the text box starts GPT-Live on the open session through
     `runner.ts`; `/voice` opens the app.
  4. Voice fixes: the word split between delegations, the transcription language. Then the handoff
     from VS Code (close the panel, then continue here).

## One session in two places (research, 2026-12-01)

The person asked: why not have a VS Code session open in VS Code and in the web app at the same time?

- **What breaks:** a session is one Claude Code process that writes the JSONL. A second process on
  the same session forks it (Phase 2 findings, 2: one turn was lost with no error). The VS Code
  panel's process takes input only from its panel.
- **The supported way is Remote Control.** "Work from both surfaces at once: … send messages from
  your terminal, browser, and phone interchangeably" (docs, remote-control). The VS Code extension
  supports it (`/rc`, or "Enable Remote Control for all sessions"; `remoteControlAtStartup`).
  Clients: claude.ai/code, the Claude iOS and Android apps, Claude Desktop. While it is connected,
  the transcript is stored on Anthropic's servers. Today no session on this Mac has it on (no
  `bridgeSessionId` in the pid files).
- **Tether cannot be one more Remote Control client in a supported way.** The client protocol
  exists (`@anthropic-ai/claude-agent-sdk/browser`: SSE on `/v1/code/sessions/{id}/events/stream`,
  POST `/events`), but Remote Control sessions are "elevated": a client needs the account's OAuth
  token, an enrolled trusted-device credential, and, for a session bound to this Mac, events signed
  with the Mac's device key. Tether would have to borrow Claude Code's own credentials and signing.
  That is a security boundary, undocumented, and alpha; Tether does not do it. The SDK's `/bridge`
  export is the worker side: it registers a new worker and supersedes the running one (close 4090),
  so it would take the session away from VS Code.
- **Channels do not fit:** they push `<channel>` events (not the person's prompts) into an
  interactive terminal session only; "through the Agent SDK, Claude Code ignores the flag", and the
  VS Code panel is an SDK host.
- **Decision (2026-12-01):** the person does not want claude.ai or the Claude app for this. Tether
  (on the Mac, later on the phone, with its own voice mode) is the place to use a session. So Tether
  does not link to Remote Control and does not turn it on.
- **Done: the handoff.** Two processes cannot write one session at the same time, so the session
  moves to where the person writes:
  - A message from Tether to a session that is idle in VS Code ends that VS Code process (SIGTERM,
    after `ps` shows that the pid is still Claude Code), then Tether runs the message. The VS Code
    panel shows that its process stopped. The web app says this before the person sends.
  - When the person opens the session again in VS Code, Tether's idle run ends (it checks every
    2 s), so VS Code has it back. Tested in a sandbox with a stand-in `claude-vscode` process: one
    branch, no fork.
  - Not ended: a session at work in VS Code (the message waits in the queue until VS Code is idle),
    and a terminal session (the terminal is the person's own window; the message waits until it
    closes).

## Status (2026-11-27)

Done: phase 1 (daemon, incremental index with a byte offset per file, search, sidebar, grouping,
move, archive, trash, rename, new session, usage) and phase 3 on the Mac (voice that talks to
Claude Code). The
index lives in `~/.tether/index.db`; a schema change (`SCHEMA_VERSION` in `db.ts`) rebuilds it on
start, and keeps the `archive` table.

Not tested by an agent (needs a person): opening a hit in the official panel from another folder,
the WebRTC voice call, the context menus and the + button in a real VS Code window.

## Known limits

- Subagent sessions and Codex sessions are not indexed.
- Tether's archive does not show in Claude's panel (see Archive).
- A deleted folder's repo is a guess (see Grouping). Four deleted folders are their own groups
  today: `test-reportes`, `endless.messaging` and two old Orca worktrees.
- Voice: one conversation drives one Claude Code session; GPT-Live paraphrases Claude's replies;
  the browser tab must stay open; no locked-screen use until the iOS app.

## Phase 2 findings (2026-11-27)

Evidence: the docs at code.claude.com (Remote Control, Agent SDK sessions, permissions, TypeScript
reference), the strings of the installed Claude Code 2.1.332 binary, the VS Code extension
2.1.332, and one experiment with Agent SDK 0.3.330 in a sandbox (`CLAUDE_CONFIG_DIR` in the
scratchpad, model Haiku).

### 1. Does Remote Control already cover the phone?

For a session that is **open and has Remote Control on**: yes, almost all of it. `/remote-control`
(or `/rc`) in the VS Code panel, `claude --remote-control`, or the setting "Enable Remote Control
for all sessions" (`remoteControlAtStartup`) connects the local process to claude.ai/code and the
Claude iOS app. From the phone you can read the live conversation, send prompts and images, answer
permission prompts and `AskUserQuestion`, change model and effort, and stop subagents. The VS Code
panel and the phone stay in sync, so no lock is necessary. Push notifications come to the Claude
app ("Push when actions required", "Push when Claude decides"). It reconnects after the Mac wakes.
The process makes only outbound HTTPS; the transcript is stored on Anthropic's servers. It needs a
claude.ai subscription. This Mac used it before (`remoteControlSpawnMode` in `~/.claude.json`).

What Remote Control does not do, so Tether must do it:

- **Continue a session that is not running.** Remote Control shows only processes that are running
  now. `claude remote-control --session-id` brings back only a server session, from the Mac, within
  about 4 hours. Tether can resume any of the sessions on disk from the phone.
- **Start a session in any folder from the phone.** A `claude remote-control` server serves one
  folder (or worktrees of it), and someone must start it on the Mac first.
- **Find sessions.** No search across all sessions, no repo → checkout grouping, no Tether archive.
- **Keep running when VS Code quits.** A Remote Control session goes offline when its host process
  ends. A daemon session runs under launchd.
- **Voice that acts (phase 3).** Remote Control has no public API for another app. The
  `@anthropic-ai/claude-agent-sdk/bridge` export (`attachBridgeSession`) is marked alpha, with no
  stability promise. A voice dispatcher that sends prompts and answers permission requests needs a
  session that Tether controls.

Consequence for the design: Tether does not copy the Remote Control features for sessions that are
open in VS Code with Remote Control on. The app shows "Remote Control on" for such a session
(`bridgeSessionId` in its pid file) and opens it in the Claude app. Tether's own runner is for the
rest: closed sessions, new sessions, sessions handed off from the Mac, and voice. See "Decision
needed" in the spec.

### 2. The lock, the handoff, and the peer socket

**How the daemon knows that a session is open.** `~/.claude/sessions/<pid>.json` (live.ts) is
correct and enough. Each process writes it, for VS Code (`entrypoint: claude-vscode`), the CLI
(`cli`) and Agent SDK hosts (`sdk-ts`). The experiment showed that an SDK process also writes one,
and that it inherits `CLAUDE_CODE_ENTRYPOINT` from its parent: the daemon must remove that variable
from the child's env, or its own sessions look like VS Code sessions. The file also has `status`
`waiting` with `waitingFor` (seen in the binary's code, not yet seen on disk), so Tether can tell
"waits for a permission answer in VS Code".

**Two writers break a session (tested).** Two SDK processes resumed the same session and each sent
one prompt. Both appended to the same JSONL. The transcript now has two leaves: process B did not
know what process C was told, and a later resume continued B's branch only. C's turn was lost with
no error. So the lock is necessary, and the rule is: at most one process writes a session.

**The VS Code panel is an Agent SDK host.** The extension runs the same `claude` binary over
stream-json with `--permission-prompt-tool=stdio`, one process per panel. Closing the panel
disposes it (`retireComms`); that this ends the process is likely but not yet tested.

**The peer socket (`messagingSocketPath`) cannot drive a session.** Its protocol, from the binary:

- A Unix socket at `/tmp/cc-socks/<pid>.sock` (folder 0700, socket 0600). Newline-delimited JSON,
  one frame per line, at most a fixed line length, and the first line must arrive within 30 s.
- The first frame is an auth frame with a token. The receiver checks it against its active tokens,
  which come from the `~/.claude/sessions/<pid>.<hash>.key` files that peers publish. A connection
  that does not authenticate is closed.
- Frames: `{type: "user", message: {content}, from, msg_id, priority: "now"|"next"|"later",
  session_id?}` and `{type: "control", action}` with the actions `rename`, `notify_when_idle`,
  `peer_idle_notice`, `peer_message_status`, `yield_artifact_replies`, `unyield_artifact_replies`,
  `artifact_replies_yielded`.
- A `user` frame does **not** become the person's prompt. The receiver queues it as a meta message
  with origin `peer`, slash commands off, wrapped as `<cross-session-message from="…">`. The model
  is told that it comes from another agent, not from the person, and a policy can hold or refuse
  it. This is the documented cross-session messaging feature (SendMessage), not a remote control.
- There is no action to interrupt, stop or close a session.

So Tether does not use the peer socket. It is an internal protocol that can change in any release,
and it cannot do what the handoff needs.

**Handoff, Mac → phone ("Take it with me").** The phone asks for a session that a VS Code or CLI
process holds:

- If the process is **idle**: the daemon asks the Tether extension in VS Code to close that
  session's Claude Code tab (`vscode.window.tabGroups.close`). When the pid file is gone, the
  daemon takes the lock and resumes. If no Tether extension answers in 5 s (a terminal session, or
  VS Code is closed), the phone offers "End the process on the Mac" (SIGTERM to that pid), with a
  warning. The person must confirm.
- If the process is **busy** or **waiting**: the daemon refuses to take it now. The phone offers
  "Take it when it is idle": the daemon watches the pid file and takes the session at the next
  idle. Tether never interrupts a turn in VS Code (there is no safe way to do it from outside).
- If the session has Remote Control on: the phone offers "Open in the Claude app" first, because
  that needs no handoff.

**Handoff, phone → Mac ("Bring it back").** In the Tether sidebar the session shows "on phone".
A click asks the daemon to release it: when idle, the daemon closes its SDK query; when busy, the
extension asks "Interrupt it, or open it when this turn ends?". Then the extension runs
`claude-vscode.editor.open(id)`. The phone can also release it ("Hand back to the Mac").

**Conflict.** The official panel can open a session from its own history list, and Tether cannot
stop that. The daemon watches `~/.claude/sessions/`; when a second process appears for a session
that the daemon holds, the daemon stops sending prompts, closes its own query at the end of the
current turn, and tells the phone and VS Code. Rule: the person at the Mac wins.

### 3. Session runner (Agent SDK)

Tested in the sandbox:

- `query({prompt: AsyncIterable<SDKUserMessage>, options: {resume: id, cwd}})` continues the same
  session id and appends to the same JSONL file (`forkSession` would make a new id). Streaming
  input keeps one process open for many prompts; `interrupt()`, `setPermissionMode()` and
  `setModel()` work only in this mode.
- `canUseTool(toolName, input, {signal, suggestions, …})` was called for `Write` and waited 15 s for
  an answer with no problem. The docs say that permission prompts stay open until answered.
  `suggestions` carried `{type: "setMode", mode: "acceptEdits"}`, which becomes "Allow always".
- A sandbox can use the real login without a copy of the credentials: `CLAUDE_CONFIG_DIR=<sandbox>`
  with `CLAUDE_SECURESTORAGE_CONFIG_DIR=""` (an empty value means the default Keychain item).

Design:

- The voice work already has this runner: `ClaudeRun` in `claude.ts` (streaming input,
  `canUseTool` → asks, interrupt, busy/idle, child env without `CLAUDE_CODE_ENTRYPOINT`). Phase 2
  does not write a second one. `runner.ts` keeps one `ClaudeRun` per session the daemon holds,
  turns its events into the phone's events, and takes the lock in `lock.ts` first. Voice and the
  phone both go through `runner.ts`, so they cannot hold one session twice. A change that
  `claude.ts` needs (for example `includePartialMessages` for live text) is agreed with the voice
  work first.
- One runner per session the daemon holds. It starts on the first prompt (`resume: id`, `cwd` = the
  session's `cwd`), with `settingSources` default (user, project, local, so the person's allow rules
  and `defaultMode` apply), `systemPrompt: {type: "preset", preset: "claude_code"}`, and
  `includePartialMessages: true` for live text. It uses the installed `claude` (`~/.local/bin/claude`,
  resolved at each start) through `pathToClaudeCodeExecutable`, so it is the same version as VS Code.
  In a test, `CLAUDE_CONFIG_DIR` = `TETHER_CLAUDE_HOME`.
- `canUseTool` puts a permission request in the session's state, sends a `permission_request`
  event, and waits. `AskUserQuestion` arrives the same way; the answer goes back in `updatedInput`.
- **The phone disconnects:** nothing stops. The runner does not depend on a connection. Events stay
  in a ring buffer per session (and the JSONL has everything), so the phone gets what it missed
  when it reconnects (`since=<seq>`). A permission request waits until someone answers it. There is
  no timeout by default; a setting can deny after N hours with the message "No answer from the
  phone".
- An idle runner closes after 30 minutes, which frees the lock. The next prompt resumes again.
- A daemon restart kills its runners (they are child processes). A turn in progress stops, and a
  pending permission request is lost. The JSONL stays correct.

### 4. Transport and auth

- Tailscale is **not installed** on this Mac yet. The Personal plan is free. `tailscale serve` and
  HTTPS certificates are free too, but they put the machine name and the tailnet name in public
  Certificate Transparency logs.
- **Recommended:** a second listener on `127.0.0.1:7434` that serves only the remote API (`/v1/…`),
  and `tailscale serve --bg --https=443 http://127.0.0.1:7434`. The phone gets a real certificate
  (`https://<mac>.<tailnet>.ts.net`), so iOS App Transport Security needs no exception. Nothing
  listens on the tailnet interface directly, and the 7433 API does not change.
- **Auth:** every `/v1` request on 7434 needs `Authorization: Bearer <device token>`. Without it:
  401, even from the tailnet. The Host check stays on both listeners: 7433 accepts only
  `127.0.0.1:7433` / `localhost:7433`; 7434 accepts only the tailnet name (and `127.0.0.1:7434` for
  tests). The bearer token is the real protection on 7434, because a browser never adds it by
  itself; the Host check is a second layer. If `tailscale serve` changes the Host header, step 2
  finds out and records it here.
- **Pairing:** `tether pair` shows a QR code in the terminal: `{url, code}`, where the code is
  one-time, valid 5 minutes, at most 5 tries. The app sends `POST /v1/pair {code, device_name}` and
  gets a 32-byte random token. The daemon keeps only its SHA-256 in a `devices` table (created
  like `archive`, so an index rebuild keeps it). The app keeps the token in the Keychain
  (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`). `tether devices` lists the devices;
  `tether unpair <name>` revokes one.
- **Stream: SSE plus POST, not WebSocket.** Events go from the daemon to the phone as
  Server-Sent Events, with a sequence number as the event id; commands go as POST. Why: it needs
  no new dependency (Node 24 has no WebSocket server; `node:http` streams SSE), the phone
  disconnects often and SSE resumes with `since=<seq>`, each command gets its own HTTP status, and
  it passes through `tailscale serve` with no special setup. Voice later talks to OpenAI over WebRTC
  and calls the daemon with POST, so SSE does not block it.

### 5. The iPhone app

- SwiftUI, iOS 26 or later, no third-party packages. Xcode 27.2 is installed, but Xcode has **no
  signing identity**. A free Apple ID can install the app on your own iPhone, but the app expires
  after 7 days and cannot receive push notifications. Push (APNs) needs the Apple Developer Program
  (99 USD per year). This is a cost decision for you; see the questions below.
- **When the Mac sleeps:** this Mac is a laptop, on battery, with `sleep 1` (minutes). When it
  sleeps, the daemon and every session stop, and the phone cannot reach it (Tailscale cannot wake
  it, `womp 0`). The daemon runs `caffeinate -i -w <daemon pid>` while one of its sessions is busy
  or waits for a permission answer. This prevents idle sleep, but not sleep when the lid closes on
  battery. The app keeps the last session list and transcripts on the phone and shows "Mac not
  reachable since 14:02".

## Phase 2 spec

### Decisions (2026-12-01)

- Option A (below).
- The iOS app is signed with the Endless Machine Corp. Apple Developer team (the user is Admin, so
  the user can make the APNs `.p8` key). Internal only: install from Xcode, later internal
  TestFlight. No App Store release.
- The handoff may end an idle VS Code session (tab close first, SIGTERM as fallback).

Remote Control already controls open sessions from the Claude app (finding 1). The two ways that
were compared:

- **A (recommended, the current decision with less scope):** Tether's own runner, API and app, as
  decided, because voice that acts needs a session that Tether controls. Tether does not copy Remote
  Control for sessions that are open in VS Code with it on: the app links to the Claude app for
  those.
- **B (smaller):** no live view in Tether's app. The app only finds sessions and starts or resumes
  them on the Mac (daemon runner with Remote Control on), then opens them in the Claude app. Voice
  that acts is not possible in this option. Untested: whether an SDK host honours
  `remoteControlAtStartup`.

The rest of this spec is option A.

### Lock states

The daemon computes one state per session from its own runners and `~/.claude/sessions/*.json`:

| State       | Means                                                       | Phone can                       |
| ----------- | ----------------------------------------------------------- | ------------------------------- |
| `free`      | No process holds it                                         | read, send a prompt (→ `tether`) |
| `local`     | A VS Code or CLI process holds it (`where`: `vscode`/`cli`, `rc`: true/false) | read; take it; open in Claude app if `rc` |
| `taking`    | Handoff to the daemon waits (for idle, or for the tab to close) | read; cancel                |
| `tether`    | The daemon's runner holds it                                | read, prompt, interrupt, answer |
| `releasing` | The daemon closes its runner (at the end of the turn)       | read                            |
| `conflict`  | A second process opened it while the daemon held it         | read; the daemon stops sending  |

Activity, apart from the lock: `idle`, `busy`, `waiting` (a permission request or a question is
open), `offline` (no process).

### API (remote listener, `/v1`, bearer token)

The local listener serves the same `/v1` routes for the VS Code extension, with its own rules
(Host check, `x-tether: 1` on POST, no token). The code lives in new files (`remote.ts`, `runner.ts`,
`lock.ts`, `devices.ts`); `server.ts` gets one small block that hands `/v1` to `remote.ts`.

| Route                                        | Does                                                                |
| -------------------------------------------- | ------------------------------------------------------------------- |
| `POST /v1/pair`                              | `{code, device_name}` → `{token, device_id}`. The only route without a token |
| `GET /v1/groups?q=`                          | like `/groups`, each session with `lock`, `activity`, `where`, `rc` |
| `GET /v1/search?q=`                          | like `/search`                                                      |
| `GET /v1/folders`                            | folders for a new session: repos and worktrees from `dirs`, recent cwds |
| `GET /v1/sessions/:id`                       | summary, `lock`, `activity`, open requests, latest `seq`            |
| `GET /v1/sessions/:id/messages?after_id=&limit=` | indexed messages (text, tool calls as short rows)              |
| `GET /v1/sessions/:id/stream?since=`         | SSE: events of one session (below)                                   |
| `GET /v1/events?since=`                      | SSE: events for the list (`session`, `request`, `idle`) of all sessions |
| `POST /v1/sessions`                          | `{cwd, prompt, permission_mode?, model?}` → new session (`tether`), `{id}` |
| `POST /v1/sessions/:id/prompt`               | `{text, client_id}`. `free` → resume; `tether` → send (queued if busy); `local` → 409 `held_local` |
| `POST /v1/sessions/:id/interrupt`            | stops the current turn of a `tether` session                         |
| `POST /v1/sessions/:id/requests/:rid`        | `{decision: allow\|deny, message?, suggestion?, answers?}`          |
| `POST /v1/sessions/:id/mode`                 | `{permission_mode}`                                                 |
| `POST /v1/sessions/:id/take`                 | `{when: now\|idle, force?}` → `taking`/`tether`; 409 `busy` with `when: now` |
| `POST /v1/sessions/:id/release`              | `{open_on_mac?}` → `releasing` → `free`                              |
| `POST /v1/push`                              | `{apns_token, environment}` (only with push)                         |
| later: the voice routes (`/talk…`, see Voice)  | for the native app                                               |

`client_id` (a UUID from the phone) makes a repeated POST safe after a network error. Errors are
`{error: code, message}`, as in the local API.

### Events

Each SSE event has `id: <seq>` and one JSON object. Tether sends its own small shapes, not raw SDK
messages, because those are large and change often.

| Event                 | Fields                                                                    |
| --------------------- | ------------------------------------------------------------------------- |
| `message`             | `uuid, role, kind (text\|tool_use\|tool_result), text, tool?: {name, summary}, ts` |
| `delta`               | `uuid, text`: live text of the current reply (`tether` sessions only)      |
| `activity`            | `activity, waiting_for?`                                                  |
| `lock`                | `lock, where?, rc?`                                                       |
| `request`             | `rid, kind (permission\|question), tool, summary, input (cut), suggestions, questions?` |
| `request_done`        | `rid, decision, by (phone\|mac\|interrupt\|timeout)`                      |
| `result`              | `subtype, duration_ms, num_turns`                                         |
| `error`               | `message`                                                                 |

For a `local` or `free` session, `message` events come from the JSONL watcher (the index), so
reading a VS Code session live works with no runner. On reconnect, a `since` that is older than the
ring buffer gets `reset`, and the app loads `/messages` again.

### Screens

1. **Pair:** scan the QR code from `tether pair`, or paste the code. Shows the Mac name.
2. **Sessions:** repo → checkout → session, like the sidebar. A "Needs you" section on top
   (open requests, `tether` sessions that became idle). A dot per session: busy, waiting, idle,
   and where (Mac, phone, Remote Control). Search field (FTS). Archived section collapsed. A
   "Mac not reachable" banner with the cached list.
3. **Session:** the transcript (text; tool calls as one-line rows that expand; code blocks), live
   text, a status bar (activity and lock), the composer, Stop while busy, a mode menu (default,
   acceptEdits, plan). When `local`: the composer is off, with "Take it with me" (and "Open in
   Claude app" when `rc`).
4. **Permission sheet:** tool and summary (the Bash command; for Edit, the file and a diff),
   "Allow once", "Allow always" (from `suggestions`), "Deny" with an optional message.
   `AskUserQuestion` shows its options.
5. **New session:** pick a folder (repos, worktrees, recent), type the first prompt, pick a mode.
6. **Settings:** the Mac, this device's name, unpair, notification switches.

### Notifications (only with the Apple Developer Program)

The daemon sends APNs itself (HTTP/2 to `api.push.apple.com` with a `.p8` key that it keeps in the
Keychain, saved like the OpenAI key), so there is no extra server. It sends when a `tether` session
asks for a permission answer or a question, and when a `tether` session becomes idle after a turn.
"Allow" and "Deny" work from the notification (Allow needs Face ID). Optional: when a VS Code session
changes to `waiting`. The text is short (session title and tool summary), because it goes through
Apple. Without the program, the app can only notify while it is open.

### Slices for step 2

Each slice is tested against a sandbox (`TETHER_CLAUDE_HOME` and `CLAUDE_CONFIG_DIR` on a copy,
`CLAUDE_SECURESTORAGE_CONFIG_DIR=""`, `TETHER_DB`, `TETHER_PORT`, a remote port) before the next.

1. Remote listener, pairing, token auth, `/v1/groups` with lock state; the app pairs and shows the
   list (simulator, then the iPhone over Tailscale).
2. Read live: `/v1/sessions/:id/stream` from the watcher; the session screen.
3. Runner: a prompt to a `free` session; live text; idle close; lock checks.
4. Permission requests, questions, interrupt, mode.
5. Handoff: take from VS Code (tab close, SIGTERM fallback, take when idle), bring it back,
   conflict.
6. New session in a folder.
7. Notifications and `caffeinate`.

New dependency (pnpm): a QR code package for `tether pair` (slice 1).
`@anthropic-ai/claude-agent-sdk` is already in `packages/daemon` (added by the voice work).

## Later

- Index subagent sessions (native Codex session indexing is implemented).
- Orca's passive Claude usage source (statusline), for terminal sessions.
- Push updates from the daemon to the sidebar.

## Open questions

- Phase 2: Tailscale on the Mac and the iPhone (only Rex's own Tailscale node is on the Mac now);
  Tailscale HTTPS names in public certificate logs.
- Phase 2: does closing the Claude Code tab end its process? Does `tailscale serve` keep the Host
  header? Does an SDK host honour `remoteControlAtStartup`? (Step 2 tests these.)
- Phase 3: iOS background audio with a locked screen (see `~/projects/talk/PLAN.md`).


## Agent selection and context handoffs (2026-12-04)

The web composer selects Claude Code or Codex and an optional model. `runner.ts` shares its run,
permission, interrupt and event interface across `ClaudeRun` and `CodexRun`. Codex uses the local
app-server over stdio (`codex-rpc.ts`), preserving its login, configuration, approval policy and
sandbox defaults. Model names and agent choices live in the durable `session_models` table;
queued entries also retain their selections. A model change closes an idle run and resumes the
same native session. Codex models come from `model/list`; Claude offers aliases and custom IDs.

Native Codex rollout files are indexed and translated for the conversation view by
`codex-history.ts`. Claude file mutations are rejected for Codex histories because Codex also
owns a separate metadata database. Open rollout files provide best-effort detection of other
Codex owners; it is not a distributed ownership lock.

**Antigravity (2026-12-09).** Google's Gemini 4 models (Carbon, Neon, Hydrogen) run through the
Antigravity CLI, `agy` (the Gemini CLI moved to Google's enterprise plans and is not tuned for
Gemini 4). `agy.ts` drives `agy acp`, the Agent Client Protocol over stdio: `session/new` (with
Tether's prompt appended through `_meta.antigravity.systemPrompt`), `session/resume`,
`session/set_model`, `session/prompt` (text and pictures), `session/cancel`, and
`session/request_permission` as Tether's permission questions; Tether offers no file or terminal
capabilities, so Antigravity uses its own tools. Antigravity keeps conversations in its own
database, so Tether writes its own copy of each session from the updates, as Claude Code records,
in `agy/<session id>.jsonl` next to the index: the index, search and the views read it like a
Claude Code session. Models come from `agy models` (the person's plan: the free plan has only
Hydrogen). Rename and move are refused (Antigravity's storage would not follow); archive works.
Sessions start in the CLI's mode (its `agentMode` setting, else Auto). Auto still asks before each
MCP call and before each command that leaves its sandbox (network, git writes). Tether answers
"allow" for MCP calls (`call_mcp_tool`), which show as `mcp__<server>__<tool>`; commands outside
the sandbox still ask (2026-12-11).

**Commands per agent and /mcp (2026-12-10).** The "/" menu shows the commands of the agent in the
picker: Claude Code's own list (with the person's skills), Codex's skills (`skills/list`; a message
that starts with "/skill" goes to Codex as its `skill` input item), and Antigravity's reported
commands. Tether's own `/mcp`, for every agent, opens a panel with the agent's MCP servers
(`mcp.ts`): Claude Code through the SDK (status, and reconnect when Tether runs the session; enable
and disable, which Claude Code saves in its project settings, as in its own /mcp menu), Codex
through its app-server (status, sign in, read the configuration again), Antigravity through its
`mcp_config.json` and `agy mcp enable|disable`.

**Superseded (2026-12-09): one conversation, several agents.** The person found it cumbersome
that a change of agent cloned the conversation into a new one. Now `conversation.ts` treats a
chain of native sessions as one conversation: the root session and the sessions that continued it
with another agent (the `handoffs` table, session_id → source_id). `POST /sessions/:id/handoff` is
gone.

- The picker only chooses who gets the next message. `POST /run` with the conversation and an
  agent: an agent with no session in the chain yet starts one, with the conversation so far as
  context; an agent that has one continues its own session (its memory and prompt cache), with
  only what happened since its last turn. The context goes in a `<tether-context>` block in front
  of the person's message; older chains used a plain first message, which is also recognized.
- The joined view (`/transcript`, `/live`) merges the items of all sessions in time order, hides
  the context blocks, and puts a "Continued with …" line where the agent changes. Codex item ids
  get the session in them, so they stay unique. The summary's agent and model are those of the
  agent that spoke last.
- Queue, busy state, Stop, answers, the voice, and the VS Code or terminal holder work on the
  conversation: a message to another agent waits while one agent works, so two agents never run
  at the same time in one conversation (older chains may show turns of both at the same time).
- The session list shows a conversation as one row: its root session, with the time of its newest
  session. A search hit in a later session shows the root.
- There is no automatic fallback to the other agent. Native resume IDs, hidden reasoning and
  approvals stay with their own agent.

Verification: temporary histories and a fake app-server exercise selection validation, catalog
lookup, Claude-to-Codex context transfer, permission denial, interrupt, queued model changes,
native incremental indexing/tool results, file-operation guards and startup failure. No paid
model requests are part of these tests. A real authenticated Codex app-server smoke check also completed an ephemeral, read-only turn
that replied `TETHER_OK`, without saving a conversation. Browser access was unavailable, so visual
appearance still needs an in-app check.

Follow-up: the first rollout exposed a deployment mismatch: static page files were fresh but the
running daemon still returned 404 for `/models` and `/handoff`. The client now surfaces that as an
outdated service, preserving detailed server errors for other failures. Health reports API version
and capabilities. The oversized agent/model form was replaced by one toolbar button and an
anchored picker with provider tabs, selectable models, retry/error states and custom IDs. A pending
cross-agent choice keeps drafts editable and shows a compact Continue/Cancel strip. The service
update waits until running tasks and active queued messages finish.


### Codex session names and internal histories (2026-12-04)

Codex titles come from its native `threads` metadata (`name`, then `title`), opened read-only,
with `session_index.jsonl` as a fallback. Name synchronization also runs when listing groups or
opening a conversation, so a native rename does not require new rollout bytes. Explicit Tether
names retain precedence. Leading environment and AGENTS instruction wrappers are excluded from
Codex user text before indexing and display; a real request following a wrapper is retained.
Rollouts whose header identifies a subagent, parent thread, or guardian review are excluded.
Index schema version 7 rebuilds the derived rows so old setup-message titles and internal sessions
are removed. Native histories, native metadata, archive choices and saved model/handoff settings
are preserved. Regression coverage includes native renames with unchanged rollouts, clean
fallback titles, custom-name precedence, and internal-session exclusion.

Structured Codex question replies render as the person's answers instead of transport XML and
internal question IDs. A tab on a filtered or removed session clears its cached conversation on
404 and offers the session list, rather than leaving internal review text on screen.
