/**
 * The back half of the server request pipeline: turning one matched route into
 * a response.
 *
 * `renderPage` is the entry point and reads as the pipeline it is — middleware
 * chain around a terminal that resolves modules, runs the loader, merges head
 * and headers, and assembles a document. Each of those steps is a named
 * function taking one explicit `PageRenderJob` rather than a closure over the
 * request handler's locals, which is what makes the loader path testable apart
 * from the HTML path and the route-state path apart from both.
 *
 * @internal Not part of the published API.
 */
import { Component as PreactComponent, h } from "preact";
import { searchParamsToRecord } from "./api-validation.ts";
import { streamingHtmlResponse } from "./runtime-stream.ts";
import type { FunctionComponent } from "preact";
import { DEFER_RUNTIME_SHIM, resolveDeferredData, serializeDeferred } from "./defer.ts";
import { collectFontHeadFragments } from "./font.ts";
import { encodeRouteData } from "./route-data-codec.ts";
import {
  buildRuntimeDiagnostics,
  createSerializedRouteError,
  isPrachtHttpError,
  reportRequestError,
  type PrachtRuntimeDiagnosticPhase,
} from "./runtime-errors.ts";
import { appendVaryHeader, ownResponse, withRouteResponseHeaders } from "./runtime-headers.ts";
import { PrachtRuntimeProvider, RouteSearchContext } from "./runtime-context.ts";
import { ShellDataContext } from "./runtime-shell-data.ts";
import {
  buildHtmlDocument,
  buildHtmlDocumentParts,
  documentPreloadLinks,
  htmlResponse,
  htmlResponseHeaders,
  serializeJsonForHtml,
  withDocumentPreloadLinks,
  type HtmlDocumentOptions,
} from "./runtime-html.ts";
import { getAppSpeculationRules } from "./runtime-speculation.ts";
import {
  getIslandsClientEntryUrl,
  IslandCaptureContext,
  islandsNavigationRoutes,
  type IslandCapture,
} from "./islands-server.ts";
import { ISLANDS_NAVIGATION_DATA_ID, policyFingerprint } from "./islands-shared.ts";
import { getServerIslandsRuntime } from "./server-islands-runtime.ts";
import type { ServerIslandRenderState } from "./server-islands-server.ts";
import { createScriptCapture, ScriptCaptureContext, withCapturedScripts } from "./script.ts";
import {
  CLIENT_ENTRY_MANIFEST_KEY,
  ISLANDS_ENTRY_MANIFEST_KEY,
  SERVER_ISLANDS_ENTRY_MANIFEST_KEY,
  mergeEntryPreloadUrls,
  resolveManifestEntries,
  resolvePageCssAssets,
  withIslandCssAssets,
  resolvePageJsUrls,
  resolveDataFunctions,
  resolveRegistryModule,
} from "./runtime-manifest.ts";
import {
  mergeDocumentHeaders,
  mergeErrorHeadMetadata,
  mergeHeadMetadata,
} from "./runtime-middleware.ts";
import { buildRouteStateUrl } from "./runtime-client-fetch.ts";
import { SHELL_DATA_REQUEST_HEADER } from "./runtime-constants.ts";
import { buildStaticRouteStateUrl, IS_STATIC_TARGET } from "./runtime-static.ts";
import {
  getRenderToStringAsync,
  isFrameworkFontHeadResponse,
  jsonErrorResponse,
  markFrameworkFontHeadResponse,
  normalizePageResponse,
  renderRouteErrorResponse,
} from "./runtime-response.ts";
import { markdownResponse, prefersMarkdown } from "./runtime-negotiation.ts";
import {
  dehydrateRoot,
  resolveRequestRoot,
  wrapWithRoot,
  type RequestRoot,
} from "./runtime-root.ts";
import { isClientDisconnect, untilAborted, type PrachtRequestContext } from "./runtime-request.ts";
import {
  applyRouteSearch,
  createPageRouteArgs,
  runPageMiddlewareChain,
} from "./runtime-route-args.ts";
import { PrachtHttpError } from "./types.ts";
import type {
  BaseRouteArgs,
  HeadMetadata,
  LoaderArgs,
  ResolvedPrachtApp,
  RouteMatch,
  RouteModule,
  ShellModule,
} from "./types.ts";

// `client.richData` (see route-data-codec.ts). Declared in this module rather
// than imported: Rolldown folds the condition only within a module, so an
// imported flag would keep the codec chunk in every multi-chunk build.
declare const __PRACHT_RICH_DATA__: boolean | undefined;
const RICH_ROUTE_DATA =
  typeof __PRACHT_RICH_DATA__ !== "undefined" && __PRACHT_RICH_DATA__ === true;
// `client.islandsNavigation`: the bootstrap does the navigating, so every
// islands page needs it, islands or not.
declare const __PRACHT_ISLANDS_NAVIGATION__: boolean | undefined;
const ISLANDS_NAVIGATION =
  typeof __PRACHT_ISLANDS_NAVIGATION__ !== "undefined" && __PRACHT_ISLANDS_NAVIGATION__ === true;

// Preact 11 initializes a private component bitfield in its base constructor;
// Preact 10 instances only own `props` and `context` (the same probe as
// hydration-mismatch.ts). The server renders with the app's Preact, which is
// the one the client hydrates with.
const STREAMED_BOUNDARY_HYDRATION =
  Object.keys(new (PreactComponent as unknown as new () => object)()).length > 2;

/**
 * The policy fingerprint an islands navigation document states for headers
 * (see `ISLANDS_NAVIGATION_DATA_ID`), or undefined when the page must not take
 * part: a per-response nonce never matches the next page's policy, so such a
 * page would be fetched only to be loaded again.
 */
function navigationPolicy(headers: Headers): string | undefined {
  const csp = `${headers.get("content-security-policy")} ${headers.get("content-security-policy-report-only")}`;
  return /'nonce-/i.test(csp) ? undefined : policyFingerprint(headers);
}

/**
 * `client.islandsNavigation` data for an islands or `none` document, or
 * undefined when the page must not take part. Records the policy it states on
 * the job, for `withSentNavigationPolicy()` to check against the response
 * that actually leaves.
 */
function islandsNavigationData(
  job: PageRenderJob<unknown>,
  hydration: string,
  documentHeaders: Headers,
): string | undefined {
  const policy = navigationPolicy(htmlResponseHeaders(documentHeaders));
  if (policy === undefined) return undefined;
  const data: { p?: string; r?: string[] } = {};
  // Static output is served by a host pracht never sees, so the browser
  // measures that host's headers instead of trusting what was set here.
  if (!IS_STATIC_TARGET) data.p = job.navigationPolicy = policy;
  // Only the document a visit starts on reads the table, and that is never a
  // `none` page: it loads no JavaScript.
  if (hydration === "islands") {
    data.r = islandsNavigationRoutes(job.ctx.resolvedApp, job.ctx.options.apiRoutes);
  }
  return serializeJsonForHtml(data);
}

