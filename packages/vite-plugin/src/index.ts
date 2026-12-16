import { preactSsrPrecompile } from "@pracht/preact-ssr-precompile";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isBuiltin } from "node:module";
import { resolve } from "node:path";
import { loadEnv, rolldownVersion, type Plugin, type ResolvedConfig, type UserConfig } from "vite";
import {
  isPrachtClientModuleId,
  stripServerOnlyExportsForClient,
} from "./client-module-transform.ts";

import type { RenderMode } from "@pracht/core";
import {
  createWaitUntilTracker,
  PRACHT_GRAPH_ONLY_ENV,
  type WaitUntilTracker,
} from "@pracht/core/server";
import {
  frameworkChunkConfig,
  islandChunkConfig,
  supportsChunkGroupDebugName,
} from "./chunk-groups.ts";
import { createEnvSafetyPlugin, PUBLIC_ENV_PREFIX, SERVER_ENV_MODULE_ID } from "./env-safety.ts";
import { createClientPreloadPlugin } from "./client-preloads.ts";
import { createServerCssAssetsPlugin } from "./plugin-server-css.ts";
import { findAppRootModule } from "./plugin-app-root.ts";
import { createClientModulePrefreshPlugin } from "./client-module-prefresh.ts";
import { createPreactPlugins } from "./preact-plugins.ts";
import { reachesRouteHintedModule } from "./head-hint-reload.ts";
import { sendRouteDataStale } from "./route-data-stale.ts";
import { sendServerOnlyFullReload } from "./hot-update-reload.ts";
import {
  PRACHT_CAPABILITIES_MODULE_ID,
  PRACHT_CLIENT_MODULE_ID,
  PRACHT_DEV_MODULE_ID,
  PRACHT_ISLANDS_CLIENT_MODULE_ID,
  PRACHT_SERVER_ISLANDS_CLIENT_MODULE_ID,
  PRACHT_SERVER_MODULE_ID,
  PRACHT_WEBMCP_MODULE_ID,
  PRACHT_DEV_PAGE_TOOLS_MODULE_ID,
  isCapabilitiesModule,
  isClientModule,
  isDevModule,
  isDevPageToolsModule,
  isIslandsClientModule,
  isServerIslandsClientModule,
  isServerModule,
  isWebmcpModule,
  PRACHT_WEBMCP_TOOL_MODULE_PREFIX,
  webmcpToolModuleName,
} from "./plugin-assets.ts";
import {
  appCoreHasDevPageTools,
  createDevPageToolsScriptTag,
  findAppCorePackageJson,
  createPrachtDevPageToolsModuleSource,
  shouldInjectDevPageTools,
} from "./plugin-dev-page-tools.ts";
import {
  createPrachtCapabilitiesClientModuleSource,
  createPrachtWebmcpModuleSource,
  buildPrachtWebmcpShimSource,
  buildPrachtWebmcpToolModuleSource,
  resolvePrachtWebmcpTools,
  hasAgentSurface,
  hasWebmcpCapabilities,
  resolveCapabilityModulePaths,
} from "./plugin-capabilities.ts";
import {
  appMayStream,
  clearPagesAppSourceCache,
  collectExternalManifestModules,
  collectManifestModuleFiles,
  createClientServerIslandModuleSource,
  createPrachtClientModuleSource,
  createPrachtServerIslandsClientModuleSource,
  createPrachtDevModuleSource,
  createPrachtIslandsClientModuleSource,
  createRouteHintsForVirtualModules,
  routeHintsHaveSearch,
  createServerLoaderHintsForHotUpdates,
  createPrachtServerModuleSource,
  isEjectedPagesLayout,
} from "./plugin-codegen.ts";
import {
  createDevCssInjectionMiddleware,
  createDevMcpPreflightMiddleware,
  useBeforeViteCors,
  createOwnedDevEntryMiddleware,
  createDevSSRMiddleware,
  injectDevCssForPath,
  runDevConfigureServer,
} from "./plugin-dev-ssr.ts";
import {
  resolveOptions,
  type PrachtPluginOptions,
  type ResolvedPrachtPluginOptions,
} from "./plugin-options.ts";
import {
  PRACHT_SERVICE_WORKER_MODULE_ID,
  PRACHT_SERVICE_WORKER_REGISTER_MODULE_ID,
  buildsServiceWorker,
  createDevServiceWorkerMiddleware,
  createPlaceholderServiceWorkerModuleSource,
  createServiceWorkerBuild,
  createHashedOutputPlugin,
  createServiceWorkerPageSource,
  createServiceWorkerRemoval,
  isServiceWorkerModule,
  isServiceWorkerRegisterModule,
  serviceWorkerPageMode,
  resolveServiceWorkerFile,
  type ServiceWorkerBuild,
} from "./plugin-service-worker.ts";
import {
  DEFAULT_ROUTE_EXTENSIONS,
  extensionGlob,
  withAdditionalExtensions,
} from "./route-extensions.ts";
import type { PrachtAdapter } from "./plugin-adapter.ts";
import { getAnalysisSession, stripServerOnlyAppKeys } from "./analysis.ts";
import { stringifyLazyModuleRefs } from "./lazy-module-refs.ts";
import { toPosixPath } from "./module-id.ts";
import type { RouteHints } from "./route-loader-hints.ts";
import { isNonModuleFile, moduleGlob } from "./source-files.ts";

function emptyRouteHints(): RouteHints {
  return {
    capabilities: {},
    head: {},
    headers: {},
    incomplete: false,
    loader: {},
    search: {},
    staticPaths: {},
  };
}

export type { RenderMode };
export type {
  PrachtAdapter,
  PrachtAdapterBuildContext,
  PrachtAdapterDevOptions,
  PrachtAdapterDevRequest,
} from "./plugin-adapter.ts";
export type {
  LlmsTxtSection,
  PrachtClientOptions,
  PrachtLlmsTxtOptions,
  PrachtPluginOptions,
  PrachtServiceWorkerOptions,
  TrailingSlashPolicy,
} from "./plugin-options.ts";
export type {
  ServiceWorkerBuild,
  ServiceWorkerBuildOptions,
  ServiceWorkerManifest,
} from "./plugin-service-worker.ts";
export { FRAMEWORK_VENDOR_CHUNK, frameworkChunkGroups, type ChunkGroup } from "./chunk-groups.ts";
export {
  createPrachtClientModuleSource,
  createPrachtIslandsClientModuleSource,
  createPrachtServerModuleSource,
  createPrachtRegistryModuleSource,
} from "./plugin-codegen.ts";
export {
  createEnvSafetyPlugin,
  formatEnvLeakError,
  PUBLIC_ENV_PREFIX,
  scanCodeForEnvLeaks,
  VITE_BUILTIN_ENV_VARS,
  type EnvLeakReference,
  type EnvSafetyOptions,
} from "./env-safety.ts";
export {
  createPrachtCapabilitiesClientModuleSource,
  createPrachtWebmcpModuleSource,
  createPrachtWebmcpModuleSourceAsync,
  extractCapabilities,
} from "./plugin-capabilities.ts";
export {
  PRACHT_CAPABILITIES_MODULE_ID,
  PRACHT_CLIENT_MODULE_ID,
  PRACHT_DEV_PAGE_TOOLS_MODULE_ID,
  PRACHT_ISLANDS_CLIENT_MODULE_ID,
  PRACHT_SERVER_ISLANDS_CLIENT_MODULE_ID,
  PRACHT_SERVER_MODULE_ID,
  PRACHT_WEBMCP_MODULE_ID,
};

