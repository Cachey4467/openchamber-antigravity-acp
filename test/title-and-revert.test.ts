import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import {
  computePromptPrefixFingerprint,
  hasCompactionMarker,
} from "../src/history-sanitizer.js"
import {
  MAX_REVERT_CHECKPOINTS,
  SessionBridgeManager,
} from "../src/session-bridge.js"
import {
  DynamicTitleTranslator,
  PREFERRED_FREE_TITLE_MODELS,
  cleanTranslatedTitle,
  clearAutoDerivedTitle,
  composeSessionTitle,
  isDuplicateSubtitle,
  isReplaceableSessionTitle,
  noteAutoDerivedTitle,
  parseModelRefString,
  pickFreeTitleModels,
  preserveExistingTitlePrefix,
  shouldTranslateTitleToZh,
  unwrapPromptTitleMessage,
} from "../src/title-translator.js"

function makeMockCtx(opts?: {
  readonly subagentIds?: ReadonlySet<string>
  readonly initialStorage?: Record<string, unknown>
  readonly options?: Record<string, unknown>
  readonly titleAgentModel?: { readonly providerID: string; readonly id: string; readonly variant?: string }
  readonly models?: readonly any[]
  readonly generateText?: (input: { readonly prompt: string; readonly model?: any }) => Promise<{ readonly text: string }> | { readonly text: string }
  readonly onSessionUpdate?: (input: { readonly sessionID: string; readonly title?: string }) => void
  readonly sessionTitles?: Record<string, string | undefined>
  readonly failSessionGet?: boolean
}) {
  const store = new Map<string, unknown>(Object.entries(opts?.initialStorage ?? {}))
  const ctx: any = {
    location: { directory: "/tmp/acp-test-dir" },
    options: opts?.options ?? {},
    storage: {
      get: (k: string) => Effect.succeed(store.get(k)),
      set: (k: string, v: unknown) => Effect.sync(() => void store.set(k, v)),
      remove: (k: string) => Effect.sync(() => void store.delete(k)),
    },
    session: {
      get: ({ sessionID }: { sessionID: string }) =>
        opts?.failSessionGet
          ? Effect.fail(new Error("session.get unavailable"))
          : Effect.succeed({
              location: { directory: "/tmp/acp-test-dir" },
              ...(opts?.subagentIds?.has(sessionID) ? { parentID: "ses-parent" } : {}),
              ...(opts?.sessionTitles && sessionID in opts.sessionTitles
                ? { title: opts.sessionTitles[sessionID] }
                : {}),
            }),
      update: (input: { readonly sessionID: string; readonly title?: string }) =>
        Effect.sync(() => {
          opts?.onSessionUpdate?.(input)
        }),
    },
    permission: {
      assert: () => Effect.void,
    },
    agent: {
      get: () =>
        Effect.succeed({
          data: {
            id: "title",
            ...(opts?.titleAgentModel ? { model: opts.titleAgentModel } : {}),
          },
        }),
    },
    model: {
      list: () =>
        Effect.succeed({
          data: opts?.models ?? [],
        }),
    },
    ...(opts?.generateText
      ? {
          experimental: {
            generate: {
              text: (input: { readonly prompt: string; readonly model?: any }) =>
                Effect.promise(async () => await opts.generateText!(input)),
            },
          },
        }
      : {}),
    _store: store,
  }
  return ctx
}

function makeFakeProc(opts?: {
  readonly idSuffix?: string
  readonly failResumeIds?: ReadonlySet<string>
  readonly failFork?: boolean
  readonly onPrompt?: (prompt: any[], sessionId: string, proc: any) => Promise<any>
}) {
  const suffix = opts?.idSuffix ?? "p"
  const state = {
    disposed: false,
    closed: false,
    newSessionCalls: 0,
    forkCalls: 0,
    resumeCalls: [] as string[],
    closeCalls: [] as string[],
    setModels: [] as string[],
    prompts: [] as Array<{ readonly sid: string; readonly prompt: any[] }>,
  }
  const proc: any = {
    get disposed() {
      return state.disposed
    },
    get isClosed() {
      return state.closed
    },
    initialize: async () => ({}),
    authenticate: async () => ({}),
    newSession: async () => {
      state.newSessionCalls++
      return { sessionId: `acp-${suffix}-${state.newSessionCalls}` }
    },
    resumeSession: async (params: any) => {
      state.resumeCalls.push(params.sessionId)
      if (opts?.failResumeIds?.has(params.sessionId)) {
        throw new Error(`trajectory not found: ${params.sessionId}`)
      }
      return { sessionId: params.sessionId }
    },
    forkSession: async (params: any) => {
      if (opts?.failFork) throw new Error("fork failed")
      state.forkCalls++
      return { sessionId: `fork-${suffix}-${state.forkCalls}-from-${params.sessionId}` }
    },
    setModel: async (_sid: string, modelId: string) => {
      state.setModels.push(modelId)
    },
    setMode: async () => {},
    setConfigOption: async () => {},
    closeSession: async (sid: string) => {
      state.closeCalls.push(sid)
    },
    notifyCancel: () => {},
    cancel: async () => true,
    prompt: async (sid: string, prompt: any[]) => {
      state.prompts.push({ sid, prompt })
      if (opts?.onPrompt) return opts.onPrompt(prompt, sid, proc)
      return { stopReason: "end_turn" }
    },
    dispose: async () => {
      state.disposed = true
      state.closed = true
    },
    _state: state,
  }
  return proc
}

async function readAllParts(stream: ReadableStream<any>) {
  const reader = stream.getReader()
  const parts: any[] = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  return parts
}

async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting for condition")
    await new Promise((r) => setTimeout(r, 10))
  }
}

const acpMeta = { providerOptions: { "antigravity-acp": { acp: true } } } as const

function userMsg(text: string): any {
  return { role: "user", content: [{ type: "text", text }] }
}

function acpAssistantMsg(text: string): any {
  return { role: "assistant", content: [{ type: "text", text, ...acpMeta }], ...acpMeta }
}

async function runTurn(bridge: SessionBridgeManager, sessionID: string, messages: any[]) {
  const lm = bridge.createLanguageModel("gemini-4-neon")
  const { stream } = await lm.doStream({
    prompt: messages,
    headers: { "x-opencode-session-id": sessionID },
  } as any)
  return readAllParts(stream)
}