/**
 * Middleware runs around the render, so it can change the headers after the
 * document stated its policy — a CSP loosened after `next()`. A document must
 * describe the headers it is really sent with, or a stricter page would be
 * swapped in under its looser policy: correct the stated fingerprint to the
 * one of the headers leaving, or drop the navigation data when they now carry
 * a nonce.
 */
async function withSentNavigationPolicy(
  response: Response,
  stated: string | undefined,
): Promise<Response> {
  if (stated === undefined) return response;
  const sent = navigationPolicy(response.headers);
  if (
    sent === stated ||
    !response.body ||
    !/^text\/html\b/i.test(response.headers.get("content-type") ?? "")
  ) {
    return response;
  }
  const html = await response.text();
  const opening = `id="${ISLANDS_NAVIGATION_DATA_ID}">`;
  const claim = `${opening}{"p":"${stated}"`;
  const start = html.indexOf(claim);
  let corrected = html;
  if (start !== -1) {
    if (sent !== undefined) {
      corrected = html.replace(claim, `${opening}{"p":"${sent}"`);
    } else {
      const from = html.lastIndexOf("<script", start);
      const to = html.indexOf("</script>", start) + "</script>".length;
      corrected = html.slice(0, from) + html.slice(to);
    }
  }
  return new Response(corrected, {
    status: response.status,
    statusText: response.statusText,
    headers: headersForReserializedBody(response.headers),
  });
}

const BODY_REPRESENTATION_HEADERS = [
  "content-digest",
  "content-encoding",
  "content-length",
  "content-md5",
  "content-range",
  "digest",
  "etag",
  "last-modified",
  "repr-digest",
  "transfer-encoding",
] as const;

function headersForReserializedBody(headers: Headers): Headers {
  const nextHeaders = new Headers(headers);
  for (const name of BODY_REPRESENTATION_HEADERS) nextHeaders.delete(name);
  return nextHeaders;
}

function isJsonMediaType(contentType: string): boolean {
  const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType === "application/json" || mediaType?.endsWith("+json") === true;
}

async function attachFontHeadToRouteStateResponse<TContext>(options: {
  response: Response;
  isRouteStateRequest: boolean;
  routeArgs: BaseRouteArgs<TContext>;
  routeModule: RouteModule | undefined | Promise<RouteModule | undefined>;
  shellModule: ShellModule | undefined | Promise<ShellModule | undefined>;
}): Promise<Response> {
  const { response, isRouteStateRequest, routeArgs } = options;
  // The framework's own route-state body already carries its fonts: return
  // it before reading a byte of it.
  if (!isRouteStateRequest || isFrameworkFontHeadResponse(response)) return response;

  const contentType = response.headers.get("content-type") ?? "";
  if (!isJsonMediaType(contentType)) return response;

  let payload: unknown;
  try {
    payload = await response.clone().json();
  } catch {
    // A middleware/loader Response is authoritative even when its declared
    // JSON representation is empty, malformed, or otherwise unreadable. Font
    // enrichment is optional and must not turn that response into a 500.
    return response;
  }
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return response;

  const body = payload as Record<string, unknown>;
  if (typeof body.redirect === "string") return response;

  // This response already completed the middleware/loader contract. Font-head
  // enrichment must not replace it with a 500 if an eagerly-started route or
  // shell import fails, or if head metadata itself cannot be evaluated. Use
  // whichever modules resolved and fall back to authoritative empty fragments
  // so client navigation also clears fonts left by the previous route.
  const [routeModuleResult, shellModuleResult] = await Promise.allSettled([
    options.routeModule,
    options.shellModule,
  ]);
  const routeModule =
    routeModuleResult.status === "fulfilled" ? routeModuleResult.value : undefined;
  const shellModule =
    shellModuleResult.status === "fulfilled" ? shellModuleResult.value : undefined;
  let fontHead = collectFontHeadFragments([]);
  let title: string | undefined;
  try {
    const data = body.data;
    const head =
      response.ok && !Object.hasOwn(body, "error")
        ? await mergeHeadMetadata(shellModule, routeModule, routeArgs, data)
        : await mergeErrorHeadMetadata(shellModule, routeModule, routeArgs);
    fontHead = collectFontHeadFragments(head.fonts ?? []);
    if (typeof head.title === "string") title = head.title;
  } catch {}
  return Response.json(
    {
      ...body,
      fontHead,
      ...(title !== undefined ? { title } : {}),
    },
    {
      status: response.status,
      statusText: response.statusText,
      headers: headersForReserializedBody(response.headers),
    },
  );
}

/**
 * A `RouteMatch` for the app-level not-found page, or `undefined` when the
 * app declares none. `pathname` is the matched, base-free request path passed
 * to loaders, middleware, and route metadata callbacks. `useLocation()` keeps
 * using the public request URL separately.
 */
export function createNotFoundMatch(
  app: ResolvedPrachtApp,
  pathname: string,
): RouteMatch | undefined {
  const route = app.notFound;
  if (!route || !("segments" in route)) return undefined;
  return { route, params: {}, pathname };
}

export function isNotFoundError(error: unknown): boolean {
  return isPrachtHttpError(error) && error.status === 404;
}

/** The success status of the rendered document, and which page it is. */
export interface PageRenderOptions {
  /**
   * Marks a render that is already the not-found page, so a 404 thrown from
   * *its* loader cannot re-enter that path.
   */
  isNotFoundPage: boolean;
  /** 200 for a normal route, 404 for the not-found page. */
  status: number;
}

/**
 * One page render in flight. The mutable fields are what the terminal fills in
 * as it goes; the error path reads them to attribute a failure to a phase, a
 * loader file, and an ErrorBoundary owner.
 */
interface PageRenderJob<TContext> {
  ctx: PrachtRequestContext<TContext>;
  willStream: boolean;
  match: RouteMatch;
  pageOptions: PageRenderOptions;
  routeArgs: LoaderArgs<TContext>;
  /** The app root, created once per request before any loader runs. */
  root: RequestRoot | null;
  /** Loading the root module or running its `setup()` threw. */
  rootFailed?: boolean;
  routeModulePromise: Promise<RouteModule | undefined> | undefined;
  shellModulePromise: Promise<ShellModule | undefined>;
  dataFunctionsPromise: Promise<Awaited<ReturnType<typeof resolveDataFunctions>>> | undefined;
  routeModule: RouteModule | undefined;
  shellModule: ShellModule | undefined;
  /**
   * The shell loader's data once it succeeded; absent when it did not run.
   * `wire` is what the browser receives: `data` itself, or its route-data
   * encoding when the app opted in to rich data.
   */
  shellState: { data: unknown; wire: unknown } | undefined;
  loaderFile: string | undefined;
  phase: PrachtRuntimeDiagnosticPhase;
  /** The policy fingerprint the rendered document states (`client.islandsNavigation`). */
  navigationPolicy?: string;
  /**
   * Called once the route loader is about to run: its module, search params,
   * and loader file are settled, and it writes nothing else to the job.
   */
  onLoaderStart?: () => void;
}

