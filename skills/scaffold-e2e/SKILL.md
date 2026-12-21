---
name: scaffold-e2e
version: 1.2.2
description: |
  Set up Playwright for a pracht app: install it, generate a
  `playwright.config.ts` that boots `pracht dev` (or the build via
  `pracht preview`), and emit a smoke test per route plus a client-navigation
  test.
  Use for "scaffold E2E", "set up Playwright", "add browser tests", "smoke test
  my routes".
allowed-tools:
  - Bash
  - Read
  - Write
  - Edit
  - Grep
  - Glob
  - AskUserQuestion
---

# Pracht Scaffold E2E

Generate a Playwright suite for the running app
(https://pracht.resynapse.dev/docs/recipes/testing). Commands are shown for
pnpm; use the manager the lockfile names (`npm i -D` / `npm run`,
`yarn add -D` / `yarn`, `bun add -d` / `bun run`).

MCP: if `pracht dev-mcp` is registered, prefer its `inspect_*` and `verify` tools.

## Step 1: Pick the server the tests run against

Read the adapter from `vite.config.ts`, then ask the user (default: dev):

| Choice | Adapters | `webServer.command` | Port |
| --- | --- | --- | --- |
| Dev | all | the project's `dev` script (`pnpm dev`) | 3000 |
| Production build | Node, Cloudflare, static | `pracht preview` | 3000 |
| Production build | Netlify | `pracht build && netlify dev` | 8888 |
| Production build | Vercel | none — use an external URL | — |
| External URL | all | none; the user sets `BASE_URL` | — |

## Step 2: Install

```bash
pnpm add -D @playwright/test
pnpm exec playwright install chromium
```

## Step 3: Keep Vitest out of `e2e/`

Vitest's default include also matches `*.spec.ts`. If a `vitest.config.*` (or a
`test` block in `vite.config.*`) exists, append `"e2e/**"` to its
`test.exclude`; with no `exclude`, set `[...configDefaults.exclude, "e2e/**"]`
(`configDefaults` from `vitest/config`).

## Step 4: Write `playwright.config.ts`

If one exists, show the diff and merge; never clobber. `BASE` is the Vite
`base` without its trailing slash (`""` when the base is `/`). `READY` is a
public page path that answers 200 (`/` only if the app has an index route).

```ts
import { defineConfig, devices } from "@playwright/test";

const PORT = Number(process.env.PORT ?? 3000); // 8888 for netlify dev
const BASE = "";
const READY = "/";

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  retries: process.env.CI ? 2 : 0,
  reporter: process.env.CI ? "github" : "list",
  use: {
    baseURL: process.env.BASE_URL ?? `http://localhost:${PORT}`,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },
  webServer: process.env.BASE_URL
    ? undefined
    : {
        command: "pnpm dev", // from the Step 1 table
        url: `http://localhost:${PORT}${BASE}${READY}`,
        reuseExistingServer: !process.env.CI,
        timeout: 120_000,
      },
  projects: [{ name: "chromium", use: devices["Desktop Chrome"] }],
});
```

## Step 5: Per-route smoke tests

```bash
pracht inspect routes --json
```

One spec per route at `e2e/<name>.spec.ts`, where `<name>` is the route path
with `:` dropped, `*` → `splat`, `/` → `-` (`/` → `index`,
`/blog/:slug` → `blog-slug`). That is the file `pracht generate route` writes
once Playwright is set up: **skip any route whose spec already exists.**

| Route | Visit path | Assertion |
| --- | --- | --- |
| static path | `${BASE}<path>` | template below |
| dynamic (`:param`, `*`) | ask the user for a real example via `AskUserQuestion`; skip if none | template below |
| `middleware` non-empty (likely gated) | ask whether anonymous users are redirected | redirect variant below |

```ts
import { test, expect } from "@playwright/test";

