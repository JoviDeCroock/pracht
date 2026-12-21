---
name: configure-isg
version: 1.1.2
description: |
  Set up ISG revalidation for the project's adapter (Node, Cloudflare,
  Netlify, Vercel): `timeRevalidate`/`webhookRevalidate`, the authenticated
  `/__pracht/revalidate` webhook, Cloudflare Workers Caching, and local
  verification. Use for "set up ISG", "configure revalidation", "add a
  revalidation webhook", "my ISG page never updates".
allowed-tools:
  - Bash
  - Read
  - Edit
  - Write
  - Grep
  - Glob
  - AskUserQuestion
---

# Pracht Configure ISG

ISG renders at build time and regenerates after a time window or an
authenticated webhook (<https://pracht.resynapse.dev/docs/rendering#isg--incremental-static-generation>).
A route with `render: "isg"` but **no `revalidate` policy never regenerates**.
If the request is "my ISG page never updates", run Step 1 and then go
straight to the triage table in Step 6.

## Step 1: Identify adapter and candidate routes

MCP: if `pracht dev-mcp` is registered, prefer its `inspect_*`, `doctor`, and `verify` tools to the CLI.

```bash
pracht inspect routes --json   # render + revalidate per route
pracht inspect build --json    # build.adapterTarget (no build needed; css/js manifests stay empty until `pracht build`)
```

If it is unclear *which* routes deserve ISG, run `/tune-render-mode` first.

| `build.adapterTarget` | Continue with |
| --------------------- | ------------- |
| `node`, `cloudflare`, `netlify`, `vercel` | Steps 2–6 |
| `static` | **Stop.** A static export has no server, so `pracht build` and `pracht verify` reject `render: "isg"`. Offer `render: "ssg"` (rebuild to refresh) or a move to a serverful adapter with `/pracht-deploy`. |

If a route already shows a `revalidate`, show it to the user and change it
only on request; to add a webhook, extend the existing value into an array
instead of replacing it.

## Step 2: Wire the revalidate policy

Manifest router (`src/routes.ts`):

```typescript
import { timeRevalidate, webhookRevalidate } from "@pracht/core";

route("/pricing", () => import("./routes/pricing.tsx"), {
  render: "isg",
  revalidate: [timeRevalidate(3600), webhookRevalidate()],
});
```

| Policy | Meaning |
| ------ | ------- |
| `timeRevalidate(seconds)` | Positive **integer**; anything else throws at manifest evaluation |
| `webhookRevalidate()` | No arguments; opts the route into the webhook endpoint |
| `[time, webhook]` | "Hourly, or sooner when a webhook names this path". A webhook-only route never goes stale by time, so pair it with `timeRevalidate()` to bound the lag |

Pages router (`pagesDir` in vite config): time-based ISG is two static page exports.

```ts
export const RENDER_MODE = "isg";
export const REVALIDATE = 3600; // positive integer literal, in seconds
```

Build, `doctor`, and `verify` reject a missing or misplaced policy; `_app`
and `404` take none. Pages mode cannot express webhook or combined
policies: if the user needs one, follow
<https://pracht.resynapse.dev/docs/pages-router#ejecting-to-explicit-manifest>
(generate the manifest to an unused path, diff it against any existing
`src/routes.ts`, remove `pagesDir`, keep the
`__PRACHT_EJECTED_PAGES_LAYOUT__` export) after confirming with the user, then
apply the manifest form above.

Dynamic routes: `getStaticPaths()` enumerates the prerendered params. Paths it
did not enumerate render per request without a cached copy (Cloudflare
`cache: true` edge-caches them by route pattern), and a webhook naming them
reports `not_prerendered` on Node, Cloudflare, and Netlify.

## Step 3: The revalidation webhook

Every serverful adapter exposes `POST <base>/__pracht/revalidate`
(`PRACHT_REVALIDATE_ENDPOINT` from `@pracht/core`). With `base: "/app/"`:

```sh
curl -X POST https://example.com/app/__pracht/revalidate \
  -H "Authorization: Bearer $PRACHT_REVALIDATE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"paths":["/pricing"]}'
```

At the default `base: "/"`, drop `/app`. Body paths are base-free route paths.

- Auth: the `PRACHT_REVALIDATE_TOKEN` env var, read at runtime through
  `serverEnv`. Unset or wrong token → `401`. Callers that cannot send bearer
  auth may use the `x-pracht-revalidate-token` header.
- Body: `paths`, at most 64 entries (else `400`).
- Response: `revalidated` / `skipped` / `failed` arrays, a `details` array with
  the reason per path, and `scope`: `instance` (Node), `colo` (Cloudflare
  default), or `global` (Netlify, Vercel, Cloudflare `cache: true`). Failed
  paths keep serving the previous copy.

## Step 4: Adapter mechanics

| Adapter | Time revalidation | Webhook revalidation | Token placement |
| ------- | ----------------- | -------------------- | --------------- |
| Node | Serves stale, re-renders in the background, and writes a snapshot beside the build HTML (age: build file mtime, then the snapshot's `generatedAt`) | Re-renders synchronously on the **receiving replica only** — serve ISG routes from one instance | Server process env |
| Cloudflare (default) | Worker-managed Cache API entry, build snapshot as fallback — **per colo** | Overwrites the entry in the receiving colo only; other colos keep theirs until eviction | Worker secret (`wrangler secret put`), `.dev.vars` locally |
| Cloudflare (`cache: true`) | Edge-tier Workers Caching in front of the Worker; time-revalidated pages get no build snapshot (first request after deploy renders cold) | Purges the edge entry everywhere for time+webhook routes; webhook-only routes keep the per-colo path | Same as above |
| Netlify | Durable CDN cache: the time window becomes `max-age`, stale is served while the function re-renders (`netlifyAdapter({ staleWhileRevalidate })`); no build snapshots | Purges the page's cache tag on every edge; the next request renders fresh | Netlify site env (runtime) |
| Vercel | Prerender function per ISG route with `expiration` from the time policy (Node Serverless; Vercel has no ISR on Edge) | Bypasses the prerender cache with the token | **Build** env — `PRACHT_REVALIDATE_TOKEN` becomes the `bypassToken`; a runtime-only token makes webhook paths `failed` until you rebuild. Time-only ISR needs no token |

Cloudflare `cache: true` (<https://pracht.resynapse.dev/docs/adapters/cloudflare#isg-and-workers-caching>)
needs both `cloudflareAdapter({ cache: true })` (optionally
`{ cache: { staleWhileRevalidate: <seconds> } }`) **and**
`"cache": { "enabled": true }` in the wrangler config.

Cache keys are the pathname on every adapter except Cloudflare `cache: true`,
which keys on path **plus exact query string**: each new query string is a
cold render and a new entry. Middleware cannot canonicalize it (the render
request has no query), so enable `cache: true` only if the zone normalizes
queries in front of the Worker or the user accepts that cost.

Middleware never runs for a cached ISG hit; keep per-visitor logic on SSR routes.

## Step 5: Configure

1. For Cloudflare `cache: true`, diff and merge the wrangler config
   (`wrangler.json`, `wrangler.jsonc`, or `wrangler.toml`, whichever exists)
   and the vite adapter call; confirm collisions with `AskUserQuestion`.
2. For a webhook policy, tell the user where to set `PRACHT_REVALIDATE_TOKEN`
   (Step 4 column). Never write a real token into a tracked file.

## Step 6: Verify

| Adapter | Local check |
| ------- | ----------- |
| Node | `export PRACHT_REVALIDATE_TOKEN=dev-secret`, then in that shell `pracht preview --port 3000` (builds first; `--skip-build` reuses a build) and, from a second shell with the same export, curl `http://localhost:3000/__pracht/revalidate` |
| Cloudflare | Put `PRACHT_REVALIDATE_TOKEN=dev-secret` in `.dev.vars`; `pracht preview` runs `wrangler dev`. Curl the port it prints |
| Netlify | `pracht preview` exits with guidance. `pracht build && netlify dev` (token in the Netlify env) checks the webhook's auth and `details`; check cache behaviour on a deploy preview |
| Vercel | `pracht preview` exits with guidance. Verify on a deployment built with the token set |

Run a local server in the background and stop it when done:
`kill $(lsof -ti tcp:<port> -sTCP:LISTEN)`.

Expected results:

- Webhook on a `webhookRevalidate()` path → the path is in `revalidated`;
  the next `GET` returns the new content (Netlify and Cloudflare `cache: true`:
  the first `GET` after the purge renders it). A time-only route is
  `skipped` with `no_webhook_policy`, which is correct.
- Time policy → use a short window (`timeRevalidate(5)`) while testing. After
  expiry the first `GET` is the stale copy; re-request for up to ~10 s until
  the new content appears, then restore the real window.

"My ISG page never updates" — check in order:

| Evidence | Cause | Fix |
| -------- | ----- | --- |
| Route has `render: "isg"`, no `revalidate` in Step 1 output | Behaves like SSG | Add a policy (Step 2) |
| Webhook `401` | Token missing or different in the server env | Set it where Step 4 says; on Vercel, rebuild |
| `details` reason `not_a_route` / `not_isg` / `not_prerendered` / `no_webhook_policy` | Wrong path, wrong mode, path not in `getStaticPaths()`, or no `webhookRevalidate()` | Fix the path or the policy |
| Vercel `failed` with `prerender_cache_not_bypassed` | Runtime token differs from the build-time one | Set it in the build env and redeploy |
| `failed` with `uncacheable_render` | The render set `Set-Cookie` or `Cache-Control: private`/`no-store` | Remove per-visitor output from the route (Rule 1) |
| `failed` with `regeneration_failed`, `regeneration_error`, or `upstream_status_<n>` | The render threw, returned non-200, or was uncacheable | Read the server log line `ISG … failed for <path>`, fix the loader or the per-visitor output |
| Netlify `failed` with `cache_purge_failed` / `cache_purge_unavailable` | Purge API refused, or a custom function entry has no `purgeCache` | Read the function log; retry, or pass `purgeCache` |
| Node log `[pracht] ISG could not save a page under …` | The static directory is read-only (container image, read-only FS) | Make `dist/client` writable by the server user |
| Node: works on one request, stale on the next | Several replicas; the webhook reached one | Serve ISG routes from a single instance |
| Cloudflare default: fresh in one region only | Per-colo `scope` | Enable `cache: true` and give the route a `timeRevalidate()` (Step 4) |

Finish with the standard gate, then `/pre-deploy` before shipping:

```bash
pracht typegen --check   # only if src/routes.ts changed; run `pracht typegen` if it fails
pracht verify --json
```

## Rules

1. Never propose ISG for personalized responses. The regeneration render gets
   a sanitized request (`GET`, path only, `Accept: text/html` — no cookies,
   auth, query, or body), so a session-reading loader sees an anonymous
   visitor. `Set-Cookie` or `Cache-Control: private`/`no-store` output fails
   regeneration on Node, Cloudflare, and Vercel, and is never cached on Netlify.
2. Always pair `render: "isg"` with an explicit `revalidate` policy.
3. Never overwrite wrangler config or `vercel.json`/`netlify.toml` — diff and
   merge.

$ARGUMENTS
