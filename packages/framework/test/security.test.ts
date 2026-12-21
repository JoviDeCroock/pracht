import { describe, expect, it, vi } from "vitest";

import {
  buildPathFromSegments,
  defineApp,
  handlePrachtRequest,
  normalizeResponseHeaders,
  redirect,
  resolveApiRoutes,
  resolveApp,
  route,
} from "../src/index.ts";
import { applyHeaders, assertSafeHeaderValue } from "../src/runtime-headers.ts";
import { buildRedirectResponse } from "../src/runtime-middleware.ts";
import { shouldExposeServerErrors } from "../src/runtime-errors.ts";

describe("normalizeResponseHeaders", () => {
  it.each([
    ["HEAD", 200],
    ["204", 204],
    ["205", 205],
    ["304", 304],
  ])("removes content-length from a null-body %s response", (_label, status) => {
    const response = normalizeResponseHeaders(
      new Response(null, { status, headers: { "content-length": "42", "x-test": "kept" } }),
    );

    expect(response.headers.get("content-length")).toBeNull();
    expect(response.headers.get("x-test")).toBe("kept");
    expect(response.body).toBeNull();
  });

  it("preserves representation metadata when the Response carries a body", () => {
    const response = normalizeResponseHeaders(
      new Response("representation", { headers: { "content-length": "14" } }),
    );

    expect(response.headers.get("content-length")).toBe("14");
  });
});

describe("buildRedirectResponse", () => {
  const baseUrl = "http://localhost/page";

  it("rejects javascript: redirect targets", () => {
    expect(() => buildRedirectResponse("javascript:alert(1)", { baseUrl, method: "GET" })).toThrow(
      /unsafe redirect/i,
    );
  });

  it("rejects data: redirect targets", () => {
    expect(() =>
      buildRedirectResponse("data:text/html,<script>alert(1)</script>", {
        baseUrl,
        method: "GET",
      }),
    ).toThrow(/unsafe redirect/i);
  });

  it("rejects CR/LF in the redirect target", () => {
    expect(() =>
      buildRedirectResponse("/safe\r\nSet-Cookie: admin=1", { baseUrl, method: "GET" }),
    ).toThrow(/CR\/LF/);
  });

  it("preserves the original relative form in Location", () => {
    const response = buildRedirectResponse("/login?next=/home", {
      baseUrl,
      method: "GET",
    });
    expect(response.headers.get("location")).toBe("/login?next=/home");
  });

  it("defaults to 303 for non-safe methods", () => {
    const response = buildRedirectResponse("/login", { baseUrl, method: "POST" });
    expect(response.status).toBe(303);
  });

  it("defaults to 302 for GET", () => {
    const response = buildRedirectResponse("/login", { baseUrl, method: "GET" });
    expect(response.status).toBe(302);
  });

  it("honors explicit status override", () => {
    const response = buildRedirectResponse("/login", {
      baseUrl,
      method: "POST",
      status: 307,
    });
    expect(response.status).toBe(307);
  });
});

describe("redirect helper", () => {
  it("defaults to 302 without request method context", () => {
    expect(redirect("/login").status).toBe(302);
  });

  it("defaults to 303 for unsafe methods when method is provided", () => {
    expect(redirect("/login", { method: "POST" }).status).toBe(303);
  });

  it("defaults to 303 for unsafe methods when request is provided", () => {
    const response = redirect("/login", {
      request: new Request("http://localhost/dashboard", { method: "POST" }),
    });
    expect(response.status).toBe(303);
  });

  it("honors explicit numeric status overrides", () => {
    expect(redirect("/login", 307).status).toBe(307);
  });

  it("honors explicit option status overrides", () => {
    expect(redirect("/login", { method: "POST", status: 307 }).status).toBe(307);
  });
});

describe("middleware redirect integration", () => {
  it("rejects javascript: returned from middleware via the redirect() helper", async () => {
    const app = defineApp({
      middleware: { auth: "./middleware/auth.ts" },
      routes: [route("/dashboard", "./routes/dashboard.tsx", { middleware: ["auth"] })],
    });

    const response = await handlePrachtRequest({
      app,
      registry: {
        middlewareModules: {
          "./middleware/auth.ts": async () => ({
            middleware: async () => redirect("javascript:alert(1)"),
          }),
        },
        routeModules: {
          "./routes/dashboard.tsx": async () => ({ Component: () => null }),
        },
      },
      request: new Request("http://localhost/dashboard"),
    });

    // The redirect() helper throws on unsafe schemes, which surfaces as a
    // route error (500) rather than honoring the dangerous Location.
    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(response.headers.get("location")).toBeNull();
  });
});

