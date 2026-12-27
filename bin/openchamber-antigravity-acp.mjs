#!/usr/bin/env node
import { execFile } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { deflateRawSync } from "node:zlib"
import {
  buildExecInvocation,
  parseAgyUsageOutput,
  resolveLocalAgyBinary,
} from "../extensions/openchamber-acp-status/service/acp-status.js"

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
export const PACKAGE_ROOT = path.resolve(__dirname, "..")
export const DEFAULT_GITHUB_SPEC = "github:Cachey4467/openchamber-antigravity-acp"

const VALID_MODES = new Set(["auto", "accept-edits", "default", "ask", "plan"])
const VALID_BRIDGES = new Set(["codemode", "pure-acp", "pure"])

// Precomputed IEEE 802.3 CRC-32 table for pure-Node PKZIP generation
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

export function computeCrc32(buf) {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

/**
 * Pure Node.js standard PKZIP builder (DEFLATE method 8 + STORE method 0 for tiny files).
 * Produces forward-slash UTF-8 paths with no data descriptors (`flags = 0x0800`),
 * passing both OpenChamber's `extractZipBuffer` and standard `unzip` / Explorer / Finder.
 */
export function buildZipBuffer(entries) {
  const localParts = []
  const centralParts = []
  let localOffset = 0

  for (const entry of entries) {
    const relPosix = String(entry.name)
      .replace(/\\/g, "/")
      .replace(/^\/+|^\.\//, "")
    if (!relPosix || relPosix.includes("..")) {
      throw new Error(`Unsafe zip entry path: ${entry.name}`)
    }
    const nameBuf = Buffer.from(relPosix, "utf8")
    const rawData = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data)
    const crc = computeCrc32(rawData)
    const deflated = deflateRawSync(rawData, { level: 9 })
    const useDeflate = deflated.length < rawData.length
    const method = useDeflate ? 8 : 0
    const payload = useDeflate ? deflated : rawData
    const flags = 0x0800 // UTF-8 filename, no encryption, no trailing data descriptor

    // Fixed deterministic DOS timestamp (2026-01-01 00:00:00) for reproducible archives
    const dosTime = 0x0000
    const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(20, 4) // version needed (2.0)
    localHeader.writeUInt16LE(flags, 6)
    localHeader.writeUInt16LE(method, 8)
    localHeader.writeUInt16LE(dosTime, 10)
    localHeader.writeUInt16LE(dosDate, 12)
    localHeader.writeUInt32LE(crc, 14)
    localHeader.writeUInt32LE(payload.length, 18)
    localHeader.writeUInt32LE(rawData.length, 22)
    localHeader.writeUInt16LE(nameBuf.length, 26)
    localHeader.writeUInt16LE(0, 28)

    localParts.push(localHeader, nameBuf, payload)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0)
    centralHeader.writeUInt16LE(20, 4) // version made by
    centralHeader.writeUInt16LE(20, 6) // version needed
    centralHeader.writeUInt16LE(flags, 8)
    centralHeader.writeUInt16LE(method, 10)
    centralHeader.writeUInt16LE(dosTime, 12)
    centralHeader.writeUInt16LE(dosDate, 14)
    centralHeader.writeUInt32LE(crc, 16)
    centralHeader.writeUInt32LE(payload.length, 20)
    centralHeader.writeUInt32LE(rawData.length, 24)
    centralHeader.writeUInt16LE(nameBuf.length, 28)
    centralHeader.writeUInt16LE(0, 30) // extra len
    centralHeader.writeUInt16LE(0, 32) // comment len
    centralHeader.writeUInt16LE(0, 34) // disk number
    centralHeader.writeUInt16LE(0, 36) // internal attrs
    centralHeader.writeUInt32LE(0, 38) // external attrs
    centralHeader.writeUInt32LE(localOffset, 42)

    centralParts.push(centralHeader, nameBuf)
    localOffset += localHeader.length + nameBuf.length + payload.length
  }

  const centralDirBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralDirBuf.length, 12)
  eocd.writeUInt32LE(localOffset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, centralDirBuf, eocd])
}

function collectExtensionFiles(dir, baseDir = dir) {
  const out = []
  const items = fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  for (const item of items) {
    if (item.name === "node_modules" || item.name === ".DS_Store" || item.name.startsWith(".")) {
      continue
    }
    const abs = path.join(dir, item.name)
    if (item.isDirectory()) {
      out.push(...collectExtensionFiles(abs, baseDir))
    } else if (item.isFile()) {
      const rel = path.relative(baseDir, abs).split(path.sep).join("/")
      out.push({ name: rel, data: fs.readFileSync(abs) })
    }
  }
  return out
}

