import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import {
  buildDescriptors,
  buildHostMcpInstructions,
  buildUsage,
  extractToolContentText,
  isGlobalBreakerError,
  isTerminalToolStatus,
  sanitizeMcpToolName,
} from "../src/bridge-policy.js"
import {
  CatalogAndHealthStore,
  resetSharedCatalogForTests,
} from "../src/catalog-health-store.js"
import {
  buildElicitationAnswerContent,
  parseElicitationQuestions,
  parseQuestionToolResultText,
  splitMultiSelectAnswerText,
} from "../src/elicitation-bridge.js"
import { ACP_PROVIDER_ID } from "../src/history-sanitizer.js"
import { SessionBridgeManager } from "../src/session-bridge.js"

function makeStorageCtx() {
  const store = new Map<string, unknown>()
  return {
    _store: store,
    location: { directory: "/tmp/acp-deep-modules-test" },
    storage: {
      get: (k: string) => Effect.succeed(store.get(k)),
      set: (k: string, v: unknown) => Effect.sync(() => void store.set(k, v)),
      remove: (k: string) => Effect.sync(() => void store.delete(k)),
    },
    model: { list: () => Effect.succeed([]), get: () => Effect.succeed(undefined) },
    session: {
      get: () => Effect.succeed(undefined),
      update: () => Effect.void,
      synthetic: () => Effect.void,
    },
    permission: { assert: () => Effect.void },
  } as any
}

