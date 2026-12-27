import { execFile } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"

export const QUOTA_PROVIDER_PATH = "/quota"
export const STATUS_SECTION_PATH = "/status"
export const QUOTA_PROVIDER_WIRE_VERSION = 1
export const FIVE_HOUR_SECONDS = 18_000
export const WEEKLY_SECONDS = 604_800
export const CACHE_TTL_MS = 30_000
export const STALE_TTL_MS = 10 * 60_000
const EPOCH_SENTINEL_CUTOFF_MS = 86_400_000
const VALID_MODES = new Set(["auto", "accept-edits", "default", "plan"])

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function clamp(num, min, max) {
  if (typeof num !== "number" || !Number.isFinite(num)) return min
  return Math.min(max, Math.max(min, num))
}

function roundTwo(num) {
  return Math.round(num * 100) / 100
}

function trimTo(str, maxLen) {
  const s = String(str ?? "").trim()
  if (!s) return ""
  return s.length <= maxLen ? s : `${s.slice(0, maxLen - 1)}…`
}

export function toKebabId(raw, fallbackIndex = 0) {
  const slug = String(raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 34)
    .replace(/-+$/g, "")
  return slug || `item-${fallbackIndex}`
}

export function parseResetTimestampMs(resetTime) {
  if (resetTime == null) return null
  if (typeof resetTime === "number" && Number.isFinite(resetTime)) {
    const ms = Math.trunc(resetTime < 1e11 ? resetTime * 1000 : resetTime)
    return ms > EPOCH_SENTINEL_CUTOFF_MS ? ms : null
  }
  if (typeof resetTime === "string") {
    const trimmed = resetTime.trim()
    if (!trimmed) return null
    const parsed = Date.parse(trimmed)
    if (Number.isFinite(parsed) && parsed > EPOCH_SENTINEL_CUTOFF_MS) {
      return Math.trunc(parsed)
    }
  }
  return null
}

export function formatResetCountdown(resetTime, nowMs = Date.now()) {
  const ts = parseResetTimestampMs(resetTime)
  if (!ts || ts <= nowMs) return ""
  const totalSec = Math.ceil((ts - nowMs) / 1000)
  if (totalSec < 3600) return `${Math.max(1, Math.ceil(totalSec / 60))}m`
  if (totalSec < 86_400) {
    const h = Math.floor(totalSec / 3600)
    const m = Math.floor((totalSec % 3600) / 60)
    return m > 0 ? `${h}h ${m}m` : `${h}h`
  }
  const d = Math.floor(totalSec / 86_400)
  const h = Math.floor((totalSec % 86_400) / 3600)
  return h > 0 ? `${d}d ${h}h` : `${d}d`
}

export function shortGroupLabel(name) {
  if (/gemini/i.test(name)) return "Gemini"
  if (/claude/i.test(name)) return "Claude / GPT"
  return trimTo(name, 24) || "Models"
}

export function shortWindowLabel(bucket) {
  const w = String(bucket?.window ?? "").toLowerCase()
  const n = String(bucket?.name ?? "")
  if (w === "5h" || /five[- ]?hour|5[- ]?hour/i.test(n)) return "5h"
  if (w === "weekly" || /week/i.test(n)) return "Weekly"
  return trimTo(bucket?.window || bucket?.name || "Limit", 16)
}

export function windowSecondsOf(bucket) {
  const label = shortWindowLabel(bucket)
  if (label === "5h") return FIVE_HOUR_SECONDS
  if (label === "Weekly") return WEEKLY_SECONDS
  return null
}

export function readQuotaProviderRequest(body) {
  if (typeof body !== "string") return null
  let wire
  try {
    wire = JSON.parse(body)
  } catch {
    return null
  }
  if (!isPlainObject(wire)) return null
  const { v, requestId, method, provider, input } = wire
  if (v !== QUOTA_PROVIDER_WIRE_VERSION) return null
  if (typeof requestId !== "string" || requestId.length === 0) return null
  if (typeof provider !== "string" || provider.length === 0) return null
  if (method !== "usage.read") return null
  if (!isPlainObject(input) || !isPlainObject(input.credentials)) return null
  if (Object.values(input.credentials).some((cred) => !isPlainObject(cred))) return null
  return { v: QUOTA_PROVIDER_WIRE_VERSION, requestId, method, provider, input }
}

/**
 * Parse `agy usage --json` or TSV output into canonical AcpQuotaUsage.
 */
