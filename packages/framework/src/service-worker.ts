/**
 * Offline support for an app's service worker (`src/service-worker.ts`).
 *
 * The worker file is the app's own: `pracht build` bundles it and every page
 * registers it. `serveOffline()` is the stock behaviour for it, fed by the
 * lists `virtual:pracht/service-worker` exports.
 *
 * What is stored is decided by where a response came from, not by what was
 * visited:
 *
 * - `build` and `files` are downloaded when the worker installs and answered
 *   from the cache. A new build is a new cache, filled from scratch, so a
 *   stored file is only ever as old as the worker serving it. The worker
 *   installs only once every `build` file is stored; a `files` entry that
 *   cannot be downloaded is left to the network.
 * - `prerendered` pages are answered from the network, and a copy is kept for
 *   when the network fails. They were rendered at build time, so they hold
 *   nothing about the visitor — and a document that says otherwise
 *   (`Cache-Control: private`, `Vary: Cookie`) is not kept.
 * - Everything else — request-time pages, route state, API routes, other
 *   origins — is never stored and never answered here. A page rendered for
 *   one visitor must not outlive their session in a cache the next person on
 *   the device can read.
 */

/** The lists `virtual:pracht/service-worker` exports, or a filtered copy of them. */
export interface ServiceWorkerManifest {
  /**
   * Changes with every build. Names the cache, so a new build starts from an
   * empty one and the previous build's is deleted once the new worker takes
   * over.
   */
  version: string;
  /** Build output: scripts, stylesheets, and the assets they import. */
  build?: readonly string[];
  /** Files from the public directory. */
  files?: readonly string[];
  /** Pages rendered at build time. */
  prerendered?: readonly string[];
}

export interface ServeOfflineOptions {
  /**
   * Download every `prerendered` page when the worker installs, instead of
   * keeping each one once it has been visited. Defaults to `false`.
   */
  precachePages?: boolean;
  /**
   * Page to answer a navigation with when the network fails and no copy of
   * the requested page is stored. Downloaded when the worker installs.
   */
  fallback?: string;
}

// The service worker and DOM type libraries cannot share a program, so the
// handful of members used here are described structurally.
interface ExtendableEventLike {
  waitUntil(promise: Promise<unknown>): void;
}

interface FetchEventLike extends ExtendableEventLike {
  request: Request;
  /** Set when the app enabled navigation preload; resolves to nothing otherwise. */
  preloadResponse?: Promise<Response | undefined>;
  respondWith(response: Response | Promise<Response>): void;
}

interface ServiceWorkerScopeLike {
  location: { href: string; origin: string };
  registration?: { scope: string };
  addEventListener(
    type: "install" | "activate",
    listener: (event: ExtendableEventLike) => void,
  ): void;
  addEventListener(type: "fetch", listener: (event: FetchEventLike) => void): void;
}

/** Public files and pages downloaded at a time while the worker installs. */
const DOWNLOAD_CONCURRENCY = 6;

/**
 * Where a stored page was served from. A navigation to another spelling of
 * its URL (`/guide` for `/guide/`) is redirected there, as the server would,
 * so the document's relative links resolve the way they do online.
 */
const PAGE_URL_HEADER = "x-pracht-page-url";

/**
 * Precache the build's files and keep its prerendered pages available without
 * a network. Call it once, at the top level of `src/service-worker.ts`.
 *
 * It claims only the requests it can answer; a `fetch` listener added before
 * the call takes precedence, and one added after it sees everything this one
 * left alone.
 */
