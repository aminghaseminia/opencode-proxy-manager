import type { ProxyEntry } from "../proxy/types.js"
import { redactCredentials } from "./format.js"
import { normalizeProxyURL } from "./url.js"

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
    // Stored URLs are normalized on write, but the trailing slash is not
    // meaningful for a proxy endpoint. Compare the canonical forms.
    const normalized = stripTrailingSlash(normalizeProxyURL(value).toString())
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
  if (!proxy) {
    // Never echo a URL reference: it may carry credentials.
    const value = redactCredentials(ref.trim() || "(empty reference)")
    throw new Error(`Proxy not found: ${value}`)
  }
  return proxy
}
