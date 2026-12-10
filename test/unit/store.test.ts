import { describe, expect, test } from "bun:test"
import { ProxyStore, STATE_STORAGE_KEY, type StorageAdapter } from "../../src/proxy/store.js"
import { DEFAULT_STATE, normalizeState } from "../../src/proxy/types.js"

class MemoryStorage implements StorageAdapter {
  readonly values = new Map<string, unknown>()
  readonly sets: Array<{ key: string; value: unknown }> = []
  gets = 0
  private delayMs = 0

  constructor(initial?: Record<string, unknown>, delayMs = 0) {
    this.delayMs = delayMs
    if (initial) {
      for (const [key, value] of Object.entries(initial)) this.values.set(key, value)
    }
  }

  async get(key: string): Promise<unknown> {
    this.gets += 1
    return this.values.get(key)
  }

  async set(key: string, value: unknown): Promise<void> {
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs))
    this.sets.push({ key, value: structuredClone(value) })
    this.values.set(key, structuredClone(value))
  }

  async remove(key: string): Promise<void> {
    this.values.delete(key)
  }
}

describe("ProxyStore.load", () => {
  test("persists defaults when storage is empty", async () => {
    const storage = new MemoryStorage()
    const store = await ProxyStore.load(storage)

    expect(store.state).toEqual(DEFAULT_STATE)
    expect(storage.sets).toHaveLength(1)
    expect(storage.sets[0]?.key).toBe(STATE_STORAGE_KEY)
    expect(storage.sets[0]?.value).toEqual(DEFAULT_STATE)
  })

  test("does not rewrite a canonical persisted state", async () => {
    const persisted = normalizeState({
      version: 1,
      enabled: true,
      activeId: "a",
      proxies: [{ id: "a", name: "A", url: "http://proxy.example.com:8080" }],
      noProxy: "corp.test",
      probe: "example.com:443",
    })
    const storage = new MemoryStorage({ [STATE_STORAGE_KEY]: persisted })
    const store = await ProxyStore.load(storage)

    expect(store.state).toEqual(persisted)
    expect(storage.sets).toHaveLength(0)
  })

  test("normalizes and persists invalid or partial state", async () => {
    const storage = new MemoryStorage({
      [STATE_STORAGE_KEY]: {
        version: 99,
        enabled: "yes",
        activeId: "nope",
        proxies: [{ id: "a", url: "not a proxy :::" }, { id: "b", url: "socks5://127.0.0.1" }],
        probe: "",
      },
    })
    const store = await ProxyStore.load(storage)

    expect(store.state.proxies).toEqual([
      { id: "b", name: "127.0.0.1:1080", url: "socks5://127.0.0.1" },
    ])
    expect(store.state.activeId).toBeNull()
    expect(store.state.enabled).toBe(false)
    expect(storage.sets).toHaveLength(1)
    expect(storage.sets[0]?.value).toEqual(store.state)
  })
})

describe("ProxyStore.update", () => {
  test("applies and persists a mutation", async () => {
    const storage = new MemoryStorage()
    const store = await ProxyStore.load(storage)
    const next = await store.update((draft) => {
      draft.noProxy = "corp.test"
    })

    expect(next.noProxy).toBe("corp.test")
    expect(store.state.noProxy).toBe("corp.test")
    expect(storage.values.get(STATE_STORAGE_KEY)).toMatchObject({ noProxy: "corp.test" })
  })

  test("normalizes the result of a mutation", async () => {
    const storage = new MemoryStorage()
    const store = await ProxyStore.load(storage)
    const next = await store.update((draft) => {
      draft.enabled = true
      draft.activeId = "missing"
      draft.probe = "   "
    })

    expect(next.enabled).toBe(false)
    expect(next.activeId).toBeNull()
    expect(next.probe).toBe("api.openai.com:443")
  })

  test("serializes concurrent updates without losing writes", async () => {
    const storage = new MemoryStorage(undefined, 1)
    const store = await ProxyStore.load(storage)

    await Promise.all(
      Array.from({ length: 25 }, (_, index) =>
        store.update((draft) => {
          draft.noProxy = draft.noProxy ? `${draft.noProxy},host${index}.test` : `host${index}.test`
        }),
      ),
    )

    expect(store.state.noProxy.split(",")).toHaveLength(25)
    expect(storage.values.get(STATE_STORAGE_KEY)).toMatchObject({
      noProxy: store.state.noProxy,
    })
  })

  test("keeps the queue usable after a mutator throws", async () => {
    const storage = new MemoryStorage()
    const store = await ProxyStore.load(storage)

    await expect(
      store.update(() => {
        throw new Error("boom")
      }),
    ).rejects.toThrow("boom")

    expect(store.state).toEqual(DEFAULT_STATE)
    const next = await store.update((draft) => {
      draft.noProxy = "after-error.test"
    })
    expect(next.noProxy).toBe("after-error.test")
  })

  test("does not mutate the live state when persistence fails", async () => {
    const store = await ProxyStore.load(new MemoryStorage())
    const failingStorage: StorageAdapter = {
      get: async () => structuredClone(store.state),
      set: async () => {
        throw new Error("disk full")
      },
      remove: async () => undefined,
    }
    const failingStore = await ProxyStore.load(failingStorage)
    const before = failingStore.state

    await expect(
      failingStore.update((draft) => {
        draft.noProxy = "never-persisted.test"
      }),
    ).rejects.toThrow("disk full")
    expect(failingStore.state).toEqual(before)
    expect(failingStore.state.noProxy).toBe("")
  })
})

describe("ProxyStore.replace", () => {
  test("normalizes arbitrary input before persisting", async () => {
    const storage = new MemoryStorage()
    const store = await ProxyStore.load(storage)
    const next = await store.replace({
      enabled: true,
      activeId: "x",
      proxies: [{ id: "x", url: "web://proxy.example.com", extra: true }],
      noProxy: "corp.test",
    })

    expect(next.proxies).toHaveLength(1)
    expect(next.proxies[0]?.url).toBe("http://proxy.example.com/")
    expect(next.activeId).toBe("x")
    expect(next.enabled).toBe(true)
    expect(storage.sets.at(-1)?.value).toEqual(next)
  })

  test("is serialized with updates", async () => {
    const storage = new MemoryStorage(undefined, 1)
    const store = await ProxyStore.load(storage)

    await Promise.all([
      store.update((draft) => {
        draft.noProxy = "one.test"
      }),
      store.replace({
        version: 1,
        enabled: false,
        activeId: null,
        proxies: [],
        noProxy: "two.test",
        probe: "example.com:443",
      }),
      store.update((draft) => {
        draft.probe = "third.example:443"
      }),
    ])

    expect(store.state.noProxy).toBe("two.test")
    expect(store.state.probe).toBe("third.example:443")
  })
})
