---
name: migrate-nextjs
version: 1.10.7
description: |
  Migrate a Next.js app (App or Pages Router) to pracht: pages, layouts,
  middleware, API routes, data fetching, metadata, `next.config` settings,
  and React to Preact, ending in a verified production build. Use for
  "migrate from Next.js", "convert my Next app", "port from next to pracht",
  "switch from next".
allowed-tools:
  - Bash
  - Read
  - Write
  - Edit
  - Grep
  - Glob
  - AskUserQuestion
---

# Migrate Next.js to pracht

Read each Next.js source file before converting it; never infer from the
filename. When a Next.js feature has no pracht equivalent, say so and propose
an alternative instead of inventing one. Keep the Next.js files until Phase 9
passes. Commands use `pnpm`; follow the lockfile.

MCP: if `pracht dev-mcp` is registered, prefer its `inspect_*`, `generate_*`, `doctor`, and `verify` tools to the CLI.

## Step 0: Assess the source

Read `next.config.*`, `package.json`, and the interceptor (`middleware.ts`, or
Next 16's `proxy.ts`; root or `src/`), then map the tree (`app/` or
`src/app/`, `pages/` or `src/pages/`).
Record: `"use client"` / `"use server"`, `async` server components,
`generateStaticParams` / `getStaticPaths`, `revalidate`, metadata, auth
(`next-auth`, custom cookies), and the deploy target. Confirm scope with the
user if there are more than ~20 routes.

| Source | Path |
| ------ | ---- |
| `pages/` only | Phase 1, the Pages fast path, then Phases 4, 5, 6, 8, 9 (skip 2, 3, 7) |
| `app/` (with or without `pages/`) | Phases 1–9; port any `pages/` files as Phase 3 routes, using the fast path's data table |
| Only wants agent tools, keeps Next.js | Stop; use <https://pracht.resynapse.dev/docs/standalone-capabilities> |

## Concept mapping

| Next.js | pracht |
| --- | --- |
| `app/page.tsx` | `src/routes/*.tsx` + `route()` in `src/routes.ts` (Phase 3) |
| `app/layout.tsx` | Named shell in `src/shells/` (Phase 2); layout data: shell `loader` + `useShellData()` |
| `app/loading.tsx` | Shell `Loading` export (SSR placeholder for `spa` routes) |
| `app/error.tsx` | Route `ErrorBoundary` export |
| `app/not-found.tsx` / `notFound()` | `notFound:` in `defineApp` (pages: `404.tsx`); `throw notFound()` from `@pracht/core` in a loader |
| `redirect()` in a server component / `getServerSideProps` `redirect` | `return redirect("/path", { request })` from a loader |
| Server component data, `getServerSideProps`, `getStaticProps`, SWR/`useEffect` page fetches | `loader()` export; `Promise.all` independent calls, `defer()` only secondary content |
| `generateStaticParams` / `getStaticPaths` | `getStaticPaths(): RouteParams[]` — a flat list of param objects |
| `generateMetadata` / `metadata` / `next/head` | `head()` export on route or shell |
| `"use client"` | Remove; `hydration: "islands"` + `src/islands/` for mostly-server pages (Phase 4) |
| `"use server"` action | API route + `<Form>` (Phase 8) |
| `app/api/**/route.ts`, `pages/api/**` | `src/api/**` with method exports (Phase 5) |
| `middleware.ts` / `proxy.ts` | Named middleware in `src/middleware/` (pages: `src/pages/_middleware.ts`) (Phase 6) |
| `useRouter()` / `useParams()` / `useSearchParams()` | `useNavigate()` / `useParams()` / `useSearchParams()` + `useSetSearchParams()`; in an island `useParams()` is `{}`, so pass params as props |
| `<Link>` / `prefetch={false}` / `useLinkStatus()` | `<Link route params>` or `<a>` / `<Link prefetch="none">` / `useNavigation()` |
| `next/image` | `<Image>` from `@pracht/image` (Phase 8) |
| `next/script` | `<Script>` from `@pracht/core`: `beforeHydration`, `afterHydration` (default), `idle`, `visible` |
| `cookies()` / `headers()` | `request.headers` in loader, middleware, or API args |
| `react` / `react-dom` | `preact/hooks`, `preact/compat` |

`next.config.*` settings:

| Setting | pracht |
| ------- | ------ |
| `basePath` | Vite `base` (`"/app/"`); build links with `withBase()` |
| `trailingSlash` | `pracht({ trailingSlash: "always" \| "never" })` (default `"ignore"`) |
| `redirects()` / `rewrites()` | Middleware returning `redirect(…, { request })`; a rewrite becomes a route at the new path |
| `headers()` | `headers()` export on the route or shell |
| `env` / `NEXT_PUBLIC_*` | Server: `serverEnv` from `@pracht/core/env/server`; client: rename to `PRACHT_PUBLIC_*` (<https://pracht.resynapse.dev/docs/env>) |
| `i18n` | `/add-i18n` |
| `output: "export"` | `staticAdapter()`; every route must be `ssg` or `spa`, and `spa` routes and their shells take no `--loader` |

## Pages fast path

1. Copy `next-legacy/pages/` to `src/pages/` and move `api/` out of it — every `.ts` file under `pagesDir` becomes a
   page. Port the API files in Phase 5.
2. `_app.tsx` → `export function Shell({ children }: ShellProps)`. A
   subdirectory `_app.tsx` owns that subtree (`blog/_app.tsx` → `"pages:blog"`)
   and replaces the parent shell, so it repeats the chrome, `head()`, and
   `headers()` it needs. Drop `_document.tsx`; move its head content into
   `head()`.
3. Data functions → `loader`:

   | Next.js | pracht |
   | ------- | ------ |
   | `return { props: { post } }` | `return { post }` (component reads `data.post`) |
   | `return { notFound: true }` | `throw notFound()` |
   | `return { redirect: { destination } }` | `return redirect(destination, { request })` |
   | `getStaticPaths` → `{ paths: [{ params: { slug } }], fallback }` | `getStaticPaths()` → `[{ slug }]`; `[...slug]` → `[{ "*": slug.join("/") }]`, read as `params["*"]`. Unlisted paths render live on a serverful adapter, so `fallback: false` becomes `throw notFound()` for unknown slugs |
   | `context.query` / `context.params` / `context.req` | `url.searchParams` / `params` / `request` |

4. Render mode exports: `RENDER_MODE = "ssg"` for `getStaticProps` without
   `revalidate`; `RENDER_MODE = "isg"` + `REVALIDATE = <seconds>` (positive
   integer literal) with it; `"ssr"` is the default, so on a static target set
   `pracht({ pagesDefaultRender: "ssg" })`. Webhook ISG needs a manifest
   (`/configure-isg`).
5. Other `_`-prefixed files and directories are ignored.

## Phase 1: Project setup

Remove `next`, `react`, `react-dom`, then:

```bash
pnpm add @pracht/core preact preact-render-to-string @pracht/adapter-node   # or the target adapter (table below)
pnpm add -D @pracht/cli @pracht/vite-plugin vite
```

There is no package named `pracht`. Add `@pracht/image` if the app used
`next/image`.

```ts
// vite.config.ts
import { defineConfig } from "vite";
import { pracht } from "@pracht/vite-plugin";
import { nodeAdapter } from "@pracht/adapter-node";

export default defineConfig({
  plugins: [pracht({ adapter: nodeAdapter() })], // pages: pracht({ pagesDir: "/src/pages", adapter: nodeAdapter() })
  resolve: { tsconfigPaths: true }, // keeps Next's "@/*" imports working
  ssr: { noExternal: [] }, // list every remaining React library (see below)
});
```

| Deploy target | Package / factory |
| ------------- | ----------------- |
| Node, Docker | `@pracht/adapter-node` / `nodeAdapter()` |
| Cloudflare Workers | `@pracht/adapter-cloudflare` / `cloudflareAdapter()` |
| Vercel | `@pracht/adapter-vercel` / `vercelAdapter()` |
| Netlify | `@pracht/adapter-netlify` / `netlifyAdapter()` |
| `output: "export"` / static host | `@pracht/adapter-static` / `staticAdapter()` |

React libraries: SSR keeps `node_modules` external, outside pracht's `react` →
`preact/compat` alias. List every library importing `react` (UI kits,
`react-hook-form`, icon packs) in `ssr.noExternal`, or its pages fail with
`Cannot read properties of null`.

- Scripts: `dev` → `pracht dev`, `build` → `pracht build`, `preview` →
  `pracht preview`, `start` → `node dist/server/server.js` (Node only).
- `tsconfig.json`: `"jsx": "react-jsx"`, `"jsxImportSource": "preact"`,
  `"allowImportingTsExtensions": true`, `"noEmit": true`, `"include": ["src"]`,
  `"types": ["vite/client", "node"]`; keep `paths`; drop the `next` plugin and `next-env.d.ts`.
- `mkdir -p next-legacy`, then `git mv` each Next-only source that exists to
  its own path inside it (`git mv src/pages next-legacy/pages`, likewise `app`,
  `src/app`, `pages`, and the interceptor) and port from there, so the
  typecheck never sees `next` imports. Check `next-legacy/` holds `app/`
  or `pages/`.
- Node ≥ 22.18 on dev machines and the build image.
- Manifest router only: seed `src/routes.ts` so the generators can run:

```ts
import { defineApp } from "@pracht/core";

export const app = defineApp({
  shells: {},
  routes: [],
});
```

## Phase 2: Layouts → shells

`pracht generate shell --name main` (add `--loader` for layout data) creates
and registers the shell; port the layout body into its `Shell` and the
layout's metadata into its `head()`. Shells must NOT render `<html>`,
`<head>`, or `<body>`; move document tags into `head()`. Nested Next layouts do not nest in pracht: give each distinct
layout its own shell that includes the parent chrome.

## Phase 3: Pages → route modules

For each `page.tsx`, generate a wired skeleton, then port the body into it:

```bash
pracht generate route --path /blog/:slug --render isg --revalidate 3600 --shell main --loader
```

| Next.js original | `--render` |
| --- | --- |
| No data, or `generateStaticParams` with no `revalidate` | `ssg` |
| `cookies()`, `headers()`, `searchParams`, per-user data, `revalidate = 0`, `dynamic = "force-dynamic"` | `ssr` |
| `export const revalidate = N` (N > 0) / `fetch(…, { next: { revalidate: N } })` | `isg --revalidate N` |
| `revalidatePath` / `revalidateTag` callers | `isg`, then add `webhookRevalidate()` (`/configure-isg`) |
| Client-only page | `spa` |

An `async` page with `generateMetadata` becomes three exports:

```tsx
import { notFound, type LoaderArgs, type RouteComponentProps } from "@pracht/core";

export async function loader({ params }: LoaderArgs) {
  const res = await fetch(`https://api.example.com/posts/${params.slug}`);
  if (res.status === 404) throw notFound();
  return res.json() as Promise<{ title: string }>;
}

