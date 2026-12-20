---
name: audit-headers
version: 1.3.1
description: |
  Audit security headers in a pracht app: `headers()` exports that weaken the
  defaults, static hosts that drop them, and HSTS and CSP choices.
  Use for "audit security headers", "check CSP", "harden headers", "set up
  HSTS".
allowed-tools:
  - Bash
  - Read
  - Grep
  - Glob
---

# Pracht Audit Headers

What the framework guarantees: four defaults on every framework response
(SSR pages, route state, API, capabilities, 404s) and on static/ISG files
served by `@pracht/adapter-node`, `-cloudflare`, `-netlify`, and `-vercel`:

| Header | Default |
| ------ | ------- |
| `permissions-policy` | `accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()` |
| `referrer-policy` | `strict-origin-when-cross-origin` |
| `x-content-type-options` | `nosniff` |
| `x-frame-options` | `SAMEORIGIN` |

A `headers()` export or middleware-set value wins over a default, even a
weaker one. The framework never
sets `strict-transport-security`, `content-security-policy`, or
`cross-origin-*`.

Not findings — do not report:

- A response with `Cache-Control: immutable` and a script, stylesheet, font,
  or `.map` type carries only `nosniff`.
- A `101` WebSocket handshake is returned exactly as the handler built it.

Prerequisites: a vite config that registers the pracht plugin; run `pracht`
through the project's package manager (`npx pracht …`, `pnpm exec pracht …`).
Step 1 rebuilds `dist/`; say so before starting.

## Step 1: Inventory header sources

```bash
pracht inspect routes --json
pracht build
pracht inspect build --json
```

MCP: if `pracht dev-mcp` is registered, prefer its `inspect_*`, `doctor`, and `verify` tools to the CLI.

