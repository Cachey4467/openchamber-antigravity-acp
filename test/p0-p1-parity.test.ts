import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import {
  ACP_PROVIDER_ID,
  buildAuxiliaryPromptBlocks,
  buildTextOnlyHandoffPromptBlocks,
  buildThinAcpPromptBlocks,
  extractSafeAcpResources,
  hasCompactionMarker,
  sanitizeForNonAcpModel,
} from "../src/history-sanitizer.js"
import { McpRelayServer } from "../src/mcp-relay.js"
import {
  SessionBridgeManager,
  extractPermissionResources,
  isRelayedOcToolCall,
  mapAgyToolToOpenCodePermissionAction,
  resetSharedCatalogForTests,
} from "../src/session-bridge.js"
import { filterGatedOpenChamberTools } from "../src/index.js"

function makeMockCtx(opts?: {
  initialStorage?: Record<string, unknown>
  sessionInfo?: Record<string, any>
  onPermissionAssert?: (input: any) => Promise<void> | void
}) {
  const store = new Map<string, unknown>(Object.entries(opts?.initialStorage ?? {}))
  const assertedPermissions: any[] = []
  return {
    store,
    assertedPermissions,
    ctx: {
      location: { directory: "/tmp/acp-parity-test" },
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
              location: { directory: "/tmp/acp-parity-test" },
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

async function readAllParts(stream: ReadableStream<any>) {
  const reader = stream.getReader()
  const parts: any[] = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  return parts
}

describe("P0: Lazy call_mcp_tool relay deadlock fix", () => {
  afterEach(() => resetSharedCatalogForTests())

  test("isRelayedOcToolCall detects eager mcp_oc_* and lazy agy wrappers targeting oc only", () => {
    expect(isRelayedOcToolCall("mcp_oc_execute", {})).toBe(true)
    expect(isRelayedOcToolCall("mcp__oc__openchamber_render", {})).toBe(true)
    expect(isRelayedOcToolCall("call_mcp_tool", { ServerName: "oc", ToolName: "openchamber_render" })).toBe(true)
    expect(isRelayedOcToolCall("call_mcp_tool", JSON.stringify({ ServerName: "oc", ToolName: "execute" }))).toBe(true)
    expect(isRelayedOcToolCall("list_resources", { ServerName: "oc" })).toBe(true)
    expect(isRelayedOcToolCall("read_resource", { ServerName: "oc", Uri: "oc://session/openchamber/all" })).toBe(true)
    expect(isRelayedOcToolCall("call_mcp_tool", { ServerName: "github", ToolName: "get_issue" })).toBe(false)
    expect(isRelayedOcToolCall("call_mcp_tool", {})).toBe(false)
    expect(isRelayedOcToolCall("read_file", { Path: "/tmp/a" })).toBe(false)
  })

  test("lazy call_mcp_tool(ServerName='oc') flushes OpenCode tool without deadlock and suppresses duplicate card", async () => {
    const { ctx } = makeMockCtx()
    let relayUrl = ""
    let relayAuth = ""
    let mcpReply: any

    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-parity-test", undefined, {
      createProc: ({ onUpdate }) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async ({ mcpServers }: any) => {
            relayUrl = mcpServers[0]?.url ?? ""
            relayAuth = mcpServers[0]?.headers?.[0]?.value ?? ""
            return { sessionId: "acp-lazy-mcp" }
          },
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          prompt: async (_sid: string) => {
            // 1. agy announces lazy wrapper tool_call with ServerName: "oc"
            onUpdate?.("acp-lazy-mcp", {
              sessionUpdate: "tool_call",
              toolCallId: "agy-wrapper-1",
              name: "call_mcp_tool",
              status: "in_progress",
              rawInput: {
                ServerName: "oc",
                ToolName: "openchamber_render",
                Arguments: { ui: 'root = Stack([Text("hi")])' },
              },
            })
            // 2. agy invokes HTTP MCP tools/call on the in-process relay
            const res = await fetch(relayUrl, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: relayAuth,
              },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: {
                  name: "openchamber_render",
                  arguments: { ui: 'root = Stack([Text("hi")])' },
                },
              }),
            })
            mcpReply = await res.json()
            // 3. agy finishes wrapper tool_call_update and replies
            onUpdate?.("acp-lazy-mcp", {
              sessionUpdate: "tool_call_update",
              toolCallId: "agy-wrapper-1",
              status: "completed",
              rawOutput: mcpReply.result,
            })
            onUpdate?.("acp-lazy-mcp", {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Rendered!" },
            })
            return { stopReason: "end_turn" }
          },
          notifyCancel: () => {},
          cancel: async () => true,
          closeSession: async () => {},
          dispose: async () => {},
        }) as any,
    })

    bridge.updateContextSnapshot("ses-lazy", {
      systemText: "",
      agent: "build",
      tools: {
        openchamber_render: {
          description: "Render UI",
          input: { type: "object", properties: { ui: { type: "string" } } },
        },
      },
    })

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const step1 = await lm.doStream({
      headers: { "x-opencode-session-id": "ses-lazy" },
      prompt: [{ role: "user", content: [{ type: "text", text: "draw card" }] }],
    } as any)
    const parts1 = await readAllParts(step1.stream)

    // Must NOT emit duplicate acp_call_mcp_tool, MUST emit relayed openchamber_render tool-call
    const toolCalls = parts1.filter((p) => p.type === "tool-call")
    expect(toolCalls).toHaveLength(1)
    expect(toolCalls[0].toolName).toBe("openchamber_render")
    expect(toolCalls[0].providerExecuted).toBe(false)
    expect(parts1.some((p) => p.toolName === "acp_call_mcp_tool")).toBe(false)

    // Step 2: OpenCode returns tool result -> unblocks MCP HTTP reply & finishes turn
    const step2 = await lm.doStream({
      headers: { "x-opencode-session-id": "ses-lazy" },
      prompt: [
        { role: "user", content: [{ type: "text", text: "draw card" }] },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: toolCalls[0].toolCallId,
              toolName: "openchamber_render",
              output: { type: "text", value: "Rendered card OK" },
            },
          ],
        },
      ],
    } as any)
    const parts2 = await readAllParts(step2.stream)

    expect(mcpReply?.result?.content?.[0]?.text).toBe("Rendered card OK")
    expect(parts2.some((p) => p.type === "text-delta" && p.delta === "Rendered!")).toBe(true)
    expect(parts2.some((p) => p.type === "finish" && p.finishReason.unified === "stop")).toBe(true)
    await bridge.disposeAll()
  })

  test("streaming call_mcp_tool with empty initial rawInput defers cleanly without deadlock", async () => {
    const { ctx } = makeMockCtx()
    let relayUrl = ""
    let relayAuth = ""

    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-parity-test", undefined, {
      createProc: ({ onUpdate }) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async ({ mcpServers }: any) => {
            relayUrl = mcpServers[0]?.url ?? ""
            relayAuth = mcpServers[0]?.headers?.[0]?.value ?? ""
            return { sessionId: "acp-lazy-stream" }
          },
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          prompt: async () => {
            // Early tool_call with empty rawInput, followed by update with ServerName: "oc"
            onUpdate?.("acp-lazy-stream", {
              sessionUpdate: "tool_call",
              toolCallId: "agy-w-early",
              name: "call_mcp_tool",
              status: "in_progress",
              rawInput: {},
            })
            onUpdate?.("acp-lazy-stream", {
              sessionUpdate: "tool_call_update",
              toolCallId: "agy-w-early",
              status: "in_progress",
              rawInput: { ServerName: "oc", ToolName: "execute", Arguments: { code: "1+1" } },
            })
            const res = await fetch(relayUrl, {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: relayAuth },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                method: "tools/call",
                params: { name: "execute", arguments: { code: "1+1" } },
              }),
            })
            await res.json()
            onUpdate?.("acp-lazy-stream", {
              sessionUpdate: "tool_call_update",
              toolCallId: "agy-w-early",
              status: "completed",
            })
            return { stopReason: "end_turn" }
          },
          notifyCancel: () => {},
          cancel: async () => true,
          closeSession: async () => {},
          dispose: async () => {},
        }) as any,
    })

    bridge.updateContextSnapshot("ses-stream-w", {
      systemText: "",
      agent: "build",
      tools: { execute: { description: "Run JS", input: { type: "object", properties: {} } } },
    })

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const step1 = await lm.doStream({
      headers: { "x-opencode-session-id": "ses-stream-w" },
      prompt: [{ role: "user", content: [{ type: "text", text: "calc" }] }],
    } as any)
    const parts1 = await readAllParts(step1.stream)
    const tc = parts1.find((p) => p.type === "tool-call")
    expect(tc?.toolName).toBe("execute")

    const step2 = await lm.doStream({
      headers: { "x-opencode-session-id": "ses-stream-w" },
      prompt: [
        { role: "user", content: [{ type: "text", text: "calc" }] },
        {
          role: "tool",
          content: [{ type: "tool-result", toolCallId: tc.toolCallId, toolName: "execute", output: { type: "text", value: "2" } }],
        },
      ],
    } as any)
    const parts2 = await readAllParts(step2.stream)
    expect(parts2.some((p) => p.type === "finish" && p.finishReason.unified === "stop")).toBe(true)
    await bridge.disposeAll()
  })
})

