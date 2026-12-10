#!/usr/bin/env node
/**
 * Real end-to-end test for the proxy-manager plugin on OpenCode v2.2.0.
 *
 * Topology:
 *   opencode run --server  ->  opencode serve (isolated HOME/XDG)
 *        opencode serve  ->  loopback bridge (started by the plugin)
 *        bridge          ->  logging proxy A or B
 *        proxy A/B       ->  mock OpenAI-compatible provider
 *
 * The mock is exposed as http://localtest.me:<port>/v1 on purpose:
 * localtest.me resolves to 127.0.0.1, but unlike 127.0.0.1 it is not in the
 * automatic NO_PROXY list, so the request must traverse the plugin bridge.
 *
 * The script exits non-zero on any failed assertion, always kills children, and
 * keeps all state under an isolated temp directory. Nothing touches the real
 * ~/.config/opencode, background service, or data.
 */

import { spawn, execFileSync } from "node:child_process"
import { once } from "node:events"
import { createWriteStream } from "node:fs"
import fs from "node:fs/promises"
import http from "node:http"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import process from "node:process"

const PASSWORD = "testpass"
const AUTH = "Basic " + Buffer.from(`opencode:${PASSWORD}`).toString("base64")
const RUN_TIMEOUT_MS = 90_000
const SERVER_START_TIMEOUT_MS = 45_000
const REPO_ROOT = path.resolve(import.meta.dirname, "../..")
const PLUGIN_PATH = path.resolve(process.env.E2E_PLUGIN_PATH ?? REPO_ROOT)
const OPENCODE_BIN = resolveOpenCode()
const KEEP_ARTIFACTS = process.env.E2E_KEEP === "1"
const ACTIVE_CHILDREN = new Set()
let interrupted = false

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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
    console.error(`\n[e2e] received ${signal}; killing ${ACTIVE_CHILDREN.size} child process(es)`)
    for (const child of [...ACTIVE_CHILDREN]) killGroup(child, "SIGKILL")
    process.exit(signal === "SIGINT" ? 130 : 143)
  })
}

function resolveOpenCode() {
  if (process.env.OPENCODE_BIN) return process.env.OPENCODE_BIN
  try {
    const found = execFileSync("which", ["opencode"], { encoding: "utf8" }).trim()
    if (found) return found
  } catch {
    // fall through
  }
  return "/opt/homebrew/bin/opencode"
}

function stripAnsi(text) {
  return text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, "")
}

function check(condition, message, details) {
  if (condition) return
  const error = new Error(message)
  if (details !== undefined) error.details = details
  throw error
}

