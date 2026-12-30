# Workspace Shape

This repo implements the monorepo layout
described in `VISION_MVP.md`.

## Quick start fixture

The public quick start follows `pnpm create pracht my-app --yes`. Keep its
first edit in sync with `createHomeRoute`, the home manifest entry and the
Node scripts in `packages/start/src/index.js`. It demonstrates a build-time
loader by reading the heading back from `dist/client/index.html`. The CLI
reference covers optional flags and other targets.

## Launchpad search demo

`pnpm --dir examples/showcase agent --search api` compares the HTTP and MCP
results against a running showcase. Keep its input and limit in sync with
`SearchPanel` in `examples/showcase/src/routes/playground.tsx`. The public
example app tour uses the API summary of Beacon in the seed data.

## Toolchain

| Pin | Where | Value |
| --- | --- | --- |
| Package manager | root `package.json#packageManager`, every workflow that installs pnpm | `pnpm@11.3.0` |
| Node | root `package.json#engines.node`, `.nvmrc`, `.node-version` | `>=22.18` / `22.22.3` |
| Preact | every workspace `package.json`, the `create-pracht` scaffold | `11.0.1` / `^11.0.1` |

The published peer ranges accept Preact 10 and 11. The workspace develops on 11,
the version new projects get, and `.github/workflows/preact-10.yml` reruns the
unit suite and the `basic` e2e project with `preact` overridden to 10.x. Keep the
workspace pin, the scaffold's range, and `bench/baseline.json` moving together:
the published bundle sizes are measured on the workspace pin.

Every published package carries `engines.node: ">=22.18"` too, so an install on
an older runtime warns instead of failing halfway through a build.

`create-pracht` emits a `tsconfig.client.json` that enables TypeScript's
`browser` custom condition for routes, shells, islands, and their imports. Root
imports from `@pracht/core` on those client-facing surfaces therefore use the
same declarations as a browser bundle and reject server-only exports at
typecheck time. The base `tsconfig.json` still checks the whole project without
that condition, preserving server and test resolution; the generated
`typecheck` script regenerates the app-graph types before running both programs.
The starter also generates types after dependency installation, before its initial
git commit, and its `dev` script runs `pracht typegen` before `pracht dev`.
This keeps fresh and `--skip-install` scaffolds strict without changing the
CLI's opt-in behavior for existing handwired apps. A failed initial generation
prints a retry notice; `dev` and `typecheck` fail before their next step when
generation fails. Cloudflare runs `wrangler types` before app typegen during
`typecheck`, preserving binding registration. The client program also includes
`src/**/*.d.ts`: `pracht typegen` output and `Register` augmentations live
there, and without them typed hooks read as `unknown` and `<Link route>`
accepts any string. `pracht doctor` warns when a client config's own
`include` leaves `src/pracht.d.ts` out. The scaffolder tests compile
conditional-exports and augmentation fixtures to guard both halves.

**Why 22.18 specifically.** Node enabled type stripping unflagged in 22.18.0.
`packages/cli/test/fixtures/e2e-port-lease-child.mjs` is spawned with a bare
`process.execPath` — no `--experimental-strip-types` in `NODE_OPTIONS` — and
imports `e2e/ports.ts` directly, which is also how `playwright.config.ts` reaches
the port-lease helper. On 22.17 and below that import throws
`ERR_UNKNOWN_FILE_EXTENSION` before any test body runs. `bench/run.mjs` still
passes the flag explicitly to the fixture builds it spawns, so it is not the
constraint; the CLI test is.

## Packages

