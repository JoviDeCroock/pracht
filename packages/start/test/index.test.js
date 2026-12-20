import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import {
  ValidationError,
  getPackageManager,
  getPnpmMajor,
  initGitRepository,
  parseArgs,
  run,
  scaffoldProject,
} from "../src/index.js";
import { FALLBACK_VERSIONS_FILE, loadFallbackVersionRanges } from "../src/versions.js";

const NODE_ADAPTER = {
  description: "Node.js server with a generated server entry",
  id: "node",
  label: "Node.js",
  packageName: "@pracht/adapter-node",
  short: "node",
};

/** The `^<version>` of a sibling package, which an offline scaffold falls back to. */
function workspaceRange(dir) {
  const manifestUrl = new URL(`../../${dir}/package.json`, import.meta.url);
  return `^${JSON.parse(readFileSync(fileURLToPath(manifestUrl), "utf-8")).version}`;
}

describe("create-pracht", () => {
  it("describes root middleware support in the pages router prompt", async () => {
    const root = await mkdtemp(join(tmpdir(), "pracht-start-router-prompt-"));
    const prompt = execFileSync(
      process.execPath,
      [
        fileURLToPath(new URL("../bin/create-pracht.js", import.meta.url)),
        join(root, "my-pages-app"),
        "--adapter=node",
        "--template=minimal",
        "--no-agent-tools",
        "--dry-run",
        "--skip-install",
        "--no-git",
      ],
      { encoding: "utf-8", input: "2\n" },
    );

    expect(prompt).toContain("_middleware.ts, src/capabilities/, and _app.config.ts");
    expect(prompt).toContain("no per-route middleware or shell overrides");
    expect(prompt).not.toContain("pages and API routes only");
    expect(prompt).not.toContain("MCP, or agent trust");
  });

  it.skipIf(process.platform === "win32")(
    "generates types after installation and includes them in the initial commit",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "pracht-start-first-types-"));
      const targetDir = join(root, "app");
      const binDir = join(root, "bin");
      await mkdir(binDir);
      // Stand in for dependency installation without downloading a second
      // framework. Generating the file proves it runs inside the new app,
      // after install and before git commits the scaffold.
      const npmPath = join(binDir, "npm");
      await writeFile(
        npmPath,
        `#!${process.execPath}
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
const command = process.argv.slice(2).join(" ");
appendFileSync("commands.log", command + "\\n");
if (command === "run typegen") {
  mkdirSync("src", { recursive: true });
  writeFileSync("src/pracht.d.ts", "// Generated app types\\n");
}
`,
      );
      await chmod(npmPath, 0o755);
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      vi.stubEnv("PATH", `${binDir}:${process.env.PATH}`);
      vi.stubEnv("npm_config_user_agent", "npm/10.0.0");
      try {
        await run([
          targetDir,
          "--adapter=node",
          "--router=manifest",
          "--template=minimal",
          "--no-agent-tools",
          "--yes",
        ]);
        expect(await readFile(join(targetDir, "commands.log"), "utf-8")).toBe(
          "install\nrun typegen\n",
        );
        expect(
          execFileSync("git", ["show", "HEAD:src/pracht.d.ts"], {
            cwd: targetDir,
            encoding: "utf-8",
          }),
        ).toBe("// Generated app types\n");
      } finally {
        fetchSpy.mockRestore();
        logSpy.mockRestore();
        vi.unstubAllEnvs();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each(["manifest", "pages"])(
    "regenerates types before dev and clean CI checks for the %s starter",
    async (router) => {
      const root = await mkdtemp(join(tmpdir(), "pracht-start-type-scripts-"));
      try {
        await scaffoldProject({
          adapter: NODE_ADAPTER,
          agentTools: false,
          packageManager: "pnpm",
          resolveRemoteVersions: false,
          router,
          targetDir: root,
        });
        const { scripts } = JSON.parse(await readFile(join(root, "package.json"), "utf-8"));
        expect(scripts.typegen).toBe("pracht typegen");
        expect(scripts.dev).toBe("pracht typegen && pracht dev");
        expect(scripts.typecheck).toBe(
          "pracht typegen && tsrs --noEmit && tsrs --noEmit --project tsconfig.client.json",
        );
        expect(await readFile(join(root, "README.md"), "utf-8")).toContain(
          "The dev and typecheck scripts generate route, API, and capability types before running.",
        );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("detects the package manager from the npm user agent", () => {
    expect(getPackageManager("pnpm/10.0.0 npm/? node/? darwin x64")).toBe("pnpm");
    expect(getPackageManager("yarn/4.7.0 npm/? node/? darwin x64")).toBe("yarn");
    expect(getPackageManager("bun/1.2.0 npm/? node/? darwin x64")).toBe("bun");
    expect(getPackageManager("npm/10.9.0 node/v22.0.0 darwin x64")).toBe("npm");
  });

  it("detects the pnpm policy generation lane from the user agent", () => {
    expect(getPnpmMajor("pnpm/10.0.0 npm/? node/? darwin x64")).toBe(10);
    expect(getPnpmMajor("pnpm/11.3.0 npm/? node/? darwin x64")).toBe(11);
    expect(getPnpmMajor("pnpm/future")).toBe(11);
  });

  it("scaffolds a node starter", async () => {
    const root = await mkdtemp(join(tmpdir(), "pracht-start-node-"));
    const targetDir = join(root, "my-node-app");

    await scaffoldProject({
      adapter: {
        description: "Node.js server with a generated server entry",
        id: "node",
        label: "Node.js",
        packageName: "@pracht/adapter-node",
        short: "node",
      },
      packageManager: "pnpm",
      resolveRemoteVersions: false,
      targetDir,
    });

    const packageJson = await readFile(join(targetDir, "package.json"), "utf-8");
    const parsedPackageJson = JSON.parse(packageJson);
    const gitignore = await readFile(join(targetDir, ".gitignore"), "utf-8");
    const routes = await readFile(join(targetDir, "src/routes.ts"), "utf-8");

    expect(packageJson).toMatch(/"@pracht\/cli": "\^\d+\.\d+\.\d+"/);
    expect(packageJson).toMatch(/"@pracht\/adapter-node": "\^\d+\.\d+\.\d+"/);
    expect(parsedPackageJson.dependencies).toMatchObject({
      "@pracht/adapter-node": workspaceRange("adapter-node"),
      "@pracht/core": workspaceRange("framework"),
    });
    expect(parsedPackageJson.devDependencies).toMatchObject({
      "@pracht/cli": workspaceRange("cli"),
      "@pracht/vite-plugin": workspaceRange("vite-plugin"),
    });
    expect(parsedPackageJson.pnpm).toBeUndefined();
    expect(packageJson).toContain('"preview": "pracht preview"');
    expect(packageJson).toContain('"start": "node dist/server/server.js"');
    expect(packageJson).toContain(
      '"typecheck": "pracht typegen && tsrs --noEmit && tsrs --noEmit --project tsconfig.client.json"',
    );
    expect(packageJson).toMatch(/"tsrs": "\d+\.\d+\.\d+-ts[\d.]+-beta"/);
    expect(packageJson).not.toContain('"typescript"');
    expect(packageJson).not.toContain("wrangler");
    expect(gitignore).toContain(".env*");
    expect(gitignore).toContain("!.env.example");
    expect(gitignore).toContain(".dev.vars");
    expect(gitignore).not.toContain("\n.pracht\n");
    expect(gitignore).toContain("Keep .pracht/app-graph.json committed");

    // A build image that picks its own Node routinely picks one older than
    // pracht supports, and the failure that produces names a missing built-in
    // rather than a version. Both files exist so the image never has to guess.
    const nvmrc = await readFile(join(targetDir, ".nvmrc"), "utf-8");
    expect(nvmrc.trim()).toMatch(/^\d+$/);
    expect(Number(nvmrc.trim())).toBeGreaterThanOrEqual(22);
    expect(parsedPackageJson.engines.node).toMatch(/^>=\d+\.\d+/);
    expect(routes).toContain('route("/", "./routes/home.tsx"');
    expect(routes).toContain('component: "./routes/not-found.tsx",');
    expect(routes).toContain('shell: "public",');
    expect(routes).not.toContain("// notFound:");

    const shell = await readFile(join(targetDir, "src/shells/public.tsx"), "utf-8");
    expect(shell).toContain('lang: "en",');

    const manifestReadme = await readFile(join(targetDir, "README.md"), "utf-8");
    expect(manifestReadme).toContain('`<Link route="home">`');
    expect(manifestReadme).toContain("`<Link href>` is a compile error");

    const notFound = await readFile(join(targetDir, "src/routes/not-found.tsx"), "utf-8");
    expect(notFound).toContain("Page not found.");
    expect(notFound).toContain('<a href="/">Back to home</a>');
    expect(notFound).toContain('content: "noindex", name: "robots"');
    expect(notFound).toContain("Use a typed <Link>");
    expect(notFound).not.toContain('route="home"');
    expect(routes).toContain("// constraints: [");
    expect(routes).toContain('//   requireHead("**"),');
    expect(existsSync(join(targetDir, "wrangler.jsonc"))).toBe(false);
    const pnpmWorkspace = await readFile(join(targetDir, "pnpm-workspace.yaml"), "utf-8");
    expect(pnpmWorkspace).toContain('  - "."');
    expect(pnpmWorkspace).toContain("allowBuilds:");
    expect(pnpmWorkspace).toContain('  "esbuild": true');

    const dockerfile = await readFile(join(targetDir, "Dockerfile"), "utf-8");
    const dockerignore = await readFile(join(targetDir, ".dockerignore"), "utf-8");
    const readme = await readFile(join(targetDir, "README.md"), "utf-8");
    expect(dockerfile).toContain("FROM node:22-alpine AS base");
    expect(dockerfile).toContain("corepack enable pnpm");
    // The install stage needs the build-script allowlist (esbuild) above.
    expect(dockerfile).toContain("COPY package.json pnpm-lock.yaml* pnpm-workspace.yaml* ./");
    expect(dockerfile).toContain("RUN pnpm install");
    expect(dockerfile).toContain("RUN pnpm build");
    expect(dockerfile).toContain('CMD ["node", "dist/server/server.js"]');
    expect(dockerignore).toContain("node_modules");
    expect(dockerignore).toContain(".env*");
    // The build command was missing from every scaffold README.
    expect(readme).toContain("pnpm build");
    expect(readme).toContain("docker build");
    expect(readme).toContain("pnpm typecheck");
    expect(readme).toContain("`tsconfig.json` — server-capable whole-project TypeScript checks");
    expect(readme).toContain("`tsconfig.client.json` — browser-conditioned checks");
    expect(readme).toContain("`pracht verify` validates routes and constraints.");
    expect(readme).toContain("`pracht plan --write`");
    expect(readme).toContain("`pracht report`");

    const viteConfig = await readFile(join(targetDir, "vite.config.ts"), "utf-8");
    expect(viteConfig).not.toContain("tailwindcss");
    expect(existsSync(join(targetDir, "src/styles/global.css"))).toBe(false);
    expect(packageJson).not.toContain("tailwindcss");

    const agents = await readFile(join(targetDir, "AGENTS.md"), "utf-8");
    for (const guide of [readme, agents]) {
      expect(guide).toContain("loader` in `src/routes/home.tsx");
      expect(guide).toContain('render: "ssr"');
      expect(guide).toContain("provides its own endpoint");
      expect(guide).toContain("Use an API route for a webhook");
    }
    // Every id named in the conventions has to exist in the scaffold that was
    // just generated. The manifest scaffold declares `id: "home"`.
    expect(agents).toContain('`<Link route="home">`');
    expect(agents).toContain('`href("home")`');
    expect(agents).toContain('`navigate({ route: "home" })`');
    expect(agents).toContain("`<Link href>` is a type error");
    expect(agents).toContain("manifest routing");
    expect(agents).toContain("src/routes.ts");
    expect(agents).toContain("pracht generate route");
    expect(agents).toContain("pracht verify");
    expect(agents).toContain("pracht plan --write");
    expect(agents).toContain("pracht report");
    expect(agents).toContain("pracht llms --write");
    expect(agents).toContain("`pracht docs <topic>`");
    expect(agents).toContain("node_modules/@pracht/cli/docs/");
    expect(agents).toContain("pnpm dev");

    const claudeLink = await readlink(join(targetDir, "CLAUDE.md"));
    expect(claudeLink).toBe("AGENTS.md");

    const tsconfig = await readFile(join(targetDir, "tsconfig.json"), "utf-8");
    expect(tsconfig).toMatchInlineSnapshot(`
      "{
        "compilerOptions": {
          "target": "ES2022",
          "lib": [
            "ES2022",
            "DOM",
            "DOM.Iterable"
          ],
          "module": "ESNext",
          "moduleResolution": "Bundler",
          "jsx": "react-jsx",
          "jsxImportSource": "preact",
          "types": [
            "vite/client",
            "@pracht/vite-plugin/virtual"
          ],
          "allowImportingTsExtensions": true,
          "verbatimModuleSyntax": true,
          "strict": true,
          "skipLibCheck": true,
          "noEmit": true
        }
      }
      "
    `);

    const clientTsconfig = await readFile(join(targetDir, "tsconfig.client.json"), "utf-8");
    expect(clientTsconfig).toMatchInlineSnapshot(`
      "{
        "extends": "./tsconfig.json",
        "compilerOptions": {
          "customConditions": [
            "browser"
          ]
        },
        "include": [
          "src/routes/**/*",
          "src/shells/**/*",
          "src/islands/**/*",
          "src/**/*.d.ts"
        ]
      }
      "
    `);
  });

  it("rejects server-only root exports under the scaffolded browser condition", async () => {
    const root = await mkdtemp(join(tmpdir(), "pracht-start-browser-types-"));
    const targetDir = join(root, "my-browser-types-app");

    await scaffoldProject({
      adapter: NODE_ADAPTER,
      agentTools: false,
      packageManager: "pnpm",
      resolveRemoteVersions: false,
      targetDir,
    });

    // Keep the generated tsconfig intact, but replace the application with a
    // minimal conditional-exports fixture. The framework package tests prove
    // the real declarations have this shape; this test proves a new app asks
    // TypeScript for the browser branch while the explicit server subpath is
    // still available.
    await rm(join(targetDir, "src"), { force: true, recursive: true });
    await rm(join(targetDir, "vite.config.ts"), { force: true });
    await mkdir(join(targetDir, "src/routes"), { recursive: true });
    await writeFile(
      join(targetDir, "src/routes/client.ts"),
      [
        'import { handlePrachtRequest } from "@pracht/core";',
        'import { handlePrachtRequest as serverHandle } from "@pracht/core/server";',
        "void handlePrachtRequest;",
        "void serverHandle;",
        "",
      ].join("\n"),
    );

    const coreDir = join(targetDir, "node_modules/@pracht/core");
    await mkdir(coreDir, { recursive: true });
    await writeFile(
      join(coreDir, "package.json"),
      JSON.stringify({
        name: "@pracht/core",
        type: "module",
        exports: {
          ".": {
            browser: { types: "./browser.d.ts", default: "./browser.js" },
            types: "./index.d.ts",
            default: "./index.js",
          },
          "./server": { types: "./server.d.ts", default: "./server.js" },
        },
      }),
    );
    await writeFile(join(coreDir, "browser.d.ts"), "export declare const Link: unknown;\n");
    await writeFile(
      join(coreDir, "index.d.ts"),
      "export declare function handlePrachtRequest(): Promise<Response>;\n",
    );
    await writeFile(
      join(coreDir, "server.d.ts"),
      "export declare function handlePrachtRequest(): Promise<Response>;\n",
    );

    for (const [packageName, subpath] of [
      ["vite", "client"],
      ["@pracht/vite-plugin", "virtual"],
    ]) {
      const packageDir = join(targetDir, "node_modules", packageName);
      await mkdir(packageDir, { recursive: true });
      await writeFile(
        join(packageDir, "package.json"),
        JSON.stringify({
          name: packageName,
          type: "module",
          exports: { [`./${subpath}`]: { types: `./${subpath}.d.ts` } },
        }),
      );
      await writeFile(join(packageDir, `${subpath}.d.ts`), "export {};\n");
    }

    const tscPath = fileURLToPath(
      new URL("../../../node_modules/typescript/bin/tsc", import.meta.url),
    );
    const serverResult = spawnSync(
      process.execPath,
      [tscPath, "--project", ".", "--pretty", "false"],
      {
        cwd: targetDir,
        encoding: "utf-8",
      },
    );
    const clientResult = spawnSync(
      process.execPath,
      [tscPath, "--project", "tsconfig.client.json", "--pretty", "false"],
      {
        cwd: targetDir,
        encoding: "utf-8",
      },
    );

    expect(serverResult.status).toBe(0);
    expect(clientResult.status).not.toBe(0);
    expect(clientResult.stdout).toContain(
      "Module '\"@pracht/core\"' has no exported member 'handlePrachtRequest'",
    );
    expect(clientResult.stdout).not.toContain("@pracht/core/server");
  });

  it("applies src declaration files to the client typecheck in both routers", async () => {
    const root = await mkdtemp(join(tmpdir(), "pracht-start-client-dts-"));
    const tscPath = fileURLToPath(
      new URL("../../../node_modules/typescript/bin/tsc", import.meta.url),
    );

    for (const router of ["manifest", "pages"]) {
      const targetDir = join(root, `app-${router}`);
      await scaffoldProject({
        adapter: NODE_ADAPTER,
        agentTools: false,
        packageManager: "pnpm",
        resolveRemoteVersions: false,
        router,
        targetDir,
      });

      // `pracht typegen` output and `Register` augmentations live in
      // `src/*.d.ts`. A minimal stand-in for `@pracht/core` keeps this about
      // which files the client program includes, not the real declarations.
      await rm(join(targetDir, "src"), { force: true, recursive: true });
      await rm(join(targetDir, "vite.config.ts"), { force: true });
      const routeDir = router === "pages" ? "src/pages" : "src/routes";
      await mkdir(join(targetDir, routeDir), { recursive: true });
      await writeFile(
        join(targetDir, "src/pracht.d.ts"),
        [
          'import "@pracht/core";',
          'declare module "@pracht/core" {',
          "  interface Register {",
          "    routes: { home: { ok: true } };",
          "  }",
          "}",
          "",
        ].join("\n"),
      );
      await writeFile(
        join(targetDir, routeDir, "home.ts"),
        [
          'import { useRouteData } from "@pracht/core";',
          'const ok: true = useRouteData("home").ok;',
          "void ok;",
          "// @ts-expect-error unknown route ids are rejected",
          'useRouteData("nope");',
          "",
        ].join("\n"),
      );

      const coreDir = join(targetDir, "node_modules/@pracht/core");
      await mkdir(coreDir, { recursive: true });
      await writeFile(
        join(coreDir, "package.json"),
        JSON.stringify({
          name: "@pracht/core",
          type: "module",
          exports: { ".": { browser: { types: "./index.d.ts" }, types: "./index.d.ts" } },
        }),
      );
      await writeFile(
        join(coreDir, "index.d.ts"),
        [
          "export interface Register {}",
          "type Routes = Register extends { routes: infer R } ? R : Record<string, unknown>;",
          "export declare function useRouteData<K extends keyof Routes>(id: K): Routes[K];",
          "",
        ].join("\n"),
      );
      for (const [packageName, subpath] of [
        ["vite", "client"],
        ["@pracht/vite-plugin", "virtual"],
      ]) {
        const packageDir = join(targetDir, "node_modules", packageName);
        await mkdir(packageDir, { recursive: true });
        await writeFile(
          join(packageDir, "package.json"),
          JSON.stringify({
            name: packageName,
            type: "module",
            exports: { [`./${subpath}`]: { types: `./${subpath}.d.ts` } },
          }),
        );
        await writeFile(join(packageDir, `${subpath}.d.ts`), "export {};\n");
      }

      const clientResult = spawnSync(
        process.execPath,
        [tscPath, "--project", "tsconfig.client.json", "--pretty", "false"],
        { cwd: targetDir, encoding: "utf-8" },
      );
      expect(clientResult.stdout, router).toBe("");
      expect(clientResult.status, router).toBe(0);
    }
  });

  it("scaffolds a cloudflare starter", async () => {
    const root = await mkdtemp(join(tmpdir(), "pracht-start-cf-"));
    const targetDir = join(root, "my-cf-app");

    await scaffoldProject({
      adapter: {
        description: "Cloudflare Workers with wrangler deploy",
        id: "cloudflare",
        label: "Cloudflare Workers",
        packageName: "@pracht/adapter-cloudflare",
        short: "cf",
      },
      packageManager: "pnpm",
      resolveRemoteVersions: false,
      targetDir,
    });

    const packageJson = await readFile(join(targetDir, "package.json"), "utf-8");
    const parsedPackageJson = JSON.parse(packageJson);
    const wranglerConfig = await readFile(join(targetDir, "wrangler.jsonc"), "utf-8");
    const pnpmWorkspace = await readFile(join(targetDir, "pnpm-workspace.yaml"), "utf-8");
    const readme = await readFile(join(targetDir, "README.md"), "utf-8");

    expect(packageJson).toMatch(/"@pracht\/cli": "\^\d+\.\d+\.\d+"/);
    expect(packageJson).toMatch(/"@pracht\/adapter-cloudflare": "\^\d+\.\d+\.\d+"/);

    expect(packageJson).toContain('"preview": "pracht preview"');
    // `wrangler types` generates the `Env` that src/env.d.ts registers, so the
    // typecheck regenerates it before tsrs reads it.
    expect(parsedPackageJson.scripts["cf-typegen"]).toBe("wrangler types");
    expect(parsedPackageJson.scripts.typecheck).toBe(
      "wrangler types && pracht typegen && tsrs --noEmit && tsrs --noEmit --project tsconfig.client.json",
    );
    expect(packageJson).toContain('"wrangler": "^4.81.0"');
    // A fixed date, never a generated one: workerd refuses to start when asked
    // for a compatibility date newer than its own binary, so "today" is by
    // construction at or beyond the newest release and breaks the app on the
    // day it is scaffolded.
    expect(wranglerConfig).toMatch(/"compatibility_date": "\d{4}-\d{2}-\d{2}"/);
    expect(packageJson).not.toContain('"@cloudflare/vite-plugin"');
    // `pracht build` generates dist/server/wrangler.json with the entry,
    // bundling, and assets directory, so the scaffold leaves them out.
    expect(wranglerConfig).not.toContain('"main"');
    expect(wranglerConfig).not.toContain('"no_bundle"');
    expect(wranglerConfig).not.toContain('"directory"');
    expect(wranglerConfig).toContain('"binding": "ASSETS"');
    // Content-hashed files are served without invoking the Worker.
    expect(wranglerConfig).toContain('"run_worker_first": ["/*", "!/assets/*"]');
    expect(existsSync(join(targetDir, "wrangler.jsonc"))).toBe(true);
    expect(existsSync(join(targetDir, "Dockerfile"))).toBe(false);
    expect(existsSync(join(targetDir, ".dockerignore"))).toBe(false);
    expect(parsedPackageJson.pnpm).toBeUndefined();
    expect(pnpmWorkspace).toContain('  - "."');
    expect(pnpmWorkspace).toContain("allowBuilds:");
    expect(pnpmWorkspace).toContain('  "esbuild": true');
    expect(pnpmWorkspace).toContain('  "workerd": true');
    expect(readme).toContain(
      "`pnpm-workspace.yaml#allowBuilds` allows only the dependency build scripts required by this starter.",
    );

    const tsconfig = await readFile(join(targetDir, "tsconfig.json"), "utf-8");
    expect(tsconfig).toMatchInlineSnapshot(`
      "{
        "compilerOptions": {
          "target": "ES2022",
          "lib": [
            "ES2022",
            "DOM",
            "DOM.Iterable"
          ],
          "module": "ESNext",
          "moduleResolution": "Bundler",
          "jsx": "react-jsx",
          "jsxImportSource": "preact",
          "types": [
            "vite/client",
            "@pracht/vite-plugin/virtual"
          ],
          "allowImportingTsExtensions": true,
          "verbatimModuleSyntax": true,
          "strict": true,
          "skipLibCheck": true,
          "noEmit": true
        }
      }
      "
    `);

    const envDts = await readFile(join(targetDir, "src/env.d.ts"), "utf-8");
    expect(envDts).toContain("interface Register");
    expect(envDts).toContain("env: Env");

    // Route loaders are type-checked by the client program too, so it has to
    // see the generated binding types as well.
    const clientTsconfig = JSON.parse(
      await readFile(join(targetDir, "tsconfig.client.json"), "utf-8"),
    );
    expect(clientTsconfig.include).toContain("worker-configuration.d.ts");
    expect(readme).toContain("pnpm run cf-typegen");

    const agents = await readFile(join(targetDir, "AGENTS.md"), "utf-8");
    expect(agents).toContain("wrangler.jsonc");
    expect(agents).toContain("Cloudflare Workers adapter");
  });

  it("keeps the scaffolded Cloudflare compatibility date from going stale", async () => {
    const root = await mkdtemp(join(tmpdir(), "pracht-start-cf-compat-"));
    const targetDir = join(root, "my-cf-app");

    await scaffoldProject({
      adapter: {
        description: "Cloudflare Workers with wrangler deploy",
        id: "cloudflare",
        label: "Cloudflare Workers",
        packageName: "@pracht/adapter-cloudflare",
        short: "cf",
      },
      packageManager: "pnpm",
      resolveRemoteVersions: false,
      targetDir,
    });

    const wranglerConfig = await readFile(join(targetDir, "wrangler.jsonc"), "utf-8");
    const date = /"compatibility_date": "([^"]+)"/.exec(wranglerConfig)?.[1];
    const ageDays = (Date.now() - Date.parse(`${date}T00:00:00Z`)) / 86_400_000;

    // The date is pinned because workerd rejects anything newer than its own
    // binary. Pinned dates rot silently, so fail once it is far enough behind
    // that new apps are opting out of a year of default-on runtime behaviour:
    // bump WRANGLER_COMPATIBILITY_DATE (and the wrangler pin) in
    // packages/start/src/index.js to the newest date that wrangler's workerd
    // accepts, then update this expectation's sibling docs.
    expect(ageDays).toBeGreaterThan(0);
    expect(ageDays).toBeLessThan(365);
  });

  it("scaffolds a static-export starter with no API route", async () => {
    const root = await mkdtemp(join(tmpdir(), "pracht-start-static-"));
    const targetDir = join(root, "my-static-app");

    await scaffoldProject({
      adapter: {
        description: "Pure static export — deploy dist/client to any static host",
        id: "static",
        label: "Static export",
        packageName: "@pracht/adapter-static",
        short: "static",
      },
      packageManager: "pnpm",
      resolveRemoteVersions: false,
      targetDir,
    });

    const packageJson = JSON.parse(await readFile(join(targetDir, "package.json"), "utf-8"));
    const viteConfig = await readFile(join(targetDir, "vite.config.ts"), "utf-8");
    const homeRoute = await readFile(join(targetDir, "src/routes/home.tsx"), "utf-8");
    const readme = await readFile(join(targetDir, "README.md"), "utf-8");
    const agentInstructions = await readFile(join(targetDir, "AGENTS.md"), "utf-8");

    expect(packageJson.dependencies).toMatchObject({
      "@pracht/adapter-static": workspaceRange("adapter-static"),
      "@pracht/core": workspaceRange("framework"),
    });
    expect(packageJson.devDependencies).toMatchObject({
      "@pracht/cli": workspaceRange("cli"),
      "@pracht/vite-plugin": workspaceRange("vite-plugin"),
    });
    expect(packageJson.scripts).toMatchObject({ build: "pracht build", preview: "pracht preview" });
    expect(packageJson.scripts.start).toBeUndefined();
    expect(viteConfig).toContain('import { staticAdapter } from "@pracht/adapter-static";');
    expect(viteConfig).toContain("adapter: staticAdapter()");

    // A static export has no server, so a scaffolded API route would make the
    // very first `pracht build` fail.
    expect(existsSync(join(targetDir, "src/api/health.ts"))).toBe(false);
    expect(homeRoute).not.toContain("/api/health");
    expect(homeRoute).not.toContain("src/api/*.ts");
    expect(readme).toContain("dist/client");
    expect(readme).not.toContain("src/api/health.ts");
    for (const guide of [readme, agentInstructions]) {
      expect(guide).toContain("send writes to an external service");
      expect(guide).not.toContain("HTTP-exposed capability");
    }
    expect(agentInstructions).not.toContain("generate middleware");
    expect(agentInstructions).not.toContain("generate api");
    expect(agentInstructions).not.toContain("--expose http");
    expect(agentInstructions).not.toContain("src/api/");

    // Both starter routes must be statically renderable.
    const routes = await readFile(join(targetDir, "src/routes.ts"), "utf-8");
    expect(routes).toContain('render: "ssg"');

    expect(existsSync(join(targetDir, "Dockerfile"))).toBe(false);
    expect(existsSync(join(targetDir, "wrangler.jsonc"))).toBe(false);
    expect(existsSync(join(targetDir, "netlify.toml"))).toBe(false);
  });

  it("scaffolds a static-export pages-router starter with no API route", async () => {
    const root = await mkdtemp(join(tmpdir(), "pracht-start-static-pages-"));
    const targetDir = join(root, "my-static-pages-app");

    await scaffoldProject({
      adapter: {
        description: "Pure static export — deploy dist/client to any static host",
        id: "static",
        label: "Static export",
        packageName: "@pracht/adapter-static",
        short: "static",
      },
      packageManager: "pnpm",
      resolveRemoteVersions: false,
      router: "pages",
      targetDir,
    });

    const home = await readFile(join(targetDir, "src/pages/index.tsx"), "utf-8");
    expect(existsSync(join(targetDir, "src/api/health.ts"))).toBe(false);
    expect(home).toContain('export const RENDER_MODE = "ssg";');
    expect(home).not.toContain("/api/health");
    expect(home).not.toContain("src/api/*.ts");
  });

  it("scaffolds a Netlify starter", async () => {
    const root = await mkdtemp(join(tmpdir(), "pracht-start-netlify-"));
    const targetDir = join(root, "my-netlify-app");

    await scaffoldProject({
      adapter: {
        description: "Netlify Functions with durable CDN caching",
        id: "netlify",
        label: "Netlify",
        packageName: "@pracht/adapter-netlify",
        short: "netlify",
      },
      packageManager: "pnpm",
      resolveRemoteVersions: false,
      targetDir,
    });

    const packageJson = JSON.parse(await readFile(join(targetDir, "package.json"), "utf-8"));
    const viteConfig = await readFile(join(targetDir, "vite.config.ts"), "utf-8");
    const netlifyConfig = await readFile(join(targetDir, "netlify.toml"), "utf-8");
    const gitignore = await readFile(join(targetDir, ".gitignore"), "utf-8");

    expect(packageJson.dependencies).toMatchObject({
      "@pracht/adapter-netlify": workspaceRange("adapter-netlify"),
      "@pracht/core": workspaceRange("framework"),
    });
    expect(packageJson.devDependencies["netlify-cli"]).toBe("^21.6.0");
    expect(packageJson.scripts).toMatchObject({
      deploy: "netlify deploy --build --prod",
      preview: "pracht build && netlify dev",
    });
    expect(viteConfig).toContain('import { netlifyAdapter } from "@pracht/adapter-netlify";');
    expect(viteConfig).toContain("adapter: netlifyAdapter()");
    expect(netlifyConfig).toContain('command = "pnpm build"');
    expect(netlifyConfig).toContain('publish = "dist/client"');
    expect(netlifyConfig).toContain('directory = "netlify/functions"');
    expect(gitignore).toContain(".netlify");
    expect(existsSync(join(targetDir, "Dockerfile"))).toBe(false);
    expect(existsSync(join(targetDir, "wrangler.jsonc"))).toBe(false);
  });

  it.each([
    [
      11,
      [
        "allowBuilds:",
        '  "esbuild": true',
        '  "netlify-cli": false',
        '  "sharp": false',
        '  "unix-dgram": false',
      ],
    ],
    [
      10,
      [
        "onlyBuiltDependencies:",
        '  - "esbuild"',
        "ignoredBuiltDependencies:",
        '  - "netlify-cli"',
        '  - "sharp"',
        '  - "unix-dgram"',
      ],
    ],
  ])("decides every Netlify CLI build script for pnpm %d", async (pnpmMajor, lines) => {
    const root = await mkdtemp(join(tmpdir(), "pracht-start-netlify-builds-"));
    const targetDir = join(root, "my-netlify-app");

    await scaffoldProject({
      adapter: {
        description: "Netlify Functions with durable CDN caching",
        id: "netlify",
        label: "Netlify",
        packageName: "@pracht/adapter-netlify",
        short: "netlify",
      },
      agentTools: false,
      packageManager: "pnpm",
      pnpmMajor,
      resolveRemoteVersions: false,
      targetDir,
    });

    const workspace = (await readFile(join(targetDir, "pnpm-workspace.yaml"), "utf-8")).split("\n");
    for (const line of lines) expect(workspace).toContain(line);
  });

  it("scaffolds a vercel starter", async () => {
    const root = await mkdtemp(join(tmpdir(), "pracht-start-vercel-"));
    const targetDir = join(root, "my-vercel-app");

    await scaffoldProject({
      adapter: {
        description: "Vercel Edge Functions with prebuilt deploy",
        id: "vercel",
        label: "Vercel",
        packageName: "@pracht/adapter-vercel",
        short: "vercel",
      },
      packageManager: "pnpm",
      resolveRemoteVersions: false,
      targetDir,
    });

    const packageJson = await readFile(join(targetDir, "package.json"), "utf-8");
    const parsedPackageJson = JSON.parse(packageJson);
    const readme = await readFile(join(targetDir, "README.md"), "utf-8");
    const pnpmWorkspace = await readFile(join(targetDir, "pnpm-workspace.yaml"), "utf-8");

    expect(packageJson).toMatch(/"@pracht\/adapter-vercel": "\^\d+\.\d+\.\d+"/);
    expect(packageJson).toMatch(/"vercel": "\^\d+\.\d+\.\d+"/);

    expect(packageJson).toContain('"deploy": "pracht build && vercel deploy --prebuilt"');
    expect(packageJson).toContain(
      '"typecheck": "pracht typegen && tsrs --noEmit && tsrs --noEmit --project tsconfig.client.json"',
    );
    expect(packageJson).not.toContain('"preview"');
    expect(readme).toContain("configured for Vercel");
    // `pnpm deploy` is pnpm's own workspace-deploy command and shadows the
    // package script, so the README has to print the explicit `run` form.
    expect(readme).toContain("pnpm run deploy");
    expect(readme).not.toContain("`pnpm deploy`");
    expect(existsSync(join(targetDir, "wrangler.jsonc"))).toBe(false);
    expect(existsSync(join(targetDir, "Dockerfile"))).toBe(false);
    expect(existsSync(join(targetDir, ".dockerignore"))).toBe(false);
    expect(parsedPackageJson.pnpm).toBeUndefined();
    expect(pnpmWorkspace).toContain('  - "."');
    expect(pnpmWorkspace).toContain("allowBuilds:");
    expect(pnpmWorkspace).toContain('  "esbuild": true');
    expect(pnpmWorkspace).not.toContain("workerd");
    expect(readme).toContain(
      "`pnpm-workspace.yaml#allowBuilds` allows only the dependency build scripts required by this starter.",
    );

    const tsconfig = await readFile(join(targetDir, "tsconfig.json"), "utf-8");
    expect(tsconfig).toMatchInlineSnapshot(`
      "{
        "compilerOptions": {
          "target": "ES2022",
          "lib": [
            "ES2022",
            "DOM",
            "DOM.Iterable"
          ],
          "module": "ESNext",
          "moduleResolution": "Bundler",
          "jsx": "react-jsx",
          "jsxImportSource": "preact",
          "types": [
            "vite/client",
            "@pracht/vite-plugin/virtual"
          ],
          "allowImportingTsExtensions": true,
          "verbatimModuleSyntax": true,
          "strict": true,
          "skipLibCheck": true,
          "noEmit": true
        }
      }
      "
    `);
  });

  it("scaffolds a pages-router starter", async () => {
    const root = await mkdtemp(join(tmpdir(), "pracht-start-pages-"));
    const targetDir = join(root, "my-pages-app");

    await scaffoldProject({
      adapter: {
        description: "Node.js server with a generated server entry",
        id: "node",
        label: "Node.js",
        packageName: "@pracht/adapter-node",
        short: "node",
      },
      packageManager: "pnpm",
      resolveRemoteVersions: false,
      router: "pages",
      targetDir,
    });

    const viteConfig = await readFile(join(targetDir, "vite.config.ts"), "utf-8");
    const readme = await readFile(join(targetDir, "README.md"), "utf-8");

    expect(viteConfig).toContain('pagesDir: "/src/pages"');
    expect(existsSync(join(targetDir, "src/pages/index.tsx"))).toBe(true);
    expect(existsSync(join(targetDir, "src/pages/_app.tsx"))).toBe(true);
    expect(existsSync(join(targetDir, "src/pages/404.tsx"))).toBe(true);
    expect(existsSync(join(targetDir, "src/routes/not-found.tsx"))).toBe(false);
    expect(existsSync(join(targetDir, "src/routes.ts"))).toBe(false);
    expect(readme).toContain("src/pages/");
    expect(readme).toContain("The pages router has no manifest");
    expect(readme).toContain("every module in `src/capabilities/`");
    expect(readme).toContain("`src/pages/_app.config.ts`");
    expect(readme).toContain("Pure static exports have no request runtime");
    expect(readme).toContain("export const REVALIDATE = 3600");

    // AGENTS.md is only seeded with agent tooling, so the README — which every
    // scaffold gets — carries the same convention for human readers, with the
    // same router-derived id.
    const pagesReadme = await readFile(join(targetDir, "README.md"), "utf-8");
    expect(pagesReadme).toContain('RENDER_MODE = "ssr"');
    expect(pagesReadme).toContain("loader` in `src/pages/index.tsx");
    expect(pagesReadme).toContain('`<Link route="index">`');
    expect(pagesReadme).not.toContain('`<Link route="home">`');

    const agents = await readFile(join(targetDir, "AGENTS.md"), "utf-8");
    // `href` is the muscle-memory prop from every other router, and it is the
    // first wall a new app hits — name the real API where an agent reads first.
    // The pages router derives ids from filenames, so the home page is `index`;
    // seeding `home` here would hand the agent the very error we are avoiding.
    expect(agents).toContain('`<Link route="index">`');
    expect(agents).toContain('`href("index")`');
    expect(agents).toContain('`navigate({ route: "index" })`');
    expect(agents).not.toContain('route="home"');
    expect(agents).toContain("`<Link href>` is a type error");
    expect(agents).toContain("pages routing");
    expect(agents).toContain("src/pages/");
    expect(agents).toContain("The pages router has no manifest");
    expect(agents).toContain("every module in `src/capabilities/`");
    expect(agents).toContain("`src/pages/_app.config.ts`");
    expect(agents).toContain("export const REVALIDATE = 3600");
    expect(agents).toContain("pracht generate middleware --name _middleware");

    const clientTsconfig = JSON.parse(
      await readFile(join(targetDir, "tsconfig.client.json"), "utf-8"),
    );
    expect(clientTsconfig).toEqual({
      extends: "./tsconfig.json",
      compilerOptions: { customConditions: ["browser"] },
      include: ["src/pages/**/*", "src/islands/**/*", "src/**/*.d.ts"],
      exclude: ["src/pages/**/_app.config.*", "src/pages/**/_middleware.*"],
    });
  });

  it("seeds pnpm edge build policy for every router and template permutation", async () => {
    const root = await mkdtemp(join(tmpdir(), "pracht-start-pnpm-edge-policy-"));

    for (const adapter of [
      {
        description: "Cloudflare Workers with wrangler deploy",
        id: "cloudflare",
        label: "Cloudflare Workers",
        packageName: "@pracht/adapter-cloudflare",
        short: "cf",
      },
      {
        description: "Vercel Edge Functions with prebuilt deploy",
        id: "vercel",
        label: "Vercel",
        packageName: "@pracht/adapter-vercel",
        short: "vercel",
      },
    ]) {
      for (const router of ["manifest", "pages"]) {
        for (const tailwind of [false, true]) {
          for (const pnpmMajor of [10, 11]) {
            const targetDir = join(
              root,
              `${adapter.id}-${router}-${tailwind ? "tailwind" : "minimal"}-pnpm${pnpmMajor}`,
            );
            await scaffoldProject({
              adapter,
              agentTools: false,
              packageManager: "pnpm",
              pnpmMajor,
              resolveRemoteVersions: false,
              router,
              tailwind,
              targetDir,
            });

            const packageJson = JSON.parse(
              await readFile(join(targetDir, "package.json"), "utf-8"),
            );
            const requiredBuilds = [
              ...(tailwind ? ["@tailwindcss/oxide"] : []),
              "esbuild",
              ...(adapter.id === "cloudflare" ? ["workerd"] : []),
            ];

            expect(packageJson.pnpm).toBeUndefined();
            const workspace = await readFile(join(targetDir, "pnpm-workspace.yaml"), "utf-8");
            expect(workspace).toContain('  - "."');

            if (pnpmMajor === 10) {
              expect(workspace).toContain("onlyBuiltDependencies:");
              expect(workspace).not.toContain("allowBuilds:");
              for (const dependency of requiredBuilds) {
                expect(workspace).toContain(`  - ${JSON.stringify(dependency)}`);
              }
            } else {
              expect(workspace).toContain("allowBuilds:");
              expect(workspace).not.toContain("onlyBuiltDependencies:");
              for (const dependency of requiredBuilds) {
                expect(workspace).toContain(`  ${JSON.stringify(dependency)}: true`);
              }
            }
          }
        }
      }
    }
  });

  // npm, yarn, and bun ignore pnpm-workspace.yaml entirely, so emitting one
  // leaves a config in the repo that nothing in the repo obeys.
  it("writes no pnpm-workspace.yaml for other package managers", async () => {
    const root = await mkdtemp(join(tmpdir(), "pracht-start-non-pnpm-edge-policy-"));

    for (const packageManager of ["npm", "yarn", "bun"]) {
      const targetDir = join(root, `${packageManager}-cf-app`);
      await scaffoldProject({
        adapter: {
          description: "Cloudflare Workers with wrangler deploy",
          id: "cloudflare",
          label: "Cloudflare Workers",
          packageName: "@pracht/adapter-cloudflare",
          short: "cf",
        },
        agentTools: false,
        packageManager,
        resolveRemoteVersions: false,
        targetDir,
      });

      const packageJson = JSON.parse(await readFile(join(targetDir, "package.json"), "utf-8"));
      expect(packageJson.pnpm).toBeUndefined();
      expect(existsSync(join(targetDir, "pnpm-workspace.yaml"))).toBe(false);
      // The policy is pnpm's alone, so its README note is pnpm's alone too.
      const readme = await readFile(join(targetDir, "README.md"), "utf-8");
      expect(readme).not.toContain("pnpm-workspace.yaml");
    }
  });

  it.each([10, 11])("keeps pnpm %i policy at a covering ancestor workspace", async (pnpmMajor) => {
    const root = await mkdtemp(join(tmpdir(), `pracht-start-ancestor-pnpm${pnpmMajor}-`));
    await writeFile(join(root, "pnpm-workspace.yaml"), 'packages:\n  - "apps/*"\n', "utf-8");
    const targetDir = join(root, "apps", "my-cf-app");

    const { pnpmWorkspaceNotice } = await scaffoldProject({
      adapter: {
        description: "Cloudflare Workers with wrangler deploy",
        id: "cloudflare",
        label: "Cloudflare Workers",
        packageName: "@pracht/adapter-cloudflare",
        short: "cf",
      },
      agentTools: false,
      packageManager: "pnpm",
      pnpmMajor,
      resolveRemoteVersions: false,
      tailwind: true,
      targetDir,
    });

    expect(existsSync(join(targetDir, "pnpm-workspace.yaml"))).toBe(false);
    expect(pnpmWorkspaceNotice).toEqual({
      packages: ["@tailwindcss/oxide", "esbuild", "workerd"],
      policy: pnpmMajor === 10 ? "onlyBuiltDependencies" : "allowBuilds",
      root,
    });
    const readme = await readFile(join(targetDir, "README.md"), "utf-8");
    expect(readme).toContain(
      `Add the listed dependencies to its \`${pnpmWorkspaceNotice.policy}\` block`,
    );
    expect(readme).toContain("no nested `pnpm-workspace.yaml` is generated");
  });

  it("creates a standalone policy when an ancestor workspace does not cover the app", async () => {
    const root = await mkdtemp(join(tmpdir(), "pracht-start-uncovered-workspace-"));
    await writeFile(join(root, "pnpm-workspace.yaml"), 'packages:\n  - "apps/*"\n', "utf-8");
    const targetDir = join(root, "tools", "my-cf-app");

    const { pnpmWorkspaceNotice } = await scaffoldProject({
      adapter: {
        description: "Cloudflare Workers with wrangler deploy",
        id: "cloudflare",
        label: "Cloudflare Workers",
        packageName: "@pracht/adapter-cloudflare",
        short: "cf",
      },
      agentTools: false,
      packageManager: "pnpm",
      pnpmMajor: 10,
      resolveRemoteVersions: false,
      targetDir,
    });

    expect(pnpmWorkspaceNotice).toBeNull();
    const workspace = await readFile(join(targetDir, "pnpm-workspace.yaml"), "utf-8");
    expect(workspace).toContain("onlyBuiltDependencies:");
    expect(workspace).toContain('  - "esbuild"');
    expect(workspace).toContain('  - "workerd"');
  });

  it.each([
    ["./apps/*", join("apps", "demo")],
    ["apps/**/web", join("apps", "web")],
    ["apps/**/web", join("apps", "team", "web")],
    ["./apps/**/web", join("apps", "team", "web")],
    ["**/web", join("apps", "team", "web")],
  ])("recognizes a covering ancestor workspace glob %s", async (glob, relativeTarget) => {
    const root = await mkdtemp(join(tmpdir(), "pracht-start-covered-double-star-"));
    await writeFile(join(root, "pnpm-workspace.yaml"), `packages:\n  - ${JSON.stringify(glob)}\n`);
    const targetDir = join(root, relativeTarget);

    const { pnpmWorkspaceNotice } = await scaffoldProject({
      adapter: {
        description: "Cloudflare Workers with wrangler deploy",
        id: "cloudflare",
        label: "Cloudflare Workers",
        packageName: "@pracht/adapter-cloudflare",
        short: "cf",
      },
      agentTools: false,
      packageManager: "pnpm",
      pnpmMajor: 11,
      resolveRemoteVersions: false,
      targetDir,
    });

    expect(pnpmWorkspaceNotice?.root).toBe(root);
    expect(existsSync(join(targetDir, "pnpm-workspace.yaml"))).toBe(false);
  });

  it("does not let a mid-pattern ** cover a non-matching suffix", async () => {
    const root = await mkdtemp(join(tmpdir(), "pracht-start-uncovered-double-star-"));
    await writeFile(join(root, "pnpm-workspace.yaml"), 'packages:\n  - "./apps/**/web"\n');
    const targetDir = join(root, "apps", "team", "other");

    const { pnpmWorkspaceNotice } = await scaffoldProject({
      adapter: {
        description: "Cloudflare Workers with wrangler dev",
        id: "cloudflare",
        label: "Cloudflare Workers",
        packageName: "@pracht/adapter-cloudflare",
        short: "cf",
      },
      agentTools: false,
      packageManager: "pnpm",
      pnpmMajor: 11,
      resolveRemoteVersions: false,
      targetDir,
    });

    expect(pnpmWorkspaceNotice).toBeNull();
    expect(await readFile(join(targetDir, "pnpm-workspace.yaml"), "utf-8")).toContain(
      "allowBuilds:",
    );
  });

  it("scaffolds a tailwind starter with the manifest router", async () => {
    const root = await mkdtemp(join(tmpdir(), "pracht-start-tailwind-"));
    const targetDir = join(root, "my-tailwind-app");

    await scaffoldProject({
      adapter: NODE_ADAPTER,
      packageManager: "pnpm",
      resolveRemoteVersions: false,
      tailwind: true,
      targetDir,
    });

    const packageJson = await readFile(join(targetDir, "package.json"), "utf-8");
    const viteConfig = await readFile(join(targetDir, "vite.config.ts"), "utf-8");
    const globalCss = await readFile(join(targetDir, "src/styles/global.css"), "utf-8");
    const shell = await readFile(join(targetDir, "src/shells/public.tsx"), "utf-8");
    const readme = await readFile(join(targetDir, "README.md"), "utf-8");

    expect(packageJson).toMatch(/"tailwindcss": "\^\d+\.\d+\.\d+"/);
    expect(packageJson).toMatch(/"@tailwindcss\/vite": "\^\d+\.\d+\.\d+"/);
    expect(viteConfig).toContain('import tailwindcss from "@tailwindcss/vite";');
    expect(viteConfig).toContain("plugins: [pracht({ adapter: nodeAdapter() }), tailwindcss()]");
    expect(globalCss).toBe('@import "tailwindcss";\n');
    expect(shell).toContain('import "../styles/global.css";');
    expect(readme).toContain("src/styles/global.css");
    const pnpmWorkspace = await readFile(join(targetDir, "pnpm-workspace.yaml"), "utf-8");
    expect(pnpmWorkspace).toContain('  "@tailwindcss/oxide": true');

    const agents = await readFile(join(targetDir, "AGENTS.md"), "utf-8");
    expect(agents).toContain("src/styles/global.css");
  });

  it("scaffolds a tailwind starter with the pages router", async () => {
    const root = await mkdtemp(join(tmpdir(), "pracht-start-tailwind-pages-"));
    const targetDir = join(root, "my-tailwind-pages-app");

    await scaffoldProject({
      adapter: NODE_ADAPTER,
      packageManager: "pnpm",
      resolveRemoteVersions: false,
      router: "pages",
      tailwind: true,
      targetDir,
    });

    const viteConfig = await readFile(join(targetDir, "vite.config.ts"), "utf-8");
    const app = await readFile(join(targetDir, "src/pages/_app.tsx"), "utf-8");

    expect(viteConfig).toContain(
      'plugins: [pracht({ pagesDir: "/src/pages", adapter: nodeAdapter() }), tailwindcss()]',
    );
    expect(app).toContain('import "../styles/global.css";');
    expect(existsSync(join(targetDir, "src/styles/global.css"))).toBe(true);
  });

  it("run --dry-run --json lists tailwind and docker files without writing", async () => {
    const root = await mkdtemp(join(tmpdir(), "pracht-start-dry-run-"));
    const targetDir = join(root, "my-dry-run-app");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    let output;
    try {
      await run([
        targetDir,
        "--adapter=node",
        "--router=manifest",
        "--template=tailwind",
        "--agent-tools",
        "--dry-run",
        "--json",
      ]);
      output = JSON.parse(logSpy.mock.calls.at(-1)[0]);
    } finally {
      logSpy.mockRestore();
    }

    expect(output.dryRun).toBe(true);
    expect(output.tailwind).toBe(true);
    expect(output.agentTools).toBe(true);
    expect(output.agentSkills).toBe("core");
    expect(output.files).toContain("Dockerfile");
    expect(output.files).toContain(".dockerignore");
    expect(output.files).toContain("src/styles/global.css");
    expect(output.files).toContain(".gitignore");
    expect(output.files).toContain(".mcp.json");
    expect(output.files).toContain("tsconfig.client.json");
    expect(output.files).toContain(".claude/skills/pracht-scaffold/SKILL.md");
    // The default is a core set, not the whole catalog: an audit skill has
    // nothing to audit in an eight-file starter, and every description it
    // seeds costs the agent context in every later session.
    expect(output.files).not.toContain(".claude/skills/audit-loaders/SKILL.md");
    expect(output.files.filter((file) => file.startsWith(".claude/skills/"))).toHaveLength(4);
    // The agent surface is opt-in: no capabilities skill until the author asks.
    expect(output.files).not.toContain(".claude/skills/add-capabilities/SKILL.md");
    expect(existsSync(targetDir)).toBe(false);
  });

  it("scaffolds a vite config without opting into llms.txt", async () => {
    for (const router of ["manifest", "pages"]) {
      const root = await mkdtemp(join(tmpdir(), "pracht-start-no-llms-"));
      const targetDir = join(root, "my-app");
      await scaffoldProject({
        adapter: NODE_ADAPTER,
        packageManager: "pnpm",
        resolveRemoteVersions: false,
        router,
        targetDir,
      });
      const viteConfig = await readFile(join(targetDir, "vite.config.ts"), "utf-8");
      expect(viteConfig).not.toContain("llmsTxt");
    }
  });

  it("run --dry-run --json omits tailwind files for the minimal template", async () => {
    const root = await mkdtemp(join(tmpdir(), "pracht-start-dry-run-minimal-"));
    const targetDir = join(root, "my-minimal-app");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    let output;
    try {
      await run([
        targetDir,
        "--adapter=vercel",
        "--router=manifest",
        "--template=minimal",
        "--no-agent-tools",
        "--dry-run",
        "--json",
      ]);
      output = JSON.parse(logSpy.mock.calls.at(-1)[0]);
    } finally {
      logSpy.mockRestore();
    }

    expect(output.tailwind).toBe(false);
    expect(output.agentTools).toBe(false);
    expect(output.agentSkills).toBeNull();
    expect(output.files).not.toContain("Dockerfile");
    expect(output.files).not.toContain("src/styles/global.css");
    expect(output.files).not.toContain(".mcp.json");
    expect(output.files.some((file) => file.startsWith(".claude/skills/"))).toBe(false);
    expect(existsSync(targetDir)).toBe(false);
  });

  it("seeds Claude Code skills and an MCP config by default", async () => {
    const root = await mkdtemp(join(tmpdir(), "pracht-start-agent-tools-"));
    const targetDir = join(root, "my-agent-app");

    await scaffoldProject({
      adapter: NODE_ADAPTER,
      packageManager: "pnpm",
      resolveRemoteVersions: false,
      targetDir,
    });

    const mcpConfig = JSON.parse(await readFile(join(targetDir, ".mcp.json"), "utf-8"));
    expect(mcpConfig.mcpServers.pracht).toEqual({
      command: "npx",
      // Pinned to the project's own @pracht/cli. `--yes @pracht/cli` fetched
      // the registry's latest instead, so the MCP server an agent talked to
      // could describe a different CLI than the app builds with. Not bare
      // `npx pracht` either: that resolves to a registry package literally
      // named `pracht` whenever the local bin is missing, which `--no-install`
      // turns into a loud failure.
      args: ["--no-install", "pracht", "dev-mcp"],
    });

    const skillFile = join(targetDir, ".claude/skills/pracht-scaffold/SKILL.md");
    expect(existsSync(skillFile)).toBe(true);
    expect(await readFile(skillFile, "utf-8")).toContain("name: pracht-scaffold");
    expect(existsSync(join(targetDir, ".claude/skills/audit-loaders/SKILL.md"))).toBe(false);

    const agents = await readFile(join(targetDir, "AGENTS.md"), "utf-8");
    expect(agents).toContain("## Agent tooling");
    expect(agents).toContain(".claude/skills/");
    expect(agents).toContain(".mcp.json");
    // The seeded set is a subset, so the instructions have to say where the
    // rest are — otherwise an agent hand-writes a SKILL.md that already exists.
    expect(agents).toContain("pracht skills add");
    expect(agents).toContain(".well-known/agent-skills/index.json");

    const readme = await readFile(join(targetDir, "README.md"), "utf-8");
    expect(readme).toContain("## Skills");
    expect(readme).toContain("pracht skills list");
    // The Navigating section is about route ids and nothing else; file
    // descriptions belong under Files.
    const navigating = readme.slice(readme.indexOf("## Navigating"));
    expect(navigating.slice(0, navigating.indexOf("## Checks"))).not.toContain(
      "- `.claude/skills/`",
    );
  });

  it("seeds the whole catalog with --agent-tools=full", async () => {
    const root = await mkdtemp(join(tmpdir(), "pracht-start-agent-tools-full-"));
    const targetDir = join(root, "my-full-agent-app");

    await scaffoldProject({
      adapter: NODE_ADAPTER,
      agentSkills: "full",
      packageManager: "pnpm",
      resolveRemoteVersions: false,
      targetDir,
    });

    expect(existsSync(join(targetDir, ".claude/skills/pracht-scaffold/SKILL.md"))).toBe(true);
    expect(existsSync(join(targetDir, ".claude/skills/audit-loaders/SKILL.md"))).toBe(true);

    // Nothing left to add, so nothing points at the catalog.
    const readme = await readFile(join(targetDir, "README.md"), "utf-8");
    expect(readme).toContain("The whole pracht skill catalog");
    expect(readme).not.toContain("pracht skills add");
  });

  // `pnpm deploy` is pnpm's own workspace-deploy command: it stages a workspace
  // package into a directory and never looks at the `deploy` script. A README
  // or AGENTS.md that prints it hands the reader a command that silently does
  // something else.
  it.each(["pnpm", "npm", "yarn", "bun"])(
    "prints a %s deploy command that runs the package script",
    async (packageManager) => {
      const root = await mkdtemp(join(tmpdir(), `pracht-start-deploy-${packageManager}-`));
      const targetDir = join(root, "my-deploy-app");

      await scaffoldProject({
        adapter: {
          description: "Cloudflare Workers with wrangler deploy",
          id: "cloudflare",
          label: "Cloudflare Workers",
          packageName: "@pracht/adapter-cloudflare",
          short: "cf",
        },
        packageManager,
        pnpmMajor: 11,
        resolveRemoteVersions: false,
        targetDir,
      });

      const expected = packageManager === "yarn" ? "yarn deploy" : `${packageManager} run deploy`;
      for (const file of ["README.md", "AGENTS.md"]) {
        const source = await readFile(join(targetDir, file), "utf-8");
        expect(source, `${file} deploy command`).toContain(expected);
        if (packageManager !== "yarn") {
          expect(source, `${file} deploy command`).not.toContain(`\`${packageManager} deploy\``);
        }
      }
    },
  );

  it("skips agent tooling when agentTools is false", async () => {
    const root = await mkdtemp(join(tmpdir(), "pracht-start-no-agent-tools-"));
    const targetDir = join(root, "my-plain-app");

    await scaffoldProject({
      adapter: NODE_ADAPTER,
      agentTools: false,
      packageManager: "pnpm",
      resolveRemoteVersions: false,
      targetDir,
    });

    expect(existsSync(join(targetDir, ".mcp.json"))).toBe(false);
    expect(existsSync(join(targetDir, ".claude"))).toBe(false);
    // Opting out means no agent instruction files either.
    expect(existsSync(join(targetDir, "AGENTS.md"))).toBe(false);
    expect(existsSync(join(targetDir, "CLAUDE.md"))).toBe(false);

    // The human-facing README still documents the same commands.
    const readme = await readFile(join(targetDir, "README.md"), "utf-8");
    expect(readme).toContain("pnpm dev");
  });

  it("initializes a git repository with an initial commit", async () => {
    const root = await mkdtemp(join(tmpdir(), "pracht-start-git-"));
    const targetDir = join(root, "my-git-app");

    await scaffoldProject({
      adapter: NODE_ADAPTER,
      packageManager: "pnpm",
      resolveRemoteVersions: false,
      targetDir,
    });

    const result = await initGitRepository(targetDir);

    expect(result.initialized).toBe(true);
    expect(existsSync(join(targetDir, ".git"))).toBe(true);

    const subject = execFileSync("git", ["-C", targetDir, "log", "-1", "--format=%s"], {
      encoding: "utf-8",
    }).trim();
    expect(subject).toBe("Initial commit from create-pracht");

    const status = execFileSync("git", ["-C", targetDir, "status", "--porcelain"], {
      encoding: "utf-8",
    }).trim();
    expect(status).toBe("");
  });

  it("skips git init inside an existing repository", async () => {
    const root = await mkdtemp(join(tmpdir(), "pracht-start-git-skip-"));
    execFileSync("git", ["-C", root, "init"], { encoding: "utf-8" });

    const targetDir = join(root, "my-nested-app");
    await scaffoldProject({
      adapter: NODE_ADAPTER,
      packageManager: "pnpm",
      resolveRemoteVersions: false,
      targetDir,
    });

    const result = await initGitRepository(targetDir);

    expect(result.initialized).toBe(false);
    expect(result.reason).toBe("existing-repo");
    expect(existsSync(join(targetDir, ".git"))).toBe(false);
  });

  it("parseArgs handles --yes flag", () => {
    const opts = parseArgs(["my-app", "--yes", "--skip-install"]);
    expect(opts.yes).toBe(true);
    expect(opts.dir).toBe("my-app");
    expect(opts.skipInstall).toBe(true);
  });

  it("parseArgs handles -y shorthand", () => {
    const opts = parseArgs(["-y"]);
    expect(opts.yes).toBe(true);
  });

  it("parseArgs handles --json flag", () => {
    const opts = parseArgs(["my-app", "--json", "--yes"]);
    expect(opts.json).toBe(true);
  });

  it("parseArgs handles --dry-run flag", () => {
    const opts = parseArgs(["my-app", "--dry-run"]);
    expect(opts.dryRun).toBe(true);
  });

  it("parseArgs handles --tailwind and --no-tailwind flags", () => {
    expect(parseArgs([]).tailwind).toBeUndefined();
    expect(parseArgs(["--tailwind"]).tailwind).toBe(true);
    expect(parseArgs(["--no-tailwind"]).tailwind).toBe(false);
  });

  it("parseArgs handles --template flag", () => {
    expect(parseArgs(["--template=minimal"]).tailwind).toBe(false);
    expect(parseArgs(["--template=tailwind"]).tailwind).toBe(true);
  });

  it("parseArgs lets an explicit tailwind flag override --template", () => {
    expect(parseArgs(["--template=tailwind", "--no-tailwind"]).tailwind).toBe(false);
    expect(parseArgs(["--template=minimal", "--tailwind"]).tailwind).toBe(true);
  });

  it("parseArgs throws ValidationError for invalid template", () => {
    expect(() => parseArgs(["--template=invalid"])).toThrow(ValidationError);
    expect(() => parseArgs(["--template=invalid"])).toThrow(/Invalid template/);
  });

  it("parseArgs handles --agent-tools and --no-agent-tools flags", () => {
    expect(parseArgs([]).agentTools).toBeUndefined();
    expect(parseArgs(["--agent-tools"]).agentTools).toBe(true);
    expect(parseArgs(["--agent-tools"]).agentSkills).toBeUndefined();
    expect(parseArgs(["--agent-tools=core"]).agentSkills).toBe("core");
    expect(parseArgs(["--agent-tools=full"]).agentTools).toBe(true);
    expect(parseArgs(["--agent-tools=full"]).agentSkills).toBe("full");
    expect(() => parseArgs(["--agent-tools=some"])).toThrow(/Use core or full/);
    expect(parseArgs(["--no-agent-tools"]).agentTools).toBe(false);
  });

  it("falls back to the versions released alongside it, and says so", async () => {
    const root = await mkdtemp(join(tmpdir(), "pracht-start-offline-"));
    const targetDir = join(root, "my-offline-app");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    let printed;
    try {
      await run([
        targetDir,
        "--adapter=node",
        "--router=manifest",
        "--template=minimal",
        "--no-agent-tools",
        "--no-git",
        "--skip-install",
      ]);
      printed = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    } finally {
      fetchSpy.mockRestore();
      logSpy.mockRestore();
    }

    const packageJson = JSON.parse(await readFile(join(targetDir, "package.json"), "utf-8"));
    expect(packageJson.dependencies["@pracht/core"]).toBe(workspaceRange("framework"));
    expect(packageJson.dependencies["@pracht/adapter-node"]).toBe(workspaceRange("adapter-node"));
    expect(packageJson.devDependencies["@pracht/cli"]).toBe(workspaceRange("cli"));
    expect(packageJson.devDependencies["@pracht/vite-plugin"]).toBe(workspaceRange("vite-plugin"));
    expect(printed).toContain("Could not look up the latest versions on the npm registry");
    expect(printed).toContain(`@pracht/core@${workspaceRange("framework")}`);
  });

  it("reads the recorded fallback versions outside the monorepo", async () => {
    const root = await mkdtemp(join(tmpdir(), "pracht-start-published-"));
    const packageRoot = join(root, "node_modules/create-pracht");
    await mkdir(packageRoot, { recursive: true });

    expect(loadFallbackVersionRanges(packageRoot)).toEqual({});

    await writeFile(
      join(packageRoot, FALLBACK_VERSIONS_FILE),
      JSON.stringify({ "@pracht/core": "^9.9.9" }),
    );
    expect(loadFallbackVersionRanges(packageRoot)).toEqual({ "@pracht/core": "^9.9.9" });
  });

  it("scaffolds preact-render-to-string within @pracht/core's peer range", async () => {
    const root = await mkdtemp(join(tmpdir(), "pracht-start-prts-"));
    const targetDir = join(root, "my-prts-app");
    await scaffoldProject({
      adapter: NODE_ADAPTER,
      agentTools: false,
      packageManager: "pnpm",
      resolveRemoteVersions: false,
      targetDir,
    });

    const core = JSON.parse(
      readFileSync(
        fileURLToPath(new URL("../../framework/package.json", import.meta.url)),
        "utf-8",
      ),
    );
    const packageJson = JSON.parse(await readFile(join(targetDir, "package.json"), "utf-8"));
    expect(packageJson.dependencies["preact-render-to-string"]).toBe(
      core.peerDependencies["preact-render-to-string"],
    );
  });

  it("scaffolds the Preact release the workspace tests and benchmarks", async () => {
    const root = await mkdtemp(join(tmpdir(), "pracht-start-preact-"));
    const targetDir = join(root, "my-preact-app");
    await scaffoldProject({
      adapter: NODE_ADAPTER,
      agentTools: false,
      packageManager: "pnpm",
      resolveRemoteVersions: false,
      targetDir,
    });

    const workspace = JSON.parse(
      readFileSync(fileURLToPath(new URL("../../../package.json", import.meta.url)), "utf-8"),
    );
    const workspacePreact = workspace.devDependencies.preact;
    // An exact, stable release: a pre-release pin would test a version that a
    // caret range in a new project never installs.
    expect(workspacePreact).toMatch(/^\d+\.\d+\.\d+$/);
    const packageJson = JSON.parse(await readFile(join(targetDir, "package.json"), "utf-8"));
    // Runtime dependencies: the Node server imports Preact from node_modules,
    // so the Dockerfile's production prune must keep it.
    expect(packageJson.dependencies.preact).toBe(`^${workspacePreact}`);
    expect(packageJson.devDependencies.preact).toBeUndefined();
  });

  it("parseArgs handles --no-git flag", () => {
    expect(parseArgs([]).git).toBe(true);
    expect(parseArgs(["--no-git"]).git).toBe(false);
  });

  it("parseArgs throws ValidationError for invalid adapter", () => {
    expect(() => parseArgs(["--adapter=invalid"])).toThrow(ValidationError);
    expect(() => parseArgs(["--adapter=invalid"])).toThrow(/Invalid adapter/);
  });

  it("parseArgs throws ValidationError for invalid router", () => {
    expect(() => parseArgs(["--router=invalid"])).toThrow(ValidationError);
    expect(() => parseArgs(["--router=invalid"])).toThrow(/Invalid router/);
  });

  it("ValidationError has code 2", () => {
    const err = new ValidationError("test");
    expect(err.code).toBe(2);
    expect(err.message).toBe("test");
    expect(err).toBeInstanceOf(Error);
  });
});
