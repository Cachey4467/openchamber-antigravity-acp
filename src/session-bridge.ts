import { execFile } from "node:child_process"
import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3FinishReason,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  LanguageModelV3Usage,
} from "@ai-sdk/provider"
import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import {
  AcpInactivityTimeoutError,
  AcpProcess,
  AgyNotFoundError,
  FALLBACK_MODELS,
  buildModelCatalog,
  buildWindowsSpawnInvocation,
  discoverAcpModels,
  queryAgyQuotaUsage,
  queryAgyVersion,
  resolveAcpAuthMethod,
  resolveAcpModelTarget,
  resolveAgyBinary,
  resolvePromptInactivityTimeoutMs,
  type AcpContentBlock,
  type AcpDiscoveredModel,
  type AcpElicitationCreateParams,
  type AcpElicitationOutcome,
  type AcpPermissionOutcome,
  type AcpPermissionRequestParams,
  type AcpProcessOptions,
  type AcpPromptResult,
  type AcpSessionUpdate,
  type AgyVersionProbe,
} from "./acp-client.js"
import {
  ACP_PROVIDER_ID,
  API_ERROR_ABORT_PATTERN,
  buildAuxiliaryPromptBlocks,
  buildTextOnlyHandoffPromptBlocks,
  buildThinAcpPromptBlocks,
  computePromptPrefixFingerprint,
  extractStreamedApiErrorBanner,
  extractToolResultsFromPrompt,
  extractUserBlocksAfterToolResults,
  hasCompactionMarker,
  hasUnseenNonAcpAssistantHistory,
  isLocalStatusMessage,
  isSyntheticRestartAfterError,
  type SafeContextResource,
} from "./history-sanitizer.js"
import {
  McpRelayServer,
  type McpCallToolResult,
  type McpReadResourceResult,
  type McpResourceDescriptor,
  type McpToolDescriptor,
} from "./mcp-relay.js"
import {
  DynamicTitleTranslator,
  clearAutoDerivedTitle,
  composeSessionTitle,
  extractPrimaryTitleBody,
  isReplaceableSessionTitle,
  type DynamicTitleTranslatorOptions,
} from "./title-translator.js"
import {
  SUDO_SECRET_ENV,
  parseSudoSecretCommand,
  type ParsedSudoSecretCommand,
} from "./sudo-secret.js"
import type { AcpDiagnosticCheck, AcpDiagnosticsReport, AcpQuotaUsage } from "./rpc.js"
import { PLUGIN_VERSION } from "./version.js"

export type AcpMode = "auto" | "accept-edits" | "default" | "plan"

class PluginDisposedError extends Error {
  constructor() {
    super("Antigravity ACP plugin instance was disposed")
    this.name = "PluginDisposedError"
  }
}

/**
 * Thrown when an in-flight `ensureAcpSession` start is invalidated by a
 * concurrent `setCodeMode()` / `resetSession()` (mode flip or generation bump).
 * The stale proc is disposed without being installed; the caller retries once
 * with the current mode.
 */
class StaleAcpStartError extends Error {
  constructor() {
    super("ACP session start superseded by a mode change; retrying")
    this.name = "StaleAcpStartError"
  }
}

const NATIVE_SHADOWED_TOOLS = new Set([
  "read",
  "write",
  "edit",
  "multiedit",
  "apply_patch",
  "bash",
  "shell",
  "grep",
  "glob",
  "ls",
  "list",
])

/**
 * Antigravity CLI v1.5+ registers lazy MCP tools behind these native wrapper
 * tools instead of eager `mcp_oc_*` names.
 */
const LAZY_MCP_WRAPPER_TOOLS = new Set([
  "call_mcp_tool",
  "list_resources",
  "read_resource",
])

export function extractMcpWrapperServerName(rawInput: unknown): string | undefined {
  let obj: any = rawInput
  if (typeof obj === "string") {
    try {
      obj = JSON.parse(obj)
    } catch {
      return undefined
    }
  }
  if (!obj || typeof obj !== "object") return undefined
  const candidate = obj.ServerName ?? obj.serverName ?? obj.server
  return typeof candidate === "string" && candidate.trim() ? candidate.trim() : undefined
}

/**
 * Detects whether an ACP tool call targets our in-process `"oc"` MCP relay
 * (either eager `mcp_oc_*` / `mcp__oc__*` or `agy` v1.5+ lazy wrappers
 * `call_mcp_tool` / `list_resources` / `read_resource` with `ServerName: "oc"`).
 */
export function isRelayedOcToolCall(name: string, rawInput: unknown): boolean {
  const trimmed = name.trim()
  if (trimmed.startsWith("mcp_oc_") || trimmed.startsWith("mcp__oc__")) return true
  const base = trimmed.startsWith("acp_") ? trimmed.slice(4) : trimmed
  if (LAZY_MCP_WRAPPER_TOOLS.has(base)) {
    return extractMcpWrapperServerName(rawInput) === "oc"
  }
  return false
}

export function mapAgyToolToOpenCodePermissionAction(toolName: string, kind?: string): string {
  const normalizedName = toolName.trim().toLowerCase().replace(/^acp_/, "")
  const normalizedKind = (kind ?? "").trim().toLowerCase()

  if (
    normalizedName === "read_file" ||
    normalizedName === "view_file" ||
    normalizedName === "view_file_outline" ||
    normalizedName === "view_code_item" ||
    normalizedName === "list_dir" ||
    normalizedName === "read" ||
    normalizedKind === "read"
  ) {
    return "read"
  }
  if (normalizedName === "grep_search" || normalizedName === "grep") {
    return "grep"
  }
  if (normalizedName === "find_by_name" || normalizedName === "glob") {
    return "glob"
  }
  if (normalizedKind === "search") {
    return "grep"
  }
  if (
    normalizedName === "edit_file" ||
    normalizedName === "write_file" ||
    normalizedName === "write_to_file" ||
    normalizedName === "replace_file_content" ||
    normalizedName === "multi_replace_file_content" ||
    normalizedName === "apply_patch" ||
    normalizedName === "edit" ||
    normalizedName === "write" ||
    normalizedKind === "edit" ||
    normalizedKind === "write" ||
    normalizedKind === "delete" ||
    normalizedKind === "move"
  ) {
    return "edit"
  }
  if (
    normalizedName === "run_command" ||
    normalizedName === "execute_command" ||
    normalizedName === "send_command_input" ||
    normalizedName === "command_status" ||
    normalizedName === "shell" ||
    normalizedName === "bash" ||
    normalizedKind === "execute"
  ) {
    return "shell"
  }
  if (
    normalizedName === "read_url_content" ||
    normalizedName === "fetch_url" ||
    normalizedName === "webfetch" ||
    normalizedKind === "fetch"
  ) {
    return "webfetch"
  }
  if (normalizedName === "search_web" || normalizedName === "websearch") {
    return "websearch"
  }
  return `antigravity.${normalizedKind || normalizedName || "unknown"}`
}

export function extractPermissionResources(
  toolCall: AcpPermissionRequestParams["toolCall"],
  fallbackTitle: string,
): string[] {
  const resources: string[] = []
  if (Array.isArray(toolCall?.locations)) {
    for (const loc of toolCall.locations) {
      if (loc?.path) resources.push(loc.path)
    }
  }
  if (resources.length === 0 && toolCall?.rawInput !== undefined) {
    let obj: any = toolCall.rawInput
    if (typeof obj === "string") {
      try {
        obj = JSON.parse(obj)
      } catch {
        obj = undefined
      }
    }
    if (obj && typeof obj === "object") {
      const candidateKeys = [
        "CommandLine",
        "command",
        "cmd",
        "TargetFile",
        "Path",
        "AbsolutePath",
        "DirectoryPath",
        "SearchPath",
        "filePath",
        "path",
        "Url",
        "url",
        "Query",
        "query",
      ] as const
      for (const key of candidateKeys) {
        const val = obj[key]
        if (typeof val === "string" && val.trim()) {
          resources.push(val.trim())
          break
        }
      }
    }
  }
  if (resources.length === 0) resources.push(fallbackTitle)
  return resources
}

export function hasRestrictiveSessionPermissions(rules: readonly any[] | undefined): boolean {
  if (!Array.isArray(rules) || rules.length === 0) return false
  return rules.some((rule) => rule && (rule.effect === "deny" || rule.effect === "ask"))
}

export function isReadOnlyAgent(agent: string | undefined): boolean {
  const normalized = (agent ?? "").trim().toLowerCase()
  return normalized === "plan" || normalized === "explore"
}

const MAX_PROMOTED_MESSAGE_IDS = 200

export interface SessionContextSnapshot {
  readonly systemText: string
  readonly agent: string
  readonly toolSignature: string
  readonly resourceSignature: string
  readonly tools: Record<string, { readonly description: string; readonly input: any }>
  readonly mcpSafeToOriginal: Map<string, string>
  readonly mcpDescriptors: McpToolDescriptor[]
  readonly resources: readonly SafeContextResource[]
  readonly resourcesByUri: ReadonlyMap<string, SafeContextResource>
}

export interface SessionPublicState {
  readonly sessionID: string
  readonly mode: AcpMode
  readonly codeModeEnabled: boolean
  readonly starting: boolean
  readonly acpSessionId: string | null
  readonly connected: boolean
  readonly busy: boolean
  readonly modelCount: number
  readonly relayedToolCount: number
  readonly lastError: string | null
  readonly cooldownUntil: number | null
}

interface PendingMcpCall {
  readonly toolCallId: string
  readonly mcpName: string
  readonly openCodeToolName: string
  readonly args: unknown
  emittedToOpenCode: boolean
  resolved: boolean
  readonly resolve: (res: McpCallToolResult) => void
  abortCleanup?: () => void
}

interface DeferredAskQuestion {
  readonly displayName: string
  status: string
  readonly rawInput: unknown
}

interface DeferredSudoCommand {
  readonly displayName: string
  status: string
  rawInput: unknown
}

interface DeferredMcpWrapper {
  readonly name: string
  readonly displayName: string
  status: string
  rawInput: unknown
}

interface PendingInboxEntry {
  readonly id: string
  readonly type: string
  delivery: "steer" | "queue"
}

interface ParsedElicitationChoice {
  readonly value: string
  readonly label: string
}

interface ParsedElicitationQuestion {
  readonly key: string
  readonly otherKey?: string
  readonly multiple: boolean
  readonly question: string
  readonly choices: readonly ParsedElicitationChoice[]
  readonly prompt: {
    readonly header: string
    readonly question: string
    readonly options: ReadonlyArray<{ readonly label: string; readonly description: string }>
    readonly multiple?: boolean
  }
}

interface ActiveTurn {
  controller?: ReadableStreamDefaultController<LanguageModelV3StreamPart>
  controllerCleanup?: () => void
  readonly bufferedParts: LanguageModelV3StreamPart[]
  openTextId?: string
  openReasoningId?: string
  partSeq: number
  readonly activeNativeTools: Map<string, string>
  readonly backgroundNativeTools?: Map<string, string>
  readonly deferredAskQuestions?: Map<string, DeferredAskQuestion>
  readonly deferredSudoCommands?: Map<string, DeferredSudoCommand>
  readonly deferredMcpWrappers?: Map<string, DeferredMcpWrapper>
  readonly sudoSecretCallIds?: Set<string>
  readonly pendingSudoFollowUpBlocks?: AcpContentBlock[]
  readonly queuedSudoPromotedBlocks?: AcpContentBlock[]
  readonly toolSuccessAnswers?: Map<string, readonly (readonly string[])[]>
  readonly relayedUpdateIds: Set<string>
  readonly pendingMcpCalls: Map<string, PendingMcpCall>
  readonly dispatchedCallIds: Set<string>
  readonly inFlightPrompts?: Set<Promise<AcpPromptResult>>
  activePermissions?: number
  activeSudoRedirects?: number
  cancellingForSudoFollowUp?: boolean
  suppressUpdatesForSudoCancel?: boolean
  pendingSteerYield?: boolean
  yieldingForSteer?: boolean
  flushTimer?: ReturnType<typeof setTimeout>
  promptSettled: boolean
  recoveredFromLock?: boolean
  abortedOnApiError?: boolean
  interrupted?: boolean
  promptResult?: AcpPromptResult
  promptError?: Error
}

interface BridgeSession {
  readonly sessionID: string
  cwd: string
  mode: AcpMode
  userPinnedMode?: boolean
  selectedAgent?: string
  sessionPermissions?: readonly any[]
  forkParentSessionID?: string
  codeModeEnabled: boolean
  acpSessionId?: string
  proc?: AcpProcess
  procCwd?: string
  lastModelId?: string
  lastModeApplied?: AcpMode
  lastError: string | null
  lastTitleSent?: string
  contextSnapshot?: SessionContextSnapshot
  activeTurn?: ActiveTurn
  pendingInboxItems?: Map<string, PendingInboxEntry>
  promotedMessageIds?: Set<string>
  startLock?: Promise<void>
  /** Bumped by resetSession to invalidate in-flight ensureAcpSession starts. */
  startGeneration: number
  /**
   * Settles when the latest resetSession cleanup (including runStorageRemove)
   * finishes. Joiners and stale-start retries await it before reading storage
   * or spawning, so a replacement session never resumes a half-torn-down id.
   */
  resetLock?: Promise<void>
  /**
   * Set when a fresh `agy acp` session is installed while the OpenCode thread
   * already has prior turns (e.g. resume failed during a background warm).
   * Consumed by the next real turn, which restores context via text handoff.
   */
  pendingFreshHandoff?: boolean
  /**
   * Settles when the latest `proc.prompt()` so a follow-up turn can wait for a
   * cancelled prompt to settle server-side before sending a new prompt on
   * the same live proc. Never rejects; cleared on settle.
   */
  settlingPrompt?: Promise<void>
  /** Foreground reservations held by live doStream turns (excluded from idle LRU). */
  foregroundCount?: number
  isSubagent?: boolean
  procUsedForTurn?: boolean
  idleTimer?: ReturnType<typeof setTimeout>
  lastContextUsed?: number
  /**
   * Signature of the MCP tool set actually served to `acpSessionId` at
   * session/new time (`agy acp` fetches `tools/list` once and caches it).
   * Compared against the live snapshot in `ensureAcpSession` so a warmed
   * empty-list session (or a mid-session tool change) forces a fresh ACP
   * session instead of reusing a stale 0-tool id.
   */
  acpToolsSignature?: string
  titleSeq?: number
  selfUpdatingTitles?: Map<string, number>
  inFlightSelfRenames?: number
  lastSubtitle?: string
  persistedRawTitle?: string
  titleStateLoaded?: boolean
  revertStaged?: boolean
  pendingRevertSync?: boolean
  pendingCompactionReset?: boolean
  lastSeenAcpAssistantCount?: number
  revertCheckpoints?: RevertCheckpoint[]
  checkpointsLoaded?: boolean
}

export interface RevertCheckpoint {
  readonly fingerprint: string
  readonly acpSessionId: string
  readonly createdAt: number
}

interface WarmSpare {
  proc: AcpProcess
  cwd: string
  holder: { owner?: BridgeSession }
}

const STORAGE_KEY_PREFIX = "antigravity-acp:session:"
const CHECKPOINTS_STORAGE_KEY_PREFIX = "antigravity-acp:checkpoints:"
const TITLE_SUBTITLE_STORAGE_KEY_PREFIX = "antigravity-acp:title-subtitle:"
const TITLE_STATE_STORAGE_KEY_PREFIX = "antigravity-acp:title-state:"
const COOLDOWN_STORAGE_KEY = "antigravity-acp:cooldown"
const MODEL_CATALOG_STORAGE_KEY = "antigravity-acp:model-catalog:v1"
const MODEL_CATALOG_TTL_MS = 6 * 60 * 60 * 1000
export const MAX_REVERT_CHECKPOINTS = 6

/**
 * Upper bound on idle pre-warmed sessions. Clicking across many sessions must
 * not accumulate unbounded `agy acp` children; the LRU victim is torn down via
 * soft proc eviction (never a session with an active turn or an in-flight start).
 */
const MAX_IDLE_WARMED_SESSIONS = 2
export const MAX_IDLE_SESSIONS = 4
export const DEFAULT_MAIN_IDLE_TTL_MS = 30 * 60 * 1000
export const DEFAULT_SUBAGENT_IDLE_TTL_MS = 5 * 60 * 1000
export const DEFAULT_WARMED_IDLE_TTL_MS = 5 * 60 * 1000
export const DEFAULT_WARM_SPARE_TTL_MS = 2 * 60 * 1000
export const ACP_DEFAULT_CONTEXT_LIMIT = 1_048_576
const MIN_VALID_CONTEXT_LIMIT = 32_768

export function parseContextLimit(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= MIN_VALID_CONTEXT_LIMIT) {
    return Math.trunc(raw)
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim()
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed)
      if (Number.isFinite(parsed) && parsed >= MIN_VALID_CONTEXT_LIMIT) {
        return Math.trunc(parsed)
      }
    }
  }
  return undefined
}

function parseOptionalTimeoutOption(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw <= 0 ? 0 : Math.trunc(raw)
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim()
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed)
      if (Number.isFinite(parsed)) return parsed <= 0 ? 0 : Math.trunc(parsed)
    }
  }
  return undefined
}

export function isRecoverableConversationLockError(message: string): boolean {
  if (!message || API_ERROR_ABORT_PATTERN.test(message)) return false
  if (/\b(?:aborted|cancelled|canceled|timed out)\b/i.test(message)) return false
  return (
    /\bconversation\b[^\n]*(?:\blocked\b|\balready in use\b|\bin use\b|\banother process\b|\bnot found\b|\bdoes not exist\b)/i.test(
      message,
    ) ||
    /\bsession\b[^\n]*(?:\blocked\b|\balready in use\b|\bin use\b|\banother process\b|\bnot found\b|\bdoes not exist\b)/i.test(
      message,
    ) ||
    /\bdatabase is locked\b|\bSQLITE_BUSY\b|\block file\b[^\n]*(?:\bexists\b|\bin use\b)/i.test(
      message,
    )
  )
}

export type QuotaBucket = "claude-gpt" | "gemini" | "other"

type CooldownBucket = QuotaBucket | "global"

const COOLDOWN_BUCKETS: readonly CooldownBucket[] = ["global", "claude-gpt", "gemini", "other"]

/**
 * Upper bound for waiting on a previously cancelled ACP prompt to settle
 * server-side before a follow-up turn sends a new prompt on the same live
 * proc. If it hangs, the proc is torn down so the replacement starts clean.
 */
const SETTLING_PROMPT_TIMEOUT_MS = 2000

/**
 * Maps a model ID to its upstream quota pool. Claude & GPT models share one
 * pool, Gemini & Orchestrator models share another, everything else is "other".
 */
export function quotaBucketForModel(modelID: string): QuotaBucket {
  const id = (modelID ?? "").toLowerCase()
  if (id.includes("claude") || id.includes("gpt")) return "claude-gpt"
  if (id.includes("gemini") || id.includes("orchestrator")) return "gemini"
  return "other"
}

/**
 * Fatal/auth-level errors trip the "global" cooldown (all models blocked).
 * Everything else reaching the breaker is pool quota exhaustion.
 */
function isGlobalBreakerError(message: string): boolean {
  return /\(code 403\)|PERMISSION_DENIED/i.test(message)
}

let sharedCatalog: readonly AcpDiscoveredModel[] | undefined
let sharedCatalogSource: "live" | "cache" | undefined
let sharedCatalogUpdatedAt = 0
let sharedDiscoveryPromise: Promise<readonly AcpDiscoveredModel[]> | undefined

export function resetSharedCatalogForTests(): void {
  sharedCatalog = undefined
  sharedCatalogSource = undefined
  sharedCatalogUpdatedAt = 0
  sharedDiscoveryPromise = undefined
}

function isValidCatalog(raw: unknown): raw is readonly AcpDiscoveredModel[] {
  if (!Array.isArray(raw) || raw.length === 0) return false
  return raw.every(
    (item) =>
      item &&
      typeof item === "object" &&
      typeof (item as any).id === "string" &&
      typeof (item as any).name === "string" &&
      typeof (item as any).defaultAcpModelId === "string" &&
      Array.isArray((item as any).variants),
  )
}

function normalizeCatalog(models: readonly AcpDiscoveredModel[]): readonly AcpDiscoveredModel[] {
  return models.map((m) => ({
    ...m,
    family: m.family || m.id,
  }))
}

function catalogSignature(models: readonly AcpDiscoveredModel[]): string {
  return JSON.stringify(models.map((m) => [m.id, m.name, m.family, m.defaultAcpModelId, m.variants]))
}

export function parseDefaultAcpMode(raw: unknown): AcpMode | undefined {
  if (typeof raw !== "string") return undefined
  const norm = raw.trim().toLowerCase()
  if (norm === "auto") return "auto"
  if (norm === "accept-edits" || norm === "accept_edits") return "accept-edits"
  if (norm === "default" || norm === "ask") return "default"
  if (norm === "plan") return "plan"
  return undefined
}

export function parseDefaultCodeMode(rawBool: unknown, rawBridge?: unknown): boolean | undefined {
  if (typeof rawBool === "boolean") return rawBool
  if (typeof rawBool === "string") {
    const norm = rawBool.trim().toLowerCase()
    if (norm === "true" || norm === "1" || norm === "on" || norm === "yes") return true
    if (norm === "false" || norm === "0" || norm === "off" || norm === "no") return false
  }
  if (typeof rawBridge === "string") {
    const norm = rawBridge.trim().toLowerCase()
    if (norm === "pure" || norm === "pure-acp" || norm === "pure_acp") return false
    if (norm === "codemode" || norm === "code-mode" || norm === "code_mode") return true
  }
  return undefined
}

function buildUsage(
  raw?: AcpPromptResult["usage"],
  activeContextUsed?: number,
): LanguageModelV3Usage {
  const r = raw as (NonNullable<AcpPromptResult["usage"]> & Record<string, unknown>) | undefined
  const asNum = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) ? v : undefined
  const rawInput = asNum(r?.inputTokens) ?? asNum(r?.input_tokens)
  const rawOutput = asNum(r?.outputTokens) ?? asNum(r?.output_tokens)
  const rawTotal = asNum(r?.totalTokens) ?? asNum(r?.total_tokens)
  const rawCacheRead = asNum(r?.cachedReadTokens) ?? asNum(r?.cached_read_tokens)
  const rawCacheWrite = asNum(r?.cachedWriteTokens) ?? asNum(r?.cached_write_tokens)
  const reasoning = asNum(r?.thoughtTokens) ?? asNum(r?.thought_tokens)
  const derivedInputFromTotal =
    rawTotal !== undefined && rawOutput !== undefined
      ? Math.max(0, rawTotal - rawOutput)
      : undefined
  const cacheSum = (rawCacheRead ?? 0) + (rawCacheWrite ?? 0)
  // Normalize providers (such as Claude/Anthropic) that report `inputTokens`
  // as uncached tail tokens excluding `cachedReadTokens` + `cachedWriteTokens`,
  // while leaving inclusive providers (where `inputTokens >= cacheSum` and
  // `totalTokens === inputTokens + outputTokens`) untouched.
  const isExclusiveUncachedInput =
    rawInput !== undefined &&
    cacheSum > 0 &&
    (rawInput < cacheSum ||
      (rawTotal !== undefined && rawTotal >= rawInput + cacheSum + (rawOutput ?? 0)))
  const normalizedRawInput =
    rawInput !== undefined
      ? isExclusiveUncachedInput
        ? rawInput + cacheSum
        : rawInput
      : undefined
  const promptInput = normalizedRawInput ?? derivedInputFromTotal
  const activeContext =
    typeof activeContextUsed === "number" &&
    Number.isFinite(activeContextUsed) &&
    activeContextUsed > 0
      ? activeContextUsed
      : undefined
  // ACP `session/prompt` reports cumulative input tokens across all internal
  // agentic tool-calling steps in a turn, whereas `usage_update.used` reports
  // the active context window occupancy. Take the smaller when both are
  // present: on multi-step turns `activeContext` caps the cumulative sum to
  // actual context occupancy (preventing false auto-compaction), while on
  // single-step turns where `used` may include output (`input + output`),
  // `promptInput` avoids double-counting output tokens.
  const inputTotal =
    activeContext !== undefined && promptInput !== undefined
      ? Math.min(activeContext, promptInput)
      : (activeContext ?? promptInput)
  const cacheRead =
    rawCacheRead !== undefined && inputTotal !== undefined
      ? Math.min(rawCacheRead, inputTotal)
      : rawCacheRead
  const cacheWrite =
    rawCacheWrite !== undefined && inputTotal !== undefined
      ? Math.min(rawCacheWrite, Math.max(0, inputTotal - (cacheRead ?? 0)))
      : rawCacheWrite
  const outputTotal = rawOutput
  const noCache =
    inputTotal !== undefined
      ? Math.max(0, inputTotal - (cacheRead ?? 0) - (cacheWrite ?? 0))
      : undefined
  const text =
    outputTotal !== undefined ? Math.max(0, outputTotal - (reasoning ?? 0)) : undefined
  return {
    inputTokens: {
      total: inputTotal,
      noCache,
      cacheRead,
      cacheWrite,
    },
    outputTokens: {
      total: outputTotal,
      text,
      reasoning,
    },
  }
}

function sanitizeMcpToolName(name: string, used: Set<string>): string {
  let base = name.replace(/[^a-zA-Z0-9_-]/g, "_")
  if (!base) base = "tool"
  let candidate = base
  let n = 2
  while (used.has(candidate)) {
    candidate = `${base}_${n++}`
  }
  used.add(candidate)
  return candidate
}

function enrichMcpToolDescription(toolName: string, rawDescription: string): string {
  const base = rawDescription.trim() || `OpenCode tool: ${toolName}`
  if (toolName === "subagent") {
    return `${base}\n\nOpenCode agents include "explore" (read-only search/review), "general", "build", and "plan". Optional \`model\` uses "<provider>/<modelID>" (run \`opencode models\` only if you need to look up an exact model ID).`
  }
  if (toolName === "execute") {
    return `${base}\n\nOpenCode Code Mode JavaScript runtime: call \`await tools.<namespace>.<tool>(...)\` or \`await search({ query })\` to inspect hidden MCP and workspace tool namespaces.`
  }
  return base
}

function buildDescriptors(
  tools: Record<string, { readonly description: string; readonly input: any }>,
  includeNativeShadowed: boolean,
): { mcpDescriptors: McpToolDescriptor[]; mcpSafeToOriginal: Map<string, string> } {
  const used = new Set<string>()
  const mcpSafeToOriginal = new Map<string, string>()
  const mcpDescriptors: McpToolDescriptor[] = []

  for (const [toolName, info] of Object.entries(tools)) {
    if (toolName === ACP_PROVIDER_ID) continue
    if (!includeNativeShadowed && NATIVE_SHADOWED_TOOLS.has(toolName)) continue
    const safeName = sanitizeMcpToolName(toolName, used)
    mcpSafeToOriginal.set(safeName, toolName)
    mcpDescriptors.push({
      name: safeName,
      description: enrichMcpToolDescription(toolName, info.description || ""),
      inputSchema: info.input,
    })
  }
  return { mcpDescriptors, mcpSafeToOriginal }
}

