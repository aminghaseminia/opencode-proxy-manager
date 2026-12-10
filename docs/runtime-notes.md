# Runtime notes: OpenCode v2.2.0 plugin assumptions

> **Historical research notes.** These experiments informed the implementation.
> Current behavior is documented in [`README.md`](../README.md) and
> [`docs/architecture.md`](architecture.md); some conclusions here predate the
> final implementation.

Empirical verification of the assumptions behind `opencode-proxy-manager` on the
installed OpenCode v2.2.0 (`/opt/homebrew/bin/opencode`, macOS arm64). All tests
ran in a throw-away worktree and a throw-away `HOME`/XDG tree. The real
`~/.config/opencode`, the real background service and real provider credentials
were never used.

Test host:

| Item | Value |
| --- | --- |
| OpenCode | `opencode v2.2.0` |
| Node | `v26.14.0` |
| Bun used by the host | host embedded Bun (plugin code ran under Bun) |
| Bun for client script | `npx -y bun@1.4.4` |
| Plugin SDK | `@opencode/plugin@2.2.0` in the repo `node_modules` |
| Platform | darwin arm64 |

## Isolation recipe

Every command used an isolated tree and `--standalone` or an explicit
`opencode serve` process. A representative setup:

```sh
BASE=$(mktemp -d /private/var/folders/.../opencode-runtime.XXXXXX)
mkdir -p "$BASE"/{home,config/opencode,data,cache,state,work,plugin/src}

env -i \
  HOME="$BASE/home" \
  PATH=/opt/homebrew/bin:/usr/bin:/bin \
  XDG_CONFIG_HOME="$BASE/config" \
  XDG_DATA_HOME="$BASE/data" \
  XDG_CACHE_HOME="$BASE/cache" \
  XDG_STATE_HOME="$BASE/state" \
  PROBE_LOG="$BASE/probe.log" \
  /opt/homebrew/bin/opencode run --standalone --model mock/test "hi"
```

`$BASE/config/opencode/opencode.json` was the only config used:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/to/plugin"]
}
```

The log under test was `$XDG_DATA_HOME/opencode/log/opencode.log`, never the
real `~/.local/share/opencode/log/opencode.log`. The test working directory was
under `$BASE` so parent `.opencode/plugins` discovery did not reach the real
home directory.

`opencode debug paths` with these variables reported:

```text
home    $BASE/home
data    $BASE/data/opencode
cache   $BASE/cache/opencode
config  $BASE/config/opencode
state   $BASE/state/opencode
log     $BASE/data/opencode/log
db      $BASE/data/opencode/opencode.db
```

## 1. Local plugin loading

### Package shape

The test package used exactly the shape proposed for this plugin:

```json
{
  "name": "runtime-probe-plugin",
  "version": "0.0.0",
  "type": "module",
  "exports": {
    ".": "./src/index.ts",
    "./tui": "./src/tui.ts",
    "./rpc": "./src/rpc.ts"
  }
}
```

`src/index.ts` ended with:

```ts
export default Plugin.define({ id: "runtime-probe", async setup(ctx) { /* ... */ } })
```

### What the host did

`plugins: ["/absolute/path/to/plugin"]` was accepted. The server log showed the
directory being resolved to the `"."` export, with no `./server` export in the
package:

```text
level=INFO msg="loading plugin" id=/tmp/.../plugin entrypoint=file:///tmp/.../plugin/src/index.ts role=server
```

`setup` ran and the context contained the expected domains:

```json
{"event":"setup:start","version":"2.2.0","location":"/tmp/.../work",
 "hasStorage":true,"hasRpc":true,"hasTool":true,"options":{}}
