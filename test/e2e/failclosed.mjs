#!/usr/bin/env node
/**
 * Strict fail-closed verification against a real `opencode serve` (v2.2.0).
 *
 * Contract under test: while the proxy-manager plugin is enabled with an
 * active proxy, LLM traffic must go through the bridge proxy or FAIL. It must
 * never fall back to a direct connection. A direct leak (the mock provider
 * receiving a request while the proxy is supposed to be unavailable) marks the
 * run FAIL.
 *
 * Scenarios:
 *   1. A working proxy is enabled; it dies mid-session. The next run must fail
 *      and the mock provider must receive zero new requests.
 *   2. "Enabled with no active proxy" is not a reachable state through the RPC
 *      surface: `normalizeState` in src/proxy/types.ts forces
 *      `enabled = input.enabled === true && activeId !== null`, and removing
 *      the active proxy auto-disables. This scenario crafts the impossible
 *      state directly in the KV database and documents what the real server
 *      does with it (normalized to disabled, traffic goes direct by design).
 *   3. An unreachable proxy URL is added with `use: true` (so it becomes the
 *      active proxy and the bridge starts without probing upstream). Runs must
 *      fail; the mock provider must see no traffic; the error must point at
 *      the bridge, not a generic model error.
 *   4. The stderr/stdout of the failed `opencode run` from scenarios 1 and 3
 *      is captured and checked for proxy-attributable error text.
 *
 * Run with: npm run test:e2e:failclosed
 */
import { spawn, execFileSync } from "node:child_process"
import { once } from "node:events"
import { createServer, request as httpRequest } from "node:http"
import net from "node:net"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const PLUGIN_PATH = path.resolve(process.env.E2E_PLUGIN_PATH ?? REPO_ROOT)
const OPENCODE_BIN = process.env.OPENCODE_BIN ?? "/opt/homebrew/bin/opencode"
const PASSWORD = "testpass"
const AUTH = "Basic " + Buffer.from(`opencode:${PASSWORD}`).toString("base64")
const RUN_TIMEOUT_MS = 90_000
const SERVER_START_TIMEOUT_MS = 45_000
const KEEP = process.env.E2E_KEEP === "1"

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const ACTIVE_CHILDREN = new Set()
let interrupted = false

function killGroup(child, signal = "SIGTERM") {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  try {
    if (child.pid) process.kill(-child.pid, signal)
  } catch {
    try {
      child.kill(signal)
    } catch {
      // already gone
    }
  }
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    if (interrupted) return
    interrupted = true
    for (const child of [...ACTIVE_CHILDREN]) killGroup(child, "SIGKILL")
    process.exit(signal === "SIGINT" ? 130 : 143)
  })
}

function stripAnsi(text) {
  return text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, "")
}

const results = []
function record(scenario, name, pass, detail) {
  results.push({ scenario, name, pass, detail })
  console.log(`${pass ? "PASS" : "FAIL"}  [${scenario}] ${name}${detail ? ` — ${detail}` : ""}`)
}

async function freePort() {
  const server = net.createServer()
  server.unref()
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  const port = typeof address === "object" && address ? address.port : 0
  await new Promise((resolve) => server.close(resolve))
  return port
}

/**
 * Minimal OpenAI-compatible mock provider that counts requests. Served on
 * localtest.me so it is NOT covered by the loopback NO_PROXY list and must be
 * reached through the bridge when the plugin is enabled.
 */
