---
title: Service worker
lead: "Add src/service-worker.ts: pracht build bundles it, registers it from every page, and hands it the files to precache."
---

## Add a service worker

Create `src/service-worker.ts`. The file existing is what switches the feature on:

```ts [src/service-worker.ts]
import * as manifest from "virtual:pracht/service-worker";
import { serveOffline } from "@pracht/core/service-worker";

serveOffline(manifest);
```

`pracht build` bundles it to one script, `dist/client/service-worker.js`, and reports what it was given:

```sh
Service worker → dist/client/service-worker.js (38 build file(s), 5 public file(s), 7 page(s))
```

Every page pracht renders registers the worker after it has loaded. Pages that ship no JavaScript, such as `hydration: "none"` routes, load one small script that does only that.

The worker needs HTTPS, or `localhost`. `pracht dev` does not run it: build the app and run or preview the output to try it.

## What works offline

`serveOffline()` decides what to keep by where a response came from:

| Request | Online | Offline |
| --- | --- | --- |
| Build output: scripts, stylesheets, imported assets | From the cache | From the cache |
| Files from `public/` | From the cache | From the cache |
| Prerendered pages (SSG and ISG) | From the network | The copy kept at the last visit |
| SSR and SPA pages, API routes, route data | From the network | Fails, or the `fallback` page for a navigation |

Build output and public files are downloaded when the worker installs. The worker installs only once it holds every build file; a public file the host does not serve is skipped and stays on the network.

A prerendered page is kept when it is visited, and updated on each later visit. The worker does not control the page that first registered it, so pages are kept from the next page load on. Set `precachePages` to have them from the start.

Request-time pages are never stored, so a page rendered for one visitor cannot be read from the cache by the next person on the device. A prerendered page is not stored either when its response says `Cache-Control: private` or `no-store`, or varies by cookie.

Client-side navigation needs the server for route data. Offline, a link click falls back to loading the stored document.

## Options

```ts [src/service-worker.ts]
serveOffline(manifest, {
  precachePages: true,
  fallback: "/offline",
});
```

| Option | Default | Description |
| --- | --- | --- |
| `precachePages` | `false` | Download every prerendered page when the worker installs, so pages work offline before they are visited |
| `fallback` | *(none)* | A prerendered page to answer a navigation with when the network fails and the requested page is not stored. Include the deploy base: `` `${base}offline` `` |

Turn `precachePages` on for a site with a handful of pages. On a site with thousands, every visitor would download all of them.

The fallback is shown in place, at the URL that was requested. Use root-relative links and assets in it, because a relative one resolves against that URL.

## Choose what is precached

`virtual:pracht/service-worker` exports the lists, and `serveOffline()` takes them as plain arrays. Filter them to keep large files out:

```ts [src/service-worker.ts]
import { build, files, prerendered, version } from "virtual:pracht/service-worker";
import { serveOffline } from "@pracht/core/service-worker";

serveOffline({
  version,
  build: build.filter((url) => /\.(js|css|woff2)$/.test(url)),
  files: files.filter((url) => !url.endsWith(".mp4")),
  prerendered: prerendered.filter((url) => !url.startsWith("/blog/")),
});
```

| Export | Contents |
| --- | --- |
| `version` | The build id. Different for every build |
| `base` | The directory the worker is served from, such as `"/"` or `"/docs/"` |
| `build` | URLs of the build's scripts, stylesheets, and imported assets: every one has a content hash in its name |
| `files` | URLs of the files in `public/`, and of any build output named without a content hash |
| `prerendered` | URLs of the SSG and ISG pages |

Every URL carries the deploy base. Host configuration files such as `_headers` and `_redirects`, and dotfiles other than `.well-known`, are left out of `files`.

A page is kept only when the worker holds every script and stylesheet its HTML loads from your origin. A page that loads one from an API route, or with a query string such as `/app.css?v=2`, is not kept, and neither is one whose chunks you filter out of `build`.

With a CDN `base`, build output is served from another origin and the worker leaves it to the browser. Pages are still kept.

## Write your own worker

The file is yours. Add listeners next to `serveOffline()`, or leave the helper out and use the lists directly:

```ts [src/service-worker.ts]
/// <reference lib="webworker" />
import * as manifest from "virtual:pracht/service-worker";
import { serveOffline } from "@pracht/core/service-worker";

declare const self: ServiceWorkerGlobalScope;

// Registered first, so it answers before serveOffline() is asked.
self.addEventListener("fetch", (event) => {
  if (new URL(event.request.url).pathname === "/api/health") {
    event.respondWith(fetch(event.request).catch(() => Response.json({ ok: false })));
  }
});

serveOffline(manifest);
```

`serveOffline()` answers only the requests in the table above and leaves the rest to later listeners and the browser.

The worker is bundled on its own, with your Vite aliases, `define` values, and environment variables. Your other Vite plugins do not run on it, and it cannot import stylesheets or anything else Vite emits as a separate file. Like client code, it may only read `PRACHT_PUBLIC_` environment variables.

Add `@pracht/vite-plugin/virtual` to `compilerOptions.types` for the types of `virtual:pracht/service-worker`.

