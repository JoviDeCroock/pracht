---
name: audit-auth
version: 1.6.1
description: |
  Find pracht routes and API mutations that look protected but are not: missing
  or non-gating auth middleware and client-only checks.
  Use for "audit auth", "check route protection", "find unauthenticated routes",
  "review middleware coverage".
allowed-tools:
  - Bash
  - Read
  - Grep
  - Glob
---

# Pracht Audit Auth

What the framework guarantees: every middleware returns a `Response` (the
runtime throws otherwise) — `return next()` to continue, or a short-circuit
`Response` to stop. `redirect()` from `@pracht/core` rejects unsafe schemes and
CRLF. Which routes get an auth gate is app wiring; this skill audits it.

Prerequisites: a vite config that registers the pracht plugin. Run `pracht`
through the project's package manager (`npx pracht …`, `pnpm exec pracht …`).

## Step 1: Inventory

```bash
pracht inspect routes --json
pracht inspect api --json
pracht inspect capabilities --json
pracht verify --json
```

MCP: if `pracht dev-mcp` is registered, prefer its `inspect_*`, `doctor`, and `verify` tools to the CLI.

Read `mode` (`manifest` or `pages`) from any inspect payload. Collect `routes`,
`notFound`, API rows (`path`, `file`, `methods`, `hasDefaultHandler` — a
default export serves every method not named), and capability
rows (`name`, `source`, `transports`, `httpPath`, `middleware`). `verify`
reports every `requireMiddleware` constraint violation as an error.

## Step 2: Resolve and classify middleware

`inspect` reports middleware names, not files:

| Mode | Name → file |
| ---- | ----------- |
| `manifest` | the `defineApp({ middleware: { auth: () => import("./middleware/auth.ts") } })` map in the app manifest (`src/routes.ts` unless `pracht({ appFile })` says otherwise) |
| `pages` | `"pages"` is `<pagesDir>/_middleware.{ts,tsx,js,jsx}`. It wraps every page route and never API routes. Follow imports into `_`-prefixed helpers such as `<pagesDir>/_server/auth.ts`; a direct import of one from client code bundles it — flag it as a server-code leak. |

Classify each module by behaviour, not filename:

| Class | Behaviour |
| ----- | --------- |
| **Gate** | On auth failure returns a `Response` (`redirect("/login", { request })`, 401, 403) without calling `next()`; on success `return next()`. |
| **Augmenter** | Puts the session or user on `context`, always returns `next()`. Loaders downstream receive an anonymous session and must check it themselves. |
| **Other** | Rate limit, logging, CORS, etc. |

`@pracht/session` factories:

- `sessionMiddleware(storage)` — Augmenter.
- `requireSession(storage, options)` — Gate. Its predicate is
  `options.isAuthenticated`, defaulting to `"userId" in session.data`; page
  requests are redirected to `loginPath` (default `/login`), API requests get
  `options.unauthorized` (default `401`). Confirm the login handler writes the
  field the predicate reads (`session.set("userId", user.id)` for the
  default). A predicate that is always true, or reads a field login never
  sets, is not a Gate. A non-default `contextKey` moves the session off
  `context.session`; follow it into the loaders.

Always flag, whatever the class:

- Middleware that writes identity onto `args.request.headers` (`x-user-id`):
  the client controls request headers, and the write throws on Cloudflare
  Workers. Identity belongs on `context`.
- A shell `loader` that redirects anonymous users as the only guard. A client
  holding the shell's data sends `x-pracht-shell-data: <shell>` on route-state
  requests and the server skips that loader. The gate belongs in middleware.

## Step 3: Expected-protected routes

A route is expected protected if any of, in this order:

1. It matches a `requireMiddleware(pattern, ...names)` constraint whose named
   middleware is a Gate, in `defineApp({ constraints })` (pages mode: the
   `constraints` export of `_app.config.ts`).
2. It has `auth`/`session`/`requireUser`-style middleware applied.
3. Its loader reads `context.session`, `getSession`, or `x-user-id`.
4. It sits under `/dashboard*`, `/admin*`, `/account*`, `/settings*`, `/app*`
   (ask the user to confirm the convention if unclear).
5. The user flagged it.

## Step 4: Route coverage

For each expected-protected route, from its resolved `middleware` array:

1. A Gate is present, and it runs before any middleware that reads identity.
2. Only an Augmenter → `augmented-only`; list each downstream loader that
   reads the session without checking it.
3. Apply the render-mode table:

| `render` | Build evidence | What a visitor gets | Severity / verdict |
| -------- | -------------- | ------------------- | ------------------ |
| `ssr`, `spa`; dynamic `ssg`/`isg` without `getStaticPaths` | — | Gate runs on every request | `info` / `protected` |
| `ssg`, `isg` | build log `Warning: SSG route "<path>" returned status <3xx/401/403>, skipping.` (or `ISG`) | No stored page; a serverful adapter renders it live and the Gate runs | `warn` / `mis-declared` — set `render: "ssr"` |
| `ssg`, `isg` | page prerendered (no skip warning; `dist/client/<path>/index.html` or an ISG entry exists) | The stored anonymous HTML, middleware never runs | `error` / `unprotected-static` |
| any | static adapter (`pracht verify` error: routes use request middleware) | Build rejected; a static host cannot run the Gate | `error` / `unprotected-static` — make it public or use a serverful adapter |

