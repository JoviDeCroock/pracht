---
name: add-auth
version: 2.3.3
description: |
  Wire email/password auth into a pracht app with `@pracht/session`: encrypted
  cookie or store-backed sessions, gate middleware, login/logout/signup API
  routes and pages, for manifest and pages-router apps.
  Use for "add auth", "set up login", "add sessions", "protect routes", "I need
  users".
allowed-tools:
  - Bash
  - Read
  - Write
  - Edit
  - Grep
  - Glob
  - AskUserQuestion
---

# Pracht Add Auth

Stamps out password auth on top of `@pracht/session`
(<https://pracht.resynapse.dev/docs/recipes/auth>). Never hand-roll the session
cookie. Every file below is new; for a file that already exists (`src/routes.ts`,
`src/env.d.ts`, `.env`, a users table), read it, merge, and show the diff.

MCP: if `pracht dev-mcp` is registered, prefer its `inspect_*`, `generate_*`, `doctor`, and `verify` tools to the CLI.

## Step 0: Detect the project

| Check | How | Effect |
| --- | --- | --- |
| Router | `pracht inspect routes --json` → `"mode"` | `manifest` or `pages`: Steps 3, 5, 7 branch on it |
| Adapter | adapter import in `vite.config.ts` | `static`: **stop** — sessions need a server. Cloudflare: store variant uses KV |
| Package manager | lockfile (`pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`, `bun.lock`) | substitute it for `pnpm` below |
| Users table | `src/db/schema.ts` + `getDb(args)` in `src/db/client.ts` | none → run `/add-db` first |
| Existing context type | `src/env.d.ts` `interface Register { context: … }` | intersect in Step 2, never replace |

## Step 1: Confirm the scope

Ask with `AskUserQuestion`:

| Question | Options → what you generate |
| --- | --- |
| Session backing | **Cookie** (default: data sealed in the cookie, 4 KB cap, logout clears only this browser) · **Store** (cookie holds an id; Step 2 store block) |
| Idle timeout | **Absolute** (default: `maxAge` from the last write) · **Idle** (`rolling: true`: a `Set-Cookie` per response, a store write per request) |
| `SameSite` | **`Lax`** (default) · **`Strict`** (`cookie: { sameSite: "Strict" }`; links from other sites arrive logged out) |

Magic links, OAuth/OIDC, 2FA, password reset, email verification, login rate
limiting, and roles are out of scope: say so instead of generating a weak
version. For OAuth, keep this skill's session half and use `arctic` or
`openid-client` for the protocol.

## Step 2: Install, secret, storage, context type

```bash
pnpm add @pracht/session
f=.env; [ -f .dev.vars ] && f=.dev.vars   # Wrangler skips .env when .dev.vars exists
grep -qs '^SESSION_SECRET=' "$f" || printf '\nSESSION_SECRET=%s\n' "$(openssl rand -base64 32)" >> "$f"
```

Add `SESSION_SECRET=` (no value) to `.env.example` and
confirm `.env*` (except `.env.example`) and `.dev.vars` are gitignored.
Production: set it in the platform environment (Cloudflare: `wrangler secret
put SESSION_SECRET`). To rotate, prepend the new secret and drop the old one
after `maxAge` has passed.

`src/server/session.ts`:

```ts
import type { ApiRouteHandler } from "@pracht/core";
import { serverEnv } from "@pracht/core/env/server";
import {
  createSessionStorage, requireSession, sessionMiddleware, type SessionRequestContext, type SessionStorage,
} from "@pracht/session";

export interface AppSession extends Record<string, unknown> {
  userId: string;
  email: string;
  name: string;
  notice: string; // flash message
}

export type SessionContext = SessionRequestContext<AppSession>;

let storage: SessionStorage<AppSession> | undefined;

// Built lazily: on Cloudflare Workers, env bindings exist only per request.
export function sessions(): SessionStorage<AppSession> {
  storage ??= createSessionStorage<AppSession>({
    cookie: {
      secrets: [serverEnv.SESSION_SECRET as string], // newest first
      name: import.meta.env.DEV ? "session" : "__Host-session",
      maxAge: 60 * 60 * 24 * 7,
    },
    // rolling: true, // Step 1 "Idle"
  });
  return storage;
}

// API routes (Step 5): loads `context.session`; `gate` answers `401` without `userId`.
// Keeps a `defineApi` handler's schemas and types.
export const withSession = <H extends ApiRouteHandler>(handler: H, gate = false): H =>
  Object.assign((args: Parameters<H>[0]) =>
    (gate ? requireSession(sessions()) : sessionMiddleware(sessions()))(args, async () => handler(args)), handler);
```

Drop `__Host-` in production only to share the cookie across subdomains.

**Store variant** — add `store` to the options. Cloudflare KV (binding
`SESSIONS` in `wrangler.jsonc`, then `wrangler types`):

```ts
const kv = () => serverEnv.SESSIONS as unknown as KVNamespace; // module scope

store: {
  get: (id) => kv().get<Record<string, unknown>>(`session:${id}`, "json"),
  async set(id, data, expiresAt) { // expiresAt: Date.now()-style ms
    await kv().put(`session:${id}`, JSON.stringify(data), {
      expiration: Math.max(Math.floor(expiresAt / 1000), Math.ceil(Date.now() / 1000) + 60),
    });
  },
  delete: (id) => kv().delete(`session:${id}`),
},
```

Redis/Postgres/D1 implement the same `get(id)`, `set(id, data, expiresAt)`,
`delete(id)`; a store without native TTL must drop records past `expiresAt` in
`get`.

`src/env.d.ts` — type `context.session` once. When the file already declares
`context` (the Cloudflare starter does), change that line instead of adding one:

```ts
import type { SessionRequestContext } from "@pracht/session";
import type { AppSession } from "./server/session.ts";

declare module "@pracht/core" {
  interface Register {
    context: SessionRequestContext<AppSession>;
    // Cloudflare: context: { env: Env; executionContext: ExecutionContext } & SessionRequestContext<AppSession>;
    // If Register already declares `env`, add `SESSION_SECRET: string` to it.
  }
}
```

## Step 3: Middleware

`requireSession(storage)` loads the session onto `context.session` **and
gates**: a page request without `userId` redirects to
`/login?redirect=<path>`, an API request gets `401`. `sessionMiddleware(storage)`
only loads it. Both commit the session after `next()` when it changed, so a
handler under them mutates `context.session` and never commits itself.

**Manifest** — `src/middleware/auth.ts`:

```ts
import type { MiddlewareFn } from "@pracht/core";
import { requireSession } from "@pracht/session";

import { sessions } from "../server/session.ts";

let gate: MiddlewareFn | undefined;

export const middleware: MiddlewareFn = (args, next) => {
  gate ??= requireSession(sessions(), { loginPath: "/login" });
  return gate(args, next);
};
```

**Pages** — one `src/pages/_middleware.ts` runs on every page route (not API
routes), so it skips public pages by route path:

```ts
import type { MiddlewareFn } from "@pracht/core";
import { requireSession } from "@pracht/session";

import { sessions } from "../server/session.ts";

// Route paths of every public page, including every prerendered (ssg/isg) one.
const PUBLIC = new Set(["/", "/login", "/signup"]);
let gate: MiddlewareFn | undefined;

export const middleware: MiddlewareFn = (args, next) => {
  if (PUBLIC.has(args.route.path)) return next();
  gate ??= requireSession(sessions(), { loginPath: "/login" });
  return gate(args, next);
};
```

## Step 4: Users and password hashing

Add to the `users` table from `/add-db` (or the existing one), then
`db:generate` and migrate. A `NOT NULL` column without a default fails on a
table that has rows: if it has real users, stop and ask (add the columns
nullable and plan enrollment); never assign a shared password.

```ts
name: text("name").notNull(),
passwordHash: text("password_hash").notNull(),
```

`src/server/users.ts` (on MySQL replace `.onConflictDoNothing().returning()`
with a pre-check plus re-select):

```ts
import type { LoaderArgs } from "@pracht/core";
import { hashPassword, verifyPassword } from "@pracht/session";
import { eq } from "drizzle-orm";

import { getDb } from "../db/client.ts";
import { users } from "../db/schema.ts";

export interface User { id: string; email: string; name: string }
type Args = Pick<LoaderArgs, "context">;

const normalize = (email: string) => email.trim().toLowerCase();
const toUser = (row: typeof users.$inferSelect): User =>
  ({ id: String(row.id), email: row.email, name: row.name });

export async function verifyCredentials(args: Args, email: string, password: string): Promise<User | null> {
  const [row] = await getDb(args).select().from(users).where(eq(users.email, normalize(email))).limit(1);
  if (!row || !(await verifyPassword(password, row.passwordHash))) return null;
  return toUser(row);
}

/** `null` when the email is taken. */
export async function createUser(args: Args, email: string, name: string, password: string): Promise<User | null> {
  const passwordHash = await hashPassword(password);
  const [row] = await getDb(args).insert(users)
    .values({ email: normalize(email), name, passwordHash })
    .onConflictDoNothing()
    .returning();
  return row ? toUser(row) : null;
}
```

On Cloudflare, if login exceeds the plan's CPU limit, pass a lower
`hashPassword(password, { iterations })`.

## Step 5: Auth API routes

`src/server/redirects.ts` gates every request-derived redirect target:

```ts
export function safeRedirectPath(value: unknown, base: URL, fallback: string): string {
  if (typeof value !== "string" || !value.startsWith("/")) return fallback;
  try {
    const target = new URL(value, base);
    // `/.//evil.com` parses to the pathname `//evil.com`: protocol-relative, off-origin.
    if (target.origin !== base.origin || target.pathname.startsWith("//")) return fallback;
    return `${target.pathname}${target.search}${target.hash}`;
  } catch {
    return fallback;
  }
}
```

Each handler is wrapped in Step 2's `withSession`, which loads
`context.session` in both router modes. Never call a second `getSession(request)`. Gate any other API route
with `withSession(handler, true)`.

`src/api/auth/login.ts`:

```ts
import { redirect } from "@pracht/core";

