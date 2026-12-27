# Changelog

All notable changes to `openchamber-antigravity-acp` are documented in this file.

## [1.14.0] - 2026-12-27

### Deep-Module Cross-Boundary Seam Hardening
- **Terminal Native Tool Status Alignment (`src/bridge-policy.ts`, `src/update-stream-reducer.ts`)**: Aligned `isTerminalToolStatus` with `AcpProcess` by normalizing status casing and recognizing `"rejected"` and `"canceled"` alongside `"completed"`, `"failed"`, `"error"`, and `"cancelled"`, preventing rejected or canceled native tools from staying stuck in `turn.activeNativeTools` and deadlocking subsequent `"oc"` MCP flushes or mid-turn user steering.
- **Resilient `resetSession` & Lock-Recovery Liveness Guards (`src/session-lifecycle.ts`)**: Caught `proc.closeSession` and `proc.dispose` errors inside `resetSession` so resetting a wedged or broken-stdin worker always completes process disposal, session-state clearing, checkpoint cleanup, and `removeStoredSessionId`; guarded `s.proc !== proc` after `setModel` inside `promptWithLockRecovery` and added `.unref?.()` to `softResetForHandoff` settling timers.
- **Interaction Controller, Elicitation & Worker-Pool Hygiene (`src/interaction-controller.ts`, `src/elicitation-bridge.ts`, `src/worker-pool.ts`)**: Matched programmatic choice `const` values (`c.value`) in `buildElicitationAnswerContent`, switched the `question` tool presence check to `Object.hasOwn`, guarded and `.unref?.()`ed deferred steer-yield and sudo follow-up timers, and marked failed `ensureWarmSpare` workers with `markIntentionalDispose` before teardown.

## [1.13.0] - 2026-12-27

### Auxiliary Worker Slot-Leak Fix, Diagnostics Resilience & Persistence Cleanup
- **`AuxiliaryRequestRunner` Concurrency Slot-Leak Fix & Title Unwrapping (`src/auxiliary-runner.ts`)**: Replaced the single-shot `cleanedUp` boolean in `cleanupProc` with atomic resource-stealing cleanup (plus deduplicated `reapedSids`) and post-`initialize`/`authenticate`/`newSession` abort checks so aborting a compaction mid-startup can never leak `inFlight` worker slots or strand late `auxSessionId` records on disk; unwrapped OpenCode `<message>` / `<conversation>` prompt templates in the local `title` fallback path.
- **`CatalogAndHealthStore` Crash-Proof Probes & Quota Sanitization (`src/catalog-health-store.ts`)**: Guarded `queryUsage()` and `queryVersion()` against unexpected rejections inside `getUsage` and `buildDiagnostics`, and clamped non-finite (`NaN`) quota percentages before computing lowest-window health warnings.
- **`SessionPersistenceStore` Independent Multi-Key Cleanup & Security Docs (`src/session-persistence.ts`, `SECURITY.md`)**: Isolated individual `storage.remove` calls in `removeSessionId` and `clearTitleState` so a failure removing one key never skips purging companion turn-count or legacy subtitle keys; updated `SECURITY.md` with the Windows batch-shim control-char guard, early `Content-Length` `413` fast-rejection, and outbound URL credential stripping.

## [1.12.0] - 2026-12-27

### Pre-Prompt Abort/Race Guards, Extension HTTP Hardening & Docs Sync
- **`SessionBridgeManager` Pre-Prompt Abort & Post-Fork Stale-Reset Guards (`src/session-bridge.ts`)**: Short-circuited already-aborted `options.abortSignal` turns before `ensureAcpSession` (returning an immediate error stream with zero spawned `agy acp` workers or prompts), re-validated `disposed`, `abortSignal`, and `isStaleInstall()` after async revert-checkpoint `forkSession` and deferred storage writes so concurrent `resetSession` calls cannot resurrect wiped storage or prompt disposed workers, and called `.unref?.()` on `SETTLING_PROMPT_TIMEOUT_MS` timers.
- **Companion Extension HTTP Hardening, Extended RPC Timeouts & Clean Shutdown (`extensions/openchamber-acp-status/service/acp-status.js`, `extensions/openchamber-acp-status/service/main.js`)**: Added early `Content-Length` `413` fast-rejection on both quota and status `POST` routes, added premature client `aborted`/`close` listener cleanup in `readBoundedBody`, increased RPC timeout budgets for `reloadModels` (`30s`) and `getDiagnostics` (`25s`) to match the Desktop GUI, and closed idle/active keep-alive sockets (`closeIdleConnections`/`closeAllConnections`) plus error logging on extension service shutdown.
- **Documentation Sync (`README.md`)**: Documented `/agy-doctor [force]`, CLI JSONC comment protection & `--version`, and Work Status 1-click `Doctor` diagnostics.

