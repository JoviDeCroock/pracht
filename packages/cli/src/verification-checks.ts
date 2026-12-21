import { dirname, extname, relative, resolve } from "node:path";
import { existsSync, readFileSync, statSync } from "node:fs";

import { formatBytes } from "./bundle-report.js";
import { installCommand } from "./optional-dependency.js";
import { hasNamedMiddlewareExport, maskCommentsAndStrings } from "@pracht/capabilities/static";
import { parseAst } from "vite";

import type { ManifestModuleFacts } from "./graph-snapshot.js";
import { extractRegistryEntries, extractRelativeModulePaths } from "./manifest.js";
import {
  displayPath,
  listFilesRecursively,
  resolveProjectPath,
  type ProjectConfig,
} from "./project.js";
import {
  createCheck,
  isWithinDirectory,
  isPageSource,
  isRouteSource,
  isModuleSource,
  normalizePath,
  resolveApiRoutePath,
  toModuleSpecifier,
  type Check,
} from "./verification-helpers.js";
import { detectAdapterTarget, type AdapterTarget } from "./commands/preview.js";
import { DEFAULT_DECLARATION_OUT } from "./commands/typegen.js";
import {
  findWranglerConfig,
  readWranglerAssets,
  readWranglerMainEntries,
  readWranglerBundleSettings,
  stripJsonComments,
  type WranglerAssetsSettings,
} from "./wrangler-config.js";
import {
  collectDuplicateRoutePaths,
  describePagesFile,
  PAGES_APP_CONFIG_EXPORTS,
  scanPagesDirectory,
  type PagesFile,
  type PagesRoute,
} from "./verification-pages.js";

const SERVER_ENTRY_PATH = "dist/server/server.js";

export function collectConfigChecks(
  project: ProjectConfig,
  checks: Check[],
  configDisplayPath: string,
): void {
  if (!project.configFile) {
    checks.push(createCheck("error", "Missing vite config."));
  } else {
    checks.push(createCheck("ok", `Found ${configDisplayPath}.`));
  }

  if (!project.hasPrachtPlugin) {
    checks.push(createCheck("error", "vite.config does not appear to register the pracht plugin."));
  } else {
    checks.push(createCheck("ok", "Vite config registers the pracht plugin."));
  }

  // Vite's single-stylesheet mode links its output from the index.html it
  // transforms, and a pracht app has none: documents link what the manifest
  // lists per route, which that mode leaves empty. The build would succeed and
  // every page would ship unstyled.
  if (/cssCodeSplit\s*:\s*false/.test(maskCommentsAndStrings(project.rawConfig))) {
    checks.push(
      createCheck(
        "error",
        "vite.config sets build.cssCodeSplit to false, which leaves every page without a " +
          "stylesheet. Remove it, or use pracht({ inlineCss: true }) to drop the stylesheet " +
          "request instead.",
      ),
    );
  }

  if (!project.additionalExtensionsIsStatic) {
    checks.push(
      createCheck(
        "warning",
        "additionalExtensions could not be resolved statically. The live Vite configuration " +
          "still controls builds, but static route verification cannot classify custom-format " +
          "files reliably. Use an inline string array or a const string array when possible.",
      ),
    );
  }
}

export function collectManifestVerification(
  project: ProjectConfig,
  checks: Check[],
  {
    changedFiles,
    scope,
    manifest,
  }: {
    changedFiles: string[];
    scope: string;
    /**
     * Module facts from the resolved app graph or, when it cannot be resolved,
     * from the pracht plugin's static read of the manifest. Both see routes
     * spread in from other modules and never mistake an import specifier for
     * a route module. Without either (the Vite config itself does not load),
     * only the manifest's literal relative paths are checked.
     */
    manifest?: ManifestModuleFacts;
  },
): void {
  const manifestPath = resolveProjectPath(project.root, project.appFile);
  if (!existsSync(manifestPath)) {
    checks.push(createCheck("error", `App manifest is missing at ${project.appFile}.`));
    return;
  }

  const source = readFileSync(manifestPath, "utf-8");
  const relativeModules = manifest?.modules ?? [...extractRelativeModulePaths(source)];
  const routeCount = manifest?.routeCount ?? null;
  // App-absolute refs ("/src/routes/home.tsx") resolve against the project
  // root; every other ref, bare ("routes/home.tsx") included, against the
  // manifest, as the generated registry does.
  const resolveManifestModule = (modulePath: string): string =>
    modulePath.startsWith("/")
      ? resolveProjectPath(project.root, modulePath)
      : resolve(dirname(manifestPath), modulePath);

  // A manifest module that does not parse yields no refs, so "every module
  // path resolves" would be vacuously true.
  if (manifest?.readError !== undefined) {
    checks.push(createCheck("error", `Could not read the app manifest: ${manifest.readError}`));
    return;
  }
  // An import the manifest's modules make of a local file that is gone. The
  // graph would fail on it, so it is only seen here when that fallback runs.
  if (manifest?.missingImports?.length) {
    checks.push(
      createCheck(
        "error",
        `Manifest imports missing files: ${manifest.missingImports.map((item) => JSON.stringify(item)).join(", ")}.`,
      ),
    );
  }

  if (scope === "full") {
    checks.push(createCheck("ok", `Found app manifest at ${project.appFile}.`));

    if (routeCount === 0) {
      checks.push(createCheck("warning", "No routes were found in the app manifest."));
    } else if (routeCount !== null) {
      checks.push(
        createCheck(
          "ok",
          `App manifest defines ${routeCount} route${routeCount === 1 ? "" : "s"}.`,
        ),
      );
    }

    const shellEntries = manifest?.shells ?? extractRegistryEntries(source, "shells");
    const middlewareEntries = manifest?.middleware ?? extractRegistryEntries(source, "middleware");

    if (shellEntries.length > 0) {
      checks.push(
        createCheck(
          "ok",
          `Registered ${shellEntries.length} shell${shellEntries.length === 1 ? "" : "s"}.`,
        ),
      );
    }

    if (middlewareEntries.length > 0) {
      checks.push(
        createCheck(
          "ok",
          `Registered ${middlewareEntries.length} middleware module${middlewareEntries.length === 1 ? "" : "s"}.`,
        ),
      );
      collectMiddlewareExportChecks(checks, manifestPath, middlewareEntries);
      collectMiddlewareClientBoundaryChecks(
        project,
        checks,
        manifestPath,
        manifest?.ejectedLayout === true,
        middlewareEntries,
      );
    }

    const missingModules = relativeModules
      .map((modulePath) => ({
        display: modulePath,
        exists: existsSync(resolveManifestModule(modulePath)),
      }))
      .filter((entry) => !entry.exists)
      .map((entry) => entry.display);

    if (missingModules.length > 0) {
      checks.push(
        createCheck(
          "error",
          `Manifest references missing files: ${missingModules.map((item) => JSON.stringify(item)).join(", ")}.`,
        ),
      );
    } else {
      checks.push(
        createCheck(
          "ok",
          `All ${relativeModules.length} manifest module path${relativeModules.length === 1 ? "" : "s"} resolve.`,
        ),
      );
    }
  } else {
    collectChangedManifestModuleChecks(
      project,
      checks,
      manifestPath,
      relativeModules,
      changedFiles,
    );
  }

  // `.md` / `.mdx` are valid manifest route modules and break exactly the same
  // way a pages-router Markdown page does.
  collectMarkdownTransformCheck(project, checks, relativeModules.map(resolveManifestModule));
}

