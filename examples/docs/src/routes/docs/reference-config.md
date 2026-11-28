---
title: Configuration reference
lead: Every option of the `pracht()` Vite plugin and `defineApp()`, with its default and a link to the guide that explains it.
---

## `pracht()` — the Vite plugin

```ts [vite.config.ts]
import { defineConfig } from "vite";
import { pracht } from "@pracht/vite-plugin";
import { nodeAdapter } from "@pracht/adapter-node";

export default defineConfig({
  plugins: [pracht({ adapter: nodeAdapter() })],
});
```

Every option is optional. The defaults match a `create-pracht` app, so most apps
pass only an `adapter`.

### Project layout

| Option | Default | Description |
| --- | --- | --- |
| `appFile` | `"/src/routes.ts"` | The route manifest. Ignored when `pagesDir` is set |
| `routesDir` | `"/src/routes"` | Where route modules are discovered |
| `shellsDir` | `"/src/shells"` | Where [shell](/docs/shells) modules are discovered |
| `middlewareDir` | `"/src/middleware"` | Where [middleware](/docs/middleware) modules are discovered |
| `apiDir` | `"/src/api"` | Where [API routes](/docs/api-routes) are auto-discovered |
| `serverDir` | `"/src/server"` | Server-only modules, never bundled for the client |
| `islandsDir` | `"/src/islands"` | Components hydrated on [`hydration: "islands"`](/docs/islands) routes |
| `serverIslandsDir` | `"/src/server-islands"` | [Server islands](/docs/server-islands) rendered per request inside cached pages |
| `capabilitiesDir` | `"/src/capabilities"` | [Capability](/docs/capabilities) modules registered in the manifest |
| `additionalExtensions` | `[]` | Extra route/shell extensions to discover, e.g. `[".vue"]`. Register the plugin that transforms them yourself. `.tsrx` needs no entry |

### Routing

