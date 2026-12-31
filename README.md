# Personal Agent

A self-hosted, single-user web app for working with **Claude Code and Codex from your phone or desktop**. Chat with your agents, give them access to your repositories, and follow their work even after you close the browser. Install the PWA on your home screen for quick access.

The backend runs the official agent CLIs with your own subscription logins. Optional speech transcription and synthesis use a separate OpenRouter account. The interface and default agent instructions currently use Italian; this documentation is in English. There is no language selector yet.

## Features

- Persistent conversations, resumable CLI sessions, per-chat model and reasoning effort.
- Optional experimental JEV routing between Codex models and reasoning efforts, using your Codex subscription for execution.
- Background tasks, message queues, cancellation, conversation forks, and searchable history.
- GitHub repository selection, independent checkouts per chat, branch switching, and readable diffs.
- Voice input and playback, optional Web Push notifications, and mobile-friendly Markdown.
- Image and document attachments, downloadable generated files, and local drafts.
- Remote MCP connections with browser-based OAuth, global skills with per-chat selection, and a built-in Chromium browser.
- An authenticated terminal for managing tools inside your instance.

## Choose a setup

- **Your own server:** follow [Docker self-hosting](#docker-self-hosting).
- **Local development or a demo:** see [CONTRIBUTING.md](CONTRIBUTING.md).
- **Internals:** see [ARCHITECTURE.md](ARCHITECTURE.md).
- **Coding-agent instructions:** see [AGENTS.md](AGENTS.md).

## Docker self-hosting

### 1. Requirements

Use a dedicated Linux server or VM with Git, Docker Engine, and the Docker Compose plugin ([Compose 2.24 or newer](https://docs.docker.com/reference/compose-file/services/#required) for the supplied `env_file` configuration). The host must support the Node 22 base image, native dependencies, and Playwright Chromium; Linux x86-64 is a straightforward starting point. Windows users should use a Linux VM or Docker's Linux containers.

For an initial deployment, budget around 2 CPU cores, 4 GB RAM, and 10 GB free disk plus space for repositories, dependencies, attachments, and backups. This is a starting estimate, not a measured minimum. Large builds and concurrent browser/agent sessions need more resources; reduce `MAX_CONCURRENT_RUNS` on smaller hosts.

You also need:

- A domain pointing to the server and an HTTPS reverse proxy for remote use. The example below uses Caddy installed on the host.
- Outbound HTTPS access to the agent providers, package registries, and any GitHub/MCP services you use.
- A subscription login supported by at least one of the bundled CLIs. You do not need to configure both agents.
- An OpenRouter key only if you want real voice input or output.

This app gives its authenticated user access to a shell, repositories, and agent credentials. Run it as a personal instance for one trusted user. Separate chats are not security sandboxes. Do not mount the Docker socket, your host home directory, or unrelated production secrets into the container.

### 2. Clone and configure

```sh
git clone https://github.com/francescocirulli/personal-agent.git
cd personal-agent
cp .env.example .env
chmod 600 .env
openssl rand -hex 32
```

Copy the generated password into `.env` using a local editor. For a server deployment, set at least:

```dotenv
APP_ORIGIN=https://agent.example.com
APP_PASSWORD=replace-with-your-generated-password
DEMO_MODE=false
MAX_CONCURRENT_RUNS=3
```

Replace the domain with your own. `APP_ORIGIN` is the exact external origin (scheme, host, and port if nonstandard), without a path or trailing slash. Deploy at the domain root, not under a URL subpath. Never commit `.env` or paste credentials into an issue or chat.

Compose sets `HOST=0.0.0.0`, `PORT=4310`, `DATA_DIR=/data`, and **`AGENT_UNRESTRICTED=true`**, overriding those entries in `.env`. This lets agents act autonomously inside the dedicated container. To change that behavior, edit the Compose `environment` setting; setting it to `false` only in `.env` is insufficient. The container runs the app and agents as the non-root `node` user.

### 3. Build and start

```sh
docker compose up -d --build
docker compose ps
docker compose logs --tail 50 app
curl --fail http://127.0.0.1:4310/healthz
```

The health endpoint should return `{"ok":true}`. It checks HTTP liveness, not agent logins or external services. The first build downloads Node dependencies, both agent CLIs, and Chromium; it needs internet access. CLI versions are pinned by the `CLAUDE_VERSION` and `CODEX_VERSION` build arguments in [Dockerfile](Dockerfile).

The supplied configuration publishes port 4310 **only on the host's loopback interface**. Keep it that way and put HTTPS in front of it. The app requires a password of at least 24 characters when listening on a non-loopback address, including inside Docker.

### 4. Add HTTPS

Install [Caddy using its official instructions](https://caddyserver.com/docs/install) on the same host. Point your domain's DNS to the server and allow incoming TCP ports 80 and 443. Add this site to `/etc/caddy/Caddyfile`:

```caddyfile
agent.example.com {
    reverse_proxy 127.0.0.1:4310
}
```

Validate and reload your host's Caddy service:

```sh
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
curl --fail https://agent.example.com/healthz
```

Caddy manages HTTPS certificates and streams server-sent events through its [reverse proxy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy). If you use another proxy, preserve the original `Host` header, allow long-running SSE connections without buffering, support HTTP Range requests for audio, and allow request bodies large enough for attachments (four documents can total 80 MB). Do not cache `/api/*` responses. A proxy running in another container needs a shared Docker network; its `127.0.0.1` does not refer to the app container.

#### Alternative: private access with Tailscale Serve

If only your own devices need the app, you can skip the public domain, DNS, and open ports: [Tailscale Serve](https://tailscale.com/kb/1312/serve) publishes it over HTTPS inside your tailnet only. Install Tailscale on the server and on your phone, signed in to the same tailnet. On a Linux server:

```sh
curl -fsSL https://tailscale.com/install.sh | sudo sh
sudo tailscale up --hostname=agent
```

In the Tailscale admin console, enable MagicDNS and HTTPS certificates, and consider disabling key expiry for the server so it does not silently leave the tailnet. Then publish the app:

```sh
sudo tailscale serve --bg --https=443 http://127.0.0.1:4310
sudo tailscale serve status
```

The first run may print a link to enable Serve for the tailnet. Set `APP_ORIGIN` to the exact URL that `serve status` shows, for example `https://agent.your-tailnet.ts.net`, and recreate the app. Serve preserves the `Host` header and streams server-sent events, so no further proxy settings are needed. Use `serve`, not `funnel`: Funnel would expose the app to the whole internet. Keep a strong `APP_PASSWORD` anyway; it still protects the app from other devices in your tailnet.

Open your HTTPS domain and sign in with `APP_PASSWORD`. On iPhone, open it in Safari and choose **Share → Add to Home Screen**. Microphone access and remote PWA features need a secure context. The server must stay running when the phone disconnects.

### 5. Authenticate your agents

Click **Spazio personale** at the bottom of the sidebar to open **Account e abbonamenti**. It shows the server CLI's current account, authentication method, and subscription plan when reported. **Aggiorna account** reads the status again after a login change. Claude Code uses `claude auth status --json`; Codex uses the app-server `account/read` method without requesting a token refresh or starting a model turn. Token-only Claude setups may omit identity and plan; missing fields are shown as unavailable. These are locally reported login details, not an online subscription validity or billing check. Demo mode does not consult real accounts.

Perform these steps yourself in your server terminal. Authentication belongs to your instance; never send tokens or device codes through chat. Consult the provider's current subscription eligibility and terms before use.

**Claude Code:** run the bundled token setup command and complete the browser flow:

```sh
docker compose exec app claude setup-token
```

The token is the long `sk-ant-oat…` line printed at the end, not the code shown in the browser. Terminals often wrap it across lines, and copying a wrapped line can split or truncate it: check that you pasted it as a single line. Store the resulting token as `CLAUDE_CODE_OAUTH_TOKEN` in `.env`, then recreate the app:

```sh
docker compose up -d --force-recreate app
```

**Codex:** log in using the bundled CLI's device flow:

```sh
docker compose exec -e CODEX_HOME=/data/home/.codex app codex login --device-auth
```

Complete the login in your browser. The explicit `CODEX_HOME` matches `AGENT_CODEX_HOME` used by the runner; authentication persists in the volume. The runner enforces ChatGPT subscription login. It does not use an `OPENAI_API_KEY` for coding tasks.

Create a chat with the configured agent and send a small text request. A successful health check or demo response does not verify a real agent login. Models available to your account depend on the provider and CLI version.

The chat model picker displays the model reported by the running CLI, or the last
observed model when using the CLI/session default. Its expanded panel distinguishes
the observed model from the selection for the next message. Claude Code reports
the model through structured events; Codex uses the exact thread's model metadata
in its local state database. Updates appear during execution and survive reloads.
If the CLI has not reported a model or its metadata format is unsupported, the UI
shows that it has not been detected; catalog order is never treated as a default.
While a task runs, the same picker shows the token count from the most recent
model request. Codex also reports that request's context-window size, so the UI
can calculate a percentage. Claude Code's headless stream reports prompt tokens
but not the window size, so the UI shows the count without inventing a percentage.
Compaction remains enabled: Claude Code is launched with `--autocompact auto`,
and Codex keeps its CLI model-default threshold unless a Codex configuration
overrides it.

### 6. Connect GitHub (optional)

For repository browsing, cloning, and Git operations, authenticate the bundled GitHub CLI:

```sh
docker compose exec app gh auth login
docker compose exec app gh auth setup-git
docker compose exec app git config --global user.name "Your Name"
docker compose exec app git config --global user.email "you@example.com"
docker compose exec app gh auth status
```

Alternatively, set `GH_TOKEN` in `.env` with access limited to the repositories and operations you need, then recreate the container. The entrypoint configures Git's credential helper when `GH_TOKEN` is present. Without a token, run `gh auth setup-git` yourself as shown above. Git identity and stored CLI logins persist under `/data/home`.

Select a GitHub repository when creating a chat, or use a chat without a repository. Repository chats use one of two workspace modes, chosen when the chat is created. **Isolated** (the default) clones the repository for that chat and creates an `agent/…` branch. **Shared** reuses one persistent checkout per repository under `DATA_DIR/repos/`: only the first chat clones, later chats start immediately and work on whatever branch and local changes the checkout has. Shared chats can run at the same time in the same files, so use it for quick, short conversations or repositories with their own coordination rules. App-managed branch changes require a clean checkout and no running or queued work in any chat sharing it, including chats that have not prepared their workspace yet. During an app-managed Git operation, new turns in those chats are refused and queued turns wait; changing branches resets their CLI sessions while preserving conversation history. Agent and terminal commands are outside this coordination. Agents can modify and push to repositories according to your instructions and the credential's permissions.

Cancelling a chat waiting for the first shared clone does not interrupt other waiting chats. When all waiters cancel, the clone stops and its temporary directory is removed; a later chat can retry. Forks inherit the mode: a shared fork sees the same current files, not a snapshot of the repository at the selected message. Chats without a repository and chats created before this feature remain isolated.

On touch-first devices, Enter inserts a newline; use the send button to submit.
On desktop, Enter sends and Shift+Enter inserts a newline. While composing on a
touch device, secondary Git controls collapse and the layout follows the visible
viewport to keep the composer above the keyboard.

Chats follow new responses only while you are near the bottom. Scrolling up keeps
your reading position stable; use **Nuova risposta** or **Torna in fondo** to return
to the latest content. Reading positions are saved per chat in this browser tab,
including across reloads. Search links still jump to the requested message. The
latest response is marked read only when a readable portion is visible in the
focused chat, with no dialog covering it.

After stopping a task, use **Riprendi** on the **Fermato** card to continue it in the same chat. This starts a new turn with the saved session, original request, and attachments; it does not restore a process checkpoint. The agent is asked to check existing work before continuing. The stopped turn remains in history. Resume is available for the latest stopped task with a saved request; an audio recording stopped before transcription must be sent again. Resuming preserves any paused backlog and does not change the current draft.

### 7. Enable optional services

**Voice:** set `OPENROUTER_API_KEY` and recreate the container. Speech uses separately billed audio APIs; text-only agent use does not need this key. The defaults are `openai/gpt-4o-transcribe`, `google/gemini-3.8-flash-lite-tts`, and voice `Kore`. These are code defaults, not a guarantee of current provider availability. Choose supported models and a compatible voice in the app's voice settings. Saved settings override `.env` defaults until reset.

**Chat commands:** type `/` in the message composer to see the commands available
for the selected agent. Claude Code supports `/context`, `/usage`, and `/compact`;
Codex supports `/status`, `/usage`, and `/compact`. Send commands without arguments
or attachments. They use the regular persistent queue, can be stopped, and save
results in the chat. Run `/compact` after the session has started; it summarizes
history and can use subscription allowance. Retry a stopped command by sending it
again. Unsupported commands return an error rather than becoming model prompts.

Claude's `/context` reports the CLI's context breakdown. Its non-interactive
`/usage` output can describe the current invocation rather than subscription
quota. Codex's `/status` reads the saved session and latest request context;
`/usage` reads account token activity and rate limits through the official
App Server. Unavailable metrics are shown as unavailable. These commands require
compatible CLI versions (verified with Claude Code 2.1.280 and Codex 0.156.1).
Demo mode labels command results as simulated and never calls either CLI.

**Push notifications:** generate a key pair once:

```sh
docker compose exec app npm run keys:vapid
```

Store `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and a real `VAPID_SUBJECT` (for example, `mailto:you@example.com`) in `.env`, then recreate the container. Keep these keys stable across restarts and enable notifications in the app. Test delivery on your actual device; browser automation does not verify phone push delivery.

**MCP:** open the app's MCP settings, add a remote server URL, and complete any required login in the browser. The callback is `APP_ORIGIN/api/mcp/callback`. Supported connections use Streamable HTTP, either without authentication or with OAuth and dynamic client registration. Providers requiring other transports, static tokens, or pre-registered clients need additional integration. New tools become available on the next message in chats that include them. Do not paste OAuth callback URLs into a conversation; use the dedicated login panel if manual return is required.

**Skills:** manage global skill instructions in settings and select which agents and chats can use them. New chats inherit globally available MCP connections but start with global skills unselected. Repository skills remain available from their project directories.

**Model selection:** the chat picker reads each CLI's catalog without sending a
prompt. Codex uses `model/list`. Claude Code reports the version behind each
alias during initialization. Pick an alias such as `opus` to follow CLI updates,
or select its full model ID under **Versioni fisse** to keep a specific version.
Refreshing never rewrites an existing selection. The model actually reported by
a running or previous session appears separately.

Each catalog is cached for five minutes. **Aggiorna modelli** requests a fresh
read. On failure, a warning identifies saved results or the fallback list
(Claude aliases or the Codex cache at `AGENT_CODEX_HOME/models_cache.json`,
defaulting to `~/.codex/models_cache.json`). Subsequent reads can retry after
15 seconds. Catalog entries depend on CLI configuration and do not guarantee
subscription access.

New models can require a CLI update. Docker builds pin Claude Code to `2.1.358`
and Codex to `0.180.0`. Rebuild the image to update an existing deployment.
For host installations, update the binaries used by `CLAUDE_BIN` and `CODEX_BIN`.

**Experimental Codex routing:** configure `OPENROUTER_API_KEY`, then enable experimental
features and JEV under **Impostazioni → Sperimentali**. In a new Codex chat, expand
**Funzionalità sperimentali** below the MCP/skills picker and select JEV, allowed models
and efforts, and an explicit fallback pair. Existing chats have the same controls.
Only visible GPT models with known supported efforts and text input are eligible
for routing.

JEV uses OpenRouter's Decisions API to choose a model/effort pair before each turn.
It sends a bounded amount of recent chat text to OpenRouter/TypeSafe and incurs a
separate small API charge. All agent work continues through the official Codex CLI
with subscription authentication; there is no paid model API fallback when your
subscription reaches its limits. The routing endpoint is fixed and independent of
`AUDIO_BASE_URL`. Claude Code routing is not available yet.

Global switches and per-chat selection must both be on. Global disablement takes
precedence for pending and future turns; already executing CLI work continues.
Re-enabling restores opted-in chats. Selecting a manual model or effort disables JEV
for that chat. Decisions are stored per run and shown with replies. If JEV times out
(2 seconds), is uncertain, returns an invalid answer, or the catalog is unavailable,
the turn uses the saved fallback pair. Requests with attachments or over 9,000
characters also use the fallback. Resume routing avoids switching to smaller or
unknown context windows; it does not inspect the CLI's full tool history. A failed
CLI run is never automatically replayed on another model. In `DEMO_MODE`, model
choices and responses are explicitly simulated, with no JEV or agent API calls.

## Configuration reference

Environment variables are read at server startup. Restart local development or recreate the container after changing them. Docker Compose reads dotenv quoting; do not assume `docker run --env-file .env` handles quotes the same way.

| Variable                                 | Default outside Docker                      | Purpose                                                                                       |
| ---------------------------------------- | ------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `HOST` / `PORT`                          | `127.0.0.1` / `4310`                        | HTTP bind address and port; Compose overrides both.                                           |
| `DATA_DIR`                               | `.data`                                     | Persistent state; Compose uses `/data`.                                                       |
| `APP_ORIGIN`                             | `http://localhost:5173`                     | Browser-facing origin; use your HTTPS domain in production.                                   |
| `APP_PASSWORD`                           | Empty                                       | Empty disables login on local development; use a strong password for every server deployment. |
| `DEMO_MODE`                              | `false`                                     | Explicit simulated responses without agent subscription or paid audio calls.                  |
| `MAX_CONCURRENT_RUNS`                    | `3`                                         | Concurrent chat runs, from 1 to 16; one active run per chat.                                  |
| `AGENT_UNRESTRICTED`                     | `false`                                     | Bypass CLI permission/sandbox prompts; Compose sets `true`.                                   |
| `CLAUDE_BIN` / `CODEX_BIN`               | `claude` / `codex`                          | Executable names or paths.                                                                    |
| `CLAUDE_CODE_OAUTH_TOKEN`                | Empty                                       | Claude subscription token for the official CLI.                                               |
| `AGENT_CODEX_HOME`                       | Unset                                       | Dedicated Codex state directory; image uses `/data/home/.codex`.                              |
| `GH_TOKEN`                               | Unset                                       | Optional GitHub credential for repository operations.                                         |
| `OPENROUTER_API_KEY`                     | Empty                                       | Optional audio and experimental JEV decision API credential.                                  |
| `AUDIO_BASE_URL`                         | `https://openrouter.ai/api/v1`              | Audio API base URL.                                                                           |
| `STT_MODEL`                              | `openai/gpt-4o-transcribe`                  | Default transcription model.                                                                  |
| `TTS_MODEL` / `TTS_VOICE`                | `google/gemini-3.8-flash-lite-tts` / `Kore` | Default speech model and voice.                                                               |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | Empty                                       | Optional persistent Web Push key pair.                                                        |
| `VAPID_SUBJECT`                          | `mailto:admin@example.com`                  | Replace with your operator contact; the example env uses `you@example.com`.                   |
| `BROWSER_NO_SANDBOX`                     | Unset                                       | Image sets `true` for container Chromium; leave unset in ordinary host development.           |
| `WORKSPACE_MODE`                         | `isolated`                                  | Default for repository chats: `isolated` clones per chat, `shared` reuses one checkout.       |

## Persistence, backups, and updates

The named Docker volume **`personal-agent-data`**, mounted at `/data`, holds SQLite (`agent.sqlite` and its WAL files), conversations and attachments, repository checkouts, audio, browser state/screenshots, MCP tokens, skills, installed tools, and CLI credentials. `/data/home` is the container home; `/data/tools` stores user-installed tools. The `.env` file stays on the host, outside the volume.

Use one running app instance per data volume. This is not a stateless service and does not support horizontal replicas sharing its SQLite state. Do not run `docker compose down -v` unless you intend to delete the data volume.

For a consistent backup, first finish or stop active work and pause queues in the UI, then stop the app. The following creates a private archive in a local `backups` directory:

```sh
mkdir -p backups
chmod 700 backups
docker compose stop app
docker compose run --rm --no-deps --user root --entrypoint sh \
  -v "$PWD/backups:/backup" app \
  -c 'umask 077; tar -czf /backup/personal-agent-data.tar.gz -C /data .'
docker compose start app
```

This overwrites an archive of the same name: rotate it before the next backup. Store `.env` separately in an encrypted backup and encrypt the volume archive before moving it off the server. Both contain sensitive credentials. Test recovery on a separate instance.

To restore on a fresh server, clone the app, restore `.env`, build the image with `docker compose build`, and put the archive in `backups/`. With no app running and a new empty destination volume:

```sh
docker compose run --rm --no-deps --user root --entrypoint sh \
  -v "$PWD/backups:/backup:ro" app \
  -c 'tar -xzf /backup/personal-agent-data.tar.gz -C /data'
docker compose up -d
```

Only restore archives you trust. Do not extract over a live or populated volume. The archive preserves numeric ownership; the supplied image uses the `node` user. Keep the same `/data` path. A new domain requires updating `APP_ORIGIN`, signing in again, and potentially reconnecting OAuth services and push notifications.

For updates, back up first, read the incoming changes, and use a clean deployment checkout:

```sh
git switch main
git pull --ff-only origin main
docker compose up -d --build
curl --fail http://127.0.0.1:4310/healthz
docker compose logs --tail 50 app
```

A restart interrupts active tasks; they are not automatically rerun. Pending queue messages can resume after startup unless paused. Verify a text request and any integrations you use after updating. For rollback, restore the matching code revision **and** its pre-update data backup if schema changes make the newer data incompatible.

For other container hosts, build the supplied Dockerfile, attach persistent storage at `/data`, set the same environment, expose port 4310 behind HTTPS, and configure `/healthz` as the liveness check. Keep one always-on replica. If the host mounts a root-owned volume, initialize ownership for `node`; the entrypoint supports starting as root solely to fix ownership before dropping privileges. Do not run the app itself as root.

## Troubleshooting and limitations

| Symptom                                            | What to check                                                                                                |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Container exits immediately                        | Check logs and a 24+ character `APP_PASSWORD`; verify writable `/data`.                                      |
| Host/origin rejected (HTTP 403)                    | Match `APP_ORIGIN` to the exact public URL; preserve `Host` through the proxy.                               |
| Login does not persist                             | Use HTTPS when `APP_ORIGIN` is HTTPS; secure cookies are not sent over ordinary HTTP.                        |
| Updates arrive late or connections drop            | Disable proxy buffering/caching for SSE and increase idle timeouts.                                          |
| Agent executable or login fails                    | Check bundled CLI versions, selected agent, subscription login, and Codex home path.                         |
| Claude replies `401 OAuth access token is invalid` | Check that `CLAUDE_CODE_OAUTH_TOKEN` was pasted whole, on one line; a wrapped terminal copy can truncate it. |
| Audio fails                                        | Check OpenRouter credentials, account balance, model availability, and saved voice settings.                 |
| Chromium cannot launch                             | In Docker, rebuild the image and check memory; locally install the Playwright browser and OS dependencies.   |
| Repository operations fail                         | Check `gh auth status`, repository permissions, Git credential helper, and commit identity.                  |
| Native dependency installation fails               | Use Node 22.13+ and install Python 3, make, and a C/C++ toolchain; Docker includes them.                     |
| Local changes block branch switching               | Commit or otherwise resolve them yourself; the app does not automatically stash or reset.                    |

The app is an early implementation. The server keeps tasks running while your phone is offline, but mobile browsers may suspend microphone capture and playback in the background. The built-in browser has its own cookies per chat and does not inherit the phone's logins. Persistent storage and shell access are shared within your instance; browser and environment filtering do not turn this into a multi-user security boundary.

Document extraction supports PDF, DOCX, XLSX, CSV, TXT, Markdown, and JSON, with four attachments per message and up to 20 MB per document. Extracts are limited to 100 PDF pages, 5,000 rows/100 columns per spreadsheet sheet, and 200,000 characters. There is no OCR. Agents also receive the originals. Generated downloads are limited to 10 files, 20 MB each and 80 MB total; export subdirectories and symlinks are excluded. Draft attachments live in the browser and are not synchronized across devices.

## Contributing

Everyone is welcome to fork the repository and **open a pull request targeting `main`**. Only **[@francescocirulli](https://github.com/francescocirulli)** can authorize acceptance of contributions. All files have that account as their sole code owner; external PRs require the owner's approval before merge. Community feedback is welcome and does not replace that approval.

Read [CONTRIBUTING.md](CONTRIBUTING.md) for setup, checks, and the PR workflow. Third-party agent logos retain their owners' rights; see [brand attribution](public/brands/README.md).

## License

This project is licensed under the [MIT License](LICENSE). Third-party dependencies and brand assets retain their own licenses and notices.
