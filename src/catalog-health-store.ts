import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import {
  FALLBACK_MODELS,
  buildModelCatalog,
  resolveAcpAuthMethod,
  type AcpDiscoveredModel,
  type AgyVersionProbe,
} from "./acp-client.js"
import {
  COOLDOWN_BUCKETS,
  MIN_VALID_CONTEXT_LIMIT,
  quotaBucketForModel,
  type CooldownBucket,
} from "./bridge-policy.js"
import type { AcpDiagnosticCheck, AcpDiagnosticsReport, AcpQuotaUsage } from "./rpc.js"
import { PLUGIN_VERSION } from "./version.js"

const COOLDOWN_STORAGE_KEY = "antigravity-acp:cooldown"
const MODEL_CATALOG_STORAGE_KEY = "antigravity-acp:model-catalog:v1"
const MODEL_CATALOG_TTL_MS = 6 * 60 * 60 * 1000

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

export interface DiagnosticsRuntimeSnapshot {
  readonly sessionState?: {
    readonly codeModeEnabled: boolean
    readonly relayedToolCount: number
  }
  readonly relayStatus: { readonly running: boolean; readonly port: number }
  readonly defaultCodeMode: boolean
  readonly activeProcesses: number
  readonly idleSessions: number
  readonly warmSpareReady: boolean
  readonly auxiliaryActive?: number
  readonly auxiliaryQueued?: number
  readonly forceUsage?: boolean
}

export interface CatalogAndHealthStoreOptions {
  readonly ctx: Plugin.Context
  readonly defaultCwd: string
  readonly platform: NodeJS.Platform
  readonly defaultContextLimit: number
  readonly discoverModels: (cwd: string, signal?: AbortSignal) => Promise<readonly AcpDiscoveredModel[]>
  readonly queryUsage: () => Promise<AcpQuotaUsage>
  readonly queryVersion: () => Promise<AgyVersionProbe>
  readonly onCatalogChanged?: () => void
}

export class CatalogAndHealthStore {
  private catalog: readonly AcpDiscoveredModel[] = FALLBACK_MODELS
  private catalogSource: "live" | "cache" | "fallback" = "fallback"
  private discoveryAbort?: AbortController
  private cachedUsage?: AcpQuotaUsage
  private inFlightUsage?: Promise<AcpQuotaUsage>
  private readonly learnedModelContextLimits = new Map<string, number>()
  private readonly cooldownsByBucket = new Map<CooldownBucket, { until: number; reason: string }>()
  private cooldownLoadPromise?: Promise<void> | null

  constructor(private readonly opts: CatalogAndHealthStoreOptions) {
    if (sharedCatalog && sharedCatalog.length > 0) {
      this.catalog = sharedCatalog
      this.catalogSource = sharedCatalogSource ?? "cache"
    }
  }

  getModels(): readonly AcpDiscoveredModel[] {
    return this.catalog
  }

  getCatalogSource(): "live" | "cache" | "fallback" {
    return this.catalogSource
  }

  abortDiscovery(): void {
    try {
      this.discoveryAbort?.abort()
      this.discoveryAbort = undefined
    } catch {}
  }

  resolveBaseModelId(modelID: string): string {
    const found = this.catalog.find(
      (m) =>
        m.id === modelID ||
        m.defaultAcpModelId === modelID ||
        m.variants.some((v) => v.acpModelId === modelID),
    )
    return found?.id ?? modelID
  }

  getModelContextLimit(modelID: string): number {
    const baseId = this.resolveBaseModelId(modelID)
    return this.learnedModelContextLimits.get(baseId) ?? this.opts.defaultContextLimit
  }

