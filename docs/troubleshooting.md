# Troubleshooting

Start with the state, not with the network. The plugin reports startup and
configuration failures in `proxy_status`, and the OpenCode log records
request-time tunnel errors and load failures that the TUI cannot show.

## First checks

Run these in a terminal:

```bash
opencode --version
opencode service status
opencode api get /api/info
```

- `opencode --version` is the CLI version.
- `opencode service status` prints the background server URL. If nothing is
  running, start it with `opencode service start`.
- `opencode api get /api/info` proves the CLI can reach the server. The response
  also contains the **server** version, which can differ from the CLI version
  after an upgrade.

Then open `/proxy` to see the saved entries and the active marker, or ask the
agent to call `proxy_status` for the full state. The fields that matter most in
that tool's output:

| Field | What to check |
| --- | --- |
| `enabled` | Should be `true` when you expect proxying. |
| `active` | Should be the entry you selected; `url` is masked. |
| `bridgePort` | A number means the bridge is listening. `null` means it is stopped. |
| `noProxy` | Should contain your local hosts plus the automatic loopback entries. |
| `lastError` | The most recent manager operation or bridge-start failure. Per-request tunnel errors are in the log. |

If `enabled` is `true` but `bridgePort` is `null`, the bridge is not actually in
the path. Disable and re-enable the proxy, or restart the service if that does
not recover it. The compact `/proxy-status` line shows enabled state, active
proxy and host only; use `proxy_status` when you need the bridge port or error.

## Symptom table

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| `/proxy` is not available | The server did not load the plugin, or the TUI part is missing | Check the config path, restart the service, inspect the log. |
| `proxy_status` says enabled but requests go direct | The bridge is not listening, or another plugin overwrote the variables | Check `bridgePort` and `lastError`, then disable/enable or restart. |
| `407 Proxy Authentication Required` | Missing, wrong or unencoded upstream credentials; unsupported auth scheme | Add `user:password@`, percent-encode, confirm the proxy uses Basic, and run `proxy_test`. |
| `502` after credentials were added | The upstream proxy answered `407` to `CONNECT` | Run `proxy_test`; it reports the 407 reason explicitly. |
| `ECONNREFUSED 127.0.0.1:<port>` | The bridge is no longer listening, often after a reload or crash | Retry; disable/enable; restart the service. |
| `ECONNREFUSED <proxy host>:<port>` | The upstream proxy is down or the port is wrong | Start the proxy or correct the entry. |
| SOCKS5 authentication failure | Wrong username/password, or the server expects a different method | Check the URL, encoding and server ACL; retry with `proxy_test`. |
| `self signed certificate in certificate chain` | TLS inspection or a private CA | Set `NODE_EXTRA_CA_CERTS` for the service and restart. Do not disable verification. |
| Local Ollama/LM Studio/vLLM requests fail only with the proxy on | The local host is not in `NO_PROXY` | Add the hostname; loopback is automatic, LAN and Docker names are not. |
| A switch appears to have no effect | The old stream is still finishing, or the request reused an established connection | Wait for the stream, then retry with a new request. |
| TUI works but an agent tool does not | The tool call failed, or the agent lacks tool permission | Call `proxy_status` first; check tool permissions. |
| Everything breaks after an OpenCode upgrade | CLI and server versions differ, or the plugin needs an update | Restart the service, update the checkout, reinstall dependencies. |
| A removed proxy comes back after restart | It is still listed in the plugin's `proxies` options | Remove it from the options block as well as from the UI. |
| The installer refuses to edit the config | The file is JSONC or invalid JSON | Remove comments or edit by hand; the installer only rewrites strict JSON. |

## The plugin is not listed

If `/proxy` and `/proxy-status` do not exist, the server never loaded the plugin.

1. Confirm the entry in `~/.config/opencode/opencode.json` points at the real
   checkout. The path must be absolute and must contain `package.json`:

   ```bash
   ls /absolute/path/to/opencode-proxy-manager/package.json
   ```

2. Use the installer to see the exact expected snippet:

   ```bash
   sh scripts/install-local.sh
   ```

