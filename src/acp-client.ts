import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { StringDecoder } from "node:string_decoder"
import type { AcpQuotaBucket, AcpQuotaGroup, AcpQuotaUsage } from "./rpc.js"
import { PLUGIN_VERSION } from "./version.js"

export class AgyNotFoundError extends Error {
  constructor(binary: string) {
    super(
      `Antigravity CLI ("${binary}") was not found. Install Antigravity CLI, sign in with "agy", and ensure "agy" is in PATH (or set AGY_BIN=/path/to/agy).`,
    )
    this.name = "AgyNotFoundError"
  }
}

export const DEFAULT_PROMPT_INACTIVITY_TIMEOUT_MS = 300_000
const MAX_NODE_TIMER_MS = 2_147_483_647

export class AcpInactivityTimeoutError extends Error {
  readonly acpTimeout = true
  readonly acpInactivityTimeout = true
  constructor(
    readonly method: string,
    readonly timeoutMs: number,
  ) {
    super(`ACP request ${method} timed out after ${timeoutMs}ms of inactivity`)
    this.name = "AcpInactivityTimeoutError"
  }
}

export function resolvePromptInactivityTimeoutMs(
  explicit?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (typeof explicit === "number" && Number.isFinite(explicit)) {
    if (explicit <= 0) return 0
    return Math.min(Math.floor(explicit), MAX_NODE_TIMER_MS)
  }
  const raw = (
    env.ANTIGRAVITY_ACP_PROMPT_INACTIVITY_TIMEOUT_MS ?? env.AGY_PROMPT_TIMEOUT_MS
  )?.trim()
  if (raw && /^\d+$/.test(raw)) {
    const parsed = Number(raw)
    if (Number.isFinite(parsed)) {
      return parsed <= 0 ? 0 : Math.min(parsed, MAX_NODE_TIMER_MS)
    }
  }
  return DEFAULT_PROMPT_INACTIVITY_TIMEOUT_MS
}

function isExecutableFile(filePath: string, platform: NodeJS.Platform = process.platform): boolean {
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile()) return false
    fs.accessSync(
      filePath,
      platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK,
    )
    return true
  } catch {
    return false
  }
}

function lookupEnvCaseInsensitive(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (typeof env[name] === "string") return env[name]
  const lower = name.toLowerCase()
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && typeof v === "string") return v
  }
  return undefined
}

export function resolveAgyBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const override = env.AGY_BIN?.trim()
  if (override) return override

  const isWin = platform === "win32"
  const candidates = isWin ? ["agy.exe", "agy.cmd", "agy.bat", "agy"] : ["agy"]
  const rawPath = isWin ? (lookupEnvCaseInsensitive(env, "PATH") ?? "") : (env.PATH ?? "")
  const pathDelimiter = isWin ? ";" : ":"
  const pathDirs = rawPath.split(pathDelimiter).filter(Boolean)
  for (const dir of pathDirs) {
    for (const name of candidates) {
      const candidate = path.join(dir, name)
      if (isExecutableFile(candidate, platform)) return candidate
    }
  }

  const home =
    env.HOME ||
    (isWin ? lookupEnvCaseInsensitive(env, "USERPROFILE") : env.USERPROFILE) ||
    os.homedir()
  const localAppData = isWin ? lookupEnvCaseInsensitive(env, "LOCALAPPDATA") : env.LOCALAPPDATA
  const fallbackPaths = isWin
    ? [
        ...(localAppData
          ? [
              path.join(localAppData, "Programs", "Antigravity", "bin", "agy.exe"),
              path.join(localAppData, "Programs", "Antigravity", "bin", "agy.cmd"),
            ]
          : []),
        ...(home
          ? [
              path.join(home, ".local", "bin", "agy.exe"),
              path.join(home, ".local", "bin", "agy.cmd"),
            ]
          : []),
      ]
    : [
        ...(home
          ? [path.join(home, ".local", "bin", "agy"), path.join(home, "bin", "agy")]
          : []),
        "/opt/homebrew/bin/agy",
        "/usr/local/bin/agy",
        "/opt/Antigravity/bin/agy",
        "/usr/bin/agy",
      ]

  for (const candidate of fallbackPaths) {
    if (isExecutableFile(candidate, platform)) return candidate
  }

  return "agy"
}

export interface AcpDiscoveredModel {
  readonly id: string
  readonly name: string
  readonly family?: string
  readonly variants: readonly {
    readonly id: string
    readonly acpModelId: string
    readonly thoughtLevel?: string
  }[]
  readonly defaultAcpModelId: string
}

export interface AcpMcpServerHttp {
  readonly type: "http"
  readonly name: string
  readonly url: string
  readonly headers?: ReadonlyArray<{ readonly name: string; readonly value: string }>
}

export interface AcpPermissionOption {
  readonly optionId: string
  readonly name?: string
  readonly kind?: string
}

export interface AcpPermissionRequestParams {
  readonly sessionId?: string
  readonly toolCall?: {
    readonly toolCallId?: string
    readonly title?: string
    readonly name?: string
    readonly kind?: string
    readonly rawInput?: unknown
    readonly locations?: ReadonlyArray<{ readonly path?: string; readonly line?: number }>
  }
  readonly options?: ReadonlyArray<AcpPermissionOption>
}

export type AcpPermissionOutcome =
  | { readonly outcome: "selected"; readonly optionId: string }
  | { readonly outcome: "cancelled" }

export interface AcpElicitationCreateParams {
  readonly sessionId?: string
  readonly toolCallId?: string
  readonly mode?: string
  readonly message?: string
  readonly requestedSchema?: {
    readonly type?: string
    readonly properties?: Record<string, any>
    readonly required?: readonly string[]
  }
}

export type AcpElicitationOutcome =
  | { readonly action: "accept"; readonly content: Record<string, unknown> }
  | { readonly action: "decline" }
  | { readonly action: "cancel" }

export type AcpContentBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string }
  | { readonly type: "audio"; readonly data: string; readonly mimeType: string }

export interface AcpSessionUpdate {
  readonly sessionUpdate: string
  readonly content?: { readonly type?: string; readonly text?: string } | ReadonlyArray<unknown>
  readonly toolCallId?: string
  readonly name?: string
  readonly title?: string
  readonly kind?: string
  readonly status?: string
  readonly args?: unknown
  readonly rawInput?: unknown
  readonly rawOutput?: unknown
  readonly locations?: unknown
  readonly used?: number
  readonly size?: number
  readonly [key: string]: unknown
}

export interface AcpPromptResult {
  readonly stopReason?: string
  readonly usage?: {
    readonly inputTokens?: number
    readonly outputTokens?: number
    readonly cachedReadTokens?: number
    readonly cachedWriteTokens?: number
    readonly thoughtTokens?: number
    readonly totalTokens?: number
    readonly input_tokens?: number
    readonly output_tokens?: number
    readonly cached_read_tokens?: number
    readonly cached_write_tokens?: number
    readonly thought_tokens?: number
    readonly total_tokens?: number
  }
}

