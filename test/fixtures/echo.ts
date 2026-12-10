import * as net from "node:net"

export interface EchoServer {
  readonly host: string
  readonly port: number
  readonly connections: number
  readonly close: () => Promise<void>
}

export interface EchoServerOptions {
  host?: string
}

/**
 * A TCP echo server. Used to verify CONNECT tunnels without any real network
 * access: everything written to the tunnel is echoed byte for byte.
 */
export async function startEchoServer(options: EchoServerOptions = {}): Promise<EchoServer> {
  const host = options.host ?? "127.0.0.1"
  const sockets = new Set<net.Socket>()
  let connections = 0

  const server = net.createServer((socket) => {
    connections += 1
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
    socket.on("error", () => undefined)
    socket.on("data", (chunk) => {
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
  if (!address || typeof address === "string") throw new Error("Echo server has no port")

  return {
    host,
    port: address.port,
    get connections() {
      return connections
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