| Path                          | Package                      | Current role                                                                                                 |
| ----------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `packages/framework`          | `@pracht/core`               | Core manifest API, route resolution, API routes, SSR rendering, client runtime                               |
| `packages/content`            | `@pracht/content`            | Optional server-only content registry, locale fallback, compilation cache, Vite transforms, and static artifacts |
| `packages/markdown`           | `@pracht/markdown`           | Official Markdown collection compiler with safe relative-image imports and zero-runtime responsive markup       |
| `packages/openapi`            | `@pracht/openapi`            | Opt-in OpenAPI 3.1 descriptors, live JSON/UI endpoints, and static build artifacts for API routes            |
| `packages/vite-plugin`        | `@pracht/vite-plugin`        | Virtual modules, `import.meta.glob()` registries, API route auto-discovery, HMR, dev SSR middleware          |
| `packages/preact-ssr-precompile` | `@pracht/preact-ssr-precompile` | Experimental Rolldown/Vite plugin that precompiles safe Preact JSX DOM subtrees into server-only `jsxTemplate()` calls |
| `packages/adapter-node`       | `@pracht/adapter-node`       | Node `IncomingMessage`/`ServerResponse` bridge (`/bridge`), ISG stale-while-revalidate, and webhook revalidation |
| `packages/adapter-cloudflare` | `@pracht/adapter-cloudflare` | Cloudflare Workers fetch handler, generated worker entry source, static asset handoff, and Cache API ISG     |
| `packages/adapter-netlify`    | `@pracht/adapter-netlify`    | Netlify Functions v2 handler, bundled static output, durable CDN caching, and tag-based ISG revalidation     |
| `packages/adapter-vercel`     | `@pracht/adapter-vercel`     | Vercel Edge handler, Build Output API writer (its `finalizeBuild` hook), and native ISR artifacts           |
| `packages/adapter-static`     | `@pracht/adapter-static`     | Strict SSG/loaderless-SPA export: fail-closed runtime-feature validation, SSG route-state files, 404/SPA fallback, static preview server |
| `packages/image`              | `@pracht/image`              | Responsive, CLS-safe `<Image>` component, pluggable optimization loaders, sharp-backed Node endpoint (see `docs/IMAGES.md`) |
| `packages/i18n`               | `@pracht/i18n`               | i18n primitives: locale-detection middleware, lazy typed dictionaries, `t()`/`tPlural()`, `localePath()`/`hreflang()` helpers (see `packages/i18n/README.md`) |
| `packages/query`              | `@pracht/query`              | TanStack Query integration built on the app root: per-request `QueryClient`, dehydrate/hydrate through documents and route-state responses, query invalidation after capability calls (see `packages/query/README.md`) |
| `packages/session`            | `@pracht/session`            | Sessions: AES-GCM-sealed cookie or store-backed session id, secret rotation, flash values, `sessionMiddleware()`/`requireSession()`, WebCrypto password hashing (see `docs/SESSION.md`) |
| `packages/test`               | `@pracht/test`               | Testing utilities for app developers: typed loader/API/middleware args factories, a middleware chain runner, form submission helpers, and minimal response readers |
| `packages/capabilities`       | `@pracht/capabilities`       | Capability primitive plus standalone server host and WebMCP registrar: contracts, validation, trust policy, HTTP/MCP dispatch, and the shared envelope/error protocol |
| `packages/cli`                | `@pracht/cli`                | `pracht dev`, `build`, `verify`, the `generate` subcommands, `doctor`, `docs` (the site pages, bundled at build time), and the `pracht dev-mcp` authoring server |
| `packages/start`              | `create-pracht`              | Project scaffolder: router choice, adapter choice, agent tooling (`.mcp.json`, skills, `AGENTS.md`)         |
| `packages/adapter-conformance` | private                     | Test-only: one request matrix run against every adapter's handler and the dev middleware (see `docs/ADAPTERS.md`, "Conformance suite") |
| `examples/basic`              | `@pracht/example-basic`      | The reference app: all four render modes, loaders, API routes, `@pracht/session` auth, capabilities, forms. Builds for four adapters from one source tree |
| `examples/showcase`           | `@pracht/example-showcase`   | *Launchpad* — the whole capability graph and agent trust layer in one app: six operations projected to browser, forms, WebMCP, signed remote callers, and `/mcp` |
| `examples/islands`            | `@pracht/example-islands`    | Partial hydration: an island beside a server component whose handlers never hydrate; server islands   |
| `examples/pages-router`       | `@pracht/example-pages-router` | File-system routing with no manifest, including the `_app.tsx` shell convention                            |
| `examples/static`             | `@pracht/example-static`     | Pure static export: build-time loaders, `getStaticPaths()`, loaderless SPA routes, `200.html` fallback, loader-backed `404.html` |
| `examples/cloudflare`         | `@pracht/example-cloudflare` | Cloudflare-targeted example app with SSG, ISG, SSR, SPA routes, auth middleware, and API routes              |
| `examples/docs`               | `@pracht/example-docs`       | **The published documentation site** — every page under `src/routes/docs/*.md` is public user- and agent-facing docs. Cloudflare adapter, all routes SSG, generates `llms.txt`, sitemap, and the agent-skills index, and serves the docs MCP server at `/mcp` |
| `examples/tsrx`               | `@pracht/example-tsrx`       | Mixed `.tsrx` (TSRX/Ripple-flavoured Preact) and `.tsx` routes via `@tsrx/vite-plugin-preact`                |

Packages that run inside an app — `vite-plugin`, the adapters, `session`,
`i18n`, `query`, and `test` — take `@pracht/core` as a `peerDependency` (plus
a `devDependency` for the workspace link), never a `dependency`. Core keeps
request state in module scope, so the app must see one copy; a hard dependency
published as `^0.x` would nest a second core under the package as soon as the
app upgrades core to the next minor. `vite-plugin` matters most: if it kept a
private core, npm would nest its default `adapter-node` beside that core, where
the generated server entry cannot resolve it. Only `cli`, a 1.x dev tool that
can run without an app install, still depends on core directly.

## Documentation