export const FALLBACK_MODELS: readonly AcpDiscoveredModel[] = [
  {
    id: "gemini-4-neon",
    name: "Gemini Neon",
    family: "gemini-4-neon",
    defaultAcpModelId: "gemini-4-neon-high",
    variants: [
      { id: "low", acpModelId: "gemini-4-neon-low", thoughtLevel: "low" },
      { id: "medium", acpModelId: "gemini-4-neon-medium", thoughtLevel: "medium" },
      { id: "high", acpModelId: "gemini-4-neon-high", thoughtLevel: "high" },
      { id: "xhigh", acpModelId: "gemini-4-neon-xhigh", thoughtLevel: "xhigh" },
    ],
  },
  {
    id: "gemini-4-carbon",
    name: "Gemini Carbon",
    family: "gemini-4-carbon",
    defaultAcpModelId: "gemini-4-carbon-medium",
    variants: [
      { id: "low", acpModelId: "gemini-4-carbon-low", thoughtLevel: "low" },
      { id: "medium", acpModelId: "gemini-4-carbon-medium", thoughtLevel: "medium" },
      { id: "high", acpModelId: "gemini-4-carbon-high", thoughtLevel: "high" },
    ],
  },
  {
    id: "gemini-helium",
    name: "Gemini Helium",
    family: "gemini-helium",
    defaultAcpModelId: "gemini-helium-high",
    variants: [
      { id: "low", acpModelId: "gemini-helium-low", thoughtLevel: "low" },
      { id: "medium", acpModelId: "gemini-helium-medium", thoughtLevel: "medium" },
      { id: "high", acpModelId: "gemini-helium-high", thoughtLevel: "high" },
      { id: "xhigh", acpModelId: "gemini-helium-xhigh", thoughtLevel: "xhigh" },
    ],
  },
  {
    id: "gemini-4-hydrogen",
    name: "Gemini Hydrogen",
    family: "gemini-4-hydrogen",
    defaultAcpModelId: "gemini-4-hydrogen-high",
    variants: [
      { id: "low", acpModelId: "gemini-4-hydrogen-low", thoughtLevel: "low" },
      { id: "medium", acpModelId: "gemini-4-hydrogen-medium", thoughtLevel: "medium" },
      { id: "high", acpModelId: "gemini-4-hydrogen-high", thoughtLevel: "high" },
      { id: "xhigh", acpModelId: "gemini-4-hydrogen-xhigh", thoughtLevel: "xhigh" },
    ],
  },
  {
    id: "gemini-pro-orchestrator-neon",
    name: "Orchestrator (Neon)",
    family: "gemini-pro-orchestrator-neon",
    defaultAcpModelId: "gemini-pro-orchestrator-neon",
    variants: [],
  },
  {
    id: "gemini-pro-orchestrator",
    name: "Orchestrator (Carbon)",
    family: "gemini-pro-orchestrator",
    defaultAcpModelId: "gemini-pro-orchestrator",
    variants: [],
  },
  {
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    family: "claude-opus-5-5",
    defaultAcpModelId: "claude-opus-5-5-medium",
    variants: [
      { id: "low", acpModelId: "claude-opus-5-5-low", thoughtLevel: "low" },
      { id: "medium", acpModelId: "claude-opus-5-5-medium", thoughtLevel: "medium" },
      { id: "high", acpModelId: "claude-opus-5-5-high", thoughtLevel: "high" },
    ],
  },
  {
    id: "claude-sonnet-5-5",
    name: "Claude Sonnet 5.5",
    family: "claude-sonnet-5-5",
    defaultAcpModelId: "claude-sonnet-5-5-medium",
    variants: [
      { id: "low", acpModelId: "claude-sonnet-5-5-low", thoughtLevel: "low" },
      { id: "medium", acpModelId: "claude-sonnet-5-5-medium", thoughtLevel: "medium" },
      { id: "high", acpModelId: "claude-sonnet-5-5-high", thoughtLevel: "high" },
    ],
  },
]

function cleanDisplayName(raw: string | undefined, fallback: string): string {
  return (raw ?? fallback).replace(/\s*\(ACP\)\s*$/i, "").trim() || fallback
}

export function buildModelCatalog(sessionResult: any): readonly AcpDiscoveredModel[] {
  const availableModels: Array<{ modelId: string; name?: string }> =
    sessionResult?.models?.availableModels ?? []
  const currentModelId =
    typeof sessionResult?.models?.currentModelId === "string"
      ? sessionResult.models.currentModelId
      : undefined
  const configOptions: Array<any> = sessionResult?.configOptions ?? []
  const modelOpt = configOptions.find((c) => c?.id === "model")
  const thoughtOpt = configOptions.find((c) => c?.id === "thought_level")
  const thoughtOrder: string[] = Array.isArray(thoughtOpt?.options)
    ? thoughtOpt.options.map((o: any) => String(o.value))
    : ["none", "minimal", "low", "medium", "high", "xhigh", "max"]

  const baseList: Array<{ value: string; name: string }> = Array.isArray(modelOpt?.options)
    ? modelOpt.options.map((o: any) => ({ value: String(o.value), name: String(o.name ?? o.value) }))
    : []

  if (baseList.length === 0 && availableModels.length === 0) {
    return FALLBACK_MODELS
  }

  if (baseList.length === 0) {
    return availableModels.map((m) => ({
      id: m.modelId,
      name: cleanDisplayName(m.name, m.modelId),
      family: m.modelId,
      defaultAcpModelId: m.modelId,
      variants: [],
    }))
  }

  const availIds = new Set(availableModels.map((m) => m.modelId))
  const baseIds = new Set(baseList.map((b) => b.value))
  const matchedAvailIds = new Set<string>()

  const catalog: AcpDiscoveredModel[] = baseList.map((base) => {
    const variants: Array<{ id: string; acpModelId: string; thoughtLevel?: string }> = []
    if (availIds.has(base.value)) {
      matchedAvailIds.add(base.value)
    }

    for (const level of thoughtOrder) {
      const candidate = `${base.value}-${level}`
      if (availIds.has(candidate) && !baseIds.has(candidate)) {
        variants.push({ id: level, acpModelId: candidate, thoughtLevel: level })
        matchedAvailIds.add(candidate)
      }
    }

    const prefix = `${base.value}-`
    let firstAdvertisedVariant: { id: string; acpModelId: string } | undefined
    for (const m of availableModels) {
      if (m.modelId.startsWith(prefix) && !baseIds.has(m.modelId)) {
        const suffix = m.modelId.slice(prefix.length)
        if (suffix && !firstAdvertisedVariant) {
          firstAdvertisedVariant = { id: suffix, acpModelId: m.modelId }
        }
      }
      if (!m.modelId.startsWith(prefix) || matchedAvailIds.has(m.modelId) || baseIds.has(m.modelId)) {
        continue
      }
      const suffix = m.modelId.slice(prefix.length)
      if (!suffix) continue
      variants.push({ id: suffix, acpModelId: m.modelId, thoughtLevel: suffix })
      matchedAvailIds.add(m.modelId)
    }

    const currentVariantMatch = currentModelId
      ? variants.find((v) => v.acpModelId === currentModelId)
      : undefined
    // `agy 1.6+` places each family's recommended default variant first in
    // `availableModels` (e.g. `gemini-4-neon-high`, `gemini-4-carbon-medium`,
    // `gemini-helium-high`, `gemini-4-hydrogen-high`), whereas families listed
    // in ascending `low -> medium -> high` order (`claude-*`) default to `medium`.
    const preferredAdvertised =
      firstAdvertisedVariant &&
      firstAdvertisedVariant.id !== "low" &&
      firstAdvertisedVariant.id !== "none" &&
      firstAdvertisedVariant.id !== "minimal"
        ? variants.find((v) => v.acpModelId === firstAdvertisedVariant.acpModelId)
        : undefined

    const defaultAcpModelId = availIds.has(base.value)
      ? base.value
      : currentVariantMatch?.acpModelId ??
        preferredAdvertised?.acpModelId ??
        variants.find((v) => v.id === "medium")?.acpModelId ??
        variants.find((v) => v.id === "high")?.acpModelId ??
        variants[0]?.acpModelId ??
        base.value

    return {
      id: base.value,
      name: cleanDisplayName(base.name, base.value),
      family: base.value,
      variants,
      defaultAcpModelId,
    }
  })

  for (const m of availableModels) {
    if (matchedAvailIds.has(m.modelId) || baseIds.has(m.modelId)) continue
    catalog.push({
      id: m.modelId,
      name: cleanDisplayName(m.name, m.modelId),
      family: m.modelId,
      defaultAcpModelId: m.modelId,
      variants: [],
    })
  }

  return catalog
}