export function parseAgyUsageOutput(rawText, fetchedAt = Date.now()) {
  const trimmed = String(rawText ?? "").trim()
  if (!trimmed) {
    return {
      ok: false,
      groups: [],
      rawText: "",
      error: "agy usage returned empty output.",
      fetchedAt,
    }
  }

  try {
    const parsed = JSON.parse(trimmed)
    const rawGroups = parsed?.command?.data?.groups ?? parsed?.groups
    if (Array.isArray(rawGroups)) {
      const groups = rawGroups
        .map((g) => {
          const buckets = Array.isArray(g?.buckets)
            ? g.buckets.map((b, idx) => {
                const frac =
                  typeof b?.remaining_fraction === "number" && Number.isFinite(b.remaining_fraction)
                    ? clamp(b.remaining_fraction, 0, 1)
                    : typeof b?.remainingFraction === "number" && Number.isFinite(b.remainingFraction)
                      ? clamp(b.remainingFraction, 0, 1)
                      : typeof b?.remainingPercent === "number" && Number.isFinite(b.remainingPercent)
                        ? clamp(b.remainingPercent / 100, 0, 1)
                        : 0
                return {
                  id: String(b?.id ?? `bucket-${idx}`),
                  name: String(b?.name ?? b?.window ?? "Limit"),
                  window: String(b?.window ?? ""),
                  remainingFraction: frac,
                  remainingPercent: Math.round(frac * 100),
                  resetTime: typeof b?.reset_time === "string"
                    ? b.reset_time
                    : typeof b?.resetTime === "string"
                      ? b.resetTime
                      : null,
                  description: typeof b?.description === "string" ? b.description : null,
                }
              })
            : []
          return {
            name: String(g?.name ?? "Models"),
            description: typeof g?.description === "string" ? g.description : null,
            buckets,
          }
        })
        .filter((g) => g.buckets.length > 0)

      const fallbackTsv = typeof parsed?.response === "string" ? parsed.response.trim() : trimmed
      if (groups.length > 0) {
        return { ok: true, groups, rawText: fallbackTsv, error: null, fetchedAt }
      }
    }
  } catch {
    // Fall through to TSV parser.
  }

  const groupMap = new Map()
  for (const line of trimmed.split(/\r?\n/)) {
    const parts = line.split("\t").map((s) => s.trim())
    if (parts.length < 3) continue
    const [groupName, bucketName, pctRaw, resetRaw] = parts
    const pctMatch = /^(\d+(?:\.\d+)?)%$/.exec(pctRaw ?? "")
    if (!groupName || !bucketName || !pctMatch) continue
    const pct = clamp(Number(pctMatch[1]), 0, 100)
    const win = /week/i.test(bucketName)
      ? "weekly"
      : /five hour|5[- ]?hour|5h/i.test(bucketName)
        ? "5h"
        : bucketName.toLowerCase().replace(/\s+/g, "-")
    let list = groupMap.get(groupName)
    if (!list) {
      list = []
      groupMap.set(groupName, list)
    }
    list.push({
      id: `${groupName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${win}`,
      name: bucketName,
      window: win,
      remainingFraction: pct / 100,
      remainingPercent: Math.round(pct),
      resetTime: resetRaw || null,
      description: null,
    })
  }

  if (groupMap.size > 0) {
    const groups = [...groupMap.entries()].map(([name, buckets]) => ({
      name,
      description: null,
      buckets,
    }))
    return { ok: true, groups, rawText: trimmed, error: null, fetchedAt }
  }

  return {
    ok: false,
    groups: [],
    rawText: trimmed,
    error: trimTo(trimmed, 500) || "Unable to parse agy usage output.",
    fetchedAt,
  }
}

