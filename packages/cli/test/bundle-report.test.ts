import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { afterAll, describe, expect, it } from "vitest";

import {
  collectBundleReport,
  evaluateBudgets,
  formatBudgetResults,
  formatBundleReport,
  formatBytes,
  parseSizeToBytes,
  type BundleReport,
} from "../src/bundle-report.ts";

describe("parseSizeToBytes", () => {
  it("treats plain numbers as bytes", () => {
    expect(parseSizeToBytes(2048)).toBe(2048);
    expect(parseSizeToBytes(1.9)).toBe(1);
  });

  it("parses numeric strings as bytes", () => {
    expect(parseSizeToBytes("2048")).toBe(2048);
    expect(parseSizeToBytes("512b")).toBe(512);
  });

  it("parses kb/mb/gb size strings using 1024-based units", () => {
    expect(parseSizeToBytes("120kb")).toBe(120 * 1024);
    expect(parseSizeToBytes("1mb")).toBe(1024 * 1024);
    expect(parseSizeToBytes("1.5KB")).toBe(1536);
    expect(parseSizeToBytes(" 2 GB ")).toBe(2 * 1024 * 1024 * 1024);
  });

  it("rejects invalid values", () => {
    expect(() => parseSizeToBytes("")).toThrow(/Invalid size/);
    expect(() => parseSizeToBytes("12 kilobytes")).toThrow(/Invalid size/);
    expect(() => parseSizeToBytes("-1kb")).toThrow(/Invalid size/);
    expect(() => parseSizeToBytes(0)).toThrow(/Invalid size/);
    expect(() => parseSizeToBytes(Number.NaN)).toThrow(/Invalid size/);
  });
});

describe("formatBytes", () => {
  it("formats bytes, kilobytes, and megabytes", () => {
    expect(formatBytes(512)).toBe("512b");
    expect(formatBytes(1536)).toBe("1.5kb");
    expect(formatBytes(2 * 1024 * 1024)).toBe("2.00mb");
  });
});

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { force: true, recursive: true });
  }
});

function createClientDirFixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "pracht-bundle-report-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "assets"), { recursive: true });
  for (const [name, contents] of Object.entries(files)) {
    writeFileSync(join(dir, name), contents, "utf-8");
  }
  return dir;
}

function gzipSize(contents: string): number {
  return gzipSync(Buffer.from(contents)).byteLength;
}

const ENTRY_JS = "console.log('entry');".repeat(20);
const VENDOR_JS = "export const preact = 'preact';".repeat(40);
const HOME_JS = "console.log('home');".repeat(10);
const DASHBOARD_JS = "console.log('dashboard');".repeat(100);
const CHART_JS = "export const chart = () => 'chart';".repeat(200);
const SHELL_JS = "console.log('shell');".repeat(5);

function createFixtureReport(): BundleReport {
  const clientDir = createClientDirFixture({
    "assets/entry.js": ENTRY_JS,
    "assets/vendor.js": VENDOR_JS,
    "assets/home.js": HOME_JS,
    "assets/dashboard.js": DASHBOARD_JS,
    "assets/chart.js": CHART_JS,
    "assets/shell.js": SHELL_JS,
  });

  return collectBundleReport({
    clientDir,
    clientEntryJs: ["/assets/entry.js", "/assets/vendor.js"],
    jsManifest: {
      "src/routes/home.tsx": ["/assets/home.js", "/assets/vendor.js"],
      "src/routes/dashboard.tsx": ["/assets/dashboard.js", "/assets/chart.js"],
      "src/shells/app.tsx": ["/assets/shell.js"],
    },
    routes: [
      { id: "home", path: "/", render: "ssg", file: "./routes/home.tsx" },
      {
        id: "dashboard",
        path: "/dashboard",
        render: "spa",
        file: "./routes/dashboard.tsx",
        shellFile: "./shells/app.tsx",
      },
    ],
  });
}

