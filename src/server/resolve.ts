import type { ProxyEntry } from "../proxy/types.js"
import { normalizeProxyInput } from "../proxy/types.js"

/**
 * Resolve a user supplied proxy reference.
 *
 * Order matters: an exact id wins, then a case-insensitive exact name, then an
 * exact URL. The URL comparison accepts the stored normalized form as well as
 * an equivalent URL a user may have typed (for example without a trailing
 * slash or with an omitted default port). Partial names and host:port
 * substrings are deliberately not accepted because they are ambiguous.
 */
export function resolveProxyRef(proxies: readonly ProxyEntry[], ref: string): ProxyEntry | undefined {
  const value = ref.trim()
  if (!value) return undefined

  const byId = proxies.find((proxy) => proxy.id === value)
  if (byId) return byId

  const lower = value.toLowerCase()
  const byName = proxies.find((proxy) => proxy.name.trim().toLowerCase() === lower)
  if (byName) return byName

  const byURL = proxies.find((proxy) => proxy.url === value)
  if (byURL) return byURL

  try {
    // A non-special scheme such as socks5:// needs a slash before WHATWG URL
    // treats the authority as a path, so make the trailing slash explicit.
    const candidate = /^[a-z][a-z0-9+.-]*:\/\/[^/]+$/i.test(value) ? `${value}/` : value
    // Stored URLs are normalized on write, but the trailing slash is not
    // meaningful for a proxy endpoint. Compare the canonical forms.
    const normalized = stripTrailingSlash(normalizeProxyInput(candidate).toString())
    return proxies.find((proxy) => stripTrailingSlash(proxy.url) === normalized)
  } catch {
    return undefined
  }
}

function stripTrailingSlash(value: string): string {
  return value.replace(/\/$/, "")
}

/** Resolve a reference or throw the error used by the RPC and tools. */
export function requireProxyRef(proxies: readonly ProxyEntry[], ref: string): ProxyEntry {
  const proxy = resolveProxyRef(proxies, ref)
  if (!proxy) throw new Error(`Proxy not found: ${ref.trim() || "(empty reference)"}`)
  return proxy
}
