# Architecture

## Goal

One place to configure which proxy OpenCode uses for model traffic, independent
of provider, with live switching between HTTP, HTTPS and SOCKS5 proxies.

## How OpenCode networking works

OpenCode V2 documents standard proxy environment variables:

- `HTTP_PROXY` for HTTP destinations
- `HTTPS_PROXY` for HTTPS destinations
- `NO_PROXY` for bypasses
- `ALL_PROXY` as a fallback

Bun reads these variables each time `fetch` runs, so changing `process.env`
takes effect on the next request. Bun's **native WebSocket client does not read
them**. A provider that uses native WebSocket transport would therefore bypass
any proxy configured through the environment.

The plugin handles that in two ways:

1. It points HTTP provider traffic at a loopback bridge by changing the process
   environment.
2. While loaded, it registers a provider transform that forces
   `settings.transport = "http"` for every provider
   (`forceHttpTransport`, default `true`). Providers then use HTTP `fetch`,
   which honors the environment. The transform is in memory and is removed when
   the plugin unloads.

Node builds are different: OpenCode's Node build initializes its proxy support at
process start, before plugins load. A plugin cannot reconfigure it at runtime, so
the plugin deliberately stays read-only there (see [Node guard](#node-guard)).

The background service owns provider traffic. A plugin runs inside that service,
so it can change the service process environment directly.

## Components

```text
TUI (/proxy, palette) ──RPC──┐
Agent (proxy_* tools) ───────┤
                             ▼
Server plugin (src/index.ts)
  ├─ Node guard ──────────────▶ read-only offline manager
  ├─ process-wide lease ──────▶ ProxyManager
  └─ provider transform ──────▶ settings.transport = "http"

ProxyManager
  /      |        \
Store  Environment  Bridge
 |         |          |
storage  process.env  loopback HTTP proxy
                       |
             HTTP / HTTPS / SOCKS5 upstream
```

### Server plugin and process-wide manager

`src/index.ts` is the server entry point. OpenCode loads one plugin instance per
location, but `process.env` and the bridge are process-wide. The plugin therefore
stores a manager in a `globalThis` symbol slot and uses a reference count:

- the first instance creates the store, environment and manager;
- later instances acquire a lease to the same manager;
- only the last lease release disposes the manager, restores the environment and
  closes any remaining bridges.

This survives plugin hot reloads and prevents a second bridge from being started
for another project.

The entry point also registers RPC methods (`src/rpc.ts`) and the `proxy_*` tools.
When `forceHttpTransport` is enabled, it additionally registers the provider
transform from `src/server/provider.ts`.

### ProxyStore

Persists `ProxyState` as one JSON value through `ctx.storage`. State is pure JSON
so it survives plugin reloads and server restarts. Writes are serialized inside
the store.

### ProxyEnvironment

Captures the process environment once, at manager creation, and owns:

- `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` (upper and lower case)
- `NO_PROXY` / `no_proxy`, merged with loopback entries and the user's extra
  bypass list

Operations:

- **`capture()`** records the exact startup values once.
- **`apply(bridgeURL, noProxy)`** points every proxy variable at the bridge and
  merges `NO_PROXY`.
- **`restore()`** puts back the exact captured values. The manager uses this on
  disable, on removal of the active entry, on manager teardown, and when a
  manager starts without a valid active route. An active-entry URL update goes
  through `apply()` with the new bridge instead.
- **`clear()`** is an internal/test helper that removes proxy variables and
  restores the captured `NO_PROXY`. It is not the disabled state.

Disabling is therefore **not** "force direct". If OpenCode started behind a
system or corporate proxy, that proxy is restored. The proxy list and active
selection remain in storage.

### Bridge

A local HTTP proxy listening on `127.0.0.1:<random port>`.

- Requires HTTP Basic auth with a random per-run password. OpenCode receives the
  credentials in the loopback proxy URL.
- Handles `CONNECT` tunnels (HTTPS/WSS and other TCP targets), plain HTTP
  forwarding, and plain HTTP `Upgrade` requests (including `ws://`).
- Upstreams:
  - `http://`: `CONNECT` or absolute-form requests to the proxy.
  - `https://`: TLS to the proxy, then the same.
  - `socks5://`: SOCKS5 handshake; target hostname resolved locally.
  - `socks5h://`: SOCKS5 handshake; hostname sent to the SOCKS server.
- Streams bytes in both directions; no response buffering.
- Restarted on a new port for every proxy change, so Bun's connection pool
  cannot reuse a connection established through the previous route.
- Supports graceful close. On a switch or disable, the old bridge stops
  accepting new connections and keeps established requests/tunnels for up to
  **30 seconds**. When the grace period expires, remaining sockets are
  force-closed. Teardown/dispose closes immediately.

### Provider transport transform

`src/server/provider.ts` walks every provider in the provider registry and sets
`provider.settings.transport = "http"`. It is registered only when
`forceHttpTransport !== false`.

Why: Bun's native WebSocket client ignores proxy environment variables. If a
provider kept native WebSocket transport, its model traffic would go around the
bridge while status still reported proxying as enabled.

The transform is scoped to the plugin registration and is disposed on unload. It
does not write to `opencode.json`. Setting `forceHttpTransport: false` skips the
transform and deliberately reintroduces the WebSocket bypass.

The transform remains applied while the plugin is loaded even if proxying is
disabled, because it is a separate registration from the manager's enabled state.

### ProxyManager

Serializes state mutations, owns the bridge lifecycle, and applies or restores the
environment around every change.

- **Startup:** capture the environment, merge plugin options into persisted
  state, and start the bridge if the merged state is enabled with an active
  entry.
- **Switch / use / enable:** start a new bridge, apply its environment, persist
  the new state, swap the live bridge, and retire the old bridge gracefully.
- **Disable:** persist `enabled: false`, drop the live bridge pointer, restore
  the startup environment, then retire the old bridge gracefully.
- **Remove active:** perform the disable sequence first, then remove the entry
  and clear the active ID.
- **Update active URL:** start a new bridge with the new upstream, apply it,
  persist, and retire the old bridge. Renaming only persists.
- **Failed bridge start:** restore the previous route and store the scrubbed
  error in `lastError`; the previous bridge remains live.
- **Teardown:** restore the startup environment before closing bridges, so a
  request during teardown cannot be sent to a bridge that is disappearing.
  Dispose closes bridges immediately and escalates any graceful drain.

Status is computed from persisted state plus live bridge/environment state.
`lastError` covers manager mutations and bridge-start failures; per-request
tunnel failures are logged by the bridge.

### Node guard

`src/index.ts` checks `typeof globalThis.Bun`. When it is absent:

- the plugin does **not** mutate `process.env`;
- it creates an offline manager backed by the persisted store;
- `status` and `entries` still work, so `proxy_status` and `proxy_list` report
  the saved state;
- mutations throw and `proxy_test` returns the Node limitation;
- `lastError` is:

```text
Live proxy switching requires the Bun-based OpenCode server (Node builds are not supported).
```

Mutation errors are prefixed with `Proxy manager is unavailable: `. This
fail-closed behavior prevents a false `enabled: true` / `envApplied: true`
status when Node cannot honor runtime environment changes.

## Data flow for a model request

1. The provider runtime is forced to HTTP transport (default).
2. It calls `fetch("https://api.example.com/...")`.
3. Bun reads `HTTPS_PROXY=http://opencode:<random>@127.0.0.1:<port>`.
4. Bun sends `CONNECT api.example.com:443` to the bridge.
5. The bridge opens a tunnel through the selected upstream.
6. TLS and HTTP/2/1.1 continue end-to-end between OpenCode and the provider.
7. The response streams back through the bridge.

The plugin never sees model payloads; it only forwards encrypted TLS bytes for
HTTPS traffic. For plain HTTP providers it forwards the request without
inspecting the body. For a plain `ws://` upgrade it forwards the HTTP upgrade and
then relays bytes; the provider transform normally prevents OpenCode from using
that path.

## Lifecycle

1. `setup` reads options and checks the runtime.
2. On Bun, it acquires the process-wide manager lease (creating the manager on
   first use), registers RPC and tools, and registers the provider transform when
   enabled.
3. On Node, it creates the offline manager instead and registers the same
   read-only RPC/tools surface.
4. The returned cleanup disposes the provider transform, tools and RPC, then
   releases the lease. The last release disposes the manager: restore the
   startup environment, close the live bridge and any retiring bridges.

Mutations are queued behind a promise tail. A failed mutation records
`lastError` and rejects; the queue stays usable.

## Security notes

- Bridge binds to IPv4 loopback only.
- Basic auth password is generated with `crypto.randomBytes` per bridge start.
  The bridge validates it with a timing-safe comparison.
- `Proxy-Authorization` from OpenCode is consumed by the bridge and is not
  forwarded upstream; only credentials from the configured upstream URL are
  added.
- Proxy credentials are masked in status, logs and tool output.
- No request/response bodies are logged.
- `NO_PROXY` always includes `127.0.0.1`, `localhost`, `::1` so the CLI/service
  loopback connection is never routed through the proxy.
- A malicious local process with access to the plugin storage can read proxy
  credentials; this is the same trust boundary as `opencode.json`.
- Provider WebSocket transport is disabled by default because Bun's native
  WebSocket client would bypass the proxy.

## Known constraints

- The bridge is a single point of failure while enabled. A request-time bridge
  failure is logged; `lastError` covers manager operations and bridge startup.
  Re-enable the proxy to create a new bridge.
- In-flight streams survive a switch for at most 30 seconds. Longer streams are
  interrupted when the old bridge is force-closed.
- Provider WebSocket transport is not proxied by Bun. It is disabled by default;
  `forceHttpTransport: false` allows it and accepts the bypass.
- Node builds are read-only. There is no runtime switching fallback.
- HTTP/2 is end-to-end for HTTPS because only a TCP tunnel is proxied.
- HTTP proxies that require NTLM/Kerberos negotiation are not supported; only
  Basic auth in the proxy URL.
- Proxy auto-config (PAC) and system OS proxy settings are not read.
- SOCKS5 UDP, cleartext HTTP/2 (`h2c`) and HTTP/3 are not supported by the bridge.