export function pracht(options: PrachtPluginOptions = {}): Plugin[] {
  const resolved = resolveOptions(options);
  const isPagesMode = !!resolved.pagesDir;
  let root = process.cwd();
  let routeFileDirs: string[] = [];
  // Route and shell modules the manifest names outside those directories.
  let externalRouteFiles = new Set<string>();
  // The manifest's own local imports: route fragments that feed the registries.
  let manifestModuleFiles = new Set<string>();
  /**
   * Everything this plugin derives from the app manifest outside the virtual
   * modules. Read at startup and again whenever the manifest changes in dev.
   */
  const refreshManifestState = (): void => {
    externalRouteFiles = computeExternalRouteFiles(root, resolved);
    manifestModuleFiles = new Set(
      collectManifestModuleFiles(resolved, root).flatMap((file) => [file, canonicalFilePath(file)]),
    );
    capabilityModulePaths = new Set(
      resolveCapabilityModulePaths(resolved, root).map(canonicalFilePath),
    );
    usesEjectedPagesLayout = isEjectedPagesLayout(resolved, root);
    appRootFile = resolveAppRootFile(resolved, root);
  };
  const isRouteOrShellModule = (id: string): boolean =>
    isRouteOrShellFile(id, routeFileDirs, routeFileExtensions) ||
    isExternalRouteFile(id, externalRouteFiles, routeFileExtensions);
  let clientRouteHints: RouteHints = emptyRouteHints();
  let serverRouteLoaderHints: Record<string, true> = {};
  // What the *browser's* client entry actually carries. `handleHotUpdate` runs
  // once per changed file, but recomputes from disk — which already reflects
  // every file in the save. Comparing the second file against a table the first
  // file's run just refreshed reports "no change", so the entry is never
  // reloaded and the browser keeps a baked `hasLoader: false`. These snapshots
  // only move when `load()` regenerates the entry, which is the moment the
  // browser's copy actually changes.
  let emittedRouteHints: RouteHints = emptyRouteHints();
  // A hint scan that threw, or that had to skip a file it could not read,
  // leaves the tables describing an unknown subset of the routes directory.
  // Force a reload until `load()` rebuilds them from a clean scan.
  let routeHintsNeedResync = false;
  const routeFileExtensions = withAdditionalExtensions(
    DEFAULT_ROUTE_EXTENSIONS,
    resolved.additionalExtensions,
  );
  let capabilityModulePaths = new Set<string>();
  // The canonical path of the `defineApp({ root })` module, or `null`. The
  // client entry imports it eagerly, so its server-only `dehydrate` is
  // stripped from the browser copy the same way route loaders are. Refreshed
  // whenever the client entry is regenerated: a manifest edit restarts the
  // server, and a pages `_root` add/remove regenerates the entry.
  let appRootFile: string | null = null;
  let capabilityRunnerConfig: UserConfig = {};
  // WebMCP tool metadata shared by the shim and every per-tool chunk, so a
  // build resolves the capability graph once rather than once per tool.
  let webmcpTools: Promise<Map<string, Record<string, unknown>>> | null = null;
  let usesEjectedPagesLayout = false;

  if (isPagesMode && options.appFile) {
    console.warn(
      "[pracht] Both `pagesDir` and `appFile` are set. `pagesDir` takes precedence — `appFile` will be ignored.",
    );
  }

  let isBuild = false;
  // `waitUntil()` work registered while `pracht dev` serves requests. Vite
  // closes the plugin container when the dev server shuts down, which is where
  // `closeBundle` below waits for it.
  let devBackgroundWork: WaitUntilTracker | undefined;
  let base = "/";
  let configuredBase: string | undefined;
  let resolvedConfig: ResolvedConfig | undefined;
  const hashedOutputFiles = new Set<string>();

  const prachtApi = {
    llmsTxtEnabled: Boolean(resolved.llmsTxt),
    pracht: {
      staticTarget: resolved.adapter.staticTarget === true,
      // `pracht build` calls the adapter's `finalizeBuild` once dist/ is complete.
      adapter: resolved.adapter,
      // Manifest edits dev applied in place, without restarting the server.
      manifestUpdates: 0,
      // What the app manifest says, read statically: `pracht verify` and the
      // dev banner fall back to it when the app graph cannot be resolved.
      manifestFacts: () => getAnalysisSession(resolved, root).manifest(),
      // Files this build named with a content hash, relative to its output.
      hashedOutputFiles: (): string[] => [...hashedOutputFiles],
      // The app's service worker build, or `null` when it has no worker.
      // `pracht build` runs it once the client output is complete.
      serviceWorker: (): ServiceWorkerBuild | null => {
        if (!resolvedConfig) return null;
        if (resolved.serviceWorker === "remove") return createServiceWorkerRemoval(resolvedConfig);
        const file = resolveServiceWorkerFile(resolved, root);
        return file
          ? createServiceWorkerBuild(file, resolvedConfig, [
              // The worker is a public script like any client chunk.
              createEnvSafetyPlugin(resolved.envSafety, { report: false }),
            ])
          : null;
      },
    },
  };
  const prachtPlugin: Plugin = {
    name: "pracht",
    enforce: "pre",
    // Tooling that audits the deployable surface must read the configuration
    // Vite resolved for the production server build. Dev virtual-module
    // metadata is evaluated with `command: "serve"`, so it cannot answer
    // honestly when a config callback enables llms.txt only for builds.
    //
    // The nested `pracht` bag carries the same kind of inter-plugin metadata
    // for tooling that executes the Vite config and needs the adapter Pracht
    // actually selected, without reinterpreting the config source.
    api: prachtApi,

    config(_config, env) {
      const isEdge = resolved.adapter.edge === true;
      const isSSRBuild = env.isSsrBuild;
      // An adapter whose own plugins define the server environment (the
      // Cloudflare Worker environment) supplies its conditions and externals.
      const appliesEdgeServerDefaults = isEdge && resolved.adapter.ownsServerEnvironment !== true;

      // Emit the islands bootstrap as its own client entry so islands-mode
      // routes can load it without the full client runtime. WebMCP also owns
      // this entry on islands routes, including responses that render no
      // island components and apps that have no islands directory.
      const configRoot = _config.root ?? process.cwd();
      const wantsIslandsEntry =
        env.command === "build" &&
        !isSSRBuild &&
        (existsSync(resolveConfigPath(configRoot, resolved.islandsDir)) ||
          resolved.client.islandsNavigation ||
          hasWebmcpCapabilities(resolved, configRoot));

      // The server island swap script is its own client entry too, emitted only for
      // apps that have a server islands directory: every other app ships no trace of
      // it, and the islands bootstrap drops its server island listener with it.
      const hasServerIslands = existsSync(resolveConfigPath(configRoot, resolved.serverIslandsDir));
      const wantsServerIslandsEntry = env.command === "build" && !isSSRBuild && hasServerIslands;

      // Documents that load neither the client entry nor the islands bootstrap
      // register the app's service worker through a script of their own.
      const wantsServiceWorkerRegisterEntry =
        env.command === "build" &&
        !isSSRBuild &&
        serviceWorkerPageMode(resolved, configRoot) !== null;
      if (
        env.command === "build" &&
        !isSSRBuild &&
        !buildsServiceWorker() &&
        (resolved.serviceWorker === "remove" || resolveServiceWorkerFile(resolved, configRoot))
      ) {
        console.warn(
          "[pracht] This app has a service worker, but the build was not started by a `pracht build` " +
            "that bundles one, so it is left out. Update @pracht/cli to the release matching @pracht/vite-plugin.",
        );
      }
      const serverIslandsDefine = String(env.command !== "build" || hasServerIslands);

      // `publicEnv` needs every PRACHT_PUBLIC_ key, but reading the whole
      // `import.meta.env` object to enumerate them makes Vite inline *all*
      // exposed vars — VITE_ ones included — into the client bundle. Injecting
      // the pre-filtered subset keeps that enumeration public-only.
      const envDir = _config.envDir ? resolve(configRoot, _config.envDir) : configRoot;
      const publicEnvDefine = JSON.stringify(loadEnv(env.mode, envDir, PUBLIC_ENV_PREFIX));

      // Apps that register no capabilities and configure no agents get the
      // capability + Web Bot Auth runtimes dead-code-eliminated out of the
      // server bundle instead of shipping them unused. Build only: `config()`
      // runs once, and in dev the manifest is edited live — a stale `false`
      // would make a freshly added capability 404 until the server restarts.
      const agentSurfaceDefine =
        env.command === "build" ? String(hasAgentSurface(resolved, configRoot)) : "true";

      // Build-time route hints decide two client compile-outs. Build only, like
      // the agent surface: in dev a search schema or a shell loader can be
      // added without a restart, so both stay on.
      const buildRouteHints =
        env.command === "build" ? createRouteHintsForVirtualModules(resolved, configRoot) : null;
      // The client router's search-param glue ships only when some route
      // module exports a `search` schema.
      const routeSearchDefine = buildRouteHints
        ? String(routeHintsHaveSearch(buildRouteHints))
        : "true";
      // Apps whose shells export no loader drop the client router's shell-data
      // handling.
      const shellLoadersDefine = buildRouteHints ? String(buildRouteHints.shellLoaders) : "true";

      // `defineApp({ root })` is optional; a build without one drops the
      // router's root wiring. Dev keeps it on so a root registered while the
      // server runs takes effect without a restart.
      const appRootDefine =
        env.command === "build" ? String(findAppRootModule(resolved, configRoot) !== null) : "true";

      // Only a streamed document hands the browser `defer()` values to revive
      // during hydration, so a build with no streaming route drops that code.
      // Dev keeps it on: `streaming: true` can be added while the server runs.
      const streamingDefine =
        env.command === "build" ? String(appMayStream(resolved, configRoot)) : "true";

      // Static-export builds bake the flag into both bundles: the client
      // router switches to `/_pracht/state/…` files and the server bundle's
      // prerender pass emits matching preload URLs. Dev always serves the
      // live route-state endpoint, so the flag stays false there.
      const staticTargetDefine = String(
        env.command === "build" && resolved.adapter.staticTarget === true,
      );

      // Declared by the app rather than derived from the manifest, so the
      // same flags apply in dev — a feature switched off must behave the same
      // in `pracht dev` as it does in the build that ships.
      const clientFeatureDefines = {
        __PRACHT_CLIENT_BLOCKER__: String(resolved.client.navigationGuards),
        __PRACHT_ACCESSIBLE_NAVIGATION__: String(resolved.client.accessibleNavigation),
        __PRACHT_CLIENT_PREFETCH__: String(resolved.client.prefetch),
        __PRACHT_HYDRATION_WARNINGS__: String(resolved.client.hydrationWarnings),
        // Read by the server bundle too: with it on, every islands page
        // carries the bootstrap that does the navigating.
        __PRACHT_ISLANDS_NAVIGATION__: String(resolved.client.islandsNavigation),
        // Read by the server bundle too: it must only send the rich encoding
        // to a client that carries the decoder.
        __PRACHT_RICH_DATA__: String(resolved.client.richData),
      };

      // A probe build ships diagnostics to visitors, so say so rather than
      // letting an unnoticed flag reach production.
      if (resolved.client.hydrationWarnings && env.command === "build" && !isSSRBuild) {
        console.warn(
          "[pracht] client.hydrationWarnings is on: this build keeps the hydration-mismatch " +
            "banner and console reporting. Use it to check the output, not to deploy.",
        );
      }

      // Contributed rather than imposed: pracht adds its Preact group to the
      // app's own chunking config in whichever form the app used, so an app
      // that merges its small initial chunks keeps the framework chunk, and an
      // app that wants Preact somewhere else can say so.
      const clientChunkConfig =
        isSSRBuild || !resolved.vendorChunk
          ? {}
          : frameworkChunkConfig(
              (_config.build as { rollupOptions?: { output?: unknown } } | undefined)?.rollupOptions
                ?.output,
            );
      if (clientChunkConfig.warning) {
        console.warn(`[pracht] ${clientChunkConfig.warning}`);
      }

      // The server entry imports every island eagerly, which pulls them — and
      // anything they share with a route — into its chunk, where a route can
      // no longer tell which stylesheets are its own. One chunk per island
      // keeps that boundary, the way the client build has it by construction.
      // Edge targets would otherwise bundle the server into a single chunk, so
      // splitting is switched back on for them as well.
      const serverChunkConfig = isSSRBuild
        ? islandChunkConfig(
            (_config.build as { rollupOptions?: { output?: unknown } } | undefined)?.rollupOptions
              ?.output,
            resolveConfigPath(configRoot, resolved.islandsDir),
            {
              edge: isEdge,
              serverIslandsDirectory: resolveConfigPath(configRoot, resolved.serverIslandsDir),
              groupDebugName: supportsChunkGroupDebugName(rolldownVersion),
            },
          )
        : {};
      if (serverChunkConfig.warning) {
        console.warn(`[pracht] ${serverChunkConfig.warning}`);
      }
      // One object for everything the server build sets under
      // `rollupOptions`: two spreads of `build` would replace each other.
      const serverRollupOptions =
        appliesEdgeServerDefaults || serverChunkConfig.output
          ? {
              // Platform-scheme modules only exist inside the target runtime
              // and must stay runtime imports.
              ...(appliesEdgeServerDefaults ? { external: [/^cloudflare:/] } : {}),
              ...(serverChunkConfig.output ? { output: serverChunkConfig.output } : {}),
            }
          : undefined;

      return {
        appType: "custom" as const,
        // Expose PRACHT_PUBLIC_-prefixed vars on import.meta.env (client and
        // server) while keeping Vite's default VITE_ prefix working.
        envPrefix: ["VITE_", PUBLIC_ENV_PREFIX],
        resolve: {
          // Preact's hook state lives in module-level `options` on the Preact
          // instance that rendered the tree. A second copy in the graph — from
          // hoisting, a linked package, or a UI library with its own Preact
          // dependency — makes any hook-using component die during SSR with
          // `Cannot read properties of undefined (reading '__H')`, which names
          // neither the component nor the cause. Collapsing the family onto one
          // copy is the only sane default.
          dedupe: PREACT_DEDUPE,
        },
        define: {
          __PRACHT_PUBLIC_ENV__: publicEnvDefine,
          __PRACHT_AGENT_SURFACE__: agentSurfaceDefine,
          __PRACHT_ROUTE_SEARCH__: routeSearchDefine,
          __PRACHT_SHELL_LOADERS__: shellLoadersDefine,
          __PRACHT_APP_ROOT__: appRootDefine,
          __PRACHT_STREAMING__: streamingDefine,
          __PRACHT_STATIC_TARGET__: staticTargetDefine,
          __PRACHT_SERVER_ISLANDS__: serverIslandsDefine,
          // One URL policy for the server runtime, the client router, and the
          // prerender pass; the default compiles every branch of it away.
          __PRACHT_TRAILING_SLASH__: JSON.stringify(resolved.trailingSlash),
          ...clientFeatureDefines,
        },
        // The vendor split only makes sense for the client bundle; the server
        // build gets the island split above instead.
        ...(isSSRBuild
          ? serverRollupOptions
            ? { build: { rollupOptions: serverRollupOptions } }
            : {}
          : {
              build: {
                rollupOptions: {
                  ...(wantsIslandsEntry ||
                  wantsServerIslandsEntry ||
                  wantsServiceWorkerRegisterEntry
                    ? {
                        input: [
                          ...(wantsIslandsEntry ? [PRACHT_ISLANDS_CLIENT_MODULE_ID] : []),
                          ...(wantsServerIslandsEntry
                            ? [PRACHT_SERVER_ISLANDS_CLIENT_MODULE_ID]
                            : []),
                          ...(wantsServiceWorkerRegisterEntry
                            ? [PRACHT_SERVICE_WORKER_REGISTER_MODULE_ID]
                            : []),
                        ],
                      }
                    : {}),
                  ...(clientChunkConfig.output ? { output: clientChunkConfig.output } : {}),
                },
              },
            }),
        ...(appliesEdgeServerDefaults && isSSRBuild
          ? {
              ssr: {
                noExternal: true,
                // Edge server bundles run outside Node; without this the SSR
                // build emits Node-flavored CJS interop
                // (`createRequire(import.meta.url)`) that workerd rejects at
                // startup.
                target: "webworker" as const,
              },
              // `ssr.target: "webworker"` applies the client condition list,
              // so a package's `browser` entry wins in a server bundle. Correct
              // that resolution without enabling `keepProcessEnv`: preserving
              // raw `process.env` reads across the entire noExternal bundle
              // would make unguarded dependency code throw on Cloudflare.
              environments: {
                ssr: {
                  resolve: {
                    // The client list resolved `@pracht/core/env/server` to the
                    // stub that exists to make a *client* import fail loudly.
                    // `worker` goes first so worker-aware packages (this one
                    // included) can answer an edge server build with server
                    // code; `browser` stays as the fallback that keeps
                    // browser-only dependencies resolvable.
                    conditions: ["worker", "module", "browser", "development|production"],
                    // Rolldown's generated interop runtime references
                    // `node:module` while deciding whether a helper is needed.
                    // Edge builds tree-shake that helper, but Vite otherwise
                    // warns that it auto-externalized a Node builtin. Marking
                    // it explicitly keeps successful Worker builds quiet;
                    // the edge-runtime-safety plugin still fails the build if
                    // this or any other Node import survives tree shaking.
                    // Builtins the adapter's runtime provides are runtime
                    // imports by design. When the adapter resolves every
                    // builtin itself, it also decides which stay external.
                    external: [
                      "node:module",
                      ...listedEdgeNodeBuiltins(resolved.adapter, configRoot),
                    ],
                  },
                },
              },
            }
          : {}),
        // Dev needs this as badly as the build does. `pracht dev` renders
        // through `ssrLoadModule("@pracht/core/server")`, which Vite always
        // inlines, while the app's own `import { useLocation } from
        // "@pracht/core"` is a bare node_modules id that Vite externalizes to
        // a native Node import. That is two copies of the runtime in one
        // render: the document is rendered with the inlined copy's
        // `RouteDataContext.Provider`, and every app component reads the
        // externalized copy's context — a different `createContext()` object,
        // so `useLocation()`/`useParams()`/`useRouteData()` all fall back to
        // their empty defaults server-side and the page hydrates into a
        // mismatch. Workspace-linked installs (the examples here) are inlined
        // either way and never saw it; a published install always does.
        ...((!isEdge && isSSRBuild) || env.command === "serve"
          ? {
              ssr: {
                noExternal: [PRACHT_SSR_NO_EXTERNAL],
              },
            }
          : {}),
      };
    },

    configResolved(config) {
      assertSafeRootAbsoluteDeployBase(config.base);
      assertCssCodeSplitEnabled(config);
      root = config.root;
      isBuild = config.command === "build";
      base = config.base;
      resolvedConfig = config;
      routeFileDirs = computeRouteFileDirs(root, resolved);
      refreshManifestState();
      // Non-literal WebMCP schemas are evaluated in a short-lived server
      // module runner. Preserve app aliases without reloading the Vite config
      // (which would recursively instantiate this plugin).
      capabilityRunnerConfig = {
        resolve: {
          alias: config.resolve?.alias,
        },
      };
    },

    options(inputOptions) {
      if (isBuild) assertPrachtBuildEntry(root, inputOptions.input);
      return null;
    },

    resolveId(id, importer, resolveIdOptions) {
      if (isIslandsClientModule(id)) return PRACHT_ISLANDS_CLIENT_MODULE_ID;
      if (isServerIslandsClientModule(id)) return PRACHT_SERVER_ISLANDS_CLIENT_MODULE_ID;
      if (isServiceWorkerRegisterModule(id)) return PRACHT_SERVICE_WORKER_REGISTER_MODULE_ID;
      if (isServiceWorkerModule(id)) return PRACHT_SERVICE_WORKER_MODULE_ID;
      if (isClientModule(id)) return PRACHT_CLIENT_MODULE_ID;
      if (isDevModule(id)) return PRACHT_DEV_MODULE_ID;
      if (isServerModule(id)) return PRACHT_SERVER_MODULE_ID;
      if (isCapabilitiesModule(id)) return PRACHT_CAPABILITIES_MODULE_ID;
      if (isWebmcpModule(id)) return PRACHT_WEBMCP_MODULE_ID;
      const webmcpToolName = webmcpToolModuleName(id);
      if (webmcpToolName !== null) return PRACHT_WEBMCP_TOOL_MODULE_PREFIX + webmcpToolName;
      if (isDevPageToolsModule(id)) return PRACHT_DEV_PAGE_TOOLS_MODULE_ID;

      // Fail loudly when client code imports the server-only env entry.
      // `scan` resolutions (dep optimizer discovery) are skipped because the
      // scanner does not run the client transform that strips server-only
      // exports (and their now-unused imports) from route files.
      if (
        id === SERVER_ENV_MODULE_ID &&
        !resolveIdOptions?.ssr &&
        !(resolveIdOptions as { scan?: boolean } | undefined)?.scan
      ) {
        throw new Error(
          `[pracht] ${JSON.stringify(SERVER_ENV_MODULE_ID)} was imported by ` +
            `${JSON.stringify(importer ?? "unknown module")} in client code. serverEnv is ` +
            "server-only — read it inside loaders, middleware, or API routes, or use " +
            `publicEnv (PRACHT_PUBLIC_-prefixed variables) from "@pracht/core" instead.`,
        );
      }

      return null;
    },

    load(id, loadOptions) {
      // Registration is a build concern: `pracht dev` builds no worker.
      const serviceWorkerMode = isBuild ? serviceWorkerPageMode(resolved, root) : null;
      const serviceWorkerRegister = serviceWorkerMode
        ? createServiceWorkerPageSource(base, serviceWorkerMode)
        : [];
      if (isIslandsClientModule(id)) {
        return createPrachtIslandsClientModuleSource(resolved, { root, serviceWorkerRegister });
      }
      if (isServerIslandsClientModule(id)) {
        return createPrachtServerIslandsClientModuleSource();
      }
      if (isServiceWorkerRegisterModule(id)) {
        return `${serviceWorkerRegister.join("\n")}\nexport {};\n`;
      }
      // The real lists exist only inside the worker's own build, which
      // resolves this id itself.
      if (isServiceWorkerModule(id)) {
        return createPlaceholderServiceWorkerModuleSource(base);
      }
      // A server island is server-only: the browser gets a placeholder component
      // that fetches the server island's request-time HTML instead of its code.
      if (!loadOptions?.ssr) {
        const serverIslandFile = serverIslandModuleFile(id, root, resolved.serverIslandsDir);
        if (serverIslandFile) {
          return createClientServerIslandModuleSource(
            readFileSync(id.split("?")[0], "utf-8"),
            serverIslandFile,
          );
        }
      }
      if (isClientModule(id)) {
        const routeHints = createRouteHintsForVirtualModules(resolved, root);
        clientRouteHints = routeHints;
        serverRouteLoaderHints = createServerLoaderHintsForHotUpdates(resolved, root);
        // These are the tables `createPrachtClientModuleSource()` is about to
        // bake into the module the browser receives.
        emittedRouteHints = clientRouteHints;
        // A partial scan here means the entry ships hints for only some of the
        // routes, so the next hint-relevant edit still has to reload.
        routeHintsNeedResync = clientRouteHints.incomplete;
        appRootFile = resolveAppRootFile(resolved, root);
        return createPrachtClientModuleSource(resolved, {
          root,
          routeHints,
          serviceWorkerRegister,
        });
      }
      if (isDevModule(id)) {
        return createPrachtDevModuleSource(resolved, { root, base });
      }
      if (isServerModule(id)) {
        return createPrachtServerModuleSource(resolved, { root, isBuild, base, configuredBase });
      }
      if (isCapabilitiesModule(id)) {
        return createPrachtCapabilitiesClientModuleSource(resolved, { root });
      }
      if (isWebmcpModule(id)) {
        // The shim is the module that must reflect the current graph, so it
        // always re-resolves; the per-tool chunks share its result.
        const tools = resolvePrachtWebmcpTools(resolved, {
          root,
          runnerConfig: capabilityRunnerConfig,
        });
        webmcpTools = tools;
        tools.catch(() => {
          if (webmcpTools === tools) webmcpTools = null;
        });
        return tools.then(buildPrachtWebmcpShimSource);
      }
      const webmcpToolName = webmcpToolModuleName(id);
      if (webmcpToolName !== null) {
        webmcpTools ??= resolvePrachtWebmcpTools(resolved, {
          root,
          runnerConfig: capabilityRunnerConfig,
        });
        return webmcpTools.then((tools) =>
          buildPrachtWebmcpToolModuleSource(tools, webmcpToolName),
        );
      }
      if (isDevPageToolsModule(id)) {
        // Dev-only by construction: a build never imports the module, and
        // only the dev HTML transform below emits the tag that loads it.
        return isBuild || !resolved.devPageTools
          ? "export {};\n"
          : createPrachtDevPageToolsModuleSource({ root, base });
      }
      return null;
    },

    transform(code, id, transformOptions) {
      // Transform () => import("./path") to "./path" in the files that declare
      // module refs. This lets users write import() for IDE click-to-navigate
      // while keeping the framework's string-based file resolution intact —
      // without it the bundler rewrites the specifier to a hashed chunk and the
      // registry lookup misses.
      const normalizedId = canonicalFilePath(id.split("?")[0]);
      const appFileAbs = canonicalFilePath(resolveConfigPath(root, resolved.appFile));
      // `_app.config.ts` is the pages router's manifest for `agents`, whose
      // `mcp.auth.verify` is a module ref like any other.
      const isPagesAppConfig = isPagesMode && isPagesAppConfigModule(normalizedId, root, resolved);
      const isAppFile = normalizedId === appFileAbs;
      // A local module the manifest imports (a shared `agents` constant, a
      // route list) declares refs too, and they resolve against the manifest's
      // directory exactly like its string refs do.
      const isManifestModule = !isAppFile && !isPagesMode && manifestModuleFiles.has(normalizedId);
      if (!isAppFile && !isPagesAppConfig && !isManifestModule) return null;

      // The manifest's own imports are ordinary modules too: there only refs in
      // a ref position become strings, and executable helpers stay.
      const withStringModuleRefs = stringifyLazyModuleRefs(code, {
        refPositionsOnly: isManifestModule,
      });
      // Only the app manifest is narrowed to `@pracht/core/manifest`; the config
      // file and the manifest's own imports are ordinary application code and
      // may import whatever they need.
      // The browser copy of the manifest drops `agents` and `constraints`,
      // which only the server reads, as the pages router's client manifest does.
      const transformed = isAppFile
        ? rewriteManifestCoreImports(
            transformOptions?.ssr
              ? withStringModuleRefs
              : stripServerOnlyAppKeys(withStringModuleRefs, id),
          )
        : withStringModuleRefs;
      if (transformed === code) return null;
      return { code: transformed, map: null };
    },

    async configureServer(server) {
      if (isPagesMode) {
        watchPagesDirectory(server, resolved, root);
      }

      if (resolved.serviceWorker === "remove" || resolveServiceWorkerFile(resolved, root)) {
        server.middlewares.use(createDevServiceWorkerMiddleware(server.config.base));
      }

      if (resolved.adapter.ownsDevServer) {
        server.middlewares.use(createOwnedDevEntryMiddleware(server));
        server.middlewares.use(createDevCssInjectionMiddleware(server));
        return;
      }
      // Vite builds a fresh HTTP server on every restart, so this runs again
      // against each one — as the generated entry does once before listen().
      // Graph-only servers never listen, so they skip it.
      const configureServerFrom = resolved.adapter.dev?.configureServerFrom;
      if (configureServerFrom && !isGraphOnlyMode()) {
        await runDevConfigureServer(server, configureServerFrom);
      }
      const backgroundWork = createWaitUntilTracker();
      devBackgroundWork = backgroundWork;
      const ssrMiddleware = createDevSSRMiddleware(server, {
        adapterDev: resolved.adapter.dev,
        llmsTxt: !!resolved.llmsTxt,
        markdownFiles: resolved.markdownFiles,
        maxBodySize: resolved.maxBodySize,
        waitUntil: backgroundWork.waitUntil,
      });
      useBeforeViteCors(server, createDevMcpPreflightMiddleware(server, ssrMiddleware));
      return () => {
        server.middlewares.use(ssrMiddleware);
      };
    },

    async closeBundle() {
      // Dev server shutdown (`server.close()`, and Vite's own SIGTERM handler)
      // closes every environment's plugin container. Give work registered with
      // `waitUntil()` a bounded window to finish before the process goes away.
      if (!isBuild && devBackgroundWork) {
        await devBackgroundWork.drain(DEV_WAIT_UNTIL_DRAIN_TIMEOUT_MS);
      }
    },

    async transformIndexHtml(html, context) {
      if (isBuild || !context.server || !html.includes("</head>")) return html;

      // Every dev document — rendered route, dev 404, error overlay — loads
      // the dev-only WebMCP page tools, so an agent driving this tab can ask
      // it what it is showing. The tag is emitted here and nowhere else.
      const tags =
        resolved.devPageTools && shouldInjectDevPageTools(context.path)
          ? [createDevPageToolsScriptTag(context.server.config.base || "/")]
          : [];

      try {
        return { html: await injectDevCssForPath(context.server, context.path, html), tags };
      } catch {
        // The original request path owns development error reporting. CSS
        // discovery must not replace its overlay or response with a second
        // module-loading failure from this HTML transform.
        return { html, tags };
      }
    },

    handleHotUpdate({ file, modules = [], server }) {
      // The analysis caches check file stamps on every read; dropping the
      // saved file as well covers filesystems with coarse timestamps.
      getAnalysisSession(resolved, root).invalidate(file);
      const serverRoot = toPosixPath(server.config.root);
      const normalizedFile = toPosixPath(file);
      const relative = normalizedFile.startsWith(serverRoot)
        ? normalizedFile.slice(serverRoot.length)
        : normalizedFile;
      const changesRouteHeadSource = isPagesMode
        ? relative.startsWith(resolved.pagesDir)
        : relative.startsWith(resolved.routesDir) || relative.startsWith(resolved.shellsDir);
      // Shells own loaders too, so both directories bake loader presence.
      const changesRouteLoaderSource = changesRouteHeadSource;
      const previousServerRouteLoaderHints = serverRouteLoaderHints;
      if (!isPagesMode && relative.startsWith(resolved.serverDir)) {
        try {
          serverRouteLoaderHints = createServerLoaderHintsForHotUpdates(resolved, root);
        } catch {
          // A transient read failure must not erase the last known loader
          // ownership. The server-only fallback still reloads an ordinary data
          // module edit; retaining both snapshots below also catches removals
          // from a client-reachable module.
        }
      }
      const loaderDependencyHints = {
        ...clientRouteHints.loader,
        ...previousServerRouteLoaderHints,
        ...serverRouteLoaderHints,
      };
      const changesRouteHeadDependency = reachesRouteHintedModule(
        modules,
        serverRoot,
        clientRouteHints.head,
        { startAtImporters: changesRouteHeadSource },
      );
      const changesRouteHeadersDependency = reachesRouteHintedModule(
        modules,
        serverRoot,
        clientRouteHints.headers,
        { startAtImporters: changesRouteHeadSource },
      );
      const changesRouteLoaderDependency = reachesRouteHintedModule(
        modules,
        serverRoot,
        loaderDependencyHints,
        { startAtImporters: changesRouteLoaderSource },
      );
      let shouldReloadClientEntry =
        changesRouteHeadDependency ||
        changesRouteHeadersDependency ||
        (routeHintsNeedResync && (changesRouteHeadSource || changesRouteLoaderSource));
      let clientHeadModule: ReturnType<typeof server.moduleGraph.getModuleById>;
      if (changesRouteHeadSource || changesRouteHeadDependency || changesRouteHeadersDependency) {
        clientHeadModule = server.moduleGraph.getModuleById(PRACHT_CLIENT_MODULE_ID);
      }
      if (changesRouteHeadSource || changesRouteLoaderSource) {
        try {
          // One scan answers all five tables. Each is compared against what the
          // client entry actually emitted, not against the table the previous
          // file in this same save just refreshed — on disk both files are
          // already new, so that comparison reported "unchanged" and left the
          // browser holding the old route table.
          const nextHints = createRouteHintsForVirtualModules(resolved, root);

          if (changesRouteHeadSource) {
            // Pages-route CAPABILITIES are compiled into the generated app
            // manifest, so changing them must replace the client entry and
            // its active WebMCP registration callback.
            shouldReloadClientEntry ||=
              JSON.stringify(emittedRouteHints.capabilities[relative] ?? []) !==
              JSON.stringify(nextHints.capabilities[relative] ?? []);

            // Only a *transition* changes what the virtual client entry bakes:
            // the hint is "does this module export head", and the client router
            // reads it to decide whether a navigation must fetch route state.
            // Reloading whenever a head-bearing route is touched — the old
            // behaviour — meant every edit to such a route lost client state,
            // and most routes export head. Editing the head *body* still needs
            // a manual refresh to show in the document, which is the same rule
            // pracht already applies to client-side navigation: head metadata
            // is server-rendered and does not follow the router.
            shouldReloadClientEntry ||=
              (emittedRouteHints.head[relative] === true) !== (nextHints.head[relative] === true);

            // A route-state fetch cannot update document response headers such
            // as CSP or Cache-Control. Any edit to a module that owns headers —
            // including adding or removing the export — needs a navigation.
            shouldReloadClientEntry ||=
              emittedRouteHints.headers[relative] === true || nextHints.headers[relative] === true;
          }

          if (changesRouteLoaderSource) {
            // Like head presence, loader presence is baked into the browser's
            // resolved route table. The custom stale-data event refreshes only
            // the active route; a transition must reload the client entry so a
            // later navigation does not keep using the old fetch decision.
            shouldReloadClientEntry ||=
              (emittedRouteHints.loader[relative] === true) !==
              (nextHints.loader[relative] === true);

            // `getStaticPaths()` presence sits in that same resolved route
            // table, and the browser reads it to decide whether a route has any
            // prerendered state to fetch at all.
            shouldReloadClientEntry ||=
              (emittedRouteHints.staticPaths[relative] === true) !==
              (nextHints.staticPaths[relative] === true);
          }

          // A scan that skipped a file describes fewer routes than exist, so
          // the comparison above cannot be trusted for the ones it missed.
          shouldReloadClientEntry ||= nextHints.incomplete;
          // Stays set until `load()` rebuilds the entry from a clean scan: the
          // reload requested above is a request, not a guarantee.
          routeHintsNeedResync ||= nextHints.incomplete;
          clientRouteHints = nextHints;
        } catch {
          // A file can be observed while its editor is replacing it. Reloading
          // is the safe fallback because the previous or next module may own
          // server-generated state that cannot be patched in the browser, and
          // the retained tables now describe an unknown mix of old and new — so
          // keep forcing reloads until `load()` rebuilds them.
          shouldReloadClientEntry = true;
          routeHintsNeedResync = true;
        }
      } else if (changesRouteHeadDependency && clientHeadModule) {
        // A dependency such as src/fonts.ts is part of normal client HMR, but
        // its generated style/preload state only exists in the virtual entry.
        server.moduleGraph.invalidateModule(clientHeadModule);
      }

      if (isPagesMode && relative.startsWith(resolved.pagesDir)) {
        clearPagesAppSourceCache();
        invalidateVirtualModules(server);
        const sentFullReload = sendServerOnlyFullReload(server, file);
        if (!sentFullReload && !shouldReloadClientEntry) {
          sendRouteDataStale(server);
        }
        if (!sentFullReload && shouldReloadClientEntry && clientHeadModule) {
          // Invalidating a virtual module only clears Vite's transform cache;
          // it does not add that module to this HMR update. Returning the root
          // client module makes Vite reload the document and regenerate fonts.
          return [...new Set([...modules, clientHeadModule])];
        }
        return;
      }

      // A module the manifest imports its routes from decides the registries
      // as much as the manifest does.
      if (
        !isPagesMode &&
        (relative === resolved.appFile || manifestModuleFiles.has(normalizedFile))
      ) {
        // An adapter that runs its own dev server loads the manifest in its
        // own runtime, which only a restart refreshes.
        if (resolved.adapter.ownsDevServer) {
          server.restart();
          return [];
        }
        // Everything the manifest decides is regenerated in place: the state
        // read from it here, every virtual module built from it, and every
        // server-side module that evaluated the old one. The open page then
        // reloads against the new route table. A module that gained or lost a
        // route or capability role is transformed differently now, so its
        // cached transform is dropped too.
        const previousRoles = [externalRouteFiles, capabilityModulePaths, manifestModuleFiles];
        const previousAppRoot = appRootFile;
        refreshManifestState();
        const changedRoles = [
          externalRouteFiles,
          capabilityModulePaths,
          manifestModuleFiles,
        ].flatMap((next, index) => symmetricDifference(previousRoles[index]!, next));
        if (previousAppRoot !== appRootFile) {
          for (const appRoot of [previousAppRoot, appRootFile]) {
            if (appRoot !== null) changedRoles.push(appRoot);
          }
        }
        invalidateManifestDependents(server, [file, ...changedRoles]);
        server.ws.send({ type: "full-reload" });
        // `pracht dev` reprints its banner when this count moves.
        prachtApi.pracht.manifestUpdates += 1;
        return [];
      }

      const dirs = [
        resolved.routesDir,
        resolved.shellsDir,
        resolved.middlewareDir,
        resolved.apiDir,
        resolved.serverDir,
        resolved.islandsDir,
        resolved.serverIslandsDir,
        resolved.capabilitiesDir,
      ];
      if (dirs.some((dir) => relative.startsWith(dir))) {
        const serverMod = server.moduleGraph.getModuleById(PRACHT_SERVER_MODULE_ID);
        if (serverMod) server.moduleGraph.invalidateModule(serverMod);
        const devMod = server.moduleGraph.getModuleById(PRACHT_DEV_MODULE_ID);
        if (devMod) server.moduleGraph.invalidateModule(devMod);
        // Route loader hints and route/shell head hints are baked into the
        // generated client module. Regenerate it when either source changes.
        if (relative.startsWith(resolved.routesDir) || relative.startsWith(resolved.shellsDir)) {
          const clientMod = server.moduleGraph.getModuleById(PRACHT_CLIENT_MODULE_ID);
          if (clientMod) server.moduleGraph.invalidateModule(clientMod);
        }
        if (relative.startsWith(resolved.islandsDir)) {
          const islandsMod = server.moduleGraph.getModuleById(PRACHT_ISLANDS_CLIENT_MODULE_ID);
          if (islandsMod) server.moduleGraph.invalidateModule(islandsMod);
        }
        if (relative.startsWith(resolved.capabilitiesDir)) {
          // In pages mode the generated manifest reads this file to resolve the
          // capability's registered name, so a cached manifest source would
          // keep serving the old one.
          if (isPagesMode) clearPagesAppSourceCache();
          // Exposure metadata and schemas are baked into the generated
          // browser modules — regenerate them alongside the server module.
          // The client entries embed the WebMCP bootstrap conditionally on
          // `hasWebmcpCapabilities()`, so they must regenerate too when a
          // capability adds or drops webmcp exposure.
          for (const moduleId of [
            PRACHT_CAPABILITIES_MODULE_ID,
            PRACHT_WEBMCP_MODULE_ID,
            PRACHT_CLIENT_MODULE_ID,
            PRACHT_ISLANDS_CLIENT_MODULE_ID,
          ]) {
            const capabilityMod = server.moduleGraph.getModuleById(moduleId);
            if (capabilityMod) server.moduleGraph.invalidateModule(capabilityMod);
          }
          webmcpTools = null;
          for (const [moduleId, toolMod] of server.moduleGraph.idToModuleMap) {
            if (webmcpToolModuleName(moduleId) !== null) {
              server.moduleGraph.invalidateModule(toolMod);
            }
          }
        }
      }

      const sentFullReload = sendServerOnlyFullReload(server, file);
      if (!sentFullReload && shouldReloadClientEntry && clientHeadModule) {
        return [...new Set([...modules, clientHeadModule])];
      }
      // Fast Refresh patches the component and stops there, which is right for
      // the half of a route module that runs in the browser and wrong for the
      // half that does not: `loader`, `head`, and `getStaticPaths`
      // are stripped out of the browser copy, so an edit to any of them leaves
      // the page holding data or font state the server would no longer send.
      // Reloading was what used to deliver it. Tell the client to re-fetch
      // route state instead — same freshness, without the state loss.
      if (!sentFullReload && (changesRouteHeadSource || changesRouteLoaderDependency)) {
        sendRouteDataStale(server);
      }
    },
  };

  // Vite normalizes document-relative bases to `/` for SSR builds. Capture
  // the fully merged, user-authored value after ordinary config hooks have
  // run so a plugin-provided `base: "./"` cannot evade static-export
  // validation.
  const configuredBasePlugin: Plugin = {
    name: "pracht:configured-base",
    config: {
      order: "post",
      handler(config) {
        configuredBase = typeof config.base === "string" ? config.base : undefined;
      },
    },
  };

  const clientModuleTransformPlugin: Plugin = {
    name: "pracht:client-module-transform",
    enforce: "post",

    transform(code, id, transformOptions) {
      // Capability modules are server-only: they hold `run()` and everything it
      // imports (database clients, secrets, internal stores). Nothing strips
      // them the way route loaders are stripped, so a component importing one
      // directly would ship the whole contract and its dependencies to every
      // visitor. The generated browser projection exists precisely so that
      // never has to happen — fail the build and point at it.
      if (!transformOptions?.ssr && isCapabilityModule(id, capabilityModulePaths)) {
        throw new Error(
          `[pracht] Capability module ${JSON.stringify(toPosixPath(id))} was imported by client ` +
            "code. Capability modules are server-only — their run() implementation and its " +
            "imports would be bundled for every visitor. Call the capability instead: " +
            '`callCapability`/`capabilities` from "virtual:pracht/capabilities" in the browser, ' +
            'or `invokeCapability` from "@pracht/core/server" in loaders, middleware, and API routes.',
        );
      }

      const isPagesMiddlewareModule =
        !transformOptions?.ssr &&
        (isPagesMode || usesEjectedPagesLayout) &&
        isRootMiddlewareModule(id, root, resolved);
      // Matched by path, not by a query: components may import the root for
      // its context, and they must share the module instance the entry
      // renders.
      const isAppRoot = !transformOptions?.ssr && isAppRootModule(id, appRootFile);
      const shouldStrip =
        isPrachtClientModuleId(id) ||
        (!transformOptions?.ssr && isRouteOrShellModule(id)) ||
        isPagesMiddlewareModule ||
        isAppRoot;
      if (!shouldStrip) return null;

      const transformed = stripServerOnlyExportsForClient(code, id, {
        appRoot: isAppRoot,
        middleware: isPagesMiddlewareModule,
      });
      if (transformed === code) return null;
      return { code: transformed, map: null };
    },
  };

  const edgeRuntimeSafetyPlugin: Plugin | null = resolved.adapter.edge
    ? createEdgeRuntimeSafetyPlugin(resolved.adapter)
    : null;

  const serverCssAssetsPlugin = createServerCssAssetsPlugin({
    inlineCss: resolved.inlineCss,
  });

  const optimizeDepsEntriesPlugin: Plugin = {
    name: "pracht:optimize-deps-entries",
    enforce: "post",

    config(config) {
      const projectRoot = config.root ?? process.cwd();
      return withPrachtOptimizeDepsEntries(
        config,
        resolved,
        createPrachtOptimizeDepsInclude(projectRoot),
        appRootOptimizeDepsEntries(resolved, projectRoot),
      );
    },
  };

  const precompilePlugin = resolved.precompileSsrJsx
    ? preactSsrPrecompile({
        ...(resolved.precompileSsrJsx === true ? {} : resolved.precompileSsrJsx),
        ssrOnly: true,
      })
    : null;

  const preactPlugins = createPreactPlugins();
  // Ordered right after `clientModuleTransformPlugin` on purpose: prefresh has
  // to see the module with its server-only exports already stripped.
  const clientModulePrefreshPlugin = createClientModulePrefreshPlugin(preactPlugins, {
    isRouteOrShellModule,
  });

  const plugins: Plugin[] = [
    ...(precompilePlugin ? [precompilePlugin] : []),
    ...preactPlugins,
    prachtPlugin,
    configuredBasePlugin,
    createClientPreloadPlugin(),
    clientModuleTransformPlugin,
    ...(clientModulePrefreshPlugin ? [clientModulePrefreshPlugin] : []),
    ...(edgeRuntimeSafetyPlugin ? [edgeRuntimeSafetyPlugin] : []),
    serverCssAssetsPlugin,
    createEnvSafetyPlugin(resolved.envSafety),
    createHashedOutputPlugin(hashedOutputFiles),
  ];

  // Graph-only mode: the CLI's short-lived Vite server (`pracht inspect`,
  // `verify`, `doctor`, `plan`, `report`, `typegen`) evaluates adapter-neutral
  // metadata and closes immediately. Deployment runtimes can own resources
  // that outlive `server.close()`, so adapters must opt plugins into this mode
  // explicitly through the graph-safe hook.
  const adapterPlugins = isGraphOnlyMode()
    ? resolved.adapter.graphVitePlugins?.()
    : resolved.adapter.vitePlugins?.();
  if (adapterPlugins?.length) {
    plugins.push(...adapterPlugins);
  }
  plugins.push(optimizeDepsEntriesPlugin);

  return plugins;
}

