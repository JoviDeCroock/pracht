import { parseRouteSegments } from "@pracht/core";

import { quote } from "../utils.js";
import { dynamicParamNames, titleCase } from "./generate-paths.js";

export interface RouteModuleParts {
  includeErrorBoundary: boolean;
  includeLoader: boolean;
  includeStaticPaths: boolean;
  routePath: string;
  title: string;
}

export function buildManifestRouteModuleSource(opts: RouteModuleParts): string {
  const sections = buildRouteModuleSections(opts);

  // Insert head() before the Component export (after loader/getStaticPaths)
  const componentIdx = sections.findIndex((s) => s.startsWith("export function Component"));
  const insertAt = componentIdx === -1 ? sections.length : componentIdx;
  sections.splice(
    insertAt,
    0,
    "export function head() {",
    `  return { title: ${quote(opts.title)} };`,
    "}",
    "",
  );

  return `${sections.join("\n")}\n`;
}

export function buildPagesRouteModuleSource(
  opts: RouteModuleParts & { render: string; revalidateSeconds?: number },
): string {
  const sections = buildRouteModuleSections(opts);

  // Insert RENDER_MODE before the first exported declaration (after imports)
  const firstExportIdx = sections.findIndex((s) => s.startsWith("export"));
  const insertAt = firstExportIdx === -1 ? sections.length : firstExportIdx;
  const policyExports = [`export const RENDER_MODE = ${quote(opts.render)};`];
  if (opts.revalidateSeconds !== undefined) {
    policyExports.push(`export const REVALIDATE = ${opts.revalidateSeconds};`);
  }
  sections.splice(insertAt, 0, ...policyExports, "");

  return `${sections.join("\n")}\n`;
}

export function buildShellModuleSource(
  name: string,
  options: { includeLoader?: boolean } = {},
): string {
  const title = titleCase(name);
  if (options.includeLoader) {
    return [
      'import { useShellData, type LoaderArgs, type ShellProps } from "@pracht/core";',
      "",
      "export async function loader(_args: LoaderArgs) {",
      `  return { name: ${quote(title)} };`,
      "}",
      "",
      "export function Shell({ children }: ShellProps) {",
      "  const data = useShellData<typeof loader>();",
      "  return (",
      `    <div class=${quote(`${name}-shell`)}>`,
      "      <header>{data?.name}</header>",
      "      <main>{children}</main>",
      "    </div>",
      "  );",
      "}",
      "",
      "export function head() {",
      `  return { title: ${quote(title)} };`,
      "}",
      "",
    ].join("\n");
  }
  return [
    'import type { ShellProps } from "@pracht/core";',
    "",
    "export function Shell({ children }: ShellProps) {",
    "  return (",
    `    <div class=${quote(`${name}-shell`)}>`,
    "      <main>{children}</main>",
    "    </div>",
    "  );",
    "}",
    "",
    "export function head() {",
    `  return { title: ${quote(title)} };`,
    "}",
    "",
  ].join("\n");
}

export function buildMiddlewareModuleSource(): string {
  return [
    'import type { MiddlewareFn } from "@pracht/core";',
    "",
    "export const middleware: MiddlewareFn = async (_args, next) => {",
    "  return next();",
    "};",
    "",
  ].join("\n");
}

export interface CapabilitySourceOptions {
  description: string;
  effect: "read" | "write" | "destructive";
  expose: string[];
  /**
   * Declared registration name. Emitted for pages-router apps, where the
   * directory is the registry and nothing else records the name; manifest apps
   * take it from their `capabilities` key instead.
   */
  name?: string;
  title: string;
}

/**
 * A capability module skeleton.
 *
 * `expose`, `effect`, and `input` are emitted as inline object/string literals
 * on purpose: the browser and WebMCP projections are built by static analysis,
 * which cannot follow an imported constant or a spread, and the build fails
 * when it cannot read them.
 */
export function buildCapabilityModuleSource(options: CapabilitySourceOptions): string {
  const exposeEntries = options.expose.map((transport) => `${transport}: true`).join(", ");

  return [
    'import { defineCapability, type CapabilityRunArgs } from "@pracht/capabilities";',
    "",
    "interface Input {",
    "  query: string;",
    "}",
    "",
    "export default defineCapability({",
    ...(options.name === undefined ? [] : [`  name: ${JSON.stringify(options.name)},`]),
    `  title: ${JSON.stringify(options.title)},`,
    `  description: ${JSON.stringify(options.description)},`,
    "  input: {",
    '    type: "object",',
    "    properties: {",
    '      query: { type: "string", minLength: 1 },',
    "    },",
    '    required: ["query"],',
    "    additionalProperties: false,",
    "  },",
    "  output: {",
    '    type: "object",',
    "    properties: {",
    '      result: { type: "string" },',
    "    },",
    '    required: ["result"],',
    "  },",
    `  effect: ${JSON.stringify(options.effect)},`,
    ...(exposeEntries
      ? [`  expose: { ${exposeEntries} },`]
      : ["  // Private by default — add `expose: { http: true }` to make it callable."]),
    "  async run({ input }: CapabilityRunArgs<Input>) {",
    "    return { result: input.query };",
    "  },",
    "});",
    "",
  ].join("\n");
}

