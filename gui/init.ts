import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

type AcpMode = "auto" | "accept-edits" | "default" | "plan"

interface AcpSessionState {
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

interface AcpQuotaBucket {
  readonly id: string
  readonly name: string
  readonly window: string
  readonly remainingFraction: number
  readonly remainingPercent: number
  readonly resetTime: string | null
  readonly description: string | null
}

interface AcpQuotaGroup {
  readonly name: string
  readonly description: string | null
  readonly buckets: readonly AcpQuotaBucket[]
}

interface AcpQuotaUsage {
  readonly ok: boolean
  readonly groups: readonly AcpQuotaGroup[]
  readonly rawText: string
  readonly error: string | null
  readonly fetchedAt: number
}

interface AcpDiagnosticsReport {
  readonly ok: boolean
  readonly overall: "healthy" | "degraded" | "error"
  readonly pluginVersion: string
  readonly binary: {
    readonly found: boolean
    readonly path: string
    readonly version: string | null
    readonly error: string | null
  }
  readonly catalog: {
    readonly source: "live" | "cache" | "fallback"
    readonly modelCount: number
    readonly variantCount: number
    readonly defaultContextLimit: number
  }
  readonly pool?: {
    readonly activeProcesses: number
    readonly idleSessions: number
    readonly warmSpareReady: boolean
    readonly auxiliaryActive?: number
    readonly auxiliaryQueued?: number
  }
  readonly checks: readonly {
    readonly id: string
    readonly label: string
    readonly status: "pass" | "warn" | "fail"
    readonly detail: string
    readonly hint: string | null
  }[]
}

const ACP_PROVIDER_ID = "antigravity-acp"
const ERROR_BACKOFF_MS = 10_000
const MENU_FRESH_MS = 2_500
const USAGE_CLIENT_TTL_MS = 30_000
const STALE_USAGE_TTL_MS = 10 * 60_000

const MODE_LABELS: Record<AcpMode, string> = {
  auto: "Auto",
  "accept-edits": "Accept edits",
  default: "Ask",
  plan: "Plan",
}

const MODE_OPTIONS: ReadonlyArray<{
  readonly id: AcpMode
  readonly label: string
  readonly detail: string
}> = [
  { id: "auto", label: "Auto", detail: "Approves file edits and shell commands automatically." },
  {
    id: "accept-edits",
    label: "Accept edits",
    detail: "Approves file edits; prompts before shell commands.",
  },
  { id: "default", label: "Ask", detail: "Prompts before file edits and shell commands." },
  { id: "plan", label: "Plan", detail: "Plans first before applying workspace changes." },
]

function fmtErr(e: unknown): string {
  if (e instanceof Error) return e.message
  if (typeof e === "string") return e
  try {
    const s = JSON.stringify(e)
    return s === undefined ? String(e) : s
  } catch {
    return String(e)
  }
}

function shortGroupLabel(name: string): string {
  if (/gemini/i.test(name)) return "Gemini"
  if (/claude/i.test(name)) return "Claude / GPT"
  return name.trim() || "Models"
}

function shortWindowLabel(bucket: AcpQuotaBucket): string {
  const w = bucket.window.toLowerCase()
  if (w === "5h" || /five[- ]?hour|5[- ]?hour/i.test(bucket.name)) return "5h"
  if (w === "weekly" || /week/i.test(bucket.name)) return "Weekly"
  return bucket.window || bucket.name
}

function formatResetCountdown(resetTime: string | null, nowMs: number): string {
  if (!resetTime) return ""
  const ts = Date.parse(resetTime)
  if (!Number.isFinite(ts) || ts <= nowMs) return ""
  const totalSec = Math.ceil((ts - nowMs) / 1000)
  if (totalSec < 3600) {
    return `${Math.max(1, Math.ceil(totalSec / 60))}m`
  }
  if (totalSec < 86_400) {
    const h = Math.floor(totalSec / 3600)
    const m = Math.floor((totalSec % 3600) / 60)
    return m > 0 ? `${h}h ${m}m` : `${h}h`
  }
  const d = Math.floor(totalSec / 86_400)
  const h = Math.floor((totalSec % 86_400) / 3600)
  return h > 0 ? `${d}d ${h}h` : `${d}d`
}

function quotaTone(percent: number): "success" | "warning" | "danger" {
  if (percent <= 15) return "danger"
  if (percent <= 35) return "warning"
  return "success"
}

type PillTone = "success" | "warning" | "danger" | "accent"

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Toast = ctx.GetService("Toast")
  const Sessions = ctx.GetService("Sessions")
  const Composer = ctx.GetService("Composer")

  let disposed = false
  let rev = 0
  const redraw = ctx.CreateSignal()
  let pill: { Refresh(): void } = { Refresh() {} }

  const states = new Map<string, AcpSessionState>()
  const loaded = new Set<string>()
  const inFlight = new Set<string>()
  const failedAt = new Map<string, number>()
  const warmedSessions = new Set<string>()
  const warmedDraftDirs = new Set<string>()
  const startingPollTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const startingPollAttempts = new Map<string, number>()
  const requestGen = new Map<string, number>()
  const appliedGen = new Map<string, number>()
  const fetchStatePromises = new Map<string, Promise<void>>()
  const lastDirectory = new Map<string, string>()
  const lastRpcError = new Map<string, string>()
  const lastComposerModelId = new Map<string, string>()

  // Shared quota & diagnostics snapshot across sessions in this window.
  let cachedUsage: AcpQuotaUsage | null = null
  let usageFetchedAt = 0
  let usageInFlight = false
  let lastDiagnostics: AcpDiagnosticsReport | null = null
  let doctorInFlight = false

