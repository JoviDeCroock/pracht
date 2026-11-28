import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PRACHT_SERVICE_WORKER_ENV } from "@pracht/core/adapter";
import { build as viteBuild, resolveConfig, type Plugin } from "vite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  createPrachtClientModuleSource,
  createPrachtIslandsClientModuleSource,
  createPrachtServerModuleSource,
} from "../src/plugin-codegen.ts";
import { createEnvSafetyPlugin } from "../src/env-safety.ts";
import { resolveOptions } from "../src/plugin-options.ts";
import {
  createDevServiceWorkerMiddleware,
  createHashedOutputPlugin,
  createServiceWorkerBuild,
  createServiceWorkerPageSource,
  createServiceWorkerRemoval,
  serviceWorkerPageMode,
  resolveServiceWorkerFile,
  serviceWorkerUrl,
} from "../src/plugin-service-worker.ts";

let root: string;

function writeFile(path: string, content: string): void {
  const file = join(root, path);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, content);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pracht-service-worker-"));
});

afterEach(() => {
  rmSync(root, { force: true, recursive: true });
  delete process.env[PRACHT_SERVICE_WORKER_ENV];
});

describe("resolveOptions serviceWorker", () => {
  it("looks for the conventional file by default", () => {
    expect(resolveOptions({}).serviceWorker).toEqual({});
    expect(resolveOptions({ serviceWorker: undefined }).serviceWorker).toEqual({});
  });

  it("rejects options it does not know", () => {
    // @ts-expect-error — `scope` is not an option.
    expect(() => resolveOptions({ serviceWorker: { scope: "/" } })).toThrow(
      /does not accept "scope"/,
    );
    // @ts-expect-error — `register` is a boolean.
    expect(() => resolveOptions({ serviceWorker: { register: "no" } })).toThrow(
      /expects a boolean/,
    );
    // @ts-expect-error — `true` is not a way to switch it on; the file is.
    expect(() => resolveOptions({ serviceWorker: true })).toThrow(
      /false, "remove", or an options object/,
    );
  });
});

describe("resolveServiceWorkerFile", () => {
  it("is null for an app without the file", () => {
    expect(resolveServiceWorkerFile(resolveOptions({}), root)).toBeNull();
  });

  it("finds the conventional file, and ignores it when switched off", () => {
    writeFile("src/service-worker.ts", "");
    expect(resolveServiceWorkerFile(resolveOptions({}), root)).toBe(
      join(root, "src/service-worker.ts"),
    );
    expect(resolveServiceWorkerFile(resolveOptions({ serviceWorker: false }), root)).toBeNull();
  });

  it("fails on a configured file that does not exist", () => {
    const resolved = resolveOptions({ serviceWorker: { file: "/src/sw.ts" } });
    expect(() => resolveServiceWorkerFile(resolved, root)).toThrow(/does not exist/);
    writeFile("src/sw.ts", "");
    expect(resolveServiceWorkerFile(resolved, root)).toBe(join(root, "src/sw.ts"));
  });
});