/**
 * A pracht app has no `index.html`: `pracht build` hands Vite the client and
 * server entries, then prerenders and writes the deploy output. A bare
 * `vite build` falls back to `<root>/index.html` as its input, or, when the
 * app has islands, builds only the islands entries pracht's `config` hook
 * adds; either way nothing deployable comes out.
 */
function assertPrachtBuildEntry(root: string, input: unknown): void {
  const entries =
    typeof input === "string"
      ? [input]
      : Array.isArray(input)
        ? input
        : typeof input === "object" && input !== null
          ? Object.values(input)
          : [];
  const indexHtml = resolve(root, "index.html");
  const bare =
    entries.length > 0 &&
    entries.every(
      (entry) =>
        entry === PRACHT_ISLANDS_CLIENT_MODULE_ID ||
        entry === PRACHT_SERVER_ISLANDS_CLIENT_MODULE_ID ||
        (typeof entry === "string" && resolve(entry) === indexHtml),
    );
  if (!bare || existsSync(indexHtml)) return;

  throw new Error(
    "[pracht] `vite build` has no entry to build: a pracht app has no index.html. Run " +
      "`pracht build` instead, which builds the client and server bundles, prerenders the " +
      "SSG and ISG pages, and writes the adapter's deploy output.",
  );
}