/**
 * Signature of the MCP tool set that `agy acp` actually sees for a session
 * (`tools/list` is fetched once at session/new and cached per acpSessionId).
 * Pure ACP is a constant; Code Mode fingerprints the live snapshot so a
 * warmed empty-list session or a mid-session tool change is detectable.
 */
function acpToolsSignatureFor(s: BridgeSession): string {
  if (!s.codeModeEnabled) return "pure"
  const snap = s.contextSnapshot
  if (!snap) return "code:__missing__"
  return `code:${snap.toolSignature}`
}

function extractToolContentText(update: AcpSessionUpdate): unknown {
  if (update.rawOutput !== undefined) return update.rawOutput
  if (Array.isArray(update.content)) {
    const texts: string[] = []
    for (const block of update.content as any[]) {
      if (block?.type === "text" && typeof block.text === "string") texts.push(block.text)
      else if (block?.content?.type === "text" && typeof block.content.text === "string") {
        texts.push(block.content.text)
      } else {
        texts.push(JSON.stringify(block))
      }
    }
    if (texts.length > 0) return texts.join("\n")
  }
  return { status: update.status ?? "completed", title: update.title }
}

function isTerminalToolStatus(status: string): boolean {
  return status === "completed" || status === "failed" || status === "error" || status === "cancelled"
}

function buildQuestionHeader(question: string, index: number): string {
  const cleaned = question.replace(/\s+/g, " ").trim()
  if (!cleaned) return `Q${index + 1}`
  return cleaned.length <= 28 ? cleaned : `${cleaned.slice(0, 27)}…`
}

function extractChoicesFromSchemaList(rawList: unknown): ParsedElicitationChoice[] {
  if (!Array.isArray(rawList)) return []
  const choices: ParsedElicitationChoice[] = []
  for (const item of rawList) {
    if (typeof item === "string") {
      choices.push({ value: item, label: item })
    } else if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>
      const val = rec.const !== undefined ? String(rec.const) : undefined
      const label = rec.title !== undefined ? String(rec.title) : val
      if (val !== undefined && label) {
        choices.push({ value: val, label })
      }
    }
  }
  return choices
}

function parseElicitationQuestions(
  params: AcpElicitationCreateParams,
): ParsedElicitationQuestion[] | null {
  if (params.mode && params.mode !== "form") return null
  const props = params.requestedSchema?.properties
  if (!props || typeof props !== "object") return null

  const numbered: Array<{ index: number; key: string; prop: any }> = []
  for (const [key, prop] of Object.entries(props)) {
    const m = /^q(\d+)$/.exec(key)
    if (!m || !prop || typeof prop !== "object") continue
    numbered.push({ index: Number(m[1]), key, prop })
  }
  if (numbered.length === 0) return null
  numbered.sort((a, b) => a.index - b.index)

  const parsed: ParsedElicitationQuestion[] = []
  for (let i = 0; i < numbered.length; i++) {
    const { key, prop } = numbered[i]
    const question = String(prop.title ?? prop.description ?? "").trim()
    const multiple = prop.type === "array"
    const rawChoices = multiple
      ? (prop.items?.anyOf ?? prop.items?.oneOf ?? prop.items?.enum)
      : (prop.oneOf ?? prop.anyOf ?? prop.enum)
    const choices = extractChoicesFromSchemaList(rawChoices)
    if (!question || choices.length === 0) return null

    const otherKey = `${key}_other` in props ? `${key}_other` : undefined
    parsed.push({
      key,
      otherKey,
      multiple,
      question,
      choices,
      prompt: {
        header: buildQuestionHeader(question, i),
        question,
        options: choices.map((c) => ({ label: c.label, description: "" })),
        ...(multiple ? { multiple: true } : {}),
      },
    })
  }
  return parsed
}

function splitMultiSelectAnswerText(
  raw: string,
  choices: readonly ParsedElicitationChoice[],
): string[] {
  const byLongest = [...choices].sort((a, b) => b.label.length - a.label.length)
  const out: string[] = []
  let rest = raw
  while (rest.length > 0) {
    let matched: string | undefined
    for (const c of byLongest) {
      if (rest === c.label || rest.startsWith(`${c.label}, `)) {
        matched = c.label
        break
      }
    }
    if (matched !== undefined) {
      out.push(matched)
      rest = rest.length === matched.length ? "" : rest.slice(matched.length + 2)
      continue
    }
    let splitAt = -1
    let searchFrom = 0
    while (searchFrom < rest.length) {
      const idx = rest.indexOf(", ", searchFrom)
      if (idx === -1) break
      const after = rest.slice(idx + 2)
      if (byLongest.some((c) => after === c.label || after.startsWith(`${c.label}, `))) {
        splitAt = idx
        break
      }
      searchFrom = idx + 2
    }
    if (splitAt === -1) {
      out.push(rest)
      break
    }
    out.push(rest.slice(0, splitAt))
    rest = rest.slice(splitAt + 2)
  }
  return out
}

function parseQuestionToolResultText(
  text: string,
  questions: readonly ParsedElicitationQuestion[],
): string[][] {
  const prefix = "User has answered your questions: "
  const suffix = ". You can now continue with the user's answers in mind."
  let body = text.trim()
  if (body.startsWith(prefix)) body = body.slice(prefix.length)
  if (body.endsWith(suffix)) body = body.slice(0, -suffix.length)

  const results: string[][] = questions.map(() => [])
  let cursor = 0
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i]
    const openMarker = i === 0 ? `"${q.question}"="` : `", "${q.question}"="`
    const startIdx = body.indexOf(openMarker, cursor)
    if (startIdx === -1) return results
    const valueStart = startIdx + openMarker.length

    let valueEnd: number
    if (i < questions.length - 1) {
      const nextMarker = `", "${questions[i + 1].question}"="`
      valueEnd = body.indexOf(nextMarker, valueStart)
      if (valueEnd === -1) return results
      cursor = valueEnd
    } else {
      valueEnd = body.endsWith('"') ? body.length - 1 : body.length
      cursor = body.length
    }

    const raw = body.slice(valueStart, valueEnd)
    if (!raw || raw === "Unanswered") {
      results[i] = []
    } else if (!q.multiple) {
      results[i] = [raw]
    } else {
      results[i] = splitMultiSelectAnswerText(raw, q.choices)
    }
  }
  return results
}

function buildElicitationAnswerContent(
  questions: readonly ParsedElicitationQuestion[],
  answers: readonly (readonly string[])[],
): Record<string, unknown> {
  const content: Record<string, unknown> = {}
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i]
    const rawSelected = answers[i] ?? []
    const matchedValues: string[] = []
    const others: string[] = []

    for (const entry of rawSelected) {
      const trimmed = entry.trim()
      if (!trimmed || trimmed === "Unanswered") continue
      const exact =
        q.choices.find((c) => c.label === entry) ??
        q.choices.find((c) => c.label.trim() === trimmed)
      if (exact) {
        if (!matchedValues.includes(exact.value)) matchedValues.push(exact.value)
      } else {
        others.push(trimmed)
      }
    }

    if (q.multiple) {
      if (matchedValues.length > 0) content[q.key] = matchedValues
      if (others.length > 0 && q.otherKey) content[q.otherKey] = others.join(", ")
    } else {
      if (matchedValues.length > 0) content[q.key] = matchedValues[0]
      if (others.length > 0 && q.otherKey) content[q.otherKey] = others.join(", ")
    }
  }
  return content
}

export class SessionBridgeManager {
  readonly mcpRelay: McpRelayServer
  private sessions = new Map<string, BridgeSession>()
  private catalog: readonly AcpDiscoveredModel[] = FALLBACK_MODELS
  private catalogSource: "live" | "cache" | "fallback" = "fallback"
  private onStateChanged?: (sessionID: string) => void
  private onCatalogChanged?: () => void
  private discoverModelsFn: (cwd: string, signal?: AbortSignal) => Promise<readonly AcpDiscoveredModel[]>
  private discoveryAbort?: AbortController
  private queryUsageFn: () => Promise<AcpQuotaUsage>
  private queryVersionFn: () => Promise<AgyVersionProbe>
  private cachedUsage?: AcpQuotaUsage
  private inFlightUsage?: Promise<AcpQuotaUsage>
  private createProcFn: (options: AcpProcessOptions) => AcpProcess
  private readonly titleTranslator: DynamicTitleTranslator
  private readonly cleanConversationsFn: (ids: readonly string[]) => Promise<void> | void
  private readonly revertCheckpointsEnabled: boolean
  private readonly platform: NodeJS.Platform
  private readonly defaultMode: AcpMode
  private readonly defaultCodeMode: boolean
  private readonly defaultContextLimit: number
  private readonly promptInactivityTimeoutMs: number
  private readonly learnedModelContextLimits = new Map<string, number>()
  private cooldownsByBucket = new Map<CooldownBucket, { until: number; reason: string }>()
  private cooldownLoadPromise?: Promise<void> | null
  private disposed = false
  private activeProcs = new Set<AcpProcess>()
  private intentionallyDisposed = new WeakSet<AcpProcess>()
  private readonly maxIdleSessions: number
  private readonly mainIdleTtlMs: number
  private readonly subagentIdleTtlMs: number
  private readonly warmedIdleTtlMs: number
  private readonly warmSpareTtlMs: number
  private warmSpare?: WarmSpare
  private warmSpareLock?: Promise<void>
  private warmSpareTimer?: ReturnType<typeof setTimeout>
  /**
   * All currently connected idle sessions (warmed or post-turn), in LRU order
   * (oldest first). Bounded by `maxIdleSessions` and per-type idle TTLs.
   */
  private idleSessions: string[] = []
  /**
   * OpenCode session IDs whose proc was installed by a background warm and
   * which have not run a real turn yet (LRU order, oldest first). Bounded by
   * MAX_IDLE_WARMED_SESSIONS so clicking across sessions can't accumulate
   * unbounded idle `agy acp` children.
   */
  private warmedIdleSessions: string[] = []