export function resolveAcpModelTarget(
  models: readonly AcpDiscoveredModel[],
  baseModelId: string,
  variant?: string,
): { acpModelId: string; baseModelId: string; thoughtLevel?: string } {
  const found = models.find((m) => m.id === baseModelId)
  if (!found) {
    return {
      baseModelId,
      acpModelId: variant ? `${baseModelId}-${variant}` : baseModelId,
      thoughtLevel: variant || undefined,
    }
  }
  if (variant) {
    const matched = found.variants.find((v) => v.id === variant)
    if (matched) {
      return {
        baseModelId: found.id,
        acpModelId: matched.acpModelId,
        thoughtLevel: matched.thoughtLevel,
      }
    }
  }
  return {
    baseModelId: found.id,
    acpModelId: found.defaultAcpModelId,
    thoughtLevel: found.variants.find((v) => v.acpModelId === found.defaultAcpModelId)?.thoughtLevel,
  }
}

export interface AcpProcessOptions {
  readonly cwd: string
  readonly binaryPath?: string
  readonly extraDirs?: readonly string[]
  readonly dangerouslySkipPermissions?: boolean
  readonly onUpdate?: (sessionId: string, update: AcpSessionUpdate) => void
  readonly onPermissionRequest?: (
    params: AcpPermissionRequestParams,
  ) => Promise<AcpPermissionOutcome>
  readonly onElicitationCreate?: (
    params: AcpElicitationCreateParams,
  ) => Promise<AcpElicitationOutcome>
  readonly onExit?: (code: number | null, signal: NodeJS.Signals | null, stderrTail: string) => void
  readonly onLog?: (level: "warn" | "debug", message: string, meta?: Record<string, unknown>) => void
  readonly promptInactivityTimeoutMs?: number
}

interface PendingRpc {
  readonly resolve: (value: any) => void
  readonly reject: (reason?: any) => void
  readonly method: string
  readonly inactivityMs?: number
  timer?: ReturnType<typeof setTimeout>
  readonly signal?: AbortSignal
  readonly onAbort?: () => void
}

const MAX_STDOUT_BUFFER_BYTES = 16 * 1024 * 1024

const MAX_STDERR_LINES = 200

export type AcpAuthMethodId =
  | "oauth-personal"
  | "oauth-business"
  | "gemini-api-key"
  | "agent-platform"

const KNOWN_AUTH_METHODS: readonly string[] = [
  "oauth-personal",
  "oauth-business",
  "gemini-api-key",
  "agent-platform",
]

/**
 * Resolves which ACP auth method to use.
 * Explicit `ANTIGRAVITY_ACP_AUTH_METHOD` wins; otherwise `GEMINI_API_KEY`
 * selects `gemini-api-key`; otherwise thin consumer default `oauth-personal`.
 */
export function resolveAcpAuthMethod(env: NodeJS.ProcessEnv = process.env): AcpAuthMethodId {
  const override = env.ANTIGRAVITY_ACP_AUTH_METHOD?.trim()
  if (override && (KNOWN_AUTH_METHODS as readonly string[]).includes(override)) {
    return override as AcpAuthMethodId
  }
  if (env.GEMINI_API_KEY?.trim()) return "gemini-api-key"
  return "oauth-personal"
}

export interface AcpAuthenticateParams {
  readonly methodId?: string
  readonly apiKey?: string
}

const OAUTH_COLLIDING_ENV_KEYS = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
] as const

/**
 * Builds the child-process env for spawning `agy acp`.
 * When the effective auth method is an OAuth browser flow (`oauth-personal`
 * or `oauth-business`), ambient `GEMINI_API_KEY` / `GOOGLE_API_KEY` /
 * `GOOGLE_APPLICATION_CREDENTIALS` are scrubbed so stray keys never collide
 * with the OAuth login. Kept when `gemini-api-key` or `agent-platform` is selected.
 * On Windows the match is case-insensitive (env vars are case-insensitive
 * there); exact match everywhere else.
 */
export function buildAgySpawnEnv(
  source: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...source }
  const method = resolveAcpAuthMethod(source)
  if (method === "oauth-personal" || method === "oauth-business") {
    if (platform === "win32") {
      const doomed = new Set(OAUTH_COLLIDING_ENV_KEYS.map((k) => k.toLowerCase()))
      for (const key of Object.keys(env)) {
        if (doomed.has(key.toLowerCase())) delete env[key]
      }
    } else {
      for (const key of OAUTH_COLLIDING_ENV_KEYS) {
        delete env[key]
      }
    }
  }
  if (platform === "win32") {
    const hasExplicitAutoUpdate = Object.keys(env).some(
      (k) => k.toLowerCase() === "agy_cli_disable_auto_update" && env[k] !== undefined,
    )
    if (!hasExplicitAutoUpdate) {
      // Suppress `agy.exe --bg-updater -> agy.exe --version` flashing a visible
      // ConsoleWindowClass window every ~15 minutes on Windows desktops.
      env.AGY_CLI_DISABLE_AUTO_UPDATE = "true"
    }
  }
  return env
}

const liveAcpProcesses = new Set<AcpProcess>()
let exitHookInstalled = false

function registerLiveAcpProcess(proc: AcpProcess): void {
  liveAcpProcesses.add(proc)
  if (!exitHookInstalled) {
    exitHookInstalled = true
    process.once("exit", () => {
      for (const p of [...liveAcpProcesses]) {
        try {
          p.killOnParentExit()
        } catch {}
      }
      liveAcpProcesses.clear()
    })
  }
}