/**
 * Resolve the route module and run the loader.
 *
 * Returns the loader's own `Response` when it answered directly (a redirect,
 * say), otherwise the deferred-resolved data every downstream representation
 * serializes.
 */
async function runPageLoader<TContext>(
  job: PageRenderJob<TContext>,
): Promise<{ response: Response } | { data: unknown; hasLoader: boolean }> {
  const { match, pageOptions } = job;
  const timings = job.ctx.options.timings;

  job.phase = "render";
  job.routeModule = await job.routeModulePromise;
  if (!job.routeModule) {
    throw new Error(
      pageOptions.isNotFoundPage
        ? `notFound page module ${JSON.stringify(match.route.file)} was not found in the module registry. ` +
            "The not-found page is loaded from the same registry as route modules, so it has to live in the routes directory."
        : "Route module not found",
    );
  }

  job.phase = "loader";
  // Validate the query before anything reads it, so the loader, head(),
  // headers(), and the rendered tree's useSearch() all see the same parsed
  // value — and a rejected query never reaches the loader at all.
  const searchError = await applyRouteSearch(job.routeArgs, job.routeModule.search);
  if (searchError) {
    throw Object.assign(new PrachtHttpError(400, searchError.message), {
      issues: searchError.issues,
    });
  }

  const { loader, loaderFile: resolvedLoaderFile } = await job.dataFunctionsPromise!;
  job.loaderFile = resolvedLoaderFile;
  job.onLoaderStart?.();

  let loaderResult: unknown;
  const loaderStart = loader && timings ? performance.now() : 0;
  if (loader) {
    try {
      loaderResult = await loader(job.routeArgs as Parameters<typeof loader>[0]);
    } catch (error: unknown) {
      // A thrown Response is the loader's answer, just like a returned
      // Response. Normalize both through the same route-state path so
      // redirects, cache headers, and font metadata cannot diverge.
      if (!(error instanceof Response)) throw error;
      loaderResult = error;
    }
  }

  // Allow loaders to return a Response directly (e.g. for redirects)
  if (loaderResult instanceof Response) {
    if (timings) timings.loader = performance.now() - loaderStart;
    return { response: loaderResult };
  }

  // Buffered representations resolve deferred fields here. Streaming documents
  // preserve their markers until the renderer and hydration channel consume them.
  let data: unknown;
  try {
    data = job.willStream
      ? loaderResult
      : await resolveDeferredData(loaderResult, () => job.ctx.budget.hold());
  } finally {
    if (loader && timings) timings.loader = performance.now() - loaderStart;
  }

  return { data, hasLoader: loader != null };
}

/**
 * Run the shell's loader, unless the shell has none or the route-state request
 * says the client already holds this shell's data.
 *
 * Deferred values are always resolved: shell data is shared by every route in
 * the shell and is reused across navigations, so it has no streaming slot.
 */
async function runShellLoader<TContext>(
  job: PageRenderJob<TContext>,
): Promise<{ response: Response } | undefined> {
  const loader = (await job.shellModulePromise)?.loader;
  if (!loader) return undefined;
  if (
    job.ctx.isRouteStateRequest &&
    job.match.route.shell !== undefined &&
    job.ctx.request.headers.get(SHELL_DATA_REQUEST_HEADER) === job.match.route.shell
  ) {
    return undefined;
  }

  let result: unknown;
  try {
    // A shell has no search schema, so it sees the raw query, never the
    // route's parsed `search`: the route loader sets that concurrently.
    result = await loader({
      ...job.routeArgs,
      search: searchParamsToRecord(job.routeArgs.url.searchParams),
    });
  } catch (error: unknown) {
    if (!(error instanceof Response)) throw error;
    result = error;
  }
  if (result instanceof Response) return { response: result };
  const data = await resolveDeferredData(result, () => job.ctx.budget.hold());
  // Encoded once, here, so a value the browser cannot receive fails as this
  // loader's error instead of while the error page is being rendered. Like
  // route data, it is only checked when it ships: islands and `none` pages
  // render shell data on the server alone.
  const ships = job.ctx.isRouteStateRequest || (job.match.route.hydration ?? "full") === "full";
  job.shellState = {
    data,
    wire:
      RICH_ROUTE_DATA && ships ? encodeRouteData(data, `shell "${job.match.route.shell}"`) : data,
  };
  return undefined;
}

/**
 * Run the shell and route loaders concurrently. Which one answers is
 * deterministic: the shell wraps the route, and its error or `Response` wins
 * over the route's. So once the shell has answered, the route loader's result
 * cannot change the response and is not waited for; its work keeps the
 * request budget, so its `signal` still times out.
 */
async function runPageLoaders<TContext>(
  job: PageRenderJob<TContext>,
): Promise<{ response: Response } | { data: unknown; hasLoader: boolean }> {
  let loaderStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    loaderStarted = resolve;
  });
  job.onLoaderStart = loaderStarted;
  const settledRoute = runPageLoader(job).then(
    (value) => ({ status: "fulfilled" as const, value }),
    (reason: unknown) => ({ status: "rejected" as const, reason }),
  );
  const [shellLoaded] = await Promise.allSettled([runShellLoader(job)]);

  if (shellLoaded.status === "rejected" || shellLoaded.value) {
    // Wait only until the route loader is running: from then on it writes
    // nothing the error path reads (search, phase, loader file).
    await Promise.race([started, settledRoute]);
    void settledRoute.then(job.ctx.budget.hold());
  }
  if (shellLoaded.status === "rejected") {
    // Attribute the failure to the shell loader only when it came from the
    // loader; a shell module that failed to import is a render failure, as it
    // was before shells could load data.
    if ((await job.shellModulePromise.catch(() => undefined))?.loader) {
      job.phase = "loader";
      job.loaderFile = job.match.route.shellFile;
    } else {
      job.phase = "render";
    }
    throw shellLoaded.reason;
  }
  if (shellLoaded.value) return shellLoaded.value;

  const loaded = await settledRoute;
  if (loaded.status === "rejected") throw loaded.reason;
  return loaded.value;
}

/**
 * The route-state (`_data`) representation: loader data plus the font
 * fragments and document title the client needs to keep route-scoped head
 * state in sync.
 *
 * Route head exports are stripped from the client bundle, which is why the
 * fragments and title have to be generated here rather than derived in the
 * browser.
 */