/**
 * A pracht app has no `index.html`, so `build.cssCodeSplit: false` is not the
 * "one stylesheet instead of many" it is in an SPA.
 *
 * Vite then emits the whole app's CSS as a single asset attached to the client
 * entry chunk and links it from the HTML it transforms. Pracht assembles its
 * documents instead, linking the stylesheets the manifest lists for the route,
 * its shell, and the islands it rendered — and with the split off, the manifest
 * lists none for any of them. The build succeeds and every page ships without a
 * single stylesheet, which is the kind of failure nobody reads a build log to
 * find.
 */
function assertCssCodeSplitEnabled(config: {
  build?: { cssCodeSplit?: boolean; ssr?: boolean | string };
  command?: string;
  environments?: { client?: { build?: { cssCodeSplit?: boolean } } };
}): void {
  if (config.command !== "build" || config.build?.ssr) return;
  // The client environment's resolved value is what the build honours; the
  // top-level one is only the default it was derived from.
  const cssCodeSplit =
    config.environments?.client?.build?.cssCodeSplit ?? config.build?.cssCodeSplit;
  if (cssCodeSplit !== false) return;

  throw new Error(
    "[pracht] build.cssCodeSplit is disabled. Pracht documents link the stylesheets of the " +
      "route, shell, and islands a page rendered, resolved per route from the build manifest. " +
      "Without the split, Vite merges every stylesheet into one asset that only an index.html " +
      "would link — which a pracht app never has — so every page would ship unstyled. Remove " +
      "`build: { cssCodeSplit: false }`; to cut the stylesheet request instead, use " +
      "`pracht({ inlineCss: true })`.",
  );
}

