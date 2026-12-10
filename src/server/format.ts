import type { ProxyStatus, ProxyTestResult, ProxyView } from "../rpc.js"
import { maskURL, proxyKindLabel } from "../proxy/types.js"

/** Keep free-form text on one line so it cannot break the compact status view. */
function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim()
}

/**
 * Defence in depth for values that did not pass through `maskURL`: remove
 * userinfo from any URL-looking substring. The manager masks these already, but
 * error messages can include raw user input.
 */
export function redactCredentials(value: string): string {
  return value.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi, "$1***:***@")
}

function displayName(view: ProxyView): string {
  return oneLine(view.name) || `${view.host}:${view.port}`
}

function displayURL(view: ProxyView): string {
  return redactCredentials(maskURL(view.url))
}

/** `name (id) — kind — host:port — masked URL` */
export function formatProxySummary(view: ProxyView): string {
  return `${displayName(view)} (${view.id}) — ${proxyKindLabel(view.kind)} — ${view.host}:${view.port} — ${displayURL(view)}`
}

function formatProxyLine(view: ProxyView, activeID: string | null): string {
  const active = view.active || view.id === activeID
  return `  ${active ? "*" : "-"} ${formatProxySummary(view)}`
}

function formatActive(status: ProxyStatus): string {
  const active = status.active ?? status.proxies.find((proxy) => proxy.id === status.activeID) ?? null
  if (!active) return "Active: none"
  const suffix = status.enabled ? "" : " (retained, not in use)"
  return `Active: ${formatProxySummary(active)}${suffix}`
}

function formatProxies(status: ProxyStatus): string[] {
  if (status.proxies.length === 0) return ["Proxies: none"]
  return [`Proxies (${status.proxies.length}):`, ...status.proxies.map((proxy) => formatProxyLine(proxy, status.activeID))]
}

function formatNoProxy(value: string): string {
  const list = oneLine(value)
  return list ? `${list} (loopback always bypassed)` : "(none; loopback always bypassed)"
}

function commonLines(status: ProxyStatus): string[] {
  const bridge = status.bridgePort === null ? "not running" : `127.0.0.1:${status.bridgePort}`
  const lines = [
    `Proxy manager: ${status.enabled ? "enabled" : "disabled"}`,
    formatActive(status),
    `Bridge: ${bridge}`,
    `NO_PROXY: ${formatNoProxy(status.noProxy)}`,
    `Probe: ${oneLine(status.probe) || "(default)"}`,
  ]
  if (status.lastError) lines.push(`Last error: ${redactCredentials(oneLine(status.lastError))}`)
  return lines
}

/** Full status text used by `proxy_status` and mutation results. */
export function formatStatus(status: ProxyStatus): string {
  return [
    ...commonLines(status),
    ...formatProxies(status),
    "Changes apply to new requests immediately.",
  ].join("\n")
}

/** Compact list first, with the same state details as `proxy_status`. */
export function formatList(status: ProxyStatus): string {
  return [
    `Proxy manager: ${status.enabled ? "enabled" : "disabled"}`,
    ...formatProxies(status),
    formatActive(status),
    `Bridge: ${status.bridgePort === null ? "not running" : `127.0.0.1:${status.bridgePort}`}`,
    `NO_PROXY: ${formatNoProxy(status.noProxy)}`,
    `Probe: ${oneLine(status.probe) || "(default)"}`,
    ...(status.lastError ? [`Last error: ${redactCredentials(oneLine(status.lastError))}`] : []),
    "Changes apply to new requests immediately.",
  ].join("\n")
}

export function formatTestResult(result: ProxyTestResult, reference?: string): string {
  const lines = [
    `Proxy test: ${result.ok ? "ok" : "failed"}`,
    ...(reference ? [`Proxy: ${oneLine(reference)}`] : []),
    `Target: ${oneLine(result.target)}`,
    `Latency: ${result.latencyMs === null ? "n/a" : `${Math.round(result.latencyMs)} ms`}`,
  ]
  if (result.error) lines.push(`Error: ${redactCredentials(oneLine(result.error))}`)
  return lines.join("\n")
}

export function formatOutcome(action: string, status: ProxyStatus): string {
  return `${action}\n\n${formatStatus(status)}`
}

export function formatAddOutcome(id: string, status: ProxyStatus): string {
  const added = status.proxies.find((proxy) => proxy.id === id)
  const label = added ? displayName(added) : id
  return formatOutcome(`Added proxy ${label} (${id}).`, status)
}

export function formatRemoveOutcome(name: string, id: string, status: ProxyStatus): string {
  return formatOutcome(`Removed proxy ${oneLine(name) || id} (${id}).`, status)
}