function isExecutable(filePath, platform = process.platform) {
  try {
    const st = fs.statSync(filePath)
    if (!st.isFile()) return false
    fs.accessSync(filePath, platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

function lookupEnvCaseInsensitive(env, name) {
  if (!env || typeof env !== "object") return undefined
  if (typeof env[name] === "string") return env[name]
  const lower = name.toLowerCase()
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && typeof v === "string") return v
  }
  return undefined
}

export function resolveLocalAgyBinary(customBin = "", env = process.env, platform = process.platform) {
  const explicit = String(customBin || env.AGY_BIN || "").trim()
  if (explicit) return explicit

  const isWin = platform === "win32"
  const home = env.HOME || (isWin ? lookupEnvCaseInsensitive(env, "USERPROFILE") : env.USERPROFILE) || os.homedir()
  const names = isWin ? ["agy.cmd", "agy.exe", "agy.bat", "agy"] : ["agy"]
  const rawPath = isWin ? String(lookupEnvCaseInsensitive(env, "PATH") ?? "") : String(env.PATH ?? "")
  const pathDirs = rawPath
    .split(isWin ? ";" : ":")
    .filter(Boolean)
  const localAppData = isWin ? lookupEnvCaseInsensitive(env, "LOCALAPPDATA") : env.LOCALAPPDATA
  const extraDirs = isWin
    ? [
        localAppData ? path.join(localAppData, "Programs", "Antigravity", "bin") : "",
        path.join(home, ".local", "bin"),
      ].filter(Boolean)
    : [
        path.join(home, ".local", "bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
      ]

  for (const dir of [...pathDirs, ...extraDirs]) {
    for (const name of names) {
      const candidate = path.join(dir, name)
      if (isExecutable(candidate, platform)) return candidate
    }
  }
  return isWin ? "agy.cmd" : "agy"
}

export function buildExecInvocation(binaryPath, args, platform = process.platform, env = process.env) {
  if (platform === "win32" && /\.(cmd|bat)$/i.test(binaryPath)) {
    const allParts = [String(binaryPath), ...args.map((a) => String(a))]
    if (allParts.some((part) => /[\r\n\0]/.test(part))) {
      throw new Error(
        "Refusing to invoke Windows batch command with embedded newline or NUL character",
      )
    }
    const comSpec = lookupEnvCaseInsensitive(env, "ComSpec") || "cmd.exe"
    const quotePart = (s) => `"${String(s).replace(/"/g, '""')}"`
    const cmdLine = `${quotePart(binaryPath)} ${args.map(quotePart).join(" ")}`
    return {
      file: comSpec,
      args: ["/d", "/s", "/c", `"${cmdLine}"`],
      options: { windowsHide: true, windowsVerbatimArguments: true },
    }
  }
  return {
    file: binaryPath,
    args,
    options: { windowsHide: true },
  }
}

export async function runLocalAgyUsage({ customBin = "", env = process.env, timeoutMs = 12_000 } = {}) {
  const binary = resolveLocalAgyBinary(customBin, env)
  const runOnce = (args) =>
    new Promise((resolve) => {
      try {
        const inv = buildExecInvocation(binary, args, process.platform, env)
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
        resolve({
          err: err instanceof Error ? err : new Error(String(err)),
          stdout: "",
          stderr: "",
        })
      }
    })

  const first = await runOnce(["usage", "--json"])
  if (first.stdout.trim()) {
    const parsed = parseAgyUsageOutput(first.stdout)
    if (parsed.ok) return parsed
  }

  let second = { err: null, stdout: "", stderr: "" }
  if (!first.err || first.err.code !== "ENOENT") {
    second = await runOnce(["usage"])
    if (second.stdout.trim()) {
      const parsed = parseAgyUsageOutput(second.stdout)
      if (parsed.ok) return parsed
    }
  }

  const errMsg =
    first.err && first.err.code === "ENOENT"
      ? `Antigravity CLI ("${binary}") was not found. Set Local agy binary path or OpenCode server URL in Settings -> Extensions -> Antigravity ACP.`
      : trimTo(first.stderr || second.stderr || first.err?.message || "Failed to query agy usage.", 500)

  return {
    ok: false,
    groups: [],
    rawText: (first.stdout || second.stdout).trim(),
    error: errMsg,
    fetchedAt: Date.now(),
  }
}

/**
 * Convert AcpQuotaUsage into OpenChamber's QuotaProviderUsageData (`quotaProviderSchemasV1.usage`).
 */
export function toOpenChamberQuotaUsageData(usage) {
  if (!usage || !usage.ok) {
    const errText = trimTo(usage?.error || "Antigravity quota unavailable.", 1_800)
    return {
      ok: false,
      configured: true,
      ...(errText ? { error: errText } : {}),
      usage: null,
    }
  }

  const windows = {}
  const models = {}

  for (const group of usage.groups ?? []) {
    const gShort = shortGroupLabel(group.name)
    const modelName = trimTo(group.name || gShort, 120) || "Models"
    const modelWindows = {}

    for (const bucket of group.buckets ?? []) {
      const wShort = shortWindowLabel(bucket)
      const frac =
        typeof bucket.remainingFraction === "number" && Number.isFinite(bucket.remainingFraction)
          ? clamp(bucket.remainingFraction, 0, 1)
          : clamp((bucket.remainingPercent ?? 0) / 100, 0, 1)
      const usedPercent = roundTwo(clamp((1 - frac) * 100, 0, 100))
      const windowSeconds = windowSecondsOf(bucket)
      const resetAt = parseResetTimestampMs(bucket.resetTime)

      const winObj = {
        usedPercent,
        ...(windowSeconds !== null ? { windowSeconds } : {}),
        ...(resetAt !== null ? { resetAt } : {}),
      }

      const topKey = trimTo(`${gShort} ${wShort}`, 120)
      windows[topKey] = winObj
      modelWindows[trimTo(wShort.toLowerCase(), 120)] = winObj
    }

    if (Object.keys(modelWindows).length > 0) {
      models[modelName] = { windows: modelWindows }
    }
  }

  return {
    ok: true,
    configured: true,
    usage: {
      windows,
      ...(Object.keys(models).length > 0 ? { models } : {}),
    },
  }
}

/**
 * Build OpenChamber Work Status view (`guestStatusViewSchema`).
 */
export function buildWorkStatusView({
  usage,
  sessionState = null,
  doctorReport = null,
  rpcConfigured = false,
  sessionError = null,
  nowMs = Date.now(),
} = {}) {
  const rows = []
  const usedIds = new Set()
  const uniqueRowId = (base) => {
    let candidate = toKebabId(base, rows.length)
    let seq = 2
    while (usedIds.has(candidate)) {
      candidate = `${toKebabId(base.slice(0, 28), rows.length)}-${seq++}`
    }
    usedIds.add(candidate)
    return candidate
  }

  const controls = [{ kind: "button", id: "refresh-quota", label: "Refresh" }]
  if (rpcConfigured) {
    controls.push({ kind: "button", id: "reload-models", label: "Reload models" })
    controls.push({ kind: "button", id: "run-doctor", label: "Doctor" })
  }

  if (sessionState && isPlainObject(sessionState)) {
    const cooldownRem =
      typeof sessionState.cooldownUntil === "number" && sessionState.cooldownUntil > nowMs
        ? Math.ceil((sessionState.cooldownUntil - nowMs) / 1000)
        : 0

    let dot = "muted"
    let statusVal = "Standby"
    if (sessionState.busy) {
      dot = "info"
      statusVal = "Running"
    } else if (sessionState.starting) {
      dot = "info"
      statusVal = "Starting..."
    } else if (cooldownRem > 0) {
      dot = "warning"
      statusVal = `Cooldown · ${cooldownRem}s`
    } else if (sessionState.lastError) {
      dot = "error"
      statusVal = "Error"
    } else if (sessionState.connected) {
      dot = "success"
      statusVal = "Connected"
    }

    const codeMode = sessionState.codeModeEnabled !== false
    const badgeLabel = codeMode
      ? sessionState.relayedToolCount > 0
        ? `Code Mode (${sessionState.relayedToolCount})`
        : "Code Mode"
      : "Pure ACP"

    rows.push({
      kind: "line",
      id: uniqueRowId("acp-session"),
      label: "Session",
      dot,
      value: statusVal,
      badge: {
        label: trimTo(badgeLabel, 40),
        tone: codeMode ? "accent" : "muted",
      },
      actions: [
        {
          kind: "button",
          id: "reset-session",
          label: "Reset",
          variant: "outline",
        },
      ],
    })

    const modeValue = VALID_MODES.has(sessionState.mode) ? sessionState.mode : "auto"
    rows.push({
      kind: "line",
      id: uniqueRowId("acp-approval"),
      label: "Approval",
      content: {
        kind: "segmented",
        id: "set-mode",
        label: "Approval mode",
        value: modeValue,
        options: [
          { value: "auto", label: "Auto" },
          { value: "accept-edits", label: "Edits" },
          { value: "default", label: "Ask" },
          { value: "plan", label: "Plan" },
        ],
      },
    })

    rows.push({
      kind: "line",
      id: uniqueRowId("acp-bridge"),
      label: "Bridge",
      content: {
        kind: "segmented",
        id: "set-bridge",
        label: "Tool bridge",
        value: codeMode ? "codemode" : "pure",
        options: [
          { value: "codemode", label: "+ Code Mode" },
          { value: "pure", label: "Pure ACP" },
        ],
      },
    })

    const errNote = trimTo(sessionState.lastError, 260)
    if (errNote) {
      rows.push({
        kind: "note",
        id: uniqueRowId("acp-session-alert"),
        text: errNote,
        tone: cooldownRem > 0 ? "warning" : "error",
      })
    }
  } else if (sessionError) {
    const errText = trimTo(sessionError, 260)
    if (errText) {
      rows.push({
        kind: "note",
        id: uniqueRowId("acp-rpc-error"),
        text: errText,
        tone: "warning",
      })
    }
  }

  if (doctorReport && isPlainObject(doctorReport)) {
    const overall = doctorReport.overall
    const dot = overall === "healthy" ? "success" : overall === "degraded" ? "warning" : "error"
    const verLabel = doctorReport.binary?.version ? `agy v${doctorReport.binary.version}` : "agy"
    const modelLabel =
      typeof doctorReport.catalog?.modelCount === "number"
        ? `${doctorReport.catalog.modelCount} models`
        : ""
    const procLabel =
      typeof doctorReport.pool?.activeProcesses === "number"
        ? `${doctorReport.pool.activeProcesses} proc`
        : ""
    const stateLabel =
      overall === "healthy" ? "Healthy" : overall === "degraded" ? "Degraded" : "Error"
    const summaryVal = [stateLabel, verLabel, modelLabel, procLabel].filter(Boolean).join(" · ")
    rows.push({
      kind: "line",
      id: uniqueRowId("acp-doctor"),
      label: "Diagnostics",
      dot,
      value: trimTo(summaryVal, 60),
    })
    const checks = Array.isArray(doctorReport.checks) ? doctorReport.checks : []
    const alertCheck =
      checks.find((c) => c?.status === "fail") || checks.find((c) => c?.status === "warn")
    if (alertCheck) {
      const hintPart = alertCheck.hint ? ` (${alertCheck.hint})` : ""
      const noteText = trimTo(`${alertCheck.label}: ${alertCheck.detail}${hintPart}`, 260)
      if (noteText) {
        rows.push({
          kind: "note",
          id: uniqueRowId("acp-doctor-alert"),
          text: noteText,
          tone: alertCheck.status === "fail" ? "error" : "warning",
        })
      }
    }
  }

  if (usage && usage.ok && Array.isArray(usage.groups)) {
    for (const group of usage.groups) {
      const gShort = shortGroupLabel(group.name)
      for (const bucket of group.buckets ?? []) {
        if (rows.length >= 16) break
        const wShort = shortWindowLabel(bucket)
        const pct = Math.round(clamp(Number(bucket.remainingPercent ?? 0), 0, 100))
        const resetCountdown = formatResetCountdown(bucket.resetTime, nowMs)
        const barTone = pct <= 15 ? "error" : pct <= 35 ? "warning" : "success"
        const valText = resetCountdown ? `${pct}% · ${resetCountdown}` : `${pct}%`

        rows.push({
          kind: "line",
          id: uniqueRowId(`quota-${gShort}-${wShort}`),
          label: trimTo(`${gShort} · ${wShort}`, 50),
          content: {
            kind: "bar",
            value: pct,
            tone: barTone,
          },
          value: trimTo(valText, 60),
          valueTone: pct <= 15 ? "error" : "default",
        })
      }
    }
  } else if (usage && !usage.ok) {
    const qErr = trimTo(usage.error || "Antigravity quota unavailable.", 260)
    rows.push({
      kind: "note",
      id: uniqueRowId("quota-error"),
      text: qErr,
      tone: "warning",
    })
  }

  if (rows.length === 0) {
    rows.push({
      kind: "note",
      id: uniqueRowId("quota-empty"),
      text: "No Antigravity quota buckets reported yet.",
      tone: "muted",
    })
  }

  return {
    rows: rows.slice(0, 16),
    controls,
  }
}

export async function readOpenChamberSettings(env = process.env, fetchImpl = globalThis.fetch) {
  const callbackUrl = env.OPENCHAMBER_HOST_CALLBACK_URL
  const token = env.OPENCHAMBER_SERVICE_TOKEN
  if (!callbackUrl || !token || typeof fetchImpl !== "function") return {}
  try {
    const res = await fetchImpl(`${callbackUrl.replace(/\/+$/, "")}/service/call`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ method: "settings.read", input: {} }),
      signal: AbortSignal.timeout(5_000),
    })
    if (!res.ok) return {}
    const body = await res.json().catch(() => null)
    return isPlainObject(body?.result?.settings) ? body.result.settings : {}
  } catch {
    return {}
  }
}

