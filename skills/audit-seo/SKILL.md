---
name: audit-seo
version: 1.2.2
description: |
  Audit SEO per pracht route (`head()` titles, descriptions, Open Graph,
  canonicals, robots) and generate a `sitemap.xml` from the route manifest.
  Use for "audit SEO", "check meta tags", "generate a sitemap", "check OG
  cards", "review robots.txt".
allowed-tools:
  - Bash
  - Read
  - Write
  - Grep
  - Glob
---

# Pracht Audit SEO

Report-only audit of the rendered `<head>` of every indexable URL, plus a
`sitemap.xml` / `robots.txt` **draft**. Shell and route `head()` merge: the
route's `title`/`lang` win; `meta`, `link`, `script` concatenate (shell
first), so a tag set in both appears twice.

## Step 1: Inputs and build

MCP: if `pracht dev-mcp` is registered, prefer its `inspect_*`, `doctor`, and `verify` tools to the CLI.
Run `pracht` through the project's package manager (`pnpm exec pracht`, `npx pracht`).

```bash
pracht inspect routes --json   # needs a vite config registering the pracht plugin
pracht inspect build --json    # build.adapterTarget
pracht build                   # rewrites dist/; say so first
```

You also need the public origin (`https://example.com`) — take it from
`$ARGUMENTS`, else stop and ask; never guess one. Read `base` and
`trailingSlash` from `dist/server/routing.json`. Below, `<url>` is the origin
(or a served build's origin), then `base` without its trailing slash, then the
route path: `https://example.com/docs` + `/about`.

Candidate URLs — keep a path only when it matches a `routes[].path` as a
pattern (`/blog/hello` matches `/blog/:slug`), then deduplicate:

- every `dist/client/**/index.html` except `404.html` and `200.html`, as its
  directory path;
- every key of `dist/server/isg-manifest.json` (some ISG pages have no
  snapshot file);
- `ssr` routes (`render: null` is `ssr`) with no `:param` or `*` segment;
  for dynamic ones ask the user for URLs or list them as not covered. Never
  request a pattern itself.

`render: "spa"` routes serve crawlers only the shell's `Loading()` — if one
should be indexed, flag it `warn` and hand it to `/tune-render-mode`.

## Step 2: Read the rendered head per URL

Read status, headers, and HTML from one anonymous GET per URL (`curl -si
<url>`, no cookies) against a served build. Node, Cloudflare, static: `pracht
preview --skip-build` in the background on `$PORT` or 3000, stopped when done. Netlify/Vercel: a
deployed preview URL; without one, read `ssg` pages from
`dist/client/<path>/index.html` and mark their headers and every other URL
`unverified`.

Exclude, listing each with its reason: a URL that does not answer `200` HTML
(redirect, `401`/`403`, other status), and one with `<meta name="robots">` (or
a crawler name) or `X-Robots-Tag` saying `noindex` or `none`. Without a served
build, exclude routes whose middleware rejects anonymous requests
(`requireSession()`; see `/audit-auth`).

| Check | Expected | Severity if not |
| --- | --- | --- |
| `<title>` | present, 30–60 chars, unique | `warn` |
| `meta description` | present, 70–160 chars, unique | `warn` |
| `og:title`, `og:description` | present | `warn` |
| `og:image` | exactly one, absolute URL, ≥ 1200×630 | `warn` |
| `og:url`, `link rel=canonical` | exactly one each, the public `<url>` in the canonical slash spelling | `warn` |
| `twitter:card` | `summary_large_image` for content pages | `info` |
| `<html lang>` | set (shell or route `head().lang`) | `warn` |
| JSON-LD | optional | `info` |

Canonical spelling: under `trailingSlash: "always"` paths end in `/`; otherwise
they do not. The root keeps its slash, and a last segment containing a dot
(`/feed.xml`) never gets one. With `trailingSlash: "ignore"` (the default) every page answers at
both spellings — recommend `"always"` or `"never"` (308 to the other), or a
canonical on every page.

Fixes go in the route's `head()` (`title`, `lang`, `meta`, `link`, `script`).
For a default OG image, do not put `og:image` in the shell (routes that set
their own then emit two); recommend a shared helper every route `head()` calls
with a default image. Locale alternates (`hreflang`) belong to `/add-i18n`.

## Step 3: `robots.txt`

Crawlers read only `<origin>/robots.txt`. `public/robots.txt` is served at
`<base>robots.txt`, so it works only at `base: "/"`; under a sub-path, hand
the draft to the origin's owner. API routes mount under `<base>api/` and
cannot serve it — flag a `src/api/robots.ts` as `warn`.

If absent, draft:

```
User-agent: *
Allow: /
Disallow: <base>api/
Sitemap: <origin><base>sitemap.xml
```

If present: `error` on `Disallow: /`; `warn` on a `Sitemap:` line that does
not resolve and on patterns that match no route or block an indexable one.

## Step 4: `sitemap.xml` draft

URL set: the Step 1 candidates minus the Step 2 exclusions. ISG keys are encoded; HTML directories are decoded on `static` and
`cloudflare` targets and encoded elsewhere. Percent-encode each segment of a
decoded path once (`encodeURIComponent`) and leave encoded paths as they are.
Write each `<loc>` as the public `<url>` in the canonical spelling, with `&`
escaped as `&amp;`. Write the drafts to `seo-draft/sitemap.xml` and
`seo-draft/robots.txt` (if they exist, show the diff before replacing) —
never into `public/` or `dist/` without the user's confirmation.

| Ship as | When |
| --- | --- |
| copy the draft to `public/sitemap.xml` | any target; regenerate when routes or `getStaticPaths` change |
| GET handler in `src/api/sitemap.ts` | serverful targets with DB-driven URLs only (a static build fails on API routes); served at `<base>api/sitemap`, so the robots `Sitemap:` line must point there |

## Step 5: Verify

Against the Step 2 server only (skip the requests if Step 2 had none) — never
request the production origin without the user's go-ahead:

```bash
ORIGIN=https://example.com LOCAL=http://localhost:3000   # LOCAL: the Step 2 origin
xmllint --noout seo-draft/sitemap.xml   # or: python3 -c 'import sys,xml.dom.minidom as m; m.parse(sys.argv[1])' seo-draft/sitemap.xml
grep -o '<loc>[^<]*' seo-draft/sitemap.xml | sed -e "s#<loc>$ORIGIN#$LOCAL#" -e 's#&amp;#\&#g' \
  | while read -r u; do curl -s -o /dev/null -w '%{http_code} %{url_effective}\n' "$u"; done
```

Every line must be `200` — a `308` means the spelling disagrees with
`trailingSlash`, a `404` a wrong base or path.

## Step 6: Report

| URL | Severity | Title | Description | OG image | Canonical | Verdict |
| --- | --- | --- | --- | --- | --- | --- |

`error`: site blocked by robots, gated URL in the sitemap. Roll up each
URL as `complete` / `partial` / `missing`, grouped by verdict. Do not edit
`head()` exports.

$ARGUMENTS
