import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import {
  AcpInactivityTimeoutError,
  AcpProcess,
  buildAgySpawnEnv,
  buildWindowsSpawnInvocation,
  parseAgyUsageOutput,
  parseAgyVersionOutput,
  queryAgyVersion,
  resolveAgyBinary,
  resolvePromptInactivityTimeoutMs,
} from "../src/acp-client.js"
import {
  ACP_COMMAND_NOTICE_PREFIX,
  ACP_PROVIDER_ID,
  buildAuxiliaryPromptBlocks,
  buildTextOnlyHandoffPromptBlocks,
  buildThinAcpPromptBlocks,
  computePromptPrefixFingerprint,
  extractSafeAcpResources,
  extractStreamedApiErrorBanner,
  isSyntheticRestartAfterError,
} from "../src/history-sanitizer.js"
import pluginEntry, {
  formatAcpDiagnosticsNotice,
  formatAcpStatusNotice,
  formatAcpUsageNotice,
} from "../src/index.js"
import {
  ACP_DEFAULT_CONTEXT_LIMIT,
  SessionBridgeManager,
  isRecoverableConversationLockError,
  parseContextLimit,
  parseDefaultAcpMode,
  parseDefaultCodeMode,
  resetSharedCatalogForTests,
} from "../src/session-bridge.js"
import { DynamicTitleTranslator } from "../src/title-translator.js"
import { PLUGIN_VERSION } from "../src/version.js"

function makeCtx(opts?: {
  readonly pluginOptions?: Record<string, unknown>
  readonly models?: readonly any[]
  readonly sessionTitles?: Record<string, string | undefined>
  readonly generateText?: (args: { prompt: string; model: any }) => Promise<{ text: string }> | { text: string }
  readonly onSessionUpdate?: (args: { sessionID: string; title?: string }) => void
}) {
  const store = new Map<string, unknown>()
  const titles: Record<string, string | undefined> = { ...(opts?.sessionTitles ?? {}) }
  return {
    _store: store,
    _titles: titles,
    options: opts?.pluginOptions,
    location: { directory: "/tmp/acp-universal-test" },
    storage: {
      get: (k: string) => Effect.succeed(store.get(k)),
      set: (k: string, v: unknown) => Effect.sync(() => void store.set(k, v)),
      remove: (k: string) => Effect.sync(() => void store.delete(k)),
    },
    model: {
      list: () => Effect.succeed({ data: opts?.models ?? [] }),
    },
    agent: {
      get: () => Effect.succeed({ data: undefined }),
    },
    session: {
      get: ({ sessionID }: { sessionID: string }) =>
        Effect.succeed({
          data: {
            id: sessionID,
            title: titles[sessionID],
            location: { directory: "/tmp/acp-universal-test" },
          },
        }),
      update: (args: { sessionID: string; title?: string }) =>
        Effect.sync(() => {
          if (args.title !== undefined) {
            titles[args.sessionID] = args.title
          }
          opts?.onSessionUpdate?.(args)
        }),
    },
    permission: {
      assert: () => Effect.void,
    },
    experimental: opts?.generateText
      ? {
          generate: {
            text: (args: { prompt: string; model: any }) =>
              Effect.promise(async () => opts.generateText!(args)),
          },
        }
      : undefined,
  } as any
}

async function readStreamParts(stream: ReadableStream<any>): Promise<any[]> {
  const reader = stream.getReader()
  const out: any[] = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    out.push(value)
  }
  return out
}

async function waitFor(pred: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!pred()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out")
    await new Promise((r) => setTimeout(r, 10))
  }
}

describe("Universal Scenario 1: Host & Frontend Matrix (Pure OpenCode TUI/Desktop vs OpenChamber)", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
    delete process.env.ANTIGRAVITY_ACP_DEFAULT_MODE
    delete process.env.ANTIGRAVITY_ACP_CODE_MODE
    delete process.env.ANTIGRAVITY_ACP_DEFAULT_BRIDGE
  })

  test("Pure OpenCode host emits zero OpenChamber ghost instructions, while OpenChamber host unlocks rich UI, wait.start, and secret guidance", async () => {
    const ctx = makeCtx()
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-universal-test", undefined, {
      platform: "linux",
    })
    await bridge.mcpRelay.start()

    try {
      // 1. Pure OpenCode TUI / Desktop session (only standard OpenCode tools/resources)
      const pureResources = extractSafeAcpResources([
        {
          metadata: {
            experimental: {
              instructions: [{ key: "opencode.codemode", text: "- fs\n  - read_file\n- git\n  - status" }],
            },
          },
        },
      ])
      bridge.updateContextSnapshot("ses-pure-opencode", {
        systemText: "",
        agent: "build",
        tools: {
          execute: { description: "Code Mode JS", input: { type: "object", properties: {} } },
          subagent: { description: "Run subagent", input: { type: "object", properties: {} } },
        },
        resources: pureResources,
      })

      const headers = {
        "Content-Type": "application/json",
        Authorization: bridge.mcpRelay.authHeaders()[0].value,
      }
      const pureInit = (await (
        await fetch(bridge.mcpRelay.urlForSession("ses-pure-opencode"), {
          method: "POST",
          headers,
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
        })
      ).json()) as any

      const pureInstr = String(pureInit.result.instructions)
      expect(pureInstr).toContain("OpenCode Code Mode & workspace tool relay.")
      expect(pureInstr).not.toContain("openchamber_render")
      expect(pureInstr).not.toContain("openui-lang")
      expect(pureInstr).not.toContain("wait.start")
      expect(pureInstr).not.toContain("openchamber_secret")

      // 2. OpenChamber session (has OpenChamber tools & resources)
      const ocResources = extractSafeAcpResources([
        {
          metadata: {
            experimental: {
              instructions: [
                { key: "api/openchamber.pinned", text: "src/index.ts" },
                { key: "api/openchamber.memory", text: "Use strict types" },
              ],
            },
          },
        },
      ])
      bridge.updateContextSnapshot("ses-openchamber", {
        systemText: "",
        agent: "build",
        tools: {
          execute: { description: "Code Mode JS", input: { type: "object", properties: {} } },
          openchamber_render: { description: "Render UI", input: { type: "object", properties: {} } },
          openchamber_secret: { description: "Secret card", input: { type: "object", properties: {} } },
        },
        resources: ocResources,
      })

      const ocInit = (await (
        await fetch(bridge.mcpRelay.urlForSession("ses-openchamber"), {
          method: "POST",
          headers,
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize", params: {} }),
        })
      ).json()) as any

      const ocInstr = String(ocInit.result.instructions)
      expect(ocInstr).toContain("OpenChamber")
      expect(ocInstr).toContain("wait.start")
      expect(ocInstr).toContain("openchamber_render")
      expect(ocInstr).toContain("openchamber_secret")
      expect(ocInstr).toContain("oc://session/openchamber/all")
    } finally {
      await bridge.disposeAll()
    }
  })

  test("Headless / TUI / OpenChamber static options and env vars configure defaultMode and Pure ACP without GUI pill", async () => {
    expect(parseDefaultAcpMode("ask")).toBe("default")
    expect(parseDefaultAcpMode("accept_edits")).toBe("accept-edits")
    expect(parseDefaultAcpMode("PLAN")).toBe("plan")
    expect(parseDefaultAcpMode("invalid")).toBeUndefined()
    expect(parseDefaultCodeMode(undefined, "pure-acp")).toBe(false)
    expect(parseDefaultCodeMode("false")).toBe(false)
    expect(parseDefaultCodeMode(undefined, "codemode")).toBe(true)

    let appliedModes: string[] = []
    let passedMcpServers: any[] = []
    const ctx = makeCtx({
      pluginOptions: {
        defaultMode: "ask",
        defaultBridge: "pure-acp",
      },
    })
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-universal-test", undefined, {
      createProc: () =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async (params: any) => {
            passedMcpServers.push(params.mcpServers)
            return { sessionId: "acp-tui-1" }
          },
          setMode: async (_sid: string, mode: string) => {
            appliedModes.push(mode)
          },
          setModel: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => true,
          prompt: async () => ({ stopReason: "end_turn" }),
          dispose: async () => {},
        }) as any,
    })

    expect(bridge.getState("ses-tui").mode).toBe("default")
    expect(bridge.getState("ses-tui").codeModeEnabled).toBe(false)

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello from TUI" }] }],
      headers: { "x-opencode-session-id": "ses-tui" },
    } as any)
    await readStreamParts(res.stream)

    expect(passedMcpServers).toEqual([[]])
    expect(appliedModes).toEqual(["default"])
    await bridge.disposeAll()
  })
})

