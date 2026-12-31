# Architecture

Personal Agent is a single-user application deployed as one Node process with a persistent data directory. The browser UI, official agent CLIs, and optional external integrations communicate through an authenticated Express backend. This document describes the implementation; installation and operations are in [README.md](README.md).

## Runtime overview

```text
Phone or desktop browser (React PWA)
            |
            | HTTPS: JSON, uploads, audio, downloads, SSE
            v
Reverse proxy -> Express backend -> SQLite + persistent files
                       |
                       +-> Claude Code / Codex child processes
                       |       +-> Git, GitHub CLI, project tools
                       |       +-> MCP gateway and embedded browser
                       +-> OpenRouter audio APIs (optional)
                       +-> Web Push delivery (optional)
```

Vite serves the UI during development and builds static assets into `dist/`. In production the backend serves those assets. The backend starts through `tsx`; Node's built-in SQLite support requires Node 22.13 or newer. Docker packages both official agent CLIs, native build tools, and Playwright Chromium Headless Shell.

## Main components

| Component                                                            | Responsibility                                                                          |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `src/main.tsx` and UI components                                     | Conversations, settings, queues, voice, files, Git controls, work status.               |
| `src/api.ts`, `src/voice.ts`, `src/notifications.ts`                 | Browser/server communication, microphone/player lifecycle, notifications.               |
| `server/config.ts`                                                   | Environment defaults and startup validation.                                            |
| `server/app.ts`                                                      | HTTP authorization, routes, SSE, orchestration, concurrency, shutdown.                  |
| `server/store.ts`                                                    | SQLite schema/migrations, conversations, messages, runs, events, attachments, settings. |
| `server/runner.ts`                                                   | CLI arguments, filtered environment, resume, attachments, process cancellation.         |
| `server/protocol.ts`                                                 | Normalize CLI events into application messages and activity.                            |
| `server/git.ts`, `server/github.ts`, `server/git-diff.ts`            | Repository discovery, separate clones, branch operations, bounded diffs.                |
| `server/audio.ts`, `server/audio-settings.ts`                        | Transcription, speech, audio cache, persistent model/voice settings.                    |
| `server/mcp.ts`, `server/mcp-request.mjs`                            | Remote MCP OAuth, local grants/gateway, agent connection helper.                        |
| `server/skills.ts`, `server/chat-tools.ts`                           | Project/global skills, per-chat selection, effective availability.                      |
| `server/browser.ts`                                                  | Lazy Chromium process, per-chat contexts, browser MCP and screenshots.                  |
| `server/terminal.ts`, `server/tool-environment.ts`                   | Authenticated PTY shell and persistent user-installed tools.                            |
| `server/files.ts`, `server/images.ts`, `server/document-extract.mjs` | Upload validation, extraction, temporary files, generated downloads.                    |
| `server/notifications.ts`                                            | Optional Web Push notification delivery.                                                |

## Conversation and run lifecycle

Each conversation fixes its agent and optionally associates a GitHub repository. Model, effort, and tool selection can change for subsequent turns. Repository chats default to an isolated clone and initial `agent/…` branch. Optional shared mode reuses one persistent checkout per repository under `DATA_DIR/repos/<owner>/<name>`, including its current branch and local changes. An unassociated chat always receives an independent working directory. `WORKSPACE_MODE` sets the server default; the creation dialog can override it. Existing chats remain isolated through an additive database migration. All workspaces belong to one trusted user's runtime; neither mode provides a security container.

Messages and attachments are persisted before execution. There is one active run per chat and a configurable global run limit. Additional messages for an active chat enter a persistent queue. Queue pause, edit, reorder, removal, and immediate-send operations are coordinated with run state. Immediate send cancels the current run and waits for termination before starting the selected message.

The runner launches `claude -p` or `codex exec`, captures structured output, and saves the CLI session identifier for future resume. Public progress and tool activity are normalized for the UI. Events are persisted and replayed over SSE when a client reconnects. Closing the browser or an SSE connection does not stop work.

The picker and Codex routing share `server/agent-model-catalog.ts`. Codex uses
app-server with bounded pagination. Claude Code receives a single stream-JSON
initialization request with tools, hooks, session persistence and external MCP
servers disabled. Only model metadata is projected from the response. The
picker distinguishes rolling aliases from their resolved version IDs. Neither
probe sends a prompt. Both use the filtered agent environment and a ten-second
timeout. Each agent has its own pending request and cache. Successful reads expire
after five minutes, failed reads after fifteen seconds. Explicit refresh bypasses
the cache. Shutdown cancels both probes.