  // Popover-local UI state (keyed by sessionID).
  const modeSaving = new Map<string, AcpMode | null>()
  const codeModeSaving = new Map<string, boolean>()
  const resetting = new Map<string, boolean>()
  const reloading = new Map<string, boolean>()
  const actionError = new Map<string, string | null>()
  const menuNow = new Map<string, number>()
  const menuTicker = new Map<string, ReturnType<typeof setInterval>>()

  let lastMenuKey = ""
  let lastMenuRenderAt = 0

  const bump = () => {
    rev += 1
    redraw.Fire()
  }

  const getState = (sessionID: string) => states.get(sessionID)

  const clearMenuTicker = (sessionID?: string) => {
    if (sessionID) {
      const t = menuTicker.get(sessionID)
      if (t) clearInterval(t)
      menuTicker.delete(sessionID)
      return
    }
    for (const t of menuTicker.values()) clearInterval(t)
    menuTicker.clear()
  }

  const nextGen = (sessionID: string): number => {
    const g = (requestGen.get(sessionID) ?? 0) + 1
    requestGen.set(sessionID, g)
    return g
  }

  function unwrapRpc<T>(json: unknown): T {
    if (json !== null && typeof json === "object" && "output" in json) {
      return (json as { output: T }).output
    }
    return json as T
  }

  async function rpcState(
    method: string,
    input: Record<string, unknown>,
    directory?: string,
  ): Promise<AcpSessionState> {
    const res = await Server.RpcAsync<AcpSessionState, Record<string, unknown>>(
      ACP_PROVIDER_ID,
      method,
      input,
      {
        directory,
        timeout: 30,
      },
    )
    if (!res.ok) throw new Error(res.error || res.text || "RPC failed")
    return unwrapRpc<AcpSessionState>(res.json)
  }

  async function rpcReload(directory?: string): Promise<{ modelCount: number }> {
    const res = await Server.RpcAsync<{ modelCount: number }, Record<string, unknown>>(
      ACP_PROVIDER_ID,
      "reloadModels",
      {},
      {
        directory,
        timeout: 30,
      },
    )
    if (!res.ok) throw new Error(res.error || res.text || "RPC failed")
    const out = unwrapRpc<{ modelCount?: number }>(res.json)
    return { modelCount: typeof out?.modelCount === "number" ? out.modelCount : 0 }
  }

  async function rpcUsage(force: boolean, directory?: string): Promise<AcpQuotaUsage> {
    const res = await Server.RpcAsync<AcpQuotaUsage, Record<string, unknown>>(
      ACP_PROVIDER_ID,
      "getUsage",
      force ? { force: true } : {},
      {
        directory,
        timeout: 20,
      },
    )
    if (!res.ok) throw new Error(res.error || res.text || "Quota RPC failed")
    return unwrapRpc<AcpQuotaUsage>(res.json)
  }

  async function rpcDiagnostics(
    sessionID?: string,
    directory?: string,
  ): Promise<AcpDiagnosticsReport> {
    const res = await Server.RpcAsync<AcpDiagnosticsReport, Record<string, unknown>>(
      ACP_PROVIDER_ID,
      "getDiagnostics",
      {
        ...(sessionID ? { sessionID } : {}),
        forceUsage: true,
      },
      {
        directory,
        timeout: 25,
      },
    )
    if (!res.ok) throw new Error(res.error || res.text || "Diagnostics RPC failed")
    return unwrapRpc<AcpDiagnosticsReport>(res.json)
  }

  const updateSessionState = (sessionID: string, next: AcpSessionState, gen?: number) => {
    if (disposed) return
    if (gen !== undefined) {
      const applied = appliedGen.get(sessionID) ?? 0
      if (gen < applied) return
      appliedGen.set(sessionID, gen)
    } else {
      appliedGen.set(sessionID, requestGen.get(sessionID) ?? 0)
    }

    const prev = states.get(sessionID)
    states.set(sessionID, next)
    loaded.add(sessionID)
    failedAt.delete(sessionID)
    lastRpcError.delete(sessionID)

    if (prev?.starting && !next.starting && !next.connected) {
      warmedSessions.delete(sessionID)
    }
    if (!next.starting) startingPollAttempts.delete(sessionID)
    if (next.starting && !disposed) {
      scheduleStartingPoll(sessionID, lastDirectory.get(sessionID))
    }

    const changed =
      !prev ||
      prev.mode !== next.mode ||
      prev.codeModeEnabled !== next.codeModeEnabled ||
      prev.starting !== next.starting ||
      prev.connected !== next.connected ||
      prev.busy !== next.busy ||
      prev.modelCount !== next.modelCount ||
      prev.relayedToolCount !== next.relayedToolCount ||
      prev.lastError !== next.lastError ||
      prev.cooldownUntil !== next.cooldownUntil
    if (changed) {
      bump()
      pill.Refresh()
    }
  }

  function selectedAcpModelId(): string | undefined {
    const model = Composer.Model()
    return model?.providerId === ACP_PROVIDER_ID && model.modelId ? model.modelId : undefined
  }

  async function fetchState(sessionID: string, directory?: string, force = false): Promise<void> {
    if (!sessionID || disposed) return
    if (directory) lastDirectory.set(sessionID, directory)
    const activeModelID = selectedAcpModelId()
    if (activeModelID) {
      lastComposerModelId.set(sessionID, activeModelID)
    }
    if (!force) {
      if (loaded.has(sessionID) || inFlight.has(sessionID)) return
      const lastFail = failedAt.get(sessionID)
      if (lastFail !== undefined && Date.now() - lastFail < ERROR_BACKOFF_MS) return
    }

    const gen = nextGen(sessionID)
    inFlight.add(sessionID)
    const p: Promise<void> = (async () => {
      try {
        const payload: Record<string, unknown> = activeModelID
          ? { sessionID, modelID: activeModelID }
          : { sessionID }
        const next = await rpcState("getState", payload, directory)
        if (disposed) return
        updateSessionState(sessionID, next, gen)
      } catch (err) {
        if (disposed) return
        failedAt.set(sessionID, Date.now())
        lastRpcError.set(sessionID, fmtErr(err))
        bump()
        pill.Refresh()
      } finally {
        inFlight.delete(sessionID)
      }
    })()

    fetchStatePromises.set(sessionID, p)
    p.finally(() => {
      if (fetchStatePromises.get(sessionID) === p) fetchStatePromises.delete(sessionID)
    }).catch(() => {})
    return p
  }

