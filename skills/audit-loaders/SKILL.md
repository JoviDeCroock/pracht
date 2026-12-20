---
name: audit-loaders
version: 1.4.1
description: |
  Audit pracht loaders for non-serializable data, leaked secrets, unsafe
  `loaderCache`, browser-only APIs, missing `AbortSignal` use, and request
  waterfalls.
  Use for "audit loaders", "check loader data", "find serialization bugs",
  "loader security review", "why is my page slow to load".
allowed-tools:
  - Bash
  - Read
  - Grep
  - Glob
---

# Pracht Audit Loaders

Report-only static analysis of every loader in the project: route loaders,
shell loaders, server-island loaders, and `getStaticPaths`.

## Step 1: Enumerate loaders

MCP: if `pracht dev-mcp` is registered, prefer its `inspect_*`, `doctor`, and `verify` tools to the CLI.
Run `pracht` through the project's package manager (`pnpm exec pracht`, `npx pracht`).

```bash
pracht inspect routes --json   # needs a vite config registering the pracht plugin
pracht inspect build --json    # build.adapterTarget: "static" = static export, else serverful
```

Record whether the vite config sets `pracht({ client: { richData: true } })`.

| Source | Where to read |
| --- | --- |
| Route `loader` | `loaderFile` when that module exports `loader`, else `file`, for each entry in `routes[]` and the non-null `notFound` |
| Shell `loader` | each distinct `shellFile` from the same JSON |
| `getStaticPaths` | the route module `file` (never `loaderFile`) |
| Server-island `loader` | every module under `pracht({ serverIslandsDir })`, default `src/server-islands/` |

## Where loader data goes

| Output | Carries |
| --- | --- |
| Full-hydration document (SSR/SSG/ISG) | route data + shell data in `<script id="pracht-state" type="application/json">` |
| `render: "spa"` document | no route data; the client fetches route state |
| `hydration: "islands"`/`"none"` document | no data; only what renders into HTML or island props (no client fetches their route state) |
| Route-state response (serverful; any request with `x-pracht-route-state-request: 1`) | route `data` + `shellData` as JSON for **every** route, whatever its hydration |
| Static export state files | full-hydration routes only |
| Server-island loader | rendered HTML only |

Treat every route and shell loader return as public on a serverful target.

## Step 2: Run the checks

### 2a. Serializability — route and shell loaders the client decodes

Applies to routes with `hydrationEffective: "full"` (including `render:
"spa"`) and their shells. Skip `islands`/`none` routes, server islands, and a
returned or thrown `Response` (sent as is).

Without `richData` (default), data is `JSON.stringify`'d while the
component's types still promise the original. Flag:

| Construct | What the client gets |
| --- | --- |
| `Date`, `URL` | string |
| `Map`, `Set` | `{}` |
| class instances | plain object, prototype lost |
| functions, `undefined` properties | key dropped |
| `undefined` in an array | `null` |
| nested bare promise | `{}` — wrap in `defer()` |
| `bigint`, circular reference | the request fails |
| `Buffer` / typed arrays | `{ type, data }` / numeric-key object |

With `richData`, `Date`, `Map`, `Set`, `URL`, `RegExp`, `bigint`,
`undefined`, and shared or circular references arrive intact: do not flag
them. Flag functions, symbols, typed arrays, nested bare promises, and class
instances without `toJSON()` (`Error` included): each fails the request with a
500 naming the path. A class instance with `toJSON()` arrives as its output, so
its type lies.

The loader's own promise is awaited; only promises nested in the returned
object matter. `defer(promise)` is correct and read with `use()` inside
`<Suspense>`. Flag these `defer()` misuses:

- a deferred value that redirects, throws `PrachtHttpError`, or sets status
  or headers — the response is already committed;
- `defer(await …)` — throws at runtime;
- `defer()` behind a getter, or inside a `Map`/`Set` (dropped as `{}`
  without `richData`, throws with it).

Fix: return strings (ISO dates), plain arrays, and plain objects, or enable
`client.richData` when an app returns many dates or maps.

### 2b. Secret leaks (brief — `/audit-secrets` owns the deep scan)

Flag only what reading the return value shows:

- `process.env.*`, `context.env.*`, or variables named `*SECRET*`, `*TOKEN*`,
  `*KEY*`, `*PASSWORD*`, `*PRIVATE*` reaching the return value;
