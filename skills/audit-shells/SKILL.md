---
name: audit-shells
version: 1.5.1
description: |
  Audit pracht shells: missing `Loading()` on SPA routes, document tags inside a
  shell, shells that drop `children`, unused shells, and missing error
  boundaries.
  Use for "audit shells", "check shell composition", "find unused shells", "is
  my layout structured correctly".
allowed-tools:
  - Bash
  - Read
  - Grep
  - Glob
---

# Pracht Audit Shells

Report-only. Shells are named layout components rendered around routes. The
framework owns the document: a shell must not render `<html>`, `<head>`, or
`<body>`.

## Step 1: Enumerate

MCP: if `pracht dev-mcp` is registered, prefer its `inspect_*`, `doctor`, and `verify` tools to the CLI.
Run `pracht` through the project's package manager (`pnpm exec pracht`, `npx pracht`).

```bash
pracht inspect routes --json   # needs a vite config registering the pracht plugin
```

Build the usage map from `routes[]` **and** the non-null `notFound` entry:
shell name → `shellFile` → routes (with each route's `render` and
`hydrationEffective`). Read every shell file. `mode` says how shells are
registered (Step 3).

## Step 2: Per-shell checks

A shell module may export `Shell` (required), `loader`, `Loading`,
`ErrorBoundary`, `head`, `headers`, and `serverIslands`. Accept any parameter
spelling (`props`, destructuring) and sync or async functions.

| Check | Rule | Severity |
| --- | --- | --- |
| 2a Document tags | `<html`, `<head`, `<body` in shell JSX break the document | `error` |
| 2b Head tags | `<meta`, `<title>`, `<link rel` in shell JSX render into `<body>` — move them to `head()` | `warn` |
| 2c `Shell` | named export `Shell` that renders `children` on every branch; a shell that never renders it blanks every page | `error` |
| 2d `Loading` | a shell with a `render: "spa"` route and no `Loading` export: the initial SPA document shows the shell with an empty slot until the route's code and data load (client navigations keep the current page visible, so only first load is affected). Skip if the shell itself renders pending UI | `warn` |
| 2e `head()` | must resolve to `HeadMetadata`: `title`, `lang`, `meta`, `link`, `script`, `fonts`, `styleNonce`, `fontNonce`, `scriptNonce`. A shell `head()` that always returns `undefined` → delete it | `info` |
| 2f `headers()` | must resolve to `HeadersInit` (a plain object, a `Headers`, or `[name, value]` tuples). Always-`undefined` → delete it | `info` |
| 2g `ErrorBoundary` | valid on shells and routes. A route's own boundary handles that route's loader errors; the shell boundary also wraps the `Shell` render itself, so never flag it as dead. Flag routes where neither the route nor its shell exports one | `info` |
| 2h `serverIslands` | each listed server island is requestable under the middleware of **every** route using the shell — confirm its loader authorizes from `context`; deeper review belongs to `/audit-auth` | `warn` |

### 2i. `loader`

Shell data is read with `useShellData()` in the shell and its routes. It
ships as `shellData` in full-hydration SSR/SSG/ISG documents and in
route-state responses for every route on a serverful target (except
same-shell navigations, which reuse it), so treat it as public there.

- Run `/audit-loaders` checks on it (serializability applies only to shells
  with full-hydration routes).
- `useShellData()` is `undefined` while the shell renders without data (SPA
  loading state, an error boundary after the shell loader failed). Flag
  unguarded dereferences — `error` when the shell has a `render: "spa"` route.
- Flag a shell loader used as an auth gate without gating middleware on its
  routes: same-shell navigations ask the server to skip it. Gate in middleware
  (`warn`).
- Several route loaders under one shell fetching the same value (the current
  user) may move into the shell loader (`info`) only when the value is the
  same for every route and may stay stale across same-shell navigations, and
  the shell serves no `render: "spa"` route on a static export (which fails
  the build). Otherwise suggest a shared helper.

## Step 3: Registration and usage

| `mode` | Registration | Check |
| --- | --- | --- |
| `manifest` | `defineApp({ shells })` | a shell registered there but in no `routes[]` entry and not `notFound.shell` is unused (`info`, recommend removal) |
| `pages` | each `_app.{tsx,ts,jsx,js}` file: `<pagesDir>/_app.tsx` as `"pages"`, `<pagesDir>/blog/_app.tsx` as `"pages:blog"` | confirm each route's `shell` is the nearest `_app` you expect and no directory silently falls back to `"pages"`. Shells replace, they do not nest: a directory `_app` needs its own `head()`/`headers()` |

List routes that resolve to no shell (`shell: null`) for the user to confirm.
An `_app` inside an underscore-reserved directory is a plain helper.

## Step 4: Verify and report

```bash
pracht doctor --json
```

It reports duplicate `_app` files in one directory and graph errors; add its
errors to the report.

| Shell | File | Used by | Check | Issue | Severity |
| --- | --- | --- | --- | --- | --- |

Do not delete or edit shells; recommend the change.

$ARGUMENTS
