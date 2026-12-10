# opencode-proxy-manager

A plugin for [OpenCode](https://opencode.ai) that adds a proxy manager for **all**
model providers: the built-in catalog providers and any custom provider you
added. It supports HTTP, HTTPS (web) and SOCKS5 proxies, can enable, disable and
switch them without restarting OpenCode, and exposes the manager through a
`/proxy` command, the command palette, and agent tools.

> Status: work in progress. The architecture and API contracts are in
> [`docs/architecture.md`](docs/architecture.md).

## Why a local bridge?

OpenCode already honors `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` for provider
traffic. Bun reads those variables on every request, so an HTTP(S) proxy can be
switched live by changing the environment. Bun does **not** support
`socks5://` proxy URLs.

The plugin therefore owns a small loopback HTTP proxy. OpenCode is pointed at
that bridge with `HTTP(S)_PROXY`; the bridge forwards each connection through the
selected upstream (HTTP, HTTPS or SOCKS5). Switching proxies restarts the bridge
on a new loopback port and updates the environment, so new model requests use the
new route immediately while in-flight streams finish on the old one.

## Planned capabilities

- Add, edit, remove, enable, disable and switch proxies.
- HTTP, HTTPS ("web") and SOCKS5/SOCKS5H upstreams, with basic auth.
- Works for catalog and user-defined providers because it operates below the
  provider layer.
- Credentials are never printed; tool and UI output mask them.
- Loopback bypass (`NO_PROXY`) is preserved so local servers such as Ollama,
  LM Studio and vLLM keep working.
- Local bridge binds to `127.0.0.1` and requires a random per-run password, so
  other local processes cannot silently use it.

## Install (after the plugin is finished)

Add the local plugin to `~/.config/opencode/opencode.json`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/Users/amin/Projects/opencode-proxy-manager"]
}
```

Then restart the background service once so it loads the plugin:

```bash
opencode service restart
```

Use `/proxy` in the TUI, or ask the agent to use the `proxy_*` tools.

## Development

```bash
npm install
npm run typecheck
npm test
```

The integration suite can exercise a real SOCKS5 proxy:

```bash
OPencode_PROXY_TEST_SOCKS=socks5://127.0.0.1:1080 npm run test:integration
```

## Limitations

- A plugin cannot change the proxy of the OpenCode **CLI ↔ service** loopback
  connection, and that is already excluded with `NO_PROXY`.
- Switching affects new connections. In-flight model streams continue on the
  previous route.
- Native WebSocket provider transport is covered because the bridge is a
  standard HTTP proxy; OpenCode's WebSocket path uses the same proxy variables.
- If OpenCode is started with a system proxy in its environment, disabling the
  plugin restores that startup value. While enabled, the plugin's selection
  wins.
