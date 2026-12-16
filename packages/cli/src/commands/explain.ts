import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { matchAppRoute, serializeAppRoutes, type ResolvedRoute } from "@pracht/core";
import { defineCommand } from "citty";

import { withAppServer } from "../app-server.js";
import { formatBytes, type RouteBundle } from "../bundle-report.js";
import { handleCliError, terminalText } from "../utils.js";

export default defineCommand({
  meta: { name: "explain", description: "Explain how a page loads and navigates" },
  args: {
    path: {
      type: "positional",
      description: "App-relative page path, e.g. /posts/42",
      required: true,
    },
    json: { type: "boolean", description: "Output as JSON" },
  },
  async run({ args }) {
    try {
      const report = await explainRoute(process.cwd(), args.path);
      if (args.json) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }
      const { route, lifecycle, gzipBytes } = report;
      console.log(
        terminalText(
          [
            `${route.path} (${route.id}) · ${report.adapter}`,
            `Source        ${route.file}`,
            `Rendering     ${route.render} · hydration ${route.hydration}`,
            `Shell         ${route.shell ?? "none"}`,
            `Middleware    ${route.middleware.join(" → ") || "none"}`,
            `Route loader  ${report.loader}`,
            `Shell loader  ${report.shellLoader}`,
            "",
            `First visit   ${lifecycle.document}`,
            `Browser       ${lifecycle.browser}`,
            `Navigation    ${lifecycle.navigation}`,
            `Revalidation  ${lifecycle.revalidation}`,
            `Client JS     ${gzipBytes === null ? "Run pracht build --analyze for sizes." : formatBytes(gzipBytes) + " gzip (last analysis" + (route.hydration === "islands" ? ", upper bound" : "") + ")"}`,
          ].join("\n"),
          process.stdout,
        ),
      );
    } catch (error) {
      handleCliError(error, { json: Boolean(args.json) });
    }
  },
});

function analyzedSize(root: string, route: ResolvedRoute): number | null {
  const file = resolve(root, "dist/server/route-sizes.json");
  if (!existsSync(file)) return null;
  const rows: Pick<RouteBundle, "path" | "render" | "hydration" | "totalGzipBytes">[] = JSON.parse(
    readFileSync(file, "utf8"),
  );
  return (
    rows.find(
      (row) =>
        row.path === route.path &&
        row.render === (route.render ?? "ssr") &&
        (row.hydration ?? "full") === (route.hydration ?? "full"),
    )?.totalGzipBytes ?? null
  );
}

export async function explainRoute(root: string, path: string) {
  if (!path.startsWith("/")) throw new Error("Provide an app-relative page path starting with /.");
  const pathname = path.split(/[?#]/, 1)[0];
  return withAppServer(root, async ({ serverModule }) => {
    const match = matchAppRoute(serverModule.resolvedApp, pathname);
    if (!match)
      throw new Error(`No page matches ${pathname}. Run pracht inspect routes to list patterns.`);
    const { route } = match;
    return {
      adapter: serverModule.buildTarget,
      route: {
        ...serializeAppRoutes([route])[0],
        render: route.render ?? "ssr",
        hydration: route.hydration ?? "full",
      },
      loader: route.loaderFile ?? loaderLocation(route.file, route.hasLoader),
      shellLoader: loaderLocation(route.shellFile, route.hasShellLoader),
      lifecycle: describeLifecycle(route, serverModule.staticTarget === true),
      gzipBytes: analyzedSize(root, route),
    };
  });
}

function loaderLocation(file: string | undefined, hint: boolean | undefined) {
  if (!file || hint === false) return "none";
  return hint ? file : "unknown";
}

function describeIsgDocument(route: ResolvedRoute) {
  const dynamic = route.segments.some(({ type }) => type === "param" || type === "catchall");
  if (!dynamic) {
    return "Build renders HTML. The host refreshes cached pages under the revalidation policy.";
  }
  if (route.hasStaticPaths === false) {
    return "No getStaticPaths() export. The server renders this path on every request without ISG caching.";
  }
  return "Only paths returned by getStaticPaths() are built and revalidated. The server renders other paths on every request.";
}

export function describeLifecycle(route: ResolvedRoute, staticTarget: boolean) {
  const mode = route.render ?? "ssr";
  const hydration = route.hydration ?? "full";
  const document = {
    ssr: "Server renders HTML on request.",
    ssg: "Build renders HTML for prerendered paths.",
    isg: describeIsgDocument(route),
    spa: "The document supplies a shell. The browser renders the page.",
  }[mode];
  const browser = {
    full:
      mode === "spa"
        ? "Fetch initial state if needed, then render."
        : "Hydrate the page with embedded state.",
    islands: "Hydrate individual islands only.",
    none: "No page hydration.",
  }[hydration];

  if (staticTarget || hydration !== "full") {
    return {
      document,
      browser,
      navigation:
        hydration === "full"
          ? "Use generated route state when needed. No runtime server."
          : "Load a document by default. Islands navigation can swap HTML when enabled.",
      revalidation: staticTarget
        ? "Rebuild and publish the site to update the data."
        : "Reload the document for fresh HTML.",
    };
  }

  const needsState =
    route.hasLoader !== false ||
    route.loaderFile ||
    route.hasHead !== false ||
    route.middleware.length;
  const reuse = route.hasShellLoader
    ? " The first navigation after an SSG or ISG document loads fresh shell data even within the same shell. Later navigations in that shell reuse the visitor’s data."
    : "";
  const navigation = needsState
    ? "Fetch JSON from the server unless already cached."
    : route.hasShellLoader
      ? "Fetch JSON when entering the shell."
      : "Load page code without a route-state request.";
  return {
    document,
    browser,
    navigation: navigation + reuse,
    revalidation:
      needsState || route.hasShellLoader
        ? "Request fresh state, including any shell loader data."
        : "No loader data to refresh.",
  };
}
