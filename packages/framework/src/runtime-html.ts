import { collectFontHeadFragments } from "./font.ts";
import { escapeHtml } from "./html-escape.ts";
import {
  ISLANDS_NAVIGATION_DATA_ID,
  ISLANDS_NAVIGATION_OWNED_ATTRIBUTE,
} from "./islands-shared.ts";
import { HYDRATION_STATE_ELEMENT_ID } from "./runtime-constants.ts";
import { applyHeaders, applySecurityAndRouteHeaders, ownResponse } from "./runtime-headers.ts";
import type { PrachtHydrationState } from "./runtime-hooks.ts";
import {
  getServiceWorkerRegisterEntryUrl,
  getServiceWorkerVersion,
  SERVICE_WORKER_VERSION_META,
} from "./runtime-service-worker.ts";
import { encodeRouteData } from "./route-data-codec.ts";
import type { SpeculationRulesDocument } from "./runtime-speculation.ts";
import { escapeScriptChildren } from "./script-escape.ts";
import type { HeadMetadata } from "./types.ts";

// `client.richData` (see route-data-codec.ts). Declared in this module rather
// than imported: Rolldown folds the condition only within a module, so an
// imported flag would keep the codec chunk in every multi-chunk build.
declare const __PRACHT_RICH_DATA__: boolean | undefined;
const RICH_ROUTE_DATA =
  typeof __PRACHT_RICH_DATA__ !== "undefined" && __PRACHT_RICH_DATA__ === true;

export { escapeHtml, escapeScriptChildren };

export function serializeJsonForHtml(value: unknown): string {
  return escapeScriptText(JSON.stringify(value) ?? "null");
}