Resolved models are stored separately from requested selections in `run_models`,
with cascading run deletion and the originating CLI session identifier. Claude
init and main-assistant events supply the model; subagent output is excluded.
Codex exec does not expose this field in its JSON stream, so a best-effort read-only
adapter polls the exact thread's validated model metadata in the newest local
`state_*.sqlite` while the process runs. Missing schemas or metadata do not fail the
run. The detail endpoint can also resolve pre-existing idle Codex sessions without
rewriting historical runs. SSE changes refresh the UI; session resets and new runs
without observations do not inherit an old model as their current selection.

Latest-request context usage is stored in the cascading `run_context` table.
Claude's main-assistant events provide input and cache token counts. Codex's exec
JSON does not report its context window, so the runner reads only the newest
`token_count` event from the exact thread rollout (bounded to the file's last
256 KiB); it uses `last_token_usage.input_tokens`, never cumulative session totals.
The UI calculates a percentage only when the CLI provides a context-window size.
Claude runs explicitly request automatic compaction with `--autocompact auto`;
Codex retains its configured/model default automatic-compaction threshold.

Slash commands are allowlisted per agent and dispatched as ordinary scheduled runs.
The cascading `run_commands` table distinguishes them from model turns; forks copy
this metadata, and their reports are excluded from reconstructed model history.
Command input bypasses prompt wrappers and smart routing. Claude receives the exact
slash command and only native command results are accepted. Codex diagnostics and
compaction use a short-lived stdio App Server with the runner's filtered environment
and subscription authentication. Diagnostics never start a generation turn;
compaction resumes only the chat's existing thread and waits for completion events,
not just the initial RPC acknowledgement. No two writers run against that chat
through the app at once. Child processes are bounded by timeout and cancellation.
Unknown commands and attachments are rejected before enqueueing. Diagnostics keep
previous model/context observations; compaction invalidates pre-compaction context
until a new measurement arrives. Command outputs do not create a CLI session for an
otherwise empty chat. Normal task execution continues to use the existing runner.

Cancellation terminates the process group and escalates after a grace period. At shutdown, new starts are blocked; after restart, previously active runs are marked interrupted instead of replaying actions. Pending messages can resume automatically unless their queue is paused.

Explicit resume of the latest cancelled run creates a new queued turn in the same conversation, preserving the old outcome. The additive `run_resumptions` table links each source run to one continuation and its original request message, making repeated resume requests idempotent across restarts. The continuation reuses the current session, copies the original attachments, and asks the agent to inspect existing work before continuing. It bypasses queue pause for that turn only; global capacity, workspace Git locks, and shutdown guards still apply. No process checkpoint is restored.

An explicit final-response marker, `<richiesta_input/>`, records a real need for user input and pauses the queue. It is removed from visible text. A direct user reply takes priority; remaining queued messages stay paused until resumed. A completed process indicates protocol completion, not independently verified task correctness.

Forking a conversation copies history and attachments up to the selected response, agent/model/effort, repository, and tool selection. It does not copy the CLI session, browser session, queue, or uncommitted workspace state. The fork inherits the workspace mode and seeds a new CLI session from the copied history. Isolated forks get their own clone; shared forks reuse the same checkout, so they see its current files rather than a snapshot at the forked message.

Experimental Codex routing is gated by global experimental/JEV flags and per-chat
configuration. `server/smart-routing.ts` makes a bounded, cancellable OpenRouter
Decisions request before spawning the CLI. It selects from validated model/effort
pairs in the local Codex catalog; subscription execution and CLI session resume stay
in the existing runner. The chat's saved model/effort remains its explicit fallback,
and the choice is applied only to the current run. Configuration is rechecked after
the decision so global disablement and manual overrides win before execution.

Chat routing configuration lives in an additive `conversations.routing` column;
per-run decisions live in `run_routing`, with cascading deletion. Forks copy the
configuration and historical decision annotations but do not inherit the CLI session.
Only completed conversational context is sent to JEV, excluding later queued input,
attachments, raw tool output, and credentials. Decision telemetry records the
requested pair, bounded probabilities, cost, and fallback reason without duplicating
the prompt. It does not claim provider-confirmed execution or task success. Demo
mode performs no routing requests. Claude routing is rejected when enabled.

## Storage and operations

`DATA_DIR` contains `agent.sqlite` (WAL mode), workspaces, audio, browser state/screenshots, tool connection state, and temporary run files. In Docker it is `/data`, with the CLI home at `/data/home` and installed tools at `/data/tools`. Attachments and conversation state persist in SQLite; OAuth state and tokens also live in private MCP files. Back up the entire volume and the separate deployment environment, not just the main SQLite file.

