import { rehydrateDeferredData, type DeferredHydrationReference } from "./defer.ts";
import { createContext, h } from "preact";
import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useState } from "preact/hooks";

import { EMPTY_ROUTE_PARAMS, HYDRATION_STATE_ELEMENT_ID } from "./runtime-constants.ts";
import { decodeRouteData, mayContainEncodedRouteData } from "./route-data-codec.ts";
import type { HrefRouteDefinition, RouteParams } from "./types.ts";

// `client.richData` (see route-data-codec.ts). Declared in this module rather
// than imported: Rolldown folds the condition only within a module, so an
// imported flag would keep the codec chunk in every multi-chunk build.
declare const __PRACHT_RICH_DATA__: boolean | undefined;
const RICH_ROUTE_DATA =
  typeof __PRACHT_RICH_DATA__ !== "undefined" && __PRACHT_RICH_DATA__ === true;
// Shell loader support (see runtime-client-fetch.ts), `false` when no shell in
// the build exports a `loader`.
declare const __PRACHT_SHELL_LOADERS__: boolean | undefined;
const SHELL_LOADERS_ENABLED =
  typeof __PRACHT_SHELL_LOADERS__ === "undefined" || __PRACHT_SHELL_LOADERS__ !== false;
// `false` when no route in the build streams, the only way hydration state
// carries `deferred` references.
declare const __PRACHT_STREAMING__: boolean | undefined;
const STREAMING_ENABLED = typeof __PRACHT_STREAMING__ === "undefined" || __PRACHT_STREAMING__;

export interface PrachtHydrationState<TData = unknown> {
  url: string;
  routeId: string;
  data: TData;
  /** The shell loader's data; absent when the shell has no loader. */
  shellData?: unknown;
  /** Out-of-band locations replaced with Deferred values during streamed hydration. */
  deferred?: DeferredHydrationReference[];
  error?: import("./runtime-errors.ts").SerializedRouteError | null;
  pending?: boolean;
  /** The app root's `dehydrate()` snapshot, when it produced one. */
  root?: unknown;
  /**
   * Marks the static-export SPA fallback document (`200.html`). The document
   * is served for URLs with no prerendered file, so the client router ignores
   * the serialized `url` and boots from `window.location` instead.
   */
  fallback?: boolean;
}

export interface StartAppOptions<TData = unknown> {
  initialData?: TData;
}

declare global {
  var __PRACHT_ROUTE_DEFINITIONS__: readonly HrefRouteDefinition[] | undefined;

  interface Window {
    __PRACHT_STATE__?: PrachtHydrationState;
  }
}

export interface PrachtRuntimeValue {
  data: unknown;
  params: RouteParams;
  routeId: string;
  routes?: readonly HrefRouteDefinition[];
  url: string;
  /** True while this provider still owns the router's active route state. */
  isCurrent?: () => boolean;
  setData: (data: unknown) => void;
  /**
   * @internal Stable for the provider's lifetime, unlike the value itself:
   * orders overlapping revalidations started from different renders.
   */
  revalidation?: object;
}

export const RouteDataContext = createContext<PrachtRuntimeValue | undefined>(undefined);

/**
 * The active route's parsed search params (see `useSearch()`). Kept out of
 * `RouteDataContext` so an app whose routes export no `search` schema renders
 * no provider for it, and its client bundle carries none of this plumbing.
 */
export const RouteSearchContext = /* @__PURE__ */ createContext<unknown>(undefined);

/**
 * Runtime values of every mounted provider, in mount order.
 *
 * Effect-driven revalidation (`runtime-capability-revalidate.ts`) reads this
 * instead of the provider subscribing to `CAPABILITY_SETTLED_EVENT` itself:
 * the listener is only installed by code that can *dispatch* the event, so an
 * app with no capabilities never pulls the revalidation machinery — or
 * `@pracht/capabilities` — into its client bundle. Keeping the set live rather
 * than registering a subscriber also makes the two independent of ordering: a
 * provider that mounted before the first `callCapability()` is still found.
 */
const mountedRuntimes = new Set<PrachtRuntimeValue>();

/** @internal Live runtime values of the currently mounted providers. */
export function getMountedRuntimes(): ReadonlySet<PrachtRuntimeValue> {
  return mountedRuntimes;
}

/** Props for {@link PrachtRuntimeProvider}. */
// A type alias, not an interface: aliases are assignable to
// `Record<string, unknown>`, which callers rely on when forwarding props.
export type PrachtRuntimeProviderProps<TData = unknown> = {
  children: ComponentChildren;
  /**
   * The route's loader data; `undefined` for a route without a loader.
   */
  data: TData;
  /**
   * The matched route params. Defaults to `{}`.
   */
  params?: RouteParams;
  /**
   * The active route's id, which `useRouteData(id)` and `useSearch(id)` must name.
   */
  routeId: string;
  /**
   * The route table `<Link route>` builds its `href` from, such as `routes`
   * from `src/pracht-routes.ts`. Pass it whenever a component below renders a
   * `<Link route>`.
   */
  routes?: readonly HrefRouteDefinition[];
  /**
   * Set by the router: a new value discards data committed by `useRevalidate()`. Leave it out.
   */
  stateVersion?: number;
  /**
   * The current URL, path plus query string, such as `/projects/pracht?tab=activity`.
   */
  url: string;
  /**
   * Set by the router. Leave it out.
   */
  isCurrent?: () => boolean;
};

