import { describe, it } from "node:test"
import assert from "node:assert/strict"
import type { ProxyState } from "../../src/proxy/types.js"
import { adaptManager, normalizeStatus } from "../../src/server/manager.js"
import { createOfflineManager } from "../../src/server/offline.js"
import { parsePluginOptions } from "../../src/server/options.js"

const state: ProxyState = {
  version: 1,
  enabled: true,
  activeId: "p1",
  proxies: [
    { id: "p1", name: "Corporate", url: "http://alice:s3cret@proxy.example.com:8080/" },
    { id: "p2", name: "Backup", url: "socks5://127.0.0.1:1080/" },
  ],
  noProxy: "127.0.0.1,localhost,::1",
  probe: "api.openai.com:443",
}

function cleanState(): ProxyState {
  return JSON.parse(JSON.stringify(state)) as ProxyState
}

describe("normalizeStatus", () => {
  it("projects rich core status and masks credentials", () => {
    const status = normalizeStatus(
      {
        state: cleanState(),
        bridge: { port: 4321 },
        environment: { applied: true },
        lastError: null,
      },
      cleanState(),
    )
    assert.equal(status.enabled, true)
    assert.equal(status.activeID, "p1")
    assert.equal(status.active?.name, "Corporate")
    assert.equal(status.bridgePort, 4321)
    assert.equal(status.envApplied, true)
    assert.equal(status.proxies.length, 2)
    assert.match(status.active?.url ?? "", /\*\*\*:\*\*\*@/)
    assert.doesNotMatch(JSON.stringify(status), /s3cret/)
  })

  it("falls back to state when the manager has no status value", () => {
    const status = normalizeStatus(undefined, cleanState())
    assert.equal(status.activeID, "p1")
    assert.equal(status.bridgePort, null)
    assert.equal(status.envApplied, false)
  })
})

describe("adaptManager", () => {
  it("supports status getters, object add and positional update", async () => {
    const store = { state: cleanState() }
    let disposed = false
    const raw = {
      get status() {
        return {
          state: store.state,
          bridge: { port: 5555 },
          environment: { applied: true },
          lastError: null,
        }
      },
      add(input: { name?: string; url: string }) {
        store.state = {
          ...store.state,
          proxies: [
            ...store.state.proxies,
            { id: "p3", name: input.name ?? "New", url: "https://proxy.example.com:8443/" },
          ],
        }
        return { id: "p3" }
      },
      update(id: string, patch: { name?: string; url?: string }) {
        store.state = {
          ...store.state,
          proxies: store.state.proxies.map((proxy) =>
            proxy.id === id ? { ...proxy, ...(patch.name === undefined ? {} : { name: patch.name }) } : proxy,
          ),
        }
        return { state: store.state, bridge: { port: 5555 }, environment: { applied: true } }
      },
      remove(id: string) {
        store.state = { ...store.state, proxies: store.state.proxies.filter((proxy) => proxy.id !== id) }
      },
      use(id: string) {
        store.state = { ...store.state, activeId: id }
      },
      enable() {},
      disable() {
        store.state = { ...store.state, enabled: false }
      },
      setNoProxy(value: string) {
        store.state = { ...store.state, noProxy: value }
      },
      test(input: { target?: string }) {
        return { ok: true, target: input.target ?? "api.openai.com:443", latencyMs: 12, error: null }
      },
      dispose() {
        disposed = true
      },
    }

    const manager = adaptManager(raw, store)
    const initial = await manager.status()
    assert.equal(initial.bridgePort, 5555)
    assert.equal((await manager.entries()).length, 2)

    const added = await manager.add({ name: "Third", url: "https://proxy.example.com:8443" })
    assert.equal(added.id, "p3")
    assert.equal(added.status.proxies.length, 3)

    const updated = await manager.update({ id: "p3", name: "Renamed" })
    assert.equal(updated.proxies.find((proxy) => proxy.id === "p3")?.name, "Renamed")

    const removed = await manager.remove("p3")
    assert.equal(removed.proxies.length, 2)

    const used = await manager.use("p2")
    assert.equal(used.activeID, "p2")

    const disabled = await manager.disable()
    assert.equal(disabled.enabled, false)

    const noProxy = await manager.setNoProxy("example.internal")
    assert.equal(noProxy.noProxy, "example.internal")

    const tested = await manager.test({ target: "example.com:443" })
    assert.equal(tested.ok, true)
    assert.equal(tested.target, "example.com:443")

    await manager.dispose()
    assert.equal(disposed, true)
  })
})

describe("createOfflineManager", () => {
  it("reports status but rejects mutations", async () => {
    const manager = createOfflineManager({ state: cleanState() }, "bridge failed")
    const status = await manager.status()
    assert.equal(status.enabled, false)
    assert.equal(status.lastError, "bridge failed")
    assert.equal(status.proxies.length, 2)
    await assert.rejects(() => manager.add({ url: "http://proxy.example.com:8080" }), /unavailable: bridge failed/)
    const result = await manager.test({ target: "example.com:443" })
    assert.equal(result.ok, false)
    assert.equal(result.target, "example.com:443")
  })
})

describe("parsePluginOptions", () => {
  it("normalizes valid proxies and skips bad ones without leaking URLs", () => {
    const warnings: string[] = []
    const options = parsePluginOptions(
      {
        proxies: [
          { name: " Corp ", url: "http://alice:s3cret@proxy.example.com:8080" },
          { url: "ftp://proxy.example.com" },
          { url: 42 },
        ],
        active: " Corp ",
        enabled: true,
        noProxy: "example.internal",
        probe: " api.openai.com:443 ",
        debug: true,
      },
      (message) => warnings.push(message),
    )
    assert.equal(options.proxies?.length, 1)
    assert.equal(options.proxies?.[0]?.url, "http://alice:s3cret@proxy.example.com:8080/")
    assert.equal(options.proxies?.[0]?.name, "Corp")
    assert.equal(options.active, "Corp")
    assert.equal(options.enabled, true)
    assert.equal(options.noProxy, "example.internal")
    assert.equal(options.probe, "api.openai.com:443")
    assert.equal(options.debug, true)
    assert.equal(options.forceHttpTransport, true)
    assert.equal(warnings.length, 2)
    assert.ok(warnings.every((warning) => !warning.includes("s3cret")))
  })

  it("normalizes an authority-only SOCKS active URL", () => {
    const options = parsePluginOptions({
      proxies: [{ url: "socks5://127.0.0.1:1080" }],
      active: "socks5://127.0.0.1:1080",
    })
    assert.equal(options.proxies?.[0]?.url, "socks5://127.0.0.1:1080/")
    assert.equal(options.active, "socks5://127.0.0.1:1080/")
  })

  it("allows opting out of the HTTP transport override", () => {
    assert.equal(parsePluginOptions({}).forceHttpTransport, true)
    assert.equal(parsePluginOptions({ forceHttpTransport: false }).forceHttpTransport, false)
  })
})
