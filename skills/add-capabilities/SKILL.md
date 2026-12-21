---
name: add-capabilities
version: 1.4.6
description: |
  Expose an app operation as a typed pracht capability served over HTTP, WebMCP,
  and remote MCP, with `agents` trust config, typed clients, and `pracht eval`
  scenarios.
  Use for "add a capability", "expose this to agents", "add an MCP tool", "add
  WebMCP", "serve remote MCP", "make my app agent-callable".
allowed-tools:
  - Bash
  - Read
  - Write
  - Edit
  - Grep
  - Glob
  - AskUserQuestion
---

# Pracht Add Capabilities

A capability is a protocol-neutral operation. Every projection runs the same
pipeline:

```text
input validation → named middleware chain → run() → output validation
```

Registration is opt-in and private by default; loaders and API routes are never
inferred as capabilities, and an app with none ships no dispatch surface.

Not a pracht app? Use `createCapabilityHost()`; see
<https://pracht.resynapse.dev/docs/standalone-capabilities>.

MCP: if `pracht dev-mcp` is registered, prefer its `inspect_*`, `generate_*`, `doctor`, and `verify` tools to the CLI.

## Step 1: Decide the contract before writing code

Settle these with `AskUserQuestion` when the request is vague:

- **Name** — dot-separated segments (`notes.search`); this is the agent-visible
  identity and the MCP tool name (dots become underscores).
- **Effect** — `read`, `write`, or `destructive`. This drives confirmation
  gating, client revalidation, and MCP annotations. Classify honestly.
- **Exposure** — private (omit `expose`), `http`, `webmcp` (requires `http`),
  `mcp` (`mcp: { scopes }` serves the tool only to OAuth tokens with those
  scopes, so it needs `agents.mcp.auth`; on an open endpoint it is not served).
  On the `static` adapter (adapter import in `vite.config.ts`) only private
  capabilities build: the build rejects any `expose` and `agents.mcp`, so offer
  `invokeCapability()` from build-time loaders or a serverful adapter.
- **Router** — `pracht inspect routes --json` → `"mode"`. Manifest apps register
  in `defineApp({ capabilities })`; pages apps auto-discover
  `src/capabilities/`, where the module's `name: "notes.search"` (or its file
  stem) must map back to the file with dots as hyphens (`notes-search.ts`).
- **Authorization** — which named middleware runs (it must be registered:
  manifest `defineApp({ middleware })`; pages only has `"pages"`, the root
  `_middleware.ts`), and whether the endpoint requires a verified agent
  (`agentPolicy: "require"`).

Exposure matrix (enforced by the runtime, `defineCapability()`, and `verify`):

| Effect | `http` | `webmcp` | `mcp` |
| ------ | ------ | -------- | ----- |
| `read` / `write` | yes | yes (needs `http`) | yes (needs `agents.mcp`) |
| `destructive` | yes — always confirmation-gated | rejected | yes — needs `agents.mcp.destructive` **and** a registered approval store |

## Step 2: Install and scaffold

`create-pracht` does not add the package. Use the project's package manager
(lockfile):

```bash
pnpm add @pracht/capabilities
pracht generate capability --name notes.search --effect read --expose http,webmcp \
  --description "Find notes whose title or body matches the query."
```

Pass `--expose` only with Step 1's transports; omit it for a private
capability. The generator writes `src/capabilities/notes-search.ts` and, in a manifest
app, adds the `capabilities` entry to `src/routes.ts` (pages apps: it writes the
`name` field instead). Check `src/routes.ts` for an existing `"notes.search"`
key first. `--description` is required with `--expose` (CLI and
`generate_capability`).

If dispatch answers `500 internal_error` or `pracht inspect capabilities`
cannot load the module, install `@pracht/capabilities` first, then read the
module's own import or initialization error.

## Step 3: Write the capability

Edit the generated file; keep its `name` field in pages apps.

```ts
// src/capabilities/notes-search.ts
import { defineCapability, type CapabilityRunArgs } from "@pracht/capabilities";
import type { PrachtRequestContext } from "@pracht/core";
import { searchNotes } from "../server/notes.ts"; // the app's existing helper — never invent it

interface SearchInput {
  query: string;
  limit: number;
}

export default defineCapability({
  title: "Search notes",
  description: "Find notes whose title or body matches the query.",
  input: {
    type: "object",
    properties: {
      query: { type: "string", minLength: 1 },
      limit: { type: "integer", minimum: 1, maximum: 20, default: 10 },
    },
    required: ["query"],
    additionalProperties: false,
  },
  output: {
    type: "object",
    properties: { notes: { type: "array", items: { type: "object" } } },
    required: ["notes"],
  },
  effect: "read",
  // middleware: ["auth"],         // registered middleware names only
  expose: { http: true, webmcp: true },
  // expose: { http: true, webmcp: { untrustedContent: true } } when results
  // carry user-generated content.
  // agentPolicy: "require",       // verified Web Bot Auth agents only —
  //                               // never combine with webmcp: page-tool
  //                               // calls are unsigned and would always 401
  async run({ input, context, request, signal }: CapabilityRunArgs<SearchInput, PrachtRequestContext>) {
    return { notes: searchNotes(input.query, input.limit) };
  },
});
```

