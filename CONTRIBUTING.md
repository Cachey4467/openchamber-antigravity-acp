# Contributing to `openchamber-antigravity-acp`

## Development Setup

1. Clone the repository and install dependencies with [Bun](https://bun.sh):

   ```bash
   git clone https://github.com/Cachey4467/openchamber-antigravity-acp.git
   cd openchamber-antigravity-acp
   bun install
   ```

2. Run typecheck, unit/integration tests, and the GUI bundle build:

   ```bash
   bun run typecheck
   bun test
   bun run build
   ```

3. Test locally in OpenCode v2 by copying `src/`, `dist/`, and `package.json` (with `node_modules` linked or installed) into `~/.config/opencode/plugins/openchamber-antigravity-acp` (note: OpenCode skips symlinked top-level plugin folders during directory auto-discovery, or reference the directory explicitly in `opencode.json` `"plugins"`), then restart the OpenCode service:

   ```bash
   opencode service restart
   ```

## Core Architecture & Safety Invariants

Pull requests must preserve these invariants:

- **Official ACP protocol only:** Never extract OAuth tokens from Antigravity storage, never spoof client headers, and never call private Cloud Code HTTP endpoints directly.
- **Thin ACP boundary:** Outer OpenCode/OpenChamber `input.system` prompts must never be injected into `agy acp`, and internal control lines (`tools.opencode.*`, `session_move`) must remain stripped from MCP instructions, tool descriptions, and resources.
- **Host-adaptive neutrality:** OpenChamber-specific guidance (`openchamber_render`, `wait.start`, `openchamber_secret`, `oc://session/openchamber/*`) must activate only when OpenChamber tools or resources are actually present in the session, keeping pure OpenCode TUI/Desktop installs clean.
- **Cross-platform compatibility:** Guard POSIX-only helpers (such as `SUDO_ASKPASS` redirection) on `win32`, keep `windowsHide: true` on child spawns, and verify tests remain green across Linux, macOS, and Windows.
- **Fail-fast on upstream quota/auth errors:** Never add automatic retry loops on `429`, `403`, `RESOURCE_EXHAUSTED`, or `PERMISSION_DENIED` responses.
- **Zero leaked child processes:** Every spawned `AcpProcess` (including model discovery, warm spares, and auxiliary compaction workers) must remain registered with the parent-exit reaper and disposable via `disposeAll()`.

## Submitting Changes

1. Fork the repository and create a topic branch (`git checkout -b fix/my-change`).
2. Add regression tests in `test/` covering the behavior across relevant host/OS scenarios.
3. Verify `bun run typecheck`, `bun test`, and `bun run build` all pass.
4. Open a pull request describing the root cause, the design choice, and how it was verified.