describe("applyHeaders / assertSafeHeaderValue", () => {
  it("rejects values with CR or LF", () => {
    expect(() => assertSafeHeaderValue("x-foo", "safe\r\nInjected: 1")).toThrow(/CR or LF/);
    expect(() => assertSafeHeaderValue("x-foo", "safe\nInjected: 1")).toThrow(/CR or LF/);
  });

  it("applyHeaders rejects CRLF-bearing values", () => {
    const headers = new Headers();
    expect(() => applyHeaders(headers, { "x-foo": "line1\r\nline2" })).toThrow(/CR or LF/);
  });

  it("applyHeaders accepts normal values", () => {
    const headers = new Headers();
    applyHeaders(headers, { "x-foo": "bar" });
    expect(headers.get("x-foo")).toBe("bar");
  });
});

describe("buildPathFromSegments dynamic param safety", () => {
  const app = defineApp({
    routes: [route("/blog/:slug", "./routes/post.tsx"), route("/docs/*", "./routes/docs.tsx")],
  });
  const resolved = resolveApp(app);
  const paramRoute = resolved.routes.find((r) => r.path === "/blog/:slug")!;
  const catchAllRoute = resolved.routes.find((r) => r.path === "/docs/*")!;

  it("rejects dot segments in normal dynamic params", () => {
    expect(() =>
      buildPathFromSegments(paramRoute.segments, {
        slug: "..",
      }),
    ).toThrow(/unsafe dynamic route param segment/i);
  });

  it("rejects traversal sequences in catch-all params", () => {
    expect(() =>
      buildPathFromSegments(catchAllRoute.segments, {
        "*": "../../etc/passwd",
      }),
    ).toThrow(/unsafe dynamic route param segment/i);
  });

  it("encodes backslashes and NUL bytes in catch-all", () => {
    const result = buildPathFromSegments(catchAllRoute.segments, {
      "*": "foo\\..\\bar\0",
    });
    expect(result).not.toMatch(/\\/);
    expect(result).not.toContain("\u0000");
  });

  it("preserves forward slashes between catch-all components", () => {
    const result = buildPathFromSegments(catchAllRoute.segments, {
      "*": "guides/deep/topic",
    });
    expect(result).toBe("/docs/guides/deep/topic");
  });
});

// Static route dot segments would be copied directly into prerender output
// paths, so reject them before SSG/ISG can write files.
describe("static route path segment validation", () => {
  it("rejects dot segments in static route paths", () => {
    const app = defineApp({
      routes: [route("/safe/../escape", "./routes/escape.tsx", { render: "ssg" })],
    });

    expect(() => resolveApp(app)).toThrow(/unsafe static route segment/i);
  });

  it("rejects raw backslashes in static route paths", () => {
    const app = defineApp({
      routes: [route("/safe\\..\\escape", "./routes/escape.tsx", { render: "ssg" })],
    });

    expect(() => resolveApp(app)).toThrow(/unsafe static route segment/i);
  });
});

describe("_data=1 route-state bypass is gated by Sec-Fetch-Site", () => {
  const app = defineApp({
    routes: [route("/", "./routes/home.tsx")],
  });
  const registry = {
    routeModules: {
      "./routes/home.tsx": async () => ({
        Component: () => null,
        loader: async () => ({ secret: "top-secret" }),
      }),
    },
  };

  it("serves HTML (not JSON) when _data=1 comes from a cross-site navigation", async () => {
    const response = await handlePrachtRequest({
      app,
      registry,
      request: new Request("http://localhost/?_data=1", {
        headers: { "sec-fetch-site": "cross-site" },
      }),
    });

    expect(response.headers.get("content-type") ?? "").toContain("text/html");
  });

  it("serves HTML (not JSON) when _data=1 comes from a same-site sibling origin", async () => {
    const response = await handlePrachtRequest({
      app,
      registry,
      request: new Request("http://localhost/?_data=1", {
        headers: { "sec-fetch-site": "same-site" },
      }),
    });

    expect(response.headers.get("content-type") ?? "").toContain("text/html");
  });

  it("honors _data=1 when Sec-Fetch-Site is same-origin", async () => {
    const response = await handlePrachtRequest({
      app,
      registry,
      request: new Request("http://localhost/?_data=1", {
        headers: { "sec-fetch-site": "same-origin" },
      }),
    });

    expect(response.headers.get("content-type") ?? "").toContain("application/json");
  });

  it("honors _data=1 when Origin matches and Sec-Fetch-Site is absent", async () => {
    const response = await handlePrachtRequest({
      app,
      registry,
      request: new Request("http://localhost/?_data=1", {
        headers: { origin: "http://localhost" },
      }),
    });

    expect(response.headers.get("content-type") ?? "").toContain("application/json");
  });

  it("serves HTML when _data=1 has only a cross-origin Referer", async () => {
    const response = await handlePrachtRequest({
      app,
      registry,
      request: new Request("http://localhost/?_data=1", {
        headers: { referer: "https://attacker.example/link" },
      }),
    });

    expect(response.headers.get("content-type") ?? "").toContain("text/html");
  });

  it("always honors the explicit route-state header", async () => {
    const response = await handlePrachtRequest({
      app,
      registry,
      request: new Request("http://localhost/", {
        headers: { "x-pracht-route-state-request": "1" },
      }),
    });
    expect(response.headers.get("content-type") ?? "").toContain("application/json");
  });
});

