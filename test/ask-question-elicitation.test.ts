import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import {
  AcpProcess,
  type AcpElicitationCreateParams,
  type AcpElicitationOutcome,
  type AcpProcessOptions,
  type AcpSessionUpdate,
} from "../src/acp-client.js"
import { SessionBridgeManager } from "../src/session-bridge.js"

function makeMockCtx() {
  const store = new Map<string, unknown>()
  return {
    location: { directory: "/tmp/acp-test-dir" },
    storage: {
      get: (k: string) => Effect.succeed(store.get(k)),
      set: (k: string, v: unknown) => Effect.sync(() => void store.set(k, v)),
      remove: (k: string) => Effect.sync(() => void store.delete(k)),
    },
    session: {
      get: () => Effect.succeed({ location: { directory: "/tmp/acp-test-dir" } }),
      update: () => Effect.void,
    },
    permission: {
      assert: () => Effect.void,
    },
  } as any
}

async function readAllParts(stream: ReadableStream<any>): Promise<any[]> {
  const reader = stream.getReader()
  const parts: any[] = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  return parts
}

const QUESTION_TOOL_CATALOG = {
  question: {
    description: "Ask the user questions",
    input: { type: "object", properties: { questions: { type: "array" } } },
  },
}

const SAMPLE_ELICITATION_PARAMS: AcpElicitationCreateParams = {
  sessionId: "acp-elicit-1",
  toolCallId: "call_ask_1",
  mode: "form",
  message: "The agent has 2 questions.",
  requestedSchema: {
    type: "object",
    properties: {
      q1: {
        type: "string",
        title: "本次要去掉 cpugpu_cache_off 兼容并重提的范围是？",
        oneOf: [
          {
            const: "1",
            title:
              "(Recommended) 两组一起清理重提：debug_bus (!63/!89), cc_irq (!62/!88)",
          },
          {
            const: "2",
            title: "仅清理重提 debug_bus 组 (!63/!89)",
          },
        ],
      },
      q1_other: {
        type: "string",
        title: "Other",
        description:
          "Optional free-form answer to: 本次要去掉 cpugpu_cache_off 兼容并重提的范围是？",
      },
      q2: {
        type: "array",
        title: "Pick fruits",
        items: {
          anyOf: [
            { const: "1", title: "Apple, Red" },
            { const: "2", title: "Banana" },
          ],
        },
      },
      q2_other: {
        type: "string",
        title: "Other",
        description: "Optional free-form answer to: Pick fruits",
      },
    },
  },
}