Two audiences, two trees, and they are not interchangeable.

| Path | Audience | Published? |
| --- | --- | --- |
| `docs/*.md` | Contributors to this repository | No — these files exist only in the repo |
| `examples/docs/src/routes/docs/*.md` | Users of the framework, and their coding agents | Yes — <https://pracht.resynapse.dev> |

`examples/docs` is a real pracht app whose Markdown pages *are* the public
documentation. It also generates `llms.txt`, the sitemap, and the agent-skills
discovery index from those same files, and serves them as read-only remote MCP
tools (`docs_search`, `docs_read`, `docs_list` in `src/capabilities/`) at
`/mcp`, so a page that is missing there is missing from every agent-facing
surface too. `vite-plugin-docs-index.ts` builds the search index from the
`docs` collection at build time (`docs-index-build.ts`: sections,
anchors taken from the compiled headings, and stemmed postings) and serves it
as the server-only `virtual:docs-mcp-index`, so the Worker parses one JSON
document on its first call instead of every page's compiled HTML. The build
fails when a page's headings and compiled ids disagree. `docs_list` groups
pages by the shell's `NAV`; `test/docs-mcp.test.ts` loads the module through
the plugin's own hooks and fails when a page is missing from `NAV` or a search
hit's anchor does not exist on the rendered page. The `@pracht/cli` build also
copies the pages into the published package for `pracht docs` (see
`docs/AGENT_WORKFLOW.md`), so a page's nav section and its file name matter
there as well; the URL mapping in `packages/cli/scripts/docs-bundle.js`
mirrors `content.ts`.

A user-facing change is not finished when `docs/` is updated. Adding a page
means three edits: the Markdown file, a `route()` in
`examples/docs/src/routes.ts`, and a nav entry in
`examples/docs/src/nav.ts`, which also drives the breadcrumb, previous/next
links, and llms.txt sections. Sub-path ids (`recipes-`, `migrate-`,
`reference-`) are mapped to nested URLs by the `route()` hook in
`examples/docs/content.ts`.

Never link a published page at a `docs/*.md` path or a GitHub blob URL for
something that should be on the site — a reader following it leaves the
documentation.

### Snippets on the recipe pages are typechecked

`examples/docs/test/recipes-snippets.test.ts` extracts every `ts`/`tsx` fence
from `recipes-*.md` and compiles it against the real `@pracht/*` sources. The
recipes are the pages a reader copies verbatim, and nothing else tied them to
the framework they document.

**A page compiles as the app it describes.** A fence labelled
`[src/i18n/index.ts]` is written to that path, so
`import { dictionaries } from "../i18n/index.ts"` in the same page's
`src/routes/home.tsx` fence resolves to the page's own dictionary instead of
collapsing to `any` — which is what makes `tPlural(messages, "cart.items", n)`
a real check of the keys the page declares. It is also how a page's
`src/env.d.ts` `Register` augmentation reaches its other fences, and only its
own. A page that defines the same path twice (a recipe plus a hand-rolled
alternative in an appendix) is compiled in layers: each redefinition opens a
new tree carrying everything before it, and each fence is reported from the
layer that introduced it.

**It reports only what a reader would hit.** An unresolved identifier is
ignored unless it names — or is one or two edits from — something a pracht
package exports. `ApiRouteArgs` unimported is an error and so is
`useRevalidat()`; an elided `db` helper is not. `noImplicitAny` is off, because
a recipe drops annotations on purpose. A narrow stand-in for
`@cloudflare/workers-types` lives in the test so the Cloudflare recipes are
checked rather than collapsing to `any`; widen it when a recipe needs more.

Two things guard the guard, because this test fails open: a set of cases in
`describe("the suppression rule")` proves a typo'd export still fails and an
elided helper still passes, and every `Register` augmentation property must
resolve to a non-`any` type.

A fence that cannot stand as a module — a bare JSX element, an object-literal
fragment, a loop body — opts out with a marker on the line above it:

````md
<!-- snippet: partial -->
```tsx
<Form method="post" action="/api/newsletter">
  <input type="email" name="email" />
</Form>
```
````

Reach for the marker last. A missing import is the failure the test exists to
find, and adding it is the fix; the marker is for fences that were never a
file, not for ones that fail. Nothing else is skipped silently: a `ts` fence
whose info string the extractor cannot parse fails the suite rather than
dropping out of the gate.

`PENDING_PAGES` in that test names pages not yet under the gate. A pending page
that starts typechecking fails the suite, so the list cannot outlive the pages
on it.

## What Exists Today

- **Route manifest** — `defineApp()`, `route()`, `group()`, `resolveApp()`,
  `matchAppRoute()`, and typed href helpers are fully implemented with
  dynamic-segment and catch-all matching. `buildHref()`/`createHref()` build
  adapter-agnostic URLs from resolved route ids, and `<Link route="...">` plus
  route-object `useNavigate()` keep client navigation on the same route map.