  function startFetch(sessionID: string, directory?: string, force = false) {
    if (!sessionID || disposed) return
    task.spawn(async () => {
      if (disposed) return
      await fetchState(sessionID, directory, force)
    })
  }

  function startUsageFetch(directory?: string, force = false) {
    if (disposed || usageInFlight) return
    if (!force && cachedUsage && Date.now() - usageFetchedAt < USAGE_CLIENT_TTL_MS) return
    usageInFlight = true
    bump()
    task.spawn(async () => {
      try {
        if (disposed) return
        const next = await rpcUsage(force, directory)
        if (disposed) return
        cachedUsage = next
        usageFetchedAt = Date.now()
      } catch (err) {
        if (disposed) return
        // Stale-while-revalidate: keep valid quota bars visible across transient
        // background polling hiccups unless the user explicitly forced refresh.
        if (
          !force &&
          cachedUsage &&
          cachedUsage.ok &&
          Date.now() - usageFetchedAt < STALE_USAGE_TTL_MS
        ) {
          return
        }
        cachedUsage = {
          ok: false,
          groups: [],
          rawText: "",
          error: fmtErr(err),
          fetchedAt: Date.now(),
        }
        usageFetchedAt = Date.now()
      } finally {
        usageInFlight = false
        if (!disposed) bump()
      }
    })
  }

  function scheduleInitialFetch(sessionID: string, directory?: string) {
    if (!sessionID || disposed || loaded.has(sessionID) || inFlight.has(sessionID)) return
    const lastFail = failedAt.get(sessionID)
    if (lastFail !== undefined && Date.now() - lastFail < ERROR_BACKOFF_MS) return
    task.spawn(async () => {
      if (disposed) return
      await fetchState(sessionID, directory, false)
    })
  }

  function warmAcpSession(sessionID: string, directory?: string) {
    if (!sessionID || disposed) return
    if (directory) lastDirectory.set(sessionID, directory)
    if (warmedSessions.has(sessionID)) {
      const cur = getState(sessionID)
      if (cur?.connected || cur?.starting) return
      warmedSessions.delete(sessionID)
    }
    warmedSessions.add(sessionID)
    const gen = nextGen(sessionID)
    task.spawn(async () => {
      try {
        if (disposed) return
        const next = await rpcState("warmSession", { sessionID }, directory)
        if (disposed) return
        if (!next.starting && !next.connected) {
          warmedSessions.delete(sessionID)
        }
        updateSessionState(sessionID, next, gen)
      } catch (err) {
        warmedSessions.delete(sessionID)
        if (!disposed && !lastRpcError.has(sessionID)) {
          lastRpcError.set(sessionID, fmtErr(err))
          bump()
        }
      }
    })
  }

  function scheduleStartingPoll(sessionID: string, directory?: string) {
    if (!sessionID || disposed || startingPollTimers.has(sessionID)) return
    const attempts = startingPollAttempts.get(sessionID) ?? 0
    startingPollAttempts.set(sessionID, attempts + 1)
    const delay = Math.min(1500 * Math.pow(2, attempts), 12_000)
    const timer = setTimeout(() => {
      startingPollTimers.delete(sessionID)
      if (disposed) return
      const cur = getState(sessionID)
      if (!cur?.starting) {
        startingPollAttempts.delete(sessionID)
        return
      }
      task.spawn(async () => {
        if (disposed) return
        const dir = directory ?? lastDirectory.get(sessionID)
        const run = () => fetchState(sessionID, dir, true)
        const inFlightPoll = fetchStatePromises.get(sessionID)
        const after: Promise<void> = inFlightPoll ? inFlightPoll.then(run, run) : run()
        try {
          await after
        } catch {}
        if (disposed) return
        if (getState(sessionID)?.starting) {
          scheduleStartingPoll(sessionID, dir)
        }
      })
    }, delay)
    startingPollTimers.set(sessionID, timer)
  }

  function currentSessionTarget() {
    const cur = Sessions.Routed()
    if (!cur) return undefined
    return { sessionID: cur.id, directory: cur.directory }
  }

  function activeMode(sessionID: string): AcpMode {
    return getState(sessionID)?.mode ?? "auto"
  }

  function codeModeEnabled(sessionID: string): boolean {
    return getState(sessionID)?.codeModeEnabled ?? true
  }

  function cooldownSeconds(sessionID: string, now: number): number {
    const until = getState(sessionID)?.cooldownUntil
    if (!until) return 0
    const rem = until - now
    return rem > 0 ? Math.ceil(rem / 1000) : 0
  }

  function dotState(
    sessionID: string,
    now: number,
  ): "busy" | "cooldown" | "error" | "connected" | "idle" {
    const st = getState(sessionID)
    if (st?.busy || st?.starting) return "busy"
    if (cooldownSeconds(sessionID, now) > 0) return "cooldown"
    if (st?.lastError) return "error"
    if (st?.connected) return "connected"
    return "idle"
  }

  function statusText(sessionID: string, now: number): string {
    const st = getState(sessionID)
    if (st?.busy) return "Running"
    if (st?.starting) return "Starting..."
    const secs = cooldownSeconds(sessionID, now)
    if (secs > 0) return `Cooldown · ${secs}s`
    if (st?.lastError) return "Error"
    if (st?.connected) return "Connected"
    return "Standby"
  }

