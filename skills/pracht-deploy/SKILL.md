---
name: pracht-deploy
version: 1.5.3
description: |
  Configure a pracht adapter and deploy to Node (incl. Docker), Cloudflare
  Workers, Netlify, Vercel, or a static host: adapter install, platform
  config, build, local production smoke test, and deploy command. Use for
  "deploy", "set up deployment", "configure adapter", "switch adapter",
  "deploy to Cloudflare/Netlify/Vercel", "Dockerfile", "static export".
allowed-tools:
  - Bash
  - Read
  - Write
  - Edit
  - Grep
  - Glob
  - AskUserQuestion
---

# Pracht Deploy

MCP: if `pracht dev-mcp` is registered, prefer its `inspect_*`, `doctor`, and `verify` tools to the CLI.

## Procedure

1. Read `vite.config.ts`, `package.json`, and the lockfile (it decides the
   package manager; commands below use `pnpm`). Never assume the current
   adapter. Ask for the target if the user did not name one, then read only
   that section below.
2. Switching adapters: run `pracht doctor --adapter <node|cloudflare|netlify|vercel|static> --json`
   and show the user the routes it reports as unsupported before editing.
3. pnpm: first merge the target's build-script decisions into
   `pnpm-workspace.yaml` (pnpm 11 `allowBuilds`; ≤ 10 `onlyBuiltDependencies`
   / `ignoredBuiltDependencies`), or the install stops with
   `ERR_PNPM_IGNORED_BUILDS`: Workers allows `workerd`; Netlify denies
   `netlify-cli`, `sharp`, `unix-dgram`. Install the adapter (and the
   platform CLI) as listed, then set `pracht({ adapter: … })`.
4. Platform files (`Dockerfile`, `wrangler.*`, `netlify.toml`,
   `vercel.json`): if one exists, diff your snippet against it and merge;
   keep existing bindings, routes, env blocks, and build commands. Confirm
   every removal or collision with `AskUserQuestion`. Never overwrite.
5. Hosted builds need Node ≥ 22.18: add `.nvmrc` with `22` (Cloudflare,
   Netlify) and `"engines": { "node": ">=22.18" }` (Vercel) if missing.
6. Verify, smoke-test, then run `/pre-deploy`:

   ```bash
   pracht verify --json
   pracht build
   ```

   Then the section's local smoke test, with `curl -i` against `/`, one page
   per render mode, and one API route. Deploy only after `/pre-deploy` ends
   `READY` (or the user accepts its warnings) and the user confirms the
   production push.

| Target | Install | Local smoke test |
| ------ | ------- | ---------------- |
| Node / Docker | `pnpm add @pracht/adapter-node` | `pracht preview` (port 3000) |
| Cloudflare Workers | `pnpm add @pracht/adapter-cloudflare` + `pnpm add -D wrangler` | `pracht preview` (runs `wrangler dev`) |
| Netlify | `pnpm add @pracht/adapter-netlify` + `pnpm add -D netlify-cli` | `pracht build && npx netlify dev` |
| Vercel | `pnpm add @pracht/adapter-vercel` + `pnpm add -D vercel` | A preview deployment (below) |
| Static host | `pnpm add @pracht/adapter-static` | `pracht preview` (serves `dist/client/`) |

ISG setup: `/configure-isg`.

---

## Node.js

```ts
// vite.config.ts
import { pracht } from "@pracht/vite-plugin";
import { nodeAdapter } from "@pracht/adapter-node";

export default { plugins: [pracht({ adapter: nodeAdapter({ canonicalOrigin: "https://app.example.com" }) })] };
```

Run `node dist/server/server.js` with `NODE_ENV=production` (listens on
`PORT`, default 3000) behind a reverse proxy and a process manager.