export function buildWindowsSpawnInvocation(
  binary: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): {
  readonly command: string
  readonly args: string[]
  readonly windowsVerbatimArguments?: boolean
} {
  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(binary)) {
    const allParts = [binary, ...args]
    if (allParts.some((part) => /[\r\n\0]/.test(part))) {
      throw new Error(
        "Refusing to invoke Windows batch command with embedded newline or NUL character",
      )
    }
    const quoteCmd = (arg: string): string => `"${arg.replace(/"/g, '""')}"`
    const comspec = lookupEnvCaseInsensitive(env, "ComSpec") || "cmd.exe"
    const cmdLine = `"${[quoteCmd(binary), ...args.map(quoteCmd)].join(" ")}"`
    return {
      command: comspec,
      args: ["/d", "/s", "/c", cmdLine],
      windowsVerbatimArguments: true,
    }
  }
  return { command: binary, args: [...args] }
}

export class AcpProcess {
  private proc: ChildProcessWithoutNullStreams
  private nextId = 1
  private pending = new Map<number, PendingRpc>()
  private buffer = ""
  private stderrBuffer = ""
  private decoder = new StringDecoder("utf8")
  private stderrDecoder = new StringDecoder("utf8")
  private stderrLines: string[] = []
  private closed = false
  private terminating = false
  private exitNotified = false
  private binary: string
  private pendingTreeKill?: Promise<void>
  private inactivityPauses = 0
  private foregroundToolWatchdogRelease?: () => void
  private inFlightNativeTools = new Set<string>()
  private readonly promptInactivityMs: number

  constructor(private readonly options: AcpProcessOptions) {
    const args = ["acp", "--stdio", "--process-per-session"]
    if (options.dangerouslySkipPermissions) {
      args.push("--dangerously-skip-permissions")
    }
    for (const dir of options.extraDirs ?? []) {
      if (dir) args.push("--add-dir", dir)
    }

    const binary = options.binaryPath ?? resolveAgyBinary()
    this.binary = binary
    this.promptInactivityMs = resolvePromptInactivityTimeoutMs(options.promptInactivityTimeoutMs)
    const inv = buildWindowsSpawnInvocation(binary, args)
    this.proc = spawn(inv.command, inv.args, {
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: buildAgySpawnEnv(),
      detached: process.platform !== "win32",
      windowsHide: true,
      ...(inv.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    })
    registerLiveAcpProcess(this)
    this.proc.once("exit", () => {
      liveAcpProcesses.delete(this)
    })
    this.proc.once("close", () => {
      liveAcpProcesses.delete(this)
    })

    this.proc.stdin.on("error", (err) => {
      this.failOnStdinBroken(err)
    })

    this.proc.stdin.on("close", () => {
      this.failOnStdinBroken(new Error("agy acp stdin closed"))
    })

    this.proc.stdout.on("error", () => {})

    this.proc.stderr.on("error", () => {})

    this.proc.stdout.on("data", (chunk: Buffer) => {
      this.touchActivity()
      this.buffer += this.decoder.write(chunk)
      if (this.buffer.length > MAX_STDOUT_BUFFER_BYTES) {
        this.buffer = ""
        this.failAllPending(
          new Error(
            `ACP stdout buffer overflow: exceeded ${MAX_STDOUT_BUFFER_BYTES} bytes; agy output too large, killing process`,
          ),
        )
        this.killImmediate()
        return
      }
      let nl: number
      while ((nl = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, nl).trim()
        this.buffer = this.buffer.slice(nl + 1)
        if (line.length > 0) this.handleLine(line)
      }
    })

    this.proc.stdout.on("end", () => {
      const rem = (this.buffer + this.decoder.end()).trim()
      this.buffer = ""
      if (rem.length > 0 && rem.length <= MAX_STDOUT_BUFFER_BYTES) {
        this.handleLine(rem)
      }
    })

    this.proc.stderr.on("data", (chunk: Buffer) => {
      this.stderrBuffer += this.stderrDecoder.write(chunk)
      if (this.stderrBuffer.length > 64 * 1024) {
        this.stderrBuffer = this.stderrBuffer.slice(-32 * 1024)
      }
      let nl: number
      while ((nl = this.stderrBuffer.indexOf("\n")) !== -1) {
        const line = this.stderrBuffer.slice(0, nl).replace(/\r$/, "")
        this.stderrBuffer = this.stderrBuffer.slice(nl + 1)
        this.pushStderrLine(line)
      }
    })

    this.proc.stderr.on("end", () => {
      this.flushStderrBuffer()
    })

    this.proc.on("error", (err) => {
      this.closed = true
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        this.failAllPending(new AgyNotFoundError(binary))
        return
      }
      this.failAllPending(err)
    })

    this.proc.on("exit", (code, signal) => {
      this.closed = true
      this.flushStderrBuffer()
      const tail = this.stderrLines.join("\n")
      this.failAllPending(
        new Error(
          `agy acp exited unexpectedly (code=${code}, signal=${signal})${tail ? `\n${tail}` : ""}`,
        ),
      )
      this.notifyExit(code, signal, tail)
    })

    this.proc.on("close", (code, signal) => {
      this.closed = true
      this.flushStderrBuffer()
      const tail = this.stderrLines.join("\n")
      this.failAllPending(
        new Error(
          `agy acp exited unexpectedly (code=${code}, signal=${signal})${tail ? `\n${tail}` : ""}`,
        ),
      )
      this.notifyExit(code, signal, tail)
    })
  }

  get isClosed(): boolean {
    return this.closed
  }

  private pushStderrLine(line: string): void {
    if (!line.trim()) return
    this.stderrLines.push(line)
    if (this.stderrLines.length > MAX_STDERR_LINES) this.stderrLines.shift()
  }

  private flushStderrBuffer(): void {
    const rem = this.stderrBuffer + this.stderrDecoder.end()
    this.stderrBuffer = ""
    if (!rem) return
    for (const line of rem.split(/\r?\n/)) {
      this.pushStderrLine(line)
    }
  }

  private failOnStdinBroken(err: Error): void {
    if (this.closed) return
    this.closed = true
    this.clearForegroundToolPause()
    this.failAllPending(err)
  }

  private armInactivityTimer(id: number, entry: PendingRpc): void {
    if (entry.timer) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
    if (!entry.inactivityMs || entry.inactivityMs <= 0 || this.inactivityPauses > 0) return
    const timer = setTimeout(() => {
      if (this.inactivityPauses > 0) return
      if (!this.pending.delete(id)) return
      if (entry.signal && entry.onAbort) {
        try {
          entry.signal.removeEventListener("abort", entry.onAbort)
        } catch {}
      }
      entry.reject(new AcpInactivityTimeoutError(entry.method, entry.inactivityMs!))
    }, entry.inactivityMs)
    timer.unref?.()
    entry.timer = timer
  }

  touchActivity(): void {
    if (this.inactivityPauses > 0) return
    for (const [id, entry] of this.pending) {
      if (entry.inactivityMs && entry.inactivityMs > 0) {
        this.armInactivityTimer(id, entry)
      }
    }
  }

  /**
   * Suspends prompt inactivity timers while the host, user, or an active
   * foreground tool owns the wait. Returns an idempotent release callback.
   */
  suspendInactivity(): () => void {
    this.inactivityPauses++
    if (this.inactivityPauses === 1) {
      for (const entry of this.pending.values()) {
        if (entry.inactivityMs && entry.timer) {
          clearTimeout(entry.timer)
          entry.timer = undefined
        }
      }
    }
    let released = false
    return () => {
      if (released) return
      released = true
      if (this.inactivityPauses > 0) this.inactivityPauses--
      if (this.inactivityPauses === 0) this.touchActivity()
    }
  }

