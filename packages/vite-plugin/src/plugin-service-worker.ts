import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { PRACHT_SERVICE_WORKER_ENV } from "@pracht/core/adapter";
import type { Connect, Plugin, ResolvedConfig } from "vite";

import type { ResolvedPrachtPluginOptions } from "./plugin-options.ts";

/** The build's file lists, imported by the app's service worker. */
export const PRACHT_SERVICE_WORKER_MODULE_ID = "virtual:pracht/service-worker";
/** The standalone script that registers the worker on pages without a client entry. */
export const PRACHT_SERVICE_WORKER_REGISTER_MODULE_ID = "virtual:pracht/service-worker-register";
/** Where the bundled worker is written, relative to the client output. */
export const SERVICE_WORKER_OUTPUT_FILE = "service-worker.js";

const DEFAULT_SERVICE_WORKER_FILES = [
  "/src/service-worker.ts",
  "/src/service-worker.js",
  "/src/service-worker.mts",
  "/src/service-worker.mjs",
];

const STYLESHEET_IMPORT = /\.(?:css|scss|sass|less|styl|stylus|pcss|postcss|sss)(?:$|\?)/;

export function isServiceWorkerModule(id: string): boolean {
  return id === PRACHT_SERVICE_WORKER_MODULE_ID;
}

