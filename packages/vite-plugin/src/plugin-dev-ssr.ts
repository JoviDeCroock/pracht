import { existsSync, readFileSync } from "node:fs";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { isIP } from "node:net";
import { join, resolve } from "node:path";
import type { Connect, EnvironmentModuleNode, ViteDevServer } from "vite";
import {
  createWebRequest,
  DEFAULT_MAX_BODY_SIZE,
  writeNodeResponseHeaders,
  writeWebResponse,
} from "@pracht/adapter-node/bridge";
import type {
  ModuleRegistry,
  PrachtPhaseTimings,
  ResolvedApiRoute,
  ResolvedPrachtApp,
  ResolvedRoute,
  RouteErrorContext,
} from "@pracht/core";
import {
  applyDefaultSecurityHeaders,
  describeRouteErrorModule,
  formatRequestErrorLine,
  normalizeResponseHeaders,
  planMarkdownFiles,
  resolveRegistryModule,
} from "@pracht/core";
import type { MarkdownFilePlan } from "@pracht/core";
import type { DevtoolsPageRequest } from "@pracht/core/devtools";
import { staticContentType } from "@pracht/core/server";
import type { AgentTrafficBuffer } from "./agent-traffic.ts";
import type { PrachtAdapterDevOptions } from "./plugin-adapter.ts";
import { createAgentTrafficBuffer } from "./agent-traffic.ts";
import { createDevErrorBuffer, isLocalDiagnosticsRequest } from "./dev-diagnostics.ts";
import {
  CLIENT_BROWSER_PATH,
  DEV_PAGE_TOOLS_BROWSER_PATH,
  ISLANDS_CLIENT_BROWSER_PATH,
  PRACHT_DEV_MODULE_ID,
  PRACHT_SERVER_MODULE_ID,
  SERVER_ISLANDS_CLIENT_BROWSER_PATH,
} from "./plugin-assets.ts";

const BODYLESS_METHODS = new Set(["GET", "HEAD"]);
// Marks a server island fragment (see @pracht/core server-islands-shared.ts).
const SERVER_ISLAND_RESPONSE_HEADER = "x-pracht-server-island";
const SERVER_ISLAND_ENDPOINT = "/__pracht/server-island";
const CSS_MODULE_URL_RE = /\.(?:css|less|sass|scss|styl|stylus|pcss|postcss|sss)(?:$|\?)/;
/**
 * Ceiling on what the dev CSS-injection middleware will hold in memory before
 * it gives up and streams. A document that large is not a document.
 */
export const MAX_DEV_CSS_BUFFER_BYTES = 8 * 1024 * 1024;

export const DEVTOOLS_PATH = "/_pracht";
export const DEVTOOLS_JSON_PATH = "/_pracht.json";
export const LLMS_TXT_PATH = "/llms.txt";

const devErrors = new WeakMap<ViteDevServer, ReturnType<typeof createDevErrorBuffer>>();

export function isEventStreamContentType(contentType: string): boolean {
  return contentType.split(";", 1)[0]?.trim().toLowerCase() === "text/event-stream";
}

/**
 * Adapter-owned dev servers can route every browser request through their
 * platform runtime before Vite's transform middleware gets a chance to serve
 * Pracht's stable virtual client entries. Serve those two entries at their
 * public, base-prefixed URLs while leaving every other request to the adapter.
 */
