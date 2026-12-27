import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { resetSharedCatalogForTests } from "../src/catalog-health-store.js"
import { SessionBridgeManager } from "../src/session-bridge.js"
import {
  AcpSessionLifecycleCoordinator,
  StaleAcpStartError,
  acpToolsSignatureFor,
  type LifecycleSession,
} from "../src/session-lifecycle.js"

function makeStorageCtx(directory = "/tmp/acp-v170-test") {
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

describe("v1.7.0 AcpSessionLifecycleCoordinator Deep Module, Lock-Recovery Interrupt Guard & Warm-Spare Leak Guard", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
  })

  test("user interrupt during promptWithLockRecovery newSession closes fresh session, fires zero zombie retry prompts, and does not overwrite storage", async () => {
    const ctx = makeStorageCtx()
    ctx._store.set("antigravity-acp:session:ses-lock-int", "acp-locked-old")

    const closedSessions: string[] = []
    const promptTargets: string[] = []
    let releaseRecoveryNewSession!: () => void
    let newSessionEntered = false

    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-v170-test", undefined, {
      createProc: () =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          resumeSession: async ({ sessionId }: any) => ({ sessionId }),
          newSession: async () => {
            newSessionEntered = true
            await new Promise<void>((resolve) => {
              releaseRecoveryNewSession = resolve
            })
            return { sessionId: "acp-fresh-after-lock" }
          },
          setMode: async () => {},
          setModel: async () => {},
          setConfigOption: async () => {},
          closeSession: async (sid: string) => {
            closedSessions.push(sid)
          },
          notifyCancel: () => {},
          cancel: async () => true,
          prompt: async (sid: string) => {
            promptTargets.push(sid)
            if (sid === "acp-locked-old") {
              throw new Error("conversation is currently open in another window")
            }
            return { stopReason: "end_turn" }
          },
          dispose: async () => {},
        }) as any,
    })

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const streamPromise = lm
      .doStream({
        headers: { "x-opencode-session-id": "ses-lock-int" },
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      } as any)
      .then((r) => drainStream(r.stream).catch(() => []))

    while (!newSessionEntered) {
      await new Promise((r) => setTimeout(r, 5))
    }

    // User interrupts while lock recovery is still awaiting proc.newSession()
    await bridge.handleInterrupt("ses-lock-int", "Stopped during lock recovery")
    releaseRecoveryNewSession()
    await streamPromise
    await new Promise((r) => setTimeout(r, 15))

    // Initial locked session AND aborted fresh session both closed; zero zombie retry prompt!
    expect(promptTargets).toEqual(["acp-locked-old"])
    expect(closedSessions).toContain("acp-locked-old")
    expect(closedSessions).toContain("acp-fresh-after-lock")
    expect(ctx._store.get("antigravity-acp:session:ses-lock-int")).not.toBe(
      "acp-fresh-after-lock",
    )

    await bridge.disposeAll()
  })

  test("AcpSessionLifecycleCoordinator disposes claimed warm spare on stale generation race and hot-refreshes acpToolsSignature on the same proc", async () => {
    const intentionallyDisposed: any[] = []
    let disposedCount = 0
    let spawnCount = 0
    const stored = new Map<string, string>()
    const sessions = new Map<string, LifecycleSession>()

    const makeFakeProc = (label: string) => {
      let seq = 0
      const closedSids: string[] = []
      return {
        label,
        closedSids,
        isClosed: false,
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: `${label}-sid-${++seq}` }),
        resumeSession: async ({ sessionId }: any) => ({ sessionId }),
        setMode: async () => {},
        closeSession: async (sid: string) => {
          closedSids.push(sid)
        },
        dispose: async function () {
          disposedCount++
          this.isClosed = true
        },
      } as any
    }

    const spareProc = makeFakeProc("spare")
    let injectStaleOnClaim = true

    const coordinator = new AcpSessionLifecycleCoordinator<LifecycleSession>({
      defaultCwd: "/tmp/lifecycle-unit",
      promptInactivityTimeoutMs: 300_000,
      isDisposed: () => false,
      getSession: (id) => sessions.get(id),
      fetchHostSessionMetadata: async () => undefined,
      ensureMcpServerForSession: async (id) => ({
        type: "http",
        name: "oc",
        url: `http://127.0.0.1:0/mcp/${id}`,
      }),
      claimWarmSpare: async (owner) => {
        if (injectStaleOnClaim) {
          injectStaleOnClaim = false
          // Simulate concurrent reset/mode flip landing right after spare claim resolves
          owner.startGeneration++
          return spareProc
        }
        return undefined
      },
      createProc: () => {
        spawnCount++
        return makeFakeProc(`spawned-${spawnCount}`)
      },
      registerProc: () => {},
      markIntentionalDispose: (p) => intentionallyDisposed.push(p),
      unregisterProc: () => {},
      isIntentionallyDisposed: (p) => intentionallyDisposed.includes(p),
      clearIdleTracking: () => {},
      handleSessionUpdate: () => {},
      handlePermissionRequest: async () => ({ outcome: "cancelled" }),
      handleElicitationCreate: async () => ({ action: "cancel" }),
      handleInterrupt: async () => {},
      resolveWireAcpMode: (s) => s.mode,
      getModels: () => [],
      adoptLiveSessionModels: () => {},
      getStoredSessionId: async (id) => stored.get(id),
      setStoredSessionId: async (id, acpSid) => {
        stored.set(id, acpSid)
      },
      removeStoredSessionId: async (id) => {
        stored.delete(id)
      },
      loadCheckpoints: async () => [],
      clearCheckpoints: async () => {},
      notifySessionChanged: () => {},
    })

    const s: LifecycleSession = {
      sessionID: "ses-unit-1",
      cwd: "/tmp/lifecycle-unit",
      mode: "auto",
      codeModeEnabled: true,
      contextSnapshot: { toolSignature: "tools-v1" },
      lastError: null,
      startGeneration: 0,
    }
    sessions.set(s.sessionID, s)

    // 1. Background warm (`retryOnStale: false`) sees StaleAcpStartError AND disposes spareProc cleanly
    await expect(
      coordinator.ensureAcpSession(s, { retryOnStale: false }),
    ).rejects.toBeInstanceOf(StaleAcpStartError)
    expect(spareProc.isClosed).toBe(true)
    expect(disposedCount).toBe(1)
    expect(intentionallyDisposed).toContain(spareProc)

    // 2. Foreground start spawns 1 proc and stamps acpToolsSignature = "code:tools-v1"
    const first = await coordinator.ensureAcpSession(s)
    expect(spawnCount).toBe(1)
    expect(first.acpSessionId).toBe("spawned-1-sid-1")
    expect(s.acpToolsSignature).toBe(acpToolsSignatureFor(s))
    expect(s.acpToolsSignature).toBe("code:tools-v1")

    // 3. Tool signature changes mid-session -> closes stale sessionId and opens fresh sessionId on SAME proc!
    s.contextSnapshot = { toolSignature: "tools-v2" }
    const refreshed = await coordinator.ensureAcpSession(s)
    expect(spawnCount).toBe(1)
    expect(refreshed.proc).toBe(first.proc)
    expect(refreshed.acpSessionId).toBe("spawned-1-sid-2")
    expect((first.proc as any).closedSids).toEqual(["spawned-1-sid-1"])
    expect(s.acpToolsSignature).toBe("code:tools-v2")
  })
})
