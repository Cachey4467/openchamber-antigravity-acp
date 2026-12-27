import { createHash } from "node:crypto"
import type {
  LanguageModelV3Prompt,
  LanguageModelV3ToolResultOutput,
} from "@ai-sdk/provider"
import type { AcpContentBlock } from "./acp-client.js"

export const ACP_PROVIDER_ID = "antigravity-acp"

export const UNSAFE_INTERNAL_SIGNATURE = /\bsession_move\b|tools\.opencode\./i

export const API_ERROR_ABORT_PATTERN =
  /API error \(attempt \d+\)|RESOURCE_EXHAUSTED|Individual quota reached|\(code 429\)|\(code 403\)|PERMISSION_DENIED/i

/**
 * Matches only `agy acp`'s own retry/error banner lines inside streamed
 * `agent_message_chunk` output (e.g. `⚠️ API error (attempt 1): ...`), so
 * normal assistant prose or compaction summaries quoting error constants like
 * `RESOURCE_EXHAUSTED` or `(code 429)` never falsely abort turns or trip
 * cooldowns.
 */
export const STREAMED_API_ERROR_PATTERN = /^\s*(?:⚠\uFE0F?[ \t]*)?API error \(attempt \d+\):[^\r\n]*/im

export function extractStreamedApiErrorBanner(text: string): string | undefined {
  const m = STREAMED_API_ERROR_PATTERN.exec(text)
  return m ? m[0].trim() : undefined
}

export const ACP_COMMAND_NOTICE_PREFIX = "[Antigravity ACP]"

export function isAcpCommandNoticeMessage(msg: any): boolean {
  if (!msg || msg.role !== "user" || !Array.isArray(msg.content)) return false
  const texts = msg.content
    .filter((p: any) => p?.type === "text" && typeof p.text === "string")
    .map((p: any) => p.text.trim())
    .filter(Boolean)
  return texts.length > 0 && texts.every((t: string) => t.startsWith(ACP_COMMAND_NOTICE_PREFIX))
}

const ALLOWED_INSTRUCTION_KEYS = new Set([
  "core/instructions",
  "core/skill-guidance",
  "core/mcp-guidance",
  "core/codemode",
])

function truncateText(text: string, maxLen = 6000): string {
  if (text.length <= maxLen) return text
  return `${text.slice(0, maxLen)}\n... [truncated ${text.length - maxLen} chars]`
}

function stringifyCompact(value: unknown, maxLen = 2000): string {
  if (typeof value === "string") return truncateText(value, maxLen)
  try {
    return truncateText(JSON.stringify(value), maxLen)
  } catch {
    return truncateText(String(value), maxLen)
  }
}

function summarizeToolResultValue(result: any): string {
  if (!result || typeof result !== "object") return stringifyCompact(result)
  if (result.type === "content" && Array.isArray(result.value)) {
    return result.value
      .map((item: any) =>
        item?.type === "text"
          ? String(item.text ?? "")
          : `[file ${item?.mime ?? ""} ${item?.name ?? ""}]`,
      )
      .join("\n")
  }
  if ("value" in result) return stringifyCompact(result.value, 6000)
  return stringifyCompact(result, 6000)
}

/**
 * Rewrites Antigravity providerExecuted (hosted) tool calls/results into plain text blocks
 * when a non-Antigravity model runs next, preventing Anthropic/OpenAI protocol serializers
 * from rejecting unfamiliar server-executed tool names.
 */
export function sanitizeForNonAcpModel(messages: any[]): void {
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (!msg || !Array.isArray(msg.content)) continue
    if (msg.role !== "assistant") continue

    let changed = false
    const nextContent: any[] = []
    for (const part of msg.content) {
      if (!part || typeof part !== "object") {
        nextContent.push(part)
        continue
      }

      const isAcpHosted =
        (part.type === "tool-call" || part.type === "tool-result") &&
        part.providerExecuted === true &&
        (Boolean(part.providerMetadata?.[ACP_PROVIDER_ID]) ||
          String(part.name ?? "").startsWith("acp_"))

      if (isAcpHosted) {
        changed = true
        if (part.type === "tool-call") {
          nextContent.push({
            type: "text",
            text: `[Antigravity tool call \`${part.name}\`: ${stringifyCompact(part.input, 1200)}]`,
          })
        } else {
          nextContent.push({
            type: "text",
            text: `[Antigravity tool \`${part.name}\` result: ${summarizeToolResultValue(part.result)}]`,
          })
        }
        continue
      }

      nextContent.push(part)
    }

    if (changed) {
      const merged = mergeAdjacentTextParts(nextContent)
      messages[i] =
        merged.length > 0
          ? { ...msg, content: merged }
          : {
              ...msg,
              content: [{
                type: "text",
                text: "[Antigravity turn completed]",
              }],
            }
    }
  }
}

/**
 * Rewrites native compaction parts, effort parts, and provider media refs before
 * OpenCode's AI SDK adapter serializes history into LanguageModelV3Prompt.
 */
export function sanitizeForAcpModel(messages: any[]): void {
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (!msg || !Array.isArray(msg.content)) continue

    let changed = false
    const nextContent: any[] = []
    for (const part of msg.content) {
      if (!part || typeof part !== "object") {
        nextContent.push(part)
        continue
      }
      if (part.type === "compaction") {
        changed = true
        nextContent.push({
          type: "text",
          text: part.text
            ? `[Prior conversation summary]\n${String(part.text)}`
            : "[Prior conversation checkpoint]",
        })
        continue
      }
      if (part.type === "effort") {
        changed = true
        continue
      }
      if (part.type === "media" && part.media?.source?.type === "ref") {
        changed = true
        nextContent.push({
          type: "text",
          text: `[Provider media ref ${String(part.media.source.provider ?? "")}:${String(part.media.source.id ?? "")}]`,
        })
        continue
      }
      nextContent.push(part)
    }

    if (changed) {
      const merged = mergeAdjacentTextParts(nextContent)
      messages[i] =
        msg.role === "assistant" && merged.length === 0
          ? { ...msg, content: [{ type: "text", text: "[Prior assistant step]" }] }
          : { ...msg, content: merged }
    }
  }
}

