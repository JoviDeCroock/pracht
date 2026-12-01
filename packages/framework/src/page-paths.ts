/**
 * Concrete page-path enumeration shared by `llms.txt` and `sitemap.xml`:
 * static routes plus the prerendered instances of SSG/ISG dynamic routes.
 */

import { buildPathFromSegments } from "./app.ts";
import { resolveRegistryModule } from "./runtime-manifest.ts";
import { hasMarkdownRepresentation } from "./runtime-negotiation.ts";
import type { ModuleRegistry, ResolvedRoute, RouteModule, RouteParams } from "./types.ts";

export interface PageEntry {
  path: string;
  /** True when the route declares a Markdown representation. */
  markdown: boolean;
}

/** One dynamic route whose instances were capped, for the truncation note. */
export interface PageTruncation {
  routePath: string;
  listed: number;
  omitted: number;
}

/**
 * Path segments pracht reserves for its own endpoints. `/api/_pracht/image` is
 * the image-optimization handler the `@pracht/image` loaders post to, and
 * `/__pracht/*` covers the revalidation webhook and devtools. They are
 * framework plumbing, not part of the app's agent surface, so listing them
 * invites agents to call endpoints that are not theirs to call. Users cannot
 * be expected to exclude them by hand in every app.
 */
const RESERVED_PATH_SEGMENTS = new Set(["_pracht", "__pracht"]);

export function isReservedPath(path: string): boolean {
  return path.split("/").some((segment) => RESERVED_PATH_SEGMENTS.has(segment));
}

function isDynamicRoute(route: ResolvedRoute): boolean {
  return route.segments.some((segment) => segment.type === "param" || segment.type === "catchall");
}

/** Locale-independent path ordering so output is byte-stable across machines. */
export function comparePaths(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

async function loadRouteModule(
  registry: ModuleRegistry | undefined,
  file: string,
): Promise<RouteModule | undefined> {
  try {
    return await resolveRegistryModule<RouteModule>(registry?.routeModules, file);
  } catch {
    return undefined;
  }
}

export async function collectPageEntries(
  routes: readonly ResolvedRoute[],
  registry: ModuleRegistry | undefined,
  options: { isExcluded: (path: string) => boolean; maxPagesPerRoute: number },
): Promise<{ pages: PageEntry[]; truncated: PageTruncation[] }> {
  const entries = new Map<string, PageEntry>();
  const truncated: PageTruncation[] = [];

  for (const route of routes) {
    const routeModule = await loadRouteModule(registry, route.file);
    const markdown = hasMarkdownRepresentation(route, routeModule);

    if (!isDynamicRoute(route)) {
      if (!options.isExcluded(route.path) && !entries.has(route.path)) {
        entries.set(route.path, { markdown, path: route.path });
      }
      continue;
    }

    // Dynamic routes only have concrete URLs when they are SSG/ISG with a
    // getStaticPaths() export — list each prerendered instance. Other dynamic
    // routes (SSR/SPA params) have no enumerable URLs and are skipped.
    if (route.render !== "ssg" && route.render !== "isg") continue;
    if (typeof routeModule?.getStaticPaths !== "function") continue;

    let paramSets: RouteParams[];
    try {
      paramSets = await routeModule.getStaticPaths();
    } catch {
      continue;
    }

    // Excluded instances are dropped before the cap is applied: a cap that
    // counted URLs the file was never going to list would silently shrink the
    // listing for anyone using `exclude`. `seen` is a Set rather than a scan of
    // `paths`: an includes() here is O(n^2) in the instance count, which is the
    // one thing a route with 50,000 instances cannot afford.
    const seen = new Set<string>();
    const paths: string[] = [];
    for (const params of paramSets) {
      const path = buildPathFromSegments(route.segments, params);
      if (options.isExcluded(path) || entries.has(path) || seen.has(path)) continue;
      seen.add(path);
      paths.push(path);
    }

    // Truncated in getStaticPaths() order, not sorted order. Sorting first
    // sounds more deterministic but is not — both are deterministic — and it
    // picks the wrong pages: `post-1 … post-5000` sorts to post-1, post-10,
    // post-100, post-1000, post-1001 …, so 43 of the 50 survivors are a
    // consecutive run from the middle of the archive. getStaticPaths() order is
    // the author's, usually newest-first, and prerendering already depends on
    // it. Display order stays lexicographic: `entries` is sorted on the way
    // out, so the file is still byte-stable.
    const limit = options.maxPagesPerRoute > 0 ? options.maxPagesPerRoute : paths.length;
    if (paths.length > limit) {
      truncated.push({ listed: limit, omitted: paths.length - limit, routePath: route.path });
    }
    for (const path of paths.slice(0, limit)) {
      entries.set(path, { markdown, path });
    }
  }

  return {
    pages: [...entries.values()].sort((left, right) => comparePaths(left.path, right.path)),
    truncated,
  };
}