/**
 * Supplies the active route's state to the components below it: the data
 * `useRouteData()` returns, `useParams()`, the URL behind `useLocation()` and
 * `useSearchParams()`, and the route table `<Link route>` builds its `href`
 * from. The router and the server renderer wrap every page in one.
 *
 * Render it yourself to use those hooks outside the pracht runtime, such as in
 * a component test or a Storybook story. Without it, `useRouteData()` returns
 * `undefined`, `useParams()` returns `{}`, `useLocation()` reads
 * `window.location` in the browser (`/` on the server), and `<Link route>`
 * throws when no route table is available. It does not supply `useNavigate()`,
 * `useShellData()`, or schema-parsed `useSearch()` values.
 *
 * ```tsx
 * import { PrachtRuntimeProvider } from "@pracht/core";
 * import { routes } from "../pracht-routes";
 *
 * <PrachtRuntimeProvider
 *   routeId="projects-slug"
 *   url="/projects/pracht"
 *   data={data}
 *   params={{ slug: "pracht" }}
 *   routes={routes}
 * >
 *   <ProjectHeader />
 * </PrachtRuntimeProvider>;
 * ```
 */
export function PrachtRuntimeProvider<TData>({
  children,
  data,
  params = EMPTY_ROUTE_PARAMS,
  routeId,
  routes,
  stateVersion = 0,
  url,
  isCurrent,
}: PrachtRuntimeProviderProps<TData>) {
  registerRuntimeRoutes(routes);

  // A locally committed value (revalidation) is stored with the props that
  // were current when it was committed, so later renders can tell whether it
  // still belongs to the route on screen.
  const [routeDataState, setRouteDataState] = useState(() => ({
    data,
    routeId,
    source: data,
    stateVersion,
    url,
  }));
  // A new route state (navigation) supersedes anything committed for the
  // previous one. This is derived during render rather than reset from an
  // effect so it cannot lag behind the props. A URL-only update within the
  // same route state (publishing the browser query after hydration) preserves
  // locally revalidated data.
  const isStaleRoute =
    routeDataState.stateVersion !== stateVersion || routeDataState.routeId !== routeId;
  const routeData = isStaleRoute ? data : routeDataState.data;

  const context = useMemo(
    () => ({
      data: routeData,
      params,
      routeId,
      routes,
      isCurrent,
      // Stamped with the route state this context belongs to, never with
      // whatever the provider rendered last: a revalidation started on one
      // route can settle after a navigation, and the commit has to be
      // discarded as stale rather than published as the new route's data.
      setData: (nextData: unknown) =>
        setRouteDataState({
          data: nextData as TData,
          routeId,
          source: data,
          stateVersion,
          url,
        }),
      // The state setter is stable for the provider's lifetime.
      revalidation: setRouteDataState,
      url,
    }),
    // `data` is deliberately not a dependency: it is read only as the `source`
    // stamp, and adding it would fan out a new context value on every
    // re-render above the provider (see runtime-context.test.ts).
    [routeData, params, routeId, routes, stateVersion, url, isCurrent],
  );

  // A fresh `data` prop for the same route state (a re-render above the
  // provider) replaces the committed value. The functional update is what
  // makes this safe: effects are deferred to a frame, so this can run *after*
  // a revalidation has already committed newer data, and comparing against the
  // source the commit was made from keeps it from overwriting that.
  useEffect(() => {
    setRouteDataState((current) => {
      if (
        current.source !== data ||
        current.stateVersion !== stateVersion ||
        current.routeId !== routeId
      ) {
        return { data, routeId, source: data, stateVersion, url };
      }

      return current.url === url ? current : { ...current, url };
    });
  }, [data, routeId, stateVersion, url]);

  // Publish this runtime value for effect-driven revalidation: capabilities
  // are effect-classed, so the runtime refreshes route data after any
  // successful non-`read` call made from the browser. `callCapability()` and
  // `<Form capability>` announce themselves via CAPABILITY_SETTLED_EVENT, and
  // the listener that acts on it lives with those dispatchers — see
  // `runtime-capability-revalidate.ts`.
  useEffect(() => {
    mountedRuntimes.add(context);
    return () => {
      mountedRuntimes.delete(context);
    };
  }, [context]);

  return h(RouteDataContext.Provider, {
    value: context,
    children,
  });
}

export function startApp<TData = unknown>(options: StartAppOptions<TData> = {}): TData | undefined {
  if (typeof window === "undefined") {
    return options.initialData;
  }

  if (typeof options.initialData !== "undefined") {
    return options.initialData;
  }

  return readHydrationState<TData>()?.data;
}

export function readHydrationState<TData = unknown>(): PrachtHydrationState<TData> | undefined {
  if (typeof window === "undefined") {
    return undefined;
  }

  if (window.__PRACHT_STATE__) {
    return window.__PRACHT_STATE__ as PrachtHydrationState<TData>;
  }

  const element = document.getElementById(HYDRATION_STATE_ELEMENT_ID);
  if (!(element instanceof HTMLScriptElement)) {
    return undefined;
  }

  const raw = element.textContent;
  if (!raw) {
    return undefined;
  }

  const state = JSON.parse(raw) as PrachtHydrationState<TData>;
  // This is the one place the client reads initial loader data: revive rich
  // values in route and shell data (when the app opted in), then restore the
  // defer() locations streamed documents carry out of band.
  if (RICH_ROUTE_DATA && mayContainEncodedRouteData(raw)) {
    state.data = decodeRouteData(state.data);
    if (SHELL_LOADERS_ENABLED && "shellData" in state) {
      state.shellData = decodeRouteData(state.shellData);
    }
  }
  if (STREAMING_ENABLED) state.data = rehydrateDeferredData(state.data, state.deferred);
  window.__PRACHT_STATE__ = state as PrachtHydrationState;
  return state;
}

function registerRuntimeRoutes(routes: readonly HrefRouteDefinition[] | undefined): void {
  if (!routes) return;
  globalThis.__PRACHT_ROUTE_DEFINITIONS__ = routes;
}
