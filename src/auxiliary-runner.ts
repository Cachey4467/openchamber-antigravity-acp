import type {
  LanguageModelV3CallOptions,
  LanguageModelV3FinishReason,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider"
import {
  resolveAcpModelTarget,
  type AcpDiscoveredModel,
  type AcpProcess,
  type AcpProcessOptions,
} from "./acp-client.js"
import {
  buildUsage,
  isGlobalBreakerError,
  quotaBucketForModel,
} from "./bridge-policy.js"
import type { CatalogAndHealthStore } from "./catalog-health-store.js"
import {
  ACP_PROVIDER_ID,
  API_ERROR_ABORT_PATTERN,
  buildAuxiliaryPromptBlocks,
  extractStreamedApiErrorBanner,
} from "./history-sanitizer.js"
import { unwrapPromptTitleMessage } from "./title-translator.js"
import { createImmediateLocalStatusStream } from "./turn-runtime.js"

export const DEFAULT_MAX_CONCURRENT_AUXILIARY = 2

export interface AuxiliaryRunnerDeps {
  readonly defaultCwd: string
  readonly promptInactivityTimeoutMs: number
  readonly maxConcurrent?: number
  readonly healthStore: CatalogAndHealthStore
  readonly createProc: (options: AcpProcessOptions) => AcpProcess
  readonly registerActiveProc: (proc: AcpProcess) => void
  readonly unregisterActiveProc: (proc: AcpProcess, intentional: boolean) => void
  readonly cleanConversations: (ids: readonly string[]) => void
  readonly resolveSessionCwd: (sessionID: string) => string | undefined
  readonly onSessionCompacted: (sessionID: string) => void
  readonly isDisposed: () => boolean
}

export interface RunAuxiliaryInput {
  readonly sessionID: string
  readonly modelID: string
  readonly variant?: string
  readonly requestKind: string
  readonly options: LanguageModelV3CallOptions
}

interface QueuedWaiter {
  readonly grant: () => void
  readonly reject: (err: Error) => void
  cleanupAbort?: () => void
}

/**
 * Deep module isolating auxiliary OpenCode requests (`title`, `compaction`,
 * `generate`) from primary interactive turns:
 * - Answers `title` locally without burning an ACP process or LLM turn.
 * - Bounds concurrent auxiliary `agy acp` workers (`maxConcurrent`, default 2)
 *   so simultaneous auto-compactions across many sessions never spike host RAM.
 * - Runs each `compaction` / `generate` request in a zero-MCP, `plan`-mode,
 *   deny-all throwaway session, disposes the worker on completion, and reaps
 *   the throwaway `auxSessionId` via `cleanConversations` so `agy conversations`
 *   never accumulates orphaned compaction records on disk.
 */
export class AuxiliaryRequestRunner {
  private readonly maxConcurrent: number
  private inFlight = 0
  private readonly waitQueue: QueuedWaiter[] = []

  constructor(private readonly deps: AuxiliaryRunnerDeps) {
    this.maxConcurrent =
      deps.maxConcurrent && deps.maxConcurrent > 0
        ? Math.trunc(deps.maxConcurrent)
        : DEFAULT_MAX_CONCURRENT_AUXILIARY
  }

  get activeCount(): number {
    return this.inFlight
  }

  get queuedCount(): number {
    return this.waitQueue.length
  }

  dispose(): void {
    while (this.waitQueue.length > 0) {
      const w = this.waitQueue.shift()!
      w.cleanupAbort?.()
      w.reject(new Error("Antigravity ACP plugin disposed"))
    }
  }

  private acquireSlot(signal?: AbortSignal): Promise<() => void> {
    if (this.deps.isDisposed()) {
      return Promise.reject(new Error("Antigravity ACP plugin disposed"))
    }
    if (signal?.aborted) {
      return Promise.reject(new Error("Aborted"))
    }

    let released = false
    const release = () => {
      if (released) return
      released = true
      this.inFlight = Math.max(0, this.inFlight - 1)
      this.pumpQueue()
    }

    if (this.inFlight < this.maxConcurrent) {
      this.inFlight++
      return Promise.resolve(release)
    }

    return new Promise<() => void>((resolve, reject) => {
      const waiter: QueuedWaiter = {
        grant: () => {
          waiter.cleanupAbort?.()
          this.inFlight++
          resolve(release)
        },
        reject: (err) => {
          waiter.cleanupAbort?.()
          reject(err)
        },
      }
      if (signal) {
        const onAbort = () => {
          const idx = this.waitQueue.indexOf(waiter)
          if (idx !== -1) this.waitQueue.splice(idx, 1)
          waiter.cleanupAbort = undefined
          reject(new Error("Aborted"))
        }
        signal.addEventListener("abort", onAbort, { once: true })
        waiter.cleanupAbort = () => signal.removeEventListener("abort", onAbort)
      }
      this.waitQueue.push(waiter)
    })
  }

  private pumpQueue(): void {
    while (this.inFlight < this.maxConcurrent && this.waitQueue.length > 0) {
      if (this.deps.isDisposed()) {
        this.dispose()
        return
      }
      const next = this.waitQueue.shift()!
      next.grant()
    }
  }

  async run(input: RunAuxiliaryInput): Promise<{ stream: ReadableStream<LanguageModelV3StreamPart> }> {
    const { sessionID, modelID, variant, requestKind, options } = input
    if (requestKind === "title") {
      let fallback = "Untitled Session"
      for (const msg of options.prompt) {
        if (msg.role !== "user") continue
        const raw = msg.content
          .filter(
            (p): p is { type: "text"; text: string } =>
              p.type === "text" && typeof p.text === "string",
          )
          .map((p) => p.text)
          .join(" ")
        const text = unwrapPromptTitleMessage(raw).replace(/\s+/g, " ").trim()
        if (text) {
          fallback = text.length > 60 ? `${text.slice(0, 57)}...` : text
          break
        }
      }
      return { stream: createImmediateLocalStatusStream(fallback, "title_fallback") }
    }

    await this.deps.healthStore.loadPersistedCooldown()
    const activeCooldown = this.deps.healthStore.cooldownForModel(modelID)
    if (activeCooldown) {
      const secs = Math.ceil((activeCooldown.until - Date.now()) / 1000)
      return {
        stream: createImmediateLocalStatusStream(
          `Antigravity ACP cooldown active (${secs}s remaining) after upstream API error (${activeCooldown.reason}).`,
          "circuit_open",
        ),
      }
    }

    const cwd = this.deps.resolveSessionCwd(sessionID) ?? this.deps.defaultCwd
    const auxBlocks = buildAuxiliaryPromptBlocks(options.prompt)
    const models: readonly AcpDiscoveredModel[] = this.deps.healthStore.getModels()
    const target = resolveAcpModelTarget(models, modelID, variant)

    let partSeq = 0
    let openTextId: string | undefined
    let openReasoningId: string | undefined
    let finished = false
    let auxSessionId: string | undefined
    let auxProc: AcpProcess | undefined
    let releaseSlot: (() => void) | undefined
    let controllerRef: ReadableStreamDefaultController<LanguageModelV3StreamPart> | undefined

    const closeBlocks = (ctrl: ReadableStreamDefaultController<LanguageModelV3StreamPart>) => {
      if (openReasoningId) {
        ctrl.enqueue({
          type: "reasoning-end",
          id: openReasoningId,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
        openReasoningId = undefined
      }
      if (openTextId) {
        ctrl.enqueue({
          type: "text-end",
          id: openTextId,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
        openTextId = undefined
      }
    }

    const reapedSids = new Set<string>()
    const cleanupProc = async () => {
      const p = auxProc
      const sid = auxSessionId
      const rel = releaseSlot
      auxProc = undefined
      auxSessionId = undefined
      releaseSlot = undefined
      if (!p && !sid && !rel) return
      try {
        if (p) {
          this.deps.unregisterActiveProc(p, true)
          if (!p.isClosed && sid) {
            await p.closeSession(sid).catch(() => {})
          }
          await p.dispose().catch(() => {})
        }
        if (sid && !reapedSids.has(sid)) {
          reapedSids.add(sid)
          this.deps.cleanConversations([sid])
        }
      } finally {
        rel?.()
      }
    }

    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        controllerRef = controller
        controller.enqueue({ type: "stream-start", warnings: [] })

        if (this.deps.isDisposed() || options.abortSignal?.aborted) {
          finished = true
          try {
            controller.enqueue({
              type: "error",
              error: new Error(
                this.deps.isDisposed() ? "Antigravity ACP plugin disposed" : "Aborted",
              ),
            })
            controller.close()
          } catch {}
          controllerRef = undefined
          return
        }

        const onAbort = () => {
          if (finished) return
          finished = true
          if (auxProc && auxSessionId && !auxProc.isClosed) {
            auxProc.notifyCancel(auxSessionId)
          }
          try {
            controllerRef?.enqueue({ type: "error", error: new Error("Aborted") })
            controllerRef?.close()
          } catch {}
          controllerRef = undefined
          void cleanupProc()
        }
        options.abortSignal?.addEventListener("abort", onAbort, { once: true })

        void (async () => {
          try {
            releaseSlot = await this.acquireSlot(options.abortSignal)
            if (finished || this.deps.isDisposed() || options.abortSignal?.aborted) {
              throw new Error(
                this.deps.isDisposed() ? "Antigravity ACP plugin disposed" : "Aborted",
              )
            }

            const proc = this.deps.createProc({
              cwd,
              dangerouslySkipPermissions: false,
              promptInactivityTimeoutMs: this.deps.promptInactivityTimeoutMs,
              onUpdate: (_sid, update) => {
                if (finished || !controllerRef) return
                const kind = update.sessionUpdate
                if (kind === "agent_thought_chunk") {
                  const text = (update.content as any)?.text
                  if (typeof text !== "string" || !text) return
                  if (openTextId) {
                    controllerRef.enqueue({
                      type: "text-end",
                      id: openTextId,
                      providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
                    })
                    openTextId = undefined
                  }
                  if (!openReasoningId) {
                    openReasoningId = `aux_r_${++partSeq}`
                    controllerRef.enqueue({
                      type: "reasoning-start",
                      id: openReasoningId,
                      providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
                    })
                  }
                  controllerRef.enqueue({
                    type: "reasoning-delta",
                    id: openReasoningId,
                    delta: text,
                  })
                } else if (kind === "agent_message_chunk") {
                  const text = (update.content as any)?.text
                  if (typeof text !== "string" || !text) return
                  const auxBanner = extractStreamedApiErrorBanner(text)
                  if (auxBanner) {
                    finished = true
                    this.deps.healthStore.tripCircuitBreaker(
                      auxBanner,
                      isGlobalBreakerError(auxBanner) ? "global" : quotaBucketForModel(modelID),
                    )
                    if (auxSessionId && !proc.isClosed) {
                      proc.notifyCancel(auxSessionId)
                    }
                    ;(proc as any).killImmediate?.()
                    try {
                      closeBlocks(controllerRef)
                      controllerRef.enqueue({ type: "error", error: new Error(auxBanner) })
                      controllerRef.close()
                    } catch {}
                    controllerRef = undefined
                    void cleanupProc()
                    return
                  }
                  if (openReasoningId) {
                    controllerRef.enqueue({
                      type: "reasoning-end",
                      id: openReasoningId,
                      providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
                    })
                    openReasoningId = undefined
                  }
                  if (!openTextId) {
                    openTextId = `aux_t_${++partSeq}`
                    controllerRef.enqueue({
                      type: "text-start",
                      id: openTextId,
                      providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
                    })
                  }
                  controllerRef.enqueue({ type: "text-delta", id: openTextId, delta: text })
                }
              },
              onPermissionRequest: async () => ({ outcome: "cancelled" as const }),
              onExit: () => {
                this.deps.unregisterActiveProc(proc, false)
              },
            })
            auxProc = proc
            this.deps.registerActiveProc(proc)

            await proc.initialize()
            if (finished || this.deps.isDisposed() || options.abortSignal?.aborted) {
              throw new Error(
                this.deps.isDisposed() ? "Antigravity ACP plugin disposed" : "Aborted",
              )
            }
            try {
              await proc.authenticate()
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err)
              if (!/already (authenticated|logged in|signed in)/i.test(msg)) throw err
            }
            if (finished || this.deps.isDisposed() || options.abortSignal?.aborted) {
              throw new Error(
                this.deps.isDisposed() ? "Antigravity ACP plugin disposed" : "Aborted",
              )
            }
            const sess = await proc.newSession({ cwd, mcpServers: [] })
            if (!sess?.sessionId) throw new Error("Auxiliary ACP session returned empty sessionId")
            auxSessionId = String(sess.sessionId)
            if (finished || this.deps.isDisposed() || options.abortSignal?.aborted) {
              throw new Error(
                this.deps.isDisposed() ? "Antigravity ACP plugin disposed" : "Aborted",
              )
            }
            await proc.setMode(auxSessionId, "plan").catch(() => {})
            try {
              await proc.setModel(auxSessionId, target.acpModelId)
            } catch {
              await proc.setConfigOption(auxSessionId, "model", target.baseModelId).catch(() => {})
              if (target.thoughtLevel) {
                await proc
                  .setConfigOption(auxSessionId, "thought_level", target.thoughtLevel)
                  .catch(() => {})
              }
            }
            const res = await proc.prompt(auxSessionId, auxBlocks, { signal: options.abortSignal })
            if (finished || !controllerRef) return
            finished = true
            closeBlocks(controllerRef)
            const stopReason = res?.stopReason
            const unified: LanguageModelV3FinishReason["unified"] =
              stopReason === "max_tokens" ? "length" : "stop"
            if (requestKind === "compaction") {
              this.deps.onSessionCompacted(sessionID)
            }
            controllerRef.enqueue({
              type: "finish",
              finishReason: { unified, raw: stopReason ?? "end_turn" },
              usage: buildUsage(res?.usage),
              providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
            })
            controllerRef.close()
            controllerRef = undefined
          } catch (err) {
            if (finished || !controllerRef) return
            finished = true
            const error = err instanceof Error ? err : new Error(String(err))
            if (API_ERROR_ABORT_PATTERN.test(error.message)) {
              this.deps.healthStore.tripCircuitBreaker(
                error.message,
                isGlobalBreakerError(error.message) ? "global" : quotaBucketForModel(modelID),
              )
            }
            try {
              controllerRef.enqueue({ type: "error", error })
              controllerRef.close()
            } catch {}
            controllerRef = undefined
          } finally {
            options.abortSignal?.removeEventListener("abort", onAbort)
            await cleanupProc()
          }
        })()
      },
      cancel: () => {
        if (!finished) {
          finished = true
          if (auxProc && auxSessionId && !auxProc.isClosed) {
            auxProc.notifyCancel(auxSessionId)
          }
          controllerRef = undefined
          void cleanupProc()
        }
      },
    })

    return { stream }
  }
}
