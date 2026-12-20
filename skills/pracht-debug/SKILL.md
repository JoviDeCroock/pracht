---
name: pracht-debug
version: 1.8.1
description: |
  Root-cause debugging for pracht apps: route matching (manifest and pages
  router), loader and API errors, rendering and hydration, middleware, HMR,
  and build or prerender failures. Use for "debug this pracht route", "pracht
  page is blank", "hydration mismatch", "404 on my route", "loader not
  running", "middleware not applied", "pracht build fails".
allowed-tools:
  - Bash
  - Read
  - Write
  - Edit
  - Grep
  - Glob
  - AskUserQuestion
---

# Pracht Debug

**Iron law: no fix without a root cause.** Reproduce the symptom, read the
relevant source, explain *why* it breaks, fix it, then run the "Prove the
fix" block. Never say "this should fix it."

## Step 0: Context

MCP: if `pracht dev-mcp` is registered, prefer its `inspect_*`, `doctor`, and `verify` tools to the CLI.

```bash
pracht inspect routes --json   # "mode": "manifest" | "pages", plus every route's path, file, render, hydration, middleware
pracht inspect build --json    # build.adapterTarget; css/js manifests are empty until `pracht build`
```

`pracht dev` serves port 3000 unless `--port` or `$PORT` is set. Under a Vite
`base`, prefix curl URLs with it; `pracht explain` takes the base-free path.

## Instruments

| Tool | Answers |
| ---- | ------- |
| `pracht explain /path --json` | Which route a concrete URL matches and how it loads and navigates |
| `pracht doctor --json` / `pracht verify --json` (`verify --changed` while iterating) | Broken wiring, missing modules, framework checks |
| `pracht docs --search <query>` | Documented behavior in the installed version — check before calling something a bug |
| `curl http://localhost:3000/_pracht.json` | The resolved graph from a running dev server |
| MCP `get_runtime_diagnostics({ url: "http://localhost:3000/" })` | Retained server errors with route, phase, file, and stack; request the failing URL first. Not for browser errors or adapter-owned dev servers (Cloudflare: use `wrangler` logs) |
| `Server-Timing` on dev SSR responses | `mw` / `loader` / `render` ms — which phase is slow |
| `curl -H 'x-pracht-route-state-request: 1' http://localhost:3000/path` | The loader JSON a client navigation receives (serverful targets) |
| `<script id="pracht-state" type="application/json">` in the HTML | The hydration state of a full-hydration page |
| `pracht_route`, `pracht_loader_data`, `pracht_islands`, `pracht_last_error`, `pracht_page_tools` | Dev-only WebMCP page tools in an agent-driven browser tab (registered unless `pracht({ devPageTools: false })`) |

## Symptom → first check

| Symptom | Go to |
| ------- | ----- |
| 404 on a URL that should exist | §1, then §4 "404" |
| Wrong page renders | §1 |
| `<Link route>` / `href()` type error, `Unknown pracht route id` | §2 |
| 500, error overlay, loader data missing or wrong | §3 |
| Blank page, hydration banner, hooks return defaults on the server | §4 |
| Auth or redirect not applied | §5 |
| `/api/*` 404 or 405 | §6 |
| Edit not picked up in dev | §7 |
| `pracht build` fails or prod differs from dev | §8 |

## 1. Route matching

Run `pracht explain /the/path --json` first.

| `mode` | Where routes come from | Order |
| ------ | ---------------------- | ----- |
| `manifest` | `route()` / `group()` in `src/routes.ts`; module paths like `"./routes/home.tsx"` are relative to it | Declaration order, first match wins. The dev warning `Route "..." can never match: the earlier route "..." matches every URL it does` means move the specific route up |
| `pages` | Files under `pagesDir`: `[id].tsx` → `:id`, `[...path].tsx` → `*` | Static before dynamic before catch-all. `_`-prefixed files and directories and `*.test.*` never become routes |

- No match: fix the path or file, then `pracht doctor --json` for a module
  that does not resolve.
- Matched but still 404: the 404 came from the route — see §4 "404".

## 2. Typed routes and links

- Type errors on `<Link route>`, `href()`, or `navigate({ route })`: run
  `pracht typegen --check`; regenerate with `pracht typegen` if stale.
- Confirm the id in `pracht inspect routes --json`; fallback ids change when
  the path changes. `:id`, `*`, and `:path*` params are required.
- Runtime `Unknown pracht route id "..."`: dev appends `Did you mean "..."?`;
  production throws it bare. Check the typo, then that the component renders
  inside the pracht route tree.

## 3. Loader and API errors

- Request the URL, then read `get_runtime_diagnostics` or the terminal: the
  error names route, phase, and file.
- Loader data must be serializable (no functions, no cycles). A `Date`
  arrives as a string unless `pracht({ client: { richData: true } })` is set;
  with it, an unsupported value fails with an error naming its path.