## [1.11.0] - 2026-12-27

### CLI Symlink & Flag Hardening, Desktop Reconnect Sync & Slash-Command Polish
- **CLI `npx`/`bunx` Symlink Execution, Boolean Flag Parsing & Legacy Usage Fallback (`bin/openchamber-antigravity-acp.mjs`)**: Fixed direct-invocation detection via `isDirectCliInvocation` (`fs.realpathSync`) so invoking `openchamber-antigravity-acp` through `npx`, `bunx`, `npm link`, or `node_modules/.bin` symlinks no longer exits silently with zero output; prevented boolean flags (`--json`, `--dry-run`, `--local`, `--allow-strip-comments`, `--help`, `--version`) from swallowing following subcommands (`--json doctor`, `--dry-run setup`); enforced `http:`/`https:` scheme validation in `resolveLiveOpenCodeTarget`; aligned `runCliDoctor` with automatic `agy usage --json -> agy usage` TSV fallback for older `agy 1.5.x` builds.
- **Desktop GUI Reconnect Cache Reset & Draft `WarmSpare` Pre-Warming (`gui/init.ts`)**: Cleared stale `loaded`, `failedAt`, `warmedSessions`, `warmedDraftDirs`, and `lastRpcError` caches on `Server.Connected(true)` and forced an immediate `getState` refresh so OpenCode daemon restarts never leave stale pre-restart pill states; triggered `warmSession({ sessionID: "" })` when selecting Antigravity ACP in a draft composer tab so `AcpWorkerPool`'s `WarmSpare` pre-warms before the first prompt.
- **Slash-Command Escaping & `/agy-doctor force` (`src/index.ts`)**: Added optional `force` / `--fresh` argument handling to `/agy-doctor` to bypass cached quota lookups on demand, and escaped `|` and newline characters inside `formatAcpUsageNotice` Markdown table cells.

## [1.10.0] - 2026-12-27

### Sudo Askpass Shim, MCP Relay JSON-RPC & Title Translator Hardening
- **POSIX `SUDO_ASKPASS` Shim Subcommand Flag Boundary & Substitution Rewrite (`src/sudo-secret.ts`)**: Fixed the generated `$d/bin/sudo` shim's option loop to stop scanning at the first subcommand token (and skip flag-value pairs like `-u root` / `-h host`) so common interactive commands carrying subcommand flags such as `sudo tail -n 50 ...`, `sudo df -h`, or `sudo -u postgres psql -h localhost` no longer bypass `SUDO_ASKPASS` after password entry; propagated `/usr/bin/sudo` & `/bin/sudo` rewrites inside `$(...)` and backtick command substitutions; added option-value handling for `nice`, `stdbuf`, and `ionice` wrappers.
- **MCP Relay JSON-RPC Error Correlation, Param Validation & Fast 413 (`src/mcp-relay.ts`)**: Preserved the caller's JSON-RPC `id` when tool/resource handlers throw (`-32603` internal error instead of returning `id: null`), validated `tools/call` non-empty `name` & object `arguments` (`-32602`) and JSON-RPC `id` types (`-32600`), added early `Content-Length` 413 fast-rejection before buffering, and cleaned up listeners on premature client abort/close.
- **Title Translator Hygiene & Unhandled-Rejection Safety (`src/title-translator.ts`)**: Attached a `.catch(() => {})` sink to timed-out `experimental.generate.text` promises to prevent late `UnhandledPromiseRejection` crashes, stripped `<thought>` tags and markdown fenced code blocks in `cleanTranslatedTitle`, ignored leading `[topic]` prefixes and mixed technical Chinese titles in `shouldTranslateTitleToZh`, and bounded quadratic LCS comparisons on pathological multi-kilobyte titles.

## [1.9.1] - 2026-12-27

