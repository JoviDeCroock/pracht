# Service worker

Contributor reference for the service worker build, registration, and the
`serveOffline()` helper. The user-facing page is
`examples/docs/src/routes/docs/service-worker.md`.

## Shape

The worker is the app's own file. Pracht contributes three things around it:

1. **A build** that bundles `src/service-worker.ts` to
   `dist/client/service-worker.js`.
2. **A data module**, `virtual:pracht/service-worker`, with the finished
   build's file lists.
3. **Registration** from every page.

`serveOffline()` (`@pracht/core/service-worker`) is the stock behaviour for the
file. Nothing else in the framework depends on it.

The feature is switched on by the file existing, like `src/islands/`. An app
without it must not change by a byte: no extra client input, no registration
snippet, no server-module import, no document script. Tests pin each of those
(`plugin-service-worker.test.ts`, `service-worker-document.test.ts`).

## Build

`pracht build` runs the worker build last among the writers of `dist/client`:
after prerendering, Markdown files, `llms.txt`, OpenAPI artifacts, and static
export artifacts, and before `relocateClientManifest()` and the adapter's
`finalizeBuild`. The lists describe a finished directory, and the adapter
copies or uploads a directory that already contains the worker.

| Piece | Where |
| --- | --- |
| Sorting `dist/client` into lists | `packages/cli/src/service-worker-manifest.ts` |
| The worker's Vite build | `createServiceWorkerBuild()` in `packages/vite-plugin/src/plugin-service-worker.ts` |
| Hand-off between the two | `api.pracht.serviceWorker()` on the `pracht` plugin, read by the CLI from the **client** build's resolved plugins |

### Why a build of its own

A worker is one classic script at a fixed URL: no hash in its name, no chunks
beside it. It cannot be another input of the client build, whose output is
hashed ES modules behind the vendor chunk split.

The build runs with `configFile: false` and takes from the client build's
resolved config only what decides how the source is read: `root`, `base`,
`mode`, `envDir`, `envPrefix`, `define`, `resolve.alias`, `build.minify`,
`build.target`. The app's plugins are not run again — content, OpenAPI, and
image plugins emit client output, and running them a second time would write
it a second time. The env-safety plugin is added explicitly, because the
worker is a public script like any client chunk.

Two things fail the build rather than produce a worker that breaks at runtime:

- a stylesheet import (Vite would bundle it as code that appends a `<style>`
  element, and a worker has no document);
- anything emitted beside the script (the lists were collected before the
  build ran, so no page or precache list would know the file).

### Version skew

Only a `pracht build` that goes on to bundle the worker may ship pages that
register one. The CLI sets `PRACHT_SERVICE_WORKER_ENV` for the duration of the
build; `registersServiceWorker()` requires it. A newer plugin under an older
CLI (or a bare `vite build`) therefore builds no registration and warns.

### The lists

`collectServiceWorkerManifest()` walks the finished `dist/client`:

| List | Contents |
| --- | --- |
| `build` | Build output **named with a content hash**: files the client Vite manifest and the page CSS manifest name, plus everything else under `build.assetsDir` when it is not the output root. `.map` files excluded |
| `files` | Build output named without a content hash, and files Vite copied from the public directory, minus `_headers`, `_redirects`, `_routes.json`, `_worker.js`, and dotfiles other than `.well-known` |
| `prerendered` | URLs of every prerendered page, SSG and ISG, including ISG pages a platform renders on demand |

Everything else in the directory is deliberately in no list: route-state JSON,
`.md` files, `llms.txt`, OpenAPI output, the manifests adapters read.

URLs carry the deploy base and are written with `URL`'s own path encoding, so
the worker can compare them to `request.url` as strings. With a CDN base
(`https://cdn.example/`), `build` and `files` are absolute URLs on the CDN,
which `serveOffline()` drops (it only answers its own origin), and pages and
the worker itself stay on the site root.