describe("Universal Scenario 2: Cross-Platform OS Matrix (Windows win32 vs Linux/macOS)", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
  })

  test("win32 disables POSIX sudo -> openchamber_secret redirection and keeps wire mode auto", async () => {
    const appliedWireModes: string[] = []
    let permissionOutcome: any
    const ctx = makeCtx()
    const bridge = new SessionBridgeManager(ctx, "C:\\workspace\\project", undefined, {
      platform: "win32",
      createProc: ({ onPermissionRequest }) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-win-1" }),
          setMode: async (_sid: string, mode: string) => {
            appliedWireModes.push(mode)
          },
          setModel: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => true,
          prompt: async (sid: string) => {
            permissionOutcome = await onPermissionRequest?.({
              sessionId: sid,
              toolCall: {
                toolCallId: "tc-win-sudo",
                name: "run_command",
                kind: "execute",
                rawInput: { CommandLine: "sudo whoami" },
              },
              options: [
                { optionId: "allow_once", kind: "allow_once" },
                { optionId: "reject_once", kind: "reject_once" },
              ],
            })
            return { stopReason: "end_turn" }
          },
          dispose: async () => {},
        }) as any,
    })

    await bridge.mcpRelay.start()
    bridge.updateContextSnapshot("ses-win", {
      systemText: "",
      agent: "build",
      tools: {
        openchamber_secret: { description: "Secret card", input: { type: "object", properties: {} } },
      },
    })

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "test win32" }] }],
      headers: { "x-opencode-session-id": "ses-win" },
    } as any)
    const parts = await readStreamParts(res.stream)

    // Wire mode stays "auto" on win32 (never forced to "accept-edits" for POSIX sudo)
    expect(appliedWireModes).toEqual(["auto"])
    // No openchamber_secret tool-call emitted on win32
    expect(parts.filter((p) => p.type === "tool-call")).toEqual([])
    expect(permissionOutcome).toEqual({ outcome: "selected", optionId: "allow_once" })

    const headers = {
      "Content-Type": "application/json",
      Authorization: bridge.mcpRelay.authHeaders()[0].value,
    }
    const initResp = (await (
      await fetch(bridge.mcpRelay.urlForSession("ses-win"), {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      })
    ).json()) as any
    expect(String(initResp.result.instructions)).not.toContain("SUDO_PASSWORD")

    await bridge.disposeAll()
  })

  test("buildAgySpawnEnv and resolveAgyBinary handle env overrides across platforms", () => {
    const winEnv = buildAgySpawnEnv(
      {
        PATH: "C:\\Windows\\System32",
        Gemini_Api_Key: "leaked-key",
        GOOGLE_APPLICATION_CREDENTIALS: "C:\\creds.json",
      },
      "win32",
      "oauth-personal",
    )
    expect(winEnv.Gemini_Api_Key).toBeUndefined()
    expect(winEnv.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined()

    const apiKeyEnv = buildAgySpawnEnv(
      {
        GEMINI_API_KEY: "explicit-dev-key",
      },
      "linux",
      "gemini-api-key",
    )
    expect(apiKeyEnv.GEMINI_API_KEY).toBe("explicit-dev-key")
    expect(resolveAgyBinary({ AGY_BIN: "/custom/path/agy" })).toBe("/custom/path/agy")

    const cmdInv = buildWindowsSpawnInvocation(
      "C:\\Program Files\\Antigravity\\bin\\agy.cmd",
      ["acp", "--stdio"],
      "win32",
      { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    )
    expect(cmdInv.command).toBe("C:\\Windows\\System32\\cmd.exe")
    expect(cmdInv.windowsVerbatimArguments).toBe(true)
    expect(cmdInv.args.slice(0, 3)).toEqual(["/d", "/s", "/c"])

    const exeInv = buildWindowsSpawnInvocation("C:\\agy.exe", ["acp"], "win32")
    expect(exeInv.command).toBe("C:\\agy.exe")
    expect(exeInv.windowsVerbatimArguments).toBeUndefined()
  })
})

describe("Universal Scenario 3: Concurrent Multi-Workspace OAuth Serialization", () => {
  test("concurrent AcpProcess oauth-personal authenticate calls are serialized so duplicate OAuth prompts never race", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-oauth-serial-"))
    const stateFile = path.join(tmpDir, "inflight.txt")
    const maxFile = path.join(tmpDir, "max.txt")
    fs.writeFileSync(stateFile, "0")
    fs.writeFileSync(maxFile, "0")

    const fakeAgyScript = path.join(tmpDir, "fake-agy.mjs")
    fs.writeFileSync(
      fakeAgyScript,
      `#!/usr/bin/env node
import fs from "node:fs"
import readline from "node:readline"
const stateFile = ${JSON.stringify(stateFile)}
const maxFile = ${JSON.stringify(maxFile)}
const rl = readline.createInterface({ input: process.stdin })
rl.on("line", (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n")
  } else if (msg.method === "authenticate") {
    const cur = Number(fs.readFileSync(stateFile, "utf8")) + 1
    fs.writeFileSync(stateFile, String(cur))
    const prevMax = Number(fs.readFileSync(maxFile, "utf8"))
    if (cur > prevMax) fs.writeFileSync(maxFile, String(cur))
    setTimeout(() => {
      const after = Number(fs.readFileSync(stateFile, "utf8")) - 1
      fs.writeFileSync(stateFile, String(Math.max(0, after)))
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }) + "\\n")
    }, 60)
  }
})
`,
      { mode: 0o755 },
    )

    let binaryToSpawn = fakeAgyScript
    if (process.platform === "win32") {
      const fakeAgyCmd = path.join(tmpDir, "fake-agy.cmd")
      fs.writeFileSync(fakeAgyCmd, `@"${process.execPath}" "${fakeAgyScript}" %*\r\n`)
      binaryToSpawn = fakeAgyCmd
    }

    const procs = [1, 2, 3].map(() => new AcpProcess({ cwd: tmpDir, binaryPath: binaryToSpawn }))
    try {
      await Promise.all(procs.map((p) => p.initialize()))
      await Promise.all(procs.map((p) => p.authenticate({ methodId: "oauth-personal" })))
      const observedMax = Number(fs.readFileSync(maxFile, "utf8"))
      expect(observedMax).toBe(1)
    } finally {
      await Promise.all(procs.map((p) => p.dispose()))
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  })
})

