import { afterEach, describe, expect, it, vi } from "vitest";

import { serveOffline, type ServiceWorkerManifest } from "../src/service-worker.ts";

const ORIGIN = "https://app.example";

type Listener = (event: never) => void;

interface FakeResponseInit {
  status?: number;
  headers?: Record<string, string>;
  /** The URL the response was finally served from, when a redirect was followed. */
  url?: string;
}

/** A network response as a worker sees it: `basic`, with its final URL. */
function networkResponse(url: string, body: string, init: FakeResponseInit = {}): Response {
  const response = new Response(body, {
    status: init.status ?? 200,
    headers: { "content-type": "text/html; charset=utf-8", ...init.headers },
  });
  Object.defineProperty(response, "type", { value: "basic" });
  Object.defineProperty(response, "url", { value: init.url ?? url });
  Object.defineProperty(response, "redirected", { value: init.url !== undefined });
  // A real clone keeps `type` and `url`; one built here would lose them.
  Object.defineProperty(response, "clone", { value: () => networkResponse(url, body, init) });
  return response;
}

class MemoryCache {
  entries = new Map<string, Response>();
  failPut = false;
  /** When set, writes wait for it: a slow disk. */
  putGate: Promise<void> | undefined;
  async put(key: string, response: Response): Promise<void> {
    await this.putGate;
    if (this.failPut) throw new Error("QuotaExceededError");
    this.entries.set(key, response.clone());
  }
  async match(key: string): Promise<Response | undefined> {
    return this.entries.get(key)?.clone();
  }
}

interface Harness {
  caches: Map<string, MemoryCache>;
  requests: Array<{ url: string; cache?: string; credentials?: string }>;
  /** Fire `install`/`activate` and wait for the work they registered. */
  lifecycle(type: "install" | "activate"): Promise<void>;
  /** Dispatch a fetch; resolves to the response, or `null` when the worker left it alone. */
  fetch(
    url: string,
    init?: { mode?: string; method?: string; headers?: Record<string, string> },
  ): Promise<Response | null>;
  /** Wait for work a fetch registered with `waitUntil`. */
  settled(): Promise<void>;
  cache(version?: string): MemoryCache;
}

function setup(
  manifest: ServiceWorkerManifest,
  network: (url: string) => Response | undefined,
  options: Parameters<typeof serveOffline>[1] = {},
  scope = `${ORIGIN}/`,
): Harness {
  const listeners = new Map<string, Listener>();
  const caches = new Map<string, MemoryCache>();
  const requests: Harness["requests"] = [];
  let pending: Promise<unknown>[] = [];

  vi.stubGlobal("self", {
    location: { href: `${scope}service-worker.js`, origin: ORIGIN },
    registration: { scope },
    addEventListener: (type: string, listener: Listener) => listeners.set(type, listener),
  });
  vi.stubGlobal("caches", {
    open: async (name: string) => {
      if (!caches.has(name)) caches.set(name, new MemoryCache());
      return caches.get(name)!;
    },
    keys: async () => [...caches.keys()],
    delete: async (name: string) => caches.delete(name),
  });
  vi.stubGlobal("fetch", async (input: Request | { url: string }) => {
    const request = input as Request;
    requests.push({ url: request.url, cache: request.cache, credentials: request.credentials });
    const response = network(request.url);
    if (!response) throw new TypeError("Failed to fetch");
    return response;
  });

  serveOffline(manifest, options);

  return {
    caches,
    requests,
    async lifecycle(type) {
      const work: Promise<unknown>[] = [];
      listeners.get(type)!({
        waitUntil: (promise: Promise<unknown>) => work.push(promise),
      } as never);
      await Promise.all(work);
    },
    async fetch(url, init = {}) {
      let answer: Response | Promise<Response> | null = null;
      listeners.get("fetch")!({
        request: {
          url,
          method: init.method ?? "GET",
          mode: init.mode ?? "cors",
          headers: new Headers(init.headers),
        },
        respondWith: (response: Response | Promise<Response>) => {
          answer = response;
        },
        waitUntil: (promise: Promise<unknown>) => pending.push(promise),
      } as never);
      return answer;
    },
    async settled() {
      const work = pending;
      pending = [];
      await Promise.all(work);
    },
    cache: (version = manifest.version) =>
      caches.get(cacheName(scope, version)) ?? new MemoryCache(),
  };
}