import { safeRedirectPath } from "../../server/redirects.ts";
import { withSession } from "../../server/session.ts";
import { verifyCredentials } from "../../server/users.ts";

export const POST = withSession(async ({ request, url, context }) => {
  const form = await request.formData();
  const target = safeRedirectPath(form.get("redirect"), url, "/dashboard");
  const user = await verifyCredentials({ context }, String(form.get("email") ?? ""), String(form.get("password") ?? ""));
  if (!user) {
    // <Form> acts only on 3xx; a 401 body leaves the page looking unchanged.
    return redirect(`/login?error=1&redirect=${encodeURIComponent(target)}`, { request });
  }

  const session = context.session;
  await session.regenerate(); // rotate the id before writing the user (session fixation)
  session.set("userId", user.id);
  session.set("email", user.email);
  session.set("name", user.name);
  session.flash("notice", `Welcome back, ${user.name}.`);
  return redirect(target, { request });
});
```

`src/api/auth/signup.ts`:

```ts
import { redirect } from "@pracht/core";

import { withSession } from "../../server/session.ts";
import { createUser } from "../../server/users.ts";

export const POST = withSession(async ({ request, context }) => {
  const form = await request.formData();
  const email = String(form.get("email") ?? "");
  const name = String(form.get("name") ?? "").trim();
  const password = String(form.get("password") ?? "");
  if (!email.includes("@") || !name || password.length < 8) {
    return redirect("/signup?error=invalid", { request });
  }
  const user = await createUser({ context }, email, name, password);
  if (!user) return redirect("/signup?error=taken", { request });

  const session = context.session;
  await session.regenerate();
  session.set("userId", user.id);
  session.set("email", user.email);
  session.set("name", user.name);
  return redirect("/dashboard", { request });
});
```

`src/api/auth/logout.ts` — `POST` only (a `GET` logout is a one-click CSRF):

```ts
import { redirect } from "@pracht/core";