function assertSafeRootAbsoluteDeployBase(base: string | undefined): void {
  if (typeof base !== "string" || !base.startsWith("/") || base.startsWith("//")) return;

  let safe = !base.includes("?") && !base.includes("#");
  if (safe) {
    try {
      const segments = base.split("/");
      safe = segments.every((segment, index) => {
        // The leading and trailing slash produce the two expected empty
        // components. Any other empty component represents a repeated slash,
        // which filesystem-backed adapters cannot preserve portably.
        if (segment === "" && index !== 0 && index !== segments.length - 1) return false;
        const decoded = decodeURIComponent(segment);
        if (decoded === "." || decoded === "..") return false;
        for (const character of decoded) {
          const codePoint = character.codePointAt(0);
          if (
            character === "/" ||
            character === "\\" ||
            codePoint === 0 ||
            (codePoint !== undefined && (codePoint <= 0x1f || codePoint === 0x7f))
          ) {
            return false;
          }
        }
        return true;
      });
    } catch {
      safe = false;
    }
  }

  if (!safe) {
    throw new Error(
      `[pracht] Vite \`base\` is set to ${JSON.stringify(base)}, but root-absolute deploy bases must contain safe URL segments. ` +
        "Repeated slashes, malformed escapes, and segments that decode to a path separator, `.`, `..`, NUL, or another control character are not allowed.",
    );
  }
}

