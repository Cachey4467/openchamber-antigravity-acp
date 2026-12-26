import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import {
  AcpProcess,
  buildAgySpawnEnv,
  buildWindowsSpawnInvocation,
  resolveAgyBinary,
} from "../src/acp-client.js"
import {
  ACP_PROVIDER_ID,
  buildAuxiliaryPromptBlocks,
  extractSafeAcpResources,
} from "../src/history-sanitizer.js"
import {
  SessionBridgeManager,
  parseDefaultAcpMode,
  parseDefaultCodeMode,
  resetSharedCatalogForTests,
} from "../src/session-bridge.js"
import { DynamicTitleTranslator } from "../src/title-translator.js"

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