| Option | Default | Description |
| --- | --- | --- |
| `adapter` | Node adapter | Deployment target. See [Adapters](/docs/adapters) |
| `pagesDir` | *(unset)* | Opt into [file-system routing](/docs/pages-router), e.g. `"/src/pages"`. Overrides `appFile` |
| `pagesDefaultRender` | `"ssr"` | Render mode for pages that do not export `RENDER_MODE`. Pages router only |
| `trailingSlash` | `"ignore"` | `"always"` or `"never"` makes `/about/` or `/about` the canonical page URL: links use it and the other spelling redirects with a `308`. `"ignore"` serves both. See [Trailing slashes](/docs/routing#trailing-slashes) |

### Build

| Option | Default | Description |
| --- | --- | --- |
| `prerenderConcurrency` | `10` | Maximum SSG/ISG pages rendered in parallel by `pracht build` |
| `maxBodySize` | `1048576` (1 MiB) | Largest request body the dev SSR middleware accepts |
| `inlineCss` | `false` | Inline each page's route and shell CSS into the HTML instead of linking it. See [Performance](/docs/performance#css-per-page) |
| `budgets` | `{}` | Per-route gzip client-JS budgets, e.g. `{ "*": "120kb", "/dashboard": "200kb" }`; explicit paths override `"*"`. Exceeding one fails the build unless you pass `pracht build --no-budget-fail` |
| `precompileSsrJsx` | `false` | `true` or an options object precompiles safe Preact JSX DOM subtrees in server (SSR/SSG) bundles. Client bundles are unchanged |
| `serviceWorker` | `{}` | Bundle and register `src/service-worker.ts` when it exists. `{ file, register }` moves the file or leaves registration to you; `false` ignores it; `"remove"` unregisters an installed worker. See [Service worker](/docs/service-worker) |
| `envSafety` | `{}` (enabled) | Fail the build when a production client chunk references a non-public env var. `{ allow: ["NAME"] }` permits specific ones; `false` disables the check. See [Environment variables](/docs/env) |

### Client bundle

Set a `client` feature to `false` to compile it out of the client bundle; the
three that default to `false` add bytes when you turn them on. Turn a feature
off only if the app does not use it: the router then ignores the matching route
options and `<Link>` props.

| Option | Default | Description |
| --- | --- | --- |
| `client.prefetch` | `true` | JS [prefetching](/docs/prefetching#shipping-less-javascript) from `route({ prefetch })` and `<Link prefetch>`. Off makes `prefetch()` a no-op |
| `client.navigationGuards` | `true` | [`useBlocker()`](/docs/reference/hooks#useblocker) navigation guards. Off makes `useBlocker()` never block; it warns in development |
| `client.accessibleNavigation` | `true` | After a client navigation to another page, focus moves to the new page's `autofocus` element or the top of the page, and screen readers hear the page's title, its first `<h1>`, or its path. Focus the page moves itself is left alone. Turn it off only if the app manages focus and announcements itself |
| `client.hydrationWarnings` | `false` | Keep the [hydration-mismatch reporter](/docs/rendering#hydration-mismatch-warnings) in production client and islands bundles, to check a build before deploying it. Not for the build you ship |
| `client.richData` | `false` | Send loader `Date`, `Map`, `Set`, `BigInt`, and shared references to the browser [as those types](/docs/data-loading#dates-maps-and-other-rich-values) instead of as JSON |
| `client.islandsNavigation` | `false` | [Swap islands pages in place](/docs/islands#client-side-navigation-between-islands-pages) instead of loading a new document, keeping shared islands mounted. Every islands page then loads the bootstrap |

An unknown `client` key is an error.

### Chunking

| Option | Default | Description |
| --- | --- | --- |
| `vendorChunk` | `true` | Add the Preact [vendor chunk group](/docs/performance#composing-with-your-own-chunking) to the app's own `build.rollupOptions.output`. `false` adds nothing |

### Agent surfaces

| Option | Default | Description |
| --- | --- | --- |
| `llmsTxt` | `false` | Emit [`llms.txt`](/docs/agents#llmstxt) from the resolved app graph |
| `llmsTxt.title` | package `name` | H1 title |
| `llmsTxt.description` | package `description` | Blockquote summary under the title; omitted when neither is set |
| `llmsTxt.origin` | *(unset)* | Origin prepended to every link, e.g. `"https://example.com"`. Links stay root-relative when omitted |
| `llmsTxt.include` | `["pages", "api", "capabilities"]` | Which sections to emit |
| `llmsTxt.exclude` | `[]` | Path patterns to leave out, using the same segment globs as `constraints` (`*` is one segment, trailing `**` is the rest) |
| `llmsTxt.maxPagesPerRoute` | `50` | Most prerendered instances one dynamic route lists, in `getStaticPaths()` order. `0` lists all. A line in `llms.txt` names each truncated route |
| `markdownFiles` | `true` | Publish `<path>.md` next to each SSG page with a `markdown` export and no middleware, linked from its head and from `llms.txt`. See [Markdown for agents](/docs/agents#a-md-url-for-static-markdown-pages) |
| `devPageTools` | `true` | Register the read-only `pracht_*` WebMCP [dev page tools](/docs/coding-agents#debugging-in-the-tab-dev-page-tools) on pages `pracht dev` serves. Never part of a build |

> [!NOTE]
> Agents fetch every URL `llms.txt` lists. Exclude what an anonymous agent
> cannot use, such as pages behind auth or internal tooling. Capabilities match
> by their dispatch path (`/api/capabilities/**`).

### Vite options

| Option | Description |
| --- | --- |
| `base` | Serve the app under a sub-path. See [Sub-path deploys](/docs/deployment#sub-path-deploys) |

## `defineApp()` — the route manifest

```ts [src/routes.ts]
import { defineApp, group, route } from "@pracht/core";

export const app = defineApp({
  routes: [route("/", "./routes/home.tsx", { render: "ssg" })],
});
```

| Field | Type | Description |
| --- | --- | --- |
| `routes` | (RouteDefinition \| GroupDefinition)[] | **Required.** The route tree. See [Routing](/docs/routing) |
| `root` | ModuleRef | The [app root](/docs/shells#the-app-root), rendered above every shell. Write it as a string path or `() => import()` literal |
| `shells` | Record\<string, ModuleRef\> | Named [shell](/docs/shells) modules |
| `middleware` | Record\<string, ModuleRef\> | Named [middleware](/docs/middleware) modules |
| `capabilities` | Record\<string, ModuleRef\> | Named [capabilities](/docs/capabilities), e.g. `{ "notes.search": () => import("./capabilities/notes-search.ts") }`. Server-only and private unless they declare `expose` |
| `notFound` | ModuleRef \| NotFoundConfig | The [404 page](/docs/data-loading#custom-404-page) |
| `api` | ApiConfig | App-wide API policy; see [`api`](#api) |
| `agents` | PrachtAgentsConfig | [Agent trust](/docs/agent-trust): Web Bot Auth policy and keys, the destructive-capability confirmation flow, and the [remote MCP endpoint](/docs/mcp-tools#remote-mcp-tools-for-agents-without-a-browser) with its optional OAuth resource-server config. Serializable data and module references only |
| `constraints` | RouteConstraint[] | Invariants over the resolved graph, checked by `pracht verify`. See [Coding agents](/docs/coding-agents#constraints) |
| `viewTransitions` | boolean | Animate client navigations with the View Transitions API, and full page loads (islands and `hydration: "none"` routes) as cross-document transitions. See [View transitions](/docs/recipes/view-transitions) |
| `loaderTimeoutMs` | number | Per-request budget in milliseconds for the `signal` passed to middleware, loaders, API handlers, and capabilities; it also aborts when the client disconnects. Default `30000`. Applies to SSG/ISG prerendering too, so a short budget can fail the build. See [Data loading](/docs/data-loading#signal) |
| `enforceLoaderTimeout` | boolean | Answer with the timeout error when `loaderTimeoutMs` runs out, even if a loader, middleware, or API handler ignores `signal`. Default `false`: the response waits for them. See [Data loading](/docs/data-loading#signal) |

### `api`

| Field | Default | Description |
| --- | --- | --- |
| `middleware` | `[]` | Named middleware applied to every API route |
| `requireSameOrigin` | `true` | Reject cross-origin state-changing API requests and WebSocket upgrades with `403`. Set `false` only if your middleware does its own CSRF protection. See [Same-origin protection](/docs/api-routes#same-origin-protection-csrf) |

### Route and group meta

`route()` and `group()` take the same meta fields; see the
[RouteMeta table](/docs/routing#routepath-file-meta). A group's meta cascades to
its children, and a child's own meta wins.

## Other configuration

| Configuration | Documented in |
| --- | --- |
| Adapter options (`createContextFrom`, `basePathStripped`, compression, …) | [Adapters](/docs/adapters) |
| `prachtContent()` and `defineCollection()` | [Content collections](/docs/content) |
| `prachtImage()` and image loaders | [Images](/docs/images) |
| `prachtOpenApi()` | [OpenAPI](/docs/openapi) |
| `defineI18n()` and dictionaries | [i18n reference](/docs/reference/i18n) |
| `defineFont()` | [Fonts](/docs/fonts) |
| CLI flags | [CLI](/docs/cli) |
