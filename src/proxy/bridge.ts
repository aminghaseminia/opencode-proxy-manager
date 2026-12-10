import * as crypto from "node:crypto"
import * as dns from "node:dns/promises"
import * as http from "node:http"
import * as net from "node:net"
import * as tls from "node:tls"
import type { Duplex } from "node:stream"
import { splitHostPort, type ParsedProxy, type ProxyLogger } from "./types.js"

const BRIDGE_USER = "opencode"
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000
const DEFAULT_PROBE_TIMEOUT_MS = 8_000
const MAX_HEADER_BYTES = 64 * 1024

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
])

/**
 * Hop-by-hop headers that must never reach the upgrade target. `Connection`
 * and `Upgrade` are handled separately because they carry the upgrade itself.
 */
const UPGRADE_HOP_BY_HOP_HEADERS = new Set([
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
])

export interface BridgeOptions {
  logger?: ProxyLogger
  connectTimeoutMs?: number
  handshakeTimeoutMs?: number
}

export interface BridgeCloseOptions {
  /**
   * Stop accepting connections but leave established tunnels and requests
   * alone until they finish (or `graceMs` elapses).
   */
  graceful?: boolean
  /** Grace period for a graceful close. Defaults to 30 seconds. */
  graceMs?: number
}

export const DEFAULT_GRACE_MS = 30_000

interface Tunnel {
  readonly socket: net.Socket
  /** Bytes already read from the upstream after the handshake finished. */
  readonly leftover: Buffer
}

interface SocketReaderWaiters {
  readonly wake: () => void
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Remove anything that looks like `user:password@` from loggable text. */
export function scrubCredentials(text: string): string {
  return text.replace(/\/\/[^/\s@]+@/g, "//***@")
}

const MAX_ERROR_CAUSE_LENGTH = 300

/**
 * A short, credential-free description of why an upstream proxy request
 * failed. Surfaced to the client in the 502 body so that a dead or
 * unreachable proxy is distinguishable from a provider outage.
 */
function errorCause(error: unknown): string {
  const text = scrubCredentials(errorText(error)).replace(/\s+/g, " ").trim()
  if (!text) return "unknown error"
  return text.length > MAX_ERROR_CAUSE_LENGTH
    ? `${text.slice(0, MAX_ERROR_CAUSE_LENGTH)}…`
    : text
}

function formatAuthority(host: string, port: number): string {
  return net.isIP(host) === 6 || host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`
}

function statusLine(status: number): string {
  switch (status) {
    case 200:
      return "OK"
    case 400:
      return "Bad Request"
    case 407:
      return "Proxy Authentication Required"
    case 502:
      return "Bad Gateway"
    default:
      return "Error"
  }
}

function connectTCP(
  host: string,
  port: number,
  timeoutMs: number,
  label: string,
): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    const socket = net.connect({ host, port })
    let settled = false
    const timer = setTimeout(() => {
      fail(new Error(`${label} timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    const cleanup = (): void => {
      clearTimeout(timer)
      socket.removeListener("error", onError)
      socket.removeListener("close", onClose)
    }
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      socket.destroy()
      reject(error)
    }
    const onError = (error: Error): void => {
      fail(new Error(`${label} failed: ${error.message}`))
    }
    const onClose = (): void => {
      fail(new Error(`${label} closed before connecting`))
    }
    socket.once("error", onError)
    socket.once("close", onClose)
    socket.once("connect", () => {
      if (settled) return
      settled = true
      cleanup()
      resolve(socket)
    })
  })
}

