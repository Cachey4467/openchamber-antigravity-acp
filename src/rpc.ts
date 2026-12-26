import { Rpc } from "@opencode/plugin/rpc"

export type AcpMode = "auto" | "accept-edits" | "default" | "plan"

export interface AcpSessionState {
  readonly sessionID: string
  readonly mode: AcpMode
  readonly codeModeEnabled: boolean
  readonly starting: boolean
  readonly acpSessionId: string | null
  readonly connected: boolean
  readonly busy: boolean
  readonly modelCount: number
  readonly relayedToolCount: number
  readonly lastError: string | null
  readonly cooldownUntil: number | null
}

export interface AcpQuotaBucket {
  readonly id: string
  readonly name: string
  readonly window: string
  readonly remainingFraction: number
  readonly remainingPercent: number
  readonly resetTime: string | null
  readonly description: string | null
}

export interface AcpQuotaGroup {
  readonly name: string
  readonly description: string | null
  readonly buckets: readonly AcpQuotaBucket[]
}

export interface AcpQuotaUsage {
  readonly ok: boolean
  readonly groups: readonly AcpQuotaGroup[]
  readonly rawText: string
  readonly error: string | null
  readonly fetchedAt: number
}

const sessionIdSchema = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
  },
  required: ["sessionID"],
  additionalProperties: false,
} as const

const stateSchema = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    mode: { type: "string", enum: ["auto", "accept-edits", "default", "plan"] },
    codeModeEnabled: { type: "boolean" },
    starting: { type: "boolean" },
    acpSessionId: { anyOf: [{ type: "string" }, { type: "null" }] },
    connected: { type: "boolean" },
    busy: { type: "boolean" },
    modelCount: { type: "number" },
    relayedToolCount: { type: "number" },
    lastError: { anyOf: [{ type: "string" }, { type: "null" }] },
    cooldownUntil: { anyOf: [{ type: "number" }, { type: "null" }] },
  },
  required: [
    "sessionID",
    "mode",
    "codeModeEnabled",
    "starting",
    "acpSessionId",
    "connected",
    "busy",
    "modelCount",
    "relayedToolCount",
    "lastError",
    "cooldownUntil",
  ],
  additionalProperties: false,
} as const

export const AcpRpc = Rpc.define({
  id: "antigravity-acp",
  methods: {
    getState: {
      input: sessionIdSchema,
      output: stateSchema,
    },
    setMode: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          mode: { type: "string", enum: ["auto", "accept-edits", "default", "plan"] },
        },
        required: ["sessionID", "mode"],
        additionalProperties: false,
      },
      output: stateSchema,
    },
    setCodeMode: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          codeModeEnabled: { type: "boolean" },
        },
        required: ["sessionID", "codeModeEnabled"],
        additionalProperties: false,
      },
      output: stateSchema,
    },
    resetSession: {
      input: sessionIdSchema,
      output: stateSchema,
    },
    warmSession: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
        },
        additionalProperties: false,
      },
      output: stateSchema,
    },
    reloadModels: {
      input: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          modelCount: { type: "number" },
        },
        required: ["modelCount"],
        additionalProperties: false,
      },
    },
    getUsage: {
      input: {
        type: "object",
        properties: {
          force: { type: "boolean" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          groups: {
            type: "array",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                description: { anyOf: [{ type: "string" }, { type: "null" }] },
                buckets: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      id: { type: "string" },
                      name: { type: "string" },
                      window: { type: "string" },
                      remainingFraction: { type: "number" },
                      remainingPercent: { type: "number" },
                      resetTime: { anyOf: [{ type: "string" }, { type: "null" }] },
                      description: { anyOf: [{ type: "string" }, { type: "null" }] },
                    },
                    required: [
                      "id",
                      "name",
                      "window",
                      "remainingFraction",
                      "remainingPercent",
                      "resetTime",
                      "description",
                    ],
                    additionalProperties: false,
                  },
                },
              },
              required: ["name", "description", "buckets"],
              additionalProperties: false,
            },
          },
          rawText: { type: "string" },
          error: { anyOf: [{ type: "string" }, { type: "null" }] },
          fetchedAt: { type: "number" },
        },
        required: ["ok", "groups", "rawText", "error", "fetchedAt"],
        additionalProperties: false,
      },
    },
  },
  events: {},
})
