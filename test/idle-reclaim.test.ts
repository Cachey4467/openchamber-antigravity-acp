import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import {
  DEFAULT_MAIN_IDLE_TTL_MS,
  DEFAULT_SUBAGENT_IDLE_TTL_MS,
  DEFAULT_WARMED_IDLE_TTL_MS,
  DEFAULT_WARM_SPARE_TTL_MS,
  MAX_IDLE_SESSIONS,
  SessionBridgeManager,
} from "../src/session-bridge.js"

function makeMockCtx(opts?: {
  readonly subagentIds?: ReadonlySet<string>
  readonly initialStorage?: Record<string, unknown>
}) {
  const store = new Map<string, unknown>(Object.entries(opts?.initialStorage ?? {}))
  return {
    location: { directory: "/tmp/acp-test-dir" },
    storage: {
      get: (k: string) => Effect.succeed(store.get(k)),
      set: (k: string, v: unknown) => Effect.sync(() => void store.set(k, v)),
      remove: (k: string) => Effect.sync(() => void store.delete(k)),
    },
    session: {
      get: ({ sessionID }: { sessionID: string }) =>
        Effect.succeed({
          location: { directory: "/tmp/acp-test-dir" },
          ...(opts?.subagentIds?.has(sessionID) ? { parentID: "ses-parent" } : {}),
        }),
      update: () => Effect.void,
    },
    permission: {
      assert: () => Effect.void,
    },
  } as any
}

function makeFakeProc(
  idSuffix: string,
  onPrompt?: (prompt: any[], sessionId: string) => Promise<any>,
) {
  const state = {
    disposed: false,
    closed: false,
    newSessionCalls: 0,
    resumeCalls: [] as string[],
    closeCalls: [] as string[],
    setModels: [] as string[],
    setModes: [] as string[],
    prompts: [] as any[],
  }
  const fake: any = {
    get disposed() {
      return state.disposed
    },
    get isClosed() {
      return state.closed
    },
    initialize: async () => ({}),
    authenticate: async () => ({}),
    newSession: async () => {
      state.newSessionCalls++
      return { sessionId: `acp-${idSuffix}-${state.newSessionCalls}` }
    },
    resumeSession: async (params: any) => {
      state.resumeCalls.push(params.sessionId)
      return { sessionId: params.sessionId }
    },
    setModel: async (_sid: string, modelId: string) => {
      state.setModels.push(modelId)
    },
    setMode: async (_sid: string, modeId: string) => {
      state.setModes.push(modeId)
    },
    setConfigOption: async () => {},
    closeSession: async (sid: string) => {
      state.closeCalls.push(sid)
    },
    notifyCancel: () => {},
    cancel: async () => true,
    prompt: async (sid: string, prompt: any[]) => {
      state.prompts.push(prompt)
      if (onPrompt) return onPrompt(prompt, sid)
      return { stopReason: "end_turn" }
    },
    dispose: async () => {
      state.disposed = true
      state.closed = true
    },
    _state: state,
  }
  return fake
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

async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting for condition")
    await new Promise((r) => setTimeout(r, 10))
  }
}

async function runSimpleTurn(bridge: SessionBridgeManager, sessionID: string, text = "hello") {
  const lm = bridge.createLanguageModel("gemini-4-neon")
  const { stream } = await lm.doStream({
    prompt: [{ role: "user", content: [{ type: "text", text }] }],
    headers: { "x-opencode-session-id": sessionID },
  } as any)
  return readAllParts(stream)
}

