import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  API_REPORT_PATH,
  describeApiReportDrift,
  diffApiReports,
  generateApiReport,
} from "../scripts/api-report.ts";

describe("@pracht/core API report", () => {
  it("matches the checked-in packages/framework/api-report.api.md", { timeout: 120_000 }, () => {
    const expected = readFileSync(API_REPORT_PATH, "utf-8");
    const actual = generateApiReport();
    // Callable consts, aliases that depend on the app's Register, and
    // overloads need to survive even in a program with no app registration.
    expect(actual).toContain("invokeCapability#2: <T = unknown>(name: HasRegisteredCapabilities");
    expect(actual).toContain(
      "useRouteData#1: <TRoute extends RouteId>(routeId: TRoute): RouteDataFor<TRoute>",
    );
    expect(actual).toContain("route#2: (path: string, config: RouteConfig): RouteDefinition");
    expect(actual).not.toContain("route#3:");
    if (actual !== expected) {
      throw new Error(describeApiReportDrift(expected, actual));
    }
  });

  it("shows a changed overload even when the export name and kind stay the same", () => {
    const before = "## `@pracht/core`\nroute: function\nroute#1: (path: string): RouteDefinition";
    const after = before.replace("path: string", "path: URL");
    expect(diffApiReports(before, after)).toEqual({
      removed: ["`@pracht/core`  route#1: (path: string): RouteDefinition"],
      added: ["`@pracht/core`  route#1: (path: URL): RouteDefinition"],
    });
  });

  it("names added and removed exports by entry point", () => {
    const before = [
      "## `@pracht/core`",
      "",
      "```text",
      "defineApp: function",
      "route: function",
      "```",
    ].join("\n");
    const after = before.replace("route: function", "RouteConfig: interface");
    expect(diffApiReports(before, after)).toEqual({
      added: ["`@pracht/core`  RouteConfig: interface"],
      removed: ["`@pracht/core`  route: function"],
    });
    const message = describeApiReportDrift(before, after);
    expect(message).toContain("+ `@pracht/core`  RouteConfig: interface");
    expect(message).toContain("- `@pracht/core`  route: function");
    expect(message).toContain("pnpm api:update");
  });
});
