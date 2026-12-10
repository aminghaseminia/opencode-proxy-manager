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
takes effect on the next request. OpenCode's WebSocket path reads them too.
Bun ignores `socks5://` values.

The background service owns provider traffic. A plugin runs inside that service,
so it can change the service process environment directly.

## Components

```text
TUI (/proxy, palette) ──RPC──┐
Agent (proxy_* tools) ───────┤
                             ▼
                     ProxyManager
                    /     |      \
             ProxyStore  Env    Bridge
                |         |       |
          ctx.storage   process  loopback HTTP proxy
                                  |
                        HTTP / HTTPS / SOCKS5 upstream
```

### ProxyStore

Persists `ProxyState` as one JSON value through `ctx.storage`. State is pure JSON
so it survives plugin reloads and server restarts.

### ProxyEnvironment

Captures the process environment once, then applies or restores:

- `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` (upper and lower case)
- `NO_PROXY` / `no_proxy` merged with loopback entries and the user's extra
  bypass list

On disable it clears the proxy variables and restores the startup `NO_PROXY`.
On plugin unload it fully restores the captured environment.

### Bridge

A local HTTP proxy listening on `127.0.0.1:<random port>`.

- Requires HTTP Basic auth with a random per-run password. OpenCode gets the
  credentials in the proxy URL.
- Handles `CONNECT` tunnels (HTTPS and WSS) and plain HTTP forward requests.
- Upstreams:
  - `http://`: `CONNECT` or absolute-form requests to the proxy.
  - `https://`: TLS to the proxy, then the same.
  - `socks5://`: SOCKS5 handshake; target hostname resolved locally.
  - `socks5h://`: SOCKS5 handshake; hostname sent to the SOCKS server.
- Streams bytes in both directions; no response buffering.
- Restarted on a new port for every proxy change, so Bun's connection pool
  cannot reuse a connection established through the previous route.

### ProxyManager

Serializes state mutations, owns the bridge lifecycle, and applies the
environment after every change.

Status is computed from current state plus live bridge/environment state.

## Data flow for a model request

1. OpenCode's provider runtime calls `fetch("https://api.example.com/...")`.
2. Bun reads `HTTPS_PROXY=http://opencode:<random>@127.0.0.1:<port>`.
3. Bun sends `CONNECT api.example.com:443` to the bridge.
4. The bridge opens a tunnel through the selected upstream.
5. TLS and HTTP/2/1.1 continue end-to-end between OpenCode and the provider.
6. The response streams back through the bridge.

The plugin never sees model payloads; it only forwards encrypted TLS bytes for
HTTPS traffic. For plain HTTP providers it forwards the request without
inspecting the body.

## Threading and lifecycle

- `setup` is async: load state, optionally merge plugin options, start the
  bridge if enabled, then apply the environment.
- The returned cleanup disposes RPC/tool registrations, closes the bridge, and
  restores the environment.
- Mutations are queued. A failed bridge start restores the previous working
  route and reports `lastError` instead of leaving the environment pointing at a
  dead port.

## Security notes

- Bridge binds to IPv4 loopback only.
- Basic auth password is generated with `crypto.randomBytes` per bridge start.
- Proxy credentials are masked in status, logs and tool output.
- No request/response bodies are logged.
- `NO_PROXY` always includes `127.0.0.1`, `localhost`, `::1` so the CLI/service
  loopback connection is never routed through the proxy.
- A malicious local process with access to the plugin storage can read proxy
  credentials; this is the same trust boundary as `opencode.json`.

## Known constraints

- The bridge is a single point of failure while enabled. If it crashes, model
  requests fail until the plugin reloads; the manager reports `lastError`.
- HTTP/2 is end-to-end for HTTPS because only a TCP tunnel is proxied.
- HTTP proxies that require NTLM/Kerberos negotiation are not supported; only
  Basic auth in the proxy URL.
- Proxy auto-config (PAC) and system OS proxy settings are not read.
