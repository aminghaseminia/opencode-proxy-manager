import { describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"

import type { ProxyStatus, ProxyTestResult } from "../../src/rpc.js"
import { createProxyActions } from "../../src/tui.js"

function makeStatus(overrides: Partial<ProxyStatus> = {}): ProxyStatus {
  return {
    enabled: true,
    activeID: "p1",
    active: {
      id: "p1",
      name: "office",
      kind: "http",
      host: "proxy.example.com",
      port: 3128,
      url: "http://proxy.example.com:3128",
      active: true,
    },
    proxies: [],
    bridgePort: 41000,
    envApplied: true,
    noProxy: "",
    probe: "api.openai.com:443",
    lastError: null,
    ...overrides,
  }
}

function makeContext(rpc: Record<string, (input: unknown) => Promise<unknown>>) {
  const toasts: Array<Record<string, unknown>> = []
  const context = {
    client: { rpc: () => rpc },
    ui: { toast: { show: (options: Record<string, unknown>) => toasts.push(options) } },
  } as unknown as Context
  return { context, toasts }
}

describe("createProxyActions", () => {
  test("unwraps the status envelope", async () => {
    const status = makeStatus()
    const { context } = makeContext({
      status: async () => ({ status }),
    })

    expect(await createProxyActions(context).status()).toBe(status)
  })

  test("unwraps status envelopes from use/remove/disable/setNoProxy", async () => {
    const status = makeStatus()
    const { context } = makeContext({
      use: async () => ({ status }),
      remove: async () => ({ status }),
      disable: async () => ({ status }),
      setNoProxy: async () => ({ status }),
    })
    const actions = createProxyActions(context)

    expect(await actions.use({ id: "p1" })).toBe(status)
    expect(await actions.remove({ id: "p1" })).toBe(status)
    expect(await actions.disable()).toBe(status)
    expect(await actions.setNoProxy({ value: "localhost" })).toBe(status)
  })

  test("passes add and test results through unchanged", async () => {
    const status = makeStatus()
    const added = { id: "p1", status }
    const tested: ProxyTestResult = {
      ok: true,
      target: "api.openai.com:443",
      latencyMs: 25,
      error: null,
    }
    const { context } = makeContext({
      add: async () => added,
      test: async () => tested,
    })
    const actions = createProxyActions(context)

    expect(await actions.add({ name: "office", url: "http://proxy.example.com:3128" })).toBe(added)
    expect(await actions.test({ id: "p1" })).toBe(tested)
  })

  test("returns undefined and shows a toast when an RPC call fails", async () => {
    const { context, toasts } = makeContext({
      status: async () => {
        throw new Error("RPC unavailable")
      },
    })

    expect(await createProxyActions(context).status()).toBeUndefined()
    expect(toasts).toHaveLength(1)
    expect(toasts[0]?.variant).toBe("error")
    expect(String(toasts[0]?.message)).toContain("RPC unavailable")
  })
})