export function escapeScriptText(value: string): string {
  return value
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

const SAFE_ATTRIBUTE_NAME_RE = /^[A-Za-z_:][A-Za-z0-9:._-]*$/;
const GLOBAL_HEAD_ATTRIBUTE_PREFIXES = ["data-", "aria-"];
const META_ATTRIBUTES = new Set([
  "charset",
  "content",
  "http-equiv",
  "itemprop",
  "media",
  "name",
  "property",
]);
const LINK_ATTRIBUTES = new Set([
  "as",
  "blocking",
  "color",
  "crossorigin",
  "disabled",
  "fetchpriority",
  "href",
  "hreflang",
  "imagesizes",
  "imagesrcset",
  "integrity",
  "media",
  "referrerpolicy",
  "rel",
  "sizes",
  "title",
  "type",
]);
const SCRIPT_ATTRIBUTES = new Set([
  "async",
  "blocking",
  "class",
  "crossorigin",
  "defer",
  "fetchpriority",
  "id",
  "integrity",
  "nomodule",
  "nonce",
  "referrerpolicy",
  "src",
  "type",
]);

function renderAttributes(
  attributes: Record<string, string | undefined>,
  allowedAttributes: ReadonlySet<string>,
): string {
  return Object.entries(attributes)
    .filter(([key, value]) => isAllowedHeadAttribute(key, value, allowedAttributes))
    .map(([key, value]) => `${key}="${escapeHtml(value ?? "")}"`)
    .join(" ");
}

function isAllowedHeadAttribute(
  key: string,
  value: string | undefined,
  allowedAttributes: ReadonlySet<string>,
): boolean {
  if (key === "children" || typeof value === "undefined" || !SAFE_ATTRIBUTE_NAME_RE.test(key)) {
    return false;
  }
  const normalized = key.toLowerCase();
  if (normalized.startsWith("on")) return false;
  return (
    allowedAttributes.has(normalized) ||
    GLOBAL_HEAD_ATTRIBUTE_PREFIXES.some((prefix) => normalized.startsWith(prefix))
  );
}

export interface HtmlDocumentOptions {
  head: HeadMetadata;
  body: string;
  /**
   * Omitted for islands-mode and hydration-none routes: no state script and
   * no entry script are injected unless `clientEntryUrl` is set explicitly
   * (islands routes pass the islands bootstrap URL here).
   */
  hydrationState?: PrachtHydrationState;
  clientEntryUrl?: string;
  /** Let the streamed client runtime execute as soon as it is fetched. */
  clientEntryAsync?: boolean;
  /** Keep the client entry after streamed boundary content and in-place scripts. */
  clientEntryAtEnd?: boolean;
  /** Internal inline bootstrap emitted after state and before the client entry. */
  inlineBootstrapScript?: { source: string; nonce?: string };
  /** Ordered route CSS assets, optionally carrying content to inline. */
  cssAssets?: Array<{ content?: string; href: string }>;
  cssUrls?: string[];
  /** Build-time route CSS to place directly in the document head. */
  inlineCss?: string[];
  modulePreloadUrls?: string[];
  routeStatePreloadUrl?: string;
  speculationRules?: SpeculationRulesDocument | null;
  /** Page-scoped WebMCP tools consumed by the islands bootstrap. */
  webmcpCapabilities?: readonly string[];
  /**
   * Server island swap script, emitted on islands and `hydration: "none"` pages
   * that rendered a pending server island.
   */
  serverIslandsEntryUrl?: string;
  /** Opt the document into cross-document view transitions (`defineApp({ viewTransitions })`). */
  viewTransitions?: boolean;
  /**
   * `client.islandsNavigation` data for this document, already serialized
   * (see `ISLANDS_NAVIGATION_DATA_ID`). When set, the document carries it and
   * every head node the server renders is marked as server-owned.
   */
  islandsNavigation?: string;
}

/**
 * The at-rule behind cross-document view transitions. It must be present on
 * both the old and the new document, so every page document carries it when
 * the app enables view transitions. Kept constant so a CSP can allow it by
 * hash on prerendered pages that cannot carry a per-request nonce.
 */
export const VIEW_TRANSITION_CSS = "@view-transition{navigation:auto}";

/**
 * Assemble the document as three pieces so the streaming renderer can write
 * them around a body it does not have yet.
 *
 * `buildHtmlDocument()` is the concatenation of all three with the body in the
 * middle, so the buffered and streamed paths cannot drift apart.
 *
 * - `prefix` — through the opening `<div id="pracht-root">`
 * - `afterShell` — closes that div and carries hydration state/bootstrap scripts
 * - `suffix` — optional deferred client entry plus `</body></html>`, written once
 *   the render is done
 */
export function buildHtmlDocumentParts(options: HtmlDocumentOptions): {
  prefix: string;
  afterShell: string;
  suffix: string;
} {
  const {
    head,
    hydrationState,
    clientEntryUrl,
    clientEntryAsync = false,
    clientEntryAtEnd = false,
    inlineBootstrapScript,
    cssAssets,
    cssUrls = [],
    inlineCss = [],
    modulePreloadUrls = [],
    routeStatePreloadUrl,
    speculationRules,
    webmcpCapabilities = [],
    serverIslandsEntryUrl,
    viewTransitions = false,
    islandsNavigation,
  } = options;

  // Server-owned marker for islands navigation; empty otherwise, so every
  // other document is byte-identical.
  const own = islandsNavigation === undefined ? "" : ` ${ISLANDS_NAVIGATION_OWNED_ATTRIBUTE}`;

  const titleTag = head.title ? `<title${own}>${escapeHtml(head.title)}</title>` : "";

  const metaTags = (head.meta ?? [])
    .map((m) => renderAttributes(m, META_ATTRIBUTES))
    .filter(Boolean)
    .map((attrs) => `<meta${own} ${attrs}>`)
    .join("\n    ");

  const linkTags = (head.link ?? [])
    .map((l) => renderAttributes(l, LINK_ATTRIBUTES))
    .filter(Boolean)
    .map((attrs) => `<link${own} ${attrs}>`)
    .join("\n    ");

  // Fonts registered via `defineFont()` expand into preload links plus one
  // inline style element. Dedupe (same font from shell and route) happens in
  // collectFontHeadFragments; the CSS it returns is already fully escaped and
  // can never contain an unescaped `<`, so it is safe inside <style>.
  const fontFragments = head.fonts?.length ? collectFontHeadFragments(head.fonts) : undefined;
  const fontLinkTags = fontFragments
    ? fontFragments.preloadLinks
        .map((link) => renderAttributes(link, LINK_ATTRIBUTES))
        .filter(Boolean)
        .map((attrs) => `<link${own} data-pracht-font-preload ${attrs}>`)
        .join("\n    ")
    : "";
  const fontNonce = head.fontNonce ?? head.styleNonce;
  const fontStyleTag =
    fontFragments?.css || fontNonce
      ? `<style${own} data-pracht-fonts${fontNonce ? ` nonce="${escapeHtml(fontNonce)}"` : ""}>${fontFragments?.css ?? ""}</style>`
      : "";

  // Placed ahead of every stylesheet the app contributes — `head().link` as
  // well as route CSS — because the last `@view-transition` rule wins, so a
  // page's own `@view-transition { navigation: none }` must come after it.
  const viewTransitionStyleTag = viewTransitions
    ? `<style${own} data-pracht-view-transitions${head.styleNonce ? ` nonce="${escapeHtml(head.styleNonce)}"` : ""}>${VIEW_TRANSITION_CSS}</style>`
    : "";

  const scriptTags = (head.script ?? [])
    .map((script) => {
      const attrs = renderAttributes(script, SCRIPT_ATTRIBUTES);
      const children = script.children ? escapeScriptChildren(script.children, script.type) : "";
      return attrs
        ? `<script${own} ${attrs}>${children}</script>`
        : `<script${own}>${children}</script>`;
    })
    .join("\n    ");

  // CSS assets are trusted build output, but <style> is a raw-text element:
  // even a CSS string or URL containing `</style` would otherwise terminate
  // it at the HTML parser. Escaping the slash preserves the CSS token while
  // making the closing tag impossible.
  const renderInlineCss = (css: string[]): string => {
    const text = css.join("\n").replace(/<\/style/gi, "<\\/style");
    return text
      ? `<style${own} data-pracht-inline-css${head.styleNonce ? ` nonce="${escapeHtml(head.styleNonce)}"` : ""}>${text}</style>`
      : "";
  };
  const cssTags = (() => {
    if (!cssAssets) {
      return [
        renderInlineCss(inlineCss),
        ...cssUrls.map((url) => `<link${own} rel="stylesheet" href="${escapeHtml(url)}">`),
      ]
        .filter(Boolean)
        .join("\n    ");
    }

    const tags: string[] = [];
    let pendingInline: string[] = [];
    const flushInline = () => {
      const tag = renderInlineCss(pendingInline);
      if (tag) tags.push(tag);
      pendingInline = [];
    };
    for (const asset of cssAssets) {
      if (asset.content !== undefined) {
        pendingInline.push(asset.content);
      } else {
        flushInline();
        tags.push(`<link${own} rel="stylesheet" href="${escapeHtml(asset.href)}">`);
      }
    }
    flushInline();
    return tags.join("\n    ");
  })();

  const modulePreloadTags = modulePreloadUrls
    .map((url) => `<link${own} rel="modulepreload" href="${escapeHtml(url)}">`)
    .join("\n    ");

  const routeStatePreloadTag = routeStatePreloadUrl
    ? `<link rel="preload" as="fetch" href="${escapeHtml(routeStatePreloadUrl)}" crossorigin="anonymous">`
    : "";

  const speculationRulesTag = speculationRules
    ? `<script${own} type="speculationrules"${head.scriptNonce ? ` nonce="${escapeHtml(head.scriptNonce)}"` : ""}>${serializeJsonForHtml(speculationRules)}</script>`
    : "";

  const stateScript = hydrationState
    ? `<script id="${HYDRATION_STATE_ELEMENT_ID}" type="application/json">${serializeJsonForHtml(
        // `shellData` arrives already encoded: the shell loader's result is
        // encoded once, where the loader runs (runtime-page.ts).
        RICH_ROUTE_DATA
          ? {
              ...hydrationState,
              data: encodeRouteData(
                hydrationState.data,
                `route "${hydrationState.routeId || hydrationState.url}"`,
              ),
            }
          : hydrationState,
      )}</script>`
    : "";
  const bootstrapScript = inlineBootstrapScript
    ? `<script${inlineBootstrapScript.nonce ? ` nonce="${escapeHtml(inlineBootstrapScript.nonce)}"` : ""}>${escapeScriptChildren(inlineBootstrapScript.source)}</script>`
    : "";
  const entryScript = clientEntryUrl
    ? `<script type="module"${clientEntryAsync ? " async" : ""} src="${escapeHtml(clientEntryUrl)}"${
        webmcpCapabilities.length > 0
          ? ` data-pracht-webmcp-tools="${escapeHtml(webmcpCapabilities.join(","))}"`
          : ""
      }></script>`
    : "";

  // An external module like every other framework script, so `script-src
  // 'self'` covers it on shared SSG/ISG documents that cannot carry a nonce.
  const serverIslandsScript = serverIslandsEntryUrl
    ? `<script type="module" src="${escapeHtml(serverIslandsEntryUrl)}"></script>`
    : "";

  // The client entry and the islands bootstrap register the app's service
  // worker themselves. A document that loads neither gets the standalone
  // registration script, so the worker does not depend on which page a
  // visitor happens to land on.
  const serviceWorkerRegisterUrl = clientEntryUrl ? undefined : getServiceWorkerRegisterEntryUrl();
  // Read by the registration code, wherever it runs: it is the document, not
  // a hashed script, that changes with every build.
  const serviceWorkerVersion = getServiceWorkerVersion();
  const serviceWorkerVersionTag = serviceWorkerVersion
    ? `<meta${own} name="${SERVICE_WORKER_VERSION_META}" content="${escapeHtml(serviceWorkerVersion)}">`
    : "";
  const serviceWorkerScript = serviceWorkerRegisterUrl
    ? `<script type="module" src="${escapeHtml(serviceWorkerRegisterUrl)}"></script>`
    : "";

  // Empty slots are dropped rather than interpolated: otherwise every document
  // carries a run of blank, whitespace-only lines for the tags this page does
  // not have.
  const headLines = joinDocumentLines(
    [
      '<meta charset="utf-8">',
      titleTag,
      metaTags,
      serviceWorkerVersionTag,
      viewTransitionStyleTag,
      linkTags,
      fontLinkTags,
      fontStyleTag,
      scriptTags,
      cssTags,
      modulePreloadTags,
      routeStatePreloadTag,
      speculationRulesTag,
      islandsNavigation === undefined
        ? ""
        : `<script${own} type="application/json" id="${ISLANDS_NAVIGATION_DATA_ID}">${islandsNavigation}</script>`,
    ],
    "    ",
  );
  const trailingScripts = joinDocumentLines(
    [
      stateScript,
      bootstrapScript,
      clientEntryAtEnd ? "" : entryScript,
      serverIslandsScript,
      serviceWorkerScript,
    ],
    "    ",
  );
  const suffixScripts = joinDocumentLines([clientEntryAtEnd ? entryScript : ""], "    ");

  return {
    prefix: `<!DOCTYPE html>
<html${head.lang ? ` lang="${escapeHtml(head.lang)}"` : ""}>
  <head>
${headLines}
  </head>
  <body>
    <div id="pracht-root">`,
    afterShell: `</div>${trailingScripts ? `\n${trailingScripts}` : ""}`,
    suffix: `${suffixScripts ? `\n${suffixScripts}` : ""}
  </body>
</html>`,
  };
}

export function buildHtmlDocument(options: HtmlDocumentOptions): string {
  const { prefix, afterShell, suffix } = buildHtmlDocumentParts(options);
  return `${prefix}${options.body}${afterShell}${suffix}`;
}

/**
 * Longest `Link` header value a document carries. Many reverse proxies hold
 * all response headers in one small buffer (nginx's `proxy_buffer_size` is a
 * single 4 KB or 8 KB page) and answer 502 when they overflow it, so the hints
 * stop here. Whatever is cut is still preloaded by the document's own `<head>`.
 */
export const MAX_PRELOAD_LINK_HEADER_LENGTH = 2048;

/**
 * A URL that can sit between `<` and `>` in a `Link` header as is: visible
 * ASCII only, which also keeps CR/LF and non-Latin-1 out of the header value.
 */
const LINK_HEADER_TARGET_RE = /^[\x21-\x3b\x3d\x3f-\x7e]+$/;

/**
 * `Link` header entries for a document's preloads: its linked stylesheets and
 * `defineFont()` preloads first, because they block rendering, then the client
 * entry and its module preloads. Inlined stylesheets have no URL and are
 * skipped, and entries stop once their joined length would pass
 * `MAX_PRELOAD_LINK_HEADER_LENGTH`.
 */
export function documentPreloadLinks(
  options: Pick<HtmlDocumentOptions, "head" | "cssAssets" | "cssUrls"> & {
    clientEntryUrl?: string;
    modulePreloadUrls?: readonly string[];
  },
): string[] {
  const links: string[] = [];
  const seen = new Set<string>();
  let length = 0;
  let full = false;
  const add = (href: unknown, params: string): void => {
    if (full || typeof href !== "string" || !LINK_HEADER_TARGET_RE.test(href) || seen.has(href)) {
      return;
    }
    const link = `<${href}>; ${params}`;
    const nextLength = length + (links.length > 0 ? 2 : 0) + link.length;
    // Stop at the first entry that does not fit, so a shorter, lower-priority
    // one is never hinted ahead of what the document needs first.
    if (nextLength > MAX_PRELOAD_LINK_HEADER_LENGTH) {
      full = true;
      return;
    }
    seen.add(href);
    links.push(link);
    length = nextLength;
  };

  const stylesheets = options.cssAssets
    ? options.cssAssets.filter((asset) => asset.content === undefined).map((asset) => asset.href)
    : (options.cssUrls ?? []);
  for (const href of stylesheets) add(href, "rel=preload; as=style");

  const fonts = options.head.fonts?.length ? collectFontHeadFragments(options.head.fonts) : null;
  for (const font of fonts?.preloadLinks ?? []) {
    const type = typeof font.type === "string" && /^[\w.+/-]+$/.test(font.type) ? font.type : "";
    add(font.href, `rel=preload; as=font${type ? `; type="${type}"` : ""}; crossorigin`);
  }

  for (const href of [options.clientEntryUrl, ...(options.modulePreloadUrls ?? [])]) {
    add(href, "rel=modulepreload");
  }
  return links;
}

/**
 * Append the document's render-blocking preloads — stylesheets and fonts — to
 * its `Link` header, after any `Link` the route set through `headers()`. A CDN
 * with Early Hints (Cloudflare) replays these as a `103` ahead of later
 * requests; it ignores `modulepreload`, and the browser already has the
 * document's own module preload tags, so scripts are left to the in-process
 * `onEarlyHints` path rather than added to every response.
 */
export function withDocumentPreloadLinks(
  headers: Headers,
  options: Pick<HtmlDocumentOptions, "head" | "cssAssets" | "cssUrls">,
): Headers {
  const links = documentPreloadLinks({
    head: options.head,
    cssAssets: options.cssAssets,
    cssUrls: options.cssUrls,
  });
  if (links.length > 0) headers.append("link", links.join(", "));
  return headers;
}

function joinDocumentLines(parts: string[], indent: string): string {
  return parts
    .filter((part) => part !== "")
    .map((part) => `${indent}${part}`)
    .join("\n");
}

const htmlEncoder = new TextEncoder();

/** The encoded body of each document `htmlResponse()` built; see `takeDocumentBody`. */
const documentBodies = new WeakMap<Response, Uint8Array>();

export function htmlResponse(html: string, status = 200, initHeaders?: HeadersInit): Response {
  // Encoded here rather than handed over as a string: a string body is
  // converted to a USVString (a full scan, and a flatten of the concatenated
  // document) and then encoded again when the body is read, which costs more
  // than rendering a large document. A byte body is read as is.
  const body = htmlEncoder.encode(html);
  const response = ownResponse(
    new Response(body, { status, headers: htmlResponseHeaders(initHeaders) }),
  );
  documentBodies.set(response, body);
  return response;
}

/**
 * @internal Take the bytes of a document `htmlResponse()` built, while its body
 * is still unread, so an adapter can write them without reading the body back
 * through a stream. `Response` copies a byte body on construction, so these are
 * the same bytes the body holds. Taking them uses the body up, as reading it
 * would: a second write of the same `Response` fails instead of replaying it.
 * Middleware that replaced the response, or read or locked its body, gets
 * `undefined` and the body is read as usual.
 */
export function takeDocumentBody(response: Response): Uint8Array | undefined {
  if (response.bodyUsed || response.body?.locked) return undefined;
  const body = documentBodies.get(response);
  if (!body) return undefined;
  documentBodies.delete(response);
  response.body?.cancel().catch(() => undefined);
  return body;
}

/** The headers `htmlResponse()` sends, for a document that has to describe them. */
export function htmlResponseHeaders(initHeaders?: HeadersInit): Headers {
  const headers = new Headers({ "content-type": "text/html; charset=utf-8" });
  if (initHeaders) {
    applyHeaders(headers, initHeaders);
  }
  return applySecurityAndRouteHeaders(headers, { isRouteStateRequest: false });
}