```

After the location was loaded, `GET /api/plugin` (authenticated) returned:

```json
{
  "id": "runtime-probe",
  "source": { "type": "local", "path": "/tmp/.../plugin" },
  "features": { "server": true, "tui": true, "rpc": true },
  "state": { "status": "active" }
}
```

`Plugin.define` from `@opencode/plugin` is the supported export shape. Both
`import { Plugin } from "@opencode/plugin"` and
`import { Plugin } from "@opencode/plugin/tui"` worked in their respective
processes.

### `@opencode/plugin` comes from the host, not from plugin `node_modules`

This was tested two ways.

1. The first plugin directory had **no `node_modules` at all**. Static
   resolution failed:

   ```text
   Cannot find package '@opencode/plugin' imported from .../plugin/src/index.ts
   Cannot find package 'effect' imported from .../plugin/src/index.ts
   ```

   The plugin nevertheless loaded and `setup` ran, because the host injects
   `@opencode/plugin`, its subpaths and `effect` into the plugin runtime. A
   later probe imported `Effect` from `effect` and logged
   `typeof Effect.succeed === "function"`, confirming the injection.

2. A fake `node_modules/@opencode/plugin` was then placed inside the plugin
   directory. Its `define` set a marker on the plugin object. The loaded plugin
   had no marker:

   ```json
   {"event":"setup:start","moduleSource":"host-module",
    "pluginDefineType":"function","moduleMarker":null}
   ```

   Yet `import.meta.resolve("@opencode/plugin")` and
   `Bun.resolveSync("@opencode/plugin", ...)` both pointed at the **local fake**
   file:

   ```json
   {
     "@opencode/plugin": "file:///tmp/.../plugin/node_modules/@opencode/plugin/index.js",
     "@opencode/plugin/rpc": "file:///tmp/.../plugin/node_modules/@opencode/plugin/rpc.js"
   }
   ```

Conclusion: the host runtime module mapping wins over a plugin-local copy, but
`import.meta.resolve`/`Bun.resolveSync` describe only static resolution. Do not
use either for runtime feature or version detection.

### `opencode plugin list` caveat

With a valid local plugin configured, this command printed `No plugins found`
and terminated before `setup` ran:

```text
$ opencode plugin list --standalone
No plugins found
```

The `/api/plugin` route showed the plugin correctly only after the location was
loaded. `plugin list` is not a reliable check for local plugin loading.

### Plugin options

The object form works and is available as `ctx.options`:

```json
{
  "plugins": [
    { "package": "/absolute/path/to/plugin", "options": { "foo": "bar" } }
  ]
}
```

Observed in `setup:start`:

```json
{"options":{"foo":"bar"}}
```

### Setup runs once per location, and the module is re-evaluated each time

This is the most important loading result. In one server process, loading two
locations produced two module evaluations and two `setup` calls:

```json
{"event":"module:init","globalCount":1,"url":"file:///tmp/.../plugin/src/index.ts"}
{"event":"setup:start","location":"/tmp/.../work"}
{"event":"module:init","globalCount":2,"url":"file:///tmp/.../plugin/src/index.ts"}
{"event":"setup:start","location":"/Users/<user>"}
```

`globalCount` came from a value stored on `globalThis`, so `globalThis` survives
module re-evaluation, but a module-scoped variable would not. A location eviction
(`DELETE /api/debug/location`) called the cleanup returned by `setup`, and a
later request re-evaluated and set up the plugin again.

Implication for the proxy manager: it cannot assume one instance per process.
A bridge, environment snapshot and mutation queue must be process-wide, not
module-wide, and cleanup must be reference-counted across locations.

## 2. Storage

`ctx.storage.get`/`set` worked with plain JSON. The first `setup` read
`undefined`, then wrote `count: 1`. A second setup in the same process (the
second location) read `count: 1` and wrote `count: 2`. After stopping the whole
server and starting a new one with the same isolated data directory, the next
setup read `count: 2` and wrote `count: 3`:

```json
{"event":"storage:read","prior":null}
{"event":"storage:write","state":{"count":1,"marker":"server1"}}
{"event":"storage:read","prior":{"count":1,"marker":"server1"}}
{"event":"storage:write","state":{"count":2,"marker":"server1"}}
{"event":"storage:read","prior":{"count":2,"marker":"server1"}}
{"event":"storage:write","state":{"count":3,"marker":"server2"}}
```

The same state was also read by a TUI server process and by separate
`opencode run --standalone` processes. Persistence is real and survives process
restart.

The data lives in the isolated SQLite database, not in a JSON file:

```text
$ sqlite3 "$XDG_DATA_HOME/opencode/opencode.db" ".schema kv"
CREATE TABLE `kv` (`key` text PRIMARY KEY, `value` text NOT NULL, ...);