describe("service worker registration", () => {
  it("registers only in a build that goes on to bundle the worker", () => {
    writeFile("src/service-worker.ts", "");
    expect(serviceWorkerPageMode(resolveOptions({}), root)).toBeNull();

    process.env[PRACHT_SERVICE_WORKER_ENV] = "1";
    expect(serviceWorkerPageMode(resolveOptions({}), root)).toBe("register");
    expect(
      serviceWorkerPageMode(resolveOptions({ serviceWorker: { register: false } }), root),
    ).toBeNull();
  });

  it("serves the worker from the deploy base, or the site root for a CDN base", () => {
    expect(serviceWorkerUrl("/")).toBe("/service-worker.js");
    expect(serviceWorkerUrl("/docs/")).toBe("/docs/service-worker.js");
    expect(serviceWorkerUrl("https://cdn.example/app/")).toBe("/service-worker.js");
    expect(serviceWorkerUrl("//cdn.example/app/")).toBe("/service-worker.js");
  });

  it("leaves the generated entries of an app without a worker untouched", () => {
    const client = createPrachtClientModuleSource({}, { root });
    const islands = createPrachtIslandsClientModuleSource({}, { root });
    expect(client).not.toContain("serviceWorker");
    expect(islands).not.toContain("serviceWorker");
    expect(createPrachtClientModuleSource({}, { root, serviceWorkerRegister: [] })).toBe(client);
    expect(createPrachtServerModuleSource({}, { root, isBuild: true })).not.toContain(
      "setServiceWorkerRegisterEntryUrl",
    );
  });

  it("appends the registration to the client entry and the islands bootstrap", () => {
    const serviceWorkerRegister = createServiceWorkerPageSource("/docs/", "register");
    for (const source of [
      createPrachtClientModuleSource({}, { root, serviceWorkerRegister }),
      createPrachtIslandsClientModuleSource({}, { root, serviceWorkerRegister }),
    ]) {
      // The page's build id rides on the worker URL, so a page from a newer
      // build installs that build's worker when it loads.
      expect(source).toContain('meta[name="pracht-service-worker"]');
      expect(source).toContain(
        'navigator.serviceWorker.register("/docs/service-worker.js" + (version ? "?v="',
      );
      expect(source).toContain("installed >= version");
      // A worker of a parent scope is another app's.
      expect(source).toContain("registration.scope === scope");
    }
  });
});

describe("createServiceWorkerBuild", () => {
  const manifest = {
    version: "build-1",
    build: ["/assets/client-abc.js"],
    files: ["/robots.txt"],
    prerendered: ["/", "/about"],
  };

  async function worker(source: string, plugins: Plugin[] = []) {
    writeFile("src/service-worker.ts", source);
    const config = await resolveConfig(
      { root, configFile: false, logLevel: "silent", define: { __GREETING__: '"hello"' } },
      "build",
    );
    return createServiceWorkerBuild(join(root, "src/service-worker.ts"), config, plugins);
  }

  it("bundles the worker as one classic script with the build's lists", async () => {
    const build = await worker(
      [
        'import { base, build, files, prerendered, version } from "virtual:pracht/service-worker";',
        "declare const __GREETING__: string;",
        "console.log(__GREETING__, base, build, files, prerendered, version);",
      ].join("\n"),
    );
    const outDir = join(root, "dist/client");
    const output = await build.build(manifest, { outDir, logLevel: "silent" });

    expect(output).toBe(join(outDir, "service-worker.js"));
    const code = readFileSync(output, "utf-8");
    expect(code).not.toMatch(/^\s*(?:import|export)\b/m);
    for (const value of ["build-1", "/assets/client-abc.js", "/robots.txt", "/about", "hello"]) {
      expect(code).toContain(value);
    }
  });

  it("writes nothing beside the script", async () => {
    const build = await worker("export {};", [createEnvSafetyPlugin({}, { report: false })]);
    const outDir = join(root, "dist/client");
    await build.build(manifest, { outDir, logLevel: "silent" });
    expect(readdirSync(outDir, { recursive: true })).toEqual(["service-worker.js"]);
  });

  it("refuses to replace a worker that is already in the output", async () => {
    const build = await worker("export {};");
    writeFile("dist/client/service-worker.js", "// from public/");
    await expect(
      build.build(manifest, { outDir: join(root, "dist/client"), logLevel: "silent" }),
    ).rejects.toThrow(/already exists/);
  });

  it("rejects a stylesheet import, which a worker cannot apply", async () => {
    writeFile("src/worker.css", "body { color: red; }");
    const build = await worker('import "./worker.css";');
    await expect(
      build.build(manifest, { outDir: join(root, "dist/client"), logLevel: "silent" }),
    ).rejects.toThrow(/imports the stylesheet/);
  });
});

