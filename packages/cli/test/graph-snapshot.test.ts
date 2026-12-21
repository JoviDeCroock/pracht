import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defineCapability } from "@pracht/capabilities";
import {
  serializeAppRoutes,
  serializeCapabilities,
  withWebmcpRoutes,
  type ResolvedRoute,
} from "@pracht/core";
import { describe, expect, it } from "vitest";

import {
  diffGraphSnapshots,
  effectiveMiddlewareChains,
  formatPlanMarkdown,
  formatPlanText,
  GRAPH_SNAPSHOT_VERSION,
  normalizeGraphSnapshot,
  readGraphSnapshotFromDisk,
  serializeAccessConfig,
  serializeGraphSnapshot,
  writeGraphSnapshot,
  type GraphSnapshot,
} from "../src/graph-snapshot.js";

function makeRoute(path: string, overrides: Record<string, unknown> = {}) {
  return {
    file: `./routes${path === "/" ? "/index" : path}.tsx`,
    hydration: null,
    id: path === "/" ? "index" : path.slice(1).replaceAll("/", "-"),
    loaderCache: null,
    loaderFile: null,
    middleware: [],
    path,
    prefetch: null,
    render: "ssr",
    revalidate: null,
    shell: null,
    shellFile: null,
    speculation: null,
    streaming: null,
    ...overrides,
  };
}

interface MiddlewareOverrides {
  /** `defineApp({ agents })`, which decides whether an MCP tool is served. */
  agents?: Parameters<typeof effectiveMiddlewareChains>[0]["agents"];
  /** `api.middleware`. */
  apiMiddleware?: string[];
  notFoundMiddleware?: string[];
  /** Name → module; every other name resolves to `./middleware/<name>.ts`. */
  registry?: Record<string, string>;
}

/**
 * A snapshot whose `middlewareChains` are derived the way the live graph
 * derives them, from the routes' and capabilities' own middleware lists.
 */
function makeSnapshot(overrides: Partial<GraphSnapshot> & MiddlewareOverrides = {}): GraphSnapshot {
  const { agents, apiMiddleware, notFoundMiddleware, registry, ...rest } = overrides;
  const snapshot: GraphSnapshot = {
    prachtGraphVersion: GRAPH_SNAPSHOT_VERSION,
    mode: "manifest",
    routes: [],
    api: [],
    capabilities: [],
    mcpEndpoint: null,
    mcpAuthenticated: false,
    mcpAuth: null,
    constraints: [],
    ...rest,
  };
  if (rest.middlewareChains) return snapshot;
  const names = [
    ...(apiMiddleware ?? []),
    ...(notFoundMiddleware ?? []),
    ...snapshot.routes.flatMap((route) => route.middleware),
    ...snapshot.capabilities.flatMap((capability) => capability.middleware),
  ];
  const chains = effectiveMiddlewareChains({
    agents,
    registry: {
      ...Object.fromEntries(names.map((name) => [name, `./middleware/${name}.ts`])),
      ...registry,
    },
    apiMiddleware,
    routes: snapshot.routes,
    notFound: notFoundMiddleware && { middleware: notFoundMiddleware },
    capabilities: snapshot.capabilities,
  });
  return Object.keys(chains).length > 0 ? { ...snapshot, middlewareChains: chains } : snapshot;
}

describe("normalizeGraphSnapshot", () => {
  it("sorts routes and api by path for stable git diffs", () => {
    const snapshot = normalizeGraphSnapshot(
      makeSnapshot({
        routes: [makeRoute("/b"), makeRoute("/a")],
        api: [
          { file: "/src/api/z.ts", hasDefaultHandler: false, methods: ["GET"], path: "/api/z" },
          { file: "/src/api/a.ts", hasDefaultHandler: false, methods: ["GET"], path: "/api/a" },
        ],
      }),
    );

    expect(snapshot.routes.map((route) => route.path)).toEqual(["/a", "/b"]);
    expect(snapshot.api.map((route) => route.path)).toEqual(["/api/a", "/api/z"]);
  });

  it("serializes identically regardless of input order", () => {
    const left = makeSnapshot({ routes: [makeRoute("/a"), makeRoute("/b")] });
    const right = makeSnapshot({ routes: [makeRoute("/b"), makeRoute("/a")] });

    expect(serializeGraphSnapshot(left)).toBe(serializeGraphSnapshot(right));
  });

  it("only serializes the destructive MCP opt-in when it is enabled", () => {
    expect(JSON.parse(serializeGraphSnapshot(makeSnapshot()))).not.toHaveProperty("mcpDestructive");
    expect(
      JSON.parse(serializeGraphSnapshot(makeSnapshot({ mcpDestructive: true }))).mcpDestructive,
    ).toBe(true);
  });

  it("normalizes snapshots written before streaming metadata existed", () => {
    const route = makeRoute("/legacy");
    // @ts-expect-error -- an older committed snapshot has no streaming field.
    delete route.streaming;

    const snapshot = normalizeGraphSnapshot(makeSnapshot({ routes: [route] }));

    expect(snapshot.routes[0].streaming).toBeNull();
  });

  it("does not commit the WebMCP untrustedContent annotation", () => {
    const capability = {
      agentPolicy: null,
      description: "Search notes.",
      effect: "read",
      hasUi: false as const,
      httpPath: "/api/capabilities/notes/search",
      input: null,
      middleware: [],
      name: "notes.search",
      output: null,
      source: "./capabilities/notes-search.ts",
      title: "Search notes",
      transports: ["http", "webmcp"],
    };
    expect(
      serializeGraphSnapshot(
        makeSnapshot({ capabilities: [{ ...capability, webmcpUntrustedContent: true }] }),
      ),
    ).toBe(serializeGraphSnapshot(makeSnapshot({ capabilities: [capability] })));
  });

  it("marks a snapshot committed by @pracht/cli 1.16 stale only for its format version", async () => {
    // Written by the published 1.16.1 CLI: no `streaming` on routes, and
    // capability keys in that release's order.
    const published = `{
  "prachtGraphVersion": 2,
  "mode": "manifest",
  "routes": [
    {
      "file": "./routes/notes.tsx",
      "hydration": null,
      "id": "notes",
      "loaderCache": null,
      "loaderFile": null,
      "middleware": [],
      "path": "/notes",
      "prefetch": null,
      "render": "ssr",
      "revalidate": null,
      "shell": null,
      "shellFile": null,
      "speculation": null
    }
  ],
  "api": [],
  "capabilities": [
    {
      "agentPolicy": null,
      "description": "Search notes.",
      "effect": "read",
      "hasUi": false,
      "httpPath": "/api/capabilities/notes/search",
      "input": {
        "type": "object",
        "properties": {},
        "additionalProperties": false
      },
      "middleware": [],
      "name": "notes.search",
      "output": {
        "type": "object"
      },
      "source": "./capabilities/notes-search.ts",
      "title": "Search notes",
      "transports": [
        "http",
        "mcp",
        "webmcp"
      ],
      "mcpScopes": [
        "notes:read"
      ],
      "webmcpRoutes": [
        "/notes"
      ]
    }
  ],
  "mcpEndpoint": "/mcp",
  "mcpAuthenticated": false,
  "mcpAuth": null,
  "constraints": []
}
`;
    const routes = [
      { path: "/notes", id: "notes", file: "./routes/notes.tsx", middleware: [], render: "ssr" },
    ] as unknown as ResolvedRoute[];
    const capabilities = withWebmcpRoutes(
      await serializeCapabilities(
        { "notes.search": "./capabilities/notes-search.ts" },
        {
          loadModule: async () => ({
            default: defineCapability({
              title: "Search notes",
              description: "Search notes.",
              effect: "read",
              input: { type: "object", properties: {}, additionalProperties: false },
              output: { type: "object" },
              expose: { http: true, mcp: { scopes: ["notes:read"] }, webmcp: true },
              run: () => ({}),
            }),
          }),
          readSource: () => "",
        },
        { strict: true },
      ),
      [{ ...routes[0], capabilities: ["notes.search"] }],
    );
    const live = makeSnapshot({
      routes: serializeAppRoutes(routes),
      capabilities,
      mcpEndpoint: "/mcp",
    });

    // Format 3 records access config and middleware chains that format 2
    // never did, so the old file is stale; for an app with no access config,
    // rewriting it changes only the version, the `streaming` field and the
    // (empty) chain of every entry point.
    const committed = JSON.parse(published) as GraphSnapshot;
    expect(serializeGraphSnapshot(committed)).not.toBe(serializeGraphSnapshot(live));
    expect(JSON.parse(serializeGraphSnapshot(live)).middlewareChains).toEqual({
      api: [],
      "capability notes.search": [],
      "capability notes.search via network": [],
      "route /notes": [],
    });
    expect(
      serializeGraphSnapshot(live)
        .replaceAll(',\n      "streaming": null', "")
        .replace(/\n  "middlewareChains": \{[\s\S]*?\n  \},/, "")
        .replace('"prachtGraphVersion": 3', '"prachtGraphVersion": 2'),
    ).toBe(published);
  });
});

