import { Component, createContext, h } from "preact";
import { hydrate, render } from "preact";
import { useContext, useLayoutEffect, useMemo, useState } from "preact/hooks";
import type { StateUpdater } from "preact/hooks";
import type { ComponentChildren, FunctionComponent } from "preact";
import type { FontHeadFragments } from "./font.ts";
import { applyFontHeadFragments } from "./runtime-fonts.ts";

import type { parseRouteSearch } from "./api-validation.ts";
import { applyTrailingSlash, stripBase } from "./base.ts";
import { buildHrefUntyped, matchResolvedRoute } from "./route-matching.ts";

// `pracht({ trailingSlash })`. Declared in this module rather than imported:
// Rolldown folds the condition only within a module, so an imported flag would
// keep the policy code in every multi-chunk build of an app on the default.
declare const __PRACHT_TRAILING_SLASH__: string | undefined;
const TRAILING_SLASH_ENABLED =
  typeof __PRACHT_TRAILING_SLASH__ !== "undefined" && __PRACHT_TRAILING_SLASH__ !== "ignore";
import {
  decodeFragmentId,
  findFragmentTarget,
  focusFragmentTarget,
  scrollToFragmentTarget,
} from "./fragment-navigation.ts";
import { installHydrationMismatchWarning } from "./hydration-mismatch.ts";
import { readHistoryIndex, withHistoryIndex } from "./navigation-blocker.ts";
import type { BlockerHistoryAction, BlockNavigationFn } from "./navigation-blocker.ts";
import { markHydrating, onHydrationComplete } from "./hydration.ts";
import { normalizeCaughtError } from "./error-boundary.ts";
import {
  beginLoadingNavigation,
  createNavigationLocation,
  settleNavigation,
} from "./navigation-state.ts";
import { getCachedRouteState, prefetchGeneration, routeStateCacheKey } from "./prefetch-cache.ts";
import { registerPrefetchTarget } from "./prefetch-api.ts";
import type { ModuleWarmFn } from "./prefetch-api.ts";
import {
  NOT_FOUND_ROUTE_ID,
  PRESERVE_SCROLL_ATTRIBUTE,
  VIEW_TRANSITION_ATTRIBUTE,
} from "./runtime-constants.ts";
import {
  isSpeculationSuppressed,
  normalizeSpeculation,
  supportsSpeculationRules,
} from "./runtime-speculation.ts";
import { MAX_REDIRECT_HOPS, resolveRedirectTarget } from "./router-redirects.ts";
import {
  createScrollPositionStore,
  generateScrollKey,
  getSessionScrollStorage,
  readScrollKeyFromHistoryState,
  withScrollKeyInHistoryState,
} from "./scroll-restoration.ts";
import type {
  NavigateOptions,
  ResolvedPrachtApp,
  RouteId,
  RouteMatch,
  RouteParams,
  RootModule,
  RouteTarget,
  UntypedRouteTarget,
} from "./types.ts";
import {
  fetchPrachtRouteState,
  parseSafeNavigationUrl,
  routeNeedsServerFetch,
  routeNeedsShellData,
  setHeldShell,
  setRootSnapshotHandler,
} from "./runtime-client-fetch.ts";
import { setShellDataCommitter, ShellDataContext } from "./runtime-shell-data.ts";
import { IS_STATIC_TARGET } from "./runtime-static.ts";
import { deserializeRouteError, type SerializedRouteError } from "./runtime-errors.ts";
import {
  type PrachtHydrationState,
  PrachtRuntimeProvider,
  RouteDataContext,
  RouteSearchContext,
} from "./runtime-context.ts";
import type { RouteStateResult } from "./runtime-client-fetch.ts";

/**
 * JS prefetching, switched off at build time by
 * `pracht({ client: { prefetch: false } })`.
 *
 * The router reaches the prefetch runtime directly — `initClientRouter()`
 * registers the prefetch target and lazily imports the listeners on every page
 * — so no bundler can decide on its own that an app does not use it. Gating on
 * a define turns the branch, the modules only it reaches, and the lazily
 * imported chunk into dead code.
 *
 * The constant is declared here rather than imported from a shared module
 * because Rollup only folds it into the surrounding branch within one module,
 * and without that fold the dynamic `import()` survives and its chunk still
 * ships. The `typeof` guard keeps the module loadable where the define is
 * absent (unit tests, direct Node imports), so an app that configures nothing
 * behaves exactly as before.
 */
declare const __PRACHT_CLIENT_PREFETCH__: boolean | undefined;

const PREFETCH_ENABLED =
  typeof __PRACHT_CLIENT_PREFETCH__ === "undefined" || __PRACHT_CLIENT_PREFETCH__ !== false;

/**
 * `useBlocker()` guards, compiled out by `client: { navigationGuards: false }`.
 *
 * The guard checks themselves are two `if`s, but the per-history-entry index
 * they need to undo a refused traversal has to be stamped on every entry the
 * router creates, whether or not a guard is ever registered. This define is
 * how an app that never guards a navigation stops paying for that.
 */
declare const __PRACHT_CLIENT_BLOCKER__: boolean | undefined;

const BLOCKER_ENABLED =
  typeof __PRACHT_CLIENT_BLOCKER__ === "undefined" || __PRACHT_CLIENT_BLOCKER__ !== false;

/**
 * Keep the hydration-mismatch reporter in a production build, opted into with
 * `client: { hydrationWarnings: true }`. Development installs it either way.
 *
 * Dev and production do not render the same HTML: an SSG build goes through
 * `@pracht/preact-ssr-precompile` and ships prerendered markup, so a mismatch
 * that only exists in the output you are about to deploy is invisible to the
 * dev-mode banner by construction. The flag is what makes that output
 * checkable. Declared locally rather than shared with the islands bootstrap so
 * each bundle folds its own `false` and drops the reporter with it.
 */
declare const __PRACHT_HYDRATION_WARNINGS__: boolean | undefined;

const HYDRATION_WARNINGS_FORCED =
  typeof __PRACHT_HYDRATION_WARNINGS__ !== "undefined" && __PRACHT_HYDRATION_WARNINGS__ === true;

/**
 * Typed search params. The plugin sets this to `false` in a build where no
 * route module exports a `search` schema, which compiles out the client-side
 * parse and the post-hydration re-parse; the query of a prerendered document
 * is then adopted as a URL-only update, as it was before the feature.
 */
declare const __PRACHT_ROUTE_SEARCH__: boolean | undefined;

const SEARCH_ENABLED =
  typeof __PRACHT_ROUTE_SEARCH__ === "undefined" || __PRACHT_ROUTE_SEARCH__ !== false;

/**
 * Shell loader data: carried with the route state, kept across navigations
 * that stay in one shell, and provided to the tree. The plugin sets the define
 * to `false` for a build in which no shell exports a `loader`, which compiles
 * every bit of it out of the router.
 */
declare const __PRACHT_SHELL_LOADERS__: boolean | undefined;

const SHELL_LOADERS_ENABLED =
  typeof __PRACHT_SHELL_LOADERS__ === "undefined" || __PRACHT_SHELL_LOADERS__ !== false;

/**
 * The app root (`defineApp({ root })`), compiled out by the plugin when the
 * app registers none, so an app without one pays nothing for it.
 */
declare const __PRACHT_APP_ROOT__: boolean | undefined;

const APP_ROOT_ENABLED =
  typeof __PRACHT_APP_ROOT__ === "undefined" || __PRACHT_APP_ROOT__ !== false;

/**
 * Focus reset and route announcement after a client navigation to another
 * page, compiled out by `client: { accessibleNavigation: false }` for an app
 * that manages both itself.
 */
declare const __PRACHT_ACCESSIBLE_NAVIGATION__: boolean | undefined;

const ACCESSIBLE_NAVIGATION_ENABLED =
  typeof __PRACHT_ACCESSIBLE_NAVIGATION__ === "undefined" ||
  __PRACHT_ACCESSIBLE_NAVIGATION__ !== false;

interface RouteRenderState {
  Shell: FunctionComponent | null;
  Component: FunctionComponent;
  ErrorBoundaries: readonly [FunctionComponent | null, FunctionComponent | null];
  capabilities: readonly string[];
  componentProps: Record<string, unknown>;
  data: unknown;
  params: RouteParams;
  routeId: string;
  search?: unknown;
  /** Name of the shell the route renders under. */
  shell?: string;
  /** The shell loader's data; absent when the shell has no loader or it did not run. */
  shellState?: RouteShellState;
  url: string;
  version: number;
}

/**
 * `prerendered` marks shell data baked into an SSG or ISG document at build or
 * regeneration time rather than loaded for this visitor, so the router does
 * not reuse it for the next navigation.
 */
type RouteShellState = { data: unknown; prerendered?: boolean };

/** Route state as fetched or serialized, before modules are resolved. */
interface LoadedRouteState {
  data: unknown;
  error?: SerializedRouteError | null;
  shell?: RouteShellState;
}

