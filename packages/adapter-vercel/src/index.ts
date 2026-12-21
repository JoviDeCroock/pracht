import type { PrachtAdapter } from "@pracht/core/adapter";
import type { VercelImagesOption } from "./images.ts";
import {
  captureISGSnapshot,
  createISGRegenerationRequest,
  createBaseRedirectResponse,
  handlePrachtRequest,
  type HandlePrachtRequestOptions,
  isISGSnapshotRejection,
  isgPathKey,
  jsonResponse,
  classifyRevalidationSkip,
  matchAppRoute,
  normalizeResponseHeaders,
  preventHeuristicCaching,
  type ModuleRegistry,
  PRACHT_REVALIDATE_ENDPOINT,
  PRACHT_REVALIDATE_TOKEN_ENV,
  type ResolvedApiRoute,
  readRevalidationRequest,
  RevalidationReport,
  resolveRevalidationToken,
  serveISGSnapshot,
  stripBase,
  stripISGSecretHeaders,
  type PrachtApp,
  withBase,
} from "@pracht/core/server";

export interface VercelExecutionContext {
  waitUntil?(promise: Promise<unknown>): void;
  [key: string]: unknown;
}

export interface VercelContextArgs<
  TVercelContext extends VercelExecutionContext = VercelExecutionContext,
> {
  request: Request;
  context: TVercelContext;
}

export interface VercelAdapterOptions<
  TVercelContext extends VercelExecutionContext = VercelExecutionContext,
  TContext = TVercelContext,
> {
  app: PrachtApp;
  registry?: ModuleRegistry;
  apiRoutes?: ResolvedApiRoute[];
  clientEntryUrl?: string;
  islandsEntryUrl?: string;
  islandsBootstrapRequired?: boolean;
  cssManifest?: Record<string, string[]>;
  cssContentManifest?: Record<string, string>;
  jsManifest?: Record<string, string[]>;
  createContext?: (args: VercelContextArgs<TVercelContext>) => TContext | Promise<TContext>;
}

export interface VercelServerEntryModuleOptions {
  functionName?: string;
  regions?: string | string[];
  /** Vite-resolvable module path exporting `createContext(args)`. */
  createContextFrom?: string;
}

/** `vercelAdapter()` options. */
export interface VercelAdapterConfig extends VercelServerEntryModuleOptions {
  /**
   * Enable Vercel Image Optimization (`/_vercel/image`) for `vercelLoader`
   * from `@pracht/image`. `true` allows the widths `<Image>` requests with
   * its default breakpoints, any quality, and non-SVG sources from the same
   * deployment. Pass an object to list custom `configureImage()` sizes, allow
   * remote sources, or tune caching and formats.
   */
  images?: VercelImagesOption;
}

/**
 * Structural subset of Node's `IncomingMessage` used by the serverless
 * launcher. Typed inline so this edge-targeted package keeps no dependency on
 * `@types/node`.
 */
export interface VercelNodeRequest {
  headers: Record<string, string | string[] | undefined>;
  method?: string;
  url?: string;
}

/** Structural subset of Node's `ServerResponse` used by the serverless launcher. */
export interface VercelNodeResponse {
  statusCode: number;
  statusMessage?: string;
  setHeader(name: string, value: string | string[]): unknown;
  /** Returns `false` when the body must wait for `drain` (backpressure). */
  write(chunk: Uint8Array): unknown;
  end(): unknown;
  /** Waits for `drain` and notices a client that left (`close`). */
  once?(event: "drain" | "close", listener: () => void): unknown;
  off?(event: "drain" | "close", listener: () => void): unknown;
  readonly destroyed?: boolean;
  readonly writableFinished?: boolean;
}

export function createVercelEdgeHandler<
  TVercelContext extends VercelExecutionContext = VercelExecutionContext,
  TContext = TVercelContext,
