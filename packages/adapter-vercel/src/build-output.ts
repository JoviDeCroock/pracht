import { randomBytes } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";

import {
  mcpResourceMetadataPath,
  OAUTH_PROTECTED_RESOURCE_WELL_KNOWN,
  resolveMcpEndpoint,
  type PrachtAgentsConfig,
} from "@pracht/core";
import {
  decodeStaticPath,
  DOCUMENT_ONLY_SECURITY_HEADERS,
  getTimeRevalidateSeconds,
  IMMUTABLE_SUBRESOURCE_EXTENSIONS,
  isImmutableSubresource,
  type ISGManifestEntry,
} from "@pracht/core/server";
import type { PrachtAdapterBuildContext } from "@pracht/core/adapter";

const ROUTE_STATE_REQUEST_HEADER = "x-pracht-route-state-request";

/**
 * Vercel only accepts `.prerender-config.json` (ISR) next to a Serverless
 * Function — pairing one with an Edge Function fails the deployment with
 * `Unexpected function type "EdgeFunction"`. ISG routes therefore run on Node
 * while the main handler stays on the edge; both load the same Web-API-only
 * server bundle.
 */
const VERCEL_NODE_RUNTIME = "nodejs22.x";
/**
 * Named so it cannot collide with a chunk emitted into `dist/server`. It is
 * CommonJS (like Next.js' `___next_launcher.cjs`) so Vercel's Node launcher can
 * require it without relying on ES module interop; the ESM server bundle is
 * pulled in through a dynamic import.
 */
const VERCEL_NODE_ENTRY_FILE = "_pracht-node-entry.cjs";
const VERCEL_NODE_ENTRY_SOURCE = `let listener;

module.exports = async (req, res) => {
  listener ??= (await import("./server.js")).nodeListener;
  return listener(req, res);
};
`;

type VercelRegions = string | string[];

/**
 * Every width `<Image>` from `@pracht/image` requests with its default
 * breakpoints: the union of `DEFAULT_IMAGE_SIZES` and `DEFAULT_DEVICE_SIZES`.
 * Copied rather than imported so the adapter does not depend on
 * `@pracht/image`; `test/images.test.ts` fails if the two drift.
 */
export const VERCEL_DEFAULT_IMAGE_SIZES: readonly number[] = [
  16, 32, 48, 64, 96, 128, 256, 384, 640, 750, 828, 1080, 1200, 1920, 2048, 3840,
];

/** A remote source allowed by `images.remotePatterns`; fields are anchored regex strings. */
export interface VercelImageRemotePattern {
  protocol?: "http" | "https";
  hostname: string;
  port?: string;
  pathname?: string;
  search?: string;
}

/** A local source allowed by `images.localPatterns`; fields are anchored regex strings. */
export interface VercelImageLocalPattern {
  pathname?: string;
  search?: string;
}

/**
 * The Build Output API `images` configuration that enables `/_vercel/image`,
 * the endpoint `vercelLoader` from `@pracht/image` targets.
 */
export interface VercelImagesOptions {
  /**
   * Widths Vercel may resize to. Defaults to every width `<Image>` requests
   * with its default breakpoints; list the union of your `deviceSizes` and
   * `imageSizes` if `configureImage()` changes them.
   */
  sizes?: readonly number[];
  /** External hostnames allowed as sources. Defaults to none. */
  domains?: readonly string[];
  remotePatterns?: readonly VercelImageRemotePattern[];
  /** Local sources allowed. Leave unset to allow every same-deployment path. */
  localPatterns?: readonly VercelImageLocalPattern[];
  /** Allowed `q` values (1-100). Leave unset to allow every quality. */
  qualities?: readonly number[];
  /** Seconds Vercel caches an optimized image. */
  minimumCacheTTL?: number;
  formats?: readonly ("image/avif" | "image/webp")[];
  dangerouslyAllowSVG?: boolean;
  contentSecurityPolicy?: string;
  contentDispositionType?: string;
}

/** `vercelAdapter({ images })`: `true` writes the defaults. */
export type VercelImagesOption = boolean | VercelImagesOptions;

function assertIntegerList(
  name: string,
  values: readonly number[],
  min: number,
  max: number,
): number[] {
  const invalid = values.find((value) => !Number.isInteger(value) || value < min || value > max);
  if (values.length === 0 || invalid !== undefined) {
    throw new Error(
      `vercelAdapter({ images: { ${name} } }) must be a non-empty list of integers from ${min} to ${max}` +
        (invalid !== undefined ? `; got ${JSON.stringify(invalid)}.` : "."),
    );
  }
  return [...new Set(values)].sort((a, b) => a - b);
}

const VERCEL_IMAGE_ENDPOINT = "/_vercel/image";

