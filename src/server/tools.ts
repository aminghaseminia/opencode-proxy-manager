import type { ToolEditor } from "@opencode/plugin/promise/tool"
import { displayName } from "../proxy/types.js"
import type { ProxyStatus } from "../rpc.js"
import {
  formatAddOutcome,
  formatList,
  formatOutcome,
  formatRemoveOutcome,
  formatStatus,
  formatTestResult,
} from "./format.js"
import type { ProxyManagerService } from "./manager-contract.js"
import {
  addProxy,
  disableProxy,
  enableProxy,
  proxyStatus,
  removeProxy,
  setNoProxyValue,
  testProxy,
  updateProxy,
  useProxy,
} from "./operations.js"

export const PROXY_NAMESPACE = {
  name: "proxy",
  description: "Manage OpenCode's outbound proxy",
} as const

/**
 * `codemode: false` keeps every tool available to normal agents; the namespace
 * makes the effective names `proxy_*` in both normal and Code Mode catalogs.
 */
const PROXY_TOOL_OPTIONS = { namespace: "proxy", codemode: false } as const

const emptyInput = { type: "object", properties: {}, additionalProperties: false } as const

const idInput = {
  type: "object",
  properties: {
    id: { type: "string", description: "Proxy id, name, or exact URL" },
  },
  required: ["id"],
  additionalProperties: false,
} as const

function statusMetadata(status: ProxyStatus): Record<string, unknown> {
  return {
    enabled: status.enabled,
    activeID: status.activeID,
    proxies: status.proxies.length,
    bridgePort: status.bridgePort,
    lastError: status.lastError,
  }
}

export function registerProxyTools(editor: ToolEditor, manager: ProxyManagerService): void {
  editor.namespace(PROXY_NAMESPACE)

  editor.add({
    name: "status",
    description: "Show the proxy manager state, active proxy, bridge and NO_PROXY list.",
    input: emptyInput,
    options: PROXY_TOOL_OPTIONS,
    execute: async () => {
      const status = await proxyStatus(manager)
      return { content: formatStatus(status), metadata: statusMetadata(status) }
    },
  })

  editor.add({
    name: "list",
    description: "List saved proxies with their ids, names, kinds and active marker.",
    input: emptyInput,
    options: PROXY_TOOL_OPTIONS,
    execute: async () => {
      const status = await proxyStatus(manager)
      return { content: formatList(status), metadata: statusMetadata(status) }
    },
  })

  editor.add({
    name: "add",
    description: "Add an HTTP, HTTPS, SOCKS5 or SOCKS5H proxy. Credentials in the URL are masked in output.",
    input: {
      type: "object",
      properties: {
        url: { type: "string", description: "Proxy URL, for example https://user:pass@host:8080" },
        name: { type: "string", description: "Optional display name" },
        use: { type: "boolean", description: "Also make this proxy active" },
      },
      required: ["url"],
      additionalProperties: false,
    },
    options: PROXY_TOOL_OPTIONS,
    execute: async (input) => {
      const { id, status } = await addProxy(manager, input)
      return { content: formatAddOutcome(id, status), metadata: { ...statusMetadata(status), id } }
    },
  })

  editor.add({
    name: "update",
    description: "Rename a proxy or change its URL. The proxy reference may be an id, name or exact URL.",
    input: {
      type: "object",
      properties: {
        id: { type: "string", description: "Proxy id, name, or exact URL" },
        name: { type: "string", description: "New display name" },
        url: { type: "string", description: "New proxy URL" },
      },
      required: ["id"],
      additionalProperties: false,
    },
    options: PROXY_TOOL_OPTIONS,
    execute: async (input) => {
      const { entry, status } = await updateProxy(manager, input)
      return {
        content: formatOutcome(`Updated proxy ${displayName(entry)} (${entry.id}).`, status),
        metadata: { ...statusMetadata(status), id: entry.id },
      }
    },
  })

  editor.add({
    name: "remove",
    description: "Remove a saved proxy by id, name or exact URL.",
    input: idInput,
    options: PROXY_TOOL_OPTIONS,
    execute: async (input) => {
      const { entry, status } = await removeProxy(manager, input)
      return {
        content: formatRemoveOutcome(displayName(entry), entry.id, status),
        metadata: { ...statusMetadata(status), id: entry.id },
      }
    },
  })

  editor.add({
    name: "use",
    description: "Select and enable a saved proxy by id, name or exact URL.",
    input: idInput,
    options: PROXY_TOOL_OPTIONS,
    execute: async (input) => {
      const { entry, status } = await useProxy(manager, input)
      return {
        content: formatOutcome(`Using proxy ${displayName(entry)} (${entry.id}).`, status),
        metadata: { ...statusMetadata(status), id: entry.id },
      }
    },
  })

  editor.add({
    name: "enable",
    description: "Enable the manager, optionally selecting a proxy by id, name or exact URL.",
    input: {
      type: "object",
      properties: {
        id: { type: "string", description: "Optional proxy id, name, or exact URL" },
      },
      additionalProperties: false,
    },
    options: PROXY_TOOL_OPTIONS,
    execute: async (input) => {
      const { entry, status } = await enableProxy(manager, input)
      const message = entry
        ? `Enabled proxy ${displayName(entry)} (${entry.id}).`
        : "Enabled the proxy manager."
      return {
        content: formatOutcome(message, status),
        metadata: { ...statusMetadata(status), ...(entry ? { id: entry.id } : {}) },
      }
    },
  })

  editor.add({
    name: "disable",
    description: "Disable proxying and restore the environment OpenCode started with.",
    input: emptyInput,
    options: PROXY_TOOL_OPTIONS,
    execute: async () => {
      const status = await disableProxy(manager)
      return { content: formatOutcome("Disabled the proxy manager.", status), metadata: statusMetadata(status) }
    },
  })

  editor.add({
    name: "test",
    description: "Test connectivity through the active or selected proxy. Target defaults to the configured probe.",
    input: {
      type: "object",
      properties: {
        id: { type: "string", description: "Optional proxy id, name, or exact URL" },
        target: { type: "string", description: "Optional host:port target" },
      },
      additionalProperties: false,
    },
    options: PROXY_TOOL_OPTIONS,
    execute: async (input) => {
      const { entry, result } = await testProxy(manager, input)
      return {
        content: formatTestResult(result, entry ? displayName(entry) : undefined),
        metadata: { ok: result.ok, target: result.target, latencyMs: result.latencyMs },
      }
    },
  })

  editor.add({
    name: "set_no_proxy",
    description: "Set extra hosts that must bypass the proxy. Loopback entries are always preserved.",
    input: {
      type: "object",
      properties: {
        value: { type: "string", description: "Comma-separated bypass hosts" },
      },
      required: ["value"],
      additionalProperties: false,
    },
    options: PROXY_TOOL_OPTIONS,
    execute: async (input) => {
      const status = await setNoProxyValue(manager, input)
      return { content: formatOutcome("Updated the NO_PROXY list.", status), metadata: statusMetadata(status) }
    },
  })
}