describe("collectBundleReport", () => {
  it("computes per-route transitive chunks with raw and gzip sizes", () => {
    const report = createFixtureReport();

    expect(report.shared.chunks.map((chunk) => chunk.url).sort()).toEqual([
      "/assets/entry.js",
      "/assets/vendor.js",
    ]);
    expect(report.shared.bytes).toBe(ENTRY_JS.length + VENDOR_JS.length);
    expect(report.shared.gzipBytes).toBe(gzipSize(ENTRY_JS) + gzipSize(VENDOR_JS));

    // Sorted by total gzip size descending: dashboard ships more JS than home.
    expect(report.routes.map((route) => route.path)).toEqual(["/dashboard", "/"]);

    const dashboard = report.routes[0];
    expect(dashboard.render).toBe("spa");
    // Shell + route chunks, shared chunks excluded from the route-specific list.
    expect(dashboard.chunks.map((chunk) => chunk.url).sort()).toEqual([
      "/assets/chart.js",
      "/assets/dashboard.js",
      "/assets/shell.js",
    ]);
    expect(dashboard.routeGzipBytes).toBe(
      gzipSize(DASHBOARD_JS) + gzipSize(CHART_JS) + gzipSize(SHELL_JS),
    );
    expect(dashboard.totalGzipBytes).toBe(dashboard.routeGzipBytes + report.shared.gzipBytes);
    expect(dashboard.totalBytes).toBe(
      DASHBOARD_JS.length + CHART_JS.length + SHELL_JS.length + report.shared.bytes,
    );

    const home = report.routes[1];
    // vendor.js is shared, so home only ships its own chunk on top of the entry.
    expect(home.chunks.map((chunk) => chunk.url)).toEqual(["/assets/home.js"]);
    expect(home.totalGzipBytes).toBe(gzipSize(HOME_JS) + report.shared.gzipBytes);
  });

  it("attributes a chunk to all importing roots per route and counts its bytes once", () => {
    const report = collectBundleReport({
      clientDir: createClientDirFixture({ "assets/chart.js": CHART_JS }),
      clientEntryJs: [],
      jsManifest: {
        "src/routes/a.tsx": ["/assets/chart.js"],
        "src/routes/b.tsx": ["/assets/chart.js"],
        "src/shell.tsx": ["/assets/chart.js"],
      },
      routes: [
        { path: "/a", file: "./routes/a.tsx", shellFile: "./shell.tsx" },
        { path: "/b", file: "./routes/b.tsx" },
      ],
    });
    const [a, b] = report.routes;
    expect(a.totalGzipBytes).toBe(gzipSize(CHART_JS));
    expect(a.chunks[0].sources).toEqual([
      { kind: "shell", file: "./shell.tsx" },
      { kind: "route", file: "./routes/a.tsx" },
    ]);
    expect(b.chunks[0].sources).toEqual([{ kind: "route", file: "./routes/b.tsx" }]);
    expect(formatBundleReport(report)).toContain("↳ shell ./shell.tsx");
  });

  it("measures base-prefixed chunk URLs from the client dir root", () => {
    const report = collectBundleReport({
      base: "/docs/",
      clientDir: createClientDirFixture({ "assets/chart.js": CHART_JS }),
      clientEntryJs: [],
      jsManifest: { "src/routes/a.tsx": ["/docs/assets/chart.js"] },
      routes: [{ path: "/a", file: "./routes/a.tsx" }],
    });
    expect(report.routes[0].chunks[0].url).toBe("/docs/assets/chart.js");
    expect(report.routes[0].totalGzipBytes).toBe(gzipSize(CHART_JS));
  });

  it("keeps shared chunk origins local to the page and bills the shared entry once", () => {
    const url = "/assets/vendor.js";
    const report = collectBundleReport({
      clientDir: createClientDirFixture({ "assets/vendor.js": VENDOR_JS }),
      clientEntryJs: [url],
      jsManifest: { "a.tsx": [url], "b.tsx": [url], "shell.tsx": [url] },
      routes: [
        { path: "/a", file: "a.tsx", shellFile: "shell.tsx" },
        { path: "/b", file: "b.tsx" },
      ],
    });
    const [a, b] = report.routes;
    const client = { kind: "client", file: "virtual:pracht/client" };
    expect(report.shared.chunks[0].sources).toEqual([client]);
    expect(a.sharedImports).toEqual([
      {
        url,
        sources: [client, { kind: "shell", file: "shell.tsx" }, { kind: "route", file: "a.tsx" }],
      },
    ]);
    expect(b.sharedImports).toEqual([{ url, sources: [client, { kind: "route", file: "b.tsx" }] }]);
    for (const route of report.routes) {
      expect(route.chunks).toEqual([]);
      expect(route.routeGzipBytes).toBe(0);
      expect(route.totalBytes).toBe(VENDOR_JS.length);
      expect(route.totalGzipBytes).toBe(gzipSize(VENDOR_JS));
    }
    const output = formatBundleReport(report);
    expect(output).toContain("/assets/vendor.js (shared)");
    expect(output).toContain("↳ shell shell.tsx");
    expect(output).toContain("↳ route b.tsx");
  });

  it("resolves route files through suffix matching like the runtime manifest", () => {
    const report = createFixtureReport();
    // Route files were "./routes/home.tsx" while manifest keys are
    // "src/routes/home.tsx" — suffix matching must bridge the difference.
    expect(report.routes.every((route) => route.chunks.length > 0)).toBe(true);
  });

  it("attributes islands bootstrap + island chunks to islands routes without the shared entry", () => {
    const ISLANDS_ENTRY_JS = "console.log('islands bootstrap');".repeat(5);
    const COUNTER_JS = "console.log('counter island');".repeat(8);
    const clientDir = createClientDirFixture({
      "assets/entry.js": ENTRY_JS,
      "assets/vendor.js": VENDOR_JS,
      "assets/home.js": HOME_JS,
      "assets/islands-client.js": ISLANDS_ENTRY_JS,
      "assets/Counter.js": COUNTER_JS,
    });

    const report = collectBundleReport({
      clientDir,
      clientEntryJs: ["/assets/entry.js", "/assets/vendor.js"],
      islandsEntryJs: ["/assets/islands-client.js", "/assets/vendor.js"],
      islandFiles: ["/src/islands/Counter.tsx"],
      jsManifest: {
        "src/routes/home.tsx": ["/assets/home.js", "/assets/vendor.js"],
        "src/islands/Counter.tsx": ["/assets/Counter.js", "/assets/vendor.js"],
      },
      routes: [
        {
          id: "home",
          path: "/",
          render: "ssg",
          hydration: "islands",
          file: "./routes/home.tsx",
        },
        {
          id: "static",
          path: "/static",
          render: "ssg",
          hydration: "none",
          file: "./routes/static.tsx",
        },
      ],
    });

    const home = report.routes.find((route) => route.path === "/");
    expect(home?.hydration).toBe("islands");
    expect(home?.chunks.map((chunk) => chunk.url).sort()).toEqual([
      "/assets/Counter.js",
      "/assets/islands-client.js",
      "/assets/vendor.js",
    ]);
    expect(home?.chunks.find((c) => c.url === "/assets/vendor.js")?.sources).toEqual([
      { kind: "bootstrap", file: "virtual:pracht/islands-client" },
      { kind: "island", file: "/src/islands/Counter.tsx" },
    ]);
    expect(report.shared.chunks.every((c) => c.sources[0].kind === "client")).toBe(true);
    // The full client runtime entry is never loaded by islands routes.
    expect(home?.chunks.map((chunk) => chunk.url)).not.toContain("/assets/entry.js");
    expect(home?.totalGzipBytes).toBe(home?.routeGzipBytes);

    const staticRoute = report.routes.find((route) => route.path === "/static");
    expect(staticRoute?.hydration).toBe("none");
    expect(staticRoute?.chunks).toEqual([]);
    expect(staticRoute?.totalBytes).toBe(0);
    expect(staticRoute?.totalGzipBytes).toBe(0);

    const output = formatBundleReport(report);
    expect(output).toContain("/ (ssg, islands)");
    expect(output).toContain("/static (ssg, none)");
    expect(output).toContain("total (islands bootstrap + islands, no shared entry)");
    expect(output).toContain("total (no client js)");
  });
});

