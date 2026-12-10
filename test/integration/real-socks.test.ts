import { expect, test } from "bun:test"
import { Bridge, probe } from "../../src/proxy/bridge.js"
import { parseProxy } from "../../src/proxy/types.js"

const socksURL = process.env.OPENCODE_PROXY_TEST_SOCKS
const gated = socksURL ? test : test.skip

/**
 * Real-network smoke test, opt-in only:
 *
 *   OPENCODE_PROXY_TEST_SOCKS=socks5://127.0.0.1:1080 bun test test/integration
 *
 * The unit suite never depends on this proxy or on internet access.
 */
gated(
  "probes example.com:443 through the configured real SOCKS5 proxy",
  async () => {
    if (!socksURL) return
    const parsed = parseProxy({ id: "real-socks", name: "real socks", url: socksURL })
    const bridge = await Bridge.start(parsed)
    try {
      const latency = await probe(parsed, "example.com", 443, 15_000)
      if (!Number.isFinite(latency) || latency < 0) {
        throw new Error(`probe returned an invalid latency: ${latency}`)
      }
    } finally {
      await bridge.close()
    }
  },
  25_000,
)

gated(
  "fetches an HTTPS page through the bridge using the standard proxy variables",
  async () => {
    if (!socksURL) return
    const parsed = parseProxy({ id: "real-socks", name: "real socks", url: socksURL })
    const bridge = await Bridge.start(parsed)
    const keys = [
      "HTTP_PROXY",
      "http_proxy",
      "HTTPS_PROXY",
      "https_proxy",
      "ALL_PROXY",
      "all_proxy",
      "NO_PROXY",
      "no_proxy",
    ] as const
    const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
    try {
      for (const key of keys.slice(0, 6)) process.env[key] = bridge.url
      process.env.NO_PROXY = "127.0.0.1,localhost,::1"
      process.env.no_proxy = process.env.NO_PROXY
      const response = await fetch("https://example.com", { signal: AbortSignal.timeout(20_000) })
      expect(response.status).toBe(200)
      expect(await response.text()).toContain("Example Domain")
    } finally {
      for (const key of keys) {
        const value = saved[key]
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      await bridge.close()
    }
  },
  30_000,
)