$ sqlite3 ... "SELECT key, value FROM kv WHERE key LIKE 'plugin:%runtime-probe%';"
plugin:00720075006e00740069006d0065002d00700072006f00620065:runtime-probe/state
{"count":15,"at":"...","pid":92820,"marker":"api-cli2"}
```

The key prefix is `plugin:` followed by the plugin ID encoded as UTF-16LE hex,
then the user key. The value is JSON.

Storage is **global to the plugin ID**, not scoped to `ctx.location`: the
`/tmp/.../work` and default-location instances read and wrote the same key.
This is useful for one canonical `ProxyState`, but it also means two plugin
instances can race on read-modify-write unless mutations are serialized
process-wide.

The Promise storage surface is `get(key)`, `set(key, json)`, `remove(key)` and
`scan({ prefix })`; this verification exercised `get` and `set` only (both are
async).

## 3. RPC

### Definition and registration

The actual `ProxyRpc` from `src/rpc.ts` (`id: "proxy-manager"`, nine methods,
`events: {}`) was imported from the repo into a test plugin, registered with
`ctx.rpc.register`, and called in all of these ways.

Self-call from `setup`:

```ts
const registration = await ctx.rpc.register(ProxyRpc, handlers)
const client = ctx.rpc(ProxyRpc)
const result = await client.status({})
```

The exact status schema, including `type: ["string", "null"]` and `anyOf` with
`null`, was accepted and round-tripped:

```json
{"output":{"status":{"enabled":false,"activeID":null,"active":null,
 "proxies":[],"bridgePort":null,"envApplied":false,
 "noProxy":"127.0.0.1,localhost,::1","probe":"api.openai.com:443","lastError":null}}}
```

The host exposes RPC at:

```text
POST /api/rpc/{rpcID}/{method}
body: {"input": <method input>}
response: {"output": <method output>}
```

Example raw call:

```sh
curl -X POST \
  -H "Authorization: Basic $(printf 'opencode:%s' "$PASSWORD" | base64)" \
  -H 'content-type: application/json' \
  -d '{"input":{}}' \
  "http://127.0.0.1:$PORT/api/rpc/proxy-manager/status?location%5Bdirectory%5D=$ABS_DIR"
```

`location` is required by the HTTP route. Without it the server returns
`InvalidRequestError: Expected object | undefined at ["location"]`. With the
query parameter omitted in `opencode api`, the CLI uses the current working
directory.

### `opencode api`

This works, including the real `ProxyRpc`:

```sh
env -i HOME=... XDG_CONFIG_HOME=... ... \
  opencode api --standalone rpc.call \
    --param rpcID=proxy-manager \
    --param method=status \
    --data '{"input":{}}'
```

`rpcID` and `method` are path parameters; putting them in the JSON body fails
with `Missing path parameter: rpcID`.

### Generated client

This works with `@opencode/client` (run under Bun 1.4.4 for the probe):

```ts
import { OpenCode } from "@opencode/client"
// The probe imported the definition by absolute path; a package self-reference
// to `opencode-proxy-manager/rpc` resolves to the same export.
import { ProxyRpc } from "/absolute/path/to/plugin/src/rpc.ts"

const client = OpenCode.make({
  baseUrl: "http://127.0.0.1:47733",
  headers: { authorization: "Basic " + Buffer.from(`opencode:${password}`).toString("base64") },
})

const proxy = client.rpc(ProxyRpc)
const status = await proxy.status({}, { location: { directory: "/project" } })
```

Response observed from the probe RPC:

```json
{"ok":true,"pid":92500,"count":15}
```

### From the TUI

`context.client.rpc(ProxyRpc)` also works from a TUI plugin. During TUI setup:

```ts
const result = await context.client.rpc(ProbeRpc).ping({}, { location: context.location })
```

produced a call against the server process:

```json
{"event":"tui:rpc:ok","count":33,"location":"/tmp/.../work"}
```

### Per-location registry

Registering the same RPC ID from two location instances did not error. Each
location has its own registration/endpoint view. If the manager keeps one
process-wide state object, all per-location endpoints should delegate to it;
otherwise different locations would report different bridge state.

## 4. Environment proxy behavior

### Test rig

- Mock OpenAI-compatible provider on `127.0.0.1:<mock>`, exposed as
  `http://localtest.me:<mock>/v1` and as a self-signed
  `https://localtest.me:<tls>/v1`.
- Logging HTTP proxy on `127.0.0.1:<proxy>` that logs `CONNECT` and absolute-form
  requests, then forwards directly. A second instance required Basic auth.
