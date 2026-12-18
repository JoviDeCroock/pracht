// @vitest-environment jsdom
import { h, render } from "preact";
import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  Form,
  Link,
  Suspense,
  defer,
  defineApp,
  initClientRouter,
  resolveApp,
  route,
  useLocation,
  useNavigate,
  useRevalidate,
  useRouteData,
  useSearchParams,
  use,
} from "../src/index.ts";
import { _resetForTesting } from "../src/hydration.ts";

function createJsonResponse(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), {
    headers: {
      "content-type": "application/json",
    },
    ...init,
  });
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  await Promise.resolve();
}

describe("initClientRouter", () => {
  let root: HTMLDivElement;
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    _resetForTesting();
    document.body.innerHTML = "";
    root = document.createElement("div");
    document.body.appendChild(root);
    history.replaceState(null, "", "/");
    window.scrollTo = vi.fn();
    fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(() => {
    render(null, root);
    root.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete window.__PRACHT_NAVIGATE__;
    delete window.__PRACHT_ROUTER_READY__;
    delete globalThis.__PRACHT_ROUTE_DEFINITIONS__;
  });

  it("normalizes non-Error deferred rejections for the exported route boundary", async () => {
    history.replaceState(null, "", "/deferred");
    let rejectDeferred!: (error: unknown) => void;
    const pending = new Promise<string>((_resolve, reject) => {
      rejectDeferred = reject;
    });
    const app = resolveApp(
      defineApp({
        shells: { app: "./shells/app.tsx" },
        routes: [route("/deferred", "./routes/deferred.tsx", { render: "spa", shell: "app" })],
      }),
    );

    await initClientRouter({
      app,
      routeModules: {
        "./routes/deferred.tsx": async () => ({
          default: ({ data }: { data: { value: unknown } }) =>
            h(
              Suspense as never,
              { fallback: h("p", null, "loading") },
              h(() => h("p", null, use(data.value as never)), null),
            ),
          ErrorBoundary: ({ error }: { error: Error }) =>
            h("p", null, `route boundary: ${error.message}`),
        }),
      },
      shellModules: {
        "./shells/app.tsx": async () => ({
          Shell: ({ children }: { children: ComponentChildren }) =>
            h("section", { "data-shell": "app" }, h("nav", null, "navigation"), children),
        }),
      },
      initialState: {
        data: { value: defer(pending) },
        routeId: "deferred",
        url: "/deferred",
      },
      root,
      findModuleKey: (_modules, file) => file,
    });

    expect(root.textContent).toContain("loading");
    rejectDeferred("deferred failure");
    await pending.catch(() => {});
    await flush();

    expect(root.textContent).toContain("navigation");
    expect(root.textContent).toContain("route boundary: deferred failure");
  });

  it("renders the exported shell boundary when deferred data rejects in the shell", async () => {
    history.replaceState(null, "", "/deferred-shell");
    let rejectDeferred!: (error: Error) => void;
    const pending = new Promise<string>((_resolve, reject) => {
      rejectDeferred = reject;
    });
    const app = resolveApp(
      defineApp({
        shells: { app: "./shells/app.tsx" },
        routes: [
          route("/deferred-shell", "./routes/deferred-shell.tsx", {
            render: "spa",
            shell: "app",
          }),
        ],
      }),
    );

    function ShellValue() {
      const data = useRouteData<{ value: unknown }>();
      return h("p", null, use(data.value as never));
    }

    await initClientRouter({
      app,
      routeModules: {
        "./routes/deferred-shell.tsx": async () => ({
          default: () => h("main", null, "route content"),
        }),
      },
      shellModules: {
        "./shells/app.tsx": async () => ({
          Shell: ({ children }: { children: ComponentChildren }) =>
            h(
              "section",
              null,
              h(
                Suspense as never,
                { fallback: h("p", null, "loading shell") },
                h(ShellValue, null),
              ),
              children,
            ),
          ErrorBoundary: ({ error }: { error: Error }) =>
            h("p", null, `shell boundary: ${error.message}`),
        }),
      },
      initialState: {
        data: { value: defer(pending) },
        routeId: "deferred-shell",
        url: "/deferred-shell",
      },
      root,
      findModuleKey: (_modules, file) => file,
    });

    expect(root.textContent).toContain("loading shell");
    rejectDeferred(new Error("shell deferred failure"));
    await pending.catch(() => {});
    await flush();

    expect(root.textContent).toContain("shell boundary: shell deferred failure");
  });

  it("renders shell-less SPA routes after the pending bootstrap fetch resolves", async () => {
    history.replaceState(null, "", "/settings");
    const app = resolveApp(
      defineApp({
        routes: [route("/settings", "./routes/settings.tsx", { render: "spa" })],
      }),
    );

    fetchSpy.mockResolvedValue(createJsonResponse({ data: { user: "Jovi" } }));

    await initClientRouter({
      app,
      routeModules: {
        "./routes/settings.tsx": async () => ({
          default: function Settings() {
            const data = useRouteData<{ user: string }>();
            return h("main", null, `Hello ${data.user}`);
          },
        }),
      },
      shellModules: {},
      initialState: {
        data: null,
        pending: true,
        routeId: "settings",
        url: "/settings",
      },
      root,
      findModuleKey: (_modules, file) => file,
    });

    expect(fetchSpy).toHaveBeenCalledWith(
      "/settings?_data=1",
      expect.objectContaining({
        headers: {},
        redirect: "manual",
      }),
    );
    expect(root.textContent).toContain("Hello Jovi");
  });

  it("publishes route capabilities only after the active route commits", async () => {
    const observed: string[][] = [];
    const app = resolveApp(
      defineApp({
        capabilities: {
          "notes.search": "./capabilities/notes-search.ts",
          "account.update": "./capabilities/account-update.ts",
        },
        routes: [
          route("/", "./routes/home.tsx", {
            capabilities: ["notes.search"],
            id: "home",
            render: "ssr",
          }),
          route("/account", "./routes/account.tsx", {
            capabilities: ["account.update"],
            id: "account",
            render: "ssr",
          }),
        ],
      }),
    );

    root.innerHTML = "<main>Home</main>";
    fetchSpy.mockResolvedValue(createJsonResponse({ data: null }));
    await initClientRouter({
      app,
      routeModules: {
        "./routes/home.tsx": async () => ({ default: () => h("main", null, "Home") }),
        "./routes/account.tsx": async () => ({ default: () => h("main", null, "Account") }),
      },
      shellModules: {},
      initialState: { data: null, routeId: "home", url: "/" },
      root,
      findModuleKey: (_modules, file) => file,
      onRouteChange: (capabilities) => observed.push([...capabilities]),
    });

    expect(observed).toEqual([["notes.search"]]);
    await window.__PRACHT_NAVIGATE__!("/account");
    await flush();
    expect(observed.at(-1)).toEqual(["account.update"]);
  });

  it("publishes the visitor query after hydrating with prerendered route state", async () => {
    history.replaceState(null, "", "/products?lang=zh&example=router#details");
    const observedLanguages: Array<string | null> = [];

    function Products({ data }: { data: { label: string } }) {
      const searchParams = useSearchParams();
      const language = searchParams.get("lang");
      observedLanguages.push(language);
      return h(
        "main",
        null,
        language === "zh" ? h("span", null, `${data.label}: zh`) : `${data.label}: en`,
      );
    }

    const app = resolveApp(
      defineApp({
        routes: [
          route("/products", "./routes/products.tsx", {
            id: "products",
            render: "ssg",
          }),
        ],
      }),
    );

    root.innerHTML = "<main>prerendered: en</main>";

    await initClientRouter({
      app,
      routeModules: {
        "./routes/products.tsx": async () => ({ default: Products }),
      },
      shellModules: {},
      initialState: {
        data: { label: "prerendered" },
        routeId: "products",
        url: "/products",
      },
      root,
      findModuleKey: (_modules, file) => file,
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(observedLanguages[0]).toBeNull();
    await flush();
    expect(root.textContent).toBe("prerendered: zh");
    expect(observedLanguages).toContain("zh");
    expect(document.getElementById("__pracht_hydration_mismatch__")).toBeNull();
    expect(window.location.hash).toBe("#details");
  });

  it("preserves revalidated data when publishing the visitor query after Suspense hydration", async () => {
    history.replaceState(null, "", "/dashboard?lang=zh");
    let resolveSuspense!: () => void;
    const pending = new Promise<void>((resolve) => {
      resolveSuspense = resolve;
    });
    let suspended = false;

    function LazyChild() {
      if (!suspended) {
        suspended = true;
        throw pending;
      }
      return h("div", null, "ready");
    }

    function Dashboard() {
      const data = useRouteData<{ count: number }>();
      const revalidate = useRevalidate();
      const searchParams = useSearchParams();
      return h(
        "main",
        null,
        h("span", { id: "count" }, String(data.count)),
        h("span", { id: "lang" }, searchParams.get("lang") ?? "none"),
        h("button", { id: "refresh", onClick: () => void revalidate() }, "Refresh"),
        h(Suspense as any, { fallback: null }, h(LazyChild, null)),
      );
    }

    const app = resolveApp(
      defineApp({
        routes: [
          route("/dashboard", "./routes/dashboard.tsx", {
            id: "dashboard",
            render: "ssg",
          }),
        ],
      }),
    );

    root.innerHTML =
      '<main><span id="count">1</span><span id="lang">none</span><button id="refresh">Refresh</button><div>ready</div></main>';
    document.head.innerHTML = '<style data-pracht-fonts>@font-face{font-family:"Initial"}</style>';
    fetchSpy.mockResolvedValue(
      createJsonResponse({
        data: { count: 2 },
        fontHead: { preloadLinks: [], css: '@font-face{font-family:"Revalidated"}' },
      }),
    );

    await initClientRouter({
      app,
      routeModules: {
        "./routes/dashboard.tsx": async () => ({ default: Dashboard }),
      },
      shellModules: {},
      initialState: {
        data: { count: 1 },
        routeId: "dashboard",
        url: "/dashboard",
      },
      root,
      findModuleKey: (_modules, file) => file,
    });

    root.querySelector<HTMLButtonElement>("#refresh")!.click();
    await flush();
    expect(root.querySelector("#count")?.textContent).toBe("2");
    expect(document.head.querySelector("style[data-pracht-fonts]")?.textContent).toBe(
      '@font-face{font-family:"Revalidated"}',
    );

    resolveSuspense();
    await flush();
    await flush();

    expect(root.querySelector("#lang")?.textContent).toBe("zh");
    expect(root.querySelector("#count")?.textContent).toBe("2");
  });

  it("does not publish an in-flight destination query into the previous route", async () => {
    history.replaceState(null, "", "/dashboard");
    let resolveSuspense!: () => void;
    const pending = new Promise<void>((resolve) => {
      resolveSuspense = resolve;
    });
    let suspended = false;

    function LazyChild() {
      if (!suspended) {
        suspended = true;
        throw pending;
      }
      return h("div", null, "ready");
    }

    function Home() {
      const searchParams = useSearchParams();
      return h(
        "main",
        null,
        h("span", { id: "page" }, `home:${searchParams.get("lang") ?? "none"}`),
        h(Suspense as any, { fallback: null }, h(LazyChild, null)),
      );
    }

    function Next() {
      const searchParams = useSearchParams();
      return h(
        "main",
        null,
        h("span", { id: "page" }, `next:${searchParams.get("lang") ?? "none"}`),
      );
    }

    const app = resolveApp(
      defineApp({
        routes: [
          route("/dashboard", "./routes/dashboard.tsx", { id: "home", render: "ssg" }),
          route("/next", "./routes/next.tsx", { id: "next", render: "ssg" }),
        ],
      }),
    );
    let releaseNextModule!: () => void;
    const nextModule = new Promise<{ default: typeof Next }>((resolve) => {
      releaseNextModule = () => resolve({ default: Next });
    });

    root.innerHTML = '<main><span id="page">home:none</span><div>ready</div></main>';
    fetchSpy.mockResolvedValue(createJsonResponse({ data: null }));
    await initClientRouter({
      app,
      routeModules: {
        "./routes/dashboard.tsx": async () => ({ default: Home }),
        "./routes/next.tsx": () => nextModule,
      },
      shellModules: {},
      initialState: { data: null, routeId: "home", url: "/dashboard" },
      root,
      findModuleKey: (_modules, file) => file,
    });

    const navigation = window.__PRACHT_NAVIGATE__!("/next?lang=fr");
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    // History moves only once the destination's module has loaded.
    expect(window.location.pathname).toBe("/dashboard");

    resolveSuspense();
    await flush();
    await flush();
    expect(root.querySelector("#page")?.textContent).toBe("home:none");

    releaseNextModule();
    await navigation;
    await flush();
    expect(root.querySelector("#page")?.textContent).toBe("next:fr");
  });

  it("renders typed links and navigates by route target objects", async () => {
    function Home() {
      const navigate = useNavigate();
      return h(
        "main",
        null,
        h(Link, { route: "product", params: { id: "1" }, search: { ref: "home" } }, "Product"),
        h(
          "button",
          {
            id: "go-product",
            onClick: () => navigate({ route: "product", params: { id: "2" } }),
          },
          "Go product",
        ),
      );
    }

    function Product() {
      const data = useRouteData<{ label: string }>();
      return h("main", null, data.label);
    }

    const app = resolveApp(
      defineApp({
        routes: [
          route("/", "./routes/home.tsx", { id: "home", render: "ssr" }),
          route("/products/:id", "./routes/product.tsx", { id: "product", render: "ssr" }),
        ],
      }),
    );

    root.innerHTML =
      '<main><a href="/products/1?ref=home">Product</a><button id="go-product">Go product</button></main>';
    fetchSpy.mockResolvedValue(createJsonResponse({ data: { label: "Product 2" } }));

    await initClientRouter({
      app,
      routeModules: {
        "./routes/home.tsx": async () => ({ default: Home }),
        "./routes/product.tsx": async () => ({ default: Product }),
      },
      shellModules: {},
      initialState: {
        data: null,
        routeId: "home",
        url: "/",
      },
      root,
      findModuleKey: (_modules, file) => file,
    });

    expect(root.querySelector("a")?.getAttribute("href")).toBe("/products/1?ref=home");

    root.querySelector<HTMLButtonElement>("#go-product")?.click();
    await flush();

    expect(fetchSpy).toHaveBeenCalledWith(
      "/products/2",
      expect.objectContaining({ redirect: "manual" }),
    );
    expect(window.location.pathname).toBe("/products/2");
    expect(root.textContent).toContain("Product 2");
  });

  it.each([true, false])("clears the title for untitled routes (hasHead: %s)", async (hasHead) => {
    const app = resolveApp(
      defineApp({
        routes: [
          route("/", "./routes/home.tsx", { id: "home", render: "ssr", hasHead: true }),
          route("/next", "./routes/next.tsx", { id: "next", render: "ssr", hasHead: true }),
          route("/missing", "./routes/missing.tsx", {
            id: "missing",
            render: "ssr",
            hasHead: true,
          }),
          route("/untitled", "./routes/untitled.tsx", {
            id: "untitled",
            render: "ssr",
            hasHead,
            hasLoader: false,
          }),
        ],
      }),
    );
    root.innerHTML = "<main>Home</main>";
    document.title = "Home";
    let titleSeenByRender: string | undefined;
    fetchSpy
      .mockResolvedValueOnce(createJsonResponse({ data: null, title: "Next" }))
      .mockResolvedValueOnce(
        createJsonResponse(
          { error: { message: "Gone", name: "PrachtHttpError", status: 410 }, title: "Gone" },
          { status: 410 },
        ),
      )
      .mockResolvedValueOnce(createJsonResponse({ data: null }));

    await initClientRouter({
      app,
      routeModules: {
        "./routes/home.tsx": async () => ({ default: () => h("main", null, "Home") }),
        "./routes/next.tsx": async () => ({
          default: () => {
            titleSeenByRender = document.title;
            return h("main", null, "Next");
          },
        }),
        "./routes/missing.tsx": async () => ({
          default: () => h("main", null, "Missing"),
          ErrorBoundary: () => h("main", null, "Error"),
        }),
        "./routes/untitled.tsx": async () => ({ default: () => h("main", null, "Untitled") }),
      },
      shellModules: {},
      initialState: { data: null, routeId: "home", url: "/" },
      root,
      findModuleKey: (_modules, file) => file,
    });

    await window.__PRACHT_NAVIGATE__!("/next");
    expect(document.title).toBe("Next");
    expect(titleSeenByRender).toBe("Next");

    await window.__PRACHT_NAVIGATE__!("/missing");
    expect(document.title).toBe("Gone");

    await window.__PRACHT_NAVIGATE__!("/untitled");
    expect(document.title).toBe("");
    expect(fetchSpy).toHaveBeenCalledTimes(hasHead ? 3 : 2);
  });

  it("updates generated font CSS and preloads after client navigation", async () => {
    const app = resolveApp(
      defineApp({
        routes: [
          route("/", "./routes/home.tsx", { id: "home", render: "ssr", hasHead: true }),
          route("/next", "./routes/next.tsx", { id: "next", render: "ssr", hasHead: true }),
          route("/unknown", "./routes/unknown.tsx", {
            id: "unknown",
            render: "ssr",
            hasHead: true,
          }),
          route("/plain", "./routes/plain.tsx", {
            id: "plain",
            render: "ssr",
            hasLoader: false,
            hasHead: false,
          }),
        ],
      }),
    );
    document.head.innerHTML =
      '<link data-pracht-font-preload rel="preload" as="font" href="/old.woff2"><style data-pracht-fonts nonce="request-nonce">@font-face{font-family:"Old";src:url("/old.woff2")}</style>';
    fetchSpy.mockResolvedValueOnce(
      createJsonResponse({
        data: null,
        fontHead: {
          preloadLinks: [
            {
              rel: "preload",
              as: "font",
              href: "/new.woff2",
              type: "font/woff2",
              crossorigin: "anonymous",
            },
          ],
          css: '@font-face{font-family:"New";src:url("/new.woff2")}',
        },
      }),
    );
    fetchSpy.mockResolvedValueOnce(
      createJsonResponse({
        data: null,
        fontHead: { preloadLinks: [], css: "" },
      }),
    );

    await initClientRouter({
      app,
      routeModules: {
        "./routes/home.tsx": async () => ({ default: () => h("main", null, "Home") }),
        "./routes/next.tsx": async () => ({ default: () => h("main", null, "Next") }),
        "./routes/unknown.tsx": async () => ({ default: () => h("main", null, "Unknown") }),
        "./routes/plain.tsx": async () => ({ default: () => h("main", null, "Plain") }),
      },
      shellModules: {},
      initialState: { data: null, routeId: "home", url: "/" },
      root,
      findModuleKey: (_modules, file) => file,
    });

    await window.__PRACHT_NAVIGATE__!("/next");

    expect(document.head.querySelector('link[href="/old.woff2"]')).toBeNull();
    expect(document.head.querySelector('link[href="/new.woff2"]')).not.toBeNull();
    const style = document.head.querySelector<HTMLStyleElement>("style[data-pracht-fonts]");
    expect(style?.textContent).toBe('@font-face{font-family:"New";src:url("/new.woff2")}');
    expect(style?.nonce).toBe("request-nonce");

    // A conservative build hint can require a fetch even though the loaded
    // route has no head export. The server's authoritative empty fragments
    // must clear the font-bearing route we are leaving.
    await window.__PRACHT_NAVIGATE__!("/unknown");
    expect(document.head.querySelector("link[data-pracht-font-preload]")).toBeNull();
    expect(style?.textContent).toBe("");
    expect(style?.nonce).toBe("request-nonce");

    await window.__PRACHT_NAVIGATE__!("/plain");
    expect(document.head.querySelector("link[data-pracht-font-preload]")).toBeNull();
    expect(style?.textContent).toBe("");
    expect(style?.nonce).toBe("request-nonce");
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("bypasses the HTTP cache when revalidating route data", async () => {
    function Dashboard() {
      const data = useRouteData<{ count: number }>();
      const revalidate = useRevalidate();
      return h(
        "main",
        null,
        h("span", { id: "count" }, String(data.count)),
        h("button", { id: "refresh", onClick: () => void revalidate() }, "Refresh"),
      );
    }

    const app = resolveApp(
      defineApp({
        routes: [
          route("/dashboard", "./routes/dashboard.tsx", {
            id: "dashboard",
            loaderCache: 60,
            render: "ssr",
          }),
        ],
      }),
    );

    root.innerHTML = '<main><span id="count">1</span><button id="refresh">Refresh</button></main>';
    history.replaceState(null, "", "/dashboard");
    document.head.innerHTML =
      '<link data-pracht-font-preload rel="preload" as="font" href="/old.woff2"><style data-pracht-fonts>@font-face{font-family:"Old"}</style>';
    fetchSpy.mockResolvedValue(
      createJsonResponse({
        data: { count: 2 },
        fontHead: {
          preloadLinks: [
            {
              rel: "preload",
              as: "font",
              href: "/fresh.woff2",
              type: "font/woff2",
              crossorigin: "anonymous",
            },
          ],
          css: '@font-face{font-family:"Fresh"}',
        },
      }),
    );

    await initClientRouter({
      app,
      routeModules: {
        "./routes/dashboard.tsx": async () => ({ default: Dashboard }),
      },
      shellModules: {},
      initialState: {
        data: { count: 1 },
        routeId: "dashboard",
        url: "/dashboard",
      },
      root,
      findModuleKey: (_modules, file) => file,
    });

    root.querySelector<HTMLButtonElement>("#refresh")?.click();
    await flush();
    await flush();

    expect(fetchSpy).toHaveBeenCalledWith(
      "/dashboard",
      expect.objectContaining({
        cache: "reload",
        headers: expect.objectContaining({ "x-pracht-route-state-request": "1" }),
        redirect: "manual",
      }),
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(document.head.querySelector('link[href="/old.woff2"]')).toBeNull();
    expect(document.head.querySelector('link[href="/fresh.woff2"]')).not.toBeNull();
    expect(document.head.querySelector("style[data-pracht-fonts]")?.textContent).toBe(
      '@font-face{font-family:"Fresh"}',
    );
  });

  it("commits only the latest of two overlapping revalidations", async () => {
    let revalidate!: () => Promise<unknown>;
    function Dashboard() {
      const data = useRouteData<{ count: number }>();
      revalidate = useRevalidate();
      return h("main", null, h("span", { id: "count" }, String(data.count)));
    }

    const app = resolveApp(
      defineApp({
        routes: [route("/dashboard", "./routes/dashboard.tsx", { id: "dashboard", render: "ssr" })],
      }),
    );

    root.innerHTML = '<main><span id="count">1</span></main>';
    history.replaceState(null, "", "/dashboard");
    await initClientRouter({
      app,
      routeModules: { "./routes/dashboard.tsx": async () => ({ default: Dashboard }) },
      shellModules: {},
      initialState: { data: { count: 1 }, routeId: "dashboard", url: "/dashboard" },
      root,
      findModuleKey: (_modules, file) => file,
    });

    // The first request is slow and answers with older data than the second.
    let releaseFirst!: () => void;
    const firstResponse = new Promise<Response>((resolve) => {
      releaseFirst = () => resolve(createJsonResponse({ data: { count: 2 }, title: "Two" }));
    });
    fetchSpy
      .mockReturnValueOnce(firstResponse)
      .mockResolvedValueOnce(createJsonResponse({ data: { count: 3 }, title: "Three" }));

    const first = revalidate();
    const second = revalidate();
    await second;
    await flush();
    expect(root.querySelector("#count")?.textContent).toBe("3");

    releaseFirst();
    // The superseded caller still receives what it fetched.
    await expect(first).resolves.toEqual({ count: 2 });
    await flush();
    expect(root.querySelector("#count")?.textContent).toBe("3");
    expect(document.title).toBe("Three");

    // A handler holding `revalidate` from an earlier render is ordered against
    // one from the current render, although the two see different runtime values.
    const stale = revalidate;
    fetchSpy.mockResolvedValueOnce(createJsonResponse({ data: { count: 4 } }));
    await stale();
    await flush();
    expect(root.querySelector("#count")?.textContent).toBe("4");
    expect(document.title).toBe("");
    let releaseStale!: () => void;
    fetchSpy
      .mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          releaseStale = () => resolve(createJsonResponse({ data: { count: 5 } }));
        }),
      )
      .mockResolvedValueOnce(createJsonResponse({ data: { count: 6 } }));
    const slow = stale();
    await revalidate();
    await flush();
    expect(root.querySelector("#count")?.textContent).toBe("6");
    releaseStale();
    await slow;
    await flush();
    expect(root.querySelector("#count")?.textContent).toBe("6");
  });

  it("does not let a stale revalidation overwrite fonts after navigation", async () => {
    function Dashboard() {
      const revalidate = useRevalidate();
      return h(
        "main",
        null,
        h("button", { id: "refresh", onClick: () => void revalidate() }, "Refresh"),
      );
    }

    const app = resolveApp(
      defineApp({
        routes: [
          route("/dashboard", "./routes/dashboard.tsx", {
            id: "dashboard",
            render: "ssr",
            hasHead: true,
          }),
          route("/next", "./routes/next.tsx", {
            id: "next",
            render: "ssr",
            hasHead: true,
          }),
        ],
      }),
    );

    let resolveRevalidation!: (response: Response) => void;
    const revalidationResponse = new Promise<Response>((resolve) => {
      resolveRevalidation = resolve;
    });
    fetchSpy.mockReturnValueOnce(revalidationResponse).mockResolvedValueOnce(
      createJsonResponse({
        data: null,
        fontHead: { preloadLinks: [], css: '@font-face{font-family:"Next"}' },
      }),
    );

    history.replaceState(null, "", "/dashboard");
    root.innerHTML = '<main><button id="refresh">Refresh</button></main>';
    document.head.innerHTML =
      '<style data-pracht-fonts>@font-face{font-family:"Dashboard"}</style>';

    await initClientRouter({
      app,
      routeModules: {
        "./routes/dashboard.tsx": async () => ({ default: Dashboard }),
        "./routes/next.tsx": async () => ({ default: () => h("main", null, "Next") }),
      },
      shellModules: {},
      initialState: { data: null, routeId: "dashboard", url: "/dashboard" },
      root,
      findModuleKey: (_modules, file) => file,
    });

    root.querySelector<HTMLButtonElement>("#refresh")?.click();
    await window.__PRACHT_NAVIGATE__!("/next");
    expect(document.head.querySelector("style[data-pracht-fonts]")?.textContent).toBe(
      '@font-face{font-family:"Next"}',
    );

    resolveRevalidation(
      createJsonResponse({
        data: null,
        fontHead: { preloadLinks: [], css: '@font-face{font-family:"Stale Dashboard"}' },
      }),
    );
    await flush();
    await flush();

    expect(document.head.querySelector("style[data-pracht-fonts]")?.textContent).toBe(
      '@font-face{font-family:"Next"}',
    );
  });

  it("updates generated font CSS when client navigation renders an error boundary", async () => {
    const app = resolveApp(
      defineApp({
        routes: [
          route("/", "./routes/home.tsx", { id: "home", render: "ssr", hasHead: true }),
          route("/boom", "./routes/boom.tsx", { id: "boom", render: "ssr", hasHead: true }),
        ],
      }),
    );
    document.head.innerHTML =
      '<link data-pracht-font-preload rel="preload" as="font" href="/old.woff2"><style data-pracht-fonts>@font-face{font-family:"Old"}</style>';
    fetchSpy.mockResolvedValue(
      createJsonResponse(
        {
          error: { message: "loader exploded", name: "Error", status: 500 },
          fontHead: {
            preloadLinks: [],
            css: '@font-face{font-family:"Error Shell"}',
          },
        },
        { status: 500 },
      ),
    );

    await initClientRouter({
      app,
      routeModules: {
        "./routes/home.tsx": async () => ({ default: () => h("main", null, "Home") }),
        "./routes/boom.tsx": async () => ({
          default: () => null,
          ErrorBoundary: ({ error }: { error: Error }) => h("main", null, error.message),
        }),
      },
      shellModules: {},
      initialState: { data: null, routeId: "home", url: "/" },
      root,
      findModuleKey: (_modules, file) => file,
    });

    await window.__PRACHT_NAVIGATE__!("/boom");

    expect(root.textContent).toBe("loader exploded");
    expect(document.head.querySelector('link[href="/old.woff2"]')).toBeNull();
    expect(document.head.querySelector("style[data-pracht-fonts]")?.textContent).toBe(
      '@font-face{font-family:"Error Shell"}',
    );
  });

  it("refreshes the route component's data prop when route data revalidates", async () => {
    // `RouteComponentProps` is what `create-pracht` and `pracht generate route`
    // emit, so the prop has to track revalidation exactly like `useRouteData()`.
    function Dashboard({ data }: { data: { count: number } }) {
      const hookData = useRouteData<{ count: number }>();
      const revalidate = useRevalidate();
      return h(
        "main",
        null,
        h("span", { id: "prop-count" }, String(data.count)),
        h("span", { id: "hook-count" }, String(hookData.count)),
        h("button", { id: "refresh", onClick: () => void revalidate() }, "Refresh"),
      );
    }

    const app = resolveApp(
      defineApp({
        routes: [route("/dashboard", "./routes/dashboard.tsx", { id: "dashboard", render: "ssr" })],
      }),
    );

    history.replaceState(null, "", "/dashboard");
    fetchSpy.mockResolvedValue(createJsonResponse({ data: { count: 2 } }));

    await initClientRouter({
      app,
      routeModules: {
        "./routes/dashboard.tsx": async () => ({ default: Dashboard }),
      },
      shellModules: {},
      initialState: {
        data: { count: 1 },
        routeId: "dashboard",
        url: "/dashboard",
      },
      root,
      findModuleKey: (_modules, file) => file,
    });

    expect(root.querySelector("#prop-count")?.textContent).toBe("1");
    expect(root.querySelector("#hook-count")?.textContent).toBe("1");

    root.querySelector<HTMLButtonElement>("#refresh")?.click();
    await flush();
    await flush();

    expect(root.querySelector("#hook-count")?.textContent).toBe("2");
    expect(root.querySelector("#prop-count")?.textContent).toBe("2");
  });

  it("discards a revalidation that settles after navigating away", async () => {
    // A revalidation started on one route must never publish its result as the
    // next route's data — not through `useRouteData()` and not through the
    // `data` prop.
    function Dashboard({ data }: { data: { label: string } }) {
      const revalidate = useRevalidate();
      const navigate = useNavigate();
      return h(
        "main",
        null,
        h("span", { id: "label" }, data.label),
        h("button", { id: "refresh", onClick: () => void revalidate() }, "Refresh"),
        h("button", { id: "to-settings", onClick: () => void navigate("/settings") }, "Settings"),
      );
    }

    function Settings({ data }: { data: { label: string } }) {
      return h("main", null, h("span", { id: "label" }, data.label));
    }

    const app = resolveApp(
      defineApp({
        routes: [
          route("/dashboard", "./routes/dashboard.tsx", { id: "dashboard", render: "ssr" }),
          route("/settings", "./routes/settings.tsx", { id: "settings", render: "ssr" }),
        ],
      }),
    );

    root.innerHTML =
      '<main><span id="label">DASHBOARD-1</span><button id="refresh">Refresh</button>' +
      '<button id="to-settings">Settings</button></main>';
    history.replaceState(null, "", "/dashboard");

    let releaseDashboardRevalidation!: () => void;
    const heldDashboardRevalidation = new Promise<Response>((resolve) => {
      releaseDashboardRevalidation = () =>
        resolve(createJsonResponse({ data: { label: "DASHBOARD-2" } }));
    });

    fetchSpy.mockImplementation((input: string) =>
      input.startsWith("/settings")
        ? Promise.resolve(createJsonResponse({ data: { label: "SETTINGS" } }))
        : heldDashboardRevalidation,
    );

    await initClientRouter({
      app,
      routeModules: {
        "./routes/dashboard.tsx": async () => ({ default: Dashboard }),
        "./routes/settings.tsx": async () => ({ default: Settings }),
      },
      shellModules: {},
      initialState: {
        data: { label: "DASHBOARD-1" },
        routeId: "dashboard",
        url: "/dashboard",
      },
      root,
      findModuleKey: (_modules, file) => file,
    });

    root.querySelector<HTMLButtonElement>("#refresh")?.click();
    await flush();

    root.querySelector<HTMLButtonElement>("#to-settings")?.click();
    await flush();
    await flush();
    expect(root.querySelector("#label")?.textContent).toBe("SETTINGS");

    releaseDashboardRevalidation();
    await flush();
    await flush();

    expect(root.querySelector("#label")?.textContent).toBe("SETTINGS");
  });

  it("keeps the error prop when an error boundary renders", async () => {
    // Error and SPA-pending states pass props without loader data; the runtime
    // must not graft `data` onto them.
    function Boom() {
      return h("main", null, "never");
    }

    function ErrorBoundary(props: { error: Error }) {
      return h(
        "main",
        null,
        h("span", { id: "message" }, props.error.message),
        h("span", { id: "prop-keys" }, Object.keys(props).sort().join(",")),
      );
    }

    const app = resolveApp(
      defineApp({
        routes: [route("/boom", "./routes/boom.tsx", { id: "boom", render: "ssr" })],
      }),
    );

    history.replaceState(null, "", "/boom");

    await initClientRouter({
      app,
      routeModules: {
        "./routes/boom.tsx": async () => ({ ErrorBoundary, default: Boom }),
      },
      shellModules: {},
      initialState: {
        data: null,
        error: { message: "loader exploded", name: "Error", status: 500 },
        routeId: "boom",
        url: "/boom",
      },
      root,
      findModuleKey: (_modules, file) => file,
    });

    expect(root.querySelector("#message")?.textContent).toBe("loader exploded");
    expect(root.querySelector("#prop-keys")?.textContent).toBe("error");
  });

  it("bypasses the HTTP cache when a form redirect reloads cached route data", async () => {
    function Cart() {
      const data = useRouteData<{ count: number }>();
      return h(
        "main",
        null,
        h(Form, { action: "/api/cart", method: "post" }, h("button", null, "Add")),
        h("span", { id: "count" }, String(data.count)),
      );
    }

    const app = resolveApp(
      defineApp({
        routes: [
          route("/cart", "./routes/cart.tsx", {
            id: "cart",
            loaderCache: 60,
            render: "ssr",
          }),
        ],
      }),
    );

    root.innerHTML =
      '<main><form action="/api/cart" method="post"><button>Add</button></form><span id="count">1</span></main>';
    history.replaceState(null, "", "/cart");
    fetchSpy.mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/cart") {
        return new Response(null, { headers: { location: "/cart" }, status: 302 });
      }

      return createJsonResponse({ data: { count: 2 } });
    });

    await initClientRouter({
      app,
      routeModules: {
        "./routes/cart.tsx": async () => ({ default: Cart }),
      },
      shellModules: {},
      initialState: {
        data: { count: 1 },
        routeId: "cart",
        url: "/cart",
      },
      root,
      findModuleKey: (_modules, file) => file,
    });

    const submitEvent = new Event("submit", { bubbles: true, cancelable: true });
    root.querySelector("form")?.dispatchEvent(submitEvent);
    await flush();
    await flush();

    expect(fetchSpy).toHaveBeenNthCalledWith(
      2,
      "/cart",
      expect.objectContaining({
        cache: "reload",
        headers: expect.objectContaining({ "x-pracht-route-state-request": "1" }),
        redirect: "manual",
      }),
    );
    expect(root.querySelector("#count")?.textContent).toBe("2");
  });

  it("preserves same-shell instances without exposing stale route data to useRouteData()", async () => {
    const renderLog: Array<{ label: string; pathname: string }> = [];
    let shellMountCount = 0;

    function SharedShell({ children }: { children: ComponentChildren }) {
      const [shellId] = useState(() => ++shellMountCount);
      return h("section", { "data-shell-id": String(shellId) }, children);
    }

    function Page() {
      const data = useRouteData<{ label: string }>();
      const { pathname } = useLocation();
      renderLog.push({ label: data.label, pathname });
      return h("div", { id: "page" }, data.label);
    }

    const app = resolveApp(
      defineApp({
        shells: {
          app: "./shells/app.tsx",
        },
        routes: [
          route("/", "./routes/home.tsx", { render: "ssr", shell: "app" }),
          route("/next", "./routes/next.tsx", { render: "ssr", shell: "app" }),
        ],
      }),
    );

    root.innerHTML = '<section data-shell-id="1"><div id="page">start</div></section>';
    history.replaceState(null, "", "/");

    fetchSpy.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/next") {
        return createJsonResponse({ data: { label: "next" } });
      }

      throw new Error(`Unexpected fetch for ${url}`);
    });

    await initClientRouter({
      app,
      routeModules: {
        "./routes/home.tsx": async () => ({ default: Page }),
        "./routes/next.tsx": async () => ({ default: Page }),
      },
      shellModules: {
        "./shells/app.tsx": async () => ({ Shell: SharedShell }),
      },
      initialState: {
        data: { label: "start" },
        routeId: "home",
        url: "/",
      },
      root,
      findModuleKey: (_modules, file) => file,
    });

    renderLog.length = 0;
    await window.__PRACHT_NAVIGATE__!("/next");
    await flush();

    expect(root.textContent).toContain("next");
    expect(root.querySelector("section")?.getAttribute("data-shell-id")).toBe("1");
    expect(shellMountCount).toBe(1);
    expect(renderLog).not.toContainEqual({
      label: "start",
      pathname: "/next",
    });
  });

  it("hydrates the app notFound page at a url that matches no route", async () => {
    const app = resolveApp(
      defineApp({
        routes: [route("/", "./routes/home.tsx", { id: "home", render: "ssr" })],
        notFound: "./routes/not-found.tsx",
      }),
    );

    function NotFound() {
      const [clicked, setClicked] = useState(false);
      return h(
        "main",
        null,
        h("button", { id: "retry", onClick: () => setClicked(true) }, "Retry"),
        clicked ? "clicked" : "not clicked",
      );
    }

    history.replaceState(null, "", "/missing");
    root.innerHTML = '<main><button id="retry">Retry</button>not clicked</main>';

    await initClientRouter({
      app,
      routeModules: {
        "./routes/home.tsx": async () => ({ default: () => h("main", null, "home") }),
        "./routes/not-found.tsx": async () => ({ default: NotFound }),
      },
      shellModules: {},
      initialState: {
        data: null,
        routeId: "__pracht_not_found__",
        url: "/missing",
      },
      root,
      findModuleKey: (_modules, file) => file,
    });

    // Hydrated, so the page's own interactivity works.
    root.querySelector<HTMLButtonElement>("#retry")!.click();
    await flush();
    expect(root.textContent).toContain("clicked");
  });

  it("hydrates the app notFound page when the matched route's loader threw notFound()", async () => {
    const app = resolveApp(
      defineApp({
        shells: { public: "./shells/public.tsx", notfound: "./shells/notfound.tsx" },
        routes: [
          route("/posts/:slug", "./routes/post.tsx", {
            id: "post",
            render: "ssr",
            shell: "public",
          }),
        ],
        notFound: { component: "./routes/not-found.tsx", shell: "notfound" },
      }),
    );

    function NotFound() {
      const [clicked, setClicked] = useState(false);
      return h(
        "main",
        null,
        h("button", { id: "retry", onClick: () => setClicked(true) }, "Retry"),
        clicked ? "clicked" : "not clicked",
      );
    }
    const postRendered = vi.fn();

    history.replaceState(null, "", "/posts/missing");
    root.innerHTML =
      '<section class="nf-shell"><main><button id="retry">Retry</button>not clicked</main></section>';

    await initClientRouter({
      app,
      routeModules: {
        "./routes/post.tsx": async () => ({
          default: () => {
            postRendered();
            return h("main", null, "post");
          },
        }),
        "./routes/not-found.tsx": async () => ({ default: NotFound }),
      },
      shellModules: {
        "./shells/public.tsx": async () => ({
          Shell: ({ children }: { children: ComponentChildren }) =>
            h("section", { class: "public-shell" }, children),
        }),
        "./shells/notfound.tsx": async () => ({
          Shell: ({ children }: { children: ComponentChildren }) =>
            h("section", { class: "nf-shell" }, children),
        }),
      },
      initialState: {
        data: null,
        routeId: "__pracht_not_found__",
        url: "/posts/missing",
      },
      root,
      findModuleKey: (_modules, file) => file,
    });

    expect(postRendered).not.toHaveBeenCalled();
    expect(root.querySelector(".nf-shell")).not.toBeNull();
    expect(root.querySelector(".public-shell")).toBeNull();
    root.querySelector<HTMLButtonElement>("#retry")!.click();
    await flush();
    expect(root.textContent).toContain("clicked");
  });

  it("uses a document navigation for loader 404s instead of a shell boundary", async () => {
    const app = resolveApp(
      defineApp({
        shells: { public: "./shells/public.tsx" },
        routes: [
          route("/", "./routes/home.tsx", { id: "home", render: "ssr" }),
          route("/posts/:slug", "./routes/post.tsx", {
            id: "post",
            render: "ssr",
            shell: "public",
          }),
        ],
        notFound: "./routes/not-found.tsx",
      }),
    );
    const originalLocation = window.location;
    const documentNavigations: string[] = [];
    Object.defineProperty(window, "location", {
      configurable: true,
      value: {
        ...window.location,
        get href() {
          return "http://localhost/";
        },
        set href(value: string) {
          documentNavigations.push(value);
        },
        hash: "",
        origin: "http://localhost",
        pathname: "/",
        search: "",
      },
    });

    try {
      root.innerHTML = "<main>home</main>";
      fetchSpy.mockResolvedValue(
        createJsonResponse(
          {
            error: {
              message: "Post not found",
              name: "PrachtHttpError",
              status: 404,
            },
          },
          { status: 404 },
        ),
      );

      await initClientRouter({
        app,
        routeModules: {
          "./routes/home.tsx": async () => ({ default: () => h("main", null, "home") }),
          "./routes/post.tsx": async () => ({ default: () => h("main", null, "post") }),
          "./routes/not-found.tsx": async () => ({ default: () => h("main", null, "404") }),
        },
        shellModules: {
          "./shells/public.tsx": async () => ({
            Shell: ({ children }: { children: ComponentChildren }) => h("section", null, children),
            ErrorBoundary: () => h("p", null, "shell boundary"),
          }),
        },
        initialState: {
          data: null,
          routeId: "home",
          url: "/",
        },
        root,
        findModuleKey: (_modules, file) => file,
      });

      await window.__PRACHT_NAVIGATE__!("/posts/missing");

      expect(documentNavigations).toEqual(["/posts/missing"]);
      expect(root.textContent).not.toContain("shell boundary");
    } finally {
      Object.defineProperty(window, "location", {
        configurable: true,
        value: originalLocation,
      });
    }
  });
});

