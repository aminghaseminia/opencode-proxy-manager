/**
 * Fail-closed audit tests.
 *
 * These pin down the strict guarantee: while a proxy is enabled, model traffic
 * must NEVER leave via a direct connection. When the upstream is unreachable
 * the bridge must return a clear 5xx error, and a canary origin must never be
 * reached. The tests also cover the plugin-level paths where a bridge cannot
 * start: setup failures and mid-session switching must fall back to a safe
 * route (previous bridge or the exact startup environment), never silently
 * direct.
 */
import { describe, expect, test } from "bun:test"
import * as net from "node:net"
import { Bridge } from "../../src/proxy/bridge.js"
import { ProxyEnvironment } from "../../src/proxy/env.js"
import { ProxyManager, type ProxyManagerOptions } from "../../src/proxy/manager.js"
import { ProxyStore, type StorageAdapter } from "../../src/proxy/store.js"
import { parseProxy } from "../../src/proxy/types.js"
import {
  basicAuthHeader,
  connectSocket,
  readHttpHead,
  readUntilClose,
  startEchoServer,
  startHttpOrigin,
  startHttpProxy,
} from "../fixtures/index.js"

class ThrowingEnv extends ProxyEnvironment {
  failNextApply = true

  override apply(proxyURL: string, noProxy: string): void {
    if (this.failNextApply) {
      this.failNextApply = false
      throw new Error("simulated environment failure")
    }
    super.apply(proxyURL, noProxy)
  }

  armFailure(): void {
    this.failNextApply = true
  }
}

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

function parsedProxyURL(url: string) {
  return parseProxy({ id: "failclosed-test", name: "failclosed-test", url })
}

/**
 * Listen briefly to grab an unused port, then close the listener. Connections
 * to it are refused instantly, which simulates an upstream that is down.
 */