export function isServiceWorkerRegisterModule(id: string): boolean {
  return (
    id === PRACHT_SERVICE_WORKER_REGISTER_MODULE_ID ||
    id.endsWith(PRACHT_SERVICE_WORKER_REGISTER_MODULE_ID)
  );
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * The app's service worker source, or `null` when it has none: the feature is
 * switched on by the file existing, like the islands directory.
 */
export function resolveServiceWorkerFile(
  resolved: Pick<ResolvedPrachtPluginOptions, "serviceWorker">,
  root: string,
): string | null {
  if (resolved.serviceWorker === false || resolved.serviceWorker === "remove") return null;
  const configured = resolved.serviceWorker.file;
  if (configured !== undefined) {
    const file = resolve(root, configured.replace(/^[/\\]+/, ""));
    if (!isFile(file)) {
      throw new Error(
        `[pracht] pracht({ serviceWorker: { file: ${JSON.stringify(configured)} } }) does not exist ` +
          `(looked for ${JSON.stringify(file)}).`,
      );
    }
    return file;
  }
  for (const candidate of DEFAULT_SERVICE_WORKER_FILES) {
    const file = resolve(root, candidate.slice(1));
    if (existsSync(file) && isFile(file)) return file;
  }
  return null;
}

/**
 * Whether the build running this plugin goes on to bundle the worker. Only
 * `pracht build` does, and it says so through the environment: a build that
 * will not write `service-worker.js` must not ship pages that ask for it.
 */
export function buildsServiceWorker(): boolean {
  return process.env[PRACHT_SERVICE_WORKER_ENV] === "1";
}

/**
 * What a page does about the worker when it loads:
 *
 * - `"register"` — the app has a worker and pages register it;
 * - `"retire"` — `serviceWorker: "remove"`: nothing is registered, and a page
 *   that still has a worker asks the browser to fetch the removal script now;
 * - `null` — nothing: no worker, `register: false`, or a build that does not
 *   go on to write the worker.
 */
export type ServiceWorkerPageMode = "register" | "retire" | null;

export function serviceWorkerPageMode(
  resolved: Pick<ResolvedPrachtPluginOptions, "serviceWorker">,
  root: string,
): ServiceWorkerPageMode {
  if (resolved.serviceWorker === false || !buildsServiceWorker()) return null;
  if (resolved.serviceWorker === "remove") return "retire";
  if (resolved.serviceWorker.register === false) return null;
  return resolveServiceWorkerFile(resolved, root) === null ? null : "register";
}

/**
 * The directory the worker is served from, which is also the widest scope it
 * can control. A worker has to share the page's origin, so a build whose
 * assets live on a CDN base still serves its worker from the site root.
 */
export function serviceWorkerScope(base: string): string {
  if (!base.startsWith("/") || base.startsWith("//")) return "/";
  return base.endsWith("/") ? base : `${base}/`;
}

export function serviceWorkerUrl(base: string): string {
  return serviceWorkerScope(base) + SERVICE_WORKER_OUTPUT_FILE;
}

/**
 * The worker code a page runs, shared by the client entry, the islands
 * bootstrap, and the standalone script.
 *
 * Registration waits for `load` so the worker's downloads do not compete with
 * the page's own, and a refused registration (private browsing, an insecure
 * origin) is not an error the app has to hear about.
 *
 * Retiring asks for an update check outright. A browser checks for a new
 * worker script when a page loads, but may put that off while other tabs of
 * the site are open; a worker being removed should not wait on that.
 */
export function createServiceWorkerPageSource(
  base: string,
  mode: Exclude<ServiceWorkerPageMode, null>,
): string[] {
  if (mode === "retire") {
    return [
      'if ("serviceWorker" in navigator) {',
      `  navigator.serviceWorker.getRegistration(${JSON.stringify(serviceWorkerScope(base))}).then((registration) => registration && registration.update()).catch(() => {});`,
      "}",
    ];
  }
  return [
    'if ("serviceWorker" in navigator) {',
    `  const registerPrachtServiceWorker = () => navigator.serviceWorker.register(${JSON.stringify(serviceWorkerUrl(base))}).catch(() => {});`,
    '  if (document.readyState === "complete") registerPrachtServiceWorker();',
    '  else addEventListener("load", registerPrachtServiceWorker, { once: true });',
    "}",
  ];
}

/** What `virtual:pracht/service-worker` exports. */
export interface ServiceWorkerManifest {
  /** The build id: different for every build. */
  version: string;
  /** Build output — scripts, stylesheets, imported assets — as URLs. */
  build: string[];
  /** Files from the public directory, as URLs. */
  files: string[];
  /** Pages rendered at build time, as URLs. */
  prerendered: string[];
}

export function createServiceWorkerModuleSource(
  manifest: ServiceWorkerManifest,
  base: string,
): string {
  return [
    `export const version = ${JSON.stringify(manifest.version)};`,
    `export const base = ${JSON.stringify(serviceWorkerScope(base))};`,
    `export const build = ${JSON.stringify(manifest.build)};`,
    `export const files = ${JSON.stringify(manifest.files)};`,
    `export const prerendered = ${JSON.stringify(manifest.prerendered)};`,
    "",
  ].join("\n");
}

/**
 * Outside the worker's own build the lists are empty: only a finished build
 * knows them, and `pracht dev` runs no worker.
 */
export function createPlaceholderServiceWorkerModuleSource(base: string): string {
  return createServiceWorkerModuleSource(
    { version: "dev", build: [], files: [], prerendered: [] },
    base,
  );
}

export interface ServiceWorkerBuildOptions {
  /** The client output directory the worker is written into. */
  outDir: string;
  logLevel?: "info" | "warn" | "error" | "silent";
}

export interface ServiceWorkerBuild {
  /** Absolute path of the worker's source file; `null` for a removal. */
  file: string | null;
  /** The build writes a worker that unregisters itself, not the app's. */
  removal?: true;
  /** The URL the built worker is served at. */
  url: string;
  /** Bundle the worker with `manifest` baked in and return the file written. */
  build(manifest: ServiceWorkerManifest, options: ServiceWorkerBuildOptions): Promise<string>;
}

/**
 * The worker build `pracht build` runs once the client output is complete —
 * after prerendering, which is when the lists it bakes in are known.
 *
 * It is a build of its own rather than another client entry: a worker is one
 * classic script at a fixed URL, with no hash in its name and no chunks beside
 * it. The app's Vite config is not loaded again, so its plugins cannot emit
 * their client output a second time; the worker gets the parts of the resolved
 * config that decide how its source is read — aliases, defines, env, target —
 * and `plugins`, the checks pracht runs on every browser bundle.
 */
export function createServiceWorkerBuild(
  file: string,
  config: ResolvedConfig,
  plugins: readonly Plugin[] = [],
): ServiceWorkerBuild {
  return {
    file,
    url: serviceWorkerUrl(config.base),
    async build(manifest, options) {
      const output = resolve(options.outDir, SERVICE_WORKER_OUTPUT_FILE);
      assertNoExistingWorker(output, `the service worker built from ${JSON.stringify(file)}`);

      const manifestPlugin: Plugin = {
        name: "pracht:service-worker-manifest",
        enforce: "pre",
        resolveId(id, importer) {
          if (isServiceWorkerModule(id)) return `\0${PRACHT_SERVICE_WORKER_MODULE_ID}`;
          // Vite would bundle the stylesheet as code that appends a <style>
          // element, and a worker has no document to append it to.
          if (STYLESHEET_IMPORT.test(id)) {
            throw new Error(
              `[pracht] The service worker imports the stylesheet ${JSON.stringify(id)}` +
                `${importer ? ` (from ${JSON.stringify(importer)})` : ""}. A worker has no document to ` +
                "apply it to — remove the import.",
            );
          }
          return null;
        },
        load(id) {
          return id === `\0${PRACHT_SERVICE_WORKER_MODULE_ID}`
            ? createServiceWorkerModuleSource(manifest, config.base)
            : null;
        },
      };

      // Last of all plugins, so it sees what every one of them added.
      const singleFilePlugin: Plugin = {
        name: "pracht:service-worker-single-file",
        enforce: "post",
        generateBundle: {
          order: "post",
          // The lists were collected before this build ran, and a worker has
          // no document to put a stylesheet in: anything written beside the
          // script is a file no page and no precache list knows about.
          handler(_options, bundle) {
            const extra = Object.keys(bundle).filter((name) => name !== SERVICE_WORKER_OUTPUT_FILE);
            if (extra.length > 0) {
              throw new Error(
                `[pracht] The service worker (${JSON.stringify(file)}) imports something Vite emits as ` +
                  `a separate file: ${extra.map((name) => JSON.stringify(name)).join(", ")}. A worker is one ` +
                  "script — remove the stylesheet or asset import it reaches.",
              );
            }
          },
        },
      };

      const { build } = await import("vite");
      await build({
        configFile: false,
        root: config.root,
        base: config.base,
        mode: config.mode,
        envDir: config.envDir,
        envPrefix: config.envPrefix,
        logLevel: options.logLevel,
        define: config.define,
        resolve: { alias: config.resolve.alias },
        publicDir: false,
        plugins: [manifestPlugin, ...plugins, singleFilePlugin],
        build: {
          outDir: options.outDir,
          emptyOutDir: false,
          copyPublicDir: false,
          manifest: false,
          modulePreload: false,
          reportCompressedSize: false,
          minify: config.build.minify,
          target: config.build.target,
          rollupOptions: {
            input: { "service-worker": file },
            // One classic script: an IIFE has no chunks, so a dynamic import
            // in the worker is inlined rather than split out.
            output: { format: "iife", entryFileNames: SERVICE_WORKER_OUTPUT_FILE },
          },
        },
      });
      return output;
    },
  };
}

function assertNoExistingWorker(output: string, source: string): void {
  if (!existsSync(output)) return;
  throw new Error(
    `[pracht] ${JSON.stringify(output)} already exists, so ${source} would replace it. Remove ` +
      `${SERVICE_WORKER_OUTPUT_FILE} from the public directory, or pass \`serviceWorker: false\` to ` +
      "pracht() to keep the hand-written file.",
  );
}

/**
 * A worker that takes an installed one out of service: it takes over at once,
 * deletes the caches `serveOffline()` made for its scope, and unregisters. It
 * has no `fetch` listener, so a page it still controls goes to the network.
 *
 * `reload` also reloads those pages, which is right for a developer's own tab
 * and not for a visitor's.
 */
export function createRemovalWorkerSource({ reload }: { reload: boolean }): string {
  return [
    'self.addEventListener("install", () => self.skipWaiting());',
    'self.addEventListener("activate", (event) => {',
    "  event.waitUntil(",
    "    (async () => {",
    "      // Only this scope's caches: another app on the origin keeps its own.",
    '      const prefix = "pracht:" + encodeURIComponent(self.registration.scope) + ":";',
    "      for (const name of await caches.keys()) {",
    "        if (name.startsWith(prefix)) await caches.delete(name);",
    "      }",
    "      await self.registration.unregister();",
    ...(reload
      ? [
          '      for (const client of await self.clients.matchAll({ type: "window" })) {',
          "        client.navigate(client.url);",
          "      }",
        ]
      : []),
    "    })(),",
    "  );",
    "});",
    "",
  ].join("\n");
}

/**
 * `serviceWorker: "remove"`: the build writes the removal worker where the
 * app's worker used to be, so browsers that installed it replace it.
 */
export function createServiceWorkerRemoval(config: ResolvedConfig): ServiceWorkerBuild {
  return {
    file: null,
    removal: true,
    url: serviceWorkerUrl(config.base),
    async build(_manifest, options) {
      const output = resolve(options.outDir, SERVICE_WORKER_OUTPUT_FILE);
      assertNoExistingWorker(output, 'the removal worker of `serviceWorker: "remove"`');
      mkdirSync(options.outDir, { recursive: true });
      writeFileSync(output, createRemovalWorkerSource({ reload: false }));
      return output;
    },
  };
}

/**
 * `pracht dev` runs no service worker, but a production build previewed on
 * the same origin leaves one behind, and it keeps answering public files from
 * its cache. The browser re-fetches a worker's script when a page it controls
 * is loaded, so serving the removal worker at the same URL retires it.
 */
export function createDevServiceWorkerMiddleware(base: string): Connect.NextHandleFunction {
  const url = serviceWorkerUrl(base);
  const source =
    "// pracht dev runs no service worker. This one retires a worker that a\n" +
    "// production build left on this origin.\n" +
    createRemovalWorkerSource({ reload: true });
  return (req, res, next) => {
    if ((req.method !== "GET" && req.method !== "HEAD") || req.url?.split("?")[0] !== url) {
      next();
      return;
    }
    res.statusCode = 200;
    res.setHeader("content-type", "text/javascript; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    res.end(req.method === "HEAD" ? undefined : source);
  };
}
