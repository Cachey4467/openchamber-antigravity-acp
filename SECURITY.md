# Security Policy

## Architecture Threat Model

`openchamber-antigravity-acp` runs inside the OpenCode v2 server process on the host where `agy` is installed:

- **Official stdio child process:** Spawns Google's official `agy acp --stdio --process-per-session` binary as the current OS user, scrubbing ambient `GEMINI_API_KEY` / `GOOGLE_API_KEY` / `GOOGLE_APPLICATION_CREDENTIALS` when using `oauth-personal` or `oauth-business`, and rejecting embedded `\r`, `\n`, or `\0` control characters before invoking Windows `.cmd`/`.bat` shims via `cmd.exe /d /s /c`.
- **Authenticated loopback MCP relay & extension service:** Binds ephemeral TCP ports strictly on `127.0.0.1`, authenticated via constant-time (`crypto.timingSafeEqual`) per-process `Authorization: Bearer <token>` verification, strict request-path validation, early `Content-Length` `413` fast-rejection, bounded HTTP request body caps (`4 MiB` on MCP relay, `64 KiB` on OpenChamber status/quota service), and URL credential stripping into Basic Auth headers before outbound RPC `fetch()`.
- **Private `sudo` secret redirection (Linux/macOS + OpenChamber):** When `openchamber_secret` is available on POSIX hosts, interactive `sudo` commands are intercepted before native execution and routed through OpenChamber's private `secret.run` card using a `0700` ephemeral `SUDO_ASKPASS` directory (`/dev/shm` preferred, cleaned unconditionally on `EXIT INT TERM HUP`) while unsetting `SUDO_PASSWORD` from child environments and keeping `stdin` intact.
- **Prompt & resource sanitization:** Strips internal OpenCode control signatures (`tools.opencode.*`, `session_move`) and allowlists only safe session resources before exposing them over MCP.

## Reporting a Vulnerability

If you discover a security vulnerability (such as credential leakage, unintended network binding, command-injection bypass in `sudo` parsing, or cross-session data exposure), do not post exploit details in a public issue. Open a private GitHub Security Advisory (`Security` -> `Advisories` -> `Report a vulnerability`) on `Cachey4467/openchamber-antigravity-acp`.