export function createOwnedDevEntryMiddleware(server: ViteDevServer): Connect.NextHandleFunction {
  const base = server.config.base || "/";

  return async (req: IncomingMessage, res: ServerResponse, next: Connect.NextFunction) => {
    const method = (req.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") return next();

    const requestUrl = new URL(req.url ?? "/", "http://localhost");
    const pathname =
      base === "/"
        ? requestUrl.pathname
        : requestUrl.pathname.startsWith(base)
          ? `/${requestUrl.pathname.slice(base.length)}`
          : null;
    if (
      pathname !== CLIENT_BROWSER_PATH &&
      pathname !== ISLANDS_CLIENT_BROWSER_PATH &&
      pathname !== SERVER_ISLANDS_CLIENT_BROWSER_PATH &&
      pathname !== DEV_PAGE_TOOLS_BROWSER_PATH
    ) {
      return next();
    }

    try {
      const result = await server.transformRequest(`${pathname}${requestUrl.search}`);
      if (!result) return next();

      if (result.etag && req.headers["if-none-match"] === result.etag) {
        res.statusCode = 304;
        res.end();
        return;
      }

      res.statusCode = 200;
      res.setHeader("content-type", "text/javascript");
      res.setHeader("cache-control", "no-cache");
      if (result.etag) res.setHeader("etag", result.etag);
      for (const [name, value] of Object.entries(server.config.server.headers ?? {})) {
        if (value !== undefined) res.setHeader(name, value);
      }
      res.end(method === "HEAD" ? undefined : result.code);
    } catch (error) {
      next(error);
    }
  };
}

/**
 * Vite's own CORS middleware answers every `OPTIONS` request, and Vite
 * registers it before any plugin's `configureServer` hook runs. Placed ahead
 * of it with `useBeforeViteCors`, this hands pracht the `OPTIONS` requests
 * production answers itself, for a `Host` the dev server accepts, and leaves
 * every other request (Vite's own paths included) to Vite:
 *
 * - a preflight to the remote MCP endpoint from one of its
 *   `agents.mcp.allowedOrigins`, which needs the headers the endpoint grants;
 * - `OPTIONS` to an API route whose module exports an `OPTIONS` handler, so the
 *   app's own CORS answer runs in dev as it does in production.
 */
export function createDevMcpPreflightMiddleware(
  server: ViteDevServer,
  handler: Connect.NextHandleFunction,
): Connect.NextHandleFunction {
  const devBase = server.config.base || "/";
  return (req, res, next) => {
    if (req.method !== "OPTIONS" || !isAllowedDevHost(server, req)) return next();
    void (async () => {
      let pathname = new URL(req.url ?? "/", "http://localhost").pathname;
      // This runs before Vite strips the base, so strip it the same way.
      if (devBase !== "/") {
        if (!pathname.startsWith(devBase)) return next();
        pathname = `/${pathname.slice(devBase.length)}`;
      }
      if (isReservedDevPath(pathname)) return next();
      const serverMod = await server.ssrLoadModule(PRACHT_SERVER_MODULE_ID);
      if (
        !isListedMcpPreflight(serverMod.resolvedApp as ResolvedPrachtApp, req, pathname) &&
        !(await hasApiOptionsExport(server, serverMod, pathname))
      ) {
        return next();
      }
      // Only the request pracht answers loses its base; any other request
      // reaches Vite's base middleware with its URL untouched.
      if (devBase !== "/") req.url = `/${(req.url ?? "/").slice(devBase.length)}`;
      await handler(req, res, next);
    })().catch(next);
  };
}

/**
 * Register `handle` ahead of Vite's CORS middleware, which Vite adds before
 * plugin hooks run and which ends every preflight itself. With `server.cors`
 * off there is no such layer, and `handle` stays where `use` put it.
 */
export function useBeforeViteCors(server: ViteDevServer, handle: Connect.NextHandleFunction): void {
  server.middlewares.use(handle);
  const stack = server.middlewares.stack;
  if (!Array.isArray(stack)) return;
  const cors = stack.findIndex(
    (layer) => (layer.handle as { name?: string }).name === "corsMiddleware",
  );
  if (cors === -1) return;
  stack.splice(cors, 0, ...stack.splice(stack.length - 1, 1));
}

/**
 * Vite checks `Host` after its CORS middleware; a request this middleware
 * takes from in front of it gets the same check first: `localhost`, an IP
 * address, `server.host` and `server.allowedHosts`.
 */
function isAllowedDevHost(server: ViteDevServer, req: IncomingMessage): boolean {
  const { allowedHosts, host } = server.config.server ?? {};
  if (allowedHosts === true) return true;
  const header = req.headers.host;
  if (typeof header !== "string") return false;
  let hostname: string;
  try {
    hostname = new URL(`http://${header}`).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (hostname.startsWith("[")) hostname = hostname.slice(1, -1);
  if (hostname === "localhost" || hostname.endsWith(".localhost") || isIP(hostname)) return true;
  if (typeof host === "string" && host.toLowerCase() === hostname) return true;
  return (allowedHosts ?? []).some((allowed) => {
    const entry = allowed.toLowerCase();
    return entry.startsWith(".")
      ? hostname === entry.slice(1) || hostname.endsWith(entry)
      : hostname === entry;
  });
}

function isListedMcpPreflight(
  app: ResolvedPrachtApp,
  req: IncomingMessage,
  pathname: string,
): boolean {
  const origin = req.headers.origin;
  const mcp = app.agents?.mcp;
  if (typeof origin !== "string" || !mcp?.allowedOrigins?.includes(origin)) return false;
  const configured = mcp.path ?? "/mcp";
  const endpoint =
    configured.length > 1 && configured.endsWith("/") ? configured.slice(0, -1) : configured;
  const normalized =
    pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  return normalized === endpoint;
}

async function hasApiOptionsExport(
  server: ViteDevServer,
  serverMod: Record<string, unknown>,
  pathname: string,
): Promise<boolean> {
  const apiRoutes = serverMod.apiRoutes as ResolvedApiRoute[] | undefined;
  if (!apiRoutes?.length) return false;
  const framework = await server.ssrLoadModule("@pracht/core/server");
  const match = framework.matchApiRoute(apiRoutes, pathname) as
    | { route: ResolvedApiRoute }
    | undefined;
  if (!match) return false;
  const registry = serverMod.registry as ModuleRegistry;
  const apiModule = (await framework.resolveRegistryModule(
    registry.apiModules,
    match.route.file,
  )) as { OPTIONS?: unknown } | undefined;
  return typeof apiModule?.OPTIONS === "function";
}

export function createDevSSRMiddleware(
  server: ViteDevServer,
  options: {
    maxBodySize?: number;
    llmsTxt?: boolean;
    /** Serve `/<path>.md` for the pages `pracht build` writes a Markdown file for. */
    markdownFiles?: boolean;
    /** Tracks `waitUntil()` work so closing the dev server can wait for it. */
    waitUntil?: (promise: Promise<unknown>) => void;
    /** The adapter's dev hooks, chiefly the context factory production calls. */
    adapterDev?: PrachtAdapterDevOptions;
  } = {},
): Connect.NextHandleFunction {
  const maxBodySize = options.maxBodySize ?? DEFAULT_MAX_BODY_SIZE;
  const contextModuleId = options.adapterDev?.createContextFrom;
  const createContextArgs =
    options.adapterDev?.createContextArgs ?? (({ request }: { request: Request }) => ({ request }));
  const contextWaitUntil = options.waitUntil ?? ((promise: Promise<unknown>) => void promise);
  // Vite's own base middleware strips the base from `req.url` before this
  // handler runs, so routing here is base-free — but everything the document
  // hands back to the browser (client entry, request URL in the hydration
  // state) must carry it again, exactly as a production build does.
  const devBase = server.config.base || "/";
  const withDevBase = (path: string): string =>
    devBase === "/" || !path.startsWith("/") ? path : `${devBase}${path.slice(1)}`;
  const pageRequests: DevtoolsPageRequest[] = [];
  let warnedDevtoolsCollision = false;
  let warnedLlmsTxtCollision = false;
  const markdownPlans = createDevMarkdownPlanCache(server);
  // Dev-only agent traffic log, scoped to this dev server. Fed by the
  // `onCapabilityAudit` option below, which the runtime already calls for every
  // capability dispatch on every transport (HTTP, WebMCP, remote MCP, and
  // nested `invokeCapability()` composition).
  const agentTraffic = createAgentTrafficBuffer();
  const errors = createDevErrorBuffer();
  devErrors.set(server, errors);

  // A hand-written public/llms.txt and the generated one disagree about who
  // wins: Vite's publicDir middleware serves the static file in dev (before
  // this handler runs), while `pracht build` overwrites it with generated
  // content. Warn once so the divergence is not silent.
  if (options.llmsTxt && typeof server.config.publicDir === "string") {
    const publicLlmsTxt = join(server.config.publicDir, "llms.txt");
    if (existsSync(publicLlmsTxt)) {
      server.config.logger.warn(
        `[pracht] Both public/llms.txt and the pracht({ llmsTxt }) option are present. ` +
          `Dev serves the static public/llms.txt, but "pracht build" overwrites it with the ` +
          `generated content. Remove one to avoid a dev/production mismatch.`,
      );
    }
  }
  return async (req: IncomingMessage, res: ServerResponse, next: Connect.NextFunction) => {
    const url = req.url ?? "/";
    const requestUrl = new URL(url, "http://localhost");
    // This projection must remain readable when evaluating the app graph fails.
    // It reuses the devtools URL, but never imports or executes app modules.
    if (
      requestUrl.pathname === DEVTOOLS_JSON_PATH &&
      requestUrl.searchParams.get("diagnostics") === "1"
    ) {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.removeHeader("Access-Control-Allow-Origin");
      res.removeHeader("Access-Control-Allow-Credentials");
      if (req.method !== "GET" || !isLocalDiagnosticsRequest(req)) {
        res.statusCode = 403;
        res.end(JSON.stringify({ error: "Dev diagnostics require a same-origin loopback GET." }));
        return;
      }
      res.end(
        JSON.stringify({
          schema: "pracht-dev-diagnostics/v1",
          root: server.config.root,
          errors: errors.snapshot(),
          agentTraffic: agentTraffic.snapshot(),
        }),
      );
      return;
    }
    // The overlay is a browser-only surface: a `curl`, a client-side
    // navigation, or a test run used to see a 500 with nothing at all in the
    // terminal that started `pracht dev`. Remember what has already been
    // reported so the same failure is never printed twice.
    let reportedError: unknown;
    let hasReportedError = false;

    try {
      const [framework, serverMod] = await Promise.all([
        server.ssrLoadModule("@pracht/core/server"),
        server.ssrLoadModule(PRACHT_SERVER_MODULE_ID),
      ]);

      const routeMatchers = {
        app: serverMod.resolvedApp as ResolvedPrachtApp,
        apiRoutes: serverMod.apiRoutes as ResolvedApiRoute[],
        matchApiRoute: framework.matchApiRoute,
        matchAppRoute: framework.matchAppRoute,
      };

      // `/_pracht` is reserved in dev only. Production builds never see this
      // branch, so a user route at that path keeps working in production.
      if (requestUrl.pathname === DEVTOOLS_PATH || requestUrl.pathname === DEVTOOLS_JSON_PATH) {
        if (!warnedDevtoolsCollision && matchesResolvedRoute(requestUrl.pathname, routeMatchers)) {
          warnedDevtoolsCollision = true;
          server.config.logger.warn(
            `[pracht] An app route matches ${requestUrl.pathname}, which is reserved for the ` +
              `pracht devtools page in dev. The devtools page wins during development; the app ` +
              `route is only served in production builds.`,
          );
        }

        await serveDevtools(server, res, {
          pageRequests,
          live: requestUrl.searchParams.get("live") === "1",
          agentTraffic,
          apiRoutes: serverMod.apiRoutes ?? [],
          app: serverMod.resolvedApp,
          base: devBase,
          url,
          wantsJson: requestUrl.pathname === DEVTOOLS_JSON_PATH,
        });
        return;
      }

      // `/llms.txt` is served from the live app graph when the plugin's
      // `llmsTxt` option is enabled — the same content `pracht build` writes
      // to dist/client/llms.txt.
      if (
        options.llmsTxt &&
        requestUrl.pathname === LLMS_TXT_PATH &&
        BODYLESS_METHODS.has((req.method ?? "GET").toUpperCase()) &&
        typeof serverMod.generateLlmsTxt === "function"
      ) {
        if (!warnedLlmsTxtCollision && matchesResolvedRoute(LLMS_TXT_PATH, routeMatchers)) {
          warnedLlmsTxtCollision = true;
          server.config.logger.warn(
            `[pracht] An app route matches ${LLMS_TXT_PATH}, which is reserved by the ` +
              `pracht({ llmsTxt }) option. The generated llms.txt wins; disable the option ` +
              `to serve the app route instead.`,
          );
        }

        const llmsTxt: string = await serverMod.generateLlmsTxt({
          markdownFiles: options.markdownFiles
            ? (await markdownPlans.get(serverMod)).files.map((file) => file.pagePath)
            : [],
        });
        res.statusCode = 200;
        res.setHeader("content-type", "text/plain; charset=utf-8");
        // Match production: the adapters serve dist/client/llms.txt with the
        // framework's default security headers, and dev diverging from that is
        // exactly the kind of difference that only shows up after deploy.
        applyDefaultSecurityHeaders(new Headers()).forEach((value, key) => {
          res.setHeader(key, value);
        });
        res.end(llmsTxt);
        return;
      }

      // Serve `/<path>.md` for exactly the pages `pracht build` writes one
      // for: the page answers `Accept: text/markdown` through the app with a
      // cookieless request, as the build does, and only a Markdown answer is
      // served. A `public/` file of that name was already served by Vite, and
      // the build never overwrites one either.
      let markdownFileMiss = false;
      if (
        options.markdownFiles &&
        requestUrl.pathname.endsWith(".md") &&
        BODYLESS_METHODS.has((req.method ?? "GET").toUpperCase())
      ) {
        const file = findDevMarkdownFile(await markdownPlans.get(serverMod), requestUrl.pathname);
        const [rendered] = file
          ? await framework.prerenderMarkdown({
              app: serverMod.resolvedApp,
              apiRoutes: serverMod.apiRoutes,
              registry: serverMod.registry,
              paths: [file.pagePath],
            })
          : [];
        if (rendered && "source" in rendered) {
          res.statusCode = 200;
          res.setHeader("content-type", "text/markdown; charset=utf-8");
          applyDefaultSecurityHeaders(new Headers()).forEach((value, key) => {
            res.setHeader(key, value);
          });
          res.end((req.method ?? "GET").toUpperCase() === "HEAD" ? undefined : rendered.source);
          return;
        }
        // No file in the build either: the app answers (a route, or its 404)
        // rather than the dev server's bare "Cannot GET".
        markdownFileMiss = true;
      }

      if (!markdownFileMiss && shouldBypassDevSSR(requestUrl, req, routeMatchers)) {
        return next();
      }

      if (isDevNotFoundRequest(requestUrl, req, routeMatchers)) {
        return serveDevNotFound(
          server,
          res,
          next,
          url,
          requestUrl.pathname,
          routeMatchers,
          devBase,
        );
      }

      // Dev is a direct connection: forwarded headers are never trusted, and
      // Vite stripped the base off `req.url`, so the bridge puts it back for
      // the URL the app sees. `handlePrachtRequest` strips it again to match.
      const webRequest = await createWebRequest(req, res, { base: devBase, maxBodySize });
      if (webRequest instanceof Response) {
        // 413 or 400, answered as the Node adapter answers it.
        await writeWebResponse(res, webRequest);
        return;
      }
      // Dev-only: collect middleware/loader/render phase durations so the
      // browser Network panel shows them via the Server-Timing header.
      const timings: PrachtPhaseTimings = {};
      // A route that fails without an ErrorBoundary answers with the runtime's
      // plain-text fallback. That is the right answer for a production adapter
      // and the wrong one for a browser in dev, so capture the raw error here
      // and re-render it as the overlay below.
      let routeError: unknown;
      // An explicit flag rather than `routeError !== undefined`: `throw
      // undefined` and a bare `Promise.reject()` are real failures that would
      // otherwise fall through to the plain-text fallback.
      let capturedRouteError = false;
      let routeErrorContext: RouteErrorContext | undefined;
      // The factory the adapter's generated entry imports, loaded through the
      // SSR graph so an edit to it applies on the next request.
      const context = contextModuleId
        ? await createDevContext(
            server,
            contextModuleId,
            createContextArgs({ request: webRequest, req, res, waitUntil: contextWaitUntil }),
          )
        : undefined;
      const response = normalizeResponseHeaders(
        await framework.handlePrachtRequest({
          app: serverMod.resolvedApp,
          context,
          registry: serverMod.registry,
          request: webRequest,
          debugErrors: true,
          waitUntil: options.waitUntil,
          onRouteError: (error: unknown, _requestPath: string, context?: RouteErrorContext) => {
            // A failed `waitUntil()` task is not this response's failure: log
            // it, but never let it turn a rendered page into the error overlay.
            if (context?.phase === "waitUntil") {
              logDevRequestError(server, { context, error, path: requestUrl.pathname });
              return;
            }
            capturedRouteError = true;
            routeError = error;
            routeErrorContext = context;
            reportedError = error;
            hasReportedError = true;
            logDevRequestError(server, {
              context,
              error,
              path: requestUrl.pathname,
            });
          },
          onApiError: (error: unknown, _requestPath: string, context?: RouteErrorContext) => {
            if (context?.phase === "waitUntil") {
              logDevRequestError(server, { context, error, path: requestUrl.pathname });
              return;
            }
            reportedError = error;
            hasReportedError = true;
            logDevRequestError(server, {
              context,
              error,
              path: requestUrl.pathname,
            });
          },
          clientEntryUrl: withDevBase(CLIENT_BROWSER_PATH),
          islandsEntryUrl: withDevBase(ISLANDS_CLIENT_BROWSER_PATH),
          islandsBootstrapRequired: serverMod.islandsBootstrapRequired === true,
          apiRoutes: serverMod.apiRoutes,
          timings,
          onCapabilityAudit: agentTraffic.record,
        }),
      );

      if (timings.page) {
        const { page, mw, loader, render } = timings;
        // Publish immediately so a long-lived stream is visible while open.
        const pageRequest: DevtoolsPageRequest = {
          at: Date.now(),
          pattern: page.pattern,
          kind: page.kind,
          status: response.status,
          mw,
          loader,
          render,
        };
        pageRequests.unshift(pageRequest);
        if (pageRequests.length > 50) pageRequests.pop();
        // Vite can still replace the response if an HTML transform fails.
        res.once("finish", () => {
          pageRequest.status = res.statusCode;
        });
      }

      // A 404 from the runtime normally falls through to Vite (which has
      // already had its shot at static files, since this middleware is
      // installed after Vite's own). Two exceptions are served as-is: apps
      // that declare a `notFound` page get that page rendered here — same as
      // in production — and JSON 404s are typed API responses (route-state,
      // capability envelopes) that must reach the client untouched. So is the
      // server island endpoint's 404, which is `no-store` as in production.
      // So is a `.md` URL with no Markdown file: production answers it with
      // this same runtime 404, never with a static-file miss.
      const responseContentType = response.headers.get("content-type") ?? "";
      if (
        response.status === 404 &&
        !markdownFileMiss &&
        !responseContentType.includes("application/json") &&
        !routeMatchers.app?.notFound &&
        requestUrl.pathname !== SERVER_ISLAND_ENDPOINT
      ) {
        return next();
      }

      // Only transform what actually is HTML. Defaulting a missing
      // content-type to `text/html` made Vite inject its client script into
      // bodiless responses — an MCP `notifications/*` 202 came back with
      // `<script type="module" src="/@vite/client">` as its body, and so did
      // redirects.
      const contentType = response.headers.get("content-type") ?? "";

      // A Server-Sent Events response never ends, so buffering it through
      // `response.text()` below would hang the request forever — dev would
      // diverge from every production adapter, all of which stream. Pipe it
      // through untouched, and cancel the source when the client disconnects
      // so `createEventStream()` cleanup (keep-alive timers, producer loops)
      // runs in dev exactly as it does in production.
      if (response.body && isEventStreamContentType(contentType)) {
        await writeDevResponseBody(server, res, response, requestUrl.pathname);
        return;
      }

      if (
        shouldRenderDevErrorOverlay({
          capturedRouteError,
          contentType,
          exposeServerErrors: shouldExposeDevServerErrors(),
          hasErrorBoundary: routeErrorContext?.errorBoundary != null,
          status: response.status,
        })
      ) {
        const serverTiming = framework.formatServerTimingHeader(timings);
        await respondWithErrorOverlay(
          server,
          res,
          url,
          routeError,
          routeErrorContext,
          devBase,
          response.status,
          serverTiming,
        );
        return;
      }

      const serverTiming = framework.formatServerTimingHeader(timings);
      if (shouldStreamDevHtmlResponse(framework, response, contentType)) {
        await streamDevHtmlResponse(server, res, url, response, devBase, serverTiming);
        return;
      }

      // Only an HTML document is decoded to text: it is the one body this
      // middleware rewrites. Everything else — a PDF from an API route, an
      // image, a `Uint8Array` — is forwarded as bytes, because decoding it to
      // a string and re-encoding on `res.end()` silently corrupts every
      // sequence that is not valid UTF-8.
      // A server island fragment is spliced into a page that already has Vite's
      // client and its CSS; transforming it as a document would inject them
      // again inside the page body.
      if (
        contentType.includes("text/html") &&
        !response.headers.has(SERVER_ISLAND_RESPONSE_HEADER)
      ) {
        const html = await transformDevHtml(server, url, await response.text(), devBase);
        res.statusCode = response.status;
        writeNodeResponseHeaders(res, response.headers);
        // The transform changed the body length (Vite injects its client
        // script), so any length the runtime declared no longer describes it.
        res.removeHeader("content-length");
        if (serverTiming) {
          res.setHeader("Server-Timing", serverTiming);
        }
        res.end(html);
        return;
      }

      if (serverTiming) {
        res.setHeader("Server-Timing", serverTiming);
      }
      await writeDevResponseBody(server, res, response, requestUrl.pathname);
    } catch (error: unknown) {
      if (!hasReportedError || error !== reportedError) {
        logDevRequestError(server, { error, path: requestUrl.pathname });
      }
      await handleDevError(server, req, res, next, url, error, devBase);
    }
  };
}

/**
 * Write `response` through the Node bridge: backpressure, every `Set-Cookie`,
 * and the body cancelled when the client leaves, as on the Node adapter.
 */
async function writeDevResponseBody(
  server: ViteDevServer,
  res: ServerResponse,
  response: Response,
  path: string,
): Promise<void> {
  try {
    await writeWebResponse(res, response);
  } catch (streamError: unknown) {
    // The status and headers are already staged, so a failing body cannot
    // become a 500 — destroying the socket is all that is left. Without a
    // line here the developer sees a truncated download and nothing else.
    logDevRequestError(server, { error: streamError, path });
    res.destroy();
  }
}

const VITE_UPGRADE_PROTOCOLS = new Set(["vite-hmr", "vite-ping"]);
/** Listener registration methods, mapped to `[persistent method, once]`. */
const UPGRADE_LISTENER_METHODS: Record<string, ["on" | "prependListener", boolean]> = {
  addListener: ["on", false],
  on: ["on", false],
  once: ["on", true],
  prependListener: ["prependListener", false],
  prependOnceListener: ["prependListener", true],
};

/** Whether Vite's own HMR socket owns this upgrade request. */
export function isViteOwnedUpgrade(req: IncomingMessage): boolean {
  const protocol = req.headers["sec-websocket-protocol"];
  return typeof protocol === "string" && VITE_UPGRADE_PROTOCOLS.has(protocol.trim());
}

/**
 * The dev `node:http` server as an adapter's `configureServer(server)` hook
 * should see it: identical, except that its `upgrade` listeners never see
 * Vite's HMR handshakes. The production server has no HMR socket, so a hook
 * that handles every upgrade it is given (the documented WebSocket recipe
 * does) would otherwise answer Vite's handshake a second time and break HMR.
 */
export function createDevConfigureServerTarget(httpServer: Server): Server {
  return new Proxy(httpServer, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      const registration =
        typeof property === "string" && Object.hasOwn(UPGRADE_LISTENER_METHODS, property)
          ? UPGRADE_LISTENER_METHODS[property]
          : undefined;
      if (!registration) return value.bind(target);

      const [method, once] = registration;
      return (event: string | symbol, listener: (...args: unknown[]) => unknown) => {
        if (event !== "upgrade") {
          value.call(target, event, listener);
          return receiver;
        }
        // A `once` listener is consumed by the first upgrade it actually
        // sees, not by a skipped HMR handshake.
        const filtered = function (this: unknown, ...args: unknown[]) {
          if (isViteOwnedUpgrade(args[0] as IncomingMessage)) return;
          if (once) target.removeListener("upgrade", filtered);
          return listener.apply(this, args);
        };
        // EventEmitter matches `.listener` in removeListener() and reports it
        // from listeners(), so `server.off("upgrade", fn)` keeps working.
        filtered.listener = listener;
        target[method]("upgrade", filtered);
        return receiver;
      };
    },
  });
}