  noteModelContextSize(modelID: string | undefined, size: number, isDisposed: boolean): void {
    if (!modelID || !Number.isFinite(size) || size < MIN_VALID_CONTEXT_LIMIT) return
    const normalized = Math.trunc(size)
    const baseId = this.resolveBaseModelId(modelID)
    const prev = this.learnedModelContextLimits.get(baseId)
    if (prev === normalized) return
    this.learnedModelContextLimits.set(baseId, normalized)
    if (!isDisposed) {
      this.opts.onCatalogChanged?.()
    }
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
        this.opts.ctx.storage.get(MODEL_CATALOG_STORAGE_KEY),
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
        this.opts.ctx.storage.set(MODEL_CATALOG_STORAGE_KEY, {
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
        const discovered = await this.opts.discoverModels(this.opts.defaultCwd, ac.signal)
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

  async refreshModelsInBackground(isDisposed: () => boolean): Promise<boolean> {
    try {
      const { changed } = await this.refreshModels({ force: false })
      if (!isDisposed() && changed) {
        this.opts.onCatalogChanged?.()
      }
      return changed
    } catch {
      return false
    }
  }

  adoptLiveSessionModels(sessionResult: any, isDisposed: boolean): void {
    if (!sessionResult?.models?.availableModels?.length && !sessionResult?.configOptions?.length) {
      return
    }
    const live = normalizeCatalog(buildModelCatalog(sessionResult))
    if (live.length > 0 && catalogSignature(live) !== catalogSignature(this.catalog)) {
      const updatedAt = Date.now()
      this.catalog = live
      this.catalogSource = "live"
      sharedCatalog = live
      sharedCatalogSource = "live"
      sharedCatalogUpdatedAt = updatedAt
      void this.persistCatalog(live, updatedAt)
      if (!isDisposed) {
        this.opts.onCatalogChanged?.()
      }
    }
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
      this.inFlightUsage = (async (): Promise<AcpQuotaUsage> => {
        try {
          const res = await this.opts.queryUsage()
          if (res.ok) {
            this.cachedUsage = res
          }
          return res
        } catch (err) {
          return {
            ok: false,
            groups: [],
            rawText: "",
            error: err instanceof Error ? err.message : String(err),
            fetchedAt: Date.now(),
          }
        }
      })().finally(() => {
        this.inFlightUsage = undefined
      })
    }
    return this.inFlightUsage
  }

  loadPersistedCooldown(): Promise<void> {
    if (!this.cooldownLoadPromise) {
      this.cooldownLoadPromise = (async () => {
        const read = async (key: string): Promise<unknown> => {
          try {
            return await Effect.runPromise(this.opts.ctx.storage.get(key))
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
        this.opts.ctx.storage
          .set(`${COOLDOWN_STORAGE_KEY}:${bucket}`, { until, reason })
          .pipe(Effect.catch(() => Effect.void)),
      )
    } catch {}
  }

  tripCircuitBreaker(
    reason: string,
    bucket: CooldownBucket = "global",
  ): { until: number; reason: string } {
    const until = Date.now() + 60_000
    const trimmed = reason.trim().slice(0, 180)
    this.cooldownsByBucket.set(bucket, { until, reason: trimmed })
    this.persistCooldownForBucket(bucket, until, trimmed)
    return { until, reason: trimmed }
  }

  cooldownForModel(modelID: string): { until: number; reason: string } | undefined {
    const now = Date.now()
    const g = this.cooldownsByBucket.get("global")
    if (g && g.until > now) return g
    const b = this.cooldownsByBucket.get(quotaBucketForModel(modelID))
    if (b && b.until > now) return b
    return undefined
  }

  activeCooldownForLastModel(lastModelId: string | undefined): { until: number; reason: string } | undefined {
    const now = Date.now()
    const g = this.cooldownsByBucket.get("global")
    if (g && g.until > now) return g
    const bucket = lastModelId ? quotaBucketForModel(lastModelId) : undefined
    if (bucket) {
      const b = this.cooldownsByBucket.get(bucket)
      if (b && b.until > now) return b
    }
    return undefined
  }

  isCircuitOpen(): boolean {
    const now = Date.now()
    for (const rec of this.cooldownsByBucket.values()) {
      if (rec.until > now) return true
    }
    return false
  }

  getActiveCooldowns(now = Date.now()): Array<{ bucket: string; remainingSeconds: number; reason: string }> {
    const active: Array<{ bucket: string; remainingSeconds: number; reason: string }> = []
    for (const [bucket, rec] of this.cooldownsByBucket.entries()) {
      if (rec.until > now) {
        active.push({
          bucket,
          remainingSeconds: Math.ceil((rec.until - now) / 1000),
          reason: rec.reason,
        })
      }
    }
    return active
  }

  async buildDiagnostics(runtime: DiagnosticsRuntimeSnapshot): Promise<AcpDiagnosticsReport> {
    const checkedAt = Date.now()
    try {
      await this.loadPersistedCooldown()
    } catch {}

    const checks: AcpDiagnosticCheck[] = []
    let ver: AgyVersionProbe
    try {
      ver = await this.opts.queryVersion()
    } catch (err) {
      ver = {
        ok: false,
        binaryPath: "agy",
        version: null,
        error: err instanceof Error ? err.message : String(err),
      }
    }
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
    } else if (authMethod === "agent-platform") {
      const project = process.env.GOOGLE_CLOUD_PROJECT?.trim() ?? ""
      const location = process.env.GOOGLE_CLOUD_LOCATION?.trim() ?? ""
      authOk = Boolean(project)
      authDetail = authOk
        ? location
          ? "agent-platform (GOOGLE_CLOUD_PROJECT & GOOGLE_CLOUD_LOCATION set)"
          : "agent-platform (GOOGLE_CLOUD_PROJECT set, GOOGLE_CLOUD_LOCATION unset)"
        : "agent-platform selected, but GOOGLE_CLOUD_PROJECT is missing"
      checks.push({
        id: "acp-auth",
        label: "Authentication",
        status: authOk ? (location ? "pass" : "warn") : "fail",
        detail: authDetail,
        hint: !authOk
          ? "Export GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION with Application Default Credentials on the OpenCode server host."
          : !location
            ? "Set GOOGLE_CLOUD_LOCATION (for example us-central1) for Vertex Agent Platform."
            : null,
      })
    } else {
      usageRes = await this.getUsage({ force: Boolean(runtime.forceUsage) })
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
          const pct = Number.isFinite(b.remainingPercent)
            ? Math.max(0, Math.min(100, Math.round(b.remainingPercent)))
            : 0
          if (pct < lowestPct) lowestPct = pct
          const w =
            b.window.toLowerCase() === "5h" || /five[- ]?hour|5[- ]?hour/i.test(b.name)
              ? "5h"
              : b.window.toLowerCase() === "weekly" || /week/i.test(b.name)
                ? "Weekly"
                : b.window
          winParts.push(`${w} ${pct}%`)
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
      detail: `${this.catalog.length} families (${variantCount} targets, source: ${this.catalogSource}, ${this.opts.defaultContextLimit.toLocaleString("en-US")} token cap)`,
      hint: fallbackWhileOffline
        ? "Run /agy-reload after fixing Antigravity CLI to discover live models."
        : null,
    })

    const effectiveCodeMode = runtime.sessionState
      ? runtime.sessionState.codeModeEnabled
      : runtime.defaultCodeMode
    const relayDetail = !effectiveCodeMode
      ? "Pure ACP mode active (0 relayed host tools)"
      : runtime.relayStatus.running
        ? `+ Code Mode active (127.0.0.1:${runtime.relayStatus.port}${runtime.sessionState ? `, ${runtime.sessionState.relayedToolCount} relayed tools` : ""})`
        : "+ Code Mode configured (loopback MCP relay starts lazily on first turn)"
    checks.push({
      id: "mcp-relay",
      label: "Tool Bridge",
      status: "pass",
      detail: relayDetail,
      hint: null,
    })

    const activeCooldowns = this.getActiveCooldowns()
    const auxActive = runtime.auxiliaryActive ?? 0
    const auxQueued = runtime.auxiliaryQueued ?? 0
    const auxSuffix =
      auxActive > 0 || auxQueued > 0
        ? `, ${auxActive} aux active${auxQueued > 0 ? ` (${auxQueued} queued)` : ""}`
        : ""
    const globalCooldown = activeCooldowns.find((c) => c.bucket === "global")
    if (globalCooldown) {
      checks.push({
        id: "process-pool",
        label: "Worker Pool & Cooldowns",
        status: "fail",
        detail: `Global circuit breaker active (${globalCooldown.remainingSeconds}s remaining)${auxSuffix}`,
        hint: "Wait for cooldown expiry or verify account permissions via agy usage.",
      })
    } else if (activeCooldowns.length > 0) {
      checks.push({
        id: "process-pool",
        label: "Worker Pool & Cooldowns",
        status: "warn",
        detail: `Pool cooldown active: ${activeCooldowns.map((c) => `${c.bucket} (${c.remainingSeconds}s)`).join(", ")} · ${runtime.activeProcesses} active proc(s)${auxSuffix}`,
        hint: "Models in unaffected quota pools remain immediately usable.",
      })
    } else {
      checks.push({
        id: "process-pool",
        label: "Worker Pool & Cooldowns",
        status: "pass",
        detail: `${runtime.activeProcesses} active proc(s), ${runtime.idleSessions} idle session(s), warm spare: ${runtime.warmSpareReady ? "ready" : "standby"}${auxSuffix}`,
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
      platform: this.opts.platform,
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
        defaultContextLimit: this.opts.defaultContextLimit,
      },
      relay: {
        running: runtime.relayStatus.running,
        port: runtime.relayStatus.port,
        defaultCodeMode: runtime.defaultCodeMode,
      },
      pool: {
        activeProcesses: runtime.activeProcesses,
        idleSessions: runtime.idleSessions,
        warmSpareReady: runtime.warmSpareReady,
        auxiliaryActive: auxActive,
        auxiliaryQueued: auxQueued,
        activeCooldowns,
      },
      checks,
      checkedAt,
    }
  }
}
