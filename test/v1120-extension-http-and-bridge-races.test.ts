import fs from "node:fs"
import net from "node:net"
import path from "node:path"
import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import {
  SessionBridgeManager,
  resetSharedCatalogForTests,
} from "../src/session-bridge.js"
import { StaleAcpStartError } from "../src/session-lifecycle.js"
import { STORAGE_KEY_PREFIX } from "../src/session-persistence.js"
import {
  QUOTA_PROVIDER_PATH,
  STATUS_SECTION_PATH,
  createAcpExtensionController,
  createExtensionHttpServer,
} from "../extensions/openchamber-acp-status/service/acp-status.js"

const REPO_ROOT = path.resolve(import.meta.dir, "..")

function makeMockCtx() {
  const store = new Map<string, unknown>()
  return {
    store,
    ctx: {
      location: { directory: "/tmp/acp-v1120-test" },
      options: {},
      storage: {
        get: (k: string) => Effect.succeed(store.get(k)),
        set: (k: string, v: unknown) => Effect.sync(() => void store.set(k, v)),
        remove: (k: string) => Effect.sync(() => void store.delete(k)),
      },
      session: {
        get: ({ sessionID }: { sessionID: string }) =>
          Effect.succeed({ id: sessionID, location: { directory: "/tmp/acp-v1120-test" } }),
        update: () => Effect.void,
      },
      permission: {
        assert: () => Effect.void,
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

describe("v1.12.0 SessionBridgeManager pre-prompt abort & post-fork stale-reset races", () => {
  afterEach(() => resetSharedCatalogForTests())

  test("pre-aborted abortSignal returns immediate error stream with zero spawned processes or prompts", async () => {
    const { ctx } = makeMockCtx()
    let spawns = 0
    let prompts = 0
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-v1120-test", undefined, {
      createProc: () => {
        spawns++
        return {
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-never" }),
          setModel: async () => {},
          setMode: async () => {},
          prompt: async () => {
            prompts++
            return { stopReason: "end_turn" }
          },
          closeSession: async () => {},
          dispose: async () => {},
        } as any
      },
    })

    try {
      const ac = new AbortController()
      ac.abort(new Error("user cancelled before send"))
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const { stream } = await lm.doStream({
        headers: { "x-opencode-session-id": "ses-pre-abort" },
        abortSignal: ac.signal,
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      } as any)
      const parts = await readAllParts(stream)
      expect(spawns).toBe(0)
      expect(prompts).toBe(0)
      const errPart = parts.find((p) => p.type === "error")
      expect(errPart).toBeDefined()
      expect(errPart.error.message).toContain("user cancelled before send")
    } finally {
      await bridge.disposeAll()
    }
  })

  test("concurrent resetSession landing during revert checkpoint forkSession aborts with StaleAcpStartError without prompting disposed proc", async () => {
    const { ctx, store } = makeMockCtx()
    store.set(`${STORAGE_KEY_PREFIX}ses-fork-race`, "acp-existing-1")

    let prompts = 0
    let resolveFork!: (val: any) => void
    let forkEntered!: () => void
    const forkEnteredPromise = new Promise<void>((r) => {
      forkEntered = r
    })

    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-v1120-test", undefined, {
      revertCheckpointsEnabled: true,
      createProc: () =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
          newSession: async () => ({ sessionId: "acp-new" }),
          setModel: async () => {},
          setMode: async () => {},
          forkSession: async () => {
            forkEntered()
            return await new Promise((resolve) => {
              resolveFork = resolve
            })
          },
          prompt: async () => {
            prompts++
            return { stopReason: "end_turn" }
          },
          closeSession: async () => {},
          dispose: async () => {},
        }) as any,
    })

    try {
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const turnPromise = lm.doStream({
        headers: { "x-opencode-session-id": "ses-fork-race" },
        prompt: [
          { role: "user", content: [{ type: "text", text: "turn 1" }] },
          {
            role: "assistant",
            content: [
              {
                type: "text",
                text: "reply 1",
                providerMetadata: { "antigravity-acp": { acp: true } },
              },
            ],
          },
          { role: "user", content: [{ type: "text", text: "turn 2" }] },
        ],
      } as any)

      await forkEnteredPromise
      // Reset the session while forkSession is still awaiting
      await bridge.resetSession("ses-fork-race")
      // Now let forkSession finish with a stale fork id
      resolveFork({ sessionId: "acp-stale-fork" })

      await expect(turnPromise).rejects.toBeInstanceOf(StaleAcpStartError)
      expect(prompts).toBe(0)
      // Reset wiped persisted session mapping; the stale turn must not have resurrected it
      expect(store.get(`${STORAGE_KEY_PREFIX}ses-fork-race`)).toBeUndefined()
    } finally {
      await bridge.disposeAll()
    }
  })
})

