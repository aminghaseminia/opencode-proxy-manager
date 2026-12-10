import { describe, expect, test } from "bun:test"

import type { ProxyStatus, ProxyTestResult, ProxyView } from "../../src/rpc.js"
import {
  buildProxyMenu,
  deriveProxyName,
  proxyDescription,
  proxyStatusLine,
  testResultText,
} from "../../src/tui/menu.js"

function makeProxy(overrides: Partial<ProxyView> = {}): ProxyView {
  return {
    id: "p1",
    name: "office",
    kind: "http",
    host: "proxy.example.com",
    port: 3128,
    url: "http://proxy.example.com:3128",
    active: false,
    ...overrides,
  }
}

function makeStatus(overrides: Partial<ProxyStatus> = {}): ProxyStatus {
  return {
    enabled: false,
    activeID: null,
    active: null,
    proxies: [],
    bridgePort: null,
    envApplied: false,
    noProxy: "",
    probe: "api.openai.com:443",
    lastError: null,
    ...overrides,
  }
}

describe("buildProxyMenu", () => {
  test("marks the active proxy with the '● ' prefix and no prefix otherwise", () => {
    const active = makeProxy({ id: "a", name: "active-one", active: true })
    const other = makeProxy({ id: "b", name: "other" })
    const menu = buildProxyMenu(
      makeStatus({ enabled: true, activeID: "a", active: active, proxies: [other, active] }),
    )

    expect(menu.options[0]?.title).toBe("other")
    expect(menu.options[1]?.title).toBe("● active-one")
  })

  test("current is the exact option value object of the active proxy", () => {
    const active = makeProxy({ id: "a", name: "active-one", active: true })
    const status = makeStatus({ enabled: true, activeID: "a", active: active, proxies: [active] })
    const menu = buildProxyMenu(status)

    expect(menu.current).toBeDefined()
    expect(menu.current?.type).toBe("proxy")
    const activeOption = menu.options.find((option) => option.title.startsWith("● "))
    expect(activeOption).toBeDefined()
    // Reference-identical, per the module's documented contract.
    expect(menu.current).toBe(activeOption?.value)
  })

  test("current is undefined when nothing is active", () => {
    const menu = buildProxyMenu(makeStatus({ proxies: [makeProxy()] }))
    expect(menu.current).toBeUndefined()
  })

  test("title reflects enabled state", () => {
    expect(buildProxyMenu(makeStatus({ enabled: true })).title).toBe("Proxy manager · enabled")
    expect(buildProxyMenu(makeStatus({ enabled: false })).title).toBe("Proxy manager · disabled")
  })

  test("title surfaces a startup or bridge error", () => {
    expect(buildProxyMenu(makeStatus({ enabled: false, lastError: "bridge failed" })).title).toBe(
      "Proxy manager · disabled · error",
    )
  })

  test("zero proxies: only add and no-proxy actions", () => {
    const menu = buildProxyMenu(makeStatus())
    expect(menu.options.map((option) => option.value.type)).toEqual(["add", "no-proxy"])
  })

  test("test option appears only when a proxy is active", () => {
    const withActive = buildProxyMenu(
      makeStatus({
        enabled: true,
        activeID: "a",
        active: makeProxy({ id: "a", name: "active-one" }),
        proxies: [makeProxy({ id: "a", name: "active-one" })],
      }),
    )
    expect(withActive.options.some((option) => option.value.type === "test")).toBe(true)
    const testOption = withActive.options.find((option) => option.value.type === "test")
    expect(testOption?.description).toBe("Check connectivity through active-one.")

    const withoutActive = buildProxyMenu(makeStatus({ proxies: [makeProxy()] }))
    expect(withoutActive.options.some((option) => option.value.type === "test")).toBe(false)
  })

  test("remove option appears only when proxies exist", () => {
    expect(buildProxyMenu(makeStatus()).options.some((o) => o.value.type === "remove")).toBe(false)
    expect(
      buildProxyMenu(makeStatus({ proxies: [makeProxy()] })).options.some(
        (option) => option.value.type === "remove",
      ),
    ).toBe(true)
  })

  test("disable option appears only when enabled", () => {
    expect(buildProxyMenu(makeStatus({ enabled: true })).options.some((o) => o.value.type === "disable")).toBe(
      true,
    )
    expect(buildProxyMenu(makeStatus({ enabled: false })).options.some((o) => o.value.type === "disable")).toBe(
      false,
    )
  })

  test("no-proxy description shows the current bypass list when set", () => {
    const menu = buildProxyMenu(makeStatus({ noProxy: "localhost,127.0.0.1" }))
    const option = menu.options.find((candidate) => candidate.value.type === "no-proxy")
    expect(option?.description).toBe("Current bypass list: localhost,127.0.0.1")
  })
})

