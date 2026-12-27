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
  buildWindowsSpawnInvocation,
  discoverAcpModels,
  queryAgyQuotaUsage,
  queryAgyVersion,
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
  ACP_DEFAULT_CONTEXT_LIMIT,
  buildDescriptors,
  buildHostMcpInstructions,
  buildUsage,
  extractMcpWrapperServerName,
  extractPermissionResources,
  hasRestrictiveSessionPermissions,
  isReadOnlyAgent,
  isRecoverableConversationLockError,
  isRelayedOcToolCall,
  mapAgyToolToOpenCodePermissionAction,
  parseContextLimit,
  parseDefaultAcpMode,
  parseDefaultCodeMode,
  parseOptionalTimeoutOption,
  quotaBucketForModel,
  type AcpMode,
  type CooldownBucket,
  type QuotaBucket,
} from "./bridge-policy.js"
import {
  AuxiliaryRequestRunner,
  DEFAULT_MAX_CONCURRENT_AUXILIARY,
} from "./auxiliary-runner.js"
import {
  CatalogAndHealthStore,
  resetSharedCatalogForTests,
} from "./catalog-health-store.js"
import { SessionInteractionController } from "./interaction-controller.js"
import {
  ACP_PROVIDER_ID,
  API_ERROR_ABORT_PATTERN,
  buildTextOnlyHandoffPromptBlocks,
  buildThinAcpPromptBlocks,
  computePromptPrefixFingerprint,
  extractToolResultsFromPrompt,
  extractUserBlocksAfterToolResults,
  hasCompactionMarker,
  hasUnseenNonAcpAssistantHistory,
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
  type DynamicTitleTranslatorOptions,
} from "./title-translator.js"
import {
  MAX_REVERT_CHECKPOINTS,
  SessionPersistenceStore,
  type RevertCheckpoint,
} from "./session-persistence.js"
import {
  AcpSessionLifecycleCoordinator,
  PluginDisposedError,
  StaleAcpStartError,
} from "./session-lifecycle.js"
import {
  abortAndClearTurnPendingState,
  createActiveTurn,
  createImmediateLocalStatusStream,
  finishTurnControllerWithError,
  isSteerYieldBlocked,
  type ActiveTurn,
  type PendingInboxEntry,
  type PendingMcpCall,
} from "./turn-runtime.js"
import { AcpUpdateStreamReducer } from "./update-stream-reducer.js"
import {
  AcpWorkerPool,
  DEFAULT_MAIN_IDLE_TTL_MS,
  DEFAULT_SUBAGENT_IDLE_TTL_MS,
  DEFAULT_WARMED_IDLE_TTL_MS,
  DEFAULT_WARM_SPARE_TTL_MS,
  MAX_IDLE_SESSIONS,
  type WarmSpare,
} from "./worker-pool.js"
import type { AcpDiagnosticsReport, AcpQuotaUsage } from "./rpc.js"

export {
  ACP_DEFAULT_CONTEXT_LIMIT,
  DEFAULT_MAIN_IDLE_TTL_MS,
  DEFAULT_MAX_CONCURRENT_AUXILIARY,
  DEFAULT_SUBAGENT_IDLE_TTL_MS,
  DEFAULT_WARMED_IDLE_TTL_MS,
  DEFAULT_WARM_SPARE_TTL_MS,
  MAX_IDLE_SESSIONS,
  MAX_REVERT_CHECKPOINTS,
  extractMcpWrapperServerName,
  extractPermissionResources,
  hasRestrictiveSessionPermissions,
  isReadOnlyAgent,
  isRecoverableConversationLockError,
  isRelayedOcToolCall,
  mapAgyToolToOpenCodePermissionAction,
  parseContextLimit,
  parseDefaultAcpMode,
  parseDefaultCodeMode,
  quotaBucketForModel,
  resetSharedCatalogForTests,
  type AcpMode,
  type QuotaBucket,
  type RevertCheckpoint,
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
  lastRelayedToolCount?: number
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
  turnCountLoaded?: boolean
  revertCheckpoints?: RevertCheckpoint[]
  checkpointsLoaded?: boolean
}

export const MAX_COLD_SESSIONS = 128

/**
 * Upper bound for waiting on a previously cancelled ACP prompt to settle
 * server-side before a follow-up turn sends a new prompt on the same live
 * proc. If it hangs, the proc is torn down so the replacement starts clean.
 */