describe("Title helpers & free-model selection", () => {
  test("unwrapPromptTitleMessage extracts user request from wrapper tags and passes plain text", () => {
    expect(
      unwrapPromptTitleMessage(
        "Here is the first message of the conversation:\n\n<message>\n帮我查一下 agy 撤回问题\n</message>\n\nReply with only the title.",
      ),
    ).toBe("帮我查一下 agy 撤回问题")

    expect(
      unwrapPromptTitleMessage(
        "Here is the conversation so far:\n\n<conversation>\nOriginal request:\n修一下 ACP 标题\n\nRecent conversation:\nAssistant: ok\n</conversation>\n\nReply with only the title.",
      ),
    ).toBe("修一下 ACP 标题")

    expect(
      unwrapPromptTitleMessage(
        "Here is the conversation so far:\n\n<conversation>\n  直接文本内容  \n</conversation>",
      ),
    ).toBe("直接文本内容")

    expect(unwrapPromptTitleMessage("普通中文标题输入")).toBe("普通中文标题输入")
    expect(unwrapPromptTitleMessage("Debug OpenCode ACP")).toBe("Debug OpenCode ACP")
  })

  test("shouldTranslateTitleToZh distinguishes English vs Chinese titles", () => {
    expect(shouldTranslateTitleToZh("")).toBe(false)
    expect(shouldTranslateTitleToZh("修复 ACP 撤回同步")).toBe(false)
    expect(shouldTranslateTitleToZh("重构 TypeScript 类型检查")).toBe(false)
    expect(shouldTranslateTitleToZh("API 测试")).toBe(false)
    expect(shouldTranslateTitleToZh("Fix ACP revert sync bug")).toBe(true)
    expect(shouldTranslateTitleToZh("Antigravity Quota Extension Setup")).toBe(true)
  })

  test("cleanTranslatedTitle strips think tags, prefixes, wrappers, punctuation, and rejects prose", () => {
    expect(cleanTranslatedTitle("<think>思考过程...</think>\n标题：「修复 ACP 撤回同步」。")).toBe(
      "修复 ACP 撤回同步",
    )
    expect(cleanTranslatedTitle("<think>未闭合思考")).toBeUndefined()
    expect(cleanTranslatedTitle('  **Title: "Antigravity 配额扩展配置."**  ')).toBe(
      "Antigravity 配额扩展配置",
    )
    expect(cleanTranslatedTitle("中文标题：修复登录异常！\n第二行忽略")).toBe("修复登录异常")
    expect(cleanTranslatedTitle("长".repeat(201))).toBeUndefined()
    expect(cleanTranslatedTitle("这是一个超过限制的非常非常长的中文会话标题文本用来测试截断效果是否正常工作的示例", 20)).toBe(
      "这是一个超过限制的非常非常长的中文...",
    )
  })

  test("parseModelRefString validates provider/model#variant and rejects antigravity-acp", () => {
    expect(parseModelRefString("opencode/hy4-flash-free")).toEqual({
      providerID: "opencode",
      id: "hy4-flash-free",
    })
    expect(parseModelRefString("gateway/free-flash#low")).toEqual({
      providerID: "gateway",
      id: "free-flash",
      variant: "low",
    })
    expect(parseModelRefString("antigravity-acp/gemini-4-neon")).toBeUndefined()
    expect(parseModelRefString("invalid-no-slash")).toBeUndefined()
    expect(parseModelRefString("/missing-provider")).toBeUndefined()
    expect(parseModelRefString("opencode/")).toBeUndefined()
  })

  test("pickFreeTitleModels filters paid/ACP/disabled models and sorts by preference and variant", () => {
    const models = [
      { providerID: "antigravity-acp", id: "gemini-4-neon", cost: [] },
      { providerID: "openai", id: "gpt-5", cost: [{ input: 5, output: 15 }] },
      { providerID: "opencode", id: "hy4-flash-free", cost: [], enabled: false },
      { providerID: "opencode", id: "deprecated-free", status: "deprecated", cost: [] },
      { providerID: "opencode", id: "image-free", type: "image", cost: [] },
      {
        providerID: "opencode",
        id: "mimo-v2.6-flash-free",
        variants: [{ id: "low" }, { id: "high" }],
        cost: [{ input: 0, output: 0 }],
      },
      {
        providerID: "opencode",
        id: "deepseek-v4.1-flash-free",
        variants: [{ id: "none" }, { id: "low" }],
        cost: [],
      },
      {
        providerID: "opencode",
        id: "nemotron-3.5-lightning-free",
        name: "Nemotron Free",
        cost: [],
      },
      { providerID: "opencode", id: "big-pickle", cost: [] },
      { providerID: "custom", id: "zero-cloud", cost: [{ input: 0, output: 0 }] },
      { providerID: "custom", id: "zero-local", name: "Local Ollama", cost: [{ input: 0, output: 0 }] },
    ]
    const picked = pickFreeTitleModels(models)
    expect(picked.map((m) => `${m.providerID}/${m.id}${m.variant ? `#${m.variant}` : ""}`)).toEqual([
      "opencode/mimo-v2.6-flash-free#low",
      "opencode/deepseek-v4.1-flash-free#none",
      "opencode/nemotron-3.5-lightning-free",
      "opencode/big-pickle",
      "custom/zero-cloud",
      "custom/zero-local",
    ])
    expect(PREFERRED_FREE_TITLE_MODELS[0]).toBe("opencode/hy4-flash-free")
  })

  test("preserveExistingTitlePrefix keeps leading [topic] tag without double-prefixing", () => {
    expect(preserveExistingTitlePrefix("[工具] CLI 界面简化", "分享按钮交互问题")).toBe(
      "[工具] 分享按钮交互问题",
    )
    expect(preserveExistingTitlePrefix("[Web] 旧标题", "[Web] 新标题")).toBe("[Web] 新标题")
    expect(preserveExistingTitlePrefix("[Web] 旧标题", "[API] 新标题")).toBe("[API] 新标题")
    expect(preserveExistingTitlePrefix("普通中文标题", "更新后的标题")).toBe("更新后的标题")
    expect(preserveExistingTitlePrefix(undefined, "首次自动标题")).toBe("首次自动标题")
    expect(preserveExistingTitlePrefix("[工具]无空格", "新标题")).toBe("新标题")
    expect(preserveExistingTitlePrefix("[超长超过十六个字符的标签测试名称啊] 旧标题", "新标题")).toBe("新标题")
    expect(preserveExistingTitlePrefix("[工具] 旧标题", "[工具]")).toBe("[工具]")
    expect(preserveExistingTitlePrefix("[工具] 旧标题", "  ")).toBe("")
  })

  test("isReplaceableSessionTitle and composeSessionTitle handle first naming vs `: subtitle` updates", () => {
    expect(isReplaceableSessionTitle(undefined)).toBe(true)
    expect(isReplaceableSessionTitle("   ")).toBe(true)
    expect(isReplaceableSessionTitle("New session - 2026-12-15T03:46:28.455Z")).toBe(true)
    expect(isReplaceableSessionTitle("Child session - abc123")).toBe(true)
    expect(isReplaceableSessionTitle("Untitled")).toBe(true)
    expect(isReplaceableSessionTitle("普通中文标题")).toBe(false)
    expect(isReplaceableSessionTitle("[工具] New session - 2026-12-15T03:46:28.455Z")).toBe(false)

    // Session-scoped auto-derived title is replaceable only for its own session
    noteAutoDerivedTitle("帮我把插件动态改名改成副标题", "ses-auto-1")
    expect(isReplaceableSessionTitle("帮我把插件动态改名改成副标题", "ses-auto-1")).toBe(true)
    expect(isReplaceableSessionTitle("帮我把插件动态改名改成副标题", "ses-other")).toBe(false)

    // 1) First naming on placeholder / auto-derived -> direct primary title (no subtitle)
    expect(
      composeSessionTitle("New session - 2026-12-15T03:46:28.455Z", "插件副标题改造", {
        sessionID: "ses-auto-1",
      }),
    ).toEqual({ title: "插件副标题改造" })
    expect(
      composeSessionTitle("帮我把插件动态改名改成副标题", "插件副标题改造", {
        sessionID: "ses-auto-1",
      }),
    ).toEqual({ title: "插件副标题改造" })
    clearAutoDerivedTitle("ses-auto-1")
    expect(isReplaceableSessionTitle("帮我把插件动态改名改成副标题", "ses-auto-1")).toBe(false)

    // 2) Subsequent naming -> appends `: <subtitle>`
    expect(composeSessionTitle("插件副标题改造", "补充单测")).toEqual({
      title: "插件副标题改造: 补充单测",
      subtitle: "补充单测",
    })

    // 3) Next naming -> replaces previous subtitle without stacking colons
    expect(
      composeSessionTitle("插件副标题改造: 补充单测", "部署到宿主机", {
        previousSubtitle: "补充单测",
      }),
    ).toEqual({
      title: "插件副标题改造: 部署到宿主机",
      subtitle: "部署到宿主机",
    })

    // 4) Preserves `[分类] ` prefix and strips redundant `[分类] ` from incoming subtitle
    expect(
      composeSessionTitle("[工具] 插件副标题改造: 补充单测", "部署到宿主机", {
        previousSubtitle: "补充单测",
      }),
    ).toEqual({
      title: "[工具] 插件副标题改造: 部署到宿主机",
      subtitle: "部署到宿主机",
    })
    expect(
      composeSessionTitle("[工具] 插件副标题改造", "[OC] 部署到宿主机"),
    ).toEqual({
      title: "[工具] 插件副标题改造: 部署到宿主机",
      subtitle: "部署到宿主机",
    })

    // 5) Manual title containing `: ` stays intact when previousSubtitle does not match
    expect(
      composeSessionTitle("Antigravity ACP: 标题策略", "部署到宿主机", {
        previousSubtitle: "已过期旧副标题",
      }),
    ).toEqual({
      title: "Antigravity ACP: 标题策略: 部署到宿主机",
      subtitle: "部署到宿主机",
    })
    expect(
      composeSessionTitle("Antigravity ACP: 标题策略: 部署到宿主机", "验证热重载", {
        previousSubtitle: "部署到宿主机",
      }),
    ).toEqual({
      title: "Antigravity ACP: 标题策略: 验证热重载",
      subtitle: "验证热重载",
    })

    // 6) Incoming title matching or near-duplicate of primary title avoids `Foo: Foo`
    expect(composeSessionTitle("插件副标题改造", "插件副标题改造")).toEqual({
      title: "插件副标题改造",
    })
    expect(composeSessionTitle("[工具] 插件副标题改造", "插件副标题改造")).toEqual({
      title: "[工具] 插件副标题改造",
    })
    expect(
      composeSessionTitle("插件副标题改造: 补充单测", "插件副标题改造", {
        previousSubtitle: "补充单测",
      }),
    ).toEqual({
      title: "插件副标题改造",
    })

    // 7) Regression: whitespace, case, punctuation, containment, single-char synonym, and word-order re-translation
    expect(
      composeSessionTitle("[CI] E2E 测试套件批量运行状态检查", "E2E 测试套件批量运行状态检查"),
    ).toEqual({ title: "[CI] E2E 测试套件批量运行状态检查" })
    expect(
      composeSessionTitle("[工具] 部署与更新版本", "部署并更新版本"),
    ).toEqual({ title: "[工具] 部署与更新版本" })
    expect(isDuplicateSubtitle("[工具] 部署与更新版本", "更新与部署版本")).toBe(true)
    expect(isDuplicateSubtitle("[工具] 部署与更新版本", "更新并部署版本")).toBe(true)
    expect(isDuplicateSubtitle("[工具] 更新团队Wiki页面", "修改团队Wiki页面")).toBe(true)
    expect(isDuplicateSubtitle("[CI] E2E 测试套件批量运行状态检查", "检查 E2E 测试套件批量运行状态")).toBe(true)
    expect(isDuplicateSubtitle("[CI] E2E 测试套件批量运行状态检查", "E2E 测试套件批量运行状态")).toBe(true)
    expect(isDuplicateSubtitle("OpenCode-v2 插件配置", "opencode v2 插件配置")).toBe(true)
    expect(isDuplicateSubtitle("修复 ACP 标题同步", "ACP 标题同步修复")).toBe(true)
    expect(composeSessionTitle("[工具] 部署与更新版本", "SAME")).toEqual({
      title: "[工具] 部署与更新版本",
    })
    expect(
      composeSessionTitle("[工具] 部署与更新版本: 排查超时", "SAME", {
        previousSubtitle: "排查超时",
      }),
    ).toEqual({
      title: "[工具] 部署与更新版本",
    })
    // Distinct follow-up phases on the same topic are still appended as `: subtitle`
    expect(
      composeSessionTitle("[工具] 部署与更新版本", "回滚旧版本"),
    ).toEqual({
      title: "[工具] 部署与更新版本: 回滚旧版本",
      subtitle: "回滚旧版本",
    })
    expect(
      composeSessionTitle("[CI] E2E 测试套件批量运行状态检查", "E2E 失败用例日志排查"),
    ).toEqual({
      title: "[CI] E2E 测试套件批量运行状态检查: E2E 失败用例日志排查",
      subtitle: "E2E 失败用例日志排查",
    })
    expect(
      composeSessionTitle("[CI] E2E 测试套件批量运行状态检查", "E2E 测试套件批量运行失败重跑"),
    ).toEqual({
      title: "[CI] E2E 测试套件批量运行状态检查: E2E 测试套件批量运行失败重跑",
      subtitle: "E2E 测试套件批量运行失败重跑",
    })
  })
})