function MockProvider() {
  const requests = []
  let server = null
  return {
    requests,
    count: () => requests.length,
    async listen(port) {
      server = createServer((req, res) => {
        let body = ""
        req.on("data", (chunk) => (body += chunk))
        req.on("end", () => {
          const url = (req.url ?? "/").split("?")[0]
          requests.push({ time: Date.now(), method: req.method, url })
          let payload = {}
          try {
            payload = body ? JSON.parse(body) : {}
          } catch {}
          if (req.method === "GET" && url === "/v1/models") {
            res.writeHead(200, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                object: "list",
                data: [{ id: "mock-model", object: "model", created: 1, owned_by: "mock" }],
              }),
            )
            return
          }
          if (payload.stream === true) {
            res.writeHead(200, {
              "content-type": "text/event-stream",
              "cache-control": "no-cache",
              connection: "keep-alive",
            })
            const base = {
              id: "chatcmpl-mock",
              object: "chat.completion.chunk",
              created: 1,
              model: "mock-model",
            }
            res.write(
              `data: ${JSON.stringify({
                ...base,
                choices: [{ index: 0, delta: { role: "assistant", content: "pong" }, finish_reason: null }],
              })}\n\n`,
            )
            res.write(
              `data: ${JSON.stringify({
                ...base,
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              })}\n\n`,
            )
            res.end()
            return
          }
          res.writeHead(200, { "content-type": "application/json" })
          res.end(
            JSON.stringify({
              id: "chatcmpl-mock",
              object: "chat.completion",
              created: Math.floor(Date.now() / 1000),
              model: "mock-model",
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: "mock reply" },
                  finish_reason: "stop",
                },
              ],
            }),
          )
        })
      })
      server.listen(port, "127.0.0.1")
      await once(server, "listening")
      return server.address().port
    },
    close: () =>
      new Promise((resolve) => {
        if (!server) return resolve()
        server.closeAllConnections?.()
        server.close(resolve)
      }),
  }
}

/**
 * A logging HTTP forward proxy. Handles absolute-form requests (plain HTTP
 * providers) and CONNECT tunnels (HTTPS providers), counting both so the
 * scenarios can assert traffic really went through the proxy. Killable via
 * close().
 */
function LoggingProxy(log) {
  const sockets = new Set()
  const track = (socket) => {
    sockets.add(socket)
    socket.once("close", () => sockets.delete(socket))
    return socket
  }
  const server = createServer((request, response) => {
    track(request.socket)
    const raw = request.url ?? ""
    let target
    try {
      target = /^https?:\/\//i.test(raw)
        ? new URL(raw)
        : new URL(`http://${request.headers.host ?? "unknown"}${raw.startsWith("/") ? raw : `/${raw}`}`)
    } catch {
      response.writeHead(400, { "content-type": "text/plain" })
      response.end("Bad Request")
      return
    }
    if (target.protocol !== "http:") {
      response.writeHead(400, { "content-type": "text/plain" })
      response.end("Plain HTTP forwarding only supports http:// targets")
      return
    }
    log.push(`HTTP ${request.method} ${target.toString()}`)
    const headers = { ...request.headers }
    for (const key of [
      "proxy-authorization",
      "proxy-connection",
      "connection",
      "keep-alive",
      "te",
      "trailer",
      "transfer-encoding",
      "upgrade",
    ]) {
      delete headers[key]
    }
    headers.host = target.host
    const upstream = httpRequest(
      {
        host: target.hostname,
        family: 4,
        port: target.port ? Number(target.port) : 80,
        method: request.method,
        path: `${target.pathname}${target.search}`,
        headers,
      },
      (incoming) => {
        response.writeHead(incoming.statusCode ?? 502, incoming.headers)
        incoming.pipe(response)
      },
    )
    upstream.on("error", () => {
      if (!response.headersSent) {
        response.writeHead(502, { "content-type": "text/plain" })
        response.end("Bad Gateway")
      } else {
        response.destroy()
      }
    })
    request.pipe(upstream)
  })
  server.on("connect", (request, client, head) => {
    track(client)
    client.pause()
    const line = `CONNECT ${request.url ?? ""}`
    log.push(line)
    const match = /^CONNECT ([^:]+):(\d+)/.exec(request.url ?? "")
    if (!match) {
      client.end("HTTP/1.1 400 Bad Request\r\n\r\n")
      return
    }
    const target = track(net.connect(Number(match[2]), match[1], () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n")
      if (head.length > 0) target.write(head)
      client.pipe(target)
      target.pipe(client)
    }))
    client.resume()
    target.on("error", () => client.destroy())
    client.on("error", () => target.destroy())
  })
  return {
    async listen() {
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
      return server.address().port
    },
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve())
        for (const socket of sockets) socket.destroy()
        sockets.clear()
      }),
  }
}

