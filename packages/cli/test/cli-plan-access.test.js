import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  cleanupTempDirs,
  createRepoTempDir,
  initializeGitRepo,
  runCli,
  runCliStatus,
  writeInspectableManifestApp,
  writeProjectFile,
} from "./helpers/cli-fixtures.js";

afterEach(cleanupTempDirs);

const PASS_THROUGH = `import type { MiddlewareFn } from "@pracht/core";

export const middleware: MiddlewareFn = async (_args, next) => next();
`;

function writeAccessManifest(
  appDir,
  {
    apiMiddleware = [],
    authModule = "./middleware/auth.ts",
    // The registry entry's source text, when it is not an import of `authModule`.
    authRef,
    capabilityMiddleware = [],
    confirmation = "token",
    // The capability's `expose` source text, when it is not the default MCP exposure.
    expose,
    groupMiddleware = [],
    keys = "[]",
    notFoundMiddleware = [],
    policy = "observe",
    routeMiddleware = [],
    // The `routes` array's source text, when it is not the default group.
    routes,
    scopes = [],
    withNotFound = true,
  },
) {
  writeProjectFile(appDir, "src/middleware/audit.ts", PASS_THROUGH);
  writeProjectFile(appDir, "src/middleware/other.ts", PASS_THROUGH);
  writeProjectFile(
    appDir,
    "src/routes/not-found.tsx",
    "export function Component() {\n  return <main>Not found</main>;\n}\n",
  );
  writeProjectFile(
    appDir,
    "src/routes.ts",
    `import { defineApp, group, route } from "@pracht/core";

export const app = defineApp({
  agents: {
    confirmation: { mode: ${JSON.stringify(confirmation)} },
    mcp: {},
    webBotAuth: { policy: ${JSON.stringify(policy)}, keys: ${keys} },
  },
  api: { middleware: ${JSON.stringify(apiMiddleware)} },
  capabilities: { "notes.search": () => import("./capabilities/notes-search.ts") },
  shells: { app: () => import("./shells/app.tsx") },
  middleware: {
    audit: () => import("./middleware/audit.ts"),
    ${authRef === null ? "" : `auth: ${authRef ?? `() => import(${JSON.stringify(authModule)})`},`}
  },
  ${
    withNotFound
      ? `notFound: {
    component: () => import("./routes/not-found.tsx"),
    middleware: ${JSON.stringify(notFoundMiddleware)},
  },`
      : ""
  }
  routes: [
    ${
      routes ??
      `group({ middleware: ${JSON.stringify(groupMiddleware)} }, [
      route("/dashboard", () => import("./routes/dashboard.tsx"), {
        shell: "app",
        middleware: ${JSON.stringify(routeMiddleware)},
      }),
    ]),`
    }
  ],
});
`,
  );
  writeProjectFile(
    appDir,
    "src/capabilities/notes-search.ts",
    `import { defineCapability } from "@pracht/capabilities";

export default defineCapability({
  title: "Search notes",
  description: "Search notes.",
  effect: "read",
  input: { type: "object", properties: {}, additionalProperties: false },
  output: { type: "object" },
  expose: ${expose ?? `{ mcp: ${scopes.length > 0 ? `{ scopes: ${JSON.stringify(scopes)} }` : "true"} }`},
  middleware: ${JSON.stringify(capabilityMiddleware)},
  run: () => ({}),
});
`,
  );
}

function plan(appDir, ...args) {
  return runCli(["plan", "--base", "HEAD", ...args], { cwd: appDir }).stdout;
}