The first shared clone is serialized in memory, staged beside its destination, and renamed only after success. Each waiting chat can cancel independently; the clone continues while any waiter remains. Cancelling the last waiter terminates the clone and waits for staging cleanup. Failures leave no partial checkout and allow a later retry.

Keep a single running instance per data directory. The process coordinates queues, browser contexts, and subprocesses in memory; sharing SQLite across independent replicas does not provide distributed coordination. Schema initialization includes migrations for existing data. Changes must preserve upgrades and recovery from interrupted work.

Deleting a conversation removes its conversation records and owned attachments; shared audio and repository checkout files can remain. Browser-local drafts use localStorage/IndexedDB and are not part of server backups.

## Authentication and trust

The single-user login uses a password and a persisted hashed session token. Cookies are HttpOnly and SameSite Strict, and use Secure when the configured public origin is HTTPS. Host/Origin checks and login rate limits complement session checks. The public `/healthz` endpoint returns liveness without application data.

The Docker app runs as a non-root user, but the supplied Compose configuration enables unrestricted agent execution. The authenticated terminal and agents can access the instance's shared filesystem and credentials. The process environment passed to agents is filtered to avoid automatically exposing the app password, audio key, or unrelated model API keys; that filtering is not a filesystem isolation boundary.

Secrets, provider authentication, MCP callbacks, and browser cookies must not be logged into public activity or committed. Upload and download routes verify ownership and path containment. Active file types are served as downloads. Git diffs avoid external converters, ignored files, and symlink target reads.

## MCP, skills, and browser

App-managed MCP connections are global, with per-chat selection. OAuth uses discovery, dynamic registration where supported, PKCE, and one-time callback state; the callback does not depend on the app's strict same-site cookie. Tokens are stored privately on the server. CLI tools receive local gateway endpoints protected by temporary grants limited to the current run and selected connections. Global disablement blocks subsequent calls even with an existing grant.

Global skills are stored as Markdown instructions and assigned to selected agents. A turn receives a snapshot of available skills and their file locations. New chats inherit global MCP availability but start with global skills unselected. Project skill discovery covers the supported repository skill directories for both agents. Native CLI configuration remains outside the app-managed selection system.

The built-in `personal_agent_browser` MCP server controls Playwright. Chromium starts only when needed. Contexts are separated by chat, bounded by the configured capacity, and closed after inactivity or on cancellation/shutdown. Cookies and local storage can persist; open pages are recreated after restart. The phone's browser login is separate.

The browser rejects non-HTTP(S) navigation, the app/control endpoints, and known metadata destinations while allowing project previews on other local ports. This is not full network isolation. Docker disables Chromium's internal sandbox through `BROWSER_NO_SANDBOX`; ordinary host development should keep the sandbox enabled.

## Audio, files, and frontend state

Voice follows transcription → agent → speech. Coding-agent inference stays in the official CLI, while audio uses the separately configured provider. The `<voce>` section supplies spoken text without reading code and URLs. TTS is cached by text/model/voice; Gemini PCM output is wrapped as playable WAV. One global player controls playback, and late HTTP responses must not switch the active speaking chat. Technical progress remains textual; notifications open a conversation without autoplay.

Document extraction runs in a separate process with time and heap limits. Extracts are bounded and do not perform OCR; original files remain available. Turn export directories accept only direct regular files within count/size limits. Temporary attachment/extraction files are cleaned up after execution; abrupt process termination can leave files for later operational cleanup.

The frontend must preserve mobile accessibility, scroll/focus behavior, queue state, and local drafts. Git panels show local changes or comparison with a selected base, not an atomic snapshot of a running task. Branch operations require a clean workspace and no active/queued task in any chat using it, including shared chats whose workspace has not been prepared yet. While an app-managed Git operation is in progress, new turns in the same checkout are rejected and queued turns wait until it finishes. A branch change clears the CLI sessions of all chats sharing the checkout so their next turns re-read the files. Concurrent agent runs in shared mode remain allowed. Agent and manual terminal Git commands remain outside this app-level coordination.

## Validation boundaries

Backend tests use fake CLIs, temporary databases, and local Git remotes. Playwright UI tests use the explicit demo mode on Chromium/WebKit. Browser-engine integration tests run real Chromium against a local fixture. These validate application behavior without proving current provider compatibility, subscription access, production proxy configuration, or physical-device microphone/push behavior. Live checks are opt-in and reported separately; see [CONTRIBUTING.md](CONTRIBUTING.md#checks).