describe('serviceWorker: "remove"', () => {
  it("needs no worker file, registers nothing, and has pages ask for the removal script", () => {
    const resolved = resolveOptions({ serviceWorker: "remove" });
    // Even with the file still there, the app's worker is not built.
    writeFile("src/service-worker.ts", "");
    expect(resolveServiceWorkerFile(resolved, root)).toBeNull();
    expect(serviceWorkerPageMode(resolved, root)).toBeNull();

    process.env[PRACHT_SERVICE_WORKER_ENV] = "1";
    expect(serviceWorkerPageMode(resolved, root)).toBe("retire");
    const source = createServiceWorkerPageSource("/docs/", "retire").join("\n");
    expect(source).not.toContain(".register(");
    expect(source).toContain('getRegistration("/docs/")');
    expect(source).toContain("registration.update()");
  });

  it("writes a worker that removes itself, without reloading visitors' pages", async () => {
    const config = await resolveConfig({ root, configFile: false, logLevel: "silent" }, "build");
    const removal = createServiceWorkerRemoval(config);
    expect(removal).toMatchObject({ file: null, removal: true, url: "/service-worker.js" });

    const outDir = join(root, "dist/client");
    const output = await removal.build(
      { version: "build-1", build: [], files: [], prerendered: [] },
      { outDir },
    );
    const code = readFileSync(output, "utf-8");
    expect(code).toContain("self.skipWaiting()");
    expect(code).toContain("self.registration.unregister()");
    expect(code).toContain('"pracht:" + encodeURIComponent(self.registration.scope) + ":"');
    expect(code).not.toContain("navigate(");
    expect(code).not.toContain('addEventListener("fetch"');

    await expect(
      removal.build({ version: "build-2", build: [], files: [], prerendered: [] }, { outDir }),
    ).rejects.toThrow(/already exists/);
  });
});

describe("createDevServiceWorkerMiddleware", () => {
  function request(url: string, method = "GET") {
    const headers: Record<string, string> = {};
    let body: string | undefined;
    let passed = false;
    createDevServiceWorkerMiddleware("/docs/")(
      { url, method } as never,
      {
        setHeader: (name: string, value: string) => {
          headers[name] = value;
        },
        end: (chunk?: string) => {
          body = chunk;
        },
      } as never,
      () => {
        passed = true;
      },
    );
    return { headers, body, passed };
  }

  it("answers the worker URL with a script that retires this scope's worker", () => {
    const { headers, body, passed } = request("/docs/service-worker.js?v=1");
    expect(passed).toBe(false);
    expect(headers["cache-control"]).toBe("no-store");
    expect(body).toContain("self.registration.unregister()");
    // Another app on the origin keeps its caches.
    expect(body).toContain('"pracht:" + encodeURIComponent(self.registration.scope) + ":"');
  });

  it("passes every other request on", () => {
    expect(request("/service-worker.js").passed).toBe(true);
    expect(request("/docs/service-worker.js", "POST").passed).toBe(true);
  });
});

describe("createHashedOutputPlugin", () => {
  async function hashedOutput(output: Record<string, unknown>): Promise<string[]> {
    writeFile("src/entry.js", 'import "./style.css";\nimport("./lazy.js");\n');
    writeFile("src/lazy.js", "console.log('lazy');\n");
    writeFile("src/style.css", "body { color: red; }\n");
    const hashed = new Set<string>();
    await viteBuild({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [
        createHashedOutputPlugin(hashed),
        {
          name: "explicit-name",
          generateBundle() {
            this.emitFile({ type: "asset", fileName: "assets/report.json", source: "{}" });
          },
        },
      ],
      build: {
        outDir: join(root, "dist"),
        rollupOptions: { input: join(root, "src/entry.js"), output },
      },
    });
    return [...hashed].sort();
  }

  it("records the files Vite's default names put a content hash in", async () => {
    const hashed = await hashedOutput({});
    expect(hashed).toHaveLength(3);
    expect(hashed.every((file) => /^assets\/(?:entry|lazy)-[\w-]+\.(?:js|css)$/.test(file))).toBe(
      true,
    );
    // Emitted under a fixed name, which fits no hashed pattern.
    expect(hashed).not.toContain("assets/report.json");
  });

  it("records nothing for a pattern without a hash", async () => {
    const hashed = await hashedOutput({
      entryFileNames: "assets/[name].js",
      chunkFileNames: () => "assets/[name].js",
    });
    expect(hashed.filter((file) => file.endsWith(".js"))).toEqual([]);
    // The stylesheet still follows the default asset pattern.
    expect(hashed.filter((file) => file.endsWith(".css"))).toHaveLength(1);
  });
});