test("smoke: <path>", async ({ page }) => {
  const errors: string[] = [];
  page.on("console", (msg) => msg.type() === "error" && errors.push(msg.text()));
  page.on("pageerror", (err) => errors.push(err.message));

  const response = await page.goto("<visit path>");
  expect(response?.status(), "HTTP status").toBeLessThan(400);
  await expect(page).toHaveURL(/<visit path, regex-escaped>\/?$/);
  await expect(page.locator("body")).not.toBeEmpty();
  expect(errors, "no console errors").toEqual([]);
});
```

Redirect variant for gated routes: replace the `toHaveURL` line with
`await expect(page).toHaveURL(/\/login(\?|$)/)`, using the middleware's exact
login path (authenticated coverage is not in scope). Add `toHaveTitle(/.+/)` only when
the route or its shell exports `head()` with a `title`.

## Step 6: Client-navigation test

Pick a START whose `hydrationEffective` is `"full"` (`__PRACHT_ROUTER_READY__`
is never set on `islands` / `none` pages) and that visibly links to a route
not in `GATED`; if none exists, report that and emit no spec. Fill both sets
with pathnames START links to (with `BASE`, no trailing slash): `GATED` for
routes Step 5 found redirect anonymous visitors and any path whose loader
redirects, `DOCUMENT_NAV` for `islands` / `none` routes and
`speculation: { mode: "prerender" }` routes (they load a new document).

```ts
import { test, expect } from "@playwright/test";

const START = "<visit path of a full-hydration route>";
const GATED = new Set<string>([]);
const DOCUMENT_NAV = new Set<string>([]);
const trim = (p: string) => p.replace(/\/$/, "");

test("internal links navigate without errors", async ({ page }) => {
  const errors: string[] = [];
  page.on("console", (msg) => msg.type() === "error" && errors.push(msg.text()));
  page.on("pageerror", (err) => errors.push(err.message));

  await page.goto(START);
  await page.waitForFunction(() => (window as any).__PRACHT_ROUTER_READY__);
  const origin = new URL(page.url()).origin;
  const links = await page.$$eval("a[href]:not([target]):not([download])", (as) =>
    (as as HTMLAnchorElement[])
      .filter((a) => a.checkVisibility())
      .map((a) => [a.getAttribute("href")!, a.href] as const),
  );
  const targets = [...new Map(links.map(([attr, abs]) => [abs, attr]))]
    .map(([abs, attr]) => ({ attr, url: new URL(abs) }))
    .filter(({ url }) => url.origin === origin && !url.hash && !/\.\w+$/.test(url.pathname))
    .filter(({ url }) => !url.pathname.startsWith("<BASE>/api/") && !GATED.has(trim(url.pathname)));
  expect(targets.length, "START has internal links").toBeGreaterThan(0);

  for (const { attr, url } of targets) {
    await page.goto(START);
    await page.waitForFunction(() => (window as any).__PRACHT_ROUTER_READY__);
    await page.evaluate(() => ((window as any).__e2eDoc = true));
    await page.locator(`a[href="${attr}"]:visible`).first().click();
    await page.waitForURL((u) => trim(u.pathname) === trim(url.pathname) && u.search === url.search);
    await expect(page.locator("body")).not.toBeEmpty();
    if (!DOCUMENT_NAV.has(trim(url.pathname))) {
      expect(await page.evaluate(() => (window as any).__e2eDoc), `client nav to ${attr}`).toBe(true);
    }
  }
  expect(errors, "no console errors").toEqual([]);
});
```

## Step 7: Hydration-mismatch check (optional)

Emit only when testing `pracht dev` or a build with
`pracht({ client: { hydrationWarnings: true } })` (never ship it): the Step 5
template, plus `await page.locator("html[data-pracht-hydrated]").waitFor()`
after `goto` (`islands` routes: `html[data-pracht-islands-hydrated]`, `load`
islands only), asserting `errors.filter((e) => /hydrat/i.test(e))` is empty.

## Step 8: Wire `package.json`

Add `"e2e": "playwright test"` and `"e2e:ui": "playwright test --ui"`. If an
`e2e` script already exists, ask before changing it.

## Step 9: Run

```bash
pnpm e2e
pracht verify --json
```

Report failures verbatim. Common first-run causes: a server already on the
port, a missing browser, a wrong `BASE` or `READY`.

## Rule for specs you add later

Before clicking or typing, wait for `window.__PRACHT_ROUTER_READY__` on `full`
routes and for the widget's own state on `islands` routes.

$ARGUMENTS