import { sessions, withSession } from "../../server/session.ts";

export const POST = withSession(({ request, context }) =>
  sessions().destroy(context.session, redirect("/", { request })));
```

## Step 6: Pages

`src/routes/login.tsx` (pages: `src/pages/login.tsx`, same content):

```tsx
import { Form, withBase, type LoaderArgs, type RouteComponentProps } from "@pracht/core";

import { safeRedirectPath } from "../server/redirects.ts";

export async function loader({ url }: LoaderArgs) {
  return {
    error: url.searchParams.get("error") === "1",
    redirect: safeRedirectPath(url.searchParams.get("redirect"), url, "/dashboard"),
  };
}

export function head() {
  return { title: "Log in" };
}

export function Component({ data }: RouteComponentProps<typeof loader>) {
  return (
    <section>
      <h1>Log in</h1>
      {data.error && <p role="alert">Invalid email or password.</p>}
      <Form method="post" action={withBase("/api/auth/login")}>
        <input type="hidden" name="redirect" value={data.redirect} />
        <label>Email <input type="email" name="email" required /></label>
        <label>Password <input type="password" name="password" required /></label>
        <button type="submit">Log in</button>
      </Form>
    </section>
  );
}
```

`signup.tsx`: same shape, posting `email`, `name`, `password` to
`withBase("/api/auth/signup")`, showing "invalid input" for `?error=invalid` and "email
already registered" for `?error=taken`.

`dashboard.tsx` (create it unless the user names an existing protected route;
substitute that path for `/dashboard` everywhere):

```tsx
import { Form, withBase, type LoaderArgs, type RouteComponentProps } from "@pracht/core";