>(options: VercelAdapterOptions<TVercelContext, TContext>) {
  return async (request: Request, context: TVercelContext): Promise<Response> => {
    const baseRedirect = createBaseRedirectResponse(request);
    if (baseRedirect) return baseRedirect;
    if (stripBase(new URL(request.url).pathname) === PRACHT_REVALIDATE_ENDPOINT) {
      return handleVercelRevalidationEndpoint(request, options.app);
    }

    const prachtContext = options.createContext
      ? await options.createContext({ request, context })
      : (context as unknown as TContext);

    const response = await handlePrachtRequest({
      app: options.app,
      registry: options.registry,
      request,
      context: prachtContext,
      apiRoutes: options.apiRoutes,
      clientEntryUrl: options.clientEntryUrl,
      islandsEntryUrl: options.islandsEntryUrl,
      islandsBootstrapRequired: options.islandsBootstrapRequired,
      cssManifest: options.cssManifest,
      cssContentManifest: options.cssContentManifest,
      jsManifest: options.jsManifest,
      waitUntil: resolveVercelWaitUntil(context),
    } satisfies HandlePrachtRequestOptions<TContext>);

    // Vercel's CDN, like any shared cache, may apply heuristic freshness to a
    // 200 that carries no `Cache-Control` — and `Cookie` is not part of its
    // cache key. Same default the Cloudflare adapter applies.
    //
    // Except on the ISG prerender path. The generated entry wires
    // `nodeListener = createVercelNodeListener(handle)` around this very
    // handler, so an ISG regeneration re-enters here. Stamping it would write
    // `private, no-cache` into Vercel's prerender cache — killing the CDN layer
    // for every ISG page — and would make `isCacheableISGResponse` false for
    // every render, firing a "render this route as SSR instead" warning the
    // framework itself caused. Vercel's `.prerender-config.json` owns caching
    // on that path.
    if (isIsgRegenerationContext(context)) return response;
    return preventHeuristicCaching(request, response);
  };
}

/**
 * Where Vercel publishes the current invocation's request context — the same
 * slot `waitUntil()` from `@vercel/functions` reads, so the adapter reaches it
 * without a runtime dependency on that package. Present on both Node and Edge
 * functions.
 */
const VERCEL_REQUEST_CONTEXT = Symbol.for("@vercel/request-context");

interface VercelRequestContextSlot {
  get?(): { waitUntil?(promise: Promise<unknown>): void } | undefined;
}

/** The invocation's own `waitUntil` from Vercel's global request context, when present. */
function vercelRequestContextWaitUntil(): ((promise: Promise<unknown>) => void) | undefined {
  const slot = (globalThis as Record<symbol, VercelRequestContextSlot | undefined>)[
    VERCEL_REQUEST_CONTEXT
  ];
  const requestContext = slot?.get?.();
  if (typeof requestContext?.waitUntil !== "function") return undefined;
  return (promise) => requestContext.waitUntil!(promise);
}

/**
 * The platform `waitUntil` behind the portable one application code receives:
 * the `waitUntil` on the context Vercel passes an Edge function (or the one
 * {@link createVercelNodeListener} mints), falling back to the global request
 * context. Called through its owner so the platform method keeps its receiver.
 */
function resolveVercelWaitUntil(
  context: VercelExecutionContext | undefined,
): ((promise: Promise<unknown>) => void) | undefined {
  if (typeof context?.waitUntil === "function") {
    return (promise) => context.waitUntil!(promise);
  }
  return vercelRequestContextWaitUntil();
}

/**
 * Contexts minted by {@link createVercelNodeListener}, i.e. ISG prerender
 * invocations. A `WeakSet` rather than a flag on the context object because the
 * context is handed to application `createContext` factories, and this is
 * adapter-internal bookkeeping they should not see or be able to forge.
 */
const isgRegenerationContexts = new WeakSet<object>();

function isIsgRegenerationContext(context: unknown): boolean {
  return typeof context === "object" && context !== null && isgRegenerationContexts.has(context);
}

/**
 * Wrap a `fetch`-style handler as the Node request listener the ISG prerender
 * functions run on.
 *
 * Vercel only supports ISR (`.prerender-config.json`) on Serverless Functions,
 * so ISG routes are deployed as Node functions even though the main handler
 * stays on the edge. Both share the same server bundle: it is built against Web
 * APIs only, which Node provides natively.
 *
 * Every invocation here renders into Vercel's prerender cache, which is keyed
 * on the path alone (`allowQuery: []`) and replayed to every later visitor. The
 * listener therefore renders on a sanitized ISG request rather than the
 * visitor's own — the triggering visitor's `Cookie`/`Authorization` headers,
 * query string, and body never reach loaders, so a cache miss cannot
 * materialize a personalized page into shared cache. This mirrors the Node and
 * Cloudflare adapters' regeneration path.
 *
 * Only web globals are used here — pulling in `node:http`/`node:stream` would
 * break the webworker-targeted bundle the edge function is built from.
 */
