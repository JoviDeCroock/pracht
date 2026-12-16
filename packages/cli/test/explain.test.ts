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
  expect(shell.navigation).toContain("reuse the visitor");
  expect(shell.revalidation).toContain("shell loader");
});

it("requires a rebuild to refresh static exports in every hydration mode", () => {
  for (const hydration of ["full", "islands", "none"] as const) {
    const report = describeLifecycle({ ...page, render: "ssg", hydration, hasLoader: true }, true);
    expect(report.revalidation).toContain("Rebuild");
    expect(report.navigation).toContain(hydration === "full" ? "generated" : "document");
  }
});

it("refreshes prerendered shell data before reusing visitor data", () => {
  const shell = { ...page, hasLoader: false, hasHead: false, hasShellLoader: true };
  for (const render of ["ssg", "isg", "ssr"] as const) {
    const { navigation } = describeLifecycle({ ...shell, render }, false);
    expect(navigation).toContain("first navigation after an SSG or ISG document");
    expect(navigation).toContain("visitor");
  }
  expect(describeLifecycle({ ...shell, render: "ssg" }, true).navigation).not.toContain("visitor");
});

it("limits dynamic ISG caching to paths enumerated at build time", () => {
  const [post] = resolveApp(
    defineApp({ routes: [route("/posts/:id", "./routes/post.tsx")] }),
  ).routes;
  const dynamic = { ...post, render: "isg" as const };
  const skipped = describeLifecycle({ ...dynamic, hasStaticPaths: false }, false);
  expect(skipped.document).toContain("every request");
  expect(skipped.document).not.toContain("cached pages");
  for (const hasStaticPaths of [true, undefined]) {
    const report = describeLifecycle({ ...dynamic, hasStaticPaths }, false);
    expect(report.document).toContain("getStaticPaths()");
    expect(report.document).toContain("every request");
  }
});