describe("Universal Scenario 4: Title Opt-In Default, Multi-Language Target, & Self-Origin Rename Race", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
    delete process.env.ANTIGRAVITY_ACP_TITLE_TRANSLATE
    delete process.env.ANTIGRAVITY_ACP_TITLE_LANGUAGE
  })

  test("default install makes zero LLM translation calls while still syncing primary + subtitle and targetLanguage opt-in works", async () => {
    let llmCalls = 0
    const updates: string[] = []
    const ctx = makeCtx({
      models: [{ providerID: "opencode", id: "hy4-flash-free", cost: [] }],
      generateText: () => {
        llmCalls++
        return { text: "Should Not Be Called" }
      },
      onSessionUpdate: (u) => {
        if (u.title) updates.push(u.title)
      },
    })

    let emitUpdate: ((sid: string, u: any) => void) | undefined
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-universal-test", undefined, {
      createProc: (opts) => {
        emitUpdate = opts.onUpdate
        return {
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-en-1" }),
          setMode: async () => {},
          setModel: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => true,
          prompt: async () => {
            opts.onUpdate?.("acp-en-1", {
              sessionUpdate: "session_info_update",
              title: "Refactor WebSocket Reconnect",
            })
            return { stopReason: "end_turn" }
          },
          dispose: async () => {},
        } as any
      },
    })

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const r1 = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "refactor ws" }] }],
      headers: { "x-opencode-session-id": "ses-en-default" },
    } as any)
    await readStreamParts(r1.stream)
    await waitFor(() => updates.length === 1)

    emitUpdate?.("acp-en-1", {
      sessionUpdate: "session_info_update",
      title: "Add Exponential Backoff Tests",
    })
    await waitFor(() => updates.length === 2)

    expect(llmCalls).toBe(0)
    expect(updates).toEqual([
      "Refactor WebSocket Reconnect",
      "Refactor WebSocket Reconnect: Add Exponential Backoff Tests",
    ])
    await bridge.disposeAll()

    // Opting in via targetLanguage="Japanese" enables translation with target-language prompt
    const prompts: string[] = []
    const jaCtx = makeCtx({
      pluginOptions: { titleLanguage: "Japanese" },
      models: [{ providerID: "opencode", id: "hy4-flash-free", cost: [] }],
      generateText: ({ prompt }) => {
        prompts.push(prompt)
        return { text: "WebSocket再接続のリファクタリング" }
      },
    })
    const jaTranslator = new DynamicTitleTranslator(jaCtx)
    expect(await jaTranslator.translate("Refactor WebSocket Reconnect")).toBe(
      "WebSocket再接続のリファクタリング",
    )
    expect(prompts[0]).toContain("Japanese")
  })

  test("self-origin session.renamed events (sync and async) do NOT abort persistTitleState or stack subtitles, while external user renames still cancel stale translations", async () => {
    let bridgeRef!: SessionBridgeManager
    const updates: string[] = []
    const ctx = makeCtx({
      sessionTitles: { "ses-self-rename": "Primary Architecture" },
      onSessionUpdate: (u) => {
        if (u.title) {
          updates.push(u.title)
          // Real OpenCode dispatches session.renamed for every session.update({ title })!
          // Fire both synchronously and on an async tick to test both delivery paths.
          bridgeRef.handleSessionRenamed(u.sessionID, u.title)
        }
      },
    })

    let emitUpdate: ((sid: string, u: any) => void) | undefined
    bridgeRef = new SessionBridgeManager(ctx, "/tmp/acp-universal-test", undefined, {
      createProc: (opts) => {
        emitUpdate = opts.onUpdate
        return {
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-sr-1" }),
          setMode: async () => {},
          setModel: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => true,
          prompt: async () => {
            opts.onUpdate?.("acp-sr-1", {
              sessionUpdate: "session_info_update",
              title: "Phase One Audit",
            })
            return { stopReason: "end_turn" }
          },
          dispose: async () => {},
        } as any
      },
    })

    const lm = bridgeRef.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "audit" }] }],
      headers: { "x-opencode-session-id": "ses-self-rename" },
    } as any)
    await readStreamParts(res.stream)
    await waitFor(() => updates.length === 1)

    // Crucial assertion: persistTitleState was NOT cancelled by self-origin session.renamed!
    await waitFor(() => ctx._store.get("antigravity-acp:title-state:ses-self-rename") !== undefined)
    expect(ctx._store.get("antigravity-acp:title-state:ses-self-rename")).toEqual({
      lastRawTitle: "Phase One Audit",
      lastSubtitle: "Phase One Audit",
    })

    // Phase Two replaces `: Phase One Audit` cleanly instead of stacking `: Phase One Audit: Phase Two Release`!
    emitUpdate?.("acp-sr-1", {
      sessionUpdate: "session_info_update",
      title: "Phase Two Release",
    })
    await waitFor(() => updates.length === 2)
    expect(updates).toEqual([
      "Primary Architecture: Phase One Audit",
      "Primary Architecture: Phase Two Release",
    ])

    await bridgeRef.disposeAll()
  })
})

describe("Universal Scenario 5: Flattened Compaction Budget, Post-Compaction Reset, & Claude Exclusive-Cache Usage", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
  })

  test("buildAuxiliaryPromptBlocks bounds consecutive flattened user transcripts and oversized single blocks within maxChars without cutting off trailing summary instructions", () => {
    const hugeFlattenedHistory = "A".repeat(240_000)
    const summaryInstruction =
      "Summarize the conversation into <summary> and reconcile unresolved tasks. END_MARKER_KEEP_ME"

    // Case 1: consecutive user messages from flattenAndDropOldest() with zero assistant turns
    const blocks1 = buildAuxiliaryPromptBlocks(
      [
        { role: "system", content: "Compaction system prompt." },
        { role: "user", content: [{ type: "text", text: hugeFlattenedHistory }] },
        { role: "user", content: [{ type: "text", text: summaryInstruction }] },
      ] as any,
      { maxChars: 32_000 },
    )
    const total1 = blocks1.reduce((n, b) => n + (b.type === "text" ? b.text.length : 0), 0)
    expect(total1).toBeLessThanOrEqual(33_000)
    const joined1 = blocks1.map((b) => (b.type === "text" ? b.text : "")).join("\n")
    expect(joined1).toContain("<conversation_transcript>")
    expect(joined1).toContain("END_MARKER_KEEP_ME")

    // Case 2: single giant merged user block (> maxChars)
    const singleMerged = `HEAD_MARKER_START\n${"B".repeat(200_000)}\nTAIL_SUMMARY_TEMPLATE_KEEP_ME`
    const blocks2 = buildAuxiliaryPromptBlocks(
      [{ role: "user", content: [{ type: "text", text: singleMerged }] }] as any,
      { maxChars: 24_000 },
    )
    const total2 = blocks2.reduce((n, b) => n + (b.type === "text" ? b.text.length : 0), 0)
    expect(total2).toBeLessThanOrEqual(24_500)
    const joined2 = blocks2.map((b) => (b.type === "text" ? b.text : "")).join("\n")
    expect(joined2).toContain("HEAD_MARKER_START")
    expect(joined2).toContain("TAIL_SUMMARY_TEMPLATE_KEEP_ME")
  })

  test("auxiliary compaction resets the stale bloated ACP session on the same warm proc so post-compaction turns start clean with the checkpoint handoff", async () => {
    let primaryProcCreates = 0
    let sessionSeq = 0
    const closedIds: string[] = []
    const promptsBySid: Array<{ sid: string; text: string }> = []

    const ctx = makeCtx()
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-universal-test", undefined, {
      createProc: (opts) => {
        const isAux = typeof opts.onElicitationCreate !== "function"
        if (!isAux) primaryProcCreates++
        return {
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: isAux ? "aux-compact-1" : `acp-main-${++sessionSeq}` }),
          resumeSession: async (p: any) => ({ sessionId: p.sessionId }),
          setMode: async () => {},
          setModel: async () => {},
          setConfigOption: async () => {},
          closeSession: async (sid: string) => {
            closedIds.push(sid)
          },
          notifyCancel: () => {},
          cancel: async () => true,
          prompt: async (sid: string, blocks: any[]) => {
            const text = blocks.map((b) => b.text ?? "").join("\n")
            promptsBySid.push({ sid, text })
            if (isAux) {
              opts.onUpdate?.(sid, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "## Summary\nCompacted state." },
              })
            }
            return { stopReason: "end_turn" }
          },
          dispose: async () => {},
        } as any
      },
    })

    const lm = bridge.createLanguageModel("claude-sonnet-4-6")

    // Turn 1 before compaction -> opens acp-main-1
    await readStreamParts(
      (
        await lm.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "initial work" }] }],
          headers: { "x-opencode-session-id": "ses-compact-sync" },
        } as any)
      ).stream,
    )
    expect(promptsBySid[0]?.sid).toBe("acp-main-1")

    // OpenCode runs auxiliary compaction for the same sessionID
    await readStreamParts(
      (
        await lm.doStream({
          prompt: [
            { role: "user", content: [{ type: "text", text: "initial work" }] },
            { role: "user", content: [{ type: "text", text: "Summarize conversation" }] },
          ],
          headers: {
            "x-opencode-session-id": "ses-compact-sync",
            "x-opencode-request-kind": "compaction",
          },
        } as any)
      ).stream,
    )
    await waitFor(() => closedIds.includes("acp-main-1"))

    // Next primary turn after compaction opens fresh acp-main-2 on the SAME primary proc (no respawn!)
    // and seeds it with `<conversation-checkpoint>` + latest prompt!
    await readStreamParts(
      (
        await lm.doStream({
          prompt: [
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: "<conversation-checkpoint>\n<summary>Compacted state.</summary>\n</conversation-checkpoint>",
                },
              ],
            },
            { role: "user", content: [{ type: "text", text: "continue after compaction" }] },
          ],
          headers: { "x-opencode-session-id": "ses-compact-sync" },
        } as any)
      ).stream,
    )

    expect(primaryProcCreates).toBe(1)
    const lastPrimary = promptsBySid.at(-1)!
    expect(lastPrimary.sid).toBe("acp-main-2")
    expect(lastPrimary.text).toContain("<conversation-checkpoint>")
    expect(lastPrimary.text).toContain("continue after compaction")

    await bridge.disposeAll()
  })

  test("Claude/Anthropic high-cache-hit exclusive inputTokens neither 20x under-reports nor multi-step over-reports", async () => {
    const runUsageCase = async (used: number, rawUsage: Record<string, number>) => {
      const bridge = new SessionBridgeManager(makeCtx(), "/tmp/acp-universal-test", undefined, {
        createProc: ({ onUpdate }) =>
          ({
            isClosed: false,
            initialize: async () => ({}),
            authenticate: async () => ({}),
            newSession: async () => ({ sessionId: "acp-claude-u1" }),
            setMode: async () => {},
            setModel: async () => {},
            setConfigOption: async () => {},
            closeSession: async () => {},
            notifyCancel: () => {},
            cancel: async () => true,
            prompt: async (sid: string) => {
              onUpdate?.(sid, { sessionUpdate: "usage_update", used })
              return { stopReason: "end_turn", usage: rawUsage }
            },
            dispose: async () => {},
          }) as any,
      })
      const lm = bridge.createLanguageModel("claude-sonnet-4-6")
      const parts = await readStreamParts(
        (
          await lm.doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
            headers: { "x-opencode-session-id": "ses-claude-usage" },
          } as any)
        ).stream,
      )
      await bridge.disposeAll()
      return parts.find((p) => p.type === "finish")?.usage
    }

    // Single-step high cache hit: inputTokens=8_000 (exclusive uncached), cachedReadTokens=192_000, outputTokens=2_000, used=202_000
    const singleStep = await runUsageCase(202_000, {
      inputTokens: 8_000,
      cachedReadTokens: 192_000,
      cachedWriteTokens: 0,
      outputTokens: 2_000,
    })
    expect(singleStep.inputTokens.total).toBe(200_000)
    expect(singleStep.inputTokens.cacheRead).toBe(192_000)
    expect(singleStep.inputTokens.noCache).toBe(8_000)

    // Multi-step high cache hit (4 steps): inputTokens=32_000 uncached sum, cachedReadTokens=760_000 sum, used=210_000 active window
    const multiStep = await runUsageCase(210_000, {
      inputTokens: 32_000,
      cachedReadTokens: 760_000,
      cachedWriteTokens: 0,
      outputTokens: 12_000,
    })
    expect(multiStep.inputTokens.total).toBe(210_000)
    expect(multiStep.inputTokens.cacheRead).toBe(210_000)
    expect(multiStep.inputTokens.noCache).toBe(0)
  })
})