### Windows CI Fixture & Release Packaging
- **Cross-Platform Fake CLI Harness (`test/v190-transport-and-multimodal.test.ts`)**: Replaced the Windows `.cmd` PowerShell inline-percent test fixture with a deterministic JS helper invoked by the `.cmd`/POSIX shim, verifying exact `["usage", "--json"] -> ["usage"]` fallback call ordering across Linux, macOS, and Windows.

## [1.9.0] - 2026-12-27

### Transport Hardening, Legacy Quota Fallback & Multimodal Input Normalization
- **Windows Binary Discovery & Batch-Shim Safety (`src/acp-client.ts`, `extensions/openchamber-acp-status/service/acp-status.js`)**: Added case-insensitive `PATH` (`Path`), `LOCALAPPDATA`, `USERPROFILE`, and `ComSpec` resolution across `resolveAgyBinary` and `resolveLocalAgyBinary`, added `agy.bat` and `%LOCALAPPDATA%\Programs\Antigravity\bin\agy.cmd` fallbacks, and rejected embedded `\r`, `\n`, or `\0` control characters before invoking `cmd.exe /d /s /c` in `buildWindowsSpawnInvocation` and `buildExecInvocation`.
- **Quota Usage Schema Parity & `agy 1.5.x` Fallback (`src/acp-client.ts`)**: Aligned `parseAgyUsageOutput` with the companion extension to accept top-level `groups` and camelCase bucket fields (`remainingFraction`, `remainingPercent`, `resetTime`), and updated `queryAgyQuotaUsage` to automatically fall back from `agy usage --json` to plain `agy usage` TSV when `--json` fails on older CLI releases (unless the binary is missing with `ENOENT`).
- **Async Stdin Write Failure Propagation (`src/acp-client.ts`)**: Updated `AcpProcess.write` so asynchronous `stdin.write` callback errors immediately call `failOnStdinBroken` and reject pending RPCs instead of waiting for request timeouts.
- **RFC 2397 `URL` `data:` URI & MIME Normalization (`src/history-sanitizer.ts`)**: Added `URL` (`protocol === "data:"`) support and case-insensitive `data:...;base64,` matching in `fileDataToBase64`, and normalized uppercase or parameterized `image/*` / `audio/*` MIME types (`IMAGE/PNG; charset=utf-8` -> `image/png`) in `buildThinAcpPromptBlocks` and `buildAcpPromptBlocks`.

## [1.8.0] - 2026-12-27

### Cross-Client Parity: Companion Extension, CLI JSONC & Vertex Diagnostics
- **OpenChamber Companion Extension URL Auth & Model-Aware Cooldown Parity (`extensions/openchamber-acp-status/service/acp-status.js`, `src/session-bridge.ts`)**: Added `normalizeOpenCodeRpcTarget` to extract embedded `username:password@` URL credentials into Basic Auth headers and strip userinfo before calling WHATWG `fetch()` (preventing Node/Bun `TypeError` crashes and credential leaks in error notes), added `OPENCODE_PASSWORD` fallback parity, validated `http:`/`https:` schemes safely, and forwarded `modelId` (`antigravity-acp/*` normalized) to `getState` for fresh-tab per-bucket cooldown resolution.
- **CLI JSONC (`opencode.json` / `opencode.jsonc`) Support, Comment Guard & `--version` (`bin/openchamber-antigravity-acp.mjs`)**: Added zero-dependency string-aware JSONC parsing (`//`, `/* ... */`, and trailing commas) across `doctor` and `setup`, preserved hand-written JSONC comments by refusing destructive comment overwrites unless `--allow-strip-comments` is passed, and added `--version` / `-v` (`--json`).
- **Vertex `agent-platform` & Desktop Popover Diagnostics Parity (`src/catalog-health-store.ts`, `bin/openchamber-antigravity-acp.mjs`, `gui/init.ts`)**: Aligned `/agy-doctor` and CLI `doctor` to validate `GOOGLE_CLOUD_PROJECT` and `GOOGLE_CLOUD_LOCATION` when `ANTIGRAVITY_ACP_AUTH_METHOD=agent-platform` (instead of running consumer `agy usage`), synced Command Palette diagnostics runs into the Desktop popover state, and rendered inline `warn`/`fail` diagnostic alert details inside the Desktop `ACP` popover.

## [1.7.0] - 2026-12-27

