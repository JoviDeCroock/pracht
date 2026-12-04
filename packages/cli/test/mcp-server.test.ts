import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";

import { createPrachtMcpServer, type PrachtMcpServerOptions } from "../src/mcp-server.ts";
import { writeDocsFixture } from "./helpers/docs-fixture.ts";
import { removeTempDir } from "./helpers/remove-temp-dir.ts";

const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(testDir, "../../..");
const repoTempRoot = resolve(testDir, ".tmp");
const coreImportPath = resolve(repoRoot, "packages/framework/src/index.ts");
const nodeAdapterImportPath = resolve(repoRoot, "packages/adapter-node/src/index.ts");
const vitePluginImportPath = resolve(repoRoot, "packages/vite-plugin/src/index.ts");

const tempDirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
  while (tempDirs.length > 0) {
    // The in-process Vite dep optimizer can still be writing into
    // node_modules/.vite as the tree comes down, and it recreates entries
    // after a plain rmSync; retry until the directory stays gone.
    removeTempDir(tempDirs.pop()!);
  }
});

describe("pracht MCP server", () => {
  it("exposes the pracht tool set", async () => {
    const client = await connectClient();
    const { tools } = await client.listTools();

    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "doctor",
      "eval",
      "generate_api",
      "generate_capability",
      "generate_middleware",
      "generate_route",
      "generate_shell",
      "get_docs",
      "get_runtime_diagnostics",
      "inspect_agents",
      "inspect_api",
      "inspect_build",
      "inspect_capabilities",
      "inspect_routes",
      "list_docs",
      "plan",
      "report",
      "search_docs",
      "typegen",
      "verify",
    ]);
    expect(tools.find((tool) => tool.name === "inspect_routes")?.description).toContain(
      "streaming mode",
    );
  });

  it("keeps get_docs without a topic as the authoring guide", async () => {
    const client = await connectClient();
    const result = await client.callTool({ name: "get_docs", arguments: {} });

    expect(result.isError).toBeFalsy();
    expect(textContent(result)).toContain("authoring guide for coding agents");
    expect(textContent(result)).toContain("pracht docs <topic>");
  });

  it("reads local runtime diagnostics over MCP and reports unsupported URLs as tool errors", async () => {
    const server = createServer((request, response) => {
      expect(request.url).toBe("/_pracht.json?diagnostics=1");
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          schema: "pracht-dev-diagnostics/v1",
          root: repoRoot,
          errors: { limit: 50, recorded: 0, events: [] },
          agentTraffic: { limit: 200, recorded: 0, events: [] },
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
          server.closeAllConnections();
        }),
    );
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
    const client = await connectClient();
    const report = await callToolJson(client, "get_runtime_diagnostics", {
      cwd: repoRoot,
      url: `http://127.0.0.1:${address.port}/`,
    });
    expect(report.errors).toEqual({ limit: 50, recorded: 0, events: [] });
    const refused = await client.callTool({
      name: "get_runtime_diagnostics",
      arguments: { url: "https://example.com/" },
    });
    expect(refused.isError).toBe(true);
    expect(textContent(refused)).toContain("loopback dev-server URL");
  });

  it("lists, searches, and reads the bundled docs", async () => {
    const client = await connectClient({
      docsDir: writeDocsFixture(createTempDir("pracht-mcp-docs-")),
    });

    const list = await callToolJson(client, "list_docs", {});
    expect(list.pages.map((page: { slug: string }) => page.slug)).toEqual([
      "routing",
      "data-loading",
    ]);

    const search = await callToolJson(client, "search_docs", { query: "route manifest" });
    expect(search.results[0]).toMatchObject({ slug: "routing", anchor: "route-manifest" });

    const page = await client.callTool({ name: "get_docs", arguments: { topic: "routing" } });
    expect(page.isError).toBeFalsy();
    expect(textContent(page)).toMatch(/^---\ntitle: "Routing"/);

    const section = await client.callTool({
      name: "get_docs",
      arguments: { topic: "routing#link-props" },
    });
    expect(section.isError).toBeFalsy();
    expect(textContent(section)).toBe("## `<Link>` props\n\nLink takes a route id.\n");
  });

  it("reports unknown docs topics and empty searches as tool errors", async () => {
    const client = await connectClient({
      docsDir: writeDocsFixture(createTempDir("pracht-mcp-docs-")),
    });

    const unknown = await client.callTool({
      name: "get_docs",
      arguments: { topic: "../../package" },
    });
    expect(unknown.isError).toBe(true);
    expect(textContent(unknown)).toContain('Unknown docs topic "../../package"');

    const typo = await client.callTool({ name: "get_docs", arguments: { topic: "rooting" } });
    expect(typo.isError).toBe(true);
    expect(textContent(typo)).toContain("Did you mean routing");
    // An MCP client calls tools; it may have no shell to run `pracht docs` in.
    expect(textContent(typo)).toContain("list_docs");
    expect(textContent(typo)).not.toContain("pracht docs");

    const empty = await client.callTool({ name: "search_docs", arguments: { query: "  " } });
    expect(empty.isError).toBe(true);
    expect(textContent(empty)).toContain("Pass a search query");
  });

  it("serves the bundled skills over the MCP skills extension", async () => {
    const skillsDir = writeSkillsFixture(createTempDir("pracht-mcp-skills-"));
    const session = await connectRaw({ skills: true, skillsDir });

    const init = await session.request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "raw", version: "0.0.0" },
    });
    expect(init.result.capabilities).toEqual({
      tools: { listChanged: false },
      resources: { listChanged: false },
      extensions: { "io.modelcontextprotocol/skills": {} },
    });

    const bytes = readFileSync(join(skillsDir, "audit-csrf", "SKILL.md"));
    const entry = {
      uri: "skill://audit-csrf/SKILL.md",
      frontmatter: {
        name: "audit-csrf",
        version: "1.0.0",
        description: "Check CSRF posture.\nUse for “audit CSRF”.\n",
        "allowed-tools": ["Bash", "Read"],
      },
      resources: [
        {
          uri: "skill://audit-csrf/SKILL.md",
          digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
          size: bytes.byteLength,
        },
      ],
    };

    const list = await session.request("skills/list", {});
    expect(list.result.skills).toEqual([entry]);

    const get = await session.request("skills/get", { uri: "skill://audit-csrf/SKILL.md" });
    expect(get.result.skill).toEqual(entry);

    const resources = await session.request("resources/list", {});
    expect(resources.result.resources).toEqual([
      {
        uri: "skill://audit-csrf/SKILL.md",
        name: "audit-csrf",
        description: "Check CSRF posture.\nUse for “audit CSRF”.",
        mimeType: "text/markdown",
        size: bytes.byteLength,
      },
    ]);

    const read = await session.request("resources/read", { uri: "skill://audit-csrf/SKILL.md" });
    expect(read.result.contents).toEqual([
      { uri: "skill://audit-csrf/SKILL.md", mimeType: "text/markdown", text: bytes.toString() },
    ]);
    // The text must round-trip to the bytes the digest covers.
    expect(Buffer.byteLength(read.result.contents[0].text)).toBe(entry.resources[0].size);

    const unknownSkill = await session.request("skills/get", { uri: "skill://nope/SKILL.md" });
    expect(unknownSkill.error).toMatchObject({ code: -32602 });

    const unknownResource = await session.request("resources/read", {
      uri: "skill://audit-csrf/../../package.json",
    });
    expect(unknownResource.error).toMatchObject({ code: -32002 });

    const missingUri = await session.request("resources/read", {});
    expect(missingUri.error).toMatchObject({ code: -32602 });
  });

  it("negotiates the skills extension with the protocol SDK client", async () => {
    const client = await connectClient({
      skills: true,
      skillsDir: writeSkillsFixture(createTempDir("pracht-mcp-skills-")),
    });

    expect(client.getServerCapabilities()?.resources).toEqual({ listChanged: false });
    const { resources } = await client.listResources();
    expect(resources.map((resource) => resource.uri)).toEqual(["skill://audit-csrf/SKILL.md"]);
    const { contents } = await client.readResource({ uri: "skill://audit-csrf/SKILL.md" });
    expect(contents[0]).toMatchObject({ mimeType: "text/markdown" });
  });

  it.each([
    ["without the skills option", { skillsDir: "fixture" }],
    ["when no skills are bundled", { skills: true, skillsDir: "empty" }],
  ])("stays tools-only %s", async (_label, options) => {
    const session = await connectRaw({
      ...options,
      skillsDir:
        options.skillsDir === "fixture"
          ? writeSkillsFixture(createTempDir("pracht-mcp-skills-"))
          : createTempDir("pracht-mcp-no-skills-"),
    });

    const init = await session.request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "raw", version: "0.0.0" },
    });
    expect(init.result.capabilities).toEqual({ tools: { listChanged: false } });

    const list = await session.request("skills/list", {});
    expect(list.error).toMatchObject({ code: -32601 });
  });

  it("runs doctor against a fixture app", async () => {
    const appDir = createTempDir("pracht-mcp-doctor-");
    writeManifestApp(appDir);

    const client = await connectClient();
    const report = await callToolJson(client, "doctor", { cwd: appDir });

    expect(report.ok).toBe(true);
    expect(report.mode).toBe("manifest");
    expect(Array.isArray(report.checks)).toBe(true);
  });

  it("runs verify against a fixture app", async () => {
    const appDir = createTempDir("pracht-mcp-verify-");
    writeManifestApp(appDir, {
      routesSource: `import { defineApp, route } from "@pracht/core";

export const app = defineApp({
  routes: [route("/dashboard", "./routes/dashboard.tsx", { id: "dashboard", render: "ssr" })],
});
`,
    });
    writeProjectFile(
      appDir,
      "src/routes/dashboard.tsx",
      `export function Component() {
  return <h1>Dashboard</h1>;
}
`,
    );

    const client = await connectClient();
    const report = await callToolJson(client, "verify", { cwd: appDir });

    expect(report.ok).toBe(true);
    expect(report.scope).toBe("full");
    expect(report.requestedScope).toBe("full");
  });

  it("scaffolds shells, middleware, routes, and api handlers", async () => {
    const appDir = createTempDir("pracht-mcp-generate-");
    writeManifestApp(appDir);

    const client = await connectClient();

    const shell = await callToolJson(client, "generate_shell", { cwd: appDir, name: "app" });
    expect(shell).toEqual({
      created: ["src/shells/app.tsx"],
      kind: "shell",
      updated: ["src/routes.ts"],
    });

    const middleware = await callToolJson(client, "generate_middleware", {
      cwd: appDir,
      name: "auth",
    });
    expect(middleware).toEqual({
      created: ["src/middleware/auth.ts"],
      kind: "middleware",
      updated: ["src/routes.ts"],
    });

    const route = await callToolJson(client, "generate_route", {
      cwd: appDir,
      loader: true,
      middleware: ["auth"],
      path: "/pricing",
      render: "isg",
      revalidate: 120,
      shell: "app",
    });
    expect(route).toEqual({
      created: ["src/routes/pricing.tsx"],
      kind: "route",
      updated: ["src/routes.ts"],
    });

    const api = await callToolJson(client, "generate_api", {
      cwd: appDir,
      methods: ["GET", "POST"],
      path: "/health",
    });
    expect(api).toEqual({
      created: ["src/api/health.ts"],
      kind: "api",
      updated: [],
    });

    const manifest = readFileSync(join(appDir, "src/routes.ts"), "utf-8");
    expect(manifest).toContain('shell: "app"');
    expect(manifest).toContain('middleware: ["auth"]');
    expect(manifest).toContain("revalidate: timeRevalidate(120)");
    expect(existsSync(join(appDir, "src/routes/pricing.tsx"))).toBe(true);
    expect(existsSync(join(appDir, "src/api/health.ts"))).toBe(true);
  });

  it("returns isError results instead of crashing on tool failures", async () => {
    const appDir = createTempDir("pracht-mcp-error-");
    writePagesApp(appDir);

    const client = await connectClient();
    const result = await client.callTool({
      name: "generate_shell",
      arguments: { cwd: appDir, name: "app" },
    });

    expect(result.isError).toBe(true);
    expect(textContent(result)).toContain("only available for manifest apps");

    // The server survives a failing tool call.
    const doctor = await callToolJson(client, "doctor", { cwd: appDir });
    expect(doctor.mode).toBe("pages");
  });

  it("inspects resolved routes through the MCP tool", async () => {
    const appDir = createRepoTempDir("pracht-mcp-inspect-");
    writeInspectableManifestApp(appDir);

    const client = await connectClient();
    const report = await callToolJson(client, "inspect_routes", { cwd: appDir });

    expect(report).toEqual({
      mode: "manifest",
      notFound: null,
      routes: [
        {
          file: "./routes/dashboard.tsx",
          hydration: null,
          hydrationEffective: "full",
          id: "dashboard",
          loaderCache: null,
          loaderFile: null,
          middleware: [],
          path: "/dashboard",
          prefetch: null,
          render: "ssr",
          revalidate: null,
          shell: null,
          shellFile: null,
          speculation: null,
          streaming: null,
        },
      ],
      trailingSlash: "ignore",
    });
  }, 30_000);

  it("returns the strict API module error through MCP inspection", async () => {
    const appDir = resolve(repoRoot, "packages/cli/test/fixtures/api-runtime-failure");
    const client = await connectClient();
    const result = await client.callTool({
      name: "inspect_api",
      arguments: { cwd: appDir },
    });

    expect(result.isError).toBe(true);
    const message = textContent(result);
    expect(message).toContain('API route "/api/broken"');
    expect(message).toContain('from "/src/api/broken.js"');
    expect(message).toContain("API fixture initialization exploded");
  }, 30_000);
});