interface RouteErrorBoundaryProps {
  Boundary: FunctionComponent;
  children: ComponentChildren;
}

class RouteErrorBoundary extends Component<RouteErrorBoundaryProps, { error: Error | null }> {
  state = { error: null };

  componentDidCatch(error: unknown): void {
    if (typeof (error as { then?: unknown } | null)?.then === "function") throw error;
    this.setState({ error: normalizeCaughtError(error) });
  }

  render(props: RouteErrorBoundaryProps, state: { error: Error | null }): ComponentChildren {
    return state.error === null
      ? props.children
      : h(props.Boundary as FunctionComponent<Record<string, unknown>>, { error: state.error });
  }
}

declare global {
  interface Window {
    __PRACHT_BLOCK_NAVIGATION__?: BlockNavigationFn;
    __PRACHT_NAVIGATE__?: InternalNavigateFn;
    __PRACHT_ROUTER_READY__?: boolean;
  }
}

type ModuleMap = Record<string, () => Promise<unknown>>;

/**
 * Ask the navigation guard, if `useBlocker()` installed one. Reading a window
 * slot rather than importing `navigation-blocker.ts` is what keeps that store
 * out of the client bundle of an app that renders no guard.
 */
function isBlocked(
  currentHref: string,
  nextHref: string,
  historyAction: BlockerHistoryAction,
  retry: () => void,
): boolean {
  return window.__PRACHT_BLOCK_NAVIGATION__?.(currentHref, nextHref, historyAction, retry) === true;
}

/** Clears the route fonts of the page being left; read-only, so one object serves. */
const NO_FONT_HEAD: FontHeadFragments = { preloadLinks: [], css: "" };

// Why the router handed a URL to the browser as a document load. A const enum,
// so a production bundle carries only the number; development logs the name.
// The order matters: every reason after `MpaRoute` reloads the navigation's own
// URL, which is what a static host's fallback document must refuse.
const enum LeaveReason {
  /** Not an in-app URL: another origin, or outside the deploy base. */
  External,
  /** A loader redirect to another origin, or to a URL with a fragment. */
  Redirect,
  /** No client route matches. */
  Unmatched,
  /** An islands or no-hydration route, which only renders as a document. */
  MpaRoute,
  /** More loader redirects than `MAX_REDIRECT_HOPS`: the browser follows the rest. */
  RedirectOverflow,
  /** `redirect: "manual"` hid the destination, so the browser follows the 3xx. */
  OpaqueRedirect,
  /** A loader 404 the route has no `ErrorBoundary` for: the server renders the not-found page. */
  NotFound,
  /** The route-state request failed (a network error). */
  FetchFailed,
  /** A route or shell chunk failed to load, typically one a newer deploy removed. */
  ChunkFailed,
  /** A render error no app `ErrorBoundary` caught while a navigation committed. */
  RenderError,
}

/** Indexed by `LeaveReason`; read only by the development log. */
const LEAVE_REASON_NAMES = [
  "not an in-app URL",
  "redirect",
  "no client route matches",
  "islands or no-hydration route",
  "too many redirects",
  "opaque redirect",
  "404 without an ErrorBoundary",
  "route state request failed",
  "route chunk failed to load",
  "render error",
];

/**
 * The only way the router hands a URL to the browser. Every exit gets the same
 * three rules, which used to be repeated, or missing, at each one:
 *
 * - `replace: true` and a back/forward traversal replace the current entry, so
 *   a fallback never adds a history entry the navigation would not have.
 * - A static host's fallback document (`200.html`) answers a reload of its own
 *   URL with itself, so a fallback boot refuses every reason that reloads the
 *   navigation's own URL and gets `false` back; the caller decides what to
 *   render instead.
 * - Development logs why the router left.
 *
 * A render error reloads the document on screen, whose URL `url` is.
 */
function leaveToDocument(
  url: string,
  reason: LeaveReason,
  opts?: InternalNavigateOptions,
): boolean {
  if (IS_STATIC_TARGET && opts?._staticFallback && reason > LeaveReason.MpaRoute) {
    console.error(`[pracht] ${url} would only load this fallback page again`);
    return false;
  }
  if (import.meta.env?.DEV) {
    console.debug(`[pracht] loading ${url} as a document: ${LEAVE_REASON_NAMES[reason]}`);
  }
  // The URL is already committed, and a fragment would make it a same-document jump.
  if (reason === LeaveReason.RenderError) window.location.reload();
  else if (opts?.replace || opts?._popstate) window.location.replace(url);
  else window.location.href = url;
  return true;
}

export interface NavigateFn {
  (to: string, options?: NavigateOptions): Promise<void>;
  <TRoute extends RouteId>(to: RouteTarget<TRoute>, options?: NavigateOptions): Promise<void>;
}

interface InternalNavigateOptions extends NavigateOptions {
  /**
   * Skip the navigation guard. Set only when a navigation already cleared one
   * and is continuing under the same approval — a loader redirect resolving to
   * another internal path must not prompt the user a second time.
   */
  _blockerChecked?: boolean;
  _popstate?: boolean;
  _reloadRouteState?: boolean;
  /**
   * Static-export fallback boot (`200.html`): a failed route-state fetch must
   * render without loader data instead of reloading the document — the host
   * would answer the reload with this same fallback document and loop. For
   * the same reason `leaveToDocument` refuses any load of the URL it serves.
   */
  _staticFallback?: boolean;
  /**
   * How many loader redirects this navigation has already followed. Chains
   * longer than `MAX_REDIRECT_HOPS` become a document navigation instead of
   * recursing forever, and the browser follows the rest.
   */
  _redirectHop?: number;
}

interface InternalNavigateFn {
  (to: string, options?: InternalNavigateOptions): Promise<void>;
  <TRoute extends RouteId>(
    to: RouteTarget<TRoute>,
    options?: InternalNavigateOptions,
  ): Promise<void>;
}

interface BrowserRouteTarget {
  browserUrl: string;
  pathname: string;
  requestUrl: string;
  search: string;
  /** `pathname` as the browser shows it — the deploy base included. */
  urlPathname: string;
}

const NavigateContext = createContext<NavigateFn>(async () => {});

export function useNavigate(): NavigateFn {
  return useContext(NavigateContext);
}

export interface InitClientRouterOptions {
  app: ResolvedPrachtApp;
  routeModules: ModuleMap;
  shellModules: ModuleMap;
  initialState: PrachtHydrationState;
  root: HTMLElement;
  findModuleKey: (modules: ModuleMap, file: string) => string | null;
  /** The module registered as `defineApp({ root })`, when the app has one. */
  rootModule?: RootModule;
  /** @internal Synchronize page-scoped projections after a route commits. */
  onRouteChange?: (capabilities: readonly string[]) => void;
  /**
   * @internal Validates a route module's `search` schema. The generated client
   * entry passes it only when some route module exports one, so an app that
   * never declares a schema ships none of the validation code.
   */
  parseSearch?: typeof parseRouteSearch;
}