/** Whether a built server bundle contains a `/_vercel/image` URL, i.e. uses `vercelLoader`. */
export function bundleUsesVercelImages(serverDir: string): boolean {
  if (!existsSync(serverDir)) return false;
  return readdirSync(serverDir, { recursive: true, withFileTypes: true }).some(
    (entry) =>
      entry.isFile() &&
      /\.m?js$/.test(entry.name) &&
      readFileSync(join(entry.parentPath, entry.name), "utf-8").includes(VERCEL_IMAGE_ENDPOINT),
  );
}

/** The `images` entry of `config.json`, or `undefined` when images are not enabled. */
export function resolveVercelImagesConfig(
  images: VercelImagesOption | undefined,
): Record<string, unknown> | undefined {
  if (!images) return undefined;
  const {
    sizes = VERCEL_DEFAULT_IMAGE_SIZES,
    domains = [],
    qualities,
    ...rest
  } = images === true ? {} : images;
  return {
    ...rest,
    domains: [...domains],
    sizes: assertIntegerList("sizes", sizes, 1, Number.MAX_SAFE_INTEGER),
    ...(qualities ? { qualities: assertIntegerList("qualities", qualities, 1, 100) } : {}),
  };
}

export interface VercelBuildOutputOptions {
  /** Vite deploy base. Root-absolute bases become the public output prefix. */
  base?: string;
  /** Written to `config.json` as `framework.version`. */
  frameworkVersion: string;
  functionName?: string;
  headersManifest?: Record<string, Record<string, string>>;
  /** Written to `config.json` as `images`, enabling `/_vercel/image`. */
  images?: VercelImagesOption;
  isgManifest: Record<string, ISGManifestEntry>;
  /**
   * Markdown companions the build wrote, relative to dist/client
   * (`about.md`). Each gets an explicit `text/markdown; charset=utf-8` type.
   */
  markdownFiles?: string[];
  /** Prerendered routes whose module exports `markdown`. */
  markdownRoutes?: string[];
  revalidateToken?: string;
  regions?: VercelRegions;
  root: string;
  /** Exact runtime-owned paths that must win over Vercel's filesystem layer. */
  runtimeRoutes?: string[];
  staticAssetRoutes?: string[];
  staticRoutes: string[];
  /**
   * `pracht({ trailingSlash })`. Under `"never"` or `"always"` the other
   * spelling of every prerendered page is sent to the function, which answers
   * it with a 308 to the canonical URL.
   */
  trailingSlash?: TrailingSlashPolicy;
  /** Prerendered page paths (SSG and ISG) the trailing-slash policy covers. */
  pageRoutes?: string[];
}

type TrailingSlashPolicy = "ignore" | "never" | "always";

/** Runtime-owned agent paths that must win over Vercel's method-agnostic static rewrites. */
export function resolveVercelRuntimeRoutes(agents: PrachtAgentsConfig | undefined): string[] {
  const endpoint = resolveMcpEndpoint(agents);
  if (endpoint === null) return [];

  const auth = agents?.mcp?.auth;
  return [
    endpoint,
    ...(auth ? [OAUTH_PROTECTED_RESOURCE_WELL_KNOWN, mcpResourceMetadataPath(auth)] : []),
  ];
}

/**
 * `vercelAdapter().finalizeBuild`: turns the finished `dist/` into Vercel's
 * Build Output API layout under `.vercel/output`.
 */
export function finalizeVercelBuild(
  context: PrachtAdapterBuildContext,
  options: { functionName?: string; images?: VercelImagesOption; regions?: VercelRegions },
): void {
  const { isgManifest, serverEntry } = context;
  // ISG routes deploy as Node serverless functions that re-export
  // `nodeListener` from the bundle; catch a custom server entry that
  // doesn't provide it here instead of at request time in production.
  if (Object.keys(isgManifest).length > 0 && typeof serverEntry.nodeListener !== "function") {
    throw new Error(
      "The Vercel server entry does not export `nodeListener`, which the ISG routes' " +
        "serverless functions import. Generate the entry with `vercelAdapter()` or export " +
        "`createVercelNodeListener(handle)` from your custom entry module.",
    );
  }

  const resolvedApp = serverEntry.resolvedApp as { agents?: PrachtAgentsConfig } | undefined;
  const { outputPath, routeCount } = writeVercelBuildOutput({
    base: context.base,
    frameworkVersion: context.frameworkVersion,
    functionName: options.functionName,
    images: options.images,
    isgManifest: { ...isgManifest },
    headersManifest: { ...context.headersManifest },
    markdownFiles: context.markdownFiles.map((file) => file.outputPath),
    markdownRoutes: [...context.markdownRoutes],
    regions: options.regions,
    root: context.root,
    runtimeRoutes: resolveVercelRuntimeRoutes(resolvedApp?.agents),
    // Markdown files are exact-path static files like content artifacts;
    // listing them applies their headers-manifest entry on Vercel.
    staticAssetRoutes: [
      ...context.contentArtifacts,
      ...context.markdownFiles.map((file) => file.path),
    ],
    staticRoutes: [
      ...context.pages.filter((path) => !(path in isgManifest)),
      ...context.staticRoutes,
    ],
    trailingSlash: context.trailingSlash,
    pageRoutes: [...context.pages],
  });

  context.log(`\n  Vercel build output → ${outputPath}\n`);
  if (!options.images && bundleUsesVercelImages(join(context.root, "dist/server"))) {
    context.warn(
      `\n  Warning: the server bundle requests ${VERCEL_IMAGE_ENDPOINT} (vercelLoader), which ` +
        "Vercel answers 404 without an images config. Set vercelAdapter({ images: true }).\n",
    );
  }
  const routeBudget = describeVercelRouteBudget(routeCount);
  if (routeBudget) context.warn(`\n  Warning: ${routeBudget}\n`);
}