describe("diffGraphSnapshots", () => {
  it("reports identical graphs", () => {
    const snapshot = makeSnapshot({ routes: [makeRoute("/")] });
    const diff = diffGraphSnapshots(snapshot, snapshot);

    expect(diff.identical).toBe(true);
    expect(diff.addedRoutes).toEqual([]);
  });

  it("detects added, removed, and changed routes", () => {
    const base = makeSnapshot({
      routes: [
        makeRoute("/"),
        makeRoute("/dashboard", { middleware: ["auth"] }),
        makeRoute("/legacy"),
      ],
    });
    const head = makeSnapshot({
      routes: [
        makeRoute("/"),
        makeRoute("/dashboard", {
          markdown: true,
          middleware: ["auth", "audit"],
          render: "spa",
          streaming: true,
        }),
        makeRoute("/pricing", { render: "isg", revalidate: { kind: "time", seconds: 3600 } }),
      ],
    });

    const diff = diffGraphSnapshots(base, head);

    expect(diff.identical).toBe(false);
    expect(diff.addedRoutes.map((route) => route.path)).toEqual(["/pricing"]);
    expect(diff.removedRoutes.map((route) => route.path)).toEqual(["/legacy"]);
    expect(diff.changedRoutes).toEqual([
      {
        path: "/dashboard",
        changes: [
          { field: "render", from: "ssr", to: "spa" },
          { field: "streaming", from: null, to: true },
          { field: "markdown", from: null, to: true },
        ],
      },
    ]);
    // Middleware is compared as the route's effective chain.
    expect(diff.middlewareChanges).toEqual([
      {
        entry: "route /dashboard",
        from: [{ name: "auth", module: "./middleware/auth.ts" }],
        to: [
          { name: "auth", module: "./middleware/auth.ts" },
          { name: "audit", module: "./middleware/audit.ts" },
        ],
        loosened: false,
      },
    ]);
  });

  it("detects api and constraint changes", () => {
    const base = makeSnapshot({
      api: [
        {
          file: "/src/api/health.ts",
          hasDefaultHandler: false,
          methods: ["GET"],
          path: "/api/health",
        },
      ],
      constraints: [{ kind: "require-head", pattern: "**" }],
    });
    const head = makeSnapshot({
      api: [
        {
          file: "/src/api/health.ts",
          hasDefaultHandler: false,
          methods: ["GET", "POST"],
          path: "/api/health",
        },
        {
          file: "/src/api/webhooks/stripe.ts",
          hasDefaultHandler: false,
          methods: ["POST"],
          path: "/api/webhooks/stripe",
        },
      ],
      constraints: [
        { kind: "require-head", pattern: "**" },
        { kind: "require-middleware", pattern: "/app/**", middleware: ["auth"] },
      ],
    });

    const diff = diffGraphSnapshots(base, head);

    expect(diff.addedApi.map((route) => route.path)).toEqual(["/api/webhooks/stripe"]);
    expect(diff.changedApi).toEqual([
      {
        path: "/api/health",
        changes: [{ field: "methods", from: ["GET"], to: ["GET", "POST"] }],
      },
    ]);
    expect(diff.addedConstraints).toEqual([
      { kind: "require-middleware", pattern: "/app/**", middleware: ["auth"] },
    ]);
    expect(diff.removedConstraints).toEqual([]);
  });
});

describe("plan formatters", () => {
  const base = makeSnapshot({ routes: [makeRoute("/dashboard", { middleware: ["auth"] })] });
  const head = makeSnapshot({
    routes: [
      makeRoute("/dashboard", { middleware: ["auth", "audit"] }),
      makeRoute("/pricing", { render: "isg", shell: "public" }),
    ],
  });

  it("formats a readable text plan", () => {
    const text = formatPlanText(diffGraphSnapshots(base, head), { base: "origin/main" });

    expect(text).toContain("Pracht plan (base: origin/main)");
    expect(text).toContain("+ route /pricing");
    expect(text).toContain("render=isg");
    expect(text).toContain("shell=public");
    expect(text).toContain("~ middleware route /dashboard  [auth] → [auth, audit]");
  });

  it("formats markdown with a diff fence and summary", () => {
    const markdown = formatPlanMarkdown(diffGraphSnapshots(base, head), {
      base: "origin/main",
      budgets: new Map([["/pricing", { gzipBytes: 4300, limitBytes: 25600, ok: true }]]),
    });

    expect(markdown).toContain("### App graph changes (base: `origin/main`)");
    expect(markdown).toContain("1 added, 1 middleware chain change.");
    expect(markdown).toContain("```diff");
    expect(markdown).toContain("+ route /pricing");
    expect(markdown).toMatch(/\(4\.\dkb gz \/ 25\.0kb limit\)/);
  });

  it("reports no changes for identical graphs", () => {
    expect(formatPlanText(diffGraphSnapshots(base, base), { base: "origin/main" })).toContain(
      "No app graph changes.",
    );
  });
});

// ---------------------------------------------------------------------------
// Capabilities: the agent-facing half of the graph
// ---------------------------------------------------------------------------

