---
name: audit-seo
version: 1.1.1
description: |
  Per-route SEO audit: `head()` coverage, title and description presence, Open
  Graph and Twitter cards, canonicals, robots rules, plus a `sitemap.xml`
  generated from the route manifest.
  Use for "audit SEO", "check meta tags", "generate a sitemap", "are my OG cards
  set", "review robots.txt".
allowed-tools:
  - Bash
  - Read
  - Write
  - Grep
  - Glob
---

# Pracht Audit SEO

Pracht owns the document. Per-route SEO lives in the `head()` export
returning `{ title?, lang?, meta?, link?, script? }`. This skill audits
coverage and generates the static SEO artifacts.

## Step 1: Inventory

MCP: when the pracht MCP server is registered (docs/MCP.md), prefer its
`inspect_routes`/`inspect_api`/`inspect_build`/`doctor`/`verify` tools over
shelling out.

```bash
pracht inspect routes --json
```

Prerequisite: `pracht inspect` needs a vite config with the pracht plugin
wired up; run from the app root.

For every route file, read the `head()` export (and the shell's `head()` for
inherited values).

## Step 2: Per-route checklist

For each route, capture presence and quality:

| Field                                    | Expected                          |
| ---------------------------------------- | --------------------------------- |
| `title`                                  | 30-60 chars, unique per route     |
| `meta` `description`                     | 70-160 chars, unique per route    |
| `meta` `og:title`                        | Present (often = `title`)         |
| `meta` `og:description`                  | Present                           |
| `meta` `og:image`                        | Absolute URL, ≥ 1200×630          |
| `meta` `og:url`                          | Absolute, canonical               |
| `meta` `twitter:card`                    | `summary_large_image` for content |
| `link` `canonical`                       | Absolute URL                      |
| `script` (JSON-LD)                       | Optional; see Step 6              |
| `lang`                                   | Set on root or via shell          |

Skip SPA-only / non-indexable routes (admin, dashboard) — flag as "noindex
candidate" if they don't already declare it.

## Step 3: Cross-route checks

- **Duplicate titles** across routes — list collisions.
- **Duplicate descriptions** — same.
- **Missing canonical** on any route that has any `?query` variants.
- **Missing OG image** — most common issue; recommend a default image at
  shell level so every route inherits one.

## Step 4: `robots.txt`

Prefer the `src/robots.ts` file convention over a hand-written file. It is
served at `/robots.txt` in dev and written to `dist/client/robots.txt` on
build (every adapter, static included):

```ts
import { defineRobots } from "@pracht/core";

export default defineRobots({
  rules: { userAgent: "*", allow: "/", disallow: ["/api/", "/admin/"] },
  sitemap: "https://<domain>/sitemap.xml",
});
```

Fall back to `public/robots.txt` only for a file that must stay verbatim.
If both exist, the generated file overwrites `public/robots.txt` at build
(and `pracht build` warns) — flag it. `robots.txt` MUST be served at the
origin root; a `src/api/robots.ts` handler serves `/api/robots`, so flag any
as `warn`: dead weight that does not serve `/robots.txt`.

If present, validate:
- A `Sitemap:` line pointing at the real sitemap URL (Step 5).
- No accidental `Disallow: /` (full-site block).
- Path patterns match real routes (cross-reference with the manifest).

## Step 5: sitemap

Prefer the `src/sitemap.ts` file convention. It is served at `/sitemap.xml`
in dev and written to `dist/client/sitemap.xml` on build. `ctx.pages` holds
every concrete page path (static routes plus `getStaticPaths()` instances of
SSG/ISG routes), so filter by **indexability**, not prefetch strategy: drop
routes under auth middleware and routes declaring a `robots`/`noindex` meta.
Every `url` must be absolute, so build it from the site origin:

```ts
import { defineSitemap } from "@pracht/core";

export default defineSitemap(({ pages }) =>
  pages
    .filter((path) => !path.startsWith("/dashboard"))
    .map((path) => ({ url: `https://<domain>${path}`, changeFrequency: "weekly" })),
);
```

Set `changeFrequency` from the route's revalidate policy: `timeRevalidate`
→ `weekly` if `> 86400s`, `daily` if `> 3600s`, `hourly` otherwise.
Offer the file as a draft; do not hand-write `public/sitemap.xml` or an
`src/api/sitemap.ts` route.

## Step 6: Structured data (optional)

If the user asks, scaffold JSON-LD via the `head()` export's native `script`
field — `HeadMetadata` supports `script?: HeadScriptDescriptor[]`, where each
descriptor takes attributes plus `children` for the inline body:

```ts
export function head() {
  return {
    script: [
      {
        type: "application/ld+json",
        children: JSON.stringify({ "@context": "https://schema.org", ... }),
      },
    ],
  };
}
```

No shell-level custom `<script>` JSX is needed. This is opt-in — do not push
it on every audit.

## Step 7: Report

| Route | Severity | Title | Description | OG image | Canonical | Verdict |
| ----- | -------- | ----- | ----------- | -------- | --------- | ------- |

Primary severity per finding: `error` (site blocked by robots, auth-gated
route in sitemap), `warn` (missing title/description/OG image/canonical on an
indexable route), `info` (nice-to-haves like JSON-LD). Keep the
`complete`/`partial`/`missing` verdict as a secondary per-route rollup,
grouped by verdict.

## Rules

1. Use the resolved manifest — shell `head()` inheritance matters.
2. Never auto-write `src/sitemap.ts` or `src/robots.ts` without user
   confirmation; offer the file as a draft.
3. Recommend a default OG image at the shell level — single highest-leverage
   fix.
4. Auth-gated routes should NOT appear in sitemaps.
5. Cross-reference with `tune-render-mode` — SSG routes are the sitemap
   candidates; SSR routes need decision per case.

$ARGUMENTS