  private syncForegroundToolPause(update: AcpSessionUpdate): void {
    const kind = update.sessionUpdate
    if (kind === "agent_thought_chunk" || kind === "agent_message_chunk") {
      // Model resumed LLM streaming (any still-open tool moved to background):
      // release foreground-tool pause so generation inactivity is monitored.
      this.inFlightNativeTools.clear()
      this.clearForegroundToolPause()
      return
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      const id = typeof update.toolCallId === "string" ? update.toolCallId : ""
      if (!id) return
      const status = String((update as any).status ?? "").toLowerCase()
      const terminal =
        status === "completed" ||
        status === "failed" ||
        status === "error" ||
        status === "cancelled" ||
        status === "canceled" ||
        status === "rejected"
      if (terminal) {
        this.inFlightNativeTools.delete(id)
        if (this.inFlightNativeTools.size === 0) {
          this.clearForegroundToolPause()
        }
      } else if (kind === "tool_call") {
        this.inFlightNativeTools.add(id)
        if (!this.foregroundToolWatchdogRelease) {
          this.foregroundToolWatchdogRelease = this.suspendInactivity()
        }
      }
    }
  }

  private clearForegroundToolPause(): void {
    const rel = this.foregroundToolWatchdogRelease
    this.foregroundToolWatchdogRelease = undefined
    this.inFlightNativeTools.clear()
    rel?.()
  }

  private notifyExit(
    code: number | null,
    signal: NodeJS.Signals | null,
    tail: string,
  ): void {
    if (this.exitNotified) return
    this.exitNotified = true
    this.options.onExit?.(code, signal, tail)
  }

  private signalProcess(sig: NodeJS.Signals): void {
    const pid = this.proc.pid
    if (pid === undefined) {
      try {
        this.proc.kill(sig)
      } catch {}
      return
    }
    if (process.platform === "win32") {
      // Windows has no graceful POSIX SIGTERM; `proc.kill()` terminates only the
      // top-level PID (such as `cmd.exe` or `agy.exe`) and strands `agy --worker`
      // grandchildren holding workspace directory handles. Always kill the full
      // child tree via `taskkill /T /F` after closing stdin.
      this.pendingTreeKill = new Promise<void>((resolve) => {
        try {
          execFile(
            "taskkill",
            ["/PID", String(pid), "/T", "/F"],
            { windowsHide: true, timeout: 4_000 },
            (err) => {
              if (err && this.proc.exitCode === null && this.proc.signalCode === null) {
                try {
                  this.proc.kill()
                } catch {}
              }
              resolve()
            },
          )
        } catch {
          try {
            this.proc.kill()
          } catch {}
          resolve()
        }
      })
      return
    }
    try {
      process.kill(-pid, sig)
    } catch {
      try {
        this.proc.kill(sig)
      } catch {}
    }
  }

  private destroyStreams(): void {
    try {
      this.proc.stdin.end?.()
    } catch {}
    for (const stream of [this.proc.stdin, this.proc.stdout, this.proc.stderr] as const) {
      try {
        ;(stream as unknown as { destroy?: () => void }).destroy?.()
      } catch {}
    }
  }

  private failAllPending(err: Error): void {
    for (const [id, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer)
      if (entry.signal && entry.onAbort) {
        try {
          entry.signal.removeEventListener("abort", entry.onAbort)
        } catch {}
      }
      this.pending.delete(id)
      entry.reject(err)
    }
  }

  private handleLine(line: string): void {
    let msg: any
    try {
      msg = JSON.parse(line)
    } catch {
      this.options.onLog?.("warn", "Ignoring malformed ACP JSON line", {
        line: line.slice(0, 500),
      })
      return
    }

    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      this.options.onLog?.("warn", "Ignoring non-object ACP JSON frame", {
        line: line.slice(0, 500),
      })
      return
    }

    const hasRequestId = typeof msg.id === "number" || typeof msg.id === "string"

    // Response to an outbound request
    if (msg.method === undefined && msg.id !== undefined) {
      if (!hasRequestId) {
        this.options.onLog?.("warn", "Ignoring ACP response frame with null/non-scalar id", {
          error: msg.error,
        })
        return
      }
      const numericId = Number(msg.id)
      const entry = Number.isInteger(numericId) ? this.pending.get(numericId) : undefined
      if (!entry) {
        this.options.onLog?.("debug", "Ignoring late ACP response for removed request", {
          id: msg.id,
        })
        return
      }
      if (entry.timer) clearTimeout(entry.timer)
      if (entry.signal && entry.onAbort) {
        try {
          entry.signal.removeEventListener("abort", entry.onAbort)
        } catch {}
      }
      this.pending.delete(numericId)
      if (msg.error) {
        const err = new Error(
          typeof msg.error.message === "string"
            ? `${msg.error.message}${msg.error.code !== undefined ? ` (ACP code ${msg.error.code})` : ""}`
            : JSON.stringify(msg.error),
        )
        ;(err as any).acpCode = msg.error.code
        ;(err as any).acpData = msg.error.data
        entry.reject(err)
      } else {
        entry.resolve(msg.result)
      }
      return
    }

    // Server -> Client request (e.g. session/request_permission, elicitation/create)
    if (hasRequestId && typeof msg.method === "string") {
      void this.handleServerRequest(msg.id, msg.method, msg.params)
      return
    }