### Session Lifecycle Deep Module & Concurrency Race Hardening
- **`AcpSessionLifecycleCoordinator` Deep-Module Extraction (`src/session-lifecycle.ts`, `src/session-bridge.ts`)**: Isolated `ensureAcpSession` (`resetLock` / `startLock` / `startGeneration` join barriers, hot `cwd` & `acpToolsSignature` refreshes, and `resume -> fork -> new` attachment), `promptWithLockRecovery`, serialized full/soft session resets, and unexpected worker exit handling out of `src/session-bridge.ts` (-591 net lines, bringing `src/session-bridge.ts` down to 2,296 lines).
- **Lock-Recovery Interrupt Guard & Warm-Spare Stale-Boundary Cleanup (`src/session-lifecycle.ts`)**: Re-validated turn liveness after `proc.newSession` inside `promptWithLockRecovery` (closing aborted recovery sessions immediately so concurrent user interrupts or resets never resurrect wiped storage or fire zombie retry prompts, while adopting live catalog models and cleaning leaf checkpoints), and ensured claimed warm spares are disposed immediately if a stale generation flip or plugin disposal lands across the `claimWarmSpare` await boundary.

## [1.6.0] - 2026-12-27

### Stream Reducer Deep Module, Unified API-Error Teardown & SDK Sync
- **`AcpUpdateStreamReducer` Deep-Module Extraction (`src/update-stream-reducer.ts`, `src/session-bridge.ts`)**: Isolated `session/update` notification reduction, 60ms relayed MCP `tool-calls` step flushing, background native tool step-seam settlement, and turn-stop finalization out of `src/session-bridge.ts` (-597 net lines, bringing `src/session-bridge.ts` down to 2,887 lines from 6,053 lines).
- **Unified API-Error Teardown & Deferred Lazy MCP Wrapper Hygiene (`src/update-stream-reducer.ts`, `src/turn-runtime.ts`)**: Consolidated duplicated streamed-banner and rejected-prompt circuit-breaker paths into `haltTurnOnUpstreamApiError` (guarding `s.proc === targetProc` against stale process teardown clobbers, clearing `procUsedForTurn` & `acpToolsSignature` on global halts, and reporting exact quota bucket names), and flushed unconfirmed non-`"oc"` `deferredMcpWrappers` on normal `end_turn` while suppressing half-streamed wrapper stubs on `steer_yield`.
- **OpenChamber SDK `2.12.1` Sync (`package.json`, `bun.lock`)**: Updated `@openchamber/sdk` to `2.12.1` and verified root & companion extension manifests against `openchamber-guest-check`.

## [1.5.0] - 2026-12-27

### Interactive Gate Deep Module & Causal Post-Elicitation Steer Ordering
- **`SessionInteractionController` Deep-Module Extraction (`src/interaction-controller.ts`, `src/session-bridge.ts`)**: Isolated approval/wire-mode reconciliation (`resolveEffectiveMode`, `resolveWireAcpMode`), `session/request_permission` assertion, POSIX `SUDO_ASKPASS` `openchamber_secret` redirection with sequential follow-up prompt recovery, and `elicitation/create` (`ask_question`) bridging out of `src/session-bridge.ts` (-372 net lines, down to 3,484 lines).
- **Causal Wire-Order Protection for Post-Elicitation Steering (`src/interaction-controller.ts`, `src/turn-runtime.ts`)**: Held `turn.activePermissions` and `turn.elicitationCallIds` across `elicitation/create` user waits and deferred post-elicitation `session/cancel` step-yields and promoted continuation `session/prompt` dispatches past the JSON-RPC response flush, ensuring `agy acp` never receives a steering cancel/prompt frame before the user's submitted `ask_question` answer is written on the wire.

## [1.4.0] - 2026-12-27

### Worker Pool Deep Module & Draft First-Turn Latency
- **`AcpWorkerPool` Deep-Module Extraction (`src/worker-pool.ts`, `src/session-bridge.ts`)**: Isolated `agy acp` worker registry, intentional-disposal tracking, mode-agnostic `WarmSpare` lifecycle, tiered idle TTLs (`30m` main / `5m` subagent / `5m` warmed / `2m` spare), 3-tier global LRU idle eviction (`warmed-never-used -> subagent -> oldest main`), and `evictIdleProc` `contextSnapshot` heap reclamation out of `src/session-bridge.ts` (-271 net lines).
- **In-Flight `warmSpareLock` Handshake Reuse (`AcpWorkerPool.claimWarmSpare`)**: When a draft composer calls `warmSession("")` and the user submits their first prompt while the spare's `initialize()` + `authenticate()` handshake is still in flight, `claimWarmSpare` now joins `warmSpareLock` (guarded by `canClaim` generation/mode checks) instead of spawning a second `agy acp` language server queued behind serialized OAuth, eliminating duplicate cold-start latency and wasted worker memory.

