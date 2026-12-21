# Deployment Adapters

Adapters bridge pracht's platform-agnostic core to specific deployment targets.
Each adapter is a thin layer that translates between the platform's request
handling and pracht's Web Request/Response interface.

---

## Checking a prospective adapter

`pracht doctor --adapter <target>` forces live graph resolution in either
router. It selects the requested target for static export checks and
Wrangler checks without loading a second Vite config. Missing adapter
dependencies, missing conventional Wrangler config and per-platform ISG
guidance are advisory. A graph resolution failure or incompatible static
surface blocks the check. Every proposed target must satisfy the resolved
app constraints, including those from `_app.config.ts`. Plain doctor and
verify use the configured target. This check cannot simulate bindings or
conditional application code.

## Architecture

```
Platform Request (e.g. Node IncomingMessage, Worker/Function fetch)
  → Adapter converts to Web Request
  → Adapter checks: is this a static asset?
    → Yes: serve from dist/client/
    → No: is this a prerendered SSG/ISG page?
      → Yes: serve static HTML (check ISG staleness)
      → No: delegate to handlePrachtRequest()
  → Convert Web Response back to platform response
```

Every adapter implements this same flow. The differences are in how static files
are served and how ISG revalidation state is tracked.

### Background work (`waitUntil`)

Every adapter passes `handlePrachtRequest({ waitUntil })` its platform's way of
keeping work alive after the response. The runtime wraps it into the portable
`args.waitUntil(promise)` that loaders, middleware, API routes,
`head()`/`headers()`, and capability `run()` receive (see
[REQUEST_FLOWS.md](./REQUEST_FLOWS.md#background-work-waituntil)). Each
registered promise reaches the adapter already guarded: it never rejects, and
its failure has been reported with phase `"waitUntil"` through
`onRouteError`/`onApiError` or the console.

| Adapter | `waitUntil` passed to the runtime |
| --- | --- |
| Cloudflare | `(p) => executionContext.waitUntil(p)` — called through the context, since workerd rejects a detached method reference. The ISG regeneration render gets the same one. |
| Netlify | `(p) => context.waitUntil(p)` on the raw Functions v2 context, when present |
| Vercel | The handler context's `waitUntil` (Edge functions, and the context `createVercelNodeListener` mints), else the invocation's own from `globalThis[Symbol.for("@vercel/request-context")].get()` — the slot `@vercel/functions` reads, so no runtime dependency. The Node ISG listener also forwards each task to that global context and awaits its own list before resolving. |
| Node | A per-handler `createWaitUntilTracker()` (from `@pracht/core/server`). `handler.drain(timeoutMs)` waits for it; the generated entry calls it on `SIGTERM`/`SIGINT` after `server.close()`, bounded by `shutdownTimeoutMs` (default 10s), then re-raises the signal. Stale-ISG background regenerations are tracked in the same set. |
| Static / prerender | `prerenderApp()` and the static 404 render collect every task and await them (including tasks registered by tasks) before returning, success or failure. No timeout. |
| `pracht dev` | A tracker drained (5s bound) from the plugin's `closeBundle`, which Vite runs on `server.close()` — its own SIGTERM handler, and the SIGINT handler `pracht dev` installs. |

Without a `waitUntil` option (custom entries), registered work runs detached;
it is still guarded, so it never surfaces as an unhandled rejection.

For page routes, adapters must preserve the distinction between document
requests and route-state fetches (`x-pracht-route-state-request: 1` or
`?_data=1`). Cached or prerendered HTML should never satisfy a route-state
fetch, and HTML responses should vary on that header when both
representations can exist for the same URL. Prerendered HTML also carries
route and shell document headers from the build header manifest so static
responses match dynamic document responses.

---

## Adapter Interface

Each adapter exports three things:

### 1. Adapter factory (for the Vite plugin)

```typescript
// Example: Node adapter
import { nodeAdapter } from "@pracht/adapter-node";

pracht({ adapter: nodeAdapter() });
```

The factory returns a `PrachtAdapter` object that the Vite plugin uses to
generate the server entry module.

### 2. Request handler factory

```typescript
// Example: Node adapter
export function createNodeRequestHandler<TContext>(
  options: NodeAdapterOptions<TContext>,
): NodeRequestHandler; // (req, res) => Promise<void>, plus drain(timeoutMs?) and pending
```

A handler may pass `handlePrachtRequest` either a resolved app or the
authoring-shaped `defineApp()` result. `getResolvedApp` in `runtime-request.ts`
resolves the latter once per object (a `WeakMap` keyed by identity) and reuses
it, so per-app caches such as compiled href tables and the islands navigation
table survive across requests. The cost is that mutating that object after its
first request has no effect: a runtime route or option change needs a new
`defineApp()` result, which HMR already produces.

### 3. Entry module generator (for custom adapters)

```typescript
export function createNodeServerEntryModule(options?: NodeServerEntryModuleOptions): string;
```

The adapter factory calls the entry module generator internally to create a virtual module
(`virtual:pracht/server`) that bootstraps the server.

---

## Node Adapter (Phase 1)

### `createNodeRequestHandler(options)`

| Option          | Type                 | Description                                                     |
| --------------- | -------------------- | --------------------------------------------------------------- |
| `app`           | `PrachtApp`          | The resolved app from `defineApp()`                             |
| `registry`      | `ModuleRegistry`     | Lazy module importers                                           |
| `staticDir`     | `string`             | Path to `dist/client/`                                          |
| `viteManifest`  | `ViteManifest`       | Client asset manifest for injection                             |
| `createContext` | `(args) => TContext` | App-level context factory                                       |
| `trustProxy`    | `boolean`            | Honor forwarded headers for URL construction (default: `false`) |
| `canonicalOrigin` | `string`           | Fixed public origin for `request.url`; ignores request Host values |
| `basePathStripped` | `boolean`         | Declare that a trusted proxy removes Vite's deploy base before forwarding |
| `maxBodySize`   | `number`             | Maximum request body size in bytes (default: 1 MiB)             |
| `compression`   | `boolean`            | Brotli/gzip response compression via `Accept-Encoding` (default: `true`) |
| `earlyHints`    | `boolean`            | Send a `103 Early Hints` with the page's preloads before loaders run (default: `false`) |

### Trusted proxy configuration

Set `canonicalOrigin` to pin `request.url` to your known public origin and
avoid depending on `Host` / forwarded host headers at all. Absolute-form
(`http://...`) and network-path (`//...`) request targets are normalized to
path/query/hash before resolving against the canonical origin:

```typescript
createNodeRequestHandler({
  app: resolvedApp,
  registry,
  staticDir,
  canonicalOrigin: "https://app.example.com",
});
```

Without `canonicalOrigin`, the Node adapter derives the request URL from the
socket: protocol is inferred from TLS state, and host from the `Host` header.
Forwarded headers (`Forwarded`, `X-Forwarded-Proto`, `X-Forwarded-Host`) are
**ignored** unless `trustProxy: true` is enabled. Built Node apps warn when no
`canonicalOrigin` is configured, because app code that reads `request.url` can
otherwise inherit attacker-controlled `Host` values in misconfigured
deployments.

Set `trustProxy: true` when the Node server sits behind a trusted reverse proxy
(nginx, Cloudflare, a load balancer, etc.) that sets forwarded headers:

```typescript
createNodeRequestHandler({
  app: resolvedApp,
  registry,
  staticDir,
  trustProxy: true,
});
```

When enabled, header precedence is:

1. **RFC 7239 `Forwarded`** header (`proto=` and `host=` directives)
2. **`X-Forwarded-Proto`** / **`X-Forwarded-Host`**
3. Socket-derived values (fallback)

> **Security note:** `canonicalOrigin` is the safest option when your app uses
> `request.url` to build absolute URLs. If you rely on `trustProxy`, only
> enable it behind a proxy that overwrites forwarded headers.

By default, the Node adapter accepts a retained deploy base and maps its
base-prefixed public asset, document, and ISG URLs onto the base-free paths in
`dist/client/` and the build manifests. When the proxy instead removes Vite's
deploy base from the forwarded path, set `basePathStripped: true` independently
of the origin options:

```typescript
nodeAdapter({
  canonicalOrigin: "https://app.example.com",
  basePathStripped: true,
});
```

This is explicit because an upstream path such as `/my-project/about` is
ambiguous by inspection: it could be a retained `/my-project/` base followed
by route `/about`, or the already-stripped route `/my-project/about`. The flag
selects the latter and lets the runtime restore the public base only for the
URL exposed to `createContext()`, loaders, API handlers, and hydration state.
The proxy must also redirect the public bare `/my-project` URL to
`/my-project/`: after stripping, the origin cannot distinguish that URL from a
legitimate route whose base-free path is `/my-project`.

### Features

- **Static file serving**: reads from `dist/client/`, with the content type
  from core's `staticContentType()` (the one MIME table). Each lookup tries the
  spellings `staticPathCandidates()` names (see
  [Static paths](#static-paths-and-the-node-bridge)). Hashed assets under `/assets/` get `Cache-Control: public,
max-age=31536000, immutable`; HTML and other files get `public, max-age=0,
must-revalidate`. An immutable script, stylesheet, font, or source map (core's
`isImmutableSubresource()`, decided on the final `Cache-Control` and
`Content-Type`, so SVG, HTML, JSON, images, and anything a build header makes
revalidate are excluded) gets only `X-Content-Type-Options: nosniff` of the
default security headers and no `ETag` / `Last-Modified`:
`Permissions-Policy` and `X-Frame-Options` only govern documents,
`Referrer-Policy` only sets the policy for requests a stylesheet or module makes
(whose referrer is the asset URL) and equals the browser default, and an
`immutable` response is never revalidated. Clean URLs (e.g. `/about`) resolve
to `about/index.html`.
A path with no static file (every rendered route) is remembered for one second
per handler, at most 1,024 paths, so a busy route does not pay two failed
`lstat` calls per request; a file added to `dist/client/` at runtime is found
once its path's window ends.
Prerendered HTML receives route and shell document headers from
`dist/server/headers-manifest.json`. When the server entry's
`features.headersManifest` is `2` (the Node, Netlify, and Cloudflare adapters
declare `features: { headersManifest: 2 }`), the build writes it in the shared form `{ version: 2, sets, paths }`: each distinct
header set once, and every path naming its set by index, so the file grows with
the page count rather than with every page's headers. Static exports, Vercel,
and custom entries keep the flat `{ "<path>": { ...headers } }` map. Core's
`getManifestHeaders()` reads either form. Node, Cloudflare, and Netlify look recorded
headers up by the exact pathname, then without a trailing slash, then without
`/index.html`. Exact routes with raw Markdown
representations are recorded separately in `dist/server/markdown-manifest.json`.
SSG/ISG prerendering rejects dangerous
document headers such as `Set-Cookie`, `Authorization`, `Proxy-Authenticate`,
`WWW-Authenticate`, and secret-shaped custom `x-*` headers before they can enter
that manifest.
- **ISG revalidation**: checks `isg-manifest.json` for time and webhook
  revalidation metadata. Time revalidation compares file mtime against the
  configured window, serves stale HTML immediately, and refreshes the file in
  the background. Webhook revalidation is exposed at
  `POST /__pracht/revalidate` and regenerates named paths synchronously after
  authenticating `PRACHT_REVALIDATE_TOKEN`, in this process's `dist/client`
  only (`"scope": "instance"`): replicas behind a load balancer keep their own
  files until their time window passes. Route-state requests
  (`x-pracht-route-state-request` and `?_data=1`) bypass the cached HTML path
  so client navigation still reaches `handlePrachtRequest()`. Every ISG render
  (stale regeneration, webhook, and the cold render that writes a missing
  snapshot) uses a clean HTML request, and `createContext` receives a detached
  `req`/`res` pair mirroring it instead of the triggering request's, so no
  cookies, authorization, locale, or experiment headers reach the shared HTML.
  A regenerated page is one ISG snapshot (core `captureISGSnapshot()`: the
  HTML, the render's document headers minus transfer and credential-shaped
  ones, its own Cache-Control, the `buildId`, and the render time) published
  to `.index.html.<buildId>.pracht-isg.json` beside the build's HTML by one
  atomic rename, so a reader in any process sees one render's HTML with that
  render's headers. The build's `index.html` is never rewritten. A snapshot
  is served (through `serveISGSnapshot()`, also for the `/page/index.html`
  alias) with its own headers in place of the `headers-manifest.json` entry.
  A handler reads only its own build's file, so a redeploy into the same
  directory starts from its own HTML and headers, and two builds serving one
  directory during a rollover never overwrite each other's pages. A build id
  that is not a safe file name segment is replaced by a digest of it; a
  handler without a build id uses the unscoped `.index.html.pracht-isg.json`
  older releases wrote, which a handler with one still reads when the snapshot
  inside carries its id. A write never removes another build's snapshot: a
  process still serving that build during a rollover may hold no other copy
  of a webhook-only page, and `pracht build` empties the client directory
  anyway. Neither the snapshot nor
  the `.pracht-headers.json` file older releases wrote is ever served as a
  static file.
  ISG state is the local `staticDir` of one process: the webhook regenerates
  only on the replica that receives it, and single-flighting and snapshot
  identities are per process and host, so ISG is supported on one instance.
  When a snapshot cannot be written (a read-only `staticDir`), the cold render
  is still answered, the handler warns once with the error code, and stale
  regeneration of that file pauses for one revalidate window after each failed
  write instead of re-rendering on every request.
  Static and ISG files are
  streamed, and static responses other than immutable subresources support
  `ETag` / `Last-Modified` conditional revalidation and single byte ranges
  (`206`, `416`, `If-Range` by date; multi-range requests get the whole file).
- **Vite manifest**: the server bundle embeds the asset URLs it needs at build
  time; `pracht build` then moves the client manifest to
  `dist/server/.vite/client-manifest.json`, so no adapter serves it.
- **Response headers**: preserves multiple `Set-Cookie` headers from framework
  responses by writing them as an array to Node's `ServerResponse`.
- **Response compression**: brotli/gzip content negotiation on every response
  path — see below.

### Response compression

The Node adapter compresses responses by default, negotiated against the
request's `Accept-Encoding` header (the acceptable coding with the highest
q-value wins per RFC 9110, brotli preferred on ties and in unweighted lists
like `gzip, deflate, br`; an explicitly higher `identity` preference, `*`
wildcards, and `q=0` exclusions are honored, all via `node:zlib`):

- **Dynamic responses** — SSR/ISG documents, route-state JSON, API responses
  with compressible types — stream through a zlib transform (brotli quality 4)
  that flushes per written chunk, so incrementally produced bodies such as
  `text/event-stream` (SSE) reach the client as each event is written instead
  of sitting in the compressor's buffer until the stream ends.
- **Static assets and ISG snapshots** up to 1 MiB are compressed once per file
  version at higher quality and kept in a byte-bounded in-memory LRU
  (32 MiB) keyed by path + durable file identity + write generation, so hashed
  assets and regenerated ISG HTML pay the compression cost once — concurrent
  first requests to the same file share a single in-flight compression.
  Successful ISG writes are published as an atomic file replacement and
  therefore receive a new durable file identity. That identity remains private
  to local compression-cache keys; public ISG validators are content-derived,
  so sibling handlers and deployment replicas advertise the same ETag for the
  same snapshot while each handler advances its own cache generation to
  discard prior compressed bytes.
  The response reads through the same open file handle that supplied its size
  and validator, so a concurrent replacement cannot be admitted under stale
  metadata or bypass the cold-work byte budget. Even same-size rewrites on
  coarse-timestamp filesystems therefore remain distinct after a handler
  restart or in a sibling worker. Date-only
  revalidation is conservatively bypassed for mutable ISG snapshots while
  compression is enabled because an HTTP date cannot identify such a
  generation. Whole-file cold work is bounded by both bytes and concurrency,
  including content-derived validator hashing. Concurrent requests for the
  same snapshot share one hash; when the validator budget is full, the response
  safely omits its ETag instead of queuing another whole-file read. Excess
  distinct compression jobs, and all larger files, stream through zlib instead
  of queuing another buffered compression. This is runtime compression rather
  than build-time precompression; it also covers ISG documents rewritten on
  disk after the build.

What gets compressed: `text/*`, `application/json`, `application/javascript`,
`application/xml`, `application/wasm`, and any `+json`/`+xml` structured
syntax type (`image/svg+xml`, `application/manifest+json`, ...). Binary media
(images, fonts, video) is never re-compressed. Static `.wasm` assets are served
as `application/wasm`, so they follow the same compression path as dynamic
WebAssembly responses.

What is never touched: responses that already carry a `Content-Encoding`,
`Cache-Control: no-transform` responses, 1xx/204/205/206/304 statuses, Range
responses, integrity-protected responses (`Content-Digest`, `Repr-Digest`,
legacy `Digest`/`Content-MD5`), and bodies under 1 KiB when the size is known.
Because those integrity fields depend on the selected content encoding, the
adapter preserves their identity representation rather than forwarding a
digest that no longer matches the bytes on the wire.

Correctness guarantees:

- Compressible responses always carry `Vary: Accept-Encoding`, merged with any
  existing `Vary` members (e.g. `x-pracht-route-state-request`), even when the
  response goes out identity-encoded or the application answers a conditional
  request with `304` — so shared caches keep keying on the encoding.
- Encoded variants get their own collision-resistant weak ETag (a SHA-256
  digest of the identity tag and encoding, e.g. `W/"pracht-br-..."`), so
  an encoded validator cannot alias an application-provided identity tag; an
  identity tag that enters the adapter's reserved namespace is escaped. Thus
  `If-None-Match` revalidation can never answer an identity request with a
  cached brotli body or vice versa. Strong
  application ETags are weakened because streaming compression bytes can vary
  with chunk boundaries. For encoded dynamic requests, the adapter evaluates
  `If-Match` with strong comparison, then `If-None-Match` and
  `If-Modified-Since`, only after selecting the outgoing representation.
  `If-Match` takes precedence over `If-Unmodified-Since`, and `If-None-Match`
  takes precedence over `If-Modified-Since`. Valid quoted opaque tags can
  contain commas. Application-level identity validation therefore cannot
  short-circuit an encoded request with a cross-encoding `200` or `304`.
  Requests carrying `Range` retain their original validators and remain
  identity-encoded even when the application ignores the range and returns a
  full `200`; `206` responses are likewise never transformed.
- `HEAD` advertises the same negotiated `Content-Encoding`, variant ETag, and
  buffered compressed `Content-Length` as the corresponding `GET` while
  omitting the body (streamed compressed lengths remain unknown).
- If a dynamic body fails before any bytes are written, the adapter discards
  its staged compression metadata and returns an unencoded, non-cacheable 500.

**Behind a reverse proxy:** when nginx, Caddy, Cloudflare, or another
CDN/proxy in front of the Node server already compresses responses, disable
the adapter's compression so the body is not compressed twice and the proxy
can apply its own policy:

```typescript
nodeAdapter({ compression: false });
// or for custom entries:
createNodeRequestHandler({ app, registry, staticDir, compression: false });
```

### Early Hints

`earlyHints: true` passes an `onEarlyHints` callback to `handlePrachtRequest()`.
The runtime calls it once per page document request — after route middleware,
before the shell and route loaders — with the `Link` entries for the route's
stylesheets and, on full-hydration and SPA routes, the client entry and its
module preloads. The handler answers with `res.writeEarlyHints({ link })`,
skipping HTTP/1.0 clients and responses that already started. Static and ISG
files served from disk get no `103`: they carry the build's `Link` header and
have no server think time to hide.

Browsers process a `103` only over HTTP/2 and HTTP/3, and the generated server
speaks HTTP/1.1, so the option pays off only behind an HTTP/2 front end that
forwards `103` to the client (nginx with `early_hints`, for one). It is opt-in
because proxies that predate `103` support can treat it as the final response.

### WebSockets

Pracht's Node handler cannot serve WebSocket upgrades, and this is a property of
Node rather than a gap in the adapter: `http.Server` routes upgrade requests to
its `upgrade` event, not to the request handler, so a handshake never reaches
`handler(req, res)` at all. (With no `upgrade` listener attached, Node closes
those connections.)

Attach a WebSocket server to the same HTTP server instead. The
`configureServerFrom` entry option is the supported hook: it names a module
whose `configureServer(server)` export the generated entry calls (and awaits)
with the underlying `http.Server` after `createServer()` and before
`listen()`:

```typescript
// vite.config.ts
nodeAdapter({ configureServerFrom: "/src/server/websockets.ts" });
```

```typescript
// src/server/websockets.ts
import type { Server } from "node:http";
import { WebSocketServer } from "ws";

export function configureServer(server: Server) {
  const wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (req, socket, head) => {
    // Check the Origin header yourself here: browsers do not apply CORS to
    // WebSocket, so a cross-site page can otherwise open an authenticated
    // socket (cross-site WebSocket hijacking). Pracht's own
    // `api.requireSameOrigin` check cannot help — this never reaches pracht.
    if (req.headers.origin !== process.env.PRACHT_ORIGIN) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });

  wss.on("connection", (ws) => {
    ws.on("message", (message) => ws.send(String(message)));
  });
}
```

`pracht dev` calls the same export against Vite's dev HTTP server, again on
every restart (each restart builds a new server). The server it receives is a
proxy whose `upgrade` listeners skip Vite's own HMR handshakes
(`Sec-WebSocket-Protocol: vite-hmr` / `vite-ping`), so a listener that handles
every upgrade, like the one above, does not answer them a second time. Graph-only
servers (`inspect`, `verify`, ...) and Vite middleware mode never call it.

The generated entry only calls `createServer()` when it is the process
entrypoint, so importing `handler` and building the server yourself remains
supported — attach the same `upgrade` listener to your own
`createServer(handler)` in that case.

For upgrades served *through* pracht's routing (as an API route), use the
[Cloudflare adapter](#websockets-1). The Vercel adapter cannot serve them
either. For server→client streaming that works on every adapter — including
this one — use Server-Sent Events via `createEventStream()` from
`@pracht/core/server` (see the Streaming recipe in the docs app,
`examples/docs/src/routes/docs/recipes-streaming.md`): an SSE response is an
ordinary streaming `Response`, which the Node handler pipes without any of
the upgrade machinery.

### Generated entry options

When using `nodeAdapter()` in `vite.config.ts`, generated entries can import a context factory, tune body limits, and hook the underlying HTTP server:

```typescript
nodeAdapter({
  createContextFrom: "/src/server/context.ts",
  maxBodySize: 10 * 1024 * 1024,
  configureServerFrom: "/src/server/websockets.ts",
});
```

The context module must export `createContext(args)`. Node passes `{ request, req, res }`,
in `pracht dev` as well as from the generated entry; ISG renders get a detached
`req`/`res` that carries only the sanitized request's headers.
The configure module must export `configureServer(server)` (sync or async); it
runs with the `node:http` server before `listen()` when the generated entry is
the process entrypoint, and with the dev server under `pracht dev` — see
[WebSockets](#websockets) above.

`keepAliveTimeoutMs` and `headersTimeoutMs` set `server.keepAliveTimeout` and
`server.headersTimeout` on the generated server; left unset, Node's defaults
(5s / 60s) apply. Behind a load balancer, keep-alive must outlast the balancer's
idle timeout or it reuses sockets Node just closed (intermittent 502s).

`shutdownTimeoutMs` (default `10000`) bounds the generated entry's graceful
shutdown: on `SIGTERM` or `SIGINT` it closes the server, waits for in-flight
requests and `waitUntil()` work up to that deadline, then re-raises the signal
so the exit status is the default one. Edges of that shape:

- `server.close()` resolves only when every socket is gone. Idle keep-alive
  sockets are closed up front, but a socket whose request finishes during the
  drain stays open for Node's `keepAliveTimeout` (5s, or `keepAliveTimeoutMs`),
  and longer while a client keeps sending on it. Open `text/event-stream`
  responses are ended right after `server.close()` via
  `handler.closeEventStreams()`: `endEventStream()` in `node-request.ts` aborts
  the request `signal`, cancels the body stream and finishes the response (the
  terminating chunk, and the compressor's trailer when compressed), so an
  `EventSource` sees a clean end and reconnects elsewhere. Event-stream bodies
  are read through `createEndableSource()` instead of `Readable.fromWeb()` for
  that; a stream whose body is not piping yet is destroyed instead. From then on a request that answers with an event stream is closed
  as soon as its headers are staged (`whenResponseHeadersStaged()` in
  `node-request.ts`), and `closeEventStreams()` resolves only once every request
  in flight has answered and the closed streams' handlers have returned, so the
  drain after it keeps their abort-time `waitUntil()` work. Upgraded WebSockets and
  other long streaming responses still hold it until the deadline. The
  `waitUntil()` drain shares that deadline, so work still pending when it
  expires is cut off.
- The handlers are removed before the drain starts, so a second signal takes the
  default action and exits at once.
- `configureServer()` runs first, so its own `SIGTERM`/`SIGINT` listeners run
  alongside pracht's (and again on the re-raise). The server is closed either
  way, so a listener that meant to keep the process alive no longer does.
- As PID 1 in a container without an init process, the re-raised signal is
  ignored by the kernel; the process then exits only once its event loop is
  empty. Run with `docker run --init` (or tini) for a prompt exit.

### Entry module

Generated by the Vite plugin:

```javascript
// virtual:pracht/node-server (generated)
import { createNodeRequestHandler } from "@pracht/adapter-node";
// ... resolved app, registry, asset manifest, ISG manifest setup

export const handler = createNodeRequestHandler({
  app: resolvedApp,
  registry,
  staticDir,
  isgManifest,
  headersManifest,
  apiRoutes,
  clientEntryUrl,
  cssManifest,
});

// Starts the HTTP server only when `node dist/server/server.js` runs directly.
```

Running `pracht build` for a Node target emits `dist/server/server.js`, which is
the executable production server entry. `pracht preview` builds and runs it in
one step (`--port`/`$PORT` select the port, `--skip-build` reuses the existing
build).

---

## Cloudflare Adapter (Phase 2)

### `createCloudflareFetchHandler(options)`

| Option          | Type                                        | Description                                                          |
| --------------- | ------------------------------------------- | -------------------------------------------------------------------- |
| `app`           | `PrachtApp`                                 | The resolved app                                                     |
| `registry`      | `ModuleRegistry`                            | Module importers                                                     |
| `createContext` | `(args: CloudflareContextArgs) => TContext` | Context with `env` and `executionContext`                            |
| `isgManifest`   | `Record<string, ISGManifestEntry>`          | Concrete ISG path metadata                                           |
| `cache`         | `boolean \| { staleWhileRevalidate }`       | Serve time-revalidated ISG routes through Workers Caching (see below) |

### Features

- **Asset serving**: uses `env.ASSETS.fetch()` binding for static files
  (Cloudflare handles caching and CDN distribution). Static responses inherit
  the same default security headers applied to dynamic responses, except that
  an immutable subresource (`isImmutableSubresource()`, decided after the
  headers manifest is applied) keeps only `X-Content-Type-Options: nosniff`,
  as on Node.
  Prerendered HTML also receives route and shell document headers from
  `dist/client/_pracht/headers.json`.
- **ISG revalidation**: runtime ISG uses the Workers Cache API as the
  regenerated-page store, with `env.ASSETS` as the build-time fallback. The
  generated worker reads `dist/client/_pracht/isg.json`, checks cache freshness
  from the stored generation timestamp, serves stale HTML immediately for
  time-based revalidation, and schedules regeneration with
  `executionContext.waitUntil()`. `POST /__pracht/revalidate` authenticates
  `PRACHT_REVALIDATE_TOKEN` and overwrites the named Cache API entries for
  routes that opt into `webhookRevalidate()`. Regenerated entries are stored
  with `Cache-Control: public, max-age=31536000` because the Cache API takes
  an entry's lifetime from that header. The entry's body is the encoded ISG
  snapshot (`encodeISGSnapshot()`), so staleness comes from the snapshot's
  render time and the page is served (`serveISGSnapshot()`) with the headers
  its own render produced, credential-shaped ones stripped: `headers()`
  output computed from loader `data` (an `x-robots-tag`, say) changes with
  the HTML instead of reverting to `_pracht/headers.json`, and its
  Cache-Control is the render's own or `public, max-age=0, must-revalidate`.
  An entry an older release stored as plain HTML is still served, with the
  build's headers, until its regeneration replaces it. `caches.default` survives
  `wrangler deploy`, so each Cache API key carries the server entry's
  `buildId` in its path (`isgCacheKeyPath()`:
  `/__pracht/isg-build/<buildId>/<route path>`; a
  path rather than a query parameter because a zone cache key may ignore query
  strings): a new version never reads an entry the previous build rendered
  against its own asset hashes and starts from its own `ASSETS` snapshots,
  while a rollback reads the entries its version wrote. An entry generated
  before build ids existed falls back to the ISG manifest's `generatedAt`, and
  without that to the bare path key, which is not deploy-scoped. Successful manifest reads are
  cached for the isolate lifetime; transient asset or JSON failures are evicted
  so the next request retries. A missing manifest (`404`) is cached as empty.
- **Cache locality**: Cloudflare's Cache API is local to the colo handling the
  request and does not replicate. This keeps ISG dependency-free and fast, but
  a webhook re-renders the page only in the colo that receives the POST, and
  the response says so with `"scope": "colo"`. A sender cannot target colos,
  and a webhook-only entry never turns stale by time, so a colo holding a copy
  keeps it until the Cache API evicts it (or its time window passes, for a
  combined policy). Without a copy, a colo cannot tell whether a webhook
  outdated the build-time snapshot elsewhere: on a Cache API miss, a route
  with a webhook policy serves the `ASSETS` snapshot as `x-pracht-isg: stale`
  and renders its own copy in the background (at most once a minute per page
  per isolate, so a cache that keeps nothing cannot turn every request into a
  render). Colos therefore pick up current
  content on their first uncached request, and the receiving colo re-renders
  after eviction instead of reverting to build-time HTML labelled `fresh`.
  `pracht build` warns about every webhook route left on this per-colo path
  (`describeCloudflareWebhookScope`, run from the adapter's `finalizeBuild` in
  `packages/adapter-cloudflare/src/build.ts`).
  Global webhook invalidation needs a time policy plus `cache: true` (below),
  whose purge reaches every colo and reports `"scope": "global"`. No shared
  store (KV, R2) backs ISG today.
- **`*.workers.dev` (unverified)**: Cloudflare's Cache API reference says
  Workers on custom domains have functional cache operations and that the
  dashboard editor and Playground previews have none; it is silent on
  `*.workers.dev`. Community reports say `cache.put()` has no effect there,
  which would leave ISG serving the build snapshot (as `stale`) while the
  webhook reports `revalidated`. This is not
  confirmed by Cloudflare's docs or by a deploy; verify ISG on a custom domain.
- **ISG via Workers Caching**: with `cloudflareAdapter({ cache: true })`,
  time-revalidated ISG routes are instead rendered on demand and cached in
  front of the Worker by
  [Workers Caching](https://developers.cloudflare.com/workers/cache/) for
  their `revalidate` window, with stale pages served instantly while the
  Worker re-renders in the background — a true edge-tier cache rather than
  the per-colo Cache API. Webhook-only ISG routes keep the worker-managed
  path above, where `POST /__pracht/revalidate` takes effect in the receiving
  colo; when a route has both a time and a webhook policy, the webhook also
  purges the edge entry in every colo.
- **Default request context**: generated worker entries pass `{ env,
  executionContext }` to pracht so loaders, API routes, and middleware can
  access bindings without extra wiring.
- **Prerender stubs**: `pracht build` imports `server.js` in Node to prerender
  SSG/ISG pages, so `packages/cli/src/prerender-module-hooks.ts` stubs every
  `cloudflare:*` module the server bundle keeps external (`workers`,
  `workflows`, `email`, `sockets`, `pipelines`, `node`). Every runtime export
  must exist, or the import fails to link. Classes stay constructible and
  subclassable; request-time helpers (`waitUntil`, `withEnv`, `cache.purge`,
  `connect`, ...) throw when called. `env` and `exports` stay empty objects,
  because Cloudflare allows top-level binding reads in entrypoint and context
  modules, but reads during the prerender pass are recorded and the build
  warns with their names. The graph-command stubs in
  `@pracht/adapter-cloudflare` (`GRAPH_RUNTIME_STUBS`) mirror the same export
  surface; `packages/cli/test/cloudflare-runtime-stubs.test.ts` enumerates the
  installed workerd modules through Miniflare and checks both sets.
- **Build output**: the server build *is* `@cloudflare/vite-plugin`'s Worker
  build. During `vite build` the adapter names the plugin's Worker environment
  `ssr` (the environment `pracht build`'s server step runs; dev keeps the
  plugin's default name because pracht's dev tooling loads modules through the
  Node `ssr` environment) and gives it two entries in `dist/server/`:
  - `worker.js` — the plugin's Worker entry (`index` chunk, renamed), built
    from `virtual:pracht/cloudflare-worker`, which re-exports the default from
    `virtual:pracht/server` and everything the `workerEntry` (or
    `workerExportsFrom`) module exports. In `workerEntry` mode that default is
    the app module's, and importing `virtual:pracht/server` runs
    `registerPrachtWorker(fetch)`. workerd validates every named export of the
    deployed entry, so it must not carry build metadata. This is also the
    Worker `main` in dev.
  - `server.js` — `virtual:pracht/server` with all its build metadata
    (`buildTarget`, manifests, `resolvedApp`, `cloudflareWorkerEntrypointNames`,
    ...) for the CLI's Node prerender pass, `inspect`, and tooling that imports
    the default handler. Shared code lives in chunks both entries import.

  The plugin also writes `dist/server/wrangler.json` (the user's
  `wrangler.jsonc` flattened, with `main: "worker.js"`, `no_bundle: true`, an
  `ESModule` rule for `**/*.js`, and `assets.directory: "../client"`) and the
  `.wrangler/deploy/config.json` redirect that `wrangler deploy` / `wrangler
  dev` follow, so a user config needs neither `main` nor those settings. The
  generated config is flattened to the environment selected with
  `CLOUDFLARE_ENV` at build time. When the user config defines named
  environments and the build selected none, the adapter deletes the redirect:
  otherwise `wrangler deploy --env <name>` would silently deploy the top-level
  config. Those users deploy from their own config, which then needs `main:
  "dist/server/worker.js"`, `no_bundle`, the `ESModule` rule, and
  `assets.directory`; `pracht verify` checks the bundling settings of any
  config that declares `main`. After the prerender import, `pracht build`
  imports `worker.js` too; if it exports a value that is neither a function
  nor an object (`export const VERSION = "1"` in the app's Worker module,
  which workerd rejects at startup), or an older adapter emitted no
  `worker.js`, it writes a thin `worker.js` re-exporting only the default and
  the entrypoint exports from `server.js`, and names what it left out.
  Because the adapter owns the server environment
  (`ownsServerEnvironment`), the vite-plugin skips its generic edge server
  settings (`ssr.target: "webworker"`, `resolve.conditions`, `node:module`
  external) — the Cloudflare plugin rejects `resolve.external` on Worker
  environments and supplies its own `workerd`/`worker` conditions.
- **Local preview**: `pracht preview` runs `pracht build` and then delegates to
  `wrangler dev --port <port>` against the built worker. It requires wrangler
  (in `node_modules` or on PATH) and a wrangler config; it errors with install
  instructions otherwise. Wrangler supplies Worker bindings: put local-only
  values such as `PRACHT_CONFIRMATION_SECRET` and
  `PRACHT_REVALIDATE_TOKEN` in a gitignored `.dev.vars` file. Prefixing the
  host command with an environment variable does not automatically expose it
  on the Worker's `env` binding.
- **KV/D1/R2 support**: custom context factories and the default build entry both
  surface the Cloudflare `env` object.
- **`@cloudflare/vite-plugin` integration**: the adapter automatically includes
  `@cloudflare/vite-plugin`, running the dev server inside workerd so that API
  routes and loaders have full access to Cloudflare bindings (KV, D1, R2,
  Queues, etc.) during development.

Cloudflare chooses a local inspector port automatically in dev. If multiple
Vite dev servers can start concurrently, their availability probes can race;
assign each one a distinct port (or disable the inspector) through the adapter.
Local binding state also needs a distinct persistence path or must be disabled:

```typescript
cloudflareAdapter({ inspectorPort: 9230 });
cloudflareAdapter({ inspectorPort: false, persistState: false });
cloudflareAdapter({ persistState: { path: ".wrangler/state-dev-a" } });
```

`configPath` points the Cloudflare plugin (dev runtime and Worker build) and
the build's Node-builtin check at a Wrangler config other than the default
lookup (`wrangler.json`, `wrangler.jsonc`, `wrangler.toml`). Void (void.cloud) uses it: its
`voidPlugin()` materialises `.void-wrangler.jsonc` from `void.config.ts`, and
Void detects pracht by `@pracht/adapter-cloudflare` as a framework that owns its
Cloudflare build. `void deploy` runs `pracht build`, wraps `dist/server/worker.js`
for crons and queues, and deploys with `run_worker_first: true` and
`html_handling: "drop-trailing-slash"`. Void's plugin removes the
`.wrangler/deploy/config.json` redirect after each build, so plain
`wrangler deploy` does not pick up a Void app's generated config. Void's runtime helpers import
`node:async_hooks`, which is why the adapter allows it under `nodejs_als`.
Under Node.js compat v2 (`nodejs_compat` with a compatibility date of
2024-09-23 or later, or `nodejs_compat_v2`) the adapter allows every builtin:
`@cloudflare/vite-plugin` resolves each one to workerd's native module or to a
polyfill whose unsupported functions throw when called. TOML configs are not
parsed for this, so they allow no builtins.

```typescript
cloudflareAdapter({ configPath: "./.void-wrangler.jsonc" });
```

### ISG via Workers Caching (`cache`)

[Workers Caching](https://developers.cloudflare.com/workers/cache/) is a
cache that sits **in front of** the Worker: Cloudflare stores responses whose
caching headers mark them cacheable and answers repeat requests without
invoking the Worker at all. Pracht maps time-revalidated ISG onto it;
webhook-only ISG routes stay on the worker-managed, per-colo Cache API path
(see Cache locality above). Enable both sides:

```typescript
// vite.config.ts
cloudflareAdapter({ cache: true });
// or tune the stale window (seconds; default one year):
cloudflareAdapter({ cache: { staleWhileRevalidate: 86400 } });
```

```jsonc
// wrangler.jsonc
{ "cache": { "enabled": true } }
```

With the option on:

- Time-revalidated ISG pages are **not** emitted as static snapshots at build
  time. The first request after a deploy renders fresh (Workers Caching
  partitions the cache per Worker version, so deploys always start cold).
  Webhook-only ISG routes keep their snapshots and the worker-managed path.
- Cold and stale Workers Caching renders use a sanitized `GET` request with the
  pathname only and a canonical representation header (`Accept: text/html`, or
  `text/markdown` for that cache variant). Cookies, authorization, query
  parameters, and the request body never reach `createContext`, middleware, or
  loaders while producing a shared response.
- Routes with both a time and a webhook policy are edge-cached, and
  `POST /__pracht/revalidate` purges their edge entries in every colo after
  regenerating the worker-managed copy (`"scope": "global"`). A purge that
  throws or resolves `{ success: false }` leaves visitors the old page, so
  the path is reported in `failed` with reason `edge_purge_failed`.
- The worker stamps ISG document responses with
  `cloudflare-cdn-cache-control: max-age=<revalidate>,
  stale-while-revalidate=<staleWhileRevalidate>` — the edge holds the page
  for the route's `revalidate` window, and after the window visitors get the
  cached page instantly while the Worker re-renders it in the background.
  The edge directives live in `cloudflare-cdn-cache-control` (highest
  precedence; Cloudflare consumes and strips it) rather than `Cache-Control`
  because `must-revalidate`/`s-maxage` in `Cache-Control` would prohibit
  serving stale (RFC 9111 §4.2.4) and disable stale-while-revalidate. The
  browser-facing header is `Cache-Control: public, max-age=0,
  must-revalidate`, matching the Node adapter's ISG behavior.
- Responses carry `Cache-Tag: pracht:isg,pracht:route:<id>` so they can be
  purged. Routes that export `markdown` also carry `Vary: Accept` on both
  their HTML and markdown responses so the representations stay separate;
  routes without that export do not vary on `Accept`, and their cached
  document answers markdown-preferring requests too (see
  [Markdown and the static fast path](#markdown-and-the-static-fast-path)).
- A route/shell `headers()` export that sets `Cache-Control` (or
  `cloudflare-cdn-cache-control`) takes full precedence — pracht adds
  nothing, so individual routes can opt out or tune their own policy.
  Pracht also reuses the shared ISG cache-safety policy before stamping edge
  headers: responses with `Set-Cookie`, `Cache-Control: private` /
  `no-store`, or `Vary: Cookie`, `Vary: Authorization`, or `Vary: *` are
  never stored in the shared edge cache.
- Route-state JSON (client navigations) stays `no-store` and always reaches
  the Worker.
- (See [Default `Cache-Control`](#default-cache-control) — this applies on
  every adapter, not only with Workers Caching enabled.)

#### Trailing slashes

The assets binding's default `html_handling` redirects a prerendered route to
its trailing-slash form: `GET /guide` answers `307 → /guide/` on Cloudflare
where Node and Vercel answer `200`. That makes the canonical URL of every
prerendered route differ between adapters, and the generated `llms.txt` emits
the non-slash form, so an agent following it takes a redirect on Cloudflare
only. Under a Vite deploy base, the adapter restores that base on the binding's
root-absolute redirect (`/app/guide → /app/guide/`) so the redirect cannot
escape the application mount.

`create-pracht` therefore writes `"html_handling": "drop-trailing-slash"` into
the Cloudflare scaffold's `wrangler.jsonc`. Existing apps should add it:

```jsonc
{
  "assets": {
    "binding": "ASSETS",
    "html_handling": "drop-trailing-slash",
    "run_worker_first": ["/*", "!/assets/*"],
  },
}
```

Use `"none"` instead when you do your own routing.

With `pracht({ trailingSlash })` the binding is the canonicalizer for
prerendered pages: `"force-trailing-slash"` for `"always"` (the default
`"auto-trailing-slash"` behaves the same for the `about/index.html` files pracht
writes), `"drop-trailing-slash"` for `"never"`. The Worker does not redirect
static pages itself, so a mismatched setting serves the wrong spelling instead
of looping; `pracht verify` warns about it, reading the policy from
`dist/server/routing.json` or the Vite config. The Worker does redirect where
the binding is skipped: an ISG page answered from `caches.default` and an
edge-cached ISG route. ISG manifest lookups and Cache API keys use the slashless
route path (under the build prefix), so `/pricing/` and `/pricing` share one
entry.

`"run_worker_first": true` is what routes a request for a prerendered file
through the Worker at all. Without it Cloudflare answers from the assets
directory directly, so ISG revalidation, Markdown negotiation, `headers()`
exports, and the default security headers never run for those files.
`pracht doctor` warns when the top-level assets block lacks it (a pattern list
is treated as a deliberate choice and stays silent).

The scaffold's pattern list excludes `/assets/*`: Cloudflare's router worker
gives negative patterns precedence (`parseStaticRouting` and the router worker
in `workers-shared`; Wrangler 4.20+), so Vite's content-hashed files are served
by the static-assets layer without a Worker invocation, and a missing file
there is that layer's plain 404 rather than the app's not-found page. Nothing
else under `/assets/` reaches the Worker either, so the path is reserved for
build output, as it already is for Netlify's default `excludedPath`.

Because those responses skip `maybeServeAsset()`, `pracht build` writes
`dist/client/_headers` for the `cloudflare` target
(the adapter's `finalizeBuild`, `packages/adapter-cloudflare/src/build.ts`): one `/assets/*` rule with
`Cache-Control: public, max-age=31536000, immutable` and the output of
`applyDefaultSecurityHeaders()`, then one `/assets/*.<ext>` rule per
`IMMUTABLE_SUBRESOURCE_EXTENSIONS` entry that detaches
`DOCUMENT_ONLY_SECURITY_HEADERS` (`! permissions-policy`, and so on), followed
by an exact rule for each headers-manifest entry under `/assets/` (a content
artifact's `must-revalidate`, for example) that the Worker would otherwise
have applied. An exact rule that leaves a subresource no longer immutable
re-adds the document headers the extension rule detached.
The layer applies matching rules in file order and appends a header an earlier
rule set, so each exact rule first detaches (`! cache-control`) what the
wildcard set. Entries `_headers` cannot match exactly (`*`, `:segment`) are
skipped with a build warning. The assets layer applies `_headers` to every
response it produces, including the Worker's own `env.ASSETS.fetch()`, so the
rule also gives hashed files the immutable policy under `"run_worker_first":
true` and under a Vite deploy base, where `/<base>/assets/*` does not match
the exclusion and the Worker fetches the base-free `/assets/...` path. Without
the rule the layer's default is `public, max-age=0, must-revalidate`. Wrangler
never uploads `_headers` as an asset. An app-owned `<publicDir>/_headers` wins:
the build leaves it in place and warns about what it must cover.

#### Cache-key cardinality

Workers Caching keys inbound requests by the exact path and query string.
Query parameter order and trailing slashes are significant, so `/pricing`,
`/pricing?ref=a`, and `/pricing?ref=b` populate independent entries with
independent revalidation cycles. This differs from Pracht's Node and
worker-managed Cloudflare ISG caches, which key generated pages by pathname.
It also means arbitrary public query values can create unbounded edge entries
and force cold renders.

Pracht cannot replace the cache key from inside the cached entrypoint: on a
hit, Workers Caching answers before that Worker runs, and custom `cf.cacheKey`
values are only honored for same-account calls from another entrypoint. Before
enabling Workers Caching, keep ISG query shapes bounded and canonical:

- Redirect or reject unsupported query parameters and enforce one trailing-
  slash form in an uncached gateway before it calls the cached entrypoint.
- If query parameters do not affect the page, have that gateway call a cached
  entrypoint with a pathname-only `cf.cacheKey`. This adds a gateway invocation
  but collapses tracking and attacker-chosen values onto one cache entry.
- If query parameters must affect the rendered page, use SSR or opt the route
  out with `Cache-Control: private, no-store`; sanitized ISG renders never pass
  the query string to application code.

Cloudflare compares request-header values named by `Vary` verbatim. Pracht
therefore adds `Vary: Accept` only to routes that declare a Markdown
representation, but those routes can still accumulate variants for semantically
equivalent browser and agent `Accept` strings. For high-traffic
markdown-capable routes,
normalize `Accept` to a small HTML/markdown set in the same uncached-gateway
pattern. Purges by Pracht's cache tags or path prefixes invalidate all variants
of the matching URL together.

Because cache hits skip the Worker entirely, middleware does not run for
cached ISG pages. That matches the previous behavior (static snapshots were
served before the framework, too) — keep per-visitor logic on SSR routes.

Purge cached pages from loaders, API routes, or webhook handlers with
`purgeCache` — this is webhook-based ISG revalidation:

```typescript
// src/api/revalidate.ts
import { purgeCache, routeCacheTag } from "@pracht/adapter-cloudflare/cache";

export async function POST() {
  await purgeCache({ tags: [routeCacheTag("pricing")] });
  // also: purgeCache({ pathPrefixes: ["/blog/"] }) or purgeCache({ purgeEverything: true })
  return Response.json({ revalidated: true });
}
```

Protect purge webhooks with a shared secret so strangers cannot flush the
cache — see `examples/cloudflare/src/api/revalidate.ts` for a version that
checks an `x-revalidate-secret` header against a Worker secret.

Purges are scoped to the Worker that owns the cache — no zone-level purge
touches it, and `purgeCache` cannot touch other Workers.

### App-owned Worker module (`workerEntry`)

`cloudflareAdapter({ workerEntry: "/src/worker.ts" })` hands the Worker module
to the app. The module is an ordinary Workers module: its default export is the
deployed handler object (or a `WorkerEntrypoint`-style class with a `fetch`
method), and its named exports are Durable Object, Workflow, and
WorkerEntrypoint classes. Pracht runs from its `fetch` through
`createPrachtHandler()` from `@pracht/adapter-cloudflare/worker`:

```typescript
// src/worker.ts
import { createPrachtHandler } from "@pracht/adapter-cloudflare/worker";

export { Counter } from "./workers/counter.ts";

const pracht = createPrachtHandler({ createContext });

export default {
  fetch(request, env, ctx) {
    return pracht.fetch(request, env, ctx);
  },
  scheduled(controller, env, ctx) {
    /* ... */
  },
};
```

How it is wired:

- `virtual:pracht/cloudflare-worker` stays the Cloudflare-plugin entry and
  `virtual:pracht/server` the prerender entry, so the build output and the
  Node prerender pass are unchanged in shape. In `workerEntry` mode the
  generated server module imports the app module, re-exports its named
  exports (`export *`) and its default, and does not export the generated
  `{ fetch }` object; the Worker entry re-exports that default and the app
  module's named exports.
- The generated `fetch` (manifest reads, `createCloudflareFetchHandler`, ISG,
  Workers Caching, base path, assets binding) is not exported but passed to
  `registerPrachtWorker()` in `@pracht/adapter-cloudflare/worker`. That module
  holds it in module state; `createPrachtHandler().fetch(request, env, ctx)`
  calls it with the handler's own `createContext`. The app module evaluates
  before the registration runs, which is why the lookup happens per request.
  Both sides import the same package specifier, so they share one instance in
  dev (Vite's workerd module runner) and in the bundled build.
- `cloudflareWorkerEntrypointNames` is derived at module evaluation from the
  app module's namespace: every non-`default` export whose value is a function
  or a non-null object. That mirrors which exports the Cloudflare Vite plugin
  registers in dev. The Worker entry's static `export *` cannot filter by
  value, so `pracht build` replaces `worker.js` with a thin re-export when the
  module also exports a primitive such as `export const VERSION = "1"`.
- The generated module throws when the default export has no `fetch`
  (object or class prototype), so `pracht build` fails during the prerender
  import and `pracht dev` fails on load instead of deploying a Worker that
  never serves pracht.
- `workerEntry` is mutually exclusive with `workerExportsFrom`,
  `workerHandlersFrom`, and `createContextFrom`; `cloudflareAdapter()` throws
  when they are combined. A leading `./` is read as Vite-root-relative because
  the importer is a virtual module.
- Graph commands never load the app module: they read
  `virtual:pracht/dev-metadata`. The Node prerender pass does evaluate it,
  with `cloudflare:*` stubs, so its top level must not touch bindings.

The options below remain for apps that only need to add classes or event
handlers to the generated Worker.

### Exporting Cloudflare primitives (Workflows, Durable Objects, etc.)

Wrangler requires named exports from the worker entry for Workflows, Durable
Objects, and other class-based Cloudflare primitives. Without `workerEntry`,
use the `workerExportsFrom` option to point the adapter at a dedicated module
that re-exports them:

```typescript
cloudflareAdapter({
  workerExportsFrom: "/src/cloudflare.ts",
});
```

```typescript
// src/cloudflare.ts
export { Counter } from "./workers/counter.ts";
export { MyWorkflow } from "./workers/my-workflow.ts";
```

This generates `export * from "/src/cloudflare.ts"` in the built worker entry,
which is what Wrangler needs to discover and register the classes. Keep the
module focused on Cloudflare primitives so the generated worker entry stays
explicit. Pair this with the corresponding `wrangler.jsonc` bindings:

```jsonc
{
  "durable_objects": {
    "bindings": [{ "name": "COUNTER", "class_name": "Counter" }],
  },
}
```

### Handling queue, cron, and email events (`workerHandlersFrom`)

Queues consumers, Cron Triggers, and Email Routing deliver events to handlers
on the worker's **default export** (`queue`, `scheduled`, `email`, ...), which
the generated entry normally reserves for pracht's `fetch`. Point
`workerHandlersFrom` at a module whose named exports should ride along:

```typescript
cloudflareAdapter({
  workerHandlersFrom: "/src/worker-handlers.ts",
});
```

```typescript
// src/worker-handlers.ts
export async function queue(batch, env, ctx) {
  for (const message of batch.messages) await processJob(message, env);
}

export async function scheduled(event, env, ctx) {
  await runCronSweep(env, ctx);
}
```

The generated entry becomes
`export default { ...handlers, fetch }` — every named export of the module is
merged in, but `fetch` always stays pracht's handler; export request handling
belongs in API routes or middleware instead.

### Preview authority with custom-domain routes

When `wrangler.jsonc` contains a custom-domain route, `wrangler dev` can print
a localhost preview URL while the `Request` delivered to the Worker uses the
configured domain in `request.url`. The browser still connects to localhost,
but origin-sensitive application code sees the Worker's effective URL.

That distinction is load-bearing for Web Bot Auth: HTTP Message Signatures
cover `@authority`, so a request signed for `localhost:<port>` will not verify
when the Worker sees `app.example.com`. Sign the effective Worker authority,
temporarily disable the custom-domain route for local preview, or build first
and select a separate config that omits the production route. `--config`
bypasses the generated `dist/server/wrangler.json`, so that config needs
`main: "dist/server/worker.js"`, `no_bundle`, the `ESModule` rule, and
`assets.directory: "dist/client"`:

```sh
pracht build
npx wrangler dev --config wrangler.local.jsonc --port 3000
```

`pracht preview` does not forward Wrangler's `--config` flag. The same
authority distinction applies to absolute redirects and any code that derives
an origin from `request.url`.

### WebSockets

A WebSocket upgrade is request handling, so it belongs in an **API route** —
not in `workerHandlersFrom`. Pracht recognises protocol-switch responses
(`101 Switching Protocols`, or any response carrying a `webSocket` handle) and
returns them to the runtime untouched: no security headers, no cache headers,
no reconstruction. That last part is the whole trick — copying the response
would drop the `webSocket` property, since it is a Cloudflare extension to
`ResponseInit` rather than part of the fetch standard.

The socket itself has to be owned by something that outlives the request, which
on Cloudflare means a **Durable Object**. Export it via
[`workerExportsFrom`](#exporting-cloudflare-primitives-workflows-durable-objects-etc)
and have the API route forward the upgrade to it:

```typescript
// src/api/ws.ts
import type { BaseRouteArgs } from "@pracht/core";
import { isUpgradeRequest } from "@pracht/core/server";

export async function GET({ context, request, url }: BaseRouteArgs) {
  if (!isUpgradeRequest(request)) {
    return new Response("Expected a WebSocket upgrade", { status: 426 });
  }

  const { CHAT_ROOM } = context.env as { CHAT_ROOM: DurableObjectNamespace };
  const room = url.searchParams.get("room") ?? "lobby";
  // The 101 comes straight back out — pracht passes it through unchanged.
  return CHAT_ROOM.get(CHAT_ROOM.idFromName(room)).fetch(request);
}
```

```typescript
// src/workers/chat-room.ts
import { DurableObject } from "cloudflare:workers";

export class ChatRoom extends DurableObject {
  override async fetch(request: Request): Promise<Response> {
    const { 0: client, 1: server } = new WebSocketPair();
    // Hibernation-aware accept: an idle room is evicted from memory without
    // dropping its sockets.
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    for (const peer of this.ctx.getWebSockets()) peer.send(String(message));
  }
}
```

Bind and register the class in `wrangler.jsonc` as with any Durable Object:

```jsonc
{
  "durable_objects": {
    "bindings": [{ "name": "CHAT_ROOM", "class_name": "ChatRoom" }],
  },
  "migrations": [{ "tag": "v1", "new_classes": ["ChatRoom"] }],
}
```

Upgrades work in `pracht dev` the same way they do in production — the
Cloudflare adapter owns the dev server, so requests are served by workerd
rather than by pracht's Node dev handler.

`examples/cloudflare` has the full version of both files.

> **Cross-origin upgrades are blocked by default.** Browsers do not apply CORS
> to WebSocket: without a check, any page on the web could open a socket to
> your app and the user's cookies would ride along (cross-site WebSocket
> hijacking). Pracht therefore applies its `api.requireSameOrigin` check to
> upgrade requests as well as to unsafe methods. Requests with no browser
> provenance headers at all (CLIs, server-to-server) still pass, as with
> mutations.
>
> Two things pracht cannot do for you: **authenticate** the connection (do it
> in API middleware or in the handler before forwarding — the handshake is a
> normal request and carries cookies), and **authorize each message** once the
> socket is open, which is entirely the Durable Object's business.

The 30-second `signal` an API route receives covers the handshake, not the
connection: forwarding to a Durable Object returns immediately, and the socket's
lifetime is then the object's to manage. Do not hold the socket in the API
route itself.

### Using Cloudflare bindings in dev

The adapter handles everything — just declare bindings in `wrangler.jsonc`:

```jsonc
{
  "kv_namespaces": [{ "binding": "MY_KV", "id": "..." }],
  "d1_databases": [{ "binding": "DB", "database_name": "my-db", "database_id": "..." }],
}
```

The adapter sets the Worker entry to `virtual:pracht/cloudflare-worker` through
`@cloudflare/vite-plugin` in dev and in builds, overriding any `main` in the
file.

Bindings are available via `context.env` in loaders, middleware, and API routes:

```typescript
// src/api/items.ts
import type { BaseRouteArgs } from "@pracht/core";

export async function GET({ context }: BaseRouteArgs) {
  const value = await context.env.MY_KV.get("key");
  return Response.json({ value });
}
```

#### Typed `env`

`context.env` gets its type from the app's `Register["context"]`. The
`create-pracht` Cloudflare scaffold registers `{ env: Env; executionContext:
ExecutionContext }` in `src/env.d.ts`, and both names come from
`worker-configuration.d.ts`, which `wrangler types` generates from the wrangler
config (a `Cloudflare.Env` interface, a global `Env` extending it, and the
workerd runtime types). The scaffold adds a `cf-typegen` script, runs `wrangler
types` before `tsc` in `typecheck`, runs `cf-typegen` once after a successful
install so the file is in the initial commit, and adds the file to
`tsconfig.client.json`'s `include` (route modules, and so their loaders, are in
that program too; the base program has no `include` and picks it up anyway).
Under `skipLibCheck`, an unresolved `Env` in `src/env.d.ts` degrades to `any`,
so an app that never generates the file typechecks as before.

The runtime types redeclare fetch-standard globals that `lib.dom` also
declares. `skipLibCheck` hides those duplicate-declaration errors, and a
browser island using DOM APIs, `fetch`, `Response`, `WebSocket`, and timers
typechecks in both programs with the file included.

`@pracht/adapter-cloudflare` declares an empty global `Cloudflare.Env` and
defaults `CloudflareContextArgs<TEnv>` to `CloudflareEnv`: the generated
`Cloudflare.Env` when it has members, otherwise `Record<string, unknown>`, so
`createContextFrom` modules get typed bindings without a type argument and
nothing changes for apps without generated types. The `workerEntry` API in
`@pracht/adapter-cloudflare/worker` defaults `createPrachtHandler<TEnv>`,
`PrachtHandlerOptions` and `PrachtHandler` to `PrachtWorkerEnv`: the generated
`Cloudflare.Env`, otherwise `unknown`. The fallback stays `unknown` there (not a
record) so an untyped Worker can still hand `pracht.fetch()` whatever `env` it
received; with generated types, `satisfies PrachtHandler` types the Worker's own
`fetch(request, env, ctx)` and `createContext({ env })` sees the bindings.

Cloudflare itself permits `import { env } from "cloudflare:workers"` followed
by a top-level binding read. Pracht graph commands cannot provide authoritative
Worker bindings, so API and capability modules must defer `env.MY_KV`, `env.DB`,
and `exports.*` property reads until the API handler, capability `run()`, or
another request-time function executes. Importing `env` is safe; reading a
property during module initialization fails closed with the binding name. This
prevents placeholder values from silently changing inspected security or
transport metadata through Boolean checks, `typeof`, or strict equality.

### Generated entry options

When using `cloudflareAdapter()` in `vite.config.ts`, generated entries can import a context factory:

```typescript
cloudflareAdapter({
  createContextFrom: "/src/server/context.ts",
  workerExportsFrom: "/src/cloudflare.ts",
});
```

The context module must export `createContext(args)`. Cloudflare passes `{ request, env, executionContext }`.

### Entry module

```javascript
// virtual:pracht/server (generated in cloudflare mode)
import { handlePrachtRequest, resolveApp, resolveApiRoutes } from "@pracht/core";
import { app } from "./src/routes.ts";

const resolvedApp = resolveApp(app);
const apiRoutes = resolveApiRoutes(Object.keys(apiModules), "/src/api");

export default {
  async fetch(request, env, executionContext) {
    const assetResponse = await env.ASSETS.fetch(request);
    if (assetResponse.status !== 404) return assetResponse;

    return handlePrachtRequest({
      app: resolvedApp,
      registry,
      request,
      context: { env, executionContext },
      apiRoutes,
    });
  },
};
```

The Worker entry the Cloudflare plugin runs and deploys wraps it:

```javascript
// virtual:pracht/cloudflare-worker → dist/server/worker.js
export { default } from "virtual:pracht/server";
export * from "/src/worker.ts"; // the workerEntry or workerExportsFrom module
```

---

## Netlify Adapter

`@pracht/adapter-netlify` emits a fetch-style Netlify Functions v2 handler and
a generated catch-all wrapper under `netlify/functions/`. Set the site's
publish directory to `dist/client` and its functions directory to
`netlify/functions`:

```typescript
import { netlifyAdapter } from "@pracht/adapter-netlify";

pracht({ adapter: netlifyAdapter() });
```

```toml
[build]
  command = "pnpm build"
  publish = "dist/client"

[functions]
  directory = "netlify/functions"
```

The generated function claims page URLs, while `/assets/*` and `/_pracht/*`
bypass it at the origin root. This keeps `Accept: text/markdown` negotiation
and route-state requests inside Pracht without charging a function invocation
for hashed assets. Under a Vite deploy base, the publish tree remains
base-free, so the function bundles those framework asset and state trees and
serves them after stripping the public base, with the same immutable-subresource
header trim as the Node adapter. Add application-specific static
prefixes with `netlifyAdapter({ excludedPath: ["/images/*"] })`; do not exclude
page URLs.
At the origin root, default and prefix-shaped exclusions are also omitted from
the generated function bundle, so large static asset trees do not count against
Netlify's function size limit. With a deploy base, custom exclusions still
bypass their literal origin-root URLs, but the matching files stay bundled so
base-prefixed requests can resolve through the function. The generated config
enumerates each required client file and writes applicable bundle exclusions
relative to the generated function file, so Netlify's Functions v2 file tracer
cannot pull bypassed trees back into the bundle.
An exact exclusion such as `/feed.xml` omits only that exact file; unlike a
prefix exclusion, it does not also exclude `/feed.xml/` or an `index.html`
representation that those URLs can still invoke the function to read.
Bundled static lookup tries the spellings core's `staticPathCandidates()` names
(see [Static paths](#static-paths-and-the-node-bridge)): the decoded one first
(public files such as `legal terms.txt`), then the encoded one `pracht build`
writes for prerendered pages (`posts/caf%C3%A9/index.html`), in either escape
case.

### SSG and ISG

- SSG documents are read from the bundled `dist/client` output and use
  `Netlify-CDN-Cache-Control` with durable caching. Route and shell headers from
  `headers-manifest.json` are applied before the response enters the cache. An
  explicit Netlify-supported cache policy (`Cache-Control`,
  `CDN-Cache-Control`, or `Netlify-CDN-Cache-Control`) remains authoritative
  instead of being combined with Pracht's durable-cache default. Headers that
  target another CDN do not disable Netlify caching.
- ISG renders use a sanitized, pathname-only request and an allowlisted
  Netlify context. Visitor cookies, IP/geolocation, request IDs, and arbitrary
  request-local context are unavailable, while deployment-wide site/server
  metadata and `waitUntil()` remain available. Their Pracht time policy becomes
  the durable CDN `max-age`; stale-while-revalidate is configurable with
  `staleWhileRevalidate`. A cacheable custom policy remains authoritative.
  A render that sets a cookie or marks itself private is answered as is with
  `Netlify-CDN-Cache-Control: private`, so the CDN never stores it; a stored
  render has its credential-shaped headers stripped (`stripISGSecretHeaders()`).
  ISG routes get no build-time snapshot on Netlify — the handler always renders
  them through the durable cache, so a snapshot would only be reachable at its
  literal `/index.html` URL where it would never revalidate. The first request
  after a deploy renders cold. A document request with one trailing slash gets
  a permanent redirect to the slashless manifest path before Pracht renders,
  so only the canonical URL enters the durable cache. Webhook revalidation
  accepts either spelling and purges the canonical cache tag. Because
  sanitization also strips
  `Accept-Language` and masks geolocation, an ISG route whose middleware or
  loader picks a locale from the request will cache its default-locale output
  for every visitor globally — localized ISG pages need the locale in the path
  (`/en/pricing`), the same rule the other adapters' shared ISG caches imply.
- Cached SSG and ISG HTML names its route-state variants through `Netlify-Vary:
  query=_data,header=x-pracht-route-state-request`: both route-state
  transports (the `?_data=1` query param and the request header client
  navigations actually send) get their own cache key instead of receiving the
  cached HTML, while unrelated query parameters collapse onto the pathname
  cache entry. Netlify combines that key with Pracht's standard `Vary: Accept`
  header on Markdown-capable routes; `Accept` is not a valid `Netlify-Vary`
  directive. Route-state and Markdown responses are never durable-cached
  themselves by default. If an application explicitly makes a negotiated SSG
  representation cacheable, it reuses the prerendered HTML's `Netlify-Vary`
  instructions so every response from that URL defines the same cache key. A
  custom `Netlify-Vary` header takes precedence.
- At the origin root, `/assets/*` (and other `excludedPath` prefixes) bypass
  the function, so the build also writes a `dist/client/_headers` file that
  gives Netlify's static layer the immutable asset policy and the same default
  security headers the function applies everywhere else. Generated build
  headers join that file only for paths under those exclusions: the function
  claims `/*` without `preferStatic`, so every other path — including every
  prerendered page — runs through it and gets the same headers from the
  manifest at runtime. A rule that repeats what its exclusion block already
  applies is left out too, because Netlify concatenates repeated header names
  across matching rules rather than letting the more specific one win. A
  hand-authored `_headers` copied from Vite's configured `publicDir` wins —
  including the default `public/_headers` — so pracht skips generating one and
  warns. Header manifest entries with wildcard or `:placeholder` syntax cannot
  be expressed exactly: header-less entries are ignored, and entries carrying
  headers are skipped with a build warning rather than broadening the rule.
  Default and prefix-shaped exclusions are also omitted from the function's
  `includedFiles`, keeping large bypassed asset trees outside its bundle. The
  generated config lists each remaining client file explicitly because the
  production Functions v2 tracer follows the server's filesystem access. Its
  matching exclusions are rooted relative to the generated function file so
  traced bypassed trees are removed too.
  `excludedPath` entries are validated against whitespace/control characters so
  they cannot inject rules into that plain-text file.
- Cacheable webhook-capable ISG responses carry per-path
  `Netlify-Cache-Tag` values, including responses with custom cache policies.
  Authenticated `POST /__pracht/revalidate` requests purge those tags through
  `@netlify/functions`.
- SSR and API responses without an explicit policy get Pracht's fail-closed
  `private, no-cache` default. Explicit public policies are also copied to
  Netlify's durable cache header, and the promoted response gets
  `Netlify-Vary: query,header=x-pracht-route-state-request` so the CDN-cached
  document cannot shadow route-state fetches; a standard `Vary: Accept` remains
  responsible for content negotiation, and `query` keeps Netlify's default
  full-query cache key for dynamic routes. Promotion itself fails closed: a
  route-state-shaped request (either transport) or a response that is not
  shareable (`Set-Cookie`, `Vary: Cookie`/`Authorization`) gets
  `Netlify-CDN-Cache-Control: private` instead — a bare `Cache-Control:
  public` would otherwise make Netlify's CDN store one visitor's render (or,
  for a cross-site `?_data=1` navigation, cache the HTML fallback under the
  same key later first-party JSON fetches use). An explicit
  `Netlify-CDN-Cache-Control` or `Netlify-Vary` stays fully user-owned.

Generated entries can import a context factory, and custom handlers can be
created directly:

```typescript
import { createNetlifyHandler } from "@pracht/adapter-netlify";

netlifyAdapter({
  createContextFrom: "/src/server/context.ts",
  functionName: "pracht",
  staleWhileRevalidate: 86_400,
  staticMaxAge: 604_800,
});
```

Both cache windows accept `0`: it disables stale serving for
`staleWhileRevalidate` and gives SSG documents no fresh lifetime for
`staticMaxAge`.

The context factory receives `{ request, context }`, where `context` is
Netlify's Functions v2 context; `pracht dev` passes a context holding only
`waitUntil`. Build first, then use `netlify dev` for local
platform testing; `pracht preview` does not emulate Netlify's Functions or CDN
cache.

---

## Vercel Adapter (Phase 2)

### `createVercelEdgeHandler(options)`

| Option          | Type                                    | Description                                     |
| --------------- | --------------------------------------- | ----------------------------------------------- |
| `app`           | `PrachtApp`                             | The resolved app                                |
| `registry`      | `ModuleRegistry`                        | Module importers                                |
| `createContext` | `(args: VercelContextArgs) => TContext` | Context with the incoming edge-function context |

### Features

- **Edge runtime handler**: generated server entries export a default `fetch`-style
  handler that Vercel bundles as an Edge Function.
- **Build Output API v3**: `pracht({ adapter: vercelAdapter() })` makes `pracht build`
  emit `.vercel/output/config.json`, `.vercel/output/static/`,
  `.vercel/output/functions/render.func/`, and route-named prerender functions
  for ISG paths.
- **Local preview**: there is no faithful local Vercel production runtime, so
  `pracht preview` does not emulate one — it points at `vercel build` /
  `vercel dev` instead.
- **Clean URL routing**: prerendered SSG pages are copied into
  `.vercel/output/static` and exposed through `config.json` rewrites so `/about`
  resolves to `/about/index.html`.
- **Route-state bypass**: Vercel build output adds rules for both
  `x-pracht-route-state-request: 1` and `?_data=1`, so route-state requests go
  to the edge function before any static SSG rewrite can serve cached HTML.
- **Native ISR**: ISG routes are emitted as Build Output API prerender functions
  with `.prerender-config.json` files. Vercel only supports ISR on Serverless
  Functions — a `.prerender-config.json` next to an Edge Function fails the
  deployment with `Unexpected function type "EdgeFunction"` — so these run on
  Node (`nodejs22.x`) while the main handler stays on the edge. Both load the
  same server bundle: it is built against Web APIs only, which Node provides
  natively. The first ISG route materializes the function directory and the
  rest are symlinks to it, so N ISG paths don't duplicate the bundle. Its
  `.vc-config.json` sets `supportsResponseStreaming: true`, so a regeneration
  streams to the client instead of being buffered whole. Time
  policies become Vercel
  `expiration` values, build-time HTML becomes the prerender fallback, and
  `PRACHT_REVALIDATE_TOKEN` is used as the `bypassToken` when present at build
  time. If the env var is absent during build, Pracht writes a random bypass
  token and the runtime webhook endpoint still fails closed until the env var is
  configured. When webhook revalidation is used, the token must be set **at
  build time**: the `bypassToken` is baked into the build's
  `*.prerender-config.json`, so setting the env var only at runtime
  authenticates the webhook but cannot bypass Vercel's prerender cache — such
  paths are reported as `failed` (detected via the
  `x-vercel-cache` response header) until you rebuild with
  `PRACHT_REVALIDATE_TOKEN` set.
- **Image Optimization**: `vercelAdapter({ images })` adds an `images` entry
  to `config.json` (`resolveVercelImagesConfig` in
  `adapter-vercel/src/images.ts`, loaded only by the build module), without
  which Vercel answers `404` on `/_vercel/image`. `true` writes
  `domains: []` and every width `<Image>` requests by default; an object is
  copied through with `sizes` and `qualities` validated, sorted, and
  deduplicated, and its list lengths and enum fields checked against
  of Vercel's `images` schema. Unset, nothing is written, and
  `finalizeVercelBuild` warns when an emitted `dist/server` or client
  script contains `/_vercel/image?url=` (a heuristic: client scripts catch
  browser-only islands). Set, it warns when prerendered HTML requests a
  `w` or `q` the config does not allow; per-request pages are not checked
  (see [IMAGES.md](./IMAGES.md)).
- **Route budget**: Vercel rejects a deployment with more than 2,048 routes on
  Hobby and Pro plans. Each SSG page costs one rewrite route and each ISG page
  one prerender-function route; the `Accept: text/markdown`, non-canonical
  trailing-slash, and header routes are merged across pages, so they add a few
  routes in total rather than one per page. `pracht build` warns once
  `config.json` reaches 80% of the limit (`describeVercelRouteBudget` in
  `adapter-vercel/src/build-output.ts`).
- **Function-name safety**: the build fails with a descriptive error when an ISG
  route would use the same `.func` directory as the main edge function (for
  example, `/render` with the default `functionName: "render"`). Rename the
  route or set a non-conflicting `functionName` in `vercelAdapter()`.
- **Dynamic fallback**: SSR and API routes are routed to the generated edge
  function. ISG document requests are handled by route-named prerender functions,
  while route-state requests still bypass static/prerender output and reach the
  edge function.
- **Node launcher**: generated entries also export `nodeListener`
  (`createVercelNodeListener(handle)`), which the ISG functions re-export as
  their handler. A custom server entry that omits it fails the build with a
  descriptive error rather than at request time in production. The listener
  supplies a `waitUntil()`-compatible context and drains registered work after
  ending the response; other Edge-only context fields are unavailable on Node
  ISG invocations.
- **Sanitized ISG renders**: Vercel keys the prerender cache on the path alone
  (`allowQuery: []`) and replays the stored response to every later visitor, so
  the launcher renders on the same sanitized ISG request the Node and Cloudflare
  regeneration paths use — `GET`, `Accept: text/html`, path only. The triggering
  visitor's `Cookie`/`Authorization` headers, query string, and body never reach
  loaders, middleware, or `createContext`, so a cache miss cannot materialize a
  personalized page into shared cache. On the way out, a cacheable `200` is
  answered as its ISG snapshot (`captureISGSnapshot()` then
  `serveISGSnapshot()`), so it carries the same document headers Node and
  Cloudflare replay. Credential headers (`Set-Cookie`, `Authorization`,
  `WWW-Authenticate`, `Proxy-Authenticate`, secret-shaped `x-*`) are stripped
  with a logged error — the same set
  build-time prerendering refuses outright. A response that marks itself
  uncacheable (`Set-Cookie`, `Cache-Control: private`/`no-store`, `Vary:
  Cookie`/`Authorization`) is answered as a `503` with `Cache-Control:
  no-store` and `x-pracht-isg-refused: uncacheable`, its body cancelled and the
  cause logged: no prerender-config field lets a response opt out of being
  stored, and Vercel keeps the previous render (or the build's fallback) after
  a failed revalidation and retries about 30 s later. The webhook reports that
  marker as `failed: "uncacheable_render"`.
- **Static security headers**: the generated `config.json` includes continuing
  `routes` entries with the baseline security headers for all responses,
  including static assets served by Vercel's CDN. `nosniff` applies to every
  path; the three document-only headers use a second route whose `src`
  excludes `/assets/**.{js,mjs,css,woff2,woff,ttf,otf,map}` with a negative
  lookahead. After `{ handle: "filesystem" }`, a `{ handle: "hit" }` route
  gives files the CDN served from `/assets/` `Cache-Control: public,
  max-age=31536000, immutable` (Vercel's static default is `max-age=0`).
  An `/assets/` path with its own header-manifest `Cache-Control` is excluded
  from that route, and when its headers make it revalidate its grouped header
  route re-adds the document-only headers. Static prerendered routes also
  get route and shell document headers from the prerender header manifest:
  headers equal to that baseline are dropped, and pages left with the same
  header set share `continue` routes whose `src` alternates their paths (each
  pattern kept under 2,000 characters). SSG/ISG prerendering rejects dangerous document headers such as `Set-Cookie`,
  `Authorization`, `Proxy-Authenticate`, `WWW-Authenticate`, and secret-shaped
  custom `x-*` headers before they can enter that manifest.

### Generated entry options

When using `vercelAdapter()` in `vite.config.ts`, generated entries can import a context factory:

```typescript
vercelAdapter({
  createContextFrom: "/src/server/context.ts",
  functionName: "render",
  images: true,
  regions: ["iad1"],
});
```

The context module must export `createContext(args)`. Edge invocations receive
Vercel's execution context; Node ISG invocations receive the compatibility
context described above; `pracht dev` passes a context holding only `waitUntil`. `regions: "all"` keeps the Edge function global and
leaves Node ISG functions on the project's default Serverless region because
`all` is not a Node region identifier.

### Entry module

```javascript
// virtual:pracht/server (generated in vercel mode)
import { resolveApp, resolveApiRoutes } from "@pracht/core/server";
import { createVercelEdgeHandler, createVercelNodeListener } from "@pracht/adapter-vercel";
import { app } from "./src/routes.ts";

const resolvedApp = resolveApp(app);
const apiRoutes = resolveApiRoutes(Object.keys(apiModules), "/src/api");

export const vercelFunctionName = "render";

export default async function handle(request, context) {
  const handler = createVercelEdgeHandler({
    app: resolvedApp,
    registry,
    apiRoutes,
    clientEntryUrl: clientEntryUrl ?? undefined,
    cssManifest,
  });
  return handler(request, context);
}

// Entry point of the Node serverless functions emitted for ISG routes.
export const nodeListener = createVercelNodeListener(handle);
```

---

## Static Adapter

`@pracht/adapter-static` produces a **pure static export**: `pracht build`
prerenders every route into `dist/client/`, and that directory deploys to any
static host — GitHub Pages, S3, nginx, Netlify — with zero server. It is the
analogue of SvelteKit's `adapter-static` and Next's `output: "export"`.

```ts
// vite.config.ts
import { staticAdapter } from "@pracht/adapter-static";
pracht({ adapter: staticAdapter() });

// optional SPA fallback document:
pracht({
  adapter: staticAdapter({
    fallback: "200.html",
    fallbackHead: { title: "My app" }, // shared by every rewritten URL
  }),
});
```

### Build-time validation (fail closed)

A static export has no runtime server, so `pracht build` fails with an
aggregated error — before any prerendering — when the app needs one:

- **Routes** must be `render: "ssg"` or loaderless, full-hydration `"spa"`.
  SSG loaders run only during the build and must produce an HTML document plus
  valid JSON route state; redirects, errors, successful non-HTML responses,
  and malformed route-state responses fail the build. Dynamic SSG routes must
  export `getStaticPaths()`. SPA loaders, non-full SPA hydration, `ssr`, and
  `isg` are hard errors naming each route and pointing at the serverful
  adapters. Fetch live SPA data in the browser from an external API instead.
  A build-time render failure reports the underlying error alongside the
  status (`Underlying error: …`, also set as the thrown error's `cause`) —
  rendered 500 responses hide server error details, so the build surfaces them
  from the render itself.
- **Route and not-found middleware** are hard errors: a static host has no
  request runtime in which to enforce redirects, authentication, or headers.
- The **`notFound` page may drop the client router**, and must keep it when a
  SPA `fallback` is configured. Every unknown URL receives the same prebuilt
  `404.html`, and the client router is what replaces the build URL with the
  visitor's actual location — but that is all it does there, and on an
  otherwise islands-only site it is the largest chunk in the build, loaded by
  that one page. `hydration: "islands"` and `"none"` are therefore allowed: the
  page keeps the markup it was prerendered with, including the synthetic path
  `useLocation()` saw, so a page that opts out must not claim to show the
  requested URL (an island reading `window.location.pathname` can).
  With `staticAdapter({ fallback })` it stays a hard error: that document is
  built from the not-found page's serialized route state and boots the router
  from it.
- **API routes** are hard errors (nothing can answer them).
- **Capabilities exposed over HTTP/MCP/WebMCP** are hard errors. Unexposed
  capabilities are fine — `invokeCapability()` from build-time loaders runs
  during prerender. Validation follows the manifest's registered capability
  graph rather than every file in `src/capabilities/`; a registered module that
  is missing or fails to load is also a hard error because its exposure cannot
  be established safely.
- **Routes under `/_pracht/`** are hard errors: that namespace is reserved for
  build metadata and the route-state tree below. The concrete paths returned
  by `getStaticPaths()` are revalidated before any page is written, so a
  dynamic route cannot generate into that namespace either.
- A **Vite `base` that is not a root-absolute path** is a hard error. A CDN
  base (`https://cdn.example.com/`, or protocol-relative `//cdn…`) relocates
  assets while documents and the `/_pracht/state/…` tree stay at the origin
  root. A document-relative base (`""` or `"./"`) resolves asset URLs beneath
  each nested prerendered page directory. Use `/` or a root-absolute path base;
  see [Sub-path deploys](#sub-path-deploys).
- Webhook/time revalidation is N/A by construction (no ISG routes exist).

One shape is a warning rather than an error, because it is only wrong for some
deploys: a `fallback` document in an app with no `notFound` page and no
client-routable SPA catch-all (unknown URLs would render blank).

`pracht doctor` and `pracht verify` check most of the same preconditions from
the resolved app graph, so you do not have to run a full build to find out.
They use the resolved adapter's `staticTarget` flag (including conditional,
aliased, and custom static adapters) and generated loader hints (including
inline route-module loaders). They cover server-rendered routes, SPA loaders
and hydration, route middleware, API routes, and network-exposed capabilities.
The remaining rules — the `notFound` page's hydration and middleware, the Vite
`base`, and everything about concrete `getStaticPaths()` output — are
build-time-only.

### Client-side navigation without a server

On every other adapter, client navigation fetches route-state JSON from the
page URL with the `x-pracht-route-state-request` header — impossible on a
static host. The static adapter solves this at build time:

- For each full-hydration SSG route whose loader or route/shell `head()`
  metadata participates in client navigation, the build renders the
  route-state request and writes the JSON body to a collision-safe opaque
  `.json` file under
  `dist/client/_pracht/state/` (`/` → `_pracht/state/index.json`). Each URL
  segment is encoded before it becomes a filesystem component, long encodings
  are split below common filesystem name limits, and a reserved leaf receives
  `.json`, so pairs such as `/docs` and `/docs/index.json` cannot contend for
  one file/directory path. `_pracht/` is already reserved, so state files
  cannot collide with a prerendered route; a file copied from `public/` onto a
  generated state path is rejected before any state file is written.
- **SSG loaders run twice per page** during a static build: once for
  the HTML document, once for the state file. Like
  `getStaticPaths()`, they must be deterministic and side-effect free at build
  time — a loader that reads `Date.now()`, randomness, or mutable external
  state produces an HTML document and a state file with *different* data, so
  the hydrated page and the first client navigation back to it disagree.
- The client bundle is compiled with the `__PRACHT_STATIC_TARGET__` define
  (driven by the adapter's `staticTarget: true` flag), which switches
  `fetchPrachtRouteState()` — navigation, prefetch, SPA boot, revalidation —
  to those files. The generated server metadata carries the same flag so the
  CLI enters the static artifact pipeline even when a custom static adapter
  uses an id other than `"static"`. Such adapters must reuse `staticAdapter()`
  or `createStaticServerEntryModule()` so the generated server entry exposes
  the 404/fallback render hooks; the build fails instead of silently omitting
  a configured artifact when a hook is missing. Every other adapter compiles
  the flag to `false` and dead-code-eliminates the static branch; dev servers
  always use the live endpoint.
- Explicitly loaderless and headless routes fetch nothing. Loaderless routes
  with route or shell `head()` metadata still fetch static state so font-head
  fragments follow client navigation; their components and data remain
  browser-only. Islands/`none`-hydration routes get no state files: they
  navigate with full documents, or, with `client.islandsNavigation`, by
  fetching the page's HTML file itself.
- A route with dynamic segments whose module exports no `getStaticPaths()` is
  prerendered for no path at all, so no state file exists for *any* URL that
  matches it — the usual shape of a dynamic `render: "spa"` route. The build
  records that (a static source scan for the export, alongside the existing
  loader and head hints) and the client skips the request instead of asking
  for a file that can never exist. Navigation renders client-side with no
  loader data and empty font-head fragments, exactly as the missing-state path
  did before. Formats compiled by a companion Vite plugin, and route modules
  outside the scanned routes directory, keep requesting state.
- Query strings are dropped when resolving the state URL: build-time loader
  data has no query variants, matching what the build generated.

State files are plain JSON served as `application/json` and parsed with
`response.json()` — the same escaping posture as the live route-state
endpoint. Loader data containing HTML stays inert data. A state fetch that
misses (a stale navigation after a redeploy that removed a route, a host that
answers the miss with an HTML error document) rejects; for `ssg` routes the
router then falls back to a full-document navigation, which the host answers
with the real page or its 404 document. A static SPA route with route or shell
head metadata instead renders client-side without loader data when its state
file misses; explicitly loaderless and headless SPA routes never request state.

**Revalidation of SSG loader data is a no-op with fresh-looking plumbing**:
`useRevalidate()` (and the automatic refresh after a settled capability call)
refetches the static state file with `cache: "reload"` — it always returns the
build-time payload again. Data on a static export only changes by redeploying.
Static SPA routes have no Pracht loader state; put truly live data behind a
client-side fetch to an external API instead.

### 404 and the SPA fallback

- `404.html` — the app's `defineApp({ notFound })` page, rendered at build
  time independently of ordinary route matching, so a broad dynamic route
  such as `/:slug` or `/*` cannot suppress it. The full-hydration page adopts
  `window.location`, so it displays and navigates from the URL actually
  visited, not `/404.html`. Apps without a `notFound` page emit no `404.html`
  (the host serves its own error page). The render removes ordinary routes from
  the app so no dynamic pattern can consume the synthetic request, but keeps
  them resolvable through `ResolvedPrachtApp.hrefRoutes`, so `<Link route="…">`
  and `href()` in the shell and the not-found page still build their URLs.
- `200.html` — opt-in via `staticAdapter({ fallback: "200.html" })`: an
  empty-shell document that boots the client router and resolves the real
  route from `window.location`. Configure the host to rewrite unmatched URLs
  to it (Netlify `/* /200.html 200`, nginx `try_files`, S3/CloudFront error
  document with code 200). This is **required** for deep links into dynamic
  `render: "spa"` routes, which have no prerendered file; without a rewrite
  those URLs land on `404.html`. (In-app client navigation to dynamic SPA
  routes works without the fallback — the router renders them client-side,
  without Pracht route state. The rewrite only governs full-document loads: deep
  links, reloads, opening in a new tab.) GitHub Pages cannot rewrite — deep
  links to and reloads of dynamic SPA paths land on the 404 page there.
  One fallback file is shared by every rewritten URL and therefore cannot run
  URL-specific route, shell, or not-found `head()` exports. If a fallback-rendered
  route declares one, configure explicit generic `fallbackHead` metadata shared
  by every fallback URL; the build fails closed when it is omitted. Fonts in
  that generic head remain registered while the fallback commits a loaderless
  dynamic SPA route.
  The fallback only client-renders matched SPA routes: a dynamic SSG pattern
  that matches a path omitted by `getStaticPaths()` renders the app's
  `notFound` page instead of running without its missing build-time state.
  The fallback embeds the same build-time `notFound` loader data or handled
  error state serialized into `404.html`, so this client render receives the
  normal component or error-boundary state without executing the loader again.
  An app with no `notFound` page and no
  unshadowed client-routable SPA catch-all (`/*`, `/:rest*`) has nothing to
  render for an unknown URL behind the rewrite — the visitor gets an empty
  document. An SSG catch-all does not help because fallback boot never
  client-renders SSG routes; nor does a SPA catch-all placed after a dynamic
  SSG route, because route precedence lets that SSG route consume omitted
  paths first. The build warns when a `fallback` is emitted in that shape.
- Prerendered pages must map to distinct portable filesystem paths. The CLI
  rejects duplicate, case-folded, and Unicode-normalization-equivalent outputs;
  Windows-invalid components (reserved device names, trailing dots/spaces, or
  invalid filename characters); components longer than the portable 255-byte
  or code-unit limit; file/directory conflicts such as `/` with `/index.html`;
  and route directories that occupy `404.html` or the configured fallback file
  path before writing any page. Configured fallback filenames follow the same
  reserved-name and component-length rules.
- Files copied from `public/` or emitted by Vite may not occupy the generated
  `404.html` or configured fallback path, including a case- or
  Unicode-normalization-equivalent spelling; the build rejects those portable
  collisions instead of overwriting existing output.
- **The rewrite turns unknown URLs into soft 404s**: a host that answers
  `/* → 200.html` with status 200 does so for genuinely unknown URLs too, so
  they are `200` even though the client renders the `notFound` page. Hosts
  that check for a matching file first (Netlify, nginx `try_files`) keep the
  status of files that exist; nothing restores the `404` status for the
  rewritten ones. Skip `fallback` when correct 404 statuses matter more than
  deep links into dynamic SPA routes.
- A host that serves `404.html` with status **200** (S3 without an error-
  document configuration, some CDN defaults) changes nothing for the client —
  hydration adopts `window.location` either way — but crawlers will index
  unknown URLs as real pages. Configure the host's error document so the
  status stays 404.

### Host configuration

- **Clean URLs**: pages are emitted as `<path>/index.html`. The host must
  serve `index.html` for directory URLs; most hosts redirect `/about` →
  `/about/` first (GitHub Pages answers `301`), which the client router and
  prerendered links tolerate.
- **Headers**: no server means no dynamic headers. `dist/server/headers-manifest.json`
  records the document headers each prerendered route would have carried
  (route/shell `headers()` exports plus pracht's defaults) — mirror the ones
  you care about in the host's header configuration (`_headers` on Netlify,
  CloudFront response header policies, nginx `add_header`). It is written to
  `dist/server/` rather than the deployable `dist/client/`: no static host can
  act on it, so publishing it would ship the full route list and header policy
  as dead bytes.
- **Markdown**: a static host cannot negotiate `Accept`, so `/<path>` always
  answers with the HTML file. SSG pages with a static `markdown` export and no
  middleware publish it at `/<path>.md` instead (see
  [Markdown files](#markdown-files)); the host must type `.md` as
  `text/markdown; charset=utf-8` (GitHub Pages and most CDNs do; nginx's
  stock `mime.types` does not) and, as for the HTML, apply any route headers
  itself. The build names Markdown-capable pages that got no file, and why.
- **Non-ASCII dynamic params**: prerender output directories use the *decoded*
  form (`/posts/caf%C3%A9` → `posts/café/index.html`), because every
  mainstream static host decodes the request before the filesystem lookup.
  The build prints the decoded target next to each route path. Escapes that
  would decode into a path separator (`%2F`), a relative segment (`%2E%2E`),
  or the reserved `_pracht` namespace (`%5Fpracht`) are build errors, as is
  malformed percent-encoding. Route-state files canonicalize each segment
  before deriving their pure-ASCII hex components, so raw Unicode, lowercase
  percent escapes, and escaped unreserved characters resolve to the same state
  file as the build output.
### Sub-path deploys

Set Vite's `base` to deploy under a path rather than an origin root — a GitHub
Pages *project* site (`https://user.github.io/my-project/`), an S3 key prefix,
a reverse-proxy mount point:

```ts
// vite.config.ts
export default defineConfig({
  base: "/my-project/",
  plugins: [pracht({ adapter: staticAdapter() })],
});
```

The base is where the deploy is *served*, not part of the output tree:
`dist/client/` still contains `about/index.html`, and the whole directory is
uploaded to the sub-path. What changes is every URL the build emits —
`<script src>`, CSS and modulepreload links, `/_pracht/state/…` fetches,
`llms.txt` links, and hrefs produced by `<Link route>`, `href()`,
`useNavigate()`, and `prefetch()`. The default `@pracht/image` optimization
endpoint and generated OpenAPI UI/document URLs also carry the base. The
client router strips the base before
matching, so route paths in the manifest stay base-free; `useLocation()`
reports the URL as the visitor sees it, base included.

`pracht dev` serves the app under the same base. Adapter-owned dev servers also
serve Pracht's virtual client entries and companion endpoints under that base.
`pracht preview` serves the export there too (redirecting the bare `/my-project`
to `/my-project/` and answering anything outside it with a 404), so local checks
exercise the deployed shape.

Production Node deployments that retain the base, plus Cloudflare, Netlify,
and Vercel adapters, apply that same query-preserving redirect before their
static or ISG fast paths. When a trusted proxy strips the Node base, the proxy
owns the redirect. Custom serverful adapters get it from
`handlePrachtRequest()`. This canonical trailing slash is significant for the
root document: without it, relative links such as `assets/app.js` would resolve
at the origin root instead of under the base.

Two things to know:

- **Hand-written root-absolute links do not get the base.** `<a href="/about">`
  means the origin root in HTML, and pracht does not rewrite it — the same
  rule as Next's `basePath` and SvelteKit's `base`. Use `<Link route="about">`
  or `href("about")` for internal navigation, which resolve route ids to URLs
  and pick the base up automatically. A same-origin link outside the base is
  handed to the browser rather than matched as a route.
- **CDN and document-relative bases are build errors.** A CDN base such as
  `base: "https://cdn.example.com/"` (or protocol-relative `//cdn…`) only
  relocates assets, leaving documents and the route-state tree at the origin
  root. `base: "./"` and `base: ""` make nested pages resolve assets beneath
  their own directories. Static exports therefore require `/` or a
  root-absolute path such as `/my-project/`.
- **The root-absolute base must use safe URL segments.** Repeated slashes,
  malformed percent escapes, and segments that decode to `/`, `\\`, `.`, `..`,
  NUL, or another control character are build errors. Equivalent percent-escape
  spellings are accepted and matched canonically at runtime.

### `pracht preview`

`pracht build` still writes `dist/server/server.js`, but only as build/preview
tooling — nothing in it is deployed. Running it (or `pracht preview`) serves
`dist/client/` with a tiny static file server (`createStaticPreviewHandler`)
that mirrors a plain host: files, clean URLs, `404.html` for misses, and the
configured `200.html` rewrite. It reuses `@pracht/adapter-node`'s hardened
static file resolution (NUL/backslash/symlink/traversal guards), so it tries
the same `staticPathCandidates()` spellings, and answers 400 for a path with no
decoded spelling (an encoded separator or a malformed escape), which a static
export can never contain.

---

## Static paths and the Node bridge

Two rules every adapter used to implement on its own now live in one place each.

**`staticPathCandidates(pathname, { index? })`** (`@pracht/core/server`,
`framework/src/static-path.ts`) turns a URL path into the root-relative
filesystem spellings to try, in order, or `null` when the path is unsafe (no
leading `/`, a backslash, NUL, or a `.`/`..` segment raw or encoded). The order
is the decoded spelling (static exports and Vite's `public/` copy), then the
encoded spelling with upper-case escapes (what `pracht build` writes for server
deployments, since `encodeURIComponent` emits upper case), then the request's
own spelling when its escape case differs. Escape case (owner decision #471) is
decided here: `%c3%a9` and `%C3%A9` are one file, and the build never rewrites
escape case, so `resolvePrerenderOutputPath()` writes the last candidate, the
route path exactly as the manifests record it. A `.`/`..` segment is refused
in every segment before anything is decoded, so a malformed escape earlier in
the path (`/%ZZ/%2e%2e/x`) cannot hide it. Cloudflare's assets binding decodes
the request path itself, so `resolveCloudflarePrerenderOutputPath()` writes
Cloudflare pages at the first candidate, the decoded spelling, and keeps the
encoded one only for a path that has none. `getManifestHeaders()` applies
the same upper-casing so the recorded headers follow. `decodeStaticPath()`
reports why a path has no decoded spelling (`malformed`, `separator`,
`relative`) for the build's error messages, and `staticContentType()` is the
single MIME table (Node, Netlify, the preview server, the dev server's
asset-extension check, and `@pracht/content`'s default for an artifact without
a `contentType`). `packages/framework/test/static-path.test.ts` is the
seam guard: it fails on a `decodeURIComponent` in `packages/adapter-*/src` or
`packages/cli/src/build-*.ts`, on a second content-type table (two
extension-to-type pairs in one file under any `packages/*/src`, as an object
literal, a Map or a `switch`), and on a `bytes=` parser in an adapter.

**`staticByteRange(requestHeaders, responseHeaders, size)`** is the one
single-range rule (`206`, `416`, `If-Range` against the response's strong
`ETag` or `Last-Modified`; several ranges get the whole file). The Node
handler, the Netlify function's static files and the static preview server use
it.

**`isgPathKey(pathname)`** (`framework/src/revalidation.ts`) follows the same
escape-case rule for ISG pages: it drops trailing slashes, percent-encodes raw
characters a URL would carry encoded (a webhook's `/posts/café`), and
upper-cases percent-escapes, so `/posts/caf%c3%a9/` keys, regenerates and
revalidates the page the build recorded as `/posts/caf%C3%A9`. Prerendering
keys and writes every ISG page under it, so a route written `/caf%c3%a9` is
recorded as `/caf%C3%A9`; the server matcher compares static segments in
either escape case (ROUTING.md), so the canonical regeneration still matches.
Node's ISG file lookup, the Netlify handler's path normalizer (and its cache
tags), Cloudflare's cache key and the Vercel webhook all go through it.

**`@pracht/adapter-node/bridge`** is the one `node:http` ↔ Web bridge, used by
the Node handler and by Vite's dev middleware. `createWebRequest(req, res,
{ maxBodySize, trustProxy, canonicalOrigin, base })` resolves to a `Request`
whose `signal` is the client-disconnect signal only (the framework's request
budget adds deadlines), or to a `Response`: 413 for a body over `maxBodySize`
(a declared `Content-Length` is refused before reading) and 400, never logged,
for anything that does not form a `Request`: a target or `Host` that is no URL,
a `Host` holding whitespace, controls or `/ ? # @ \` (which `new URL()` would
read as userinfo, path or query), a target with credentials, or a method a
`Request` refuses. Both carry the default security headers.
`base` restores a deploy base an upstream middleware stripped (dev); forwarded
headers count only with `trustProxy`. `writeWebResponse(res, response)` keeps
every `Set-Cookie`, streams with backpressure, and cancels the body when the
client leaves. Stand-in `req`/`res` objects that are not streams (Connect test
fakes) get no signal rather than an error.

Vercel's ISG Node function cannot import it: `createVercelNodeListener` lives in
the bundle the edge function is built from, which must not pull in
`node:stream`. It keeps a web-globals-only writer with the same contract
(`drain` backpressure, body cancelled on `close`), covered by
`packages/adapter-vercel/test/node-bridge.test.ts`. Dev assets, Range
included, are Vite's.

---

## Trailing-slash policy and `dist/server/routing.json`

Every build writes `dist/server/routing.json`:

```json
{ "base": "/", "trailingSlash": "always" }
```

No pracht runtime reads it. It exists for hosting platforms and deploy tooling
that configure their own static-file layer, whose trailing-slash handling must
agree with the app's or the two redirect each other: Cloudflare's
`assets.html_handling` (`force-trailing-slash` for `"always"`,
`drop-trailing-slash` for `"never"`), a CDN's directory-index rules, a reverse
proxy's rewrites.

Per adapter, with `"always"` or `"never"` (see
[ROUTING.md](./ROUTING.md#trailing-slash-policy) for the rules):

- **Node**: the runtime redirects SSR pages; the static fast path redirects a
  page served from `<path>/index.html` (not an exactly named file), and the ISG
  path redirects before serving. ISG lookups and snapshot writes use the
  slashless key.
- **Cloudflare**: the assets binding's `html_handling` canonicalizes prerendered
  pages; the Worker redirects SSR pages, cached ISG hits, and edge-cached ISG
  routes (see [Trailing slashes](#trailing-slashes)).
- **Netlify**: the function redirects static documents and ISG pages before the
  CDN keys them, so only the canonical URL is cached. Under `"ignore"`, the
  ISG-only slashless redirect is unchanged.
- **Vercel**: `config.json` routes the non-canonical spelling of each
  prerendered page (SSG and ISG) to the render function, ahead of the
  optional-slash static rewrite, and the runtime answers the `308`. Content
  artifacts and generated files keep answering both spellings.
- **Static**: pages are still written as `<path>/index.html`; `pracht preview`
  redirects like a host configured for the policy. `"never"` warns at build
  time, because most static hosts redirect `/about` to `/about/` for that
  layout.

## Null-body response framing

`normalizeResponseHeaders()` from `@pracht/core/server` removes
`Content-Length` whenever a Fetch `Response` has a null body. The core response
decorators, `pracht dev`, and the first-party production response writers all
apply this policy, so an explicit nonzero length cannot survive on HEAD, 204,
205, or 304 responses that carry no representation bytes. Node may emit its own
`Content-Length: 0` for a 205 after normalization; it never forwards the
application's nonzero value.

The check follows `Response.body`, not the request method alone. A HEAD
response that still carries the corresponding GET representation in its Fetch
`Response` keeps valid representation metadata such as a computed compressed
`Content-Length`; the HTTP transport suppresses those bytes. Protocol-switch
responses are returned untouched so Cloudflare's nonstandard `webSocket`
handle is preserved.

Custom adapter response writers should call `normalizeResponseHeaders()` at
their final Web-to-platform boundary as well. This covers adapter-owned
responses in addition to the responses already normalized by
`handlePrachtRequest()`.

## Default `Cache-Control`

Every adapter stamps `Cache-Control: private, no-cache` on `GET`/`HEAD`
responses that carry no caching policy of their own.

A shared cache in front of the app — Cloudflare's Workers Caching, a CDN, an
nginx reverse proxy — may apply RFC 9111 heuristic freshness to a `200` with no
`Cache-Control`, and `Cookie` is not part of its cache key. Without the default,
an authenticated SSR page or an API `GET` can be stored and replayed to a
different user. That hazard belongs to "shared cache in front of an origin", not
to any one platform, so Node, Cloudflare, Netlify, and Vercel apply the identical default
through one shared implementation: an app hardened on one adapter keeps the
protection when it moves to another.

Untouched: anything that already declares a policy — route-state JSON, static
assets, and your own `headers()` exports or middleware — including a
CDN-targeted one (`CDN-Cache-Control`, `Cloudflare-CDN-Cache-Control`,
`Netlify-CDN-Cache-Control`, `Vercel-CDN-Cache-Control`, `Surrogate-Control`). Also untouched:
non-`GET`/`HEAD` responses, protocol-switch (`101`) responses, and ISG
documents.

ISG is exempt deliberately. Those responses are stored and replayed by the
platform — Vercel's prerender cache, the Node on-disk snapshot, Cloudflare's
Cache API, or Netlify's durable cache — so stamping `private, no-cache` would
both defeat that cache and
make a route's headers depend on whether its snapshot exists yet. ISG responses
carry `public, max-age=0, must-revalidate` instead.

To opt a route out, set your own policy:

```typescript
export function headers() {
  return { "cache-control": "public, max-age=300" };
}
```

---

## Markdown and the static fast path

Routes that export `markdown`, or declare `markdown: true` when middleware owns
negotiation, can answer `Accept: text/markdown` instead of HTML (see
[DATA_LOADING.md](DATA_LOADING.md)). Prerendered
documents are served by the adapter before the framework runs, so the Node,
Cloudflare, and Netlify adapters have to decide up front whether a cached
document can answer a given request. All three require **two** conditions before
skipping the static file (Node and Netlify), the assets binding, or the edge
cache (Cloudflare):

1. the request prefers markdown over HTML — the same `prefersMarkdown()`
   negotiation the runtime uses, so `*/*`, `text/html,*/*`, and a q-weighted
   `text/html,text/markdown;q=0.1` all keep getting HTML; and
2. the route appears in `markdown-manifest.json`, which the build derives from
   the route module's actual `markdown` export or explicit `markdown: true`
   route metadata rather than user-defined response headers.

An app with no markdown routes therefore never leaves its static fast path,
whoever is asking: agent traffic cannot force SSR renders of prerendered pages,
and hashed assets are never re-rendered because a client sent an odd `Accept`.
The build emits an empty manifest for SSR-only apps too, so public files keep
the same guarantee even when the app has no prerendered documents.

Vercel reaches the same outcome through its routing table rather than adapter
code, because the platform serves prerendered files before any function runs.
The build emits an `Accept`-conditional route to the render function, ahead of
the static rewrite, for each prerendered route in the markdown manifest — and
only those. The header match there is coarser than `prefersMarkdown()` by
necessity (Vercel's `has` takes a regex, not a q-value parser), so anything
mentioning `text/markdown` reaches the function, which then applies the real
negotiation and still answers HTML when HTML is preferred. The trade is that on
those routes a client can force a function invocation with the header alone,
even at `q=0` — so the entry is emitted only for routes that declare a Markdown
representation. Every other prerendered page keeps its static fast path
whatever the client sends. ISG routes with a Markdown representation route to
the render function rather than their prerender function, which re-renders on
a sanitized `Accept: text/html` and can only produce HTML.

### Markdown files

A `.md` file in `dist/client/` is a different thing entirely: a plain static
asset served by content type, not by negotiation. Two kinds end up there — the
`<path>.md` files `pracht build` writes for SSG pages with a static `markdown`
export and no middleware (see
[DATA_LOADING.md](DATA_LOADING.md#markdown-files-for-ssg-pages)), and files
copied from `public/`. Neither path is in the markdown manifest, so every
adapter's static layer answers them whatever the client sends. Build-written
files also have a headers-manifest entry under `/<path>.md` — the page's own
headers with `Content-Type: text/markdown; charset=utf-8` — applied the same
way as the page's:

- **Node and Netlify** serve them from the client output and apply the
  headers manifest by pathname (`public/` files get the MIME table's
  `text/markdown; charset=utf-8`). Netlify's function claims `/*`, so the file
  is read from the bundled client output like every other non-excluded static
  file.
- **Cloudflare** fetches them through the `ASSETS` binding (with
  `run_worker_first`), which types `.md` as `text/markdown; charset=utf-8`,
  and the worker applies `/_pracht/headers.json` by pathname. The worker's
  `wantsRouteMarkdown()` check never claims them, because `/about.md` is not a
  manifest path.
- **Vercel** reaches them through `handle: filesystem`; no `Accept` route
  matches a `.md` URL. Build-written files are listed as exact-path static
  assets, so their headers become `continue` header routes, and in the Build
  Output `overrides` with an explicit `contentType`.
- **Static** export writes them at decoded paths, like its HTML; the host types
  them and applies no route headers.

This is also the route to take for a corpus that is markdown all the way down (a
skills catalog, a docs mirror): put it in `public/`, and the build never writes
a page's `.md` over it.

---

## ISG Webhook Revalidation

Routes opt into webhook revalidation with `webhookRevalidate()` or by combining
it with `timeRevalidate()`:

```typescript
import { timeRevalidate, webhookRevalidate } from "@pracht/core";

route("/pricing", () => import("./routes/pricing.tsx"), {
  render: "isg",
  revalidate: [timeRevalidate(3600), webhookRevalidate()],
});
```

All built-in adapters expose the same endpoint under the configured Vite
`base`. For example, an app with `base: "/app/"` uses:

```sh
curl -X POST https://example.com/app/__pracht/revalidate \
  -H "Authorization: Bearer $PRACHT_REVALIDATE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"paths":["/pricing"]}'
```

At the default `base: "/"`, omit `/app`. The `paths` in the request body are
always base-free manifest route paths.

The body must include `paths` as an array of at most 64 concrete URL paths;
larger batches are rejected with `400`. The endpoint returns JSON with
`revalidated`, `skipped`, and `failed` path arrays plus a `details` array
carrying the per-path reason:

```json
{
  "revalidated": ["/pricing"],
  "skipped": ["/blog", "/typo"],
  "failed": [],
  "details": [
    { "path": "/pricing", "outcome": "revalidated" },
    { "path": "/blog", "outcome": "skipped", "reason": "no_webhook_policy" },
    { "path": "/typo", "outcome": "skipped", "reason": "not_a_route" }
  ]
}
```

Skip reasons are `not_a_route`, `not_isg`, `not_prerendered`, and
`no_webhook_policy` — the last is the common one: a route with only a
`timeRevalidate()` policy is not refreshable by webhook. A path lands in
`failed` when regeneration did not produce cacheable 200 HTML (loader error,
malformed manifest metadata, `Set-Cookie`, `Cache-Control: private`/`no-store`,
cache write failure); the previously generated copy stays live, and the batch
continues instead of aborting with a 500.

The three path arrays are the stable contract and are unchanged; `details` is
additive.

Set `PRACHT_REVALIDATE_TOKEN` in the deployment environment. Auth uses a
constant-time comparison and fails closed with `401` when the token is missing
or incorrect. Webhook providers that cannot send bearer auth can send the same
secret in `x-pracht-revalidate-token`.

Regeneration never replays the webhook request's cookies, authorization
headers, locale, or other user-specific headers. Adapters synthesize a clean
`GET` document request for the target path.

Concurrent regenerations of the same path are single-flighted: a stampede of
stale requests (or repeated webhook posts) share one in-flight render per
process/isolate instead of racing N parallel regenerations.

Single-flight callers join the render that is already running. A webhook that
arrives during a stale-request regeneration can therefore report the path as
`revalidated` even when that render started before the content change that
triggered the webhook. Send a later webhook when strict post-change freshness
is required.

Dynamic ISG paths that `getStaticPaths()` did not enumerate at build time are
not in the prerender manifest. Regular requests for such paths still work —
they fall through to the server render on every request, without a cached
copy. Webhook posts naming them are reported as `skipped` on Node and
Cloudflare (nothing cached to refresh). Vercel matches route patterns rather
than the manifest, so such paths are accepted, but only build-time enumerated
paths have prerender functions — new concrete paths are served per-request by
the edge function.

---

## Conformance suite

`packages/adapter-conformance` (private, test-only) mounts one fixture app and
one static output directory on every request handler — Node, Cloudflare (a mock
`caches.default` and `ASSETS` binding), Netlify, Vercel Edge, the Vercel ISG
Node function, the static preview server — and on the dev middleware, behind
one `fetch(path, init)` interface. Node-shaped targets run behind a real
`node:http` server, so body limits and client disconnects are real. It runs in
`pnpm test`. Closing a Node session stops its server and then calls
`handler.drain()`, as the generated entry's shutdown does, so a regeneration a
row left running finishes before the static directory is removed; a drain that
times out fails the test.

Rows cover encoded static paths (including the #471 escape case), media types,
byte ranges, 413 with the default headers, the client disconnect signal in
loaders and capabilities, replayed ISG snapshot headers (identical across
adapters, secret-shaped `x-*-token` stripped, `Cache-Control` kept, cookie and
private renders refused, the `index.html` alias), a rolling deploy where an
older build regenerates into a shared store, and the revalidation report.

Each row declares a cell for every target (`test/matrix.ts`; a new target does
not type-check until every row places it):

- `run` — the target must behave as the row says.
- `fails(step, why)` — diverges today. The row still runs and must keep
  failing, so the change that converges it has to flip the cell to `run`.
- `todo(step, why)` — diverges but cannot run here.
- `na(why)` — the platform owns the behaviour (a CDN serves static files) or
  the target has no such path.

Divergent cells carry a `// seams step <C|D>` comment naming the rewrite step
expected to converge them. The `baseline` test pins their count (20 when the
suite landed: 10 ISG-snapshot cells for step C, 10 static/MIME/Range/413 cells
for step D). It is 0: Vercel now answers a cookie or private ISG render with a
`503` its prerender cache does not store, and the Netlify `index.html` alias is
`na` (a Netlify build writes no ISG HTML). A new divergence is fixed, not
recorded. The Cloudflare `ASSETS` mock decodes the request path, as the real
binding does. The escape-case
rows prove the rule only on a case-sensitive filesystem (CI on Linux); locally,
point `TMPDIR` at a case-sensitive volume to run them for real.

## Writing a Custom Adapter

A custom adapter exports a factory function that returns a `PrachtAdapter` object:

```typescript
import type { PrachtAdapter } from "@pracht/core/adapter";
import {
  myPlatformGraphStubs,
  myPlatformVitePlugin,
} from "my-platform-vite-plugin";

export function myAdapter(options?: MyOptions): PrachtAdapter {
  return {
    id: "my-platform",
    serverImports:
      'import { handlePrachtRequest, resolveApp, resolveApiRoutes } from "@pracht/core";',
    // Optional: formats the runtime reads beyond the baseline. With
    // headersManifest: 2, `pracht build` writes the shared headers manifest.
    features: { headersManifest: 2 },
    createServerEntryModule(entry) {
      // Return JavaScript source code that will be appended to the
      // generated virtual:pracht/server module. `entry` is { buildId }, absent
      // under a @pracht/vite-plugin release older than the contract.
      return `
export default async function handle(request) {
  return handlePrachtRequest({
    app: resolvedApp,
    registry,
    request,
    apiRoutes,
    clientEntryUrl: clientEntryUrl ?? undefined,
    cssManifest,
    jsManifest,
  });
}
`;
    },
    // Optional: contribute extra Vite plugins (e.g. a platform-specific runtime).
    // This hook is synchronous so pracht can return its complete Vite plugin
    // array synchronously from vite.config.ts.
    vitePlugins() {
      return myPlatformVitePlugin({ entry: "virtual:pracht/server" });
    },
    // Optional: contribute only plugins that are safe in read-only graph
    // servers. Do not start a runtime, listener, worker, or debugger here.
    graphVitePlugins() {
      return myPlatformGraphStubs();
    },
    // Optional: set to true when the adapter's Vite plugin runs the dev server
    // itself (pracht will skip installing its own SSR middleware).
    ownsDevServer: true,
    // Optional, and ignored with ownsDevServer: what pracht's own dev SSR
    // middleware must reproduce from the generated entry. Dev loads
    // createContextFrom through Vite's SSR graph and calls its createContext
    // export once per request with createContextArgs(...) (default
    // { request }); the input also carries the Node req/res and the dev
    // server's waitUntil. configureServerFrom's configureServer export is
    // called with the dev HTTP server on every dev-server start.
    dev: {
      createContextFrom: options.createContextFrom,
      createContextArgs: ({ request, waitUntil }) => ({ request, context: { waitUntil } }),
      configureServerFrom: options.configureServerFrom,
    },
    // Optional: set to true when targeting an edge runtime that cannot resolve
    // dependencies from node_modules at runtime. Forces Vite to bundle all
    // dependencies into the SSR output (ssr.noExternal = true).
    edge: true,
    // Optional, edge only: Node builtins the runtime provides, as node:
    // specifiers, or true when the adapter's Vite plugins resolve every
    // builtin. The server build keeps listed builtins as runtime imports, and
    // the edge-runtime-safety check fails the build on any other builtin left
    // in the bundle. The Cloudflare adapter returns true under Node.js compat
    // v2 and node:async_hooks under nodejs_als.
    edgeNodeBuiltins(root) {
      return ["node:async_hooks"];
    },
    // Optional: set to true when the adapter produces a pure static export
    // with no runtime server. Production builds then compile the client with
    // __PRACHT_STATIC_TARGET__ = true and tell the CLI to emit serialized
    // /_pracht/state/… files plus static-only artifacts. Reuse staticAdapter()
    // or createStaticServerEntryModule() so required artifact render hooks are
    // present. The adapter id can remain platform-specific (see the Static
    // Adapter section).
    staticTarget: true,
    // Optional: the deploy step. `pracht build` calls it once, after
    // prerendering and after writing dist/server's manifests, with a
    // PrachtAdapterBuildContext (see below).
    async finalizeBuild(context) {
      await writeMyPlatformOutput(context);
    },
  };
}
```

### The build hook

`pracht build` takes the adapter from the `pracht` plugin's
`api.pracht.adapter` in the server build's resolved config (the instance that
generated the server entry), fails when the server entry's `adapterId` is
not that adapter's `id`, and awaits `finalizeBuild(context)` after the headers, Markdown,
routing, CSS and ISG manifests are written and before Netlify's
`finalizePrachtBuild` export and the bundle report. `PrachtAdapterBuildContext`
(from `@pracht/core/adapter`, re-exported by `@pracht/vite-plugin`) carries:

- `root`, `clientDir`, `publicDir`, `publicDirLabel`, `base`, `trailingSlash`
- `frameworkVersion`: the `@pracht/cli` version (Vercel stamps it into
  `config.json`)
- `buildId`: the server entry's `buildId` (absent under an older CLI)
- `serverEntry`: the `dist/server/server.js` exports
- `pages` (every prerendered path, SSG and ISG) and `onDemandPages` (those the
  CLI rendered but did not write, e.g. Cloudflare workers-cache ISG)
- `isgManifest`, and `headersManifest` in its flat per-path form regardless of
  the on-disk format
- `markdownRoutes`, `markdownFiles` (`{ path, outputPath }`),
  `contentArtifacts`, and `staticRoutes` (OpenAPI UI pages and content clean
  routes)
- `log` (stdout) and `warn` (stderr), both silent under `--analyze-json`

The Vercel adapter's hook writes `.vercel/output` (`src/build-output.ts`,
loaded through a URL import the edge server bundle cannot follow, so `node:fs`
never reaches it). The Cloudflare adapter's hook (`src/build.ts`) copies the
ISG manifest to `dist/client/_pracht/isg.json`, writes `dist/client/_headers`,
rewrites `dist/server/worker.js` when it exports values workerd rejects, and
prints the deploy hint.

Adapter releases that predate the hook still deploy: for a `vercel` or
`cloudflare` build target without `finalizeBuild`, the CLI runs its own copy
of those steps (`packages/cli/src/legacy-adapter-build.ts`). A unit test keeps
the two copies byte-identical; the CLI copy can go once the CLI requires
adapter releases with the hook.

### The server entry contract

`dist/server/server.js` has one typed shape, `PrachtServerEntry` in
`@pracht/core/adapter`, and one reader, `readServerEntry(mod)`. `pracht build`
and `pracht preview` read the bundle through it, and nothing else in the CLI
types those exports. The plugin's codegen (`createPrachtServerModuleSource`)
is the only producer of the contract exports:

- `contract`: `SERVER_ENTRY_CONTRACT` (`1`). A higher value fails the read
  with an upgrade hint.
- `buildId`: one per `pracht build`. The CLI creates it (`createBuildId()`,
  time-sortable and URL-path safe) and hands it to the plugin through the
  `PRACHT_INTERNAL_BUILD_ID` environment variable for the duration of the
  build; a build the CLI did not start gets one per process, and the dev
  server `"dev"`. The plugin passes it to `createServerEntryModule({ buildId })`
  so adapters hand it to their runtime: Cloudflare keys its ISG Cache API
  entries by it, and Node stamps it on ISG snapshots. The budget report records it.
- `adapterId`: the adapter's `id`. The read fails when it is missing, so a
  renamed export can no longer skip the adapter's deploy step (R496-2).
- `features`: `{ headersManifest: 1 | 2 }`, from the adapter's `features`.

`readServerEntry` maps a contract-less bundle from an older plugin: `adapterId`
from `buildTarget`, `features.headersManifest` from the adapter's own
`headersManifestFormat = 2` export, and `buildId` from the caller's
`legacyBuildId`. Until the next minor the plugin keeps emitting `buildTarget`,
and `headersManifestFormat = 2` for adapters declaring the shared form (unless
the adapter's source, from a release before `features`, already exports it).
A bundle without `resolvedApp` or `prerenderApp()` fails with a pointer to
`pracht build` and matching plugin/core releases.
`packages/vite-plugin/test/server-entry-contract.test.ts` reads every built-in
adapter's generated entry through `readServerEntry`, and
`packages/framework/test/adapter-contract-seam.test.ts` fails on a second
producer or reader. A plain `vite build` fails in the plugin's
Rollup `options` hook when Vite falls back to a root `index.html` that does not
exist, with the same pointer.

The generated server entry module has access to `resolvedApp`, `registry`,
`apiRoutes`, `clientEntryUrl`, `cssManifest`, and `jsManifest` -- your
`createServerEntryModule()` code can reference these directly.

`pracht inspect`, `plan`, `verify`, `report`, `doctor`, and `typegen` create a
short-lived graph-only Vite server. In that mode pracht never calls
`vitePlugins()`; it calls `graphVitePlugins()` when supplied and otherwise
loads no adapter plugins. Keep the graph hook synchronous and metadata-only.
It is intended for safe resolvers or platform-module stubs needed to load app
contracts, not the platform's development runtime.

The entry may import modules that only resolve inside the target runtime (the
Cloudflare adapter re-exports Durable Objects that import `cloudflare:workers`).
Graph-reading tooling -- the `pracht dev` banner, `pracht inspect`, `pracht plan`,
`pracht verify`, and dev-time CSS discovery -- therefore never evaluates
`virtual:pracht/server`. It reads `virtual:pracht/dev-metadata`, an
adapter-neutral module exporting `resolvedApp`, `apiRoutes`, `registry`, and
`buildTarget`, so an adapter is free to emit runtime-only imports.

At the runtime level, an adapter also typically needs to:

1. **Accept a platform request** and convert it to a Web `Request` object
2. **Check for static assets** -- serve files from `dist/client/` with appropriate
   headers (content-type, cache-control with immutable for hashed assets). Skip
   asset serving only for requests that `prefersMarkdown()` accepts *and* whose
   route appears in the generated markdown manifest, so routes that export a
   `markdown` source can respond from the framework — see below. If optional
   manifest metadata is unavailable in a custom or legacy entry, fall through
   for markdown-preferring requests to preserve content negotiation.
3. **Check for prerendered pages** -- SSG and ISG routes have HTML files on disk.
   For ISG, implement staleness checking.
4. **Delegate dynamic requests** to `handlePrachtRequest()` from `pracht`.
   This ordering is what lets `defineApp({ notFound })` stay safe: the
   not-found page only renders once matching *and* asset serving have missed,
   so it can never shadow a real file. If the platform is configured to answer
   misses itself (e.g. Cloudflare's `assets.not_found_handling`), that answer
   wins and the app's not-found page never runs.
5. **Convert the Web `Response`** back to the platform's response format
6. **Provide a context factory** -- create app-level context from platform-specific
   inputs (env bindings, headers, etc.)

### Context factory pattern

The context factory lets adapters inject platform-specific values into loaders,
middleware, and API routes:

```typescript
// Node: inject database pool
createContext: ({ request }) => ({
  db: pool,
  ip: request.headers.get("x-forwarded-for"),
});

// Cloudflare: inject env bindings
createContext: ({ request, env, executionContext }) => ({
  db: env.DB, // D1 binding
  kv: env.CACHE, // KV binding
});
```

This context is available in every loader, middleware, and API route as `args.context`.
Background work does not need the context: `args.waitUntil` is already mapped to
the platform (see [Background work](#background-work-waituntil)).
