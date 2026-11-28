import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

/** What the app's service worker imports from `virtual:pracht/service-worker`. */
export interface ServiceWorkerManifest {
  version: string;
  build: string[];
  files: string[];
  prerendered: string[];
}

/** The worker build `@pracht/vite-plugin` exposes on its plugin metadata. */
export interface ServiceWorkerBuild {
  /** `null` when the build writes a removal worker instead of the app's. */
  file: string | null;
  removal?: true;
  url: string;
  build(
    manifest: ServiceWorkerManifest,
    options: { outDir: string; logLevel?: "info" | "warn" | "error" | "silent" },
  ): Promise<string>;
}

export interface ServiceWorkerManifestInput {
  /** `dist/client`, complete: after prerendering and every generated file. */
  clientDir: string;
  /** Files Vite copied from the public directory, relative to the client output. */
  publicFiles: readonly string[];
  /** Vite's `build.assetsDir`. */
  assetsDir: string;
  /** Vite's `base`. */
  base: string;
  trailingSlash: "ignore" | "never" | "always";
  /** Route paths of the pages rendered at build time. */
  pages: readonly string[];
  /** The build id. */
  version: string;
  /**
   * Files the client and server builds named with a content hash, relative to
   * the client output. A build file that is not among them goes to `files`.
   */
  hashedFiles: readonly string[];
}

/**
 * Public files a browser never asks for, or that a host does not serve: listing
 * one would have every visitor's worker try to download it. Dotfiles are left
 * out except `.well-known`, which exists to be fetched.
 */
const UNSERVED_PUBLIC_FILES = new Set(["_headers", "_redirects", "_routes.json", "_worker.js"]);

function isServedPublicFile(file: string): boolean {
  if (UNSERVED_PUBLIC_FILES.has(file)) return false;
  return file.split("/").every((segment) => !segment.startsWith(".") || segment === ".well-known");
}

/**
 * A file's path as a browser writes it in a request, so the worker can match
 * the two by comparing strings.
 */
function encodeUrlPath(path: string): string {
  const url = new URL("http://pracht.invalid/");
  url.pathname = path.replace(/%/g, "%25");
  return url.pathname;
}

function withBase(base: string, path: string): string {
  const encoded = encodeUrlPath(`/${path}`);
  // A CDN base is an absolute URL; `URL` would only re-serialize the path.
  return `${base.replace(/\/+$/, "")}${encoded}`;
}

/** The base pages are served under: a CDN base moves assets, never documents. */
function pageBase(base: string): string {
  return base.startsWith("/") && !base.startsWith("//") ? base.replace(/\/+$/, "") : "";
}

function pageUrl(base: string, path: string, trailingSlash: "ignore" | "never" | "always"): string {
  const root = pageBase(base);
  const trimmed = path.replace(/\/+$/, "");
  if (trimmed === "") return `${root}/`;
  const lastSegment = trimmed.slice(trimmed.lastIndexOf("/") + 1);
  const slash = trailingSlash === "always" && !lastSegment.includes(".") ? "/" : "";
  return `${root}${trimmed}${slash}`;
}

function listFiles(directory: string, prefix = ""): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory)) {
    const absolute = join(directory, entry);
    const relative = prefix ? `${prefix}/${entry}` : entry;
    if (statSync(absolute).isDirectory()) files.push(...listFiles(absolute, relative));
    else files.push(relative);
  }
  return files;
}

interface ViteManifestEntry {
  file?: unknown;
  css?: unknown;
  assets?: unknown;
}

/** Every file the client build's Vite manifest names, relative to the client output. */
export function readClientManifestFiles(clientDir: string): string[] {
  const manifestPath = resolve(clientDir, ".vite/manifest.json");
  if (!existsSync(manifestPath)) return [];
  const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as Record<
    string,
    ViteManifestEntry
  >;
  const files = new Set<string>();
  for (const entry of Object.values(manifest)) {
    for (const value of [entry.file, entry.css, entry.assets].flat()) {
      if (typeof value === "string") files.add(value);
    }
  }
  return [...files];
}

/**
 * Sort the finished client output into the lists the worker receives.
 *
 * The two file lists are split by one property: whether a URL can ever serve
 * different bytes. `build` is build output named with a content hash, which a
 * worker may take from the HTTP cache. `files` is everything else it should
 * hold — the public directory, and build output named without a hash — which
 * it downloads afresh for every build.
 *
 * Build output is everything in the client Vite manifest and the page CSS
 * manifest, plus everything else in the assets directory. Prerendered
 * documents are listed by URL in `prerendered`, and whatever is left — route
 * state, Markdown, manifests the adapters read — is not something a worker
 * should hold for every visitor.
 */
export function collectServiceWorkerManifest(
  input: ServiceWorkerManifestInput,
  manifestFiles: readonly string[] = readClientManifestFiles(input.clientDir),
): ServiceWorkerManifest {
  const publicFiles = new Set(input.publicFiles);
  const built = new Set(manifestFiles);
  const hashed = new Set(input.hashedFiles);
  // An empty assets directory is the output root, where "everything else in
  // it" would be the whole site; the manifests alone decide then.
  const assetsDir = input.assetsDir.replace(/^\/+|\/+$/g, "");
  const assetsPrefix = assetsDir ? `${assetsDir}/` : null;

  const build: string[] = [];
  const files: string[] = [];
  for (const file of listFiles(input.clientDir).sort()) {
    if (file.endsWith(".map")) continue;
    if (publicFiles.has(file)) {
      if (isServedPublicFile(file)) files.push(withBase(input.base, file));
    } else if (built.has(file) || (assetsPrefix !== null && file.startsWith(assetsPrefix))) {
      (hashed.has(file) ? build : files).push(withBase(input.base, file));
    }
  }

  const prerendered = [
    ...new Set(input.pages.map((path) => pageUrl(input.base, path, input.trailingSlash))),
  ].sort();

  return { version: input.version, build, files: files.sort(), prerendered };
}

/**
 * Scripts and stylesheets the client build wrote without a content hash in
 * their name. Adapters serve `/assets/` as immutable for a year, so a browser
 * that has one of these keeps it across deploys.
 */
export function findUnhashedBuildFiles(
  clientDir: string,
  hashedFiles: readonly string[],
): string[] {
  const hashed = new Set(hashedFiles);
  return readClientManifestFiles(clientDir)
    .filter((file) => /\.(?:m?js|css)$/.test(file) && !hashed.has(file))
    .sort();
}