/**
 * A Playwright smoke test emitted alongside a generated route: the route
 * serves successfully and renders its heading. Output-level proof the route
 * exists, cheap enough to run on every change.
 */
export function buildRouteSmokeTestSource({
  routePath,
  title,
}: {
  routePath: string;
  title: string;
}): string {
  const visitPath = exampleVisitPath(routePath);
  return [
    'import { expect, test } from "@playwright/test";',
    "",
    `test(${quote(`renders ${routePath}`)}, async ({ page }) => {`,
    `  const response = await page.goto(${quote(visitPath)});`,
    '  expect(response?.status(), "route should serve successfully").toBeLessThan(400);',
    `  await expect(page.locator("h1").first()).toHaveText(${quote(title)});`,
    "});",
    "",
  ].join("\n");
}

/** Substitute example values for dynamic segments, matching the getStaticPaths stub. */
function exampleVisitPath(routePath: string): string {
  if (routePath === "/") return "/";
  const segments = parseRouteSegments(routePath).map((segment) => {
    if (segment.type === "static") return segment.value;
    const name = segment.name === "*" ? "" : segment.name;
    return `example-${name || "slug"}`;
  });
  return `/${segments.join("/")}`;
}

export function buildApiRouteSource({
  endpointPath,
  methods,
}: {
  endpointPath: string;
  methods: string[];
}): string {
  const methodLines = methods.flatMap((method, index) => {
    const lines = buildApiMethodSource(method, methods, endpointPath);
    if (index === methods.length - 1) return lines;
    return [...lines, ""];
  });

  return ['import type { ApiRouteArgs } from "@pracht/core";', "", ...methodLines, ""].join("\n");
}

function buildRouteModuleSections(opts: RouteModuleParts): string[] {
  const { includeErrorBoundary, includeLoader, includeStaticPaths, routePath, title } = opts;
  const params = dynamicParamNames(routePath);
  const imports: string[] = [];
  const sections: string[] = [];

  if (includeLoader) {
    imports.push("LoaderArgs", "RouteComponentProps");
  }
  if (includeErrorBoundary) {
    imports.push("ErrorBoundaryProps");
  }

  if (imports.length > 0) {
    sections.push(`import type { ${imports.join(", ")} } from "@pracht/core";`);
    sections.push("");
  }

  if (includeLoader) {
    sections.push(
      "export async function loader(_args: LoaderArgs) {",
      `  return { message: ${quote(`Welcome to ${title}.`)} };`,
      "}",
      "",
    );
  }

  if (includeStaticPaths) {
    sections.push(
      "export function getStaticPaths() {",
      `  return [${buildStaticPathsStub(params)}];`,
      "}",
      "",
    );
  }

  if (includeLoader) {
    sections.push(
      "export function Component({ data }: RouteComponentProps<typeof loader>) {",
      "  return (",
      "    <section>",
      `      <h1>${escapeJsxText(title)}</h1>`,
      "      <p>{data.message}</p>",
      "    </section>",
      "  );",
      "}",
    );
  } else {
    sections.push(
      "export function Component() {",
      "  return (",
      "    <section>",
      `      <h1>${escapeJsxText(title)}</h1>`,
      "    </section>",
      "  );",
      "}",
    );
  }

  if (includeErrorBoundary) {
    sections.push(
      "",
      "export function ErrorBoundary({ error }: ErrorBoundaryProps) {",
      "  return <p>{error.message}</p>;",
      "}",
    );
  }

  return sections;
}

function buildApiMethodSource(method: string, methods: string[], endpointPath: string): string[] {
  if (method === "DELETE" || method === "HEAD") {
    return [
      `export function ${method}(_args: ApiRouteArgs) {`,
      "  return new Response(null, { status: 204 });",
      "}",
    ];
  }

  if (method === "OPTIONS") {
    return [
      `export function ${method}(_args: ApiRouteArgs) {`,
      "  return new Response(null, {",
      `    headers: { allow: ${quote(methods.join(", "))} },`,
      "    status: 204,",
      "  });",
      "}",
    ];
  }

  if (method === "GET") {
    return [
      `export function ${method}(_args: ApiRouteArgs) {`,
      `  return Response.json({ endpoint: ${quote(`/api${endpointPath}`)}, ok: true });`,
      "}",
    ];
  }

  const status = method === "POST" ? 201 : 200;
  return [
    `export async function ${method}({ request }: ApiRouteArgs) {`,
    "  const body = await request.json();",
    `  return Response.json({ body, ok: true }, { status: ${status} });`,
    "}",
  ];
}

function buildStaticPathsStub(params: string[]): string {
  if (params.length === 0) {
    return "{}";
  }

  // A bare `*` is read back as `params["*"]`, so it needs a quoted key.
  return `{ ${params
    .map((name) =>
      name === "*" ? `"*": ${quote("example-slug")}` : `${name}: ${quote(`example-${name}`)}`,
    )
    .join(", ")} }`;
}

function escapeJsxText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