## [1.3.0] - 2026-12-27

### Desktop GUI, Work Status & Observability Parity
- **Model-Pool-Aware `getState` Cooldown Resolution (`src/rpc.ts`, `src/session-bridge.ts`, `gui/init.ts`)**: Added optional `modelID` to `getState` and wired `Composer.Model()?.modelId` + `PickerChanged` refreshes in the Psychoscript Desktop GUI so switching between Gemini and Claude/GPT models in the composer immediately updates the `ACP` pill's cooldown state, and fresh/evicted tabs accurately display active pool cooldowns before sending a prompt.
- **In-Popover 1-Click `Doctor`, Stale-While-Revalidate Quota Bars & Catalog Count Sync (`gui/init.ts`, `extensions/openchamber-acp-status/service/acp-status.js`)**: Added a 1-click `Doctor` button with inline diagnostics summary inside the Desktop `ACP` popover (matching OpenChamber Work Status), preserved valid quota bars across transient non-forced background refresh hiccups, updated initial model count fallback to `8`, and surfaced active worker & auxiliary queue counts in `getDiagnostics` and `/agy-status`.

## [1.2.0] - 2026-12-27

### Architecture, Resource Hygiene & Diagnostics
- **Auxiliary Request Isolation, Concurrency Cap & Disk Hygiene (`src/auxiliary-runner.ts`)**: Extracted the `title` / `compaction` / `generate` subsystem into `AuxiliaryRequestRunner`, bounded concurrent auxiliary `agy acp` workers (`DEFAULT_MAX_CONCURRENT_AUXILIARY = 2`) with instant abort-while-queued cancellation, and reaped throwaway auxiliary conversation IDs via `cleanConversations` so `agy conversations list` never accumulates orphaned compaction entries.
- **CLI `doctor` Live OpenCode Server RPC Probe (`bin/openchamber-antigravity-acp.mjs`)**: Added `--opencode-url` / `--opencode-username` / `--opencode-password` flags and automatic `$OPENCODE_CONFIG_DIR/service.json` daemon discovery to verify whether the running OpenCode server actually loaded `antigravity-acp` in memory (`200` active vs `404` restart needed vs `401` auth mismatch), with strict URL credential redaction.

## [1.1.1] - 2026-12-27

### CI & Packaging
- Fixed YAML block scalar syntax in `.github/workflows/ci.yml` for the cross-OS companion extension packaging step and added a strict `Bun.YAML.parse` CI workflow validation test.

## [1.1.0] - 2026-12-27

### Architecture & Reliability
- **Deep-Module Extraction (`src/turn-runtime.ts` & `src/session-persistence.ts`)**: Extracted active turn streaming primitives, unified pending `oc` MCP / deferred tool cleanup (`abortAndClearTurnPendingState`, eliminating 5 duplicated cleanup paths in `src/session-bridge.ts`), and centralized `ctx.storage` persistence for ACP session IDs, committed turn counts, `session/fork` revert checkpoints, and title/subtitle translation state.
- **Post-Restart & Post-Eviction Undo/Revert Detection**: Persists committed ACP assistant turn counts (`antigravity-acp:turn-count:<sessionID>`) across OpenCode daemon restarts and cold-session evictions so prompt truncation from Undo/Revert is deterministically detected instead of resuming an un-reverted upstream `agy` conversation.
- **3-Tier LRU Cold-Session Pruning**: Refreshes main session recency on turns (`touchSessionLru`) and evicts empty probe shells and subagent cold sessions ahead of active main user threads.
- **Cross-OS CI Extension Packaging Check**: Added cross-platform `pack-extension` verification across Linux, macOS, and Windows in GitHub Actions CI and aligned companion extension settings descriptions.

## [1.0.0] - 2026-12-27