- Provider config:

  ```json
  {
    "providers": {
      "mock": {
        "name": "Mock OpenAI",
        "package": "@opencode/ai/providers/openai-compatible",
        "settings": {
          "baseURL": "http://localtest.me:<mock>/v1",
          "apiKey": "sk-mock-dummy"
        },
        "models": {
          "test": {
            "modelID": "mock-model",
            "name": "Mock Test",
            "capabilities": { "tools": true, "input": ["text"], "output": ["text"] },
            "limit": { "context": 8192, "output": 1024 }
          }
        }
      }
    }
  }
  ```

- The plugin set `process.env.HTTPS_PROXY` and `process.env.HTTP_PROXY` inside
  `setup`, or via an RPC method on the running server.

### Direct baseline

With no proxy variables, two provider requests reached the mock directly and
the logging proxy saw nothing:

```text
mock lines = 2
proxy lines = 0
```

The two requests are the session title request and the actual chat request.
Both use the provider.

### Cold start with plugin-set environment

With `setup` setting:

```ts
process.env.HTTPS_PROXY = "http://127.0.0.1:<proxy>"
process.env.HTTP_PROXY = "http://127.0.0.1:<proxy>"
```

the next `opencode run --standalone --model mock/test "hi"` sent both requests
through the proxy:

```json
{"event":"http","method":"POST","target":"http://localtest.me:52908/v1/chat/completions"}
{"event":"http","method":"POST","target":"http://localtest.me:52908/v1/chat/completions"}
```

This was the first confirmation that `setup` runs before provider traffic and
that Bun picks up the changed environment.

### HTTPS / CONNECT

With an HTTPS provider URL and `HTTPS_PROXY` set, the proxy saw a tunnel:

```json
{"event":"connect","target":"localtest.me:52991"}
```

and the TLS mock received both requests. A self-signed test certificate needed
`NODE_TLS_REJECT_UNAUTHORIZED=0` for this local test only; that is a test-rig
detail, not a plugin assumption.

One run reused a single `CONNECT` tunnel for both requests. Another run opened
two tunnels concurrently for the title and chat requests. The bridge must
support long-lived keep-alive tunnels and concurrent connections.

### Live toggle in one running server

A server was started with no proxy variables. A session prompt went directly to
the mock. Then, without restarting the server, RPC calls set `HTTPS_PROXY` and
`HTTP_PROXY`; the next prompt used the proxy. RPC calls then removed both
variables; the next prompt went direct again:

```text
before clear: proxy lines = 2, mock lines = 2
after clear:  proxy lines = 2, mock lines = 3
```

The reverse direction was also tested: direct request first, then set the
environment, then another request. The second request was proxied, so Bun did
not keep using the direct pooled connection:

```text
direct prompt:  proxy lines = 0
set HTTPS_PROXY
next prompt:    proxy lines = 1
```

Changing the proxy URL from proxy A to proxy B while the server was running also
worked; proxy B saw the next request. This validates live switching as long as
each new route uses a new local bridge port (or at least a distinct proxy URL).

**Core assumption confirmed:** changing `process.env` in a running plugin
affects Bun `fetch` on the next request, in both directions, with no restart.

### Basic proxy authentication

Bun sends `Proxy-Authorization` from credentials embedded in the proxy URL. A
proxy requiring Basic auth accepted both an absolute-form HTTP request and a
CONNECT:

```json
{"event":"http","authorized":true,"auth":"Basic <redacted>"}
{"event":"connect","authorized":true,"auth":"Basic <redacted>"}
```

This validates the bridge design that puts a random Basic-auth credential in
the proxy URL. The bridge must strip `Proxy-Authorization` before forwarding to
the target.

### `NO_PROXY`

With the proxy set and `NO_PROXY=localtest.me`, the proxy saw zero requests and
the mock received the requests directly:

```text
proxy lines = 0
mock lines = 2
```

With a loopback provider URL and `NO_PROXY=127.0.0.1`, the proxy likewise saw
zero requests.

### Loopback is not bypassed automatically

With `HTTP_PROXY` set and no `NO_PROXY`, Bun proxied a request to
`http://127.0.0.1:<mock>/v1/chat/completions`:

```json
{"event":"http","method":"POST","target":"http://127.0.0.1:52908/v1/chat/completions"}
```