  function bridgeBadgeText(sessionID: string): string {
    const st = getState(sessionID)
    if (!st) return "Code Mode"
    if (st.codeModeEnabled) {
      return st.relayedToolCount > 0 ? `Code Mode (${st.relayedToolCount})` : "Code Mode"
    }
    return "Pure ACP"
  }

  function ensureMenuTicker(sessionID: string) {
    if (disposed || menuTicker.has(sessionID)) return
    const id = setInterval(() => {
      if (disposed) {
        clearMenuTicker(sessionID)
        return
      }
      const stale = Date.now() - lastMenuRenderAt > MENU_FRESH_MS
      const until = getState(sessionID)?.cooldownUntil ?? 0
      if (stale || until <= Date.now()) {
        clearMenuTicker(sessionID)
        if (!stale) {
          bump()
          pill.Refresh()
        }
        return
      }
      menuNow.set(sessionID, Date.now())
      bump()
    }, 1000)
    menuTicker.set(sessionID, id)
  }

  function noteMenuRender(sessionID: string, directory: string) {
    const now = Date.now()
    const key = sessionID + "\n" + directory
    const fresh = key !== lastMenuKey || now - lastMenuRenderAt > MENU_FRESH_MS
    lastMenuKey = key
    lastMenuRenderAt = now
    lastDirectory.set(sessionID, directory)

    if (fresh) {
      actionError.delete(sessionID)
      modeSaving.delete(sessionID)
      codeModeSaving.delete(sessionID)
      resetting.delete(sessionID)
      reloading.delete(sessionID)
      menuNow.set(sessionID, now)
      clearMenuTicker()
      task.defer(() => {
        if (disposed) return
        startFetch(sessionID, directory, true)
        startUsageFetch(directory, false)
      })
    }

    const until = getState(sessionID)?.cooldownUntil ?? 0
    if (until > Date.now()) {
      menuNow.set(sessionID, Date.now())
      ensureMenuTicker(sessionID)
    } else {
      clearMenuTicker(sessionID)
    }
  }

  async function selectMode(sessionID: string, directory: string, mode: AcpMode) {
    if (disposed) return
    if (modeSaving.get(sessionID) || activeMode(sessionID) === mode) return
    actionError.set(sessionID, null)
    modeSaving.set(sessionID, mode)
    bump()
    const gen = nextGen(sessionID)
    try {
      const next = await rpcState("setMode", { sessionID, mode }, directory)
      if (disposed) return
      updateSessionState(sessionID, next, gen)
    } catch (err) {
      if (disposed) return
      actionError.set(sessionID, fmtErr(err))
      bump()
    } finally {
      if (!disposed) {
        modeSaving.set(sessionID, null)
        bump()
      }
    }
  }

  async function selectCodeMode(sessionID: string, directory: string, nextCodeMode: boolean) {
    if (disposed) return
    if (codeModeSaving.get(sessionID) || codeModeEnabled(sessionID) === nextCodeMode) return
    actionError.set(sessionID, null)
    codeModeSaving.set(sessionID, true)
    bump()
    const gen = nextGen(sessionID)
    try {
      const next = await rpcState(
        "setCodeMode",
        { sessionID, codeModeEnabled: nextCodeMode },
        directory,
      )
      if (disposed) return
      updateSessionState(sessionID, next, gen)
      Toast.Success(
        "ACP bridge updated",
        nextCodeMode
          ? "Code Mode attached ('oc' MCP relay; context preserved via plain-text handoff)"
          : "Pure ACP active (zero bridged MCPs; context preserved via plain-text handoff)",
      )
    } catch (err) {
      if (disposed) return
      actionError.set(sessionID, fmtErr(err))
      bump()
    } finally {
      if (!disposed) {
        codeModeSaving.set(sessionID, false)
        bump()
      }
    }
  }

  async function handleResetSession(sessionID: string, directory: string) {
    if (disposed || resetting.get(sessionID)) return
    actionError.set(sessionID, null)
    resetting.set(sessionID, true)
    bump()
    const gen = nextGen(sessionID)
    try {
      const next = await rpcState("resetSession", { sessionID }, directory)
      if (disposed) return
      warmedSessions.delete(sessionID)
      updateSessionState(sessionID, next, gen)
      Toast.Success("ACP session reset", "Disposed active agy acp process for this session")
    } catch (err) {
      if (disposed) return
      actionError.set(sessionID, fmtErr(err))
      bump()
    } finally {
      if (!disposed) {
        resetting.set(sessionID, false)
        bump()
      }
    }
  }

  async function handleReloadModels(sessionID: string, directory: string) {
    if (disposed || reloading.get(sessionID)) return
    actionError.set(sessionID, null)
    reloading.set(sessionID, true)
    bump()
    try {
      const res = await rpcReload(directory)
      if (disposed) return
      startFetch(sessionID, directory, true)
      Toast.Success("Antigravity models refreshed", `${res.modelCount} models available`)
    } catch (err) {
      if (disposed) return
      actionError.set(sessionID, fmtErr(err))
      bump()
    } finally {
      if (!disposed) {
        reloading.set(sessionID, false)
        bump()
      }
    }
  }

  async function handleRunDoctor(sessionID: string, directory: string) {
    if (disposed || doctorInFlight) return
    actionError.set(sessionID, null)
    doctorInFlight = true
    bump()
    try {
      const report = await rpcDiagnostics(sessionID, directory)
      if (disposed) return
      lastDiagnostics = report
      const failing = report.checks.find((c) => c.status === "fail")
      if (failing) {
        Toast.Error(
          `Antigravity ACP: ${failing.label} failed`,
          failing.hint ? `${failing.detail} (${failing.hint})` : failing.detail,
        )
      }
    } catch (err) {
      if (disposed) return
      actionError.set(sessionID, fmtErr(err))
    } finally {
      doctorInFlight = false
      if (!disposed) bump()
    }
  }