function mergeAdjacentTextParts(parts: any[]): any[] {
  const out: any[] = []
  for (const part of parts) {
    const prev = out[out.length - 1]
    if (
      part?.type === "text" &&
      prev?.type === "text" &&
      !part.providerMetadata &&
      !prev.providerMetadata
    ) {
      out[out.length - 1] = {
        ...prev,
        text: `${prev.text}\n${part.text}`,
      }
    } else {
      out.push(part)
    }
  }
  return out
}

export function extractToolResultsFromPrompt(
  prompt: LanguageModelV3Prompt,
  expectedCallIds: ReadonlySet<string>,
): Map<string, { text: string; isError: boolean }> {
  const results = new Map<string, { text: string; isError: boolean }>()
  for (let i = prompt.length - 1; i >= 0; i--) {
    const msg = prompt[i]
    if (msg.role !== "tool" && msg.role !== "assistant") continue
    for (const part of msg.content) {
      if (part.type !== "tool-result") continue
      if (!expectedCallIds.has(part.toolCallId) || results.has(part.toolCallId)) continue
      results.set(part.toolCallId, formatToolResultOutput(part.output))
    }
    if (results.size >= expectedCallIds.size) break
  }
  return results
}

function formatToolResultOutput(output: LanguageModelV3ToolResultOutput): {
  text: string
  isError: boolean
} {
  switch (output.type) {
    case "text":
      return { text: output.value, isError: false }
    case "json":
      return { text: JSON.stringify(output.value), isError: false }
    case "error-text":
      return { text: output.value, isError: true }
    case "error-json":
      return { text: JSON.stringify(output.value), isError: true }
    case "execution-denied":
      return {
        text: output.reason ? `Tool execution denied: ${output.reason}` : "Tool execution denied",
        isError: true,
      }
    case "content": {
      const text = output.value
        .map((c) => {
          if (c.type === "text") return c.text
          if (c.type === "file-data" || c.type === "image-data") {
            const fname = "filename" in c ? c.filename : undefined
            return `[Attachment ${c.mediaType}${fname ? `: ${fname}` : ""}]`
          }
          if (c.type === "file-url" || c.type === "image-url") {
            return `[Attachment URL: ${c.url}]`
          }
          return "[Attachment]"
        })
        .join("\n")
      return { text, isError: false }
    }
    default:
      return { text: stringifyCompact(output), isError: false }
  }
}

function hasAcpMarker(msg: LanguageModelV3Prompt[number]): boolean {
  if (msg.role !== "assistant") return false
  const msgOpts = (msg as any).providerOptions
  if (msgOpts && ACP_PROVIDER_ID in msgOpts) return true
  const msgMeta = (msg as any).providerMetadata
  if (msgMeta && ACP_PROVIDER_ID in msgMeta) return true
  return (msg.content as any[]).some((part) => {
    if (!part || typeof part !== "object") return false
    const partOpts = (part as any).providerOptions
    if (partOpts && ACP_PROVIDER_ID in partOpts) return true
    const partMeta = (part as any).providerMetadata
    return !!(partMeta && ACP_PROVIDER_ID in partMeta)
  })
}

function formatMessageForCatchUp(msg: LanguageModelV3Prompt[number]): string {
  if (msg.role === "system") return ""
  const chunks: string[] = []
  for (const part of msg.content) {
    if (part.type === "text") {
      if (part.text.trim()) chunks.push(part.text)
    } else if (part.type === "file") {
      chunks.push(`[file ${part.mediaType}${part.filename ? ` ${part.filename}` : ""}]`)
    } else if (part.type === "tool-call") {
      chunks.push(`[tool-call ${part.toolName}(${stringifyCompact(part.input, 800)})]`)
    } else if (part.type === "tool-result") {
      const formatted = formatToolResultOutput(part.output)
      chunks.push(
        `[tool-result ${part.toolName}${formatted.isError ? " ERROR" : ""}: ${truncateText(formatted.text, 2000)}]`,
      )
    }
  }
  if (chunks.length === 0) return ""
  return `[${msg.role.toUpperCase()}]: ${chunks.join("\n")}`
}

function normalizeMediaType(mediaType: string): string {
  return mediaType.trim().toLowerCase().split(";")[0]?.trim() ?? ""
}

export function fileDataToBase64(data: Uint8Array | string | URL): string | undefined {
  if (data instanceof Uint8Array) {
    return Buffer.from(data).toString("base64")
  }
  if (data instanceof URL) {
    return data.protocol === "data:" ? fileDataToBase64(data.href) : undefined
  }
  if (typeof data === "string") {
    // data: URIs carry inline base64 after the marker (RFC 2397 is case-insensitive
    // on both scheme and `;base64` token). The wrapper regex alone is not trusted:
    // the captured payload must itself be valid non-empty base64 (no whitespace,
    // padded length, base64 alphabet only).
    if (/^data:/i.test(data)) {
      const match = /^data:[^,]*;base64,(.*)$/is.exec(data)
      if (!match) return undefined
      const payload = match[1]
      if (!payload || payload.length === 0) return undefined
      if (/\s/.test(payload)) return undefined
      if (payload.length % 4 !== 0) return undefined
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(payload)) return undefined
      return payload
    }
    // Raw inline base64 is also accepted (no URL/path/whitespace, valid
    // alphabet, padded length). Anything else — URLs, filesystem paths,
    // plain strings, refs — falls back to an "[Attached file]" placeholder
    // and is never sent as image bytes.
    if (isInlineBase64(data)) return data
    return undefined
  }
  return undefined
}

/**
 * Conservative inline-base64 test: standard alphabet only, padded length, a
 * minimum size so short ids/tokens never masquerade as images, and no URL,
 * scheme, or whitespace markers anywhere in the string.
 *
 * Real base64-encoded JPEGs start with `/9j/` — a leading `/` alone must NOT
 * reject them. Only known filesystem path prefixes (`/tmp/`, `/var/`,
 * `/home/`, `/Users/`, `/etc/`, `/usr/`, `/opt/`, `./`, `../`, `~/`) plus
 * backslashes still reject; everything else starting with `/` that matches
 * the base64 alphabet is accepted as inline image bytes.
 */
const KNOWN_PATH_PREFIXES = [
  "/tmp/",
  "/var/",
  "/home/",
  "/Users/",
  "/etc/",
  "/usr/",
  "/opt/",
  "./",
  "../",
  "~/",
] as const

