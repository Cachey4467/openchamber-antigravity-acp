import http from "node:http"
import crypto from "node:crypto"
import { stripUnsafeInternalLines } from "./history-sanitizer.js"
import { PLUGIN_VERSION } from "./version.js"

export interface McpToolDescriptor {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, any>
}

export interface McpResourceDescriptor {
  readonly uri: string
  readonly name: string
  readonly description?: string
  readonly mimeType?: string
}

export interface McpReadResourceResult {
  readonly uri: string
  readonly mimeType?: string
  readonly text: string
}

export type McpCallToolContent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string }

export interface McpCallToolResult {
  readonly content: ReadonlyArray<McpCallToolContent>
  readonly isError?: boolean
}

export interface McpRelayHandlers {
  readonly getTools: (sessionID: string) => McpToolDescriptor[]
  readonly callTool: (
    sessionID: string,
    toolName: string,
    args: unknown,
    signal: AbortSignal,
  ) => Promise<McpCallToolResult>
  readonly getResources?: (sessionID: string) => McpResourceDescriptor[]
  readonly readResource?: (sessionID: string, uri: string) => McpReadResourceResult | undefined
  readonly getInstructions?: (sessionID: string) => string | undefined
}

export interface McpRelayOptions {
  readonly maxBodyBytes?: number
}

export const DEFAULT_MAX_MCP_BODY_BYTES = 4 * 1024 * 1024

const DEFAULT_RELAY_INSTRUCTIONS = [
  "OpenCode workspace tool relay.",
  "Use relayed tools (such as `execute` for OpenCode Code Mode JS or `subagent` when available) and `list_resources(ServerName=\"oc\")` / `read_resource(ServerName=\"oc\", Uri=...)` to read dynamic session context and workspace catalogs on demand.",
].join(" ")

export function verifyBearerHeader(
  authHeader: string | readonly string[] | undefined,
  expectedToken: string,
): boolean {
  if (typeof authHeader !== "string" || !expectedToken) return false
  const expected = Buffer.from(`Bearer ${expectedToken}`, "utf8")
  const actual = Buffer.from(authHeader, "utf8")
  if (actual.byteLength !== expected.byteLength) return false
  return crypto.timingSafeEqual(actual, expected)
}

class PayloadTooLargeError extends Error {
  constructor(readonly limitBytes: number) {
    super(`MCP request body exceeded ${limitBytes} bytes`)
    this.name = "PayloadTooLargeError"
  }
}

function readBoundedRequestBody(req: http.IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let settled = false

    const cleanup = () => {
      req.off("data", onData)
      req.off("end", onEnd)
      req.off("error", onError)
      req.off("aborted", onAbort)
      req.off("close", onClose)
    }

    const onData = (chunk: Buffer | string) => {
      if (settled) return
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk
      total += buf.byteLength
      if (total > maxBytes) {
        settled = true
        cleanup()
        try {
          req.pause()
        } catch {}
        reject(new PayloadTooLargeError(maxBytes))
        return
      }
      chunks.push(buf)
    }

    const onEnd = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve(Buffer.concat(chunks).toString("utf8"))
    }

    const onError = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }

    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error("MCP request aborted before body completed"))
    }

    const onClose = () => {
      if (settled || req.complete) return
      settled = true
      cleanup()
      reject(new Error("MCP request closed before body completed"))
    }

    req.on("data", onData)
    req.on("end", onEnd)
    req.on("error", onError)
    req.on("aborted", onAbort)
    req.on("close", onClose)
  })
}

export function normalizeMcpInputSchema(schema: any): Record<string, any> {
  if (!schema || typeof schema !== "object") {
    return { type: "object", properties: {} }
  }
  const copy = { ...schema }
  if (!copy.type && copy.properties) {
    copy.type = "object"
  }
  if (copy.type === "object" && !copy.properties) {
    copy.properties = {}
  }
  delete copy.$schema
  return copy
}

export class McpRelayServer {
  readonly token: string
  private server?: http.Server
  private port = 0
  private started = false
  private generation = 0
  private startPromise?: Promise<void>

  private readonly maxBodyBytes: number

  constructor(
    private readonly handlers: McpRelayHandlers,
    options?: McpRelayOptions,
  ) {
    this.token = crypto.randomBytes(24).toString("hex")
    this.maxBodyBytes =
      options?.maxBodyBytes && options.maxBodyBytes > 0
        ? options.maxBodyBytes
        : DEFAULT_MAX_MCP_BODY_BYTES
  }

