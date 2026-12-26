import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import http from "node:http"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import {
  createAcpExtensionController,
  createExtensionHttpServer,
} from "../extensions/openchamber-acp-status/service/acp-status.js"
import { AcpProcess } from "../src/acp-client.js"
import { resetSharedCatalogForTests } from "../src/catalog-health-store.js"
import { McpRelayServer, verifyBearerHeader } from "../src/mcp-relay.js"
import { SessionBridgeManager } from "../src/session-bridge.js"
import { PLUGIN_VERSION } from "../src/version.js"

const REPO_ROOT = path.resolve(import.meta.dir, "..")

function rawHttpRequest(options: {
  readonly port: number
  readonly method: string
  readonly path: string
  readonly headers?: Record<string, string>
  readonly body?: string | Buffer
}): Promise<{ readonly status: number; readonly text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString("utf8"),
          })
        })
      },
    )
    req.on("error", reject)
    if (options.body !== undefined) {
      req.write(options.body)
    }
    req.end()
  })
}

function rawTcpHttpStatus(port: number, rawRequestLines: readonly string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, "127.0.0.1", () => {
      sock.write(`${rawRequestLines.join("\r\n")}\r\n\r\n`)
    })
    let buf = ""
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8")
      const firstLineEnd = buf.indexOf("\r\n")
      if (firstLineEnd !== -1) {
        const m = /^HTTP\/1\.[01]\s+(\d{3})\b/.exec(buf.slice(0, firstLineEnd))
        sock.destroy()
        resolve(m ? Number(m[1]) : 0)
      }
    })
    sock.on("end", () => {
      const m = /^HTTP\/1\.[01]\s+(\d{3})\b/.exec(buf)
      resolve(m ? Number(m[1]) : 0)
    })
    sock.on("error", reject)
  })
}