export async function loader({ context }: LoaderArgs) {
  // get() on a flashed key consumes it.
  return { name: context.session.get("name") ?? "", notice: context.session.get("notice") ?? null };
}

export function Component({ data }: RouteComponentProps<typeof loader>) {
  return (
    <main>
      {data.notice && <p role="status">{data.notice}</p>}
      <h1>{data.name}</h1>
      <Form method="post" action={withBase("/api/auth/logout")}><button type="submit">Log out</button></Form>
    </main>
  );
}
```

## Step 7: Wire routes

**Manifest** — add `group` to the `@pracht/core` import and merge into the
existing `defineApp({...})`, keeping its shells, middleware, and routes. Use
shell names from its `shells` (the starter has only `public`):

```ts
middleware: { auth: "./middleware/auth.ts" },
routes: [
  group({ shell: "public" }, [
    route("/login", "./routes/login.tsx", { render: "ssr" }),
    route("/signup", "./routes/signup.tsx", { render: "ssr" }),
  ]),
  group({ shell: "public", middleware: ["auth"] }, [
    route("/dashboard", "./routes/dashboard.tsx", { render: "ssr" }),
  ]),
],
```

**Pages** — nothing to register. Add `export const RENDER_MODE = "ssr";` to
login, signup, and every protected page.

Anything that reads the session must render `ssr`.

## Step 8: Verify

```bash
pracht typegen
pnpm typecheck
pracht verify --json
```

If `verify` reports a stale `.pracht/app-graph.json`, review `pracht plan`, then
`pracht plan --write`. Start `pracht dev` in the background, wait until it
answers, check with `curl` (`-c/-b jar` keeps cookies; dev cookie name is
`session`), and stop it afterwards:

| Request | Expect |
| --- | --- |
| `curl -si localhost:3000/dashboard` | `302`, `location: /login?redirect=%2Fdashboard` |
| `curl -si -c jar -X POST -d 'email=<new>@example.test&name=A&password=hunter22' localhost:3000/api/auth/signup -H 'origin: http://localhost:3000'` (a fresh email per run) | `303` to `/dashboard`, one `set-cookie: session=` |
| `curl -si -b jar localhost:3000/dashboard` | `200`, body contains the name |
| `curl -si -b jar -c jar -X POST localhost:3000/api/auth/logout -H 'origin: http://localhost:3000'` | `303` to `/`, exactly one `set-cookie: session=;` with `Max-Age=0` |
| `curl -si -b jar localhost:3000/dashboard` | `302` to `/login` again |
| the signup `curl` with the URL `/api/auth/login`, then `curl -si -b jar -c jar localhost:3000/dashboard` twice | `303` to `/dashboard`, then `200` with "Welcome back", then `200` without it |
| wrong password to `/api/auth/login` | `303` to `/login?error=1&redirect=…` |

Use the port `pracht dev` prints. Run `pnpm test` / `pnpm e2e` only if
`package.json` defines them. Finish with `/audit-auth` and `/audit-csrf`.

$ARGUMENTS