- **API routes** — File-based auto-discovery from `src/api/`. Files are globbed
  by the Vite plugin and resolved to URL paths (e.g. `src/api/health.ts` →
  `/api/health`, `src/api/users/[id].ts` → `/api/users/:id`,
  `src/api/files/[...path].ts` → `/api/files/*`, exposed on `params` as `"*"`).
  Modules export
  named HTTP method handlers (`GET`, `POST`, etc.) or one default handler that
  branches on `request.method` and returns `Response` objects directly. API
  routes are dispatched before page routes in `handlePrachtRequest()`. Missing
  method handlers return 405 when no default handler exists. Shared API policy
  can be applied explicitly with `defineApp({ api: { middleware: [...] } })`.
- **Server rendering** — `handlePrachtRequest()` executes the full request
  lifecycle: API route check → middleware chain → loader → Preact
  `renderToString` → HTML document assembly with hydration state
  (`window.__PRACHT_STATE__`), head metadata/header merging, and client entry
  injection.
- **Render modes** — SSR, SSG, and ISG routes render server-side; SPA routes
  keep the route component client-only but now render their matched shell
  immediately, optionally with a shell `Loading` fallback. Route-state JSON
  responses are returned when the `x-pracht-route-state-request` header is
  present.
- **ISG revalidation** — At build time, ISG routes are prerendered alongside SSG
  routes and an `isg-manifest.json` is generated mapping paths to revalidation
  config. Node uses file mtime, Cloudflare uses the Cache API with `env.ASSETS`
  fallback, and Vercel emits Build Output API prerender functions. Routes can
  opt into `timeRevalidate()`, `webhookRevalidate()`, or both.
- **Middleware** — Named middleware from the manifest runs before loaders and can
  redirect, return a Response, or augment the context.
- **Vite plugin** — Generates `virtual:pracht/client` (hydration entry) and
  `virtual:pracht/server` (resolved app + module registry + API routes +
  adapter-targeted server entry) virtual modules. The `precompileSsrJsx` option
  opt-ins SSR/SSG server bundles to `@pracht/preact-ssr-precompile` while
  leaving client hydration bundles on the normal Preact JSX transform. The
  `configureServer` hook adds SSR middleware to the Vite dev server. The
  `handleHotUpdate` hook invalidates virtual modules when route/shell/middleware/API files change and
  triggers full reload when the app manifest (`src/routes.ts`) changes.
- **OpenAPI companion** — `prachtOpenApi()` augments the generated server graph
  without changing core API authoring. It serves a live OpenAPI JSON document
  and optional Scalar/Swagger page in development; `pracht build` writes the
  same artifacts under `dist/client/` for every adapter.
- **Content collection companion** — `defineCollection()` gives content-heavy
  apps one server-only route/source registry with locale fallback, raw,
  frontmatter/body, application-defined compiled representations, and
  per-source memoization. `prachtContent()` reuses it for Vite transforms,
  watcher invalidation, portable server snapshots, live generated assets, and
  client build output. Loader,
  Markdown negotiation, curated `llms.txt`, raw asset, and private-by-default
  page/search capability adapters remain opt-in.
- **Client hydration** — The generated client module matches the current route,
  lazy-loads the route and shell modules via `import.meta.glob()`, and calls
  `hydrate()` from Preact.
- **CLI** — `pracht dev` starts a Vite dev server with SSR, `pracht build` runs
  client + server builds (with Vite manifest generation, SSG/ISG prerendering,
  ISG manifest output, executable Node server output in `dist/server/server.js`,
  Netlify function generation, and Vercel `.vercel/output/` generation when the app targets those adapters),
  `pracht preview` builds and serves the production output locally (Node runs
  `dist/server/server.js`, Cloudflare delegates to `wrangler dev`, Netlify
  points at `netlify dev`, and Vercel points at `vercel build`/`vercel dev`),
  `pracht verify` runs fast framework-aware checks with optional `--changed`
  and `--json` output, `pracht inspect [routes|api|build] --json` emits the
  resolved route graph, API handlers, and build metadata for agents/tools,
  `pracht typegen` emits `src/pracht.d.ts` and `src/pracht-routes.ts`
  from the resolved route graph for typed links and href helpers,
  `pracht generate route|shell|middleware|api` scaffolds framework-native
  files, and `pracht doctor` validates app wiring across the whole project.