export async function initClientRouter(options: InitClientRouterOptions): Promise<void> {
  const { app, routeModules, shellModules, root, findModuleKey, onRouteChange } = options;

  const moduleCache = new Map<string, Promise<unknown>>();

  // The app root is created once per page load and rendered above every
  // shell, so its state survives every navigation — including one that
  // switches shells.
  let rootState: unknown;
  let Root: FunctionComponent<Record<string, unknown>> | null = null;
  if (APP_ROOT_ENABLED && options.rootModule) {
    const rootModule = options.rootModule;
    rootState = rootModule.setup?.({ isServer: false });
    Root = (rootModule.Root as FunctionComponent<Record<string, unknown>> | undefined) ?? null;
    if (rootModule.hydrate) {
      const hydrateRoot = (snapshot: unknown) => rootModule.hydrate!(rootState, snapshot);
      setRootSnapshotHandler(hydrateRoot);
      if (options.initialState.root !== undefined) hydrateRoot(options.initialState.root);
    }
  }

  function loadModule(modules: ModuleMap, key: string): Promise<unknown> {
    let cached = moduleCache.get(key);
    if (!cached) {
      cached = modules[key]();
      moduleCache.set(key, cached);
      // A failed import (a chunk a newer deploy removed, a network blip) is
      // not cached: the next navigation or hover asks again. Attaching the
      // handler also keeps a failed hover warm-up from surfacing as an
      // unhandled rejection.
      cached.catch(() => moduleCache.delete(key));
    }
    return cached;
  }

  function startRouteImport(match: RouteMatch): Promise<unknown> | null {
    const routeKey = findModuleKey(routeModules, match.route.file);
    if (!routeKey) return null;
    return loadModule(routeModules, routeKey);
  }

  function startShellImport(match: RouteMatch): Promise<unknown> | null {
    if (!match.route.shellFile) return null;
    const shellKey = findModuleKey(shellModules, match.route.shellFile);
    if (!shellKey) return null;
    return loadModule(shellModules, shellKey);
  }

  let updateRouteState: ((state: StateUpdater<RouteRenderState>) => void) | null = null;
  let routeStateVersion = 0;
  let activeRouteStateVersion = 0;

  // The shell data on screen. A navigation to another route of the same shell
  // reuses it instead of asking the server to run the shell loader again.
  let committedShell: string | undefined;
  let committedShellState: RouteShellState | undefined;
  // A revalidation replaces it on the route state on screen, so the navigations
  // that follow reuse the fresh value.
  if (SHELL_LOADERS_ENABLED) {
    setShellDataCommitter((data) =>
      updateRouteState?.((current) => ({ ...current, shellState: { data } })),
    );
  }

  // The live navigation's controller. The next navigation aborts it, which
  // cancels the route-state fetch it started and marks it stale.
  let activeNavigationAbort: AbortController | null = null;

  /**
   * Whether a newer navigation superseded this one. Checked after every await
   * in `navigate()` — `if (stale(navigation)) return;` — because a superseded
   * navigation must neither commit nor hand its URL to the browser.
   */
  const stale = (navigation: AbortSignal): boolean => navigation.aborted;

  // --- History-entry bookkeeping -------------------------------------------
  // Four values that have to stay in step: the scroll key of the entry on
  // screen, that entry's monotonic index, the path+query the router has
  // rendered, and the path+query+fragment a navigation guard is told it is
  // leaving. Every one of them used to be written inline at five call sites,
  // which is how a popstate ends up restoring the wrong scroll position or a
  // guard gets told the wrong "from". They are written only through the named
  // operations below.
  //
  // They stay closure locals rather than moving to a module behind an object:
  // a minifier renames a local to one character and cannot rename a property,
  // and this is the client bundle's critical path — the same reason the
  // defines above are declared in this file.
  //
  // The router owns scrolling: positions are keyed per history entry (via a
  // key stored on `history.state`) and persisted in sessionStorage so they
  // survive reloads and back-navigation from external documents.
  const scrollStore = createScrollPositionStore(getSessionScrollStorage());
  if ("scrollRestoration" in history) {
    history.scrollRestoration = "manual";
  }

  let currentScrollKey = readScrollKeyFromHistoryState(history.state) ?? "";
  const hadExistingScrollKey = currentScrollKey !== "";
  // Monotonic per-entry index, used only to measure how far a `popstate`
  // traversal moved so a blocked one can be put back. `null` means the entry
  // was created by something other than this router (app code, the browser),
  // so its distance is unmeasurable and traversals across it are not guarded.
  let currentHistoryIndex: number | null = BLOCKER_ENABLED ? readHistoryIndex(history.state) : null;
  if (!hadExistingScrollKey || (BLOCKER_ENABLED && currentHistoryIndex === null)) {
    if (!hadExistingScrollKey) currentScrollKey = generateScrollKey();
    let entryState = withScrollKeyInHistoryState(history.state, currentScrollKey);
    if (BLOCKER_ENABLED) {
      currentHistoryIndex ??= 0;
      entryState = withHistoryIndex(entryState, currentHistoryIndex);
    }
    try {
      history.replaceState(entryState, "", window.location.href);
    } catch {
      // Some embedders restrict history mutation; scroll restoration then
      // degrades to scroll-to-top, which matches the previous behavior.
    }
  }

  // The document (path + query) the router currently has rendered. Used on
  // popstate to tell a same-document fragment navigation apart from a
  // traversal that needs the route re-resolved.
  let currentDocumentPath = window.location.pathname + window.location.search;
  // Same entry as `currentDocumentPath` but fragment included, because a
  // navigation guard is told where it currently is, and `popstate` fires after
  // `window.location` has already moved on.
  let currentBrowserHref = BLOCKER_ENABLED
    ? window.location.pathname + window.location.search + window.location.hash
    : "";

  function saveScrollPosition(): void {
    scrollStore.set(currentScrollKey, { x: window.scrollX, y: window.scrollY });
  }

  window.addEventListener("pagehide", saveScrollPosition);

  /**
   * Push a new entry with a fresh scroll key and the next index.
   *
   * `tolerateFailure` is for the caller that can still do something useful
   * when an embedder restricts history mutation — the fragment scroll lands,
   * the entry just is not recorded. A navigation cannot: it would commit a
   * route the URL bar disagrees with, so the throw propagates.
   */
  function pushHistoryEntry(url: string, tolerateFailure?: boolean): void {
    const nextScrollKey = generateScrollKey();
    let entryState = withScrollKeyInHistoryState(null, nextScrollKey);
    if (BLOCKER_ENABLED) {
      currentHistoryIndex = (currentHistoryIndex ?? 0) + 1;
      entryState = withHistoryIndex(entryState, currentHistoryIndex);
    }
    try {
      history.pushState(entryState, "", url);
      currentScrollKey = nextScrollKey;
    } catch (error: unknown) {
      if (!tolerateFailure) throw error;
    }
  }

  /**
   * Entry indices the router is traversing back to after a guard refused a
   * traversal. The browser fires `popstate` for that correction too, and it is
   * not a navigation.
   *
   * Keyed by index rather than a single "skip the next one" flag: two rapid
   * back/forward presses put two popstates in the queue ahead of the
   * correction, so a positional flag was spent on whichever arrived first —
   * swallowing a real traversal and then processing the router's own
   * correction as one.
   */
  const pendingTraversalCorrections = BLOCKER_ENABLED ? new Set<number>() : null;

  function restoreOrResetScroll(
    opts: InternalNavigateOptions | undefined,
    browserUrl: string,
  ): void {
    if (opts?.preserveScroll) return;

    if (opts?._popstate) {
      const saved = scrollStore.get(currentScrollKey);
      if (saved) {
        window.scrollTo(saved.x, saved.y);
        return;
      }
      // Nothing saved for this entry — fall through to the fragment lookup
      // rather than hard-resetting to the top, so traversing onto a URL that
      // carries a fragment still lands on the fragment.
    }

    const hashIndex = browserUrl.indexOf("#");
    if (hashIndex !== -1) {
      const hashTarget = findFragmentTarget(document, browserUrl.slice(hashIndex));
      if (hashTarget) {
        scrollToFragmentTarget(hashTarget);
        return;
      }
    }

    window.scrollTo(0, 0);
  }

  /**
   * Scroll to (and focus) a fragment the way a browser would.
   *
   * When nothing matches there is no indicated part to scroll to: the browser
   * goes to the top of the document only for the empty fragment and the
   * legacy `#top`, and stays exactly where it is otherwise.
   */
  function scrollToFragment(hash: string): void {
    const target = findFragmentTarget(document, hash);
    if (target) {
      scrollToFragmentTarget(target);
      return;
    }

    const id = decodeFragmentId(hash);
    if (id === "" || id.toLowerCase() === "top") {
      window.scrollTo(0, 0);
    }
  }

  /**
   * Commit an in-page fragment navigation from a link click.
   *
   * The browser does this itself, but only the first time. Clicking a link to
   * the fragment you are already at reuses the current history entry instead
   * of pushing a new one, and `popstate` alone cannot tell that reuse apart
   * from a back/forward traversal — the entry already carries a scroll key, so
   * the router would read it as a traversal and restore the position saved for
   * it, undoing the browser's jump. (The Navigation API's `navigationType`
   * would separate the two, but it is not available everywhere.)
   *
   * Owning the whole interaction here makes a repeat click scroll every time
   * and leaves `popstate` to mean "traversal", which is what the scroll-key
   * logic assumes. The guard in the popstate handler stays as the fallback for
   * fragment entries created some other way (`location.hash = …`).
   */
  function commitFragmentNavigation(url: URL, preserveScroll: boolean): void {
    const previousUrl = window.location.href;

    if (url.href !== previousUrl) {
      // The entry being left keeps the position it was actually at.
      saveScrollPosition();
      pushHistoryEntry(url.pathname + url.search + url.hash, true);
    }
    currentDocumentPath = url.pathname + url.search;
    if (BLOCKER_ENABLED) currentBrowserHref = url.pathname + url.search + url.hash;

    if (!preserveScroll) {
      scrollToFragment(url.hash);
    }

    // `pushState` fires neither `hashchange` nor `popstate`, so app code
    // listening for the platform event still needs to hear about this.
    const nextUrl = window.location.href;
    if (nextUrl !== previousUrl) {
      dispatchHashChange(previousUrl, nextUrl);
    }
  }

  // The page last announced; a navigation that keeps the pathname (a query or
  // filter change) neither moves focus nor announces.
  let announcedPathname = window.location.pathname;

  // Runs after the DOM for a newly committed route state is in place —
  // scroll restoration must not race Preact's asynchronous re-render (the
  // outgoing page's height would clamp the restored position).
  let afterCommitCallback: (() => void) | null = null;

  // Development only: the route state whose missing `<Suspense>` boundary was
  // already reported.
  let reportedSuspension: number | undefined;

  // The committing navigation's options, on a static host only: a render
  // error while a fallback boot commits must not reload into the fallback.
  let committingOpts: InternalNavigateOptions | undefined;

  // Outermost, so it sees only what every app ErrorBoundary (route, shell,
  // one in `Root`) let through. A render error while a client navigation
  // commits would otherwise leave the page blank, so the document is reloaded
  // instead: the server renders the page, or its error page. Any other error
  // (hydration, a later update) propagates as before, which also keeps the
  // reload from looping. Unkeyed so nothing remounts between pages; a failed
  // version stays blank only until the next one renders.
  class NavigationErrorBoundary extends Component<
    { children?: ComponentChildren; v: number },
    { v?: number }
  > {
    componentDidCatch(error: unknown): void {
      // A thrown promise got this far, so no `<Suspense>` is above the
      // component that suspended and nothing will render it again.
      if (
        import.meta.env?.DEV &&
        typeof (error as { then?: unknown })?.then === "function" &&
        reportedSuspension !== this.props.v
      ) {
        // Once per page: the component throws again on every later render.
        reportedSuspension = this.props.v;
        console.error(
          `[pracht] A component on ${window.location.pathname} suspended with no <Suspense> ` +
            "boundary above it, so the page stays incomplete. Wrap it in <Suspense>, or load " +
            "its data in the route loader.",
        );
      }
      if (
        !afterCommitCallback ||
        typeof (error as { then?: unknown })?.then === "function" ||
        !leaveToDocument(window.location.href, LeaveReason.RenderError, committingOpts)
      ) {
        throw error;
      }
      afterCommitCallback = null;
      window.reportError?.(error);
      this.setState({ v: this.props.v });
    }

    render(
      props: { children?: ComponentChildren; v: number },
      state: { v?: number },
    ): ComponentChildren {
      return state.v === props.v ? null : props.children;
    }
  }

  // The route component's `data` prop is a snapshot taken when the route state
  // was resolved, but revalidation (`useRevalidate()`, `<Form capability>`, the
  // capability-settled listener) commits new data to the runtime provider
  // instead of re-resolving the route. Reading the provider here keeps the prop
  // and `useRouteData()` on the same value, so a component that destructures
  // `{ data }` sees a refresh exactly like a hook consumer does.
  function RouteComponent({
    Component,
    componentProps,
  }: {
    Component: FunctionComponent;
    componentProps: Record<string, unknown>;
  }) {
    const runtime = useContext(RouteDataContext);
    // Error and SPA-pending states pass props that carry no loader data
    // (`{ error }` / `{}`); only the loaded-data shape tracks the provider.
    const props =
      runtime && "data" in componentProps
        ? { ...componentProps, data: runtime.data }
        : componentProps;
    return h(Component as FunctionComponent<Record<string, unknown>>, props);
  }

  function RouterRoot({ initialState }: { initialState: RouteRenderState }) {
    const [routeState, setRouteState] = useState(initialState);
    updateRouteState = setRouteState;
    const navigateValue = useMemo(() => navigate, []);

    const {
      Shell,
      Component,
      ErrorBoundaries,
      capabilities,
      componentProps,
      data,
      params,
      routeId,
      url,
      version,
    } = routeState;
    const [RouteBoundary, ShellBoundary] = ErrorBoundaries;
    activeRouteStateVersion = version;
    if (SHELL_LOADERS_ENABLED) {
      // Every committed state passes through here, the hydrated one included.
      committedShell = routeState.shell;
      committedShellState = routeState.shellState;
      setHeldShell(
        committedShellState && !committedShellState.prerendered ? committedShell : undefined,
      );
    }

    useLayoutEffect(() => {
      onRouteChange?.(capabilities);
      if (!afterCommitCallback) return;
      const callback = afterCommitCallback;
      afterCommitCallback = null;
      callback();
    }, [capabilities, version]);
    const routeElement = h(RouteComponent, { Component, componentProps });
    const guardedRouteElement = RouteBoundary
      ? h(RouteErrorBoundary, {
          key: version,
          Boundary: RouteBoundary,
          children: routeElement,
        })
      : routeElement;
    const shellTree = Shell
      ? h(Shell as FunctionComponent<Record<string, unknown>>, null, guardedRouteElement)
      : guardedRouteElement;
    const guardedShellTree = ShellBoundary
      ? h(RouteErrorBoundary, {
          key: version,
          Boundary: ShellBoundary,
          children: shellTree,
        })
      : shellTree;
    // Same position as the server render: inside the runtime providers, above
    // the shell.
    const rootedTree =
      APP_ROOT_ENABLED && Root ? h(Root, { state: rootState }, guardedShellTree) : guardedShellTree;
    const guardedTree = h(NavigationErrorBoundary, { v: version }, rootedTree);
    const componentTree = SEARCH_ENABLED
      ? h(RouteSearchContext.Provider, { value: routeState.search }, guardedTree)
      : guardedTree;

    return h(
      NavigateContext.Provider as FunctionComponent<Record<string, unknown>>,
      { value: navigateValue },
      h(
        PrachtRuntimeProvider as FunctionComponent<Record<string, unknown>>,
        {
          data,
          params,
          routeId,
          routes: app.routes,
          stateVersion: version,
          url,
          isCurrent: () => activeRouteStateVersion === version,
        },
        SHELL_LOADERS_ENABLED
          ? h(
              ShellDataContext.Provider,
              { value: { data: routeState.shellState?.data, shell: routeState.shell } },
              componentTree,
            )
          : componentTree,
      ),
    );
  }

  function applyRouteState(routeState: RouteRenderState): void {
    activeRouteStateVersion = routeState.version;
    if (updateRouteState) {
      updateRouteState(routeState);
      return;
    }

    render(h(RouterRoot, { initialState: routeState }), root);
  }

  async function resolveRouteState(
    match: RouteMatch,
    state: LoadedRouteState,
    currentUrl: string,
    routeModPromise?: Promise<any> | null,
    shellModPromise?: Promise<any> | null,
  ): Promise<RouteRenderState | null> {
    // Both imports are in flight before either is awaited: the shell chunk
    // must not queue behind the route chunk.
    routeModPromise ??= startRouteImport(match);
    shellModPromise ??= startShellImport(match);
    const routeMod = await routeModPromise;
    if (!routeMod) return null;

    let Shell: FunctionComponent | null = null;
    const resolvedShell = await shellModPromise;
    if (resolvedShell) {
      Shell = resolvedShell.Shell;
    }

    // Parse the query with the same schema the server ran. A rejection takes
    // the route's error boundary, exactly like a 400 from the server would.
    // Routes without a schema leave `search` unset and `useSearch()` reads
    // the raw query itself.
    let search: unknown;
    if (SEARCH_ENABLED && options.parseSearch && routeMod.search && !state.error) {
      const parsed = await options.parseSearch(routeMod.search, currentUrl);
      if (parsed.error) {
        // The shell's data stays: only the route's half of the state failed.
        state = {
          data: undefined,
          error: parsed.error,
          ...(SHELL_LOADERS_ENABLED ? { shell: state.shell } : null),
        };
      }
      search = parsed.value;
    }

    const DefaultComponent = typeof routeMod.default === "function" ? routeMod.default : undefined;
    const RouteBoundary = routeMod.ErrorBoundary as FunctionComponent | undefined;
    const ShellBoundary = resolvedShell?.ErrorBoundary as FunctionComponent | undefined;
    const ErrorBoundary = RouteBoundary ?? ShellBoundary;
    const Component = (
      state.error ? ErrorBoundary : (routeMod.Component ?? DefaultComponent)
    ) as FunctionComponent<any>;
    if (!Component) return null;

    const componentProps: Record<string, unknown> = state.error
      ? { error: deserializeRouteError(state.error) }
      : { data: state.data, params: match.params };

    const routeState: RouteRenderState = {
      Shell,
      Component,
      ErrorBoundaries: state.error ? [null, null] : [RouteBoundary ?? null, ShellBoundary ?? null],
      capabilities: match.route.capabilities ?? [],
      componentProps,
      data: state.data,
      params: match.params,
      routeId: match.route.id ?? "",
      ...(SEARCH_ENABLED ? { search } : null),
      url: currentUrl,
      version: ++routeStateVersion,
    };
    if (SHELL_LOADERS_ENABLED) {
      routeState.shell = match.route.shell;
      routeState.shellState = state.shell;
    }
    return routeState;
  }

  async function resolveSpaPendingState(
    match: RouteMatch,
    currentUrl: string,
    shellModPromise?: Promise<any> | null,
  ): Promise<RouteRenderState | null> {
    const resolvedShell = await (shellModPromise ?? startShellImport(match));
    if (!resolvedShell) return null;

    const Shell = (resolvedShell.Shell as FunctionComponent) ?? null;
    const Loading = resolvedShell.Loading as FunctionComponent | null;

    if (!Shell && !Loading) return null;

    const routeState: RouteRenderState = {
      Shell,
      Component: Loading ?? (() => null),
      ErrorBoundaries: [null, null],
      capabilities: match.route.capabilities ?? [],
      componentProps: {},
      data: undefined,
      params: match.params,
      routeId: match.route.id ?? "",
      url: currentUrl,
      version: ++routeStateVersion,
    };
    // The loading state renders the shell without its data.
    if (SHELL_LOADERS_ENABLED) routeState.shell = match.route.shell;
    return routeState;
  }

  async function navigate(
    to: string | UntypedRouteTarget,
    opts?: InternalNavigateOptions,
  ): Promise<void> {
    const navigationTarget =
      typeof to === "string" ? to : buildHrefUntyped(app.routes, to.route, to);

    // Before anything is aborted or superseded: a guard that runs after the
    // live navigation is aborted would cancel the navigation already on screen
    // in order to refuse the one replacing it. Traversals are guarded in the
    // `popstate` handler instead, which knows how far to put the entry back.
    if (
      BLOCKER_ENABLED &&
      !opts?._popstate &&
      !opts?._blockerChecked &&
      isBlocked(currentBrowserHref, navigationTarget, opts?.replace ? "replace" : "push", () => {
        void navigate(to, opts);
      })
    ) {
      return;
    }

    // What had focus, and the title, when the navigation started: focus the
    // app moves on its own is left alone, and a title it sets is announced.
    const focused = ACCESSIBLE_NAVIGATION_ENABLED ? document.activeElement : null;
    const title = ACCESSIBLE_NAVIGATION_ENABLED ? document.title : "";
    const generation = prefetchGeneration;
    activeNavigationAbort?.abort();
    const abortController = new AbortController();
    activeNavigationAbort = abortController;
    const navigation = abortController.signal;
    const target = resolveBrowserRouteTarget(navigationTarget);
    if (!target) {
      const safeUrl = parseSafeNavigationUrl(navigationTarget, window.location.href);
      if (safeUrl) {
        leaveToDocument(safeUrl.toString(), LeaveReason.External, opts);
      } else if (navigationTarget) {
        console.error(`[pracht] refused to navigate to unsafe URL: ${navigationTarget}`);
      }
      return;
    }

    const match = matchResolvedRoute(app, target.pathname);
    if (!match) {
      leaveToDocument(target.browserUrl, LeaveReason.Unmatched, opts);
      return;
    }
    // A page URL takes its `pracht({ trailingSlash })` spelling before it is
    // fetched or pushed, so a hand-written `/about` lands on `/about/` without
    // the server's redirect. Only matched pages: other URLs keep theirs.
    if (TRAILING_SLASH_ENABLED) {
      const urlPathname = applyTrailingSlash(target.urlPathname);
      target.browserUrl = urlPathname + target.browserUrl.slice(target.urlPathname.length);
      target.requestUrl = urlPathname + target.search;
      target.urlPathname = urlPathname;
    }

    if (match.route.hydration === "islands" || match.route.hydration === "none") {
      // Islands / no-hydration routes are served as regular documents
      // (MPA-style): their pages never load the client runtime, so client
      // rendering them here would produce a page that loses its islands
      // bootstrap. Full document navigation keeps both worlds consistent.
      leaveToDocument(target.browserUrl, LeaveReason.MpaRoute, opts);
      return;
    }

    // Expose pending state through useNavigation(). The token makes the
    // finally-settle a no-op when a newer navigation supersedes this one.
    const navigationToken = beginLoadingNavigation(createNavigationLocation(target.browserUrl));
    // A mutation landed while this navigation waited, so the state it holds
    // (prefetched, or fetched before the change) may predate it: fetch it
    // again rather than act on it. The reload navigation does not retry.
    const outdated = () =>
      PREFETCH_ENABLED && !opts?._reloadRouteState && generation !== prefetchGeneration;
    try {
      // Staying inside the shell whose data is on screen keeps that data, and
      // tells the server so it can skip the shell loader. A reload (the
      // navigation after a mutation) refreshes the shell like it does the route.
      const reusedShellState =
        SHELL_LOADERS_ENABLED &&
        committedShellState &&
        !committedShellState.prerendered &&
        match.route.shell === committedShell &&
        !opts?._reloadRouteState
          ? committedShellState
          : undefined;
      const heldShell = reusedShellState ? committedShell : undefined;

      // Start route-state fetch and module imports in parallel
      let statePromise: Promise<RouteStateResult>;
      if (
        SHELL_LOADERS_ENABLED
          ? routeNeedsServerFetch(match.route) ||
            routeNeedsShellData(match.route, reusedShellState !== undefined)
          : routeNeedsServerFetch(match.route)
      ) {
        statePromise = opts?._reloadRouteState
          ? fetchPrachtRouteState(target.requestUrl, {
              cache: "reload",
              signal: navigation,
            })
          : ((PREFETCH_ENABLED
              ? getCachedRouteState(
                  SHELL_LOADERS_ENABLED
                    ? routeStateCacheKey(target.requestUrl, heldShell)
                    : target.requestUrl,
                )
              : undefined) ??
            fetchPrachtRouteState(
              target.requestUrl,
              SHELL_LOADERS_ENABLED ? { signal: navigation, heldShell } : { signal: navigation },
            ));
      } else {
        statePromise = Promise.resolve({
          type: "data" as const,
          data: undefined,
          fontHead: NO_FONT_HEAD,
        });
      }
      const routeModPromise = startRouteImport(match);
      const shellModPromise = startShellImport(match);

      // Await route state (need it to handle redirects before rendering)
      let state: LoadedRouteState = {
        data: undefined,
        error: null,
        ...(SHELL_LOADERS_ENABLED ? { shell: reusedShellState } : null),
      };
      let fontHead: FontHeadFragments | undefined =
        match.route.hasHead === false ? NO_FONT_HEAD : undefined;
      // `head()` is stripped from the client bundle, so the server sends the
      // title along with the route state.
      let headTitle: string | undefined;
      try {
        const result = await statePromise;
        if (stale(navigation)) return;
        // Before a redirect is followed: signing in outdates "log in first".
        if (outdated()) {
          return navigate(to, { ...opts, _blockerChecked: true, _reloadRouteState: true });
        }
        if (result.type === "redirect") {
          // An opaque redirect: `redirect: "manual"` hid both the status and
          // the destination, so the client cannot resolve it. Hand the URL
          // back to the browser and let it follow the 3xx as a document
          // navigation.
          if (!result.location) {
            leaveToDocument(target.browserUrl, LeaveReason.OpaqueRedirect, opts);
            return;
          }
          const hop = (opts?._redirectHop ?? 0) + 1;
          if (hop > MAX_REDIRECT_HOPS) {
            // Let the browser follow the rest of the chain: it lands on the
            // destination, or a loop ends on the browser's error page,
            // instead of the old page staying put.
            console.error(`[pracht] too many redirects: ${result.location}`);
            leaveToDocument(target.browserUrl, LeaveReason.RedirectOverflow, opts);
            return;
          }
          const redirect = resolveRedirectTarget(result.location);
          if (redirect.unsafe) {
            console.error(`[pracht] refused to navigate to unsafe URL: ${result.location}`);
            return;
          }
          if (redirect.isCurrentLocation) return;
          if (redirect.documentUrl) {
            leaveToDocument(redirect.documentUrl, LeaveReason.Redirect, opts);
            return;
          }
          // A traversal's redirect target is a new page on the entry the
          // traversal landed on, so it replaces that entry.
          await navigate(redirect.internalPath!, {
            ...opts,
            _blockerChecked: true,
            _popstate: false,
            _redirectHop: hop,
            replace: opts?.replace || opts?._popstate,
          });
          return;
        }

        headTitle = result.title;
        if (result.type === "error") {
          if (result.error.status === 404 && app.notFound) {
            const routeModule = (await routeModPromise?.catch(() => null)) as {
              ErrorBoundary?: unknown;
            } | null;
            if (stale(navigation)) return;
            if (!routeModule?.ErrorBoundary) {
              leaveToDocument(target.browserUrl, LeaveReason.NotFound, opts);
              return;
            }
          }

          state = {
            data: undefined,
            error: result.error,
            ...(SHELL_LOADERS_ENABLED ? { shell: reusedShellState ?? result.shell } : null),
          };
          fontHead = result.fontHead ?? NO_FONT_HEAD;
        } else {
          state = {
            data: result.data,
            error: null,
            ...(SHELL_LOADERS_ENABLED ? { shell: reusedShellState ?? result.shell } : null),
          };
          if (result.fontHead) fontHead = result.fontHead;
        }
      } catch {
        if (stale(navigation)) return;
        // Network error — full page load as fallback. On a static host that
        // reload lands on the real prerendered document (or the host's 404
        // page), so it is safe there too — with two exceptions that fall
        // through and render without loader data instead:
        // - a 200.html fallback boot, where the reload would re-serve the
        //   fallback document itself and loop (`leaveToDocument` refuses it);
        // - a matched `render: "spa"` route, whose dynamic paths have no
        //   prerendered document or state file at all — a reload would land
        //   in-app navigation on the host's 404 page (or bounce through the
        //   fallback document) even though the client can render the route.
        // Off a static host the leave always happens; spelling that out lets
        // the bundler drop the static fall-through below.
        if (!IS_STATIC_TARGET) {
          leaveToDocument(target.browserUrl, LeaveReason.FetchFailed, opts);
          return;
        }
        if (
          match.route.render !== "spa" &&
          leaveToDocument(target.browserUrl, LeaveReason.FetchFailed, opts)
        ) {
          return;
        }
        if (!opts?._staticFallback) {
          fontHead = NO_FONT_HEAD;
        }
      }

      // The fallback document owns generic head metadata shared by every URL
      // it rewrites. A loaderless/headless SPA route takes the no-fetch branch
      // above, so preserve those document fonts outside the catch path too.
      if (opts?._staticFallback) fontHead = undefined;

      // Module imports started above are already in-flight. History moves only
      // once they have resolved, so the URL bar never shows a page that is not
      // on screen and a superseded navigation leaves no entry behind.
      const routeState = await resolveRouteState(
        match,
        state,
        target.requestUrl,
        routeModPromise,
        shellModPromise,
      ).catch(() => null);
      if (stale(navigation)) return;

      if (outdated()) {
        return navigate(to, { ...opts, _blockerChecked: true, _reloadRouteState: true });
      }

      if (!routeState) {
        // A route or shell chunk failed to load — typically one a newer deploy
        // removed — or the module renders nothing. A document navigation loads
        // the current build.
        leaveToDocument(target.browserUrl, LeaveReason.ChunkFailed, opts);
        return;
      }

      if (!opts?._popstate) {
        // Remember where the outgoing history entry was scrolled to before
        // this entry is replaced / a new one is pushed.
        saveScrollPosition();
        if (opts?.replace) {
          let entryState = withScrollKeyInHistoryState(history.state, currentScrollKey);
          if (BLOCKER_ENABLED) {
            currentHistoryIndex ??= 0;
            entryState = withHistoryIndex(entryState, currentHistoryIndex);
          }
          history.replaceState(entryState, "", target.browserUrl);
        } else {
          pushHistoryEntry(target.browserUrl);
        }
        // The browser URL without its fragment.
        currentDocumentPath = target.requestUrl;
        if (BLOCKER_ENABLED) currentBrowserHref = target.browserUrl;
      }

      const commit = () => {
        // A view transition runs this later: a newer navigation or a mutation
        // may have landed meanwhile.
        if (stale(navigation) || outdated()) return;
        if (IS_STATIC_TARGET) committingOpts = opts;
        afterCommitCallback = () => {
          restoreOrResetScroll(opts, target.browserUrl);
          // Another page, not a query or fragment change on this one.
          if (ACCESSIBLE_NAVIGATION_ENABLED && target.urlPathname !== announcedPathname) {
            announcedPathname = target.urlPathname;
            settlePageFocus(root, focused, title, !opts?.preserveScroll);
          }
        };
        if (fontHead) applyFontHeadFragments(fontHead);
        // Before the render, so the page's own effects can still override it
        // and the navigation announcement reads the new title.
        if (headTitle != null) document.title = headTitle;
        applyRouteState(routeState);
      };
      const useViewTransition = opts?.viewTransition ?? app.viewTransitions === true;
      await commitWithOptionalViewTransition(commit, useViewTransition);
      if (stale(navigation)) return;
      // History already shows the target, so the refetch replaces that entry.
      // A mutation after the commit refetches too: what is on screen predates it.
      if (outdated()) {
        return navigate(to, {
          ...opts,
          _blockerChecked: true,
          _reloadRouteState: true,
          replace: true,
        });
      }
    } finally {
      settleNavigation(navigationToken);
    }
  }

  /**
   * Decide what a click on an anchor means: a navigation the browser keeps, an
   * in-page fragment commit, or a client navigation.
   */
  function handleLinkClick(e: MouseEvent): void {
    const anchor = (e.target as Element).closest?.("a");
    if (!anchor) return;

    // Skip modified clicks (new tab, etc.)
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (e.defaultPrevented) return;
    if (e.button !== 0) return;

    // Skip if target opens a new window
    const target = anchor.getAttribute("target");
    if (target && target !== "_self") return;

    // Skip download links
    if (anchor.hasAttribute("download")) return;

    const href = anchor.getAttribute("href");
    if (!href) return;

    // Resolve relative URLs against the current document, matching native
    // anchor behavior. This also keeps `href="about"` and query-only links
    // inside a sub-path deploy base.
    const isFragmentHref = href.startsWith("#");
    let url: URL;
    try {
      url = new URL(href, window.location.href);
    } catch {
      return;
    }

    // Skip external origins
    if (url.origin !== window.location.origin) return;

    // In-page fragment navigation: same document, only the fragment differs.
    // Handled before the speculation check below because no document is
    // fetched here, so prerendering has nothing to activate.
    const isSameDocument =
      url.pathname + url.search === window.location.pathname + window.location.search;
    if (isSameDocument && (url.hash !== "" || isFragmentHref)) {
      e.preventDefault();
      commitFragmentNavigation(url, anchor.hasAttribute(PRESERVE_SCROLL_ATTRIBUTE));
      return;
    }

    // If the destination route opted into `prerender` speculation rules, let
    // the browser perform a normal navigation so it can activate the
    // prerendered document. Intercepting here would cancel the activation
    // and force a redundant SPA fetch of the route-state JSON. Anchors the
    // rules exclude (`rel="nofollow"`, `data-pracht-speculate="off"`) have no
    // prerendered document to activate, so they stay on the SPA path.
    const targetMatch = matchResolvedRoute(app, stripBase(url.pathname) ?? url.pathname);
    if (targetMatch && supportsSpeculationRules() && !isSpeculationSuppressed(anchor)) {
      const spec = normalizeSpeculation(targetMatch.route.speculation);
      if (spec?.mode === "prerender") return;
    }

    e.preventDefault();
    const navOptions: NavigateOptions = {};
    if (anchor.hasAttribute(PRESERVE_SCROLL_ATTRIBUTE)) navOptions.preserveScroll = true;
    if (anchor.hasAttribute(VIEW_TRANSITION_ATTRIBUTE)) navOptions.viewTransition = true;
    navigate(url.pathname + url.search + url.hash, navOptions);
  }

  function handlePopstate(): void {
    const traversedToIndex = BLOCKER_ENABLED ? readHistoryIndex(history.state) : null;

    if (traversedToIndex !== null && pendingTraversalCorrections?.delete(traversedToIndex)) {
      // The router put this entry back itself. Re-adopting the index keeps the
      // cursor honest when several traversals raced the correction.
      currentHistoryIndex = traversedToIndex;
      return;
    }

    // An entry with no index was not created by this router, so how far the
    // browser moved is unknown — and a traversal whose distance cannot be
    // measured cannot be put back. Those pass unguarded rather than being
    // blocked into a history position nobody asked for.
    if (traversedToIndex !== null && currentHistoryIndex !== null) {
      const currentIndex = currentHistoryIndex;
      const delta = traversedToIndex - currentIndex;
      if (
        delta !== 0 &&
        isBlocked(currentBrowserHref, window.location.href, "pop", () => {
          history.go(delta);
        })
      ) {
        pendingTraversalCorrections?.add(currentIndex);
        history.go(-delta);
        return;
      }
    }

    // Adopted here rather than at the bottom so the same-document fragment
    // branch below, which returns early, does not leave the router pointing at
    // the index of an entry it is no longer on.
    if (BLOCKER_ENABLED) currentHistoryIndex = traversedToIndex;

    // The history entry already changed, but the on-screen scroll position
    // still belongs to the entry we are leaving — save it under its key
    // before adopting the new entry's key. A same-document fragment
    // navigation fires popstate *before* the browser scrolls to the fragment,
    // so this still records where the outgoing entry actually was.
    saveScrollPosition();

    let nextScrollKey = readScrollKeyFromHistoryState(history.state);
    const nextDocumentPath = window.location.pathname + window.location.search;
    // A fragment navigation the router did not commit itself — `location.hash
    // = "…"`, or an anchor click it never saw — fires popstate for a brand new
    // entry rather than a traversal. Two signals separate the cases: the router
    // stamps a scroll key into `history.state` for every entry it creates, so a
    // missing key means this entry came from somewhere else; and a fragment
    // navigation cannot change the path or query. Requiring both means an
    // entry whose state was wiped by app code (a stray
    // `history.replaceState(null, …)`) is still re-resolved when the route
    // really did change.
    //
    // Link clicks no longer reach this branch: they are committed in the click
    // handler, because a repeat click on the fragment you are already at reuses
    // the entry and so arrives here indistinguishable from a traversal.
    const isFragmentNavigation = !nextScrollKey && nextDocumentPath === currentDocumentPath;

    if (!nextScrollKey) {
      nextScrollKey = generateScrollKey();
      try {
        history.replaceState(
          withScrollKeyInHistoryState(history.state, nextScrollKey),
          "",
          window.location.href,
        );
      } catch {
        // History mutation restricted — restoration degrades to scroll-to-top.
      }
    }
    currentScrollKey = nextScrollKey;

    if (isFragmentNavigation) {
      // The same route is already rendered, so there is nothing to
      // re-resolve, and this entry has no saved position to restore. The
      // browser's own scroll to the fragment is about to happen — treating
      // this as a traversal would undo it. Focus still needs help: see
      // `focusFragmentTarget`.
      const fragmentTarget = findFragmentTarget(document, window.location.hash);
      if (fragmentTarget) focusFragmentTarget(fragmentTarget);
      return;
    }

    currentDocumentPath = nextDocumentPath;
    const nextHref = nextDocumentPath + window.location.hash;
    if (BLOCKER_ENABLED) currentBrowserHref = nextHref;
    navigate(nextHref, { _popstate: true });
  }

  // Static-export SPA fallback document (200.html): the host serves it for
  // URLs with no prerendered file, so its serialized hydration state does not
  // describe the real location. Skip hydration and boot from window.location
  // once the router is registered below.
  const isStaticFallbackBoot = IS_STATIC_TARGET && options.initialState.fallback === true;

  // Static exports render 404.html once, at a synthetic path — the host then
  // serves that one file for every unknown URL. Adopt the real location so
  // useLocation() and subsequent navigation see the URL actually visited,
  // and keep the not-found page (matching the served DOM) even when the real
  // path would pattern-match a non-prerendered dynamic route.
  const isStaticNotFoundDocument =
    IS_STATIC_TARGET &&
    !isStaticFallbackBoot &&
    options.initialState.routeId === NOT_FOUND_ROUTE_ID;
  // Hydrate against the URL that produced the serialized HTML. Static
  // `404.html` adopts the visitor's real path only after hydration completes;
  // doing it before hydrate would make any location-dependent not-found tree
  // differ from its build-time DOM.
  const initialStateUrl = options.initialState.url;

  const initialTarget = resolveBrowserRouteTarget(initialStateUrl);
  const initialRequestUrl = initialTarget?.requestUrl ?? initialStateUrl;
  const initialBrowserUrl = initialTarget?.browserUrl ?? initialStateUrl;
  const initialPathname = initialTarget?.pathname ?? initialStateUrl;
  // The serialized URL produced the server/static HTML, so it must also drive
  // the first client render. Visitor-specific query parameters are published
  // after the complete hydration tree settles to keep that render identical.
  const hydrationBrowserTarget = resolveBrowserRouteTarget(
    window.location.pathname + window.location.search + window.location.hash,
  );
  // The served document says which page it rendered: the hydration state's
  // reserved route id marks the not-found page. Matching cannot be trusted
  // for it — the page is served at URLs that match no route, at URLs whose
  // matched route's loader threw `notFound()`, and (static `404.html`) at
  // paths that would pattern-match a non-prerendered dynamic route.
  const initialMatch = isStaticFallbackBoot
    ? undefined
    : options.initialState.routeId === NOT_FOUND_ROUTE_ID && app.notFound
      ? { route: app.notFound, params: {}, pathname: initialPathname }
      : matchResolvedRoute(app, initialPathname);
  // Shell data baked into an SSG or ISG document was not loaded for this
  // visitor, so the first navigation loads the shell's own. A static export
  // serves only build-time data, so there it stays.
  const initialShellState: RouteShellState | undefined =
    SHELL_LOADERS_ENABLED && "shellData" in options.initialState
      ? {
          data: options.initialState.shellData,
          prerendered:
            !IS_STATIC_TARGET &&
            (initialMatch?.route.render === "ssg" || initialMatch?.route.render === "isg"),
        }
      : undefined;
  if (initialMatch) {
    // Started here so both chunks load alongside each other, and alongside the
    // route-state request an SPA document makes below.
    const initialRoutePromise = startRouteImport(initialMatch);
    const initialShellPromise = startShellImport(initialMatch);
    let state: LoadedRouteState = {
      data: options.initialState.data,
      error: options.initialState.error ?? null,
      ...(SHELL_LOADERS_ENABLED ? { shell: initialShellState } : null),
    };

    if (initialMatch.route.render === "spa" && options.initialState.pending) {
      // Use query parameter URL to match the <link rel="preload"> tag from SSR
      const dataPromise = fetchPrachtRouteState(initialRequestUrl, { useDataParam: true });

      const pendingState = await resolveSpaPendingState(
        initialMatch,
        initialRequestUrl,
        initialShellPromise,
      );
      if (pendingState) {
        if (import.meta.env?.DEV || HYDRATION_WARNINGS_FORCED) installHydrationMismatchWarning();
        hydrate(h(RouterRoot, { initialState: pendingState }), root);
      }

      try {
        const result = await dataPromise;
        if (result.type === "redirect") {
          if (!result.location) {
            // Opaque redirect — destination unreadable. Reload the document so
            // the browser follows the 3xx itself.
            leaveToDocument(initialBrowserUrl, LeaveReason.OpaqueRedirect);
            return;
          }
          const safeRedirect = parseSafeNavigationUrl(result.location, window.location.href);
          if (!safeRedirect) {
            console.error(`[pracht] refused to navigate to unsafe URL: ${result.location}`);
            return;
          }
          // Like a server redirect, it takes over the redirecting page's entry,
          // so Back does not land on the redirect again.
          leaveToDocument(safeRedirect.toString(), LeaveReason.Redirect, { replace: true });
          return;
        }

        if (result.type === "error") {
          state = {
            data: undefined,
            error: result.error,
            ...(SHELL_LOADERS_ENABLED ? { shell: result.shell } : null),
          };
          applyFontHeadFragments(result.fontHead ?? NO_FONT_HEAD);
        } else {
          state = {
            data: result.data,
            error: null,
            ...(SHELL_LOADERS_ENABLED ? { shell: result.shell } : null),
          };
          if (result.fontHead) applyFontHeadFragments(result.fontHead);
        }
      } catch {
        if (!IS_STATIC_TARGET) {
          leaveToDocument(initialBrowserUrl, LeaveReason.FetchFailed);
          return;
        }
        // Static export: the route-state file is missing (for example a
        // stale deploy). Reloading would re-serve this same shell document
        // and fetch the same missing file again — render without loader data
        // instead of looping.
        state = { data: undefined, error: null };
      }

      const resolvedState = await resolveRouteState(
        initialMatch,
        state,
        initialRequestUrl,
        initialRoutePromise,
        initialShellPromise,
      );
      if (resolvedState) {
        applyRouteState(resolvedState);
      }
    } else {
      const initialRouteState = await resolveRouteState(
        initialMatch,
        state,
        initialRequestUrl,
        initialRoutePromise,
        initialShellPromise,
      );
      if (initialRouteState) {
        if (initialMatch.route.render === "spa") {
          render(h(RouterRoot, { initialState: initialRouteState }), root);
        } else {
          // The renderer schedules its subtree swaps in animation frames. Let
          // those queued swaps finish before attaching handlers to their DOM.
          if (
            initialMatch.route.streaming &&
            document.querySelector("preact-island[data-target]")
          ) {
            await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          }
          // Route and shell imports have settled by this point. If either uses
          // Suspense, compat's boundary handler is now in place, so the dev
          // tracker can wrap it instead of being hidden behind it later.
          if (import.meta.env?.DEV || HYDRATION_WARNINGS_FORCED) installHydrationMismatchWarning();
          markHydrating();
          // A render error no app ErrorBoundary catches escapes `hydrate()`
          // after Preact dropped every node it had not claimed yet. Unmount
          // the half-mounted tree, so none of its queued effects start, and
          // put the server markup back: the page stays readable, and links
          // and forms work as plain HTML.
          const markup = root.innerHTML;
          try {
            hydrate(h(RouterRoot, { initialState: initialRouteState }), root);
          } catch (error) {
            render(null, root);
            root.innerHTML = markup;
            if (import.meta.env?.DEV) {
              console.error(
                "[pracht] Hydration failed with a render error no ErrorBoundary caught. The " +
                  "server-rendered page stays, but is not interactive.",
              );
            }
            window.reportError?.(error);
            return;
          }
          onHydrationComplete(async () => {
            // Serialized route-state URLs are browser URLs (base included),
            // matching what a client-side navigation commits. `404.html`
            // renders at a synthetic path, so it adopts the visitor's URL
            // wholesale rather than keeping its own path.
            const hydratedTarget = isStaticNotFoundDocument
              ? hydrationBrowserTarget
              : resolveBrowserRouteTarget(initialRouteState.url);
            if (!hydrationBrowserTarget || !hydratedTarget) return;
            const nextRequestUrl = hydratedTarget.urlPathname + hydrationBrowserTarget.search;
            if (initialRouteState.url === nextRequestUrl) return;
            // With typed search params, the visitor's query — absent from a
            // prerendered document — is parsed again, and a rejected one
            // swaps in the error boundary. Otherwise only the URL moves.
            const nextState = SEARCH_ENABLED
              ? await resolveRouteState(initialMatch, state, nextRequestUrl)
              : null;

            // A navigation that committed while a Suspense boundary was
            // hydrating owns the newer state. Keeping the version makes this a
            // URL-only update, so data revalidated meanwhile survives it.
            updateRouteState?.((currentState) =>
              currentState.version === initialRouteState.version
                ? {
                    ...currentState,
                    ...(nextState && { ...nextState, version: currentState.version }),
                    // Shell data a revalidation committed meanwhile survives.
                    ...(SHELL_LOADERS_ENABLED ? { shellState: currentState.shellState } : null),
                    url: nextRequestUrl,
                  }
                : currentState,
            );
          });
        }
      }
    }
  }

  document.addEventListener("click", handleLinkClick);

  window.addEventListener("popstate", handlePopstate);

  window.__PRACHT_NAVIGATE__ = navigate;

  if (isStaticFallbackBoot) {
    const bootPath = window.location.pathname + window.location.search + window.location.hash;
    // Route matching is base-free; `stripBase` returns null only for a URL
    // outside the deploy base, which the fallback document cannot be serving.
    const bootMatch = matchResolvedRoute(app, stripBase(window.location.pathname) ?? "/");
    const isClientRoutableSpaMatch =
      bootMatch != null &&
      bootMatch.route.render === "spa" &&
      bootMatch.route.hydration !== "islands" &&
      bootMatch.route.hydration !== "none";
    if (isClientRoutableSpaMatch) {
      await navigate(bootPath, { replace: true, _staticFallback: true });
    } else if (app.notFound) {
      // No client-routable SPA match. In particular, a dynamic SSG pattern can
      // match a path that getStaticPaths() did not emit; rendering that route
      // without its missing build-time state would show invalid content or
      // crash. Render the app's not-found page client-side instead.
      const notFoundState = await resolveRouteState(
        { route: app.notFound, params: {}, pathname: window.location.pathname },
        {
          data: options.initialState.data,
          error: options.initialState.error ?? null,
          ...(SHELL_LOADERS_ENABLED ? { shell: initialShellState } : null),
        },
        window.location.pathname + window.location.search,
      );
      if (notFoundState) applyRouteState(notFoundState);
    }
  }

  // Restore the scroll position after a reload or a return from an external
  // document — with `history.scrollRestoration = "manual"` the browser no
  // longer does this for us.
  if (hadExistingScrollKey) {
    const savedPosition = scrollStore.get(currentScrollKey);
    if (savedPosition) {
      window.scrollTo(savedPosition.x, savedPosition.y);
    }
  }

  if (PREFETCH_ENABLED) {
    const warmModules: ModuleWarmFn = (match) => {
      startRouteImport(match);
      startShellImport(match);
    };
    registerPrefetchTarget(app, warmModules);
    try {
      const { setupPrefetching } = await import("./prefetch.ts");
      setupPrefetching(app, warmModules);
    } catch (error) {
      // Prefetching is an optional enhancement. A missing or stale lazy chunk
      // must not leave an otherwise hydrated page permanently "not ready".
      console.warn("[pracht] Prefetching could not be initialized.", error);
    }
  }

  // Publish readiness only after a static fallback has resolved and committed
  // its real route and optional client features have installed their listeners.
  // The fallback document starts with an empty body, so marking it ready before
  // either step finishes would violate the public test/tooling contract below.
  window.__PRACHT_ROUTER_READY__ = true;
  // Public hydration marker for test tooling: server-rendered pages look
  // interactive before the client router takes over, so tests (Playwright,
  // etc.) should wait for `html[data-pracht-hydrated]` before driving forms —
  // interacting earlier triggers native form submits instead of JS handlers.
  document.documentElement.setAttribute("data-pracht-hydrated", "true");
}

