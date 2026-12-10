/**
 * Shared types and pure helpers for the proxy manager.
 *
 * This module deliberately has no OpenCode imports so it can be unit tested
 * without a running server.
 */

export type ProxyKind = "http" | "https" | "socks5" | "socks5h"

/**
 * Minimal logger contract used by the core. It is intentionally compatible
 * with the OpenCode plugin logger and with `console`.
 */
export interface ProxyLogger {
  debug?(message: string, data?: Readonly<Record<string, unknown>>): void
  info?(message: string, data?: Readonly<Record<string, unknown>>): void
  warn?(message: string, data?: Readonly<Record<string, unknown>>): void
  error?(message: string, data?: Readonly<Record<string, unknown>>): void
}

export interface ProxyEntry {
  readonly id: string
  readonly name: string
  /** User supplied URL, normalized on write. */
  readonly url: string
}

export interface ProxyState {
  readonly version: 1
  readonly enabled: boolean
  readonly activeId: string | null
  readonly proxies: readonly ProxyEntry[]
  /** Extra hosts that must bypass the proxy, comma separated. */
  readonly noProxy: string
  /** host:port used by the connectivity test. */
  readonly probe: string
}

export interface ParsedProxy {
  readonly id: string
  readonly name: string
  readonly url: URL
  readonly kind: ProxyKind
  readonly host: string
  readonly port: number
  readonly username: string | null
  readonly password: string | null
  readonly authorization: string | null
  /** URL with credentials removed, safe for logs and tool output. */
  readonly displayURL: string
}

export const STATE_VERSION = 1 as const
export const DEFAULT_PROBE = "api.openai.com:443"

export const DEFAULT_STATE: ProxyState = {
  version: STATE_VERSION,
  enabled: false,
  activeId: null,
  proxies: [],
  noProxy: "",
  probe: DEFAULT_PROBE,
}

export const PROXY_KINDS: readonly ProxyKind[] = ["http", "https", "socks5", "socks5h"]

export function isProxyKind(value: unknown): value is ProxyKind {
  return typeof value === "string" && (PROXY_KINDS as readonly string[]).includes(value)
}

/**
 * Best-effort credential masking for error messages, including input that is
 * too malformed to parse as a URL.
 */
function maskProxyInput(input: string): string {
  const trimmed = input.trim()
  if (!trimmed) return input
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
  return maskURL(candidate)
}

/**
 * Normalize user input into a proxy URL. A missing scheme defaults to http://
 * and `web://` is accepted as an alias for `http://`.
 */
export function normalizeProxyInput(input: string): URL {
  const trimmed = input.trim()
  if (!trimmed) throw new Error("Proxy URL is empty")
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? trimmed.replace(/^web:\/\//i, "http://")
    : `http://${trimmed}`
  let url: URL
  try {
    url = new URL(withScheme)
  } catch {
    throw new Error(`Invalid proxy URL: ${maskProxyInput(input)}`)
  }
  const scheme = url.protocol.toLowerCase()
  if (!["http:", "https:", "socks5:", "socks5h:"].includes(scheme)) {
    throw new Error(`Unsupported proxy scheme "${url.protocol}". Use http, https, socks5 or socks5h.`)
  }
  if (!url.hostname) throw new Error("Proxy URL has no host")
  if ((url.pathname !== "" && url.pathname !== "/") || url.search || url.hash) {
    throw new Error("Proxy URL must not contain a path, query or fragment")
  }
  if (url.port && (Number(url.port) < 1 || Number(url.port) > 65535)) {
    throw new Error(`Invalid proxy port: ${url.port}`)
  }
  return url
}

export function defaultPort(kind: ProxyKind): number {
  switch (kind) {
    case "http":
      return 80
    case "https":
      return 443
    case "socks5":
    case "socks5h":
      return 1080
  }
}

export function proxyKindFromURL(url: URL): ProxyKind {
  switch (url.protocol.toLowerCase()) {
    case "http:":
      return "http"
    case "https:":
      return "https"
    case "socks5:":
      return "socks5"
    case "socks5h:":
      return "socks5h"
    default:
      throw new Error(`Unsupported proxy scheme: ${url.protocol}`)
  }
}

export function maskURL(input: string): string {
  let url: URL
  try {
    url = new URL(input)
  } catch {
    return input.replace(/\/\/[^/@]*@/, "//***@")
  }
  if (url.username || url.password) {
    url.username = url.username ? "***" : ""
    url.password = url.password ? "***" : ""
  }
  return url.toString().replace(/\/$/, "")
}

/** Stable, case-insensitive key for duplicate detection. */
export function proxyURLKey(input: string | URL): string {
  return (typeof input === "string" ? normalizeProxyInput(input) : input).toString().toLowerCase()
}

function decodeCredential(value: string, label: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    throw new Error(`Invalid proxy ${label} encoding`)
  }
}