function makeCapability(overrides: Record<string, unknown> = {}) {
  return {
    agentPolicy: "require",
    description: "Find notes matching a query.",
    effect: "read",
    hasUi: false as const,
    httpPath: "/api/capabilities/notes/search",
    input: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1 },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
      required: ["query"],
      additionalProperties: false,
    },
    middleware: ["auth"],
    name: "notes.search",
    output: { type: "object", properties: { notes: { type: "array" } } },
    source: "./capabilities/notes-search.ts",
    title: "Search notes",
    transports: ["http"],
    ...overrides,
  };
}

function diffCapability(overrides: Record<string, unknown>) {
  return diffGraphSnapshots(
    makeSnapshot({ capabilities: [makeCapability()] }),
    makeSnapshot({ capabilities: [makeCapability(overrides)] }),
  );
}

describe("capability diff", () => {
  it("flags adding a WebMCP tool to a route as an agent-surface widening", () => {
    const diff = diffGraphSnapshots(
      makeSnapshot({ routes: [makeRoute("/notes")] }),
      makeSnapshot({ routes: [makeRoute("/notes", { capabilities: ["notes.search"] })] }),
    );

    expect(diff.changedRoutes[0]?.changes).toContainEqual({
      field: "capabilities",
      from: null,
      to: ["notes.search"],
    });
    expect(diff.widensAgentSurface).toBe(true);
  });

  it("flags enabling the MCP endpoint as an agent-surface widening", () => {
    const capability = makeCapability({ transports: ["mcp"], httpPath: null });
    const diff = diffGraphSnapshots(
      makeSnapshot({ capabilities: [capability] }),
      makeSnapshot({ capabilities: [capability], mcpEndpoint: "/mcp" }),
    );

    expect(diff.mcpEndpointChange).toEqual({
      field: "mcpEndpoint",
      from: null,
      to: "/mcp",
    });
    expect(diff.widensAgentSurface).toBe(true);
    expect(formatPlanText(diff, { base: "origin/main" })).toContain(
      "! mcp endpoint /mcp enabled — declared MCP capabilities are now reachable by agents",
    );
  });

  it("flags enabling destructive MCP tools as an agent-surface widening", () => {
    const capability = makeCapability({
      effect: "destructive",
      transports: ["mcp"],
      httpPath: null,
    });
    const base = makeSnapshot({ capabilities: [capability], mcpEndpoint: "/mcp" });
    const enabled = diffGraphSnapshots(
      base,
      makeSnapshot({
        capabilities: [capability],
        mcpEndpoint: "/mcp",
        mcpDestructive: true,
      }),
    );

    expect(enabled.mcpDestructiveChange).toEqual({
      field: "mcpDestructive",
      from: false,
      to: true,
    });
    expect(enabled.widensAgentSurface).toBe(true);
    expect(formatPlanText(enabled, { base: "origin/main" })).toContain(
      "! mcp destructive tools enabled",
    );

    const disabled = diffGraphSnapshots(
      makeSnapshot({ mcpEndpoint: "/mcp", mcpDestructive: true }),
      makeSnapshot({ mcpEndpoint: "/mcp" }),
    );
    expect(disabled.widensAgentSurface).toBe(false);
    expect(formatPlanText(disabled, { base: "origin/main" })).toContain(
      "- mcp destructive tools disabled",
    );
  });

  it("reports moving or disabling the MCP endpoint without a widening alarm", () => {
    const moved = diffGraphSnapshots(
      makeSnapshot({ mcpEndpoint: "/mcp" }),
      makeSnapshot({ mcpEndpoint: "/agent/mcp" }),
    );
    expect(moved.widensAgentSurface).toBe(false);
    expect(formatPlanText(moved, { base: "origin/main" })).toContain(
      "~ mcp endpoint /mcp → /agent/mcp",
    );

    const disabled = diffGraphSnapshots(makeSnapshot({ mcpEndpoint: "/mcp" }), makeSnapshot());
    expect(disabled.widensAgentSurface).toBe(false);
    expect(formatPlanText(disabled, { base: "origin/main" })).toContain(
      "- mcp endpoint /mcp disabled",
    );
  });

  it("tracks OAuth protection and warns when it is removed from a live endpoint", () => {
    const enabled = diffGraphSnapshots(
      makeSnapshot({ mcpEndpoint: "/mcp" }),
      makeSnapshot({ mcpEndpoint: "/mcp", mcpAuthenticated: true }),
    );
    expect(enabled.mcpAuthenticationChange).toEqual({
      field: "mcpAuthenticated",
      from: false,
      to: true,
    });
    expect(enabled.widensAgentSurface).toBe(false);
    expect(formatPlanText(enabled, { base: "origin/main" })).toContain(
      "+ mcp oauth protection enabled",
    );

    const disabled = diffGraphSnapshots(
      makeSnapshot({ mcpEndpoint: "/mcp", mcpAuthenticated: true }),
      makeSnapshot({ mcpEndpoint: "/mcp" }),
    );
    expect(disabled.widensAgentSurface).toBe(true);
    expect(formatPlanText(disabled, { base: "origin/main" })).toContain(
      "! mcp oauth protection disabled — remote MCP endpoint no longer requires bearer tokens",
    );
  });

  it("tracks OAuth policy fields and flags guard weakening", () => {
    const auth = {
      authorizationServers: ["https://auth.example"],
      requiredScopes: ["notes.read", "notes.write"],
      resource: "https://app.example/mcp",
      scopesSupported: ["notes.read", "notes.write"],
      verify: "./server/mcp-token.ts",
    };
    const base = makeSnapshot({
      mcpEndpoint: "/mcp",
      mcpAuthenticated: true,
      mcpAuth: auth,
    });
    const head = makeSnapshot({
      mcpEndpoint: "/mcp",
      mcpAuthenticated: true,
      mcpAuth: {
        ...auth,
        authorizationServers: [...auth.authorizationServers, "https://other.example"],
        requiredScopes: ["notes.read"],
        resource: "https://api.example/mcp",
        verify: "./server/other-token.ts",
      },
    });

    const diff = diffGraphSnapshots(base, head);
    expect(diff.mcpAuthChanges.map((change) => change.field)).toEqual([
      "resource",
      "authorizationServers",
      "requiredScopes",
      "verify",
    ]);
    expect(diff.widensAgentSurface).toBe(true);
    const text = formatPlanText(diff, { base: "origin/main" });
    expect(text).toContain("! mcp oauth authorizationServers:");
    expect(text).toContain("! mcp oauth requiredScopes:");
    expect(text).toContain("~ mcp oauth resource:");
  });

  it("does not classify adding a required OAuth scope as a widening", () => {
    const auth = {
      authorizationServers: ["https://auth.example"],
      requiredScopes: ["notes.read"],
      resource: "https://app.example/mcp",
      scopesSupported: ["notes.read", "notes.write"],
      verify: "./server/mcp-token.ts",
    };
    const diff = diffGraphSnapshots(
      makeSnapshot({ mcpEndpoint: "/mcp", mcpAuthenticated: true, mcpAuth: auth }),
      makeSnapshot({
        mcpEndpoint: "/mcp",
        mcpAuthenticated: true,
        mcpAuth: { ...auth, requiredScopes: ["notes.read", "notes.write"] },
      }),
    );

    expect(diff.widensAgentSurface).toBe(false);
    expect(formatPlanText(diff, { base: "origin/main" })).toContain("~ mcp oauth requiredScopes:");
  });

  it("flags a capability becoming reachable by remote agents", () => {
    const diff = diffCapability({ transports: ["http", "mcp"] });

    expect(diff.widensAgentSurface).toBe(true);
    expect(diff.capabilityChanges[0]).toMatchObject({
      kind: "exposure-added",
      capability: "notes.search",
      severity: "warn",
    });
    expect(diff.capabilityChanges[0].detail).toContain("reachable by agents");
  });

  it("flags agentPolicy being downgraded, but not strengthened", () => {
    expect(diffCapability({ agentPolicy: "observe" }).capabilityChanges[0]).toMatchObject({
      kind: "policy-weakened",
      severity: "warn",
    });

    const strengthened = diffGraphSnapshots(
      makeSnapshot({ capabilities: [makeCapability({ agentPolicy: null })] }),
      makeSnapshot({ capabilities: [makeCapability()] }),
    );
    expect(strengthened.widensAgentSurface).toBe(false);
    expect(strengthened.capabilityChanges[0].kind).toBe("policy-strengthened");
  });

  it("flags middleware being dropped", () => {
    const diff = diffCapability({ middleware: [] });

    expect(diff.capabilityChanges).toEqual([]);
    // Direct invocation and HTTP dispatch both lost it.
    expect(diff.middlewareChanges).toEqual([
      expect.objectContaining({ entry: "capability notes.search", loosened: true }),
      expect.objectContaining({ entry: "capability notes.search via network", loosened: true }),
    ]);
    expect(diff.widensAgentSurface).toBe(true);
  });

  it("flags a destructive capability being reclassified", () => {
    const diff = diffGraphSnapshots(
      makeSnapshot({ capabilities: [makeCapability({ effect: "destructive" })] }),
      makeSnapshot({ capabilities: [makeCapability({ effect: "write" })] }),
    );

    expect(diff.capabilityChanges[0]).toMatchObject({ kind: "effect-changed", severity: "warn" });
  });

  it("separates a new exposed capability from a new private one", () => {
    const exposed = diffGraphSnapshots(
      makeSnapshot(),
      makeSnapshot({
        capabilities: [makeCapability()],
      }),
    );
    expect(exposed.capabilityChanges[0]).toMatchObject({ kind: "added", severity: "warn" });
    expect(exposed.widensAgentSurface).toBe(true);

    const privateOne = diffGraphSnapshots(
      makeSnapshot(),
      makeSnapshot({ capabilities: [makeCapability({ transports: [], httpPath: null })] }),
    );
    expect(privateOne.capabilityChanges[0]).toMatchObject({ kind: "added", severity: "info" });
    expect(privateOne.widensAgentSurface).toBe(false);
  });

  it("reports removals without alarm", () => {
    const diff = diffGraphSnapshots(
      makeSnapshot({ capabilities: [makeCapability()] }),
      makeSnapshot(),
    );

    expect(diff.capabilityChanges[0]).toMatchObject({ kind: "removed", severity: "info" });
    expect(diff.widensAgentSurface).toBe(false);
  });

  it("catches input schema widenings, including nested bounds", () => {
    const details = (input: Record<string, unknown>) =>
      diffCapability({ input }).capabilityChanges.map((change) => change.detail);

    expect(details({ ...makeCapability().input, required: [] })).toContain(
      "input: no longer requires query",
    );

    expect(details({ ...makeCapability().input, additionalProperties: true })).toContain(
      "input: additionalProperties opened up",
    );

    expect(
      details({
        ...makeCapability().input,
        properties: {
          query: { type: "string", minLength: 1 },
          limit: { type: "integer", minimum: 1, maximum: 5000 },
        },
      }),
    ).toContain("input.limit: maximum raised (50 → 5000)");

    expect(
      details({
        ...makeCapability().input,
        properties: {
          query: { type: "string", minLength: 1 },
          limit: { type: "integer", minimum: 1 },
        },
      }),
    ).toContain("input.limit: maximum raised (50 → unbounded)");
  });

  it("stays quiet on narrowings and on no change", () => {
    const narrowed = diffCapability({
      input: {
        ...makeCapability().input,
        properties: {
          query: { type: "string", minLength: 1 },
          limit: { type: "integer", minimum: 1, maximum: 20 },
        },
      },
    });
    expect(narrowed.capabilityChanges).toEqual([]);

    const unchanged = diffCapability({});
    expect(unchanged.capabilityChanges).toEqual([]);
    expect(unchanged.identical).toBe(true);
  });

  it("treats a snapshot without capabilities as having none", () => {
    const legacy = makeSnapshot();
    // @ts-expect-error — a snapshot committed before capabilities were tracked.
    delete legacy.capabilities;

    expect(diffGraphSnapshots(legacy, makeSnapshot()).capabilityChanges).toEqual([]);
  });
});

