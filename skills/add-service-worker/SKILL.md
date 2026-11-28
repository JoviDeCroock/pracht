---
name: add-service-worker
version: 1.0.0
description: |
  Add or change a pracht service worker: `src/service-worker.ts`,
  `serveOffline()`, the `virtual:pracht/service-worker` precache lists, an
  offline fallback page, update strategy (wait, take over, or prompt), and
  removal with `serviceWorker: "remove"`.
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

`pracht build` bundles `src/service-worker.ts` to one script at
`/service-worker.js`, registers it from every page it renders, and hands it the
build's file lists (<https://pracht.resynapse.dev/docs/service-worker>). The
file existing is the switch. `pracht dev` never runs the worker, so every check
below is against a build.

## Step 1: Read the app before writing anything

MCP: if `pracht dev-mcp` is registered, prefer its `inspect_*` and `verify` tools to the CLI.

```bash
pracht inspect routes --json   # render mode per route
```

| Finding | Consequence |
| --- | --- |
| A route is `ssg` or `isg` | It can be kept for offline use |
| A route is `ssr` or `spa` | Never stored. Offline it fails, or shows the fallback page |
| Vite `base` is a path (`/docs/`) | The worker is `/docs/service-worker.js`; a `fallback` needs the base |
| Vite `base` is a CDN URL | Build output is on another origin and is not precached; pages still are |
| `pracht build` warns "no content hash in their name" | Restore `[hash]` in Vite's `entryFileNames`/`chunkFileNames`/`assetFileNames`. The worker re-downloads such files every build, but browsers without it keep old copies |
| `public/service-worker.js` exists | The build fails. Move its logic into `src/service-worker.ts`, or keep it and set `serviceWorker: false` |
| A hand-written worker is registered at another URL | Remove that `register()` call; the new registration replaces it for the same scope |

If no route is `ssg` or `isg`, say so before continuing: the worker will
precache assets but no page can load offline. `/tune-render-mode` decides
which routes could be prerendered.

## Step 2: Create the worker

```typescript
// src/service-worker.ts
import * as manifest from "virtual:pracht/service-worker";
import { serveOffline } from "@pracht/core/service-worker";

serveOffline(manifest);
```

That precaches build output and `public/` files, and keeps each prerendered
page once it has been visited. Add options only when the user asks for the
behaviour:

| Want | Change |
| --- | --- |
| Pages available before they are visited | `serveOffline(manifest, { precachePages: true })` — only for a small site; every visitor downloads every page |
| A page for everything that is not stored | `{ fallback: \`${manifest.base}offline\` }` and a `render: "ssg"` route at `/offline` using root-relative links |
| Keep large files out | Pass filtered lists: `{ ...manifest, files: manifest.files.filter((url) => !url.endsWith(".mp4")) }` |
| Answer some requests yourself | A `fetch` listener registered **before** `serveOffline()` |

For types, `compilerOptions.types` needs `"@pracht/vite-plugin/virtual"`. A
worker that touches `self` starts with:

```typescript
/// <reference lib="webworker" />
declare const self: ServiceWorkerGlobalScope;
```

The file must be a module for that `declare` to compile: it needs an `import`,
or `export {};`.

Constraints the build enforces, with an error naming the cause: the worker
cannot import a stylesheet or anything Vite emits as a separate file, and it
may only read `PRACHT_PUBLIC_` environment variables. Vite aliases and `define`
apply; the app's other Vite plugins do not run on it.

## Step 3: Build and verify

```bash
pracht build
```

The build log must contain
`Service worker → dist/client/service-worker.js (N build file(s), N public file(s), N page(s))`.
A page count of `0` means nothing can be kept for offline use.

Then serve the build (`pracht preview`, or the adapter's own runtime) and check
in a browser, in this order:

1. Load a page. DevTools → Application → Service workers shows it activated.
2. Reload once. The first page that registers a worker is not controlled by it;
   pages are kept from the next load on.
3. Visit a prerendered page, stop the server, reload: the page still renders.
4. With a `fallback`, open an SSR route while the server is stopped: the
   fallback renders at the requested URL.

Stopping the server is the most faithful way to be offline: nothing answers,
for the page and for the worker alike.

A page that should be kept but is not usually loads a script or stylesheet the
worker does not hold: one filtered out of `build`, served by an API route, or
written with a query string (`/app.css?v=2`).

## Step 4: Choose how updates reach visitors

Every build is a new worker with its own cache; no cache migration is ever
needed for what `serveOffline()` stores. What differs is when open tabs switch.
Ask which the app wants if the user has not said.

| Strategy | Code | Trade-off |
| --- | --- | --- |
| Wait (default) | nothing | Open tabs keep the build they loaded until every tab is closed. Pages still come from the network, so content is current |
| Take over at once | `self.skipWaiting()` in `install`, `self.clients.claim()` in `activate` | Open tabs are served by the new worker while still running the old JavaScript |
| Ask the visitor | A `message` listener in the worker that calls `self.skipWaiting()`, and page code that posts the message and reloads on `controllerchange` | Most code; the visitor decides |

The page-side code for the third row is on the docs page under "Change the
worker over time". It runs in a client component or island, never in a loader.
A new worker is installed by the first page of the new build a visitor loads:
pages carry their build id and register the worker of their own build when the
installed one is older. Nothing has to be added for that.

Caches the app opens itself (`caches.open("app-data")`) are not pracht's: name
them with `manifest.version` and delete the old ones in an `activate` listener.

## Step 5: Removing a worker

Never just delete `src/service-worker.ts`. Browsers that installed the worker
keep running it and keep answering `public/` files from its cache. Set the
removal mode instead; the file can be deleted in the same change:

```typescript
// vite.config.ts
pracht({ serviceWorker: "remove" });
```

The build log then says `Service worker removal → dist/client/service-worker.js`.
That worker takes over, deletes the caches `serveOffline()` made for this
scope, and unregisters; pages register nothing and ask browsers to fetch it on
their next load. Leave the option in place for as long as returning visitors
may still have the old worker. It is also the undo for a misbehaving worker,
and the step to take before changing Vite's `base`, because a worker at the new
base does not replace the one at the old.

Finish with the standard gate:

```bash
pracht verify --json
```

## Rules

1. Never suggest storing request-time responses (SSR pages, API responses,
   anything behind a session) in a cache from a custom `fetch` listener without
   the user asking for exactly that: the next person on the device can read it.
2. Never add `skipWaiting()` silently. It changes which build answers an open
   tab; state the trade-off from Step 4.
3. Never test the worker with `pracht dev`. It serves a script at the worker
   URL that unregisters whatever a production preview left on that origin.
4. Keep `public/service-worker.js` and `src/service-worker.ts` mutually
   exclusive.
5. Do not hand-write registration unless `serviceWorker: { register: false }`
   is set in `vite.config.ts`; the default already registers on every page.

$ARGUMENTS
