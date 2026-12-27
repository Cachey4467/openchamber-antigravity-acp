import type {
  AcpContentBlock,
  AcpElicitationCreateParams,
  AcpElicitationOutcome,
  AcpPermissionOutcome,
  AcpPermissionRequestParams,
  AcpProcess,
  AcpPromptResult,
} from "./acp-client.js"
import {
  extractPermissionResources,
  hasRestrictiveSessionPermissions,
  isReadOnlyAgent,
  isRelayedOcToolCall,
  mapAgyToolToOpenCodePermissionAction,
  type AcpMode,
} from "./bridge-policy.js"
import {
  buildElicitationAnswerContent,
  parseElicitationQuestions,
  parseQuestionToolResultText,
} from "./elicitation-bridge.js"
import { ACP_PROVIDER_ID } from "./history-sanitizer.js"
import type { McpCallToolResult } from "./mcp-relay.js"
import {
  parseSudoSecretCommand,
  type ParsedSudoSecretCommand,
} from "./sudo-secret.js"
import {
  emitTurnPart,
  formatSudoSecretFollowUpBlock,
  type ActiveTurn,
  type PendingMcpCall,
} from "./turn-runtime.js"

export interface InteractionContextSnapshot {
  readonly agent: string
  readonly tools: Record<string, { readonly description: string; readonly input: any }>
  readonly mcpSafeToOriginal: ReadonlyMap<string, string>
}

export interface InteractionSession {
  readonly sessionID: string
  mode: AcpMode
  userPinnedMode?: boolean
  selectedAgent?: string
  sessionPermissions?: readonly any[]
  codeModeEnabled: boolean
  acpSessionId?: string
  proc?: AcpProcess
  lastModelId?: string
  contextSnapshot?: InteractionContextSnapshot
  activeTurn?: ActiveTurn
}

export interface PermissionAssertionInput {
  readonly sessionID: string
  readonly agent: string
  readonly action: string
  readonly resources: string[]
  readonly metadata: {
    readonly tool: string
    readonly kind?: string
    readonly title: string
    readonly rawInput?: unknown
  }
}

export interface SessionInteractionControllerOptions<
  TSession extends InteractionSession = InteractionSession,
> {
  readonly platform: NodeJS.Platform
  readonly settlingPromptTimeoutMs?: number
  readonly isDisposed: () => boolean
  readonly assertPermission: (input: PermissionAssertionInput) => Promise<void>
  readonly scheduleFlushToolCalls: (s: TSession, turn: ActiveTurn) => void
  readonly attachTurnPromptLifecycle: (
    s: TSession,
    turn: ActiveTurn,
    proc: AcpProcess,
    acpSessionId: string,
    modelID: string,
    pending: Promise<AcpPromptResult>,
  ) => void
  readonly requestSteerYield: (s: TSession, turn: ActiveTurn) => void
  readonly dispatchPromotedContinuationSteer: (
    s: TSession,
    turn: ActiveTurn,
    blocks: readonly AcpContentBlock[],
  ) => void
  readonly finalizeTurnStop: (s: TSession, turn: ActiveTurn) => void
}

const DEFAULT_SETTLING_PROMPT_TIMEOUT_MS = 2000

/**
 * Deep module governing interactive host/user gates and approval policy between
 * `agy acp` and OpenCode / OpenChamber:
 * - Reconciles session approval modes, read-only agents, restrictive session
 *   permission rulesets, and the `"accept-edits"` wire-mode invariant required
 *   for POSIX `SUDO_ASKPASS` redirection.
 * - Handles `session/request_permission` (auto-allowing relayed `oc` MCP calls,
 *   redirecting interactive POSIX `sudo` commands to OpenChamber's private
 *   `openchamber_secret` card with sequential follow-up prompt recovery, or
 *   delegating to OpenCode's `permission.assert`).
 * - Handles `elicitation/create` (`ask_question`) via OpenCode's `question`
 *   tool while holding `turn.activePermissions` across the entire user wait
 *   and JSON-RPC response flush so deferred mid-turn steers (`session/cancel`
 *   or promoted `session/prompt`) always execute strictly AFTER `agy acp`
 *   receives the user's submitted `elicitation/create` answer.
 */
export class SessionInteractionController<
  TSession extends InteractionSession = InteractionSession,
