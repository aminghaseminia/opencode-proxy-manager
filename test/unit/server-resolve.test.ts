import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { resolveProxyRef, requireProxyRef } from "../../src/server/resolve.js"
import { normalizeProxyURL } from "../../src/server/url.js"
import type { ProxyEntry } from "../../src/proxy/types.js"

const proxies: readonly ProxyEntry[] = [
  {
    id: "p1",
    name: "Corporate",
    url: "http://alice:s3cret@proxy.example.com:8080/",
  },
  {
    id: "p2",
    name: "SOCKS Backup",
    url: "socks5://127.0.0.1:1080/",
  },
  {
    id: "p3",
    name: "https://proxy.example.com:8443/",
    url: "https://proxy.example.com:8443/",
  },
]

describe("resolveProxyRef", () => {
  it("prefers an exact id", () => {
    assert.equal(resolveProxyRef(proxies, "p2")?.id, "p2")
  })

  it("matches names case-insensitively and trims the input", () => {
    assert.equal(resolveProxyRef(proxies, "  corporate ")?.id, "p1")
    assert.equal(resolveProxyRef(proxies, "socks backup")?.id, "p2")
  })

  it("matches an exact URL with credentials", () => {
    assert.equal(resolveProxyRef(proxies, "http://alice:s3cret@proxy.example.com:8080/")?.id, "p1")
  })

  it("matches an equivalent normalized URL", () => {
    assert.equal(resolveProxyRef(proxies, "socks5://127.0.0.1:1080")?.id, "p2")
    assert.equal(resolveProxyRef(proxies, "https://proxy.example.com:8443")?.id, "p3")
  })

  it("does not resolve partial names or host:port substrings", () => {
    assert.equal(resolveProxyRef(proxies, "Corp"), undefined)
    assert.equal(resolveProxyRef(proxies, "proxy.example.com:8080"), undefined)
  })

  it("returns undefined for empty or invalid references", () => {
    assert.equal(resolveProxyRef(proxies, "   "), undefined)
    assert.equal(resolveProxyRef(proxies, "ftp://proxy.example.com"), undefined)
  })

  it("requireProxyRef throws a concise error", () => {
    assert.throws(() => requireProxyRef(proxies, "missing"), /Proxy not found: missing/)
    assert.throws(() => requireProxyRef(proxies, ""), /Proxy not found: \(empty reference\)/)
  })

  it("does not leak credentials from an unresolved URL reference", () => {
    assert.throws(
      () => requireProxyRef([], "socks5://user:secret@127.0.0.1:1080"),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.doesNotMatch(error.message, /secret/)
        assert.match(error.message, /socks5:\/\/\*\*\*:\*\*\*@127\.0\.0\.1:1080/)
        return true
      },
    )
  })
})

describe("normalizeProxyURL", () => {
  it("accepts an authority-only SOCKS URL without a trailing slash", () => {
    assert.equal(normalizeProxyURL("socks5://127.0.0.1:1080").toString(), "socks5://127.0.0.1:1080/")
    assert.equal(normalizeProxyURL("socks5h://user:pass@127.0.0.1:1080").toString(), "socks5h://user:pass@127.0.0.1:1080/")
  })

  it("keeps normal http URLs and the web alias working", () => {
    assert.equal(normalizeProxyURL("http://proxy.example.com:8080").toString(), "http://proxy.example.com:8080/")
    assert.equal(normalizeProxyURL("web://proxy.example.com:8080").toString(), "http://proxy.example.com:8080/")
  })
})