async function buildRouteStateResponse<TContext>(
  job: PageRenderJob<TContext>,
  data: unknown,
): Promise<Response> {
  job.phase = "render";
  job.shellModule = await job.shellModulePromise;
  const head = await mergeHeadMetadata(job.shellModule, job.routeModule, job.routeArgs, data);
  const fontHead = collectFontHeadFragments(head.fonts ?? []);
  const encodedData = RICH_ROUTE_DATA
    ? encodeRouteData(data, `route "${job.match.route.id ?? job.match.route.path}"`)
    : data;
  const root = await dehydrateRoot(job.root);
  const body: Record<string, unknown> = job.shellState
    ? { data: encodedData, shellData: job.shellState.wire, fontHead }
    : { data: encodedData, fontHead };
  if (typeof head.title === "string") body.title = head.title;
  // The app root's snapshot is plain JSON, whatever the data encoding.
  if (root !== undefined) body.root = root;
  const response = withRouteResponseHeaders(ownResponse(Response.json(body)), {
    isRouteStateRequest: true,
    loaderCache: job.match.route.loaderCache,
  });
  // Whether the shell's data is in the body depends on what the request said
  // it already holds, so a cached copy must not answer a different claim.
  if (job.shellModule?.loader) appendVaryHeader(response.headers, SHELL_DATA_REQUEST_HEADER);
  return markFrameworkFontHeadResponse(response);
}

/**
 * Await the shell, merge `head()` and `headers()` from shell and route, and
 * settle Markdown-for-Agents negotiation.
 *
 * Negotiation runs after loader and header resolution on purpose: auth
 * redirects, 401s, and cache policies still apply to the markdown
 * representation.
 */
async function resolvePageDocumentMetadata<TContext>(
  job: PageRenderJob<TContext>,
  data: unknown,
): Promise<{ response: Response } | { head: HeadMetadata; documentHeaders: Headers }> {
  // Shell import was kicked off up front; this await is usually already
  // resolved by the time we get here (it runs in parallel with the loader).
  job.phase = "render";
  job.shellModule = await job.shellModulePromise;

  // head and document headers are independent; run them concurrently.
  const [head, documentHeaders] = await Promise.all([
    mergeHeadMetadata(job.shellModule, job.routeModule, job.routeArgs, data),
    mergeDocumentHeaders(job.shellModule, job.routeModule, job.routeArgs, data),
  ]);

  // Both representations must carry the same Vary header so a cache
  // filled by an HTML request can never satisfy a later markdown request
  // (or vice versa). Keep the variance scoped to routes that actually
  // export markdown: raw Accept values create distinct cache variants on
  // CDNs such as Cloudflare Workers Caching.
  const markdownRepresentation =
    typeof job.routeModule!.markdown === "string" ? job.routeModule!.markdown : undefined;
  if (markdownRepresentation !== undefined) {
    appendVaryHeader(documentHeaders, "Accept");
  }

  if (
    !job.ctx.isRouteStateRequest &&
    markdownRepresentation !== undefined &&
    prefersMarkdown(job.ctx.request.headers.get("accept"))
  ) {
    return {
      response: markdownResponse(markdownRepresentation, documentHeaders, job.pageOptions.status),
    };
  }

  return { head, documentHeaders };
}

/** Stylesheet and modulepreload URLs for this route's document. */
function resolvePageAssets<TContext>(job: PageRenderJob<TContext>): {
  cssAssets: Array<{ content?: string; href: string }>;
  modulePreloadUrls: string[];
} {
  const { options } = job.ctx;
  const { route } = job.match;
  return {
    cssAssets: resolvePageCssAssets(
      options.cssManifest,
      options.cssContentManifest,
      route.shellFile,
      route.file,
    ),
    modulePreloadUrls: mergeEntryPreloadUrls(
      options.jsManifest,
      CLIENT_ENTRY_MANIFEST_KEY,
      resolvePageJsUrls(options.jsManifest, route.shellFile, route.file),
    ),
  };
}

/**
 * `render: "spa"` — ship the shell's `Loading()` tree and let the client fetch
 * route state, rather than blocking the document on the loader.
 */
async function renderSpaDocument<TContext>(
  job: PageRenderJob<TContext>,
  head: HeadMetadata,
  documentHeaders: Headers,
  hasLoader: boolean,
): Promise<Response> {
  const { ctx, match, pageOptions } = job;
  const { cssAssets, modulePreloadUrls } = resolvePageAssets(job);
  // The generated hasLoader hint can be absent for direct runtime
  // callers, but the resolved loader is authoritative here. Route
  // middleware and the shell loader also participate in the route-state
  // request: the loading tree renders the shell without its data.
  const needsRouteState =
    hasLoader || match.route.middlewareFiles.length > 0 || job.shellModule?.loader != null;
  let body = "";
  const Shell = job.shellModule?.Shell as FunctionComponent | undefined;
  const Loading = job.shellModule?.Loading as FunctionComponent | undefined;
  const shellTree =
    Shell != null
      ? h(Shell, null, Loading ? h(Loading, null) : null)
      : Loading
        ? h(Loading, null)
        : null;
  const loadingTree = shellTree ? wrapWithRoot(job.root, shellTree) : null;

  // SPA shells render on the server too (the loading tree), so a
  // <Script strategy="beforeHydration"> inside the shell still lands
  // in the document head.
  const spaScriptCapture = createScriptCapture("full");
  if (loadingTree) {
    const tree = h(
      ScriptCaptureContext.Provider as FunctionComponent<Record<string, unknown>>,
      { value: spaScriptCapture },
      h(
        PrachtRuntimeProvider as unknown as FunctionComponent<Record<string, unknown>>,
        {
          data: null,
          params: match.params,
          routeId: match.route.id ?? "",
          routes: ctx.hrefRoutes,
          url: ctx.requestPath,
        },
        // The loading state renders the shell without its data.
        h(
          ShellDataContext.Provider,
          { value: { data: undefined, shell: match.route.shell } },
          loadingTree,
        ),
      ),
    );
    const renderFn = await getRenderToStringAsync();
    body = await renderFn(tree);
  }
  const rootSnapshot = await dehydrateRoot(job.root);

  const documentOptions: HtmlDocumentOptions = {
    head: withCapturedScripts(head, spaScriptCapture),
    body,
    hydrationState: {
      url: ctx.requestPath,
      routeId: match.route.id ?? "",
      data: null,
      error: null,
      pending: needsRouteState,
      ...(rootSnapshot === undefined ? {} : { root: rootSnapshot }),
    },
    clientEntryUrl: ctx.options.clientEntryUrl,
    cssAssets,
    modulePreloadUrls,
    // Routes with loader/middleware state preload it. Static exports
    // point this at a serialized file; other adapters use `_data=1`.
    routeStatePreloadUrl: needsRouteState
      ? IS_STATIC_TARGET
        ? buildStaticRouteStateUrl(ctx.requestPath)
        : buildRouteStateUrl(ctx.requestPath)
      : undefined,
    speculationRules: getAppSpeculationRules(ctx.resolvedApp),
    viewTransitions: ctx.resolvedApp.viewTransitions === true,
  };
  return htmlResponse(
    buildHtmlDocument(documentOptions),
    pageOptions.status,
    withDocumentPreloadLinks(documentHeaders, documentOptions),
  );
}

