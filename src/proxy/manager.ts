import { randomUUID } from "node:crypto"
import { Bridge, probe, scrubCredentials } from "./bridge.js"
import { ProxyEnvironment } from "./env.js"
import { ProxyStore } from "./store.js"
import {
  defaultPort,
  maskURL,
  normalizeProxyInput,
  normalizeState,
  parseProxy,
  proxyKindFromURL,
  proxyURLKey,
  splitHostPort,
  type ProxyEntry,
  type ProxyKind,
  type ProxyLogger,
  type ProxyState,
} from "./types.js"

export interface ProxyView {
  readonly id: string
  readonly name: string
  readonly kind: ProxyKind
  readonly host: string
  readonly port: number
  /** Credentials are masked. */
  readonly url: string
  readonly active: boolean
}

/**
 * Structurally compatible with the RPC `ProxyStatus`. It is defined here so
 * the manager does not depend on the RPC module (and cannot create a cycle).
 */
export interface ProxyStatus {
  readonly enabled: boolean
  readonly activeID: string | null
  readonly active: ProxyView | null
  readonly proxies: readonly ProxyView[]
  readonly bridgePort: number | null
  readonly envApplied: boolean
  readonly noProxy: string
  readonly probe: string
  readonly lastError: string | null
}

export interface ProxyTestResult {
  readonly ok: boolean
  readonly target: string
  readonly latencyMs: number | null
  readonly error: string | null
}

export interface ProxyOptionEntry {
  readonly name?: string
  readonly url: string
}

/** Options accepted from the OpenCode plugin configuration. */
export interface ProxyManagerOptions {
  readonly proxies?: readonly ProxyOptionEntry[]
  readonly active?: string
  readonly enabled?: boolean
  readonly noProxy?: string
  readonly probe?: string
}

export interface ProxyManagerCreateInput {
  readonly store: ProxyStore
  readonly env: ProxyEnvironment
  readonly options?: ProxyManagerOptions
  readonly logger?: ProxyLogger
}

export interface AddProxyInput {
  readonly name?: string
  readonly url: string
  readonly use?: boolean
}

export interface AddProxyResult {
  readonly id: string
  readonly status: ProxyStatus
}

export interface UpdateProxyInput {
  readonly id: string
  readonly name?: string
  readonly url?: string
}

export interface TestProxyInput {
  readonly id?: string
  readonly target?: string
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function defaultNameForURL(url: URL): string {
  const kind = proxyKindFromURL(url)
  const port = url.port ? Number(url.port) : defaultPort(kind)
  return `${url.hostname}:${port}`
}

function normalizedEntryURL(url: URL): string {
  return url.toString()
}

function findProxyByReference(
  proxies: readonly ProxyEntry[],
  reference: string,
): ProxyEntry | undefined {
  const byID = proxies.find((entry) => entry.id === reference)
  if (byID) return byID
  const lower = reference.trim().toLowerCase()
  const byName = proxies.find((entry) => entry.name.trim().toLowerCase() === lower)
  if (byName) return byName
  let key: string | null = null
  try {
    key = proxyURLKey(reference)
  } catch {
    return undefined
  }
  return proxies.find((entry) => {
    try {
      return proxyURLKey(entry.url) === key
    } catch {
      return false
    }
  })
}

function duplicateURL(proxies: readonly ProxyEntry[], url: string, exceptID?: string): boolean {
  let key: string
  try {
    key = proxyURLKey(url)
  } catch {
    return false
  }
  return proxies.some((entry) => {
    if (exceptID !== undefined && entry.id === exceptID) return false
    try {
      return proxyURLKey(entry.url) === key
    } catch {
      return false
    }
  })
}

/**
 * Merge plugin configuration into persisted state. Existing entries and the
 * user's current selection always win; options only fill gaps.
 */
function mergeOptions(state: ProxyState, options: ProxyManagerOptions): ProxyState {
  const entries: ProxyEntry[] = [...state.proxies]
  let changed = false
  const wasEmpty = state.proxies.length === 0

  for (const candidate of options.proxies ?? []) {
    const url = normalizeProxyInput(candidate.url)
    const key = proxyURLKey(url)
    if (
      entries.some((entry) => {
        try {
          return proxyURLKey(entry.url) === key
        } catch {
          return false
        }
      })
    ) {
      continue
    }
    entries.push({
      id: randomUUID(),
      name: candidate.name?.trim() || defaultNameForURL(url),
      url: normalizedEntryURL(url),
    })
    changed = true
  }

  let activeId = state.activeId
  if (options.active) {
    const selected = findProxyByReference(entries, options.active)
    if (selected && (activeId === null || wasEmpty)) activeId = selected.id
  }

  let enabled = state.enabled
  let noProxy = state.noProxy
  let probeTarget = state.probe
  if (wasEmpty) {
    if (options.enabled !== undefined) enabled = options.enabled
    if (options.noProxy !== undefined) noProxy = options.noProxy
    if (options.probe !== undefined && options.probe.trim()) probeTarget = options.probe.trim()
  }

  if (!changed && activeId === state.activeId && enabled === state.enabled && noProxy === state.noProxy && probeTarget === state.probe) {
    return state
  }
  return normalizeState({
    ...state,
    proxies: entries,
    activeId,
    enabled,
    noProxy,
    probe: probeTarget,
  })
}

export class ProxyManager {
  private readonly store: ProxyStore
  private readonly env: ProxyEnvironment
  private readonly logger: ProxyLogger | undefined
  private bridge: Bridge | null = null
  /** Bridges draining after a switch; only dispose force-closes them. */
  private readonly retiring = new Set<Bridge>()
  private lastError: string | null = null
  private tail: Promise<unknown> = Promise.resolve()
  private disposed = false
  private disposePromise: Promise<void> | null = null

