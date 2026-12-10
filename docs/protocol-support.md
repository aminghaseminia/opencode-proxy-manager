# Protocol support

This page describes exactly what the proxy manager forwards, what it leaves
alone, and what it does not support. It is intentionally narrow: the plugin is a
TCP relay for OpenCode's model traffic, not a general-purpose proxy server.

## Design in one paragraph

OpenCode is pointed at a loopback HTTP proxy (the **bridge**) with
`HTTP_PROXY`/`HTTPS_PROXY`. For HTTPS and WSS destinations the bridge accepts an
HTTP `CONNECT` request and relays bytes to the selected upstream. For plain HTTP
it relays the proxy request without inspecting the body. The bridge does not
terminate TLS for model traffic, so it cannot read prompts, responses, API keys
or response bodies. It does authenticate the local client so other local
processes cannot use the bridge anonymously.

## Support matrix

| Capability | Status | Notes |
| --- | --- | --- |
| HTTP/1.1 `CONNECT` tunnels | Supported | Used for HTTPS, WSS and any TCP target the client asks to tunnel. |
| HTTPS destinations | Supported | TLS runs end-to-end between OpenCode and the destination. |
| WSS (WebSocket over TLS) | Supported | Uses the same `CONNECT` path as HTTPS. |
| Plain HTTP forwarding | Supported | Absolute-form proxy requests are forwarded; request bodies are not inspected. |
| Plain `ws://` (HTTP Upgrade) | Not supported | `Upgrade` and `Connection` are hop-by-hop headers and are not forwarded. Use WSS. |
| Streaming responses and SSE | Supported | Bytes are streamed in both directions; responses are not buffered. |
| HTTP/2 to an HTTPS destination | Pass-through | Negotiated end-to-end inside the TLS tunnel. The bridge does not speak HTTP/2 itself. |
| HTTP/2 prior knowledge (`h2c`) | Not supported | Cleartext HTTP/2 to a proxy or destination is not implemented. |
| HTTP/3 / QUIC | Not supported | The bridge is TCP-only. Clients fall back to HTTP/2 or HTTP/1.1. |
| HTTP proxy Basic authentication | Supported | Credentials come from the proxy URL. |
| HTTPS proxy Basic authentication | Supported | The bridge connects to the proxy over TLS, then sends `CONNECT`. |
| SOCKS5 username/password authentication | Supported | RFC 1929 username/password method. |
| Digest, NTLM, Negotiate/Kerberos proxy auth | Not supported | Only Basic is sent preemptively; no challenge/response negotiation. |
| Destination client certificates (mTLS) | Pass-through | OpenCode presents them inside the tunnel; the bridge never sees the key. |
| TLS interception or inspection | Not performed | The bridge does not install a CA or rewrite certificates. |
| PAC files and OS proxy settings | Not read | Configure an explicit proxy URL instead. |
| IPv6 destination addresses | Supported | Use bracketed literals in the proxy URL or probe target. |
| IPv6 listener for the bridge | Not supported | The bridge binds to IPv4 loopback only (`127.0.0.1`). |
| SOCKS5 UDP associate | Not supported | Model traffic is TCP. |
| Unix-domain sockets | Not supported | Only TCP destinations. |
| Proxy chaining through several configured proxies | Not managed | The selected entry is one upstream hop. |
| HTTP redirects | Client-controlled | Every follow-up request goes through the same selected route. |

## `CONNECT` tunnels

The normal path for a model API is HTTPS:

```text
OpenCode ── CONNECT api.example.com:443 ──▶ bridge ──▶ upstream ──▶ api.example.com
          ◀────────── opaque TLS bytes ────────────────────────────
```

- The bridge reads the `CONNECT host:port` request, opens the upstream
  connection, returns `200 Connection Established`, and then copies bytes in
  both directions.
- It does not need to know the HTTP version inside the tunnel. HTTP/1.1, HTTP/2
  and future TLS-based protocols are opaque to it.
- The `Host` header, SNI and certificate validation are handled by OpenCode and
  the destination; the bridge does not rewrite them.
- Any TCP target requested with `CONNECT` is relayed, not only port 443. The
  plugin itself only uses this path for OpenCode's HTTPS/WSS traffic.

## Plain HTTP

For an `http://` destination, Bun sends an absolute-form request to the bridge,
for example:

```http
GET http://api.example.com/v1/models HTTP/1.1
Host: api.example.com
```

The bridge forwards the request through the selected upstream. It does not
parse JSON, inspect headers for secrets, or buffer the response. Methods with
request bodies (POST, PUT, PATCH) are relayed as a stream.

If the upstream is an HTTP proxy, the bridge uses the upstream's proxy form. If
the upstream is SOCKS5, the bridge opens a SOCKS connection to the destination
and relays the HTTP request over it.

## WebSocket

- **WSS** works because it is HTTPS with an `Upgrade` header. OpenCode tunnels
  it with `CONNECT`, and the bridge relays the encrypted stream without parsing
  WebSocket frames. This is the transport used by provider WebSocket mode.
- **Plain `ws://` is not supported through the bridge.** A plain WebSocket
  upgrade is an HTTP request whose `Upgrade` and `Connection` headers are
  hop-by-hop; the bridge does not forward those headers, so the upgrade cannot
  complete. Use a WSS endpoint.
- The connectivity test (`proxy_test`) proves that the proxy can reach a
  `host:port` target. It does not perform a WebSocket handshake.

## Authentication

### Proxy authentication