export function createVercelNodeListener(
  handler: (request: Request, context: VercelExecutionContext) => Promise<Response>,
): (req: VercelNodeRequest, res: VercelNodeResponse) => Promise<void> {
  return async (req, res) => {
    const waitUntilTasks: Promise<unknown>[] = [];
    // A Node function may be frozen once its response ends. Hand the work to
    // the invocation's own request context too, when Vercel provides one, so
    // the platform keeps the function alive for it; the drain below covers
    // runtimes without one.
    const platformWaitUntil = vercelRequestContextWaitUntil();
    const context: VercelExecutionContext = {
      waitUntil(promise) {
        const task = Promise.resolve(promise);
        // Attach a rejection handler immediately so a task that rejects while
        // the response is streaming is not reported as unhandled. The drain
        // below still observes the original promise's final state.
        void task.catch(() => {});
        waitUntilTasks.push(task);
        platformWaitUntil?.(task);
      },
    };
    // Marks this invocation as an ISG regeneration so the edge handler skips
    // its default `Cache-Control` — see `isIsgRegenerationContext`.
    isgRegenerationContexts.add(context);

    try {
      const request = createNodeISGRequest(req);
      const response = await handler(request, context);
      await writeNodeResponse(res, await prepareVercelISGResponse(request, response));
    } finally {
      await drainWaitUntilTasks(waitUntilTasks);
    }
  };
}

async function drainWaitUntilTasks(tasks: Promise<unknown>[]): Promise<void> {
  let drained = 0;
  while (drained < tasks.length) {
    const batch = tasks.slice(drained);
    drained = tasks.length;
    await Promise.allSettled(batch);
  }
}

/**
 * Derive the ISG regeneration request from the raw Node request. Only the
 * forwarded origin and the path survive: everything else is request-specific
 * state that must not influence output destined for a shared cache.
 */
function createNodeISGRequest(req: VercelNodeRequest): Request {
  // Vercel terminates TLS in front of the function and always sets the
  // forwarded headers itself, so there is no untrusted hop to distrust here.
  const protocol = readNodeHeader(req, "x-forwarded-proto") ?? "https";
  const host =
    readNodeHeader(req, "x-forwarded-host") ?? readNodeHeader(req, "host") ?? "localhost";
  const url = new URL(req.url ?? "/", `${protocol}://${host}`);

  return createISGRegenerationRequest(url.pathname, url);
}

function readNodeHeader(req: VercelNodeRequest, name: string): string | undefined {
  // Node lowercases incoming header names, but the type allows any casing.
  const value = req.headers[name] ?? req.headers[name.toUpperCase()];
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Marks the 503 the ISG function answers for a render it refuses to store, so
 * the revalidation webhook can report why instead of a bare status.
 */
const VERCEL_ISG_REFUSED_HEADER = "x-pracht-isg-refused";

/**
 * Vercel stores what a prerender function returns in the ISR cache and
 * replays it to every later visitor, so a cacheable page is answered as the
 * snapshot every adapter stores.
 *
 * A render that marks itself request-specific (`Set-Cookie`, `Cache-Control:
 * private` or `no-store`, `Vary` on cookies or credentials) must not be
 * stored, and no prerender setting lets a response opt out. It is answered as
 * a `503` with `no-store` instead: Vercel keeps the previous page (or the
 * build's) for that path and retries the render about 30 seconds later, which
 * is what the Node and Cloudflare adapters do when they decline a snapshot.
 */
async function prepareVercelISGResponse(request: Request, response: Response): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  // The snapshot decides the headers; the body keeps streaming to Vercel, which
  // stores it, with backpressure and cancellation intact.
  const snapshot = await captureISGSnapshot(
    new Response(null, { status: response.status, headers: response.headers }),
    { pathname },
  );
  if (!isISGSnapshotRejection(snapshot)) {
    return new Response(response.body, {
      headers: serveISGSnapshot(snapshot).headers,
      status: 200,
    });
  }

  if (snapshot.reason === "uncacheable") {
    await response.body?.cancel().catch(() => undefined);
    console.warn(
      `The ISG render for "${pathname}" was not stored: ${snapshot.detail}. Vercel keeps ` +
        "serving the previous page and retries in about 30 seconds. Render this route as SSR " +
        "if its output is request-specific.",
    );
    return new Response("Service Unavailable", {
      status: 503,
      headers: {
        "cache-control": "no-store",
        "content-type": "text/plain; charset=utf-8",
        [VERCEL_ISG_REFUSED_HEADER]: "uncacheable",
      },
    });
  }
  return new Response(response.body, {
    headers: stripISGSecretHeaders(response.headers, pathname),
    status: response.status,
    statusText: response.statusText,
  });
}

