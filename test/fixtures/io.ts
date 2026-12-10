import * as net from "node:net"

/** Build a Proxy-Authorization value for tests. */
export function basicAuthHeader(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`
}

/** Connect to a local test server and resolve only once the socket is usable. */
export function connectSocket(host: string, port: number, timeoutMs = 3_000): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    const socket = net.connect({ host, port })
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`Timed out connecting to ${host}:${port}`))
    }, timeoutMs)
    socket.once("connect", () => {
      clearTimeout(timer)
      resolve(socket)
    })
    socket.once("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

export interface HttpHead {
  readonly status: number
  readonly head: string
  /** Any bytes received after the blank line. */
  readonly rest: Buffer
}

/**
 * Read one HTTP response head from a raw socket, leaving the socket paused so
 * the caller can consume `rest` or continue with tunneled bytes.
 */
export function readHttpHead(socket: net.Socket, timeoutMs = 3_000): Promise<HttpHead> {
  return new Promise<HttpHead>((resolve, reject) => {
    let buffer = Buffer.alloc(0)
    const finish = (error: Error | null, head?: HttpHead): void => {
      clearTimeout(timer)
      socket.removeListener("data", onData)
      socket.removeListener("error", onError)
      socket.removeListener("close", onClose)
      if (error) reject(error)
      else if (head) resolve(head)
    }
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk])
      const index = buffer.indexOf("\r\n\r\n")
      if (index < 0) return
      const end = index + 4
      const text = buffer.subarray(0, end).toString("latin1")
      const match = /^HTTP\/1\.[01]\s+(\d{3})/i.exec(text)
      if (!match || match[1] === undefined) {
        finish(new Error(`Invalid HTTP response: ${text.slice(0, 80)}`))
        return
      }
      socket.pause()
      finish(null, {
        status: Number(match[1]),
        head: text,
        rest: buffer.subarray(end),
      })
    }
    const onError = (error: Error): void => {
      finish(error)
    }
    const onClose = (): void => {
      finish(new Error("Socket closed before a complete HTTP response head arrived"))
    }
    const timer = setTimeout(() => {
      finish(new Error("Timed out reading an HTTP response head"))
    }, timeoutMs)
    socket.on("data", onData)
    socket.once("error", onError)
    socket.once("close", onClose)
  })
}

/** Collect exactly `size` bytes from a socket. */
export function readBytes(socket: net.Socket, size: number, timeoutMs = 5_000): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    const finish = (error: Error | null, value?: Buffer): void => {
      clearTimeout(timer)
      socket.removeListener("data", onData)
      socket.removeListener("error", onError)
      socket.removeListener("close", onClose)
      if (error) reject(error)
      else if (value) resolve(value)
    }
    const onData = (chunk: Buffer): void => {
      chunks.push(chunk)
      total += chunk.length
      if (total < size) return
      const buffer = Buffer.concat(chunks)
      finish(null, buffer.subarray(0, size))
    }
    const onError = (error: Error): void => finish(error)
    const onClose = (): void => finish(new Error(`Socket closed after ${total} of ${size} bytes`))
    const timer = setTimeout(() => {
      finish(new Error(`Timed out reading ${size} bytes`))
    }, timeoutMs)
    socket.on("data", onData)
    socket.once("error", onError)
    socket.once("close", onClose)
    socket.resume()
  })
}

/** Read until the socket closes and return everything collected. */
export function readUntilClose(socket: net.Socket, timeoutMs = 5_000): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error("Timed out waiting for the socket to close"))
    }, timeoutMs)
    const cleanup = (): void => {
      clearTimeout(timer)
      socket.removeListener("data", onData)
      socket.removeListener("error", onError)
      socket.removeListener("close", onClose)
    }
    const onData = (chunk: Buffer): void => {
      chunks.push(chunk)
    }
    const onError = (error: Error): void => {
      cleanup()
      reject(error)
    }
    const onClose = (): void => {
      cleanup()
      resolve(Buffer.concat(chunks))
    }
    socket.on("data", onData)
    socket.once("error", onError)
    socket.once("close", onClose)
    socket.resume()
  })
}

/** Wait for a socket's `close` event, ignoring errors. */
export function waitForClose(socket: net.Socket, timeoutMs = 3_000): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (socket.destroyed) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error("Timed out waiting for the socket to close"))
    }, timeoutMs)
    const cleanup = (): void => {
      clearTimeout(timer)
      socket.removeListener("close", onClose)
      socket.removeListener("error", onError)
    }
    const onClose = (): void => {
      cleanup()
      resolve()
    }
    const onError = (): void => {
      // Errors are expected while tearing sockets down.
    }
    socket.once("close", onClose)
    socket.once("error", onError)
  })
}
