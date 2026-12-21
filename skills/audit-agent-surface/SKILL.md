---
name: audit-agent-surface
version: 1.2.4
description: |
  Inventory what agents can reach in a pracht app (capability exposure, `agents`
  trust config, MCP auth, `llms.txt`, Markdown, OpenAPI) and report anything
  wider than intended.
  Use for "audit the agent surface", "what can agents do on my site", "is my MCP
  endpoint safe", "did this PR widen agent access".
allowed-tools:
  - Bash
  - Read
  - Grep
  - Glob
---

# Pracht Audit Agent Surface

pracht's agent surface is opt-in end to end
(<https://pracht.resynapse.dev/docs/agents>). State that baseline first:

- No loader or API route is inferred as a capability; a capability without
  `expose` has no network URL.
- `destructive` capabilities may use HTTP and remote MCP, never WebMCP. Their
  HTTP and MCP calls go through prepare/commit confirmation. Server-side
  `invokeCapability()` is trusted composition and is not confirmation-gated,
  except under an MCP tool call, where a destructive callee needs the served
  tool itself to be a confirmed destructive capability.
- Remote MCP rejects cookie-bearing requests and browser origins not in
  `agents.mcp.allowedOrigins`. `agents.mcp.auth` makes it an OAuth 2.0
  protected resource; without it, authorization is middleware's job.
This skill reports; it never mutates.

MCP: if `pracht dev-mcp` is registered, prefer its `inspect_*`, `doctor`, and `verify` tools to the CLI.

## Step 1: Inventory

```bash
pracht inspect agents --json         # webBotAuth, confirmation, MCP endpoint/auth, llmsTxt, per-capability summary
pracht inspect capabilities --json   # schemas, middleware, transports; mcpRuntimeStatus, mcpUnavailableReasons
pracht inspect routes --json         # mode, markdown, hydration, middleware
pracht inspect api --json
pracht verify --json
```

If an `inspect` command exits with an error, quote it as an `error` finding,
inventory what you can read from source, and mark unresolved fields `unknown`;
never infer policy for a module that did not load.

Where the config lives: manifest app → `defineApp({ agents, capabilities })`;
`"mode": "pages"` → `agents` export of `src/pages/_app.config.ts` and every
module in `src/capabilities/`. `llmsTxt.enabled: null` means an older plugin:
report `unknown`.

## Step 2: Reach per capability

Build one row per capability: name → effect → transports → reach → guard.

| Transport | Reach |
| --- | --- |
| none | Private: only server code via `invokeCapability()` |
| `http` | `POST` at `httpPath` for any client |
| `webmcp` | Page tool on its routes, acting as the signed-in user in their tab; no tools when the route's hydration is `"none"` |
| `mcp` | A remote tool only when the top-level `mcpRuntimeStatus` is `ready` and the tool is served |

An `mcp` transport is not served when: no `agents.mcp` endpoint
(`no-endpoint`); the tool declares `expose.mcp.scopes` and the endpoint has no
`auth` (`scopes-need-auth`); or it is destructive without
`agents.mcp.destructive` (`destructive-not-enabled`). A destructive tool that
would be served but lacks its preconditions (Step 5) blocks the **whole
endpoint** (`mcpRuntimeStatus: "blocked"`, reasons in
`mcpUnavailableReasons`). Text output labels unserved tools `mcp(unserved)`;
`mcp(unverified)` is `unknown`. Report reachable, unserved, blocked, and
unknown separately.

Guard layers. A layer counts only if its code rejects unauthorized callers
(read it): one that only logs or loads context is no guard, and an unreadable
one is `unknown`.

| Guard | Applies to |
| --- | --- |
| Capability's named `middleware` | HTTP, MCP, WebMCP, and `invokeCapability()` |
| `api.middleware` (manifest) | Capability HTTP endpoints (WebMCP page tools call these) and MCP tool calls; **not** `invokeCapability()` |
| `agents.mcp.auth` + `expose.mcp.scopes` / `requiredScopes` | MCP only |
| `agentPolicy: "require"` (or inherited `webBotAuth.policy`) | Capability HTTP (incl. WebMCP) and MCP dispatch, not pages or API routes |

## Step 3: Exposure vs. intent

| Check | Severity |
| --- | --- |
| `expose.mcp` but no `agents.mcp` (declared, served by nothing) | `warn` |
| MCP-reachable tool whose only guard reads a session cookie (MCP rejects cookie-bearing requests, so it authorizes nobody, or everyone if it fails open) | `error` |
| MCP-reachable tool on an endpoint without `auth`, with no rejecting middleware (named or `api.middleware`) and no `agentPolicy: "require"` | `error`, unless the app documents the tool as public |
| Exposed capability with no named middleware (other guards present) | `warn`, name the guard carrying the boundary |
| Private capability with empty `middleware` touching sensitive data (its named middleware is its only seam) | `warn` |
| WebMCP capability whose effective `agentPolicy` is `"require"` (page calls are unsigned, every call 401s) | `error` |
| WebMCP capability returning user-generated or third-party content without `expose.webmcp: { untrustedContent: true }` | `warn` |
| WebMCP output without a bound (`limit`/`maximum`) or likely above ~1.5K | `warn` |
| Custom `expose.http.path` outside `/api/**` (escapes path-scoped host rules) | `warn` |
| Standalone `registerWebmcpTools(..., { exposedTo })` (grep): other origins' documents can call the tools | `warn`; integrated capability tools never set it |
| MCP-exposed capabilities with no `pracht eval` scenario using `"transport": "mcp"` | `info`: served reach is unproven |

`pracht eval` MCP scenarios make real calls: throwaway server, `read` steps,
test tokens only.

## Step 4: MCP OAuth posture (`agents.mcp.auth`)

| Check | Severity if not met |
| --- | --- |
| `resource` is canonical HTTPS (loopback HTTP only), no query/fragment/non-root trailing slash, and identifies the endpoint (`/app/mcp` under base `/app/`) | `error` |
| Every `authorizationServers` issuer is canonical HTTPS without query or fragment | `error` |
| `verify` is a module reference under `src/server`, `src/middleware`, or `src/capabilities` that default-exports a function (inline or missing → `error`; a `blocked` inspection reason here is conclusive) | `error` |
| The verifier checks token audience against `resource` | `error` |
| `requiredScopes`, per-tool `expose.mcp.scopes`, or per-capability checks of `context.tokenAuth.scopes` | `warn` |
| Audit sink keeps `event.tokenAuth.subject`/`clientId` when per-account attribution is required | `warn` |
| Scope names in the CORS-open metadata reveal nothing sensitive | `info` |

Probe a local server. When `src/pracht.d.ts` exists, `pracht dev` rewrites the
generated type files: snapshot them first and restore them after it exits:

```bash
tar -cf "${TMPDIR:-/tmp}/pracht-gen.tar" $(ls src/pracht.d.ts src/pracht-routes.ts src/pracht-capabilities.d.ts src/pracht-routes.d.ts 2>/dev/null)
# after the server exits:
rm -f src/pracht-routes.ts src/pracht-capabilities.d.ts && tar -xpf "${TMPDIR:-/tmp}/pracht-gen.tar"
```

Start `pracht dev --port <port>` in the background on a port `lsof -ti
tcp:<port>` shows free, wait until it answers, and stop it afterwards with
`lsof -ti tcp:<port> -sTCP:LISTEN | xargs kill` (Step 6 reuses it). No server:
probes are `unknown`. `<mcp>` is Step 1's `mcp.endpoint` under the base
(`/mcp`, `/app/mcp`); `<resource-path>` is `auth.resource`'s pathname.

```bash
curl -s -o /dev/null -D - -X POST localhost:<port><mcp> -H 'content-type: application/json' -d '{}'
# expect 401 + WWW-Authenticate: Bearer … resource_metadata; a 308 to `resource`
# (local origin is not `resource`, do not follow it) leaves the challenge unknown
curl -si localhost:<port>/.well-known/oauth-protected-resource<resource-path> | head -20
# expect 200 JSON naming `resource` and `authorization_servers`
```

Without `auth` the metadata path 404s and a served `<mcp>` answers with no
challenge (open: Step 3 rules).

## Step 5: The destructive gate

| Check | Severity |
| --- | --- |
| `expose.webmcp` on a destructive capability | The build already fails; report the failing build |
| Destructive `expose.mcp` without `agents.mcp.destructive` | `warn` (dead exposure, tool invisible) |
| `agents.mcp.destructive: true` with a destructive MCP tool: report as a deliberate widening, then check all three preconditions below; any missing blocks the whole endpoint | — |
| 1. A `setCapabilityApprovalStore()` call the running server executes (imported by a server entry, a capability module, or applied middleware; an unimported module registers nothing) | `error` |
| 2. A confirmation secret at runtime on every deployment target: `PRACHT_CONFIRMATION_SECRET` in the platform environment (`pracht verify` checks only this, never `.env`) or an executed `setCapabilityConfirmationSecret()`. Missing: HTTP answers `403 confirmation_unavailable`, a blocked MCP endpoint a JSON-RPC error | `error` |
| 3. `confirmation: { mode: "human" }` has an end-user principal: `setCapabilityApprovalPrincipalResolver()` or `agents.mcp.auth` (Web Bot Auth names the agent, not the user) | `error` |
| Approval store shared by all replicas with atomic conditional writes (`createSqlApprovalStore()` over D1/Postgres/Turso qualifies; `createMemoryApprovalStore()` on multiple replicas or a hand-rolled KV store does not) | `error` |
| `confirmation: { singleUse: true }` relied on as durable (it is per-instance memory) | `warn` |

Record as `info`: the stateless token replays within its TTL, the calling agent
can return it itself, and without Web Bot Auth, a principal resolver, or a
verified MCP OAuth subject both phases run as `"anonymous"`.

## Step 6: Identity, policy, and audit

| Check | Severity |
| --- | --- |
| `agentPolicy: "require"` while `webBotAuth` is unconfigured (401 for every caller) | `error` |
| Code or docs assuming `webBotAuth.policy: "require"` protects pages or API routes | `warn` |
| `webBotAuth.directories` origin the app does not intend to trust (empty list = no fetching, deliberate) | `warn` |
| Identity gates something and `webBotAuth.requireComponents` lacks `@method` and `@path` (a captured signature replays onto any endpoint) | `warn` |
| No sink: grep `setCapabilityAuditHook`, `addCapabilityAuditListener`, `onCapabilityAudit` | `warn` |
| Two `setCapabilityAuditHook()` calls (single slot: one is dead) | `warn`, point at `addCapabilityAuditListener(name, hook)` |
| Listener with a computed name, or module-scope listener without `import.meta.hot.dispose()` | `warn` |

Audit events cover dispatch only (no cross-origin 403, unknown capability, or
unknown MCP tool): never conclude "nothing tried" from an empty trail. For
traffic, call a known read capability with test input on the Step 4 server and read `/_pracht.json` →
`agentTraffic` (last 200; `recorded` > `events.length` means drops; Cloudflare
`workerd` 404s it).

## Step 7: Discovery surface

| Check | Severity |
| --- | --- |
| `llmsTxt` enabled: every listed path is an invitation. After `pracht build`, read the generated `llms.txt`; an auth-gated route not in `exclude` | `warn` |
| `llms.txt` lists HTTP-exposed capabilities with their effect (destructive marked `requires confirmation`): each listed one is intended | `info` |
| A collection `llmsTxtArtifacts()` (see `/add-content`) publishes a second index: compare both | `info` |
| Markdown variants: routes with `markdown: true` in the manifest, a `markdown` export (grep), or a `.md`/collection module (exports it implicitly). Variant reveals more than the HTML page | `error` |
| Each `.md` file the build wrote under `dist/client` (list them; off with `markdownFiles: false`) is meant for every visitor | `warn` if not |
| OpenAPI enabled (`/openapi.json`, `dist/client/openapi.json`): public unless the host protects it; internal hostnames or credentials in descriptions | `warn` |
| `/.well-known/http-message-signatures-directory` and the MCP endpoint path are intentional (the endpoint stays live with an empty capability graph) | `info` |

No build: report generated-file checks as `unknown`.

## Step 8: Did this change widen the surface?

The target is the PR's base branch if the user names one, else the remote
default branch; never the branch's own upstream:

```bash
git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null || echo origin/main
git rev-parse --verify --quiet <target-ref>   # no output: "cannot answer"
pracht plan --json --base <target-ref>
```

A non-zero `plan` exit means "cannot answer": quote the error.

| Field | Meaning |
| --- | --- |
| `baseResolved: null` with `baseStatus` `no-snapshot` / `not-a-repo` | No baseline: report "cannot answer" with the status; do not run `plan --write` |
| `staleSnapshot: true` | The committed snapshot lags the code; report the comparison as unreliable |
| `diff.accessUnrecorded: true` | The base snapshot predates access recording: report `api.middleware`, `notFound` middleware, middleware module paths, and `agents` trust changes as "cannot answer" and judge them from `git diff <target-ref> -- src` per Step 2. It does not set `widensAgentSurface` |
| `diff.widensAgentSurface` | Headline answer |
| `diff.capabilityChanges[]` with `severity: "warn"` | New exposure, destructive reclassification, downgraded effective `agentPolicy`, a per-tool MCP scope no longer required anywhere, loosened input schema |
| `diff.middlewareChanges[]` with `loosened: true` | The chain a route, the `notFound` page, API routes, a capability (`capability <name>`, direct calls) or its HTTP/MCP dispatch (`capability <name> via network`, `api.middleware` first) runs lost an entry, was reordered, gained one ahead of an existing entry, or runs another module under the same name; with `replaces`, an added entry point lacks middleware a removed one ran (possibly a rename) |
| `diff.mcpEndpointChange`, `mcpDestructiveChange`, `mcpAuthenticationChange`, `mcpAuthChanges` | Endpoint enabled, destructive switch, OAuth removed, required scope removed, new trusted issuer |
| `diff.configChanges[]` on a `!` line | `api.requireSameOrigin` off, `agents.webBotAuth.policy` relaxed from `require`, a new or changed Web Bot Auth key or directory, a `requireComponents` entry no longer implied, a new `agents.mcp.allowedOrigins` entry, `agents.confirmation.mode` no longer `human` |

Re-judge every changed guard per Step 2, and report every widening with
before/after. `plan` compares declared configuration per entry point: a review
aid, not a proof of access. Read the source diff for what it does not model:
edits inside a middleware module, precedence between overlapping routes
(`/:section/me` vs `/team/:id`), and production-only config such as an
`import.meta.env` branch.

## Step 9: The no-agent-surface case

When the app should have none:

- No `capabilities`/`agents` registered (pages: no `src/capabilities/`, no
  `agents` in `_app.config.ts`), so the build drops the runtime.
- Flag opaque manifest syntax (a spread, a regex literal): it keeps the runtime.
- `llmsTxt` off if the app should not advertise itself; no Markdown variants.

## Step 10: Report

| Surface | Item | Reach (reachable / unserved / blocked / unknown) | Guard | Severity |
| ------- | ---- | ----- | ----- | -------- |

Severities come from the Step 3–7 tables. `info` also records intentional,
guarded exposure and open deployment duties (rate limits, write idempotency).
List every `unknown` with the evidence that would settle it.

## Rules

1. Report only; propose diffs and let the owner apply them.
2. Never call a destructive capability, not even the prepare phase, outside a
   local throwaway environment.
3. The client-declared `webmcp` transport marker is not trust.
4. `pracht dev-mcp` (stdio, for coding agents) is not the deployed `/mcp`.
5. General request authorization belongs to `/audit-auth`.

$ARGUMENTS