type MiddlewareParserLanguage = "js" | "jsx" | "ts" | "tsx";

/** Whether `source` explicitly exports, or may re-export, `middleware`. */
export function exportsMiddleware(source: string, file = "middleware.ts"): boolean {
  try {
    return hasNamedMiddlewareExport(parseAst(source, { lang: middlewareParserLanguage(file) }));
  } catch {
    return false;
  }
}

function middlewareParserLanguage(file: string): MiddlewareParserLanguage {
  switch (extname(file).toLowerCase()) {
    case ".js":
      return "js";
    case ".jsx":
      return "jsx";
    case ".tsx":
      return "tsx";
    default:
      return "ts";
  }
}

/**
 * Check the statically decidable part of the contract: the module must name a
 * `middleware` export. The runtime remains authoritative for callability.
 */
function collectMiddlewareExportChecks(
  checks: Check[],
  manifestPath: string,
  entries: { name: string; path: string }[],
): void {
  const manifestDir = dirname(manifestPath);
  const missing: string[] = [];

  for (const entry of entries) {
    const file = resolve(manifestDir, entry.path);
    if (!existsSync(file)) continue; // already reported by the module-path check
    if (!exportsMiddleware(readFileSync(file, "utf-8"), file)) {
      missing.push(`${entry.name} (${entry.path})`);
    }
  }

  if (missing.length === 0) {
    checks.push(
      createCheck("ok", `All ${entries.length} middleware module(s) export \`middleware\`.`),
    );
    return;
  }

  checks.push(
    createCheck(
      "error",
      `Middleware module(s) without a \`middleware\` export: ${missing.join(", ")}. ` +
        "Middleware must declare a named value export such as " +
        "`export const middleware: MiddlewareFn = (args, next) => …` (a default export is not " +
        "used). The runtime validates that the exported value is callable.",
    ),
  );
}

/**
 * Middleware is server-only, but the client route and shell registries glob
 * whole directories. A middleware module inside one of those directories is
 * emitted into the browser bundle unless the build excludes it, and the only
 * exclusion outside pages mode is the underscore reservation an ejected pages
 * manifest opts into with `__PRACHT_EJECTED_PAGES_LAYOUT__`. Dropping that
 * marker (or co-locating middleware with routes in the first place) publishes
 * the middleware source to every visitor. That is source disclosure of the
 * app's auth boundary, so it fails rather than warns: a warning is something a
 * CI run scrolls past.
 *
 * `ejectedLayout` is the build's own reading of that marker (the plugin's
 * manifest facts); when it is unknown the exclusion is not assumed.
 */
function collectMiddlewareClientBoundaryChecks(
  project: ProjectConfig,
  checks: Check[],
  manifestPath: string,
  ejectedLayout: boolean,
  entries: { name: string; path: string }[],
): void {
  const manifestDir = dirname(manifestPath);
  const registries = [
    { dir: resolveProjectPath(project.root, project.routesDir), label: "routesDir" },
    { dir: resolveProjectPath(project.root, project.shellsDir), label: "shellsDir" },
  ];
  const exposed: string[] = [];

  for (const entry of entries) {
    const file = resolve(manifestDir, entry.path);
    if (!existsSync(file)) continue; // already reported by the module-path check

    const registry = registries.find((candidate) => isWithinDirectory(file, candidate.dir));
    if (!registry) continue;

    // The ejected pages layout reserves underscore-prefixed files and trees,
    // so the build already keeps those out of the client registries.
    const underscoreReserved = relative(registry.dir, file)
      .split(/[/\\]/)
      .some((segment) => segment.startsWith("_"));
    if (ejectedLayout && underscoreReserved) continue;

    exposed.push(`${entry.name} (${displayPath(project.root, file)}, inside ${registry.label})`);
  }

  if (exposed.length === 0) return;

  checks.push(
    createCheck(
      "error",
      `Middleware module(s) inside a client registry directory: ${exposed.join(", ")}. ` +
        "The client route and shell registries glob these directories, so the middleware " +
        "source is published in the browser bundle — auth logic, secret comparisons, and the " +
        "shape of every gate along with it. Move the module out of the route and shell " +
        "directories, or — for an ejected pages layout — restore the " +
        "`export const __PRACHT_EJECTED_PAGES_LAYOUT__ = true` marker in the manifest, which " +
        "reserves underscore-prefixed files and trees as server-only.",
    ),
  );
}

function collectChangedManifestModuleChecks(
  project: ProjectConfig,
  checks: Check[],
  manifestPath: string,
  relativeModules: string[],
  changedFiles: string[],
): void {
  const manifestDir = dirname(manifestPath);
  const referencedModules = new Set(relativeModules.map(normalizePath));
  const moduleDirectories = [
    {
      additionalExtensions: true,
      dir: resolveProjectPath(project.root, project.routesDir),
      label: "route module",
    },
    {
      additionalExtensions: true,
      dir: resolveProjectPath(project.root, project.shellsDir),
      label: "shell module",
    },
    {
      additionalExtensions: false,
      dir: resolveProjectPath(project.root, project.middlewareDir),
      label: "middleware module",
    },
    {
      additionalExtensions: false,
      dir: resolveProjectPath(project.root, project.serverDir),
      label: "server module",
    },
  ];

  for (const file of changedFiles) {
    const directory = moduleDirectories.find((entry) => isWithinDirectory(file, entry.dir));
    if (!directory) continue;
    if (
      !(directory.additionalExtensions
        ? isRouteSource(file, project.additionalExtensions)
        : isModuleSource(file))
    )
      continue;

    const display = displayPath(project.root, file);
    const modulePath = normalizePath(toModuleSpecifier(manifestDir, file));
    const exists = existsSync(file);

    if (referencedModules.has(modulePath)) {
      if (exists) {
        checks.push(
          createCheck(
            "ok",
            `Changed ${directory.label} ${JSON.stringify(display)} is referenced by the app manifest.`,
          ),
        );
      } else {
        checks.push(
          createCheck(
            "error",
            `Changed ${directory.label} ${JSON.stringify(display)} was removed but is still referenced by the app manifest.`,
          ),
        );
      }
      continue;
    }

    if (exists) {
      checks.push(
        createCheck(
          "warning",
          `Changed ${directory.label} ${JSON.stringify(display)} is not referenced by the app manifest.`,
        ),
      );
    }
  }
}