export function normalizeOpenCodeRpcTarget({
  rawUrl = "",
  fallbackUsername = "opencode",
  fallbackPassword = "",
} = {}) {
  const trimmed = String(rawUrl ?? "").trim()
  if (!trimmed) {
    return {
      configured: false,
      opencodeUrl: "",
      opencodeUsername: String(fallbackUsername || "opencode").trim() || "opencode",
      opencodePassword: String(fallbackPassword ?? ""),
      invalidReason: null,
    }
  }
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    return {
      configured: true,
      opencodeUrl: "",
      opencodeUsername: String(fallbackUsername || "opencode").trim() || "opencode",
      opencodePassword: String(fallbackPassword ?? ""),
      invalidReason: `Invalid OpenCode server URL "${trimmed.replace(/\/\/[^/@]+@/, "//")}"`,
    }
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      configured: true,
      opencodeUrl: "",
      opencodeUsername: String(fallbackUsername || "opencode").trim() || "opencode",
      opencodePassword: String(fallbackPassword ?? ""),
      invalidReason: `Unsupported OpenCode server URL protocol "${parsed.protocol}" (expected http: or https:)`,
    }
  }
  let urlUser = ""
  let urlPass = ""
  try {
    urlUser = parsed.username ? decodeURIComponent(parsed.username) : ""
    urlPass = parsed.password ? decodeURIComponent(parsed.password) : ""
  } catch {
    urlUser = parsed.username
    urlPass = parsed.password
  }
  parsed.username = ""
  parsed.password = ""
  const cleanUrl = parsed.toString().replace(/\/+$/, "")
  return {
    configured: true,
    opencodeUrl: cleanUrl,
    opencodeUsername:
      (urlUser || String(fallbackUsername || "opencode")).trim() || "opencode",
    opencodePassword: urlPass || String(fallbackPassword ?? ""),
    invalidReason: null,
  }
}