- **Package builds** — `tsdown` compiles `pracht`, `@pracht/content`, `@pracht/markdown`, `@pracht/openapi`, `@pracht/vite-plugin`,
  `@pracht/preact-ssr-precompile`, `@pracht/adapter-node`,
  `@pracht/adapter-cloudflare`, `@pracht/adapter-netlify`,
  `@pracht/adapter-vercel`, `@pracht/adapter-static`, `@pracht/image`, `@pracht/i18n`,
  `@pracht/query`, `@pracht/session`, and `@pracht/test` from TypeScript to
  ESM (`dist/index.mjs` + `.d.mts`). `@pracht/core` preserves its source-module
  boundaries in the published ESM so downstream builds can tree-shake named
  public imports. Its prerender module remains explicitly side-effectful because
  edge bundlers must retain its module initialization. The package also publishes
  browser, client, manifest, and server subpath entries so the Vite plugin can
  keep server-only runtime code and route-only browser helpers out of the
  critical client bootstrap graph while generated server modules avoid the
  browser export condition. The CLI remains plain JS. Every package whose code
  lands in an app bundle (`@pracht/core`, `@pracht/capabilities`, the adapters,
  and the satellites) sets `outputOptions: { comments: { jsdoc: false } }`:
  Vite does not minify the server build, so doc comments in the published ESM
  would otherwise ship in every server bundle (about a third of its gzip
  size). The `.d.mts` files keep the JSDoc, and `@__PURE__` / `@vite-ignore`
  annotations and legal comments (`/*! */`, `@license`, `@preserve`) survive;
  `published-comments.test.ts` fails on any other doc comment. The build-time tools (`@pracht/cli`, `@pracht/vite-plugin`,
  `@pracht/test`, `@pracht/preact-ssr-precompile`) keep their comments.
- **Node adapter** — Translates Node requests to Web `Request` objects, calls
  `handlePrachtRequest()`, and implements ISG stale-while-revalidate plus
  webhook regeneration of on-disk HTML.
- **Cloudflare adapter** — Serves `env.ASSETS` when available, falls back to
  `handlePrachtRequest()`, gives loaders/API routes/middleware access to `env`
  and `executionContext`, and stores regenerated ISG HTML in the Workers Cache
  API.
- **Netlify adapter** — Emits a Functions v2 catch-all, serves bundled SSG
  documents while preserving Markdown and route-state negotiation, and maps
  ISG freshness and webhook revalidation to Netlify durable cache headers and
  cache tags.
- **Vercel adapter** — Emits an Edge-compatible handler, copies the build into
  `.vercel/output/static` and `.vercel/output/functions/render.func`, rewrites
  clean SSG URLs to static HTML, and emits native prerender functions for ISG.
- **Static adapter** — Narrow pure static export: SSG plus loaderless SPA,
  with fail-closed build validation for every request-runtime feature
  (SSR/ISG, SPA loaders, middleware, API routes, and exposed capabilities),
  serialized `_pracht/state/…` files for SSG loader navigation,
  full-hydration `404.html` plus an optional loader-data-aware `200.html`
  fallback, and a tiny static preview server behind `pracht preview`.
- **E2E tests** — Playwright tests cover SSR rendering, loader data, head
  metadata, middleware redirects, auth-gated routes, SPA mode, route-state JSON,
  404 handling, hydration, client-side navigation, API routes (GET, POST, 405,
  404), and the Cloudflare/Vercel build outputs. The root `prepare` script
  installs Playwright Chromium during `pnpm install` so local E2E runs have
  their browser dependency ready by default.
- **Custom Vite plugins** — Users bring their own Vite plugins (MDX, Tailwind,
  image tools, PWA, etc.) alongside `pracht()` in `vite.config.ts`. No special
  integration required — plugins participate in the full Vite pipeline for both
  client and SSR builds.
- **Additional route extensions** — `pracht({ additionalExtensions: [".ext"] })`
  adds dot-prefixed route and shell module extensions to manifest- and
  pages-router discovery, loader hints, HMR/typegen watching, and client-only
  export stripping. Vite-scannable formats join initial dependency scanning;
  other format plugins remain responsible for their optimizer integration,
  source transform, and TypeScript declaration. Additional-format globs keep
  bare module ids so extension-matching transforms can run. `.tsrx` discovery
  and its ambient declaration remain enabled without configuration for backward
  compatibility. See `examples/tsrx/` for a working custom-format app.

- **Claude Code skills** — Repo-local skills in `skills/` (see
  [skills/README.md](../skills/README.md) for the full index). Two audiences:
  - **Framework-author**: `/scaffold`, `/debug`, `/deploy`, `/migrate-nextjs`.
  - **End-user audits**: `/audit-loaders`, `/audit-shells`, `/audit-auth`,
    `/audit-csrf`, `/audit-headers`, `/audit-secrets`, `/audit-redirects`,
    `/audit-deps`, `/audit-bundles`, `/audit-seo`, `/audit-a11y`,
    `/tune-render-mode`, `/pre-deploy`.
  - **End-user testing scaffolds**: `/scaffold-tests`, `/scaffold-e2e`,
    `/test-api`.
  - **End-user app primitives**: `/add-auth`, `/add-db`, `/add-i18n`,
    `/add-observability`.