export function collectPagesVerification(
  project: ProjectConfig,
  checks: Check[],
  {
    changedFiles,
    scope,
    adapter,
  }: { changedFiles: string[]; scope: string; adapter?: AdapterTarget },
): void {
  const pagesDir = resolveProjectPath(project.root, project.pagesDir);
  if (!existsSync(pagesDir)) {
    checks.push(createCheck("error", `Pages directory is missing at ${project.pagesDir}.`));
    return;
  }

  const pages = scanPagesDirectory(pagesDir, project.additionalExtensions);
  const routes = pages.filter((page) => page.kind === "route");
  const notFoundPages = pages.filter((page) => page.kind === "not-found");
  const appShells = pages.filter((page) => page.kind === "shell");
  const duplicates = collectDuplicateRoutePaths(routes as PagesRoute[]).map((entry) => ({
    ...entry,
    files: entry.files.map((file) => displayPath(project.root, file)),
  }));

  if (!project.pagesDefaultRenderIsStatic) {
    checks.push(
      createCheck(
        "warning",
        "pagesDefaultRender could not be resolved statically. The build evaluates the live " +
          "configuration and will still reject ISG pages without a revalidation policy.",
      ),
    );
  } else if (!new Set(["spa", "ssr", "ssg", "isg"]).has(project.pagesDefaultRender)) {
    checks.push(
      createCheck("error", 'pagesDefaultRender must resolve to "spa", "ssr", "ssg", or "isg".'),
    );
  }

  for (const shell of appShells) {
    if (shell.hasStreamingExport)
      checks.push(
        createCheck(
          "error",
          `STREAMING belongs on a pages route, not ${displayPath(project.root, shell.file)}.`,
        ),
      );
    if (shell.hasRevalidateExport) {
      checks.push(
        createCheck(
          "error",
          `Pages app shell ${JSON.stringify(displayPath(project.root, shell.file))} exports ` +
            "REVALIDATE, but app shells are not ISG routes. Declare the policy on each ISG " +
            "page instead.",
        ),
      );
    }
  }

  for (const page of notFoundPages) {
    if (page.hasStreamingExport)
      checks.push(
        createCheck(
          "error",
          `STREAMING belongs on a pages route, not ${displayPath(project.root, page.file)}.`,
        ),
      );
    if (page.hasRevalidateExport) {
      checks.push(
        createCheck(
          "error",
          `Pages not-found module ${JSON.stringify(displayPath(project.root, page.file))} exports ` +
            "REVALIDATE, but not-found responses are never ISG routes.",
        ),
      );
    }
  }

  for (const route of routes as PagesRoute[]) {
    const display = displayPath(project.root, route.file);
    const render =
      route.renderMode ??
      (project.pagesDefaultRenderIsStatic ? project.pagesDefaultRender : undefined);
    if (
      route.streaming === "invalid" ||
      (route.streaming === true &&
        ((render !== undefined && render !== "ssr") || (route.hydrationMode ?? "full") !== "full"))
    ) {
      checks.push(
        createCheck(
          "error",
          `Pages route ${JSON.stringify(display)} requires a boolean literal STREAMING export, SSR, and full hydration to stream.`,
        ),
      );
    }
    if (route.revalidate.kind === "invalid") {
      checks.push(
        createCheck(
          "error",
          `Pages route ${JSON.stringify(display)} must export REVALIDATE as a positive integer ` +
            "literal number of seconds (for example, `export const REVALIDATE = 60`).",
        ),
      );
      continue;
    }
    if (render === "isg" && route.revalidate.kind === "missing") {
      checks.push(
        createCheck(
          "error",
          `Pages route ${JSON.stringify(display)} uses render mode "isg" but does not export a ` +
            "revalidation policy. Add `export const REVALIDATE = 60` with a positive integer " +
            "number of seconds, or use another render mode.",
        ),
      );
      continue;
    }
    if (render === undefined && route.revalidate.kind === "time") {
      checks.push(
        createCheck(
          "error",
          `Pages route ${JSON.stringify(display)} exports REVALIDATE, but its effective render ` +
            'mode cannot be resolved statically. Export `RENDER_MODE = "isg"` on the page ' +
            "or use a statically resolvable pagesDefaultRender value.",
        ),
      );
      continue;
    }
    if (render !== "isg" && route.revalidate.kind === "time") {
      checks.push(
        createCheck(
          "error",
          `Pages route ${JSON.stringify(display)} exports REVALIDATE but its effective render ` +
            `mode is ${JSON.stringify(render)}. REVALIDATE is only valid with ` +
            '`RENDER_MODE = "isg"` (or `pagesDefaultRender: "isg"`).',
        ),
      );
    }
  }

  collectPagesShellChecks(project, checks, appShells);
  collectPagesAppConfigChecks(project, checks, pages, scope);

  const validMiddlewareFiles = collectPagesMiddlewareChecks(project, checks, pages, scope, adapter);

  if (scope === "full") {
    checks.push(createCheck("ok", `Found pages directory at ${project.pagesDir}.`));

    if (routes.length === 0) {
      checks.push(createCheck("warning", "Pages router app does not contain any route files yet."));
    } else {
      checks.push(
        createCheck("ok", `Found ${routes.length} page route${routes.length === 1 ? "" : "s"}.`),
      );
    }

    if (appShells.length === 0) {
      checks.push(createCheck("warning", "No `_app` shell was found in the pages directory."));
    } else {
      const nested = appShells.filter((shell) => shell.directory !== "").length;
      checks.push(
        createCheck(
          "ok",
          nested === 0
            ? "Found a pages-router `_app` shell."
            : `Found ${appShells.length} pages-router \`_app\` shell${appShells.length === 1 ? "" : "s"} ` +
                `(${nested} directory-scoped).`,
        ),
      );
    }

    if (notFoundPages.length === 1) {
      checks.push(createCheck("ok", "Found a pages-router not-found page."));
    }
  } else {
    collectChangedPagesChecks(project, checks, pagesDir, changedFiles, validMiddlewareFiles);
  }

  // Both scopes: adding a Markdown page and running `verify --changed` is the
  // most likely way to meet this, and a `404.md` breaks the build exactly like
  // a routed one.
  collectMarkdownTransformCheck(
    project,
    checks,
    pages
      .filter((page) => page.kind === "route" || page.kind === "not-found")
      .map((page) => page.file),
  );

  if (notFoundPages.length > 1) {
    checks.push(
      createCheck(
        "error",
        `Pages router resolves multiple not-found pages: ${notFoundPages
          .map((page) => JSON.stringify(displayPath(project.root, page.file)))
          .join(", ")}. Only one file may resolve to "/404".`,
      ),
    );
  }

  if (duplicates.length > 0) {
    checks.push(
      createCheck(
        "error",
        `Pages router resolves duplicate paths: ${duplicates
          .map(
            (entry) =>
              `${JSON.stringify(entry.path)} from ${entry.files.map((file) => JSON.stringify(file)).join(", ")}`,
          )
          .join("; ")}.`,
      ),
    );
  } else if (scope === "full" && routes.length > 0) {
    checks.push(
      createCheck(
        "ok",
        `Pages router resolved ${routes.length} route${routes.length === 1 ? "" : "s"} without path collisions.`,
      ),
    );
  }
}

