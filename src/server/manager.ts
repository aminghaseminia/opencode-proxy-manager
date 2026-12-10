import type { ProxyEntry, ProxyState } from "../proxy/types.js"
import { isProxyKind, maskURL, parseProxy } from "../proxy/types.js"
import type { ProxyStatus, ProxyTestResult, ProxyView } from "../rpc.js"
import { redactCredentials } from "./format.js"
import type { ProxyManagerService, StoreLike } from "./manager-contract.js"
import { resolveProxyRef } from "./resolve.js"
import { normalizeProxyURL } from "./url.js"

type Callable = (...args: unknown[]) => unknown

function normalizeInputURL(input: string): string {
  try {
    return normalizeProxyURL(input).toString()
  } catch (error) {
    throw new Error(redactCredentials(error instanceof Error ? error.message : String(error)))
  }
}

/**
 * Build the stable status shape from persisted state. Used by the manager
 * adapter and by the degraded read-only manager.
 */
export function statusFromState(
  state: ProxyState,
  extras: {
    enabled?: boolean
    bridgePort?: number | null
    envApplied?: boolean
    lastError?: string | null
  } = {},
): ProxyStatus {
  const enabled = extras.enabled ?? state.enabled
  const proxies = state.proxies
    .map((entry) => viewFromEntry(entry, state.activeId))
    .filter((view): view is ProxyView => view !== null)
  const active = proxies.find((view) => view.id === state.activeId) ?? null
  return {
    enabled,
    activeID: state.activeId,
    active,
    proxies,
    bridgePort: extras.bridgePort ?? null,
    envApplied: extras.envApplied ?? false,
    noProxy: state.noProxy,
    probe: state.probe,
    lastError: extras.lastError ?? null,
  }
}

function viewFromEntry(entry: ProxyEntry, activeID: string | null): ProxyView | null {
  try {
    const parsed = parseProxy(entry)
    return {
      id: entry.id,
      name: entry.name.trim() || `${parsed.host}:${parsed.port}`,
      kind: parsed.kind,
      host: parsed.host,
      port: parsed.port,
      url: maskURL(entry.url),
      active: entry.id === activeID,
    }
  } catch {
    return null
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function portValue(value: unknown): number | null {
  const port = numberValue(value)
  if (port === undefined || !Number.isInteger(port) || port < 1 || port > 65535) return null
  return port
}

function unwrap(value: unknown): unknown {
  if (isRecord(value) && isRecord(value.status)) return value.status
  return value
}

function looksLikeStatus(value: unknown): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    ("enabled" in value ||
      "activeID" in value ||
      "activeId" in value ||
      "proxies" in value ||
      "bridgePort" in value ||
      "state" in value)
  )
}

/**
 * Normalize a manager status object. Core returns richer live status than the
 * RPC contract; this projects it to `ProxyStatus` and masks every URL.
 */