## Verifying a Change

`pnpm run verify` is the pre-commit gate. It builds, formats, lints, then runs
typecheck, the example's generated-type check, the unit tests and `bench:check`
together, and finishes with E2E — printing output only for the steps that fail:

| Flag           | Effect                                                     |
| -------------- | ---------------------------------------------------------- |
| `--skip-build` | Reuse `packages/*/dist` from a previous build               |
| `--force-build`| Rebuild every package, ignoring the build cache             |
| `--skip-e2e`   | Unit tests only — no dev servers, no browser                |
| `--check`      | Run `format:check` and `oxlint` without `--fix`; nothing is rewritten |
| `VERIFY_VERBOSE=1` | Print output for passing steps too                     |

`--check` exists for the places where a rewritten file is a failure rather than
a fixup — a pre-push hook, or a CI job reusing this script. It changes only the
two mutating steps; the build still writes `packages/*/dist`. CI's unit job runs
the same read-only lint (`oxlint` without `--fix`) and the same generated-type
check, so a change that passes `verify` cannot fail CI on either.

`bench:check` (`node bench/run.mjs --bytes-only --check`) is the client-byte
gate CI runs as its own job. Client bytes are deterministic, so a drift is
always a real change; four fixture builds cost about five seconds, which is
cheap enough to sit beside the unit tests rather than be discovered on CI. When
the drift is intended, run `pnpm bench:update` and commit the result: it
rewrites `bench/baseline.json` and every page that quotes it (listed in
`bench/published-numbers.mjs`, and checked by a unit test).

`packages/framework/api-report.api.md` is the `@pracht/core` API report: every
name each `package.json` `exports` subpath exposes, with its kind (`function`,
`const`, `interface`, …), sorted by name. Public functions and callable values also list
their declared call signatures in overload order. TypeScript supplies the
visible overloads, excluding implementation signatures. Printing the declared
types keeps app-dependent aliases like `RouteDataFor<TRoute>` intact even
when the report has no app registration. For a callable specialized with type
arguments, the report uses the checked signature so those arguments appear
in the parameters and return type. Inferred returns, changes inside a
referenced type and constructor signatures still need consumer type tests.
The report lists every subpath,
including the ones only generated code imports (`islands-client`,
`devtools`, …), because those ship and must stay compatible across
vite-plugin/core version pairs; exports tagged `@internal` are listed with that
tag instead of being hidden. `packages/framework/test/api-report.test.ts`
regenerates it from the sources tsdown compiles (no build needed, about two
seconds) and names each changed export or signature. It runs in
`pnpm test`, `verify`, and CI. When the surface change is intended, run
`pnpm api:update`, commit the report, and give the change a changeset with a
deliberate bump; a removal or rename breaks apps and needs a migration note.

The individual scripts (`pnpm run build|format|lint|typecheck|test|e2e`) still
work on their own; `verify` only changes how they are scheduled.

The suite is **CPU-bound, not scheduling-bound**. On a ten-core machine the wall
clock tracks total work far more closely than it tracks the shape of the
dependency graph, so the wins come from not repeating work and from not leaving
cores idle — and a step that burns CPU next to the unit tests slows *them* down
by roughly what it costs itself. Four properties keep it fast, and all are easy
to regress:

- **Build and typecheck are incremental and parallel.**
  `scripts/build.mjs` runs each package's own `build` script in topological
  order, starting every package whose dependencies are done rather than pnpm's
  fixed four at a time, and skips any package whose inputs are unchanged. Its
  cache key is the shared root TypeScript config, the package's sources, and
  the *outputs* of its workspace dependencies — keying on outputs is what stops
  a rebuild that produced identical bytes from cascading through the graph.
  A package that reads files outside its directory declares them in
  `PACKAGE_OVERRIDES` (`create-pracht` reads `skills/`; `@pracht/cli` reads the
  docs site pages and sidebar).
  `scripts/typecheck.mjs`
  runs the five TypeScript programs side by side, each with its own
  `.tsbuildinfo`. One of them is `create-pracht`, which ships plain JavaScript:
  `packages/start/tsconfig.json` checks it from its JSDoc with every strict
  option except `noImplicitAny`. `tsBuildInfoFile` is passed per invocation
  rather than set in `tsconfig.json` because the other programs extend the
  root config, and a
  relative path declared there resolves against the root — so they would share
  one file and invalidate each other every run.
