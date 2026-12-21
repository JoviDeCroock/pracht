---
name: scaffold-tests
version: 1.3.3
description: |
  Set up Vitest for pracht loaders, middleware, and route components — a Node
  project for server code plus a JSDOM or browser-mode project for components
  — with `@pracht/test` helpers and runnable example tests.
  Use for "scaffold tests", "set up Vitest", "add unit tests", "test this
  loader", "test this route".
allowed-tools:
  - Bash
  - Read
  - Write
  - Edit
  - Grep
  - Glob
  - AskUserQuestion
---

# Pracht Scaffold Tests

Follows <https://pracht.resynapse.dev/docs/recipes/testing>. API handlers belong to `/pracht-test-api`, Playwright to `/scaffold-e2e`.

Commands are shown for pnpm; use the manager the lockfile names
(`npm i -D` / `npm run`, `yarn add -D` / `yarn`, `bun add -d` / `bun run`).

MCP: if `pracht dev-mcp` is registered, prefer its `inspect_*` and `verify` tools.

## Step 1: Pick the component renderer

If `vitest.config.*` already exists, read it and keep its choice. Otherwise ask
once with `AskUserQuestion`:

| Choice | Packages | Use when |
| --- | --- | --- |
| JSDOM (default) | `jsdom @testing-library/preact @preact/preset-vite` | fast, CI-friendly, no layout |
| Browser mode | see Vitest-major table, plus `vitest-browser-preact @preact/preset-vite` | real events/layout; needs Chromium on CI |
| None | — | loader and middleware tests only |

## Step 2: Install

```bash
pnpm add -D vitest @pracht/test
```

`test.projects` needs Vitest 3.2 or newer. Browser mode depends on the major
that installed (`pnpm vitest --version`):

| Vitest | Install | `browser.provider` |
| --- | --- | --- |
| 3.2–3.x | `@vitest/browser playwright` | `"playwright"` |
| ≥ 4 | `@vitest/browser-playwright playwright` | `playwright()` imported from `@vitest/browser-playwright` |

Browser mode also needs `pnpm exec playwright install chromium`.

## Step 3: Write `vitest.config.ts`

If a config exists, show the diff and merge; never clobber. Server tests are
`*.test.ts` and component tests `*.test.tsx`, so server code never runs in a
DOM project.

```ts
import { configDefaults, defineConfig } from "vitest/config";
import preact from "@preact/preset-vite";

export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, "e2e/**"],
    projects: [
      {
        extends: true,
        test: { name: "server", include: ["src/**/*.test.ts"], environment: "node" },
      },
      {
        extends: true,
        plugins: [preact()],
        test: {
          name: "dom",
          include: ["src/**/*.test.tsx"],
          environment: "jsdom",
        },
      },
    ],
  },
});
```

- Browser mode: in the `dom` project replace `environment` with
  `browser: { enabled: true, provider: <from table>, instances: [{ browser: "chromium" }] }`.
- None: drop the `dom` project and the preset import.

`vitest.config.ts` replaces `vite.config.ts`, so the pracht plugin and its
`virtual:pracht/*` modules are absent. A component importing one, or server
code, gets `vi.mock()` for that import. Components that read `useSearch()`
or shell data are left to `/scaffold-e2e`.

## Step 4: Generate the tests

```bash
pracht inspect routes --json
```

Ask which routes to cover, or take paths from `$ARGUMENTS`. Read each file
before writing a test: test only exports that exist, and import the loader
from `loaderFile` when the route entry has one. For an existing test file, add
only uncovered cases, as a diff.

### Loader → `<route-file>.loader.test.ts`

```ts
import { describe, it, expect } from "vitest";
import { createLoaderArgs } from "@pracht/test";
import { loader } from "./<route-or-loader-file>";

describe("<route> loader", () => {
  it("returns data", async () => {
    const data = await loader(createLoaderArgs({ url: "/<path>" }));
    expect(data).toMatchObject({ /* the keys and values this loader returns */ });
  });
});
```