export function writeVercelBuildOutput({
  base = "/",
  frameworkVersion,
  functionName,
  headersManifest = {},
  images,
  isgManifest,
  markdownFiles = [],
  markdownRoutes = [],
  revalidateToken = process.env.PRACHT_REVALIDATE_TOKEN || randomBytes(32).toString("hex"),
  regions,
  root,
  runtimeRoutes = [],
  staticAssetRoutes = [],
  staticRoutes,
  trailingSlash = "ignore",
  pageRoutes = [],
}: VercelBuildOutputOptions): { outputPath: string; routeCount: number } {
  const deployBase = resolveVercelDeployBase(base);
  const imagesConfig = resolveVercelImagesConfig(images);
  const outputDir = join(root, ".vercel/output");
  const staticDir = join(outputDir, "static");
  const staticDeployDir = resolveVercelStaticDeployDir(staticDir, deployBase);
  const functionsDir = join(outputDir, "functions");
  const resolvedFunctionName = functionName || "render";
  const functionDir = join(functionsDir, `${resolvedFunctionName}.func`);

  assertNoVercelPrerenderFunctionCollisions({
    functionDir,
    functionName: resolvedFunctionName,
    functionsDir,
    isgRoutes: Object.keys(isgManifest).map((route) => withVercelDeployBase(route, deployBase)),
  });

  rmSync(outputDir, { force: true, recursive: true });
  mkdirSync(outputDir, { recursive: true });
  mkdirSync(staticDeployDir, { recursive: true });
  cpSync(join(root, "dist/client"), staticDeployDir, { recursive: true });
  cpSync(join(root, "dist/server"), functionDir, { recursive: true });
  writeFileSync(
    join(functionDir, ".vc-config.json"),
    `${JSON.stringify(createVercelFunctionConfig({ regions }), null, 2)}\n`,
    "utf-8",
  );
  writeVercelPrerenderFunctions({
    functionDir,
    functionsDir,
    headersManifest,
    isgManifest,
    regions,
    revalidateToken,
    staticDir: staticDeployDir,
    deployBase,
  });

  const config = createVercelOutputConfig({
    frameworkVersion,
    functionName,
    headersManifest,
    markdownRoutes,
    runtimeRoutes,
    staticAssetRoutes,
    staticRoutes,
    isgRoutes: Object.keys(isgManifest),
    deployBase,
    trailingSlash,
    pageRoutes,
    markdownFiles: markdownFiles.map((file) =>
      relative(staticDir, join(staticDeployDir, file)).split(sep).join("/"),
    ),
  });
  writeFileSync(
    join(outputDir, "config.json"),
    `${JSON.stringify(imagesConfig ? { ...config, images: imagesConfig } : config, null, 2)}\n`,
    "utf-8",
  );

  return { outputPath: ".vercel/output", routeCount: config.routes.length };
}

function assertNoVercelPrerenderFunctionCollisions({
  functionDir,
  functionName,
  functionsDir,
  isgRoutes,
}: {
  functionDir: string;
  functionName: string;
  functionsDir: string;
  isgRoutes: string[];
}): void {
  for (const route of isgRoutes) {
    const prerenderName = routeToPrerenderFunctionName(route);
    const routeFunctionDir = join(functionsDir, `${prerenderName}.func`);
    if (routeFunctionDir !== functionDir) continue;

    throw new Error(
      `Cannot emit Vercel ISG route ${JSON.stringify(route)} because its prerender function ${JSON.stringify(`${prerenderName}.func`)} collides with the main edge function ${JSON.stringify(`${functionName}.func`)}. Rename the route or configure vercelAdapter({ functionName: "..." }) with a non-conflicting name.`,
    );
  }
}