- spreads of full DB rows (`password_hash`, `mfa_secret`, ...) — recommend an
  explicit ORM `select` or projection.

On a serverful target this applies to every route and shell loader (see the
table). On a static export, `islands`/`none` loader data reaches the browser
only through rendered HTML and island props; trace it there. For server
islands, check what the component renders.

### 2c. Browser-only APIs

Flag `window`, `document`, `navigator`, `localStorage`, `sessionStorage`,
`IntersectionObserver`, `matchMedia`, or `requestAnimationFrame` used
unconditionally in any loader, at module top level of any route, shell, or
server-island module (the server imports SPA modules too), or in a shell
`Shell`/`Loading` body (rendered on the server for SPA routes). They crash on
the server. Only a `render: "spa"` page component body may use them.

### 2d. `AbortSignal` plumbing

Loaders receive `signal`. Flag I/O that does not forward it (`fetch(url, {
signal })`, DB clients that accept cancellation): the work outlives a client
that navigated away and holds the response past `loaderTimeoutMs`. Where a
driver cannot take a signal, suggest `defineApp({ enforceLoaderTimeout: true
})`.

### 2e. `loaderCache` safety

Read `loaderCache` per route from the Step 1 JSON. A positive value sets
`Cache-Control: private, max-age=N` on the route-state response (default is
`no-store`). Flag a positive value on a loader whose output depends on
cookies, auth headers, the session, user identity, or permissions: a stale
copy survives logout or account switching in the same browser. Recommend
`loaderCache: false`. `loaderCache` is independent of ISG `revalidate`.

### 2f. `getStaticPaths`

It takes no arguments and returns `RouteParams[]` (one object per page). Flag
missing params for the route's dynamic segments, non-string values, and use of
request-only APIs. A dynamic `ssg` route without it fails a static-export
build (`error`); a serverful build warns and prerenders nothing (`warn`).

### 2g. Waterfalls

The router fetches route data and code together. Flag what defeats that:

| Pattern | Fix |
| --- | --- |
| Page data fetched in a component (`useEffect`, fetch during render) | move it into the route `loader` (shell `loader` for layout data) — except per-visitor data (session, cart) on `ssg`/`isg` routes, which render once for everyone, and `render: "spa"` routes of a static export, which must stay loaderless: keep those client fetches |
| Two `await`s where the second does not use the first's result | `Promise.all`; keep calls that need an earlier value (session, id, permission) ahead |
| Slow secondary data awaited in a route loader | on `render: "ssr"` full-hydration routes whose `head()`/`headers()` do not read it: `streaming: true` + `defer()` + `use()` under `<Suspense>`; elsewhere `Promise.all` (deferred data is resolved before responding) |

Interaction-driven fetches (search box, "load more") are not waterfalls.
Authorization belongs in middleware, which runs before any loader, so never
move it into a `Promise.all`. Shell loaders always resolve deferred values.

## Step 3: Report

| Route | File:line | Check | Severity | Finding | Suggested fix |
| --- | --- | --- | --- | --- | --- |

| Check | Severity |
| --- | --- |
| 2b secret reaching an output | `error` |
| 2c browser API on the server | `error` |
| 2a value that fails the request, `defer()` misuse | `error` |
| 2a value that changes type silently | `warn` |
| 2e positive `loaderCache` on personal data | `warn` |
| 2f static-export build failure | `error` |
| 2d, other 2f, 2g | `warn` |
| style or projection nits | `info` |

## Step 4: Verify

```bash
pracht verify --json
```

It catches static-export SPA routes with loaders and client-bundle env
references. To confirm a 2a/2b finding on a serverful target, serve the build
(`pracht preview`, which rebuilds `dist/`, in the background on `$PORT` or
3000 for Node and Cloudflare; a deployed preview URL for Netlify/Vercel), list
the key paths the browser can read without printing values, then stop the
server:

```bash
curl -s -H 'x-pracht-route-state-request: 1' http://localhost:3000/<path> \
  | jq -c '[paths(scalars) | map(tostring) | join(".")]'
```

## Rules

1. Read the actual loader source — do not infer from names. Cite file and line.
2. Do not auto-fix. Hand the user the report.

$ARGUMENTS
