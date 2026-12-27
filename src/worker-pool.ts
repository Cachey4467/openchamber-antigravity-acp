import type {
  AcpElicitationCreateParams,
  AcpElicitationOutcome,
  AcpPermissionOutcome,
  AcpPermissionRequestParams,
  AcpProcess,
  AcpProcessOptions,
  AcpSessionUpdate,
} from "./acp-client.js"

export const MAX_IDLE_WARMED_SESSIONS = 2
export const MAX_IDLE_SESSIONS = 4
export const DEFAULT_MAIN_IDLE_TTL_MS = 30 * 60 * 1000
export const DEFAULT_SUBAGENT_IDLE_TTL_MS = 5 * 60 * 1000
export const DEFAULT_WARMED_IDLE_TTL_MS = 5 * 60 * 1000
export const DEFAULT_WARM_SPARE_TTL_MS = 2 * 60 * 1000

export interface PoolManagedSession {
  readonly sessionID: string
  proc?: AcpProcess
  procCwd?: string
  acpSessionId?: string
  acpToolsSignature?: string
  lastModelId?: string
  lastModeApplied?: unknown
  activeTurn?: unknown
  startLock?: Promise<void>
  resetLock?: Promise<void>
  settlingPrompt?: Promise<void>
  foregroundCount?: number
  isSubagent?: boolean
  procUsedForTurn?: boolean
  idleTimer?: ReturnType<typeof setTimeout>
  contextSnapshot?: { readonly mcpDescriptors: readonly unknown[] }
  lastRelayedToolCount?: number
  promotedMessageIds?: Set<string>
}

export interface WarmSpare<TSession extends PoolManagedSession = PoolManagedSession> {
  readonly proc: AcpProcess
  readonly cwd: string
  readonly holder: { owner?: TSession }
}

export interface AcpWorkerPoolOptions<TSession extends PoolManagedSession> {
  readonly defaultCwd: string
  readonly promptInactivityTimeoutMs: number
  readonly maxIdleSessions?: number
  readonly mainIdleTtlMs?: number
  readonly subagentIdleTtlMs?: number
  readonly warmedIdleTtlMs?: number
  readonly warmSpareTtlMs?: number
  readonly createProc: (options: AcpProcessOptions) => AcpProcess
  readonly getSession: (sessionID: string) => TSession | undefined
  readonly onSessionUpdate: (owner: TSession, update: AcpSessionUpdate) => void
  readonly onPermissionRequest: (
    owner: TSession,
    params: AcpPermissionRequestParams,
  ) => Promise<AcpPermissionOutcome>
  readonly onElicitationCreate: (
    owner: TSession,
    params: AcpElicitationCreateParams,
  ) => Promise<AcpElicitationOutcome>
  readonly onClaimedProcExit: (
    owner: TSession,
    proc: AcpProcess,
    code: number | null,
    signal: NodeJS.Signals | null,
    tail: string,
  ) => void
  readonly onSessionStateChanged: (sessionID: string) => void
  readonly onAfterIdleEvict: () => void
  readonly isDisposed: () => boolean
}

/**
 * Deep module managing the lifecycle of `agy acp` worker child processes:
 * - Tracks all live `AcpProcess` instances and intentional disposals.
 * - Pre-warms a mode-agnostic `WarmSpare` (`initialize` + `authenticate`) and
 *   lets foreground turns join an in-flight `warmSpareLock` for the same `cwd`
 *   instead of spawning a second duplicate language server behind serialized OAuth.
 * - Enforces tiered idle TTLs (`30m` main, `5m` subagent, `5m` warmed, `2m` spare)
 *   and bounded global LRU eviction (`warmed-never-used -> subagent -> oldest main`)
 *   while reclaiming per-session `contextSnapshot` heap buffers on soft eviction.
 */
