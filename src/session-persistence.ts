import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import {
  DynamicTitleTranslator,
  clearAutoDerivedTitle,
  composeSessionTitle,
  extractPrimaryTitleBody,
  isReplaceableSessionTitle,
} from "./title-translator.js"

export const STORAGE_KEY_PREFIX = "antigravity-acp:session:"
export const TURN_COUNT_STORAGE_KEY_PREFIX = "antigravity-acp:turn-count:"
export const CHECKPOINTS_STORAGE_KEY_PREFIX = "antigravity-acp:checkpoints:"
export const TITLE_SUBTITLE_STORAGE_KEY_PREFIX = "antigravity-acp:title-subtitle:"
export const TITLE_STATE_STORAGE_KEY_PREFIX = "antigravity-acp:title-state:"
export const MAX_REVERT_CHECKPOINTS = 6

export interface RevertCheckpoint {
  readonly fingerprint: string
  readonly acpSessionId: string
  readonly createdAt: number
}

export interface PersistableSessionState {
  readonly sessionID: string
  acpSessionId?: string
  lastSeenAcpAssistantCount?: number
  turnCountLoaded?: boolean
  revertCheckpoints?: RevertCheckpoint[]
  checkpointsLoaded?: boolean
  lastTitleSent?: string
  titleSeq?: number
  selfUpdatingTitles?: Map<string, number>
  inFlightSelfRenames?: number
  lastSubtitle?: string
  persistedRawTitle?: string
  titleStateLoaded?: boolean
}

export interface SessionPersistenceOptions {
  readonly ctx: Plugin.Context
  readonly titleTranslator: DynamicTitleTranslator
  readonly cleanConversations: (ids: readonly string[]) => Promise<void> | void
  readonly isDisposed: () => boolean
  readonly isCurrentSession: (s: PersistableSessionState) => boolean
}

/**
 * Deep persistence module owning all `ctx.storage` reads/writes for:
 * - OpenCode -> `agy acp` session ID mappings
 * - Committed ACP assistant turn counts (enabling Undo/Revert truncation
 *   detection even across OpenCode daemon restarts or cold-session pruning)
 * - Bounded native `session/fork` revert checkpoints (`MAX_REVERT_CHECKPOINTS`)
 *   and orphaned leaf conversation cleanup
 * - Session title/subtitle translation state and self-rename loop suppression
 */
export class SessionPersistenceStore {
  constructor(private readonly options: SessionPersistenceOptions) {}

  private get ctx(): Plugin.Context {
    return this.options.ctx
  }

  async getSessionId(sessionID: string): Promise<string | undefined> {
    try {
      const val = await Effect.runPromise(this.ctx.storage.get(`${STORAGE_KEY_PREFIX}${sessionID}`))
      return typeof val === "string" && val.length > 0 ? val : undefined
    } catch {
      return undefined
    }
  }

  async setSessionId(sessionID: string, acpSessionId: string): Promise<void> {
    try {
      await Effect.runPromise(
        this.ctx.storage.set(`${STORAGE_KEY_PREFIX}${sessionID}`, acpSessionId),
      )
    } catch {}
  }

  async removeSessionId(sessionID: string): Promise<void> {
    try {
      await Effect.runPromise(this.ctx.storage.remove(`${STORAGE_KEY_PREFIX}${sessionID}`))
    } catch {}
    try {
      await Effect.runPromise(
        this.ctx.storage.remove(`${TURN_COUNT_STORAGE_KEY_PREFIX}${sessionID}`),
      )
    } catch {}
  }

