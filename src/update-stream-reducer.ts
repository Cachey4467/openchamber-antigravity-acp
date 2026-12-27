import type { LanguageModelV3FinishReason } from "@ai-sdk/provider"
import type { AcpProcess, AcpSessionUpdate } from "./acp-client.js"
import {
  LAZY_MCP_WRAPPER_TOOLS,
  MIN_VALID_CONTEXT_LIMIT,
  buildUsage,
  extractMcpWrapperServerName,
  extractToolContentText,
  isGlobalBreakerError,
  isRelayedOcToolCall,
  isTerminalToolStatus,
  mapAgyToolToOpenCodePermissionAction,
  quotaBucketForModel,
  type CooldownBucket,
} from "./bridge-policy.js"
import {
  ACP_PROVIDER_ID,
  extractStreamedApiErrorBanner,
} from "./history-sanitizer.js"
import { parseSudoSecretCommand } from "./sudo-secret.js"
import {
  abortAndClearTurnPendingState,
  closeOpenTurnBlocks,
  detachTurnController,
  emitNativeToolCallParts,
  emitTurnPart,
  finishBackgroundNativeToolParts,
  finishUnconfirmedNativeToolParts,
  type ActiveTurn,
} from "./turn-runtime.js"

export interface ReducerManagedSession {
  readonly sessionID: string
  proc?: AcpProcess
  procCwd?: string
  procUsedForTurn?: boolean
  acpSessionId?: string
  acpToolsSignature?: string
  lastModelId?: string
  lastModeApplied?: unknown
  lastError: string | null
  lastContextUsed?: number
  lastSeenAcpAssistantCount?: number
  settlingPrompt?: Promise<void>
  activeTurn?: ActiveTurn
}

export interface HaltOnUpstreamApiErrorOptions {
  readonly bannerOrMessage: string
  readonly displayMessage: string
  readonly proc?: AcpProcess
  readonly acpSessionId?: string
  readonly fallbackModelId?: string
}

export interface AcpUpdateStreamReducerOptions<
  TSession extends ReducerManagedSession = ReducerManagedSession,
> {
  readonly onSessionInfoTitleUpdate: (s: TSession, title: string) => void
  readonly noteModelContextSize: (modelID: string | undefined, size: number) => void
  readonly canRedirectSudoToSecret: (s: TSession) => string | undefined
  readonly requestSteerYield: (s: TSession, turn: ActiveTurn) => void
  readonly tripCircuitBreaker: (
    reason: string,
    bucket: CooldownBucket,
  ) => { readonly until: number; readonly reason: string }
  readonly markIntentionalDispose: (proc: AcpProcess) => void
  readonly removeStoredSessionId: (sessionID: string) => Promise<void> | void
  readonly persistCommittedTurnCount: (
    s: TSession,
    count: number,
  ) => Promise<void> | void
  readonly markSessionIdle: (sessionID: string) => Promise<void> | void
  readonly notifySessionChanged: (sessionID: string) => void
}

/**
 * Deep module reducing `agy acp` `session/update` notifications and turn-stop
 * transitions into AI SDK V3 stream parts:
 * - Translates `agent_thought_chunk`, `agent_message_chunk`, `tool_call`,
 *   `tool_call_update`, `usage_update`, and `session_info_update` events.
 * - Disambiguates deferred interactive `sudo`, `ask_question`, and lazy `"oc"`
 *   MCP wrapper calls without deadlocking `tryFlushToolCalls`, and flushes any
 *   unconfirmed non-yielded wrappers on normal `end_turn` so native wrapper
 *   calls are never silently dropped.
 * - Promotes still-open native tools to background tracking when LLM streaming
 *   resumes and settles them cleanly at OpenCode `tool-calls` step seams.
 * - Centralizes attempt-1 upstream API error halting (global auth/fatal vs
 *   per-bucket quota cooldown) across both streamed retry banners and rejected
 *   `session/prompt` RPCs, guarding `s.proc === targetProc` before clearing
 *   session state or persisted `acpSessionId` storage.
 */
