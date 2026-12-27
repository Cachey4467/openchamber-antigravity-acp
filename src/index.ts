import { Plugin } from "@opencode/plugin/effect"
import { Effect, Stream } from "effect"
import type { AcpDiscoveredModel } from "./acp-client.js"
import {
  ACP_COMMAND_NOTICE_PREFIX,
  ACP_PROVIDER_ID,
  extractSafeAcpResources,
  sanitizeForAcpModel,
  sanitizeForNonAcpModel,
  type RawInstructionEntry,
} from "./history-sanitizer.js"
import {
  AcpRpc,
  type AcpDiagnosticsReport,
  type AcpQuotaUsage,
  type AcpSessionState,
} from "./rpc.js"
import {
  SessionBridgeManager,
  parseDefaultAcpMode,
  parseDefaultCodeMode,
} from "./session-bridge.js"
import { noteAutoDerivedTitle, unwrapPromptTitleMessage } from "./title-translator.js"

function buildModelEntries(
  models: readonly AcpDiscoveredModel[],
  bridgeGeneration: string,
  resolveContextLimit: (modelId: string) => number,
): any[] {
  return models.map((m) => ({
    id: m.id,
    modelID: m.id,
    providerID: ACP_PROVIDER_ID,
    type: "chat",
    family: m.family ?? m.id,
    name: m.name,
    package: "aisdk:antigravity-acp",
    // Per-bridge-generation marker. OpenCode caches LanguageModelV3 objects
    // keyed by {providerID, id, modelID, package, settings, headers, body,
    // limit} and never evicts on plugin reload, so a reloaded plugin would
    // otherwise keep resolving to the disposed bridge's stale LM. Bumping this
    // inert settings field forces a cache miss so turns resolve to the live
    // bridge. Ignored semantically (our sdk/language hooks override everything).
    settings: { antigravityBridgeGeneration: bridgeGeneration },
    capabilities: {
      tools: true,
      input: ["text", "image", "audio"],
      output: ["text"],
    },
    variants: m.variants.map((v) => ({ id: v.id })),
    time: { released: 0 },
    cost: [],
    status: "active",
    enabled: true,
    limit: {
      context: resolveContextLimit(m.id),
      output: 65536,
    },
  }))
}

const PRIVATE_REVIEW_TOOLS = new Set(["review_read", "review_submit"])
const PERMISSION_GATED_OPENCHAMBER_TOOLS = ["openchamber_workflow_answer", "openchamber_report"] as const

export function filterGatedOpenChamberTools(
  tools: Record<string, any> | undefined,
  opts: {
    readonly agent?: string
    readonly permissions?: readonly any[]
    readonly isSubagent?: boolean
  },
): Record<string, any> {
  if (!tools || typeof tools !== "object") return {}
  const reviewing = opts.agent === "openchamber-private-review"
  const perms = Array.isArray(opts.permissions) ? opts.permissions : []
  const isSubagent = Boolean(opts.isSubagent)

  let filtered: Record<string, any> | undefined
  const ensureCopy = () => {
    if (!filtered) filtered = { ...tools }
    return filtered
  }

  for (const name of Object.keys(tools)) {
    const isPrivateTool = PRIVATE_REVIEW_TOOLS.has(name)
    if (reviewing !== isPrivateTool) {
      delete ensureCopy()[name]
      continue
    }
    if ((PERMISSION_GATED_OPENCHAMBER_TOOLS as readonly string[]).includes(name)) {
      const allowed = perms.some((r: any) => r?.action === name && r?.effect === "allow")
      if (!allowed || (isSubagent && name === "openchamber_report")) {
        delete ensureCopy()[name]
      }
    }
  }
  return filtered ?? tools
}

function summarizeTitleFromMessages(messages: readonly any[]): string | undefined {
  for (const msg of messages) {
    if (msg?.role !== "user" || !Array.isArray(msg.content)) continue
    const raw = msg.content
      .filter((p: any) => p?.type === "text" && typeof p.text === "string")
      .map((p: any) => p.text)
      .join(" ")
    const text = unwrapPromptTitleMessage(raw).replace(/\s+/g, " ").trim()
    if (!text) continue
    return text.length > 60 ? `${text.slice(0, 57)}...` : text
  }
  return undefined
}

