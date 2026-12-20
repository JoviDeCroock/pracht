---
name: tune-render-mode
version: 1.3.1
description: |
  Recommend a render mode (ssg, isg, ssr, spa) for each pracht route from what
  its loader, shell, and middleware read per request and what the adapter
  supports, then apply the changes after confirmation.
  Use for "tune render modes", "should this route be SSG", "review SSG/ISG/SSR
  choices", "make my site faster".
allowed-tools:
  - Bash
  - Read
  - Edit
  - Write
  - Grep
  - Glob
  - AskUserQuestion
---

# Pracht Tune Render Mode

Recommend the cheapest render mode each route can use without serving one
visitor's page to another. Propose-then-apply: show the table and exact diffs,
apply **only after the user confirms** (per route or as a batch).

Facts the decision rests on:

- `ssg` and `isg` render on a sanitized `GET` — path only, no cookies, auth,
  or query string — and every visitor gets that HTML. Middleware does not run
  for visitors on the stored HTML.
- A dynamic `isg` route caches only the paths `getStaticPaths()` returns;
  other paths render per request, uncached (Cloudflare with `cache: true`
  edge-caches them too).

## Step 1: Enumerate

MCP: if `pracht dev-mcp` is registered, prefer its `inspect_*`, `doctor`, and
`verify` tools.

```bash
pracht inspect routes --json
```

Per route capture `path`, `file`, `loaderFile`, `shellFile`, `render`,
`revalidate`, `middleware`, `hydrationEffective`, `streaming`; plus the
top-level `mode` (`manifest` or `pages`). Read the adapter call in
`vite.config.ts`.

## Step 2: Classify each route's request path

Read the loader (`loaderFile` if set, else the route `file`), each middleware
in `middleware`, and the `loader`, `head()`, and `headers()` of both the route
and its `shellFile`, plus helpers they call. Tag the route with the **most
request-dependent** thing any of them does:

| Tag | Reads |
| --- | --- |
| `none` | no loader anywhere, no request-reading middleware |
| `static` | imports, files, public APIs, a DB/CMS queried without request input, `serverEnv` secrets |
| `param` | `params` only (plus `static` sources) |
| `request` | headers, query, `Accept-Language`, geo; on Cloudflare, any binding (`context.env.DB`, KV) — bindings are absent while the build prerenders |
| `personal` | cookies, session, auth headers, `context.user` |
| `gated` | middleware that redirects, returns 401/403, or sets per-visitor headers |

## Step 3: Decide

| Tag | Recommend | Notes |
| --- | --- | --- |
| `none` | `ssg` | |
| `static`/`param`, source changes only on deploy | `ssg` | |
| `static`/`param`, source changes between deploys (CMS, prices) | `isg` + `timeRevalidate(N)` | |
| `param` (either row above) | + `getStaticPaths()`: every path if bounded, the hot paths if open-ended | |
| `request` | `ssr` | to cache it, move the varying value into the path (`/:lang/…`) and re-classify as `param` |
| `personal`, most of the page | `ssr` | |
| `personal`, only a small part (cart count, "signed in as") | `ssg`/`isg` + server island | see below; not on `staticAdapter` |
| `gated` | `ssr`, or `spa` when no SEO is needed | an `ssg`/`isg` route behind a gate is an `error`: its HTML is public |
| no SEO need, heavy client UI, post-login | `spa` | |

Then apply the adapter limits:

| Adapter | Allowed modes | ISG mechanism |
| --- | --- | --- |
| Node | all | filesystem cache; serves stale, refreshes in place |
| Cloudflare | all | Workers Cache API per colo; webhook purge is per colo |
| Netlify | all | durable CDN cache, window = `max-age`; webhook purges the cache tag globally |
| Vercel | all | native ISR on Node functions; webhook needs `PRACHT_REVALIDATE_TOKEN` at build time |
| Static | `ssg`, and `spa` without route or shell loader | none — never recommend `isg` or `ssr` |

For every route moved to `isg`, finish with `/configure-isg` (webhook policy,
token, adapter cache options).

**Server island** for a small personal part: a `src/server-islands/` module
whose `loader` authorizes from `context` itself (props are untrusted), listed
in the page's `export const serverIslands = [CartCount]` and rendered as
`<CartCount fallback={…} />` — <https://pracht.resynapse.dev/docs/server-islands>.

Out of scope: hydration tuning (`/audit-islands`). For an `ssr` + `full`
route whose loader awaits one clearly slower source, suggest `defer()` +
`streaming: true` with a `<Suspense>` boundary.

## Step 4: Report

| Route | Current | Recommended | Severity | Reason |
| ----- | ------- | ----------- | -------- | ------ |

`error`: broken or leaking today (`ssg`/`isg` with a `request`, `personal`,
or `gated` tag; a mode the adapter rejects). `warn`: works but mis-tuned
(`ssr` with tag `none`). `info`: optional (server island split, streaming).

## Step 5: Propose diffs, then apply on confirmation

Compute each route's resulting options (groups pass `render`, `hydration`,
`streaming` down to children) and include every dependent change in the diff:

| Change | Also do |
| --- | --- |
| → `isg` (manifest) | add `revalidate: timeRevalidate(N)`, import it from `@pracht/core` |
| → `isg` (pages) | add `export const REVALIDATE = N` (positive integer; time-only — eject for webhooks) |
| `isg` → anything else | remove `revalidate` / `REVALIDATE` (pages mode fails the build if it stays) |
| → `ssg`/`isg`/`spa` with effective `streaming: true` | remove `streaming` / `STREAMING`; if a group sets it, `streaming: false` on the route |
| → `spa` with inherited `hydration` other than `full` | `hydration: "full"` on the route |
| dynamic → `ssg`/`isg` | add `getStaticPaths()` if missing |
| → server island | Write the new `src/server-islands/<Name>.tsx`; edit the page or shell |

Where the edit lands:

- **Manifest** (`mode: "manifest"`): the route's or group's `render` in
  `src/routes.ts`. Change a group only when every child gets the same mode.
- **Pages** (`mode: "pages"`): `export const RENDER_MODE = "ssg"` in the page
  file (default `"ssr"`, or `pracht({ pagesDefaultRender })` in
  `vite.config.ts` — change that instead when most pages move together).

Ask with `AskUserQuestion`, then apply only the approved edits.

## Step 6: Verify

If `.pracht/app-graph.json` exists, show `pracht plan` output and ask before
running `pracht plan --write`. Then:

```bash
pracht verify --json
pracht build
pracht inspect routes --json
```

`build` is the only proof prerendering works; `inspect` must report each new
`render`. For every route moved to `ssg`/`isg` (Node, Cloudflare, static),
fetch it from `pracht preview` with and without the session cookie: the
bodies must match. Report any failure and the edit that caused it.

$ARGUMENTS