function isInlineBase64(data: string): boolean {
  if (data.length < 32 || data.length % 4 !== 0) return false
  if (/\s/.test(data)) return false
  if (data.includes("://")) return false
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(data)) return false
  if (data.includes("\\")) return false
  for (const prefix of KNOWN_PATH_PREFIXES) {
    if (data.startsWith(prefix)) return false
  }
  // Unix-path-shaped strings like `/workspace/assets/screenshots/abcdef` use
  // only path-safe chars and slashes but are not image bytes. A leading `/`
  // with 2+ path-like segments (`[A-Za-z0-9_.-]+`) and no base64-only markers
  // (`=` padding or `+`) is rejected — except real JPEG base64, which starts
  // with `/9j/` and must keep working.
  if (data.startsWith("/") && !data.startsWith("/9j/")) {
    const rest = data.slice(1)
    if (rest.includes("/")) {
      const segments = data.split("/").filter(Boolean)
      if (
        segments.length >= 2 &&
        segments.every((seg) => /^[A-Za-z0-9_.\-]+$/.test(seg)) &&
        !/[+=]/.test(data)
      ) {
        return false
      }
    }
  }
  return /^[A-Za-z0-9+/]*={0,2}$/.test(data)
}

/**
 * Legacy cross-model catch-up builder (pre-Thin mode).
 * @deprecated Strict Thin ACP Mode must use {@link buildThinAcpPromptBlocks} —
 * non-ACP turns are never replayed upstream (see `hasNonAcpAssistantHistory`).
 * Kept only for backward compatibility; not used by the bridge.
 */
export function buildAcpPromptBlocks(
  prompt: LanguageModelV3Prompt,
  options?: { readonly forceFullHistory?: boolean },
): AcpContentBlock[] {
  const nonSystem = prompt.filter((m) => m.role !== "system")
  if (nonSystem.length === 0) {
    return [{ type: "text", text: "Continue." }]
  }

  let lastAcpIdx = -1
  if (!options?.forceFullHistory) {
    for (let i = nonSystem.length - 1; i >= 0; i--) {
      if (hasAcpMarker(nonSystem[i])) {
        lastAcpIdx = i
        break
      }
    }
  }

  const unseen = nonSystem.slice(lastAcpIdx + 1)
  if (unseen.length === 0) {
    const tail = nonSystem[nonSystem.length - 1]
    const fallback = formatMessageForCatchUp(tail)
    return [{ type: "text", text: fallback || "Continue." }]
  }

  // Last user message is the active turn trigger; everything in `unseen` before it came from other models
  let lastUserIdx = unseen.length - 1
  while (lastUserIdx >= 0 && unseen[lastUserIdx].role !== "user") {
    lastUserIdx--
  }

  const priorMsgs = lastUserIdx > 0 ? unseen.slice(0, lastUserIdx) : lastUserIdx < 0 ? unseen : []
  const currentUserMsg = lastUserIdx >= 0 ? unseen[lastUserIdx] : undefined

  const blocks: AcpContentBlock[] = []
  const catchUpLines = priorMsgs.map(formatMessageForCatchUp).filter(Boolean)
  if (catchUpLines.length > 0) {
    blocks.push({
      type: "text",
      text: `<conversation_context_from_other_models>\n${catchUpLines.join("\n\n")}\n</conversation_context_from_other_models>\n`,
    })
  }

  if (currentUserMsg && currentUserMsg.role === "user") {
    for (const part of currentUserMsg.content) {
      if (part.type === "text") {
        if (part.text.length > 0) {
          blocks.push({ type: "text", text: part.text })
        }
      } else if (part.type === "file") {
        const b64 = fileDataToBase64(part.data)
        const mimeType = normalizeMediaType(part.mediaType)
        if (mimeType.startsWith("image/") && b64) {
          blocks.push({ type: "image", data: b64, mimeType })
        } else {
          blocks.push({
            type: "text",
            text: `[Attached file: ${part.filename ?? "file"} (${part.mediaType})]`,
          })
        }
      }
    }
  }

  if (blocks.length === 0) {
    blocks.push({ type: "text", text: "Continue." })
  }
  return blocks
}

function appendUserMessageBlocks(
  msg: LanguageModelV3Prompt[number],
  blocks: AcpContentBlock[],
): void {
  if (msg.role !== "user") return
  for (const part of msg.content) {
    if (part.type === "text") {
      if (part.text.length > 0) {
        blocks.push({ type: "text", text: part.text })
      }
    } else if (part.type === "file") {
      const b64 = fileDataToBase64(part.data)
      const mimeType = normalizeMediaType(part.mediaType)
      if (mimeType.startsWith("image/") && b64) {
        blocks.push({ type: "image", data: b64, mimeType })
      } else if (mimeType.startsWith("audio/") && b64) {
        blocks.push({ type: "audio", data: b64, mimeType })
      } else {
        blocks.push({
          type: "text",
          text: `[Attached file: ${part.filename ?? "file"} (${part.mediaType})]`,
        })
      }
    }
  }
}

/**
 * Returns the trailing unseen user/synthetic messages after the last assistant
 * turn (and the index where that trailing slice begins in `nonSystem`).
 */
export function splitTrailingUserMessages(nonSystem: readonly LanguageModelV3Prompt[number][]): {
  readonly priorMsgs: LanguageModelV3Prompt[number][]
  readonly trailingUsers: LanguageModelV3Prompt[number][]
} {
  let lastAssistantIdx = -1
  for (let i = nonSystem.length - 1; i >= 0; i--) {
    if (nonSystem[i].role === "assistant") {
      lastAssistantIdx = i
      break
    }
  }
  const trailingUsers: LanguageModelV3Prompt[number][] = []
  let firstTrailingUserIdx = -1
  for (let i = lastAssistantIdx + 1; i < nonSystem.length; i++) {
    if (nonSystem[i].role === "user") {
      if (firstTrailingUserIdx === -1) firstTrailingUserIdx = i
      trailingUsers.push(nonSystem[i])
    }
  }
  if (trailingUsers.length === 0) {
    // Fallback if a non-user message trails after the last user message.
    let lastUserIdx = nonSystem.length - 1
    while (lastUserIdx >= 0 && nonSystem[lastUserIdx].role !== "user") {
      lastUserIdx--
    }
    if (lastUserIdx >= 0) {
      return {
        priorMsgs: nonSystem.slice(0, lastUserIdx),
        trailingUsers: [nonSystem[lastUserIdx]],
      }
    }
    return { priorMsgs: [...nonSystem], trailingUsers: [] }
  }
  return {
    priorMsgs: firstTrailingUserIdx > 0 ? nonSystem.slice(0, firstTrailingUserIdx) : [],
    trailingUsers,
  }
}