/**
 * The server-rendered document for every non-SPA render mode: full hydration,
 * islands, and `hydration: "none"`.
 */
async function renderServerDocument<TContext>(
  job: PageRenderJob<TContext>,
  head: HeadMetadata,
  documentHeaders: Headers,
  data: unknown,
): Promise<Response> {
  const { ctx, match, pageOptions } = job;
  const routeModule = job.routeModule!;
  const { cssAssets, modulePreloadUrls } = resolvePageAssets(job);

  const DefaultComponent =
    typeof routeModule.default === "function" ? routeModule.default : undefined;
  const Component = (routeModule.Component ?? DefaultComponent) as FunctionComponent | undefined;
  if (!Component) {
    throw new Error("Route has no Component or default export");
  }

  const Shell = job.shellModule?.Shell as FunctionComponent<Record<string, unknown>> | undefined;
  const Comp = Component as FunctionComponent<Record<string, unknown>>;
  const componentProps = { data, params: match.params };

  const hydration = match.route.hydration ?? "full";
  const componentTree = wrapWithRoot(
    job.root,
    Shell ? h(Shell, null, h(Comp, componentProps)) : h(Comp, componentProps),
    hydration === "islands",
  );

  let tree = h(
    PrachtRuntimeProvider as unknown as FunctionComponent<Record<string, unknown>>,
    {
      data,
      params: match.params,
      routeId: match.route.id ?? "",
      routes: ctx.hrefRoutes,
      url: ctx.requestPath,
    },
    h(
      ShellDataContext.Provider,
      { value: { data: job.shellState?.data, shell: match.route.shell } },
      h(
        RouteSearchContext.Provider,
        { value: (job.routeArgs as LoaderArgs<TContext>).search },
        componentTree,
      ),
    ),
  );
  const shellHydrationState = job.shellState ? { shellData: job.shellState.wire } : undefined;

  // <Script strategy="beforeHydration"> usages captured during the
  // render land in the document head after head() scripts. The capture
  // travels through context (not module state), so concurrent async
  // renders — e.g. parallel SSG prerendering — never attribute scripts
  // to the wrong page.
  const scriptCapture = createScriptCapture(hydration, job.willStream, head.script);
  tree = h(
    ScriptCaptureContext.Provider as FunctionComponent<Record<string, unknown>>,
    { value: scriptCapture },
    tree,
  );

  let islandCapture: IslandCapture | null = null;
  if (hydration === "islands") {
    // The capture collector travels through context (not module state),
    // so concurrent async renders — e.g. parallel SSG prerendering —
    // never attribute islands to the wrong page.
    islandCapture = { islands: [] };
    tree = h(
      IslandCaptureContext.Provider as FunctionComponent<Record<string, unknown>>,
      { value: islandCapture },
      tree,
    );
  }

  // Server islands. An SSR document renders them inline — their HTML
  // replaces a token once the page has rendered. Every other document is
  // shared (SSG/ISG) or already flushing (streaming), so it carries a
  // placeholder the browser fills from the server island endpoint. Apps without a
  // server islands directory never provide the context at all.
  const serverIslands = getServerIslandsRuntime();
  let serverIslandState: ServerIslandRenderState | null = null;
  if (serverIslands) {
    const inline = (match.route.render ?? "ssr") === "ssr" && !job.willStream;
    serverIslandState = serverIslands.createRenderState(
      inline ? "inline" : "defer",
      0,
      serverIslands.declared(job.routeModule, job.shellModule),
    );
    tree = h(
      serverIslands.RenderContext.Provider as FunctionComponent<Record<string, unknown>>,
      { value: serverIslandState },
      tree,
    );
  }

  if (job.willStream) {
    // head/headers are already resolved above and the state script only
    // needs the awaited loader data, so the whole document shape is known
    // before a single component renders.
    const { data: serializedData, pending } = serializeDeferred(data);
    // Streaming commits the hydration state before the shell renders, so the
    // snapshot holds what the loader produced. Work that settles later in
    // the render is not in it.
    const rootSnapshot = await dehydrateRoot(job.root);
    const documentOptions: HtmlDocumentOptions = {
      head: withCapturedScripts(head, scriptCapture),
      body: "",
      hydrationState: {
        url: ctx.requestPath,
        routeId: match.route.id ?? "",
        data: serializedData,
        ...shellHydrationState,
        deferred: pending.map(({ id, path }) => ({ id, path })),
        error: null,
        ...(rootSnapshot === undefined ? {} : { root: rootSnapshot }),
      },
      clientEntryUrl: ctx.options.clientEntryUrl,
      // Preact 11 resumes a suspended boundary from its stream markers, so the
      // shell can hydrate while boundaries are still arriving. Preact 10 keeps
      // references to the fallback nodes the renderer later replaces, so its
      // hydration waits for the end of the document.
      clientEntryAsync: STREAMED_BOUNDARY_HYDRATION,
      clientEntryAtEnd: !STREAMED_BOUNDARY_HYDRATION,
      inlineBootstrapScript:
        pending.length > 0
          ? {
              source: DEFER_RUNTIME_SHIM,
              nonce: head.scriptNonce,
            }
          : undefined,
      cssAssets,
      // Buffered documents expose the client entry through their script
      // immediately, so the build manifest only lists its dependencies.
      // A streamed document only reaches its entry script after the shell;
      // preload the entry itself so its download starts with the head.
      modulePreloadUrls: ctx.options.clientEntryUrl
        ? [...new Set([ctx.options.clientEntryUrl, ...modulePreloadUrls])]
        : modulePreloadUrls,
      speculationRules: getAppSpeculationRules(ctx.resolvedApp),
      viewTransitions: ctx.resolvedApp.viewTransitions === true,
    };
    const { prefix, afterShell, suffix } = buildHtmlDocumentParts(documentOptions);
    withDocumentPreloadLinks(documentHeaders, documentOptions);

    // The streamed body keeps rendering after this returns, so it holds the
    // request budget until it ends.
    const releaseBudget = ctx.budget.hold();
    try {
      return await streamingHtmlResponse({
        tree,
        prefix,
        afterShell,
        suffix,
        status: pageOptions.status,
        headers: documentHeaders,
        signal: job.routeArgs.signal,
        pending,
        nonce: head.scriptNonce,
        exposeErrorDetails: ctx.exposeDiagnostics,
        onError: (error) => {
          // Past the first flush there is no error document to send, so the
          // only remaining job is to make the failure visible server-side.
          reportRequestError(ctx.options.onRouteError, error, ctx.requestPath, {
            phase: "render",
            routeFile: match.route.file,
            routeId: match.route.id,
            routePath: match.route.path,
            shellFile: match.route.shellFile,
            loaderFile: job.loaderFile,
            middlewareFiles: [...(match.route.middlewareFiles ?? [])],
          });
          console.error("[pracht] streaming render failed after the first flush:", error);
        },
        onCancel: () => {
          ctx.budget.abort(
            new DOMException("The streaming response consumer disconnected.", "AbortError"),
          );
        },
        onSettled: releaseBudget,
      });
    } catch (error) {
      releaseBudget();
      throw error;
    }
  }

  const renderToString = await getRenderToStringAsync();
  let ssrContent = await renderToString(tree);
  if (serverIslands && serverIslandState) {
    ssrContent = await serverIslands.resolveInline(ssrContent, serverIslandState, {
      routeArgs: job.routeArgs,
      onError: (error, serverIsland) => {
        reportRequestError(ctx.options.onRouteError, error, ctx.requestPath, {
          phase: "render",
          serverIslandFile: serverIsland.file,
          routeFile: match.route.file,
          routeId: match.route.id,
          routePath: match.route.path,
          middlewareFiles: [...(match.route.middlewareFiles ?? [])],
        });
      },
    });
  }

  if (hydration !== "full") {
    const islandFiles = [
      ...new Set((islandCapture?.islands ?? []).map((usage) => usage.descriptor.file)),
    ];
    let islandsEntryUrl: string | undefined;
    const needsIslandsBootstrap =
      hydration === "islands" &&
      (islandFiles.length > 0 ||
        ISLANDS_NAVIGATION ||
        (ctx.options.islandsBootstrapRequired === true &&
          (match.route.capabilities?.length ?? 0) > 0));
    if (needsIslandsBootstrap) {
      islandsEntryUrl = ctx.options.islandsEntryUrl ?? getIslandsClientEntryUrl();
      if (!islandsEntryUrl) {
        throw new Error(
          `Route "${match.route.path}" uses hydration: "islands" and requires the ` +
            `islands bootstrap${islandFiles.length > 0 ? ` for ${islandFiles.length} rendered island(s)` : ISLANDS_NAVIGATION ? " for client.islandsNavigation" : " for a page-level runtime projection"}, but no bootstrap URL is registered. ` +
            (islandFiles.length > 0
              ? "This usually means the @pracht/vite-plugin islands entry was not built — check that your islands live in the configured islands directory."
              : "This usually means generated page-runtime metadata was not forwarded by the deployment adapter."),
        );
      }
    }

    // Pending server islands on a page without the client runtime need the swap
    // script; full-hydration pages fill them from the client server island component.
    let serverIslandsEntryUrl: string | undefined;
    if (serverIslands && serverIslandState?.deferred) {
      serverIslandsEntryUrl = serverIslands.getClientEntryUrl();
      if (!serverIslandsEntryUrl) {
        throw new Error(
          `Route "${match.route.path}" rendered a server island, but no server island swap ` +
            "script URL is registered. This usually means the @pracht/vite-plugin server islands " +
            "entry was not built — check that your server islands live in the configured server islands directory.",
        );
      }
    }

    // Preload only islands that hydrate immediately ("load"). Preloading
    // "visible"/"idle" islands would defeat those strategies' whole
    // point: deferring the network cost until the island is needed.
    const preloadFiles = new Set(
      (islandCapture?.islands ?? [])
        .filter((usage) => usage.strategy === "load")
        .map((usage) => usage.descriptor.file),
    );
    const islandPreloadUrls = new Set<string>();
    if (ctx.options.jsManifest) {
      for (const file of preloadFiles) {
        for (const url of resolveManifestEntries(ctx.options.jsManifest, file) ?? []) {
          islandPreloadUrls.add(url);
        }
      }
    }

    // No hydration state, no client runtime: islands routes ship only the
    // islands bootstrap plus the islands present on the page, and
    // hydration: "none" routes ship no JavaScript at all.
    const islandsDocumentOptions: HtmlDocumentOptions = {
      head: withCapturedScripts(head, scriptCapture),
      body: ssrContent,
      clientEntryUrl: islandsEntryUrl,
      serverIslandsEntryUrl,
      cssAssets: withIslandCssAssets(
        cssAssets,
        ctx.options.cssManifest,
        ctx.options.cssContentManifest,
        islandFiles,
      ),
      modulePreloadUrls: mergeEntryPreloadUrls(
        ctx.options.jsManifest,
        serverIslandsEntryUrl ? SERVER_ISLANDS_ENTRY_MANIFEST_KEY : "",
        islandsEntryUrl
          ? mergeEntryPreloadUrls(ctx.options.jsManifest, ISLANDS_ENTRY_MANIFEST_KEY, [
              ...islandPreloadUrls,
            ])
          : [...islandPreloadUrls],
      ),
      speculationRules: getAppSpeculationRules(ctx.resolvedApp),
      viewTransitions: ctx.resolvedApp.viewTransitions === true,
      webmcpCapabilities: hydration === "islands" ? match.route.capabilities : undefined,
      // The policy is fingerprinted from the headers this response is about
      // to carry; `renderPage()` corrects it for middleware that changes
      // them, and anything later (a host, a proxy) makes the fetched
      // response disagree, so the client falls back to a load.
      islandsNavigation: ISLANDS_NAVIGATION
        ? islandsNavigationData(job as PageRenderJob<unknown>, hydration, documentHeaders)
        : undefined,
    };
    return htmlResponse(
      buildHtmlDocument(islandsDocumentOptions),
      pageOptions.status,
      withDocumentPreloadLinks(documentHeaders, islandsDocumentOptions),
    );
  }

  // After the render, so queries a component started while rendering are in
  // the snapshot too.
  const fullRootSnapshot = await dehydrateRoot(job.root);
  const documentOptions: HtmlDocumentOptions = {
    head: withCapturedScripts(head, scriptCapture),
    body: ssrContent,
    hydrationState: {
      url: ctx.requestPath,
      routeId: match.route.id ?? "",
      data,
      ...shellHydrationState,
      error: null,
      ...(fullRootSnapshot === undefined ? {} : { root: fullRootSnapshot }),
    },
    clientEntryUrl: ctx.options.clientEntryUrl,
    cssAssets,
    modulePreloadUrls,
    speculationRules: getAppSpeculationRules(ctx.resolvedApp),
    viewTransitions: ctx.resolvedApp.viewTransitions === true,
  };
  return htmlResponse(
    buildHtmlDocument(documentOptions),
    pageOptions.status,
    withDocumentPreloadLinks(documentHeaders, documentOptions),
  );
}