export function serveOffline(
  manifest: ServiceWorkerManifest,
  options: ServeOfflineOptions = {},
): void {
  const scope = self as unknown as ServiceWorkerScopeLike;
  const origin = scope.location.origin;
  const cachePrefix = scopeCachePrefix(scope);
  const cacheName = cachePrefix + manifest.version;

  // Only this origin's URLs can be answered for a visitor; a build served
  // from a CDN base keeps its assets out of the worker altogether.
  const sameOrigin = (urls: readonly string[] | undefined): string[] => {
    const result: string[] = [];
    for (const url of urls ?? []) {
      const resolved = new URL(url, scope.location.href);
      if (resolved.origin === origin && !resolved.search) result.push(fileKey(resolved));
    }
    return result;
  };

  const build = new Set(sameOrigin(manifest.build));
  const files = new Set(sameOrigin(manifest.files));
  // Keyed by `pageKey()`, which is how a navigation finds its page; the value
  // is the URL as the build listed it, which is the one to download. They
  // differ for the page at the deploy base: `/docs/` is the page, and `/docs`
  // is a URL outside the worker's scope.
  const pages = new Map(sameOrigin(manifest.prerendered).map((url) => [pageKey(url), url]));
  const fallbackUrl =
    options.fallback === undefined ? undefined : sameOrigin([options.fallback])[0];
  if (options.fallback !== undefined && fallbackUrl === undefined) {
    throw new Error(
      `[pracht] serveOffline({ fallback: ${JSON.stringify(options.fallback)} }) must be a page on ` +
        "this origin, without a query string.",
    );
  }
  const fallback = fallbackUrl === undefined ? undefined : pageKey(fallbackUrl);

  scope.addEventListener("install", (event) => {
    event.waitUntil(install());
  });

  scope.addEventListener("activate", (event) => {
    event.waitUntil(deleteOtherCaches());
  });

  scope.addEventListener("fetch", (event) => {
    const { request } = event;
    if (request.method !== "GET") return;
    // A stored response is the whole file; a range request wants part of it.
    if (request.headers.has("range")) return;

    const url = new URL(request.url);
    if (url.origin !== origin) return;

    if (!url.search) {
      const key = fileKey(url);
      if (build.has(key) || files.has(key)) {
        event.respondWith(fromCache(key, request));
        return;
      }
    }

    if (request.mode === "navigate") {
      event.respondWith(navigate(event, url));
    }
  });

  async function install(): Promise<void> {
    const cache = await caches.open(cacheName);

    // All or nothing: a worker that holds half of a build's chunks would
    // answer a page it cannot finish loading. Asked the way a page asks, so a
    // hashed file the previous build already downloaded comes from the HTTP
    // cache, and a file is exactly as fresh here as it is in a `<script>`.
    await Promise.all([...build].map((url) => downloadFile(cache, url, "default")));

    // Best effort: a public file or page the host does not serve must not
    // keep the worker from installing, and one missing here is simply
    // answered by the network.
    const queue: Array<() => Promise<void>> = [
      ...[...files].map((url) => () => downloadFile(cache, url, "reload")),
      ...(options.precachePages
        ? [...pages]
            .filter(([key]) => key !== fallback)
            .map(
              ([key, url]) =>
                () =>
                  downloadPage(cache, key, url),
            )
        : []),
    ];
    const worker = async (): Promise<void> => {
      for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
        await next().catch(() => undefined);
      }
    };
    await Promise.all([
      ...Array.from({ length: DOWNLOAD_CONCURRENCY }, worker),
      fallbackUrl === undefined || fallback === undefined
        ? undefined
        : downloadPage(cache, fallback, fallbackUrl).catch((error: unknown) => {
            // Not fatal — a site behind a login still gets its assets — but a
            // misspelled fallback should be findable.
            console.warn("[pracht] The offline fallback page was not stored.", error);
          }),
    ]);
  }

  /**
   * Pages are downloaded without cookies: a document only a signed-in visitor
   * can get is not one to keep for whoever uses the device next.
   */
  async function downloadPage(cache: Cache, key: string, url: string): Promise<void> {
    const response = await fetch(new Request(url, { cache: "reload", credentials: "omit" }));
    await storePage(cache, key, response);
  }

  /**
   * Keep `response` as the offline copy of a page, unless it is not one this
   * worker can serve: a document marked as belonging to one visitor, or one
   * whose scripts and stylesheets this worker does not hold. The second is
   * what a page rendered by a newer build looks like to the worker of the
   * previous one, and that page would load offline without its code.
   */
  async function storePage(cache: Cache, key: string, response: Response): Promise<void> {
    if (!isShareableDocument(response)) {
      throw new Error(`[pracht] ${response.url} is not a document the service worker may keep.`);
    }
    // Stored as the bytes that arrived, so a document in another encoding
    // than UTF-8 is not rewritten; the text is only read for its references.
    const bytes = await response.arrayBuffer();
    for (const reference of documentAssets(new TextDecoder().decode(bytes), response.url)) {
      if (reference.origin !== origin) continue;
      const assetKey = fileKey(reference);
      // A public file is only listed, not guaranteed: it has to be here.
      const held =
        !reference.search &&
        (build.has(assetKey) ||
          (files.has(assetKey) && (await cache.match(assetKey)) !== undefined));
      if (!held) {
        throw new Error(`[pracht] ${response.url} loads ${reference.href}, which is not stored.`);
      }
    }
    const headers = new Headers(response.headers);
    // The copy holds the decoded body, whatever the wire carried.
    headers.delete("content-encoding");
    headers.delete("content-length");
    headers.set(PAGE_URL_HEADER, response.url);
    await cache.put(key, new Response(bytes, { headers, status: 200 }));
  }

  async function deleteOtherCaches(): Promise<void> {
    const names = await caches.keys();
    await Promise.all(
      names
        .filter((name) => name.startsWith(cachePrefix) && name !== cacheName)
        .map((name) => caches.delete(name)),
    );
  }

  async function fromCache(key: string, request: Request): Promise<Response> {
    const cache = await caches.open(cacheName);
    // Storage can be evicted under pressure; the network still has the file.
    return (await cache.match(key)) ?? fetch(request);
  }

  async function navigate(event: FetchEventLike, url: URL): Promise<Response> {
    const key = pageKey(url.href);
    let response: Response;
    try {
      response = (await event.preloadResponse) ?? (await fetch(event.request));
    } catch (error) {
      const stored = await offlinePage(key, url);
      if (stored) return stored;
      throw error;
    }

    // Storing happens beside the response, never ahead of it: a full disk or
    // a page that may not be kept is no reason to withhold the document the
    // network just answered with.
    if (pages.has(key) && !url.search) {
      const copy = response.clone();
      event.waitUntil(
        caches
          .open(cacheName)
          .then((cache) => storePage(cache, key, copy))
          .catch(() => undefined),
      );
    }
    return response;
  }

  async function offlinePage(key: string, url: URL): Promise<Response | undefined> {
    const cache = await caches.open(cacheName);
    const stored = pages.has(key) || key === fallback ? await cache.match(key) : undefined;
    if (stored) {
      // Only between spellings of this page. A copy that arrived through a
      // redirect to some other page is answered in place: that page may not
      // be one the worker holds.
      const servedFrom = stored.headers.get(PAGE_URL_HEADER);
      if (
        servedFrom &&
        pageKey(servedFrom) === key &&
        new URL(servedFrom).pathname !== url.pathname
      ) {
        const canonical = new URL(servedFrom);
        canonical.search = url.search;
        return Response.redirect(canonical.href, 302);
      }
      return stored;
    }
    return fallback === undefined ? undefined : cache.match(fallback);
  }
}