function makeStorageCtx() {
  const store = new Map<string, unknown>()
  return {
    _store: store,
    location: { directory: "/tmp/acp-v1-soak-test" },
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

function createCrossPlatformFakeBinary(tmpDir: string, name: string, jsSource: string): string {
  const mjsPath = path.join(tmpDir, `${name}.mjs`)
  fs.writeFileSync(mjsPath, `#!/usr/bin/env node\n${jsSource}\n`, { mode: 0o755 })
  if (process.platform === "win32") {
    const cmdPath = path.join(tmpDir, `${name}.cmd`)
    fs.writeFileSync(cmdPath, `@"${process.execPath}" "${mjsPath}" %*\r\n`)
    return cmdPath
  }
  return mjsPath
}

describe("v1.0.0 Production Readiness: Protocol Fuzzing, HTTP Hardening & 160-Session Lifecycle Soak", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
  })

  test("AcpProcess survives 1-byte split multi-byte UTF-8, non-object JSON primitives, null-id notifications, torn stderr, and EOF frames without newline", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-v1-fuzz-"))
    const stdinLogPath = path.join(tmpDir, "stdin-frames.jsonl")
    try {
      const fakeAgy = createCrossPlatformFakeBinary(
        tmpDir,
        "fake-agy-fuzz",
        `
import fs from "node:fs"
import readline from "node:readline"

const logPath = ${JSON.stringify(stdinLogPath)}
const rl = readline.createInterface({ input: process.stdin })

function writeByteByByte(buf) {
  return new Promise((resolve) => {
    let i = 0
    function step() {
      if (i >= buf.length) {
        resolve()
        return
      }
      process.stdout.write(buf.subarray(i, i + 1))
      i++
      setImmediate(step)
    }
    step()
  })
}

rl.on("line", async (line) => {
  fs.appendFileSync(logPath, line + "\\n")
  let req
  try {
    req = JSON.parse(line)
  } catch {
    return
  }
  if (req.method === "initialize") {
    // Emit adversarial noise frames before the real initialize response:
    // 1. JSON primitives & arrays
    process.stdout.write("null\\ntrue\\n42\\n\\"stray\\"\\n[1,2,3]\\n{malformed_json\\n")
    // 2. JSON-RPC error notification & id:null method notification (must NOT trigger client -32601 reply!)
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "noise" } }) + "\\n")
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, method: "session/custom_notice", params: { ok: true } }) + "\\n")

    // 3. Stream a session/update with 3-byte CJK & 4-byte emoji split 1 single byte at a time!
    const updateFrame = JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-utf8",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "你好世界 🚀🔥🧪 100%" },
        },
      },
    }) + "\\n"
    await writeByteByByte(Buffer.from(updateFrame, "utf8"))

    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: { protocolVersion: 1, serverInfo: { name: "fuzz-agy" } },
    }) + "\\n")
    return
  }

  if (req.method === "session/new") {
    // Torn stderr chunks + newline-free final stdout JSON frame right before exit
    process.stderr.write("torn_err_")
    setTimeout(() => {
      process.stderr.write("middle_token\\nfinal_eof_diag")
      const finalNoNewline = JSON.stringify({
        jsonrpc: "2.0",
        id: req.id,
        result: { sessionId: "sid-eof-ok" },
      })
      process.stdout.end(finalNoNewline, () => {
        process.exit(0)
      })
    }, 15)
  }
})
`,
      )

      const updates: string[] = []
      const warnings: string[] = []
      let exitTail = ""
      let resolveExit!: () => void
      const exited = new Promise<void>((r) => {
        resolveExit = r
      })

      const proc = new AcpProcess({
        cwd: tmpDir,
        binaryPath: fakeAgy,
        onUpdate: (_sid, upd) => {
          if (upd.sessionUpdate === "agent_message_chunk" && upd.content?.text) {
            updates.push(upd.content.text)
          }
        },
        onLog: (level, message) => {
          if (level === "warn") warnings.push(message)
        },
        onExit: (_code, _sig, tail) => {
          exitTail = tail
          resolveExit()
        },
      })

      try {
        const initRes = await proc.initialize()
        expect(initRes?.protocolVersion).toBe(1)
        expect(updates).toEqual(["你好世界 🚀🔥🧪 100%"])

        const sessRes = await proc.newSession({ cwd: tmpDir })
        expect(sessRes?.sessionId).toBe("sid-eof-ok")

        await exited
        expect(exitTail).toContain("torn_err_middle_token")
        expect(exitTail).toContain("final_eof_diag")
        expect(warnings.some((w) => w.includes("non-object ACP JSON frame"))).toBe(true)
        expect(warnings.some((w) => w.includes("malformed ACP JSON line"))).toBe(true)

        // Verify client never sent a spurious -32601 response for `id: null` notification
        const stdinFrames = fs
          .readFileSync(stdinLogPath, "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l))
        expect(stdinFrames.every((f) => f.error === undefined)).toBe(true)
        expect(stdinFrames.map((f) => f.method)).toEqual(["initialize", "session/new"])
      } finally {
        await proc.dispose()
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  })

  test("AcpProcess handles concurrent request + AbortSignal + dispose race storm without unhandled rejections", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-v1-race-"))
    try {
      const fakeSlowAgy = createCrossPlatformFakeBinary(
        tmpDir,
        "fake-agy-slow",
        `
process.stdin.resume()
setInterval(() => {}, 1000)
`,
      )

      const proc = new AcpProcess({ cwd: tmpDir, binaryPath: fakeSlowAgy })
      const controllers = Array.from({ length: 24 }, () => new AbortController())
      const pendingPromises = controllers.map((ac, idx) =>
        proc
          .request(`test/op_${idx}`, { idx }, 5_000, ac.signal)
          .then(
            () => "resolved",
            (err) => (err instanceof Error ? err.message : String(err)),
          ),
      )

      // Abort half immediately, dispose concurrently for the rest
      for (let i = 0; i < controllers.length; i += 2) {
        controllers[i]!.abort(new Error(`aborted-${i}`))
      }
      await proc.dispose()

      const outcomes = await Promise.all(pendingPromises)
      expect(outcomes).toHaveLength(24)
      for (let i = 0; i < outcomes.length; i++) {
        if (i % 2 === 0) {
          expect(outcomes[i]).toContain(`aborted-${i}`)
        } else {
          expect(outcomes[i]).toMatch(/disposed|closed|exited/i)
        }
      }
      expect((proc as any).pending.size).toBe(0)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  })

  test("McpRelayServer enforces constant-time bearer auth, rejects malformed URLs/JSON-RPC shapes with 400, and caps oversized bodies with 413", async () => {
    expect(verifyBearerHeader(undefined, "secret123")).toBe(false)
    expect(verifyBearerHeader("", "secret123")).toBe(false)
    expect(verifyBearerHeader("Bearer short", "secret123")).toBe(false)
    expect(verifyBearerHeader("Bearer secret124", "secret123")).toBe(false)
    expect(verifyBearerHeader("Bearer secret123", "secret123")).toBe(true)

    const relay = new McpRelayServer(
      {
        getTools: () => [{ name: "execute", description: "Code Mode", inputSchema: { type: "object" } }],
        callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
      },
      { maxBodyBytes: 1024 },
    )

    await relay.start()
    try {
      const { port } = relay.getStatus()
      const authHeader = { Authorization: `Bearer ${relay.token}` }

      // 1. Auth failures (missing, wrong length, 1-char mismatch) -> 401
      const noAuth = await rawHttpRequest({ port, method: "POST", path: "/mcp/ses1", body: "{}" })
      expect(noAuth.status).toBe(401)

      const flippedToken =
        relay.token.slice(0, -1) + (relay.token.endsWith("a") ? "b" : "a")
      const badAuth = await rawHttpRequest({
        port,
        method: "POST",
        path: "/mcp/ses1",
        headers: { Authorization: `Bearer ${flippedToken}` },
        body: "{}",
      })
      expect(badAuth.status).toBe(401)

      // 2. Raw TCP wire protocol-relative invalid URL `//[::1` & malformed percent-encoding `/mcp/%E0%A4%A` -> 400
      const protoRelStatus = await rawTcpHttpStatus(port, [
        "POST //[::1 HTTP/1.1",
        "Host: 127.0.0.1",
        `Authorization: Bearer ${relay.token}`,
        "Content-Length: 2",
        "Connection: close",
      ])
      expect(protoRelStatus).toBe(400)

      const badPercent = await rawHttpRequest({
        port,
        method: "POST",
        path: "/mcp/%E0%A4%A",
        headers: authHeader,
        body: "{}",
      })
      expect(badPercent.status).toBe(400)

      // 3. Non-object JSON-RPC bodies (`null`, `42`, `"str"`, `[]`, missing method) -> 400 (-32600)
      for (const invalidJson of ["null", "42", '"hello"', "[]", '{"jsonrpc":"2.0","id":1}']) {
        const res = await rawHttpRequest({
          port,
          method: "POST",
          path: "/mcp/ses1",
          headers: { ...authHeader, "Content-Type": "application/json" },
          body: invalidJson,
        })
        expect(res.status).toBe(400)
        const parsed = JSON.parse(res.text)
        expect(parsed.error.code).toBe(-32600)
      }

      // 4. Oversized payload (> 1024 bytes) -> 413 Payload Too Large
      const hugeBody = JSON.stringify({
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "execute", arguments: { pad: "x".repeat(4096) } },
      })
      const tooLarge = await rawHttpRequest({
        port,
        method: "POST",
        path: "/mcp/ses1",
        headers: { ...authHeader, "Content-Type": "application/json" },
        body: hugeBody,
      })
      expect(tooLarge.status).toBe(413)
      expect(JSON.parse(tooLarge.text).error.code).toBe(-32600)

      // 5. Server stays healthy for subsequent valid requests
      const okRes = await rawHttpRequest({
        port,
        method: "POST",
        path: "/mcp/ses1",
        headers: { ...authHeader, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/list", params: {} }),
      })
      expect(okRes.status).toBe(200)
      expect(JSON.parse(okRes.text).result.tools).toHaveLength(1)
    } finally {
      await relay.stop()
    }
  })

  test("OpenChamber extension HTTP server handles malformed URLs, non-object JSON payloads, and oversized bodies cleanly", async () => {
    const token = "ext-service-secret-token"
    const controller = createAcpExtensionController({
      localUsageRunner: async () => ({
        ok: true,
        groups: [],
        rawText: "",
        error: null,
        fetchedAt: Date.now(),
      }),
      readSettings: async () => ({}),
    })
    const server = createExtensionHttpServer({
      serviceToken: token,
      controller,
      maxBodyBytes: 512,
    })

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
    try {
      const addr = server.address() as { port: number }
      const authHeader = { Authorization: `Bearer ${token}` }

      const unauth = await rawHttpRequest({
        port: addr.port,
        method: "GET",
        path: "/health",
        headers: { Authorization: "Bearer ext-service-secret-tokem" },
      })
      expect(unauth.status).toBe(401)

      // Raw TCP wire protocol-relative URL must return 400 without crashing or hanging
      const badUrlStatus = await rawTcpHttpStatus(addr.port, [
        "GET //[::1 HTTP/1.1",
        "Host: 127.0.0.1",
        `Authorization: Bearer ${token}`,
        "Connection: close",
      ])
      expect(badUrlStatus).toBe(400)

      // Non-object JSON on POST /status -> 400
      for (const body of ["null", "[]", "123", "{broken"]) {
        const res = await rawHttpRequest({
          port: addr.port,
          method: "POST",
          path: "/status",
          headers: { ...authHeader, "Content-Type": "application/json" },
          body,
        })
        expect(res.status).toBe(400)
      }

      // Oversized POST /quota & POST /status -> 413
      const bigPayload = JSON.stringify({ id: "refresh-quota", pad: "y".repeat(2048) })
      const quota413 = await rawHttpRequest({
        port: addr.port,
        method: "POST",
        path: "/quota",
        headers: { ...authHeader, "Content-Type": "application/json" },
        body: bigPayload,
      })
      expect(quota413.status).toBe(413)

      const status413 = await rawHttpRequest({
        port: addr.port,
        method: "POST",
        path: "/status",
        headers: { ...authHeader, "Content-Type": "application/json" },
        body: bigPayload,
      })
      expect(status413.status).toBe(413)

      // Subsequent /health check succeeds
      const health = await rawHttpRequest({
        port: addr.port,
        method: "GET",
        path: "/health",
        headers: authHeader,
      })
      expect(health.status).toBe(200)
      expect(JSON.parse(health.text)).toEqual({ ok: true })
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  test("160-session multi-turn lifecycle soak bounds active processes, frees evicted contextSnapshots, preserves pinned sessions, and leaves zero leaks on disposeAll", async () => {
    const ctx = makeStorageCtx()
    let liveFakeProcs = 0
    let peakFakeProcs = 0
    let seq = 0

    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-v1-soak-test", undefined, {
      maxIdleSessions: 4,
      maxColdSessions: 24,
      createProc: ({ onUpdate }) => {
        liveFakeProcs++
        if (liveFakeProcs > peakFakeProcs) peakFakeProcs = liveFakeProcs
        let closed = false
        const mySid = `acp-soak-${++seq}`
        return {
          get isClosed() {
            return closed
          },
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: mySid }),
          resumeSession: async (p: any) => ({ sessionId: p.sessionId }),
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
          dispose: async () => {
            if (!closed) {
              closed = true
              liveFakeProcs--
            }
          },
        } as any
      },
    })

    // Pin 3 user sessions before the 160-session churn
    await bridge.setMode("ses-user-pinned-1", "plan")
    await bridge.setMode("ses-user-pinned-2", "accept-edits")
    await bridge.setCodeMode("ses-user-pinned-3", false)

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const largeResourcePayload = "R".repeat(16_384)

    for (let i = 1; i <= 160; i++) {
      const sid = `ses-soak-${i}`
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: i % 3 === 0 ? "explore" : "build",
        tools: {
          execute: { description: "Code Mode", input: { type: "object" } },
          subagent: { description: "Subagent", input: { type: "object" } },
          openchamber_render: { description: "Render UI", input: { type: "object" } },
        },
        resources: [
          {
            uri: "oc://session/openchamber/pinned",
            name: "Pinned Context",
            text: largeResourcePayload,
          },
        ],
      })

      const { stream } = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: `turn ${i}` }] }],
        headers: { "x-opencode-session-id": sid },
      } as any)
      const reader = stream.getReader()
      while (!(await reader.read()).done) {}
    }

    // Idle process pool is strictly bounded by maxIdleSessions (4)
    expect(liveFakeProcs).toBeLessThanOrEqual(4)
    expect(peakFakeProcs).toBeLessThanOrEqual(5)

    // Pinned user sessions survived 160 sessions of churn
    expect(bridge.getState("ses-user-pinned-1").mode).toBe("plan")
    expect(bridge.getState("ses-user-pinned-2").mode).toBe("accept-edits")
    expect(bridge.getState("ses-user-pinned-3").codeModeEnabled).toBe(false)

    // Total retained session shells are bounded: maxColdSessions (24) + 4 warm idle + 3 pinned <= 31
    const retainedSessions: Map<string, any> = (bridge as any).sessions
    expect(retainedSessions.size).toBeLessThanOrEqual(31)

    // Every retained cold session whose proc was LRU-evicted freed its 16 KB contextSnapshot buffer
    for (const [sid, s] of retainedSessions.entries()) {
      if (sid.startsWith("ses-soak-") && !s.proc) {
        expect(s.contextSnapshot).toBeUndefined()
        expect(bridge.getState(sid).relayedToolCount).toBe(3)
      }
    }

    // Storage retained all 160 acpSessionIds for seamless session/resume on future turns
    expect(ctx._store.get("antigravity-acp:session:ses-soak-1")).toBe("acp-soak-1")
    expect(ctx._store.get("antigravity-acp:session:ses-soak-160")).toBe("acp-soak-160")

    await bridge.disposeAll()
    expect(liveFakeProcs).toBe(0)
    expect((bridge as any).activeProcs.size).toBe(0)
    expect((bridge as any).idleSessions.length).toBe(0)
    expect(bridge.mcpRelay.getStatus().running).toBe(false)
  })

  test("release manifests, PLUGIN_VERSION, CHANGELOG.md, and Troubleshooting docs stay synchronized at >= 1.0.0", () => {
    const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"))
    const extPkg = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "extensions", "openchamber-acp-status", "package.json"),
        "utf8",
      ),
    )
    const guiToml = fs.readFileSync(path.join(REPO_ROOT, "gui", "plugin.toml"), "utf8")
    const tomlVerMatch = /^version\s*=\s*"([^"]+)"/m.exec(guiToml)

    expect(PLUGIN_VERSION).toBe(rootPkg.version)
    expect(extPkg.version).toBe(rootPkg.version)
    expect(tomlVerMatch?.[1]).toBe(rootPkg.version)

    const major = Number(String(rootPkg.version).split(".")[0])
    expect(major).toBeGreaterThanOrEqual(1)

    const readme = fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8")
    expect(readme).toContain("## Troubleshooting")
    expect(fs.existsSync(path.join(REPO_ROOT, "CHANGELOG.md"))).toBe(true)
  })
})
