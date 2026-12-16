import { afterEach, expect, it } from "vitest";
import {
  cleanupTempDirs,
  createRepoTempDir,
  runCli,
  runCliStatus,
  writeInspectableManifestApp,
  writeInspectablePagesApp,
  writeProjectFile,
} from "./helpers/cli-fixtures.js";

afterEach(cleanupTempDirs);

it("explains inherited wiring and uses a matching analysis", () => {
  const cwd = createRepoTempDir("explain-");
  writeInspectableManifestApp(cwd);
  writeProjectFile(
    cwd,
    "dist/server/route-sizes.json",
    JSON.stringify([
      { path: "/dashboard", render: "ssr", totalGzipBytes: 1 },
      { path: "/dashboard", render: "isg", totalGzipBytes: 2048 },
    ]),
  );
  const result = runCli(["explain", "/dashboard"], { cwd }).stdout;
  expect(result).toContain("auth");
  expect(result).toContain("./server/dashboard-loader.ts");
  expect(result).toContain("cached pages");
  expect(result).toContain("2.0kb gzip");
});

it("matches concrete pages-router URLs without running loaders", () => {
  const cwd = createRepoTempDir("explain-pages-");
  writeInspectablePagesApp(cwd);
  writeProjectFile(
    cwd,
    "src/pages/blog/[slug].tsx",
    'export function loader() { throw new Error("never called"); }\nexport function Component(){return null;}',
  );
  const result = JSON.parse(runCli(["explain", "/blog/hello?q=1", "--json"], { cwd }).stdout);
  expect(result.route).toMatchObject({ path: "/blog/:slug", hydration: "full", render: "ssr" });
  expect(result.loader).toContain("[slug].tsx");
  expect(result.gzipBytes).toBeNull();
  expect(result.lifecycle.navigation).toContain("JSON");
  const missing = runCliStatus(["explain", "/missing", "--json"], { cwd });
  expect(missing.status).toBe(1);
  expect(JSON.parse(missing.stderr).error).toContain("No page matches");
}, 30000);

it("explains an ISG path with no getStaticPaths export", () => {
  const cwd = createRepoTempDir("explain-isg-");
  writeInspectableManifestApp(cwd);
  writeProjectFile(
    cwd,
    "src/routes.ts",
    `import { defineApp, route, timeRevalidate } from "@pracht/core";
export const app = defineApp({ routes: [
  route("/posts/:id", "./routes/post.tsx", { render: "isg", revalidate: timeRevalidate(60) }),
] });`,
  );
  writeProjectFile(cwd, "src/routes/post.tsx", "export function Component() { return null; }");
  const report = JSON.parse(runCli(["explain", "/posts/42", "--json"], { cwd }).stdout);
  expect(report.lifecycle.document).toContain("every request");
  expect(report.lifecycle.document).not.toContain("cached pages");
});
