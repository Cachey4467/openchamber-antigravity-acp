import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { resetSharedCatalogForTests } from "../src/catalog-health-store.js"
import {
  SessionInteractionController,
  type InteractionSession,
} from "../src/interaction-controller.js"
import { SessionBridgeManager } from "../src/session-bridge.js"

function makeStorageCtx(directory = "/tmp/acp-v150-test") {
  const store = new Map<string, unknown>()
  return {
    _store: store,
    location: { directory },
    storage: {
      get: (k: string) => Effect.succeed(store.get(k)),
      set: (k: string, v: unknown) => Effect.sync(() => void store.set(k, v)),
      remove: (k: string) => Effect.sync(() => void store.delete(k)),
    },
    model: { list: () => Effect.succeed([]), get: () => Effect.succeed(undefined) },
    session: {
      get: () => Effect.succeed(undefined),
      update: () => Effect.void,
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

const SINGLE_CHOICE_ELICITATION = {
  sessionId: "acp-elicit-v150",
  toolCallId: "call_ask_v150",
  mode: "form" as const,
  message: "Select target environment",
  requestedSchema: {
    type: "object",
    properties: {
      q1: {
        type: "string",
        title: "Target environment",
        oneOf: [
          { const: "1", title: "Staging" },
          { const: "2", title: "Production" },
        ],
      },
      q1_other: {
        type: "string",
        title: "Other",
        description: "Optional free-form answer to: Target environment",
      },
    },
  },
}

describe("v1.5.0 SessionInteractionController Deep Module & Post-Elicitation Steer Wire Ordering", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
  })

  test("deferred mid-turn user steer during elicitation/create flushes elicitation accept to agy acp BEFORE sending session/cancel", async () => {
    const ctx = makeStorageCtx()
    const wireEvents: string[] = []
    let resolvePrimary!: (res: any) => void

    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-v150-test", undefined, {
      createProc: ({ onElicitationCreate }) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-elicit-steer-1" }),
          setMode: async () => {},
          setModel: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          cancel: async () => true,
          notifyCancel: () => {
            wireEvents.push("session_cancel")
            resolvePrimary?.({ stopReason: "cancelled" })
          },
          prompt: async () => {
            // Mirrors AcpProcess.handleServerRequest: writes JSON-RPC response
            // immediately after awaiting onElicitationCreate().
            const outcome = await onElicitationCreate!(SINGLE_CHOICE_ELICITATION as any)
            wireEvents.push(`elicitation_${outcome.action}:${JSON.stringify((outcome as any).content ?? null)}`)
            return await new Promise((resolve) => {
              resolvePrimary = resolve
            })
          },
          dispose: async () => {},
        }) as any,
    })

    const sid = "ses-elicit-steer-1"
    bridge.updateContextSnapshot(sid, {
      systemText: "",
      agent: "build",
      tools: {
        question: { description: "Ask user questions", input: { type: "object", properties: {} } },
      },
    })

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const step1 = await drainStream(
      (
        await lm.doStream({
          headers: { "x-opencode-session-id": sid },
          prompt: [{ role: "user", content: [{ type: "text", text: "deploy app" }] }],
        } as any)
      ).stream,
    )
    const qCall = step1.find((p) => p.type === "tool-call" && p.toolName === "question")
    expect(qCall).toBeDefined()

    // User types a steering message while the question card is still open:
    // MUST NOT cancel before the question is answered!
    bridge.handleInboxEnqueued(sid, "msg_steer_during_q", {
      type: "user",
      delivery: "steer",
      payload: { text: "also dry-run first" },
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(wireEvents).toEqual([])

    // User submits "Staging" on the question card
    bridge.recordQuestionToolAnswers(sid, qCall.toolCallId, [["Staging"]])
    const step2 = await drainStream(
      (
        await lm.doStream({
          headers: { "x-opencode-session-id": sid },
          prompt: [
            { role: "user", content: [{ type: "text", text: "deploy app" }] },
            {
              role: "tool",
              content: [
                {
                  type: "tool-result",
                  toolCallId: qCall.toolCallId,
                  toolName: "question",
                  output: { type: "text", value: "Target environment: Staging" },
                },
              ],
            },
          ],
        } as any)
      ).stream,
    )

    // Wire invariant: elicitation accept MUST reach agy acp BEFORE session/cancel!
    expect(wireEvents).toEqual([
      'elicitation_accept:{"q1":"1"}',
      "session_cancel",
    ])
    expect(
      step2.some(
        (p) =>
          p.type === "finish" &&
          p.finishReason.unified === "stop" &&
          (p.finishReason.raw === "cancelled" || p.finishReason.raw === "steer_yield"),
      ),
    ).toBe(true)

    await bridge.disposeAll()
  })

  test("promoted continuation steer during elicitation/create flushes elicitation accept BEFORE dispatching concurrent session/prompt", async () => {
    const ctx = makeStorageCtx()
    const wireEvents: string[] = []
    let promptCalls = 0

    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-v150-test", undefined, {
      createProc: ({ onElicitationCreate, onUpdate }) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-elicit-promoted-1" }),
          setMode: async () => {},
          setModel: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => true,
          prompt: async (acpSid: string, blocks: any[]) => {
            const idx = ++promptCalls
            if (idx === 1) {
              const outcome = await onElicitationCreate!(SINGLE_CHOICE_ELICITATION as any)
              wireEvents.push(`elicitation_${outcome.action}:${(outcome as any).content?.q1}`)
              // Primary prompt finishes quickly right after receiving elicitation answer
              onUpdate?.(acpSid, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Deploying to Staging. " },
              })
              return { stopReason: "end_turn" }
            }
            wireEvents.push(`promoted_steer_prompt:${blocks.map((b) => b.text).join("|")}`)
            onUpdate?.(acpSid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Running unit tests too." },
            })
            return { stopReason: "end_turn" }
          },
          dispose: async () => {},
        }) as any,
    })

    const sid = "ses-elicit-promoted-1"
    bridge.updateContextSnapshot(sid, {
      systemText: "",
      agent: "build",
      tools: {
        question: { description: "Ask user questions", input: { type: "object", properties: {} } },
      },
    })

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const step1 = await drainStream(
      (
        await lm.doStream({
          headers: { "x-opencode-session-id": sid },
          prompt: [{ role: "user", content: [{ type: "text", text: "deploy" }] }],
        } as any)
      ).stream,
    )
    const qCall = step1.find((p) => p.type === "tool-call" && p.toolName === "question")
    expect(qCall).toBeDefined()

    // OpenCode returns Step 2 with both the question tool-result AND a promoted user steer message
    bridge.recordQuestionToolAnswers(sid, qCall.toolCallId, [["Staging"]])
    const step2 = await drainStream(
      (
        await lm.doStream({
          headers: { "x-opencode-session-id": sid },
          prompt: [
            { role: "user", content: [{ type: "text", text: "deploy" }] },
            {
              role: "tool",
              content: [
                {
                  type: "tool-result",
                  toolCallId: qCall.toolCallId,
                  toolName: "question",
                  output: { type: "text", value: "Target environment: Staging" },
                },
              ],
            },
            { role: "user", content: [{ type: "text", text: "also run unit tests" }] },
          ],
        } as any)
      ).stream,
    )

    expect(wireEvents).toEqual([
      "elicitation_accept:1",
      "promoted_steer_prompt:also run unit tests",
    ])
    const combinedText = step2
      .filter((p) => p.type === "text-delta")
      .map((p) => p.delta)
      .join("")
    expect(combinedText).toBe("Deploying to Staging. Running unit tests too.")

    await bridge.disposeAll()
  })

  test("SessionInteractionController reconciles approval/wire modes, restrictive rulesets, and relayed oc bypasses directly", async () => {
    const asserted: any[] = []
    const makeController = (platform: NodeJS.Platform) =>
      new SessionInteractionController<InteractionSession>({
        platform,
        isDisposed: () => false,
        assertPermission: async (input) => {
          asserted.push(input)
        },
        scheduleFlushToolCalls: () => {},
        attachTurnPromptLifecycle: () => {},
        requestSteerYield: () => {},
        dispatchPromotedContinuationSteer: () => {},
        finalizeTurnStop: () => {},
      })

    const linuxCtrl = makeController("linux")
    const winCtrl = makeController("win32")

    const baseSession: InteractionSession = {
      sessionID: "ses-ctrl-unit",
      mode: "auto",
      codeModeEnabled: true,
      contextSnapshot: {
        agent: "build",
        tools: {},
        mcpSafeToOriginal: new Map([["openchamber_secret", "openchamber_secret"]]),
      },
    }

    // 1. POSIX auto + openchamber_secret -> effective auto, wire accept-edits; win32 -> wire auto
    expect(linuxCtrl.resolveEffectiveMode(baseSession)).toBe("auto")
    expect(linuxCtrl.resolveWireAcpMode(baseSession)).toBe("accept-edits")
    expect(winCtrl.resolveWireAcpMode(baseSession)).toBe("auto")

    // 2. Read-only agent downgrades unpinned auto to plan (disabling sudo secret redirect)
    expect(linuxCtrl.resolveEffectiveMode(baseSession, "explore")).toBe("plan")
    expect(linuxCtrl.canRedirectSudoToSecret(baseSession, "explore")).toBeUndefined()

    // 3. Restrictive sessionPermissions override even userPinnedMode
    const askShellSession: InteractionSession = {
      ...baseSession,
      userPinnedMode: true,
      sessionPermissions: [{ action: "shell", resource: "*", effect: "ask" }],
    }
    expect(linuxCtrl.resolveEffectiveMode(askShellSession)).toBe("default")

    const denyEditSession: InteractionSession = {
      ...baseSession,
      userPinnedMode: true,
      sessionPermissions: [{ action: "edit", resource: "*", effect: "deny" }],
    }
    expect(linuxCtrl.resolveEffectiveMode(denyEditSession)).toBe("plan")

    // 4. Relayed oc MCP tool calls auto-allow immediately without calling assertPermission
    const relayedOutcome = await linuxCtrl.handlePermissionRequest(askShellSession, {
      toolCall: { name: "mcp_oc_execute", kind: "execute", title: "execute" },
      options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow" }],
    })
    expect(relayedOutcome).toEqual({ outcome: "selected", optionId: "allow_once" })
    expect(asserted.length).toBe(0)

    // 5. Non-relayed native shell tool under restrictive permissions delegates to assertPermission
    const shellOutcome = await linuxCtrl.handlePermissionRequest(askShellSession, {
      toolCall: { name: "run_command", kind: "execute", title: "ls -la" },
      options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow" }],
    })
    expect(shellOutcome).toEqual({ outcome: "selected", optionId: "allow_once" })
    expect(asserted.length).toBe(1)
    expect(asserted[0].action).toBe("shell")
  })
})