/**
 * Run the adapter's `configureServer(server)` export against the dev server,
 * as its generated entry does against the production one before `listen()`.
 */
export async function runDevConfigureServer(
  server: Pick<ViteDevServer, "config" | "httpServer" | "ssrLoadModule">,
  moduleId: string,
): Promise<void> {
  const httpServer = server.httpServer;
  if (!httpServer || !("on" in httpServer)) {
    server.config.logger.warn(
      `[pracht] ${JSON.stringify(moduleId)} (the adapter's configureServerFrom module) is not ` +
        `called in Vite middleware mode: there is no dev HTTP server to configure.`,
    );
    return;
  }
  const configureModule = await server.ssrLoadModule(moduleId);
  if (typeof configureModule.configureServer !== "function") {
    throw new Error(
      `[pracht] ${JSON.stringify(moduleId)} (the adapter's configureServerFrom module) must export a configureServer(server) function.`,
    );
  }
  await configureModule.configureServer(createDevConfigureServerTarget(httpServer as Server));
}

/**
 * The build's Markdown file plan, computed from the live app graph and kept
 * until a watched file changes (or the server module reloads), so a burst of
 * `.md` and llms.txt requests runs `getStaticPaths()` once. A route whose
 * module or `getStaticPaths()` throws is left out with a warning; any other
 * failure plans no files — never a dev 500 for every `.md` URL.
 */
