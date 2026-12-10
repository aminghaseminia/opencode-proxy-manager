import { describe, it } from "node:test"
import assert from "node:assert/strict"
import type { ProxyManagerService } from "../../src/server/manager-contract.js"
import { acquireSharedManager } from "../../src/server/shared.js"
import type { ProxyStatus } from "../../src/rpc.js"

const emptyStatus: ProxyStatus = {
  enabled: false,
  activeID: null,
  active: null,
  proxies: [],
  bridgePort: null,
  envApplied: false,
  noProxy: "",
  probe: "api.openai.com:443",
  lastError: null,
}

const storage = {
  async get() {
    return undefined
  },
  async set() {},
  async remove() {},
  async scan() {
    return { entries: [] }
  },
}

function stubManager(dispose: () => void): ProxyManagerService {
  const fail = async (): Promise<never> => {
    throw new Error("not implemented in stub")
  }
  return {
    status: async () => emptyStatus,
    entries: async () => [],
    add: fail,
    update: fail,
    remove: fail,
    use: fail,
    enable: fail,
    disable: fail,
    setNoProxy: fail,
    test: async () => ({ ok: false, target: "", latencyMs: null, error: null }),
    dispose: async () => dispose(),
  }
}

describe("acquireSharedManager", () => {
  it("refcounts leases and replaces an unhealthy manager", async () => {
    // Reference counting: two instances share one manager, and only the last
    // release disposes it.
    let creates = 0
    let disposes = 0
    const create = async () => {
      creates += 1
      return stubManager(() => {
        disposes += 1
      })
    }

    const first = await acquireSharedManager({ storage, create })
    const second = await acquireSharedManager({ storage, create })
    assert.equal(creates, 1)
    assert.equal(first.state, second.state)

    await first.release()
    assert.equal(disposes, 0)
    await second.release()
    assert.equal(disposes, 1)

    // A manager whose status fails is disposed and replaced on the next setup.
    let unhealthyCreates = 0
    let unhealthyDisposes = 0
    const createUnhealthy = async () => {
      unhealthyCreates += 1
      const manager = stubManager(() => {
        unhealthyDisposes += 1
      })
      manager.status = async () => {
        throw new Error("bridge is gone")
      }
      return manager
    }

    const stale = await acquireSharedManager({ storage, create: createUnhealthy })
    const fresh = await acquireSharedManager({ storage, create: createUnhealthy })
    assert.equal(unhealthyCreates, 2)
    assert.equal(unhealthyDisposes, 1)
    assert.notEqual(stale.state, fresh.state)

    await stale.release()
    await fresh.release()
    assert.equal(unhealthyDisposes, 2)
  })
})
