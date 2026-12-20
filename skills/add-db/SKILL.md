---
name: add-db
version: 1.3.2
description: |
  Wire Drizzle ORM into a pracht app for D1, Hyperdrive, PlanetScale, Neon,
  Supabase, Turso, Postgres, MySQL, or SQLite: driver, schema, per-adapter
  client factory, local migrations, and a verified query.
  Use for "add a database", "set up Drizzle", "wire D1", "add Postgres", "set up
  an ORM".
allowed-tools:
  - Bash
  - Read
  - Write
  - Edit
  - Grep
  - Glob
  - AskUserQuestion
---

# Pracht Add Database (Drizzle)

Never overwrite an existing `drizzle.config.ts`,
`wrangler.jsonc`/`wrangler.toml`, schema, `src/env.d.ts`, or `package.json`
script: diff, merge, and ask about collisions.

MCP: if `pracht dev-mcp` is registered, prefer its `inspect_*`, `generate_*`, `doctor`, and `verify` tools to the CLI.

## Step 1: Detect the project and pick the target

Read the adapter import in `vite.config.ts` and the package manager from the
lockfile (substitute it for `pnpm` below). Ask for the provider with
`AskUserQuestion`; offer only rows that list the adapter:

| Provider | Packages (`pnpm add drizzle-orm …`) | Dialect | Adapters |
| --- | --- | --- | --- |
| Cloudflare D1 | — (Workers binding) | `sqlite` | Cloudflare |
| Hyperdrive (Postgres) | `postgres` | `postgresql` | Cloudflare (+ `"compatibility_flags": ["nodejs_compat"]`) |
| PlanetScale | `@planetscale/database` | `mysql` | any |
| Neon | `@neondatabase/serverless` | `postgresql` | any |
| Supabase Postgres | `postgres` | `postgresql` | Node, Netlify; Cloudflare via Hyperdrive |
| Turso (libSQL) | `@libsql/client` | `turso` | any |
| Postgres | `pg` + `-D @types/pg` | `postgresql` | Node, Netlify |
| MySQL | `mysql2` | `mysql` | Node, Netlify |
| SQLite file | `better-sqlite3` + `-D @types/better-sqlite3` | `sqlite` | Node only |

Vercel serves SSR and API routes from an Edge Function (no TCP sockets), so it
gets only the `any` rows. `static`: stop, nothing runs a query. Then
`pnpm add -D drizzle-kit`.

## Step 2: Schema

`src/db/schema.ts`, using the dialect's table builder: `pgTable`
(`drizzle-orm/pg-core`), `mysqlTable` (`drizzle-orm/mysql-core`), or
`sqliteTable` (`drizzle-orm/sqlite-core`, also for D1 and Turso). If the app
already has a schema, add tables to it instead. SQLite/D1/Turso: `id:
integer("id").primaryKey({ autoIncrement: true })`, `createdAt:
integer("created_at", { mode: "timestamp" })`. MySQL/PlanetScale: `email:
varchar("email", { length: 255 })` (a unique `text` column fails to migrate).

```ts
import { pgTable, serial, text, timestamp } from "drizzle-orm/pg-core";

export const users = pgTable("users", {
  id: serial("id").primaryKey(),
  email: text("email").notNull().unique(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});
```

## Step 3: Client factory

`src/db/client.ts` exports `getDb(args)` on every adapter, and reads URLs
through `serverEnv` from `@pracht/core/env/server`. Node, Vercel, and Netlify
build the client once at module scope (node-postgres shown):

```ts
import type { LoaderArgs } from "@pracht/core";
import { serverEnv } from "@pracht/core/env/server";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "./schema.ts";

const db = drizzle(new Pool({ connectionString: serverEnv.DATABASE_URL as string }), { schema });

export function getDb(_args: Pick<LoaderArgs, "context">) {
  return db;
}
```

Swap the import and the `drizzle(…)` argument per provider (`url` is
`serverEnv.DATABASE_URL as string`):

| Provider | Import | Client |
| --- | --- | --- |
| Neon | `drizzle-orm/neon-http`, `{ neon }` from `@neondatabase/serverless` | `drizzle(neon(url), { schema })` |
| Supabase / Hyperdrive | `drizzle-orm/postgres-js`, `postgres` | `drizzle(postgres(url, { prepare: false }), { schema })` |
| PlanetScale | `drizzle-orm/planetscale-serverless`, `{ Client }` from `@planetscale/database` | `drizzle(new Client({ url }), { schema })` |
| Turso | `drizzle-orm/libsql`, `{ createClient }` from `@libsql/client` (Cloudflare, Vercel: `@libsql/client/web`) | `drizzle(createClient({ url, authToken: serverEnv.TURSO_AUTH_TOKEN as string }), { schema })` |
| MySQL | `drizzle-orm/mysql2`, `mysql` from `mysql2/promise` | `drizzle(mysql.createPool(url), { schema, mode: "default" })` |
| SQLite | `drizzle-orm/better-sqlite3`, `Database` from `better-sqlite3` | `drizzle(new Database(url), { schema })` |

