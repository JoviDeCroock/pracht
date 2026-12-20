import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { generateRoute, generateShell } from "../src/commands/generate.ts";
import { readProjectConfig } from "../src/project.ts";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

/** A manifest whose `shells`/`routes` share one line, which the editors cannot extend. */
function inlineManifestApp(): string {
  const root = mkdtempSync(join(tmpdir(), "pracht-generate-atomic-"));
  dirs.push(root);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(
    join(root, "vite.config.ts"),
    'import { pracht } from "@pracht/vite-plugin";\nexport default { plugins: [pracht()] };\n',
  );
  writeFileSync(
    join(root, "src/routes.ts"),
    'import { defineApp } from "@pracht/core";\n\nexport const app = defineApp({ shells: {}, routes: [] });\n',
  );
  return root;
}

describe("generate leaves nothing behind when the manifest edit fails", () => {
  it("does not write the shell module", () => {
    const root = inlineManifestApp();
    expect(() => generateShell("main", readProjectConfig(root))).toThrow(/shells/);
    expect(existsSync(join(root, "src/shells/main.tsx"))).toBe(false);
  });

  it("does not write the route module", () => {
    const root = inlineManifestApp();
    expect(() =>
      generateRoute(
        { path: "/about", render: "ssg" } as Parameters<typeof generateRoute>[0],
        readProjectConfig(root),
      ),
    ).toThrow(/routes/);
    expect(existsSync(join(root, "src/routes/about.tsx"))).toBe(false);
  });
});
