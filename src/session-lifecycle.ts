import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import {
  resolveAcpModelTarget,
  type AcpContentBlock,
  type AcpDiscoveredModel,
  type AcpElicitationCreateParams,
  type AcpElicitationOutcome,
  type AcpPermissionOutcome,
  type AcpPermissionRequestParams,
  type AcpProcess,
  type AcpProcessOptions,
  type AcpPromptResult,
  type AcpSessionUpdate,
} from "./acp-client.js"
import {
  isRecoverableConversationLockError,
  type AcpMode,
} from "./bridge-policy.js"
import { buildTextOnlyHandoffPromptBlocks } from "./history-sanitizer.js"
import type { RevertCheckpoint } from "./session-persistence.js"
import {
  abortAndClearTurnPendingState,
  finishTurnControllerWithError,
  type ActiveTurn,
  type PendingInboxEntry,
} from "./turn-runtime.js"

export class PluginDisposedError extends Error {
  constructor() {
    super("Antigravity ACP plugin instance was disposed")
    this.name = "PluginDisposedError"
  }
}

/**
 * Thrown when an in-flight `ensureAcpSession` start is invalidated by a
 * concurrent `setCodeMode()` / `resetSession()` (mode flip or generation bump).
 * The stale proc is disposed without being installed; foreground turns retry
 * once with the current mode.
 */
export class StaleAcpStartError extends Error {
  constructor() {
    super("ACP session start superseded by a mode change; retrying")
    this.name = "StaleAcpStartError"
  }
}

export interface LifecycleSession {
  readonly sessionID: string
  cwd: string
  mode: AcpMode
  selectedAgent?: string
  sessionPermissions?: readonly any[]
  forkParentSessionID?: string
  codeModeEnabled: boolean
  acpSessionId?: string
  proc?: AcpProcess
  procCwd?: string
  procUsedForTurn?: boolean
  lastModelId?: string
  lastModeApplied?: AcpMode
  lastError: string | null
  lastTitleSent?: string
  contextSnapshot?: { readonly toolSignature: string }
  activeTurn?: ActiveTurn
  pendingInboxItems?: Map<string, PendingInboxEntry>
  promotedMessageIds?: Set<string>
  startLock?: Promise<void>
  startGeneration: number
  resetLock?: Promise<void>
  pendingFreshHandoff?: boolean
  settlingPrompt?: Promise<void>
  isSubagent?: boolean
  lastContextUsed?: number
  acpToolsSignature?: string
  titleSeq?: number
  revertStaged?: boolean
  pendingRevertSync?: boolean
  lastSeenAcpAssistantCount?: number
  turnCountLoaded?: boolean
  revertCheckpoints?: RevertCheckpoint[]
  checkpointsLoaded?: boolean
}

export interface HostSessionMetadata {
  readonly directory?: string
  readonly hasParentID?: boolean
  readonly parentID?: string
  readonly agent?: string
  readonly permissions?: readonly any[]
  readonly forkSessionID?: string
}

export interface McpHttpServerEntry {
  readonly type: "http"
  readonly name: string
  readonly url: string
  readonly headers?: ReadonlyArray<{ readonly name: string; readonly value: string }>
}

export interface AcpSessionLifecycleCoordinatorOptions<
  TSession extends LifecycleSession = LifecycleSession,
