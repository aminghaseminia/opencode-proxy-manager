# Final review — opencode-proxy-manager

- Branch: `feat/final-review` (fast-forwarded onto `main` at `5732c83`)
- Date: 2026-12-10
- Scope: full source review (`src/**`), docs cross-check (`README.md`, `docs/**`),
  and verification runs. No code was modified for this review.

## Verdict

**SHIP.** No blocking findings. The security, protocol, lifecycle and correctness
concerns on the final-review checklist are all handled correctly in code and
covered by tests. Two low-severity documentation inaccuracies and a short list
of test gaps are noted below as non-blocking follow-ups.

## Verification runs (actual output, not exit codes)

| Command | Result |
| --- | --- |
| `npx tsc --noEmit` | Clean, no diagnostics. |
| `npx -y bun@1.4.4 test` | **132 pass, 2 skip, 0 fail**, 385 `expect()` calls, 13 files, 348 ms. The 2 skips are the opt-in real-SOCKS integration tests (`test/integration/real-socks.test.ts`), which require `OPENCODE_PROXY_TEST_SOCKS`. |
| `npm run test:e2e` | **PASS on OpenCode 2.2.0**, 49 assertions, 4 model runs. Bridge ports observed live: A=62207, B=62217, A-again=62230. |

The e2e run genuinely proves live switching, not just plumbing:

- Run A: mock +2, proxy A +2, proxy B +0 (traffic only through A).
- Switch to B: bridge port changed (62207 → 62217).
- Run B: proxy B +2, proxy A +0 (old route fully abandoned).
- Disable: bridge stops, run goes direct (A +0, B +0, mock +2) — environment restore works.
- Re-enable A: new port (62230), traffic returns to A only.
- The mock provider is exposed via `localtest.me` (deliberately not in NO_PROXY),
  so every counted request provably traversed the plugin bridge.

## Confirmed good (checklist cross-check)

### Security

- **Auth bypass / open proxy**: bridge binds `127.0.0.1` only
  (`src/proxy/bridge.ts:784`). Every request path (HTTP, CONNECT, Upgrade)
  requires Basic auth checked with `crypto.timingSafeEqual` after a length
  check, and rejects duplicate, comma-joined, or oversized credentials
  (`bridge.ts:796-815`). The bridge can relay any authenticated `CONNECT`
  target — documented as intentional and loopback+credential-gated
  (`docs/protocol-support.md:60-61`); it is not an anonymous open proxy.
- **Header smuggling**: the client's `Proxy-Authorization` is stripped from
  both request and response directions via `HOP_BY_HOP_HEADERS`
  (`bridge.ts:15-25`); only the configured upstream credential is injected
  (`bridge.ts:944`, `bridge.ts:312`, upgrade path `bridge.ts:1075`). Tests
  assert the bridge credential never reaches the target
  (`test/unit/bridge.test.ts:424`, `:469`). The upgrade path strips
  hop-by-hop headers except `Connection`/`Upgrade` which carry the upgrade
  itself (`bridge.ts:31-39`).
- **Credential leaks**: `scrubCredentials` on all manager/bridge error text,
  `maskURL`/`redactCredentials` in every status/format path, and a logger that
  scrubs every string. Unit tests assert error messages never contain
  credentials (`test/unit/types.test.ts:38-55`,
  `test/unit/bridge.test.ts:337`).
- **Env clobbering**: `ProxyEnvironment` captures the startup snapshot once;
  `restore()` puts back the exact startup values including deleting keys that
  were unset (`src/proxy/env.ts:104-117`). `NO_PROXY` always includes
  `127.0.0.1`, `localhost`, `::1`, `[::1]` (fix from `2a07ff2`), merged
  case-insensitively with captured and user values (`env.test.ts` covers the
  bracketed `[::1]` form and exact-snapshot restore).
- **SSRF**: `forwardRequest` accepts only `http:` absolute targets and rejects
  userinfo in the target (`bridge.ts:875-899`); HTTPS destinations must go
  through the authenticated CONNECT path.

### Protocol

