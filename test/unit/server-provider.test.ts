import { describe, it } from "node:test"
import assert from "node:assert/strict"
import type { ProviderEditor } from "@opencode/plugin/promise/provider"
import { forceHttpTransport } from "../../src/server/provider.js"

describe("forceHttpTransport", () => {
  it("gives every provider an HTTP transport setting", () => {
    type TestProvider = { id: string; settings?: Record<string, unknown> }
    const records: Array<{ provider: TestProvider }> = [
      { provider: { id: "with-settings", settings: { timeout: 1000 } } },
      { provider: { id: "without-settings" } },
    ]
    const updated: string[] = []
    const editor = {
      list: () => records,
      update(id: string, update: (provider: (typeof records)[number]["provider"]) => void) {
        const record = records.find((candidate) => candidate.provider.id === id)
        if (!record) return
        update(record.provider)
        updated.push(id)
      },
    } as unknown as ProviderEditor

    forceHttpTransport(editor)

    assert.deepEqual(updated, ["with-settings", "without-settings"])
    assert.equal(records[0]!.provider.settings?.transport, "http")
    assert.deepEqual(records[1]!.provider.settings, { transport: "http" })
  })
})