function isCompactionCheckpointMessage(msg: LanguageModelV3Prompt[number]): boolean {
  if (!Array.isArray(msg?.content)) return false
  return (msg.content as any[]).some(
    (part) =>
      part?.type === "text" &&
      typeof part.text === "string" &&
      (part.text.includes("<conversation-checkpoint>") ||
        part.text.includes("[Prior conversation summary]") ||
        part.text.includes("[Prior conversation checkpoint]")),
  )
}

/**
 * Computes a deterministic content signature for a user message that matches
 * identically between OpenCode's `SessionRequestMessage` (in `context` hook)
 * and AI SDK's `LanguageModelV3Prompt` user message (in `doStream`), so steer
 * deduplication stays accurate even if later plugins insert synthetic messages.
 */
export function computeUserMessageSteerSignature(msg: any): string {
  if (!msg || !Array.isArray(msg.content)) return ""
  const chunks: string[] = []
  for (const part of msg.content) {
    if (!part || typeof part !== "object") continue
    if (part.type === "text" && typeof part.text === "string") {
      const trimmed = part.text.trim()
      if (trimmed) chunks.push(`t:${trimmed}`)
    } else if (part.type === "file") {
      const mime = typeof part.mediaType === "string" ? part.mediaType : ""
      const name = typeof part.filename === "string" ? part.filename : ""
      chunks.push(`f:${mime}:${name}`)
    } else if (part.type === "media") {
      const mime =
        typeof part.media?.source?.mediaType === "string" ? part.media.source.mediaType : ""
      const name = typeof part.filename === "string" ? part.filename : ""
      chunks.push(`f:${mime}:${name}`)
    }
  }
  return chunks.join("\n\0\n")
}

/**
 * Filters trailing user messages against positional indices and/or content
 * signature counts (from steer deduplication). Returns the messages that still
 * need to be sent and how many trailing user messages were skipped.
 */
export function filterTrailingUsersBySteerDedup<T>(
  trailingUsers: readonly T[],
  options?: {
    readonly skipTrailingUserIndices?: ReadonlySet<number>
    readonly skipTrailingUserSignatures?: ReadonlyMap<string, number>
  },
): { readonly kept: T[]; readonly skippedCount: number } {
  const remainingSigs =
    options?.skipTrailingUserSignatures && options.skipTrailingUserSignatures.size > 0
      ? new Map(options.skipTrailingUserSignatures)
      : undefined
  const kept: T[] = []
  let skippedCount = 0
  for (let i = 0; i < trailingUsers.length; i++) {
    if (options?.skipTrailingUserIndices?.has(i)) {
      skippedCount++
      continue
    }
    if (remainingSigs) {
      const sig = computeUserMessageSteerSignature(trailingUsers[i])
      const count = sig ? (remainingSigs.get(sig) ?? 0) : 0
      if (count > 0) {
        if (count === 1) remainingSigs.delete(sig)
        else remainingSigs.set(sig, count - 1)
        skippedCount++
        continue
      }
    }
    kept.push(trailingUsers[i])
  }
  return { kept, skippedCount }
}

/**
 * Thin-client prompt builder (ToS-compliant).
 * Sends ONLY the unseen trailing human/synthetic user messages since the last
 * assistant turn to `agy acp` with zero injected OpenCode system prompt, zero
 * `<workspace_tools_bridge>` preamble, and zero OpenCode tool/skill
 * serialization. Antigravity owns its own session history via `session/new` /
 * `session/resume` — never replay non-ACP turns.
 */
export function buildThinAcpPromptBlocks(
  prompt: LanguageModelV3Prompt,
  options?: {
    readonly skipTrailingUserIndices?: ReadonlySet<number>
    readonly skipTrailingUserSignatures?: ReadonlyMap<string, number>
  },
): AcpContentBlock[] {
  const nonSystem = prompt.filter((m) => m.role !== "system")
  if (nonSystem.length === 0) {
    return [{ type: "text", text: "Continue." }]
  }
  const { trailingUsers } = splitTrailingUserMessages(nonSystem)
  const filteredTrailing = trailingUsers.filter((msg) => !isAcpCommandNoticeMessage(msg))
  const { kept } = filterTrailingUsersBySteerDedup(filteredTrailing, options)
  const hasNonCompactionUser = kept.some((msg) => !isCompactionCheckpointMessage(msg))
  const blocks: AcpContentBlock[] = []
  for (const msg of kept) {
    // On a live ACP session that already owns server-side history, omit a
    // leading OpenCode compaction checkpoint when a newer user prompt follows.
    if (hasNonCompactionUser && isCompactionCheckpointMessage(msg)) continue
    appendUserMessageBlocks(msg, blocks)
  }
  if (blocks.length === 0) {
    blocks.push({ type: "text", text: "Continue." })
  }
  return blocks
}

/**
 * Extracts any user/synthetic messages that OpenCode appended AFTER the tool
 * result messages matching `expectedCallIds` (e.g. a steer or synthetic wake
 * promoted while an OpenCode tool call was executing).
 */
export function extractUserBlocksAfterToolResults(
  prompt: LanguageModelV3Prompt,
  expectedCallIds: ReadonlySet<string>,
): AcpContentBlock[] {
  let lastMatchedToolIdx = -1
  for (let i = prompt.length - 1; i >= 0; i--) {
    const msg = prompt[i]
    if (msg.role !== "tool" && msg.role !== "assistant") continue
    const hasMatch = msg.content.some(
      (part) => part.type === "tool-result" && expectedCallIds.has(part.toolCallId),
    )
    if (hasMatch) {
      lastMatchedToolIdx = i
      break
    }
  }
  if (lastMatchedToolIdx === -1) return []
  const blocks: AcpContentBlock[] = []
  for (let i = lastMatchedToolIdx + 1; i < prompt.length; i++) {
    if (prompt[i].role === "user") {
      appendUserMessageBlocks(prompt[i], blocks)
    }
  }
  return blocks
}

