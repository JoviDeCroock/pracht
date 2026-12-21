import { afterEach, describe, expect, it } from "vitest";

import {
  cleanupTempDirs,
  createRepoTempDir,
  initializeGitRepo,
  runCli,
  writeInspectableManifestApp,
  writeProjectFile,
} from "./helpers/cli-fixtures.js";

afterEach(cleanupTempDirs);

function writeAccessManifest(appDir, { apiMiddleware, policy, scopes }) {
  writeProjectFile(
    appDir,
    "src/routes.ts",
    `import { defineApp, route } from "@pracht/core";

export const app = defineApp({
  agents: {
    mcp: {},
    webBotAuth: { policy: ${JSON.stringify(policy)} },
  },
  api: { middleware: ${JSON.stringify(apiMiddleware)} },
  capabilities: { "notes.search": () => import("./capabilities/notes-search.ts") },
  shells: { app: () => import("./shells/app.tsx") },
  middleware: { auth: () => import("./middleware/auth.ts") },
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

describe("@pracht/cli plan access-relevant app config", () => {
  it("reports loosened and tightened API middleware, Web Bot Auth policy and MCP tool scopes", () => {
    const appDir = createRepoTempDir("pracht-cli-plan-access-");
    writeInspectableManifestApp(appDir);
    writeAccessManifest(appDir, {
      apiMiddleware: ["auth"],
      policy: "require",
      scopes: ["notes:read"],
    });
    runCli(["plan", "--write"], { cwd: appDir });
    initializeGitRepo(appDir);

    writeAccessManifest(appDir, { apiMiddleware: [], policy: "observe", scopes: [] });
    const loosened = runCli(["plan", "--base", "HEAD"], { cwd: appDir }).stdout;
    expect(loosened).toContain("! config api.middleware: [auth] → []");
    expect(loosened).toContain("! config agents.webBotAuth.policy: require → observe");
    expect(loosened).toContain("! capability notes.search  MCP scopes removed: notes:read");
    expect(loosened).toContain("weakens a guard (! lines)");

    const json = JSON.parse(runCli(["plan", "--base", "HEAD", "--json"], { cwd: appDir }).stdout);
    expect(json.diff.widensAgentSurface).toBe(true);
    expect(json.diff.configChanges).toEqual([
      { field: "api.middleware", from: ["auth"], to: [] },
      { field: "agents.webBotAuth.policy", from: "require", to: "observe" },
    ]);
    expect(json.diff.capabilityChanges).toContainEqual(
      expect.objectContaining({ kind: "mcp-scopes-removed", severity: "warn" }),
    );

    // The reverse edit tightens every guard: reported, but not as a widening.
    runCli(["plan", "--write"], { cwd: appDir });
    initializeGitRepo(appDir);
    writeAccessManifest(appDir, {
      apiMiddleware: ["auth"],
      policy: "require",
      scopes: ["notes:read"],
    });
    const tightened = runCli(["plan", "--base", "HEAD"], { cwd: appDir }).stdout;
    expect(tightened).toContain("~ config api.middleware: [] → [auth]");
    expect(tightened).toContain("~ config agents.webBotAuth.policy: observe → require");
    expect(tightened).toContain("~ capability notes.search  MCP scopes added: notes:read");
    expect(tightened).not.toContain("weakens a guard");
  }, 180_000);
});