describe("ask_question chat fallback & ACP elicitation/create", () => {
  test("chat-fallback ask_question ending in pending at end_turn does not emit an unknown tool error", async () => {
    const updates: AcpSessionUpdate[] = [
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "请确认改造范围：" },
      },
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_1011721657153956011",
        name: "ask_question",
        status: "in_progress",
        rawInput: {
          questions: [
            {
              question: "本次要去掉 cpugpu_cache_off 兼容并重提的范围是？",
              options: ["(Recommended) 两组一起清理重提", "仅清理重提 debug_bus 组"],
              is_multi_select: false,
            },
          ],
        },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "call_1011721657153956011",
        name: "ask_question",
        status: "pending",
      },
      {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: "\n本次要去掉 cpugpu_cache_off 兼容并重提的范围是？\n- [1] (Recommended) 两组一起清理重提\n- [2] 仅清理重提 debug_bus 组\n",
        },
      },
    ]

    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: ({ onUpdate }) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-chat-fallback" }),
          setModel: async () => {},
          setMode: async () => {},
          notifyCancel: () => {},
          cancel: async () => true,
          dispose: async () => {},
          prompt: async (sessionId: string) => {
            for (const u of updates) onUpdate?.(sessionId, u)
            return { stopReason: "end_turn" }
          },
        }) as any,
    })

    try {
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const { stream } = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "清理 MR" }] }],
        headers: { "x-opencode-session-id": "ses-ask-chat-fallback" },
      } as any)
      const parts = await readAllParts(stream)

      const toolErrors = parts.filter((p) => p.type === "tool-result" && p.isError)
      expect(toolErrors).toEqual([])
      const text = parts
        .filter((p) => p.type === "text-delta")
        .map((p) => p.delta)
        .join("")
      expect(text).toContain("请确认改造范围：")
      expect(text).toContain("- [1] (Recommended) 两组一起清理重提")
      expect(parts.at(-1)?.finishReason?.unified).toBe("stop")
    } finally {
      await bridge.disposeAll()
    }
  })

  test("genuine ask_question validation failure still emits acp_ask_question error tool result", async () => {
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: ({ onUpdate }) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-ask-invalid" }),
          setModel: async () => {},
          setMode: async () => {},
          notifyCancel: () => {},
          cancel: async () => true,
          dispose: async () => {},
          prompt: async (sessionId: string) => {
            onUpdate?.(sessionId, {
              sessionUpdate: "tool_call",
              toolCallId: "call_bad_ask",
              name: "ask_question",
              status: "in_progress",
              rawInput: { questions: [{ question: "Q", options: [{ label: "A" }] }] },
            })
            onUpdate?.(sessionId, {
              sessionUpdate: "tool_call_update",
              toolCallId: "call_bad_ask",
              name: "ask_question",
              status: "failed",
              rawOutput: "invalid arguments: options[0] got object, want string",
            })
            return { stopReason: "end_turn" }
          },
        }) as any,
    })

    try {
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const { stream } = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "ask" }] }],
        headers: { "x-opencode-session-id": "ses-ask-invalid" },
      } as any)
      const parts = await readAllParts(stream)

      expect(parts.filter((p) => p.type === "tool-call")).toMatchObject([
        { toolCallId: "call_bad_ask", toolName: "acp_ask_question", providerExecuted: true },
      ])
      expect(parts.filter((p) => p.type === "tool-result")).toMatchObject([
        {
          toolCallId: "call_bad_ask",
          toolName: "acp_ask_question",
          result: "invalid arguments: options[0] got object, want string",
          isError: true,
        },
      ])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("ask_question stuck in in_progress (never reached pending) at end_turn still reports unknown error", async () => {
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: ({ onUpdate }) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-ask-stuck" }),
          setModel: async () => {},
          setMode: async () => {},
          notifyCancel: () => {},
          cancel: async () => true,
          dispose: async () => {},
          prompt: async (sessionId: string) => {
            onUpdate?.(sessionId, {
              sessionUpdate: "tool_call",
              toolCallId: "call_stuck_ask",
              name: "ask_question",
              status: "in_progress",
              rawInput: { questions: [] },
            })
            return { stopReason: "end_turn" }
          },
        }) as any,
    })

    try {
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const { stream } = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "ask" }] }],
        headers: { "x-opencode-session-id": "ses-ask-stuck" },
      } as any)
      const parts = await readAllParts(stream)

      expect(parts.filter((p) => p.type === "tool-result")).toMatchObject([
        {
          toolCallId: "call_stuck_ask",
          toolName: "acp_ask_question",
          result: { status: "unknown" },
          isError: true,
        },
      ])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("elicitation/create relays to OpenCode native question tool and maps structured + text answers back", async () => {
    for (const useEventMetadata of [true, false]) {
      let capturedOutcome: AcpElicitationOutcome | undefined
      const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
        createProc: (opts: AcpProcessOptions) =>
          ({
            isClosed: false,
            initialize: async () => ({}),
            authenticate: async () => ({}),
            newSession: async () => ({ sessionId: "acp-elicit-1" }),
            setModel: async () => {},
            setMode: async () => {},
            notifyCancel: () => {},
            cancel: async () => true,
            dispose: async () => {},
            prompt: async (sessionId: string) => {
              opts.onUpdate?.(sessionId, {
                sessionUpdate: "tool_call",
                toolCallId: "call_ask_1",
                name: "ask_question",
                status: "in_progress",
                rawInput: { questions: [] },
              })
              opts.onUpdate?.(sessionId, {
                sessionUpdate: "tool_call_update",
                toolCallId: "call_ask_1",
                name: "ask_question",
                status: "pending",
              })
              capturedOutcome = await opts.onElicitationCreate!(SAMPLE_ELICITATION_PARAMS)
              opts.onUpdate?.(sessionId, {
                sessionUpdate: "tool_call_update",
                toolCallId: "call_ask_1",
                name: "ask_question",
                status: "in_progress",
              })
              opts.onUpdate?.(sessionId, {
                sessionUpdate: "tool_call_update",
                toolCallId: "call_ask_1",
                name: "ask_question",
                status: "completed",
              })
              opts.onUpdate?.(sessionId, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Received your answers." },
              })
              return { stopReason: "end_turn" }
            },
          }) as any,
      })

      try {
        const sid = `ses-elicit-${useEventMetadata}`
        bridge.updateContextSnapshot(sid, {
          systemText: "",
          agent: "orchestrator",
          tools: QUESTION_TOOL_CATALOG,
        })
        const lm = bridge.createLanguageModel("gemini-4-neon")

        // Step 1: emits OpenCode's native `question` tool call (and NO duplicate `acp_ask_question`)
        const step1 = await lm.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "ask me" }] }],
          headers: { "x-opencode-session-id": sid },
        } as any)
        const parts1 = await readAllParts(step1.stream)

        const toolCalls1 = parts1.filter((p) => p.type === "tool-call")
        expect(toolCalls1).toHaveLength(1)
        expect(toolCalls1[0].toolName).toBe("question")
        expect(toolCalls1[0].providerExecuted).toBe(false)
        expect(parts1.at(-1)?.finishReason?.unified).toBe("tool-calls")

        const questionInput = JSON.parse(toolCalls1[0].input)
        expect(questionInput.questions).toHaveLength(2)
        expect(questionInput.questions[0]).toMatchObject({
          question: "本次要去掉 cpugpu_cache_off 兼容并重提的范围是？",
          options: [
            {
              label:
                "(Recommended) 两组一起清理重提：debug_bus (!63/!89), cc_irq (!62/!88)",
              description: "",
            },
            { label: "仅清理重提 debug_bus 组 (!63/!89)", description: "" },
          ],
        })
        expect(questionInput.questions[0].header.length).toBeLessThanOrEqual(30)
        expect(questionInput.questions[1]).toMatchObject({
          question: "Pick fruits",
          multiple: true,
          options: [
            { label: "Apple, Red", description: "" },
            { label: "Banana", description: "" },
          ],
        })

        const relayedCallId = toolCalls1[0].toolCallId
        if (useEventMetadata) {
          bridge.recordQuestionToolAnswers(sid, relayedCallId, [
            ["(Recommended) 两组一起清理重提：debug_bus (!63/!89), cc_irq (!62/!88)"],
            ["Apple, Red", "Banana", "Mango"],
          ])
        }

        // Step 2: OpenCode returns the user's answers as a tool-result
        const resultText =
          'User has answered your questions: "本次要去掉 cpugpu_cache_off 兼容并重提的范围是？"="(Recommended) 两组一起清理重提：debug_bus (!63/!89), cc_irq (!62/!88)", "Pick fruits"="Apple, Red, Banana, Mango". You can now continue with the user\'s answers in mind.'
        const step2 = await lm.doStream({
          prompt: [
            { role: "user", content: [{ type: "text", text: "ask me" }] },
            {
              role: "tool",
              content: [
                {
                  type: "tool-result",
                  toolCallId: relayedCallId,
                  toolName: "question",
                  output: { type: "text", value: resultText },
                },
              ],
            },
          ],
          headers: { "x-opencode-session-id": sid },
        } as any)
        const parts2 = await readAllParts(step2.stream)

        expect(capturedOutcome).toEqual({
          action: "accept",
          content: {
            q1: "1",
            q2: ["1", "2"],
            q2_other: "Mango",
          },
        })
        expect(parts2.filter((p) => p.type === "tool-result")).toEqual([])
        const text2 = parts2
          .filter((p) => p.type === "text-delta")
          .map((p) => p.delta)
          .join("")
        expect(text2).toBe("Received your answers.")
        expect(parts2.at(-1)?.finishReason?.unified).toBe("stop")
      } finally {
        await bridge.disposeAll()
      }
    }
  })

  test("single-select custom free-form answer maps to qN_other and Unanswered leaves fields unset", async () => {
    let capturedOutcome: AcpElicitationOutcome | undefined
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: (opts: AcpProcessOptions) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-elicit-custom" }),
          setModel: async () => {},
          setMode: async () => {},
          notifyCancel: () => {},
          cancel: async () => true,
          dispose: async () => {},
          prompt: async () => {
            capturedOutcome = await opts.onElicitationCreate!(SAMPLE_ELICITATION_PARAMS)
            return { stopReason: "end_turn" }
          },
        }) as any,
    })

    try {
      const sid = "ses-elicit-custom"
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "orchestrator",
        tools: QUESTION_TOOL_CATALOG,
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const step1 = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "ask" }] }],
        headers: { "x-opencode-session-id": sid },
      } as any)
      const parts1 = await readAllParts(step1.stream)
      const callId = parts1.find((p) => p.type === "tool-call").toolCallId

      const resultText =
        'User has answered your questions: "本次要去掉 cpugpu_cache_off 兼容并重提的范围是？"="两组都要，强推原分支", "Pick fruits"="Unanswered". You can now continue with the user\'s answers in mind.'
      const step2 = await lm.doStream({
        prompt: [
          { role: "user", content: [{ type: "text", text: "ask" }] },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: callId,
                toolName: "question",
                output: { type: "text", value: resultText },
              },
            ],
          },
        ],
        headers: { "x-opencode-session-id": sid },
      } as any)
      await readAllParts(step2.stream)

      expect(capturedOutcome).toEqual({
        action: "accept",
        content: {
          q1_other: "两组都要，强推原分支",
        },
      })
    } finally {
      await bridge.disposeAll()
    }
  })

  test("Pure ACP mode or question permission denial rejects elicitation so agy falls back cleanly to chat", async () => {
    // Subcase A: Pure ACP mode (codeModeEnabled = false) -> rejects immediately
    let pureRejected = false
    const bridgePure = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: (opts: AcpProcessOptions) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-pure" }),
          setModel: async () => {},
          setMode: async () => {},
          notifyCancel: () => {},
          cancel: async () => true,
          dispose: async () => {},
          prompt: async (sessionId: string) => {
            opts.onUpdate?.(sessionId, {
              sessionUpdate: "tool_call",
              toolCallId: "call_pure",
              name: "ask_question",
              status: "in_progress",
            })
            opts.onUpdate?.(sessionId, {
              sessionUpdate: "tool_call_update",
              toolCallId: "call_pure",
              name: "ask_question",
              status: "pending",
            })
            try {
              await opts.onElicitationCreate!(SAMPLE_ELICITATION_PARAMS)
            } catch {
              pureRejected = true
              // Simulate agy acp chat fallback after -32601
              opts.onUpdate?.(sessionId, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "\nPick fruits\n- [1] Apple, Red\n" },
              })
            }
            return { stopReason: "end_turn" }
          },
        }) as any,
    })

    try {
      const sid = "ses-pure-fallback"
      await bridgePure.setCodeMode(sid, false)
      bridgePure.updateContextSnapshot(sid, {
        systemText: "",
        agent: "orchestrator",
        tools: QUESTION_TOOL_CATALOG,
      })
      const lm = bridgePure.createLanguageModel("gemini-4-neon")
      const { stream } = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "ask" }] }],
        headers: { "x-opencode-session-id": sid },
      } as any)
      const parts = await readAllParts(stream)
      expect(pureRejected).toBe(true)
      expect(parts.filter((p) => p.type === "tool-result" && p.isError)).toEqual([])
      expect(
        parts
          .filter((p) => p.type === "text-delta")
          .map((p) => p.delta)
          .join(""),
      ).toContain("- [1] Apple, Red")
    } finally {
      await bridgePure.disposeAll()
    }

    // Subcase B: OpenCode question tool returns error (e.g. Permission denied) -> rejects elicitation -> chat fallback
    let deniedRejected = false
    const bridgeDenied = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: (opts: AcpProcessOptions) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-denied" }),
          setModel: async () => {},
          setMode: async () => {},
          notifyCancel: () => {},
          cancel: async () => true,
          dispose: async () => {},
          prompt: async (sessionId: string) => {
            opts.onUpdate?.(sessionId, {
              sessionUpdate: "tool_call",
              toolCallId: "call_denied",
              name: "ask_question",
              status: "in_progress",
            })
            opts.onUpdate?.(sessionId, {
              sessionUpdate: "tool_call_update",
              toolCallId: "call_denied",
              name: "ask_question",
              status: "pending",
            })
            try {
              await opts.onElicitationCreate!({
                ...SAMPLE_ELICITATION_PARAMS,
                toolCallId: "call_denied",
              })
            } catch {
              deniedRejected = true
              opts.onUpdate?.(sessionId, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "\nFallback question text\n" },
              })
            }
            return { stopReason: "end_turn" }
          },
        }) as any,
    })

    try {
      const sid = "ses-denied-fallback"
      bridgeDenied.updateContextSnapshot(sid, {
        systemText: "",
        agent: "orchestrator",
        tools: QUESTION_TOOL_CATALOG,
      })
      const lm = bridgeDenied.createLanguageModel("gemini-4-neon")
      const step1 = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "ask" }] }],
        headers: { "x-opencode-session-id": sid },
      } as any)
      const parts1 = await readAllParts(step1.stream)
      const callId = parts1.find((p) => p.type === "tool-call").toolCallId

      const step2 = await lm.doStream({
        prompt: [
          { role: "user", content: [{ type: "text", text: "ask" }] },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: callId,
                toolName: "question",
                output: { type: "error-text", value: "Permission denied: question" },
              },
            ],
          },
        ],
        headers: { "x-opencode-session-id": sid },
      } as any)
      const parts2 = await readAllParts(step2.stream)
      expect(deniedRejected).toBe(true)
      expect(parts2.filter((p) => p.type === "tool-result" && p.isError)).toEqual([])
      expect(
        parts2
          .filter((p) => p.type === "text-delta")
          .map((p) => p.delta)
          .join(""),
      ).toContain("Fallback question text")
    } finally {
      await bridgeDenied.disposeAll()
    }
  })

  test("handleInterrupt cancels ACP session before resolving pending elicitation as cancel", async () => {
    const events: string[] = []
    let releasePrompt!: () => void
    const promptDone = new Promise<void>((r) => {
      releasePrompt = r
    })

    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: (opts: AcpProcessOptions) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-interrupt" }),
          setModel: async () => {},
          setMode: async () => {},
          notifyCancel: () => {
            events.push("cancel_session")
          },
          cancel: async () => {
            events.push("cancel_session")
            return true
          },
          dispose: async () => {},
          prompt: async () => {
            const outcome = await opts.onElicitationCreate!(SAMPLE_ELICITATION_PARAMS)
            events.push(`elicitation_${outcome.action}`)
            releasePrompt()
            return { stopReason: "cancelled" }
          },
        }) as any,
    })

    try {
      const sid = "ses-interrupt-elicit"
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "orchestrator",
        tools: QUESTION_TOOL_CATALOG,
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const step1 = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "ask" }] }],
        headers: { "x-opencode-session-id": sid },
      } as any)
      await readAllParts(step1.stream)

      await bridge.handleInterrupt(sid, "Interrupted by user")
      await promptDone

      expect(events).toEqual(["cancel_session", "elicitation_cancel"])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("concurrent native tool settles before flushing relayed question tool without deadlock", async () => {
    let capturedOutcome: AcpElicitationOutcome | undefined
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: (opts: AcpProcessOptions) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-concurrent" }),
          setModel: async () => {},
          setMode: async () => {},
          notifyCancel: () => {},
          cancel: async () => true,
          dispose: async () => {},
          prompt: async (sessionId: string) => {
            opts.onUpdate?.(sessionId, {
              sessionUpdate: "tool_call",
              toolCallId: "call_steps_1",
              name: "update_steps",
              status: "in_progress",
            })
            opts.onUpdate?.(sessionId, {
              sessionUpdate: "tool_call",
              toolCallId: "call_ask_1",
              name: "ask_question",
              status: "in_progress",
            })
            const elicitPromise = opts.onElicitationCreate!(SAMPLE_ELICITATION_PARAMS)
            setTimeout(() => {
              opts.onUpdate?.(sessionId, {
                sessionUpdate: "tool_call_update",
                toolCallId: "call_steps_1",
                status: "completed",
                rawOutput: "OK",
              })
            }, 20)
            capturedOutcome = await elicitPromise
            return { stopReason: "end_turn" }
          },
        }) as any,
    })

    try {
      const sid = "ses-concurrent"
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "orchestrator",
        tools: QUESTION_TOOL_CATALOG,
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const step1 = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "ask" }] }],
        headers: { "x-opencode-session-id": sid },
      } as any)
      const parts1 = await readAllParts(step1.stream)

      expect(parts1.filter((p) => p.type === "tool-call").map((p) => p.toolName)).toEqual([
        "acp_update_steps",
        "question",
      ])
      expect(parts1.filter((p) => p.type === "tool-result").map((p) => p.toolName)).toEqual([
        "acp_update_steps",
      ])

      const qCallId = parts1.find((p) => p.type === "tool-call" && p.toolName === "question").toolCallId
      bridge.recordQuestionToolAnswers(sid, qCallId, [
        ["仅清理重提 debug_bus 组 (!63/!89)"],
        ["Banana"],
      ])
      const step2 = await lm.doStream({
        prompt: [
          { role: "user", content: [{ type: "text", text: "ask" }] },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: qCallId,
                toolName: "question",
                output: { type: "text", value: "User has answered" },
              },
            ],
          },
        ],
        headers: { "x-opencode-session-id": sid },
      } as any)
      await readAllParts(step2.stream)
      expect(capturedOutcome).toEqual({
        action: "accept",
        content: { q1: "2", q2: ["2"] },
      })
    } finally {
      await bridge.disposeAll()
    }
  })

  test("AcpProcess advertises elicitation.form only when handler is set and replies with result or -32601", async () => {
    // Test wire behavior directly using AcpProcess private methods via a harmless `cat`-like stub
    const sent: any[] = []
    const procWithHandler = new AcpProcess({
      cwd: "/tmp",
      binaryPath: process.execPath,
      onElicitationCreate: async (params) => {
        if (params.mode === "reject") throw new Error("unavailable")
        return { action: "accept", content: { q1: "1" } }
      },
    })
    try {
      // Intercept outbound JSON-RPC writes
      ;(procWithHandler as any).write = (payload: any) => {
        sent.push(payload)
        return true
      }

      // 1. initialize() advertises elicitation.form
      const initP = procWithHandler.initialize()
      initP.catch(() => {})
      const initReq = sent.find((m) => m.method === "initialize")
      expect(initReq?.params?.clientCapabilities).toEqual({ elicitation: { form: {} } })
      ;(procWithHandler as any).handleLine(
        JSON.stringify({ jsonrpc: "2.0", id: initReq.id, result: { protocolVersion: 1 } }),
      )
      await initP

      // 2. elicitation/create resolve -> JSON-RPC result
      await (procWithHandler as any).handleServerRequest("req-1", "elicitation/create", {
        mode: "form",
      })
      expect(sent.find((m) => m.id === "req-1")).toEqual({
        jsonrpc: "2.0",
        id: "req-1",
        result: { action: "accept", content: { q1: "1" } },
      })

      // 3. elicitation/create throw -> JSON-RPC -32601 error for clean chat fallback
      await (procWithHandler as any).handleServerRequest("req-2", "elicitation/create", {
        mode: "reject",
      })
      expect(sent.find((m) => m.id === "req-2")).toEqual({
        jsonrpc: "2.0",
        id: "req-2",
        error: { code: -32601, message: "unavailable" },
      })
    } finally {
      await procWithHandler.dispose()
    }

    // Without handler: clientCapabilities stays {} and elicitation/create gets -32601
    const sentNoHandler: any[] = []
    const procNoHandler = new AcpProcess({ cwd: "/tmp", binaryPath: process.execPath })
    try {
      ;(procNoHandler as any).write = (payload: any) => {
        sentNoHandler.push(payload)
        return true
      }
      const initP = procNoHandler.initialize()
      const initReq = sentNoHandler.find((m) => m.method === "initialize")
      expect(initReq?.params?.clientCapabilities).toEqual({})
      ;(procNoHandler as any).handleLine(
        JSON.stringify({ jsonrpc: "2.0", id: initReq.id, result: { protocolVersion: 1 } }),
      )
      await initP
    } finally {
      await procNoHandler.dispose()
    }
  })

  test("warm spare claimed by session routes onElicitationCreate to the claiming session", async () => {
    let spareOpts: AcpProcessOptions | undefined
    let capturedOutcome: AcpElicitationOutcome | undefined
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: (opts: AcpProcessOptions) => {
        spareOpts = opts
        return {
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-spare-1" }),
          setModel: async () => {},
          setMode: async () => {},
          notifyCancel: () => {},
          cancel: async () => true,
          dispose: async () => {},
          prompt: async () => {
            capturedOutcome = await opts.onElicitationCreate!(SAMPLE_ELICITATION_PARAMS)
            return { stopReason: "end_turn" }
          },
        } as any
      },
    })

    try {
      await bridge.warmSession("")
      // Let background spare warm settle
      await new Promise((r) => setTimeout(r, 20))
      expect(typeof spareOpts?.onElicitationCreate).toBe("function")

      const sid = "ses-claimed-spare"
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "orchestrator",
        tools: QUESTION_TOOL_CATALOG,
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const step1 = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "ask" }] }],
        headers: { "x-opencode-session-id": sid },
      } as any)
      const parts1 = await readAllParts(step1.stream)
      const qCallId = parts1.find((p) => p.type === "tool-call")?.toolCallId
      expect(qCallId).toBeTruthy()
      bridge.recordQuestionToolAnswers(sid, qCallId, [["仅清理重提 debug_bus 组 (!63/!89)"], []])

      const step2 = await lm.doStream({
        prompt: [
          { role: "user", content: [{ type: "text", text: "ask" }] },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: qCallId,
                toolName: "question",
                output: { type: "text", value: "ok" },
              },
            ],
          },
        ],
        headers: { "x-opencode-session-id": sid },
      } as any)
      await readAllParts(step2.stream)
      expect(capturedOutcome).toEqual({
        action: "accept",
        content: { q1: "2" },
      })
    } finally {
      await bridge.disposeAll()
    }
  })
})
