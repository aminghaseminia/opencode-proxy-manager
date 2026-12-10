import type { ProxyLogger } from "./types.js"

const PROXY_KEYS = [
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
] as const

const NO_PROXY_KEYS = ["NO_PROXY", "no_proxy"] as const

const TRACKED_KEYS = [...PROXY_KEYS, ...NO_PROXY_KEYS] as const

export const LOOPBACK_NO_PROXY = ["127.0.0.1", "localhost", "::1", "[::1]"] as const

type EnvRecord = Record<string, string | undefined>
type EnvSnapshot = Record<string, string | undefined>

function mergeNoProxy(...sources: Array<string | undefined>): string {
  const entries: string[] = []
  const seen = new Set<string>()
  for (const source of sources) {
    if (!source) continue
    for (const part of source.split(",")) {
      const entry = part.trim()
      if (!entry) continue
      const key = entry.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      entries.push(entry)
    }
  }
  for (const entry of LOOPBACK_NO_PROXY) {
    const key = entry.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    entries.push(entry)
  }
  return entries.join(",")
}

/**
 * Owns the proxy-related process environment variables.
 *
 * `capture` records the environment once (normally at plugin setup), `apply`
 * points every proxy variable at the local bridge, `clear` is an internal/test
 * helper for a forced direct connection, and `restore` puts back the exact
 * captured values. The manager uses `restore` when the plugin is disabled so a
 * pre-existing system/corporate proxy is never silently removed.
 */
export class ProxyEnvironment {
  private readonly env: EnvRecord
  private readonly log: ProxyLogger | undefined
  private captured: EnvSnapshot | null = null
  private active = false

  constructor(env: EnvRecord = process.env, log?: ProxyLogger) {
    this.env = env
    this.log = log
  }

  /** Record the startup environment. Calling it again is a no-op. */
  capture(): EnvSnapshot {
    if (!this.captured) {
      const snapshot: EnvSnapshot = {}
      for (const key of TRACKED_KEYS) snapshot[key] = this.env[key]
      this.captured = snapshot
    }
    return { ...this.captured }
  }

  apply(proxyURL: string, noProxy: string): void {
    const captured = this.capture()
    for (const key of PROXY_KEYS) this.env[key] = proxyURL
    const merged = mergeNoProxy(
      captured.NO_PROXY,
      captured.no_proxy,
      noProxy,
    )
    for (const key of NO_PROXY_KEYS) this.env[key] = merged
    this.active = true
  }

  /**
   * Remove the bridge variables and restore the startup no-proxy lists.
   * This forces a direct connection; the manager intentionally uses
   * `restore()` instead when disabled.
   */
  clear(): void {
    if (!this.active) return
    for (const key of PROXY_KEYS) delete this.env[key]
    const captured = this.captured
    if (!captured) return
    for (const key of NO_PROXY_KEYS) {
      const value = captured[key]
      if (value === undefined) delete this.env[key]
      else this.env[key] = value
    }
    this.active = false
  }

  restore(): void {
    if (!this.captured) return
    for (const key of TRACKED_KEYS) {
      const value = this.captured[key]
      if (value === undefined) delete this.env[key]
      else this.env[key] = value
    }
    this.active = false
    try {
      this.log?.debug?.("proxy environment restored")
    } catch {
      // A broken logger must never break cleanup.
    }
  }

  get applied(): boolean {
    return this.active
  }

  /** Current values of the managed keys, suitable for status output. */
  snapshot(): EnvSnapshot {
    const result: EnvSnapshot = {}
    for (const key of TRACKED_KEYS) result[key] = this.env[key]
    return result
  }
}
