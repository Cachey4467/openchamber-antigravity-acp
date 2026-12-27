import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { ACP_PROVIDER_ID } from "./history-sanitizer.js"

export interface TitleModelRef {
  readonly providerID: string
  readonly id: string
  readonly variant?: string
}

export interface DynamicTitleTranslatorOptions {
  readonly titleModel?: string | TitleModelRef
  readonly targetLanguage?: string
  readonly enabled?: boolean
  readonly timeoutMs?: number
  readonly maxAttempts?: number
  readonly cacheSize?: number
  readonly cooldownMs?: number
  readonly authCooldownMs?: number
  readonly modelListTtlMs?: number
}

export const PREFERRED_FREE_TITLE_MODELS = [
  "opencode/hy4-flash-free",
  "opencode/mimo-v2.6-flash-free",
  "opencode/deepseek-v4.1-flash-free",
  "opencode/nemotron-3.5-lightning-free",
  "opencode/flint-40b-free",
  "opencode/big-pickle",
] as const

const AUTH_FAILURE_PATTERN =
  /api key.*expired|invalid credential|unauthorized|authentication|\b401\b|\b403\b/i

const LEADING_TOPIC_PREFIX_PATTERN = /^(\[[^\]\r\n]{1,16}\])\s+/

const PLACEHOLDER_SESSION_TITLE_PATTERN =
  /^(?:new session|child session|untitled|new chat|新会话|未命名|空会话)(?:\s*[-–—:：]\s*.*)?$/i

const AUTO_DERIVED_TITLE_LIMIT = 500
const autoDerivedBySession = new Map<string, string>()
const autoDerivedTitles = new Set<string>()

/**
 * Records the provisional title derived from a new session's first message so
 * the first ACP naming pass is treated as initial naming rather than a subtitle update.
 */
export function noteAutoDerivedTitle(title: string, sessionID?: string): void {
  const trimmed = title.trim()
  if (!trimmed) return
  if (sessionID) {
    autoDerivedBySession.delete(sessionID)
    autoDerivedBySession.set(sessionID, trimmed)
    while (autoDerivedBySession.size > AUTO_DERIVED_TITLE_LIMIT) {
      const oldest = autoDerivedBySession.keys().next().value
      if (oldest === undefined) break
      autoDerivedBySession.delete(oldest)
    }
    return
  }
  autoDerivedTitles.delete(trimmed)
  autoDerivedTitles.add(trimmed)
  while (autoDerivedTitles.size > AUTO_DERIVED_TITLE_LIMIT) {
    const oldest = autoDerivedTitles.values().next().value
    if (oldest === undefined) break
    autoDerivedTitles.delete(oldest)
  }
}

export function clearAutoDerivedTitle(sessionID: string): void {
  if (!sessionID) return
  autoDerivedBySession.delete(sessionID)
}

/** True for empty titles and system placeholders such as `New session - <ts>`. */
export function isPlaceholderSessionTitle(title: string | null | undefined): boolean {
  const trimmed = typeof title === "string" ? title.trim() : ""
  if (!trimmed) return true
  return PLACEHOLDER_SESSION_TITLE_PATTERN.test(trimmed)
}

export function isAutoDerivedSessionTitle(
  title: string | null | undefined,
  sessionID?: string,
): boolean {
  const trimmed = typeof title === "string" ? title.trim() : ""
  if (!trimmed) return false
  if (sessionID && autoDerivedBySession.get(sessionID) === trimmed) return true
  return autoDerivedTitles.has(trimmed)
}

/**
 * Returns true while a session still has no established name (empty, system
 * placeholder, or the provisional first-message slice produced by the `title` hook).
 */
export function isReplaceableSessionTitle(
  title: string | null | undefined,
  sessionID?: string,
): boolean {
  const trimmed = typeof title === "string" ? title.trim() : ""
  if (!trimmed) return true
  if (isAutoDerivedSessionTitle(trimmed, sessionID)) return true
  return isPlaceholderSessionTitle(trimmed)
}