function checkEqual(actual, expected, label) {
  check(
    Object.is(actual, expected),
    `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
  )
}

function tail(text, lines = 80) {
  const all = text.split(/\r?\n/)
  return all.slice(Math.max(0, all.length - lines)).join("\n")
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

async function readRequestBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > 4 * 1024 * 1024) throw new Error("request body too large")
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString("utf8")
}

/** Minimal OpenAI-compatible mock provider that also counts requests. */
class MockProvider {
  port = 0
  requests = []
  chatCount = 0
  modelCount = 0
  server = null

  async start() {
    this.server = http.createServer((request, response) => {
      this.handle(request, response).catch((error) => {
        if (!response.headersSent) {
          response.writeHead(500, { "content-type": "application/json" })
          response.end(JSON.stringify({ error: { message: String(error) } }))
        } else {
          response.destroy()
        }
      })
    })
    this.server.listen(0, "127.0.0.1")
    await once(this.server, "listening")
    const address = this.server.address()
    this.port = typeof address === "object" && address ? address.port : 0
    return this
  }

  async handle(request, response) {
    const body = await readRequestBody(request)
    const url = request.url ?? "/"
    const record = { method: request.method, url, at: Date.now() }
    this.requests.push(record)

    if (request.method === "GET" && url.split("?")[0] === "/v1/models") {
      this.modelCount += 1
      response.writeHead(200, { "content-type": "application/json" })
      response.end(
        JSON.stringify({
          object: "list",
          data: [{ id: "mock-model", object: "model", created: 1, owned_by: "mock" }],
        }),
      )
      return
    }

    if (request.method === "POST" && url.split("?")[0] === "/v1/chat/completions") {
      this.chatCount += 1
      let payload = {}
      try {
        payload = body ? JSON.parse(body) : {}
      } catch {
        // Keep the default; the response below does not need the body.
      }
      record.stream = payload.stream === true
      record.model = payload.model ?? null

      if (payload.stream === true) {
        response.writeHead(200, {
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
        response.write(
          `data: ${JSON.stringify({
            ...base,
            choices: [{ index: 0, delta: { role: "assistant", content: "pong" }, finish_reason: null }],
          })}\n\n`,
        )
        response.write(
          `data: ${JSON.stringify({
            ...base,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          })}\n\n`,
        )
        response.write("data: [DONE]\n\n")
        response.end()
        return
      }

      response.writeHead(200, { "content-type": "application/json" })
      response.end(
        JSON.stringify({
          id: "chatcmpl-mock",
          object: "chat.completion",
          created: 1,
          model: "mock-model",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "pong" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      )
      return
    }

    response.writeHead(404, { "content-type": "application/json" })
    response.end(JSON.stringify({ error: { message: `unhandled ${request.method} ${url}` } }))
  }

  get count() {
    return this.requests.length
  }

  async close() {
    if (!this.server) return
    this.server.closeAllConnections?.()
    await new Promise((resolve) => this.server.close(resolve))
    this.server = null
  }
}

function parseHostPort(value) {
  if (value.startsWith("[")) {
    const end = value.indexOf("]")
    if (end < 0) throw new Error(`Invalid host:port: ${value}`)
    const host = value.slice(1, end)
    const port = value.slice(end + 1).replace(/^:/, "")
    if (!port) throw new Error(`Invalid host:port: ${value}`)
    return { host, port: Number(port) }
  }
  const index = value.lastIndexOf(":")
  if (index < 0) throw new Error(`Invalid host:port: ${value}`)
  return { host: value.slice(0, index), port: Number(value.slice(index + 1)) }
}

/** Logging HTTP forward proxy. Handles absolute-form HTTP and CONNECT. */
class LoggingProxy {
  constructor(name) {
    this.name = name
    this.log = []
    this.sockets = new Set()
    this.server = null
    this.port = 0
  }

  async start() {
    this.server = http.createServer((request, response) => {
      this.forward(request, response).catch((error) => {
        if (!response.headersSent) {
          response.writeHead(502, { "content-type": "text/plain" })
          response.end("Bad Gateway")
        } else {
          response.destroy()
        }
        this.log.push({
          kind: "error",
          method: request.method,
          target: request.url,
          error: String(error),
          at: Date.now(),
        })
      })
    })
    this.server.on("connect", (request, socket, head) => {
      this.tunnel(request, socket, head)
    })
    this.server.on("connection", (socket) => {
      this.sockets.add(socket)
      socket.once("close", () => this.sockets.delete(socket))
    })
    this.server.listen(0, "127.0.0.1")
    await once(this.server, "listening")
    const address = this.server.address()
    this.port = typeof address === "object" && address ? address.port : 0
    return this
  }

  get url() {
    return `http://127.0.0.1:${this.port}`
  }

  get count() {
    return this.log.filter((entry) => entry.kind === "http" || entry.kind === "connect").length
  }

  async forward(request, response) {
    const raw = request.url ?? ""
    let target
    try {
      target = /^https?:\/\//i.test(raw)
        ? new URL(raw)
        : new URL(`http://${request.headers.host ?? "unknown"}${raw.startsWith("/") ? raw : `/${raw}`}`)
    } catch (error) {
      this.log.push({ kind: "error", method: request.method, target: raw, error: String(error), at: Date.now() })
      response.writeHead(400, { "content-type": "text/plain" })
      response.end("Bad Request")
      return
    }

    const entry = {
      kind: "http",
      proxy: this.name,
      method: request.method,
      target: target.toString(),
      path: `${target.pathname}${target.search}`,
      at: Date.now(),
    }
    this.log.push(entry)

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

    const upstream = http.request(
      {
        host: target.hostname,
        family: 4,
        port: target.port ? Number(target.port) : 80,
        method: request.method,
        path: `${target.pathname}${target.search}`,
        headers,
      },
      (incoming) => {
        entry.status = incoming.statusCode
        response.writeHead(incoming.statusCode ?? 502, incoming.headers)
        incoming.pipe(response)
      },
    )
    upstream.on("error", (error) => {
      entry.error = String(error)
      if (!response.headersSent) {
        response.writeHead(502, { "content-type": "text/plain" })
        response.end("Bad Gateway")
      } else {
        response.destroy()
      }
    })
    request.pipe(upstream)
  }

  tunnel(request, client, head) {
    const target = request.url ?? ""
    const entry = { kind: "connect", proxy: this.name, method: "CONNECT", target, at: Date.now() }
    this.log.push(entry)
    let hostPort
    try {
      hostPort = parseHostPort(target)
    } catch (error) {
      entry.error = String(error)
      client.end("HTTP/1.1 400 Bad Request\r\n\r\n")
      return
    }

    const upstream = net.connect({ host: hostPort.host, family: 4, port: hostPort.port }, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n")
      if (head.length > 0) upstream.write(head)
      client.pipe(upstream)
      upstream.pipe(client)
    })
    this.sockets.add(upstream)
    upstream.once("close", () => this.sockets.delete(upstream))
    upstream.on("error", (error) => {
      entry.error = String(error)
      client.destroy()
    })
    client.on("error", () => upstream.destroy())
  }

  async close() {
    if (!this.server) return
    for (const socket of this.sockets) socket.destroy()
    this.sockets.clear()
    this.server.closeAllConnections?.()
    await new Promise((resolve) => this.server.close(resolve))
    this.server = null
  }
}

