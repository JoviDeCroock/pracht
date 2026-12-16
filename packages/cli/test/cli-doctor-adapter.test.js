import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  cleanupTempDirs,
  createRepoTempDir,
  runCliStatus,
  writeInspectableManifestApp,
  writeInspectablePagesApp,
  writeProjectFile,
} from "./helpers/cli-fixtures.js";
afterEach(cleanupTempDirs);

it("checks static prerequisites on the live graph without changing Vite config", () => {
  const cwd = createRepoTempDir("doctor-adapter-");
  writeInspectableManifestApp(cwd);
  const config = () => readFileSync(join(cwd, "vite.config.ts"), "utf8");
  const original = config();
  const result = runCliStatus(["doctor", "--adapter", "static", "--json"], { cwd });
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout).ok).toBe(false);
  expect(result.stdout).toContain("/dashboard");
  expect(result.stdout).toContain("Static export: API routes");
  expect(config()).toBe(original);
  const node = runCliStatus(["doctor", "--adapter", "node"], { cwd });
  expect(node.stdout).toContain("replicas");
  expect(node.stdout).not.toContain("Static export:");
}, 30000);

it("checks Wrangler and adapter installation on a pages project", () => {
  const cwd = createRepoTempDir("doctor-pages-");
  writeInspectablePagesApp(cwd);
  writeProjectFile(cwd, "wrangler.jsonc", JSON.stringify({ main: "dist/server/server.js" }));
  const result = runCliStatus(["doctor", "--adapter=cloudflare", "--json"], { cwd });
  expect(result.stdout).toContain("@pracht/adapter-cloudflare");
  expect(result.stdout).toContain("worker.js");
  expect(result.stdout).toContain("Checking the current app graph for cloudflare");
});

it("rejects unknown targets before loading an app", () => {
  const result = runCliStatus(["doctor", "--adapter", "other", "--json"], {
    cwd: createRepoTempDir("doctor-unknown-"),
  });
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stderr).error).toContain("Choose --adapter");
});