3. Restart the server so the server part loads:

   ```bash
   opencode service restart
   ```

4. Check the log for a load error:

   ```bash
   tail -n 200 ~/.local/share/opencode/log/opencode.log
   ```

   Look for the plugin path, `plugin`, `proxy`, `ERR_MODULE_NOT_FOUND`,
   `Cannot find module` or a schema validation error.

Common causes:

- The config is in a project-local `.opencode/opencode.json` instead of the
  global file. For a machine-wide install, use the global config.
- The plugin directory has no `node_modules` and the runtime dependency cannot
  be resolved. Run `npm install --omit=dev` in the checkout.
- The checkout was moved after it was added. Re-run the installer.
- OpenCode is older than v2.2.0, or the server part crashed during setup.
- You edited `opencode.jsonc` with comments. OpenCode accepts JSONC, but the
  install script does not; edit that file by hand.

If the server part loads but the TUI commands are missing, the package's `./tui`
export is not loading. Check that `src/tui.ts` exists and that `package.json`
exports it, then restart OpenCode. The TUI part loads alongside the server part.

## Enabled but traffic is direct

Check these in order:

1. **The bridge port is `null`.** Ask for `proxy_status`. The bridge is not
   running, or failed to start. Disable and enable again; read `lastError` if it
   stays null.
2. **`lastError` names a recent failure.** The manager restores the previous
   route when a bridge start fails. Fix the upstream and try again.
3. **Another plugin or a service restart changed the environment.** Plugins that
   also set `HTTP_PROXY` can overwrite this one. Check the log for other network
   plugins, then disable/enable this one to reapply.
4. **You are looking at a different server.** `--standalone`, `serve`, and the
   managed background service are separate processes. A proxy enabled in one is
   not enabled in another.

Per-request tunnel failures (for example, an upstream proxy going down after the
bridge started) are not written to `lastError`; the bridge logs them. Use
`proxy_test` and the log for those.

The CLI-to-service connection is never proxied. OpenCode adds `127.0.0.1`,
`localhost` and `::1` to `NO_PROXY`, and the plugin adds them again. That is why
`opencode api get /api/info` can succeed while model traffic is failing; they use
different paths.

## Service environment versus plugin

There are three layers:

| Layer | Who sets it | Effect |
| --- | --- | --- |
| Shell environment | Your shell, before `opencode` starts | Applies to the CLI and to a service started from that shell. |
| Managed service environment | `opencode service set env` | Persisted for the background service; the CLI does not inherit it. |
| Plugin state | `/proxy`, tools, plugin options | Applied inside the server while the plugin is enabled. |

Rules:

- While the plugin is enabled, its selection wins over `HTTP_PROXY` and
  `HTTPS_PROXY` in the service environment.
- On disable or plugin unload, the plugin restores the environment it captured
  at startup, including the original `NO_PROXY`.
- Changing the managed service environment while the plugin is loaded does not
  update the plugin's captured values. Restart the service after changing them.
- If the service environment contains `HTTPS_PROXY=socks5://...`, Bun ignores
  it. The plugin's bridge is what makes SOCKS5 work. Do not set a SOCKS URL in
  the service environment and expect it to work without the plugin.

### Safe environment inspection

`opencode service get env` prints persisted values, **including credentials**.
Do not paste its raw output into a chat, issue or screenshot. To check only
whether a key is present:

```bash
opencode service get env | grep -q 'HTTPS_PROXY' \
  && echo 'HTTPS_PROXY is set' \
  || echo 'HTTPS_PROXY is not set'
```

To inspect the CLI shell environment with credentials masked:

```bash
env | grep -iE '^(http|https|all|no)_proxy=' \
  | sed -E 's#(://)[^/@]*@#\1***@#'
```

This still shows proxy hostnames. Review before sharing. Avoid `ps eww` and
`launchctl` dumps: they can print entire environments, including API keys and
proxy passwords.

`NODE_EXTRA_CA_CERTS` is a file path, not a secret:

```bash
printenv NODE_EXTRA_CA_CERTS
```

