---
name: audit-secrets
version: 1.3.1
description: |
  Detect env vars and secrets that reach the client through loader data,
  hydration state, or server-only modules imported by client code.
  Use for "audit secrets", "find leaked env vars", "is my API key exposed",
  "scan for credential leaks".
allowed-tools:
  - Bash
  - Read
  - Grep
  - Glob
---

# Pracht Audit Secrets

Report-only. A server read of a secret is routine; a **leak** is a secret
that reaches something a browser can read. Every confirmed finding names that
output.

| Browser-readable output | Carries |
| --- | --- |
| Full-hydration SSR/SSG/ISG document | route + shell loader data and root `dehydrate()` in `<script id="pracht-state">`; a `render: "spa"` document carries only the root snapshot |
| Route-state response (serverful; any request with `x-pracht-route-state-request: 1`) | route `data` + `shellData` + root snapshot for **every** route, whatever its hydration |
| Static-export state files | the same, for full-hydration routes only |
| Rendered HTML | anything a route, shell, island, or server island renders; island and server-island props as attributes |
| Client JS chunks | anything client code imports or inlines |
| `head()`, `headers()`, API and capability responses | whatever they return |

On a serverful target, treat every route and shell loader return as public.

## Step 0: Native env check on a current build

MCP: if `pracht dev-mcp` is registered, prefer its `inspect_*`, `doctor`, and `verify` tools to the CLI.
Run `pracht` through the project's package manager (`pnpm exec pracht`, `npx pracht`).

```bash
pracht build
pracht verify --json
```

The build rewrites `dist/`; say so first. It fails when a client chunk
references a non-public env var (not `PRACHT_PUBLIC_`-prefixed, not a Vite
built-in) or imports `@pracht/core/env/server`. `verify` re-scans the client
output and reads the build's `_pracht/env-safety.json` report under
`dist/client`. Fold its env check into the report, and mark Step 0
**incomplete** if the build failed for another reason or `verify` says no
client output, no report, or that detection is disabled.

In `vite.config.*`, every `envSafety: { allow: [...] }` name and
`envSafety: false` is a finding. A custom Vite `define` inlines values the scan
cannot see — review each one by name.

## Step 1: Secret-shaped identifiers

```
SECRET|TOKEN|API[_-]?KEY|PRIVATE[_-]?KEY|PASSWORD|PASSPHRASE|SESSION[_-]?SECRET|JWT[_-]?SECRET|WEBHOOK[_-]?SECRET|DATABASE[_-]?URL|DB[_-]?URL|CONNECTION[_-]?STRING|CLIENT[_-]?SECRET|REFRESH[_-]?TOKEN
```

Sources: `process.env.X`, `context.env.X` (Cloudflare bindings),
`serverEnv.X` (`@pracht/core/env/server`), and identifiers matching the regex.
Matches are leads, not findings.

## Step 2: Trace sources to outputs

```bash
pracht inspect routes --json
pracht inspect api --json
pracht inspect capabilities --json
```

| Module | Where | Output to trace into |
| --- | --- | --- |
| Route loader | `loaderFile` when it exports `loader`, else `file`, for each `routes[]` entry and non-null `notFound` | state (see table above) and rendered HTML |
| Shell loader | each distinct `shellFile` | `shellData` and rendered HTML |
| App root | `root` from the same JSON (`defineApp({ root })` / `<pagesDir>/_root.tsx`) | the `dehydrate()` snapshot; for `@pracht/query`, the queries its `dehydrate` options keep (default: every successful one) |
| Island / server-island call sites | components rendering them (not islands nested inside another island) | props serialized into HTML |
| API handlers, capabilities | `api[].file`; `capabilities[].source` | response bodies, capability outputs |

For each, follow sensitive sources to the output. Flag spreads (`...row`,
`...user`, `...env`) from a source holding secrets, and returned objects that
name sensitive keys. On a static export, `islands`/`none` route data reaches
the browser only through rendered HTML and props.

## Step 3: Client import boundaries

Grep client-rendered files (route components, shells, the app root, islands,
and everything they import) for imports of `node:*` builtins,
`@pracht/adapter-*`, local modules under `pracht({ serverDir })` (default
`src/server/`), and modules whose top level
reads `process.env.*`. The Vite plugin strips only the route exports `loader`,
`head`, `headers`, `getStaticPaths`, `markdown`, and `serverIslands`; a
component that imports `../server/db` still pulls `db` into the bundle.

The app root's browser copy drops only `dehydrate` and imports nothing else
uses. In an app-authored root where `dehydrate` shares a destructuring with
`setup`, `Root`, or `hydrate`, is reached through `export *`, or is called by
other code, the server-only values it closes over ship — flag those values.
The `@pracht/query` root uses that destructuring and holds none.

## Step 4: Other surfaces

- `head()` `meta`/`link` values and `headers()` values that look like tokens.
  SSG/ISG document headers land in `dist/server/headers-manifest.json`, and
  serverful builds publish a copy at `dist/client/_pracht/headers.json`.
  Header policy belongs to `/audit-headers`.
- `<Form action>` and `prefetch(url)` URLs carrying tokens in the query.
- Inline `<script>` content emitted by shells.

## Step 5: `.env` discipline

- `.env*` is in `.gitignore`; `.env.example` is tracked and holds no real
  values.
- Committed secrets (lists files only, so no value is printed; read each hit
  and report the identifier name):

  ```bash
  git ls-files -z | xargs -0 grep -lIiE '(SECRET|TOKEN|API[_-]?KEY|PASSWORD|PRIVATE[_-]?KEY)[A-Z_]*["'\'' ]*[:=] *["'\'']?[A-Za-z0-9+/_=-]{20,}'
  ```

- Client env reads go through `publicEnv` (from `@pracht/core`) or
  `import.meta.env.PRACHT_PUBLIC_*`. Flag client `VITE_*` reads unless
  allowlisted and reviewed, and any public name that is secret-shaped.
- Flag a client read of `import.meta.env` that is not a single-key access
  (bare reference, destructuring, spread, bracket access): Vite inlines an
  object with **every** exposed variable.
- Server reads use `serverEnv` or `context.env`.

## Step 6: Report

| File:Line | Source (name only) | Output | Status | Severity |
| --- | --- | --- | --- | --- |

Status is `confirmed` (traced to an output) or `suspected` (lead without a
complete trace). Never print a value.

| Severity | Finding |
| --- | --- |
| `error` | confirmed secret in an output; committed secret (also recommend rotation); secret-shaped public or allowlisted name; `envSafety: false` |
| `warn` | suspected flow; spread of a row that may hold secret columns; client import of a module reading `process.env`; unreviewed custom `define` |
| `info` | header value that looks like a token |

End with a coverage line: target, whether Step 0 ran on a fresh build, and
which outputs were traced. Recommend allowlist projections (`{ id, name,
email }`) over blocklist filtering. Do not apply fixes.

To confirm a loader finding on a serverful target, serve the Step 0
build (`pracht preview --skip-build` in the background on `$PORT` or 3000 for
Node and Cloudflare; a deployed preview URL for Netlify/Vercel), list the
route-state key paths without printing values, then stop the server:

```bash
curl -s -H 'x-pracht-route-state-request: 1' http://localhost:3000/<path> \
  | jq -c '[paths(scalars) | map(tostring) | join(".")]'
```

$ARGUMENTS