/**
 * Cache Storage is shared by every app on the origin, so cache names carry the
 * worker's scope: two pracht apps under different bases keep separate caches
 * and never delete each other's. Encoded, so no scope's prefix is the start of
 * another's.
 */
function scopeCachePrefix(scope: ServiceWorkerScopeLike): string {
  return `pracht:${encodeURIComponent(scope.registration?.scope ?? scope.location.origin)}:`;
}

/** Percent-encodings compare equal in either case, so settle on one. */
function normalizePath(pathname: string): string {
  return pathname.replace(/%[0-9a-f]{2}/gi, (escape) => escape.toUpperCase());
}

/** A file's cache key: its URL without query or fragment. */
function fileKey(url: URL): string {
  return url.origin + normalizePath(url.pathname);
}

/**
 * One cache entry per page whichever way its URL is spelled: without the
 * query string, the fragment, or a trailing slash. A prerendered document is
 * the same for all of them.
 */
function pageKey(href: string): string {
  const url = new URL(href);
  const path = normalizePath(url.pathname).replace(/\/+$/, "");
  return url.origin + (path || "/");
}

async function downloadFile(cache: Cache, url: string, mode: RequestCache): Promise<void> {
  const response = await fetch(new Request(url, { cache: mode }));
  if (!response.ok) {
    throw new Error(`[pracht] The service worker could not download ${url} (${response.status}).`);
  }
  // A host that answers a missing file with its app shell (a single-page-app
  // rewrite, or a deploy that is still rolling out) says 200 for it. Stored,
  // that HTML would be served as the script for as long as this build lives.
  const extension = /\.([a-z0-9]+)$/i.exec(new URL(url).pathname)?.[1];
  if (isHtml(response) && extension !== undefined && !/^html?$/i.test(extension)) {
    throw new Error(`[pracht] ${url} was answered with an HTML document, not the file.`);
  }
  await cache.put(url, withoutRedirect(response));
}