/**
 * Builds plain-text prompt blocks for isolated auxiliary OpenCode requests
 * (`compaction`, `generate`, `title`) running in a throwaway ACP session with
 * zero tools.
 */
export function buildAuxiliaryPromptBlocks(
  prompt: LanguageModelV3Prompt,
  options?: { readonly maxChars?: number },
): AcpContentBlock[] {
  const maxChars = options?.maxChars ?? 64_000
  const systemParts: string[] = []
  const conversationLines: string[] = []
  const trailingUserBlocks: AcpContentBlock[] = []

  const nonSystem = prompt.filter((m) => m.role !== "system")
  const { priorMsgs, trailingUsers } = splitTrailingUserMessages(nonSystem)
  // When OpenCode flattens history on overflow (`flattenAndDropOldest`), it can
  // emit consecutive `user` messages (`[flattenedTranscriptUser, summaryInstructionUser]`)
  // with zero `assistant` turns in between. Keep ONLY the final user message as
  // the unclipped instruction and fold earlier consecutive user messages into
  // the clipped `<conversation_transcript>` budget so huge flattened transcripts
  // never bypass `maxChars` and truncate the trailing summary instruction.
  const transcriptMsgs =
    trailingUsers.length > 1
      ? [...priorMsgs, ...trailingUsers.slice(0, -1)]
      : priorMsgs
  const finalUserMsgs = trailingUsers.length > 1 ? [trailingUsers[trailingUsers.length - 1]!] : trailingUsers

  for (const msg of prompt) {
    if (msg.role === "system") {
      const text = typeof msg.content === "string" ? msg.content.trim() : ""
      if (text) systemParts.push(stripUnsafeInternalLines(text))
    }
  }

  for (const msg of transcriptMsgs) {
    if (isLocalStatusMessage(msg as any) || isAcpCommandNoticeMessage(msg)) continue
    const formatted = formatMessageForCatchUp(msg)
    if (formatted) conversationLines.push(formatted)
  }

  for (const userMsg of finalUserMsgs) {
    if (isAcpCommandNoticeMessage(userMsg)) continue
    appendUserMessageBlocks(userMsg, trailingUserBlocks)
  }

  const trailingTextChars = trailingUserBlocks.reduce(
    (sum, b) => sum + (b.type === "text" ? b.text.length : 0),
    0,
  )

  const headerSections: string[] = []
  if (systemParts.length > 0) {
    headerSections.push(systemParts.join("\n\n"))
  }
  if (conversationLines.length > 0) {
    const joined = conversationLines.join("\n\n")
    const reservedForTrailing = Math.min(trailingTextChars, Math.floor(maxChars * 0.4))
    const budget = Math.max(1000, maxChars - headerSections.join("\n\n").length - reservedForTrailing)
    const clipped =
      joined.length > budget
        ? `... [earlier context omitted]\n${joined.slice(joined.length - budget)}`
        : joined
    headerSections.push(`<conversation_transcript>\n${clipped}\n</conversation_transcript>`)
  }

  const headerText = headerSections.join("\n\n")
  const remainingForTrailing = Math.max(1000, maxChars - headerText.length)
  const boundedTrailingBlocks: AcpContentBlock[] = []
  let usedTrailingChars = 0
  for (const b of trailingUserBlocks) {
    if (b.type !== "text") {
      boundedTrailingBlocks.push(b)
      continue
    }
    if (usedTrailingChars + b.text.length <= remainingForTrailing) {
      boundedTrailingBlocks.push(b)
      usedTrailingChars += b.text.length
      continue
    }
    // Single oversized user block (e.g. merged flattened transcript + trailing
    // summary template): preserve the trailing instruction tail and recent context.
    const avail = Math.max(512, remainingForTrailing - usedTrailingChars)
    const marker = "\n... [middle context omitted] ...\n"
    if (avail <= marker.length + 64) {
      boundedTrailingBlocks.push({
        type: "text",
        text: b.text.slice(b.text.length - avail),
      })
    } else {
      const headLen = Math.min(1024, Math.floor((avail - marker.length) * 0.25))
      const tailLen = avail - marker.length - headLen
      boundedTrailingBlocks.push({
        type: "text",
        text: `${b.text.slice(0, headLen)}${marker}${b.text.slice(b.text.length - tailLen)}`,
      })
    }
    usedTrailingChars = remainingForTrailing
  }

  const blocks: AcpContentBlock[] = []
  if (headerText.length > 0) {
    blocks.push({ type: "text", text: headerText })
  }
  blocks.push(...boundedTrailingBlocks)
  if (blocks.length === 0) {
    blocks.push({ type: "text", text: "Continue." })
  }
  return blocks
}

/**
 * Detects OpenCode session history produced by non-ACP models.
 * In Thin ACP Mode Antigravity owns its own session history, so a thread that
 * already contains non-ACP assistant turns must not be replayed into `agy acp`
 * — the user should start a fresh session or run `/agy-reset`.
 */
export function hasNonAcpAssistantHistory(prompt: LanguageModelV3Prompt): boolean {
  for (const msg of prompt) {
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue
    if (msg.content.length === 0) continue
    if (!hasAcpMarker(msg)) return true
  }
  return false
}

/**
 * Local plugin status/cooldown replies (circuit-open, restart-skip, missing
 * CLI) are emitted by `createImmediateTextStream` with a
 * `{ [ACP_PROVIDER_ID]: { localStatus: true } }` marker. They are neither ACP
 * turns nor foreign model turns and must be skipped when scanning history.
 */
export function isLocalStatusMessage(msg: LanguageModelV3Prompt[number]): boolean {
  const check = (holder: any): boolean => {
    if (!holder || typeof holder !== "object") return false
    const meta = holder.providerMetadata?.[ACP_PROVIDER_ID] ?? holder.providerOptions?.[ACP_PROVIDER_ID]
    return !!meta && typeof meta === "object" && (meta as any).localStatus === true
  }
  if (check(msg)) return true
  if (check((msg as any).providerOptions)) return true
  if (check((msg as any).providerMetadata)) return true
  const content = (msg as any).content
  if (Array.isArray(content)) {
    for (const part of content) {
      if (!part || typeof part !== "object") continue
      if (check(part)) return true
    }
  }
  return false
}