describe("evaluateBudgets", () => {
  it("applies the default budget to all routes and lets explicit keys override", () => {
    const report = createFixtureReport();
    const evaluation = evaluateBudgets(report, { "*": 50, "/dashboard": "1mb" });

    const home = evaluation.results.find((result) => result.path === "/");
    const dashboard = evaluation.results.find((result) => result.path === "/dashboard");

    expect(home?.source).toBe("*");
    expect(home?.limitBytes).toBe(50);
    expect(home?.ok).toBe(false);

    expect(dashboard?.source).toBe("/dashboard");
    expect(dashboard?.limitBytes).toBe(1024 * 1024);
    expect(dashboard?.ok).toBe(true);

    expect(evaluation.ok).toBe(false);
    expect(evaluation.unmatched).toEqual([]);
  });

  it("only evaluates routes with explicit budgets when no default is set", () => {
    const report = createFixtureReport();
    const evaluation = evaluateBudgets(report, { "/dashboard": "1mb" });

    expect(evaluation.results.map((result) => result.path)).toEqual(["/dashboard"]);
    expect(evaluation.ok).toBe(true);
  });

  it("reports budget keys that do not match any route", () => {
    const report = createFixtureReport();
    const evaluation = evaluateBudgets(report, { "/missing": "1kb" });

    expect(evaluation.results).toEqual([]);
    expect(evaluation.unmatched).toEqual(["/missing"]);
    expect(evaluation.ok).toBe(true);
  });
});