/**
 * Directory-scoped `_app` shells: one per directory, each rendering its
 * children.
 *
 * Two `_app` files in the same directory compete for one registration, so
 * whichever loses silently drops its `head()` and `headers()` from every route
 * below — the same fail-open shape the middleware checks reject. A shell that
 * never mentions `children` blanks its whole subtree, which is much harder to
 * notice now that a nested `_app` can own only part of the app.
 */
function collectPagesShellChecks(
  project: ProjectConfig,
  checks: Check[],
  shells: { directory: string; file: string; shellName: string }[],
): void {
  const byDirectory = new Map<string, typeof shells>();
  for (const shell of shells) {
    byDirectory.set(shell.directory, [...(byDirectory.get(shell.directory) ?? []), shell]);
  }

  for (const [directory, candidates] of byDirectory) {
    if (candidates.length < 2) continue;
    checks.push(
      createCheck(
        "error",
        `Multiple \`_app\` shells in ${JSON.stringify(directory || ".")} compete for the same ` +
          `registration (${JSON.stringify(candidates[0].shellName)}): ${candidates
            .map((shell) => JSON.stringify(displayPath(project.root, shell.file)))
            .join(", ")}. Keep exactly one \`_app\` file per directory.`,
      ),
    );
  }

  for (const shell of shells) {
    let source: string;
    try {
      source = readFileSync(shell.file, "utf-8");
    } catch {
      continue; // Unreadable files are reported by the module-path checks.
    }
    // Deliberately a word-level signal, not a render-graph analysis: a shell
    // that re-exports `Shell` from elsewhere still names `children` nowhere,
    // which is why this warns instead of failing the build.
    if (/\bchildren\b/.test(maskCommentsAndStrings(source))) continue;
    checks.push(
      createCheck(
        "warning",
        `Pages shell ${JSON.stringify(displayPath(project.root, shell.file))} never mentions ` +
          "`children`. A shell that does not render its children renders a blank page for " +
          `every route under ${JSON.stringify(shell.directory === "" ? "the pages directory" : `${shell.directory}/`)}.`,
      ),
    );
  }
}

/**
 * `_app.config.ts` mirrors the build's rules: at most one root-level
 * `_app.config.{ts,tsx,js,jsx}` exporting at least one of `agents`,
 * `constraints`, and `notFound`.
 *
 * Every rejected shape is one that leaves an app looking configured while
 * nothing is registered — the same fail-open class the middleware checks
 * cover, and more consequential here because `agents` is what decides who may
 * reach the app's capabilities.
 */
function collectPagesAppConfigChecks(
  project: ProjectConfig,
  checks: Check[],
  pages: PagesFile[],
  scope: string,
): void {
  const configs = pages.filter((page) => page.kind === "app-config");
  if (configs.length === 0) return;

  const show = (file: string): string => JSON.stringify(displayPath(project.root, file));
  const supportedKeys = PAGES_APP_CONFIG_EXPORTS.map((key) => `\`${key}\``).join(", ");

  for (const config of configs.filter((entry) => entry.nested)) {
    checks.push(
      createCheck(
        "error",
        `Nested \`_app.config\` ${show(config.file)} is not read. ${supportedKeys} are app-wide, ` +
          "so only a root-level `_app.config.ts` in the pages directory is applied.",
      ),
    );
  }

  for (const config of configs.filter((entry) => !entry.nested && !entry.supportedExtension)) {
    checks.push(
      createCheck(
        "error",
        `Pages app config ${show(config.file)} cannot use the \`${extname(config.file)}\` ` +
          "extension. Rename the file to `_app.config.ts`.",
      ),
    );
  }

  const rootConfigs = configs.filter((entry) => !entry.nested && entry.supportedExtension);
  if (rootConfigs.length > 1) {
    checks.push(
      createCheck(
        "error",
        `Multiple pages app config files resolve to the same registration: ` +
          `${rootConfigs.map((config) => show(config.file)).join(", ")}. Keep exactly one ` +
          "root-level `_app.config` file.",
      ),
    );
    return;
  }

  const config = rootConfigs[0];
  if (!config) return;

  if (config.opaque) {
    checks.push(
      createCheck(
        "error",
        `Pages app config ${show(config.file)} re-exports \`export * from …\`, whose names cannot ` +
          "be read without loading the module. Re-export the keys explicitly, for example " +
          '`export { agents } from "./_config/agents.ts"`.',
      ),
    );
    return;
  }

  if (config.exports.length === 0) {
    checks.push(
      createCheck(
        "error",
        `Pages app config ${show(config.file)} exports none of ${supportedKeys}. It must declare ` +
          "named value exports such as `export const agents: PrachtAgentsConfig = { … }` " +
          "(a default export is not used), or be deleted.",
      ),
    );
    return;
  }

  if (scope === "full") {
    checks.push(
      createCheck(
        "ok",
        `Found pages app config \`_app.config\` (${config.exports.map((key) => `\`${key}\``).join(", ")}).`,
      ),
    );
  }
}

/**
 * Pages middleware mirrors the build's rules: exactly one root-level
 * `_middleware.{ts,tsx,js,jsx}` that exports `middleware`. A nested file and a
 * missing export are both fail-open shapes — the file looks like an auth gate
 * while the build ignores it or the runtime refuses to serve — so they are
 * errors in both scopes, exactly like the REVALIDATE checks above.
 */
function collectPagesMiddlewareChecks(
  project: ProjectConfig,
  checks: Check[],
  pages: PagesFile[],
  scope: string,
  adapter?: AdapterTarget,
): Set<string> {
  const validMiddlewareFiles = new Set<string>();
  const middlewareFiles = pages.filter((page) => page.kind === "middleware");
  const directoryShaped = middlewareFiles.filter((page) => page.shape === "directory");
  const unsupportedExtension = middlewareFiles.filter(
    (page) => page.shape === "unsupported-extension",
  );
  const nested = middlewareFiles.filter((page) => page.shape === "file" && page.nested);
  const rootFiles = middlewareFiles.filter((page) => page.shape === "file" && !page.nested);

  for (const page of directoryShaped) {
    checks.push(
      createCheck(
        "error",
        `A \`_middleware\` directory is not supported (${JSON.stringify(displayPath(project.root, page.file))}). ` +
          "Pages middleware is a single root-level `_middleware.ts` file in the pages directory " +
          "(it runs on every page route). Move the logic there, or eject to an explicit " +
          "manifest for per-group middleware.",
      ),
    );
  }

  for (const page of unsupportedExtension) {
    const extension = extname(page.file);
    checks.push(
      createCheck(
        "error",
        `Pages middleware ${JSON.stringify(displayPath(project.root, page.file))} cannot use the ` +
          `\`${extension}\` extension. The middleware registry loads ` +
          "`.ts`, `.tsx`, `.js`, and `.jsx` modules only — rename the file to `_middleware.ts`.",
      ),
    );
  }

  for (const page of nested) {
    checks.push(
      createCheck(
        "error",
        `Nested pages middleware ${JSON.stringify(displayPath(project.root, page.file))} is not ` +
          "supported. Only a root-level `_middleware.ts` in the pages directory is applied (it " +
          "runs on every page route). Move the logic there, or eject to an explicit manifest " +
          "for per-group middleware.",
      ),
    );
  }

  if (rootFiles.length > 1) {
    checks.push(
      createCheck(
        "error",
        `Multiple pages middleware files resolve to the same registration: ${rootFiles
          .map((page) => JSON.stringify(displayPath(project.root, page.file)))
          .join(", ")}. Keep exactly one root-level \`_middleware\` file.`,
      ),
    );
    return validMiddlewareFiles;
  }

  if (directoryShaped.length > 0 || unsupportedExtension.length > 0 || nested.length > 0) {
    return validMiddlewareFiles;
  }

  const middleware = rootFiles[0];
  if (!middleware) return validMiddlewareFiles;

  if (!exportsMiddleware(readFileSync(middleware.file, "utf-8"), middleware.file)) {
    checks.push(
      createCheck(
        "error",
        `Pages middleware ${JSON.stringify(displayPath(project.root, middleware.file))} does not ` +
          "export `middleware`. It must `export const middleware: MiddlewareFn = (args, next) " +
          "=> …` (a default export is not used); page routes fail at request time.",
      ),
    );
    return validMiddlewareFiles;
  }

  validMiddlewareFiles.add(middleware.file);

  // On a pure static export the route-level static check already reports that
  // request middleware cannot be enforced. Reporting "it runs on every page
  // route" alongside that error would contradict it.
  if (scope === "full" && (adapter ?? detectAdapterTarget(project)) !== "static") {
    checks.push(
      createCheck(
        "ok",
        "Found pages middleware `_middleware`; it runs on every page route (API routes are " +
          "not wrapped).",
      ),
    );
  }

  return validMiddlewareFiles;
}