Schema rules that bite:

- Only a **subset** of JSON Schema is accepted: `type`, `properties`,
  `required`, `additionalProperties`, `items` (single schema), `enum`, `const`,
  `minimum`, `maximum`, `minLength`, `maxLength`, `default`, plus `title` and
  `description`. `oneOf`, `anyOf`, `allOf`, `$ref`, `pattern`, `format`, and
  tuple `items` throw at definition time.
- Inputs and outputs are JSON data only. `File`, `Blob`, `Date`, `Map`,
  `undefined`, and cycles are rejected — keep uploads in API routes.
- `expose` and `effect` must be **inline literals**. `input` and `output` may be
  Standard Schema + Standard JSON Schema validators such as Zod 4; pracht
  derives the supported JSON subset server-side and runs the validator. Async
  validation, defaults, and transforms work without adding it to WebMCP.
- MCP exposure additionally requires both schemas rooted at `type: "object"`.
- Annotate `run()` with `CapabilityRunArgs<Input, PrachtRequestContext>` so
  TypeScript infers the output and `context` carries the registered type
  (`getDb(args)`, `context.tokenAuth`); `defineCapability<Input>` alone leaves
  the output `unknown`.

## Step 4: Activate it, and configure `agents` only if needed

The generator already registered the capability. Merge into the existing
`defineApp({...})`, keeping its shells, routes, and `notFound`; uncomment only
the `agents` keys Step 1 chose:

```ts
// src/routes.ts — fragments to merge
capabilities: { "notes.search": "./capabilities/notes-search.ts" }, // generated
// agents: {
//   webBotAuth: { policy: "observe", directories: ["https://signature-agent.cloudflare.com"] }, // verified agent identity
//   confirmation: { ttlSeconds: 120 },                                    // destructive prepare/commit
//   mcp: { serverInfo: { name: "notes", version: "1.0.0" } },             // remote MCP; needed by expose.mcp
// },

// On the existing route where an in-page agent should see the tool
// (expose.webmcp makes it eligible; this activates it):
route("/notes", "./routes/notes.tsx", { capabilities: ["notes.search"] }),
```

Pages apps have no manifest: the same `capabilities` come from
`src/capabilities/` and the same `agents` object is `export const agents` in
`src/pages/_app.config.ts`. Activate WebMCP tools on each page that needs them:

```ts
// src/pages/notes.tsx
export const CAPABILITIES = ["notes.search"];
```

`CAPABILITIES` must be an inline array of non-empty registered names and cannot
appear on `_app` or `404`. In a manifest, group capability lists are additive.

Unknown names, capabilities without `expose.webmcp`, and activation on
`hydration: "none"` routes are rejected. Initial hydration registers the matched
route's set; every committed client navigation replaces it, so never assume a
tool exposed on one page persists globally.

In dev, the tab's `pracht_page_tools` WebMCP tool lists the tools active on
the route and why a declared capability is not one.

Each `agents` sub-option is independent — add only what the app uses. Web Bot
Auth `policy: "require"` gates capability HTTP endpoints (not pages or API
routes) with `401 agent_required`; `agentPolicy: "require"` on a capability
fails closed even when `webBotAuth` is unconfigured.

### Authenticating the MCP endpoint (`agents.mcp.auth`)

`agents: { mcp: {} }` alone serves an **open** endpoint: anyone who can reach it
calls every unscoped `expose.mcp` tool, gated only by `api.middleware`, the
capability's named middleware (both see the forwarded `Authorization` header),
and Web Bot Auth policy. Use it for public
read surfaces. With `auth`, `/mcp` becomes an OAuth 2.0 protected resource
(RFC 9728 metadata at `/.well-known/oauth-protected-resource`, a
`WWW-Authenticate` challenge, your `verify` module), which real MCP hosts need
to connect.

