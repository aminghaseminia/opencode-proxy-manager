import type { Rpc } from "@opencode/plugin/rpc"
import type { ProxyKind } from "./proxy/types.js"

export interface ProxyView {
  readonly id: string
  readonly name: string
  readonly kind: ProxyKind
  readonly host: string
  readonly port: number
  /** Credentials are masked. */
  readonly url: string
  readonly active: boolean
}

export interface ProxyStatus {
  readonly enabled: boolean
  readonly activeID: string | null
  readonly active: ProxyView | null
  readonly proxies: readonly ProxyView[]
  /** Local bridge port when a tunnel bridge is running. */
  readonly bridgePort: number | null
  /** True when HTTP(S)_PROXY currently points at the manager. */
  readonly envApplied: boolean
  readonly noProxy: string
  readonly probe: string
  readonly lastError: string | null
}

export interface ProxyTestResult {
  readonly ok: boolean
  readonly target: string
  readonly latencyMs: number | null
  readonly error: string | null
}

const empty = { type: "object", properties: {}, additionalProperties: false } as const

const ProxyViewSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    kind: { type: "string", enum: ["http", "https", "socks5", "socks5h"] },
    host: { type: "string" },
    port: { type: "integer" },
    url: { type: "string" },
    active: { type: "boolean" },
  },
  required: ["id", "name", "kind", "host", "port", "url", "active"],
  additionalProperties: false,
} as const

const StatusSchema = {
  type: "object",
  properties: {
    enabled: { type: "boolean" },
    activeID: { type: ["string", "null"] },
    active: { anyOf: [ProxyViewSchema, { type: "null" }] },
    proxies: { type: "array", items: ProxyViewSchema },
    bridgePort: { type: ["integer", "null"] },
    envApplied: { type: "boolean" },
    noProxy: { type: "string" },
    probe: { type: "string" },
    lastError: { type: ["string", "null"] },
  },
  required: [
    "enabled",
    "activeID",
    "active",
    "proxies",
    "bridgePort",
    "envApplied",
    "noProxy",
    "probe",
    "lastError",
  ],
  additionalProperties: false,
} as const

const StatusResult = {
  type: "object",
  properties: { status: StatusSchema },
  required: ["status"],
  additionalProperties: false,
} as const

const TestResultSchema = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    target: { type: "string" },
    latencyMs: { type: ["number", "null"] },
    error: { type: ["string", "null"] },
  },
  required: ["ok", "target", "latencyMs", "error"],
  additionalProperties: false,
} as const

export const ProxyRpc = {
  id: "proxy-manager",
  methods: {
    status: {
      input: empty,
      output: StatusResult,
    },
    add: {
      input: {
        type: "object",
        properties: {
          name: { type: "string" },
          url: { type: "string" },
          use: { type: "boolean" },
        },
        required: ["url"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { id: { type: "string" }, status: StatusSchema },
        required: ["id", "status"],
        additionalProperties: false,
      },
    },
    update: {
      input: {
        type: "object",
        properties: {
          id: { type: "string" },
          name: { type: "string" },
          url: { type: "string" },
        },
        required: ["id"],
        additionalProperties: false,
      },
      output: StatusResult,
    },
    remove: {
      input: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      },
      output: StatusResult,
    },
    use: {
      input: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      },
      output: StatusResult,
    },
    enable: {
      input: {
        type: "object",
        properties: { id: { type: "string" } },
        additionalProperties: false,
      },
      output: StatusResult,
    },
    disable: {
      input: empty,
      output: StatusResult,
    },
    setNoProxy: {
      input: {
        type: "object",
        properties: { value: { type: "string" } },
        required: ["value"],
        additionalProperties: false,
      },
      output: StatusResult,
    },
    test: {
      input: {
        type: "object",
        properties: {
          id: { type: "string" },
          target: { type: "string" },
        },
        additionalProperties: false,
      },
      output: TestResultSchema,
    },
  },
  events: {},
} satisfies Rpc.PortableDefinition

export type ProxyRpcDefinition = typeof ProxyRpc
