import { test } from "bun:test"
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