The two file lists are split by one property: whether a URL can ever serve
different bytes. Only `build` may be taken from a cache. Which files are
content-hashed is recorded, not guessed: `createHashedOutputPlugin()` runs in
the client and the server build and, for every output, checks the file-name
pattern that produced it (`entryFileNames`, `chunkFileNames`,
`assetFileNames`, called when it is a function) for a `[hash]` placeholder and
checks that the name fits the pattern, so a file emitted under a fixed name
counts as unhashed. The CLI reads both sets through
`api.pracht.hashedOutputFiles()`; a file in neither goes to `files`, and with
a plugin that predates the tracking everything does.

`pracht build` also warns when a client script or stylesheet is unhashed
(`findUnhashedBuildFiles()`), worker or not: adapters send `/assets/` as
immutable for a year, so browsers keep the old copy. It was a tophat of
exactly that — a stable `assets/full.js`, immutable, two deploys — that showed
the HTTP cache answering with the first build's bytes while the worker's cache
for the second build held the second build's.

## Registration

A registration snippet (`createServiceWorkerRegisterSource()`) is appended to
the generated client entry and the islands bootstrap. Documents that load
neither — `hydration: "none"`, and islands pages that render no island — get
`virtual:pracht/service-worker-register` as an external module script, an
extra client input whose hashed URL the generated server module passes to
`setServiceWorkerRegisterEntryUrl()`. `buildHtmlDocumentParts()` emits it only
when the document has no `clientEntryUrl`, which covers page, error, and
prerendered documents in one place.

It is external, never inline, for the same reason the server-island swap
script is: `script-src 'self'` has to cover it on cached documents that cannot
carry a nonce.

Registration waits for `load` and swallows a refused registration (private
browsing, an insecure origin).

### Versioned registration

Updates do not wait for the browser to look for a new worker. Chromium put
its navigation-triggered check off for as long as an older tab of the site
stayed open, across several page loads (see "Removal"), and calling
`update()` on every load would add a request for the worker script to each
page view. Instead:

- documents carry the build id (`<meta name="pracht-service-worker">`, set
  through `setServiceWorkerRegisterEntryUrl(url, version)`), because the
  document is what changes with every build — the client entry stays
  byte-identical across builds that did not change it;
- the registration code registers `service-worker.js?v=<build id>`, and reads
  the installed worker's build id back from its script URL;
- it registers only when the installed one is missing or older. A different
  script URL for the same scope makes `register()` install the new worker at
  once; the same URL is a no-op with no request.

Build ids sort by time (`createBuildId()`), so a page from an older build — a
stale document, a tab restored from history — leaves a newer worker alone
rather than registering backwards. `getRegistration()` also answers with a
parent scope's worker, so the code checks `registration.scope` before reading
a version from it. The query string is never part of a cache key: the worker
script is not in the lists.

`pracht dev` never registers. When the app has a worker file, the dev server
answers the worker URL with a script that retires a worker left by a
production preview on the same origin: it deletes that scope's `pracht:`
caches, unregisters, and reloads the pages it controlled. It touches no other
scope's caches.

## `serveOffline()` guarantees

The rules below are the reason the helper exists; each is covered in
`packages/framework/test/service-worker.test.ts`.

**Per-visitor responses are never stored.** Only navigations to URLs in
`prerendered` are stored. Route state, API routes, server islands, and
request-time pages are not intercepted at all — only `request.mode ===
"navigate"` and exact `build`/`files` URLs are. On top of the list, a document
is refused when it is not a `200` `text/html` response, when `Cache-Control`
says `private` or `no-store`, or when `Vary` names `*`, `Cookie`, or
`Authorization`. Install-time page downloads send no credentials. A visit with
a query string is not stored, so a crafted `?_data=1` navigation cannot
replace a page's copy.

**A stored page loads the code its markup names.** A document is stored only
if every same-origin executable `<script src>` and stylesheet/modulepreload
`<link>` in it is in `build`, or is in `files` and actually in the cache. A
reference with a query string is never held, so it disqualifies the page too.
This is what keeps a rolling deploy consistent: after build B is deployed,
build A's worker still controls open tabs and sees B's documents on the
network. Storing them would leave A answering offline with HTML whose hashed
scripts only B's cache holds. A keeps its own copy instead.