/** Isolated harness: own XDG dirs so the user's real opencode data is untouched. */
class Harness {
  constructor(base) {
    this.base = base
    this.workDir = path.join(base, "work")
    this.home = path.join(base, "home")
    this.configHome = path.join(base, "config")
    this.dataHome = path.join(base, "data")
    this.cacheHome = path.join(base, "cache")
    this.stateHome = path.join(base, "state")
    this.tmp = path.join(base, "tmp")
    this.server = null
    this.serverLog = ""
    this.serverExit = null
    this.serverUrl = ""
    this.port = 0
    this.children = new Set()
  }

  get env() {
    return {
      HOME: this.home,
      PATH: `${path.dirname(OPENCODE_BIN)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
      TMPDIR: this.tmp,
      XDG_CONFIG_HOME: this.configHome,
      XDG_DATA_HOME: this.dataHome,
      XDG_CACHE_HOME: this.cacheHome,
      XDG_STATE_HOME: this.stateHome,
      OPENCODE_PASSWORD: PASSWORD,
      NO_COLOR: "1",
      CI: "1",
    }
  }

  /** The SQLite file holding the plugin KV store (server database default path). */
  get databasePath() {
    return path.join(this.dataHome, "opencode", "opencode.db")
  }

  async setup() {
    for (const dir of [
      this.workDir,
      this.home,
      path.join(this.configHome, "opencode"),
      this.dataHome,
      this.cacheHome,
      this.stateHome,
      this.tmp,
    ]) {
      await fs.promises.mkdir(dir, { recursive: true })
    }
  }

  writeConfig(mockPort) {
    const config = {
      $schema: "https://opencode.ai/config.json",
      plugins: [PLUGIN_PATH],
      providers: {
        mock: {
          name: "Mock OpenAI",
          package: "@opencode/ai/providers/openai-compatible",
          settings: {
            baseURL: `http://localtest.me:${mockPort}/v1`,
            apiKey: "sk-mock-dummy",
          },
          models: {
            test: {
              modelID: "mock-model",
              name: "Mock Test",
              capabilities: { tools: true, input: ["text"], output: ["text"] },
              limit: { context: 8192, output: 1024 },
            },
          },
        },
      },
    }
    fs.writeFileSync(
      path.join(this.configHome, "opencode", "opencode.json"),
      JSON.stringify(config, null, 2) + "\n",
    )
  }

  spawnTracked(command, args, options = {}) {
    const child = spawn(command, args, {
      cwd: options.cwd ?? this.workDir,
      env: options.env ?? this.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    })
    this.children.add(child)
    ACTIVE_CHILDREN.add(child)
    child.once("exit", () => {
      this.children.delete(child)
      ACTIVE_CHILDREN.delete(child)
    })
    return child
  }

  async startServer() {
    this.port = await freePort()
    this.serverUrl = `http://127.0.0.1:${this.port}`
    this.serverLog = ""
    this.serverExit = null
    const child = this.spawnTracked(OPENCODE_BIN, [
      "serve",
      "--hostname",
      "127.0.0.1",
      "--port",
      String(this.port),
    ])
    this.server = child
    child.stdout.on("data", (chunk) => {
      this.serverLog = (this.serverLog + chunk.toString()).slice(-200_000)
    })
    child.stderr.on("data", (chunk) => {
      this.serverLog = (this.serverLog + chunk.toString()).slice(-200_000)
    })
    child.once("exit", (code, signal) => {
      this.serverExit = { code, signal }
    })
    await this.waitForServer()
  }

  async waitForServer() {
    const deadline = Date.now() + SERVER_START_TIMEOUT_MS
    let lastError = null
    while (Date.now() < deadline) {
      if (this.serverExit) {
        throw new Error(
          `opencode serve exited before becoming ready (${JSON.stringify(this.serverExit)})\n${this.serverLog.slice(-3000)}`,
        )
      }
      try {
        const response = await fetch(`${this.serverUrl}/api/info`, {
          headers: { authorization: AUTH },
          signal: AbortSignal.timeout(2000),
        })
        if (response.ok) return
        lastError = `HTTP ${response.status}`
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
      }
      await sleep(100)
    }
    throw new Error(`opencode serve did not become ready: ${lastError}\n${this.serverLog.slice(-3000)}`)
  }

  async stopServer() {
    const child = this.server
    if (!child) return
    if (child.exitCode === null && child.signalCode === null) {
      killGroup(child, "SIGTERM")
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
        await sleep(100)
      }
      if (child.exitCode === null && child.signalCode === null) killGroup(child, "SIGKILL")
    }
    this.server = null
  }

  async rpc(method, input = {}) {
    const url = new URL(`/api/rpc/proxy-manager/${method}`, this.serverUrl)
    url.searchParams.set("location[directory]", this.workDir)
    const response = await fetch(url, {
      method: "POST",
      headers: { authorization: AUTH, "content-type": "application/json" },
      body: JSON.stringify({ input }),
      signal: AbortSignal.timeout(30_000),
    })
    const text = await response.text()
    let body
    try {
      body = text ? JSON.parse(text) : null
    } catch {
      body = { parseError: text.slice(0, 2000) }
    }
    if (!response.ok) {
      throw new Error(`RPC ${method} failed: HTTP ${response.status} ${text.slice(0, 2000)}`)
    }
    if (!body || typeof body !== "object" || body.output === undefined) {
      throw new Error(`RPC ${method} returned no output: ${text.slice(0, 2000)}`)
    }
    return body.output
  }

  /** Run a prompt; never throws on non-zero exit, records everything. */
  async runPrompt(message, label) {
    const child = this.spawnTracked(OPENCODE_BIN, [
      "run",
      "--server",
      this.serverUrl,
      "--model",
      "mock/test",
      message,
    ])
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk) => {
      stdout = (stdout + chunk.toString()).slice(-200_000)
    })
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-200_000)
    })
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      killGroup(child)
    }, RUN_TIMEOUT_MS)
    let exit
    try {
      exit = await Promise.race([
        once(child, "exit"),
        new Promise((resolve) => child.once("error", (error) => resolve([null, error]))),
      ])
    } finally {
      clearTimeout(timer)
    }
    const code = Array.isArray(exit) ? exit[0] : null
    return {
      label,
      code,
      timedOut,
      stdout: stripAnsi(stdout),
      stderr: stripAnsi(stderr),
    }
  }
}