| Option | Set when |
| ------ | -------- |
| `canonicalOrigin` | Always in production, so `request.url` does not come from the `Host` header |
| `basePathStripped: true` | The proxy strips the Vite `base` before forwarding; the proxy then owns the `/app` → `/app/` redirect. Never infer this from paths |
| `compression: false` | A proxy or CDN already compresses |
| `earlyHints: true` | Behind an HTTP/2 proxy that forwards `103` |
| `shutdownTimeoutMs` | Default 10 s drain on `SIGTERM`; keep it below the process manager's kill grace period |
| `maxBodySize` | Request bodies over 1 MiB are expected |

ISG pages are kept per instance: serve ISG routes from one replica.

**Docker.** The server bundle keeps non-`@pracht` dependencies as imports, so
the image needs production `node_modules`: every package server code imports
(including `preact` and `preact-render-to-string`, which older scaffolds list
as dev) must be in `dependencies`, or pruning deletes it. If a `Dockerfile`
exists, keep it and check that it copies `node_modules`. Otherwise write
(pnpm shown; npm and Bun: `package-lock.json*`, `npm install`,
`npm run build`, `npm prune --omit=dev`, no corepack; yarn: `yarn.lock*`, `corepack enable yarn`,
`yarn install --production --ignore-scripts --prefer-offline` to prune):

```dockerfile
# syntax=docker/dockerfile:1
FROM node:22-alpine AS base
WORKDIR /app
RUN corepack enable pnpm

FROM base AS deps
COPY package.json pnpm-lock.yaml* pnpm-workspace.yaml* ./
RUN pnpm install

FROM deps AS build
COPY . .
RUN pnpm build
RUN pnpm prune --prod

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
EXPOSE 3000
CMD ["node", "dist/server/server.js"]
```

Merge `node_modules`, `dist`, `.git`, `.env*`, `!.env.example`, `.dev.vars*`
into `.dockerignore`. Smoke-test the image itself:
`docker build -t app . && docker run --init -p 3000:3000 app`, then `curl -i`
an SSR page; `ERR_MODULE_NOT_FOUND` on start is a runtime import still in
`devDependencies`.

---

## Cloudflare Workers

```ts
// vite.config.ts
import { pracht } from "@pracht/vite-plugin";
import { cloudflareAdapter } from "@pracht/adapter-cloudflare";

export default { plugins: [pracht({ adapter: cloudflareAdapter() })] };
```

Wrangler reads `wrangler.json`, `wrangler.jsonc`, or `wrangler.toml` (first
found). Required keys, merged into the existing file:

```jsonc
// wrangler.jsonc
{
  "name": "my-pracht-app",
  "compatibility_date": "2026-04-06", // keep an existing date
  "assets": {
    "binding": "ASSETS",
    "html_handling": "drop-trailing-slash", // "force-trailing-slash" with pracht({ trailingSlash: "always" })
    "run_worker_first": ["/*", "!/assets/*"],
  },
}
```

```bash
pracht build && npx wrangler deploy
```

- `pracht build` writes `dist/server/wrangler.json` (adding `main`,
  `no_bundle`, the `ESModule` rule, `assets.directory`) and points
  `wrangler deploy` / `wrangler dev` at it. Do not add those keys yourself.
- Without `"binding": "ASSETS"` (or the name passed as
  `cloudflareAdapter({ assetsBinding })`) and `run_worker_first`, SSG serving,
  ISG, and per-route headers silently stop working.
- **Secrets:** `npx wrangler secret put NAME` for production; a gitignored
  `.dev.vars` for `pracht preview`. Read them with `serverEnv` from
  `@pracht/core/env/server` or `context.env` inside a request-time function,
  never at module top level.
- **Environments:** `CLOUDFLARE_ENV=staging pracht build && npx wrangler deploy`.
- **Typed bindings:** `npx wrangler types`, then register
  `context: { env: Env; executionContext: ExecutionContext }` on `Register` in
  `src/env.d.ts`; rerun after changing bindings.