function isGraphOnlyMode(): boolean {
  return process.env[PRACHT_GRAPH_ONLY_ENV] === "1";
}

function createEdgeRuntimeSafetyPlugin(adapter: PrachtAdapter): Plugin {
  let isSsrBuild = false;
  let root = process.cwd();

  return {
    name: "pracht:edge-runtime-safety",
    apply: "build",
    enforce: "post",

    configResolved(config) {
      isSsrBuild = !!config.build.ssr;
      root = config.root ?? root;
    },

    generateBundle(_options, bundle) {
      // Prefer Vite's environment identity when available and retain the
      // config flag for direct Rollup/plugin tests and older Vite contexts.
      const consumer = this.environment?.config?.consumer;
      const isServerBundle = consumer ? consumer === "server" : isSsrBuild;
      if (!isServerBundle) return;

      const provided = adapter.edgeNodeBuiltins?.(root) ?? [];
      if (provided === true) return;
      const allowed = new Set([...provided].map(normalizeNodeBuiltin));
      const survivors: Array<{ chunk: string; specifier: string }> = [];
      for (const [fileName, output] of Object.entries(bundle)) {
        if (output.type !== "chunk") continue;
        for (const specifier of collectNodeBuiltinImports(this.parse(output.code))) {
          if (allowed.has(normalizeNodeBuiltin(specifier))) continue;
          survivors.push({ chunk: fileName, specifier });
        }
      }

      if (survivors.length === 0) return;
      this.error(
        [
          "[pracht] Edge server bundle retains Node.js builtin imports that are unavailable at runtime:",
          ...survivors.map(({ chunk, specifier }) => `  - ${specifier} in ${chunk}`),
          "Remove the Node-only dependency or move that route to a Node deployment target.",
        ].join("\n"),
      );
    },
  };
}

