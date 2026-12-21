---
name: add-observability
version: 1.2.5
description: |
  Wire Sentry or OpenTelemetry into pracht loaders, middleware, and API routes,
  report Web Vitals, and record every capability call with an audit sink.
  Use for "add observability", "wire Sentry", "set up tracing", "add
  OpenTelemetry", "monitor Web Vitals", "track errors", "log capability calls".
allowed-tools:
  - Bash
  - Read
  - Write
  - Edit
  - Grep
  - Glob
  - AskUserQuestion
---

# Pracht Add Observability

pracht already prints one line plus stack to the server console for every
unexpected throw. If the user only wants
"errors in my logs", say they already have it; this skill adds delivery to a
backend. Not covered: a streamed render that fails after its first flush
(it never reaches middleware; console only).

MCP: if `pracht dev-mcp` is registered, prefer its `inspect_*`, `generate_*`, `doctor`, and `verify` tools to the CLI.

## Step 1: Detect

| Check | How | Decides |
| --- | --- | --- |
| Adapter | adapter call in `vite.config.ts` | SDK row in Step 3 |
| Router | `pracht inspect routes --json` → `mode` (`manifest` or `pages`) | Step 4 wiring |
| Package manager | lockfile | install command (examples use `pnpm`) |
| Already wired | `grep -rn "@sentry/\|@opentelemetry/\|useWebVitals\|addCapabilityAuditListener" src package.json $(ls *.mjs 2>/dev/null)` | Edit existing files; never add a second init or sink |
| Capabilities | `pracht inspect agents --json` → `agents.capabilities` | Skip Step 7 when empty |

Static adapter: only Step 6 applies, posting to an external
collector URL.

## Step 2: Pick the stack