function connectTLS(
  host: string,
  port: number,
  timeoutMs: number,
  label: string,
): Promise<tls.TLSSocket> {
  return new Promise<tls.TLSSocket>((resolve, reject) => {
    const socket = tls.connect({
      host,
      port,
      servername: net.isIP(host) === 0 ? host : undefined,
      rejectUnauthorized: true,
    })
    let settled = false
    const timer = setTimeout(() => {
      fail(new Error(`${label} timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    const cleanup = (): void => {
      clearTimeout(timer)
      socket.removeListener("error", onError)
      socket.removeListener("close", onClose)
    }
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      socket.destroy()
      reject(error)
    }
    const onError = (error: Error): void => {
      fail(new Error(`${label} failed: ${error.message}`))
    }
    const onClose = (): void => {
      fail(new Error(`${label} closed before the TLS handshake completed`))
    }
    socket.once("error", onError)
    socket.once("close", onClose)
    socket.once("secureConnect", () => {
      if (settled) return
      settled = true
      cleanup()
      resolve(socket)
    })
  })
}

/**
 * Promise race with a hard deadline. The socket is destroyed on timeout so a
 * half-open upstream can never keep the bridge waiting forever.
 */
async function withDeadline<T>(
  socket: net.Socket,
  timeoutMs: number,
  message: string,
  task: () => Promise<T>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(message)
      reject(error)
      socket.destroy()
    }, timeoutMs)
  })
  try {
    return await Promise.race([task(), deadline])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Buffers bytes read during a proxy handshake and then hands control (plus any
 * leftover bytes) back to the caller. Consumers must call `detach` exactly once.
 */
class SocketReader {
  private buffer: Buffer = Buffer.alloc(0)
  private failure: Error | null = null
  private ended = false
  private readonly waiters = new Set<SocketReaderWaiters>()

  private readonly onData = (chunk: Buffer): void => {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    this.wakeAll()
  }

  private readonly onError = (error: Error): void => {
    if (!this.failure) this.failure = error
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
    for (const waiter of this.waiters) waiter.wake()
    this.waiters.clear()
  }

  private async wait(): Promise<void> {
    if (this.failure) throw this.failure
    if (this.ended) throw new Error("Upstream socket closed during the proxy handshake")
    await new Promise<void>((resolve) => {
      this.waiters.add({ wake: resolve })
    })
  }

  async readExact(size: number): Promise<Buffer> {
    while (this.buffer.length < size) await this.wait()
    const result = this.buffer.subarray(0, size)
    this.buffer = this.buffer.subarray(size)
    return result
  }

  async readUntil(delimiter: Buffer, limit: number): Promise<Buffer> {
    for (;;) {
      const index = this.buffer.indexOf(delimiter)
      if (index >= 0) {
        const end = index + delimiter.length
        if (end > limit) throw new Error("Upstream proxy response headers are too large")
        const result = this.buffer.subarray(0, end)
        this.buffer = this.buffer.subarray(end)
        return result
      }
      if (this.buffer.length > limit) throw new Error("Upstream proxy response headers are too large")
      await this.wait()
    }
  }

  detach(): Buffer {
    this.socket.pause()
    this.socket.removeListener("data", this.onData)
    this.socket.removeListener("error", this.onError)
    this.socket.removeListener("end", this.onEnd)
    this.socket.removeListener("close", this.onEnd)
    // Cover the small window before the caller installs its own error handler.
    this.socket.once("error", () => undefined)
    const rest = this.buffer
    this.buffer = Buffer.alloc(0)
    this.waiters.clear()
    return rest
  }
}

async function openHttpProxyTunnel(
  proxy: ParsedProxy,
  targetHost: string,
  targetPort: number,
  connectTimeoutMs: number,
  handshakeTimeoutMs: number,
  onSocket?: (socket: net.Socket) => void,
): Promise<Tunnel> {
  const label = proxy.kind === "https" ? "TLS connection to upstream proxy" : "Connection to upstream proxy"
  const socket =
    proxy.kind === "https"
      ? await connectTLS(proxy.host, proxy.port, connectTimeoutMs, label)
      : await connectTCP(proxy.host, proxy.port, connectTimeoutMs, label)
  onSocket?.(socket)

  const authority = formatAuthority(targetHost, targetPort)
  const lines = [
    `CONNECT ${authority} HTTP/1.1`,
    `Host: ${authority}`,
    "Proxy-Connection: keep-alive",
  ]
  if (proxy.authorization) lines.push(`Proxy-Authorization: ${proxy.authorization}`)
  const request = `${lines.join("\r\n")}\r\n\r\n`

  const reader = new SocketReader(socket)
  try {
    return await withDeadline(
      socket,
      handshakeTimeoutMs,
      `Upstream proxy CONNECT to ${authority} timed out after ${handshakeTimeoutMs}ms`,
      async () => {
        socket.write(request)
        const raw = await reader.readUntil(Buffer.from("\r\n\r\n"), MAX_HEADER_BYTES)
        const text = raw.toString("latin1")
        const match = /^HTTP\/1\.[01]\s+(\d{3})/i.exec(text)
        if (!match || match[1] === undefined) {
          throw new Error("Upstream proxy returned an invalid CONNECT response")
        }
        const status = Number(match[1])
        if (status === 407) {
          throw new Error(
            "Upstream HTTP proxy requires authentication (407). Check the credentials in the proxy URL.",
          )
        }
        if (status < 200 || status >= 300) {
          throw new Error(`Upstream proxy refused CONNECT to ${authority} (HTTP ${status})`)
        }
        return { socket, leftover: reader.detach() }
      },
    )
  } catch (error) {
    socket.destroy()
    throw error
  }
}

function socksAddress(host: string, family: 4 | 6): Buffer {
  if (family === 4) {
    const parts = host.split(".").map(Number)
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
      throw new Error(`Invalid IPv4 address: ${host}`)
    }
    return Buffer.from([0x01, ...parts])
  }
  const groups = expandIPv6(host)
  const bytes: number[] = [0x04]
  for (let index = 0; index < 8; index += 1) {
    const value = groups[index] ?? 0
    bytes.push((value >> 8) & 0xff, value & 0xff)
  }
  return Buffer.from(bytes)
}

function expandIPv6(host: string): number[] {
  const withoutZone = host.split("%")[0] ?? host
  const halves = withoutZone.split("::")
  if (halves.length > 2) throw new Error(`Invalid IPv6 address: ${host}`)
  const parse = (part: string): number[] => {
    if (!part) return []
    return part.split(":").map((group) => {
      if (!/^[0-9a-f]{1,4}$/i.test(group)) throw new Error(`Invalid IPv6 address: ${host}`)
      return Number.parseInt(group, 16)
    })
  }
  const head = parse(halves[0] ?? "")
  const tail = halves.length === 2 ? parse(halves[1] ?? "") : []
  const missing = 8 - head.length - tail.length
  if (halves.length === 2) {
    if (missing < 1) throw new Error(`Invalid IPv6 address: ${host}`)
    return [...head, ...Array.from({ length: missing }, () => 0), ...tail]
  }
  if (head.length !== 8) throw new Error(`Invalid IPv6 address: ${host}`)
  return head
}

function domainAddress(host: string): Buffer {
  const encoded = Buffer.from(host, "utf8")
  if (encoded.length === 0 || encoded.length > 255) {
    throw new Error("SOCKS5 target hostname is too long")
  }
  return Buffer.concat([Buffer.from([0x03, encoded.length]), encoded])
}

function socksReplyError(code: number): Error {
  const reasons: Record<number, string> = {
    1: "general SOCKS server failure",
    2: "connection not allowed by ruleset",
    3: "network unreachable",
    4: "host unreachable",
    5: "connection refused",
    6: "TTL expired",
    7: "command not supported",
    8: "address type not supported",
  }
  return new Error(`SOCKS5 proxy rejected the connection: ${reasons[code] ?? `error ${code}`}`)
}

async function openSocksTunnel(
  proxy: ParsedProxy,
  targetHost: string,
  targetPort: number,
  connectTimeoutMs: number,
  handshakeTimeoutMs: number,
  onSocket?: (socket: net.Socket) => void,
): Promise<Tunnel> {
  const socket = await connectTCP(
    proxy.host,
    proxy.port,
    connectTimeoutMs,
    "Connection to SOCKS5 proxy",
  )
  onSocket?.(socket)
  const reader = new SocketReader(socket)
  const targetLabel = formatAuthority(targetHost, targetPort)

  try {
    return await withDeadline(
      socket,
      handshakeTimeoutMs,
      `SOCKS5 handshake for ${targetLabel} timed out after ${handshakeTimeoutMs}ms`,
      async () => {
        const methods = proxy.username === null ? [0x00] : [0x00, 0x02]
        socket.write(Buffer.from([0x05, methods.length, ...methods]))
        const greeting = await reader.readExact(2)
        if (greeting[0] !== 0x05) throw new Error("SOCKS5 proxy returned an invalid greeting")
        const method = greeting[1]
        if (method === 0xff) {
          throw new Error("SOCKS5 proxy rejected all offered authentication methods")
        }
        if (method === 0x02) {
          if (proxy.username === null) {
            throw new Error("SOCKS5 proxy requires username/password authentication but the proxy URL has no credentials")
          }
          const username = Buffer.from(proxy.username, "utf8")
          const password = Buffer.from(proxy.password ?? "", "utf8")
          if (username.length > 255 || password.length > 255) {
            throw new Error("SOCKS5 proxy credentials are too long")
          }
          socket.write(
            Buffer.concat([
              Buffer.from([0x01, username.length]),
              username,
              Buffer.from([password.length]),
              password,
            ]),
          )
          const authReply = await reader.readExact(2)
          if (authReply[0] !== 0x01 || authReply[1] !== 0x00) {
            throw new Error("SOCKS5 proxy rejected the username/password credentials")
          }
        } else if (method !== 0x00) {
          throw new Error(`SOCKS5 proxy selected unsupported authentication method ${method}`)
        }

        let address: Buffer
        if (net.isIP(targetHost) === 4) {
          address = socksAddress(targetHost, 4)
        } else if (net.isIP(targetHost) === 6) {
          address = socksAddress(targetHost, 6)
        } else if (proxy.kind === "socks5h") {
          address = domainAddress(targetHost)
        } else {
          let resolved: { address: string; family: number }
          try {
            resolved = await dns.lookup(targetHost)
          } catch (error) {
            throw new Error(`Could not resolve ${targetHost} for SOCKS5: ${errorText(error)}`)
          }
          if (resolved.family !== 4 && resolved.family !== 6) {
            throw new Error(`Unsupported address family for ${targetHost}`)
          }
          address = socksAddress(resolved.address, resolved.family)
        }

        const portBytes = Buffer.from([(targetPort >> 8) & 0xff, targetPort & 0xff])
        socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), address, portBytes]))

        const reply = await reader.readExact(4)
        if (reply[0] !== 0x05) throw new Error("SOCKS5 proxy returned an invalid connect reply")
        if (reply[1] !== 0x00) throw socksReplyError(reply[1] ?? 0)
        const addressType = reply[3]
        if (addressType === 0x01) {
          await reader.readExact(4)
        } else if (addressType === 0x04) {
          await reader.readExact(16)
        } else if (addressType === 0x03) {
          const length = await reader.readExact(1)
          await reader.readExact(length[0] ?? 0)
        } else {
          throw new Error(`SOCKS5 proxy returned unsupported address type ${addressType}`)
        }
        await reader.readExact(2)
        return { socket, leftover: reader.detach() }
      },
    )
  } catch (error) {
    socket.destroy()
    throw error
  }
}

async function openTunnel(
  proxy: ParsedProxy,
  targetHost: string,
  targetPort: number,
  connectTimeoutMs: number,
  handshakeTimeoutMs: number,
  onSocket?: (socket: net.Socket) => void,
): Promise<Tunnel> {
  if (!targetHost.trim()) throw new Error("Target host is empty")
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
    throw new Error(`Invalid target port: ${targetPort}`)
  }
  if (proxy.kind === "socks5" || proxy.kind === "socks5h") {
    return openSocksTunnel(
      proxy,
      targetHost,
      targetPort,
      connectTimeoutMs,
      handshakeTimeoutMs,
      onSocket,
    )
  }
  return openHttpProxyTunnel(
    proxy,
    targetHost,
    targetPort,
    connectTimeoutMs,
    handshakeTimeoutMs,
    onSocket,
  )
}

/**
 * Open and immediately close a tunnel through `proxy`. The returned latency
 * covers the TCP connect plus the proxy handshake (CONNECT or SOCKS5).
 */
export async function probe(
  proxy: ParsedProxy,
  targetHost: string,
  targetPort: number,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
): Promise<number> {
  const started = performance.now()
  const tunnel = await openTunnel(proxy, targetHost, targetPort, timeoutMs, timeoutMs)
  tunnel.socket.destroy()
  return Math.max(0, Math.round(performance.now() - started))
}

class FixedSocketAgent extends http.Agent {
  private socket: net.Socket | null

  constructor(socket: net.Socket) {
    super({ keepAlive: false, maxSockets: 1 })
    this.socket = socket
  }

  override createConnection(
    _options: http.ClientRequestArgs,
    _callback?: (error: Error | null, stream: Duplex) => void,
  ): net.Socket {
    const socket = this.socket
    if (!socket) throw new Error("Bridge upstream socket was reused")
    this.socket = null
    return socket
  }
}

function headerText(value: string | string[]): string {
  return Array.isArray(value) ? value.join(", ") : value
}

/**
 * Serialize a raw Upgrade request for the upstream. The bridge's own
 * Proxy-Authorization is deliberately never copied; only credentials from the
 * configured upstream proxy URL are added.
 */
function buildUpgradeRequest(
  request: http.IncomingMessage,
  target: URL,
  path: string,
  proxyAuthorization: string | null,
): string {
  const connectionHeader = request.headers.connection
  const connectionTokens = new Set(
    headerText(connectionHeader ?? "")
      .split(",")
      .map((token) => token.trim().toLowerCase())
      .filter(Boolean),
  )
  const upgradeHeader = request.headers.upgrade
  const lines = [`${request.method ?? "GET"} ${path} HTTP/1.1`, `Host: ${target.host}`]

  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue
    const lower = name.toLowerCase()
    if (lower === "host" || lower === "connection" || lower === "upgrade") continue
    if (UPGRADE_HOP_BY_HOP_HEADERS.has(lower)) continue
    if (connectionTokens.has(lower)) continue
    lines.push(`${name}: ${headerText(value)}`)
  }

  if (upgradeHeader !== undefined) {
    lines.push("Connection: Upgrade")
    lines.push(`Upgrade: ${headerText(upgradeHeader)}`)
  } else if (connectionHeader !== undefined) {
    lines.push(`Connection: ${headerText(connectionHeader)}`)
  }
  if (proxyAuthorization) lines.push(`Proxy-Authorization: ${proxyAuthorization}`)
  return `${lines.join("\r\n")}\r\n\r\n`
}

/**
 * Loopback HTTP forward proxy that converts HTTP(S) proxy traffic produced by
 * OpenCode into the user's selected upstream proxy.
 */
export class Bridge {
  readonly user = BRIDGE_USER
  readonly password: string

  private readonly proxy: ParsedProxy
  private readonly logger: ProxyLogger | undefined
  private readonly connectTimeoutMs: number
  private readonly handshakeTimeoutMs: number
  private readonly server: http.Server
  private readonly sockets = new Set<net.Socket>()
  private boundPort = 0
  private closed = false
  private closePromise: Promise<void> | null = null
  private closeResolve: (() => void) | null = null
  private graceTimer: ReturnType<typeof setTimeout> | null = null
  private closingGracefully = false

  private constructor(proxy: ParsedProxy, password: string, options: BridgeOptions) {
    this.proxy = proxy
    this.password = password
    this.logger = options.logger
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
    this.server = http.createServer((request, response) => {
      this.handleRequest(request, response)
    })
    this.server.on("connect", (request, socket, head) => {
      this.handleConnect(request, socket as net.Socket, head)
    })
    this.server.on("upgrade", (request, socket, head) => {
      this.handleUpgrade(request, socket as net.Socket, head)
    })
    this.server.on("connection", (socket) => {
      this.track(socket)
    })
    this.server.on("clientError", (error, socket) => {
      this.logFailure("bridge client error", error)
      if (socket.destroyed) return
      socket.end(
        "HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
      )
    })
    this.server.on("error", (error) => {
      this.logFailure("bridge server error", error)
    })
  }

  static async start(proxy: ParsedProxy, options: BridgeOptions = {}): Promise<Bridge> {
    const password = crypto.randomBytes(18).toString("base64url")
    const bridge = new Bridge(proxy, password, options)
    try {
      await bridge.listen()
      return bridge
    } catch (error) {
      await bridge.close()
      throw error
    }
  }

  get port(): number {
    return this.boundPort
  }

  get url(): string {
    return `http://${BRIDGE_USER}:${this.password}@127.0.0.1:${this.boundPort}`
  }

  /**
   * Close the listener. The default is immediate and is used for disposal or
   * for a bridge that never became active. A graceful close refuses new
   * connections but lets existing requests and tunnels finish.
   *
   * A later non-graceful call escalates an in-progress graceful close, which
   * lets `dispose()` guarantee cleanup without waiting for the grace timer.
   */
  close(options: BridgeCloseOptions = {}): Promise<void> {
    const graceful = options.graceful === true
    if (this.closePromise) {
      if (!graceful) this.escalateClose()
      return this.closePromise
    }

    this.closed = true
    this.closingGracefully = graceful
    this.closePromise = new Promise<void>((resolve) => {
      this.closeResolve = resolve
    })

    try {
      this.server.close(() => this.finishClose())
    } catch {
      this.finishClose()
    }

    if (graceful) {
      const graceMs = Math.max(0, options.graceMs ?? DEFAULT_GRACE_MS)
      if (this.sockets.size === 0) {
        this.finishClose()
      } else {
        this.graceTimer = setTimeout(() => {
          this.graceTimer = null
          this.destroySockets()
          this.finishClose()
        }, graceMs)
        this.graceTimer.unref?.()
      }
    } else {
      this.destroySockets()
    }
    return this.closePromise
  }

  private escalateClose(): void {
    if (!this.closingGracefully) return
    this.closingGracefully = false
    if (this.graceTimer) {
      clearTimeout(this.graceTimer)
      this.graceTimer = null
    }
    this.destroySockets()
  }

  private destroySockets(): void {
    for (const socket of this.sockets) socket.destroy()
    this.sockets.clear()
  }

  private finishClose(): void {
    this.closingGracefully = false
    if (this.graceTimer) {
      clearTimeout(this.graceTimer)
      this.graceTimer = null
    }
    this.sockets.clear()
    const resolve = this.closeResolve
    this.closeResolve = null
    resolve?.()
  }

  private listen(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        this.server.removeListener("listening", onListening)
        reject(error)
      }
      const onListening = (): void => {
        this.server.removeListener("error", onError)
        const address = this.server.address()
        if (!address || typeof address === "string") {
          reject(new Error("Bridge did not receive a TCP port"))
          return
        }
        this.boundPort = address.port
        resolve()
      }
      this.server.once("error", onError)
      this.server.once("listening", onListening)
      this.server.listen(0, "127.0.0.1")
    })
  }

  private track(socket: net.Socket): void {
    this.sockets.add(socket)
    socket.once("close", () => {
      this.sockets.delete(socket)
    })
    if (this.closed) socket.destroy()
  }

  private authorized(request: http.IncomingMessage): boolean {
    const header = request.headers["proxy-authorization"]
    // Reject duplicate or comma-joined credentials instead of picking one.
    if (Array.isArray(header) || typeof header !== "string") return false
    const value = header.trim()
    if (!value || value.length > 512 || value.includes(",")) return false
    const match = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(value)
    if (!match || match[1] === undefined) return false
    let decoded: string
    try {
      decoded = Buffer.from(match[1], "base64").toString("utf8")
    } catch {
      return false
    }
    const expected = `${BRIDGE_USER}:${this.password}`
    const actualBuffer = Buffer.from(decoded, "utf8")
    const expectedBuffer = Buffer.from(expected, "utf8")
    if (actualBuffer.length !== expectedBuffer.length) return false
    return crypto.timingSafeEqual(actualBuffer, expectedBuffer)
  }

  private rejectServerRequest(request: http.IncomingMessage, response: http.ServerResponse): void {
    request.resume()
    response.writeHead(407, {
      "Proxy-Authenticate": 'Basic realm="opencode-proxy"',
      "Content-Type": "text/plain; charset=utf-8",
    })
    response.end("Proxy authentication required")
  }

  private rejectSocket(socket: net.Socket, status: number, detail?: string): void {
    if (socket.destroyed || !socket.writable) return
    const body = detail ?? statusLine(status)
    const authenticate =
      status === 407 ? "Proxy-Authenticate: Basic realm=\"opencode-proxy\"\r\n" : ""
    try {
      socket.end(
        `HTTP/1.1 ${status} ${statusLine(status)}\r\n` +
          authenticate +
          "Content-Type: text/plain; charset=utf-8\r\n" +
          `Content-Length: ${Buffer.byteLength(body)}\r\n` +
          "Connection: close\r\n\r\n" +
          body,
      )
    } catch {
      socket.destroy()
    }
  }

  private logFailure(message: string, error: unknown): void {
    try {
      this.logger?.warn?.(`${message}: ${scrubCredentials(errorText(error))}`)
    } catch {
      // Logging is best effort only.
    }
  }

  private handleRequest(request: http.IncomingMessage, response: http.ServerResponse): void {
    this.track(request.socket)
    if (this.closed) {
      request.destroy()
      response.destroy()
      return
    }
    if (!this.authorized(request)) {
      this.rejectServerRequest(request, response)
      return
    }
    void this.forwardRequest(request, response).catch((error: unknown) => {
      this.logFailure("bridge request failed", error)
      if (!response.headersSent) {
        response.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" })
        response.end(`Bad Gateway: the upstream proxy is unavailable (${errorCause(error)})`)
      } else if (!response.writableEnded) {
        response.destroy()
      }
    })
  }

  private requestTargetURL(request: http.IncomingMessage): URL {
    const rawURL = request.url ?? ""
    if (!rawURL) throw new Error("Request has no URL")
    let target: URL
    if (/^https?:\/\//i.test(rawURL)) {
      target = new URL(rawURL)
    } else {
      const host = request.headers.host
      if (!host) throw new Error("Request has no Host header")
      target = new URL(`http://${host}${rawURL.startsWith("/") ? rawURL : `/${rawURL}`}`)
    }
    if (target.username || target.password) {
      throw new Error("Proxy request target must not contain userinfo")
    }
    return target
  }

  private async forwardRequest(
    request: http.IncomingMessage,
    response: http.ServerResponse,
  ): Promise<void> {
    const target = this.requestTargetURL(request)
    if (target.protocol !== "http:") {
      throw new Error("Plain HTTP forwarding only supports http:// absolute URLs; use CONNECT for HTTPS")
    }

    const targetHost = target.hostname.replace(/^\[|\]$/g, "")
    const targetPort = target.port ? Number(target.port) : 80
    const hostHeader = target.host
    const headers: http.OutgoingHttpHeaders = {}
    for (const [name, value] of Object.entries(request.headers)) {
      if (value === undefined) continue
      if (HOP_BY_HOP_HEADERS.has(name.toLowerCase())) continue
      headers[name] = value
    }
    headers.host = hostHeader

    let socket: net.Socket
    let path: string
    if (this.proxy.kind === "socks5" || this.proxy.kind === "socks5h") {
      const tunnel = await openSocksTunnel(
        this.proxy,
        targetHost,
        targetPort,
        this.connectTimeoutMs,
        this.handshakeTimeoutMs,
        (opened) => this.track(opened),
      )
      socket = tunnel.socket
      if (tunnel.leftover.length > 0) socket.unshift(tunnel.leftover)
      // The handshake reader pauses the socket; resume it for the HTTP client.
      socket.resume()
      path = `${target.pathname || "/"}${target.search}`
    } else {
      socket =
        this.proxy.kind === "https"
          ? await connectTLS(
              this.proxy.host,
              this.proxy.port,
              this.connectTimeoutMs,
              "TLS connection to upstream proxy",
            )
          : await connectTCP(
              this.proxy.host,
              this.proxy.port,
              this.connectTimeoutMs,
              "Connection to upstream proxy",
            )
      this.track(socket)
      if (this.proxy.authorization) headers["proxy-authorization"] = this.proxy.authorization
      path = target.toString()
    }

    const agent = new FixedSocketAgent(socket)
    let upstreamRequest: http.ClientRequest
    try {
      upstreamRequest = http.request({
        method: request.method,
        path,
        headers,
        agent,
        setHost: false,
      })
    } catch (error) {
      socket.destroy()
      throw error
    }

    let responseStarted = false

    upstreamRequest.on("response", (upstreamResponse) => {
      responseStarted = true
      const responseHeaders: http.OutgoingHttpHeaders = {}
      for (const [name, value] of Object.entries(upstreamResponse.headers)) {
        if (value === undefined) continue
        if (HOP_BY_HOP_HEADERS.has(name.toLowerCase())) continue
        responseHeaders[name] = value
      }
      if (this.closed) {
        upstreamResponse.destroy()
        response.destroy()
        return
      }
      response.writeHead(
        upstreamResponse.statusCode ?? 502,
        upstreamResponse.statusMessage,
        responseHeaders,
      )
      upstreamResponse.on("error", (error) => {
        this.logFailure("upstream response failed", error)
        response.destroy()
      })
      upstreamResponse.pipe(response)
    })

    upstreamRequest.on("error", (error) => {
      this.logFailure("upstream request failed", error)
      if (!responseStarted && !response.headersSent) {
        response.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" })
        response.end(`Bad Gateway: the upstream proxy is unavailable (${errorCause(error)})`)
      } else if (!response.writableEnded) {
        response.destroy()
      }
    })

    request.on("aborted", () => {
      upstreamRequest.destroy()
    })
    response.on("close", () => {
      if (!response.writableFinished) upstreamRequest.destroy()
    })

    request.pipe(upstreamRequest)
  }

  private handleUpgrade(
    request: http.IncomingMessage,
    client: net.Socket,
    head: Buffer,
  ): void {
    this.track(client)
    client.pause()
    if (this.closed) {
      client.destroy()
      return
    }
    if (!this.authorized(request)) {
      this.rejectSocket(client, 407)
      return
    }
    void this.forwardUpgrade(request, client, head)
  }

  private async forwardUpgrade(
    request: http.IncomingMessage,
    client: net.Socket,
    head: Buffer,
  ): Promise<void> {
    let upstream: net.Socket | null = null
    try {
      const target = this.requestTargetURL(request)
      if (target.protocol !== "http:") {
        this.rejectSocket(client, 400, "Upgrade forwarding only supports http:// targets")
        return
      }
      const targetHost = target.hostname.replace(/^\[|\]$/g, "")
      const targetPort = target.port ? Number(target.port) : 80
      let path: string
      let proxyAuthorization: string | null = null
      let leftover: Buffer = Buffer.alloc(0)

      if (this.proxy.kind === "socks5" || this.proxy.kind === "socks5h") {
        const tunnel = await openSocksTunnel(
          this.proxy,
          targetHost,
          targetPort,
          this.connectTimeoutMs,
          this.handshakeTimeoutMs,
          (opened) => this.track(opened),
        )
        upstream = tunnel.socket
        leftover = tunnel.leftover
        upstream.resume()
        path = `${target.pathname || "/"}${target.search}`
      } else {
        upstream =
          this.proxy.kind === "https"
            ? await connectTLS(
                this.proxy.host,
                this.proxy.port,
                this.connectTimeoutMs,
                "TLS connection to upstream proxy",
              )
            : await connectTCP(
                this.proxy.host,
                this.proxy.port,
                this.connectTimeoutMs,
                "Connection to upstream proxy",
              )
        this.track(upstream)
        proxyAuthorization = this.proxy.authorization
        path = target.toString()
      }

      if (this.closed || client.destroyed) {
        upstream.destroy()
        client.destroy()
        return
      }

      const raw = buildUpgradeRequest(request, target, path, proxyAuthorization)
      upstream.write(raw)
      if (head.length > 0) upstream.write(head)
      if (leftover.length > 0) client.write(leftover)
      this.pipeTunnel(client, upstream)
    } catch (error) {
      upstream?.destroy()
      this.logFailure("bridge upgrade failed", error)
      this.rejectSocket(client, 502, `Upstream proxy unavailable (${errorCause(error)})`)
    }
  }

  private handleConnect(
    request: http.IncomingMessage,
    client: net.Socket,
    head: Buffer,
  ): void {
    this.track(client)
    client.pause()
    if (this.closed) {
      client.destroy()
      return
    }
    if (!this.authorized(request)) {
      this.rejectSocket(client, 407)
      return
    }
    const rawTarget = request.url ?? ""
    let target: { host: string; port: number }
    try {
      target = splitHostPort(rawTarget)
    } catch {
      this.rejectSocket(client, 400, "Invalid CONNECT target")
      return
    }
    void this.openConnectTunnel(client, target.host, target.port, head)
  }

  private async openConnectTunnel(
    client: net.Socket,
    targetHost: string,
    targetPort: number,
    head: Buffer,
  ): Promise<void> {
    try {
      const tunnel = await openTunnel(
        this.proxy,
        targetHost,
        targetPort,
        this.connectTimeoutMs,
        this.handshakeTimeoutMs,
        (opened) => this.track(opened),
      )
      if (this.closed || client.destroyed) {
        tunnel.socket.destroy()
        client.destroy()
        return
      }
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n")
      if (head.length > 0) tunnel.socket.write(head)
      if (tunnel.leftover.length > 0) client.write(tunnel.leftover)
      this.pipeTunnel(client, tunnel.socket)
    } catch (error) {
      this.logFailure("bridge CONNECT failed", error)
      this.rejectSocket(client, 502, `Upstream proxy unavailable (${errorCause(error)})`)
    }
  }

  private pipeTunnel(client: net.Socket, upstream: net.Socket): void {
    const destroyBoth = (error: Error): void => {
      this.logFailure("bridge tunnel failed", error)
      client.destroy()
      upstream.destroy()
    }
    client.on("error", destroyBoth)
    upstream.on("error", destroyBoth)
    client.on("close", () => {
      upstream.destroy()
    })
    upstream.on("close", () => {
      client.destroy()
    })
    client.pipe(upstream)
    upstream.pipe(client)
  }
}
