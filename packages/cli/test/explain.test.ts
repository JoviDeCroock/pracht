import { defineApp, resolveApp, route } from "@pracht/core";
import { expect, it } from "vitest";
import { describeLifecycle } from "../src/commands/explain.js";

const [page] = resolveApp(defineApp({ routes: [route("/", "./routes/home.tsx")] })).routes;
it("distinguishes document navigation from route-state requests", () => {
  for (const hydration of ["islands", "none"] as const) {
    const result = describeLifecycle({ ...page, render: "ssg", hydration }, false);
    expect(result.document).toContain("Build");
    expect(result.navigation).toContain("document");
    expect(result.navigation).not.toContain("JSON");
  }
  expect(describeLifecycle({ ...page, render: "spa" }, true).navigation).toContain("generated");
  expect(
    describeLifecycle({ ...page, render: "ssg", hasLoader: true }, false).navigation,
  ).toContain("JSON");
});

it("distinguishes a reusable shell from a page without server work", () => {
  const simple = { ...page, hasLoader: false, hasHead: false };
  expect(describeLifecycle(simple, false).navigation).toContain("without a route-state request");
  const shell = describeLifecycle({ ...simple, hasShellLoader: true }, false);
  expect(shell.navigation).toContain("Reuse loaded shell");
  expect(shell.revalidation).toContain("shell loader");
});