- **A contended machine uses less concurrency.** Several agent workspaces
  routinely run this suite at once on the same machine. Before the read-only
  checks, `verify` compares the one-minute load average with the available CPU
  count. At two runnable tasks per core it runs typecheck, generated types, and
  unit tests sequentially and caps Vitest at half the available cores; an idle
  machine keeps the parallel fast path. This prevents the gate from adding
  enough work to starve its own timeout-sensitive subprocesses.

  If the host remains heavily saturated by other processes, two signatures are
  environmental rather than regressions: `[vitest-worker]: Timeout
  calling "onTaskUpdate"` printed above a line saying every test passed — the
  worker could not be scheduled to answer the reporter, and the birpc budget is
  not configurable from `vitest.config.ts` — and a CLI unit test failing with
  `result.error` set, which is its `spawnSync` hitting the boot cap.

  That cap is 15s, with a 25s budget on the enclosing test. A CLI boot takes
  ~4s, so the headroom is deliberate: these two numbers bound a hang, they do
  not assert how fast the CLI starts. Raise them together or not at all — a
  `spawnSync` cap at or above the test budget just moves the failure from
  `result.error` to a vitest timeout without buying any slack.
- **Unit tests use a shared 25-second hang ceiling.** Fixture builds and CLI
  subprocesses use the same default; tests that assert ordering still assert
  ordering rather than relying on elapsed time. On a saturated host `verify`
  sets `VITEST_MAX_WORKERS`, which `vitest.config.ts` maps to Vitest's current
  `maxWorkers`/`minWorkers` options. The old thread environment names did not
  constrain the fork workers used by Vitest 3.
- **Unit tests parallelise per file, never within one.** Vitest gives each test
  file its own worker but runs the tests inside a file in sequence, and the CLI
  tests block on `execFileSync`, so `it.concurrent` buys nothing there. A single
  file that spawns a dozen CLI processes therefore sets the floor for the whole
  run. That is why the `pracht` CLI tests live in several `cli-*.test.js` files
  sharing `packages/cli/test/helpers/cli-fixtures.js` rather than in one file.
- **E2E worker count is derived, not fixed.** `playwright.config.ts` sizes
  workers from `cpus()` (capped at 8) and drops to 4 on CI. The four dev servers
  are shared across projects, so workers are the scaling knob, not servers.
  Each suite leases its own port block, and each dev-server child keeps Vite's
  optimizer cache below that lease so concurrent suites never write the same
  `node_modules/.vite` directory. Build specs that mutate `dist/`, `.vercel/`,
  or fixture source must copy the example into a per-test `.tmp` project first
  and remove it in `finally`; production-server specs ask the OS for a port.
- **Every E2E spec belongs to exactly one project.** A Playwright project
  picks its specs by name, and a spec no project names would never run.
  `e2e/projects.ts` lists each project's specs, and `playwright.config.ts`
  refuses to start when a spec in `e2e/` is in no list, in two, or listed but
  deleted. Add a new spec to the list for the dev server it needs.
- **E2E timeouts bound hangs, not latency.** The per-test and dev-server-boot
  budgets are deliberately generous. Timing-sensitive specs (pending navigation
  state, hover prefetch) assert on ordering and request counts, so a tight
  budget adds no coverage — it only turns a busy machine into a false failure.
  Assert on the observable behaviour instead of on how fast it happened. For
  the same reason local runs retry once and CI does not: several agent
  workspaces routinely run this suite at once, and re-running one spec is far
  cheaper than re-running `verify`. A real regression fails both attempts.

## Registry-install smoke

Every app in the repo resolves `@pracht/*` through workspace links and the root
tsconfig `paths`, so a published file that imports a package it never declared
still works here. The `Package install` workflow runs `pnpm pack:smoke`
(`scripts/pack-smoke.mjs`; run `pnpm build` first) to install the packages the
way npm users get them:

- `pnpm pack` every public package under `packages/`, so `workspace:` ranges
  are rewritten as on publish.
- Scaffold one app per adapter with the packed `create-pracht`, in a temp
  directory outside the workspace, and point every `@pracht/*` dependency,
  direct or transitive (pnpm `overrides`), at the tarballs.
- Install with `hoist: false` and the virtual store outside the app's
  `node_modules` — the layout of pnpm's global virtual store. Walking up from a
  package's real path then never reaches the app's own dependencies, so a
  package resolves only what its `package.json` declares, as under Yarn PnP.
- Run the app's `typecheck`, then `pracht build`. Between them a probe file
  fails if the adapter factory's published return type collapsed to `any`, or
  if declaration emit cannot name the type of an exported, unannotated adapter.
- For the Node adapter, serve `/` from the build, then again from an
  `npm install --omit=dev` copy, which must not contain `vite`,
  `@pracht/vite-plugin` or `@pracht/cli`.

`--adapter=node` (repeatable or comma-separated) limits the run; `--keep` keeps
the temp directory. The scaffold's deploy-only CLIs (`vercel`, `netlify-cli`)
are dropped from the smoke apps because `pracht build` never calls them.

