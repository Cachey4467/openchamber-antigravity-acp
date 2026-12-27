# openchamber-antigravity-acp

[![CI](https://github.com/Cachey4467/openchamber-antigravity-acp/actions/workflows/ci.yml/badge.svg)](https://github.com/Cachey4467/openchamber-antigravity-acp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

First-class **Antigravity (`agy acp`)** provider plugin for **[OpenChamber](https://github.com/openchamber/openchamber)** and **OpenCode v2** (Web, Desktop, TUI, and remote headless servers).

Built on Google's official local `agy acp --stdio --process-per-session` Agent Client Protocol server with **Thin ACP** compliance (zero outer system-prompt injection, zero tool-schema prompt pollution), host-adaptive **OpenChamber & OpenCode Code Mode** MCP bridging, mid-turn steering, tiered idle process reclamation, and seamless cross-model handoff.

---

## Terms of Service & Compliance

This plugin drives **only** the official `agy acp` stdio server installed on your machine. It never extracts OAuth tokens from Antigravity storage, never spoofs IDE or HTTP headers, and never replays private Cloud Code endpoints.

- Antigravity Terms: https://antigravity.google/terms
- Third-party client FAQ: https://antigravity.google/docs/faq#why-cant-i-use-third-party-software-such-as-claude-code-openclaw-or-opencode-with-my-antigravity-login
- ACP authentication docs: https://antigravity.google/docs/ide/extensions/acp#authentication

### Authentication Methods (`ANTIGRAVITY_ACP_AUTH_METHOD`)

- **`oauth-personal` *(default)*:** Uses your existing local `agy` Google login (`authenticate` with `{ methodId: "oauth-personal" }`). Ambient `GEMINI_API_KEY`, `GOOGLE_API_KEY`, and `GOOGLE_APPLICATION_CREDENTIALS` variables are scrubbed from the child environment so stray API keys never collide with your personal login. Concurrent `oauth-personal` startups are serialized to prevent duplicate browser OAuth prompts.
- **`oauth-business`:** Google Workspace / Enterprise Antigravity login (`ANTIGRAVITY_ACP_AUTH_METHOD=oauth-business`).
- **`gemini-api-key`:** Selected automatically when `GEMINI_API_KEY` is set (or via `ANTIGRAVITY_ACP_AUTH_METHOD=gemini-api-key`).
- **`agent-platform`:** Vertex / Gemini Enterprise Agent Platform (`ANTIGRAVITY_ACP_AUTH_METHOD=agent-platform` with `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION`, and Application Default Credentials).

Every request runs against your real account and shares your quota. You are responsible for complying with Google's Terms of Service and usage policies.

---

## Key Capabilities

### 1. Adaptive OpenChamber + Pure OpenCode Architecture

The plugin runs inside the OpenCode v2 server process (supporting both single-machine local setups and browser/desktop clients connected to a remote OpenCode daemon) and adapts automatically to the active host:

| Capability | Pure OpenCode (TUI / CLI / Desktop) | OpenChamber + OpenCode v2 |
| :--- | :--- | :--- |
| **System prompt & tool schemas** | Zero outer prompt injection (`input.system = []`) | Zero outer prompt injection (`input.system = []`) |
| **Loopback `oc` MCP relay** | Relays `execute` (Code Mode JS) & `subagent` with clean OpenCode-only instructions | Automatically unlocks `openchamber_render` (`openui-lang`), `wait.start` timers, and gated workflow/review tools |
| **Dynamic session context** | Exposes OpenCode `codemode` & `skills` catalogs via MCP Resources | Bridges `openchamber.*` instruction entries (`pinned`, `memory`, `checkout`, `style`) as `oc://session/openchamber/*` MCP Resources |
| **Interactive `ask_question`** | Bridges ACP `elicitation/create` to OpenCode `question` tool (falls back cleanly to chat if unavailable) | Renders native interactive single/multi-select & custom-answer question cards |
| **Interactive `sudo` handling** | Standard ACP / OpenCode shell permissions | Intercepts interactive POSIX `sudo` on Linux/macOS and routes through OpenChamber's private `openchamber_secret` (`SUDO_ASKPASS`) card without TTY hangs |

### 2. Mid-Turn Steering (Step-Yield) & Background Native Tool Isolation

- **Responsive user steering:** Sending a steering message while an ACP model is thinking or streaming cancels the active generation step cleanly and promotes your new message on the warm ACP session without cold-restarting `agy`.
- **Foreground tool safety, zero background-task stalls & causal elicitation ordering:** Steering waits for in-flight foreground file/shell tools, permission checks, and `ask_question` (`elicitation/create`) answers to flush cleanly on the wire before emitting `session/cancel` or promoted continuation prompts, while long-running background native tools (background `run_command`, `IsDaemon`, `invoke_subagent`, `run_workflow`, `schedule`) are automatically promoted to a background tracking set once streaming resumes and settled cleanly before multi-step `oc` MCP relays.
- **Synthetic wake isolation:** Background timer/task wakeups (`synthetic` messages) queue cleanly without interrupting an active user turn.

### 3. Seamless Cross-Model Switching, Compaction & Revert Hygiene

- **T3-Code-style `create_with_handoff`:** Switch freely between `antigravity-acp/*` models (Gemini, Claude, GPT variants) and non-ACP OpenCode providers in the same thread. Returning after non-ACP turns opens a fresh ACP session on the same warm process seeded with a sanitized plain-text `[Historical user/assistant]` transcript (`16k` cap, zero foreign tool/reasoning replay).
- **Compaction budget & server-context reset:** Bounds flattened multi-message and oversized overflow compaction transcripts strictly within `64k` characters (preserving trailing summary instructions) and automatically soft-resets the stale ACP server conversation on the warm process after compaction completes.
- **Zero-copy revert by default:** Avoids per-turn `session/fork` SQLite copy overhead by default (reverting cleanly via plain-text handoff), with opt-in native `session/fork` checkpoints via `revertCheckpoints: true` (`ANTIGRAVITY_ACP_REVERT_CHECKPOINTS=1`).
- **Normalized Gemini & Claude token accounting:** Reconciles cumulative multi-step `session/prompt` usage with live `usage_update.used` active-window occupancy, including Anthropic/Claude exclusive uncached `inputTokens` + `cachedReadTokens` normalization.

### 4. Resource Lifecycle, Watchdog & Fail-Fast Safety

- **Claude 1M context cap restoration & dynamic window tracking:** Registers a post-builtin `model.transform` hook that restores Antigravity Claude models to their true `1,048,576`-token context window (preventing OpenCode 2.6+'s built-in 432k cap from triggering premature compaction at 216k) and dynamically tracks upstream `usage_update.size`.
- **Multi-process shared conversation lock recovery:** If two processes contend for the same `agy` conversation lock (or a resumed conversation ID is missing/corrupted), automatically detaches the locked ID and migrates to a fresh unlocked session on the same warm `agy acp` process with a sanitized 16k plain-text handoff.
- **Activity-aware prompt inactivity watchdog:** Monitors `session/prompt` for silent upstream hangs (default 5m inactivity timeout), resetting on every streamed chunk and automatically pausing while awaiting user permissions/questions/sudo cards, relayed OpenCode MCP calls, or active foreground native tools.
- **Tiered idle `agy acp` process pool, in-flight warm-spare reuse & heap reclamation:** Pre-warms a mode-agnostic `agy acp` spare (and lets a draft tab's first prompt join an already-in-flight `initialize` + `authenticate` handshake instead of spawning a duplicate worker behind serialized OAuth), automatically reclaims idle child processes (default 30m main session TTL, 5m subagent/warmed TTL, 2m spare TTL, bounded 3-tier global LRU cap), releases per-session tool-schema & dynamic-resource heap buffers, and bounds cold in-memory session shells across multi-week daemon runs while preserving `acpSessionId` in storage for seamless `session/resume` on the next turn.
- **Zero orphan processes & clean Windows background launch:** Tracks all spawned ACP workers with a synchronous parent-exit process-group reaper, `taskkill /T /F` tree cleanup, `windowsHide: true`, and `AGY_CLI_DISABLE_AUTO_UPDATE=true` on Windows so background CLI update probes never flash console windows.
- **Attempt-1 quota circuit breaker:** Halts immediately on `429` / `403` / `RESOURCE_EXHAUSTED` / `PERMISSION_DENIED` without outer OpenCode retry loops and persists a 60-second bucketed cooldown.

---

## Prerequisites

1. **OpenCode v2** `>= 2.3.2` (tested through `2.6.7+`, local or remote server)
2. **Antigravity CLI (`agy`)** installed and signed in on the machine running the OpenCode server (`agy --version`)
   - **Remote / headless Linux servers:** Sign in once in a terminal on the server host with `agy` before starting headless sessions (or configure `GEMINI_API_KEY`). If `agy` is installed outside default `PATH`, set `AGY_BIN=/path/to/agy`.

---

## Installation

### Option 1: Install via OpenCode CLI (GitHub — Recommended)

```bash
opencode plugin add github:Cachey4467/openchamber-antigravity-acp
opencode service restart
```

### Option 2: Pre-Flight Doctor & Config Helper CLI (`bunx` / `npx`)

Run pre-flight CLI/auth/quota/daemon checks (auto-discovering `service.json` or probing `--opencode-url`) or idempotently register default options (`--mode`, `--bridge`, `--config-dir`) before starting OpenCode:

```bash
bunx github:Cachey4467/openchamber-antigravity-acp doctor
bunx github:Cachey4467/openchamber-antigravity-acp doctor --opencode-url http://127.0.0.1:49375
bunx github:Cachey4467/openchamber-antigravity-acp setup --mode auto --bridge codemode
bunx github:Cachey4467/openchamber-antigravity-acp --version
```

> **JSONC safety:** `doctor` and `setup` parse both `opencode.json` and `opencode.jsonc` (with comments and trailing commas), and `setup` refuses to strip hand-written comments unless `--allow-strip-comments` is passed.

### Option 3: Clone into OpenCode's Plugin Directory

> **Note:** OpenCode's directory auto-discovery requires a real plugin directory under `plugins/` (top-level directory symlinks are skipped by `dirent.isDirectory()`), or an explicit entry in `opencode.json` `"plugins"`.

```bash
git clone https://github.com/Cachey4467/openchamber-antigravity-acp ~/.config/opencode/plugins/openchamber-antigravity-acp
cd ~/.config/opencode/plugins/openchamber-antigravity-acp && bun install
opencode service restart
```

If you run a custom `OPENCODE_CONFIG_DIR` (for example `~/.config/opencode-v2`), place the plugin under `$OPENCODE_CONFIG_DIR/plugins/openchamber-antigravity-acp` or register it in `opencode.json` (shown below).

---

## Configuration (OpenChamber, TUI, Desktop & Headless Servers)

Everything works with zero configuration (`defaultMode: "auto"`, `defaultBridge: "codemode"`, raw titles preserved). In environments without the OpenCode Desktop `ACP` composer popover (such as **OpenChamber**, **OpenCode TUI**, or **remote headless servers**), you can configure defaults via `opencode.json` plugin `options` or environment variables:

```json
{
  "plugins": [
    {
      "package": "openchamber-antigravity-acp",
      "options": {
        "defaultMode": "auto",
        "defaultBridge": "codemode",
        "titleTranslate": false,
        "revertCheckpoints": false
      }
    }
  ]
}
```

| Plugin Option (`opencode.json`) | Environment Variable | Default | Description |
| :--- | :--- | :--- | :--- |
| `defaultMode` | `ANTIGRAVITY_ACP_DEFAULT_MODE` | `"auto"` | Initial ACP approval mode for new sessions: `"auto"`, `"accept-edits"`, `"default"` (alias `"ask"`), or `"plan"`. Automatically downgrades to `"default"`/`"plan"` when restrictive OpenCode/OpenChamber session permissions or read-only agents are active. |
| `defaultBridge` / `defaultCodeMode` | `ANTIGRAVITY_ACP_DEFAULT_BRIDGE` / `ANTIGRAVITY_ACP_CODE_MODE` | `"codemode"` (`true`) | Set `"pure-acp"` (or `defaultCodeMode: false`) to run 100% native `agy acp` with `mcpServers: []` and zero relayed OpenCode/OpenChamber tools. |
| `titleTranslate` | `ANTIGRAVITY_ACP_TITLE_TRANSLATE` | `false` | Opt-in dynamic session title & `: subtitle` translation using non-ACP free/title models. Preserves leading `[topic] ` prefixes and prevents duplicate re-naming. |
| `titleLanguage` | `ANTIGRAVITY_ACP_TITLE_LANGUAGE` | `"Simplified Chinese"` *(when enabled)* | Target language for dynamic title translation (e.g. `"Simplified Chinese"`, `"Japanese"`, `"German"`). Setting `titleLanguage` automatically enables `titleTranslate` unless explicitly set to `false`. |
| `titleModel` | `ANTIGRAVITY_ACP_TITLE_MODEL` | *(auto free/title agent)* | Optional explicit non-ACP `"provider/model[#variant]"` used when `titleTranslate` is enabled. |
| `revertCheckpoints` | `ANTIGRAVITY_ACP_REVERT_CHECKPOINTS` | `false` | Set `true` (`1`) to pre-fork native `agy` checkpoints before each turn for instant native fork resume on Undo/Revert (at the cost of extra disk/fork I/O). |
| `contextLimit` | `ANTIGRAVITY_ACP_CONTEXT_LIMIT` | `1048576` | Default context window limit advertised for `antigravity-acp/*` models (restored after OpenCode's built-in 432k Claude cap; overridden dynamically when `agy` reports `usage_update.size`). |
| `promptInactivityTimeoutMs` | `ANTIGRAVITY_ACP_PROMPT_INACTIVITY_TIMEOUT_MS` | `300000` *(5m)* | Maximum silent LLM generation inactivity in milliseconds before aborting and recycling a wedged `agy acp` process (`0` disables; automatically paused during tool/permission waits). |
| *(env only)* | `AGY_BIN` | *(auto-detected)* | Explicit path to the `agy` (`agy.exe`) executable. |
| *(env only)* | `ANTIGRAVITY_ACP_AUTH_METHOD` | `"oauth-personal"` *(or `"gemini-api-key"` if `GEMINI_API_KEY` set)* | Explicit ACP authentication method: `oauth-personal`, `oauth-business`, `gemini-api-key`, or `agent-platform`. |

### Runtime Slash Commands & RPC Endpoints

#### Universal Zero-Token Slash Commands (OpenChamber, OpenCode TUI & Desktop)

Registered server-side via OpenCode's `command.transform` API, so they work in **every** client (OpenChamber Web/Desktop, OpenCode TUI, and OpenCode Desktop) with zero LLM token consumption (`resume: false` inline status notices, automatically stripped before upstream ACP turns):

| Slash Command | Description |
| :--- | :--- |
| `/agy-status` | Show live ACP connection state, active `acpSessionId`, approval mode, tool bridge (`+ Code Mode` vs `Pure ACP`), relayed tool count, discovered model count, and active cooldown. |
| `/agy-mode <auto\|accept-edits\|ask\|plan>` | Switch the session's ACP approval mode immediately (omit argument to view current mode). |
| `/agy-bridge [codemode\|pure]` | Switch or toggle the session's tool bridge between `+ Code Mode` and `Pure ACP` (conversation history is preserved seamlessly on the next turn). |
| `/agy-usage` | Query live Antigravity subscription quota (`agy usage --json`) and render remaining 5-hour & weekly limits per model group. |
| `/agy-reset` | Dispose and reset the active `agy acp` child process for the current session. |
| `/agy-reload` | Force live model & reasoning-effort discovery from `agy acp` and reload OpenCode providers. |
| `/agy-doctor [force]` | Run zero-token end-to-end health diagnostics (`agy` binary & version, auth method & login verification, quota pools, model catalog source & 1M context cap, loopback `oc` MCP relay, and worker pool/cooldown state). Pass `force` / `--fresh` to bypass the cached quota probe. |

#### OpenChamber Companion Extension (`extensions/openchamber-acp-status`)

For **OpenChamber `v2.8.0+`** users (both same-host and browser/desktop clients connected to a **remote headless OpenCode server**), this repository is **directly installable as a zero-dependency OpenChamber extension**:

1. **1-Click Git Install (Recommended):** Open OpenChamber **Settings -> Extensions -> Install from Git URL**, paste `https://github.com/Cachey4467/openchamber-antigravity-acp`, and approve the `service` (`agy`) capability (or upload `openchamber-acp-status-v1.13.0.zip` from GitHub Releases / **Add folder** `extensions/openchamber-acp-status`).
2. **Automatic visual integration:**
   - Adds a theme-adaptive vector brand icon (`providerLogos`) for all `antigravity-acp/*` models across the model picker, chat headers, session rows, and Usage cards.
   - Registers a native **OpenChamber Usage Provider** (`provides: ["quota"]`) powering the header quota meter, **Settings -> Usage -> Antigravity ACP**, Desktop tray, and Mobile usage view via official `agy usage --json`.
   - Adds a zero-iframe **Work Status** section (`statusSection.source`) displaying live **Gemini** and **Claude / GPT** 5-hour and weekly quota progress bars with reset countdowns.
3. **Optional remote OpenCode RPC & 1-click session controls:** Enter your OpenCode v2 server URL (and optional encrypted Basic Auth password) in **Settings -> Extensions -> Antigravity ACP** to fetch quota directly from a remote OpenCode host (even without local `agy`) and unlock 1-click **Approval Mode** (`Auto` / `Edits` / `Ask` / `Plan`), **Tool Bridge** (`+ Code Mode` / `Pure ACP`), **Doctor** health diagnostics, **Reset** session, and **Reload models** controls inside Work Status.

#### OpenCode Desktop Popover, Programmatic Controls & RPC Routes

- **OpenCode Desktop (2.6.7+ Psychoscript GUI, local & remote servers):** Exports a native Psychoscript GUI (`gui/plugin.toml` + `gui/init.ts`, served automatically over `/api/plugin/gui?id=antigravity-acp&include=files` to remote Desktop and Web clients). Click the **`ACP`** pill above the composer to inspect live model-pool-aware connection & cooldown state, switch Approval Modes (`Auto`, `Accept edits`, `Ask`, `Plan`), toggle `+ Code Mode` vs `Pure ACP`, view live Gemini & Claude/GPT 5-hour and weekly remaining quota bars with reset countdowns, run 1-click inline **`Doctor`** health diagnostics, reset the active ACP session, or reload models. Also adds `Antigravity ACP: Reset Session`, `Antigravity ACP: Reload Models`, `Antigravity ACP: Refresh Quota`, and `Antigravity ACP: Run Health Diagnostics` to the Desktop Command Palette.
- **OpenChamber / HTTP API:** Drive runtime state programmatically via OpenCode's plugin RPC routes (`POST /api/rpc/antigravity-acp/<method>?location[directory]=<workspace>` with `{"input": ...}`):
  - `getState` (`{ sessionID, modelID? }`)
  - `setMode` (`{ sessionID, mode: "auto" | "accept-edits" | "default" | "plan" }`)
  - `setCodeMode` (`{ sessionID, codeModeEnabled: boolean }`)
  - `resetSession` (`{ sessionID }`)
  - `warmSession` (`{ sessionID? }`)
  - `reloadModels` (`{}`)
  - `getUsage` (`{ force?: boolean }`)
  - `getDiagnostics` (`{ sessionID?: string, forceUsage?: boolean }`)

---

## Troubleshooting

Run `/agy-doctor` inside any chat session (or `bunx github:Cachey4467/openchamber-antigravity-acp doctor` from a terminal) first; it checks `agy` binary discovery, authentication, subscription quota pools, model catalog source, the `1,048,576`-token context limit, loopback `oc` MCP relay status, and active cooldowns with zero LLM token usage.

| Symptom | Root Cause | Resolution |
| :--- | :--- | :--- |
| **`antigravity-acp/*` models do not appear after placing plugin in `plugins/`** | OpenCode's directory auto-scanner checks `dirent.isDirectory()` and skips top-level directory symlinks under `~/.config/opencode/plugins/`. | Install via `opencode plugin add github:Cachey4467/openchamber-antigravity-acp`, clone a real directory into `plugins/openchamber-antigravity-acp`, or register the path explicitly in `opencode.json` `"plugins"`, then restart OpenCode. |
| **`ACP request authenticate timed out` on a remote SSH / headless Linux server** | `oauth-personal` / `oauth-business` attempted to open a local browser on a headless host without cached `agy` credentials. | Sign in once interactively on the server host via `agy login` (supports headless browser URL copy/paste), or export `GEMINI_API_KEY` (`ANTIGRAVITY_ACP_AUTH_METHOD=gemini-api-key`). |
| **`Antigravity CLI ("agy") was not found`** | The OpenCode systemd/launchd service runs with a minimal `PATH` that excludes `~/.local/bin` or custom install directories. | Set `AGY_BIN=/full/path/to/agy` in the OpenCode service environment (and in OpenChamber **Settings -> Extensions -> Antigravity ACP** if running local quota checks). |
| **Session reports `Cooldown · Ns` (`429` / quota reached)** | Upstream Antigravity returned an attempt-1 quota or permission rejection; the plugin trips a 60-second bucketed circuit breaker (`gemini` vs `claude-gpt`) instead of burning retries. | Run `/agy-usage` to inspect 5-hour and weekly pool reset times. While one pool cools down, you can switch immediately to a model in the other quota pool in the same thread. |
| **Conversation lock contention (`conversation is currently open in another window/process`)** | Another IDE window or OpenCode daemon holds the SQLite conversation lock for the stored `acpSessionId`. | Handled automatically: `promptWithLockRecovery` detaches the locked ID and migrates the turn onto a fresh unlocked ACP session on the warm worker with a sanitized `16k` plain-text handoff. Run `/agy-reset` anytime to force a clean worker manually. |
| **Interactive `sudo` hangs in terminal/headless sessions** | Native non-TTY child shells have no interactive password prompt unless `SUDO_ASKPASS` or `sudo -n` is configured. | In OpenChamber on Linux/macOS (Code Mode), interactive `sudo` automatically opens a private `openchamber_secret` password card. In Pure OpenCode TUI/headless runs, use `sudo -n` with scoped `NOPASSWD` rules. |
| **Premature context compaction around ~216k tokens on Claude models** | Older plugin versions (`< v0.7.0`) inherited OpenCode 2.6+'s built-in 432k Claude context clamp. | Upgrade to `v1.0.0+` and restart OpenCode; verify `/agy-doctor` reports `Context Limit: 1,048,576`. |

---

## Development & Verification

```bash
bun install
bun run typecheck
bun run check:extension
bun test
```

See [CONTRIBUTING.md](./CONTRIBUTING.md) for architectural invariants and [SECURITY.md](./SECURITY.md) for the security model and vulnerability reporting.

## Acknowledgments & License

Originally forked from [system1970/opencode-antigravity-acp](https://github.com/system1970/opencode-antigravity-acp) (`v0.2.2`) and substantially expanded for OpenChamber, cross-platform OpenCode v2 servers, mid-turn steering, interactive elicitation/secret bridging, and long-running daemon reliability.

Released under the [MIT License](./LICENSE) (© 2026 system1970, © 2026 Cachey4467).
