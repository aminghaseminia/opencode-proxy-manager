/**
 * Pure presentation helpers for the proxy manager TUI.
 *
 * This module deliberately has no OpenCode runtime imports, so the menu and
 * status text can be exercised without a TUI.
 */

import { defaultPort, normalizeProxyInput, proxyKindFromURL, proxyKindLabel } from "../proxy/types.js"
import type { ProxyStatus, ProxyTestResult, ProxyView } from "../rpc.js"

export type ProxyMenuValue =
  | { readonly type: "proxy"; readonly id: string }
  | { readonly type: "add" }
  | { readonly type: "test" }
  | { readonly type: "no-proxy" }
  | { readonly type: "disable" }
  | { readonly type: "remove" }

export interface ProxyMenuOption {
  readonly title: string
  readonly description: string
  readonly value: ProxyMenuValue
}

export interface ProxyMenu {
  readonly title: string
  readonly options: readonly ProxyMenuOption[]
  readonly current: ProxyMenuValue | undefined
}

/**
 * The server already masks proxy URLs. Keep `proxy.url` as-is here: this is
 * the only safe copy the TUI has, and it never needs to be unmasked.
 */
export function proxyDescription(proxy: ProxyView): string {
  return `${proxyKindLabel(proxy.kind)} · ${proxy.host}:${proxy.port} · ${proxy.url}`
}

export function buildProxyMenu(status: ProxyStatus): ProxyMenu {
  const options: ProxyMenuOption[] = status.proxies.map((proxy) => ({
    title: `${proxy.active ? "● " : ""}${proxy.name}`,
    description: proxyDescription(proxy),
    value: { type: "proxy", id: proxy.id },
  }))

  options.push({
    title: "Add proxy…",
    description: "Save a new HTTP, HTTPS or SOCKS5 proxy.",
    value: { type: "add" },
  })

  if (status.active) {
    options.push({
      title: "Test active proxy",
      description: `Check connectivity through ${status.active.name}.`,
      value: { type: "test" },
    })
  }

  options.push({
    title: "Set NO_PROXY…",
    description: status.noProxy.trim()
      ? `Current bypass list: ${status.noProxy}`
      : "Hosts that should bypass the proxy.",
    value: { type: "no-proxy" },
  })

  if (status.proxies.length > 0) {
    options.push({
      title: "Remove proxy…",
      description: "Delete a saved proxy.",
      value: { type: "remove" },
    })
  }

  if (status.enabled) {
    options.push({
      title: "Disable proxy",
      description: "Stop routing provider traffic through a proxy.",
      value: { type: "disable" },
    })
  }

  // Reuse the exact option value object so `current` is reference-identical
  // to the option the dialog should highlight.
  const current = options.find(
    (option) => option.value.type === "proxy" && option.value.id === status.activeID,
  )?.value

  return {
    title: `Proxy manager · ${status.enabled ? "enabled" : "disabled"}${status.lastError ? " · error" : ""}`,
    options,
    current,
  }
}

/** One-line summary for the `proxy.status` command. */
export function proxyStatusLine(status: ProxyStatus): string {
  const state = status.enabled ? "enabled" : "disabled"
  const error = status.lastError ? ` · error: ${status.lastError}` : ""
  if (!status.active) return `Proxy ${state} · no active proxy${error}`
  return `Proxy ${state} · ${status.active.name} (${proxyKindLabel(status.active.kind)}) · ${status.active.host}:${status.active.port}${error}`
}

/** Alert body for the active-proxy connectivity test. */
export function testResultText(result: ProxyTestResult): string {
  const latency = result.latencyMs === null ? "n/a" : `${Math.round(result.latencyMs)} ms`
  return [
    `Result: ${result.ok ? "ok" : "failed"}`,
    `Target: ${result.target}`,
    `Latency: ${latency}`,
    `Error: ${result.error ?? "none"}`,
  ].join("\n")
}

/**
 * Friendly name derived from a proxy URL when the user leaves the name blank.
 * Throws the same validation errors as the server contract for bad URLs.
 */
export function deriveProxyName(input: string): string {
  const url = normalizeProxyInput(input)
  const kind = proxyKindFromURL(url)
  const port = url.port ? Number(url.port) : defaultPort(kind)
  const host = url.hostname.replace(/^\[|\]$/g, "")
  // Keep IPv6 names unambiguous so a derived name can be pasted into tools
  // that parse host:port targets.
  return `${host.includes(":") ? `[${host}]` : host}:${port}`
}