describe("proxyStatusLine", () => {
  test("enabled with an active proxy", () => {
    const status = makeStatus({
      enabled: true,
      activeID: "a",
      active: makeProxy({ id: "a", name: "office", kind: "socks5", host: "10.0.0.2", port: 1080 }),
    })
    expect(proxyStatusLine(status)).toBe("Proxy enabled · office (SOCKS5) · 10.0.0.2:1080")
  })

  test("enabled without an active proxy says so explicitly", () => {
    expect(proxyStatusLine(makeStatus({ enabled: true }))).toBe("Proxy enabled · no active proxy")
  })

  test("appends the last error when one is present", () => {
    expect(proxyStatusLine(makeStatus({ enabled: false, lastError: "bridge failed" }))).toBe(
      "Proxy disabled · no active proxy · error: bridge failed",
    )
  })

  test("disabled state", () => {
    expect(proxyStatusLine(makeStatus({ enabled: false }))).toBe("Proxy disabled · no active proxy")
    const active = makeProxy({ name: "office" })
    expect(proxyStatusLine(makeStatus({ enabled: false, activeID: "a", active: active }))).toBe(
      "Proxy disabled · office (HTTP / web) · proxy.example.com:3128",
    )
  })
})

describe("testResultText", () => {
  test("ok result rounds the latency", () => {
    const result: ProxyTestResult = { ok: true, target: "api.openai.com:443", latencyMs: 123.6, error: null }
    expect(testResultText(result)).toBe(
      ["Result: ok", "Target: api.openai.com:443", "Latency: 124 ms", "Error: none"].join("\n"),
    )
  })

  test("failed result includes the error", () => {
    const result: ProxyTestResult = { ok: false, target: "example.com:443", latencyMs: null, error: "ETIMEDOUT" }
    expect(testResultText(result)).toBe(
      ["Result: failed", "Target: example.com:443", "Latency: n/a", "Error: ETIMEDOUT"].join("\n"),
    )
  })

  test("null latency renders as n/a", () => {
    const result: ProxyTestResult = { ok: true, target: "example.com:443", latencyMs: null, error: null }
    expect(testResultText(result)).toContain("Latency: n/a")
  })
})

describe("deriveProxyName", () => {
  test("http URL with explicit port", () => {
    expect(deriveProxyName("http://proxy.example.com:3128")).toBe("proxy.example.com:3128")
  })

  test("https URL without port defaults to 443", () => {
    expect(deriveProxyName("https://secure.example.com")).toBe("secure.example.com:443")
  })

  test("socks5 URL without port defaults to 1080", () => {
    expect(deriveProxyName("socks5://tor.example.com")).toBe("tor.example.com:1080")
    expect(deriveProxyName("socks5://tor.example.com:1081")).toBe("tor.example.com:1081")
    expect(deriveProxyName("socks5://tor.example.com/")).toBe("tor.example.com:1080")
  })

  test("web:// is accepted as an alias for http://", () => {
    expect(deriveProxyName("web://proxy.example.com:8080")).toBe("proxy.example.com:8080")
  })

  test("missing scheme defaults to http on port 80", () => {
    expect(deriveProxyName("proxy.example.com")).toBe("proxy.example.com:80")
    expect(deriveProxyName("proxy.example.com:3128")).toBe("proxy.example.com:3128")
  })

  test("keeps IPv6 brackets so the derived name stays parseable", () => {
    expect(deriveProxyName("http://[2001:db8::1]:8080")).toBe("[2001:db8::1]:8080")
  })

  test("throws on invalid URLs", () => {
    expect(() => deriveProxyName("")).toThrow()
    expect(() => deriveProxyName("ftp://proxy.example.com")).toThrow()
    expect(() => deriveProxyName("not a url at all")).toThrow()
  })
})

describe("proxyDescription", () => {
  test("kind label, host:port and the already-masked url", () => {
    const proxy = makeProxy({
      kind: "socks5h",
      host: "10.0.0.2",
      port: 1080,
      url: "socks5h://***:***@10.0.0.2:1080",
    })
    expect(proxyDescription(proxy)).toBe("SOCKS5 (remote DNS) · 10.0.0.2:1080 · socks5h://***:***@10.0.0.2:1080")
  })

  test("http proxies use the HTTP / web label", () => {
    expect(proxyDescription(makeProxy())).toBe("HTTP / web · proxy.example.com:3128 · http://proxy.example.com:3128")
  })
})