import type { ProxyEntry, ProxyState } from "../proxy/types.js"
import type { ProxyStatus, ProxyTestResult } from "../rpc.js"

/**
 * The small surface the server handlers and tools depend on. Keeping this local
 * makes them testable and lets `src/server/manager.ts` adapt the core manager
 * without leaking its storage or bridge details into the RPC/tool layer.
 */
export interface ProxyManagerService {
  status(): Promise<ProxyStatus>
  /** Persisted entries, used to resolve ids, names and full URLs. */
  entries(): Promise<readonly ProxyEntry[]>
  add(input: { name?: string; url: string; use?: boolean }): Promise<{ id: string; status: ProxyStatus }>
  update(input: { id: string; name?: string; url?: string }): Promise<ProxyStatus>
  remove(id: string): Promise<ProxyStatus>
  use(id: string): Promise<ProxyStatus>
  enable(id?: string): Promise<ProxyStatus>
  disable(): Promise<ProxyStatus>
  setNoProxy(value: string): Promise<ProxyStatus>
  test(input?: { id?: string; target?: string }): Promise<ProxyTestResult>
  dispose(): Promise<void>
}

/** The store surface the adapter and offline fallback need. */
export interface StoreLike {
  readonly state: ProxyState
}
