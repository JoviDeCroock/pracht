---
name: pracht-test-api
version: 1.3.1
description: |
  Generate Vitest tests for every handler in `src/api/`: build the request with
  `@pracht/test`, call the exported method handler directly (plain or
  `defineApi()`), run API middleware in-process, and assert on the `Response`
  without starting a server. Use for "test my API routes", "scaffold API
  tests", "add tests for this endpoint".
allowed-tools:
  - Bash
  - Read
  - Write
  - Edit
  - Grep
  - Glob
  - AskUserQuestion
---

# Pracht Test API

Tests call each exported handler (plain or `defineApi()`) directly with
`createApiArgs()`; both resolve to a `Response`.

## Step 1: Preconditions

| Check | If not |
| ----- | ------ |
| `vitest` in `package.json` | Run `/scaffold-tests` first, or tell the user |
| `@pracht/test` in `devDependencies` | Install it with the lockfile's package manager |
| `vitest.config.*` does not enable `test.browser` for `*.test.ts` | Add a Node project for `src/api/**/*.test.ts` under `test.projects`, after showing the user the diff |

## Step 2: Inventory

MCP: if `pracht dev-mcp` is registered, prefer its `inspect_*` and `verify` tools to the CLI.

```bash
pracht inspect api --json
```

Ask which subset to cover, or take paths from `$ARGUMENTS`. Then **read each
handler file**: tests follow what the handler does, never the method name.

| Read | Decides |
| ---- | ------- |
| Its parameter list | Zero parameters (`export function GET()`) → call `GET()`; otherwise pass args |
| `defineApi({ body / query / params })` schema | Valid input and the `422` case |
| `request.json()` vs `request.formData()` | `createApiArgs({ body: {…} })` vs `submitForm()` |
| Its own status codes and `context.*` reads | Expected statuses, the `context` fixture to pass |
| `defineApp({ api: { middleware } })` in the manifest | Whether to add a middleware test (Step 4) |

## Step 3: One test file per handler file

Write `src/api/<file>.test.ts` beside the handler (or follow the project's
`__tests__/` convention). Never overwrite a test file: write
`<file>.generated.test.ts` and tell the user to merge.

```ts
import type { ApiValidationErrorBody } from "@pracht/core";
import { describe, it, expect } from "vitest";
import { createApiArgs, readJson, submitForm } from "@pracht/test";
import { GET, POST } from "./items"; // only what the file exports

describe("/api/items", () => {
  it("GET lists items", async () => {
    const res = await GET(createApiArgs({ url: "/api/items?page=2" }));
    expect(res.status).toBe(200);
    expect(await readJson(res)).toEqual({ items: [], page: 2 });
  });

  it("POST creates from a JSON body", async () => {
    const res = await POST(createApiArgs({ url: "/api/items", method: "POST", body: { name: "Pracht" } }));
    expect(res.status).toBe(201);
  });

  it("POST rejects invalid input", async () => {
    const res = await POST(createApiArgs({ url: "/api/items", method: "POST", body: { name: "" } }));
    expect(res.status).toBe(422);
    expect((await readJson<ApiValidationErrorBody>(res)).error).toBe("validation");
  });
});
```

Cases per exported method:

| Handler | Success case | Failure case |
| ------- | ------------ | ------------ |
| `defineApi()` with a schema | Input that satisfies the schema → the status the handler returns | Input violating one required field → `422`, body `error: "validation"` |
| Plain handler reading JSON | `createApiArgs({ method, body: {…} })` with the fields it reads → its status | Only the branches the handler itself codes (e.g. its own `400`) |
| Plain handler reading a form | `submitForm(POST, { field: "…" })` | Same rule |
| `GET` | Exact status plus the real keys in `toEqual` / `toMatchObject` | — |
| `HEAD` / `OPTIONS` | Status, empty body; for `OPTIONS` the `allow` header | — |
| `default` export | One test per `request.method` branch no named export takes, calling `default` with `method` set | Its own fallback status |
| Handler gated on `context.user` or a signed header | Pass the context or a header signed with a `vi.stubEnv` secret | Omit it → the handler's own `401`/`403` |

Rules for every case:

- Always set `method`; `createApiArgs` otherwise picks `POST` with a `body`,
  else `GET`.
- Dynamic segments: concrete URL and matching `params`
  (`createApiArgs({ url: "/api/users/u-1", params: { id: "u-1" } })`); add
  `route: { path: "/api/users/:id" }` if the handler reads `route`.
- A handler that `throw`s a `Response` (`throw redirect(…)`): call it through
  `runMiddleware([], args, () => POST(args))`, which resolves the throw as
  dispatch does.
- Writes go to a `vi.mock`ed store module or an isolated test store, never a
  real database.
- A case whose expectation the handler does not determine (an external DB
  result, an unknown fixture) becomes `it.todo("…")` with the reason; never
  `expect.objectContaining({})` or a status range.
- Background work: `await args.flushWaitUntil()` before asserting its effect.

## Step 4: API middleware

Direct calls skip `api.middleware` and the default-on same-origin check. When
the manifest lists API middleware, add one test that runs the chain in front
of the handler:

```ts
import { expect, it, vi } from "vitest";
import { createApiArgs, runMiddleware } from "@pracht/test";
import { middleware as auth } from "../middleware/auth";
import { POST } from "./items";

it("POST without a session is rejected by the API middleware", async () => {
  vi.stubEnv("SESSION_SECRET", "test-secret-at-least-16-chars"); // if the storage reads it
  const args = createApiArgs({ url: "/api/items", method: "POST", body: { name: "x" } });
  const res = await runMiddleware([auth], args, () => POST(args));
  expect(res.status).toBe(401);
});
```

Pass middleware in manifest order and assert the status its code returns
(`requireSession`: `401`). Pages-router apps have no API middleware.

## Step 5: Run

```bash
npx vitest run src/api        # or the project's `test` script
pracht verify --json
```

Fix tests that fail because of a wrong expectation; report tests that fail
because the handler is wrong instead of changing the assertion. Report files
written, cases per handler, and `it.todo` items with reasons.

$ARGUMENTS