export function packCompanionExtension({
  extensionDir = path.join(PACKAGE_ROOT, "extensions", "openchamber-acp-status"),
  outPath,
} = {}) {
  const pkgPath = path.join(extensionDir, "package.json")
  if (!fs.existsSync(pkgPath)) {
    throw new Error(`Extension manifest not found at ${pkgPath}`)
  }
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"))
  const version = pkg.version || "0.0.0"
  const resolvedOut = path.resolve(
    outPath || path.join(process.cwd(), `openchamber-acp-status-v${version}.zip`),
  )
  const files = collectExtensionFiles(extensionDir)
  const zipBuf = buildZipBuffer(files)
  fs.mkdirSync(path.dirname(resolvedOut), { recursive: true })
  fs.writeFileSync(resolvedOut, zipBuf)
  return {
    ok: true,
    version,
    outPath: resolvedOut,
    bytes: zipBuf.length,
    files: files.map((f) => f.name),
  }
}

export function resolveOpenCodeConfigDir(explicitDir, env = process.env, platform = process.platform) {
  if (explicitDir && String(explicitDir).trim()) {
    return path.resolve(String(explicitDir).trim())
  }
  if (env.OPENCODE_CONFIG_DIR && env.OPENCODE_CONFIG_DIR.trim()) {
    return path.resolve(env.OPENCODE_CONFIG_DIR.trim())
  }
  if (env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim()) {
    return path.join(path.resolve(env.XDG_CONFIG_HOME.trim()), "opencode")
  }
  const home = env.HOME || env.USERPROFILE || os.homedir()
  if (platform === "win32" && env.APPDATA) {
    const winCandidate = path.join(env.APPDATA, "opencode")
    const xdgCandidate = path.join(home, ".config", "opencode")
    if (fs.existsSync(winCandidate) && !fs.existsSync(xdgCandidate)) {
      return winCandidate
    }
  }
  return path.join(home, ".config", "opencode")
}

function matchesOurPluginSpec(spec) {
  const s = String(spec ?? "").trim()
  if (!s) return false
  return (
    s === "openchamber-antigravity-acp" ||
    s.startsWith("openchamber-antigravity-acp@") ||
    s.includes("Cachey4467/openchamber-antigravity-acp") ||
    path.basename(s.replace(/[\\/]+$/, "")) === "openchamber-antigravity-acp"
  )
}

/**
 * Strips `//` line comments, `/* ... *\/` block comments, and trailing commas
 * outside double-quoted JSON strings without external dependencies.
 */
export function stripJsonc(raw) {
  const src = String(raw ?? "")
  let withoutComments = ""
  let inString = false
  let escaped = false
  let hasComments = false

  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    const next = src[i + 1]
    if (inString) {
      withoutComments += ch
      if (escaped) {
        escaped = false
      } else if (ch === "\\") {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
      withoutComments += ch
      continue
    }
    if (ch === "/" && next === "/") {
      hasComments = true
      i += 2
      while (i < src.length && src[i] !== "\n") i++
      if (i < src.length) withoutComments += "\n"
      continue
    }
    if (ch === "/" && next === "*") {
      hasComments = true
      i += 2
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") withoutComments += "\n"
        i++
      }
      i++
      continue
    }
    withoutComments += ch
  }

  let cleaned = ""
  inString = false
  escaped = false
  for (let i = 0; i < withoutComments.length; i++) {
    const ch = withoutComments[i]
    if (inString) {
      cleaned += ch
      if (escaped) {
        escaped = false
      } else if (ch === "\\") {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
      cleaned += ch
      continue
    }
    if (ch === ",") {
      let j = i + 1
      while (j < withoutComments.length && /\s/.test(withoutComments[j])) j++
      if (withoutComments[j] === "}" || withoutComments[j] === "]") {
        continue
      }
    }
    cleaned += ch
  }

  return { cleaned, hasComments }
}

export function parseJsoncObject(raw) {
  const { cleaned, hasComments } = stripJsonc(raw)
  const parsed = JSON.parse(cleaned)
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Root JSON value must be an object")
  }
  return { doc: parsed, hasComments }
}

function resolveExistingConfigFile(configDir) {
  const jsonFile = path.join(configDir, "opencode.json")
  if (fs.existsSync(jsonFile)) return jsonFile
  const jsoncFile = path.join(configDir, "opencode.jsonc")
  if (fs.existsSync(jsoncFile)) return jsoncFile
  return jsonFile
}