describe("plan formatters with capability changes", () => {
  const base = makeSnapshot({ capabilities: [makeCapability()] });
  const head = makeSnapshot({ capabilities: [makeCapability({ transports: ["http", "mcp"] })] });

  it("marks widenings in the text plan", () => {
    const text = formatPlanText(diffGraphSnapshots(base, head), { base: "origin/main" });

    expect(text).toContain("! capability notes.search  now exposed via mcp");
    expect(text).toContain("widens what agents can reach");
  });

  it("headlines widenings above the markdown diff", () => {
    const markdown = formatPlanMarkdown(diffGraphSnapshots(base, head), { base: "origin/main" });

    expect(markdown).toContain("⚠️ **This change widens what agents can reach");
    expect(markdown).toContain("1 capability change.");
    expect(markdown).toContain("! capability notes.search");
  });

  it("says nothing extra when the agent surface did not move", () => {
    const renamed = makeSnapshot({
      capabilities: [makeCapability({ httpPath: "/api/search" })],
    });
    const markdown = formatPlanMarkdown(diffGraphSnapshots(base, renamed), {
      base: "origin/main",
    });

    expect(markdown).not.toContain("widens what agents can reach");
    expect(markdown).toContain("~ capability notes.search  HTTP path");
  });
});

// ---------------------------------------------------------------------------
// App-level access config: API middleware, same-origin, agent trust settings
// ---------------------------------------------------------------------------

// Real Ed25519 public keys: the snapshot only records material the verifier can use.
const KEY_A = "cV0kXWRRfDlPS0hRfEFPS0hRfEFPS0hRfEFPS0hRfEE";
const KEY_B = "s5n91rPm5ymJjl--scT4WWq7HE9kUdj-6sVe5r__xgc";

