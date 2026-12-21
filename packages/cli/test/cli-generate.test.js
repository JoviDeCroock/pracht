import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  cleanupTempDirs,
  cliPath,
  createTempDir,
  createRepoTempDir,
  repoRoot,
  runCli,
  runCliStatus,
  writeManifestApp,
  writePagesApp,
  writeProjectFile,
} from "./helpers/cli-fixtures.js";

afterEach(cleanupTempDirs);

describe("@pracht/cli generate", () => {
  it("reports the published package version", () => {
    const packageJson = JSON.parse(
      readFileSync(resolve(repoRoot, "packages/cli/package.json"), "utf-8"),
    );

    const env = { ...process.env };
    delete env.NODE_ENV;
    const result = spawnSync(process.execPath, [cliPath, "--version"], {
      cwd: repoRoot,
      encoding: "utf-8",
      env,
    });

    expect(result.status).toBe(0);
    expect(`${result.stdout}${result.stderr}`.trim()).toBe(packageJson.version);
  });

  it("scaffolds shell, middleware, route, and api modules for manifest apps", () => {
    const appDir = createTempDir("pracht-cli-manifest-");
    writeManifestApp(appDir);

    runCli(["generate", "shell", "--name", "app"], { cwd: appDir });
    runCli(["generate", "middleware", "--name", "auth"], { cwd: appDir });

    const apiResult = runCli(
      ["generate", "api", "--path", "/health", "--methods", "GET,POST", "--json"],
      { cwd: appDir },
    );
    const apiJson = JSON.parse(apiResult.stdout);

    runCli(
      [
        "generate",
        "route",
        "--path",
        "/dashboard",
        "--render",
        "isg",
        "--revalidate",
        "120",
        "--shell",
        "app",
        "--middleware",
        "auth",
        "--loader",
        "--error-boundary",
      ],
      { cwd: appDir },
    );

    const manifest = readFileSync(join(appDir, "src/routes.ts"), "utf-8");
    const shellSource = readFileSync(join(appDir, "src/shells/app.tsx"), "utf-8");
    const middlewareSource = readFileSync(join(appDir, "src/middleware/auth.ts"), "utf-8");
    const routeSource = readFileSync(join(appDir, "src/routes/dashboard.tsx"), "utf-8");
    const apiSource = readFileSync(join(appDir, "src/api/health.ts"), "utf-8");

    expect(apiJson).toMatchObject({
      created: ["src/api/health.ts"],
      kind: "api",
      ok: true,
      updated: [],
    });
    expect(shellSource).toContain("export function Shell({ children }: ShellProps)");
    expect(middlewareSource).toContain("export const middleware: MiddlewareFn");
    expect(routeSource).toContain("export async function loader(_args: LoaderArgs)");
    expect(routeSource).toContain("export function ErrorBoundary({ error }: ErrorBoundaryProps)");
    expect(apiSource).toContain("export function GET(_args: ApiRouteArgs)");
    expect(apiSource).toContain("export async function POST({ request }: ApiRouteArgs)");
    expect(manifest).toContain('import { defineApp, route, timeRevalidate } from "@pracht/core";');
    expect(manifest).toContain('shells: {\n    app: "./shells/app.tsx",\n  },');
    expect(manifest).toContain('middleware: {\n    auth: "./middleware/auth.ts",\n  },');
    expect(manifest).toContain('route("/dashboard", "./routes/dashboard.tsx", {');
    expect(manifest).toContain('shell: "app",');
    expect(manifest).toContain('middleware: ["auth"],');
    expect(manifest).toContain("revalidate: timeRevalidate(120)");
  });

  it("scaffolds a shell with a loader read through useShellData()", () => {
    const appDir = createTempDir("pracht-cli-shell-loader-");
    writeManifestApp(appDir);

    runCli(["generate", "shell", "--name", "app", "--loader"], { cwd: appDir });

    const shellSource = readFileSync(join(appDir, "src/shells/app.tsx"), "utf-8");
    expect(shellSource).toContain("export async function loader(_args: LoaderArgs)");
    expect(shellSource).toContain("const data = useShellData<typeof loader>();");
    expect(shellSource).toContain("export function Shell({ children }: ShellProps)");
  });

  it("emits a Playwright smoke test alongside generated routes when e2e tooling exists", () => {
    const appDir = createTempDir("pracht-cli-smoke-");
    writeManifestApp(appDir);

    // No Playwright setup: no test emitted.
    runCli(["generate", "route", "--path", "/reports"], { cwd: appDir });
    expect(existsSync(join(appDir, "e2e/reports.spec.ts"))).toBe(false);

    // With an e2e directory the test is emitted by default.
    writeProjectFile(appDir, "e2e/.gitkeep", "");
    writeProjectFile(appDir, "yarn.lock", "");
    const result = JSON.parse(
      runCli(["generate", "route", "--path", "/blog/:slug", "--json"], { cwd: appDir }).stdout,
    );
    expect(result.created).toContain("e2e/blog-slug.spec.ts");
    expect(result.notes).toEqual([expect.stringContaining("Run: yarn add -D @playwright/test")]);

    const testSource = readFileSync(join(appDir, "e2e/blog-slug.spec.ts"), "utf-8");
    expect(testSource).toContain('test("renders /blog/:slug"');
    expect(testSource).toContain('page.goto("/blog/example-slug")');
    expect(testSource).toContain('toHaveText("Slug")');

    // --no-test opts out even when the setup exists.
    runCli(["generate", "route", "--path", "/contact", "--no-test"], { cwd: appDir });
    expect(existsSync(join(appDir, "e2e/contact.spec.ts"))).toBe(false);
  });

  it("explains the Playwright dependency when --test forces a smoke test", () => {
    const appDir = createTempDir("pracht-cli-forced-smoke-");
    writeManifestApp(appDir);

    const result = JSON.parse(
      runCli(["generate", "route", "--path", "/reports", "--test", "--json"], {
        cwd: appDir,
      }).stdout,
    );

    expect(result.created).toContain("e2e/reports.spec.ts");
    expect(result.notes).toEqual([
      expect.stringContaining("The generated smoke test imports `@playwright/test`"),
    ]);
  });

  it("scaffolds pages-router routes without touching a manifest", () => {
    const appDir = createTempDir("pracht-cli-pages-");
    writePagesApp(appDir);

    runCli(["generate", "route", "--path", "/blog/:slug", "--render", "ssg", "--loader"], {
      cwd: appDir,
    });

    const routePath = join(appDir, "src/pages/blog/[slug].tsx");
    expect(existsSync(routePath)).toBe(true);

    const routeSource = readFileSync(routePath, "utf-8");
    expect(routeSource).toContain('export const RENDER_MODE = "ssg";');
    expect(routeSource).toContain("export function getStaticPaths()");
    expect(routeSource).toContain('slug: "example-slug"');
  });

  it("scaffolds the root pages-router _middleware file", () => {
    const appDir = createRepoTempDir("pracht-cli-pages-middleware-");
    writePagesApp(appDir);
    writeProjectFile(
      appDir,
      "vite.config.ts",
      `import { pracht } from ${JSON.stringify(resolve(repoRoot, "packages/vite-plugin/src/index.ts"))};
export default { plugins: [pracht({ pagesDir: "/src/pages" })] };`,
    );

    runCli(["generate", "middleware", "--name", "_middleware"], { cwd: appDir });

    const middlewareSource = readFileSync(join(appDir, "src/pages/_middleware.ts"), "utf-8");
    expect(middlewareSource).toContain("export const middleware: MiddlewareFn");
  });

  it("refuses pages middleware when the installed Pracht plugin predates support", () => {
    const appDir = createTempDir("pracht-cli-pages-middleware-old-plugin-");
    writePagesApp(appDir);
    writeProjectFile(
      appDir,
      "vite.config.ts",
      `const pracht = (_options) => ({ name: "pracht" });
export default { plugins: [pracht({ pagesDir: "/src/pages" })] };`,
    );

    const result = spawnSync(
      process.execPath,
      [cliPath, "generate", "middleware", "--name", "_middleware"],
      { cwd: appDir, encoding: "utf-8" },
    );

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain(
      "Upgrade `@pracht/vite-plugin` to a version that supports pages middleware",
    );
    expect(existsSync(join(appDir, "src/pages/_middleware.ts"))).toBe(false);
  });

  it("refuses pages middleware when the executed Vite config selects a static adapter", () => {
    const appDir = createRepoTempDir("pracht-cli-pages-middleware-static-");
    writePagesApp(appDir);
    writeProjectFile(
      appDir,
      "vite.config.ts",
      `import { pracht } from ${JSON.stringify(resolve(repoRoot, "packages/vite-plugin/src/index.ts"))};
import { staticAdapter } from ${JSON.stringify(resolve(repoRoot, "packages/adapter-static/src/index.ts"))};

const createPlugins = () => [
  pracht({ pagesDir: "/src/pages", adapter: staticAdapter() }),
];
export default async () => ({ plugins: createPlugins() });`,
    );

    const result = spawnSync(
      process.execPath,
      [cliPath, "generate", "middleware", "--name", "_middleware"],
      { cwd: appDir, encoding: "utf-8" },
    );

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain(
      "Pure static exports cannot use request middleware",
    );
    expect(existsSync(join(appDir, "src/pages/_middleware.ts"))).toBe(false);
  });

  it("uses the production SSR build config when checking for a static adapter", () => {
    const appDir = createRepoTempDir("pracht-cli-pages-middleware-production-static-");
    writePagesApp(appDir);
    writeProjectFile(
      appDir,
      "vite.config.ts",
      `import { pracht } from ${JSON.stringify(resolve(repoRoot, "packages/vite-plugin/src/index.ts"))};
import { staticAdapter } from ${JSON.stringify(resolve(repoRoot, "packages/adapter-static/src/index.ts"))};

export default ({ command, isSsrBuild, mode }) => ({
  plugins: [
    pracht({
      pagesDir: "/src/pages",
      ...(command === "build" && isSsrBuild && mode === "production"
        ? { adapter: staticAdapter() }
        : {}),
    }),
  ],
});`,
    );

    const result = spawnSync(
      process.execPath,
      [cliPath, "generate", "middleware", "--name", "_middleware"],
      { cwd: appDir, encoding: "utf-8" },
    );

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain(
      "Pure static exports cannot use request middleware",
    );
    expect(existsSync(join(appDir, "src/pages/_middleware.ts"))).toBe(false);
  });

  it("resolves thenable Vite plugins when checking for a static adapter", () => {
    const appDir = createRepoTempDir("pracht-cli-pages-middleware-thenable-static-");
    writePagesApp(appDir);
    writeProjectFile(
      appDir,
      "vite.config.ts",
      `import { pracht } from ${JSON.stringify(resolve(repoRoot, "packages/vite-plugin/src/index.ts"))};
import { staticAdapter } from ${JSON.stringify(resolve(repoRoot, "packages/adapter-static/src/index.ts"))};

export default {
  plugins: [
    Promise.resolve(pracht({ pagesDir: "/src/pages", adapter: staticAdapter() })),
  ],
};`,
    );

    const result = spawnSync(
      process.execPath,
      [cliPath, "generate", "middleware", "--name", "_middleware"],
      { cwd: appDir, encoding: "utf-8" },
    );

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain(
      "Pure static exports cannot use request middleware",
    );
    expect(existsSync(join(appDir, "src/pages/_middleware.ts"))).toBe(false);
  });

  it("scaffolds a self-naming capability module for pages apps", () => {
    const appDir = createTempDir("pracht-cli-pages-capability-");
    writePagesApp(appDir);
    writeProjectFile(appDir, "pnpm-lock.yaml", "");

    const result = spawnSync(
      process.execPath,
      [
        cliPath,
        "generate",
        "capability",
        "--name",
        "notes.search",
        "--expose",
        "http",
        "--description",
        "Find notes whose title matches the query.",
        "--json",
      ],
      { cwd: appDir, encoding: "utf-8" },
    );

    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout);
    expect(payload.created).toEqual(["src/capabilities/notes-search.ts"]);
    // The directory is the registry in pages mode; nothing to update.
    expect(payload.updated).toEqual([]);
    expect(payload.notes).toEqual([expect.stringContaining("Run: pnpm add @pracht/capabilities")]);

    const source = readFileSync(join(appDir, "src/capabilities/notes-search.ts"), "utf-8");
    expect(source).toContain('name: "notes.search",');
  });

  it("prints the install command for the app's package manager when @pracht/capabilities is missing", () => {
    const appDir = createTempDir("pracht-cli-manifest-capability-bun-");
    writeManifestApp(appDir);
    writeProjectFile(appDir, "bun.lock", "");

    const generated = JSON.parse(
      runCli(["generate", "capability", "--name", "notes.search", "--json"], { cwd: appDir })
        .stdout,
    );
    expect(generated.notes).toEqual([expect.stringContaining("Run: bun add @pracht/capabilities")]);

    const doctor = runCliStatus(["doctor", "--json"], { cwd: appDir });
    const report = JSON.parse(doctor.stdout);
    expect(report.checks).toContainEqual(
      expect.objectContaining({
        status: "error",
        message: expect.stringContaining("Install it (`bun add @pracht/capabilities`)"),
      }),
    );
  });

  it("refuses to duplicate an existing pages middleware extension", () => {
    const appDir = createTempDir("pracht-cli-pages-middleware-existing-");
    writePagesApp(appDir);
    writeProjectFile(
      appDir,
      "src/pages/_middleware.js",
      "export const middleware = async (_args, next) => next();",
    );

    const result = spawnSync(
      process.execPath,
      [cliPath, "generate", "middleware", "--name", "_middleware"],
      { cwd: appDir, encoding: "utf-8" },
    );

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain("already exists");
    expect(existsSync(join(appDir, "src/pages/_middleware.ts"))).toBe(false);
  });

  it.each(["_middleware.md", "_middleware.vue", "admin/_middleware.ts"])(
    "refuses to scaffold over middleware-shaped path %s",
    (middlewarePath) => {
      const appDir = createTempDir("pracht-cli-pages-middleware-shaped-");
      writePagesApp(appDir);
      writeProjectFile(
        appDir,
        `src/pages/${middlewarePath}`,
        "export const middleware = async (_args, next) => next();",
      );

      const result = spawnSync(
        process.execPath,
        [cliPath, "generate", "middleware", "--name", "_middleware"],
        { cwd: appDir, encoding: "utf-8" },
      );

      expect(result.status).not.toBe(0);
      expect(`${result.stdout}${result.stderr}`).toContain("already exists");
      expect(existsSync(join(appDir, "src/pages/_middleware.ts"))).toBe(false);
    },
  );

  it("refuses to scaffold over an empty _middleware directory", () => {
    const appDir = createTempDir("pracht-cli-pages-middleware-empty-dir-");
    writePagesApp(appDir);
    mkdirSync(join(appDir, "src/pages/_middleware"), { recursive: true });

    const result = spawnSync(
      process.execPath,
      [cliPath, "generate", "middleware", "--name", "_middleware"],
      { cwd: appDir, encoding: "utf-8" },
    );

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain("already exists");
    expect(existsSync(join(appDir, "src/pages/_middleware.ts"))).toBe(false);
  });

  it("rejects named pages-router middleware", () => {
    const appDir = createTempDir("pracht-cli-pages-middleware-named-");
    writePagesApp(appDir);

    const result = spawnSync(
      process.execPath,
      [cliPath, "generate", "middleware", "--name", "auth"],
      { cwd: appDir, encoding: "utf-8" },
    );
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain("single root-level `_middleware.ts`");
    expect(existsSync(join(appDir, "src/pages/auth.ts"))).toBe(false);
    expect(existsSync(join(appDir, "src/middleware/auth.ts"))).toBe(false);
  });

  it("scaffolds pages-router ISG with its required policy", () => {
    const appDir = createTempDir("pracht-cli-pages-isg-");
    writePagesApp(appDir);

    runCli(["generate", "route", "--path", "/pricing", "--render", "isg", "--revalidate", "120"], {
      cwd: appDir,
    });

    const routeSource = readFileSync(join(appDir, "src/pages/pricing.tsx"), "utf-8");
    expect(routeSource).toContain('export const RENDER_MODE = "isg";');
    expect(routeSource).toContain("export const REVALIDATE = 120;");
  });

  it("rejects misplaced revalidation before creating a route file", () => {
    const appDir = createTempDir("pracht-cli-pages-invalid-revalidate-");
    writePagesApp(appDir);

    const result = spawnSync(
      process.execPath,
      [cliPath, "generate", "route", "--path", "/broken", "--render", "ssr", "--revalidate", "60"],
      { cwd: appDir, encoding: "utf-8" },
    );
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain("only valid together");
    expect(existsSync(join(appDir, "src/pages/broken.tsx"))).toBe(false);
  });
});
