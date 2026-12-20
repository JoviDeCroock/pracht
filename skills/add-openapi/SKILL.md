---
name: add-openapi
version: 1.1.2
description: |
  Wire `@pracht/openapi`: generate an OpenAPI 3.1 document from API routes, add
  response contracts, serve a Scalar or Swagger UI, and gate completeness in CI.
  Use for "add OpenAPI", "generate an API spec", "add Swagger", "publish API
  docs".
allowed-tools:
  - Bash
  - Read
  - Write
  - Edit
  - Grep
  - Glob
  - AskUserQuestion
---

# Pracht Add OpenAPI

`@pracht/openapi` (<https://pracht.resynapse.dev/docs/openapi>) reads the
resolved API graph; `defineApi()` and runtime behavior do not change.

MCP: if `pracht dev-mcp` is registered, prefer its `inspect_*`, `doctor`, and `verify` tools to the CLI.

## Step 1: Inventory and decide

```bash
pracht inspect api --json   # path, methods, hasDefaultHandler per route (src/api/ on both routers)
grep -rn "@pracht/openapi\|openapi" vite.config.ts public src/api 2>/dev/null
```

Stop if the adapter is `staticAdapter()`: there are no API routes to call.
If `prachtOpenApi` is already registered, edit that call (Public) or remove it
(Private).

Note per route what will not document cleanly:

| Finding | Effect | Fix before enabling `failOnWarnings` |
| --- | --- | --- |
| `hasDefaultHandler: true` | Left out, `default_handler_omitted` warning | Split into named method exports, or accept the warning |
| Catch-all path (`*` in the inspected `path`) | One `{path}` param, `catch_all_path` warning (always, even when documented) | Leave `failOnWarnings` off, or keep catch-alls out of the API |
| Schema without `~standard.jsonSchema` (Zod 3, hand-rolled) | No request schema, `schema_conversion_unavailable` | Use a Standard JSON Schema library (Zod 4, Valibot, ArkType); response `body` may also be a raw JSON Schema object |
| Handler reads form or multipart posts | Request body still documented as `application/json` only | Say so in the operation `description` |

Then ask with `AskUserQuestion`:

| Question | Answer → branch |
| --- | --- |
| Who may read the document? | Anyone → **Public** (Step 2). Signed-in users only → **Private** (Step 3) |
| Reference UI? | No (default `ui: false`) / Scalar / Swagger |

Both branches: `pnpm add @pracht/openapi` (match the project's lockfile).

## Step 2: Public — register the plugin

Add it after `pracht()` in the existing `vite.config.ts` (diff, never
overwrite):

```ts
import { prachtOpenApi } from "@pracht/openapi/vite";

// plugins: [pracht(), prachtOpenApi({ ... })]
prachtOpenApi({
  info: { title: "Acme API", version: "1.0.0", description: "Public HTTP API for Acme." },
  // ui: "scalar" | "swagger" | { provider, path, title, scriptUrl, styleUrl } — only if asked
});
```

| Artifact | Default URL | Build output | Move with |
| --- | --- | --- | --- |
| Document | `/openapi.json` | `dist/client/openapi.json` | `documentPath` (must end in `.json`) |
| UI | `/docs` | `dist/client/docs/index.html` | `ui: { provider, path }` |

Both are live in `pracht dev` and static files after build. Check each URL
against `pracht inspect routes --json`, `pracht inspect api --json`, `public/`
(never overwrite a hand-written `public/openapi.json`), and content outputs,
and move the artifact on any hit.

## Step 3: Private — serve it from an authenticated API route

The plugin always emits public static files, so do not register it. Generate
the document per request behind the app's auth instead:

```ts
// src/api/openapi.ts
import { generateOpenApiDocument } from "@pracht/openapi";

// /add-auth's wrapper (`true`: 401 without `userId`); else the app's own check.
import { withSession } from "../server/session.ts";

// One entry per documented route, `file` and `path` as `pracht inspect api --json` prints them.
const routes = [{ file: "/src/api/items.ts", path: "/api/items" }];
const modules: Record<string, () => Promise<Record<string, unknown>>> = {
  "/src/api/items.ts": () => import("./items.ts"),
};

export const GET = withSession(async () => {
  const { document } = await generateOpenApiDocument({
    info: { title: "Acme API", version: "1.0.0" },
    routes,
    loadModule: (file) => modules[file](),
  });
  return Response.json(document, { headers: { "cache-control": "private, no-store" } });
}, true);
```

Under a Vite `base` such as `/app/`, also pass `document: { servers: [{ url:
"/app" }] }`. For a UI, return `createOpenApiUiHtml({ provider: "scalar",
documentUrl: withBase("/api/openapi") })` (`withBase` from `@pracht/core`)
from a second guarded route with `content-type: text/html; charset=utf-8`.
Keep `routes` in sync when API files change. Not covered here: documenting
capabilities (Public's `capabilities: true` only).

## Step 4: Attach response contracts

Paths, methods, path params, and request schemas come from `defineApi()`.
Statuses and payloads cannot be inferred, so wrap each public handler:

```ts
// src/api/items.ts
import { defineApi, json } from "@pracht/core";
import { defineOpenApi } from "@pracht/openapi";

// The route's existing Standard JSON Schema validators. None yet: stop and ask.
import { createItem, createItemSchema, itemSchema } from "../server/items.ts";

export const POST = defineOpenApi(
  defineApi({
    body: createItemSchema,
    handler: ({ body }) => json({ id: createItem(body) }, { status: 201 }),
  }),
  {
    operationId: "createItem",
    summary: "Create an item",
    tags: ["items"],
    responses: { 201: { description: "Item created", body: itemSchema } },
  },
);
```

The descriptor also takes `description`, `deprecated`, and `security`; a
response takes `description`, `body`, and `contentType` (default
`application/json`). Generation adds `400` (body schema) and `422` (any
schema) itself; a handler without a descriptor gets an undocumented `default`.

Public branch, capabilities with `expose.http`: set `capabilities: true` on
the plugin instead of hand-documenting them.

## Step 5: Shared document metadata

```ts
prachtOpenApi({
  info: { title: "Acme API", version: "1.0.0" },
  document: {
    servers: [{ url: "https://api.example.com", description: "Production" }],
    tags: [{ name: "items", description: "Item lifecycle" }],
    components: {
      securitySchemes: { bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" } },
    },
    security: [{ bearerAuth: [] }],
  },
});
```

Every scheme named in a `security` requirement must exist in
`components.securitySchemes`. `document.security` applies globally;
`security: []` in a descriptor marks one operation public. With Vite
`base: "/app/"` and no `document.servers`, generation adds
`servers: [{ url: "/app" }]`; explicit `servers` (even `[]`) wins.

## Step 6: CI gate

`failOnWarnings: true` turns every warning into a failed dev request and a
failed `pracht build`. Enable it only once the build output shows zero
warnings; catch-all routes and default-export handlers always warn (Step 1),
so with those present leave it off and run the Step 8 script in CI instead (it
exits 1 on an undocumented operation). To catch contract drift, commit a copy
as `openapi.snapshot.json` and run `diff -u openapi.snapshot.json
dist/client/openapi.json` after each build. Private: the plugin is gone, so run
both on Step 8's authenticated fetch instead.

## Step 7: UI assets and CSP

- Both UIs load pinned assets from jsDelivr. Under a no-third-party-CDN
  policy, copy the pinned bundle into `public/vendor/` and set `scriptUrl`
  (both) and `styleUrl` (Swagger).
- The page has a small inline script. A strict CSP must allow its hash plus
  the asset origin, or the UI must be an app-owned route using the app's nonce
  (Step 3 shape). See <https://pracht.resynapse.dev/docs/recipes/csp> and
  `/audit-headers`.

## Step 8: Verify

```bash
pracht build    # look for "OpenAPI → dist/client/..." and any warning lines
node -e '
const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
let bad = 0;
for (const [p, ops] of Object.entries(d.paths ?? {}))
  for (const [m, op] of Object.entries(ops))
    if (op.responses?.default?.description === "Response contract is not documented.") {
      console.log("undocumented", m.toUpperCase(), p); bad++;
    }
console.log(Object.keys(d.paths ?? {}).length, "paths;", bad, "undocumented");
process.exitCode = bad || !Object.keys(d.paths ?? {}).length ? 1 : 0;' dist/client/openapi.json
pracht verify --json
```

Expect every intended operation present and `0 undocumented`. Against
`pracht dev` (prefix URLs with the Vite `base`):

- Public UI: `curl -s localhost:3000/docs | grep -c <document URL>` is non-zero.
- Private: `curl -i localhost:3000/api/openapi` without a session returns
  `401`. Log in with `curl -c jar` against the app's login endpoint, save
  `curl -sf -b jar localhost:3000/api/openapi > /tmp/openapi.json`, and run the
  script on that file. A removed plugin's old document URL now returns 404.

## Rules

1. Public-branch files are readable by anyone; keep secrets, internal
   hostnames, and credentials out of descriptions and examples, and never put
   an OAuth client secret in UI config.
2. "Try it out" sends real requests: mutation endpoints keep their auth, CSRF,
   rate-limit, and confirmation policies.

$ARGUMENTS
