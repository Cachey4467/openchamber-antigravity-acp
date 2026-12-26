import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { Effect } from "effect"
import { resetSharedCatalogForTests } from "../src/catalog-health-store.js"
import { ACP_PROVIDER_ID } from "../src/history-sanitizer.js"
import { SessionBridgeManager } from "../src/session-bridge.js"
import {
  MAX_REVERT_CHECKPOINTS,
  SessionPersistenceStore,
  TURN_COUNT_STORAGE_KEY_PREFIX,
} from "../src/session-persistence.js"
import { DynamicTitleTranslator } from "../src/title-translator.js"
import {
  abortAndClearTurnPendingState,
  closeOpenTurnBlocks,
  createActiveTurn,
  emitTurnPart,
  finishUnconfirmedNativeToolParts,
  isSteerYieldBlocked,
} from "../src/turn-runtime.js"

function makeSharedStorageCtx(sessionInfoBySid?: Record<string, any>) {
  const store = new Map<string, unknown>()
  let currentTitle = "New chat"
  return {
    _store: store,
    get _title() {
      return currentTitle
    },
    location: { directory: "/tmp/acp-v110-test" },
    storage: {
      get: (k: string) => Effect.succeed(store.get(k)),
      set: (k: string, v: unknown) => Effect.sync(() => void store.set(k, v)),
      remove: (k: string) => Effect.sync(() => void store.delete(k)),
    },
    model: { list: () => Effect.succeed([]), get: () => Effect.succeed(undefined) },
    session: {
      get: ({ sessionID }: { sessionID: string }) =>
        Effect.succeed(
          sessionInfoBySid?.[sessionID] ?? {
            id: sessionID,
            title: currentTitle,
            location: { directory: "/tmp/acp-v110-test" },
          },
        ),
      update: ({ title }: { sessionID: string; title?: string }) =>
        Effect.sync(() => {
          if (typeof title === "string") currentTitle = title
        }),
      synthetic: () => Effect.void,
    },
    permission: { assert: () => Effect.void },
  } as any
}

async function drainStream(stream: ReadableStream<any>): Promise<any[]> {
  const out: any[] = []
  const reader = stream.getReader()
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    out.push(value)
  }
  return out
}

function acpAssistantMsg(text: string): any {
  return {
    role: "assistant",
    content: [
      {
        type: "text",
        text,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      },
    ],
  }
}

function userMsg(text: string): any {
  return {
    role: "user",
    content: [{ type: "text", text }],
  }
}