describe("navigate() URL-scheme safety", () => {
  let root: HTMLDivElement;
  let fetchSpy: ReturnType<typeof vi.fn>;
  let hrefSpy: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    document.body.innerHTML = "";
    root = document.createElement("div");
    document.body.appendChild(root);
    history.replaceState(null, "", "/");
    window.scrollTo = vi.fn();
    fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: null }), {
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchSpy);

    hrefSpy = vi.fn();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: {
        ...window.location,
        get href() {
          return "http://localhost/";
        },
        set href(v: string) {
          hrefSpy(v);
        },
        replace: vi.fn(),
        assign: vi.fn(),
        origin: "http://localhost",
        pathname: "/",
        search: "",
        hash: "",
      },
    });

    const app = resolveApp(
      defineApp({ routes: [route("/", "./routes/home.tsx", { render: "ssr" })] }),
    );
    await initClientRouter({
      app,
      routeModules: { "./routes/home.tsx": async () => ({ default: () => null }) },
      shellModules: {},
      initialState: { data: null, routeId: "home", url: "/" },
      root,
      findModuleKey: (_mods, file) => file,
    });
  });

  afterEach(() => {
    render(null, root);
    root.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete window.__PRACHT_NAVIGATE__;
    delete window.__PRACHT_ROUTER_READY__;
    delete globalThis.__PRACHT_ROUTE_DEFINITIONS__;
  });

  it("refuses javascript: URLs passed directly to __PRACHT_NAVIGATE__", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    await window.__PRACHT_NAVIGATE__!("javascript:alert(1)");
    expect(hrefSpy).not.toHaveBeenCalledWith(expect.stringContaining("javascript:"));
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringMatching(/refused.*unsafe|unsafe.*url/i),
    );
    consoleError.mockRestore();
  });

  it("refuses data: URLs passed directly to __PRACHT_NAVIGATE__", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    await window.__PRACHT_NAVIGATE__!("data:text/html,<script>alert(1)</script>");
    expect(hrefSpy).not.toHaveBeenCalledWith(expect.stringContaining("data:"));
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringMatching(/refused.*unsafe|unsafe.*url/i),
    );
    consoleError.mockRestore();
  });
});