## 407 Proxy Authentication Required

The upstream proxy rejected the credentials.

An upstream `407` can reach you in two forms: a plain HTTP request relays the
`407`, while a `CONNECT` tunnel turns it into a `502 Bad Gateway`. In both
cases, `proxy_test` reports the 407 reason directly, so run it first if you are
unsure which form you saw.

1. Confirm the URL has `username:password@` before the host.
2. Percent-encode reserved characters. `@` must be `%40`, `:` must be `%3A`,
   and a domain backslash must be `%5C`.
3. Confirm the proxy uses HTTP Basic. The plugin sends Basic preemptively and
   cannot answer Digest, NTLM or Kerberos challenges.
4. Run `proxy_test` against a host the proxy allows. A `407` there confirms the
   credential problem before a model request is involved.

Examples:

```text
http://username:password@proxy.example.com:8080
http://DOMAIN%5Cusername:p%40ssword@proxy.example.com:8080
```

If the proxy requires NTLM/Kerberos, put a local helper in front of it that
performs the negotiation and exposes Basic or SOCKS5 on loopback. Point the
plugin at the helper. The plugin itself will not add NTLM support.

## 502, 503 and tunnel failures

A `502`/`503` usually comes from the bridge or the upstream proxy, not from the
model provider. Check:

- **Host and port** in the entry. A typo produces a connection failure, not a
  model error.
- **Proxy availability.** Is the corporate proxy or SSH tunnel running?
- **DNS at the proxy.** With `http://` and `https://`, the proxy resolves the
  destination. With `socks5h://`, the SOCKS server resolves it. With
  `socks5://`, your machine resolves it. A name that only resolves internally
  can fail in the wrong mode.