So Bun does not silently exempt loopback when a proxy variable is present. The
proxy manager must merge `127.0.0.1`, `localhost`, `::1` (and ideally `[::1]`)
into `NO_PROXY` before or together with setting `HTTP_PROXY`/`HTTPS_PROXY`.
Otherwise OpenCode's own loopback traffic can be sent to the bridge, which is
both a recursion risk and a source of confusing failures.

## 5. TUI

A local package with the same exports was launched through a PTY:

```sh
opencode --standalone   # with isolated HOME/XDG, cwd = test work directory
```

The TUI part loaded from `<plugin>/src/tui.ts`:

```json
{"event":"tui:setup:start","moduleSource":"host-module","version":"2.2.0","location":"/tmp/.../work"}
{"event":"tui:setup:done"}
```

A toast appeared (`runtime-probe TUI loaded`), a `keymap.layer` command with
`slash: { name: "proxy-test" }` appeared in the slash autocomplete as
`/proxy-test   Runtime probe`, and pressing Enter ran it:

```json
{"event":"tui:command:run","command":"runtime-probe.hello"}
```

The toast `runtime-probe slash command ran` was rendered. A TUI RPC call during
setup also reached the server plugin (see section 3), so the TUI can drive the
manager through `context.client.rpc(ProxyRpc)`. The TUI imported the contract
through its package self-reference, `import { ProbeRpc } from
"runtime-probe-plugin/rpc"`, which resolved through the package `./rpc` export.

Loading path from the installed SDK (`@opencode/plugin/dist/host.js`):

- a local directory with `package.json` `name` and `exports` resolves its TUI
  entry through `entry(["tui"])`, i.e. the package's `./tui` export;
- without `name`/`exports`, it falls back to a file named `tui` (`.ts`, `.tsx`,
  `.js`) at the directory root;
- the host loads the TUI parts of the plugins its server loads. A combined
  server+TUI plugin configured in `opencode.json(c)` therefore loads both parts;
  a TUI-only package belongs in `cli.json`.

`@opencode/plugin/tui` is also provided by the host runtime, not by a plugin
copy. Static `import.meta.resolve("@opencode/plugin/tui")` from the server part
is not a useful availability probe: in the probe it failed because the local
fake package had no `./tui` export, while the TUI process still resolved and
loaded the host-provided part.

## 6. Tool registration (side result)

`ctx.tool.transform(editor => editor.add(...))` works. `ctx.tool.list()` inside
`setup` included the new tool:

```json
{"event":"tool:list","count":21,"names":["...","write","runtime_probe"]}
```

However, with the default Code Mode agent, the tool was **not** in the
top-level `tools` array sent to the model. It was advertised inside the Code
Mode catalog:

```text
- runtime_probe (1 tool)
  - tools.runtime_probe(): Promise<string | null> // Return runtime probe data ...
```

With `options: { codemode: false }` on the tool definition, `runtime_probe`
appeared in the top-level `tools` array:

```json
["edit","glob","grep","question","read","runtime_probe","shell","skill","subagent","webfetch","websearch","write","execute"]
```

For the proxy manager's `proxy_*` tools, decide explicitly whether they are
Code Mode tools (default) or direct tools (`codemode: false`), and document how
agents should call them.

## Commands used (representative)

```sh
# Server with isolated state and a known port
env -i HOME="$BASE/home" PATH=/opt/homebrew/bin:/usr/bin:/bin \
  XDG_CONFIG_HOME="$BASE/config" XDG_DATA_HOME="$BASE/data" \
  XDG_CACHE_HOME="$BASE/cache" XDG_STATE_HOME="$BASE/state" \
  PROBE_LOG="$BASE/probe.log" \
  opencode serve --hostname 127.0.0.1 --port 47737

# End-to-end provider run
env -i ... opencode run --standalone --model mock/test "hi"

# RPC through the CLI (defaults location to cwd)
env -i ... opencode api --standalone rpc.call \
  --param rpcID=proxy-manager --param method=status \
  --data '{"input":{}}'

# Raw HTTP RPC
curl -X POST -H "Authorization: Basic <base64(opencode:password)>" \
  -H 'content-type: application/json' -d '{"input":{}}' \
  "http://127.0.0.1:47737/api/rpc/proxy-manager/status?location%5Bdirectory%5D=<abs>"

# Storage inspection
sqlite3 "$BASE/data/opencode/opencode.db" ".schema kv"
sqlite3 "$BASE/data/opencode/opencode.db" \
  "SELECT key, value FROM kv WHERE key LIKE 'plugin:%';"

# TUI in a PTY
python3 pty_driver.py "$BASE"   # runs: opencode --standalone
```

