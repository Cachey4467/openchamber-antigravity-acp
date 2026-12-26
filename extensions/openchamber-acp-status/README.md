# OpenChamber Companion Extension (`openchamber-acp-status`)

Zero-dependency **OpenChamber `v2.8.0+`** companion extension for [`openchamber-antigravity-acp`](../../README.md).

## What It Adds to OpenChamber

1. **Provider Brand Icon (`contributes.providerLogos`):** Renders a theme-adaptive vector icon for all `antigravity-acp/*` models across the OpenChamber model picker, message headers, session rows, and Usage cards (Web, Desktop, and Mobile).
2. **Native OpenChamber Usage Provider (`provides: ["quota"]`):** Adds **Antigravity ACP** directly to OpenChamber's header quota meter, **Settings -> Usage**, Desktop tray, and Mobile usage view, displaying live **Gemini** and **Claude / GPT** 5-hour and weekly quota windows with reset countdowns via official `agy usage --json` (zero private Cloud Code HTTP calls).
3. **Zero-Iframe Work Status Section (`contributes.statusSection.source`):** Renders live **Antigravity ACP** quota progress bars right inside OpenChamber's **Work Status** drawer.
4. **Remote OpenCode RPC & 1-Click Session Controls (Optional):** Configure your local or remote OpenCode v2 URL (and optional encrypted Basic Auth password) in **Settings -> Extensions -> Antigravity ACP** to:
   - Fetch live Antigravity quota directly from a **remote headless OpenCode server** even when `agy` is not installed on the OpenChamber UI host.
   - Unlock live per-session connection status (`Standby` / `Starting...` / `Connected` / `Running` / `Cooldown`), 1-click **Approval Mode** switching (`Auto` / `Edits` / `Ask` / `Plan`), 1-click **Tool Bridge** toggling (`+ Code Mode` / `Pure ACP`), **Reset** session, **Reload models**, and 1-click **Doctor** health diagnostics directly inside Work Status.

## Installation in OpenChamber

1. Clone [`openchamber-antigravity-acp`](https://github.com/Cachey4467/openchamber-antigravity-acp) (no build step or `npm install` needed inside this extension folder).
2. Open OpenChamber **Settings -> Extensions -> Add folder**.
3. Select the `extensions/openchamber-acp-status` subfolder of the repository.
4. Approve the `service` (`agy`) capability.
5. *(Optional, for remote OpenCode servers or 1-click Work Status session controls)*: Open **Settings -> Extensions -> Antigravity ACP** and enter your OpenCode v2 server URL (for example `http://127.0.0.1:49375` or your remote OpenCode endpoint) and Basic Auth password.