function writeVercelPrerenderFunctions({
  deployBase,
  functionDir,
  functionsDir,
  headersManifest,
  isgManifest,
  regions,
  revalidateToken,
  staticDir,
}: {
  deployBase: string;
  functionDir: string;
  functionsDir: string;
  headersManifest: Record<string, Record<string, string>>;
  isgManifest: Record<string, ISGManifestEntry>;
  regions?: VercelRegions;
  revalidateToken: string;
  staticDir: string;
}): void {
  // The first ISG route materializes the Node function; the rest symlink to it
  // so that N ISG paths don't each duplicate the server bundle.
  let sharedNodeFunctionDir: string | undefined;

  for (const [route, entry] of Object.entries(isgManifest)) {
    const publicRoute = withVercelDeployBase(route, deployBase);
    const prerenderName = routeToPrerenderFunctionName(publicRoute);
    const routeFunctionDir = join(functionsDir, `${prerenderName}.func`);
    if (sharedNodeFunctionDir) {
      linkVercelPrerenderFunction({ routeFunctionDir, sharedNodeFunctionDir });
    } else {
      writeVercelPrerenderFunction({ functionDir, regions, routeFunctionDir });
      sharedNodeFunctionDir = routeFunctionDir;
    }

    const configPath = join(functionsDir, `${prerenderName}.prerender-config.json`);
    const fallbackName = `${basename(prerenderName)}.prerender-fallback.html`;
    const fallbackPath = join(dirname(configPath), fallbackName);
    const staticHtmlPath = join(staticDir, routeToStaticHtmlPath(route).slice(1));
    if (existsSync(staticHtmlPath)) {
      mkdirSync(dirname(fallbackPath), { recursive: true });
      cpSync(staticHtmlPath, fallbackPath);
      rmSync(staticHtmlPath, { force: true });
    }

    writeFileSync(
      configPath,
      `${JSON.stringify(
        {
          allowQuery: [],
          bypassToken: revalidateToken,
          expiration: getTimeRevalidateSeconds(entry.revalidate) ?? false,
          fallback: existsSync(fallbackPath) ? fallbackName : undefined,
          initialHeaders: headersManifest[route],
          initialStatus: 200,
        },
        null,
        2,
      )}\n`,
      "utf-8",
    );
  }
}

/**
 * Emit the Serverless Function ISG routes render through. It gets its own copy
 * of the server bundle rather than linking to the edge function's: Node
 * resolves a symlinked module at its real path, so a linked `server.js` would
 * be typed by the edge function directory — which carries no ESM
 * `package.json` — and fail to parse as CommonJS.
 */
function writeVercelPrerenderFunction({
  functionDir,
  regions,
  routeFunctionDir,
}: {
  functionDir: string;
  regions?: VercelRegions;
  routeFunctionDir: string;
}): void {
  mkdirSync(dirname(routeFunctionDir), { recursive: true });
  cpSync(functionDir, routeFunctionDir, { recursive: true });

  // The bundle is ESM and Vite emits no `package.json` beside it, so without
  // this Node would load `server.js` as CommonJS and fail to parse it.
  writeFileSync(
    join(routeFunctionDir, "package.json"),
    `${JSON.stringify({ type: "module" }, null, 2)}\n`,
    "utf-8",
  );
  writeFileSync(join(routeFunctionDir, VERCEL_NODE_ENTRY_FILE), VERCEL_NODE_ENTRY_SOURCE, "utf-8");
  writeFileSync(
    join(routeFunctionDir, ".vc-config.json"),
    `${JSON.stringify(createVercelNodeFunctionConfig({ regions }), null, 2)}\n`,
    "utf-8",
  );
}

function linkVercelPrerenderFunction({
  routeFunctionDir,
  sharedNodeFunctionDir,
}: {
  routeFunctionDir: string;
  sharedNodeFunctionDir: string;
}): void {
  mkdirSync(dirname(routeFunctionDir), { recursive: true });
  // Vercel resolves symlinked `.func` directories; fall back to a copy where
  // symlinks aren't available (e.g. Windows without the required privileges).
  try {
    symlinkSync(
      relative(dirname(routeFunctionDir), sharedNodeFunctionDir),
      routeFunctionDir,
      "dir",
    );
  } catch {
    cpSync(sharedNodeFunctionDir, routeFunctionDir, { recursive: true });
  }
}

/** Security headers the catch-all first route sets on every response. */
const VERCEL_DEFAULT_HEADERS: Readonly<Record<string, string>> = {
  "permissions-policy":
    "accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-content-type-options": "nosniff",
  "x-frame-options": "SAMEORIGIN",
};

