import { describe, expect, test } from "bun:test"
import * as http from "node:http"
import { Bridge, probe } from "../../src/proxy/bridge.js"
import { parseProxy } from "../../src/proxy/types.js"
import {
  basicAuthHeader,
  connectSocket,
  readBytes,
  readHttpHead,
  startEchoServer,
  startHttpOrigin,
  startHttpProxy,
  startSocks5Server,
  waitForClose,
} from "../fixtures/index.js"

interface BridgeResponse {
  readonly status: number
  readonly headers: http.IncomingHttpHeaders
  readonly body: Buffer
}

function requestViaBridge(
  bridge: Bridge,
  path: string,
  options: { method?: string; host?: string; body?: Buffer; authorization?: boolean } = {},
): Promise<BridgeResponse> {
  return new Promise<BridgeResponse>((resolve, reject) => {
    const headers: http.OutgoingHttpHeaders = {}
    if (options.host) headers.host = options.host
    if (options.authorization !== false) {
      headers["proxy-authorization"] = basicAuthHeader(bridge.user, bridge.password)
    }
    if (options.body) {
      headers["content-type"] = "application/octet-stream"
      headers["content-length"] = options.body.length
    }
    const request = http.request(
      {
        host: "127.0.0.1",
        port: bridge.port,
        method: options.method ?? "GET",
        path,
        headers,
        agent: false,
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on("data", (chunk: Buffer) => chunks.push(chunk))
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks),
          })
        })
        response.on("error", reject)
      },
    )
    request.on("error", reject)
    request.end(options.body)
  })
}

async function openTunnel(
  bridge: Bridge,
  target: string,
  authorization = true,
): Promise<{ socket: import("node:net").Socket; status: number; rest: Buffer }> {
  const socket = await connectSocket("127.0.0.1", bridge.port)
  const auth = authorization
    ? `Proxy-Authorization: ${basicAuthHeader(bridge.user, bridge.password)}\r\n`
    : ""
  socket.write(
    `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth}Proxy-Connection: keep-alive\r\n\r\n`,
  )
  const head = await readHttpHead(socket)
  return { socket, status: head.status, rest: head.rest }
}