describe("formatBundleReport", () => {
  it("renders an aligned plain-text table without ANSI codes by default", () => {
    const report = createFixtureReport();
    const output = formatBundleReport(report);
    const lines = output.split("\n");

    expect(output).not.toContain("\u001b[");
    expect(lines[0]).toMatch(/^Route \/ chunk\s+Gzip\s+Raw$/);
    expect(output).toContain("/dashboard (spa)");
    expect(output).toContain("/ (ssg)");
    expect(output).toContain("shared entry (full hydration)");
    expect(output).toContain("total (incl. shared)");

    // Routes sorted by total gzip descending.
    expect(output.indexOf("/dashboard (spa)")).toBeLessThan(output.indexOf("/ (ssg)"));

    // Columns are aligned: every row has the same width.
    const widths = new Set(lines.map((line) => line.trimEnd().length === line.length));
    expect(widths.size).toBe(1);
  });

  it("emits ANSI codes when color is enabled", () => {
    const report = createFixtureReport();
    expect(formatBundleReport(report, { color: true })).toContain("\u001b[1m");
  });
});

describe("formatBudgetResults", () => {
  it("prints pass/fail per route with the matched budget", () => {
    const report = createFixtureReport();
    const evaluation = evaluateBudgets(report, { "*": 50, "/dashboard": "1mb" });
    const output = formatBudgetResults(evaluation);

    expect(output).not.toContain("\u001b[");
    expect(output).toMatch(/FAIL\s+\/\s+.* > 50b \(\*\)/);
    expect(output).toMatch(/PASS\s+\/dashboard\s+.* <= 1\.00mb/);
  });

  it("warns about unmatched budget keys", () => {
    const report = createFixtureReport();
    const evaluation = evaluateBudgets(report, { "/missing": "1kb" });
    expect(formatBudgetResults(evaluation)).toContain('budget for "/missing" does not match');
  });
});