describe("@pracht/cli plan access-relevant app config", () => {
  it("reports loosened and tightened middleware, Web Bot Auth policy and MCP tool scopes", () => {
    const appDir = createRepoTempDir("pracht-cli-plan-access-");
    writeInspectableManifestApp(appDir);
    const guarded = {
      apiMiddleware: ["auth", "audit"],
      policy: "require",
      scopes: ["notes:read"],
    };
    writeAccessManifest(appDir, guarded);
    runCli(["plan", "--write"], { cwd: appDir });
    initializeGitRepo(appDir);

    // Same names, but `auth` now runs a different module, and after `audit`.
    writeAccessManifest(appDir, {
      apiMiddleware: ["audit", "auth"],
      authModule: "./middleware/other.ts",
    });
    const loosened = plan(appDir);
    const swapped = "[auth (./middleware/auth.ts), audit] → [audit, auth (./middleware/other.ts)]";
    expect(loosened).toContain(`! middleware api  ${swapped}`);
    // The scoped tool was not served without OAuth, so it had no network
    // chain to compare; dropping the scope is what serves it.
    expect(loosened).not.toContain("middleware capability");
    expect(loosened).toContain("! config agents.webBotAuth.policy: require → observe");
    expect(loosened).toContain("! capability notes.search  MCP scopes removed: notes:read");
    expect(loosened).toContain("weakens a guard (! lines)");

    const json = JSON.parse(plan(appDir, "--json"));
    expect(json.diff.widensAgentSurface).toBe(true);
    expect(json.diff.accessUnrecorded).toBe(false);
    expect(json.diff.configChanges).toEqual([
      { field: "agents.webBotAuth.policy", from: "require", to: "observe" },
    ]);
    expect(json.diff.middlewareChanges.map(({ entry, loosened }) => [entry, loosened])).toEqual([
      ["api", true],
    ]);

    // Restoring the policy and the scope tightens: reported, but not as a
    // widening. (A module swap or a reorder is flagged either way round.)
    runCli(["plan", "--write"], { cwd: appDir });
    initializeGitRepo(appDir);
    writeAccessManifest(appDir, {
      ...guarded,
      apiMiddleware: ["audit", "auth"],
      authModule: "./middleware/other.ts",
    });
    const tightened = plan(appDir);
    expect(tightened).toContain("~ config agents.webBotAuth.policy: observe → require");
    expect(tightened).toContain("~ capability notes.search  MCP scopes added: notes:read");
    expect(tightened).not.toContain("weakens a guard");
  }, 180_000);

  it("says it cannot vouch for access changes against a baseline that predates them", () => {
    const appDir = createRepoTempDir("pracht-cli-plan-access-legacy-");
    writeInspectableManifestApp(appDir);
    writeAccessManifest(appDir, {
      apiMiddleware: ["auth"],
      confirmation: "human",
      policy: "require",
    });
    runCli(["plan", "--write"], { cwd: appDir });
    // What the CLI wrote before it recorded access config: format 2, none of it.
    const snapshotPath = join(appDir, ".pracht/app-graph.json");
    const snapshot = JSON.parse(readFileSync(snapshotPath, "utf-8"));
    for (const field of ["middlewareChains", "webBotAuth", "confirmationMode"]) {
      expect(snapshot).toHaveProperty(field);
      delete snapshot[field];
    }
    snapshot.prachtGraphVersion = 2;
    writeFileSync(snapshotPath, `${JSON.stringify(snapshot, null, 2)}\n`);
    initializeGitRepo(appDir);

    writeAccessManifest(appDir, {});
    const text = plan(appDir);
    expect(text).not.toContain("No app graph changes");
    expect(text).toContain("! access baseline unrecorded");
    expect(text).toContain("`pracht plan --write` in its own commit first");

    const json = JSON.parse(plan(appDir, "--json"));
    // Unknown, not widened: nothing here is known to be looser.
    expect(json.diff).toMatchObject({
      accessUnrecorded: true,
      identical: false,
      widensAgentSurface: false,
    });
    expect(text).toContain("Access changes are unknown: the baseline predates access recording.");
    expect(text).not.toContain("weakens a guard");
    expect(json.staleSnapshot).toBe(true);
  }, 180_000);

  it("compares the middleware chain each request entry point runs", () => {
    const appDir = createRepoTempDir("pracht-cli-plan-access-chains-");
    writeInspectableManifestApp(appDir);
    const base = {
      capabilityMiddleware: ["auth"],
      groupMiddleware: ["auth"],
      notFoundMiddleware: ["auth"],
      routeMiddleware: ["audit"],
    };
    writeAccessManifest(appDir, base);
    runCli(["plan", "--write"], { cwd: appDir });
    const snapshot = JSON.parse(readFileSync(join(appDir, ".pracht/app-graph.json"), "utf-8"));
    const auth = { name: "auth", module: "./middleware/auth.ts" };
    const audit = { name: "audit", module: "./middleware/audit.ts" };
    expect(snapshot.middlewareChains).toEqual({
      api: [],
      // Direct invocation, then HTTP or MCP dispatch, which runs `api.middleware` first.
      "capability notes.search": [auth],
      "capability notes.search via network": [auth],
      notFound: [auth],
      // Group middleware runs ahead of the route's own.
      "route /dashboard": [auth, audit],
    });
    initializeGitRepo(appDir);

    // An `api.middleware` entry runs ahead of the capability's own guard;
    // the not-found page loses its guard; the route's guard moves behind
    // `audit` by moving from the group to the route.
    writeAccessManifest(appDir, {
      apiMiddleware: ["audit"],
      capabilityMiddleware: ["auth"],
      routeMiddleware: ["audit", "auth"],
    });
    const text = plan(appDir);
    expect(text).toContain("~ middleware api  [] → [audit]");
    expect(text).toContain(
      "! middleware capability notes.search via network  [auth] → [audit, auth]",
    );
    expect(text).toContain("! middleware notFound  [auth] → []");
    expect(text).toContain("! middleware route /dashboard  [auth, audit] → [audit, auth]");
    expect(text).toContain("weakens a guard (! lines)");

    // Appending after the existing chain is not a loosening.
    writeAccessManifest(appDir, { ...base, notFoundMiddleware: ["auth", "audit"] });
    const appended = plan(appDir);
    expect(appended).toContain("~ middleware notFound  [auth] → [auth, audit]");
    expect(appended).not.toContain("weakens a guard");
  }, 180_000);

  it("compares a capability's direct-invocation chain apart from the network paths it serves", () => {
    const appDir = createRepoTempDir("pracht-cli-plan-access-capability-");
    writeInspectableManifestApp(appDir);
    writeAccessManifest(appDir, { capabilityMiddleware: ["auth"] });
    runCli(["plan", "--write"], { cwd: appDir });
    initializeGitRepo(appDir);

    // `auth` still guards HTTP and MCP dispatch, but not a direct call from a loader.
    writeAccessManifest(appDir, { apiMiddleware: ["auth"] });
    const moved = plan(appDir);
    expect(moved).toContain("~ middleware api  [] → [auth]");
    expect(moved).toContain("! middleware capability notes.search  [auth] → []");
    expect(moved).not.toContain("via network");
    expect(moved).toContain("weakens a guard (! lines)");

    // A scoped tool on an endpoint without OAuth is not served, so API
    // middleware ahead of its guard changes nothing it runs.
    const unserved = { capabilityMiddleware: ["auth"], scopes: ["notes:read"] };
    writeAccessManifest(appDir, unserved);
    runCli(["plan", "--write"], { cwd: appDir });
    initializeGitRepo(appDir);
    writeAccessManifest(appDir, { ...unserved, apiMiddleware: ["audit"] });
    expect(plan(appDir)).not.toContain("weakens a guard");

    // Taking away every network path leaves direct invocation as it was.
    const served = { apiMiddleware: ["audit"], capabilityMiddleware: ["auth"] };
    writeAccessManifest(appDir, served);
    runCli(["plan", "--write"], { cwd: appDir });
    initializeGitRepo(appDir);
    writeAccessManifest(appDir, { ...served, expose: "{}" });
    const unexposed = plan(appDir);
    expect(unexposed).toContain("~ capability notes.search  no longer exposed via mcp");
    expect(unexposed).not.toContain("middleware capability");
    expect(unexposed).not.toContain("weakens a guard");
  }, 180_000);

  it("flags a renamed or moved route that lost a guard the removed route ran", () => {
    const appDir = createRepoTempDir("pracht-cli-plan-access-rename-");
    writeInspectableManifestApp(appDir);
    const teamRoute = (path, middleware = []) =>
      `route(${JSON.stringify(path)}, () => import("./routes/dashboard.tsx"), { middleware: ${JSON.stringify(middleware)} }),`;
    writeAccessManifest(appDir, { routes: teamRoute("/team/:id", ["auth"]) });
    runCli(["plan", "--write"], { cwd: appDir });
    initializeGitRepo(appDir);

    writeAccessManifest(appDir, { routes: teamRoute("/team/:slug") });
    const renamed = plan(appDir);
    expect(renamed).toContain("+ route /team/:slug");
    expect(renamed).toContain("- route /team/:id");
    expect(renamed).toContain(
      "! middleware route /team/:slug  added without [auth], which removed route /team/:id had",
    );
    expect(renamed).toContain("weakens a guard (! lines)");

    writeAccessManifest(appDir, { routes: teamRoute("/newteam/:id") });
    expect(plan(appDir)).toContain(
      "! middleware route /newteam/:id  added without [auth], which removed route /team/:id had",
    );

    // Keeping the guard on the renamed route is quiet.
    writeAccessManifest(appDir, { routes: teamRoute("/team/:slug", ["auth"]) });
    expect(plan(appDir)).not.toContain("weakens a guard");
  }, 180_000);

  it("records the first of two routes with the same path, which the router serves", () => {
    const appDir = createRepoTempDir("pracht-cli-plan-access-duplicate-");
    writeInspectableManifestApp(appDir);
    writeAccessManifest(appDir, { groupMiddleware: ["auth"] });
    runCli(["plan", "--write"], { cwd: appDir });
    initializeGitRepo(appDir);

    // An unguarded `/dashboard` declared ahead of the guarded one shadows it.
    writeAccessManifest(appDir, {
      routes: `route("/dashboard", () => import("./routes/dashboard.tsx")),
    group({ middleware: ["auth"] }, [
      route("/dashboard", () => import("./routes/dashboard.tsx"), { shell: "app" }),
    ]),`,
    });
    const shadowed = plan(appDir);
    expect(shadowed).toContain("! middleware route /dashboard  [auth] → []");
    expect(shadowed).toContain("weakens a guard (! lines)");

    // Deleting the custom not-found page is not a stripped guard.
    writeAccessManifest(appDir, { groupMiddleware: ["auth"], notFoundMiddleware: ["auth"] });
    runCli(["plan", "--write"], { cwd: appDir });
    initializeGitRepo(appDir);
    writeAccessManifest(appDir, { groupMiddleware: ["auth"], withNotFound: false });
    const deleted = plan(appDir);
    expect(deleted).toContain("- notFound");
    expect(deleted).not.toContain("middleware notFound");
    expect(deleted).not.toContain("weakens a guard");
  }, 180_000);

  it("reads a base snapshot larger than 1 MiB instead of treating it as absent", () => {
    const appDir = createRepoTempDir("pracht-cli-plan-access-large-");
    writeInspectableManifestApp(appDir);
    writeAccessManifest(appDir, { groupMiddleware: ["auth"] });
    runCli(["plan", "--write"], { cwd: appDir });
    const snapshotPath = join(appDir, ".pracht/app-graph.json");
    const snapshot = JSON.parse(readFileSync(snapshotPath, "utf-8"));
    // Ignored when read: it only makes the blob larger than `git show`'s default buffer.
    snapshot.padding = "x".repeat(2 * 1024 * 1024);
    writeFileSync(snapshotPath, `${JSON.stringify(snapshot, null, 2)}\n`);
    initializeGitRepo(appDir);

    writeAccessManifest(appDir, {});
    const json = JSON.parse(plan(appDir, "--json"));
    expect(json.baseStatus).toBe("ok");
    expect(json.diff.widensAgentSurface).toBe(true);
    expect(plan(appDir)).toContain("! middleware route /dashboard  [auth] → []");
  }, 180_000);

  it("refuses a middleware chain entry that resolves to no module", () => {
    const appDir = createRepoTempDir("pracht-cli-plan-access-unset-mw-");
    writeInspectableManifestApp(appDir);
    writeAccessManifest(appDir, {
      authRef: "process.env.PRACHT_TEST_UNSET_MIDDLEWARE!",
      groupMiddleware: ["auth"],
    });
    const unset = runCliStatus(["plan", "--write"], { cwd: appDir });
    expect(unset.status).not.toBe(0);
    expect(`${unset.stdout}${unset.stderr}`).toContain(
      "Cannot resolve the middleware chain of route /dashboard: defineApp({ middleware.auth }) is undefined, not a module path.",
    );
    expect(existsSync(join(appDir, ".pracht/app-graph.json"))).toBe(false);

    // A registry entry removed while a chain still runs it is refused too.
    writeAccessManifest(appDir, { authRef: null, notFoundMiddleware: ["auth"] });
    const removed = runCliStatus(["plan", "--write"], { cwd: appDir });
    expect(removed.status).not.toBe(0);
    expect(`${removed.stdout}${removed.stderr}`).toContain(`Unknown middleware "auth"`);
    expect(existsSync(join(appDir, ".pracht/app-graph.json"))).toBe(false);
  }, 180_000);

  it("refuses to record a Web Bot Auth key the verifier could not use", () => {
    const appDir = createRepoTempDir("pracht-cli-plan-access-key-");
    writeInspectableManifestApp(appDir);
    writeAccessManifest(appDir, {
      keys: `[{ x: process.env.PRACHT_TEST_UNSET_AGENT_KEY! }]`,
      policy: "require",
    });
    const result = runCliStatus(["plan", "--write"], { cwd: appDir });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain(
      "defineApp({ agents.webBotAuth.keys[0].x }) must be a 43-character base64url Ed25519 public key, got undefined.",
    );
    expect(existsSync(join(appDir, ".pracht/app-graph.json"))).toBe(false);
  }, 180_000);
});
