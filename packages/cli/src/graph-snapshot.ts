import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";

import {
  isMcpToolServed,
  parseRouteSegments,
  resolveMcpEndpoint,
  serializeApiRoutes,
  serializeAppRoutes,
  serializeCapabilities,
  servesDestructiveMcpTools,
  withWebmcpRoutes,
} from "@pracht/core";
import type {
  AppGraphApiRoute,
  AppGraphCapability,
  AppGraphRoute,
  McpAuthConfig,
  ModuleRegistry,
  ResolvedRoute,
  RouteConstraint,
} from "@pracht/core";
import { loadMcpTokenVerifier } from "@pracht/core/server";
import {
  canonicalRequireComponents,
  hasUsableStaticAgentKey,
  requireComponentsImply,
  staticKeyBindings,
  trustedDirectoryOrigins,
} from "@pracht/capabilities/server/internal";

import { capabilityModuleLoader, createSourceReader } from "./app-graph.js";
import { withAppServer, type PluginManifestFacts } from "./app-server.js";
import { formatBytes } from "./bundle-report.js";

/**
 * The app-graph snapshot is a committed, canonical serialization of the
 * resolved route graph (`.pracht/app-graph.json`) — a route-graph lockfile.
 * `pracht plan` diffs the live graph against the snapshot at a base git ref
 * to produce an intent-level changelog, and `pracht verify` fails when the
 * snapshot is stale, so the committed snapshot is always trustworthy.
 */

export const GRAPH_SNAPSHOT_PATH = ".pracht/app-graph.json";
export const GRAPH_SNAPSHOT_VERSION = 3;
/**
 * The first format that records the app-level access config (`AccessSnapshot`)
 * and the effective middleware chains. A baseline written before it reads as
 * "no middleware, default trust", so a plan against it cannot tell whether
 * those settings were loosened.
 */
export const ACCESS_RECORDED_SNAPSHOT_VERSION = 3;

export interface McpAuthSnapshot {
  authorizationServers: string[];
  requiredScopes: string[];
  resource: string;
  scopesSupported: string[];
  verify: string;
}

/** A statically trusted Web Bot Auth key, as the verifier resolves it. */
export interface WebBotAuthKeySnapshot {
  /** Agent label reported for this key; absent when none is set. */
  agent?: string;
  /** The `keyid` this key answers to: the configured kid, or the key's JWK thumbprint. */
  kid: string;
  x: string;
}

/**
 * `agents.webBotAuth`, reduced to what decides who counts as a verified agent,
 * in the verifier's own terms: one key per kid (the first one wins at request
 * time), directory origins, and the covered components the app adds to the
 * always-required `@authority`.
 */
export interface WebBotAuthSnapshot {
  directories: string[];
  keys: WebBotAuthKeySnapshot[];
  policy: "observe" | "require";
  requireComponents: string[];
}

/**
 * The app-level access settings no route or capability entry carries, in
 * canonical form: unordered lists sorted and every field left out while it has
 * its default value.
 */
export interface AccessSnapshot {
  /** `api.requireSameOrigin`; present only when the check is turned off. */
  apiRequireSameOrigin?: false;
  /** `agents.mcp.allowedOrigins`. */
  mcpAllowedOrigins?: string[];
  /** `agents.webBotAuth`; present only when it trusts or requires something. */
  webBotAuth?: WebBotAuthSnapshot;
  /** `agents.confirmation.mode`; present only when it is `"human"`. */
  confirmationMode?: "human";
}

/** One middleware a request runs: its registered name and the module behind it. */
export interface MiddlewareChainEntry {
  name: string;
  module: string;
}

/**
 * The middleware each request entry point runs, in run order, keyed by entry
 * point: `route <path>` (group middleware included; the first of several
 * routes with the same pattern, as the router matches), `notFound` (when the
 * app has a custom page), `api` (every API route), `capability <name>` (its
 * own chain, which direct invocation runs) and `capability <name> via network`
 * (`api.middleware` then its own, present only while the capability is served
 * over HTTP or MCP). Every entry point is listed, empty chains included, so a
 * missing key means the entry point does not exist.
 */
export type MiddlewareChains = Record<string, MiddlewareChainEntry[]>;

export interface GraphSnapshot extends AccessSnapshot {
  prachtGraphVersion: number;
  mode: "manifest" | "pages";
  routes: AppGraphRoute[];
  api: AppGraphApiRoute[];
  /**
   * Registered capabilities — the agent-facing half of the app's surface.
   * Snapshotting them is what lets `pracht plan` show a reviewer that a change
   * widened what agents can reach or weakened a guard; without it those edits
   * produce no signal at all.
   */
  capabilities: AppGraphCapability[];
  /** Served remote MCP endpoint, or `null` when the projection is disabled. */
  mcpEndpoint: string | null;
  /** Present only when `agents.mcp.destructive` serves destructive MCP tools. */
  mcpDestructive?: true;
  /** Whether the served remote MCP endpoint requires an OAuth bearer token. */
  mcpAuthenticated: boolean;
  /** Security-relevant OAuth policy; `null` when auth is disabled or from a legacy snapshot. */
  mcpAuth?: McpAuthSnapshot | null;
  middlewareChains?: MiddlewareChains;
  constraints: RouteConstraint[];
}

export interface LiveGraphMetadata {
  graph: GraphSnapshot;
  /** Authoritative adapter capability from the resolved Vite configuration. */
  staticTarget: boolean;
  /** Routes whose generated route or shell loader hint says a server fetch may be required. */
  loaderRoutePaths: ReadonlySet<string>;
  /** Routes the build's hints say export no `head()`, and whose shell exports none either. */
  headlessRoutePaths: ReadonlySet<string>;
  /** The module references the resolved manifest registers, as written in it. */
  manifest: ManifestModuleFacts;
}

export interface ManifestModuleFacts {
  /**
   * Every module path the resolved app references: route, loader, shell,
   * middleware, capability and not-found modules, including routes spread in
   * from other files. Relative paths resolve against the app manifest.
   */
  modules: string[];
  /** `null` when the routes could not all be read. */
  routeCount: number | null;
  shells: { name: string; path: string }[];
  middleware: { name: string; path: string }[];
  /** Local imports in the manifest's modules that name no file. */
  missingImports?: string[];
  /** Why the manifest could not be read, when it could not. */
  readError?: string;
  /** The manifest is an ejected pages layout; `undefined` when unknown. */
  ejectedLayout?: boolean;
}

/**
 * The same facts from the pracht plugin's static read of the manifest, for an
 * app whose graph cannot be resolved.
 */
export function manifestModuleFactsFromPlugin(
  facts: PluginManifestFacts,
  manifestPath?: string,
): ManifestModuleFacts {
  const modules = new Set<string>();
  const registry = (kind: string) =>
    facts.refs.flatMap((ref) =>
      ref.kind === kind && ref.ref !== null && ref.name !== undefined
        ? [{ name: ref.name, path: ref.ref }]
        : [],
    );
  for (const ref of facts.refs) {
    if (ref.kind !== "mention" && ref.ref !== null) modules.add(ref.ref);
  }
  const manifestFile = manifestPath?.split(sep).join("/");
  return {
    modules: [...modules],
    routeCount: facts.complete ? facts.refs.filter((ref) => ref.kind === "route").length : null,
    shells: registry("shell"),
    middleware: registry("middleware"),
    missingImports: (facts.unresolvedImports ?? []).map(({ specifier, importer }) =>
      importer === manifestFile || manifestFile === undefined
        ? specifier
        : `${specifier} (imported by ${relative(dirname(manifestFile), importer).split(sep).join("/")})`,
    ),
    ...(facts.error ? { readError: facts.error } : {}),
    ...(typeof facts.ejectedLayout === "boolean" ? { ejectedLayout: facts.ejectedLayout } : {}),
  };
}

/** Read the module references off the resolved app rather than the manifest's text. */
export function collectManifestModuleFacts(resolvedApp: {
  routes?: readonly ResolvedRoute[];
  notFound?: ResolvedRoute;
  shells?: Record<string, unknown>;
  middleware?: Record<string, unknown>;
  capabilities?: Record<string, unknown>;
}): ManifestModuleFacts {
  const modules = new Set<string>();
  const add = (file: unknown) => {
    if (typeof file === "string" && file !== "") modules.add(file);
  };
  const routes = resolvedApp.routes ?? [];
  for (const route of [...routes, ...(resolvedApp.notFound ? [resolvedApp.notFound] : [])]) {
    add(route.file);
    add(route.loaderFile);
  }
  const registry = (record: Record<string, unknown> | undefined) =>
    Object.entries(record ?? {})
      .filter((entry): entry is [string, string] => typeof entry[1] === "string")
      .map(([name, path]) => ({ name, path }));
  const shells = registry(resolvedApp.shells);
  const middleware = registry(resolvedApp.middleware);
  for (const entry of [...shells, ...middleware, ...registry(resolvedApp.capabilities)]) {
    add(entry.path);
  }
  return { modules: [...modules], routeCount: routes.length, shells, middleware };
}