describe("P0: Sanitizer scoping & silent model-switch failure fix", () => {
  afterEach(() => resetSharedCatalogForTests())

  test("sanitizeForNonAcpModel preserves native compaction and effort parts while rewriting ACP hosted tools", () => {
    const msgs: any[] = [
      {
        role: "assistant",
        content: [
          { type: "compaction", text: "Encrypted native compaction" },
          { type: "effort", effort: "high" },
          {
            type: "tool-call",
            name: "acp_run_command",
            input: { CommandLine: "pwd" },
            providerExecuted: true,
            providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
          },
          {
            type: "tool-result",
            name: "acp_run_command",
            result: { type: "text", value: "/tmp" },
            providerExecuted: true,
            providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
          },
        ],
      },
      {
        role: "user",
        content: [
          { type: "compaction", text: "Native checkpoint" },
          { type: "text", text: "hello" },
        ],
      },
    ]

    sanitizeForNonAcpModel(msgs)

    // Native compaction and effort parts must remain untouched on non-ACP sessions
    expect(msgs[0].content[0]).toEqual({ type: "compaction", text: "Encrypted native compaction" })
    expect(msgs[0].content[1]).toEqual({ type: "effort", effort: "high" })
    // ACP hosted tool parts must be rewritten into text blocks
    expect(msgs[0].content[2].type).toBe("text")
    expect(msgs[0].content[2].text).toContain("acp_run_command")
    expect(msgs[1].content[0]).toEqual({ type: "compaction", text: "Native checkpoint" })
  })

  test("failed setModel + setConfigOption does not cache lastModelId and retries on next turn", async () => {
    const { ctx } = makeMockCtx()
    let setModelAttempts = 0
    let shouldFail = true

    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-parity-test", undefined, {
      createProc: () =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-model-retry" }),
          setModel: async () => {
            setModelAttempts++
            if (shouldFail) throw new Error("model switch unsupported")
          },
          setMode: async () => {},
          setConfigOption: async () => {
            if (shouldFail) throw new Error("config option failed")
          },
          prompt: async () => ({ stopReason: "end_turn" }),
          notifyCancel: () => {},
          cancel: async () => true,
          closeSession: async () => {},
          dispose: async () => {},
        }) as any,
    })

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const r1 = await lm.doStream({
      headers: { "x-opencode-session-id": "ses-m", "x-opencode-variant": "xhigh" },
      prompt: [{ role: "user", content: [{ type: "text", text: "t1" }] }],
    } as any)
    await readAllParts(r1.stream)
    expect(setModelAttempts).toBe(1)
    expect(bridge.getState("ses-m").lastError).toContain("config option failed")

    // Second turn must retry because lastModelId was NOT cached on failure
    shouldFail = false
    const r2 = await lm.doStream({
      headers: { "x-opencode-session-id": "ses-m", "x-opencode-variant": "xhigh" },
      prompt: [{ role: "user", content: [{ type: "text", text: "t2" }] }],
    } as any)
    await readAllParts(r2.stream)
    expect(setModelAttempts).toBe(2)

    // Third turn with same model must skip setModel because turn 2 succeeded
    const r3 = await lm.doStream({
      headers: { "x-opencode-session-id": "ses-m", "x-opencode-variant": "xhigh" },
      prompt: [{ role: "user", content: [{ type: "text", text: "t3" }] }],
    } as any)
    await readAllParts(r3.stream)
    expect(setModelAttempts).toBe(2)
    await bridge.disposeAll()
  })
})

describe("P1 Option 1: In-process MCP Resources dynamic context bridge", () => {
  afterEach(() => resetSharedCatalogForTests())

  test("extractSafeAcpResources allowlists OpenChamber & safe OpenCode catalogs while blocking outer prompts", () => {
    const systemParts = [
      { type: "text", text: "You are OpenCode outer harness prompt." },
      {
        type: "text",
        text: "merged instructions",
        metadata: {
          experimental: {
            instructions: [
              { key: "core/date", text: "Today is 2026-12-16" },
              { key: "core/environment", text: "OS: linux" },
              { key: "core/instructions", text: "AGENTS.md content" },
              { key: "plugin/oh-my-opencode-slim.orchestrator", text: "Orchestrator outer prompt" },
              { key: "api/openchamber.pinned", text: "Pinned file: README.md" },
              { key: "api/openchamber.guidance", text: "UI blocks: openui-lang" },
              {
                key: "core/codemode",
                text: "- opencode\n  - session_move\n- openchamber\n  - wait.start",
              },
              { key: "core/skill-guidance", text: "Skill list" },
            ],
          },
        },
      },
    ]

    const resources = extractSafeAcpResources(systemParts)
    const uris = resources.map((r) => r.uri)
    expect(uris).toContain("oc://session/openchamber/pinned")
    expect(uris).toContain("oc://session/openchamber/guidance")
    expect(uris).toContain("oc://session/openchamber/all")
    expect(uris).toContain("oc://session/opencode/codemode")
    expect(uris).toContain("oc://session/opencode/skills")

    // Excluded outer/duplicate instructions must NOT appear
    const allText = resources.map((r) => r.text).join("\n")
    expect(allText).not.toContain("Orchestrator outer prompt")
    expect(allText).not.toContain("AGENTS.md content")
    expect(allText).not.toContain("session_move")
    expect(allText).toContain("wait.start")
    expect(allText).toContain("Pinned file: README.md")

    // Even if an earlier plugin (e.g. oh-my-opencode-slim) collapses input.system
    // and wipes part.metadata, direct instruction entries still populate resources!
    const fromDirect = extractSafeAcpResources(
      [{ type: "text", text: "collapsed plain text with no metadata" }],
      [
        { key: "openchamber.checkout", text: "Branch: main" },
        { key: "openchamber.memory", text: "Remember X" },
      ],
    )
    expect(fromDirect.map((r) => r.uri)).toContain("oc://session/openchamber/checkout")
    expect(fromDirect.map((r) => r.uri)).toContain("oc://session/openchamber/memory")
    expect(fromDirect.map((r) => r.uri)).toContain("oc://session/openchamber/all")
  })

  test("McpRelayServer exposes resources/list, resources/read, and enriched instructions", async () => {
    const { ctx } = makeMockCtx()
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-parity-test")
    await bridge.mcpRelay.start()

    const resources = extractSafeAcpResources([
      {
        metadata: {
          experimental: {
            instructions: [
              { key: "api/openchamber.pinned", text: "Pinned: main.ts" },
              { key: "api/openchamber.memory", text: "User prefers concise replies" },
            ],
          },
        },
      },
    ])
    bridge.updateContextSnapshot("ses-res", {
      systemText: "",
      agent: "build",
      tools: {},
      resources,
    })

    const url = bridge.mcpRelay.urlForSession("ses-res")
    const headers = {
      "Content-Type": "application/json",
      Authorization: bridge.mcpRelay.authHeaders()[0].value,
    }

    const initResp = (await (
      await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      })
    ).json()) as any
    expect(initResp.result.capabilities.resources).toEqual({ listChanged: true })
    expect(initResp.result.instructions).toContain("oc://session/openchamber/all")
    expect(initResp.result.instructions).toContain("wait.start")

    const listResp = (await (
      await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "resources/list", params: {} }),
      })
    ).json()) as any
    expect(listResp.result.resources.map((r: any) => r.uri)).toContain("oc://session/openchamber/all")

    const readResp = (await (
      await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "resources/read",
          params: { uri: "oc://session/openchamber/all" },
        }),
      })
    ).json()) as any
    expect(readResp.result.contents[0].text).toContain("Pinned: main.ts")
    expect(readResp.result.contents[0].text).toContain("User prefers concise replies")

    const missingResp = (await (
      await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "resources/read",
          params: { uri: "oc://session/nonexistent" },
        }),
      })
    ).json()) as any
    expect(missingResp.error.code).toBe(-32002)

    await bridge.disposeAll()
  })
})

