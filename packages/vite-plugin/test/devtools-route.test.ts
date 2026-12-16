import { once } from "node:events";
import { Writable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ViteDevServer } from "vite";
import { describe, expect, it, vi } from "vitest";

import * as devtoolsModule from "../../framework/src/devtools.ts";
import * as frameworkServer from "../../framework/src/server.ts";
import { defineApp, resolveApiRoutes, resolveApp, route } from "../../framework/src/app.ts";
import { PRACHT_SERVER_MODULE_ID } from "../src/plugin-assets.ts";
import {
  createDevSSRMiddleware,
  DEVTOOLS_JSON_PATH,
  DEVTOOLS_PATH,
} from "../src/plugin-dev-ssr.ts";

function createServerMod(
  overrides: {
    agents?: Parameters<typeof defineApp>[0]["agents"];
    dataModules?: Record<string, () => Promise<unknown>>;
    routes?: ReturnType<typeof route>[];
  } = {},
) {
  const app = defineApp({
    agents: overrides.agents,
    middleware: { auth: "./middleware/auth.ts" },
    routes: overrides.routes ?? [
      route("/", "./routes/home.tsx", { id: "home", render: "ssr", shell: "public" }),
      route("/users/:id", "./routes/user.tsx", { middleware: ["auth"] }),
    ],
    shells: { public: "./shells/public.tsx" },
  });

  return {
    apiRoutes: resolveApiRoutes(["/src/api/health.ts"]),
    registry: {
      dataModules: overrides.dataModules,
      middlewareModules: {
        "./middleware/auth.ts": async () => ({
          middleware: async (_args: unknown, next: () => Promise<Response>) => next(),
        }),
      },
      routeModules: {
        "./routes/home.tsx": async () => ({
          Component: () => null,
          loader: async () => ({ ok: true }),
        }),
      },
      shellModules: {
        "./shells/public.tsx": async () => ({}),
      },
    },
    resolvedApp: resolveApp(app),
  };
}

function createStubServer(serverMod: ReturnType<typeof createServerMod>) {
  const warn = vi.fn();
  const server = {
    config: { logger: { error: vi.fn(), warn }, root: "/tmp/pracht-devtools-test" },
    ssrFixStacktrace: () => {},
    ssrLoadModule: async (id: string) => {
      if (id === "@pracht/core/error-overlay")
        return { buildErrorOverlayHtml: () => "<html>Error</html>" };
      if (id === "@pracht/core/server") return frameworkServer;
      if (id === "@pracht/core/devtools") return devtoolsModule;
      if (id === PRACHT_SERVER_MODULE_ID) return serverMod;
      if (id === "/src/api/health.ts") return { GET: async () => Response.json({ ok: true }) };
      throw new Error(`Unexpected ssrLoadModule id: ${id}`);
    },
    transformIndexHtml: async (_url: string, html: string) => html,
  } as unknown as ViteDevServer;

  return { server, warn };
}

function createRequest(url: string): IncomingMessage {
  return {
    headers: { accept: "text/html,application/xhtml+xml", host: "localhost" },
    method: "GET",
    url,
  } as unknown as IncomingMessage;
}

function createResponse() {
  const headers: Record<string, string> = {};
  const state = { body: "", ended: false, statusCode: 0 };
  const stream = new Writable({
    write(chunk, _encoding, done) {
      state.body += chunk.toString();
      done();
    },
    final(done) {
      state.ended = true;
      state.statusCode = res.statusCode;
      done();
    },
  });
  const res = Object.assign(stream, {
    getHeader(name: string) {
      return headers[name.toLowerCase()];
    },
    getHeaderNames() {
      return Object.keys(headers);
    },
    removeHeader(name: string) {
      delete headers[name.toLowerCase()];
    },
    setHeader(name: string, value: unknown) {
      headers[name.toLowerCase()] = String(value);
    },
    statusCode: 200,
  });

  return { headers, res: res as unknown as ServerResponse, state };
}

async function runMiddleware(server: ViteDevServer, url: string) {
  const middleware = createDevSSRMiddleware(server);
  const req = createRequest(url);
  const { headers, res, state } = createResponse();
  const next = vi.fn();
  await middleware(req, res, next);
  return { headers, next, state };
}

