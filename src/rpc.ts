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

export type AcpDiagnosticCheckStatus = "pass" | "warn" | "fail"

export interface AcpDiagnosticCheck {
  readonly id: string
  readonly label: string
  readonly status: AcpDiagnosticCheckStatus
  readonly detail: string
  readonly hint: string | null
}

export interface AcpDiagnosticsReport {
  readonly ok: boolean
  readonly overall: "healthy" | "degraded" | "error"
  readonly pluginVersion: string
  readonly platform: string
  readonly binary: {
    readonly found: boolean
    readonly path: string
    readonly version: string | null
    readonly error: string | null
  }
  readonly auth: {
    readonly method: string
    readonly ok: boolean
    readonly detail: string
  }
  readonly catalog: {
    readonly source: "live" | "cache" | "fallback"
    readonly modelCount: number
    readonly variantCount: number
    readonly defaultContextLimit: number
  }
  readonly relay: {
    readonly running: boolean
    readonly port: number
    readonly defaultCodeMode: boolean
  }
  readonly pool: {
    readonly activeProcesses: number
    readonly idleSessions: number
    readonly warmSpareReady: boolean
    readonly auxiliaryActive: number
    readonly auxiliaryQueued: number
    readonly activeCooldowns: readonly {
      readonly bucket: string
      readonly remainingSeconds: number
      readonly reason: string
    }[]
  }
  readonly checks: readonly AcpDiagnosticCheck[]
  readonly checkedAt: number
}

const getStateInputSchema = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    modelID: { type: "string" },
  },
  required: ["sessionID"],
  additionalProperties: false,
} as const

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
      input: getStateInputSchema,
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
    getDiagnostics: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          forceUsage: { type: "boolean" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          overall: { type: "string", enum: ["healthy", "degraded", "error"] },
          pluginVersion: { type: "string" },
          platform: { type: "string" },
          binary: {
            type: "object",
            properties: {
              found: { type: "boolean" },
              path: { type: "string" },
              version: { anyOf: [{ type: "string" }, { type: "null" }] },
              error: { anyOf: [{ type: "string" }, { type: "null" }] },
            },
            required: ["found", "path", "version", "error"],
            additionalProperties: false,
          },
          auth: {
            type: "object",
            properties: {
              method: { type: "string" },
              ok: { type: "boolean" },
              detail: { type: "string" },
            },
            required: ["method", "ok", "detail"],
            additionalProperties: false,
          },
          catalog: {
            type: "object",
            properties: {
              source: { type: "string", enum: ["live", "cache", "fallback"] },
              modelCount: { type: "number" },
              variantCount: { type: "number" },
              defaultContextLimit: { type: "number" },
            },
            required: ["source", "modelCount", "variantCount", "defaultContextLimit"],
            additionalProperties: false,
          },
          relay: {
            type: "object",
            properties: {
              running: { type: "boolean" },
              port: { type: "number" },
              defaultCodeMode: { type: "boolean" },
            },
            required: ["running", "port", "defaultCodeMode"],
            additionalProperties: false,
          },
          pool: {
            type: "object",
            properties: {
              activeProcesses: { type: "number" },
              idleSessions: { type: "number" },
              warmSpareReady: { type: "boolean" },
              auxiliaryActive: { type: "number" },
              auxiliaryQueued: { type: "number" },
              activeCooldowns: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    bucket: { type: "string" },
                    remainingSeconds: { type: "number" },
                    reason: { type: "string" },
                  },
                  required: ["bucket", "remainingSeconds", "reason"],
                  additionalProperties: false,
                },
              },
            },
            required: [
              "activeProcesses",
              "idleSessions",
              "warmSpareReady",
              "auxiliaryActive",
              "auxiliaryQueued",
              "activeCooldowns",
            ],
            additionalProperties: false,
          },
          checks: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                label: { type: "string" },
                status: { type: "string", enum: ["pass", "warn", "fail"] },
                detail: { type: "string" },
                hint: { anyOf: [{ type: "string" }, { type: "null" }] },
              },
              required: ["id", "label", "status", "detail", "hint"],
              additionalProperties: false,
            },
          },
          checkedAt: { type: "number" },
        },
        required: [
          "ok",
          "overall",
          "pluginVersion",
          "platform",
          "binary",
          "auth",
          "catalog",
          "relay",
          "pool",
          "checks",
          "checkedAt",
        ],
        additionalProperties: false,
      },
    },
  },
  events: {},
})