/**
 * Preserves an existing leading `[topic] ` prefix when ACP pushes a dynamic
 * title update, avoiding double-prefixing if the incoming title already carries one.
 */
export function preserveExistingTitlePrefix(
  existingTitle: string | null | undefined,
  nextTitle: string,
): string {
  const trimmedNext = nextTitle.trim()
  if (!trimmedNext) return trimmedNext
  if (LEADING_TOPIC_PREFIX_PATTERN.test(trimmedNext)) return trimmedNext
  const existing = typeof existingTitle === "string" ? existingTitle.trim() : ""
  const match = LEADING_TOPIC_PREFIX_PATTERN.exec(existing)
  if (!match) return trimmedNext
  const prefix = match[1]!
  if (trimmedNext === prefix) return trimmedNext
  return `${prefix} ${trimmedNext}`
}

const TITLE_COMPARE_STRIP_PATTERN = /[\s\-_/:：·.,，。!?！？()（）\[\]【】"'`~]+/g

function normalizeTitleForCompare(title: string): string {
  return title
    .replace(LEADING_TOPIC_PREFIX_PATTERN, "")
    .trim()
    .toLowerCase()
    .replace(TITLE_COMPARE_STRIP_PATTERN, "")
}

function bigramDiceSimilarity(a: string, b: string): number {
  if (a.length < 2 || b.length < 2) return a === b ? 1 : 0
  const counts = new Map<string, number>()
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2)
    counts.set(bg, (counts.get(bg) ?? 0) + 1)
  }
  let overlap = 0
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2)
    const n = counts.get(bg) ?? 0
    if (n > 0) {
      overlap++
      counts.set(bg, n - 1)
    }
  }
  return (2 * overlap) / (a.length - 1 + (b.length - 1))
}

const SAME_TITLE_SENTINEL = /^same$/i

function lcsLength(a: string, b: string): number {
  const m = a.length
  const n = b.length
  if (m === 0 || n === 0) return 0
  let prev = new Uint16Array(n + 1)
  let curr = new Uint16Array(n + 1)
  for (let i = 1; i <= m; i++) {
    const ch = a.charCodeAt(i - 1)
    for (let j = 1; j <= n; j++) {
      if (ch === b.charCodeAt(j - 1)) {
        curr[j] = prev[j - 1]! + 1
      } else {
        const up = prev[j]!
        const left = curr[j - 1]!
        curr[j] = up > left ? up : left
      }
    }
    const tmp = prev
    prev = curr
    curr = tmp
    curr.fill(0)
  }
  return prev[n]!
}

function charMultisetDice(a: string, b: string): number {
  if (a.length === 0 || b.length === 0) return 0
  const counts = new Map<string, number>()
  for (const ch of a) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1)
  }
  let overlap = 0
  for (const ch of b) {
    const n = counts.get(ch) ?? 0
    if (n > 0) {
      overlap++
      counts.set(ch, n - 1)
    }
  }
  return (2 * overlap) / (a.length + b.length)
}

/**
 * Extracts the established primary title body (without leading `[topic] ` or
 * a previously appended `: <previousSubtitle>` suffix) so downstream subtitle
 * translation and duplicate detection compare against the real primary topic.
 */
export function extractPrimaryTitleBody(
  existingTitle: string | null | undefined,
  previousSubtitle?: string,
): string {
  let baseTitle = typeof existingTitle === "string" ? existingTitle.trim() : ""
  if (!baseTitle) return ""
  const prevSub = previousSubtitle?.trim()
  if (prevSub) {
    const suffix = `: ${prevSub}`
    if (baseTitle.length > suffix.length && baseTitle.endsWith(suffix)) {
      baseTitle = baseTitle.slice(0, -suffix.length).trim()
    }
  }
  return baseTitle.replace(LEADING_TOPIC_PREFIX_PATTERN, "").trim()
}

/**
 * Returns true when `subtitle` carries essentially no new information beyond
 * `baseTitle` (ignoring `[topic] ` prefix, spaces, case, punctuation, containment,
 * single-char synonym edits, or word-order tweaks).
 */
