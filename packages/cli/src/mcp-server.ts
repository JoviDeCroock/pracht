import { resolve } from "node:path";

import { AUTHORING_GUIDE } from "./authoring-guide.js";
import { loadBundledSkills } from "./bundled-skills.js";
import { McpToolServer, type CallToolResult } from "./mcp-tool-server.js";
import {
  arrayOf,
  boolean,
  integer,
  oneOf,
  optional,
  required,
  string,
} from "./mcp-input-schema.js";
import { VERSION } from "./constants.js";
import {
  extractDocsSection,
  loadDocsIndex,
  matchDocsTopic,
  readDocsPage,
  searchDocs,
} from "./docs.js";
import { readProjectConfig } from "./project.js";
import { readRuntimeDiagnostics } from "./runtime-diagnostics.js";
import { runDoctor, runVerification } from "./verification.js";
import {
  generateApi,
  generateCapability,
  generateMiddleware,
  generateRoute,
  generateShell,
} from "./commands/generate.js";
import { runInspect } from "./commands/inspect.js";
import {
  DEFAULT_CAPABILITIES_OUT,
  DEFAULT_DECLARATION_OUT,
  DEFAULT_RUNTIME_OUT,
  runTypegen,
} from "./commands/typegen.js";
import { findEvalFiles, parseScenario, runScenario } from "./eval-runner.js";
import { DEFAULT_BASE_REF, runPlan } from "./commands/plan.js";
import { runReport } from "./commands/report.js";

const cwdInput = {
  cwd: optional(
    string(),
    "Absolute path to the pracht app root. Defaults to the server's working directory.",
  ),
};

export interface PrachtMcpServerOptions {
  /** Directory of the bundled docs pages; defaults to the package's `docs/`. */
  docsDir?: string;
  /**
   * Serve the bundled skills over the MCP skills extension. Off by default,
   * because a client that supports skills keeps every served skill's
   * description in context for the whole session.
   */
  skills?: boolean;
  /** Directory of the bundled skills; defaults to the package's `skills/`. */
  skillsDir?: string;
}

