import { describe, expect, test } from "bun:test"
import { isTerminalToolStatus } from "../src/bridge-policy.js"
import {
  buildElicitationAnswerContent,
  parseElicitationQuestions,
} from "../src/elicitation-bridge.js"
import { SessionInteractionController } from "../src/interaction-controller.js"
import { AcpSessionLifecycleCoordinator } from "../src/session-lifecycle.js"
import { createActiveTurn } from "../src/turn-runtime.js"
import { AcpUpdateStreamReducer } from "../src/update-stream-reducer.js"
import { AcpWorkerPool } from "../src/worker-pool.js"

describe("v1.14.0 Deep-Module Cross-Boundary Seam Hardening", () => {
  test("isTerminalToolStatus aligns with AcpProcess (rejected, canceled, case-insensitive) and unblocks steering & MCP flushes", () => {
    expect(isTerminalToolStatus("completed")).toBe(true)
    expect(isTerminalToolStatus("COMPLETED")).toBe(true)
    expect(isTerminalToolStatus("rejected")).toBe(true)
    expect(isTerminalToolStatus("canceled")).toBe(true)
    expect(isTerminalToolStatus("cancelled")).toBe(true)
    expect(isTerminalToolStatus("failed")).toBe(true)
    expect(isTerminalToolStatus("in_progress")).toBe(false)

    let steerRequested = 0
    const reducer = new AcpUpdateStreamReducer({
      onSessionInfoTitleUpdate: () => {},
      noteModelContextSize: () => {},
      canRedirectSudoToSecret: () => undefined,
      requestSteerYield: () => {
        steerRequested++
      },
      tripCircuitBreaker: () => ({ until: 0, reason: "" }),
      markIntentionalDispose: () => {},
      removeStoredSessionId: () => {},
      persistCommittedTurnCount: () => {},
      markSessionIdle: () => {},
      notifySessionChanged: () => {},
    })

    const turn = createActiveTurn(true)
    const session: any = {
      sessionID: "ses-term-status",
      lastError: null,
      activeTurn: turn,
    }

    // 1. Native tool starts, then gets "rejected" -> must clear activeNativeTools and trigger pending steer!
    reducer.handleAcpUpdate(session, {
      sessionUpdate: "tool_call",
      toolCallId: "tc-rej",
      name: "run_command",
      status: "in_progress",
      rawInput: { CommandLine: "rm -rf /tmp/x" },
    })
    expect(turn.activeNativeTools.has("tc-rej")).toBe(true)

    reducer.handleAcpUpdate(session, {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-rej",
      status: "rejected",
      rawOutput: { message: "Permission denied by user" },
    })
    expect(turn.activeNativeTools.size).toBe(0)
    expect(steerRequested).toBe(1)

    const rejResult = turn.bufferedParts.find(
      (p: any) => p.type === "tool-result" && p.toolCallId === "tc-rej",
    ) as any
    expect(rejResult).toBeDefined()
    expect(rejResult.isError).toBe(true)

    // 2. Native tool finishing with uppercase "COMPLETED" -> terminal & isError: false
    reducer.handleAcpUpdate(session, {
      sessionUpdate: "tool_call",
      toolCallId: "tc-ok",
      name: "read_file",
      status: "in_progress",
      rawInput: { Path: "README.md" },
    })
    reducer.handleAcpUpdate(session, {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-ok",
      status: "COMPLETED",
      rawOutput: "ok",
    })
    expect(turn.activeNativeTools.size).toBe(0)
    const okResult = turn.bufferedParts.find(
      (p: any) => p.type === "tool-result" && p.toolCallId === "tc-ok",
    ) as any
    expect(okResult).toBeDefined()
    expect(okResult.isError).toBe(false)
  })

  test("resetSession still disposes proc, clears session state, checkpoints, and storage when closeSession throws", async () => {
    let disposed = 0
    let removedSid = ""
    let checkpointsCleared = 0
    let markedIntentional = false

    const lifecycle = new AcpSessionLifecycleCoordinator({
      defaultCwd: "/tmp/acp-v1140",
      promptInactivityTimeoutMs: 10_000,
      isDisposed: () => false,
      getSession: () => undefined,
      fetchHostSessionMetadata: async () => undefined,
      ensureMcpServerForSession: async () => ({
        type: "http",
        name: "oc",
        url: "http://127.0.0.1:1/mcp/s1",
      }),
      claimWarmSpare: async () => undefined,
      createProc: () => {
        throw new Error("unused")
      },
      registerProc: () => {},
      markIntentionalDispose: () => {
        markedIntentional = true
      },
      unregisterProc: () => {},
      isIntentionallyDisposed: () => false,
      clearIdleTracking: () => {},
      handleSessionUpdate: () => {},
      handlePermissionRequest: async () => ({ outcome: "cancelled" }),
      handleElicitationCreate: async () => ({ action: "cancel" }),
      handleInterrupt: async () => {},
      resolveWireAcpMode: () => "auto",
      getModels: () => [],
      adoptLiveSessionModels: () => {},
      getStoredSessionId: async () => undefined,
      setStoredSessionId: async () => {},
      removeStoredSessionId: async (sid) => {
        removedSid = sid
      },
      loadCheckpoints: async () => [],
      clearCheckpoints: async () => {
        checkpointsCleared++
      },
      notifySessionChanged: () => {},
    })

    const wedgedProc: any = {
      isClosed: false,
      closeSession: async () => {
        throw new Error("EPIPE wedged stdin")
      },
      dispose: async () => {
        disposed++
      },
    }
    const session: any = {
      sessionID: "ses-wedged-reset",
      cwd: "/tmp/acp-v1140",
      mode: "auto",
      codeModeEnabled: true,
      proc: wedgedProc,
      procCwd: "/tmp/acp-v1140",
      acpSessionId: "acp-wedged-1",
      acpToolsSignature: "code:abc",
      lastModelId: "claude-sonnet",
      lastModeApplied: "auto",
      lastError: "old error",
      startGeneration: 1,
    }

    await lifecycle.resetSession(session, "ses-wedged-reset")
    expect(markedIntentional).toBe(true)
    expect(disposed).toBe(1)
    expect(removedSid).toBe("ses-wedged-reset")
    expect(checkpointsCleared).toBe(1)
    expect(session.proc).toBeUndefined()
    expect(session.acpSessionId).toBeUndefined()
    expect(session.lastModelId).toBeUndefined()
    expect(session.acpToolsSignature).toBeUndefined()
    expect(session.lastError).toBeNull()
  })

  test("buildElicitationAnswerContent accepts choice const IDs and handleElicitationCreate rejects prototype-inherited question tool", async () => {
    const questions = parseElicitationQuestions({
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: {
          q1: {
            type: "string",
            title: "Choose target runtime",
            oneOf: [
              { const: "bun_runtime", title: "Bun (Recommended)" },
              { const: "node_runtime", title: "Node.js 22" },
            ],
          },
          q1_other: { type: "string" },
        },
      },
    })!
    expect(questions).toHaveLength(1)
    expect(buildElicitationAnswerContent(questions, [["bun_runtime"]])).toEqual({
      q1: "bun_runtime",
    })
    expect(buildElicitationAnswerContent(questions, [["Node.js 22"]])).toEqual({
      q1: "node_runtime",
    })

    const controller = new SessionInteractionController({
      platform: "linux",
      isDisposed: () => false,
      assertPermission: async () => {},
      scheduleFlushToolCalls: () => {},
      attachTurnPromptLifecycle: () => {},
      requestSteerYield: () => {},
      dispatchPromotedContinuationSteer: () => {},
      finalizeTurnStop: () => {},
    })

    const inheritedTools = Object.create({
      question: { description: "inherited", input: {} },
    })
    const fakeSession: any = {
      sessionID: "ses-proto",
      mode: "auto",
      codeModeEnabled: true,
      activeTurn: createActiveTurn(),
      contextSnapshot: {
        agent: "build",
        tools: inheritedTools,
        mcpSafeToOriginal: new Map(),
      },
    }
    await expect(
      controller.handleElicitationCreate(fakeSession, {
        mode: "form",
        requestedSchema: { type: "object", properties: {} },
      }),
    ).rejects.toThrow(/question tool is unavailable/i)
  })

  test("AcpWorkerPool marks failed warm-spare procs as intentionally disposed before tearing them down", async () => {
    let createdProc: any
    const pool = new AcpWorkerPool({
      defaultCwd: "/tmp/acp-v1140",
      promptInactivityTimeoutMs: 10_000,
      createProc: () => {
        createdProc = {
          isClosed: false,
          initialize: async () => {
            throw new Error("init failed")
          },
          authenticate: async () => ({}),
          dispose: async () => {},
        }
        return createdProc
      },
      getSession: () => undefined,
      onSessionUpdate: () => {},
      onPermissionRequest: async () => ({ outcome: "cancelled" }),
      onElicitationCreate: async () => ({ action: "cancel" }),
      onClaimedProcExit: () => {},
      onSessionStateChanged: () => {},
      onAfterIdleEvict: () => {},
      isDisposed: () => false,
    })

    await pool.ensureWarmSpare()
    expect(createdProc).toBeDefined()
    expect(pool.isIntentionallyDisposed(createdProc)).toBe(true)
    expect(pool.activeProcs.size).toBe(0)
  })
})