export function isDuplicateSubtitle(baseTitle: string, subtitle: string): boolean {
  const normBase = normalizeTitleForCompare(baseTitle)
  const normSub = normalizeTitleForCompare(subtitle)
  if (!normSub) return true
  if (!normBase) return false
  if (normSub === normBase) return true
  if (normBase.includes(normSub)) return true
  if (normSub.includes(normBase) && normBase.length / normSub.length >= 0.75) return true
  if (Math.min(normBase.length, normSub.length) >= 4) {
    if (bigramDiceSimilarity(normBase, normSub) >= 0.8) return true
    if (normBase.length * normSub.length <= 65_536) {
      const lcsSim = (2 * lcsLength(normBase, normSub)) / (normBase.length + normSub.length)
      if (lcsSim >= 0.8) return true
    }
    if (charMultisetDice(normBase, normSub) >= 0.85) return true
  }
  return false
}

export interface ComposedSessionTitle {
  readonly title: string
  /** Subtitle appended after `: `, or undefined when `title` is a standalone primary title. */
  readonly subtitle?: string
}

/**
 * Composes the next session title from an ACP `session_info_update`:
 * - First naming (empty, system placeholder, or provisional first-message title):
 *   sets the primary title directly.
 * - Subsequent naming: keeps the established primary title fixed and appends
 *   (or replaces) `: <subtitle>` so later topic shifts never clobber the main title.
 */
export function composeSessionTitle(
  existingTitle: string | null | undefined,
  nextTitle: string,
  opts?: {
    readonly sessionID?: string
    readonly previousSubtitle?: string
  },
): ComposedSessionTitle {
  const incoming = nextTitle.trim()
  if (!incoming) {
    return { title: "" }
  }

  if (isReplaceableSessionTitle(existingTitle, opts?.sessionID)) {
    return {
      title: preserveExistingTitlePrefix(existingTitle, incoming),
    }
  }

  let baseTitle = typeof existingTitle === "string" ? existingTitle.trim() : ""
  const prevSub = opts?.previousSubtitle?.trim()
  if (prevSub) {
    const suffix = `: ${prevSub}`
    if (baseTitle.length > suffix.length && baseTitle.endsWith(suffix)) {
      baseTitle = baseTitle.slice(0, -suffix.length).trim()
    }
  }

  let subtitle = incoming
  if (LEADING_TOPIC_PREFIX_PATTERN.test(baseTitle)) {
    subtitle = subtitle.replace(LEADING_TOPIC_PREFIX_PATTERN, "").trim()
  }
  if (!subtitle || SAME_TITLE_SENTINEL.test(subtitle)) {
    return { title: baseTitle }
  }

  if (isDuplicateSubtitle(baseTitle, subtitle)) {
    return { title: baseTitle }
  }

  return {
    title: `${baseTitle}: ${subtitle}`,
    subtitle,
  }
}

const OUTER_WRAPPERS: ReadonlyArray<readonly [string, string]> = [
  ["**", "**"],
  ['"', '"'],
  ["'", "'"],
  ["`", "`"],
  ["“", "”"],
  ["‘", "’"],
  ["「", "」"],
  ["《", "》"],
]

function stripOuterWrappers(text: string): string {
  let current = text
  for (const [left, right] of OUTER_WRAPPERS) {
    if (
      current.length > left.length + right.length &&
      current.startsWith(left) &&
      current.endsWith(right)
    ) {
      current = current.slice(left.length, current.length - right.length).trim()
    }
  }
  return current
}

/**
 * Unwraps OpenCode's internal `<message>` / `<conversation>` wrappers when
 * the `title` hook receives a raw prompt template rather than plain user text.
 */
export function unwrapPromptTitleMessage(text: string): string {
  const msgMatch = /<message>([\s\S]*?)<\/message>/i.exec(text)
  if (msgMatch) return msgMatch[1].trim()

  const convMatch =
    /<conversation>\s*(?:Original request:\s*)?([\s\S]*?)(?:\r?\n\r?\nRecent conversation:|<\/conversation>)/i.exec(
      text,
    )
  if (convMatch) return convMatch[1].trim()

  return text
}