describe("v0.10.0 Deep Modules (bridge-policy, elicitation-bridge, catalog-health-store) & Heap Reclamation", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
  })

  test("bridge-policy encapsulates MCP scrubbing, host instruction synthesis, and Claude/Gemini usage normalization", () => {
    const used = new Set<string>()
    expect(sanitizeMcpToolName("my.tool/v1", used)).toBe("my_tool_v1")
    expect(sanitizeMcpToolName("my.tool:v1", used)).toBe("my_tool_v1_2")

    const { mcpDescriptors, mcpSafeToOriginal } = buildDescriptors(
      {
        [ACP_PROVIDER_ID]: { description: "self", input: {} },
        read: { description: "shadowed native read", input: {} },
        execute: { description: "Code Mode", input: { type: "object" } },
        "custom.tool": { description: "Workspace helper", input: { type: "object" } },
      },
      false,
    )
    expect(mcpDescriptors.map((d) => d.name)).toEqual(["execute", "custom_tool"])
    expect(mcpSafeToOriginal.get("custom_tool")).toBe("custom.tool")
    expect(mcpDescriptors[0]?.description).toContain("await tools.<namespace>.<tool>")

    const pureInstr = buildHostMcpInstructions({
      tools: { execute: {} },
      resources: [],
      platform: "linux",
    })
    expect(pureInstr).toContain("OpenCode Code Mode & workspace tool relay.")
    expect(pureInstr).not.toContain("openui-lang")

    const ocInstr = buildHostMcpInstructions({
      tools: { execute: {}, openchamber: {}, openchamber_secret: {} },
      resources: [{ uri: "oc://session/openchamber/pinned", name: "Pinned", text: "doc" }],
      platform: "linux",
    })
    expect(ocInstr).toContain("openui-lang")
    expect(ocInstr).toContain("openchamber_secret")
    expect(ocInstr).toContain("oc://session/openchamber/pinned")

    // Claude exclusive uncached inputTokens + cachedReadTokens normalization
    const claudeUsage = buildUsage(
      { inputTokens: 1_200, cachedReadTokens: 48_800, outputTokens: 500, thoughtTokens: 100 },
      50_000,
    )
    expect(claudeUsage.inputTokens.total).toBe(50_000)
    expect(claudeUsage.inputTokens.cacheRead).toBe(48_800)
    expect(claudeUsage.inputTokens.noCache).toBe(1_200)
    expect(claudeUsage.outputTokens.text).toBe(400)
    expect(claudeUsage.outputTokens.reasoning).toBe(100)

    expect(isGlobalBreakerError("PERMISSION_DENIED (code 403)")).toBe(true)
    expect(isGlobalBreakerError("RESOURCE_EXHAUSTED (code 429)")).toBe(false)
    expect(isTerminalToolStatus("completed")).toBe(true)
    expect(isTerminalToolStatus("in_progress")).toBe(false)
    expect(
      extractToolContentText({
        sessionUpdate: "tool_call_update",
        content: [{ type: "text", text: "line 1" }, { content: { type: "text", text: "line 2" } }],
      }),
    ).toBe("line 1\nline 2")
  })

  test("elicitation-bridge disambiguates comma-containing multi-select labels and maps custom Other answers", () => {
    const parsed = parseElicitationQuestions({
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: {
          q0: {
            type: "array",
            title: "Select target platforms",
            items: {
              oneOf: [
                { const: "linux_arm", title: "Linux (x64, ARM64)" },
                { const: "win_mac", title: "Desktop, Mobile, and Web" },
                { const: "headless", title: "Headless" },
              ],
            },
          },
          q0_other: { type: "string", title: "Other platform" },
        },
      },
    })
    expect(parsed).not.toBeNull()
    expect(parsed).toHaveLength(1)

    const split = splitMultiSelectAnswerText(
      "Linux (x64, ARM64), Custom FreeBSD Box, Desktop, Mobile, and Web",
      parsed![0]!.choices,
    )
    expect(split).toEqual([
      "Linux (x64, ARM64)",
      "Custom FreeBSD Box",
      "Desktop, Mobile, and Web",
    ])

    const fromText = parseQuestionToolResultText(
      'User has answered your questions: "Select target platforms"="Linux (x64, ARM64), Custom FreeBSD Box, Desktop, Mobile, and Web". You can now continue with the user\'s answers in mind.',
      parsed!,
    )
    const content = buildElicitationAnswerContent(parsed!, fromText)
    expect(content).toEqual({
      q0: ["linux_arm", "win_mac"],
      q0_other: "Custom FreeBSD Box",
    })
  })

  test("CatalogAndHealthStore manages live/cached catalog source, learned context limits, and bucketed circuit breakers", async () => {
    const ctx = makeStorageCtx()
    let catalogChanges = 0
    const store = new CatalogAndHealthStore({
      ctx,
      defaultCwd: "/tmp",
      platform: "linux",
      defaultContextLimit: 1_048_576,
      onCatalogChanged: () => {
        catalogChanges++
      },
      discoverModels: async () => [
        {
          id: "claude-opus-5-5",
          name: "Claude Opus 5.5",
          family: "claude-opus-5-5",
          defaultAcpModelId: "claude-opus-5-5-medium",
          variants: [{ id: "high", acpModelId: "claude-opus-5-5-high", thoughtLevel: "high" }],
        },
      ],
      queryUsage: async () => ({
        ok: true,
        groups: [],
        rawText: "",
        error: null,
        fetchedAt: Date.now(),
      }),
      queryVersion: async () => ({
        ok: true,
        binaryPath: "/usr/local/bin/agy",
        version: "1.6.4",
        error: null,
      }),
    })

    expect(store.getCatalogSource()).toBe("fallback")
    await store.refreshModels({ force: true })
    expect(store.getCatalogSource()).toBe("live")
    expect(store.getModels()).toHaveLength(1)

    store.noteModelContextSize("claude-opus-5-5-high", 2_000_000, false)
    expect(store.getModelContextLimit("claude-opus-5-5")).toBe(2_000_000)
    expect(catalogChanges).toBe(1)

    store.tripCircuitBreaker("429 quota", "claude-gpt")
    expect(store.cooldownForModel("claude-opus-5-5")).toBeDefined()
    expect(store.cooldownForModel("gemini-4-neon")).toBeUndefined()
  })

  test("evictIdleProc releases per-session contextSnapshot heap buffers while preserving UI relayedToolCount, and pruneColdSessions bounds cold session map size", async () => {
    const ctx = makeStorageCtx()
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-deep-modules-test", undefined, {
      maxColdSessions: 3,
      createProc: ({ onUpdate }) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-heap-1" }),
          resumeSession: async (p: any) => ({ sessionId: p.sessionId }),
          setMode: async () => {},
          setModel: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => true,
          prompt: async (sid: string) => {
            onUpdate?.(sid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "ok" },
            })
            return { stopReason: "end_turn" }
          },
          dispose: async () => {},
        }) as any,
    })

    bridge.updateContextSnapshot("ses-heap", {
      systemText: "",
      agent: "build",
      tools: {
        execute: { description: "Code Mode", input: { type: "object" } },
        subagent: { description: "Subagent", input: { type: "object" } },
      },
      resources: [{ uri: "oc://session/openchamber/pinned", name: "Pinned", text: "x".repeat(4096) }],
    })

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const { stream } = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      headers: { "x-opencode-session-id": "ses-heap" },
    } as any)
    const reader = stream.getReader()
    while (!(await reader.read()).done) {}

    expect(bridge.getState("ses-heap").relayedToolCount).toBe(2)
    expect((bridge as any).sessions.get("ses-heap")?.contextSnapshot).toBeDefined()

    // Evict idle proc -> contextSnapshot buffer is freed, yet relayedToolCount & acpSessionId survive!
    const evicted = await bridge.evictIdleProc("ses-heap")
    expect(evicted).toBe(true)
    expect((bridge as any).sessions.get("ses-heap")?.contextSnapshot).toBeUndefined()
    expect(bridge.getState("ses-heap").relayedToolCount).toBe(2)
    expect(bridge.getState("ses-heap").acpSessionId).toBe("acp-heap-1")

    // Pin mode on ses-pinned so cold-session pruning never drops user-customized state
    await bridge.setMode("ses-pinned", "plan")
    for (let i = 1; i <= 10; i++) {
      bridge.updateContextSnapshot(`ses-ephemeral-${i}`, {
        systemText: "",
        agent: "explore",
        tools: {},
      })
    }

    const remainingKeys: string[] = [...(bridge as any).sessions.keys()]
    expect(remainingKeys).toContain("ses-pinned")
    // Cold unpinned entries are bounded to maxColdSessions (3) + 1 pinned = 4 total
    expect(remainingKeys.length).toBeLessThanOrEqual(4)
    // Persisted storage for evicted ses-heap remains untouched for future resume
    expect(ctx._store.get("antigravity-acp:session:ses-heap")).toBe("acp-heap-1")

    await bridge.disposeAll()
  })
})