export async function resolveLiveGraphMetadata(
  root: string,
  options: Parameters<typeof withAppServer>[2] = {},
): Promise<LiveGraphMetadata> {
  return withAppServer(
    root,
    async ({ project, server, serverModule }) => {
      const resolvedRoutes = serverModule.resolvedApp.routes as ResolvedRoute[];
      await assertMcpTokenVerifierModule(serverModule);
      const routes = serializeAppRoutes(resolvedRoutes);
      const api = await serializeApiRoutes(
        serverModule.apiRoutes,
        {
          loadModule: (file) => server.ssrLoadModule(file),
          readSource: (file) => readFileSync(resolve(root, `.${file}`), "utf-8"),
        },
        { strict: true },
      );
      const capabilities = withWebmcpRoutes(
        await serializeCapabilities(
          serverModule.resolvedApp.capabilities,
          {
            loadModule: capabilityModuleLoader(server, serverModule),
            readSource: createSourceReader(root, project.appFile),
          },
          { strict: true },
        ),
        resolvedRoutes,
      );

      return {
        graph: normalizeGraphSnapshot({
          prachtGraphVersion: GRAPH_SNAPSHOT_VERSION,
          mode: project.mode,
          routes,
          api,
          capabilities,
          mcpEndpoint: resolveMcpEndpoint(serverModule.resolvedApp.agents),
          ...(servesDestructiveMcpTools(serverModule.resolvedApp, capabilities)
            ? { mcpDestructive: true as const }
            : {}),
          mcpAuthenticated: !!serverModule.resolvedApp.agents?.mcp?.auth,
          mcpAuth: serializeMcpAuth(serverModule.resolvedApp.agents?.mcp?.auth),
          ...(await serializeAccessConfig(serverModule.resolvedApp)),
          middlewareChains: effectiveMiddlewareChains({
            agents: serverModule.resolvedApp.agents,
            registry: serverModule.resolvedApp.middleware,
            apiMiddleware: serverModule.resolvedApp.api?.middleware,
            routes: resolvedRoutes,
            notFound: serverModule.resolvedApp.notFound,
            capabilities,
          }),
          constraints: serverModule.resolvedApp.constraints ?? [],
        }),
        loaderRoutePaths: new Set(
          resolvedRoutes
            .filter(
              (route) =>
                route.loaderFile !== undefined ||
                route.hasLoader !== false ||
                route.hasShellLoader === true,
            )
            .map((route) => route.path),
        ),
        headlessRoutePaths: new Set(
          resolvedRoutes.filter((route) => route.hasHead === false).map((route) => route.path),
        ),
        staticTarget: serverModule.staticTarget === true,
        manifest: collectManifestModuleFacts(serverModule.resolvedApp),
      };
    },
    options,
  );
}

async function assertMcpTokenVerifierModule(serverModule: Record<string, any>): Promise<void> {
  const auth = serverModule.resolvedApp.agents?.mcp?.auth as McpAuthConfig | undefined;
  if (!auth) return;
  await loadMcpTokenVerifier(auth, serverModule.registry as ModuleRegistry);
}

export async function resolveLiveGraph(root: string): Promise<GraphSnapshot> {
  return (await resolveLiveGraphMetadata(root)).graph;
}

/**
 * Strip the diagnostic `error` field before a capability enters the committed
 * snapshot.
 *
 * The snapshot is compared byte-for-byte against `.pracht/app-graph.json` to
 * decide staleness, so serializing a new field would mark every committed
 * snapshot stale on upgrade with no real graph change. It also has no business
 * being committed: it is a local wiring failure, not app shape, and its message
 * carries absolute machine paths. It stays available on `pracht inspect
 * capabilities` and the dev banner, where it is actionable.
 */
function withoutLoadError(capability: AppGraphCapability): AppGraphCapability {
  // `webmcpUntrustedContent` is left out for the same reason as a new field:
  // committing it would mark the snapshot of every app that sets it stale on
  // upgrade. The typegen consistency check still compares it.
  if (capability.error == null && capability.webmcpUntrustedContent === undefined) {
    return capability;
  }
  // `unverifiedContract` deliberately stays: it is the difference between "this
  // capability has no middleware" and "we could not read whether it does", and
  // a reviewer diffing the snapshot needs to see it. Only the machine-specific
  // error text is dropped.
  const { error: _error, webmcpUntrustedContent: _untrusted, ...rest } = capability;
  return rest;
}

/**
 * The key order a capability entry is written in: the order every snapshot
 * committed so far uses. Staleness compares serialized text, so entry keys are
 * put in one fixed order rather than whatever order a producer built them in —
 * otherwise reordering the producer marks every committed snapshot stale.
 * Keys not listed here follow in alphabetical order.
 */
const CAPABILITY_KEY_ORDER = [
  "agentPolicy",
  "description",
  "effect",
  "error",
  "unverifiedContract",
  "hasUi",
  "httpPath",
  "input",
  "middleware",
  "name",
  "output",
  "source",
  "title",
  "transports",
  "mcpScopes",
  "webmcpUntrustedContent",
  "webmcpRoutes",
];

function withKeyOrder<T extends object>(entry: T, order: readonly string[] = []): T {
  const rank = (key: string) => {
    const index = order.indexOf(key);
    return index === -1 ? order.length : index;
  };
  const keys = Object.keys(entry).sort(
    (left, right) => rank(left) - rank(right) || (left < right ? -1 : left > right ? 1 : 0),
  );
  return Object.fromEntries(keys.map((key) => [key, (entry as Record<string, unknown>)[key]])) as T;
}

/** Stable ordering + JSON round-trip so snapshots diff cleanly in git. */
export function normalizeGraphSnapshot(snapshot: GraphSnapshot): GraphSnapshot {
  const normalized: GraphSnapshot = {
    prachtGraphVersion: snapshot.prachtGraphVersion,
    mode: snapshot.mode,
    // Snapshots written before `streaming` existed omit it; reading the absent
    // field as `null` keeps them current after an upgrade.
    routes: snapshot.routes
      .map((route) => withKeyOrder({ ...route, streaming: route.streaming ?? null }))
      .sort((left, right) => left.path.localeCompare(right.path)),
    api: snapshot.api
      .map((route) => withKeyOrder(route))
      .sort((left, right) => left.path.localeCompare(right.path)),
    capabilities: (snapshot.capabilities ?? [])
      .map((capability) =>
        withKeyOrder(
          capability.mcpScopes
            ? { ...capability, mcpScopes: sortedUnique(capability.mcpScopes) }
            : capability,
          CAPABILITY_KEY_ORDER,
        ),
      )
      .sort((left, right) => left.name.localeCompare(right.name)),
    mcpEndpoint: snapshot.mcpEndpoint ?? null,
    ...(snapshot.mcpDestructive === true ? { mcpDestructive: true } : {}),
    mcpAuthenticated: snapshot.mcpAuthenticated ?? false,
    mcpAuth: canonicalMcpAuth(snapshot.mcpAuth ?? null),
    ...canonicalAccess(snapshot),
    ...withChains(canonicalMiddlewareChains(snapshot.middlewareChains)),
    constraints: snapshot.constraints ?? [],
  };
  return JSON.parse(JSON.stringify(normalized));
}

/**
 * Read the access settings off the resolved app, resolving Web Bot Auth keys
 * the way the verifier does. Key material the verifier could not use is an
 * error rather than a gap in the snapshot: an unset environment variable
 * would otherwise be recorded as "no key", and the plan would then report the
 * real key as newly trusted, or miss it being replaced.
 */
export async function serializeAccessConfig(app: {
  agents?: {
    confirmation?: { mode?: string };
    mcp?: { allowedOrigins?: readonly string[] };
    webBotAuth?: {
      directories?: readonly string[];
      keys?: readonly { agent?: string; kid?: string; x: string }[];
      policy?: string;
      requireComponents?: readonly string[];
    };
  };
  api?: { requireSameOrigin?: boolean };
}): Promise<AccessSnapshot> {
  const webBotAuth = app.agents?.webBotAuth;
  const keys = webBotAuth?.keys ?? [];
  keys.forEach((key, index) => {
    if (!key || typeof key !== "object" || !hasUsableStaticAgentKey(key)) {
      // Never echo the value: it is key material, and this lands in CI logs.
      throw new Error(
        `defineApp({ agents.webBotAuth.keys[${index}].x }) must be a 43-character base64url ` +
          `Ed25519 public key, got ${describeValueShape((key as { x?: unknown } | null)?.x)}. ` +
          "If it comes from an environment variable, set it before running this command.",
      );
    }
  });
  return canonicalAccess({
    apiRequireSameOrigin: app.api?.requireSameOrigin,
    mcpAllowedOrigins: app.agents?.mcp?.allowedOrigins,
    webBotAuth: webBotAuth && {
      directories: webBotAuth.directories,
      keys: (await staticKeyBindings(keys)).map(({ agent, ...key }) =>
        agent === null ? key : { agent, ...key },
      ),
      policy: webBotAuth.policy,
      requireComponents: webBotAuth.requireComponents,
    },
    confirmationMode: app.agents?.confirmation?.mode,
  });
}