> {
  readonly defaultCwd: string
  readonly promptInactivityTimeoutMs: number
  readonly settlingPromptTimeoutMs?: number
  readonly isDisposed: () => boolean
  readonly getSession: (sessionID: string) => TSession | undefined
  readonly fetchHostSessionMetadata: (
    sessionID: string,
  ) => Promise<HostSessionMetadata | undefined>
  readonly ensureMcpServerForSession: (sessionID: string) => Promise<McpHttpServerEntry>
  readonly claimWarmSpare: (
    owner: TSession,
    cwd: string,
    canClaim: () => boolean,
  ) => Promise<AcpProcess | undefined>
  readonly createProc: (options: AcpProcessOptions) => AcpProcess
  readonly registerProc: (proc: AcpProcess) => void
  readonly markIntentionalDispose: (proc: AcpProcess) => void
  readonly unregisterProc: (proc: AcpProcess) => void
  readonly isIntentionallyDisposed: (proc: AcpProcess) => boolean
  readonly clearIdleTracking: (sessionID: string) => void
  readonly handleSessionUpdate: (owner: TSession, update: AcpSessionUpdate) => void
  readonly handlePermissionRequest: (
    owner: TSession,
    params: AcpPermissionRequestParams,
  ) => Promise<AcpPermissionOutcome>
  readonly handleElicitationCreate: (
    owner: TSession,
    params: AcpElicitationCreateParams,
  ) => Promise<AcpElicitationOutcome>
  readonly handleInterrupt: (sessionID: string, reason: string) => Promise<void>
  readonly resolveWireAcpMode: (s: TSession, explicitAgent?: string) => AcpMode
  readonly getModels: () => readonly AcpDiscoveredModel[]
  readonly adoptLiveSessionModels: (res: unknown) => void
  readonly getStoredSessionId: (sessionID: string) => Promise<string | undefined>
  readonly setStoredSessionId: (sessionID: string, acpSessionId: string) => Promise<void>
  readonly removeStoredSessionId: (sessionID: string) => Promise<void>
  readonly loadCheckpoints: (s: TSession) => Promise<readonly RevertCheckpoint[]>
  readonly clearCheckpoints: (
    s: TSession,
    opts?: { readonly cleanLeafIds?: boolean },
  ) => Promise<void>
  readonly notifySessionChanged: (sessionID: string) => void
}

const DEFAULT_SETTLING_PROMPT_TIMEOUT_MS = 2000

/**
 * Signature of the MCP tool set that `agy acp` actually sees for a session
 * (`tools/list` is fetched once at `session/new` and cached per `acpSessionId`).
 * Pure ACP is a constant; Code Mode fingerprints the live snapshot so a
 * warmed empty-list session or a mid-session tool change is detectable.
 */
export function acpToolsSignatureFor(s: {
  readonly codeModeEnabled: boolean
  readonly contextSnapshot?: { readonly toolSignature: string }
}): string {
  if (!s.codeModeEnabled) return "pure"
  const snap = s.contextSnapshot
  if (!snap) return "code:__missing__"
  return `code:${snap.toolSignature}`
}

/**
 * Deep module coordinating ACP worker session handshakes, hot directory/tool
 * refreshes, `resume -> fork -> new` session attachment, shared conversation
 * lock migration, and serialized full/soft session resets:
 * - Prevents duplicate concurrent spawns via `resetLock` + `startLock` +
 *   `startGeneration` join barriers, immediately disposing any claimed warm
 *   spare if a mode-flip/reset or plugin disposal lands across an await seam.
 * - Migrates contended or corrupted `agy` conversations onto a fresh unlocked
 *   `acpSessionId` on the same warm worker (`promptWithLockRecovery`),
 *   re-validating turn liveness after `newSession` so user interrupts or resets
 *   during lock recovery never resurrect wiped storage or fire zombie prompts.
 */
export class AcpSessionLifecycleCoordinator<
  TSession extends LifecycleSession = LifecycleSession,