  private constructor(store: ProxyStore, env: ProxyEnvironment, logger?: ProxyLogger) {
    this.store = store
    this.env = env
    this.logger = logger
  }

  static async create(input: ProxyManagerCreateInput): Promise<ProxyManager> {
    const manager = new ProxyManager(input.store, input.env, input.logger)
    await manager.initialize(input.options ?? {})
    return manager
  }

  private async initialize(options: ProxyManagerOptions): Promise<void> {
    const initial = this.store.state
    this.env.capture()
    const merged = mergeOptions(initial, options)
    if (merged !== initial) await this.store.replace(merged)

    if (merged.enabled && merged.activeId) {
      const previous = normalizeState({ ...merged, enabled: false })
      try {
        await this.applyRoute(merged, previous)
      } catch (error) {
        this.lastError = scrubCredentials(errorText(error))
        this.logFailure("could not start the bridge at setup", error)
      }
    } else if (this.env.applied) {
      // Reusing an environment that still points at a previous bridge: go back
      // to the exact startup snapshot instead of forcing direct connections.
      this.env.restore()
    }
  }

  get status(): ProxyStatus {
    const state = this.store.state
    try {
      const proxies = state.proxies.map((entry) => this.toView(entry, state.activeId))
      const active = proxies.find((view) => view.active) ?? null
      return {
        enabled: state.enabled,
        activeID: state.activeId,
        active,
        proxies,
        bridgePort: this.bridge?.port ?? null,
        envApplied: this.env.applied,
        noProxy: state.noProxy,
        probe: state.probe,
        lastError: this.lastError,
      }
    } catch (error) {
      // Status is a read-only view and must never break the TUI or tools.
      this.logFailure("could not compute proxy status", error)
      return {
        enabled: false,
        activeID: null,
        active: null,
        proxies: [],
        bridgePort: this.bridge?.port ?? null,
        envApplied: this.env.applied,
        noProxy: "",
        probe: state.probe,
        lastError: this.lastError ?? scrubCredentials(errorText(error)),
      }
    }
  }

  add(input: AddProxyInput): Promise<AddProxyResult> {
    return this.mutate(async () => {
      const url = normalizeProxyInput(input.url)
      if (duplicateURL(this.store.state.proxies, url.toString())) {
        throw new Error(`Proxy already exists: ${maskURL(url.toString())}`)
      }
      const entry: ProxyEntry = {
        id: randomUUID(),
        name: input.name?.trim() || defaultNameForURL(url),
        url: normalizedEntryURL(url),
      }
      const state = this.store.state
      const next = normalizeState({
        ...state,
        proxies: [...state.proxies, entry],
      })
      await this.store.replace(next)

      if (input.use) {
        const activeState = normalizeState({
          ...this.store.state,
          activeId: entry.id,
          enabled: true,
        })
        await this.applyRoute(activeState, this.store.state)
      }
      return { id: entry.id, status: this.status }
    })
  }