const IMMUTABLE_ASSET_CACHE_CONTROL = "public, max-age=31536000, immutable";

/** The defaults an immutable script, stylesheet, font or source map keeps. */
const VERCEL_SUBRESOURCE_HEADERS: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(VERCEL_DEFAULT_HEADERS).filter(
    ([name]) => !DOCUMENT_ONLY_SECURITY_HEADERS.includes(name),
  ),
);

/** The defaults only documents need, which immutable subresources go without. */
const VERCEL_DOCUMENT_HEADERS: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(VERCEL_DEFAULT_HEADERS).filter(([name]) =>
    DOCUMENT_ONLY_SECURITY_HEADERS.includes(name),
  ),
);

/**
 * Upper bound for a merged route's `src`. Vercel documents 2,048 characters
 * as the limit for a route source, so merged patterns stay under it.
 */
const VERCEL_ROUTE_SRC_MAX_LENGTH = 2000;

// `has.value` is compiled without the `i` flag, so case-insensitivity has to be
// written out. Media types are case-insensitive per RFC 9110, and the runtime's
// own negotiation lowercases before comparing — a client sending
// `Accept: TEXT/MARKDOWN` must not get a different answer on Vercel than it
// gets on Node or Cloudflare.
const ACCEPT_MARKDOWN_PATTERN = ".*[tT][eE][xX][tT]/[mM][aA][rR][kK][dD][oO][wW][nN].*";