/** Wait until the mock provider's request count stops changing (traffic settled). */
async function settleProviderTraffic(provider, quietMs = 1500, maxMs = 8000) {
  let last = provider.count()
  let quiet = 0
  const start = Date.now()
  while (Date.now() - start < maxMs) {
    await sleep(200)
    const now = provider.count()
    if (now === last) quiet += 200
    else quiet = 0
    last = now
    if (quiet >= quietMs) break
  }
  return last
}

/**
 * Scenario 2 setup: the state "enabled: true, activeId: null" cannot be built
 * through the RPC surface. Craft it directly in the KV database the plugin's
 * storage domain persists to, so we can observe what the real server does with
 * a persisted state that normalizeState would reject on load.
 */
function craftImpossibleState(stateDbPath) {
  const pluginID = "proxy-manager"
  const namespace =
    "plugin:" +
    [...pluginID]
      .map((c) => c.charCodeAt(0).toString(16).padStart(4, "0"))
      .join("") +
    ":"
  const key = namespace + "state"
  const value = JSON.stringify({
    version: 1,
    enabled: true,
    activeId: null,
    proxies: [],
    noProxy: "",
    probe: "api.openai.com:443",
  })
  const sql =
    `INSERT INTO kv (key, value, time_created, time_updated) VALUES ('${key}', '${value}', ` +
    `${Date.now()}, ${Date.now()}) ` +
    "ON CONFLICT(key) DO UPDATE SET value = excluded.value, time_updated = excluded.time_updated;"
  try {
    execFileSync("sqlite3", [stateDbPath, sql], { stdio: "pipe" })
    return key
  } catch (error) {
    console.error("could not craft impossible state:", error.message)
    return null
  }
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "failclosed-"))
  const harness = new Harness(root)
  await harness.setup()

  const provider = MockProvider()
  const providerPort = await provider.listen(0)
  harness.writeConfig(providerPort)

  console.log(`[failclosed] mock provider  http://localtest.me:${providerPort}/v1`)
  console.log(`[failclosed] artifacts      ${root}`)

  const captured = []
  let exitCode = 0

  try {
    await harness.startServer()
    console.log(`[failclosed] serve           ${harness.serverUrl} (pid ${harness.server.pid})`)

    // Baseline: plugin loaded but disabled; direct run must succeed.
    const baseline = await harness.runPrompt("Reply with exactly: OK", "baseline")
    record(
      "setup",
      "baseline run succeeds with plugin disabled",
      baseline.code === 0 && provider.count() > 0,
      `exit=${baseline.code} providerRequests=${provider.count()}`,
    )
    if (baseline.code !== 0 || provider.count() === 0) {
      throw new Error("baseline run failed; aborting")
    }

    if (!fs.existsSync(harness.databasePath)) {
      record("setup", "state database exists", false, `missing ${harness.databasePath}`)
      throw new Error("state database missing")
    }

    // ------------------------------------------------- scenario 1: proxy dies
    {
      const scenario = "S1 proxy dies mid-session"
      const proxyLog = []
      const proxy = LoggingProxy(proxyLog)
      const proxyPort = await proxy.listen()

      const added = await harness.rpc("add", { url: `http://127.0.0.1:${proxyPort}`, name: "dies", use: true })
      record(scenario, "add+use proxy succeeds", Boolean(added?.id), `id=${added?.id}`)

      const status1 = (await harness.rpc("status")).status
      record(
        scenario,
        "proxy enabled and active",
        status1?.enabled === true && status1?.activeID === added.id,
        `enabled=${status1?.enabled} active=${status1?.activeID}`,
      )

      const before = provider.count()
      const ok = await harness.runPrompt("Reply with exactly: OK", "S1 alive")
      const proxied = ok.code === 0 && provider.count() > before
      record(
        scenario,
        "run succeeds while proxy alive (traffic through bridge)",
        proxied,
        `exit=${ok.code} newProviderRequests=${provider.count() - before} proxyConnects=${proxyLog.length}`,
      )
      if (!proxied) {
        record(
          scenario,
          "no direct leak while proxy alive",
          false,
          `stdout=${ok.stdout.slice(0, 300)} stderr=${ok.stderr.slice(0, 300)}`,
        )
        throw new Error(`${scenario}: baseline proxied run failed`)
      }

      // Kill the upstream proxy.
      await proxy.close()
      await sleep(250)

      const beforeKill = provider.count()
      const failed = await harness.runPrompt("Reply with exactly: OK", "S1 dead")
      await settleProviderTraffic(provider)
      const newRequests = provider.count() - beforeKill

      record(scenario, "run FAILS while proxy dead", failed.code !== 0, `exit=${failed.code}`)
      record(
        scenario,
        "mock provider received ZERO new requests (no direct leak)",
        newRequests === 0,
        `newRequests=${newRequests}`,
      )
      record(
        scenario,
        "S1 verdict",
        newRequests === 0 && failed.code !== 0,
        newRequests === 0 ? "fail-closed confirmed" : "DIRECT LEAK: mock provider reached while proxy dead",
      )

      captured.push({ name: "S1", ...failed })

      await harness.rpc("disable").catch(() => {})
      await harness.rpc("remove", { id: added.id }).catch(() => {})
    }

    // ------------------------------------- scenario 2: impossible state on disk
    {
      const scenario = "S2 enabled:true + activeId:null (crafted in KV)"
      // Craft while the server is down so the state is re-read from disk.
      await harness.stopServer()

      const key = craftImpossibleState(harness.databasePath)
      record(scenario, "craft state in KV db", Boolean(key), key ? `key=${key}` : "sqlite3 write failed")

      if (key) {
        await harness.startServer()

        const status = (await harness.rpc("status")).status
        record(
          scenario,
          "impossible state normalized to disabled (enabled=false)",
          status?.enabled === false,
          `enabled=${status?.enabled} activeID=${status?.activeID} proxies=${status?.proxies?.length ?? 0}`,
        )

        const before = provider.count()
        const run = await harness.runPrompt("Reply with exactly: OK", "S2")
        await settleProviderTraffic(provider)
        const wentDirect = provider.count() > before
        record(
          scenario,
          "run goes DIRECT by design (state was normalized to disabled)",
          run.code === 0 && wentDirect,
          `exit=${run.code} newProviderRequests=${provider.count() - before}`,
        )
        record(
          scenario,
          "S2 verdict",
          run.code === 0 && wentDirect && status?.enabled === false,
          "enabled cannot be true without an active proxy; normalized to disabled, direct traffic allowed",
        )
      }
    }

    // ---------------------------------------- scenario 3: unreachable proxy URL
    {
      const scenario = "S3 unreachable proxy added with use:true"
      const deadPort = await freePort()

      const added = await harness.rpc("add", {
        url: `http://127.0.0.1:${deadPort}`,
        name: "dead",
        use: true,
      })
      record(
        scenario,
        "add+use unreachable proxy succeeds (no upstream probe)",
        Boolean(added?.id),
        `id=${added?.id}`,
      )

      const status = (await harness.rpc("status")).status
      record(
        scenario,
        "unreachable proxy is active and bridge started",
        status?.enabled === true && status?.bridgePort != null,
        `enabled=${status?.enabled} bridgePort=${status?.bridgePort}`,
      )

      const before = provider.count()
      const failed = await harness.runPrompt("Reply with exactly: OK", "S3")
      await settleProviderTraffic(provider)
      const newRequests = provider.count() - before

      record(scenario, "run FAILS with unreachable proxy", failed.code !== 0, `exit=${failed.code}`)
      record(
        scenario,
        "mock provider received ZERO requests (no silent direct fallback)",
        newRequests === 0,
        `newRequests=${newRequests}`,
      )
      record(
        scenario,
        "S3 verdict",
        newRequests === 0 && failed.code !== 0,
        newRequests === 0 ? "fail-closed confirmed" : "DIRECT LEAK: silent fallback to direct connection",
      )

      captured.push({ name: "S3", ...failed })

      await harness.rpc("disable").catch(() => {})
      await harness.rpc("remove", { id: added.id }).catch(() => {})
    }
  } catch (error) {
    console.error("\nharness error:", error)
    record("harness", "completed without error", false, String(error))
    exitCode = 1
  } finally {
    await harness.stopServer().catch(() => {})
    await provider.close().catch(() => {})
  }

  // ------------------------------------------- scenario 4: error-surface check
  const proxySignals = [
    /ECONNREFUSED/i,
    /127\.0\.0\.1:\d+/,
    /502/,
    /Bad Gateway/i,
    /proxy/i,
  ]
  for (const run of captured) {
    const text = `${run.stdout}\n${run.stderr}`
    const hits = proxySignals.filter((pattern) => pattern.test(text)).map(String)
    const informative = hits.length >= 2
    record(
      `S4 error surface (${run.name})`,
      "error output identifies proxy unavailability",
      informative,
      informative ? `signals=${hits.length}` : `text=${text.replace(/\s+/g, " ").slice(0, 400)}`,
    )
  }

  // ------------------------------------------------------------------- report
  console.log("\n=== fail-closed verification summary ===")
  const failed = results.filter((entry) => !entry.pass)
  for (const entry of results) {
    console.log(
      `${entry.pass ? "PASS" : "FAIL"}  ${entry.scenario} :: ${entry.name}${entry.detail ? ` — ${entry.detail}` : ""}`,
    )
  }
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`)

  if (KEEP) {
    console.log(`artifacts kept at ${root}`)
  } else {
    fs.rmSync(root, { recursive: true, force: true })
  }

  if (failed.length > 0) exitCode = 1
  process.exit(exitCode)
}

main()