> {
  private readonly settlingPromptTimeoutMs: number

  constructor(private readonly opts: AcpSessionLifecycleCoordinatorOptions<TSession>) {
    this.settlingPromptTimeoutMs =
      opts.settlingPromptTimeoutMs ?? DEFAULT_SETTLING_PROMPT_TIMEOUT_MS
  }

  async ensureAcpSession(
    s: TSession,
    options?: { readonly retryOnStale?: boolean; readonly markFreshHandoff?: boolean },
  ): Promise<{ proc: AcpProcess; acpSessionId: string; freshSession: boolean }> {
    if (this.opts.isDisposed()) throw new PluginDisposedError()

    for (;;) {
      if (this.opts.isDisposed()) throw new PluginDisposedError()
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
          s.acpToolsSignature !== undefined &&
          s.acpToolsSignature !== acpToolsSignatureFor(s)
        if (!cwdChanged && !toolsChanged) {
          return { proc: s.proc, acpSessionId: s.acpSessionId, freshSession: false }
        }
      }
      break
    }
    if (this.opts.isDisposed()) throw new PluginDisposedError()

    const startCodeMode = s.codeModeEnabled
    const startGeneration = s.startGeneration
    const throwIfStale = () => {
      if (s.startGeneration !== startGeneration || s.codeModeEnabled !== startCodeMode) {
        throw new StaleAcpStartError()
      }
    }

    let freshSession = false
    const adoption: { winner?: { proc: AcpProcess; acpSessionId: string } } = {}
    const startPromise = (async () => {
      try {
        const meta = await this.opts.fetchHostSessionMetadata(s.sessionID)
        if (meta) {
          if (typeof meta.directory === "string" && meta.directory.length > 0) {
            s.cwd = meta.directory
          }
          if (typeof meta.parentID === "string" && meta.parentID.length > 0) {
            s.isSubagent = true
          } else if (meta.hasParentID) {
            s.isSubagent = false
          }
          if (typeof meta.agent === "string" && meta.agent.length > 0 && !s.selectedAgent) {
            s.selectedAgent = meta.agent
          }
          if (Array.isArray(meta.permissions)) {
            s.sessionPermissions = meta.permissions
          }
          if (
            typeof meta.forkSessionID === "string" &&
            meta.forkSessionID.length > 0 &&
            !s.forkParentSessionID
          ) {
            s.forkParentSessionID = meta.forkSessionID
          }
        }
      } catch {}

      if (this.opts.isDisposed()) throw new PluginDisposedError()
      throwIfStale()

      let skipResumeForRefresh = false
      if (s.proc && s.procCwd && s.procCwd !== s.cwd) {
        const oldProc = s.proc
        const oldSid = s.acpSessionId
        this.opts.markIntentionalDispose(oldProc)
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
        await this.opts.loadCheckpoints(s)
        await this.opts.clearCheckpoints(s, { cleanLeafIds: true })
        await this.opts.removeStoredSessionId(s.sessionID)
        skipResumeForRefresh = true
        throwIfStale()
      } else if (
        s.proc &&
        !s.proc.isClosed &&
        s.acpSessionId &&
        s.acpToolsSignature !== undefined &&
        s.acpToolsSignature !== acpToolsSignatureFor(s)
      ) {
        const staleId = s.acpSessionId
        s.acpSessionId = undefined
        s.acpToolsSignature = undefined
        s.lastModelId = undefined
        s.lastModeApplied = undefined
        s.lastContextUsed = undefined
        await s.proc.closeSession(staleId).catch(() => {})
        await this.opts.loadCheckpoints(s)
        await this.opts.clearCheckpoints(s, { cleanLeafIds: true })
        skipResumeForRefresh = true
        throwIfStale()
      }

      const codeModeEnabled = s.codeModeEnabled
      let mcpServerEntry: McpHttpServerEntry | undefined
      if (codeModeEnabled) {
        mcpServerEntry = await this.opts.ensureMcpServerForSession(s.sessionID)
        if (this.opts.isDisposed()) throw new PluginDisposedError()
      }
      if (this.opts.isDisposed()) throw new PluginDisposedError()
      throwIfStale()

      let disposedByBridge = false
      let proc: AcpProcess
      let claimedSpare = false
      let reusedLiveProc = false
      if (s.proc && !s.proc.isClosed) {
        proc = s.proc
        reusedLiveProc = true
      } else {
        const claimed = await this.opts.claimWarmSpare(
          s,
          s.cwd,
          () =>
            !this.opts.isDisposed() &&
            s.startGeneration === startGeneration &&
            s.codeModeEnabled === startCodeMode,
        )
        if (claimed) {
          if (
            this.opts.isDisposed() ||
            s.startGeneration !== startGeneration ||
            s.codeModeEnabled !== startCodeMode
          ) {
            this.opts.markIntentionalDispose(claimed)
            await claimed.dispose().catch(() => {})
            if (this.opts.isDisposed()) throw new PluginDisposedError()
            throw new StaleAcpStartError()
          }
          proc = claimed
          claimedSpare = true
        } else {
          if (this.opts.isDisposed()) throw new PluginDisposedError()
          throwIfStale()
          proc = this.opts.createProc({
            cwd: s.cwd,
            dangerouslySkipPermissions: false,
            promptInactivityTimeoutMs: this.opts.promptInactivityTimeoutMs,
            onUpdate: (_sid, update) => this.opts.handleSessionUpdate(s, update),
            onPermissionRequest: (params) =>
              this.opts.handlePermissionRequest(s, params),
            onElicitationCreate: (params) =>
              this.opts.handleElicitationCreate(s, params),
            onExit: (code, signal, tail) => {
              this.handleProcExit(s, proc, code, signal, tail, disposedByBridge)
            },
          })
        }
      }
      this.opts.registerProc(proc)

      try {
        if (!claimedSpare && !reusedLiveProc) {
          await proc.initialize()
          if (this.opts.isDisposed()) throw new PluginDisposedError()
          try {
            await proc.authenticate()
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            if (!/already (authenticated|logged in|signed in)/i.test(msg)) throw err
          }
        }
        if (this.opts.isDisposed()) throw new PluginDisposedError()
        throwIfStale()

        const mcpServers = codeModeEnabled && mcpServerEntry ? [mcpServerEntry] : []
        const storedId = skipResumeForRefresh
          ? undefined
          : (s.acpSessionId ?? (await this.opts.getStoredSessionId(s.sessionID)))
        if (s.startGeneration !== startGeneration) throw new StaleAcpStartError()
        if (this.opts.isDisposed()) throw new PluginDisposedError()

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
            this.opts.getSession(parentSid)?.acpSessionId ??
            (await this.opts.getStoredSessionId(parentSid))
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

        if (this.opts.isDisposed()) throw new PluginDisposedError()
        if (!res?.sessionId) {
          freshSession = true
          s.forkParentSessionID = undefined
          res = await proc.newSession({
            cwd: s.cwd,
            mcpServers,
          })
        }

        if (this.opts.isDisposed()) throw new PluginDisposedError()
        throwIfStale()
        if (s.proc && !s.proc.isClosed && s.acpSessionId) {
          disposedByBridge = true
          this.opts.markIntentionalDispose(proc)
          await proc.dispose()
          adoption.winner = { proc: s.proc, acpSessionId: s.acpSessionId }
          return
        }
        s.proc = proc
        s.procCwd = s.cwd
        s.acpSessionId = String(res.sessionId)
        s.acpToolsSignature = acpToolsSignatureFor(s)
        s.lastError = null

        if (freshSession && options?.markFreshHandoff && storedId) {
          s.pendingFreshHandoff = true
        } else if (!s.pendingFreshHandoff) {
          await this.opts.setStoredSessionId(s.sessionID, s.acpSessionId)
        }

        this.opts.adoptLiveSessionModels(res)

        const wireMode = this.opts.resolveWireAcpMode(s)
        await proc.setMode(s.acpSessionId, wireMode).catch(() => {})
        s.lastModeApplied = wireMode
        if (this.opts.isDisposed()) throw new PluginDisposedError()
      } catch (err) {
        disposedByBridge = true
        this.opts.markIntentionalDispose(proc)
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
      if (err instanceof StaleAcpStartError && !this.opts.isDisposed()) {
        if (options?.retryOnStale === false) throw err
        return this.ensureAcpSession(s, options)
      }
      throw err
    }

    const winner = adoption.winner
    if (winner) {
      if (this.opts.isDisposed()) throw new PluginDisposedError()
      this.opts.notifySessionChanged(s.sessionID)
      return { proc: winner.proc, acpSessionId: winner.acpSessionId, freshSession: false }
    }
    if (this.opts.isDisposed() || !s.proc || !s.acpSessionId) {
      throw new PluginDisposedError()
    }
    this.opts.notifySessionChanged(s.sessionID)
    return { proc: s.proc, acpSessionId: s.acpSessionId, freshSession }
  }

  async promptWithLockRecovery(
    s: TSession,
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
        this.opts.isDisposed() ||
        turn.interrupted ||
        turn.abortedOnApiError ||
        s.activeTurn !== turn ||
        proc.isClosed ||
        s.proc !== proc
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
      await this.opts.loadCheckpoints(s)
      await this.opts.clearCheckpoints(s, { cleanLeafIds: true })

      if (!canRetryTransparently) {
        if (s.acpSessionId === initialSessionId) {
          s.acpSessionId = undefined
          s.acpToolsSignature = undefined
          s.lastModelId = undefined
          s.lastModeApplied = undefined
        }
        s.pendingFreshHandoff = true
        await this.opts.removeStoredSessionId(s.sessionID)
        throw err
      }

      turn.recoveredFromLock = true
      let mcpServers: McpHttpServerEntry[] = []
      if (s.codeModeEnabled) {
        mcpServers = [await this.opts.ensureMcpServerForSession(s.sessionID)]
      }
      if (
        this.opts.isDisposed() ||
        turn.interrupted ||
        turn.abortedOnApiError ||
        s.activeTurn !== turn ||
        proc.isClosed ||
        s.proc !== proc
      ) {
        throw err
      }

      const fresh = await proc.newSession({ cwd: s.cwd, mcpServers })
      if (!fresh?.sessionId) throw err
      const freshSid = String(fresh.sessionId)

      // Guard against concurrent user interrupt / reset / plugin disposal landing
      // while `proc.newSession` was awaiting so we never write a stale session ID
      // back into wiped storage or fire a zombie prompt on an interrupted turn.
      if (
        this.opts.isDisposed() ||
        turn.interrupted ||
        turn.abortedOnApiError ||
        s.activeTurn !== turn ||
        proc.isClosed ||
        s.proc !== proc
      ) {
        if (!proc.isClosed) {
          await proc.closeSession(freshSid).catch(() => {})
        }
        throw err
      }

      s.acpSessionId = freshSid
      s.acpToolsSignature = acpToolsSignatureFor(s)
      s.lastModelId = undefined
      s.lastModeApplied = undefined
      await this.opts.setStoredSessionId(s.sessionID, freshSid)
      this.opts.adoptLiveSessionModels(fresh)

      const wireMode = this.opts.resolveWireAcpMode(s, ctx.agentHeader)
      await proc.setMode(freshSid, wireMode).catch(() => {})
      s.lastModeApplied = wireMode

      const target = resolveAcpModelTarget(
        this.opts.getModels(),
        ctx.modelID,
        ctx.variant,
      )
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

      if (
        this.opts.isDisposed() ||
        turn.interrupted ||
        turn.abortedOnApiError ||
        s.activeTurn !== turn ||
        proc.isClosed ||
        s.proc !== proc
      ) {
        if (!proc.isClosed) {
          await proc.closeSession(freshSid).catch(() => {})
        }
        throw err
      }

      const nonSystemTurns = ctx.promptHistory.filter((m) => m.role !== "system").length
      const retryBlocks =
        nonSystemTurns > 1
          ? buildTextOnlyHandoffPromptBlocks(ctx.promptHistory, { maxChars: 16_000 })
          : initialBlocks

      this.opts.notifySessionChanged(s.sessionID)
      return await proc.prompt(freshSid, retryBlocks)
    }
  }

  async resetSession(s: TSession | undefined, sessionID: string): Promise<void> {
    if (s) {
      let releaseReset!: () => void
      const resetGate = new Promise<void>((r) => {
        releaseReset = r
      })
      const prevReset = s.resetLock
      s.resetLock = resetGate
      this.opts.clearIdleTracking(sessionID)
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
        await this.opts.handleInterrupt(sessionID, "Session reset by user")
        if (s.proc) {
          const proc = s.proc
          const acpSid = s.acpSessionId
          this.opts.markIntentionalDispose(proc)
          s.proc = undefined
          s.procCwd = undefined
          s.acpSessionId = undefined
          if (acpSid && !proc.isClosed) {
            await proc.closeSession(acpSid).catch(() => {})
          }
          await proc.dispose().catch(() => {})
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
        s.turnCountLoaded = true
        s.pendingInboxItems?.clear()
        s.promotedMessageIds?.clear()
        this.opts.clearIdleTracking(sessionID)
        await this.opts.loadCheckpoints(s)
        await this.opts.clearCheckpoints(s, { cleanLeafIds: true })
        await this.opts.removeStoredSessionId(sessionID)
      } finally {
        if (s.resetLock === resetGate) s.resetLock = undefined
        releaseReset()
      }
    }
    this.opts.notifySessionChanged(sessionID)
  }

  async softResetForHandoff(s: TSession | undefined, sessionID: string): Promise<void> {
    if (s) {
      let releaseReset!: () => void
      const resetGate = new Promise<void>((r) => {
        releaseReset = r
      })
      const prevReset = s.resetLock
      s.resetLock = resetGate
      this.opts.clearIdleTracking(sessionID)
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
        await this.opts.handleInterrupt(sessionID, "Session reset for handoff")
        const settling = s.settlingPrompt
        if (settling) {
          let settleTimer: ReturnType<typeof setTimeout> | undefined
          const hung = await Promise.race([
            settling.then(
              () => false,
              () => false,
            ),
            new Promise<true>((resolve) => {
              settleTimer = setTimeout(() => resolve(true), this.settlingPromptTimeoutMs)
              settleTimer.unref?.()
            }),
          ])
          if (settleTimer) clearTimeout(settleTimer)
          if (hung) {
            const wedged = s.proc
            if (wedged && !wedged.isClosed) {
              this.opts.markIntentionalDispose(wedged)
              try {
                await wedged.dispose()
              } catch {}
            } else if (wedged) {
              this.opts.unregisterProc(wedged)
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
        s.lastSeenAcpAssistantCount = undefined
        s.turnCountLoaded = true
        s.pendingInboxItems?.clear()
        this.opts.clearIdleTracking(sessionID)
        await this.opts.loadCheckpoints(s)
        await this.opts.clearCheckpoints(s, { cleanLeafIds: true })
        await this.opts.removeStoredSessionId(sessionID)
      } finally {
        if (s.resetLock === resetGate) s.resetLock = undefined
        releaseReset()
      }
    }
    this.opts.notifySessionChanged(sessionID)
  }

  handleProcExit(
    s: TSession,
    proc: AcpProcess,
    code: number | null,
    signal: NodeJS.Signals | null,
    tail: string,
    disposedByBridge = false,
  ): void {
    this.opts.unregisterProc(proc)
    this.opts.clearIdleTracking(s.sessionID)
    if (
      disposedByBridge ||
      this.opts.isDisposed() ||
      this.opts.isIntentionallyDisposed(proc) ||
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
      finishTurnControllerWithError(turn, new Error(s.lastError))
      abortAndClearTurnPendingState(turn, "ACP process exited")
      turn.bufferedParts.length = 0
      s.activeTurn = undefined
    }
    if (s.proc === proc) {
      s.proc = undefined
      s.procCwd = undefined
      s.procUsedForTurn = undefined
    }
    this.opts.notifySessionChanged(s.sessionID)
  }
}