  update(input: UpdateProxyInput): Promise<ProxyStatus> {
    return this.mutate(async () => {
      const state = this.store.state
      const index = state.proxies.findIndex((entry) => entry.id === input.id)
      const current = state.proxies[index]
      if (!current) throw new Error(`Unknown proxy: ${input.id}`)

      const url = input.url !== undefined ? normalizeProxyInput(input.url) : normalizeProxyInput(current.url)
      if (duplicateURL(state.proxies, url.toString(), current.id)) {
        throw new Error(`Proxy already exists: ${maskURL(url.toString())}`)
      }
      const entry: ProxyEntry = {
        id: current.id,
        name: input.name !== undefined
          ? input.name.trim() || defaultNameForURL(url)
          : current.name,
        url: normalizedEntryURL(url),
      }
      const proxies = state.proxies.map((candidate, candidateIndex) =>
        candidateIndex === index ? entry : candidate,
      )
      const next = normalizeState({ ...state, proxies })
      const urlChanged = proxyURLKey(url) !== proxyURLKey(current.url)

      if (state.enabled && state.activeId === current.id && urlChanged) {
        await this.applyRoute(next, state)
      } else {
        await this.store.replace(next)
      }
      return this.status
    })
  }

  remove(id: string): Promise<ProxyStatus> {
    return this.mutate(async () => {
      let state = this.store.state
      const entry = state.proxies.find((candidate) => candidate.id === id)
      if (!entry) throw new Error(`Unknown proxy: ${id}`)

      if (state.activeId === entry.id) {
        if (state.enabled) {
          const disabled = normalizeState({ ...state, enabled: false })
          await this.applyRoute(disabled, state)
        }
        state = this.store.state
        const next = normalizeState({
          ...state,
          activeId: null,
          proxies: state.proxies.filter((candidate) => candidate.id !== entry.id),
        })
        await this.store.replace(next)
      } else {
        const next = normalizeState({
          ...state,
          proxies: state.proxies.filter((candidate) => candidate.id !== entry.id),
        })
        await this.store.replace(next)
      }
      return this.status
    })
  }

  use(id: string): Promise<ProxyStatus> {
    return this.mutate(async () => {
      const state = this.store.state
      const entry = state.proxies.find((candidate) => candidate.id === id)
      if (!entry) throw new Error(`Unknown proxy: ${id}`)
      const next = normalizeState({ ...state, activeId: entry.id, enabled: true })
      await this.applyRoute(next, state)
      return this.status
    })
  }

  enable(id?: string): Promise<ProxyStatus> {
    return this.mutate(async () => {
      const state = this.store.state
      const selectedID = id ?? state.activeId ?? state.proxies[0]?.id
      if (!selectedID) throw new Error("No proxies configured")
      const entry = state.proxies.find((candidate) => candidate.id === selectedID)
      if (!entry) throw new Error(`Unknown proxy: ${selectedID}`)
      const next = normalizeState({ ...state, activeId: entry.id, enabled: true })
      await this.applyRoute(next, state)
      return this.status
    })
  }

  disable(): Promise<ProxyStatus> {
    return this.mutate(async () => {
      const state = this.store.state
      const next = normalizeState({ ...state, enabled: false })
      await this.applyRoute(next, state)
      return this.status
    })
  }

  setNoProxy(value: string): Promise<ProxyStatus> {
    return this.mutate(async () => {
      const state = this.store.state
      const next = normalizeState({ ...state, noProxy: value.trim() })
      if (next.enabled && next.activeId) {
        if (this.bridge) {
          await this.store.replace(next)
          this.env.apply(this.bridge.url, next.noProxy)
        } else {
          await this.applyRoute(next, state)
        }
      } else {
        await this.store.replace(next)
      }
      return this.status
    })
  }

