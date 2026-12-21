# Agent Workflow — provable authoring, reviewable changes

Pracht is designed to be operated by coding agents as much as by humans. That only
works if two things hold:

1. **An agent can author correctly without guessing** — conventions are explicit,
   scaffolding is canonical, and there is a deterministic oracle to iterate against.
2. **A human can review cheaply and trust the result** — the reviewable surface is
   an intent-level diff plus machine-enforced invariants, not a pile of code the
   reviewer must re-derive.

This document describes the four mechanisms that implement this and how they fit
together. See [MCP.md](MCP.md) for the MCP tool surface agents use to drive them.

---

## Explain a page

`pracht explain <path> [--json]` uses the graph-only Vite server and
`matchAppRoute` on an app-relative path. It reads loader hints without
invoking loaders. It describes the expected lifecycle, independent of any
specific browser cache or request. Dynamic ISG advice uses the export hint
without calling `getStaticPaths()`. Only paths enumerated at build time
participate in ISG. On server deployments the router fetches visitor shell
data on the first navigation after an SSG or ISG document. Static exports
need a new build to update data in every hydration mode.

An analyzed or budgeted build writes
`dist/server/route-sizes.json`. Matching by pattern, render and hydration
prevents reusing a measurement across mode changes. Rebuild after code edits.

## 1. The app-graph snapshot and `pracht plan`

Because pracht resolves the whole app into an explicit graph (routes, render modes,
shells, middleware, API endpoints, capabilities, constraints), "what did this change
do" has a canonical answer that is not the raw code diff.

- `.pracht/app-graph.json` is a committed, canonically-ordered serialization of the
  resolved graph — a route-graph lockfile. `pracht plan --write` refreshes it.
- `pracht plan [--base <ref>]` (default `origin/main`) resolves the **live** graph
  through Vite (the same resolution `pracht inspect` and the dev server use), reads
  the snapshot committed at the base ref via `git show`, and prints a structural
  diff:

  ```
  + route /pricing  render=isg  shell=public  middleware=[]  (4.2kb gz / 25.0kb limit)
  ~ middleware route /dashboard  [auth] → [auth, audit]
  - route /legacy
  + api   /api/webhooks/stripe  methods=[POST]
  ! capability notes.purge  now exposed via mcp — reachable by agents
  ! middleware api  [auth] → []
  ~ capability notes.search  HTTP path /api/capabilities/notes/search → /api/search
  + constraint require-middleware /app/**  middleware=["auth"]
  ```

- Capability lines answer the question a route diff cannot: **did this change
  widen what agents can reach?** A `!` marks a widening — a new exposure, a
  `destructive` capability reclassified out of the confirmation flow, an
  `agentPolicy` downgraded from `require`, or an input schema
  that now accepts more than it did (a dropped `required` field, an opened
  `additionalProperties`, a raised or removed bound, including nested ones like
  `input.limit: maximum raised (50 → 5000)`). Narrowings and removals stay quiet.
  Enabling `agents.mcp` is also a widening because it turns every declared
  `expose.mcp` capability from graph metadata into a remotely served tool.
  Enabling `agents.mcp.destructive` is a second widening because it makes the
  declared destructive subset reachable too. The plan records endpoint and
  destructive-mode changes explicitly, but only records the destructive switch
  when at least one declared destructive MCP capability can actually be served.
  When anything widened, `--markdown` puts a callout above the diff instead of
  leaving it to be spotted in the fence.

- Access is compared by its *effective* value, never by how it is written.
  `agentPolicy` is the explicit value, else the snapshot's
  `webBotAuth.policy`, else `observe`; spelling out the inherited value is no
  change, and an explicit `observe` under a `require` default is
  `policy-weakened`. Per-tool MCP scopes (`expose.mcp.scopes`) are compared
  only while the capability stays on the `mcp` transport, and a dropped scope
  is `!` only when `agents.mcp.auth.requiredScopes` no longer requires it.

- Middleware is compared per request entry point, as the chain the runtime
  runs (`GraphSnapshot.middlewareChains`, built by
  `effectiveMiddlewareChains`): `route <path>` with group middleware ahead of
  the route's own (only the first declared of several routes with the same
  pattern, since the router never reaches the others), `notFound` when the
  app has a custom page, `api` for every API route, `capability <name>` for
  the capability's own chain (what direct invocation runs), and
  `capability <name> via network`, which is `api.middleware` followed by the
  own chain, present only while the capability is exposed over HTTP or is an
  MCP tool `isMcpToolServed` says the endpoint serves. Every entry point is
  recorded, empty chains included, so a key's absence means the entry point
  does not exist: a network chain that disappears with its transport, or a
  deleted not-found page (`GraphDiff.notFoundChange`, a `- notFound` line),
  is not a stripped guard. Each entry carries its registered module path. A
  chain entry whose name is unregistered or whose module is not a non-empty
  string fails graph resolution with an error naming the entry point and the
  middleware. Capabilities whose contract could not be read have no entry
  point.

