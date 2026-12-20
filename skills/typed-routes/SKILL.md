---
name: typed-routes
version: 1.4.2
description: |
  Generate typed route helpers with `pracht typegen` and replace hard-coded
  hrefs and `navigate()` paths with route-id links.
  Use for "add typed routes", "fix typed links", "replace hard-coded hrefs",
  "run typegen".
allowed-tools:
  - Bash
  - Read
  - Write
  - Edit
  - Grep
  - Glob
  - AskUserQuestion
---

# Pracht Typed Routes

Commands are shown for pnpm; use the manager the lockfile names.

## Step 1: Inspect the resolved graph

MCP: if `pracht dev-mcp` is registered, prefer its `inspect_*`, `generate_*`,
`doctor`, and `verify` tools.

```bash
pracht inspect routes --json
```

Any route without an explicit `id` gets one derived from its path (`/` →
`index`, `/blog/:slug` → `blog-slug`, `/*` → `splat`), so it changes when the
path does.

| Router (`mode` in the JSON) | Ids |
| --- | --- |
| `manifest` | add an explicit `id` to every route app code links to |
| `pages` | keep the derived ids — explicit ids need ejecting to a manifest |

```ts
route("/products/:id", () => import("./routes/products/[id].tsx"), {
  id: "product",
  render: "ssr",
});
```

## Step 2: Generate route types and helpers

```bash
pracht typegen
```

This writes (paths move if the project passes `--out`, `--runtime-out`, or
`--capabilities-out` in its scripts — reuse those flags everywhere below):

- `src/pracht.d.ts` — module augmentation for route ids, params, loader data
  types, and API route request/response types (consumed by `apiFetch()`).
- `src/pracht-routes.ts` — runtime `href()` helper backed by the same route map.
- `src/pracht-capabilities.d.ts` — once the app registers capabilities (kept,
  emptied, after the last one is removed): typed `invokeCapability()`,
  `callCapability()`, and `<Form capability>` results.