  function renderQuotaSection(directory: string, now: number): UiNode {
    const usage = cachedUsage
    const flatRows: Array<{
      readonly key: string
      readonly label: string
      readonly percent: number
      readonly resetHint: string
    }> = []

    if (usage?.ok) {
      for (const group of usage.groups) {
        const gLabel = shortGroupLabel(group.name)
        for (const bucket of group.buckets) {
          const wLabel = shortWindowLabel(bucket)
          const pct = Math.max(0, Math.min(100, Math.round(bucket.remainingPercent)))
          flatRows.push({
            key: `${group.name}:${bucket.id}`,
            label: `${gLabel} · ${wLabel}`,
            percent: pct,
            resetHint: formatResetCountdown(bucket.resetTime, now),
          })
        }
      }
    }

    const headerRight: UiNode = usageInFlight
      ? ui.loader({ key: "quota-loader", size: 12 })
      : ui.iconButton({
          key: "quota-refresh",
          icon: "refresh",
          size: "small",
          variant: "ghost",
          label: "Refresh Antigravity quota",
          help: "Refresh quota",
          onPress: () => {
            startUsageFetch(directory, true)
          },
        })

    const bodyNodes: UiNode[] = []
    if (flatRows.length > 0) {
      bodyNodes.push(
        ui.col(
          {
            key: "quota-card",
            gap: 7,
            pad: 8,
            radius: 7,
            fill: "bg-base",
            border: "border-weak",
          },
          flatRows.map((row) =>
            ui.col({ key: "q-" + row.key, gap: 3 }, [
              ui.row({ key: "qh-" + row.key, align: "center", justify: "between", gap: 6 }, [
                ui.text(row.label, {
                  key: "ql-" + row.key,
                  size: 11,
                  weight: 500,
                  color: "text-base",
                  truncate: true,
                  grow: 1,
                }),
                ui.text(row.resetHint ? `${row.resetHint} · ${row.percent}%` : `${row.percent}%`, {
                  key: "qv-" + row.key,
                  size: 11,
                  color: row.percent <= 15 ? "status-danger" : "text-muted",
                  tabular: true,
                }),
              ]),
              ui.progressBar({
                key: "qp-" + row.key,
                value: row.percent,
                max: 100,
                height: 4,
                tone: quotaTone(row.percent),
              }),
            ]),
          ),
        ),
      )
    } else if (usageInFlight && !usage) {
      bodyNodes.push(
        ui.shimmer("Loading quota...", {
          key: "quota-loading",
          size: 11,
          color: "text-muted",
        }),
      )
    } else if (usage && !usage.ok) {
      bodyNodes.push(
        ui.text(usage.error || "Quota unavailable", {
          key: "quota-err",
          size: 11,
          color: "text-muted",
          maxLines: 2,
          wrap: true,
        }),
      )
    } else {
      bodyNodes.push(
        ui.text("No quota buckets reported", {
          key: "quota-empty",
          size: 11,
          color: "text-muted",
        }),
      )
    }

    return ui.col({ key: "quota-sec", gap: 5 }, [
      ui.row({ key: "quota-head", align: "center", justify: "between", gap: 8 }, [
        ui.text("Quota", {
          key: "quota-title",
          size: 11,
          weight: 530,
          color: "text-faint",
          selectable: false,
        }),
        headerRight,
      ]),
      ...bodyNodes,
    ])
  }