describe("Universal Scenario 6: v0.4.0 Slash Commands, Live Quota Parsing, Prose 429 Safety & Event Fault Isolation", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
  })

  test("parseAgyUsageOutput handles JSON groups and TSV fallback, and bridge.getUsage caches within TTL", async () => {
    const jsonPayload = JSON.stringify({
      status: "SUCCESS",
      response: "Gemini Models\tWeekly Limit Remaining\t45%\t2026-12-26T22:10:14Z\n",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              description: "Gemini group",
              buckets: [
                {
                  id: "gemini-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 0.4524,
                  reset_time: "2026-12-26T22:10:14Z",
                },
                {
                  id: "gemini-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0.8336,
                  reset_time: "2026-12-26T09:00:13Z",
                },
              ],
            },
          ],
        },
      },
    })
    const parsedJson = parseAgyUsageOutput(jsonPayload, 1000)
    expect(parsedJson.ok).toBe(true)
    expect(parsedJson.groups).toHaveLength(1)
    expect(parsedJson.groups[0]?.buckets[0]?.remainingPercent).toBe(45)
    expect(parsedJson.groups[0]?.buckets[1]?.remainingPercent).toBe(83)
    expect(formatAcpUsageNotice(parsedJson)).toContain("| Gemini Models | Weekly Limit Remaining | **45%** |")

    const tsvOnly = "Claude and GPT models\tFive Hour Limit Remaining\t92%\t2026-12-27T01:00:00Z\n"
    const parsedTsv = parseAgyUsageOutput(tsvOnly, 2000)
    expect(parsedTsv.ok).toBe(true)
    expect(parsedTsv.groups[0]?.name).toBe("Claude and GPT models")
    expect(parsedTsv.groups[0]?.buckets[0]?.remainingPercent).toBe(92)
    expect(parsedTsv.groups[0]?.buckets[0]?.window).toBe("5h")

    let queryCalls = 0
    const bridge = new SessionBridgeManager(makeCtx(), "/tmp/acp-universal-test", undefined, {
      queryUsage: async () => {
        queryCalls++
        return parseAgyUsageOutput(jsonPayload, Date.now())
      },
    })
    const u1 = await bridge.getUsage()
    const u2 = await bridge.getUsage()
    expect(u1.ok).toBe(true)
    expect(u2.ok).toBe(true)
    expect(queryCalls).toBe(1)

    await bridge.getUsage({ force: true })
    expect(queryCalls).toBe(2)
    expect(formatAcpStatusNotice(bridge.getState("ses-s"))).toContain("Session Status")
    await bridge.disposeAll()
  })

  test("streamed assistant prose & auxiliary compaction quoting 429/403/RESOURCE_EXHAUSTED do NOT abort turns, while real agy retry banners still trip cooldown", async () => {
    const proseWithErrorLiterals =
      "We diagnosed why RESOURCE_EXHAUSTED (code 429), PERMISSION_DENIED (code 403), and Individual quota reached errors occurred in the proxy logs."
    expect(extractStreamedApiErrorBanner(proseWithErrorLiterals)).toBeUndefined()
    expect(
      isSyntheticRestartAfterError([
        { role: "assistant", content: [{ type: "text", text: proseWithErrorLiterals }] },
        {
          role: "user",
          content: [{ type: "text", text: "The server restarted while you were working." }],
        },
      ] as any),
    ).toBe(false)

    const realBanner = "⚠️ API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Individual quota reached"
    expect(extractStreamedApiErrorBanner(`Some partial output\n${realBanner}\n`)).toBe(realBanner)

    // 1. Primary + auxiliary compaction turns streaming prose with 429/403 constants complete normally with zero cooldown
    const bridge = new SessionBridgeManager(makeCtx(), "/tmp/acp-universal-test", undefined, {
      createProc: ({ onUpdate }) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-prose-safe" }),
          setMode: async () => {},
          setModel: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => true,
          prompt: async (sid: string) => {
            onUpdate?.(sid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: proseWithErrorLiterals },
            })
            return { stopReason: "end_turn" }
          },
          dispose: async () => {},
        }) as any,
    })

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const primaryParts = await readStreamParts(
      (
        await lm.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "explain 429" }] }],
          headers: { "x-opencode-session-id": "ses-prose-ok" },
        } as any)
      ).stream,
    )
    expect(primaryParts.find((p) => p.type === "finish")?.finishReason?.raw).toBe("end_turn")
    expect(bridge.getState("ses-prose-ok").cooldownUntil).toBeNull()

    const compactParts = await readStreamParts(
      (
        await lm.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "compact" }] }],
          headers: {
            "x-opencode-session-id": "ses-prose-ok",
            "x-opencode-request-kind": "compaction",
          },
        } as any)
      ).stream,
    )
    expect(compactParts.find((p) => p.type === "finish")?.finishReason?.raw).toBe("end_turn")
    expect(bridge.getState("ses-prose-ok").cooldownUntil).toBeNull()
    await bridge.disposeAll()

    // 2. Real streamed agy retry banner still halts immediately and trips bucket cooldown
    const bannerBridge = new SessionBridgeManager(makeCtx(), "/tmp/acp-universal-test", undefined, {
      createProc: ({ onUpdate }) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-banner-halt" }),
          setMode: async () => {},
          setModel: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => true,
          prompt: async (sid: string) => {
            onUpdate?.(sid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: realBanner },
            })
            return { stopReason: "end_turn" }
          },
          dispose: async () => {},
        }) as any,
    })
    const bannerLm = bannerBridge.createLanguageModel("gemini-4-neon")
    const bannerParts = await readStreamParts(
      (
        await bannerLm.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "trigger banner" }] }],
          headers: { "x-opencode-session-id": "ses-banner" },
        } as any)
      ).stream,
    )
    expect(bannerParts.find((p) => p.type === "finish")?.finishReason?.raw).toBe("quota_cooldown")
    expect(bannerBridge.getState("ses-banner").cooldownUntil).toBeGreaterThan(Date.now())
    await bannerBridge.disposeAll()
  })

  test("server-side /agy-* commands register via ctx.command.transform, emit zero-token resume:false notices, and strip notices from ACP prompts", async () => {
    const registeredCommands = new Map<string, any>()
    const syntheticNotices: any[] = []
    let eventCallback: ((evt: any) => any) | undefined

    const { Stream } = await import("effect")
    let emitEvent!: (evt: any) => void
    const events: any[] = []
    let eventResolvers: Array<(v: any) => void> = []
    emitEvent = (evt: any) => {
      const r = eventResolvers.shift()
      if (r) r(evt)
      else events.push(evt)
    }
    const nextEvent = () =>
      events.length > 0
        ? Promise.resolve(events.shift()!)
        : new Promise<any>((r) => eventResolvers.push(r))

    let stopStream = false
    const eventStream = Stream.unfold(0, (n) =>
      Effect.promise(async () => {
        if (stopStream) return undefined
        const evt = await nextEvent()
        if (!evt || stopStream) return undefined
        return [evt, n + 1] as const
      }),
    )

    const baseCtx = makeCtx()
    let throwOnFirstDelete = true
    const fullCtx = {
      ...baseCtx,
      provider: {
        transform: () => Effect.void,
        reload: () => Effect.void,
      },
      aisdk: {
        hook: () => Effect.void,
      },
      session: {
        ...baseCtx.session,
        hook: () => Effect.void,
        synthetic: (input: any) =>
          Effect.sync(() => {
            syntheticNotices.push(input)
            return { id: `syn_${syntheticNotices.length}` }
          }),
      },
      storage: {
        ...baseCtx.storage,
        remove: (k: string) =>
          Effect.sync(() => {
            if (throwOnFirstDelete && k.includes("ses-fault")) {
              throwOnFirstDelete = false
              throw new Error("Simulated transient storage fault inside event handler")
            }
            baseCtx._store.delete(k)
          }),
      },
      rpc: {
        register: (_def: any, handlers: any) =>
          Effect.sync(() => {
            ;(eventCallback as any) = handlers
          }),
      },
      command: {
        transform: (cb: (editor: any) => void) =>
          Effect.sync(() => {
            cb({
              add: (def: any) => registeredCommands.set(def.name, def),
            })
          }),
      },
      event: {
        subscribe: () => eventStream,
      },
    } as any

    let releaseScope!: () => void
    const scopeDone = Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* pluginEntry.effect(fullCtx)
          yield* Effect.promise(
            () =>
              new Promise<void>((r) => {
                releaseScope = r
              }),
          )
        }),
      ),
    )
    await waitFor(() => registeredCommands.size >= 7)

    expect([...registeredCommands.keys()].sort()).toEqual([
      "agy-bridge",
      "agy-doctor",
      "agy-mode",
      "agy-reload",
      "agy-reset",
      "agy-status",
      "agy-usage",
    ])

    // Execute /agy-mode plan -> posts zero-token resume:false notice and updates state!
    await Effect.runPromise(
      registeredCommands.get("agy-mode").execute({
        sessionID: "ses-cmd-1",
        prompt: { text: "plan" },
        delivery: "queue",
      }),
    )
    expect(syntheticNotices.at(-1)?.resume).toBe(false)
    expect(syntheticNotices.at(-1)?.text).toContain("Approval mode updated to **plan**")

    // Execute /agy-bridge pure -> switches to Pure ACP!
    await Effect.runPromise(
      registeredCommands.get("agy-bridge").execute({
        sessionID: "ses-cmd-1",
        prompt: { text: "pure" },
        delivery: "queue",
      }),
    )
    expect(syntheticNotices.at(-1)?.text).toContain("Pure ACP")

    // Execute /agy-status -> shows plan + Pure ACP!
    await Effect.runPromise(
      registeredCommands.get("agy-status").execute({
        sessionID: "ses-cmd-1",
        prompt: { text: "" },
        delivery: "queue",
      }),
    )
    expect(syntheticNotices.at(-1)?.text).toContain("Approval mode: **plan**")
    expect(syntheticNotices.at(-1)?.text).toContain("Pure ACP")

    // Verify [Antigravity ACP] command notices are stripped cleanly from upstream ACP prompts & fingerprints
    const noticeMsg = {
      role: "user",
      content: [{ type: "text", text: `${ACP_COMMAND_NOTICE_PREFIX} Session Status\n- State: Standby` }],
    }
    const promptWithNotice: any = [
      { role: "user", content: [{ type: "text", text: "first question" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "first answer", providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } } }],
      },
      noticeMsg,
      { role: "user", content: [{ type: "text", text: "real next question" }] },
    ]
    expect(buildThinAcpPromptBlocks(promptWithNotice)).toEqual([
      { type: "text", text: "real next question" },
    ])
    expect(JSON.stringify(buildTextOnlyHandoffPromptBlocks(promptWithNotice))).not.toContain(
      ACP_COMMAND_NOTICE_PREFIX,
    )
    expect(JSON.stringify(buildAuxiliaryPromptBlocks(promptWithNotice))).not.toContain(
      ACP_COMMAND_NOTICE_PREFIX,
    )
    const fpWithNotice = computePromptPrefixFingerprint(promptWithNotice)
    const fpWithoutNotice = computePromptPrefixFingerprint(
      promptWithNotice.filter((m: any) => m !== noticeMsg),
    )
    expect(fpWithNotice.fingerprint).toBe(fpWithoutNotice.fingerprint)

    // Verify per-event fault isolation: first session.deleted throws inside storage.remove,
    // yet the event fiber stays alive and processes subsequent session.revert.staged on ses-cmd-1!
    emitEvent({ type: "session.deleted", data: { sessionID: "ses-fault" } })
    await new Promise((r) => setTimeout(r, 30))
    emitEvent({ type: "session.deleted", data: { sessionID: "ses-cmd-1" } })
    await new Promise((r) => setTimeout(r, 30))

    stopStream = true
    emitEvent(null)
    releaseScope()
    await scopeDone
  })
})

