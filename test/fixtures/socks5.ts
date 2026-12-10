import * as net from "node:net"

export interface Socks5Auth {
  readonly username: string
  readonly password: string
}

export interface Socks5Options {
  readonly host?: string
  /** When set, only username/password authentication is accepted. */
  readonly auth?: Socks5Auth
  /** Optional test-only DNS map so `*.test` names can point at loopback. */
  readonly resolve?: (hostname: string) => string | undefined
}

export interface RecordedSocksRequest {
  /** 1 = IPv4, 3 = domain, 4 = IPv6. */
  readonly atyp: 1 | 3 | 4
  readonly host: string
  readonly port: number
}

export interface RecordedSocksAuth {
  readonly username: string
  readonly password: string
  readonly ok: boolean
}

export interface Socks5Server {
  readonly host: string
  readonly port: number
  readonly requests: readonly RecordedSocksRequest[]
  readonly authAttempts: readonly RecordedSocksAuth[]
  readonly close: () => Promise<void>
}

class Reader {
  private buffer: Buffer = Buffer.alloc(0)
  private failure: Error | null = null
  private ended = false
  private readonly waiters = new Set<() => void>()

  private readonly onData = (chunk: Buffer): void => {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    this.wakeAll()
  }

  private readonly onError = (error: Error): void => {
    this.failure = error
    this.wakeAll()
  }

  private readonly onEnd = (): void => {
    this.ended = true
    this.wakeAll()
  }

  constructor(private readonly socket: net.Socket) {
    socket.on("data", this.onData)
    socket.once("error", this.onError)
    socket.once("end", this.onEnd)
    socket.once("close", this.onEnd)
  }

  private wakeAll(): void {
    for (const waiter of this.waiters) waiter()
    this.waiters.clear()
  }

  private async wait(): Promise<void> {
    if (this.failure) throw this.failure
    if (this.ended) throw new Error("SOCKS fixture socket closed early")
    await new Promise<void>((resolve) => {
      this.waiters.add(resolve)
    })
  }

  async read(size: number): Promise<Buffer> {
    while (this.buffer.length < size) await this.wait()
    const result = this.buffer.subarray(0, size)
    this.buffer = this.buffer.subarray(size)
    return result
  }

  detach(): Buffer {
    this.socket.pause()
    this.socket.removeListener("data", this.onData)
    this.socket.removeListener("error", this.onError)
    this.socket.removeListener("end", this.onEnd)
    this.socket.removeListener("close", this.onEnd)
    const rest = this.buffer
    this.buffer = Buffer.alloc(0)
    this.waiters.clear()
    return rest
  }
}

function reply(socket: net.Socket, code: number): void {
  if (socket.destroyed) return
  socket.write(Buffer.from([0x05, code, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
}

function ipv6FromBytes(bytes: Buffer): string {
  const groups: string[] = []
  for (let index = 0; index + 1 < bytes.length; index += 2) {
    groups.push(bytes.readUInt16BE(index).toString(16))
  }
  return groups.join(":")
}

function connectErrorCode(error: NodeJS.ErrnoException): number {
  switch (error.code) {
    case "ENETUNREACH":
      return 0x03
    case "EHOSTUNREACH":
      return 0x04
    case "ECONNREFUSED":
      return 0x05
    default:
      return 0x01
  }
}

/**
 * A small SOCKS5 server fixture. It supports no-auth and RFC 1929
 * username/password authentication plus IPv4, IPv6 and domain requests.
 */
export async function startSocks5Server(options: Socks5Options = {}): Promise<Socks5Server> {
  const host = options.host ?? "127.0.0.1"
  const requests: RecordedSocksRequest[] = []
  const authAttempts: RecordedSocksAuth[] = []
  const sockets = new Set<net.Socket>()

  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
    void handleClient(socket)
  })

  async function handleClient(socket: net.Socket): Promise<void> {
    const reader = new Reader(socket)
    try {
      const greeting = await reader.read(2)
      if (greeting[0] !== 0x05) throw new Error("bad SOCKS version")
      const methodCount = greeting[1] ?? 0
      const methods = await reader.read(methodCount)

      let method = 0xff
      if (options.auth) {
        method = methods.includes(0x02) ? 0x02 : 0xff
      } else {
        method = methods.includes(0x00) ? 0x00 : 0xff
      }
      socket.write(Buffer.from([0x05, method]))
      if (method === 0xff) {
        socket.destroy()
        return
      }

      if (method === 0x02) {
        const header = await reader.read(2)
        if (header[0] !== 0x01) throw new Error("bad auth version")
        const usernameLength = header[1] ?? 0
        const username = (await reader.read(usernameLength)).toString("utf8")
        const passwordLength = (await reader.read(1))[0] ?? 0
        const password = (await reader.read(passwordLength)).toString("utf8")
        const ok =
          options.auth !== undefined &&
          username === options.auth.username &&
          password === options.auth.password
        authAttempts.push({ username, password, ok })
        socket.write(Buffer.from([0x01, ok ? 0x00 : 0x01]))
        if (!ok) {
          socket.destroy()
          return
        }
      }

      const header = await reader.read(4)
      if (header[0] !== 0x05 || header[1] !== 0x01) {
        reply(socket, 0x07)
        socket.destroy()
        return
      }
      const atyp = header[3]
      let targetHost: string
      let resolvedAtyp: 1 | 3 | 4
      if (atyp === 0x01) {
        const bytes = await reader.read(4)
        targetHost = Array.from(bytes).join(".")
        resolvedAtyp = 1
      } else if (atyp === 0x04) {
        targetHost = ipv6FromBytes(await reader.read(16))
        resolvedAtyp = 4
      } else if (atyp === 0x03) {
        const length = (await reader.read(1))[0] ?? 0
        targetHost = (await reader.read(length)).toString("utf8")
        resolvedAtyp = 3
      } else {
        reply(socket, 0x08)
        socket.destroy()
        return
      }
      const portBytes = await reader.read(2)
      const targetPort = portBytes.readUInt16BE(0)
      requests.push({ atyp: resolvedAtyp, host: targetHost, port: targetPort })

      const connectHost =
        resolvedAtyp === 3 && options.resolve ? options.resolve(targetHost) ?? targetHost : targetHost
      const target = await new Promise<net.Socket>((resolve, reject) => {
        const candidate = net.connect({ host: connectHost, port: targetPort })
        const onConnectError = (error: NodeJS.ErrnoException): void => {
          candidate.removeListener("connect", onConnected)
          reject(error)
        }
        const onConnected = (): void => {
          candidate.removeListener("error", onConnectError)
          resolve(candidate)
        }
        candidate.once("error", onConnectError)
        candidate.once("connect", onConnected)
      }).catch((error: NodeJS.ErrnoException) => {
        reply(socket, connectErrorCode(error))
        socket.destroy()
        return null
      })
      if (!target) return

      target.on("error", () => socket.destroy())
      socket.on("error", () => target.destroy())
      socket.on("close", () => target.destroy())
      target.on("close", () => socket.destroy())

      reply(socket, 0x00)
      const leftover = reader.detach()
      if (leftover.length > 0) target.write(leftover)
      socket.pipe(target)
      target.pipe(socket)
    } catch {
      socket.destroy()
    }
  }

  server.on("connection", (socket) => {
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
  if (!address || typeof address === "string") throw new Error("SOCKS5 server has no port")

  return {
    host,
    port: address.port,
    requests,
    authAttempts,
    async close(): Promise<void> {
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    },
  }
}