function parsedProxyURL(url: string) {
  return parseProxy({ id: "test", name: "test", url })
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

describe("Bridge auth and lifecycle", () => {
  test("requires Basic auth for CONNECT and plain requests", async () => {
    const upstream = await startHttpProxy()
    const bridge = await Bridge.start(parsedProxyURL(`http://127.0.0.1:${upstream.port}`))
    try {
      expect(bridge.url).toStartWith("http://opencode:")
      const parsed = new URL(bridge.url)
      expect(parsed.username).toBe("opencode")
      expect(parsed.password.length).toBeGreaterThan(10)
      expect(parsed.hostname).toBe("127.0.0.1")
      expect(Number(parsed.port)).toBe(bridge.port)

      const plain = await requestViaBridge(bridge, "http://example.test/", {
        host: "example.test",
        authorization: false,
      })
      expect(plain.status).toBe(407)
      expect(plain.headers["proxy-authenticate"]).toContain("Basic")

      const tunnel = await openTunnel(bridge, "example.test:443", false)
      expect(tunnel.status).toBe(407)
      tunnel.socket.destroy()

      expect(upstream.requests).toHaveLength(0)
      expect(upstream.connects).toHaveLength(0)
    } finally {
      await bridge.close()
      await upstream.close()
    }
  })

  test("forwards CONNECT head bytes that arrive with the request headers", async () => {
    const upstream = await startHttpProxy()
    const echo = await startEchoServer()
    const bridge = await Bridge.start(parsedProxyURL(`http://127.0.0.1:${upstream.port}`))
    try {
      const socket = await connectSocket("127.0.0.1", bridge.port)
      const target = `127.0.0.1:${echo.port}`
      const auth = `Proxy-Authorization: ${basicAuthHeader(bridge.user, bridge.password)}\r\n`
      // The payload is pipelined in the same packet as the CONNECT headers.
      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth}\r\nhello`)
      const head = await readHttpHead(socket)
      expect(head.status).toBe(200)
      let received = head.rest
      if (received.length < 5) {
        received = Buffer.concat([received, await readBytes(socket, 5 - received.length)])
      }
      expect(received.subarray(0, 5).toString()).toBe("hello")
      socket.destroy()
    } finally {
      await bridge.close()
      await upstream.close()
      await echo.close()
    }
  })

  test("uses different credentials and ports per instance", async () => {
    const upstream = await startHttpProxy()
    const first = await Bridge.start(parsedProxyURL(`http://127.0.0.1:${upstream.port}`))
    const second = await Bridge.start(parsedProxyURL(`http://127.0.0.1:${upstream.port}`))
    try {
      expect(first.port).not.toBe(second.port)
      expect(first.password).not.toBe(second.password)
      expect(first.url).not.toBe(second.url)
    } finally {
      await first.close()
      await second.close()
      await upstream.close()
    }
  })

  test("close is idempotent and stops accepting connections", async () => {
    const upstream = await startHttpProxy()
    const bridge = await Bridge.start(parsedProxyURL(`http://127.0.0.1:${upstream.port}`))
    const port = bridge.port
    try {
      await bridge.close()
      await bridge.close()
      await expect(connectSocket("127.0.0.1", port, 500)).rejects.toThrow()
    } finally {
      await upstream.close()
    }
  })

  test("non-graceful close aborts an active tunnel", async () => {
    const echo = await startEchoServer()
    const upstream = await startHttpProxy()
    const bridge = await Bridge.start(parsedProxyURL(`http://127.0.0.1:${upstream.port}`))
    try {
      const tunnel = await openTunnel(bridge, `${echo.host}:${echo.port}`)
      expect(tunnel.status).toBe(200)
      const closed = waitForClose(tunnel.socket)
      await bridge.close({ graceful: false })
      await closed
      expect(tunnel.socket.destroyed).toBe(true)
    } finally {
      await upstream.close()
      await echo.close()
    }
  })

  test("graceful close keeps a tunnel alive and refuses new connections", async () => {
    const echo = await startEchoServer()
    const upstream = await startHttpProxy()
    const bridge = await Bridge.start(parsedProxyURL(`http://127.0.0.1:${upstream.port}`))
    const port = bridge.port
    try {
      const tunnel = await openTunnel(bridge, `${echo.host}:${echo.port}`)
      expect(tunnel.status).toBe(200)
      tunnel.socket.write("before-close")
      expect((await readBytes(tunnel.socket, 12)).toString()).toBe("before-close")

      let resolved = false
      const closing = bridge.close({ graceful: true, graceMs: 5_000 }).then(() => {
        resolved = true
      })
      await delay(25)
      await expect(connectSocket("127.0.0.1", port, 500)).rejects.toThrow()
      expect(resolved).toBe(false)

      // The stream that was already established must keep working.
      tunnel.socket.write("after-close")
      expect((await readBytes(tunnel.socket, 11)).toString()).toBe("after-close")
      expect(resolved).toBe(false)

      const closed = waitForClose(tunnel.socket)
      tunnel.socket.destroy()
      await closed
      await closing
      expect(resolved).toBe(true)
    } finally {
      await upstream.close()
      await echo.close()
    }
  }, 10_000)

  test("graceful close resolves after the grace timer and destroys leftovers", async () => {
    const echo = await startEchoServer()
    const upstream = await startHttpProxy()
    const bridge = await Bridge.start(parsedProxyURL(`http://127.0.0.1:${upstream.port}`))
    try {
      const tunnel = await openTunnel(bridge, `${echo.host}:${echo.port}`)
      expect(tunnel.status).toBe(200)
      const closed = waitForClose(tunnel.socket)
      await bridge.close({ graceful: true, graceMs: 100 })
      await closed
      expect(tunnel.socket.destroyed).toBe(true)
    } finally {
      await upstream.close()
      await echo.close()
    }
  }, 10_000)
})

describe("CONNECT tunnels", () => {
  test("tunnels raw bytes through an HTTP proxy", async () => {
    const echo = await startEchoServer()
    const upstream = await startHttpProxy()
    const bridge = await Bridge.start(parsedProxyURL(`http://127.0.0.1:${upstream.port}`))
    const target = `${echo.host}:${echo.port}`
    try {
      const tunnel = await openTunnel(bridge, target)
      expect(tunnel.status).toBe(200)
      expect(tunnel.rest).toHaveLength(0)

      const payload = Buffer.alloc(64 * 1024)
      for (let index = 0; index < payload.length; index += 1) payload[index] = index % 251
      tunnel.socket.write(payload)
      const echoed = await readBytes(tunnel.socket, payload.length)
      expect(echoed.equals(payload)).toBe(true)

      expect(upstream.connects).toHaveLength(1)
      expect(upstream.connects[0]?.target).toBe(target)
      // The bridge's own password must never leak to the upstream proxy.
      expect(upstream.connects[0]?.headers["proxy-authorization"]).toBeUndefined()
      tunnel.socket.destroy()
    } finally {
      await bridge.close()
      await upstream.close()
      await echo.close()
    }
  })

  test("tunnels through socks5h with remote DNS", async () => {
    const echo = await startEchoServer()
    const socks = await startSocks5Server({
      resolve: (hostname) => (hostname === "echo.test" ? "127.0.0.1" : undefined),
    })
    const bridge = await Bridge.start(parsedProxyURL(`socks5h://127.0.0.1:${socks.port}`))
    try {
      const tunnel = await openTunnel(bridge, `echo.test:${echo.port}`)
      expect(tunnel.status).toBe(200)
      tunnel.socket.write("hello over socks")
      expect((await readBytes(tunnel.socket, 16)).toString()).toBe("hello over socks")
      expect(socks.requests[0]).toEqual({ atyp: 3, host: "echo.test", port: echo.port })
      tunnel.socket.destroy()
    } finally {
      await bridge.close()
      await socks.close()
      await echo.close()
    }
  })

  test("uses the SOCKS5 IPv4 address type for IP targets", async () => {
    const echo = await startEchoServer()
    const socks = await startSocks5Server()
    const bridge = await Bridge.start(parsedProxyURL(`socks5h://127.0.0.1:${socks.port}`))
    try {
      const tunnel = await openTunnel(bridge, `127.0.0.1:${echo.port}`)
      expect(tunnel.status).toBe(200)
      tunnel.socket.write("ipv4")
      expect((await readBytes(tunnel.socket, 4)).toString()).toBe("ipv4")
      expect(socks.requests[0]).toEqual({ atyp: 1, host: "127.0.0.1", port: echo.port })
      tunnel.socket.destroy()
    } finally {
      await bridge.close()
      await socks.close()
      await echo.close()
    }
  })

  test("authenticates to the SOCKS5 server with username/password", async () => {
    const echo = await startEchoServer()
    const socks = await startSocks5Server({
      auth: { username: "user", password: "secret" },
      resolve: (hostname) => (hostname === "echo.test" ? "127.0.0.1" : undefined),
    })
    const bridge = await Bridge.start(
      parsedProxyURL(`socks5h://user:secret@127.0.0.1:${socks.port}`),
    )
    try {
      const tunnel = await openTunnel(bridge, `echo.test:${echo.port}`)
      expect(tunnel.status).toBe(200)
      tunnel.socket.write("auth")
      expect((await readBytes(tunnel.socket, 4)).toString()).toBe("auth")
      expect(socks.authAttempts[0]).toEqual({
        username: "user",
        password: "secret",
        ok: true,
      })
      tunnel.socket.destroy()
    } finally {
      await bridge.close()
      await socks.close()
      await echo.close()
    }
  })

  test("surfaces upstream authentication failures without leaking credentials", async () => {
    const upstream = await startHttpProxy({ auth: { username: "up", password: "right" } })
    const bridge = await Bridge.start(
      parsedProxyURL(`http://up:wrong@127.0.0.1:${upstream.port}`),
    )
    try {
      const tunnel = await openTunnel(bridge, "example.test:443")
      expect(tunnel.status).toBe(502)
      expect(tunnel.rest.toString()).not.toContain("wrong")
      expect(tunnel.rest.toString()).not.toContain("up:")
      tunnel.socket.destroy()
    } finally {
      await bridge.close()
      await upstream.close()
    }
  })
})

describe("plain HTTP forwarding", () => {
  test("forwards absolute-form requests through an HTTP proxy", async () => {
    const origin = await startHttpOrigin()
    const upstream = await startHttpProxy()
    const bridge = await Bridge.start(parsedProxyURL(`http://127.0.0.1:${upstream.port}`))
    const absolute = `http://${origin.host}:${origin.port}/hello`
    try {
      const response = await requestViaBridge(bridge, absolute, {
        host: `${origin.host}:${origin.port}`,
      })
      expect(response.status).toBe(200)
      expect(response.body.toString()).toBe("hello")
      expect(upstream.requests).toHaveLength(1)
      expect(upstream.requests[0]?.url).toBe(absolute)
      expect(upstream.requests[0]?.headers.host).toBe(`${origin.host}:${origin.port}`)
      expect(origin.requests[0]?.url).toBe("/hello")
    } finally {
      await bridge.close()
      await upstream.close()
      await origin.close()
    }
  })

  test("uses configured upstream proxy credentials", async () => {
    const origin = await startHttpOrigin()
    const upstream = await startHttpProxy({ auth: { username: "up", password: "secret" } })
    const bridge = await Bridge.start(
      parsedProxyURL(`http://up:secret@127.0.0.1:${upstream.port}`),
    )
    const absolute = `http://${origin.host}:${origin.port}/hello`
    try {
      const response = await requestViaBridge(bridge, absolute, {
        host: `${origin.host}:${origin.port}`,
      })
      expect(response.status).toBe(200)
      expect(response.body.toString()).toBe("hello")
      expect(upstream.authFailures).toBe(0)
      expect(upstream.requests[0]?.headers["proxy-authorization"]).toBe(
        basicAuthHeader("up", "secret"),
      )
    } finally {
      await bridge.close()
      await upstream.close()
      await origin.close()
    }
  })

  test("forwards through socks5h using remote DNS and origin-form upstream requests", async () => {
    const origin = await startHttpOrigin()
    const socks = await startSocks5Server({
      resolve: (hostname) => (hostname === "origin.test" ? "127.0.0.1" : undefined),
    })
    const bridge = await Bridge.start(parsedProxyURL(`socks5h://127.0.0.1:${socks.port}`))
    const absolute = `http://origin.test:${origin.port}/hello`
    try {
      const response = await requestViaBridge(bridge, absolute, {
        host: `origin.test:${origin.port}`,
      })
      expect(response.status).toBe(200)
      expect(response.body.toString()).toBe("hello")
      expect(socks.requests[0]).toEqual({ atyp: 3, host: "origin.test", port: origin.port })
      expect(origin.requests[0]?.headers.host).toBe(`origin.test:${origin.port}`)
    } finally {
      await bridge.close()
      await socks.close()
      await origin.close()
    }
  })

  test("never forwards the bridge's Proxy-Authorization to the target", async () => {
    const origin = await startHttpOrigin()
    const upstream = await startHttpProxy()
    const bridge = await Bridge.start(parsedProxyURL(`http://127.0.0.1:${upstream.port}`))
    const absolute = `http://${origin.host}:${origin.port}/hello`
    try {
      const response = await requestViaBridge(bridge, absolute, {
        host: `${origin.host}:${origin.port}`,
      })
      expect(response.status).toBe(200)
      expect(origin.requests[0]?.headers["proxy-authorization"]).toBeUndefined()
      expect(upstream.requests[0]?.headers["proxy-authorization"]).toBeUndefined()
    } finally {
      await bridge.close()
      await upstream.close()
      await origin.close()
    }
  })

  test("rejects an unauthenticated Upgrade request", async () => {
    const origin = await startHttpOrigin()
    const upstream = await startHttpProxy()
    const bridge = await Bridge.start(parsedProxyURL(`http://127.0.0.1:${upstream.port}`))
    const socket = await connectSocket("127.0.0.1", bridge.port)
    try {
      const target = `http://${origin.host}:${origin.port}/socket`
      socket.write(
        `GET ${target} HTTP/1.1\r\n` +
          `Host: ${origin.host}:${origin.port}\r\n` +
          "Connection: Upgrade\r\n" +
          "Upgrade: websocket\r\n\r\n",
      )
      const head = await readHttpHead(socket)
      expect(head.status).toBe(407)
      expect(head.head).toContain("Proxy-Authenticate")
      expect(upstream.requests).toHaveLength(0)
      expect(origin.requests).toHaveLength(0)
    } finally {
      socket.destroy()
      await bridge.close()
      await upstream.close()
      await origin.close()
    }
  })

  test("forwards an authenticated Upgrade without leaking proxy credentials", async () => {
    const origin = await startHttpOrigin()
    const upstream = await startHttpProxy()
    const bridge = await Bridge.start(parsedProxyURL(`http://127.0.0.1:${upstream.port}`))
    const socket = await connectSocket("127.0.0.1", bridge.port)
    try {
      const target = `http://${origin.host}:${origin.port}/socket`
      socket.write(
        `GET ${target} HTTP/1.1\r\n` +
          `Host: ${origin.host}:${origin.port}\r\n` +
          "Connection: Upgrade\r\n" +
          "Upgrade: websocket\r\n" +
          "X-Test: upgrade\r\n" +
          `Proxy-Authorization: ${basicAuthHeader(bridge.user, bridge.password)}\r\n\r\n`,
      )
      const head = await readHttpHead(socket)
      expect(head.status).toBe(101)
      expect(origin.requests[0]?.url).toBe("/socket")
      expect(origin.requests[0]?.headers.upgrade).toBe("websocket")
      expect(origin.requests[0]?.headers["proxy-authorization"]).toBeUndefined()
      expect(upstream.requests[0]?.headers["proxy-authorization"]).toBeUndefined()

      socket.write("ping")
      expect((await readBytes(socket, 4)).toString()).toBe("ping")
    } finally {
      socket.destroy()
      await bridge.close()
      await upstream.close()
      await origin.close()
    }
  })

  test("streams large responses and request bodies without corruption", async () => {
    const origin = await startHttpOrigin()
    const upstream = await startHttpProxy()
    const bridge = await Bridge.start(parsedProxyURL(`http://127.0.0.1:${upstream.port}`))
    const total = 1024 * 1024
    try {
      const streamed = await requestViaBridge(
        bridge,
        `http://${origin.host}:${origin.port}/stream?bytes=${total}`,
        { host: `${origin.host}:${origin.port}` },
      )
      expect(streamed.status).toBe(200)
      expect(streamed.body.length).toBe(total)
      expect(streamed.body.every((byte) => byte === 0x61)).toBe(true)

      const payload = Buffer.alloc(256 * 1024)
      for (let index = 0; index < payload.length; index += 1) payload[index] = index % 256
      const echoed = await requestViaBridge(
        bridge,
        `http://${origin.host}:${origin.port}/echo`,
        {
          method: "POST",
          host: `${origin.host}:${origin.port}`,
          body: payload,
        },
      )
      expect(echoed.status).toBe(200)
      expect(echoed.body.equals(payload)).toBe(true)
    } finally {
      await bridge.close()
      await upstream.close()
      await origin.close()
    }
  }, 15_000)
})

describe("probe", () => {
  test("opens and closes a CONNECT tunnel through an HTTP proxy", async () => {
    const echo = await startEchoServer()
    const upstream = await startHttpProxy()
    const proxy = parsedProxyURL(`http://127.0.0.1:${upstream.port}`)
    try {
      const latency = await probe(proxy, echo.host, echo.port, 3_000)
      expect(latency).toBeGreaterThanOrEqual(0)
      expect(upstream.connects).toHaveLength(1)
      expect(upstream.connects[0]?.target).toBe(`${echo.host}:${echo.port}`)
    } finally {
      await upstream.close()
      await echo.close()
    }
  })

  test("performs a SOCKS5 handshake and closes the tunnel", async () => {
    const echo = await startEchoServer()
    const socks = await startSocks5Server({
      resolve: (hostname) => (hostname === "probe.test" ? "127.0.0.1" : undefined),
    })
    const proxy = parsedProxyURL(`socks5h://127.0.0.1:${socks.port}`)
    try {
      const latency = await probe(proxy, "probe.test", echo.port, 3_000)
      expect(latency).toBeGreaterThanOrEqual(0)
      expect(socks.requests[0]).toEqual({ atyp: 3, host: "probe.test", port: echo.port })
    } finally {
      await socks.close()
      await echo.close()
    }
  })
})