/**
 * The canonical `AccessSnapshot` of loosely typed input: a resolved app's
 * values, or a committed snapshot that may have been edited by hand. Each
 * field and each list entry is read on its own, so one malformed entry never
 * erases the rest.
 */
export function canonicalAccess(input: { [K in keyof AccessSnapshot]?: unknown }): AccessSnapshot {
  const mcpAllowedOrigins = sortedUnique(stringArray(input.mcpAllowedOrigins));
  const webBotAuth = canonicalWebBotAuth(input.webBotAuth);
  return {
    ...(input.apiRequireSameOrigin === false ? { apiRequireSameOrigin: false as const } : {}),
    ...(mcpAllowedOrigins.length > 0 ? { mcpAllowedOrigins } : {}),
    ...(webBotAuth ? { webBotAuth } : {}),
    ...(input.confirmationMode === "human" ? { confirmationMode: "human" as const } : {}),
  };
}

/** The type or length of a value, for an error message that must not echo it. */
function describeValueShape(value: unknown): string {
  if (typeof value === "string") return `a string of length ${value.length}`;
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return typeof value === "object" ? "an object" : typeof value;
}

/**
 * The middleware each request entry point runs, as the runtime resolves it:
 * route chains with group middleware already prepended, `api.middleware` for
 * API routes, a capability's own chain for direct invocation, and
 * `api.middleware` followed by its own chain for a capability served over
 * HTTP or as a served MCP tool (both dispatch through the HTTP handler). A
 * name that does not resolve to a module path is an error rather than a gap:
 * dropped from the record, a guard the runtime skips would read as a guard
 * removed on purpose — or not at all.
 */
export function effectiveMiddlewareChains(app: {
  agents?: Parameters<typeof isMcpToolServed>[0];
  registry: Record<string, unknown> | undefined;
  apiMiddleware?: readonly string[];
  routes?: readonly { path: string; middleware?: readonly string[] }[];
  notFound?: { middleware?: readonly string[] };
  capabilities?: readonly Pick<
    AppGraphCapability,
    "effect" | "mcpScopes" | "middleware" | "name" | "transports" | "unverifiedContract"
  >[];
}): MiddlewareChains {
  const registry = app.registry ?? {};
  const resolveChain = (names: readonly string[], where: string): MiddlewareChainEntry[] =>
    names.map((name) => {
      if (!Object.prototype.hasOwnProperty.call(registry, name)) {
        throw new Error(
          `Cannot resolve the middleware chain of ${where}: "${name}" is not registered in ` +
            "defineApp({ middleware }).",
        );
      }
      const module = registry[name];
      if (typeof module !== "string" || module === "") {
        throw new Error(
          `Cannot resolve the middleware chain of ${where}: defineApp({ middleware.${name} }) is ` +
            `${typeof module === "string" ? "an empty string" : describeValueShape(module)}, not a ` +
            "module path. If it comes from an environment variable, set it before running this command.",
        );
      }
      return { name, module };
    });

  const api = resolveChain(app.apiMiddleware ?? [], "api.middleware");
  const chains: MiddlewareChains = { api };
  const patterns = new Set<string>();
  for (const route of app.routes ?? []) {
    // Routes match first-declared first, so a later route with the same
    // pattern never runs.
    const pattern = routePattern(route.path);
    if (patterns.has(pattern)) continue;
    patterns.add(pattern);
    chains[`route ${route.path}`] = resolveChain(route.middleware ?? [], `route ${route.path}`);
  }
  if (app.notFound) {
    chains.notFound = resolveChain(app.notFound.middleware ?? [], "the notFound page");
  }
  for (const capability of app.capabilities ?? []) {
    // Its own middleware could not be read; there is nothing to record.
    if (capability.unverifiedContract) continue;
    const own = resolveChain(capability.middleware, `capability "${capability.name}"`);
    chains[`capability ${capability.name}`] = own;
    if (capability.transports.includes("http") || isMcpToolServed(app.agents, capability)) {
      chains[`capability ${capability.name}${NETWORK_SUFFIX}`] = [...api, ...own];
    }
  }
  return canonicalMiddlewareChains(chains);
}

const NETWORK_SUFFIX = " via network";

/** A route path with its parameter names erased: what the router matches on. */
function routePattern(path: string): string {
  try {
    return (
      parseRouteSegments(path)
        // Never a static segment's text: the parser reads those as patterns.
        .map((segment) =>
          segment.type === "static" ? segment.value : segment.type === "param" ? ":" : "*",
        )
        .join("/")
    );
  } catch {
    // A hand-edited snapshot path the router would refuse: compare it as written.
    return path;
  }
}

/**
 * Chains sorted by entry point. A malformed entry in a hand-edited snapshot
 * keeps its position as a placeholder, so it can never shorten a chain into a
 * pure append.
 */
function canonicalMiddlewareChains(value: unknown): MiddlewareChains {
  const chains: MiddlewareChains = {};
  for (const [entry, chain] of Object.entries(asRecord(value)).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  )) {
    if (!Array.isArray(chain)) continue;
    chains[entry] = chain.map((item) => {
      const record = asRecord(item);
      return typeof record.name === "string" && typeof record.module === "string"
        ? { name: record.name, module: record.module }
        : { name: "?", module: "?" };
    });
  }
  return chains;
}

function withChains(chains: MiddlewareChains): { middlewareChains?: MiddlewareChains } {
  return Object.keys(chains).length > 0 ? { middlewareChains: chains } : {};
}

function canonicalWebBotAuth(value: unknown): WebBotAuthSnapshot | undefined {
  const record = asRecord(value);
  const keysByKid = new Map<string, WebBotAuthKeySnapshot>();
  for (const entry of Array.isArray(record.keys) ? record.keys : []) {
    const key = asRecord(entry);
    if (typeof key.kid !== "string" || typeof key.x !== "string" || keysByKid.has(key.kid)) {
      continue;
    }
    keysByKid.set(key.kid, {
      ...(typeof key.agent === "string" ? { agent: key.agent } : {}),
      kid: key.kid,
      x: key.x,
    });
  }
  const snapshot: WebBotAuthSnapshot = {
    directories: trustedDirectoryOrigins(stringArray(record.directories)),
    keys: [...keysByKid.values()].sort((left, right) =>
      left.kid < right.kid ? -1 : left.kid > right.kid ? 1 : 0,
    ),
    policy: record.policy === "require" ? "require" : "observe",
    requireComponents: canonicalRequireComponents(stringArray(record.requireComponents)),
  };
  const configured =
    snapshot.policy === "require" ||
    snapshot.keys.length > 0 ||
    snapshot.directories.length > 0 ||
    snapshot.requireComponents.length > 0;
  return configured ? snapshot : undefined;
}

function canonicalMcpAuth(auth: McpAuthSnapshot | null): McpAuthSnapshot | null {
  if (!auth) return null;
  return {
    ...auth,
    authorizationServers: sortedUnique(auth.authorizationServers),
    requiredScopes: sortedUnique(auth.requiredScopes),
    scopesSupported: sortedUnique(auth.scopesSupported),
  };
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

export function serializeMcpAuth(auth: McpAuthConfig | undefined): McpAuthSnapshot | null {
  if (!auth || typeof auth.verify !== "string") return null;
  return {
    authorizationServers: [...auth.authorizationServers],
    requiredScopes: [...(auth.requiredScopes ?? [])],
    resource: auth.resource,
    scopesSupported: [...(auth.scopesSupported ?? [])],
    verify: auth.verify,
  };
}

export function serializeGraphSnapshot(snapshot: GraphSnapshot): string {
  const normalized = normalizeGraphSnapshot(snapshot);
  return `${JSON.stringify(
    { ...normalized, capabilities: normalized.capabilities.map(withoutLoadError) },
    null,
    2,
  )}\n`;
}

export function writeGraphSnapshot(root: string, snapshot: GraphSnapshot): string {
  const filePath = resolve(root, GRAPH_SNAPSHOT_PATH);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, serializeGraphSnapshot(snapshot), "utf-8");
  return filePath;
}