```ts
mcp: {
  serverInfo: { name: "notes", version: "1.0.0" },
  auth: {
    resource: "https://app.example.com/mcp",       // absolute; token audience
    authorizationServers: ["https://auth.example.com"],
    scopesSupported: ["notes.read", "notes.write"],
    requiredScopes: ["notes.read"],                // optional per-request gate
    verify: () => import("./server/mcp-token.ts"), // server-only module
  },
},
```

Rules to hold the user to:

- **`verify` is a module reference, never an inline function.** Default-export
  the verifier from a file under `src/server/` — only `src/server/`,
  `src/middleware/`, and `src/capabilities/` are loadable.
- **pracht is not an authorization server.** Never implement token issuance,
  refresh, or client registration; write `verify` with the identity provider's
  library (`jose` works on Workers and Vercel Edge) and **bind `audience` to
  `resource`**, or a token minted for another service on the issuer passes.
- **Authorize on `context.tokenAuth`** (`{ subject, scopes?, clientId?,
  claims? }`) in named middleware or `run()`; the framework only authenticates.
- `resource` is the endpoint's **real deployed URL**: absolute, no
  query/fragment, including the app base (`https://app.example.com/app/mcp`),
  HTTPS outside loopback.
- Removing `auth` or a required scope, or trusting another authorization
  server, is a guard weakening; say so to the user.

See <https://pracht.resynapse.dev/docs/mcp-tools#oauth-letting-a-real-host-connect> for the metadata document and the `verify` recipe.

## Step 5: Destructive capabilities

`destructive` (delete, publish, pay, send, change access) may be exposed over
`http` and `mcp`, never `webmcp`, and every HTTP and MCP dispatch is gated.
`invokeCapability()` from server code is trusted composition and is **not**
gated (except under an MCP tool), so the loader or API route calling it must
authorize the user itself.

1. Set `PRACHT_CONFIRMATION_SECRET` in the server environment (or call
   `setCapabilityConfirmationSecret()` from `@pracht/core/server`). Without it,
   calls fail closed with `403 confirmation_unavailable`. `.env` covers only
   `pracht dev`: run `PRACHT_CONFIRMATION_SECRET=… pracht verify --json`, even
   when the app registers the secret programmatically.
2. A call without a token answers `409 confirmation_required` with a token
   bound to principal + capability + canonical input + expiry.
3. The commit repeats the call with byte-identical input plus the confirmation
   header.