export function createDevMarkdownPlanCache(
  server: Pick<ViteDevServer, "config" | "watcher">,
  plan: typeof planMarkdownFiles = planMarkdownFiles,
): { get(serverMod: Record<string, unknown>): Promise<MarkdownFilePlan> } {
  let cached: { plan: Promise<MarkdownFilePlan>; serverMod: unknown } | undefined;
  server.watcher?.on("all", () => {
    cached = undefined;
  });
  const warn = (message: string) => server.config.logger.warn(`[pracht] ${message}`);
  const compute = async (serverMod: Record<string, unknown>): Promise<MarkdownFilePlan> => {
    try {
      const publicDir = server.config.publicDir;
      const artifacts = await listDevArtifactPaths(server.config.plugins);
      return await plan({
        app: serverMod.resolvedApp as ResolvedPrachtApp,
        apiRoutes: serverMod.apiRoutes as ResolvedApiRoute[] | undefined,
        registry: serverMod.registry as ModuleRegistry | undefined,
        fileExists: (markdownPath) =>
          artifacts.has(decodeDevPath(markdownPath)) ||
          Boolean(publicDir && existsSync(join(publicDir, markdownPath))),
        onRouteError: (route, error) =>
          warn(
            `No .md file for route "${route.path}" in dev: ${error instanceof Error ? error.message : String(error)}`,
          ),
      });
    } catch (error) {
      warn(
        `Could not plan .md files in dev; none are served until a file changes: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { files: [], skipped: [] };
    }
  };
  return {
    get(serverMod) {
      if (cached?.serverMod !== serverMod) cached = { plan: compute(serverMod), serverMod };
      return cached.plan;
    },
  };
}

/**
 * Static files other plugins serve in dev at exact paths (content artifacts),
 * through the plugin `api.listArtifactPaths()` hook. The build sees these as
 * files already in the output.
 */
async function listDevArtifactPaths(plugins: readonly { api?: unknown }[]): Promise<Set<string>> {
  const paths = new Set<string>();
  for (const plugin of plugins) {
    const list = (
      plugin.api as { listArtifactPaths?: () => Promise<readonly string[]> } | undefined
    )?.listArtifactPaths;
    if (typeof list !== "function") continue;
    for (const path of await list()) paths.add(decodeDevPath(path));
  }
  return paths;
}

function decodeDevPath(path: string): string {
  try {
    return decodeURIComponent(path).normalize("NFC");
  } catch {
    return path;
  }
}

/** The planned file a dev request names, comparing decoded paths. */
export function findDevMarkdownFile<TFile extends { markdownPath: string }>(
  plan: { files: TFile[] },
  pathname: string,
): TFile | undefined {
  const target = decodeDevPath(pathname);
  return plan.files.find((file) => decodeDevPath(file.markdownPath) === target);
}

/**
 * Call the adapter's `createContext(args)` export the way its generated entry
 * does in production. A module without that export fails loudly here rather
 * than leaving `context` silently empty in dev only.
 */
export async function createDevContext(
  server: Pick<ViteDevServer, "ssrLoadModule">,
  moduleId: string,
  args: object,
): Promise<unknown> {
  const contextModule = await server.ssrLoadModule(moduleId);
  if (typeof contextModule.createContext !== "function") {
    throw new Error(
      `[pracht] ${JSON.stringify(moduleId)} (the adapter's createContextFrom module) must export a createContext(args) function.`,
    );
  }
  return contextModule.createContext(args);
}

/**
 * Print one line per dev-server failure, in the terminal running `pracht dev`.
 *
 * The browser overlay only reaches a document navigation. Everything else that
 * can fail — a route-state fetch during client-side navigation, `curl`, an
 * end-to-end test — used to get a 500 and no server-side trace of why.
 */
/**
 * A `throw notFound()` that reaches `onRouteError` is a routing outcome, not a
 * crash: the app simply declares no not-found page. Redirects never reach it
 * at all — the runtime returns a thrown `Response` before the error path.
 */
function shouldLogDevRequestError(error: unknown): boolean {
  return devErrorStatus(error) >= 500;
}

function devErrorStatus(error: unknown): number {
  if (
    error instanceof Error &&
    error.name === "PrachtHttpError" &&
    typeof (error as Error & { status?: unknown }).status === "number"
  ) {
    return (error as Error & { status: number }).status;
  }
  return 500;
}

function logDevRequestError(
  server: ViteDevServer,
  options: { context?: RouteErrorContext; error: unknown; path: string },
): void {
  if (!shouldLogDevRequestError(options.error)) return;

  const { error } = options;
  const file =
    describeAnnotatedUserModule(error, server.config.root) ??
    describeRouteErrorModule(options.context);
  devErrors.get(server)?.record({
    path: options.path,
    phase: options.context?.phase ?? null,
    routeId: options.context?.routeId ?? null,
    file: file ?? null,
    message: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? (error.stack ?? null) : null,
  });
  const line = formatRequestErrorLine({
    // A compile failure carries the module it could not build but no route
    // context — it happened before anything matched — so without this a route
    // file's syntax error names no file at all on a route-state poll, where
    // there is no overlay to fall back on.
    file,
    message: error instanceof Error ? error.message : String(error),
    path: options.path,
    phase: options.context?.phase,
    routeId: options.context?.routeId,
  });

  const stack = error instanceof Error ? error.stack : undefined;
  const wantsStack = shouldIncludeDevErrorStack({
    context: options.context,
    debug: Boolean(process.env?.DEBUG),
    error,
    root: server.config.root,
  });

  server.config.logger.error(wantsStack && stack ? `${line}\n${stack}` : line, {
    timestamp: true,
  });
}

/**
 * Whether the logged line should carry the stack trace.
 *
 * A failure the developer can locate — a route module, a loader, a Vite
 * transform error that names the file it could not compile — is already
 * pinpointed by the message and, for a document navigation, by the overlay.
 * Repeating the trace for every one of those (a failing route-state poll fires
 * on each navigation) buries the terminal. A failure that names no user module
 * is a framework or module-loading fault where the trace is the only clue, so
 * it always gets one; `DEBUG` opts back in for everything.
 */
export function shouldIncludeDevErrorStack(options: {
  context?: RouteErrorContext;
  debug?: boolean;
  error: unknown;
  root?: string;
}): boolean {
  if (options.debug) return true;
  return !isAttributableToUserModule(options.context, options.error, options.root);
}

function isAttributableToUserModule(
  context: RouteErrorContext | undefined,
  error: unknown,
  root: string | undefined,
): boolean {
  if (context?.rootFile || context?.routeFile || context?.loaderFile || context?.shellFile) {
    return true;
  }

  // Vite and Rollup put the offending module on the error itself, which is how
  // a syntax error in a user file arrives here: it escapes to the outer catch
  // with no route context at all, because it failed before any route matched.
  const annotatedFile = readAnnotatedFile(error);
  if (annotatedFile !== undefined) return isUserModulePath(annotatedFile, root);

  const stack = error instanceof Error ? error.stack : undefined;
  if (!stack) return false;
  return stack
    .split("\n")
    .slice(1)
    .some((frame) => {
      const match = /(?:\(|\bat\s)([^()\s]+):\d+:\d+\)?\s*$/.exec(frame.trim());
      return match ? isUserModulePath(match[1], root) : false;
    });
}

interface AnnotatedErrorLocation {
  column?: unknown;
  file?: unknown;
  line?: unknown;
}

/** The module a Vite or Rollup build error blames, when it names one. */
function readAnnotatedFile(error: unknown): string | undefined {
  const annotated = error as { id?: unknown; loc?: AnnotatedErrorLocation | null } | null;
  if (typeof annotated?.id === "string") return annotated.id;
  if (typeof annotated?.loc?.file === "string") return annotated.loc.file;
  return undefined;
}

/**
 * The annotated module as `path/to/file.tsx:line:column`, relative to the
 * project root, or `undefined` when the error blames nothing of the user's.
 */
export function describeAnnotatedUserModule(
  error: unknown,
  root: string | undefined,
): string | undefined {
  const file = readAnnotatedFile(error);
  if (file === undefined || !isUserModulePath(file, root)) return undefined;

  const rootPrefix = root ? `${root.replace(/\/$/, "")}/` : undefined;
  const label = rootPrefix && file.startsWith(rootPrefix) ? file.slice(rootPrefix.length) : file;

  const loc = (error as { loc?: AnnotatedErrorLocation | null } | null)?.loc;
  if (typeof loc?.line !== "number") return label;
  return typeof loc.column === "number"
    ? `${label}:${loc.line}:${loc.column}`
    : `${label}:${loc.line}`;
}

function isUserModulePath(candidate: string, root: string | undefined): boolean {
  const path = candidate
    .replace(/^file:\/\//, "")
    .replace(/^\/@fs/, "")
    .split("?")[0];
  if (path.includes("/node_modules/") || path.startsWith("node:")) return false;
  // Virtual modules (`\0pracht:client`, `/@vite/…`) are framework-owned.
  if (path.startsWith("\0") || path.startsWith("/@")) return false;
  // A dev-server URL for project source, e.g. `/src/routes/home.tsx`.
  if (!root) return path.startsWith("/src/");
  return path.startsWith(`${root.replace(/\/$/, "")}/`) || path.startsWith("/src/");
}

export function shouldStreamDevHtmlResponse(
  framework: { isStreamingHtmlResponse?: (response: Response) => boolean },
  response: Response,
  contentType: string,
): boolean {
  return (
    response.body !== null &&
    contentType.includes("text/html") &&
    framework.isStreamingHtmlResponse?.(response) === true
  );
}

async function streamDevHtmlResponse(
  server: ViteDevServer,
  res: ServerResponse,
  url: string,
  response: Response,
  base: string,
  serverTiming: string | undefined,
): Promise<void> {
  const reader = response.body!.getReader();
  let committed = false;
  const cancel = () => {
    if (!res.writableFinished) void reader.cancel().catch(() => undefined);
  };
  res.on("close", cancel);

  try {
    // The runtime emits the complete document prefix as one encoded chunk. It
    // includes </head>, so Vite and pracht's transformIndexHtml hooks can add
    // the dev client and route CSS before any bytes are committed; later
    // renderer/deferred chunks then pass through untouched.
    const first = await reader.read();
    const prefix = first.done ? "" : new TextDecoder().decode(first.value);
    const transformed = await transformStreamingDevHtmlPrefix(server, url, prefix, base);

    res.statusCode = response.status;
    writeNodeResponseHeaders(res, response.headers);
    res.removeHeader("content-length");
    if (serverTiming) res.setHeader("Server-Timing", serverTiming);
    committed = true;

    if (transformed.prefix) await writeDevResponseChunk(res, transformed.prefix);
    let bodyEndInjected = transformed.beforeBodyClose === "";
    const decoder = new TextDecoder();
    while (!first.done) {
      const next = await reader.read();
      if (next.done) break;
      let chunk: string | Uint8Array = next.value;
      if (!bodyEndInjected) {
        const injection = injectStreamingBodyEnd(
          decoder.decode(next.value),
          transformed.beforeBodyClose,
        );
        chunk = injection.html;
        bodyEndInjected = injection.injected;
      }
      await writeDevResponseChunk(res, chunk);
    }
    res.end();
  } catch (error) {
    if (committed || res.headersSent) {
      res.destroy(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    throw error;
  } finally {
    res.removeListener("close", cancel);
    reader.releaseLock();
  }
}

const STREAM_PREFIX_END_MARKER = '<template data-pracht-stream-prefix-end=""></template>';
const STREAM_BODY_END_MARKER = '<template data-pracht-stream-body-end=""></template>';

/**
 * Run Vite's HTML hooks against a syntactically complete document, then split
 * their output back into the prefix that can be committed now and tags that
 * belong immediately before `</body>` once the stream finishes.
 */
export async function transformStreamingDevHtmlPrefix(
  server: ViteDevServer,
  url: string,
  prefix: string,
  base: string,
): Promise<{ prefix: string; beforeBodyClose: string }> {
  const completed =
    `${prefix}${STREAM_PREFIX_END_MARKER}</div>` + `${STREAM_BODY_END_MARKER}</body></html>`;
  const transformed = await transformDevHtml(server, url, completed, base);
  const prefixEnd = transformed.indexOf(STREAM_PREFIX_END_MARKER);
  const bodyMarker = transformed.indexOf(STREAM_BODY_END_MARKER, prefixEnd);
  const bodyClose = transformed.indexOf("</body>", bodyMarker);

  if (prefixEnd < 0 || bodyMarker < 0 || bodyClose < 0) {
    throw new Error(
      "A Vite transform removed Pracht's streaming HTML markers; the document cannot be streamed safely in development.",
    );
  }

  return {
    prefix: transformed.slice(0, prefixEnd),
    beforeBodyClose: transformed.slice(bodyMarker + STREAM_BODY_END_MARKER.length, bodyClose),
  };
}

/** Insert deferred Vite `body` tags into the runtime-owned closing chunk. */
export function injectStreamingBodyEnd(
  html: string,
  beforeBodyClose: string,
): { html: string; injected: boolean } {
  const bodyClose = html.indexOf("</body>");
  if (bodyClose < 0) return { html, injected: false };
  return {
    html: `${html.slice(0, bodyClose)}${beforeBodyClose}${html.slice(bodyClose)}`,
    injected: true,
  };
}

async function writeDevResponseChunk(
  res: ServerResponse,
  chunk: string | Uint8Array,
): Promise<void> {
  if (res.destroyed || res.writableEnded || res.write(chunk)) return;
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      res.removeListener("close", onClose);
      res.removeListener("drain", onDrain);
      res.removeListener("error", onError);
    };
    const onClose = () => {
      cleanup();
      resolve();
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    res.once("close", onClose);
    res.once("drain", onDrain);
    res.once("error", onError);
  });
}

/**
 * Vite's HTML transform adds `config.base` to root-absolute asset attributes.
 * Pracht's runtime has already added it to URLs produced by `withBase()` — the
 * client entry, route-state preloads, image endpoints, and user-authored asset
 * URLs — while Vite-owned or module-graph URLs still need the transform. Hide
 * the already-based strings while the hooks run, then restore them afterward,
 * so each producer applies the deploy base exactly once.
 */
async function transformDevHtml(
  server: ViteDevServer,
  url: string,
  html: string,
  base: string,
): Promise<string> {
  if (base === "/") return server.transformIndexHtml(url, html);

  const assetUrls = protectRootAbsoluteAssetAttributes(html);

  // An external URL is inert to Vite's asset rewriting and module pre-transform.
  // A relative marker would produce a noisy failed pre-transform even though it
  // is restored before the HTML reaches the browser.
  let placeholder = "https://pracht.invalid/__PRACHT_DEV_BASE_PLACEHOLDER__/";
  while (assetUrls.html.includes(placeholder)) placeholder += "_";

  const protectedHtml = assetUrls.html.replaceAll(base, placeholder);
  const transformedHtml = await server.transformIndexHtml(url, protectedHtml);
  return assetUrls.restore(transformedHtml.replaceAll(placeholder, base));
}

const HTML_ASSET_URL_ATTRIBUTE_RE =
  /(\s(?:src|href|xlink:href|data|srcset|imagesrcset|poster|content)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;

/**
 * Runtime-rendered root-absolute asset URLs have already reached their final
 * public meaning: raw `/logo.svg` deliberately stays at the origin root,
 * while `withBase("/logo.svg")` is already under the deploy base. Vite's dev
 * HTML pass prefixes both, unlike production SSR, so hide complete attribute
 * values behind inert external URLs until that pass finishes.
 */
function protectRootAbsoluteAssetAttributes(html: string): {
  html: string;
  restore: (transformedHtml: string) => string;
} {
  let markerPrefix = "https://pracht.invalid/__PRACHT_DEV_ASSET_PLACEHOLDER__/";
  while (html.includes(markerPrefix)) markerPrefix += "_";

  const replacements: Array<{ marker: string; value: string }> = [];
  const protectedHtml = html.replace(
    HTML_ASSET_URL_ATTRIBUTE_RE,
    (match, prefix: string, doubleQuoted?: string, singleQuoted?: string, unquoted?: string) => {
      const value = doubleQuoted ?? singleQuoted ?? unquoted ?? "";
      const isSrcset = /(?:srcset)\s*=\s*$/i.test(prefix);
      const isRootAbsolute = isSrcset
        ? /(?:^|,)\s*\/(?!\/)/.test(value)
        : /^\s*\/(?!\/)/.test(value);
      if (!isRootAbsolute) return match;

      const marker = `${markerPrefix}${replacements.length}`;
      replacements.push({ marker, value });
      if (doubleQuoted !== undefined) return `${prefix}"${marker}"`;
      if (singleQuoted !== undefined) return `${prefix}'${marker}'`;
      return `${prefix}${marker}`;
    },
  );

  return {
    html: protectedHtml,
    restore(transformedHtml) {
      let restoredHtml = transformedHtml;
      for (const { marker, value } of replacements) {
        restoredHtml = restoredHtml.replaceAll(marker, value);
      }
      return restoredHtml;
    },
  };
}

/**
 * Build the development equivalent of the production CSS manifest for the
 * current route. Vite turns CSS imports into client-side style injection by
 * default; resolving the same imports through the active server environment
 * graphs lets pracht put real stylesheet links in the initial document and
 * avoid a first-paint FOUC.
 */
export async function createDevCssManifest(
  server: ViteDevServer,
  options: {
    app: ResolvedPrachtApp;
    matchAppRoute: (
      app: ResolvedPrachtApp,
      pathname: string,
    ) => { route: ResolvedRoute } | undefined;
    pathname: string | null;
    registry: ModuleRegistry;
    streaming?: boolean;
    route?: ResolvedRoute | null;
  },
): Promise<Record<string, string[]>> {
  const route = Object.hasOwn(options, "route")
    ? options.route
    : options.pathname === null
      ? undefined
      : (options.matchAppRoute(options.app, options.pathname)?.route ?? options.app.notFound);
  if (!route) return {};

  const manifest: Record<string, string[]> = {};
  const modules = [
    ...(route.shellFile
      ? [{ file: route.shellFile, registry: options.registry.shellModules }]
      : []),
    { file: route.file, registry: options.registry.routeModules },
  ];

  const results = await Promise.all(
    modules.map(async ({ file, registry }) => {
      if (!registry) return { file, urls: [] };
      const moduleKey = findRegistryModuleKey(registry, file);
      if (!moduleKey) return { file, urls: [] };

      // Adapters can name their server environment (for example, Cloudflare
      // does), so inspect every graph instead of assuming `ssr`.
      const entries = await Promise.all(
        Object.values(server.environments).map((environment) =>
          environment.moduleGraph.getModuleByUrl(moduleKey),
        ),
      );
      const urls = [...new Set(entries.flatMap((entry) => collectDevCssUrls(entry)))];
      return { file, urls };
    }),
  );

  for (const { file, urls } of results) {
    if (urls.length > 0) manifest[file] = urls;
  }

  // Islands need no separate walk here. In development a rendered island is a
  // static import of the route or shell that placed it, so the graph walk
  // above already reaches its CSS — and only for the islands the page uses.
  // Production has to resolve islands separately because each island is its
  // own client entry, outside the route and shell chunks.

  return manifest;
}

function findRegistryModuleKey(
  modules: Record<string, () => Promise<unknown>> | undefined,
  file: string,
): string | undefined {
  if (!modules) return undefined;
  if (file in modules) return file;

  const suffix = `/${file
    .split("?")[0]
    .replace(/\\/g, "/")
    .replace(/^\.?\//, "")}`;
  return Object.keys(modules).find((key) => key.split("?")[0].replace(/\\/g, "/").endsWith(suffix));
}

export function collectDevCssUrls(entry: EnvironmentModuleNode | undefined): string[] {
  if (!entry) return [];

  const urls = new Set<string>();
  const visited = new Set<EnvironmentModuleNode>();
  const pending = [entry];

  while (pending.length > 0) {
    const module = pending.pop()!;
    if (visited.has(module)) continue;
    visited.add(module);

    // SSR transforms CSS imports into JavaScript modules, so Vite can label
    // these nodes as `js`. The URL remains the reliable signal for CSS and
    // preprocessor requests; asset/string queries are intentionally excluded.
    if (
      (module.type === "css" || CSS_MODULE_URL_RE.test(module.url)) &&
      !/[?&](?:inline|raw|url)(?:[=&]|$)/.test(module.url)
    ) {
      urls.add(module.url);
    }
    pending.push(...[...module.importedModules].reverse());
  }

  return [...urls];
}

export function injectDevCssLinks(
  html: string,
  manifest: Record<string, string[]>,
  base = "/",
): string {
  if (!html.includes("</head>")) return html;

  const urls = [
    ...new Set(
      Object.values(manifest)
        .flat()
        .map((url) => (base === "/" || !url.startsWith("/") ? url : `${base}${url.slice(1)}`)),
    ),
  ];
  // With `client.islandsNavigation` the document carries `#pracht-nav`, and a
  // page swap replaces only the head nodes marked as the server's: route
  // stylesheets are, so they follow the page as in a production build.
  const owned = html.includes('id="pracht-nav"') ? " data-pracht-owned" : "";
  const tags = urls
    .map((url) => escapeHtmlAttribute(url))
    .filter((escapedUrl) => !html.includes(`href="${escapedUrl}"`))
    .map((escapedUrl) => `<link${owned} rel="stylesheet" href="${escapedUrl}">`);
  if (tags.length === 0) return html;

  return html.replace("</head>", `    ${tags.join("\n    ")}\n  </head>`);
}

export async function injectDevCssForPath(
  server: ViteDevServer,
  path: string,
  html: string,
  options: { basePathRetained?: boolean } = {},
): Promise<string> {
  const context = await resolveDevCssContextForPath(server, path, options);
  const manifest = await createDevCssManifest(server, context);
  return injectDevCssLinks(html, manifest, server.config.base || "/");
}

async function resolveDevCssContextForPath(
  server: ViteDevServer,
  path: string,
  options: { basePathRetained?: boolean } = {},
): Promise<Parameters<typeof createDevCssManifest>[1]> {
  // `virtual:pracht/dev-metadata`, not `virtual:pracht/server`: the adapter's
  // server entry can import worker-only modules that Vite's Node SSR
  // environment cannot evaluate. It exports the app graph and the module
  // registry and nothing else -- no `cssManifest`, no entry urls -- so name it
  // for what it is rather than reaching for a field that is always undefined.
  const [framework, devMetadata] = await Promise.all([
    server.ssrLoadModule("@pracht/core/server"),
    server.ssrLoadModule(PRACHT_DEV_MODULE_ID),
  ]);
  const publicPathname = new URL(path, "http://localhost").pathname;
  // Vite strips its base before the normal dev SSR middleware runs, but an
  // adapter-owned server receives the original browser path because this CSS
  // middleware is registered before Vite's base middleware. Match both paths
  // against the same base-free route manifest. `null` deliberately suppresses
  // not-found CSS for adapter HTML responses outside this app's base.
  const pathname = options.basePathRetained ? framework.stripBase(publicPathname) : publicPathname;
  const route =
    pathname === null
      ? null
      : (framework.matchAppRoute(devMetadata.resolvedApp, pathname)?.route ??
        devMetadata.resolvedApp.notFound ??
        null);
  return {
    app: devMetadata.resolvedApp,
    matchAppRoute: framework.matchAppRoute,
    pathname,
    registry: devMetadata.registry,
    route,
    streaming: route?.streaming === true,
  };
}

/**
 * Adapter-owned dev servers (for example Cloudflare's worker runtime) bypass
 * Vite's HTML transform hooks. Install this before the adapter middleware so
 * document responses still receive the same parser-blocking stylesheet links.
 */
export function createDevCssInjectionMiddleware(server: ViteDevServer): Connect.NextHandleFunction {
  let warned = false;
  let warnedInjectionFailure = false;
  return (req: IncomingMessage, res: ServerResponse, next: Connect.NextFunction) => {
    const method = (req.method ?? "GET").toUpperCase();
    const accept = readRequestHeader(req.headers.accept).toLowerCase();
    if (method !== "GET" || !accept.includes("text/html")) {
      next();
      return;
    }

    // Resolve the route before the adapter begins its request. Remote dev
    // runtimes can serialize module-runner work while a response is open. CSS
    // traversal itself waits until res.end(), after that runtime has populated
    // its environment graph with the matched route and shell.
    const contextPromise = resolveDevCssContextForPath(server, req.url ?? "/", {
      basePathRetained: true,
    }).catch((error) => {
      if (!warned) {
        warned = true;
        server.config.logger.warn(
          `[pracht] Could not discover development stylesheets: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return null;
    });
    const chunks: Buffer[] = [];
    let buffered = 0;
    // `pending` until the response reveals its content type. Only an HTML
    // document is rewritten; anything else — a JSON API answer, an image, a
    // download — is handed straight back to Node so it keeps its
    // `content-length` and its backpressure signal.
    let mode: "pending" | "buffer" | "passthrough" = "pending";
    const originalWrite = res.write.bind(res);
    const originalEnd = res.end.bind(res);
    const originalWriteHead = res.writeHead.bind(res);

    const releasePatches = (): void => {
      res.write = originalWrite as typeof res.write;
      res.end = originalEnd as typeof res.end;
      res.writeHead = originalWriteHead as typeof res.writeHead;
    };

    const decide = (writeHeadArgs?: unknown[]): "buffer" | "passthrough" => {
      if (mode === "pending") {
        const contentType =
          readWriteHeadHeader(writeHeadArgs, "content-type") ?? res.getHeader("content-type");
        mode = isHtmlContentType(contentType) ? "buffer" : "passthrough";
        if (mode === "passthrough") releasePatches();
        // Injected links change the body length, so a declared one would now
        // be a lie. Only an HTML response pays that cost.
        else res.removeHeader("content-length");
      }
      return mode;
    };

    // Beyond this the response is no longer a document worth holding in
    // memory: flush what was collected and stop interfering.
    const spillToPassthrough = (): void => {
      mode = "passthrough";
      releasePatches();
      for (const chunk of chunks) originalWrite(chunk);
      chunks.length = 0;
      buffered = 0;
    };

    let streamingFlush: Promise<void> | undefined;
    const flushStreamingPrefix = (): void => {
      if (streamingFlush || mode !== "buffer") return;
      streamingFlush = (async () => {
        const context = await contextPromise;
        if (!context?.streaming || mode !== "buffer") return;
        if (!Buffer.concat(chunks).includes("</head>")) return;
        const manifest = await createDevCssManifest(server, context);
        if (mode !== "buffer") return;
        const html = injectDevCssLinks(
          Buffer.concat(chunks).toString("utf-8"),
          manifest,
          server.config.base || "/",
        );
        chunks.length = 0;
        buffered = 0;
        mode = "passthrough";
        releasePatches();
        originalWrite(html);
      })()
        .catch((error) => {
          server.config.logger.error(
            `[pracht] Could not inject streaming development stylesheets: ${String(error)}`,
          );
          if (mode === "buffer") spillToPassthrough();
        })
        .finally(() => {
          streamingFlush = undefined;
        });
    };

    res.writeHead = ((statusCode: number, ...args: unknown[]) => {
      if (decide(args) === "passthrough") {
        return Reflect.apply(originalWriteHead, res, [statusCode, ...args]);
      }
      return Reflect.apply(originalWriteHead, res, [
        statusCode,
        ...args.map(stripContentLengthHeader),
      ]);
    }) as typeof res.writeHead;

    res.write = ((chunk: unknown, encodingOrCallback?: unknown, callback?: unknown) => {
      if (decide() === "passthrough") {
        return originalWrite(chunk as never, encodingOrCallback as never, callback as never);
      }
      const done = readNodeWriteCallback(encodingOrCallback, callback);
      const buffer = toBuffer(chunk, encodingOrCallback);
      if (buffered + buffer.length > MAX_DEV_CSS_BUFFER_BYTES) {
        spillToPassthrough();
        return originalWrite(buffer, done as never);
      }
      chunks.push(buffer);
      buffered += buffer.length;
      flushStreamingPrefix();
      done?.();
      return true;
    }) as typeof res.write;

    res.end = ((chunk?: unknown, encodingOrCallback?: unknown, callback?: unknown) => {
      if (decide() === "passthrough") {
        return originalEnd(chunk as never, encodingOrCallback as never, callback as never);
      }
      if (chunk != null) chunks.push(toBuffer(chunk, encodingOrCallback));
      const done = readNodeWriteCallback(encodingOrCallback, callback);

      void (async () => {
        await streamingFlush;
        if (mode === "passthrough") {
          originalEnd(undefined, done);
          return;
        }
        const body = Buffer.concat(chunks);
        try {
          const context = await contextPromise;
          const manifest = context ? await createDevCssManifest(server, context) : null;
          const html = manifest
            ? injectDevCssLinks(body.toString("utf-8"), manifest, server.config.base || "/")
            : body.toString("utf-8");
          originalEnd(html, done);
        } catch (error) {
          // The document still has to reach the browser, but a silent catch
          // here is how an app ends up mysteriously unstyled in dev.
          if (!warnedInjectionFailure) {
            warnedInjectionFailure = true;
            server.config.logger.error(
              `[pracht] Could not inject development stylesheets: ${
                error instanceof Error ? error.message : String(error)
              }`,
              { timestamp: true },
            );
          }
          originalEnd(body, done);
        }
      })();

      return res;
    }) as typeof res.end;

    next();
  };
}

function isHtmlContentType(value: unknown): boolean {
  return String(value ?? "")
    .toLowerCase()
    .includes("text/html");
}

/** Read a header out of the `writeHead(status[, statusMessage][, headers])` tail. */
function readWriteHeadHeader(args: unknown[] | undefined, name: string): string | undefined {
  if (!args) return undefined;
  for (const arg of args) {
    if (Array.isArray(arg)) {
      for (let index = 0; index < arg.length; index += 2) {
        if (String(arg[index]).toLowerCase() === name) return String(arg[index + 1]);
      }
    } else if (arg && typeof arg === "object") {
      for (const [key, value] of Object.entries(arg)) {
        if (key.toLowerCase() === name) return String(value);
      }
    }
  }
  return undefined;
}

function readNodeWriteCallback(
  encodingOrCallback: unknown,
  callback: unknown,
): (() => void) | undefined {
  if (typeof encodingOrCallback === "function") return encodingOrCallback as () => void;
  if (typeof callback === "function") return callback as () => void;
  return undefined;
}

function toBuffer(chunk: unknown, encoding: unknown): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) return Buffer.from(chunk);
  return Buffer.from(
    String(chunk),
    typeof encoding === "string" ? (encoding as BufferEncoding) : undefined,
  );
}

function stripContentLengthHeader(value: unknown): unknown {
  if (Array.isArray(value)) {
    const headers: unknown[] = [];
    for (let index = 0; index < value.length; index += 2) {
      if (String(value[index]).toLowerCase() !== "content-length") {
        headers.push(value[index], value[index + 1]);
      }
    }
    return headers;
  }

  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).filter(([name]) => name.toLowerCase() !== "content-length"),
    );
  }

  return value;
}

function escapeHtmlAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Serve the dev-only `/_pracht` devtools page (or `/_pracht.json`) built from
 * the same resolved app graph that `pracht inspect` reports.
 */
async function serveDevtools(
  server: ViteDevServer,
  res: ServerResponse,
  options: {
    agentTraffic: AgentTrafficBuffer;
    pageRequests: DevtoolsPageRequest[];
    live: boolean;
    apiRoutes: ResolvedApiRoute[];
    app: ResolvedPrachtApp;
    base: string;
    url: string;
    wantsJson: boolean;
  },
): Promise<void> {
  const devtools = await server.ssrLoadModule("@pracht/core/devtools");
  // Manifest capability paths are relative to the app file (e.g.
  // `./capabilities/notes-search.ts`), which a bare ssrLoadModule resolves
  // against the Vite root and fails to find. Resolve through the virtual
  // server module's registry first (matching `pracht inspect`), falling back
  // to a direct load for absolute/root-relative paths.
  const serverModule = (await server.ssrLoadModule(PRACHT_SERVER_MODULE_ID)) as {
    registry?: {
      capabilityModules?: Record<string, () => Promise<unknown>>;
      dataModules?: Record<string, () => Promise<unknown>>;
      middlewareModules?: Record<string, () => Promise<unknown>>;
    };
  };
  const capabilityModules = serverModule.registry?.capabilityModules;
  const middlewareModules = serverModule.registry?.middlewareModules;
  const graph = await devtools.buildAppGraph({
    apiRoutes: options.apiRoutes,
    app: options.app,
    loadModule: async (file: string) => {
      const viaRegistry = await resolveRegistryModule<Record<string, unknown>>(
        capabilityModules,
        file,
      );
      return viaRegistry ?? server.ssrLoadModule(file);
    },
    loadSetupModule: async (file: string) => {
      const viaRegistry = await resolveRegistryModule<Record<string, unknown>>(
        middlewareModules,
        file,
      );
      return viaRegistry ?? server.ssrLoadModule(file);
    },
    verifyMcpTokenVerifier: async () => {
      const auth = options.app.agents?.mcp?.auth;
      if (!auth) return;
      const frameworkServer = await server.ssrLoadModule("@pracht/core/server");
      await frameworkServer.loadMcpTokenVerifier(auth, serverModule.registry ?? {});
    },
    readSource: (file: string) => readFileSync(resolve(server.config.root, `.${file}`), "utf-8"),
  });

  // `agentTraffic` is deliberately not part of `buildAppGraph()`: the graph is
  // the static shape of the app and is shared byte-for-byte with `pracht
  // inspect --json`, while traffic is live dev-server state. Merged only here.
  const agentTraffic = options.agentTraffic.snapshot();
  const { pageRequests, live } = options;
  res.setHeader("cache-control", "no-store");

  if (options.wantsJson) {
    res.statusCode = 200;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ ...graph, agentTraffic, pageRequests }, null, 2));
    return;
  }

  let html = devtools.buildDevtoolsHtml(graph, {
    agentTraffic,
    pageRequests,
    live,
    base: options.base,
  });
  html = await server.transformIndexHtml(options.url, html);
  res.statusCode = 200;
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.end(html);
}

/**
 * True when a dev response should be replaced by the error overlay.
 *
 * The runtime only falls back to `text/plain` for a page render when neither
 * the route nor its shell declares an ErrorBoundary. When one does, the
 * response is the app's own error UI (`text/html`) and dev must leave it
 * alone. Route-state and capability failures are JSON and belong to the
 * client router, not to a human reading a document.
 */
export function shouldRenderDevErrorOverlay(options: {
  capturedRouteError: boolean;
  contentType: string;
  /**
   * Mirror of the runtime's `shouldExposeServerErrors()` verdict. `onRouteError`
   * fires with the raw error regardless of `debugErrors`, so without this the
   * overlay would print the stack trace and filesystem paths that the runtime
   * had just refused to put in the response body under `NODE_ENV=production`.
   */
  exposeServerErrors: boolean;
  /** The runtime found a route or shell ErrorBoundary for this failure. */
  hasErrorBoundary: boolean;
  status: number;
}): boolean {
  return (
    options.capturedRouteError &&
    options.exposeServerErrors &&
    !options.hasErrorBoundary &&
    options.status >= 500 &&
    options.contentType.toLowerCase().startsWith("text/plain")
  );
}

/**
 * The dev middleware passes `debugErrors: true` unconditionally, but the
 * runtime refuses to honor it when `NODE_ENV === "production"` (see
 * `shouldExposeServerErrors` in @pracht/core) — a dev server started inside a
 * container that exports `NODE_ENV=production` must not answer with internals.
 * The overlay is built from the raw error rather than from the runtime's
 * already-redacted body, so it has to repeat that check.
 */
function shouldExposeDevServerErrors(): boolean {
  return (typeof process !== "undefined" ? process.env?.NODE_ENV : undefined) !== "production";
}

/**
 * Render a failed page render as the dev error overlay.
 *
 * `handlePrachtRequest` answers a render/loader/middleware failure with the
 * runtime's plain-text fallback whenever no ErrorBoundary claims it. In a
 * production adapter that is correct — a browser is not the audience. In dev
 * the browser *is* the audience, and the fallback is at its worst exactly when
 * it matters most: a compiler diagnostic arrives colourized for a terminal, so
 * `text/plain` renders every escape sequence literally.
 */
async function respondWithErrorOverlay(
  server: ViteDevServer,
  res: ServerResponse,
  url: string,
  error: unknown,
  context: RouteErrorContext | undefined,
  base: string,
  status: number,
  serverTiming: string,
): Promise<void> {
  if (finishAlreadySentResponse(res)) return;
  discardPendingResponseHeaders(res);

  if (error instanceof Error) {
    server.ssrFixStacktrace(error);
  }

  const { buildErrorOverlayHtml } = await server.ssrLoadModule("@pracht/core/error-overlay");
  let html = buildErrorOverlayHtml({
    message: error instanceof Error ? error.message : String(error),
    name: error instanceof Error ? error.name : undefined,
    stack: error instanceof Error ? error.stack : undefined,
    status,
    routeId: context?.routeId,
    file: context?.rootFile ?? context?.routeFile,
    loaderFile: context?.loaderFile,
    shellFile: context?.shellFile,
    phase: context?.phase,
    root: server.config.root,
    base,
  });
  html = await server.transformIndexHtml(url, html);
  res.statusCode = status;
  res.setHeader("content-type", "text/html; charset=utf-8");
  // The runtime response this replaces carried the framework's default
  // security headers. Dropping them here would make dev the one surface that
  // answers a 500 without them.
  applyDefaultSecurityHeaders(new Headers()).forEach((value, key) => {
    res.setHeader(key, value);
  });
  if (serverTiming) {
    res.setHeader("Server-Timing", serverTiming);
  }
  res.end(html);
}

/**
 * True when the response has already reached the wire, so no error page can
 * replace it. Writing a second status line throws `ERR_HTTP_HEADERS_SENT`,
 * which would then be the error the developer sees instead of the real one —
 * a failure *after* `res.end()` (a rejected body stream, a late throw) is
 * exactly when that happens.
 */
/**
 * Headers that describe the body being abandoned. A `content-length` measuring
 * the response the error replaced would truncate the error page written in its
 * place, and a stale `content-type`/`content-encoding` would have the browser
 * decode HTML as something else.
 */
const ABANDONED_BODY_HEADERS = new Set([
  "content-disposition",
  "content-encoding",
  "content-length",
  "content-type",
  "transfer-encoding",
]);

/**
 * Drop the headers that described the response being replaced, and only those.
 * Everything else staged on `res` belongs to a different concern — Vite's cors
 * middleware has already put `access-control-allow-origin` there, and clearing
 * it would turn a cross-origin 500 into a CORS failure with no overlay to read.
 */
function discardPendingResponseHeaders(res: ServerResponse): void {
  for (const name of res.getHeaderNames()) {
    if (ABANDONED_BODY_HEADERS.has(name.toLowerCase())) res.removeHeader(name);
  }
}

function finishAlreadySentResponse(res: ServerResponse): boolean {
  if (!res.headersSent && !res.writableEnded) return false;
  if (!res.writableEnded && !res.destroyed) res.end();
  return true;
}

async function handleDevError(
  server: ViteDevServer,
  req: IncomingMessage,
  res: ServerResponse,
  next: Connect.NextFunction,
  url: string,
  error: unknown,
  base: string,
): Promise<void> {
  if (finishAlreadySentResponse(res)) return;
  discardPendingResponseHeaders(res);

  if (error instanceof Error) {
    server.ssrFixStacktrace(error);
  }

  const isRouteState = req.headers["x-pracht-route-state-request"] === "1";
  if (isRouteState) {
    res.statusCode = 500;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.end(
      JSON.stringify({
        error: {
          message: error instanceof Error ? error.message : String(error),
          name: error instanceof Error ? error.name : "Error",
          status: 500,
        },
      }),
    );
    return;
  }

  try {
    const { buildErrorOverlayHtml } = await server.ssrLoadModule("@pracht/core/error-overlay");
    let html = buildErrorOverlayHtml({
      message: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
      root: server.config.root,
      base,
    });
    html = await server.transformIndexHtml(url, html);
    res.statusCode = 500;
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(html);
  } catch {
    next(error);
  }
}

/**
 * True when a GET/HEAD document request matches no page route and no API
 * route — the dev middleware then serves the rich dev-only 404 page instead
 * of falling through to Vite. Route-state (JSON) requests and non-document
 * fetches keep their existing 404 behavior.
 *
 * Apps that declare a `notFound` page own their 404s: dev renders that page
 * (exactly as production does) rather than the framework's route table.
 */
export function isDevNotFoundRequest(
  requestUrl: URL | string,
  req: Pick<IncomingMessage, "headers" | "method">,
  options: {
    app?: ResolvedPrachtApp;
    apiRoutes?: ResolvedApiRoute[];
    matchApiRoute?: (routes: ResolvedApiRoute[], pathname: string) => unknown;
    matchAppRoute?: (app: ResolvedPrachtApp, pathname: string) => unknown;
  } = {},
): boolean {
  const url = typeof requestUrl === "string" ? new URL(requestUrl, "http://localhost") : requestUrl;

  if (options.app?.notFound) {
    return false;
  }

  if (isRouteStateRequest(url, req)) {
    return false;
  }

  const method = (req.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return false;
  }

  const accept = readRequestHeader(req.headers.accept).toLowerCase();
  if (!accept.includes("text/html") && !accept.includes("application/xhtml+xml")) {
    return false;
  }

  return !matchesResolvedRoute(url.pathname, options);
}

async function serveDevNotFound(
  server: ViteDevServer,
  res: ServerResponse,
  next: Connect.NextFunction,
  url: string,
  pathname: string,
  options: { app: ResolvedPrachtApp; apiRoutes: ResolvedApiRoute[] },
  base: string,
): Promise<void> {
  try {
    const { buildDevNotFoundHtml } = await server.ssrLoadModule("@pracht/core/dev-404");
    let html = buildDevNotFoundHtml({
      apiRoutes: options.apiRoutes.map((route) => ({ path: route.path })),
      base,
      requestedPath: pathname,
      routes: options.app.routes.map((route) => ({
        path: route.path,
        render: route.render ?? null,
      })),
    });
    html = await server.transformIndexHtml(url, html);
    res.statusCode = 404;
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(html);
  } catch {
    next();
  }
}

export function shouldBypassDevSSR(
  requestUrl: URL | string,
  req: Pick<IncomingMessage, "headers" | "method">,
  options: {
    app?: ResolvedPrachtApp;
    apiRoutes?: ResolvedApiRoute[];
    matchApiRoute?: (routes: ResolvedApiRoute[], pathname: string) => unknown;
    matchAppRoute?: (app: ResolvedPrachtApp, pathname: string) => unknown;
  } = {},
): boolean {
  const url = typeof requestUrl === "string" ? new URL(requestUrl, "http://localhost") : requestUrl;
  const pathname = url.pathname;

  if (isReservedDevPath(pathname)) {
    return true;
  }

  if (isRouteStateRequest(url, req)) {
    return false;
  }

  const isApiRequest = pathname === "/api" || pathname.startsWith("/api/");
  if (isApiRequest) {
    return false;
  }

  const method = (req.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return false;
  }

  const fetchDest = readRequestHeader(req.headers["sec-fetch-dest"]).toLowerCase();
  const hasRouteMatch = matchesResolvedRoute(pathname, options);

  if (hasRouteMatch && !NON_DOCUMENT_FETCH_DESTINATIONS.has(fetchDest)) {
    return false;
  }

  if (NON_DOCUMENT_FETCH_DESTINATIONS.has(fetchDest)) {
    return true;
  }

  const accept = readRequestHeader(req.headers.accept).toLowerCase();
  if (accept.includes("text/html") || accept.includes("application/xhtml+xml")) {
    return false;
  }

  return hasKnownAssetExtension(pathname);
}

function matchesResolvedRoute(
  pathname: string,
  options: {
    app?: ResolvedPrachtApp;
    apiRoutes?: ResolvedApiRoute[];
    matchApiRoute?: (routes: ResolvedApiRoute[], pathname: string) => unknown;
    matchAppRoute?: (app: ResolvedPrachtApp, pathname: string) => unknown;
  },
): boolean {
  if (options.app && options.matchAppRoute && options.matchAppRoute(options.app, pathname)) {
    return true;
  }

  if (
    options.apiRoutes?.length &&
    options.matchApiRoute &&
    options.matchApiRoute(options.apiRoutes, pathname)
  ) {
    return true;
  }

  return false;
}

function isRouteStateRequest(url: URL, req: Pick<IncomingMessage, "headers" | "method">): boolean {
  return (
    req.headers["x-pracht-route-state-request"] === "1" || url.searchParams.get("_data") === "1"
  );
}

function readRequestHeader(value: string | string[] | undefined): string {
  if (Array.isArray(value)) {
    return value.join(", ");
  }

  return value ?? "";
}

function hasKnownAssetExtension(pathname: string): boolean {
  // The production adapters' content-type table names every static asset
  // kind; an `.html` URL is a document the app may still answer.
  const contentType = staticContentType(pathname, null);
  return contentType !== null && !contentType.startsWith("text/html");
}

function isReservedDevPath(pathname: string): boolean {
  return (
    pathname === CLIENT_BROWSER_PATH ||
    pathname === ISLANDS_CLIENT_BROWSER_PATH ||
    pathname === SERVER_ISLANDS_CLIENT_BROWSER_PATH ||
    pathname === DEV_PAGE_TOOLS_BROWSER_PATH ||
    pathname === "/@vite/client" ||
    pathname === "/@react-refresh" ||
    pathname.startsWith("/@vite/") ||
    pathname.startsWith("/@id/") ||
    pathname.startsWith("/@fs/") ||
    pathname.startsWith("/__vite_")
  );
}

const NON_DOCUMENT_FETCH_DESTINATIONS = new Set([
  "audio",
  "embed",
  "font",
  "image",
  "manifest",
  "object",
  "paintworklet",
  "report",
  "script",
  "serviceworker",
  "sharedworker",
  "style",
  "track",
  "video",
  "worker",
]);