- **Durable Objects, Cron, Queues, Email:** `cloudflareAdapter({ workerEntry: "/src/worker.ts" })`,
  a module whose default export forwards `fetch` to
  `createPrachtHandler().fetch(request, env, ctx)` from
  `@pracht/adapter-cloudflare/worker`, adds the other handlers, re-exports
  Durable Object classes, and ends `satisfies ExportedHandler<Env>`
  (<https://pracht.resynapse.dev/docs/adapters/cloudflare#composing-the-worker>).
  `workerEntry` cannot be combined with `workerExportsFrom`,
  `workerHandlersFrom`, or `createContextFrom`; pass `createContext` to
  `createPrachtHandler()` instead.
- **Void:** put `voidPlugin()` from `void` before `pracht()` and set
  `cloudflareAdapter({ configPath: "./.void-wrangler.jsonc" })`. Move bindings
  and `compatibility_flags` (including `nodejs_als`) into `void.config.ts`, and
  deploy with `void deploy`. `pracht preview` still needs a conventional
  wrangler file, so ask before deleting it. Loaders calling `void/*` must be
  `render: "ssr"`.

---

## Netlify

```ts
// vite.config.ts
import { pracht } from "@pracht/vite-plugin";
import { netlifyAdapter } from "@pracht/adapter-netlify";

export default { plugins: [pracht({ adapter: netlifyAdapter() })] };
```

```toml
# netlify.toml — merge into an existing file
[build]
  command = "pnpm build"   # the project's build script
  publish = "dist/client"

[functions]
  directory = "netlify/functions"
```

```bash
npx netlify deploy --build          # preview deploy; add --prod after the user confirms
```

- The build writes `netlify/functions/pracht.mjs`, overwriting that file. If
  it already exists and is not generated, set `netlifyAdapter({ functionName })`
  (or `functionsDir`) to another name first.
- ISG pages are served by the function through Netlify's durable cache, so
  `dist/client/` has no ISG HTML; that is expected. Set
  `PRACHT_REVALIDATE_TOKEN` in the Netlify site env for webhook revalidation.

---

## Vercel

```ts
// vite.config.ts
import { pracht } from "@pracht/vite-plugin";
import { vercelAdapter } from "@pracht/adapter-vercel";

export default { plugins: [pracht({ adapter: vercelAdapter() })] };
```

```bash
pracht build && npx vercel deploy --prebuilt          # preview (needs `vercel link`); add --prod after the user confirms
```

- Webhook ISG: set `PRACHT_REVALIDATE_TOKEN` in the **build** environment.
- `vercelLoader` from `@pracht/image` needs `vercelAdapter({ images: true })`;
  without it Vercel answers `404` on `/_vercel/image` (details: `/add-images`).
- Rename the Edge Function with `vercelAdapter({ functionName })` if an ISG
  route is called `/render`. A custom server entry must export the
  `nodeListener` from `createVercelNodeListener(handle)`.

---

## Static export

```ts
// vite.config.ts
import { pracht } from "@pracht/vite-plugin";
import { staticAdapter } from "@pracht/adapter-static";

export default { plugins: [pracht({ adapter: staticAdapter() })] };
```

Upload only `dist/client/`; `dist/server/` is build tooling.

| Requirement | If violated |
| ----------- | ----------- |
| Every route `render: "ssg"`, or `"spa"` with no loader (route or shell) and full hydration | Build and `verify` fail naming the routes; offer a serverful adapter |
| No request middleware, API routes, or HTTP/MCP/WebMCP-exposed capabilities | Same |
| Dynamic SSG routes export `getStaticPaths()`; every path renders 200 at build time | Build fails |
| Sub-path deploy (GitHub Pages project site): Vite `base: "/repo/"`; links via `<Link route>` / `href()` | `""` and `"./"` bases are build errors; hand-written `<a href="/x">` points at the origin root |

Host setup: serve `<dir>/index.html` for clean URLs and `404.html` as the
error document. Dynamic SPA routes need `staticAdapter({ fallback: "200.html" })`
plus a host rewrite of unknown URLs to it; if the route, its shell, or the
not-found page exports `head()`, also set `fallbackHead`. Host header config:
<https://pracht.resynapse.dev/docs/adapters/static>.

$ARGUMENTS