const cacheName = (scope: string, version: string): string =>
  `pracht:${encodeURIComponent(scope)}:${version}`;

const page = (script = "/assets/client-a1.js"): string =>
  `<!DOCTYPE html><html><head><link rel="stylesheet" href="/assets/site-a1.css"></head>` +
  `<body><script type="module" src="${script}"></script></body></html>`;

const MANIFEST: ServiceWorkerManifest = {
  version: "v1",
  build: ["/assets/client-a1.js", "/assets/site-a1.css"],
  files: ["/robots.txt"],
  prerendered: ["/", "/about"],
};

function site(overrides: Record<string, Response | undefined> = {}) {
  return (url: string): Response | undefined => {
    const path = new URL(url).pathname;
    if (path in overrides) return overrides[path];
    if (path.startsWith("/assets/")) {
      return networkResponse(url, "asset", { headers: { "content-type": "text/javascript" } });
    }
    if (path === "/robots.txt") {
      return networkResponse(url, "robots", { headers: { "content-type": "text/plain" } });
    }
    if (path === "/" || path === "/about") return networkResponse(url, page());
    return networkResponse(url, "missing", { status: 404 });
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("serveOffline install", () => {
  it("precaches build files and public files, and leaves pages for the first visit", async () => {
    const worker = setup(MANIFEST, site());
    await worker.lifecycle("install");

    expect([...worker.cache().entries.keys()].sort()).toEqual([
      `${ORIGIN}/assets/client-a1.js`,
      `${ORIGIN}/assets/site-a1.css`,
      `${ORIGIN}/robots.txt`,
    ]);
    // Build output is asked for the way a page asks for it; an unhashed
    // public file is fetched again.
    expect(worker.requests.find((r) => r.url.endsWith("client-a1.js"))?.cache).toBe("default");
    expect(worker.requests.find((r) => r.url.endsWith("robots.txt"))?.cache).toBe("reload");
  });

  it("downloads pages without credentials when precachePages is on", async () => {
    const worker = setup(MANIFEST, site(), { precachePages: true });
    await worker.lifecycle("install");

    expect(worker.cache().entries.has(`${ORIGIN}/about`)).toBe(true);
    expect(worker.requests.find((r) => r.url === `${ORIGIN}/about`)).toMatchObject({
      cache: "reload",
      credentials: "omit",
    });
  });

  it("fails when a build file is missing, so no half-cached build is ever served", async () => {
    const worker = setup(
      MANIFEST,
      site({ "/assets/site-a1.css": networkResponse("x", "", { status: 404 }) }),
    );
    await expect(worker.lifecycle("install")).rejects.toThrow(/could not download/);
  });

  it("does not store an HTML rewrite as a script", async () => {
    const worker = setup(
      MANIFEST,
      site({ "/assets/client-a1.js": networkResponse(`${ORIGIN}/assets/client-a1.js`, page()) }),
    );
    await expect(worker.lifecycle("install")).rejects.toThrow(/HTML document/);
  });

  it("installs without a public file the host does not serve", async () => {
    const worker = setup(
      MANIFEST,
      site({ "/robots.txt": networkResponse("x", "", { status: 404 }) }),
    );
    await worker.lifecycle("install");
    expect(worker.cache().entries.has(`${ORIGIN}/robots.txt`)).toBe(false);
  });

  it("never stores a document the server marks as one visitor's", async () => {
    const perVisitor: Array<Record<string, string>> = [
      { "cache-control": "private, no-cache" },
      { "cache-control": "no-store" },
      { vary: "Accept-Encoding, Cookie" },
      { vary: "Authorization" },
      { vary: "*" },
    ];
    for (const headers of perVisitor) {
      const worker = setup(
        MANIFEST,
        site({ "/about": networkResponse(`${ORIGIN}/about`, page(), { headers }) }),
        { precachePages: true },
      );
      await worker.lifecycle("install");
      expect(worker.cache().entries.has(`${ORIGIN}/about`), JSON.stringify(headers)).toBe(false);
      vi.unstubAllGlobals();
    }
  });

  it("downloads the page at the deploy base by its own URL", async () => {
    const worker = setup(
      { version: "v1", build: [], files: [], prerendered: ["/docs/", "/docs/guide"] },
      (url) => networkResponse(url, "<html></html>"),
      { precachePages: true },
      `${ORIGIN}/docs/`,
    );
    await worker.lifecycle("install");
    expect(worker.requests.map((request) => request.url).sort()).toEqual([
      `${ORIGIN}/docs/`,
      `${ORIGIN}/docs/guide`,
    ]);
  });

  it("accepts an HTML build file that has no extension to contradict it", async () => {
    const worker = setup(
      { ...MANIFEST, build: [...MANIFEST.build!, "/assets/embed"] },
      site({ "/assets/embed": networkResponse(`${ORIGIN}/assets/embed`, "<p>embed</p>") }),
    );
    await worker.lifecycle("install");
    expect(worker.cache().entries.has(`${ORIGIN}/assets/embed`)).toBe(true);
  });

  it("does not store a private document as the fallback", async () => {
    const worker = setup(
      MANIFEST,
      site({
        "/about": networkResponse(`${ORIGIN}/about`, page(), {
          headers: { "cache-control": "private" },
        }),
      }),
      { fallback: "/about" },
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await worker.lifecycle("install");
    expect(worker.cache().entries.has(`${ORIGIN}/about`)).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it("stores the bytes it was served, whatever their encoding", async () => {
    const latin1 = new Uint8Array([
      0x3c, 0x70, 0x3e, 0x63, 0x61, 0x66, 0xe9, 0x3c, 0x2f, 0x70, 0x3e,
    ]);
    const response = new Response(latin1, {
      headers: { "content-type": "text/html; charset=windows-1252" },
    });
    Object.defineProperty(response, "type", { value: "basic" });
    Object.defineProperty(response, "url", { value: `${ORIGIN}/about` });
    const worker = setup(MANIFEST, site({ "/about": response }), { precachePages: true });
    await worker.lifecycle("install");

    const stored = await worker.cache().match(`${ORIGIN}/about`);
    expect(new Uint8Array(await stored!.arrayBuffer())).toEqual(latin1);
  });

  it("rejects a fallback on another origin", () => {
    expect(() => setup(MANIFEST, site(), { fallback: "https://other.example/offline" })).toThrow(
      /must be a page on this origin/,
    );
  });
});

describe("serveOffline activate", () => {
  it("deletes this scope's other builds and nothing else", async () => {
    const worker = setup(MANIFEST, site());
    await worker.lifecycle("install");
    const others = [
      cacheName(`${ORIGIN}/docs/`, "v0"),
      // A scope whose name merely continues this one's.
      cacheName(`${ORIGIN}/:app/`, "v0"),
      "app-data",
    ];
    for (const name of [cacheName(`${ORIGIN}/`, "v0"), ...others]) {
      worker.caches.set(name, new MemoryCache());
    }
    await worker.lifecycle("activate");
    expect([...worker.caches.keys()].sort()).toEqual(
      [cacheName(`${ORIGIN}/`, "v1"), ...others].sort(),
    );
  });
});

describe("serveOffline fetch", () => {
  it("answers build and public files from the cache", async () => {
    const worker = setup(MANIFEST, site());
    await worker.lifecycle("install");
    worker.requests.length = 0;

    const response = await worker.fetch(`${ORIGIN}/assets/client-a1.js`);
    expect(await response?.text()).toBe("asset");
    expect(worker.requests).toEqual([]);
  });

  it("leaves everything it cannot answer to the browser", async () => {
    const worker = setup(MANIFEST, site());
    await worker.lifecycle("install");

    // Route state and API calls are fetches, not navigations.
    expect(await worker.fetch(`${ORIGIN}/about`, { mode: "cors" })).toBeNull();
    expect(await worker.fetch(`${ORIGIN}/api/notes`)).toBeNull();
    expect(await worker.fetch(`${ORIGIN}/assets/client-a1.js?v=2`)).toBeNull();
    expect(await worker.fetch(`${ORIGIN}/assets/client-a1.js`, { method: "POST" })).toBeNull();
    expect(
      await worker.fetch(`${ORIGIN}/robots.txt`, { headers: { range: "bytes=0-1" } }),
    ).toBeNull();
    expect(await worker.fetch("https://cdn.example/assets/client-a1.js")).toBeNull();
  });
});

describe("serveOffline navigation", () => {
  it("answers from the network and keeps a copy of a prerendered page", async () => {
    const worker = setup(MANIFEST, site());
    await worker.lifecycle("install");

    const response = await worker.fetch(`${ORIGIN}/about`, { mode: "navigate" });
    expect(await response?.text()).toBe(page());
    await worker.settled();
    expect(worker.cache().entries.has(`${ORIGIN}/about`)).toBe(true);
  });

  it("keeps no copy of a request-time page, a query-string visit, or a non-HTML answer", async () => {
    const worker = setup(
      MANIFEST,
      site({ "/dashboard": networkResponse(`${ORIGIN}/dashboard`, page()) }),
    );
    await worker.lifecycle("install");

    await worker.fetch(`${ORIGIN}/dashboard`, { mode: "navigate" });
    await worker.fetch(`${ORIGIN}/about?_data=1`, { mode: "navigate" });
    await worker.settled();
    expect([...worker.cache().entries.keys()].filter((key) => !/assets|robots/.test(key))).toEqual(
      [],
    );
  });

  it("does not let a JSON answer or a query-string visit replace a stored page", async () => {
    let about = networkResponse(`${ORIGIN}/about`, page());
    const worker = setup(MANIFEST, (url) =>
      new URL(url).pathname === "/about" ? about : site()(url),
    );
    await worker.lifecycle("install");
    await worker.fetch(`${ORIGIN}/about`, { mode: "navigate" });
    await worker.settled();

    about = networkResponse(`${ORIGIN}/about`, '{"data":1}', {
      headers: { "content-type": "application/json" },
    });
    await worker.fetch(`${ORIGIN}/about`, { mode: "navigate" });
    await worker.fetch(`${ORIGIN}/about?_data=1`, { mode: "navigate" });
    await worker.settled();
    expect(await (await worker.cache().match(`${ORIGIN}/about`))?.text()).toBe(page());
  });

  it("keeps no copy of a page from a newer build, whose scripts it does not hold", async () => {
    const worker = setup(
      MANIFEST,
      site({ "/about": networkResponse(`${ORIGIN}/about`, page("/assets/client-b2.js")) }),
    );
    await worker.lifecycle("install");

    const response = await worker.fetch(`${ORIGIN}/about`, { mode: "navigate" });
    expect(await response?.text()).toContain("client-b2.js");
    await worker.settled();
    expect(worker.cache().entries.has(`${ORIGIN}/about`)).toBe(false);
  });

  it("keeps its own build's copy when a newer build's page arrives", async () => {
    let about = networkResponse(`${ORIGIN}/about`, page());
    const worker = setup(MANIFEST, (url) =>
      new URL(url).pathname === "/about" ? about : site()(url),
    );
    await worker.lifecycle("install");
    await worker.fetch(`${ORIGIN}/about`, { mode: "navigate" });
    await worker.settled();

    about = networkResponse(`${ORIGIN}/about`, page("/assets/client-b2.js"));
    await worker.fetch(`${ORIGIN}/about`, { mode: "navigate" });
    await worker.settled();
    expect(await (await worker.cache().match(`${ORIGIN}/about`))?.text()).toBe(page());
  });

  it.each([
    [
      "a script whose tag has a > inside a quoted attribute",
      '<script data-if="a>b" src="/missing.js"></script>',
    ],
    ["a script with a query string", '<script src="/assets/client-a1.js?v=2"></script>'],
    ["a script resolved through <base>", '<base href="/other/"><script src="missing.js"></script>'],
    ["a public script the install could not download", '<script src="/gone.js"></script>'],
  ])("keeps no copy of a page that loads %s", async (_name, markup) => {
    const worker = setup(
      { ...MANIFEST, files: ["/gone.js"] },
      site({
        "/about": networkResponse(`${ORIGIN}/about`, page() + markup),
        "/gone.js": networkResponse(`${ORIGIN}/gone.js`, "", { status: 404 }),
      }),
    );
    await worker.lifecycle("install");
    await worker.fetch(`${ORIGIN}/about`, { mode: "navigate" });
    await worker.settled();
    expect(worker.cache().entries.has(`${ORIGIN}/about`)).toBe(false);
  });

  it.each([
    ["a commented-out script", '<!-- <script src="/old.js"></script> -->'],
    ["a data script", '<script type="application/json" src="/data.json"></script>'],
    ["a script on another origin", '<script src="https://cdn.example/widget.js"></script>'],
    [
      "a script on another origin through <base>",
      '<base href="https://cdn.example/"><script src="widget.js"></script>',
    ],
  ])("still keeps a page that contains %s", async (_name, markup) => {
    const worker = setup(
      MANIFEST,
      site({ "/dashboard": networkResponse(`${ORIGIN}/dashboard`, markup) }),
    );
    await worker.lifecycle("install");
    const worker2 = setup(
      { ...MANIFEST, prerendered: ["/dashboard"] },
      site({ "/dashboard": networkResponse(`${ORIGIN}/dashboard`, markup) }),
    );
    await worker2.lifecycle("install");
    await worker2.fetch(`${ORIGIN}/dashboard`, { mode: "navigate" });
    await worker2.settled();
    expect(worker2.cache().entries.has(`${ORIGIN}/dashboard`)).toBe(true);
    void worker;
  });

  it("returns the network's answer when the copy cannot be written", async () => {
    const worker = setup(MANIFEST, site());
    await worker.lifecycle("install");
    worker.cache().failPut = true;

    const response = await worker.fetch(`${ORIGIN}/about`, { mode: "navigate" });
    expect(response?.status).toBe(200);
    await worker.settled();
  });

  it("does not wait for the copy to be written before answering", async () => {
    const worker = setup(MANIFEST, site());
    await worker.lifecycle("install");
    let release!: () => void;
    worker.cache().putGate = new Promise((resolve) => {
      release = resolve;
    });

    const response = await worker.fetch(`${ORIGIN}/about`, { mode: "navigate" });
    expect(response?.status).toBe(200);
    expect(worker.cache().entries.has(`${ORIGIN}/about`)).toBe(false);
    release();
    await worker.settled();
    expect(worker.cache().entries.has(`${ORIGIN}/about`)).toBe(true);
  });

  it("answers a stored page when the network fails, whatever the query string", async () => {
    let online = true;
    const live = site();
    const worker = setup(MANIFEST, (url) => (online ? live(url) : undefined));
    await worker.lifecycle("install");
    await worker.fetch(`${ORIGIN}/about`, { mode: "navigate" });
    await worker.settled();

    online = false;
    const response = await worker.fetch(`${ORIGIN}/about?utm_source=x`, { mode: "navigate" });
    expect(await response?.text()).toBe(page());
  });

  it("redirects another spelling of a stored page to the URL it was served from", async () => {
    let online = true;
    const live = site({
      // The server answers /about with a redirect to /about/.
      "/about": networkResponse(`${ORIGIN}/about`, page(), { url: `${ORIGIN}/about/` }),
    });
    const worker = setup(MANIFEST, (url) => (online ? live(url) : undefined), {
      precachePages: true,
    });
    await worker.lifecycle("install");

    online = false;
    const redirect = await worker.fetch(`${ORIGIN}/about?x=1`, { mode: "navigate" });
    expect(redirect?.status).toBe(302);
    expect(redirect?.headers.get("location")).toBe(`${ORIGIN}/about/?x=1`);

    const response = await worker.fetch(`${ORIGIN}/about/`, { mode: "navigate" });
    expect(await response?.text()).toBe(page());
  });

  it("answers in place when the stored copy came from a redirect to another page", async () => {
    let online = true;
    const live = site({
      "/about": networkResponse(`${ORIGIN}/about`, page(), { url: `${ORIGIN}/plain/index.html` }),
    });
    const worker = setup(MANIFEST, (url) => (online ? live(url) : undefined), {
      precachePages: true,
    });
    await worker.lifecycle("install");

    online = false;
    const response = await worker.fetch(`${ORIGIN}/about`, { mode: "navigate" });
    expect(response?.status).toBe(200);
    expect(await response?.text()).toBe(page());
  });

  it("answers an unknown page with the fallback, and fails without one", async () => {
    let online = true;
    const live = site();
    const withFallback = setup(MANIFEST, (url) => (online ? live(url) : undefined), {
      fallback: "/about",
    });
    await withFallback.lifecycle("install");
    online = false;
    const response = await withFallback.fetch(`${ORIGIN}/dashboard`, { mode: "navigate" });
    expect(await response?.text()).toBe(page());
    vi.unstubAllGlobals();

    online = true;
    const without = setup(MANIFEST, (url) => (online ? live(url) : undefined));
    await without.lifecycle("install");
    online = false;
    await expect(without.fetch(`${ORIGIN}/dashboard`, { mode: "navigate" })).rejects.toThrow(
      /Failed to fetch/,
    );
  });
});
