import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { AuxiliaryRequestRunner } from "../src/auxiliary-runner.js"
import {
  CatalogAndHealthStore,
  resetSharedCatalogForTests,
} from "../src/catalog-health-store.js"
import {
  STORAGE_KEY_PREFIX,
  SessionPersistenceStore,
  TITLE_STATE_STORAGE_KEY_PREFIX,
  TITLE_SUBTITLE_STORAGE_KEY_PREFIX,
  TURN_COUNT_STORAGE_KEY_PREFIX,
} from "../src/session-persistence.js"
import { DynamicTitleTranslator } from "../src/title-translator.js"

function makeStorageCtx(opts?: { readonly failRemoveKeys?: ReadonlySet<string> }) {
  const store = new Map<string, unknown>()
  return {
    store,
    ctx: {
      location: { directory: "/tmp/acp-v1130-test" },
      options: {},
      storage: {
        get: (k: string) => Effect.succeed(store.get(k)),
        set: (k: string, v: unknown) => Effect.sync(() => void store.set(k, v)),
        remove: (k: string) =>
          opts?.failRemoveKeys?.has(k)
            ? Effect.fail(new Error(`remove failed for ${k}`))
            : Effect.sync(() => void store.delete(k)),
      },
      session: {
        get: () => Effect.succeed({ location: { directory: "/tmp/acp-v1130-test" } }),
        update: () => Effect.void,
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

describe("v1.13.0 AuxiliaryRequestRunner title unwrapping & idempotent abort/slot cleanup", () => {
  afterEach(() => resetSharedCatalogForTests())

  test("auxiliary title fallback unwraps <message> and <conversation> OpenCode prompt templates", async () => {
    const { ctx } = makeStorageCtx()
    const healthStore = new CatalogAndHealthStore({
      ctx,
      defaultCwd: "/tmp/acp-v1130-test",
      platform: "linux",
      defaultContextLimit: 1_048_576,
      discoverModels: async () => [],
      queryUsage: async () => ({ ok: true, groups: [], rawText: "", error: null, fetchedAt: Date.now() }),
      queryVersion: async () => ({ ok: true, binaryPath: "agy", version: "1.6.4", error: null }),
    })
    const runner = new AuxiliaryRequestRunner({
      defaultCwd: "/tmp/acp-v1130-test",
      promptInactivityTimeoutMs: 10_000,
      healthStore,
      createProc: () => {
        throw new Error("should not spawn proc for title")
      },
      registerActiveProc: () => {},
      unregisterActiveProc: () => {},
      cleanConversations: () => {},
      resolveSessionCwd: () => undefined,
      onSessionCompacted: () => {},
      isDisposed: () => false,
    })

    const res1 = await runner.run({
      sessionID: "s1",
      modelID: "gemini-4-neon",
      requestKind: "title",
      options: {
        prompt: [
          {
            role: "user",
            content: [{ type: "text", text: "Generate title\n<message>Fix auth token rotation</message>" }],
          },
        ],
      } as any,
    })
    const deltas1 = (await readAllParts(res1.stream))
      .filter((p) => p.type === "text-delta")
      .map((p) => p.delta)
      .join("")
    expect(deltas1).toBe("Fix auth token rotation")

    const res2 = await runner.run({
      sessionID: "s2",
      modelID: "gemini-4-neon",
      requestKind: "title",
      options: {
        prompt: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: "<conversation>Original request: Harden Windows batch shim\n\nRecent conversation: ...</conversation>",
              },
            ],
          },
        ],
      } as any,
    })
    const deltas2 = (await readAllParts(res2.stream))
      .filter((p) => p.type === "text-delta")
      .map((p) => p.delta)
      .join("")
    expect(deltas2).toBe("Harden Windows batch shim")
  })

  test("aborting during newSession still reaps late auxSessionId and releases concurrency slot without leaking", async () => {
    const { ctx } = makeStorageCtx()
    const healthStore = new CatalogAndHealthStore({
      ctx,
      defaultCwd: "/tmp/acp-v1130-test",
      platform: "linux",
      defaultContextLimit: 1_048_576,
      discoverModels: async () => [],
      queryUsage: async () => ({ ok: true, groups: [], rawText: "", error: null, fetchedAt: Date.now() }),
      queryVersion: async () => ({ ok: true, binaryPath: "agy", version: "1.6.4", error: null }),
    })

    const cleanedIds: string[] = []
    let disposedCount = 0
    let promptCalls = 0
    let resolveNewSession!: (v: any) => void
    let enteredNewSession!: () => void
    const enteredNewSessionPromise = new Promise<void>((r) => {
      enteredNewSession = r
    })

    let spawnNum = 0
    const runner = new AuxiliaryRequestRunner({
      defaultCwd: "/tmp/acp-v1130-test",
      promptInactivityTimeoutMs: 10_000,
      maxConcurrent: 1,
      healthStore,
      createProc: () => {
        const idx = ++spawnNum
        return {
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => {
            if (idx === 1) {
              enteredNewSession()
              return await new Promise((resolve) => {
                resolveNewSession = resolve
              })
            }
            return { sessionId: "aux-second-ok" }
          },
          setMode: async () => {},
          setModel: async () => {},
          setConfigOption: async () => {},
          prompt: async () => {
            promptCalls++
            return { stopReason: "end_turn" }
          },
          closeSession: async () => {},
          dispose: async () => {
            disposedCount++
          },
        } as any
      },
      registerActiveProc: () => {},
      unregisterActiveProc: () => {},
      cleanConversations: (ids) => cleanedIds.push(...ids),
      resolveSessionCwd: () => undefined,
      onSessionCompacted: () => {},
      isDisposed: () => false,
    })

    const ac = new AbortController()
    const run1 = await runner.run({
      sessionID: "s-abort-1",
      modelID: "gemini-4-neon",
      requestKind: "compaction",
      options: {
        abortSignal: ac.signal,
        prompt: [{ role: "user", content: [{ type: "text", text: "compact me" }] }],
      } as any,
    })
    const parts1Promise = readAllParts(run1.stream)
    await enteredNewSessionPromise

    // Abort while newSession is still awaiting; then let newSession resolve with a late ID
    ac.abort(new Error("cancelled"))
    await new Promise((r) => setTimeout(r, 10))
    resolveNewSession({ sessionId: "aux-late-orphan" })

    const parts1 = await parts1Promise
    expect(parts1.some((p) => p.type === "error")).toBe(true)

    // Give finally cleanup a tick to finish
    await new Promise((r) => setTimeout(r, 20))
    expect(runner.activeCount).toBe(0)
    expect(promptCalls).toBe(0)
    expect(disposedCount).toBe(1)
    expect(cleanedIds).toEqual(["aux-late-orphan"])

    // Verify slot is truly free (maxConcurrent = 1): a 2nd compaction succeeds immediately!
    const run2 = await runner.run({
      sessionID: "s-ok-2",
      modelID: "gemini-4-neon",
      requestKind: "compaction",
      options: {
        prompt: [{ role: "user", content: [{ type: "text", text: "compact 2" }] }],
      } as any,
    })
    const parts2 = await readAllParts(run2.stream)
    await new Promise((r) => setTimeout(r, 15))
    expect(parts2.some((p) => p.type === "finish")).toBe(true)
    expect(promptCalls).toBe(1)
    expect(runner.activeCount).toBe(0)
    expect(cleanedIds).toEqual(["aux-late-orphan", "aux-second-ok"])
  })
})

