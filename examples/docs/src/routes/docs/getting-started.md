---
title: Quick start
lead: Create a pracht app, run it locally, and ship your first production build.
---

## Create a project

Use Node.js 22.18 or newer. Run these commands to create a Node app with the
default route manifest and start the development server.

```sh
pnpm create pracht my-app --yes
cd my-app
pnpm dev
```

Open [localhost:3000](http://localhost:3000). You should see “Your pracht app
is up and running.” Leave the server running while you edit.

## Change the first page

Open `src/routes.ts` and find the line that connects the home URL to a file.

```ts
route("/", "./routes/home.tsx", { id: "home", render: "ssg", shell: "public" }),
```

Replace the contents of that file, `src/routes/home.tsx`, with this page.

```tsx [src/routes/home.tsx]
import type { RouteComponentProps } from "@pracht/core";

export function loader() {
  return { title: "My reading list" };
}

export function Component({ data }: RouteComponentProps<typeof loader>) {
  return <h1>{data.title}</h1>;
}
```

Save the file. The heading changes to “My reading list” inside the same
public layout. Edit the title in `loader` and save again. The component
receives the new value through `data`.

## Build and run

Stop the dev server with Ctrl+C, then run these commands from `my-app`.

```sh
pnpm typecheck
pnpm build
pnpm start
```

Open [localhost:3000](http://localhost:3000) again. The home route uses
`ssg`, so the build ran your loader and wrote the heading into
`dist/client/index.html`. Open that file and search for your title.

To add another page, follow [Routing](/docs/routing). To load data on
each request, see [server-side rendering](/docs/rendering#ssr--server-side-rendering).

## Customize the starter

Omit `--yes` to choose a deployment target, router, Tailwind CSS and agent
tooling interactively. See [create-pracht](/docs/cli#create-pracht) for
all flags. For example, to start a second project with file-based routes
on Cloudflare Workers, run this from the parent directory.

```sh
pnpm create pracht my-site --adapter=cf --router=pages --yes
```

With the [pages router](/docs/pages-router), edit `src/pages/index.tsx` instead.
You can eject to a manifest later for per-route shells or middleware,
explicit route ids, path-prefix groups, or webhook ISG.

## Project structure

A manifest-router scaffold:

```
my-app/
  src/
    routes.ts            # Route manifest (the central wiring file)
    routes/home.tsx      # First page component + loader
    routes/not-found.tsx # Not-found page, wired from the manifest
    shells/public.tsx    # Layout wrapper
    api/health.ts        # Sample API endpoint (not in static exports)
  vite.config.ts         # Vite + pracht plugin config
  package.json
```

A pages-router scaffold uses `src/pages/` instead:

```
my-app/
  src/
    pages/_app.tsx     # App shell
    pages/index.tsx    # First page component + loader
    pages/404.tsx      # Not-found page, wired automatically
    api/health.ts      # Sample API endpoint (not in static exports)
  vite.config.ts       # Vite + pracht plugin config
  package.json
```

Depending on your choices, the starter also includes Tailwind's
`src/styles/global.css`, an adapter file (`wrangler.jsonc`, `netlify.toml`, or
`Dockerfile`), and agent files under `.claude/skills/` plus `.mcp.json`.

### TypeScript settings pracht requires

Set `moduleResolution` to `"bundler"` (or `"node16"` / `"nodenext"`).
pracht's packages are ESM-only and publish their types through `exports`:

```json [tsconfig.json]
{
  "compilerOptions": {
    "moduleResolution": "bundler",
    "jsx": "react-jsx",
    "jsxImportSource": "preact",
    "types": ["vite/client", "@pracht/vite-plugin/virtual"]
  }
}
```

With the legacy `"moduleResolution": "Node"` the app still builds and runs, but
`tsc` fails every `@pracht/core` import with `TS2307`. `create-pracht`
scaffolds the right value, and `pracht doctor` warns about the old one.

See [Import paths](/docs/reference/api#import-paths) for the matching
`tsconfig.client.json`.

`pnpm typecheck` checks both tsconfig files with
[tsrs](https://www.npmjs.com/package/tsrs), a `tsc`-compatible Rust port of the
TypeScript 7 compiler that `create-pracht` installs in place of `typescript`.
To use `tsc` instead, install `typescript` and replace `tsrs` with `tsc` in the
`typecheck` script.

## Development

`pnpm dev` generates typed routes, API calls and capabilities before starting
the server and keeps them current while you edit. Set `--port` or `PORT` to
change the port. After `--skip-install`, install dependencies before starting
development or running `pnpm typecheck`.

## Deploy

Cloudflare, Netlify, and Vercel scaffolds include the platform config and a
`deploy` script.

### Cloudflare Workers

```sh
pnpm create pracht my-app --adapter=cf --yes
cd my-app
pnpm run deploy
```

The script runs `pracht build && wrangler deploy`. The first run opens a browser
to authorize Wrangler (in CI, set `CLOUDFLARE_API_TOKEN` instead), then prints
your `https://my-app.<your-subdomain>.workers.dev` URL.

> [!NOTE]
> Use `pnpm run deploy`, not `pnpm deploy`: pnpm has a built-in `deploy`
> command that runs instead of the script.

Add KV, D1, R2, or cron triggers in `wrangler.jsonc`; bindings arrive as
`context.env` in loaders and API routes. `pracht preview` serves the built app
locally through Wrangler.

### Vercel

```sh
pnpm create pracht my-app --adapter=vercel --yes
cd my-app
pnpm run deploy
```

The script runs `pracht build && vercel deploy --prebuilt`. The first deploy asks
which Vercel project to link.

### Other targets

Node.js (including Docker), Netlify, and static hosts are each one adapter swap
in `vite.config.ts`. See [Deployment](/docs/deployment) for per-platform
commands and [Adapters](/docs/adapters) for what each adapter emits.

## Next steps

Build [your first shared operation](/docs/recipes/first-workflow): a validated note form, session protection, an agent call, and a production build in the runnable example.

- [Routing](/docs/routing): declare routes, shells, middleware, and render modes in `src/routes.ts`.
- [Rendering modes](/docs/rendering): choose SSR, SSG, ISG, or SPA per route.
- [Data loading](/docs/data-loading): fetch data in loaders and handle mutations in API routes.
- [Adapters](/docs/adapters): deploy to Node.js, Cloudflare Workers, Netlify, Vercel, or a static host.
- [Agents overview](/docs/agents): expose typed operations to agents and to your own UI.
- [Coding agents](/docs/coding-agents#the-docs-mcp-server): connect a coding agent to these docs with `claude mcp add --transport http pracht-docs https://pracht.resynapse.dev/mcp`.