- App-level access settings that no route or capability entry carries are
  `config` lines (`GraphDiff.configChanges`, `FieldChange`s keyed by their
  `defineApp()` path): `api.requireSameOrigin`,
  `agents.webBotAuth.{policy,keys,directories,requireComponents}`,
  `agents.mcp.allowedOrigins`, and `agents.confirmation.mode`. They live in
  the snapshot as `AccessSnapshot`, built by one function
  (`canonicalAccess`) for writing, reading and diffing: unordered lists
  sorted, defaults omitted, Web Bot Auth keys as `{kid, agent?, x}` deduped by
  kid the way `resolveStaticKey` resolves them (first match wins, kid defaults
  to the JWK thumbprint), directories as https origins, and
  `requireComponents` minus anything another entry or the always-required
  `@authority` implies. Those Web Bot Auth rules are exported from
  `@pracht/capabilities/server/internal` so the CLI and the verifier cannot
  drift. `plan` fails on key material the verifier could not use (an unset
  env var) instead of recording it as absent.

- A `middleware` line (`GraphDiff.middlewareChanges`) for an entry point
  both sides have is `!` unless the new chain is the old one, entry for entry
  (name and module), with entries appended: a removal, a reorder, an entry
  inserted ahead of an existing one, or a module swapped behind a name can
  each let a request past a guard. A snapshot diff cannot tell a rename from
  a new entry point, so when a change removes a route, page or capability
  with middleware, every added route or capability missing any of that
  middleware is flagged too (`replaces` on the change:
  `! middleware route /team/:slug  added without [auth], which removed route
  /team/:id had`). An added route is compared only with a removed route of
  the same pattern when there is one (`:param` names erased), else with every
  unpaired removal. A `!` on a config line marks a dropped
  guard or a newly trusted party: the same-origin check off, `require`
  relaxed, a required component no longer implied, `human` confirmation
  dropped, or a key, directory or browser origin not trusted before. A key
  counts as new when its kid, agent label or `x` differs.

- `plan` compares declared configuration per entry point: it is a review aid,
  not a proof of access. It does not model middleware implementation changes
  behind an unchanged module path, precedence between overlapping route
  patterns (`/:section/me` vs `/team/:id`), or production-only config (the
  graph server runs in development mode, so `!import.meta.env.PROD` reads as
  `false`).

- A base snapshot that exists at the ref but cannot be read or parsed fails
  `plan` with an error; only a missing file is `baseStatus: "no-snapshot"`.

- Snapshot format 3 (`ACCESS_RECORDED_SNAPSHOT_VERSION`) is the first that
  records access config and middleware chains. Against an older base,
  `diffGraphSnapshots` sets `accessUnrecorded`, emits no `configChanges`,
  compares only route and capability middleware, by name, prints an
  `! access baseline unrecorded` line, and never reports `identical`. Unknown
  is not widened: `accessUnrecorded` alone leaves `widensAgentSurface` false,
  and the text footer and markdown callout say access changes are unknown
  instead. The version bump also marks every older committed snapshot stale,
  so upgrading apps refresh it once. Not tracked yet:
  `webBotAuth.clockSkewSeconds` / `maxLifetimeSeconds` and
  `agents.confirmation.ttlSeconds` / `singleUse`.

- `--markdown` emits the same diff fenced for a PR comment; `--json` is the full
  structured payload (`PlanReport`). Per-route gzip sizes are annotated when the
  last build produced a budget report.
- `pracht verify` fails when the snapshot is stale, so a committed snapshot is
  always trustworthy — the plan in a PR cannot drift from the code.
- A snapshot committed before capabilities were tracked simply has none, so the
  first plan after upgrading reports every capability as added; `pracht plan
  --write` settles it.

