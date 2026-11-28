import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { stripPrachtClientModuleQuery } from "./client-module-query.ts";
import { PRACHT_SERVICE_WORKER_REGISTER_MODULE_ID } from "./plugin-service-worker.ts";

export const PRACHT_CLIENT_MODULE_ID = "virtual:pracht/client";
export const PRACHT_SERVER_MODULE_ID = "virtual:pracht/server";
export const PRACHT_DEV_MODULE_ID = "virtual:pracht/dev-metadata";
export const PRACHT_ISLANDS_CLIENT_MODULE_ID = "virtual:pracht/islands-client";
export const PRACHT_SERVER_ISLANDS_CLIENT_MODULE_ID = "virtual:pracht/server-islands-client";
export const PRACHT_CAPABILITIES_MODULE_ID = "virtual:pracht/capabilities";
export const PRACHT_WEBMCP_MODULE_ID = "virtual:pracht/webmcp";
/** One WebMCP tool's metadata and schema, imported only by routes that activate it. */
export const PRACHT_WEBMCP_TOOL_MODULE_PREFIX = "virtual:pracht/webmcp-tool/";
export const PRACHT_DEV_PAGE_TOOLS_MODULE_ID = "virtual:pracht/dev-page-tools";

// Browser-safe path alias — the colon in "virtual:" is parsed as a protocol
// scheme by browsers, so we serve the client module from a plain path.
export const CLIENT_BROWSER_PATH = "/@pracht/client.js";
export const ISLANDS_CLIENT_BROWSER_PATH = "/@pracht/islands.js";
export const SERVER_ISLANDS_CLIENT_BROWSER_PATH = "/@pracht/server-islands.js";
/** Dev-only: the WebMCP page tools every dev document loads. Never emitted by a build. */
export const DEV_PAGE_TOOLS_BROWSER_PATH = "/@pracht/dev-page-tools.js";

export interface ViteManifestEntry {
  file: string;
  src?: string;
  css?: string[];
  imports?: string[];
  dynamicImports?: string[];
}

export interface ClientBuildAssets {
  clientEntryUrl: string | null;
  islandsEntryUrl: string | null;
  serverIslandsEntryUrl: string | null;
  /** The standalone service worker registration script, when the app has a worker. */
  serviceWorkerRegisterEntryUrl: string | null;
  cssManifest: Record<string, string[]>;
  cssContentManifest: Record<string, string>;
  jsManifest: Record<string, string[]>;
}

/**
 * `base` prefixes every emitted asset URL. Vite normalizes it to leading and
 * trailing slashes; a CDN base (absolute or protocol-relative) is used as-is,
 * so the manifest paths still resolve.
 */
function assetUrl(file: string, base: string): string {
  return `${base}${file}`;
}

/**
 * The directory the client build wrote to, located by its manifest. Assets the
 * server build emits for routes outside the client bundle are copied here, so
 * they are served from the same place as every other asset.
 */
export function resolveClientOutDir(root = process.cwd()): string | undefined {
  const manifestPath = findClientManifest(root);
  return manifestPath ? dirname(dirname(manifestPath)) : undefined;
}

function findClientManifest(root: string): string | undefined {
  return ["dist/client/.vite/manifest.json", "dist/.vite/manifest.json"]
    .map((candidate) => resolve(root, candidate))
    .find((candidate) => existsSync(candidate));
}

export function readClientBuildAssets(
  root = process.cwd(),
  base = "/",
  inlineCss = false,
): ClientBuildAssets {
  const manifestPath = findClientManifest(root);
  if (!manifestPath) {
    return {
      clientEntryUrl: null,
      islandsEntryUrl: null,
      serverIslandsEntryUrl: null,
      serviceWorkerRegisterEntryUrl: null,
      cssManifest: {},
      cssContentManifest: {},
      jsManifest: {},
    };
  }

  const rawManifest = readFileSync(manifestPath, "utf-8");
  const manifest = JSON.parse(rawManifest) as Record<string, ViteManifestEntry>;
  const clientEntry = manifest[PRACHT_CLIENT_MODULE_ID];
  const islandsEntry = manifest[PRACHT_ISLANDS_CLIENT_MODULE_ID];
  const serverIslandsEntry = manifest[PRACHT_SERVER_ISLANDS_CLIENT_MODULE_ID];
  const serviceWorkerRegisterEntry = manifest[PRACHT_SERVICE_WORKER_REGISTER_MODULE_ID];

  const cssManifest: Record<string, string[]> = {};
  const cssContentManifest: Record<string, string> = {};
  const jsManifest: Record<string, string[]> = {};
  const clientOutDir = dirname(dirname(manifestPath));
  for (const [key, entry] of Object.entries(manifest)) {
    if (!entry.src) continue;
    const deps = collectTransitiveDeps(manifest, key);
    const manifestKey = stripPrachtClientModuleQuery(entry.src);
    if (deps.css.length > 0) {
      cssManifest[manifestKey] = deps.css.map((f) => assetUrl(f, base));
      if (inlineCss) {
        for (const file of deps.css) {
          const url = assetUrl(file, base);
          cssContentManifest[url] ??= readFileSync(resolve(clientOutDir, file), "utf-8");
        }
      }
    }
    if (deps.js.length > 0) {
      jsManifest[manifestKey] = deps.js.map((f) => assetUrl(f, base));
    }
  }

  // Store each entry's own static import closure under its virtual module id
  // so the runtime can emit modulepreload links for chunks the browser would
  // otherwise only discover after parsing the entry (@pracht/core reads these
  // via CLIENT_ENTRY_MANIFEST_KEY / ISLANDS_ENTRY_MANIFEST_KEY). The entry
  // file itself is excluded — it is already the page's <script src>.
  addEntryDeps(manifest, jsManifest, PRACHT_CLIENT_MODULE_ID, clientEntry, base);
  addEntryDeps(manifest, jsManifest, PRACHT_ISLANDS_CLIENT_MODULE_ID, islandsEntry, base);
  addEntryDeps(
    manifest,
    jsManifest,
    PRACHT_SERVER_ISLANDS_CLIENT_MODULE_ID,
    serverIslandsEntry,
    base,
  );

  return {
    clientEntryUrl: clientEntry ? assetUrl(clientEntry.file, base) : null,
    islandsEntryUrl: islandsEntry ? assetUrl(islandsEntry.file, base) : null,
    serverIslandsEntryUrl: serverIslandsEntry ? assetUrl(serverIslandsEntry.file, base) : null,
    serviceWorkerRegisterEntryUrl: serviceWorkerRegisterEntry
      ? assetUrl(serviceWorkerRegisterEntry.file, base)
      : null,
    cssManifest,
    cssContentManifest,
    jsManifest,
  };
}