describe("P1: Multi-user/synthetics, attachments, and compaction checkpoint detection", () => {
  test("buildThinAcpPromptBlocks preserves multiple unseen trailing user/synthetic messages after last assistant", () => {
    const blocks = buildThinAcpPromptBlocks(
      [
        { role: "user", content: [{ type: "text", text: "Turn 1" }] },
        { role: "assistant", content: [{ type: "text", text: "Reply 1" }] },
        { role: "user", content: [{ type: "text", text: "[Synthetic wait.start wake]" }] },
        { role: "user", content: [{ type: "text", text: "Also check GPU temp" }] },
      ] as any,
    )
    expect(blocks).toEqual([
      { type: "text", text: "[Synthetic wait.start wake]" },
      { type: "text", text: "Also check GPU temp" },
    ])
  })

  test("parameterized data URIs and audio attachments decode cleanly; <conversation-checkpoint> detected", () => {
    const imgB64 = Buffer.from("pngdata123456789012345678901234").toString("base64")
    const audB64 = Buffer.from("wavdata123456789012345678901234").toString("base64")
    const blocks = buildThinAcpPromptBlocks(
      [
        {
          role: "user",
          content: [
            { type: "text", text: "inspect media" },
            {
              type: "file",
              data: `data:image/png;charset=utf-8;base64,${imgB64}`,
              mediaType: "image/png",
              filename: "shot.png",
            },
            {
              type: "file",
              data: `data:audio/wav;base64,${audB64}`,
              mediaType: "audio/wav",
              filename: "clip.wav",
            },
          ],
        },
      ] as any,
    )
    expect(blocks).toContainEqual({ type: "image", data: imgB64, mimeType: "image/png" })
    expect(blocks).toContainEqual({ type: "audio", data: audB64, mimeType: "audio/wav" })

    const compactedPrompt: any = [
      {
        role: "user",
        content: [{ type: "text", text: "<conversation-checkpoint>\n<summary>Old</summary>\n</conversation-checkpoint>" }],
      },
      { role: "user", content: [{ type: "text", text: "Continue task" }] },
    ]
    expect(hasCompactionMarker(compactedPrompt)).toBe(true)
    // On a live ACP session, omit the leading compaction checkpoint when a newer user prompt follows
    expect(buildThinAcpPromptBlocks(compactedPrompt)).toEqual([{ type: "text", text: "Continue task" }])
    // On a fresh/handoff session, preserve the checkpoint
    const handoff = buildTextOnlyHandoffPromptBlocks(compactedPrompt)
    expect(JSON.stringify(handoff)).toContain("<conversation-checkpoint>")
  })
})