`AskUserQuestion`: **Sentry**, **OpenTelemetry** (any OTLP backend), or
**Custom** (no SaaS: the logging middleware from
https://pracht.resynapse.dev/docs/recipes/logging plus the Step 6 beacon).

## Step 3: Initialize the SDK where the runtime starts

| Adapter | Sentry | OpenTelemetry |
| --- | --- | --- |
| Node | `@sentry/node`, preload `instrument.mjs` | `@opentelemetry/sdk-node`, preload `otel.mjs` |
| Cloudflare | `@sentry/cloudflare` in a `workerEntry` | Not covered: offer Custom |
| Netlify (Node functions) | `@sentry/node`, init inside middleware, flush with `waitUntil` | Not covered: offer Custom |
| Vercel (SSR/API run in an Edge Function) | Not covered: offer Custom | Not covered: offer Custom |

**Node + Sentry.** Init runs before the server loads, in a preload outside
`src/`:

```js
// instrument.mjs
import * as Sentry from "@sentry/node";

Sentry.init({
  dsn: process.env.SENTRY_DSN,
  environment: process.env.NODE_ENV,
  tracesSampleRate: Number(process.env.SENTRY_TRACES_SAMPLE_RATE ?? 0.1),
  sendDefaultPii: false,
  debug: process.env.SENTRY_DEBUG === "1",
  beforeSend: scrub,
  beforeBreadcrumb: (crumb) => (crumb.data ? { ...crumb, data: scrubRecord(crumb.data) } : crumb),
});

const SECRET = /^(authorization|cookie|set-cookie|x-api-key|proxy-authorization)$/i;
function scrubRecord(record) {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !SECRET.test(key)));
}
function scrub(event) {
  if (event.request?.headers) event.request.headers = scrubRecord(event.request.headers);
  if (event.request) delete event.request.cookies;
  return event;
}
```

Add the flag to the existing `start` script, keeping its entry:
`"start": "node --import ./instrument.mjs dist/server/server.js"`. A
`Dockerfile` needs the same: copy `instrument.mjs` into the runtime stage and
add `"--import", "./instrument.mjs"` to its `CMD`.
`pracht dev` skips the preload; the DSN comes from the host environment.

**Node + OpenTelemetry.** Install `@opentelemetry/api @opentelemetry/sdk-node
@opentelemetry/exporter-trace-otlp-http`, then:

```js
// otel.mjs
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { NodeSDK } from "@opentelemetry/sdk-node";

// Endpoint and auth headers come from OTEL_EXPORTER_OTLP_ENDPOINT / _HEADERS.
new NodeSDK({
  serviceName: process.env.OTEL_SERVICE_NAME ?? "pracht-app",
  traceExporter: new OTLPTraceExporter(),
}).start();
```

`start` and the `Dockerfile` get `--import ./otel.mjs` the same way; `OTEL_*`
variables come from the host environment.

**Cloudflare + Sentry.** `@sentry/cloudflare` must own the Worker's fetch
handler, which pracht exposes through `workerEntry`:

```ts
// src/worker.ts
import { createPrachtHandler } from "@pracht/adapter-cloudflare/worker";
import * as Sentry from "@sentry/cloudflare";
import "./server/audit.ts"; // only if Step 7 applies
import { beforeBreadcrumb, scrub } from "./server/scrub.ts";

const pracht = createPrachtHandler();

export default Sentry.withSentry(
  (env: Env) => ({ dsn: env.SENTRY_DSN, tracesSampleRate: 0.1, sendDefaultPii: false, beforeSend: scrub, beforeBreadcrumb }),
  { fetch: (request, env, ctx) => pracht.fetch(request, env, ctx) } satisfies ExportedHandler<Env>,
);
```

- `vite.config.ts`: `cloudflareAdapter({ workerEntry: "/src/worker.ts" })`.
  `workerEntry` cannot be combined with `createContextFrom`,
  `workerExportsFrom`, or `workerHandlersFrom`: move an existing
  `createContext` into `createPrachtHandler({ createContext })` and existing
  exports/handlers into this module. If a `workerEntry` already exists, wrap its
  default export instead of creating a second one.
- `wrangler.jsonc`: add `"nodejs_als"` (or `"nodejs_compat"`) to
  `compatibility_flags`; put `SENTRY_DSN` in `.dev.vars` if it exists, else `.env` (creating
  `.dev.vars` hides `.env`, including `/add-auth`'s secret), and
  `wrangler secret put SENTRY_DSN` for deploys.

**Netlify + Sentry.** Initialize lazily from the middleware (Step 4):

```ts
// src/server/sentry.ts
import { serverEnv } from "@pracht/core/env/server";
import * as Sentry from "@sentry/node";
import { beforeBreadcrumb, scrub } from "./scrub.ts";

let initialized = false;
export function initSentry() {
  if (initialized) return;
  initialized = true;
  Sentry.init({ dsn: serverEnv.SENTRY_DSN, tracesSampleRate: 0.1, sendDefaultPii: false, beforeSend: scrub, beforeBreadcrumb });
}
```

Cloudflare and Netlify: port the Node scrub helpers and breadcrumb arrow to
`src/server/scrub.ts` (typed with the SDK's `ErrorEvent`, `Breadcrumb`) as
`scrub` and `beforeBreadcrumb`, which both inits import.

## Step 4: Error-capturing middleware

Thrown redirects (`Response`) and `PrachtHttpError` below 500 (`notFound()`)
are outcomes, not errors.

```ts
// src/middleware/observability.ts
import { PrachtHttpError, type MiddlewareFn } from "@pracht/core";
import * as Sentry from "@sentry/node"; // "@sentry/cloudflare" on Cloudflare

const isFailure = (error: unknown) =>
  !(error instanceof Response) && !(error instanceof PrachtHttpError && error.status < 500);

export const middleware: MiddlewareFn = async ({ request, route }, next) =>
  // Netlify: call initSentry() first and add
  //   finally { waitUntil(Sentry.flush(2000)); }  (destructure waitUntil)
  Sentry.startSpan({ name: `${request.method} ${route.path}`, op: "http.server" }, async (span) => {
    try {
      const response = await next();
      span.setAttribute("http.response.status_code", response.status);
      return response;
    } catch (error) {
      if (isFailure(error)) Sentry.captureException(error);
      throw error;
    }
  });
```

OpenTelemetry: same file, same `isFailure`, with this export:

```ts
import { SpanStatusCode, trace } from "@opentelemetry/api";

export const middleware: MiddlewareFn = ({ request, route }, next) =>
  trace.getTracer("pracht").startActiveSpan(`${request.method} ${route.path}`, async (span) => {
    try {
      const response = await next();
      span.setAttribute("http.response.status_code", response.status);
      if (response.status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
      return response;
    } catch (error) {
      if (isFailure(error)) {
        span.recordException(error as Error);
        span.setStatus({ code: SpanStatusCode.ERROR });
      }
      throw error;
    } finally {
      span.end();
    }
  });
```

Register it first in every chain it should cover:

| Router | Pages | API routes |
| --- | --- | --- |
| Manifest (`src/routes.ts`) | `middleware: { observability: "./middleware/observability.ts" }` registry, then `"observability"` first in the outermost `group({ middleware: [...] })` | `"observability"` first in `api.middleware` |
| Pages (`src/pages/`) | Put the body in `src/pages/_middleware.ts` (merge into an existing one: observability outermost) | `_middleware` skips `src/api/`: export a `withObservability<H extends ApiRouteHandler>(handler: H): H` returning `Object.assign(async (args) => …, handler) as H` with the same `try`/`catch` around `handler(args)`, so validated handlers keep their types, schemas, and OpenAPI metadata; `export const POST = withObservability(async (args) => …)` |

Order comes only from `middleware: [...]` arrays, never the registry.

## Step 5: Loader spans

Wrap loaders that call a database or upstream API, not every loader (Custom:
skip this step):

```ts
import type { LoaderArgs } from "@pracht/core";
import * as Sentry from "@sentry/node"; // "@sentry/cloudflare" on Cloudflare

export async function loader({ params }: LoaderArgs) {
  return Sentry.startSpan({ name: "loader dashboard", op: "function" }, async () => {
    return { project: await getProject(params.id) };
  });
}
```

OpenTelemetry: `startActiveSpan` with `span.end()` in `finally`.

## Step 6: Web Vitals

Put the reporter in the islands directory (it runs on `full` and `islands`
routes; `hydration: "none"` reports nothing) and render it once per shell.

```tsx
// src/islands/Vitals.tsx
import { useWebVitals, withBase } from "@pracht/core";

export default function Vitals() {
  useWebVitals((metric) => {
    navigator.sendBeacon(
      withBase("/api/telemetry/vitals"), // static adapter: your collector's absolute URL
      JSON.stringify({ name: metric.name, value: metric.value, rating: metric.rating, id: metric.id, path: location.pathname }),
    );
  });
  return null;
}
```

Apps already shipping `@sentry/browser` use its vitals instead.

```ts
// src/api/telemetry/vitals.ts
import type { ApiRouteArgs } from "@pracht/core";

export async function POST({ request }: ApiRouteArgs) {
  const body = await request.text();
  if (body.length > 2048) return new Response(null, { status: 413 });
  console.log("web-vital", body); // your sink; hand async work to waitUntil()
  return new Response(null, { status: 204 });
}
```

## Step 7: Agent traffic (capability apps only)

Every dispatch already emits a `CapabilityAuditEvent`; register one sink:

```ts
// src/server/audit.ts
import { addCapabilityAuditListener } from "@pracht/core/server";

const stopAuditLog = addCapabilityAuditListener("audit-log", (event) => {
  console.log(
    JSON.stringify({
      msg: "capability",
      capability: event.capability,
      effect: event.effect,
      transport: event.transport, // "http" | "webmcp" | "mcp" | "server"
      via: event.via, // outer transport of a nested invokeCapability()
      outcome: event.outcome, // "ok" or the envelope error code
      status: event.status,
      durationMs: Math.round(event.durationMs),
      agent: event.agent?.agentDomain ?? event.agent?.keyId ?? null,
      account: event.tokenAuth, // { subject, clientId } for OAuth MCP calls, else null
    }),
  );
});

if (import.meta.hot) import.meta.hot.dispose(stopAuditLog);
```

OpenTelemetry sink: copy it from https://pracht.resynapse.dev/docs/agent-audit.

Import `./audit.ts` from an eagerly loaded module: `src/worker.ts` on
Cloudflare with `workerEntry`, else the adapter's `createContextFrom` module.
With none, create `src/server/context.ts` holding the import and a
`createContext` returning the adapter's default context (Node `() => ({})`,
Cloudflare `({ env, executionContext }: CloudflareContextArgs) => ({ env,
executionContext })`, Netlify `({ context }: NetlifyContextArgs) => context`,
Vercel the same with `VercelContextArgs`; types from the adapter package), and set `createContextFrom:
"/src/server/context.ts"` on the adapter.

Keep the literal sink name and the `dispose` line so HMR replaces the sink.

## Step 8: Verify

Before building, add a temporary `src/api/debug-error.ts` exporting `GET() { throw new Error("observability check"); }` (pages router:
wrapped in `withObservability`). Serve: Node `pnpm build && SENTRY_DSN=…
SENTRY_DEBUG=1 pnpm start` (OTel: the `OTEL_*` variables plus
`OTEL_LOG_LEVEL=debug`), otherwise `pnpm dev`; its URL replaces
`localhost:3000`.

1. Errors and redaction: `curl -i -H 'Authorization: Bearer test-secret'
   localhost:3000/api/debug-error` returns 500 and the server log shows the
   SDK sending the event (non-Node Sentry: `debug: true` in the init until
   done; Custom: the structured error line). Ask the user to confirm it reached
   the backend without `Authorization` or cookies.
2. No false positives: a route that throws `notFound()` sends no event.
3. Vitals: `curl -s -o /dev/null -w '%{http_code}' -X POST
   localhost:3000/api/telemetry/vitals -d '{"name":"LCP","value":1}'` prints
   `204`; then open a page in a browser, switch tabs, and see a `web-vital`
   line in the server log. Static adapter: this browser half is the only
   check, served by `pracht preview`, observed at the collector.
4. Audit sink: call a `read` capability with test input (`curl -X POST` its
   non-null `httpPath` from `pracht inspect capabilities --json`, else a page
   whose loader invokes one) and confirm one log line.
5. Stop the server, delete `debug-error.ts`, rebuild if built, and run
   `pracht typegen` if `src/pracht.d.ts` exists. If `.pracht/app-graph.json`
   exists, review `pracht plan` (expect only the observability middleware and
   the vitals route), then `pracht plan --write`.
6. Run the project's `typecheck` script if present, then `pracht verify --json`
   and confirm no failures.

## Rules

1. Inside `src/`, read secrets through `serverEnv` inside functions, never at
   module scope; preload files outside `src/` use `process.env`.
2. Never send cookies, auth headers, loader return values, or capability
   input to a third party.

$ARGUMENTS