function normalizeAcpModelId(rawModelId) {
  const s = String(rawModelId ?? "").trim()
  if (!s) return ""
  return s.startsWith("antigravity-acp/") ? s.slice("antigravity-acp/".length) : s
}

export function createAcpExtensionController({
  env = process.env,
  fetchImpl = globalThis.fetch,
  localUsageRunner = runLocalAgyUsage,
  readSettings = () => readOpenChamberSettings(env, fetchImpl),
  now = () => Date.now(),
} = {}) {
  let cachedUsage = null
  let cachedAt = 0
  let inflightUsage = null
  let lastDoctorReport = null

  async function resolveConfig() {
    const settings = await readSettings()
    const rawUrl = String(settings["opencode-url"] ?? env.OPENCODE_SERVER_URL ?? "").trim()
    const fallbackUsername =
      String(settings["opencode-username"] ?? env.OPENCODE_SERVER_USERNAME ?? "opencode").trim() ||
      "opencode"
    const fallbackPassword = String(
      settings["opencode-password"] ??
        env.OPENCODE_SERVER_PASSWORD ??
        env.OPENCODE_PASSWORD ??
        "",
    )
    const normalizedTarget = normalizeOpenCodeRpcTarget({
      rawUrl,
      fallbackUsername,
      fallbackPassword,
    })
    const agyBin = String(settings["agy-bin"] ?? env.AGY_BIN ?? "").trim()
    return { ...normalizedTarget, agyBin }
  }

  async function callOpenCodeRpc(cfg, method, input = {}, directory = "", timeoutMs = 15_000) {
    if (cfg.invalidReason) {
      throw new Error(cfg.invalidReason)
    }
    if (!cfg.opencodeUrl) {
      throw new Error("Configure OpenCode server URL in Settings -> Extensions -> Antigravity ACP to use live session RPC controls.")
    }
    const query = directory
      ? `?location%5Bdirectory%5D=${encodeURIComponent(directory)}`
      : ""
    const headers = { "Content-Type": "application/json" }
    if (cfg.opencodePassword) {
      const basic = Buffer.from(`${cfg.opencodeUsername}:${cfg.opencodePassword}`, "utf8").toString("base64")
      headers.Authorization = `Basic ${basic}`
    }
    const res = await fetchImpl(`${cfg.opencodeUrl}/api/rpc/antigravity-acp/${encodeURIComponent(method)}${query}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ input }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await res.text()
    let json = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = null
    }
    if (!res.ok) {
      const msg = json?.message || json?.error || text || `OpenCode RPC HTTP ${res.status}`
      throw new Error(trimTo(msg, 240))
    }
    if (isPlainObject(json) && "output" in json) return json.output
    return json
  }

  async function getUsage({ force = false, directory = "" } = {}) {
    const t = now()
    if (!force && cachedUsage && cachedUsage.ok && t - cachedAt < CACHE_TTL_MS) {
      return cachedUsage
    }
    if (!force && inflightUsage) return inflightUsage

    const p = (async () => {
      const cfg = await resolveConfig()
      let fresh = null
      if (cfg.opencodeUrl) {
        try {
          const rpcOut = await callOpenCodeRpc(cfg, "getUsage", force ? { force: true } : {}, directory)
          if (isPlainObject(rpcOut) && typeof rpcOut.ok === "boolean") {
            fresh = rpcOut
          }
        } catch (rpcErr) {
          // Fall back to local agy if available; otherwise surface RPC error.
          const localAttempt = await localUsageRunner({ customBin: cfg.agyBin, env })
          fresh = localAttempt.ok
            ? localAttempt
            : {
                ok: false,
                groups: [],
                rawText: "",
                error: rpcErr instanceof Error ? rpcErr.message : String(rpcErr),
                fetchedAt: now(),
              }
        }
      } else {
        fresh = await localUsageRunner({ customBin: cfg.agyBin, env })
      }

      const finTime = now()
      if (fresh && fresh.ok) {
        cachedUsage = fresh
        cachedAt = finTime
        return fresh
      }
      if (!force && cachedUsage && cachedUsage.ok && finTime - cachedAt < STALE_TTL_MS) {
        return cachedUsage
      }
      cachedUsage = fresh
      cachedAt = finTime
      return fresh
    })()

    inflightUsage = p
    try {
      return await p
    } finally {
      if (inflightUsage === p) inflightUsage = null
    }
  }

  async function readQuotaProviderData() {
    const usage = await getUsage({ force: false })
    return toOpenChamberQuotaUsageData(usage)
  }

  async function readStatusSection({ sessionId = "", directory = "", modelId = "" } = {}) {
    const cfg = await resolveConfig()
    if (cfg.invalidReason) {
      const localUsage = await localUsageRunner({ customBin: cfg.agyBin, env })
      return buildWorkStatusView({
        usage: localUsage,
        sessionState: null,
        doctorReport: lastDoctorReport,
        rpcConfigured: false,
        sessionError: cfg.invalidReason,
        nowMs: now(),
      })
    }
    const rpcConfigured = Boolean(cfg.opencodeUrl)
    const cleanModelId = normalizeAcpModelId(modelId)
    const statePayload = cleanModelId
      ? { sessionID: sessionId, modelID: cleanModelId }
      : { sessionID: sessionId }
    const [usage, sessionOutcome] = await Promise.all([
      getUsage({ force: false, directory }),
      rpcConfigured && sessionId
        ? callOpenCodeRpc(cfg, "getState", statePayload, directory).then(
            (state) => ({ state, error: null }),
            (err) => ({ state: null, error: err instanceof Error ? err.message : String(err) }),
          )
        : Promise.resolve({ state: null, error: null }),
    ])

    return buildWorkStatusView({
      usage,
      sessionState: sessionOutcome.state,
      doctorReport: lastDoctorReport,
      rpcConfigured,
      sessionError: sessionOutcome.error,
      nowMs: now(),
    })
  }

  async function handleStatusAction({ id, value, sessionId = "", directory = "" } = {}) {
    if (id === "refresh-quota") {
      cachedAt = 0
      await getUsage({ force: true, directory })
      return { ok: true }
    }

    const cfg = await resolveConfig()
    if (id === "reload-models") {
      const out = await callOpenCodeRpc(cfg, "reloadModels", {}, directory, 30_000)
      return { ok: true, modelCount: out?.modelCount ?? 0 }
    }

    if (id === "run-doctor") {
      const report = await callOpenCodeRpc(
        cfg,
        "getDiagnostics",
        {
          ...(sessionId ? { sessionID: sessionId } : {}),
          forceUsage: true,
        },
        directory,
        25_000,
      )
      if (isPlainObject(report)) {
        lastDoctorReport = report
      }
      return { ok: true, overall: report?.overall ?? "healthy" }
    }

    if (!sessionId) {
      throw new Error("Open an active chat session to change session-scoped ACP settings.")
    }

    if (id === "reset-session") {
      await callOpenCodeRpc(cfg, "resetSession", { sessionID: sessionId }, directory)
      return { ok: true }
    }

    if (id === "set-mode") {
      if (!VALID_MODES.has(value)) {
        throw new Error(`Unsupported approval mode: ${String(value)}`)
      }
      await callOpenCodeRpc(cfg, "setMode", { sessionID: sessionId, mode: value }, directory)
      return { ok: true }
    }

    if (id === "set-bridge") {
      if (value !== "codemode" && value !== "pure") {
        throw new Error(`Unsupported bridge mode: ${String(value)}`)
      }
      await callOpenCodeRpc(
        cfg,
        "setCodeMode",
        { sessionID: sessionId, codeModeEnabled: value === "codemode" },
        directory,
      )
      return { ok: true }
    }

    throw new Error(`Unknown status control action: ${String(id)}`)
  }

  return {
    getUsage,
    readQuotaProviderData,
    readStatusSection,
    handleStatusAction,
  }
}

const MAX_BODY_BYTES = 64 * 1024

function verifyServiceBearer(authHeader, expectedToken) {
  if (typeof authHeader !== "string" || typeof expectedToken !== "string" || !expectedToken) {
    return false
  }
  const expected = Buffer.from(`Bearer ${expectedToken}`, "utf8")
  const actual = Buffer.from(authHeader, "utf8")
  if (actual.byteLength !== expected.byteLength) return false
  return crypto.timingSafeEqual(actual, expected)
}

function parseSafeLocalUrl(rawUrl) {
  const s = typeof rawUrl === "string" && rawUrl.length > 0 ? rawUrl : "/"
  if (!s.startsWith("/") || s.startsWith("//")) return null
  try {
    return new URL(s, "http://127.0.0.1")
  } catch {
    return null
  }
}

function sendJson(res, status, body, extraHeaders = undefined, onFinish = undefined) {
  const payload = Buffer.from(JSON.stringify(body), "utf8")
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": String(payload.byteLength),
    ...(extraHeaders ?? {}),
  })
  if (typeof onFinish === "function") {
    res.end(payload, onFinish)
  } else {
    res.end(payload)
  }
}

function readBoundedBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let settled = false

    const cleanup = () => {
      req.off("data", onData)
      req.off("end", onEnd)
      req.off("error", onError)
      req.off("aborted", onAbort)
      req.off("close", onClose)
    }

    const onData = (chunk) => {
      if (settled) return
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk
      total += buf.length
      if (total > maxBytes) {
        settled = true
        cleanup()
        try {
          req.pause()
        } catch {}
        const err = new Error("payload-too-large")
        err.code = "PAYLOAD_TOO_LARGE"
        reject(err)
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

    const onError = (err) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }

    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error("request-aborted"))
    }

    const onClose = () => {
      if (settled || req.complete) return
      settled = true
      cleanup()
      reject(new Error("request-closed"))
    }

    req.on("data", onData)
    req.on("end", onEnd)
    req.on("error", onError)
    req.on("aborted", onAbort)
    req.on("close", onClose)
  })
}

export function createExtensionHttpServer({
  serviceToken: expectedToken,
  controller: ctrl,
  maxBodyBytes = MAX_BODY_BYTES,
}) {
  return http.createServer(async (req, res) => {
    try {
      if (!verifyServiceBearer(req.headers.authorization, expectedToken)) {
        sendJson(res, 401, { error: "unauthorized" })
        return
      }

      const url = parseSafeLocalUrl(req.url)
      if (!url) {
        sendJson(res, 400, { error: "bad-request" })
        return
      }
      if (url.pathname === "/health" && req.method === "GET") {
        sendJson(res, 200, { ok: true })
        return
      }

      if (url.pathname === QUOTA_PROVIDER_PATH && req.method === "POST") {
        const declaredLen = Number(req.headers["content-length"])
        if (Number.isFinite(declaredLen) && declaredLen > maxBodyBytes) {
          sendJson(res, 413, { error: "payload-too-large" }, { Connection: "close" }, () => {
            try {
              req.destroy()
            } catch {}
          })
          return
        }
        try {
          const rawBody = await readBoundedBody(req, maxBodyBytes)
          const parsed = readQuotaProviderRequest(rawBody)
          if (!parsed) {
            sendJson(res, 400, { error: "invalid quota provider request" })
            return
          }
          const data = await ctrl.readQuotaProviderData()
          sendJson(res, 200, { ok: true, data })
        } catch (err) {
          if (err && err.code === "PAYLOAD_TOO_LARGE") {
            sendJson(res, 413, { error: "payload-too-large" }, { Connection: "close" }, () => {
              try {
                req.destroy()
              } catch {}
            })
            return
          }
          sendJson(res, 500, { error: "internal quota error" })
        }
        return
      }

      if (url.pathname === STATUS_SECTION_PATH && req.method === "GET") {
        try {
          const sessionId = url.searchParams.get("sessionId") ?? ""
          const directory = url.searchParams.get("directory") ?? ""
          const modelId =
            url.searchParams.get("modelId") ?? url.searchParams.get("model") ?? ""
          const view = await ctrl.readStatusSection({ sessionId, directory, modelId })
          sendJson(res, 200, view)
        } catch (err) {
          sendJson(res, 500, {
            message: err instanceof Error ? err.message : "Failed to read Antigravity ACP status",
          })
        }
        return
      }

      if (url.pathname === STATUS_SECTION_PATH && req.method === "POST") {
        const declaredLen = Number(req.headers["content-length"])
        if (Number.isFinite(declaredLen) && declaredLen > maxBodyBytes) {
          sendJson(res, 413, { message: "Payload too large" }, { Connection: "close" }, () => {
            try {
              req.destroy()
            } catch {}
          })
          return
        }
        try {
          const rawBody = await readBoundedBody(req, maxBodyBytes)
          let payload = null
          try {
            payload = rawBody ? JSON.parse(rawBody) : {}
          } catch {
            sendJson(res, 400, { message: "Invalid status action payload" })
            return
          }
          if (!isPlainObject(payload)) {
            sendJson(res, 400, { message: "Invalid status action payload" })
            return
          }
          const sessionId = url.searchParams.get("sessionId") ?? String(payload?.sessionId ?? "")
          const directory = url.searchParams.get("directory") ?? String(payload?.directory ?? "")
          const out = await ctrl.handleStatusAction({
            id: String(payload?.id ?? ""),
            value: payload?.value !== undefined ? String(payload.value) : undefined,
            sessionId,
            directory,
          })
          sendJson(res, 200, out)
        } catch (err) {
          if (err && err.code === "PAYLOAD_TOO_LARGE") {
            sendJson(res, 413, { message: "Payload too large" }, { Connection: "close" }, () => {
              try {
                req.destroy()
              } catch {}
            })
            return
          }
          sendJson(res, 400, {
            message: err instanceof Error ? err.message : "Action failed",
          })
        }
        return
      }

      sendJson(res, 404, { error: "not-found" })
    } catch {
      if (!res.headersSent) {
        sendJson(res, 500, { error: "internal-error" })
      } else if (!res.writableEnded) {
        res.end()
      }
    }
  })
}