export class AcpUpdateStreamReducer<
  TSession extends ReducerManagedSession = ReducerManagedSession,
> {
  constructor(private readonly opts: AcpUpdateStreamReducerOptions<TSession>) {}

  scheduleFlushToolCalls(s: TSession, turn: ActiveTurn): void {
    if (turn.flushTimer) clearTimeout(turn.flushTimer)
    turn.flushTimer = setTimeout(() => {
      turn.flushTimer = undefined
      this.tryFlushToolCalls(s, turn)
    }, 60)
    turn.flushTimer.unref?.()
  }

  tryFlushToolCalls(_s: TSession, turn: ActiveTurn): void {
    if (!turn.controller) return
    // Wait for any concurrent Antigravity native hosted tool calls to settle first
    if (turn.activeNativeTools.size > 0) return

    const unsent = [...turn.pendingMcpCalls.values()].filter((c) => !c.emittedToOpenCode)
    if (unsent.length === 0) return

    closeOpenTurnBlocks(turn)
    // OpenCode's step publisher tracks tool calls strictly per step. Settle any
    // backgrounded native tools inside this step before yielding `tool-calls` so
    // Step 1 does not record `tool.result-missing` and Step 2+ never receives an
    // orphan `tool-result` (`Tool result before call`).
    finishBackgroundNativeToolParts(
      turn,
      "Tool continued running in background across OpenCode tool-relay step.",
    )
    for (const call of unsent) {
      call.emittedToOpenCode = true
      turn.dispatchedCallIds.add(call.toolCallId)
      const jsonInput = JSON.stringify(call.args ?? {})
      emitTurnPart(turn, {
        type: "tool-input-start",
        id: call.toolCallId,
        toolName: call.openCodeToolName,
        providerExecuted: false,
      })
      emitTurnPart(turn, {
        type: "tool-input-delta",
        id: call.toolCallId,
        delta: jsonInput,
      })
      emitTurnPart(turn, {
        type: "tool-input-end",
        id: call.toolCallId,
      })
      emitTurnPart(turn, {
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
    emitTurnPart(turn, {
      type: "finish",
      finishReason,
      usage: buildUsage(),
      providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
    })
    const ctrl = detachTurnController(turn)
    try {
      ctrl?.close()
    } catch {}
  }

  private promoteBackgroundNativeTools(s: TSession, turn: ActiveTurn): void {
    if (turn.activeNativeTools.size === 0) return
    for (const [callId, displayName] of turn.activeNativeTools) {
      turn.backgroundNativeTools?.set(callId, displayName)
    }
    turn.activeNativeTools.clear()
    if (turn.pendingMcpCalls.size > 0) {
      this.tryFlushToolCalls(s, turn)
    }
  }

  handleAcpUpdate(s: TSession, update: AcpSessionUpdate): void {
    const kind = update.sessionUpdate
    if (
      kind === "session_info_update" &&
      typeof update.title === "string" &&
      update.title.trim()
    ) {
      this.opts.onSessionInfoTitleUpdate(s, update.title)
      return
    }

    if (kind === "usage_update") {
      if (
        typeof update.used === "number" &&
        Number.isFinite(update.used) &&
        update.used > 0
      ) {
        s.lastContextUsed = update.used
      }
      if (
        typeof update.size === "number" &&
        Number.isFinite(update.size) &&
        update.size >= MIN_VALID_CONTEXT_LIMIT
      ) {
        this.opts.noteModelContextSize(s.lastModelId, update.size)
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
        emitTurnPart(turn, {
          type: "text-end",
          id: tid,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
      }
      if (!turn.openReasoningId) {
        turn.openReasoningId = `r_${++turn.partSeq}`
        emitTurnPart(turn, {
          type: "reasoning-start",
          id: turn.openReasoningId,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
      }
      emitTurnPart(turn, {
        type: "reasoning-delta",
        id: turn.openReasoningId,
        delta: text,
      })
      if (turn.pendingSteerYield) {
        this.opts.requestSteerYield(s, turn)
      }
      return
    }

    if (kind === "agent_message_chunk") {
      const text = (update.content as any)?.text
      if (typeof text !== "string" || text.length === 0) return

      const streamedErrorBanner = extractStreamedApiErrorBanner(text)
      if (streamedErrorBanner) {
        this.haltTurnOnUpstreamApiError(s, turn, {
          bannerOrMessage: streamedErrorBanner,
          displayMessage: text.trim(),
          proc: s.proc,
          acpSessionId: s.acpSessionId,
        })
        return
      }
      if (turn.suppressUpdatesForSudoCancel) return

      if (turn.openReasoningId) {
        const rid = turn.openReasoningId
        turn.openReasoningId = undefined
        emitTurnPart(turn, {
          type: "reasoning-end",
          id: rid,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
      }
      this.promoteBackgroundNativeTools(s, turn)
      if (!turn.openTextId) {
        turn.openTextId = `t_${++turn.partSeq}`
        emitTurnPart(turn, {
          type: "text-start",
          id: turn.openTextId,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
      }
      emitTurnPart(turn, {
        type: "text-delta",
        id: turn.openTextId,
        delta: text,
      })
      if (turn.pendingSteerYield) {
        this.opts.requestSteerYield(s, turn)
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
          emitNativeToolCallParts(turn, callId, deferredSudo.displayName, deferredSudo.rawInput)
          const isError = status.trim().toLowerCase() !== "completed"
          const resultPayload = extractToolContentText(update)
          emitTurnPart(turn, {
            type: "tool-result",
            toolCallId: callId,
            toolName: deferredSudo.displayName,
            result: (resultPayload ?? { status }) as any,
            isError,
            providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
          })
          if (turn.pendingSteerYield) {
            this.opts.requestSteerYield(s, turn)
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
          emitNativeToolCallParts(turn, callId, deferredAsk.displayName, deferredAsk.rawInput)
          const isError = status.trim().toLowerCase() !== "completed"
          const resultPayload = extractToolContentText(update)
          emitTurnPart(turn, {
            type: "tool-result",
            toolCallId: callId,
            toolName: deferredAsk.displayName,
            result: (resultPayload ?? { status }) as any,
            isError,
            providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
          })
          if (turn.pendingSteerYield) {
            this.opts.requestSteerYield(s, turn)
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
          turn.deferredMcpWrappers?.delete(callId)
          emitNativeToolCallParts(turn, callId, deferredWrapper.displayName, nextRawInput)
          if (isTerminalToolStatus(status)) {
            const isError = status.trim().toLowerCase() !== "completed"
            const resultPayload = extractToolContentText(update)
            emitTurnPart(turn, {
              type: "tool-result",
              toolCallId: callId,
              toolName: deferredWrapper.displayName,
              result: (resultPayload ?? { status }) as any,
              isError,
              providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
            })
            if (turn.pendingSteerYield) {
              this.opts.requestSteerYield(s, turn)
            }
          } else {
            turn.activeNativeTools.set(callId, deferredWrapper.displayName)
          }
          return
        }
        if (isTerminalToolStatus(status)) {
          turn.deferredMcpWrappers?.delete(callId)
          emitNativeToolCallParts(turn, callId, deferredWrapper.displayName, nextRawInput)
          const isError = status.trim().toLowerCase() !== "completed"
          const resultPayload = extractToolContentText(update)
          emitTurnPart(turn, {
            type: "tool-result",
            toolCallId: callId,
            toolName: deferredWrapper.displayName,
            result: (resultPayload ?? { status }) as any,
            isError,
            providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
          })
          if (turn.pendingSteerYield) {
            this.opts.requestSteerYield(s, turn)
          }
        } else if (status) {
          deferredWrapper.status = status
        }
        return
      }

      let displayName =
        turn.activeNativeTools.get(callId) ?? turn.backgroundNativeTools?.get(callId)
      if (displayName === undefined) {
        const name = String(update.name ?? update.kind ?? "tool")
        const rawInput = update.rawInput ?? update.args ?? {}
        if (isRelayedOcToolCall(name, rawInput)) {
          turn.relayedUpdateIds.add(callId)
          return
        }
        if (kind !== "tool_call") return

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

        if (name === "ask_question" && !isTerminalToolStatus(status)) {
          turn.deferredAskQuestions?.set(callId, {
            displayName: `acp_${name}`,
            status,
            rawInput,
          })
          return
        }

        if (
          !isTerminalToolStatus(status) &&
          mapAgyToolToOpenCodePermissionAction(name, update.kind) === "shell" &&
          this.opts.canRedirectSudoToSecret(s) !== undefined &&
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
        emitNativeToolCallParts(turn, callId, displayName, rawInput)
      }

      if (isTerminalToolStatus(status)) {
        turn.activeNativeTools.delete(callId)
        turn.backgroundNativeTools?.delete(callId)
        const isError = status.trim().toLowerCase() !== "completed"
        const resultPayload = extractToolContentText(update)
        emitTurnPart(turn, {
          type: "tool-result",
          toolCallId: callId,
          toolName: displayName,
          result: (resultPayload ?? { status }) as any,
          isError,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })

        if (turn.activeNativeTools.size === 0) {
          if (turn.pendingMcpCalls.size > 0) {
            this.tryFlushToolCalls(s, turn)
          } else if (turn.pendingSteerYield) {
            this.opts.requestSteerYield(s, turn)
          }
        }
      }
    }
  }

  finalizeTurnStop(s: TSession, turn: ActiveTurn): void {
    const pendingWrappers =
      turn.deferredMcpWrappers && turn.deferredMcpWrappers.size > 0
        ? [...turn.deferredMcpWrappers.entries()]
        : []
    abortAndClearTurnPendingState(turn, "Turn ended before OpenCode tool dispatch.", {
      preserveDeferredForStop: true,
    })

    closeOpenTurnBlocks(turn)

    if (turn.deferredSudoCommands) {
      for (const [callId, entry] of turn.deferredSudoCommands) {
        emitNativeToolCallParts(turn, callId, entry.displayName, entry.rawInput)
        turn.activeNativeTools.set(callId, entry.displayName)
      }
      turn.deferredSudoCommands.clear()
    }

    if (turn.deferredAskQuestions) {
      for (const [callId, entry] of turn.deferredAskQuestions) {
        if (entry.status !== "pending") {
          emitNativeToolCallParts(turn, callId, entry.displayName, entry.rawInput)
          turn.activeNativeTools.set(callId, entry.displayName)
        }
      }
      turn.deferredAskQuestions.clear()
    }

    const stopReason = turn.promptResult?.stopReason
    const isCancelledOrSteerYield =
      stopReason === "steer_yield" || stopReason === "cancelled"

    // Flush any deferred lazy MCP wrapper calls that never resolved to `"oc"`
    // on normal turn completion so non-`"oc"` wrapper stubs are never silently
    // swallowed, while skipping cut-off unknown-server stubs on steer/cancel.
    if (!isCancelledOrSteerYield && pendingWrappers.length > 0) {
      for (const [callId, entry] of pendingWrappers) {
        if (!isRelayedOcToolCall(entry.name, entry.rawInput)) {
          emitNativeToolCallParts(turn, callId, entry.displayName, entry.rawInput)
          turn.activeNativeTools.set(callId, entry.displayName)
        }
      }
    }

    finishUnconfirmedNativeToolParts(turn)

    if (
      turn.committedAssistantCountOnStop !== undefined &&
      turn.partSeq > 0 &&
      stopReason !== "steer_yield" &&
      s.acpSessionId
    ) {
      const nextCommitted = Math.max(
        s.lastSeenAcpAssistantCount ?? 0,
        turn.committedAssistantCountOnStop,
      )
      void this.opts.persistCommittedTurnCount(s, nextCommitted)
    }
    const unified: LanguageModelV3FinishReason["unified"] =
      stopReason === "max_tokens" ? "length" : "stop"

    emitTurnPart(turn, {
      type: "finish",
      finishReason: { unified, raw: stopReason ?? "end_turn" },
      usage: buildUsage(turn.promptResult?.usage, s.lastContextUsed),
      providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
    })

    const ctrl = detachTurnController(turn)
    try {
      ctrl?.close()
    } catch {}
    if (s.activeTurn === turn) {
      s.activeTurn = undefined
    }
    if (s.proc && !s.proc.isClosed && s.acpSessionId) {
      void this.opts.markSessionIdle(s.sessionID)
    }
    this.opts.notifySessionChanged(s.sessionID)
  }

  finishTurnCleanStop(
    s: TSession,
    turn: ActiveTurn,
    text: string,
    rawFinish: string,
    local = false,
  ): void {
    abortAndClearTurnPendingState(turn, text)

    closeOpenTurnBlocks(turn)
    finishUnconfirmedNativeToolParts(turn)
    const textId = `t_${++turn.partSeq}`
    const meta = local
      ? { providerMetadata: { [ACP_PROVIDER_ID]: { localStatus: true } } }
      : { providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } } }
    emitTurnPart(turn, {
      type: "text-start",
      id: textId,
      ...meta,
    })
    emitTurnPart(turn, {
      type: "text-delta",
      id: textId,
      delta: text,
    })
    emitTurnPart(turn, {
      type: "text-end",
      id: textId,
      ...meta,
    })
    emitTurnPart(turn, {
      type: "finish",
      finishReason: { unified: "stop", raw: rawFinish },
      usage: buildUsage(turn.promptResult?.usage, s.lastContextUsed),
      ...meta,
    })
    const ctrl = detachTurnController(turn)
    try {
      ctrl?.close()
    } catch {}
    if (s.activeTurn === turn) {
      s.activeTurn = undefined
    }
    if (s.proc && !s.proc.isClosed && s.acpSessionId) {
      void this.opts.markSessionIdle(s.sessionID)
    }
  }

  haltTurnOnUpstreamApiError(
    s: TSession,
    turn: ActiveTurn,
    options: HaltOnUpstreamApiErrorOptions,
  ): void {
    turn.abortedOnApiError = true
    const targetProc = options.proc ?? s.proc
    const targetSessionId = options.acpSessionId ?? s.acpSessionId

    if (isGlobalBreakerError(options.bannerOrMessage)) {
      const rec = this.opts.tripCircuitBreaker(options.bannerOrMessage, "global")
      s.lastError = rec.reason
      if (!targetProc || s.proc === targetProc) {
        void this.opts.removeStoredSessionId(s.sessionID)
        s.proc = undefined
        s.procCwd = undefined
        s.procUsedForTurn = undefined
        s.acpSessionId = undefined
        s.acpToolsSignature = undefined
        s.lastModelId = undefined
        s.lastModeApplied = undefined
        s.settlingPrompt = undefined
      }
      if (targetProc) {
        this.opts.markIntentionalDispose(targetProc)
        if (!targetProc.isClosed) {
          if (targetSessionId) targetProc.notifyCancel(targetSessionId)
          targetProc.killImmediate()
        }
      }
      this.finishTurnCleanStop(
        s,
        turn,
        `Antigravity ACP halted immediately after 1st upstream error to prevent retry loops:\n${options.displayMessage}`,
        "api_error_halted",
      )
    } else {
      const bucket = quotaBucketForModel(
        s.lastModelId ?? options.fallbackModelId ?? "",
      )
      const rec = this.opts.tripCircuitBreaker(options.bannerOrMessage, bucket)
      s.lastError = rec.reason
      if (targetProc && !targetProc.isClosed && targetSessionId) {
        targetProc.notifyCancel(targetSessionId)
      }
      this.finishTurnCleanStop(
        s,
        turn,
        `Antigravity ACP halted this turn on a ${bucket} quota error (60s cooldown for ${bucket} models — other model pools are unaffected, switch models to continue immediately):\n${options.displayMessage}`,
        "quota_cooldown",
      )
    }
    this.opts.notifySessionChanged(s.sessionID)
  }
}
