---
name: audit-bundles
version: 1.4.1
description: |
  Analyze a pracht production build for client bytes per route, heavy vendor
  chunks, and large dependencies, and recommend code-splitting and prefetch
  changes.
  Use for "audit bundles", "why is my JS so big", "bundle size per route",
  "what's in my vendor chunk".
allowed-tools:
  - Bash
  - Read
  - Grep
  - Glob
---

# Pracht Audit Bundles

`pracht build` measures each route's client payload; this skill attributes
the bytes and ranks the fixes.

Prerequisites: a vite config that registers the pracht plugin. Run `pracht`
through the project's package manager (`npx pracht …`, `pnpm exec pracht …`).
The audit rebuilds `dist/` (and `.vercel/output` on Vercel); say so before
starting. Never reuse a stale `dist/`.

## Step 1: Build with the analyze report

MCP: if `pracht dev-mcp` is registered, prefer its `inspect_*`, `doctor`, and `verify` tools to the CLI.

```bash
pracht build --json > "${TMPDIR:-/tmp}/pracht-analyze.json"
pracht inspect build --json > "${TMPDIR:-/tmp}/pracht-build.json"
cat dist/server/routing.json
```

`build --json` writes the analyze report to stdout (build logs go to stderr):

| Field | Meaning |
| ----- | ------- |
| `shared.chunks[]`, `shared.gzipBytes` | client-entry chunks every full-hydration route loads |
| `routes[].chunks[]` | route- and shell-specific chunks: `url`, `bytes`, `gzipBytes`, `sources` |
| `chunks[].sources[]` | the roots whose static import closure includes the chunk: `{ kind: "route" \| "shell" \| "island" \| "bootstrap" \| "client", file }` |
| `routes[].sharedImports[]` | shared chunks this route's own roots also import (sizes live in `shared`) |
| `routes[].routeGzipBytes`, `totalGzipBytes` | route-specific and total; routes sorted by total, descending |
| `routes[].hydration` | omitted means `"full"` |
| `budgets` | present when `pracht({ budgets })` is set: `{ ok, results[], unmatched[] }`; each result has `path`, `ok`, `gzipBytes`, `limitBytes` |

Exceeded budgets set exit code 1 while the report is still complete — read
it anyway, or pass `--no-budget-fail`.

**Every chunk reports `gzipBytes: 0`:** an older `@pracht/cli` measured
nothing under a sub-path `base` (in `routing.json`), and its budgets all
passed. Upgrade, or remeasure the saved report in place before ranking, then
check totals against `pracht({ budgets })` by hand:

```bash
node -e '
const fs=require("fs"),z=require("zlib"),f=process.argv[1];
const base=JSON.parse(fs.readFileSync("dist/server/routing.json","utf8")).base;
const r=JSON.parse(fs.readFileSync(f,"utf8"));
const sum=cs=>cs.reduce((n,c)=>n+(c.gzipBytes=z.gzipSync(fs.readFileSync("dist/client/"+c.url.slice(base.length))).length),0);
r.shared.gzipBytes=sum(r.shared.chunks);
for(const x of r.routes){x.routeGzipBytes=sum(x.chunks);x.totalGzipBytes=x.routeGzipBytes+((x.hydration??"full")==="full"?r.shared.gzipBytes:0);}
r.routes.sort((a,b)=>b.totalGzipBytes-a.totalGzipBytes);
fs.writeFileSync(f,JSON.stringify(r));' "${TMPDIR:-/tmp}/pracht-analyze.json"
```

## Step 2: Size CSS

Size CSS from `build.cssManifest` in the `inspect build` output — it
merges `dist/server/css-manifest.json`, so `hydration: "none"`/`"islands"`
routes keep their stylesheets. Never size CSS from
`dist/server/.vite/client-manifest.json`, which omits those routes. Keys are
module files: match each route's `file`, `shellFile` (from `inspect routes`),
and rendered islands by path suffix, and sum the union of their URLs once:

```bash
node -e '
const fs=require("fs"),z=require("zlib");
const base=JSON.parse(fs.readFileSync("dist/server/routing.json","utf8")).base;
const css=JSON.parse(fs.readFileSync(process.argv[1],"utf8")).build.cssManifest;
for(const [k,urls] of Object.entries(css)) console.log(k, urls.map(u=>u+" "+z.gzipSync(fs.readFileSync("dist/client/"+u.slice(base.length))).length).join(", "));' "${TMPDIR:-/tmp}/pracht-build.json"
```

## Step 3: Per-route payload

| Route | Hydration | Route JS (gz) | Shared (gz) | Total (gz) | CSS (gz) | LCP-class? |
| ----- | --------- | ------------- | ----------- | ---------- | -------- | ---------- |

| `hydration` | What the total means |
| ----------- | -------------------- |
| `"full"` | route + shell chunks + `shared` — the real cost |
| `"islands"` | islands bootstrap + **every** island chunk in the app — an upper bound; label it so |
| `"none"` | `0` — never flag for JS |

