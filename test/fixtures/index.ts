/**
 * Reusable local fixtures for proxy tests.
 *
 * Every server binds to loopback on an ephemeral port and uses only Node
 * builtins, so tests never depend on internet access. Import these from bridge,
 * manager or later integration tests:
 *
 * - `startEchoServer`       byte-for-byte TCP echo target for CONNECT tunnels
 * - `startHttpOrigin`       local HTTP origin with plain, echo and stream routes
 * - `startHttpProxy`        HTTP forward proxy with CONNECT + absolute-form
 * - `startSocks5Server`     SOCKS5 server with no-auth and RFC 1929 auth
 * - `connectSocket`, `readHttpHead`, `readBytes`, ... raw socket helpers
 */
export * from "./io.js"
export * from "./echo.js"
export * from "./http-origin.js"
export * from "./http-proxy.js"
export * from "./socks5.js"