function listedEdgeNodeBuiltins(adapter: PrachtAdapter, root: string): string[] {
  const provided = adapter.edgeNodeBuiltins?.(resolve(root));
  return provided && provided !== true ? [...provided] : [];
}

function normalizeNodeBuiltin(specifier: string): string {
  return specifier.startsWith("node:") ? specifier : `node:${specifier}`;
}

function collectNodeBuiltinImports(program: unknown): Set<string> {
  const imports = new Set<string>();

  function sourceValue(node: unknown): string | null {
    if (!node || typeof node !== "object" || !("value" in node)) return null;
    return typeof node.value === "string" ? node.value : null;
  }

  function visit(node: unknown): void {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!node || typeof node !== "object") return;

    const record = node as Record<string, unknown>;
    const type = record.type;
    if (
      type === "ImportDeclaration" ||
      type === "ExportAllDeclaration" ||
      type === "ExportNamedDeclaration" ||
      type === "ImportExpression"
    ) {
      const specifier = sourceValue(record.source);
      if (specifier && isBuiltin(specifier)) imports.add(specifier);
    } else if (type === "CallExpression") {
      const callee = record.callee as Record<string, unknown> | undefined;
      const isImport = callee?.type === "Import";
      const isRequire = callee?.type === "Identifier" && callee.name === "require";
      if (isImport || isRequire) {
        const specifier = sourceValue((record.arguments as unknown[] | undefined)?.[0]);
        if (specifier && isBuiltin(specifier)) imports.add(specifier);
      }
    }

    for (const value of Object.values(record)) visit(value);
  }

  visit(program);
  return imports;
}

/** Upper bound on how long closing the dev server waits for `waitUntil()` work. */
const DEV_WAIT_UNTIL_DRAIN_TIMEOUT_MS = 5_000;

const MANIFEST_CORE_IMPORTS = new Set(["defineApp", "group", "route", "timeRevalidate"]);

function rewriteManifestCoreImports(code: string): string {
  return code.replace(
    /import\s+(type\s+)?\{([^}]+)\}\s+from\s+(['"])@pracht\/core\3/g,
    (match, typeKeyword: string | undefined, specifiers: string, quote: string) => {
      const valueImports = specifiers
        .split(",")
        .map((specifier) => specifier.trim())
        .filter(Boolean)
        .filter((specifier) => !specifier.startsWith("type "))
        .map((specifier) => specifier.split(/\s+as\s+/)[0]?.trim())
        .filter(Boolean);

      if (!typeKeyword && valueImports.some((specifier) => !MANIFEST_CORE_IMPORTS.has(specifier))) {
        return match;
      }

      return `import ${typeKeyword ?? ""}{${specifiers}} from ${quote}@pracht/core/manifest${quote}`;
    },
  );
}

// Client-side dependencies the scanner can never discover on its own: the
// virtual client entry imports `@pracht/core/client`, and the plugin's
// transforms inject `@pracht/core/manifest` imports after scanning. Without
// pre-bundling them, the first browser hit triggers a re-optimize + full
// reload that aborts in-flight module requests mid-hydration. `@pracht/core`
// is included alongside them so user imports share the same optimized chunk
// graph (a source copy next to a pre-bundled client copy splits the runtime
// context in two).
const PRACHT_OPTIMIZE_DEPS_INCLUDE = [
  "@pracht/core",
  "@pracht/core/client",
  "@pracht/core/islands-client",
  "@pracht/core/manifest",
  // Dev-only page tools read the mounted route runtime; pre-bundling them in
  // the same run as `@pracht/core/client` keeps that state in one module.
  "@pracht/core/dev-page-tools",
];

// Package names only: Vite matches `dedupe` against the bare package id, so a
// subpath entry such as `preact/hooks` would never match. Deduping `preact`
// already covers every subpath, since they all resolve through that package —
// and with them the `options` object `preact/hooks` mutates, which is the
// state a second copy splits in two.
const PREACT_DEDUPE = ["preact", "preact-render-to-string"];
// Published Pracht packages live under node_modules, where Vite would
// externalize them from Node/static SSR builds. Keep them in the bundle so
// compile-time values such as import.meta.env.BASE_URL are transformed and
// module-scoped request state is shared with generated app code.
const PRACHT_SSR_NO_EXTERNAL = /^@pracht\//;

function createPrachtOptimizeDepsInclude(root: string): string[] {
  // Vite deliberately leaves workspace-linked packages un-optimized (they are
  // treated as source). Force-including only some `@pracht/core` entries in
  // that setup would create a pre-bundled copy of the runtime next to the
  // linked source copy and split the router context in two — so the includes
  // only apply when the app resolves `@pracht/core` from node_modules.
  try {
    const corePackageJson = findAppCorePackageJson(root);
    if (!corePackageJson) return [];
    // A workspace link lives in node_modules too; its real path does not.
    if (!toPosixPath(realpathSync(corePackageJson)).includes("/node_modules/")) return [];
    // An installed core older than this plugin has no dev-page-tools entry;
    // including it would make Vite warn about an unresolvable dependency on
    // top of the generated module's own one-line warning.
    return appCoreHasDevPageTools(root)
      ? PRACHT_OPTIMIZE_DEPS_INCLUDE
      : PRACHT_OPTIMIZE_DEPS_INCLUDE.filter((entry) => entry !== "@pracht/core/dev-page-tools");
  } catch {
    return [];
  }
}

/**
 * The client entry imports the app root eagerly, so its dependencies (e.g.
 * `@pracht/query/root`) must be found by the startup scan, not on the first
 * page load, which would answer 504 "Outdated Optimize Dep" and reload. A
 * manifest that writes the root as a string gives the scanner nothing to
 * follow. A root the build cannot read is reported by the virtual modules.
 */
function appRootOptimizeDepsEntries(
  resolved: ResolvedPrachtPluginOptions,
  projectRoot: string,
): string[] {
  try {
    const appRoot = findAppRootModule(resolved, projectRoot);
    return appRoot ? [toOptimizeDepsEntry(appRoot.id)] : [];
  } catch {
    return [];
  }
}

function withPrachtOptimizeDepsEntries(
  config: UserConfig,
  resolved: ResolvedPrachtPluginOptions,
  prachtInclude: string[],
  extraEntries: string[] = [],
): UserConfig {
  const prachtEntries = [
    ...createPrachtOptimizeDepsEntries(resolved, config.optimizeDeps?.extensions),
    ...extraEntries,
  ];
  const environments = Object.fromEntries(
    Object.entries(config.environments ?? {}).map(([name, environment]) => [
      name,
      {
        optimizeDeps: {
          entries: mergeOptimizeDepsEntries(environment.optimizeDeps?.entries, [
            ...createPrachtOptimizeDepsEntries(
              resolved,
              environment.optimizeDeps?.extensions ?? config.optimizeDeps?.extensions,
            ),
            ...extraEntries,
          ]),
        },
      },
    ]),
  );

  return {
    optimizeDeps: {
      entries: mergeOptimizeDepsEntries(config.optimizeDeps?.entries, prachtEntries),
      ...(prachtInclude.length > 0
        ? { include: mergeOptimizeDepsEntries(config.optimizeDeps?.include, prachtInclude) }
        : {}),
    },
    ...(Object.keys(environments).length > 0 ? { environments } : {}),
  };
}

const VITE_SCANNABLE_ROUTE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mts",
  ".mjs",
  ".cts",
  ".cjs",
  // Vite's dependency scanner extracts module scripts from these formats.
  ".vue",
  ".svelte",
  ".astro",
  ".imba",
]);

function createPrachtOptimizeDepsEntries(
  resolved: ResolvedPrachtPluginOptions,
  optimizerExtensions: string[] | undefined,
): string[] {
  const scriptExtensions = "{ts,tsx,js,jsx}";
  const explicitlyScannable = new Set(optimizerExtensions ?? []);
  const routeExtensions = extensionGlob(
    [...new Set([...DEFAULT_ROUTE_EXTENSIONS, ...resolved.additionalExtensions])].filter(
      (extension) =>
        VITE_SCANNABLE_ROUTE_EXTENSIONS.has(extension) || explicitlyScannable.has(extension),
    ),
  );
  // Every pracht-owned directory is seeded, minus the tests and mocks that
  // live beside its modules: seeding a test would pre-bundle its runner for
  // the browser.
  const directory = (dir: string, extensions: string): string[] => {
    const entry = toOptimizeDepsEntry(dir);
    return moduleGlob(entry, `${entry}/**/*.${extensions}`);
  };
  const entries = resolved.pagesDir
    ? [
        ...directory(resolved.pagesDir, routeExtensions),
        ...directory(resolved.middlewareDir, scriptExtensions),
        ...directory(resolved.apiDir, scriptExtensions),
        ...directory(resolved.serverDir, scriptExtensions),
        ...directory(resolved.islandsDir, scriptExtensions),
      ]
    : [
        toOptimizeDepsEntry(resolved.appFile),
        ...directory(resolved.routesDir, routeExtensions),
        ...directory(resolved.shellsDir, routeExtensions),
        ...directory(resolved.middlewareDir, scriptExtensions),
        ...directory(resolved.apiDir, scriptExtensions),
        ...directory(resolved.serverDir, scriptExtensions),
        ...directory(resolved.islandsDir, scriptExtensions),
        ...directory(resolved.capabilitiesDir, scriptExtensions),
      ];

  return [...new Set(entries.filter(Boolean))];
}

function mergeOptimizeDepsEntries(
  userEntries: string | string[] | undefined,
  prachtEntries: string[],
): string[] {
  const normalizedUserEntries = Array.isArray(userEntries)
    ? userEntries
    : userEntries
      ? [userEntries]
      : [];
  return [...new Set([...normalizedUserEntries, ...prachtEntries])];
}