## Checklist

### Confirmed

- [x] A local plugin directory configured by absolute path in `plugins` loads
      its `"."` export as the server part.
- [x] The proposed `exports` map (`.`, `./tui`, `./rpc`) is sufficient; no
      `./server` export is required.
- [x] `Plugin.define({ id, setup })` is the working server export shape.
- [x] `@opencode/plugin`, `@opencode/plugin/rpc`, `@opencode/plugin/tui` and
      `effect` are provided by the host runtime. Server imports worked with no
      plugin `node_modules`, and the TUI part loaded even though the local fake
      package had no `./tui` export.
- [x] A plugin-local `node_modules/@opencode/plugin` is overridden by the host
      module; `import.meta.resolve` does not reflect this.
- [x] `ctx.storage.get`/`set` persist JSON across a full server process restart
      in the isolated data directory (SQLite `kv`).
- [x] Storage is global per plugin ID, shared across locations.
- [x] `Rpc.define`/`ctx.rpc.register` work; self-calls, HTTP, `opencode api`,
      the generated client and the TUI client all reach the real
      `ProxyRpc`/`ProxyRpc.status`.
- [x] The `./rpc` export resolves through package self-reference in the TUI
      (`import { ProbeRpc } from "runtime-probe-plugin/rpc"`).
- [x] RPC is `POST /api/rpc/{rpcID}/{method}` with `{"input": ...}` and returns
      `{"output": ...}`; the raw route needs a `location` query.
- [x] Plugin `setup` can set `HTTP_PROXY`/`HTTPS_PROXY` and the next Bun
      provider `fetch` uses them (HTTP absolute-form and HTTPS CONNECT).
- [x] Changing/clearing those variables in a running server takes effect on the
      next request, in both directions.
- [x] Switching from proxy A to proxy B at runtime works.
- [x] Bun sends Basic `Proxy-Authorization` from proxy URL credentials for both
      HTTP and CONNECT; the bridge's auth design is viable.
- [x] `NO_PROXY` bypasses the proxy for exact hostnames, including
      `localtest.me` and `127.0.0.1`.
- [x] Bun does not bypass loopback automatically when proxy variables are set.
- [x] A local plugin's `./tui` part loads in the TUI, registers a slash command,
      and renders/runs it.
- [x] A TUI plugin can call the server RPC through `context.client.rpc(...)`.
- [x] `ctx.tool.transform` registers tools and `ctx.tool.list()` sees them.
- [x] Plugin options (object form) reach `ctx.options`.

### Unconfirmed / not tested

- [ ] Real background service (`opencode service`), desktop app, or a remote
      server. All tests used `--standalone` or an explicit `opencode serve`.
- [ ] Linux/Windows differences in Bun proxy handling.
- [ ] `ALL_PROXY` fallback, SOCKS5 upstream, HTTPS-to-proxy upstream, and proxy
      auto-config.
- [ ] WebSocket provider transport through the bridge.
- [ ] RPC events (`events.emit`/`events.on`) and their durability.
- [ ] Bridge stability under large streams, long-lived sessions, many parallel
      tunnels, and mid-stream proxy changes.
- [ ] Multiple simultaneous locations actually running the manager and sharing
      one bridge (architecture not implemented yet; the per-location load
      behavior was observed).
- [ ] Cleanup/restore ordering when several location instances are unloaded.
- [ ] Proxy URL credentials containing URL-reserved characters (only a simple
      `opencode:secret` pair was tested).
- [ ] `ctx.storage` concurrent read-modify-write behavior across instances.
- [ ] The Effect plugin API (this plugin uses the Promise API).

## Blocking issues for the proxy manager

1. **One plugin instance per location, with a fresh module evaluation.**
   `setup` is not process-global. In a server that serves more than one
   location, the plugin is evaluated and set up again for each location, and
   `DELETE /api/debug/location` calls the previous `setup` cleanup. A
   module-scoped `let manager`/`let bridge` will therefore be duplicated or
   lost. The manager must live on `globalThis` under a well-known symbol (or an
   equivalent process-wide registry) with a reference count, or the plugin must
   deliberately activate in only one canonical location. Cleanup must decrement
   the count and only stop the bridge/restore the environment at zero.