A zero-parameter loader is called as `await loader()`, with no
`createLoaderArgs`. Pass `params` for dynamic segments, `headers`, and a
partial `context`. When
the loader is typed `SearchArgs<typeof search>`, spread the args and add the
schema's parsed output:
`loader({ ...createLoaderArgs({ url: "/<path>?page=2" }), search: { page: 2 } })`.
For routes with `getStaticPaths`, add a test that calls it and asserts every
entry has the route's params.

### Middleware → `<middleware-file>.test.ts`

Generate only the cases the middleware has:

| Behaviour | Test |
| --- | --- |
| Calls `next()` unconditionally | returns the final handler's response |
| Returns a redirect / 401 when a condition fails | `readRedirect(response).location` or `response.status` for the failing request |
| Gate that passes with a session | the passing case uses a cookie minted below |
| Sets `context` fields | a final handler that asserts on `args.context` |

```ts
import { describe, it, expect } from "vitest";
import { createMiddlewareArgs, readRedirect, runMiddleware } from "@pracht/test";
import { middleware } from "./<middleware-file>";

describe("<name> middleware", () => {
  it("redirects anonymous requests", async () => {
    const response = await runMiddleware(middleware, createMiddlewareArgs({ url: "/dashboard" }));
    expect(readRedirect(response).location).toMatch(/^\/login/);
  });

  it("calls through", async () => {
    const response = await runMiddleware(
      middleware,
      createMiddlewareArgs({ url: "/dashboard", headers: { cookie: await sessionCookie() } }),
      async () => new Response("handler ran"),
    );
    expect(await response.text()).toBe("handler ran");
  });
});
```

`@pracht/session` cookies are sealed, so a literal `session=valid` never
passes. Mint one with the app's own storage (set its secret env var with
`vi.stubEnv` first if the storage reads it):

```ts
import { sessions } from "../server/session"; // the app's createSessionStorage() module

async function sessionCookie() {
  const storage = sessions();
  const session = await storage.getSession(null);
  session.set("userId", "test-user");
  return (await storage.commitSession(session)).split(";")[0];
}
```

`runMiddleware()` also takes an array to test a chain in manifest order. For
middleware attached via `defineApp({ api })`, use `createApiMiddlewareArgs()`.

### Component → `<route-file>.test.tsx`

Route components read `useRouteData()`, `useParams()`, and `<Link route>`
from `PrachtRuntimeProvider`, so render them inside it. Import
`Component` or the default export, whichever the file has. Pass the props its
parameter type requires: `data` and `params` for `RouteComponentProps`, none
for `Component()`.

```tsx
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/preact";
import { PrachtRuntimeProvider } from "@pracht/core";
import { Component } from "./<route-file>";

const data = {
  /* loader data shape */
};

describe("<route> component", () => {
  it("renders", () => {
    render(
      <PrachtRuntimeProvider routeId="<route id>" url="/<path>" data={data} params={{}}>
        <Component data={data} params={{}} />
      </PrachtRuntimeProvider>,
    );
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("<expected heading>");
  });
});
```

- Browser mode: `import { render } from "vitest-browser-preact"`, then
  `const screen = await render(…)` and
  `await expect.element(screen.getByRole("heading", { level: 1 })).toHaveTextContent("<expected heading>")`.
- Component uses `<Link route>`: pass `routes={routes}` to the provider,
  imported from the generated `src/pracht-routes.ts` (run `pracht typegen`
  if it is missing).
- Loaderless route: `data={undefined}` on the provider.
- Component calls `useShellData()` or `useNavigate()`: the provider does not
  supply them. `useShellData()` returns `undefined` and `navigate()` does
  nothing, so assert shell data and navigation in Playwright instead.

## Step 5: Wire `package.json`

Add `"test": "vitest run"` and `"test:watch": "vitest"`. If a `test` script
already exists, ask before changing it.

## Step 6: Verify

```bash
pnpm test
pnpm typecheck  # no such script: pnpm exec tsc --noEmit
pracht verify --json
```

Every generated test must pass and typecheck. Fix a fixture or assertion you
got wrong; a failure that reproduces an app bug is reported, not deleted.

$ARGUMENTS