Review flow this enables: the reviewer reads the plan first ("did the agent add
exactly the route it was asked to, behind the right middleware?"), then reads only
the component/loader bodies. Collateral changes the task didn't mention show up as
extra plan lines immediately.

Implementation: `packages/cli/src/graph-snapshot.ts` (snapshot, diff, formatters),
`packages/cli/src/commands/plan.ts`, shared Vite boot in
`packages/cli/src/app-server.ts`.

## 2. Constraints — invariants the machine enforces

`defineApp({ constraints })` declares invariants over the resolved route graph.
The human reviews a few constraint lines once; from then on **no author, human or
LLM, can merge a violation** because `pracht verify` (run in CI) fails.

```ts
import { defineApp, forbidRenderMode, requireHead, requireMiddleware, requireShell } from "@pracht/core";
// The manifest is bundled into the client too, so these come from the
// browser-safe entry as well — no separate import path needed.

export const app = defineApp({
  // ...
  constraints: [
    requireMiddleware("/app/**", "auth"),   // every /app route needs auth
    requireShell("/app/**", "app"),         // ...and the app shell
    forbidRenderMode("/app/**", "ssg", "isg"), // no accidentally-static private pages
    requireHead("**"),                      // every route has head() (own or shell)
  ],
});
```

Pattern semantics (segment-wise against the declared path): `*` matches exactly one
segment (including `:param`), a trailing `**` matches zero or more segments,
`"**"` alone matches every route. Constraints are carried through
`resolveApp()` so the CLI evaluates the same graph the runtime serves.
Evaluation is pure (`evaluateConstraints` in `packages/framework/src/constraints.ts`);
the CLI answers the `head()` check from the build's own head hints, which the
resolved graph carries as each route's `hasHead`
(`headlessRoutePaths` in `packages/cli/src/graph-snapshot.ts`). Pages apps export constraints from
the root `src/pages/_app.config.ts`; verification evaluates the generated graph
with the same rules.

For a manifest app, `pracht verify` and `pracht doctor` always resolve the app
graph (`tryResolveLiveGraph` in `verification-graph.ts`): route count, manifest
module existence, shell and middleware registries, and constraints come from the
resolved app, so routes spread in from other modules, extensionless imports, and
a `constraints` variable passed by shorthand are all seen. When the graph cannot
be resolved but the Vite config loads, the manifest checks read the pracht
plugin's static manifest facts (`api.pracht.manifestFacts()`, the same
`AnalysisSession.manifest()` the build uses), so a bare ref resolves, the
route count covers imported fragments, a manifest import of a missing local file
is an error, and a manifest that does not parse is reported instead of passing
with zero module paths; a warning names the resolution error (an error when a
graph check needed it). Only when the config itself does not load
are the manifest's literal relative paths checked, with no route count. `pracht
dev` prints the same error and route count under Vite's URLs when its banner
cannot resolve the graph.
Pages apps still boot the graph only when they opt in (constraints declared or a
snapshot committed).

## 3. Output-level proof — generated smoke tests

`pracht generate route` (CLI and MCP `generate_route`) emits a Playwright smoke
test at `e2e/<route-id>.spec.ts` whenever the app has a Playwright setup
(`playwright.config.*` or an `e2e/` directory): the route serves with a
non-error status and renders its heading. Dynamic segments get example values
matching the `getStaticPaths` stub (`/blog/:slug` → `/blog/example-slug`).
`--test` forces emission, `--no-test` skips it.

Generated tests import `@playwright/test`. Existing Playwright apps already
have that dependency; when `--test` forces a smoke test in an app without it,
the generator prints the install step for the app's package manager
(for example `pnpm add -D @playwright/test`).

The point: every LLM-authored route arrives with a falsifiable claim attached.
"The route exists and renders" is proven by CI, not asserted in a PR description.

## 4. `pracht report` and the authoring guide

- `pracht report [--base ref] [--out file]` assembles the factual half of a PR
  description from machine truth: the plan diff, `pracht verify` results, and the
  budget table. Agents (and humans) add the "why"; the "what" is generated and
  therefore cannot misrepresent the diff.
- `pracht llms` prints the embedded authoring guide (project layout, conventions,
  the verify → plan → report loop); `pracht llms --write` writes `llms.txt` into
  the app root. The MCP `get_docs` tool returns the same text, so any MCP client
  gets the conventions without repo-local skills. Source:
  `packages/cli/src/authoring-guide.ts`.
- `pracht docs [topic] [--search q]` serves the public site pages
  (`examples/docs/src/routes/docs/*.md`) bundled into `@pracht/cli`, so an agent
  reads docs that match the installed version, offline. The package build runs
  `packages/cli/scripts/sync-docs.js` (logic in `docs-bundle.js`), which writes the gitignored
  `packages/cli/docs/` (`<slug>.md`, `index.json`, `index.md`): frontmatter is
  reduced to `title`/`lead`/`url`, links to other docs pages become sibling
  files (`routing.md#anchor`), other site paths become absolute
  `https://pracht.resynapse.dev` URLs, and relative assets point at GitHub.
  Sections come from the sidebar in `examples/docs/src/nav.ts`; both
  are external inputs of the CLI in `scripts/build.mjs`, so a docs edit rebuilds
  it. The `get_docs` (`topic?`), `list_docs`, and `search_docs` MCP tools read
  the same bundle via `packages/cli/src/docs.ts`; topics only ever resolve to
  index entries, never to a path. Section anchors are derived from Markdown
  but must equal the ids the site renders through marked;
  `examples/docs/test/cli-docs-anchors.test.ts` compares them on every page
  against the site's `src/utils/heading-slug.ts`. CI caches
  `packages/cli/docs` with `packages/*/dist`, so jobs that skip the build
  still have the bundle.
- `pracht skills add` treats the agent-skills index as untrusted
  (`packages/cli/src/commands/skills.ts`). Every download is checked against
  the index's SHA-256 digest, and the whole index is rejected if any entry
  lacks a 64-character hex digest. Index and skill URLs must use `https`;
  `http` is accepted only for loopback hosts (an offline mirror or a test),
  because plaintext lets an attacker rewrite the digest with the body. It
  refuses to write through a symlinked `.claude/skills` or skill directory;
  `--force` allows a link that resolves inside the project, and one that
  leaves the project is always refused.

---

## Measuring task completion

`bench/tasks/tasks.json` versions five coding tasks and five runtime-agent
tasks. `bench/tasks/run.mjs` requires a pinned local fixture commit and an
explicit agent command, clones a disposable checkout per trial, and runs
configured acceptance commands after the agent exits. All criteria must pass;
agent-reported completion is not an oracle. Evaluators should live outside the
agent-editable checkout.

Results retain failed trials, command timeouts, exact agent/framework metadata,
and nullable host-reported telemetry. Summaries group by fixture SHA, agent
version, and suite/configuration hashes, and include observation counts for
optional metrics. This harness is
opt-in and separate from `pracht eval`, unit tests, and byte-budget CI. The
public Testing agent flows page explains the distinction for app authors;
`bench/tasks/README.md` describes contributor setup and comparison controls.

## CI recipe

```yaml
- run: npx pracht verify            # constraints + snapshot freshness + wiring
- run: npx pracht build --analyze   # budgets fail the build
- run: npx playwright test          # generated smoke tests + your e2e suite
- run: npx pracht plan --markdown --base origin/main > plan.md
- run: gh pr comment "$PR" --body-file plan.md   # intent-level diff for reviewers
```

## Design notes

- **Snapshot over historical resolution.** `pracht plan` reads the base graph from
  the committed snapshot rather than re-resolving the app at the base ref (which
  would need a worktree checkout plus that ref's dependency tree). The snapshot is
  itself part of the PR diff — reviewers see the graph change in git even without
  running anything — and verify's staleness check keeps it honest.
- **Constraints live in the manifest** so they travel with the graph, appear in
  plan diffs when they change (`+ constraint ...`), and are resolved by the same
  `resolveApp()` path the runtime uses.
- **Graph commands load modules strictly.** `pracht inspect`, `pracht plan`, the
  MCP inspection tools, and verify's live graph checks load registered API and
  capability modules with `strict: true` (`graph-snapshot.ts`,
  `commands/inspect.ts`): a module-init error, unsupported runtime import, or
  invoked graph-only helper fails the command under the original route, file, or
  capability name instead of degrading to inferred or `null` metadata.
  Capability typegen loads contracts the same way; API typegen reads route paths
  without executing API modules.
- **A failed command reports through `handleCliError`** (`utils.ts`): with
  `--json` it prints one `{ ok: false, error }` object, otherwise the message
  alone (the stack only under `DEBUG`). Errors quoted from Vite keep their
  colour only on a terminal without `NO_COLOR` (`terminalText`), and every
  verify/doctor check message is stored without escape codes (`createCheck`).
- **Weakening a constraint is a policy change.** The authoring guide instructs
  agents to never delete or loosen a constraint to make verification pass;
  constraint edits surface as their own plan lines for the reviewer.

## First shared-operation walkthrough

The public `/docs/recipes/first-workflow` tutorial uses `examples/basic` as
a runnable starting point. It replaces `notes.create` with shared Zod input
and output schemas, applies the existing session middleware independently to
the page and capability, and enables route-scoped WebMCP beside the HTTP
projection. The example notebook is shared in-memory state, not tenant storage.

Its recipe fences participate in `examples/docs/test/recipes-snippets.test.ts`,
which resolves Zod through the CLI workspace dependency so Standard Schema
inference is checked against the real validator.
The walkthrough deliberately uses existing form/result handling and session
login rather than introducing a second mutation or authentication API. The
production check runs the Node build locally; publication remains a separate
deployment step with a real user store and persistent storage.
