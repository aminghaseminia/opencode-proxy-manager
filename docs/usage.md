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

The examples below use placeholders:

- `proxy.example.com` — your proxy host.
- `username` / `password` — replace them and percent-encode reserved
  characters.
- `px_...` — an ID returned by `proxy_status`; do not type it literally.

## Add your first proxy

### From the TUI

1. Type `/proxy`.
2. Choose **Add proxy**.
3. Enter a URL. A bare `host:port` is treated as `http://host:port`.
4. Give it a short name, for example `corp-web`.
5. Save.
6. Select the entry and choose **Use** (or **Enable** if it is already active).
7. Choose **Test** and accept the default probe, or enter a target such as
   `api.openai.com:443`.

A successful test reports `ok` and a latency. Routing is not changed by the
test; use **Use** or **Enable** to route traffic.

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
entry is stored but traffic stays direct until you call `proxy_use` or
`proxy_enable`.

### What "enabled" means

When routing is enabled, OpenCode's server environment points at the loopback
bridge:

```text
HTTP_PROXY=http://opencode:<random>@127.0.0.1:<port>
HTTPS_PROXY=http://opencode:<random>@127.0.0.1:<port>
```

The bridge then connects to the selected upstream. You do not set these
variables yourself; the plugin owns them while it is enabled.

## Switch proxies

1. `/proxy` → select another entry → **Use**.
2. Or call:

```jsonc
// proxy_use
{ "id": "px_..." }
```

The switch is immediate for new requests:

- A new model request opens a connection through the newly selected proxy.
- A response that is already streaming finishes on the old route.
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

- stops the bridge;
- clears the proxy variables the plugin set;
- restores the `NO_PROXY` value captured when the plugin loaded;
- keeps the proxy list and the active selection.

The next request goes direct (or through whatever proxy environment was present
before the plugin started). Re-enable later with **Enable** or `proxy_use`.

Disabling is not the same as removing. To remove a single entry, use **Remove**
or `proxy_remove`; to unload the plugin entirely, see
[Disable or remove](../README.md#disable-or-remove).

## Test a proxy

`proxy_test` opens a connection through the selected (or specified) proxy to a
`host:port` target. It does not send a model request and does not change the
active route.

```jsonc
// Test the active proxy against the default probe
{ "target": "api.openai.com:443" }
```

```jsonc
// Test a specific entry against an internal gateway
{
  "id": "px_...",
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

The probe checks TCP reachability through the proxy. It does not send a model
request or perform a WebSocket handshake, so it does not prove that a full
provider request will succeed. If the probe passes but model requests fail,
check the certificate and upstream logs; see
[Troubleshooting](troubleshooting.md).

Change the default probe in the plugin options (`probe`) or let the TUI prompt
for a target.

## Use it from agent chat

The `proxy_*` tools are ordinary OpenCode tools. A typical conversation:

```text
You: Switch to the "ssh-socks" proxy and test api.anthropic.com:443.

Agent: (calls proxy_status to find the ID, then proxy_use, then proxy_test)
       Switched to ssh-socks (socks5h://127.0.0.1:1080). The test to
       api.anthropic.com:443 succeeded in 84 ms.
```

Useful prompts:

- "List my proxies and show which one is active."
- "Add this corporate proxy, but do not enable it yet."
- "Test the active proxy against `api.openai.com:443`."
- "Disable the proxy and tell me if traffic is direct."
- "Add `host.docker.internal` to NO_PROXY."

The agent needs the entry ID for update, remove and use. It gets IDs from
`proxy_status`; `proxy_enable` can use the current active entry without an ID.
Tools return masked URLs, so credentials are not echoed into the chat.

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
        "debug": false
      }
    }
  ]
}
```

Rules to remember:

- `active` is matched against the entry **name**, not the ID.
- `proxies` entries are `{ "name": "...", "url": "..." }`.
- `enabled: true` starts routing after the initial load. If `active` is missing
  or does not match, the plugin cannot enable routing and reports the problem in
  `lastError`.
- The loopback entries `127.0.0.1`, `localhost` and `::1` are always added to
  `NO_PROXY`; you only provide extra hosts.
- `debug: true` adds lifecycle detail to the log. Credentials and bodies are
  still masked.

**Options are bootstrap values.** They seed the state on the first load. After
that, the state stored by OpenCode is authoritative: changes made in `/proxy` or
through tools win. Editing the options block later does not overwrite an
existing selection. To change a running installation, use the UI or tools.

The complete commented example is
[`examples/opencode.jsonc`](../examples/opencode.jsonc).

## Multiple profiles

The manager supports multiple named entries, but only one is active at a time.
Think of them as profiles:

```text
corp-web    http://proxy.example.com:8080
ssh-socks   socks5h://127.0.0.1:1080
home        http://192.0.2.10:3128
```

Give each a distinct `name`; names are how options select an entry, while tools
use IDs. Switch with **Use** or `proxy_use`. The change applies to all providers
and all new requests.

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

Add the extra host with `/proxy` → **Edit NO_PROXY**, or:

```jsonc
// proxy_set_no_proxy
{
  "value": "localhost,.internal.example.com,host.docker.internal,workstation.local"
}
```

Then verify with `/proxy-status`: the `noProxy` field should include your host.
Make a request to the local model. If it fails only while the proxy is enabled,
the host is probably still going through the proxy.

Do not use `NO_PROXY=*` as a shortcut. It bypasses every destination, including
the remote providers you wanted to proxy, and it hides mistakes instead of
fixing them.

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

Steps:

1. Start the SSH tunnel.
2. `/proxy` → **Add proxy** → `socks5h://127.0.0.1:1080` → name it `ssh-socks`.
3. Test against `api.openai.com:443`.
4. **Use** the entry.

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
- **Ports are not part of the match.** Add `llm.internal.example.com`, not
  `llm.internal.example.com:8000`.
- **`*` is a blunt instrument.** Avoid it; it bypasses every destination.
- **The list is global.** It applies to every proxy entry. Update it when you
  switch between networks with different local services.
- **Matching happens before DNS.** A name in `NO_PROXY` is checked as written;
  an IP address in `NO_PROXY` will not match a request that used a hostname.

Set the list from the TUI (`/proxy` → **Edit NO_PROXY**) or with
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