async function connectClient(options?: PrachtMcpServerOptions): Promise<Client> {
  const server = createPrachtMcpServer(options);
  const client = new Client({ name: "pracht-test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  cleanups.push(async () => {
    await client.close();
    await server.close();
  });

  return client;
}

/** Writes the bundled-skills shape `scripts/sync-skills.js` produces. */
function writeSkillsFixture(dir: string): string {
  const frontmatter = {
    name: "audit-csrf",
    version: "1.0.0",
    description: "Check CSRF posture.\nUse for “audit CSRF”.\n",
    "allowed-tools": ["Bash", "Read"],
  };
  mkdirSync(join(dir, "audit-csrf"), { recursive: true });
  writeFileSync(
    join(dir, "audit-csrf", "SKILL.md"),
    "---\nname: audit-csrf\nversion: 1.0.0\ndescription: |\n  Check CSRF posture.\n  Use for “audit CSRF”.\nallowed-tools:\n  - Bash\n  - Read\n---\n\n# Audit CSRF\n",
  );
  // A name outside the naming rule must never become a URI or a path.
  writeFileSync(
    join(dir, "index.json"),
    JSON.stringify({
      skills: [
        { name: "audit-csrf", frontmatter },
        { name: "../escape", frontmatter: { name: "../escape", description: "x" } },
      ],
    }),
  );
  return dir;
}

