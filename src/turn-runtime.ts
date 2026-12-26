import type {
  LanguageModelV3FinishReason,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider"
import type { AcpContentBlock, AcpPromptResult } from "./acp-client.js"
import { buildUsage } from "./bridge-policy.js"
import { ACP_PROVIDER_ID } from "./history-sanitizer.js"
import type { McpCallToolResult } from "./mcp-relay.js"

export interface PendingMcpCall {
  readonly toolCallId: string
  readonly mcpName: string
  readonly openCodeToolName: string
  readonly args: unknown
  emittedToOpenCode: boolean
  resolved: boolean
  readonly resolve: (res: McpCallToolResult) => void
  abortCleanup?: () => void
}

export interface DeferredAskQuestion {
  readonly displayName: string
  status: string
  readonly rawInput: unknown
}

export interface DeferredSudoCommand {
  readonly displayName: string
  status: string
  rawInput: unknown
}

export interface DeferredMcpWrapper {
  readonly name: string
  readonly displayName: string
  status: string
  rawInput: unknown
}

export interface PendingInboxEntry {
  readonly id: string
  readonly type: string
  delivery: "steer" | "queue"
}

export interface ActiveTurn {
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
  readonly elicitationCallIds?: Set<string>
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
  committedAssistantCountOnStop?: number
  recoveredFromLock?: boolean
  abortedOnApiError?: boolean
  interrupted?: boolean
  promptResult?: AcpPromptResult
  promptError?: Error
}

export function createActiveTurn(
  pendingSteerYield = false,
  committedAssistantCountOnStop?: number,
): ActiveTurn {
  return {
    bufferedParts: [],
    partSeq: 0,
    activeNativeTools: new Map(),
    backgroundNativeTools: new Map(),
    deferredAskQuestions: new Map(),
    deferredSudoCommands: new Map(),
    deferredMcpWrappers: new Map(),
    sudoSecretCallIds: new Set(),
    elicitationCallIds: new Set(),
    pendingSudoFollowUpBlocks: [],
    queuedSudoPromotedBlocks: [],
    toolSuccessAnswers: new Map(),
    relayedUpdateIds: new Set(),
    pendingMcpCalls: new Map(),
    dispatchedCallIds: new Set(),
    inFlightPrompts: new Set(),
    activePermissions: 0,
    activeSudoRedirects: 0,
    pendingSteerYield,
    promptSettled: false,
    committedAssistantCountOnStop,
  }
}

/**
 * Resolves any waiting `oc` MCP calls with an error result, detaches their
 * abort listeners, clears the flush timer, and resets transient sudo/steer
 * state on `turn`. Setting `preserveDeferredForStop` leaves `deferredSudoCommands`
 * and `deferredAskQuestions` intact so `finalizeTurnStop` can flush them cleanly.
 */
export function abortAndClearTurnPendingState(
  turn: ActiveTurn,
  reason: string,
  options?: { readonly preserveDeferredForStop?: boolean },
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
  if (!options?.preserveDeferredForStop) {
    turn.deferredAskQuestions?.clear()
    turn.deferredSudoCommands?.clear()
  }
  turn.deferredMcpWrappers?.clear()
  turn.sudoSecretCallIds?.clear()
  turn.elicitationCallIds?.clear()
  if (turn.pendingSudoFollowUpBlocks) turn.pendingSudoFollowUpBlocks.length = 0
  if (turn.queuedSudoPromotedBlocks) turn.queuedSudoPromotedBlocks.length = 0
  turn.activeSudoRedirects = 0
  turn.cancellingForSudoFollowUp = false
  turn.suppressUpdatesForSudoCancel = false
  turn.pendingSteerYield = false
  turn.toolSuccessAnswers?.clear()
}

export function isSteerYieldBlocked(turn: ActiveTurn): boolean {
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

export function detachTurnController(
  turn: ActiveTurn,
): ReadableStreamDefaultController<LanguageModelV3StreamPart> | undefined {
  const ctrl = turn.controller
  turn.controller = undefined
  const cleanup = turn.controllerCleanup
  turn.controllerCleanup = undefined
  cleanup?.()
  return ctrl
}

export function emitTurnPart(turn: ActiveTurn, part: LanguageModelV3StreamPart): void {
  if (turn.controller) {
    try {
      turn.controller.enqueue(part)
      return
    } catch {}
  }
  turn.bufferedParts.push(part)
}

export function closeOpenTurnBlocks(turn: ActiveTurn): void {
  if (turn.openReasoningId) {
    const id = turn.openReasoningId
    turn.openReasoningId = undefined
    emitTurnPart(turn, {
      type: "reasoning-end",
      id,
      providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
    })
  }
  if (turn.openTextId) {
    const id = turn.openTextId
    turn.openTextId = undefined
    emitTurnPart(turn, {
      type: "text-end",
      id,
      providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
    })
  }
}

export function finishTurnControllerWithError(turn: ActiveTurn, error: Error): void {
  const ctrl = detachTurnController(turn)
  if (!ctrl) {
    turn.bufferedParts.push({ type: "error", error })
    return
  }
  try {
    ctrl.enqueue({ type: "error", error })
    ctrl.close()
  } catch {}
}

export function emitNativeToolCallParts(
  turn: ActiveTurn,
  callId: string,
  displayName: string,
  rawInput: unknown,
): void {
  closeOpenTurnBlocks(turn)
  const jsonInput = JSON.stringify(rawInput ?? {})
  emitTurnPart(turn, {
    type: "tool-input-start",
    id: callId,
    toolName: displayName,
    providerExecuted: true,
  })
  emitTurnPart(turn, {
    type: "tool-input-delta",
    id: callId,
    delta: jsonInput,
  })
  emitTurnPart(turn, {
    type: "tool-input-end",
    id: callId,
  })
  emitTurnPart(turn, {
    type: "tool-call",
    toolCallId: callId,
    toolName: displayName,
    input: jsonInput,
    providerExecuted: true,
    providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
  })
}

export function finishBackgroundNativeToolParts(
  turn: ActiveTurn,
  message = "Tool continued running in background after this turn ended.",
): void {
  if (!turn.backgroundNativeTools || turn.backgroundNativeTools.size === 0) return
  for (const [toolCallId, toolName] of turn.backgroundNativeTools) {
    turn.relayedUpdateIds.add(toolCallId)
    emitTurnPart(turn, {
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

export function finishUnconfirmedNativeToolParts(turn: ActiveTurn): void {
  for (const [toolCallId, toolName] of turn.activeNativeTools) {
    emitTurnPart(turn, {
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
  finishBackgroundNativeToolParts(turn)
}

export function formatSudoSecretFollowUpBlock(
  command: string,
  res: McpCallToolResult,
): AcpContentBlock {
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

export function createImmediateLocalStatusStream(
  text: string,
  rawFinish: string,
): ReadableStream<LanguageModelV3StreamPart> {
  const id = "t_1"
  const localMeta = { providerMetadata: { [ACP_PROVIDER_ID]: { localStatus: true } } } as const
  const finishReason: LanguageModelV3FinishReason = { unified: "stop", raw: rawFinish }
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
        finishReason,
        usage: buildUsage(),
        ...localMeta,
      })
      controller.close()
    },
  })
}