export class AcpWorkerPool<TSession extends PoolManagedSession = PoolManagedSession> {
  readonly activeProcs = new Set<AcpProcess>()
  private readonly intentionallyDisposed = new WeakSet<AcpProcess>()
  readonly idleSessionIds: string[] = []
  private readonly warmedIdleSessionIds: string[] = []
  private warmSpare?: WarmSpare<TSession>
  private warmSpareLock?: Promise<void>
  private warmingSpareCwd?: string
  private warmSpareTimer?: ReturnType<typeof setTimeout>

  private readonly maxIdleSessions: number
  private readonly mainIdleTtlMs: number
  private readonly subagentIdleTtlMs: number
  private readonly warmedIdleTtlMs: number
  private readonly warmSpareTtlMs: number

  constructor(private readonly opts: AcpWorkerPoolOptions<TSession>) {
    this.maxIdleSessions = opts.maxIdleSessions ?? MAX_IDLE_SESSIONS
    this.mainIdleTtlMs = opts.mainIdleTtlMs ?? DEFAULT_MAIN_IDLE_TTL_MS
    this.subagentIdleTtlMs = opts.subagentIdleTtlMs ?? DEFAULT_SUBAGENT_IDLE_TTL_MS
    this.warmedIdleTtlMs = opts.warmedIdleTtlMs ?? DEFAULT_WARMED_IDLE_TTL_MS
    this.warmSpareTtlMs = opts.warmSpareTtlMs ?? DEFAULT_WARM_SPARE_TTL_MS
  }

  get currentWarmSpare(): WarmSpare<TSession> | undefined {
    return this.warmSpare
  }

  get currentWarmSpareTimer(): ReturnType<typeof setTimeout> | undefined {
    return this.warmSpareTimer
  }

  get isWarmSpareReady(): boolean {
    return Boolean(this.warmSpare && !this.warmSpare.proc.isClosed)
  }

  registerProc(proc: AcpProcess): void {
    this.activeProcs.add(proc)
  }

  markIntentionalDispose(proc: AcpProcess): void {
    this.intentionallyDisposed.add(proc)
    this.activeProcs.delete(proc)
  }

  unregisterProc(proc: AcpProcess): void {
    this.activeProcs.delete(proc)
  }

  isIntentionallyDisposed(proc: AcpProcess): boolean {
    return this.intentionallyDisposed.has(proc)
  }