export function readGraphSnapshotFromDisk(root: string): GraphSnapshot | null {
  const filePath = resolve(root, GRAPH_SNAPSHOT_PATH);
  if (!existsSync(filePath)) return null;
  return parseSnapshot(readFileSync(filePath, "utf-8"));
}

/**
 * Why a base snapshot could not be read.
 *
 * `missing-ref` is deliberately distinct from `no-snapshot`: a typo'd
 * `--base`, or the very common "fresh repo with no `origin/main`" case, used
 * to be indistinguishable from a genuinely new app, so `pracht plan` reported
 * every route as added and exited 0 — exactly the situation where a reviewer
 * would trust the diff.
 */
export type BaseSnapshotStatus = "ok" | "missing-ref" | "no-snapshot" | "not-a-repo";

export interface BaseSnapshotResult {
  status: BaseSnapshotStatus;
  snapshot: GraphSnapshot | null;
}

function runGit(root: string, args: string[]): string | null {
  try {
    // stderr silenced: outside a git repo this prints `fatal: not a git
    // repository` straight to the user's terminal before the caller has a
    // chance to explain that a missing baseline is fine.
    return execFileSync("git", ["-C", root, ...args], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

/** Read the committed snapshot at a git ref, reporting *why* it is absent. */
export function resolveBaseSnapshot(root: string, ref: string): BaseSnapshotResult {
  const prefix = runGit(root, ["rev-parse", "--show-prefix"]);
  if (prefix === null) return { status: "not-a-repo", snapshot: null };

  // Verify the ref itself before asking for a path inside it, so "unknown ref"
  // and "ref exists but has no snapshot" stay distinguishable.
  if (runGit(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]) === null) {
    return { status: "missing-ref", snapshot: null };
  }

  const blob = `${ref}:${prefix.trim()}${GRAPH_SNAPSHOT_PATH}`;
  if (runGit(root, ["cat-file", "-e", blob]) === null) {
    return { status: "no-snapshot", snapshot: null };
  }

  // A snapshot that exists but cannot be read is an error: diffing against
  // nothing would report every guard it records as new instead of dropped.
  let contents: string;
  try {
    contents = execFileSync("git", ["-C", root, "show", blob], {
      encoding: "utf-8",
      maxBuffer: Infinity,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    throw new Error(
      `Cannot read ${GRAPH_SNAPSHOT_PATH} at ${JSON.stringify(ref)}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const snapshot = parseSnapshot(contents);
  if (!snapshot) {
    throw new Error(
      `${GRAPH_SNAPSHOT_PATH} at ${JSON.stringify(ref)} is not a valid app-graph snapshot.`,
    );
  }
  return { status: "ok", snapshot };
}

function parseSnapshot(contents: string): GraphSnapshot | null {
  try {
    const parsed = JSON.parse(contents);
    if (!parsed || !Array.isArray(parsed.routes) || !Array.isArray(parsed.api)) return null;
    return {
      // A snapshot without a version predates versioning altogether.
      prachtGraphVersion:
        typeof parsed.prachtGraphVersion === "number" ? parsed.prachtGraphVersion : 1,
      mode: parsed.mode ?? "manifest",
      routes: parsed.routes,
      api: parsed.api,
      // Snapshots committed before capabilities were tracked simply have none;
      // the first plan after upgrading reports them as added, and
      // `pracht plan --write` settles it.
      capabilities: Array.isArray(parsed.capabilities) ? parsed.capabilities : [],
      // Snapshots committed before the remote MCP projection was served have
      // no endpoint field and therefore represent an unserved projection.
      mcpEndpoint: typeof parsed.mcpEndpoint === "string" ? parsed.mcpEndpoint : null,
      // Omit the false/default form so snapshots from before the destructive
      // MCP opt-in remain byte-identical until an app actually enables it.
      ...(parsed.mcpDestructive === true ? { mcpDestructive: true } : {}),
      // Older snapshots predate OAuth protection and therefore describe an
      // endpoint whose authentication remained application middleware's job.
      mcpAuthenticated: parsed.mcpAuthenticated === true,
      mcpAuth: parseMcpAuthSnapshot(parsed.mcpAuth),
      // Before format 3 none of these were written; `diffGraphSnapshots` says
      // so rather than reading their absence as the defaults.
      ...canonicalAccess(parsed),
      ...withChains(canonicalMiddlewareChains(parsed.middlewareChains)),
      constraints: Array.isArray(parsed.constraints) ? parsed.constraints : [],
    };
  } catch {
    return null;
  }
}

function parseMcpAuthSnapshot(value: unknown): McpAuthSnapshot | null {
  const record = asRecord(value);
  if (
    typeof record.resource !== "string" ||
    typeof record.verify !== "string" ||
    !Array.isArray(record.authorizationServers) ||
    !record.authorizationServers.every((entry) => typeof entry === "string") ||
    !Array.isArray(record.requiredScopes) ||
    !record.requiredScopes.every((entry) => typeof entry === "string") ||
    !Array.isArray(record.scopesSupported) ||
    !record.scopesSupported.every((entry) => typeof entry === "string")
  ) {
    return null;
  }
  return {
    authorizationServers: record.authorizationServers as string[],
    requiredScopes: record.requiredScopes as string[],
    resource: record.resource,
    scopesSupported: record.scopesSupported as string[],
    verify: record.verify,
  };
}

export interface FieldChange {
  field: string;
  from: unknown;
  to: unknown;
}

export interface ChangedEntry {
  path: string;
  changes: FieldChange[];
}

/**
 * `warn` means the agent-reachable surface got wider or one of its guards got
 * weaker — the lines a reviewer must not scroll past.
 */
export type CapabilityChangeSeverity = "info" | "warn";

export interface CapabilityChange {
  kind:
    | "added"
    | "removed"
    | "exposure-added"
    | "exposure-removed"
    | "effect-changed"
    | "policy-weakened"
    | "policy-strengthened"
    | "mcp-scopes-removed"
    | "mcp-scopes-added"
    | "input-widened"
    | "output-changed"
    | "path-changed"
    | "contract-unverified";
  capability: string;
  severity: CapabilityChangeSeverity;
  detail: string;
}

/** A change to the middleware one request entry point runs. */
export interface MiddlewareChainChange {
  /** `route <path>`, `notFound`, `api`, `capability <name>` or `capability <name> via network`. */
  entry: string;
  /** With `replaces`: the middleware those removed entry points ran that this one does not. */
  from: MiddlewareChainEntry[];
  to: MiddlewareChainEntry[];
  /**
   * Set on an entry point added in the same change that removed these ones,
   * when it lacks middleware they ran: it may be their replacement.
   */
  replaces?: string[];
  /**
   * Anything but appending after the existing chain: a removal, a reorder, an
   * entry inserted ahead of an existing one, or a module swapped behind a name.
   * Any entry may answer the request itself, so each can let a request past a
   * guard.
   */
  loosened: boolean;
}

export interface GraphDiff {
  addedApi: AppGraphApiRoute[];
  addedConstraints: RouteConstraint[];
  addedRoutes: AppGraphRoute[];
  capabilityChanges: CapabilityChange[];
  changedApi: ChangedEntry[];
  /**
   * App-level access settings, keyed by their `defineApp()` path:
   * `api.requireSameOrigin`, `agents.webBotAuth.*`, `agents.mcp.allowedOrigins`,
   * and `agents.confirmation.mode`. Empty when `accessUnrecorded`.
   */
  configChanges: FieldChange[];
  /**
   * Middleware chain changes per entry point present on both sides, plus added
   * entry points that lack middleware a removed one ran (`replaces`). Against
   * a baseline with `accessUnrecorded`, only route and capability chains are
   * compared, by name.
   */
  middlewareChanges: MiddlewareChainChange[];
  /** The custom `notFound` page was added or removed; `null` when unchanged or unknown. */
  notFoundChange: "added" | "removed" | null;
  /**
   * The base snapshot predates access recording, so changes to the settings
   * `configChanges` covers cannot be shown. Unknown, not widened: it does not
   * set `widensAgentSurface`, but the diff is never reported as identical.
   */
  accessUnrecorded: boolean;
  changedRoutes: ChangedEntry[];
  identical: boolean;
  mcpDestructiveChange: FieldChange | null;
  mcpAuthenticationChange: FieldChange | null;
  mcpAuthChanges: FieldChange[];
  mcpEndpointChange: FieldChange | null;
  removedApi: AppGraphApiRoute[];
  removedConstraints: RouteConstraint[];
  removedRoutes: AppGraphRoute[];
  /** True when any change is a widening or a weakened guard — the headline for `report`. */
  widensAgentSurface: boolean;
}

// `middleware` is compared as part of the route's effective chain instead.
const ROUTE_DIFF_FIELDS = [
  "capabilities",
  "render",
  "hydration",
  "shell",
  "file",
  "loaderFile",
  "loaderCache",
  "streaming",
  "markdown",
  "revalidate",
  "id",
] as const;

export function diffGraphSnapshots(base: GraphSnapshot, head: GraphSnapshot): GraphDiff {
  const routeDiff = diffByPath(base.routes, head.routes, (left, right) =>
    collectFieldChanges(left, right, ROUTE_DIFF_FIELDS),
  );
  const apiDiff = diffByPath(base.api, head.api, (left, right) =>
    collectFieldChanges(left, right, ["methods", "file"] as const),
  );

  const baseConstraints = new Set(base.constraints.map((entry) => JSON.stringify(entry)));
  const headConstraints = new Set(head.constraints.map((entry) => JSON.stringify(entry)));
  const addedConstraints = head.constraints.filter(
    (entry) => !baseConstraints.has(JSON.stringify(entry)),
  );
  const removedConstraints = base.constraints.filter(
    (entry) => !headConstraints.has(JSON.stringify(entry)),
  );

  const baseAccess = canonicalAccess(base);
  const headAccess = canonicalAccess(head);
  const capabilityChanges = diffCapabilities(base.capabilities ?? [], head.capabilities ?? [], {
    base: appDefaults(baseAccess, base),
    head: appDefaults(headAccess, head),
  });
  const accessUnrecorded = base.prachtGraphVersion < ACCESS_RECORDED_SNAPSHOT_VERSION;
  const configChanges = accessUnrecorded ? [] : diffAccess(baseAccess, headAccess);
  const middlewareChanges = diffMiddlewareChains(base, head, accessUnrecorded);
  const hasNotFound = (snapshot: GraphSnapshot) =>
    Object.prototype.hasOwnProperty.call(snapshot.middlewareChains ?? {}, "notFound");
  const notFoundChange =
    accessUnrecorded || hasNotFound(base) === hasNotFound(head)
      ? null
      : hasNotFound(head)
        ? "added"
        : "removed";
  const baseMcpEndpoint = base.mcpEndpoint ?? null;
  const headMcpEndpoint = head.mcpEndpoint ?? null;
  const mcpEndpointChange =
    baseMcpEndpoint === headMcpEndpoint
      ? null
      : { field: "mcpEndpoint", from: baseMcpEndpoint, to: headMcpEndpoint };
  const baseMcpDestructive = base.mcpDestructive === true;
  const headMcpDestructive = head.mcpDestructive === true;
  const mcpDestructiveChange =
    baseMcpDestructive === headMcpDestructive
      ? null
      : {
          field: "mcpDestructive",
          from: baseMcpDestructive,
          to: headMcpDestructive,
        };
  const baseMcpAuthenticated = base.mcpAuthenticated ?? false;
  const headMcpAuthenticated = head.mcpAuthenticated ?? false;
  // Disabling the endpoint already describes the complete contraction; its
  // now-irrelevant auth flag does not need a second line in the plan.
  const mcpAuthenticationChange =
    headMcpEndpoint !== null && baseMcpAuthenticated !== headMcpAuthenticated
      ? {
          field: "mcpAuthenticated",
          from: baseMcpAuthenticated,
          to: headMcpAuthenticated,
        }
      : null;
  const baseMcpAuth = canonicalMcpAuth(base.mcpAuth ?? null);
  const headMcpAuth = canonicalMcpAuth(head.mcpAuth ?? null);
  const mcpAuthChanges =
    baseMcpAuthenticated && headMcpAuthenticated && baseMcpAuth !== null && headMcpAuth !== null
      ? collectFieldChanges(baseMcpAuth, headMcpAuth, [
          "resource",
          "authorizationServers",
          "requiredScopes",
          "scopesSupported",
          "verify",
        ] as const)
      : [];

  const identical =
    routeDiff.added.length === 0 &&
    routeDiff.removed.length === 0 &&
    routeDiff.changed.length === 0 &&
    apiDiff.added.length === 0 &&
    apiDiff.removed.length === 0 &&
    apiDiff.changed.length === 0 &&
    addedConstraints.length === 0 &&
    removedConstraints.length === 0 &&
    mcpEndpointChange === null &&
    mcpDestructiveChange === null &&
    mcpAuthenticationChange === null &&
    mcpAuthChanges.length === 0 &&
    configChanges.length === 0 &&
    middlewareChanges.length === 0 &&
    notFoundChange === null &&
    !accessUnrecorded &&
    capabilityChanges.length === 0;

  const widensWebmcpRoutes =
    routeDiff.added.some((route) => (route.capabilities?.length ?? 0) > 0) ||
    routeDiff.changed.some((route) =>
      route.changes.some(
        (change) =>
          change.field === "capabilities" &&
          ((change.to as string[] | null) ?? []).some(
            (name) => !((change.from as string[] | null) ?? []).includes(name),
          ),
      ),
    );

  return {
    accessUnrecorded,
    addedApi: apiDiff.added,
    addedConstraints,
    addedRoutes: routeDiff.added,
    capabilityChanges,
    changedApi: apiDiff.changed,
    changedRoutes: routeDiff.changed,
    configChanges,
    identical,
    middlewareChanges,
    notFoundChange,
    mcpDestructiveChange,
    mcpAuthenticationChange,
    mcpAuthChanges,
    mcpEndpointChange,
    removedApi: apiDiff.removed,
    removedConstraints,
    removedRoutes: routeDiff.removed,
    widensAgentSurface:
      widensWebmcpRoutes ||
      capabilityChanges.some((change) => change.severity === "warn") ||
      (baseMcpEndpoint === null && headMcpEndpoint !== null) ||
      (!baseMcpDestructive && headMcpDestructive) ||
      (baseMcpAuthenticated && !headMcpAuthenticated && headMcpEndpoint !== null) ||
      mcpAuthChanges.some(mcpAuthChangeWeakensGuard) ||
      configChanges.some(configChangeWeakensGuard) ||
      middlewareChanges.some((change) => change.loosened),
  };
}

/** What a capability inherits from the app when it declares nothing itself. */
interface AppDefaults {
  agentPolicy: "observe" | "require";
  /** `agents.mcp.auth.requiredScopes`: every tool call needs these too. */
  mcpRequiredScopes: string[];
}

function appDefaults(access: AccessSnapshot, snapshot: GraphSnapshot): AppDefaults {
  return {
    agentPolicy: access.webBotAuth?.policy ?? "observe",
    mcpRequiredScopes: snapshot.mcpAuthenticated ? (snapshot.mcpAuth?.requiredScopes ?? []) : [],
  };
}

/**
 * Chain changes for every entry point both sides have, then the added entry
 * points that may replace a removed one (`replacementsWithoutGuards`). A
 * capability whose middleware could not be read has no entry point. Against
 * a baseline that predates chain recording, routes and capabilities are
 * compared by their own name lists: that is all the baseline holds.
 */
function diffMiddlewareChains(
  base: GraphSnapshot,
  head: GraphSnapshot,
  accessUnrecorded: boolean,
): MiddlewareChainChange[] {
  const chainsOf = (snapshot: GraphSnapshot): MiddlewareChains =>
    canonicalMiddlewareChains(
      accessUnrecorded ? nameOnlyChains(snapshot) : snapshot.middlewareChains,
    );
  const baseChains = chainsOf(base);
  const headChains = chainsOf(head);
  const changes: MiddlewareChainChange[] = [];
  for (const [entry, from] of Object.entries(baseChains)) {
    if (!Object.prototype.hasOwnProperty.call(headChains, entry)) continue;
    const to = headChains[entry]!;
    const kept = from.filter((item, index) => sameChainEntry(item, to[index]));
    if (kept.length === from.length && from.length === to.length) continue;
    changes.push({ entry, from, to, loosened: kept.length !== from.length });
  }
  return [...changes, ...replacementsWithoutGuards(base, head, baseChains, headChains)];
}

/**
 * A snapshot diff cannot tell a renamed route or capability from a new one,
 * so an entry point added in the same change that removed one with middleware
 * is flagged when it lacks any of that middleware. A removed route pairs with
 * an added route of the same pattern (`/team/:id` and `/team/:slug`); any
 * other addition is compared with every unpaired removal.
 */
function replacementsWithoutGuards(
  base: GraphSnapshot,
  head: GraphSnapshot,
  baseChains: MiddlewareChains,
  headChains: MiddlewareChains,
): MiddlewareChainChange[] {
  // An entry point is gone or new only with its route, page or capability: a
  // capability whose contract turned unreadable, or that lost its network
  // transports, is still there.
  const onlyIn = (chains: MiddlewareChains, other: MiddlewareChains, snapshot: GraphSnapshot) => {
    const capabilities = new Set(
      (snapshot.capabilities ?? []).map((capability) => `capability ${capability.name}`),
    );
    return Object.keys(chains).filter(
      (entry) =>
        entry !== "api" &&
        !entry.endsWith(NETWORK_SUFFIX) &&
        !Object.prototype.hasOwnProperty.call(other, entry) &&
        !capabilities.has(entry),
    );
  };
  const removed = onlyIn(baseChains, headChains, head).filter(
    (entry) => baseChains[entry]!.length > 0,
  );
  if (removed.length === 0) return [];
  const added = onlyIn(headChains, baseChains, base);
  const pattern = (entry: string) =>
    entry.startsWith("route ") ? routePattern(entry.slice("route ".length)) : null;
  const pairOf = (entry: string) =>
    removed.find((other) => pattern(entry) !== null && pattern(other) === pattern(entry));
  const unpaired = removed.filter((entry) => !added.some((other) => pairOf(other) === entry));

  const changes: MiddlewareChainChange[] = [];
  for (const entry of added) {
    const to = headChains[entry]!;
    const pair = pairOf(entry);
    const replaces: string[] = [];
    const missing: MiddlewareChainEntry[] = [];
    for (const source of pair ? [pair] : unpaired) {
      const lacking = baseChains[source]!.filter(
        (item) => !to.some((other) => sameChainEntry(item, other)),
      );
      if (lacking.length === 0) continue;
      replaces.push(source);
      for (const item of lacking) {
        if (!missing.some((other) => sameChainEntry(item, other))) missing.push(item);
      }
    }
    if (replaces.length > 0) changes.push({ entry, from: missing, to, loosened: true, replaces });
  }
  return changes;
}

function nameOnlyChains(snapshot: GraphSnapshot): MiddlewareChains {
  const chains: MiddlewareChains = {};
  const record = (entry: string, names: readonly string[] | undefined) => {
    chains[entry] = (names ?? []).map((name) => ({ name, module: "" }));
  };
  for (const route of snapshot.routes) record(`route ${route.path}`, route.middleware);
  for (const capability of snapshot.capabilities ?? []) {
    if (!capability.unverifiedContract) {
      record(`capability ${capability.name}`, capability.middleware);
    }
  }
  return chains;
}

function sameChainEntry(
  left: MiddlewareChainEntry | undefined,
  right: MiddlewareChainEntry | undefined,
): boolean {
  return (
    left !== undefined &&
    right !== undefined &&
    left.name === right.name &&
    left.module === right.module
  );
}

/** Field changes between two canonical access snapshots, defaults filled in. */
function diffAccess(base: AccessSnapshot, head: AccessSnapshot): FieldChange[] {
  const effective = (access: AccessSnapshot) => ({
    "api.requireSameOrigin": access.apiRequireSameOrigin !== false,
    "agents.webBotAuth.policy": access.webBotAuth?.policy ?? "observe",
    "agents.webBotAuth.keys": access.webBotAuth?.keys ?? [],
    "agents.webBotAuth.directories": access.webBotAuth?.directories ?? [],
    "agents.webBotAuth.requireComponents": access.webBotAuth?.requireComponents ?? [],
    "agents.mcp.allowedOrigins": access.mcpAllowedOrigins ?? [],
    "agents.confirmation.mode": access.confirmationMode ?? "token",
  });
  return collectFieldChanges(effective(base), effective(head), [
    "api.requireSameOrigin",
    "agents.webBotAuth.policy",
    "agents.webBotAuth.keys",
    "agents.webBotAuth.directories",
    "agents.webBotAuth.requireComponents",
    "agents.mcp.allowedOrigins",
    "agents.confirmation.mode",
  ] as const);
}

/**
 * Whether an app-level setting change lets more requests through: a guard
 * relaxed, or a new party trusted.
 */
function configChangeWeakensGuard(change: FieldChange): boolean {
  const before = change.from;
  const after = change.to;
  switch (change.field) {
    case "agents.webBotAuth.requireComponents":
      return stringArray(before).some(
        (component) => !requireComponentsImply(stringArray(after), component),
      );
    case "agents.webBotAuth.keys":
    case "agents.webBotAuth.directories":
    case "agents.mcp.allowedOrigins": {
      const trusted = new Set((before as unknown[]).map((entry) => JSON.stringify(entry)));
      return (after as unknown[]).some((entry) => !trusted.has(JSON.stringify(entry)));
    }
    case "api.requireSameOrigin":
      return before === true && after === false;
    case "agents.webBotAuth.policy":
      return before === "require" && after !== "require";
    case "agents.confirmation.mode":
      return before === "human" && after !== "human";
    default:
      return false;
  }
}

const AGENT_TRANSPORTS = new Set(["mcp", "webmcp"]);

/**
 * Capability changes, classified by whether they widen the agent-reachable
 * surface. Registration, exposure, effect class, policy, middleware, and the
 * input schema all decide what an agent may do — and all of them are easy to
 * change without any visible route diff.
 */
export function diffCapabilities(
  base: readonly AppGraphCapability[],
  head: readonly AppGraphCapability[],
  /** What a capability inherits from the app, on each side. */
  defaults: { base?: Partial<AppDefaults>; head?: Partial<AppDefaults> } = {},
): CapabilityChange[] {
  const baseByName = new Map(base.map((entry) => [entry.name, entry]));
  const headByName = new Map(head.map((entry) => [entry.name, entry]));
  const changes: CapabilityChange[] = [];

  for (const entry of head) {
    if (baseByName.has(entry.name)) continue;
    const exposed = entry.transports.length > 0;
    changes.push({
      kind: "added",
      capability: entry.name,
      severity: exposed ? "warn" : "info",
      detail: exposed
        ? `new ${entry.effect ?? "?"} capability exposed via ${entry.transports.join(", ")}`
        : `new private ${entry.effect ?? "?"} capability`,
    });
  }

  for (const entry of base) {
    if (headByName.has(entry.name)) continue;
    changes.push({
      kind: "removed",
      capability: entry.name,
      severity: "info",
      detail: `removed (was ${entry.transports.join(", ") || "private"})`,
    });
  }

  for (const entry of head) {
    const previous = baseByName.get(entry.name);
    if (previous) {
      changes.push(
        ...diffCapability(previous, entry, {
          base: { agentPolicy: "observe", mcpRequiredScopes: [], ...defaults.base },
          head: { agentPolicy: "observe", mcpRequiredScopes: [], ...defaults.head },
        }),
      );
    }
  }

  return changes.sort(
    (left, right) =>
      Number(right.severity === "warn") - Number(left.severity === "warn") ||
      left.capability.localeCompare(right.capability),
  );
}

function diffCapability(
  base: AppGraphCapability,
  head: AppGraphCapability,
  defaults: { base: AppDefaults; head: AppDefaults },
): CapabilityChange[] {
  const changes: CapabilityChange[] = [];
  const capability = head.name;

  const addedTransports = head.transports.filter(
    (transport) => !base.transports.includes(transport),
  );
  const removedTransports = base.transports.filter(
    (transport) => !head.transports.includes(transport),
  );
  if (addedTransports.length > 0) {
    changes.push({
      kind: "exposure-added",
      capability,
      severity: "warn",
      detail: `now exposed via ${addedTransports.join(", ")}${
        addedTransports.some((transport) => AGENT_TRANSPORTS.has(transport))
          ? " — reachable by agents"
          : ""
      }`,
    });
  }
  if (removedTransports.length > 0) {
    changes.push({
      kind: "exposure-removed",
      capability,
      severity: "info",
      detail: `no longer exposed via ${removedTransports.join(", ")}`,
    });
  }

  if (base.effect !== head.effect) {
    changes.push({
      kind: "effect-changed",
      capability,
      // Reclassifying away from destructive silently drops the prepare/commit gate.
      severity: base.effect === "destructive" ? "warn" : "info",
      detail: `effect ${base.effect ?? "none"} → ${head.effect ?? "none"}`,
    });
  }

  // A capability whose contract could not be fully read serializes its guard
  // fields as blanks, so comparing two such entries finds "no change" even
  // when the policy and the middleware were both removed. Skip only those two
  // comparisons — everything else on this entry is statically recoverable and
  // still worth diffing — and annotate the result at the end, but only when
  // something else actually changed. Emitting it unconditionally would put a
  // "widens what agents can reach" banner on every PR for an app with one
  // such capability, which is alarm fatigue on the one signal that has to stay
  // credible.
  const guardsUnverified = Boolean(base.unverifiedContract || head.unverifiedContract);

  const basePolicy = base.agentPolicy ?? null;
  const headPolicy = head.agentPolicy ?? null;
  // Compare what is enforced, not what is written: spelling out the app
  // default changes nothing, and an explicit `"observe"` loosens a capability
  // that used to inherit `"require"`. A change to the app default alone is
  // reported once, as a config change.
  const baseDefault = defaults.base.agentPolicy;
  const headDefault = defaults.head.agentPolicy;
  if (
    !guardsUnverified &&
    basePolicy !== headPolicy &&
    (basePolicy ?? baseDefault) !== (headPolicy ?? headDefault)
  ) {
    const weakened = (basePolicy ?? baseDefault) === "require";
    changes.push({
      kind: weakened ? "policy-weakened" : "policy-strengthened",
      capability,
      severity: weakened ? "warn" : "info",
      detail: `agentPolicy ${basePolicy ?? `(app default: ${baseDefault})`} → ${
        headPolicy ?? `(app default: ${headDefault})`
      }`,
    });
  }

  // Middleware is compared as part of the capability's effective chain, with
  // `api.middleware` in front of it (`diffMiddlewareChains`).

  // A per-tool scope is a token requirement on top of `requiredScopes`; it
  // only means something while the capability is served over MCP, and gaining
  // or losing that exposure is already reported above. A scope dropped from
  // the tool but still required server-wide is a move, not a loosening.
  if (base.transports.includes("mcp") && head.transports.includes("mcp")) {
    const baseScopes = base.mcpScopes ?? [];
    const headScopes = head.mcpScopes ?? [];
    const droppedScopes = baseScopes.filter((scope) => !headScopes.includes(scope));
    const addedScopes = headScopes.filter((scope) => !baseScopes.includes(scope));
    if (droppedScopes.length > 0) {
      const lost = droppedScopes.some((scope) => !defaults.head.mcpRequiredScopes.includes(scope));
      changes.push({
        kind: "mcp-scopes-removed",
        capability,
        severity: lost ? "warn" : "info",
        detail: `MCP scopes removed: ${droppedScopes.join(", ")}${
          lost ? "" : " (still required by agents.mcp.auth.requiredScopes)"
        }`,
      });
    }
    if (addedScopes.length > 0) {
      changes.push({
        kind: "mcp-scopes-added",
        capability,
        severity: "info",
        detail: `MCP scopes added: ${addedScopes.join(", ")}`,
      });
    }
  }

  if (base.httpPath && head.httpPath && base.httpPath !== head.httpPath) {
    changes.push({
      kind: "path-changed",
      capability,
      severity: "info",
      detail: `HTTP path ${base.httpPath} → ${head.httpPath}`,
    });
  }

  for (const detail of schemaWidenings(base.input, head.input)) {
    changes.push({ kind: "input-widened", capability, severity: "warn", detail });
  }

  if (JSON.stringify(base.output) !== JSON.stringify(head.output)) {
    changes.push({
      kind: "output-changed",
      capability,
      severity: "info",
      detail: "output schema changed — check what agents can now read",
    });
  }

  // Annotate a real diff; never stand alone. An unchanged unreadable
  // capability must produce no output, or every PR carries the banner.
  if (guardsUnverified && changes.length > 0) {
    changes.push({
      kind: "contract-unverified",
      capability,
      severity: "info",
      detail:
        "agentPolicy and middleware could not be read statically (the module does not load " +
        "outside its deploy runtime), so changes to them are not reflected above — review by hand",
    });
  }

  return changes;
}

/**
 * Structural widenings of an input schema. Accepting more than before is the
 * schema equivalent of loosening a guard, and it disappears into a line diff
 * as soon as a schema is more than a few lines long.
 */
function schemaWidenings(
  base: Record<string, unknown> | null,
  head: Record<string, unknown> | null,
  path = "",
): string[] {
  if (!base || !head) return [];
  const label = path || "input";
  const reasons: string[] = [];

  const noLongerRequired = stringArray(base.required).filter(
    (key) => !stringArray(head.required).includes(key),
  );
  if (noLongerRequired.length > 0) {
    reasons.push(`${label}: no longer requires ${noLongerRequired.join(", ")}`);
  }

  if (base.additionalProperties === false && head.additionalProperties !== false) {
    reasons.push(`${label}: additionalProperties opened up`);
  }

  const baseEnum = stringArray(base.enum);
  if (baseEnum.length > 0 && stringArray(head.enum).some((value) => !baseEnum.includes(value))) {
    reasons.push(`${label}: enum widened`);
  }

  for (const keyword of ["maximum", "maxLength"] as const) {
    const before = base[keyword];
    const after = head[keyword];
    if (
      typeof before === "number" &&
      (after === undefined || (typeof after === "number" && after > before))
    ) {
      reasons.push(`${label}: ${keyword} raised (${before} → ${after ?? "unbounded"})`);
    }
  }
  for (const keyword of ["minimum", "minLength"] as const) {
    const before = base[keyword];
    const after = head[keyword];
    if (
      typeof before === "number" &&
      (after === undefined || (typeof after === "number" && after < before))
    ) {
      reasons.push(`${label}: ${keyword} lowered (${before} → ${after ?? "unbounded"})`);
    }
  }

  const baseProperties = asRecord(base.properties);
  for (const [key, headSchema] of Object.entries(asRecord(head.properties))) {
    const baseSchema = baseProperties[key];
    if (baseSchema) {
      reasons.push(
        ...schemaWidenings(asRecord(baseSchema), asRecord(headSchema), `${label}.${key}`),
      );
    }
  }

  return reasons;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : [];
}

function mcpAuthChangeWeakensGuard(change: FieldChange): boolean {
  const before = stringArray(change.from);
  const after = stringArray(change.to);
  if (change.field === "requiredScopes") {
    return before.some((scope) => !after.includes(scope));
  }
  if (change.field === "authorizationServers") {
    return after.some((issuer) => !before.includes(issuer));
  }
  return false;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function diffByPath<T extends { path: string }>(
  base: T[],
  head: T[],
  compare: (left: T, right: T) => FieldChange[],
): { added: T[]; changed: ChangedEntry[]; removed: T[] } {
  // The first entry with a path wins, as the router matches.
  const byPath = (entries: T[]) => {
    const map = new Map<string, T>();
    for (const entry of entries) if (!map.has(entry.path)) map.set(entry.path, entry);
    return map;
  };
  const baseByPath = byPath(base);
  const headByPath = byPath(head);

  const added = head.filter((entry) => !baseByPath.has(entry.path));
  const removed = base.filter((entry) => !headByPath.has(entry.path));
  const changed: ChangedEntry[] = [];

  for (const entry of headByPath.values()) {
    const baseEntry = baseByPath.get(entry.path);
    if (!baseEntry) continue;
    const changes = compare(baseEntry, entry);
    if (changes.length > 0) {
      changed.push({ path: entry.path, changes });
    }
  }

  return { added, changed, removed };
}

function collectFieldChanges<T>(
  base: T,
  head: T,
  fields: readonly (keyof T & string)[],
): FieldChange[] {
  const changes: FieldChange[] = [];
  for (const field of fields) {
    const from = base[field] ?? null;
    const to = head[field] ?? null;
    if (JSON.stringify(from) !== JSON.stringify(to)) {
      changes.push({ field, from, to });
    }
  }
  return changes;
}

export interface RouteBudgetInfo {
  gzipBytes: number;
  limitBytes: number;
  ok: boolean;
}

/** Per-route gzip sizes from the last `pracht build`, when budgets are configured. */
export function readRouteBudgets(root: string): Map<string, RouteBudgetInfo> {
  const budgets = new Map<string, RouteBudgetInfo>();
  const reportPath = resolve(root, "dist/server/budget-report.json");
  if (!existsSync(reportPath)) return budgets;

  try {
    const report = JSON.parse(readFileSync(reportPath, "utf-8"));
    for (const result of report.results ?? []) {
      budgets.set(result.path, {
        gzipBytes: result.gzipBytes,
        limitBytes: result.limitBytes,
        ok: result.ok,
      });
    }
  } catch {
    // A malformed report only disables size annotations.
  }
  return budgets;
}

export interface FormatPlanOptions {
  base: string | null;
  budgets?: Map<string, RouteBudgetInfo>;
}

export function formatPlanLines(diff: GraphDiff, options: FormatPlanOptions): string[] {
  const budgets = options.budgets ?? new Map();
  const lines: string[] = [];

  for (const route of diff.addedRoutes) {
    lines.push(
      `+ route ${route.path}  ${describeRoute(route)}${budgetSuffix(budgets, route.path)}`,
    );
  }
  for (const entry of diff.changedRoutes) {
    lines.push(
      `~ route ${entry.path}  ${entry.changes.map(formatFieldChange).join(", ")}${budgetSuffix(budgets, entry.path)}`,
    );
  }
  for (const route of diff.removedRoutes) {
    lines.push(`- route ${route.path}`);
  }
  for (const api of diff.addedApi) {
    lines.push(`+ api   ${api.path}  methods=[${api.methods.join(", ")}]`);
  }
  for (const entry of diff.changedApi) {
    lines.push(`~ api   ${entry.path}  ${entry.changes.map(formatFieldChange).join(", ")}`);
  }
  for (const api of diff.removedApi) {
    lines.push(`- api   ${api.path}`);
  }
  if (diff.mcpEndpointChange) {
    lines.push(formatMcpEndpointChange(diff.mcpEndpointChange));
  }
  if (diff.mcpDestructiveChange) {
    lines.push(formatMcpDestructiveChange(diff.mcpDestructiveChange));
  }
  if (diff.mcpAuthenticationChange) {
    lines.push(formatMcpAuthenticationChange(diff.mcpAuthenticationChange));
  }
  if (diff.accessUnrecorded) {
    lines.push(
      "! access baseline unrecorded — the base snapshot predates access recording, so changes to " +
        "api and notFound middleware, middleware modules, api.requireSameOrigin and agents trust " +
        "settings cannot be shown; refresh the baseline with `pracht plan --write` in its own " +
        "commit first",
    );
  }
  for (const change of diff.mcpAuthChanges) {
    lines.push(
      `${mcpAuthChangeWeakensGuard(change) ? "!" : "~"} mcp oauth ${formatFieldChange(change)}`,
    );
  }
  for (const change of diff.configChanges) {
    lines.push(
      `${configChangeWeakensGuard(change) ? "!" : "~"} config ${formatFieldChange(change)}`,
    );
  }
  if (diff.notFoundChange) {
    lines.push(`${diff.notFoundChange === "added" ? "+" : "-"} notFound`);
  }
  for (const change of diff.middlewareChanges) {
    lines.push(
      change.replaces
        ? `! middleware ${change.entry}  added without [${change.from.map(({ name }) => name).join(", ")}], which removed ${change.replaces.join(", ")} had`
        : `${change.loosened ? "!" : "~"} middleware ${change.entry}  ${formatChain(change.from, change.to)} → ${formatChain(change.to, change.from)}`,
    );
  }
  for (const change of diff.capabilityChanges) {
    lines.push(
      `${capabilityChangeMarker(change)} capability ${change.capability}  ${change.detail}`,
    );
  }
  for (const constraint of diff.addedConstraints) {
    lines.push(`+ constraint ${describeConstraint(constraint)}`);
  }
  for (const constraint of diff.removedConstraints) {
    lines.push(`- constraint ${describeConstraint(constraint)}`);
  }

  return lines;
}

/**
 * Diff-block prefix. `!` marks a widening so it reads as a warning in the
 * rendered diff rather than blending into ordinary additions.
 */
function capabilityChangeMarker(change: CapabilityChange): string {
  if (change.severity === "warn") return "!";
  if (change.kind === "added") return "+";
  if (change.kind === "removed") return "-";
  return "~";
}

/** Names in run order; an entry whose module differs on the other side shows it. */
function formatChain(
  chain: readonly MiddlewareChainEntry[],
  other: readonly MiddlewareChainEntry[],
): string {
  return `[${chain
    .map(({ name, module }) =>
      other.some((entry) => entry.name === name && entry.module !== module)
        ? `${name} (${module})`
        : name,
    )
    .join(", ")}]`;
}

function formatMcpEndpointChange(change: FieldChange): string {
  const from = typeof change.from === "string" ? change.from : null;
  const to = typeof change.to === "string" ? change.to : null;
  if (!from && to) {
    return `! mcp endpoint ${to} enabled — declared MCP capabilities are now reachable by agents`;
  }
  if (from && !to) return `- mcp endpoint ${from} disabled`;
  return `~ mcp endpoint ${from} → ${to}`;
}

function formatMcpDestructiveChange(change: FieldChange): string {
  return change.to === true
    ? "! mcp destructive tools enabled — declared destructive MCP capabilities are now reachable by agents"
    : "- mcp destructive tools disabled";
}

function formatMcpAuthenticationChange(change: FieldChange): string {
  return change.to === true
    ? "+ mcp oauth protection enabled"
    : "! mcp oauth protection disabled — remote MCP endpoint no longer requires bearer tokens";
}

export function formatPlanText(diff: GraphDiff, options: FormatPlanOptions): string {
  const header = options.base
    ? `Pracht plan (base: ${options.base})`
    : "Pracht plan (no baseline snapshot — every entry shows as added)";
  const lines = formatPlanLines(diff, options);

  if (diff.identical) {
    return `${header}\n\nNo app graph changes.`;
  }
  const footer = [
    diff.widensAgentSurface
      ? "This change widens what agents can reach or weakens a guard (! lines)."
      : "",
    diff.accessUnrecorded
      ? "Access changes are unknown: the baseline predates access recording."
      : "",
  ]
    .filter(Boolean)
    .map((line) => `\n\n${line}`)
    .join("");
  return `${header}\n\n${lines.join("\n")}${footer}`;
}

export function formatPlanMarkdown(diff: GraphDiff, options: FormatPlanOptions): string {
  const heading = options.base
    ? `### App graph changes (base: \`${options.base}\`)`
    : "### App graph (no baseline snapshot at the base ref)";

  if (diff.identical) {
    return `${heading}\n\nNo app graph changes.`;
  }

  const lines = formatPlanLines(diff, options);
  const summary = [
    countLabel(diff.addedRoutes.length + diff.addedApi.length, "added"),
    countLabel(diff.changedRoutes.length + diff.changedApi.length, "changed"),
    countLabel(diff.removedRoutes.length + diff.removedApi.length, "removed"),
    countLabel(diff.mcpEndpointChange ? 1 : 0, "MCP endpoint change"),
    countLabel(diff.mcpDestructiveChange ? 1 : 0, "MCP destructive-mode change"),
    countLabel(diff.mcpAuthenticationChange ? 1 : 0, "MCP authentication change"),
    countLabel(diff.mcpAuthChanges.length, "MCP OAuth policy change"),
    countLabel(diff.configChanges.length, "access config change"),
    countLabel(diff.middlewareChanges.length, "middleware chain change"),
    countLabel(diff.capabilityChanges.length, "capability change"),
  ]
    .filter(Boolean)
    .join(", ");
  // The one thing in a plan that is a security decision rather than a
  // structural one, so it goes above the diff instead of inside it.
  const warning = diff.widensAgentSurface
    ? "> ⚠️ **This change widens what agents can reach or weakens a guard.**"
    : "";
  const unknown = diff.accessUnrecorded
    ? "> ⚠️ **Access changes are unknown: the baseline predates access recording.**"
    : "";

  return [heading, "", summary ? `${summary}.` : "", warning, unknown, "```diff", ...lines, "```"]
    .filter((line, index) => line !== "" || index === 1)
    .join("\n");
}

function describeRoute(route: AppGraphRoute): string {
  const parts = [`render=${route.render ?? "default"}`];
  if (route.hydration) parts.push(`hydration=${route.hydration}`);
  if (route.streaming) parts.push("streaming=true");
  parts.push(`shell=${route.shell ?? "none"}`);
  parts.push(`middleware=[${route.middleware.join(", ")}]`);
  if (route.capabilities?.length) {
    parts.push(`capabilities=[${route.capabilities.join(", ")}]`);
  }
  if (route.markdown) parts.push("markdown=true");
  if (route.loaderFile) parts.push(`loader=${route.loaderFile}`);
  if (route.revalidate) parts.push(`revalidate=${JSON.stringify(route.revalidate)}`);
  return parts.join("  ");
}

function describeConstraint(constraint: RouteConstraint): string {
  const { kind, pattern, ...rest } = constraint as RouteConstraint & Record<string, unknown>;
  const detail = Object.entries(rest)
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
    .join(" ");
  return `${kind} ${pattern}${detail ? `  ${detail}` : ""}`;
}

function formatFieldChange(change: FieldChange): string {
  return `${change.field}: ${formatValue(change.from)} → ${formatValue(change.to)}`;
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return "none";
  if (Array.isArray(value)) {
    return `[${value
      .map((entry) => (entry && typeof entry === "object" ? JSON.stringify(entry) : String(entry)))
      .join(", ")}]`;
  }
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function budgetSuffix(budgets: Map<string, RouteBudgetInfo>, path: string): string {
  const budget = budgets.get(path);
  if (!budget) return "";
  const status = budget.ok ? "" : " ⚠ over budget";
  return `  (${formatBytes(budget.gzipBytes)} gz / ${formatBytes(budget.limitBytes)} limit${status})`;
}

function countLabel(count: number, label: string): string {
  return count > 0 ? `${count} ${label}` : "";
}