function addEntryDeps(
  manifest: Record<string, ViteManifestEntry>,
  jsManifest: Record<string, string[]>,
  entryKey: string,
  entry: ViteManifestEntry | undefined,
  base: string,
): void {
  if (!entry) return;
  const deps = collectTransitiveDeps(manifest, entryKey).js.filter((file) => file !== entry.file);
  if (deps.length > 0) {
    jsManifest[entryKey] = deps.map((file) => assetUrl(file, base));
  }
}

// Walk static imports transitively (not dynamicImports — those belong to
// other shells/routes loaded separately). Returns both CSS and JS deps.
function collectTransitiveDeps(
  manifest: Record<string, ViteManifestEntry>,
  key: string,
): { css: string[]; js: string[] } {
  const css = new Set<string>();
  const js = new Set<string>();
  const visited = new Set<string>();

  function collect(k: string): void {
    if (visited.has(k)) return;
    visited.add(k);
    const entry = manifest[k];
    if (!entry) return;
    for (const c of entry.css ?? []) css.add(c);
    js.add(entry.file);
    for (const imp of entry.imports ?? []) collect(imp);
  }

  collect(key);
  return { css: [...css], js: [...js] };
}

export function isClientModule(id: string): boolean {
  return (
    id === PRACHT_CLIENT_MODULE_ID ||
    id === CLIENT_BROWSER_PATH ||
    id.endsWith(PRACHT_CLIENT_MODULE_ID)
  );
}

export function isServerModule(id: string): boolean {
  return id === PRACHT_SERVER_MODULE_ID || id.endsWith(PRACHT_SERVER_MODULE_ID);
}

export function isDevModule(id: string): boolean {
  return id === PRACHT_DEV_MODULE_ID || id.endsWith(PRACHT_DEV_MODULE_ID);
}

export function isIslandsClientModule(id: string): boolean {
  return (
    id === PRACHT_ISLANDS_CLIENT_MODULE_ID ||
    id === ISLANDS_CLIENT_BROWSER_PATH ||
    id.endsWith(PRACHT_ISLANDS_CLIENT_MODULE_ID)
  );
}

export function isServerIslandsClientModule(id: string): boolean {
  return (
    id === PRACHT_SERVER_ISLANDS_CLIENT_MODULE_ID ||
    id === SERVER_ISLANDS_CLIENT_BROWSER_PATH ||
    id.endsWith(PRACHT_SERVER_ISLANDS_CLIENT_MODULE_ID)
  );
}

export function isCapabilitiesModule(id: string): boolean {
  return id === PRACHT_CAPABILITIES_MODULE_ID || id.endsWith(PRACHT_CAPABILITIES_MODULE_ID);
}

export function isWebmcpModule(id: string): boolean {
  return id === PRACHT_WEBMCP_MODULE_ID || id.endsWith(PRACHT_WEBMCP_MODULE_ID);
}

/** The capability name a per-tool WebMCP module id carries, or `null`. */
export function webmcpToolModuleName(id: string): string | null {
  const index = id.indexOf(PRACHT_WEBMCP_TOOL_MODULE_PREFIX);
  if (index === -1) return null;
  const name = id.slice(index + PRACHT_WEBMCP_TOOL_MODULE_PREFIX.length).split("?")[0]!;
  return name === "" ? null : name;
}

export function isDevPageToolsModule(id: string): boolean {
  return (
    id === PRACHT_DEV_PAGE_TOOLS_MODULE_ID ||
    id === DEV_PAGE_TOOLS_BROWSER_PATH ||
    id.endsWith(PRACHT_DEV_PAGE_TOOLS_MODULE_ID)
  );
}
