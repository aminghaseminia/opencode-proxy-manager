import { describe, expect, test } from "bun:test"
import {
  DEFAULT_PROBE,
  DEFAULT_STATE,
  defaultPort,
  maskURL,
  normalizeProxyInput,
  normalizeState,
  parseProxy,
  proxyKindFromURL,
  proxyURLKey,
  splitHostPort,
} from "../../src/proxy/types.js"

describe("normalizeProxyInput", () => {
  test("adds http:// when the scheme is missing", () => {
    expect(normalizeProxyInput("proxy.example.com:8080").toString()).toBe(
      "http://proxy.example.com:8080/",
    )
    expect(normalizeProxyInput("  127.0.0.1:3128  ").toString()).toBe("http://127.0.0.1:3128/")
  })

  test("accepts web:// as an alias for http://", () => {
    const url = normalizeProxyInput("web://proxy.example.com:8080")
    expect(url.protocol).toBe("http:")
    expect(proxyKindFromURL(url)).toBe("http")
  })

  test("accepts socks5 and https proxies with credentials", () => {
    const socks = normalizeProxyInput("socks5://user:pass@proxy.example.com:1080")
    expect(proxyKindFromURL(socks)).toBe("socks5")
    expect(socks.username).toBe("user")
    const secure = normalizeProxyInput("https://proxy.example.com")
    expect(proxyKindFromURL(secure)).toBe("https")
    expect(defaultPort("https")).toBe(443)
  })

  test("never leaks credentials in validation errors", () => {
    const inputs = [
      "http://user:secret@proxy.example.com:99999",
      "socks5://user:secret@proxy.example.com:not-a-port",
      "user:secret@proxy.example.com:99999",
    ]
    for (const input of inputs) {
      let message = ""
      try {
        normalizeProxyInput(input)
      } catch (error) {
        message = error instanceof Error ? error.message : String(error)
      }
      expect(message).toContain("***")
      expect(message).not.toContain("secret")
      expect(message).not.toContain("user:secret")
    }
  })

  test("rejects unsupported schemes, paths and empty values", () => {
    expect(() => normalizeProxyInput("")).toThrow(/empty/i)
    expect(() => normalizeProxyInput("ftp://proxy.example.com")).toThrow(/Unsupported/i)
    expect(() => normalizeProxyInput("http://proxy.example.com/some/path")).toThrow(/path/i)
    expect(() => normalizeProxyInput("http://proxy.example.com/?token=1")).toThrow(/path/i)
    expect(() => normalizeProxyInput("http://proxy.example.com/#fragment")).toThrow(/path/i)
    expect(() => normalizeProxyInput("http://proxy.example.com:0")).toThrow(/port/i)
    expect(() => normalizeProxyInput("http://proxy.example.com:70000")).toThrow()
  })
})

describe("parseProxy", () => {
  test("decodes credentials and builds the Basic header", () => {
    const parsed = parseProxy({
      id: "p1",
      name: "Work",
      url: "http://user%40name:pa%25ss@proxy.example.com:8080",
    })
    expect(parsed.kind).toBe("http")
    expect(parsed.host).toBe("proxy.example.com")
    expect(parsed.port).toBe(8080)
    expect(parsed.username).toBe("user@name")
    expect(parsed.password).toBe("pa%ss")
    expect(parsed.authorization).toBe(
      `Basic ${Buffer.from("user@name:pa%ss").toString("base64")}`,
    )
    expect(parsed.displayURL).toBe("http://proxy.example.com:8080")
  })

  test("uses the scheme default port and no authorization without credentials", () => {
    const parsed = parseProxy({ id: "p1", name: "Socks", url: "socks5://127.0.0.1" })
    expect(parsed.port).toBe(1080)
    expect(parsed.username).toBeNull()
    expect(parsed.authorization).toBeNull()
  })
})

describe("maskURL", () => {
  test("masks both credentials", () => {
    expect(maskURL("http://user:secret@127.0.0.1:8080")).toBe(
      "http://***:***@127.0.0.1:8080",
    )
  })

  test("leaves credential-free URLs alone", () => {
    expect(maskURL("socks5://127.0.0.1:1080")).toBe("socks5://127.0.0.1:1080")
  })

  test("falls back to a regex for unparseable input", () => {
    expect(maskURL("bad url //user:pass@host")).toBe("bad url //***@host")
  })
})