/**
 * Write a Web `Response` to the Node function's response. This package is
 * built into the edge bundle too, so it cannot use `@pracht/adapter-node/bridge`
 * (that pulls in `node:stream`); it keeps the same contract with web globals:
 * every `Set-Cookie` apart, a write that waits for `drain`, and a body that is
 * cancelled when the client leaves.
 */
async function writeNodeResponse(res: VercelNodeResponse, response: Response): Promise<void> {
  response = normalizeResponseHeaders(response);
  res.statusCode = response.status;
  if (response.statusText) res.statusMessage = response.statusText;

  const setCookie =
    (response.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.call(
      response.headers,
    ) ?? [];
  response.headers.forEach((value, key) => {
    if (key.toLowerCase() === "set-cookie" && setCookie.length > 0) return;
    res.setHeader(key, value);
  });
  if (setCookie.length > 0) res.setHeader("set-cookie", setCookie);

  if (!response.body) {
    res.end();
    return;
  }

  const reader = response.body.getReader();
  let clientGone = res.destroyed === true;
  const onClose = (): void => {
    if (res.writableFinished) return;
    clientGone = true;
    void reader.cancel().catch(() => {});
  };
  res.once?.("close", onClose);
  try {
    while (!clientGone) {
      const { done, value } = await reader.read();
      if (done || clientGone) break;
      if (value && res.write(value) === false) await waitForDrain(res);
    }
  } finally {
    res.off?.("close", onClose);
    if (clientGone) void reader.cancel().catch(() => {});
    reader.releaseLock();
    if (!clientGone) res.end();
  }
}

function waitForDrain(res: VercelNodeResponse): Promise<void> {
  if (!res.once || res.destroyed) return Promise.resolve();
  return new Promise((resolveDrain) => {
    const settle = (): void => {
      res.off?.("drain", settle);
      res.off?.("close", settle);
      resolveDrain();
    };
    res.once!("drain", settle);
    res.once!("close", settle);
  });
}

export function createVercelServerEntryModule(
  options: VercelServerEntryModuleOptions = {},
): string {
  const functionName = options.functionName ?? "render";
  const regions = options.regions;
  const contextImport = options.createContextFrom
    ? `import { createContext as createPrachtContext } from ${JSON.stringify(options.createContextFrom)};`
    : "const createPrachtContext = undefined;";

  return [
    contextImport,
    `export const vercelFunctionName = ${JSON.stringify(functionName)};`,
    `export const vercelRegions = ${JSON.stringify(regions ?? null)};`,
    "",
    "export default async function handle(request, context) {",
    "  const handler = createVercelEdgeHandler({",
    "    app: resolvedApp,",
    "    registry,",
    "    apiRoutes,",
    "    clientEntryUrl: clientEntryUrl ?? undefined,",
    "    islandsEntryUrl: islandsEntryUrl ?? undefined,",
    "    islandsBootstrapRequired,",
    "    cssManifest,",
    "    cssContentManifest,",
    "    jsManifest,",
    "    createContext: createPrachtContext,",
    "  });",
    "  return handler(request, context);",
    "}",
    "",
    "// Entry point of the Node serverless functions emitted for ISG routes;",
    "// Vercel rejects `.prerender-config.json` next to an edge function.",
    "export const nodeListener = createVercelNodeListener(handle);",
    "",
  ].join("\n");
}

/**
 * `x-vercel-cache` values that prove the prerender cache was actually
 * refreshed. A `HIT`/`STALE` on a bypass request means Vercel ignored the
 * `x-prerender-revalidate` header — the runtime token does not match the
 * `bypassToken` baked into the build's `*.prerender-config.json`.
 */
const VERCEL_CACHE_REFRESH_STATUSES = new Set(["MISS", "REVALIDATED", "BYPASS"]);

async function handleVercelRevalidationEndpoint(
  request: Request,
  app: PrachtApp,
): Promise<Response> {
  const token = getRuntimeRevalidationToken();
  const parsed = await readRevalidationRequest(request, token);
  if (!parsed.ok) return parsed.response;

  const report = new RevalidationReport("global");

  for (const pathname of parsed.paths) {
    // Reported as asked, fetched as the page: `/posts/caf%c3%a9` and
    // `/posts/café` are `/posts/caf%C3%A9`, the path the prerender route names.
    const key = isgPathKey(pathname);
    const match = matchAppRoute(app, key);
    // Vercel matches route patterns rather than a prerender manifest, so a
    // matched ISG route always has somewhere to write.
    const skip = classifyRevalidationSkip(match?.route, match !== null);
    if (skip) {
      report.skipped(pathname, skip);
      continue;
    }

    // A failed regeneration keeps Vercel's cached prerender output and is
    // reported in `failed` instead of aborting the whole batch with a 500.
    try {
      const revalidateUrl = new URL(withBase(key), request.url);
      const response = await fetch(revalidateUrl, {
        headers: {
          accept: "text/html",
          "x-prerender-revalidate": token!,
        },
        method: "GET",
      });

      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        report.failed(
          pathname,
          response.headers.get(VERCEL_ISG_REFUSED_HEADER) === "uncacheable"
            ? "uncacheable_render"
            : `upstream_status_${response.status}`,
        );
        continue;
      }

      // A 200 alone does not prove the cache was refreshed: when the runtime
      // token differs from the build-time bypassToken, Vercel serves the
      // cached prerender output (x-vercel-cache: HIT/STALE) and the page was
      // never regenerated. Treat an absent header conservatively as success
      // (non-Vercel/test environments don't set it).
      const cacheStatus = response.headers.get("x-vercel-cache");
      if (cacheStatus === null || VERCEL_CACHE_REFRESH_STATUSES.has(cacheStatus.toUpperCase())) {
        report.revalidated(pathname);
      } else {
        console.error(
          `ISG webhook revalidation failed for ${pathname}: x-vercel-cache was "${cacheStatus}" — ` +
            "the revalidation token did not match the build-time bypass token; " +
            `rebuild with ${PRACHT_REVALIDATE_TOKEN_ENV} set.`,
        );
        report.failed(pathname, "prerender_cache_not_bypassed");
      }
    } catch (err) {
      console.error(`ISG webhook revalidation failed for ${pathname}:`, err);
      report.failed(pathname, "regeneration_error");
    }
  }

  return jsonResponse(report.toJSON());
}