export function createPrachtMcpServer({
  docsDir,
  skills = false,
  skillsDir,
}: PrachtMcpServerOptions = {}): McpToolServer {
  const server = new McpToolServer({
    name: "pracht",
    version: VERSION,
  });
  if (skills) server.registerSkills(loadBundledSkills(skillsDir));

  server.registerTool(
    "inspect_routes",
    {
      description:
        "Inspect the resolved page-route graph of a pracht app: path, id, render mode, hydration mode, streaming mode, prefetch strategy, speculation rules, shell, middleware, loader file. Same payload as `pracht inspect routes --json`.",
      inputSchema: { ...cwdInput },
    },
    guard(({ cwd }) => runInspect(resolveCwd(cwd), { target: "routes" })),
  );

  server.registerTool(
    "inspect_api",
    {
      description:
        "Inspect the resolved API routes of a pracht app: endpoint path, source file, exported HTTP methods, and whether the module exports a default catch-all handler (`hasDefaultHandler`). Same payload as `pracht inspect api --json`.",
      inputSchema: { ...cwdInput },
    },
    guard(({ cwd }) => runInspect(resolveCwd(cwd), { target: "api" })),
  );

  server.registerTool(
    "inspect_capabilities",
    {
      description:
        "Inspect the registered capabilities of a pracht app: name, effect class, exposure transports (http/mcp/webmcp), HTTP path, middleware, source file, plus the configured MCP endpoint, destructive opt-in, and runtime unavailability reasons. Same payload as `pracht inspect capabilities --json`.",
      inputSchema: { ...cwdInput },
    },
    guard(({ cwd }) => runInspect(resolveCwd(cwd), { target: "capabilities" })),
  );

  server.registerTool(
    "inspect_agents",
    {
      description:
        "Summarize the configured agent surface of a pracht app: Web Bot Auth policy and keys, the destructive-confirmation mode, the remote MCP endpoint, whether llms.txt is generated, and which capabilities are exposed on which transports. Same payload as `pracht inspect agents --json`.",
      inputSchema: { ...cwdInput },
    },
    guard(({ cwd }) => runInspect(resolveCwd(cwd), { target: "agents" })),
  );

  server.registerTool(
    "inspect_build",
    {
      description:
        "Inspect build metadata of a pracht app: adapter target, client entry URL, CSS/JS manifests. Requires a prior `pracht build`. Same payload as `pracht inspect build --json`.",
      inputSchema: { ...cwdInput },
    },
    guard(({ cwd }) => runInspect(resolveCwd(cwd), { target: "build" })),
  );

  server.registerTool(
    "get_runtime_diagnostics",
    {
      description:
        "Read recent server request errors (including request-time SSR compilation failures) and capability traffic from a running local pracht dev server, without a WebMCP browser. Errors are retained history, not current error state; visit the failing route first and retry it after fixing. Does not collect browser errors or console logs. Requires the app's loopback URL and a current @pracht/vite-plugin; unavailable on adapter-owned dev servers.",
      inputSchema: {
        ...cwdInput,
        url: required(
          string(),
          "Loopback URL printed by pracht dev, including the Vite base if configured, e.g. http://localhost:3000/ or http://127.0.0.1:3000/app/.",
        ),
        limit: optional(
          integer({ minimum: 1, maximum: 50 }),
          "Maximum recent errors and capability events to return (default 20 each).",
        ),
      },
    },
    guard(({ cwd, limit, url }) => readRuntimeDiagnostics({ root: resolveCwd(cwd), limit, url })),
  );

  server.registerTool(
    "doctor",
    {
      description:
        "Validate pracht app wiring (config, manifest references, adapter dependency). Same payload as `pracht doctor --json`.",
      inputSchema: { ...cwdInput },
    },
    guard(({ cwd }) => runDoctor(resolveCwd(cwd))),
  );

  server.registerTool(
    "verify",
    {
      description:
        "Run fast framework-aware verification checks on a pracht app. Same payload as `pracht verify --json`.",
      inputSchema: {
        ...cwdInput,
        changed: optional(
          boolean(),
          "Only check files changed according to git (maps to --changed).",
        ),
      },
    },
    guard(({ changed, cwd }) => runVerification(resolveCwd(cwd), { changed: Boolean(changed) })),
  );

  server.registerTool(
    "plan",
    {
      description:
        "Semantic app-graph diff against a base git ref: routes/API/capabilities/constraints added, removed, and changed, per-entry-point middleware chain and agent trust config changes, plus `widensAgentSurface` when a change widened the agent-reachable surface or weakened a guard (and `accessUnrecorded` when the baseline predates access recording). Same payload as `pracht plan --json`. Set write=true to refresh the committed .pracht/app-graph.json snapshot instead.",
      inputSchema: {
        ...cwdInput,
        base: optional(string(), "Base git ref to diff against (defaults to origin/main)."),
        write: optional(
          boolean(),
          "Write the current app graph to .pracht/app-graph.json instead of diffing.",
        ),
      },
    },
    guard(({ base, cwd, write }) =>
      runPlan(resolveCwd(cwd), {
        base: base ?? DEFAULT_BASE_REF,
        baseExplicit: base !== undefined,
        write: Boolean(write),
      }),
    ),
  );

  server.registerTool(
    "report",
    {
      description:
        "PR-ready markdown report assembled from machine truth: app-graph diff, `pracht verify` results, and client JS budgets. Use it as the factual half of a PR description.",
      inputSchema: {
        ...cwdInput,
        base: optional(string(), "Base git ref to diff against (defaults to origin/main)."),
      },
    },
    guardText(({ base, cwd }) =>
      runReport(resolveCwd(cwd), {
        base: base ?? DEFAULT_BASE_REF,
        baseExplicit: base !== undefined,
      }),
    ),
  );

  server.registerTool(
    "typegen",
    {
      description:
        "Regenerate typed routes, href helpers, and capability types (src/pracht.d.ts, src/pracht-routes.ts, src/pracht-capabilities.d.ts). Run this after adding, removing, or renaming routes or capabilities. `check: true` reports staleness without writing. A non-empty `unreadableCapabilities` in the result means those capabilities' input and output types are `unknown` because their module could not be loaded.",
      inputSchema: {
        ...cwdInput,
        check: optional(
          boolean(),
          "Report whether generated files are up to date instead of writing them.",
        ),
      },
    },
    guardText(async ({ check, cwd }) => {
      const result = await runTypegen({
        capabilitiesOut: DEFAULT_CAPABILITIES_OUT,
        check: Boolean(check),
        declarationOut: DEFAULT_DECLARATION_OUT,
        root: resolveCwd(cwd),
        runtimeOut: DEFAULT_RUNTIME_OUT,
      });
      return JSON.stringify(result, null, 2);
    }),
  );

  server.registerTool(
    "eval",
    {
      description:
        'Run scripted agent-task scenarios (evals/**/*.eval.json) against an already-running app\'s agent surface — the capability HTTP projection, or the remote MCP endpoint when the scenario sets "transport": "mcp". Start the app yourself first and pass its base URL. Reports each step\'s outcome and whether the scenario passed.',
      inputSchema: {
        ...cwdInput,
        url: required(string(), "Base URL of the running app, e.g. http://localhost:3000."),
        files: optional(arrayOf(string()), "Scenario files. Defaults to evals/**/*.eval.json."),
      },
    },
    guardText(async ({ cwd, files, url }) => {
      const root = resolveCwd(cwd);
      const scenarioFiles = findEvalFiles(root, files ?? []);
      if (scenarioFiles.length === 0) {
        throw new Error(
          "No evals/**/*.eval.json scenario files found. Pass `files` explicitly to run specific scenarios.",
        );
      }
      // Per file, like the CLI: a malformed scenario used to throw out of the
      // loop, discarding every scenario that had already passed and reporting
      // a bare parse message with no filename.
      const results = [];
      for (const file of scenarioFiles) {
        try {
          results.push(await runScenario(parseScenario(file), file, { baseUrl: url }));
        } catch (error) {
          results.push({
            file,
            name: file,
            transport: "http" as const,
            ok: false,
            steps: [],
            error: `could not load scenario: ${error instanceof Error ? error.message : String(error)}`,
          });
        }
      }
      return JSON.stringify(
        { ok: results.every((result) => result.ok), scenarios: results },
        null,
        2,
      );
    }),
  );

  server.registerTool(
    "get_docs",
    {
      description:
        "Without `topic`: the pracht authoring guide for coding agents (project layout, conventions, constraints, and the commands to run before finishing a change) — read it before authoring pracht app code. With `topic`: that page of the pracht docs bundled with the installed CLI, so it matches the app's pracht version. Find topics with list_docs or search_docs.",
      inputSchema: {
        topic: optional(
          string(),
          "Docs page slug or title, e.g. routing, data-loading, recipes-auth. Append #section to read one section, e.g. routing#route-manifest.",
        ),
      },
    },
    guardText(({ topic }) => {
      if (topic === undefined || topic.trim() === "") return AUTHORING_GUIDE;
      const match = matchDocsTopic(loadDocsIndex(docsDir), topic, { surface: "mcp" });
      if (!match.ok) throw new Error(match.message);
      const markdown = readDocsPage(match.page, docsDir);
      if (!match.anchor) return markdown;
      const section = extractDocsSection(markdown, match.anchor);
      if (!section.ok) throw new Error(`${match.page.slug}: ${section.message}`);
      return section.markdown;
    }),
  );

  server.registerTool(
    "list_docs",
    {
      description:
        "List the pracht docs pages bundled with the installed CLI: slug, title, one-line summary, section, and public URL. Read one with get_docs({ topic }). Same payload as `pracht docs --json`.",
      inputSchema: {},
    },
    guard(() => {
      const index = loadDocsIndex(docsDir);
      return { version: VERSION, site: index.site, pages: index.pages };
    }),
  );

  server.registerTool(
    "search_docs",
    {
      description:
        "Keyword search over the pracht docs bundled with the installed CLI. Returns the best-matching sections (slug, heading, anchor, snippet); read one with get_docs({ topic: `<slug>#<anchor>` }). Same payload as `pracht docs --search <query> --json`.",
      inputSchema: {
        query: required(
          string(),
          "Keywords, e.g. `loader revalidate`; sections matching more of them rank first.",
        ),
        limit: optional(integer({ minimum: 1, maximum: 50 }), "Maximum results (default 10)."),
      },
    },
    guard(({ limit, query }) => ({ query, results: searchDocs(query, { dir: docsDir, limit }) })),
  );

  server.registerTool(
    "generate_route",
    {
      description:
        "Scaffold a pracht route module and wire it into the app (manifest apps update src/routes.ts; pages apps create the page file). Returns the files created and updated.",
      inputSchema: {
        ...cwdInput,
        path: required(string(), "Route path, e.g. /dashboard or /blog/:slug"),
        render: optional(oneOf(["spa", "ssr", "ssg", "isg"]), "Render mode (defaults to ssr)."),
        shell: optional(string(), "Registered shell name (manifest apps only)."),
        middleware: optional(
          arrayOf(string()),
          "Registered middleware names (manifest apps only).",
        ),
        loader: optional(boolean(), "Include a loader export."),
        errorBoundary: optional(boolean(), "Include an error boundary export."),
        staticPaths: optional(boolean(), "Include a getStaticPaths export."),
        title: optional(string(), "Page title used in the head export."),
        revalidate: optional(
          integer({ exclusiveMinimum: 0 }),
          "ISG revalidation window in seconds (isg render mode only).",
        ),
        test: optional(
          boolean(),
          "Emit a Playwright smoke test in e2e/ (defaults to on when the app has a Playwright setup).",
        ),
      },
    },
    guard((input) => {
      const project = readProjectConfig(resolveCwd(input.cwd));
      return generateRoute(
        {
          "error-boundary": input.errorBoundary,
          loader: input.loader,
          middleware: input.middleware?.join(","),
          path: input.path,
          render: input.render,
          revalidate: input.revalidate === undefined ? undefined : String(input.revalidate),
          shell: input.shell,
          "static-paths": input.staticPaths,
          test: input.test,
          title: input.title,
        },
        project,
      );
    }),
  );

  server.registerTool(
    "generate_shell",
    {
      description:
        "Scaffold a pracht shell component and register it in the app manifest (manifest apps only). Returns the files created and updated.",
      inputSchema: {
        ...cwdInput,
        name: required(string(), "Shell name, e.g. app or public"),
        loader: optional(boolean(), "Include a shell loader whose data useShellData() reads."),
      },
    },
    guard(({ cwd, name, loader }) => {
      const root = resolveCwd(cwd);
      return generateShell(name, readProjectConfig(root), { loader });
    }),
  );

  server.registerTool(
    "generate_middleware",
    {
      description:
        "Scaffold a pracht middleware function and register it in the app manifest (manifest apps), or scaffold the root src/pages/_middleware.ts applied to every page route (pages apps using a serverful adapter; name must be `_middleware`). Pure static exports have no request runtime and cannot use middleware. Returns the files created and updated.",
      inputSchema: {
        ...cwdInput,
        name: required(string(), "Middleware name, e.g. auth (manifest) or _middleware (pages)"),
      },
    },
    guard(({ cwd, name }) => {
      const root = resolveCwd(cwd);
      return generateMiddleware(name, readProjectConfig(root));
    }),
  );

  server.registerTool(
    "generate_capability",
    {
      description:
        "Scaffold a capability module (a typed operation callable from server code, HTTP, WebMCP, and remote MCP). Manifest apps get a `capabilities` registry entry; pages apps auto-discover `src/capabilities/`, so the module declares its own `name` instead. Keeps `expose`/`effect`/`input` as inline literals, which the browser projection's static analysis requires. Then edit the schemas and run() body.",
      inputSchema: {
        ...cwdInput,
        name: required(string(), "Dot-separated capability name, e.g. notes.search"),
        effect: optional(
          oneOf(["read", "write", "destructive"]),
          "Effect class (defaults to read). `destructive` is confirmation-gated and may be exposed over http and mcp, never webmcp.",
        ),
        expose: optional(
          arrayOf(oneOf(["http", "webmcp", "mcp"])),
          "Transports to expose. Omit to keep the capability private.",
        ),
        title: optional(string(), "Human-readable title."),
        description: optional(
          string(),
          "Contract description — the text an agent reads to decide whether to call the tool. Required whenever `expose` is set.",
        ),
      },
    },
    guard(({ cwd, description, effect, expose, name, title }) =>
      generateCapability(
        { description, effect, expose: expose?.join(","), name, title },
        readProjectConfig(resolveCwd(cwd)),
      ),
    ),
  );

  server.registerTool(
    "generate_api",
    {
      description:
        "Scaffold a pracht API route with typed HTTP method handlers. Returns the files created and updated.",
      inputSchema: {
        ...cwdInput,
        path: required(string(), "API endpoint path, e.g. /health or /users/:id"),
        methods: optional(
          arrayOf(string()),
          'HTTP methods to scaffold, e.g. ["GET", "POST"] (defaults to GET).',
        ),
      },
    },
    guard(({ cwd, methods, path }) => {
      const project = readProjectConfig(resolveCwd(cwd));
      return generateApi({ methods: methods?.join(","), path }, project);
    }),
  );

  return server;
}

function resolveCwd(cwd: string | undefined): string {
  return resolve(cwd ?? process.cwd());
}

function guard<Input>(
  handler: (input: Input) => Promise<unknown> | unknown,
): (input: Input) => Promise<CallToolResult> {
  return async (input) => {
    try {
      const result = await handler(input);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        content: [{ type: "text", text: message }],
        isError: true,
      };
    }
  };
}

/** Like guard(), but for handlers that already return display-ready text. */
function guardText<Input>(
  handler: (input: Input) => Promise<string> | string,
): (input: Input) => Promise<CallToolResult> {
  return async (input) => {
    try {
      return {
        content: [{ type: "text", text: await handler(input) }],
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        content: [{ type: "text", text: message }],
        isError: true,
      };
    }
  };
}