/** Talks raw JSON-RPC to the server, for methods the SDK client has no helper for. */
async function connectRaw(options: PrachtMcpServerOptions) {
  const server = createPrachtMcpServer(options);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const replies = new Map<number, (message: any) => void>();
  clientTransport.onmessage = (message: any) => replies.get(message.id)?.(message);
  await Promise.all([server.connect(serverTransport), clientTransport.start()]);
  cleanups.push(async () => {
    await clientTransport.close();
    await server.close();
  });

  let nextId = 1;
  return {
    request(method: string, params?: Record<string, unknown>): Promise<any> {
      const id = nextId++;
      return new Promise((resolve) => {
        replies.set(id, resolve);
        void clientTransport.send({ jsonrpc: "2.0", id, method, params });
      });
    },
  };
}

async function callToolJson(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, any>> {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) {
    throw new Error(`Tool ${name} failed: ${textContent(result)}`);
  }
  return JSON.parse(textContent(result));
}

function textContent(result: unknown): string {
  const content = (result as { content?: { text?: string; type: string }[] }).content;
  const text = content?.find((item) => item.type === "text")?.text;
  expect(typeof text).toBe("string");
  return text as string;
}

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createRepoTempDir(prefix: string): string {
  mkdirSync(repoTempRoot, { recursive: true });
  const dir = mkdtempSync(join(repoTempRoot, prefix));
  tempDirs.push(dir);
  return dir;
}

