import type { RpcHandlers } from "@opencode/plugin/promise/rpc"
import type { ProxyRpcDefinition } from "../rpc.js"
import type { ProxyManagerService } from "./manager-contract.js"
import {
  addProxy,
  disableProxy,
  enableProxy,
  proxyStatus,
  removeProxy,
  setNoProxyValue,
  testProxy,
  updateProxy,
  useProxy,
} from "./operations.js"

/**
 * RPC handlers run inside the server. Expected user errors are thrown as plain
 * Errors so the client gets a concise message; the contract defines no custom
 * error schemas.
 */
export function createRpcHandlers(manager: ProxyManagerService): RpcHandlers<ProxyRpcDefinition> {
  return {
    status: async () => ({ status: await proxyStatus(manager) }),
    add: async (input) => addProxy(manager, input),
    update: async (input) => ({ status: (await updateProxy(manager, input)).status }),
    remove: async (input) => ({ status: (await removeProxy(manager, input)).status }),
    use: async (input) => ({ status: (await useProxy(manager, input)).status }),
    enable: async (input) => ({ status: (await enableProxy(manager, input)).status }),
    disable: async () => ({ status: await disableProxy(manager) }),
    setNoProxy: async (input) => ({ status: await setNoProxyValue(manager, input) }),
    test: async (input) => (await testProxy(manager, input)).result,
  }
}
