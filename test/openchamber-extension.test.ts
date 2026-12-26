import { describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import fs from "node:fs"
import http from "node:http"
import net from "node:net"
import path from "node:path"
import {
  guestStatusViewSchema,
  parseManifestJson,
  quotaProviderSchemasV1,
} from "@openchamber/sdk/schemas"
import {
  buildExecInvocation,
  buildWorkStatusView,
  parseAgyUsageOutput,
  readQuotaProviderRequest,
  toOpenChamberQuotaUsageData,
} from "../extensions/openchamber-acp-status/service/acp-status.js"

const REPO_ROOT = path.resolve(import.meta.dir, "..")
const EXT_ROOT = path.join(REPO_ROOT, "extensions", "openchamber-acp-status")

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      const port = typeof addr === "object" && addr ? addr.port : 0
      srv.close((err) => (err ? reject(err) : resolve(port)))
    })
    srv.on("error", reject)
  })
}

function listenServer(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address()
      resolve(typeof addr === "object" && addr ? addr.port : 0)
    })
    server.on("error", reject)
  })
}

const SAMPLE_USAGE_JSON = JSON.stringify({
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          description: "Gemini quota",
          buckets: [
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.8336,
              reset_time: "2026-12-26T22:10:14Z",
            },
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.32,
              reset_time: "2026-12-30T09:00:00Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          description: "Claude/GPT quota",
          buckets: [
            {
              id: "claude-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.12,
              reset_time: "2026-12-26T20:30:00Z",
            },
            {
              id: "claude-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.74,
              reset_time: "2026-12-31T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
})

describe("OpenChamber Companion Extension (root Git-URL manifest & extensions/openchamber-acp-status)", () => {
  test("both root package.json (1-click Git install) and subfolder manifest parse cleanly against @openchamber/sdk and stay version-synced", () => {
    const rootPkgRaw = fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")
    const rootPkg = JSON.parse(rootPkgRaw)
    const extPkgRaw = fs.readFileSync(path.join(EXT_ROOT, "package.json"), "utf8")
    const extPkg = JSON.parse(extPkgRaw)

    expect(extPkg.version).toBe(rootPkg.version)

    const rootParsed = parseManifestJson(rootPkgRaw, { hostVersion: "2.12.0" })
    expect(rootParsed.ok).toBe(true)
    if (rootParsed.ok) {
      expect(rootParsed.manifest.contributes.panel.id).toBe("antigravity-acp")
      expect(rootParsed.manifest.contributes.providerLogos?.["antigravity-acp"]).toBe(
        "extensions/openchamber-acp-status/icon.svg",
      )
      expect(rootParsed.manifest.contributes.service?.entry).toBe(
        "extensions/openchamber-acp-status/service/main.js",
      )
      expect(rootParsed.manifest.contributes.service?.provides).toEqual(["quota"])
    }

    const parsed = parseManifestJson(extPkgRaw, { hostVersion: "2.12.0" })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return

    expect(parsed.manifest.contributes.panel.id).toBe("antigravity-acp")
    expect(parsed.manifest.contributes.providerLogos?.["antigravity-acp"]).toBe("icon.svg")
    expect(parsed.manifest.contributes.service?.provides).toEqual(["quota"])

    const iconPath = path.join(EXT_ROOT, "icon.svg")
    expect(fs.existsSync(iconPath)).toBe(true)
    expect(fs.statSync(iconPath).size).toBeGreaterThan(20)

    const mainPath = path.join(EXT_ROOT, "service", "main.js")
    const helperPath = path.join(EXT_ROOT, "service", "acp-status.js")
    expect(fs.existsSync(mainPath)).toBe(true)
    expect(fs.existsSync(helperPath)).toBe(true)

    const mainCode = fs.readFileSync(mainPath, "utf8")
    const helperCode = fs.readFileSync(helperPath, "utf8")
    expect(mainCode).toContain("OPENCHAMBER_SERVICE_PORT")
    expect(mainCode).not.toMatch(/from\s+["']@openchamber\/sdk/)
    expect(helperCode).not.toMatch(/from\s+["']@openchamber\/sdk/)
  })

  test("POST /quota wire parser and QuotaProviderUsageData conform strictly to quotaProviderSchemasV1", () => {
    expect(readQuotaProviderRequest("not-json")).toBeNull()
    expect(
      readQuotaProviderRequest(
        JSON.stringify({ v: 2, requestId: "r1", method: "usage.read", provider: "ext-antigravity-acp", input: { credentials: {} } }),
      ),
    ).toBeNull()

    const validReq = readQuotaProviderRequest(
      JSON.stringify({
        v: 1,
        requestId: "req-1",
        method: "usage.read",
        provider: "ext-antigravity-acp",
        input: { credentials: {} },
      }),
    )
    expect(validReq?.method).toBe("usage.read")

    const parsedUsage = parseAgyUsageOutput(SAMPLE_USAGE_JSON, 1_798_270_000_000)
    const quotaData = toOpenChamberQuotaUsageData(parsedUsage)
    const validated = quotaProviderSchemasV1.usage.safeParse(quotaData)
    expect(validated.success).toBe(true)
    expect(quotaData.ok).toBe(true)
    expect(quotaData.usage?.windows["Gemini 5h"]?.usedPercent).toBe(16.64)
    expect(quotaData.usage?.windows["Gemini 5h"]?.windowSeconds).toBe(18_000)
    expect(quotaData.usage?.windows["Gemini Weekly"]?.windowSeconds).toBe(604_800)
    expect(quotaData.usage?.models?.["Gemini Models"]?.windows["5h"]?.usedPercent).toBe(16.64)

    // Error state omits nullable null on `error` so strict Zod validation succeeds
    const errQuotaData = toOpenChamberQuotaUsageData({
      ok: false,
      groups: [],
      rawText: "",
      error: "agy CLI missing",
      fetchedAt: 1_798_270_000_000,
    })
    const errValidated = quotaProviderSchemasV1.usage.safeParse(errQuotaData)
    expect(errValidated.success).toBe(true)
    expect(errQuotaData.ok).toBe(false)
    expect(errQuotaData.configured).toBe(true)
  })

  test("Work Status views (local quota-only and remote OpenCode RPC session controls) conform strictly to guestStatusViewSchema", () => {
    const nowMs = Date.parse("2026-12-26T19:00:00Z")
    const usage = parseAgyUsageOutput(SAMPLE_USAGE_JSON, nowMs)

    // 1. Zero-config local agy mode
    const localView = buildWorkStatusView({ usage, rpcConfigured: false, nowMs })
    const localParsed = guestStatusViewSchema.safeParse(localView)
    expect(localParsed.success).toBe(true)
    expect(localView.rows).toHaveLength(4)
    expect(localView.controls).toEqual([{ kind: "button", id: "refresh-quota", label: "Refresh" }])

    // 2. Full OpenCode RPC session mode (with cooldown + lastError + interactive segmented controls)
    const rpcView = buildWorkStatusView({
      usage,
      rpcConfigured: true,
      nowMs,
      sessionState: {
        sessionID: "ses-oc-1",
        mode: "accept-edits",
        codeModeEnabled: true,
        starting: false,
        acpSessionId: "acp-123",
        connected: true,
        busy: false,
        modelCount: 9,
        relayedToolCount: 14,
        lastError: "Cooldown active on Gemini bucket",
        cooldownUntil: nowMs + 42_000,
      },
    })
    const rpcParsed = guestStatusViewSchema.safeParse(rpcView)
    expect(rpcParsed.success).toBe(true)
    expect(rpcView.controls?.map((c) => c.id)).toEqual(["refresh-quota", "reload-models", "run-doctor"])
    expect(rpcView.rows[0]?.id).toBe("acp-session")

    const doctorView = buildWorkStatusView({
      usage,
      rpcConfigured: true,
      nowMs,
      doctorReport: {
        overall: "degraded",
        binary: { version: "1.6.4" },
        catalog: { modelCount: 8 },
        checks: [
          {
            id: "quota-pools",
            label: "Subscription Quota",
            status: "warn",
            detail: "Claude/GPT: 5h 12%",
            hint: "One or more quota windows are at or below 15% remaining.",
          },
        ],
      },
    })
    expect(guestStatusViewSchema.safeParse(doctorView).success).toBe(true)
    expect(doctorView.rows.find((r: any) => r.id === "acp-doctor")?.value).toContain("agy v1.6.4")
    expect(doctorView.rows.find((r: any) => r.id === "acp-doctor-alert")?.tone).toBe("warning")

    // 3. Cross-platform Windows .cmd wrapping
    const winInv = buildExecInvocation("C:\\Program Files\\Antigravity\\bin\\agy.cmd", ["usage", "--json"], "win32", {
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
    })
    expect(winInv.file).toBe("C:\\Windows\\System32\\cmd.exe")
    expect(winInv.options.windowsVerbatimArguments).toBe(true)
  })

  test("spawned service/main.js process serves /health, /quota, and interactive /status RPC controls end-to-end", async () => {
    const rpcCalls: Array<{ method: string; input: any; auth: string | undefined; query: string }> = []
    let liveState = {
      sessionID: "ses-live-1",
      mode: "auto",
      codeModeEnabled: true,
      starting: false,
      acpSessionId: "acp-live-1",
      connected: true,
      busy: false,
      modelCount: 9,
      relayedToolCount: 12,
      lastError: null as string | null,
      cooldownUntil: null as number | null,
    }

    // 1. Mock OpenCode v2 RPC server
    const mockOpenCode = http.createServer((req, res) => {
      let body = ""
      req.on("data", (c) => (body += c))
      req.on("end", () => {
        const u = new URL(req.url ?? "/", "http://127.0.0.1")
        const method = u.pathname.split("/").pop() ?? ""
        const parsed = body ? JSON.parse(body) : {}
        rpcCalls.push({
          method,
          input: parsed.input,
          auth: req.headers.authorization,
          query: u.search,
        })

        if (method === "getUsage") {
          const out = parseAgyUsageOutput(SAMPLE_USAGE_JSON)
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ output: out }))
          return
        }
        if (method === "getState") {
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ output: liveState }))
          return
        }
        if (method === "setMode") {
          liveState = { ...liveState, mode: parsed.input.mode }
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ output: liveState }))
          return
        }
        if (method === "setCodeMode") {
          liveState = { ...liveState, codeModeEnabled: parsed.input.codeModeEnabled }
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ output: liveState }))
          return
        }
        if (method === "resetSession") {
          liveState = { ...liveState, connected: false, acpSessionId: null }
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ output: liveState }))
          return
        }
        if (method === "reloadModels") {
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ output: { modelCount: 11 } }))
          return
        }
        if (method === "getDiagnostics") {
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(
            JSON.stringify({
              output: {
                ok: true,
                overall: "healthy",
                pluginVersion: "0.8.0",
                platform: "linux",
                binary: { found: true, path: "/usr/local/bin/agy", version: "1.6.4", error: null },
                auth: { method: "oauth-personal", ok: true, detail: "oauth-personal (verified)" },
                catalog: { source: "live", modelCount: 8, variantCount: 23, defaultContextLimit: 1048576 },
                relay: { running: true, port: 43123, defaultCodeMode: true },
                pool: { activeProcesses: 1, idleSessions: 0, warmSpareReady: false, activeCooldowns: [] },
                checks: [{ id: "agy-binary", label: "Antigravity CLI", status: "pass", detail: "v1.6.4", hint: null }],
                checkedAt: Date.now(),
              },
            }),
          )
          return
        }
        res.writeHead(404).end()
      })
    })
    const openCodePort = await listenServer(mockOpenCode)

    // 2. Mock OpenChamber Host Callback server (`/service/call` -> `settings.read`)
    const serviceToken = "oc-service-secret-token"
    const mockHostCallback = http.createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${serviceToken}`) {
        res.writeHead(401).end()
        return
      }
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(
        JSON.stringify({
          result: {
            settings: {
              "opencode-url": `http://127.0.0.1:${openCodePort}`,
              "opencode-username": "opencode",
              "opencode-password": "remote-secret-pw",
            },
          },
        }),
      )
    })
    const hostCallbackPort = await listenServer(mockHostCallback)

    // 3. Spawn real extension service/main.js process
    const servicePort = await getFreePort()
    const child = spawn(process.execPath, [path.join(EXT_ROOT, "service", "main.js")], {
      env: {
        ...process.env,
        OPENCHAMBER_SERVICE_PORT: String(servicePort),
        OPENCHAMBER_SERVICE_TOKEN: serviceToken,
        OPENCHAMBER_HOST_CALLBACK_URL: `http://127.0.0.1:${hostCallbackPort}`,
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })

    const baseUrl = `http://127.0.0.1:${servicePort}`
    const authHeaders = {
      Authorization: `Bearer ${serviceToken}`,
      "Content-Type": "application/json",
    }

    try {
      // Wait for /health
      let healthy = false
      for (let i = 0; i < 40; i++) {
        try {
          const r = await fetch(`${baseUrl}/health`, { headers: authHeaders })
          if (r.status === 200) {
            healthy = true
            break
          }
        } catch {}
        await new Promise((r) => setTimeout(r, 40))
      }
      expect(healthy).toBe(true)

      // Unauthorized request rejected with 401
      const unauth = await fetch(`${baseUrl}/health`)
      expect(unauth.status).toBe(401)

      // POST /quota
      const quotaRes = await fetch(`${baseUrl}/quota`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          v: 1,
          requestId: "q-1",
          method: "usage.read",
          provider: "ext-antigravity-acp",
          input: { credentials: {} },
        }),
      })
      expect(quotaRes.status).toBe(200)
      const quotaJson = (await quotaRes.json()) as any
      expect(quotaProviderSchemasV1.usage.safeParse(quotaJson.data).success).toBe(true)
      const expectedBasic = "Basic " + Buffer.from("opencode:remote-secret-pw").toString("base64")
      expect(rpcCalls[0]?.auth).toBe(expectedBasic)

      // GET /status with sessionId & directory
      const statusRes = await fetch(
        `${baseUrl}/status?sessionId=ses-live-1&directory=${encodeURIComponent("/workspace/demo")}`,
        { headers: authHeaders },
      )
      expect(statusRes.status).toBe(200)
      const statusJson = (await statusRes.json()) as any
      expect(guestStatusViewSchema.safeParse(statusJson).success).toBe(true)

      // POST /status actions: set-mode -> plan, set-bridge -> pure, reset-session, reload-models, run-doctor, refresh-quota
      for (const act of [
        { id: "set-mode", value: "plan" },
        { id: "set-bridge", value: "pure" },
        { id: "reset-session" },
        { id: "reload-models" },
        { id: "run-doctor" },
        { id: "refresh-quota" },
      ]) {
        const actRes = await fetch(
          `${baseUrl}/status?sessionId=ses-live-1&directory=${encodeURIComponent("/workspace/demo")}`,
          {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify(act),
          },
        )
        expect(actRes.status).toBe(200)
      }

      // Verify state mutated on subsequent GET /status
      const afterStatus = (await (
        await fetch(`${baseUrl}/status?sessionId=ses-live-1`, { headers: authHeaders })
      ).json()) as any
      expect(guestStatusViewSchema.safeParse(afterStatus).success).toBe(true)
      const approvalRow = afterStatus.rows.find((r: any) => r.id === "acp-approval")
      const bridgeRow = afterStatus.rows.find((r: any) => r.id === "acp-bridge")
      const doctorRow = afterStatus.rows.find((r: any) => r.id === "acp-doctor")
      expect(approvalRow.content.value).toBe("plan")
      expect(bridgeRow.content.value).toBe("pure")
      expect(doctorRow?.value).toContain("Healthy · agy v1.6.4 · 8 models")
    } finally {
      child.kill()
      mockOpenCode.close()
      mockHostCallback.close()
    }
  })
})