function writeManifestApp(appDir: string, { routesSource }: { routesSource?: string } = {}): void {
  writeProjectFile(
    appDir,
    "package.json",
    JSON.stringify(
      {
        name: "fixture-mcp-app",
        private: true,
        dependencies: {
          "@pracht/adapter-node": "workspace:*",
          "@pracht/cli": "workspace:*",
        },
      },
      null,
      2,
    ),
  );
  writeProjectFile(
    appDir,
    "vite.config.ts",
    `import { defineConfig } from "vite";
import { pracht } from "@pracht/vite-plugin";

export default defineConfig({
  plugins: [pracht()],
});
`,
  );
  writeProjectFile(
    appDir,
    "src/routes.ts",
    routesSource ??
      `import { defineApp } from "@pracht/core";

export const app = defineApp({
  routes: [],
});
`,
  );
}

function writePagesApp(appDir: string): void {
  writeProjectFile(
    appDir,
    "package.json",
    JSON.stringify(
      {
        name: "fixture-mcp-pages-app",
        private: true,
        dependencies: {
          "@pracht/adapter-node": "workspace:*",
          "@pracht/cli": "workspace:*",
        },
      },
      null,
      2,
    ),
  );
  writeProjectFile(
    appDir,
    "vite.config.ts",
    `import { defineConfig } from "vite";
import { pracht } from "@pracht/vite-plugin";

export default defineConfig({
  plugins: [pracht({ pagesDir: "/src/pages" })],
});
`,
  );
}

