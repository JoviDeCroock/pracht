---
name: pracht-scaffold
version: 1.6.1
description: |
  Generate pracht routes, shells, middleware, API routes, and capabilities with
  `pracht generate`, for manifest and pages-router apps, editing by hand only
  when the flags cannot express the shape. Use for "scaffold", "generate a
  route", "create a new page", "add middleware", "add an API route", "create a
  shell", "generate a capability".
allowed-tools:
  - Bash
  - Read
  - Write
  - Edit
  - Grep
  - Glob
  - AskUserQuestion
---

# Pracht Scaffold

Generate with the CLI, ask when render mode or shell assignment is ambiguous,
and keep only the exports the user needs.

MCP: if `pracht dev-mcp` is registered, call the matching `generate_*` MCP tool instead of Bash, and its `inspect_*` and `verify` tools for the checks.

## Step 1: Read the app

```bash
pracht inspect routes --json   # "mode": "manifest" | "pages", existing routes, shells, middleware
pracht inspect build --json    # build.adapterTarget
```

| Finding | Consequence |
| ------- | ----------- |
| `mode: "pages"` | No `generate shell`; middleware only as `--name _middleware`; `--shell`/`--middleware` flags unavailable |
| `build.adapterTarget: "static"` | Only `--render ssg`, or `spa` without `--loader`. No API routes, request middleware, or exposed capabilities — they fail `pracht verify`. For a write, the app needs an external service or a serverful adapter (`/pracht-deploy`) |
| `src/routes.ts` declares `constraints:` | Place new routes so they satisfy them (e.g. `/app/**` behind the required middleware). Never weaken a constraint; that needs the user |

Pick the kind:

| The user needs | Generate |
| -------------- | -------- |
| A page | Route; add `--loader` when it renders data (not a `useEffect` fetch) |
| A write shared by a form, a typed client, or an agent | Capability with `--expose http` (it has its endpoint); then `/add-capabilities` for schemas, trust config, and eval |
| A specific HTTP contract (webhook, file download, third-party callback) | API route |
| Layout or chrome shared by routes | Shell |
| Per-request logic before loaders (auth, redirects) | Middleware |

## Step 2: Generate

```bash
pracht generate route --path /dashboard --render ssr --shell app --loader
pracht generate shell --name app
pracht generate middleware --name auth
pracht generate api --path /health --methods GET,POST
pracht generate capability --name notes.search --effect read --expose http,mcp --description "Search notes"
```

`pracht generate route` flags:

| Flag                | Meaning                                                                      |
| ------------------- | ---------------------------------------------------------------------------- |
| `--path` (required) | Route path, e.g. `/dashboard` or `/blog/:slug`                               |
| `--render`          | `ssr` (default), `spa`, `ssg`, or `isg`                                      |
| `--shell`           | Registered shell name (manifest apps only)                                   |
| `--middleware`      | Registered middleware names, comma-separated (manifest apps only)            |
| `--loader`          | Include a `loader` export                                                    |
| `--error-boundary`  | Include an `ErrorBoundary` export                                            |
| `--static-paths`    | Include `getStaticPaths` (automatic for dynamic `ssg`/`isg` paths)           |
| `--title`           | Page title: `head()` in manifest apps, the `<h1>` text in pages apps          |
| `--revalidate`      | ISG window in seconds (`isg` only, default 3600)                             |
| `--test` / `--no-test` | Force or skip the Playwright smoke test (default: emitted when `playwright.config.*` or `e2e/` exists) |
| `--json`            | Machine-readable output (every subcommand)                                   |

Other subcommands:

| Command | Flags | Writes |
| ------- | ----- | ------ |
| `generate shell` | `--name`, `--loader` (shell data read with `useShellData()`) | `src/shells/<name>.tsx` + `shells` entry. Manifest only; pages apps add `_app.tsx` to the directory (`src/pages/blog/_app.tsx` → `pages:blog`) |
| `generate middleware` | `--name` | `src/middleware/<name>.ts` + `middleware` entry; pages apps: only `--name _middleware` (root, runs on every page, never on API routes) |
| `generate api` | `--path`, `--methods` (`GET,POST,PUT,PATCH,DELETE,HEAD,OPTIONS`) | `src/api/<path>.ts`; auto-discovered |
| `generate capability` | `--name` (dot-separated), `--effect` (`read` default, `write`, `destructive`), `--expose` (`http,webmcp,mcp`; omit for private), `--title`, `--description` (required when exposed) | `src/capabilities/<name, dots → dashes>.ts` (`notes-search.ts`) + `capabilities` entry (pages apps: module names itself) |