  function renderMenuBody(sessionID: string, directory: string): UiNode {
    const now = menuNow.get(sessionID) ?? Date.now()
    const st = getState(sessionID)
    const mode = activeMode(sessionID)
    const codeMode = codeModeEnabled(sessionID)
    const savingMode = modeSaving.get(sessionID) ?? null
    const savingCode = codeModeSaving.get(sessionID) === true
    const busyReset = resetting.get(sessionID) === true
    const busyReload = reloading.get(sessionID) === true
    const err = actionError.get(sessionID) ?? null
    const secs = cooldownSeconds(sessionID, now)
    const dot = dotState(sessionID, now)
    const status = statusText(sessionID, now)
    const badge = bridgeBadgeText(sessionID)

    const rpcErr = lastRpcError.get(sessionID) ?? null
    const alert = err
      ? { tone: "danger" as const, text: err, icon: "circle-exclamation" as const }
      : secs > 0
        ? {
            tone: "warning" as const,
            icon: "warning" as const,
            text: `Cooldown active (${secs}s)${st?.lastError ? `: ${st.lastError}` : ""}`,
          }
        : st?.lastError
          ? { tone: "danger" as const, text: st.lastError, icon: "circle-exclamation" as const }
          : rpcErr
            ? { tone: "danger" as const, text: rpcErr, icon: "circle-exclamation" as const }
            : null

    const dotColor =
      dot === "connected"
        ? "status-success"
        : dot === "busy"
          ? "status-info"
          : dot === "cooldown"
            ? "status-warning"
            : dot === "error"
              ? "status-danger"
              : "text-faint"

    const alertFill = alert?.tone === "warning" ? "status-warning-bg" : "status-danger-bg"
    const alertBorder = alert?.tone === "warning" ? "status-warning" : "status-danger"
    const alertText = alert?.tone === "warning" ? "status-warning" : "status-danger"

    const modeMeta = MODE_OPTIONS.find((m) => m.id === mode) ?? MODE_OPTIONS[0]

    const purePressed = !codeMode
    const codePressed = codeMode
    const pureLoading = savingCode && codeMode
    const codeLoading = savingCode && !codeMode

    const children: UiNode[] = []

    children.push(
      ui.row(
        {
          key: "status",
          gap: 8,
          align: "center",
          justify: "between",
          pad: 8,
          radius: 7,
          fill: "bg-base",
          border: "border-weak",
        },
        [
          ui.row({ key: "status-main", gap: 7, align: "center", grow: 1, minW: 0 }, [
            ui.box({ key: "dot", w: 7, h: 7, radius: 999, fill: dotColor, shrink: false }),
            ui.text(status, {
              key: "status-text",
              size: 12,
              weight: 530,
              color: "text-base",
              truncate: true,
              grow: 1,
            }),
          ]),
          ui.row({ key: "chips", gap: 4, align: "center", shrink: false }, [
            ui.badge({ key: "bridge-badge", text: badge, variant: "neutral" }),
          ]),
        ],
      ),
    )

    if (alert) {
      children.push(
        ui.row(
          {
            key: "alert",
            gap: 7,
            align: "start",
            pad: 8,
            radius: 7,
            fill: alertFill,
            border: alertBorder,
            role: "alert",
            label: alert.text,
          },
          [
            ui.icon(alert.icon, { key: "alert-icon", size: 14, color: alertText, mt: 1 }),
            ui.text(alert.text, {
              key: "alert-text",
              size: 12,
              color: alertText,
              lineHeight: 16,
              maxLines: 3,
              grow: 1,
              wrap: true,
            }),
          ],
        ),
      )
    }

    children.push(
      ui.col({ key: "mode-sec", gap: 6 }, [
        ui.row({ key: "mode-head", align: "center", justify: "between", gap: 8 }, [
          ui.text("Approval mode", {
            key: "mode-title",
            size: 11,
            weight: 530,
            color: "text-faint",
            selectable: false,
          }),
        ]),
        ui.box(
          { key: "mode-grid", cols: 2, gap: 5 },
          MODE_OPTIONS.map((opt) => {
            const selected = mode === opt.id
            const saving = savingMode === opt.id
            return ui.button({
              key: "mode-" + opt.id,
              text: opt.label,
              icon: !saving && selected ? "check-small" : undefined,
              loading: saving,
              disabled: savingMode !== null,
              pressed: selected,
              variant: selected ? "neutral" : "ghost",
              size: "small",
              onPress: () => {
                task.spawn(async () => {
                  await selectMode(sessionID, directory, opt.id)
                })
              },
            })
          }),
        ),
        ui.text(modeMeta.detail, {
          key: "mode-hint",
          size: 11,
          color: "text-muted",
          lineHeight: 15,
          wrap: true,
        }),
      ]),
    )

    children.push(
      ui.col({ key: "bridge-sec", gap: 6 }, [
        ui.row({ key: "bridge-head", align: "center", justify: "between", gap: 8 }, [
          ui.text("Tool bridge", {
            key: "bridge-title",
            size: 11,
            weight: 530,
            color: "text-faint",
            selectable: false,
          }),
          ui.text(badge, { key: "bridge-badge-text", size: 11, color: "text-muted" }),
        ]),
        ui.box({ key: "bridge-grid", cols: 2, gap: 5 }, [
          ui.button({
            key: "bridge-pure",
            text: "Pure ACP",
            loading: pureLoading,
            disabled: savingCode,
            pressed: purePressed,
            variant: purePressed ? "neutral" : "ghost",
            size: "small",
            onPress: () => {
              task.spawn(async () => {
                await selectCodeMode(sessionID, directory, false)
              })
            },
          }),
          ui.button({
            key: "bridge-code",
            text: "+ Code Mode",
            loading: codeLoading,
            disabled: savingCode,
            pressed: codePressed,
            variant: codePressed ? "neutral" : "ghost",
            size: "small",
            onPress: () => {
              task.spawn(async () => {
                await selectCodeMode(sessionID, directory, true)
              })
            },
          }),
        ]),
        ui.text(
          codeMode
            ? "Attaches single 'oc' Code Mode MCP server (zero prompt injection)."
            : "100% native agy acp with zero bridged MCP servers.",
          { key: "bridge-hint", size: 11, color: "text-muted", lineHeight: 15, wrap: true },
        ),
      ]),
    )

    children.push(renderQuotaSection(directory, now))

    if (lastDiagnostics) {
      const diagTone =
        lastDiagnostics.overall === "healthy"
          ? "status-success"
          : lastDiagnostics.overall === "degraded"
            ? "status-warning"
            : "status-danger"
      const diagLabel =
        lastDiagnostics.overall === "healthy"
          ? "Healthy"
          : lastDiagnostics.overall === "degraded"
            ? "Degraded"
            : "Error"
      const poolText =
        typeof lastDiagnostics.pool?.activeProcesses === "number"
          ? `${lastDiagnostics.pool.activeProcesses} proc`
          : ""
      const summary = [
        diagLabel,
        lastDiagnostics.binary.version ? `agy v${lastDiagnostics.binary.version}` : "agy",
        `${lastDiagnostics.catalog.modelCount} models`,
        poolText,
      ]
        .filter(Boolean)
        .join(" · ")
      const diagAlert =
        lastDiagnostics.checks.find((c) => c.status === "fail") ??
        lastDiagnostics.checks.find((c) => c.status === "warn")
      const diagRows: UiNode[] = [
        ui.row({ key: "doctor-head", gap: 7, align: "center" }, [
          ui.box({ key: "doc-dot", w: 6, h: 6, radius: 999, fill: diagTone, shrink: false }),
          ui.text(`Diagnostics: ${summary}`, {
            key: "doc-text",
            size: 11,
            color: "text-muted",
            truncate: true,
            grow: 1,
          }),
        ]),
      ]
      if (diagAlert) {
        const hintSuffix = diagAlert.hint ? ` (${diagAlert.hint})` : ""
        diagRows.push(
          ui.text(`${diagAlert.label}: ${diagAlert.detail}${hintSuffix}`, {
            key: "doc-alert",
            size: 11,
            color: diagAlert.status === "fail" ? "status-danger" : "status-warning",
            lineHeight: 15,
            maxLines: 3,
            wrap: true,
          }),
        )
      }
      children.push(
        ui.col(
          {
            key: "doctor-summary",
            gap: 4,
            pad: 7,
            radius: 7,
            fill: "bg-base",
            border: "border-weak",
          },
          diagRows,
        ),
      )
    }

    children.push(
      ui.col({ key: "actions", gap: 6, pt: 2 }, [
        ui.divider({ key: "actions-divider" }),
        ui.box({ key: "actions-grid", cols: 3, gap: 5 }, [
          ui.button({
            key: "reset-session",
            text: "Reset",
            icon: "reset",
            loading: busyReset,
            disabled: busyReset,
            variant: "ghost",
            size: "small",
            w: "full",
            onPress: () => {
              task.spawn(async () => {
                await handleResetSession(sessionID, directory)
              })
            },
          }),
          ui.button({
            key: "reload-models",
            text: `Models (${st?.modelCount ?? 8})`,
            icon: "refresh",
            loading: busyReload,
            disabled: busyReload,
            variant: "neutral",
            size: "small",
            w: "full",
            onPress: () => {
              task.spawn(async () => {
                await handleReloadModels(sessionID, directory)
              })
            },
          }),
          ui.button({
            key: "run-doctor",
            text: "Doctor",
            loading: doctorInFlight,
            disabled: doctorInFlight,
            variant: "ghost",
            size: "small",
            w: "full",
            onPress: () => {
              task.spawn(async () => {
                await handleRunDoctor(sessionID, directory)
              })
            },
          }),
        ]),
      ]),
    )

    return ui.col({ key: "agy-pop", gap: 10, px: 4, py: 4, minW: 288, maxW: 360 }, children)
  }

