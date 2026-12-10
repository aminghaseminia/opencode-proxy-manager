# Strict proxy audit: is the plugin fail-closed?

Audit date: 2026-12-10, branch `feat/failclosed`, based on `main` (`6bb7f12`).
Scope: whether LLM traffic can ever leave via a direct connection while the
plugin is `enabled: true` with an active proxy, and what the user sees when the
upstream proxy dies.

## Verdict

**Yes-with-caveats.** The core invariant holds: every code path that leaves the
plugin enabled points `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` (both cases) at the
loopback bridge, and the bridge itself only ever dials the configured upstream —
there is no code path in `src/proxy/bridge.ts` that dials a target host
directly. When the upstream is unreachable the bridge refuses with a 5xx and
never falls back to a direct connection (verified by
`test/unit/failclosed.test.ts`). The caveats are: the `noProxy` option can
legitimately exempt LLM hosts (documented escape hatch), the bridge error bodies
do not say "the proxy is unavailable", and `forceHttpTransport` can be opted
out (native WebSocket bypasses proxy env in Bun).

## How enforcement works (summary)

1. `ProxyEnvironment.apply` (`src/proxy/env.ts:74-84`) sets all six proxy keys
   (`HTTP_PROXY`, `http_proxy`, `HTTPS_PROXY`, `https_proxy`, `ALL_PROXY`,
   `all_proxy`) to the bridge URL on every activation. Bun reads these per
   fetch, so live switching works.
2. `NO_PROXY` always includes `127.0.0.1,localhost,::1,[::1]`
   (`src/proxy/env.ts:16`, merged at `:77-82`) so the bridge is not proxied by
   itself. Bun does NOT auto-bypass loopback when proxy vars are set, so these
   entries are load-bearing, not cosmetic.
3. Every failure path routes to a *safe* environment: bridge start/apply
   failure rolls back to the previous bridge or the exact startup snapshot
   (`src/proxy/manager.ts:500-511`, `:541-551`, `:241-253`). Nothing in the
   enabled-state machine clears the proxy vars.
4. The bridge (`src/proxy/bridge.ts`) opens upstream sockets exclusively via
   `connectTCP`/`connectTLS` against `proxy.host:proxy.port`
   (`:291-345`, `:408-510`). The only direct dial is `dns.lookup` for
   `socks5` (local DNS) — a DNS query, not HTTP traffic.
5. When the upstream is down, all three request shapes fail closed:
   - `CONNECT` (HTTPS/WSS): 502 `Upstream proxy connection failed`
     (`bridge.ts:1147-1150`)
   - absolute-form plain HTTP: 502 `Bad Gateway` (`bridge.ts:990-998`)
   - HTTP Upgrade (`ws://`): 502 `Upstream proxy connection failed`
     (`bridge.ts:1090-1094`)

## Leak paths found

### 1. `noProxy` option can exempt LLM API hosts — MEDIUM (by design, worth documenting loudly)

`src/server/options.ts:51`, `src/proxy/env.ts:74-82`, `src/proxy/manager.ts:414-430`.

`noProxy` (plugin option or `setNoProxy` tool) is merged verbatim into
`NO_PROXY`. A user who sets `noProxy: "api.openai.com,..."` (or a wildcard
`.openai.com` / `*` — Bun honors dot-suffix and `*` matching; verified on
bun 1.4.4) sends that traffic **direct**, and the direct connection then has
its own success/failure unrelated to the proxy. The plugin cannot distinguish
"exempt my intranet" from "exempt the LLM provider".

- Severity: medium — it requires an explicit user action, and the feature is
  intentional, but it silently breaks the "never direct while enabled"
  guarantee for the exempted hosts.
- Minimal fix: warn when a `noProxy` entry suffix-matches the probe target or a
  known provider host (e.g. check against `state.probe` hostname), or surface
  the effective `NO_PROXY` in status output with a "these hosts bypass the
  proxy" note. `status.noProxy` already exists; a warning at apply time is the
  smaller change.

### 2. Bridge error bodies do not identify the cause — LOW (observability, not a leak)

`src/proxy/bridge.ts:864-872` (plain-HTTP catch-all → `502 Bad Gateway`),
`:990-998` (upstream request error → `502 Bad Gateway`),
`:1147-1150` (CONNECT → `502 Upstream proxy connection failed`),
`:1090-1094` (upgrade → same).

The bridge **does** fail closed (this is the important part — no direct
fallback exists). But the detailed upstream error (e.g. `Connection to upstream
proxy failed: connect ECONNREFUSED 127.0.0.1:1080`) is only written to the
plugin log (`logFailure`), and the body the client receives is a bare
`Bad Gateway` or a generic `Upstream proxy connection failed` that does not say
*which* proxy or *why*. A user whose proxy dies sees an opaque provider error.

- Severity: low for strictness, medium for UX (see "What a user would observe").
- Minimal fix: include a sanitized cause in the response body, e.g.
  `502 Proxy unavailable: Connection to upstream proxy failed: connect
  ECONNREFUSED 127.0.0.1:1080` (credentials are already scrubbed by
  `scrubCredentials`, `bridge.ts:74-76`). One-line change in
  `rejectSocket` callers and the two `writeHead(502, ...)` blocks.

### 3. `forceHttpTransport: false` re-enables the WebSocket bypass — MEDIUM (documented opt-out)

`src/index.ts:135-138`, `src/server/provider.ts:8-14`, `src/server/options.ts:61`.

Bun's native WebSocket ignores proxy env (verified runtime fact). The plugin
forces `settings.transport = "http"` on every provider to keep WSS on the
`CONNECT` path. Setting `forceHttpTransport: false` restores the leak: any
provider choosing WebSocket transport connects **directly**, while the plugin
still reports `enabled: true, envApplied: true`.

