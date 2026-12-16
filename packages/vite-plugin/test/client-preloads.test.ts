import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build, type BuildOptions } from "vite";
import { expect, it, vi } from "vitest";

import { createClientPreloadPlugin } from "../src/client-preloads.ts";
import { PRACHT_CLIENT_MODULE_ID } from "../src/plugin-assets.ts";

async function clientEntry(modulePreload?: BuildOptions["modulePreload"]) {
  const root = mkdtempSync(join(tmpdir(), "pracht-preload-"));
  try {
    const files = {
      "vendor.js": "export const value = Math.random()",
      "plain.js": 'export { value } from "./vendor.js";',
      "styled.js": 'import "./page.css"; export { value } from "./vendor.js";',
      "page.css": ".page { color: red }",
      "extra.js": "export const extra = Math.random()",
      "a.js": 'export { extra } from "./extra.js"; export const a = 1;',
      "b.js": 'export { extra } from "./extra.js"; export const b = 2;',
    };
    for (const [file, contents] of Object.entries(files)) writeFileSync(join(root, file), contents);
    const result = await build({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [
        {
          name: "test-client",
          resolveId(id) {
            return id === PRACHT_CLIENT_MODULE_ID ? id : null;
          },
          load(id) {
            if (id === PRACHT_CLIENT_MODULE_ID)
              return `
            import { value } from "/vendor.js";
            window.routes = [value, () => import("/plain.js"), () => import("/styled.js"), () => import("/a.js"), () => import("/b.js")];
          `;
          },
        },
        createClientPreloadPlugin(),
      ],
      build: {
        write: false,
        minify: false,
        modulePreload,
        rollupOptions: {
          input: PRACHT_CLIENT_MODULE_ID,
          output: {
            codeSplitting: { groups: [{ name: "vendor", test: /vendor\.js$/ }] },
            chunkFileNames: "assets/[name].js",
            assetFileNames: "assets/[name][extname]",
          },
        },
      },
    });
    if (Array.isArray(result) || !("output" in result)) throw new Error("Expected one build");
    const entry = result.output.find((chunk) => chunk.type === "chunk" && chunk.isEntry);
    if (entry?.type !== "chunk") throw new Error("Missing client entry");
    return entry.code;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

it("drops only redundant preloads and keeps JS parallel with new CSS and shared dependencies", async () => {
  const code = await clientEntry();
  expect(code.match(/plain\.js/g)).toHaveLength(1);
  expect(code.match(/styled\.js/g)).toHaveLength(2);
  expect(code).toContain("assets/styled.css");
  expect(code).toContain("assets/extra.js");
});

it("leaves an app's preload resolver in control", async () => {
  const resolveDependencies = vi.fn((_file: string, deps: string[]) => deps);
  const code = await clientEntry({ resolveDependencies });
  expect(resolveDependencies).toHaveBeenCalledWith(
    "assets/plain.js",
    ["assets/plain.js", "assets/vendor.js"],
    expect.anything(),
  );
  expect(code.match(/plain\.js/g)).toHaveLength(2);
});