/**
 * T3-Code-style `create_with_handoff` detector.
 * Returns true only when there are UNSEEN non-ACP assistant turns since the
 * last ACP turn (i.e. the user switched to a normal model and back).
 * Normal ACP-to-ACP flow (only ACP assistant turns + latest user) returns false.
 *
 * Local plugin status replies (`localStatus: true`) are skipped entirely:
 * they are neither a completed ACP handoff checkpoint nor a foreign model turn.
 */
export function hasUnseenNonAcpAssistantHistory(prompt: LanguageModelV3Prompt): boolean {
  const nonSystem = prompt.filter((m) => m.role !== "system")
  if (nonSystem.length === 0) return false
  let lastAcpIdx = -1
  for (let i = nonSystem.length - 1; i >= 0; i--) {
    const msg = nonSystem[i] as any
    if (isLocalStatusMessage(msg)) continue
    if (hasAcpMarker(nonSystem[i])) {
      lastAcpIdx = i
      break
    }
  }
  const unseen = nonSystem.slice(lastAcpIdx + 1)
  for (const msg of unseen) {
    if (isLocalStatusMessage(msg as any)) continue
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue
    if (msg.content.length === 0) continue
    if (!hasAcpMarker(msg)) return true
  }
  return false
}

export const TEXT_ONLY_HANDOFF_HEADER =
  "Historical conversation context (plain text only; not a new request; native tool/reasoning state is not replayed):"

/** Appended when a single over-budget history line must be cut to fit. */
const HANDOFF_TRUNCATION_MARKER = "\n... [truncated]"

function extractHistoryText(msg: LanguageModelV3Prompt[number]): string {
  const chunks: string[] = []
  for (const part of msg.content) {
    if (!part || typeof part !== "object") continue
    if (part.type === "text" && typeof (part as any).text === "string" && (part as any).text.trim()) {
      chunks.push((part as any).text.trim())
    }
    // Deliberately dropped: file, image, tool-call, tool-result, reasoning,
    // and any other non-text parts (no tool/reasoning replay, no attachments).
  }
  return chunks.join("\n").trim()
}

/**
 * T3-Code-style `create_with_handoff` prompt builder (v0.2.0).
 * Plain-text-only handoff: ONLY `[Historical user]` / `[Historical assistant]`
 * text turns (capped at `maxChars`, default 16,000), dropping all reasoning,
 * tool calls, tool results, schemas, todos, and approvals — followed by the
 * latest raw user prompt + attachments. Zero `<workspace_tools_bridge>`,
 * zero OpenCode system prompt, zero tool schema injection.
 */
export function buildTextOnlyHandoffPromptBlocks(
  prompt: LanguageModelV3Prompt,
  options?: {
    readonly maxChars?: number
    readonly skipTrailingUserIndices?: ReadonlySet<number>
    readonly skipTrailingUserSignatures?: ReadonlyMap<string, number>
  },
): AcpContentBlock[] {
  const maxChars = options?.maxChars ?? 16_000
  const nonSystem = prompt.filter((m) => m.role !== "system")
  if (nonSystem.length === 0) {
    return [{ type: "text", text: "Continue." }]
  }
  const { priorMsgs, trailingUsers } = splitTrailingUserMessages(nonSystem)

  const lines: string[] = []
  for (const msg of priorMsgs) {
    if (msg.role !== "user" && msg.role !== "assistant") continue
    // Local plugin status/cooldown notices and zero-token `/agy-*` command
    // output are harness UI notices, not conversation history.
    if (isLocalStatusMessage(msg as any) || isAcpCommandNoticeMessage(msg)) continue
    const text = extractHistoryText(msg)
    if (!text) continue
    lines.push(msg.role === "user" ? `[Historical user]: ${text}` : `[Historical assistant]: ${text}`)
  }

  // Newest-first budget: drop oldest lines first so the most recent context survives.
  // The header line is framing overhead reserved up front (the "\n\n"
  // separators and trailing newline are already counted by the +2 per line
  // below), so the entire historical block (excluding the latest user prompt)
  // never exceeds maxChars. The truncation marker length is reserved too.
  const framingOverhead = TEXT_ONLY_HANDOFF_HEADER.length
  const budget = Math.max(0, maxChars - framingOverhead)
  let total = lines.reduce((sum, l) => sum + l.length + 2, 0)
  while (lines.length > 1 && total > budget) {
    const dropped = lines.shift()!
    total -= dropped.length + 2
  }
  if (lines.length === 1 && lines[0].length + 2 > budget) {
    if (budget <= HANDOFF_TRUNCATION_MARKER.length + 2) {
      lines.length = 0
    } else {
      lines[0] = `${lines[0].slice(0, budget - HANDOFF_TRUNCATION_MARKER.length - 2)}${HANDOFF_TRUNCATION_MARKER}`
    }
  }

  const blocks: AcpContentBlock[] = []
  if (lines.length > 0) {
    blocks.push({
      type: "text",
      text: `${TEXT_ONLY_HANDOFF_HEADER}\n${lines.join("\n\n")}\n`,
    })
  }

  const { kept } = filterTrailingUsersBySteerDedup(
    trailingUsers.filter((m) => !isAcpCommandNoticeMessage(m)),
    options,
  )
  for (const msg of kept) {
    appendUserMessageBlocks(msg, blocks)
  }

  if (blocks.length === 0) {
    blocks.push({ type: "text", text: "Continue." })
  }
  return blocks
}

/**
 * Removes any line matching internal OpenCode signatures from arbitrary text (prompts or tool metadata).
 */
