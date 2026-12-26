import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import {
  probeLiveOpenCodeRpc,
  resolveLiveOpenCodeTarget,
  runCliDoctor,
  setupOpenCodeConfig,
} from "../bin/openchamber-antigravity-acp.mjs"
import { resetSharedCatalogForTests } from "../src/catalog-health-store.js"
import { SessionBridgeManager } from "../src/session-bridge.js"

function makeStorageCtx() {
  const store = new Map<string, unknown>()
  return {
    _store: store,
    location: { directory: "/tmp/acp-v120-test" },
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

describe("v1.2.0 AuxiliaryRequestRunner Concurrency/Cleanup & CLI Doctor Live OpenCode RPC Probe", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
  })

  test("AuxiliaryRequestRunner bounds concurrent workers, reaps throwaway conversation IDs, and skips spawning when aborted while queued", async () => {
    const ctx = makeStorageCtx()
    const cleanedIds: string[] = []
    let liveAuxProcs = 0
    let peakAuxProcs = 0
    let totalSpawns = 0
    const releaseGates: Array<() => void> = []

    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-v120-test", undefined, {
      maxConcurrentAuxiliary: 2,
      cleanConversations: (ids) => {
        cleanedIds.push(...ids)
      },
      createProc: ({ onUpdate }) => {
        const idx = ++totalSpawns
        liveAuxProcs++
        if (liveAuxProcs > peakAuxProcs) peakAuxProcs = liveAuxProcs
        let closed = false
        const sid = `aux-throwaway-${idx}`
        return {
          get isClosed() {
            return closed
          },
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: sid }),
          setMode: async () => {},
          setModel: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => true,
          prompt: async (s: string) => {
            await new Promise<void>((resolve) => {
              releaseGates.push(resolve)
            })
            onUpdate?.(s, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: `summary-${idx}` },
            })
            return { stopReason: "end_turn" }
          },
          dispose: async () => {
            if (!closed) {
              closed = true
              liveAuxProcs--
            }
          },
        } as any
      },
    })

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const queuedAbort = new AbortController()

    // Launch 5 auxiliary requests simultaneously with maxConcurrentAuxiliary = 2:
    // #1 and #2 enter slots immediately; #3, #4, #5 queue. Abort #4 while still queued!
    const runs = [1, 2, 3, 4, 5].map(async (n) => {
      const { stream } = await lm.doStream({
        headers: {
          "x-opencode-session-id": `ses-aux-${n}`,
          "x-opencode-request-kind": n % 2 === 0 ? "generate" : "compaction",
        },
        ...(n === 4 ? { abortSignal: queuedAbort.signal } : {}),
        prompt: [{ role: "user", content: [{ type: "text", text: `compact ${n}` }] }],
      } as any)
      return drainStream(stream)
    })

    // Wait until the first 2 workers hit their prompt gate
    while (releaseGates.length < 2) {
      await new Promise((r) => setTimeout(r, 5))
    }
    expect(liveAuxProcs).toBe(2)
    expect(totalSpawns).toBe(2)

    // Abort #4 while it is still waiting in the concurrency queue -> must NEVER spawn a proc!
    queuedAbort.abort()

    // Release active workers in waves until the remaining 4 finish
    while (releaseGates.length > 0 || liveAuxProcs > 0) {
      const gate = releaseGates.shift()
      if (gate) gate()
      await new Promise((r) => setTimeout(r, 5))
    }

    const results = await Promise.all(runs)
    expect(peakAuxProcs).toBe(2)
    // Only 4 processes ever spawned (#4 aborted while queued before slot grant)
    expect(totalSpawns).toBe(4)
    expect(results[3]?.some((p) => p.type === "error")).toBe(true)
    for (const okIdx of [0, 1, 2, 4]) {
      expect(results[okIdx]?.some((p) => p.type === "finish")).toBe(true)
    }

    // Every throwaway auxSessionId was reaped via cleanConversations!
    expect(cleanedIds.sort()).toEqual([
      "aux-throwaway-1",
      "aux-throwaway-2",
      "aux-throwaway-3",
      "aux-throwaway-4",
    ])
    expect(liveAuxProcs).toBe(0)

    await bridge.disposeAll()
  })

  test("CLI doctor resolves service.json & explicit URLs with credential redaction and distinguishes live 200 / 404 (restart needed) / 401 / offline states", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-v120-doctor-"))
    let serverMode: "healthy" | "not_loaded_404" | "unauth_401" = "healthy"
    const expectedAuth = `Basic ${Buffer.from("opencode:top-secret-pw").toString("base64")}`

    const server = http.createServer((req, res) => {
      if (req.headers.authorization !== expectedAuth || serverMode === "unauth_401") {
        res.writeHead(401, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "unauthorized" }))
        return
      }
      if (serverMode === "not_loaded_404") {
        res.writeHead(404, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "route not found" }))
        return
      }
      if (req.url?.startsWith("/api/rpc/antigravity-acp/getDiagnostics") && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(
          JSON.stringify({
            output: {
              overall: "healthy",
              pluginVersion: "1.2.0",
              catalog: { modelCount: 8 },
              checks: [],
            },
          }),
        )
        return
      }
      res.writeHead(404)
      res.end()
    })

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
    try {
      const port = (server.address() as { port: number }).port

      // 1. Userinfo password redaction & wildcard 0.0.0.0 / IPv6 normalization
      const explicitTarget = resolveLiveOpenCodeTarget({
        opencodeUrl: `http://opencode:top-secret-pw@127.0.0.1:${port}/`,
      })
      expect(explicitTarget?.safeUrl).toBe(`http://127.0.0.1:${port}`)
      expect(explicitTarget?.safeUrl).not.toContain("top-secret-pw")
      expect(explicitTarget?.password).toBe("top-secret-pw")

      const cfgDir = path.join(tmpDir, "oc-cfg")
      setupOpenCodeConfig({ configDir: cfgDir })
      fs.writeFileSync(
        path.join(cfgDir, "service.json"),
        JSON.stringify({ hostname: "0.0.0.0", port, password: "top-secret-pw" }),
      )
      const discoveredTarget = resolveLiveOpenCodeTarget({ configDir: cfgDir, env: {} })
      expect(discoveredTarget?.explicit).toBe(false)
      expect(discoveredTarget?.baseUrl).toBe(`http://127.0.0.1:${port}`)

      fs.writeFileSync(
        path.join(cfgDir, "service.json"),
        JSON.stringify({ hostname: "::1", port, password: "top-secret-pw" }),
      )
      expect(resolveLiveOpenCodeTarget({ configDir: cfgDir, env: {} })?.baseUrl).toBe(
        `http://[::1]:${port}`,
      )

      // Restore IPv4 service.json for live HTTP checks
      fs.writeFileSync(
        path.join(cfgDir, "service.json"),
        JSON.stringify({ hostname: "0.0.0.0", port, password: "top-secret-pw" }),
      )

      // Create fake agy & opencode binaries for full runCliDoctor run
      const fakeAgyMjs = path.join(tmpDir, "fake-agy.mjs")
      fs.writeFileSync(
        fakeAgyMjs,
        `#!/usr/bin/env node
const args = process.argv.slice(2)
if (args.includes("--version")) {
  process.stdout.write("agy 1.6.4\\n")
  process.exit(0)
}
if (args[0] === "usage") {
  process.stdout.write(JSON.stringify({
    command: {
      data: {
        groups: [{ name: "Gemini", buckets: [{ id: "g5", name: "5h", window: "5h", remaining_fraction: 0.9 }] }]
      }
    }
  }) + "\\n")
}
`,
        { mode: 0o755 },
      )
      const fakeOcMjs = path.join(tmpDir, "fake-oc.mjs")
      fs.writeFileSync(
        fakeOcMjs,
        '#!/usr/bin/env node\nprocess.stdout.write("opencode 2.6.7\\n")\n',
        { mode: 0o755 },
      )
      let agyBin = fakeAgyMjs
      let ocBin = fakeOcMjs
      if (process.platform === "win32") {
        agyBin = path.join(tmpDir, "fake-agy.cmd")
        fs.writeFileSync(agyBin, `@"${process.execPath}" "${fakeAgyMjs}" %*\r\n`)
        ocBin = path.join(tmpDir, "fake-oc.cmd")
        fs.writeFileSync(ocBin, `@"${process.execPath}" "${fakeOcMjs}" %*\r\n`)
      }

      // 2. Auto-discovered service.json -> 200 healthy loaded plugin!
      const healthyReport = await runCliDoctor({
        configDir: cfgDir,
        agyBin,
        opencodeBin: ocBin,
        env: { PATH: process.env.PATH ?? "" },
      })
      expect(healthyReport.ok).toBe(true)
      expect(healthyReport.overall).toBe("healthy")
      const livePass = healthyReport.checks.find((c: any) => c.id === "opencode-live-rpc")
      expect(livePass?.status).toBe("pass")
      expect(livePass?.detail).toContain("plugin v1.2.0 active in memory")
      expect(livePass?.detail).toContain("8 models")
      expect(JSON.stringify(healthyReport)).not.toContain("top-secret-pw")

      // 3. 404 -> daemon running, but plugin not loaded in memory yet (needs restart!)
      serverMode = "not_loaded_404"
      const needsRestart = await probeLiveOpenCodeRpc(explicitTarget)
      expect(needsRestart?.status).toBe("warn")
      expect(needsRestart?.hint).toContain("opencode service restart")

      // 4. 401 -> fail on explicit URL, warn on auto-discovered service.json
      serverMode = "unauth_401"
      expect((await probeLiveOpenCodeRpc(explicitTarget))?.status).toBe("fail")
      expect((await probeLiveOpenCodeRpc(discoveredTarget))?.status).toBe("warn")

      // 5. Close server -> connection refused is fail on explicit URL, warn on service.json
      await new Promise<void>((resolve) => server.close(() => resolve()))
      expect((await probeLiveOpenCodeRpc(explicitTarget))?.status).toBe("fail")
      expect((await probeLiveOpenCodeRpc(discoveredTarget))?.status).toBe("warn")
    } finally {
      try {
        server.close()
      } catch {}
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  })
})
