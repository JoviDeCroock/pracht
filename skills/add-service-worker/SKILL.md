---
name: add-service-worker
version: 1.1.1
description: |
  Add, change, or remove a pracht service worker (`src/service-worker.ts` with
  `serveOffline()`): offline pages, precaching, an offline fallback, and how
  updates reach open tabs.
  Use for "make my app work offline", "add a service worker", "add PWA
  support", "precache my assets", "my users see the old version", "remove my
  service worker".
allowed-tools:
  - Bash
  - Read
  - Edit
  - Write
  - Grep
  - Glob
  - AskUserQuestion
---

# Pracht Add Service Worker

`pracht build` bundles the worker source to `/service-worker.js` and
registers it from every page
(<https://pracht.resynapse.dev/docs/service-worker>); the source file existing
is the switch. Test only builds: `pracht dev` serves a script at the worker URL
that unregisters it.

MCP: if `pracht dev-mcp` is registered, prefer its `inspect_*` and `verify` tools to the CLI.

## Step 1: Read the current state

```bash
pracht inspect routes --json   # render mode per route
ls src/service-worker.{ts,js,mts,mjs} public/service-worker.js 2>/dev/null
grep -n "serviceWorker" vite.config.ts
grep -rn "serviceWorker.register\|navigator.serviceWorker" src public
```

| Finding | Do |
| --- | --- |
| `serviceWorker: { file: "..." }` in `pracht()` options | That file is the worker; edit it, not `src/service-worker.ts` |
| `src/service-worker.{ts,js,mts,mjs}` exists | Edit it; merge new options into the existing `serveOffline()` call, never overwrite |
| `serviceWorker: false` | Worker is off on purpose; ask before removing the option |
| `serviceWorker: "remove"` | A removal is in progress; ask before re-enabling (returning visitors still get the removal worker until then) |
| `serviceWorker: { register: false }` | The app registers by hand; keep its call and do not add another |
| `public/service-worker.js` exists | The build fails with both. Ask; default to moving its logic into `src/service-worker.ts` (Step 2 `fetch` listener row), else set `serviceWorker: false` |
| Another `register()` call for a different script | Show it and its scope; remove it only after the user confirms the pracht worker should take over that scope |
| Vite `base` is a path (`/docs/`) | Worker is `/docs/service-worker.js`; build every URL from `manifest.base` |

Then decide the task and preview command:

| User wants | Go to |
| --- | --- |
| Offline support / precaching | Step 2 → 3, then Step 4 only if they named an update behaviour |
| Change when new builds reach open tabs | Step 4 |
| Remove the worker | Step 5 |

| Adapter | Serve the build with |
| --- | --- |
| Node, Cloudflare, static | `pracht preview` |
| Netlify | `pracht build && netlify dev` |
| Vercel | `pracht build && vercel dev` |

## Step 2: Create or extend the worker

```typescript
// src/service-worker.ts
import * as manifest from "virtual:pracht/service-worker";
import { serveOffline } from "@pracht/core/service-worker";

serveOffline(manifest);
```

That precaches build output and `public/` files, and stores each prerendered
page on a full document load without a query string. Add options only when
asked:

| Want | Change |
| --- | --- |
| Pages available before they are visited | `serveOffline(manifest, { precachePages: true })`; small sites only, every visitor downloads every page |
| A page for everything not stored | `{ fallback: \`${manifest.base}offline\` }` plus a `render: "ssg"` route at `/offline` with root-relative links |
| Keep large files out | `{ ...manifest, files: manifest.files.filter((url) => !url.endsWith(".mp4")) }` |
| Answer some requests yourself | A `fetch` listener registered **before** `serveOffline()` |

Types: add `"@pracht/vite-plugin/virtual"` to `compilerOptions.types`. A worker
that touches `self` adds `/// <reference lib="webworker" />` and
`declare const self: ServiceWorkerGlobalScope;`, and must be a module (an
`import` or `export {};`).

## Step 3: Build and verify

```bash
pracht build
```

The log must contain `Service worker → dist/client/service-worker.js (N build
file(s), N public file(s), N page(s))`. The page count is the authoritative
list of pages that can work offline (`ssg`, `isg`, and on the static adapter
`spa` shells). `0` pages: tell the user no page loads offline and point at
`/tune-render-mode`. A "no content hash" warning means restoring `[hash]` in
Vite's output file names.

Serve the build in the background on a port `lsof -ti tcp:<port>` shows free
(`PORT=<port> pracht preview`, `netlify dev --port`, `vercel dev --listen`).
Stop it with `lsof -ti tcp:<port> | xargs kill`: the port was free, so that
hits only this server and its children. Below, `localhost:3000` stands for
that origin plus the Vite base. `curl -sI localhost:3000/service-worker.js`
must be `200` with a JavaScript `content-type`.

Browser check, in its own directory (Node resolves `playwright` beside the
script):

```bash
mkdir -p /tmp/pracht-sw && rm -rf /tmp/pracht-sw/profile
(cd /tmp/pracht-sw && { [ -f package.json ] || npm init -y > /dev/null; } \
  && npm i --silent playwright && npx playwright install chromium)
```

```js
// /tmp/pracht-sw/sw-check.mjs <warm|offline|removed> <page URL>
import { chromium } from "playwright";
const [phase, url] = process.argv.slice(2);
const context = await chromium.launchPersistentContext(new URL("./profile", import.meta.url).pathname);
const tab = context.pages()[0] ?? (await context.newPage());
const response = await tab.goto(url).catch((error) => error);
const workers = () => navigator.serviceWorker.getRegistration().then((r) => [r?.active?.scriptURL, r?.waiting?.scriptURL]);
if (phase === "warm") {
  await tab.evaluate(() => navigator.serviceWorker.ready);
  await tab.reload(); // the first load is never controlled; this one stores the page
  const v = await tab.evaluate(() => document.querySelector('meta[name="pracht-service-worker"]')?.content);
  const { origin, pathname } = new URL(url);
  const key = origin + (pathname.replace(/\/+$/, "") || "/");
  await tab.waitForFunction((k) => caches.match(k).then(Boolean), key, { timeout: 10_000 });
  await tab.waitForFunction((v) => navigator.serviceWorker.getRegistration().then((r) => !r?.installing && [r?.active, r?.waiting].some((w) => w?.scriptURL.endsWith(`v=${v}`))), v, { timeout: 10_000 });
  console.log("stored", key, "active/waiting:", await tab.evaluate(workers));
} else if (phase === "offline") {
  console.log(response instanceof Error ? `FAILED ${response.message}` : `${response.status()} ${tab.url()} ${await tab.title()}`);
} else {
  await tab.reload();
  await tab.waitForFunction(() => navigator.serviceWorker.getRegistrations().then((r) => r.length === 0), null, { timeout: 10_000 });
  console.log("unregistered; caches:", await tab.evaluate(() => caches.keys()));
}
await context.close();
```

1. `node /tmp/pracht-sw/sw-check.mjs warm http://localhost:3000/<prerendered
   page>` prints `stored`. A timeout means the page was not kept: not a 200
   HTML answer, `cache-control: no-store`/`private`, `Vary` on `Cookie`,
   `Authorization`, or `*`, or it loads a script or stylesheet the worker does
   not hold (filtered out, from an API route, or with a query string).
2. Stop the server.
3. `offline` on the same URL prints `200` and the page title.
4. With a `fallback`: `offline` on an unstored URL (`/__sw-missing`) prints
   the fallback's title with the requested URL unchanged.

Without a browser, give the user these steps for DevTools → Application →
Service workers and report the offline check as not run.

## Step 4: Update strategy

A new build's worker installs on the first page load of that build, with its
own cache. What differs is when open tabs switch; ask if the user has not said:

| Strategy | Code | Trade-off |
| --- | --- | --- |
| Wait (default) | nothing | Open tabs keep their build until every tab closes; pages still come from the network |
| Take over at once | `self.skipWaiting()` in `install`, `self.clients.claim()` in `activate` | Open tabs get the new worker while running old JavaScript |
| Ask the visitor | Worker: a `message` listener calling `self.skipWaiting()`. Page (client component or island, never a loader): post the message, reload on `controllerchange` | Most code; the visitor decides |

Page code for the third row:
<https://pracht.resynapse.dev/docs/service-worker#ask-the-visitor>. Caches the
app opens itself are not pracht's: name them with `manifest.version` and
delete old ones in `activate`.

Verify: `warm` against build 1, then rebuild, restart, and `warm` again with
the same profile. It waits for the new build's `?v=` worker; "Take over" prints
it as active, "Wait" as waiting beside the old active one.

## Step 5: Remove a worker

Never just delete the worker source: installed workers keep running and keep
answering `public/` files from their cache. Set the removal mode; the source
can be deleted in the same change:

```typescript
// vite.config.ts
pracht({ serviceWorker: "remove" });
```

The build log says `Service worker removal → dist/client/service-worker.js`.
That worker deletes its scope's `serveOffline()` caches and unregisters. Keep the
option while returning visitors may still have the old worker. It is also the
undo for a misbehaving worker, and must precede a change of Vite's `base` (a
worker at the new base does not replace the old one).

Verify: `warm` against the old build first, then build with `"remove"`,
restart, and run `removed` on the same URL and profile: it prints
`unregistered` and no `pracht:` cache remains.

Finish every branch: stop the server; if a route was added, run `pracht
typegen` when `src/pracht.d.ts` exists and `pracht plan --write` when
`.pracht/app-graph.json` exists; then `pracht verify --json`.

## Rules

1. Never store request-time responses (SSR pages, API responses, anything
   behind a session) from a custom `fetch` listener unless the user asks for
   exactly that: the next person on the device can read it.
2. Never add `skipWaiting()` silently.

$ARGUMENTS