async function deadUpstreamPort(): Promise<number> {
  const server = net.createServer()
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("no port")
  const port = address.port
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

async function openTunnel(
  bridge: Bridge,
  target: string,
): Promise<{ socket: net.Socket; status: number; rest: Buffer }> {
  const socket = await connectSocket("127.0.0.1", bridge.port)
  socket.write(
    `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n` +
      `Proxy-Authorization: ${basicAuthHeader(bridge.user, bridge.password)}\r\n` +
      "\r\n",
  )
  const head = await readHttpHead(socket)
  return { socket, status: head.status, rest: head.rest }
}

async function createManager(
  options: {
    vars?: Record<string, string | undefined>
    plugin?: ProxyManagerOptions
    env?: ProxyEnvironment
  } = {},
): Promise<{
  manager: ProxyManager
  env: ProxyEnvironment
  vars: Record<string, string | undefined>
}> {
  const vars = options.vars ?? {}
  const env = options.env ?? new ProxyEnvironment(vars)
  const store = await ProxyStore.load(new MemoryStorage())
  const manager = await ProxyManager.create({ store, env, options: options.plugin })
  return { manager, env, vars }
}

describe("fail-closed: upstream down must error, never bypass", () => {
  test("CONNECT through a dead upstream returns 502 and the canary is never reached", async () => {
    const canary = await startEchoServer()
    const deadPort = await deadUpstreamPort()
    const bridge = await Bridge.start(parsedProxyURL(`http://127.0.0.1:${deadPort}`))
    try {
      const tunnel = await openTunnel(bridge, `${canary.host}:${canary.port}`)
      expect(tunnel.status).toBe(502)
      expect(tunnel.rest.toString()).toContain("Upstream proxy unavailable")
      expect(
        /ECONNREFUSED|connect/i.test(tunnel.rest.toString()),
      ).toBe(true)
      // The bridge must have refused the CONNECT instead of opening a tunnel:
      // the canary never saw a connection and no tunneled bytes flow.
      expect(canary.connections).toBe(0)
      tunnel.socket.destroy()
    } finally {
      await bridge.close()
      await canary.close()
    }
  })

  test("absolute-form plain HTTP through a dead upstream returns 502, canary never reached", async () => {
    const canary = await startHttpOrigin()
    const deadPort = await deadUpstreamPort()
    const bridge = await Bridge.start(parsedProxyURL(`http://127.0.0.1:${deadPort}`))
    try {
      const socket = await connectSocket("127.0.0.1", bridge.port)
      socket.write(
        `GET http://${canary.host}:${canary.port}/hello HTTP/1.1\r\n` +
          `Host: ${canary.host}:${canary.port}\r\n` +
          `Proxy-Authorization: ${basicAuthHeader(bridge.user, bridge.password)}\r\n` +
          "Connection: close\r\n\r\n",
      )
      const head = await readHttpHead(socket, 5_000)
      expect(head.status).toBe(502)
      expect(head.head).toContain("Bad Gateway")
      // The body may arrive chunked or after the head; read until the socket closes.
      const body = Buffer.concat([
        head.rest,
        await readUntilClose(socket, 5_000).catch(() => Buffer.alloc(0)),
      ]).toString()
      expect(body).toContain("upstream proxy is unavailable")
      expect(/ECONNREFUSED|connect/i.test(body)).toBe(true)
      expect(canary.requests).toHaveLength(0)
      socket.destroy()
    } finally {
      await bridge.close()
      await canary.close()
    }
  })

  test("SOCKS5 upstream down fails closed too", async () => {
    const canary = await startEchoServer()
    const deadPort = await deadUpstreamPort()
    const bridge = await Bridge.start(parsedProxyURL(`socks5://127.0.0.1:${deadPort}`))
    try {
      const tunnel = await openTunnel(bridge, `${canary.host}:${canary.port}`)
      expect(tunnel.status).toBe(502)
      expect(canary.connections).toBe(0)
      tunnel.socket.destroy()
    } finally {
      await bridge.close()
      await canary.close()
    }
  })

  test("a dead upstream proxy returns 502 even when the destination is reachable", async () => {
    const echo = await startEchoServer()
    const deadPort = await deadUpstreamPort()
    const bridge = await Bridge.start(parsedProxyURL(`http://127.0.0.1:${deadPort}`))
    try {
      // The destination is alive; only the upstream is dead. The bridge must
      // still fail closed with 502 and must not connect to the destination.
      const tunnel = await openTunnel(bridge, `${echo.host}:${echo.port}`)
      expect(tunnel.status).toBe(502)
      expect(echo.connections).toBe(0)
      tunnel.socket.destroy()
    } finally {
      await bridge.close()
      await echo.close()
    }
  })
})

describe("fail-closed: plugin-level failure paths keep a safe route", () => {
  test("setup cannot apply the environment: startup snapshot is preserved", async () => {
    const deadPort = await deadUpstreamPort()
    const vars: Record<string, string | undefined> = {
      HTTP_PROXY: "http://corp.example.com:8080",
      HTTPS_PROXY: "http://corp.example.com:8080",
      NO_PROXY: "corp.test",
    }
    const harness = await createManager({
      vars,
      env: new ThrowingEnv(vars),
      plugin: {
        proxies: [{ name: "Dead", url: `http://127.0.0.1:${deadPort}` }],
        active: "Dead",
        enabled: true,
      },
    })
    try {
      const status = harness.manager.status
      // ProxyManager.create swallows apply/start failures into lastError.
      expect(status.lastError).not.toBeNull()
      // The environment must stay at the exact startup snapshot, never
      // pointing at a bridge that is not there and never empty.
      expect(harness.vars.HTTP_PROXY).toBe(vars.HTTP_PROXY)
      expect(harness.vars.HTTPS_PROXY).toBe(vars.HTTPS_PROXY)
      expect(harness.vars.NO_PROXY).toBe(vars.NO_PROXY)
    } finally {
      await harness.manager.dispose()
    }
  })

  test("a switch whose bridge cannot start keeps the previous bridge route", async () => {
    const upstream = await startHttpProxy()
    const echo = await startEchoServer()
    const deadPort = await deadUpstreamPort()
    const vars: Record<string, string | undefined> = { NO_PROXY: "corp.test" }
    const env = new ThrowingEnv(vars)
    env.failNextApply = false // let the initial `add` apply succeed
    const harness = await createManager({ vars, env })
    try {
      const first = await harness.manager.add({
        url: `http://127.0.0.1:${upstream.port}`,
        use: true,
      })
      const firstStatus = harness.manager.status
      const firstEnv = harness.vars.HTTP_PROXY
      expect(firstEnv).toContain("opencode:")

      // Now every environment application fails. A `use` switch must roll the
      // environment back to the still-running first bridge, not to direct.
      env.armFailure()
      await expect(harness.manager.use(first.id)).rejects.toThrow(/simulated/i)

      const after = harness.manager.status
      expect(after.enabled).toBe(true)
      expect(after.activeID).toBe(first.id)
      expect(after.bridgePort).toBe(firstStatus.bridgePort)
      expect(after.envApplied).toBe(true)
      expect(after.lastError).toContain("simulated")
      expect(harness.vars.HTTP_PROXY).toBe(firstEnv)

      // The surviving route still works end to end.
      const socket = await connectSocket("127.0.0.1", firstStatus.bridgePort ?? 0)
      const url = new URL(firstEnv ?? "")
      socket.write(
        `CONNECT ${echo.host}:${echo.port} HTTP/1.1\r\nHost: ${echo.host}:${echo.port}\r\n` +
          `Proxy-Authorization: ${basicAuthHeader(decodeURIComponent(url.username), decodeURIComponent(url.password))}\r\n\r\n`,
      )
      const head = await readHttpHead(socket)
      expect(head.status).toBe(200)
      socket.destroy()
      expect(echo.connections).toBeGreaterThan(0)
    } finally {
      await harness.manager.dispose()
      await upstream.close()
      await echo.close()
    }
  })
})