describe("P1: Option B steering (wait for active native tools, then session/cancel step-yield)", () => {
  afterEach(() => resetSharedCatalogForTests())

  test("queued item waits; upgrading to user steer while streaming yields immediately via session/cancel with zero placeholder bubbles", async () => {
    const { ctx } = makeMockCtx()
    const receivedPrompts: any[] = []
    let cancelCount = 0
    let resolvePrimary!: (res: any) => void

    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-parity-test", undefined, {
      createProc: ({ onUpdate }) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-steer-optb" }),
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          prompt: async (_sid: string, blocks: any[]) => {
            receivedPrompts.push(blocks)
            if (receivedPrompts.length === 1) {
              onUpdate?.("acp-steer-optb", {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Searching..." },
              })
              return await new Promise((resolve) => {
                resolvePrimary = resolve
              })
            }
            onUpdate?.("acp-steer-optb", {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Glad you found it!" },
            })
            return { stopReason: "end_turn" }
          },
          notifyCancel: () => {
            cancelCount++
            resolvePrimary?.({ stopReason: "cancelled" })
          },
          cancel: async () => true,
          closeSession: async () => {},
          dispose: async () => {},
        }) as any,
    })

    const lm = bridge.createLanguageModel("gemini-4-neon")
    bridge.recordPromotedMessages("ses-steer", [{ id: "msg_1", role: "user" }])
    const res1 = await lm.doStream({
      headers: { "x-opencode-session-id": "ses-steer" },
      prompt: [{ role: "user", content: [{ type: "text", text: "Start long job" }] }],
    } as any)
    const parts1Promise = readAllParts(res1.stream)

    await new Promise((r) => setTimeout(r, 15))
    expect(receivedPrompts).toHaveLength(1)

    // Delayed inbox event for already-promoted msg_1 must NEVER self-yield
    bridge.handleInboxEnqueued("ses-steer", "msg_1", {
      type: "user",
      delivery: "steer",
      payload: { text: "Start long job" },
    })
    expect(cancelCount).toBe(0)

    // Queued user item must NOT cancel active turn
    bridge.handleInboxEnqueued("ses-steer", "msg_steer_1", {
      type: "user",
      delivery: "queue",
      payload: { text: "Never mind I found it" },
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(cancelCount).toBe(0)
    expect(receivedPrompts).toHaveLength(1)

    // Promoting delivery to "steer" immediately yields via session/cancel (NO concurrent prompt!)
    bridge.handleInboxDeliveryChanged("ses-steer", "msg_steer_1", "steer")
    const parts1 = await parts1Promise
    expect(cancelCount).toBe(1)
    expect(receivedPrompts).toHaveLength(1)
    expect(parts1.some((p) => p.type === "error")).toBe(false)
    expect(parts1.some((p) => p.type === "finish" && p.finishReason.unified === "stop" && p.finishReason.raw === "cancelled")).toBe(true)

    // OpenCode promotes msg_steer_1 below Turn 1 and opens Turn 2 on the SAME acpSessionId
    bridge.handleInboxDelivered("ses-steer", "msg_steer_1")
    bridge.recordPromotedMessages("ses-steer", [
      { id: "msg_1", role: "user" },
      { id: "msg_a1", role: "assistant" },
      { id: "msg_steer_1", role: "user" },
    ])

    const res2 = await lm.doStream({
      headers: { "x-opencode-session-id": "ses-steer" },
      prompt: [
        { role: "user", content: [{ type: "text", text: "Start long job" }] },
        {
          role: "assistant",
          content: [{ type: "text", text: "Searching..." }],
          providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
        },
        { role: "user", content: [{ type: "text", text: "Never mind I found it" }] },
      ],
    } as any)
    const parts2 = await readAllParts(res2.stream)
    const text2 = parts2.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")
    expect(receivedPrompts).toHaveLength(2)
    expect(receivedPrompts[1]).toEqual([{ type: "text", text: "Never mind I found it" }])
    expect(text2).toBe("Glad you found it!")
    expect(text2).not.toContain("已并入上一轮执行")
    await bridge.disposeAll()
  })

  test("user steer does NOT kill in-flight native tools and yields immediately when all active tools finish", async () => {
    const { ctx } = makeMockCtx()
    let cancelCount = 0
    let emitUpdate!: (sid: string, update: any) => void
    let rejectPrimary!: (err: Error) => void

    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-parity-test", undefined, {
      createProc: ({ onUpdate }) => {
        emitUpdate = onUpdate!
        return {
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-tool-optb" }),
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          prompt: async (_sid: string) => {
            // Start two parallel native tools
            onUpdate?.("acp-tool-optb", {
              sessionUpdate: "tool_call",
              toolCallId: "native_1",
              name: "run_command",
              status: "in_progress",
              rawInput: { CommandLine: "echo one" },
            })
            onUpdate?.("acp-tool-optb", {
              sessionUpdate: "tool_call",
              toolCallId: "native_2",
              name: "run_command",
              status: "in_progress",
              rawInput: { CommandLine: "echo two" },
            })
            return await new Promise((_resolve, reject) => {
              rejectPrimary = reject
            })
          },
          notifyCancel: () => {
            cancelCount++
            // Simulate ACP server rejecting on cancel (must still finalize cleanly as steer_yield)
            rejectPrimary?.(new Error("cancelled"))
          },
          cancel: async () => true,
          closeSession: async () => {},
          dispose: async () => {},
        } as any
      },
    })

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res1 = await lm.doStream({
      headers: { "x-opencode-session-id": "ses-tool-b" },
      prompt: [{ role: "user", content: [{ type: "text", text: "run commands" }] }],
    } as any)
    const parts1Promise = readAllParts(res1.stream)

    await new Promise((r) => setTimeout(r, 15))
    // User sends steer while BOTH native tools are running -> MUST NOT cancel yet!
    bridge.handleInboxEnqueued("ses-tool-b", "msg_s_tool", {
      type: "user",
      delivery: "steer",
      payload: { text: "stop after these commands" },
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(cancelCount).toBe(0)

    // Tool 1 finishes, Tool 2 still running -> MUST STILL NOT cancel!
    emitUpdate("acp-tool-optb", {
      sessionUpdate: "tool_call_update",
      toolCallId: "native_1",
      status: "completed",
      content: [{ type: "text", text: "one" }],
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(cancelCount).toBe(0)

    // Tool 2 finishes -> activeNativeTools hits 0 -> MUST cancel immediately!
    emitUpdate("acp-tool-optb", {
      sessionUpdate: "tool_call_update",
      toolCallId: "native_2",
      status: "completed",
      content: [{ type: "text", text: "two" }],
    })

    const parts1 = await parts1Promise
    expect(cancelCount).toBe(1)
    expect(parts1.some((p) => p.type === "error")).toBe(false)
    expect(parts1.some((p) => p.type === "finish" && p.finishReason.unified === "stop" && p.finishReason.raw === "steer_yield")).toBe(true)
    // Both completed tool results were preserved before yielding
    const results = parts1.filter((p) => p.type === "tool-result")
    expect(results).toHaveLength(2)
    expect(results.every((r) => !r.isError)).toBe(true)
    await bridge.disposeAll()
  })

  test("backgrounded native tool (model resumed streaming) does NOT block user steer yield and closes cleanly without error", async () => {
    const { ctx } = makeMockCtx()
    let cancelCount = 0
    let emitUpdate!: (sid: string, update: any) => void
    let rejectPrimary!: (err: Error) => void

    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-parity-test", undefined, {
      createProc: ({ onUpdate }) => {
        emitUpdate = onUpdate!
        return {
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-bg-steer" }),
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          prompt: async (_sid: string) => {
            onUpdate?.("acp-bg-steer", {
              sessionUpdate: "tool_call",
              toolCallId: "bg_cmd_1",
              name: "run_command",
              status: "in_progress",
              rawInput: { CommandLine: "curl -O large-model.tar.bz2" },
            })
            return await new Promise((_resolve, reject) => {
              rejectPrimary = reject
            })
          },
          notifyCancel: () => {
            cancelCount++
            rejectPrimary?.(new Error("cancelled"))
          },
          cancel: async () => true,
          closeSession: async () => {},
          dispose: async () => {},
        } as any
      },
    })

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res1 = await lm.doStream({
      headers: { "x-opencode-session-id": "ses-bg-steer" },
      prompt: [{ role: "user", content: [{ type: "text", text: "download models" }] }],
    } as any)
    const parts1Promise = readAllParts(res1.stream)

    await new Promise((r) => setTimeout(r, 15))
    // Model moves on to next step while bg_cmd_1 stays in_progress -> bg_cmd_1 is backgrounded
    emitUpdate("acp-bg-steer", {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Download is running in background, continuing..." },
    })

    // User sends steer -> MUST yield immediately without waiting for bg_cmd_1!
    bridge.handleInboxEnqueued("ses-bg-steer", "msg_bg_steer", {
      type: "user",
      delivery: "steer",
      payload: { text: "use main model first" },
    })

    const parts1 = await parts1Promise
    expect(cancelCount).toBe(1)
    expect(parts1.some((p) => p.type === "error")).toBe(false)
    expect(parts1.some((p) => p.type === "finish" && p.finishReason.unified === "stop" && p.finishReason.raw === "steer_yield")).toBe(true)
    const bgResult = parts1.find((p) => p.type === "tool-result" && p.toolCallId === "bg_cmd_1") as any
    expect(bgResult).toBeDefined()
    expect(bgResult.isError).toBe(false)
    expect(bgResult.result?.status).toBe("running_in_background")
    await bridge.disposeAll()
  })

  test("steer while both a backgrounded tool and a new foreground tool are open waits only for the foreground tool", async () => {
    const { ctx } = makeMockCtx()
    let cancelCount = 0
    let emitUpdate!: (sid: string, update: any) => void
    let rejectPrimary!: (err: Error) => void

    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-parity-test", undefined, {
      createProc: ({ onUpdate }) => {
        emitUpdate = onUpdate!
        return {
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-bg-fg-steer" }),
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          prompt: async (_sid: string) => {
            onUpdate?.("acp-bg-fg-steer", {
              sessionUpdate: "tool_call",
              toolCallId: "bg_cmd_2",
              name: "run_command",
              status: "in_progress",
              rawInput: { CommandLine: "long-download" },
            })
            return await new Promise((_resolve, reject) => {
              rejectPrimary = reject
            })
          },
          notifyCancel: () => {
            cancelCount++
            rejectPrimary?.(new Error("cancelled"))
          },
          cancel: async () => true,
          closeSession: async () => {},
          dispose: async () => {},
        } as any
      },
    })

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res1 = await lm.doStream({
      headers: { "x-opencode-session-id": "ses-bg-fg-steer" },
      prompt: [{ role: "user", content: [{ type: "text", text: "download and read" }] }],
    } as any)
    const parts1Promise = readAllParts(res1.stream)

    await new Promise((r) => setTimeout(r, 15))
    // Model resumes streaming (bg_cmd_2 -> background), then starts a foreground read_file
    emitUpdate("acp-bg-fg-steer", {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Reading config while download runs..." },
    })
    emitUpdate("acp-bg-fg-steer", {
      sessionUpdate: "tool_call",
      toolCallId: "fg_read_1",
      name: "read_file",
      status: "in_progress",
      rawInput: { Path: "/tmp/config.yaml" },
    })

    // User sends steer while fg_read_1 is running -> MUST defer until fg_read_1 finishes
    bridge.handleInboxEnqueued("ses-bg-fg-steer", "msg_bg_fg_steer", {
      type: "user",
      delivery: "steer",
      payload: { text: "switch model" },
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(cancelCount).toBe(0)

    // fg_read_1 finishes while bg_cmd_2 is STILL running -> MUST yield immediately!
    emitUpdate("acp-bg-fg-steer", {
      sessionUpdate: "tool_call_update",
      toolCallId: "fg_read_1",
      status: "completed",
      content: [{ type: "text", text: "ok" }],
    })

    const parts1 = await parts1Promise
    expect(cancelCount).toBe(1)
    expect(parts1.some((p) => p.type === "error")).toBe(false)
    expect(parts1.some((p) => p.type === "finish" && p.finishReason.unified === "stop" && p.finishReason.raw === "steer_yield")).toBe(true)
    const fgResult = parts1.find((p) => p.type === "tool-result" && p.toolCallId === "fg_read_1") as any
    const bgResult = parts1.find((p) => p.type === "tool-result" && p.toolCallId === "bg_cmd_2") as any
    expect(fgResult?.isError).toBe(false)
    expect(bgResult?.isError).toBe(false)
    expect(bgResult?.result?.status).toBe("running_in_background")
    await bridge.disposeAll()
  })

  test("backgrounded native tool settles in Step 1 before oc MCP relay split and never emits orphan tool-result in Step 2", async () => {
    const { ctx } = makeMockCtx()
    let relayUrl = ""
    let relayAuth = ""
    let emitUpdate!: (sid: string, update: any) => void

    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-parity-test", undefined, {
      createProc: ({ onUpdate }) => {
        emitUpdate = onUpdate!
        return {
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async ({ mcpServers }: any) => {
            relayUrl = mcpServers[0]?.url ?? ""
            relayAuth = mcpServers[0]?.headers?.[0]?.value ?? ""
            return { sessionId: "acp-bg-relay-split" }
          },
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          prompt: async () => {
            // 1. Native daemon/async command starts in Step 1 without terminal update
            onUpdate?.("acp-bg-relay-split", {
              sessionUpdate: "tool_call",
              toolCallId: "call_bg_daemon",
              name: "run_command",
              status: "in_progress",
              rawInput: { CommandLine: "python3 -m http.server 18921", IsDaemon: true },
            })
            // 2. Model resumes thinking -> promotes call_bg_daemon into backgroundNativeTools
            onUpdate?.("acp-bg-relay-split", {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: "Server is up in background, calling oc execute..." },
            })
            // 3. Model invokes a relayed OpenCode MCP tool, splitting into Step 2
            const res = await fetch(relayUrl, {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: relayAuth },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 11,
                method: "tools/call",
                params: { name: "execute", arguments: { code: "1+1" } },
              }),
            })
            await res.json()
            // 4. In Step 2, manage_task kills the daemon and ACP emits late terminal update for call_bg_daemon
            onUpdate?.("acp-bg-relay-split", {
              sessionUpdate: "tool_call",
              toolCallId: "call_kill_daemon",
              name: "manage_task",
              status: "completed",
              rawInput: { Action: "kill", TaskId: "task-1" },
            })
            onUpdate?.("acp-bg-relay-split", {
              sessionUpdate: "tool_call_update",
              toolCallId: "call_bg_daemon",
              status: "completed",
              content: [{ type: "text", text: "killed" }],
            })
            onUpdate?.("acp-bg-relay-split", {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Done." },
            })
            return { stopReason: "end_turn" }
          },
          notifyCancel: () => {},
          cancel: async () => true,
          closeSession: async () => {},
          dispose: async () => {},
        } as any
      },
    })

    bridge.updateContextSnapshot("ses-bg-relay", {
      systemText: "",
      agent: "build",
      tools: { execute: { description: "Run JS", input: { type: "object", properties: {} } } },
    })

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const step1 = await lm.doStream({
      headers: { "x-opencode-session-id": "ses-bg-relay" },
      prompt: [{ role: "user", content: [{ type: "text", text: "start server and test" }] }],
    } as any)
    const parts1 = await readAllParts(step1.stream)

    // Step 1 MUST settle call_bg_daemon as running_in_background before finishing with tool-calls
    const bgCallIdx = parts1.findIndex((p) => p.type === "tool-call" && p.toolCallId === "call_bg_daemon")
    const bgResultIdx = parts1.findIndex((p) => p.type === "tool-result" && p.toolCallId === "call_bg_daemon")
    const finish1Idx = parts1.findIndex((p) => p.type === "finish")
    expect(bgCallIdx).toBeGreaterThanOrEqual(0)
    expect(bgResultIdx).toBeGreaterThan(bgCallIdx)
    expect(finish1Idx).toBeGreaterThan(bgResultIdx)
    expect((parts1[bgResultIdx] as any).isError).toBe(false)
    expect((parts1[bgResultIdx] as any).result?.status).toBe("running_in_background")

    const relayedCall = parts1.find((p) => p.type === "tool-call" && p.toolName === "execute") as any
    expect(relayedCall).toBeDefined()
    expect(relayedCall.providerExecuted).toBe(false)

    // Simulate a late update arriving in the gap between Step 1 close and Step 2 open
    emitUpdate("acp-bg-relay-split", {
      sessionUpdate: "tool_call_update",
      toolCallId: "call_bg_daemon",
      status: "failed",
      content: [{ type: "text", text: "late gap update" }],
    })

    // Step 2: OpenCode returns relayed tool result
    const step2 = await lm.doStream({
      headers: { "x-opencode-session-id": "ses-bg-relay" },
      prompt: [
        { role: "user", content: [{ type: "text", text: "start server and test" }] },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: relayedCall.toolCallId,
              toolName: "execute",
              output: { type: "text", value: "2" },
            },
          ],
        },
      ],
    } as any)
    const parts2 = await readAllParts(step2.stream)

    // Step 2 MUST NOT emit any tool-result for call_bg_daemon (would trigger Tool result before call)
    expect(parts2.some((p) => p.toolCallId === "call_bg_daemon")).toBe(false)
    // Every tool-result in Step 2 must have a matching tool-call earlier in Step 2
    const seenStep2Calls = new Set<string>()
    for (const part of parts2 as any[]) {
      if (part.type === "tool-call") seenStep2Calls.add(part.toolCallId)
      if (part.type === "tool-result") expect(seenStep2Calls.has(part.toolCallId)).toBe(true)
    }
    expect(parts2.some((p) => p.type === "text-delta" && p.delta === "Done.")).toBe(true)
    expect(parts2.some((p) => p.type === "finish" && p.finishReason.unified === "stop")).toBe(true)
    await bridge.disposeAll()
  })

  test("backgrounded native tool that stays alive past oc MCP relay split does not trigger orphan tool-result at turn end", async () => {
    const { ctx } = makeMockCtx()
    let relayUrl = ""
    let relayAuth = ""

    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-parity-test", undefined, {
      createProc: ({ onUpdate }) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async ({ mcpServers }: any) => {
            relayUrl = mcpServers[0]?.url ?? ""
            relayAuth = mcpServers[0]?.headers?.[0]?.value ?? ""
            return { sessionId: "acp-bg-relay-end" }
          },
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          prompt: async () => {
            onUpdate?.("acp-bg-relay-end", {
              sessionUpdate: "tool_call",
              toolCallId: "call_bg_long",
              name: "run_command",
              status: "in_progress",
              rawInput: { CommandLine: "long-runner.py", WaitMsBeforeAsync: 10000 },
            })
            onUpdate?.("acp-bg-relay-end", {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: "Command backgrounded, checking state via oc..." },
            })
            const res = await fetch(relayUrl, {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: relayAuth },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 12,
                method: "tools/call",
                params: { name: "execute", arguments: { code: "ok" } },
              }),
            })
            await res.json()
            // Turn ends without call_bg_long ever reporting a terminal update
            onUpdate?.("acp-bg-relay-end", {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Waiting on background run." },
            })
            return { stopReason: "end_turn" }
          },
          notifyCancel: () => {},
          cancel: async () => true,
          closeSession: async () => {},
          dispose: async () => {},
        }) as any,
    })

    bridge.updateContextSnapshot("ses-bg-relay-end", {
      systemText: "",
      agent: "build",
      tools: { execute: { description: "Run JS", input: { type: "object", properties: {} } } },
    })

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const step1 = await lm.doStream({
      headers: { "x-opencode-session-id": "ses-bg-relay-end" },
      prompt: [{ role: "user", content: [{ type: "text", text: "run job" }] }],
    } as any)
    const parts1 = await readAllParts(step1.stream)
    const bgResult1 = parts1.find((p) => p.type === "tool-result" && p.toolCallId === "call_bg_long") as any
    expect(bgResult1?.isError).toBe(false)
    expect(bgResult1?.result?.status).toBe("running_in_background")

    const relayedCall = parts1.find((p) => p.type === "tool-call" && p.toolName === "execute") as any
    expect(relayedCall).toBeDefined()

    const step2 = await lm.doStream({
      headers: { "x-opencode-session-id": "ses-bg-relay-end" },
      prompt: [
        { role: "user", content: [{ type: "text", text: "run job" }] },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: relayedCall.toolCallId,
              toolName: "execute",
              output: { type: "text", value: "ok" },
            },
          ],
        },
      ],
    } as any)
    const parts2 = await readAllParts(step2.stream)

    // Step 2's finalizeTurnStop -> finishUnconfirmedNativeTools MUST NOT re-emit call_bg_long
    expect(parts2.some((p) => p.type === "tool-result")).toBe(false)
    expect(parts2.some((p) => p.type === "text-delta" && p.delta === "Waiting on background run.")).toBe(true)
    expect(parts2.some((p) => p.type === "finish" && p.finishReason.unified === "stop")).toBe(true)
    await bridge.disposeAll()
  })

  test("synthetic wait/timer steer does NOT interrupt an active user turn; cancelled user steer clears deferred yield", async () => {
    const { ctx } = makeMockCtx()
    let cancelCount = 0
    let emitUpdate!: (sid: string, update: any) => void
    let releasePrimary!: () => void
    const primaryGate = new Promise<void>((r) => {
      releasePrimary = r
    })

    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-parity-test", undefined, {
      createProc: ({ onUpdate }) => {
        emitUpdate = onUpdate!
        return {
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-syn" }),
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          prompt: async () => {
            onUpdate?.("acp-syn", {
              sessionUpdate: "tool_call",
              toolCallId: "native_syn",
              name: "run_command",
              status: "in_progress",
              rawInput: { CommandLine: "echo work" },
            })
            await primaryGate
            return { stopReason: "end_turn" }
          },
          notifyCancel: () => {
            cancelCount++
          },
          cancel: async () => true,
          closeSession: async () => {},
          dispose: async () => {},
        } as any
      },
    })

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const r1 = await lm.doStream({
      headers: { "x-opencode-session-id": "ses-syn" },
      prompt: [{ role: "user", content: [{ type: "text", text: "active task" }] }],
    } as any)
    const p1 = readAllParts(r1.stream)
    await new Promise((r) => setTimeout(r, 15))

    // Synthetic wait timer fires mid-turn with delivery: "steer" -> must NEVER cancel active user turn
    bridge.handleInboxEnqueued("ses-syn", "msg_timer_1", {
      type: "synthetic",
      delivery: "steer",
      payload: { text: "<openchamber-wait>15 min fired</openchamber-wait>" },
    })

    // User enqueues a steer while tool runs, then cancels it before tool finishes -> must NOT cancel
    bridge.handleInboxEnqueued("ses-syn", "msg_user_cancel", {
      type: "user",
      delivery: "steer",
      payload: { text: "oops nevermind" },
    })
    bridge.handleInboxCancelled("ses-syn", "msg_user_cancel")

    emitUpdate("acp-syn", {
      sessionUpdate: "tool_call_update",
      toolCallId: "native_syn",
      status: "completed",
      content: [{ type: "text", text: "done" }],
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(cancelCount).toBe(0)

    releasePrimary()
    const parts = await p1
    expect(cancelCount).toBe(0)
    expect(parts.some((p) => p.type === "finish" && p.finishReason.raw === "end_turn")).toBe(true)
    await bridge.disposeAll()
  })

  test("steer defers while permission assert is pending and yields once permission finishes", async () => {
    let releasePerm!: () => void
    const permGate = new Promise<void>((r) => {
      releasePerm = r
    })
    const { ctx } = makeMockCtx({
      sessionInfo: {
        "ses-perm-steer": {
          id: "ses-perm-steer",
          location: { directory: "/tmp/acp-parity-test" },
          permissions: [{ action: "shell", resource: "*", effect: "ask" }],
        },
      },
      onPermissionAssert: () => permGate,
    })

    let cancelCount = 0
    let cancelled = false
    let resolvePrimary: ((res: any) => void) | undefined

    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-parity-test", undefined, {
      createProc: ({ onPermissionRequest }) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-ps" }),
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          prompt: async () => {
            await onPermissionRequest?.({
              toolCall: { name: "run_command", kind: "execute", title: "echo hi" },
              options: [{ optionId: "allow_once", kind: "allow_once" }],
            })
            if (cancelled) return { stopReason: "cancelled" }
            return await new Promise((resolve) => {
              resolvePrimary = resolve
            })
          },
          notifyCancel: () => {
            cancelCount++
            cancelled = true
            resolvePrimary?.({ stopReason: "cancelled" })
          },
          cancel: async () => true,
          closeSession: async () => {},
          dispose: async () => {},
        }) as any,
    })

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const r1 = await lm.doStream({
      headers: { "x-opencode-session-id": "ses-perm-steer" },
      prompt: [{ role: "user", content: [{ type: "text", text: "run check" }] }],
    } as any)
    const p1 = readAllParts(r1.stream)

    await new Promise((r) => setTimeout(r, 15))
    // Enqueue steer while permission assert is still blocked -> MUST defer!
    bridge.handleInboxEnqueued("ses-perm-steer", "msg_s1", {
      type: "user",
      delivery: "steer",
      payload: { text: "steered while waiting permission" },
    })
    await new Promise((r) => setTimeout(r, 15))
    expect(cancelCount).toBe(0)

    // Releasing permission immediately triggers the deferred yield (no active native tool)!
    releasePerm()
    const parts = await p1
    expect(cancelCount).toBe(1)
    expect(parts.some((p) => p.type === "finish" && p.finishReason.raw === "cancelled")).toBe(true)
    await bridge.disposeAll()
  })
})