describe("v1.1.0 Deep Modules (turn-runtime, session-persistence), Post-Restart Revert Detection & 3-Tier Cold Pruning", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
  })

  test("turn-runtime centralizes pending MCP call cleanup, deferred preservation, and stream block closure", () => {
    const turn = createActiveTurn(true, 3)
    expect(turn.pendingSteerYield).toBe(true)
    expect(turn.committedAssistantCountOnStop).toBe(3)

    let resolvedResult: any
    let cleanedUp = 0
    turn.pendingMcpCalls.set("call-1", {
      toolCallId: "call-1",
      mcpName: "execute",
      openCodeToolName: "execute",
      args: {},
      emittedToOpenCode: true,
      resolved: false,
      resolve: (res) => {
        resolvedResult = res
      },
      abortCleanup: () => {
        cleanedUp++
      },
    })
    turn.dispatchedCallIds.add("call-1")
    turn.deferredAskQuestions?.set("ask-1", {
      displayName: "acp_ask_question",
      status: "pending",
      rawInput: {},
    })
    turn.deferredSudoCommands?.set("sudo-1", {
      displayName: "acp_run_command",
      status: "in_progress",
      rawInput: { CommandLine: "sudo id" },
    })
    turn.deferredMcpWrappers?.set("wrap-1", {
      name: "call_mcp_tool",
      displayName: "acp_call_mcp_tool",
      status: "in_progress",
      rawInput: {},
    })
    expect(isSteerYieldBlocked(turn)).toBe(true)

    abortAndClearTurnPendingState(turn, "Turn ended", { preserveDeferredForStop: true })
    expect(resolvedResult).toEqual({
      content: [{ type: "text", text: "Turn ended" }],
      isError: true,
    })
    expect(cleanedUp).toBe(1)
    expect(turn.pendingMcpCalls.size).toBe(0)
    expect(turn.dispatchedCallIds.size).toBe(0)
    expect(turn.deferredMcpWrappers?.size).toBe(0)
    // Deferred ask/sudo preserved for finalizeTurnStop inspection
    expect(turn.deferredAskQuestions?.size).toBe(1)
    expect(turn.deferredSudoCommands?.size).toBe(1)

    abortAndClearTurnPendingState(turn, "Full abort")
    expect(turn.deferredAskQuestions?.size).toBe(0)
    expect(turn.deferredSudoCommands?.size).toBe(0)
    expect(isSteerYieldBlocked(turn)).toBe(false)

    turn.openReasoningId = "r_1"
    turn.openTextId = "t_1"
    turn.activeNativeTools.set("nat-1", "acp_read_file")
    turn.backgroundNativeTools?.set("bg-1", "acp_run_command")
    emitTurnPart(turn, { type: "text-delta", id: "t_1", delta: "hi" })
    closeOpenTurnBlocks(turn)
    finishUnconfirmedNativeToolParts(turn)

    expect(turn.bufferedParts.map((p) => p.type)).toEqual([
      "text-delta",
      "reasoning-end",
      "text-end",
      "tool-result",
      "tool-result",
    ])
    const natRes = turn.bufferedParts[3] as any
    const bgRes = turn.bufferedParts[4] as any
    expect(natRes.isError).toBe(true)
    expect(bgRes.isError).toBe(false)
    expect(bgRes.result.status).toBe("running_in_background")
  })

  test("SessionPersistenceStore persists turn counts, enforces MAX_REVERT_CHECKPOINTS ring eviction, and deduplicates raw titles", async () => {
    const ctx = makeSharedStorageCtx()
    const cleanedLeafIds: string[] = []
    const sessionState: any = { sessionID: "ses-persist-1", acpSessionId: "acp-live" }
    const translator = new DynamicTitleTranslator(ctx, { enabled: false })
    const store = new SessionPersistenceStore({
      ctx,
      titleTranslator: translator,
      cleanConversations: (ids) => {
        cleanedLeafIds.push(...ids)
      },
      isDisposed: () => false,
      isCurrentSession: (s) => s === sessionState,
    })

    await store.setSessionId("ses-persist-1", "acp-live")
    await store.persistCommittedTurnCount(sessionState, 4)
    expect(ctx._store.get(`${TURN_COUNT_STORAGE_KEY_PREFIX}ses-persist-1`)).toBe(4)

    const freshShell: any = { sessionID: "ses-persist-1" }
    expect(await store.loadCommittedTurnCount(freshShell)).toBe(4)

    for (let i = 1; i <= MAX_REVERT_CHECKPOINTS + 2; i++) {
      await store.appendCheckpoint(
        sessionState,
        { fingerprint: `fp-${i}`, acpSessionId: `fork-${i}`, createdAt: i },
        "acp-live",
      )
    }
    const loadedCps = await store.loadCheckpoints({ sessionID: "ses-persist-1" })
    expect(loadedCps).toHaveLength(MAX_REVERT_CHECKPOINTS)
    expect(loadedCps[0]?.acpSessionId).toBe("fork-3")
    expect(cleanedLeafIds).toEqual(["fork-1", "fork-2"])

    store.handleSessionInfoTitleUpdate(sessionState, " Harden ACP Transport ")
    await new Promise((r) => setTimeout(r, 20))
    expect(ctx._title).toBe("Harden ACP Transport")

    await store.removeSessionId("ses-persist-1")
    expect(await store.getSessionId("ses-persist-1")).toBeUndefined()
    expect(ctx._store.get(`${TURN_COUNT_STORAGE_KEY_PREFIX}ses-persist-1`)).toBeUndefined()
  })

  test("Post-restart Undo/Revert truncation is detected via persisted committed turn count without false positives on normal continuation", async () => {
    const ctx = makeSharedStorageCtx()
    let sessionSeq = 0
    const resumedIds: string[] = []
    const createdIds: string[] = []
    const receivedPrompts: Array<{ readonly sid: string; readonly texts: string[] }> = []

    const makeFakeProcFactory = () => ({ onUpdate }: any) =>
      ({
        isClosed: false,
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => {
          const id = `acp-sess-${++sessionSeq}`
          createdIds.push(id)
          return { sessionId: id }
        },
        resumeSession: async (p: any) => {
          resumedIds.push(p.sessionId)
          return { sessionId: p.sessionId }
        },
        setMode: async () => {},
        setModel: async () => {},
        setConfigOption: async () => {},
        closeSession: async () => {},
        notifyCancel: () => {},
        cancel: async () => true,
        prompt: async (sid: string, blocks: any[]) => {
          receivedPrompts.push({
            sid,
            texts: blocks.filter((b) => b.type === "text").map((b) => b.text),
          })
          onUpdate?.(sid, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `reply-${receivedPrompts.length}` },
          })
          return { stopReason: "end_turn" }
        },
        dispose: async () => {},
      }) as any

    // 1. Instance 1 (before OpenCode server restart): run Turn 1 and Turn 2
    const bridge1 = new SessionBridgeManager(ctx, "/tmp/acp-v110-test", undefined, {
      createProc: makeFakeProcFactory(),
    })
    const lm1 = bridge1.createLanguageModel("gemini-4-neon")

    await drainStream(
      (
        await lm1.doStream({
          prompt: [userMsg("Turn 1 question")],
          headers: { "x-opencode-session-id": "ses-restart-revert" },
        } as any)
      ).stream,
    )
    await drainStream(
      (
        await lm1.doStream({
          prompt: [
            userMsg("Turn 1 question"),
            acpAssistantMsg("reply-1"),
            userMsg("Turn 2 question"),
          ],
          headers: { "x-opencode-session-id": "ses-restart-revert" },
        } as any)
      ).stream,
    )
    expect(createdIds).toEqual(["acp-sess-1"])
    expect(ctx._store.get(`${TURN_COUNT_STORAGE_KEY_PREFIX}ses-restart-revert`)).toBe(2)
    await bridge1.disposeAll()

    // 2. Instance 2 (after server restart, NO Undo): 2 prior ACP assistant messages -> resumes acp-sess-1 cleanly!
    const bridge2 = new SessionBridgeManager(ctx, "/tmp/acp-v110-test", undefined, {
      createProc: makeFakeProcFactory(),
    })
    const lm2 = bridge2.createLanguageModel("gemini-4-neon")
    await drainStream(
      (
        await lm2.doStream({
          prompt: [
            userMsg("Turn 1 question"),
            acpAssistantMsg("reply-1"),
            userMsg("Turn 2 question"),
            acpAssistantMsg("reply-2"),
            userMsg("Turn 3 normal continuation"),
          ],
          headers: { "x-opencode-session-id": "ses-restart-revert" },
        } as any)
      ).stream,
    )
    expect(resumedIds).toEqual(["acp-sess-1"])
    expect(createdIds).toEqual(["acp-sess-1"])
    expect(ctx._store.get(`${TURN_COUNT_STORAGE_KEY_PREFIX}ses-restart-revert`)).toBe(3)
    await bridge2.disposeAll()

    // 3. Instance 3 (after another server restart + user Undid Turn 2 & Turn 3 back to Turn 1!):
    // Only 1 ACP assistant message remains (< persisted 3). Bridge MUST NOT resume stale acp-sess-1!
    const bridge3 = new SessionBridgeManager(ctx, "/tmp/acp-v110-test", undefined, {
      createProc: makeFakeProcFactory(),
    })
    const lm3 = bridge3.createLanguageModel("gemini-4-neon")
    await drainStream(
      (
        await lm3.doStream({
          prompt: [
            userMsg("Turn 1 question"),
            acpAssistantMsg("reply-1"),
            userMsg("Turn 2 replacement after post-restart undo"),
          ],
          headers: { "x-opencode-session-id": "ses-restart-revert" },
        } as any)
      ).stream,
    )
    // A fresh session acp-sess-2 was created instead of resuming un-reverted acp-sess-1,
    // seeded with the 16k plain-text handoff containing Turn 1 + replacement prompt!
    expect(createdIds).toEqual(["acp-sess-1", "acp-sess-2"])
    const lastPrompt = receivedPrompts[receivedPrompts.length - 1]!
    expect(lastPrompt.sid).toBe("acp-sess-2")
    expect(lastPrompt.texts.join("\n")).toContain("Turn 1 question")
    expect(lastPrompt.texts.join("\n")).toContain("Turn 2 replacement after post-restart undo")
    expect(ctx._store.get(`${TURN_COUNT_STORAGE_KEY_PREFIX}ses-restart-revert`)).toBe(2)
    await bridge3.disposeAll()
  })

  test("3-tier LRU cold-session pruning evicts empty probes and subagent shells before main user threads", async () => {
    const subagentMeta: Record<string, any> = {}
    for (let i = 1; i <= 20; i++) {
      subagentMeta[`ses-sub-${i}`] = {
        id: `ses-sub-${i}`,
        parentID: "ses-main-keep",
        location: { directory: "/tmp/acp-v110-test" },
      }
    }
    const ctx = makeSharedStorageCtx(subagentMeta)
    let seq = 0
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-v110-test", undefined, {
      maxIdleSessions: 1,
      maxColdSessions: 4,
      createProc: ({ onUpdate }) => {
        let closed = false
        const sid = `acp-tier-${++seq}`
        return {
          get isClosed() {
            return closed
          },
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: sid }),
          resumeSession: async (p: any) => ({ sessionId: p.sessionId }),
          setMode: async () => {},
          setModel: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => true,
          prompt: async (s: string) => {
            onUpdate?.(s, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "ok" },
            })
            return { stopReason: "end_turn" }
          },
          dispose: async () => {
            closed = true
          },
        } as any
      },
    })

    // 1. Run 2 real main user sessions, then evict their idle procs so they sit cold
    const lm = bridge.createLanguageModel("gemini-4-neon")
    for (const mainId of ["ses-main-keep", "ses-main-keep-2"]) {
      bridge.updateContextSnapshot(mainId, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Code Mode", input: { type: "object" } } },
      })
      await drainStream(
        (
          await lm.doStream({
            prompt: [userMsg("hello main")],
            headers: { "x-opencode-session-id": mainId },
          } as any)
        ).stream,
      )
      await bridge.evictIdleProc(mainId)
    }

    // 2. Flood 20 subagent turns + evictions and 20 empty context probes
    for (let i = 1; i <= 20; i++) {
      const subId = `ses-sub-${i}`
      await drainStream(
        (
          await lm.doStream({
            prompt: [userMsg(`subagent ${i}`)],
            headers: { "x-opencode-session-id": subId },
          } as any)
        ).stream,
      )
      await bridge.evictIdleProc(subId)
      bridge.updateContextSnapshot(`ses-empty-probe-${i}`, {
        systemText: "",
        agent: "explore",
        tools: {},
      })
    }

    // Both main user threads survived in memory ahead of 40 newer subagents & empty probes!
    const retainedKeys: string[] = [...(bridge as any).sessions.keys()]
    expect(retainedKeys).toContain("ses-main-keep")
    expect(retainedKeys).toContain("ses-main-keep-2")
    expect(bridge.getState("ses-main-keep").acpSessionId).toBe("acp-tier-1")
    expect(bridge.getState("ses-main-keep").relayedToolCount).toBe(1)
    expect(retainedKeys.length).toBeLessThanOrEqual(4)

    await bridge.disposeAll()
  })

  test(".github/workflows/ci.yml parses strictly as valid YAML with 3-OS matrix and extension pack check", () => {
    const ciPath = path.resolve(import.meta.dir, "..", ".github", "workflows", "ci.yml")
    const raw = fs.readFileSync(ciPath, "utf8")
    const parsed = Bun.YAML.parse(raw) as any
    expect(parsed?.name).toBe("CI")
    expect(parsed?.jobs?.check?.strategy?.matrix?.os).toEqual([
      "ubuntu-latest",
      "macos-15-intel",
      "windows-latest",
    ])
    const steps: any[] = parsed?.jobs?.check?.steps ?? []
    expect(steps.some((st) => typeof st?.run === "string" && st.run.includes("pack-extension"))).toBe(
      true,
    )
  })
})
