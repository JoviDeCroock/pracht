---
name: audit-a11y
version: 1.2.1
description: |
  Run axe-core against every pracht route in a headless browser and report alt
  text, contrast, landmark, focus, and form-label issues by severity.
  Use for "audit a11y", "check accessibility", "WCAG compliance", "axe my app".
allowed-tools:
  - Bash
  - Read
  - Write
  - Grep
  - Glob
  - AskUserQuestion
---

# Pracht Audit A11y

Renders each route in a real browser and runs axe-core on the result. The
audit is read-only for the project: the runner, its dependencies, and the raw
report live in a temp directory, never in `package.json` or the repo.

Baseline (`client.accessibleNavigation`, default `true`): on `hydration:
"full"` routes, a client navigation to a new pathname moves focus (to
`[autofocus]` or the page top, unless the app moved it) and announces the
title, first heading, or path. Everything else is the app's own markup.

MCP: if `pracht dev-mcp` is registered, prefer its `inspect_*`, `doctor`, and `verify` tools to the CLI.

## Step 1: Enumerate routes

```bash
pracht inspect routes --json   # routes[].path/render/hydrationEffective, trailingSlash, notFound
grep -n "base\|accessibleNavigation" vite.config.ts
```

Build the concrete URL list:

| Route shape | URL |
| --- | --- |
| Static path | Vite `base` (without trailing `/`) + path |
| `:param` or `*` segment | Ask the user once for example values; if they decline, record the route as skipped |
| `trailingSlash: "always"` | Append `/` to every non-root path; `"never"`: strip it |
| Behind auth | Needs a logged-in state (Step 3 `STORAGE_STATE`); without one, record as skipped |

Also audit one unknown URL (`/__a11y-missing`) to cover the not-found page.

## Step 2: Serve the production build

| Adapter | Command (background) |
| --- | --- |
| Node, Cloudflare, static | `env PORT=$PORT pracht preview` |
| Netlify | `pracht build && netlify dev --port $PORT` |
| Vercel, or a `BASE_URL` from the user | None: audit the user's deployed (preview) URL and skip the server steps |

```bash
PORT=4173; while lsof -ti tcp:$PORT > /dev/null; do PORT=$((PORT + 1)); done; echo "PORT=$PORT"
nohup env PORT=$PORT pracht preview > /tmp/pracht-a11y-server.log 2>&1 & # Netlify: table command
for i in $(seq 120); do
  curl -s -m 2 -o /dev/null http://localhost:$PORT/ && break
  kill -0 $! 2> /dev/null || break
  sleep 1
done
curl -s -m 2 -o /dev/null http://localhost:$PORT/ || { echo "server not ready"; tail -40 /tmp/pracht-a11y-server.log; }
```

The port was free, so what answers is this server. "server not ready": report
the log and stop.

## Step 3: Prepare the runner (temp dir)

```bash
mkdir -p /tmp/pracht-a11y && chmod 700 /tmp/pracht-a11y && cd /tmp/pracht-a11y
[ -f package.json ] || npm init -y > /dev/null
npm i --silent playwright @axe-core/playwright
npx playwright install chromium   # no-op when already cached
```

Write `/tmp/pracht-a11y/audit.mjs`:

```js
import AxeBuilder from "@axe-core/playwright";
import { chromium } from "playwright";
import { writeFileSync } from "node:fs";

const BASE = process.env.BASE_URL.replace(/\/$/, "");
const ROUTES = JSON.parse(process.env.ROUTES); // Step 1 paths, base included
const audited = [];
const skipped = [];

const browser = await chromium.launch();
try {
  const context = await browser.newContext({ storageState: process.env.STORAGE_STATE });
  const page = await context.newPage();
  for (const path of ROUTES) {
    try {
      const response = await page.goto(BASE + path, { waitUntil: "load" });
      const idle = await page.waitForLoadState("networkidle", { timeout: 5000 }).then(() => true, () => false);
      const want = new URL(BASE + path);
      const got = new URL(page.url());
      const status = response?.status() ?? 0;
      if (got.origin + got.pathname !== want.origin + want.pathname) {
        skipped.push({ path, reason: `redirected to ${got.href}` });
      } else if (status >= 400 && !path.endsWith("/__a11y-missing")) {
        skipped.push({ path, reason: `HTTP ${status}` });
      } else {
        const { violations } = await new AxeBuilder({ page })
          .withTags(["wcag2a", "wcag2aa", "wcag21aa", "best-practice"])
          .analyze();
        audited.push({ path, status, idle, violations });
      }
    } catch (error) {
      skipped.push({ path, reason: String(error).split("\n")[0] });
    }
  }
} finally {
  await browser.close();
}
const out = process.env.OUT ?? `report-${Date.now()}.json`;
writeFileSync(out, JSON.stringify({ audited, skipped }, null, 2));
console.log(`${audited.length} audited, ${skipped.length} skipped → /tmp/pracht-a11y/${out}`);
```

For routes behind auth, ask the user to log in once in a recorded browser,
then add `STORAGE_STATE=/tmp/pracht-a11y/auth.json` to the run:

```bash
cd /tmp/pracht-a11y && npx playwright codegen --save-storage auth.json http://localhost:$PORT/login
```

## Step 4: Run, then clean up

```bash
cd /tmp/pracht-a11y && BASE_URL=http://localhost:$PORT ROUTES='["/","/about","/__a11y-missing"]' node audit.mjs
lsof -ti tcp:$PORT | xargs kill; rm -f /tmp/pracht-a11y/auth.json
```

Use Step 2's port or the user's `BASE_URL` (then nothing to kill). Clean up on
every path, even when the runner fails; keep a user-supplied `STORAGE_STATE`.

## Step 5: Report

Severity: axe `critical`/`serious` → `error`, `moderate` → `warn`, `minor` →
`info`; keep the axe impact as a secondary column. Group by rule first: one
rule across many routes usually points at one shared component. List entries
with `idle: false` under Coverage as scanned before the page settled.

```
## Coverage
Audited 12 of 14 URLs. Skipped: /account (redirected to /login), /blog/:slug (no example given).

## By rule
| Severity | axe impact | Rule | Count | Routes | Likely source |
| --- | --- | --- | --- | --- | --- |
| error | serious | color-contrast | 12 | 8 | src/components/Button.tsx |
| error | critical | image-alt | 5 | 3 | <img> in src/shells/marketing.tsx |

## By route
| Route | error | warn | info |
| --- | --- | --- | --- |
| / | 1 | 2 | 0 |

## Detail
[per route: rule, selector, axe help URL]
```

Locate each likely source by grepping `src/` for the selector's classes or
text. For the top three rules, include a proposed fix in the report
(do not edit files):

| Rule | Proposal |
| --- | --- |
| `color-contrast` | A passing pair from the existing CSS variables |
| `image-alt` | A description, or `alt=""` if decorative |
| `landmark-one-main` | Shells render exactly one `<main>` |
| `label` | A `<label>` by `for`/`id` or wrapping |

If `vite.config.ts` sets `client: { accessibleNavigation: false }`, add a
`warn` that the app must move focus and announce page changes itself, and
check `src/` for code that does.

## Rules

1. Audit the production build unless the user cannot build (then `pracht
   dev`); say which was used.
2. WCAG 2.1 AA + best-practice tags by default; ask before narrowing.
3. A redirected, error-status, or failed URL is "skipped", never credited
   with the page it landed on.

$ARGUMENTS