describe("P1: Agent permissions alignment, auxiliary request isolation, and lifecycle events", () => {
  afterEach(() => resetSharedCatalogForTests())

  test("mapAgyToolToOpenCodePermissionAction maps native agy tools to standard OpenCode actions", () => {
    expect(mapAgyToolToOpenCodePermissionAction("edit_file", "edit")).toBe("edit")
    expect(mapAgyToolToOpenCodePermissionAction("write_to_file")).toBe("edit")
    expect(mapAgyToolToOpenCodePermissionAction("run_command", "execute")).toBe("shell")
    expect(mapAgyToolToOpenCodePermissionAction("read_file", "read")).toBe("read")
    expect(mapAgyToolToOpenCodePermissionAction("grep_search", "search")).toBe("grep")
    expect(mapAgyToolToOpenCodePermissionAction("find_by_name")).toBe("glob")
    expect(mapAgyToolToOpenCodePermissionAction("read_url_content", "fetch")).toBe("webfetch")
  })

  test("restrictive session permissions force default/plan mode and route native tools to ctx.permission.assert", async () => {
    const { ctx, assertedPermissions } = makeMockCtx({
      sessionInfo: {
        "ses-safe": {
          id: "ses-safe",
          location: { directory: "/tmp/acp-parity-test" },
          permissions: [{ action: "shell", resource: "*", effect: "ask" }],
        },
      },
      onPermissionAssert: async (input) => {
        if (input.action === "shell") throw new Error("Denied by user")
      },
    })
    const appliedModes: string[] = []
    let permOutcome: any
    let ocRelayPermOutcome: any

    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-parity-test", undefined, {
      createProc: ({ onPermissionRequest }) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-safe" }),
          setModel: async () => {},
          setMode: async (_sid: string, mode: string) => {
            appliedModes.push(mode)
          },
          setConfigOption: async () => {},
          prompt: async () => {
            ocRelayPermOutcome = await onPermissionRequest?.({
              toolCall: {
                name: "call_mcp_tool",
                rawInput: { ServerName: "oc", ToolName: "openchamber_render" },
              },
              options: [
                { optionId: "allow_once", kind: "allow_once" },
                { optionId: "deny_once", kind: "reject_once" },
              ],
            })
            permOutcome = await onPermissionRequest?.({
              toolCall: {
                name: "run_command",
                kind: "execute",
                title: "rm -rf /",
              },
              options: [
                { optionId: "allow_once", kind: "allow_once" },
                { optionId: "deny_once", kind: "reject_once" },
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

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      headers: { "x-opencode-session-id": "ses-safe", "x-opencode-agent": "build" },
      prompt: [{ role: "user", content: [{ type: "text", text: "test" }] }],
    } as any)
    await readAllParts(res.stream)

    // Mode "default" MUST actually be applied (old code skipped mode === "default")
    expect(appliedModes).toContain("default")
    // Relayed "oc" lazy wrapper was auto-allowed without asserting
    expect(ocRelayPermOutcome).toEqual({ outcome: "selected", optionId: "allow_once" })
    // Native run_command asserted OpenCode action "shell" and got denied
    expect(assertedPermissions).toHaveLength(1)
    expect(assertedPermissions[0].action).toBe("shell")
    expect(permOutcome).toEqual({ outcome: "selected", optionId: "deny_once" })
    await bridge.disposeAll()
  })

  test("auxiliary requests (generate, compaction, title) stay isolated from live primary session", async () => {
    const { ctx } = makeMockCtx()
    const createdProcs: any[] = []

    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-parity-test", undefined, {
      createProc: ({ onUpdate, onPermissionRequest }) => {
        const idx = createdProcs.length
        const rec = { idx, disposed: false, mcpServers: null as any, permOutcome: null as any }
        createdProcs.push(rec)
        return {
          get isClosed() {
            return rec.disposed
          },
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async ({ mcpServers }: any) => {
            rec.mcpServers = mcpServers
            return { sessionId: `acp-proc-${idx}` }
          },
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          prompt: async (sid: string) => {
            if (idx === 1) {
              rec.permOutcome = await onPermissionRequest?.({
                toolCall: { name: "edit_file" },
                options: [{ optionId: "allow_once", kind: "allow_once" }],
              })
            }
            onUpdate?.(sid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: idx === 0 ? "Primary reply" : "Aux summary" },
            })
            return { stopReason: "end_turn" }
          },
          notifyCancel: () => {},
          cancel: async () => true,
          closeSession: async () => {},
          dispose: async () => {
            rec.disposed = true
          },
        } as any
      },
    })

    const lm = bridge.createLanguageModel("gemini-4-neon")
    // 1. Primary turn establishes live session acp-proc-0
    const p1 = await lm.doStream({
      headers: { "x-opencode-session-id": "ses-main", "x-opencode-request-kind": "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    } as any)
    await readAllParts(p1.stream)
    expect(bridge.getState("ses-main").acpSessionId).toBe("acp-proc-0")

    // 2. Auxiliary generate (/btw) runs on a throwaway proc (zero MCP servers, cancels permissions, disposes after)
    const aux = await lm.doStream({
      headers: { "x-opencode-session-id": "ses-main", "x-opencode-request-kind": "generate" },
      prompt: [
        { role: "system", content: "Summarize briefly." },
        { role: "user", content: [{ type: "text", text: "btw what is X?" }] },
      ],
    } as any)
    const auxParts = await readAllParts(aux.stream)
    expect(auxParts.some((p) => p.type === "text-delta" && p.delta === "Aux summary")).toBe(true)
    expect(createdProcs).toHaveLength(2)
    expect(createdProcs[1].mcpServers).toEqual([])
    expect(createdProcs[1].permOutcome).toEqual({ outcome: "cancelled" })
    expect(createdProcs[1].disposed).toBe(true)
    // Primary session remained intact!
    expect(bridge.getState("ses-main").acpSessionId).toBe("acp-proc-0")

    // 3. Auxiliary title returns immediate fallback without spawning a 3rd proc
    const titleRes = await lm.doStream({
      headers: { "x-opencode-session-id": "ses-main", "x-opencode-request-kind": "title" },
      prompt: [{ role: "user", content: [{ type: "text", text: "Fix Vulkan CTS timeout" }] }],
    } as any)
    const titleParts = await readAllParts(titleRes.stream)
    expect(createdProcs).toHaveLength(2)
    expect(titleParts.some((p) => p.type === "text-delta" && p.delta === "Fix Vulkan CTS timeout")).toBe(true)

    expect(buildAuxiliaryPromptBlocks([{ role: "system", content: "Rule" }, { role: "user", content: [{ type: "text", text: "Q" }] }] as any)).toHaveLength(2)
    await bridge.disposeAll()
  })

  test("forked session natively calls forkSession from parent acpSessionId and deleteSession purges cold storage", async () => {
    const { ctx, store } = makeMockCtx({
      initialStorage: {
        "antigravity-acp:session:ses-parent": "acp-parent-id",
        "antigravity-acp:session:ses-cold": "acp-cold-id",
        "antigravity-acp:checkpoints:ses-cold": [
          { fingerprint: "fp1", acpSessionId: "acp-cold-fork", createdAt: 1 },
        ],
      },
    })
    const forkedFrom: string[] = []
    const cleaned: string[][] = []

    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-parity-test", undefined, {
      cleanConversations: (ids) => {
        cleaned.push([...ids])
      },
      createProc: () =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-new" }),
          forkSession: async ({ sessionId }: any) => {
            forkedFrom.push(sessionId)
            return { sessionId: `fork-of-${sessionId}` }
          },
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          prompt: async () => ({ stopReason: "end_turn" }),
          notifyCancel: () => {},
          cancel: async () => true,
          closeSession: async () => {},
          dispose: async () => {},
        }) as any,
    })

    // Forked OpenCode child inherits parent's acpSessionId natively
    bridge.handleSessionForked("ses-child", "ses-parent")
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      headers: { "x-opencode-session-id": "ses-child" },
      prompt: [{ role: "user", content: [{ type: "text", text: "continue on fork" }] }],
    } as any)
    await readAllParts(res.stream)
    expect(forkedFrom).toEqual(["acp-parent-id"])
    expect(bridge.getState("ses-child").acpSessionId).toBe("fork-of-acp-parent-id")

    // Deleting a cold session (not loaded in memory) still purges storage and cleans checkpoint conversations
    expect(bridge.hasSession("ses-cold")).toBe(false)
    await bridge.deleteSession("ses-cold")
    expect(store.has("antigravity-acp:session:ses-cold")).toBe(false)
    expect(store.has("antigravity-acp:checkpoints:ses-cold")).toBe(false)
    expect(cleaned.flat()).toContain("acp-cold-fork")

    await bridge.disposeAll()
  })
})