export function inspectPluginDirectorySymlinks(configDir) {
  const pluginsDir = path.join(configDir, "plugins")
  const warnings = []
  try {
    if (!fs.existsSync(pluginsDir)) return warnings
    for (const entry of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) {
        warnings.push(
          `Symlink detected at "${path.join(pluginsDir, entry.name)}": OpenCode's directory scanner skips top-level directory symlinks (dirent.isDirectory() is false). Use a real directory clone or register the plugin explicitly in opencode.json.`,
        )
      }
    }
  } catch {
    // Ignore unreadable directory
  }
  return warnings
}

export function setupOpenCodeConfig({
  configDir,
  packageSpec = DEFAULT_GITHUB_SPEC,
  mode,
  bridge,
  dryRun = false,
  allowStripComments = false,
  env = process.env,
  platform = process.platform,
} = {}) {
  const resolvedConfigDir = resolveOpenCodeConfigDir(configDir, env, platform)
  const configFile = resolveExistingConfigFile(resolvedConfigDir)

  let normalizedMode
  if (mode !== undefined && mode !== "") {
    const m = String(mode).trim().toLowerCase()
    if (!VALID_MODES.has(m)) {
      throw new Error(`Invalid --mode "${mode}". Expected one of: auto, accept-edits, ask, plan`)
    }
    normalizedMode = m === "ask" ? "default" : m
  }

  let normalizedBridge
  if (bridge !== undefined && bridge !== "") {
    const b = String(bridge).trim().toLowerCase()
    if (!VALID_BRIDGES.has(b)) {
      throw new Error(`Invalid --bridge "${bridge}". Expected one of: codemode, pure-acp`)
    }
    normalizedBridge = b === "pure" ? "pure-acp" : b
  }

  let doc = {}
  let existed = false
  let hasComments = false
  if (fs.existsSync(configFile)) {
    existed = true
    const raw = fs.readFileSync(configFile, "utf8").trim()
    if (raw) {
      try {
        const parsed = parseJsoncObject(raw)
        doc = parsed.doc
        hasComments = parsed.hasComments
      } catch (err) {
        throw new Error(
          `Cannot safely modify ${configFile}: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
  }

  const pluginsKey =
    !Array.isArray(doc.plugins) && Array.isArray(doc.plugin) ? "plugin" : "plugins"
  const existingPlugins = Array.isArray(doc[pluginsKey]) ? [...doc[pluginsKey]] : []
  const idx = existingPlugins.findIndex((item) => {
    if (typeof item === "string") return matchesOurPluginSpec(item)
    if (item && typeof item === "object" && typeof item.package === "string") {
      return matchesOurPluginSpec(item.package)
    }
    return false
  })

  const prevEntry = idx >= 0 ? existingPlugins[idx] : undefined
  const prevOptions =
    prevEntry && typeof prevEntry === "object" && prevEntry.options && typeof prevEntry.options === "object"
      ? { ...prevEntry.options }
      : {}

  const nextOptions = { ...prevOptions }
  if (normalizedMode !== undefined) nextOptions.defaultMode = normalizedMode
  if (normalizedBridge !== undefined) nextOptions.defaultBridge = normalizedBridge

  const nextEntry =
    Object.keys(nextOptions).length > 0
      ? { package: packageSpec, options: nextOptions }
      : packageSpec

  let action = "added"
  if (idx >= 0) {
    const unchanged = JSON.stringify(prevEntry) === JSON.stringify(nextEntry)
    existingPlugins[idx] = nextEntry
    action = unchanged ? "unchanged" : "updated"
  } else {
    existingPlugins.push(nextEntry)
  }

  if (hasComments && action !== "unchanged" && !dryRun && !allowStripComments) {
    throw new Error(
      `Refusing to overwrite JSONC comments in ${configFile}. Run "opencode plugin add ${packageSpec}" to preserve comments, or pass --allow-strip-comments.`,
    )
  }

  const nextDoc = {
    ...doc,
    [pluginsKey]: existingPlugins,
  }
  const serialized = `${JSON.stringify(nextDoc, null, 2)}\n`

  if (!dryRun && (action !== "unchanged" || !existed)) {
    fs.mkdirSync(resolvedConfigDir, { recursive: true })
    const tmpFile = `${configFile}.${process.pid}.tmp`
    fs.writeFileSync(tmpFile, serialized, { mode: 0o600 })
    fs.renameSync(tmpFile, configFile)
  }

  const symlinkWarnings = inspectPluginDirectorySymlinks(resolvedConfigDir)
  return {
    ok: true,
    action,
    dryRun,
    configDir: resolvedConfigDir,
    configFile,
    entry: nextEntry,
    warnings: symlinkWarnings,
  }
}

function execProbe(binary, args, env, timeoutMs = 10_000) {
  return new Promise((resolve) => {
    const inv = buildExecInvocation(binary, args, process.platform, env)
    try {
      execFile(
        inv.file,
        inv.args,
        {
          ...inv.options,
          env,
          timeout: timeoutMs,
          maxBuffer: 2 * 1024 * 1024,
        },
        (err, stdout, stderr) => {
          resolve({
            err,
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? ""),
          })
        },
      )
    } catch (err) {
      resolve({ err, stdout: "", stderr: "" })
    }
  })
}

function extractSemver(raw) {
  const m = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(String(raw ?? "").trim())
  return m?.[1] ?? null
}

function normalizeProbeHost(rawHost) {
  const h = String(rawHost ?? "").trim()
  if (!h || h === "0.0.0.0" || h === "::" || h === "[::]") return "127.0.0.1"
  if (h.includes(":") && !h.startsWith("[")) return `[${h}]`
  return h
}

export function resolveLiveOpenCodeTarget({
  configDir,
  opencodeUrl = "",
  opencodeUsername = "",
  opencodePassword = "",
  env = process.env,
} = {}) {
  const rawExplicitUrl = String(opencodeUrl || env.OPENCODE_SERVER_URL || "").trim()
  const fallbackUser =
    String(opencodeUsername || env.OPENCODE_SERVER_USERNAME || "opencode").trim() || "opencode"
  const fallbackPass = String(
    opencodePassword || env.OPENCODE_SERVER_PASSWORD || env.OPENCODE_PASSWORD || "",
  )

  if (rawExplicitUrl) {
    let parsed
    try {
      parsed = new URL(rawExplicitUrl)
    } catch {
      return {
        explicit: true,
        invalidUrl: rawExplicitUrl.replace(/\/\/[^/@]+@/, "//"),
      }
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return {
        explicit: true,
        invalidUrl: rawExplicitUrl.replace(/\/\/[^/@]+@/, "//"),
      }
    }
    const urlUser = parsed.username ? decodeURIComponent(parsed.username) : ""
    const urlPass = parsed.password ? decodeURIComponent(parsed.password) : ""
    parsed.username = ""
    parsed.password = ""
    const cleanBase = parsed.toString().replace(/\/+$/, "")
    return {
      explicit: true,
      baseUrl: cleanBase,
      safeUrl: cleanBase,
      username: urlUser || fallbackUser,
      password: urlPass || fallbackPass,
    }
  }

  if (!configDir) return null
  const serviceFile = path.join(configDir, "service.json")
  if (!fs.existsSync(serviceFile)) return null
  try {
    const svc = JSON.parse(fs.readFileSync(serviceFile, "utf8"))
    const port = Number(svc?.port)
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null
    const host = normalizeProbeHost(svc?.hostname)
    const baseUrl = `http://${host}:${port}`
    const username = String(svc?.username || fallbackUser).trim() || "opencode"
    const password =
      typeof svc?.password === "string" && svc.password.length > 0 ? svc.password : fallbackPass
    return {
      explicit: false,
      baseUrl,
      safeUrl: baseUrl,
      username,
      password,
    }
  } catch {
    return null
  }
}

export async function probeLiveOpenCodeRpc(target, fetchImpl = globalThis.fetch) {
  if (!target) return null
  if (target.invalidUrl) {
    return {
      id: "opencode-live-rpc",
      label: "Live OpenCode Server",
      status: "fail",
      detail: `Invalid --opencode-url "${target.invalidUrl}"`,
      hint: "Pass a full HTTP(S) URL such as http://127.0.0.1:49375.",
    }
  }
  if (typeof fetchImpl !== "function") return null

  const headers = { "Content-Type": "application/json" }
  if (target.password) {
    const basic = Buffer.from(`${target.username}:${target.password}`, "utf8").toString("base64")
    headers.Authorization = `Basic ${basic}`
  }

  let res
  try {
    res = await fetchImpl(`${target.baseUrl}/api/rpc/antigravity-acp/getDiagnostics`, {
      method: "POST",
      headers,
      body: JSON.stringify({ input: { forceUsage: false } }),
      signal: AbortSignal.timeout(5_000),
    })
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).slice(0, 140)
    return {
      id: "opencode-live-rpc",
      label: "Live OpenCode Server",
      status: target.explicit ? "fail" : "warn",
      detail: target.explicit
        ? `Could not connect to ${target.safeUrl} (${msg})`
        : `No running daemon responded at ${target.safeUrl} (discovered from service.json)`,
      hint: 'Start OpenCode ("opencode service start" or "opencode serve") or verify --opencode-url.',
    }
  }

  if (res.status === 401 || res.status === 403) {
    return {
      id: "opencode-live-rpc",
      label: "Live OpenCode Server",
      status: target.explicit ? "fail" : "warn",
      detail: `OpenCode server at ${target.safeUrl} rejected Basic Auth (HTTP ${res.status})`,
      hint: "Pass --opencode-password (or verify credentials in service.json).",
    }
  }

  if (res.status === 404) {
    return {
      id: "opencode-live-rpc",
      label: "Live OpenCode Server",
      status: "warn",
      detail: `OpenCode server at ${target.safeUrl} is running, but antigravity-acp is not loaded in memory (HTTP 404)`,
      hint: 'Run "opencode service restart" so the running daemon activates the registered plugin.',
    }
  }

  const text = await res.text().catch(() => "")
  let parsed = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = null
  }

  if (!res.ok) {
    return {
      id: "opencode-live-rpc",
      label: "Live OpenCode Server",
      status: target.explicit ? "fail" : "warn",
      detail: `OpenCode server at ${target.safeUrl} returned HTTP ${res.status}`,
      hint: 'Inspect OpenCode server logs or run "/agy-doctor" inside an active session.',
    }
  }

  const report =
    parsed && typeof parsed === "object" && "output" in parsed && parsed.output
      ? parsed.output
      : parsed
  const overall = report?.overall
  const ver = report?.pluginVersion ? `v${report.pluginVersion}` : "loaded"
  const models =
    typeof report?.catalog?.modelCount === "number" ? `${report.catalog.modelCount} models` : ""
  const status = overall === "error" ? "fail" : overall === "degraded" ? "warn" : "pass"
  const checks = Array.isArray(report?.checks) ? report.checks : []
  const alertCheck =
    checks.find((c) => c?.status === "fail") || checks.find((c) => c?.status === "warn")

  return {
    id: "opencode-live-rpc",
    label: "Live OpenCode Server",
    status,
    detail: [`Connected (${target.safeUrl})`, `plugin ${ver} active in memory`, models]
      .filter(Boolean)
      .join(" · "),
    hint: status === "pass" ? null : (alertCheck?.hint ?? alertCheck?.detail ?? null),
  }
}

export async function runCliDoctor({
  configDir,
  agyBin = "",
  opencodeBin = "",
  opencodeUrl = "",
  opencodeUsername = "",
  opencodePassword = "",
  fetchImpl = globalThis.fetch,
  env = process.env,
  platform = process.platform,
} = {}) {
  const checks = []
  const resolvedConfigDir = resolveOpenCodeConfigDir(configDir, env, platform)
  const resolvedAgy = resolveLocalAgyBinary(agyBin, env, platform)

  // 1. Antigravity CLI binary & version
  const agyVer = await execProbe(resolvedAgy, ["--version"], env, 8_000)
  const parsedAgyVer = extractSemver(`${agyVer.stdout}\n${agyVer.stderr}`)
  const agyOk = !agyVer.err && Boolean(parsedAgyVer)
  checks.push({
    id: "agy-binary",
    label: "Antigravity CLI",
    status: agyOk ? "pass" : "fail",
    detail: agyOk
      ? `v${parsedAgyVer} (${resolvedAgy})`
      : agyVer.err?.code === "ENOENT"
        ? `Binary "${resolvedAgy}" was not found on PATH`
        : (agyVer.stderr || agyVer.err?.message || "Failed to execute agy --version").trim(),
    hint: agyOk ? null : "Install Antigravity CLI (agy) or set AGY_BIN=/full/path/to/agy.",
  })

  // 2. Authentication & Quota pools (zero PII)
  const authMethod =
    (env.ANTIGRAVITY_ACP_AUTH_METHOD || "").trim() ||
    (env.GEMINI_API_KEY?.trim() ? "gemini-api-key" : "oauth-personal")
  if (!agyOk) {
    checks.push({
      id: "acp-auth",
      label: "Authentication",
      status: "warn",
      detail: `${authMethod} (skipped until agy binary is reachable)`,
      hint: null,
    })
  } else if (authMethod === "gemini-api-key") {
    const hasKey = Boolean(env.GEMINI_API_KEY?.trim())
    checks.push({
      id: "acp-auth",
      label: "Authentication",
      status: hasKey ? "pass" : "fail",
      detail: hasKey
        ? "gemini-api-key (GEMINI_API_KEY is set)"
        : "gemini-api-key selected, but GEMINI_API_KEY is missing",
      hint: hasKey
        ? null
        : "Export GEMINI_API_KEY or switch ANTIGRAVITY_ACP_AUTH_METHOD=oauth-personal.",
    })
  } else if (authMethod === "agent-platform") {
    const project = (env.GOOGLE_CLOUD_PROJECT || "").trim()
    const location = (env.GOOGLE_CLOUD_LOCATION || "").trim()
    const ok = Boolean(project)
    checks.push({
      id: "acp-auth",
      label: "Authentication",
      status: ok ? (location ? "pass" : "warn") : "fail",
      detail: ok
        ? location
          ? `agent-platform (GOOGLE_CLOUD_PROJECT & GOOGLE_CLOUD_LOCATION set)`
          : `agent-platform (GOOGLE_CLOUD_PROJECT set, GOOGLE_CLOUD_LOCATION unset)`
        : "agent-platform selected, but GOOGLE_CLOUD_PROJECT is missing",
      hint: !ok
        ? "Export GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION with Application Default Credentials."
        : !location
          ? "Set GOOGLE_CLOUD_LOCATION (for example us-central1) for Vertex Agent Platform."
          : null,
    })
  } else {
    let usageOut = await execProbe(resolvedAgy, ["usage", "--json"], env, 15_000)
    let parsedUsage = parseAgyUsageOutput(usageOut.stdout)
    if (!parsedUsage.ok && usageOut.err?.code !== "ENOENT") {
      const tsvOut = await execProbe(resolvedAgy, ["usage"], env, 15_000)
      const parsedTsv = parseAgyUsageOutput(tsvOut.stdout)
      if (parsedTsv.ok) {
        usageOut = tsvOut
        parsedUsage = parsedTsv
      } else if (tsvOut.stderr.trim() && !usageOut.stderr.trim()) {
        usageOut = tsvOut
      }
    }
    if (parsedUsage.ok) {
      let lowest = 100
      const summaries = []
      for (const g of parsedUsage.groups) {
        const gLabel = /gemini/i.test(g.name) ? "Gemini" : /claude/i.test(g.name) ? "Claude/GPT" : g.name
        const bParts = g.buckets.map((b) => {
          if (b.remainingPercent < lowest) lowest = b.remainingPercent
          const w = b.window === "5h" ? "5h" : b.window === "weekly" ? "Weekly" : b.window
          return `${w} ${b.remainingPercent}%`
        })
        if (bParts.length > 0) summaries.push(`${gLabel}: ${bParts.join(", ")}`)
      }
      checks.push({
        id: "acp-auth",
        label: "Authentication & Quota",
        status: lowest <= 15 ? "warn" : "pass",
        detail: `${authMethod} verified (${summaries.join(" · ") || "quota active"})`,
        hint:
          lowest <= 15
            ? "One or more subscription quota windows are at or below 15% remaining."
            : null,
      })
    } else {
      const rawErr = (usageOut.stderr || parsedUsage.error || "quota probe failed").trim().slice(0, 180)
      const loggedOut = /not logged in|sign in|log in|login|unauthenticated|credentials/i.test(rawErr)
      checks.push({
        id: "acp-auth",
        label: "Authentication",
        status: loggedOut ? "fail" : "warn",
        detail: `${authMethod} (${rawErr})`,
        hint: loggedOut
          ? 'Run "agy login" in a terminal on the OpenCode server host.'
          : 'Run "agy usage" to verify account connectivity.',
      })
    }
  }

  // 3. OpenCode CLI probe (optional if running on a split workstation)
  const resolvedOc = (opencodeBin || env.OPENCODE_BIN || "").trim() || (platform === "win32" ? "opencode.cmd" : "opencode")
  const ocVer = await execProbe(resolvedOc, ["--version"], env, 8_000)
  const parsedOcVer = extractSemver(`${ocVer.stdout}\n${ocVer.stderr}`)
  checks.push({
    id: "opencode-cli",
    label: "OpenCode CLI",
    status: !ocVer.err && parsedOcVer ? "pass" : "warn",
    detail:
      !ocVer.err && parsedOcVer
        ? `v${parsedOcVer}`
        : `Not found on current PATH (checked "${resolvedOc}")`,
    hint:
      !ocVer.err && parsedOcVer
        ? null
        : "If OpenCode runs via a custom path or systemd unit, pass OPENCODE_BIN or verify opencodev2 service directly.",
  })

  // 4. OpenCode plugin registration & directory symlink audit (supports opencode.json & opencode.jsonc)
  const configFile = resolveExistingConfigFile(resolvedConfigDir)
  const pluginsDir = path.join(resolvedConfigDir, "plugins")
  let registeredInJson = false
  if (fs.existsSync(configFile)) {
    try {
      const { doc: parsed } = parseJsoncObject(fs.readFileSync(configFile, "utf8"))
      const pluginList = Array.isArray(parsed?.plugins)
        ? parsed.plugins
        : Array.isArray(parsed?.plugin)
          ? parsed.plugin
          : null
      if (pluginList) {
        registeredInJson = pluginList.some((item) =>
          typeof item === "string"
            ? matchesOurPluginSpec(item)
            : item && typeof item === "object" && matchesOurPluginSpec(item.package),
        )
      }
    } catch {
      // Handled below
    }
  }
  let physicalDirFound = false
  if (fs.existsSync(pluginsDir)) {
    try {
      for (const entry of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
        if (
          entry.isDirectory() &&
          (entry.name === "openchamber-antigravity-acp" || entry.name === "opencode-antigravity-acp")
        ) {
          physicalDirFound = true
        }
      }
    } catch {}
  }
  const symlinkWarnings = inspectPluginDirectorySymlinks(resolvedConfigDir)
  if (symlinkWarnings.length > 0 && !registeredInJson && !physicalDirFound) {
    checks.push({
      id: "opencode-config",
      label: "OpenCode Plugin Registration",
      status: "warn",
      detail: symlinkWarnings[0],
      hint: 'Run "openchamber-antigravity-acp setup" or "opencode plugin add github:Cachey4467/openchamber-antigravity-acp".',
    })
  } else if (registeredInJson || physicalDirFound) {
    checks.push({
      id: "opencode-config",
      label: "OpenCode Plugin Registration",
      status: "pass",
      detail: registeredInJson
        ? `Registered in ${configFile}`
        : `Installed in ${pluginsDir}`,
      hint: symlinkWarnings[0] ?? null,
    })
  } else {
    checks.push({
      id: "opencode-config",
      label: "OpenCode Plugin Registration",
      status: "warn",
      detail: `Not yet registered in ${resolvedConfigDir}`,
      hint: 'Run "opencode plugin add github:Cachey4467/openchamber-antigravity-acp" or "openchamber-antigravity-acp setup".',
    })
  }

  // 5. Optional Live OpenCode Server RPC probe (explicit --opencode-url or auto-discovered service.json)
  const liveTarget = resolveLiveOpenCodeTarget({
    configDir: resolvedConfigDir,
    opencodeUrl,
    opencodeUsername,
    opencodePassword,
    env,
  })
  if (liveTarget) {
    const liveCheck = await probeLiveOpenCodeRpc(liveTarget, fetchImpl)
    if (liveCheck) checks.push(liveCheck)
  }

  const hasFail = checks.some((c) => c.status === "fail")
  const hasWarn = checks.some((c) => c.status === "warn")
  const overall = hasFail ? "error" : hasWarn ? "degraded" : "healthy"
  return {
    ok: !hasFail,
    overall,
    configDir: resolvedConfigDir,
    checks,
  }
}

const BOOLEAN_FLAGS = new Set([
  "json",
  "dry-run",
  "local",
  "allow-strip-comments",
  "help",
  "version",
])

export function parseFlags(argv) {
  const positional = []
  const flags = {}
  let endOfFlags = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (endOfFlags) {
      positional.push(arg)
      continue
    }
    if (arg === "--") {
      endOfFlags = true
      continue
    }
    if (arg === "-v") {
      flags.version = true
      continue
    }
    if (arg === "-h") {
      flags.help = true
      continue
    }
    if (!arg.startsWith("--")) {
      positional.push(arg)
      continue
    }
    const eqIdx = arg.indexOf("=")
    if (eqIdx !== -1) {
      flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1)
      continue
    }
    const key = arg.slice(2)
    if (BOOLEAN_FLAGS.has(key)) {
      flags[key] = true
      continue
    }
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith("-")) {
      flags[key] = next
      i++
    } else {
      flags[key] = true
    }
  }
  return { positional, flags }
}

