import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { detectPackageManager, installCommand } from "../src/optional-dependency.ts";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

/** A fresh directory marked as a repository root, so detection never walks above it. */
function project(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "pracht-pm-"));
  dirs.push(root);
  mkdirSync(join(root, ".git"));
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(join(root, file, ".."), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  return root;
}

describe("detectPackageManager", () => {
  it.each([
    ["pnpm-lock.yaml", "pnpm"],
    ["yarn.lock", "yarn"],
    ["bun.lock", "bun"],
    ["bun.lockb", "bun"],
    ["package-lock.json", "npm"],
  ] as const)("reads %s as %s", (lockfile, manager) => {
    const root = project({ "package.json": "{}", [lockfile]: "" });
    expect(detectPackageManager({ root, userAgent: "" })).toBe(manager);
  });

  it("prefers the packageManager field over a lockfile and the user agent", () => {
    const root = project({
      "package.json": JSON.stringify({ packageManager: "yarn@4.5.0+sha512.abc" }),
      "package-lock.json": "{}",
    });
    expect(detectPackageManager({ root, userAgent: "pnpm/9.0.0 npm/? node/v22" })).toBe("yarn");
  });

  it("walks up from a monorepo subpackage to the workspace root", () => {
    const workspace = project({
      "package.json": "{}",
      "pnpm-workspace.yaml": "packages:\n  - apps/*\n",
      "pnpm-lock.yaml": "",
      "apps/web/package.json": JSON.stringify({ name: "web" }),
    });
    const root = join(workspace, "apps/web");
    expect(detectPackageManager({ root, userAgent: "npm/10.0.0 node/v22" })).toBe("pnpm");
    expect(installCommand("wrangler", { dev: true, root, userAgent: "" })).toBe(
      "pnpm add -D wrangler",
    );
  });

  it("does not walk above a workspace root that declares workspaces", () => {
    const outer = project({ "yarn.lock": "" });
    const root = join(outer, "repo");
    mkdirSync(join(root, "app"), { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ workspaces: ["app"] }));
    expect(detectPackageManager({ root: join(root, "app"), userAgent: "" })).toBe("npm");
  });

  it("falls back to the manager running the CLI, then npm", () => {
    const root = project({ "package.json": "{}" });
    expect(detectPackageManager({ root, userAgent: "bun/1.2.0 npm/? node/v22" })).toBe("bun");
    expect(detectPackageManager({ root, userAgent: "deno/2.0.0" })).toBe("npm");
    expect(detectPackageManager({ root, userAgent: "" })).toBe("npm");
  });

  it("ignores an unknown packageManager value", () => {
    const root = project({
      "package.json": JSON.stringify({ packageManager: "deno@2.0.0" }),
      "bun.lock": "",
    });
    expect(detectPackageManager({ root, userAgent: "" })).toBe("bun");
  });
});

describe("installCommand", () => {
  it.each([
    ["package-lock.json", "npm install @pracht/capabilities", "npm install -D wrangler"],
    ["pnpm-lock.yaml", "pnpm add @pracht/capabilities", "pnpm add -D wrangler"],
    ["yarn.lock", "yarn add @pracht/capabilities", "yarn add -D wrangler"],
    ["bun.lock", "bun add @pracht/capabilities", "bun add -d wrangler"],
  ])("renders %s project commands", (lockfile, dependency, devDependency) => {
    const root = project({ [lockfile]: "" });
    expect(installCommand("@pracht/capabilities", { root, userAgent: "" })).toBe(dependency);
    expect(installCommand("wrangler", { dev: true, root, userAgent: "" })).toBe(devDependency);
  });
});