- **CONNECT head/leftover ordering** (`bridge.ts:1143-1145`): `200` to client
  first, then pipelined `head` to upstream, then any post-handshake `leftover`
  to client — correct direction and order for both. The upgrade path writes
  request head to upstream, then leftover (upstream's early response bytes) to
  the client (`bridge.ts:1085-1088`) — also correct. A pipelined-CONNECT-head
  test exists (`bridge.test.ts:120`, commit `0f253f4`).
- **SOCKS5**: leftover bytes are `unshift`ed back onto the paused socket and
  resumed (`bridge.ts:924-926`); handshake uses a hard `withDeadline` that
  destroys the socket on timeout so a half-open upstream cannot hang the
  bridge (`bridge.ts:188-207`); reply BND.ADDR (IPv4/IPv6/domain) is fully
  consumed before `detach()` (`bridge.ts:491-503`); RFC 1929 auth offered only
  when credentials exist (`bridge.ts:432`).
- **Hop-by-hop**: correct sets for both normal and upgrade paths; response
  direction strips `Proxy-Authenticate` (documented behavior in
  `docs/protocol-support.md:120-123`).

### Lifecycle / races

- **Manager refcount + shared slot**: `acquireSharedManager` serializes all
  acquire/release through the `serial()` queue (`src/server/shared.ts:34-43`),
  so an acquire cannot observe a slot a concurrent last release is disposing
  (the merge-blocker fix, `5732c83`). Unhealthy managers are disposed and
  recreated; only the last lease disposes (`shared.ts:95-133`).
- **Graceful drain**: on route switch and on disable, the old bridge drains via
  `close({ graceful: true })` (30 s default) while new connections go to the
  new bridge; `dispose()` force-closes everything still retiring. Environment
  is restored *before* bridges close so a request during teardown can never be
  sent to a dying bridge (`src/proxy/manager.ts:468-480`, `:521-526`).
- **Failure rollback**: a failed `Bridge.start` restores the previous working
  route (or the startup snapshot) before rethrowing, and reports `lastError`
  (`manager.ts:500-511`, tested by `manager.test.ts:381`).
- **Mutation queue**: all mutations go through `mutate()`'s serialized tail;
  `dispose()` is idempotent and rejects later mutations
  (`manager.test.ts:515`).

### Correctness

- **URL parsing**: `socks5://host:port` without a trailing slash is fixed by
  adding the slash before the WHATWG parse (`src/server/url.ts:3-15`),
  tested alongside the shared normalizer. Bare `host:port` and `web://`
  aliases are handled; paths/queries/fragments and bad ports rejected.
- **IPv6**: bracketed literals accepted in proxy URLs, CONNECT targets and
  probe targets (`splitHostPort` tests, `types.test.ts:129-144`); SOCKS5
  ATYP=0x04 encoding via `expandIPv6`/`socksAddress`
  (`bridge.ts:347-384`); `formatAuthority` brackets IPv6 in CONNECT lines.
- **NO_PROXY precedence**: loopback bypass is always merged in, so the
  CLI↔service connection is never proxied; e2e proves the disabled state goes
  direct while the loopback server connection keeps working throughout.

### Docs vs code

`README.md` and `docs/architecture.md` + `docs/protocol-support.md` claims
were cross-checked against the code: bridge binding, per-run random
credentials, scheme/DNS table for socks5 vs socks5h, restart-on-switch
behavior, hop-by-hop rules, auth scope (Basic + RFC 1929 only), and the
"new connections only" limitation all match the implementation. Two small
inaccuracies are listed below.

## Findings

### Blocking

None.

### Non-blocking (docs)

1. **README.md:527 — wrong env var name in the integration-test example.**
   The command shows `OPencode_PROXY_TEST_SOCKS=...` but the test reads
   `OPENCODE_PROXY_TEST_SOCKS` (`test/integration/real-socks.test.ts:5`).
   Copy-pasting the documented command silently runs nothing (the tests skip).
   Minimal fix: correct the casing in the README.
2. **docs/architecture.md:18 — stale sentence: "OpenCode's WebSocket path reads
   them too."** This contradicts `src/server/provider.ts:4-7` and
   `docs/protocol-support.md:25`, which state Bun's native WebSocket client
   ignores the proxy variables (which is exactly why `forceHttpTransport`
   exists). Minimal fix: replace with a sentence pointing at
   `forceHttpTransport` / the WSS requirement.

### Non-blocking (minor code observations)

3. `src/proxy/bridge.ts:548-558` — `probe()` passes one timeout value to both
   the TCP connect and the proxy handshake, so worst-case wall time is ~2×
   the configured probe timeout (16 s at the default 8 s). Harmless; a
   combined deadline would be marginally tighter.
4. `src/proxy/bridge.ts:813` — the early length-equality return technically
   leaks the expected credential length, but the password is 18 random
   base64url bytes and the username is fixed, so the leaked information is
   nil. No change needed.
5. `src/proxy/bridge.ts:364-384` — `expandIPv6` rejects IPv4-mapped forms
   (`::ffff:127.0.0.1`). Only reachable for exotic SOCKS5 targets; acceptable.
6. `src/proxy/manager.ts:186` — `wasEmpty` in the options-merge condition is
   effectively redundant (empty state always has `activeId === null`). Cosmetic.

## Test gaps

- **E2E covers HTTP upstreams only.** The live-switching e2e exercises
  `http://` proxies A/B; `https://` (TLS-to-proxy) and SOCKS5 paths are
  covered by unit fixtures and the opt-in gated real-socks test, but never
  end-to-end through a real OpenCode server. Acceptable, but worth one e2e
  scenario with a SOCKS5 upstream if this surface keeps growing.
- **`serial()` concurrency is untested under real contention.**
  `test/unit/server-shared.test.ts` acquires/releases sequentially. A test
  firing two `acquireSharedManager` calls in the same tick (and an acquire
  racing a last release) would lock in the `5732c83` fix.
- **Duplicate/comma-joined `Proxy-Authorization` rejection**
  (`bridge.ts:799-801`) has no dedicated unit case; only missing/bad auth is
  tested.
- **IPv6 SOCKS5 address encoding** (`expandIPv6`/`socksAddress`, ATYP=0x04)
  has no unit test; IPv6 is tested only at the URL/`splitHostPort` layer.
- Style note: `server-shared.test.ts` uses `node:test` while the rest of the
  suite uses `bun:test`. It runs fine under both; not worth churning.

## Merge checklist

- [x] Fast-forward onto `main` (`5732c83`) — done before review.
- [x] `npx tsc --noEmit` clean.
- [x] `npx -y bun@1.4.4 test` — 132 pass / 0 fail (2 opt-in skips).
- [x] `npm run test:e2e` — PASS, live switching proven with per-proxy request
      counts and distinct bridge ports.
- [x] No code changes on this branch; only artifact is this document.
- [x] Docs cross-checked; two low-severity doc fixes listed above.
- [ ] Follow-ups (optional, separate branch): README env-var casing fix;
      architecture.md WebSocket sentence; concurrency test for `serial()`;
      SOCKS5/https e2e scenario.
- [x] Do not push (per review instructions).