`pracht dev` refreshes them when routes change, at the default paths only
(with custom flags, rerun the project's typegen script). Never hand-edit them.

Existing app (not scaffolded by a current `create-pracht`) — make the types
reach both programs and CI:

| Check | Fix |
| --- | --- |
| `pracht doctor --json` warns `tsconfig.client.json does not include src/pracht.d.ts` | add `"src/**/*.d.ts"` to that tsconfig's `include` (without it `<Link route>` accepts any string and `useRouteData()` is `unknown`) |
| every other tsconfig that checks `src/` includes `src/**/*.d.ts` | same |
| `typecheck` script does not run typegen | prefix it with `pracht typegen && ` and do the same for `dev`, or commit the generated files and run `pracht typegen --check` in CI |

## Step 3: Replace string navigation where it matters

Find candidates and map each literal path to a route id from the Step 1 JSON
(match `path`, fill `params` from the dynamic segments):

```bash
rg -n 'href="/|href=\{`/|navigate\(["`]/' src/
```

Leave untouched: `/api/…` paths (use `apiFetch()`), files under `public/`,
external or user-provided URLs, any path that matches no route, and
`redirect("/…")` — `redirect()` adds the deploy base itself, so never pass it
`href()` output (under `base: "/app/"` that yields `/app/app/…`).

### Components

```tsx
import { Link, useNavigate } from "@pracht/core";

export function ProductLink({ id }: { id: string }) {
  const navigate = useNavigate();

  return (
    <>
      <Link route="product" params={{ id }} search={{ ref: "home" }}>
        View product
      </Link>
      <button onClick={() => void navigate({ route: "product", params: { id } })}>
        Open product
      </button>
    </>
  );
}
```

`<Link>` renders a normal `<a>`. Carry over any `prefetch`, `preserveScroll`,
`viewTransition`, or `speculate` props the old link had. A GET link with side
effects gets both `speculate={false}` and `prefetch="none"`. Components in
`src/islands/` have no router on `islands` routes (`<Link route>` throws,
`useNavigate()` does nothing): use `<a href={href(…)}>` from below.

### Outside components

Import `href` from the generated `src/pracht-routes.ts`, with a path relative
to the current file:

```ts
import { href } from "./pracht-routes";

const productUrl = href("product", {
  params: { id: "123" },
  search: { tab: "details" },
});
```

Use `href()` in loaders that return URLs, sitemap helpers, menu config, test
fixtures, and other non-component code.

### Loader data

After typegen, `useRouteData(routeId)` returns that route's loader data with
no generic — route ids autocomplete and the type follows the route's loader
(or its separate loader file from the manifest):

```tsx
import { useRouteData } from "@pracht/core";

export function Component() {
  const data = useRouteData("product");
  return <h1>{data.product.name}</h1>;
}
```

Routes without a loader type their data as `undefined`; Markdown and other
non-JS/TS route files without a separate loader as `unknown`. The id must be the active route (a mismatch
throws), so a shell or island needing another route's data takes it as props.
`useShellData("app")` works the same for shell loaders and is `| undefined`.

### Search params

A route that reads its query string should export a `search` schema instead
of parsing `url.searchParams` by hand. Use the Standard Schema validator the
project already depends on (Zod, Valibot, ArkType); add one only with the
user's approval. Typegen then types `search` on `<Link>`, `navigate()`, and
`href()` from the schema's input, and `useSearch(routeId)` returns its output:

```tsx
import { Link, useSearch, type LoaderArgs, type SearchArgs } from "@pracht/core";
import * as z from "zod";

export const search = z.object({
  page: z.coerce.number().int().min(1).default(1),
  q: z.string().optional(),
});

export async function loader(args: LoaderArgs & SearchArgs<typeof search>) {
  return listProducts(args.search); // { page: number; q?: string }
}

export function Component() {
  const { page, q } = useSearch("products");
  return <Link route="products" search={{ page: page + 1, q }}>Next</Link>;
}
```

- Values arrive as strings (arrays for repeated keys): coerce with
  `z.coerce.*`, and give optional params defaults so the bare URL is valid. A
  key that may repeat is a plain string when it appears once — accept both.
- `ssr`: a rejected query answers 400 and renders the route's `ErrorBoundary`
  with `error.issues`; client navigation does the same.
- `ssg`/`isg`: the build renders with an empty query, so the schema must
  accept one and the loader sees only the defaults. On `full` hydration routes
  the visitor's query is parsed after hydration (`useSearch()` updates; a rejected one swaps in the
  `ErrorBoundary` on a 200 page). Data that depends on the query belongs on
  an `ssr` route.
- Keep `useSearchParams()` for raw access; it is unchanged.

### API routes

After typegen, `apiFetch()` type-checks API calls end to end — paths,
methods, params, bodies and queries (for `defineApi()` routes), and response
types:

```ts
import { apiFetch } from "@pracht/core";

const item = await apiFetch("/api/items/:id", { params: { id: "42" } });
```

See <https://pracht.resynapse.dev/docs/api-validation> for `defineApi()` and
validation error handling.

Query and params values cross the wire as strings — write schemas that accept
string input (`z.coerce.number()`, not `z.number()`); `apiFetch()` rejects
query and params keys without a string representation at compile time when the
schema exposes a concrete input type. Handlers that need a custom status keep
typed payloads with `json(value, { status })`.

## Step 4: Param and search rules

Missing or extra params fail typecheck, and so do unknown or wrongly typed
`search` keys on routes that export a `search` schema. `*` is `params: { "*": … }`, `:path*` is `params: { path: … }`, and
routes without dynamic segments omit `params`.

## Step 5: Verify

Run at least:

```bash
pracht typegen --check
pracht verify --json
```

Then the project's `typecheck` script (else `tsc --noEmit -p <each tsconfig>`).

Prove typing is live: add `<Link route="__not_a_route__" />` to a client
component and typecheck the client program alone
(`tsc --noEmit -p tsconfig.client.json`, or the checker the script uses, such
as `tsrs`). It must
fail naming `__not_a_route__`; if it passes, the Step 2 tsconfig fix is
missing. Remove the probe, rerun the typecheck, and confirm
`rg -n '__not_a_route__' src/` prints nothing.

## Rules

1. Start from `pracht inspect routes --json`; never infer the route map from
   files.
2. After adding, removing, or renaming routes, run `pracht typegen` and keep
   the generated changes with the route change.

$ARGUMENTS