The report covers only route, shell, island, and entry chunks. For one built
document per hydration mode (`dist/client/<path>/index.html`; for an SSR-only
mode `curl` a running `pracht preview` on Node, Cloudflare, or static, else
mark it `unverified`), list any other `<script src>` (server-island swap
script, service-worker registration) as an extra line item.

`LCP-class?` is `yes` above 200 KB gz total, after the hydration adjustment.
Lead with `budgets` failures; with no budgets configured, suggest
`pracht({ budgets: { "*": "<current max + 10%>" } })` (see
<https://pracht.resynapse.dev/docs/reference/config>).

## Step 4: Chunk attribution

For each chunk over 20 KB gz:

1. **Fan-in** — count distinct routes whose `chunks` or `sharedImports`
   contain its `url`; a chunk in `shared.chunks` loads on every full route.
   Count a URL once per route. An `islands` route lists every island chunk,
   so its fan-in is an upper bound.
2. **Roots** — its `sources` name the route, shell, or island files that pull
   it in. Distinguish a static import (it is in the closure) from a dynamic
   `import()` in that root, which the report never counts.
3. **Packages** — if the build emits `.js.map` files beside the chunks
   (`build.sourcemap` on), list the `node_modules/<pkg>` entries of the map's
   `sources`. Otherwise grep the root files and their local imports for bare
   specifiers (`rg -n "from ['\"][^./]" <root files>`) and mark attribution
   `inferred`. Never grep minified chunks for package names.

| Finding | Severity |
| ------- | -------- |
| Budget failure | `error` |
| Chunk > 100 KB gz in `shared` or fan-in = every route, not Preact | `warn` — review (date, validation, icon, chart libraries) |
| Chunk fan-in = 1 route and > 50 KB gz | `warn` — split candidate |
| `islands` route above threshold | `info` — upper bound, verify per page |

For a split candidate, recommend in order: a smaller or tree-shakeable
alternative; `import()` inside the event handler that needs it; `lazy()` from
`@pracht/core` for a component below the fold. Only recommend deferral when
the dependency is not needed for first render.

## Step 5: Prefetch strategy

`pracht inspect routes --json` reports `prefetch` per route (`null` = default
`"intent"`).

| Strategy | Use for |
| -------- | ------- |
| `"intent"` (default; `"hover"` is an alias) | most routes |
| `"viewport"` | the few primary-nav destinations |
| `"none"` | large, rarely visited routes (admin, settings) |
| `<Link prefetch="render">` (link only) | the one obvious next page |

`<Link prefetch>` overrides the route's strategy for one anchor. Each
viewport prefetch runs a loader, so flag `"viewport"` on a large route linked
from every footer.

If every route is `"none"`, recommend `pracht({ client: { prefetch: false } })`
instead: it compiles prefetching out (about 1.6 KB gzip and one request).
Confirm nothing relies on it first — `route({ prefetch })` and `<Link
prefetch>` are then ignored and `prefetch()` is a no-op. See
<https://pracht.resynapse.dev/docs/prefetching#shipping-less-javascript>.

## Step 6: Chunk-group configuration

pracht appends one group (Preact → `vendor` chunk) to the app's
`build.rollupOptions.output` chunking, in whatever form the app uses. Check
the app's config:

| Config | Effect | Report |
| ------ | ------ | ------ |
| `output` is an array | pracht adds no vendor group (build warns) | `warn` — add `frameworkChunkGroups()` from `@pracht/vite-plugin` to each output's `codeSplitting.groups` |
| `codeSplitting: false` | no splitting at all | `warn` — every route ships one bundle |
| `codeSplitting` plus `advancedChunks` or `manualChunks` | only `codeSplitting` runs | `warn` — dead config |
| app group whose `test` matches `node_modules` | at equal priority it is declared first and absorbs Preact | `info` — give it a `test` excluding `preact`, or set `pracht({ vendorChunk: false })` and place `frameworkChunkGroups()` first |

To merge the long tail of small initial chunks, suggest:

```ts
// vite.config.ts
build: {
  rollupOptions: {
    output: {
      codeSplitting: { groups: [{ name: "app", test: /^(?!.*node_modules[\\/]preact)/, tags: ["$initial"], minSize: 20_000 }] },
    },
  },
}
```

Any grouping change must be verified: rebuild and diff the `<link
rel="stylesheet">` tags in `dist/client/**/index.html` against the previous
build — a broad group can drop or add per-route stylesheet links.

When a route ships no JS and its CSS is small on a cold-entry site (static
export, search landing pages), suggest `pracht({ inlineCss: true })` as `info`,
noting the cost: the same bytes in every document and no shared stylesheet
cache.

## Step 7: Report

1. **Top 10 routes by total gz** — the Step 3 table.
2. **Top 10 chunks by gz** — fan-in, roots, packages (`measured` or
   `inferred`).
3. **Suggestions** — ordered by KB saved × routes affected, each with a
   before/after estimate: "Lazy-load `chart.js` in `Chart`: −180 KB gz off
   `/dashboard/analytics`." The saving is `unknown` when attribution is
   `inferred` or the chunk mixes packages.

Do not edit code or config; surface the change and let the user choose.

$ARGUMENTS