describe("DynamicTitleTranslator", () => {
  test("honors explicit override and rejects antigravity-acp override in favor of free models", async () => {
    const called: string[] = []
    const ctx = makeMockCtx({
      models: [{ providerID: "opencode", id: "hy4-flash-free", cost: [] }],
      generateText: ({ model }) => {
        called.push(`${model.providerID}/${model.id}`)
        return { text: "修复构建错误" }
      },
    })

    const defaultDisabled = new DynamicTitleTranslator(ctx)
    expect(await defaultDisabled.translate("Fix build errors")).toBe("Fix build errors")
    expect(called).toEqual([])

    const explicit = new DynamicTitleTranslator(ctx, {
      enabled: true,
      titleModel: "gateway/free-flash",
    })
    expect(await explicit.translate("Fix build errors")).toBe("修复构建错误")
    expect(called).toEqual(["gateway/free-flash"])

    called.length = 0
    const acpRejected = new DynamicTitleTranslator(ctx, {
      enabled: true,
      titleModel: "antigravity-acp/gemini-4-neon",
    })
    expect(await acpRejected.translate("Fix build errors")).toBe("修复构建错误")
    expect(called).toEqual(["opencode/hy4-flash-free"])
  })

  test("reuses title agent model when configured (non-ACP), and falls back across free models with cooldowns & LRU cache", async () => {
    const calls: string[] = []
    let failMode: "expired" | "timeout" = "expired"
    const ctx = makeMockCtx({
      titleAgentModel: { providerID: "custom", id: "agent-title" },
      models: [
        { providerID: "custom", id: "agent-title", cost: [] },
        { providerID: "gateway", id: "free-flash", cost: [] },
        { providerID: "opencode", id: "hy4-flash-free", cost: [] },
        { providerID: "opencode", id: "mimo-v2.6-flash-free", cost: [] },
        { providerID: "fallback", id: "zero-ok", cost: [{ input: 0, output: 0 }] },
      ],
      generateText: async ({ model }) => {
        const key = `${model.providerID}/${model.id}`
        calls.push(key)
        if (key === "custom/agent-title" && failMode === "timeout") {
          await new Promise((r) => setTimeout(r, 120))
        }
        if (key.startsWith("opencode/") && failMode === "expired") {
          throw new Error("This API key has expired.")
        }
        if ((key === "custom/agent-title" || key === "gateway/free-flash") && failMode === "expired") {
          throw new Error("temporary failure")
        }
        return { text: `中文：${key}` }
      },
    })

    const translator = new DynamicTitleTranslator(ctx, {
      enabled: true,
      timeoutMs: 30,
      cooldownMs: 60_000,
      authCooldownMs: 60_000,
      cacheSize: 2,
    })

    // Attempt 1 hits custom/agent-title (fail), opencode/hy4-flash-free (auth expired -> cools down ALL opencode/*),
    // skips mimo-v2.6-flash-free immediately, succeeds on fallback/zero-ok!
    expect(await translator.translate("Debug ACP session")).toBe("中文：fallback/zero-ok")
    expect(calls).toEqual([
      "custom/agent-title",
      "opencode/hy4-flash-free",
      "fallback/zero-ok",
    ])

    // Cached hit makes 0 extra calls
    calls.length = 0
    expect(await translator.translate("Debug ACP session")).toBe("中文：fallback/zero-ok")
    expect(calls).toEqual([])

    // Second title skips cooled-down custom/agent-title & opencode provider, goes straight to fallback/zero-ok
    expect(await translator.translate("Refactor title logic")).toBe("中文：fallback/zero-ok")
    expect(calls).toEqual(["fallback/zero-ok"])

    // Third distinct title evicts oldest LRU entry ("Debug ACP session")
    expect(await translator.translate("Update tests")).toBe("中文：fallback/zero-ok")
    calls.length = 0
    expect(await translator.translate("Debug ACP session")).toBe("中文：fallback/zero-ok")
    expect(calls).toEqual(["fallback/zero-ok"])

    // When timeout hits agent model and no other succeeds, falls back cleanly to raw English
    failMode = "timeout"
    const alwaysFailCtx = makeMockCtx({
      models: [{ providerID: "gateway", id: "free-flash", cost: [] }],
      generateText: async () => {
        await new Promise((r) => setTimeout(r, 80))
        return { text: "太慢" }
      },
    })
    const slowTranslator = new DynamicTitleTranslator(alwaysFailCtx, {
      enabled: true,
      timeoutMs: 15,
    })
    expect(await slowTranslator.translate("Fallback Raw Title")).toBe("Fallback Raw Title")
  })
})

