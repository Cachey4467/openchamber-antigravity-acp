import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { resetSharedCatalogForTests } from "../src/catalog-health-store.js"
import { SessionBridgeManager } from "../src/session-bridge.js"
import { createActiveTurn } from "../src/turn-runtime.js"
import {
  AcpUpdateStreamReducer,
  type ReducerManagedSession,
} from "../src/update-stream-reducer.js"

function makeStorageCtx(directory = "/tmp/acp-v160-test") {
  const store = new Map<string, unknown>()
  return {
    _store: store,
    location: { directory },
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

async function drainStream(stream: ReadableStream<any>): Promise<any[]> {
  const out: any[] = []
  const reader = stream.getReader()
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    out.push(value)
  }
  return out
}

describe("v1.6.0 AcpUpdateStreamReducer Deep Module, Deferred Wrapper Flush & Unified API-Error Teardown", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
  })

  test("finalizeTurnStop flushes unconfirmed deferred lazy MCP wrappers on normal end_turn and suppresses cut-off stubs on steer_yield", async () => {
    const ctx = makeStorageCtx()
    let mode: "end_turn" | "steer_yield" = "end_turn"

    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-v160-test", undefined, {
      createProc: ({ onUpdate }) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-v160-wrap" }),
          setMode: async () => {},
          setModel: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => true,
          prompt: async (sid: string) => {
            onUpdate?.(sid, {
              sessionUpdate: "tool_call",
              toolCallId: `wrap_${mode}`,
              name: "call_mcp_tool",
              status: "in_progress",
              rawInput: {},
            })
            return { stopReason: mode }
          },
          dispose: async () => {},
        }) as any,
    })

    const lm = bridge.createLanguageModel("gemini-4-neon")

    // Subcase A: normal end_turn without ServerName or terminal update -> surfaces unconfirmed native wrapper card
    const endParts = await drainStream(
      (
        await lm.doStream({
          headers: { "x-opencode-session-id": "ses-wrap-end" },
          prompt: [{ role: "user", content: [{ type: "text", text: "call external mcp" }] }],
        } as any)
      ).stream,
    )
    const endCall = endParts.find((p) => p.type === "tool-call")
    const endRes = endParts.find((p) => p.type === "tool-result")
    expect(endCall?.toolName).toBe("acp_call_mcp_tool")
    expect(endRes?.isError).toBe(true)

    // Subcase B: steer_yield cuts off half-streamed wrapper args -> zero phantom acp_call_mcp_tool card
    mode = "steer_yield"
    const steerParts = await drainStream(
      (
        await lm.doStream({
          headers: { "x-opencode-session-id": "ses-wrap-steer" },
          prompt: [{ role: "user", content: [{ type: "text", text: "yield mid wrapper" }] }],
        } as any)
      ).stream,
    )
    expect(steerParts.some((p) => p.type === "tool-call")).toBe(false)
    expect(
      steerParts.some((p) => p.type === "finish" && p.finishReason.raw === "steer_yield"),
    ).toBe(true)

    await bridge.disposeAll()
  })

  test("haltTurnOnUpstreamApiError guards stale replaced procs on global errors, clears all proc metadata on active procs, and names exact quota buckets", () => {
    const removedStorageIds: string[] = []
    const disposedProcs: any[] = []
    const tripped: Array<{ reason: string; bucket: string }> = []

    const reducer = new AcpUpdateStreamReducer<ReducerManagedSession>({
      onSessionInfoTitleUpdate: () => {},
      noteModelContextSize: () => {},
      canRedirectSudoToSecret: () => undefined,
      requestSteerYield: () => {},
      tripCircuitBreaker: (reason, bucket) => {
        tripped.push({ reason, bucket })
        return { until: Date.now() + 60_000, reason }
      },
      markIntentionalDispose: (p) => disposedProcs.push(p),
      removeStoredSessionId: (sid) => {
        removedStorageIds.push(sid)
      },
      persistCommittedTurnCount: () => {},
      markSessionIdle: () => {},
      notifySessionChanged: () => {},
    })

    const makeFakeProc = (label: string) => {
      const p = {
        label,
        isClosed: false,
        cancelledSid: undefined as string | undefined,
        killed: false,
        notifyCancel(sid: string) {
          this.cancelledSid = sid
        },
        killImmediate() {
          this.killed = true
          this.isClosed = true
        },
      }
      return p as any
    }

    // 1. Stale proc global error must NOT clobber an already-replaced active proc or delete storage
    const staleProc = makeFakeProc("stale")
    const replacementProc = makeFakeProc("replacement")
    const turn1 = createActiveTurn()
    const sReplaced: ReducerManagedSession = {
      sessionID: "ses-replaced",
      proc: replacementProc,
      procCwd: "/tmp/new",
      procUsedForTurn: true,
      acpSessionId: "acp-replacement-id",
      acpToolsSignature: "code:sig",
      lastModelId: "claude-sonnet-5-5",
      lastModeApplied: "auto",
      lastError: null,
      activeTurn: turn1,
    }

    reducer.haltTurnOnUpstreamApiError(sReplaced, turn1, {
      bannerOrMessage: "PERMISSION_DENIED (code 403): token revoked",
      displayMessage: "PERMISSION_DENIED (code 403): token revoked",
      proc: staleProc,
      acpSessionId: "acp-stale-id",
      fallbackModelId: "gemini-4-neon",
    })

    expect(staleProc.killed).toBe(true)
    expect(disposedProcs).toContain(staleProc)
    expect(sReplaced.proc).toBe(replacementProc)
    expect(sReplaced.acpSessionId).toBe("acp-replacement-id")
    expect(sReplaced.lastModelId).toBe("claude-sonnet-5-5")
    expect(removedStorageIds).toEqual([])

    // 2. Active proc global error clears procUsedForTurn, acpToolsSignature, settlingPrompt, and storage
    const activeProc = makeFakeProc("active")
    const turn2 = createActiveTurn()
    const sActive: ReducerManagedSession = {
      sessionID: "ses-active-global",
      proc: activeProc,
      procCwd: "/tmp/cur",
      procUsedForTurn: true,
      acpSessionId: "acp-cur-id",
      acpToolsSignature: "code:sig2",
      lastModelId: "gemini-4-neon",
      lastModeApplied: "auto",
      settlingPrompt: Promise.resolve(),
      lastError: null,
      activeTurn: turn2,
    }

    reducer.haltTurnOnUpstreamApiError(sActive, turn2, {
      bannerOrMessage: "PERMISSION_DENIED (code 403): invalid auth",
      displayMessage: "PERMISSION_DENIED (code 403): invalid auth",
      proc: activeProc,
      acpSessionId: "acp-cur-id",
    })

    expect(activeProc.killed).toBe(true)
    expect(sActive.proc).toBeUndefined()
    expect(sActive.procUsedForTurn).toBeUndefined()
    expect(sActive.acpSessionId).toBeUndefined()
    expect(sActive.acpToolsSignature).toBeUndefined()
    expect(sActive.lastModelId).toBeUndefined()
    expect(sActive.lastModeApplied).toBeUndefined()
    expect(sActive.settlingPrompt).toBeUndefined()
    expect(removedStorageIds).toEqual(["ses-active-global"])

    // 3. Rejected quota error names the exact bucket (claude-gpt) and preserves live proc & acpSessionId
    const quotaProc = makeFakeProc("quota")
    const turn3 = createActiveTurn()
    const sQuota: ReducerManagedSession = {
      sessionID: "ses-quota",
      proc: quotaProc,
      acpSessionId: "acp-keep-alive",
      lastModelId: "claude-sonnet-5-5",
      lastError: null,
      activeTurn: turn3,
    }

    reducer.haltTurnOnUpstreamApiError(sQuota, turn3, {
      bannerOrMessage: "RESOURCE_EXHAUSTED (code 429): Individual quota reached",
      displayMessage: "RESOURCE_EXHAUSTED (code 429): Individual quota reached",
      proc: quotaProc,
      acpSessionId: "acp-keep-alive",
      fallbackModelId: "claude-sonnet-5-5",
    })

    expect(tripped.at(-1)?.bucket).toBe("claude-gpt")
    expect(sQuota.proc).toBe(quotaProc)
    expect(sQuota.acpSessionId).toBe("acp-keep-alive")
    expect(quotaProc.cancelledSid).toBe("acp-keep-alive")
    const textDelta = turn3.bufferedParts
      .filter((p: any) => p.type === "text-delta")
      .map((p: any) => p.delta)
      .join("")
    expect(textDelta).toContain("claude-gpt quota error")
  })
})
