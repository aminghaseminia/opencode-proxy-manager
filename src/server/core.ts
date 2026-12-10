import { DEFAULT_STATE } from "../proxy/types.js"
import { createLogger, type ServerLogger } from "./log.js"
import type { ProxyManagerService, StoreLike } from "./manager-contract.js"
import { adaptManager } from "./manager.js"
import { createOfflineManager } from "./offline.js"
import type { StorageLike } from "./storage.js"

export interface CoreManagerOptions {
  proxies?: ReadonlyArray<{ name?: string; url: string }>
  active?: string
  enabled?: boolean
  noProxy?: string
  probe?: string
  debug?: boolean
}

export interface CreateCoreManagerInput {
  storage: StorageLike
  options: CoreManagerOptions
  logger: ServerLogger
}

export interface CreateCoreManagerResult {
  manager: ProxyManagerService
  store: StoreLike
}

interface StoreConstructor {
  load(storage: StorageLike): Promise<StoreLike>
}

interface EnvironmentConstructor {
  new (): unknown
}

interface ManagerConstructor {
  create(input: {
    store: StoreLike
    env: unknown
    options: CoreManagerOptions
    logger: ServerLogger
  }): Promise<unknown> | unknown
}

type ModuleExports = Record<string, unknown>

/**
 * Load core modules through the plugin source loader. Keeping these imports
 * behind relative specifiers lets the server layer exist before the core files
 * land, and the loader still watches and reloads the real modules.
 */
async function loadModule(specifier: string): Promise<ModuleExports> {
  return (await import(specifier)) as ModuleExports
}

function named<T>(module: ModuleExports, names: readonly string[]): T {
  for (const name of names) {
    const value = module[name]
    if (value !== undefined) return value as T
  }
  throw new Error(`Core module does not export ${names.join(" or ")}`)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Create the real store/environment/manager stack. `ProxyManager.create` is
 * expected to start the bridge and apply the environment for the current state
 * (including the plugin options merged on first load).
 */
export async function createCoreManager(input: CreateCoreManagerInput): Promise<CreateCoreManagerResult> {
  const storeModule = await loadModule("../proxy/store.js")
  const environmentModule = await loadModule("../proxy/env.js")
  const managerModule = await loadModule("../proxy/manager.js")

  const Store = named<StoreConstructor>(storeModule, ["ProxyStore", "default"])
  const Environment = named<EnvironmentConstructor>(environmentModule, ["ProxyEnvironment", "default"])
  const Manager = named<ManagerConstructor>(managerModule, ["ProxyManager", "default"])

  const store = await Store.load(input.storage)
  const env = new Environment()
  const raw = await Manager.create({
    store,
    env,
    options: input.options,
    logger: input.logger,
  })
  return { manager: adaptManager(raw, store), store }
}

/**
 * Build a read-only manager for reporting a startup failure. Storage may itself
 * be unavailable, in which case an empty default state still lets the list and
 * status tools explain what happened.
 */
export async function createOfflineFromStorage(
  storage: StorageLike,
  reason: string,
  debug: boolean,
): Promise<ProxyManagerService> {
  const logger = createLogger(debug)
  try {
    const storeModule = await loadModule("../proxy/store.js")
    const Store = named<StoreConstructor>(storeModule, ["ProxyStore", "default"])
    const store = await Store.load(storage)
    return createOfflineManager(store, reason)
  } catch (error) {
    logger.warn?.(`could not load persisted proxy state: ${errorText(error)}`)
    return createOfflineManager({ state: DEFAULT_STATE }, reason)
  }
}