/** Requests that already sent their early hints; browsers act on the first only. */
const hintedRequests = new WeakSet<object>();

/**
 * Hand the adapter the document's stylesheets and modules before the loaders
 * run, so a `103 Early Hints` can start their downloads while the server is
 * still working. After middleware, so a request it redirects or rejects never
 * learns which assets the page uses. Fonts come from `head()`, which needs the
 * loader's data, so only the final `Link` header carries them.
 */
function sendEarlyHints<TContext>(job: PageRenderJob<TContext>): void {
  const { ctx, match } = job;
  const onEarlyHints = ctx.options.onEarlyHints;
  if (
    !onEarlyHints ||
    ctx.isRouteStateRequest ||
    ctx.request.method !== "GET" ||
    prefersMarkdown(ctx.request.headers.get("accept")) ||
    hintedRequests.has(ctx)
  ) {
    return;
  }
  hintedRequests.add(ctx);
  const { cssAssets, modulePreloadUrls } = resolvePageAssets(job);
  // Islands and `none` pages load neither the client router nor the route's
  // own chunks; which islands they need is known only after the render.
  const hydratesRoute =
    match.route.render === "spa" || (match.route.hydration ?? "full") === "full";
  const links = documentPreloadLinks({
    head: {},
    cssAssets,
    clientEntryUrl: hydratesRoute ? ctx.options.clientEntryUrl : undefined,
    modulePreloadUrls: hydratesRoute ? modulePreloadUrls : [],
  });
  if (links.length === 0) return;
  try {
    onEarlyHints(links);
  } catch (error) {
    // A hint is an optimization; failing to send one must not fail the page.
    console.error("[pracht] onEarlyHints threw:", error);
  }
}