describe("Audit fixes: continuation steer races, setup-window steer, mid-turn worktree move, tool gating & aux guards", () => {
  afterEach(() => resetSharedCatalogForTests())

  test("promoted continuation steer rejecting AFTER primary prompt already resolved finalizes cleanly without hanging", async () => {
    const { ctx } = makeMockCtx()
    let relayUrl = ""
    let relayAuth = ""
    let rejectSteer!: (err: Error) => void
    let promptIdx = 0

    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-parity-test", undefined, {
      createProc: ({ onUpdate }) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async ({ mcpServers }: any) => {
            relayUrl = mcpServers[0]?.url ?? ""
            relayAuth = mcpServers[0]?.headers?.[0]?.value ?? ""
            return { sessionId: "acp-race" }
          },
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          prompt: async (sid: string) => {
            promptIdx++
            if (promptIdx === 1) {
              const res = await fetch(relayUrl, {
                method: "POST",
                headers: { "Content-Type": "application/json", Authorization: relayAuth },
                body: JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method: "tools/call",
                  params: { name: "execute", arguments: { code: "1" } },
                }),
              })
              await res.json()
              await new Promise((r) => setTimeout(r, 15))
              onUpdate?.(sid, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Primary done" },
              })
              return { stopReason: "end_turn" }
            }
            return new Promise((_resolve, reject) => {
              rejectSteer = reject
            })
          },
          notifyCancel: () => {},
          cancel: async () => true,
          closeSession: async () => {},
          dispose: async () => {},
        }) as any,
    })

    bridge.updateContextSnapshot("ses-race", {
      systemText: "",
      agent: "build",
      tools: { execute: { description: "Run JS", input: { type: "object", properties: {} } } },
    })

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const r1 = await lm.doStream({
      headers: { "x-opencode-session-id": "ses-race" },
      prompt: [{ role: "user", content: [{ type: "text", text: "go" }] }],
    } as any)
    const parts1 = await readAllParts(r1.stream)
    const tc = parts1.find((p) => p.type === "tool-call")
    expect(tc?.toolName).toBe("execute")

    // Step 2: OpenCode returns tool result AND already-promoted steer message above Step 2
    const r2 = await lm.doStream({
      headers: { "x-opencode-session-id": "ses-race" },
      prompt: [
        { role: "user", content: [{ type: "text", text: "go" }] },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: tc.toolCallId,
              toolName: "execute",
              output: { type: "text", value: "ok" },
            },
          ],
        },
        { role: "user", content: [{ type: "text", text: "promoted steer during tool" }] },
      ],
    } as any)
    const parts2Promise = readAllParts(r2.stream)

    // Wait for primary prompt to resolve FIRST, then reject continuation steer -> must NOT hang!
    await new Promise((r) => setTimeout(r, 35))
    rejectSteer(new Error("concurrent prompt unsupported"))

    const parts2 = await Promise.race([
      parts2Promise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Stream hung after continuation steer rejection!")), 1000),
      ),
    ])
    expect(parts2.some((p) => p.type === "finish" && p.finishReason.unified === "stop")).toBe(true)
    await bridge.disposeAll()
  })

  test("user steer arriving during ensureAcpSession setup yields cleanly on first thought/text chunk", async () => {
    const { ctx } = makeMockCtx()
    let releaseSetup!: () => void
    const setupGate = new Promise<void>((r) => {
      releaseSetup = r
    })
    let cancelCount = 0
    let resolvePrompt!: (res: any) => void

    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-parity-test", undefined, {
      createProc: ({ onUpdate }) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => {
            await setupGate
            return { sessionId: "acp-setup-steer" }
          },
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          prompt: async () => {
            setTimeout(() => {
              onUpdate?.("acp-setup-steer", {
                sessionUpdate: "agent_thought_chunk",
                content: { type: "text", text: "Thinking..." },
              })
            }, 10)
            return await new Promise((resolve) => {
              resolvePrompt = resolve
            })
          },
          notifyCancel: () => {
            cancelCount++
            resolvePrompt?.({ stopReason: "cancelled" })
          },
          cancel: async () => true,
          closeSession: async () => {},
          dispose: async () => {},
        }) as any,
    })

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const streamPromise = lm.doStream({
      headers: { "x-opencode-session-id": "ses-setup-steer" },
      prompt: [{ role: "user", content: [{ type: "text", text: "first" }] }],
    } as any)

    // Steer arrives while ensureAcpSession is still awaiting newSession
    await new Promise((r) => setTimeout(r, 15))
    bridge.handleInboxEnqueued("ses-setup-steer", "msg_early_steer", {
      type: "user",
      delivery: "steer",
      payload: { text: "pivot immediately" },
    })
    expect(cancelCount).toBe(0)

    releaseSetup()
    const res1 = await streamPromise
    const parts1 = await readAllParts(res1.stream)
    expect(cancelCount).toBe(1)
    expect(parts1.some((p) => p.type === "finish" && p.finishReason.raw === "cancelled")).toBe(true)
    await bridge.disposeAll()
  })

  test("mid-turn session.moved respawns proc in new worktree on next turn and hands off context", async () => {
    let currentDir = "/tmp/repo-main"
    const { ctx } = makeMockCtx()
    ctx.session.get = ({ sessionID }: { sessionID: string }) =>
      Effect.succeed({
        data: {
          id: sessionID,
          location: { directory: currentDir },
        },
      })

    const spawnedCwds: string[] = []
    const receivedPrompts: any[] = []
    let releaseTurn1!: () => void
    const turn1Gate = new Promise<void>((r) => {
      releaseTurn1 = r
    })

    const bridge = new SessionBridgeManager(ctx, "/tmp/repo-main", undefined, {
      createProc: ({ cwd }) => {
        spawnedCwds.push(cwd)
        let closed = false
        return {
          get isClosed() {
            return closed
          },
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: `acp-${spawnedCwds.length}` }),
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          prompt: async (_sid: string, blocks: any[]) => {
            receivedPrompts.push(blocks)
            if (receivedPrompts.length === 1) await turn1Gate
            return { stopReason: "end_turn" }
          },
          notifyCancel: () => {},
          cancel: async () => true,
          closeSession: async () => {},
          dispose: async () => {
            closed = true
          },
        } as any
      },
    })

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const r1 = await lm.doStream({
      headers: { "x-opencode-session-id": "ses-move" },
      prompt: [{ role: "user", content: [{ type: "text", text: "move me to worktree" }] }],
    } as any)
    const p1 = readAllParts(r1.stream)
    await new Promise((r) => setTimeout(r, 15))

    // Move happens MID-TURN while activeTurn is running!
    currentDir = "/tmp/repo-worktree-feat"
    await bridge.handleSessionMoved("ses-move", currentDir)
    expect(spawnedCwds).toEqual(["/tmp/repo-main"])

    releaseTurn1()
    await p1

    // Next turn MUST respawn agy acp in `/tmp/repo-worktree-feat` with text handoff!
    const r2 = await lm.doStream({
      headers: { "x-opencode-session-id": "ses-move" },
      prompt: [
        { role: "user", content: [{ type: "text", text: "move me to worktree" }] },
        {
          role: "assistant",
          content: [{ type: "text", text: "Moved." }],
          providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
        },
        { role: "user", content: [{ type: "text", text: "check git status" }] },
      ],
    } as any)
    await readAllParts(r2.stream)
    expect(spawnedCwds).toEqual(["/tmp/repo-main", "/tmp/repo-worktree-feat"])
    expect(JSON.stringify(receivedPrompts[1])).toContain("Historical conversation context")
    expect(JSON.stringify(receivedPrompts[1])).toContain("check git status")
    await bridge.disposeAll()
  })

  test("filterGatedOpenChamberTools mirrors OpenChamber review + report/workflow_answer gating", () => {
    const allTools = {
      execute: { description: "js", input: {} },
      openchamber_render: { description: "ui", input: {} },
      openchamber_report: { description: "rep", input: {} },
      openchamber_workflow_answer: { description: "wf", input: {} },
      review_read: { description: "rr", input: {} },
      review_submit: { description: "rs", input: {} },
    }

    // Normal session without explicit allow permissions: strips report, workflow_answer, review_read, review_submit
    const normal = filterGatedOpenChamberTools(allTools, { agent: "build", permissions: [] })
    expect(Object.keys(normal).sort()).toEqual(["execute", "openchamber_render"])

    // Managed session with explicit allow for report & workflow_answer
    const managed = filterGatedOpenChamberTools(allTools, {
      agent: "build",
      permissions: [
        { action: "openchamber_report", resource: "*", effect: "allow" },
        { action: "openchamber_workflow_answer", resource: "*", effect: "allow" },
      ],
    })
    expect(Object.keys(managed).sort()).toEqual([
      "execute",
      "openchamber_render",
      "openchamber_report",
      "openchamber_workflow_answer",
    ])

    // Subagent cannot use openchamber_report even if permission says allow
    const sub = filterGatedOpenChamberTools(allTools, {
      agent: "build",
      isSubagent: true,
      permissions: [{ action: "openchamber_report", resource: "*", effect: "allow" }],
    })
    expect(Object.keys(sub).sort()).toEqual(["execute", "openchamber_render"])

    // Private review agent keeps ONLY review_read & review_submit
    const review = filterGatedOpenChamberTools(allTools, { agent: "openchamber-private-review" })
    expect(Object.keys(review).sort()).toEqual(["review_read", "review_submit"])
  })

  test("extractPermissionResources inspects rawInput command/path/url and auxiliary requests honor pre-aborted signals & API error chunks", async () => {
    expect(
      extractPermissionResources(
        { name: "run_command", title: "Run command", rawInput: { CommandLine: "git status" } },
        "Run command",
      ),
    ).toEqual(["git status"])
    expect(
      extractPermissionResources(
        { name: "edit_file", title: "Edit file", rawInput: JSON.stringify({ TargetFile: "/repo/a.ts" }) },
        "Edit file",
      ),
    ).toEqual(["/repo/a.ts"])
    expect(
      extractPermissionResources(
        { name: "read_file", title: "Read", locations: [{ path: "/repo/loc.ts" }], rawInput: { Path: "/repo/other.ts" } },
        "Read",
      ),
    ).toEqual(["/repo/loc.ts"])

    const { ctx } = makeMockCtx()
    let spawnCount = 0
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-parity-test", undefined, {
      createProc: ({ onUpdate }) => {
        spawnCount++
        return {
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-aux-err" }),
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          prompt: async (sid: string) => {
            onUpdate?.(sid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "API error (attempt 1): RESOURCE_EXHAUSTED (code 429)" },
            })
            return new Promise(() => {})
          },
          notifyCancel: () => {},
          killImmediate: () => {},
          cancel: async () => true,
          closeSession: async () => {},
          dispose: async () => {},
        } as any
      },
    })

    const lm = bridge.createLanguageModel("gemini-4-neon")
    // 1. Pre-aborted signal must NOT even spawn a proc
    const ac = new AbortController()
    ac.abort()
    const aborted = await lm.doStream({
      headers: { "x-opencode-session-id": "ses-aux", "x-opencode-request-kind": "compaction" },
      abortSignal: ac.signal,
      prompt: [{ role: "user", content: [{ type: "text", text: "compact" }] }],
    } as any)
    const abortedParts = await readAllParts(aborted.stream)
    expect(spawnCount).toBe(0)
    expect(abortedParts.some((p) => p.type === "error")).toBe(true)

    // 2. API error chunk inside auxiliary stream aborts immediately and trips pool breaker
    const errRes = await lm.doStream({
      headers: { "x-opencode-session-id": "ses-aux", "x-opencode-request-kind": "generate" },
      prompt: [{ role: "user", content: [{ type: "text", text: "btw" }] }],
    } as any)
    const errParts = await readAllParts(errRes.stream)
    expect(spawnCount).toBe(1)
    expect(errParts.some((p) => p.type === "error")).toBe(true)
    expect(bridge.isCircuitOpen()).toBe(true)

    await bridge.disposeAll()
  })
})
