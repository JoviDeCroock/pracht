/**
 * The pracht authoring guide for coding agents, embedded in the CLI so any
 * agent in any pracht app can get the framework's conventions without repo
 * skills: `pracht llms` prints it, `pracht llms --write` writes llms.txt,
 * and the MCP server exposes it via the `get_docs` tool. The full docs pages
 * ship alongside it (see docs.ts); the guide points agents at them.
 */
export const AUTHORING_GUIDE = `# Pracht — authoring guide for coding agents

Pracht is a full-stack Preact framework on Vite. Per-route render modes
(spa | ssr | ssg | isg), optional islands hydration, explicit routing, and
adapters for Node, Cloudflare Workers, Netlify, and Vercel.

**Docs for your installed version:** \`pracht docs <topic>\` prints a page of the
pracht docs bundled with this CLI release (or read \`node_modules/@pracht/cli/docs/\`).
\`pracht docs\` lists the pages; \`pracht docs --search <query>\` finds sections.
They match the installed \`@pracht/cli\`; other \`@pracht/*\` packages can release
in between, so when a page seems out of date, check https://pracht.resynapse.dev/docs.

## Golden rules

1. **Scaffold, don't free-hand.** Use \`pracht generate route|shell|middleware|api|capability\`
   (or the MCP generate_* tools) to create files — the wiring is machine-made
   and canonical. Then edit only component and loader bodies.
2. **Verify before you finish.** \`pracht verify\` runs deterministic checks:
   manifest wiring, env leaks, budgets, declared constraints, and app-graph
   snapshot freshness. It must pass. \`pracht verify --changed\` is the fast loop.
3. **Keep the graph snapshot fresh.** If the app commits \`.pracht/app-graph.json\`,
   run \`pracht plan --write\` after changing routes and commit the result.
   \`pracht plan\` shows reviewers an intent-level diff of your change.
4. **Server code stays server-side.** Loaders and middleware run on the server.
   Never import browser-only APIs there; never return non-serializable loader data.
5. **Env safety.** Client-visible env vars must be prefixed \`PRACHT_PUBLIC_\`.
   Use the typed \`serverEnv\`/\`publicEnv\` helpers; builds fail on leaks.
6. **Load page data in the loader.** What a page needs to render comes from its
   route \`loader\` (shared layout data from the shell \`loader\`), never from a
   \`useEffect\` or a fetch during render: navigation and prefetch request loader
   data and the route's code together. In a loader, \`await\` a real prerequisite,
   then \`Promise.all\` the calls that do not depend on each other. Authorize in
   middleware, which finishes before any loader starts. \`defer()\` only what the
   page can render without, and read it with \`use()\` under \`<Suspense>\`.

7. **Choose one handler for a write.** An HTTP-exposed capability gives a
   form and a typed client the same endpoint. Use an API route when you need
   a particular HTTP contract, such as a webhook or CSV download. Static
   exports need an external service for writes.

## Project layout (manifest apps)

- \`src/routes.ts\` — the app manifest: \`defineApp({ root, shells, middleware, routes, notFound, constraints })\`.
  Every route's shell, middleware, render mode, and revalidation policy is declared here.
  \`notFound\` names the page rendered with a 404 status when nothing matches — it is
  not a route, so never add a catch-all \`route("/*", ...)\` for that purpose.
  \`root\` names an optional module rendered above every shell and never remounted
  (\`setup\`, \`Root\`, \`dehydrate\`, \`hydrate\`), for client infrastructure such as
  \`@pracht/query\`; everything but \`dehydrate\` ships to the browser, and loaders
  read its state as \`args.root\`.
- \`src/routes/\` — route modules: \`Component\`, optional \`loader\`, \`head\`, \`ErrorBoundary\`, \`getStaticPaths\`.
- \`src/shells/\` — named layout wrappers (\`Shell\`, optional \`loader\` read with \`useShellData()\`, \`head\`, \`Loading\`).
- \`src/middleware/\` — server middleware: \`export const middleware: MiddlewareFn\`.
- \`src/server/\` — optional separate loader files wired via \`route(path, { component, loader })\`.
- \`src/api/\` — file-based API endpoints exporting HTTP method handlers (\`GET\`, \`POST\`, ...).
- \`src/islands/\` — islands components for routes with \`hydration: "islands"\`.
- \`src/server-islands/\` — server islands: a default-export component plus optional
  \`loader\` rendered per request (visitor cookies, the rendering page's middleware
  context) inside cached SSG/ISG pages; SSR renders them inline. Import them statically
  from the route or shell. Server island props are untrusted input.
- \`src/capabilities/\` — typed application operations (see below).
- \`src/service-worker.ts\` — optional service worker. \`pracht build\` bundles it to
  \`/service-worker.js\` and every page registers it; \`serveOffline(manifest)\` from
  \`@pracht/core/service-worker\` with \`virtual:pracht/service-worker\` precaches the
  build and keeps prerendered pages for offline use. Not run by \`pracht dev\`.

Pages-router apps replace the manifest with \`src/pages/\` file routing
(\`export const RENDER_MODE = "ssg"\` in the page file). Pages ISG also requires
\`export const REVALIDATE = 3600\`; it supports time policies only and fails
build/doctor/verify when the policy is missing or misplaced, including on
\`_app\` or \`404\`. Fenced Markdown/MDX examples are ignored. With a serverful
adapter, middleware is a single root-level \`src/pages/_middleware.ts\`
(\`export const middleware: MiddlewareFn\`) applied to every page route — nested
or per-route middleware is not supported, and API routes are not wrapped. Pure
static exports have no request runtime and cannot use middleware. Shells are
\`_app.tsx\` per directory (\`pages\`, \`pages:blog\`, …); the nearest one replaces
its parent. The app root is a root-level \`src/pages/_root.tsx\`. Capabilities are every module in \`src/capabilities/\`, each naming
itself with \`defineCapability({ name })\` or taking its file stem (the name must
map back to the file with dots as hyphens). \`agents\` and \`constraints\` are
named exports of \`src/pages/_app.config.ts\`. **Still manifest-only: per-route
middleware and shell assignment, \`defineApp({ api })\` (the only seam in front
of capability HTTP endpoints and \`/mcp\`), \`group({ pathPrefix })\`, explicit
route ids, per-route \`prefetch\`/\`speculation\`/\`loaderCache\`/\`markdown\`,
\`viewTransitions\`, and webhook ISG.** Eject with \`generateRoutesFile\` for
those.

## Route example

\`\`\`ts
route("/pricing", () => import("./routes/pricing.tsx"), {
  render: "isg",
  revalidate: timeRevalidate(3600),
  shell: "public",
})
\`\`\`

## Capabilities (the agent surface)

A capability is one typed application operation — JSON Schema input/output, an
effect class, optional named middleware, a server-only \`run()\` — that pracht
projects to several surfaces from one contract: direct server calls
(\`invokeCapability\`), a generated HTTP endpoint, a WebMCP page tool, a remote
MCP tool, and the human UI via \`<Form capability>\`. Use one whenever an
operation should be callable by both a person and an agent; keep file uploads
and non-JSON payloads in API routes.

**Install the package first** — capability modules import it and it is not part
of the default scaffold. Add \`@pracht/capabilities\` to the app's dependencies
with the package manager the app already uses (its lockfile says which).

\`\`\`ts
// src/capabilities/notes-search.ts
import { defineCapability, type CapabilityRunArgs } from "@pracht/capabilities";

export default defineCapability({
  title: "Search notes",
  description: "Find notes whose title or body matches the query.",
  input: {
    type: "object",
    properties: { query: { type: "string", minLength: 1 } },
    required: ["query"],
    additionalProperties: false,
  },
  output: {
    type: "object",
    properties: { notes: { type: "array", items: { type: "object" } } },
    required: ["notes"],
  },
  effect: "read",                       // read | write | destructive
  expose: { http: true, webmcp: true }, // omit \`expose\` to keep it private
  async run({ input }: CapabilityRunArgs<{ query: string }>) {
    return { notes: await searchNotes(input.query) };
  },
});
\`\`\`

\`pracht generate capability --name notes.search --effect read --expose http,webmcp\`
writes this skeleton and registers it for you.

Register it in the manifest, like shells and middleware. WebMCP exposure only
makes a tool eligible; activate it on the routes where an in-page agent should
see it:

\`\`\`ts
defineApp({
  capabilities: { "notes.search": "./capabilities/notes-search.ts" },
  routes: [route("/notes", "./routes/notes.tsx", { capabilities: ["notes.search"] })],
})
\`\`\`

Pages apps auto-register \`src/capabilities/\`; each page activates its tools
with an inline \`export const CAPABILITIES = ["notes.search"]\`. Initial hydration
uses the matched route's set, and each committed client navigation replaces it.
Group capability lists are additive; \`hydration: "none"\` cannot activate tools.

Rules that are enforced, not advisory:

- **Private by default.** No \`expose\` means no network surface at all.
- **\`effect\` is a security classification.** \`destructive\` (delete, publish,
  pay, send, change access) may use \`expose.http\` and \`expose.mcp\`, is gated
  by a prepare/commit confirmation flow, and needs
  \`PRACHT_CONFIRMATION_SECRET\` in the deployed environment. \`expose.webmcp\`
  is an error. Serving it over remote MCP additionally needs
  \`agents: { mcp: { destructive: true } }\` and a registered approval store
  (\`setCapabilityApprovalStore()\`), or the endpoint fails closed.
  Never downgrade an effect class to make a call easier — that is a policy
  change a human must approve.
- **\`expose\` and \`effect\` must be inline literals.** They define the browser
  endpoint table, so imported constants and spreads fail the build. \`input\`
  and \`output\` may be imported Standard Schema validators when they also
  implement Standard JSON Schema (Zod 4 does); pracht derives the JSON contract
  server-side and never bundles the validator into WebMCP.
- **Exposed capabilities need a full contract** — description, input schema,
  output schema, effect — or \`pracht verify\` fails.
- **WebMCP tools are route-scoped.** \`pracht verify\` rejects a route tool that
  is unknown or lacks \`expose.webmcp\`; it warns when an eligible tool is never
  activated. Inspect routes and capabilities to see both sides of the mapping.
- **Schemas are a JSON Schema subset.** \`oneOf\`/\`anyOf\`/\`allOf\`/\`$ref\`/
  \`pattern\`/\`format\` are rejected at definition time.
- Remote MCP additionally needs \`defineApp({ agents: { mcp: {} } })\`, and both
  schemas rooted at \`{ type: "object" }\`. Dotted names become underscored tool
  names (\`notes.search\` → \`notes_search\`).

Call sites: \`invokeCapability(name, input, args)\` from loaders/API routes/
middleware; \`callCapability\` / \`useCapability\` / the generated \`capabilities\`
client from \`virtual:pracht/capabilities\` in the browser; \`<Form capability>\`
for the human path (it revalidates route data after a successful non-read
call). Never import a capability module from client code — that is a build
error, because it would bundle \`run()\` and its server dependencies.

Inspect with \`pracht inspect capabilities --json\`; its top-level
\`mcpEndpoint\`, \`mcpDestructive\`, \`mcpRuntimeStatus\`, and
\`mcpUnavailableReasons\` fields distinguish declared exposure from a tool the configured
endpoint can currently serve. A graph-only \`unverified\` status means setup may live in the
adapter server entry, which inspection deliberately does not evaluate; \`blocked\` means a
configured runtime module such as the OAuth verifier is authoritatively unusable. Test scripted agent flows
with \`pracht eval\` (scenario files in \`evals/*.eval.json\`, \`--start\` boots the
app itself). A scenario runs against the HTTP projection by default, or against
the app's remote MCP endpoint with scenario-level \`"transport": "mcp"\` — write
one of those for anything with \`expose.mcp\`. A known-safe WebMCP scenario uses
\`"transport": "webmcp"\` plus \`"webmcpRoute"\`; run \`pracht verify webmcp\`
to compare the live browser registry with the route graph before invoking it.

## Constraints (invariants reviewers rely on)

\`defineApp({ constraints: [...] })\` declares invariants that \`pracht verify\` enforces:

\`\`\`ts
constraints: [
  requireMiddleware("/app/**", "auth"),
  requireShell("/app/**", "app"),
  forbidRenderMode("/app/**", "ssg", "isg"),
  requireHead("**"),
]
\`\`\`

Never delete or weaken a constraint to make verification pass — that is a
policy change a human must approve.

## Commands

- \`pracht dev\` — dev server with HMR; \`/_pracht\` shows the resolved graph (JSON at \`/_pracht.json\`).
- \`pracht build [--analyze]\` — production build; \`--analyze\` reports per-route client JS; budgets fail the build.
- \`pracht inspect [routes|api|capabilities|build] --json\` — resolved app graph as JSON. Prefer this over globbing \`src/\`.
- \`pracht verify [--changed] [--json]\` — deterministic framework checks; must pass before committing.
- \`pracht verify webmcp [--url] [--start "<cmd>"] [--browser <path>]\` — launch compatible Chrome and compare native route-scoped page tools with the resolved graph; add \`--scenario\` only for explicit safe invocation proof.
- \`pracht plan [--base ref] [--markdown]\` — semantic app-graph diff vs a git ref; \`--write\` refreshes \`.pracht/app-graph.json\`.
- \`pracht report [--base ref]\` — PR-ready markdown: graph diff + verification + budgets. Use it as the factual half of a PR description.
- \`pracht generate route|shell|middleware|api|capability\` — canonical scaffolding; \`generate route\` also emits a Playwright smoke test when the app has an e2e setup.
- \`pracht typegen\` — typed route ids/params for \`<Link>\`, \`href()\`, \`useNavigate()\`.
- \`pracht eval [files] [--url] [--start "<cmd>"] [--browser <path>]\` — run scripted agent-task scenarios over HTTP, remote MCP, or native WebMCP; exits 1 on any failed expectation.
- \`pracht doctor\` — app wiring diagnostics.
- \`pracht docs [topic] [--search <query>]\` — the pracht docs for the installed version, offline.
- \`pracht dev-mcp\` — this CLI as an authoring MCP server (inspect/verify/generate/docs tools; \`--skills\` also serves the pracht skills).
  Not your app's own remote MCP endpoint, which serves capabilities to end-user agents.
  Its \`get_runtime_diagnostics({ url })\` tool reads recent server request errors and capability traffic from the app's loopback dev server. Request the failing route first; errors are retained history, so retry the route after fixing it. Use browser tools for client errors.

## Finishing a change

1. \`pracht verify\` passes (and \`pracht build\` if budgets or prerendering are affected).
2. \`pracht plan --write\` if routes/API/capabilities/constraints or agent projection settings changed; commit the snapshot.
3. Run the app's tests (Playwright e2e if present).
4. Base the PR description on \`pracht report\` output; add the human "why" yourself.
`;