describe("dev middleware /_pracht devtools route", () => {
  it("serves the self-contained devtools HTML page", async () => {
    const serverMod = createServerMod();
    const { server, warn } = createStubServer(serverMod);

    const { headers, next, state } = await runMiddleware(server, DEVTOOLS_PATH);

    expect(next).not.toHaveBeenCalled();
    expect(state.statusCode).toBe(200);
    expect(headers["content-type"]).toContain("text/html");
    expect(state.body).toContain("<!DOCTYPE html>");
    expect(state.body).toContain("pracht");
    expect(state.body).toContain("/users/:id");
    expect(state.body).toContain("auth");
    expect(state.body).toContain("./routes/user.tsx");
    expect(state.body).toContain("/api/health");
    expect(warn).not.toHaveBeenCalled();
  });

  it("serves the app graph as JSON at /_pracht.json", async () => {
    const serverMod = createServerMod();
    const { server } = createStubServer(serverMod);

    const { headers, state } = await runMiddleware(server, DEVTOOLS_JSON_PATH);

    expect(state.statusCode).toBe(200);
    expect(headers["content-type"]).toContain("application/json");

    const graph = JSON.parse(state.body) as devtoolsModule.AppGraph;
    expect(graph.routes).toEqual([
      {
        file: "./routes/home.tsx",
        hydration: null,
        id: "home",
        loaderCache: null,
        loaderFile: null,
        middleware: [],
        path: "/",
        prefetch: null,
        render: "ssr",
        revalidate: null,
        shell: "public",
        shellFile: "./shells/public.tsx",
        speculation: null,
        streaming: null,
      },
      {
        file: "./routes/user.tsx",
        hydration: null,
        id: expect.any(String),
        loaderCache: null,
        loaderFile: null,
        middleware: ["auth"],
        path: "/users/:id",
        prefetch: null,
        render: null,
        revalidate: null,
        shell: null,
        shellFile: null,
        speculation: null,
        streaming: null,
      },
    ]);
    expect(graph.api).toEqual([
      {
        file: "/src/api/health.ts",
        hasDefaultHandler: false,
        methods: ["GET"],
        path: "/api/health",
      },
    ]);
    // Dev-only live state, merged on top of the static graph that `pracht
    // inspect --json` shares. Present and empty for an app that has served no
    // capability calls.
    expect((graph as unknown as { agentTraffic: unknown }).agentTraffic).toEqual({
      limit: 200,
      recorded: 0,
      events: [],
    });
  });

  it.each([false, true])(
    "records the 500 sent after a failed HTML transform (streaming=%s)",
    async (streaming) => {
      const { server } = createStubServer(
        createServerMod({
          routes: [route("/items/:id", "./routes/home.tsx", { streaming })],
        }),
      );
      const transform = vi
        .spyOn(server, "transformIndexHtml")
        .mockRejectedValueOnce(new Error("Broken transform"));
      const middleware = createDevSSRMiddleware(server);
      const page = createResponse();
      const finished = once(page.res, "finish");
      await middleware(createRequest("/items/123"), page.res, vi.fn());
      await finished;
      expect(page.state.statusCode).toBe(500);
      expect(transform.mock.calls[0][1].includes("data-pracht-stream-prefix-end")).toBe(streaming);

      const history = createResponse();
      await middleware(createRequest(DEVTOOLS_JSON_PATH), history.res, vi.fn());
      expect(JSON.parse(history.state.body).pageRequests).toEqual([
        expect.objectContaining({ pattern: "/items/:id", kind: "document", status: 500 }),
      ]);
    },
  );

  it("keeps bounded, per-server page timings without request values", async () => {
    const mod = createServerMod({ routes: [route("/items/:id", "./routes/home.tsx")] });
    const { server } = createStubServer(mod);
    const middleware = createDevSSRMiddleware(server);
    async function read(path: string) {
      const { res, state } = createResponse();
      await middleware(createRequest(path), res, vi.fn());
      return state.body;
    }
    for (let i = 0; i < 50; i++) await read("/items/private?search=secret");
    expect(JSON.parse(await read("/items/private?_data=1")).data).toEqual({ ok: true });
    const { pageRequests } = JSON.parse(await read(DEVTOOLS_JSON_PATH));
    expect(pageRequests).toHaveLength(50);
    expect(pageRequests[0]).toMatchObject({
      pattern: "/items/:id",
      kind: "state",
      status: 200,
      loader: expect.any(Number),
    });
    expect(pageRequests[1].kind).toBe("document");
    expect(JSON.stringify(pageRequests)).not.toMatch(/private|secret/);
    const html = await read(DEVTOOLS_PATH + "?live=1");
    expect(html).toContain('http-equiv="refresh"');
    expect(html).toContain("Recent page requests");
    expect(html).toContain("<td>state</td>");
    expect(await read(DEVTOOLS_PATH)).not.toContain('http-equiv="refresh"');
    const fresh = await runMiddleware(server, DEVTOOLS_JSON_PATH);
    expect(JSON.parse(fresh.state.body).pageRequests).toEqual([]);
  });

  it("reports an unusable MCP OAuth verifier as blocked", async () => {
    const serverMod = createServerMod({
      agents: {
        mcp: {
          auth: {
            resource: "https://app.example/mcp",
            authorizationServers: ["https://auth.example"],
            verify: "/src/server/mcp-token.ts",
          },
        },
      },
      dataModules: {
        "/src/server/mcp-token.ts": async () => ({ default: "not a function" }),
      },
    });
    const { server } = createStubServer(serverMod);

    const { state } = await runMiddleware(server, DEVTOOLS_JSON_PATH);

    const graph = JSON.parse(state.body) as devtoolsModule.AppGraph;
    expect(graph.mcpAuthenticated).toBe(true);
    expect(graph.mcpRuntimeStatus).toBe("blocked");
    expect(graph.mcpUnavailableReasons).toEqual([
      'MCP token verifier failed to load: agents.mcp.auth.verify module "/src/server/mcp-token.ts" has no default-exported function.',
    ]);
  });

  it("warns once and lets devtools win when an app route collides in dev", async () => {
    const serverMod = createServerMod({
      routes: [route("/_pracht", "./routes/collide.tsx", { id: "collide" })],
    });
    const { server, warn } = createStubServer(serverMod);
    const middleware = createDevSSRMiddleware(server);

    const first = createResponse();
    await middleware(createRequest(DEVTOOLS_PATH), first.res, vi.fn());
    expect(first.state.body).toContain("<!DOCTYPE html>");
    expect(first.state.body).toContain("devtools");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain(DEVTOOLS_PATH);

    const second = createResponse();
    await middleware(createRequest(DEVTOOLS_PATH), second.res, vi.fn());
    expect(second.state.body).toContain("devtools");
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("dev middleware Server-Timing header", () => {
  it("emits phase durations on SSR page responses", async () => {
    const serverMod = createServerMod();
    const { server } = createStubServer(serverMod);

    const { headers, state } = await runMiddleware(server, "/");

    expect(state.statusCode).toBe(200);
    expect(headers["content-type"]).toContain("text/html");
    expect(headers["server-timing"]).toMatch(
      /^mw;dur=\d+(\.\d+)?, loader;dur=\d+(\.\d+)?, render;dur=\d+(\.\d+)?$/,
    );
  });
});
