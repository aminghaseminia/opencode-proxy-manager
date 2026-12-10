import type { Cleanup, Context } from "@opencode/plugin/promise/plugin"
import { ProxyRpc } from "./rpc.js"
import { createCoreManager, createOfflineFromStorage } from "./server/core.js"
import { createLogger } from "./server/log.js"
import type { ProxyManagerService } from "./server/manager-contract.js"
import { parsePluginOptions } from "./server/options.js"
import { createRpcHandlers } from "./server/rpc.js"
import { acquireSharedManager, type ManagerLease } from "./server/shared.js"
import { registerProxyTools } from "./server/tools.js"
import type { StorageLike } from "./server/storage.js"

/**
 * `Plugin.define` and `Rpc.define` are identity helpers. Exporting a plain
 * object keeps the plugin from importing the SDK at runtime, which avoids
 * loading a second copy of `@opencode/plugin` (and its peer dependencies) from
 * this package's node_modules.
 */
const define = <T>(value: T): T => value

interface Disposable {
  dispose(): Promise<void>
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export default define({
  id: "proxy-manager",

  async setup(ctx: Context): Promise<Cleanup> {
    const logger = createLogger(ctx.options.debug === true)
    const debug = (message: string) => logger.debug?.(message)
    const warn = (message: string) => logger.warn?.(message)
    const options = parsePluginOptions(ctx.options, warn)
    const storage = ctx.storage as unknown as StorageLike

    // The manager is process-wide: every location gets a lease, and only the
    // last unload disposes the bridge and restores the captured environment.
    let lease: ManagerLease | undefined
    let offline: ProxyManagerService | undefined
    let manager: ProxyManagerService

    try {
      lease = await acquireSharedManager({
        storage,
        create: async (sharedStorage) => {
          const created = await createCoreManager({
            storage: sharedStorage,
            options,
            logger,
          })
          return created.manager
        },
        healthy: async (candidate) => {
          try {
            const status = await candidate.status()
            if (status.enabled && status.activeID !== null && status.bridgePort === null) {
              warn("existing proxy manager is enabled but has no bridge; recreating it")
              return false
            }
            return true
          } catch (error) {
            warn(`existing proxy manager failed its health check: ${errorText(error)}`)
            return false
          }
        },
        debug,
        warn,
      })
      manager = lease.state.manager
    } catch (error) {
      const reason = errorText(error)
      warn(`proxy manager failed to start; running in read-only mode: ${reason}`)
      offline = await createOfflineFromStorage(storage, reason, options.debug)
      manager = offline
    }

    let rpc: Disposable | undefined
    let tools: Disposable | undefined
    let cleaned = false

    const cleanup = async (): Promise<void> => {
      if (cleaned) return
      cleaned = true
      if (tools) {
        try {
          await tools.dispose()
        } catch (error) {
          warn(`failed to dispose proxy tools: ${errorText(error)}`)
        }
      }
      if (rpc) {
        try {
          await rpc.dispose()
        } catch (error) {
          warn(`failed to dispose proxy RPC: ${errorText(error)}`)
        }
      }
      if (lease) {
        await lease.release()
      } else if (offline) {
        await offline.dispose()
      }
    }

    try {
      rpc = await ctx.rpc.register(ProxyRpc, createRpcHandlers(manager))
      tools = await ctx.tool.transform((editor) => registerProxyTools(editor, manager))
    } catch (error) {
      await cleanup()
      throw error
    }

    if (options.debug) {
      try {
        const registered = await ctx.tool.list()
        debug(`registered tools: ${registered.map((tool) => tool.id).join(", ")}`)
      } catch (error) {
        debug(`could not list registered tools: ${errorText(error)}`)
      }
    }

    debug("proxy manager plugin ready")
    return cleanup
  },
})
