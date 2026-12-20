---
name: audit-csrf
version: 1.3.2
description: |
  Check CSRF protection on every form, mutation API, and capability endpoint,
  on top of the built-in same-origin check (`api.requireSameOrigin`).
  Use for "audit CSRF", "check CSRF protection", "are my forms safe", "check
  cross-site requests".
allowed-tools:
  - Bash
  - Read
  - Grep
  - Glob
---

# Pracht Audit CSRF

What the framework guarantees, unless `defineApp({ api: { requireSameOrigin:
false } })` turns it off:

- Every API route request whose method is not `GET`/`HEAD` gets `403
  Cross-origin request blocked`, and every capability HTTP call a `403`
  `cross_origin_blocked` envelope, unless provenance is same-origin. Checked in
  order: `Sec-Fetch-Site` (anything but `same-origin` fails), then `Origin`,
  then `Referer`. `same-site` fails. A request with none of the three (curl,
  server-to-server) passes. A route's own named `OPTIONS` export is exempt.
- WebSocket upgrades (any request with an `Upgrade` header) get the same check.
- Page routes answer `405` to unsafe methods, so mutations live on API routes
  and capabilities. The check runs before `api.middleware`.

Prerequisites: a vite config that registers the pracht plugin; run `pracht`
through the project's package manager (`npx pracht …`, `pnpm exec pracht …`).

## Step 0: Is the built-in guard on?

MCP: if `pracht dev-mcp` is registered, prefer its `inspect_*`, `doctor`, and `verify` tools to the CLI.

```bash
pracht inspect api --json
```

Read `mode`:

| `mode` | Where `requireSameOrigin` lives | Absent means |
| ------ | ------------------------------- | ------------ |
| `pages` | nowhere — `_app.config.ts` exports only `agents` and `constraints`, so a pages app cannot turn the guard off | on |
| `manifest` | `defineApp({ api })` in the app manifest (`src/routes.ts` unless `pracht({ appFile })` names another file); follow an imported `api` object to its definition | on |

An explicit `requireSameOrigin: false` is `error` unless Step 3 finds a
compensating layer. If the value comes from a variable you cannot resolve,
report the guard as `unknown`.

## Step 1: Inventory mutation surfaces

```bash
pracht inspect capabilities --json
```

| Surface | Source | Counts as a mutation when |
| ------- | ------ | ------------------------- |
| API route | `inspect api` rows | `methods` has anything but `GET`/`HEAD`/`OPTIONS`, or `hasDefaultHandler: true` (serves every method not named) |
| Capability | `inspect capabilities` rows with `http` in `transports` | always — called by `POST` to `httpPath` |
| `<Form capability="…">` | grep `src/` | always `POST` (the `method` prop is ignored), to `action` if set, else the name's default path — a capability with a custom `expose.http.path` needs `action` set to its `httpPath` |
| `<Form>` / native `<form>` | grep `src/` for `<Form` and `<form`, including multi-line JSX | `method` (or a submit button's `formmethod`) is not `get`; absent means `get` |
| WebSocket handshake | grep API handlers for `upgrade`, `WebSocketPair`, `status: 101` | always |
| `GET` with side effects | API `GET` handlers and loaders that write, send, or delete | always — no method check covers them |

Map each form to the endpoint it submits to (a submitter's `formaction`,
else the form's destination above). The CSRF protection lives on that
endpoint; an endpoint on another origin is that origin's concern.

For a WebSocket handshake also verify the handler authenticates the handshake
(session check in the handler or `api.middleware`) and re-checks
authorization per message where messages carry authority.

## Step 2: Session cookie attributes

| Cookie source | Where to read | Defaults |
| ------------- | ------------- | -------- |
| `@pracht/session` | the `cookie` option of `createSessionStorage({ cookie })` | `SameSite=Lax`, `HttpOnly`, `Secure` (except on plain-http localhost), `Path=/` |
| hand-rolled | every `Set-Cookie` written in `src/` (grep `set-cookie`, `Set-Cookie`, `serialize(`) | none |

Flag `httpOnly: false` / missing `HttpOnly` (`warn`), `sameSite: "None"`
(feeds the Step 4 table), and `secure: false` outside development (`warn`).
If no cookie source is found, the posture is `not located`.

## Step 3: Compensating layers (only when the guard is off)

- **Origin-check middleware** — reads `origin` (falling back to
  `sec-fetch-site`), compares with `url.origin` plus an allowlist, rejects
  unsafe methods **and** `upgrade` requests on mismatch. It must be named in
  `defineApp({ api: { middleware: [...] } })` — the one global list, which
  wraps every API route and capability HTTP endpoint. `inspect api` has no
  middleware field; read the manifest. The reference shape is the
  `origin-check.ts` example at
  <https://pracht.resynapse.dev/docs/recipes/auth#allow-trusted-cross-origin-callers>.
- **Token protocol** — grep `csrf`, `csrfToken`, `x-csrf-token`, hidden token
  fields. Both an issuer and a verifier must exist and the verifier must run
  on every mutation surface; one without the other is `error`.

## Step 4: Score each surface

| `requireSameOrigin` | Step 3 layer covering the surface | Session cookie `SameSite` | Severity / verdict |
| ------------------- | --------------------------------- | ------------------------- | ------------------ |
| on | — | `Lax`/`Strict` | `info` / Strong |
| on | — | `None` or not located | `info` / Adequate — the runtime check blocks browser CSRF |
| off | origin-check or verified token | any | `warn` / Compensated |
| off | none | any | `error` / Weak |
| unknown | — | any | `warn` / Unknown |

Score a side-effecting `GET` by this rule alone: it is `error` when the
session cookie is `SameSite=None` and `warn` otherwise (`Lax` still sends
cookies on top-level cross-site `GET` navigations). An unauthenticated
WebSocket handshake is `error`.

## Step 5: Verify

Start `pracht dev` in the background (on `$PORT`, else 3000), wait
for the port, and send one forged cross-origin request per mutation surface
kind; stop it when done. `APP` is that origin plus the Vite `base`
without its trailing slash (route paths and `httpPath` never include it):

```bash
curl -s -w ' %{http_code}\n' -X POST -H 'Origin: https://evil.example' "$APP<api path>"
curl -s -w ' %{http_code}\n' -X POST -H 'Origin: https://evil.example' \
  -H 'content-type: application/json' -d '{}' "$APP<httpPath>"
```

| Guard | Expected |
| ----- | -------- |
| on | `403` — `Cross-origin request blocked` (API) or `cross_origin_blocked` (capability) |
| off, compensated | the origin-check middleware's own `403`, or the token verifier's rejection |
| off uncompensated, or unknown | do not probe — the handler could run; the Step 4 verdict stands from source |

## Report

| Surface | File:Line | Method | Endpoint | requireSameOrigin | Cookie SameSite | Layer | Probe | Severity | Verdict |
| ------- | --------- | ------ | -------- | ----------------- | --------------- | ----- | ----- | -------- | ------- |

Do not auto-fix — CSRF layering is policy. Point the user at
<https://pracht.resynapse.dev/docs/recipes/auth#csrf-protection> for fixes.

$ARGUMENTS
