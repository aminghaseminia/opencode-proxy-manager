import { redactCredentials } from "./format.js"
import type { ProxyManagerService, StoreLike } from "./manager-contract.js"
import { statusFromState } from "./manager.js"

/**
 * Degraded, read-only manager used only when the core manager cannot be
 * created. It keeps status and list tools available so the failure is visible
 * and the user can repair configuration without OpenCode failing to start.
 */
export function createOfflineManager(store: StoreLike, reason: string): ProxyManagerService {
  const safeReason = redactCredentials(reason)
  const unavailable = (): never => {
    throw new Error(`Proxy manager is unavailable: ${safeReason}`)
  }

  return {
    status: async () => statusFromState(store.state, { enabled: false, lastError: safeReason }),
    entries: async () => store.state.proxies,
    add: async () => unavailable(),
    update: async () => unavailable(),
    remove: async () => unavailable(),
    use: async () => unavailable(),
    enable: async () => unavailable(),
    disable: async () => unavailable(),
    setNoProxy: async () => unavailable(),
    test: async (input) => ({
      ok: false,
      target: input?.target ?? store.state.probe,
      latencyMs: null,
      error: reason,
    }),
    dispose: async () => {},
  }
}