> {
  private readonly settlingPromptTimeoutMs: number

  constructor(private readonly opts: SessionInteractionControllerOptions<TSession>) {
    this.settlingPromptTimeoutMs =
      opts.settlingPromptTimeoutMs ?? DEFAULT_SETTLING_PROMPT_TIMEOUT_MS
  }

  resolveEffectiveMode(s: TSession, explicitAgent?: string): AcpMode {
    const agent = explicitAgent || s.selectedAgent || s.contextSnapshot?.agent || "build"
    const hasRestrictivePerms = hasRestrictiveSessionPermissions(s.sessionPermissions)
    if (hasRestrictivePerms) {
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
  resolveWireAcpMode(s: TSession, explicitAgent?: string): AcpMode {
    const effective = this.resolveEffectiveMode(s, explicitAgent)
    if (
      effective === "auto" &&
      this.canRedirectSudoToSecret(s, explicitAgent, effective) !== undefined
    ) {
      return "accept-edits"
    }
    return effective
  }

  canRedirectSudoToSecret(
    s: TSession,
    explicitAgent?: string,
    explicitEffectiveMode?: AcpMode,
  ): string | undefined {
    if (
      this.opts.platform === "win32" ||
      this.opts.isDisposed() ||
      !s.codeModeEnabled ||
      !s.contextSnapshot
    ) {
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
          (rule.action === "shell" ||
            rule.action === "openchamber_secret" ||
            rule.action === "*") &&
          (rule.resource === "*" || rule.resource === undefined),
      )
      if (denied) return undefined
    }

    const entry = [...s.contextSnapshot.mcpSafeToOriginal.entries()].find(
      ([, original]) => original === "openchamber_secret",
    )
    return entry?.[0]
  }

  async handlePermissionRequest(
    s: TSession,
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
      (o) =>
        o.kind === "reject_once" ||
        o.kind === "reject_always" ||
        o.optionId.includes("deny"),
    )

    const toolName = String(params.toolCall?.name ?? params.toolCall?.kind ?? "unknown")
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
      const parsedSudo = secretMcpName
        ? parseSudoSecretCommand(params.toolCall?.rawInput)
        : undefined
      if (
        secretMcpName &&
        parsedSudo &&
        (await this.redirectSudoToSecretCard(s, params, parsedSudo, secretMcpName))
      ) {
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
      await this.opts.assertPermission({
        sessionID: s.sessionID,
        agent,
        action,
        resources,
        metadata: {
          tool: toolName,
          kind: params.toolCall?.kind,
          title,
          rawInput: params.toolCall?.rawInput,
        },
      })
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
          // Defer past `AcpProcess.handleServerRequest` so the JSON-RPC
          // permission response is written to `agy acp` before `session/cancel`.
          const t = setTimeout(() => {
            if (!this.opts.isDisposed() && s.activeTurn === turn && turn.pendingSteerYield) {
              this.opts.requestSteerYield(s, turn)
            }
          }, 0)
          t.unref?.()
        }
      }
    }
  }

  private async redirectSudoToSecretCard(
    s: TSession,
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
      this.opts.isDisposed()
    ) {
      return false
    }

    const nativeCallId = String(params.toolCall?.toolCallId ?? "")
    if (nativeCallId) {
      turn.deferredSudoCommands?.delete(nativeCallId)
      const nativeToolName =
        turn.activeNativeTools.get(nativeCallId) ??
        turn.backgroundNativeTools?.get(nativeCallId)
      if (nativeToolName) {
        turn.activeNativeTools.delete(nativeCallId)
        turn.backgroundNativeTools?.delete(nativeCallId)
      }
      turn.relayedUpdateIds.add(nativeCallId)
      if (nativeToolName) {
        emitTurnPart(turn, {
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
        this.opts.scheduleFlushToolCalls(s, turn)
      })
    } finally {
      turn.sudoSecretCallIds?.delete(toolCallId)
      turn.activePermissions = Math.max(0, (turn.activePermissions ?? 1) - 1)
      turn.activeSudoRedirects = Math.max(0, (turn.activeSudoRedirects ?? 1) - 1)
    }

    if (
      turn.interrupted ||
      turn.abortedOnApiError ||
      this.opts.isDisposed() ||
      s.activeTurn !== turn
    ) {
      return true
    }

    turn.pendingSudoFollowUpBlocks?.push(formatSudoSecretFollowUpBlock(parsedSudo.command, res))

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

  private async runSudoFollowUpPrompt(
    s: TSession,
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
        this.opts.isDisposed() ||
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
            timer = setTimeout(resolve, this.settlingPromptTimeoutMs)
            timer.unref?.()
          }),
        ])
        if (timer) clearTimeout(timer)
        for (const stale of promptsToSettle) {
          turn.inFlightPrompts?.delete(stale)
        }
      }

      if (
        this.opts.isDisposed() ||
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
      this.opts.attachTurnPromptLifecycle(
        s,
        turn,
        s.proc,
        s.acpSessionId,
        s.lastModelId ?? "",
        followUp,
      )
      if (turn.pendingSteerYield) {
        this.opts.requestSteerYield(s, turn)
      }
    } finally {
      turn.inFlightPrompts?.delete(barrier)
      releaseBarrier()
      if (
        !this.opts.isDisposed() &&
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
        this.opts.finalizeTurnStop(s, turn)
      }
    }
  }

  recordQuestionToolAnswers(
    s: TSession | undefined,
    toolCallId: string,
    answers: readonly unknown[],
  ): void {
    const turn = s?.activeTurn
    if (!turn || !turn.pendingMcpCalls.has(toolCallId)) return
    const normalized: string[][] = answers.map((entry) =>
      Array.isArray(entry) ? entry.map((v) => String(v)) : [],
    )
    turn.toolSuccessAnswers?.set(toolCallId, normalized)
  }

  async handleElicitationCreate(
    s: TSession,
    params: AcpElicitationCreateParams,
  ): Promise<AcpElicitationOutcome> {
    const turn = s.activeTurn
    if (
      !turn ||
      turn.abortedOnApiError ||
      turn.interrupted ||
      turn.yieldingForSteer ||
      this.opts.isDisposed()
    ) {
      return { action: "cancel" }
    }
    if (
      !s.codeModeEnabled ||
      !s.contextSnapshot?.tools ||
      !Object.hasOwn(s.contextSnapshot.tools, "question")
    ) {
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

    turn.activePermissions = (turn.activePermissions ?? 0) + 1
    turn.elicitationCallIds?.add(toolCallId)

    let res: McpCallToolResult
    try {
      res = await new Promise<McpCallToolResult>((resolve) => {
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
        this.opts.scheduleFlushToolCalls(s, turn)
      })
    } finally {
      turn.elicitationCallIds?.delete(toolCallId)
      turn.activePermissions = Math.max(0, (turn.activePermissions ?? 1) - 1)
      if (turn.activePermissions === 0 && turn.pendingSteerYield) {
        // Defer to the next macrotask so `AcpProcess.handleServerRequest`
        // writes `{ jsonrpc: "2.0", id, result: outcome }` to `agy acp` stdin
        // strictly BEFORE any deferred `session/cancel` step-yield fires.
        const t = setTimeout(() => {
          if (!this.opts.isDisposed() && s.activeTurn === turn && turn.pendingSteerYield) {
            this.opts.requestSteerYield(s, turn)
          }
        }, 0)
        t.unref?.()
      }
    }

    const structuredAnswers = turn.toolSuccessAnswers?.get(toolCallId)
    turn.toolSuccessAnswers?.delete(toolCallId)

    if (
      turn.interrupted ||
      turn.abortedOnApiError ||
      this.opts.isDisposed() ||
      s.activeTurn !== turn
    ) {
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

  /**
   * Dispatches promoted continuation steer user blocks on the next macrotask
   * after an `acp_elicit_*` tool result resolves, holding an in-flight prompt
   * barrier across the microtask drain so `AcpProcess.handleServerRequest`
   * flushes the `elicitation/create` JSON-RPC response to `agy acp` strictly
   * before the promoted `session/prompt` frame is written.
   */
  dispatchPromotedPostElicitationSteer(
    s: TSession,
    turn: ActiveTurn,
    blocks: readonly AcpContentBlock[],
  ): void {
    if (blocks.length === 0) return
    let releaseBarrier!: () => void
    const barrier = new Promise<AcpPromptResult>((resolve) => {
      releaseBarrier = () => resolve({})
    })
    turn.inFlightPrompts?.add(barrier)
    setTimeout(() => {
      try {
        if (!turn.promptSettled) {
          this.opts.dispatchPromotedContinuationSteer(s, turn, blocks)
        }
      } finally {
        turn.inFlightPrompts?.delete(barrier)
        releaseBarrier()
        if (
          !this.opts.isDisposed() &&
          !turn.interrupted &&
          !turn.abortedOnApiError &&
          s.activeTurn === turn &&
          (turn.inFlightPrompts?.size ?? 0) === 0 &&
          turn.dispatchedCallIds.size === 0 &&
          turn.pendingMcpCalls.size === 0 &&
          turn.controller
        ) {
          turn.promptSettled = true
          this.opts.finalizeTurnStop(s, turn)
        }
      }
    }, 0)
  }
}
