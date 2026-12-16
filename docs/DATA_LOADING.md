# Data Loading

Pracht provides a unified data loading model that works across all rendering modes.
Loaders fetch data and client hooks provide reactive access.

The public data-loading guide owns the choice between page data, shared
operations and HTTP handlers. Link readers to its “Where should the code go?”
section from the quick start and forms recipe. Keep the starter README and
agent instructions in sync through `dataGuide()` in `packages/start/src/index.js`.
An HTTP-exposed capability already supplies its endpoint. A hand-written API
route is useful for a caller-defined HTTP contract, including an existing
form action. A static export needs an external service for writes.

---

## Loaders

A loader is an async function exported from a route module. It runs server-side
and returns serializable data (see [What a loader can return](#what-a-loader-can-return))
that flows into the route component.

```typescript
// src/routes/dashboard.tsx
import type { LoaderArgs, RouteComponentProps } from "@pracht/core";

export async function loader({ request, params, context, signal }: LoaderArgs) {
  const user = await getUser(request);
  const projects = await db.projects.findMany({ userId: user.id });
  return { user, projects };
}

export default function Dashboard({ data }: RouteComponentProps<typeof loader>) {
  // data is typed as { user: User; projects: Project[] }
  return <h1>Welcome, {data.user.name}</h1>;
}
```

The route component can be a function default export or a named `Component`
export. Named route exports such as `loader`, `head`, `headers`, `markdown`,
`ErrorBoundary`, and `getStaticPaths` remain separate special exports.

The `data` prop is reactive: it tracks navigation *and* revalidation
(`useRevalidate()`, a successful non-`read` capability call, a `<Form capability>`
submission), so it always holds the same value
[`useRouteData()`](#useroutedata) would return. Pick whichever reads better —
the prop for a component that only needs its own route's data, the hook for
components nested below the route.

A `markdown` string export opts the route into Markdown-for-Agents content
negotiation: when a request arrives with `Accept: text/markdown`, the runtime
still executes middleware, the route loader, and document header resolution
first, then returns the raw markdown source with `Content-Type: text/markdown`
instead of rendering the component.

When middleware generates the representation instead, declare that capability
in the route manifest so the build and adapters can see it:

```typescript
route("/guide/:version/:name", "./routes/guide.tsx", {
  markdown: true,
  middleware: ["guideMarkdown"],
  render: "ssg",
});
```

The middleware remains responsible for inspecting `Accept` and returning the
Markdown response. `markdown: true` records every concrete prerendered path in
the Markdown manifest, annotates it in generated `llms.txt`, and adds
`Vary: Accept` to document responses. It does not synthesize Markdown on its
own. A module `markdown` export is detected automatically and does not need the
route option. Routes that use neither mechanism do not vary on `Accept`, and
their prerendered document keeps answering markdown-preferring requests instead
of falling through to a render (see
[ADAPTERS.md](ADAPTERS.md#markdown-and-the-static-fast-path)).

### Markdown files for SSG pages

Negotiation needs the client to send `Accept: text/markdown`, and many agent
fetchers never do; a static host cannot negotiate at all. So `pracht build`
also writes some pages' Markdown as a plain file next to the page, the llms.txt
convention:

| Page               | HTML                         | Markdown             |
| ------------------ | ---------------------------- | -------------------- |
| `/`                | `index.html`                 | `index.md`           |
| `/docs/routing`    | `docs/routing/index.html`    | `docs/routing.md`    |
| `/posts/caf%C3%A9` | `posts/caf%C3%A9/index.html` | `posts/caf%C3%A9.md` |

Trailing slashes do not matter: `/docs/routing/` is the same page and the same
`docs/routing.md`. Static exports write decoded paths (`posts/café.md`) for the
same reason their HTML does. The file is base-free like the rest of
`dist/client/`; the URL carries the deploy base.

**Which pages get one.** A file is a public, static copy served to every
visitor, so a page gets one only when its Markdown cannot depend on the request:
the route is `render: "ssg"`, its module has a static string `markdown` export,
and no middleware runs anywhere in its chain (group or route). The build then
replays the page URL through `handlePrachtRequest()` with
`Accept: text/markdown` and no cookies (`prerenderMarkdown()`), and the file is
that response body. Shell and route loaders run before Markdown negotiation, so
a loader that redirects, returns a 401, or returns any other `Response` for
that request gets no file, exactly as the runtime withholds the Markdown; so
does a non-200 status, a non-Markdown content type, or a response carrying a
dangerous prerender header (`Set-Cookie` and friends). Everything else keeps
negotiation and gets no file:

- `markdown: true` routes, whose middleware produces the Markdown per request;
- any route with middleware, which may gate, rewrite, or redirect per request;
- ISG pages, whose static copy would never revalidate;
- SSR and SPA pages, which have no build-time render.

**Headers.** The file is served with the replayed Markdown response's headers
(the `headers()` result plus `Vary: Accept` and the security defaults, minus
the body-specific `content-length`, `content-encoding`, and `etag`) with
`Content-Type: text/markdown; charset=utf-8`. The build
records them in the headers manifest under `/<path>.md`, which the Node,
Netlify, and Cloudflare adapters apply by pathname and Vercel turns into an
exact-path header route. A static export has no header layer, as for its HTML.
A page kept out of indexes or shared caches gets no file, since a public copy
would undo exactly that: `X-Robots-Tag: noindex`/`none` or
`Cache-Control: private`/`no-store` in its headers, or a robots `<meta>`
(`robots`, `googlebot`, a crawler name such as `googlebot`, or `http-equiv="X-Robots-Tag"`) with
`noindex`/`none` in its prerendered HTML. The page headers are checked before
the replay and the Markdown response headers after it. The CLI scans the HTML rather than
carrying merged `head()` metadata out of `prerenderApp()`, which ships in every
server bundle. The dangerous-header check that
refuses `Set-Cookie` and friends on SSG documents already ran on the same
headers.

**Collisions.** A file never takes a URL something else answers. A page loses
its file when the `.md` path is a concrete prerendered page or an exact page/API
route; when a page or a route's static prefix nests below it (`/guide.md/intro`
or `/docs.md/:slug` need `guide.md/` and `docs.md/` to be directories); when an
earlier page claimed the same case- and encoding-insensitive path (`/` and a
literal `/index` both map to `/index.md`, and `/` wins); or when a file or
directory already exists there — `public/`, Vite assets, and `@pracht/content`
artifacts are planned before any page is written and are never overwritten.
Dynamic routes matching the file URL itself do not count: `/blog/:slug` also
matches `/blog/hello.md`, and shadowing that one param value is the trade every
static asset makes.

The build prints one note listing every Markdown-capable page without a file and
why (`middleware decides`, `ISG route`, `/x.md already exists`, ...). On a
static export the note says the host answers `Accept: text/markdown` with HTML.

**Where it lives.** `planMarkdownFiles()` in
`packages/framework/src/markdown-files.ts` decides eligibility and collisions;
`pracht build` and the dev server both call it. `prerenderMarkdown()` in
`packages/framework/src/prerender.ts` replays each candidate; the server entry
exports it next to `prerenderApp` so the CLI uses the bundled module graph, and
a server bundle without it publishes no files. The dev server replays a planned
page on each `.md` request and answers the runtime 404 when it is withheld.
The headers rule, link injection, and writing live in
`packages/cli/src/markdown-files.ts` and `packages/cli/src/commands/build.ts`.
The request runtime imports none of it; the server bundle carries only
`prerenderMarkdown()`, a thin wrapper over `handlePrachtRequest()` that sits
beside `prerenderApp()`. With `llmsTxt` enabled the generator
adds one Markdown-link branch and the three-line `markdownFilePath()` helper
(`examples/cloudflare`'s `server.js` grew 88 bytes gzipped).

**Linking.** A page with a file carries
`<link rel="alternate" type="text/markdown" href="<base><path>.md">` in its
head. In an islands-navigation document the link carries the ownership marker,
so in-place navigation swaps it with the rest of the page head. A
full-hydration router does not manage document head links at all, so after a
client-side navigation the link still names the first page's file until the
next full load. llms.txt lists a page by its `.md` URL only when the caller
passes it: the build passes the files it wrote, so `generateLlmsTxt()` with no
arguments links no `.md` file.

**Dev.** `pracht dev` runs the same plan against the live graph: `/<path>.md`
answers the route's `markdown` export for exactly the planned pages (dynamic
params only from `getStaticPaths()`), and any other `.md` URL is answered by the
app's runtime — a route that matches it, or the runtime 404, as in production.
The dev llms.txt links the same list. Files already "in the output" are
`public/` files and content artifacts, which `@pracht/content` reports through
its Vite plugin's `api.listArtifactPaths()`. The plan is cached until a watched
file changes or the server module reloads; a route whose module or
`getStaticPaths()` throws is left out with a warning rather than turning `.md`
requests into 500s. Dev does not prerender, so it cannot apply the
`noindex`/`private` rule and does not send the page's headers on the file. The Cloudflare adapter's dev server (owned by the Cloudflare Vite plugin)
serves neither.

**Why default-on.** The rule elsewhere is that agent surface is opt-in. A route
that exports a static `markdown` string has already opted in to serving those
bytes to anyone who asks at its URL; the file serves the same bytes with the
same headers at a second URL. Apps with no such routes get no files and
byte-identical HTML. `pracht({ markdownFiles: false })` turns the files,
links, dev URLs, and llms.txt `.md` entries off for apps that want negotiation
only — to keep `.md` duplicates out of the deploy, for example. There is no
per-route switch: adding middleware or `markdown: true` already takes a route
out.

### What a loader can return

Route loader data travels to the browser in the hydration-state script,
route-state (`_data`) responses, static-export state files, and streamed
`defer()` chunks; shell loader data (`shellData`) travels in the first three
and in route-state error bodies. By default all of them carry plain
`JSON.stringify` output: a `Date` arrives as
its ISO string, a `Map` as `{}`, a class instance as its own enumerable
fields, and a function not at all. The component types still say `Date`,
because `LoaderData<typeof loader>` is the loader's return type, not its JSON
form.

`pracht({ client: { richData: true } })` switches all of them to one encoding,
defined in `src/route-data-codec.ts` (`encodeRouteData()` on the server,
`decodeRouteData()` in the browser). The option sets the
`__PRACHT_RICH_DATA__` define (`RICH_ROUTE_DATA` in the runtime) for the
client and server bundles alike, so both sides always agree on the wire format,
and a default build dead-code-eliminates the decoder. With it on, a value
arrives as the type the loader returned:

- JSON values: plain objects, arrays, strings, finite numbers, booleans, `null`
- `undefined` (object properties keep their key; array slots stay `undefined`)
- `NaN`, `Infinity`, `-Infinity`, `-0`, and `BigInt`
- `Date` (including an invalid one), `RegExp`, `URL`, `Map`, `Set`
- Shared references and cycles, with object identity preserved

The format is JSON with tagged arrays: a value JSON cannot represent becomes an
array whose first element starts with U+0000 (`["\u0000D", 1767225600000]`),
the first occurrence of a shared object is wrapped with an id, and later
occurrences point back at it. User strings that start with U+0000 are escaped,
so no object shape or key is reserved. JSON-only data is byte-identical to
`JSON.stringify`, and the client skips the decode walk when the payload holds
no `\u0000` escape. Decoding never evaluates code, and the inline-script
escaping (`<`, `>`, `&`, U+2028, U+2029) is unchanged.

An object with a `toJSON()` method is sent as its JSON representation, as with
`JSON.stringify`: each occurrence is converted separately, so it takes no part
in identity tracking, and it arrives as that representation, not as its class.
Anything else (functions, symbols, class instances, `Error`s, boxed primitives,
DOM nodes, an unresolved `defer()` marker inside a `Map`/`Set`) throws a
`TypeError` naming the route and the path (`data.user.save is a function`).
This check runs in development and production alike: the error takes the
normal route-error path (500, sanitized in production, reported to
`onRouteError`). A deferred value that fails to encode on a streaming route is
delivered to its boundary as an error instead. The server has already rendered
that boundary from the raw value by then, so its streamed HTML shows the
success state until the client hydrates the error; a client navigation to the
same route fails the whole route-state request instead.

Only data that ships is encoded. `hydration: "islands"` and `"none"` routes
emit no hydration state, so their loaders may return anything the component
can render on the server. Island props use their own JSON-only validation (see
[ISLANDS.md](ISLANDS.md)).

The decoder costs 272 bytes gzip on full-hydration routes when enabled (see
[PERFORMANCE.md](PERFORMANCE.md#rich-loader-data-is-opt-in)).

### LoaderArgs

| Field      | Type            | Description                                                   |
| ---------- | --------------- | ------------------------------------------------------------- |
| `request`  | `Request`       | The incoming Web Request                                      |
| `params`   | `RouteParams`   | Dynamic URL params (e.g. `{ slug: "hello" }`)                 |
| `context`  | `TContext`      | App-level context (from adapter's context factory)            |
| `signal`   | `AbortSignal`   | Aborts on client disconnect or `loaderTimeoutMs` expiry       |
| `url`      | `URL`           | Parsed URL                                                    |
| `route`    | `ResolvedRoute` | Matched route metadata                                        |
| `pathname` | `string`        | Matched pathname with the configured deployment base removed |
| `search`   | `unknown`       | Parsed search params: the route module's `search` schema output, or the raw query record |
| `root`     | `unknown`       | This request's [app root](#the-app-root) state, when the app has one |

`search` is set once per request, after middleware and before the loader, and
the same value reaches `head()` and `headers()`. Narrow it with
`LoaderArgs & SearchArgs<typeof search>`; a query the schema rejects answers
400 before the loader runs. See [ROUTING.md](ROUTING.md#search-params) for the
pipeline and the prerendering rules.

`signal` composes two independent reasons to stop: the request's own
`AbortSignal` (the client went away) and a server-side budget. The budget
defaults to 30 seconds and is set app-wide with `defineApp({ loaderTimeoutMs })`.
It is one budget per request (`createRequestBudget` in
`@pracht/capabilities/server/internal`, `capabilities/src/server/request-budget.ts`)
— the middleware chain, the loader, the not-found render that follows a thrown
`notFound()`, and any capability the request dispatches all share it, so a 404
page cannot mint itself a fresh 30 seconds on top of a loader that already
spent them. It lives in the capabilities package because core already imports
its request plumbing from there, and a standalone capability host needs the
same budget. The timer runs only while work can still read the signal: the
pipeline holds the budget until it has a response, a streamed document until
its body ends, each pending deferred field and each `waitUntil` promise until it
settles. `releaseBudgetWith` hands the pipeline's hold to an app-built body (a
proxied stream from a handler, loader, or middleware) through
`holdUntilBodySettles` until that body is read, errors, or is cancelled. A 5xx
response keeps the hold until the timer fires (`failureKeepsBudget`), so work a
failure abandoned (the sibling of a call that threw inside `Promise.all`) still
times out; a 4xx is a deliberate answer and releases. Neither applies when no
code read `signal`, because then there is no timer. When the last hold is
released the timer is cleared; a timer left to run out kept every finished
request's signal and listener closures reachable for the whole budget (about
2 KB per request, 22 KB with a listener). `bench/budget-probe.mjs` measures it.
The signal is composed by hand — one `AbortController`, a cancellable
`setTimeout`, and a listener on `request.signal` that stays wired for the
request's lifetime — because a static timeout signal cannot be cancelled and a
composite signal with a listener stays alive until a source aborts.
`request-budget-seam.test.ts` bans both helpers, any second budget, and a
hand-rolled `new AbortController()` aborted from a `setTimeout`, from
`framework/src`, `capabilities/src/server` and every adapter. Its one exception,
the signature-agent directory fetch, is cached across requests and so is not
request work.

Prerendering runs loaders through the same pipeline, so `loaderTimeoutMs`
bounds SSG/ISG builds too. A budget tuned down for an edge runtime fails the
build for any loader slower than it, and the build error names the route and
the budget.

`defineApp({ enforceLoaderTimeout: true })` makes the budget a response
deadline too: `renderPage` and `dispatchApi` race the middleware chain against
the signal (`untilAborted` in `runtime-request.ts`), so a loader, middleware,
or API handler that ignores `signal` cannot hold the response. Expiry takes the
same error path as a loader that rethrows the abort (a reported `TimeoutError`
and the error document), a disconnect answers 499, and a late result is
discarded with its body cancelled. It is opt-in because it changes what an app
whose loaders outlive the budget sends: without it the response waits for them,
as it always has. The error path and response finalization still await module
imports and app hooks such as `head()`, so `withDeadlineBackstop` in
`runtime.ts` races the whole dispatch too: if nothing has answered within
`min(loaderTimeoutMs, 1s)` of expiry it sends a plain 500 (499 for a client that
left) and discards the late result, cancelling its body whether it was returned
or thrown. An enforced API request whose client left answers 499 without an
`onApiError` report, matching pages. A decisive shell loader still waits for the
route loader to start, which includes `search` validation and module
resolution; the backstop bounds that wait. Server islands and a streamed body
after its first flush are outside the race; the stream already stops on the
signal.

The two abort reasons are distinguished when the request fails. A client
disconnect skips `onRouteError` and returns an empty 499 — reporting an
abandoned navigation would fill an app's error tracker with faults it cannot
act on — while a `TimeoutError` takes the normal error path. The composed
signal's reason names whichever source won the race, so a timeout followed by a
disconnect is still reported.

Only adapters that hand the runtime a live `Request` can supply the client's
half. Cloudflare, Netlify, and Vercel pass the platform request through;
`@pracht/adapter-node` builds one from `req`/`res` `close` events, using
`res.writableFinished` to tell an abandoned exchange from a completed one
(Node emits `close` for both). Static export has no live request.

`ApiRouteArgs` and `MiddlewareArgs` expose the same base-free `pathname`, so
route-aware server code does not need to strip the deployment base from
`url.pathname` itself.

### When loaders run

| Scenario          | Loader runs on                                                    |
| ----------------- | ----------------------------------------------------------------- |
| SSG build         | Build machine, once per path                                      |
| SSR request       | Server, every request                                             |
| ISG initial       | Build machine, then adapter runtime where supported              |
| SPA               | Server, during route-state fetches; initial HTML stays shell-only |
| Client navigation | Server (fetched as JSON via `x-pracht-route-state-request`)       |

Loaders **never** run in the browser. This keeps server secrets (DB connections,
API keys) safe.

For inline loaders, pracht also loads a client-transformed copy of the route
module in the browser. Server-only route exports such as `loader`, `head`,
`headers`, and `getStaticPaths` are omitted from that client module, along with
imports that were only referenced by those exports. This stripping happens as a
Vite 8 post-transform pass on Rolldown/Oxc ASTs so it still works after user
plugins turn Markdown/MDX or TypeScript route files into JavaScript.

Framework-generated route-state responses add `Vary: x-pracht-route-state-request`
so caches keep HTML and JSON variants separate. Those JSON responses also default
to `Cache-Control: no-store`.

Use `loaderCache` in route metadata when loader data can safely be reused by the
same browser:

```typescript
route("/settings", () => import("./routes/settings.tsx"), {
  render: "spa",
  loaderCache: 3600,
});
```

A positive integer sets `Cache-Control: private, max-age=<seconds>` on successful
route-state data responses. `loaderCache: false` and `loaderCache: 0` both produce
`no-store`, which also lets a route opt out of a group default. Redirects and error
responses remain `no-store`. If a loader returns a `Response` with an explicit
`Cache-Control` header, that header takes precedence over route metadata.

`loaderCache` is client-side browser caching only. It does not change ISG
`revalidate`, and the prefetcher's bounded 30-second in-memory cache remains
independent so an intent prefetch can still be consumed by the navigation that
immediately follows it. Explicit `useRevalidate()` calls bypass this browser
cache so user-triggered refreshes and post-mutation reloads still re-run the
loader.

For SPA routes, the initial HTML can still include the matched shell and an
optional shell `Loading` export so the page is not blank before the route-state
request resolves.

### Waterfall-free loading

Route loaders are the default home for the data a page needs to render. A
component that fetches in a mount effect or during render discovers that work
only after its code has loaded and rendered; a loader lets the framework start
it alongside the code. Three places schedule that, and each is pinned by a test
that holds the promises itself instead of measuring time:

| Where | What starts together | Prerequisite | Test |
| ----- | -------------------- | ------------ | ---- |
| Server, page and route-state requests | Route and shell module imports with the middleware chain; then the route and shell loaders with each other | Loaders wait for the whole middleware chain: it authorizes the request and writes the context they read. A chain that answers itself starts no loader. | `packages/framework/test/loader-scheduling.test.ts` |
| Client navigation (`navigate()`) | Route-state request, route chunk import, shell chunk import, all before the first `await` | A loader redirect is only known once its state arrives; the hop it causes starts all three together again | `packages/framework/test/router-waterfall.test.ts` |
| Client first load (`initClientRouter()`) | Route chunk and shell chunk imports; for an SPA document also its route-state request | None | same file |

Inside a loader the ordering is the app's: await a real prerequisite, then
`Promise.all` the calls that depend on it but not on each other. Nothing is
parallelized on the app's behalf, because the framework cannot tell an
independent call from one that needs the previous result.

**Retention is separate from scheduling.** A client navigation commits once:
after the route state, the route chunk, the shell chunk and (with a `search`
schema) the parsed query have all resolved. Until then the page being left
stays mounted, `useNavigation()` reports `loading`, and history is untouched.
One of them resolving is never treated as readiness, whichever order they
settle in, and a redirect hop keeps the same page up without dropping back to
`idle` in between. After the commit, suspension belongs to the route's own
`<Suspense>` boundaries: content behind a boundary may suspend more than once
(its code, then its data) and the fallback stays for all of it while the rest
of the page is untouched. Both halves are covered in `router-waterfall.test.ts`.
A suspension with no boundary above it is not recovered: the page stays
incomplete, and in development the router logs which page and how to fix it
(`router-suspension-diagnostic.test.ts`). Catching the promise in the
outermost error boundary and rendering again when it settles was tried and is
not a fix: it left a duplicated shell in the DOM. Recovering needs a real
Suspense-style boundary.

Prefetching runs the same operation earlier rather than a different one:
`prefetch()` and every link strategy call the router's module warm-up and
`prefetchRouteState()` together, and `navigate()` reads the module cache and the
route-state cache they filled, joining a prefetch that is still in flight.
Passive strategies (`viewport`, `render`) are capped at three concurrent
prefetches and skipped under Save-Data or a 2G connection.

Deliberately not built: a dev warning for late-discovered fetches, a ban on
component-level fetching, or another loading abstraction. `defer()` behind a
local boundary is the supported way to make content secondary.

### Shell loaders

A shell module can export its own `loader` for data every route under it shows.
It takes the same `LoaderArgs`, runs after middleware and concurrently with the
route loader, and its result travels as `shellData` next to `data` in the
hydration state and the route-state JSON. `useShellData()` reads it. Client
navigations inside the same shell reuse it (the request claims the shell with
`x-pracht-shell-data` and the server skips its loader); every revalidation path
re-runs it. Mechanics and render-mode behaviour live in
[ROUTING.md](ROUTING.md#shell-loaders).

### The app root

`defineApp({ root })` registers an optional module that renders above every
shell and is never remounted by the client router. It exists for app-wide
client infrastructure whose state must survive navigations, including ones
that switch shells — the first user is `@pracht/query`, whose browser
`QueryClient` would otherwise be recreated on every shell change. It is not a
data channel of its own: request-dependent data belongs in loaders (route or
shell), and `setup()` gets no request for that reason. Every export is
optional:

| Export | Runs | Does |
| --- | --- | --- |
| `setup({ isServer })` | once per server request, after middleware and before any loader; once at browser boot | creates the root state |
| `Root({ state, children })` | every render, server and browser | wraps the shell |
| `dehydrate(state)` | server, after a document render and after a route-state request's loaders | JSON snapshot for the browser; `undefined` sends nothing |
| `hydrate(state, snapshot)` | browser, before the first `hydrate()` and for every route-state response | merges the snapshot |

**Registration.** The manifest names the module, but `defineApp()` drops the
key at runtime: the manifest ships in every client bundle, so carrying `root`
would cost apps without one. The vite plugin reads it from the manifest source
instead (`plugin-app-root.ts`: the capability analyzer locates the
`defineApp({ … })` body, and Vite's `parseAst` reads its top-level
properties, so a nested `shells: { root }` is never mistaken for the
registration) and derives three things from that one read: the client
entry's static `import * as rootModule`, the server registry's single
`rootModules` entry, and the `__PRACHT_APP_ROOT__` define. A `root` value the
analyzer cannot read (a variable, shorthand) or a path that does not exist
fails the build. The pages router's synthesized manifest carries `root` for a
pages-root `_root.{ts,tsx,js,jsx}`, so both routers share the reader. The
optimize-deps scan also gets the root as an entry: a string ref gives Vite's
scanner no import to follow, and the client entry imports it eagerly.
`pracht inspect` reports the registered root and `pracht typegen` emits
`Register["root"]` as `RootState<typeof import("./root")>`, both read from
the registry keys.

**Browser copy.** `dehydrate` is the root's only server-only export. The
client module transform runs `stripServerOnlyExportsForClient(…, { appRoot:
true })` on every non-SSR transform of the registered root file, removing
`dehydrate` and pruning the bindings and imports only it referenced, as route
loaders are pruned. Route export names (`loader`, `head`, …) mean nothing in a
root and are kept. The file is matched by canonical path (`appRootFile` in
`index.ts`, resolved in `configResolved` and again whenever the client entry
is regenerated), not by a `?pracht-client` query: components import the root
for its context, and a query would hand the entry a second module instance
with a second context. A declarator that binds `dehydrate` beside other names
— `export const { setup, Root, dehydrate, hydrate } = createQueryRoot()` —
is kept whole, because the browser needs those bindings and its initializer
ships for them anyway; `export *` is kept too. A server-only dependency
therefore stays out of the browser only when it reaches `dehydrate` through
its own function, variable, or named re-export. The match is on the exported
name, so `export { dehydrate as hydrate }` keeps `hydrate`. A destructuring
declarator survives while any name it binds is still exported or used. When
retained code still references the removed `dehydrate` (`hydrate` calls it,
`export default dehydrate`, `{ dehydrate }` in a kept object), the root ships
unstripped instead of throwing in the browser.

**Server** (`runtime-root.ts`): `setup()` runs once per request context,
cached in a `WeakMap` keyed by it, so a `notFound()` re-render reuses the same
state. It runs at the top of the page terminal — after middleware, before any
loader — so a request middleware answers never creates a root, and every
loader of the request (the route loader and, with shell loaders, the shell's)
reads the same `args.root`. The error path creates it too when middleware
failed first, so error documents render inside `Root`. The module itself is
not cached beyond the module system, so a dev edit applies on the next
request. `Root` is placed between `PrachtRuntimeProvider` and the shell in
every server tree — full documents, streaming documents, SPA loading shells,
and route/shell `ErrorBoundary` documents — matching where the client router
renders it, so hydration sees the same tree.

`dehydrate()` output lands in `PrachtHydrationState.root` and in the
route-state JSON body's `root` field. Buffered documents take the snapshot
after the render, so queries a component started while rendering are
included. Streaming documents commit the hydration state before the shell
renders, so their snapshot holds only what the loaders produced. Static
exports get it for free: their route-state files are the live endpoint's JSON
bodies.

**Browser**: `router.ts` calls `setup()` once, hydrates the initial snapshot,
and installs the root's `hydrate()` as the route-state snapshot handler in
`runtime-client-fetch.ts`. Every route-state fetch — navigation, prefetch,
revalidation, SPA boot — goes through `fetchPrachtRouteState()`, which hands
the snapshot over before returning the data, so the state is updated before
the route that needs it commits. Islands routes never run the client router
and so never render the root in the browser. To keep the server render
honest about that, an islands-mode render wraps `Root` in a class that reads
the legacy context map (`this.context` without a `contextType`) above and
below it; the entries `Root` changed travel down in `IslandRootContextReset`,
and `IslandBoundary` wraps each island in a class whose `getChildContext()`
puts the outer values back. An island that reads what `Root` provides
therefore fails during SSR, where that class's `componentDidCatch` rethrows
the error with the island's name, instead of at hydration. Route components
and shells on islands and `none` routes still render inside `Root`, and so do
the children a page passes into an island: they stay server HTML in the
browser, so `IslandBoundary` takes the root's entries from its own legacy
context and restores them around the slot content (`IslandRootRestore`).

The plugin defines `__PRACHT_APP_ROOT__` false for a build that registers no
root, which folds away the router and fetch wiring; dev keeps it on so a root
registered while the server runs is picked up.

Known edges, by design:

- A snapshot is applied when its route-state response arrives, not when the
  route commits: a prefetch the user never follows, or a navigation that a
  later one supersedes, still hydrates. `@pracht/query` is unaffected because
  TanStack's `hydrate()` never replaces a newer cache entry with an older one.
- After a successful non-`read` capability call, the route revalidation
  carries fresh query snapshots and `@pracht/query` also invalidates every
  query, so an active query the loader prefetches is fetched twice (server and
  browser). Deduplicating needs a signal that the revalidation's snapshot has
  landed (or a way to tell that a query will be in it), which the root API
  deliberately does not expose; invalidating without refetching instead would
  leave client-only queries stale on screen.
- SSG/ISG snapshots carry the render time as `dataUpdatedAt`, so with
  `@pracht/query` the browser refetches them once they are older than
  `staleTime`.
- On streaming routes, a query read with `useSuspenseQuery` that the loader
  did not await is not in the snapshot. Inside a `<Suspense>` boundary it hits
  the same stream-swap/hydration race as any non-`defer()` suspension; outside
  one the streaming render fails.
- A `hydrate()` that throws on the initial snapshot aborts the client boot
  (route-state responses catch and log it). A server `setup()` that throws, or
  a root module that fails to load, renders the error document without `Root`
  and reaches `onRouteError` with `rootFile` set, which the request log line
  and the dev overlay name instead of the route file.

### Deferred values — `defer()` and `use()`

A loader that awaits everything is only as fast as its slowest call. Wrap the
slow fields in `defer()` to keep them out of that critical path:

```typescript
import { defer } from "@pracht/core";
import type { LoaderArgs } from "@pracht/core";

export async function loader({ params }: LoaderArgs) {
  const reviews = defer(getReviews(params.id));
  return {
    product: await getProduct(params.id), // overlaps with reviews
    reviews,
  };
}
```

The marker sits on the value, not around the return, so the object keeps its
shape and the type records exactly which fields defer. A route that never calls
`defer()` behaves and serializes exactly as before.

Read a deferred value with `use()` inside a `<Suspense>` boundary:

```tsx
import { Suspense, use } from "@pracht/core";
import type { Deferred, RouteComponentProps } from "@pracht/core";

export default function Product({ data }: RouteComponentProps<typeof loader>) {
  return (
    <article>
      <h1>{data.product.name}</h1>
      <Suspense fallback={<ReviewsSkeleton />}>
        <Reviews reviews={data.reviews} />
      </Suspense>
    </article>
  );
}

function Reviews({ reviews }: { reviews: Deferred<Review[]> }) {
  const list = use(reviews);
  return <ul>{list.map((r) => <li key={r.id}>{r.body}</li>)}</ul>;
}
```

`Deferred<T>` is preserved in the loader data type, so passing `data.reviews`
where `Review[]` is expected is a compile error — reading it goes through
`use()`. Boundaries are always explicit; pracht never auto-wraps a component.

`defer()` accepts a promise, or a function returning one when the work should
not start until something reads the value. The call is memoized, so two reads
of the same deferred value never do the work twice.

#### What defers, and when

By default every render mode resolves deferred values before the response is
written. Even then `defer()` earns its keep: independent deferred fields
resolve concurrently rather than in series, so two 300 ms calls cost 300 ms,
not 600 ms.

Add `streaming: true` to an `ssr` route and the shell is flushed before those
values settle — see [Streaming the document](#streaming-the-document). The same
component works either way, because `use()` accepts a settled value, a deferred
one, or a bare promise.

`ssg` and `isg` always resolve everything: those modes write files, a file
cannot stream, and shipping fallback markup as permanent static output would be
a correctness bug. Client navigation fetches route state as JSON, which also
resolves everything today.

#### Streaming the document

By default a deferred value still resolves before the response is written — the
gain is concurrency, not an earlier first byte. Opt a route into streaming to
get the earlier first byte too:

```typescript
route("/product/:id", () => import("./routes/product.tsx"), {
  render: "ssr",
  streaming: true,
});
```

Pages routes opt in with `export const STREAMING = true`; the effective render
mode must be `ssr` and hydration must be `full`.

`streaming` is also a group option, so a whole section can opt in at once.

The browser revives streamed `defer()` values during hydration only in builds
that may stream: the plugin sets the build-only `__PRACHT_STREAMING__` define
to `false` when no manifest module mentions `streaming` (and the manifest
imports nothing but local modules and `@pracht/*`), or when no pages route
exports `STREAMING`, and the hydration path drops that code. Dev keeps it on.

With it on, the response is written in this order:

1. The document head and the opening `<div id="pracht-root">`, followed by the
   shell: the tree with every unresolved `<Suspense>` boundary showing its
   fallback. The renderer prepares that shell before committing the response,
   so a shell failure can still produce a normal error document; stylesheet and
   preload tags still reach the browser before deferred loader work completes.
2. The hydration state and defer-channel bootstrap. Exact deferred locations
   travel as framework metadata beside the user-owned loader data, so no user
   object shape or property name is reserved by the wire format. On Preact 11
   the client entry follows as `<script type="module" async>`, so the shell
   hydrates while boundaries are still streaming.
3. Each deferred value as it settles — the resolved markup from the renderer,
   plus a small script carrying the data (serialized like the hydration
   state) so the client has it too.
4. `</body></html>`, preceded on Preact 10 by the client entry. The entry is
   preloaded with the document assets either way.

The entry's placement follows the Preact runtime the server renders with,
probed from the shape of a `Component` instance. Preact 11 resumes a suspended
boundary by re-scanning the DOM between its `$s` markers, so it can start
before a boundary's markup has arrived. Preact 10 keeps references to the
fallback nodes the renderer later replaces, so it must not start until every
boundary has been swapped in.

Early hydration still has to keep a boundary from resuming against its
fallback: the renderer swaps a boundary's markup into place in an animation
frame, and the value that unblocks it can arrive first.
`streamed-document.ts` holds every resume until `DOMContentLoaded` plus one
frame, by which time every swap has run. Streamed `r`/`e` deliveries wait on
it in the defer registry (so `use()` cannot read a settled value
synchronously either), and the hydration suspension handler hands Suspense a
gated promise for lazy imports. Once the document is complete the gate is a
no-op, which is why the Preact 10 placement is unaffected. The visible effect:
the shell is interactive almost immediately, boundary markup appears as it
streams, and boundaries become interactive when the document ends. A
component's `useIsHydrated()` turns `true` after that component hydrates, so
shell components report it early; `onHydrationComplete()` still waits for every
boundary. Two boundaries often resume in separate commits after one gate, so
`hydration-suspense.ts` ends a hydration suspension when its component renders
again (or unmounts), not when its promise settles; otherwise the first commit
flips the flag and the second boundary's `useIsHydrated()` starts `true`
against server markup rendered `false`, an attribute hydration never patches.

The renderer's `<preact-island>` element schedules its swap from
`connectedCallback`, which fires at the start tag. Chromium can yield to a frame
before parsing the island's children, and the swap then moves nothing: the
markup is lost and hydration renders the boundary from scratch with a mismatch.
A live page paints far more often during the stream, which made this common.
`runtime-stream.ts` therefore writes a script before the renderer's bootstrap
that replaces the element's `connectedCallback` while `customElements.define`
runs (lifecycle callbacks are read once, at definition), and appends
`__PRACHT_ISLAND__(document.currentScript)` after every island chunk. A script
only runs once the parser has finished the element before it, so the original
callback, and its frame-delayed swap, starts with the island complete.

The renderer cannot be trusted with shell errors. It renders the children of
a class error boundary without its streaming state, so a `<Suspense>` under an
`<ErrorBoundary>` throws its promise to the top. And a shell that throws after
one boundary suspended errors the renderer's stream while that boundary is
pending; when it settles the renderer writes into the errored stream from a
promise nobody observes, which ends a Node process. `streamed-shell.ts`
therefore catches errors itself while the shell renders (synchronously, inside
`renderToReadableStream()`), through Preact's `options.__e` hook, which the
renderer calls for every component that throws. During that render an
`ErrorBoundary` instance drops its `componentDidCatch` and renders its children
into a catch slot followed by a fallback slot. The hook rethrows an error up to
the nearest slot and records it there, and the fallback slot renders the
boundary's fallback. The shell root is a slot too, which also catches a promise
thrown outside every `<Suspense>`. A root error is thrown from
`streamingHtmlResponse()` so the caller renders the normal error document, and
the renderer's stream is drained in the background so boundaries that already
suspended write into an open stream. Deferred values collected by
`serializeDeferred()` are observed as they are created, because the stream
subscribes to them only after the first flush.

Streaming is rejected at manifest-resolution time for any other combination:
`ssg` and `isg` write files, and a `hydration` other than `"full"` ships no
client runtime to resume a boundary with.

Streaming requires `preact-render-to-string` 6.7 or newer. That release uses
the marker protocol Preact 11 expects when hydrating streamed Suspense
boundaries; `@pracht/core` declares the matching peer range.

Development uses the same streaming path: Vite transforms the document prefix
before it is committed, then forwards the remaining renderer and deferred-data
chunks without buffering them.

##### What changes when a route streams

- **A deferred rejection no longer fails the response.** Before the first flush
  a failure still produces a normal error document. After it, the status is
  already sent, so a rejection is delivered on the defer channel and surfaces
  where the value is read — the route or shell `ErrorBoundary` export renders,
  or a nearer standalone `<ErrorBoundary>` can recover only that subtree. The
  response stays `200`. Unexpected server errors keep the same production
  sanitization as buffered route errors; `debugErrors` only exposes their
  details outside production.
- **`<Script strategy="beforeHydration">` is emitted in place** rather than
  hoisted into `<head>`, which has already been written. A script in the shell
  is parsed before the entry; one inside a deferred subtree runs when that
  subtree is parsed, and the subtree only hydrates once the document is
  complete, so the guarantee holds for the subtree that renders it.
- **`Server-Timing` render totals are less meaningful**, since the render is no
  longer over when the response is returned.
- **The client must reach the end of the document** to receive every deferred
  value. A boundary whose data never arrives keeps showing its fallback.

##### Content-Security-Policy

A streamed document carries executable inline scripts: the defer shim, one
script per settled deferred value, the renderer's boundary-swap bootstrap with
the island swap patch before it, and one swap trigger per boundary.
All of them take `head.scriptNonce` (see [CSP.md](CSP.md)); the renderer's
bootstrap gets it by rewriting its opening tag, since the renderer has no nonce
option. Non-streaming routes emit none of these.

#### Rules

- **A deferred value may not redirect, throw `PrachtHttpError`, or set response
  status or headers.** By the time it settles, the response status and headers
  are already decided. Auth checks belong in middleware or in the awaited part
  of the loader — which is the existing pracht convention.
- **`head()` and `headers()` cannot depend on deferred fields.** On a streaming
  route they run before deferred work settles and receive the same `Deferred`
  markers as the component; their argument types preserve those markers so an
  accidental direct read is a type error. Keep values needed for metadata,
  status, or cache headers in the awaited part of the loader.
- **On Preact 10, a `<Suspense>` boundary that suspends must resolve to exactly
  one DOM element** — not `null`, not a multi-child fragment. This constraint
  goes away with Preact 11's hydration rework. Pracht's development diagnostic
  enforces the single-node rule only when the active Preact runtime is 10.x.
- Pass the un-awaited call. `defer(await getReviews(id))` throws, because it
  defeats the point silently.
- Return the marker from an enumerable data property. A deferred value hidden
  behind a getter cannot be discovered without eagerly invoking every loader
  getter, so it throws if it reaches serialization unresolved.

### Redirecting from a loader

A loader can answer with a `Response` instead of data — most often a redirect.
`return` it or `throw` it; both take the same path:

```typescript
import { redirect, type LoaderArgs } from "@pracht/core";

export async function loader({ request, context }: LoaderArgs) {
  const session = await getSession(request);
  if (!session) return redirect("/login", { request });
  return { user: session.user };
}
```

Throwing is what makes an auth gate composable: the decision can live in a
shared helper, and the caller cannot forget to propagate it.

```typescript
// src/server/auth.ts
export async function requireUser(request: Request) {
  const session = await getSession(request);
  if (!session) throw redirect("/login", { request });
  return session.user;
}

// src/routes/dashboard.tsx — no `if` at the call site, and no way to
// accidentally continue with an unauthenticated user.
export async function loader({ request }: LoaderArgs) {
  const user = await requireUser(request);
  return { projects: await listProjects(user.id) };
}
```

`redirect()` validates the target's scheme and rejects CR/LF injection.
Cross-origin targets are allowed — OAuth and SSO need them — so if the target
comes from user input (a `?redirect=` parameter), check it against your own
allowlist first. See the `audit-redirects` skill.

A thrown `Response` is the answer, so it is sent as-is: it does **not** render
an `ErrorBoundary`, and a thrown 404 does not render the
[`notFound` page](#custom-404-pages). Use `throw notFound()` and
`throw new PrachtHttpError(...)` when you want those; a thrown `Response` is
for when you have already decided what the response is.

| Surface | How to short-circuit |
| --- | --- |
| Route loader | `return` or `throw` a `Response` |
| API route handler | `return` or `throw` a `Response` |
| Middleware | `return` a `Response` (that is already its return type) |
| Capability `run()` | Neither — dispatch always answers with the `{ ok, data }` envelope. Gate the capability in its named middleware instead. |

### Error handling

Throw `PrachtHttpError` for structured error responses:

```typescript
import { PrachtHttpError } from "@pracht/core";

export async function loader({ params }: LoaderArgs) {
  const post = await getPost(params.slug);
  if (!post) throw new PrachtHttpError(404, "Post not found");
  return { post };
}
```

If the route defines an `ErrorBoundary`, it catches the error and renders
the fallback UI. Otherwise, the sanitized framework/global handler responds.

#### ErrorBoundary

Export an `ErrorBoundary` from any route module to catch errors from its loader
or component:

```typescript
import type { ErrorBoundaryProps } from "@pracht/core";

export function ErrorBoundary({ error }: ErrorBoundaryProps) {
  return (
    <div>
      <h1>{error.status ?? 500}</h1>
      <p>{error.message}</p>
    </div>
  );
}
```

Error boundaries compose: a route boundary catches route-level errors, while
a shell boundary catches errors from any route inside that shell. If a route
has no boundary, the error bubbles up to the shell, then to the global handler.
On the client, the router wraps the whole tree, outside the app `Root`, in
`NavigationErrorBoundary`, so it sees only errors that every app boundary
(route, shell, or a `<ErrorBoundary>` in `Root`) let through. It acts only on a
render or layout-effect error thrown while a client navigation commits
(`afterCommitCallback` still pending): it reports the error with
`reportError()`, renders nothing for that route version, and reloads the
document, which the server renders or answers with its error page. Errors
during any later update propagate as before, so the reload cannot loop. One
that escapes the initial `hydrate()` call (synchronously, so a Suspense
boundary resolving later is not covered) would leave `#pracht-root` empty,
because Preact removes the DOM it had not claimed yet: `initClientRouter`
snapshots `root.innerHTML` before hydrating, puts it back, reports the error
(`reportError()`, plus an explanatory `console.error` in dev) and returns
without installing the router, so links and forms work as plain HTML. A static host's SPA-fallback boot is excluded (a reload would serve the
same fallback), and the wrapper is unkeyed and clears on the next route version
(a cancelled `beforeunload` leaves the page usable).

404s take a different path when the app declares a
[`notFound` page](#custom-404-pages): a route boundary still wins, but the
not-found page takes over from there instead of the shell boundary. "Not
found" is an outcome, not a failure.

A query rejected by the route's `search` schema reaches the boundary as a 400
whose `error.issues` holds the normalized validation issues (`in: "query"`),
both from the server and on client navigation.

#### Custom 404 pages

Declare one page for "this URL has no content" and pracht uses it for both
ways that happens — an unmatched URL, and a loader that cannot find what it
was asked for:

```typescript
// src/routes.ts
export const app = defineApp({
  shells: { public: () => import("./shells/public.tsx") },
  notFound: {
    component: () => import("./routes/not-found.tsx"),
    shell: "public",
  },
  routes: [
    // ... your routes
  ],
});
```

```tsx
// src/routes/not-found.tsx
import { useLocation } from "@pracht/core";

export function Component() {
  const location = useLocation();

  return (
    <div>
      <h1>404</h1>
      <p>No page lives at {location.pathname}.</p>
      <a href="/">Go home</a>
    </div>
  );
}
```

Inside a loader or middleware, `throw notFound()` — sugar for
`new PrachtHttpError(404, message)`:

```typescript
import { notFound } from "@pracht/core";

export async function loader({ params }: LoaderArgs) {
  const post = await getPost(params.slug);
  if (!post) throw notFound("Post not found");
  return { post };
}
```

The response is the `notFound` page with a 404 status — unless the route
module exports its own `ErrorBoundary`, which stays the most specific handler
and wins for that route. Shell-level error boundaries do not intercept 404s
once `notFound` is configured; keep them for real failures.

`notFound` is deliberately *not* a route: it never matches a URL, so it cannot
shadow static assets the way a trailing `route("/*", ...)` does. See
[ROUTING.md](ROUTING.md#not-found-page) for the full configuration and the
exact matrix of when it renders.

During a client-side navigation to a route whose loader throws a 404, the
router falls back to a full document load so the server can render the
not-found page with the correct status.

#### Error sanitization

Unexpected 5xx errors are sanitized by default in both SSR HTML and
`x-pracht-route-state-request` JSON responses, including the hydration payload.
Throw `PrachtHttpError` for expected client-facing failures; 4xx messages stay
intact. If you need raw server error details while debugging, pass
`debugErrors: true` to `handlePrachtRequest()`. For safety, `debugErrors` is
ignored when `NODE_ENV=production`. When debug errors are enabled outside
production, serialized route and API failures also include `error.diagnostics`
with framework metadata such as `phase`, `routeId`, `routePath`, `routeFile`,
`loaderFile`, `shellFile`, `middlewareFiles`, and `status`.

#### Dev error overlay

In dev, server errors render pracht's full-page error overlay instead of a
bare 500 — middleware, loader, and render failures alike, including the
compiler diagnostic you get from a syntax error in a route file. Terminal
colour codes are stripped, so a colourized `[PARSE_ERROR]` frame reads as
source rather than as escape sequences. Stack frames from your app code (and
the reported file path) are clickable — they open the file at the exact line
and column in your editor through Vite's built-in `/__open-in-editor`
endpoint. Frames from `node_modules` and Node internals are de-emphasized.
The overlay also names the failing `phase` and links the route, loader, and
shell modules involved. Saving a fix reloads the overlay for both ordinary
client HMR updates and server-only full reloads.

Two failures deliberately keep their own response: a route or shell that
declares an `ErrorBoundary` renders that boundary (it is your app's error
UI, and dev must not hide it even when custom shell headers override its
content type), and `x-pracht-route-state-request` failures stay JSON for the
client router. Overlay responses keep the dev `Server-Timing` phase durations,
and a separately wired loader remains linked even when its module fails during
import.

Manifest wiring mistakes fail loudly with a "did you mean" hint. Referencing
an unregistered shell or middleware name (including `api.middleware`) throws
during `resolveApp()`, and unknown route ids throw from `href()`/`<Link route>`:

```
Unknown shell "pubic" for route "/". Did you mean "public"? Registered shells: public, app.
Unknown middleware "auht" for route "/admin". Did you mean "auth"? Registered middleware: auth, logging.
Unknown pracht route id "prduct". Did you mean "product"? Registered route ids: home, product, docs.
```

These messages flow into the dev error overlay as soon as the dev server
loads the manifest.

---

## Head Metadata

The `head` export controls `<head>` content per route:

```typescript
export function head({ data }: HeadArgs<typeof loader>) {
  return {
    title: `${data.post.title} — My Blog`,
    meta: [
      { name: "description", content: data.post.excerpt },
      { property: "og:title", content: data.post.title },
    ],
    link: [{ rel: "canonical", href: `https://example.com/blog/${data.post.slug}` }],
  };
}
```

Head metadata merges with the shell's head. Route-level values override shell
values for `title`. Arrays (`meta`, `link`, `script`, `fonts`) are
concatenated.

### Fonts

Self-hosted fonts registered with `defineFont()` go in the `fonts` array; the
head renderer expands them into preload links plus one inline `<style>` with
the `@font-face` rules, deduped across shell and route contributions:

```typescript
import { defineFont } from "@pracht/core";
import interUrl from "./fonts/inter-latin.woff2?url&no-inline";

const inter = defineFont({
  family: "Inter",
  src: interUrl,
  weight: "100 900",
  fallbacks: ["Arial", "sans-serif"],
});

export function head() {
  return { title: "My Site", fonts: [inter] };
}
```

Source-directory imports let Vite emit a content-hashed asset and apply the
deploy base. `?url&no-inline` prevents small fonts from becoming data URLs,
so preload links and `@font-face` share the emitted file. The font helper
uses the supplied URL unchanged; it does not emit files or calculate fallback
metrics. Files served from `public/` retain stable names and need cache
revalidation if their bytes can change.

Use `inter.className`, `inter.style`, or `inter.fontFamily` in components. See
the Fonts page in the docs site
([examples/docs/src/routes/docs/fonts.md](../examples/docs/src/routes/docs/fonts.md))
for the full option reference, client-navigation behavior, CSP nonce support,
and fallback metric guidance.

### SEO & Open Graph

Use the `meta` array to set Open Graph and other SEO tags. The `head` export
has full access to loader data, so these can be dynamic per page:

```typescript
export function head({ data }: HeadArgs<typeof loader>) {
  return {
    title: `${data.product.name} — My Store`,
    meta: [
      { name: "description", content: data.product.description },
      // Open Graph
      { property: "og:title", content: data.product.name },
      { property: "og:description", content: data.product.description },
      { property: "og:image", content: data.product.imageUrl },
      { property: "og:type", content: "product" },
      { property: "og:url", content: `https://mystore.com/products/${data.product.slug}` },
      // Twitter Card
      { name: "twitter:card", content: "summary_large_image" },
      { name: "twitter:title", content: data.product.name },
      { name: "twitter:description", content: data.product.description },
      { name: "twitter:image", content: data.product.imageUrl },
    ],
    link: [
      { rel: "canonical", href: `https://mystore.com/products/${data.product.slug}` },
    ],
  };
}
```

### Structured data (JSON-LD)

For structured data, include a `script` entry with `type: "application/ld+json"`:

```typescript
export function head({ data }: HeadArgs<typeof loader>) {
  return {
    title: data.article.title,
    meta: [
      { property: "og:type", content: "article" },
      { property: "og:title", content: data.article.title },
    ],
    script: [
      {
        type: "application/ld+json",
        children: JSON.stringify({
          "@context": "https://schema.org",
          "@type": "Article",
          headline: data.article.title,
          datePublished: data.article.publishedAt,
          author: { "@type": "Person", name: data.article.author },
        }),
      },
    ],
  };
}
```

### Shell-level defaults

Shells can also export `head` to set site-wide defaults. Route-level `title`
overrides the shell's `title`; `meta` and `link` arrays are concatenated:

```typescript
// src/shells/public.tsx
export function head() {
  return {
    title: "My Site",
    meta: [
      { name: "description", content: "Default site description" },
      { property: "og:site_name", content: "My Site" },
    ],
    link: [
      { rel: "icon", href: "/favicon.svg" },
    ],
  };
}
```

### Third-party scripts — `<Script>`

For scripts that need loading-strategy control (analytics, chat widgets, ad
tags), use the `<Script>` component inside route or shell components instead of
a hand-written `head()` `script[]` entry:

```tsx
import { Script } from "@pracht/core";

export function Component() {
  return (
    <section>
      {/* Emitted into the SSR <head>, runs before hydration */}
      <Script strategy="beforeHydration" id="consent">
        {"window.consentDefaults = { analytics: false };"}
      </Script>
      {/* Default: injected once hydration completes */}
      <Script src="https://example.com/analytics.js" />
      {/* Injected in requestIdleCallback */}
      <Script strategy="idle" src="https://example.com/chat-widget.js" />
      {/* Injected when the placeholder scrolls into view */}
      <Script strategy="visible" src="https://example.com/comments.js" />
    </section>
  );
}
```

| Strategy                    | When the script loads                                        |
| --------------------------- | ------------------------------------------------------------ |
| `"beforeHydration"`         | Emitted into the document `<head>` during SSR, like `head()` scripts |
| `"afterHydration"` _(default)_ | Injected after hydration, including Suspense, completes    |
| `"idle"`                    | Injected in `requestIdleCallback` (setTimeout fallback)      |
| `"visible"`                 | Injected when its placeholder enters the viewport            |

Props: `src`, `id`, `async`, `defer`, `type`, `nonce`, `integrity`,
`crossorigin`, `referrerpolicy`, client-only `onLoad`/`onError`, and inline
string children as an alternative to `src`. Attributes pass through the same
allowlist as `head()` scripts — `on*` attributes never reach SSR HTML.

A script identified by `id`, `src`, or its inline content is never injected
twice: dedupe spans re-renders, client-side navigations, `head()` entries, and
tags the server already emitted. Constraints to know:

- `"beforeHydration"` only applies to server-rendered documents. When such a
  component first mounts via a client-side navigation, the script is injected
  immediately instead (with a dev warning).
- On `hydration: "none"` routes no client JavaScript ships, so only
  `"beforeHydration"` can run; client strategies warn in dev and do nothing.
- On `hydration: "islands"` routes, client strategies run for `<Script>`
  usages inside islands (they hydrate); `"beforeHydration"` works anywhere on
  the page. A client strategy outside an island can never run and warns in
  dev.
- Inline JavaScript children preserve string, regex, and comparison semantics
  while HTML parser breakout sequences (`</script`, `<script`, `<!--`) are
  neutralized. JSON script types (e.g. `type="application/ld+json"`) get full
  JSON-safe `\uXXXX` escaping instead.

---

## Document Headers

The `headers` export controls HTTP headers for the route's document response.
It receives the same data-aware arguments as `head`:

```typescript
export function headers({ data }: HeadersArgs<typeof loader>) {
  return {
    "content-security-policy": `default-src 'self'; img-src 'self' ${data.cdnOrigin}`,
  };
}
```

Headers merge with the shell's `headers` export. Route-level headers override
shell headers with the same name. They apply to HTML document responses,
including prerendered SSG/ISG HTML, but not API routes or route-state JSON
fetches.

SSG/ISG document headers are written into the prerender header manifest so
adapters can replay them for static HTML. Pracht rejects dangerous headers such
as `Set-Cookie`, `Authorization`, `Proxy-Authenticate`, `WWW-Authenticate`, and
secret-shaped custom `x-*` headers during SSG/ISG prerendering because those
values would become public static output or be replayed across visitors. Use API
routes, middleware `Response`s, or SSR-only routes for cookies and
authentication headers.

See [docs/CSP.md](CSP.md) for a Content Security Policy recipe.

---

## Client Hooks

### `useRouteData()`

Access the current route's loader data reactively. Updates on navigation and
revalidation.

If your project runs `pracht typegen`, pass the route id and the data type is
inferred from that route's loader — no generic needed:

```typescript
export function Component() {
  const data = useRouteData("dashboard");
  // data is typed as the awaited return type of the dashboard route's loader
  return <span>{data.user.name}</span>;
}
```

Route ids autocomplete against the generated route map. The generated
declaration points at the route module (or the separate loader module wired via
the manifest), so changing a loader's return type flows through without
re-running typegen; only adding, removing, or renaming routes requires a
regeneration. Routes without a loader type their data as `undefined`.

The runtime holds one route's data, so the id is a typing shortcut rather than
a lookup — but it is honoured: `useRouteData(id)` throws when `id` is not the
active route, instead of returning another route's data under the requested
route's type. Reading data across routes means passing it down as a prop.

For projects that do not run typegen, pass the loader type explicitly as a
generic instead:

```typescript
export function Component() {
  const data = useRouteData<typeof loader>();
  return <span>{data.user.name}</span>;
}
```

### `useShellData()`

Read the loader data of the shell the active route renders under, from the
shell or from any route inside it:

```typescript
const shell = useShellData("app"); // typed from the app shell's loader via typegen
const same = useShellData<typeof loader>(); // without typegen
```

`pracht typegen` registers every shell a route renders under on
`Register["shells"]`, so the shell name autocompletes and types the result.
Like `useRouteData(id)`, the name is honoured: naming a shell the active route
does not render under throws. The result is typed `| undefined` because it is
`undefined` whenever the shell renders without its data — no loader, the SPA
loading state, or an error boundary after the shell loader failed.

### `useSearchParams()`

Read the current query string as a reactive, read-only `URLSearchParams` view:

```typescript
import { useSearchParams } from "@pracht/core";

export function Component() {
  const searchParams = useSearchParams();
  return <p>Language: {searchParams.get("lang") ?? "en"}</p>;
}
```

The hook updates after client navigation. An SSG page's hydration render uses
the build-time query stored in its prerendered route state, keeping the client
tree identical to the static HTML. After hydration completes, the hook updates
from the visitor's browser URL, so a direct visit such as `/?lang=zh` re-renders
with `lang=zh` without causing a hydration mismatch. Use `useIsHydrated()` or
stable fallback UI when query-dependent markup should not visibly change after
hydration.

Changing the returned object is intentionally unsupported (the mutators throw);
`useSetSearchParams()` returns a stable module-level setter that builds the new
query (string, `URLSearchParams`, record with array values repeated, or a
function of a copy of `window.location.search`) and navigates to the current
URL with that query through `window.__PRACHT_NAVIGATE__`
with `{ replace, preserveScroll }`, or as a document navigation when the page
has no client router. The hash is dropped. A `GET` `<Form clientNavigation>`
does the same for a form, building the URL the browser would: the action
resolved against `document.baseURI` (none means the page), its fragment kept,
its query replaced by the fields with files sent by name and CRLF line breaks.
Without the prop, for a cross-origin action, or with a `target`/`formtarget`
other than `_self`, it stays a native submission. Both pass the router an
absolute URL, and the router hands any path beginning with `//` to the browser
as a document navigation, since reusing it as a relative URL would name
another host. SSG loader data
remains build-time data and is not rerun for the visitor query. Use SSR when query parameters must affect
server-loaded data or the initial HTML.

### `useSearch()`

Read the active route's parsed search params — the output of its `search`
schema, or the raw query record (`Record<string, string | string[]>`) when it
declares none:

```typescript
import { useSearch } from "@pracht/core";

export function Component() {
  const { page } = useSearch("products"); // typed by `pracht typegen`
  return <p>Page {page}</p>;
}
```

As with `useRouteData()`, the route id is a typing shortcut that must name the
active route. The value follows the same hydration rule as `useSearchParams()`:
an SSG page hydrates with the build-time (empty) query and re-parses the
visitor's query afterwards.

### `useRevalidate()`

Imperatively re-run the current route's loader, and its shell's:

```typescript
export function Component() {
  const revalidate = useRevalidate();
  return <button onClick={() => revalidate()}>Refresh</button>;
}
```

Every revalidation path goes through `revalidateRouteData()`, which numbers the
requests it starts per runtime value (a `WeakMap`, so the capability listener's
refresh of every mounted runtime does not cross-supersede). Only the latest
request for a runtime commits data, fonts, shell data, the server-island refresh,
or a redirect. A superseded one still resolves with what it fetched (or throws
its error) for its own caller. Requests are not aborted.

### `useNavigation()`

Reactive pending state for the current client navigation or `<Form>`
submission:

```typescript
import { useNavigation } from "@pracht/core";

const navigation = useNavigation();
// { state: "idle" }
// { state: "loading", location }             — a navigation is fetching/committing
// { state: "submitting", location, formData } — a <Form> submission is in flight
```

- `state` — `"idle"`, `"loading"`, or `"submitting"`.
- `location` — the target `{ pathname, search, hash, href }` while not idle.
- `formData` — the submitted `FormData` while a `<Form>` submission is pending.

The hook updates through the router's full lifecycle: navigation start →
route-state fetch → DOM commit → idle. During SSR it always returns
`{ state: "idle" }`.

#### Global progress bar

Because `useNavigation()` works from any component (a shell is the natural
place), a top-of-page progress indicator is a few lines:

```tsx
// src/shells/root.tsx
import { useNavigation } from "@pracht/core";

function NavigationProgress() {
  const navigation = useNavigation();
  if (navigation.state === "idle") return null;
  return <div class="nav-progress" role="progressbar" aria-label="Loading page" />;
}

export function Shell({ children }: ShellProps) {
  return (
    <>
      <NavigationProgress />
      {children}
    </>
  );
}
```

```css
.nav-progress {
  position: fixed;
  top: 0;
  left: 0;
  height: 3px;
  width: 100%;
  background: linear-gradient(to right, #7c3aed, #db2777);
  animation: nav-progress-slide 1s ease-in-out infinite;
}
```

#### Pending buttons

```tsx
function SubmitButton() {
  const navigation = useNavigation();
  const pending = navigation.state === "submitting";
  return (
    <button type="submit" disabled={pending}>
      {pending ? "Saving…" : "Save"}
    </button>
  );
}
```

#### Optimistic UI

While a `<Form>` submission is pending, `navigation.formData` holds the values
the user just submitted — render them immediately instead of waiting for the
loader to revalidate:

```tsx
export function Component({ data }: RouteComponentProps<typeof loader>) {
  const navigation = useNavigation();

  const optimisticTitle =
    navigation.state === "submitting" ? navigation.formData.get("title") : null;

  return (
    <ul>
      {data.todos.map((todo) => (
        <li key={todo.id}>{todo.title}</li>
      ))}
      {optimisticTitle ? <li class="pending">{String(optimisticTitle)}</li> : null}
    </ul>
  );
}
```

### `useBlocker()`

Stop a client navigation before it commits. `useNavigation()` reports that a
navigation is happening; `useBlocker()` is what refuses one.

```tsx
import { useBlocker } from "@pracht/core";

const blocker = useBlocker(form.isDirty);

blocker.state; // "unblocked" | "blocked" | "proceeding"
blocker.location; // where the blocked navigation was going, while blocked
blocker.proceed(); // let it continue
blocker.reset(); // abandon it and stay put
```

A predicate decides per navigation, receiving
`{ currentLocation, nextLocation, historyAction }` where `historyAction` is
`"push"`, `"replace"`, `"pop"`, or `"unload"`:

```ts
const blocker = useBlocker(
  ({ nextLocation }) => form.isDirty && nextLocation?.pathname !== "/drafts",
);
```

**Where the guard runs.** `<Link>` clicks and `useNavigate()` calls are checked
at the top of the router's `navigate()`, before it aborts the live navigation — a
guard that ran later would cancel the page already on screen in order to refuse
the one replacing it. Back/forward traversals are checked in the `popstate`
handler instead, because by then the URL has already changed and refusing means
putting the entry back.

**The history index.** Undoing a traversal needs to know how far the browser
moved, so every entry the router creates carries a monotonic index in
`history.state` alongside its scroll key (`navigation-blocker.ts`). A blocked
traversal calls `history.go(-delta)`; `proceed()` calls `history.go(delta)`. An
entry the router did not create carries no index, so its distance is
unmeasurable and traversals onto it pass unguarded — being blocked into a
history position nobody asked for is worse than not being blocked.

**Document unloads.** Reloads, closed tabs, and links to another origin never
reach the router, so the guard also attaches a `beforeunload` listener (opt out
with `{ beforeUnload: false }`). Those calls get `nextLocation: null` and
`historyAction: "unload"`, and the browser shows its own dialog.

**Compiling it out.** `pracht({ client: { navigationGuards: false } })` sets
`__PRACHT_CLIENT_BLOCKER__: false`, which removes both guard checks and the
index stamping. The switch exists because the stamping is unconditional
otherwise: a guard mounted later still has to measure traversals across entries
created before it. With guards off `useBlocker()` stays importable, never
blocks, and warns in development — unlike `client.prefetch`, which goes quiet,
because silently not protecting unsaved work is a different class of surprise.

**One at a time.** Two components each believing they own the guard is a bug
worth naming rather than a composition to support: the newest registration
wins and development warns. Unregistering while a navigation is blocked
releases it, so unmounting the guard cannot strand the router holding a retry
nobody can trigger. A guard that throws fails open and logs. During SSR the
blocker is always unblocked.

`<Form>` submissions post and revalidate in place rather than navigating, so
they are not guarded.

### `<Form>` Component

Declarative form submission:

```typescript
import { Form } from "@pracht/core";

export function Component() {
  return (
    <Form method="post" action="/api/projects">
      <input name="title" />
      <button type="submit">Create</button>
    </Form>
  );
}
```

The `<Form>` component:

- Intercepts submit and sends via fetch to the specified action URL (no full page reload)
- Handles redirects automatically
- Leaves cross-origin actions to native form submission, avoiding custom-header CORS preflights
- Falls back to native form submission if JavaScript fails
- Publishes its pending state through `useNavigation()` — `state: "submitting"`
  with the submitted `FormData` — for pending buttons and optimistic UI

---

## API Routes (Phase 2)

Standalone server endpoints for REST APIs, webhooks, and health checks:

```typescript
// src/api/health.ts
export function GET() {
  return new Response(JSON.stringify({ status: "ok" }), {
    headers: { "Content-Type": "application/json" },
  });
}

// src/api/users/[id].ts
export async function GET({ params, context }: ApiRouteArgs) {
  const user = await context.db.users.find(params.id);
  if (!user) return new Response("Not found", { status: 404 });
  return Response.json(user);
}

export async function DELETE({ params, context }: ApiRouteArgs) {
  await context.db.users.delete(params.id);
  return new Response(null, { status: 204 });
}
```

If you want to own method dispatch, export one default handler and branch on
`request.method`:

```typescript
// src/api/users/[id].ts
import type { ApiRouteArgs } from "@pracht/core";

export default async function handler({ params, request, context }: ApiRouteArgs) {
  if (request.method === "GET") {
    const user = await context.db.users.find(params.id);
    if (!user) return new Response("Not found", { status: 404 });
    return Response.json(user);
  }

  if (request.method === "DELETE") {
    await context.db.users.delete(params.id);
    return new Response(null, { status: 204 });
  }

  return new Response("Method not allowed", { status: 405 });
}
```

API routes:

- Live in `src/api/` with file-based path mapping
- Support dynamic params (`src/api/users/[id].ts` → `/api/users/:id`) and
  catch-alls (`src/api/files/[...path].ts` → `/api/files/*`, accessible via
  `params["*"]`)
- Export named HTTP method handlers (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`)
  or one default handler that branches on `args.request.method`
- Return `Response` objects directly
- Share the same request context shape as page routes
- Can opt into app-level API middleware via `defineApp({ api: { middleware } })`;
  this chain also wraps generated capability HTTP endpoints before their own
  capability middleware
- Are excluded from client bundles entirely

For request validation with Standard Schema (zod, valibot, …) and an
end-to-end typed fetch client, wrap handlers with `defineApi()` — see
[docs/API_VALIDATION.md](API_VALIDATION.md).
