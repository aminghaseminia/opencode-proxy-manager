# Usage guide

This guide walks through the common setups. For the full option and tool
reference, see the [README](../README.md). For failures, see
[Troubleshooting](troubleshooting.md).

## Before you start

Confirm the plugin is loaded:

```bash
opencode --version          # 2.2.0 or newer
opencode service status
opencode api get /api/info  # the server answers
```

In the TUI, `/proxy` should open the manager and `/proxy-status` should print a
state. If neither exists, the server has not loaded the plugin; see
[the plugin is not listed](troubleshooting.md#the-plugin-is-not-listed).

If `proxy_status` reports `Live proxy switching requires the Bun-based OpenCode
server (Node builds are not supported).`, the plugin is in read-only mode. The
list and status work, but mutations fail. Start OpenCode with its Bun-based
server for live switching.

The examples below use placeholders:

- `proxy.example.com` — your proxy host.
- `username` / `password` — replace them and percent-encode reserved
  characters.
- `corp-web` or a UUID — a proxy reference. Tool arguments named `id` accept a
  proxy ID, name, or exact URL; names are easier to type.

Runtime installation is not required: the plugin has no runtime npm imports and
OpenCode can load it without `node_modules`. `npm install` is only for
development, type checking and tests.

## Add your first proxy

### From the TUI

1. Type `/proxy`.
2. Choose **Add proxy…**.
3. Enter an optional name. Leave it blank to use `host:port`.
4. Enter a URL. A bare `host:port` is treated as `http://host:port`.
5. Confirm **Use it now** to select and enable it. Choosing **Not now** only
   stores the entry.
6. Choose **Test active proxy** to check it against the configured probe.

The menu has no separate "save" or "enable" step: selecting a proxy uses it and
enables routing. To test a different target, use the `proxy_test` tool (see
below); the TUI test always uses the active proxy and the configured probe.

### From an agent chat

Ask the agent to call the tool, or make the call yourself if your client exposes
tools:

```text
Add http://proxy.example.com:8080 as "corp-web", test it against
api.openai.com:443, and if it works, make it active.
```

The equivalent calls are:

```jsonc
// proxy_add
{
  "url": "http://proxy.example.com:8080",
  "name": "corp-web",
  "use": true
}
```

```jsonc
// proxy_test
{
  "target": "api.openai.com:443"
}
```

`proxy_add` with `use: true` selects and enables the entry. Without `use`, the
entry is stored but traffic does not change. Select it later with `proxy_use`,
or call `proxy_enable` with its name to select and enable it.

### What "enabled" means

When routing is enabled, OpenCode's server environment points at the loopback
bridge:

```text
HTTP_PROXY=http://opencode:<random>@127.0.0.1:<port>
HTTPS_PROXY=http://opencode:<random>@127.0.0.1:<port>
```

The bridge then connects to the selected upstream. You do not set these
variables yourself; the plugin owns them while it is enabled.

Disabling is not a force-direct switch. The manager restores the exact proxy
variables captured when OpenCode started, which may be direct **or** a
system/corporate proxy.

## WebSocket transport

Bun's native WebSocket client does not read `HTTP_PROXY` or `HTTPS_PROXY`. A
provider that used native WebSocket would bypass the bridge even while
`proxy_status` said it was enabled.

To prevent that, `forceHttpTransport` defaults to `true`. While the plugin is
loaded, it registers a provider transform that sets
`settings.transport = "http"` on every provider. Providers then use HTTP fetch,
which honors the proxy environment. The transform is in memory, scoped to the
plugin lifetime, and removed when the plugin unloads. It stays applied while the
plugin is loaded even if proxying is disabled; disabling routing does not restore
provider WebSocket transport.

Tradeoff:

- **`true` (default):** provider WebSocket is disabled. A feature that only
  works over native WebSocket may fall back to HTTP or be unavailable.
- **`false`:** providers may use WebSocket again, and that traffic bypasses the
  proxy. Only use it when you accept the bypass or know the providers do not use
  WebSocket.

The bridge itself supports WSS over `CONNECT` and plain `ws://` upgrades for
clients that honor proxy settings. That does not change OpenCode's provider
transport choice. See [Protocol support](protocol-support.md#websocket).

## Switch proxies

1. `/proxy` → select another entry. Selecting it makes it active and enables
   routing.
2. Or call:

```jsonc
// proxy_use
{ "id": "corp-web" }
```

The switch is immediate for new requests:

- A new model request opens a connection through the newly selected proxy.
- The environment is updated before the old bridge starts draining.
- An existing response keeps using the old bridge for up to **30 seconds**.
  After that the old bridge and its remaining connections are force-closed; a
  stream that needs longer is interrupted.
- The bridge restarts on a new loopback port, so Bun cannot reuse a pooled
  connection from the previous route.

If the new bridge fails to start, the previous route is restored and
`proxy_status` reports the reason in `lastError`. Traffic is not left pointing
at a dead port.

## Disable routing

Choose **Disable** in `/proxy`, or call:

```jsonc
// proxy_disable
{}
```

Disabling:

- stops the bridge from accepting new connections;
- restores the exact proxy environment captured when OpenCode started. That
  may be a direct connection or a system/corporate proxy;
- lets the old bridge drain existing streams for up to 30 seconds;
- keeps the proxy list and the active selection.

The next request uses the startup route, **not necessarily a direct
connection**. If OpenCode started behind a corporate proxy, disabling this
plugin restores that proxy. Re-enable later by selecting the entry in `/proxy`
or calling `proxy_use`.

Disabling is not the same as removing. To remove a single entry, use **Remove**
or `proxy_remove`; to unload the plugin entirely, see
[Disable or remove](../README.md#disable-or-remove).

## Test a proxy

`proxy_test` opens a tunnel through the selected (or specified) proxy to a
`host:port` target. For HTTP/HTTPS proxies it issues `CONNECT`; for SOCKS5 it
performs the handshake. It does not send an HTTP or model request and does not
change the active route.

```jsonc
// Test the active proxy against the default probe
{ "target": "api.openai.com:443" }
```

```jsonc
// Test a specific entry against an internal gateway
{
  "id": "corp-web",
  "target": "llm.internal.example.com:443"
}
```

The result has four fields:

| Field | Meaning |
| --- | --- |
| `ok` | The tunnel was established. |
| `target` | The `host:port` that was tested. |
| `latencyMs` | Time to establish the connection, or `null` on failure. |
| `error` | A short error, or `null` on success. |

The probe checks that the proxy accepts a `CONNECT` tunnel or SOCKS5 handshake
to the target. It does not send an HTTP or model request or perform a WebSocket
handshake, so it does not prove that a full provider request will succeed. If
the probe passes but model requests fail, check the certificate and upstream
logs; see [Troubleshooting](troubleshooting.md).

The TUI **Test active proxy** action always uses the active proxy and the
configured probe. Use the `proxy_test` tool when you need a different entry or
target.

## Use it from agent chat

The `proxy_*` tools are ordinary OpenCode tools. A typical conversation:

```text
You: Switch to the "ssh-socks" proxy and test api.anthropic.com:443.

Agent: (calls proxy_use with "ssh-socks", then proxy_test)
       Switched to ssh-socks (socks5h://127.0.0.1:1080). The test to
       api.anthropic.com:443 succeeded in 84 ms.
```

Useful prompts:

- "List my proxies and show which one is active."
- "Add this corporate proxy, but do not enable it yet."
- "Test the active proxy against `api.openai.com:443`."
- "Disable the proxy and tell me which startup environment was restored."
- "Add `host.docker.internal` to NO_PROXY."

Tool arguments accept a proxy ID, name or exact URL, so the agent can use the
name from the list. IDs come from `proxy_status` or `proxy_list`. Tools return
masked URLs, so credentials are not echoed into the chat.

If you do not want an agent to change network settings, restrict the tools with
OpenCode permissions or policies. A user who can run the tools can redirect all
model traffic.

## Bootstrap with plugin options

Use plugin options when you want a machine to start with proxies already
configured, for example in a provisioning script or a shared team config.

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

Rules to remember:

- `active` is matched against a name, ID or exact URL, but it only takes effect
  when no active selection exists or on the first run.
- `proxies` entries are `{ "name": "...", "url": "..." }`; `name` is optional.
- Entries from `proxies` are added on every load when their URL is not already
  saved. Removing one in `/proxy` brings it back on the next restart unless you
  also remove it from the options.
- `enabled`, `noProxy` and `probe` are applied only while the stored proxy list
  is empty. Once you have saved an entry, change them in `/proxy` or with tools.
- The loopback entries `127.0.0.1`, `localhost` and `::1` are always added to
  `NO_PROXY`; you only provide extra hosts.
- `forceHttpTransport` defaults to `true` and keeps every provider on the HTTP
  transport so WebSocket cannot bypass the proxy. Setting it to `false`
  reintroduces that bypass.
- `debug: true` adds lifecycle detail to the log. Credentials and bodies are
  still masked.

If `enabled: true` is set but `active` does not match and nothing is active, the
plugin stays disabled. Check `proxy_status` rather than assuming the option was
applied.

`enabled: false` does not force a direct connection. It leaves the manager
inactive and, when previously active, restores the exact startup environment
(direct or a system/corporate proxy). The complete commented example is
[`examples/opencode.jsonc`](../examples/opencode.jsonc).

## Multiple profiles

The manager supports multiple named entries, but only one is active at a time.
Think of them as profiles:

```text
corp-web    http://proxy.example.com:8080
ssh-socks   socks5h://127.0.0.1:1080
home        http://192.0.2.10:3128
```

Give each a distinct `name`. Options and tools can both refer to a name; tools
also accept an ID or the exact URL. Select an entry in `/proxy`, or call
`proxy_use` with its name. The change applies to all providers and all new
requests.

Two limits are worth knowing:

- The `NO_PROXY` list is global, not per entry. If two profiles need different
  bypass lists, update `NO_PROXY` when you switch (via the TUI or
  `proxy_set_no_proxy`).
- There is no automatic failover. If the active proxy is down, select another
  entry; the manager does not try the others for you.

You can keep several entries configured while routing is disabled, then enable
the one you need when you connect to a particular network.

## Local model servers

Local providers should stay direct. The plugin always adds `127.0.0.1`,
`localhost` and `::1` to `NO_PROXY`, so the usual loopback setups work without
extra configuration:

| Server | Typical base URL | Bypass needed |
| --- | --- | --- |
| Ollama | `http://127.0.0.1:11434/v1` | None; loopback is automatic. |
| LM Studio | `http://127.0.0.1:1234/v1` | None; loopback is automatic. |
| vLLM | `http://127.0.0.1:8000/v1` | None; loopback is automatic. |
| Docker-hosted server | `http://host.docker.internal:11434/v1` | Add `host.docker.internal`. |
| LAN server | `http://192.0.2.50:8000/v1` | Add `192.0.2.50` or its hostname. |
| mDNS server | `http://workstation.local:8000/v1` | Add `workstation.local`. |

Add the extra host with `/proxy` → **Set NO_PROXY…**, or:

```jsonc
// proxy_set_no_proxy
{
  "value": "localhost,.internal.example.com,host.docker.internal,workstation.local"
}
```

Then verify with the `proxy_status` tool: the `NO_PROXY` line should include
your host. Make a request to the local model. If it fails only while the proxy is
enabled, the host is probably still going through the proxy.

Avoid `NO_PROXY=*`. When a runtime interprets it as "bypass everything", it
defeats the proxy, including the remote providers you wanted to proxy, and it
hides mistakes instead of fixing them.

## Corporate proxy with authentication

A typical authenticated HTTP proxy:

```text
http://username:password@proxy.example.com:8080
```

If the password contains `@`, `:`, `/`, `#`, `?`, `%` or a space, percent-encode
it:

| Character | Encoding |
| --- | --- |
| `@` | `%40` |
| `:` | `%3A` |
| `/` | `%2F` |
| `#` | `%23` |
| `?` | `%3F` |
| `%` | `%25` |
| space | `%20` |

For a domain account, encode the backslash:

```text
http://DOMAIN%5Cusername:password@proxy.example.com:8080
```

Add it as an entry, test it against a provider host, then enable it:

```jsonc
// proxy_add
{
  "url": "http://DOMAIN%5Cusername:password@proxy.example.com:8080",
  "name": "corp-web",
  "use": true
}
```

```jsonc
// proxy_test
{ "target": "api.anthropic.com:443" }
```

If the test returns `407`, the proxy rejected the credentials. Check the
username, the encoded password and whether the proxy expects a different
authentication scheme.

### NTLM and Kerberos

The plugin sends HTTP Basic authentication only. It cannot answer an NTLM,
Negotiate or Kerberos challenge. If your corporate proxy requires one of those,
run a local helper that performs the negotiation and exposes a Basic or SOCKS5
endpoint on loopback, then add that helper as the proxy entry. A common pattern
is:

```text
OpenCode → bridge → 127.0.0.1:<helper> → corporate NTLM proxy → provider
```

The helper is outside this plugin; the plugin only needs its Basic or SOCKS5
credentials.

### TLS inspection and private CAs

Many corporate proxies and antivirus products replace TLS certificates. OpenCode
will reject the replacement certificate unless it trusts the inspection CA.

1. Export the inspection CA as a PEM file.
2. Point the **service** at it and restart:

```bash
opencode service set env NODE_EXTRA_CA_CERTS /etc/company/ca.pem
opencode service restart
```

`NODE_EXTRA_CA_CERTS` is read when the process starts, so the restart is
required. Do not disable certificate verification to work around this.

If only the TLS connection **to the proxy** uses a private CA (for an
`https://` proxy URL), the same variable covers it because the bridge validates
the proxy certificate with the same runtime trust store.

## SOCKS5 example

A common setup is an SSH dynamic-forward tunnel:

```bash
ssh -N -D 1080 user@jump.example.com
```

Keep that command running, then add:

```text
socks5h://127.0.0.1:1080
```

Use `socks5h` when the jump host should resolve provider hostnames. Use
`socks5` when your local machine should resolve them first.

With authentication:

```text
socks5h://username:password@127.0.0.1:1080
```

A trailing slash is optional: `socks5://host:port` and
`socks5h://host:port` are both accepted. A path or query is still rejected.

Steps:

1. Start the SSH tunnel.
2. `/proxy` → **Add proxy** → `socks5h://127.0.0.1:1080` → name it `ssh-socks`.
3. Test against `api.openai.com:443`.
4. Select the entry to make it active.

Why the plugin is needed: if you set `HTTPS_PROXY=socks5h://...` in the service
environment, Bun ignores the SOCKS URL. The plugin's bridge speaks SOCKS5 to the
upstream and exposes an HTTP proxy to OpenCode. Keep the plugin enabled; do not
also set a SOCKS URL in `HTTPS_PROXY`.

If the tunnel dies, requests fail with a connection error until the tunnel is
back or you switch to another entry. The plugin does not restart your SSH
process.

SOCKS5 UDP association is not implemented. Model APIs use TCP, so this is
normally invisible, but applications that rely on UDP over the same proxy will
not work.

## NO_PROXY patterns

`NO_PROXY` is a comma-separated list of hosts that should connect directly.
Spaces around entries are optional and ignored by most implementations, but
keeping the list compact avoids surprises.

Examples:

```text
localhost,127.0.0.1,::1
```

The three loopback entries above are always added by the plugin.

```text
localhost,.internal.example.com,host.docker.internal
```

- `.internal.example.com` covers subdomains such as
  `llm.internal.example.com`. Add the bare domain too if you need it:
  `internal.example.com,.internal.example.com`.
- `host.docker.internal` is the usual Docker Desktop host name.
- Exact IP addresses work for LAN servers: `192.0.2.50`.

```text
localhost,.corp.example.com,10.0.0.5,workstation.local
```

Guidance:

- **Use hostnames, not CIDR ranges.** `10.0.0.0/8` is not reliably interpreted
  as a network range. List the hosts you actually use.
- **List hosts without ports.** Common `NO_PROXY` implementations match
  hostnames, not `host:port` pairs. Add `llm.internal.example.com`, not
  `llm.internal.example.com:8000`.
- **`*` is a blunt instrument.** Avoid it. When a runtime treats it as "all",
  it bypasses every destination and hides mistakes.
- **The list is global.** It applies to every proxy entry. Update it when you
  switch between networks with different local services.
- **Matching happens before DNS.** A name in `NO_PROXY` is checked as written;
  an IP address in `NO_PROXY` will not match a request that used a hostname.

Set the list from the TUI (`/proxy` → **Set NO_PROXY…**) or with
`proxy_set_no_proxy`. The effective list, including the automatic loopback
entries, is shown in `proxy_status`.

## Choosing a scheme quickly

| Situation | Use |
| --- | --- |
| Corporate HTTP proxy, HTTPS providers | `http://proxy.example.com:8080` |
| Corporate proxy that requires TLS to the proxy itself | `https://proxy.example.com:8443` |
| SSH dynamic tunnel, remote DNS | `socks5h://127.0.0.1:1080` |
| SSH dynamic tunnel, local DNS | `socks5://127.0.0.1:1080` |
| Proxy with Basic auth | Put `username:password@` in the URL. |
| Proxy with NTLM/Kerberos | A local helper in front; see above. |

For exact protocol behavior, including WebSocket, HTTP/2, IPv6 and DNS, see
[Protocol support](protocol-support.md).