## Step 5: API and capability coverage

Mutation endpoints (every method except `GET`/`HEAD`, or `hasDefaultHandler:
true`) are the highest-impact target. Common bug: `/dashboard` is gated but
`POST /api/items` is not.

| Surface | Authorized by |
| ------- | ------------- |
| API route, `manifest` mode | `defineApp({ api: { middleware } })` Gate, or a session check in the handler |
| API route, `pages` mode | the handler itself or a wrapper it calls (`withAuth(handler)`) — pages apps have no `api.middleware` and `_middleware` does not wrap API routes |
| Capability with `http` (and `webmcp`, which calls the same HTTP path) | `api.middleware`, then the capability's own `middleware` names, then `run()` |
| Capability with `mcp` | the same chain, on a request carrying only the forwarded `Authorization` header — remote MCP rejects cookie-bearing requests, so a cookie-session Gate authorizes nobody |
| Capability with no transports, reached by `invokeCapability()` | its named `middleware` only — direct composition never re-applies `api.middleware` |

Emit one row per transport when the same capability's gates differ. Trust
config, `agentPolicy`, and destructive confirmation belong to
`/audit-agent-surface`.

### Server islands

Every module in `src/server-islands/` (or `pracht({ serverIslandsDir })`) is
served at `GET /__pracht/server-island` with the visitor's cookies, for any
page whose route or shell lists it in `export const serverIslands = [...]`,
under that route's middleware
(see <https://pracht.resynapse.dev/docs/server-islands#security>). Map each
island to the routes that list it, directly or through their shell, and flag:

- `error` — listed by both gated and ungated routes, and its loader returns
  user-specific data without checking `context`.
- `error` — gated only at render time (`{isAdmin && <AdminStats />}`): the
  endpoint runs it for anyone who passes the route's middleware.
- `error` (IDOR) — the loader picks whose data to load from `props`
  (`userId`, `orderId`); the caller controls the query string.
- `warn` — the loader has side effects; the endpoint is a `GET`.

### Client-only checks

Grep components for `if (!user) return <Login />`-style guards. For each,
confirm the data path (loader, route-state, API) is gated server-side;
otherwise `warn` / `client-only`.

### Session configuration

With `@pracht/session`: `cookie.secrets` from `serverEnv` (never a literal),
storage built inside a function rather than at module scope (Workers env is
request-scoped), a `__Host-` cookie name unless subdomains share it, and a
`store` if logout must invalidate the session everywhere. The login handler
must call `session.regenerate()` after credentials verify and before writing
the user: missing on a store-backed app is `error` / `fixation`, on a
cookie-only app `info`. Check 2FA completion, role assumption, and
impersonation the same way.

A hand-rolled session must have an expiry inside the signed payload (not only
`Max-Age`), a constant-time or `crypto.subtle.verify` signature check,
`HttpOnly`/`Secure`/`SameSite`, and encryption if the cookie holds more than
an opaque id.

## Step 6: Verify the verdicts

Serve the production build: `pracht preview` (rebuilds `dist/`) for Node,
Cloudflare, and static builds, on `$PORT` or 3000 — start it in the
background, wait for the port, stop it when done. For Netlify/Vercel use a
deployed preview URL. Probe every `protected`, `mis-declared`, and
`unprotected*` row without cookies:

```bash
curl -s -o /dev/null -D - http://localhost:3000/dashboard
curl -s -H 'x-pracht-route-state-request: 1' http://localhost:3000/dashboard
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://localhost:3000/api/items
```

| Probe | Gated | Unprotected |
| ----- | ----- | ----------- |
| document | `3xx` to the Gate's `loginPath` | `200` |
| route-state | `200` JSON `{"redirect":"<loginPath>…"}` | `200` JSON carrying `data` |
| API `POST` | `401` or `403` | `2xx` or the handler's own error |

An unprotected mutation probe runs the handler: send one only after the user
confirms the preview's data is disposable, else mark the row `unverified`. A
capability validates input before its middleware, so probe an `effect: "read"`
capability behind the same Gate, or send valid input under that confirmation.
Never probe production without the user's go-ahead.

## Step 7: Report

| Route/API/capability | Transport | Expected | Resolved middleware | Gate? | Probe | Severity | Verdict |
| -------------------- | --------- | -------- | ------------------- | ----- | ----- | -------- | ------- |

| Severity / verdict | Meaning |
| ------------------ | ------- |
| `error` / `unprotected` | No Gate on a route or endpoint expected protected. |
| `error` / `inconsistent` | UI route gated; sibling API or capability not. |
| `error` / `unprotected-static` | Prerendered HTML served without the Gate, or a Gate on a static build. |
| `error` / `fixation` | Store-backed session, no `regenerate()` at login. |
| `warn` / `mis-declared` | `ssg`/`isg` route whose prerender the Gate skips; set `ssr`. |
| `warn` / `augmented-only` | Session loaded, never enforced; loader must handle anonymous. |
| `warn` / `client-only` | Server serves the data; client hides the UI. |
| `info` / `protected` | Gate confirmed and the Step 6 probe matched "Gated". |
| `info` / `public-by-design` | Login, signup, marketing — list, do not flag. |

Recommend `/audit-csrf` next: the cookies that authorize the user are the CSRF
target.

Do not auto-add middleware or change render modes: auth wiring is policy.

$ARGUMENTS