let announcer: HTMLElement | undefined;
const NO_SCROLL: FocusOptions = { preventScroll: true };

/**
 * Do what a document load does for assistive technology after a client
 * navigation to another page. Focus starts over on the page's `autofocus`
 * element, else on the body so the next Tab starts at the top, unless the app
 * already moved focus somewhere else. A visually hidden live region then reads
 * out the page: a title the app set, else its first heading, else its path
 * (the title still names the page being left).
 */
function settlePageFocus(
  root: HTMLElement,
  focused: Element | null,
  title: string,
  resetFocus: boolean,
): void {
  const body = document.body;
  const active = document.activeElement;
  if (resetFocus && (!active || active === body || active === focused)) {
    // Scrolled into view, as a document load would; the body reset is not.
    const autofocus = root.querySelector<HTMLElement>("[autofocus]");
    autofocus?.focus();
    if (document.activeElement !== autofocus) {
      // The body takes focus only while it has a tabindex; focusing it for
      // that instant moves the sequential focus starting point to the top.
      const tabindex = body.getAttribute("tabindex");
      body.tabIndex = -1;
      body.focus(NO_SCROLL);
      if (tabindex === null) body.removeAttribute("tabindex");
      else body.setAttribute("tabindex", tabindex);
    }
  }
  if (!announcer?.isConnected) {
    announcer = body.appendChild(document.createElement("div"));
    announcer.setAttribute("aria-live", "assertive");
    announcer.setAttribute("data-pracht-announcer", "");
    announcer.style.cssText = "position:fixed;clip-path:inset(50%)";
  }
  // After the route's effects, which may set the title. Emptied first so a
  // page with the same heading as the last one is still read out.
  announcer.textContent = "";
  const region = announcer;
  const doc = document;
  setTimeout(() => {
    region.textContent =
      (doc.title !== title && doc.title) ||
      root.querySelector("h1")?.textContent ||
      doc.location.pathname;
  }, 50);
}