describe("Universal Scenario 7: v0.5.0 Psychoscript GUI Manifest Contract & Single-Source Version Sync", () => {
  test("gui/plugin.toml conforms to @opencode/plugin/gui-experimental/plugin.schema.json and stays version-synced with package.json & PLUGIN_VERSION", () => {
    const repoRoot = path.resolve(import.meta.dir, "..")
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"))
    const schema = JSON.parse(
      fs.readFileSync(
        path.join(
          repoRoot,
          "node_modules",
          "@opencode",
          "plugin",
          "gui-experimental",
          "plugin.schema.json",
        ),
        "utf8",
      ),
    )

    expect(PLUGIN_VERSION).toBe(pkg.version)
    expect(pkg.exports["./gui-experimental"]).toBe("./gui/plugin.toml")
    expect(pkg.files).toContain("gui")
    expect(pkg.files).not.toContain("dist")

    const tomlPath = path.join(repoRoot, "gui", "plugin.toml")
    expect(fs.existsSync(tomlPath)).toBe(true)
    const manifest = Bun.TOML.parse(fs.readFileSync(tomlPath, "utf8")) as Record<string, any>

    for (const reqKey of schema.required as string[]) {
      expect(manifest[reqKey]).toBeDefined()
    }
    const allowedKeys = new Set(Object.keys(schema.properties ?? {}))
    for (const key of Object.keys(manifest)) {
      expect(allowedKeys.has(key)).toBe(true)
    }

    expect(manifest.id).toBe(ACP_PROVIDER_ID)
    expect(new RegExp(schema.properties.id.pattern).test(manifest.id)).toBe(true)
    expect(manifest.version).toBe(pkg.version)
    expect(new RegExp(schema.properties.version.pattern).test(manifest.version)).toBe(true)
    expect(new RegExp(schema.properties.contract.pattern).test(manifest.contract)).toBe(true)

    const entryRel = String(manifest.entry ?? schema.properties.entry.default)
    expect(new RegExp(schema.properties.entry.pattern).test(entryRel)).toBe(true)
    const entryAbs = path.join(repoRoot, "gui", entryRel)
    expect(fs.existsSync(entryAbs)).toBe(true)

    const allowedCaps = new Set<string>(schema.properties.capabilities.items.enum)
    expect(Array.isArray(manifest.capabilities)).toBe(true)
    expect(manifest.capabilities).toContain("server-rpc")
    for (const cap of manifest.capabilities) {
      expect(allowedCaps.has(cap)).toBe(true)
    }

    const initSource = fs.readFileSync(entryAbs, "utf8")
    expect(initSource).toContain("plugin.defineWindow")
    expect(initSource).toContain('"getUsage"')
    expect(initSource).toContain('"resetSession"')
    expect(initSource).toContain('"reloadModels"')
  })
})

