import { normalizeProxyInput } from "../proxy/types.js"
import type { CoreManagerOptions } from "./core.js"

export interface ProxyPluginOptions extends CoreManagerOptions {
  debug: boolean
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
        const url = normalizeProxyInput(candidate.url)
        const name = typeof candidate.name === "string" && candidate.name.trim() ? candidate.name.trim() : undefined
        proxies.push({ url: url.toString(), ...(name === undefined ? {} : { name }) })
      } catch {
        // Deliberately do not include the URL in logs: it may contain credentials.
        warn(`ignoring proxy option at index ${index}: invalid proxy URL`)
      }
    }
  }

  const active = typeof options.active === "string" && options.active.trim() ? options.active.trim() : undefined
  const noProxy = typeof options.noProxy === "string" ? options.noProxy : undefined
  const probe = typeof options.probe === "string" && options.probe.trim() ? options.probe.trim() : undefined

  return {
    ...(proxies.length > 0 ? { proxies } : {}),
    ...(active === undefined ? {} : { active }),
    ...(typeof options.enabled === "boolean" ? { enabled: options.enabled } : {}),
    ...(noProxy === undefined ? {} : { noProxy }),
    ...(probe === undefined ? {} : { probe }),
    debug: options.debug === true,
  }
}
