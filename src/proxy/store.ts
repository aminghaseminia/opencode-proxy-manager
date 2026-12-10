import { normalizeState, type ProxyEntry, type ProxyState } from "./types.js"

/** Subset of the OpenCode plugin storage API that the manager needs. */
export interface StorageAdapter {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
}

export const STATE_STORAGE_KEY = "state"

/**
 * Mutable view of the state handed to `update` mutators. The persisted state is
 * readonly by design, but a draft has to be writable (including its array).
 */
export interface ProxyStateDraft {
  version: 1
  enabled: boolean
  activeId: string | null
  proxies: ProxyEntry[]
  noProxy: string
  probe: string
}

function cloneState(state: ProxyState): ProxyStateDraft {
  return JSON.parse(JSON.stringify(state)) as ProxyStateDraft
}

function isCanonicalPersisted(value: unknown, state: ProxyState): boolean {
  if (!value || typeof value !== "object") return false
  try {
    return JSON.stringify(state) === JSON.stringify(value)
  } catch {
    return false
  }
}

/**
 * Persistent single-value store for `ProxyState`.
 *
 * Updates are serialized through a promise queue so concurrent callers never
 * lose changes. Every value is normalized before it is persisted, which also
 * means arbitrary JSON from disk or from `replace` cannot corrupt the runtime.
 */
export class ProxyStore {
  private current: ProxyState
  private tail: Promise<unknown> = Promise.resolve()

  private constructor(
    private readonly storage: StorageAdapter,
    state: ProxyState,
  ) {
    this.current = state
  }

  static async load(storage: StorageAdapter): Promise<ProxyStore> {
    const raw = await storage.get(STATE_STORAGE_KEY)
    const state = normalizeState(raw)
    if (!isCanonicalPersisted(raw, state)) {
      await storage.set(STATE_STORAGE_KEY, state)
    }
    return new ProxyStore(storage, state)
  }

  get state(): ProxyState {
    return this.current
  }

  async update(mutator: (draft: ProxyStateDraft) => void): Promise<ProxyState> {
    return this.enqueue(async () => {
      const draft = cloneState(this.current)
      mutator(draft)
      const next = normalizeState(draft)
      await this.storage.set(STATE_STORAGE_KEY, next)
      this.current = next
      return next
    })
  }

  async replace(state: unknown): Promise<ProxyState> {
    return this.enqueue(async () => {
      const next = normalizeState(state)
      await this.storage.set(STATE_STORAGE_KEY, next)
      this.current = next
      return next
    })
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.tail.then(task)
    // Keep the queue alive after a failed update instead of poisoning it.
    this.tail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }
}