/**
 * Returns true when an ACP session title appears predominantly English and
 * should be translated to Chinese.
 */
export function shouldTranslateTitleToZh(title: string): boolean {
  const trimmed = title.trim().replace(LEADING_TOPIC_PREFIX_PATTERN, "").trim()
  if (!trimmed || !/[A-Za-z]{2,}/.test(trimmed)) return false
  const cjkCount = (trimmed.match(/[\u4e00-\u9fff]/g) ?? []).length
  const asciiWordCount = (trimmed.match(/[A-Za-z][A-Za-z0-9_-]{1,}/g) ?? []).length
  if (cjkCount >= 2 && asciiWordCount <= 2) return false
  if (cjkCount >= 4 && cjkCount >= asciiWordCount) return false
  return true
}

/**
 * Normalizes LLM output into a clean single-line title, rejecting empty or
 * verbose prose responses (>200 chars before truncation).
 */
export function cleanTranslatedTitle(raw: string, maxLen = 60): string | undefined {
  let withoutThink = raw
    .replace(/<(?:think|thought)>[\s\S]*?<\/(?:think|thought)>/gi, "")
    .replace(/<(?:think|thought)>[\s\S]*$/gi, "")
    .trim()

  const fenced = /^```[^\r\n]*\r?\n([\s\S]*?)\r?\n```$/m.exec(withoutThink)
  if (fenced) {
    withoutThink = fenced[1]!
  }

  const firstLine = withoutThink
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !/^```/.test(line))
  if (!firstLine) return undefined

  let cleaned = firstLine
  for (let i = 0; i < 3; i++) {
    cleaned = cleaned.replace(/^(?:标题|中文标题|Title)\s*[:：]\s*/i, "").trim()
    cleaned = stripOuterWrappers(cleaned).trim()
  }
  cleaned = cleaned.replace(/\s+/g, " ").trim().replace(/[。\.！!？?]+$/g, "").trim()
  cleaned = stripOuterWrappers(cleaned).trim().replace(/[。\.！!？?]+$/g, "").trim()

  if (!cleaned || cleaned.length > 200) return undefined
  if (cleaned.length <= maxLen) return cleaned
  return maxLen > 3 ? `${cleaned.slice(0, maxLen - 3)}...` : cleaned.slice(0, maxLen)
}

/**
 * Parses `"provider/model"` or `"provider/model#variant"`, rejecting empty
 * segments and `antigravity-acp` self-references.
 */
export function parseModelRefString(raw: string): TitleModelRef | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const slashIdx = trimmed.indexOf("/")
  if (slashIdx <= 0) return undefined
  const providerID = trimmed.slice(0, slashIdx).trim()
  const rest = trimmed.slice(slashIdx + 1).trim()
  if (!providerID || !rest || providerID === ACP_PROVIDER_ID) return undefined

  const hashIdx = rest.indexOf("#")
  if (hashIdx === -1) {
    return { providerID, id: rest }
  }
  const id = rest.slice(0, hashIdx).trim()
  const variant = rest.slice(hashIdx + 1).trim()
  if (!id) return undefined
  return variant ? { providerID, id, variant } : { providerID, id }
}

function pickFastVariant(model: any): string | undefined {
  if (!Array.isArray(model?.variants)) return undefined
  if (model.variants.some((v: any) => v?.id === "none")) return "none"
  if (model.variants.some((v: any) => v?.id === "low")) return "low"
  return undefined
}

function isFreeTitleCandidate(model: any): boolean {
  if (!model || typeof model !== "object") return false
  if (model.enabled === false || model.status === "deprecated") return false
  if (typeof model.providerID !== "string" || model.providerID.length === 0) return false
  if (model.providerID === ACP_PROVIDER_ID) return false
  if (typeof model.id !== "string" || model.id.length === 0) return false
  if (model.type !== undefined && model.type !== "chat") return false

  const hasZeroCost =
    Array.isArray(model.cost) &&
    model.cost.length > 0 &&
    model.cost.every((c: any) => (c?.input ?? 0) === 0 && (c?.output ?? 0) === 0)
  const hasFreeMarker =
    /(?:^|[-_])free(?:$|[-_])/i.test(model.id) ||
    /\bfree\b/i.test(String(model.name ?? "")) ||
    (model.providerID === "opencode" && model.id === "big-pickle")

  return hasZeroCost || hasFreeMarker
}

function rankFreeCandidate(model: any): [number, number, string] {
  const key = `${model.providerID}/${model.id}`
  const prefIdx = (PREFERRED_FREE_TITLE_MODELS as readonly string[]).indexOf(key)
  if (prefIdx !== -1) return [0, prefIdx, key]

  if (model.providerID === "opencode") {
    const fast = /flash|mini|nano|lightning|lite/i.test(model.id) ? 0 : 1
    return [1, fast, key]
  }

  const isLocal = /\blocal\b/i.test(`${model.id} ${String(model.name ?? "")}`) ? 1 : 0
  return [2, isLocal, key]
}

/**
 * Selects and orders available non-ACP free chat models for quick title
 * translation, preferring hosted fast OpenCode free models first.
 */
export function pickFreeTitleModels(models: readonly any[]): TitleModelRef[] {
  const filtered = models.filter(isFreeTitleCandidate)
  filtered.sort((a, b) => {
    const ra = rankFreeCandidate(a)
    const rb = rankFreeCandidate(b)
    if (ra[0] !== rb[0]) return ra[0] - rb[0]
    if (ra[1] !== rb[1]) return ra[1] - rb[1]
    return ra[2].localeCompare(rb[2])
  })

  const seen = new Set<string>()
  const out: TitleModelRef[] = []
  for (const m of filtered) {
    const key = `${m.providerID}/${m.id}`
    if (seen.has(key)) continue
    seen.add(key)
    const variant = pickFastVariant(m)
    out.push(variant ? { providerID: m.providerID, id: m.id, variant } : { providerID: m.providerID, id: m.id })
  }
  return out
}

function parseBoolOption(val: unknown): boolean | undefined {
  if (typeof val === "boolean") return val
  if (typeof val === "string") {
    const norm = val.trim().toLowerCase()
    if (norm === "false" || norm === "0" || norm === "off" || norm === "no") return false
    if (norm === "true" || norm === "1" || norm === "on" || norm === "yes") return true
  }
  return undefined
}

function resolveModelRefOption(val: unknown): TitleModelRef | undefined {
  if (!val) return undefined
  if (typeof val === "string") return parseModelRefString(val)
  if (typeof val === "object") {
    const obj = val as { providerID?: unknown; id?: unknown; variant?: unknown }
    if (
      typeof obj.providerID === "string" &&
      obj.providerID.trim().length > 0 &&
      obj.providerID.trim() !== ACP_PROVIDER_ID &&
      typeof obj.id === "string" &&
      obj.id.trim().length > 0
    ) {
      const variant = typeof obj.variant === "string" ? obj.variant.trim() : undefined
      return variant
        ? { providerID: obj.providerID.trim(), id: obj.id.trim(), variant }
        : { providerID: obj.providerID.trim(), id: obj.id.trim() }
    }
  }
  return undefined
}

function normalizeTargetLanguage(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (/^(?:zh(?:[-_][a-z]+)?|chinese|simplified\s+chinese|中文|简体中文)$/i.test(trimmed)) {
    return "Simplified Chinese"
  }
  return trimmed
}

function isChineseLanguageTarget(targetLanguage: string): boolean {
  return /^(?:zh(?:[-_][a-z]+)?|chinese|simplified\s+chinese|traditional\s+chinese|中文|简体中文|繁体中文)$/i.test(
    targetLanguage.trim(),
  )
}

export class DynamicTitleTranslator {
  private readonly enabled: boolean
  private readonly targetLanguage: string
  private readonly explicitModel?: TitleModelRef
  private readonly timeoutMs: number
  private readonly maxAttempts: number
  private readonly cacheSize: number
  private readonly cooldownMs: number
  private readonly authCooldownMs: number
  private readonly modelListTtlMs: number
  private readonly cache = new Map<string, string>()
  private readonly failedAt = new Map<string, number>()
  private readonly providerFailedAt = new Map<string, number>()
  private cachedCandidates: TitleModelRef[] = []
  private cachedCandidatesAt = 0

  constructor(
    private readonly ctx: Plugin.Context,
    options?: DynamicTitleTranslatorOptions,
  ) {
    const configuredLang =
      normalizeTargetLanguage(options?.targetLanguage) ??
      normalizeTargetLanguage((ctx as any)?.options?.titleLanguage) ??
      normalizeTargetLanguage(process.env.ANTIGRAVITY_ACP_TITLE_LANGUAGE)
    this.targetLanguage = configuredLang ?? "Simplified Chinese"
    const explicitEnabled =
      options?.enabled ??
      parseBoolOption((ctx as any)?.options?.titleTranslate) ??
      parseBoolOption(process.env.ANTIGRAVITY_ACP_TITLE_TRANSLATE)
    // Opt-in by default so global/English installs keep raw ACP titles unless
    // translation or a target language is explicitly configured.
    this.enabled = explicitEnabled ?? Boolean(configuredLang)
    this.explicitModel =
      resolveModelRefOption(options?.titleModel) ??
      resolveModelRefOption((ctx as any)?.options?.titleModel) ??
      resolveModelRefOption(process.env.ANTIGRAVITY_ACP_TITLE_MODEL)
    this.timeoutMs = options?.timeoutMs ?? 15_000
    this.maxAttempts = options?.maxAttempts ?? 4
    this.cacheSize = options?.cacheSize ?? 200
    this.cooldownMs = options?.cooldownMs ?? 120_000
    this.authCooldownMs = options?.authCooldownMs ?? 30 * 60 * 1000
    this.modelListTtlMs = options?.modelListTtlMs ?? 5 * 60 * 1000
  }

  private getCached(key: string): string | undefined {
    if (!this.cache.has(key)) return undefined
    const val = this.cache.get(key)!
    this.cache.delete(key)
    this.cache.set(key, val)
    return val
  }

  private setCached(key: string, value: string): void {
    if (this.cacheSize <= 0) return
    if (this.cache.has(key)) this.cache.delete(key)
    this.cache.set(key, value)
    while (this.cache.size > this.cacheSize) {
      const oldest = this.cache.keys().next().value
      if (oldest === undefined) break
      this.cache.delete(oldest)
    }
  }

  private async resolveCandidates(): Promise<readonly TitleModelRef[]> {
    const now = Date.now()
    if (this.cachedCandidates.length > 0 && now - this.cachedCandidatesAt < this.modelListTtlMs) {
      return this.cachedCandidates
    }

    const candidates: TitleModelRef[] = []
    const seen = new Set<string>()
    const addCandidate = (ref: TitleModelRef | undefined) => {
      if (!ref || ref.providerID === ACP_PROVIDER_ID) return
      const key = `${ref.providerID}/${ref.id}`
      if (seen.has(key)) return
      seen.add(key)
      candidates.push(ref)
    }

    addCandidate(this.explicitModel)

    try {
      const getAgent = (this.ctx as any)?.agent?.get
      if (typeof getAgent === "function") {
        const res = await Effect.runPromise(getAgent({ agentID: "title" as any }))
        const agentModel = (res as any)?.data?.model
        addCandidate(resolveModelRefOption(agentModel))
      }
    } catch {}

    try {
      const listModels = (this.ctx as any)?.model?.list
      if (typeof listModels === "function") {
        const res = await Effect.runPromise(listModels({ types: ["chat"] }))
        const models = Array.isArray((res as any)?.data) ? (res as any).data : []
        for (const freeRef of pickFreeTitleModels(models)) {
          addCandidate(freeRef)
        }
      }
    } catch {}

    this.cachedCandidates = candidates
    this.cachedCandidatesAt = now
    return candidates
  }

  private async generateWithTimeout(prompt: string, ref: TitleModelRef): Promise<string | undefined> {
    const genText = (this.ctx as any)?.experimental?.generate?.text
    if (typeof genText !== "function") return undefined

    let timer: ReturnType<typeof setTimeout> | undefined
    const genPromise = Effect.runPromise(genText({ prompt, model: ref as any }))
    // Prevent late rejection after a timeout from becoming an UnhandledPromiseRejection.
    genPromise.catch(() => {})
    try {
      const res = await Promise.race([
        genPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Title translation timed out")), this.timeoutMs)
          timer.unref?.()
        }),
      ])
      return cleanTranslatedTitle(String((res as any)?.text ?? ""))
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async translate(
    rawTitle: string,
    opts?: { readonly existingPrimaryTitle?: string },
  ): Promise<string> {
    const trimmed = rawTitle.trim()
    if (!trimmed || !this.enabled) return trimmed
    const zhTarget = isChineseLanguageTarget(this.targetLanguage)
    if (zhTarget ? !shouldTranslateTitleToZh(trimmed) : !/[A-Za-z\u4e00-\u9fff]{2,}/.test(trimmed)) {
      return trimmed
    }
    if (typeof (this.ctx as any)?.experimental?.generate?.text !== "function") return trimmed

    const primary = opts?.existingPrimaryTitle?.trim() || undefined
    const cacheKey = `${this.targetLanguage}\0${primary ? `${primary}\0${trimmed}` : trimmed}`
    const hit = this.getCached(cacheKey)
    if (hit !== undefined) return hit

    const candidates = await this.resolveCandidates()
    if (candidates.length === 0) return trimmed

    const prompt = zhTarget
      ? primary
        ? `已有会话主标题为：${primary}\n请判断下面的新会话标题是否与已有主标题表达同一主题（包括仅措辞、近义词、空格或语序不同）。若是同一主题，只输出 SAME；若已进入明确的新子任务/新阶段，将其翻译为简短中文副标题（不要重复主标题中已有前缀，保留专有名词/模型名/代码标识符，不要加引号、句号或任何解释，只输出一行）：\n${trimmed}`
        : `将下面的会话标题翻译为自然、简短的中文标题。保留专有名词、产品名、模型名和代码标识符，不要加引号、句号或任何解释，只输出一行中文标题：\n${trimmed}`
      : primary
        ? `Existing primary session title: ${primary}\nDecide whether the new title below describes the same topic (including minor rewording, synonyms, or word-order changes). If it is the same topic, output ONLY: SAME. If it marks a distinct new subtask or phase, translate it into a concise ${this.targetLanguage} subtitle without repeating the primary prefix, keeping proper nouns, model names, and code identifiers intact. Output a single line with no quotes or trailing period:\n${trimmed}`
        : `Translate the session title below into a natural, concise ${this.targetLanguage} title. Keep proper nouns, product names, model names, and code identifiers intact. Output a single line with no quotes, explanations, or trailing period:\n${trimmed}`

    const now = Date.now()
    let attempts = 0
    for (const ref of candidates) {
      if (attempts >= this.maxAttempts) break
      const providerFailed = this.providerFailedAt.get(ref.providerID)
      if (providerFailed !== undefined && now - providerFailed < this.authCooldownMs) continue
      const key = `${ref.providerID}/${ref.id}`
      const failed = this.failedAt.get(key)
      if (failed !== undefined && now - failed < this.cooldownMs) continue

      attempts++
      try {
        const translated = await this.generateWithTimeout(prompt, ref)
        if (translated) {
          const normalized = primary && SAME_TITLE_SENTINEL.test(translated) ? "SAME" : translated
          this.failedAt.delete(key)
          this.providerFailedAt.delete(ref.providerID)
          this.setCached(cacheKey, normalized)
          return normalized
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (AUTH_FAILURE_PATTERN.test(msg)) {
          this.providerFailedAt.set(ref.providerID, Date.now())
        }
      }
      this.failedAt.set(key, Date.now())
    }

    return trimmed
  }
}