const MARKDOWN_PAGE_RE = /\.(?:mdx?|markdown)$/;
// Plugin specifiers that transform Markdown/MDX into a renderable module,
// matched against the raw vite config text. Necessarily a heuristic: a custom
// or re-exported plugin is invisible here, which is why this warns and says so
// rather than asserting the app is broken.
const MARKDOWN_PLUGIN_HINTS = ["@mdx-js/rollup", "vite-plugin-mdx", "vite-plugin-markdown"];
// `prachtContent()` transforms only the sources its collections actually
// register, which this text scan cannot determine, so its presence softens the
// warning rather than silencing it. `pracht build` does resolve the registry
// and reports the routes no collection owns.
const CONTENT_REGISTRY_HINT = "@pracht/content/vite";

/**
 * A `.md`, `.markdown`, or `.mdx` route is registered like any other, but nothing renders it
 * unless a transform plugin is configured: Vite hands the raw Markdown to the
 * JS parser, so the route 500s at request time with `Invalid Character` and
 * `pracht build` fails with a raw parser stack. Both `doctor` and `verify`
 * would otherwise report the app healthy.
 */
function collectMarkdownTransformCheck(
  project: ProjectConfig,
  checks: Check[],
  files: string[],
): void {
  const markdownFiles = files.filter((file) => MARKDOWN_PAGE_RE.test(file));
  if (markdownFiles.length === 0) return;

  const config = project.rawConfig;
  if (MARKDOWN_PLUGIN_HINTS.some((hint) => config.includes(hint))) return;

  const shown = markdownFiles
    .slice(0, 3)
    .map((file) => JSON.stringify(displayPath(project.root, file)))
    .join(", ");

  const summary =
    `${markdownFiles.length} Markdown route${markdownFiles.length === 1 ? "" : "s"} ` +
    `(${shown}${markdownFiles.length > 3 ? ", ..." : ""})`;

  checks.push(
    createCheck(
      "warning",
      config.includes(CONTENT_REGISTRY_HINT)
        ? `${summary} with \`prachtContent()\` configured. Static verification cannot tell ` +
            "whether its collections register these sources, and Pracht does not otherwise " +
            "transform Markdown: any route no collection owns reaches Vite's JS parser and " +
            "fails at request and build time. `pracht build` resolves the registry and reports them."
        : `${summary} but no known Markdown transform plugin in the vite config. Pracht does ` +
            "not transform Markdown: without a plugin such as `@mdx-js/rollup` registered " +
            "alongside `pracht()`, Vite hands the raw source to the JS parser and these routes " +
            "fail at request and build time. Ignore this if you register a custom or " +
            "re-exported Markdown plugin.",
    ),
  );
}