- Severity: medium — explicit opt-out, documented in
  `docs/protocol-support.md`, but the status output does not warn that
  WebSocket traffic bypasses the proxy when the option is off.
- Minimal fix: when `forceHttpTransport === false` and a proxy is enabled, emit
  a startup warning ("provider WebSocket transport bypasses the proxy").

### 4. Providers with an explicit loopback or custom-agent baseURL bypass everything — LOW (misconfiguration)

`src/proxy/env.ts:16,35-40`.

`NO_PROXY` always contains `127.0.0.1,localhost,::1,[::1]`. If a user configures
a provider with a loopback baseURL (local model server, or another proxy), that
traffic is exempted and goes direct. This is intentional (a local LLM server
must not be proxied) but it also means `http://localhost:...`-based providers
never touch the bridge. A custom `undici`/`Bun.fetch` dispatcher on a provider
would also ignore env entirely; the plugin has no hook to detect that.

- Severity: low — misconfiguration outside the plugin's contract, but worth a
  docs note.

### 5. Startup bridge failure is visible but not blocking — LOW

`src/proxy/manager.ts:241-253`, `src/index.ts:88-93`.

If `applyRoute` fails during setup (e.g. the loopback bind fails), the error is
captured in `lastError`, a warning is logged, and OpenCode starts with the
**startup** environment (a corporate proxy if one existed, otherwise direct).
Traffic is not sent through a broken bridge, but if there was no startup proxy,
the session runs **direct** with only a log warning — the user must notice via
`status.lastError`.

- Severity: low — this is arguably the correct degradation (a plugin must not
  brick the editor), but it is the one path where "enabled" persisted state and
  actual direct traffic can coexist at startup.
- Minimal fix: surface `lastError` prominently in the TUI/status banner on
  startup, or fail setup loudly when `enabled: true` was explicitly requested
  via plugin options (as opposed to persisted state).

### 6. Non-fetch, non-proxy-aware traffic is out of scope — INFO

Anything that does not consult `HTTP(S)_PROXY` at all is not covered:

- OpenCode telemetry/storage uploads, if they use `node:net`/undici dispatchers
  that ignore proxy env (Bun `fetch` is covered; a raw `node:net` socket is not).
- MCP servers spawned as child processes: the plugin sets `process.env`, so
  children inherit the bridge URL — covered as long as they honor proxy env and
  the bridge survives; a child that resolves `NO_PROXY` wildcards differently
  could bypass.
- The bridge's own `dns.lookup` for `socks5` (local DNS) resolves provider
  hostnames locally (`bridge.ts:470-483`); `socks5h` avoids this. A DNS query
  is not LLM traffic, but it does reveal which API host is used.

No action required beyond documenting; the plugin's contract is "traffic that
honors proxy env".

## What a user would observe when the proxy dies mid-session

- New HTTPS requests: the client sends `CONNECT` to the bridge; the bridge
  cannot reach the upstream and answers `502` with body
  `Upstream proxy connection failed`. The SDK surfaces this as a request error
  (typically wrapped as a provider/API error). Nothing is sent direct — but the
  message does not say "your proxy is down", so users are likely to misread it
  as a model/provider outage. (Finding 2.)
- Plain-HTTP requests: `502 Bad Gateway` with an empty-ish body — even less
  informative.
- The plugin status (`status.lastError`) stays clean because the bridge itself
  is healthy; only the bridge log records the upstream failures. The `test`
  tool ("Test proxy") is the reliable way to discover the upstream is down.
- Timeouts: a *hung* (not refused) upstream costs up to the connect timeout
  (10 s) plus handshake timeout (10 s) before the 502 (`bridge.ts:10-11`).

## Tests added

`test/unit/failclosed.test.ts` (new, 6 tests, all passing with
`npx -y bun@1.4.4 test test/unit/failclosed.test.ts`):

1. `CONNECT` through a dead upstream returns **502** with a body naming the
   failure, and an echo-server canary at the target sees **0 connections** —
   the bridge refuses instead of tunneling direct.
2. Absolute-form plain HTTP through a dead upstream returns **502** and the
   canary origin records **0 requests**.
3. SOCKS5 upstream down also fails closed with **502** and no canary contact.
4. Dead upstream + *alive* destination: still **502**, destination untouched
   (proves no direct fallback to a reachable origin).
5. Setup-time environment application failure keeps the exact startup
   snapshot (`HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` unchanged) and records
   `lastError` — never a half-applied state.
6. A route switch whose environment application fails rolls back to the still
   running previous bridge (`envApplied: true`, old bridge port, old env
   value) and that bridge still tunnels successfully end-to-end.

Additional empirical verification (not part of the suite): with `NO_PROXY`
unset the plugin defaults block direct egress on bun 1.4.4 (fetch times out
against a dead proxy); Bun honors exact-host, dot-suffix (`.openai.com`) and
`*` `NO_PROXY` entries by going direct — confirming finding 1's mechanism.

## Result summary

| Path | Enabled + active proxy | Direct leak? |
| --- | --- | --- |
| HTTPS provider (`fetch` + proxy env) | via bridge → upstream | No; 502 when upstream down |
| Plain HTTP provider | via bridge | No |
| WSS via forced HTTP transport | via bridge | No |
| WebSocket transport with `forceHttpTransport: false` | not covered | **Yes** (opt-out) |
| Hosts in `noProxy` (incl. `*`, dot-suffix) | exempted | **Yes** (user-set) |
| Loopback-baseURL providers | exempted by NO_PROXY | Yes (misconfig) |
| Startup bridge failure, no startup proxy | startup env (direct) | Yes (degraded, logged) |
| Bridge upstream refused/hung | 502 after timeout | No |