export function normalizeStatus(value: unknown, fallback: ProxyState): ProxyStatus {
  if (!isRecord(value)) return statusFromState(fallback)
  const stateValue = isRecord(value.state) && Array.isArray(value.state.proxies) ? value.state : undefined
  const state: ProxyState = stateValue
    ? {
        ...fallback,
        ...(typeof stateValue.enabled === "boolean" ? { enabled: stateValue.enabled } : {}),
        ...(typeof stateValue.activeId === "string" || stateValue.activeId === null
          ? { activeId: stateValue.activeId as string | null }
          : {}),
        ...(Array.isArray(stateValue.proxies) ? { proxies: stateValue.proxies as ProxyEntry[] } : {}),
        ...(typeof stateValue.noProxy === "string" ? { noProxy: stateValue.noProxy } : {}),
        ...(typeof stateValue.probe === "string" ? { probe: stateValue.probe } : {}),
      }
    : fallback

  const activeID =
    stringValue(value.activeID) ??
    stringValue(value.activeId) ??
    state.activeId ??
    null

  const rawProxies = Array.isArray(value.proxies)
    ? value.proxies
    : Array.isArray(state.proxies)
      ? state.proxies
      : []
  const entriesByID = new Map(state.proxies.map((entry) => [entry.id, entry]))

  const proxies = rawProxies
    .map((candidate) => normalizeView(candidate, activeID, entriesByID))
    .filter((view): view is ProxyView => view !== null)
    .map((view) => ({ ...view, active: view.id === activeID }))

  const active =
    proxies.find((view) => view.id === activeID) ??
    normalizeView(value.active, activeID, entriesByID) ??
    null

  const bridgeValue = isRecord(value.bridge) ? value.bridge : undefined
  const environmentValue = isRecord(value.environment) ? value.environment : undefined
  const envValue = isRecord(value.env) ? value.env : undefined
  const bridgePort =
    portValue(value.bridgePort) ??
    portValue(value.port) ??
    portValue(bridgeValue?.port) ??
    null

  const envAppliedValue =
    value.envApplied ?? environmentValue?.applied ?? envValue?.applied ?? undefined
  const enabled = typeof value.enabled === "boolean" ? value.enabled : state.enabled
  const envApplied =
    typeof envAppliedValue === "boolean" ? envAppliedValue : enabled && bridgePort !== null

  const lastError = stringValue(value.lastError) ?? stringValue(value.error)

  return {
    enabled,
    activeID,
    active,
    proxies,
    bridgePort,
    envApplied,
    noProxy: stringValue(value.noProxy) ?? state.noProxy,
    probe: stringValue(value.probe) ?? state.probe,
    lastError: lastError ? redactCredentials(lastError) : null,
  }
}

function normalizeView(
  candidate: unknown,
  activeID: string | null,
  entriesByID?: ReadonlyMap<string, ProxyEntry>,
): ProxyView | null {
  if (!isRecord(candidate)) return null
  const id = stringValue(candidate.id)
  if (!id) return null
  const name = stringValue(candidate.name)?.trim() ?? ""
  const stored = entriesByID?.get(id)
  // Use the persisted URL so credentials are shown as `***` rather than
  // disappearing entirely when the manager status already stripped them.
  const rawURL = stored?.url ?? stringValue(candidate.url)
  const url = stringValue(candidate.url)
  const kind = isProxyKind(candidate.kind) ? candidate.kind : undefined
  const host = stringValue(candidate.host)
  const port = numberValue(candidate.port)

  if (url && kind && host && port !== undefined) {
    return {
      id,
      name: name || stored?.name?.trim() || `${host}:${port}`,
      kind,
      host,
      port,
      url: maskURL(rawURL ?? url),
      active: id === activeID,
    }
  }
  if (!rawURL) return null

  try {
    const parsed = parseProxy({ id, name: name || stored?.name || id, url: rawURL })
    return {
      id,
      name: name || `${parsed.host}:${parsed.port}`,
      kind: parsed.kind,
      host: parsed.host,
      port: parsed.port,
      url: maskURL(rawURL),
      active: id === activeID,
    }
  } catch {
    return null
  }
}

/**
 * Adapt the core manager to the server contract.
 *
 * Assumed core call shapes (the only integration point):
 *   add(input) or add(name, url, use)
 *   update(input) or update(id, patch)
 *   remove(id), use(id), enable(id?), disable(), setNoProxy(value)
 *   test(input) or test(id, target)
 *   status()/status getter, dispose()
 */
