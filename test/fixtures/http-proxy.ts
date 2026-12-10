import * as http from "node:http"
import * as net from "node:net"
import { splitHostPort } from "../../src/proxy/types.js"
import { basicAuthHeader } from "./io.js"

export interface HttpProxyAuth {
  readonly username: string
  readonly password: string
}

export interface HttpProxyOptions {
  readonly host?: string
  /** When set, the fake proxy requires these credentials from its clients. */
  readonly auth?: HttpProxyAuth
}

export interface RecordedProxyRequest {
  readonly method: string
  readonly url: string
  readonly headers: http.IncomingHttpHeaders
}

export interface RecordedConnectRequest {
  readonly target: string
  readonly headers: http.IncomingHttpHeaders
}

export interface HttpProxyServer {
  readonly host: string
  readonly port: number
  /** Absolute-form requests received by the proxy. */
  readonly requests: readonly RecordedProxyRequest[]
  /** CONNECT requests received by the proxy. */
  readonly connects: readonly RecordedConnectRequest[]
  readonly authFailures: number
  readonly close: () => Promise<void>
}

function checkAuth(headers: http.IncomingHttpHeaders, auth: HttpProxyAuth | undefined): boolean {
  if (!auth) return true
  const value = headers["proxy-authorization"]
  if (typeof value !== "string") return false
  return value === basicAuthHeader(auth.username, auth.password)
}

/**
 * A local HTTP forward proxy fixture. It understands both CONNECT tunnels and
 * absolute-form plain HTTP requests, and can require upstream Basic auth.
 */
export async function startHttpProxy(options: HttpProxyOptions = {}): Promise<HttpProxyServer> {
  const host = options.host ?? "127.0.0.1"
  const requests: RecordedProxyRequest[] = []
  const connects: RecordedConnectRequest[] = []
  let authFailures = 0
  const sockets = new Set<net.Socket>()

  const server = http.createServer((request, response) => {
    if (!checkAuth(request.headers, options.auth)) {
      authFailures += 1
      response.writeHead(407, { "Proxy-Authenticate": 'Basic realm="fixture-proxy"' })
      response.end()
      request.resume()
      return
    }
    const rawURL = request.url ?? ""
    requests.push({
      method: request.method ?? "GET",
      url: rawURL,
      headers: { ...request.headers },
    })
    if (!/^http:\/\//i.test(rawURL)) {
      response.writeHead(400, { "Content-Type": "text/plain" })
      response.end("fixture proxy only forwards absolute http:// URLs")
      request.resume()
      return
    }
    const target = new URL(rawURL)
    const headers: http.OutgoingHttpHeaders = { ...request.headers }
    delete headers["proxy-authorization"]
    delete headers["proxy-connection"]
    const upstream = http.request(
      {
        hostname: target.hostname.replace(/^\[|\]$/g, ""),
        port: target.port ? Number(target.port) : 80,
        path: `${target.pathname || "/"}${target.search}`,
        method: request.method,
        headers,
      },
      (upstreamResponse) => {
        response.writeHead(
          upstreamResponse.statusCode ?? 502,
          upstreamResponse.statusMessage,
          upstreamResponse.headers,
        )
        upstreamResponse.pipe(response)
      },
    )
    upstream.on("error", () => {
      if (!response.headersSent) response.writeHead(502)
      response.end("upstream failed")
    })
    request.on("aborted", () => upstream.destroy())
    response.on("close", () => {
      if (!response.writableFinished) upstream.destroy()
    })
    request.pipe(upstream)
  })

  server.on("connect", (request, socket, head) => {
    if (!checkAuth(request.headers, options.auth)) {
      authFailures += 1
      socket.end(
        "HTTP/1.1 407 Proxy Authentication Required\r\n" +
          'Proxy-Authenticate: Basic realm="fixture-proxy"\r\n' +
          "Content-Length: 0\r\n" +
          "Connection: close\r\n\r\n",
      )
      return
    }
    const target = request.url ?? ""
    connects.push({ target, headers: { ...request.headers } })
    let parsed: { host: string; port: number }
    try {
      parsed = splitHostPort(target)
    } catch {
      socket.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n")
      return
    }
    const upstream = net.connect(parsed.port, parsed.host, () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n")
      if (head.length > 0) upstream.write(head)
      socket.pipe(upstream)
      upstream.pipe(socket)
    })
    upstream.on("error", () => {
      if (socket.destroyed) return
      socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
    })
    socket.on("error", () => upstream.destroy())
    socket.on("close", () => upstream.destroy())
    upstream.on("close", () => socket.destroy())
  })

  server.on("upgrade", (request, socket, head) => {
    if (!checkAuth(request.headers, options.auth)) {
      authFailures += 1
      socket.end(
        "HTTP/1.1 407 Proxy Authentication Required\r\n" +
          'Proxy-Authenticate: Basic realm="fixture-proxy"\r\n' +
          "Content-Length: 0\r\n" +
          "Connection: close\r\n\r\n",
      )
      return
    }
    const rawURL = request.url ?? ""
    requests.push({
      method: request.method ?? "GET",
      url: rawURL,
      headers: { ...request.headers },
    })
    if (!/^http:\/\//i.test(rawURL)) {
      socket.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n")
      return
    }
    const target = new URL(rawURL)
    const lines = [
      `${request.method ?? "GET"} ${target.pathname || "/"}${target.search} HTTP/1.1`,
      `Host: ${target.host}`,
    ]
    for (const [name, value] of Object.entries(request.headers)) {
      if (value === undefined) continue
      const lower = name.toLowerCase()
      if (lower === "host" || lower === "proxy-authorization" || lower === "proxy-connection") {
        continue
      }
      lines.push(`${name}: ${Array.isArray(value) ? value.join(", ") : value}`)
    }
    const upstream = net.connect(
      target.port ? Number(target.port) : 80,
      target.hostname.replace(/^\[|\]$/g, ""),
      () => {
        upstream.write(`${lines.join("\r\n")}\r\n\r\n`)
        if (head.length > 0) upstream.write(head)
        socket.pipe(upstream)
        upstream.pipe(socket)
      },
    )
    upstream.on("error", () => {
      if (socket.destroyed) return
      socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
    })
    socket.on("error", () => upstream.destroy())
    socket.on("close", () => upstream.destroy())
    upstream.on("close", () => socket.destroy())
  })

  server.on("connection", (socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
    socket.on("error", () => undefined)
  })

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, host, () => {
      server.removeListener("error", reject)
      resolve()
    })
  })

  const address = server.address()
  if (!address || typeof address === "string") throw new Error("HTTP proxy has no port")

  return {
    host,
    port: address.port,
    requests,
    connects,
    get authFailures() {
      return authFailures
    },
    async close(): Promise<void> {
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    },
  }
}