export function formatAcpStatusNotice(
  state: AcpSessionState,
  activePoolCooldowns?: ReadonlyArray<{
    readonly bucket: string
    readonly remainingSeconds: number
  }>,
): string {
  const conn = state.busy
    ? "Busy"
    : state.starting
      ? "Starting"
      : state.connected
        ? "Connected"
        : "Standby"
  const modeLabel = state.mode === "default" ? "ask (default)" : state.mode
  const bridgeLabel = state.codeModeEnabled
    ? `+ Code Mode (${state.relayedToolCount} relayed tools)`
    : "Pure ACP (0 relayed tools)"
  const poolCooldownText =
    activePoolCooldowns && activePoolCooldowns.length > 0
      ? activePoolCooldowns.map((c) => `${c.bucket} (${c.remainingSeconds}s)`).join(", ")
      : ""
  const cooldown =
    state.cooldownUntil && state.cooldownUntil > Date.now()
      ? `${Math.ceil((state.cooldownUntil - Date.now()) / 1000)}s remaining${poolCooldownText ? ` [${poolCooldownText}]` : ""}`
      : poolCooldownText || "none"
  const lines = [
    `${ACP_COMMAND_NOTICE_PREFIX} Session Status`,
    `- State: **${conn}**${state.acpSessionId ? ` (\`${state.acpSessionId}\`)` : ""}`,
    `- Approval mode: **${modeLabel}**`,
    `- Tool bridge: **${bridgeLabel}**`,
    `- Models discovered: **${state.modelCount}**`,
    `- Cooldown: **${cooldown}**`,
  ]
  if (state.lastError) {
    lines.push(`- Last error: \`${state.lastError}\``)
  }
  return lines.join("\n")
}

function escapeMarkdownTableCell(raw: string): string {
  return raw.replace(/[\r\n]+/g, " ").replace(/\|/g, "\\|").trim()
}

export function formatAcpUsageNotice(usage: AcpQuotaUsage): string {
  if (!usage.ok || usage.groups.length === 0) {
    return `${ACP_COMMAND_NOTICE_PREFIX} Quota lookup failed: ${usage.error ?? "no quota data returned"}`
  }
  const rows: string[] = [
    `${ACP_COMMAND_NOTICE_PREFIX} Account Quota`,
    "",
    "| Model Group | Window | Remaining | Resets (UTC) |",
    "| :--- | :--- | :---: | :--- |",
  ]
  for (const g of usage.groups) {
    for (const b of g.buckets) {
      const groupCell = escapeMarkdownTableCell(g.name)
      const bucketCell = escapeMarkdownTableCell(b.name)
      const resetCell = b.resetTime ? escapeMarkdownTableCell(b.resetTime) : "-"
      rows.push(`| ${groupCell} | ${bucketCell} | **${b.remainingPercent}%** | ${resetCell} |`)
    }
  }
  return rows.join("\n")
}

export function formatAcpDiagnosticsNotice(report: AcpDiagnosticsReport): string {
  const overallLabel =
    report.overall === "healthy"
      ? "HEALTHY"
      : report.overall === "degraded"
        ? "DEGRADED"
        : "ERROR"
  const lines: string[] = [
    `${ACP_COMMAND_NOTICE_PREFIX} Health Diagnostics (**${overallLabel}** · plugin \`v${report.pluginVersion}\` on \`${report.platform}\`)`,
  ]
  for (const c of report.checks) {
    const tag = c.status === "pass" ? "PASS" : c.status === "warn" ? "WARN" : "FAIL"
    lines.push(`- **[${tag}]** ${c.label}: ${c.detail}`)
    if (c.hint) {
      lines.push(`  - *Hint:* ${c.hint}`)
    }
  }
  return lines.join("\n")
}

function postZeroTokenCommandNotice(
  ctx: Plugin.Context,
  sessionID: string,
  text: string,
): Effect.Effect<void, never, never> {
  if (!sessionID || typeof (ctx.session as any)?.synthetic !== "function") {
    return Effect.void
  }
  return ((ctx.session as any).synthetic({
    sessionID,
    text,
    description: "Antigravity ACP",
    resume: false,
  }) as Effect.Effect<unknown, unknown, never>).pipe(
    Effect.asVoid,
    Effect.catchCause(() => Effect.void),
  )
}