describe("Idle agy acp process reclamation", () => {
  test("exports expected default TTLs and global idle cap", () => {
    expect(DEFAULT_MAIN_IDLE_TTL_MS).toBe(30 * 60 * 1000)
    expect(DEFAULT_SUBAGENT_IDLE_TTL_MS).toBe(5 * 60 * 1000)
    expect(DEFAULT_WARMED_IDLE_TTL_MS).toBe(5 * 60 * 1000)
    expect(DEFAULT_WARM_SPARE_TTL_MS).toBe(2 * 60 * 1000)
    expect(MAX_IDLE_SESSIONS).toBe(4)
  })

  test("main session idle TTL evicts proc, preserves acpSessionId, and next turn resumes + re-applies model/mode", async () => {
    const procs: any[] = []
    const ctx = makeMockCtx()
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      mainIdleTtlMs: 50,
      createProc: () => {
        const p = makeFakeProc(`main-${procs.length}`)
        procs.push(p)
        return p
      },
    })
    try {
      await runSimpleTurn(bridge, "ses-main-1", "turn 1")
      expect(procs).toHaveLength(1)
      expect(bridge.getState("ses-main-1").connected).toBe(true)
      const acpId = bridge.getState("ses-main-1").acpSessionId
      expect(acpId).toBe("acp-main-0-1")

      // Wait for main idle TTL to evict the proc
      await waitFor(() => procs[0].disposed)
      expect(bridge.getState("ses-main-1").connected).toBe(false)
      expect(bridge.getState("ses-main-1").acpSessionId).toBe(acpId)
      expect(procs[0]._state.closeCalls).toEqual([])
      expect(await (bridge as any).runStorageGet("ses-main-1")).toBe(acpId)

      const internal = (bridge as any).getOrCreateSession("ses-main-1")
      expect(internal.lastModelId).toBeUndefined()
      expect(internal.lastModeApplied).toBeUndefined()

      // Next turn spawns replacement proc, calls resumeSession, and re-applies model & mode
      await runSimpleTurn(bridge, "ses-main-1", "turn 2")
      expect(procs).toHaveLength(2)
      expect(procs[1]._state.resumeCalls).toEqual([acpId])
      expect(procs[1]._state.newSessionCalls).toBe(0)
      expect(procs[1]._state.setModels.length).toBeGreaterThan(0)
      expect(procs[1]._state.setModes).toEqual(["auto"])
      expect(bridge.getState("ses-main-1").connected).toBe(true)
    } finally {
      await bridge.disposeAll()
    }
  })

  test("subagent session uses shorter subagentIdleTtlMs while main session stays alive", async () => {
    const procs: Record<string, any> = {}
    let idx = 0
    const ctx = makeMockCtx({ subagentIds: new Set(["ses-sub-1"]) })
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      mainIdleTtlMs: 300,
      subagentIdleTtlMs: 45,
      createProc: () => {
        const p = makeFakeProc(`s-${idx}`)
        procs[`p${idx}`] = p
        idx++
        return p
      },
    })
    try {
      await runSimpleTurn(bridge, "ses-main", "main work")
      await runSimpleTurn(bridge, "ses-sub-1", "subagent work")
      expect(bridge.getState("ses-main").connected).toBe(true)
      expect(bridge.getState("ses-sub-1").connected).toBe(true)

      await waitFor(() => procs.p1.disposed)
      expect(bridge.getState("ses-sub-1").connected).toBe(false)
      expect(bridge.getState("ses-main").connected).toBe(true)
      expect(procs.p0.disposed).toBe(false)

      await waitFor(() => procs.p0.disposed)
      expect(bridge.getState("ses-main").connected).toBe(false)
    } finally {
      await bridge.disposeAll()
    }
  })

  test("global idle LRU cap prioritizes warmed-never-used -> subagent -> oldest main", async () => {
    const procs: any[] = []
    const ctx = makeMockCtx({ subagentIds: new Set(["ses-sub"]) })
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      maxIdleSessions: 3,
      mainIdleTtlMs: 10_000,
      subagentIdleTtlMs: 10_000,
      warmedIdleTtlMs: 10_000,
      createProc: () => {
        const p = makeFakeProc(`lru-${procs.length}`)
        procs.push(p)
        return p
      },
    })
    try {
      await runSimpleTurn(bridge, "m1") // procs[0]
      await runSimpleTurn(bridge, "ses-sub") // procs[1]
      await bridge.warmSession("w1") // procs[2]
      await waitFor(() => bridge.getState("w1").connected)

      // Adding 4th idle session m2 (cap 3) must evict warmed-never-used w1 first
      await runSimpleTurn(bridge, "m2") // procs[3]
      await waitFor(() => procs[2].disposed)
      expect(bridge.getState("w1").connected).toBe(false)
      expect(bridge.getState("m1").connected).toBe(true)
      expect(bridge.getState("ses-sub").connected).toBe(true)
      expect(bridge.getState("m2").connected).toBe(true)

      // Adding 5th idle session m3 (cap 3) must evict subagent ses-sub before older main m1
      await runSimpleTurn(bridge, "m3") // procs[4]
      await waitFor(() => procs[1].disposed)
      expect(bridge.getState("ses-sub").connected).toBe(false)
      expect(bridge.getState("m1").connected).toBe(true)
      expect(bridge.getState("m2").connected).toBe(true)
      expect(bridge.getState("m3").connected).toBe(true)

      // Adding 6th idle session m4 (cap 3) must evict oldest main m1
      await runSimpleTurn(bridge, "m4") // procs[5]
      await waitFor(() => procs[0].disposed)
      expect(bridge.getState("m1").connected).toBe(false)
      expect(bridge.getState("m2").connected).toBe(true)
      expect(bridge.getState("m3").connected).toBe(true)
      expect(bridge.getState("m4").connected).toBe(true)
    } finally {
      await bridge.disposeAll()
    }
  })

  test("active turn is never evicted by TTL, while wedged cancelled turn is evicted on TTL expiry", async () => {
    let releaseActive!: () => void
    const activeGate = new Promise<void>((r) => {
      releaseActive = r
    })
    let callCount = 0
    const procs: any[] = []
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      mainIdleTtlMs: 45,
      createProc: () => {
        const idx = callCount++
        const p = makeFakeProc(`turn-${idx}`, async () => {
          if (idx === 0) {
            await activeGate
            return { stopReason: "end_turn" }
          }
          // Wedged prompt that never resolves on cancel
          return new Promise(() => {})
        })
        procs.push(p)
        return p
      },
    })
    try {
      // Part A: Active turn stays alive well past mainIdleTtlMs
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const { stream } = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "long turn" }] }],
        headers: { "x-opencode-session-id": "ses-active" },
      } as any)
      await waitFor(() => Boolean((bridge as any).getOrCreateSession("ses-active").activeTurn))
      await new Promise((r) => setTimeout(r, 90))
      expect(procs[0].disposed).toBe(false)
      expect(await bridge.evictIdleProc("ses-active")).toBe(false)

      releaseActive()
      await readAllParts(stream)
      // Once turn finishes, TTL kicks in and evicts
      await waitFor(() => procs[0].disposed)
      expect(bridge.getState("ses-active").connected).toBe(false)

      // Part B: Interrupted turn with wedged settlingPrompt
      const { stream: wedgedStream } = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "wedged turn" }] }],
        headers: { "x-opencode-session-id": "ses-wedged" },
      } as any)
      await waitFor(() => Boolean((bridge as any).getOrCreateSession("ses-wedged").activeTurn))
      await bridge.handleInterrupt("ses-wedged", "Cancelled")
      // Consume stream error
      await readAllParts(wedgedStream).catch(() => {})

      // Protected from immediate non-TTL eviction while settlingPrompt is active
      expect(await bridge.evictIdleProc("ses-wedged")).toBe(false)
      expect(procs[1].disposed).toBe(false)

      // Idle TTL expires with allowWedgedSettling: true and cleans up wedged proc
      await waitFor(() => procs[1].disposed)
      expect(bridge.getState("ses-wedged").connected).toBe(false)
    } finally {
      await bridge.disposeAll()
    }
  })

  test("warmSpare expires after warmSpareTtlMs if unclaimed, and claiming cancels timer", async () => {
    const procs: any[] = []
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      warmSpareTtlMs: 45,
      mainIdleTtlMs: 500,
      createProc: () => {
        const p = makeFakeProc(`spare-${procs.length}`)
        procs.push(p)
        return p
      },
    })
    try {
      await bridge.warmSession("")
      await waitFor(() => (bridge as any).warmSpare?.proc !== undefined)
      expect(procs).toHaveLength(1)
      await waitFor(() => procs[0].disposed)
      expect((bridge as any).warmSpare).toBeUndefined()

      // Claiming a second spare cancels warmSpareTimer and keeps proc alive under mainIdleTtlMs
      await bridge.warmSession("")
      await waitFor(() => (bridge as any).warmSpare?.proc !== undefined)
      expect(procs).toHaveLength(2)
      await runSimpleTurn(bridge, "ses-claim", "claim spare")
      await new Promise((r) => setTimeout(r, 80))
      expect(procs[1].disposed).toBe(false)
      expect(bridge.getState("ses-claim").connected).toBe(true)
    } finally {
      await bridge.disposeAll()
    }
  })

  test("evictIdleProc (non-ACP model switch) disposes idle proc and keeps acpSessionId", async () => {
    const procs: any[] = []
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      mainIdleTtlMs: 10_000,
      createProc: () => {
        const p = makeFakeProc(`switch-${procs.length}`)
        procs.push(p)
        return p
      },
    })
    try {
      await runSimpleTurn(bridge, "ses-switch", "acp turn")
      const acpId = bridge.getState("ses-switch").acpSessionId
      expect(acpId).toBeDefined()
      expect(await bridge.evictIdleProc("ses-switch")).toBe(true)
      expect(procs[0].disposed).toBe(true)
      expect(bridge.getState("ses-switch").connected).toBe(false)
      expect(bridge.getState("ses-switch").acpSessionId).toBe(acpId)
    } finally {
      await bridge.disposeAll()
    }
  })

  test("disposeAll clears all idle timers cleanly", async () => {
    const procs: any[] = []
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      mainIdleTtlMs: 80,
      warmSpareTtlMs: 80,
      createProc: () => {
        const p = makeFakeProc(`disp-${procs.length}`)
        procs.push(p)
        return p
      },
    })
    await runSimpleTurn(bridge, "ses-disp")
    await bridge.warmSession("")
    await waitFor(() => (bridge as any).warmSpare?.proc !== undefined)

    const s = (bridge as any).getOrCreateSession("ses-disp")
    expect(s.idleTimer).toBeDefined()
    expect((bridge as any).warmSpareTimer).toBeDefined()

    await bridge.disposeAll()
    expect(s.idleTimer).toBeUndefined()
    expect((bridge as any).warmSpareTimer).toBeUndefined()
    expect(procs.every((p) => p.disposed)).toBe(true)
  })
})
