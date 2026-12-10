import type { ProxyManagerService } from "./manager-contract.js"
import { StorageAdapter, type StorageLike } from "./storage.js"

/**
 * OpenCode loads one plugin instance per location (project), while
 * `process.env` and the loopback bridge are process-wide. A second instance
 * must reuse the manager instead of starting another bridge. The slot lives on
 * `globalThis` so it also survives module reloads, and a refcount makes only the
 * last cleanup dispose the manager and restore the captured environment.
 */
const MANAGER_SLOT = Symbol.for("opencode.proxy-manager.manager")

export interface SharedManagerState {
  readonly manager: ProxyManagerService
  readonly storage: StorageAdapter
  /** Instances currently holding a lease. */
  refs: number
  disposed: boolean
}

interface Slot {
  state?: SharedManagerState
  creating?: Promise<SharedManagerState>
}

const globals = globalThis as unknown as { [key: symbol]: Slot | undefined }

function slot(): Slot {
  return (globals[MANAGER_SLOT] ??= {})
}

// Acquire and release are process-wide and asynchronous. Serialize them so an
// acquire cannot observe a slot that a concurrent last release is disposing.
let queue: Promise<unknown> = Promise.resolve()

function serial<Value>(task: () => Promise<Value>): Promise<Value> {
  const run = queue.then(task, task)
  queue = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

export interface AcquireOptions {
  /** Storage of the current plugin instance. */
  storage: StorageLike
  /** Creates the core store/env/manager pair around the shared storage adapter. */
  create(storage: StorageAdapter): Promise<ProxyManagerService>
  /** Defaults to calling `manager.status()` and treating a throw as unhealthy. */
  healthy?(manager: ProxyManagerService): Promise<boolean>
  debug?(message: string): void
  warn?(message: string): void
}

export interface ManagerLease {
  readonly state: SharedManagerState
  release(): Promise<void>
}

async function defaultHealthy(manager: ProxyManagerService): Promise<boolean> {
  try {
    await manager.status()
    return true
  } catch {
    return false
  }
}

/**
 * Acquire a reference to the process-wide manager, creating it on first use.
 *
 * If a previously created manager is unhealthy (for example a failed reload),
 * it is disposed and recreated instead of reusing a broken bridge.
 */
export function acquireSharedManager(options: AcquireOptions): Promise<ManagerLease> {
  return serial(async () => {
    const state = await getOrCreate(options)
    state.storage.replace(options.storage)
    state.refs += 1
    options.debug?.(`proxy manager lease acquired (refs=${state.refs})`)

    let released = false
    return {
      state,
      async release() {
        if (released) return
        released = true
        await serial(() => releaseShared(state, options))
      },
    }
  })
}

async function getOrCreate(options: AcquireOptions): Promise<SharedManagerState> {
  const current = slot()
  if (current.creating) return current.creating

  const existing = current.state
  if (existing) {
    existing.storage.replace(options.storage)
    if (await (options.healthy ?? defaultHealthy)(existing.manager)) return existing

    options.warn?.("existing proxy manager is unhealthy; recreating it")
    await disposeState(existing, options)
    if (current.state === existing) delete current.state
  }

  const creating = (async () => {
    const storage = new StorageAdapter(options.storage)
    const manager = await options.create(storage)
    const state: SharedManagerState = { manager, storage, refs: 0, disposed: false }
    current.state = state
    return state
  })()

  current.creating = creating
  try {
    return await creating
  } finally {
    if (current.creating === creating) delete current.creating
  }
}

async function releaseShared(state: SharedManagerState, options: AcquireOptions): Promise<void> {
  if (state.refs > 0) state.refs -= 1
  options.debug?.(`proxy manager lease released (refs=${state.refs})`)
  if (state.refs > 0) return

  const current = slot()
  if (current.state === state) delete current.state
  await disposeState(state, options)
}

async function disposeState(state: SharedManagerState, options: AcquireOptions): Promise<void> {
  if (state.disposed) return
  state.disposed = true
  try {
    await state.manager.dispose()
  } catch (error) {
    options.warn?.(`failed to dispose proxy manager: ${error instanceof Error ? error.message : String(error)}`)
  }
}