Cloudflare (D1 shown; Hyperdrive: the postgres-js row with
`context.env.HYPERDRIVE.connectionString`; Neon/PlanetScale/Turso: their row),
built inside `getDb` because bindings and `serverEnv` exist only during a
request:

```ts
import type { LoaderArgs } from "@pracht/core";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "./schema.ts";

export function getDb({ context }: Pick<LoaderArgs, "context">) {
  return drizzle(context.env.DB, { schema });
}
```

`context.env` is typed by the Cloudflare starter's `Register.context` in
`src/env.d.ts` (`{ env: Env; executionContext: ExecutionContext }`): keep it,
intersect other context types with it, and add it if missing.

## Step 4: `drizzle.config.ts` and scripts

`drizzle.config.ts` runs under drizzle-kit on Node, so it uses `process.env`:

```ts
import { defineConfig } from "drizzle-kit";

try { process.loadEnvFile(); } catch {} // loads .env when present

export default defineConfig({
  schema: "./src/db/schema.ts",
  out: "./drizzle/migrations",
  dialect: "postgresql", // Step 1 dialect
  dbCredentials: { url: process.env.DATABASE_URL! }, // Turso: add authToken
});
```

| Script | Non-D1 | D1 |
| --- | --- | --- |
| `db:generate` | `drizzle-kit generate` | `drizzle-kit generate` |
| `db:migrate` | `drizzle-kit migrate` | `db:migrate:local`: `wrangler d1 migrations apply <database_name> --local`; `db:migrate:remote`: same with `--remote` |
| `db:studio` | `drizzle-kit studio` | omit |

D1: omit `dbCredentials`; wrangler applies the generated SQL.

## Step 5: Bindings and env

**Cloudflare bindings** — create the resource and merge its binding:

```bash
pnpm wrangler d1 create my-app                                      # D1
pnpm wrangler hyperdrive create my-app --connection-string="<postgres url>" # Hyperdrive
```

```jsonc
// wrangler.jsonc
"d1_databases": [
  { "binding": "DB", "database_name": "my-app", "database_id": "<id>", "migrations_dir": "drizzle/migrations" }
],
"hyperdrive": [{ "binding": "HYPERDRIVE", "id": "<id>", "localConnectionString": "<local postgres url>" }]
```

`migrations_dir` must equal `out` in `drizzle.config.ts`. Then
`pnpm wrangler types` adds `Env.DB` / `Env.HYPERDRIVE`. TOML projects use the same keys under
`[[d1_databases]]` / `[[hyperdrive]]`.

**Connection URLs** — add `DATABASE_URL=` to `.env.example`, put a **local or
development** URL in `.env` (drizzle-kit and Node dev read it; Cloudflare dev
reads `.dev.vars`), and confirm `.env*` and `.dev.vars` (except `.env.example`)
are gitignored. Production values go in the platform's secret store
(Cloudflare: `wrangler secret put DATABASE_URL`).

## Step 6: Query rules

- Call `getDb(args)` with the querying loader's, handler's, or capability's own
  args; a capability types them `CapabilityRunArgs<Input, PrachtRequestContext>`.
- Query only from `ssr`/`spa` loaders, API routes, and capabilities:
  prerendered loaders have no request bindings.
- Project columns explicitly: loader data reaches the browser (`/audit-secrets`).

## Step 7: Verify (local database only)

Before migrating, check that drizzle-kit and the dev app hit the same local or
development database; ask if unsure. drizzle-kit reads only `.env`, while
`pracht dev` lets `.env.local` and `.env.development[.local]` override it, and
Cloudflare dev reads `.dev.vars` or Hyperdrive's `localConnectionString`. Never
migrate a remote or production database without explicit confirmation.

```bash
pnpm db:generate               # review the SQL in drizzle/migrations/
pnpm db:migrate                # D1: pnpm db:migrate:local
```

Add a temporary, read-only `src/api/db-check.ts` (a count, never rows):

```ts
import type { ApiRouteArgs } from "@pracht/core";
import { count } from "drizzle-orm";
import { getDb } from "../db/client.ts";
import { users } from "../db/schema.ts";

export async function GET(args: ApiRouteArgs) {
  const [row] = await getDb(args).select({ n: count() }).from(users);
  return Response.json({ users: row.n });
}
```

Start `pracht dev`; `curl -s localhost:<port>/api/db-check` must answer `{"users":N}` (a missing-table error
means the app's database is not the migrated one). Stop the server, delete
`src/api/db-check.ts`, then run `pracht typegen`, `pnpm typecheck`,
`pracht verify --json`, and `pnpm test` if `package.json` defines it.

$ARGUMENTS