function collectChangedPagesChecks(
  project: ProjectConfig,
  checks: Check[],
  pagesDir: string,
  changedFiles: string[],
  validMiddlewareFiles: ReadonlySet<string>,
): void {
  for (const file of changedFiles) {
    if (!isWithinDirectory(file, pagesDir)) continue;
    if (!isPageSource(file, project.additionalExtensions)) continue;

    const display = displayPath(project.root, file);
    if (!existsSync(file)) {
      checks.push(
        createCheck(
          "ok",
          `Removed page file ${JSON.stringify(display)} is no longer auto-discovered.`,
        ),
      );
      continue;
    }

    const page = describePagesFile(pagesDir, file, project.additionalExtensions);
    if (page.kind === "shell") {
      checks.push(
        createCheck(
          "ok",
          page.directory === ""
            ? `Changed pages shell ${JSON.stringify(display)} will wrap auto-discovered routes.`
            : `Changed pages shell ${JSON.stringify(display)} (registered as ` +
                `${JSON.stringify(page.shellName)}) will wrap routes under ` +
                `${JSON.stringify(`${page.directory}/`)}.`,
        ),
      );
      continue;
    }

    if (page.kind === "middleware") {
      // Broken shapes (nested files, `_middleware/` directories, `.tsrx`) are
      // reported as errors by the middleware checks that run in every scope;
      // only the working shape gets an ok here.
      if (page.shape === "file" && !page.nested && validMiddlewareFiles.has(page.file)) {
        checks.push(
          createCheck(
            "ok",
            `Changed pages middleware ${JSON.stringify(display)} runs on every page route.`,
          ),
        );
      }
      continue;
    }

    if (page.kind === "app-config") {
      // Broken shapes are reported as errors by the app-config checks that run
      // in every scope; only the working shape gets an ok here.
      if (!page.nested && page.supportedExtension && !page.opaque && page.exports.length > 0) {
        checks.push(
          createCheck(
            "ok",
            `Changed pages app config ${JSON.stringify(display)} sets ` +
              `${page.exports.map((key) => `\`${key}\``).join(", ")} on the generated manifest.`,
          ),
        );
      }
      continue;
    }

    if (page.kind === "ignored") {
      checks.push(
        createCheck(
          "warning",
          `Changed pages file ${JSON.stringify(display)} is ignored by the pages router.`,
        ),
      );
      continue;
    }

    if (page.kind === "not-found") {
      checks.push(
        createCheck(
          "ok",
          `Changed pages not-found file ${JSON.stringify(display)} is wired automatically.`,
        ),
      );
      continue;
    }

    checks.push(
      createCheck(
        "ok",
        `Changed page route ${JSON.stringify(display)} resolves to ${JSON.stringify(page.routePath)}.`,
      ),
    );
  }
}

export function collectApiVerification(
  project: ProjectConfig,
  checks: Check[],
  { changedFiles, scope }: { changedFiles: string[]; scope: string },
): void {
  const apiDir = resolveProjectPath(project.root, project.apiDir);
  const changedApiFiles = changedFiles.filter((file) => isWithinDirectory(file, apiDir));
  if (scope === "changed" && changedApiFiles.length === 0) {
    return;
  }

  if (!existsSync(apiDir)) {
    if (scope === "full") {
      checks.push(
        createCheck(
          "ok",
          `No API directory was found at ${project.apiDir}; skipping API discovery.`,
        ),
      );
    }
    return;
  }

  const apiFiles = listFilesRecursively(apiDir).filter((file) => isModuleSource(file));
  const routeMap = new Map<string, string[]>();

  for (const file of apiFiles) {
    const routePath = resolveApiRoutePath(apiDir, file);
    const display = displayPath(project.root, file);
    const entries = routeMap.get(routePath) ?? [];
    entries.push(display);
    routeMap.set(routePath, entries);
  }

  const duplicates = [...routeMap.entries()]
    .filter(([, files]) => files.length > 1)
    .map(([path, files]) => ({ files, path }));

  if (duplicates.length > 0) {
    checks.push(
      createCheck(
        "error",
        `API route discovery resolves duplicate paths: ${duplicates
          .map(
            (entry) =>
              `${JSON.stringify(entry.path)} from ${entry.files.map((file) => JSON.stringify(file)).join(", ")}`,
          )
          .join("; ")}.`,
      ),
    );
  } else if (scope === "full") {
    checks.push(
      createCheck(
        "ok",
        `API route discovery resolved ${apiFiles.length} route${apiFiles.length === 1 ? "" : "s"}.`,
      ),
    );
  }

  for (const file of changedApiFiles) {
    if (!isModuleSource(file)) continue;

    const display = displayPath(project.root, file);
    if (!existsSync(file)) {
      checks.push(
        createCheck(
          "ok",
          `Removed API route ${JSON.stringify(display)} is no longer auto-discovered.`,
        ),
      );
      continue;
    }

    checks.push(
      createCheck(
        "ok",
        `Changed API route ${JSON.stringify(display)} resolves to ${JSON.stringify(resolveApiRoutePath(apiDir, file))}.`,
      ),
    );
  }
}

interface BudgetReportFile {
  results?: {
    path: string;
    gzipBytes: number;
    limitBytes: number;
    ok: boolean;
  }[];
}

/**
 * `moduleResolution` values that predate package `exports`.
 *
 * Every pracht package publishes its types through `exports` alone, so under
 * TypeScript's classic node10 algorithm each import of `@pracht/core` fails
 * with TS2307 — "there are types at .../index.d.mts, but this result could not
 * be resolved under your current moduleResolution setting". Nothing else
 * notices: Vite reads `exports` and the app builds and runs, so the errors sit
 * there until someone runs `tsc` on purpose. `"Node"` is still what a lot of
 * older tsconfigs say, including anything carried forward from CRA-era or
 * Vite 2/3 tooling — exactly the projects migrating onto pracht.
 */
const LEGACY_MODULE_RESOLUTIONS = new Set(["node", "node10", "classic"]);

const TSCONFIG_FILES = ["tsconfig.json", "tsconfig.client.json"];

export function collectTypeScriptConfigChecks(project: ProjectConfig, checks: Check[]): void {
  for (const name of TSCONFIG_FILES) {
    const configPath = resolve(project.root, name);
    if (!existsSync(configPath)) continue;

    let config: { compilerOptions?: { moduleResolution?: unknown }; include?: unknown };
    try {
      config = JSON.parse(
        stripJsonComments(readFileSync(configPath, "utf-8")).replace(/,(\s*[}\]])/g, "$1"),
      );
    } catch {
      checks.push(createCheck("warning", `${name} exists but could not be parsed.`));
      continue;
    }

    if (name === "tsconfig.client.json") {
      collectClientDeclarationCheck(project, config.include, checks);
    }

    const moduleResolution = config.compilerOptions?.moduleResolution;
    // An absent value inherits from `extends` or from `module`, neither of
    // which this can read. Report only what the file actually says.
    if (typeof moduleResolution !== "string") continue;

    if (LEGACY_MODULE_RESOLUTIONS.has(moduleResolution.toLowerCase())) {
      checks.push(
        createCheck(
          "warning",
          `${name} sets "moduleResolution": ${JSON.stringify(moduleResolution)}, which does not read ` +
            "package `exports`. Pracht's packages are ESM-only and publish their types through " +
            '`exports`, so `tsc` cannot find them. Use "bundler" (or "node16"/"nodenext").',
        ),
      );
    }
  }
}

/**
 * Apps scaffolded before `tsconfig.client.json` included `src/**\/*.d.ts` keep
 * `pracht typegen`'s declarations out of the client program: typed
 * `useRouteData()` collapses to `unknown` and `<Link route>` takes any string,
 * with nothing failing. Only an `include` the file itself lists is checked;
 * an inherited one cannot be read here.
 */
function collectClientDeclarationCheck(
  project: ProjectConfig,
  include: unknown,
  checks: Check[],
): void {
  const declaration = DEFAULT_DECLARATION_OUT;
  if (!Array.isArray(include) || !existsSync(resolve(project.root, declaration))) return;
  const patterns = include.filter((entry): entry is string => typeof entry === "string");
  if (patterns.some((pattern) => tsconfigIncludeMatches(pattern, declaration))) return;
  checks.push(
    createCheck(
      "warning",
      `tsconfig.client.json does not include ${declaration}, so the client typecheck sees untyped ` +
        'route data and accepts any route id. Add "src/**/*.d.ts" to its "include".',
    ),
  );
}

/** Whether a tsconfig `include` pattern matches a project-relative file path. */
export function tsconfigIncludeMatches(pattern: string, file: string): boolean {
  let normalized = pattern.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  const last = normalized.slice(normalized.lastIndexOf("/") + 1);
  // TypeScript reads a last segment with neither a wildcard nor an extension
  // as a directory, and a trailing `**` as every file below it.
  if (last === "**") normalized += "/*";
  else if (!/[*?]/.test(last) && !last.includes(".")) normalized += "/**/*";
  let source = "";
  for (let index = 0; index < normalized.length; index++) {
    const char = normalized[index];
    if (normalized.startsWith("**/", index)) {
      source += "(?:[^/]+/)*";
      index += 2;
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`).test(file);
}

export function collectBudgetChecks(project: ProjectConfig, checks: Check[]): void {
  const reportPath = resolve(project.root, "dist/server/budget-report.json");
  if (!existsSync(reportPath)) return;

  let report: BudgetReportFile;
  try {
    report = JSON.parse(readFileSync(reportPath, "utf-8"));
  } catch {
    checks.push(
      createCheck("warning", "dist/server/budget-report.json exists but could not be parsed."),
    );
    return;
  }

  const results = report.results ?? [];
  if (results.length === 0) return;

  const failed = results.filter((result) => !result.ok);
  if (failed.length === 0) {
    checks.push(
      createCheck(
        "ok",
        `All ${results.length} route client JS budget${results.length === 1 ? "" : "s"} pass (from the last \`pracht build\`).`,
      ),
    );
    return;
  }

  for (const result of failed) {
    checks.push(
      createCheck(
        "error",
        `Route ${JSON.stringify(result.path)} exceeds its client JS budget: ${formatBytes(result.gzipBytes)} gzip > ${formatBytes(result.limitBytes)} (from the last \`pracht build\`).`,
      ),
    );
  }
}

export function collectPackageChecks(
  project: ProjectConfig,
  checks: Check[],
  packageJsonPath: string,
  target?: AdapterTarget,
): void {
  if (!existsSync(packageJsonPath)) {
    checks.push(createCheck("warning", "No package.json found in the current app root."));
    return;
  }

  const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf-8"));
  const deps: Record<string, string> = {
    ...packageJson.dependencies,
    ...packageJson.devDependencies,
  };

  if (!("@pracht/cli" in deps)) {
    checks.push(
      createCheck("warning", "`@pracht/cli` is not listed in package.json dependencies."),
    );
  }

  const adapterPackages = Object.keys(deps).filter((name) => name.startsWith("@pracht/adapter-"));
  if (adapterPackages.length === 0) {
    checks.push(
      createCheck("warning", "No built-in pracht adapter dependency was found in package.json."),
    );
  } else {
    checks.push(
      createCheck(
        "ok",
        `Found adapter dependency ${adapterPackages.map((name) => JSON.stringify(name)).join(", ")}.`,
      ),
    );
  }

  collectCapabilitiesDependencyCheck(project, deps, checks);
  if (target && !adapterPackages.includes(`@pracht/adapter-${target}`)) {
    checks.push(
      createCheck(
        "warning",
        `Before switching, install @pracht/adapter-${target} and configure it in Vite.`,
      ),
    );
  }
  if ((target ?? detectAdapterTarget(project)) === "cloudflare") {
    if (target && !findWranglerConfig(project.root)) {
      checks.push(
        createCheck(
          "warning",
          "No standard Wrangler config found. Add one or supply cloudflareAdapter({ configPath }).",
        ),
      );
    }
    collectCloudflareEntryCheck(project, dirname(packageJsonPath), checks);
  }
}

/**
 * Capability modules import `defineCapability` from `@pracht/capabilities`,
 * which is a separate package the app has to install. Without it the registry
 * fails to resolve at request time (`internal_error`) and — more confusingly —
 * every capability's metadata reads as unknown, so the dev banner and
 * `pracht inspect capabilities` report exposed capabilities as `private` with
 * no effect class.
 */
function collectCapabilitiesDependencyCheck(
  project: ProjectConfig,
  deps: Record<string, string>,
  checks: Check[],
): void {
  if (project.mode !== "manifest") return;

  const manifestPath = resolveProjectPath(project.root, project.appFile);
  if (!existsSync(manifestPath)) return;
  const entries = extractRegistryEntries(readFileSync(manifestPath, "utf-8"), "capabilities");
  if (entries.length === 0) return;

  if ("@pracht/capabilities" in deps) {
    checks.push(createCheck("ok", 'Found capability dependency "@pracht/capabilities".'));
    return;
  }

  checks.push(
    createCheck(
      "error",
      "The app registers capabilities but `@pracht/capabilities` is not in package.json. " +
        `Install it (\`${installCommand("@pracht/capabilities", { root: project.root })}\`) — without it capability dispatch ` +
        "answers 500 at runtime and capability metadata reads as private/unknown in the dev " +
        "banner and `pracht inspect capabilities`.",
    ),
  );
}

/**
 * `pracht build` writes `dist/server/wrangler.json` (with `main`, `no_bundle`,
 * the module rule, and the assets directory) and redirects Wrangler to it, so
 * a wrangler config without `main` needs none of those settings. A config that
 * declares `main` is still read as-is by `wrangler deploy --config` and by
 * `wrangler deploy --env` after a build without `CLOUDFLARE_ENV`, so its entry
 * and bundling settings are checked.
 *
 * `dist/server/server.js` also exports the build metadata the CLI's prerender
 * pass needs (buildTarget, manifests, the resolved app, ...). workerd validates
 * every named export of the deployed entry module and refuses to start when one
 * of them is not a handler, so pointing `main` at it fails at `wrangler dev` /
 * `wrangler deploy` time with an opaque type error.
 *
 * Reported as a warning, and only ever about an entry that was actually read.
 * Two things here are heuristics — which adapter the vite config resolves to
 * (a text match) and which `main` entries a wrangler config declares (a
 * conservative reader that skips shapes it does not recognize) — so this must
 * not be able to fail a build. It stays silent when nothing is provably wrong
 * rather than claiming the config is fine: "no entries read" means unknown,
 * not correct.
 */
function collectCloudflareEntryCheck(project: ProjectConfig, root: string, checks: Check[]): void {
  const configFile = findWranglerConfig(root);
  if (!configFile) return;

  const display = displayPath(root, configFile);
  const assets = readWranglerAssets(configFile);
  collectCloudflareRunWorkerFirstCheck(assets, display, checks);
  collectCloudflareTrailingSlashCheck(project, root, assets, display, checks);
  const mainEntries = readWranglerMainEntries(configFile);
  if (mainEntries.length === 0) return;

  for (const bundling of readWranglerBundleSettings(configFile) ?? []) {
    if (bundling.noBundle === true && bundling.hasJavaScriptModuleRule) continue;
    const where = bundling.environment ? ` for environment "${bundling.environment}"` : "";
    checks.push(
      createCheck(
        "warning",
        `${display}${where} does not preserve Pracht's Vite output as separate Worker modules. Pracht may emit deferred server chunks; Wrangler's default second bundle folds those chunks back into the entry file. Add "no_bundle": true and an ESModule rule whose globs include "**/*.js" so Wrangler uploads the build output unchanged.`,
      ),
    );
  }

  for (const entry of mainEntries) {
    if (!normalizePath(entry.main).endsWith(SERVER_ENTRY_PATH)) continue;

    const where = entry.environment ? ` for environment "${entry.environment}"` : "";
    checks.push(
      createCheck(
        "warning",
        `${display} sets "main"${where} to ${JSON.stringify(entry.main)}. ` +
          'Point it at "dist/server/worker.js" — the deploy entry `pracht build` emits. ' +
          "workerd rejects server.js because it also exports build metadata that is not a Worker handler.",
      ),
    );
  }
}

/**
 * Without `assets.run_worker_first`, Cloudflare answers any request that
 * matches a file in the assets directory itself and never runs the Worker. For
 * a prerendered page that silently drops everything Pracht does per request:
 * ISG revalidation, Markdown negotiation, the route's `headers()` export, and
 * the default security headers.
 *
 * A list of route patterns is an explicit choice and stays silent, as does
 * anything the reader could not prove (TOML, unparsable, no assets block).
 */
function collectCloudflareRunWorkerFirstCheck(
  assets: WranglerAssetsSettings | null,
  display: string,
  checks: Check[],
): void {
  if (!assets || assets.runWorkerFirst === true || Array.isArray(assets.runWorkerFirst)) return;

  checks.push(
    createCheck(
      "warning",
      `${display} does not set "assets.run_worker_first". Cloudflare then serves ` +
        "prerendered pages and other built files without running the Worker, so ISG " +
        "revalidation, Markdown negotiation, route headers() exports, and Pracht's security " +
        'headers silently stop applying to them. Add "run_worker_first": ["/*", "!/assets/*"] ' +
        "to the assets block.",
    ),
  );
}

/**
 * Cloudflare's assets binding serves prerendered pages, so its `html_handling`
 * decides their canonical spelling. It defaults to `"auto-trailing-slash"`,
 * which answers `GET /guide` with a 307 to `/guide/`, while Node and Vercel
 * answer `200` and the generated `llms.txt` emits the non-slash form.
 *
 * With `pracht({ trailingSlash: "always" | "never" })` the binding has to agree
 * with the app: the opposite setting redirects every page the other way, and
 * the two can bounce a cached ISG page between spellings.
 *
 * `create-pracht` writes `"drop-trailing-slash"` into new Cloudflare scaffolds;
 * this catches the apps that predate it or have since changed their policy.
 * Warning-only and silent whenever anything is unproven: a TOML config, an
 * unparsable file, no assets block, or an app with nothing prerendered.
 */
function collectCloudflareTrailingSlashCheck(
  project: ProjectConfig,
  root: string,
  assets: WranglerAssetsSettings | null,
  display: string,
  checks: Check[],
): void {
  if (!assets) return;
  const policy = readTrailingSlashPolicy(project, root);
  const expected = policy === "always" ? "force-trailing-slash" : "drop-trailing-slash";
  if (assets.htmlHandling === undefined) {
    // The default already redirects `/about` to `/about/` for the
    // `about/index.html` every prerendered page is written as.
    if (policy === "always" || !appHasPrerenderedRoutes(project, root)) return;
    checks.push(
      createCheck(
        "warning",
        `${display} does not set "assets.html_handling". Cloudflare's default redirects ` +
          "every prerendered route to its trailing-slash form (307), so its canonical URL " +
          'differs from Node and Vercel. Add "html_handling": "drop-trailing-slash" ' +
          '(or "none" when you do your own routing).',
      ),
    );
    return;
  }
  const agrees =
    assets.htmlHandling === expected ||
    assets.htmlHandling === "none" ||
    (policy === "always" && assets.htmlHandling === "auto-trailing-slash");
  if (policy === "ignore" || agrees || !appHasPrerenderedRoutes(project, root)) return;
  checks.push(
    createCheck(
      "warning",
      `${display} sets "assets.html_handling": ${JSON.stringify(assets.htmlHandling)}, but ` +
        `pracht({ trailingSlash: ${JSON.stringify(policy)} }) makes ` +
        (policy === "always" ? "/about/" : "/about") +
        " the canonical page URL. Cloudflare then redirects prerendered pages to the other " +
        `spelling. Set "html_handling": ${JSON.stringify(expected)}.`,
    ),
  );
}

/**
 * `pracht({ trailingSlash })`, from the last build's `dist/server/routing.json`
 * when there is one, and otherwise from the Vite config's source text.
 */
function readTrailingSlashPolicy(
  project: ProjectConfig,
  root: string,
): "ignore" | "never" | "always" {
  const routingFile = resolve(root, "dist/server/routing.json");
  if (existsSync(routingFile)) {
    try {
      const routing = JSON.parse(readFileSync(routingFile, "utf-8")) as { trailingSlash?: unknown };
      if (routing.trailingSlash === "never" || routing.trailingSlash === "always") {
        return routing.trailingSlash;
      }
      return "ignore";
    } catch {
      // Fall through to the source heuristic.
    }
  }
  const match = /\btrailingSlash\s*:\s*["'](never|always)["']/.exec(project.rawConfig ?? "");
  return match ? (match[1] as "never" | "always") : "ignore";
}

/**
 * Whether the app plausibly emits prerendered HTML. Proven from build output
 * when there is any, and otherwise inferred from declared render modes — the
 * same text-level heuristic the surrounding Cloudflare checks already accept,
 * because the only consequence of being wrong is a suppressed suggestion.
 */
function appHasPrerenderedRoutes(project: ProjectConfig, root: string): boolean {
  const clientDir = resolve(root, "dist/client");
  if (existsSync(clientDir)) {
    return listFilesRecursively(clientDir).some((file) => file.endsWith(".html"));
  }

  const sourceDir =
    project.mode === "manifest"
      ? resolveProjectPath(project.root, project.appFile)
      : resolveProjectPath(project.root, project.pagesDir);
  if (!existsSync(sourceDir)) return false;

  const files = statSync(sourceDir).isDirectory()
    ? listFilesRecursively(sourceDir).filter((file) =>
        project.mode === "pages"
          ? isPageSource(file, project.additionalExtensions)
          : isRouteSource(file, project.additionalExtensions),
      )
    : [sourceDir];

  return files.some((file) => {
    let source: string;
    try {
      source = readFileSync(file, "utf-8");
    } catch {
      return false;
    }
    return /["']ssg["']|["']isg["']/.test(source);
  });
}
