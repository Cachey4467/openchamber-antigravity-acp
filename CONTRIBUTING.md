# Contributing to `openchamber-antigravity-acp`

## Development Setup

1. Clone the repository and install dependencies with [Bun](https://bun.sh):

   ```bash
   git clone https://github.com/Cachey4467/openchamber-antigravity-acp.git
   cd openchamber-antigravity-acp
   bun install
   ```

2. Run server and Psychoscript GUI typechecks plus unit/integration tests:

   ```bash
   bun run typecheck
   bun run check:extension
   bun test
   ```

3. Install into OpenCode v2 via `opencode plugin add` (or copy `bin/`, `src/`, `gui/`, `extensions/`, and `package.json` with `node_modules` into `~/.config/opencode/plugins/openchamber-antigravity-acp`; note that OpenCode skips symlinked top-level plugin folders during directory auto-discovery unless referenced explicitly in `opencode.json` `"plugins"`), then restart the OpenCode service:

   ```bash
   opencode service restart
   ```

## Module Layout

- `src/index.ts` & `src/rpc.ts`: OpenCode plugin entry, `/agy-*` server-side slash commands, post-builtin `model.transform` 1M context restoration, fault-isolated event subscriptions, and `AcpRpc` schema.
- `src/session-bridge.ts`: Top-level ACP bridge facade coordinating AI SDK V3 `LanguageModelV3` streaming, mid-turn step-yield steering, revert checkpoint rollback, and cold-session LRU bounding.
- `src/session-lifecycle.ts`: ACP worker session handshake, hot `cwd`/`acpToolsSignature` refresh, `resume -> fork -> new` attachment, shared conversation lock migration (`promptWithLockRecovery`), and serialized full/soft session resets (`AcpSessionLifecycleCoordinator`).
- `src/worker-pool.ts`: Lifecycle pool for `agy acp` worker processes (`AcpWorkerPool`), mode-agnostic `WarmSpare` pre-warming with in-flight `warmSpareLock` handshake reuse (`claimWarmSpare`), tiered idle TTLs (`30m` main / `5m` subagent / `5m` warmed / `2m` spare), 3-tier global LRU eviction, and `contextSnapshot` heap reclamation.
- `src/interaction-controller.ts`: Interactive host/user gate and approval policy controller (`SessionInteractionController`) reconciling session approval/wire modes, restrictive OpenCode/OpenChamber rulesets, POSIX `SUDO_ASKPASS` `openchamber_secret` redirection + sequential follow-up prompt recovery, and `elicitation/create` (`ask_question`) bridging with strict causal post-elicitation steer ordering.
- `src/update-stream-reducer.ts`: ACP `session/update` and turn-stop stream reducer (`AcpUpdateStreamReducer`) translating thought/text/tool/usage notifications into AI SDK V3 parts, disambiguating deferred `sudo`, `ask_question`, and lazy `"oc"` MCP wrapper calls, settling background native tools across OpenCode `tool-calls` step seams, and centralizing global vs per-bucket API error circuit-breaker teardown.
- `src/turn-runtime.ts`: Active turn state container, unified pending `oc` MCP call/deferred tool cleanup (`abortAndClearTurnPendingState`), stream part framing, background native tool settlement, and `SUDO_ASKPASS` follow-up formatting.
- `src/auxiliary-runner.ts`: Isolated runner for auxiliary OpenCode requests (`title`, `compaction`, `generate`) with bounded worker concurrency (`DEFAULT_MAX_CONCURRENT_AUXILIARY = 2`) and throwaway conversation disk cleanup.
- `src/session-persistence.ts`: Storage persistence for ACP session IDs, committed assistant turn counts (post-restart Undo/Revert truncation detection), bounded `session/fork` revert checkpoints, and race-guarded title/subtitle translation state.
- `src/bridge-policy.ts`: Pure policy helpers for native tool shadowing, lazy `oc` MCP wrapper detection, permission mapping, host-adaptive MCP instructions, and Gemini/Claude token usage normalization.
- `src/elicitation-bridge.ts`: Pure ACP `elicitation/create` schema parser and multi-select answer disambiguator for OpenCode's `question` tool.
- `src/catalog-health-store.ts`: Shared model catalog cache, dynamic `usage_update.size` learning, bucketed circuit breakers, and zero-PII `AcpDiagnosticsReport` builder.
- `src/acp-client.ts`, `src/mcp-relay.ts`, `src/history-sanitizer.ts`, `src/sudo-secret.ts`, `src/title-translator.ts`: Official `agy acp --stdio` NDJSON client, authenticated loopback `oc` MCP server, Thin ACP prompt/history sanitizers, POSIX `SUDO_ASKPASS` secret parser, and optional title translator.
- `gui/` & `extensions/openchamber-acp-status/` & `bin/openchamber-antigravity-acp.mjs`: Native OpenCode 2.6.7+ Psychoscript Desktop GUI, zero-dependency OpenChamber Usage & Work Status companion extension, and pre-flight onboarding/packaging CLI.

## Core Architecture & Safety Invariants

Pull requests must preserve these invariants:

- **Official ACP protocol only:** Never extract OAuth tokens from Antigravity storage, never spoof client headers, and never call private Cloud Code HTTP endpoints directly.
- **Thin ACP boundary:** Outer OpenCode/OpenChamber `input.system` prompts must never be injected into `agy acp`, and internal control lines (`tools.opencode.*`, `session_move`) must remain stripped from MCP instructions, tool descriptions, and resources.
- **Host-adaptive neutrality:** OpenChamber-specific guidance (`openchamber_render`, `wait.start`, `openchamber_secret`, `oc://session/openchamber/*`) must activate only when OpenChamber tools or resources are actually present in the session, keeping pure OpenCode TUI/Desktop installs clean.
- **Cross-platform compatibility:** Guard POSIX-only helpers (such as `SUDO_ASKPASS` redirection) on `win32`, keep `windowsHide: true` on child spawns, and verify tests remain green across Linux, macOS, and Windows.
- **Fail-fast on upstream quota/auth errors:** Never add automatic retry loops on `429`, `403`, `RESOURCE_EXHAUSTED`, or `PERMISSION_DENIED` responses.
- **Zero leaked child processes:** Every spawned `AcpProcess` (including model discovery, warm spares, and auxiliary compaction workers) must remain registered with the parent-exit reaper and disposable via `disposeAll()`.
- **`pacote` cold-install compatibility:** Never add `postinstall`, `build`, `preinstall`, `install`, `prepack`, or `prepare` to root `package.json` `"scripts"` (and never add `"workspaces"`). Compiled single-file OpenCode binaries run `pacote` with `process.execPath` set to `opencode` itself, so git-dependency prepare scripts would invoke `opencode` with npm CLI flags and fail `opencode plugin add github:...`.
- **Psychoscript GUI & version parity:** Keep `gui/plugin.toml` compliant with `@opencode/plugin/gui-experimental/plugin.schema.json`, keep both `gui/plugin.toml` and `extensions/openchamber-acp-status/package.json` version-synced with root `package.json`, keep `extensions/openchamber-acp-status` zero-dependency ESM passing `bun run check:extension`, and run all Psychoscript `Server.RpcAsync` calls inside tracked async contexts (`task.spawn` or async handlers).

## Submitting Changes

1. Fork the repository and create a topic branch (`git checkout -b fix/my-change`).
2. Add regression tests in `test/` covering the behavior across relevant host/OS scenarios.
3. Verify `bun run typecheck`, `bun run check:extension`, and `bun test` all pass.
4. Open a pull request describing the root cause, the design choice, and how it was verified.