  function ensureSession(sessionID: string, directory?: string) {
    if (!sessionID || disposed) return
    if (directory) lastDirectory.set(sessionID, directory)
    const activeModelID = selectedAcpModelId()
    const modelSwitched =
      Boolean(activeModelID) &&
      loaded.has(sessionID) &&
      lastComposerModelId.get(sessionID) !== activeModelID
    if (modelSwitched) {
      startFetch(sessionID, directory, true)
    } else {
      scheduleInitialFetch(sessionID, directory)
    }
    warmAcpSession(sessionID, directory)
  }

  function attachSession(session: { id?: string; directory?: string } | null | undefined) {
    const id = session && typeof session.id === "string" ? session.id : ""
    if (!id) return
    const dir = typeof session?.directory === "string" ? session.directory : undefined
    if (dir) lastDirectory.set(id, dir)
    if (Composer.Model()?.providerId === ACP_PROVIDER_ID) {
      ensureSession(id, dir)
    }
  }

  function warmDraftSpare(directory?: string) {
    if (disposed) return
    const key = directory || ""
    if (warmedDraftDirs.has(key)) return
    warmedDraftDirs.add(key)
    task.spawn(async () => {
      try {
        if (disposed) return
        await rpcState("warmSession", { sessionID: "" }, directory)
      } catch {
        warmedDraftDirs.delete(key)
      }
    })
  }

  function ensureForComposer() {
    if (disposed) return
    if (Composer.Model()?.providerId !== ACP_PROVIDER_ID) return
    const routed = Sessions.Routed()
    const dir = Composer.Directory() || routed?.directory
    if (!routed) {
      warmDraftSpare(dir)
      return
    }
    ensureSession(routed.id, dir)
  }

  pill = ctx.AddComposerPill({
    id: "controls",
    order: -10,
    show(props) {
      const model = Composer.Model()
      if (model?.providerId !== ACP_PROVIDER_ID) return null

      const sessionID = props.sessionId
      const directory = props.directory
      if (!sessionID) return null

      lastDirectory.set(sessionID, directory)
      const currentModelId = model.modelId
      const modelChanged =
        Boolean(currentModelId) &&
        loaded.has(sessionID) &&
        lastComposerModelId.get(sessionID) !== currentModelId
      if ((!loaded.has(sessionID) || modelChanged) && !inFlight.has(sessionID)) {
        const lastFail = failedAt.get(sessionID)
        if (modelChanged || lastFail === undefined || Date.now() - lastFail >= ERROR_BACKOFF_MS) {
          task.defer(() => {
            if (!disposed) {
              if (modelChanged) startFetch(sessionID, directory, true)
              else ensureSession(sessionID, directory)
            }
          })
        }
      }

      const st = getState(sessionID)
      const mode = st?.mode ?? "auto"
      const cooldownActive = Boolean(st?.cooldownUntil && st.cooldownUntil > Date.now())

      if (st?.starting) {
        scheduleStartingPoll(sessionID, directory)
      }

      let label = `ACP · ${MODE_LABELS[mode]}`
      let tone: PillTone | undefined
      if (st?.busy) {
        label = `ACP · ${MODE_LABELS[mode]} · Running`
        tone = "success"
      } else if (st?.starting) {
        label = `ACP · ${MODE_LABELS[mode]} · Starting...`
      } else if (cooldownActive) {
        label = "ACP · Cooldown"
        tone = "warning"
      } else if (st?.lastError) {
        label = `ACP · ${MODE_LABELS[mode]} · Error`
        tone = "danger"
      } else if (st?.connected) {
        label = `ACP · ${MODE_LABELS[mode]} · Connected`
        tone = "success"
      }

      const rpcErr = lastRpcError.get(sessionID)
      return {
        icon: "brain",
        label,
        title: rpcErr ? `Antigravity ACP (${rpcErr})` : "Antigravity ACP",
        tone,
      }
    },
    renderMenu(view, props) {
      const sessionID = props.sessionId
      const directory = props.directory
      if (!sessionID) return null
      noteMenuRender(sessionID, directory)
      const ver = String(redraw.Version()) + ":" + String(rev)
      return view.Memo("agy-menu-" + sessionID, ver, () => renderMenuBody(sessionID, directory))
    },
  })