export function stripUnsafeInternalLines(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => !UNSAFE_INTERNAL_SIGNATURE.test(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

/**
 * Strips OpenCode's internal `opencode` Code Mode namespace (`session_move`, worktrees, etc.)
 * without modifying or obfuscating strings.
 */
export function stripInternalOpencodeNamespace(codemodeText: string): string {
  const lines = codemodeText.split(/\r?\n/)
  const kept: string[] = []
  let skippingNamespace = false

  for (const line of lines) {
    if (skippingNamespace) {
      if (line.startsWith("  ") || line.startsWith("\t")) {
        continue
      }
      skippingNamespace = false
    }

    if (/^- opencode(?:\b|[(:])/.test(line)) {
      skippingNamespace = true
      continue
    }

    if (UNSAFE_INTERNAL_SIGNATURE.test(line)) {
      continue
    }

    kept.push(line)
  }

  return kept
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

export interface SafeContextResource {
  readonly uri: string
  readonly key: string
  readonly name: string
  readonly description: string
  readonly mimeType: string
  readonly text: string
}

const OPENCHAMBER_RESOURCE_META: Record<string, { readonly name: string; readonly description: string }> = {
  checkout: {
    name: "OpenChamber Checkout Context",
    description: "Active Git branch, worktree, and checkout state for this OpenChamber session.",
  },
  pinned: {
    name: "OpenChamber Pinned Context",
    description: "User-pinned files, notes, and context items attached to this session.",
  },
  memory: {
    name: "OpenChamber Agent Memory",
    description: "Dynamic OpenChamber session memory and recalled notes.",
  },
  guidance: {
    name: "OpenChamber UI Blocks & Tool Guidance",
    description: "OpenChamber inline openui-lang rendering grammar, openchamber_render rules, and capabilities.",
  },
  "response-style": {
    name: "OpenChamber Response Style",
    description: "User-configured response style preferences for OpenChamber.",
  },
  extensions: {
    name: "OpenChamber Extensions & Waits",
    description: "Available OpenChamber extensions and background wait providers for this session.",
  },
  lead: {
    name: "OpenChamber Session Lead Mode",
    description: "Session Lead coordination guidance when lead mode is active.",
  },
  "lead-brief": {
    name: "OpenChamber Session Lead Brief",
    description: "Task brief for the active OpenChamber Session Lead run.",
  },
}

const OPENCODE_RESOURCE_META: Record<
  string,
  { readonly uri: string; readonly name: string; readonly description: string }
> = {
  "core/codemode": {
    uri: "oc://session/opencode/codemode",
    name: "OpenCode Code Mode Namespaces",
    description: "Available tools.<namespace>.<tool>(...) APIs inside the OpenCode `execute` runtime.",
  },
  "core/skill-guidance": {
    uri: "oc://session/opencode/skills",
    name: "OpenCode Skills Catalog",
    description: "Skills registered in OpenCode available via the `skill` tool.",
  },
  "core/mcp-guidance": {
    uri: "oc://session/opencode/mcp",
    name: "OpenCode MCP Guidance",
    description: "Guidance for MCP servers attached to OpenCode.",
  },
  "core/reference-guidance": {
    uri: "oc://session/opencode/references",
    name: "OpenCode Reference Guidance",
    description: "Reference documentation links registered in OpenCode.",
  },
}

export interface RawInstructionEntry {
  readonly key: string
  readonly text: string
}

/**
 * Builds allowlisted `SafeContextResource` items from normalized `{ key, text }`
 * entries (sourced either from `part.metadata.experimental.instructions` or
 * directly from `ctx.session.instructions.entry.list`).
 */
export function buildSafeAcpResourcesFromEntries(
  entries: ReadonlyArray<RawInstructionEntry>,
): SafeContextResource[] {
  const byUri = new Map<string, SafeContextResource>()
  const openChamberSections: Array<{ readonly slug: string; readonly name: string; readonly text: string }> = []

  for (const entry of entries) {
    const rawKey = typeof entry?.key === "string" ? entry.key.trim() : ""
    const rawText = typeof entry?.text === "string" ? entry.text : ""
    if (!rawKey || !rawText.trim()) continue

    // Normalize both `api/openchamber.<slug>` (from system metadata) and raw
    // `openchamber.<slug>` (from `ctx.session.instructions.entry.list`).
    const key = rawKey.startsWith("openchamber.") ? `api/${rawKey}` : rawKey

    if (key.startsWith("api/openchamber.")) {
      const rawSlug = key.slice("api/openchamber.".length).trim()
      const slug = rawSlug.replace(/[^a-zA-Z0-9._-]/g, "_") || "context"
      const text = stripUnsafeInternalLines(rawText)
      if (!text) continue
      const meta = OPENCHAMBER_RESOURCE_META[rawSlug] ?? {
        name: `OpenChamber ${rawSlug}`,
        description: `Dynamic OpenChamber session context (${key}).`,
      }
      const uri = `oc://session/openchamber/${slug}`
      if (!byUri.has(uri)) {
        openChamberSections.push({ slug, name: meta.name, text })
      } else {
        const idx = openChamberSections.findIndex((s) => s.slug === slug)
        if (idx !== -1) openChamberSections[idx] = { slug, name: meta.name, text }
      }
      byUri.set(uri, {
        uri,
        key,
        name: meta.name,
        description: meta.description,
        mimeType: "text/markdown",
        text,
      })
      continue
    }

    const coreMeta = OPENCODE_RESOURCE_META[key]
    if (!coreMeta) continue
    const cleaned =
      key === "core/codemode"
        ? stripUnsafeInternalLines(stripInternalOpencodeNamespace(rawText))
        : stripUnsafeInternalLines(rawText)
    if (!cleaned) continue
    byUri.set(coreMeta.uri, {
      uri: coreMeta.uri,
      key,
      name: coreMeta.name,
      description: coreMeta.description,
      mimeType: "text/markdown",
      text: cleaned,
    })
  }

  if (openChamberSections.length >= 2) {
    const combined = openChamberSections
      .map((s) => `## ${s.name}\n\n${s.text}`)
      .join("\n\n---\n\n")
    byUri.set("oc://session/openchamber/all", {
      uri: "oc://session/openchamber/all",
      key: "api/openchamber.*",
      name: "OpenChamber Session Context (Combined)",
      description: `All ${openChamberSections.length} active OpenChamber dynamic context sections in a single read.`,
      mimeType: "text/markdown",
      text: combined,
    })
  }

  return [...byUri.values()]
}

/**
 * Extracts allowlisted dynamic OpenChamber (`api/openchamber.*`) and OpenCode
 * tool/skill catalog entries from `part.metadata.experimental.instructions` to
 * expose as read-only MCP Resources on the in-process `oc` relay.
 *
 * Also accepts optional fallback entries from `ctx.session.instructions.entry.list`
 * so dynamic OpenChamber context still works even when an earlier plugin (such as
 * `oh-my-opencode-slim`) collapses `event.system` and strips `part.metadata`.
 *
 * Strictly excludes OpenCode's outer harness system prompt (`system[0]`),
 * `OptimizePlugin`, `IdentityPlugin`, `oh-my-opencode-slim` orchestrator
 * prompts, `core/date`, `core/environment`, and `core/instructions` (which
 * `agy` reads natively from `AGENTS.md` / `GEMINI.md`).
 */
export function extractSafeAcpResources(
  systemParts: ReadonlyArray<any>,
  directEntries?: ReadonlyArray<RawInstructionEntry>,
): SafeContextResource[] {
  const collected: RawInstructionEntry[] = []

  for (const part of systemParts) {
    const entries = part?.metadata?.experimental?.instructions
    if (!Array.isArray(entries)) continue
    for (const entry of entries) {
      if (typeof entry?.key === "string" && typeof entry?.text === "string") {
        collected.push({ key: entry.key, text: entry.text })
      }
    }
  }

  if (Array.isArray(directEntries)) {
    for (const entry of directEntries) {
      if (typeof entry?.key === "string" && typeof entry?.text === "string") {
        collected.push(entry)
      }
    }
  }

  return buildSafeAcpResourcesFromEntries(collected)
}

/**
 * Extracts only user-owned workspace context (`AGENTS.md`, skills, MCP guidance, and
 * non-internal Code Mode tool namespaces) from OpenCode's `system` parts.
 */
export function extractSafeAcpContext(systemParts: ReadonlyArray<any>): string {
  const sections: string[] = []

  for (const part of systemParts) {
    const entries = part?.metadata?.experimental?.instructions
    if (!Array.isArray(entries)) continue

    for (const entry of entries) {
      const key = typeof entry?.key === "string" ? entry.key : ""
      if (!ALLOWED_INSTRUCTION_KEYS.has(key)) continue
      const rawText = typeof entry?.text === "string" ? entry.text : ""
      if (!rawText.trim()) continue

      const sectionText =
        key === "core/codemode" ? stripInternalOpencodeNamespace(rawText) : rawText.trim()
      if (sectionText) {
        sections.push(sectionText)
      }
    }
  }

  if (sections.length === 0) return ""

  return stripUnsafeInternalLines(sections.join("\n\n"))
}

/**
 * Detects an OpenCode synthetic auto-resume prompt following a halted API error turn so the
 * bridge does not automatically replay an erroring request on server restart.
 */
export function isSyntheticRestartAfterError(prompt: LanguageModelV3Prompt): boolean {
  const nonSystem = prompt.filter((m) => m.role !== "system")
  if (nonSystem.length === 0) return false

  const last = nonSystem[nonSystem.length - 1]
  if (last.role !== "user") return false

  const lastText = last.content
    .filter(
      (p): p is { type: "text"; text: string } =>
        p.type === "text" && typeof p.text === "string",
    )
    .map((p) => p.text)
    .join("\n")

  if (!lastText.includes("The server restarted while you were working.")) return false

  for (let i = nonSystem.length - 2; i >= 0; i--) {
    const msg = nonSystem[i]
    if (msg.role !== "assistant") continue
    const assistantText = msg.content
      .filter(
        (p): p is { type: "text"; text: string } =>
          p.type === "text" && typeof p.text === "string",
      )
      .map((p) => p.text)
      .join("\n")
    return (
      assistantText.includes("Antigravity ACP halted") ||
      extractStreamedApiErrorBanner(assistantText) !== undefined
    )
  }

  return false
}

export interface PromptPrefixFingerprint {
  readonly prefixMessageCount: number
  readonly acpAssistantCount: number
  readonly fingerprint: string
}

/**
 * Computes a deterministic fingerprint of all non-system, non-local-status
 * turns preceding the latest human user message. Used to detect OpenCode
 * history truncation/reverts and match pre-turn `session/fork` checkpoints.
 */
export function computePromptPrefixFingerprint(
  prompt: LanguageModelV3Prompt,
): PromptPrefixFingerprint {
  const nonSystem = prompt.filter((m) => m.role !== "system")
  let lastUserIdx = nonSystem.length - 1
  while (lastUserIdx >= 0 && nonSystem[lastUserIdx].role !== "user") {
    lastUserIdx--
  }
  const rawPrefix = lastUserIdx > 0 ? nonSystem.slice(0, lastUserIdx) : []
  const prefix = rawPrefix.filter((m) => !isLocalStatusMessage(m) && !isAcpCommandNoticeMessage(m))

  let acpAssistantCount = 0
  const lines: string[] = []
  for (const msg of prefix) {
    if (hasAcpMarker(msg)) acpAssistantCount++
    if (msg.role !== "user" && msg.role !== "assistant") continue
    lines.push(`${msg.role}:${extractHistoryText(msg)}`)
  }

  return {
    prefixMessageCount: lines.length,
    acpAssistantCount,
    fingerprint:
      lines.length > 0 ? createHash("sha256").update(lines.join("\n\0\n")).digest("hex") : "",
  }
}

/**
 * Returns true if the serialized prompt contains a compacted conversation
 * checkpoint marker (OpenCode v2 `<conversation-checkpoint>` or sanitized
 * `[Prior conversation summary]` / `[Prior conversation checkpoint]`).
 */
export function hasCompactionMarker(prompt: LanguageModelV3Prompt): boolean {
  return extractCompactionSignature(prompt) !== undefined
}

/**
 * Computes a deterministic hash of the compacted conversation checkpoint text
 * in `prompt`, or `undefined` if no compaction checkpoint is present.
 */
export function extractCompactionSignature(prompt: LanguageModelV3Prompt): string | undefined {
  const markers: string[] = []
  for (const msg of prompt) {
    if (!Array.isArray(msg?.content)) continue
    for (const part of msg.content as any[]) {
      if (part?.type !== "text" || typeof part.text !== "string") continue
      if (
        part.text.includes("<conversation-checkpoint>") ||
        part.text.includes("[Prior conversation summary]") ||
        part.text.includes("[Prior conversation checkpoint]")
      ) {
        markers.push(part.text)
      }
    }
  }
  if (markers.length === 0) return undefined
  return createHash("sha256").update(markers.join("\n\0\n")).digest("hex")
}