  constructor(
    private readonly ctx: Plugin.Context,
    private readonly defaultCwd: string,
    onStateChanged?: (sessionID: string) => void,
    options?: {
      readonly onCatalogChanged?: () => void
      readonly discoverModels?: (cwd: string) => Promise<readonly AcpDiscoveredModel[]>
      readonly queryUsage?: () => Promise<AcpQuotaUsage>
      readonly queryVersion?: () => Promise<AgyVersionProbe>
      /** Injectable proc factory for tests; defaults to real `AcpProcess`. */
      readonly createProc?: (options: AcpProcessOptions) => AcpProcess
      readonly titleTranslator?: DynamicTitleTranslator
      readonly titleOptions?: DynamicTitleTranslatorOptions
      readonly cleanConversations?: (ids: readonly string[]) => Promise<void> | void
      readonly revertCheckpointsEnabled?: boolean
      readonly platform?: NodeJS.Platform
      readonly defaultMode?: AcpMode
      readonly defaultCodeMode?: boolean
      readonly maxIdleSessions?: number
      readonly mainIdleTtlMs?: number
      readonly subagentIdleTtlMs?: number
      readonly warmedIdleTtlMs?: number
      readonly warmSpareTtlMs?: number
      readonly contextLimit?: number
      readonly promptInactivityTimeoutMs?: number
    },
  ) {
    this.onStateChanged = onStateChanged
    this.onCatalogChanged = options?.onCatalogChanged
    this.discoverModelsFn =
      options?.discoverModels ?? ((cwd, signal) => discoverAcpModels(cwd, { signal }))
    this.queryUsageFn = options?.queryUsage ?? (() => queryAgyQuotaUsage())
    this.queryVersionFn = options?.queryVersion ?? (() => queryAgyVersion())
    this.createProcFn = options?.createProc ?? ((opts) => new AcpProcess(opts))
    this.titleTranslator = options?.titleTranslator ?? new DynamicTitleTranslator(ctx, options?.titleOptions)
    const pluginOpts = (ctx as any)?.options
    this.platform = options?.platform ?? process.platform
    this.defaultMode =
      options?.defaultMode ??
      parseDefaultAcpMode(pluginOpts?.defaultMode) ??
      parseDefaultAcpMode(process.env.ANTIGRAVITY_ACP_DEFAULT_MODE) ??
      "auto"
    this.defaultCodeMode =
      options?.defaultCodeMode ??
      parseDefaultCodeMode(pluginOpts?.defaultCodeMode ?? pluginOpts?.codeMode, pluginOpts?.defaultBridge) ??
      parseDefaultCodeMode(
        process.env.ANTIGRAVITY_ACP_CODE_MODE,
        process.env.ANTIGRAVITY_ACP_DEFAULT_BRIDGE,
      ) ??
      true
    this.revertCheckpointsEnabled =
      options?.revertCheckpointsEnabled ??
      parseDefaultCodeMode(pluginOpts?.revertCheckpoints) ??
      process.env.ANTIGRAVITY_ACP_REVERT_CHECKPOINTS === "1"
    this.cleanConversationsFn =
      options?.cleanConversations ??
      (options?.createProc
        ? () => {}
        : (ids) => {
            if (ids.length === 0) return
            try {
              const inv = buildWindowsSpawnInvocation(resolveAgyBinary(), [
                "conversations",
                "clean",
                "--yes",
                ...ids,
              ])
              execFile(
                inv.command,
                inv.args,
                {
                  timeout: 15_000,
                  windowsHide: true,
                  ...(inv.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
                },
                () => {},
              )
            } catch {}
          })
    this.maxIdleSessions = options?.maxIdleSessions ?? MAX_IDLE_SESSIONS
    this.mainIdleTtlMs = options?.mainIdleTtlMs ?? DEFAULT_MAIN_IDLE_TTL_MS
    this.subagentIdleTtlMs = options?.subagentIdleTtlMs ?? DEFAULT_SUBAGENT_IDLE_TTL_MS
    this.warmedIdleTtlMs = options?.warmedIdleTtlMs ?? DEFAULT_WARMED_IDLE_TTL_MS
    this.warmSpareTtlMs = options?.warmSpareTtlMs ?? DEFAULT_WARM_SPARE_TTL_MS
    this.defaultContextLimit =
      parseContextLimit(options?.contextLimit) ??
      parseContextLimit(pluginOpts?.contextLimit) ??
      parseContextLimit(process.env.ANTIGRAVITY_ACP_CONTEXT_LIMIT) ??
      ACP_DEFAULT_CONTEXT_LIMIT
    this.promptInactivityTimeoutMs = resolvePromptInactivityTimeoutMs(
      options?.promptInactivityTimeoutMs ??
        parseOptionalTimeoutOption(pluginOpts?.promptInactivityTimeoutMs),
    )
    if (sharedCatalog && sharedCatalog.length > 0) {
      this.catalog = sharedCatalog
      this.catalogSource = sharedCatalogSource ?? "cache"
    }
    this.mcpRelay = new McpRelayServer({
      getTools: (sessionID) => {
        const s = this.sessions.get(sessionID)
        return s?.contextSnapshot?.mcpDescriptors ?? []
      },
      callTool: (sessionID, toolName, args, signal) =>
        this.handleIncomingMcpCall(sessionID, toolName, args, signal),
      getResources: (sessionID): McpResourceDescriptor[] => {
        const s = this.sessions.get(sessionID)
        return (s?.contextSnapshot?.resources ?? []).map((r) => ({
          uri: r.uri,
          name: r.name,
          description: r.description,
          mimeType: r.mimeType,
        }))
      },
      readResource: (sessionID, uri): McpReadResourceResult | undefined => {
        const s = this.sessions.get(sessionID)
        const found = s?.contextSnapshot?.resourcesByUri.get(uri)
        if (!found) return undefined
        return {
          uri: found.uri,
          mimeType: found.mimeType,
          text: found.text,
        }
      },
      getInstructions: (sessionID): string => {
        const s = this.sessions.get(sessionID)
        const tools = s?.contextSnapshot?.tools ?? {}
        const resources = s?.contextSnapshot?.resources ?? []
        const hasOpenChamberTool = Object.keys(tools).some(
          (name) => name === "openchamber" || name.startsWith("openchamber_"),
        )
        const hasOpenChamberResource = resources.some(
          (r) =>
            r.uri.startsWith("oc://session/openchamber/") ||
            (r.uri === "oc://session/codemode" && /\bopenchamber\b/.test(r.text)),
        )
        const isOpenChamberHost = hasOpenChamberTool || hasOpenChamberResource
        const hasOpenChamberSecret =
          this.platform !== "win32" && Object.hasOwn(tools, "openchamber_secret")

        const parts: string[] = [
          isOpenChamberHost
            ? "OpenCode Code Mode, OpenChamber & workspace tool relay."
            : "OpenCode Code Mode & workspace tool relay.",
        ]

        if (isOpenChamberHost) {
          parts.push(
            "Use `execute` for OpenCode Code Mode JS (`await tools.<namespace>.<tool>(...)` and `await search({ query })`), including `tools.openchamber({ action: \"wait.start\", source: \"timer\", args: { minutes } })` for non-blocking session waits (prefer this over blocking native `schedule` in OpenChamber sessions so the session stays idle for user chat).",
            "Use `openchamber_render` or inline `openui-lang` fenced blocks for rich OpenChamber UI output, and `subagent` for OpenCode subagents (`explore`/`explorer`, `general`, `build`, `fixer`, `oracle`, `plan`).",
          )
        } else {
          parts.push(
            "Use `execute` for OpenCode Code Mode JS (`await tools.<namespace>.<tool>(...)` and `await search({ query })`), and `subagent` for OpenCode subagents (`explore`, `general`, `build`, `plan`) when available.",
          )
        }

        if (hasOpenChamberSecret) {
          parts.push(
            `For passwords (including Linux \`sudo\`), API keys, tokens, or secret files, NEVER ask in chat or ask the user to run \`sudo\` manually: call \`openchamber_secret\` via \`call_mcp_tool(ServerName="oc", ToolName="openchamber_secret", ...)\` (check \`action: "secret.list"\` first to reuse saved env names, then \`action: "secret.run"\` with \`parameters: { program, args, reason, inputs }\` using env \`"${SUDO_SECRET_ENV}"\` for Linux \`sudo\`, or \`action: "secret.request"\` for a private temp file). Direct native \`sudo\` commands are also automatically redirected to the OpenChamber secret card.`,
          )
        }
        if (resources.length > 0) {
          const listing = resources.map((r) => `${r.uri} (${r.name})`).join("; ")
          parts.push(
            `Dynamic ${isOpenChamberHost ? "OpenChamber/OpenCode" : "OpenCode"} session context is available via MCP Resources (\`list_resources(ServerName="oc")\` / \`read_resource(ServerName="oc", Uri=...)\`): ${listing}.`,
          )
        } else {
          parts.push(
            `Use \`list_resources(ServerName="oc")\` and \`read_resource(ServerName="oc", Uri=...)\` to inspect dynamic ${isOpenChamberHost ? "OpenChamber/OpenCode" : "OpenCode"} session context when available.`,
          )
        }
        return parts.join(" ")
      },
    })
  }

  async start(): Promise<void> {
    // Lazy: only start the loopback relay when at least one session has
    // Code Mode enabled. Pure ACP opt-out sessions never need it.
    for (const s of this.sessions.values()) {
      if (s.codeModeEnabled) {
        await this.mcpRelay.start()
        return
      }
    }
  }

  getModels(): readonly AcpDiscoveredModel[] {
    return this.catalog
  }

  async getUsage(options?: { readonly force?: boolean }): Promise<AcpQuotaUsage> {
    if (
      !options?.force &&
      this.cachedUsage &&
      this.cachedUsage.ok &&
      Date.now() - this.cachedUsage.fetchedAt < 15_000
    ) {
      return this.cachedUsage
    }
    if (!this.inFlightUsage) {
      this.inFlightUsage = (async () => {
        const res = await this.queryUsageFn()
        if (res.ok) {
          this.cachedUsage = res
        }
        return res
      })().finally(() => {
        this.inFlightUsage = undefined
      })
    }
    return this.inFlightUsage
  }

  async loadCachedModels(): Promise<{ readonly stale: boolean; readonly changed: boolean }> {
    if (sharedCatalog && sharedCatalog.length > 0) {
      const prevSig = catalogSignature(this.catalog)
      this.catalog = sharedCatalog
      this.catalogSource = sharedCatalogSource ?? "cache"
      return {
        stale: Date.now() - sharedCatalogUpdatedAt > MODEL_CATALOG_TTL_MS,
        changed: prevSig !== catalogSignature(sharedCatalog),
      }
    }

    try {
      const raw = (await Effect.runPromise(
        this.ctx.storage.get(MODEL_CATALOG_STORAGE_KEY),
      )) as { readonly updatedAt?: unknown; readonly models?: unknown } | undefined
      if (raw && typeof raw === "object" && isValidCatalog(raw.models)) {
        const normalized = normalizeCatalog(raw.models)
        const updatedAt = typeof raw.updatedAt === "number" ? raw.updatedAt : 0
        const prevSig = catalogSignature(this.catalog)
        sharedCatalog = normalized
        sharedCatalogSource = "cache"
        sharedCatalogUpdatedAt = updatedAt
        this.catalog = normalized
        this.catalogSource = "cache"
        return {
          stale: Date.now() - updatedAt > MODEL_CATALOG_TTL_MS,
          changed: prevSig !== catalogSignature(normalized),
        }
      }
    } catch {}

    return { stale: true, changed: false }
  }

  private async persistCatalog(
    models: readonly AcpDiscoveredModel[],
    updatedAt: number,
  ): Promise<void> {
    try {
      await Effect.runPromise(
        this.ctx.storage.set(MODEL_CATALOG_STORAGE_KEY, {
          version: 1,
          updatedAt,
          models: models as unknown as any,
        }),
      )
    } catch {}
  }

  async refreshModels(options?: {
    readonly force?: boolean
  }): Promise<{ readonly models: readonly AcpDiscoveredModel[]; readonly changed: boolean }> {
    if (
      !options?.force &&
      sharedCatalog &&
      sharedCatalog.length > 0 &&
      Date.now() - sharedCatalogUpdatedAt <= MODEL_CATALOG_TTL_MS
    ) {
      const changed = catalogSignature(this.catalog) !== catalogSignature(sharedCatalog)
      this.catalog = sharedCatalog
      this.catalogSource = sharedCatalogSource ?? "live"
      return { models: this.catalog, changed }
    }

    if (!sharedDiscoveryPromise) {
      const ac = new AbortController()
      this.discoveryAbort = ac
      sharedDiscoveryPromise = (async () => {
        const discovered = await this.discoverModelsFn(this.defaultCwd, ac.signal)
        const normalized = normalizeCatalog(discovered)
        if (normalized.length > 0) {
          const updatedAt = Date.now()
          sharedCatalog = normalized
          sharedCatalogSource = "live"
          sharedCatalogUpdatedAt = updatedAt
          await this.persistCatalog(normalized, updatedAt)
        }
        return normalized
      })().finally(() => {
        if (this.discoveryAbort === ac) this.discoveryAbort = undefined
        sharedDiscoveryPromise = undefined
      })
    }

    const normalized = await sharedDiscoveryPromise
    if (normalized.length === 0) {
      return { models: this.catalog, changed: false }
    }

    const prevSig = catalogSignature(this.catalog)
    this.catalog = normalized
    this.catalogSource = "live"
    const changed = prevSig !== catalogSignature(normalized)
    return { models: normalized, changed }
  }

  async refreshModelsInBackground(): Promise<boolean> {
    try {
      const { changed } = await this.refreshModels({ force: false })
      if (!this.disposed && changed) {
        this.onCatalogChanged?.()
      }
      return changed
    } catch {
      return false
    }
  }

  hasSession(sessionID: string): boolean {
    return this.sessions.has(sessionID)
  }

  /**
   * Loads persisted per-bucket cooldowns once and shares the in-flight read:
   * concurrent callers await the same promise, so nobody proceeds on a
   * half-hydrated map and the storage read happens exactly once.
   */
  private loadPersistedCooldown(): Promise<void> {
    if (!this.cooldownLoadPromise) {
      this.cooldownLoadPromise = (async () => {
        const read = async (key: string): Promise<unknown> => {
          try {
            return await Effect.runPromise(this.ctx.storage.get(key))
          } catch {
            return undefined
          }
        }
        const applyRecord = (bucket: CooldownBucket, val: unknown) => {
          if (val && typeof val === "object") {
            const { until, reason } = val as { readonly until?: unknown; readonly reason?: unknown }
            if (typeof until === "number" && until > Date.now()) {
              const cur = this.cooldownsByBucket.get(bucket)
              if (!cur || until > cur.until) {
                this.cooldownsByBucket.set(bucket, {
                  until,
                  reason: typeof reason === "string" ? reason : "upstream error",
                })
              }
            }
          }
        }
        // Legacy single-key shape (pre-bucket) migrates into the global bucket.
        applyRecord("global", await read(COOLDOWN_STORAGE_KEY))
        for (const bucket of COOLDOWN_BUCKETS) {
          applyRecord(bucket, await read(`${COOLDOWN_STORAGE_KEY}:${bucket}`))
        }
      })()
    }
    return this.cooldownLoadPromise
  }

  private persistCooldownForBucket(bucket: CooldownBucket, until: number, reason: string): void {
    try {
      Effect.runFork(
        this.ctx.storage
          .set(`${COOLDOWN_STORAGE_KEY}:${bucket}`, { until, reason })
          .pipe(Effect.catch(() => Effect.void)),
      )
    } catch {}
  }

  private tripCircuitBreaker(
    reason: string,
    bucket: CooldownBucket = "global",
  ): { until: number; reason: string } {
    const until = Date.now() + 60_000
    const trimmed = reason.trim().slice(0, 180)
    this.cooldownsByBucket.set(bucket, { until, reason: trimmed })
    this.persistCooldownForBucket(bucket, until, trimmed)
    return { until, reason: trimmed }
  }

  /** Effective cooldown for a model: the global breaker wins, else its quota pool. */
  private cooldownForModel(modelID: string): { until: number; reason: string } | undefined {
    const now = Date.now()
    const g = this.cooldownsByBucket.get("global")
    if (g && g.until > now) return g
    const b = this.cooldownsByBucket.get(quotaBucketForModel(modelID))
    if (b && b.until > now) return b
    return undefined
  }

  private activeCooldownForSession(s: BridgeSession | undefined): { until: number; reason: string } | undefined {
    const now = Date.now()
    const g = this.cooldownsByBucket.get("global")
    if (g && g.until > now) return g
    const bucket = s?.lastModelId ? quotaBucketForModel(s.lastModelId) : undefined
    if (bucket) {
      const b = this.cooldownsByBucket.get(bucket)
      if (b && b.until > now) return b
    }
    return undefined
  }

  private getOrCreateSession(sessionID: string): BridgeSession {
    let s = this.sessions.get(sessionID)
    if (!s) {
      s = {
        sessionID,
        cwd: this.defaultCwd,
        mode: this.defaultMode,
        codeModeEnabled: this.defaultCodeMode,
        lastError: null,
        startGeneration: 0,
      }
      this.sessions.set(sessionID, s)
    }
    return s
  }

  updateContextSnapshot(
    sessionID: string,
    input: {
      readonly systemText: string
      readonly agent: string
      readonly tools: Record<string, { readonly description: string; readonly input: any }>
      readonly resources?: readonly SafeContextResource[]
    },
  ): void {
    const s = this.getOrCreateSession(sessionID)
    if (input.agent) {
      s.selectedAgent = input.agent
    }
    const resources = input.resources ?? s.contextSnapshot?.resources ?? []
    const resourceSignature = resources
      .map((r) => `${r.uri}\0${r.name}\0${r.description}\0${r.text}`)
      .join("\0\0")
    // Fingerprint keys AND descriptions AND schemas: a same-keyed tool whose
    // description or input schema changed must rebuild the descriptors.
    const toolSignature = Object.entries(input.tools)
      .map(([name, info]) => {
        let schema: string
        try {
          const stringified = JSON.stringify(info.input ?? null)
          schema = typeof stringified === "string" ? stringified : String(typeof info.input)
        } catch {
          schema = String(typeof info.input)
        }
        return `${name}\0${info.description ?? ""}\0${schema}`
      })
      .sort()
      .join("\0")
    const prev = s.contextSnapshot
    if (
      prev &&
      prev.systemText === input.systemText &&
      prev.agent === input.agent &&
      prev.toolSignature === toolSignature
    ) {
      if (prev.resourceSignature === resourceSignature) {
        return
      }
      const resourcesByUri = new Map<string, SafeContextResource>()
      for (const r of resources) {
        resourcesByUri.set(r.uri, r)
      }
      // Refresh dynamic MCP resources in place without rebuilding tool descriptors
      // or triggering an ACP session refresh.
      s.contextSnapshot = {
        ...prev,
        resourceSignature,
        resources,
        resourcesByUri,
      }
      return
    }
    const resourcesByUri = new Map<string, SafeContextResource>()
    for (const r of resources) {
      resourcesByUri.set(r.uri, r)
    }
    const { mcpDescriptors, mcpSafeToOriginal } = s.codeModeEnabled
      ? buildDescriptors(input.tools, false)
      : { mcpDescriptors: [], mcpSafeToOriginal: new Map<string, string>() }
    s.contextSnapshot = {
      systemText: input.systemText,
      agent: input.agent,
      toolSignature,
      resourceSignature,
      tools: input.tools,
      mcpDescriptors,
      mcpSafeToOriginal,
      resources,
      resourcesByUri,
    }
  }

  private resolveEffectiveMode(s: BridgeSession, explicitAgent?: string): AcpMode {
    const agent = explicitAgent || s.selectedAgent || s.contextSnapshot?.agent || "build"
    const hasRestrictivePerms = hasRestrictiveSessionPermissions(s.sessionPermissions)
    if (hasRestrictivePerms) {
      // Respect OpenCode/OpenChamber restrictive rulesets (e.g. safety/ask mode,
      // readOnly workflows, DREAM_PERMISSIONS) by keeping ACP in `default` (or
      // `plan` when edits are explicitly denied) so native tools route through
      // `session/request_permission` -> `ctx.permission.assert`.
      if (s.mode === "plan" || isReadOnlyAgent(agent)) return "plan"
      const deniesEdit = s.sessionPermissions?.some(
        (r) =>
          r &&
          r.effect === "deny" &&
          (r.action === "edit" || r.action === "*") &&
          (r.resource === "*" || r.resource === undefined),
      )
      return deniesEdit ? "plan" : "default"
    }
    if (s.userPinnedMode) {
      return s.mode
    }
    if (isReadOnlyAgent(agent)) {
      return "plan"
    }
    return s.mode
  }

  /**
   * Resolves the ACP mode sent on the wire to `agy acp` via `session/set_mode`.
   *
   * In `"auto"` mode, `agy acp` 1.6+ auto-approves commands its internal
   * classifier considers read-only/safe (such as `sudo stat` or `sudo cat`)
   * even with `BypassSandbox: true`, without ever emitting
   * `session/request_permission` (leaving `sudo` hung waiting for a TTY
   * password). When `openchamber_secret` redirection is active, sending
   * `"accept-edits"` on the wire keeps workspace file edits zero-roundtrip
   * inside `agy acp` while routing shell commands through
   * `handlePermissionRequest`: interactive `sudo` redirects to the private
   * OpenChamber secret card, and all other commands still auto-approve locally
   * because `resolveEffectiveMode(s)` remains `"auto"`.
   */
  private resolveWireAcpMode(s: BridgeSession, explicitAgent?: string): AcpMode {
    const effective = this.resolveEffectiveMode(s, explicitAgent)
    if (effective === "auto" && this.canRedirectSudoToSecret(s, explicitAgent, effective) !== undefined) {
      return "accept-edits"
    }
    return effective
  }

  handleSessionPermissionsUpdated(sessionID: string, permissions: readonly any[]): void {
    const s = this.sessions.get(sessionID)
    if (!s) return
    s.sessionPermissions = Array.isArray(permissions) ? [...permissions] : undefined
    const targetMode = this.resolveWireAcpMode(s)
    if (s.proc && !s.proc.isClosed && s.acpSessionId && s.lastModeApplied !== targetMode) {
      void s.proc
        .setMode(s.acpSessionId, targetMode)
        .then(() => {
          s.lastModeApplied = targetMode
        })
        .catch(() => {})
    }
  }

  handleSessionAgentSelected(sessionID: string, agent: string): void {
    const s = this.sessions.get(sessionID)
    if (!s || !agent) return
    s.selectedAgent = agent
    const targetMode = this.resolveWireAcpMode(s, agent)
    if (s.proc && !s.proc.isClosed && s.acpSessionId && s.lastModeApplied !== targetMode) {
      void s.proc
        .setMode(s.acpSessionId, targetMode)
        .then(() => {
          s.lastModeApplied = targetMode
        })
        .catch(() => {})
    }
  }

  async handleSessionMoved(sessionID: string, directory: string): Promise<void> {
    if (!directory) return
    const s = this.sessions.get(sessionID)
    if (!s) return
    if (s.cwd === directory) return
    s.cwd = directory
    // `agy acp` binds its workspace root to spawn cwd; reset the process so the
    // next turn starts cleanly in the moved directory/worktree.
    if (s.proc && !s.activeTurn) {
      await this.resetSession(sessionID)
    }
  }

  handleSessionForked(sessionID: string, parentSessionID: string): void {
    if (!sessionID || !parentSessionID || sessionID === parentSessionID) return
    const s = this.getOrCreateSession(sessionID)
    if (!s.acpSessionId) {
      s.forkParentSessionID = parentSessionID
    }
  }

  handleSessionRenamed(sessionID: string, newTitle?: string): void {
    const s = this.sessions.get(sessionID)
    if (!s) return
    // Ignore self-origin `session.renamed` events fired synchronously or
    // asynchronously by our own `ctx.session.update({ title })` calls so
    // `persistTitleState` is never cancelled by its own rename event.
    if (typeof newTitle === "string" && newTitle.length > 0) {
      const pendingCount = s.selfUpdatingTitles?.get(newTitle) ?? 0
      if (pendingCount > 0) {
        if (pendingCount === 1) s.selfUpdatingTitles?.delete(newTitle)
        else s.selfUpdatingTitles?.set(newTitle, pendingCount - 1)
        return
      }
    } else if ((s.inFlightSelfRenames ?? 0) > 0) {
      return
    }
    s.selfUpdatingTitles?.clear()
    // Cancel any in-flight ACP title translation so manual user renames win.
    s.titleSeq = (s.titleSeq ?? 0) + 1
  }

  async handleSessionCompacted(sessionID: string): Promise<void> {
    const s = this.sessions.get(sessionID)
    if (!s) return
    if (s.activeTurn) {
      s.pendingCompactionReset = true
      return
    }
    await this.softResetForHandoff(sessionID)
  }

  private markMessagePromoted(s: BridgeSession, id: string): void {
    if (!id) return
    if (!s.promotedMessageIds) s.promotedMessageIds = new Set()
    s.promotedMessageIds.add(id)
    if (s.promotedMessageIds.size > MAX_PROMOTED_MESSAGE_IDS) {
      const oldest = s.promotedMessageIds.values().next().value
      if (oldest !== undefined) s.promotedMessageIds.delete(oldest)
    }
    s.pendingInboxItems?.delete(id)
  }

  private hasPendingUserSteer(s: BridgeSession): boolean {
    if (!s.pendingInboxItems || s.pendingInboxItems.size === 0) return false
    for (const entry of s.pendingInboxItems.values()) {
      if (
        entry.type === "user" &&
        entry.delivery === "steer" &&
        !s.promotedMessageIds?.has(entry.id)
      ) {
        return true
      }
    }
    return false
  }

  private isSteerYieldBlocked(turn: ActiveTurn): boolean {
    return (
      (turn.activePermissions ?? 0) > 0 ||
      (turn.activeSudoRedirects ?? 0) > 0 ||
      Boolean(turn.cancellingForSudoFollowUp) ||
      turn.dispatchedCallIds.size > 0 ||
      turn.pendingMcpCalls.size > 0 ||
      turn.activeNativeTools.size > 0 ||
      (turn.deferredAskQuestions?.size ?? 0) > 0 ||
      (turn.deferredSudoCommands?.size ?? 0) > 0 ||
      (turn.deferredMcpWrappers?.size ?? 0) > 0
    )
  }

  /**
   * Option B steering: never kill an in-flight native tool, permission check,
   * or relayed MCP call. If `agy` is thinking/streaming between tools, yield
   * immediately via `session/cancel` so OpenCode promotes the user's steer
   * message below the paused bubble and starts the next turn in exact
   * chronological order on the same live `acpSessionId`. If a native tool is
   * running, defer the yield until the active tool(s) finish and cancel
   * immediately before the next LLM step.
   */
  private requestSteerYield(s: BridgeSession, turn: ActiveTurn): void {
    if (
      turn.abortedOnApiError ||
      turn.interrupted ||
      turn.promptSettled ||
      turn.yieldingForSteer ||
      this.disposed ||
      s.activeTurn !== turn
    ) {
      return
    }
    if (!this.hasPendingUserSteer(s)) {
      turn.pendingSteerYield = false
      return
    }
    if (this.isSteerYieldBlocked(turn)) {
      turn.pendingSteerYield = true
      return
    }
    const proc = s.proc
    const acpSessionId = s.acpSessionId
    if (!proc || proc.isClosed || !acpSessionId) return

    turn.pendingSteerYield = false
    turn.yieldingForSteer = true
    proc.notifyCancel(acpSessionId)
  }

  handleInboxEnqueued(sessionID: string, inboxID: string, item: any): void {
    const s = this.sessions.get(sessionID)
    if (!s || !inboxID || s.promotedMessageIds?.has(inboxID)) return
    const type = String(item?.type ?? "user")
    // Ignore control items (`compaction`, `move`); only user/synthetic prompts enter chat flow.
    if (type !== "user" && type !== "synthetic") return
    const delivery: "steer" | "queue" = item?.delivery === "queue" ? "queue" : "steer"
    if (!s.pendingInboxItems) s.pendingInboxItems = new Map()
    s.pendingInboxItems.set(inboxID, {
      id: inboxID,
      type,
      delivery,
    })
    // Only user steers interrupt/yield an active turn; synthetic wakes (e.g.
    // OpenChamber `wait.start` timers) wait for the active turn to finish cleanly
    // so they run in their own dedicated turn without derailing ongoing work.
    if (type === "user" && delivery === "steer" && s.activeTurn) {
      this.requestSteerYield(s, s.activeTurn)
    }
  }

  handleInboxDeliveryChanged(sessionID: string, inboxID: string, delivery: "steer" | "queue"): void {
    const s = this.sessions.get(sessionID)
    if (!s || !inboxID) return
    const entry = s.pendingInboxItems?.get(inboxID)
    if (!entry) return
    entry.delivery = delivery
    if (entry.type === "user" && delivery === "steer" && s.activeTurn) {
      this.requestSteerYield(s, s.activeTurn)
    } else if (delivery === "queue" && s.activeTurn?.pendingSteerYield && !this.hasPendingUserSteer(s)) {
      s.activeTurn.pendingSteerYield = false
    }
  }

  handleInboxDelivered(sessionID: string, inboxID: string): void {
    const s = this.sessions.get(sessionID)
    if (!s || !inboxID) return
    this.markMessagePromoted(s, inboxID)
    if (s.activeTurn?.pendingSteerYield && !this.hasPendingUserSteer(s)) {
      s.activeTurn.pendingSteerYield = false
    }
  }

  handleInboxCancelled(sessionID: string, inboxID: string): void {
    const s = this.sessions.get(sessionID)
    if (!s || !inboxID) return
    s.pendingInboxItems?.delete(inboxID)
    if (s.activeTurn?.pendingSteerYield && !this.hasPendingUserSteer(s)) {
      s.activeTurn.pendingSteerYield = false
    }
  }

  /**
   * Called from `session.hook("context")` (where OpenCode preserves `msg.id`).
   * Records already-promoted message IDs so a delayed `session.inbox.enqueued`
   * event for the current turn's own prompt can never trigger a self-yield.
   */
  recordPromotedMessages(sessionID: string, messages: readonly any[]): void {
    if (!sessionID || messages.length === 0) return
    const s = this.getOrCreateSession(sessionID)
    for (const msg of messages) {
      const id = msg?.id
      if (typeof id === "string" && id.length > 0) {
        this.markMessagePromoted(s, id)
      }
    }
    if (s.activeTurn?.pendingSteerYield && !this.hasPendingUserSteer(s)) {
      s.activeTurn.pendingSteerYield = false
    }
  }

  /**
   * Forwards user/synthetic messages that OpenCode ALREADY promoted above the
   * new assistant step while executing a relayed MCP tool call. Because OpenCode
   * has already placed these messages chronologically before the continuation
   * assistant bubble (and will not start a duplicate turn), forwarding them
   * directly into the live ACP turn keeps order exact with zero placeholder bubbles.
   */
  private dispatchPromotedContinuationSteer(
    s: BridgeSession,
    turn: ActiveTurn,
    blocks: readonly AcpContentBlock[],
  ): void {
    if (
      blocks.length === 0 ||
      turn.abortedOnApiError ||
      turn.interrupted ||
      turn.promptSettled ||
      this.disposed ||
      s.activeTurn !== turn
    ) {
      return
    }
    const proc = s.proc
    const acpSessionId = s.acpSessionId
    if (!proc || proc.isClosed || !acpSessionId) return

    const steerPromise = proc.prompt(acpSessionId, blocks)
    turn.inFlightPrompts?.add(steerPromise)

    const prevSettling = s.settlingPrompt
    const onAllSettled = () => {
      if (s.settlingPrompt === steerTracked) s.settlingPrompt = undefined
      if (
        (turn.inFlightPrompts?.size ?? 0) === 0 &&
        s.activeTurn !== turn &&
        !this.disposed &&
        !(s.foregroundCount && s.foregroundCount > 0) &&
        s.proc &&
        !s.proc.isClosed &&
        s.acpSessionId
      ) {
        void this.markSessionIdle(s.sessionID)
      }
    }
    const steerTracked: Promise<void> = Promise.allSettled([prevSettling, steerPromise]).then(
      onAllSettled,
      onAllSettled,
    )
    s.settlingPrompt = steerTracked

    steerPromise
      .then((res) => {
        turn.inFlightPrompts?.delete(steerPromise)
        if (turn.abortedOnApiError || turn.interrupted || this.disposed || s.activeTurn !== turn) {
          return
        }
        turn.promptResult = {
          ...res,
          usage: res?.usage ?? turn.promptResult?.usage,
        }
        if ((turn.inFlightPrompts?.size ?? 0) === 0) {
          turn.promptSettled = true
          s.lastError = null
          if (turn.flushTimer) {
            clearTimeout(turn.flushTimer)
            turn.flushTimer = undefined
          }
          if (turn.dispatchedCallIds.size === 0 && turn.controller) {
            this.finalizeTurnStop(s, turn)
          }
        }
      })
      .catch((err) => {
        turn.inFlightPrompts?.delete(steerPromise)
        if (turn.abortedOnApiError || turn.interrupted || this.disposed || s.activeTurn !== turn) {
          return
        }
        const error = err instanceof Error ? err : new Error(String(err))
        if (API_ERROR_ABORT_PATTERN.test(error.message)) {
          this.handleTurnApiError(s, turn, proc, acpSessionId, s.lastModelId ?? "", error.message)
          return
        }
        if ((turn.inFlightPrompts?.size ?? 0) === 0) {
          // Primary prompt already settled while waiting on this continuation steer:
          // finalize cleanly instead of hanging the stream forever.
          turn.promptSettled = true
          if (turn.flushTimer) {
            clearTimeout(turn.flushTimer)
            turn.flushTimer = undefined
          }
          if (turn.dispatchedCallIds.size === 0 && turn.controller) {
            this.finalizeTurnStop(s, turn)
          }
        }
      })
  }

  isCircuitOpen(): boolean {
    const now = Date.now()
    for (const rec of this.cooldownsByBucket.values()) {
      if (rec.until > now) return true
    }
    return false
  }

  /**
   * Pre-warm `agy acp` in the background so the first real turn doesn't pay
   * a cold spawn. With a real session ID the session's own `ensureAcpSession`
   * runs (deduplicated via `s.startLock`); with an empty ID (unsaved new tab)
   * a spare initialized + authenticated proc is parked for the first real
   * `ses_...` session to claim. Never throws — the foreground turn surfaces
   * and retries any failure itself.
   *
   * Note: a warm may create the ACP session before `contextSnapshot` exists,
   * so `agy acp` caches an empty `tools/list`. The first real turn detects
   * the signature mismatch in `ensureAcpSession` and refreshes the session
   * on the same proc (no extra spawn) with the correct tools.
   */
  async warmSession(sessionID?: string): Promise<SessionPublicState> {
    if (this.disposed) return this.getState(sessionID ?? "")
    try {
      await this.loadPersistedCooldown()
    } catch {}
    if (this.isCircuitOpen()) return this.getState(sessionID ?? "")
    if (sessionID && sessionID.length > 0) {
      const s = this.getOrCreateSession(sessionID)
      if (!s.proc && !s.startLock) {
        // Pre-warm in the background; a real turn joins via startLock or reuses the install.
        // No retry on stale: if a reset invalidates this warm, it stays torn
        // down (the foreground turn re-warms on demand) instead of eagerly
        // reinstalling behind the reset. markFreshHandoff arms the text-handoff
        // restore in case resume fails and the fresh session owns no history.
        void this.ensureAcpSession(s, { retryOnStale: false, markFreshHandoff: true })
          .then(() => this.markSessionIdle(sessionID, { warmedOnly: true }))
          .catch(() => {})
      }
      return this.getState(sessionID)
    }
    void this.ensureWarmSpare().catch(() => {})
    return this.getState("")
  }

  private ensureWarmSpare(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    const existing = this.warmSpare
    if (existing && !existing.proc.isClosed) return Promise.resolve()
    if (existing) this.warmSpare = undefined
    if (this.warmSpareLock) return this.warmSpareLock
    const p = (async () => {
      const holder: { owner?: BridgeSession } = {}
      const proc = this.createProcFn({
        cwd: this.defaultCwd,
        dangerouslySkipPermissions: false,
        promptInactivityTimeoutMs: this.promptInactivityTimeoutMs,
        onUpdate: (_sid, update) => {
          if (holder.owner) this.handleAcpUpdate(holder.owner, update)
        },
        onPermissionRequest: (params) =>
          holder.owner
            ? this.handlePermissionRequest(holder.owner, params)
            : Promise.resolve({ outcome: "cancelled" as const }),
        onElicitationCreate: (params) =>
          holder.owner
            ? this.handleElicitationCreate(holder.owner, params)
            : Promise.reject(new Error("No active session for elicitation")),
        onExit: (code, signal, tail) => {
          this.activeProcs.delete(proc)
          const owner = holder.owner
          if (owner && owner.proc === proc) {
            // Claimed and installed: standard session cleanup. Otherwise the
            // spare was superseded before install — just drop the slot.
            this.handleProcExit(owner, proc, code, signal, tail)
          } else if (this.warmSpare?.proc === proc) {
            this.clearWarmSpareTimer()
            this.warmSpare = undefined
          }
        },
      })
      this.activeProcs.add(proc)
      try {
        await proc.initialize()
        if (this.disposed) throw new PluginDisposedError()
        try {
          await proc.authenticate()
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (!/already (authenticated|logged in|signed in)/i.test(msg)) throw err
        }
        if (this.disposed) throw new PluginDisposedError()
        if (proc.isClosed) throw new Error("warmed agy acp closed before use")
        this.warmSpare = { proc, cwd: this.defaultCwd, holder }
        this.armWarmSpareTimer()
      } catch {
        this.activeProcs.delete(proc)
        try {
          await proc.dispose()
        } catch {}
        if (this.warmSpare?.proc === proc) {
          this.clearWarmSpareTimer()
          this.warmSpare = undefined
        }
      }
    })()
    this.warmSpareLock = p.finally(() => {
      this.warmSpareLock = undefined
    })
    return this.warmSpareLock
  }

  private clearWarmSpareTimer(): void {
    if (this.warmSpareTimer) {
      clearTimeout(this.warmSpareTimer)
      this.warmSpareTimer = undefined
    }
  }

  private armWarmSpareTimer(): void {
    this.clearWarmSpareTimer()
    if (this.disposed || this.warmSpareTtlMs <= 0) return
    const timer = setTimeout(() => {
      if (this.warmSpareTimer === timer) this.warmSpareTimer = undefined
      void this.evictWarmSpare()
    }, this.warmSpareTtlMs)
    timer.unref?.()
    this.warmSpareTimer = timer
  }

  private async evictWarmSpare(): Promise<void> {
    this.clearWarmSpareTimer()
    const spare = this.warmSpare
    if (!spare || spare.holder.owner) return
    this.warmSpare = undefined
    this.intentionallyDisposed.add(spare.proc)
    this.activeProcs.delete(spare.proc)
    if (!spare.proc.isClosed) {
      try {
        await spare.proc.dispose()
      } catch {}
    }
  }

  private clearIdleTimer(s: BridgeSession | undefined): void {
    if (s?.idleTimer) {
      clearTimeout(s.idleTimer)
      s.idleTimer = undefined
    }
  }

  private untrackIdle(sessionID: string): void {
    const idx = this.idleSessions.indexOf(sessionID)
    if (idx !== -1) this.idleSessions.splice(idx, 1)
  }

  private clearIdleTracking(sessionID: string): void {
    this.untrackWarmedIdle(sessionID)
    this.untrackIdle(sessionID)
    this.clearIdleTimer(this.sessions.get(sessionID))
  }

  private idleTtlFor(s: BridgeSession): number {
    if (s.isSubagent === true) return this.subagentIdleTtlMs
    if (s.procUsedForTurn !== true) return this.warmedIdleTtlMs
    return this.mainIdleTtlMs
  }

  private isIdleEvictable(
    v: BridgeSession | undefined,
    allowWedgedSettling = false,
  ): v is BridgeSession {
    return Boolean(
      !this.disposed &&
        v &&
        v.proc &&
        !v.proc.isClosed &&
        !v.activeTurn &&
        !v.startLock &&
        !v.resetLock &&
        !(v.foregroundCount && v.foregroundCount > 0) &&
        (allowWedgedSettling || !v.settlingPrompt),
    )
  }

  /**
   * Soft-evicts ONLY the in-memory `agy acp` process for an idle session,
   * preserving `acpSessionId` and persisted storage so the next turn resumes
   * seamlessly via `session/resume`. Clears `lastModelId` / `lastModeApplied` /
   * `acpToolsSignature` so the replacement proc re-applies model & mode.
   */
  async evictIdleProc(
    sessionID: string,
    opts?: { readonly allowWedgedSettling?: boolean },
  ): Promise<boolean> {
    const s = this.sessions.get(sessionID)
    if (!this.isIdleEvictable(s, opts?.allowWedgedSettling === true)) {
      return false
    }
    this.clearIdleTracking(sessionID)
    const proc = s.proc
    if (!proc) return false
    this.intentionallyDisposed.add(proc)
    this.activeProcs.delete(proc)
    if (s.proc === proc) {
      s.proc = undefined
      s.procCwd = undefined
      s.procUsedForTurn = undefined
      s.lastModelId = undefined
      s.lastModeApplied = undefined
      s.acpToolsSignature = undefined
      if (opts?.allowWedgedSettling) {
        s.settlingPrompt = undefined
      }
    }
    this.notifyChanged(sessionID)
    if (!proc.isClosed) {
      try {
        await proc.dispose()
      } catch {}
    }
    return true
  }

  private pickIdleVictim(excludeSessionID: string, attempted: ReadonlySet<string>): string | undefined {
    const eligible = (id: string, pred?: (v: BridgeSession) => boolean): boolean => {
      if (attempted.has(id)) return false
      if (this.maxIdleSessions > 0 && id === excludeSessionID) return false
      const v = this.sessions.get(id)
      return this.isIdleEvictable(v) && (pred ? pred(v) : true)
    }
    return (
      this.idleSessions.find((id) => eligible(id, (v) => v.procUsedForTurn !== true)) ??
      this.idleSessions.find((id) => eligible(id, (v) => v.isSubagent === true)) ??
      this.idleSessions.find((id) => eligible(id))
    )
  }

  private async markSessionIdle(
    sessionID: string,
    opts?: { readonly warmedOnly?: boolean },
  ): Promise<void> {
    if (this.disposed) return
    const s = this.sessions.get(sessionID)
    // Only genuinely idle connected sessions enter the pool: an in-flight start,
    // a reset, a live turn, a foreground reservation, or a dead proc skips.
    if (
      !s ||
      (s.foregroundCount ?? 0) > 0 ||
      !s.proc ||
      s.proc.isClosed ||
      s.activeTurn ||
      s.startLock ||
      s.resetLock ||
      !s.acpSessionId
    ) {
      return
    }
    if (opts?.warmedOnly && s.procUsedForTurn !== true) {
      s.procUsedForTurn = false
      this.untrackWarmedIdle(sessionID)
      this.warmedIdleSessions.push(sessionID)
    }
    this.untrackIdle(sessionID)
    this.idleSessions.push(sessionID)

    this.clearIdleTimer(s)
    const ttlMs = this.idleTtlFor(s)
    if (ttlMs > 0) {
      const timer = setTimeout(() => {
        if (s.idleTimer === timer) s.idleTimer = undefined
        void this.evictIdleProc(sessionID, { allowWedgedSettling: true })
      }, ttlMs)
      timer.unref?.()
      s.idleTimer = timer
    }

    const attemptedWarmed = new Set<string>()
    while (this.warmedIdleSessions.length > MAX_IDLE_WARMED_SESSIONS) {
      const victimID = this.warmedIdleSessions.find((id) => {
        if (attemptedWarmed.has(id)) return false
        const v = this.sessions.get(id)
        return this.isIdleEvictable(v)
      })
      if (!victimID) break
      attemptedWarmed.add(victimID)
      await this.evictIdleProc(victimID)
    }

    const attemptedIdle = new Set<string>()
    while (this.idleSessions.length > this.maxIdleSessions) {
      const victimID = this.pickIdleVictim(sessionID, attemptedIdle)
      if (!victimID) break
      attemptedIdle.add(victimID)
      await this.evictIdleProc(victimID)
    }
  }

  private untrackWarmedIdle(sessionID: string): void {
    const idx = this.warmedIdleSessions.indexOf(sessionID)
    if (idx !== -1) this.warmedIdleSessions.splice(idx, 1)
  }

  getModelContextLimit(modelID: string): number {
    const baseId = this.resolveBaseModelId(modelID)
    return this.learnedModelContextLimits.get(baseId) ?? this.defaultContextLimit
  }

  noteModelContextSize(modelID: string | undefined, size: number): void {
    if (!modelID || !Number.isFinite(size) || size < MIN_VALID_CONTEXT_LIMIT) return
    const normalized = Math.trunc(size)
    const baseId = this.resolveBaseModelId(modelID)
    const prev = this.learnedModelContextLimits.get(baseId)
    if (prev === normalized) return
    this.learnedModelContextLimits.set(baseId, normalized)
    if (!this.disposed) {
      this.onCatalogChanged?.()
    }
  }

  private resolveBaseModelId(modelID: string): string {
    const found = this.catalog.find(
      (m) =>
        m.id === modelID ||
        m.defaultAcpModelId === modelID ||
        m.variants.some((v) => v.acpModelId === modelID),
    )
    return found?.id ?? modelID
  }

  private async promptWithLockRecovery(
    s: BridgeSession,
    turn: ActiveTurn,
    proc: AcpProcess,
    initialSessionId: string,
    initialBlocks: readonly AcpContentBlock[],
    ctx: {
      readonly modelID: string
      readonly variant?: string
      readonly agentHeader?: string
      readonly promptHistory: LanguageModelV3Prompt
    },
  ): Promise<AcpPromptResult> {
    try {
      return await proc.prompt(initialSessionId, initialBlocks)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (!isRecoverableConversationLockError(msg)) throw err
      if (
        this.disposed ||
        turn.interrupted ||
        turn.abortedOnApiError ||
        s.activeTurn !== turn ||
        proc.isClosed
      ) {
        throw err
      }

      const canRetryTransparently =
        !turn.recoveredFromLock &&
        turn.partSeq === 0 &&
        !turn.openTextId &&
        !turn.openReasoningId &&
        turn.pendingMcpCalls.size === 0 &&
        turn.activeNativeTools.size === 0 &&
        (turn.backgroundNativeTools?.size ?? 0) === 0

      await proc.closeSession(initialSessionId).catch(() => {})
      await this.loadCheckpoints(s)
      await this.clearCheckpoints(s)

      if (!canRetryTransparently) {
        if (s.acpSessionId === initialSessionId) {
          s.acpSessionId = undefined
          s.acpToolsSignature = undefined
          s.lastModelId = undefined
          s.lastModeApplied = undefined
        }
        s.pendingFreshHandoff = true
        await this.runStorageRemove(s.sessionID)
        throw err
      }

      turn.recoveredFromLock = true
      let mcpServers: Array<{
        readonly type: "http"
        readonly name: string
        readonly url: string
        readonly headers?: ReadonlyArray<{ readonly name: string; readonly value: string }>
      }> = []
      if (s.codeModeEnabled) {
        await this.mcpRelay.start()
        mcpServers = [
          {
            type: "http" as const,
            name: "oc",
            url: this.mcpRelay.urlForSession(s.sessionID),
            headers: this.mcpRelay.authHeaders(),
          },
        ]
      }

      const fresh = await proc.newSession({ cwd: s.cwd, mcpServers })
      if (!fresh?.sessionId) throw err
      const freshSid = String(fresh.sessionId)
      s.acpSessionId = freshSid
      s.acpToolsSignature = acpToolsSignatureFor(s)
      s.lastModelId = undefined
      s.lastModeApplied = undefined
      await this.runStorageSet(s.sessionID, freshSid)

      const wireMode = this.resolveWireAcpMode(s, ctx.agentHeader)
      await proc.setMode(freshSid, wireMode).catch(() => {})
      s.lastModeApplied = wireMode

      const target = resolveAcpModelTarget(this.catalog, ctx.modelID, ctx.variant)
      try {
        await proc.setModel(freshSid, target.acpModelId)
        s.lastModelId = target.acpModelId
      } catch {
        try {
          await proc.setConfigOption(freshSid, "model", target.baseModelId)
          if (target.thoughtLevel) {
            await proc.setConfigOption(freshSid, "thought_level", target.thoughtLevel)
          }
          s.lastModelId = target.acpModelId
        } catch {}
      }

      const nonSystemTurns = ctx.promptHistory.filter((m) => m.role !== "system").length
      const retryBlocks =
        nonSystemTurns > 1
          ? buildTextOnlyHandoffPromptBlocks(ctx.promptHistory, { maxChars: 16_000 })
          : initialBlocks

      this.notifyChanged(s.sessionID)
      return await proc.prompt(freshSid, retryBlocks)
    }
  }

  getState(sessionID: string): SessionPublicState {
    const s = this.sessions.get(sessionID)
    return {
      sessionID,
      mode: s?.mode ?? this.defaultMode,
      codeModeEnabled: s?.codeModeEnabled ?? this.defaultCodeMode,
      starting: Boolean(s?.startLock),
      acpSessionId: s?.acpSessionId ?? null,
      connected: Boolean(s?.proc && !s.proc.isClosed && s.acpSessionId),
      busy: Boolean(s?.activeTurn),
      modelCount: this.catalog.length,
      relayedToolCount: s?.contextSnapshot?.mcpDescriptors.length ?? 0,
      lastError: s?.lastError ?? null,
      cooldownUntil: this.activeCooldownForSession(s)?.until ?? null,
    }
  }

  async getDiagnostics(options?: {
    readonly sessionID?: string
    readonly forceUsage?: boolean
  }): Promise<AcpDiagnosticsReport> {
    const checkedAt = Date.now()
    try {
      await this.loadPersistedCooldown()
    } catch {}

    const checks: AcpDiagnosticCheck[] = []
    const ver = await this.queryVersionFn()
    if (ver.ok) {
      checks.push({
        id: "agy-binary",
        label: "Antigravity CLI",
        status: "pass",
        detail: `v${ver.version} (${ver.binaryPath})`,
        hint: null,
      })
    } else {
      checks.push({
        id: "agy-binary",
        label: "Antigravity CLI",
        status: "fail",
        detail: ver.error ?? `Unable to execute "${ver.binaryPath}"`,
        hint: "Install Antigravity CLI (agy) or set AGY_BIN to its full executable path.",
      })
    }

    const authMethod = resolveAcpAuthMethod()
    let authOk = false
    let authDetail = ""
    let usageRes: AcpQuotaUsage | undefined

    if (!ver.ok) {
      authDetail = `${authMethod} (skipped while Antigravity CLI is unavailable)`
      checks.push({
        id: "acp-auth",
        label: "Authentication",
        status: "warn",
        detail: authDetail,
        hint: null,
      })
    } else if (authMethod === "gemini-api-key") {
      authOk = Boolean(process.env.GEMINI_API_KEY?.trim())
      authDetail = authOk
        ? "gemini-api-key (GEMINI_API_KEY present in server environment)"
        : "gemini-api-key selected, but GEMINI_API_KEY is missing"
      checks.push({
        id: "acp-auth",
        label: "Authentication",
        status: authOk ? "pass" : "fail",
        detail: authDetail,
        hint: authOk
          ? null
          : "Export GEMINI_API_KEY on the OpenCode server host or set ANTIGRAVITY_ACP_AUTH_METHOD=oauth-personal.",
      })
    } else {
      usageRes = await this.getUsage({ force: Boolean(options?.forceUsage) })
      if (usageRes.ok) {
        authOk = true
        authDetail = `${authMethod} (verified via live quota handshake)`
        checks.push({
          id: "acp-auth",
          label: "Authentication",
          status: "pass",
          detail: authDetail,
          hint: null,
        })
      } else {
        const rawErr = (usageRes.error ?? "quota probe failed").slice(0, 180)
        const clearlyLoggedOut =
          /not logged in|sign in|log in|login|unauthenticated|no active account|credentials/i.test(
            rawErr,
          )
        authOk = false
        authDetail = `${authMethod} (${rawErr})`
        checks.push({
          id: "acp-auth",
          label: "Authentication",
          status: clearlyLoggedOut ? "fail" : "warn",
          detail: authDetail,
          hint: clearlyLoggedOut
            ? 'Run "agy login" in a terminal on the OpenCode server host (or configure GEMINI_API_KEY).'
            : 'Run "agy usage" on the OpenCode server host to verify account connectivity.',
        })
      }
    }

    if (usageRes?.ok && usageRes.groups.length > 0) {
      let lowestPct = 100
      const summaries: string[] = []
      for (const g of usageRes.groups) {
        const shortGroup = /gemini/i.test(g.name)
          ? "Gemini"
          : /claude/i.test(g.name)
            ? "Claude/GPT"
            : g.name
        const winParts: string[] = []
        for (const b of g.buckets) {
          if (b.remainingPercent < lowestPct) lowestPct = b.remainingPercent
          const w =
            b.window.toLowerCase() === "5h" || /five[- ]?hour|5[- ]?hour/i.test(b.name)
              ? "5h"
              : b.window.toLowerCase() === "weekly" || /week/i.test(b.name)
                ? "Weekly"
                : b.window
          winParts.push(`${w} ${b.remainingPercent}%`)
        }
        if (winParts.length > 0) summaries.push(`${shortGroup}: ${winParts.join(", ")}`)
      }
      checks.push({
        id: "quota-pools",
        label: "Subscription Quota",
        status: lowestPct <= 15 ? "warn" : "pass",
        detail: summaries.join(" · ") || "Quota active",
        hint:
          lowestPct === 0
            ? "An exhausted quota pool is at 0%; switch to a model in another pool until its window resets."
            : lowestPct <= 15
              ? "One or more quota windows are at or below 15% remaining."
              : null,
      })
    }

    const variantCount = this.catalog.reduce(
      (acc, m) => acc + (m.variants.length > 0 ? m.variants.length : 1),
      0,
    )
    const fallbackWhileOffline = this.catalogSource === "fallback" && !ver.ok
    checks.push({
      id: "model-catalog",
      label: "Model Catalog",
      status: fallbackWhileOffline ? "warn" : "pass",
      detail: `${this.catalog.length} families (${variantCount} targets, source: ${this.catalogSource}, ${this.defaultContextLimit.toLocaleString("en-US")} token cap)`,
      hint: fallbackWhileOffline
        ? "Run /agy-reload after fixing Antigravity CLI to discover live models."
        : null,
    })

    const relayStatus = this.mcpRelay.getStatus()
    const sess = options?.sessionID ? this.sessions.get(options.sessionID) : undefined
    const effectiveCodeMode = sess ? sess.codeModeEnabled : this.defaultCodeMode
    const relayDetail = !effectiveCodeMode
      ? "Pure ACP mode active (0 relayed host tools)"
      : relayStatus.running
        ? `+ Code Mode active (127.0.0.1:${relayStatus.port}${sess ? `, ${sess.contextSnapshot?.mcpDescriptors.length ?? 0} relayed tools` : ""})`
        : "+ Code Mode configured (loopback MCP relay starts lazily on first turn)"
    checks.push({
      id: "mcp-relay",
      label: "Tool Bridge",
      status: "pass",
      detail: relayDetail,
      hint: null,
    })

    const now = Date.now()
    const activeCooldowns: Array<{ bucket: string; remainingSeconds: number; reason: string }> = []
    for (const [bucket, rec] of this.cooldownsByBucket.entries()) {
      if (rec.until > now) {
        activeCooldowns.push({
          bucket,
          remainingSeconds: Math.ceil((rec.until - now) / 1000),
          reason: rec.reason,
        })
      }
    }
    const warmSpareReady = Boolean(this.warmSpare && !this.warmSpare.proc.isClosed)
    const globalCooldown = activeCooldowns.find((c) => c.bucket === "global")
    if (globalCooldown) {
      checks.push({
        id: "process-pool",
        label: "Worker Pool & Cooldowns",
        status: "fail",
        detail: `Global circuit breaker active (${globalCooldown.remainingSeconds}s remaining)`,
        hint: "Wait for cooldown expiry or verify account permissions via agy usage.",
      })
    } else if (activeCooldowns.length > 0) {
      checks.push({
        id: "process-pool",
        label: "Worker Pool & Cooldowns",
        status: "warn",
        detail: `Pool cooldown active: ${activeCooldowns.map((c) => `${c.bucket} (${c.remainingSeconds}s)`).join(", ")} · ${this.activeProcs.size} active proc(s)`,
        hint: "Models in unaffected quota pools remain immediately usable.",
      })
    } else {
      checks.push({
        id: "process-pool",
        label: "Worker Pool & Cooldowns",
        status: "pass",
        detail: `${this.activeProcs.size} active proc(s), ${this.idleSessions.length} idle session(s), warm spare: ${warmSpareReady ? "ready" : "standby"}`,
        hint: null,
      })
    }

    const hasFail = checks.some((c) => c.status === "fail")
    const hasWarn = checks.some((c) => c.status === "warn")
    const overall: "healthy" | "degraded" | "error" = hasFail
      ? "error"
      : hasWarn
        ? "degraded"
        : "healthy"

    return {
      ok: overall !== "error",
      overall,
      pluginVersion: PLUGIN_VERSION,
      platform: this.platform,
      binary: {
        found: ver.ok,
        path: ver.binaryPath,
        version: ver.version,
        error: ver.error,
      },
      auth: {
        method: authMethod,
        ok: authOk,
        detail: authDetail,
      },
      catalog: {
        source: this.catalogSource,
        modelCount: this.catalog.length,
        variantCount,
        defaultContextLimit: this.defaultContextLimit,
      },
      relay: {
        running: relayStatus.running,
        port: relayStatus.port,
        defaultCodeMode: this.defaultCodeMode,
      },
      pool: {
        activeProcesses: this.activeProcs.size,
        idleSessions: this.idleSessions.length,
        warmSpareReady,
        activeCooldowns,
      },
      checks,
      checkedAt,
    }
  }

  async setMode(sessionID: string, mode: AcpMode): Promise<SessionPublicState> {
    const s = this.getOrCreateSession(sessionID)
    s.mode = mode
    s.userPinnedMode = true
    const wireMode = this.resolveWireAcpMode(s)
    if (s.proc && !s.proc.isClosed && s.acpSessionId) {
      try {
        await s.proc.setMode(s.acpSessionId, wireMode)
        s.lastModeApplied = wireMode
      } catch (err) {
        s.lastError = err instanceof Error ? err.message : String(err)
      }
    }
    this.notifyChanged(sessionID)
    return this.getState(sessionID)
  }

  async setCodeMode(sessionID: string, codeModeEnabled: boolean): Promise<SessionPublicState> {
    const s = this.getOrCreateSession(sessionID)
    s.codeModeEnabled = codeModeEnabled
    if (s.contextSnapshot) {
      const { mcpDescriptors, mcpSafeToOriginal } = codeModeEnabled
        ? buildDescriptors(s.contextSnapshot.tools, false)
        : { mcpDescriptors: [], mcpSafeToOriginal: new Map<string, string>() }
      s.contextSnapshot = {
        ...s.contextSnapshot,
        mcpDescriptors,
        mcpSafeToOriginal,
      }
    }
    // Reset ACP session so agy re-fetches MCP tools/list cleanly on next turn
    await this.resetSession(sessionID)
    return this.getState(sessionID)
  }

  async resetSession(sessionID: string): Promise<SessionPublicState> {
    const s = this.sessions.get(sessionID)
    if (s) {
      // Publish a completion barrier BEFORE doing anything async: joiners in
      // ensureAcpSession (and its stale-start retry) await this lock, so a
      // replacement session never reads storage or spawns until our cleanup —
      // including runStorageRemove below — has fully finished.
      let releaseReset!: () => void
      const resetGate = new Promise<void>((r) => {
        releaseReset = r
      })
      const prevReset = s.resetLock
      s.resetLock = resetGate
      // A torn-down session is idle-tracked no longer; drop it so stale
      // entries can't inflate the cap or get evicted later.
      this.clearIdleTracking(sessionID)
      try {
        if (prevReset) {
          try {
            await prevReset
          } catch {}
        }
        // Invalidate any in-flight ensureAcpSession start, then wait for it to
        // settle so it cannot install a stale proc after we clean up.
        // Note: a foreground turn already awaiting ensureAcpSession transparently
        // retries after this reset and installs with the current mode (seamless
        // setCodeMode handoff) — that post-reset install is by design. Background
        // warms never retry, so a user reset during a pure warm stays torn down.
        s.startGeneration++
        const inFlight = s.startLock
        if (inFlight) {
          try {
            await inFlight
          } catch {}
        }
        await this.handleInterrupt(sessionID, "Session reset by user")
        if (s.proc) {
          const proc = s.proc
          const acpSid = s.acpSessionId
          this.intentionallyDisposed.add(proc)
          s.proc = undefined
          s.procCwd = undefined
          s.acpSessionId = undefined
          if (acpSid) await proc.closeSession(acpSid)
          await proc.dispose()
          this.activeProcs.delete(proc)
        }
        s.acpSessionId = undefined
        s.acpToolsSignature = undefined
        s.procUsedForTurn = undefined
        s.lastModelId = undefined
        s.lastModeApplied = undefined
        s.lastError = null
        s.pendingFreshHandoff = undefined
        s.settlingPrompt = undefined
        s.lastContextUsed = undefined
        s.titleSeq = (s.titleSeq ?? 0) + 1
        s.lastTitleSent = undefined
        s.revertStaged = undefined
        s.pendingRevertSync = undefined
        s.lastSeenAcpAssistantCount = undefined
        s.pendingInboxItems?.clear()
        s.promotedMessageIds?.clear()
        this.clearIdleTracking(sessionID)
        await this.loadCheckpoints(s)
        await this.clearCheckpoints(s, { cleanLeafIds: true })
        await this.runStorageRemove(sessionID)
      } finally {
        if (s.resetLock === resetGate) s.resetLock = undefined
        releaseReset()
      }
    }
    this.notifyChanged(sessionID)
    return this.getState(sessionID)
  }

  async deleteSession(sessionID: string): Promise<void> {
    if (this.sessions.has(sessionID)) {
      await this.resetSession(sessionID)
    } else {
      // Session wasn't loaded in memory (e.g. after restart): still purge
      // persisted ACP session mapping and revert checkpoints cleanly.
      const temp: BridgeSession = {
        sessionID,
        cwd: this.defaultCwd,
        mode: "auto",
        codeModeEnabled: true,
        lastError: null,
        startGeneration: 0,
      }
      await this.loadCheckpoints(temp)
      await this.clearCheckpoints(temp, { cleanLeafIds: true })
      await this.runStorageRemove(sessionID)
    }
    clearAutoDerivedTitle(sessionID)
    await this.clearTitleSubtitle(sessionID)
    const s = this.sessions.get(sessionID)
    if (s && !s.activeTurn && !s.startLock) {
      this.sessions.delete(sessionID)
    }
    this.notifyChanged(sessionID)
  }

  /**
   * Soft reset for model-switch handoffs: closes the old ACP session
   * server-side but KEEPS the live `agy` proc (no respawn, no re-auth).
   * The next turn creates a fresh ACP session on the same proc with the
   * current tools and restores history via the plain-text handoff.
   * Full `resetSession` (proc dispose) remains for user resets, mode flips,
   * and error recovery.
   */
  async softResetForHandoff(sessionID: string): Promise<SessionPublicState> {
    const s = this.sessions.get(sessionID)
    if (s) {
      let releaseReset!: () => void
      const resetGate = new Promise<void>((r) => {
        releaseReset = r
      })
      const prevReset = s.resetLock
      s.resetLock = resetGate
      this.clearIdleTracking(sessionID)
      try {
        if (prevReset) {
          try {
            await prevReset
          } catch {}
        }
        s.startGeneration++
        const inFlight = s.startLock
        if (inFlight) {
          try {
            await inFlight
          } catch {}
        }
        await this.handleInterrupt(sessionID, "Session reset for handoff")
        const settling = s.settlingPrompt
        if (settling) {
          let settleTimer: ReturnType<typeof setTimeout> | undefined
          const hung = await Promise.race([
            settling.then(
              () => false,
              () => false,
            ),
            new Promise<true>((resolve) => {
              settleTimer = setTimeout(() => resolve(true), SETTLING_PROMPT_TIMEOUT_MS)
            }),
          ])
          if (settleTimer) clearTimeout(settleTimer)
          if (hung) {
            const wedged = s.proc
            if (wedged && !wedged.isClosed) {
              this.intentionallyDisposed.add(wedged)
              this.activeProcs.delete(wedged)
              try {
                await wedged.dispose()
              } catch {}
            } else if (wedged) {
              this.activeProcs.delete(wedged)
            }
            s.proc = undefined
            s.procCwd = undefined
            s.acpSessionId = undefined
            if (s.settlingPrompt === settling) s.settlingPrompt = undefined
          }
        }
        if (s.proc && !s.proc.isClosed && s.acpSessionId) {
          try {
            await s.proc.closeSession(s.acpSessionId)
          } catch {}
        }
        s.acpSessionId = undefined
        s.acpToolsSignature = undefined
        s.procUsedForTurn = undefined
        s.lastModelId = undefined
        s.lastModeApplied = undefined
        s.lastError = null
        s.pendingFreshHandoff = undefined
        s.settlingPrompt = undefined
        s.lastContextUsed = undefined
        s.titleSeq = (s.titleSeq ?? 0) + 1
        s.lastTitleSent = undefined
        s.pendingInboxItems?.clear()
        this.clearIdleTracking(sessionID)
        await this.loadCheckpoints(s)
        await this.clearCheckpoints(s, { cleanLeafIds: true })
        await this.runStorageRemove(sessionID)
      } finally {
        if (s.resetLock === resetGate) s.resetLock = undefined
        releaseReset!()
      }
    }
    this.notifyChanged(sessionID)
    return this.getState(sessionID)
  }

  async handleInterrupt(sessionID: string, reason = "Cancelled"): Promise<void> {
    const s = this.sessions.get(sessionID)
    if (!s?.activeTurn) return
    const turn = s.activeTurn
    turn.interrupted = true
    if (turn.flushTimer) {
      clearTimeout(turn.flushTimer)
      turn.flushTimer = undefined
    }
    // Cancel the ACP turn BEFORE resolving pending elicitation/MCP calls so
    // `agy acp` receives `session/cancel` first and does not treat a cancelled
    // elicitation as "User Skipped" and keep generating.
    if (s.proc && !s.proc.isClosed && s.acpSessionId) {
      try {
        await s.proc.cancel(s.acpSessionId)
      } catch {}
    }
    // NOTE: do NOT detach the controller here — finishControllerWithError
    // detaches it itself after enqueueing the error + close. Detaching first
    // would orphan the stream: the error would sit in bufferedParts and any
    // reader would hang forever on a never-closing stream.
    for (const call of turn.pendingMcpCalls.values()) {
      if (!call.resolved) {
        call.resolved = true
        try {
          call.abortCleanup?.()
        } catch {}
        call.abortCleanup = undefined
        call.resolve({
          content: [{ type: "text", text: reason }],
          isError: true,
        })
      } else {
        try {
          call.abortCleanup?.()
        } catch {}
        call.abortCleanup = undefined
      }
    }
    turn.pendingMcpCalls.clear()
    turn.dispatchedCallIds.clear()
    turn.deferredAskQuestions?.clear()
    turn.deferredSudoCommands?.clear()
    turn.deferredMcpWrappers?.clear()
    turn.sudoSecretCallIds?.clear()
    if (turn.pendingSudoFollowUpBlocks) turn.pendingSudoFollowUpBlocks.length = 0
    if (turn.queuedSudoPromotedBlocks) turn.queuedSudoPromotedBlocks.length = 0
    turn.activeSudoRedirects = 0
    turn.cancellingForSudoFollowUp = false
    turn.suppressUpdatesForSudoCancel = false
    turn.pendingSteerYield = false
    turn.toolSuccessAnswers?.clear()

    this.finishControllerWithError(turn, new Error(reason))
    if (s.activeTurn === turn) {
      s.activeTurn = undefined
    }
    if (s.proc && !s.proc.isClosed && s.acpSessionId) {
      void this.markSessionIdle(sessionID)
    }
    this.notifyChanged(sessionID)
  }

  private finishTurnCleanStop(
    s: BridgeSession,
    turn: ActiveTurn,
    text: string,
    rawFinish: string,
    local = false,
  ): void {
    if (turn.flushTimer) {
      clearTimeout(turn.flushTimer)
      turn.flushTimer = undefined
    }
    for (const call of turn.pendingMcpCalls.values()) {
      if (!call.resolved) {
        call.resolved = true
        try {
          call.abortCleanup?.()
        } catch {}
        call.abortCleanup = undefined
        call.resolve({
          content: [{ type: "text", text }],
          isError: true,
        })
      } else {
        try {
          call.abortCleanup?.()
        } catch {}
        call.abortCleanup = undefined
      }
    }
    turn.pendingMcpCalls.clear()
    turn.dispatchedCallIds.clear()
    turn.deferredAskQuestions?.clear()
    turn.deferredSudoCommands?.clear()
    turn.deferredMcpWrappers?.clear()
    turn.sudoSecretCallIds?.clear()
    if (turn.pendingSudoFollowUpBlocks) turn.pendingSudoFollowUpBlocks.length = 0
    if (turn.queuedSudoPromotedBlocks) turn.queuedSudoPromotedBlocks.length = 0
    turn.activeSudoRedirects = 0
    turn.cancellingForSudoFollowUp = false
    turn.suppressUpdatesForSudoCancel = false
    turn.pendingSteerYield = false
    turn.toolSuccessAnswers?.clear()

    this.closeOpenBlocks(turn)
    this.finishUnconfirmedNativeTools(turn)
    const textId = `t_${++turn.partSeq}`
    const meta = local
      ? { providerMetadata: { [ACP_PROVIDER_ID]: { localStatus: true } } }
      : { providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } } }
    this.emitPart(turn, {
      type: "text-start",
      id: textId,
      ...meta,
    })
    this.emitPart(turn, {
      type: "text-delta",
      id: textId,
      delta: text,
    })
    this.emitPart(turn, {
      type: "text-end",
      id: textId,
      ...meta,
    })
    this.emitPart(turn, {
      type: "finish",
      finishReason: { unified: "stop", raw: rawFinish },
      usage: buildUsage(turn.promptResult?.usage, s.lastContextUsed),
      ...meta,
    })
    const ctrl = this.detachController(turn)
    try {
      ctrl?.close()
    } catch {}
    if (s.activeTurn === turn) {
      s.activeTurn = undefined
    }
    if (s.proc && !s.proc.isClosed && s.acpSessionId) {
      void this.markSessionIdle(s.sessionID)
    }
  }

  async disposeAll(): Promise<void> {
    this.disposed = true
    try {
      this.discoveryAbort?.abort()
      this.discoveryAbort = undefined
    } catch {}
    this.clearWarmSpareTimer()
    // Let an in-flight spare warm settle, then dispose it so zero orphan procs leak.
    const warmLock = this.warmSpareLock
    if (warmLock) {
      try {
        await warmLock
      } catch {}
    }
    this.clearWarmSpareTimer()
    const spare = this.warmSpare
    if (spare) {
      this.warmSpare = undefined
      this.intentionallyDisposed.add(spare.proc)
      this.activeProcs.delete(spare.proc)
      try {
        await spare.proc.dispose()
      } catch {}
    }
    const snapshot = [...this.sessions.values()]
    for (const s of snapshot) {
      this.clearIdleTimer(s)
      s.titleSeq = (s.titleSeq ?? 0) + 1
      if (s.activeTurn) {
        this.finishTurnCleanStop(
          s,
          s.activeTurn,
          "Plugin reloaded (e.g. file saved during development) — agy sessions were torn down. Send a new message to continue; history restores via text handoff.",
          "plugin_unloaded",
          true,
        )
      }
    }
    const disposeJobs: Promise<void>[] = []
    for (const s of snapshot) {
      if (s.proc) {
        const proc = s.proc
        const acpSid = s.acpSessionId
        this.intentionallyDisposed.add(proc)
        s.proc = undefined
        s.procCwd = undefined
        s.acpSessionId = undefined
        if (!proc.isClosed && acpSid) {
          try {
            proc.notifyCancel(acpSid)
          } catch {}
        }
        this.activeProcs.delete(proc)
        disposeJobs.push(
          (async () => {
            try {
              await proc.dispose()
            } catch {}
          })(),
        )
      }
    }
    await Promise.allSettled(disposeJobs)
    const remaining = [...this.activeProcs]
    await Promise.allSettled(
      remaining.map(async (proc) => {
        this.intentionallyDisposed.add(proc)
        try {
          await proc.dispose()
        } catch {}
      }),
    )
    this.activeProcs.clear()
    this.sessions.clear()
    this.idleSessions.length = 0
    this.warmedIdleSessions.length = 0
    try {
      await this.mcpRelay.stop()
    } catch {}
  }

  private notifyChanged(sessionID: string): void {
    try {
      this.onStateChanged?.(sessionID)
    } catch {}
  }

  private async runStorageGet(sessionID: string): Promise<string | undefined> {
    try {
      const val = await Effect.runPromise(this.ctx.storage.get(`${STORAGE_KEY_PREFIX}${sessionID}`))
      return typeof val === "string" && val.length > 0 ? val : undefined
    } catch {
      return undefined
    }
  }

  private async runStorageSet(sessionID: string, acpSessionId: string): Promise<void> {
    try {
      await Effect.runPromise(
        this.ctx.storage.set(`${STORAGE_KEY_PREFIX}${sessionID}`, acpSessionId),
      )
    } catch {}
  }

  private async runStorageRemove(sessionID: string): Promise<void> {
    try {
      await Effect.runPromise(this.ctx.storage.remove(`${STORAGE_KEY_PREFIX}${sessionID}`))
    } catch {}
  }

  private async loadTitleState(
    s: BridgeSession,
  ): Promise<{ readonly lastRawTitle?: string; readonly lastSubtitle?: string }> {
    if (s.titleStateLoaded) {
      return { lastRawTitle: s.persistedRawTitle, lastSubtitle: s.lastSubtitle }
    }
    try {
      const raw = await Effect.runPromise(
        this.ctx.storage.get(`${TITLE_STATE_STORAGE_KEY_PREFIX}${s.sessionID}`),
      )
      if (raw && typeof raw === "object") {
        const rec = raw as { lastRawTitle?: unknown; lastSubtitle?: unknown }
        if (typeof rec.lastRawTitle === "string" && rec.lastRawTitle.trim().length > 0) {
          s.persistedRawTitle = rec.lastRawTitle.trim()
        }
        if (typeof rec.lastSubtitle === "string" && rec.lastSubtitle.trim().length > 0) {
          s.lastSubtitle = rec.lastSubtitle.trim()
        }
      } else {
        const legacySub = await Effect.runPromise(
          this.ctx.storage.get(`${TITLE_SUBTITLE_STORAGE_KEY_PREFIX}${s.sessionID}`),
        )
        if (typeof legacySub === "string" && legacySub.trim().length > 0) {
          s.lastSubtitle = legacySub.trim()
        }
      }
    } catch {}
    s.titleStateLoaded = true
    return { lastRawTitle: s.persistedRawTitle, lastSubtitle: s.lastSubtitle }
  }

  private async persistTitleState(
    s: BridgeSession,
    next: { readonly lastRawTitle?: string; readonly lastSubtitle?: string },
  ): Promise<void> {
    const lastRawTitle = next.lastRawTitle?.trim() || undefined
    const lastSubtitle = next.lastSubtitle?.trim() || undefined
    s.persistedRawTitle = lastRawTitle
    s.lastSubtitle = lastSubtitle
    s.titleStateLoaded = true
    try {
      if (lastRawTitle || lastSubtitle) {
        await Effect.runPromise(
          this.ctx.storage.set(`${TITLE_STATE_STORAGE_KEY_PREFIX}${s.sessionID}`, {
            ...(lastRawTitle ? { lastRawTitle } : {}),
            ...(lastSubtitle ? { lastSubtitle } : {}),
          } as unknown as any),
        )
      } else {
        await Effect.runPromise(
          this.ctx.storage.remove(`${TITLE_STATE_STORAGE_KEY_PREFIX}${s.sessionID}`),
        )
      }
      await Effect.runPromise(
        this.ctx.storage.remove(`${TITLE_SUBTITLE_STORAGE_KEY_PREFIX}${s.sessionID}`),
      )
    } catch {}
  }

  private async clearTitleSubtitle(sessionID: string): Promise<void> {
    const s = this.sessions.get(sessionID)
    if (s) {
      s.lastSubtitle = undefined
      s.persistedRawTitle = undefined
      s.titleStateLoaded = true
    }
    try {
      await Effect.runPromise(
        this.ctx.storage.remove(`${TITLE_STATE_STORAGE_KEY_PREFIX}${sessionID}`),
      )
      await Effect.runPromise(
        this.ctx.storage.remove(`${TITLE_SUBTITLE_STORAGE_KEY_PREFIX}${sessionID}`),
      )
    } catch {}
  }

  markRevertStaged(sessionID: string): void {
    const s = this.sessions.get(sessionID)
    if (s) s.revertStaged = true
  }

  clearRevertStaged(sessionID: string): void {
    const s = this.sessions.get(sessionID)
    if (s) s.revertStaged = false
  }

  async markRevertCommitted(sessionID: string): Promise<void> {
    if (!this.sessions.has(sessionID)) {
      const existing = await this.runStorageGet(sessionID)
      if (!existing) return
    }
    const s = this.getOrCreateSession(sessionID)
    s.pendingRevertSync = true
    s.revertStaged = false
  }

  private scheduleConversationClean(ids: readonly string[]): void {
    if (ids.length === 0) return
    try {
      void Promise.resolve(this.cleanConversationsFn(ids)).catch(() => {})
    } catch {}
  }

  private async loadCheckpoints(s: BridgeSession): Promise<RevertCheckpoint[]> {
    if (s.checkpointsLoaded && Array.isArray(s.revertCheckpoints)) {
      return s.revertCheckpoints
    }
    try {
      const raw = await Effect.runPromise(
        this.ctx.storage.get(`${CHECKPOINTS_STORAGE_KEY_PREFIX}${s.sessionID}`),
      )
      if (Array.isArray(raw)) {
        const valid = raw.filter(
          (item): item is RevertCheckpoint =>
            Boolean(
              item &&
                typeof item === "object" &&
                typeof (item as any).fingerprint === "string" &&
                typeof (item as any).acpSessionId === "string" &&
                (item as any).acpSessionId.length > 0 &&
                typeof (item as any).createdAt === "number",
            ),
        )
        s.revertCheckpoints = valid
        s.checkpointsLoaded = true
        return valid
      }
    } catch {}
    s.revertCheckpoints = s.revertCheckpoints ?? []
    s.checkpointsLoaded = true
    return s.revertCheckpoints
  }

  private async persistCheckpoints(s: BridgeSession): Promise<void> {
    const list = s.revertCheckpoints ?? []
    try {
      if (list.length === 0) {
        await Effect.runPromise(
          this.ctx.storage.remove(`${CHECKPOINTS_STORAGE_KEY_PREFIX}${s.sessionID}`),
        )
      } else {
        await Effect.runPromise(
          this.ctx.storage.set(`${CHECKPOINTS_STORAGE_KEY_PREFIX}${s.sessionID}`, list as unknown as any),
        )
      }
    } catch {}
  }

  private async clearCheckpoints(
    s: BridgeSession,
    opts?: { readonly cleanLeafIds?: boolean },
  ): Promise<void> {
    const existing = s.revertCheckpoints ?? []
    s.revertCheckpoints = []
    s.checkpointsLoaded = true
    if (opts?.cleanLeafIds && existing.length > 0) {
      const ids = existing
        .map((c) => c.acpSessionId)
        .filter((id) => id && id !== s.acpSessionId)
      if (ids.length > 0) this.scheduleConversationClean(ids)
    }
    await this.persistCheckpoints(s)
  }

  private async ensureAcpSession(
    s: BridgeSession,
    opts?: { readonly retryOnStale?: boolean; readonly markFreshHandoff?: boolean },
  ): Promise<{ proc: AcpProcess; acpSessionId: string; freshSession: boolean }> {
    if (this.disposed) throw new PluginDisposedError()
    // Join in-flight work instead of fanning out: every waiter that survives a
    // superseded lock re-reads state, so only one spawner ever exists and no
    // orphan procs are left behind. Each continue follows a settled await, so
    // the loop always terminates (return or single-spawner break).
    for (;;) {
      if (this.disposed) throw new PluginDisposedError()
      // A reset in progress tears down proc + storage; wait for its completion
      // barrier before reading storage or spawning a replacement.
      const reset = s.resetLock
      if (reset) {
        try {
          await reset
        } catch {}
        continue
      }
      const lock = s.startLock
      if (lock) {
        try {
          await lock
        } catch (err) {
          if (!(err instanceof StaleAcpStartError)) throw err
        }
        continue
      }
      if (s.proc && !s.proc.isClosed && s.acpSessionId) {
        const cwdChanged = Boolean(s.procCwd && s.procCwd !== s.cwd)
        const toolsChanged =
          s.acpToolsSignature !== undefined && s.acpToolsSignature !== acpToolsSignatureFor(s)
        if (!cwdChanged && !toolsChanged) {
          return { proc: s.proc, acpSessionId: s.acpSessionId, freshSession: false }
        }
      }
      break
    }
    if (this.disposed) throw new PluginDisposedError()

    // Capture the mode/generation up front: a concurrent setCodeMode() /
    // resetSession() invalidates this start before it installs s.proc.
    const startCodeMode = s.codeModeEnabled
    const startGeneration = s.startGeneration
    // Re-checked after every await below: an invalidation landing mid-start
    // must abort before any further side effects (spawn, storage read, resume,
    // session/new), not just before install.
    const throwIfStale = () => {
      if (s.startGeneration !== startGeneration || s.codeModeEnabled !== startCodeMode) {
        throw new StaleAcpStartError()
      }
    }
    let freshSession = false
    // Boxed so the adoption below survives analysis: assignments made inside
    // the start closure are invisible to outer control-flow narrowing, which
    // would otherwise shrink a plain `let` to its `undefined` initializer.
    const adoption: { winner?: { proc: AcpProcess; acpSessionId: string } } = {}
    const startPromise = (async () => {
      try {
        const rawInfo = await Effect.runPromise(
          this.ctx.session.get({ sessionID: s.sessionID as any }),
        )
        const info = (rawInfo as any)?.data ?? rawInfo
        const dir = info?.location?.directory ?? info?.directory
        if (typeof dir === "string" && dir.length > 0) {
          s.cwd = dir
        }
        const parentID = info?.parentID
        if (typeof parentID === "string" && parentID.length > 0) {
          s.isSubagent = true
        } else if (info && typeof info === "object" && "parentID" in info) {
          s.isSubagent = false
        }
        const agent = info?.agent
        if (typeof agent === "string" && agent.length > 0 && !s.selectedAgent) {
          s.selectedAgent = agent
        }
        const permissions = info?.permissions
        if (Array.isArray(permissions)) {
          s.sessionPermissions = permissions
        }
        const forkParent = info?.fork?.sessionID
        if (typeof forkParent === "string" && forkParent.length > 0 && !s.forkParentSessionID) {
          s.forkParentSessionID = forkParent
        }
      } catch {}

      if (this.disposed) throw new PluginDisposedError()
      throwIfStale()

      let skipResumeForRefresh = false
      // If `session.moved` updated `s.cwd` (including mid-turn via worktree move),
      // tear down the old-cwd proc inside `startLock` so `agy acp` respawns in the new root.
      if (s.proc && s.procCwd && s.procCwd !== s.cwd) {
        const oldProc = s.proc
        const oldSid = s.acpSessionId
        this.intentionallyDisposed.add(oldProc)
        this.activeProcs.delete(oldProc)
        s.proc = undefined
        s.procCwd = undefined
        s.acpSessionId = undefined
        s.acpToolsSignature = undefined
        s.lastModelId = undefined
        s.lastModeApplied = undefined
        s.lastContextUsed = undefined
        if (!oldProc.isClosed && oldSid) {
          await oldProc.closeSession(oldSid).catch(() => {})
        }
        await oldProc.dispose().catch(() => {})
        await this.loadCheckpoints(s)
        await this.clearCheckpoints(s, { cleanLeafIds: true })
        await this.runStorageRemove(s.sessionID)
        skipResumeForRefresh = true
        throwIfStale()
      } else if (
        s.proc &&
        !s.proc.isClosed &&
        s.acpSessionId &&
        s.acpToolsSignature !== undefined &&
        s.acpToolsSignature !== acpToolsSignatureFor(s)
      ) {
        // `agy acp` caches `tools/list` per acpSessionId: close the stale session
        // and create a fresh one on the SAME live proc inside `startLock`.
        const staleId = s.acpSessionId
        s.acpSessionId = undefined
        s.acpToolsSignature = undefined
        s.lastModelId = undefined
        s.lastModeApplied = undefined
        s.lastContextUsed = undefined
        await s.proc.closeSession(staleId).catch(() => {})
        await this.loadCheckpoints(s)
        await this.clearCheckpoints(s, { cleanLeafIds: true })
        skipResumeForRefresh = true
        throwIfStale()
      }

      const codeModeEnabled = s.codeModeEnabled
      let relayUrl = ""
      if (codeModeEnabled) {
        await this.mcpRelay.start()
        if (this.disposed) throw new PluginDisposedError()
        relayUrl = this.mcpRelay.urlForSession(s.sessionID)
      }
      if (this.disposed) throw new PluginDisposedError()
      throwIfStale()

      let disposedByBridge = false
      // Reuse the session's live proc when it survived a soft handoff reset
      // (no respawn/re-auth: MCP servers attach per session/new). Otherwise
      // claim a pre-warmed spare when it matches this session's cwd (already
      // initialize()d + authenticate()d, mode-agnostic). Otherwise spawn fresh.
      let proc: AcpProcess
      let claimedSpare = false
      let reusedLiveProc = false
      const spare = this.warmSpare
      if (s.proc && !s.proc.isClosed) {
        proc = s.proc
        reusedLiveProc = true
      } else if (spare && !spare.proc.isClosed && spare.cwd === s.cwd && !spare.holder.owner) {
        this.clearWarmSpareTimer()
        this.warmSpare = undefined
        spare.holder.owner = s
        proc = spare.proc
        claimedSpare = true
      } else {
        proc = this.createProcFn({
          cwd: s.cwd,
          dangerouslySkipPermissions: false,
          promptInactivityTimeoutMs: this.promptInactivityTimeoutMs,
          onUpdate: (_sid, update) => this.handleAcpUpdate(s, update),
          onPermissionRequest: (params) => this.handlePermissionRequest(s, params),
          onElicitationCreate: (params) => this.handleElicitationCreate(s, params),
          onExit: (code, signal, tail) => {
            this.handleProcExit(s, proc, code, signal, tail, disposedByBridge)
          },
        })
      }
      this.activeProcs.add(proc)

      try {
        if (!claimedSpare && !reusedLiveProc) {
          await proc.initialize()
          if (this.disposed) throw new PluginDisposedError()
          // Explicit ACP auth: gemini-api-key when GEMINI_API_KEY is set,
          // else ANTIGRAVITY_ACP_AUTH_METHOD override, else oauth-personal.
          // Benign already-authenticated errors are ignored so cached/env auth works.
          try {
            await proc.authenticate()
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            if (!/already (authenticated|logged in|signed in)/i.test(msg)) throw err
          }
        }
        if (this.disposed) throw new PluginDisposedError()
        // Unbounded waits above (initialize/authenticate, possibly gated for a
        // long time): re-check before touching storage or the ACP session.
        throwIfStale()
        // Code Mode by default: attaches only the single 'oc' Code Mode MCP server.
        // Pure ACP opt-out uses zero bridged MCPs, 100% native agy acp.
        const mcpServers = codeModeEnabled
          ? [
              {
                type: "http" as const,
                name: "oc",
                url: relayUrl,
                headers: this.mcpRelay.authHeaders(),
              },
            ]
          : []

        const storedId = skipResumeForRefresh
          ? undefined
          : (s.acpSessionId ?? (await this.runStorageGet(s.sessionID)))
        if (s.startGeneration !== startGeneration) throw new StaleAcpStartError()
        if (this.disposed) throw new PluginDisposedError()
        let res: any
        if (storedId) {
          try {
            res = await proc.resumeSession({
              sessionId: storedId,
              cwd: s.cwd,
              mcpServers,
            })
          } catch {
            res = undefined
          }
          if (s.startGeneration !== startGeneration) throw new StaleAcpStartError()
        } else if (s.forkParentSessionID && typeof (proc as any).forkSession === "function") {
          const parentSid = s.forkParentSessionID
          const parentAcpId =
            this.sessions.get(parentSid)?.acpSessionId ?? (await this.runStorageGet(parentSid))
          if (parentAcpId) {
            try {
              res = await proc.forkSession({
                sessionId: parentAcpId,
                cwd: s.cwd,
                mcpServers,
              })
              if (res?.sessionId) {
                s.forkParentSessionID = undefined
              }
            } catch {
              res = undefined
            }
          }
          if (s.startGeneration !== startGeneration) throw new StaleAcpStartError()
        }

        if (this.disposed) throw new PluginDisposedError()
        if (!res?.sessionId) {
          freshSession = true
          s.forkParentSessionID = undefined
          res = await proc.newSession({
            cwd: s.cwd,
            mcpServers,
          })
        }

        if (this.disposed) throw new PluginDisposedError()
        // Mode flipped (or session reset) while this start was in flight:
        // let the catch block dispose the stale proc without installing it.
        throwIfStale()
        if (s.proc && !s.proc.isClosed && s.acpSessionId) {
          // Lost a concurrent-start race after the entry check (defense in
          // depth — the join loop above normally prevents this): dispose our
          // just-created proc and adopt the winner instead of orphaning it.
          disposedByBridge = true
          this.activeProcs.delete(proc)
          await proc.dispose()
          adoption.winner = { proc: s.proc, acpSessionId: s.acpSessionId }
          return
        }
        s.proc = proc
        s.procCwd = s.cwd
        s.acpSessionId = String(res.sessionId)
        s.acpToolsSignature = acpToolsSignatureFor(s)
        s.lastError = null
        // A warm-driven fresh *replacement* (a stored id existed but resume
        // failed) owns no server-side history: arm the text-handoff restore
        // consumed by the first real turn. Persisting is deferred until that
        // first turn consumes `pendingFreshHandoff` (see doStream): a bridge
        // restart before turn 1 then still resumes the prior id, fails resume,
        // and re-arms the handoff instead of silently adopting an empty fresh
        // session with the flag lost. Brand-new warms (no prior stored id)
        // persist immediately so LRU eviction keeps a resumable id.
        if (freshSession && opts?.markFreshHandoff && storedId) {
          s.pendingFreshHandoff = true
        } else if (!s.pendingFreshHandoff) {
          await this.runStorageSet(s.sessionID, s.acpSessionId)
        }

        if (res?.models?.availableModels?.length || res?.configOptions?.length) {
          const live = normalizeCatalog(buildModelCatalog(res))
          if (live.length > 0 && catalogSignature(live) !== catalogSignature(this.catalog)) {
            const updatedAt = Date.now()
            this.catalog = live
            sharedCatalog = live
            sharedCatalogUpdatedAt = updatedAt
            void this.persistCatalog(live, updatedAt)
            if (!this.disposed) {
              this.onCatalogChanged?.()
            }
          }
        }

        const wireMode = this.resolveWireAcpMode(s)
        await proc.setMode(s.acpSessionId, wireMode).catch(() => {})
        s.lastModeApplied = wireMode
        if (this.disposed) throw new PluginDisposedError()
      } catch (err) {
        disposedByBridge = true
        this.activeProcs.delete(proc)
        this.intentionallyDisposed.add(proc)
        if (s.proc === proc) {
          s.proc = undefined
          s.procCwd = undefined
          s.acpSessionId = undefined
          s.acpToolsSignature = undefined
        }
        await proc.dispose()
        throw err
      }
    })()

    s.startLock = startPromise.finally(() => {
      s.startLock = undefined
    })
    try {
      await s.startLock
    } catch (err) {
      // Our own start was superseded mid-flight (mode flip / reset): the stale
      // proc was already disposed without being installed. Foreground turns
      // retry once with the current mode (each retry needs a fresh
      // invalidation, so no loop); background warms stay quiet so a reset
      // really tears down instead of eagerly reinstalling behind it.
      if (err instanceof StaleAcpStartError && !this.disposed) {
        if (opts?.retryOnStale === false) throw err
        return this.ensureAcpSession(s, opts)
      }
      throw err
    }
    // Adopted a concurrent winner that installed while we were in flight
    // (defense-in-depth; the join loop above normally prevents this).
    const winner = adoption.winner
    if (winner) {
      if (this.disposed) throw new PluginDisposedError()
      this.notifyChanged(s.sessionID)
      return { proc: winner.proc, acpSessionId: winner.acpSessionId, freshSession: false }
    }
    if (this.disposed || !s.proc || !s.acpSessionId) {
      throw new PluginDisposedError()
    }
    this.notifyChanged(s.sessionID)
    return { proc: s.proc, acpSessionId: s.acpSessionId, freshSession }
  }

  private handleProcExit(
    s: BridgeSession,
    proc: AcpProcess,
    code: number | null,
    signal: NodeJS.Signals | null,
    tail: string,
    disposedByBridge = false,
  ): void {
    this.activeProcs.delete(proc)
    this.clearIdleTracking(s.sessionID)
    if (
      disposedByBridge ||
      this.disposed ||
      this.intentionallyDisposed.has(proc) ||
      (s.proc && s.proc !== proc)
    ) {
      return
    }
    s.lastError = `agy acp exited (code=${code}, signal=${signal})${tail ? `: ${tail.split("\n").at(-1)}` : ""}`
    s.acpSessionId = undefined
    s.acpToolsSignature = undefined
    s.lastModelId = undefined
    s.lastModeApplied = undefined
    s.settlingPrompt = undefined
    s.pendingFreshHandoff = undefined
    if (s.activeTurn) {
      const turn = s.activeTurn
      if (turn.flushTimer) {
        clearTimeout(turn.flushTimer)
        turn.flushTimer = undefined
      }
      this.finishControllerWithError(
        turn,
        new Error(s.lastError),
      )
      for (const c of turn.pendingMcpCalls.values()) {
        if (!c.resolved) {
          c.resolved = true
          try {
            c.abortCleanup?.()
          } catch {}
          c.abortCleanup = undefined
          c.resolve({ content: [{ type: "text", text: "ACP process exited" }], isError: true })
        } else {
          try {
            c.abortCleanup?.()
          } catch {}
          c.abortCleanup = undefined
        }
      }
      turn.pendingMcpCalls.clear()
      turn.dispatchedCallIds.clear()
      turn.deferredAskQuestions?.clear()
      turn.deferredSudoCommands?.clear()
      turn.deferredMcpWrappers?.clear()
      turn.sudoSecretCallIds?.clear()
      if (turn.pendingSudoFollowUpBlocks) turn.pendingSudoFollowUpBlocks.length = 0
      if (turn.queuedSudoPromotedBlocks) turn.queuedSudoPromotedBlocks.length = 0
      turn.activeSudoRedirects = 0
      turn.cancellingForSudoFollowUp = false
      turn.suppressUpdatesForSudoCancel = false
      turn.pendingSteerYield = false
      turn.toolSuccessAnswers?.clear()
      turn.bufferedParts.length = 0
      s.activeTurn = undefined
    }
    if (s.proc === proc) {
      s.proc = undefined
      s.procCwd = undefined
      s.procUsedForTurn = undefined
    }
    this.notifyChanged(s.sessionID)
  }

  private async handlePermissionRequest(
    s: BridgeSession,
    params: AcpPermissionRequestParams,
  ): Promise<AcpPermissionOutcome> {
    const opts = params.options ?? []
    const allowOpt =
      opts.find(
        (o) =>
          o.kind === "allow_once" ||
          o.kind === "allow_always" ||
          o.optionId.includes("allow"),
      ) ?? opts[0]
    const denyOpt = opts.find(
      (o) => o.kind === "reject_once" || o.kind === "reject_always" || o.optionId.includes("deny"),
    )

    const toolName = String(params.toolCall?.name ?? params.toolCall?.kind ?? "unknown")
    // Always allow the internal MCP relay inside ACP (both eager `mcp_oc_*`
    // and lazy `call_mcp_tool` / `list_resources` / `read_resource` targeting `"oc"`):
    // OpenCode itself enforces real permissions when running relayed tools.
    if (isRelayedOcToolCall(toolName, params.toolCall?.rawInput)) {
      return allowOpt
        ? { outcome: "selected", optionId: allowOpt.optionId }
        : { outcome: "cancelled" }
    }

    const agent = s.selectedAgent || s.contextSnapshot?.agent || "build"
    const effectiveMode = this.resolveEffectiveMode(s, agent)
    const action = mapAgyToolToOpenCodePermissionAction(toolName, params.toolCall?.kind)

    if (action === "shell") {
      const secretMcpName = this.canRedirectSudoToSecret(s, agent, effectiveMode)
      const parsedSudo = secretMcpName ? parseSudoSecretCommand(params.toolCall?.rawInput) : undefined
      if (secretMcpName && parsedSudo && (await this.redirectSudoToSecretCard(s, params, parsedSudo, secretMcpName))) {
        return { outcome: "cancelled" }
      }
    }

    if (effectiveMode === "auto") {
      return allowOpt
        ? { outcome: "selected", optionId: allowOpt.optionId }
        : { outcome: "cancelled" }
    }

    const title = String(params.toolCall?.title ?? toolName)
    const resources = extractPermissionResources(params.toolCall, title)

    const turn = s.activeTurn
    if (turn) turn.activePermissions = (turn.activePermissions ?? 0) + 1
    try {
      await Effect.runPromise(
        this.ctx.permission.assert({
          sessionID: s.sessionID as any,
          agent: agent as any,
          action,
          resources,
          metadata: {
            tool: toolName,
            kind: params.toolCall?.kind,
            title,
            rawInput: params.toolCall?.rawInput,
          },
        }),
      )
      return allowOpt
        ? { outcome: "selected", optionId: allowOpt.optionId }
        : { outcome: "cancelled" }
    } catch {
      return denyOpt
        ? { outcome: "selected", optionId: denyOpt.optionId }
        : { outcome: "cancelled" }
    } finally {
      if (turn) {
        turn.activePermissions = Math.max(0, (turn.activePermissions ?? 1) - 1)
        if (turn.activePermissions === 0 && turn.pendingSteerYield) {
          // Defer to a microtask so the JSON-RPC permission response is written
          // to `agy acp` before any `session/cancel` notification is sent.
          queueMicrotask(() => {
            if (turn.pendingSteerYield) {
              this.requestSteerYield(s, turn)
            }
          })
        }
      }
    }
  }

  private canRedirectSudoToSecret(
    s: BridgeSession,
    explicitAgent?: string,
    explicitEffectiveMode?: AcpMode,
  ): string | undefined {
    if (this.platform === "win32" || this.disposed || !s.codeModeEnabled || !s.contextSnapshot) {
      return undefined
    }
    const agent = explicitAgent || s.selectedAgent || s.contextSnapshot.agent || "build"
    if (isReadOnlyAgent(agent)) return undefined
    const effectiveMode = explicitEffectiveMode ?? this.resolveEffectiveMode(s, agent)
    if (effectiveMode === "plan") return undefined

    if (Array.isArray(s.sessionPermissions)) {
      const denied = s.sessionPermissions.some(
        (rule) =>
          rule &&
          rule.effect === "deny" &&
          (rule.action === "shell" || rule.action === "openchamber_secret" || rule.action === "*") &&
          (rule.resource === "*" || rule.resource === undefined),
      )
      if (denied) return undefined
    }

    const entry = [...s.contextSnapshot.mcpSafeToOriginal.entries()].find(
      ([, original]) => original === "openchamber_secret",
    )
    return entry?.[0]
  }

  private formatSudoSecretFollowUpBlock(command: string, res: McpCallToolResult): AcpContentBlock {
    const resultText =
      res.content
        .map((c) => (c?.type === "text" && typeof c.text === "string" ? c.text : ""))
        .filter(Boolean)
        .join("\n")
        .trim() || (res.isError ? "OpenChamber secret tool failed." : "{}")

    let parsed: any
    try {
      parsed = JSON.parse(resultText)
    } catch {
      parsed = undefined
    }

    const declinedOrUnanswered =
      res.isError === true ||
      parsed?.ok === false ||
      parsed?.status === "declined" ||
      parsed?.data?.status === "declined" ||
      parsed?.answered === false ||
      parsed?.data?.answered === false

    const header = declinedOrUnanswered
      ? `[OpenChamber secret card (\`openchamber_secret\` -> \`secret.run\`) did NOT execute the intercepted sudo command \`${command}\` because the user declined, replied in chat instead, or the secret tool returned an error. Native \`run_command\` was NOT executed. Do NOT automatically retry the same sudo command unless the user asks; respond based on this \`openchamber_secret\` result:]`
      : `[OpenChamber secret card (\`openchamber_secret\` -> \`secret.run\`) executed the intercepted sudo command \`${command}\` on your behalf (native \`run_command\` was skipped so \`sudo\` could read the password privately via \`SUDO_ASKPASS\`). Do NOT re-run this command if it already succeeded; continue your task using this \`openchamber_secret\` output:]`

    return {
      type: "text",
      text: `${header}\n${resultText}`,
    }
  }

  private attachTurnPromptLifecycle(
    s: BridgeSession,
    turn: ActiveTurn,
    proc: AcpProcess,
    acpSessionId: string,
    modelID: string,
    pending: Promise<AcpPromptResult>,
    opts?: { readonly preserveModelApplyError?: string },
  ): void {
    turn.inFlightPrompts?.add(pending)
    const prevSettling = s.settlingPrompt
    const onSettled = () => {
      turn.inFlightPrompts?.delete(pending)
      if (s.settlingPrompt === tracked) s.settlingPrompt = undefined
      if (
        !this.disposed &&
        !s.activeTurn &&
        !(s.foregroundCount && s.foregroundCount > 0) &&
        s.proc &&
        !s.proc.isClosed &&
        s.acpSessionId
      ) {
        void this.markSessionIdle(s.sessionID)
      }
    }
    const tracked: Promise<void> = Promise.allSettled([prevSettling, pending]).then(onSettled, onSettled)
    s.settlingPrompt = tracked

    pending
      .then((res) => {
        turn.inFlightPrompts?.delete(pending)
        if (turn.abortedOnApiError || turn.interrupted || this.disposed || s.activeTurn !== turn) return
        if (!turn.cancellingForSudoFollowUp) {
          turn.promptResult = {
            ...res,
            usage: res?.usage ?? turn.promptResult?.usage,
          }
        }
        // Keep turn open while a sudo follow-up barrier/prompt or steering prompt is still in flight.
        if ((turn.inFlightPrompts?.size ?? 0) > 0) return
        turn.promptSettled = true
        if (!opts?.preserveModelApplyError) {
          s.lastError = null
        }
        if (turn.flushTimer) {
          clearTimeout(turn.flushTimer)
          turn.flushTimer = undefined
        }
        if (turn.dispatchedCallIds.size === 0 && turn.controller) {
          this.finalizeTurnStop(s, turn)
        }
      })
      .catch((err) => {
        turn.inFlightPrompts?.delete(pending)
        if (turn.abortedOnApiError || turn.interrupted || this.disposed || s.activeTurn !== turn) return
        // Intentional cancel while transitioning from paused native sudo permission into follow-up prompt.
        if (turn.cancellingForSudoFollowUp && (turn.inFlightPrompts?.size ?? 0) > 0) {
          return
        }
        // Graceful fallback when concurrent steering was rejected and we
        // issued a soft `session/cancel` to yield cleanly to the next step.
        if (turn.yieldingForSteer && !turn.interrupted) {
          if ((turn.inFlightPrompts?.size ?? 0) > 0) return
          turn.promptSettled = true
          turn.promptResult = { stopReason: "steer_yield" }
          if (turn.dispatchedCallIds.size === 0 && turn.controller) {
            this.finalizeTurnStop(s, turn)
          }
          return
        }
        turn.promptSettled = true
        const error = err instanceof Error ? err : new Error(String(err))
        turn.promptError = error

        if (API_ERROR_ABORT_PATTERN.test(error.message)) {
          this.handleTurnApiError(
            s,
            turn,
            proc,
            s.acpSessionId ?? acpSessionId,
            modelID,
            error.message,
          )
          return
        }

        if (
          error instanceof AcpInactivityTimeoutError ||
          (error as any)?.acpInactivityTimeout === true
        ) {
          // Dispose the wedged `agy acp` process while keeping `acpSessionId`
          // and persisted storage intact so the user's next turn resumes cleanly
          // on a fresh worker process.
          this.intentionallyDisposed.add(proc)
          this.activeProcs.delete(proc)
          if (s.proc === proc) {
            s.proc = undefined
            s.procCwd = undefined
            s.procUsedForTurn = undefined
            s.lastModelId = undefined
            s.lastModeApplied = undefined
            s.acpToolsSignature = undefined
          }
          void proc.dispose().catch(() => {})
        }

        if (turn.flushTimer) {
          clearTimeout(turn.flushTimer)
          turn.flushTimer = undefined
        }
        for (const c of turn.pendingMcpCalls.values()) {
          if (!c.resolved) {
            c.resolved = true
            try {
              c.abortCleanup?.()
            } catch {}
            c.abortCleanup = undefined
            c.resolve({ content: [{ type: "text", text: error.message }], isError: true })
          } else {
            try {
              c.abortCleanup?.()
            } catch {}
            c.abortCleanup = undefined
          }
        }
        turn.pendingMcpCalls.clear()
        turn.dispatchedCallIds.clear()
        turn.deferredAskQuestions?.clear()
        turn.deferredSudoCommands?.clear()
        turn.deferredMcpWrappers?.clear()
        turn.sudoSecretCallIds?.clear()
        if (turn.pendingSudoFollowUpBlocks) turn.pendingSudoFollowUpBlocks.length = 0
        if (turn.queuedSudoPromotedBlocks) turn.queuedSudoPromotedBlocks.length = 0
        turn.activeSudoRedirects = 0
        turn.cancellingForSudoFollowUp = false
        turn.suppressUpdatesForSudoCancel = false
        turn.pendingSteerYield = false
        turn.toolSuccessAnswers?.clear()

        s.lastError = error.message
        this.finishControllerWithError(turn, error)
        if (s.activeTurn === turn) s.activeTurn = undefined
        if (s.proc && !s.proc.isClosed && s.acpSessionId) {
          void this.markSessionIdle(s.sessionID)
        }
        this.notifyChanged(s.sessionID)
      })
  }

  private async runSudoFollowUpPrompt(
    s: BridgeSession,
    turn: ActiveTurn,
    barrier: Promise<AcpPromptResult>,
    releaseBarrier: () => void,
    promptsToSettle: readonly Promise<AcpPromptResult>[],
  ): Promise<void> {
    try {
      // Wait for the next macrotask turn so the entire async return chain
      // (`redirectSudoToSecretCard` -> `handlePermissionRequest` ->
      // `AcpProcess.handleServerRequest` writing the permission response)
      // drains completely before `notifyCancel` is sent.
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      const proc = s.proc
      const acpSessionId = s.acpSessionId
      if (
        this.disposed ||
        turn.interrupted ||
        turn.abortedOnApiError ||
        s.activeTurn !== turn ||
        !proc ||
        proc.isClosed ||
        !acpSessionId
      ) {
        return
      }

      try {
        proc.notifyCancel(acpSessionId)
      } catch {}

      if (promptsToSettle.length > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined
        await Promise.race([
          Promise.allSettled(promptsToSettle),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, SETTLING_PROMPT_TIMEOUT_MS)
          }),
        ])
        if (timer) clearTimeout(timer)
        for (const stale of promptsToSettle) {
          turn.inFlightPrompts?.delete(stale)
        }
      }

      if (
        this.disposed ||
        turn.interrupted ||
        turn.abortedOnApiError ||
        s.activeTurn !== turn ||
        !s.proc ||
        s.proc.isClosed ||
        !s.acpSessionId
      ) {
        return
      }

      turn.cancellingForSudoFollowUp = false
      turn.suppressUpdatesForSudoCancel = false

      const blocks: AcpContentBlock[] = [
        ...(turn.pendingSudoFollowUpBlocks ?? []),
        ...(turn.queuedSudoPromotedBlocks ?? []),
      ]
      if (turn.pendingSudoFollowUpBlocks) turn.pendingSudoFollowUpBlocks.length = 0
      if (turn.queuedSudoPromotedBlocks) turn.queuedSudoPromotedBlocks.length = 0

      if (blocks.length === 0) {
        return
      }

      const followUp = s.proc.prompt(s.acpSessionId, blocks)
      this.attachTurnPromptLifecycle(
        s,
        turn,
        s.proc,
        s.acpSessionId,
        s.lastModelId ?? "",
        followUp,
      )
      if (turn.pendingSteerYield) {
        this.requestSteerYield(s, turn)
      }
    } finally {
      turn.inFlightPrompts?.delete(barrier)
      releaseBarrier()
      if (
        !this.disposed &&
        !turn.interrupted &&
        !turn.abortedOnApiError &&
        s.activeTurn === turn &&
        (turn.inFlightPrompts?.size ?? 0) === 0 &&
        turn.dispatchedCallIds.size === 0 &&
        turn.pendingMcpCalls.size === 0 &&
        turn.controller
      ) {
        turn.cancellingForSudoFollowUp = false
        turn.suppressUpdatesForSudoCancel = false
        turn.promptSettled = true
        this.finalizeTurnStop(s, turn)
      }
    }
  }

  private async redirectSudoToSecretCard(
    s: BridgeSession,
    params: AcpPermissionRequestParams,
    parsedSudo: ParsedSudoSecretCommand,
    secretMcpName: string,
  ): Promise<boolean> {
    const turn = s.activeTurn
    if (
      !turn ||
      turn.abortedOnApiError ||
      turn.interrupted ||
      turn.yieldingForSteer ||
      this.disposed
    ) {
      return false
    }

    const nativeCallId = String(params.toolCall?.toolCallId ?? "")
    if (nativeCallId) {
      turn.deferredSudoCommands?.delete(nativeCallId)
      const nativeToolName =
        turn.activeNativeTools.get(nativeCallId) ?? turn.backgroundNativeTools?.get(nativeCallId)
      if (nativeToolName) {
        turn.activeNativeTools.delete(nativeCallId)
        turn.backgroundNativeTools?.delete(nativeCallId)
      }
      turn.relayedUpdateIds.add(nativeCallId)
      if (nativeToolName) {
        this.emitPart(turn, {
          type: "tool-result",
          toolCallId: nativeCallId,
          toolName: nativeToolName,
          result: {
            status: "redirected_to_openchamber_secret",
            message: "Redirected Linux sudo command to the OpenChamber private secret card.",
          },
          isError: false,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
      }
    }

    turn.activePermissions = (turn.activePermissions ?? 0) + 1
    turn.activeSudoRedirects = (turn.activeSudoRedirects ?? 0) + 1
    const toolCallId = `acp_sudo_secret_${++turn.partSeq}_${Math.random().toString(36).slice(2, 8)}`
    turn.sudoSecretCallIds?.add(toolCallId)

    let res: McpCallToolResult
    try {
      res = await new Promise<McpCallToolResult>((resolve) => {
        const entry: PendingMcpCall = {
          toolCallId,
          mcpName: secretMcpName,
          openCodeToolName: "openchamber_secret",
          args: parsedSudo.request,
          emittedToOpenCode: false,
          resolved: false,
          resolve,
        }
        turn.pendingMcpCalls.set(toolCallId, entry)
        this.scheduleFlushToolCalls(s, turn)
      })
    } finally {
      turn.sudoSecretCallIds?.delete(toolCallId)
      turn.activePermissions = Math.max(0, (turn.activePermissions ?? 1) - 1)
      turn.activeSudoRedirects = Math.max(0, (turn.activeSudoRedirects ?? 1) - 1)
    }

    if (turn.interrupted || turn.abortedOnApiError || this.disposed || s.activeTurn !== turn) {
      return true
    }

    turn.pendingSudoFollowUpBlocks?.push(this.formatSudoSecretFollowUpBlock(parsedSudo.command, res))

    if ((turn.activeSudoRedirects ?? 0) === 0) {
      let releaseBarrier!: () => void
      const barrier = new Promise<AcpPromptResult>((resolve) => {
        releaseBarrier = () => resolve({})
      })
      const promptsToSettle = [...(turn.inFlightPrompts ?? [])]
      turn.inFlightPrompts?.add(barrier)
      turn.cancellingForSudoFollowUp = true
      turn.suppressUpdatesForSudoCancel = true
      void this.runSudoFollowUpPrompt(s, turn, barrier, releaseBarrier, promptsToSettle)
    }

    return true
  }

  recordQuestionToolAnswers(
    sessionID: string,
    toolCallId: string,
    answers: readonly unknown[],
  ): void {
    const turn = this.sessions.get(sessionID)?.activeTurn
    if (!turn || !turn.pendingMcpCalls.has(toolCallId)) return
    const normalized: string[][] = answers.map((entry) =>
      Array.isArray(entry) ? entry.map((v) => String(v)) : [],
    )
    turn.toolSuccessAnswers?.set(toolCallId, normalized)
  }

  private async handleElicitationCreate(
    s: BridgeSession,
    params: AcpElicitationCreateParams,
  ): Promise<AcpElicitationOutcome> {
    const turn = s.activeTurn
    if (!turn || turn.abortedOnApiError || turn.interrupted || turn.yieldingForSteer || this.disposed) {
      return { action: "cancel" }
    }
    if (!s.codeModeEnabled || !s.contextSnapshot?.tools || !("question" in s.contextSnapshot.tools)) {
      throw new Error("OpenCode question tool is unavailable in this session")
    }
    const parsed = parseElicitationQuestions(params)
    if (!parsed) {
      throw new Error("Unsupported ACP elicitation schema")
    }

    if (params.toolCallId) {
      turn.deferredAskQuestions?.delete(params.toolCallId)
      turn.relayedUpdateIds.add(params.toolCallId)
    }

    const toolCallId = `acp_elicit_${++turn.partSeq}_${Math.random().toString(36).slice(2, 8)}`
    const args = { questions: parsed.map((q) => q.prompt) }

    const res = await new Promise<McpCallToolResult>((resolve) => {
      const entry: PendingMcpCall = {
        toolCallId,
        mcpName: "question",
        openCodeToolName: "question",
        args,
        emittedToOpenCode: false,
        resolved: false,
        resolve,
      }
      turn.pendingMcpCalls.set(toolCallId, entry)
      this.scheduleFlushToolCalls(s, turn)
    })

    const structuredAnswers = turn.toolSuccessAnswers?.get(toolCallId)
    turn.toolSuccessAnswers?.delete(toolCallId)

    if (turn.interrupted || turn.abortedOnApiError || this.disposed || s.activeTurn !== turn) {
      return { action: "cancel" }
    }

    const resultText = res.content
      .map((c) => (c?.type === "text" && typeof c.text === "string" ? c.text : ""))
      .filter(Boolean)
      .join("\n")

    if (res.isError) {
      throw new Error(resultText || "OpenCode question tool failed")
    }

    const answers = structuredAnswers ?? parseQuestionToolResultText(resultText, parsed)
    return {
      action: "accept",
      content: buildElicitationAnswerContent(parsed, answers),
    }
  }

  private async handleIncomingMcpCall(
    sessionID: string,
    mcpToolName: string,
    args: unknown,
    signal: AbortSignal,
  ): Promise<McpCallToolResult> {
    const s = this.sessions.get(sessionID)
    const turn = s?.activeTurn
    if (!s || !turn || turn.yieldingForSteer) {
      return {
        content: [
          {
            type: "text",
            text: turn?.yieldingForSteer
              ? "Turn is yielding for user steer."
              : "No active Antigravity turn to execute OpenCode tool.",
          },
        ],
        isError: true,
      }
    }

    const openCodeToolName = s.contextSnapshot?.mcpSafeToOriginal.get(mcpToolName) ?? mcpToolName
    const toolCallId = `oc_relay_${++turn.partSeq}_${Math.random().toString(36).slice(2, 8)}`
    const resumeWatchdog =
      typeof (s.proc as any)?.suspendInactivity === "function"
        ? s.proc!.suspendInactivity()
        : undefined

    return new Promise<McpCallToolResult>((resolve) => {
      const resolveAndResume = (out: McpCallToolResult) => {
        resumeWatchdog?.()
        resolve(out)
      }
      const entry: PendingMcpCall = {
        toolCallId,
        mcpName: mcpToolName,
        openCodeToolName,
        args,
        emittedToOpenCode: false,
        resolved: false,
        resolve: resolveAndResume,
      }
      turn.pendingMcpCalls.set(toolCallId, entry)

      const onAbort = () => {
        if (!entry.resolved) {
          entry.resolved = true
          entry.abortCleanup = undefined
          turn.pendingMcpCalls.delete(toolCallId)
          resolveAndResume({
            content: [{ type: "text", text: "MCP tool call aborted by ACP host." }],
            isError: true,
          })
        }
      }
      signal.addEventListener("abort", onAbort, { once: true })
      entry.abortCleanup = () => signal.removeEventListener("abort", onAbort)

      this.scheduleFlushToolCalls(s, turn)
    })
  }

  private scheduleFlushToolCalls(s: BridgeSession, turn: ActiveTurn): void {
    if (turn.flushTimer) clearTimeout(turn.flushTimer)
    turn.flushTimer = setTimeout(() => {
      turn.flushTimer = undefined
      this.tryFlushToolCalls(s, turn)
    }, 60)
  }

  private tryFlushToolCalls(s: BridgeSession, turn: ActiveTurn): void {
    if (!turn.controller) return
    // Wait for any concurrent Antigravity native hosted tool calls to settle first
    if (turn.activeNativeTools.size > 0) return

    const unsent = [...turn.pendingMcpCalls.values()].filter((c) => !c.emittedToOpenCode)
    if (unsent.length === 0) return

    this.closeOpenBlocks(turn)
    // OpenCode's step publisher tracks tool calls strictly per step. Settle any
    // backgrounded native tools inside this step before yielding `tool-calls` so
    // Step 1 does not record `tool.result-missing` and Step 2+ never receives an
    // orphan `tool-result` (`Tool result before call`).
    this.finishBackgroundNativeTools(
      turn,
      "Tool continued running in background across OpenCode tool-relay step.",
    )
    for (const call of unsent) {
      call.emittedToOpenCode = true
      turn.dispatchedCallIds.add(call.toolCallId)
      const jsonInput = JSON.stringify(call.args ?? {})
      this.emitPart(turn, {
        type: "tool-input-start",
        id: call.toolCallId,
        toolName: call.openCodeToolName,
        providerExecuted: false,
      })
      this.emitPart(turn, {
        type: "tool-input-delta",
        id: call.toolCallId,
        delta: jsonInput,
      })
      this.emitPart(turn, {
        type: "tool-input-end",
        id: call.toolCallId,
      })
      this.emitPart(turn, {
        type: "tool-call",
        toolCallId: call.toolCallId,
        toolName: call.openCodeToolName,
        input: jsonInput,
        providerExecuted: false,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      })
    }

    const finishReason: LanguageModelV3FinishReason = {
      unified: "tool-calls",
      raw: "tool_calls",
    }
    this.emitPart(turn, {
      type: "finish",
      finishReason,
      usage: buildUsage(),
      providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
    })
    const ctrl = this.detachController(turn)
    try {
      ctrl?.close()
    } catch {}
  }

  private detachController(turn: ActiveTurn): ReadableStreamDefaultController<LanguageModelV3StreamPart> | undefined {
    const ctrl = turn.controller
    turn.controller = undefined
    const cleanup = turn.controllerCleanup
    turn.controllerCleanup = undefined
    cleanup?.()
    return ctrl
  }

  private createBoundStream(
    s: BridgeSession,
    turn: ActiveTurn,
    abortSignal: AbortSignal | undefined,
    onStart: (controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>) => void,
  ): ReadableStream<LanguageModelV3StreamPart> {
    let stepController: ReadableStreamDefaultController<LanguageModelV3StreamPart> | undefined
    return new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        stepController = controller
        turn.controller = controller
        if (abortSignal) {
          const onAbort = () => {
            if (turn.controller === stepController) {
              void this.handleInterrupt(s.sessionID, "Aborted")
            }
          }
          if (abortSignal.aborted) {
            onAbort()
          } else {
            abortSignal.addEventListener("abort", onAbort, { once: true })
            turn.controllerCleanup = () => abortSignal.removeEventListener("abort", onAbort)
          }
        }
        controller.enqueue({ type: "stream-start", warnings: [] })
        onStart(controller)
      },
      cancel: () => {
        if (turn.controller === stepController) {
          void this.handleInterrupt(s.sessionID, "Stream cancelled")
        }
      },
    })
  }

  private emitPart(turn: ActiveTurn, part: LanguageModelV3StreamPart): void {
    if (turn.controller) {
      try {
        turn.controller.enqueue(part)
        return
      } catch {}
    }
    turn.bufferedParts.push(part)
  }

  private closeOpenBlocks(turn: ActiveTurn): void {
    if (turn.openReasoningId) {
      const id = turn.openReasoningId
      turn.openReasoningId = undefined
      this.emitPart(turn, {
        type: "reasoning-end",
        id,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      })
    }
    if (turn.openTextId) {
      const id = turn.openTextId
      turn.openTextId = undefined
      this.emitPart(turn, {
        type: "text-end",
        id,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      })
    }
  }

  private finishControllerWithError(turn: ActiveTurn, error: Error): void {
    const ctrl = this.detachController(turn)
    if (!ctrl) {
      turn.bufferedParts.push({ type: "error", error })
      return
    }
    try {
      ctrl.enqueue({ type: "error", error })
      ctrl.close()
    } catch {}
  }

  private handleAcpUpdate(s: BridgeSession, update: AcpSessionUpdate): void {
    const kind = update.sessionUpdate
    if (kind === "session_info_update" && typeof update.title === "string" && update.title.trim()) {
      const rawTitle = update.title.trim()
      if (s.lastTitleSent !== rawTitle) {
        s.lastTitleSent = rawTitle
        const seq = (s.titleSeq ?? 0) + 1
        s.titleSeq = seq
        void (async () => {
          // Reading the current title is required to distinguish first naming
          // from subsequent `: <subtitle>` updates; never overwrite blindly.
          if (typeof this.ctx.session?.get !== "function") {
            return
          }
          const prevState = await this.loadTitleState(s)
          if (this.disposed || s.titleSeq !== seq || this.sessions.get(s.sessionID) !== s) {
            return
          }
          // Skip re-emitted identical raw titles after plugin reload / server restart
          // so we neither re-translate nor trigger duplicate subtitle drift.
          if (prevState.lastRawTitle === rawTitle) {
            return
          }
          const readSessionTitle = async (): Promise<{
            readonly ok: boolean
            readonly title?: string
          }> => {
            const info = await Effect.runPromise(
              this.ctx.session.get({ sessionID: s.sessionID as any }).pipe(
                Effect.catch(() => Effect.succeed(undefined)),
              ),
            ).catch(() => undefined)
            if (info === undefined || info === null) return { ok: false }
            if (typeof (info as any)?.title === "string") {
              return { ok: true, title: (info as any).title }
            }
            if (typeof (info as any)?.data?.title === "string") {
              return { ok: true, title: (info as any).data.title }
            }
            return { ok: true, title: undefined }
          }

          const pre = await readSessionTitle()
          if (!pre.ok || this.disposed || s.titleSeq !== seq || this.sessions.get(s.sessionID) !== s) {
            return
          }
          const existingPrimaryTitle = isReplaceableSessionTitle(pre.title, s.sessionID)
            ? undefined
            : extractPrimaryTitleBody(pre.title, prevState.lastSubtitle) || undefined

          const translated = await this.titleTranslator
            .translate(rawTitle, existingPrimaryTitle ? { existingPrimaryTitle } : undefined)
            .catch(() => rawTitle)
          if (this.disposed || s.titleSeq !== seq || this.sessions.get(s.sessionID) !== s) {
            return
          }
          // Re-read latest title right before updating so in-flight manual renames
          // or `[topic] ` prefix additions during translation are preserved.
          const latest = await readSessionTitle()
          if (!latest.ok || this.disposed || s.titleSeq !== seq || this.sessions.get(s.sessionID) !== s) {
            return
          }
          const existingTitle = latest.title
          const composed = composeSessionTitle(existingTitle, translated, {
            sessionID: s.sessionID,
            previousSubtitle: prevState.lastSubtitle,
          })
          if (!composed.title || composed.title === existingTitle) {
            if (composed.title) {
              clearAutoDerivedTitle(s.sessionID)
              await this.persistTitleState(s, {
                lastRawTitle: rawTitle,
                lastSubtitle: composed.subtitle,
              })
            }
            return
          }
          if (!s.selfUpdatingTitles) s.selfUpdatingTitles = new Map()
          while (s.selfUpdatingTitles.size >= 8) {
            const oldest = s.selfUpdatingTitles.keys().next().value
            if (oldest === undefined) break
            s.selfUpdatingTitles.delete(oldest)
          }
          s.selfUpdatingTitles.set(composed.title, (s.selfUpdatingTitles.get(composed.title) ?? 0) + 1)
          s.inFlightSelfRenames = (s.inFlightSelfRenames ?? 0) + 1
          let updated = true
          try {
            await Effect.runPromise(
              this.ctx.session.update({ sessionID: s.sessionID as any, title: composed.title }).pipe(
                Effect.catch(() =>
                  Effect.sync(() => {
                    updated = false
                  }),
                ),
              ),
            )
          } finally {
            s.inFlightSelfRenames = Math.max(0, (s.inFlightSelfRenames ?? 1) - 1)
            if (!updated) {
              const rem = (s.selfUpdatingTitles.get(composed.title) ?? 1) - 1
              if (rem <= 0) s.selfUpdatingTitles.delete(composed.title)
              else s.selfUpdatingTitles.set(composed.title, rem)
            }
          }
          if (!updated || this.disposed || s.titleSeq !== seq || this.sessions.get(s.sessionID) !== s) {
            return
          }
          clearAutoDerivedTitle(s.sessionID)
          await this.persistTitleState(s, {
            lastRawTitle: rawTitle,
            lastSubtitle: composed.subtitle,
          })
        })()
      }
      return
    }

    if (kind === "usage_update") {
      if (typeof update.used === "number" && Number.isFinite(update.used) && update.used > 0) {
        s.lastContextUsed = update.used
      }
      if (
        typeof update.size === "number" &&
        Number.isFinite(update.size) &&
        update.size >= MIN_VALID_CONTEXT_LIMIT
      ) {
        this.noteModelContextSize(s.lastModelId, update.size)
      }
      return
    }

    const turn = s.activeTurn
    if (!turn || turn.abortedOnApiError) return

    if (kind === "agent_thought_chunk") {
      if (turn.suppressUpdatesForSudoCancel) return
      const text = (update.content as any)?.text
      if (typeof text !== "string" || text.length === 0) return
      this.promoteBackgroundNativeTools(s, turn)
      if (turn.openTextId) {
        const tid = turn.openTextId
        turn.openTextId = undefined
        this.emitPart(turn, {
          type: "text-end",
          id: tid,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
      }
      if (!turn.openReasoningId) {
        turn.openReasoningId = `r_${++turn.partSeq}`
        this.emitPart(turn, {
          type: "reasoning-start",
          id: turn.openReasoningId,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
      }
      this.emitPart(turn, {
        type: "reasoning-delta",
        id: turn.openReasoningId,
        delta: text,
      })
      if (turn.pendingSteerYield) {
        this.requestSteerYield(s, turn)
      }
      return
    }

    if (kind === "agent_message_chunk") {
      const text = (update.content as any)?.text
      if (typeof text !== "string" || text.length === 0) return

      const streamedErrorBanner = extractStreamedApiErrorBanner(text)
      if (streamedErrorBanner) {
        turn.abortedOnApiError = true
        if (isGlobalBreakerError(streamedErrorBanner)) {
          // Fatal/auth-level: trip the global breaker and tear the session down.
          const rec = this.tripCircuitBreaker(streamedErrorBanner, "global")
          s.lastError = rec.reason
          void this.runStorageRemove(s.sessionID)

          const proc = s.proc
          const sid = s.acpSessionId
          s.proc = undefined
          s.procCwd = undefined
          s.acpSessionId = undefined
          s.lastModelId = undefined
          s.lastModeApplied = undefined
          s.settlingPrompt = undefined
          if (proc) {
            this.intentionallyDisposed.add(proc)
            this.activeProcs.delete(proc)
            if (!proc.isClosed) {
              if (sid) proc.notifyCancel(sid)
              proc.killImmediate()
            }
          }

          this.finishTurnCleanStop(
            s,
            turn,
            `Antigravity ACP halted immediately after 1st upstream error to prevent retry loops:\n${text.trim()}`,
            "api_error_halted",
          )
        } else {
          // Model-pool quota: trip only this model's bucket and keep the live
          // session intact (proc, acpSessionId, and storage all preserved) so
          // switching to a healthy model in another pool resumes seamlessly.
          const bucket = quotaBucketForModel(s.lastModelId ?? "")
          const rec = this.tripCircuitBreaker(streamedErrorBanner, bucket)
          s.lastError = rec.reason
          if (s.proc && !s.proc.isClosed && s.acpSessionId) {
            s.proc.notifyCancel(s.acpSessionId)
          }

          this.finishTurnCleanStop(
            s,
            turn,
            `Antigravity ACP halted this turn on a ${bucket} quota error (60s cooldown for ${bucket} models — other model pools are unaffected, switch models to continue immediately):\n${text.trim()}`,
            "quota_cooldown",
          )
        }
        this.notifyChanged(s.sessionID)
        return
      }
      if (turn.suppressUpdatesForSudoCancel) return

      if (turn.openReasoningId) {
        const rid = turn.openReasoningId
        turn.openReasoningId = undefined
        this.emitPart(turn, {
          type: "reasoning-end",
          id: rid,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
      }
      this.promoteBackgroundNativeTools(s, turn)
      if (!turn.openTextId) {
        turn.openTextId = `t_${++turn.partSeq}`
        this.emitPart(turn, {
          type: "text-start",
          id: turn.openTextId,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
      }
      this.emitPart(turn, {
        type: "text-delta",
        id: turn.openTextId,
        delta: text,
      })
      if (turn.pendingSteerYield) {
        this.requestSteerYield(s, turn)
      }
      return
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      if (turn.suppressUpdatesForSudoCancel) return
      const callId = String(update.toolCallId ?? "")
      if (!callId || turn.relayedUpdateIds.has(callId)) return

      const status = String(update.status ?? "")
      const deferredSudo = turn.deferredSudoCommands?.get(callId)
      if (deferredSudo) {
        if (update.rawInput !== undefined || update.args !== undefined) {
          deferredSudo.rawInput = update.rawInput ?? update.args
        }
        if (isTerminalToolStatus(status)) {
          turn.deferredSudoCommands?.delete(callId)
          this.emitNativeToolCall(turn, callId, deferredSudo.displayName, deferredSudo.rawInput)
          const isError = status !== "completed"
          const resultPayload = extractToolContentText(update)
          this.emitPart(turn, {
            type: "tool-result",
            toolCallId: callId,
            toolName: deferredSudo.displayName,
            result: (resultPayload ?? { status }) as any,
            isError,
            providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
          })
          if (turn.pendingSteerYield) {
            this.requestSteerYield(s, turn)
          }
        } else if (status) {
          deferredSudo.status = status
        }
        return
      }

      const deferredAsk = turn.deferredAskQuestions?.get(callId)
      if (deferredAsk) {
        if (isTerminalToolStatus(status)) {
          turn.deferredAskQuestions?.delete(callId)
          this.emitNativeToolCall(turn, callId, deferredAsk.displayName, deferredAsk.rawInput)
          const isError = status !== "completed"
          const resultPayload = extractToolContentText(update)
          this.emitPart(turn, {
            type: "tool-result",
            toolCallId: callId,
            toolName: deferredAsk.displayName,
            result: (resultPayload ?? { status }) as any,
            isError,
            providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
          })
          if (turn.pendingSteerYield) {
            this.requestSteerYield(s, turn)
          }
        } else if (status) {
          deferredAsk.status = status
        }
        return
      }

      const deferredWrapper = turn.deferredMcpWrappers?.get(callId)
      if (deferredWrapper) {
        const nextRawInput = update.rawInput ?? update.args ?? deferredWrapper.rawInput
        deferredWrapper.rawInput = nextRawInput
        if (isRelayedOcToolCall(deferredWrapper.name, nextRawInput)) {
          turn.deferredMcpWrappers?.delete(callId)
          turn.relayedUpdateIds.add(callId)
          return
        }
        const resolvedServer = extractMcpWrapperServerName(nextRawInput)
        if (resolvedServer !== undefined) {
          // Confirmed non-"oc" MCP server: promote to normal native tool card.
          turn.deferredMcpWrappers?.delete(callId)
          this.emitNativeToolCall(turn, callId, deferredWrapper.displayName, nextRawInput)
          if (isTerminalToolStatus(status)) {
            const isError = status !== "completed"
            const resultPayload = extractToolContentText(update)
            this.emitPart(turn, {
              type: "tool-result",
              toolCallId: callId,
              toolName: deferredWrapper.displayName,
              result: (resultPayload ?? { status }) as any,
              isError,
              providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
            })
            if (turn.pendingSteerYield) {
              this.requestSteerYield(s, turn)
            }
          } else {
            turn.activeNativeTools.set(callId, deferredWrapper.displayName)
          }
          return
        }
        if (isTerminalToolStatus(status)) {
          turn.deferredMcpWrappers?.delete(callId)
          // Never resolved to "oc": emit completed native wrapper tool.
          this.emitNativeToolCall(turn, callId, deferredWrapper.displayName, nextRawInput)
          const isError = status !== "completed"
          const resultPayload = extractToolContentText(update)
          this.emitPart(turn, {
            type: "tool-result",
            toolCallId: callId,
            toolName: deferredWrapper.displayName,
            result: (resultPayload ?? { status }) as any,
            isError,
            providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
          })
          if (turn.pendingSteerYield) {
            this.requestSteerYield(s, turn)
          }
        } else if (status) {
          deferredWrapper.status = status
        }
        return
      }

      // OpenCode requires the result to use the name emitted on the call.
      let displayName = turn.activeNativeTools.get(callId) ?? turn.backgroundNativeTools?.get(callId)
      if (displayName === undefined) {
        const name = String(update.name ?? update.kind ?? "tool")
        const rawInput = update.rawInput ?? update.args ?? {}
        // Relayed MCP calls (both eager `mcp_oc_*` and `agy` v1.5+ lazy
        // `call_mcp_tool` / `list_resources` / `read_resource` targeting `"oc"`)
        // already have their own OpenCode tool parts and must never enter
        // `activeNativeTools` (which would deadlock `tryFlushToolCalls`).
        if (isRelayedOcToolCall(name, rawInput)) {
          turn.relayedUpdateIds.add(callId)
          return
        }
        if (kind !== "tool_call") return

        // If a lazy MCP wrapper arrives before its `ServerName` arg is populated,
        // defer it out of `activeNativeTools` until the target server is known so
        // it can never deadlock an incoming `"oc"` MCP relay callback.
        const baseName = name.startsWith("acp_") ? name.slice(4) : name
        if (
          LAZY_MCP_WRAPPER_TOOLS.has(baseName) &&
          extractMcpWrapperServerName(rawInput) === undefined &&
          !isTerminalToolStatus(status)
        ) {
          turn.deferredMcpWrappers?.set(callId, {
            name,
            displayName: `acp_${name}`,
            status,
            rawInput,
          })
          return
        }

        // Defer non-terminal `ask_question` tool calls: either ACP follows up
        // with `elicitation/create` (relayed to OpenCode's native `question`
        // widget) or falls back to chat (`status: "pending"` + formatted text +
        // `end_turn`, settled on the next user turn). Deferring avoids both
        // duplicate tool cards and spurious "ACP did not report a final status"
        // errors at `end_turn` while still surfacing genuine errors.
        if (name === "ask_question" && !isTerminalToolStatus(status)) {
          turn.deferredAskQuestions?.set(callId, {
            displayName: `acp_${name}`,
            status,
            rawInput,
          })
          return
        }

        // Defer non-terminal interactive `sudo` shell tool calls when OpenChamber's
        // secret card is available: if `session/request_permission` follows, the
        // call is seamlessly replaced by `openchamber_secret` with zero duplicate
        // `acp_run_command` card; if sandboxed mode fails directly without asking
        // permission, the terminal failure update emits the native card as usual.
        if (
          !isTerminalToolStatus(status) &&
          mapAgyToolToOpenCodePermissionAction(name, update.kind) === "shell" &&
          this.canRedirectSudoToSecret(s) !== undefined &&
          parseSudoSecretCommand(rawInput) !== undefined
        ) {
          turn.deferredSudoCommands?.set(callId, {
            displayName: `acp_${name}`,
            status,
            rawInput,
          })
          return
        }

        displayName = `acp_${name}`
        turn.activeNativeTools.set(callId, displayName)
        this.emitNativeToolCall(turn, callId, displayName, rawInput)
      }

      if (isTerminalToolStatus(status)) {
        turn.activeNativeTools.delete(callId)
        turn.backgroundNativeTools?.delete(callId)
        const isError = status !== "completed"
        const resultPayload = extractToolContentText(update)
        this.emitPart(turn, {
          type: "tool-result",
          toolCallId: callId,
          toolName: displayName,
          result: (resultPayload ?? { status }) as any,
          isError,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })

        // Once all active native tools finish, either flush pending relayed MCP
        // calls or yield immediately if a user steer was waiting on this step.
        if (turn.activeNativeTools.size === 0) {
          if (turn.pendingMcpCalls.size > 0) {
            this.tryFlushToolCalls(s, turn)
          } else if (turn.pendingSteerYield) {
            this.requestSteerYield(s, turn)
          }
        }
      }
    }
  }

  private emitNativeToolCall(
    turn: ActiveTurn,
    callId: string,
    displayName: string,
    rawInput: unknown,
  ): void {
    this.closeOpenBlocks(turn)
    const jsonInput = JSON.stringify(rawInput ?? {})
    this.emitPart(turn, {
      type: "tool-input-start",
      id: callId,
      toolName: displayName,
      providerExecuted: true,
    })
    this.emitPart(turn, {
      type: "tool-input-delta",
      id: callId,
      delta: jsonInput,
    })
    this.emitPart(turn, {
      type: "tool-input-end",
      id: callId,
    })
    this.emitPart(turn, {
      type: "tool-call",
      toolCallId: callId,
      toolName: displayName,
      input: jsonInput,
      providerExecuted: true,
      providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
    })
  }

  /**
   * When the model resumes streaming (`agent_thought_chunk` or `agent_message_chunk`),
   * any native tool call still open from an earlier step has transitioned to running
   * asynchronously in the background (e.g. `run_command` past `WaitMsBeforeAsync`,
   * `IsDaemon`, `invoke_subagent`, `run_workflow`, `schedule`). Move it out of
   * `activeNativeTools` so it no longer blocks Option B steer yields or relayed MCP
   * flushes, while still tracking it for completion or clean turn-stop closure.
   */
  private promoteBackgroundNativeTools(s: BridgeSession, turn: ActiveTurn): void {
    if (turn.activeNativeTools.size === 0) return
    for (const [callId, displayName] of turn.activeNativeTools) {
      turn.backgroundNativeTools?.set(callId, displayName)
    }
    turn.activeNativeTools.clear()
    if (turn.pendingMcpCalls.size > 0) {
      this.tryFlushToolCalls(s, turn)
    }
  }

  private finishBackgroundNativeTools(
    turn: ActiveTurn,
    message = "Tool continued running in background after this turn ended.",
  ): void {
    if (!turn.backgroundNativeTools || turn.backgroundNativeTools.size === 0) return
    for (const [toolCallId, toolName] of turn.backgroundNativeTools) {
      turn.relayedUpdateIds.add(toolCallId)
      this.emitPart(turn, {
        type: "tool-result",
        toolCallId,
        toolName,
        result: {
          status: "running_in_background",
          message,
        },
        isError: false,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      })
    }
    turn.backgroundNativeTools.clear()
  }

  private finishUnconfirmedNativeTools(turn: ActiveTurn): void {
    for (const [toolCallId, toolName] of turn.activeNativeTools) {
      this.emitPart(turn, {
        type: "tool-result",
        toolCallId,
        toolName,
        result: {
          status: "unknown",
          message: "ACP did not report a final status for this tool call.",
        },
        isError: true,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      })
    }
    turn.activeNativeTools.clear()
    this.finishBackgroundNativeTools(turn)
  }

  private finalizeTurnStop(s: BridgeSession, turn: ActiveTurn): void {
    if (turn.flushTimer) {
      clearTimeout(turn.flushTimer)
      turn.flushTimer = undefined
    }
    for (const call of turn.pendingMcpCalls.values()) {
      if (!call.resolved) {
        call.resolved = true
        try {
          call.abortCleanup?.()
        } catch {}
        call.abortCleanup = undefined
        call.resolve({
          content: [{ type: "text", text: "Turn ended before OpenCode tool dispatch." }],
          isError: true,
        })
      } else {
        try {
          call.abortCleanup?.()
        } catch {}
        call.abortCleanup = undefined
      }
    }
    turn.pendingMcpCalls.clear()
    turn.dispatchedCallIds.clear()
    turn.deferredMcpWrappers?.clear()
    turn.sudoSecretCallIds?.clear()
    if (turn.pendingSudoFollowUpBlocks) turn.pendingSudoFollowUpBlocks.length = 0
    if (turn.queuedSudoPromotedBlocks) turn.queuedSudoPromotedBlocks.length = 0
    turn.activeSudoRedirects = 0
    turn.cancellingForSudoFollowUp = false
    turn.suppressUpdatesForSudoCancel = false
    turn.pendingSteerYield = false
    turn.toolSuccessAnswers?.clear()

    this.closeOpenBlocks(turn)

    if (turn.deferredSudoCommands) {
      for (const [callId, entry] of turn.deferredSudoCommands) {
        this.emitNativeToolCall(turn, callId, entry.displayName, entry.rawInput)
        turn.activeNativeTools.set(callId, entry.displayName)
      }
      turn.deferredSudoCommands.clear()
    }

    // `ask_question` in chat-fallback mode intentionally transitions to
    // `status: "pending"`, emits formatted choices in `agent_message_chunk`,
    // and ends the turn waiting for the user's next message. Only escalate a
    // deferred `ask_question` as unknown if it never even reached `pending`.
    if (turn.deferredAskQuestions) {
      for (const [callId, entry] of turn.deferredAskQuestions) {
        if (entry.status !== "pending") {
          this.emitNativeToolCall(turn, callId, entry.displayName, entry.rawInput)
          turn.activeNativeTools.set(callId, entry.displayName)
        }
      }
      turn.deferredAskQuestions.clear()
    }

    this.finishUnconfirmedNativeTools(turn)

    const stopReason = turn.promptResult?.stopReason
    const unified: LanguageModelV3FinishReason["unified"] =
      stopReason === "max_tokens" ? "length" : "stop"

    this.emitPart(turn, {
      type: "finish",
      finishReason: { unified, raw: stopReason ?? "end_turn" },
      usage: buildUsage(turn.promptResult?.usage, s.lastContextUsed),
      providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
    })

    const ctrl = this.detachController(turn)
    try {
      ctrl?.close()
    } catch {}
    if (s.activeTurn === turn) {
      s.activeTurn = undefined
    }
    if (s.proc && !s.proc.isClosed && s.acpSessionId) {
      void this.markSessionIdle(s.sessionID)
    }
    this.notifyChanged(s.sessionID)
  }

  private handleTurnApiError(
    s: BridgeSession,
    turn: ActiveTurn,
    proc: AcpProcess,
    acpSessionId: string,
    modelID: string,
    errorMessage: string,
  ): void {
    turn.abortedOnApiError = true
    if (isGlobalBreakerError(errorMessage)) {
      const rec = this.tripCircuitBreaker(errorMessage, "global")
      s.lastError = rec.reason
      void this.runStorageRemove(s.sessionID)
      this.intentionallyDisposed.add(proc)
      this.activeProcs.delete(proc)
      if (s.proc === proc) {
        s.proc = undefined
        s.procCwd = undefined
        s.acpSessionId = undefined
      }
      s.lastModelId = undefined
      s.lastModeApplied = undefined
      s.settlingPrompt = undefined
      proc.killImmediate()
      this.finishTurnCleanStop(
        s,
        turn,
        `Antigravity ACP halted immediately after upstream API error to prevent retry loops:\n${errorMessage}`,
        "api_error_halted",
      )
    } else {
      const rec = this.tripCircuitBreaker(
        errorMessage,
        quotaBucketForModel(s.lastModelId ?? modelID),
      )
      s.lastError = rec.reason
      if (!proc.isClosed) {
        proc.notifyCancel(acpSessionId)
      }
      this.finishTurnCleanStop(
        s,
        turn,
        `Antigravity ACP halted this turn on a quota error (60s cooldown for this model pool — other pools are unaffected, switch models to continue immediately):\n${errorMessage}`,
        "quota_cooldown",
      )
    }
    this.notifyChanged(s.sessionID)
  }

  /**
   * Executes auxiliary OpenCode requests (`compaction`, `generate`, `title`) in
   * an isolated throwaway ACP session with zero MCP tools and deny-all
   * permissions so they never mutate or interrupt the primary session's
   * `acpSessionId`, `activeTurn`, or revert checkpoints.
   */
  private async runAuxiliaryRequest(input: {
    readonly sessionID: string
    readonly modelID: string
    readonly variant?: string
    readonly requestKind: string
    readonly options: LanguageModelV3CallOptions
  }): Promise<{ stream: ReadableStream<LanguageModelV3StreamPart> }> {
    const { sessionID, modelID, variant, requestKind, options } = input
    if (requestKind === "title") {
      // Avoid burning an ACP turn just for image-only or empty title fallback.
      let fallback = "Untitled Session"
      for (const msg of options.prompt) {
        if (msg.role !== "user") continue
        const text = msg.content
          .filter((p): p is { type: "text"; text: string } => p.type === "text" && typeof p.text === "string")
          .map((p) => p.text)
          .join(" ")
          .replace(/\s+/g, " ")
          .trim()
        if (text) {
          fallback = text.length > 60 ? `${text.slice(0, 57)}...` : text
          break
        }
      }
      return { stream: this.createImmediateTextStream(fallback, "title_fallback") }
    }

    await this.loadPersistedCooldown()
    const activeCooldown = this.cooldownForModel(modelID)
    if (activeCooldown) {
      const secs = Math.ceil((activeCooldown.until - Date.now()) / 1000)
      return {
        stream: this.createImmediateTextStream(
          `Antigravity ACP cooldown active (${secs}s remaining) after upstream API error (${activeCooldown.reason}).`,
          "circuit_open",
        ),
      }
    }

    const s = this.sessions.get(sessionID)
    const cwd = s?.cwd ?? this.defaultCwd
    const auxBlocks = buildAuxiliaryPromptBlocks(options.prompt)
    const target = resolveAcpModelTarget(this.catalog, modelID, variant)

    let partSeq = 0
    let openTextId: string | undefined
    let openReasoningId: string | undefined
    let finished = false
    let auxSessionId: string | undefined
    let auxProc: AcpProcess | undefined
    let controllerRef: ReadableStreamDefaultController<LanguageModelV3StreamPart> | undefined

    const closeBlocks = (ctrl: ReadableStreamDefaultController<LanguageModelV3StreamPart>) => {
      if (openReasoningId) {
        ctrl.enqueue({
          type: "reasoning-end",
          id: openReasoningId,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
        openReasoningId = undefined
      }
      if (openTextId) {
        ctrl.enqueue({
          type: "text-end",
          id: openTextId,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
        openTextId = undefined
      }
    }

    const cleanupProc = async () => {
      const p = auxProc
      const sid = auxSessionId
      auxProc = undefined
      auxSessionId = undefined
      if (!p) return
      this.intentionallyDisposed.add(p)
      this.activeProcs.delete(p)
      if (!p.isClosed && sid) {
        await p.closeSession(sid).catch(() => {})
      }
      await p.dispose().catch(() => {})
    }

    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        controllerRef = controller
        controller.enqueue({ type: "stream-start", warnings: [] })

        if (this.disposed || options.abortSignal?.aborted) {
          finished = true
          try {
            controller.enqueue({
              type: "error",
              error: new Error(this.disposed ? "Antigravity ACP plugin disposed" : "Aborted"),
            })
            controller.close()
          } catch {}
          controllerRef = undefined
          return
        }

        const proc = this.createProcFn({
          cwd,
          dangerouslySkipPermissions: false,
          promptInactivityTimeoutMs: this.promptInactivityTimeoutMs,
          onUpdate: (_sid, update) => {
            if (finished || !controllerRef) return
            const kind = update.sessionUpdate
            if (kind === "agent_thought_chunk") {
              const text = (update.content as any)?.text
              if (typeof text !== "string" || !text) return
              if (openTextId) {
                controllerRef.enqueue({
                  type: "text-end",
                  id: openTextId,
                  providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
                })
                openTextId = undefined
              }
              if (!openReasoningId) {
                openReasoningId = `aux_r_${++partSeq}`
                controllerRef.enqueue({
                  type: "reasoning-start",
                  id: openReasoningId,
                  providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
                })
              }
              controllerRef.enqueue({ type: "reasoning-delta", id: openReasoningId, delta: text })
            } else if (kind === "agent_message_chunk") {
              const text = (update.content as any)?.text
              if (typeof text !== "string" || !text) return
              const auxBanner = extractStreamedApiErrorBanner(text)
              if (auxBanner) {
                finished = true
                this.tripCircuitBreaker(
                  auxBanner,
                  isGlobalBreakerError(auxBanner) ? "global" : quotaBucketForModel(modelID),
                )
                if (auxSessionId && !proc.isClosed) {
                  proc.notifyCancel(auxSessionId)
                }
                ;(proc as any).killImmediate?.()
                try {
                  closeBlocks(controllerRef)
                  controllerRef.enqueue({ type: "error", error: new Error(auxBanner) })
                  controllerRef.close()
                } catch {}
                controllerRef = undefined
                void cleanupProc()
                return
              }
              if (openReasoningId) {
                controllerRef.enqueue({
                  type: "reasoning-end",
                  id: openReasoningId,
                  providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
                })
                openReasoningId = undefined
              }
              if (!openTextId) {
                openTextId = `aux_t_${++partSeq}`
                controllerRef.enqueue({
                  type: "text-start",
                  id: openTextId,
                  providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
                })
              }
              controllerRef.enqueue({ type: "text-delta", id: openTextId, delta: text })
            }
          },
          onPermissionRequest: async () => ({ outcome: "cancelled" as const }),
          onExit: () => {
            this.activeProcs.delete(proc)
          },
        })
        auxProc = proc
        this.activeProcs.add(proc)

        const onAbort = () => {
          if (finished) return
          finished = true
          if (auxSessionId && !proc.isClosed) {
            proc.notifyCancel(auxSessionId)
          }
          try {
            controllerRef?.enqueue({ type: "error", error: new Error("Aborted") })
            controllerRef?.close()
          } catch {}
          controllerRef = undefined
          void cleanupProc()
        }
        options.abortSignal?.addEventListener("abort", onAbort, { once: true })

        void (async () => {
          try {
            await proc.initialize()
            try {
              await proc.authenticate()
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err)
              if (!/already (authenticated|logged in|signed in)/i.test(msg)) throw err
            }
            const sess = await proc.newSession({ cwd, mcpServers: [] })
            if (!sess?.sessionId) throw new Error("Auxiliary ACP session returned empty sessionId")
            auxSessionId = String(sess.sessionId)
            await proc.setMode(auxSessionId, "plan").catch(() => {})
            try {
              await proc.setModel(auxSessionId, target.acpModelId)
            } catch {
              await proc.setConfigOption(auxSessionId, "model", target.baseModelId).catch(() => {})
              if (target.thoughtLevel) {
                await proc
                  .setConfigOption(auxSessionId, "thought_level", target.thoughtLevel)
                  .catch(() => {})
              }
            }
            const res = await proc.prompt(auxSessionId, auxBlocks, { signal: options.abortSignal })
            if (finished || !controllerRef) return
            finished = true
            closeBlocks(controllerRef)
            const stopReason = res?.stopReason
            const unified: LanguageModelV3FinishReason["unified"] =
              stopReason === "max_tokens" ? "length" : "stop"
            if (requestKind === "compaction") {
              void this.handleSessionCompacted(sessionID)
            }
            controllerRef.enqueue({
              type: "finish",
              finishReason: { unified, raw: stopReason ?? "end_turn" },
              usage: buildUsage(res?.usage),
              providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
            })
            controllerRef.close()
            controllerRef = undefined
          } catch (err) {
            if (finished || !controllerRef) return
            finished = true
            const error = err instanceof Error ? err : new Error(String(err))
            if (API_ERROR_ABORT_PATTERN.test(error.message)) {
              this.tripCircuitBreaker(
                error.message,
                isGlobalBreakerError(error.message) ? "global" : quotaBucketForModel(modelID),
              )
            }
            try {
              controllerRef.enqueue({ type: "error", error })
              controllerRef.close()
            } catch {}
            controllerRef = undefined
          } finally {
            options.abortSignal?.removeEventListener("abort", onAbort)
            await cleanupProc()
          }
        })()
      },
      cancel: () => {
        if (!finished) {
          finished = true
          if (auxProc && auxSessionId && !auxProc.isClosed) {
            auxProc.notifyCancel(auxSessionId)
          }
          controllerRef = undefined
          void cleanupProc()
        }
      },
    })

    return { stream }
  }

  private createImmediateTextStream(
    text: string,
    rawFinish: string,
  ): ReadableStream<LanguageModelV3StreamPart> {
    // Local harness statuses (cooldown blocks, restarts, missing CLI), not
    // turns that ran through `agy acp`. Tagged with a localStatus marker so
    // hasUnseenNonAcpAssistantHistory skips them: they are neither a completed
    // ACP handoff checkpoint nor a foreign model turn.
    const id = "t_1"
    const localMeta = { providerMetadata: { [ACP_PROVIDER_ID]: { localStatus: true } } } as const
    return new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        controller.enqueue({ type: "stream-start", warnings: [] })
        controller.enqueue({
          type: "text-start",
          id,
          ...localMeta,
        })
        controller.enqueue({ type: "text-delta", id, delta: text })
        controller.enqueue({
          type: "text-end",
          id,
          ...localMeta,
        })
        controller.enqueue({
          type: "finish",
          finishReason: { unified: "stop", raw: rawFinish },
          usage: buildUsage(),
          ...localMeta,
        })
        controller.close()
      },
    })
  }

  createLanguageModel(modelID: string): LanguageModelV3 {
    const bridge = this
    return {
      specificationVersion: "v3",
      provider: ACP_PROVIDER_ID,
      modelId: modelID,
      supportedUrls: {},
      async doGenerate(options: LanguageModelV3CallOptions) {
        const { stream } = await this.doStream(options)
        const reader = stream.getReader()
        const texts: string[] = []
        const reasonings: string[] = []
        let finishReason: LanguageModelV3FinishReason = { unified: "stop", raw: "stop" }
        let usage: LanguageModelV3Usage = buildUsage()

        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (value.type === "text-delta") texts.push(value.delta)
          else if (value.type === "reasoning-delta") reasonings.push(value.delta)
          else if (value.type === "finish") {
            finishReason = value.finishReason
            usage = value.usage
          } else if (value.type === "error") {
            throw value.error
          }
        }
        const content: any[] = []
        if (reasonings.length > 0) content.push({ type: "reasoning", text: reasonings.join("") })
        if (texts.length > 0) content.push({ type: "text", text: texts.join("") })
        return {
          content,
          finishReason,
          usage,
          warnings: [],
        }
      },
      async doStream(options: LanguageModelV3CallOptions) {
        if (bridge.disposed) {
          return {
            stream: bridge.createImmediateTextStream(
              "Antigravity ACP plugin was disabled or reloaded. Send a new message to continue.",
              "plugin_disposed",
            ),
          }
        }
        const hdrs = options.headers ?? {}
        const sessionID = String(hdrs["x-opencode-session-id"] ?? "__default__")
        const requestKind = String(hdrs["x-opencode-request-kind"] ?? "primary")
        const agentHeader = String(hdrs["x-opencode-agent"] ?? "") || undefined
        const variant = String(hdrs["x-opencode-variant"] ?? "") || undefined

        // Isolate auxiliary requests (`compaction`, `generate`, `title`) so they
        // never clobber the main session's `acpSessionId`, `activeTurn`, or checkpoints.
        if (requestKind === "compaction" || requestKind === "generate" || requestKind === "title") {
          return bridge.runAuxiliaryRequest({
            sessionID,
            modelID,
            variant,
            requestKind,
            options,
          })
        }

        const s = bridge.getOrCreateSession(sessionID)
        if (agentHeader) {
          s.selectedAgent = agentHeader
        }

        // Check if this is an OpenCode tool-result continuation step for an active ACP turn
        const existingTurn = s.activeTurn
        if (existingTurn && existingTurn.dispatchedCallIds.size > 0) {
          const matchedResults = extractToolResultsFromPrompt(
            options.prompt,
            existingTurn.dispatchedCallIds,
          )
          if (matchedResults.size > 0) {
            const dispatchedSnapshot = new Set(existingTurn.dispatchedCallIds)
            const hadSudoSecretCall = [...dispatchedSnapshot].some((id) =>
              existingTurn.sudoSecretCallIds?.has(id),
            )
            const promotedUserBlocks = extractUserBlocksAfterToolResults(
              options.prompt,
              dispatchedSnapshot,
            )

            const stream = bridge.createBoundStream(s, existingTurn, options.abortSignal, (controller) => {
              while (existingTurn.bufferedParts.length > 0) {
                controller.enqueue(existingTurn.bufferedParts.shift()!)
              }

              // Feed OpenCode's tool results back into the waiting HTTP MCP calls
              for (const callId of [...existingTurn.dispatchedCallIds]) {
                existingTurn.dispatchedCallIds.delete(callId)
                const pending = existingTurn.pendingMcpCalls.get(callId)
                if (!pending) continue
                existingTurn.pendingMcpCalls.delete(callId)
                if (!pending.resolved) {
                  pending.resolved = true
                  try {
                    pending.abortCleanup?.()
                  } catch {}
                  pending.abortCleanup = undefined
                  const res = matchedResults.get(callId) ?? {
                    text: "Tool result missing for " + callId,
                    isError: true,
                  }
                  pending.resolve({
                    content: [{ type: "text", text: res.text }],
                    isError: res.isError,
                  })
                } else {
                  try {
                    pending.abortCleanup?.()
                  } catch {}
                  pending.abortCleanup = undefined
                }
              }

              // Forward any steer/synthetic user messages OpenCode already
              // promoted above this continuation step while running the MCP tool.
              // When transitioning out of a paused sudo-secret permission request,
              // queue those blocks onto the sequential follow-up prompt instead of
              // firing a concurrent prompt before `notifyCancel` settles.
              if (hadSudoSecretCall) {
                if (promotedUserBlocks.length > 0) {
                  existingTurn.queuedSudoPromotedBlocks?.push(...promotedUserBlocks)
                }
              } else if (promotedUserBlocks.length > 0 && !existingTurn.promptSettled) {
                bridge.dispatchPromotedContinuationSteer(s, existingTurn, promotedUserBlocks)
              } else if (existingTurn.pendingSteerYield) {
                bridge.requestSteerYield(s, existingTurn)
              }

              if (existingTurn.promptSettled) {
                if (existingTurn.promptError) {
                  bridge.finishControllerWithError(existingTurn, existingTurn.promptError)
                  s.activeTurn = undefined
                  if (s.proc && !s.proc.isClosed && s.acpSessionId) {
                    void bridge.markSessionIdle(sessionID)
                  }
                } else {
                  bridge.finalizeTurnStop(s, existingTurn)
                }
              } else if (!existingTurn.flushTimer && existingTurn.pendingMcpCalls.size > 0) {
                bridge.scheduleFlushToolCalls(s, existingTurn)
              }
            })
            return { stream }
          }

          // Mismatched turn (user interrupted & sent new prompt): tear down stale activeTurn
          await bridge.handleInterrupt(sessionID, "Superseded by new prompt")
        } else if (existingTurn) {
          await bridge.handleInterrupt(sessionID, "Superseded by new prompt")
        }

        if (isSyntheticRestartAfterError(options.prompt)) {
          return {
            stream: bridge.createImmediateTextStream(
              "Skipped auto-resume after server restart because the previous Antigravity turn halted on an API error. Send a new message when ready.",
              "restart_skipped",
            ),
          }
        }

        await bridge.loadPersistedCooldown()

        // Per-pool breaker: the global cooldown blocks everything, otherwise
        // only the current turn's quota pool is gated — switching pools works
        // with zero lockout.
        const activeCooldown = bridge.cooldownForModel(modelID)
        if (activeCooldown) {
          const secs = Math.ceil((activeCooldown.until - Date.now()) / 1000)
          return {
            stream: bridge.createImmediateTextStream(
              `Antigravity ACP cooldown active (${secs}s remaining) after upstream API error (${activeCooldown.reason}) to protect your account from retry loops.`,
              "circuit_open",
            ),
          }
        }

        // A real turn is starting on this session: cancel any idle timer and
        // drop it from the idle/warmed pools while the turn runs.
        bridge.clearIdleTracking(sessionID)

        // Foreground reservation: protects `s.proc` from idle-LRU eviction
        // while ensureAcpSession / setModel await. Released once s.activeTurn
        // is installed (which then protects the session) or on early exit.
        s.foregroundCount = (s.foregroundCount ?? 0) + 1
        try {
          // A quota-cancelled prompt resolves asynchronously server-side; don't
        // fire a new prompt on the same live proc until the previous one has
        // settled. `s.settlingPrompt` stays installed as the shared recovery
        // barrier until the cancelled prompt settles OR the wedged proc is
        // replaced (including storage cleanup) — it is never cleared before
        // awaiting, so concurrent follow-ups all join the same barrier instead
        // of racing past it. Bounded wait — a wedged proc is torn down instead.
        // The wait is tied to the exact proc + startGeneration that owned the
        // prompt: only that owner is disposed, and only if still current.
        const settling = s.settlingPrompt
        const settlingProc = s.proc
        const settlingGeneration = s.startGeneration
        if (settling) {
          let settleTimer: ReturnType<typeof setTimeout> | undefined
          const hung = await Promise.race([
            settling.then(
              () => false,
              () => false,
            ),
            new Promise<true>((resolve) => {
              settleTimer = setTimeout(() => resolve(true), SETTLING_PROMPT_TIMEOUT_MS)
            }),
          ])
          if (settleTimer) clearTimeout(settleTimer)
          if (hung) {
            if (
              settlingProc &&
              !settlingProc.isClosed &&
              s.proc === settlingProc &&
              s.startGeneration === settlingGeneration &&
              s.settlingPrompt === settling
            ) {
              bridge.intentionallyDisposed.add(settlingProc)
              bridge.activeProcs.delete(settlingProc)
              s.proc = undefined
              s.procCwd = undefined
              s.acpSessionId = undefined
              // Drop cached model/mode targets so the replacement proc below
              // is (re)configured instead of inheriting the wedged state.
              s.lastModelId = undefined
              s.lastModeApplied = undefined
              s.lastError =
                "Previous Antigravity prompt did not settle in time; started a fresh session."
              // Await the removal so the replacement session below never
              // resumes the wedged id, even if storage is slow.
              await bridge.runStorageRemove(sessionID)
              try {
                await settlingProc.dispose()
              } catch {}
              // Replaced (including storage cleanup): release the barrier.
              if (s.settlingPrompt === settling) s.settlingPrompt = undefined
            }
          }
          // Settled path: the tracked prompt clears `s.settlingPrompt` itself
          // on settle; the barrier stays until it does, so a concurrent
          // follow-up still joins it rather than racing past.
        }

        // The settling prompt may have tripped a pool breaker while we waited:
        // recheck AFTER the barrier (and before ensureAcpSession) so the
        // follow-up is blocked for that pool while unrelated pools proceed.
        {
          const postSettleCooldown = bridge.cooldownForModel(modelID)
          if (postSettleCooldown) {
            const secs = Math.ceil((postSettleCooldown.until - Date.now()) / 1000)
            return {
              stream: bridge.createImmediateTextStream(
                `Antigravity ACP cooldown active (${secs}s remaining) after upstream API error (${postSettleCooldown.reason}) to protect your account from retry loops.`,
                "circuit_open",
              ),
            }
          }
        }

        const prefixInfo = computePromptPrefixFingerprint(options.prompt)
        const revertedByEvent = s.pendingRevertSync === true || s.revertStaged === true
        const revertedByTruncation =
          !revertedByEvent &&
          (s.lastSeenAcpAssistantCount ?? 0) > 0 &&
          prefixInfo.acpAssistantCount < (s.lastSeenAcpAssistantCount ?? 0) &&
          !hasCompactionMarker(options.prompt)
        const isRevert = revertedByEvent || revertedByTruncation

        if (isRevert) {
          s.pendingRevertSync = false
          s.revertStaged = false
          const checkpoints = await bridge.loadCheckpoints(s)
          if (prefixInfo.prefixMessageCount === 0) {
            await bridge.softResetForHandoff(sessionID)
            await bridge.clearCheckpoints(s, { cleanLeafIds: true })
            s.lastSeenAcpAssistantCount = 0
          } else {
            let matchIdx = -1
            for (let i = checkpoints.length - 1; i >= 0; i--) {
              if (checkpoints[i].fingerprint === prefixInfo.fingerprint) {
                matchIdx = i
                break
              }
            }
            if (matchIdx >= 0) {
              const targetForkId = checkpoints[matchIdx].acpSessionId
              const obsoleteIds = checkpoints
                .slice(matchIdx + 1)
                .map((c) => c.acpSessionId)
                .filter((id) => id && id !== targetForkId && id !== s.acpSessionId)
              s.revertCheckpoints = checkpoints.slice(0, matchIdx)
              await bridge.persistCheckpoints(s)
              if (obsoleteIds.length > 0) {
                bridge.scheduleConversationClean(obsoleteIds)
              }
              if (s.proc && !s.proc.isClosed && s.acpSessionId && s.acpSessionId !== targetForkId) {
                await s.proc.closeSession(s.acpSessionId).catch(() => {})
              }
              s.acpSessionId = undefined
              s.acpToolsSignature = undefined
              s.lastModelId = undefined
              s.lastModeApplied = undefined
              s.pendingFreshHandoff = undefined
              s.lastContextUsed = undefined
              await bridge.runStorageSet(sessionID, targetForkId)
              s.lastSeenAcpAssistantCount = prefixInfo.acpAssistantCount
            } else {
              await bridge.softResetForHandoff(sessionID)
              await bridge.clearCheckpoints(s, { cleanLeafIds: true })
              s.lastSeenAcpAssistantCount = prefixInfo.acpAssistantCount
            }
          }
        } else {
          s.lastSeenAcpAssistantCount = Math.max(
            s.lastSeenAcpAssistantCount ?? 0,
            prefixInfo.acpAssistantCount,
          )
        }

        // T3-Code-style create_with_handoff (v0.2.0): never hit a thread lock.
        // Normal ACP-to-ACP flow (no unseen non-ACP turns) uses the raw thin
        // prompt; switching back after normal-model turns starts a fresh agy
        // session on the SAME live proc (no respawn/re-auth) and sends a
        // plain-text-only handoff (no tool/reasoning replay).
        const needsHandoff =
          s.pendingCompactionReset === true || hasUnseenNonAcpAssistantHistory(options.prompt)
        if (needsHandoff) {
          s.pendingCompactionReset = false
          await bridge.softResetForHandoff(sessionID)
        }

        let ensured: { proc: AcpProcess; acpSessionId: string; freshSession: boolean }
        try {
          ensured = await bridge.ensureAcpSession(s)
        } catch (err) {
          if (err instanceof PluginDisposedError || bridge.disposed) {
            return {
              stream: bridge.createImmediateTextStream(
                "Antigravity ACP plugin was disabled or reloaded. Send a new message to continue.",
                "plugin_disposed",
              ),
            }
          }
          if (err instanceof AgyNotFoundError || (err as NodeJS.ErrnoException)?.code === "ENOENT") {
            const msg = err instanceof Error ? err.message : String(err)
            s.lastError = msg
            bridge.notifyChanged(sessionID)
            return {
              stream: bridge.createImmediateTextStream(msg, "agy_unavailable"),
            }
          }
          throw err
        }
        let { proc, acpSessionId, freshSession } = ensured
        let ensuredGeneration = s.startGeneration

        // Apply model + thinking level target and sync effective ACP mode
        const target = resolveAcpModelTarget(bridge.catalog, modelID, variant)
        let modelApplyError: string | undefined
        const applyModelAndMode = async (): Promise<void> => {
          modelApplyError = undefined
          const wireMode = bridge.resolveWireAcpMode(s, agentHeader)
          if (s.lastModeApplied !== wireMode) {
            try {
              await proc.setMode(acpSessionId, wireMode)
              s.lastModeApplied = wireMode
            } catch (err) {
              s.lastError = err instanceof Error ? err.message : String(err)
            }
          }
          if (s.lastModelId !== target.acpModelId) {
            let applied = false
            let lastErr: unknown
            try {
              await proc.setModel(acpSessionId, target.acpModelId)
              applied = true
            } catch (err) {
              lastErr = err
              // Fallback to configOptions if combined ID isn't accepted on a model update
              try {
                await proc.setConfigOption(acpSessionId, "model", target.baseModelId)
                if (target.thoughtLevel) {
                  await proc.setConfigOption(acpSessionId, "thought_level", target.thoughtLevel)
                }
                applied = true
              } catch (fallbackErr) {
                lastErr = fallbackErr
              }
            }
            if (applied) {
              s.lastModelId = target.acpModelId
            } else {
              modelApplyError =
                lastErr instanceof Error ? lastErr.message : String(lastErr ?? "Failed to set model")
              s.lastError = modelApplyError
            }
          }
        }
        await applyModelAndMode()

        // A resetSession landing during setModel disposes `proc` and clears the
        // session: revalidate BEFORE installing s.activeTurn or calling
        // proc.prompt. If the session moved on, retry setup with the current
        // session rather than prompting a disposed process. Empty session
        // slots (test-injected ensure stubs that return without installing)
        // are not stale — only a generation bump or a *different* installed
        // proc/id indicates a reset raced us.
        const isStaleInstall = (): boolean =>
          s.startGeneration !== ensuredGeneration ||
          (s.proc !== undefined && s.proc !== proc) ||
          (s.acpSessionId !== undefined && s.acpSessionId !== acpSessionId)
        if (isStaleInstall()) {
          const retry = await bridge.ensureAcpSession(s)
          proc = retry.proc
          acpSessionId = retry.acpSessionId
          freshSession = freshSession || retry.freshSession
          ensuredGeneration = s.startGeneration
          await applyModelAndMode()
          if (isStaleInstall()) {
            throw new StaleAcpStartError()
          }
        }

        if (
          bridge.revertCheckpointsEnabled &&
          !freshSession &&
          !needsHandoff &&
          !s.isSubagent &&
          prefixInfo.prefixMessageCount > 0 &&
          typeof (proc as any).forkSession === "function"
        ) {
          const checkpoints = await bridge.loadCheckpoints(s)
          if (!checkpoints.some((c) => c.fingerprint === prefixInfo.fingerprint)) {
            try {
              let mcpServers: Array<{
                readonly type: "http"
                readonly name: string
                readonly url: string
                readonly headers?: ReadonlyArray<{ readonly name: string; readonly value: string }>
              }> = []
              if (s.codeModeEnabled) {
                await bridge.mcpRelay.start()
                mcpServers = [
                  {
                    type: "http" as const,
                    name: "oc",
                    url: bridge.mcpRelay.urlForSession(s.sessionID),
                    headers: bridge.mcpRelay.authHeaders(),
                  },
                ]
              }
              const forked = await proc.forkSession({
                sessionId: acpSessionId,
                cwd: s.cwd,
                mcpServers,
              })
              if (forked?.sessionId) {
                const forkId = String(forked.sessionId)
                await proc.closeSession(forkId).catch(() => {})
                const nextList = [
                  ...checkpoints,
                  {
                    fingerprint: prefixInfo.fingerprint,
                    acpSessionId: forkId,
                    createdAt: Date.now(),
                  },
                ]
                const evictedIds: string[] = []
                while (nextList.length > MAX_REVERT_CHECKPOINTS) {
                  const evicted = nextList.shift()
                  if (evicted?.acpSessionId && evicted.acpSessionId !== acpSessionId) {
                    evictedIds.push(evicted.acpSessionId)
                  }
                }
                s.revertCheckpoints = nextList
                await bridge.persistCheckpoints(s)
                if (evictedIds.length > 0) {
                  bridge.scheduleConversationClean(evictedIds)
                }
              }
            } catch {}
          }
        }

        // T3-Code-style create_with_handoff: plain-text-only history when
        // switching back after normal-model turns, else raw thin prompt.
        // Zero outer system prompt, zero tool schemas, zero tool/reasoning replay.
        // Fallback: if session/resume failed on an existing ACP thread, the fresh
        // session/new owns no history — hand off prior turns as plain text so the
        // earlier conversation isn't silently lost. Brand-new conversations (a
        // single user turn, nothing prior) stay on the raw thin prompt.
        // pendingFreshHandoff covers the warm path: the fresh install happened
        // in an earlier call, so this turn consumes the flag to restore history.
        const nonSystemTurnCount = options.prompt.filter((m) => m.role !== "system").length
        const hadPendingFresh = s.pendingFreshHandoff === true
        const hadFreshStart = freshSession || hadPendingFresh
        s.pendingFreshHandoff = undefined
        if (hadPendingFresh && !freshSession) {
          // Warm-installed fresh session deferred its storage write: persist
          // now that the first real turn consumed the handoff flag.
          await bridge.runStorageSet(sessionID, acpSessionId)
        }
        const promptBlocks =
          needsHandoff || (hadFreshStart && nonSystemTurnCount > 1)
            ? buildTextOnlyHandoffPromptBlocks(options.prompt, { maxChars: 16_000 })
            : buildThinAcpPromptBlocks(options.prompt)

        const turn: ActiveTurn = {
          bufferedParts: [],
          partSeq: 0,
          activeNativeTools: new Map(),
          backgroundNativeTools: new Map(),
          deferredAskQuestions: new Map(),
          deferredSudoCommands: new Map(),
          deferredMcpWrappers: new Map(),
          sudoSecretCallIds: new Set(),
          pendingSudoFollowUpBlocks: [],
          queuedSudoPromotedBlocks: [],
          toolSuccessAnswers: new Map(),
          relayedUpdateIds: new Set(),
          pendingMcpCalls: new Map(),
          dispatchedCallIds: new Set(),
          inFlightPrompts: new Set(),
          activePermissions: 0,
          activeSudoRedirects: 0,
          pendingSteerYield: bridge.hasPendingUserSteer(s),
          promptSettled: false,
        }
        s.lastContextUsed = undefined
        s.procUsedForTurn = true
        s.activeTurn = turn
        bridge.notifyChanged(sessionID)

        const stream = bridge.createBoundStream(s, turn, options.abortSignal, () => {
          const pending = bridge.promptWithLockRecovery(
            s,
            turn,
            proc,
            acpSessionId,
            promptBlocks,
            {
              modelID,
              variant,
              agentHeader,
              promptHistory: options.prompt,
            },
          )
          bridge.attachTurnPromptLifecycle(s, turn, proc, acpSessionId, modelID, pending, {
            preserveModelApplyError: modelApplyError,
          })
        })

        return { stream }
        } finally {
          s.foregroundCount = Math.max(0, (s.foregroundCount ?? 1) - 1)
          if (
            !bridge.disposed &&
            s.foregroundCount === 0 &&
            !s.activeTurn &&
            s.proc &&
            !s.proc.isClosed &&
            s.acpSessionId
          ) {
            void bridge.markSessionIdle(sessionID)
          }
        }
      },
    }
  }
}