/** Loader → representation. The terminal of the page middleware chain. */
async function runPageTerminal<TContext>(job: PageRenderJob<TContext>): Promise<Response> {
  sendEarlyHints(job);
  // The app root's state exists before any loader runs, so every loader of
  // this request reads the same `args.root`. After middleware, so a request
  // middleware answers itself never creates one.
  job.phase = "render";
  try {
    job.root = await resolveRequestRoot(job.ctx, job.ctx.registry);
  } catch (error) {
    job.rootFailed = true;
    throw error;
  }
  job.routeArgs.root = job.root?.state;

  const loaded = await runPageLoaders(job);
  if ("response" in loaded) return loaded.response;
  const { data, hasLoader } = loaded;

  if (job.ctx.isRouteStateRequest) {
    return buildRouteStateResponse(job, data);
  }

  const metadata = await resolvePageDocumentMetadata(job, data);
  if ("response" in metadata) return metadata.response;
  const { head, documentHeaders } = metadata;

  return job.match.route.render === "spa"
    ? renderSpaDocument(job, head, documentHeaders, hasLoader)
    : renderServerDocument(job, head, documentHeaders, data);
}

/**
 * Render one page match through the middleware → loader → render pipeline.
 *
 * The signal comes from the request's one budget, so the not-found re-render
 * below cannot buy the 404 page a fresh budget on top of a loader that spent
 * 29 of 30 seconds before throwing `notFound()`.
 */