    // Notification (`id` omitted or `null`)
    if (msg.method === "session/update" && msg.params?.update) {
      const sid = String(msg.params.sessionId ?? "")
      const upd = msg.params.update as AcpSessionUpdate
      this.syncForegroundToolPause(upd)
      this.options.onUpdate?.(sid, upd)
    }
  }

  private async handleServerRequest(id: number | string, method: string, params: any): Promise<void> {
    const resumeWatchdog = this.suspendInactivity()
    try {
      if (method === "session/request_permission") {
        try {
          const outcome: AcpPermissionOutcome = this.options.onPermissionRequest
            ? await this.options.onPermissionRequest(params as AcpPermissionRequestParams)
            : await this.fallbackAutoSelect(params)
          this.write({ jsonrpc: "2.0", id, result: { outcome } })
        } catch (err) {
          this.options.onLog?.("warn", "onPermissionRequest failed; auto-cancelling", {
            error: err instanceof Error ? err.message : String(err),
          })
          this.write({
            jsonrpc: "2.0",
            id,
            result: { outcome: { outcome: "cancelled" } },
          })
        }
        return
      }

      if (method === "elicitation/create" && this.options.onElicitationCreate) {
        try {
          const outcome = await this.options.onElicitationCreate(
            params as AcpElicitationCreateParams,
          )
          this.write({ jsonrpc: "2.0", id, result: outcome })
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          this.options.onLog?.("debug", "elicitation/create rejected; falling back to chat", {
            error: message,
          })
          this.write({
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message },
          })
        }
        return
      }

      this.write({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unsupported client method: ${method}` },
      })
    } finally {
      resumeWatchdog()
    }
  }

  private async fallbackAutoSelect(params: AcpPermissionRequestParams): Promise<AcpPermissionOutcome> {
    const opts = params?.options ?? []
    const allow = opts.find((o) => {
      const kind = (o.kind ?? "").toLowerCase()
      const optionId = (o.optionId ?? "").toLowerCase()
      return kind.includes("allow") || optionId.includes("allow") || optionId.includes("approve")
    })
    if (allow) return { outcome: "selected", optionId: allow.optionId }
    if (opts[0]) return { outcome: "selected", optionId: opts[0].optionId }
    return { outcome: "cancelled" }
  }

  private write(payload: unknown): boolean {
    if (
      this.closed ||
      this.proc.exitCode !== null ||
      this.proc.signalCode !== null ||
      !this.proc.stdin.writable ||
      (this.proc.stdin as unknown as { destroyed?: boolean }).destroyed
    ) {
      return false
    }
    try {
      let ok = true
      let syncDone = false
      this.proc.stdin.write(`${JSON.stringify(payload)}\n`, (err) => {
        if (err) {
          ok = false
          if (syncDone) {
            this.failOnStdinBroken(err instanceof Error ? err : new Error(String(err)))
          }
        }
      })
      syncDone = true
      return ok
    } catch {
      return false
    }
  }

  request<T = any>(
    method: string,
    params: unknown,
    timeoutMs?: number,
    signal?: AbortSignal,
    opts?: { readonly inactivityTimeoutMs?: number },
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error(`Cannot call ${method}: agy acp process is closed`))
    }
    if (signal?.aborted) {
      return Promise.reject(
        (signal.reason as Error | undefined) ?? new Error(`ACP request ${method} aborted`),
      )
    }
    const id = this.nextId++
    const inactivityMs =
      opts?.inactivityTimeoutMs && opts.inactivityTimeoutMs > 0
        ? opts.inactivityTimeoutMs
        : undefined
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        const cur = this.pending.get(id)
        if (cur) {
          if (cur.timer) clearTimeout(cur.timer)
          this.pending.delete(id)
          try {
            signal?.removeEventListener("abort", onAbort)
          } catch {}
          reject(
            (signal?.reason as Error | undefined) ??
              new Error(`ACP request ${method} aborted`),
          )
        }
      }
      const entry: PendingRpc = {
        resolve,
        reject,
        method,
        inactivityMs,
        signal,
        onAbort,
      }
      const cleanup = () => {
        if (entry.timer) clearTimeout(entry.timer)
        if (signal && onAbort) {
          try {
            signal.removeEventListener("abort", onAbort)
          } catch {}
        }
      }
      if (inactivityMs) {
        this.armInactivityTimer(id, entry)
      } else if (timeoutMs && timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id)
          try {
            signal?.removeEventListener("abort", onAbort)
          } catch {}
          const err = new Error(`ACP request ${method} timed out after ${timeoutMs}ms`)
          ;(err as any).acpTimeout = true
          reject(err)
        }, timeoutMs)
      }
      this.pending.set(id, entry)
      if (signal) {
        try {
          signal.addEventListener("abort", onAbort, { once: true })
        } catch {}
      }
      const ok = this.write({ jsonrpc: "2.0", id, method, params })
      if (!ok) {
        cleanup()
        this.pending.delete(id)
        if (this.proc.pid === undefined) {
          reject(new AgyNotFoundError(this.binary))
        } else {
          reject(new Error(`Cannot write ${method}: agy acp pipe is closed`))
        }
      }
    })
  }

  notify(method: string, params: unknown): void {
    this.write({ jsonrpc: "2.0", method, params })
  }

  initialize(): Promise<any> {
    const clientCapabilities: Record<string, unknown> = {}
    if (this.options.onElicitationCreate) {
      clientCapabilities.elicitation = { form: {} }
    }
    return this.request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities,
        clientInfo: { name: "acp-bridge", version: PLUGIN_VERSION },
      },
      20_000,
    )
  }

  newSession(params: {
    readonly cwd: string
    readonly mcpServers?: readonly AcpMcpServerHttp[]
  }): Promise<any> {
    const payload: any = {
      cwd: params.cwd,
      mcpServers: params.mcpServers ? [...params.mcpServers] : [],
    }
    return this.request("session/new", payload, 30_000)
  }

  resumeSession(params: {
    readonly sessionId: string
    readonly cwd: string
    readonly mcpServers?: readonly AcpMcpServerHttp[]
  }): Promise<any> {
    const payload: any = {
      sessionId: params.sessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers ? [...params.mcpServers] : [],
    }
    return this.request("session/resume", payload, 30_000)
  }

  forkSession(params: {
    readonly sessionId: string
    readonly cwd: string
    readonly mcpServers?: readonly AcpMcpServerHttp[]
  }): Promise<any> {
    const payload: any = {
      sessionId: params.sessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers ? [...params.mcpServers] : [],
    }
    return this.request("session/fork", payload, 30_000)
  }

  setModel(sessionId: string, modelId: string): Promise<any> {
    return this.request("session/set_model", { sessionId, modelId }, 10_000)
  }

  setMode(sessionId: string, modeId: string): Promise<any> {
    return this.request("session/set_mode", { sessionId, modeId }, 10_000)
  }

  setConfigOption(sessionId: string, configId: string, value: string): Promise<any> {
    return this.request("session/set_config_option", { sessionId, configId, value }, 10_000)
  }

  /**
   * Explicit ACP authentication against the local `agy acp` server.
   * Uses the official `authenticate` method with `{ methodId }`:
   * explicit `ANTIGRAVITY_ACP_AUTH_METHOD` wins, else `GEMINI_API_KEY`
   * selects `gemini-api-key`, else thin consumer default `oauth-personal`.
   * Benign already-authenticated errors resolve `undefined` so cached/env
   * auth keeps working seamlessly. Unknown servers resolve `undefined`.
   */
  async authenticate(params?: AcpAuthenticateParams): Promise<any | undefined> {
    const rawMethod = params?.methodId
    const methodId =
      rawMethod && (KNOWN_AUTH_METHODS as readonly string[]).includes(rawMethod)
        ? rawMethod
        : resolveAcpAuthMethod()
    if (
      methodId === "gemini-api-key" &&
      !process.env.GEMINI_API_KEY?.trim() &&
      !params?.apiKey?.trim()
    ) {
      throw new Error(
        'ACP auth method "gemini-api-key" requires GEMINI_API_KEY to be set (or pass apiKey). Set GEMINI_API_KEY or choose another method via ANTIGRAVITY_ACP_AUTH_METHOD (oauth-personal | oauth-business | gemini-api-key | agent-platform).',
      )
    }
    const payload: any = { methodId }
    if (params?.apiKey) {
      payload._meta = { apiKey: params.apiKey }
    }
    const runAuthRequest = async () => {
      try {
        // `agy acp` boots the full Antigravity language server and worker processes
        // during `authenticate`, which regularly takes 6-12s on cold start or under swap.
        return await this.request("authenticate", payload, 30_000)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (/Method not found|Unsupported client method|-32601/.test(msg)) return undefined
        if (/already (authenticated|logged in|signed in)/i.test(msg)) return undefined
        if (
          (methodId === "oauth-personal" || methodId === "oauth-business") &&
          /ACP request authenticate timed out/i.test(msg)
        ) {
          throw new Error(
            `${msg} (${methodId}). If OpenCode is running on a remote or headless machine without a local browser, sign in once in a terminal on that host via "agy" (or set GEMINI_API_KEY).`,
          )
        }
        throw err
      }
    }
    if (methodId === "oauth-personal" || methodId === "oauth-business") {
      return runSerializedOAuthAuthenticate(runAuthRequest)
    }
    return runAuthRequest()
  }

  prompt(
    sessionId: string,
    prompt: readonly AcpContentBlock[],
    options?: {
      readonly signal?: AbortSignal
      readonly timeoutMs?: number
      readonly inactivityTimeoutMs?: number
    },
  ): Promise<AcpPromptResult> {
    const fixedTimeout = options?.timeoutMs ?? 0
    const inactivityMs =
      fixedTimeout > 0
        ? undefined
        : resolvePromptInactivityTimeoutMs(
            options?.inactivityTimeoutMs ?? this.promptInactivityMs,
          ) || undefined
    return this.request("session/prompt", { sessionId, prompt }, fixedTimeout, options?.signal, {
      inactivityTimeoutMs: inactivityMs,
    }).finally(() => {
      this.clearForegroundToolPause()
    })
  }

  notifyCancel(sessionId: string): void {
    this.notify("session/cancel", { sessionId })
  }

  cancel(sessionId: string): Promise<boolean> {
    const ok = this.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } })
    return Promise.resolve(ok)
  }

  /**
   * Synchronous teardown invoked from Node/Bun `process.on("exit")` so detached
   * `agy acp` and `--worker` children never outlive an abrupt daemon shutdown.
   */
  killOnParentExit(): void {
    liveAcpProcesses.delete(this)
    this.closed = true
    try {
      this.proc.stdin.end()
    } catch {}
    if (this.proc.exitCode === null && this.proc.signalCode === null) {
      this.signalProcess("SIGKILL")
    }
    this.destroyStreams()
  }

  killImmediate(): void {
    this.clearForegroundToolPause()
    if (this.proc.exitCode !== null || this.proc.signalCode !== null) {
      liveAcpProcesses.delete(this)
      this.closed = true
      this.terminating = true
      this.failAllPending(new Error("AcpProcess halted immediately"))
      this.destroyStreams()
      return
    }
    if (!this.closed) {
      this.closed = true
      this.failAllPending(new Error("AcpProcess halted immediately"))
    }
    if (!this.terminating) {
      this.terminating = true
      try {
        this.proc.stdin.end()
      } catch {}
      this.signalProcess("SIGTERM")
    }
    const timer = setTimeout(() => {
      this.signalProcess("SIGKILL")
    }, 500)
    timer.unref?.()
    this.proc.once("exit", () => {
      liveAcpProcesses.delete(this)
      clearTimeout(timer)
      this.destroyStreams()
    })
  }

  closeSession(sessionId: string): Promise<any> {
    return this.request("session/close", { sessionId }, 5_000).catch(() => undefined)
  }

  async dispose(): Promise<void> {
    this.clearForegroundToolPause()
    if (this.proc.exitCode !== null || this.proc.signalCode !== null) {
      liveAcpProcesses.delete(this)
      this.closed = true
      this.terminating = true
      this.failAllPending(new Error("AcpProcess disposed"))
      this.destroyStreams()
      return
    }
    if (!this.closed) {
      this.closed = true
      this.failAllPending(new Error("AcpProcess disposed"))
    }
    if (!this.terminating) {
      this.terminating = true
      try {
        this.proc.stdin.end()
      } catch {}
      this.signalProcess("SIGTERM")
    }
    await new Promise<void>((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        liveAcpProcesses.delete(this)
        clearTimeout(timer)
        this.destroyStreams()
        resolve()
      }
      if (this.proc.exitCode !== null || this.proc.signalCode !== null) {
        done()
        return
      }
      const timer = setTimeout(() => {
        this.signalProcess("SIGKILL")
        done()
      }, 1_500)
      timer.unref?.()
      this.proc.once("exit", done)
      this.proc.once("close", done as (...args: any[]) => void)
    })
    if (this.pendingTreeKill) {
      await Promise.race([
        this.pendingTreeKill,
        new Promise<void>((r) => {
          const t = setTimeout(r, 1_500)
          t.unref?.()
        }),
      ])
    }
  }
}

let oauthAuthenticateQueue: Promise<unknown> = Promise.resolve()

function runSerializedOAuthAuthenticate<T>(fn: () => Promise<T>): Promise<T> {
  const next = oauthAuthenticateQueue.then(fn, fn)
  oauthAuthenticateQueue = next.then(
    () => undefined,
    () => undefined,
  )
  return next
}

export async function discoverAcpModels(
  cwd: string,
  options?: { readonly binaryPath?: string; readonly signal?: AbortSignal },
): Promise<readonly AcpDiscoveredModel[]> {
  if (options?.signal?.aborted) {
    throw new Error("ACP model discovery aborted")
  }
  const proc = new AcpProcess({ cwd, binaryPath: options?.binaryPath })
  const onAbort = () => {
    proc.killImmediate()
  }
  options?.signal?.addEventListener("abort", onAbort, { once: true })
  try {
    await proc.initialize()
    try {
      await proc.authenticate()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (!/already (authenticated|logged in|signed in)/i.test(msg)) throw err
    }
    const sess = await proc.newSession({ cwd, mcpServers: [] })
    const catalog = buildModelCatalog(sess)
    if (sess?.sessionId) {
      await proc.closeSession(String(sess.sessionId))
    }
    return catalog
  } finally {
    options?.signal?.removeEventListener("abort", onAbort)
    await proc.dispose()
  }
}

export function parseAgyUsageOutput(stdout: string, fetchedAt = Date.now()): AcpQuotaUsage {
  const trimmed = stdout.trim()
  if (!trimmed) {
    return {
      ok: false,
      groups: [],
      rawText: "",
      error: "agy usage returned empty output",
      fetchedAt,
    }
  }

  let parsed: any
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    // Plain-text / TSV output fallback
    return parseAgyUsageTsv(trimmed, fetchedAt)
  }

  const rawText = typeof parsed?.response === "string" ? parsed.response.trim() : trimmed
  const rawGroups = Array.isArray(parsed?.command?.data?.groups)
    ? parsed.command.data.groups
    : Array.isArray(parsed?.groups)
      ? parsed.groups
      : null
  if (Array.isArray(rawGroups) && rawGroups.length > 0) {
    const groups: AcpQuotaGroup[] = rawGroups
      .filter((g: any) => g && typeof g.name === "string")
      .map((g: any) => {
        const buckets: AcpQuotaBucket[] = Array.isArray(g.buckets)
          ? g.buckets
              .filter((b: any) => b && typeof b.name === "string")
              .map((b: any, idx: number) => {
                const fracRaw =
                  typeof b.remaining_fraction === "number" && Number.isFinite(b.remaining_fraction)
                    ? Math.max(0, Math.min(1, b.remaining_fraction))
                    : typeof b.remainingFraction === "number" &&
                        Number.isFinite(b.remainingFraction)
                      ? Math.max(0, Math.min(1, b.remainingFraction))
                      : typeof b.remainingPercent === "number" &&
                          Number.isFinite(b.remainingPercent)
                        ? Math.max(0, Math.min(1, b.remainingPercent / 100))
                        : 0
                const resetCandidate =
                  typeof b.reset_time === "string"
                    ? b.reset_time
                    : typeof b.resetTime === "string"
                      ? b.resetTime
                      : ""
                return {
                  id: typeof b.id === "string" && b.id ? b.id : `bucket_${idx}`,
                  name: String(b.name),
                  window: typeof b.window === "string" && b.window ? b.window : String(b.name),
                  remainingFraction: fracRaw,
                  remainingPercent: Math.round(fracRaw * 100),
                  resetTime: resetCandidate.trim() ? resetCandidate.trim() : null,
                  description:
                    typeof b.description === "string" && b.description.trim()
                      ? b.description.trim()
                      : null,
                }
              })
          : []
        return {
          name: String(g.name),
          description:
            typeof g.description === "string" && g.description.trim() ? g.description.trim() : null,
          buckets,
        }
      })
    return {
      ok: true,
      groups,
      rawText,
      error: null,
      fetchedAt,
    }
  }

  if (typeof parsed?.response === "string" && parsed.response.trim()) {
    return parseAgyUsageTsv(parsed.response.trim(), fetchedAt)
  }

  return {
    ok: false,
    groups: [],
    rawText,
    error: typeof parsed?.error === "string" ? parsed.error : "Unrecognized agy usage JSON payload",
    fetchedAt,
  }
}

function parseAgyUsageTsv(tsvText: string, fetchedAt: number): AcpQuotaUsage {
  const byGroup = new Map<string, AcpQuotaBucket[]>()
  for (const line of tsvText.split(/\r?\n/)) {
    const parts = line.split("\t")
    if (parts.length < 3) continue
    const groupName = parts[0]!.trim()
    const bucketName = parts[1]!.trim()
    const pctMatch = /(\d+(?:\.\d+)?)%/.exec(parts[2]!.trim())
    if (!groupName || !bucketName || !pctMatch) continue
    const pct = Math.max(0, Math.min(100, Math.round(Number(pctMatch[1]))))
    const resetRaw = (parts[3] ?? "").trim() || null
    const list = byGroup.get(groupName) ?? []
    list.push({
      id: `${groupName}-${bucketName}`.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
      name: bucketName,
      window: /five\s*hour|5h/i.test(bucketName)
        ? "5h"
        : /week/i.test(bucketName)
          ? "weekly"
          : bucketName,
      remainingFraction: pct / 100,
      remainingPercent: pct,
      resetTime: resetRaw,
      description: null,
    })
    byGroup.set(groupName, list)
  }
  const groups: AcpQuotaGroup[] = [...byGroup.entries()].map(([name, buckets]) => ({
    name,
    description: null,
    buckets,
  }))
  return {
    ok: groups.length > 0,
    groups,
    rawText: tsvText,
    error: groups.length > 0 ? null : "Could not parse quota buckets from agy usage output",
    fetchedAt,
  }
}

export async function queryAgyQuotaUsage(options?: {
  readonly binaryPath?: string
  readonly timeoutMs?: number
}): Promise<AcpQuotaUsage> {
  const fetchedAt = Date.now()
  const binary = options?.binaryPath ?? resolveAgyBinary()
  const timeoutMs = options?.timeoutMs ?? 15_000

  const runUsageOnce = (
    args: readonly string[],
  ): Promise<{ readonly err: Error | null; readonly stdout: string; readonly stderr: string }> =>
    new Promise((resolve) => {
      try {
        const inv = buildWindowsSpawnInvocation(binary, args)
        execFile(
          inv.command,
          inv.args,
          {
            timeout: timeoutMs,
            windowsHide: true,
            env: buildAgySpawnEnv(),
            ...(inv.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
          },
          (err, stdout, stderr) => {
            resolve({
              err: err instanceof Error ? err : err ? new Error(String(err)) : null,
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

  const first = await runUsageOnce(["usage", "--json"])
  if (first.stdout.trim().length > 0) {
    const parsed = parseAgyUsageOutput(first.stdout, fetchedAt)
    if (parsed.ok) return parsed
  }

  // Older agy CLI releases (e.g. 1.5.x) may not support `--json`; fall back to
  // plain `agy usage` TSV unless the binary itself is missing (`ENOENT`).
  const firstErrno = (first.err as NodeJS.ErrnoException | null)?.code
  if (firstErrno !== "ENOENT") {
    const second = await runUsageOnce(["usage"])
    if (second.stdout.trim().length > 0) {
      const parsed = parseAgyUsageOutput(second.stdout, fetchedAt)
      if (parsed.ok) return parsed
    }
    const detail =
      second.stderr.trim() ||
      first.stderr.trim() ||
      (second.err?.message ?? first.err?.message) ||
      "agy usage failed"
    return {
      ok: false,
      groups: [],
      rawText: (second.stdout || first.stdout).trim(),
      error: detail,
      fetchedAt,
    }
  }

  const detail = first.stderr.trim() || first.err?.message || "agy usage failed"
  return {
    ok: false,
    groups: [],
    rawText: first.stdout.trim(),
    error: detail,
    fetchedAt,
  }
}

export interface AgyVersionProbe {
  readonly ok: boolean
  readonly binaryPath: string
  readonly version: string | null
  readonly error: string | null
}

export function parseAgyVersionOutput(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const semver = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(trimmed)
  if (semver?.[1]) return semver[1]
  const firstLine = trimmed.split(/\r?\n/)[0]?.trim() ?? ""
  return firstLine ? firstLine.slice(0, 64) : null
}

export async function queryAgyVersion(options?: {
  readonly binaryPath?: string
  readonly timeoutMs?: number
}): Promise<AgyVersionProbe> {
  const binaryPath = options?.binaryPath ?? resolveAgyBinary()
  const inv = buildWindowsSpawnInvocation(binaryPath, ["--version"])
  return new Promise<AgyVersionProbe>((resolve) => {
    try {
      execFile(
        inv.command,
        inv.args,
        {
          timeout: options?.timeoutMs ?? 8_000,
          windowsHide: true,
          env: buildAgySpawnEnv(),
          ...(inv.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        },
        (err, stdout, stderr) => {
          const parsed = parseAgyVersionOutput(`${stdout ?? ""}\n${stderr ?? ""}`)
          if (!err && parsed) {
            resolve({
              ok: true,
              binaryPath,
              version: parsed,
              error: null,
            })
            return
          }
          const errno = (err as NodeJS.ErrnoException | null)?.code
          const detail =
            errno === "ENOENT"
              ? `Antigravity CLI binary "${binaryPath}" was not found on PATH`
              : (stderr && stderr.trim()) ||
                (err instanceof Error ? err.message : err ? String(err) : "agy --version returned empty output")
          resolve({
            ok: false,
            binaryPath,
            version: parsed,
            error: detail,
          })
        },
      )
    } catch (err) {
      resolve({
        ok: false,
        binaryPath,
        version: null,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  })
}