  async test(input: TestProxyInput = {}): Promise<ProxyTestResult> {
    const state = this.store.state
    const targetValue = (input.target ?? state.probe).trim()
    try {
      let entry: ProxyEntry | undefined
      if (input.id !== undefined) {
        entry = state.proxies.find((candidate) => candidate.id === input.id)
        if (!entry) throw new Error(`Unknown proxy: ${input.id}`)
      } else {
        entry = state.activeId
          ? state.proxies.find((candidate) => candidate.id === state.activeId)
          : undefined
        if (!entry) throw new Error("No active proxy. Select a proxy first.")
      }
      const target = splitHostPort(targetValue)
      const parsed = parseProxy(entry)
      const latencyMs = await probe(parsed, target.host, target.port)
      return { ok: true, target: targetValue, latencyMs, error: null }
    } catch (error) {
      return {
        ok: false,
        target: targetValue,
        latencyMs: null,
        error: scrubCredentials(errorText(error)),
      }
    }
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise
    this.disposed = true
    const run = this.tail.then(async () => {
      const bridges = new Set<Bridge>(this.retiring)
      if (this.bridge) bridges.add(this.bridge)
      this.bridge = null
      this.retiring.clear()
      // Restore before closing so any request during teardown uses the startup
      // route, never a bridge that is shutting down.
      this.env.restore()
      // Immediate close also escalates bridges still inside their grace period.
      await Promise.all(
        [...bridges].map(async (bridge) => {
          try {
            await bridge.close()
          } catch (error) {
            this.logFailure("could not close the bridge", error)
          }
        }),
      )
    })
    this.tail = run.then(
      () => undefined,
      () => undefined,
    )
    this.disposePromise = run
    return run
  }

  private async applyRoute(next: ProxyState, previous: ProxyState): Promise<void> {
    if (next.enabled && next.activeId) {
      const entry = next.proxies.find((candidate) => candidate.id === next.activeId)
      if (!entry) throw new Error("The active proxy no longer exists")
      const parsed = parseProxy(entry)
      let nextBridge: Bridge | null = null
      try {
        nextBridge = await Bridge.start(parsed, { logger: this.logger })
        this.env.apply(nextBridge.url, next.noProxy)
        await this.store.replace(next)
      } catch (error) {
        // Point traffic at the old route before the failed bridge disappears.
        this.rollbackEnvironment(previous)
        if (nextBridge) {
          try {
            await nextBridge.close()
          } catch (closeError) {
            this.logFailure("could not close a failed bridge", closeError)
          }
        }
        throw error
      }

      const previousBridge = this.bridge
      this.bridge = nextBridge
      // In-flight model streams keep using the old bridge and its upstream.
      if (previousBridge) this.retireBridge(previousBridge)
      return
    }

    await this.store.replace(next)
    const previousBridge = this.bridge
    this.bridge = null
    // Restore first: a request arriving during the drain must never be sent
    // to a bridge that is about to disappear.
    this.env.restore()
    if (previousBridge) this.retireBridge(previousBridge)
  }

  private retireBridge(bridge: Bridge): void {
    this.retiring.add(bridge)
    void bridge
      .close({ graceful: true })
      .catch((error: unknown) => {
        this.logFailure("could not drain the previous bridge", error)
      })
      .finally(() => {
        this.retiring.delete(bridge)
      })
  }

  private rollbackEnvironment(previous: ProxyState): void {
    try {
      if (previous.enabled && previous.activeId && this.bridge) {
        this.env.apply(this.bridge.url, previous.noProxy)
      } else {
        this.env.restore()
      }
    } catch (error) {
      this.logFailure("could not roll back the proxy environment", error)
    }
  }

  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    if (this.disposed) return Promise.reject(new Error("Proxy manager is disposed"))
    const run = this.tail.then(async () => {
      try {
        const result = await operation()
        this.lastError = null
        return result
      } catch (error) {
        this.lastError = scrubCredentials(errorText(error))
        throw error
      }
    })
    this.tail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private toView(entry: ProxyEntry, activeID: string | null): ProxyView {
    try {
      const parsed = parseProxy(entry)
      return {
        id: entry.id,
        name: parsed.name,
        kind: parsed.kind,
        host: parsed.host,
        port: parsed.port,
        url: maskURL(entry.url),
        active: entry.id === activeID,
      }
    } catch {
      return {
        id: entry.id,
        name: entry.name,
        kind: "http",
        host: "",
        port: 0,
        url: maskURL(entry.url),
        active: entry.id === activeID,
      }
    }
  }

  private logFailure(message: string, error: unknown): void {
    try {
      this.logger?.warn?.(`${message}: ${scrubCredentials(errorText(error))}`)
    } catch {
      // Logging must never change manager behavior.
    }
  }
}