describe("v1.12.0 Companion Extension fast 413, RPC timeout budgets & clean keep-alive shutdown", () => {
  test("createExtensionHttpServer fast-rejects oversized Content-Length on both quota and status POST endpoints", async () => {
    const token = "ext-v1120-secret"
    const ctrl = createAcpExtensionController({
      env: {},
      readSettings: async () => ({}),
      localUsageRunner: async () => ({
        ok: true,
        groups: [],
        rawText: "",
        error: null,
        fetchedAt: Date.now(),
      }),
    })
    const server = createExtensionHttpServer({
      serviceToken: token,
      controller: ctrl,
      maxBodyBytes: 128,
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
    const addr = server.address() as net.AddressInfo

    const sendRawOversized = (reqPath: string) =>
      new Promise<string>((resolve, reject) => {
        const sock = net.connect({ host: "127.0.0.1", port: addr.port })
        let data = ""
        sock.on("connect", () => {
          sock.write(
            [
              `POST ${reqPath} HTTP/1.1`,
              "Host: 127.0.0.1",
              `Authorization: Bearer ${token}`,
              "Content-Type: application/json",
              "Content-Length: 50000",
              "Connection: close",
              "",
              "{}",
            ].join("\r\n"),
          )
        })
        sock.on("data", (chunk) => {
          data += chunk.toString("utf8")
        })
        sock.on("end", () => resolve(data))
        sock.on("error", reject)
      })

    try {
      const quotaResp = await sendRawOversized(QUOTA_PROVIDER_PATH)
      expect(quotaResp).toContain("HTTP/1.1 413")
      expect(quotaResp).toContain("payload-too-large")

      const statusResp = await sendRawOversized(STATUS_SECTION_PATH)
      expect(statusResp).toContain("HTTP/1.1 413")
      expect(statusResp).toContain("Payload too large")
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  test("handleStatusAction invokes reload-models & run-doctor cleanly and service/main.js closes keep-alive connections on shutdown", async () => {
    const calledUrls: string[] = []
    const ctrl = createAcpExtensionController({
      env: {},
      readSettings: async () => ({ "opencode-url": "http://127.0.0.1:49375" }),
      fetchImpl: (async (url: string) => {
        calledUrls.push(url)
        if (url.includes("/reloadModels")) {
          return new Response(JSON.stringify({ output: { modelCount: 8 } }), { status: 200 })
        }
        if (url.includes("/getDiagnostics")) {
          return new Response(
            JSON.stringify({
              output: {
                ok: true,
                overall: "healthy",
                pluginVersion: "1.12.0",
                binary: { found: true, path: "/usr/bin/agy", version: "1.6.4", error: null },
                catalog: { source: "live", modelCount: 8, variantCount: 24, defaultContextLimit: 1048576 },
                pool: { activeProcesses: 1, idleSessions: 0, warmSpareReady: true },
                checks: [],
              },
            }),
            { status: 200 },
          )
        }
        return new Response("{}", { status: 404 })
      }) as any,
    })

    const reloadOut = await ctrl.handleStatusAction({ id: "reload-models", directory: "/proj" })
    expect(reloadOut).toEqual({ ok: true, modelCount: 8 })

    const doctorOut = await ctrl.handleStatusAction({
      id: "run-doctor",
      sessionId: "ses-1",
      directory: "/proj",
    })
    expect(doctorOut).toEqual({ ok: true, overall: "healthy" })
    expect(calledUrls.some((u) => u.includes("/reloadModels"))).toBe(true)
    expect(calledUrls.some((u) => u.includes("/getDiagnostics"))).toBe(true)

    const mainSrc = fs.readFileSync(
      path.join(REPO_ROOT, "extensions", "openchamber-acp-status", "service", "main.js"),
      "utf8",
    )
    expect(mainSrc).toContain("closeIdleConnections")
    expect(mainSrc).toContain("closeAllConnections")
    expect(mainSrc).toContain('server.on("error"')
  })
})