describe("Form opaque-redirect safety", () => {
  let root: HTMLDivElement;
  let fetchSpy: ReturnType<typeof vi.fn>;
  let hrefSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    document.body.innerHTML = "";
    root = document.createElement("div");
    document.body.appendChild(root);
    fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    hrefSpy = vi.fn();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: {
        ...window.location,
        get href() {
          return "http://localhost/";
        },
        set href(v: string) {
          hrefSpy(v);
        },
        replace: vi.fn(),
        assign: vi.fn(),
        origin: "http://localhost",
        pathname: "/",
        search: "",
        hash: "",
      },
    });
  });

  afterEach(() => {
    render(null, root);
    root.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete window.__PRACHT_NAVIGATE__;
    delete window.__PRACHT_ROUTER_READY__;
    delete globalThis.__PRACHT_ROUTE_DEFINITIONS__;
  });

  it("does not assign javascript: action URL to window.location.href on opaque redirect", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    // Simulate a redirect response with no Location header; the Form's status
    // check (>= 300 && < 400) covers both real opaqueredirects and plain 3xx.
    fetchSpy.mockResolvedValue(new Response(null, { status: 302 }));

    render(h(Form, { action: "javascript:alert(1)", method: "post" }), root);
    const form = root.querySelector("form")!;

    const submitEvent = new Event("submit", { bubbles: true, cancelable: true });
    form.dispatchEvent(submitEvent);

    // Allow microtasks to flush
    await new Promise((r) => setTimeout(r, 0));

    expect(hrefSpy).not.toHaveBeenCalledWith(expect.stringContaining("javascript:"));
    consoleError.mockRestore();
  });
});
