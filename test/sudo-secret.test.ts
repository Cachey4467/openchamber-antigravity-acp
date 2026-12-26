import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import type { AcpPermissionOutcome, AcpProcessOptions } from "../src/acp-client.js"
import {
  SessionBridgeManager,
  resetSharedCatalogForTests,
} from "../src/session-bridge.js"
import {
  SUDO_SECRET_ENV,
  buildSudoSecretRunInput,
  parseSudoSecretCommand,
} from "../src/sudo-secret.js"

function makeMockCtx(opts?: {
  sessionInfo?: Record<string, any>
  onPermissionAssert?: (input: any) => Promise<void> | void
}) {
  const store = new Map<string, unknown>()
  const assertedPermissions: any[] = []
  return {
    store,
    assertedPermissions,
    ctx: {
      location: { directory: "/tmp/opencode/agy_sudo_secret_test" },
      storage: {
        get: (k: string) => Effect.succeed(store.get(k)),
        set: (k: string, v: unknown) => Effect.sync(() => void store.set(k, v)),
        remove: (k: string) => Effect.sync(() => void store.delete(k)),
      },
      session: {
        get: ({ sessionID }: { sessionID: string }) =>
          Effect.succeed(
            opts?.sessionInfo?.[sessionID] ?? {
              id: sessionID,
              location: { directory: "/tmp/opencode/agy_sudo_secret_test" },
            },
          ),
        update: () => Effect.void,
      },
      permission: {
        assert: (input: any) =>
          Effect.tryPromise({
            try: async () => {
              assertedPermissions.push(input)
              await opts?.onPermissionAssert?.(input)
            },
            catch: (err) => err as any,
          }),
      },
    } as any,
  }
}

async function readAllParts(stream: ReadableStream<any>): Promise<any[]> {
  const reader = stream.getReader()
  const parts: any[] = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  return parts
}

const OPENCHAMBER_SECRET_CATALOG = {
  openchamber_secret: {
    description: "Ask the user for secrets on a private card",
    input: {
      type: "object",
      properties: {
        action: { type: "string" },
        parameters: { type: "object" },
      },
      required: ["action"],
    },
  },
}