const SETTLING_PROMPT_TIMEOUT_MS = 2000

export class SessionBridgeManager {
  readonly mcpRelay: McpRelayServer
  private readonly healthStore: CatalogAndHealthStore
  private readonly persistence: SessionPersistenceStore
  private readonly auxiliaryRunner: AuxiliaryRequestRunner
  private readonly workerPool: AcpWorkerPool<BridgeSession>
  private readonly interactions: SessionInteractionController<BridgeSession>
  private readonly streamReducer: AcpUpdateStreamReducer<BridgeSession>
  private readonly lifecycle: AcpSessionLifecycleCoordinator<BridgeSession>
  private sessions = new Map<string, BridgeSession>()
  private onStateChanged?: (sessionID: string) => void
  private createProcFn: (options: AcpProcessOptions) => AcpProcess
  private readonly titleTranslator: DynamicTitleTranslator
  private readonly cleanConversationsFn: (ids: readonly string[]) => Promise<void> | void
  private readonly revertCheckpointsEnabled: boolean
  private readonly platform: NodeJS.Platform
  private readonly defaultMode: AcpMode
  private readonly defaultCodeMode: boolean
  private readonly defaultContextLimit: number
  private readonly promptInactivityTimeoutMs: number
  private disposed = false
  private readonly maxColdSessions: number

  private get activeProcs(): Set<AcpProcess> {
    return this.workerPool.activeProcs
  }

  private get idleSessions(): string[] {
    return this.workerPool.idleSessionIds
  }

  private get warmSpare(): WarmSpare<BridgeSession> | undefined {
    return this.workerPool.currentWarmSpare
  }