Two consequences for package authors. A runtime package must not take a
dependency edge — not even an optional peer — on build tooling: npm keeps an
optional peer that the app has as a devDependency in `--omit=dev` installs, and
pnpm `--prod` installs its dependencies, which puts Vite in every production
image. That is why the adapters take the `PrachtAdapter` contract from
`@pracht/core/adapter` (`packages/framework/src/adapter.ts`), a package they
already peer on, instead of importing `@pracht/vite-plugin`, which re-exports
the same types. Each adapter also re-exports the type as `PrachtAdapter`, so
declaration emit can name an unannotated `export const adapter = nodeAdapter()`
(`packages/vite-plugin/test/adapter-declarations.test.ts` compiles that probe
against the built declarations). For the same reason core declares no `vite`
edge either: the contract's declarations name `vite`'s `Plugin` type, which is
present in any app that runs pracht's Vite plugin and degrades only
`vitePlugins()`' element type where it cannot resolve. Dev-only packages
such as `@pracht/cli` declare what they import (`vite`, as an optional peer).

## Upgrade smoke

`pnpm pack:upgrade` (`scripts/pack-upgrade.mjs`; run `pnpm build` first, needs
the npm registry) is the second job of the `Package install` workflow. It
proves an app built on the published packages survives the upgrade to this
checkout's:

- Scaffold one app per adapter with the published `create-pracht`
  (`--from=<version>`, default `latest`), install the published `@pracht/*`
  packages in pnpm's default layout, and build. The Node app is started and
  answers a page, `/api/health`, and the route-state fetch for `/`.
- Point every `@pracht/*` dependency at the packed tarballs (pnpm `overrides`),
  reinstall in place, run the published scaffold's `typecheck`, rebuild, and
  smoke-test the new build the same way.
- Node only: start the build the *published* version wrote on the *upgraded*
  `node_modules`. The generated server entry imports `@pracht/*` at runtime, so
  this is where a changed entry shape, manifest, or prerender format must keep
  a legacy read path. The other adapters bundle the runtime into their output.

`--adapter` and `--keep` work as for `pack:smoke`. The helpers both scripts
share live in `scripts/pack-shared.mjs`.

## Later (Phase 2 remaining)

No Phase 2 adapter ISG items are currently tracked here.

## Publishing the public docs

The `Publish docs` workflow deploys `examples/docs` to the `pracht-docs`
Cloudflare Worker after the `CI` workflow succeeds for a push to `main`.
It checks out the verified commit and skips deployment if `main` has advanced.
A manual run is available on `main` for retrying a failed publication.
Configure `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` in the GitHub
`docs` environment (repository secrets also work). The token must be able to
deploy the existing Worker to that account. The public domain remains
`https://pracht.resynapse.dev`.

Publication builds the workspace and docs, then writes
`dist/client/.well-known/pracht-build.json` with the commit SHA and SHA-256
hashes of the generated HTML, `llms.txt`, and agent-skills assets. After
`wrangler deploy`, the workflow fetches the public revision marker and compares
live content with the local build inventory, then drives the docs MCP server
(`initialize`, `tools/list`, one `docs_search` whose hits must be pages in that
inventory). Missing pages, stale content, an old deployment, and a broken MCP
endpoint fail the job, even if the deploy command succeeded.

To prepare and inspect the same release locally, from the repository root:

```sh
pnpm build
pnpm --filter @pracht/example-docs build
pnpm --dir examples/docs exec node scripts/docs-release.mjs write "$(git rev-parse HEAD)"
pnpm --dir examples/docs exec node scripts/docs-release.mjs check
```

The final command checks production; it does not publish. Pass another origin
to `check` to verify a preview deployment. Redirect/fallback documents
`404.html` and `200.html` are excluded from the successful-page inventory.

## External agent listings

Agents also find pracht outside the docs site:

- **MCP Registry.** `packages/cli/server.json` lists `pracht dev-mcp` as
  `io.github.JoviDeCroock/pracht` (npm package `@pracht/cli`, which carries the
  matching `mcpName`); `examples/docs/server.json` lists the docs site's remote
  MCP server as `io.github.JoviDeCroock/pracht-docs`. The `MCP Registry`
  workflow runs every six hours and after each docs publication, and
  `.github/scripts/publish-mcp-registry.mjs` publishes an entry only when the
  registry lacks that version and its target is live: the npm version must be
  published with the right `mcpName` (releases are staged and approved by hand,
  which is why this polls), and the remote endpoint must answer `initialize`.
  The CLI entry takes its version from `packages/cli/package.json`; bump the
  docs entry's `version` by hand when its metadata changes, because the
  registry rejects republishing a version. The `mcp-publisher` binary is pinned
  by version and SHA-256 in the workflow.
- **Context7.** `context7.json` at the repository root scopes indexing to the
  public docs pages and `skills/`, and carries the short rules agents see with
  the library.
- **GitHub topics** on the repository (`preact`, `mcp`, `llms-txt`, …) feed
  repository search.