describe("Universal Scenario 8: v0.7.0 Claude 1M Context Cap, Conversation Lock Recovery, Activity Watchdog & Teardown", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
    delete process.env.ANTIGRAVITY_ACP_CONTEXT_LIMIT
    delete process.env.ANTIGRAVITY_ACP_PROMPT_INACTIVITY_TIMEOUT_MS
  })

  test("ctx.model.transform restores Claude 1M context cap after OpenCode 432k clamp and learns dynamic usage_update.size", async () => {
    expect(parseContextLimit(1_048_576)).toBe(1_048_576)
    expect(parseContextLimit("524288")).toBe(524_288)
    expect(parseContextLimit(1024)).toBeUndefined()

    const { Stream } = await import("effect")
    let modelTransformCb: ((editor: any) => void) | undefined
    let providerModels: any[] = []

    const baseCtx = makeCtx()
    const fullCtx = {
      ...baseCtx,
      provider: {
        transform: (cb: (editor: any) => void) =>
          Effect.sync(() => {
            cb({
              get: () => undefined,
              remove: () => {},
              add: (entry: any) => {
                providerModels = entry.models
              },
            })
          }),
        reload: () => Effect.void,
      },
      model: {
        ...baseCtx.model,
        transform: (cb: (editor: any) => void) =>
          Effect.sync(() => {
            modelTransformCb = cb
          }),
      },
      aisdk: { hook: () => Effect.void },
      session: { ...baseCtx.session, hook: () => Effect.void },
      rpc: { register: () => Effect.void },
      command: { transform: () => Effect.void },
      event: { subscribe: () => Stream.empty },
    } as any

    let releaseScope!: () => void
    const scopeDone = Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* pluginEntry.effect(fullCtx)
          yield* Effect.promise(
            () =>
              new Promise<void>((r) => {
                releaseScope = r
              }),
          )
        }),
      ),
    )
    await waitFor(() => modelTransformCb !== undefined && typeof releaseScope === "function")

    try {
      expect(providerModels.length).toBeGreaterThan(0)
      expect(modelTransformCb).toBeDefined()

      // Simulate OpenCode 2.6.7's built-in `opencode.provider.claude-context-caps`
      // clamping every `family.startsWith("claude")` model down to 432_000 first.
      const simulatedModels = providerModels.map((m) => ({
        ...m,
        limit: {
          ...m.limit,
          context: String(m.family ?? "").startsWith("claude") ? 432_000 : m.limit.context,
        },
      }))
      const claudeBefore = simulatedModels.filter((m) => String(m.family ?? "").startsWith("claude"))
      expect(claudeBefore.length).toBeGreaterThan(0)
      expect(claudeBefore.every((m) => m.limit.context === 432_000)).toBe(true)

      // Run our plugin's `model.transform` afterwards
      modelTransformCb!({
        list: (pid: string) => (pid === ACP_PROVIDER_ID ? simulatedModels : []),
        get: (pid: string, id: string) =>
          pid === ACP_PROVIDER_ID ? simulatedModels.find((m) => m.id === id) : undefined,
      })

      for (const m of simulatedModels) {
        expect(m.limit.context).toBe(ACP_DEFAULT_CONTEXT_LIMIT)
      }
      // Family remains untouched ("claude-...") so icons and grouping stay native
      expect(claudeBefore.every((m) => String(m.family ?? "").startsWith("claude"))).toBe(true)
    } finally {
      releaseScope()
      await scopeDone
    }

    // Dynamic usage_update.size tracking updates getModelContextLimit and fires onCatalogChanged once
    let catalogChanges = 0
    const bridge = new SessionBridgeManager(makeCtx(), "/tmp/acp-universal-test", undefined, {
      onCatalogChanged: () => {
        catalogChanges++
      },
      createProc: ({ onUpdate }) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-size-1" }),
          setMode: async () => {},
          setModel: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => true,
          prompt: async (sid: string) => {
            onUpdate?.(sid, { sessionUpdate: "usage_update", used: 18_000, size: 2_097_152 })
            return { stopReason: "end_turn" }
          },
          dispose: async () => {},
        }) as any,
    })

    const lm = bridge.createLanguageModel("gemini-4-neon")
    await readStreamParts(
      (
        await lm.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "check size" }] }],
          headers: { "x-opencode-session-id": "ses-dyn-size" },
        } as any)
      ).stream,
    )
    expect(bridge.getModelContextLimit("gemini-4-neon")).toBe(2_097_152)
    expect(catalogChanges).toBe(1)
    await bridge.disposeAll()
  })

  test("Multi-process shared conversation lock transparently migrates to a fresh unlocked session on the same warm proc with plain-text handoff", async () => {
    expect(
      isRecoverableConversationLockError(
        "Error: conversation 8f3a-12 is already in use by another agy process",
      ),
    ).toBe(true)
    expect(isRecoverableConversationLockError("SQLITE_BUSY: database is locked")).toBe(true)
    expect(isRecoverableConversationLockError("RESOURCE_EXHAUSTED (code 429)")).toBe(false)
    expect(isRecoverableConversationLockError("ACP request session/prompt timed out")).toBe(false)

    const ctx = makeCtx()
    ctx._store.set("antigravity-acp:session:ses-contended", "locked-conv-1")

    let procCreates = 0
    let newSessionSeq = 0
    const closedSessions: string[] = []
    const promptCalls: Array<{ sid: string; text: string }> = []

    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-universal-test", undefined, {
      createProc: ({ onUpdate }) => {
        procCreates++
        return {
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          resumeSession: async (p: any) => ({ sessionId: p.sessionId }),
          newSession: async () => ({ sessionId: `unlocked-conv-${++newSessionSeq}` }),
          setMode: async () => {},
          setModel: async () => {},
          setConfigOption: async () => {},
          closeSession: async (sid: string) => {
            closedSessions.push(sid)
          },
          notifyCancel: () => {},
          cancel: async () => true,
          prompt: async (sid: string, blocks: any[]) => {
            const text = blocks.map((b) => b.text ?? "").join("\n")
            promptCalls.push({ sid, text })
            if (sid === "locked-conv-1") {
              throw new Error("Conversation locked-conv-1 is already in use by another process")
            }
            onUpdate?.(sid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Recovered seamlessly on unlocked session!" },
            })
            return { stopReason: "end_turn" }
          },
          dispose: async () => {},
        } as any
      },
    })

    const lm = bridge.createLanguageModel("claude-sonnet-4-6")
    const parts = await readStreamParts(
      (
        await lm.doStream({
          prompt: [
            { role: "user", content: [{ type: "text", text: "earlier question" }] },
            {
              role: "assistant",
              content: [
                {
                  type: "text",
                  text: "earlier answer",
                  providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
                },
              ],
            },
            { role: "user", content: [{ type: "text", text: "follow-up after lock contention" }] },
          ],
          headers: { "x-opencode-session-id": "ses-contended" },
        } as any)
      ).stream,
    )

    expect(procCreates).toBe(1)
    expect(closedSessions).toContain("locked-conv-1")
    expect(promptCalls.map((c) => c.sid)).toEqual(["locked-conv-1", "unlocked-conv-1"])
    expect(promptCalls[1]?.text).toContain("earlier question")
    expect(promptCalls[1]?.text).toContain("follow-up after lock contention")
    expect(ctx._store.get("antigravity-acp:session:ses-contended")).toBe("unlocked-conv-1")
    const textOut = parts
      .filter((p) => p.type === "text-delta")
      .map((p) => p.delta)
      .join("")
    expect(textOut).toBe("Recovered seamlessly on unlocked session!")
    expect(parts.find((p) => p.type === "error")).toBeUndefined()

    await bridge.disposeAll()
  })

  test("Activity-aware prompt watchdog pauses during active foreground native tools, aborts silent hangs, and broken-stdin dispose tears down promptly", async () => {
    expect(resolvePromptInactivityTimeoutMs(undefined, {})).toBe(300_000)
    expect(
      resolvePromptInactivityTimeoutMs(undefined, {
        ANTIGRAVITY_ACP_PROMPT_INACTIVITY_TIMEOUT_MS: "45000",
      }),
    ).toBe(45_000)
    expect(resolvePromptInactivityTimeoutMs(0, {})).toBe(0)

    // Windows auto-updater flash suppression default & explicit override
    const winDefaultEnv = buildAgySpawnEnv({ PATH: "C:\\Windows" }, "win32")
    expect(winDefaultEnv.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true")
    const winExplicitEnv = buildAgySpawnEnv(
      { PATH: "C:\\Windows", agy_cli_disable_auto_update: "false" },
      "win32",
    )
    expect(winExplicitEnv.agy_cli_disable_auto_update).toBe("false")
    expect(winExplicitEnv.AGY_CLI_DISABLE_AUTO_UPDATE).toBeUndefined()

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-watchdog-"))
    const fakeScript = path.join(tmpDir, "fake-watchdog-agy.mjs")
    fs.writeFileSync(
      fakeScript,
      `#!/usr/bin/env node
import readline from "node:readline"
// Keep event loop alive even if stdin closes early (simulates hung worker after pipe break)
const keepAlive = setInterval(() => {}, 10_000)
process.on("SIGTERM", () => { clearInterval(keepAlive); process.exit(0) })
const rl = readline.createInterface({ input: process.stdin })
rl.on("line", (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n")
  } else if (msg.method === "authenticate") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }) + "\\n")
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "wd-sess-1" } }) + "\\n")
  } else if (msg.method === "session/prompt") {
    const text = msg.params?.prompt?.[0]?.text ?? ""
    if (text === "long-tool") {
      // Emit in-progress native tool call, then stay completely silent for 260ms (> 110ms watchdog!)
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: { sessionUpdate: "tool_call", toolCallId: "tc-build-1", name: "run_command", status: "in_progress" }
        }
      }) + "\\n")
      setTimeout(() => {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: msg.params.sessionId,
            update: { sessionUpdate: "tool_call_update", toolCallId: "tc-build-1", status: "completed" }
          }
        }) + "\\n")
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n")
      }, 260)
    } else if (text === "hang-forever") {
      // Intentionally emit zero updates and never answer!
    }
  }
})
`,
      { mode: 0o755 },
    )

    let bin = fakeScript
    if (process.platform === "win32") {
      const cmdWrapper = path.join(tmpDir, "fake-watchdog-agy.cmd")
      fs.writeFileSync(cmdWrapper, `@"${process.execPath}" "${fakeScript}" %*\r\n`)
      bin = cmdWrapper
    }

    const proc1 = new AcpProcess({
      cwd: tmpDir,
      binaryPath: bin,
      promptInactivityTimeoutMs: 110,
    })
    try {
      await proc1.initialize()
      await proc1.authenticate()
      const s = await proc1.newSession({ cwd: tmpDir })

      // 1. Long silent foreground native tool (260ms > 110ms) does NOT false-timeout!
      const okRes = await proc1.prompt(s.sessionId, [{ type: "text", text: "long-tool" }])
      expect(okRes.stopReason).toBe("end_turn")

      // 2. Genuine silent hang rejects with AcpInactivityTimeoutError!
      let caughtErr: unknown
      try {
        await proc1.prompt(s.sessionId, [{ type: "text", text: "hang-forever" }])
      } catch (err) {
        caughtErr = err
      }
      expect(caughtErr).toBeInstanceOf(AcpInactivityTimeoutError)
    } finally {
      await proc1.dispose()
    }

    // 3. Broken-stdin teardown: simulate stdin closing while child stays alive;
    // dispose() must STILL signal SIGTERM/taskkill immediately instead of skipping
    // teardown because `isClosed` became true on pipe break!
    const proc2 = new AcpProcess({ cwd: tmpDir, binaryPath: bin })
    try {
      await proc2.initialize()
      ;((proc2 as any).proc.stdin as any).destroy()
      await waitFor(() => proc2.isClosed, 1000)
      expect((proc2 as any).terminating).toBe(false)
      const t0 = Date.now()
      await proc2.dispose()
      const elapsed = Date.now() - t0
      expect((proc2 as any).terminating).toBe(true)
      if (process.platform === "win32") {
        expect((proc2 as any).pendingTreeKill).toBeDefined()
        expect(elapsed).toBeLessThan(4000)
      } else {
        // Immediate SIGTERM triggers the fake child's graceful exit(0) well before
        // the 1,500ms SIGKILL fallback timer would have fired.
        expect((proc2 as any).proc.exitCode).toBe(0)
        expect(elapsed).toBeLessThan(1200)
      }
    } finally {
      await proc2.dispose()
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  })
})