- **TLS to the proxy.** An `https://` proxy with a private CA needs
  `NODE_EXTRA_CA_CERTS`; see [Certificate errors](#certificate-errors).
- **Authentication.** A `CONNECT` `407` is returned as a `502`; `proxy_test`
  reports the upstream 407 reason. For plain HTTP, the 407 status is relayed.

Use `proxy_test` with a known-good target before retrying the model request:

```json
{ "target": "api.openai.com:443" }
```

If the test passes but a specific provider fails, the proxy may be blocking that
host or the destination may be presenting a certificate the proxy does not
accept. Check the proxy's logs.

## ECONNREFUSED and stale connections

Two different addresses mean two different problems:

- **`ECONNREFUSED 127.0.0.1:<port>`** — OpenCode is trying the bridge, but the
  bridge is not listening. This can happen after a plugin reload, a crash, or a
  switch that left an old request pointing at the old port. New requests should
  use the new port. If they do not, disable/enable or restart the service.
- **`ECONNREFUSED <proxy host>:<port>`** — the upstream proxy is down, the port
  is wrong, or a firewall is blocking it.

After a switch, an in-flight stream can keep using the old route and the old
port. That is expected: the stream finishes on the connection it started with.
A new request uses the new route. If a provider retries on the old connection,
wait for the stream to finish or start a new chat.

The bridge restarts on a new random port for every proxy change. This is
intentional: it prevents Bun's connection pool from reusing a connection
established through the previous proxy. Do not try to pin the bridge port.

## SOCKS5 problems

- **Bun ignores SOCKS URLs in the environment.** If you disable the plugin, a
  service-level `HTTPS_PROXY=socks5://...` does nothing. The plugin's bridge is
  the SOCKS client.
- **Authentication failure.** SOCKS5 uses username/password (RFC 1929). Check
  the URL, encoding and the server's allowed users. Some servers authorize by
  source IP instead.
- **DNS failure.** Try `socks5h://` if the SOCKS server can resolve internal
  names; try `socks5://` if your machine has the right DNS view. The difference
  is explained in [the README](../README.md#socks5-versus-socks5h).
- **Tunnel died.** An SSH `-D` tunnel stops when the SSH process exits. Restart
  it; the plugin does not manage it.
- **UDP fails.** SOCKS5 UDP associate is not implemented. Model APIs use TCP.

## Certificate errors

Typical messages:

```text
self signed certificate in certificate chain
SELF_SIGNED_CERT_IN_CHAIN
CERT_NOT_YET_VALID
CERT_SIGNATURE_FAILURE
```

Causes:

- A corporate proxy or antivirus performs HTTPS inspection and replaces the
  certificate.
- The destination uses a private CA.
- The system clock is wrong.
- The hostname does not match the certificate.

Fix the trust path; do not disable verification:

1. Export the inspection CA as a PEM file.
2. Make it readable by the user running the OpenCode service.
3. Persist it for the service and restart:

   ```bash
   opencode service set env NODE_EXTRA_CA_CERTS /etc/company/ca.pem
   opencode service restart
   ```

4. For `--standalone` or `serve`, export it in that process's environment
   instead:

   ```bash
   NODE_EXTRA_CA_CERTS=/etc/company/ca.pem opencode --standalone
   ```

`NODE_EXTRA_CA_CERTS` is read at process start. Setting it in a shell that does
not start the service has no effect on the service.

If the error appears only with an `https://` proxy URL, the bridge's TLS
connection to the proxy is failing validation. The same variable covers it.

Never use `NODE_TLS_REJECT_UNAUTHORIZED=0` as a fix. It disables verification
for every connection and hides the real problem.

## OpenCode update mismatch

The CLI and the background service are separate processes and can run different
versions after an upgrade:

```bash
opencode --version
opencode api get /api/info
```

If the versions differ, restart the service:

```bash
opencode service restart
```

Then update the plugin checkout and its dependencies:

```bash
cd /path/to/opencode-proxy-manager
git pull
npm install --omit=dev
opencode service restart
```

The plugin is built against `@opencode/plugin` 2.2.0 and requires OpenCode v2.2+.
A future major version can change the plugin API. If the plugin fails to load
after an upgrade, check the log for a module or schema error and look for a
compatible plugin release before changing code.

## Logs

The default log file is:

```text
~/.local/share/opencode/log/opencode.log
```

Find the actual paths on your machine with:

```bash
opencode debug paths
```

Useful commands:

```bash
tail -n 200 ~/.local/share/opencode/log/opencode.log
grep -iE 'proxy|plugin' ~/.local/share/opencode/log/opencode.log | tail -n 80
```

For a foreground server, add `--print-logs`:

```bash
opencode --standalone --print-logs
```

Notes:

- Server logs require `--standalone` when using `--print-logs`.
- Logs mask proxy credentials, but they can contain hostnames, model names and
  file paths. Review and redact before sharing.
- Request and response bodies are not logged by the plugin.

## Recover a broken configuration

If a bad edit prevents OpenCode from starting:

1. Restore the most recent backup next to the config:

   ```bash
   ls ~/.config/opencode/opencode.json.bak.*
   cp ~/.config/opencode/opencode.json.bak.YYYYMMDDHHMMSS \
      ~/.config/opencode/opencode.json
   ```

2. Restart:

   ```bash
   opencode service restart
   ```

If the plugin itself is the problem, remove it and restart:

```bash
sh /path/to/opencode-proxy-manager/scripts/install-local.sh --remove
opencode service restart
```

`--remove` creates a backup first and removes only this plugin path. It leaves
other plugins and keys alone.

To stop routing but keep the plugin installed, use **Disable** in `/proxy` or
`proxy_disable`. That is the least destructive reset and keeps your proxy list.

## What to include in a bug report

Include:

- OpenCode version from `opencode --version` and the server version from
  `opencode api get /api/info`.
- Operating system and whether you use the managed service, `--standalone`, or
  `serve`.
- Plugin commit (`git -C /path/to/opencode-proxy-manager rev-parse --short HEAD`).
- The `proxy_status` result with credentials masked.
- The exact error text and a short, redacted log excerpt.
- Whether `proxy_test` passes and which target you used.

Do not include:

- Proxy passwords or full proxy URLs with credentials.
- API keys, tokens, cookies or request/response bodies.
- Screenshots of a terminal that may contain any of the above.