Credentials are read from the proxy URL:

```text
http://user:password@proxy.example.com:8080
https://user:password@proxy.example.com:8443
socks5://user:password@127.0.0.1:1080
socks5h://user:password@127.0.0.1:1080
```

Percent-encode reserved characters in either credential:

| Character | Encoding |
| --- | --- |
| `@` | `%40` |
| `:` | `%3A` |
| `/` | `%2F` |
| `#` | `%23` |
| `?` | `%3F` |
| `%` | `%25` |
| space | `%20` |

For HTTP and HTTPS proxies the bridge sends `Proxy-Authorization: Basic ...`
preemptively. It does not wait for a `407`, prompt for credentials, or retry with
a different scheme. On a `CONNECT` tunnel, an upstream `407` is converted to a
`502 Bad Gateway` for the model request; `proxy_test` reports the 407 reason
directly. For plain HTTP, a `407` status is relayed, but the upstream
`Proxy-Authenticate` header is treated as hop-by-hop and is not forwarded.

For SOCKS5 proxies it uses username/password authentication (RFC 1929). SOCKS5
GSSAPI authentication is not supported.

### Bridge authentication

The bridge is not open to other local processes:

- It listens on `127.0.0.1` with a random port for each run.
- It requires HTTP Basic authentication with a random password generated for
  that bridge instance.
- OpenCode receives the credentials as part of the loopback proxy URL in
  `HTTP_PROXY`/`HTTPS_PROXY`.

This is protection against accidental use by other local software. It is not a
defense against a process running as the same user, which can read the
environment or the plugin storage. See [Security](../README.md#security).

## HTTP/2 and HTTP/3

- **HTTPS + HTTP/2:** supported end-to-end. The bridge only sees encrypted
  bytes; ALPN negotiation and multiplexing happen between OpenCode and the
  destination.
- **HTTPS proxy + HTTP/2:** not required. The bridge uses a standard HTTP/1.1
  `CONNECT` request to the proxy.
- **Cleartext HTTP/2 (`h2c`):** not supported. Plain HTTP forwarding is
  HTTP/1.1.
- **HTTP/3 / QUIC:** not supported by the bridge. This is normally invisible:
  HTTPS clients negotiate HTTP/2 or HTTP/1.1 over TCP instead.

## PAC, NTLM and system proxies

- **PAC** (`Proxy Auto-Config`) files are not downloaded or evaluated. If your
  organization uses PAC, ask for the resulting proxy host and port and add it as
  a normal `http://` or `https://` entry.
- **WPAD / auto-detect** is not used.
- **OS proxy settings** (macOS Network settings, Windows Internet Options,
  GNOME settings) are not read. Only explicit plugin entries and the process
  environment matter.
- **NTLM, Negotiate and Kerberos** proxy authentication are not implemented. If
  the corporate proxy insists on them, run a local helper that performs the
  negotiation and exposes a Basic-authenticated HTTP or SOCKS5 endpoint, then
  point the plugin at that helper. The plugin will only send Basic or SOCKS5
  username/password credentials.

## IPv6

- Destination literals work in URLs and probe targets:
  `http://[2001:db8::10]:8080`, `socks5h://[2001:db8::10]:1080`,
  `[2001:db8::1]:443`.
- The bridge itself listens on `127.0.0.1` only. It is not reachable at `[::1]`.
- Loopback bypass entries always include `127.0.0.1`, `localhost` and `::1`, so
  the CLI/service loopback connection is never sent to the bridge.

## DNS behavior

DNS is the main practical difference between proxy schemes:

| Scheme | Who resolves the destination? | When to use it |
| --- | --- | --- |
| `http://` | The HTTP proxy resolves the hostname in `CONNECT` or the absolute URI. | Normal corporate web proxy. |
| `https://` | The HTTPS proxy resolves the hostname after the bridge's TLS connection to the proxy. | Corporate proxy that requires TLS to the proxy itself. |
| `socks5://` | The local machine resolves the hostname, then sends the IP address to the SOCKS server. | The local DNS view matches the server's, or you need local split DNS. |
| `socks5h://` | The SOCKS server resolves the hostname. | Remote DNS, privacy, or when the local machine cannot resolve internal names. |

`NO_PROXY` matching happens before the destination is resolved. Use hostnames in
`NO_PROXY`; IP-based bypass lists do not help if the client only has a name.

## TLS and certificates

The bridge does not perform TLS interception. Two TLS connections can exist:

1. **Bridge to an `https://` proxy** — the bridge validates the proxy's
   certificate using the runtime trust store.
2. **OpenCode to the destination** — OpenCode validates it inside the tunnel.

If either uses a private certificate authority, set `NODE_EXTRA_CA_CERTS` for the
OpenCode service process before it starts. See
[Troubleshooting](troubleshooting.md#certificate-errors).

Client certificates configured on a provider are presented end-to-end by
OpenCode. The bridge cannot see or forward them separately.

## What the bridge does not do

- It does not cache, compress, rewrite or inspect model requests or responses.
- It does not provide a forward proxy for other applications.
- It does not expose a SOCKS listener; it exposes an authenticated HTTP proxy
  listener and speaks SOCKS5 only as a client to the upstream.
- It does not load-balance or fail over between entries. Pick one active entry.
- It does not survive its own crash. While enabled, it is a single point of
  failure. Bridge startup failures appear in `lastError`; request-time tunnel
  failures are logged. Re-enable the proxy to start a new bridge.