### Hardening & Security
- **ACP NDJSON Framing Resilience (`src/acp-client.ts`)**: Guarded `AcpProcess` stdout frame handling against non-object JSON primitives/arrays (`null`, booleans, numbers, arrays), prevented `id: null` JSON-RPC notifications from triggering spurious `-32601` error replies, added newline-free EOF stdout flushing, and line-buffered multi-chunk `stderr` diagnostics.
- **Loopback `oc` MCP Relay Hardening (`src/mcp-relay.ts`)**: Added constant-time `crypto.timingSafeEqual` Bearer token verification, safe local URL and `decodeURIComponent` validation (`400 Bad Request` instead of `500`), bounded `4 MiB` HTTP request body enforcement (`413 Payload Too Large`), and strict JSON-RPC request object validation (`-32600 Invalid Request`).
- **OpenChamber Extension Service Hardening (`extensions/openchamber-acp-status/service/acp-status.js`)**: Added constant-time Bearer token verification, guarded protocol-relative/malformed request URLs against unhandled promise rejections, validated plain-object `/status` action payloads, and ensured deterministic `413` responses before closing oversized request sockets.
- **Production Fuzzing & Multi-Session Soak Verification (`test/v1-production-readiness.test.ts`)**: Added adversarial 1-byte split multi-byte UTF-8 framing tests, concurrent `AbortSignal` + `dispose()` race tests, HTTP fuzzing across both servers, and a 160-session lifecycle & heap reclamation soak test.
- **Documentation**: Added a comprehensive **Troubleshooting** guide to `README.md`, updated `CONTRIBUTING.md` module architecture and `pacote` zero-prepare invariants, and added `CHANGELOG.md`.

## [0.10.0] - 2026-12-27

- Decomposed `src/session-bridge.ts` into focused deep modules (`src/bridge-policy.ts`, `src/elicitation-bridge.ts`, and `src/catalog-health-store.ts`) with full export compatibility.
- Freed per-session `contextSnapshot` tool-schema and dynamic-resource heap buffers on `evictIdleProc` (retaining `lastRelayedToolCount` and persisted `acpSessionId`) and added `O(1)` cold-session map pruning (`maxColdSessions: 128`).

## [0.9.0] - 2026-12-26

- Fixed `opencode plugin add github:Cachey4467/openchamber-antigravity-acp` cold installs in single-file compiled OpenCode binaries by removing `pacote` prepare-trigger scripts from `package.json`.
- Added root `"openchamber"` extension manifest for 1-click **Install from Git URL** in OpenChamber and zero-dependency `openchamber-antigravity-acp` CLI (`doctor`, `setup`, pure-Node PKZIP `pack-extension`).

## [0.8.0] - 2026-12-26

- Added zero-PII end-to-end diagnostics (`/agy-doctor`, `getDiagnostics` RPC, Desktop Command Palette action, and OpenChamber Work Status `Doctor` control).
- Synced fallback catalog with `agy 1.6.4` (8 model families, 23 variant targets, native per-family default reasoning variants, and multimodal `["text", "image", "audio"]` input capabilities).

## [0.7.0] - 2026-12-26

- Added post-builtin `model.transform` hook restoring `antigravity-acp/*` models to `1,048,576` context tokens (preventing premature 216k compaction on Claude models) plus dynamic `usage_update.size` tracking.
- Added transparent multi-process shared conversation lock recovery (`promptWithLockRecovery`), activity-aware 5m prompt inactivity watchdog, and Windows `AGY_CLI_DISABLE_AUTO_UPDATE=true` background spawn hardening.

## [0.6.0] - 2026-12-26

- Added zero-dependency OpenChamber `v2.8.0+` companion extension (`extensions/openchamber-acp-status/`) contributing vector `providerLogos`, native `quota` Usage provider, live Work Status quota bars, and optional remote/local OpenCode RPC session controls.

## [0.5.1] - 2026-12-26

- Migrated `./gui-experimental` to OpenCode `2.6.7+` native Psychoscript source plugin (`gui/plugin.toml` + `gui/init.ts`) with live quota bars and single-source `src/version.ts`.

## [0.4.0] - 2026-12-26

- Added universal server-side zero-token `/agy-*` slash commands, `getUsage` quota RPC (`agy usage --json`), streamed prose 429 false-abort protection (`extractStreamedApiErrorBanner`), and fault-isolated event subscriptions.

## [0.3.2] - 2026-12-26

- Initial open-source MIT release of `openchamber-antigravity-acp` across Linux, macOS, and Windows.