| Source | Applies to | Where |
| ------ | ---------- | ----- |
| shell `headers()` | documents under the shell | `routes[].shellFile` (and `notFound`'s) |
| route `headers()` | that route's documents; overrides the shell per header name | `routes[].file` (a `headers` export in `loaderFile` is never read — `warn` as dead code; follow re-exports) |
| middleware | anything it wraps, after `headers()` | middleware files that set headers on the `next()` response |
| API handlers | their own `Response` | each `file` from `pracht inspect api --json` — APIs have no `headers()` export |
| host config | static files served outside a pracht handler | `_headers`, `vercel.json`, CDN config |

Merge per document: shell, then route, then middleware; a `Response` a loader
returns skips `headers()`. Grade the final value, not each declaration.

## Step 2: Weakened defaults and uncovered hosting

1. Flag any of the four default names set to a weaker value
   (`x-frame-options: ALLOWALL`, a `permissions-policy` granting `camera=*`,
   `referrer-policy: unsafe-url`) as `error`.
2. Read `build.adapterTarget`:

| `adapterTarget` | Static/ISG files | Finding |
| --------------- | ---------------- | ------- |
| `node`, `vercel` | defaults applied by the adapter (Vercel: generated `.vercel/output/config.json`) | none |
| `cloudflare` | applied only where the Worker runs first (wrangler `assets.run_worker_first`) | `warn` if `pracht verify` flags `run_worker_first`, or its pattern list skips documents |
| `netlify` | function responses carry them; the adapter writes `dist/client/_headers` for static paths | `warn` if a hand-authored `_headers` (the build logs it) lacks the four defaults |
| `static` | nothing applies the defaults or any route `headers()` | `warn` — give the host config for the four defaults plus every route header |
| any, but `dist/client` deployed to a separate CDN | nothing | `warn` — same host config |

Ask the user only when the repo shows no deploy path.

## Step 3: HSTS

Grep for `strict-transport-security`. If absent, recommend (`warn` for a
production app):

```ts
"strict-transport-security": "max-age=63072000"
```

Add `includeSubDomains` and `preload` only when the user confirms every
subdomain stays HTTPS-only for good. A shell `headers()` covers documents
only; set HSTS at the host or TLS terminator to cover API and static
responses too.

## Step 4: Content-Security-Policy

Draft from the recipe's starter policy, returned from the shell `headers()`:

```ts
"content-security-policy": [
  "default-src 'self'", "base-uri 'self'", "object-src 'none'",
  "frame-ancestors 'self'", "form-action 'self'", "script-src 'self'",
  "style-src 'self'", "img-src 'self' data:", "font-src 'self'",
  "connect-src 'self'",
].join("; "),
```

Then:

1. Add external origins per directive: grep for fetch URLs, image and font
   URLs, `<script src>`, `<link href>`, CSS `@import`, iframe sources.
2. Inline code pracht generates:

| Trigger (grep / inspect) | Emits | SSR fix | SSG/ISG fix |
| ------------------------ | ----- | ------- | ----------- |
| `defineFont(`, `inlineCss: true`, `viewTransitions: true` | inline `<style>` | `styleNonce` from shell `head()` + `'nonce-…'` in `style-src` | keep CSS linked; allow by hash (`viewTransitions`: `'sha256-SREix9zPMZHrSuo8zRSjb672r1gsHIh96MJuaZq6iJo='`) |
| any route with non-null `speculation` | `<script type="speculationrules">` on **every** document | `scriptNonce` from shell `head()` + nonce in `script-src` | the CSP keyword `'inline-speculation-rules'` in `script-src` |
| route with `streaming: true` | inline scripts for deferred data | `scriptNonce` + nonce | — (streaming is SSR only) |
| `head()` returning inline `script` (JSON-LD) | inline script | hash of the exact content | hash |

The nonce comes from a middleware that sets `context.cspNonce` per request
(see <https://pracht.resynapse.dev/docs/recipes/csp>). `<script
id="pracht-state" type="application/json">` and the server-island script need
nothing. Never add `'unsafe-inline'` or `'unsafe-eval'` without a documented
reason. Present the policy as a draft with the purpose of each origin.

## Step 5: Prerendered headers

Prerendering fails on `set-cookie`, `authorization`, `proxy-authorization`,
`www-authenticate`, `proxy-authenticate`, or secret-shaped custom `x-*` names
in an `ssg`/`isg` route's headers — flag those `headers()` sources as `error`
before the build does.

Then read `dist/server/headers-manifest.json` (absent when nothing is
prerendered). In version 2 a path's headers are `sets[paths[path]]`; older files key by
path.
Flag innocuously named headers whose value is user- or request-specific
(`warn`): they are replayed to every visitor. Secret values belong to
`/audit-secrets`.

## Step 6: Verify the served headers

Serve the Step 1 build (`pracht preview --skip-build`, on `$PORT` or 3000, for
Node, Cloudflare, and static — start it in the background, wait for the port,
stop it when done; a deployed preview URL for Netlify/Vercel) and `GET` one of
each:

```bash
curl -s -o /dev/null -D - http://localhost:3000/<ssr-route>
curl -s -o /dev/null -D - http://localhost:3000/<ssg-or-isg-route>
curl -s -o /dev/null -D - http://localhost:3000/api/<GET-route>
curl -s -o /dev/null -D - http://localhost:3000<an /assets/ URL from build.jsManifest>
```

Compare each against the final values from Step 1 and the expected CSP/HSTS.
Then load an SSR and an SSG page in a browser, navigate client-side, and check
the console for `Content-Security-Policy` violations. If the deploy host
cannot be reached, mark hosting findings `unverified`.

## Step 7: Report

| Source / URL | Header | Final value | Severity | Fix |
| ------------ | ------ | ----------- | -------- | --- |

Order: `error` (prerender-breaking headers, weakened defaults), `warn`
(uncovered hosting, missing HSTS, user-specific prerendered headers, dead
`headers` exports), `info` (CSP draft; COOP/COEP only if the user needs
`SharedArrayBuffer`). Give the exact code or host-config change for each.

Do not edit files or re-add the four defaults in app code; propose patches.

$ARGUMENTS