function createVercelOutputConfig({
  deployBase,
  frameworkVersion,
  functionName,
  headersManifest,
  markdownFiles,
  markdownRoutes,
  runtimeRoutes,
  staticAssetRoutes,
  staticRoutes,
  isgRoutes,
  trailingSlash = "ignore",
  pageRoutes = [],
}: {
  trailingSlash?: TrailingSlashPolicy;
  pageRoutes?: string[];
  deployBase: string;
  frameworkVersion: string;
  functionName?: string;
  headersManifest: Record<string, Record<string, string>>;
  markdownFiles: string[];
  markdownRoutes: string[];
  runtimeRoutes: string[];
  staticAssetRoutes: string[];
  isgRoutes: string[];
  staticRoutes: string[];
}): { routes: Record<string, unknown>[] } & Record<string, unknown> {
  const target = `/${functionName || "render"}`;
  const assetsPrefix = escapeRegex(withVercelDeployBase("/assets/", deployBase));
  const subresourcePattern = `${assetsPrefix}.+\\.(?:${Object.keys(IMMUTABLE_SUBRESOURCE_EXTENSIONS).join("|")})`;
  const routes: Record<string, unknown>[] = [
    {
      continue: true,
      headers: { ...VERCEL_SUBRESOURCE_HEADERS },
      src: "^/(.*)$",
    },
    // Hashed scripts, stylesheets, fonts and source maps are only ever
    // subresources, so they go without the document-only defaults, as on Node.
    {
      continue: true,
      headers: { ...VERCEL_DOCUMENT_HEADERS },
      src: `^(?!${subresourcePattern}$)/(.*)$`,
    },
    {
      dest: target,
      has: [{ type: "header", key: ROUTE_STATE_REQUEST_HEADER, value: "1" }],
      src: "/(.*)",
    },
    {
      dest: target,
      has: [{ type: "query", key: "_data", value: "1" }],
      src: "/(.*)",
    },
  ];

  // A bare deploy base must reach the function before the root document's
  // optional-slash static/ISG rewrite claims it. The runtime answers with a
  // query-preserving 308 to the trailing-slash URL so document-relative links
  // resolve beneath the mount.
  if (deployBase !== "/") {
    routes.push({
      dest: target,
      methods: ["GET", "HEAD"],
      src: `^${escapeRegex(deployBase.slice(0, -1))}$`,
    });
  }

  const publicRuntimeRoutes =
    deployBase === "/"
      ? runtimeRoutes
      : [
          ...runtimeRoutes,
          ...runtimeRoutes.map((route) => withVercelDeployBase(route, deployBase)),
        ];
  for (const route of sortStaticRoutes(publicRuntimeRoutes)) {
    routes.push({
      dest: target,
      // Runtime metadata matching accepts one trailing slash. Keep Vercel's
      // pre-filesystem route in lockstep, including the deploy-base-prefixed
      // spelling accepted after a proxy rewrite, so a prerendered page or
      // copied `index.html` cannot claim either form first.
      src: routeToRouteExpression(route),
    });
  }

  // Pages share a handful of header sets, so pages with the same set share
  // routes instead of costing one each against Vercel's per-deployment route
  // limit. Headers the catch-all route above already sets to the same value
  // are left out, and a page left with none needs no route at all.
  const staticAssetRouteSet = new Set(staticAssetRoutes);
  const headerGroups = new Map<string, { headers: Record<string, string>; paths: string[] }>();
  for (const route of sortStaticRoutes([...staticRoutes, ...staticAssetRoutes])) {
    const routeHeaders = headersManifest[route];
    if (!routeHeaders) continue;
    const headers = withoutVercelDefaultHeaders(
      routeHeaders,
      subresourceLosesImmutability(route, routeHeaders) ? VERCEL_DOCUMENT_HEADERS : undefined,
    );
    if (Object.keys(headers).length === 0) continue;
    const key = JSON.stringify(Object.entries(headers).sort(([a], [b]) => (a < b ? -1 : 1)));
    let group = headerGroups.get(key);
    if (!group) {
      group = { headers, paths: [] };
      headerGroups.set(key, group);
    }
    const publicRoute = withVercelDeployBase(route, deployBase);
    group.paths.push(
      staticAssetRouteSet.has(route)
        ? escapeRegex(publicRoute)
        : routeToRouteAlternative(publicRoute),
    );
  }
  for (const { headers, paths } of headerGroups.values()) {
    for (const src of joinRouteAlternatives(paths)) {
      routes.push({ continue: true, headers, src });
    }
  }

  // Routes that export `markdown` answer `Accept: text/markdown` with their
  // source instead of HTML, which only the function can do — so they have to
  // reach it before the static rewrite below claims them. Node and Cloudflare
  // make the same decision inside the adapter; on Vercel the routing table is
  // the adapter, and without this entry a markdown-preferring agent silently
  // gets HTML while `llms.txt` advertises markdown support.
  //
  // The header match is intentionally coarser than the runtime's negotiation:
  // `has` takes a regex, not a q-value parser. Anything mentioning
  // `text/markdown` is handed to the function, which then runs the real
  // `prefersMarkdown()` check and still answers HTML when HTML is preferred.
  //
  // The cost, stated plainly: on these routes a client can force a function
  // invocation by sending the header, even with `q=0`. It is bounded to routes
  // that declare a Markdown representation — every other prerendered page
  // keeps its static fast path whatever the client asks for.
  //
  // ISG markdown routes go to the render function too, not to their prerender
  // function: that one re-renders on a sanitized `Accept: text/html` to keep
  // the shared cache entry correct, so it can only ever produce HTML.
  const markdownRouteSet = new Set(markdownRoutes);

  // The non-canonical spelling of a prerendered page reaches the function,
  // whose runtime answers it with a query-preserving 308. Only pages: content
  // artifacts and generated files keep answering both spellings.
  const pageRouteSet = new Set(pageRoutes);
  const nonCanonicalPaths: string[] = [];
  const markdownPaths: string[] = [];
  for (const route of [...sortStaticRoutes(staticRoutes), ...isgRoutes]) {
    const publicRoute = withVercelDeployBase(route, deployBase);
    if (trailingSlash !== "ignore" && pageRouteSet.has(route)) {
      const canonical = applyTrailingSlashPolicy(publicRoute, deployBase, trailingSlash);
      if (canonical !== null) {
        nonCanonicalPaths.push(
          escapeRegex(canonical.endsWith("/") ? canonical.slice(0, -1) : `${canonical}/`),
        );
      }
    }
    if (markdownRouteSet.has(route)) markdownPaths.push(routeToRouteAlternative(publicRoute));
  }
  // Both go to the function, so pages share these routes. Each pattern
  // matches only its own pages' URLs, so all of them can sit ahead of the
  // per-page rewrites below.
  for (const src of joinRouteAlternatives(nonCanonicalPaths)) {
    routes.push({ dest: target, src });
  }
  for (const src of joinRouteAlternatives(markdownPaths)) {
    routes.push({
      dest: target,
      has: [{ type: "header", key: "accept", value: ACCEPT_MARKDOWN_PATTERN }],
      src,
    });
  }

  for (const route of sortStaticRoutes(staticRoutes)) {
    routes.push({
      dest: withVercelDeployBase(routeToStaticHtmlPath(route), deployBase),
      src: routeToRouteExpression(withVercelDeployBase(route, deployBase)),
    });
  }

  for (const route of isgRoutes) {
    const publicRoute = withVercelDeployBase(route, deployBase);
    routes.push({
      dest: publicRoute,
      src: routeToRouteExpression(publicRoute),
    });
  }

  routes.push({ handle: "filesystem" });
  routes.push({ dest: target, src: "/(.*)" });

  // Vercel serves every static file with `max-age=0, must-revalidate`, so a
  // browser would revalidate each content-hashed chunk on every visit. The
  // `hit` phase only runs for files the filesystem served, so a missing chunk
  // is never cached for a year. A build header that sets its own
  // Cache-Control (a content artifact under /assets/, say) keeps it.
  const ownCacheControl: string[] = [];
  for (const route of sortStaticRoutes([...staticRoutes, ...staticAssetRoutes])) {
    if (!route.startsWith("/assets/")) continue;
    const routeHeaders = headersManifest[route] ?? {};
    if (Object.keys(routeHeaders).some((name) => name.toLowerCase() === "cache-control")) {
      ownCacheControl.push(escapeRegex(withVercelDeployBase(route, deployBase)));
    }
  }
  routes.push({ handle: "hit" });
  routes.push({
    continue: true,
    headers: { "cache-control": IMMUTABLE_ASSET_CACHE_CONTROL },
    src:
      ownCacheControl.length > 0
        ? `^(?!(?:${ownCacheControl.join("|")})$)${assetsPrefix}.+$`
        : `^${assetsPrefix}.+$`,
  });

  // `<path>.md` companions are plain static files reached through
  // `handle: filesystem`. Their type is stated rather than left to the
  // platform's extension table, so every adapter answers the same header.
  const overrides = Object.fromEntries(
    [...markdownFiles]
      .sort()
      .map((file) => [file, { contentType: "text/markdown; charset=utf-8" }]),
  );

  return {
    framework: {
      version: frameworkVersion,
    },
    ...(markdownFiles.length > 0 ? { overrides } : {}),
    routes,
    version: 3,
  };
}

