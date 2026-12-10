import { normalizeProxyInput } from "../proxy/types.js"

const AUTHORITY_ONLY = /^[a-z][a-z0-9+.-]*:\/\/[^/]+$/i

/**
 * Normalize user input into a proxy URL.
 *
 * WHATWG URL treats the authority of a non-special scheme such as `socks5://`
 * as a path when no trailing slash is present. Users routinely type
 * `socks5://127.0.0.1:1080`, so add the slash before the shared normalizer.
 */
export function normalizeProxyURL(input: string): URL {
  const trimmed = input.trim()
  const candidate = AUTHORITY_ONLY.test(trimmed) ? `${trimmed}/` : trimmed
  return normalizeProxyInput(candidate)
}