Generator rules:

- `--shell` / `--middleware` names must be registered first: generate the
  shell or middleware, then the route.
- `--expose webmcp` requires `http`; a `destructive` capability cannot be
  `webmcp`. The CLI rejects both.
- The generators wire `src/routes.ts` themselves; do not re-add entries.
  Hand-edit the manifest only for what they cannot express (groups, a route's
  `capabilities` page-tool list).
- `Refusing to overwrite existing file …` means the file exists: read it,
  check `pracht inspect routes --json` shows it wired (add a missing entry
  once), and edit it. Never fall back to the manual path for it.
- Follow every note the generator prints, e.g. install `@pracht/capabilities`
  or `@playwright/test` with the lockfile's package manager.

## Step 3: Fill in the generated code

Generated bodies are placeholders. Replace them:

| Kind | Placeholder | Replace with |
| ---- | ----------- | ------------ |
| Route | `{ message }` loader, `<h1>` title | Real data and UI; keep the `<h1>` text in sync with the smoke test |
| API `POST`/`PUT`/`PATCH` | Echoes `await request.json()` with `201`/`200` | Validation (or `defineApi()`), the write, the real status |
| API `GET` | `{ endpoint, ok: true }` | Real response; `HEAD`/`DELETE` return `204`, `OPTIONS` sends `allow` |
| Middleware | `return next()` (lets everything through) | The real check; gate routes with `--middleware` or a `group()`, keep login public. Sessions: `/add-auth` |
| `getStaticPaths` | One `example-<param>` record | The real param records (a bare `*` route's key is `"*"`, not `slug`) |
| Capability | `{ query }` input, echoes it as `result` | Real `input`/`output` schemas and `run()`; exposed: `/add-capabilities` for trust and MCP/WebMCP activation |
| Smoke test | Visits the path (dynamic segments filled with sample values), expects the `<h1>` | Real params or an authenticated fixture if the route is gated |

Conventions: Preact (`class` preferred over `className`), function
components, `import type` for type-only imports. Plain API handlers return a
`Response`; `defineApi()` handlers may return JSON values.

## Step 4: Verify

```bash
pracht typegen --check  # when src/pracht.d.ts exists; on failure run `pracht typegen`
pracht plan             # when the app commits .pracht/app-graph.json: show the diff, ask, then --write
pracht verify --json
npx playwright test e2e/<file>   # when a smoke test was generated
```

Report each created and updated file from the generator output.

## Manual fallback

Only for shapes the CLI cannot express. Read `src/routes.ts` first.

**Route**:

```tsx
import type { LoaderArgs, RouteComponentProps } from "@pracht/core";

export async function loader(_args: LoaderArgs) {
  return {/* loader data */};
}

export function head() {
  return { title: "Page Title" };
}

export function Component({ data }: RouteComponentProps<typeof loader>) {
  return <section>{/* route UI */}</section>;
}
```

Add `ErrorBoundary` only if requested and `getStaticPaths` only for dynamic
`ssg`/`isg` routes. Wire it with `route("/path", …, { render: "ssr" })` in the
right group, in the module-reference form the manifest already uses.

**Shell**: `export function Shell({ children }: ShellProps)` rendering
`{children}`, optional `head()`; never `<html>`, `<head>`, or `<body>`. Wire
as `name: () => import("./shells/file.tsx")` in `shells`.

**API route**: one export per method, bracket filenames for dynamic segments
(`[id].ts`, `[...slug].ts`), no manifest entry. Streaming and WebSockets:
<https://pracht.resynapse.dev/docs/api-routes>.

$ARGUMENTS
