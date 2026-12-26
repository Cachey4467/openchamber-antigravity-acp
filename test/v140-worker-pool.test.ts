import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { resetSharedCatalogForTests } from "../src/catalog-health-store.js"
import { SessionBridgeManager } from "../src/session-bridge.js"
import { AcpWorkerPool, type PoolManagedSession } from "../src/worker-pool.js"

function makeStorageCtx(directory = "/tmp/acp-v140-test") {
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

describe("v1.4.0 AcpWorkerPool Deep Module & In-Flight Warm-Spare Handshake Reuse", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
  })

  test("foreground first turn joins an in-flight warmSpareLock handshake instead of spawning a duplicate agy acp process", async () => {
    const ctx = makeStorageCtx()
    const procs: any[] = []
    let authCalls = 0

    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-v140-test", undefined, {
      createProc: ({ onUpdate }) => {
        const proc = {
          id: procs.length + 1,
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => {
            authCalls++
            await new Promise((r) => setTimeout(r, 70))
            return {}
          },
          newSession: async () => ({ sessionId: `acp-warm-joined-${proc.id}` }),
          setMode: async () => {},
          setModel: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => true,
          prompt: async (sid: string) => {
            onUpdate?.(sid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "warmed-reply" },
            })
            return { stopReason: "end_turn" }
          },
          dispose: async () => {
            proc.isClosed = true
          },
        }
        procs.push(proc)
        return proc as any
      },
    })

    // 1. Draft composer triggers warmSession("") which starts initialize() + 70ms authenticate()
    bridge.warmSession("")
    await new Promise((r) => setTimeout(r, 15))
    expect(procs.length).toBe(1)
    expect((bridge as any).warmSpare).toBeUndefined()

    // 2. User sends first message while warmSpare is still authenticating!
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const parts = await drainStream(
      (
        await lm.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "first turn on draft" }] }],
          headers: { "x-opencode-session-id": "ses-draft-1" },
        } as any)
      ).stream,
    )

    // Assert zero duplicate spawn: the single in-flight warmSpare was joined and adopted!
    expect(procs.length).toBe(1)
    expect(authCalls).toBe(1)
    expect((bridge as any).warmSpare).toBeUndefined()
    expect(bridge.getState("ses-draft-1").acpSessionId).toBe("acp-warm-joined-1")
    const textDeltas = parts
      .filter((p) => p.type === "text-delta")
      .map((p) => p.delta)
      .join("")
    expect(textDeltas).toBe("warmed-reply")

    await bridge.disposeAll()
  })

  test("stale or reset session start awaiting warmSpareLock does not steal warmSpare from the next valid session", async () => {
    const ctx = makeStorageCtx()
    const procs: any[] = []

    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-v140-test", undefined, {
      createProc: ({ onUpdate }) => {
        const proc = {
          id: procs.length + 1,
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => {
            await new Promise((r) => setTimeout(r, 80))
            return {}
          },
          newSession: async () => ({ sessionId: `acp-valid-${proc.id}` }),
          setMode: async () => {},
          setModel: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => true,
          prompt: async (sid: string) => {
            onUpdate?.(sid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "adopted-cleanly" },
            })
            return { stopReason: "end_turn" }
          },
          dispose: async () => {
            proc.isClosed = true
          },
        }
        procs.push(proc)
        return proc as any
      },
    })

    // Start pre-warming spare (80ms auth), then start warming ses-cancelled which joins warmSpareLock
    bridge.warmSession("")
    await new Promise((r) => setTimeout(r, 10))
    bridge.warmSession("ses-cancelled")
    await new Promise((r) => setTimeout(r, 10))

    // Invalidate ses-cancelled before authenticate() finishes
    await bridge.resetSession("ses-cancelled")

    // Wait for warmSpare auth to complete: warmSpare must still be intact and unclaimed!
    await new Promise((r) => setTimeout(r, 85))
    expect(procs.length).toBe(1)
    expect((bridge as any).warmSpare?.proc).toBe(procs[0])

    // Next valid session immediately claims that ready warmSpare without spawning a 2nd proc
    const lm = bridge.createLanguageModel("gemini-4-neon")
    await drainStream(
      (
        await lm.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
          headers: { "x-opencode-session-id": "ses-valid" },
        } as any)
      ).stream,
    )
    expect(procs.length).toBe(1)
    expect(bridge.getState("ses-valid").acpSessionId).toBe("acp-valid-1")

    await bridge.disposeAll()
  })

  test("AcpWorkerPool enforces 3-tier idle LRU priority, reclaims contextSnapshot heap on soft eviction, and disposes cleanly", async () => {
    const sessions = new Map<string, PoolManagedSession>()
    const evictedEvents: string[] = []
    let disposed = false

    const makeFakeProc = (label: string) =>
      ({
        label,
        isClosed: false,
        initialize: async () => ({}),
        authenticate: async () => ({}),
        dispose: async function () {
          this.isClosed = true
        },
      }) as any

    const pool = new AcpWorkerPool<PoolManagedSession>({
      defaultCwd: "/tmp/pool-unit",
      promptInactivityTimeoutMs: 300_000,
      maxIdleSessions: 3,
      mainIdleTtlMs: 60_000,
      subagentIdleTtlMs: 60_000,
      warmedIdleTtlMs: 60_000,
      warmSpareTtlMs: 60_000,
      createProc: () => makeFakeProc("spare"),
      getSession: (id) => sessions.get(id),
      onSessionUpdate: () => {},
      onPermissionRequest: async () => ({ outcome: "cancelled" }),
      onElicitationCreate: async () => ({ action: "cancel" }),
      onClaimedProcExit: () => {},
      onSessionStateChanged: (id) => evictedEvents.push(id),
      onAfterIdleEvict: () => {},
      isDisposed: () => disposed,
    })

    const addIdleSession = async (
      id: string,
      opts: { isSubagent?: boolean; used: boolean; toolCount?: number },
    ) => {
      const proc = makeFakeProc(id)
      pool.registerProc(proc)
      const s: PoolManagedSession = {
        sessionID: id,
        proc,
        procCwd: "/tmp/pool-unit",
        acpSessionId: `acp-${id}`,
        isSubagent: opts.isSubagent,
        procUsedForTurn: opts.used,
        contextSnapshot: {
          mcpDescriptors: Array.from({ length: opts.toolCount ?? 4 }, (_, i) => ({ name: `t${i}` })),
        },
        promotedMessageIds: new Set(["msg-1"]),
      }
      sessions.set(id, s)
      await pool.markSessionIdle(id, { warmedOnly: !opts.used })
      return s
    }

    const sMain1 = await addIdleSession("main-1", { used: true, toolCount: 7 })
    const sSub1 = await addIdleSession("sub-1", { isSubagent: true, used: true })
    const sWarm1 = await addIdleSession("warm-1", { used: false, toolCount: 5 })
    expect(pool.idleSessionIds).toEqual(["main-1", "sub-1", "warm-1"])

    // Adding main-2 exceeds maxIdleSessions=3 -> Tier 1 victim is warm-1 (warmed-never-used)
    await addIdleSession("main-2", { used: true })
    expect(sWarm1.proc).toBeUndefined()
    expect(sWarm1.contextSnapshot).toBeUndefined()
    expect(sWarm1.lastRelayedToolCount).toBe(5)
    expect(sWarm1.promotedMessageIds?.size).toBe(0)
    expect(sWarm1.acpSessionId).toBe("acp-warm-1")
    expect(pool.idleSessionIds).toEqual(["main-1", "sub-1", "main-2"])

    // Adding main-3 exceeds maxIdleSessions=3 -> Tier 2 victim is sub-1 (subagent before main-1!)
    await addIdleSession("main-3", { used: true })
    expect(sSub1.proc).toBeUndefined()
    expect(sMain1.proc).toBeDefined()
    expect(pool.idleSessionIds).toEqual(["main-1", "main-2", "main-3"])

    // Adding main-4 exceeds maxIdleSessions=3 -> Tier 3 victim is oldest main (main-1)
    await addIdleSession("main-4", { used: true })
    expect(sMain1.proc).toBeUndefined()
    expect(sMain1.lastRelayedToolCount).toBe(7)
    expect(pool.idleSessionIds).toEqual(["main-2", "main-3", "main-4"])
    expect(evictedEvents).toEqual(["warm-1", "sub-1", "main-1"])

    // Pre-warm a spare and then dispose entire pool cleanly
    await pool.ensureWarmSpare()
    expect(pool.isWarmSpareReady).toBe(true)
    expect(pool.activeProcs.size).toBe(4)

    disposed = true
    await pool.disposeWarmSpare()
    await pool.disposeRemainingProcs()
    expect(pool.isWarmSpareReady).toBe(false)
    expect(pool.activeProcs.size).toBe(0)
    expect(pool.idleSessionIds.length).toBe(0)
  })
})
