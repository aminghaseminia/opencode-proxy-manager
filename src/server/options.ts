import type { CoreManagerOptions } from "./core.js"
import { normalizeProxyURL } from "./url.js"

export interface ProxyPluginOptions extends CoreManagerOptions {
  debug: boolean
  /** Force providers to HTTP while loaded because Bun WebSockets bypass proxies. */
  forceHttpTransport: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Read plugin options defensively. A bad proxy option is skipped with a warning
 * instead of preventing OpenCode from starting; URLs are never echoed.
 */
export function parsePluginOptions(
  raw: unknown,
  warn: (message: string) => void = () => {},
): ProxyPluginOptions {
  const options = isRecord(raw) ? raw : {}
  const proxies: Array<{ name?: string; url: string }> = []

  if (Array.isArray(options.proxies)) {
    for (const [index, candidate] of options.proxies.entries()) {
      if (!isRecord(candidate) || typeof candidate.url !== "string" || !candidate.url.trim()) {
        warn(`ignoring proxy option at index ${index}: missing url`)
        continue
      }
      try {
        const url = normalizeProxyURL(candidate.url)
        const name = typeof candidate.name === "string" && candidate.name.trim() ? candidate.name.trim() : undefined
        proxies.push({ url: url.toString(), ...(name === undefined ? {} : { name }) })
      } catch {
        // Deliberately do not include the URL in logs: it may contain credentials.
        warn(`ignoring proxy option at index ${index}: invalid proxy URL`)
      }
    }
  }

  let active = typeof options.active === "string" && options.active.trim() ? options.active.trim() : undefined
  if (active && /^[a-z][a-z0-9+.-]*:\/\//i.test(active)) {
    try {
      // The manager matches the active option by id, name or normalized URL.
      active = normalizeProxyURL(active).toString()
    } catch {
      // Leave the value unchanged; it may be a name that happens to look like a URL.
    }
  }
  const noProxy = typeof options.noProxy === "string" ? options.noProxy : undefined
  const probe = typeof options.probe === "string" && options.probe.trim() ? options.probe.trim() : undefined

  return {
    ...(proxies.length > 0 ? { proxies } : {}),
    ...(active === undefined ? {} : { active }),
    ...(typeof options.enabled === "boolean" ? { enabled: options.enabled } : {}),
    ...(noProxy === undefined ? {} : { noProxy }),
    ...(probe === undefined ? {} : { probe }),
    debug: options.debug === true,
    forceHttpTransport: options.forceHttpTransport !== false,
  }
}
