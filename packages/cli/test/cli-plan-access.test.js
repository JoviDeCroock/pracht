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
    confirmation = "token",
    keys = "[]",
    policy = "observe",
    scopes = [],
  },
) {
  writeProjectFile(appDir, "src/middleware/audit.ts", PASS_THROUGH);
  writeProjectFile(appDir, "src/middleware/other.ts", PASS_THROUGH);
  writeProjectFile(
    appDir,
    "src/routes.ts",
    `import { defineApp, route } from "@pracht/core";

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
    auth: () => import(${JSON.stringify(authModule)}),
  },
  routes: [route("/dashboard", () => import("./routes/dashboard.tsx"), { shell: "app" })],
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
  expose: { mcp: ${scopes.length > 0 ? `{ scopes: ${JSON.stringify(scopes)} }` : "true"} },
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
    expect(loosened).toContain(
      "! config middleware.auth: ./middleware/auth.ts → ./middleware/other.ts",
    );
    expect(loosened).toContain("! config api.middleware: [auth, audit] → [audit, auth]");
    expect(loosened).toContain("! config agents.webBotAuth.policy: require → observe");
    expect(loosened).toContain("! capability notes.search  MCP scopes removed: notes:read");
    expect(loosened).toContain("weakens a guard (! lines)");

    const json = JSON.parse(plan(appDir, "--json"));
    expect(json.diff.widensAgentSurface).toBe(true);
    expect(json.diff.accessUnrecorded).toBe(false);
    expect(json.diff.configChanges).toEqual([
      { field: "middleware.auth", from: "./middleware/auth.ts", to: "./middleware/other.ts" },
      { field: "api.middleware", from: ["auth", "audit"], to: ["audit", "auth"] },
      { field: "agents.webBotAuth.policy", from: "require", to: "observe" },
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
    for (const field of ["middlewareModules", "apiMiddleware", "webBotAuth", "confirmationMode"]) {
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
    expect(json.diff).toMatchObject({
      accessUnrecorded: true,
      identical: false,
      widensAgentSurface: true,
    });
    expect(json.staleSnapshot).toBe(true);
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