function isHtml(response: Response): boolean {
  return /^text\/html\b/i.test(response.headers.get("content-type") ?? "");
}

/**
 * A document that can be kept for every visitor of this device: a plain 200
 * HTML page the server did not mark as private or as varying by who asked.
 */
function isShareableDocument(response: Response): boolean {
  if (response.status !== 200 || response.type !== "basic" || !isHtml(response)) return false;
  if (/\b(?:no-store|private)\b/i.test(response.headers.get("cache-control") ?? "")) return false;
  return !/(?:^|,)\s*(?:\*|cookie|authorization)\s*(?=,|$)/i.test(
    response.headers.get("vary") ?? "",
  );
}

/** `<script>` types a browser runs; any other `type` is data. */
const EXECUTABLE_SCRIPT = /^(?:|module|(?:text|application)\/(?:x-)?(?:java|ecma)script)$/i;

/**
 * The scripts and stylesheets a document loads, resolved the way the browser
 * resolves them. A reader of markup, not a parser: it knows quoted attributes,
 * comments, and `<base>`, which is what generated documents contain.
 */
function documentAssets(html: string, documentUrl: string): URL[] {
  const assets: URL[] = [];
  let baseUrl = documentUrl;
  const tags = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .matchAll(/<(script|link|base)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi);
  for (const [, name, attributes] of tags) {
    const attribute = (attributeName: string): string | undefined => {
      const match = new RegExp(
        `(?:^|\\s)${attributeName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
        "i",
      ).exec(attributes!);
      return (match?.[1] ?? match?.[2] ?? match?.[3])?.replace(/&amp;/g, "&");
    };
    const tag = name!.toLowerCase();
    let reference: string | undefined;
    if (tag === "script") {
      if (EXECUTABLE_SCRIPT.test(attribute("type")?.trim() ?? "")) reference = attribute("src");
    } else if (tag === "link") {
      if (/\b(?:stylesheet|modulepreload)\b/i.test(attribute("rel") ?? "")) {
        reference = attribute("href");
      }
    }
    try {
      if (tag === "base") {
        const href = attribute("href");
        if (href) baseUrl = new URL(href, documentUrl).href;
      } else if (reference) {
        assets.push(new URL(reference, baseUrl));
      }
    } catch {
      // Not a URL this document can load either.
    }
  }
  return assets;
}

/**
 * A response that followed a redirect cannot answer a request that asks for
 * redirects to be handed back rather than followed. Rebuilding it drops the
 * flag and keeps the file.
 */
function withoutRedirect(response: Response): Response {
  if (!response.redirected) return response;
  return new Response(response.body, {
    headers: response.headers,
    status: response.status,
    statusText: response.statusText,
  });
}
