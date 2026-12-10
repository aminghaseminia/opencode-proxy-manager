import { redactCredentials } from "./format.js"

/** Logger shape expected by the core manager and bridge. */
export interface ServerLogger {
  debug?(message: string, data?: Readonly<Record<string, unknown>>): void
  info?(message: string, data?: Readonly<Record<string, unknown>>): void
  warn?(message: string, data?: Readonly<Record<string, unknown>>): void
  error?(message: string, data?: Readonly<Record<string, unknown>>): void
}

const PREFIX = "[proxy-manager]"

function safeMessage(message: string): string {
  return redactCredentials(message)
}

function safeData(data: Readonly<Record<string, unknown>> | undefined): string | undefined {
  if (!data) return undefined
  try {
    return redactCredentials(JSON.stringify(data))
  } catch {
    return "[unserializable data]"
  }
}

/**
 * The manager never logs request bodies, and every string that reaches the
 * console is scrubbed for URL credentials. `info` is treated as debug detail so
 * normal operation stays quiet; warnings and errors are always visible.
 */
export function createLogger(debug: boolean): ServerLogger {
  return {
    debug(message, data) {
      if (!debug) return
      const detail = safeData(data)
      if (detail === undefined) console.debug(PREFIX, safeMessage(message))
      else console.debug(PREFIX, safeMessage(message), detail)
    },
    info(message, data) {
      if (!debug) return
      const detail = safeData(data)
      if (detail === undefined) console.debug(PREFIX, safeMessage(message))
      else console.debug(PREFIX, safeMessage(message), detail)
    },
    warn(message, data) {
      const detail = safeData(data)
      if (detail === undefined) console.warn(PREFIX, safeMessage(message))
      else console.warn(PREFIX, safeMessage(message), detail)
    },
    error(message, data) {
      const detail = safeData(data)
      if (detail === undefined) console.error(PREFIX, safeMessage(message))
      else console.error(PREFIX, safeMessage(message), detail)
    },
  }
}