describe("sudo command lexer & secret.run builder", () => {
  test("builds canonical openchamber_secret payload for interactive sudo commands", () => {
    const req = buildSudoSecretRunInput({ CommandLine: "sudo apt-get install -y bluez" })
    expect(req).toBeDefined()
    expect(req?.action).toBe("secret.run")
    expect(req?.parameters.program).toBe("bash")
    expect(req?.parameters.args[0]).toBe("-c")
    expect(req?.parameters.args[2]).toBe("openchamber-sudo")
    expect(req?.parameters.args[3]).toBe("sudo apt-get install -y bluez")
    expect(req?.parameters.inputs).toEqual([
      { env: SUDO_SECRET_ENV, label: "Linux sudo 密码" },
    ])
  })

  test("recognizes compound, piped, env-prefixed, wrapped, absolute-path, and command-substituted sudo", () => {
    expect(buildSudoSecretRunInput('{"command":"sudo systemctl restart bluealsa"}')?.parameters.args[3]).toBe(
      "sudo systemctl restart bluealsa",
    )
    expect(
      buildSudoSecretRunInput({
        CommandLine: "DEBIAN_FRONTEND=noninteractive env FOO=1 sudo -E apt-get install -y jq",
      }),
    ).toBeDefined()
    expect(
      buildSudoSecretRunInput({
        CommandLine: "cd /etc && printf '127.0.0.1 test\\n' | sudo tee -a /etc/hosts >/dev/null",
      }),
    ).toBeDefined()
    expect(buildSudoSecretRunInput({ CommandLine: "timeout -k 5 30 sudo systemctl reload nginx" })).toBeDefined()
    expect(buildSudoSecretRunInput({ CommandLine: "sudo -l" })).toBeDefined()
    expect(buildSudoSecretRunInput({ CommandLine: "sudo -v" })).toBeDefined()
    expect(buildSudoSecretRunInput({ CommandLine: "sudo -k whoami" })).toBeDefined()
    expect(buildSudoSecretRunInput({ CommandLine: "OUT=$(sudo cat /etc/shadow)" })).toBeDefined()
    expect(buildSudoSecretRunInput({ CommandLine: 'echo "root=$(sudo id -u)"' })).toBeDefined()
    expect(buildSudoSecretRunInput({ CommandLine: 'echo "`sudo id -u`"' })).toBeDefined()

    const abs = parseSudoSecretCommand({ CommandLine: "/usr/bin/sudo systemctl status ssh" })
    expect(abs?.command).toBe("/usr/bin/sudo systemctl status ssh")
    expect(abs?.request.parameters.args[3]).toBe("sudo systemctl status ssh")
  })

  test("ignores non-interactive sudo flags, lookups, quoted strings, and non-sudo commands", () => {
    expect(buildSudoSecretRunInput({ command: "sudo" })).toBeUndefined()
    expect(buildSudoSecretRunInput({ command: "sudo -n true" })).toBeUndefined()
    expect(buildSudoSecretRunInput({ command: "sudo -En systemctl status ssh" })).toBeUndefined()
    expect(buildSudoSecretRunInput({ command: "sudo -u postgres --non-interactive psql -c 'select 1'" })).toBeUndefined()
    expect(buildSudoSecretRunInput({ command: "sudo -V" })).toBeUndefined()
    expect(buildSudoSecretRunInput({ command: "sudo --help" })).toBeUndefined()
    expect(buildSudoSecretRunInput({ command: "sudo -k" })).toBeUndefined()
    expect(buildSudoSecretRunInput({ command: "sudo -K" })).toBeUndefined()
    expect(buildSudoSecretRunInput({ command: "echo sudo apt-get install" })).toBeUndefined()
    expect(buildSudoSecretRunInput({ command: 'grep -rn "sudo" src/' })).toBeUndefined()
    expect(buildSudoSecretRunInput({ command: 'git commit -m "fix sudo; sudo -A wrapper"' })).toBeUndefined()
    expect(buildSudoSecretRunInput({ command: "echo '$(sudo id)'" })).toBeUndefined()
    expect(buildSudoSecretRunInput({ command: 'echo "\\$(sudo id)"' })).toBeUndefined()
    expect(buildSudoSecretRunInput({ command: "command -v sudo" })).toBeUndefined()
    expect(buildSudoSecretRunInput({ command: "which sudo" })).toBeUndefined()
  })

  test.skipIf(process.platform === "win32")(
    "executes generated SUDO_ASKPASS wrapper once with zero password env leak and intact stdin",
    () => {
    const scratchRoot = "/tmp/opencode/agy_sudo_secret_test/unit_runner"
    fs.mkdirSync(scratchRoot, { recursive: true })
    const fakeBinDir = path.join(scratchRoot, "bin")
    fs.mkdirSync(fakeBinDir, { recursive: true })
    const fakeSudoPath = path.join(fakeBinDir, "sudo")
    const logPath = path.join(scratchRoot, "exec.log")
    const teeFile = path.join(scratchRoot, "piped.txt")

    fs.writeFileSync(
      fakeSudoPath,
      [
        "#!/usr/bin/env python3",
        "import os, sys, subprocess",
        "args = sys.argv[1:]",
        "askpass = False",
        "while args and args[0].startswith('-'):",
        "    a = args.pop(0)",
        "    if a == '--': break",
        "    if a == '-A': askpass = True",
        "    elif a in ('-u', '-p', '-g', '-C'): args.pop(0)",
        "mode = os.environ.get('FAKE_SUDO_MODE', 'need_pw')",
        "pw = None",
        "if mode == 'need_pw':",
        "    assert askpass and os.environ.get('SUDO_ASKPASS'), 'missing -A / SUDO_ASKPASS'",
        "    pw = subprocess.check_output([os.environ['SUDO_ASKPASS'], 'Password:'], close_fds=True).decode().rstrip('\\n')",
        "    assert pw == os.environ['EXPECTED_PW'], f'wrong pw: {pw!r}'",
        "with open(os.environ['FAKE_SUDO_LOG'], 'a') as f:",
        "    f.write(f\"CALL leak={'SUDO_PASSWORD' in os.environ} cmd={args[0]}\\n\")",
        "env = dict(os.environ)",
        "env.pop('SUDO_ASKPASS', None)",
        "sys.exit(subprocess.run(args, env=env).returncode)",
      ].join("\n"),
      { mode: 0o755 },
    )

    const trickyPassword = "S3cr3t!'\"$100 \\ `id`"
    const req = buildSudoSecretRunInput({
      CommandLine: `printf 'clean-stdin-line\\n' | sudo tee ${teeFile} >/dev/null && sudo -E python3 -c "import os; assert 'SUDO_PASSWORD' not in os.environ; print('ENV_CLEAN')"`,
    })!

    for (const mode of ["need_pw", "cached"] as const) {
      if (fs.existsSync(logPath)) fs.unlinkSync(logPath)
      if (fs.existsSync(teeFile)) fs.unlinkSync(teeFile)

      const proc = spawnSync(req.parameters.program, [...req.parameters.args], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${fakeBinDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          [SUDO_SECRET_ENV]: trickyPassword,
          EXPECTED_PW: trickyPassword,
          FAKE_SUDO_LOG: logPath,
          FAKE_SUDO_MODE: mode,
        },
      })

      expect(proc.status).toBe(0)
      expect(proc.stdout.trim()).toBe("ENV_CLEAN")
      expect(fs.readFileSync(teeFile, "utf8")).toBe("clean-stdin-line\n")
      const logLines = fs.readFileSync(logPath, "utf8").trim().split("\n")
      expect(logLines).toEqual(["CALL leak=False cmd=tee", "CALL leak=False cmd=python3"])
    }
    },
  )
})

