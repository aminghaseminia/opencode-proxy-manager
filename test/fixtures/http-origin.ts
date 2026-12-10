import * as http from "node:http"

export interface OriginRequest {
  readonly method: string
  readonly url: string
  readonly headers: http.IncomingHttpHeaders
}

export interface HttpOriginServer {
  readonly host: string
  readonly port: number
  readonly requests: readonly OriginRequest[]
  readonly close: () => Promise<void>
}

/**
 * Small local HTTP origin used by bridge and manager tests.
 *
 * Routes:
 * - `/hello` returns `hello`
 * - `/echo` returns the request body unchanged
 * - `/stream?bytes=N` streams N bytes in 16 KiB chunks (chunked encoding)
 * - anything else returns `ok`
 */
export async function startHttpOrigin(host = "127.0.0.1"): Promise<HttpOriginServer> {
  const requests: OriginRequest[] = []
  const sockets = new Set<import("node:net").Socket>()

  const server = http.createServer((request, response) => {
    requests.push({
      method: request.method ?? "GET",
      url: request.url ?? "/",
      headers: request.headers,
    })
    const url = new URL(request.url ?? "/", "http://origin.test")

    if (url.pathname === "/hello") {
      response.writeHead(200, { "Content-Type": "text/plain" })
      response.end("hello")
      return
    }

    if (url.pathname === "/echo") {
      const chunks: Buffer[] = []
      request.on("data", (chunk: Buffer) => chunks.push(chunk))
      request.on("end", () => {
        const body = Buffer.concat(chunks)
        response.writeHead(200, {
          "Content-Type": request.headers["content-type"] ?? "application/octet-stream",
          "Content-Length": String(body.length),
        })
        response.end(body)
      })
      request.on("error", () => response.destroy())
      return
    }

    if (url.pathname === "/stream") {
      const total = Math.max(1, Number(url.searchParams.get("bytes") ?? 1024 * 1024))
      const chunkSize = 16 * 1024
      response.writeHead(200, { "Content-Type": "application/octet-stream" })
      let written = 0
      const writeMore = (): void => {
        while (written < total) {
          const size = Math.min(chunkSize, total - written)
          const chunk = Buffer.alloc(size, 0x61)
          written += size
          if (!response.write(chunk)) {
            response.once("drain", writeMore)
            return
          }
        }
        response.end()
      }
      writeMore()
      return
    }

    response.writeHead(200, { "Content-Type": "text/plain" })
    response.end("ok")
  })

  server.on("connection", (socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
    socket.on("error", () => undefined)
  })

  server.on("upgrade", (request, socket, head) => {
    requests.push({
      method: request.method ?? "GET",
      url: request.url ?? "/",
      headers: request.headers,
    })
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Connection: Upgrade\r\n" +
        "Upgrade: websocket\r\n\r\n",
    )
    if (head.length > 0) socket.write(head)
    socket.on("error", () => undefined)
    socket.on("data", (chunk: Buffer) => {
      if (!socket.destroyed) socket.write(chunk)
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, host, () => {
      server.removeListener("error", reject)
      resolve()
    })
  })

  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Origin server has no port")

  return {
    host,
    port: address.port,
    requests,
    async close(): Promise<void> {
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    },
  }
}