function createVercelFunctionConfig({
  regions,
}: {
  regions?: VercelRegions;
}): Record<string, unknown> {
  const config: Record<string, unknown> = {
    entrypoint: "server.js",
    runtime: "edge",
  };

  if (regions) {
    config.regions = regions;
  }

  return config;
}

function createVercelNodeFunctionConfig({
  regions,
}: {
  regions?: VercelRegions;
}): Record<string, unknown> {
  const config: Record<string, unknown> = {
    handler: VERCEL_NODE_ENTRY_FILE,
    launcherType: "Nodejs",
    runtime: VERCEL_NODE_RUNTIME,
    shouldAddHelpers: false,
    // The handler streams its body; without this flag Vercel buffers the
    // whole response before sending it.
    supportsResponseStreaming: true,
  };

  // `all` is an Edge-only sentinel. Node functions must name concrete regions;
  // omitting the field lets the project-level Serverless default apply.
  if (regions && regions !== "all") {
    config.regions = Array.isArray(regions) ? regions : [regions];
  }

  return config;
}

function sortStaticRoutes(routes: string[]): string[] {
  return [...new Set(routes)].sort((left, right) => right.length - left.length);
}

/** Vite path bases address routes; CDN/document-relative bases do not. */
function resolveVercelDeployBase(base: string): string {
  if (!base.startsWith("/") || base.startsWith("//")) return "/";
  if (base === "/") return base;
  const normalized = base.endsWith("/") ? base : `${base}/`;
  if (
    normalized
      .slice(1, -1)
      .split("/")
      .some((segment) => segment === "")
  ) {
    throw new Error(
      `Vercel deploy base contains a repeated path separator: ${JSON.stringify(base)}.`,
    );
  }
  return normalized;
}

function withVercelDeployBase(pathname: string, base: string): string {
  if (base === "/") return pathname;
  const prefix = base.slice(0, -1);
  return pathname === "/" ? prefix : `${prefix}${pathname}`;
}

function resolveVercelStaticDeployDir(staticDir: string, base: string): string {
  if (base === "/") return staticDir;
  const segments = base
    .slice(1, -1)
    .split("/")
    .map((segment) => {
      const result = decodeStaticPath(segment);
      if (!result.ok && result.reason === "malformed") {
        throw new Error(
          `Vercel deploy base contains invalid percent-encoding: ${JSON.stringify(base)}.`,
        );
      }
      const decoded = result.ok ? result.path : "";
      if (
        !result.ok ||
        [...decoded].some((character) => {
          const codePoint = character.codePointAt(0);
          return (
            codePoint === 0 ||
            (codePoint !== undefined && (codePoint <= 0x1f || codePoint === 0x7f))
          );
        })
      ) {
        throw new Error(
          `Vercel deploy base contains an unsafe path segment: ${JSON.stringify(base)}.`,
        );
      }
      return decoded;
    });
  return join(staticDir, ...segments);
}

/**
 * The canonical spelling of a public page path, mirroring the runtime's
 * `applyTrailingSlash()`; `null` for the root, which has only one.
 */
