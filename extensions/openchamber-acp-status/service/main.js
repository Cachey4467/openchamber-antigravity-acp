import {
  createAcpExtensionController,
  createExtensionHttpServer,
} from "./acp-status.js"

const port = Number(process.env.OPENCHAMBER_SERVICE_PORT)
const serviceToken = process.env.OPENCHAMBER_SERVICE_TOKEN ?? ""
if (!Number.isInteger(port) || port <= 0 || !serviceToken) {
  console.error("OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required")
  process.exit(1)
}

const controller = createAcpExtensionController({ env: process.env })
const server = createExtensionHttpServer({ serviceToken, controller })

let shuttingDown = false
function shutdown() {
  if (shuttingDown) return
  shuttingDown = true
  try {
    server.closeIdleConnections?.()
    server.closeAllConnections?.()
  } catch {}
  server.close(() => process.exit(0))
  const timer = setTimeout(() => process.exit(0), 2_000)
  timer.unref()
}

server.on("error", (err) => {
  console.error("Antigravity ACP extension service error:", err?.message || String(err))
  process.exit(1)
})

process.on("SIGTERM", shutdown)
process.on("SIGINT", shutdown)

server.listen(port, "127.0.0.1")