describe("SessionBridgeManager dynamic Chinese titles & revert sync", () => {
  test("session_info_update sets primary title once, appends/replaces `: subtitle`, drops stale updates, and cancels on reset", async () => {
    const titles: Record<string, string | undefined> = {}
    const updates: Array<{ sessionID: string; title?: string }> = []
    let resolvers: Array<(val: { text: string }) => void> = []
    let procRef: any
    const ctx = makeMockCtx({
      models: [{ providerID: "gateway", id: "free-flash", cost: [] }],
      sessionTitles: titles,
      generateText: ({ prompt }) =>
        new Promise<{ text: string }>((resolve) => {
          if (prompt.includes("First Topic")) {
            resolvers.push(resolve)
          } else if (prompt.includes("Second Topic")) {
            resolve({ text: "第二个中文主题" })
          } else {
            resolve({ text: "其他中文主题" })
          }
        }),
      onSessionUpdate: (u) => {
        updates.push(u)
        if (u.title !== undefined) titles[u.sessionID] = u.title
      },
    })

    let onUpdateFn: ((sid: string, u: any) => void) | undefined
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      titleOptions: { enabled: true },
      createProc: (opts) => {
        onUpdateFn = opts.onUpdate
        procRef = makeFakeProc({
          onPrompt: async () => {
            opts.onUpdate?.("acp-p-1", { sessionUpdate: "session_info_update", title: "First Topic" })
            opts.onUpdate?.("acp-p-1", { sessionUpdate: "session_info_update", title: "Second Topic" })
            return { stopReason: "end_turn" }
          },
        })
        return procRef
      },
    })

    // Turn 1: stale "First Topic" is dropped while "Second Topic" wins as the primary title
    await runTurn(bridge, "ses-title-1", [userMsg("hello")])
    await waitFor(() => updates.length === 1)
    resolvers[0]?.({ text: "第一个过时主题" })
    await new Promise((r) => setTimeout(r, 30))

    // Subsequent update #1 -> appended as `: <subtitle>`
    onUpdateFn?.("acp-p-1", { sessionUpdate: "session_info_update", title: "已经中文标题" })
    await waitFor(() => updates.length === 2)

    // Subsequent update #2 -> replaces previous subtitle without stacking colons
    onUpdateFn?.("acp-p-1", { sessionUpdate: "session_info_update", title: "第三个阶段进展" })
    await waitFor(() => updates.length === 3)

    expect(updates).toEqual([
      { sessionID: "ses-title-1", title: "第二个中文主题" },
      { sessionID: "ses-title-1", title: "第二个中文主题: 已经中文标题" },
      { sessionID: "ses-title-1", title: "第二个中文主题: 第三个阶段进展" },
    ])

    // In-flight title update is cancelled by resetSession
    updates.length = 0
    resolvers = []
    const slowCtx = makeMockCtx({
      models: [{ providerID: "gateway", id: "free-flash", cost: [] }],
      generateText: () => new Promise((resolve) => resolvers.push(resolve)),
      onSessionUpdate: (u) => updates.push(u),
    })
    const slowBridge = new SessionBridgeManager(slowCtx, "/tmp/acp-test-dir", undefined, {
      titleOptions: { enabled: true },
      createProc: (opts) =>
        makeFakeProc({
          onPrompt: async () => {
            opts.onUpdate?.("acp-p-1", { sessionUpdate: "session_info_update", title: "Pending Reset" })
            return { stopReason: "end_turn" }
          },
        }),
    })
    await runTurn(slowBridge, "ses-title-2", [userMsg("hi")])
    await slowBridge.resetSession("ses-title-2")
    resolvers[0]?.({ text: "不应写入" })
    await new Promise((r) => setTimeout(r, 30))
    expect(updates).toEqual([])

    // Missing ctx.experimental.generate falls back to raw title on first naming, then appends `: <subtitle>`
    const rawTitles: Record<string, string | undefined> = {}
    const rawUpdates: Array<{ sessionID: string; title?: string }> = []
    let rawOnUpdate: ((sid: string, u: any) => void) | undefined
    const noGenCtx = makeMockCtx({
      sessionTitles: rawTitles,
      onSessionUpdate: (u) => {
        rawUpdates.push(u)
        if (u.title !== undefined) rawTitles[u.sessionID] = u.title
      },
    })
    const noGenBridge = new SessionBridgeManager(noGenCtx, "/tmp/acp-test-dir", undefined, {
      createProc: (opts) => {
        rawOnUpdate = opts.onUpdate
        return makeFakeProc({
          onPrompt: async () => {
            opts.onUpdate?.("acp-p-1", { sessionUpdate: "session_info_update", title: "Raw English Title" })
            return { stopReason: "end_turn" }
          },
        })
      },
    })
    await runTurn(noGenBridge, "ses-title-3", [userMsg("hi")])
    await waitFor(() => rawUpdates.length === 1)
    rawOnUpdate?.("acp-p-1", { sessionUpdate: "session_info_update", title: "Follow Up Task" })
    await waitFor(() => rawUpdates.length === 2)
    expect(rawUpdates).toEqual([
      { sessionID: "ses-title-3", title: "Raw English Title" },
      { sessionID: "ses-title-3", title: "Raw English Title: Follow Up Task" },
    ])
  })

  test("session_info_update handles provisional first-message titles, `[topic]` prefixes, manual renames, restart persistence, and session.get failure", async () => {
    // 1) Provisional auto-derived first-message title -> replaced on first naming, then `: subtitle`
    const provTitles: Record<string, string | undefined> = {
      "ses-prov-1": "帮我改下插件不要动态改名",
    }
    noteAutoDerivedTitle("帮我改下插件不要动态改名", "ses-prov-1")
    const provUpdates: Array<{ sessionID: string; title?: string }> = []
    const sharedStorage: Record<string, unknown> = {}
    const provCtx = makeMockCtx({
      initialStorage: sharedStorage,
      models: [{ providerID: "gateway", id: "free-flash", cost: [] }],
      sessionTitles: provTitles,
      generateText: ({ prompt }) => {
        if (prompt.includes("First Naming")) return { text: "插件标题改造" }
        if (prompt.includes("Second Step")) return { text: "补充单测" }
        if (prompt.includes("After Restart")) return { text: "宿主机部署验证" }
        return { text: "其他标题" }
      },
      onSessionUpdate: (u) => {
        provUpdates.push(u)
        if (u.title !== undefined) provTitles[u.sessionID] = u.title
      },
    })
    let provOnUpdate: ((sid: string, u: any) => void) | undefined
    const provBridge1 = new SessionBridgeManager(provCtx, "/tmp/acp-test-dir", undefined, {
      titleOptions: { enabled: true },
      createProc: (opts) => {
        provOnUpdate = opts.onUpdate
        return makeFakeProc({
          onPrompt: async () => {
            opts.onUpdate?.("acp-p-1", { sessionUpdate: "session_info_update", title: "First Naming" })
            return { stopReason: "end_turn" }
          },
        })
      },
    })
    await runTurn(provBridge1, "ses-prov-1", [userMsg("帮我改下插件不要动态改名")])
    await waitFor(() => provUpdates.length === 1)
    expect(provUpdates[0]).toEqual({ sessionID: "ses-prov-1", title: "插件标题改造" })

    provOnUpdate?.("acp-p-1", { sessionUpdate: "session_info_update", title: "Second Step" })
    await waitFor(() => provUpdates.length === 2)
    expect(provUpdates[1]).toEqual({ sessionID: "ses-prov-1", title: "插件标题改造: 补充单测" })
    expect(provCtx._store.get("antigravity-acp:title-state:ses-prov-1")).toEqual({
      lastRawTitle: "Second Step",
      lastSubtitle: "补充单测",
    })

    // Simulate plugin reload / server restart: re-emitting the same rawTitle ("Second Step")
    // is skipped immediately without calling translate or session.update; a new rawTitle
    // replaces the previous subtitle while preserving `[工具] ` prepended by organizer
    provTitles["ses-prov-1"] = "[工具] 插件标题改造: 补充单测"
    let translateCallsAfterRestart = 0
    const provCtxAfterRestart = makeMockCtx({
      initialStorage: Object.fromEntries(provCtx._store.entries()),
      models: [{ providerID: "gateway", id: "free-flash", cost: [] }],
      sessionTitles: provTitles,
      generateText: ({ prompt }) => {
        translateCallsAfterRestart++
        if (prompt.includes("After Restart")) return { text: "宿主机部署验证" }
        return { text: "其他标题" }
      },
      onSessionUpdate: (u) => {
        provUpdates.push(u)
        if (u.title !== undefined) provTitles[u.sessionID] = u.title
      },
    })
    let provBridge2OnUpdate: ((sid: string, u: any) => void) | undefined
    const provBridge2 = new SessionBridgeManager(provCtxAfterRestart, "/tmp/acp-test-dir", undefined, {
      titleOptions: { enabled: true },
      createProc: (opts) => {
        provBridge2OnUpdate = opts.onUpdate
        return makeFakeProc({
          onPrompt: async () => {
            opts.onUpdate?.("acp-p-1", { sessionUpdate: "session_info_update", title: "Second Step" })
            return { stopReason: "end_turn" }
          },
        })
      },
    })
    await runTurn(provBridge2, "ses-prov-1", [userMsg("continue same")])
    await new Promise((r) => setTimeout(r, 40))
    expect(translateCallsAfterRestart).toBe(0)
    expect(provUpdates.length).toBe(2)

    provBridge2OnUpdate?.("acp-p-1", { sessionUpdate: "session_info_update", title: "After Restart" })
    await waitFor(() => provUpdates.length === 3)
    expect(provUpdates[2]).toEqual({
      sessionID: "ses-prov-1",
      title: "[工具] 插件标题改造: 宿主机部署验证",
    })
    expect(provCtxAfterRestart._store.get("antigravity-acp:title-state:ses-prov-1")).toEqual({
      lastRawTitle: "After Restart",
      lastSubtitle: "宿主机部署验证",
    })

    // deleteSession cleans up stored title state
    await provBridge2.deleteSession("ses-prov-1")
    expect(provCtxAfterRestart._store.has("antigravity-acp:title-state:ses-prov-1")).toBe(false)

    // 2) Established `[topic]` title, manual rename in flight, and duplicate subtitle guard
    const titles: Record<string, string | undefined> = {
      "ses-pfx-1": "[工具] CLI 界面简化",
    }
    const updates: Array<{ sessionID: string; title?: string }> = []
    let resolveTranslate: ((val: { text: string }) => void) | undefined
    const ctx = makeMockCtx({
      models: [{ providerID: "gateway", id: "free-flash", cost: [] }],
      sessionTitles: titles,
      generateText: ({ prompt }) => {
        if (prompt.includes("Delayed Rename")) {
          return new Promise<{ text: string }>((r) => {
            resolveTranslate = r
          })
        }
        return { text: "分享按钮交互问题" }
      },
      onSessionUpdate: (u) => {
        updates.push(u)
        if (u.title !== undefined) titles[u.sessionID] = u.title
      },
    })

    let onUpdateFn: ((sid: string, u: any) => void) | undefined
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      titleOptions: { enabled: true },
      createProc: (opts) => {
        onUpdateFn = opts.onUpdate
        return makeFakeProc({
          onPrompt: async () => {
            opts.onUpdate?.("acp-p-1", {
              sessionUpdate: "session_info_update",
              title: "Share plus button interaction issue",
            })
            return { stopReason: "end_turn" }
          },
        })
      },
    })

    await runTurn(bridge, "ses-pfx-1", [userMsg("hello")])
    await waitFor(() => updates.length === 1)
    expect(updates[0]).toEqual({
      sessionID: "ses-pfx-1",
      title: "[工具] CLI 界面简化: 分享按钮交互问题",
    })

    // Re-emitting equivalent Chinese subtitle produces identical final title -> skipped
    onUpdateFn?.("acp-p-1", { sessionUpdate: "session_info_update", title: "分享按钮交互问题" })
    await new Promise((r) => setTimeout(r, 30))
    expect(updates.length).toBe(1)

    // Incoming title with `[OC] ` prefix strips the tag on subtitle and keeps original `[工具] ` primary
    onUpdateFn?.("acp-p-1", { sessionUpdate: "session_info_update", title: "[OC] 新副标题" })
    await waitFor(() => updates.length === 2)
    expect(updates[1]).toEqual({
      sessionID: "ses-pfx-1",
      title: "[工具] CLI 界面简化: 新副标题",
    })

    // User manually renames while translate() is in flight -> manual title becomes new primary
    onUpdateFn?.("acp-p-1", { sessionUpdate: "session_info_update", title: "Delayed Rename Topic" })
    await waitFor(() => resolveTranslate !== undefined)
    titles["ses-pfx-1"] = "[Web] 手动改过的标题"
    resolveTranslate?.({ text: "延迟翻译副标题" })
    await waitFor(() => updates.length === 3)
    expect(updates[2]).toEqual({
      sessionID: "ses-pfx-1",
      title: "[Web] 手动改过的标题: 延迟翻译副标题",
    })

    // 3) Translator SAME sentinel skips update while keeping cache isolated per primary title
    const sameUpdates: Array<{ sessionID: string; title?: string }> = []
    const samePrompts: string[] = []
    const sameCtx = makeMockCtx({
      models: [{ providerID: "gateway", id: "free-flash", cost: [] }],
      sessionTitles: { "ses-same-1": "[工具] 部署与更新版本" },
      generateText: ({ prompt }) => {
        samePrompts.push(prompt)
        if (prompt.includes("已有会话主标题为：部署与更新版本") && prompt.includes("Deploy and Update Version")) {
          return { text: "SAME." }
        }
        return { text: "部署与更新版本" }
      },
      onSessionUpdate: (u) => sameUpdates.push(u),
    })
    const sameBridge = new SessionBridgeManager(sameCtx, "/tmp/acp-test-dir", undefined, {
      titleOptions: { enabled: true },
      createProc: (opts) =>
        makeFakeProc({
          onPrompt: async () => {
            opts.onUpdate?.("acp-p-1", {
              sessionUpdate: "session_info_update",
              title: "Deploy and Update Version",
            })
            return { stopReason: "end_turn" }
          },
        }),
    })
    await runTurn(sameBridge, "ses-same-1", [userMsg("continue")])
    await new Promise((r) => setTimeout(r, 40))
    expect(samePrompts.length).toBe(1)
    expect(samePrompts[0]).toContain("已有会话主标题为：部署与更新版本")
    expect(sameUpdates).toEqual([])
    expect(sameCtx._store.get("antigravity-acp:title-state:ses-same-1")).toEqual({
      lastRawTitle: "Deploy and Update Version",
    })

    // 4) session.get failure -> bails out without overwriting blindly
    const failUpdates: Array<{ sessionID: string; title?: string }> = []
    const failCtx = makeMockCtx({
      failSessionGet: true,
      onSessionUpdate: (u) => failUpdates.push(u),
    })
    const failBridge = new SessionBridgeManager(failCtx, "/tmp/acp-test-dir", undefined, {
      createProc: (opts) =>
        makeFakeProc({
          onPrompt: async () => {
            opts.onUpdate?.("acp-p-1", { sessionUpdate: "session_info_update", title: "中文回退标题" })
            return { stopReason: "end_turn" }
          },
        }),
    })
    await runTurn(failBridge, "ses-pfx-2", [userMsg("hi")])
    await new Promise((r) => setTimeout(r, 40))
    expect(failUpdates).toEqual([])
  })

  test("computePromptPrefixFingerprint and hasCompactionMarker handle normal, tool, and compacted histories", () => {
    const p1 = computePromptPrefixFingerprint([userMsg("q1")])
    expect(p1.prefixMessageCount).toBe(0)
    expect(p1.acpAssistantCount).toBe(0)
    expect(p1.fingerprint).toBe("")

    const p2a = computePromptPrefixFingerprint([userMsg("q1"), acpAssistantMsg("a1"), userMsg("q2-first")])
    const p2b = computePromptPrefixFingerprint([userMsg("q1"), acpAssistantMsg("a1"), userMsg("q2-edited")])
    expect(p2a.prefixMessageCount).toBe(2)
    expect(p2a.acpAssistantCount).toBe(1)
    expect(p2a.fingerprint).toBe(p2b.fingerprint)

    expect(
      hasCompactionMarker([userMsg("[Prior conversation summary]\nCompacted"), userMsg("q3")]),
    ).toBe(true)
    expect(hasCompactionMarker([userMsg("q1"), acpAssistantMsg("a1"), userMsg("q2")])).toBe(false)
  })

  test("revert checkpoints: fork pre-turn, redo preserves session, commit resumes fork, fallback & Turn-1 reset", async () => {
    const cleanedBatches: string[][] = []
    const procs: any[] = []
    const failResumeIds = new Set<string>()
    const ctx = makeMockCtx()

    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      revertCheckpointsEnabled: true,
      cleanConversations: (ids) => {
        cleanedBatches.push([...ids])
      },
      createProc: () => {
        const p = makeFakeProc({ idSuffix: `${procs.length}`, failResumeIds })
        procs.push(p)
        return p
      },
    })

    // Turn 1: no prior prefix -> no fork
    await runTurn(bridge, "ses-rev", [userMsg("turn 1")])
    expect(procs[0]._state.forkCalls).toBe(0)

    // Turn 2: forks before prompt & closes fork immediately
    await runTurn(bridge, "ses-rev", [userMsg("turn 1"), acpAssistantMsg("ans 1"), userMsg("turn 2")])
    expect(procs[0]._state.forkCalls).toBe(1)
    expect(procs[0]._state.closeCalls).toContain("fork-0-1-from-acp-0-1")

    // Staged -> Cleared (Undo then Redo): must NOT touch session, continues Turn 3 on acp-0-1
    bridge.markRevertStaged("ses-rev")
    bridge.clearRevertStaged("ses-rev")
    await runTurn(bridge, "ses-rev", [
      userMsg("turn 1"),
      acpAssistantMsg("ans 1"),
      userMsg("turn 2"),
      acpAssistantMsg("ans 2"),
      userMsg("turn 3"),
    ])
    expect(procs[0]._state.prompts.at(-1)?.sid).toBe("acp-0-1")
    expect(procs[0]._state.forkCalls).toBe(2)

    // Revert back before Turn 2: staged + committed -> closes acp-0-1, resumes fork-0-1 on SAME proc, sends thin prompt
    bridge.markRevertStaged("ses-rev")
    await bridge.markRevertCommitted("ses-rev")
    await runTurn(bridge, "ses-rev", [
      userMsg("turn 1"),
      acpAssistantMsg("ans 1"),
      userMsg("turn 2 revised"),
    ])
    expect(procs.length).toBe(1)
    expect(procs[0]._state.closeCalls).toContain("acp-0-1")
    expect(procs[0]._state.resumeCalls).toContain("fork-0-1-from-acp-0-1")
    expect(procs[0]._state.prompts.at(-1)?.sid).toBe("fork-0-1-from-acp-0-1")
    expect(procs[0]._state.prompts.at(-1)?.prompt).toEqual([{ type: "text", text: "turn 2 revised" }])
    // Unused newer fork (fork-0-2) was cleaned; target fork (fork-0-1) and acp-0-1 were NOT cleaned!
    expect(cleanedBatches.flat()).toEqual(["fork-0-2-from-acp-0-1"])

    // Also forks again before Turn 2 revised (fork-0-3) so subsequent revert still works!
    expect(procs[0]._state.forkCalls).toBe(3)

    // Truncation fallback without revert events (e.g. post-restart or missed event): also detects and handles
    failResumeIds.add("fork-0-3-from-fork-0-1-from-acp-0-1")
    await runTurn(bridge, "ses-rev", [
      userMsg("turn 1"),
      acpAssistantMsg("ans 1"),
      userMsg("turn 2 revised"),
      acpAssistantMsg("ans 2 revised"),
      userMsg("turn 3"),
    ])
    // Now truncate acpAssistantCount from 2 -> 1 without calling markRevertCommitted:
    // fork-0-3 fails resume -> falls back to fresh newSession with plain-text handoff!
    await runTurn(bridge, "ses-rev", [
      userMsg("turn 1"),
      acpAssistantMsg("ans 1"),
      userMsg("turn 2 third try"),
    ])
    const fallbackPrompt = procs[0]._state.prompts.at(-1)?.prompt ?? []
    expect(fallbackPrompt.some((b: any) => String(b.text).includes("Historical conversation context"))).toBe(true)

    // Revert all the way to Turn 1 (prefixMessageCount === 0): resets to empty fresh session with thin prompt
    await bridge.markRevertCommitted("ses-rev")
    await runTurn(bridge, "ses-rev", [userMsg("turn 1 fresh")])
    expect(procs[0]._state.prompts.at(-1)?.prompt).toEqual([{ type: "text", text: "turn 1 fresh" }])

    // Compaction summary reduces acpAssistantCount without triggering revert reset
    const beforeCompactNewCalls = procs[0]._state.newSessionCalls
    await runTurn(bridge, "ses-rev", [
      userMsg("turn 1 fresh"),
      acpAssistantMsg("ans 1"),
      acpAssistantMsg("ans 2"),
      userMsg("pre-compact"),
    ])
    const prevSid = procs[0]._state.prompts.at(-1)?.sid
    await runTurn(bridge, "ses-rev", [
      userMsg("[Prior conversation summary]\nCompacted turns"),
      userMsg("post-compact"),
    ])
    expect(procs[0]._state.prompts.at(-1)?.sid).toBe(prevSid)
    expect(procs[0]._state.newSessionCalls).toBe(beforeCompactNewCalls)
  })

  test("subagent skips fork and checkpoint cap evicts oldest forks cleanly", async () => {
    const cleanedBatches: string[][] = []
    const ctx = makeMockCtx({ subagentIds: new Set(["ses-sub"]) })
    const procs: any[] = []
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      revertCheckpointsEnabled: true,
      cleanConversations: (ids) => {
        cleanedBatches.push([...ids])
      },
      createProc: () => {
        const p = makeFakeProc({ idSuffix: `${procs.length}` })
        procs.push(p)
        return p
      },
    })

    // Subagent skips fork
    await runTurn(bridge, "ses-sub", [userMsg("s1")])
    await runTurn(bridge, "ses-sub", [userMsg("s1"), acpAssistantMsg("a1"), userMsg("s2")])
    expect(procs[0]._state.forkCalls).toBe(0)

    // Main session exceeds MAX_REVERT_CHECKPOINTS -> evicts oldest forks
    const history: any[] = [userMsg("m0")]
    await runTurn(bridge, "ses-cap", history)
    for (let i = 1; i <= MAX_REVERT_CHECKPOINTS + 2; i++) {
      history.push(acpAssistantMsg(`a${i - 1}`), userMsg(`m${i}`))
      await runTurn(bridge, "ses-cap", history)
    }
    expect(procs[1]._state.forkCalls).toBe(MAX_REVERT_CHECKPOINTS + 2)
    expect(cleanedBatches.flat().length).toBe(2)

    // Checkpoint miss falls back cleanly to softResetForHandoff (plain-text handoff)
    await bridge.markRevertCommitted("ses-cap")
    await runTurn(bridge, "ses-cap", [
      userMsg("unseen-old-prefix"),
      acpAssistantMsg("old-ans"),
      userMsg("retry-after-miss"),
    ])
    const missPrompt = procs[1]._state.prompts.at(-1)?.prompt ?? []
    expect(missPrompt.some((b: any) => String(b.text).includes("unseen-old-prefix"))).toBe(true)
  })

  test("pre-turn forkSession checkpoints are disabled by default and revert falls back cleanly to handoff", async () => {
    const ctx = makeMockCtx()
    const procs: any[] = []
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      createProc: () => {
        const p = makeFakeProc({ idSuffix: `${procs.length}` })
        procs.push(p)
        return p
      },
    })

    await runTurn(bridge, "ses-def", [userMsg("turn 1")])
    await runTurn(bridge, "ses-def", [userMsg("turn 1"), acpAssistantMsg("ans 1"), userMsg("turn 2")])
    await runTurn(bridge, "ses-def", [
      userMsg("turn 1"),
      acpAssistantMsg("ans 1"),
      userMsg("turn 2"),
      acpAssistantMsg("ans 2"),
      userMsg("turn 3"),
    ])
    // Zero pre-turn forkSession calls by default!
    expect(procs[0]._state.forkCalls).toBe(0)

    // Reverting still works cleanly via softResetForHandoff (plain-text handoff)
    bridge.markRevertStaged("ses-def")
    await bridge.markRevertCommitted("ses-def")
    await runTurn(bridge, "ses-def", [
      userMsg("turn 1"),
      acpAssistantMsg("ans 1"),
      userMsg("turn 2 revised"),
    ])
    expect(procs[0]._state.forkCalls).toBe(0)
    const handoffPrompt = procs[0]._state.prompts.at(-1)?.prompt ?? []
    expect(handoffPrompt.some((b: any) => String(b.text).includes("Historical conversation context"))).toBe(true)
    expect(handoffPrompt.some((b: any) => String(b.text).includes("turn 2 revised"))).toBe(true)
  })
})
