# OpenCode Proxy Manager

A local plugin for [OpenCode](https://opencode.ai) that puts one proxy switch in
front of **all** model traffic: built-in providers and custom providers alike.
Add HTTP, HTTPS or SOCKS5 proxies, test them, and switch the active route from
the TUI or from an agent chat without restarting OpenCode.

The plugin works at the network layer. It points OpenCode at a small,
authenticated loopback proxy (the **bridge**), and the bridge forwards each
connection through the proxy you selected. Because Bun's native WebSocket client
ignores proxy variables, the plugin also forces every provider to HTTP transport
by default (`forceHttpTransport`), so model traffic cannot bypass the proxy
through WebSocket. WSS over a `CONNECT` tunnel remains supported by the bridge
for clients that honor proxy settings.

> Local plugin, installed from a checkout. OpenCode v2.2 or newer with its
> Bun-based server is required. See [Requirements](#requirements).

## Contents

- [Why this exists](#why-this-exists)
- [What you can do](#what-you-can-do)
- [Requirements](#requirements)
- [Quick start](#quick-start)
- [Supported proxy schemes](#supported-proxy-schemes)
- [How enable, disable and switch work](#how-enable-disable-and-switch-work)
- [WebSocket transport](#websocket-transport)
- [TUI usage](#tui-usage)
- [Agent tools](#agent-tools)
- [Plugin options](#plugin-options)
- [Security](#security)
- [Troubleshooting](#troubleshooting)
- [Limitations](#limitations)
- [Development](#development)
- [Documentation](#documentation)

## Why this exists

OpenCode already honors the standard `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY`
variables for provider traffic. That works, but it has practical limits:

- Changing the proxy usually means changing the service environment and
  restarting the background server.
- There is no built-in UI to keep several proxy configurations and switch
  between them.
- Bun, which runs OpenCode's server, reads HTTP proxy variables but does **not**
  support `socks5://` URLs.
- Shell exports, the managed service environment and the CLI can disagree about
  which proxy is in effect.

This plugin owns a loopback HTTP proxy, points OpenCode at it, and moves the
selected upstream behind that bridge. The result is one list of named proxies,
one active selection, live switching, and SOCKS5 support without patching
OpenCode or configuring each provider separately.

## What you can do

- Add, edit, remove, enable, disable and switch proxies.
- Use `http://`, `https://`, `socks5://` and `socks5h://` upstreams, with
  credentials in the URL.
- Keep local model servers direct by listing them in `NO_PROXY`.
- Prevent provider WebSocket transports from bypassing the proxy: HTTP
  transport is forced by default, with an opt-out.
- Test a proxy against a `host:port` target before routing traffic through it.
- Manage everything from `/proxy`, the command palette, or the `proxy_*` agent
  tools.
- Change routes while a response is streaming: new requests use the new route,
  and the old bridge drains for up to 30 seconds so in-flight streams can
  finish.

## Requirements

| Requirement | Details |
| --- | --- |
| OpenCode | v2.2.0 or newer. Check with `opencode --version`. |
| Server runtime | The Bun-based OpenCode server for live switching. Node builds load the plugin in read-only mode. |
| Node.js | Node 20 or newer for `scripts/install-local.sh --write`/`--remove` and for development. Not needed to run the plugin itself. |
| Runtime dependencies | None required at runtime. All SDK imports are type-only; `node_modules` is not needed to run the plugin. |
| Shell | The installer is a POSIX `sh` script (macOS and Linux). On Windows, edit `opencode.json` by hand. |

### Node build note

The plugin loads on a Node-based server, but it does not try to reconfigure
Node's startup-only proxy handling. It does **not** mutate `process.env` and
registers a read-only manager. `proxy_status` and `proxy_list` work, so you can
see the saved state, but mutations fail and `proxy_test` returns this error:

```text
Proxy manager is unavailable: Live proxy switching requires the Bun-based OpenCode server (Node builds are not supported).
```

`proxy_status` reports the shorter reason in `lastError`:

```text
Live proxy switching requires the Bun-based OpenCode server (Node builds are not supported).
```

Use a Bun-based OpenCode server for live switching. There is no supported
Node-build fallback that changes proxy routing at runtime.

## Quick start

### 1. Check the checkout

The plugin has **no runtime npm imports**. Every `@opencode/plugin` import is
type-only, so OpenCode loads the plugin from `src/` and `package.json` alone.
There is no install step for runtime and no build step. Dependency installation
is only for development, type checking and tests (see [Development](#development)).

### 2. Preview the configuration change

```bash
sh scripts/install-local.sh
```

The script prints the exact path and JSON for your machine. It does not modify
anything in this mode.

### 3. Add the plugin

Either edit `~/.config/opencode/opencode.json` by hand:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/to/opencode-proxy-manager"]
}
```

Or let the script do it, with a timestamped backup:

```bash
sh scripts/install-local.sh --write
```

`--write` requires strict JSON. If your config is JSONC (comments), the script
refuses to rewrite it and asks you to edit by hand. It never touches other keys
and preserves existing `plugins` entries.

### 4. Restart the background service

```bash
opencode service restart
```

The plugin runs inside the OpenCode server, so a restart is needed for the
server part to load. After that, TUI and agent changes take effect without
another restart.

### 5. Open the manager

Start OpenCode and type:

```text
/proxy
```

Add a proxy, confirm **Use it now**, then choose **Test active proxy** to check
the configured probe. To check the state at any time, type `/proxy-status` or
ask the agent to call `proxy_status`.

> If `opencode` is running with `--standalone` or `serve`, there is no managed
> service to restart. The plugin loads when that process starts.

## Supported proxy schemes

| Scheme | Meaning | Default port | DNS |
| --- | --- | --- | --- |
| `http://` | HTTP web proxy. HTTPS destinations are tunneled with `CONNECT`. | 80 | Proxy resolves the destination. |
| `https://` | HTTP web proxy reached over TLS. Same `CONNECT` behavior. | 443 | Proxy resolves the destination. |
| `socks5://` | SOCKS5 proxy. | 1080 | This machine resolves the destination, then sends the IP. |
| `socks5h://` | SOCKS5 proxy with remote DNS. | 1080 | The SOCKS server resolves the destination hostname. |

**"Web proxy" means an HTTP/HTTPS proxy**, not a browser-only proxy. Both
`http://` and `https://` entries can proxy HTTPS model traffic by opening a
`CONNECT` tunnel.

A bare `host:port` is treated as `http://host:port`. `web://host:port` is
accepted as an alias for `http://`. `socks5://host:port` and
`socks5h://host:port` are accepted with or without a trailing slash. URLs must
not contain a path, query or fragment.

### Credentials

Put credentials in the URL and percent-encode reserved characters:

```text
http://username:password@proxy.example.com:8080
socks5h://username:password@127.0.0.1:1080
```

If the password is `p@ss:word`, use `p%40ss%3Aword`. Proxy credentials are
masked in status output, logs and tool results. Only Basic authentication for
HTTP/HTTPS proxies and username/password authentication for SOCKS5 are
supported. See [Protocol support](docs/protocol-support.md#authentication) for
the full matrix.

### SOCKS5 versus SOCKS5H

The difference is where DNS happens:

- `socks5://` resolves the destination **locally**, then asks the SOCKS server to
  connect to that IP. Use it when your machine's DNS view matches the server's.
- `socks5h://` sends the **hostname** to the SOCKS server, which resolves it.
  Use it for remote DNS, privacy, or internal names that only the SOCKS server
  can resolve.

## How enable, disable and switch work

The plugin maintains one list of named proxies and one active selection. The
state is persisted by OpenCode, so it survives plugin reloads and service
restarts.

| Action | Effect |
| --- | --- |
| **Add** | Stores a proxy entry. It does not change routing unless you enable it. |
| **Use / switch** | Makes an entry active and starts routing new requests through it. |
| **Enable** | Starts routing through the active entry. With a reference (ID, name or URL), selects that entry first. |
| **Disable** | Deactivates the manager and restores the exact environment OpenCode started with. That may be a direct connection or a system/corporate proxy. The proxy list and active selection remain. |
| **Remove** | Deletes an entry. If it was active, the manager first disables proxying and restores the startup environment. |
| **Test** | Opens a `CONNECT` tunnel or SOCKS5 handshake through the selected proxy to the probe target without changing the active route. |

When the active proxy changes, the bridge restarts on a new loopback port. This
is deliberate: Bun's connection pool cannot reuse a connection that was
established through the previous route.

- **New requests** use the new route immediately.
- **In-flight streams** keep the old bridge for up to **30 seconds** while they
  finish. After the grace period, the old bridge and its remaining connections
  are force-closed. A stream that needs longer than 30 seconds is interrupted.
- **Disable** restores the startup environment first, then lets the old bridge
  drain for up to 30 seconds. New requests follow the startup route (direct or a
  system proxy) while existing streams finish on the old bridge.
- If a new bridge cannot start, the manager restores the previous working route
  and reports the failure in `lastError` instead of pointing OpenCode at a dead
  port.

"Disabled" does **not** mean "force direct". It means the plugin is no longer
routing through its bridge, and the exact proxy variables captured at startup
are back in effect. If OpenCode started behind a corporate proxy, that proxy is
restored too.

### Every provider, including local servers

The bridge sits below OpenCode's provider layer, so built-in catalog providers
and custom providers use the same selected route. There is no per-provider proxy
setting to duplicate or forget.

Local servers should stay direct. `127.0.0.1`, `localhost` and `::1` are always
in `NO_PROXY`, so the default Ollama, LM Studio and vLLM endpoints are bypassed
automatically. For a LAN or Docker host, add its hostname (for example
`host.docker.internal`) to `NO_PROXY`. See
[Local model servers](docs/usage.md#local-model-servers) for the common cases.

## WebSocket transport

Bun's native WebSocket client does not read `HTTP_PROXY` or `HTTPS_PROXY`. If a
provider used native WebSocket transport, its model traffic would bypass the
bridge entirely while the UI still reported the proxy as enabled.

To prevent that, the plugin registers a provider transform while it is loaded.
With `forceHttpTransport: true` (the default), it sets
`settings.transport = "http"` on every provider. Providers then use HTTP fetch,
which honors the proxy environment. The transform is in memory and is removed
when the plugin unloads; it does not rewrite your `opencode.json`. It is tied to
the plugin lifetime, not to the manager's enabled state: disabling proxying does
not restore provider WebSocket transport while the plugin stays loaded.

Tradeoff:

- **`true` (default):** provider WebSocket transport is disabled, so model
  traffic stays on the proxy. A provider or feature that only works over native
  WebSocket may fall back to HTTP or be unavailable.
- **`false`:** OpenCode may use provider WebSocket transport again. Those
  connections ignore the proxy and bypass it. Set this only if you accept that
  bypass or use providers that do not use WebSocket.

The bridge still supports WSS over `CONNECT` and plain `ws://` upgrades for
clients that honor proxy settings. That is separate from OpenCode's provider
transport choice. See [Protocol support](docs/protocol-support.md#websocket).

## TUI usage

The TUI part of the plugin adds one menu and one status command:

- **`/proxy`** (also `/proxies` and `/proxy-manager`) opens the proxy manager.
  From there you can switch to a saved entry, add a proxy, remove one, test the
  active proxy, set `NO_PROXY`, and disable routing.
- **`/proxy-status`** shows a compact state line: enabled or disabled, the
  active proxy, its kind, and its host and port.
- **Command palette** — search for **Proxy manager** or **Proxy status** to run
  the same commands without typing the slash command.

Selecting a proxy in the menu makes it active and enables routing. There is no
separate "enable" step. The detailed `proxy_status` tool (below) shows the
bridge port, `NO_PROXY`, probe target and last error; the TUI status line is
deliberately short.

## Agent tools

The server part registers tools that map to the same operations as the TUI.
They are ordinary OpenCode tools, so normal tool permissions and policies
apply. Every argument named `id` accepts a proxy **ID, name, or exact URL**.
IDs are UUIDs shown by `proxy_status` and `proxy_list`; names are usually easier
to type.

### `proxy_status`

Returns the full state, including the bridge and `NO_PROXY` details. No
arguments.

```json
{}
```

| Field | Meaning |
| --- | --- |
| `enabled` | Routing through the bridge is on. |
| `active` | The selected entry, with credentials masked. |
| `proxies` | All saved entries, each with `id`, `name`, `kind`, masked `url`, `host`, `port` and `active`. |
| `bridgePort` | Loopback port of the running bridge, or `null` when stopped. |
| `noProxy` | Effective bypass list, including automatic loopback entries. |
| `probe` | `host:port` used by the connectivity test. |
| `lastError` | The most recent manager operation or bridge-start failure. A Node-build read-only reason also appears here. Per-request tunnel errors are logged by the bridge. |

### `proxy_list`

Lists saved proxies in a compact form, with the active marker and the same
bridge and `NO_PROXY` summary. No arguments. Use it when the agent only needs
the list and IDs.

```json
{}
```

### `proxy_add`

Stores a proxy. Arguments: `url` (required), `name` (optional), `use` (optional,
default `false`). A blank name defaults to `host:port`. Adding a URL that is
already saved is rejected.

```json
{
  "url": "http://username:password@proxy.example.com:8080",
  "name": "corp-web",
  "use": true
}
```

`use: true` selects and enables the new entry. Without it, the entry is stored
but routing does not change.

### `proxy_update`

Changes an entry's name or URL. Arguments: `id` (required), `name` or `url`
(optional).

```json
{
  "id": "corp-web",
  "name": "corp-web-v2",
  "url": "https://username:password@proxy.example.com:8443"
}
```

Updating the active entry's URL starts a new bridge with the new upstream; the
old bridge drains for up to 30 seconds. Renaming the active entry does not
interrupt traffic.

### `proxy_remove`

Removes an entry. Argument: `id`.

```json
{ "id": "corp-web" }
```

Removing the active entry first restores the startup environment (and drains
the old bridge), then deletes it.

### `proxy_use`

Selects an entry and enables routing through it. Argument: `id`.

```json
{ "id": "corp-web" }
```

The new route is applied before the old bridge drains. New requests use the new
proxy; in-flight streams keep the old bridge for up to 30 seconds.

### `proxy_enable`

Enables routing. Argument: `id` (optional). With an ID it selects that entry
first. Without one it uses the current active entry, or the first saved entry if
nothing is active.

```json
{}
```

### `proxy_disable`

Deactivates proxying and restores the exact environment OpenCode started with.
That may be a direct connection or a system/corporate proxy. No arguments. The
proxy list and active selection are kept.

```json
{}
```

### `proxy_set_no_proxy`

Replaces the extra bypass list. Argument: `value` (comma-separated hostnames).

```json
{ "value": "localhost,.internal.example.com,host.docker.internal" }
```

Loopback entries (`127.0.0.1`, `localhost`, `::1`) are always added; you do not
need to repeat them.

### `proxy_test`

Tests connectivity through a proxy. Arguments: `id` (optional; defaults to the
active proxy) and `target` (optional; defaults to the configured probe).

```json
{
  "id": "corp-web",
  "target": "api.openai.com:443"
}
```

Returns `ok`, `target`, `latencyMs` and `error`. The probe opens a `CONNECT`
tunnel for HTTP/HTTPS proxies, or performs a SOCKS5 handshake for SOCKS proxies,
then closes it. It does not send a model request or change the active route. For
HTTP/HTTPS proxies it reports credential failures (407) explicitly.

## Plugin options

Options can preconfigure the manager without opening the TUI. Existing state
wins, as described below.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-proxy-manager",
      "options": {
        "proxies": [
          { "name": "corp-web", "url": "http://proxy.example.com:8080" },
          { "name": "ssh-socks", "url": "socks5h://127.0.0.1:1080" }
        ],
        "active": "corp-web",
        "enabled": true,
        "noProxy": "localhost,.internal.example.com,host.docker.internal",
        "probe": "api.openai.com:443",
        "forceHttpTransport": true,
        "debug": false
      }
    }
  ]
}
```

| Option | Type | Default | Meaning |
| --- | --- | --- | --- |
| `proxies` | array of `{ name?, url }` | `[]` | Entries added whenever their URL is not already stored. |
| `active` | string | none | Entry to select when there is no active selection yet. Accepts a name, ID or exact URL. |
| `enabled` | boolean | `false` | Enable routing while the stored proxy list is still empty. |
| `noProxy` | string | `""` | Extra bypass hosts while the stored proxy list is still empty. Loopback is added automatically. |
| `probe` | string | `api.openai.com:443` | Default `host:port` while the stored proxy list is still empty. |
| `forceHttpTransport` | boolean | `true` | While the plugin is loaded, force every provider to `settings.transport = "http"` so native WebSocket cannot bypass the proxy. |
| `debug` | boolean | `false` | Verbose lifecycle logging. Credentials and bodies stay out of logs. |

Options are **bootstrap-oriented**, and existing state wins:

- **`proxies`** is merged on every load. An option entry is added if its URL is
  not already saved. This also means a proxy deleted in `/proxy` will reappear
  after the next restart while it is still listed in `proxies`. Remove it from
  both places.
- **`active`** is used only when there is no active selection (`activeId` is
  null), or on the very first run. Changing it does not override a selection
  made in the UI.
- **`enabled`**, **`noProxy`** and **`probe`** are applied only while the stored
  proxy list is empty. After the first entry exists, manage them in `/proxy` or
  with the tools. Editing these options later has no effect.
- **`forceHttpTransport`** is read on every load. The default `true` keeps
  provider traffic on HTTP, which honors the proxy. Setting it to `false`
  reintroduces the native WebSocket bypass described in
  [WebSocket transport](#websocket-transport).
- **`debug`** is read on every load.

If `enabled` is true but no entry can be selected (for example, `active` does not
match and no entry is active), routing stays disabled. Check the status instead
of assuming the option took effect.

When proxying is disabled, the manager restores the startup environment rather
than forcing a direct connection. The list and active selection remain, so you
can enable the same entry later.

A complete commented example, including a custom provider, is in
[`examples/opencode.jsonc`](examples/opencode.jsonc).

## Security

- **Loopback only.** The bridge binds to `127.0.0.1` (IPv4 loopback), never to a
  LAN interface.
- **Random bridge credentials.** Each bridge start generates a random Basic auth
  password. OpenCode receives it in the loopback proxy URL. Other local
  processes cannot use the bridge anonymously.
- **Masked output.** Proxy credentials are masked in status, logs and tool
  output. Request and response bodies are never logged.
- **No TLS interception for model traffic.** HTTPS is relayed as encrypted
  bytes. WSS through `CONNECT` is also relayed for clients that honor proxy
  settings. The plugin does not install a CA or decrypt prompts, responses or
  API keys.
- **Same trust boundary as your config.** Proxy URLs, including passwords, are
  stored in OpenCode's plugin storage. Treat that storage like
  `~/.config/opencode/opencode.json`: readable by your user, not by others. The
  installer creates a new config with mode `0600` and preserves an existing
  file's mode.
- **Same-user processes are trusted.** A process running as your user can read
  the environment or plugin storage and recover credentials. The bridge is not a
  defense against a compromised account.
- **Agent access is real access.** An agent that can call `proxy_*` tools can
  change where your model traffic goes. Use OpenCode permissions or policies if
  you want to restrict that.

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| `/proxy` is not available | Plugin not loaded by the server | Check the config path, run `opencode service restart`, then `tail` the log. |
| Requests still bypass the selected proxy while status says enabled | The bridge is not listening, or another plugin overwrote the environment | Ask the agent for `proxy_status`; if `bridgePort` is `null`, disable and enable again. |
| `407 Proxy Authentication Required` | Missing or wrong upstream credentials | Add `user:password@`, percent-encode special characters, and run `proxy_test`. |
| `502` on model requests after adding credentials | The upstream proxy answered `407` to `CONNECT` | Run `proxy_test`; it reports the 407 reason explicitly. |
| Certificate error through a corporate proxy | TLS inspection or private CA | Set `NODE_EXTRA_CA_CERTS` for the service and restart. |
| Local Ollama/LM Studio requests fail | Local host is being sent through the proxy | Add its hostname to `NO_PROXY` (loopback is automatic). |
| SOCKS5 proxy has no effect | Plugin is disabled; Bun ignores `socks5://` in env | Select the entry in `/proxy`; do not set `socks5://` in `HTTPS_PROXY`. |
| `ECONNREFUSED 127.0.0.1:<port>` | Stale bridge or an old connection after its 30-second drain | Retry; disable/enable to restart the bridge. |
| A removed proxy comes back after restart | It is still listed in the plugin's `proxies` options | Remove it from the options block as well as from the UI. |
| Shell and service proxy settings disagree | The CLI, service and plugin are separate environment layers | While enabled, the plugin wins; restart after changing `opencode service set env`. |
| Works in TUI but not in a shell command | CLI and service have different environments | Check `opencode service status` and the CLI's own proxy variables. |
| Mutations fail and status is read-only | OpenCode is running its Node build | Use a Bun-based server. The exact `lastError` names the Node limitation. |
| Provider WebSocket traffic bypasses the proxy | `forceHttpTransport` is `false`, or another plugin changed provider transport | Keep the default `true`; see [WebSocket transport](#websocket-transport). |
| Breaks after an OpenCode upgrade | CLI and server versions differ, or the plugin API changed | Compare versions, restart, then update the checkout and dependencies. |
| A switch does not affect a response already streaming | The stream is on the old bridge during its 30-second drain | New requests use the new route; wait for the stream or start a new one. |
| No proxy is used after Disable | The startup environment itself was direct | This is correct: Disable restores startup, it does not force direct. |

Detailed causes and safe inspection commands are in
[docs/troubleshooting.md](docs/troubleshooting.md).

### Disable or remove

- **Disable routing only:** run `/proxy` and choose **Disable**, or call
  `proxy_disable`. The list and active selection are kept, and the startup
  environment is restored (direct or a system/corporate proxy).
- **Remove the plugin:** run `sh scripts/install-local.sh --remove`, or delete
  the path from `plugins` by hand, then run `opencode service restart`. Restore
  the timestamped backup if needed.

## Limitations

These are properties of the design, not bugs to report:

- **Single point of failure.** While enabled, the bridge is in the path of every
  model request. If it crashes, requests fail until the plugin reloads or you
  disable/enable it. Bridge startup failures appear in `lastError`; per-request
  tunnel errors are written to the log.
- **New connections only.** A switch affects new requests. Existing streams
  keep the old bridge for up to 30 seconds; after that they are force-closed.
  A stream longer than the grace period is interrupted.
- **One active proxy.** There is no load balancing or automatic failover between
  entries.
- **No NTLM, Kerberos, Digest or PAC.** HTTP/HTTPS proxies use Basic auth only;
  PAC files and OS proxy settings are not read.
- **No SOCKS5 UDP, `h2c` or HTTP/3.** Model traffic over TCP is covered; these
  transports are not.
- **No TLS interception.** The bridge cannot inspect or rewrite HTTPS traffic,
  by design.
- **The CLI-to-service loopback connection is not proxied.** It is excluded with
  `NO_PROXY`, and a plugin cannot change that connection.
- **Node server builds are read-only.** The plugin loads, lists and reports
  status, but mutations and live switching fail with the exact Node error in
  [Requirements](#requirements).
- **Provider WebSocket transport is disabled by default.** Setting
  `forceHttpTransport: false` lets native WebSocket bypass the proxy.
- **Restart required after install or upgrade.** Plugin code loads with the
  server process; changes made through the UI do not require a restart.

## Development

Development requires Node.js 20 or newer. The plugin has no runtime npm imports.

```bash
npm install
npm run typecheck
npm test
npm run test:unit
```

The integration suite can exercise a real SOCKS5 proxy:

```bash
OPencode_PROXY_TEST_SOCKS=socks5://127.0.0.1:1080 npm run test:integration
```

The end-to-end suite (`npm run test:e2e`) drives a real `opencode serve` through
the plugin: against an isolated `HOME`, it adds proxy A, runs a model request
and asserts it traversed A, switches to proxy B and asserts the route moved,
disables routing and asserts traffic goes direct, then re-enables A. It needs an
installed `opencode` binary (`OPENCODE_BIN` overrides discovery).

Check the installer without touching your real config:

```bash
sh -n scripts/install-local.sh
```

See the architecture and contracts in
[`docs/architecture.md`](docs/architecture.md) and
[`src/rpc.ts`](src/rpc.ts).

## Documentation

- [Usage guide](docs/usage.md) — walkthroughs for common setups.
- [Troubleshooting](docs/troubleshooting.md) — symptoms, logs and fixes.
- [Protocol support](docs/protocol-support.md) — exact CONNECT, HTTP, WebSocket,
  auth, DNS and IPv6 behavior.
- [Architecture](docs/architecture.md) — internal design and data flow.
- [Example configuration](examples/opencode.jsonc) — two proxies plus a custom
  provider.
- [Installer](scripts/install-local.sh) — dry run, `--write`, `--remove`.
