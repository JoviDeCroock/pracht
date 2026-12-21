import { h } from "preact";
import type { JSX } from "preact";
import { useContext, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { StandardSchemaV1 } from "@standard-schema/spec";

import {
  formDataToRecord,
  isApiValidationErrorBody,
  searchParamsToRecord,
  validateStandardSchema,
  type ApiValidationIssue,
} from "./api-validation.ts";
import { withBase } from "./base.ts";
import { buildHrefUntyped } from "./route-matching.ts";
import {
  getBlockerSnapshot,
  proceedBlockedNavigation,
  registerBlocker,
  resetBlockedNavigation,
  subscribeToBlocker,
  type Blocker,
  type BlockerArgs,
  type BlockerSnapshot,
  type RegisterBlockerOptions,
  type ShouldBlockNavigation,
} from "./navigation-blocker.ts";
import {
  beginSubmittingNavigation,
  createNavigationLocation,
  getNavigation,
  settleNavigation,
  subscribeToNavigation,
  type Navigation,
} from "./navigation-state.ts";
import {
  PREFETCH_ATTRIBUTE,
  PRESERVE_SCROLL_ATTRIBUTE,
  SAFE_METHODS,
  SPECULATE_ATTRIBUTE,
  VIEW_TRANSITION_ATTRIBUTE,
} from "./runtime-constants.ts";
import {
  PrachtRuntimeProvider,
  readHydrationState,
  RouteDataContext,
  RouteSearchContext,
  startApp,
  type PrachtHydrationState,
  type PrachtRuntimeProviderProps,
  type StartAppOptions,
} from "./runtime-context.ts";
import {
  CAPABILITY_EFFECT_HEADER,
  CAPABILITY_FORM_REDIRECT_HEADER,
  CAPABILITY_FORM_REQUEST_HEADER,
  CAPABILITY_SETTLED_EVENT,
  capabilityHttpPath,
} from "@pracht/capabilities";
import { clearPrefetchCache } from "./prefetch-cache.ts";
import { SERVER_ISLAND_REFRESH_EVENT } from "./server-islands-shared.ts";
import { navigateToClientLocation, parseSafeNavigationUrl } from "./runtime-client-fetch.ts";
import { navigateToUrl } from "./runtime-navigate-url.ts";
import { revalidateRouteData } from "./runtime-revalidate.ts";
import { ShellDataContext } from "./runtime-shell-data.ts";
import type {
  ApiPath,
  CapabilityEnvelope,
  CapabilityOutputFor,
  HttpCapabilityName,
  LinkPrefetchStrategy,
  LoaderData,
  LoaderLike,
  RouteDataFor,
  RouteId,
  RouteParams,
  RouteSearchOutputFor,
  RouteTarget,
  ShellDataFor,
  ShellName,
  UntypedRouteTarget,
} from "./types.ts";

/** Build-time flag: the app has server islands (see `runtime-revalidate.ts`). */
declare const __PRACHT_SERVER_ISLANDS__: boolean | undefined;

export { PrachtRuntimeProvider, readHydrationState, startApp };
export type { PrachtHydrationState, PrachtRuntimeProviderProps, StartAppOptions };
export type { Navigation, NavigationLocation } from "./navigation-state.ts";
export type {
  Blocker,
  BlockerArgs,
  BlockerHistoryAction,
  BlockerState,
  RegisterBlockerOptions,
  ShouldBlockNavigation,
} from "./navigation-blocker.ts";

/** Envelope data type for a capability name, when typegen has registered it. */
type CapabilityFormResult<TName extends string> = CapabilityEnvelope<CapabilityOutputFor<TName>>;

export interface FormProps<TName extends HttpCapabilityName = HttpCapabilityName> extends Omit<
  JSX.IntrinsicElements["form"],
  "action" | "method"
> {
  /**
   * Form action. Autocompletes API route paths registered by `pracht typegen`
   * while still accepting any URL string (dynamic segments must be
   * interpolated by the caller).
   */
  action?: ApiPath | (string & {});
  method?: string;
  /**
   * Post this form to a capability's HTTP projection instead of an `action`
   * URL — the same endpoint agents call, so the human form and the agent
   * tool literally share one contract. Fields are coerced onto the
   * capability's input schema server-side; after a successful submission the
   * active route's data revalidates automatically. Works without JavaScript:
   * the endpoint accepts the form-encoded fallback and redirects back to the
   * page. Set `action` explicitly for capabilities with a custom
   * `expose.http.path`; root-absolute actions receive the deploy base. A
   * button-level `formaction` is native child markup, so wrap a local
   * root-absolute override with `withBase()` when the app uses a deploy base.
   *
   * Only http-exposed capabilities are accepted: a private one has no endpoint
   * to post to, so naming it here is a compile error rather than a 404 at
   * submit time. Before `pracht typegen` has run, any name is accepted.
   */
  capability?: TName;
  /** Called with the typed envelope after a `capability` submission settles. */
  onCapabilityResult?: (envelope: CapabilityFormResult<TName>) => void;
  /**
   * Standard Schema validated against the form's data (one entry per field,
   * arrays for repeated fields) before submitting. When validation fails the
   * request is skipped and `onValidationIssues` fires with the issues.
   */
  schema?: StandardSchemaV1;
  /**
   * Called with normalized validation issues when the client-side `schema`
   * rejects a submission, or when the server responds with the standardized
   * validation failure produced by `defineApi()` (HTTP 400/422,
   * `{ error: "validation", issues }`).
   */
  onValidationIssues?: (issues: ApiValidationIssue[]) => void;
  /**
   * Called with the server's response for every non-redirect fetch
   * submission — success payloads (2xx) and failures (4xx/5xx) alike. Read
   * the body with `response.json()`; validation-issue handling parses a
   * clone, so the body is never consumed before this callback.
   */
  onResponse?: (response: Response) => void;
  /**
   * For a `GET` form: navigate to the action with the form's fields as its
   * query through the client router (no document reload, loader data fetched
   * like any navigation) instead of the browser's native submission.
   * Cross-origin actions stay native. Off by default.
   */
  clientNavigation?: boolean;
}

/**
 * Carried by `LinkProps["href"]` purely so the compiler error names the fix.
 *
 * Omitting `href` from the props type leaves TypeScript to guess: it reports
 * `Property 'href' does not exist … Did you mean 'ref'?`, which sends the
 * reader looking for a typo rather than at the actual API. `href` is the
 * muscle-memory prop from every other router, so this is the first wall a new
 * app hits — and the runtime accepted it, so `pracht dev` said nothing either
 * (that part is guarded in `Link` itself). A single-value string type puts the
 * guidance in the error message.
 *
 * Two callers hit it, so the sentence has to read correctly for both. One wrote
 * `href` instead of `route`. The other already wrote `route` and reached the
 * error through a spread — JSX does not excess-property-check spreads, so an
 * `href` arriving that way used to compile and be silently dropped; naming only
 * the first case would tell that author to do what they already did.
 *
 * Keep it under ~260 characters as TypeScript prints it. Both TypeScript 5.4
 * and 6.0 print a 261-character type in full and truncate a 361-character one
 * with `...`, which would swallow the end of the sentence.
 */
export type LinkHrefGuidance =
  "`href` is not a <Link> prop: <Link> builds its own href from `route` and `params`. Use a generated route id with <Link route={routeId}>, a plain <a href> for external and user-provided URLs, or omit href from the props you spread here.";

/**
 * `JSX.IntrinsicElements["a"]`, not `JSX.HTMLAttributes`. Preact keeps the
 * anchor-specific attributes — `target`, `rel`, `download`, `ping`,
 * `referrerpolicy`, `hreflang` — on the anchor interface, so basing `LinkProps`
 * on the generic one rejected all of them: `<Link route="home" target="_blank">`
 * did not typecheck. It also meant the `Omit<…, "href">` below removed nothing,
 * because `href` was never in the generic interface either; that, not the
 * `Omit`, is why the compiler used to answer `<Link href>` with
 * `Did you mean 'ref'?`.
 */
export type LinkProps<TRoute extends RouteId = RouteId> = Omit<JSX.IntrinsicElements["a"], "href"> &
  RouteTarget<TRoute> & {
    /**
     * Not a real prop — see {@link LinkHrefGuidance}. `<Link>` builds its own
     * `href` from `route` and `params`.
     */
    href?: LinkHrefGuidance;
    /**
     * Prefetch strategy for this link, overriding the route-level strategy:
     * `"intent"` (hover/focus), `"viewport"` (IntersectionObserver),
     * `"render"` (as soon as the link mounts), or `"none"`. When omitted the
     * route's `prefetch` meta applies (default: `"intent"`).
     */
    prefetch?: LinkPrefetchStrategy;
    /** Keep the current scroll position when this link navigates. */
    preserveScroll?: boolean;
    /**
     * Wrap the navigation triggered by this link in
     * `document.startViewTransition()` when supported.
     */
    viewTransition?: boolean;
    /**
     * Opt this link out of (`false`) or back into (`true`) the browser's
     * speculation rules, overriding any enclosing
     * `data-pracht-speculate="off"` scope. Independent of `prefetch`, which
     * controls the JS route-state prefetch; disable both on links with side
     * effects.
     */
    speculate?: boolean;
  };

const validatedNativeSubmissions = new WeakSet<HTMLFormElement>();

export interface Location {
  pathname: string;
  search: string;
}

export type ReadonlyURLSearchParams = Omit<URLSearchParams, "append" | "delete" | "set" | "sort">;

class PrachtReadonlyURLSearchParams extends URLSearchParams {
  readonly #mutationError =
    "useSearchParams() is read-only. Navigate to a new URL to change the query string.";

  override append(_name: string, _value: string): never {
    throw new TypeError(this.#mutationError);
  }

  override delete(_name: string, _value?: string): never {
    throw new TypeError(this.#mutationError);
  }

  override set(_name: string, _value: string): never {
    throw new TypeError(this.#mutationError);
  }

  override sort(): never {
    throw new TypeError(this.#mutationError);
  }
}

/**
 * Read the active route's loader data.
 *
 * Passing a route id is a typing shortcut, not a lookup: the runtime holds
 * exactly one route's data, the one on screen. The argument is still honoured
 * — asking for a route that is not the active one throws rather than handing
 * back another route's data under the requested route's type.
 */
export function useRouteData<TRoute extends RouteId>(routeId: TRoute): RouteDataFor<TRoute>;
export function useRouteData<TLoader extends LoaderLike>(): LoaderData<TLoader>;
export function useRouteData<TData = unknown>(): TData;
export function useRouteData(routeId?: string): unknown {
  return useActiveRuntime("useRouteData", routeId)?.data;
}

/**
 * Read the active route's parsed search params: the output of the route
 * module's `search` schema, or the raw query record (one string per key, an
 * array for repeated keys) when it exports none. Like `useRouteData()`, the
 * route id is a typing shortcut that must name the active route.
 *
 * The value tracks the URL: a client navigation re-parses it with the same
 * schema the server ran, so it never disagrees with what the loader saw.
 */
export function useSearch<TRoute extends RouteId>(routeId: TRoute): RouteSearchOutputFor<TRoute>;
export function useSearch<TSearch = unknown>(): TSearch;
export function useSearch(routeId?: string): unknown {
  useActiveRuntime("useSearch", routeId);
  const search = useContext(RouteSearchContext);
  const { search: query } = useLocation();
  // Without a schema the client router leaves `search` unset; the raw record
  // is derived here so it stays in step with the URL.
  return useMemo(() => search ?? searchParamsToRecord(new URLSearchParams(query)), [search, query]);
}

function useActiveRuntime(hook: string, routeId: string | undefined) {
  const runtime = useContext(RouteDataContext);
  if (routeId !== undefined && runtime && runtime.routeId !== routeId) {
    // The long form is dev-only: `import.meta.env.DEV` folds to `false` in a
    // production bundle, so shipping apps carry the short message alone.
    throw new Error(
      import.meta.env?.DEV
        ? `${hook}(${JSON.stringify(routeId)}) was called inside route ${JSON.stringify(runtime.routeId)}. ` +
            "A component can only read the state of the route it renders under — drop the route id " +
            "to read the active route's state, or pass the value down as a prop."
        : `${hook}: ${routeId} is not the active route (${runtime.routeId})`,
    );
  }
  return runtime;
}

/**
 * Read the loader data of the shell the active route renders under, from the
 * shell itself or from any route inside it.
 *
 * Like `useRouteData(id)`, the shell name is a typing shortcut that is still
 * honoured: naming a shell the active route does not render under throws.
 * Returns `undefined` when the shell has no loader, and wherever the shell
 * renders before or without its data — the `render: "spa"` loading state, and
 * an error boundary rendered after the shell loader itself failed.
 */
export function useShellData<TShell extends ShellName>(
  shell: TShell,
): ShellDataFor<TShell> | undefined;
export function useShellData<TLoader extends LoaderLike>(): LoaderData<TLoader> | undefined;
export function useShellData<TData = unknown>(): TData | undefined;
export function useShellData(shell?: string): unknown {
  const runtime = useContext(RouteDataContext);
  const shellData = useContext(ShellDataContext);
  if (shell !== undefined && shellData && shellData.shell !== shell) {
    throw new Error(
      import.meta.env?.DEV
        ? `useShellData(${JSON.stringify(shell)}) was called while route ${JSON.stringify(runtime?.routeId)} ` +
            `renders under ${shellData.shell === undefined ? "no shell" : `shell ${JSON.stringify(shellData.shell)}`}. ` +
            "Drop the shell name to read the active shell's data."
        : `useShellData: ${shell} is not the active shell (${shellData.shell})`,
    );
  }
  return shellData?.data;
}

export function useLocation(): Location {
  const url =
    useContext(RouteDataContext)?.url ??
    (typeof window !== "undefined" ? window.location.pathname + window.location.search : "/");
  return parseLocation(url);
}

/** Read the current URL search parameters reactively. */
export function useSearchParams(): ReadonlyURLSearchParams {
  const { search } = useLocation();
  return useMemo(() => new PrachtReadonlyURLSearchParams(search), [search]);
}

/** A new query string: a string, `URLSearchParams`, or a record of fields. */
export type SearchParamsInit =
  | string
  | URLSearchParams
  | Record<string, string | readonly string[] | null | undefined>;

export interface SetSearchParamsOptions {
  /** Replace the current history entry instead of pushing a new one. */
  replace?: boolean;
  /** Keep the scroll position, as a filter or search box usually wants. */
  preserveScroll?: boolean;
}

export type SetSearchParams = (
  next: SearchParamsInit | ((current: URLSearchParams) => SearchParamsInit),
  options?: SetSearchParamsOptions,
) => Promise<void>;

function setSearchParams(
  next: SearchParamsInit | ((current: URLSearchParams) => SearchParamsInit),
  options?: SetSearchParamsOptions,
): Promise<void> {
  let init = typeof next === "function" ? next(new URLSearchParams(window.location.search)) : next;
  if (typeof init === "object" && !(init instanceof URLSearchParams)) {
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(init)) {
      for (const item of typeof value === "string" ? [value] : (value ?? [])) {
        params.append(name, item);
      }
    }
    init = params;
  }
  const url = new URL(window.location.href);
  url.search = new URLSearchParams(init).toString();
  url.hash = "";
  return navigateToUrl(url, options);
}

/**
 * Change the query string of the current page. The setter navigates to the
 * same path with the new query, through the client router when the page has
 * one (loaders re-run, `useSearchParams()` updates), else as a document load.
 * Pass a function to derive the new query from the current one.
 */
export function useSetSearchParams(): SetSearchParams {
  return setSearchParams;
}

export function useParams(): RouteParams {
  return useContext(RouteDataContext)?.params ?? {};
}

export function useRevalidate() {
  const runtime = useContext(RouteDataContext);

  return () => revalidateRouteData(runtime);
}

/**
 * Reactive pending state for the current client navigation or `<Form>`
 * submission. Returns `{ state: "idle" }` when nothing is in flight,
 * `{ state: "loading", location }` while the router fetches and commits a
 * navigation, and `{ state: "submitting", location, formData }` while a
 * `<Form>` submission is awaiting its response. During SSR it always
 * returns the idle state.
 */
export function useNavigation(): Navigation {
  const [navigation, setNavigation] = useState<Navigation>(getNavigation);

  useEffect(() => {
    // Re-sync in case a navigation started between render and effect.
    setNavigation(getNavigation());
    return subscribeToNavigation(setNavigation);
  }, []);

  return navigation;
}

/**
 * Guard client navigations away from the current route.
 *
 * Pass `true` (or a predicate over the pending navigation) to stop link
 * clicks, `useNavigate()` calls, and back/forward traversals before they
 * commit, then resolve the returned blocker with `proceed()` or `reset()`:
 *
 * ```tsx
 * const blocker = useBlocker(form.isDirty);
 *
 * return blocker.state === "blocked" ? (
 *   <dialog open>
 *     <p>Discard your unsaved changes?</p>
 *     <button onClick={blocker.proceed}>Discard</button>
 *     <button onClick={blocker.reset}>Keep editing</button>
 *   </dialog>
 * ) : null;
 * ```
 *
 * Full document unloads — reloads, closed tabs, links to another origin — are
 * guarded too, through `beforeunload` and the browser's own dialog. Opt out
 * with `{ beforeUnload: false }`. Those calls receive
 * `nextLocation: null`, because the destination is not the router's to know.
 *
 * Render at most one blocker at a time; a second registration wins and warns
 * in development. During SSR the returned blocker is always unblocked.
 */
export function useBlocker(
  shouldBlock: boolean | ShouldBlockNavigation,
  options?: RegisterBlockerOptions,
): Blocker {
  const beforeUnload = options?.beforeUnload !== false;
  const [snapshot, setSnapshot] = useState<BlockerSnapshot>(getBlockerSnapshot);

  // Read through a ref so a predicate closing over fresh state does not have
  // to be memoized to stay correct, and so re-registering is not the price of
  // a changed dependency.
  const shouldBlockRef = useRef(shouldBlock);
  shouldBlockRef.current = shouldBlock;

  useEffect(() => {
    const unregister = registerBlocker(
      (args: BlockerArgs) => {
        const value = shouldBlockRef.current;
        return typeof value === "function" ? value(args) : value;
      },
      { beforeUnload },
    );
    // Re-sync in case a navigation was blocked between render and effect.
    setSnapshot(getBlockerSnapshot());
    const unsubscribe = subscribeToBlocker(() => setSnapshot(getBlockerSnapshot()));
    return () => {
      unsubscribe();
      unregister();
    };
  }, [beforeUnload]);

  return useMemo(
    () => ({
      state: snapshot.state,
      location: snapshot.location,
      proceed: proceedBlockedNavigation,
      reset: resetBlockedNavigation,
    }),
    [snapshot],
  );
}

export function Link<TRoute extends RouteId>(props: LinkProps<TRoute>) {
  const runtime = useContext(RouteDataContext);
  const routes = runtime?.routes ?? globalThis.__PRACHT_ROUTE_DEFINITIONS__;
  if (!routes) {
    throw new Error("<Link route=...> must render inside a pracht route tree.");
  }

  const linkProps = props as unknown as Record<string, unknown> &
    UntypedRouteTarget & {
      href?: unknown;
      prefetch?: LinkPrefetchStrategy;
      preserveScroll?: boolean;
      viewTransition?: boolean;
      speculate?: boolean;
    };
  const { route, href, prefetch, speculate } = linkProps;

  // `<Link href="/blog">` is a TypeScript error, but untyped JSX and JS callers
  // can still reach here, including through a spread alongside a valid route.
  // Fail directly instead of letting a missing id produce an unrelated error
  // or silently overwriting the supplied href. Dev-only, like the rest of
  // pracht's authoring diagnostics.
  if (import.meta.env?.DEV !== false && (typeof route !== "string" || href !== undefined)) {
    throw new Error(
      "<Link> navigates by route id, not href: use a generated route id with " +
        "<Link route={routeId}> (with `params` for dynamic segments), or a plain <a href> for " +
        "external and user-provided URLs.",
    );
  }

  // One object for the anchor, built in place: a link-heavy server render
  // pays for every allocation and for every attribute key the renderer has to
  // inspect, so router attributes are only set when they carry a value.
  const anchorProps: Record<string, unknown> = {};
  for (const name in linkProps) {
    if (!isLinkOnlyProp(name)) anchorProps[name] = linkProps[name];
  }
  anchorProps.href = buildHrefUntyped(routes, route, linkProps);
  // Read by the client router's click handler and the prefetch listeners.
  if (prefetch !== undefined) anchorProps[PREFETCH_ATTRIBUTE] = prefetch;
  if (linkProps.preserveScroll) anchorProps[PRESERVE_SCROLL_ATTRIBUTE] = "";
  if (linkProps.viewTransition) anchorProps[VIEW_TRANSITION_ATTRIBUTE] = "";
  if (speculate !== undefined) anchorProps[SPECULATE_ATTRIBUTE] = speculate ? "on" : "off";
  return h<JSX.IntrinsicElements["a"]>("a", anchorProps as JSX.IntrinsicElements["a"]);
}

/** Props `<Link>` consumes or owns instead of passing through to its `<a>`. */
function isLinkOnlyProp(name: string): boolean {
  switch (name) {
    case "route":
    case "params":
    case "search":
    case "hash":
    case "href":
    case "prefetch":
    case "preserveScroll":
    case "viewTransition":
    case "speculate":
    // The router's own attributes come only from the props above, as they
    // did when the computed values overwrote whatever the caller passed.
    case PREFETCH_ATTRIBUTE:
    case PRESERVE_SCROLL_ATTRIBUTE:
    case VIEW_TRANSITION_ATTRIBUTE:
    case SPECULATE_ATTRIBUTE:
      return true;
    default:
      return false;
  }
}

export function Form<TName extends HttpCapabilityName = HttpCapabilityName>(
  props: FormProps<TName>,
) {
  const {
    onSubmit,
    method,
    action,
    capability,
    onCapabilityResult,
    schema,
    onValidationIssues,
    onResponse,
    clientNavigation,
    ...rest
  } = props;
  // Capability forms post to the capability's HTTP projection; the action
  // attribute keeps the no-JS fallback working (the endpoint accepts
  // form-encoded bodies and redirects document posts back on success).
  // Capability endpoints are declared without the deploy base, so the URL the
  // browser posts to gets it back.
  const actionAttribute = capability ? withBase(action ?? capabilityHttpPath(capability)) : action;

  return h("form", {
    ...rest,
    method: capability ? "post" : method,
    action: actionAttribute,
    onSubmit: async (event: Event) => {
      const form = event.currentTarget;
      if (!(form instanceof HTMLFormElement)) {
        return;
      }
      if (validatedNativeSubmissions.delete(form)) {
        return;
      }

      onSubmit?.(event as never);
      if (event.defaultPrevented) {
        return;
      }

      const submitter =
        typeof SubmitEvent !== "undefined" && event instanceof SubmitEvent ? event.submitter : null;
      const nativeSubmitter =
        (submitter instanceof HTMLButtonElement || submitter instanceof HTMLInputElement) &&
        submitter.form === form
          ? submitter
          : undefined;

      if (capability) {
        const submitterAction = nativeSubmitter?.getAttribute("formaction");
        const endpoint = submitterAction ?? actionAttribute ?? form.action;
        const endpointUrl = parseSafeNavigationUrl(endpoint, window.location.href);
        if (!endpointUrl) {
          event.preventDefault();
          console.error(`[pracht] refused to submit capability form to unsafe URL: ${endpoint}`);
          return;
        }
        const isCrossOriginEndpoint = endpointUrl.origin !== window.location.origin;
        // A cross-origin form target cannot participate in the enhanced
        // response handshake. Let the browser perform the native submission
        // so redirects and authentication flows retain document semantics.
        if (isCrossOriginEndpoint && !schema) {
          return;
        }
        event.preventDefault();
        const formData = new FormData(form, nativeSubmitter);

        // A cross-origin endpoint cannot take part in the enhanced handshake,
        // so this submission ends as a document navigation. Decided here,
        // before any pending state is published: entering `submitting` and
        // then settling it as `form.requestSubmit()` starts that navigation
        // would re-enable a button gated on `useNavigation()` while the page
        // is already leaving. Only `schema` forms reach this — without one the
        // handler returned above and let the browser submit natively.
        if (isCrossOriginEndpoint) {
          if (schema) {
            const result = await validateStandardSchema(schema, formDataToRecord(formData), "body");
            if (result.issues) {
              onValidationIssues?.(result.issues);
              return;
            }
          }
          validatedNativeSubmissions.add(form);
          try {
            form.requestSubmit(nativeSubmitter);
          } finally {
            validatedNativeSubmissions.delete(form);
          }
          return;
        }

        // Published before the first `await` below, so the pending state shows
        // on the frame the visitor submitted rather than a chunk fetch later.
        // Every exit from here on runs through the `finally` that settles it.
        const navigationToken = beginSubmittingNavigation(
          createNavigationLocation(endpoint),
          formData,
        );
        let envelope: CapabilityEnvelope;
        let response: Response | undefined;
        try {
          // This branch dispatches CAPABILITY_SETTLED_EVENT below, so it owns
          // installing the listener that acts on it. Imported here — lazily,
          // and only once a capability submission is actually under way — so a
          // `<Form action=…>` app never pulls the revalidation runtime into
          // its bundle. `event.preventDefault()` above already ran, so
          // awaiting is safe: the browser will not fall back to a native
          // submission.
          try {
            const revalidation = await import("./runtime-capability-revalidate.ts");
            revalidation.ensureCapabilityRevalidation();
          } catch (error: unknown) {
            // The chunk is unreachable — a tab left open across a deploy, or
            // an offline page — or the module threw while evaluating. Losing
            // automatic route revalidation is a far smaller failure than
            // losing the submission itself, so carry on: the request still
            // goes out and still reports its result. Say so in development,
            // where a module-eval bug would otherwise be silent.
            if (import.meta.env?.DEV) {
              console.warn(
                `[pracht] <Form capability="${capability}"> could not load the route revalidation runtime; ` +
                  "the submission continues, but route data will not refresh automatically.",
                error,
              );
            }
          }

          if (schema) {
            const result = await validateStandardSchema(schema, formDataToRecord(formData), "body");
            if (result.issues) {
              onValidationIssues?.(result.issues);
              return;
            }
          }

          clearPrefetchCache();
          try {
            response = await fetch(endpoint, {
              method: "POST",
              body: formData,
              credentials: "same-origin",
              headers: { [CAPABILITY_FORM_REQUEST_HEADER]: "1" },
            });
            const enhancedRedirect = response.headers.get(CAPABILITY_FORM_REDIRECT_HEADER);
            if (
              enhancedRedirect ||
              response.redirected ||
              (response.status >= 300 && response.status < 400)
            ) {
              const location =
                enhancedRedirect ??
                (response.redirected ? response.url : response.headers.get("location"));
              await navigateToClientLocation(location ?? endpoint, { reloadRouteState: true });
              return;
            }
            try {
              envelope = (await response.clone().json()) as CapabilityEnvelope;
            } catch {
              envelope = {
                ok: false,
                error: {
                  code: "invalid_response",
                  message: `Capability endpoint returned a non-JSON response (status ${response.status}).`,
                },
              };
            }
          } catch (error: unknown) {
            envelope = {
              ok: false,
              error: {
                code: "network_error",
                message: error instanceof Error ? error.message : String(error),
              },
            };
          }
        } finally {
          settleNavigation(navigationToken);
        }

        if (response) {
          onResponse?.(response);
        }
        if (envelope.ok) {
          form.reset();
        }
        // The runtime provider revalidates route data on this event. The
        // server returns the matched capability's effect class so read-only
        // form submissions avoid invalidating the active route.
        window.dispatchEvent(
          new CustomEvent(CAPABILITY_SETTLED_EVENT, {
            detail: {
              name: capability,
              ok: envelope.ok,
              effect: response?.headers.get(CAPABILITY_EFFECT_HEADER) ?? null,
            },
          }),
        );
        onCapabilityResult?.(envelope as CapabilityFormResult<TName>);
        return;
      }

      const submitterMethod = nativeSubmitter?.getAttribute("formmethod") || undefined;
      const formMethod = (submitterMethod ?? method ?? form.method ?? "post").toUpperCase();
      const isSafeMethod = SAFE_METHODS.has(formMethod);
      // Results meant for another browsing context stay a native submission.
      const formTarget = nativeSubmitter?.getAttribute("formtarget") ?? form.getAttribute("target");
      const navigatesHere = clientNavigation && (!formTarget || formTarget === "_self");
      if (isSafeMethod && !schema && !navigatesHere) {
        return;
      }

      const submitterAction = nativeSubmitter?.getAttribute("formaction");
      const actionUrl = submitterAction ?? action ?? form.action;
      const actionTarget = parseSafeNavigationUrl(actionUrl, window.location.href);
      const isCrossOriginAction =
        actionTarget !== null && actionTarget.origin !== window.location.origin;
      // Cross-origin targets cannot participate in Pracht's custom redirect
      // handshake: its request header would force a CORS preflight that a
      // normal form post does not need. Preserve native form semantics, while
      // still intercepting first when a shared client schema must run.
      if (isCrossOriginAction && !schema) {
        return;
      }

      event.preventDefault();
      const formData = new FormData(form, nativeSubmitter);

      if (schema) {
        const result = await validateStandardSchema(schema, formDataToRecord(formData), "body");
        if (result.issues) {
          onValidationIssues?.(result.issues);
          return;
        }
      }

      if (isSafeMethod && navigatesHere) {
        const { navigateFormGet } = await import("./runtime-navigate-url.ts");
        if (await navigateFormGet(submitterAction ?? form.getAttribute("action"), formData)) return;
      }

      if (isSafeMethod || isCrossOriginAction) {
        validatedNativeSubmissions.add(form);
        try {
          form.requestSubmit(nativeSubmitter);
        } finally {
          validatedNativeSubmissions.delete(form);
        }
        return;
      }

      // Expose the in-flight submission through useNavigation().
      const navigationToken = beginSubmittingNavigation(
        createNavigationLocation(actionUrl),
        formData,
      );
      try {
        // Opt into the same redirect handshake capability forms use. Pracht
        // API dispatch turns a 3xx into a readable 204 response carrying the
        // target, so fetch neither loads the destination before the router
        // does nor tries to CORS-fetch an external login/SSO page.
        const response = await fetch(actionUrl, {
          method: formMethod,
          body: formData,
          credentials: "same-origin",
          headers: { [CAPABILITY_FORM_REQUEST_HEADER]: "1" },
        });
        // After the response, like `apiFetch()`: a prefetch cached while the
        // request was in flight predates the mutation too.
        clearPrefetchCache();

        const enhancedRedirect = response.headers.get(CAPABILITY_FORM_REDIRECT_HEADER);
        if (
          enhancedRedirect ||
          response.redirected ||
          (response.status >= 300 && response.status < 400)
        ) {
          const location =
            enhancedRedirect ??
            (response.redirected ? response.url : response.headers.get("location"));
          await navigateToClientLocation(location ?? actionUrl, { reloadRouteState: true });
        } else {
          if ((response.status === 400 || response.status === 422) && onValidationIssues) {
            const body = await response
              .clone()
              .json()
              .catch(() => null);
            if (isApiValidationErrorBody(body)) {
              onValidationIssues(body.issues);
            }
          }
          onResponse?.(response);
          if (
            (typeof __PRACHT_SERVER_ISLANDS__ === "undefined" || __PRACHT_SERVER_ISLANDS__) &&
            response.ok
          ) {
            window.dispatchEvent(new Event(SERVER_ISLAND_REFRESH_EVENT));
          }
        }
      } finally {
        settleNavigation(navigationToken);
      }
    },
  } as JSX.IntrinsicElements["form"]);
}

export function parseLocation(value: string): Location {
  const url = new URL(value, "http://pracht.local");
  return {
    pathname: url.pathname,
    search: url.search,
  };
}