describe("ACP sudo -> openchamber_secret bridge round-trip", () => {
  afterEach(() => resetSharedCatalogForTests())

  test("intercepts native sudo permission, blocks native execution, runs openchamber_secret once, and delivers real output back to AGY", async () => {
    const { ctx } = makeMockCtx()
    let nativeSudoExecuted = 0
    const receivedPrompts: any[][] = []
    let permissionOutcome: AcpPermissionOutcome | undefined
    let resolveCancelledPrimary: ((res: any) => void) | undefined

    const bridge = new SessionBridgeManager(ctx, "/tmp/opencode/agy_sudo_secret_test", undefined, {
      platform: "linux",
      createProc: (opts: AcpProcessOptions) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-sudo-ok" }),
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          prompt: async (sid: string, blocks: any[]) => {
            receivedPrompts.push(blocks)
            if (receivedPrompts.length === 1) {
              opts.onUpdate?.(sid, {
                sessionUpdate: "tool_call",
                toolCallId: "native_sudo_1",
                name: "run_command",
                kind: "execute",
                status: "in_progress",
                rawInput: {
                  CommandLine: "sudo systemctl is-active bluetooth",
                  BypassSandbox: true,
                },
              })
              permissionOutcome = await opts.onPermissionRequest!({
                sessionId: sid,
                toolCall: {
                  toolCallId: "native_sudo_1",
                  name: "run_command",
                  kind: "execute",
                  rawInput: {
                    CommandLine: "sudo systemctl is-active bluetooth",
                    BypassSandbox: true,
                  },
                },
                options: [
                  { optionId: "allow_once", kind: "allow_once" },
                  { optionId: "reject_once", kind: "reject_once" },
                ],
              })
              if (permissionOutcome.outcome === "selected" && permissionOutcome.optionId === "allow_once") {
                nativeSudoExecuted++
              }
              return await new Promise((resolve) => {
                resolveCancelledPrimary = resolve
              })
            }

            // Prompt #2: AGY receives the openchamber_secret output on the SAME acpSessionId!
            opts.onUpdate?.(sid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Bluetooth 服务当前状态为 active。" },
            })
            return { stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 25 } }
          },
          notifyCancel: () => {
            resolveCancelledPrimary?.({ stopReason: "cancelled" })
          },
          cancel: async () => {
            resolveCancelledPrimary?.({ stopReason: "cancelled" })
            return true
          },
          closeSession: async () => {},
          dispose: async () => {},
        }) as any,
    })

    try {
      const sid = "ses-sudo-roundtrip"
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: OPENCHAMBER_SECRET_CATALOG,
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")

      // Step 1: emits ONLY openchamber_secret tool-call (no duplicate acp_run_command card)
      const step1 = await lm.doStream({
        headers: { "x-opencode-session-id": sid },
        prompt: [{ role: "user", content: [{ type: "text", text: "检查 bluetooth 服务状态" }] }],
      } as any)
      const parts1 = await readAllParts(step1.stream)

      const calls1 = parts1.filter((p) => p.type === "tool-call")
      expect(calls1).toHaveLength(1)
      expect(calls1[0].toolName).toBe("openchamber_secret")
      expect(calls1[0].providerExecuted).toBe(false)
      expect(parts1.some((p) => p.toolName === "acp_run_command")).toBe(false)
      expect(parts1.at(-1)?.finishReason?.unified).toBe("tool-calls")
      // While waiting for user password on the card, permission has NOT resolved yet and native sudo ran 0 times!
      expect(permissionOutcome).toBeUndefined()
      expect(nativeSudoExecuted).toBe(0)

      const secretInput = JSON.parse(calls1[0].input)
      expect(secretInput.action).toBe("secret.run")
      expect(secretInput.parameters.args[3]).toBe("sudo systemctl is-active bluetooth")

      // Step 2: OpenChamber ran secret.run once and returns its scrubbed output
      const secretOutputJson = JSON.stringify({
        schemaVersion: 1,
        ok: true,
        action: "secret.run",
        data: {
          exitCode: 0,
          stdout: "active\n",
          stderr: "",
          remembered: [SUDO_SECRET_ENV],
        },
      })
      const step2 = await lm.doStream({
        headers: { "x-opencode-session-id": sid },
        prompt: [
          { role: "user", content: [{ type: "text", text: "检查 bluetooth 服务状态" }] },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: calls1[0].toolCallId,
                toolName: "openchamber_secret",
                output: { type: "text", value: secretOutputJson },
              },
            ],
          },
        ],
      } as any)
      const parts2 = await readAllParts(step2.stream)

      expect(nativeSudoExecuted).toBe(0)
      expect(permissionOutcome).toEqual({ outcome: "cancelled" })
      expect(receivedPrompts).toHaveLength(2)
      expect(receivedPrompts[1][0].text).toContain("executed the intercepted sudo command `sudo systemctl is-active bluetooth`")
      expect(receivedPrompts[1][0].text).toContain('"stdout":"active\\n"')

      const replyText = parts2
        .filter((p) => p.type === "text-delta")
        .map((p) => p.delta)
        .join("")
      expect(replyText).toBe("Bluetooth 服务当前状态为 active。")
      expect(parts2.at(-1)?.finishReason?.unified).toBe("stop")
    } finally {
      await bridge.disposeAll()
    }
  })

  test("declining the secret card executes zero commands and informs AGY that the user declined", async () => {
    const { ctx } = makeMockCtx()
    let nativeSudoExecuted = 0
    const receivedPrompts: any[][] = []
    let rejectCancelledPrimary: ((err: Error) => void) | undefined

    const bridge = new SessionBridgeManager(ctx, "/tmp/opencode/agy_sudo_secret_test", undefined, {
      platform: "linux",
      createProc: (opts: AcpProcessOptions) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-sudo-declined" }),
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          prompt: async (sid: string, blocks: any[]) => {
            receivedPrompts.push(blocks)
            if (receivedPrompts.length === 1) {
              const out = await opts.onPermissionRequest!({
                sessionId: sid,
                toolCall: {
                  toolCallId: "native_sudo_decline",
                  name: "run_command",
                  kind: "execute",
                  rawInput: { CommandLine: "sudo rm -rf /tmp/opencode/agy_sudo_secret_test/nope" },
                },
                options: [{ optionId: "allow_once", kind: "allow_once" }],
              })
              if (out.outcome === "selected") nativeSudoExecuted++
              // Also verify primaryPrompt rejecting on cancel (instead of resolving) is handled cleanly!
              return await new Promise((_resolve, reject) => {
                rejectCancelledPrimary = reject
              })
            }

            opts.onUpdate?.(sid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "你已取消密码授权，未执行该命令。" },
            })
            return { stopReason: "end_turn" }
          },
          notifyCancel: () => {
            rejectCancelledPrimary?.(new Error("Request cancelled"))
          },
          cancel: async () => true,
          closeSession: async () => {},
          dispose: async () => {},
        }) as any,
    })

    try {
      const sid = "ses-sudo-declined"
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: OPENCHAMBER_SECRET_CATALOG,
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")

      const step1 = await lm.doStream({
        headers: { "x-opencode-session-id": sid },
        prompt: [{ role: "user", content: [{ type: "text", text: "清理目录" }] }],
      } as any)
      const parts1 = await readAllParts(step1.stream)
      const callId = parts1.find((p) => p.type === "tool-call").toolCallId

      const declinedPayload = JSON.stringify({
        schemaVersion: 1,
        ok: true,
        action: "secret.run",
        data: { status: "declined" },
      })
      const step2 = await lm.doStream({
        headers: { "x-opencode-session-id": sid },
        prompt: [
          { role: "user", content: [{ type: "text", text: "清理目录" }] },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: callId,
                toolName: "openchamber_secret",
                output: { type: "text", value: declinedPayload },
              },
            ],
          },
        ],
      } as any)
      const parts2 = await readAllParts(step2.stream)

      expect(nativeSudoExecuted).toBe(0)
      expect(parts2.some((p) => p.type === "error")).toBe(false)
      expect(receivedPrompts).toHaveLength(2)
      expect(receivedPrompts[1][0].text).toContain("did NOT execute the intercepted sudo command")
      expect(
        parts2
          .filter((p) => p.type === "text-delta")
          .map((p) => p.delta)
          .join(""),
      ).toBe("你已取消密码授权，未执行该命令。")
    } finally {
      await bridge.disposeAll()
    }
  })

  test("sandboxed first attempt failing without permission emits native failure, then BypassSandbox retry redirects to secret card", async () => {
    const { ctx } = makeMockCtx()
    let resolvePrimary: ((res: any) => void) | undefined
    let promptCount = 0

    const bridge = new SessionBridgeManager(ctx, "/tmp/opencode/agy_sudo_secret_test", undefined, {
      platform: "linux",
      createProc: (opts: AcpProcessOptions) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-sandbox-then-bypass" }),
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          prompt: async (sid: string) => {
            promptCount++
            if (promptCount === 1) {
              // Attempt 1: sandboxed sudo fails immediately without permission request
              opts.onUpdate?.(sid, {
                sessionUpdate: "tool_call",
                toolCallId: "sandbox_sudo_1",
                name: "run_command",
                kind: "execute",
                status: "in_progress",
                rawInput: { CommandLine: "sudo id -u", BypassSandbox: false },
              })
              opts.onUpdate?.(sid, {
                sessionUpdate: "tool_call_update",
                toolCallId: "sandbox_sudo_1",
                status: "failed",
                rawOutput: 'sudo: The "no new privileges" flag is set',
              })

              // Attempt 2: AGY retries with BypassSandbox: true -> triggers permission request
              opts.onUpdate?.(sid, {
                sessionUpdate: "tool_call",
                toolCallId: "bypass_sudo_2",
                name: "run_command",
                kind: "execute",
                status: "in_progress",
                rawInput: { CommandLine: "sudo id -u", BypassSandbox: true },
              })
              await opts.onPermissionRequest!({
                sessionId: sid,
                toolCall: {
                  toolCallId: "bypass_sudo_2",
                  name: "run_command",
                  kind: "execute",
                  rawInput: { CommandLine: "sudo id -u", BypassSandbox: true },
                },
                options: [{ optionId: "allow_once", kind: "allow_once" }],
              })
              return await new Promise((resolve) => {
                resolvePrimary = resolve
              })
            }

            opts.onUpdate?.(sid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "uid=0" },
            })
            return { stopReason: "end_turn" }
          },
          notifyCancel: () => resolvePrimary?.({ stopReason: "cancelled" }),
          cancel: async () => true,
          closeSession: async () => {},
          dispose: async () => {},
        }) as any,
    })

    try {
      const sid = "ses-sandbox-retry"
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: OPENCHAMBER_SECRET_CATALOG,
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const step1 = await lm.doStream({
        headers: { "x-opencode-session-id": sid },
        prompt: [{ role: "user", content: [{ type: "text", text: "run sudo id -u" }] }],
      } as any)
      const parts1 = await readAllParts(step1.stream)

      // Attempt 1 failed in sandbox -> emitted native acp_run_command + error result;
      // Attempt 2 redirected -> emitted openchamber_secret tool-call (no duplicate acp_run_command for bypass_sudo_2)
      const toolCalls1 = parts1.filter((p) => p.type === "tool-call")
      expect(toolCalls1.map((c) => [c.toolCallId, c.toolName])).toEqual([
        ["sandbox_sudo_1", "acp_run_command"],
        [expect.stringMatching(/^acp_sudo_secret_/), "openchamber_secret"],
      ])
      const toolResults1 = parts1.filter((p) => p.type === "tool-result")
      expect(toolResults1).toHaveLength(1)
      expect(toolResults1[0].toolCallId).toBe("sandbox_sudo_1")
      expect(toolResults1[0].isError).toBe(true)

      const secretCall = toolCalls1[1]
      const step2 = await lm.doStream({
        headers: { "x-opencode-session-id": sid },
        prompt: [
          { role: "user", content: [{ type: "text", text: "run sudo id -u" }] },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: secretCall.toolCallId,
                toolName: "openchamber_secret",
                output: { type: "text", value: '{"ok":true,"data":{"exitCode":0,"stdout":"0\\n"}}' },
              },
            ],
          },
        ],
      } as any)
      const parts2 = await readAllParts(step2.stream)
      expect(
        parts2
          .filter((p) => p.type === "text-delta")
          .map((p) => p.delta)
          .join(""),
      ).toBe("uid=0")
    } finally {
      await bridge.disposeAll()
    }
  })

  test("does NOT redirect sudo in plan/read-only agent mode and advertises openchamber_secret in MCP instructions only when present", async () => {
    const { ctx, assertedPermissions } = makeMockCtx({
      onPermissionAssert: async () => {
        throw new Error("Denied in plan mode")
      },
    })
    let relayUrl = ""
    let relayAuth = ""
    let planPermOutcome: AcpPermissionOutcome | undefined

    const bridge = new SessionBridgeManager(ctx, "/tmp/opencode/agy_sudo_secret_test", undefined, {
      platform: "linux",
      createProc: (opts: AcpProcessOptions) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async ({ mcpServers }: any) => {
            relayUrl = mcpServers[0]?.url ?? ""
            relayAuth = mcpServers[0]?.headers?.[0]?.value ?? ""
            return { sessionId: "acp-plan-guard" }
          },
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          prompt: async (sid: string) => {
            planPermOutcome = await opts.onPermissionRequest!({
              sessionId: sid,
              toolCall: {
                toolCallId: "plan_sudo_1",
                name: "run_command",
                kind: "execute",
                rawInput: { CommandLine: "sudo apt-get update" },
              },
              options: [
                { optionId: "allow_once", kind: "allow_once" },
                { optionId: "reject_once", kind: "reject_once" },
              ],
            })
            return { stopReason: "end_turn" }
          },
          notifyCancel: () => {},
          cancel: async () => true,
          closeSession: async () => {},
          dispose: async () => {},
        }) as any,
    })

    try {
      const sid = "ses-plan-guard"
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "plan",
        tools: OPENCHAMBER_SECRET_CATALOG,
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const res = await lm.doStream({
        headers: { "x-opencode-session-id": sid, "x-opencode-agent": "plan" },
        prompt: [{ role: "user", content: [{ type: "text", text: "plan update" }] }],
      } as any)
      const parts = await readAllParts(res.stream)

      // Must NOT emit openchamber_secret in plan mode; falls through to permission.assert -> reject_once
      expect(parts.filter((p) => p.type === "tool-call")).toEqual([])
      expect(assertedPermissions).toHaveLength(1)
      expect(planPermOutcome).toEqual({ outcome: "selected", optionId: "reject_once" })

      // Verify MCP initialize instructions mention openchamber_secret & SUDO_PASSWORD when present
      const initWithSecret = await fetch(relayUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: relayAuth },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      }).then((r) => r.json())
      expect(initWithSecret.result.instructions).toContain("openchamber_secret")
      expect(initWithSecret.result.instructions).toContain(SUDO_SECRET_ENV)

      // And omit openchamber_secret guidance when the session does not expose openchamber_secret
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "js", input: {} } },
      })
      const initWithoutSecret = await fetch(relayUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: relayAuth },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize", params: {} }),
      }).then((r) => r.json())
      expect(initWithoutSecret.result.instructions).not.toContain("openchamber_secret")
    } finally {
      await bridge.disposeAll()
    }
  })

  test("user interrupt while secret card is open cancels ACP session and fires zero follow-up prompts", async () => {
    const { ctx } = makeMockCtx()
    let promptCalls = 0
    let cancelCalls = 0
    let resolvePermDone!: () => void
    const permDone = new Promise<void>((r) => {
      resolvePermDone = r
    })

    const bridge = new SessionBridgeManager(ctx, "/tmp/opencode/agy_sudo_secret_test", undefined, {
      platform: "linux",
      createProc: (opts: AcpProcessOptions) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-sudo-interrupt" }),
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          prompt: async (sid: string) => {
            promptCalls++
            await opts.onPermissionRequest!({
              sessionId: sid,
              toolCall: {
                toolCallId: "sudo_int_1",
                name: "run_command",
                kind: "execute",
                rawInput: { CommandLine: "sudo systemctl restart ssh", BypassSandbox: true },
              },
              options: [{ optionId: "allow_once", kind: "allow_once" }],
            })
            resolvePermDone()
            return { stopReason: "cancelled" }
          },
          notifyCancel: () => {
            cancelCalls++
          },
          cancel: async () => {
            cancelCalls++
            return true
          },
          closeSession: async () => {},
          dispose: async () => {},
        }) as any,
    })

    try {
      const sid = "ses-sudo-interrupt"
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: OPENCHAMBER_SECRET_CATALOG,
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const step1 = await lm.doStream({
        headers: { "x-opencode-session-id": sid },
        prompt: [{ role: "user", content: [{ type: "text", text: "restart ssh" }] }],
      } as any)
      await readAllParts(step1.stream)

      await bridge.handleInterrupt(sid, "Interrupted by user")
      await permDone
      await new Promise((r) => setTimeout(r, 25))

      expect(cancelCalls).toBeGreaterThanOrEqual(1)
      expect(promptCalls).toBe(1)
    } finally {
      await bridge.disposeAll()
    }
  })

  test("promoted user steer during secret card wait merges cleanly into the sequential follow-up prompt", async () => {
    const { ctx } = makeMockCtx()
    const receivedPrompts: any[][] = []
    let resolvePrimary: ((res: any) => void) | undefined

    const bridge = new SessionBridgeManager(ctx, "/tmp/opencode/agy_sudo_secret_test", undefined, {
      platform: "linux",
      createProc: (opts: AcpProcessOptions) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-sudo-promoted-steer" }),
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          prompt: async (sid: string, blocks: any[]) => {
            receivedPrompts.push(blocks)
            if (receivedPrompts.length === 1) {
              await opts.onPermissionRequest!({
                sessionId: sid,
                toolCall: {
                  toolCallId: "sudo_steer_1",
                  name: "run_command",
                  kind: "execute",
                  rawInput: { CommandLine: "sudo apt-get update", BypassSandbox: true },
                },
                options: [{ optionId: "allow_once", kind: "allow_once" }],
              })
              return await new Promise((resolve) => {
                resolvePrimary = resolve
              })
            }
            opts.onUpdate?.(sid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Updated and noted your extra note." },
            })
            return { stopReason: "end_turn" }
          },
          notifyCancel: () => resolvePrimary?.({ stopReason: "cancelled" }),
          cancel: async () => true,
          closeSession: async () => {},
          dispose: async () => {},
        }) as any,
    })

    try {
      const sid = "ses-sudo-promoted-steer"
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: OPENCHAMBER_SECRET_CATALOG,
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const step1 = await lm.doStream({
        headers: { "x-opencode-session-id": sid },
        prompt: [{ role: "user", content: [{ type: "text", text: "update apt" }] }],
      } as any)
      const parts1 = await readAllParts(step1.stream)
      const callId = parts1.find((p) => p.type === "tool-call").toolCallId

      const step2 = await lm.doStream({
        headers: { "x-opencode-session-id": sid },
        prompt: [
          { role: "user", content: [{ type: "text", text: "update apt" }] },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: callId,
                toolName: "openchamber_secret",
                output: { type: "text", value: '{"ok":true,"data":{"exitCode":0,"stdout":"Hit:1"}}' },
              },
            ],
          },
          { role: "user", content: [{ type: "text", text: "顺便只检查不要升级内核" }] },
        ],
      } as any)
      const parts2 = await readAllParts(step2.stream)

      // No concurrent 3rd prompt: promoted steer merged straight into Prompt #2!
      expect(receivedPrompts).toHaveLength(2)
      expect(receivedPrompts[1]).toHaveLength(2)
      expect(receivedPrompts[1][0].text).toContain("sudo apt-get update")
      expect(receivedPrompts[1][1].text).toBe("顺便只检查不要升级内核")
      expect(
        parts2
          .filter((p) => p.type === "text-delta")
          .map((p) => p.delta)
          .join(""),
      ).toBe("Updated and noted your extra note.")
    } finally {
      await bridge.disposeAll()
    }
  })

  test("auto mode puts agy acp into accept-edits on the wire when openchamber_secret is present so read-only sudo commands still trigger permission interception while normal shell commands auto-approve locally", async () => {
    const { ctx, assertedPermissions } = makeMockCtx()
    const appliedWireModes: string[] = []
    let normalCmdOutcome: AcpPermissionOutcome | undefined

    const bridge = new SessionBridgeManager(ctx, "/tmp/opencode/agy_sudo_secret_test", undefined, {
      platform: "linux",
      createProc: (opts: AcpProcessOptions) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-wire-mode" }),
          setModel: async () => {},
          setMode: async (_sid: string, modeId: string) => {
            appliedWireModes.push(modeId)
          },
          setConfigOption: async () => {},
          prompt: async (sid: string) => {
            normalCmdOutcome = await opts.onPermissionRequest!({
              sessionId: sid,
              toolCall: {
                toolCallId: "normal_ls_1",
                name: "run_command",
                kind: "execute",
                rawInput: { CommandLine: "ls -la /tmp" },
              },
              options: [
                { optionId: "allow_once", kind: "allow_once" },
                { optionId: "reject_once", kind: "reject_once" },
              ],
            })
            return { stopReason: "end_turn" }
          },
          notifyCancel: () => {},
          cancel: async () => true,
          closeSession: async () => {},
          dispose: async () => {},
        }) as any,
    })

    try {
      const sid = "ses-wire-mode"
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: OPENCHAMBER_SECRET_CATALOG,
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const res = await lm.doStream({
        headers: { "x-opencode-session-id": sid },
        prompt: [{ role: "user", content: [{ type: "text", text: "ls" }] }],
      } as any)
      await readAllParts(res.stream)

      // Public state remains "auto", wire mode sent to agy acp is "accept-edits",
      // and non-sudo commands still auto-approve locally without hitting permission.assert
      expect(bridge.getState(sid).mode).toBe("auto")
      expect(appliedWireModes).toEqual(["accept-edits"])
      expect(normalCmdOutcome).toEqual({ outcome: "selected", optionId: "allow_once" })
      expect(assertedPermissions).toEqual([])
    } finally {
      await bridge.disposeAll()
    }
  })
})