/** Owns the isolated config, OpenCode server and CLI children. */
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
    this.logs = path.join(base, "logs")
    this.server = null
    this.serverLog = ""
    this.serverExit = null
    this.children = new Set()
    this.rpcCalls = []
    this.runs = []
    this.serverUrl = ""
    this.port = 0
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

  async setup() {
    await fs.mkdir(this.workDir, { recursive: true })
    await fs.mkdir(this.home, { recursive: true })
    await fs.mkdir(path.join(this.configHome, "opencode"), { recursive: true })
    await fs.mkdir(this.dataHome, { recursive: true })
    await fs.mkdir(this.cacheHome, { recursive: true })
    await fs.mkdir(this.stateHome, { recursive: true })
    await fs.mkdir(this.tmp, { recursive: true })
    await fs.mkdir(this.logs, { recursive: true })
  }

  async writeConfig(mockPort) {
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
    await fs.writeFile(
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
    const logFile = createWriteStream(path.join(this.logs, "serve.log"), { flags: "w" })
    const child = this.spawnTracked(OPENCODE_BIN, [
      "serve",
      "--hostname",
      "127.0.0.1",
      "--port",
      String(this.port),
    ])
    this.server = child
    child.stdout.on("data", (chunk) => {
      const text = chunk.toString()
      this.serverLog = (this.serverLog + text).slice(-200_000)
      logFile.write(chunk)
    })
    child.stderr.on("data", (chunk) => {
      const text = chunk.toString()
      this.serverLog = (this.serverLog + text).slice(-200_000)
      logFile.write(chunk)
    })
    child.once("exit", (code, signal) => {
      this.serverExit = { code, signal }
      logFile.end()
    })
    await this.waitForServer()
  }

  async waitForServer() {
    const deadline = Date.now() + SERVER_START_TIMEOUT_MS
    let lastError = null
    while (Date.now() < deadline) {
      if (this.serverExit) {
        throw new Error(
          `opencode serve exited before becoming ready (${JSON.stringify(this.serverExit)})\n${tail(this.serverLog, 40)}`,
        )
      }
      try {
        const response = await fetch(`${this.serverUrl}/api/info`, {
          headers: { authorization: AUTH },
          signal: AbortSignal.timeout(2000),
        })
        if (response.ok) {
          const info = await response.json()
          this.info = info
          return
        }
        lastError = `HTTP ${response.status}`
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
      }
      await sleep(100)
    }
    throw new Error(`opencode serve did not become ready: ${lastError}\n${tail(this.serverLog, 40)}`)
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
    const call = { method, input, status: response.status, body }
    this.rpcCalls.push(call)
    if (!response.ok) {
      throw new Error(`RPC ${method} failed: HTTP ${response.status} ${text.slice(0, 2000)}`)
    }
    if (!body || typeof body !== "object" || body.output === undefined) {
      throw new Error(`RPC ${method} returned no output: ${text.slice(0, 2000)}`)
    }
    return body.output
  }

  async runPrompt(message, label) {
    const started = Date.now()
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
    const result = { label, message, code, stdout: stripAnsi(stdout), stderr: stripAnsi(stderr), timedOut, ms: Date.now() - started }
    this.runs.push(result)
    if (timedOut) throw new Error(`opencode run "${label}" timed out after ${RUN_TIMEOUT_MS}ms`)
    if (code !== 0) {
      throw new Error(
        `opencode run "${label}" exited ${code}\nstdout:\n${tail(result.stdout, 30)}\nstderr:\n${tail(result.stderr, 30)}`,
      )
    }
    return result
  }

  async stopServer() {
    const child = this.server
    if (!child) return
    if (child.exitCode !== null || child.signalCode !== null) {
      this.server = null
      return
    }
    killGroup(child, "SIGTERM")
    try {
      await Promise.race([once(child, "exit"), sleep(5000)])
    } catch {
      // race resolution only
    }
    if (child.exitCode === null && child.signalCode === null) {
      killGroup(child, "SIGKILL")
      await Promise.race([once(child, "exit"), sleep(2000)])
    }
    this.server = null
  }

  async cleanupChildren() {
    for (const child of [...this.children]) {
      killGroup(child, "SIGKILL")
    }
    await sleep(100)
  }

  async logTail() {
    const file = path.join(this.dataHome, "opencode", "log", "opencode.log")
    let lastError = null
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        const text = await fs.readFile(file, "utf8")
        if (text.trim()) return tail(text, 120)
        lastError = "log is empty"
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
      }
      await sleep(100)
    }
    return `<no usable opencode.log: ${lastError}>`
  }
}