describe("proxyURLKey", () => {
  test("is case-insensitive and scheme normalized", () => {
    expect(proxyURLKey("HTTP://Proxy.Example.com:8080")).toBe(
      proxyURLKey("http://proxy.example.com:8080"),
    )
  })
})

describe("splitHostPort", () => {
  test("parses a host and an explicit port", () => {
    expect(splitHostPort("example.com:8080")).toEqual({ host: "example.com", port: 8080 })
  })

  test("defaults to 443 when no port is present", () => {
    expect(splitHostPort("example.com")).toEqual({ host: "example.com", port: 443 })
    expect(splitHostPort("[2001:db8::1]")).toEqual({ host: "2001:db8::1", port: 443 })
    expect(splitHostPort("::1")).toEqual({ host: "::1", port: 443 })
  })

  test("parses bracketed IPv6 with a port", () => {
    expect(splitHostPort("[::1]:3128")).toEqual({ host: "::1", port: 3128 })
    expect(splitHostPort("[2001:db8::1]:8443")).toEqual({
      host: "2001:db8::1",
      port: 8443,
    })
  })

  test("rejects malformed values", () => {
    expect(() => splitHostPort("")).toThrow()
    expect(() => splitHostPort("[::1")).toThrow()
    expect(() => splitHostPort("[::1]junk")).toThrow()
    expect(() => splitHostPort("host:abc")).toThrow()
    expect(() => splitHostPort("host:0")).toThrow()
    expect(() => splitHostPort("host:70000")).toThrow()
  })
})

describe("normalizeState", () => {
  test("returns sane defaults for non-object values", () => {
    expect(normalizeState(null)).toEqual(DEFAULT_STATE)
    expect(normalizeState("garbage")).toEqual(DEFAULT_STATE)
    expect(normalizeState({ version: 2 })).toEqual(DEFAULT_STATE)
  })

  test("keeps valid entries, drops invalid ones and fills default names", () => {
    const state = normalizeState({
      version: 1,
      enabled: true,
      activeId: "a",
      proxies: [
        { id: "a", url: "web://proxy.example.com" },
        { id: "b", url: "https://proxy.example.com" },
        { id: "a", url: "socks5://127.0.0.1:1080" },
        { id: "c", url: "ftp://nope" },
        { url: "http://missing-id.example.com" },
      ],
      noProxy: "corp.test",
      probe: "  example.com:443  ",
    })
    expect(state.version).toBe(1)
    expect(state.enabled).toBe(true)
    expect(state.activeId).toBe("a")
    expect(state.proxies.map((entry) => entry.id)).toEqual(["a", "b"])
    expect(state.proxies[0]?.url).toBe("http://proxy.example.com/")
    expect(state.proxies[0]?.name).toBe("proxy.example.com:80")
    expect(state.proxies[1]?.name).toBe("proxy.example.com:443")
    expect(state.noProxy).toBe("corp.test")
    expect(state.probe).toBe("example.com:443")
  })

  test("drops duplicate URLs case-insensitively", () => {
    const state = normalizeState({
      version: 1,
      proxies: [
        { id: "a", url: "HTTP://Proxy.Example.com:8080" },
        { id: "b", url: "http://proxy.example.com:8080" },
      ],
    })
    expect(state.proxies).toHaveLength(1)
  })

  test("clears an active id that does not exist", () => {
    const state = normalizeState({
      version: 1,
      enabled: true,
      activeId: "missing",
      proxies: [{ id: "a", url: "http://proxy.example.com:8080" }],
    })
    expect(state.activeId).toBeNull()
    expect(state.enabled).toBe(false)
  })

  test("uses the default probe when missing or blank", () => {
    expect(normalizeState({ version: 1, probe: "   " }).probe).toBe(DEFAULT_PROBE)
    expect(normalizeState({ version: 1 }).probe).toBe(DEFAULT_PROBE)
  })
})