export function adaptManager(raw: unknown, store: StoreLike): ProxyManagerService {
  if (!isRecord(raw)) throw new Error("Proxy manager instance is not an object")
  const target = raw

  const method = (name: string): Callable | undefined => {
    const candidate = target[name]
    return typeof candidate === "function" ? (candidate as Callable) : undefined
  }

  const requireMethod = (name: string): Callable => {
    const found = method(name)
    if (!found) throw new Error(`Proxy manager does not implement ${name}()`)
    return found
  }

  const readStatusValue = async (): Promise<unknown> => {
    const member = target.status
    if (typeof member === "function") return await (member as Callable).call(target)
    return member
  }

  const getStatus = async (): Promise<ProxyStatus> => {
    return normalizeStatus(await readStatusValue(), store.state)
  }

  const afterMutation = async (result: unknown): Promise<ProxyStatus> => {
    const candidate = unwrap(result)
    if (looksLikeStatus(candidate)) return normalizeStatus(candidate, store.state)
    if (looksLikeStatus(result)) return normalizeStatus(result, store.state)
    return getStatus()
  }

  const idFromResult = (result: unknown): string | undefined => {
    if (typeof result === "string" && result.trim()) return result.trim()
    if (!isRecord(result)) return undefined
    const direct = stringValue(result.id)
    if (direct) return direct
    if (isRecord(result.proxy)) {
      const nested = stringValue(result.proxy.id)
      if (nested) return nested
    }
    if (isRecord(result.entry)) {
      const nested = stringValue(result.entry.id)
      if (nested) return nested
    }
    const status = unwrap(result)
    if (looksLikeStatus(status) && isRecord(status)) {
      const activeID = stringValue(status.activeID) ?? stringValue(status.activeId)
      if (activeID) return activeID
      if (Array.isArray(status.proxies)) {
        const last = status.proxies.at(-1)
        if (isRecord(last)) return stringValue(last.id)
      }
    }
    return undefined
  }

  return {
    status: getStatus,
    entries: async () => store.state.proxies,

    async add(input) {
      const add = requireMethod("add")
      const url = normalizeInputURL(input.url)
      const result =
        add.length >= 2
          ? await add.call(target, input.name, url, input.use)
          : await add.call(target, { ...input, url })
      const status = await afterMutation(result)
      const id = idFromResult(result) ?? resolveProxyRef(store.state.proxies, url)?.id
      if (!id) throw new Error("Proxy was added but the manager did not return its id")
      return { id, status }
    },

    async update(input) {
      const update = requireMethod("update")
      const patch: Record<string, string> = {}
      if (input.name !== undefined) patch.name = input.name
      if (input.url !== undefined) patch.url = normalizeInputURL(input.url)
      const normalized = { ...input, ...patch }
      const result =
        update.length >= 2
          ? await update.call(target, input.id, patch)
          : await update.call(target, normalized)
      return afterMutation(result)
    },

    async remove(id) {
      const remove = requireMethod("remove")
      return afterMutation(await remove.call(target, id))
    },

    async use(id) {
      const use = requireMethod("use")
      return afterMutation(await use.call(target, id))
    },

    async enable(id) {
      const enable = requireMethod("enable")
      return afterMutation(enable.length === 0 ? await enable.call(target) : await enable.call(target, id))
    },

    async disable() {
      const disable = requireMethod("disable")
      return afterMutation(await disable.call(target))
    },

    async setNoProxy(value) {
      const setNoProxy = requireMethod("setNoProxy")
      return afterMutation(await setNoProxy.call(target, value))
    },

    async test(input) {
      const test = requireMethod("test")
      const result =
        test.length >= 2
          ? await test.call(target, input?.id, input?.target)
          : await test.call(target, input)
      return normalizeTestResult(result, input?.target ?? store.state.probe)
    },

    async dispose() {
      const dispose = method("dispose")
      if (dispose) await dispose.call(target)
    },
  }
}

function normalizeTestResult(value: unknown, fallbackTarget: string): ProxyTestResult {
  const candidate = unwrap(value)
  if (!isRecord(candidate)) {
    return {
      ok: false,
      target: fallbackTarget,
      latencyMs: null,
      error: "Proxy manager returned no test result",
    }
  }
  return {
    ok: candidate.ok === true,
    target: stringValue(candidate.target) ?? fallbackTarget,
    latencyMs:
      numberValue(candidate.latencyMs) ?? numberValue(candidate.latency) ?? null,
    error: stringValue(candidate.error) ?? null,
  }
}