function getRuntimeRevalidationToken(): string | undefined {
  // Must stay a call into @pracht/core: an inline `globalThis.process.env`
  // read here is collapsed to `{}` by the app build's `process.env` define,
  // which silently made this endpoint answer 401 for every request.
  return resolveRevalidationToken();
}

/**
 * The Build Output API writer, next to this module in `dist/`. The edge
 * server bundle imports this module too, and the writer needs `node:fs`, so
 * it is loaded through {@link importBuildModule}, an import no bundler
 * follows, rather than a literal `import()` the app's build would pull in.
 */
const VERCEL_BUILD_OUTPUT_MODULE = "./build-output.mjs";

function importBuildModule(specifier: string): Promise<unknown> {
  // Resolved against this file's URL, which Vite keeps pointing at the
  // original file when it bundles vite.config's imports.
  return import(/* @vite-ignore */ new URL(specifier, import.meta.url).href);
}

/**
 * Create a pracht adapter for Vercel Edge Functions.
 *
 * ```ts
 * import { vercelAdapter } from "@pracht/adapter-vercel";
 * pracht({ adapter: vercelAdapter() })
 * ```
 */
export function vercelAdapter(options: VercelAdapterConfig = {}): PrachtAdapter {
  return {
    id: "vercel",
    edge: true,
    serverImports:
      'import { resolveApp, resolveApiRoutes } from "@pracht/core/server";\nimport { createVercelEdgeHandler, createVercelNodeListener } from "@pracht/adapter-vercel";',
    createServerEntryModule() {
      return createVercelServerEntryModule(options);
    },
    dev: {
      createContextFrom: options.createContextFrom,
      // `pracht dev` has no Vercel runtime; `waitUntil` is the one field of
      // its execution context the dev server can honour.
      createContextArgs: ({ request, waitUntil }) => ({ request, context: { waitUntil } }),
    },
    async finalizeBuild(context) {
      const { finalizeVercelBuild } = (await importBuildModule(
        VERCEL_BUILD_OUTPUT_MODULE,
      )) as typeof import("./build-output.ts");
      finalizeVercelBuild(context, {
        functionName: options.functionName ?? "render",
        images: options.images,
        regions: options.regions,
      });
    },
  };
}

export type {
  VercelImageLocalPattern,
  VercelImageRemotePattern,
  VercelImagesOption,
  VercelImagesOptions,
} from "./images.ts";

// The contract the factory returns, re-exported so a value of it can be named
// from this package alone.
export type { PrachtAdapter } from "@pracht/core/adapter";