export async function renderPage<TContext>(
  ctx: PrachtRequestContext<TContext>,
  match: RouteMatch,
  pageOptions: PageRenderOptions,
): Promise<Response> {
  const { options, registry, request } = ctx;
  const willStream =
    match.route.streaming === true &&
    (match.route.render ?? "ssr") === "ssr" &&
    (match.route.hydration ?? "full") === "full" &&
    request.method === "GET" &&
    !ctx.isRouteStateRequest &&
    !prefersMarkdown(request.headers.get("accept"));
  const pageContext = ctx.context;
  const routeArgs: LoaderArgs<TContext> = createPageRouteArgs(options, match, {
    request,
    url: ctx.url,
    context: pageContext,
    budget: ctx.budget,
    requestPath: ctx.requestPath,
  });
  const requestSignal = routeArgs.signal;
  const timings = options.timings;
  const job: PageRenderJob<TContext> = {
    ctx,
    willStream,
    match,
    pageOptions,
    routeArgs,
    root: null,
    routeModulePromise: undefined,
    shellModulePromise: Promise.resolve(undefined),
    dataFunctionsPromise: undefined,
    routeModule: undefined,
    shellModule: undefined,
    shellState: undefined,
    loaderFile: undefined,
    phase: "middleware",
  };

  try {
    // Kick off every piece of the pipeline that doesn't depend on the
    // middleware chain's result up front, so they run concurrently with
    // middleware rather than waiting in line:
    //
    //   • route module import                          (needs only match.route.file)
    //   • shell module import                          (needs only match.route.shellFile)
    //   • data-module resolution (separate loader file) (needs routeModule)
    //
    // Only the loader itself still waits for middleware, because it
    // receives the (potentially middleware-mutated) context.
    const routeModulePromise = resolveRegistryModule<RouteModule>(
      registry.routeModules,
      match.route.file,
    );
    job.routeModulePromise = routeModulePromise;

    const shellModulePromise = match.route.shellFile
      ? resolveRegistryModule<ShellModule>(registry.shellModules, match.route.shellFile)
      : Promise.resolve(undefined);
    job.shellModulePromise = shellModulePromise;

    const dataFunctionsPromise = routeModulePromise.then((mod) =>
      resolveDataFunctions(match.route, mod, registry),
    );
    job.dataFunctionsPromise = dataFunctionsPromise;

    // Suppress unhandled-rejection warnings for in-flight promises that we
    // may not reach (e.g. middleware short-circuits with a response). Each
    // promise is still awaited via the original reference below, so real
    // errors still surface through the existing try/catch.
    routeModulePromise.catch(() => {});
    shellModulePromise.catch(() => {});
    dataFunctionsPromise.catch(() => {});

    const pageTerminal = () => runPageTerminal(job);

    // Dev-only instrumentation: wrap the terminal so middleware time can be
    // derived as "chain total minus terminal", and terminal time minus the
    // loader becomes the render phase. Production passes no collector and
    // uses the un-wrapped terminal.
    let terminal = pageTerminal;
    let chainStart = 0;
    if (timings) {
      terminal = async () => {
        const terminalStart = performance.now();
        try {
          return await pageTerminal();
        } finally {
          timings.render = performance.now() - terminalStart - (timings.loader ?? 0);
        }
      };
      chainStart = performance.now();
    }

    const chain = runPageMiddlewareChain(routeArgs, registry, terminal, () => {
      job.phase = "middleware";
    });
    const response = ctx.resolvedApp.enforceLoaderTimeout
      ? await untilAborted(chain, requestSignal)
      : await chain;
    if (timings) {
      timings.mw = performance.now() - chainStart - (timings.render ?? 0) - (timings.loader ?? 0);
    }
    const normalizedResponse = normalizePageResponse(response, {
      isRouteStateRequest: ctx.isRouteStateRequest,
      loaderCache: match.route.loaderCache,
      markdown: match.route.markdown,
    });
    // A document this render wrote, now leaving with its final headers.
    if (ISLANDS_NAVIGATION && job.navigationPolicy !== undefined) {
      return await withSentNavigationPolicy(normalizedResponse, job.navigationPolicy);
    }
    return await attachFontHeadToRouteStateResponse({
      response: normalizedResponse,
      isRouteStateRequest: ctx.isRouteStateRequest,
      routeArgs,
      routeModule: job.routeModulePromise,
      shellModule: job.shellModulePromise,
    });
  } catch (error: unknown) {
    // An abandoned request is not an application failure: do not report it or
    // spend more work rendering an error nobody can read. A timeout still
    // follows the ordinary error path below.
    if (isClientDisconnect(request, requestSignal)) {
      return new Response(null, { status: 499 });
    }

    // A thrown `Response` is a deliberate short-circuit, not a failure: it is
    // how a loader aborts its own render to redirect (`throw redirect(...)`)
    // or answer directly, which returning cannot express from inside a helper
    // the loader called. Same value either way, so it takes the same path a
    // returned `Response` does.
    //
    // Normalizing here means normalizing *inside* the catch, where a throw
    // has nothing left to catch it and would reject out of
    // `handlePrachtRequest` — an unhandled rejection in the adapter, not a
    // 500. A shared module-scope `Response` with a body delivered twice does
    // exactly that (the second read finds the body disturbed), so failures
    // fall through to the error renderer like any other loader fault.
    let thrownResponseFailure: unknown;
    if (error instanceof Response) {
      try {
        const normalizedResponse = normalizePageResponse(error, {
          isRouteStateRequest: ctx.isRouteStateRequest,
          loaderCache: match.route.loaderCache,
          markdown: match.route.markdown,
        });
        if (ISLANDS_NAVIGATION && job.navigationPolicy !== undefined) {
          return await withSentNavigationPolicy(normalizedResponse, job.navigationPolicy);
        }
        return await attachFontHeadToRouteStateResponse({
          response: normalizedResponse,
          isRouteStateRequest: ctx.isRouteStateRequest,
          routeArgs,
          routeModule: job.routeModulePromise,
          shellModule: job.shellModulePromise,
        });
      } catch (normalizeError: unknown) {
        thrownResponseFailure = normalizeError;
      }
    }

    // A 404 thrown by a loader or middleware (`throw notFound()`) is not a
    // crash — it means "this URL has no content". Render the app-level
    // not-found page for it, unless the route declares its own
    // ErrorBoundary (the more specific handler wins) or we are already
    // rendering the not-found page.
    if (!pageOptions.isNotFoundPage && isNotFoundError(error) && !ctx.isRouteStateRequest) {
      const notFoundMatch = createNotFoundMatch(ctx.resolvedApp, match.pathname);
      if (notFoundMatch) {
        const module = job.routeModule ?? (await job.routeModulePromise?.catch(() => undefined));
        if (!module?.ErrorBoundary) {
          return renderPage(ctx, notFoundMatch, { isNotFoundPage: true, status: 404 });
        }
      }
    }

    // Middleware can fail before the terminal assigns routeModule. The import
    // was still started in parallel, so retain route-scoped error metadata
    // (notably fonts used by the route ErrorBoundary) when it resolves.
    job.routeModule ??= await job.routeModulePromise?.catch(() => undefined);
    // A loader or middleware failure can happen before the shell await in
    // the terminal. Resolve the already-started import here so callers know
    // whether the response will be rendered by a route/shell ErrorBoundary
    // instead of having to infer that from mutable response headers.
    job.shellModule ??= await job.shellModulePromise.catch(() => undefined);
    // Error documents render inside the root too, so a shell ErrorBoundary
    // can use what it provides even when middleware failed before the terminal.
    job.root ??= await resolveRequestRoot(ctx, registry).catch(() => null);

    reportRequestError(options.onRouteError, thrownResponseFailure ?? error, ctx.requestPath, {
      errorBoundary: job.routeModule?.ErrorBoundary
        ? "route"
        : job.shellModule?.ErrorBoundary
          ? "shell"
          : undefined,
      loaderFile: job.loaderFile ?? match.route.loaderFile,
      middlewareFiles: [...(match.route.middlewareFiles ?? [])],
      phase: job.phase,
      routeFile: match.route.file,
      routeId: match.route.id,
      routePath: match.route.path,
      shellFile: match.route.shellFile,
      ...(job.rootFailed ? { rootFile: Object.keys(registry.rootModules ?? {})[0] } : {}),
    });

    return renderRouteErrorResponse({
      error: thrownResponseFailure ?? error,
      isRouteStateRequest: ctx.isRouteStateRequest,
      loaderFile: job.loaderFile,
      options,
      phase: job.phase,
      routeArgs,
      routeId: match.route.id ?? "",
      routeModule: job.routeModule,
      routes: ctx.hrefRoutes,
      shell: match.route.shell,
      shellFile: match.route.shellFile,
      shellModule: job.shellModule,
      shellState: job.shellState,
      requestPath: ctx.requestPath,
      root: job.root,
    });
  }
}

/** The route-state JSON body for a request that matched no route. */
export function routeStateNotFoundResponse(exposeDiagnostics: boolean): Response {
  return jsonErrorResponse(
    createSerializedRouteError("Not found", 404, {
      diagnostics: exposeDiagnostics
        ? buildRuntimeDiagnostics({
            phase: "match",
            status: 404,
          })
        : undefined,
      name: "Error",
    }),
    { isRouteStateRequest: true },
  );
}

/** The route-state JSON body for an unsafe method on a matched route. */
export function routeStateMethodNotAllowedResponse(
  match: RouteMatch,
  exposeDiagnostics: boolean,
): Response {
  return jsonErrorResponse(
    createSerializedRouteError("Method not allowed", 405, {
      diagnostics: exposeDiagnostics
        ? buildRuntimeDiagnostics({
            middlewareFiles: match.route.middlewareFiles,
            phase: "action",
            route: match.route,
            shellFile: match.route.shellFile,
            status: 405,
          })
        : undefined,
      name: "Error",
    }),
    { isRouteStateRequest: true },
  );
}
