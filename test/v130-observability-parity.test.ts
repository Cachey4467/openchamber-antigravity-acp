import { afterEach, describe, expect, test } from "bun:test"
import { guestStatusViewSchema } from "@openchamber/sdk/schemas"
import { Effect } from "effect"
import { buildWorkStatusView } from "../extensions/openchamber-acp-status/service/acp-status.js"
import { resetSharedCatalogForTests } from "../src/catalog-health-store.js"
import { formatAcpStatusNotice } from "../src/index.js"
import { SessionBridgeManager } from "../src/session-bridge.js"

function makeStorageCtx() {
  const store = new Map<string, unknown>()
  return {
    _store: store,
    location: { directory: "/tmp/acp-v130-test" },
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

describe("v1.3.0 Model-Aware Cooldown Resolution, Auxiliary Pool Diagnostics & Desktop/OpenChamber Observability Parity", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
  })

  test("getState(sessionID, modelID) resolves per-bucket cooldowns accurately on fresh tabs and clears immediately when switching to a healthy model pool", async () => {
    const ctx = makeStorageCtx()
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-v130-test", undefined, {
      createProc: ({ onUpdate }) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-v130-1" }),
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

    const lmGem = bridge.createLanguageModel("gemini-4-neon")
    await drainStream(
      (
        await lmGem.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
          headers: { "x-opencode-session-id": "ses-gem-ran" },
        } as any)
      ).stream,
    )

    // Trip Gemini quota bucket cooldown
    const tripped = bridge.tripCircuitBreaker("429 gemini quota", "gemini")

    // 1. Fresh/evicted tab (lastModelId is undefined):
    // Without modelID -> null; with gemini-4-neon -> active cooldown; with claude-sonnet-5-5 -> null!
    expect(bridge.getState("ses-fresh-tab").cooldownUntil).toBeNull()
    expect(bridge.getState("ses-fresh-tab", "gemini-4-neon").cooldownUntil).toBe(tripped.until)
    expect(bridge.getState("ses-fresh-tab", "claude-sonnet-5-5").cooldownUntil).toBeNull()

    // 2. Existing Gemini tab where user switched Composer picker to Claude Sonnet 5.5:
    // Legacy no-modelID query still reflects lastModelId (gemini), while modelID-aware query immediately clears!
    expect(bridge.getState("ses-gem-ran").cooldownUntil).toBe(tripped.until)
    expect(bridge.getState("ses-gem-ran", "claude-sonnet-5-5").cooldownUntil).toBeNull()

    // 3. /agy-status notice surfaces active bucket cooldowns even on fresh tabs
    const notice = formatAcpStatusNotice(
      bridge.getState("ses-fresh-tab"),
      bridge.getActiveCooldowns(),
    )
    expect(notice).toContain("gemini (")
    expect(notice).not.toContain("Cooldown: **none**")

    // 4. Global breaker blocks every model pool regardless of selected modelID
    const globalTrip = bridge.tripCircuitBreaker("403 auth revoked", "global")
    expect(bridge.getState("ses-gem-ran", "claude-sonnet-5-5").cooldownUntil).toBe(globalTrip.until)

    await bridge.disposeAll()
  })

  test("getDiagnostics reports live auxiliaryActive & auxiliaryQueued counts and OpenChamber Work Status renders worker pool count", async () => {
    const ctx = makeStorageCtx()
    let releaseFirstAux!: () => void
    let releaseSecondAux!: () => void
    let auxCallSeq = 0

    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-v130-test", undefined, {
      maxConcurrentAuxiliary: 1,
      queryVersion: async () => ({
        ok: true,
        binaryPath: "/usr/local/bin/agy",
        version: "1.6.4",
        error: null,
      }),
      queryUsage: async () => ({
        ok: true,
        groups: [
          {
            name: "Gemini",
            description: null,
            buckets: [
              {
                id: "g5",
                name: "5h",
                window: "5h",
                remainingFraction: 0.85,
                remainingPercent: 85,
                resetTime: null,
                description: null,
              },
            ],
          },
        ],
        rawText: "",
        error: null,
        fetchedAt: Date.now(),
      }),
      createProc: ({ onUpdate }) => {
        const idx = ++auxCallSeq
        return {
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: `aux-diag-${idx}` }),
          setMode: async () => {},
          setModel: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => true,
          prompt: async (sid: string) => {
            await new Promise<void>((resolve) => {
              if (idx === 1) releaseFirstAux = resolve
              else releaseSecondAux = resolve
            })
            onUpdate?.(sid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "done" },
            })
            return { stopReason: "end_turn" }
          },
          dispose: async () => {},
        } as any
      },
    })

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const run1 = lm
      .doStream({
        headers: { "x-opencode-session-id": "ses-d1", "x-opencode-request-kind": "compaction" },
        prompt: [{ role: "user", content: [{ type: "text", text: "compact 1" }] }],
      } as any)
      .then((r) => drainStream(r.stream))

    while (!releaseFirstAux) {
      await new Promise((r) => setTimeout(r, 5))
    }

    const run2 = lm
      .doStream({
        headers: { "x-opencode-session-id": "ses-d2", "x-opencode-request-kind": "generate" },
        prompt: [{ role: "user", content: [{ type: "text", text: "btw 2" }] }],
      } as any)
      .then((r) => drainStream(r.stream))

    await new Promise((r) => setTimeout(r, 10))

    const report = await bridge.getDiagnostics()
    expect(report.overall).toBe("healthy")
    expect(report.pool.activeProcesses).toBe(1)
    expect(report.pool.auxiliaryActive).toBe(1)
    expect(report.pool.auxiliaryQueued).toBe(1)
    const poolCheck = report.checks.find((c) => c.id === "process-pool")
    expect(poolCheck?.detail).toContain("1 aux active (1 queued)")

    // Verify OpenChamber Work Status view includes worker proc count & passes guestStatusViewSchema
    const statusView = buildWorkStatusView({
      usage: null,
      sessionState: bridge.getState("ses-d1"),
      doctorReport: report,
      rpcConfigured: true,
    })
    const parsedView = guestStatusViewSchema.safeParse(statusView)
    expect(parsedView.success).toBe(true)
    const diagRow = statusView.rows.find((r: any) => r.label === "Diagnostics")
    expect(diagRow?.value).toContain("1 proc")

    releaseFirstAux()
    while (!releaseSecondAux) {
      await new Promise((r) => setTimeout(r, 5))
    }
    releaseSecondAux()
    await Promise.all([run1, run2])

    const idleReport = await bridge.getDiagnostics()
    expect(idleReport.pool.auxiliaryActive).toBe(0)
    expect(idleReport.pool.auxiliaryQueued).toBe(0)

    await bridge.disposeAll()
  })
})
