---
name: audit-deps
version: 1.2.4
description: |
  Run a dependency vulnerability audit and map each advisory to the pracht
  routes, loaders, middleware, API handlers, and capabilities that import the
  package.
  Use for "audit deps", "scan for CVEs", "npm audit", "which routes use this
  vulnerable package".
allowed-tools:
  - Bash
  - Read
  - Grep
  - Glob
---

# Pracht Audit Deps

Report only — never install, update, or edit a lockfile.

Prerequisites: a vite config that registers the pracht plugin. Run `pracht`
through the project's package manager (`npx pracht …`, `pnpm exec pracht …`)
from the app root.

## Step 1: Run the audit

Run the audit at the nearest lockfile above the app root (in a workspace, the
workspace root). For `yarn.lock`, read
`packageManager` in `package.json` (fall back to `yarn --version`).

| Lockfile | Manager | Audit | Why |
| -------- | ------- | ----- | --- |
| `pnpm-lock.yaml` | pnpm | `pnpm audit --json` | `pnpm why <pkg>` |
| `package-lock.json` | npm | `npm audit --json` | `npm ls <pkg>` |
| `yarn.lock` | yarn Classic (`1.x`) | `yarn audit --json` (one JSON object per line; keep `type: "auditAdvisory"`) | `yarn why <pkg>` |
| `yarn.lock` | yarn Berry (`2+`) | `yarn npm audit --json --recursive` | `yarn why <pkg>` |
| `bun.lock` / `bun.lockb` | bun | `bun audit --json`; if the command is missing, report the gap and stop | `bun pm ls --all` |

A non-zero exit means advisories only when stdout holds the manager's report;
an `error` object or no JSON means the audit failed — report that, not a
clean result. Record per advisory: package, installed version(s),
advisory severity, vulnerable range, patched range, id/CVE, and the
vulnerable function if the advisory names one.

## Step 2: Find the direct dependency

Take the dependency chain from the audit output (pnpm
`advisories[*].findings[].paths`, npm `vulnerabilities[*].via`/`effects`), or
from the Why column. The first package in the chain that the app's
`package.json` lists is the direct dependency. In a workspace, drop
advisories whose chain never reaches this app's `package.json`.

## Step 3: Map to runtime roots

MCP: if `pracht dev-mcp` is registered, prefer its `inspect_*`, `doctor`, and `verify` tools to the CLI.

```bash
pracht inspect routes --json
pracht inspect api --json
pracht inspect capabilities --json
pracht inspect build --json    # build.adapterTarget
```

Build the root set, each with its execution phase:

| Root | From | Phase |
| ---- | ---- | ----- |
| route `file`, `loaderFile`, `shellFile` (also `notFound`) | `inspect routes` | `getStaticPaths` → build; `loader` on an `ssg` route → build, plus server request unless `build.adapterTarget` is `static`; other `loader`s → server request; component → server render (build when `build.adapterTarget` is `static`), plus client when `hydrationEffective` is `"full"` |
| `root` (document root module) | `inspect routes` | server request, plus client for every export but `dehydrate` |
| middleware names in `routes[].middleware`, `notFound.middleware`, capabilities' `middleware`, and `defineApp({ api: { middleware } })` | pages mode: `pages` = `<pagesDir>/_middleware.{ts,tsx,js,jsx}`; manifest: resolve each name through the `defineApp({ middleware })` map | server request |
| API `file` | `inspect api` | server request |
| capability `source` | `inspect capabilities` | server request (`transports` says who can call it) |
| modules in `pracht({ serverIslandsDir })` (default `src/server-islands/`) | glob | server request |
| modules in `pracht({ islandsDir })` (default `src/islands/`) | glob | server render, client |
| `vite.config.*`, `scripts/`, test files | glob | build/dev only |

Find importers of the direct dependency (and of the vulnerable package, when
the app imports it directly) across the app, excluding `node_modules` and
`dist`:

```bash
rg -n "(\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)['\"]<dep>(/[^'\"]*)?['\"]" \
  --glob '!node_modules' --glob '!dist' .
```

Skip `import type` lines. For each hit file that is not a
root, find its importers (`rg` for the module's path without extension, and
its `resolve.alias`/tsconfig `paths` spelling) and repeat until every chain
ends at a root. Record the imported symbols and the export that uses them;
phase a mixed module by that export.

## Step 4: Severity

`Reached` = an import chain ends at a server-request, server-render, or client
root (route and shell components render on the server in every hydration mode).
`Ungated` = at least one reaching route or API has no Gate (per
`/audit-auth`), or the capability is exposed over a transport without one.

| Advisory severity | Reached, ungated | Reached, gated only | Build/dev only | No importer found |
| ----------------- | ---------------- | ------------------- | -------------- | ----------------- |
| critical, high | `error` | `error` | `warn` | `info` |
| moderate | `warn` | `info` | `info` | `info` |
| low | `info` | `info` | `info` | `info` |

When the vulnerable package is a direct dependency, the advisory names a
function, and no hit imports or calls it, lower the result one level (say
so). Label every mapping `import evidence`.

## Step 5: Report

```
## error

- <pkg> @ <installed> — advisory: <severity> — <id/CVE> — patched: <range>
  Direct dependency: <dep> (chain: <dep> > … > <pkg>)
  Reached from:
    - SSR  /dashboard  loader   server  (src/routes/dashboard.tsx → src/server/db.ts)
    - capability notes.search   http,mcp (src/capabilities/notes.ts)
  Fix: <Step 6 row>
  Retest: the routes, APIs, and capabilities above
```

End with: `N critical, N high, N moderate, N low — N reached at runtime`. With
zero advisories, report the direct dependency count and lockfile age
(`git log -1 --format=%cr -- <lockfile>`).

## Step 6: Recommended fix

| Situation | Recommend |
| --------- | --------- |
| Direct dependency; a release inside its declared range fixes it | update it: `pnpm up <dep>`, `npm update <dep>`, `yarn upgrade <dep>` (Classic), `yarn up <dep>` (Berry), `bun update <dep>` |
| Direct dependency; fix only in a new major | read its changelog and plan the migration |
| Transitive; a newer release of the direct dependency pulls the fix | update the direct dependency |
| Transitive; no such release yet | an override: npm `overrides`, pnpm `pnpm.overrides` (or `overrides` in `pnpm-workspace.yaml`), yarn `resolutions`, bun `overrides` — and retest that the parent works with it |
| Chain runs through `@pracht/*` | `/upgrade-pracht` to a release with the fix; an override until one exists |

After the user applies a fix: re-run the Step 1 audit to confirm the advisory
is gone, then the project's test script with the detected manager and the
Retest list.

$ARGUMENTS