2. **Storage and environment are process-global, but mutations are not.**
   `ctx.storage` is shared by every location instance and `process.env` is
   obviously shared. The current “serializes state mutations” design only
   covers one manager object. Two location instances can load, write state, start
   bridges, and apply/restore the environment concurrently. Move the mutation
   queue, bridge lifecycle and environment snapshot to the same process-wide
   singleton, and serialize all instances through it.

3. **Loopback must be in `NO_PROXY` before proxy variables are applied.**
   Bun proxied `http://127.0.0.1:<port>` when `HTTP_PROXY` was set and
   `NO_PROXY` was empty. The manager's loopback entries are not a nicety; they
   are required to avoid sending OpenCode's own local traffic through the
   bridge. Merge and apply `NO_PROXY` atomically with
   `HTTP_PROXY`/`HTTPS_PROXY`, and restore the prior value on disable/unload.
   Include at least `127.0.0.1`, `localhost`, `::1` and `[::1]`.

4. **The package currently points at files that do not exist.**
   `package.json` exports `.` to `src/index.ts` and `./tui` to `src/tui.ts`, but
   only `src/rpc.ts` and `src/proxy/types.ts` exist. Until `src/index.ts` and
   `src/tui.ts` are added, the real plugin cannot load its server or TUI part.
   The verified exports map itself is correct.

5. **Tool visibility depends on Code Mode.**
   With the default agent, a registered `proxy_*` tool is only listed inside
   the Code Mode catalog (`tools.proxy_...()` through `execute`), not in the
   top-level model tool list. Set `options.codemode: false` if the tools must be
   callable directly, or document and test the Code Mode path. This is a design
   decision, not an SDK failure.

6. **Do not use `import.meta.resolve`/`Bun.resolveSync` to detect host modules.**
   Both report the plugin-local `node_modules` copy even though the host module
   is what actually executes. Use the API surface itself, or the host-provided
   version, for any runtime check.

7. **Encode the bridge Basic-auth credentials in the proxy URL.**
   Bun correctly sends `Proxy-Authorization` for a simple `opencode:secret`
   URL. A random password containing `@`, `:`, `/`, `#` or `%` must be
   URL-encoded (or generated URL-safe) before it is placed in
   `http://user:password@127.0.0.1:port`, otherwise the URL will parse
   incorrectly. Also strip `Proxy-Authorization` before forwarding to the
   target.

## Suggested code changes for the supervisor

- Add `src/index.ts` and `src/tui.ts` (the exports map is already correct).
- Put the manager/bridge/environment snapshot on a process-wide registry, e.g.:

  ```ts
  const KEY = Symbol.for("opencode.proxy-manager.runtime")
  type Shared = { version: number; refs: number; manager?: ProxyManager }
  const shared = ((globalThis as any)[KEY] ??= { version: 1, refs: 0 }) as Shared
  shared.refs++
  // ... reuse shared.manager, or create it once ...
  return async () => {
    if (--shared.refs > 0) return
    await shared.manager?.dispose()
    delete (globalThis as any)[KEY]
  }
  ```

  Because the module is re-evaluated, guard by a version/health check rather
  than relying on `instanceof` across generations.
- Route all state mutations through one process-wide promise chain; do not let
  each location instance read-modify-write `ctx.storage` independently.
- Apply/restore `NO_PROXY` together with `HTTP_PROXY`/`HTTPS_PROXY`; never leave
  a window where the proxy is set without the loopback bypass list.
- Bridge: handle both absolute-form HTTP and `CONNECT`, support concurrent and
  keep-alive tunnels, require Basic auth, and remove `Proxy-Authorization`
  before forwarding. Do not buffer streams.
- Choose `options.codemode` for each `proxy_*` tool and write the tool docs for
  that mode.
- Keep `ProxyRpc` as defined; it was accepted by v2.2.0 as-is. Register it with
  `ctx.rpc.register` and call it from the TUI via
  `context.client.rpc(ProxyRpc)`.
- Consider documenting `opencode api rpc.call --param rpcID=proxy-manager ...`
  as a diagnostic path; `opencode plugin list` is misleading for local
  directories.

## Cleanup note

All test processes were started from the throw-away tree and killed after the
logs above were captured. No real service, real configuration, or real data was
modified. The temporary tree is removed after this note is committed.
