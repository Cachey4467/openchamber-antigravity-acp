import type { LanguageModelV3Usage } from "@ai-sdk/provider"
import type { AcpPermissionRequestParams, AcpPromptResult, AcpSessionUpdate } from "./acp-client.js"
import { ACP_PROVIDER_ID, API_ERROR_ABORT_PATTERN, type SafeContextResource } from "./history-sanitizer.js"
import type { McpToolDescriptor } from "./mcp-relay.js"
import { SUDO_SECRET_ENV } from "./sudo-secret.js"

export type AcpMode = "auto" | "accept-edits" | "default" | "plan"
export type QuotaBucket = "claude-gpt" | "gemini" | "other"
export type CooldownBucket = QuotaBucket | "global"

export const COOLDOWN_BUCKETS: readonly CooldownBucket[] = ["global", "claude-gpt", "gemini", "other"]
export const ACP_DEFAULT_CONTEXT_LIMIT = 1_048_576
export const MIN_VALID_CONTEXT_LIMIT = 32_768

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
export const LAZY_MCP_WRAPPER_TOOLS = new Set([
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
 * (either eager `mcp_oc_*` / `mcp__oc__` or `agy` v1.5+ lazy wrappers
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
    if (obj && typeof obj !== "boolean" && typeof obj === "object") {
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

export function parseContextLimit(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const n = Math.trunc(raw)
    return n >= MIN_VALID_CONTEXT_LIMIT ? n : undefined
  }
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const n = Number(raw.trim())
    return Number.isFinite(n) && n >= MIN_VALID_CONTEXT_LIMIT ? Math.trunc(n) : undefined
  }
  return undefined
}

export function parseOptionalTimeoutOption(raw: unknown): number | undefined {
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
    /\bconversation\b[^\n]*(?:\blocked\b|\balready in use\b|\bin use\b|\banother (?:process|window)\b|\bnot found\b|\bdoes not exist\b)/i.test(
      message,
    ) ||
    /\bsession\b[^\n]*(?:\blocked\b|\balready in use\b|\bin use\b|\banother (?:process|window)\b|\bnot found\b|\bdoes not exist\b)/i.test(
      message,
    ) ||
    /\bdatabase is locked\b|\bSQLITE_BUSY\b|\block file\b[^\n]*(?:\bexists\b|\bin use\b)/i.test(
      message,
    )
  )
}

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
export function isGlobalBreakerError(message: string): boolean {
  return /\(code 403\)|PERMISSION_DENIED/i.test(message)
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

export function buildUsage(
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

export function sanitizeMcpToolName(name: string, used: Set<string>): string {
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

export function enrichMcpToolDescription(toolName: string, rawDescription: string): string {
  const base = rawDescription.trim() || `OpenCode tool: ${toolName}`
  if (toolName === "subagent") {
    return `${base}\n\nOpenCode agents include "explore" (read-only search/review), "general", "build", and "plan". Optional \`model\` uses "<provider>/<modelID>" (run \`opencode models\` only if you need to look up an exact model ID).`
  }
  if (toolName === "execute") {
    return `${base}\n\nOpenCode Code Mode JavaScript runtime: call \`await tools.<namespace>.<tool>(...)\` or \`await search({ query })\` to inspect hidden MCP and workspace tool namespaces.`
  }
  return base
}

export function buildDescriptors(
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

export function buildHostMcpInstructions(params: {
  readonly tools: Record<string, unknown>
  readonly resources: readonly SafeContextResource[]
  readonly platform: NodeJS.Platform
}): string {
  const { tools, resources, platform } = params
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
    platform !== "win32" && Object.hasOwn(tools, "openchamber_secret")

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
}

export function extractToolContentText(update: AcpSessionUpdate): unknown {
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

export function isTerminalToolStatus(status: string): boolean {
  const norm = status.trim().toLowerCase()
  return (
    norm === "completed" ||
    norm === "failed" ||
    norm === "error" ||
    norm === "cancelled" ||
    norm === "canceled" ||
    norm === "rejected"
  )
}