async function settleProviderTraffic(mock, beforeCount, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  let last = mock.count
  let stableSince = Date.now()
  while (Date.now() < deadline) {
    await sleep(100)
    if (mock.count !== last) {
      last = mock.count
      stableSince = Date.now()
      continue
    }
    if (mock.count > beforeCount && Date.now() - stableSince >= 800) return
  }
}

async function main() {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)
  const base = await fs.mkdtemp(path.join(os.tmpdir(), `opencode-proxy-e2e-${stamp}-`))
  const harness = new Harness(base)
  const mock = new MockProvider()
  const proxyA = new LoggingProxy("A")
  const proxyB = new LoggingProxy("B")
  const summary = { base, runs: [], bridgePorts: {}, assertions: 0 }

  const expect = (condition, message, details) => {
    summary.assertions += 1
    check(condition, message, details)
  }
  const expectEqual = (actual, expected, label) => {
    summary.assertions += 1
    checkEqual(actual, expected, label)
  }
  const statusOf = (output) => {
    expect(output && typeof output.status === "object", "RPC output has a status object", output)
    return output.status
  }
  const snapshot = () => ({
    mock: mock.count,
    mockChat: mock.chatCount,
    a: proxyA.count,
    b: proxyB.count,
  })
  let passed = false

  try {
    console.log(`[e2e] OpenCode ${OPENCODE_BIN}`)
    console.log(`[e2e] plugin   ${PLUGIN_PATH}`)
    console.log(`[e2e] state    ${base}`)

    await harness.setup()
    await mock.start()
    await proxyA.start()
    await proxyB.start()
    await harness.writeConfig(mock.port)
    console.log(`[e2e] mock provider  http://localtest.me:${mock.port}/v1`)
    console.log(`[e2e] proxy A         ${proxyA.url}`)
    console.log(`[e2e] proxy B         ${proxyB.url}`)

    await harness.startServer()
    console.log(`[e2e] serve           ${harness.serverUrl} (pid ${harness.server.pid})`)

    const initial = await harness.rpc("status")
    expectEqual(statusOf(initial).enabled, false, "initial status.enabled")
    expectEqual(statusOf(initial).bridgePort, null, "initial status.bridgePort")
    expectEqual(statusOf(initial).envApplied, false, "initial status.envApplied")

    // 1. Add proxy A and make it active.
    const addedA = await harness.rpc("add", { url: proxyA.url, name: "A", use: true })
    const statusA = statusOf(addedA)
    expectEqual(statusA.enabled, true, "after add A: enabled")
    expectEqual(statusA.active?.name, "A", "after add A: active name")
    expect(typeof statusA.bridgePort === "number" && statusA.bridgePort > 0, "after add A: bridgePort is a positive number", statusA)
    expectEqual(statusA.envApplied, true, "after add A: envApplied")
    summary.bridgePorts.A = statusA.bridgePort
    const proxyAID = addedA.id
    expect(typeof proxyAID === "string" && proxyAID.length > 0, "add A returned an id")
    console.log(`[e2e] add A           id=${proxyAID} bridge=${statusA.bridgePort}`)

    // 2. First model run must traverse proxy A, never B.
    const before1 = snapshot()
    const run1 = await harness.runPrompt("ping", "A")
    await settleProviderTraffic(mock, before1.mock)
    const after1 = snapshot()
    expect(run1.stdout.includes("pong"), `run A output contains "pong"`, run1.stdout)
    expect(after1.mock > before1.mock, "run A reached the mock provider", { before1, after1 })
    expect(after1.a > before1.a, "run A traversed proxy A", { before1, after1 })
    expectEqual(after1.b, before1.b, "run A did not traverse proxy B")
    expect(
      proxyA.log.some((entry) => entry.kind === "http" && entry.path?.startsWith("/v1/chat/completions")),
      "proxy A saw a chat completion request",
      proxyA.log,
    )
    summary.runs.push({ label: "A", ...delta(before1, after1), bridgePort: statusA.bridgePort })
    console.log(`[e2e] run A           pong; mock +${after1.mock - before1.mock}, A +${after1.a - before1.a}, B +${after1.b - before1.b}`)

    // 3. Switch to proxy B and prove the bridge restarted.
    const addedB = await harness.rpc("add", { url: proxyB.url, name: "B", use: true })
    const statusB = statusOf(addedB)
    expectEqual(statusB.enabled, true, "after add B: enabled")
    expectEqual(statusB.active?.name, "B", "after add B: active name")
    expect(typeof statusB.bridgePort === "number" && statusB.bridgePort > 0, "after add B: bridgePort is a positive number", statusB)
    expect(statusB.bridgePort !== statusA.bridgePort, "switch to B changed the bridge port", {
      a: statusA.bridgePort,
      b: statusB.bridgePort,
    })
    summary.bridgePorts.B = statusB.bridgePort
    console.log(`[e2e] add B           bridge=${statusB.bridgePort}`)

    // 4. Second model run must traverse proxy B; A's count must not move.
    const before2 = snapshot()
    const run2 = await harness.runPrompt("ping", "B")
    await settleProviderTraffic(mock, before2.mock)
    const after2 = snapshot()
    expect(run2.stdout.includes("pong"), `run B output contains "pong"`, run2.stdout)
    expect(after2.mock > before2.mock, "run B reached the mock provider", { before2, after2 })
    expect(after2.b > before2.b, "run B traversed proxy B", { before2, after2 })
    expectEqual(after2.a, before2.a, "run B did not traverse proxy A")
    expect(
      proxyB.log.some((entry) => entry.kind === "http" && entry.path?.startsWith("/v1/chat/completions")),
      "proxy B saw a chat completion request",
      proxyB.log,
    )
    summary.runs.push({ label: "B", ...delta(before2, after2), bridgePort: statusB.bridgePort })
    console.log(`[e2e] run B           pong; mock +${after2.mock - before2.mock}, A +${after2.a - before2.a}, B +${after2.b - before2.b}`)

    // 5. Disable: bridge stops, environment restores, next run goes direct.
    const disabled = statusOf(await harness.rpc("disable"))
    expectEqual(disabled.enabled, false, "after disable: enabled")
    expectEqual(disabled.bridgePort, null, "after disable: bridgePort")
    expectEqual(disabled.envApplied, false, "after disable: envApplied")
    const before3 = snapshot()
    const run3 = await harness.runPrompt("ping", "disabled")
    await settleProviderTraffic(mock, before3.mock)
    const after3 = snapshot()
    expect(run3.stdout.includes("pong"), `run disabled output contains "pong"`, run3.stdout)
    expect(after3.mock > before3.mock, "run disabled reached the mock provider", { before3, after3 })
    expectEqual(after3.a, before3.a, "disabled run did not traverse proxy A")
    expectEqual(after3.b, before3.b, "disabled run did not traverse proxy B")
    summary.runs.push({ label: "disabled", ...delta(before3, after3), bridgePort: null })
    console.log(`[e2e] run disabled    pong; mock +${after3.mock - before3.mock}, A +${after3.a - before3.a}, B +${after3.b - before3.b}`)

    // 6. Re-enable A without restarting: the next run must use A again.
    const reused = statusOf(await harness.rpc("use", { id: proxyAID }))
    expectEqual(reused.enabled, true, "after re-enable A: enabled")
    expectEqual(reused.active?.name, "A", "after re-enable A: active name")
    expect(typeof reused.bridgePort === "number" && reused.bridgePort > 0, "after re-enable A: bridgePort is a positive number", reused)
    expect(reused.bridgePort !== statusB.bridgePort, "re-enable A changed the bridge port", {
      b: statusB.bridgePort,
      a: reused.bridgePort,
    })
    summary.bridgePorts["A again"] = reused.bridgePort

    const before4 = snapshot()
    const run4 = await harness.runPrompt("ping", "A again")
    await settleProviderTraffic(mock, before4.mock)
    const after4 = snapshot()
    expect(run4.stdout.includes("pong"), `run A-again output contains "pong"`, run4.stdout)
    expect(after4.mock > before4.mock, "run A-again reached the mock provider", { before4, after4 })
    expect(after4.a > before4.a, "re-enabled run traversed proxy A", { before4, after4 })
    expectEqual(after4.b, before4.b, "re-enabled run did not traverse proxy B")
    summary.runs.push({ label: "A again", ...delta(before4, after4), bridgePort: reused.bridgePort })
    console.log(`[e2e] run A again      pong; mock +${after4.mock - before4.mock}, A +${after4.a - before4.a}, B +${after4.b - before4.b}`)

    // Final status must be enabled on A with a live bridge.
    const finalStatus = statusOf(await harness.rpc("status"))
    expectEqual(finalStatus.enabled, true, "final status.enabled")
    expectEqual(finalStatus.active?.name, "A", "final status.active.name")
    expect(finalStatus.bridgePort === reused.bridgePort, "final status keeps the re-enabled bridge", finalStatus)
    expectEqual(finalStatus.lastError, null, "final status.lastError")

    summary.mock = mock.count
    summary.mockChat = mock.chatCount
    summary.proxyA = proxyA.count
    summary.proxyB = proxyB.count
    summary.opencodeVersion = harness.info?.version ?? "unknown"
    passed = true

    console.log("")
    console.log(`PASS proxy-manager e2e on OpenCode ${summary.opencodeVersion}`)
    console.log(`  model runs       : ${summary.runs.length} (all returned "pong")`)
    console.log(`  mock provider    : ${summary.mock} requests (${summary.mockChat} chat completions)`)
    console.log(`  proxy A          : ${summary.proxyA} requests`)
    console.log(`  proxy B          : ${summary.proxyB} requests`)
    console.log(`  bridge ports     : A=${summary.bridgePorts.A} B=${summary.bridgePorts.B} A-again=${summary.bridgePorts["A again"]}`)
    for (const run of summary.runs) {
      console.log(
        `  ${run.label.padEnd(16)}: mock +${run.mock}, A +${run.a}, B +${run.b}, bridge ${run.bridgePort ?? "none"}`,
      )
    }
    console.log(`  assertions       : ${summary.assertions}`)
    console.log("")

    return 0
  } catch (error) {
    console.error("")
    console.error("FAIL proxy-manager e2e")
    console.error(error instanceof Error ? error.stack ?? error.message : String(error))
    if (error && error.details !== undefined) {
      console.error("details:", JSON.stringify(error.details, null, 2))
    }
    console.error("")
    console.error(`--- mock requests (total ${mock.count}, chat ${mock.chatCount}, models ${mock.modelCount}) ---`)
    console.error(JSON.stringify(mock.requests.slice(-20), null, 2))
    console.error("--- proxy A log ---")
    console.error(JSON.stringify(proxyA.log.slice(-30), null, 2))
    console.error("--- proxy B log ---")
    console.error(JSON.stringify(proxyB.log.slice(-30), null, 2))
    console.error("--- runs ---")
    console.error(JSON.stringify(harness.runs, null, 2))
    console.error("--- RPC calls ---")
    console.error(JSON.stringify(harness.rpcCalls, null, 2))
    console.error("--- serve output tail ---")
    console.error(tail(harness.serverLog, 80))
    console.error("--- opencode.log tail ---")
    console.error(await harness.logTail())
    console.error("")
    console.error(`Artifacts kept at ${base}`)
    return 1
  } finally {
    await harness.stopServer()
    await harness.cleanupChildren()
    await proxyA.close().catch(() => undefined)
    await proxyB.close().catch(() => undefined)
    await mock.close().catch(() => undefined)
    if (passed && !KEEP_ARTIFACTS) {
      await fs.rm(base, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

function delta(before, after) {
  return {
    mock: after.mock - before.mock,
    mockChat: after.mockChat - before.mockChat,
    a: after.a - before.a,
    b: after.b - before.b,
  }
}

main()
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    console.error("FAIL proxy-manager e2e (unhandled)")
    console.error(error instanceof Error ? error.stack ?? error.message : String(error))
    process.exitCode = 1
  })
