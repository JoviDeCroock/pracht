import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

import { expect, it } from "vitest";

type Manifest = { peerDependencies?: Record<string, string> };

const require = createRequire(import.meta.url);
const read = (path: string) => JSON.parse(readFileSync(path, "utf-8")) as Manifest;

// Keeps the published peer from promising more (or less) than an install of
// `@tanstack/preact-query` can resolve. TanStack's adapter accepts Preact 11
// from 5.104.2, the floor of the devDependency this resolves against.
it("accepts only the Preact versions @tanstack/preact-query accepts", () => {
  const own = read(new URL("../package.json", import.meta.url).pathname);
  const tanstack = read(require.resolve("@tanstack/preact-query/package.json"));
  expect(own.peerDependencies?.preact).toBe(tanstack.peerDependencies?.preact);
});