export function head({ data }: { data: Awaited<ReturnType<typeof loader>> }) {
  return { title: data.title };
}

export default function Page({ data }: RouteComponentProps<typeof loader>) {
  return <article class="post">{data.title}</article>;
}
```

Components are never `async`. Route groups like `(auth)` become `group()` calls.

## Phase 4: Client components

Drop `"use client"`; repoint `react` hooks to `preact/hooks` and other
`react` / `react-dom` imports to `preact/compat`. If a page is mostly server
content with a few `"use client"` leaves, set `hydration: "islands"` (pages:
`export const HYDRATION = "islands"`) and move those components into
`src/islands/` instead of hydrating the whole page. Islands have no router:
pass them an `href` prop and use `<a>`, never `<Link route>` or `navigate()`.

## Phase 5: API routes

| Next.js | pracht |
| ------- | ------ |
| `app/api/users/[id]/route.ts` / `pages/api/users/[id].ts` | `src/api/users/[id].ts` (auto-discovered, no manifest entry) |
| `NextRequest` / `req.query` | `request` (standard `Request`); path segments from `params`, query from `url.searchParams` (`getAll` for repeated keys) |
| `req.body` | `await request.json()` or `await request.formData()`, matching the sender's content type |
| `NextResponse.json(x)` / `res.status(201).json(x)` | `Response.json(x)` / `Response.json(x, { status: 201 })` |
| Pages `export default function handler(req, res)` | One export per method: `GET`, `POST`, … |

Handlers take `ApiRouteArgs` from `@pracht/core` and return a `Response`.
Keep each handler's existing auth and input checks.

## Phase 6: Middleware

Port the real check from the interceptor file; never replace it with a cookie
substring test. For cookie sessions or `next-auth`, run `/add-auth`: it writes
and registers the gate (manifest: `src/middleware/auth.ts`; pages:
`src/pages/_middleware.ts`, which skips public pages itself) plus the login
routes. Then map the matcher:

| Next.js | pracht |
| ------- | ------ |
| `NextResponse.redirect(url)` / `NextResponse.next()` | `return redirect("/path", { request })` / `return next()` |
| `config.matcher` (manifest) | `group({ middleware: ["auth"] }, [route(…)])` around the protected routes only; `/login` stays outside |
| `config.matcher` (pages) | Extend the public-page set in `src/pages/_middleware.ts` |
| Matcher covering `/api/*` | Gate each protected handler, never `api.middleware` (it would `401` login and signup): wrap it in `/add-auth`'s `withSession(handler, true)` in both router modes |

Keep gated pages `ssr` or `spa`: `ssg`/`isg` HTML is served without running
middleware.

## Phase 7: Route manifest

The generators already wrote `src/routes.ts`; keep their entry form (string
module path, `id`, options). Hand-edit only what they cannot express: order specific routes
(`/blog/new`) before `:param` and catch-all siblings (first match wins), wrap
Next route groups and gated routes in `group({ … }, [ … ])`, and port
`not-found.tsx` to `src/routes/not-found.tsx` with
`notFound: { component: "./routes/not-found.tsx", shell: "main" }` in `defineApp`.

## Phase 8: Remaining patterns

**Links.** Run `pracht typegen`, then switch app links to the route ids in
`pracht inspect routes --json` (generated from the path: `/blog/:slug` →
`blog-slug`): `<Link route="blog-slug" params={{ slug }}>`,
`navigate({ route: "dashboard" })` (not in islands). Plain `<a href>` and `navigate("/path")`
keep working.

**Images.** `<Image>` from `@pracht/image` takes the same `width` / `height` /
`fill` / `sizes` / `quality` / priority props. Static imports become
`"./photo.jpg?pracht"` with `prachtImage()` from `@pracht/image/vite` and
`pnpm add -D sharp` (build time, every target); `placeholder="blur"` keeps
working. Set the loader with `configureImage()` in a module that re-exports
`Image`, and import `Image` from it everywhere, islands included
(`/add-images` Step 3). Loader per target:

| Target | Loader |
| --- | --- |
| Node | `createImageHandler()` from `@pracht/image/node` + `sharp` as a runtime dependency; `localOrigin` = the `nodeAdapter({ canonicalOrigin })` value |
| Cloudflare | `cloudflareLoader` (never bundle `sharp`) |
| Vercel | `vercelLoader` + `vercelAdapter({ images: true })`; `next.config` `images.remotePatterns` globs become anchored regexes in `vercelAdapter({ images: { remotePatterns } })`, and a `qualities` list must keep the `quality` the app requests (default 75) |
| Netlify | `netlifyLoader` |
| Static | `passthroughLoader`, or `?pracht&pracht-static` imports for build-time variants |

Details: `/add-images`.

**Server Actions.** The mutation becomes an API route posted by `<Form>`:

```ts
// src/api/posts.ts
import { redirect, type ApiRouteArgs } from "@pracht/core";

export async function POST({ request }: ApiRouteArgs) {
  // the action's auth check, before any write
  const form = await request.formData();
  const title = String(form.get("title") ?? "").trim();
  if (!title) return Response.json({ error: "title required" }, { status: 400 });
  await db.posts.create({ title }); // the action's existing write
  return redirect("/posts", { request });
}
```

`<Form method="post" action="/api/posts">` replaces the action call (under a
`basePath`: `action={withBase("/api/posts")}`). `revalidatePath`: drop it when
`/posts` is `ssr`; if it stays `isg`, add `webhookRevalidate()` and call the
webhook per `/configure-isg`, with the URL from a configured origin (never
`request.url`) and the token from `serverEnv`.

## Phase 9: Verify, then clean up

```bash
pracht typegen --check  # on failure: pracht typegen
npx tsc --noEmit         # or the project's typecheck script
pracht doctor --json
pracht verify --json
pracht build            # runs prerendering: getStaticPaths + ssg/isg loaders
```

Start `pracht preview` in the background (Netlify/Vercel: a deploy preview),
request one path per render mode and every API route (`curl -i`, including
a query-filtered GET), then `kill $(lsof -ti tcp:<port> -sTCP:LISTEN)`. Check status codes, the gated redirect to `/login`, a missing slug's 404,
and that anonymous login still works. Then sweep and confirm the deletion
with the user:

```bash
grep -rnE '"use (client|server)"|from "next|from "react' src
```

Delete `next.config.*`, `next-env.d.ts`, `.next/`, and `next-legacy/`. Next:
`/pracht-deploy` for the target, `/configure-isg` for webhook revalidation.

## Dependency mapping

| Next.js package | pracht |
| --- | --- |
| `next/font/local` | WOFF2 via `?url&no-inline` into [`defineFont()`](https://pracht.resynapse.dev/docs/fonts); register in `head().fonts` |
| `next/font/google` | Self-host WOFF2 in `src/fonts/`, then as `next/font/local` |
| `@next/mdx` | `@pracht/markdown` collections (`/add-content`) or `@mdx-js/rollup` |
| `next-auth` | `/add-auth` (`@pracht/session`) |
| Prisma / Drizzle | Unchanged; wire with `/add-db` |
| `next/og` | `@vercel/og` in an API route |

$ARGUMENTS