  ensureWarmSpare(): Promise<void> {
    if (this.opts.isDisposed()) return Promise.resolve()
    const existing = this.warmSpare
    if (existing && !existing.proc.isClosed) return Promise.resolve()
    if (existing) this.warmSpare = undefined
    if (this.warmSpareLock) return this.warmSpareLock

    const targetCwd = this.opts.defaultCwd
    this.warmingSpareCwd = targetCwd
    const p = (async () => {
      const holder: { owner?: TSession } = {}
      const proc = this.opts.createProc({
        cwd: targetCwd,
        dangerouslySkipPermissions: false,
        promptInactivityTimeoutMs: this.opts.promptInactivityTimeoutMs,
        onUpdate: (_sid, update) => {
          if (holder.owner) this.opts.onSessionUpdate(holder.owner, update)
        },
        onPermissionRequest: (params) =>
          holder.owner
            ? this.opts.onPermissionRequest(holder.owner, params)
            : Promise.resolve({ outcome: "cancelled" as const }),
        onElicitationCreate: (params) =>
          holder.owner
            ? this.opts.onElicitationCreate(holder.owner, params)
            : Promise.reject(new Error("No active session for elicitation")),
        onExit: (code, signal, tail) => {
          this.activeProcs.delete(proc)
          const owner = holder.owner
          if (owner && owner.proc === proc) {
            this.opts.onClaimedProcExit(owner, proc, code, signal, tail)
          } else if (this.warmSpare?.proc === proc) {
            this.clearWarmSpareTimer()
            this.warmSpare = undefined
          }
        },
      })
      this.activeProcs.add(proc)
      try {
        await proc.initialize()
        if (this.opts.isDisposed()) throw new Error("Antigravity ACP plugin disposed")
        try {
          await proc.authenticate()
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (!/already (authenticated|logged in|signed in)/i.test(msg)) throw err
        }
        if (this.opts.isDisposed()) throw new Error("Antigravity ACP plugin disposed")
        if (proc.isClosed) throw new Error("warmed agy acp closed before use")
        this.warmSpare = { proc, cwd: targetCwd, holder }
        this.armWarmSpareTimer()
      } catch {
        this.markIntentionalDispose(proc)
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
      this.warmingSpareCwd = undefined
    })
    return this.warmSpareLock
  }

  /**
   * Claims a ready `WarmSpare` matching `cwd`, or awaits an already-in-flight
   * `ensureWarmSpare()` for `cwd` so a user's first prompt on a draft session
   * reuses the in-progress `initialize() + authenticate()` handshake instead of
   * spawning a duplicate `agy acp` process.
   */
  async claimWarmSpare(
    owner: TSession,
    cwd: string,
    canClaim: () => boolean = () => !this.opts.isDisposed(),
  ): Promise<AcpProcess | undefined> {
    if (!canClaim()) return undefined
    const tryTakeReady = (): AcpProcess | undefined => {
      if (!canClaim()) return undefined
      const spare = this.warmSpare
      if (spare && !spare.proc.isClosed && spare.cwd === cwd && !spare.holder.owner) {
        this.clearWarmSpareTimer()
        this.warmSpare = undefined
        spare.holder.owner = owner
        this.activeProcs.add(spare.proc)
        return spare.proc
      }
      return undefined
    }

    const immediate = tryTakeReady()
    if (immediate) return immediate

    if (this.warmSpareLock && this.warmingSpareCwd === cwd) {
      try {
        await this.warmSpareLock
      } catch {}
      return tryTakeReady()
    }
    return undefined
  }

  clearWarmSpareTimer(): void {
    if (this.warmSpareTimer) {
      clearTimeout(this.warmSpareTimer)
      this.warmSpareTimer = undefined
    }
  }

  private armWarmSpareTimer(): void {
    this.clearWarmSpareTimer()
    if (this.opts.isDisposed() || this.warmSpareTtlMs <= 0) return
    const timer = setTimeout(() => {
      if (this.warmSpareTimer === timer) this.warmSpareTimer = undefined
      void this.evictWarmSpare()
    }, this.warmSpareTtlMs)
    timer.unref?.()
    this.warmSpareTimer = timer
  }

  async evictWarmSpare(): Promise<void> {
    this.clearWarmSpareTimer()
    const spare = this.warmSpare
    if (!spare || spare.holder.owner) return
    this.warmSpare = undefined
    this.markIntentionalDispose(spare.proc)
    if (!spare.proc.isClosed) {
      try {
        await spare.proc.dispose()
      } catch {}
    }
  }

  clearIdleTimer(s: TSession | undefined): void {
    if (s?.idleTimer) {
      clearTimeout(s.idleTimer)
      s.idleTimer = undefined
    }
  }

  private untrackIdle(sessionID: string): void {
    const idx = this.idleSessionIds.indexOf(sessionID)
    if (idx !== -1) this.idleSessionIds.splice(idx, 1)
  }

  private untrackWarmedIdle(sessionID: string): void {
    const idx = this.warmedIdleSessionIds.indexOf(sessionID)
    if (idx !== -1) this.warmedIdleSessionIds.splice(idx, 1)
  }

  clearIdleTracking(sessionID: string): void {
    this.untrackWarmedIdle(sessionID)
    this.untrackIdle(sessionID)
    this.clearIdleTimer(this.opts.getSession(sessionID))
  }

  private idleTtlFor(s: TSession): number {
    if (s.isSubagent === true) return this.subagentIdleTtlMs
    if (s.procUsedForTurn !== true) return this.warmedIdleTtlMs
    return this.mainIdleTtlMs
  }

  isIdleEvictable(v: TSession | undefined, allowWedgedSettling = false): v is TSession {
    return Boolean(
      !this.opts.isDisposed() &&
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

  async evictIdleProc(
    sessionID: string,
    opts?: { readonly allowWedgedSettling?: boolean },
  ): Promise<boolean> {
    const s = this.opts.getSession(sessionID)
    if (!this.isIdleEvictable(s, opts?.allowWedgedSettling === true)) {
      return false
    }
    this.clearIdleTracking(sessionID)
    const proc = s.proc
    if (!proc) return false
    this.markIntentionalDispose(proc)
    if (s.proc === proc) {
      s.proc = undefined
      s.procCwd = undefined
      s.procUsedForTurn = undefined
      s.lastModelId = undefined
      s.lastModeApplied = undefined
      s.acpToolsSignature = undefined
      if (s.contextSnapshot) {
        s.lastRelayedToolCount = s.contextSnapshot.mcpDescriptors.length
        s.contextSnapshot = undefined
      }
      s.promotedMessageIds?.clear()
      if (opts?.allowWedgedSettling) {
        s.settlingPrompt = undefined
      }
    }
    this.opts.onSessionStateChanged(sessionID)
    if (!proc.isClosed) {
      try {
        await proc.dispose()
      } catch {}
    }
    this.opts.onAfterIdleEvict()
    return true
  }

  private pickIdleVictim(
    excludeSessionID: string,
    attempted: ReadonlySet<string>,
  ): string | undefined {
    const eligible = (id: string, pred?: (v: TSession) => boolean): boolean => {
      if (attempted.has(id)) return false
      if (this.maxIdleSessions > 0 && id === excludeSessionID) return false
      const v = this.opts.getSession(id)
      return this.isIdleEvictable(v) && (pred ? pred(v) : true)
    }
    return (
      this.idleSessionIds.find((id) => eligible(id, (v) => v.procUsedForTurn !== true)) ??
      this.idleSessionIds.find((id) => eligible(id, (v) => v.isSubagent === true)) ??
      this.idleSessionIds.find((id) => eligible(id))
    )
  }

  async markSessionIdle(
    sessionID: string,
    opts?: { readonly warmedOnly?: boolean },
  ): Promise<void> {
    if (this.opts.isDisposed()) return
    const s = this.opts.getSession(sessionID)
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
      this.warmedIdleSessionIds.push(sessionID)
    }
    this.untrackIdle(sessionID)
    this.idleSessionIds.push(sessionID)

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
    while (this.warmedIdleSessionIds.length > MAX_IDLE_WARMED_SESSIONS) {
      const victimID = this.warmedIdleSessionIds.find((id) => {
        if (attemptedWarmed.has(id)) return false
        const v = this.opts.getSession(id)
        return this.isIdleEvictable(v)
      })
      if (!victimID) break
      attemptedWarmed.add(victimID)
      await this.evictIdleProc(victimID)
    }

    const attemptedIdle = new Set<string>()
    while (this.idleSessionIds.length > this.maxIdleSessions) {
      const victimID = this.pickIdleVictim(sessionID, attemptedIdle)
      if (!victimID) break
      attemptedIdle.add(victimID)
      await this.evictIdleProc(victimID)
    }
  }

  async disposeWarmSpare(): Promise<void> {
    this.clearWarmSpareTimer()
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
      this.markIntentionalDispose(spare.proc)
      try {
        await spare.proc.dispose()
      } catch {}
    }
  }

  async disposeRemainingProcs(): Promise<void> {
    const remaining = [...this.activeProcs]
    await Promise.allSettled(
      remaining.map(async (proc) => {
        this.markIntentionalDispose(proc)
        try {
          await proc.dispose()
        } catch {}
      }),
    )
    this.activeProcs.clear()
    this.idleSessionIds.length = 0
    this.warmedIdleSessionIds.length = 0
  }
}