describe("API CSRF / same-origin enforcement", () => {
  const app = defineApp({
    routes: [route("/", "./routes/home.tsx")],
  });
  const apiRoutes = resolveApiRoutes(["/src/api/delete.ts"]);
  const registry = {
    apiModules: {
      "/src/api/delete.ts": async () => ({
        POST: async () => new Response("deleted", { status: 200 }),
      }),
    },
  };

  it("blocks a POST with Sec-Fetch-Site: cross-site", async () => {
    const response = await handlePrachtRequest({
      app,
      apiRoutes,
      registry,
      request: new Request("http://localhost/api/delete", {
        method: "POST",
        headers: { "sec-fetch-site": "cross-site" },
      }),
    });

    expect(response.status).toBe(403);
  });

  it("blocks a POST whose Origin mismatches the request URL", async () => {
    const response = await handlePrachtRequest({
      app,
      apiRoutes,
      registry,
      request: new Request("http://localhost/api/delete", {
        method: "POST",
        headers: { origin: "https://evil.example" },
      }),
    });

    expect(response.status).toBe(403);
  });

  it("blocks a POST with Sec-Fetch-Site: same-site", async () => {
    const response = await handlePrachtRequest({
      app,
      apiRoutes,
      registry,
      request: new Request("http://localhost/api/delete", {
        method: "POST",
        headers: { "sec-fetch-site": "same-site" },
      }),
    });

    expect(response.status).toBe(403);
  });

  it("allows a POST with same-origin Sec-Fetch-Site", async () => {
    const response = await handlePrachtRequest({
      app,
      apiRoutes,
      registry,
      request: new Request("http://localhost/api/delete", {
        method: "POST",
        headers: { "sec-fetch-site": "same-origin" },
      }),
    });

    expect(response.status).toBe(200);
  });

  it("allows a POST with matching Origin header", async () => {
    const response = await handlePrachtRequest({
      app,
      apiRoutes,
      registry,
      request: new Request("http://localhost/api/delete", {
        method: "POST",
        headers: { origin: "http://localhost" },
      }),
    });

    expect(response.status).toBe(200);
  });

  it("allows a POST from non-browser callers (no Origin / Sec-Fetch-Site / Referer)", async () => {
    const response = await handlePrachtRequest({
      app,
      apiRoutes,
      registry,
      request: new Request("http://localhost/api/delete", { method: "POST" }),
    });

    expect(response.status).toBe(200);
  });

  it("can be opted out via api.requireSameOrigin: false", async () => {
    const openApp = defineApp({
      api: { requireSameOrigin: false },
      routes: [route("/", "./routes/home.tsx")],
    });

    const response = await handlePrachtRequest({
      app: openApp,
      apiRoutes,
      registry,
      request: new Request("http://localhost/api/delete", {
        method: "POST",
        headers: { "sec-fetch-site": "cross-site" },
      }),
    });

    expect(response.status).toBe(200);
  });

  // The check is read for truthiness, so `0` would silently turn it off.
  it.each([0, "", "false"])("rejects api.requireSameOrigin %j", (value) => {
    expect(() =>
      resolveApp(
        defineApp({
          api: { requireSameOrigin: value as unknown as boolean },
          routes: [route("/", "./routes/home.tsx")],
        }),
      ),
    ).toThrow(/defineApp\(\{ api\.requireSameOrigin \}\) must be a boolean/);
  });
});