  async loadCommittedTurnCount(s: PersistableSessionState): Promise<number> {
    if (s.lastSeenAcpAssistantCount !== undefined) {
      s.turnCountLoaded = true
      return s.lastSeenAcpAssistantCount
    }
    if (s.turnCountLoaded) {
      return s.lastSeenAcpAssistantCount ?? 0
    }
    try {
      const raw = await Effect.runPromise(
        this.ctx.storage.get(`${TURN_COUNT_STORAGE_KEY_PREFIX}${s.sessionID}`),
      )
      if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) {
        s.lastSeenAcpAssistantCount = raw
      }
    } catch {}
    s.turnCountLoaded = true
    return s.lastSeenAcpAssistantCount ?? 0
  }

  async persistCommittedTurnCount(s: PersistableSessionState, count: number): Promise<void> {
    const normalized = Math.max(0, Math.trunc(count))
    s.lastSeenAcpAssistantCount = normalized
    s.turnCountLoaded = true
    try {
      if (normalized === 0) {
        await Effect.runPromise(
          this.ctx.storage.remove(`${TURN_COUNT_STORAGE_KEY_PREFIX}${s.sessionID}`),
        )
      } else {
        await Effect.runPromise(
          this.ctx.storage.set(
            `${TURN_COUNT_STORAGE_KEY_PREFIX}${s.sessionID}`,
            normalized as unknown as any,
          ),
        )
      }
    } catch {}
  }

  scheduleConversationClean(ids: readonly string[]): void {
    if (ids.length === 0) return
    try {
      void Promise.resolve(this.options.cleanConversations(ids)).catch(() => {})
    } catch {}
  }

  async loadCheckpoints(s: PersistableSessionState): Promise<RevertCheckpoint[]> {
    if (s.checkpointsLoaded && Array.isArray(s.revertCheckpoints)) {
      return s.revertCheckpoints
    }
    try {
      const raw = await Effect.runPromise(
        this.ctx.storage.get(`${CHECKPOINTS_STORAGE_KEY_PREFIX}${s.sessionID}`),
      )
      if (Array.isArray(raw)) {
        const valid = raw.filter(
          (item): item is RevertCheckpoint =>
            Boolean(
              item &&
                typeof item === "object" &&
                typeof (item as any).fingerprint === "string" &&
                typeof (item as any).acpSessionId === "string" &&
                (item as any).acpSessionId.length > 0 &&
                typeof (item as any).createdAt === "number",
            ),
        )
        s.revertCheckpoints = valid
        s.checkpointsLoaded = true
        return valid
      }
    } catch {}
    s.revertCheckpoints = s.revertCheckpoints ?? []
    s.checkpointsLoaded = true
    return s.revertCheckpoints
  }

  async persistCheckpoints(s: PersistableSessionState): Promise<void> {
    const list = s.revertCheckpoints ?? []
    try {
      if (list.length === 0) {
        await Effect.runPromise(
          this.ctx.storage.remove(`${CHECKPOINTS_STORAGE_KEY_PREFIX}${s.sessionID}`),
        )
      } else {
        await Effect.runPromise(
          this.ctx.storage.set(
            `${CHECKPOINTS_STORAGE_KEY_PREFIX}${s.sessionID}`,
            list as unknown as any,
          ),
        )
      }
    } catch {}
  }

  async clearCheckpoints(
    s: PersistableSessionState,
    opts?: { readonly cleanLeafIds?: boolean },
  ): Promise<void> {
    const existing = s.revertCheckpoints ?? []
    s.revertCheckpoints = []
    s.checkpointsLoaded = true
    if (opts?.cleanLeafIds && existing.length > 0) {
      const ids = existing.map((c) => c.acpSessionId).filter((id) => id && id !== s.acpSessionId)
      if (ids.length > 0) this.scheduleConversationClean(ids)
    }
    await this.persistCheckpoints(s)
  }

  async appendCheckpoint(
    s: PersistableSessionState,
    checkpoint: RevertCheckpoint,
    activeAcpSessionId: string,
  ): Promise<void> {
    const checkpoints = await this.loadCheckpoints(s)
    const nextList = [...checkpoints, checkpoint]
    const evictedIds: string[] = []
    while (nextList.length > MAX_REVERT_CHECKPOINTS) {
      const evicted = nextList.shift()
      if (evicted?.acpSessionId && evicted.acpSessionId !== activeAcpSessionId) {
        evictedIds.push(evicted.acpSessionId)
      }
    }
    s.revertCheckpoints = nextList
    await this.persistCheckpoints(s)
    if (evictedIds.length > 0) {
      this.scheduleConversationClean(evictedIds)
    }
  }

  async loadTitleState(
    s: PersistableSessionState,
  ): Promise<{ readonly lastRawTitle?: string; readonly lastSubtitle?: string }> {
    if (s.titleStateLoaded) {
      return { lastRawTitle: s.persistedRawTitle, lastSubtitle: s.lastSubtitle }
    }
    try {
      const raw = await Effect.runPromise(
        this.ctx.storage.get(`${TITLE_STATE_STORAGE_KEY_PREFIX}${s.sessionID}`),
      )
      if (raw && typeof raw === "object") {
        const rec = raw as { lastRawTitle?: unknown; lastSubtitle?: unknown }
        if (typeof rec.lastRawTitle === "string" && rec.lastRawTitle.trim().length > 0) {
          s.persistedRawTitle = rec.lastRawTitle.trim()
        }
        if (typeof rec.lastSubtitle === "string" && rec.lastSubtitle.trim().length > 0) {
          s.lastSubtitle = rec.lastSubtitle.trim()
        }
      } else {
        const legacySub = await Effect.runPromise(
          this.ctx.storage.get(`${TITLE_SUBTITLE_STORAGE_KEY_PREFIX}${s.sessionID}`),
        )
        if (typeof legacySub === "string" && legacySub.trim().length > 0) {
          s.lastSubtitle = legacySub.trim()
        }
      }
    } catch {}
    s.titleStateLoaded = true
    return { lastRawTitle: s.persistedRawTitle, lastSubtitle: s.lastSubtitle }
  }

  async persistTitleState(
    s: PersistableSessionState,
    next: { readonly lastRawTitle?: string; readonly lastSubtitle?: string },
  ): Promise<void> {
    const lastRawTitle = next.lastRawTitle?.trim() || undefined
    const lastSubtitle = next.lastSubtitle?.trim() || undefined
    s.persistedRawTitle = lastRawTitle
    s.lastSubtitle = lastSubtitle
    s.titleStateLoaded = true
    try {
      if (lastRawTitle || lastSubtitle) {
        await Effect.runPromise(
          this.ctx.storage.set(`${TITLE_STATE_STORAGE_KEY_PREFIX}${s.sessionID}`, {
            ...(lastRawTitle ? { lastRawTitle } : {}),
            ...(lastSubtitle ? { lastSubtitle } : {}),
          } as unknown as any),
        )
      } else {
        await Effect.runPromise(
          this.ctx.storage.remove(`${TITLE_STATE_STORAGE_KEY_PREFIX}${s.sessionID}`),
        )
      }
      await Effect.runPromise(
        this.ctx.storage.remove(`${TITLE_SUBTITLE_STORAGE_KEY_PREFIX}${s.sessionID}`),
      )
    } catch {}
  }

  async clearTitleState(sessionID: string, s?: PersistableSessionState): Promise<void> {
    if (s) {
      s.lastSubtitle = undefined
      s.persistedRawTitle = undefined
      s.titleStateLoaded = true
    }
    try {
      await Effect.runPromise(
        this.ctx.storage.remove(`${TITLE_STATE_STORAGE_KEY_PREFIX}${sessionID}`),
      )
    } catch {}
    try {
      await Effect.runPromise(
        this.ctx.storage.remove(`${TITLE_SUBTITLE_STORAGE_KEY_PREFIX}${sessionID}`),
      )
    } catch {}
  }

  handleSessionInfoTitleUpdate(s: PersistableSessionState, rawTitleInput: string): void {
    const rawTitle = rawTitleInput.trim()
    if (!rawTitle || s.lastTitleSent === rawTitle) return
    s.lastTitleSent = rawTitle
    const seq = (s.titleSeq ?? 0) + 1
    s.titleSeq = seq

    const isStale = () =>
      this.options.isDisposed() || s.titleSeq !== seq || !this.options.isCurrentSession(s)

    void (async () => {
      if (typeof this.ctx.session?.get !== "function") return
      const prevState = await this.loadTitleState(s)
      if (isStale() || prevState.lastRawTitle === rawTitle) return

      const readSessionTitle = async (): Promise<{
        readonly ok: boolean
        readonly title?: string
      }> => {
        const info = await Effect.runPromise(
          this.ctx.session.get({ sessionID: s.sessionID as any }).pipe(
            Effect.catch(() => Effect.succeed(undefined)),
          ),
        ).catch(() => undefined)
        if (info === undefined || info === null) return { ok: false }
        if (typeof (info as any)?.title === "string") {
          return { ok: true, title: (info as any).title }
        }
        if (typeof (info as any)?.data?.title === "string") {
          return { ok: true, title: (info as any).data.title }
        }
        return { ok: true, title: undefined }
      }

      const pre = await readSessionTitle()
      if (!pre.ok || isStale()) return
      const existingPrimaryTitle = isReplaceableSessionTitle(pre.title, s.sessionID)
        ? undefined
        : extractPrimaryTitleBody(pre.title, prevState.lastSubtitle) || undefined

      const translated = await this.options.titleTranslator
        .translate(rawTitle, existingPrimaryTitle ? { existingPrimaryTitle } : undefined)
        .catch(() => rawTitle)
      if (isStale()) return

      const latest = await readSessionTitle()
      if (!latest.ok || isStale()) return
      const existingTitle = latest.title
      const composed = composeSessionTitle(existingTitle, translated, {
        sessionID: s.sessionID,
        previousSubtitle: prevState.lastSubtitle,
      })
      if (!composed.title || composed.title === existingTitle) {
        if (composed.title) {
          clearAutoDerivedTitle(s.sessionID)
          await this.persistTitleState(s, {
            lastRawTitle: rawTitle,
            lastSubtitle: composed.subtitle,
          })
        }
        return
      }
      if (!s.selfUpdatingTitles) s.selfUpdatingTitles = new Map()
      while (s.selfUpdatingTitles.size >= 8) {
        const oldest = s.selfUpdatingTitles.keys().next().value
        if (oldest === undefined) break
        s.selfUpdatingTitles.delete(oldest)
      }
      s.selfUpdatingTitles.set(composed.title, (s.selfUpdatingTitles.get(composed.title) ?? 0) + 1)
      s.inFlightSelfRenames = (s.inFlightSelfRenames ?? 0) + 1
      let updated = true
      try {
        await Effect.runPromise(
          this.ctx.session.update({ sessionID: s.sessionID as any, title: composed.title }).pipe(
            Effect.catch(() =>
              Effect.sync(() => {
                updated = false
              }),
            ),
          ),
        )
      } finally {
        s.inFlightSelfRenames = Math.max(0, (s.inFlightSelfRenames ?? 1) - 1)
        if (!updated) {
          const rem = (s.selfUpdatingTitles.get(composed.title) ?? 1) - 1
          if (rem <= 0) s.selfUpdatingTitles.delete(composed.title)
          else s.selfUpdatingTitles.set(composed.title, rem)
        }
      }
      if (!updated || isStale()) return
      clearAutoDerivedTitle(s.sessionID)
      await this.persistTitleState(s, {
        lastRawTitle: rawTitle,
        lastSubtitle: composed.subtitle,
      })
    })()
  }
}
