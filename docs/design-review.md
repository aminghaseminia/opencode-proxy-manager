# Design review: proxy protocol, security, lifecycle and compatibility

| Item | Value |
| --- | --- |
| Repository | `opencode-proxy-manager` |
| Worktree / branch | `/private/var/folders/.../proxy-worktrees/review`, `feat/review` |
| Reviewed revision | `8912e5d` (`chore: scaffold proxy manager plugin with architecture and shared contracts`) |
| Review type | Adversarial protocol and security review, before implementation |
| Date | 2026-12-10 |

> **Historical document.** This review targeted revision `8912e5d` before the
> implementation existed. Its findings drove the current design; behavior has
> since changed. Use [`README.md`](../README.md) and
> [`docs/architecture.md`](architecture.md) for current behavior, not this file.

## Verdict

**Blocked.** The architecture is directionally sound, but six blockers must be resolved
before the bridge/environment layers are implemented. The most important ones are not
stylistic: the Node build cannot do live switching at all, the environment restore model
breaks on plugin reload, the documented `NO_PROXY` strategy is defeated by Bun's
case precedence, and the disabled-state semantics contradict the README.

Several protocol invariants are also absent from the design, and the shared contracts
already contain reproducible defects (`splitHostPort` defaults everything to 443,
`parseProxy` throws on malformed percent-encoding, URL de-duplication lowercases
passwords).

No bridge, manager or environment implementation exists in this worktree. Statements
about `src/proxy/types.ts` and `src/rpc.ts` are demonstrated against the contracts;
protocol requirements are acceptance criteria that the implementation must satisfy, not
claims about code that is not present.

### Severity counts

| Severity | Count |
| --- | ---: |
| Blocker | 6 |
| High | 12 |
| Medium | 14 |
| Low | 7 |

### Top blockers

1. **B1 - Node builds cannot switch proxies**; `NODE_USE_ENV_PROXY` is startup-only and
   captures the environment before plugin setup.
2. **B2 - environment baseline is clobbered on reload/multi-instance**; a new setup
   captures the old bridge URL as its baseline.
3. **B3 - lowercase `no_proxy` wins over `NO_PROXY`**; writing only the uppercase value
   leaves the merged bypass list ineffective.
4. **B4 - "disabled" means both "restore system proxy" and "clear proxy variables"**;
   the two documents disagree.
5. **B5 - plain-HTTP and Upgrade paths lack an explicit auth/header-hygiene contract**;
   the likely failure is a loopback open proxy and leaking the bridge password upstream.
6. **B6 - `CONNECT` `head` bytes are not mentioned**; dropping the pipelined TLS
   ClientHello makes HTTPS fail intermittently or always.

## Method and empirical evidence

Reviewed:

- [`docs/architecture.md`](architecture.md)
- [`src/proxy/types.ts`](../src/proxy/types.ts)
- [`src/rpc.ts`](../src/rpc.ts)
- [`README.md`](../README.md)
- [OpenCode network documentation](https://opencode.ai/docs/network)
- [Bun fetch documentation](https://bun.com/docs/runtime/networking/fetch)

Ad-hoc probes were run outside this worktree with **Bun 1.4.4** and **Node 26.14.0**
(macOS arm64). They are not committed; this worktree's only artifact is this document.

| Probe | Runtime | Observed result | Consequence |
| --- | --- | --- | --- |
| Change `HTTP_PROXY` from proxy A to B between two `fetch("http://example.invalid")` calls | Bun 1.4.4 | A received 1 request, B received 1 | Bun re-evaluates the proxy env per request and opens a new connection. The architecture's port-change assumption holds on this version. |
| Change `HTTPS_PROXY` from A to B between HTTPS requests | Bun 1.4.4 | A got one `CONNECT`, B got one `CONNECT` | Same result for CONNECT tunnels. |
| HTTPS origin that supports HTTP/2, switch A to B | Bun 1.4.4 | New `CONNECT` went to B; B then reused its own connection | New requests move to the new route; the old route was not reused. H2-specific session behavior was not conclusively identified. |
| Local HTTP/2 origin through a mock proxy | Bun 1.4.4 | Request hung; client timed out | Local H2 fixture was inconclusive; an H2 regression test is still mandatory. |
| `NO_PROXY=example.invalid`, `no_proxy=other.invalid` | Bun 1.4.4 | Request was proxied | Non-empty lowercase `no_proxy` overrides uppercase `NO_PROXY`. |
| `NO_PROXY=other.invalid`, `no_proxy=example.invalid` | Bun 1.4.4 | Direct connection (`ENOTFOUND`) | Confirms lowercase precedence in both directions. |
| `NODE_USE_ENV_PROXY=1` with startup proxy `:9`; script changes proxy to A then B | Node 26.14.0 | Both fetches attempted `:9` (`ECONNREFUSED`); A and B received 0 | Node captures the env proxy at process start. Runtime changes are ignored. |
| Set `NODE_USE_ENV_PROXY=1` and `HTTP_PROXY` inside the script, without the startup flag | Node 26.14.0 | Direct connection, `ENOTFOUND`, 0 proxy hits | The flag cannot be enabled at runtime either. |
| Proxy URL with credentials; HTTP and CONNECT | Bun 1.4.4 | `Proxy-Authorization: Basic ...` sent preemptively on both | Bridge can require auth on first request; 407 remains needed for other clients. |
| `new WebSocket("ws://<machine-LAN-IP>:<port>")` with `HTTP_PROXY` set | Bun 1.4.4 | WebSocket opened directly; proxy `upgrade` handler received 0 requests | Bun's WebSocket client ignored `HTTP_PROXY`. |
| `new WebSocket("wss://<machine-LAN-IP>:<port>")` with `HTTPS_PROXY` set | Bun 1.4.4 | TLS WebSocket opened directly; proxy `CONNECT` handler received 0 requests | Bun's WebSocket client ignored `HTTPS_PROXY` too. |
| `new URL("http://user%zz:pass@host:8080")` then `decodeURIComponent` | Bun 1.4.4 | URL parses; decode throws `URIError` | `parseProxy` can throw after state was accepted. |
| `splitHostPort("example.com")`; `splitHostPort("http://example.com/")` | Bun 1.4.4 via `types.ts` | `443`; second throws `Invalid target` | The helper cannot be used directly for plain-HTTP absolute-form. |
| `normalizeState` with `id: "__proto__"` | Bun 1.4.4 via `types.ts` | Accepted and preserved | Safe with the current array scan; dangerous if later stored in a plain object. |

The most important conclusion from these probes: **the port-change design is validated
for Bun 1.4.4, but only for Bun.** Do not generalize it to Node or to WebSocket traffic.

---

## Blockers

### B1 - Node builds silently bypass the proxy; live switching is impossible

**Evidence**

Node's `NODE_USE_ENV_PROXY=1` and `--use-env-proxy` read `HTTP_PROXY`/`HTTPS_PROXY`/
`NO_PROXY` when the process starts and build the env-aware dispatcher from that snapshot.
Changing `process.env` in plugin `setup` is too late. The probe above shows both the
startup proxy and runtime changes being ignored. There is also no way to enable the flag
at runtime. Unless OpenCode's Node build installs its own per-request env-aware fetch
(not documented), this is a hard blocker on that build.

The official OpenCode documentation distinguishes Bun and Node builds (for example, the
client-certificate section says it "Works on the Bun and Node builds"). `README.md` claims
the manager works for "all model providers" and the architecture describes live switching
without a runtime qualification.

**Impact**

On a Node build, the plugin can report `enabled: true` and `envApplied: true` while every
provider request bypasses the proxy. That is a privacy/security failure, not just a broken
feature. On Node, even initial enable after startup does not work.

**Smallest safe fix**

1. Detect the runtime (`typeof Bun !== "undefined"`).
2. On Node, do not claim success. Add a capability field to status, for example
   `runtime: "bun" | "node"` and `capabilities.liveSwitch: boolean`, and fail `enable`
   with a clear error unless the process was started with `NODE_USE_ENV_PROXY=1` **and**
   the service is restarted with the desired proxy already in its startup environment.
   Even then, document that changing proxies requires a service restart.
3. If true Node live switching is required, it needs a different design (a process-wide
   fetch wrapper using an explicit dispatcher per request), which is not a small change.
4. Add an integration test that asserts a Node build cannot report a false `envApplied`.

**Acceptance test:** start Node without `NODE_USE_ENV_PROXY`; call `enable`; assert the
command fails with an actionable error and no provider traffic is routed through the
bridge. Repeat with the flag at startup and assert initial routing works but a switch
reports "restart required".

### B2 - Environment baseline is clobbered by reload and multiple instances

**Evidence**

`docs/architecture.md:44-53` says the environment is captured "once" and fully restored
on unload. There is no process-global ownership. The usual reload order is:

1. Instance A captures the original environment, applies bridge A.
2. Instance B starts before A's cleanup. B captures the environment **containing bridge A**.
3. A's cleanup restores the original environment.
4. B's bridge is running, but the environment no longer points at it.
   Alternatively, B's cleanup later restores bridge A's dead port.

This leaves `HTTP(S)_PROXY` pointing at a closed listener or an orphaned bridge. Every
model request fails until a manual restart.

**Impact**

Plugin hot reload, duplicate plugin registration, two projects sharing one service
process, or an unusual setup/cleanup ordering can take down all provider traffic. It can
also leave credentials from a previous proxy in the environment.

**Smallest safe fix**

Use a process-global lease, for example on
`globalThis[Symbol.for("opencode.proxy-manager.env-lease")]`:

```ts
type Lease = {
  owner: symbol
  generation: number
  baseline: Record<string, string | undefined> // first capture only
  applied: Record<string, string | undefined>  // last values written
}
```

- The first setup captures the baseline and creates the lease.
- Later setups reuse the existing baseline and take ownership with a new token.
- Cleanup restores only if the current owner token matches; otherwise it is a no-op.
- On takeover, the old instance stops accepting mutations but does not restore the env.
- Restore a key only if its current value still equals the value this instance wrote;
  otherwise leave it and report drift.

**Acceptance test:** `setup A -> setup B -> cleanup A -> cleanup B`; assert the final
environment equals the original startup snapshot and B's bridge was reachable throughout.
Also test `setup A -> cleanup A -> setup B`.

### B3 - Lowercase `no_proxy` defeats the merged `NO_PROXY` list

**Evidence**

Bun's documented rule is that it reads `NO_PROXY` when `no_proxy` is unset or empty.
The probe confirms that a non-empty lowercase `no_proxy` wins. The architecture's old
disable paragraph removed the proxy variables and restored the startup `NO_PROXY`, and
described `NO_PROXY` / `no_proxy` merging once, without specifying the precedence-safe
update.

A concrete failure: the service starts with `no_proxy=corp.example` (lowercase only).
The plugin writes only `NO_PROXY=127.0.0.1,localhost,::1,...`. Bun reads the user's
lowercase list, which lacks loopback. Local providers and the CLI/service loopback can
then be sent through the bridge.

**Impact**

Loopback and local-provider bypass can fail; requests to `localhost` may be sent through
the bridge and fail or add an unnecessary hop. This is a correctness and availability bug
with a security-flavored surprise.

**Smallest safe fix**

- Compute one merged value from the startup snapshots plus the user's `noProxy` plus
  `127.0.0.1`, `localhost`, `::1`.
- Write **both** `NO_PROXY` and `no_proxy` to that identical value.
- On disable/unload, restore each key exactly to its startup value (including "absent").
- Validate for CR/LF/NUL and cap the length (for example 8 KiB).
- If the merged list contains `*`, report a warning: no traffic will use the bridge.

**Acceptance test:** table-driven tests for upper-only, lower-only, both-different, empty,
and `*`; run against the exact Bun version OpenCode ships.

### B4 - "Disabled" has two contradictory meanings

**Evidence**

- `docs/architecture.md` (old revision): the disable paragraph removed the proxy
  variables and restored the startup `NO_PROXY`.
- `README.md:78-80`: "If OpenCode is started with a system proxy in its environment,
  disabling the plugin restores that startup value. While enabled, the plugin's selection
  wins."

These are different products. Clearing proxy variables breaks corporate users who
started OpenCode behind a system proxy. Restoring the startup value means a user cannot
use the plugin to force a direct connection while a system proxy exists.

**Impact**

Users get either a sudden loss of all provider connectivity or an inability to turn the
proxy off. The state machine and `envApplied` status cannot be implemented consistently
until this is resolved.

**Smallest safe fix**

Define these semantics explicitly in both documents and in status:

| State | Environment |
| --- | --- |
| `enabled: false` | Exact startup snapshot; the plugin is inactive. |
| `enabled: true`, active proxy | Bridge values. |
| `enabled: true`, no active proxy | Invalid; normalize to disabled and report. |
| Unload | Exact startup snapshot. |

If "direct despite a system proxy" is a product requirement, add an explicit
`mode: "startup" | "direct" | "proxy"` or a `direct` pseudo-entry. Do not overload
`enabled`.

**Acceptance test:** startup with `HTTPS_PROXY=corp:8080`; enable a proxy; disable;
assert `HTTPS_PROXY=corp:8080` again. Startup with no proxy; enable; disable; assert the
variables are absent, not empty strings.

### B5 - Plain HTTP and Upgrade paths have no auth/header-hygiene contract

**Evidence**

The architecture says the bridge "Requires HTTP Basic auth" (`docs/architecture.md:59-60`)
but then describes three different entry points: CONNECT, plain absolute-form forwarding,
and WebSockets. It does not say:

- that auth is enforced on `request`, `connect` **and** `upgrade`;
- that the client's `Proxy-Authorization` is consumed by the bridge and never forwarded;
- which hop-by-hop headers are stripped;
- how `Host`, `Content-Length`, `Transfer-Encoding` and `Connection` tokens are handled.

The likely implementation shape (auth in the CONNECT handler only, then a generic HTTP
forwarder) creates a loopback open proxy for plain HTTP and leaks the bridge password to
the upstream proxy when `Proxy-Authorization` is copied through.

**Impact**

Any local process that can reach `127.0.0.1:<port>` could use the bridge without auth for
plain HTTP. Upstream proxies would receive `Proxy-Authorization: Basic <bridge-password>`,
which is a credential disclosure and can confuse upstream auth. Header-copying bugs also
open request-smuggling paths.

**Smallest safe fix**

One authorization function used by all three handlers, plus a strict forwarding policy:

- Accept exactly one `Proxy-Authorization` header; reject duplicates or comma-joined
  values; maximum 512 bytes.
- Compare `Basic` credentials with a SHA-256 + `timingSafeEqual` comparison; return 407
  with `Proxy-Authenticate: Basic realm="opencode-proxy"` and `Connection: close`.
- On plain HTTP and Upgrade, remove `Proxy-Authorization`, `Proxy-Connection`,
  `Connection`, every header named by `Connection`, `Keep-Alive`, `TE`, `Trailer`, and
  `Upgrade` (except on the Upgrade path).
- Reject requests with both `Transfer-Encoding` and `Content-Length`, duplicate `Host`,
  or duplicate `Content-Length`.
- Set `Host` from the absolute-form authority; reject a mismatching client `Host` with
  400 rather than forwarding either value.
- Reject userinfo in the request target.

**Acceptance test:** send unauthenticated absolute-form and Upgrade requests; assert 407
and no upstream connection. Send a valid request with `Proxy-Authorization`; assert the
mock upstream never sees that header. Send `Content-Length` + `Transfer-Encoding`; assert
400 and no upstream request.

### B6 - `CONNECT` `head` bytes are not part of the design

**Evidence**

Node's HTTP server exposes `(req, socket, head)` for CONNECT. `head` contains bytes the
client pipelined after the CONNECT headers. Bun may write the TLS ClientHello immediately
after the CONNECT request, so `head` can be non-empty. The architecture says only "Handles
CONNECT tunnels" and never mentions `head`.

**Impact**

If the implementation writes `200 Connection Established` and starts piping but drops
`head`, the upstream never receives the ClientHello. TLS hangs until timeout. The bug is
packet-timing dependent, which makes it look flaky and hard to diagnose.

**Smallest safe fix**

In the CONNECT handler:

1. `client.pause()` immediately.
2. Authenticate and open the upstream route.
3. Write `HTTP/1.1 200 Connection Established\r\n\r\n` to the client.
4. If `head.length > 0`, write `head` to the upstream **before** piping.
5. Start both directions and let `pipe` resume the client.

The same rule applies to leftover bytes after the upstream proxy's CONNECT response
headers: those bytes belong to the tunnel and must be written to the client before piping.

**Acceptance test:** use a raw socket to write the CONNECT request and a TLS ClientHello
in a single `write()`. Assert the TLS handshake completes and an echo round-trip matches.
Repeat with the ClientHello split at every byte boundary.

---

## High-severity findings

### H1 - Credentials leak through errors, status and tool output

**Evidence**

- `src/proxy/types.ts:74` throws `Invalid proxy URL: ${input}`. A malformed URL such as
  `http://user:pass@host:99999` puts the password in the error.
- `src/proxy/types.ts:135-136` calls `decodeURIComponent` on URL credentials. A stored
  URL such as `http://user%zz:pass@host:8080` passes `normalizeProxyInput`, then throws
  `URIError` in `parseProxy` whenever status/UI/tool output is built.
- `src/rpc.ts` declares no error types; thrown errors can become `rpc.internal` messages
  and be surfaced to the agent/tool output.
- `lastError` is reported without a specified sanitizer.

**Impact**

Credentials can appear in TUI output, agent context, logs, crash reports or persisted
`lastError`. A malformed proxy URL can also break all status calls, making the plugin
unrecoverable from the UI.

**Smallest safe fix**

- Validate and decode userinfo in `normalizeProxyInput`; reject malformed percent-encoding
  with a fixed message that never includes the input.
- Reject a password without a username and a username containing `:` after decoding.
- Make `parseProxy` non-throwing for persisted state (return a safe error sentinel or drop
  the entry).
- Add a central `sanitizeError` that removes userinfo, query strings and base64-looking
  secrets, and use it for every RPC error, `lastError`, log line and tool output.
- Never persist a raw error string.

**Test:** a redaction snapshot over status, tool output, logs and errors for URLs with
plain, percent-encoded, IPv6 and malformed credentials.

### H2 - `splitHostPort` is wrong for plain HTTP and the absolute-form parser is underspecified

**Evidence**

`src/proxy/types.ts:220-239` defaults to port 443 in every branch. The probe shows
`splitHostPort("example.com") -> {host:"example.com", port:443}` and
`splitHostPort("http://example.com/")` throwing. If the plain-HTTP forwarder calls this
helper on a parsed URL host, `http://example.com/` is sent to port 443 instead of 80.

The helper also accepts `user@host:443` and whitespace-containing hosts, and treats an
unbracketed IPv6 string as a host with no port. These are acceptable only if the caller
validates first; the design does not say so.

**Impact**

Plain HTTP providers, OAuth metadata endpoints and some local gateways fail or connect to
the wrong port. Userinfo ambiguity can become an SSRF/confusion issue.

**Smallest safe fix**

- Add an explicit default-port parameter or a separate `parseAuthority(value, scheme)`.
- For absolute-form, use `url.protocol === "http:" ? 80 : 443`, reject `https:` targets
  (they must use CONNECT), and reject userinfo, fragments and control characters.
- Preserve the raw path/query; do not round-trip through `new URL` if it normalizes dot
  segments, unless that normalization is explicitly intended.
- Reject `Host` mismatch with the absolute-form authority.

### H3 - HTTPS upstream proxy needs SNI/cert/ALPN/Host precision

**Evidence**

The design says "TLS to the proxy, then the same" but does not define:

- `servername` must be the **proxy** host, not the target host;
- certificate verification must remain enabled, including `NODE_EXTRA_CA_CERTS`;
- ALPN must not negotiate HTTP/2 (CONNECT framing is HTTP/1.1);
- `Host` on the CONNECT/absolute-form request must be the **target** authority, not the
  proxy. Node's `https.request({ host: proxy, path: absoluteURL })` defaults `Host` to the
  proxy unless overridden.

**Impact**

Wrong SNI or Host breaks TLS proxies and can send requests to the wrong virtual host.
Accidentally negotiating h2 makes CONNECT fail or corrupts framing. Disabling verification
would be a security regression.

**Smallest safe fix**

Use `tls.connect`/`https.request` with
`servername: net.isIP(proxyHost) ? undefined : proxyHost`,
`ALPNProtocols: ["http/1.1"]`, `rejectUnauthorized: true`, and an explicit
`headers.host = targetAuthority`. Map certificate errors to a safe 502; never use
`rejectUnauthorized: false`. Document that `NODE_EXTRA_CA_CERTS` is read at process start
and must be set in the service environment.

### H4 - Bun's WebSocket client bypasses the proxy entirely

**Evidence**

Two probes were run on Bun 1.4.4 with an empty `NO_PROXY`:

- `ws://<machine-LAN-IP>:<port>` with `HTTP_PROXY` set opened directly; the proxy's
  `upgrade` handler was never called.
- `wss://<machine-LAN-IP>:<port>` with `HTTPS_PROXY` set opened directly; the proxy's
  `CONNECT` handler was never called.

This contradicted the old architecture's claim that the WebSocket path honored proxy
variables, and the README's WebSocket limitation claim.

**Impact**

If a provider uses native WebSocket transport, its traffic bypasses the proxy while the UI says
the proxy is enabled. That is a traffic leak and a correctness failure for the "all
providers" promise. The bridge's Upgrade support cannot fix this for a client that ignores
proxy environment variables.

**Smallest safe fix**

- Remove the WebSocket coverage claim from architecture/README until proven.
- Add a provider-level test that detects whether the WebSocket transport honors the
  proxy.
- If WS is required, force the provider's HTTP transport where OpenCode exposes a
  setting, or implement an explicit transport wrapper (not a small bridge change).
- At minimum, status should expose `capabilities.websocketProxy: false` and the docs must
  say which transports are covered.

### H5 - Bridge crash leaves the environment pointing at a dead port

**Evidence**

`docs/architecture.md:114-115` explicitly accepts this: "If it crashes, model requests
fail until the plugin reloads; the manager reports `lastError`." There is no supervisor,
no listener-close detection, and no env rollback described.

**Impact**

A single unhandled listener error or an OS-level close takes down all model traffic. The
user sees opaque connection failures; the TUI may still show `enabled`. Recovery requires
a plugin reload or service restart.

**Smallest safe fix**

- Listen for unexpected `close`/`error` on the bridge listener.
- Immediately mark the bridge unhealthy, set `lastError`, and restore the startup
  environment so requests fail fast or use the system proxy instead of a dead port.
- Optionally restart once with backoff on a new port and swap the environment through the
  same mutation queue.
- `status` must show `bridgePort: null`, `envApplied: false` and a safe error.

### H6 - Switching to an unreachable upstream succeeds at bridge start

**Evidence**

The bridge listener starts independently of the upstream. A typo in the proxy host, a
wrong SOCKS password, a dead corporate proxy, or a bad HTTPS-proxy certificate is only
discovered when the first model request arrives. The `probe` field exists but the design
does not say that switching uses it.

**Impact**

Enabling a bad proxy breaks all provider traffic with a 502, even though the UI reports a
successful switch. The user has to diagnose through the TUI while the model is down.

**Smallest safe fix**

Before swapping the environment, run a bounded preflight through the new route to the
configured `probe` (CONNECT/TLS handshake only, no HTTP payload). On failure, close the
new bridge, keep the old route and return a safe error. Provide a `force` option for users
whose probe host is blocked but whose provider works. Make the probe configurable and
document its limitations.

### H7 - Unbounded in-flight draining was not implementable as written

> Historical finding. The current manager drains the old bridge for up to 30
> seconds and then force-closes it; see the current architecture.

**Evidence**

`README.md:72-77` says switching affects new connections while in-flight streams continue
on the previous route. The architecture says the bridge is "restarted on a new port for
every proxy change" but does not define listener drain, active-connection tracking, idle
connection closure, or a maximum drain time.

If the old listener is closed immediately, streams are cut. If it is kept forever, idle
tunnels and file descriptors leak. If it is kept while new requests can still reach it,
the switch is not deterministic.

**Impact**

Long model responses can be truncated during a switch; or old bridges accumulate and
eventually exhaust descriptors. The behavior is timing-dependent and hard to test.

**Smallest safe fix**

Make each bridge instance immutable with a route snapshot. On switch:

1. Start the new bridge and preflight.
2. Swap the environment (old port is no longer referenced).
3. Stop accepting new connections on the old bridge; close idle connections.
4. Keep active tunnels until they finish or a documented maximum drain time (for example
   30 minutes), then destroy.
5. Track active connections per bridge and expose the count in status.

### H8 - "All providers" is not established; several SDKs do not use global `fetch`

**Evidence**

The architecture claims catalog and custom providers work because the plugin operates
below the provider layer. That is true only for providers whose HTTP stack reads Bun's
proxy environment. AWS Bedrock, Google Vertex/gaxios and some Azure SDK paths can use
Node `http`/`https` or their own agents. Native WebSocket is already disproven in H4.

**Impact**

Users of those providers see direct traffic or failures while the plugin reports success.
This is a compatibility and privacy issue.

**Smallest safe fix**

Build a provider matrix test: OpenAI-compatible, Anthropic, Google, Bedrock, Azure and one
custom provider, each against a mock proxy that counts CONNECTs. Publish the supported
matrix and scope the README claim to fetch-based providers. Do not claim "all providers"
until the matrix is green.

### H9 - Agent tools can silently reroute all model traffic

**Evidence**

`src/rpc.ts:106-186` exposes add/use/enable/disable/setNoProxy/test. The design does not
mention permissions or confirmation. An agent tool call can add an attacker-controlled
proxy and enable it; a prompt-injected model can do this without the user noticing.

**Impact**

All subsequent model traffic can be routed through an attacker's HTTP proxy. TLS protects
payloads, but the attacker sees destinations/SNI, can deny service, and can target
credential-bearing plain-HTTP providers. The change persists in storage.

**Smallest safe fix**

Require explicit user confirmation/permission for every mutating tool. Keep `status` and
`test` read-only. Alternatively, do not expose mutating tools to the agent at all; make the
TUI the only mutation path. Add a test that a model-initiated `proxy_add`/`proxy_enable`
cannot complete without approval.

### H10 - SOCKS5 handshake state machine and partial-read handling are unspecified

**Evidence**

`docs/architecture.md:65-66` covers only the local-vs-remote DNS distinction. It does not
define method negotiation, RFC 1929 auth, address types, reply parsing, partial reads,
timeouts, or leftover bytes. These are the most common sources of SOCKS bugs.

**Impact**

Intermittent hangs, data corruption, credential leaks in errors, IPv6 failures and wrong
error messages. A single `data` event is not a message boundary; implementations that
assume it will fail under load.

**Smallest safe fix**

Implement the explicit state machine in the protocol section below, with an
`readExactly(socket, n)` helper that handles fragmented reads, EOF, errors and a handshake
timeout. Preserve leftover bytes for the tunnel after the reply.

### Medium-severity register

| ID | Finding | Fix |
| --- | --- | --- |
| M1 | Environment updates are multi-key and non-atomic; a request can observe a new `HTTPS_PROXY` with an old `HTTP_PROXY`. | Choose and document an update order; keep both bridges alive during the gap; verify after apply; test a fetch racing a switch. |
| M2 | Windows environment names are case-insensitive; writing both `HTTP_PROXY` and `http_proxy` can alias or drop one. | Use a platform-aware setter; delete all case variants, set the canonical name; test on Windows. |
| M3 | Only loopback is bypassed; `host.docker.internal`, LAN IPs, `*.local` and `0.0.0.0` are not, despite the README's local-provider claim. | Fix the claim; add opt-in defaults (`host.docker.internal`, RFC1918 CIDRs) or document the user-supplied `noProxy` list. |
| M4 | The bridge binds IPv4 `127.0.0.1` only; IPv6-only loopback and some Windows configurations may fail. | Document the IPv4 requirement or add a second listener; test `::1` targets and IPv6-only hosts. |
| M5 | The default probe `api.openai.com:443` may be blocked even when the provider works, so preflight can false-fail a valid switch. | Make the probe configurable and optional; add `force`; never make the probe the only way to enable. |
| M6 | `status.enabled` and `envApplied` can disagree; external env changes are not detected, and `lastError` can be stale. | Add `phase`, `runtime`, `envSource` and drift detection; verify all keys after apply; define which field the UI trusts. |
| M7 | A TUI entrypoint that imports the environment/bridge module could mutate the CLI process env, not just the service. | Keep the TUI as a read-only RPC client; enforce an import boundary and test that loading `./tui` does not touch `process.env`. |

### Low-severity register

| ID | Finding | Fix |
| --- | --- | --- |
| L1 | `NO_PROXY=*` silently disables the bridge; status still reports enabled. | Warn when the merged list contains `*`; suggest removing it or adding an explicit "bypass all" mode. |
| L2 | `normalizeState` ignores the stored `version` and returns `DEFAULT_STATE` by reference (`types.ts:177-218`). | Add a migration switch; return a fresh object; test future-version and invalid input. |
| L3 | `maskURL`'s regex fallback (`types.ts:117-129`) is not a complete redactor for arbitrary malformed input. | Use fixed error strings and a central sanitizer instead of relying on `maskURL` for safety. |
| L4 | Header/trailer, `Expect: 100-continue`, HTTP/1.0 and `HEAD`/204/304 behavior are not specified. | Pick explicit policies; document dropped trailers; add integration tests. |

---

## Protocol correctness requirements

These are acceptance criteria. They should become tests before or alongside the bridge
implementation.

### CONNECT (HTTPS and WSS)

1. **Authority parsing.** Accept only `host:port` and `[ipv6]:port`. Reject userinfo,
   paths, queries, fragments, control characters, whitespace and missing ports. Port must
   be an integer 1-65535. Host length <= 253 bytes (or a valid IPv6 literal).
2. **Authentication.** Enforce before any DNS or upstream connection. Return 407 with
   `Proxy-Authenticate` and `Connection: close` on failure. Accept exactly one
   `Proxy-Authorization` header, Basic only, <= 512 bytes.
3. **Upstream request.** `CONNECT authority HTTP/1.1`, `Host: authority`, and
   `Proxy-Authorization` only for the **upstream** proxy credentials. Never forward the
   client's bridge credentials.
4. **Upstream response.** Read until `\r\n\r\n`, cap at 32 KiB. Accept any 2xx. Treat
   407/3xx/4xx/5xx as a bridge failure, not as a tunnel. Do not forward upstream headers
   or bodies to the client; map to a safe 502. Tolerate `HTTP/1.0` status lines and
   case-insensitive header names. Reject malformed status lines.
5. **Leftover bytes.** After the upstream response headers, any bytes already read belong
   to the tunnel and must be written to the client. `head` from the client belongs to the
   upstream and must be written before piping.
6. **Ordering.** Send `200 Connection Established` only after the upstream 2xx. Then
   forward `head`, then start both directions. Do not buffer the tunnel.
7. **Backpressure and errors.** Use `pipe`/`pipeline` or check `write()` return values and
   pause on `drain`. Attach `error` handlers to both sockets; destroy the peer on error or
   close; destroy the upstream on client abort. Avoid unhandled `error` events.
8. **Half-close.** Define behavior. Prefer allowing one direction to FIN while the other
   continues, then destroy when both are closed. Do not let the server's default
   `allowHalfOpen: false` truncate a response after a client FIN without a test.
9. **Timeouts.** Connect 10 s, TLS/SOCKS handshake 10 s, upstream CONNECT response 30 s.
   Do not set a short idle timeout on established tunnels: SSE/model streams can be idle
   for minutes. Use TCP keepalive instead.
10. **Limits.** Max header 16 KiB, max concurrent tunnels (for example 512), max
    connections 1024, header read timeout 10 s. Reject with 503/close rather than
    exhausting file descriptors.
11. **Logging.** Log method, authority, status, duration and byte counts. Never log
    `Proxy-Authorization`, bridge URLs, or request/response bodies.

### Plain HTTP absolute-form forwarding

1. **Request target.** Accept only absolute-form `http://authority/path?query`. Reject
   `https://` (must use CONNECT), origin-form, `OPTIONS *`, userinfo, fragments and
   control characters. Default port 80.
2. **Host.** Set `Host` to the absolute-form authority. Reject a mismatching client
   `Host` with 400. Never forward both.
3. **Authentication.** Same gate as CONNECT. 407 on failure.
4. **Hop-by-hop headers.** Remove `Proxy-Authorization`, `Proxy-Connection`, `Connection`,
   all headers named by `Connection`, `Keep-Alive`, `TE`, `Trailer` and `Upgrade` (unless
   handling an Upgrade). Reject `Transfer-Encoding` + `Content-Length`, duplicate `Host`
   and duplicate `Content-Length`.
5. **Body framing.** Stream the body; let the HTTP client library re-chunk if necessary.
   Do not copy a `Transfer-Encoding` header while also copying a decoded body. Preserve
   `Content-Length` when it is the only framing header. Document that trailers are
   dropped, or forward them explicitly.
6. **Response.** Copy status and end-to-end headers; strip hop-by-hop headers. Stream the
   body with backpressure. If the client aborts, destroy the upstream request. If the
   upstream fails before headers, send 502; after headers, destroy the client connection.
7. **Keep-alive.** Support multiple requests per client connection. Do not reuse an
   upstream connection that was established through a different route. A per-bridge
   agent is acceptable; a global agent shared across routes is not.
8. **Upgrade.** Handle `server.on('upgrade')` with the same auth gate. For `ws://`, send
   an absolute-form request to the upstream proxy (or origin-form after a CONNECT), strip
   bridge credentials, forward `Upgrade`/`Connection` and `Sec-WebSocket-*`, write `head`,
   then pipe raw bytes. For `wss://`, clients normally use CONNECT; test both.
9. **`Expect: 100-continue`.** Either forward and relay 100 responses, or strip `Expect`
   and send the body immediately. Do not hang waiting for a continue that is never sent.
10. **HTTP/1.0 and HEAD/204/304.** Test no-body responses and HTTP/1.0 clients; force
    `Connection: close` for HTTP/1.0 if keep-alive framing is uncertain.

### SOCKS5 / SOCKS5H

1. **Greeting.** Send version 5, method count, methods. Offer `0x00` and, when credentials
   exist, `0x02`. If the server selects `0xFF`, fail with a safe error. If it selects
   `0x02` and no credentials exist, fail. If it selects no-auth even when credentials were
   offered, accept the server's choice.
2. **RFC 1929 auth.** Send version `0x01`, one-byte username length, username bytes,
   one-byte password length, password bytes. Reject credentials longer than 255 bytes
   instead of truncating. Read exactly two bytes; require version `0x01` and status `0x00`.
   Never include the username or password in an error message.
3. **Address types.** `0x01` IPv4 (4 bytes), `0x03` domain (1 length byte + bytes,
   length 1-255), `0x04` IPv6 (16 bytes). Port is big-endian.
4. **`socks5://` vs `socks5h://`.** `socks5` resolves locally and sends an IP ATYP;
   `socks5h` sends the domain. For literal IPs, send the IP ATYP in both modes. For local
   DNS, try IPv4 first and fall back to IPv6 on connection failure, respecting a total
   deadline; do not let Node's default address ordering pick an unreachable family.
5. **Domain names.** Convert to ASCII/punycode, reject empty/NUL, cap at 255 bytes.
   Preserve a trailing dot if the user supplied one.
6. **Reply.** Read exactly 4 bytes (version, REP, RSV, ATYP), then the full bind address
   for that ATYP, then 2 port bytes. Consume all of it, including IPv6. Any leftover bytes
   are tunnel data and must be preserved (for example with `socket.unshift`).
7. **Errors.** Map REP 0x01-0x08 to a stable, safe message. Treat unknown ATYP/version,
   EOF mid-handshake, and timeout as failures. Do not leave the socket half-open.
8. **Timeouts and limits.** Handshake timeout 10 s, buffer cap 512 bytes, no unhandled
   `error` events.
9. **IPv6.** Test a SOCKS server that returns ATYP 4 and a target that is IPv6. Test an
   IPv6-only SOCKS listener on `[::1]`.

### TLS to an HTTPS upstream proxy

1. TLS-connect to the **proxy** host and port. `servername` is the proxy hostname; omit it
   for IP literals so the certificate is checked against the IP SAN without sending an IP
   in SNI.
2. Keep `rejectUnauthorized` at its default. `NODE_EXTRA_CA_CERTS` is read when the
   process starts; the plugin cannot add a CA at runtime. Document the service restart
   requirement.
3. Set `ALPNProtocols: ["http/1.1"]`. Do not negotiate h2 for the proxy leg; CONNECT over
   h2 has different framing and is not implemented.
4. The CONNECT/absolute-form `Host` header is the **target** authority, not the proxy.
   `Proxy-Authorization` is the upstream proxy's credential, not the bridge's.
5. Map TLS verification failures to a safe 502. Never disable verification, even if
   `NODE_TLS_REJECT_UNAUTHORIZED=0` is present; detect and warn about that variable.
6. Test with a private CA, a wrong-hostname certificate, an expired certificate, an
   h2-only proxy, and an IPv6 proxy address.

---

## Security

### Threat model

The bridge is a loopback HTTP proxy with a random password. It protects against **other
local users/processes that cannot read the OpenCode service's environment**. It does not
protect against same-user malware: on Linux, `/proc/<pid>/environ` is readable by the same
user; on macOS, `ps e` and debugger access have similar implications; storage files are
readable by the user. State this explicitly instead of implying strong isolation.

### Authentication

- Generate 32 random bytes per bridge start; use base64url or hex so the URL needs no
  escaping. Do not reuse a password across restarts.
- Bind only `127.0.0.1`; verify `req.socket.remoteAddress` is `127.0.0.1` (or the IPv4
  mapped form) as defense in depth.
- Compare credentials with SHA-256 + `timingSafeEqual`; do not compare base64 strings
  directly.
- Accept exactly one `Proxy-Authorization` header; reject duplicates, commas, non-Basic
  schemes, control characters and values over 512 bytes.
- Rate-limit failed auth per connection or with a global token bucket; cap concurrent
  connections.
- 407 responses must not reveal the plugin version, upstream proxy, or credentials.
- The bridge password must never appear in status, RPC, tool output, `lastError`, logs,
  crash reports or persisted state. Test by snapshotting all of those surfaces.

### SSRF and DNS rebinding

Authentication is the main mitigation, but the bridge still accepts CONNECT targets from
any authenticated local client. Validate authority form and reject userinfo. If the
product wants SSRF protection in addition to auth, resolve once, validate the resolved
address (block link-local/metadata ranges), and connect to the resolved IP with explicit
`Host`/`servername`. Do not claim DNS-rebinding protection while relying on a second
resolution inside `net.connect`.

### Environment injection

- Validate `noProxy` for CR/LF/NUL and maximum length before writing it to `process.env`.
- Normalize proxy URLs with the existing parser, but decode userinfo in a try/catch and
  reject malformed percent-encoding.
- Never construct shell commands from proxy values.
- On Windows, environment variables are case-insensitive; setting both `HTTP_PROXY` and
  `http_proxy` may overwrite or alias. Use a platform-aware setter that deletes all case
  variants and sets the canonical name, and test on Windows.
- Do not set `NODE_USE_ENV_PROXY` at runtime and expect it to work (B1).

### RPC and tool input validation

- Add `maxLength`/`minLength`/`pattern` to every string in `src/rpc.ts`: ids, names, URLs,
  `noProxy`, probe targets, test targets. Cap state arrays and total JSON size.
- `update` currently accepts `{id}` with no other field; require at least one of `name` or
  `url` (`anyOf`).
- `enable` with no id is ambiguous; require either an id or an existing active proxy.
- Validate ids against existing entries using a `Map`, not object property lookup. Do not
  allow `__proto__`, `constructor` or `prototype` to become keys. Server-generate ids for
  `add`; do not accept a client-supplied id.
- `test` accepts an arbitrary target. Restrict it to `host:port` with no scheme, userinfo
  or path; cap the length; apply a timeout. Prefer a TCP/TLS handshake only, not an HTTP
  request, so it cannot be used as a content-fetching SSRF oracle. Consider blocking
  link-local/metadata ranges by default with an explicit override.
- Sanitize every error before returning it through RPC. A thrown `URIError` or a Node
  connection error can contain the URL.

### Storage

- `ctx.storage` persists upstream proxy URLs, including passwords, as plaintext JSON.
  This is the same trust boundary as `opencode.json`, but it must be documented and the
  storage directory/file should be owner-only. Consider supporting `{env:VAR}` references
  for credentials so the password does not live in plugin state.
- Do not include credentials in `displayURL`, status, RPC, logs or telemetry.
- Define what happens when two instances share storage: last writer wins is acceptable
  only if both re-read/reconcile on setup; otherwise one instance can silently use a
  removed proxy.

### Tool permissions

Mutating tools (`add`, `update`, `remove`, `use`, `enable`, `disable`, `setNoProxy`)
change process-wide network routing. They should require an explicit user permission or
confirmation; `status` and `test` can remain read-only. Do not let a model-initiated tool
call silently redirect all future provider traffic.

---

## Lifecycle, races and state machine

### Recommended state model

Keep **desired** state (persisted user intent) separate from **runtime** state (bridge,
environment and phase):

| Field | Meaning |
| --- | --- |
| `desired.enabled` / `desired.activeId` | What the user asked for; persisted. |
| `runtime.phase` | `disabled`, `starting`, `enabled`, `draining`, `error`. |
| `runtime.bridge` | Immutable route snapshot + listener + port + password. |
| `runtime.envApplied` | Whether current env values match what this instance wrote. |
| `runtime.lastError` | Sanitized, never persisted with credentials. |

`status.enabled` should mean desired intent; `envApplied` must mean actual environment;
do not report success when they disagree. Add `runtime`/capabilities for B1 and H4.

### Mutation serialization

Every mutation (add/update/remove/use/enable/disable/setNoProxy) must go through one
queue. `status` and `test` may read a snapshot without blocking. Guard against mutations
during cleanup with a `disposed` flag and return a clear "plugin is shutting down" error.

### Switch sequence

1. Build a new immutable bridge with route B; start listening.
2. Preflight B through the probe (H6); on failure keep A and close B.
3. Persist `activeId = B` only after the bridge is ready.
4. Apply the environment: merged `NO_PROXY` first, then `HTTPS_PROXY`, `HTTP_PROXY`,
   `ALL_PROXY` (or document a chosen order). Multi-key env updates are not atomic; a
   request in the gap may see a mixed pair. Keep both bridges alive during the gap.
5. Mark A draining: stop accepting, close idle connections, keep active tunnels until
   they end or the drain deadline.
6. Verify the env by reading it back; report drift.
7. On any failure, close B, restore the previous env values and keep A.

### Disable / unload

- Stop new mutations and new bridge connections.
- Restore the startup environment (B4) before closing the old bridge so a request in the
  gap does not hit a dead port.
- Drain active tunnels with a documented deadline; then close.
- On unload, do not change persisted `enabled`; the next setup should re-apply it.

### Environment ownership

- Use the process-global lease from B2.
- Snapshot all relevant keys exactly: `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`,
  `NO_PROXY`, and their lowercase forms. Consider `NODE_USE_ENV_PROXY` read-only.
- On restore, only overwrite a key if its current value equals the value this instance
  wrote; otherwise leave the external value and report drift. Do not clobber another
  plugin's intentional change.
- Do not restore unrelated variables.

### Bridge crash

- Detect unexpected listener close; set `lastError`; restore the startup environment (or
  auto-restart once on a new port).
- If auto-restarting, run it through the mutation queue so a user switch and a crash
  restart cannot race.
- Expose `bridgePort: null`, `envApplied: false`, and a safe error in status.
- Test that requests fail fast rather than hanging after the listener dies.

### Connection pooling

The probe validates the architecture's core assumption **on Bun 1.4.4**: changing the
proxy URL caused a new connection through the new proxy for both plain HTTP and HTTPS.
The port change is therefore useful. However:

- This is version-dependent. Test the exact Bun version OpenCode ships, not only 1.4.4.
- HTTP/2 sessions and WebSockets need dedicated tests; the local H2 fixture was
  inconclusive, and Bun WebSocket ignores the proxy entirely (H4).
- If a future Bun reuses a connection keyed only by origin, the port change will not help.
  A regression test must fail loudly if that behavior changes.
- Do not rely on `keepalive: false` from inside the plugin; OpenCode owns its fetch calls.

### Disabled state vs startup system proxy

Adopt B4's table. Add a status field such as `envSource: "startup" | "bridge"` so the UI
can say "system proxy restored" rather than implying "direct". If a user wants direct
while a system proxy exists, add an explicit mode; do not infer it from `enabled: false`.

---

## Compatibility

| Area | Expected behavior | Status / required action |
| --- | --- | --- |
| Bun fetch, HTTP/HTTPS destinations | Reads env per request; bridge port change works | Validated on 1.4.4; test the shipped Bun version. |
| Bun WebSocket | Ignores proxy env | **Fails**; remove claim or force HTTP transport (H4). |
| Node fetch | Env proxy is startup-only | **Fails** for live switching and for runtime enable (B1). |
| Node `http`/`https` SDKs | Do not read proxy env by default | Provider-dependent; test matrix (H8). |
| OpenCode V2 catalog providers | Fetch-based ones should work | Test OpenAI-compatible, Anthropic, Google, Bedrock, Azure. |
| Custom providers | Depends on their HTTP stack and `baseURL` | Test fetch-based and SDK-based custom providers. |
| OAuth/discovery | Token and metadata requests use fetch | Should be covered; test token refresh and device flow. |
| Model list refresh | Fetch to provider `/models` | Should be covered; test after a live switch. |
| `wss://` provider transport | CONNECT tunnel can carry it, but the client must honor proxy env | Bun native WS does not; `ws` package needs an agent. |
| `ws://` provider transport | Requires bridge Upgrade support and a proxy-aware client | Native Bun WS cannot use it. |
| `HTTP_PROXY` / `ALL_PROXY` | Bun uses scheme-specific first, then `ALL_PROXY` | Set all three to the bridge; document Node ignores `ALL_PROXY`. |
| `NO_PROXY` / `no_proxy` | Lowercase non-empty wins | Set both identically (B3). |
| `NODE_EXTRA_CA_CERTS` | Read at process start | Document service restart; cannot be added at runtime. |
| `NODE_USE_ENV_PROXY` | Startup-only | Do not set at runtime; fail closed on Node (B1). |
| `--standalone` / `serve` | Plugin runs in the same process and can change env | Should work on Bun; test. |
| Managed service | `service set env` restarts the service; plugin re-applies state | Test restart while enabled. |
| CLI ↔ service loopback | CLI adds loopback to `NO_PROXY` | Plugin must not route it; keep loopback entries. |
| Local providers | Only loopback is bypassed | `host.docker.internal`, LAN IPs and `*.local` are not; fix README or add opt-in defaults. |
| macOS | No system proxy reading; IPv4 loopback | Test; document PAC/system proxy unsupported. |
| Linux | `/proc` env readable by same user; IPv6 | Test; document threat model. |
| Windows | Env names case-insensitive; IPv6 loopback | Test env setter, `::1`, firewall. |
| IPv6-only loopback | Bridge binds `127.0.0.1` only | Document IPv4 requirement or add a second listener. |
| HTTP/2 targets | End-to-end through CONNECT | Should work; add a switch test with a working H2 origin. |
| HTTP/3 targets | Bridge speaks HTTP/1.1 only | Document; verify proxy env disables QUIC or fails safely. |
| PAC / NTLM / Kerberos | Not supported | Documented; keep the limitation. |

---

## Test plan

### Unit tests

1. **`splitHostPort` / authority parser:** hostname, IPv4, IPv6 bracketed, unbracketed
   IPv6, default port per scheme, missing/zero/65536 port, userinfo, path, whitespace,
   control chars, NUL, very long strings.
2. **`normalizeProxyInput`:** all schemes, `web://`, missing scheme, uppercase scheme,
   credentials with percent-encoding, malformed `%`, password without username, username
   with colon, path/query/fragment, port bounds, IPv6, huge input.
3. **`parseProxy` / `maskURL` / `displayURL`:** no credentials in any output field for
   plain, encoded, IPv6 and malformed URLs; no throw for persisted bad state.
4. **`normalizeState`:** wrong version, wrong types, duplicate ids/URLs, active id
   missing, `__proto__`/`constructor`, huge arrays, control characters, `noProxy` with
   CR/LF, invalid probe; ensure no throw and no prototype write.
5. **Basic auth:** correct/incorrect, malformed base64, wrong scheme, duplicate headers,
   empty password, unicode, >512 bytes, SHA-256 + timing-safe helper.
6. **CONNECT parser:** fuzz random bytes and malformed status/header lines; CRLF vs LF;
   obs-fold; whitespace before colon; duplicate `Content-Length`; `CL+TE`; huge headers;
   1xx; 200 with leftover bytes; 407; 500; EOF mid-header.
7. **SOCKS5:** greeting/method selection, no-auth/auth success/auth failure, >255-byte
   credentials, ATYP 1/3/4, domain length 0/255/256, IPv6, port 0, reply fragmented
   byte-by-byte, REP codes, unknown ATYP, EOF, timeout.
8. **Environment planner:** enable/disable/switch matrix; upper/lower precedence; merged
   `NO_PROXY` dedupe; `*`; loopback; empty vs absent; external drift; Windows aliasing.
9. **State machine:** add/use/remove/update/disable atomicity, failed preflight rollback,
   failed persist, queued concurrent mutations, cleanup during mutation.
10. **RPC schemas:** unknown fields, missing required, empty/oversized strings, invalid
    ids, `update` with only id, `enable` with no id, `test` target with scheme/userinfo.
11. **Redaction:** snapshot status, `lastError`, tool output and log lines for URLs with
    passwords, percent-encoding, IPv6 and malformed input.

### Integration tests

1. **Bridge auth:** no auth → 407 on CONNECT, absolute-form and Upgrade; wrong auth →
   407; correct → 200; duplicate header rejected; bridge password never seen upstream.
2. **CONNECT tunnel:** local TLS echo server through a mock HTTP proxy; small and 1 MiB
   round-trips; hash equality; half-close; client abort; upstream abort; slow reader
   (backpressure); 50 concurrent tunnels.
3. **`head` handling:** raw socket writes CONNECT + ClientHello in one write; also split
   at every byte boundary; TLS handshake and echo succeed.
4. **Upstream CONNECT responses:** 200 with extra headers/pipelined bytes; 407; 500;
   malformed; LF-only; 1xx; timeout; oversized header; leftover bytes preserved.
5. **Plain HTTP:** absolute-form GET/POST; chunked request; 100-continue; keep-alive two
   requests; Host mismatch; userinfo; `Proxy-Authorization` stripped; hop-by-hop stripped;
   CL+TE rejected; 204/304/HEAD; streaming response; client abort.
6. **Upgrade/WebSocket:** `ws://` absolute-form through the bridge, raw 101 and frames;
   `wss://` via CONNECT; auth failure; client abort; upstream close.
7. **SOCKS5 mock:** no-auth, RFC1929 success/failure, IPv4/domain/IPv6, fragmented
   byte-by-byte, REP errors, timeout, server close mid-handshake; assert local DNS sends
   an IP ATYP and `socks5h` sends a domain ATYP.
8. **HTTPS upstream proxy:** self-signed CA via `NODE_EXTRA_CA_CERTS`; SNI equals proxy
   host; ALPN is http/1.1; wrong-hostname/expired cert → 502; h2-only proxy rejected;
   CONNECT and absolute-form Host = target.
9. **Switch mid-stream:** start a long SSE/large download through A; switch to B; assert
   the stream completes byte-for-byte; a new request uses B; A stops accepting new
   connections; env points at B; no mixed route.
10. **Failure rollback:** B unreachable/wrong auth/bad TLS → switch fails, env still A,
    active still A, `lastError` safe; bridge bind failure leaves A.
11. **Bridge crash:** close the listener unexpectedly; status reports an error; env is
    restored or a new bridge is started; requests fail fast, not hang.
12. **Env restore:** startup system proxy → enable → disable restores exact values;
    lowercase-only; both different; `NO_PROXY=*`; external mutation while enabled;
    plugin reload order from B2.
13. **Provider matrix:** mock OpenAI-compatible streaming, model list, OAuth token
    refresh; Anthropic; Google; Bedrock; Azure; custom fetch-based and SDK-based
    providers; count CONNECTs.
14. **WebSocket transport:** verify whether the provider's WS client honors the proxy;
    if not, assert status/docs mark it unsupported.
15. **Node compatibility:** Node 20/22/24/26; with and without `NODE_USE_ENV_PROXY=1`;
    assert B1's capability gate and no false `envApplied`.
16. **OS matrix:** macOS arm64, Linux x64, Windows x64; IPv6 loopback; env case handling.
17. **Resource limits:** slowloris (1 byte/s headers), max header size, max connections,
    idle tunnel, DNS timeout; no unhandled errors, no FD leak (`lsof` count stable).
18. **Large streams:** 100 MiB upload and download through HTTP, HTTPS and SOCKS5;
    memory delta bounded; hash matches; abort at 50%.
19. **Leak scan:** grep all logs/status/tool outputs for the bridge password and upstream
    userinfo; assert absent.
20. **Fuzz:** property-based malformed CONNECT authority/header/SOCKS frames; no crash,
    no hang beyond the timeout, no unbounded allocation.

### Manual end-to-end test with `socks5://127.0.0.1:1080`

This is a developer/manual test, not a CI dependency. CI must use a mock SOCKS5 server
spawned by the test.

1. Start a SOCKS5 server on `127.0.0.1:1080` (for example `ssh -D 127.0.0.1:1080 -N -f
   localhost`, or a local Dante/Go SOCKS5 server).
2. Verify it independently:
   `curl --socks5-hostname 127.0.0.1:1080 -sS -o /dev/null -w '%{http_code}\n'
   https://api.openai.com/v1/models`.
3. In OpenCode, add `socks5://127.0.0.1:1080`, select it, enable it. Check status:
   `bridgePort` non-null, `envApplied` true, `lastError` null, `active` correct.
4. Make a streaming model request. Verify the SOCKS server log shows a connection to the
   provider host on port 443, and that the response streams normally.
5. While the stream is active, switch to `socks5h://127.0.0.1:1080`. Verify the current
   stream completes and the next request uses the new route (the SOCKS log shows a new
   connection).
6. Disable the plugin. Verify the environment is restored and a new request uses the
   restored startup route (direct or system proxy, per B4). Verify loopback/local
   providers still work.
7. Restart the managed service. Verify the plugin re-enables on a new bridge port and a
   request succeeds.
8. Configure a SOCKS server requiring username/password. Test correct credentials, wrong
   credentials (safe error, no secrets), and `socks5h` with an IPv6 target if available.
9. Kill the bridge listener or make the upstream unreachable. Verify status reports a
   safe error, requests fail fast, and disable/enable recovers.
10. Inspect service logs and tool output for the bridge password or upstream userinfo;
    verify none appear.

### Highest-value tests (if only a subset can land first)

1. Switch mid-stream: current stream completes; next request uses the new route.
2. CONNECT + ClientHello in one packet (`head` forwarding).
3. Plain HTTP auth on absolute-form/Upgrade plus `Proxy-Authorization` stripping and
   `CL+TE` rejection.
4. `NO_PROXY`/`no_proxy` precedence and exact restore, on the shipped Bun version.
5. Plugin reload/multi-instance lease: env never points at a dead port.
6. Node capability gate: no false success without `NODE_USE_ENV_PROXY` at startup.
7. SOCKS5 byte-fragmented handshake, RFC1929 failure, IPv6 and REP mapping.
8. HTTPS upstream proxy: SNI, certificate verification, ALPN h1, Host = target.
9. Credential redaction snapshot across status, RPC, logs and errors.
10. Bridge crash and failed-switch rollback: fail fast, safe status, recoverable.
11. WebSocket transport bypass check (Bun native WS).
12. H2 destination switch with a working H2 fixture.

---

## Contract-level defects in `src/proxy/types.ts` and `src/rpc.ts`

| ID | Severity | Finding | Fix |
| --- | --- | --- | --- |
| C1 | High | `normalizeProxyInput` echoes raw input in errors (`types.ts:74`); `parseProxy` throws on malformed percent-encoding (`types.ts:135-136`). | Validate/decode userinfo in normalize; fixed messages; non-throwing parse for persisted state. |
| C2 | High | `splitHostPort` defaults to 443 for every scheme (`types.ts:228,233`), so `http://host/` forwards to 443. | Scheme-aware default port or separate authority parser. |
| C3 | Medium | URL de-duplication lowercases the entire URL (`types.ts:192`), so passwords differing only by case collide and one entry is silently dropped. | De-duplicate on protocol/host/port + exact username/password; do not lowercase credentials. |
| C4 | Medium | `parseProxy` ignores a password without a username and accepts a username containing `:`. | Reject both at normalize time; document Basic auth constraints. |
| C5 | Medium | `normalizeState` preserves raw ids (including whitespace, control chars, `__proto__`) (`types.ts:187-199`). | Server-generate ids; trim/validate persisted ids; use `Map` for lookups. |
| C6 | Medium | `normalizeState` has no array/string size caps; `noProxy` and `probe` are unbounded. | Cap entries and lengths; validate `noProxy` for control characters. |
| C7 | Medium | `update` accepts `{id}` with no other field; `enable` with no id is ambiguous (`rpc.ts:124-165`). | Require `anyOf` name/url; require id or active proxy; define idempotency. |
| C8 | Medium | RPC strings have no `maxLength`/`pattern`; huge inputs can exhaust CPU/memory in URL parsing and regex. | Add bounds and patterns; cap state size. |
| C9 | Medium | `test` accepts an arbitrary target (`rpc.ts:176-186`), usable as a port scanner/SSRF oracle. | Validate host:port, no scheme/userinfo; timeout; no HTTP payload; optional private-range block. |
| C10 | Low | `normalizeState` ignores `version` and returns `DEFAULT_STATE` by reference for invalid input. | Add migration switch; return a fresh object. |
| C11 | Low | `maskURL` fallback regex is not a complete redactor for arbitrary malformed input. | Use fixed error messages; central sanitizer instead of relying on `maskURL`. |
| C12 | Low | `README.md:67` uses `OPencode_PROXY_TEST_SOCKS` (typo) and the integration suite/directory does not exist yet. | Rename to `OPENCODE_PROXY_TEST_SOCKS`; add the test harness. |

---

## What must change in the documents

1. `docs/architecture.md:17-19`: remove or qualify the WebSocket claim; add the Node
   runtime limitation.
2. `docs/architecture.md`: replace the disabled-state wording with the B4 semantics.
3. `docs/architecture.md:68-69`: state that the Bun pool behavior is version-tested and
   add the H2/WS caveats.
4. `docs/architecture.md:97-99`: define the switch sequence, preflight, drain and env
   rollback.
5. `docs/architecture.md:114-115`: replace "until the plugin reloads" with a crash
   detection/rollback policy.
6. `README.md:3-7, 14-23`: qualify "all providers" and "WebSockets"; explain Node.
7. `README.md:72-77`: add the Node, WebSocket, LAN-provider and drain caveats.
8. Add a short "Environment semantics" table (B4) and a "Threat model" paragraph (same-user
   malware cannot be excluded).

## Release gate

- [ ] B1-B6 resolved in design and code.
- [ ] All blocker acceptance tests are in CI and green on the shipped Bun version.
- [ ] Node and WebSocket capabilities are either implemented or explicitly disabled in
      status with actionable messages.
- [ ] `NO_PROXY`/`no_proxy` matrix passes; exact startup restore is verified.
- [ ] Plugin reload/multi-instance test passes; env never points at a closed bridge.
- [ ] Switch mid-stream and crash/rollback tests pass.
- [ ] Plain HTTP and Upgrade auth/header-stripping tests pass; no loopback open proxy.
- [ ] CONNECT `head` and upstream leftover-byte tests pass.
- [ ] SOCKS5 fragmented/auth/IPv6 tests pass.
- [ ] HTTPS proxy SNI/cert/ALPN/Host tests pass.
- [ ] Credential redaction snapshot passes across status, RPC, logs and errors.
- [ ] Provider matrix is documented; unsupported SDK/WS providers are called out.
- [ ] Storage permissions and credential-at-rest behavior are documented.
- [ ] Manual SOCKS5 `127.0.0.1:1080` end-to-end checklist has been run once.

---

## Appendix A - Environment semantics

Recommended behavior, to be reflected in code and docs:

| Key | Enabled with active proxy | Disabled / unloaded |
| --- | --- | --- |
| `HTTP_PROXY` | `http://opencode:<random>@127.0.0.1:<port>` | Exact startup value, or absent |
| `HTTPS_PROXY` | Same bridge URL | Exact startup value, or absent |
| `ALL_PROXY` | Same bridge URL | Exact startup value, or absent |
| `NO_PROXY` | Merged: startup + user extra + `127.0.0.1,localhost,::1` | Exact startup value, or absent |
| `no_proxy` | Same merged value as `NO_PROXY` | Exact startup value, or absent |
| `NODE_USE_ENV_PROXY` | Do not set at runtime | Leave as startup |

Notes:

- On Windows, treat names case-insensitively; do not assume both spellings survive.
- Empty string and absent are different for exact restore; preserve the distinction.
- `NO_PROXY=*` means every host bypasses; warn in status.
- External changes while enabled are not silently overwritten on restore; report drift.

## Appendix B - Suggested limits

| Limit | Suggested value |
| --- | --- |
| Client request header size | 16 KiB |
| Upstream CONNECT response header | 32 KiB |
| Client header read timeout | 10 s |
| Upstream TCP connect timeout | 10 s |
| TLS / SOCKS handshake timeout | 10 s |
| Upstream CONNECT response timeout | 30 s |
| Auth header size | 512 B |
| SOCKS handshake buffer | 512 B |
| Max concurrent tunnels | 512 |
| Max connections | 1024 |
| Old-bridge drain deadline | 30 s (implemented; see current architecture) |
| Idle established tunnel timeout | None; use TCP keepalive |
| Keep-alive idle timeout on bridge listener | 5 s |

Backpressure must come from `pipe`/`pipeline` or explicit `write()`/`drain` handling.
Never attach a `data` handler that ignores the return value of `write()`.
