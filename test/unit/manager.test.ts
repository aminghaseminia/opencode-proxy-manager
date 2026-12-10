import { describe, expect, test } from "bun:test"
import * as net from "node:net"
import { ProxyEnvironment } from "../../src/proxy/env.js"
import { ProxyManager, type ProxyManagerOptions } from "../../src/proxy/manager.js"
import { ProxyStore, type StorageAdapter } from "../../src/proxy/store.js"
import {
  basicAuthHeader,
  connectSocket,
  readBytes,
  readHttpHead,
  startEchoServer,
  startHttpProxy,
} from "../fixtures/index.js"

class MemoryStorage implements StorageAdapter {
  readonly values = new Map<string, unknown>()

  async get(key: string): Promise<unknown> {
    return this.values.get(key)
  }

  async set(key: string, value: unknown): Promise<void> {
    this.values.set(key, structuredClone(value))
  }

  async remove(key: string): Promise<void> {
    this.values.delete(key)
  }
}

interface Harness {
  readonly manager: ProxyManager
  readonly vars: Record<string, string | undefined>
  readonly env: ProxyEnvironment
  readonly storage: MemoryStorage
}

async function createManager(
  options: {
    storage?: MemoryStorage
    vars?: Record<string, string | undefined>
    plugin?: ProxyManagerOptions
    env?: ProxyEnvironment
  } = {},
): Promise<Harness> {
  const storage = options.storage ?? new MemoryStorage()
  const vars = options.vars ?? {}
  const env = options.env ?? new ProxyEnvironment(vars)
  const store = await ProxyStore.load(storage)
  const manager = await ProxyManager.create({
    store,
    env,
    options: options.plugin,
  })
  return { manager, vars, env, storage }
}