  private get warmSpareTimer(): ReturnType<typeof setTimeout> | undefined {
    return this.workerPool.currentWarmSpareTimer
  }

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
      readonly maxColdSessions?: number
      readonly mainIdleTtlMs?: number
      readonly subagentIdleTtlMs?: number
      readonly warmedIdleTtlMs?: number
      readonly warmSpareTtlMs?: number
      readonly maxConcurrentAuxiliary?: number
      readonly contextLimit?: number
      readonly promptInactivityTimeoutMs?: number
    },
  ) {
    this.onStateChanged = onStateChanged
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
    this.maxColdSessions = options?.maxColdSessions ?? MAX_COLD_SESSIONS
    this.defaultContextLimit =
      parseContextLimit(options?.contextLimit) ??
      parseContextLimit(pluginOpts?.contextLimit) ??
      parseContextLimit(process.env.ANTIGRAVITY_ACP_CONTEXT_LIMIT) ??
      ACP_DEFAULT_CONTEXT_LIMIT
    this.promptInactivityTimeoutMs = resolvePromptInactivityTimeoutMs(
      options?.promptInactivityTimeoutMs ??
        parseOptionalTimeoutOption(pluginOpts?.promptInactivityTimeoutMs),
    )
    this.interactions = new SessionInteractionController<BridgeSession>({
      platform: this.platform,
      settlingPromptTimeoutMs: SETTLING_PROMPT_TIMEOUT_MS,
      isDisposed: () => this.disposed,
      assertPermission: (input) =>
        Effect.runPromise(
          this.ctx.permission.assert({
            sessionID: input.sessionID as any,
            agent: input.agent as any,
            action: input.action as any,
            resources: input.resources,
            metadata: input.metadata,
          }),
        ),
      scheduleFlushToolCalls: (s, turn) => this.scheduleFlushToolCalls(s, turn),
      attachTurnPromptLifecycle: (s, turn, proc, acpSessionId, modelID, pending) =>
        this.attachTurnPromptLifecycle(s, turn, proc, acpSessionId, modelID, pending),
      requestSteerYield: (s, turn) => this.requestSteerYield(s, turn),
      dispatchPromotedContinuationSteer: (s, turn, blocks) =>
        this.dispatchPromotedContinuationSteer(s, turn, blocks),
      finalizeTurnStop: (s, turn) => this.finalizeTurnStop(s, turn),
    })
    this.streamReducer = new AcpUpdateStreamReducer<BridgeSession>({
      onSessionInfoTitleUpdate: (s, title) =>
        this.persistence.handleSessionInfoTitleUpdate(s, title),
      noteModelContextSize: (modelID, size) => this.noteModelContextSize(modelID, size),
      canRedirectSudoToSecret: (s) => this.canRedirectSudoToSecret(s),
      requestSteerYield: (s, turn) => this.requestSteerYield(s, turn),
      tripCircuitBreaker: (reason, bucket) =>
        this.healthStore.tripCircuitBreaker(reason, bucket),
      markIntentionalDispose: (proc) => this.workerPool.markIntentionalDispose(proc),
      removeStoredSessionId: (sessionID) => this.runStorageRemove(sessionID),
      persistCommittedTurnCount: (s, count) =>
        this.persistence.persistCommittedTurnCount(s, count),
      markSessionIdle: (sessionID) => this.markSessionIdle(sessionID),
      notifySessionChanged: (sessionID) => this.notifyChanged(sessionID),
    })
    this.workerPool = new AcpWorkerPool<BridgeSession>({
      defaultCwd,
      promptInactivityTimeoutMs: this.promptInactivityTimeoutMs,
      maxIdleSessions: options?.maxIdleSessions,
      mainIdleTtlMs: options?.mainIdleTtlMs,
      subagentIdleTtlMs: options?.subagentIdleTtlMs,
      warmedIdleTtlMs: options?.warmedIdleTtlMs,
      warmSpareTtlMs: options?.warmSpareTtlMs,
      createProc: (opts) => this.createProcFn(opts),
      getSession: (sessionID) => this.sessions.get(sessionID),
      onSessionUpdate: (owner, update) => this.handleAcpUpdate(owner, update),
      onPermissionRequest: (owner, params) => this.handlePermissionRequest(owner, params),
      onElicitationCreate: (owner, params) => this.handleElicitationCreate(owner, params),
      onClaimedProcExit: (owner, proc, code, signal, tail) =>
        this.handleProcExit(owner, proc, code, signal, tail),
      onSessionStateChanged: (sessionID) => this.notifyChanged(sessionID),
      onAfterIdleEvict: () => this.pruneColdSessions(),
      isDisposed: () => this.disposed,
    })
    this.lifecycle = new AcpSessionLifecycleCoordinator<BridgeSession>({
      defaultCwd,
      promptInactivityTimeoutMs: this.promptInactivityTimeoutMs,
      settlingPromptTimeoutMs: SETTLING_PROMPT_TIMEOUT_MS,
      isDisposed: () => this.disposed,
      getSession: (sessionID) => this.sessions.get(sessionID),
      fetchHostSessionMetadata: async (sessionID) => {
        const rawInfo = await Effect.runPromise(
          this.ctx.session.get({ sessionID: sessionID as any }),
        )
        const info = (rawInfo as any)?.data ?? rawInfo
        if (!info || typeof info !== "object") return undefined
        return {
          directory: info?.location?.directory ?? info?.directory,
          hasParentID: "parentID" in info,
          parentID: info?.parentID,
          agent: info?.agent,
          permissions: Array.isArray(info?.permissions) ? info.permissions : undefined,
          forkSessionID: info?.fork?.sessionID,
        }
      },
      ensureMcpServerForSession: async (sessionID) => {
        await this.mcpRelay.start()
        return {
          type: "http" as const,
          name: "oc",
          url: this.mcpRelay.urlForSession(sessionID),
          headers: this.mcpRelay.authHeaders(),
        }
      },
      claimWarmSpare: (owner, cwd, canClaim) =>
        this.workerPool.claimWarmSpare(owner, cwd, canClaim),
      createProc: (opts) => this.createProcFn(opts),
      registerProc: (proc) => this.workerPool.registerProc(proc),
      markIntentionalDispose: (proc) => this.workerPool.markIntentionalDispose(proc),
      unregisterProc: (proc) => this.workerPool.unregisterProc(proc),
      isIntentionallyDisposed: (proc) => this.workerPool.isIntentionallyDisposed(proc),
      clearIdleTracking: (sessionID) => this.clearIdleTracking(sessionID),
      handleSessionUpdate: (owner, update) => this.handleAcpUpdate(owner, update),
      handlePermissionRequest: (owner, params) => this.handlePermissionRequest(owner, params),
      handleElicitationCreate: (owner, params) => this.handleElicitationCreate(owner, params),
      handleInterrupt: (sessionID, reason) => this.handleInterrupt(sessionID, reason),
      resolveWireAcpMode: (s, explicitAgent) => this.resolveWireAcpMode(s, explicitAgent),
      getModels: () => this.healthStore.getModels(),
      adoptLiveSessionModels: (res) =>
        this.healthStore.adoptLiveSessionModels(res, this.disposed),
      getStoredSessionId: (sessionID) => this.runStorageGet(sessionID),
      setStoredSessionId: (sessionID, acpSessionId) =>
        this.runStorageSet(sessionID, acpSessionId),
      removeStoredSessionId: (sessionID) => this.runStorageRemove(sessionID),
      loadCheckpoints: (s) => this.persistence.loadCheckpoints(s),
      clearCheckpoints: (s, opts) => this.persistence.clearCheckpoints(s, opts),
      notifySessionChanged: (sessionID) => this.notifyChanged(sessionID),
    })
    this.healthStore = new CatalogAndHealthStore({
      ctx,
      defaultCwd,
      platform: this.platform,
      defaultContextLimit: this.defaultContextLimit,
      discoverModels:
        options?.discoverModels ?? ((cwd, signal) => discoverAcpModels(cwd, { signal })),
      queryUsage: options?.queryUsage ?? (() => queryAgyQuotaUsage()),
      queryVersion: options?.queryVersion ?? (() => queryAgyVersion()),
      onCatalogChanged: options?.onCatalogChanged,
    })
    this.persistence = new SessionPersistenceStore({
      ctx,
      titleTranslator: this.titleTranslator,
      cleanConversations: this.cleanConversationsFn,
      isDisposed: () => this.disposed,
      isCurrentSession: (s) => this.sessions.get(s.sessionID) === s,
    })
    this.auxiliaryRunner = new AuxiliaryRequestRunner({
      defaultCwd,
      promptInactivityTimeoutMs: this.promptInactivityTimeoutMs,
      maxConcurrent: options?.maxConcurrentAuxiliary,
      healthStore: this.healthStore,
      createProc: (opts) => this.createProcFn(opts),
      registerActiveProc: (proc) => {
        this.workerPool.registerProc(proc)
      },
      unregisterActiveProc: (proc, intentional) => {
        if (intentional) this.workerPool.markIntentionalDispose(proc)
        else this.workerPool.unregisterProc(proc)
      },
      cleanConversations: (ids) => {
        this.persistence.scheduleConversationClean(ids)
      },
      resolveSessionCwd: (sessionID) => this.sessions.get(sessionID)?.cwd,
      onSessionCompacted: (sessionID) => {
        void this.handleSessionCompacted(sessionID)
      },
      isDisposed: () => this.disposed,
    })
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
        return buildHostMcpInstructions({
          tools: s?.contextSnapshot?.tools ?? {},
          resources: s?.contextSnapshot?.resources ?? [],
          platform: this.platform,
        })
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
    return this.healthStore.getModels()
  }

  async getUsage(options?: { readonly force?: boolean }): Promise<AcpQuotaUsage> {
    return this.healthStore.getUsage(options)
  }

  async loadCachedModels(): Promise<{ readonly stale: boolean; readonly changed: boolean }> {
    return this.healthStore.loadCachedModels()
  }

  async refreshModels(options?: {
    readonly force?: boolean
  }): Promise<{ readonly models: readonly AcpDiscoveredModel[]; readonly changed: boolean }> {
    return this.healthStore.refreshModels(options)
  }

  async refreshModelsInBackground(): Promise<boolean> {
    return this.healthStore.refreshModelsInBackground(() => this.disposed)
  }

  hasSession(sessionID: string): boolean {
    return this.sessions.has(sessionID)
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
      this.pruneColdSessions(sessionID)
    }
    return s
  }

  private touchSessionLru(s: BridgeSession): void {
    if (this.sessions.get(s.sessionID) === s) {
      this.sessions.delete(s.sessionID)
      this.sessions.set(s.sessionID, s)
    }
  }

  private isPrunableColdSession(s: BridgeSession, preserveSessionID?: string): boolean {
    if (s.sessionID === preserveSessionID) return false
    return Boolean(
      !s.proc &&
        !s.activeTurn &&
        !s.startLock &&
        !s.resetLock &&
        !s.settlingPrompt &&
        !(s.foregroundCount && s.foregroundCount > 0) &&
        !s.userPinnedMode &&
        s.codeModeEnabled === this.defaultCodeMode &&
        !s.revertStaged &&
        !s.pendingRevertSync &&
        !s.pendingCompactionReset &&
        !s.pendingFreshHandoff &&
        !s.forkParentSessionID,
    )
  }

  private pruneColdSessions(preserveSessionID?: string): void {
    if (this.maxColdSessions <= 0 || this.sessions.size <= this.maxColdSessions) return
    let coldCount = 0
    const emptyShellVictims: string[] = []
    const subagentVictims: string[] = []
    const mainVictims: string[] = []
    for (const [id, s] of this.sessions) {
      if (!s.proc && !s.activeTurn && !s.startLock) {
        coldCount++
        if (this.isPrunableColdSession(s, preserveSessionID)) {
          if (!s.acpSessionId && !s.lastRelayedToolCount) {
            emptyShellVictims.push(id)
          } else if (s.isSubagent === true) {
            subagentVictims.push(id)
          } else {
            mainVictims.push(id)
          }
        }
      }
    }
    const orderedVictims = [...emptyShellVictims, ...subagentVictims, ...mainVictims]
    while (coldCount > this.maxColdSessions && orderedVictims.length > 0) {
      const victim = orderedVictims.shift()!
      this.sessions.delete(victim)
      coldCount--
    }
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
    s.lastRelayedToolCount = mcpDescriptors.length
  }

  private resolveEffectiveMode(s: BridgeSession, explicitAgent?: string): AcpMode {
    return this.interactions.resolveEffectiveMode(s, explicitAgent)
  }

  private resolveWireAcpMode(s: BridgeSession, explicitAgent?: string): AcpMode {
    return this.interactions.resolveWireAcpMode(s, explicitAgent)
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
    return isSteerYieldBlocked(turn)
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
    return this.healthStore.isCircuitOpen()
  }

  tripCircuitBreaker(
    reason: string,
    bucket: CooldownBucket = "global",
  ): { until: number; reason: string } {
    return this.healthStore.tripCircuitBreaker(reason, bucket)
  }

  async warmSession(sessionID?: string): Promise<SessionPublicState> {
    if (this.disposed) return this.getState(sessionID ?? "")
    try {
      await this.healthStore.loadPersistedCooldown()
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
    void this.workerPool.ensureWarmSpare().catch(() => {})
    return this.getState("")
  }

  private clearIdleTracking(sessionID: string): void {
    this.workerPool.clearIdleTracking(sessionID)
  }

  evictIdleProc(
    sessionID: string,
    opts?: { readonly allowWedgedSettling?: boolean },
  ): Promise<boolean> {
    return this.workerPool.evictIdleProc(sessionID, opts)
  }

  private markSessionIdle(
    sessionID: string,
    opts?: { readonly warmedOnly?: boolean },
  ): Promise<void> {
    return this.workerPool.markSessionIdle(sessionID, opts)
  }

  getModelContextLimit(modelID: string): number {
    return this.healthStore.getModelContextLimit(modelID)
  }

  noteModelContextSize(modelID: string | undefined, size: number): void {
    this.healthStore.noteModelContextSize(modelID, size, this.disposed)
  }

  private promptWithLockRecovery(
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
    return this.lifecycle.promptWithLockRecovery(
      s,
      turn,
      proc,
      initialSessionId,
      initialBlocks,
      ctx,
    )
  }

  getActiveCooldowns(
    now?: number,
  ): Array<{ bucket: string; remainingSeconds: number; reason: string }> {
    return this.healthStore.getActiveCooldowns(now)
  }

  getState(sessionID: string, modelID?: string): SessionPublicState {
    const s = this.sessions.get(sessionID)
    const relayedToolCount = s
      ? s.codeModeEnabled
        ? (s.contextSnapshot?.mcpDescriptors.length ?? s.lastRelayedToolCount ?? 0)
        : 0
      : 0
    const rawModel = typeof modelID === "string" ? modelID.trim() : ""
    const normalizedModel = rawModel.startsWith(`${ACP_PROVIDER_ID}/`)
      ? rawModel.slice(ACP_PROVIDER_ID.length + 1)
      : rawModel
    const cooldown = normalizedModel
      ? this.healthStore.cooldownForModel(normalizedModel)
      : this.healthStore.activeCooldownForLastModel(s?.lastModelId)
    return {
      sessionID,
      mode: s?.mode ?? this.defaultMode,
      codeModeEnabled: s?.codeModeEnabled ?? this.defaultCodeMode,
      starting: Boolean(s?.startLock),
      acpSessionId: s?.acpSessionId ?? null,
      connected: Boolean(s?.proc && !s.proc.isClosed && s.acpSessionId),
      busy: Boolean(s?.activeTurn),
      modelCount: this.healthStore.getModels().length,
      relayedToolCount,
      lastError: s?.lastError ?? null,
      cooldownUntil: cooldown?.until ?? null,
    }
  }

  async getDiagnostics(options?: {
    readonly sessionID?: string
    readonly forceUsage?: boolean
  }): Promise<AcpDiagnosticsReport> {
    const sess = options?.sessionID ? this.sessions.get(options.sessionID) : undefined
    return this.healthStore.buildDiagnostics({
      sessionState: sess
        ? {
            codeModeEnabled: sess.codeModeEnabled,
            relayedToolCount: sess.codeModeEnabled
              ? (sess.contextSnapshot?.mcpDescriptors.length ?? sess.lastRelayedToolCount ?? 0)
              : 0,
          }
        : undefined,
      relayStatus: this.mcpRelay.getStatus(),
      defaultCodeMode: this.defaultCodeMode,
      activeProcesses: this.activeProcs.size,
      idleSessions: this.idleSessions.length,
      warmSpareReady: Boolean(this.warmSpare && !this.warmSpare.proc.isClosed),
      auxiliaryActive: this.auxiliaryRunner.activeCount,
      auxiliaryQueued: this.auxiliaryRunner.queuedCount,
      forceUsage: options?.forceUsage,
    })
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
    if (!codeModeEnabled) {
      s.lastRelayedToolCount = 0
    }
    if (s.contextSnapshot) {
      const { mcpDescriptors, mcpSafeToOriginal } = codeModeEnabled
        ? buildDescriptors(s.contextSnapshot.tools, false)
        : { mcpDescriptors: [], mcpSafeToOriginal: new Map<string, string>() }
      s.contextSnapshot = {
        ...s.contextSnapshot,
        mcpDescriptors,
        mcpSafeToOriginal,
      }
      s.lastRelayedToolCount = mcpDescriptors.length
    }
    // Reset ACP session so agy re-fetches MCP tools/list cleanly on next turn
    await this.resetSession(sessionID)
    return this.getState(sessionID)
  }

  async resetSession(sessionID: string): Promise<SessionPublicState> {
    await this.lifecycle.resetSession(this.sessions.get(sessionID), sessionID)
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
      await this.persistence.loadCheckpoints(temp)
      await this.persistence.clearCheckpoints(temp, { cleanLeafIds: true })
      await this.runStorageRemove(sessionID)
    }
    clearAutoDerivedTitle(sessionID)
    await this.persistence.clearTitleState(sessionID, this.sessions.get(sessionID))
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
    await this.lifecycle.softResetForHandoff(this.sessions.get(sessionID), sessionID)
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
    abortAndClearTurnPendingState(turn, reason)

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
    this.streamReducer.finishTurnCleanStop(s, turn, text, rawFinish, local)
  }

  async disposeAll(): Promise<void> {
    this.disposed = true
    this.auxiliaryRunner.dispose()
    this.healthStore.abortDiscovery()
    await this.workerPool.disposeWarmSpare()
    const snapshot = [...this.sessions.values()]
    for (const s of snapshot) {
      this.workerPool.clearIdleTimer(s)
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
        this.workerPool.markIntentionalDispose(proc)
        s.proc = undefined
        s.procCwd = undefined
        s.acpSessionId = undefined
        if (!proc.isClosed && acpSid) {
          try {
            proc.notifyCancel(acpSid)
          } catch {}
        }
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
    await this.workerPool.disposeRemainingProcs()
    this.sessions.clear()
    try {
      await this.mcpRelay.stop()
    } catch {}
  }

  private notifyChanged(sessionID: string): void {
    try {
      this.onStateChanged?.(sessionID)
    } catch {}
  }

  private runStorageGet(sessionID: string): Promise<string | undefined> {
    return this.persistence.getSessionId(sessionID)
  }

  private runStorageSet(sessionID: string, acpSessionId: string): Promise<void> {
    return this.persistence.setSessionId(sessionID, acpSessionId)
  }

  private runStorageRemove(sessionID: string): Promise<void> {
    return this.persistence.removeSessionId(sessionID)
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

  private ensureAcpSession(
    s: BridgeSession,
    opts?: { readonly retryOnStale?: boolean; readonly markFreshHandoff?: boolean },
  ): Promise<{ proc: AcpProcess; acpSessionId: string; freshSession: boolean }> {
    return this.lifecycle.ensureAcpSession(s, opts)
  }

  private handleProcExit(
    s: BridgeSession,
    proc: AcpProcess,
    code: number | null,
    signal: NodeJS.Signals | null,
    tail: string,
    disposedByBridge = false,
  ): void {
    this.lifecycle.handleProcExit(s, proc, code, signal, tail, disposedByBridge)
  }

  private handlePermissionRequest(
    s: BridgeSession,
    params: AcpPermissionRequestParams,
  ): Promise<AcpPermissionOutcome> {
    return this.interactions.handlePermissionRequest(s, params)
  }

  private canRedirectSudoToSecret(
    s: BridgeSession,
    explicitAgent?: string,
    explicitEffectiveMode?: AcpMode,
  ): string | undefined {
    return this.interactions.canRedirectSudoToSecret(s, explicitAgent, explicitEffectiveMode)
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
          this.workerPool.markIntentionalDispose(proc)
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

        abortAndClearTurnPendingState(turn, error.message)

        s.lastError = error.message
        this.finishControllerWithError(turn, error)
        if (s.activeTurn === turn) s.activeTurn = undefined
        if (s.proc && !s.proc.isClosed && s.acpSessionId) {
          void this.markSessionIdle(s.sessionID)
        }
        this.notifyChanged(s.sessionID)
      })
  }

  recordQuestionToolAnswers(
    sessionID: string,
    toolCallId: string,
    answers: readonly unknown[],
  ): void {
    this.interactions.recordQuestionToolAnswers(
      this.sessions.get(sessionID),
      toolCallId,
      answers,
    )
  }

  private handleElicitationCreate(
    s: BridgeSession,
    params: AcpElicitationCreateParams,
  ): Promise<AcpElicitationOutcome> {
    return this.interactions.handleElicitationCreate(s, params)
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
    this.streamReducer.scheduleFlushToolCalls(s, turn)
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

  private finishControllerWithError(turn: ActiveTurn, error: Error): void {
    finishTurnControllerWithError(turn, error)
  }

  private handleAcpUpdate(s: BridgeSession, update: AcpSessionUpdate): void {
    this.streamReducer.handleAcpUpdate(s, update)
  }

  private finalizeTurnStop(s: BridgeSession, turn: ActiveTurn): void {
    this.streamReducer.finalizeTurnStop(s, turn)
  }

  private handleTurnApiError(
    s: BridgeSession,
    turn: ActiveTurn,
    proc: AcpProcess,
    acpSessionId: string,
    modelID: string,
    errorMessage: string,
  ): void {
    this.streamReducer.haltTurnOnUpstreamApiError(s, turn, {
      bannerOrMessage: errorMessage,
      displayMessage: errorMessage,
      proc,
      acpSessionId,
      fallbackModelId: modelID,
    })
  }

  private createImmediateTextStream(
    text: string,
    rawFinish: string,
  ): ReadableStream<LanguageModelV3StreamPart> {
    return createImmediateLocalStatusStream(text, rawFinish)
  }

  private createImmediateErrorStream(error: Error): ReadableStream<LanguageModelV3StreamPart> {
    return new ReadableStream<LanguageModelV3StreamPart>({
      start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] })
        controller.enqueue({ type: "error", error })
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
          return bridge.auxiliaryRunner.run({
            sessionID,
            modelID,
            variant,
            requestKind,
            options,
          })
        }

        const s = bridge.getOrCreateSession(sessionID)
        bridge.touchSessionLru(s)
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
            const hadElicitationCall = [...dispatchedSnapshot].some((id) =>
              existingTurn.elicitationCallIds?.has(id),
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
              } else if (hadElicitationCall && promotedUserBlocks.length > 0 && !existingTurn.promptSettled) {
                bridge.interactions.dispatchPromotedPostElicitationSteer(
                  s,
                  existingTurn,
                  promotedUserBlocks,
                )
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

        if (options.abortSignal?.aborted) {
          const reason = options.abortSignal.reason
          return {
            stream: bridge.createImmediateErrorStream(
              reason instanceof Error ? reason : new Error("Aborted"),
            ),
          }
        }

        await bridge.healthStore.loadPersistedCooldown()

        // Per-pool breaker: the global cooldown blocks everything, otherwise
        // only the current turn's quota pool is gated — switching pools works
        // with zero lockout.
        const activeCooldown = bridge.healthStore.cooldownForModel(modelID)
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
              settleTimer.unref?.()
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
              bridge.workerPool.markIntentionalDispose(settlingProc)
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
          const postSettleCooldown = bridge.healthStore.cooldownForModel(modelID)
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
        const priorCommittedTurns = await bridge.persistence.loadCommittedTurnCount(s)
        const revertedByEvent = s.pendingRevertSync === true || s.revertStaged === true
        const revertedByTruncation =
          !revertedByEvent &&
          priorCommittedTurns > 0 &&
          prefixInfo.acpAssistantCount < priorCommittedTurns &&
          !hasCompactionMarker(options.prompt)
        const isRevert = revertedByEvent || revertedByTruncation

        if (isRevert) {
          s.pendingRevertSync = false
          s.revertStaged = false
          const checkpoints = await bridge.persistence.loadCheckpoints(s)
          if (prefixInfo.prefixMessageCount === 0) {
            await bridge.softResetForHandoff(sessionID)
            await bridge.persistence.clearCheckpoints(s, { cleanLeafIds: true })
            await bridge.persistence.persistCommittedTurnCount(s, 0)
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
              await bridge.persistence.persistCheckpoints(s)
              if (obsoleteIds.length > 0) {
                bridge.persistence.scheduleConversationClean(obsoleteIds)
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
              await bridge.persistence.persistCommittedTurnCount(s, prefixInfo.acpAssistantCount)
            } else {
              await bridge.softResetForHandoff(sessionID)
              await bridge.persistence.clearCheckpoints(s, { cleanLeafIds: true })
              await bridge.persistence.persistCommittedTurnCount(s, prefixInfo.acpAssistantCount)
            }
          }
        } else {
          const nextSeen = Math.max(priorCommittedTurns, prefixInfo.acpAssistantCount)
          if (nextSeen !== priorCommittedTurns) {
            await bridge.persistence.persistCommittedTurnCount(s, nextSeen)
          }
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
        const target = resolveAcpModelTarget(bridge.healthStore.getModels(), modelID, variant)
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
          const checkpoints = await bridge.persistence.loadCheckpoints(s)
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
                await bridge.persistence.appendCheckpoint(
                  s,
                  {
                    fingerprint: prefixInfo.fingerprint,
                    acpSessionId: forkId,
                    createdAt: Date.now(),
                  },
                  acpSessionId,
                )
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
        // Re-validate liveness after async checkpoint forking so a concurrent
        // resetSession, plugin disposal, or user abort cannot resurrect wiped
        // storage or prompt a disposed process.
        if (bridge.disposed) {
          return {
            stream: bridge.createImmediateTextStream(
              "Antigravity ACP plugin was disabled or reloaded. Send a new message to continue.",
              "plugin_disposed",
            ),
          }
        }
        if (options.abortSignal?.aborted) {
          const reason = options.abortSignal.reason
          return {
            stream: bridge.createImmediateErrorStream(
              reason instanceof Error ? reason : new Error("Aborted"),
            ),
          }
        }
        if (isStaleInstall()) {
          throw new StaleAcpStartError()
        }

        const nonSystemTurnCount = options.prompt.filter((m) => m.role !== "system").length
        const hadPendingFresh = s.pendingFreshHandoff === true
        const hadFreshStart = freshSession || hadPendingFresh
        s.pendingFreshHandoff = undefined
        if (hadPendingFresh && !freshSession) {
          // Warm-installed fresh session deferred its storage write: persist
          // now that the first real turn consumed the handoff flag.
          await bridge.runStorageSet(sessionID, acpSessionId)
          if (bridge.disposed) {
            return {
              stream: bridge.createImmediateTextStream(
                "Antigravity ACP plugin was disabled or reloaded. Send a new message to continue.",
                "plugin_disposed",
              ),
            }
          }
          if (isStaleInstall()) {
            throw new StaleAcpStartError()
          }
        }
        const promptBlocks =
          needsHandoff || (hadFreshStart && nonSystemTurnCount > 1)
            ? buildTextOnlyHandoffPromptBlocks(options.prompt, { maxChars: 16_000 })
            : buildThinAcpPromptBlocks(options.prompt)

        const turn = createActiveTurn(
          bridge.hasPendingUserSteer(s),
          prefixInfo.acpAssistantCount + 1,
        )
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