describe("access config diff", () => {
  const webBotAuth = {
    directories: ["https://agents.example"],
    keys: [{ kid: "staff", x: KEY_A }],
    policy: "require" as const,
    requireComponents: ["@method", "@path"],
  };

  type Side = Partial<GraphSnapshot> & MiddlewareOverrides;

  function plan(base: Side, head: Side) {
    const diff = diffGraphSnapshots(makeSnapshot(base), makeSnapshot(head));
    return { diff, text: formatPlanText(diff, { base: "origin/main" }) };
  }

  it("flags dropping, reordering or inserting ahead of API middleware, not appending", () => {
    const loosened = plan({ apiMiddleware: ["auth", "rateLimit"] }, { apiMiddleware: ["auth"] });
    expect(loosened.diff.middlewareChanges).toEqual([
      expect.objectContaining({ entry: "api", loosened: true }),
    ]);
    expect(loosened.diff.widensAgentSurface).toBe(true);
    expect(loosened.text).toContain("! middleware api  [auth, rateLimit] → [auth]");
    expect(loosened.text).toContain("weakens a guard (! lines)");

    // A middleware that answers the request itself skips every guard after it.
    expect(
      plan({ apiMiddleware: ["auth", "audit"] }, { apiMiddleware: ["audit", "auth"] }).text,
    ).toContain("! middleware api  [auth, audit] → [audit, auth]");
    expect(plan({ apiMiddleware: ["auth"] }, { apiMiddleware: ["cache", "auth"] }).text).toContain(
      "! middleware api  [auth] → [cache, auth]",
    );

    const appended = plan({ apiMiddleware: ["auth"] }, { apiMiddleware: ["auth", "audit"] });
    expect(appended.diff.widensAgentSurface).toBe(false);
    expect(appended.text).toContain("~ middleware api  [auth] → [auth, audit]");
  });

  it("reports a repeated entry appended to a chain", () => {
    const repeated = plan(
      { apiMiddleware: ["auth", "audit"] },
      { apiMiddleware: ["auth", "audit", "auth"] },
    );
    expect(repeated.diff.identical).toBe(false);
    expect(repeated.diff.widensAgentSurface).toBe(false);
    expect(repeated.text).toContain("~ middleware api  [auth, audit] → [auth, audit, auth]");
  });

  it("flags a chain entry that now runs a different module", () => {
    const swapped = plan(
      { apiMiddleware: ["auth"], registry: { auth: "./middleware/auth.ts" } },
      { apiMiddleware: ["auth"], registry: { auth: "./middleware/other.ts" } },
    );
    expect(swapped.diff.widensAgentSurface).toBe(true);
    expect(swapped.text).toContain(
      "! middleware api  [auth (./middleware/auth.ts)] → [auth (./middleware/other.ts)]",
    );

    // A registered name no chain runs is not part of any request.
    const registered = plan({}, { registry: { cache: "./middleware/cache.ts" } });
    expect(registered.diff.identical).toBe(true);
  });

  it("flags API middleware added ahead of a capability's own guard", () => {
    const guarded = makeCapability({ middleware: ["auth"] });
    const prepended = plan(
      { capabilities: [guarded] },
      { apiMiddleware: ["redirect"], capabilities: [guarded] },
    );
    // Appending to `api.middleware` is safe for API routes, but HTTP dispatch
    // runs it ahead of the capability's own middleware.
    expect(prepended.text).toContain("~ middleware api  [] → [redirect]");
    expect(prepended.text).toContain(
      "! middleware capability notes.search via network  [auth] → [redirect, auth]",
    );
    expect(prepended.text).not.toContain("middleware capability notes.search  ");
    expect(prepended.diff.widensAgentSurface).toBe(true);

    // A private capability is only invoked in-process, without `api.middleware`.
    const internal = makeCapability({ middleware: ["auth"], transports: [], httpPath: null });
    expect(
      plan({ capabilities: [internal] }, { apiMiddleware: ["redirect"], capabilities: [internal] })
        .diff.widensAgentSurface,
    ).toBe(false);
  });

  it("flags loosening a route's, the notFound page's or a capability's middleware chain", () => {
    const route = plan(
      { routes: [makeRoute("/dashboard", { middleware: ["auth"] })] },
      { routes: [makeRoute("/dashboard", { middleware: [] })] },
    );
    expect(route.diff.widensAgentSurface).toBe(true);
    expect(route.diff.changedRoutes).toEqual([]);
    expect(route.text).toContain("! middleware route /dashboard  [auth] → []");
    expect(
      plan(
        { routes: [makeRoute("/dashboard", { middleware: ["auth"] })] },
        { routes: [makeRoute("/dashboard", { middleware: ["auth", "audit"] })] },
      ).text,
    ).toContain("~ middleware route /dashboard  [auth] → [auth, audit]");

    const notFound = plan({ notFoundMiddleware: ["auth"] }, { notFoundMiddleware: [] });
    expect(notFound.diff.widensAgentSurface).toBe(true);
    expect(notFound.text).toContain("! middleware notFound  [auth] → []");
    // Deleting the custom page is not a stripped guard.
    const deleted = plan({ notFoundMiddleware: ["auth"] }, {});
    expect(deleted.diff).toMatchObject({ notFoundChange: "removed", widensAgentSurface: false });
    expect(deleted.text).toContain("- notFound");
    expect(deleted.text).not.toContain("middleware notFound");

    const reordered = plan(
      { capabilities: [makeCapability({ middleware: ["auth", "audit"] })] },
      { capabilities: [makeCapability({ middleware: ["audit", "auth"] })] },
    );
    expect(reordered.text).toContain(
      "! middleware capability notes.search  [auth, audit] → [audit, auth]",
    );
    const inserted = plan(
      { capabilities: [makeCapability({ middleware: ["auth"] })] },
      { capabilities: [makeCapability({ middleware: ["cache", "auth"] })] },
    );
    expect(inserted.diff.middlewareChanges).toEqual([
      expect.objectContaining({ entry: "capability notes.search", loosened: true }),
      expect.objectContaining({ entry: "capability notes.search via network", loosened: true }),
    ]);

    // An added or removed route is reported as such, not as a chain change.
    expect(
      plan({}, { routes: [makeRoute("/dashboard", { middleware: ["auth"] })] }).diff
        .middlewareChanges,
    ).toEqual([]);
  });

  it("compares a capability's direct chain apart from the network paths it serves", () => {
    // Moving a guard into `api.middleware` keeps it on the network path but
    // strips it from direct invocation.
    const moved = plan(
      { capabilities: [makeCapability({ middleware: ["auth"] })] },
      { apiMiddleware: ["auth"], capabilities: [makeCapability({ middleware: [] })] },
    );
    expect(moved.text).toContain("! middleware capability notes.search  [auth] → []");
    expect(moved.text).not.toContain("via network");
    expect(moved.diff.widensAgentSurface).toBe(true);

    // Losing every network transport leaves direct invocation as it was.
    const unexposed = plan(
      { apiMiddleware: ["audit"], capabilities: [makeCapability()] },
      {
        apiMiddleware: ["audit"],
        capabilities: [makeCapability({ transports: [], httpPath: null })],
      },
    );
    expect(unexposed.diff.middlewareChanges).toEqual([]);

    // An MCP tool the endpoint does not serve runs no network chain: no
    // endpoint, or a scoped tool on an endpoint without OAuth.
    const mcpOnly = (overrides: Record<string, unknown> = {}) =>
      makeCapability({ transports: ["mcp"], httpPath: null, ...overrides });
    for (const [agents, capability] of [
      [undefined, mcpOnly()],
      [{ mcp: {} }, mcpOnly({ mcpScopes: ["notes:read"] })],
    ] as const) {
      const inactive = plan(
        { agents, capabilities: [capability] },
        { agents, apiMiddleware: ["audit"], capabilities: [capability] },
      );
      expect(inactive.diff.middlewareChanges.map(({ entry }) => entry)).toEqual(["api"]);
      expect(inactive.diff.widensAgentSurface).toBe(false);
    }
    const served = plan(
      { agents: { mcp: {} }, capabilities: [mcpOnly()] },
      { agents: { mcp: {} }, apiMiddleware: ["audit"], capabilities: [mcpOnly()] },
    );
    expect(served.text).toContain(
      "! middleware capability notes.search via network  [auth] → [audit, auth]",
    );
  });

  it("flags an added entry point that lacks middleware a removed one ran", () => {
    const renamed = plan(
      { routes: [makeRoute("/team/:id", { middleware: ["auth"] }), makeRoute("/about")] },
      { routes: [makeRoute("/team/:slug"), makeRoute("/about")] },
    );
    expect(renamed.text).toContain(
      "! middleware route /team/:slug  added without [auth], which removed route /team/:id had",
    );
    expect(renamed.diff.widensAgentSurface).toBe(true);
    expect(
      plan(
        { routes: [makeRoute("/team/:id", { middleware: ["auth"] })] },
        { routes: [makeRoute("/newteam/:id")] },
      ).text,
    ).toContain(
      "! middleware route /newteam/:id  added without [auth], which removed route /team/:id had",
    );

    // A route with the same pattern is compared with that route only.
    const paired = plan(
      {
        routes: [
          makeRoute("/team/:id", { middleware: ["auth"] }),
          makeRoute("/admin", { middleware: ["admin"] }),
        ],
      },
      { routes: [makeRoute("/team/:slug", { middleware: ["auth"] }), makeRoute("/public")] },
    );
    expect(paired.diff.middlewareChanges).toEqual([
      expect.objectContaining({ entry: "route /public", replaces: ["route /admin"] }),
    ]);

    expect(
      plan(
        { capabilities: [makeCapability()] },
        { capabilities: [makeCapability({ name: "notes.find", middleware: [] })] },
      ).text,
    ).toContain(
      "! middleware capability notes.find  added without [auth], which removed capability notes.search had",
    );

    // A capability whose contract turned unreadable has not gone anywhere.
    const unread = plan(
      { capabilities: [makeCapability()], routes: [] },
      {
        capabilities: [makeCapability({ middleware: [], unverifiedContract: true })],
        routes: [makeRoute("/about")],
      },
    );
    expect(unread.diff.middlewareChanges).toEqual([]);
  });

  it("flags turning off the API same-origin check", () => {
    const disabled = plan({}, { apiRequireSameOrigin: false });
    expect(disabled.diff.widensAgentSurface).toBe(true);
    expect(disabled.text).toContain("! config api.requireSameOrigin: true → false");

    const enabled = plan({ apiRequireSameOrigin: false }, {});
    expect(enabled.diff.widensAgentSurface).toBe(false);
    expect(enabled.text).toContain("~ config api.requireSameOrigin: false → true");
  });

  it("flags relaxing the Web Bot Auth policy, including removing the block", () => {
    const relaxed = plan({ webBotAuth }, { webBotAuth: { ...webBotAuth, policy: "observe" } });
    expect(relaxed.diff.widensAgentSurface).toBe(true);
    expect(relaxed.text).toContain("! config agents.webBotAuth.policy: require → observe");

    const removed = plan({ webBotAuth }, {});
    expect(removed.diff.widensAgentSurface).toBe(true);
    expect(removed.text).toContain("! config agents.webBotAuth.policy: require → observe");
    // Dropping trust roots is not a loosening; dropping a requirement is.
    expect(removed.text).toContain(
      `~ config agents.webBotAuth.keys: [{"kid":"staff","x":"${KEY_A}"}] → []`,
    );
    expect(removed.text).toContain(
      "! config agents.webBotAuth.requireComponents: [@method, @path] → []",
    );

    const required = plan({}, { webBotAuth });
    expect(required.text).toContain("~ config agents.webBotAuth.policy: observe → require");
    // A new trusted key or directory is a loosening even while tightening the policy.
    expect(required.text).toContain(`! config agents.webBotAuth.keys: [] → [{"kid":"staff"`);
    expect(required.text).toContain(
      "! config agents.webBotAuth.directories: [] → [https://agents.example]",
    );
  });

  it("flags a key whose kid, agent label or material changed", () => {
    for (const key of [
      { kid: "partner", x: KEY_A },
      { agent: "partner.example", kid: "staff", x: KEY_A },
      { kid: "staff", x: KEY_B },
    ]) {
      const changed = plan({ webBotAuth }, { webBotAuth: { ...webBotAuth, keys: [key] } });
      expect(changed.diff.configChanges.map((change) => change.field)).toEqual([
        "agents.webBotAuth.keys",
      ]);
      expect(changed.diff.widensAgentSurface).toBe(true);
    }
  });

  it("judges required components by the signatures the verifier accepts", () => {
    // `@target-uri` contains `@path`, so requiring it is stricter.
    const stricter = plan(
      { webBotAuth },
      { webBotAuth: { ...webBotAuth, requireComponents: ["@method", "@target-uri"] } },
    );
    expect(stricter.diff.widensAgentSurface).toBe(false);
    expect(stricter.text).toContain(
      "~ config agents.webBotAuth.requireComponents: [@method, @path] → [@method, @target-uri]",
    );
    const looser = plan(
      { webBotAuth: { ...webBotAuth, requireComponents: ["@method", "@target-uri"] } },
      { webBotAuth },
    );
    expect(looser.diff.widensAgentSurface).toBe(true);

    // Every signature must already cover `@authority`, and an origin is an
    // origin with or without a trailing slash; neither is a change.
    expect(
      plan(
        { webBotAuth: { ...webBotAuth, requireComponents: ["@authority", "@method", "@path"] } },
        {
          webBotAuth: {
            ...webBotAuth,
            directories: ["https://agents.example/"],
            requireComponents: ["@path", "@method"],
          },
        },
      ).diff.identical,
    ).toBe(true);
  });

  it("flags new MCP browser origins and dropping human approval", () => {
    const widened = plan(
      { mcpAllowedOrigins: ["https://a.example"], confirmationMode: "human" },
      { mcpAllowedOrigins: ["https://a.example", "https://b.example"] },
    );
    expect(widened.diff.widensAgentSurface).toBe(true);
    expect(widened.text).toContain(
      "! config agents.mcp.allowedOrigins: [https://a.example] → [https://a.example, https://b.example]",
    );
    expect(widened.text).toContain("! config agents.confirmation.mode: human → token");

    const narrowed = plan(
      { mcpAllowedOrigins: ["https://a.example"] },
      { confirmationMode: "human" },
    );
    expect(narrowed.diff.widensAgentSurface).toBe(false);
    expect(narrowed.text).toContain("~ config agents.mcp.allowedOrigins: [https://a.example] → []");
    expect(narrowed.text).toContain("~ config agents.confirmation.mode: token → human");
  });

  it("ignores reordering unordered settings", () => {
    const base = makeSnapshot({
      capabilities: [makeCapability({ transports: ["mcp"], mcpScopes: ["a", "b"] })],
      mcpAllowedOrigins: ["https://a.example", "https://b.example"],
      webBotAuth: { ...webBotAuth, requireComponents: ["@method", "@path"] },
    });
    const head = makeSnapshot({
      capabilities: [makeCapability({ transports: ["mcp"], mcpScopes: ["b", "a"] })],
      mcpAllowedOrigins: ["https://b.example", "https://a.example"],
      webBotAuth: { ...webBotAuth, requireComponents: ["@path", "@method"] },
    });
    expect(diffGraphSnapshots(base, head).identical).toBe(true);
    expect(serializeGraphSnapshot(head)).toBe(serializeGraphSnapshot(base));
  });

  it("refuses to vouch for access changes against a baseline that predates them", () => {
    // Format 2 never recorded access config: its absence is not "no middleware".
    const diff = diffGraphSnapshots(
      { ...makeSnapshot(), prachtGraphVersion: 2 },
      makeSnapshot({ apiMiddleware: ["auth"] }),
    );
    // Unknown is not widened: the plan says it cannot tell, not that it got looser.
    expect(diff).toMatchObject({
      accessUnrecorded: true,
      configChanges: [],
      identical: false,
      middlewareChanges: [],
      widensAgentSurface: false,
    });
    const text = formatPlanText(diff, { base: "origin/main" });
    expect(text).toContain("! access baseline unrecorded");
    expect(text).toContain("Access changes are unknown: the baseline predates access recording.");
    expect(text).not.toContain("weakens a guard");
    const markdown = formatPlanMarkdown(diff, { base: "origin/main" });
    expect(markdown).toContain("! access baseline unrecorded");
    expect(markdown).toContain("**Access changes are unknown");
    expect(markdown).not.toContain("weakens a guard");
    expect(diffGraphSnapshots(makeSnapshot(), makeSnapshot()).accessUnrecorded).toBe(false);
  });

  it("still compares route and capability middleware by name against an older baseline", () => {
    const legacy = (middleware: string[]) => ({
      ...makeSnapshot({ routes: [makeRoute("/dashboard", { middleware })] }),
      middlewareChains: undefined,
      prachtGraphVersion: 2,
    });
    const diff = diffGraphSnapshots(
      legacy(["auth"]),
      makeSnapshot({ routes: [makeRoute("/dashboard", { middleware: [] })] }),
    );
    expect(diff.middlewareChanges).toEqual([
      expect.objectContaining({ entry: "route /dashboard", loosened: true }),
    ]);
    expect(diff.widensAgentSurface).toBe(true);
  });

  it("counts access config and middleware chain changes in the markdown summary", () => {
    const diff = diffGraphSnapshots(
      makeSnapshot({ apiMiddleware: ["auth"] }),
      makeSnapshot({ apiRequireSameOrigin: false }),
    );
    const markdown = formatPlanMarkdown(diff, { base: "origin/main" });
    expect(markdown).toContain("1 access config change, 1 middleware chain change.");
    expect(markdown).toContain(
      "⚠️ **This change widens what agents can reach or weakens a guard.**",
    );
    expect(markdown).toContain("! middleware api  [auth] → []");
  });

  it("writes only non-default settings and round-trips them", () => {
    const defaults = normalizeGraphSnapshot(
      makeSnapshot({
        apiMiddleware: [],
        mcpAllowedOrigins: [],
        webBotAuth: { directories: [], keys: [], policy: "observe", requireComponents: [] },
      }),
    );
    expect(serializeGraphSnapshot(defaults)).toBe(serializeGraphSnapshot(makeSnapshot()));

    const configured = normalizeGraphSnapshot(
      makeSnapshot({
        apiMiddleware: ["auth"],
        apiRequireSameOrigin: false,
        confirmationMode: "human",
        mcpAllowedOrigins: ["https://a.example"],
        notFoundMiddleware: ["auth"],
        routes: [makeRoute("/dashboard", { middleware: ["auth"] })],
        webBotAuth,
      }),
    );
    expect(Object.keys(configured.middlewareChains ?? {})).toEqual([
      "api",
      "notFound",
      "route /dashboard",
    ]);
    expect(diffGraphSnapshots(configured, configured).identical).toBe(true);

    const root = mkdtempSync(join(tmpdir(), "pracht-access-snapshot-"));
    try {
      writeGraphSnapshot(root, configured);
      const reread = readGraphSnapshotFromDisk(root);
      expect(reread && serializeGraphSnapshot(reread)).toBe(serializeGraphSnapshot(configured));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps the rest of the Web Bot Auth block when one committed entry is malformed", () => {
    const reread = normalizeGraphSnapshot(
      makeSnapshot({
        webBotAuth: { ...webBotAuth, keys: [null, ...webBotAuth.keys] },
      } as unknown as Partial<GraphSnapshot>),
    );
    expect(reread.webBotAuth).toEqual(webBotAuth);
  });
});

describe("serializeAccessConfig", () => {
  it("records nothing for an app that keeps the defaults", async () => {
    expect(await serializeAccessConfig({})).toEqual({});
    expect(
      await serializeAccessConfig({
        agents: { webBotAuth: { policy: "observe" } },
        api: { requireSameOrigin: true },
      }),
    ).toEqual({});
  });

  it("records each kid's key the way the verifier resolves it", async () => {
    const access = await serializeAccessConfig({
      agents: {
        confirmation: { mode: "human" },
        mcp: { allowedOrigins: ["https://b.example", "https://a.example"] },
        webBotAuth: {
          // The verifier uses the first entry for a kid; the second is dead.
          keys: [
            { kid: "staff", x: KEY_A, agent: "staff.example" },
            { kid: "staff", x: KEY_B },
            { x: KEY_B },
          ],
        },
      },
      api: { requireSameOrigin: false },
    });
    expect(access).toMatchObject({
      apiRequireSameOrigin: false,
      confirmationMode: "human",
      mcpAllowedOrigins: ["https://a.example", "https://b.example"],
    });
    expect(access.webBotAuth?.keys).toEqual([
      { kid: expect.stringMatching(/^[\w-]{43}$/), x: KEY_B },
      { agent: "staff.example", kid: "staff", x: KEY_A },
    ]);
  });

  it("refuses key material the verifier could not use", async () => {
    await expect(
      serializeAccessConfig({
        agents: { webBotAuth: { keys: [{ x: KEY_A }, { x: undefined as unknown as string }] } },
      }),
    ).rejects.toThrow(
      "defineApp({ agents.webBotAuth.keys[1].x }) must be a 43-character base64url Ed25519 public key, got undefined.",
    );
  });

  it("describes malformed key material without echoing it", async () => {
    const secret = "not-a-key-but-maybe-a-secret";
    const error = await serializeAccessConfig({
      agents: { webBotAuth: { keys: [{ x: secret }] } },
    }).catch((caught: unknown) => caught as Error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(`got a string of length ${secret.length}.`);
    expect((error as Error).message).not.toContain(secret);
  });
});

describe("effectiveMiddlewareChains", () => {
  const registry = { audit: "./middleware/audit.ts", auth: "./middleware/auth.ts" };
  const capability = (overrides: Record<string, unknown> = {}) =>
    makeCapability({
      middleware: ["audit"],
      ...overrides,
    }) as GraphSnapshot["capabilities"][number];

  it("records each entry point's chain in run order, with modules", () => {
    expect(
      effectiveMiddlewareChains({
        registry,
        apiMiddleware: ["auth"],
        routes: [
          { path: "/", middleware: [] },
          { path: "/dashboard", middleware: ["auth", "audit"] },
        ],
        notFound: { middleware: ["audit"] },
        capabilities: [
          capability(),
          capability({ name: "notes.internal", transports: [], httpPath: null }),
          capability({ name: "notes.unread", middleware: [], unverifiedContract: true }),
        ],
      }),
    ).toEqual({
      api: [{ name: "auth", module: "./middleware/auth.ts" }],
      "capability notes.internal": [{ name: "audit", module: "./middleware/audit.ts" }],
      // Direct invocation runs the capability's own chain...
      "capability notes.search": [{ name: "audit", module: "./middleware/audit.ts" }],
      // ...and HTTP dispatch runs `api.middleware` ahead of it.
      "capability notes.search via network": [
        { name: "auth", module: "./middleware/auth.ts" },
        { name: "audit", module: "./middleware/audit.ts" },
      ],
      notFound: [{ name: "audit", module: "./middleware/audit.ts" }],
      "route /": [],
      "route /dashboard": [
        { name: "auth", module: "./middleware/auth.ts" },
        { name: "audit", module: "./middleware/audit.ts" },
      ],
    });
  });

  it("records only the first of several routes with the same pattern, as the router matches", () => {
    expect(
      effectiveMiddlewareChains({
        registry,
        routes: [
          { path: "/team/:id", middleware: [] },
          { path: "/team/:slug", middleware: ["auth"] },
          { path: "/team/:id", middleware: ["auth"] },
        ],
      }),
    ).toEqual({ api: [], "route /team/:id": [] });
  });

  it("refuses a chain entry that does not resolve to a module path", () => {
    expect(() =>
      effectiveMiddlewareChains({
        registry: { auth: undefined },
        routes: [{ path: "/dashboard", middleware: ["auth"] }],
      }),
    ).toThrow(
      "Cannot resolve the middleware chain of route /dashboard: defineApp({ middleware.auth }) is undefined, not a module path.",
    );
    expect(() =>
      effectiveMiddlewareChains({ registry: { auth: "" }, notFound: { middleware: ["auth"] } }),
    ).toThrow("the notFound page: defineApp({ middleware.auth }) is an empty string");
    expect(() => effectiveMiddlewareChains({ registry, apiMiddleware: ["gone"] })).toThrow(
      'Cannot resolve the middleware chain of api.middleware: "gone" is not registered',
    );
    expect(() => effectiveMiddlewareChains({ registry: {}, capabilities: [capability()] })).toThrow(
      'capability "notes.search": "audit" is not registered',
    );
  });
});

describe("MCP tool scope diff", () => {
  const scoped = makeCapability({ transports: ["mcp"], mcpScopes: ["notes:read", "notes:admin"] });

  it("flags removing a per-tool scope, but not adding one", () => {
    const loosened = diffGraphSnapshots(
      makeSnapshot({ capabilities: [scoped] }),
      makeSnapshot({ capabilities: [{ ...scoped, mcpScopes: ["notes:read"] }] }),
    );
    expect(loosened.capabilityChanges).toEqual([
      {
        kind: "mcp-scopes-removed",
        capability: "notes.search",
        severity: "warn",
        detail: "MCP scopes removed: notes:admin",
      },
    ]);
    expect(loosened.widensAgentSurface).toBe(true);
    expect(formatPlanText(loosened, { base: "origin/main" })).toContain(
      "! capability notes.search  MCP scopes removed: notes:admin",
    );

    const unscoped = makeCapability({ transports: ["mcp"] });
    const tightened = diffGraphSnapshots(
      makeSnapshot({ capabilities: [unscoped] }),
      makeSnapshot({ capabilities: [scoped] }),
    );
    expect(tightened.capabilityChanges).toEqual([
      expect.objectContaining({ kind: "mcp-scopes-added", severity: "info" }),
    ]);
    expect(tightened.widensAgentSurface).toBe(false);
  });

  it("treats moving a tool scope to the server-wide requirement as a move", () => {
    const auth = {
      authorizationServers: ["https://auth.example"],
      requiredScopes: [] as string[],
      resource: "https://app.example/mcp",
      scopesSupported: [],
      verify: "./mcp-verify.ts",
    };
    const diff = diffGraphSnapshots(
      makeSnapshot({
        capabilities: [makeCapability({ transports: ["mcp"], mcpScopes: ["read"] })],
        mcpAuth: auth,
        mcpAuthenticated: true,
      }),
      makeSnapshot({
        capabilities: [makeCapability({ transports: ["mcp"] })],
        mcpAuth: { ...auth, requiredScopes: ["read"] },
        mcpAuthenticated: true,
      }),
    );
    expect(diff.capabilityChanges).toEqual([
      expect.objectContaining({
        kind: "mcp-scopes-removed",
        severity: "info",
        detail: "MCP scopes removed: read (still required by agents.mcp.auth.requiredScopes)",
      }),
    ]);
    expect(diff.widensAgentSurface).toBe(false);
  });

  it("leaves scopes to the exposure change when MCP exposure itself moves", () => {
    const diff = diffGraphSnapshots(
      makeSnapshot({ capabilities: [scoped] }),
      makeSnapshot({ capabilities: [makeCapability({ transports: [] })] }),
    );
    expect(diff.capabilityChanges.map((change) => change.kind)).toEqual(["exposure-removed"]);
  });
});

describe("agentPolicy against the app default", () => {
  const requireDefault = {
    webBotAuth: { directories: [], keys: [], policy: "require" as const, requireComponents: [] },
  };

  it("flags an explicit observe on a capability that inherited a require default", () => {
    const diff = diffGraphSnapshots(
      makeSnapshot({ ...requireDefault, capabilities: [makeCapability({ agentPolicy: null })] }),
      makeSnapshot({
        ...requireDefault,
        capabilities: [makeCapability({ agentPolicy: "observe" })],
      }),
    );
    expect(diff.capabilityChanges[0]).toMatchObject({
      kind: "policy-weakened",
      severity: "warn",
      detail: "agentPolicy (app default: require) → observe",
    });
    expect(diff.widensAgentSurface).toBe(true);
  });

  it("reports nothing when the policy written down matches the one inherited", () => {
    for (const [from, to] of [
      ["require", null],
      [null, "require"],
    ]) {
      const diff = diffGraphSnapshots(
        makeSnapshot({ ...requireDefault, capabilities: [makeCapability({ agentPolicy: from })] }),
        makeSnapshot({ ...requireDefault, capabilities: [makeCapability({ agentPolicy: to })] }),
      );
      expect(diff.identical).toBe(true);
    }
  });
});