export function parseProxy(entry: ProxyEntry): ParsedProxy {
  const url = normalizeProxyInput(entry.url)
  const kind = proxyKindFromURL(url)
  const port = url.port ? Number(url.port) : defaultPort(kind)
  const username = url.username ? decodeCredential(url.username, "username") : null
  const password = url.password ? decodeCredential(url.password, "password") : null
  const authorization =
    username === null ? null : `Basic ${Buffer.from(`${username}:${password ?? ""}`).toString("base64")}`
  const display = new URL(url.toString())
  display.username = ""
  display.password = ""
  return {
    id: entry.id,
    name: entry.name,
    url,
    kind,
    host: url.hostname.replace(/^\[|\]$/g, ""),
    port,
    username,
    password,
    authorization,
    displayURL: display.toString().replace(/\/$/, ""),
  }
}

export function proxyKindLabel(kind: ProxyKind): string {
  switch (kind) {
    case "http":
      return "HTTP / web"
    case "https":
      return "HTTPS / web"
    case "socks5":
      return "SOCKS5"
    case "socks5h":
      return "SOCKS5 (remote DNS)"
  }
}

export function displayName(entry: ProxyEntry, parsed = parseProxy(entry)): string {
  return entry.name.trim() || `${parsed.host}:${parsed.port}`
}

/**
 * Coerce persisted JSON into a usable state. Unknown or broken entries are
 * dropped instead of making the whole plugin fail to load.
 */
export function normalizeState(value: unknown): ProxyState {
  if (!value || typeof value !== "object") return DEFAULT_STATE
  const input = value as Partial<ProxyState>
  const proxies: ProxyEntry[] = []
  const seenIDs = new Set<string>()
  const seenURLs = new Set<string>()
  if (Array.isArray(input.proxies)) {
    for (const candidate of input.proxies) {
      if (!candidate || typeof candidate !== "object") continue
      const entry = candidate as Partial<ProxyEntry>
      if (typeof entry.id !== "string" || !entry.id.trim()) continue
      if (typeof entry.url !== "string" || !entry.url.trim()) continue
      if (seenIDs.has(entry.id)) continue
      try {
        const normalized = normalizeProxyInput(entry.url)
        const key = proxyURLKey(normalized)
        if (seenURLs.has(key)) continue
        seenURLs.add(key)
        seenIDs.add(entry.id)
        const kind = proxyKindFromURL(normalized)
        const port = normalized.port ? Number(normalized.port) : defaultPort(kind)
        proxies.push({
          id: entry.id,
          name:
            typeof entry.name === "string" && entry.name.trim()
              ? entry.name.trim()
              : `${normalized.hostname}:${port}`,
          url: normalized.toString(),
        })
      } catch {
        // Drop invalid persisted entries.
      }
    }
  }
  const activeId =
    typeof input.activeId === "string" && proxies.some((entry) => entry.id === input.activeId)
      ? input.activeId
      : null
  return {
    version: STATE_VERSION,
    enabled: input.enabled === true && activeId !== null,
    activeId,
    proxies,
    noProxy: typeof input.noProxy === "string" ? input.noProxy : "",
    probe: typeof input.probe === "string" && input.probe.trim() ? input.probe.trim() : DEFAULT_PROBE,
  }
}

export function splitHostPort(value: string): { host: string; port: number } {
  const trimmed = value.trim()
  if (!trimmed) throw new Error("Target is empty")
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]")
    if (end < 0) throw new Error(`Invalid target: ${value}`)
    const host = trimmed.slice(1, end)
    const rest = trimmed.slice(end + 1)
    if (rest !== "" && !rest.startsWith(":")) throw new Error(`Invalid target: ${value}`)
    const port = rest === "" ? 443 : Number(rest.slice(1))
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid target: ${value}`)
    return { host, port }
  }
  const last = trimmed.lastIndexOf(":")
  if (last < 0) return { host: trimmed, port: 443 }
  if (trimmed.indexOf(":") !== last) return { host: trimmed, port: 443 }
  const host = trimmed.slice(0, last)
  const port = Number(trimmed.slice(last + 1))
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid target: ${value}`)
  return { host, port }
}