/**
 * A WebSocket handshake is a GET, so the method-based CSRF check alone would
 * wave it through — but browsers do not apply CORS to WebSocket. Without an
 * origin check any page on the web could open a cookie-authenticated socket
 * to the app (cross-site WebSocket hijacking).
 */
describe("same-origin enforcement on WebSocket upgrades", () => {
  const app = defineApp({
    routes: [route("/", "./routes/home.tsx")],
  });
  const apiRoutes = resolveApiRoutes(["/src/api/ws.ts"]);
  const registry = {
    apiModules: {
      "/src/api/ws.ts": async () => ({
        GET: async () => new Response("would upgrade", { status: 200 }),
      }),
    },
  };

  function upgradeRequest(headers: Record<string, string>): Request {
    return new Request("http://localhost/api/ws", {
      headers: { connection: "Upgrade", upgrade: "websocket", ...headers },
    });
  }

  it("blocks an upgrade with Sec-Fetch-Site: cross-site", async () => {
    const response = await handlePrachtRequest({
      app,
      apiRoutes,
      registry,
      request: upgradeRequest({ "sec-fetch-site": "cross-site" }),
    });

    expect(response.status).toBe(403);
    await expect(response.text()).resolves.toContain("WebSocket");
  });

  it("blocks cross-site upgrades before page loaders can return a handshake", async () => {
    const loader = vi.fn(async () => new Response("would upgrade"));
    const response = await handlePrachtRequest({
      app: defineApp({
        routes: [route("/chat", "./routes/chat.tsx")],
      }),
      registry: {
        routeModules: {
          "./routes/chat.tsx": async () => ({
            loader,
            default: () => null,
          }),
        },
      },
      request: new Request("http://localhost/chat", {
        headers: {
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-fetch-site": "cross-site",
        },
      }),
    });

    expect(response.status).toBe(403);
    expect(loader).not.toHaveBeenCalled();
  });

  it("blocks an upgrade whose Origin mismatches the request URL", async () => {
    const response = await handlePrachtRequest({
      app,
      apiRoutes,
      registry,
      request: upgradeRequest({ origin: "https://evil.example" }),
    });

    expect(response.status).toBe(403);
  });

  it("blocks an upgrade with Sec-Fetch-Site: same-site (sibling subdomains)", async () => {
    const response = await handlePrachtRequest({
      app,
      apiRoutes,
      registry,
      request: upgradeRequest({ "sec-fetch-site": "same-site" }),
    });

    expect(response.status).toBe(403);
  });

  it("allows an upgrade with matching Origin", async () => {
    const response = await handlePrachtRequest({
      app,
      apiRoutes,
      registry,
      request: upgradeRequest({ origin: "http://localhost" }),
    });

    expect(response.status).toBe(200);
  });

  it("allows an upgrade from non-browser callers (no provenance headers)", async () => {
    const response = await handlePrachtRequest({
      app,
      apiRoutes,
      registry,
      request: upgradeRequest({}),
    });

    expect(response.status).toBe(200);
  });

  it("leaves ordinary cross-origin GETs alone", async () => {
    const response = await handlePrachtRequest({
      app,
      apiRoutes,
      registry,
      request: new Request("http://localhost/api/ws", {
        headers: { "sec-fetch-site": "cross-site" },
      }),
    });

    expect(response.status).toBe(200);
  });

  it("can be opted out via api.requireSameOrigin: false", async () => {
    const response = await handlePrachtRequest({
      app: defineApp({
        api: { requireSameOrigin: false },
        routes: [route("/", "./routes/home.tsx")],
      }),
      apiRoutes,
      registry,
      request: upgradeRequest({ "sec-fetch-site": "cross-site" }),
    });

    expect(response.status).toBe(200);
  });
});

describe("shouldExposeServerErrors in production", () => {
  it("returns false when NODE_ENV=production even if debugErrors is true", () => {
    const originalEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(shouldExposeServerErrors({ debugErrors: true })).toBe(false);
      expect(warn).toHaveBeenCalled();
    } finally {
      if (originalEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalEnv;
      warn.mockRestore();
    }
  });

  it("honors debugErrors outside production", () => {
    const originalEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "development";
    try {
      expect(shouldExposeServerErrors({ debugErrors: true })).toBe(true);
    } finally {
      if (originalEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalEnv;
    }
  });
});