  async start(): Promise<void> {
    if (this.started && this.port > 0) return
    if (this.startPromise) return this.startPromise

    const gen = ++this.generation
    const server = http.createServer((req, res) => {
      void this.handleHttp(req, res)
    })
    this.server = server

    this.startPromise = new Promise<void>((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        server.off("error", onError)
        server.off("close", onClose)
      }
      const onError = (err: Error) => {
        if (settled) return
        settled = true
        cleanup()
        this.startPromise = undefined
        if (this.server === server) {
          this.server = undefined
        }
        try {
          ;(server as any).closeAllConnections?.()
          server.close()
        } catch {}
        reject(err)
      }
      const onClose = () => {
        if (settled) return
        settled = true
        cleanup()
        this.startPromise = undefined
        if (this.server === server) {
          this.server = undefined
        }
        reject(new Error("McpRelayServer stopped during startup"))
      }
      server.once("error", onError)
      server.once("close", onClose)
      server.listen(0, "127.0.0.1", () => {
        if (settled) return
        settled = true
        cleanup()
        this.startPromise = undefined

        if (this.generation !== gen) {
          if (this.server === server) {
            this.server = undefined
          }
          try {
            ;(server as any).closeAllConnections?.()
            server.close()
          } catch {}
          reject(new Error("McpRelayServer stopped during startup"))
          return
        }

        const addr = server.address()
        if (!addr || typeof addr === "string") {
          if (this.server === server) {
            this.server = undefined
          }
          try {
            ;(server as any).closeAllConnections?.()
            server.close()
          } catch {}
          reject(new Error("McpRelayServer failed to bind an ephemeral TCP port"))
          return
        }

        this.port = addr.port
        this.started = true
        resolve()
      })
    })
    return this.startPromise
  }

  getStatus(): { readonly running: boolean; readonly port: number } {
    const running = this.started && this.port > 0
    return {
      running,
      port: running ? this.port : 0,
    }
  }

  urlForSession(sessionID: string): string {
    if (!this.started || !this.port) {
      throw new Error("McpRelayServer has not started")
    }
    return `http://127.0.0.1:${this.port}/mcp/${encodeURIComponent(sessionID)}`
  }

  authHeaders(): ReadonlyArray<{ readonly name: string; readonly value: string }> {
    return [{ name: "Authorization", value: `Bearer ${this.token}` }]
  }

  async stop(): Promise<void> {
    this.generation++
    const server = this.server
    this.started = false
    this.port = 0
    this.startPromise = undefined
    this.server = undefined
    if (!server) return

    try {
      ;(server as any).closeIdleConnections?.()
      ;(server as any).closeAllConnections?.()
    } catch {}

    await new Promise<void>((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(finish, 1_500)
      timer.unref?.()
      try {
        server.close(() => finish())
      } catch {
        finish()
      }
    })
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let requestId: string | number | null = null
    try {
      const auth = req.headers["authorization"]
      if (!verifyBearerHeader(auth, this.token)) {
        res.writeHead(401, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "Unauthorized" }))
        return
      }

      const rawUrl = req.url ?? "/"
      if (!rawUrl.startsWith("/") || rawUrl.startsWith("//")) {
        res.writeHead(400, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "Bad request URL" }))
        return
      }
      let pathname: string
      try {
        pathname = new URL(rawUrl, "http://127.0.0.1").pathname
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "Bad request URL" }))
        return
      }
      const match = /^\/mcp\/([^/]+)$/.exec(pathname)
      if (!match) {
        res.writeHead(404, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "Not found" }))
        return
      }
      let sessionID: string
      try {
        sessionID = decodeURIComponent(match[1])
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "Malformed session identifier" }))
        return
      }

      if (req.method === "DELETE" || req.method === "GET") {
        // Session teardown / unsupported SSE GET -> 200/405 clean response
        res.writeHead(req.method === "DELETE" ? 200 : 405, { "Content-Type": "application/json" })
        res.end("{}")
        return
      }

      if (req.method !== "POST") {
        res.writeHead(405, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "Method not allowed" }))
        return
      }

      const declaredLength = Number(req.headers["content-length"])
      if (Number.isFinite(declaredLength) && declaredLength > this.maxBodyBytes) {
        const body = Buffer.from(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32600,
              message: `MCP request body exceeded ${this.maxBodyBytes} bytes`,
            },
          }),
          "utf8",
        )
        res.writeHead(413, {
          "Content-Type": "application/json",
          "Content-Length": String(body.byteLength),
          Connection: "close",
        })
        res.end(body, () => {
          try {
            req.destroy()
          } catch {}
        })
        return
      }

      let rawBody: string
      try {
        rawBody = await readBoundedRequestBody(req, this.maxBodyBytes)
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          const body = Buffer.from(
            JSON.stringify({
              jsonrpc: "2.0",
              id: null,
              error: { code: -32600, message: err.message },
            }),
            "utf8",
          )
          res.writeHead(413, {
            "Content-Type": "application/json",
            "Content-Length": String(body.byteLength),
            Connection: "close",
          })
          res.end(body, () => {
            try {
              req.destroy()
            } catch {}
          })
          return
        }
        throw err
      }

      let msg: any
      try {
        msg = JSON.parse(rawBody)
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }))
        return
      }

      if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
        res.writeHead(400, { "Content-Type": "application/json" })
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: "Invalid Request" },
          }),
        )
        return
      }

      const id = msg.id
      if (
        id !== undefined &&
        id !== null &&
        typeof id !== "string" &&
        (typeof id !== "number" || !Number.isFinite(id))
      ) {
        res.writeHead(400, { "Content-Type": "application/json" })
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: "Invalid Request: id must be a string, number, or null" },
          }),
        )
        return
      }
      requestId = typeof id === "number" || typeof id === "string" ? id : null
      const method = typeof msg.method === "string" ? msg.method : ""
      if (!method) {
        res.writeHead(400, { "Content-Type": "application/json" })
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: requestId,
            error: { code: -32600, message: "Invalid Request: method must be a non-empty string" },
          }),
        )
        return
      }
      const params =
        msg.params && typeof msg.params === "object" && !Array.isArray(msg.params) ? msg.params : {}

      // Notification
      if (id === undefined || id === null) {
        res.writeHead(202)
        res.end()
        return
      }

      let result: any
      if (method === "server/discover" || method === "ping") {
        result = {}
      } else if (method === "initialize") {
        const customInstructions = this.handlers.getInstructions?.(sessionID)
        result = {
          protocolVersion: params.protocolVersion ?? "2025-03-26",
          capabilities: {
            tools: { listChanged: true },
            resources: { listChanged: true },
          },
          serverInfo: {
            name: "opencode-relay",
            title: "OpenCode Code Mode & Tool Relay",
            version: PLUGIN_VERSION,
          },
          instructions:
            (customInstructions ? stripUnsafeInternalLines(customInstructions) : "") ||
            DEFAULT_RELAY_INSTRUCTIONS,
        }
      } else if (method === "tools/list") {
        const tools = this.handlers.getTools(sessionID).map((t) => ({
          name: t.name,
          description: stripUnsafeInternalLines(t.description || "") || `Tool: ${t.name}`,
          inputSchema: normalizeMcpInputSchema(t.inputSchema),
        }))
        result = { tools }
      } else if (method === "resources/list") {
        const resources = (this.handlers.getResources?.(sessionID) ?? []).map((r) => ({
          uri: r.uri,
          name: r.name,
          ...(r.description ? { description: stripUnsafeInternalLines(r.description) } : {}),
          mimeType: r.mimeType ?? "text/markdown",
        }))
        result = { resources }
      } else if (method === "resources/templates/list") {
        result = { resourceTemplates: [] }
      } else if (method === "resources/read") {
        const uri = typeof params.uri === "string" ? params.uri : ""
        const item = uri ? this.handlers.readResource?.(sessionID, uri) : undefined
        if (!item) {
          this.sendJsonRpc(res, {
            jsonrpc: "2.0",
            id,
            error: { code: -32002, message: `Resource not found: ${uri || "(empty)"}` },
          })
          return
        }
        result = {
          contents: [
            {
              uri: item.uri,
              mimeType: item.mimeType ?? "text/markdown",
              text: stripUnsafeInternalLines(item.text),
            },
          ],
        }
      } else if (method === "tools/call") {
        const toolName = typeof params.name === "string" ? params.name.trim() : ""
        if (!toolName) {
          this.sendJsonRpc(res, {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "Invalid params: tool name must be a non-empty string" },
          })
          return
        }
        const toolArgs = params.arguments === undefined ? {} : params.arguments
        if (typeof toolArgs !== "object" || toolArgs === null || Array.isArray(toolArgs)) {
          this.sendJsonRpc(res, {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "Invalid params: arguments must be a JSON object" },
          })
          return
        }
        const ac = new AbortController()
        const onClose = () => {
          if (!res.writableFinished) ac.abort()
        }
        res.on("close", onClose)
        try {
          result = await this.handlers.callTool(
            sessionID,
            toolName,
            toolArgs,
            ac.signal,
          )
        } finally {
          res.off("close", onClose)
        }
      } else {
        this.sendJsonRpc(res, {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        })
        return
      }

      if (!res.writableEnded) {
        this.sendJsonRpc(res, { jsonrpc: "2.0", id, result })
      }
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" })
      }
      if (!res.writableEnded) {
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: requestId,
            error: {
              code: -32603,
              message: err instanceof Error ? err.message : String(err),
            },
          }),
        )
      }
    }
  }

  private sendJsonRpc(res: http.ServerResponse, payload: unknown): void {
    const body = Buffer.from(JSON.stringify(payload), "utf8")
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Content-Length": String(body.byteLength),
    })
    res.end(body)
  }
}