## Configuration

```ts [vite.config.ts]
pracht({
  serviceWorker: {
    file: "/src/worker/main.ts",
    register: false,
  },
});
```

| Option | Default | Description |
| --- | --- | --- |
| `serviceWorker.file` | `"/src/service-worker.ts"` | The worker's source. Also found as `.js`, `.mts`, or `.mjs` |
| `serviceWorker.register` | `true` | Register the worker from every page. Set `false` to call `navigator.serviceWorker.register()` yourself; call `registration.update()` on page load too, because a browser can put off its own check while other tabs are open |
| `serviceWorker: false` | | Ignore the file and build no worker |
| `serviceWorker: "remove"` | | Build a worker that unregisters itself. See [Remove the worker](#remove-the-worker) |

The worker is served at `/service-worker.js`, or under the deploy base when Vite's `base` is a path. A file named `service-worker.js` in `public/` fails the build, because the two would be written to the same place.

## Change the worker over time

Every `pracht build` produces a new worker, whether or not you edited the file: the build id is part of it. Deploying is how a change ships. There is nothing to version by hand and no cache to migrate, because each build fills a cache of its own and the previous one is deleted when the new worker takes over.

What you choose is when open tabs switch to the new worker:

| Strategy | What visitors get |
| --- | --- |
| Wait (the default) | The new worker installs next to the old one and takes over once every tab of the site is closed. Pages come from the network in the meantime, so content is current |
| Take over at once | The new worker replaces the old one in open tabs as soon as it has installed |
| Ask the visitor | The new worker waits until the page tells it to switch, for example from an "Update available" button |

Installing a new build downloads only the files that changed. Unchanged ones have the same hashed URL and come from the browser's HTTP cache. A file whose name has no content hash, such as one in `public/`, is never taken from that cache: the worker downloads it again for every build.

A new worker is installed by the first page of the new build a visitor loads. Each page carries its build id, and registers the worker of its own build when the installed one is older. A page from the same build does nothing, so there is no extra request per page view. A tab that is never reloaded gets the new worker when the browser next checks on its own, at least once a day.

`pracht build` warns when a script or stylesheet is named without a content hash, which happens when Vite's `entryFileNames`, `chunkFileNames`, or `assetFileNames` drop `[hash]`. The worker handles those files, but browsers without one keep an old copy for as long as the host lets them cache it.

### Take over at once

```ts [src/service-worker.ts]
/// <reference lib="webworker" />
import * as manifest from "virtual:pracht/service-worker";
import { serveOffline } from "@pracht/core/service-worker";

declare const self: ServiceWorkerGlobalScope;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

serveOffline(manifest);
```

An open tab keeps running the JavaScript it loaded, now served by a worker from a newer build. Use this when being on the latest worker matters more than a tab staying on one build.

### Ask the visitor

The worker switches when a page asks it to:

```ts [src/service-worker.ts]
self.addEventListener("message", (event) => {
  if (event.data === "activate-update") self.skipWaiting();
});
```

The page finds a worker that is waiting and reloads once it has taken over. Call this from an effect in a client component or an island:

```ts
export async function watchForUpdate(prompt: (activate: () => void) => void) {
  const registration = await navigator.serviceWorker.ready;
  navigator.serviceWorker.addEventListener("controllerchange", () => location.reload());

  const offer = (worker: ServiceWorker) => prompt(() => worker.postMessage("activate-update"));

  if (registration.waiting) offer(registration.waiting);
  registration.addEventListener("updatefound", () => {
    const worker = registration.installing;
    worker?.addEventListener("statechange", () => {
      if (worker.state === "installed" && navigator.serviceWorker.controller) offer(worker);
    });
  });
}
```

`prompt` is yours: show a button, and call `activate` when it is pressed.

### Caches of your own

`serveOffline()` only manages its own cache. A cache you open yourself stays until you delete it, across every build. Name it with `version` and clean up when the worker takes over:

```ts [src/service-worker.ts]
const APP_CACHE = `app-${manifest.version}`;

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((names) =>
      Promise.all(
        names
          .filter((name) => name.startsWith("app-") && name !== APP_CACHE)
          .map((name) => caches.delete(name)),
      ),
    ),
  );
});
```

### Try a change before it ships

Build, then run or preview the output, and open DevTools → Application → Service workers. A new build shows up as a second worker, "waiting to activate", until you close the site's other tabs or press "skipWaiting". Stop the server to see what the site does offline.

### Remove the worker

Deleting the file does not remove the worker from browsers that already installed it: they keep running the last version they downloaded, and keep answering `public/` files from its cache. Tell the build to remove it instead:

```ts [vite.config.ts]
pracht({ serviceWorker: "remove" });
```

The build then writes a worker that takes over, deletes the caches `serveOffline()` made, and unregisters. Pages stop registering a worker, and a page that still has one asks the browser to fetch the removal right away, so a visitor's next page load is enough. You can delete `src/service-worker.ts` in the same change.

Keep the option for as long as visitors with the old worker may come back, then delete it. This is also how to undo a worker that misbehaves, and what to do before changing Vite's `base`: the worker lives at the old base, and a worker at the new one does not replace it.
