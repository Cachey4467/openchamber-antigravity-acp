import type { AcpElicitationCreateParams } from "./acp-client.js"

export interface ParsedElicitationChoice {
  readonly value: string
  readonly label: string
}

export interface ParsedElicitationQuestion {
  readonly key: string
  readonly otherKey?: string
  readonly multiple: boolean
  readonly question: string
  readonly choices: readonly ParsedElicitationChoice[]
  readonly prompt: {
    readonly header: string
    readonly question: string
    readonly options: ReadonlyArray<{ readonly label: string; readonly description: string }>
    readonly multiple?: boolean
  }
}

function buildQuestionHeader(question: string, index: number): string {
  const cleaned = question.replace(/\s+/g, " ").trim()
  if (!cleaned) return `Q${index + 1}`
  return cleaned.length <= 28 ? cleaned : `${cleaned.slice(0, 27)}…`
}

function extractChoicesFromSchemaList(rawList: unknown): ParsedElicitationChoice[] {
  if (!Array.isArray(rawList)) return []
  const choices: ParsedElicitationChoice[] = []
  for (const item of rawList) {
    if (typeof item === "string") {
      choices.push({ value: item, label: item })
    } else if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>
      const val = rec.const !== undefined ? String(rec.const) : undefined
      const label = rec.title !== undefined ? String(rec.title) : val
      if (val !== undefined && label) {
        choices.push({ value: val, label })
      }
    }
  }
  return choices
}

export function parseElicitationQuestions(
  params: AcpElicitationCreateParams,
): ParsedElicitationQuestion[] | null {
  if (params.mode && params.mode !== "form") return null
  const props = params.requestedSchema?.properties
  if (!props || typeof props !== "object") return null

  const numbered: Array<{ index: number; key: string; prop: any }> = []
  for (const [key, prop] of Object.entries(props)) {
    const m = /^q(\d+)$/.exec(key)
    if (!m || !prop || typeof prop !== "object") continue
    numbered.push({ index: Number(m[1]), key, prop })
  }
  if (numbered.length === 0) return null
  numbered.sort((a, b) => a.index - b.index)

  const parsed: ParsedElicitationQuestion[] = []
  for (let i = 0; i < numbered.length; i++) {
    const { key, prop } = numbered[i]!
    const question = String(prop.title ?? prop.description ?? "").trim()
    const multiple = prop.type === "array"
    const rawChoices = multiple
      ? (prop.items?.anyOf ?? prop.items?.oneOf ?? prop.items?.enum)
      : (prop.oneOf ?? prop.anyOf ?? prop.enum)
    const choices = extractChoicesFromSchemaList(rawChoices)
    if (!question || choices.length === 0) return null

    const otherKey = `${key}_other` in props ? `${key}_other` : undefined
    parsed.push({
      key,
      otherKey,
      multiple,
      question,
      choices,
      prompt: {
        header: buildQuestionHeader(question, i),
        question,
        options: choices.map((c) => ({ label: c.label, description: "" })),
        ...(multiple ? { multiple: true } : {}),
      },
    })
  }
  return parsed
}

export function splitMultiSelectAnswerText(
  raw: string,
  choices: readonly ParsedElicitationChoice[],
): string[] {
  const byLongest = [...choices].sort((a, b) => b.label.length - a.label.length)
  const out: string[] = []
  let rest = raw
  while (rest.length > 0) {
    let matched: string | undefined
    for (const c of byLongest) {
      if (rest === c.label || rest.startsWith(`${c.label}, `)) {
        matched = c.label
        break
      }
    }
    if (matched !== undefined) {
      out.push(matched)
      rest = rest.length === matched.length ? "" : rest.slice(matched.length + 2)
      continue
    }
    let splitAt = -1
    let searchFrom = 0
    while (searchFrom < rest.length) {
      const idx = rest.indexOf(", ", searchFrom)
      if (idx === -1) break
      const after = rest.slice(idx + 2)
      if (byLongest.some((c) => after === c.label || after.startsWith(`${c.label}, `))) {
        splitAt = idx
        break
      }
      searchFrom = idx + 2
    }
    if (splitAt === -1) {
      out.push(rest)
      break
    }
    out.push(rest.slice(0, splitAt))
    rest = rest.slice(splitAt + 2)
  }
  return out
}

export function parseQuestionToolResultText(
  text: string,
  questions: readonly ParsedElicitationQuestion[],
): string[][] {
  const prefix = "User has answered your questions: "
  const suffix = ". You can now continue with the user's answers in mind."
  let body = text.trim()
  if (body.startsWith(prefix)) body = body.slice(prefix.length)
  if (body.endsWith(suffix)) body = body.slice(0, -suffix.length)

  const results: string[][] = questions.map(() => [])
  let cursor = 0
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i]!
    const openMarker = i === 0 ? `"${q.question}"="` : `", "${q.question}"="`
    const startIdx = body.indexOf(openMarker, cursor)
    if (startIdx === -1) return results
    const valueStart = startIdx + openMarker.length

    let valueEnd: number
    if (i < questions.length - 1) {
      const nextMarker = `", "${questions[i + 1]!.question}"="`
      valueEnd = body.indexOf(nextMarker, valueStart)
      if (valueEnd === -1) return results
      cursor = valueEnd
    } else {
      valueEnd = body.endsWith('"') ? body.length - 1 : body.length
      cursor = body.length
    }

    const raw = body.slice(valueStart, valueEnd)
    if (!raw || raw === "Unanswered") {
      results[i] = []
    } else if (!q.multiple) {
      results[i] = [raw]
    } else {
      results[i] = splitMultiSelectAnswerText(raw, q.choices)
    }
  }
  return results
}

export function buildElicitationAnswerContent(
  questions: readonly ParsedElicitationQuestion[],
  answers: readonly (readonly string[])[],
): Record<string, unknown> {
  const content: Record<string, unknown> = {}
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i]!
    const rawSelected = answers[i] ?? []
    const matchedValues: string[] = []
    const others: string[] = []

    for (const entry of rawSelected) {
      const trimmed = entry.trim()
      if (!trimmed || trimmed === "Unanswered") continue
      const exact =
        q.choices.find((c) => c.label === entry) ??
        q.choices.find((c) => c.label.trim() === trimmed) ??
        q.choices.find((c) => c.value === trimmed)
      if (exact) {
        if (!matchedValues.includes(exact.value)) matchedValues.push(exact.value)
      } else {
        others.push(trimmed)
      }
    }

    if (q.multiple) {
      if (matchedValues.length > 0) content[q.key] = matchedValues
      if (others.length > 0 && q.otherKey) content[q.otherKey] = others.join(", ")
    } else {
      if (matchedValues.length > 0) content[q.key] = matchedValues[0]
      if (others.length > 0 && q.otherKey) content[q.otherKey] = others.join(", ")
    }
  }
  return content
}
