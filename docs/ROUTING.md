# Routing

Pracht uses hybrid routing: route modules live as files, but wiring is explicit
in a manifest. This gives you file-based discoverability with full control over
shells, middleware, and render modes.

---

## Route Manifest

Define your app's routes in `src/routes.ts`:

```typescript
import { defineApp, group, route, timeRevalidate } from "@pracht/core";

export const app = defineApp({
  shells: {
    public: () => import("./shells/public.tsx"),
    app: () => import("./shells/app.tsx"),
  },
  middleware: {
    auth: () => import("./middleware/auth.ts"),
  },
  routes: [
    group({ shell: "public" }, [
      route("/", () => import("./routes/home.tsx"), { render: "ssg" }),
      route("/pricing", () => import("./routes/pricing.tsx"), {
        render: "isg",
        revalidate: timeRevalidate(3600),
      }),
    ]),
    group({ shell: "app", middleware: ["auth"] }, [
      route("/dashboard", () => import("./routes/dashboard.tsx"), { render: "ssr" }),
    ]),
  ],
});
```

Module references accept two forms — both are fully supported:

- **`() => import("./path")`** — enables IDE ctrl+click navigation (recommended)
- **`"./path"`** — plain string, shorter syntax

The Vite plugin transforms import functions to strings at build/dev time, so both produce identical behavior when the app runs through `@pracht/vite-plugin`. Direct framework-only tests/scripts should use string refs or run the same transform.

### Importing the manifest without the Vite plugin

Anything that imports the app manifest outside the plugin — a vitest `node`
project asserting on the route table, a script feeding `matchAppRoute()`, a
custom lint rule — never sees the transform. With function refs, `route()`
throws at import time:

```text
Error: Invalid ModuleRef: expected a string path, but received a function at
runtime. Use a plain string path (e.g. "./routes/home.tsx"), or ensure the
Vite plugin rewrites inline `() => import("./file")` refs in the app manifest.
```

If the manifest needs to work in both worlds, prefer string refs:

```typescript
// src/routes.ts — loads under vitest, tsx, plain node, and the Vite plugin
export const app = defineApp({
  shells: { root: "./shells/root.tsx" },
  routes: [route("/", "./routes/home.tsx", { render: "ssg" })],
});
```

```typescript
// test/routes.test.ts — no Vite plugin involved
import { matchAppRoute, resolveApp } from "@pracht/core";
import { app } from "../src/routes.ts";

const resolved = resolveApp(app);
expect(matchAppRoute(resolved, "/products/42")?.params).toEqual({ id: "42" });
```

Build tools that need to evaluate one declared pattern without constructing an
app can use `matchRoutePath(pattern, pathname)`. It returns decoded params or
`null` and shares the runtime router's static, dynamic, catch-all, and malformed
percent-encoding behavior. `routePathIsDynamic(pattern)` reports whether that
same parsed pattern contains a parameter or catch-all segment, and
`parseRouteSegments(pattern)` returns the parsed `RouteSegment`s themselves
(`static`, `param`, or `catchall`, where a bare `*` is named `"*"`).

### `defineApp(config)`

Top-level configuration:

| Field        | Type                                     | Description                                                           |
| ------------ | ---------------------------------------- | --------------------------------------------------------------------- |
| `shells`     | `Record<string, ModuleRef>`              | Named shell modules — use `() => import("./path")` for IDE navigation |
| `middleware` | `Record<string, ModuleRef>`              | Named middleware modules                                              |
| `routes`     | `(RouteDefinition \| GroupDefinition)[]` | Route tree                                                            |
| `notFound`   | `ModuleRef \| NotFoundConfig`            | Page rendered with a 404 status when nothing matches — see [Not-Found Page](#not-found-page) |

### `route(path, file, meta?)`

Defines a single route:

| Param  | Type        | Description                                            |
| ------ | ----------- | ------------------------------------------------------ |
| `path` | `string`    | URL pattern (e.g. `/blog/:slug`)                       |
| `file` | `ModuleRef` | Module reference — `() => import("./path")` or string  |
| `meta` | `RouteMeta` | Optional: render mode, shell, middleware, revalidation, WebMCP tools, loader caching, streaming |

> [!IMPORTANT]
> Function module refs must use the exact inline form `() => import("./path")`
> in your app manifest, or in a local module it imports (a shared `agents`
> constant, a route list), so the Vite plugin can rewrite them to string paths.
> The path resolves against the manifest's directory wherever it is written.
> In an imported module only a ref in a ref position (a property value, a later
> call argument, an array element) is rewritten, so `const load = () =>
> import("./data.ts")` or `lazy(() => import("./Page.tsx"))` stays a function.
> If a function ref reaches runtime, Pracht throws an error instead of
> silently resolving it to prevent fail-open route or middleware behavior.

### `group(meta, routes)`

Groups routes with shared configuration:

| Param    | Type                | Description                                           |
| -------- | ------------------- | ----------------------------------------------------- |
| `meta`   | `GroupMeta`         | Shell, middleware, render mode, loader cache, streaming, pathPrefix to inherit |
| `routes` | `RouteDefinition[]` | Routes in this group                                  |

Group properties cascade to children. A route's own meta overrides the group's.

---

## Route Meta

```typescript
interface RouteMeta {
  id?: string; // Explicit route ID (auto-generated if omitted)
  capabilities?: string[]; // WebMCP tools active while this route is current
  shell?: string; // Named shell from defineApp.shells
  render?: "spa" | "ssr" | "ssg" | "isg";
  hydration?: "full" | "islands" | "none"; // Partial hydration (see ISLANDS.md)
  markdown?: boolean; // Middleware negotiates a Markdown representation
  middleware?: string[]; // Named middleware from defineApp.middleware
  revalidate?: RouteRevalidate; // ISG revalidation policy
  loaderCache?: number | false; // Browser cache seconds for route-state loader data
  streaming?: boolean; // Stream deferred values on full-hydration SSR routes
  prefetch?: "none" | "hover" | "viewport" | "intent"; // Route-level prefetch strategy (default: "intent")
  speculation?: "prefetch" | "prerender" | { mode; eagerness };
}
```

`hydration` defaults to `"full"`. `"islands"` hydrates only components from
`src/islands/`; `"none"` ships no JavaScript at all. Both are inherited
through `group(...)` like `render` and documented in
[ISLANDS.md](ISLANDS.md).

`capabilities` names registered capabilities whose definitions set
`expose.webmcp`. The active browser tool set is replaced after each route
commit, including initial hydration; navigating to a route with an empty list
removes the previous route's tools. Group capability lists are inherited
additively and de-duplicated. `hydration: "none"` routes cannot declare them.

`loaderCache` accepts a non-negative integer number of seconds or `false`.
Positive values set `Cache-Control: private, max-age=<seconds>` on successful
route-state loader data. `0`, `false`, and an omitted value use `no-store`.
It inherits through `group(...)`, and a route-level value overrides the group.
This browser cache is independent of ISG `revalidate` and the client's 30-second
in-memory prefetch cache. See [DATA_LOADING.md](DATA_LOADING.md#loaders).

`streaming` defaults to `false` and inherits through `group(...)`. It is valid
only for `render: "ssr"` with `hydration: "full"`; other combinations are
rejected during manifest resolution. See
[DATA_LOADING.md](DATA_LOADING.md#streaming-the-document).

See [Speculation Rules](#speculation-rules) for `speculation` semantics and how
it composes with the JS-based `prefetch` strategy.

---

## Path Patterns

### Static paths

```typescript
route("/about", () => import("./routes/about.tsx"));
```

Matches `/about` exactly.

### Dynamic segments

```typescript
route("/blog/:slug", () => import("./routes/blog-post.tsx"));
```

Matches `/blog/hello-world` with `params.slug = "hello-world"`.

Multiple dynamic segments:

```typescript
route("/users/:userId/posts/:postId", () => import("./routes/user-post.tsx"));
```

### Catch-all segments

```typescript
route("/docs/*", () => import("./routes/docs.tsx"));
```

Matches `/docs/a/b/c` — the catch-all value is available in params.

---

## Not-Found Page

`defineApp({ notFound })` declares the page pracht renders — with a `404`
status — when a request matches no route:

```typescript
export const app = defineApp({
  shells: { public: () => import("./shells/public.tsx") },
  notFound: {
    component: () => import("./routes/not-found.tsx"),
    shell: "public",
  },
  routes: [...],
});
```

New apps ship with this wired already: `create-pracht` generates
`src/routes/not-found.tsx` and the matching `notFound` entry (or
`src/pages/404.tsx` in pages mode). Edit or delete it like any other page.

The shorthand `notFound: () => import("./routes/not-found.tsx")` takes the
module ref directly. The full form accepts:

| Field       | Type                            | Description                                       |
| ----------- | ------------------------------- | ------------------------------------------------- |
| `component` | `ModuleRef`                     | The page module (a string literal when it lives outside the routes directory) |
| `loader`    | `ModuleRef`                     | Optional separate loader module                   |
| `shell`     | `string`                        | Named shell from `defineApp.shells`               |
| `middleware`| `string[]`                      | Named middleware to run for this page             |
| `hydration` | `"full" \| "islands" \| "none"` | Defaults to `"full"`, like a route                |

The module is a normal route module: `Component`/`default`, an optional
`loader`, `head`, and `headers` all work, and the page hydrates so its links
and event handlers behave like any other page.

### Why it is not a route

A not-found page defined as a trailing catch-all — `route("/*", ...)` — matches
*every* URL. That is the wrong shape for "nothing matched":

- it shadows requests for static assets and any path the app might serve later,
  which turns a missing `/logo.png` into an HTML page and hides genuine wiring
  mistakes;
- it appears in typed routes, prefetching, speculation rules, and SSG path
  enumeration, none of which make sense for a 404;
- the client router matches it too, so an unknown URL never falls back to a
  document navigation.

`notFound` sits outside the route table instead. It never matches a URL, so it
runs only after route matching has failed — and, on every first-party adapter,
after static-asset serving has failed too (Node checks `staticDir` first,
Cloudflare asks the `ASSETS` binding first, Vercel's `handle: filesystem`
precedes the function). Existing catch-all routes keep working unchanged; they
simply match before the not-found page is ever considered.

### When it renders

| Request                                              | Response                                  |
| ---------------------------------------------------- | ----------------------------------------- |
| GET/HEAD document, no route matches                   | The `notFound` page, status 404           |
| A loader or middleware throws `notFound()`            | The `notFound` page, status 404           |
| The matched route exports an `ErrorBoundary`          | That boundary (most specific wins)        |
| Route-state (`x-pracht-route-state-request`) request  | JSON `{ error: { status: 404 } }`         |
| Non-GET/HEAD request to an unmatched path             | Plain-text `404`                          |
| No `notFound` declared                                | Plain-text `404` (unchanged)              |

See [DATA_LOADING.md](DATA_LOADING.md#custom-404-pages) for `notFound()` in
loaders and how it interacts with error boundaries.

Because the page is not a route, `pracht verify` constraints (which describe
the route graph) do not apply to it, and it is never prerendered to a path of
its own — it is always rendered on demand.

### Pages router

In `pagesDir` mode, `pages/404.tsx` is wired as the app's not-found page
automatically. It is removed from the route table, so — unlike in Next.js —
`/404` is not a URL of its own.

---

## Typed Routes and Links

Generate a type-safe route map from the same resolved app graph used by
`pracht inspect routes --json`:

```bash
pracht typegen
```

This writes `src/pracht.d.ts` for module augmentation and
`src/pracht-routes.ts` for a runtime `href()` helper. Route ids come from
explicit `id` fields and fall back to generated ids such as `index`,
`blog-slug`, or `docs-splat`.

```tsx
import { Link, useNavigate } from "@pracht/core";
import { href } from "../pracht-routes";

export function ProductActions({ id }: { id: string }) {
  const navigate = useNavigate();

  return (
    <>
      <Link route="product" params={{ id }} search={{ ref: "home" }}>
        View product
      </Link>
      <button onClick={() => void navigate({ route: "product", params: { id } })}>
        Open product
      </button>
      <a href={href("product", { params: { id }, search: { tab: "details" } })}>
        Details
      </a>
    </>
  );
}
```

Generated types infer required params from `:param`, `*`, and `:name*`
segments, so missing or extra params fail at compile time. Search params are
typed per route: each registration carries
`search: RouteSearchInput<typeof import("./routes/…")>` and
`searchOutput: RouteSearchOutput<typeof import("./routes/…")>`. For a module
that exports a [`search` schema](#search-params) the input side is the
schema's input narrowed to values `href()` can serialize (keys with no string
representation, such as a `z.number()` input, become a compile error), and
`search` turns required when the input has a required key. Modules without a
schema keep `SearchParamsInput` (`string`, `URLSearchParams`, or an object of
primitive values/arrays) and a `SearchParamsRecord` output. Both halves come
from the route module, never a separate loader file, because the schema is a
route-module export. The runtime helper shape is unchanged.

The declaration also registers each route's loader data type, so
`useRouteData("product")` returns the awaited return type of that route's
loader (including separate loader files wired via the manifest) without
writing a generic. The id must name the active route — the hook throws
otherwise. See
[docs/DATA_LOADING.md](DATA_LOADING.md#useroutedata) for details.

API routes register too: every `src/api/` module's exported HTTP methods,
params, and — for `defineApi()` routes — request/response types become
available to the typed `apiFetch()` client. See
[docs/API_VALIDATION.md](API_VALIDATION.md).

New starters generate app types after installation and before their `dev` and
`typecheck` scripts run. Existing handwired apps still enable the watcher with
one `pracht typegen` run; the dev banner prompts when `src/pracht.d.ts` is
absent. While `pracht dev` runs, generated files refresh when route files are
added, removed, or renamed, and when the route manifest or one of its imported
definition modules changes. Use `pracht typegen --check` to reject stale
committed generated files without rewriting them.

### Search params

A route module may export `search`, a Standard Schema for its query string
(the same validator contract as `defineApi()`; see
[API_VALIDATION.md](API_VALIDATION.md)).

**Why a module export, not manifest metadata.** The manifest is bundled into
the client and holds serializable data only, and the pages router has no
manifest entry to put it in. A module export works identically in both
routers, sits next to the loader that consumes it, is typed by
`typeof import(...)` the same way loader data is, and — because the vite
plugin's client transform strips only `loader`/`head`/`headers`/
`getStaticPaths`/`markdown` — is already in the browser copy of every
full-hydration route, so the client router can run it without extra
machinery.

**Input.** `parseRouteSearch()` (`api-validation.ts`) turns the URL's query
into `searchParamsToRecord()`'s shape — one string per key, a string array for
repeated keys — and validates it. An export that is not a Standard Schema is
ignored, and a route without one gets the raw record.

**Server.** `runPageLoader()` (`runtime-page.ts`) parses after middleware
(which never sees `search`) and before the loader, then stores the output on
the shared route args. The loader, `head()`, `headers()`, and the
`RouteSearchContext` provider behind `useSearch()` all read that one value. A
rejection throws `PrachtHttpError(400, "Invalid search params")` carrying the
normalized issues (`in: "query"`); `normalizeRouteError()` keeps `issues` for
4xx errors, so the error boundary document, the hydration state, and the
route-state JSON all carry them. The default request-error logger stays quiet
for it like any other 4xx.

**Client.** `resolveRouteState()` (`router.ts`) parses the target URL with the
route module's schema on every navigation and on hydration; a rejection
becomes the same serialized 400 error and renders the error boundary. That
covers SPA routes and routes that skip the route-state fetch. The parser is an
`initClientRouter()` option: the generated client entry passes
`parseRouteSearch` only when the route hint scan (`route-loader-hints.ts`)
finds a `search` export (or cannot finish the scan), and always in dev. The
same scan sets the `__PRACHT_ROUTE_SEARCH__` define at build time; when it is
`false` the router drops the parse, the `RouteSearchContext` provider, and the
post-hydration re-parse (the query is then adopted as a URL-only update), so an
app without a schema ships none of the feature. `useSearch()` returns the
parsed value, or derives the raw record from the current URL when there is
none.

**Prerendering.** SSG/ISG documents are rendered from the bare path, so the
build sees the schema's output for an empty query. A schema that rejects an
empty query fails that route's prerender (a 400 is a skip with a warning, and
a static export fails). Hydration renders against the serialized URL, then the
post-hydration URL adoption re-parses the visitor's query through
`resolveRouteState()` — keeping the route-state version so revalidated data
survives — and swaps in the error boundary if it is rejected.

**Caching.** Route-state fetches, the prefetch cache, and `loaderCache`
responses are all keyed by the full request URL, query included, so each query
variant is fetched and cached separately. Static route-state files drop the
query by design (they hold build-time data). A rejected query is a 400: ISG
snapshots and the edge-cache paths store only 200 pages, route state answers
`no-store`, and the Node and Cloudflare adapters stamp the document
`private, no-cache`, so a 400 is never cached as the page.

**Known gaps.** `pracht dev` renders SSG/ISG routes per request with the real
query, so their loader sees values there that the build never passes, and a
rejected query answers 400 in dev but hydrates into the error boundary in
production. An island hydrates outside `RouteSearchContext`: `useSearch()`
there returns the parsed value on the server and the raw record in the browser.
Pass parsed values to islands as props.

---

## Navigation UX

### `<Link>` props

Beyond the typed `route`/`params`/`search`/`hash` target props, `<Link>`
accepts four navigation-behavior props:

```tsx
<Link route="product" params={{ id }} prefetch="viewport">Product</Link>
<Link route="inbox" preserveScroll>Refresh inbox</Link>
<Link route="gallery" viewTransition>Gallery</Link>
<Link route="logout" speculate={false} prefetch="none">Log out</Link>
```

| Prop             | Type                                              | Behavior                                                                 |
| ---------------- | ------------------------------------------------- | ------------------------------------------------------------------------ |
| `prefetch`       | `"none" \| "intent" \| "viewport" \| "render"`   | Per-link prefetch strategy; overrides the route-level `prefetch` meta    |
| `preserveScroll` | `boolean`                                         | Keep the current scroll position instead of scrolling to the top        |
| `viewTransition` | `boolean`                                         | Wrap this navigation's DOM commit in `document.startViewTransition()`   |
| `speculate`      | `boolean`                                         | Opt this link out of / back into browser [speculation rules](#speculation-rules) |

These props render as `data-pracht-*` attributes on the underlying `<a>`, so
they also work on plain anchors if you set the attributes yourself.

#### There is no `href` prop

`<Link>` builds its own `href` from `route` and `params`, so it does not accept
one. The id is what survives a path change, and it is what `pracht typegen`
types along with the route's params. Passing `href` is a compile error whose
message names the fix, and a dev-mode runtime error if it reaches the browser
untyped:

```tsx
<Link href="/blog/hello">Post</Link>
// Type '"/blog/hello"' is not assignable to type '"`href` is not a <Link>
// prop: <Link> builds its own href from `route` and `params`. Use a generated
// route id with <Link route={routeId}>, a plain <a href> for external and
// user-provided URLs, or omit href from the props you spread here."'
```

Use a plain `<a href>` for external links and for URLs that come from data —
those are not route ids and never should be.

The same error catches `href` arriving through a spread, which is the way an
existing app is most likely to meet it. JSX does not check spreads for excess
properties, so a wrapper whose own props include `href` used to compile — and
`<Link>` dropped the `href` on the floor, because it always overwrites it with
the one it builds:

```tsx
type ButtonLinkProps = JSX.AnchorHTMLAttributes<HTMLAnchorElement> & { route: RouteId };

function ButtonLink({ route, ...rest }: ButtonLinkProps) {
  return <Link route={route} {...rest} />; // `rest` still carries `href`
}
```

Take `href` off the wrapper's own props — `Omit<JSX.AnchorHTMLAttributes<HTMLAnchorElement>, "href">`
— or stop forwarding it. The link never navigated there in the first place.

Every other anchor attribute passes straight through, including `target`, `rel`,
`download`, `ping`, `referrerpolicy`, and `hreflang`:

```tsx
<Link route="post" params={{ slug }} target="_blank" rel="noopener noreferrer">
  Open in a new tab
</Link>
```

### Prefetching

Every internal link is prefetched on hover/focus by default (`"intent"`, with a
50ms debounce). The listener runtime loads lazily after hydration; if hover or
focus begins while that chunk is loading, a still-hovered link is picked up
once setup completes. An app that wants no JS prefetching at all can compile
the whole mechanism out with `pracht({ client: { prefetch: false } })` — see
[PERFORMANCE.md](PERFORMANCE.md#switching-off-js-prefetching). A
per-route default can be set via the `prefetch` route meta,
and `<Link prefetch>` overrides it per link:

- `"intent"` — prefetch on hover or keyboard focus (default)
- `"viewport"` — prefetch when the link scrolls near the viewport
  (IntersectionObserver, 200px root margin)
- `"render"` — prefetch as soon as the link is rendered
- `"none"` — never prefetch this link

Prefetching warms the route's JS chunks and caches the route-state JSON in a
bounded LRU cache (30s TTL); a subsequent navigation consumes the cached
result instead of fetching again. Failed prefetches are evicted so they never
poison a later navigation, and every mutation path empties the cache (see the
shell-data notes below). This short-lived in-memory cache is independent of
the route's HTTP `loaderCache` policy.

There is also an imperative API for warming a route from code (e.g. before
opening a client-side dialog that links somewhere):

```ts
import { prefetch } from "@pracht/core";

await prefetch("/products/42");
await prefetch({ route: "product", params: { id: "42" } }); // typed target
```

Root-absolute strings passed to `prefetch()` are base-free route paths, so the
first call also resolves under Vite's deploy base. Absolute and
protocol-relative URLs keep their own origin/path semantics.

`prefetch()` is a no-op during SSR, before the client router initializes, and
for URLs that match no route.

### Scroll restoration

The client router owns scrolling (`history.scrollRestoration = "manual"`):

- **Forward navigations** scroll to the top, or to the `#hash` target element
  when the URL has a fragment.
- **Back/forward navigations** (popstate) restore the scroll position the page
  had when the user left it. Positions are keyed per history entry and stored
  in `sessionStorage`, so they survive reloads and back-navigation from
  external sites. If an entry has no saved position but its URL carries a
  fragment, the fragment wins over a reset to the top.
- **In-page fragment links** (`<a href="#section">`) are committed by the router
  itself: it pushes the history entry, scrolls to the target, and moves focus
  there. Leaving them to the browser only works for the first click — clicking a
  link to the fragment you are already at reuses the current history entry, and
  the `popstate` that follows is indistinguishable from a back/forward
  traversal, so the router would restore the position saved for that entry and
  the click would do nothing. Because `history.pushState()` fires no
  `hashchange` of its own, the router dispatches one, so app code listening for
  the platform event still hears about the fragment change.
- **Fragment entries the router did not create** — `location.hash = "…"`, say —
  still arrive as a `popstate` for a *new* entry rather than a traversal. The
  router tells the two apart by the scroll key it stamps into `history.state`
  for every entry it creates, and stays out of the way so the browser's own jump
  stands.
- Opt out per navigation with `<Link preserveScroll>` or
  `navigate(to, { preserveScroll: true })`. On a fragment link this updates the
  URL without moving the viewport.

Whenever the router scrolls to a fragment — an in-page fragment link, a
client-side navigation to `/docs/routing#loaders`, or a traversal onto a URL
with a fragment — it also moves focus to the target, adding a temporary
`tabindex="-1"` when the element is not natively focusable and removing it again
on blur. Without this a skip link scrolls but leaves the next Tab stop at the
top of the page, sending the user back into the navigation they just skipped.

**Focus and announcement on page changes.** After a navigation that changes the
pathname (push, replace, or traversal), `settlePageFocus()` in `router.ts` does
what a document load does for assistive technology. It runs from the
after-commit callback, next to scroll restoration:

- Focus starts over on the new page's first `[autofocus]` element inside the
  router root (scrolled into view, as a document load does), else on `<body>` (a temporary `tabindex="-1"`, the same trick
  `settleFocus()` in `islands-navigation.ts` uses). The next Tab then starts at
  the top. This is skipped when the active element is no longer the one that
  had focus when the navigation started (the page moved focus itself, e.g. in a
  layout effect), and for `preserveScroll` navigations.
- A visually hidden `aria-live="assertive"` region (`[data-pracht-announcer]`,
  appended to `<body>` outside the router root, so hydration never sees it)
  reads out, 50 ms after commit so route effects have run: `document.title` if
  it changed during the navigation, else the root's first `<h1>`, else the
  pathname (the unchanged title would name the page being left). The router does not update `<title>` itself (head metadata is
  server-rendered), so the heading is the usual source.
- A navigation that keeps the pathname (a query or filter change) does
  neither.

`client: { accessibleNavigation: false }` sets
`__PRACHT_ACCESSIBLE_NAVIGATION__` to `false` and compiles all of it out (about
330 B gzip).

When a fragment matches no element the router does what the browser does: it
scrolls to the top of the document only for the empty fragment and the legacy
`#top`, and stays exactly where it is otherwise.

`scrollIntoView()` is called with no `behavior` option, so how the page scrolls
stays a CSS decision:

```css
html {
  scroll-behavior: smooth;
}

@media (prefers-reduced-motion: reduce) {
  html {
    scroll-behavior: auto;
  }
}
```

> **Caveat for apps that sync state into the URL.** Calling
> `history.replaceState(null, "", url)` — a common pattern for reflecting filter
> or tab state — wipes the router's scroll key along with everything else on
> `history.state`, and that entry loses its saved scroll position. Merge into
> the existing state instead: `history.replaceState({ ...history.state }, "", url)`.

### View Transitions

Navigations can opt into the
[View Transitions API](https://developer.mozilla.org/en-US/docs/Web/API/View_Transition_API)
for animated route changes. Browsers without support fall back to an instant
commit — no polyfill, no behavior difference beyond the animation.

Per navigation:

```tsx
<Link route="gallery" viewTransition>Gallery</Link>
```

```ts
const navigate = useNavigate();
await navigate("/gallery", { viewTransition: true });
```

Or app-wide in the manifest — individual navigations can still opt out with
`{ viewTransition: false }`:

```typescript
export const app = defineApp({
  viewTransitions: true,
  routes: [/* ... */],
});
```

Customize the animation with regular `::view-transition-*` CSS; typed route
data and the navigation lifecycle are unaffected.

**Full-document navigations.** Islands and `hydration: "none"` routes never
load the client router, and the router hands navigations to them to the
browser (`window.location`), so `startViewTransition()` never sees them. (With
`client.islandsNavigation`, a link *between* islands pages is instead swapped
in by the islands bootstrap, which wraps the swap in `startViewTransition()`;
see ISLANDS.md.) For
those, `viewTransitions: true` also makes every page document (SSR, SSG/ISG,
SPA shell, streamed; all hydration modes) emit
`<style data-pracht-view-transitions>@view-transition{navigation:auto}</style>`
in the head, right after the meta tags. The last `@view-transition` rule in the
document wins, so it goes ahead of every stylesheet the app contributes
(`head().link` stylesheets, fonts, inlined and linked route CSS) and any of them
can override it. Design notes:

- **Every page, not just islands/none.** The at-rule only takes effect when both
  the old and the new document carry it, and full → islands is a document load
  too. On a full-hydration page it is inert for router-handled navigations
  (same-document), so those still animate exactly once through
  `startViewTransition()` — no double animation.
- **App-level only.** A cross-document transition is a property of the pair of
  pages, so there is no route/group meta; a page opts out with
  `@view-transition { navigation: none }` in its own CSS. A meta key would also
  have to be plumbed through resolution, the pages router, and inspect output
  for something CSS already expresses.
- **CSP.** The tag carries `head.styleNonce` like the other framework-generated
  styles. Its text is the constant `VIEW_TRANSITION_CSS`, so prerendered pages
  can allow it by hash
  (`'sha256-SREix9zPMZHrSuo8zRSjb672r1gsHIh96MJuaZq6iJo='`); a unit test pins
  the hash.
- Error-boundary documents and the static SPA fallback do not carry it;
  navigations into them just do not animate.
- **Opt-out CSS outlives client navigation.** In a full-hydration app, route
  CSS the router loads on a client navigation stays in the document. A route
  whose CSS says `@view-transition { navigation: none }` therefore keeps
  cross-document transitions off for the rest of that document's life, even
  after the router navigates away from it. Islands and `none` pages always load
  fresh documents, so their opt-out stays scoped to the page.

---

## Route Resolution

At build time, the route tree (including groups) is flattened into a linear array
of resolved routes. Each resolved route has all inherited properties applied:

```
group({ shell: "public" }, [
  route("/", () => import("./routes/home.tsx"), { render: "ssg" })
])
```

Resolves to:

```
{
  path: "/",
  file: "./routes/home.tsx",
  shell: "public",
  shellFile: "./shells/public.tsx",
  render: "ssg",
  middleware: [],
}
```

The first route in this flat array whose pattern matches wins: declaration
order is the precedence rule for the manifest (the pages router sorts by
specificity before it emits one). The client router finds it with a linear
scan (`matchResolvedRoute`), and so does the public `matchAppRoute`, which is
also exported to the browser. The request pipeline (`runtime.ts`, the server
island endpoint) calls `matchIndexedResolvedRoute` in `route-matching.ts`; it is
a separate export, not a flag, so client bundles never contain it
(`package-tree-shaking.test.ts` checks a browser `matchAppRoute` import). It
builds an `indexSegments()` index per route table on first use and tries only
the candidates it returns, in declaration order, with `matchRouteSegments`, so
the result is the scan's. On the server (`import.meta.env.SSR`, folded away in
client builds) a static segment matches in either percent-escape case, and the
index keys static values in upper case, so an ISG page regenerated under its
canonical `/caf%C3%A9` key still matches a route written `/caf%c3%a9`.
Every server matcher checks the path for a `%` once (`notePlainPath`, keyed by
the segments array), so a path without one never pays for that comparison (a
1,000-route `matchAppRoute` miss went from about 14 to about 8 ns per route);
client builds drop the check with the comparison.

`route-matching.ts` holds the route-pattern algebra the server-side consumers
share, all over parsed segments and all following `matchRouteSegments` exactly
(a parameter or catch-all rejects a segment that does not percent-decode;
segments after a catch-all never take part):

- `routeCovers(earlier, later)` — every path `later` matches, `earlier` matches
  too (the conflict warnings below);
- `routesOverlap(a, b)` — some path matches both (the islands-navigation table,
  see ISLANDS.md);
- `indexSegments(routes)` — patterns indexed per position by static value and
  parameter, by length, and with catch-alls listed apart. `candidates(path)`
  and `overlapping(pattern)` return a superset of the patterns that could match
  or overlap, in id order, taken from the narrowest list a query's segments
  pick. A query with only parameters before a catch-all gets every id.

`route-pattern-seam.test.ts` is the seam guard: a framework, Vite plugin or CLI
source outside `route-matching.ts` that classifies a pattern segment by its text
(`startsWith(":")`, `=== "*"`) or defines a covers, overlap or index function
fails it. The pages router (specificity sort) and the CLI (typegen params,
`generate` scaffolds, the static export's SPA fallback) read patterns through
the public `parseRouteSegments()`. Its exceptions name why (route-id naming,
constraint globs, the islands client table, Cloudflare `_headers`
placeholders) and fail once stale.

`route-pattern-algebra.test.ts` checks all three against the matcher run over
every path of up to four segments: exhaustively for every pattern pair, and
with seeded random tables for the index, the server match, the conflict
warnings and the islands table. At 5,000 routes `resolveApp` takes about 250 ms
and the islands table about 230 ms on a loaded machine.

Because order is the rule, `resolveApp` warns (dev server and plain Node only,
never in the browser or a production bundle, so `pracht build` does not print
it) about what order makes silent:

- a route no URL can reach because an earlier route matches every URL it does
  (`/blog/:slug` above `/blog/new`, a repeated path, a catch-all or a
  `/:locale` group declared first). Partial overlaps are legitimate and stay
  quiet;
- two routes sharing an id, where `href()` and `<Link route>` take the first.

Both are warnings, not errors: neither fails at runtime today, and turning them
into build failures would break apps that work. Each message prints once per
process. Each route is compared with `routeCovers` only against the earlier
routes an `indexSegments` index returns for it, so the check stays close to
linear even for thousands of routes. A parameter or catch-all does not cover a
static segment that fails to percent-decode (`/download/100%`), because
matching rejects it there.

### What reaches the client bundle

The browser resolves a route's module through a registry the plugin generates
from the manifest's refs, so a file in `src/routes/` or `src/shells/` that the
manifest never names is not in it and is not compiled into the client bundle. A
draft, a scratch copy, or a route deleted from the manifest but left on disk
stays out of `dist/client` — as does a shared module kept under `src/routes/`,
which is still imported by the route that uses it rather than becoming an entry
of its own.

The manifest itself is imported by the client entry, so its browser copy drops
the two `defineApp()` keys only the server reads, `agents` and `constraints`,
as the pages router's client manifest does (`stripServerOnlyAppKeys()` in
`analysis.ts`, applied by the non-SSR transform of the app file). It finds the
`defineApp({ … })` object the way `root` is found; a spread or computed key is
left as written.
An import used only by a removed key is then tree-shaken, and the agents
validator in `resolveApp()` is compiled out of client bundles because it can
never see a config there.

Refs are read out of the manifest file and the local modules it imports
(followed up to 64 modules; every ref resolves against the manifest's
directory, wherever it is written). When one could live somewhere the scan does
not show — a route or shell ref that is not a literal (`"./routes/" + name`, a
variable, a spread), an import that does not resolve to a parseable module, or a
specifier built at runtime — the registry falls back to covering both
directories whole, because dropping a module a route needs would break
navigation to it. In dev, an edit to `src/routes.ts` or any manifest module it
imports is applied without a server restart: the plugin re-reads the
manifest-derived state, invalidates every pracht virtual module and every
module that imports the changed file, and sends the page a full reload. An
adapter that runs its own dev server (`ownsDevServer`) still restarts. The pages router is unaffected
either way: there the directory *is* the route list.

The registries are directory globs, so a module outside them is added
explicitly when the manifest names it as a string literal (or
`() => import("…")`) in a ref position: a `route()` component or `component:`,
`notFound`, a `shells` entry, a `defineApp({ middleware })` entry, or a route
`loader:`. Each gets a keyed `() => import()` entry, not a glob, so a name like
`[id].tsx` is taken literally. Route and shell modules enter both the client and
server registries (the client copy with `?pracht-client`, minus
non-full-hydration routes), are stripped for the client wherever they are
imported from, and are scanned for the build's route hints and feature switches
like modules under `src/routes/`; middleware and loader modules enter only the
server's. After the server build, `pracht build` looks every resolved route,
shell, `notFound`, page and `api.middleware` file up in the built server
registry with the runtime's own lookup and fails,
naming each ref, when one matches nothing — those requests would 500.
(`collectExternalManifestModules` over `AnalysisSession.manifest()` in
`packages/vite-plugin/src/plugin-codegen.ts`, and
`packages/cli/src/manifest-modules.ts`.)

A route module is also left out of the client registry when every ref to it
belongs to a route whose hydration is provably `"islands"` or `"none"`: the
route's own `hydration` string literal or, without one, the innermost enclosing
`group()`'s; the config overload `route(path, { component, hydration })` reads
its own. The manifest facts carry each ref's hydration, so one walk decides it
for refs and exclusion alike, and a pages route's comes from its `HYDRATION`
export as the pages scanner reads it. A mode it cannot read for certain — a
meta object held in a variable, a spread, a computed key, a non-literal value
such as `FLAG ? "full" : "islands"` — counts as full, and a scan that could not
follow every manifest import excludes nothing, so a misread costs a lazy chunk
instead of breaking client navigation to a full route.

---

## Deploy Base

Vite's `base` deploys an app under a sub-path
(`https://user.github.io/my-project/`, an S3 key prefix, a reverse-proxy mount)
instead of an origin root:

```ts
// vite.config.ts
export default defineConfig({
  base: "/my-project/",
  plugins: [pracht()],
});
```

The framework keeps two kinds of path apart:

- **Route paths** (`/about`, `/blog/:slug`) — what the manifest declares, what
  route matching runs against, and what prerender output is keyed by. They
  never contain the base.
- **URL paths** (`/my-project/about`) — what the browser shows and requests,
  and what `useLocation()` reports. They always contain the base.

Everything the framework hands to the browser converts the first into the
second, and everything it matches converts back. These carry the base
automatically:

- `<Link route>`, `href()`, `useNavigate()`, and `prefetch()` — route ids
  resolve to URL paths
- `redirect()` when its target is a root-absolute route path; relative,
  protocol-relative, and absolute URL targets are preserved
- `apiFetch()`, unless an explicit `baseUrl` already names where the API lives
- Capability calls — `useCapability()`, the generated client, and the
  `<Form capability>` action attribute that keeps the no-JS fallback working
- `@pracht/image`'s `defaultLoader`, plus generated OpenAPI document/UI URLs
  and the default OpenAPI server when no explicit `document.servers` is set
- Script, style, and modulepreload URLs; `/_pracht/state/…` fetches;
  `llms.txt` links
- Speculation rules `href_matches` patterns, which the browser matches against
  real document hrefs
- `pracht dev` and `pracht preview`, which both serve the app under the
  configured base; devtools, dev-404 links, and error-overlay
  open-in-editor requests remain inside it

Hand-written root-absolute URLs are **not** rewritten: `<a href="/about">`,
`fetch("/api/items")`, and a custom `Response` with `Location: /login` mean the
origin root, the same rule as Next's `basePath` and SvelteKit's `base`. Use
`<Link route>` / `href()` / `redirect()` / `apiFetch()` for internal targets,
or `withBase()` when you need the URL yourself:

```tsx
import { withBase } from "@pracht/core";

<img src={withBase("/logo.svg")} />; // "/my-project/logo.svg"
```

A same-origin link *outside* the base is not this app: the client router hands
it back to the browser instead of matching it as a route.

With the default base of `/`, every conversion above is the identity.

### Serverful adapters

A sub-path base is wired end to end for static exports
([Sub-path deploys](./ADAPTERS.md#sub-path-deploys)). Serverful adapters
(`node`, `cloudflare`, …) emit the same base-carrying URLs, and
redirect a bare base such as `/my-project` to `/my-project/` before serving or
rendering the root document. The redirect preserves the query string so
document-relative links and assets resolve beneath the mount.
`handlePrachtRequest()` applies the same canonical redirect for custom
serverful adapters, then strips the base before matching. The Node adapter also
maps retained-base requests onto its base-free static-file and ISG-manifest
keys. When a trusted proxy strips the base before forwarding (the usual nginx
`location /my-project/ { proxy_pass http://app/; }` shape), that rewrite must
be declared explicitly: generated Node entries use
`nodeAdapter({ basePathStripped: true })`, while custom runtimes pass
`basePathStripped: true` to `handlePrachtRequest()`. The runtime then matches
the base-free upstream path and restores the configured base in the `Request`,
parsed `url`, and SSR/hydration state. Consequently `createContext()`, loaders,
API handlers, and `useLocation()` all observe the public URL. The explicit flag
also keeps a route such as `/my-project/about` distinct: after the proxy removes
the public base from `/my-project/my-project/about`, the route's first segment
must not be stripped a second time.
When the Node proxy strips the base, it also owns the public bare-base redirect
from `/my-project` to `/my-project/`; the upstream server cannot distinguish
that public URL from a legitimate base-free route named `/my-project`.

Base matching compares canonical URL segments, so equivalent percent-escape
spellings match (`/caf%C3%A9/` and `/caf%c3%a9/`). A configured base must not
contain repeated slashes, malformed escapes, or a segment that decodes to `/`,
`\\`, `.`, `..`, NUL, or another control character; every adapter rejects those
bases during Vite config resolution.


## Trailing-Slash Policy

`pracht({ trailingSlash: "ignore" | "never" | "always" })` picks the canonical
spelling of page URLs. It is a Vite plugin option, like `base`, because both
the build (prerender, Vercel output routing, static preview) and both bundles
(server runtime, client router) need it; `defineApp()` is runtime data the
build would have to evaluate first. The plugin sets
`__PRACHT_TRAILING_SLASH__` (a JSON string) for the client and server bundles,
and the server entry exports it as `buildTrailingSlash` for the CLI.

`"ignore"` is the default and is today's behaviour: matching accepts one
optional trailing slash and generated URLs have none. It compiles every policy
branch out — client modules that consult the policy declare the define
locally (`TRAILING_SLASH_ENABLED`) instead of importing `TRAILING_SLASH` from
`base.ts`, because Rolldown folds a condition only within a module and an
imported flag would keep the code in multi-chunk builds. `pnpm bench:check`
is byte-identical for apps on the default.

`"never"` is not the default even though it matches the URLs pracht generates:
redirecting `/about/` would change behaviour for every deployed app, and on a
Cloudflare app still on the binding's `auto-trailing-slash` default it would
fight the host's own redirect.

### Canonical form

`applyTrailingSlash(pathname)` in `base.ts` is the single definition, applied to
route paths and URL paths alike:

- The root, and a deploy base as a URL (`/app/`), keep their slash.
- A last segment containing a dot (`/feed.xml`) is a file name: no slash under
  `"always"`, and `/feed.xml/` redirects to `/feed.xml`.
- Repeated trailing slashes collapse (`/about//` → `/about/` or `/about`).

The Vercel build output writer (`adapter-vercel/src/build-output.ts`, with a legacy copy in the CLI) and the static preview server carry small copies of
the same rules because they run outside the bundles that receive the define.

### Where it applies

- **Generated URLs**: `buildHref()` (so `<Link>`, `href()`, `useNavigate()`,
  `prefetch()`), `redirect()` (root-absolute targets outside `/api`,
  `/_pracht`, and `/__pracht`), `llms.txt` page links, speculation-rule
  patterns (`{/}?` suffix so either spelling matches), prerender and ISG
  regeneration requests (`createISGRegenerationRequest()`), so the rendered
  `useLocation()` and serialized route-state URL are the canonical one.
- **Client router**: after a navigation target matches a page route, its
  pathname is canonicalized before the route-state fetch and `pushState`.
  Unmatched URLs keep their spelling and load as documents.
- **Server**: `handlePrachtRequest()` redirects (`308`, query kept,
  `cache-control: public, max-age=0, must-revalidate`) after a page route
  matches and before middleware runs. API routes, the agent surface, server
  islands, and 404s are dispatched first and never redirected. GET/HEAD only;
  route-state requests (header or `_data=1`) and Markdown-preferring requests
  are served at either spelling. `createTrailingSlashRedirectResponse()` is the
  shared helper adapters call on their static and ISG fast paths.

Route paths in the manifest, `match.pathname`, and every build manifest
(headers, ISG, Markdown) stay slashless; adapters normalize a slashed request
path to that key before lookups.

---

## Shells

Shells are Preact components that wrap route content. They are **decoupled from
URL structure** — a flat URL like `/settings` can use the `app` shell without
nesting under `/app/settings`.

```typescript
// src/shells/app.tsx
export function Shell({ children }: ShellProps) {
  return (
    <div class="app-layout">
      <Sidebar />
      <main>{children}</main>
    </div>
  );
}

// Optional: shell-level <head> metadata
export function head() {
  return { title: "My App" };
}

// Optional: shell-level document headers
export function headers() {
  return { "content-security-policy": "default-src 'self'" };
}
```

Shell head metadata is merged with route-level head. Route head takes precedence
for conflicting keys (e.g. `title`).

Shell document headers are merged with route-level `headers` exports. Route
headers take precedence for matching names. These headers apply to HTML
document responses, including prerendered SSG/ISG HTML, but not API routes or
route-state JSON fetches.

Shells can also export `ErrorBoundary` to provide a shared fallback for routes
inside that shell. A route-level `ErrorBoundary` takes precedence when both are
present.

### Shell loaders

A shell can export `loader(args)` for layout-level data — the signed-in user in
the nav — and `useShellData()` reads it from the shell and from every route it
renders. Shells are only ever declared as module refs, so the loader is always
an inline export; there is no separate-file form like `route({ loader })`.

Server side (`runtime-page.ts`):

- The shell loader gets the route's `BaseRouteArgs` (same request, params,
  middleware context, signal, matched route) and runs after middleware,
  **concurrently** with the route loader (`runPageLoaders`). The answer is
  deterministic: a shell error or `Response` wins over the route's, because the
  shell wraps the route. So once the shell has answered, the response does not
  wait for the route loader — only until it has started, after which it writes
  nothing the error path reads — and the still-running route loader takes a
  hold on the request budget so its `signal` still times out. A shell loader
  failure is attributed to the shell file as `loaderFile`.
- Its data (`defer()` values resolved; shell data never streams) is provided
  through `ShellDataContext` (`runtime-shell-data.ts`), serialized as
  `shellData` in the hydration state and the route-state JSON
  (`{ data, shellData?, fontHead, title? }`), and kept on error responses when only the
  route loader failed. `shellData` is absent when the shell has no loader or
  the loader did not run. Shell `head()` and `headers()` do not receive it.
- A route-state request carrying `x-pracht-shell-data: <name>` whose value is
  the matched route's shell skips the shell loader and omits `shellData`. Such
  responses add `Vary: x-pracht-shell-data` when the shell has a loader. The
  header is client-controlled, so a shell loader is not an authorization
  boundary; gating stays in middleware.
- SPA documents run it (like the route loader) but render the loading tree
  without it and mark the state `pending` so the client fetches it. Islands and
  `hydration: "none"` render with it and serialize nothing.

Client side (`router.ts`, `runtime-shell-data.ts`):

- Everything client-side sits behind `__PRACHT_SHELL_LOADERS__`. The plugin
  defines it `false` for a build in which no shell (manifest shells directory,
  pages `_app` files) exports a `loader`, fail-closed on an incomplete scan, and
  `true` in dev. With `false` the router, route-state fetch, prefetch and
  revalidation fold their shell branches away and the client entry's
  `applyRouteHints` drops its `hasShellLoader` line, so such an app ships no
  shell-data code (`bench:check` holds it to that). Shell rows stay in the
  hint table for their head bit.
- The router records the committed shell and its data (`committedShell`,
  `committedShellState`), provides it through `ShellDataContext`, and
  publishes the held shell name through `setHeldShell()`. A navigation to a
  route of the same shell reuses that data and claims the shell on its
  route-state request.
- Shell data hydrated from an SSG or ISG document (outside a static export)
  is marked `prerendered`: it was loaded at build or regeneration time, not for
  this visitor, so it is never held. The first navigation loads the shell's
  data for the visitor, and that is reused from then on.
- `revalidateRouteData()` (every revalidation path) and the reload after a
  `<Form>` redirect never claim a shell, so they refresh shell data too. A
  revalidation commits through `commitShellData()` only while its runtime is
  still current; the router replaces `shellState` on the route state on screen,
  so later same-shell navigations reuse the fresh value.
- Prefetches claim the held shell for routes in it; the claim is part of the
  prefetch cache key (`routeStateCacheKey`), so a response fetched without the
  shell's data is never consumed by a navigation that needs it. Every mutation
  path empties the prefetch cache, so a prefetched entry never outlives the
  data it was fetched against: `revalidateRouteData()` (so `useRevalidate()`
  and capability revalidation), a non-`GET`/`HEAD` `apiFetch()`, a successful
  non-read `CAPABILITY_SETTLED_EVENT` (even with `revalidate: false`), and a
  `<Form>` submission. `test/prefetch-invalidation-seam.test.ts` makes a new
  mutation path fail until it is classified and clears the cache. Each clear
  bumps `prefetchGeneration`; a navigation whose generation moved (it may hold
  a promise taken from the cache, or a response fetched before the mutation)
  re-runs once as a `_reloadRouteState` navigation instead of acting on that
  state. It checks after the route-state await, before a redirect is followed,
  again before history moves, and inside the commit, which a view transition
  defers; a re-run from there replaces the entry the navigation already pushed.
- `hasShellLoader` is a build-time route hint (the loader bit of the shell's
  row in the client hint table, which scans shells and pages `_app` files too). A
  loaderless, headless, middleware-free route skips the route-state request
  only when its shell has no loader or the client already holds its data. The
  static export and `pracht verify` reject SPA routes whose shell has a loader.

### Containing a failure inside a page

A route or shell `ErrorBoundary` replaces the whole page. When only part of an
otherwise working page should be replaced — an embedded editor, a lazy island, a
third-party widget — wrap that subtree in the `ErrorBoundary` component:

```tsx
import { ErrorBoundary } from "@pracht/core";

<ErrorBoundary fallback={(error, retry) => <Failed error={error} onRetry={retry} />}>
  <Editor />
</ErrorBoundary>;
```

`fallback` takes a node or a function of `(error, retry)`; `retry` clears the
captured error and re-renders the children. `onError` is called with every
caught error. The same boundary renders during SSR, SSG, and ISG. Promises
thrown for suspension are declined, so an enclosing `<Suspense>` still handles
them.

---

## Middleware

Middleware wraps the rest of the request — loaders, API handlers, and any
inner middleware — using a `next()` function. It can redirect, mutate
context, short-circuit with a custom Response, or wrap the inner handler in
`try / catch / finally`.

```typescript
// src/middleware/auth.ts
import { redirect, type MiddlewareFn } from "@pracht/core";

export const middleware: MiddlewareFn = async ({ request }, next) => {
  const session = await getSession(request);
  if (!session) return redirect("/login", { request });
  return next();
};
```

Calling `await next()` runs the rest of the chain (and the loader/handler)
and resolves to the final `Response`. Middleware that returns without
calling `next()` short-circuits the request — the loader/handler never
runs.

### Mutating context

Middleware can read and mutate `args.context` directly. Earlier middleware
sets values, later middleware (and the loader/API handler) sees them on the
same object:

```ts
export const middleware: MiddlewareFn = async ({ context, request }, next) => {
  (context as { user?: User }).user = await getSession(request);
  return next();
};
```

### try / catch / finally

Because middleware wraps the handler, request-scoped logging, tracing, and
timing all live in a single middleware:

```ts
export const middleware: MiddlewareFn = async ({ context, request }, next) => {
  const span = startSpan({ url: request.url });
  let response: Response | undefined;
  try {
    response = await next();
    return response;
  } catch (err) {
    span.recordError(err);
    throw err;
  } finally {
    span.end({ status: response?.status ?? 500 });
  }
};
```

### Applying middleware

Apply middleware to routes or groups:

```typescript
group({ middleware: ["auth"] }, [route("/dashboard", () => import("./routes/dashboard.tsx"))]);
```

Middleware from groups stacks — a route inside a group with `["auth"]` that also
specifies `middleware: ["rateLimit"]` will run both `auth` then `rateLimit`.

Stacking only adds: a route cannot opt out of its group's middleware, and
`middleware: []` on the route is not an override (it concatenates with the
inherited list, which is why it looks like a no-op). Move the exception into a
sibling group without that middleware instead — an escape hatch on the route
would make "every route in this group is behind `auth`" unreadable from the
group header, which is the property `requireMiddleware()` constraints and
`pracht plan` diffs rely on.

A middleware module must export `middleware`; a module that does not is a hard
error at request time rather than a silently skipped step, and `pracht verify`
reports it before you ever send a request.

On `ssg`/`isg` routes middleware runs only while prerendering (build or
revalidation, on the sanitized request) and on live route-state requests;
served static HTML never traverses it. This holds for manifest and pages
`_middleware.ts` alike — the site documents it once, on `/docs/middleware`.

Client-side navigations honor same-origin middleware redirects too. If a redirect
lands on the page the user is already on, the router treats it as a no-op
instead of forcing a reload loop. A chain longer than `MAX_REDIRECT_HOPS` (20,
the browser's own limit) logs `[pracht] too many redirects` and becomes a
document navigation to the last hop instead of leaving the previous page on
screen. The browser starts a fresh redirect budget there: a finite chain lands
on its destination, and a loop ends on the browser's own error page.

---

## Path Prefix Groups

Groups can add a URL prefix to all child routes:

```typescript
group({ pathPrefix: "/admin", shell: "admin", middleware: ["auth"] }, [
  route("/", () => import("./routes/admin/index.tsx")), // → /admin
  route("/users", () => import("./routes/admin/users.tsx")), // → /admin/users
]);
```

This keeps route files flat while grouping URLs logically.

---

## Pages Router (Auto-Discovery)

For projects that prefer file-system routing (especially when migrating from
Next.js), pracht offers an optional pages-based routing mode. Instead of writing
a route manifest in `src/routes.ts`, you set a `pagesDir` option and pracht
auto-discovers routes from the file system.

### What the pages router does not have

Auto-discovery replaces the manifest: everything a manifest registers by name
is registered by file instead, and the plugin generates a `defineApp()`
manifest from the file system. Both routers therefore reach the same runtime.

| Feature | Pages router |
| --- | --- |
| Render + hydration modes, route-scoped WebMCP tools, dynamic and catch-all routes, `getStaticPaths`, API routes | `RENDER_MODE` / `HYDRATION` / `REVALIDATE` / `CAPABILITIES` exports |
| Shells | `_app.tsx` per directory (`pages`, `pages:blog`, …); the nearest one replaces its parent |
| Middleware | one `_middleware.ts` at the pages root on serverful adapters, applied to every page route |
| [Capabilities](CAPABILITIES.md) | every module in `capabilitiesDir` (`src/capabilities`) — HTTP endpoints, WebMCP, remote MCP, `<Form capability>`, typed clients, and `pracht eval` all work |
| [`agents`](AGENT_TRUST.md), `constraints` | named exports from `src/pages/_app.config.ts` |

What still needs an explicit manifest — the things whose point is that they
differ per route:

- **Per-route middleware assignment.** `_middleware.ts` runs on every page
  route; gating only `/app/**` needs `group({ middleware: […] })`.
- **Per-route shell overrides.** A shell is chosen by directory.
- **Named middleware beyond the one file**, and capabilities registered from
  outside `capabilitiesDir`.
- **`group({ pathPrefix })` and explicit route ids** — no file-system spelling.
- **Webhook and combined ISG policies.** Pages ISG is time-based only.
- **Pure static exports have no request runtime**, so `_middleware.ts` and the
  capability HTTP endpoints do not apply there in either router.

Ejecting is a one-time codegen — see [Ejecting to Explicit
Manifest](#ejecting-to-explicit-manifest) — so starting with pages routing
closes none of this off.

### Setup

```typescript
// vite.config.ts
import { defineConfig } from "vite";
import { pracht } from "@pracht/vite-plugin";

export default defineConfig({
  plugins: [pracht({ pagesDir: "/src/pages" })],
});
```

When `pagesDir` is set, `appFile` is ignored. The plugin scans the pages
directory and generates the route manifest automatically.

### File Conventions

| File                    | Route                  |
| ----------------------- | ---------------------- |
| `pages/index.tsx`       | `/`                    |
| `pages/about.tsx`       | `/about`               |
| `pages/blog/index.tsx`  | `/blog`                |
| `pages/blog/[slug].tsx` | `/blog/:slug`          |
| `pages/[...path].tsx`   | `/*`                   |
| `pages/guide.mdx`       | `/guide`               |
| `pages/docs/intro.md`   | `/docs/intro`          |
| `pages/_app.tsx`        | _(shell, not a route)_ |
| `pages/blog/_app.tsx`   | _(shell for `/blog/**`, not a route)_ |
| `pages/_middleware.ts`  | _(middleware, not a route)_ |
| `pages/_app.config.ts`  | _(app config, not a route)_ |
| `pages/_anything.tsx`   | _(ignored)_            |
| `pages/_components/button.tsx` | _(ignored — the whole directory is reserved)_ |

Markdown and MDX pages are routed the same way as `.tsx` pages, but pracht does
not transform them: `.md` **and** `.mdx` both need a Vite transform plugin such
as `@mdx-js/rollup` registered alongside `pracht()`. Without one, Vite hands the
raw Markdown to the JS parser and the route fails at request time (`Invalid
Character`) and at build time. `pracht doctor` and `pracht verify` warn when a
Markdown page is routed and no such plugin is registered.

The underscore prefix reserves both files and directory trees for non-route
implementation details. Pracht never creates routes from their contents, so
`pages/_components/button.tsx` is ignored rather than exposed at
`/_components/button`. `_app` is recognized in any directory outside a
reserved tree; `_middleware` is recognized only at the pages root, and a nested
`_middleware` is a hard error because silently ignoring one would fail an
authorization boundary open. An `_app` inside a reserved tree such as
`pages/_components/_app.tsx` stays a plain helper. `_middleware/` is rejected
as a directory for the same reason.

Declarations, colocated tests, and mocks (`*.d.ts`, `*.test.*`, `*.spec.*`,
and anything under `__tests__/` or `__mocks__/`) are never app modules, in
either router. `packages/vite-plugin/src/source-files.ts` is the single
definition: its negated patterns are appended to every `import.meta.glob`
(routes, shells, API, middleware, server, capabilities, islands — client
entry, islands bootstrap, and server registry alike) and to the dependency
optimizer's seed entries, and its predicate filters the pages scan, pages
capability discovery, route hint scans, and the pages dev watcher. Because
`pracht inspect`, `typegen`, `plan`, and the dev banner read the server
registry, they inherit the exclusion. `pracht verify` scans the filesystem on
its own and mirrors the rule in `packages/cli/src/verification-helpers.ts`.
Without it, `src/api/health.test.ts` became the API route `/api/health.test`,
and importing the registry ran the test suite.

### Shell via `_app.tsx`

If `pages/_app.tsx` exists, it is registered as a shell named `"pages"` and all
routes are automatically wrapped in it:

```tsx
// src/pages/_app.tsx
import type { ShellProps } from "@pracht/core";

export function Shell({ children }: ShellProps) {
  return (
    <div class="app-layout">
      <nav>...</nav>
      <main>{children}</main>
    </div>
  );
}

export function headers() {
  return { "content-security-policy": "default-src 'self'" };
}
```

An `_app` can export a `loader` too; it is an ordinary [shell
loader](#shell-loaders).

#### Directory-scoped shells

An `_app` in a subdirectory owns every route in that subtree.
`pages/blog/_app.tsx` registers as `"pages:blog"` and wraps `/blog`,
`/blog/:slug`, and everything below.

Shells **replace**, they do not nest: the nearest `_app` above a route is the
only shell that renders it. That is the manifest router's rule, not a
simplification — `resolveApp()` resolves `node.shell ?? inherited.shell`, so a
nested `group({ shell })` overrides its parent rather than composing with it,
and every route has exactly one shell. File-system nesting cannot mean
something the manifest cannot express. A directory shell therefore owns the
whole document chrome for its subtree, including its own `head()` and
`headers()`.

Generation assigns the root shell through the wrapping `group()` and emits a
per-route `shell:` override only for routes under a nested `_app`. Doing it on
the route rather than through nested groups keeps the emitted order identical
to the scanned specificity order the linear-scan matcher depends on.

Two `_app` files in the same directory compete for one registration and are a
hard error in build, `doctor`, and `verify`. `doctor` and `verify` also warn
when an `_app` module never mentions `children` — a shell that drops its
children renders a blank page for its whole subtree, which is easy to miss when
the subtree is only part of the app.

### Additional Route Extensions

Route and shell formats beyond Pracht's built-in TypeScript, JavaScript, and
Markdown extensions can opt into discovery through `additionalExtensions`:

```typescript
pracht({
  pagesDir: "/src/pages",
  additionalExtensions: [".vue"],
});
```

Values must be dot-prefixed. The option works in both pages and manifest mode;
Pracht discovers the modules and applies route-specific client/server handling,
while a separately registered Vite plugin must compile the custom format. Add
an ambient TypeScript module declaration when the format's tooling does not
provide one. Keep the array inline or in a directly referenced `const` when
possible so `pracht verify` and the development type watcher can classify the
files statically; dynamic expressions still work at build time but produce a
verification warning. Vite-scannable component formats participate in initial
dependency scanning automatically. Other format plugins must opt their extension
into Vite's dependency optimizer themselves.

Pracht treats configured formats as potentially head- and header-bearing even
when their raw source has no JavaScript `head()` or `headers()` export, because
the companion transform may synthesize one from frontmatter or other
format-specific metadata. This keeps client navigation and document-header HMR
correct at the cost of conservative route-state requests and reloads for
otherwise headless custom modules.

In development, Pracht runs refresh instrumentation after the companion
transform, so compiled components can participate in Preact Fast Refresh. The
default `.tsrx` format preserves client state when its source does not export
`headers()`. Markdown, MDX, and configured additional formats remain
conservatively header-bearing and therefore reload on edit, as described
above, because raw-source scanning cannot prove that their transforms did not
synthesize document headers.

`.tsrx` remains discovered without this option for backward compatibility and
keeps its bundled ambient module declaration. It may also be listed explicitly
when adopting the format-agnostic configuration.

### Middleware via `_middleware.ts`

With a serverful adapter, a root-level `pages/_middleware.ts` exports the same
`MiddlewareFn` contract as [manifest middleware](#middleware) and runs on every
page route. Pure static exports cannot use request middleware:

```ts
// src/pages/_middleware.ts
import { redirect, stripBase, type MiddlewareFn } from "@pracht/core";

export const middleware: MiddlewareFn = async ({ request, url }, next) => {
  if (stripBase(url.pathname) === "/legacy") return redirect("/about", { request });
  const response = await next();
  response.headers.set("x-request-id", crypto.randomUUID());
  return response;
};
```

Internally it is registered as a named middleware called `"pages"` and
attached to every page route through the generated manifest, so
`pracht inspect routes`, the dev banner, `/_pracht` devtools, and the
ejected manifest all show it.

Scope and limits:

- **Keep the CLI and Vite plugin compatible.**
  `pracht generate middleware --name _middleware` verifies that the loaded
  `@pracht/vite-plugin` supports pages middleware and asks you to upgrade when
  it does not. This prevents an independently upgraded CLI from scaffolding an
  auth boundary that an older plugin would ignore.
- **Page routes only.** API routes under `src/api` are not wrapped — the
  same independent-by-default behavior an explicit manifest has. Wrap API
  handlers in plain higher-order functions instead
  (`export const GET = withAuth(handler)`).
- **Match route paths without the deploy base.** `url.pathname` is the public
  browser pathname and includes Vite's configured `base`. Pass it through
  `stripBase()` before comparing it with route paths such as `/legacy`.
- **Root level only, single file.** A `_middleware.ts` inside a
  subdirectory, a `_middleware/` directory, and middleware-shaped files using
  unsupported page extensions (including Markdown/MDX, `.tsrx`, and configured
  custom formats) are hard errors at build, `doctor`, and `verify` time — never
  silently ignored files that look like an auth gate. Per-group middleware
  requires ejecting to an explicit manifest.
- **Server-only helpers stay server-only.** Middleware implementations can live
  in an underscore-reserved helper such as `pages/_server/auth.ts` and be
  imported or re-exported by `_middleware.ts`. Reserved files and directory
  trees are excluded from the client route/shell registries, and the dedicated
  `_middleware.ts` module becomes empty if client code imports it directly.
  Helper files still enter a browser bundle if client code imports those files
  directly.
- **Runs for page rendering and route state.** For `ssr` (the default) and
  `spa` routes that is every document and client-side route-state request.
  `ssg` and `isg` documents render at build/revalidation time on a sanitized
  request (`GET`, path only — no visitor cookies), and any headers the
  middleware sets are baked into the static output and replayed for every
  visitor. Their client-side route-state JSON fetches are separate live
  requests and still traverse middleware with the visitor request. That can
  vary the JSON response but cannot protect the already-public static HTML,
  so cookie- or session-based gating belongs on `ssr`/`spa` routes.
- **Prefetch requests traverse it too.** Hovering a `<Link>` issues a real
  route-state request, so middleware with side effects (rate limiting, audit
  logging, session touch) runs speculatively for navigations the visitor may
  never make. Keep those effects in loaders or API routes, or make them
  idempotent.
- The module must declare a named `middleware` export; a module that does not
  fails build, `doctor`, and `verify`. Those checks intentionally do not model
  the exported value: value `export *` declarations are treated as unknown,
  and the request runtime performs the authoritative
  `typeof middleware === "function"` check and fails closed when it is not
  callable.
- **A build-time failure fails the build.** If middleware makes an `ssg`/`isg`
  route render a 5xx while prerendering, `pracht build` errors instead of
  skipping the route: the skipped route would fall back to a live render and
  return the same error to every visitor. A middleware that deliberately
  short-circuits with a 3xx or 4xx still warns and skips.
- The 404 page renders without middleware — it is a not-found response, not
  a route.

Like every other `_`-prefixed file, `_middleware.ts` never becomes a route.

### Capabilities via `src/capabilities/`

Every module in `capabilitiesDir` is registered as a capability. The directory
*is* the registry, so a module is reachable exactly when it lives there; the
generated manifest emits an ordinary `capabilities` record, and every consumer
downstream — the HTTP projection, WebMCP, remote MCP, `<Form capability>`,
`pracht typegen`, `pracht eval` — sees what a manifest app produces.

Name resolution lives in `resolvePagesCapabilityName()`
(`@pracht/capabilities/static`), shared by the build and `pracht verify` so the
two cannot disagree:

1. `defineCapability({ name })` when the analyzer can read it as a literal.
2. Otherwise the file stem — `src/capabilities/ping.ts` registers `ping`.
3. A declared name must map back to its own file with dots as hyphens
   (`notes.search` ↔ `notes-search.ts`, the mapping
   `pracht generate capability` writes). A mismatch, an unusable file name, and
   two modules claiming one name are build, `doctor`, and `verify` errors.

Registration does not make a WebMCP tool global. Each page that needs one must
export an inline array of names:

```ts
export const CAPABILITIES = ["notes.search"];
```

The export is compiled into ordinary route metadata. It is rejected on `_app`
and `404`, and cannot be combined with `HYDRATION = "none"`. A committed client
navigation replaces the browser's registered tool set with the destination
page's array.

`pracht generate capability` emits the `name` property in pages mode and skips
the manifest edit, because there is no registry entry to add.

The static analyzers in `plugin-capabilities.ts` read the *generated* manifest
source rather than re-deriving the registry from the file system
(`readAppManifestSource()`). Analyzing the same text the virtual module serves
is what keeps `hasAgentSurface()`, `extractCapabilities()`, and
`resolveCapabilityModulePaths()` from drifting between the two routers.
`pracht verify` does the same on its side by synthesizing an equivalent
`defineApp({ … })` body from `src/capabilities/` and `_app.config.ts`.

### App config via `_app.config.ts`

`agents` and `constraints` are app-wide, so they come from one root-level
`src/pages/_app.config.ts` rather than from the file system. Exactly two
named exports are read — `agents` and `constraints` — and the generated
manifest names only the ones the module actually declares: emitting
`agents: undefined` would make an app that configures nothing look like it
opted into the agent surface, and an unused import would not typecheck in an
ejected manifest.

The not-found page is `pages/404.tsx`. It stays in the client route registry,
where the router can load it without importing server-only app configuration.

The file is root-only for the reason `_middleware` is, and fails closed on
every shape that leaves an app looking configured while nothing is registered:
a nested copy, an unsupported extension, duplicates, a default export, a module
exporting neither key, and `export * from …` (whose names cannot be
read without loading the module). Each is an error in build, `doctor`, and
`verify`.

The name is `_app.config` rather than a new reserved word: the pages router
already reserves the `_` prefix, and `_app` already means "the app-level
thing", so `_app.config.ts` reads as configuration for the app that `_app.tsx`
shells. It also sorts next to it. `basename(file, extname(file))` is
`_app.config`, not `_app`, so shell discovery never mistakes the two.

### Per-Route Render Mode

Page files can export a `RENDER_MODE` constant to set the rendering strategy:

```tsx
// src/pages/about.tsx
export const RENDER_MODE = "ssg";

export default function About() {
  return <div>About us</div>;
}
```

Valid values: `"ssr"` | `"ssg"` | `"isg"` | `"spa"`. The default is `"ssr"`,
overridable globally via `pagesDefaultRender`:

```typescript
pracht({ pagesDir: "/src/pages", pagesDefaultRender: "ssg" });
```

An ISG page must pair the mode with a statically analyzable positive integer
time policy:

```tsx
export const RENDER_MODE = "isg";
export const REVALIDATE = 3600;
```

`REVALIDATE` is seconds. Missing, invalid, zero, or non-ISG policies fail
build, `pracht doctor`, and `pracht verify`; they never degrade to immutable
SSG output. Pages mode supports time revalidation only. Eject to an explicit
manifest for `webhookRevalidate()` or combined policies.

Policies belong on page routes, not `_app.tsx` or `404.tsx`. Static discovery
ignores declarations in comments, strings, and Markdown/MDX fenced examples;
top-level MDX exports still work. `pagesDefaultRender` can be an inline string
or a quoted `const`. If `doctor` cannot resolve a composed value it warns and
the build remains authoritative; pages that export `REVALIDATE` should also
export `RENDER_MODE = "isg"` so verification can fail closed.

### Per-Route Hydration Mode

Page files can also export a `HYDRATION` constant to opt into partial
hydration (see [ISLANDS.md](ISLANDS.md)):

```tsx
// src/pages/index.tsx
export const RENDER_MODE = "ssg";
export const HYDRATION = "islands"; // "full" (default) | "islands" | "none"
```

Islands live in `src/islands/` regardless of router mode.

### Route Priority

Routes are sorted: static routes first, then dynamic (`:param`), then catch-all
(`*`). This matches Next.js resolution order and pracht's linear-scan matching.

### HMR Behavior

- **File edit** in pages dir: virtual modules are invalidated (fast update)
- **File add/remove** in pages dir: dev server restarts (new routes need
  new globs)

Except for the conservative compiled-format reloads above, editing a route,
shell, or island component is ordinary Preact Fast Refresh: the component
updates in place and client state — form input, open menus, `useState` —
survives.

A route module has a half that never reaches the browser. `loader`, `head`,
`headers`, and `getStaticPaths` are stripped out of the client copy, so
patching the component would otherwise leave the page holding data the server
would no longer send. The dev server therefore tells the open page when a route
or shell changed, or when a client-reachable shared dependency leads to an
inline or separately wired loader. The client re-fetches route state through
the same path `useRevalidate()` uses — `useRouteData()` and `props.data` update
in place, without the reload. Rapid saves are serialized and coalesced so the
newest loader result always settles last.

The refresh carries font state with it, so a `defineFont()` declared inside a
route or shell is added, changed, and removed live. If refreshing route state
fails because the edited loader now throws, redirects to an error, or returns
not-found, Pracht reloads so the route's error boundary or not-found page is
rendered instead of leaving stale data on screen.

Four edits still reload the whole document, because each changes state the
generated client entry bakes:

- **Adding or removing a `loader` export** on a route. The client router reads
  that hint to decide whether navigation needs to fetch route state.
- **Adding or removing a `head` export** on a route or shell. The client router
  reads that hint to decide whether a navigation needs to fetch route state.
- **Editing a route or shell that exports `headers()`**. CSP, cache policy, and
  other response headers belong to the active document and cannot be updated
  by a route-state fetch.
- **Changing a module *outside* `src/routes/` and `src/shells/` that a
  head-bearing route imports** — typically a `src/fonts.ts`. Reloading is the
  conservative answer there; so is a shared module under `src/routes/` that a
  head-bearing route imports.

What a refresh does *not* re-apply is the rest of `head()`: the `<title>` and
meta tags stay as the document was rendered until you reload. That is the same
rule pracht already applies to client-side navigation — head metadata is
server-rendered and does not follow the router.

`_middleware.ts` follows the same conventions: editing it hot-invalidates,
adding or removing it restarts the dev server.

During `pracht dev`, resolved routes take precedence over filename heuristics.
That means URLs such as `/blog/release-1.2.3`, `/blog/openapi.json`, and
`/@alice` still render through the framework when they exist as routes. Only
Vite's reserved dev-internal paths are bypassed directly.

### Ejecting to Explicit Manifest

To stop using auto-discovery and customize the manifest directly, use the
`generateRoutesFile` export from the plugin:

```typescript
import { generateRoutesFile } from "@pracht/vite-plugin/pages-router";

generateRoutesFile("src/pages", "src/routes.ts", {
  pagesDir: "src/pages",
  pagesDefaultRender: "ssr",
  // Defaults to `<pagesDir>/../capabilities`; pass `null` to register none.
  capabilitiesDir: "src/capabilities",
});
```

The ejected manifest carries everything auto-discovery registered: every `_app`
as a named shell, `_middleware` as the `pages` middleware, every capability
module under its resolved name, and the `agents` / `constraints` exports of
`_app.config.ts` as ordinary imports. `pages/404.tsx` remains the not-found page.

Then remove `pagesDir` from your pracht config and point the discovery
directories at the files the ejected manifest references — the runtime
resolves manifest refs through those directory registries, so a manifest
pointing outside them fails closed at request time:

```typescript
pracht({
  appFile: "/src/routes.ts",
  routesDir: "/src/pages", // route files stay in src/pages
  shellsDir: "/src/pages", // _app.tsx
  middlewareDir: "/src/pages", // _middleware.ts
});
```

Alternatively, move the files into the conventional `src/routes`,
`src/shells`, and `src/middleware` directories and update the manifest refs.
The generated file includes instructions and exports
`__PRACHT_EJECTED_PAGES_LAYOUT__ = true`. Keep that exported marker while the
manifest retains pages-router layout semantics: the client build uses the
explicit marker to exclude underscore-reserved route helpers and strip the
dedicated middleware module without guessing from registry syntax. This stays
correct when registries use computed keys, spreads, or helper variables, and it
keeps ordinary co-located manifest apps from being misclassified. Header
comments may be edited or removed; the exported marker is the durable boundary,
including when `_app` or `_middleware` moves to a conventional directory.

> [!IMPORTANT]
> Without the marker the manifest is an ordinary co-located manifest app, where
> underscore-prefixed modules are legitimate route modules — so the middleware
> source is emitted into the browser bundle. `pracht doctor` and
> `pracht verify` warn when a registered middleware module sits inside
> `routesDir` or `shellsDir` without that reservation. Ignore the warning only
> when the module is deliberately a route component as well.

Route and shell discovery directories may be migrated independently: a shell
directory that still contains the root `_app` keeps the pages underscore
reservation even after route files move elsewhere.

---

## Dev Server

### Startup Banner

`pracht dev` prints a route table when the server starts, and again after
every manifest edit the plugin applies in place (the `pracht:cli-dev`
plugin's `handleHotUpdate` watches the pracht plugin's
`api.pracht.manifestUpdates` count) and after every dev-server restart: the local (and
network) URL, page routes with their render mode, shell, and middleware, plus
API routes with their exported HTTP methods. Each table lists its first 25
rows (`DEV_BANNER_ROW_LIMIT`) and ends with `… and N more (pracht inspect
routes lists them all)` when there are more.

```
  pracht dev

  ➜  Local:   http://localhost:3000/

  Routes (5)
    ROUTE          MODE  SHELL   MIDDLEWARE
    /              ssg   public  -
    /pricing       isg   public  -
    /products/:id  ssr   public  -
    /dashboard     ssr   app     auth
    /settings      spa   app     auth

  API (3)
    ROUTE           METHODS
    /api/dashboard  GET
    /api/echo       GET, POST
    /api/health     GET
```

The banner reuses the same resolved-app-graph logic as `pracht inspect` (see
`pracht inspect routes --json` for the machine-readable version). Output
respects [`NO_COLOR`](https://no-color.org); ANSI colors are only emitted on a
TTY. API methods are detected with a static export scan at startup — API
modules are not executed until they receive a request.

### Dev-Only 404 Page

In dev mode, a document navigation (GET/HEAD with an HTML `Accept` header)
that matches no page route and no API route renders a standalone 404 page
listing every registered route with its render mode — static paths are
clickable links. The page is self-contained HTML served by the dev middleware
(`@pracht/core/dev-404`, same approach as the dev error overlay) and reloads
automatically when a route is added.

This page exists only in development, and only when the app has no 404 page of
its own:

- Apps that declare [`notFound`](#not-found-page) own their 404s — dev renders
  that page, exactly as production does, and this page never appears.
- Route-state (JSON) requests, non-document fetches, and non-GET methods keep
  their normal 404 behavior.
- Apps that register a catch-all `route("*", ...)` match every path, so their
  own not-found page renders instead.
- Adapters that own the dev server (e.g. Cloudflare) route dev requests
  through their own worker runtime, so the dev middleware — and this page —
  does not apply there.
- Production builds never include the module — production 404 behavior is
  unchanged.

## Testing Hydration

Server-rendered pages (SSR/SSG, and the shell of SPA routes) contain fully
formed markup before the client router hydrates, so a form can *look*
interactive while its JS handlers are not attached yet. Driving it too early —
as end-to-end tools like Playwright will happily do — triggers a native form
submit (full page load) instead of the framework handler.

When the client router finishes initializing, pracht:

- sets `data-pracht-hydrated="true"` on `<html>` — the supported marker for
  test tooling and CSS;
- sets `window.__PRACHT_ROUTER_READY__ = true` and exposes
  `window.__PRACHT_NAVIGATE__` for programmatic navigation.

Wait for the attribute before interacting with prerendered markup:

```typescript
// Playwright
await page.goto("/register");
await page.locator("html[data-pracht-hydrated]").waitFor();
await page.getByLabel("Email").fill("user@example.com");
```

## Speculation Rules

Per-route opt-in for the browser-native [Speculation Rules API]. When set,
pracht emits a single `<script type="speculationrules">` block in the SSR/SSG
HTML that lists every opted-in route as a URLPattern under `href_matches`.

```typescript
defineApp({
  routes: [
    // Browser fetches the HTML on intent (default eagerness "moderate").
    route("/", () => import("./routes/home.tsx"), { speculation: "prefetch" }),

    // Browser fully prerenders in the background (default "conservative").
    // In browsers with speculation rules support, the SPA click handler skips
    // this route so the browser activates the prerendered document on click.
    route("/pricing", () => import("./routes/pricing.tsx"), {
      speculation: "prerender",
    }),

    // Group inheritance + per-route override
    group({ pathPrefix: "/docs", speculation: "prefetch" }, [
      route("/intro", () => import("./routes/docs/intro.tsx")),
      route("/heavy", () => import("./routes/docs/heavy.tsx"), {
        speculation: { mode: "prerender", eagerness: "moderate" },
      }),
    ]),
  ],
});
```

### Excluding individual links

Rules match by URL pattern, so every hyperlink (`<a>` or image-map `<area>`)
pointing at an opted-in route is a candidate. Two things take a link back out:

- `rel="nofollow"` — never speculated, matching the browser's own convention
  for links the page does not vouch for.
- `data-pracht-speculate="off"` — opts an element and its subtree out. A link
  can set `"on"` to re-enable itself; container-level `"on"` scopes do not
  override an enclosing opt-out, so exclusions remain fail-closed at any depth.

```html
<!-- turn a whole section off, re-enable one link inside it -->
<nav data-pracht-speculate="off">
  <a href="/logout">Log out</a>
  <a href="/inbox" data-pracht-speculate="on">Inbox</a>
</nav>
```

`<Link>` takes the same switch as a prop:

```tsx
<Link route="logout" speculate={false} prefetch="none">Log out</Link>
```

The browser exclusions also cover image-map `<area>` links. Those links retain
native document navigation because Pracht's client router only intercepts
anchors.

Reach for both opt-outs on links with side effects — a GET that logs the user
out, consumes a one-time token, or records a view. A `prerender` speculation
runs the destination's JS, while the JS prefetch can run its loader or
middleware, so either path can have effects before the user clicks.

An excluded link keeps the ordinary SPA path: the JS `prefetch` strategy still
applies to it, and the client router still intercepts the click instead of
waiting for a prerendered document that will never exist. To stop the JS
prefetch too, set `prefetch="none"` — the two switches are independent.
Reactive changes to `rel` or `data-pracht-speculate` update both the browser
rule match and Pracht's JS viewport/render prefetch handling, including a
page-wide opt-out applied to the `<html>` element.

The exclusions are emitted as a `not: { selector_matches: [...] }` clause on
every rule. Browser and client matching use the same fail-closed semantics, so
nested scopes cannot accidentally re-enable speculation.

### How it composes with `prefetch`

`prefetch` (`"hover" | "viewport" | "intent"`) controls the framework's JS-side
prefetch — it warms the route-state JSON cache and route module imports so
SPA navigation completes without a network round-trip.

`speculation` is the browser-side analogue. It is most useful for:

1. **`prerender` on landing/marketing pages** — clicks become instant by
   activating an already-rendered document.
2. **`prefetch` for full-page navigations and middle-click / new-tab opens** —
   the browser fills its HTTP cache with the page HTML.

Routes flagged for `prerender` are excluded from JS hover-prefetch in browsers
with speculation rules support to avoid double-fetching — except on anchors the
rules exclude, which keep the JS strategy since nothing prerenders them. In browsers that do not
support speculation rules, the normal JS prefetch and SPA navigation path remain
active as the fallback. Set both fields explicitly when you want JS prefetch to
keep running alongside speculation `prefetch`.

If your app sets a Content Security Policy, allow the generated speculation
rules script with `'inline-speculation-rules'` in `script-src`. See
[CSP.md](CSP.md) for the starter policy.

### Browser support

Chromium-based browsers (Chrome / Edge 121+). Pracht emits **document rules**
(`href_matches` + `eagerness`, plus `and`/`not`/`selector_matches` for the
link-level exclusions), which landed in Chrome 121 — earlier versions
only understood explicit URL-list rules and ignore this script. Firefox and
Safari ignore it too — the JS `prefetch` strategy continues to work as the
cross-browser fallback.

[Speculation Rules API]: https://developer.mozilla.org/docs/Web/API/Speculation_Rules_API