function writeInspectableManifestApp(appDir: string): void {
  const vitePluginImport = pathToFileURL(vitePluginImportPath).href;

  writeProjectFile(
    appDir,
    "package.json",
    JSON.stringify(
      {
        name: "fixture-mcp-inspect-app",
        private: true,
        type: "module",
      },
      null,
      2,
    ),
  );
  writeProjectFile(
    appDir,
    "vite.config.ts",
    `import { defineConfig } from "vite";
import { pracht } from ${JSON.stringify(vitePluginImport)};

export default defineConfig({
  plugins: [pracht()],
  resolve: {
    alias: {
      "@pracht/adapter-node": ${JSON.stringify(nodeAdapterImportPath)},
      "@pracht/core": ${JSON.stringify(coreImportPath)},
    },
  },
});
`,
  );
  writeProjectFile(
    appDir,
    "src/routes.ts",
    `import { defineApp, route } from "@pracht/core";

export const app = defineApp({
  routes: [
    route("/dashboard", "./routes/dashboard.tsx", { id: "dashboard", render: "ssr" }),
  ],
});
`,
  );
  writeProjectFile(
    appDir,
    "src/routes/dashboard.tsx",
    `export function Component() {
  return <h1>Dashboard</h1>;
}
`,
  );
}

function writeProjectFile(appDir: string, relativePath: string, contents: string): void {
  const filePath = resolve(appDir, relativePath);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, contents.endsWith("\n") ? contents : `${contents}\n`, "utf-8");
}