function toOptimizeDepsEntry(path: string): string {
  return toPosixPath(path).replace(/^\.\//, "").replace(/^\//, "").replace(/\/$/, "");
}

/**
 * Restart the dev server when the pages graph gains or loses a file.
 *
 * `capabilitiesDir` is watched alongside `pagesDir` because the generated
 * manifest registers capabilities from it: without this, adding
 * `src/capabilities/x.ts` leaves its endpoint 404ing until some unrelated page
 * changes, and deleting one leaves a manifest pointing at a module that is
 * gone — a 500 on every capability endpoint. The cached manifest source is
 * cleared first so the restart regenerates it. Edits (as opposed to
 * add/unlink) go through `handleHotUpdate`, which clears the same cache
 * without a restart.
 */
function watchPagesDirectory(
  server: import("vite").ViteDevServer,
  resolved: ResolvedPrachtPluginOptions,
  root: string,
): void {
  const watched = [
    toPosixPath(resolveConfigPath(root, resolved.pagesDir)),
    toPosixPath(resolveConfigPath(root, resolved.capabilitiesDir)),
  ];
  // A test or mock appearing beside pages changes nothing the manifest reads.
  const isWatched = (file: string): boolean => {
    const path = toPosixPath(file);
    return watched.some(
      (dir) =>
        path === dir ||
        (path.startsWith(`${dir}/`) && !isNonModuleFile(path.slice(dir.length + 1))),
    );
  };

  for (const event of ["add", "unlink"] as const) {
    server.watcher.on(event, (file: string) => {
      if (!isWatched(file)) return;
      clearPagesAppSourceCache();
      server.restart();
    });
  }
}

function invalidateVirtualModules(server: import("vite").ViteDevServer): void {
  const clientMod = server.moduleGraph.getModuleById(PRACHT_CLIENT_MODULE_ID);
  const serverMod = server.moduleGraph.getModuleById(PRACHT_SERVER_MODULE_ID);
  const devMod = server.moduleGraph.getModuleById(PRACHT_DEV_MODULE_ID);
  if (clientMod) server.moduleGraph.invalidateModule(clientMod);
  if (serverMod) server.moduleGraph.invalidateModule(serverMod);
  if (devMod) server.moduleGraph.invalidateModule(devMod);
}

/**
 * Invalidate what an edit to the app manifest (or a module it imports) makes
 * stale: every virtual module generated from the manifest, and each of `files`
 * (the changed file and any module whose role changed) with its importers,
 * transitively, so nothing serves a transform or a route table from before.
 */
function invalidateManifestDependents(server: import("vite").ViteDevServer, files: string[]): void {
  for (const id of [
    PRACHT_CLIENT_MODULE_ID,
    PRACHT_SERVER_MODULE_ID,
    PRACHT_DEV_MODULE_ID,
    PRACHT_CAPABILITIES_MODULE_ID,
    PRACHT_WEBMCP_MODULE_ID,
    PRACHT_ISLANDS_CLIENT_MODULE_ID,
    PRACHT_DEV_PAGE_TOOLS_MODULE_ID,
  ]) {
    const mod = server.moduleGraph.getModuleById(id);
    if (mod) server.moduleGraph.invalidateModule(mod);
  }
  const seen = new Set<unknown>();
  const queue = files.flatMap((file) => [...(server.moduleGraph.getModulesByFile(file) ?? [])]);
  while (queue.length > 0) {
    const mod = queue.pop()!;
    if (seen.has(mod)) continue;
    seen.add(mod);
    server.moduleGraph.invalidateModule(mod);
    queue.push(...mod.importers);
  }
}

/** An inline lazy module ref, `() => import("./x")`, as the manifest transform rewrites it. */

function symmetricDifference(previous: Set<string>, next: Set<string>): string[] {
  return [
    ...[...previous].filter((file) => !next.has(file)),
    ...[...next].filter((file) => !previous.has(file)),
  ];
}

function computeRouteFileDirs(root: string, resolved: ResolvedPrachtPluginOptions): string[] {
  const dirs = resolved.pagesDir ? [resolved.pagesDir] : [resolved.routesDir, resolved.shellsDir];
  return dirs.map((dir) => canonicalFilePath(resolveConfigPath(root, dir))).map(withTrailingSep);
}

/**
 * Route and shell modules the manifest names outside the routes and shells
 * directories, by absolute path. They are route modules wherever they live, so
 * every import of one is stripped for the client like an import of a module
 * under `src/routes/`.
 */
function computeExternalRouteFiles(
  root: string,
  resolved: ResolvedPrachtPluginOptions,
): Set<string> {
  const external = collectExternalManifestModules(resolved, root);
  const files = new Set<string>();
  for (const file of [...external.routes, ...external.shells]) {
    const abs = resolveConfigPath(root, file);
    files.add(toPosixPath(abs));
    files.add(canonicalFilePath(abs));
  }
  return files;
}

function isExternalRouteFile(id: string, files: Set<string>, extensions: Set<string>): boolean {
  if (files.size === 0) return false;
  const queryStart = id.indexOf("?");
  const path = toPosixPath(queryStart === -1 ? id : id.slice(0, queryStart));
  const extIndex = path.lastIndexOf(".");
  return extIndex !== -1 && extensions.has(path.slice(extIndex)) && files.has(path);
}

/**
 * Whether `id` is one of the capability modules the manifest registers.
 * Matching the registered set rather than a directory keeps ordinary files that
 * merely live beside capabilities importable, and still catches a capability
 * registered from anywhere else in the project. Extension-agnostic, because the
 * comparison is against paths the manifest already resolved.
 */
function isCapabilityModule(id: string, capabilityModulePaths: Set<string>): boolean {
  if (capabilityModulePaths.size === 0) return false;
  const queryStart = id.indexOf("?");
  const path = queryStart === -1 ? id : id.slice(0, queryStart);
  if (path.startsWith("\0") || path.startsWith("virtual:")) return false;
  return capabilityModulePaths.has(canonicalFilePath(path));
}

/**
 * The canonical path of the module `defineApp({ root })` registers, or `null`.
 * A root the build cannot read is reported by the client entry's codegen, which
 * reads the same registration, so it is not this lookup's error to raise.
 */
function resolveAppRootFile(resolved: ResolvedPrachtPluginOptions, root: string): string | null {
  try {
    const appRoot = findAppRootModule(resolved, root);
    return appRoot ? canonicalFilePath(resolveConfigPath(root, appRoot.id)) : null;
  } catch {
    return null;
  }
}

function isAppRootModule(id: string, appRootFile: string | null): boolean {
  if (appRootFile === null) return false;
  const queryStart = id.indexOf("?");
  const path = queryStart === -1 ? id : id.slice(0, queryStart);
  if (path.startsWith("\0") || path.startsWith("virtual:")) return false;
  return canonicalFilePath(path) === appRootFile;
}

/** Whether `modulePath` is the pages directory's root `_app.config` module. */
function isPagesAppConfigModule(
  modulePath: string,
  root: string,
  resolved: ResolvedPrachtPluginOptions,
): boolean {
  return [".ts", ".tsx", ".js", ".jsx"].some(
    (extension) =>
      modulePath ===
      canonicalFilePath(resolveConfigPath(root, `${resolved.pagesDir}/_app.config${extension}`)),
  );
}

function isRootMiddlewareModule(
  id: string,
  root: string,
  resolved: ResolvedPrachtPluginOptions,
): boolean {
  const queryStart = id.indexOf("?");
  const path = queryStart === -1 ? id : id.slice(0, queryStart);
  if (path.startsWith("\0") || path.startsWith("virtual:")) return false;

  const middlewareDir = resolved.pagesDir || resolved.middlewareDir;
  const modulePath = canonicalFilePath(path);
  return [".ts", ".tsx", ".js", ".jsx"].some(
    (extension) =>
      modulePath ===
      canonicalFilePath(resolveConfigPath(root, `${middlewareDir}/_middleware${extension}`)),
  );
}

/**
 * Match Vite's canonical module ids even when the manifest path crosses a
 * symlink (including macOS' /var -> /private/var alias). Missing paths keep
 * their lexical identity so the projection code can raise its precise missing
 * capability error later.
 */
function canonicalFilePath(path: string): string {
  try {
    return toPosixPath(realpathSync.native(path));
  } catch {
    return toPosixPath(path);
  }
}

function isRouteOrShellFile(id: string, dirs: string[], extensions: Set<string>): boolean {
  if (dirs.length === 0) return false;
  const queryStart = id.indexOf("?");
  const path = queryStart === -1 ? id : id.slice(0, queryStart);
  // Skip virtual modules and non-file ids.
  if (path.startsWith("\0") || path.startsWith("virtual:")) return false;
  const extIndex = path.lastIndexOf(".");
  if (extIndex === -1) return false;
  const ext = path.slice(extIndex);
  if (!extensions.has(ext)) return false;
  const normalized = toPosixPath(path);
  return dirs.some((dir) => normalized.startsWith(dir));
}

const SERVER_ISLAND_MODULE_RE = /\.(?:[cm]?[jt]sx?)$/;

/**
 * The project-root-relative path of a server island module (the key the server's
 * server island registry uses), or null when `id` is not one.
 */
function serverIslandModuleFile(id: string, root: string, serverIslandsDir: string): string | null {
  const file = toPosixPath(id.split("?")[0] ?? "");
  const directory = withTrailingSep(resolveConfigPath(root, serverIslandsDir));
  if (!file.startsWith(directory) || !SERVER_ISLAND_MODULE_RE.test(file)) return null;
  const normalizedRoot = toPosixPath(root).replace(/\/$/, "");
  return file.startsWith(`${normalizedRoot}/`) ? file.slice(normalizedRoot.length) : null;
}

function resolveConfigPath(root: string, configPath: string): string {
  const normalizedRoot = toPosixPath(root).replace(/\/$/, "");
  const relativePath = configPath.replace(/^\//, "");
  if (normalizedRoot.startsWith("/") && !/^[A-Za-z]:\//.test(normalizedRoot)) {
    return `${normalizedRoot}/${relativePath}`;
  }
  return toPosixPath(resolve(root, relativePath));
}

function withTrailingSep(p: string): string {
  return p.endsWith("/") ? p : `${p}/`;
}