describe("v1.13.0 CatalogAndHealthStore & SessionPersistenceStore resilience", () => {
  afterEach(() => resetSharedCatalogForTests())

  test("CatalogAndHealthStore catches rejecting queryVersion/queryUsage probes and sanitizes NaN quota percents", async () => {
    const { ctx } = makeStorageCtx()
    const store1 = new CatalogAndHealthStore({
      ctx,
      defaultCwd: "/tmp/acp-v1130-test",
      platform: "linux",
      defaultContextLimit: 1_048_576,
      discoverModels: async () => [],
      queryUsage: async () => {
        throw new Error("usage transport boom")
      },
      queryVersion: async () => {
        throw new Error("version probe boom")
      },
    })

    const usageErr = await store1.getUsage({ force: true })
    expect(usageErr.ok).toBe(false)
    expect(usageErr.error).toContain("usage transport boom")

    const diagErr = await store1.buildDiagnostics({
      relayStatus: { running: false, port: 0 },
      defaultCodeMode: true,
      activeProcesses: 0,
      idleSessions: 0,
      warmSpareReady: false,
    })
    expect(diagErr.overall).toBe("error")
    expect(diagErr.binary.found).toBe(false)
    expect(diagErr.binary.error).toContain("version probe boom")

    const prevAuth = process.env.ANTIGRAVITY_ACP_AUTH_METHOD
    delete process.env.ANTIGRAVITY_ACP_AUTH_METHOD
    try {
      const store2 = new CatalogAndHealthStore({
        ctx,
        defaultCwd: "/tmp/acp-v1130-test",
        platform: "linux",
        defaultContextLimit: 1_048_576,
        discoverModels: async () => [],
        queryUsage: async () => ({
          ok: true,
          groups: [
            {
              name: "Gemini",
              description: null,
              buckets: [
                {
                  id: "nan-bucket",
                  name: "Five Hour",
                  window: "5h",
                  remainingFraction: Number.NaN,
                  remainingPercent: Number.NaN,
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
        queryVersion: async () => ({ ok: true, binaryPath: "agy", version: "1.6.4", error: null }),
      })
      const diagNan = await store2.buildDiagnostics({
        relayStatus: { running: false, port: 0 },
        defaultCodeMode: true,
        activeProcesses: 0,
        idleSessions: 0,
        warmSpareReady: false,
        forceUsage: true,
      })
      const quotaCheck = diagNan.checks.find((c) => c.id === "quota-pools")
      expect(quotaCheck?.status).toBe("warn")
      expect(quotaCheck?.detail).toContain("5h 0%")
    } finally {
      if (prevAuth !== undefined) process.env.ANTIGRAVITY_ACP_AUTH_METHOD = prevAuth
    }
  })

  test("SessionPersistenceStore removes secondary keys independently even if the primary remove fails", async () => {
    const sid = "ses-partial-remove"
    const { ctx, store } = makeStorageCtx({
      failRemoveKeys: new Set([
        `${STORAGE_KEY_PREFIX}${sid}`,
        `${TITLE_STATE_STORAGE_KEY_PREFIX}${sid}`,
      ]),
    })
    store.set(`${STORAGE_KEY_PREFIX}${sid}`, "acp-1")
    store.set(`${TURN_COUNT_STORAGE_KEY_PREFIX}${sid}`, 4)
    store.set(`${TITLE_STATE_STORAGE_KEY_PREFIX}${sid}`, { lastRawTitle: "Old" })
    store.set(`${TITLE_SUBTITLE_STORAGE_KEY_PREFIX}${sid}`, "LegacySub")

    const persistence = new SessionPersistenceStore({
      ctx,
      titleTranslator: new DynamicTitleTranslator(ctx, { enabled: false }),
      cleanConversations: () => {},
      isDisposed: () => false,
      isCurrentSession: () => true,
    })

    await persistence.removeSessionId(sid)
    expect(store.has(`${TURN_COUNT_STORAGE_KEY_PREFIX}${sid}`)).toBe(false)

    await persistence.clearTitleState(sid)
    expect(store.has(`${TITLE_SUBTITLE_STORAGE_KEY_PREFIX}${sid}`)).toBe(false)
  })
})