async function unusedPort(): Promise<number> {
  const server = net.createServer()
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("no port")
  const port = address.port
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

class ControllableEnv extends ProxyEnvironment {
  failNextApply = false

  override apply(proxyURL: string, noProxy: string): void {
    if (this.failNextApply) {
      this.failNextApply = false
      throw new Error("simulated environment failure")
    }
    super.apply(proxyURL, noProxy)
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function openTunnelViaEnv(proxyValue: string, target: string): Promise<net.Socket> {
  const url = new URL(proxyValue)
  const socket = await connectSocket(url.hostname, Number(url.port))
  const authorization = basicAuthHeader(
    decodeURIComponent(url.username),
    decodeURIComponent(url.password),
  )
  socket.write(
    `CONNECT ${target} HTTP/1.1\r\n` +
      `Host: ${target}\r\n` +
      `Proxy-Authorization: ${authorization}\r\n\r\n`,
  )
  const head = await readHttpHead(socket)
  if (head.status !== 200) {
    socket.destroy()
    throw new Error(`CONNECT failed with ${head.status}`)
  }
  return socket
}

describe("ProxyManager lifecycle", () => {
  test("adds, activates, tests and disables a proxy", async () => {
    const upstream = await startHttpProxy()
    const echo = await startEchoServer()
    const vars = { NO_PROXY: "corp.test" }
    const harness = await createManager({ vars })
    try {
      const added = await harness.manager.add({
        name: "Local web proxy",
        url: `127.0.0.1:${upstream.port}`,
      })
      expect(added.id).toBeTruthy()
      expect(added.status.enabled).toBe(false)
      expect(added.status.proxies).toHaveLength(1)
      expect(added.status.proxies[0]).toMatchObject({
        id: added.id,
        name: "Local web proxy",
        kind: "http",
        host: "127.0.0.1",
        port: upstream.port,
        url: `http://127.0.0.1:${upstream.port}`,
        active: false,
      })

      const active = await harness.manager.use(added.id)
      expect(active.enabled).toBe(true)
      expect(active.activeID).toBe(added.id)
      expect(active.active?.id).toBe(added.id)
      expect(active.bridgePort).toBeGreaterThan(0)
      expect(active.envApplied).toBe(true)
      expect(harness.vars.HTTP_PROXY).toStartWith("http://opencode:")
      expect(harness.vars.HTTP_PROXY).toContain(`@127.0.0.1:${active.bridgePort}`)
      expect(harness.vars.HTTPS_PROXY).toBe(harness.vars.HTTP_PROXY)
      expect(harness.vars.NO_PROXY).toContain("corp.test")
      expect(harness.vars.NO_PROXY).toContain("localhost")

      const result = await harness.manager.test({ target: `${echo.host}:${echo.port}` })
      expect(result.ok).toBe(true)
      expect(result.target).toBe(`${echo.host}:${echo.port}`)
      expect(result.latencyMs).not.toBeNull()

      const disabled = await harness.manager.disable()
      expect(disabled.enabled).toBe(false)
      expect(disabled.bridgePort).toBeNull()
      expect(disabled.envApplied).toBe(false)
      expect(harness.vars.HTTP_PROXY).toBeUndefined()
      expect(harness.vars.HTTPS_PROXY).toBeUndefined()
      expect("HTTP_PROXY" in harness.vars).toBe(false)
      expect("HTTPS_PROXY" in harness.vars).toBe(false)
      expect(harness.vars.ALL_PROXY).toBeUndefined()
      expect("all_proxy" in harness.vars).toBe(false)
      expect(harness.vars.NO_PROXY).toBe("corp.test")
    } finally {
      await harness.manager.dispose()
      await upstream.close()
      await echo.close()
    }
  })

  test("disable restores the exact startup proxy while the old bridge drains", async () => {
    const upstream = await startHttpProxy()
    const echo = await startEchoServer()
    const startup = {
      HTTP_PROXY: "http://corp.example.com:8080",
      HTTPS_PROXY: "http://corp.example.com:8080",
      ALL_PROXY: "socks5://corp.example.com:1080",
      NO_PROXY: "corp.test",
    }
    const vars: Record<string, string | undefined> = { ...startup }
    const harness = await createManager({ vars })
    let tunnel: net.Socket | null = null
    try {
      const added = await harness.manager.add({
        url: `http://127.0.0.1:${upstream.port}`,
        use: true,
      })
      const bridgeEnv = harness.vars.HTTP_PROXY
      expect(bridgeEnv).toContain("opencode:")
      expect(bridgeEnv).not.toBe(startup.HTTP_PROXY)

      tunnel = await openTunnelViaEnv(bridgeEnv ?? "", `${echo.host}:${echo.port}`)
      tunnel.write("before-disable")
      expect((await readBytes(tunnel, 14)).toString()).toBe("before-disable")

      const disabled = await harness.manager.disable()
      expect(disabled.enabled).toBe(false)
      expect(disabled.activeID).toBe(added.id)
      expect(disabled.envApplied).toBe(false)
      expect(harness.vars.HTTP_PROXY).toBe(startup.HTTP_PROXY)
      expect(harness.vars.HTTPS_PROXY).toBe(startup.HTTPS_PROXY)
      expect(harness.vars.ALL_PROXY).toBe(startup.ALL_PROXY)
      expect("all_proxy" in harness.vars).toBe(false)
      expect(harness.vars.NO_PROXY).toBe(startup.NO_PROXY)

      // The environment is restored, but the in-flight tunnel is still open.
      tunnel.write("after-disable")
      expect((await readBytes(tunnel, 13)).toString()).toBe("after-disable")
    } finally {
      tunnel?.destroy()
      await harness.manager.dispose()
      await upstream.close()
      await echo.close()
    }
  })

  test("switching proxies leaves an established tunnel usable", async () => {
    const first = await startHttpProxy()
    const second = await startHttpProxy()
    const echo = await startEchoServer()
    const harness = await createManager()
    let tunnel: net.Socket | null = null
    try {
      const a = await harness.manager.add({
        url: `http://127.0.0.1:${first.port}`,
        use: true,
      })
      const oldPort = harness.manager.status.bridgePort
      expect(oldPort).not.toBeNull()
      tunnel = await openTunnelViaEnv(
        harness.vars.HTTP_PROXY ?? "",
        `${echo.host}:${echo.port}`,
      )
      tunnel.write("before-switch")
      expect((await readBytes(tunnel, 13)).toString()).toBe("before-switch")

      const b = await harness.manager.add({ url: `http://127.0.0.1:${second.port}` })
      const switched = await harness.manager.use(b.id)
      expect(switched.activeID).toBe(b.id)
      expect(switched.bridgePort).not.toBe(oldPort)
      expect(harness.vars.HTTP_PROXY).toContain(`:${switched.bridgePort}`)

      tunnel.write("after-switch")
      expect((await readBytes(tunnel, 12)).toString()).toBe("after-switch")

      await delay(25)
      await expect(connectSocket("127.0.0.1", oldPort ?? 0, 500)).rejects.toThrow()
      expect(harness.manager.status.proxies.find((view) => view.id === a.id)?.active).toBe(false)
    } finally {
      tunnel?.destroy()
      await harness.manager.dispose()
      await first.close()
      await second.close()
      await echo.close()
    }
  })

  test("add with use activates immediately and rejects duplicate URLs", async () => {
    const upstream = await startHttpProxy()
    const harness = await createManager()
    try {
      const added = await harness.manager.add({
        url: `http://127.0.0.1:${upstream.port}`,
        use: true,
      })
      expect(added.status.enabled).toBe(true)
      expect(added.status.activeID).toBe(added.id)
      expect(added.status.bridgePort).not.toBeNull()

      await expect(
        harness.manager.add({ url: `web://127.0.0.1:${upstream.port}` }),
      ).rejects.toThrow(/already exists/i)
      expect(harness.manager.status.proxies).toHaveLength(1)
    } finally {
      await harness.manager.dispose()
      await upstream.close()
    }
  })

  test("updates names and URLs and restarts the bridge when the active URL changes", async () => {
    const first = await startHttpProxy()
    const second = await startHttpProxy()
    const harness = await createManager()
    try {
      const added = await harness.manager.add({
        url: `http://127.0.0.1:${first.port}`,
        use: true,
      })
      const firstPort = harness.manager.status.bridgePort
      expect(firstPort).not.toBeNull()

      const renamed = await harness.manager.update({ id: added.id, name: "Renamed" })
      expect(renamed.proxies[0]?.name).toBe("Renamed")
      expect(renamed.bridgePort).toBe(firstPort)

      const changed = await harness.manager.update({
        id: added.id,
        url: `http://127.0.0.1:${second.port}`,
      })
      expect(changed.bridgePort).not.toBe(firstPort)
      expect(changed.envApplied).toBe(true)
      expect(changed.proxies[0]?.port).toBe(second.port)
      expect(harness.vars.HTTP_PROXY).toContain(`:${changed.bridgePort}`)
    } finally {
      await harness.manager.dispose()
      await first.close()
      await second.close()
    }
  })

  test("removing the active proxy disables it and clears the environment", async () => {
    const upstream = await startHttpProxy()
    const harness = await createManager({ vars: { NO_PROXY: "corp.test" } })
    try {
      const added = await harness.manager.add({
        url: `http://127.0.0.1:${upstream.port}`,
        use: true,
      })
      const removed = await harness.manager.remove(added.id)
      expect(removed.enabled).toBe(false)
      expect(removed.activeID).toBeNull()
      expect(removed.active).toBeNull()
      expect(removed.proxies).toHaveLength(0)
      expect(removed.bridgePort).toBeNull()
      expect(harness.vars.HTTP_PROXY).toBeUndefined()
      expect(harness.vars.NO_PROXY).toBe("corp.test")

      await expect(harness.manager.remove(added.id)).rejects.toThrow(/unknown/i)
    } finally {
      await harness.manager.dispose()
      await upstream.close()
    }
  })

  test("enable selects the active or first proxy and can switch", async () => {
    const first = await startHttpProxy()
    const second = await startHttpProxy()
    const harness = await createManager()
    try {
      const a = await harness.manager.add({ url: `http://127.0.0.1:${first.port}` })
      const b = await harness.manager.add({ url: `http://127.0.0.1:${second.port}` })

      const enabled = await harness.manager.enable()
      expect(enabled.activeID).toBe(a.id)

      const switched = await harness.manager.enable(b.id)
      expect(switched.activeID).toBe(b.id)
      expect(switched.active?.id).toBe(b.id)

      const disabled = await harness.manager.disable()
      expect(disabled.enabled).toBe(false)
      expect(disabled.activeID).toBe(b.id)

      const reenabled = await harness.manager.enable()
      expect(reenabled.activeID).toBe(b.id)
      expect(reenabled.enabled).toBe(true)
    } finally {
      await harness.manager.dispose()
      await first.close()
      await second.close()
    }
  })

  test("setNoProxy updates the environment without restarting the bridge", async () => {
    const upstream = await startHttpProxy()
    const harness = await createManager({ vars: { NO_PROXY: "corp.test" } })
    try {
      const added = await harness.manager.add({
        url: `http://127.0.0.1:${upstream.port}`,
        use: true,
      })
      const before = harness.manager.status.bridgePort
      const status = await harness.manager.setNoProxy("extra.test, internal.test")
      expect(status.noProxy).toBe("extra.test, internal.test")
      expect(status.bridgePort).toBe(before)
      expect(harness.vars.NO_PROXY).toContain("corp.test")
      expect(harness.vars.NO_PROXY).toContain("extra.test")
      expect(harness.vars.NO_PROXY).toContain("internal.test")
      expect(harness.vars.HTTP_PROXY).toContain(`:${before}`)
      expect(harness.manager.status.proxies[0]?.id).toBe(added.id)
    } finally {
      await harness.manager.dispose()
      await upstream.close()
    }
  })
})

describe("ProxyManager failures and options", () => {
  test("keeps the old route when applying a new route fails", async () => {
    const upstream = await startHttpProxy()
    const vars: Record<string, string | undefined> = {}
    const env = new ControllableEnv(vars)
    const harness = await createManager({ vars, env })
    try {
      const first = await harness.manager.add({
        url: `http://127.0.0.1:${upstream.port}`,
        use: true,
      })
      const before = harness.manager.status
      expect(before.activeID).toBe(first.id)
      expect(before.bridgePort).not.toBeNull()
      const oldProxyValue = harness.vars.HTTP_PROXY

      const secondPort = await unusedPort()
      const second = await harness.manager.add({ url: `http://127.0.0.1:${secondPort}` })

      env.failNextApply = true
      await expect(harness.manager.use(second.id)).rejects.toThrow(/simulated/i)

      const after = harness.manager.status
      expect(after.activeID).toBe(first.id)
      expect(after.enabled).toBe(true)
      expect(after.bridgePort).toBe(before.bridgePort)
      expect(after.envApplied).toBe(true)
      expect(harness.vars.HTTP_PROXY).toBe(oldProxyValue)
      expect(after.lastError).toContain("simulated")
    } finally {
      await harness.manager.dispose()
      await upstream.close()
    }
  })

  test("merges plugin options for an empty state", async () => {
    const upstream = await startHttpProxy()
    const echo = await startEchoServer()
    const vars: Record<string, string | undefined> = { NO_PROXY: "startup.test" }
    const harness = await createManager({
      vars,
      plugin: {
        proxies: [{ name: "Option Proxy", url: `http://127.0.0.1:${upstream.port}` }],
        active: "option proxy",
        enabled: true,
        noProxy: "option.test",
        probe: `${echo.host}:${echo.port}`,
      },
    })
    try {
      const status = harness.manager.status
      expect(status.enabled).toBe(true)
      expect(status.proxies).toHaveLength(1)
      expect(status.active?.name).toBe("Option Proxy")
      expect(status.probe).toBe(`${echo.host}:${echo.port}`)
      expect(status.bridgePort).not.toBeNull()
      expect(status.envApplied).toBe(true)
      expect(harness.vars.NO_PROXY).toContain("startup.test")
      expect(harness.vars.NO_PROXY).toContain("option.test")

      const result = await harness.manager.test()
      expect(result.ok).toBe(true)
      expect(result.target).toBe(`${echo.host}:${echo.port}`)
    } finally {
      await harness.manager.dispose()
      await upstream.close()
      await echo.close()
    }
  })

  test("does not override an existing selection when options are merged later", async () => {
    const first = await startHttpProxy()
    const second = await startHttpProxy()
    const storage = new MemoryStorage()
    const firstHarness = await createManager({
      storage,
      vars: {},
      plugin: {
        proxies: [{ name: "First", url: `http://127.0.0.1:${first.port}` }],
        active: "First",
        enabled: true,
      },
    })
    const firstID = firstHarness.manager.status.activeID
    expect(firstID).not.toBeNull()
    await firstHarness.manager.dispose()

    const secondHarness = await createManager({
      storage,
      vars: {},
      plugin: {
        proxies: [
          { name: "First", url: `http://127.0.0.1:${first.port}` },
          { name: "Second", url: `http://127.0.0.1:${second.port}` },
        ],
        active: "Second",
        enabled: false,
      },
    })
    try {
      const status = secondHarness.manager.status
      expect(status.proxies).toHaveLength(2)
      expect(status.activeID).toBe(firstID)
      expect(status.enabled).toBe(true)
    } finally {
      await secondHarness.manager.dispose()
      await first.close()
      await second.close()
    }
  })

  test("reports test failures without throwing or leaking credentials", async () => {
    const upstream = await startHttpProxy({ auth: { username: "u", password: "right" } })
    const closed = await unusedPort()
    const harness = await createManager()
    try {
      const added = await harness.manager.add({
        name: "Broken",
        url: `http://u:wrong-password@127.0.0.1:${closed}`,
        use: true,
      })
      const result = await harness.manager.test({ target: `127.0.0.1:${upstream.port}` })
      expect(result.ok).toBe(false)
      expect(result.latencyMs).toBeNull()
      expect(result.error).not.toBeNull()
      expect(result.error).not.toContain("wrong-password")
      expect(result.target).toBe(`127.0.0.1:${upstream.port}`)
      expect(harness.manager.status.proxies[0]?.url).not.toContain("wrong-password")
      expect(added.status.proxies[0]?.url).not.toContain("wrong-password")
    } finally {
      await harness.manager.dispose()
      await upstream.close()
    }
  })

  test("dispose is idempotent, restores the environment and rejects later mutations", async () => {
    const upstream = await startHttpProxy()
    const harness = await createManager({ vars: { NO_PROXY: "corp.test" } })
    try {
      const added = await harness.manager.add({
        url: `http://127.0.0.1:${upstream.port}`,
        use: true,
      })
      await harness.manager.dispose()
      await harness.manager.dispose()

      expect(harness.vars.HTTP_PROXY).toBeUndefined()
      expect(harness.vars.NO_PROXY).toBe("corp.test")
      const status = harness.manager.status
      expect(status.bridgePort).toBeNull()
      expect(status.envApplied).toBe(false)
      await expect(harness.manager.use(added.id)).rejects.toThrow(/disposed/i)
    } finally {
      await upstream.close()
    }
  })
})