Tell the user the limits (<https://pracht.resynapse.dev/docs/agent-trust>):
HMAC tokens replay within the TTL, the calling agent can confirm itself, and
without Web Bot Auth, an `agents.mcp.auth` token (MCP only), or
`setCapabilityApprovalPrincipalResolver()` both phases run as `"anonymous"`.
Register a `CapabilityApprovalStore` for exactly-once commits, and
`confirmation: { mode: "human" }` for a real human decision. Human mode needs
an end-user identity (a principal resolver, or `agents.mcp.auth` on remote MCP;
a Web Bot Auth key never counts) or the build fails, and a store or destructive
calls are refused.

`createSqlApprovalStore({ execute })` from `@pracht/core/server` is the
first-party durable store — one implementation for Postgres, Cloudflare D1, and
SQLite/Turso. Pass a parameterized-query function and run the migration from
the Agent Trust page; use `dialect: "postgres"` for `$1` placeholders.
`createMemoryApprovalStore()` is for tests only. A non-SQL backend needs atomic
conditional writes (Durable Objects, Redis — not Cloudflare KV).

### Destructive over remote MCP

Off by default. To serve one:

1. `agents: { mcp: { destructive: true } }` in `defineApp()`.
2. Register an approval store from a server entry or a capability module, so it
   exists before the graph is served. The endpoint refuses to serve at all when
   the store, `PRACHT_CONFIRMATION_SECRET`, or (in human mode) any resolvable
   principal is missing; `pracht verify` warns when it cannot find the
   registration in the configured source directories.
3. Prepare answers
   `isError: true` with the token in `_meta["io.pracht/error"]`, and the commit
   repeats `tools/call` with identical `arguments` plus
   `_meta["io.pracht/confirmation"]`.

Nested `invokeCapability()` under an MCP tool still refuses destructive callees
unless the served tool is itself a destructive capability that already cleared
prepare/commit.

## Step 6: Call it

```ts
// Server: loaders, API routes, middleware — works for private capabilities too.
import { invokeCapability } from "@pracht/core/server";
const result = await invokeCapability("notes.search", { query: "roadmap" }, { request, context, signal });
```

```ts
// Browser: generated, typed, http-exposed names only.
import { capabilities, useCapability } from "virtual:pracht/capabilities";
const result = await capabilities.notes.search({ query: "roadmap" });
```

Unresolvable in TS? Add `"@pracht/vite-plugin/virtual"` to tsconfig `types`.

```tsx
// One contract for the human form and the agent tool.
<Form capability="notes.create" onCapabilityResult={(result) => { /* … */ }}>
  <input name="title" />
  <button type="submit">Create</button>
</Form>
```

- Prefer a loader + `invokeCapability()` for data a page needs on load;
  `useCapability()` dispatches on interaction, never during render.
- After a successful non-`read` call the route's data revalidates
  automatically (`revalidate: false` opts out).
- `capabilityFormFeedback(error)` (from `@pracht/capabilities`) groups field
  errors. For no-JS retries use
  `form: { retain: ["title"], redirectTo: "/notes", onInvalid }`; retain no
  secrets or private data. See
  <https://pracht.resynapse.dev/docs/recipes/forms#capability-form-feedback>.
- Capability modules are server-only: importing one from client code is a build
  error.

## Step 7: Types, inspection, and proof

```bash
pracht typegen                 # emits src/pracht-capabilities.d.ts
pnpm typecheck
pracht inspect capabilities --json
pracht verify --json           # contract, exposure, and projection checks
```

The compiler then rejects unknown names, bad input, browser calls to private
capabilities, and destructive calls without `prepare`/`confirm`. If
`.pracht/app-graph.json` exists, `verify` reports it stale: review `pracht plan`
with the user, then `pracht plan --write` and rerun `verify`.

Write one scenario per enabled transport — passing over HTTP does not prove an
MCP host or the page can reach it. `evals/notes.eval.json`:

```json
{
  "name": "notes search",
  "steps": [
    { "capability": "notes.search", "input": { "query": "roadmap" }, "expect": { "ok": true, "status": 200 } },
    { "capability": "notes.search", "input": { "query": "" }, "expect": { "ok": false, "status": 400, "errorCode": "invalid_input" } }
  ]
}
```

| Transport | Scenario additions |
| --- | --- |
| HTTP (default) | none; custom `expose.http.path` → add `"path"` beside `"capability"` |
| Remote MCP | `"transport": "mcp"`; `"mcpPath"` if not `/mcp`; `"mcpHeaders": { "authorization": "Bearer …" }` under `agents.mcp.auth`. With `auth`, every other URL `308`s to `resource`: run against the origin `resource` names (`--url`, a non-production deploy, test tokens) |
| WebMCP | `"transport": "webmcp"`, `"webmcpRoute": "/notes"`; `pnpm add -D playwright-core` and local Chrome 150+ (`--browser <path>`); WebMCP reports only `200` or `500`, so failure steps expect `"status": 500` |
| Destructive (HTTP, MCP) | step 1 expects `409`/`confirmation_required`; step 2 repeats the input with `"confirm": "$steps[0].error.confirmationToken"`; human mode: step 2 expects `409`/`confirmation_pending` until approved |
| `agentPolicy: "require"` | scenario-level `signAs: { agent, privateKeyJwk }` |

Run only the new files against a build (with no file argument `pracht eval`
runs every scenario in `evals/`). `--url` is an origin: under a base, put it
in `"path"`, `"mcpPath"`, and `"webmcpRoute"`.

| Adapter | Command |
| --- | --- |
| Node, Cloudflare | `PORT=4399 pracht eval <files> --start "pracht preview" --url http://localhost:4399` (a free port, so a running dev server cannot answer instead) |
| Netlify | `pracht eval <files> --start "pracht build && netlify dev" --url http://localhost:8888` |
| Vercel | `pracht eval <files> --start "pracht build && vercel dev --listen 4399" --url http://localhost:4399` (a local dev runtime), or `--url <preview deployment>` |

For private capabilities and unit tests, use `createCapabilityTestHost()` from
`@pracht/core`: same pipeline, no server.

WebMCP names must fit `[a-zA-Z0-9_.-]{1,128}`; Chrome advises 30 chars/name,
500/tool description, 1.5K/result. `pracht verify` checks static limits; bound
outputs yourself. Run `/audit-agent-surface` to review the whole surface.

## Rules

1. Never reclassify a destructive operation as `write` to escape the
   confirmation gate.
2. Never widen a schema (drop `required`, open `additionalProperties`, raise a
   `maximum`) without telling the user; `pracht plan` reports it as a widening.
3. Put authentication, authorization, and rate limiting in named middleware;
   the framework ships none. Bound outputs with a `limit` input and a `maximum`.
4. Make `write` inputs safely repeatable: agents retry, and only `destructive`
   calls are token-gated.
5. Never register an app-wide approval endpoint or UI without your own
   authorization.

$ARGUMENTS
