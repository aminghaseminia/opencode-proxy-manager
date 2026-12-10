import type { ProxyEntry } from "../proxy/types.js"
import type { ProxyStatus, ProxyTestResult } from "../rpc.js"
import { redactCredentials } from "./format.js"
import type { ProxyManagerService } from "./manager-contract.js"
import { requireProxyRef } from "./resolve.js"
import { normalizeProxyURL } from "./url.js"

function asRecord(input: unknown): Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {}
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} is required`)
  return value.trim()
}

function optionalString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== "string") throw new Error("Expected a string value")
  return value.trim() || undefined
}

function proxyURL(input: string): string {
  try {
    return normalizeProxyURL(input).toString()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(redactCredentials(message))
  }
}

export async function proxyStatus(manager: ProxyManagerService): Promise<ProxyStatus> {
  return manager.status()
}

export async function resolveProxy(manager: ProxyManagerService, ref: unknown): Promise<ProxyEntry> {
  const value = requiredString(ref, "Proxy reference")
  return requireProxyRef(await manager.entries(), value)
}

export async function addProxy(
  manager: ProxyManagerService,
  input: unknown,
): Promise<{ id: string; status: ProxyStatus }> {
  const value = asRecord(input)
  const url = proxyURL(requiredString(value.url, "Proxy URL"))
  const name = optionalString(value.name)
  return manager.add({ url, ...(name === undefined ? {} : { name }), use: value.use === true })
}

export async function updateProxy(
  manager: ProxyManagerService,
  input: unknown,
): Promise<{ entry: ProxyEntry; status: ProxyStatus }> {
  const value = asRecord(input)
  const entry = await resolveProxy(manager, value.id)
  const name = optionalString(value.name)
  const rawURL = optionalString(value.url)
  const url = rawURL === undefined ? undefined : proxyURL(rawURL)
  const status = await manager.update({
    id: entry.id,
    ...(name === undefined ? {} : { name }),
    ...(url === undefined ? {} : { url }),
  })
  return { entry, status }
}

export async function removeProxy(
  manager: ProxyManagerService,
  input: unknown,
): Promise<{ entry: ProxyEntry; status: ProxyStatus }> {
  const value = asRecord(input)
  const entry = await resolveProxy(manager, value.id)
  return { entry, status: await manager.remove(entry.id) }
}

export async function useProxy(
  manager: ProxyManagerService,
  input: unknown,
): Promise<{ entry: ProxyEntry; status: ProxyStatus }> {
  const value = asRecord(input)
  const entry = await resolveProxy(manager, value.id)
  return { entry, status: await manager.use(entry.id) }
}

export async function enableProxy(
  manager: ProxyManagerService,
  input: unknown,
): Promise<{ entry: ProxyEntry | null; status: ProxyStatus }> {
  const value = asRecord(input)
  if (value.id === undefined || value.id === null || value.id === "") {
    return { entry: null, status: await manager.enable() }
  }
  const entry = await resolveProxy(manager, value.id)
  return { entry, status: await manager.enable(entry.id) }
}

export async function disableProxy(manager: ProxyManagerService): Promise<ProxyStatus> {
  return manager.disable()
}

export async function setNoProxyValue(manager: ProxyManagerService, input: unknown): Promise<ProxyStatus> {
  const value = asRecord(input)
  if (typeof value.value !== "string") throw new Error("NO_PROXY value must be a string")
  return manager.setNoProxy(value.value.trim())
}

export async function testProxy(
  manager: ProxyManagerService,
  input: unknown,
): Promise<{ entry: ProxyEntry | null; result: ProxyTestResult }> {
  const value = asRecord(input)
  const reference = optionalString(value.id)
  const target = optionalString(value.target)
  const entry = reference ? await resolveProxy(manager, reference) : null
  return {
    entry,
    result: await manager.test({
      ...(entry === null ? {} : { id: entry.id }),
      ...(target === undefined ? {} : { target }),
    }),
  }
}