export function isDirectCliInvocation(argv1 = process.argv[1], selfPath = __filename) {
  if (!argv1) return false
  try {
    return fs.realpathSync(argv1) === fs.realpathSync(selfPath)
  } catch {
    return path.resolve(argv1) === path.resolve(selfPath)
  }
}

function printHelp() {
  const pkg = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8"))
  process.stdout.write(
    [
      `openchamber-antigravity-acp v${pkg.version}`,
      "",
      "Usage:",
      "  openchamber-antigravity-acp doctor [--config-dir <dir>] [--agy-bin <path>] [--opencode-url <url>] [--opencode-password <pw>] [--json]",
      "  openchamber-antigravity-acp setup [--config-dir <dir>] [--mode <auto|accept-edits|ask|plan>] [--bridge <codemode|pure-acp>] [--local] [--allow-strip-comments] [--dry-run] [--json]",
      "  openchamber-antigravity-acp pack-extension [--out <path.zip>] [--json]",
      "  openchamber-antigravity-acp --version [--json]",
      "",
    ].join("\n"),
  )
}

export async function runCli(argv = process.argv.slice(2)) {
  const { positional, flags } = parseFlags(argv)
  const sub = positional[0] || "help"

  if (flags.version || sub === "version" || sub === "-v") {
    const pkg = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8"))
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ name: pkg.name, version: pkg.version })}\n`)
    } else {
      process.stdout.write(`${pkg.version}\n`)
    }
    return 0
  }

  if (flags.help || sub === "help" || sub === "-h") {
    printHelp()
    return 0
  }

  if (sub === "doctor") {
    const report = await runCliDoctor({
      configDir: typeof flags["config-dir"] === "string" ? flags["config-dir"] : undefined,
      agyBin: typeof flags["agy-bin"] === "string" ? flags["agy-bin"] : "",
      opencodeBin: typeof flags["opencode-bin"] === "string" ? flags["opencode-bin"] : "",
      opencodeUrl: typeof flags["opencode-url"] === "string" ? flags["opencode-url"] : "",
      opencodeUsername:
        typeof flags["opencode-username"] === "string" ? flags["opencode-username"] : "",
      opencodePassword:
        typeof flags["opencode-password"] === "string" ? flags["opencode-password"] : "",
    })
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    } else {
      process.stdout.write(`Antigravity ACP Doctor (${report.overall.toUpperCase()})\n`)
      for (const c of report.checks) {
        const tag = c.status === "pass" ? "[PASS]" : c.status === "warn" ? "[WARN]" : "[FAIL]"
        process.stdout.write(`  ${tag} ${c.label}: ${c.detail}\n`)
        if (c.hint) {
          process.stdout.write(`         Hint: ${c.hint}\n`)
        }
      }
    }
    return report.ok ? 0 : 1
  }

  if (sub === "setup") {
    const packageSpec =
      flags.local === true
        ? PACKAGE_ROOT
        : typeof flags.package === "string"
          ? flags.package
          : DEFAULT_GITHUB_SPEC
    const result = setupOpenCodeConfig({
      configDir: typeof flags["config-dir"] === "string" ? flags["config-dir"] : undefined,
      packageSpec,
      mode: typeof flags.mode === "string" ? flags.mode : undefined,
      bridge: typeof flags.bridge === "string" ? flags.bridge : undefined,
      dryRun: Boolean(flags["dry-run"]),
      allowStripComments: Boolean(flags["allow-strip-comments"]),
    })
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    } else {
      const prefix = result.dryRun ? "[dry-run] " : ""
      process.stdout.write(
        `${prefix}Plugin ${result.action} in ${result.configFile}\n`,
      )
      for (const w of result.warnings) {
        process.stdout.write(`  [WARN] ${w}\n`)
      }
    }
    return 0
  }

  if (sub === "pack-extension") {
    const result = packCompanionExtension({
      outPath: typeof flags.out === "string" ? flags.out : undefined,
    })
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    } else {
      process.stdout.write(
        `Packed OpenChamber extension v${result.version} -> ${result.outPath} (${result.bytes} bytes, ${result.files.length} files)\n`,
      )
    }
    return 0
  }

  process.stderr.write(`Unknown subcommand "${sub}". Run with --help for usage.\n`)
  return 1
}

if (isDirectCliInvocation()) {
  runCli().then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`)
      process.exit(1)
    },
  )
}
