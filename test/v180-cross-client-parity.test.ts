import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { guestStatusViewSchema } from "@openchamber/sdk/schemas"
import { Effect } from "effect"
import {
  parseJsoncObject,
  runCli,
  runCliDoctor,
  setupOpenCodeConfig,
} from "../bin/openchamber-antigravity-acp.mjs"
import {
  createAcpExtensionController,
  createExtensionHttpServer,
  normalizeOpenCodeRpcTarget,
} from "../extensions/openchamber-acp-status/service/acp-status.js"
import { resetSharedCatalogForTests } from "../src/catalog-health-store.js"
import { SessionBridgeManager } from "../src/session-bridge.js"

function makeStorageCtx(directory = "/tmp/acp-v180-test") {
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

describe("v1.8.0 Cross-Client Parity: Companion Extension URL/Model Hardening, CLI JSONC & agent-platform Diagnostics", () => {
  const origAuthMethod = process.env.ANTIGRAVITY_ACP_AUTH_METHOD
  const origGcpProject = process.env.GOOGLE_CLOUD_PROJECT
  const origGcpLocation = process.env.GOOGLE_CLOUD_LOCATION

  afterEach(() => {
    resetSharedCatalogForTests()
    if (origAuthMethod === undefined) delete process.env.ANTIGRAVITY_ACP_AUTH_METHOD
    else process.env.ANTIGRAVITY_ACP_AUTH_METHOD = origAuthMethod
    if (origGcpProject === undefined) delete process.env.GOOGLE_CLOUD_PROJECT
    else process.env.GOOGLE_CLOUD_PROJECT = origGcpProject
    if (origGcpLocation === undefined) delete process.env.GOOGLE_CLOUD_LOCATION
    else process.env.GOOGLE_CLOUD_LOCATION = origGcpLocation
  })

  test("companion extension strips embedded URL credentials into Basic Auth, supports OPENCODE_PASSWORD, rejects non-HTTP schemes safely, and forwards modelId to getState", async () => {
    // 1. Userinfo URL extraction + credential stripping
    const norm = normalizeOpenCodeRpcTarget({
      rawUrl: "http://admin:s3cr3t%21@127.0.0.1:49375/",
      fallbackUsername: "opencode",
      fallbackPassword: "ignored",
    })
    expect(norm.opencodeUrl).toBe("http://127.0.0.1:49375")
    expect(norm.opencodeUsername).toBe("admin")
    expect(norm.opencodePassword).toBe("s3cr3t!")
    expect(norm.invalidReason).toBeNull()

    // 2. Invalid / non-http(s) URL redacts userinfo and never crashes status view
    const badProto = normalizeOpenCodeRpcTarget({
      rawUrl: "file:///etc/passwd",
    })
    expect(badProto.invalidReason).toContain('Unsupported OpenCode server URL protocol "file:"')

    const badUrl = normalizeOpenCodeRpcTarget({
      rawUrl: "http://user:topsecret@::bad-host",
    })
    expect(badUrl.invalidReason).not.toContain("topsecret")

    // 3. End-to-end controller + HTTP GET /status?sessionId=...&modelId=...
    const rpcCalls: Array<{ url: string; auth: string; body: any }> = []
    const ctrl = createAcpExtensionController({
      env: { OPENCODE_PASSWORD: "daemon-env-password" },
      readSettings: async () => ({
        "opencode-url": "http://127.0.0.1:49375/",
      }),
      localUsageRunner: async () => ({
        ok: true,
        groups: [],
        rawText: "",
        error: null,
        fetchedAt: Date.now(),
      }),
      fetchImpl: (async (url: string, init?: RequestInit) => {
        rpcCalls.push({
          url: String(url),
          auth: String((init?.headers as any)?.Authorization ?? ""),
          body: JSON.parse(String(init?.body ?? "{}")),
        })
        if (String(url).includes("/getUsage")) {
          return new Response(
            JSON.stringify({
              output: { ok: true, groups: [], rawText: "", error: null, fetchedAt: Date.now() },
            }),
            { status: 200 },
          )
        }
        return new Response(
          JSON.stringify({
            output: {
              sessionID: "ses-oc-1",
              mode: "auto",
              codeModeEnabled: true,
              starting: false,
              acpSessionId: null,
              connected: false,
              busy: false,
              modelCount: 8,
              relayedToolCount: 3,
              lastError: null,
              cooldownUntil: Date.now() + 45_000,
            },
          }),
          { status: 200 },
        )
      }) as any,
    })

    const server = createExtensionHttpServer({
      serviceToken: "ext-svc-tok",
      controller: ctrl,
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
    const port = (server.address() as any).port
    try {
      const resp = await fetch(
        `http://127.0.0.1:${port}/status?sessionId=ses-oc-1&modelId=antigravity-acp%2Fclaude-sonnet-5-5`,
        {
          headers: { Authorization: "Bearer ext-svc-tok" },
        },
      )
      expect(resp.status).toBe(200)
      const view = await resp.json()
      expect(guestStatusViewSchema.safeParse(view).success).toBe(true)

      const getStateCall = rpcCalls.find((c) => c.url.includes("/getState"))
      expect(getStateCall).toBeDefined()
      expect(getStateCall?.body).toEqual({
        input: { sessionID: "ses-oc-1", modelID: "claude-sonnet-5-5" },
      })
      const expectedBasic =
        "Basic " + Buffer.from("opencode:daemon-env-password", "utf8").toString("base64")
      expect(getStateCall?.auth).toBe(expectedBasic)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  test("CLI parses JSONC opencode.json / opencode.jsonc with comments & trailing commas, guards user comments, and supports --version", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-v180-cli-"))
    try {
      // 1. parseJsoncObject preserves "//" inside URL strings while stripping comments & trailing commas
      const sampleJsonc = `{
        // Active OpenCode plugins
        "plugins": [
          "https://github.com/Cachey4467/openchamber-antigravity-acp", /* inline block */
        ],
      }`
      const parsed = parseJsoncObject(sampleJsonc)
      expect(parsed.hasComments).toBe(true)
      expect(parsed.doc.plugins).toEqual([
        "https://github.com/Cachey4467/openchamber-antigravity-acp",
      ])

      // 2. opencode.jsonc with comments is recognized by doctor AND left untouched when unchanged in setup
      const jsoncDir = path.join(tmpDir, "with-jsonc")
      fs.mkdirSync(jsoncDir, { recursive: true })
      const jsoncPath = path.join(jsoncDir, "opencode.jsonc")
      const originalJsonc = `{\n  // Keep my custom comment\n  "plugins": [\n    "github:Cachey4467/openchamber-antigravity-acp",\n  ],\n}\n`
      fs.writeFileSync(jsoncPath, originalJsonc, "utf8")

      const docReport = await runCliDoctor({
        configDir: jsoncDir,
        agyBin: process.execPath,
        opencodeBin: process.execPath,
      })
      const regCheck = docReport.checks.find((c: any) => c.id === "opencode-config")
      expect(regCheck?.status).toBe("pass")
      expect(regCheck?.detail).toContain("opencode.jsonc")

      // Unchanged setup does not touch or strip comments
      const unchangedSetup = setupOpenCodeConfig({ configDir: jsoncDir })
      expect(unchangedSetup.action).toBe("unchanged")
      expect(fs.readFileSync(jsoncPath, "utf8")).toBe(originalJsonc)

      // Mutating a commented file refuses unless allowStripComments is set
      expect(() =>
        setupOpenCodeConfig({ configDir: jsoncDir, mode: "plan" }),
      ).toThrow(/Refusing to overwrite JSONC comments/)
      expect(fs.readFileSync(jsoncPath, "utf8")).toBe(originalJsonc)

      const forcedSetup = setupOpenCodeConfig({
        configDir: jsoncDir,
        mode: "plan",
        allowStripComments: true,
      })
      expect(forcedSetup.action).toBe("updated")

      // 3. Trailing-comma opencode.json (no comments) updates smoothly without flags
      const trailingDir = path.join(tmpDir, "trailing-comma")
      fs.mkdirSync(trailingDir, { recursive: true })
      fs.writeFileSync(
        path.join(trailingDir, "opencode.json"),
        `{\n  "plugins": [\n    "other-plugin",\n  ],\n}\n`,
        "utf8",
      )
      const addedRes = setupOpenCodeConfig({ configDir: trailingDir, bridge: "pure-acp" })
      expect(addedRes.action).toBe("added")

      // 4. --version flag exits 0
      const chunks: string[] = []
      const origWrite = process.stdout.write.bind(process.stdout)
      ;(process.stdout as any).write = (chunk: any) => {
        chunks.push(String(chunk))
        return true
      }
      try {
        const code = await runCli(["--version", "--json"])
        expect(code).toBe(0)
      } finally {
        process.stdout.write = origWrite
      }
      const verJson = JSON.parse(chunks.join(""))
      const pkg = JSON.parse(
        fs.readFileSync(path.resolve(import.meta.dir, "../package.json"), "utf8"),
      )
      expect(verJson.name).toBe("openchamber-antigravity-acp")
      expect(verJson.version).toBe(pkg.version)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test("agent-platform Vertex diagnostics parity across server getDiagnostics & CLI doctor + provider-prefixed getState modelID", async () => {
    process.env.ANTIGRAVITY_ACP_AUTH_METHOD = "agent-platform"
    delete process.env.GOOGLE_CLOUD_PROJECT
    delete process.env.GOOGLE_CLOUD_LOCATION

    let usageQueries = 0
    const bridge = new SessionBridgeManager(makeStorageCtx(), "/tmp/acp-v180-test", undefined, {
      queryVersion: async () => ({
        ok: true,
        binaryPath: "/usr/local/bin/agy",
        version: "1.6.4",
        error: null,
      }),
      queryUsage: async () => {
        usageQueries++
        return { ok: true, groups: [], rawText: "", error: null, fetchedAt: Date.now() }
      },
    })

    // 1. Missing GOOGLE_CLOUD_PROJECT -> fail (zero consumer `agy usage` calls!)
    const missingProjServer = await bridge.getDiagnostics()
    expect(usageQueries).toBe(0)
    expect(missingProjServer.checks.find((c) => c.id === "acp-auth")?.status).toBe("fail")

    // 2. Project set, location unset -> warn
    process.env.GOOGLE_CLOUD_PROJECT = "vertex-demo-proj"
    const missingLocServer = await bridge.getDiagnostics()
    expect(missingLocServer.checks.find((c) => c.id === "acp-auth")?.status).toBe("warn")

    // 3. Project + location set -> pass across both server getDiagnostics and CLI doctor
    process.env.GOOGLE_CLOUD_LOCATION = "us-central1"
    const healthyServer = await bridge.getDiagnostics()
    expect(healthyServer.checks.find((c) => c.id === "acp-auth")?.status).toBe("pass")
    expect(usageQueries).toBe(0)

    const cliDoc = await runCliDoctor({
      agyBin: process.execPath,
      opencodeBin: process.execPath,
      env: {
        ...process.env,
        ANTIGRAVITY_ACP_AUTH_METHOD: "agent-platform",
        GOOGLE_CLOUD_PROJECT: "vertex-demo-proj",
        GOOGLE_CLOUD_LOCATION: "us-central1",
      },
    })
    expect(cliDoc.checks.find((c: any) => c.id === "acp-auth")?.status).toBe("pass")

    // 4. Provider-prefixed modelID in getState resolves per-bucket cooldowns cleanly
    const tripped = bridge.tripCircuitBreaker("quota limit", "gemini")
    expect(
      bridge.getState("ses-prefixed", "antigravity-acp/gemini-4-neon").cooldownUntil,
    ).toBe(tripped.until)
    expect(
      bridge.getState("ses-prefixed", "antigravity-acp/claude-sonnet-5-5").cooldownUntil,
    ).toBeNull()

    await bridge.disposeAll()
  })
})