  ctx.AddCommand({
    id: "reset",
    title: "Antigravity ACP: Reset Session",
    section: "session",
    requiresSession: true,
    async run() {
      const target = currentSessionTarget()
      if (!target) return
      const gen = nextGen(target.sessionID)
      try {
        const next = await rpcState("resetSession", { sessionID: target.sessionID }, target.directory)
        if (disposed) return
        warmedSessions.delete(target.sessionID)
        updateSessionState(target.sessionID, next, gen)
        Toast.Success("ACP session reset", "Disposed active agy acp process for this session")
      } catch (err) {
        if (disposed) return
        Toast.Error("ACP reset failed", fmtErr(err))
      }
    },
  })

  ctx.AddCommand({
    id: "reload",
    title: "Antigravity ACP: Reload Models",
    section: "model",
    async run() {
      const target = currentSessionTarget()
      try {
        const res = await rpcReload(target?.directory)
        if (target && !disposed) startFetch(target.sessionID, target.directory, true)
        Toast.Success("Antigravity models refreshed", `${res.modelCount} models available`)
      } catch (err) {
        if (disposed) return
        Toast.Error("Antigravity models reload failed", fmtErr(err))
      }
    },
  })

  ctx.AddCommand({
    id: "usage",
    title: "Antigravity ACP: Refresh Quota",
    section: "model",
    async run() {
      const target = currentSessionTarget()
      try {
        const usage = await rpcUsage(true, target?.directory)
        if (disposed) return
        cachedUsage = usage
        usageFetchedAt = Date.now()
        bump()
        if (!usage.ok) {
          Toast.Error("Antigravity quota check failed", usage.error || "Quota unavailable")
          return
        }
        const summary = usage.groups
          .flatMap((g) =>
            g.buckets.map(
              (b) => `${shortGroupLabel(g.name)} ${shortWindowLabel(b)}: ${Math.round(b.remainingPercent)}%`,
            ),
          )
          .join(" · ")
        Toast.Success("Antigravity quota", summary || "No quota buckets reported")
      } catch (err) {
        if (disposed) return
        Toast.Error("Antigravity quota check failed", fmtErr(err))
      }
    },
  })

  ctx.AddCommand({
    id: "doctor",
    title: "Antigravity ACP: Run Health Diagnostics",
    section: "model",
    async run() {
      const target = currentSessionTarget()
      try {
        const report = await rpcDiagnostics(target?.sessionID, target?.directory)
        if (disposed) return
        lastDiagnostics = report
        bump()
        const failing = report.checks.find((c) => c.status === "fail")
        if (failing) {
          Toast.Error(
            `Antigravity ACP: ${failing.label} failed`,
            failing.hint ? `${failing.detail} — ${failing.hint}` : failing.detail,
          )
          return
        }
        const warning = report.checks.find((c) => c.status === "warn")
        const summary = [
          report.binary.version ? `agy v${report.binary.version}` : "agy OK",
          `${report.catalog.modelCount} models (${report.catalog.variantCount} targets)`,
          warning ? `${warning.label}: ${warning.detail}` : "All checks passed",
        ].join(" · ")
        Toast.Success(
          report.overall === "degraded" ? "Antigravity ACP (Degraded)" : "Antigravity ACP Healthy",
          summary,
        )
      } catch (err) {
        if (disposed) return
        Toast.Error("Antigravity diagnostics failed", fmtErr(err))
      }
    },
  })

  Sessions.RoutedChanged.Connect((session) => {
    attachSession(session)
  })
  Composer.PickerChanged.Connect(() => {
    ensureForComposer()
  })
  Server.Connected.Connect((up: boolean) => {
    if (up) {
      // Server reconnected (e.g. daemon restart): drop cached session/warm flags
      // so the pill immediately fetches fresh server-side state instead of staying
      // stuck on stale pre-restart status or errors.
      loaded.clear()
      failedAt.clear()
      warmedSessions.clear()
      warmedDraftDirs.clear()
      lastRpcError.clear()
      ensureForComposer()
      const routed = Sessions.Routed()
      if (routed && Composer.Model()?.providerId === ACP_PROVIDER_ID) {
        const dir = Composer.Directory() || routed.directory
        startFetch(routed.id, dir, true)
      }
    }
  })
  attachSession(Sessions.Routed())

  ctx.Disposing.Connect(() => {
    disposed = true
    clearMenuTicker()
    for (const t of startingPollTimers.values()) clearTimeout(t)
    startingPollTimers.clear()
    startingPollAttempts.clear()
    states.clear()
    loaded.clear()
    inFlight.clear()
    failedAt.clear()
    warmedSessions.clear()
    warmedDraftDirs.clear()
    requestGen.clear()
    appliedGen.clear()
    fetchStatePromises.clear()
    lastDirectory.clear()
    lastRpcError.clear()
    lastComposerModelId.clear()
    modeSaving.clear()
    codeModeSaving.clear()
    resetting.clear()
    reloading.clear()
    actionError.clear()
    menuNow.clear()
    cachedUsage = null
    usageFetchedAt = 0
    usageInFlight = false
    lastDiagnostics = null
    doctorInFlight = false
    lastMenuKey = ""
    lastMenuRenderAt = 0
  })
})