The check reads markup with regular expressions (`documentAssets()`): quoted
attributes, comments, `<base href>`, and non-executable script types are
handled; an import inside an inline module script, or a chunk an island loads
later, is not seen. It is a guard against build skew, not a proof that a page
is complete offline.

**Only content-hashed files come from a cache.** Each build's cache is filled
from scratch. `build` is requested with `cache: "default"`, the way a
`<script>` requests it, so an unchanged hashed file is answered by the HTTP
cache without a request. `files` and pages use `cache: "reload"`. An unhashed
file is never in `build` (see "The lists"), so no naming scheme can make the
worker store a previous build's bytes.

Two alternatives were tried and removed. Copying entries from the previous
build's Cache Storage served stale bytes for any URL that kept its name.
`cache: "no-cache"` for all build files is correct but re-downloaded the whole
build on every deploy with the Node adapter, which sends no validators for
`/assets/*`.

**A host's rewrite is not a file.** A `200 text/html` answer for a URL with
another extension than `.html` fails that download. A missing chunk answered
with an SPA shell would otherwise be served as the script for the build's
lifetime.

**The install is atomic for `build` only.** A missing `build` file fails the
install, so a half-cached build is never served. Public files, pages, and the
fallback are best effort: a host that does not serve one must not keep the
worker from installing.

**Storing never delays or replaces a response.** The page copy is written in
`event.waitUntil()`. A full disk, or a document that may not be kept, leaves
the network's answer untouched.

**Offline URLs resolve as they do online.** A stored page remembers the URL it
was served from (`x-pracht-page-url`). An offline navigation to another
spelling of the same page (`/guide` for `/guide/`) is redirected there, so
relative links in the document resolve the same way. A copy that arrived
through a redirect to a different page is answered in place.

**Stored bytes are the served bytes.** The page copy is written from the
response's `ArrayBuffer`; the text is decoded only to read its references.

**Caches are per scope.** The cache name is
`pracht:<encodeURIComponent(scope)>:<version>`. Two apps under different bases
on one origin never read or delete each other's, and the encoding keeps one
scope's prefix from being the start of another's.

The helper does not call `skipWaiting()` or `clients.claim()`. Taking over
open tabs changes which build answers a page mid-session, and that is the
app's call. The site page documents the three update strategies (wait, take
over, ask the visitor) as code the app adds next to `serveOffline()`.

## Removal (`serviceWorker: "remove"`)

Removal is a build mode, not a function the app's worker calls. `pracht build`
writes `createRemovalWorkerSource()` to `dist/client/service-worker.js`:
`skipWaiting()` on install, then on activate it deletes this scope's `pracht:`
caches and unregisters. It has no `fetch` listener and does not reload the
pages it still controls. The dev server serves the same script, plus the
reload, at the worker URL.

Pages change with it (`serviceWorkerPageMode()` returns `"retire"`): they
register nothing, and run
`getRegistration(scope).then((registration) => registration?.update())`
instead. Both halves were learned from a four-release tophat:

- A helper the app's own worker called (`removeServiceWorker()`, tried first)
  left pages registering the worker on every load: register, install,
  unregister, forever.
- Chromium put off its navigation-triggered update check for as long as an
  older tab of the site stayed open, across several page loads, and ran it one
  second after that tab closed. An explicit `update()` installed the removal
  worker at once. Removal is the one update that should not wait.

The mode needs no worker file, so deleting `src/service-worker.ts` and adding
the option is one change. Nothing detects a file that was deleted without it.

## Known limits

- Client-side navigation needs route state from the server. Offline, the
  router's network-error path falls back to a document load, which the worker
  answers.
- A second `runBuild()` in one process re-imports the first build's cached
  server entry (true of every build artifact, not only this one), so documents
  that need the standalone registration script may not get it. The CLI runs
  one build per process.
- Deleting the worker file without `serviceWorker: "remove"` leaves installed
  workers running; nothing detects it.
- A tab that is never reloaded only gets a new worker from the browser's own
  check. An app that registers the worker itself (`register: false`) does not
  get the versioned registration and should call `registration.update()`.
- The worker is not run in `pracht dev`.