export default Plugin.define({
  id: ACP_PROVIDER_ID,
  effect: (ctx) =>
    Effect.gen(function* () {
      const bridgeGeneration = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
      const bridge = new SessionBridgeManager(ctx, ctx.location.directory, undefined, {
        onCatalogChanged: () => {
          Effect.runFork(ctx.provider.reload().pipe(Effect.catch(() => Effect.void)))
        },
      })

      yield* Effect.addFinalizer(() => Effect.promise(() => bridge.disposeAll()))

      const cacheStatus = yield* Effect.promise(() => bridge.loadCachedModels())

      yield* ctx.provider.transform((editor) => {
        if (editor.get(ACP_PROVIDER_ID as any)) {
          editor.remove(ACP_PROVIDER_ID as any)
        }
        editor.add({
          info: {
            id: ACP_PROVIDER_ID as any,
            name: "Antigravity (ACP)",
            activation: "enabled",
            package: "aisdk:antigravity-acp",
          } as any,
          models: buildModelEntries(bridge.getModels(), bridgeGeneration, (id) =>
            bridge.getModelContextLimit(id),
          ) as any,
        })
      })

      // OpenCode 2.6+ runs built-in `opencode.provider.claude-context-caps` inside
      // `model.transform`, clamping every `family.startsWith("claude")` model to
      // 432,000 tokens (triggering premature compaction at 216k with 50% buffer).
      // Registering our `model.transform` after built-in plugins restores the true
      // Antigravity 1M (or dynamically reported `usage_update.size`) context window
      // on `antigravity-acp/*` models without altering `family`.
      if (typeof (ctx.model as any)?.transform === "function") {
        yield* (ctx.model as any).transform((editor: any) => {
          const list = typeof editor?.list === "function" ? editor.list(ACP_PROVIDER_ID) : []
          for (const item of list) {
            const id = String(item?.modelID ?? item?.id ?? "")
            if (!id) continue
            const targetContext = bridge.getModelContextLimit(id)
            const entry =
              (typeof editor?.get === "function" ? editor.get(ACP_PROVIDER_ID, item.id) : undefined) ??
              item
            if (entry && entry.limit?.context !== targetContext) {
              entry.limit = {
                ...entry.limit,
                context: targetContext,
              }
            }
          }
        })
      }

      // Both sdk and language AISDK hooks are required when using "aisdk:antigravity-acp"
      yield* ctx.aisdk.hook(
        "sdk",
        (input) =>
          Effect.sync(() => {
            input.sdk = {
              languageModel: (id: string) => bridge.createLanguageModel(id),
            }
          }),
        { providerID: ACP_PROVIDER_ID as any },
      )

      yield* ctx.aisdk.hook(
        "language",
        (input) =>
          Effect.sync(() => {
            const id = String(input.model.modelID ?? input.model.id)
            input.language = bridge.createLanguageModel(id)
          }),
        { providerID: ACP_PROVIDER_ID as any },
      )

      // Thin ACP: zero outer-harness prompt injection. Snapshot the live tool
      // catalog and allowlisted dynamic OpenChamber/OpenCode MCP resources for
      // the in-process `oc` relay, then always clear outer system instructions.
      // `input.tools` is preserved in Code Mode so relayed tool round-trips are
      // permitted, cleared (`{}`) in Pure ACP opt-out (schemas are never injected).
      yield* ctx.session.hook("context", (input) =>
        Effect.gen(function* () {
          if (input.model.providerID === ACP_PROVIDER_ID) {
            sanitizeForAcpModel(input.messages as any[])
            bridge.recordPromotedMessages(input.sessionID, input.messages as any[])

            // Query OpenCode's instruction-entry store directly so dynamic
            // `openchamber.*` resources survive even when earlier plugins (such
            // as `oh-my-opencode-slim`) collapse `input.system` and strip metadata.
            const rawDirectEntries: unknown =
              typeof (ctx.session as any)?.instructions?.entry?.list === "function"
                ? yield* ((ctx.session as any).instructions.entry.list({
                    sessionID: input.sessionID,
                  }) as Effect.Effect<unknown, unknown, never>).pipe(
                    Effect.catch(() => Effect.succeed([])),
                  )
                : []
            const entryList: readonly any[] = Array.isArray(rawDirectEntries)
              ? rawDirectEntries
              : Array.isArray((rawDirectEntries as any)?.data)
                ? (rawDirectEntries as any).data
                : []
            const directEntries: RawInstructionEntry[] = []
            for (const entry of entryList) {
              const key = typeof entry?.key === "string" ? entry.key : ""
              if (!key) continue
              const val = entry?.value
              const text =
                typeof val === "string"
                  ? val
                  : val !== undefined && val !== null
                    ? JSON.stringify(val, null, 2)
                    : ""
              if (text.trim()) {
                directEntries.push({ key, text })
              }
            }

            // Mirror OpenChamber's tool gating (`openchamber_report`,
            // `openchamber_workflow_answer`, and `review_read`/`review_submit`)
            // so gated tools never leak when directory auto-discovery loads us
            // before OpenChamber.
            const needsSessionLookup =
              input.tools &&
              PERMISSION_GATED_OPENCHAMBER_TOOLS.some((name) => Object.hasOwn(input.tools, name))
            let perms: readonly any[] | undefined
            let isSubagent = false
            if (needsSessionLookup && typeof ctx.session?.get === "function") {
              const rawSess: any = yield* ctx.session
                .get({ sessionID: input.sessionID as any })
                .pipe(Effect.catch(() => Effect.succeed(undefined)))
              const sessInfo = rawSess?.data ?? rawSess
              perms = sessInfo?.permissions
              isSubagent = Boolean(sessInfo?.parentID)
            }
            const snapshotTools = filterGatedOpenChamberTools(input.tools, {
              agent: input.agent,
              permissions: perms,
              isSubagent,
            })

            const resources = extractSafeAcpResources(input.system as any[], directEntries)
            bridge.updateContextSnapshot(input.sessionID, {
              systemText: "",
              agent: input.agent,
              tools: snapshotTools,
              resources,
            })
            input.system = []
            // Only clear OpenCode's request tool allowlist in Pure ACP mode;
            // when + Code Mode is enabled, OpenCode needs `input.tools` intact
            // so relayed tool-call round-trips (e.g. `execute`) are permitted
            // (our `doStream` ignores `options.tools` and never injects schemas).
            if (!bridge.getState(input.sessionID).codeModeEnabled) {
              input.tools = {}
            }
          } else {
            sanitizeForNonAcpModel(input.messages as any[])
            if (bridge.hasSession(input.sessionID)) {
              void bridge.evictIdleProc(input.sessionID)
            }
          }
        }),
      )

      // Cross-model hygiene for compaction & auxiliary generate requests (e.g.
      // `/compact`, `/btw`, `/goal`) so non-ACP serializers never crash on
      // historical ACP `providerExecuted` tool parts.
      yield* ctx.session.hook("compaction", (input) =>
        Effect.sync(() => {
          if (input.model.providerID === ACP_PROVIDER_ID) {
            sanitizeForAcpModel(input.messages as any[])
          } else {
            sanitizeForNonAcpModel(input.messages as any[])
          }
        }),
      )

      yield* ctx.session.hook("generate", (input) =>
        Effect.sync(() => {
          if (input.model.providerID === ACP_PROVIDER_ID) {
            sanitizeForAcpModel(input.messages as any[])
          } else {
            sanitizeForNonAcpModel(input.messages as any[])
          }
        }),
      )

      // Never allow OpenCode outer retry loops on upstream Antigravity ACP turns:
      // `agy acp` manages internal execution and our bridge fails fast on attempt 1.
      // Allow a single retry ONLY for a pure local pre-prompt startup timeout
      // (`initialize` / `authenticate`), before any upstream LLM call occurred.
      yield* ctx.session.hook(
        "retry",
        (input) =>
          Effect.sync(() => {
            const msg = String((input.error as any)?.message ?? "")
            const isLocalStartupTimeout =
              input.attempt === 1 && /ACP request (initialize|authenticate) timed out/i.test(msg)
            input.decision = isLocalStartupTimeout ? { retry: true, delay: 1000 } : { retry: false }
          }),
        { providerID: ACP_PROVIDER_ID as any },
      )

      // Pass exact sessionID, request kind, and selected variant into LanguageModelV3.doStream via headers
      yield* ctx.session.hook(
        "model.request",
        (input) =>
          Effect.sync(() => {
            input.headers["x-opencode-session-id"] = input.sessionID
            input.headers["x-opencode-request-kind"] = input.kind
            input.headers["x-opencode-agent"] = input.agent
            input.headers["x-opencode-variant"] = input.model.variant ?? ""
          }),
        { providerID: ACP_PROVIDER_ID as any },
      )

      // Avoid burning an ACP session/turn just to auto-title new threads
      yield* ctx.session.hook(
        "title",
        (input) =>
          Effect.sync(() => {
            if (input.result) return
            const derived = summarizeTitleFromMessages(input.messages as any[])
            if (derived) {
              input.result = derived
              noteAutoDerivedTitle(derived, input.sessionID)
            }
          }),
        { providerID: ACP_PROVIDER_ID as any },
      )

      yield* ctx.rpc.register(AcpRpc, {
        getState: (input) => {
          const { sessionID, modelID } = input as { sessionID: string; modelID?: string }
          return Effect.sync(() => bridge.getState(sessionID, modelID))
        },
        setMode: (input) => {
          const { sessionID, mode } = input as {
            sessionID: string
            mode: "auto" | "accept-edits" | "default" | "plan"
          }
          return Effect.promise(() => bridge.setMode(sessionID, mode))
        },
        setCodeMode: (input) => {
          const { sessionID, codeModeEnabled } = input as {
            sessionID: string
            codeModeEnabled: boolean
          }
          return Effect.promise(() => bridge.setCodeMode(sessionID, codeModeEnabled))
        },
        resetSession: (input) => {
          const { sessionID } = input as { sessionID: string }
          return Effect.promise(() => bridge.resetSession(sessionID))
        },
        warmSession: (input) => {
          const { sessionID } = input as { sessionID?: string }
          return Effect.promise(() => bridge.warmSession(sessionID))
        },
        reloadModels: () =>
          Effect.gen(function* () {
            const { models } = yield* Effect.promise(() => bridge.refreshModels({ force: true }))
            yield* ctx.provider.reload()
            return { modelCount: models.length }
          }).pipe(Effect.orDie),
        getUsage: (input) => {
          const { force } = (input ?? {}) as { force?: boolean }
          return Effect.promise(() => bridge.getUsage({ force }))
        },
        getDiagnostics: (input) => {
          const { sessionID, forceUsage } = (input ?? {}) as {
            sessionID?: string
            forceUsage?: boolean
          }
          return Effect.promise(() => bridge.getDiagnostics({ sessionID, forceUsage }))
        },
      })

      if (typeof (ctx as any).command?.transform === "function") {
        yield* ctx.command.transform((editor) => {
          editor.add({
            name: "agy-status",
            description: "show Antigravity ACP connection, approval mode, tool bridge, and cooldown status",
            execute: (input) =>
              Effect.gen(function* () {
                const st = bridge.getState(input.sessionID)
                const activePools = bridge.getActiveCooldowns()
                yield* postZeroTokenCommandNotice(
                  ctx,
                  input.sessionID,
                  formatAcpStatusNotice(st, activePools),
                )
              }),
          })

          editor.add({
            name: "agy-mode",
            description: "switch Antigravity ACP approval mode [auto|accept-edits|ask|plan]",
            execute: (input) =>
              Effect.gen(function* () {
                const arg = String(input.prompt?.text ?? "").trim()
                const parsed = parseDefaultAcpMode(arg)
                if (!parsed) {
                  const cur = bridge.getState(input.sessionID)
                  yield* postZeroTokenCommandNotice(
                    ctx,
                    input.sessionID,
                    `${ACP_COMMAND_NOTICE_PREFIX} Current approval mode: **${cur.mode === "default" ? "ask" : cur.mode}**. Usage: \`/agy-mode auto\`, \`/agy-mode accept-edits\`, \`/agy-mode ask\`, or \`/agy-mode plan\`.`,
                  )
                  return
                }
                const next = yield* Effect.promise(() => bridge.setMode(input.sessionID, parsed))
                yield* postZeroTokenCommandNotice(
                  ctx,
                  input.sessionID,
                  `${ACP_COMMAND_NOTICE_PREFIX} Approval mode updated to **${next.mode === "default" ? "ask" : next.mode}**.`,
                )
              }),
          })

          editor.add({
            name: "agy-bridge",
            description: "toggle or set Antigravity ACP tool bridge [codemode|pure]",
            execute: (input) =>
              Effect.gen(function* () {
                const arg = String(input.prompt?.text ?? "").trim()
                const cur = bridge.getState(input.sessionID)
                const explicit = arg ? parseDefaultCodeMode(arg, arg) : !cur.codeModeEnabled
                if (explicit === undefined) {
                  yield* postZeroTokenCommandNotice(
                    ctx,
                    input.sessionID,
                    `${ACP_COMMAND_NOTICE_PREFIX} Current tool bridge: **${cur.codeModeEnabled ? "+ Code Mode" : "Pure ACP"}**. Usage: \`/agy-bridge codemode\` or \`/agy-bridge pure\` (omit argument to toggle).`,
                  )
                  return
                }
                const next = yield* Effect.promise(() => bridge.setCodeMode(input.sessionID, explicit))
                yield* postZeroTokenCommandNotice(
                  ctx,
                  input.sessionID,
                  `${ACP_COMMAND_NOTICE_PREFIX} Tool bridge switched to **${next.codeModeEnabled ? "+ Code Mode" : "Pure ACP"}** (conversation history preserved via plain-text handoff on next turn).`,
                )
              }),
          })

          editor.add({
            name: "agy-usage",
            description: "check live Antigravity subscription quota (5h and weekly remaining limits)",
            execute: (input) =>
              Effect.gen(function* () {
                const usage = yield* Effect.promise(() => bridge.getUsage({ force: true }))
                yield* postZeroTokenCommandNotice(ctx, input.sessionID, formatAcpUsageNotice(usage))
              }),
          })

          editor.add({
            name: "agy-reset",
            description: "reset the active Antigravity ACP process for this session",
            execute: (input) =>
              Effect.gen(function* () {
                yield* Effect.promise(() => bridge.resetSession(input.sessionID))
                yield* postZeroTokenCommandNotice(
                  ctx,
                  input.sessionID,
                  `${ACP_COMMAND_NOTICE_PREFIX} Active ACP session reset. Your next message will open a fresh ACP session.`,
                )
              }),
          })

          editor.add({
            name: "agy-reload",
            description: "refresh live Antigravity models and reasoning effort variants from agy acp",
            execute: (input) =>
              Effect.gen(function* () {
                const { models } = yield* Effect.promise(() => bridge.refreshModels({ force: true }))
                yield* ctx.provider.reload().pipe(Effect.catchCause(() => Effect.void))
                yield* postZeroTokenCommandNotice(
                  ctx,
                  input.sessionID,
                  `${ACP_COMMAND_NOTICE_PREFIX} Reloaded **${models.length}** Antigravity models from \`agy acp\`.`,
                )
              }),
          })

          editor.add({
            name: "agy-doctor",
            description: "run end-to-end Antigravity ACP health diagnostics [force] (CLI, auth, quota, catalog, relay, pool)",
            execute: (input) =>
              Effect.gen(function* () {
                const arg = String(input.prompt?.text ?? "").trim().toLowerCase()
                const forceUsage =
                  arg === "force" ||
                  arg === "--force" ||
                  arg === "fresh" ||
                  arg === "--fresh" ||
                  arg === "-f" ||
                  arg === "refresh"
                const report = yield* Effect.promise(() =>
                  bridge.getDiagnostics({ sessionID: input.sessionID, forceUsage }),
                )
                yield* postZeroTokenCommandNotice(
                  ctx,
                  input.sessionID,
                  formatAcpDiagnosticsNotice(report),
                )
              }),
          })
        })
      }

      if (cacheStatus.stale) {
        yield* Effect.forkScoped(
          Effect.promise(() => bridge.refreshModelsInBackground()).pipe(
            Effect.catch(() => Effect.void),
          ),
        )
      }

      // Ensure Stop / Esc / failures / session lifecycle / steering inbox sync `agy acp` cleanly
      yield* Effect.forkScoped(
        ctx.event
          .subscribe({
            types: [
              "session.execution.interrupted",
              "session.execution.failed",
              "session.deleted",
              "session.moved",
              "session.forked",
              "session.renamed",
              "session.compaction.ended",
              "session.permissions",
              "session.agent.selected",
              "session.inbox.enqueued",
              "session.inbox.delivery.changed",
              "session.inbox.delivered",
              "session.inbox.cancelled",
              "session.revert.staged",
              "session.revert.cleared",
              "session.revert.committed",
              "session.tool.success",
            ],
          })
          .pipe(
            Stream.runForEach((evt: any) =>
              Effect.suspend(() => {
                const sid = evt?.data?.sessionID
                if (typeof sid !== "string" || sid.length === 0) {
                  return Effect.void
                }
                if (evt.type === "session.revert.committed") {
                  return Effect.promise(() => bridge.markRevertCommitted(sid))
                }
                if (evt.type === "session.deleted") {
                  return Effect.promise(() => bridge.deleteSession(sid))
                }
                if (evt.type === "session.forked") {
                  const parentID = evt?.data?.parentID
                  if (typeof parentID === "string" && parentID.length > 0) {
                    return Effect.sync(() => bridge.handleSessionForked(sid, parentID))
                  }
                  return Effect.void
                }
                if (!bridge.hasSession(sid)) {
                  return Effect.void
                }
                if (evt.type === "session.moved") {
                  const dir = evt?.data?.location?.directory
                  if (typeof dir === "string" && dir.length > 0) {
                    return Effect.promise(() => bridge.handleSessionMoved(sid, dir))
                  }
                  return Effect.void
                }
                if (evt.type === "session.renamed") {
                  const newTitle = typeof evt?.data?.title === "string" ? evt.data.title : undefined
                  return Effect.sync(() => bridge.handleSessionRenamed(sid, newTitle))
                }
                if (evt.type === "session.compaction.ended") {
                  return Effect.promise(() => bridge.handleSessionCompacted(sid))
                }
                if (evt.type === "session.permissions") {
                  const perms = evt?.data?.permissions
                  if (Array.isArray(perms)) {
                    return Effect.sync(() => bridge.handleSessionPermissionsUpdated(sid, perms))
                  }
                  return Effect.void
                }
                if (evt.type === "session.agent.selected") {
                  const agent = evt?.data?.agent
                  if (typeof agent === "string" && agent.length > 0) {
                    return Effect.sync(() => bridge.handleSessionAgentSelected(sid, agent))
                  }
                  return Effect.void
                }
                if (evt.type === "session.inbox.enqueued") {
                  const inboxID = evt?.data?.inboxID
                  if (typeof inboxID === "string" && inboxID.length > 0) {
                    return Effect.sync(() => bridge.handleInboxEnqueued(sid, inboxID, evt?.data?.item))
                  }
                  return Effect.void
                }
                if (evt.type === "session.inbox.delivery.changed") {
                  const inboxID = evt?.data?.inboxID
                  const delivery = evt?.data?.delivery
                  if (
                    typeof inboxID === "string" &&
                    inboxID.length > 0 &&
                    (delivery === "steer" || delivery === "queue")
                  ) {
                    return Effect.sync(() => bridge.handleInboxDeliveryChanged(sid, inboxID, delivery))
                  }
                  return Effect.void
                }
                if (evt.type === "session.inbox.delivered") {
                  const inboxID = evt?.data?.inboxID
                  if (typeof inboxID === "string" && inboxID.length > 0) {
                    return Effect.sync(() => bridge.handleInboxDelivered(sid, inboxID))
                  }
                  return Effect.void
                }
                if (evt.type === "session.inbox.cancelled") {
                  const inboxID = evt?.data?.inboxID
                  if (typeof inboxID === "string" && inboxID.length > 0) {
                    return Effect.sync(() => bridge.handleInboxCancelled(sid, inboxID))
                  }
                  return Effect.void
                }
                if (evt.type === "session.revert.staged") {
                  return Effect.sync(() => bridge.markRevertStaged(sid))
                }
                if (evt.type === "session.revert.cleared") {
                  return Effect.sync(() => bridge.clearRevertStaged(sid))
                }
                if (evt.type === "session.tool.success") {
                  const toolCallId = evt?.data?.id
                  const answers = evt?.data?.metadata?.answers
                  if (typeof toolCallId === "string" && Array.isArray(answers)) {
                    return Effect.sync(() => bridge.recordQuestionToolAnswers(sid, toolCallId, answers))
                  }
                  return Effect.void
                }
                return Effect.promise(async () => {
                  await bridge.handleInterrupt(
                    sid,
                    evt.type === "session.execution.interrupted"
                      ? "Interrupted by user"
                      : "Session execution failed",
                  )
                })
              }).pipe(Effect.catchCause(() => Effect.void)),
            ),
            Effect.catchCause(() => Effect.void),
          ),
      )

      yield* Effect.logInfo("Antigravity ACP plugin loaded", {
        directory: ctx.location.directory,
        models: bridge.getModels().length,
      })
    }).pipe(Effect.orDie),
})