function applyTrailingSlashPolicy(
  publicRoute: string,
  deployBase: string,
  policy: "never" | "always",
): string | null {
  const trimmed = publicRoute.replace(/\/+$/, "");
  if (trimmed === "" || `${trimmed}/` === deployBase) return null;
  if (policy === "never") return trimmed;
  return trimmed.slice(trimmed.lastIndexOf("/") + 1).includes(".") ? trimmed : `${trimmed}/`;
}

function routeToRouteExpression(route: string): string {
  if (route === "/") {
    return "^/$";
  }

  return `^${escapeRegex(route)}/?$`;
}

function routeToStaticHtmlPath(route: string): string {
  if (route === "/") {
    return "/index.html";
  }

  return `${route}/index.html`;
}

function routeToPrerenderFunctionName(route: string): string {
  return route === "/" ? "index" : route.replace(/^\/+/, "");
}

function basename(value: string): string {
  const segments = value.split("/");
  return segments[segments.length - 1] || "index";
}

/** One page's `src` alternative: the exact path, with an optional trailing slash. */
function routeToRouteAlternative(route: string): string {
  return route === "/" ? "/" : `${escapeRegex(route)}/?`;
}

/**
 * Join exact-path alternatives into as few anchored `src` patterns as fit
 * {@link VERCEL_ROUTE_SRC_MAX_LENGTH}. A single path keeps the plain `^…$`
 * spelling a per-page route would have.
 */
function joinRouteAlternatives(alternatives: readonly string[]): string[] {
  const sources: string[] = [];
  let chunk: string[] = [];
  let length = 0;
  const flush = () => {
    if (chunk.length === 0) return;
    sources.push(chunk.length === 1 ? `^${chunk[0]}$` : `^(?:${chunk.join("|")})$`);
    chunk = [];
    length = 0;
  };
  for (const alternative of alternatives) {
    if (chunk.length > 0 && length + alternative.length + 1 > VERCEL_ROUTE_SRC_MAX_LENGTH) {
      flush();
    }
    chunk.push(alternative);
    length += alternative.length + 1;
  }
  flush();
  return sources;
}

/**
 * The headers a page's own route must set: its build headers minus those the
 * catch-all routes already give it, plus `restore` — defaults the catch-all
 * withheld that this path needs back.
 */
function withoutVercelDefaultHeaders(
  headers: Record<string, string>,
  restore: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const own = new Set(Object.keys(headers).map((name) => name.toLowerCase()));
  return {
    ...Object.fromEntries(Object.entries(restore).filter(([name]) => !own.has(name))),
    ...Object.fromEntries(
      Object.entries(headers).filter(
        ([name, value]) =>
          name.toLowerCase() in restore || VERCEL_DEFAULT_HEADERS[name.toLowerCase()] !== value,
      ),
    ),
  };
}

/**
 * Whether a file the catch-all serves without the document-only defaults (a
 * script, stylesheet, font or source map under /assets/) stops being an
 * immutable subresource once its build headers apply — a Cache-Control that
 * makes it revalidate, or a different Content-Type — and so needs them back.
 */
function subresourceLosesImmutability(route: string, headers: Record<string, string>): boolean {
  if (!route.startsWith("/assets/")) return false;
  const extension = /\.([a-z0-9]+)$/i.exec(route)?.[1]?.toLowerCase();
  const mediaType = extension ? IMMUTABLE_SUBRESOURCE_EXTENSIONS[extension] : undefined;
  if (!mediaType) return false;
  const effective = new Headers({
    "cache-control": IMMUTABLE_ASSET_CACHE_CONTROL,
    "content-type": mediaType,
  });
  for (const [name, value] of Object.entries(headers)) effective.set(name, value);
  return !isImmutableSubresource(route, effective);
}

/**
 * Vercel's "Routes created per Deployment" limit on Hobby and Pro plans. A
 * deployment whose Build Output config lists more routes is rejected.
 */
export const VERCEL_ROUTE_LIMIT = 2048;

/** A build warning once the routing table nears {@link VERCEL_ROUTE_LIMIT}, else `null`. */
export function describeVercelRouteBudget(routeCount: number): string | null {
  if (routeCount < VERCEL_ROUTE_LIMIT * 0.8) return null;
  const state =
    routeCount > VERCEL_ROUTE_LIMIT
      ? `more than Vercel allows per deployment on Hobby and Pro plans (${VERCEL_ROUTE_LIMIT}), so the deploy will be rejected`
      : `close to Vercel's limit of ${VERCEL_ROUTE_LIMIT} per deployment on Hobby and Pro plans`;
  return (
    `.vercel/output/config.json lists ${routeCount} routes, ${state}. ` +
    "Each prerendered page adds one route: serve rarely visited pages with SSR instead, or ask Vercel to raise the limit."
  );
}

function escapeRegex(value: string): string {
  return value.replace(/[|\\{}()[\]^$+*?.-]/g, "\\$&");
}