/**
 * Fire the `hashchange` the platform would have fired for a fragment
 * navigation the router intercepted. Both URLs are absolute, as the event's
 * `oldURL`/`newURL` are specified to be.
 */
function dispatchHashChange(oldURL: string, newURL: string): void {
  let event: Event;
  try {
    event = new HashChangeEvent("hashchange", { oldURL, newURL });
  } catch {
    // Environments without the HashChangeEvent constructor still get the
    // notification, just without the URL details.
    event = new Event("hashchange");
  }
  window.dispatchEvent(event);
}

interface ViewTransitionLike {
  updateCallbackDone?: Promise<void>;
}

type ViewTransitionDocument = Document & {
  startViewTransition?: (callback: () => void | Promise<void>) => ViewTransitionLike;
};

/**
 * Commit a navigation's DOM update, optionally wrapped in
 * `document.startViewTransition()`. Falls back to a plain commit when view
 * transitions are disabled or unsupported. Resolves once the DOM update has
 * been applied (not when the transition animation finishes).
 */
async function commitWithOptionalViewTransition(
  commit: () => void,
  useViewTransition: boolean,
): Promise<void> {
  const doc = document as ViewTransitionDocument;
  if (!useViewTransition || typeof doc.startViewTransition !== "function") {
    commit();
    return;
  }

  let committed = false;
  let transition: ViewTransitionLike | undefined;
  try {
    transition = doc.startViewTransition(async () => {
      committed = true;
      commit();
      // Preact flushes state updates asynchronously — wait a macrotask so the
      // new route's DOM is in place before the transition captures snapshots.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
  } catch {
    // Defensive: a broken partial implementation must not break navigation.
  }

  try {
    await transition?.updateCallbackDone;
  } catch {
    // The transition was skipped — the DOM update itself still applied.
  }

  if (!committed) {
    commit();
  }
}

function resolveBrowserRouteTarget(to: string): BrowserRouteTarget | null {
  if (typeof window === "undefined") {
    return null;
  }

  try {
    const url = new URL(to, window.location.href);
    if (url.origin !== window.location.origin) {
      return null;
    }

    // Same origin but outside the deploy base is somebody else's app on this
    // host. Returning null hands the link back to the browser.
    const routePathname = stripBase(url.pathname);
    // A path that begins with `//` would read as another host wherever the
    // router reuses it as a relative URL (history, route-state fetches).
    if (routePathname === null || url.pathname.startsWith("//")) {
      return null;
    }

    return {
      browserUrl: url.pathname + url.search + url.hash,
      // Route paths carry no base; the browser and request URLs do.
      pathname: routePathname,
      requestUrl: url.pathname + url.search,
      search: url.search,
      urlPathname: url.pathname,
    };
  } catch {
    return null;
  }
}
