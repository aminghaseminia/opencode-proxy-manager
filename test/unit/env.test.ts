import { describe, expect, test } from "bun:test"
import { ProxyEnvironment } from "../../src/proxy/env.js"

function makeEnv(values: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return { ...values }
}

describe("ProxyEnvironment", () => {
  test("applies all upper and lower case proxy variables", () => {
    const vars = makeEnv()
    const env = new ProxyEnvironment(vars)
    env.apply("http://127.0.0.1:4567", "")

    expect(vars.HTTP_PROXY).toBe("http://127.0.0.1:4567")
    expect(vars.http_proxy).toBe("http://127.0.0.1:4567")
    expect(vars.HTTPS_PROXY).toBe("http://127.0.0.1:4567")
    expect(vars.https_proxy).toBe("http://127.0.0.1:4567")
    expect(vars.ALL_PROXY).toBe("http://127.0.0.1:4567")
    expect(vars.all_proxy).toBe("http://127.0.0.1:4567")
    expect(env.applied).toBe(true)
  })

  test("merges no_proxy with captured values and loopback defaults", () => {
    const vars = makeEnv({
      NO_PROXY: "corp.test,vendor.test",
      no_proxy: "legacy.test",
    })
    const env = new ProxyEnvironment(vars)
    env.apply("http://127.0.0.1:4567", "extra.test")

    expect(vars.NO_PROXY).toBe(
      "corp.test,vendor.test,legacy.test,extra.test,127.0.0.1,localhost,::1,[::1]",
    )
    expect(vars.no_proxy).toBe(vars.NO_PROXY)
  })

  test("always includes loopback entries even with a blank no-proxy list", () => {
    const vars = makeEnv()
    const env = new ProxyEnvironment(vars)
    env.apply("http://127.0.0.1:4567", "")

    expect(vars.NO_PROXY).toBe("127.0.0.1,localhost,::1,[::1]")
  })

  test("deduplicates no-proxy entries case-insensitively", () => {
    const vars = makeEnv({ NO_PROXY: "EXAMPLE.com,localhost" })
    const env = new ProxyEnvironment(vars)
    env.apply("http://127.0.0.1:4567", " example.com , 127.0.0.1 ")

    const entries = (vars.NO_PROXY ?? "").split(",")
    expect(entries).toEqual(["EXAMPLE.com", "localhost", "127.0.0.1", "::1", "[::1]"])
  })

  test("clear removes proxy variables but restores the captured no-proxy list", () => {
    const vars = makeEnv({
      HTTP_PROXY: "http://startup.example.com:8080",
      HTTPS_PROXY: "http://startup.example.com:8080",
      NO_PROXY: "corp.test",
      no_proxy: "legacy.test",
      UNRELATED: "keep-me",
    })
    const env = new ProxyEnvironment(vars)
    env.apply("http://127.0.0.1:4567", "extra.test")
    env.clear()

    expect(env.applied).toBe(false)
    expect(vars.HTTP_PROXY).toBeUndefined()
    expect(vars.http_proxy).toBeUndefined()
    expect(vars.HTTPS_PROXY).toBeUndefined()
    expect(vars.https_proxy).toBeUndefined()
    expect(vars.ALL_PROXY).toBeUndefined()
    expect(vars.all_proxy).toBeUndefined()
    expect(vars.NO_PROXY).toBe("corp.test")
    expect(vars.no_proxy).toBe("legacy.test")
    expect(vars.UNRELATED).toBe("keep-me")
  })

  test("restore puts back the exact startup snapshot", () => {
    const vars = makeEnv({
      HTTPS_PROXY: "http://startup.example.com:8080",
      NO_PROXY: "corp.test",
      no_proxy: "",
    })
    const env = new ProxyEnvironment(vars)
    env.capture()
    env.apply("http://127.0.0.1:4567", "extra.test")
    env.restore()

    expect(env.applied).toBe(false)
    expect(vars.HTTP_PROXY).toBeUndefined()
    expect(vars.HTTPS_PROXY).toBe("http://startup.example.com:8080")
    expect(vars.ALL_PROXY).toBeUndefined()
    expect(vars.NO_PROXY).toBe("corp.test")
    expect(vars.no_proxy).toBe("")
  })

  test("capture happens only once", () => {
    const vars = makeEnv({ NO_PROXY: "original.test" })
    const env = new ProxyEnvironment(vars)
    env.capture()
    vars.NO_PROXY = "changed-after-capture.test"
    env.apply("http://127.0.0.1:4567", "")
    env.restore()

    expect(vars.NO_PROXY).toBe("original.test")
  })

  test("clear is a no-op before apply", () => {
    const vars = makeEnv({
      HTTP_PROXY: "http://startup.example.com:8080",
      NO_PROXY: "corp.test",
    })
    const env = new ProxyEnvironment(vars)
    env.clear()
    expect(vars.HTTP_PROXY).toBe("http://startup.example.com:8080")
    expect(vars.NO_PROXY).toBe("corp.test")
  })

  test("snapshot reports the current managed values", () => {
    const vars = makeEnv({ NO_PROXY: "corp.test" })
    const env = new ProxyEnvironment(vars)
    env.apply("http://127.0.0.1:4567", "extra.test")

    const snapshot = env.snapshot()
    expect(snapshot.HTTP_PROXY).toBe("http://127.0.0.1:4567")
    expect(snapshot.https_proxy).toBe("http://127.0.0.1:4567")
    expect(snapshot.NO_PROXY).toContain("corp.test")
    expect(snapshot.NO_PROXY).toContain("extra.test")

    env.clear()
    expect(env.snapshot().HTTP_PROXY).toBeUndefined()
    expect(env.snapshot().NO_PROXY).toBe("corp.test")
  })
})