- Loader args are `{ request, params, context, signal, url, route, pathname,
  search, root, waitUntil }`; `search` is the parsed `search` export's output,
  or the raw query record without one.
- Plain API handlers return a `Response`; `defineApi()` handlers may return a
  JSON value.
- Slow page: read `Server-Timing` before the code.

## 4. Rendering

| Symptom | Cause and check |
| ------- | --------------- |
| Blank page | Route is `render: "spa"` (no SSR content by design) or the client threw — check the browser console and `pracht_last_error` |
| Hydration banner (dev) | Banner lists each mismatched component. Usual causes: time or locale-dependent output, `window`/`document`/`localStorage` during render, branching on client-only state |
| Mismatch only in production | Build with `pracht({ client: { hydrationWarnings: true } })`, run the §8 command, walk the pages, read the console. Remove the option before shipping |
| Server HTML of *every* page has `useLocation()` = `/`, `useParams()` = `{}`, `useRouteData()` = `undefined`, client is correct | Two copies of `@pracht/core` in SSR: a `@pracht/*` package listed in `ssr.external`. Remove it |
| `Unknown shell "..." for route "..."` | Register it in `defineApp({ shells })` (manifest) or add `_app.tsx` to the directory (pages) |
| 404 on a matched URL | A loader or middleware threw `notFound()`, or the route's own `ErrorBoundary` rendered it. Dev 404s for unmatched URLs list every route unless the app declares `notFound` |

## 5. Middleware

| Check | Manifest | Pages |
| ----- | -------- | ----- |
| Registered | `defineApp({ middleware: { name } })` and `middleware: ["name"]` on the route or group; an unknown name throws `Unknown middleware "..."` at manifest load | One root `src/pages/_middleware.ts` exporting `middleware`; a nested `_middleware` or `_middleware/` directory is a build error |
| Applies to | The routes and groups that list it | Every page route |
| API routes | Only `defineApp({ api: { middleware } })` | Never; wrap the handler |
| Prerendered (`ssg`/`isg`) pages | Not for the stored HTML (built or regenerated without the visitor); it does run for client navigations and unlisted dynamic paths | Same |

| Bug | Error |
| --- | ----- |
| Missing `return next()` | `Middleware "..." did not return a Response` |
| Calling `next()` twice | `Middleware "..." called next() multiple times` |
| Replacing `context` instead of mutating it | Silent: later code never sees the value; assign properties on the existing object |

## 6. API routes

- Files under `src/api/` are auto-discovered: `src/api/health.ts` →
  `/api/health`, `src/api/users/[id].ts` → `/api/users/:id`. Inventory:
  `pracht inspect api --json`.
- Named method exports (`GET`, `POST`, …) or one default handler that
  branches on `request.method`. A missing method with no default is `405`.

## 7. Dev server and HMR

`pracht()` must be in `vite.config.ts` plugins.

| Edit | Effect |
| ---- | ------ |
| `src/routes.ts` or a module it imports routes from | Routes reapplied, banner reprinted, page reloads (Cloudflare restarts its dev server) |
| Route, shell, or island component | Fast Refresh; route/shell edits also re-fetch active loader data |
| Adding/removing a `loader` or `head` export; editing a route/shell with `headers()` | Full reload |
| Any module of a `hydration: "islands"`/`"none"` route (incl. Markdown/MDX) | Full reload; full-hydration ones get Fast Refresh |
| Files under the routes, shells, middleware, api, server, islands, server-islands, capabilities dirs (or `pagesDir`) | Server module invalidated; next request uses the new code |

If an edit is not picked up, check the file is under the directory the plugin
options configure (`routesDir`, `apiDir`, …), then restart `pracht dev` once to
rule out a stale graph.

## 8. Build and production

`pracht build` runs the client and server builds, then prerenders `ssg`/`isg`
routes:

| Prerender result | Serverful adapter | Static export |
| ---------------- | ----------------- | ------------- |
| Redirect or 4xx | Warned `returned status <n>, skipping`; served live instead | Build fails |
| 5xx | Build fails with the underlying error | Build fails |
| Every attempted path non-200 | Build fails (`No SSG/ISG pages were prerendered`) | Build fails |
| A route is not `ssg`/`spa` | Not applicable | Build and `verify` fail |

Fix the shared loader or render dependency named in the error. Then compare
production locally:

| Adapter | Command |
| ------- | ------- |
| Node, Cloudflare (`wrangler dev`), static | `pracht preview` |
| Netlify | `pracht build && netlify dev` (`pracht preview` exits with guidance) |
| Vercel | `vercel build && vercel dev`, or a preview deployment |

Confirm `pracht({ adapter })` matches the deploy target
(`pracht inspect build --json`).

## Prove the fix

```bash
curl -i http://localhost:3000/the/failing/path   # or re-run the failing test or build
pracht verify --json
pracht typegen --check                           # if route paths or ids changed
```

Report the root cause, the change, and the before/after evidence.

$ARGUMENTS