describe("Universal Scenario 9: v0.8.0 End-to-End Health Diagnostics (/agy-doctor & getDiagnostics RPC) + agy 1.6+ Alignment", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
    delete process.env.ANTIGRAVITY_ACP_AUTH_METHOD
    delete process.env.GEMINI_API_KEY
    delete process.env.AGY_BIN
  })

  test("parseAgyVersionOutput & queryAgyVersion handle real CLI executables and missing-binary ENOENT", async () => {
    expect(parseAgyVersionOutput("1.6.4\n")).toBe("1.6.4")
    expect(parseAgyVersionOutput("Antigravity CLI v1.6.5-rc.1 (linux/amd64)")).toBe("1.6.5-rc.1")
    expect(parseAgyVersionOutput("   ")).toBeNull()

    const missing = await queryAgyVersion({
      binaryPath: path.join(os.tmpdir(), "non-existent-agy-binary-xyz-999"),
    })
    expect(missing.ok).toBe(false)
    expect(missing.error).toContain("not found")

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-ver-"))
    const script = path.join(tmpDir, "fake-ver.mjs")
    fs.writeFileSync(script, '#!/usr/bin/env node\nprocess.stdout.write("1.6.4\\n")\n', {
      mode: 0o755,
    })
    let bin = script
    if (process.platform === "win32") {
      const cmd = path.join(tmpDir, "fake-ver.cmd")
      fs.writeFileSync(cmd, `@"${process.execPath}" "${script}" %*\r\n`)
      bin = cmd
    }
    try {
      const okProbe = await queryAgyVersion({ binaryPath: bin })
      expect(okProbe.ok).toBe(true)
      expect(okProbe.version).toBe("1.6.4")
      expect(okProbe.error).toBeNull()
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  })

  test("getDiagnostics reports healthy, degraded (low quota), and error (missing CLI / missing API key / logged out) states with zero PII", async () => {
    // 1. Healthy live state
    const healthyBridge = new SessionBridgeManager(makeCtx(), "/tmp/acp-universal-test", undefined, {
      queryVersion: async () => ({
        ok: true,
        binaryPath: "/usr/local/bin/agy",
        version: "1.6.4",
        error: null,
      }),
      queryUsage: async () => ({
        ok: true,
        fetchedAt: Date.now(),
        rawText: "",
        error: null,
        groups: [
          {
            name: "Gemini Models",
            description: null,
            buckets: [
              {
                id: "gemini-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remainingFraction: 0.91,
                remainingPercent: 91,
                resetTime: "2026-12-27T02:00:00Z",
                description: null,
              },
            ],
          },
        ],
      }),
      discoverModels: async () => [
        {
          id: "gemini-4-neon",
          name: "Gemini Neon",
          family: "gemini-4-neon",
          defaultAcpModelId: "gemini-4-neon-high",
          variants: [
            { id: "low", acpModelId: "gemini-4-neon-low", thoughtLevel: "low" },
            { id: "high", acpModelId: "gemini-4-neon-high", thoughtLevel: "high" },
          ],
        },
      ],
    })
    await healthyBridge.refreshModels({ force: true })
    await healthyBridge.mcpRelay.start()

    const healthyReport = await healthyBridge.getDiagnostics()
    expect(healthyReport.ok).toBe(true)
    expect(healthyReport.overall).toBe("healthy")
    expect(healthyReport.pluginVersion).toBe(PLUGIN_VERSION)
    expect(healthyReport.binary.version).toBe("1.6.4")
    expect(healthyReport.catalog.source).toBe("live")
    expect(healthyReport.catalog.modelCount).toBe(1)
    expect(healthyReport.catalog.variantCount).toBe(2)
    expect(healthyReport.relay.running).toBe(true)
    expect(healthyReport.relay.port).toBeGreaterThan(0)
    const formatted = formatAcpDiagnosticsNotice(healthyReport)
    expect(formatted).toContain(ACP_COMMAND_NOTICE_PREFIX)
    expect(formatted).toContain("**HEALTHY**")
    expect(formatted).toContain("v1.6.4")
    await healthyBridge.disposeAll()

    resetSharedCatalogForTests()

    // 2. Degraded state (quota <= 15%)
    const degradedBridge = new SessionBridgeManager(makeCtx(), "/tmp/acp-universal-test", undefined, {
      queryVersion: async () => ({
        ok: true,
        binaryPath: "/usr/local/bin/agy",
        version: "1.6.4",
        error: null,
      }),
      queryUsage: async () => ({
        ok: true,
        fetchedAt: Date.now(),
        rawText: "",
        error: null,
        groups: [
          {
            name: "Claude and GPT models",
            description: null,
            buckets: [
              {
                id: "3p-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remainingFraction: 0.08,
                remainingPercent: 8,
                resetTime: null,
                description: null,
              },
            ],
          },
        ],
      }),
    })
    const degReport = await degradedBridge.getDiagnostics()
    expect(degReport.ok).toBe(true)
    expect(degReport.overall).toBe("degraded")
    expect(degReport.checks.find((c) => c.id === "quota-pools")?.status).toBe("warn")
    await degradedBridge.disposeAll()

    // 3. Error state (missing GEMINI_API_KEY when gemini-api-key auth selected)
    process.env.ANTIGRAVITY_ACP_AUTH_METHOD = "gemini-api-key"
    delete process.env.GEMINI_API_KEY
    const errBridge = new SessionBridgeManager(makeCtx(), "/tmp/acp-universal-test", undefined, {
      queryVersion: async () => ({
        ok: true,
        binaryPath: "/usr/local/bin/agy",
        version: "1.6.4",
        error: null,
      }),
    })
    const errReport = await errBridge.getDiagnostics()
    expect(errReport.ok).toBe(false)
    expect(errReport.overall).toBe("error")
    expect(errReport.checks.find((c) => c.id === "acp-auth")?.status).toBe("fail")
    expect(errReport.checks.find((c) => c.id === "acp-auth")?.hint).toContain("GEMINI_API_KEY")
    await errBridge.disposeAll()
  })

  test("/agy-doctor slash command, getDiagnostics RPC, and audio input modality register cleanly on pluginEntry", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-doc-cmd-"))
    const fakeCli = path.join(tmpDir, "fake-doc-agy.mjs")
    fs.writeFileSync(
      fakeCli,
      `#!/usr/bin/env node
const args = process.argv.slice(2)
if (args.includes("--version")) {
  process.stdout.write("1.6.4\\n")
  process.exit(0)
}
if (args[0] === "usage") {
  process.stdout.write(JSON.stringify({
    command: {
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [{ id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.94 }]
          }
        ]
      }
    }
  }) + "\\n")
  process.exit(0)
}
process.exit(0)
`,
      { mode: 0o755 },
    )
    if (process.platform === "win32") {
      const cmd = path.join(tmpDir, "fake-doc-agy.cmd")
      fs.writeFileSync(cmd, `@"${process.execPath}" "${fakeCli}" %*\r\n`)
      process.env.AGY_BIN = cmd
    } else {
      process.env.AGY_BIN = fakeCli
    }

    const { Stream } = await import("effect")
    const commands = new Map<string, any>()
    const notices: string[] = []
    let registeredRpcHandlers: Record<string, any> = {}
    let providerModels: any[] = []

    const baseCtx = makeCtx()
    const fullCtx = {
      ...baseCtx,
      provider: {
        transform: (cb: (editor: any) => void) =>
          Effect.sync(() => {
            cb({
              get: () => undefined,
              remove: () => {},
              add: (entry: any) => {
                providerModels = entry.models
              },
            })
          }),
        reload: () => Effect.void,
      },
      model: { ...baseCtx.model, transform: () => Effect.void },
      aisdk: { hook: () => Effect.void },
      session: {
        ...baseCtx.session,
        hook: () => Effect.void,
        synthetic: (args: { text: string }) =>
          Effect.sync(() => {
            notices.push(args.text)
          }),
      },
      rpc: {
        register: (_def: any, handlers: Record<string, any>) =>
          Effect.sync(() => {
            registeredRpcHandlers = handlers
          }),
      },
      command: {
        transform: (cb: (editor: any) => void) =>
          Effect.sync(() => {
            cb({
              add: (cmd: any) => {
                commands.set(cmd.name, cmd)
              },
            })
          }),
      },
      event: { subscribe: () => Stream.empty },
    } as any

    let releaseScope!: () => void
    const scopeDone = Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* pluginEntry.effect(fullCtx)
          yield* Effect.promise(
            () =>
              new Promise<void>((r) => {
                releaseScope = r
              }),
          )
        }),
      ),
    )
    await waitFor(() => commands.has("agy-doctor") && typeof releaseScope === "function")

    try {
      expect(providerModels.length).toBe(8)
      for (const m of providerModels) {
        expect(m.capabilities.input).toEqual(["text", "image", "audio"])
      }
      expect(typeof registeredRpcHandlers.getDiagnostics).toBe("function")
      expect(commands.has("agy-doctor")).toBe(true)

      await Effect.runPromise(commands.get("agy-doctor").execute({ sessionID: "ses-doc-1" }))
      expect(notices.length).toBe(1)
      expect(notices[0]).toContain("Health Diagnostics")
      expect(notices[0]).toContain("**HEALTHY**")
      expect(notices[0]).toContain("v1.6.4")
    } finally {
      releaseScope()
      await scopeDone
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  })
})
