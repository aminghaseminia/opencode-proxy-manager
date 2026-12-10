import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  formatAddOutcome,
  formatList,
  formatProxySummary,
  formatStatus,
  formatTestResult,
  redactCredentials,
} from "../../src/server/format.js"
import type { ProxyStatus, ProxyView } from "../../src/rpc.js"

const active: ProxyView = {
  id: "p1",
  name: "Corporate",
  kind: "http",
  host: "proxy.example.com",
  port: 8080,
  url: "http://***:***@proxy.example.com:8080",
  active: true,
}

const backup: ProxyView = {
  id: "p2",
  name: "SOCKS Backup",
  kind: "socks5",
  host: "127.0.0.1",
  port: 1080,
  url: "socks5://127.0.0.1:1080",
  active: false,
}

const enabledStatus: ProxyStatus = {
  enabled: true,
  activeID: "p1",
  active,
  proxies: [active, backup],
  bridgePort: 43123,
  envApplied: true,
  noProxy: "127.0.0.1,localhost,::1,.internal",
  probe: "api.openai.com:443",
  lastError: null,
}

describe("formatStatus", () => {
  it("contains state, active proxy, bridge, bypass list and ids", () => {
    const text = formatStatus(enabledStatus)
    assert.match(text, /Proxy manager: enabled/)
    assert.match(text, /Active: Corporate \(p1\)/)
    assert.match(text, /HTTP \/ web/)
    assert.match(text, /proxy\.example\.com:8080/)
    assert.match(text, /Bridge: 127\.0\.0\.1:43123/)
    assert.match(text, /NO_PROXY: 127\.0\.0\.1,localhost,::1,\.internal/)
    assert.match(text, /Proxies \(2\):/)
    assert.match(text, /SOCKS Backup \(p2\)/)
    assert.match(text, /Changes apply to new requests immediately\./)
  })

  it("never leaks raw credentials", () => {
    const text = formatStatus(enabledStatus)
    assert.doesNotMatch(text, /s3cret/)
    assert.match(text, /http:\/\/\*\*\*:\*\*\*@proxy\.example\.com:8080/)
  })

  it("shows disabled state and a retained active proxy", () => {
    const text = formatStatus({
      ...enabledStatus,
      enabled: false,
      envApplied: false,
      bridgePort: null,
      proxies: [{ ...active, active: false }, backup],
    })
    assert.match(text, /Proxy manager: disabled/)
    assert.match(text, /retained, not in use/)
    assert.match(text, /Bridge: not running/)
  })

  it("reports no proxies and errors without breaking the layout", () => {
    const text = formatStatus({
      ...enabledStatus,
      enabled: false,
      activeID: null,
      active: null,
      proxies: [],
      bridgePort: null,
      envApplied: false,
      lastError: "connect failed for http://alice:s3cret@proxy.example.com:8080",
    })
    assert.match(text, /Proxies: none/)
    assert.match(text, /Active: none/)
    assert.match(text, /Last error: connect failed for http:\/\/\*\*\*:\*\*\*@proxy\.example\.com:8080/)
    assert.doesNotMatch(text, /s3cret/)
  })
})

describe("formatList", () => {
  it("lists every proxy with its active marker and id", () => {
    const text = formatList(enabledStatus)
    assert.match(text, /Proxies \(2\):/)
    assert.match(text, /\* Corporate \(p1\)/)
    assert.match(text, /- SOCKS Backup \(p2\)/)
    assert.match(text, /Active: Corporate \(p1\)/)
  })
})

describe("formatProxySummary", () => {
  it("normalizes whitespace and masks the URL", () => {
    const text = formatProxySummary({ ...active, name: "  Line\nBreak  " })
    assert.match(text, /^Line Break \(p1\)/)
    assert.doesNotMatch(text, /\n/)
  })
})

describe("formatAddOutcome", () => {
  it("shows the id and resulting status", () => {
    const text = formatAddOutcome("p2", enabledStatus)
    assert.match(text, /Added proxy SOCKS Backup \(p2\)\./)
    assert.match(text, /Proxy manager: enabled/)
  })
})

describe("formatTestResult", () => {
  it("formats success", () => {
    const text = formatTestResult(
      { ok: true, target: "api.openai.com:443", latencyMs: 123.6, error: null },
      "Corporate",
    )
    assert.match(text, /Proxy test: ok/)
    assert.match(text, /Proxy: Corporate/)
    assert.match(text, /Target: api\.openai\.com:443/)
    assert.match(text, /Latency: 124 ms/)
  })

  it("formats failure with a masked error", () => {
    const text = formatTestResult({
      ok: false,
      target: "api.openai.com:443",
      latencyMs: null,
      error: "proxy http://bob:hunter2@proxy.example.com:8080 refused",
    })
    assert.match(text, /Proxy test: failed/)
    assert.match(text, /Latency: n\/a/)
    assert.doesNotMatch(text, /hunter2/)
  })
})

describe("redactCredentials", () => {
  it("redacts URLs in arbitrary text", () => {
    assert.equal(
      redactCredentials("failed via https://user:pass@example.com/path"),
      "failed via https://***:***@example.com/path",
    )
  })
})
