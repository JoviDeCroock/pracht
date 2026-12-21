/**
 * Drift guard for the Claude Code skills in skills/<name>/SKILL.md.
 *
 * The skills document the pracht CLI, MCP server, and build output. Nothing
 * ties that prose to the implementation, so it silently rots when commands,
 * flags, tool names, or artifact paths change. This suite re-derives the real
 * surface from the CLI sources at test time (no build required) and checks
 * every SKILL.md against it. It enumerates whatever skill directories exist —
 * no hardcoded skill list or count — so renames and new skills are picked up
 * automatically.
 */
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// realpathSync so ROOT resolves to the repo root even if this file is reached
// through the .claude/skills -> ../skills symlink.
const ROOT = resolve(dirname(realpathSync(fileURLToPath(import.meta.url))), "..");
const SKILLS_DIR = join(ROOT, "skills");
const CLI_SRC = join(ROOT, "packages/cli/src");

// ---------------------------------------------------------------------------
// Fixed vocabularies (frozen deliberately; extend on purpose, not by accident)
// ---------------------------------------------------------------------------

// Union of every tool used across skills/*/SKILL.md at the time this guard was
// written. Frozen so a typo ("Wrte") or an unvetted tool grant fails loudly.
const KNOWN_TOOLS = new Set(["AskUserQuestion", "Bash", "Edit", "Glob", "Grep", "Read", "Write"]);

// audit-* skills are read-only by policy: they report, they don't mutate the
// project. Edit is never allowed. Write is allowed only for skills that
// legitimately emit new artifacts as part of the audit:
// - audit-a11y writes a one-off axe runner and its JSON report under
//   /tmp/pracht-a11y, outside the project.
// - audit-seo writes sitemap.xml / robots.txt drafts to seo-draft/ from the
//   route manifest.
const AUDIT_WRITE_EXCEPTIONS = new Set(["audit-a11y", "audit-seo"]);

// Old skill names that were renamed with a `pracht-` prefix. A `/debug`-style
// cross-reference to one of these is stale and must point at the new name.
const RENAMED_SKILLS: Record<string, string> = {
  debug: "pracht-debug",
  deploy: "pracht-deploy",
  scaffold: "pracht-scaffold",
  "test-api": "pracht-test-api",
};

// Flags handled outside citty arg definitions: index.ts special-cases
// --version/-v before runMain, and citty itself provides usage/--help.
const GLOBAL_CLI_FLAGS = new Set(["help", "version"]);

// Build artifacts the skills may reference. Every entry is verified against
// the build implementation:
// - dist/server outDir + entry: packages/cli/src/commands/build.ts
//   ("dist/server", "dist/server/server.js")
// - Cloudflare deploy entry and config: @pracht/adapter-cloudflare builds
//   "dist/server/worker.js", and @cloudflare/vite-plugin writes
//   "dist/server/wrangler.json" beside it
// - ISG manifest: build.ts writes "dist/server/isg-manifest.json"
// - Headers manifest: build.ts writes "dist/server/headers-manifest.json"
// - Budget report: build.ts writes "dist/server/budget-report.json"
// - Runtime-read client copies of manifests: build.ts writes
//   "_pracht/headers.json" and "_pracht/isg.json" under the client dir
//   ("dist/client") only for targets that consume them there; static exports
//   keep the canonical server manifests private to build tooling
// - Env-safety report: vite-plugin/src/env-safety.ts writes
//   "_pracht/env-safety.json" under the client dir; `pracht verify` reads it
// - Vite client manifest: Vite writes "dist/client/.vite/manifest.json";
//   build.ts moves it to "dist/server/.vite/client-manifest.json"
//   (relocateClientManifest in build-metadata.ts) so no host serves it
// - @pracht/content llmsTxtArtifacts() also writes "dist/client/llms-full.txt"
//   unless `fullPath: false` (packages/content/src/artifacts.ts)
// - Generated llms.txt: build.ts writes "dist/client/llms.txt" when the plugin's
//   llmsTxt option is enabled (docs/LLMS_TXT.md)
// - OpenAPI companion output: @pracht/openapi's vite plugin emits its document
//   as a client asset ("dist/client/openapi.json" at the default documentPath)
//   and, with a UI, the reference shell under dist/client/<ui path>/index.html
//   (covered by the prerendered-HTML pattern below)
// - Prerendered route HTML: build.ts writes "<route>/index.html" under
//   dist/client (routeToStaticHtmlPath in build-shared.ts)
// - SSG Markdown files: build.ts writes "<route>.md" (root: index.md) under
//   dist/client for SSG pages with a `markdown` export and no middleware
//   (planMarkdownFiles in packages/framework/src/markdown-files.ts)
// - Vercel Build Output API: build-shared.ts writeVercelBuildOutput emits
//   .vercel/output/config.json, .vercel/output/static/ (copy of dist/client),
//   and .vercel/output/functions/<functionName>.func/ (copy of dist/server,
//   default function name "render")
const BUILD_OUTPUT_PATTERNS: RegExp[] = [
  /^dist\/(?:client|server)\/?$/,
  /^dist\/server\/(?:server\.js|worker\.js|wrangler\.json|isg-manifest\.json|headers-manifest\.json|budget-report\.json|css-manifest\.json|routing\.json)$/,
  /^dist\/client\/_pracht\/?$/,
  /^dist\/client\/_pracht\/(?:headers\.json|isg\.json|env-safety\.json)$/,
  /^dist\/server\/\.vite\/client-manifest\.json$/,
  /^dist\/client\/(?:llms\.txt|llms-full\.txt|openapi\.json)$/,
  // The app's bundled service worker: build.ts runs the worker build with
  // outDir dist/client (SERVICE_WORKER_OUTPUT_FILE in plugin-service-worker.ts).
  /^dist\/client\/service-worker\.js$/,
  // Cloudflare target: the static-assets layer's header rules for /assets/*.
  /^dist\/client\/_headers$/,
  // Static export fixed artifacts: the notFound document and the opt-in SPA
  // fallback (`staticAdapter({ fallback })`, conventionally 200.html).
  /^dist\/client\/(?:404|200)\.html$/,
  /^dist\/client(?:\/[^/.]+)+\/index\.html$/,
  /^dist\/client\/(?:<path>|[^/.]+(?:\/[^/.]+)*)\.md$/,
  /^dist\/client\/\*\*\/\*\.md$/,
  /^\.vercel\/output\/?$/,
  /^\.vercel\/output\/config\.json$/,
  /^\.vercel\/output\/static\/?(?:[\w\-./<>:[\]]*)$/,
  /^\.vercel\/output\/functions\/[\w<>-]+\.func\/?(?:[\w\-./<>:[\]]*)$/,
];

const SEMVER_RE = /^\d+\.\d+\.\d+$/;

// ---------------------------------------------------------------------------
// Frontmatter parsing (strict subset of YAML used by the skill files)
// ---------------------------------------------------------------------------

interface SkillFile {
  allowedTools: string[];
  body: string;
  description: string;
  keys: string[];
  name: string;
  version: string;
}

/**
 * The skills only use scalar values, one `|` block scalar (description), and
 * one string list (allowed-tools). Parsing that subset by hand keeps the test
 * dependency-free while still rejecting anything structurally unexpected.
 */
function parseSkillFile(raw: string, file: string): SkillFile {
  const lines = raw.split("\n");
  if (lines[0] !== "---") {
    throw new Error(`${file}: must start with a "---" frontmatter fence`);
  }
  const end = lines.indexOf("---", 1);
  if (end === -1) {
    throw new Error(`${file}: frontmatter fence is never closed`);
  }

  const keys: string[] = [];
  const scalars: Record<string, string> = {};
  const lists: Record<string, string[]> = {};

  let i = 1;
  while (i < end) {
    const line = lines[i];
    const keyMatch = /^([A-Za-z][\w-]*):(.*)$/.exec(line);
    if (!keyMatch) {
      throw new Error(`${file}: unexpected frontmatter line ${i + 1}: ${JSON.stringify(line)}`);
    }
    const key = keyMatch[1];
    const rest = keyMatch[2].trim();
    keys.push(key);
    i += 1;

    if (rest === "|" || rest === "|-") {
      const block: string[] = [];
      while (i < end && (lines[i].startsWith("  ") || lines[i] === "")) {
        block.push(lines[i].replace(/^ {2}/, ""));
        i += 1;
      }
      scalars[key] = block.join("\n").trim();
    } else if (rest === "") {
      const list: string[] = [];
      while (i < end && /^ {2}- /.test(lines[i])) {
        list.push(lines[i].replace(/^ {2}- /, "").trim());
        i += 1;
      }
      lists[key] = list;
    } else {
      scalars[key] = rest;
    }
  }

  return {
    allowedTools: lists["allowed-tools"] ?? [],
    body: lines.slice(end + 1).join("\n"),
    description: scalars["description"] ?? "",
    keys,
    name: scalars["name"] ?? "",
    version: scalars["version"] ?? "",
  };
}

// ---------------------------------------------------------------------------
// CLI surface extraction (read straight from the TypeScript sources)
// ---------------------------------------------------------------------------

const cliIndexSource = readFileSync(join(CLI_SRC, "index.ts"), "utf-8");

/** `pracht` top-level subcommand -> absolute path of its citty command module. */
const CLI_SUBCOMMAND_MODULES = new Map<string, string>(
  [
    // A hyphenated subcommand (`dev-mcp`) is not a valid identifier, so its key
    // is quoted in the object literal.
    ...cliIndexSource.matchAll(
      /"?(\w[\w-]*)"?:\s*\(\)\s*=>\s*import\("\.\/commands\/([\w.-]+)\.js"\)/g,
    ),
  ].map((m) => [m[1], join(CLI_SRC, "commands", `${m[2]}.ts`)]),
);

interface CliCommand {
  flags: Set<string>;
  subcommands: Map<string, CliCommand>;
}

function staticPropertyName(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return null;
}

function objectProperty(
  object: ts.ObjectLiteralExpression,
  wanted: string,
): ts.PropertyAssignment | null {
  for (const property of object.properties) {
    if (ts.isPropertyAssignment(property) && staticPropertyName(property.name) === wanted) {
      return property;
    }
  }
  return null;
}

/**
 * Read a citty command module as a command tree. Nested commands such as
 * `generate route` share a source file, so a file-wide arg regex would pool
 * unrelated flags and let `generate shell --path` pass the catalog guard.
 */
function commandTree(commandFile: string): CliCommand {
  const source = readFileSync(commandFile, "utf-8");
  const sourceFile = ts.createSourceFile(commandFile, source, ts.ScriptTarget.Latest, true);
  const definitions = new Map<string, ts.Expression>();
  const importedCommands = new Map<string, string>();

  for (const statement of sourceFile.statements) {
    if (
      ts.isImportDeclaration(statement) &&
      statement.importClause?.name &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text.startsWith(".")
    ) {
      importedCommands.set(
        statement.importClause.name.text,
        resolve(dirname(commandFile), statement.moduleSpecifier.text.replace(/\.js$/, ".ts")),
      );
      continue;
    }
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.initializer) {
        definitions.set(declaration.name.text, declaration.initializer);
      }
    }
  }

  function commandObject(expression: ts.Expression): ts.ObjectLiteralExpression | null {
    if (ts.isIdentifier(expression)) {
      const definition = definitions.get(expression.text);
      return definition ? commandObject(definition) : null;
    }
    if (
      ts.isCallExpression(expression) &&
      ts.isIdentifier(expression.expression) &&
      expression.expression.text === "defineCommand"
    ) {
      const [definition] = expression.arguments;
      return definition && ts.isObjectLiteralExpression(definition) ? definition : null;
    }
    return null;
  }

  function parseCommand(expression: ts.Expression): CliCommand {
    if (ts.isIdentifier(expression)) {
      const importedFile = importedCommands.get(expression.text);
      if (importedFile) return commandTree(importedFile);
    }
    const object = commandObject(expression);
    if (!object) {
      throw new Error(`${commandFile}: could not resolve a defineCommand() expression`);
    }

    const flags = new Set<string>(GLOBAL_CLI_FLAGS);
    const args = objectProperty(object, "args")?.initializer;
    if (args) {
      if (!ts.isObjectLiteralExpression(args)) {
        throw new Error(
          `${commandFile}: command args must be an object literal for drift checking`,
        );
      }
      for (const property of args.properties) {
        if (!ts.isPropertyAssignment(property)) {
          throw new Error(`${commandFile}: command args contain an unsupported property`);
        }
        const name = staticPropertyName(property.name);
        if (!name) throw new Error(`${commandFile}: command arg name is not static`);
        flags.add(name);
      }
    }

    const subcommands = new Map<string, CliCommand>();
    const subcommandObject = objectProperty(object, "subCommands")?.initializer;
    if (subcommandObject) {
      if (!ts.isObjectLiteralExpression(subcommandObject)) {
        throw new Error(`${commandFile}: subCommands must be an object literal for drift checking`);
      }
      for (const property of subcommandObject.properties) {
        if (!ts.isPropertyAssignment(property)) {
          throw new Error(`${commandFile}: subCommands contains an unsupported property`);
        }
        const name = staticPropertyName(property.name);
        if (!name) throw new Error(`${commandFile}: subcommand name is not static`);
        subcommands.set(name, parseCommand(property.initializer));
      }
    }

    return { flags, subcommands };
  }

  const defaultExport = sourceFile.statements.find(ts.isExportAssignment);
  if (!defaultExport) throw new Error(`${commandFile}: has no default command export`);
  return parseCommand(defaultExport.expression);
}

const CLI_SUBCOMMANDS = new Map<string, CliCommand>(
  [...CLI_SUBCOMMAND_MODULES].map(([name, file]) => [name, commandTree(file)]),
);

const mcpServerSource = readFileSync(join(CLI_SRC, "mcp-server.ts"), "utf-8");
const MCP_TOOLS = new Set(
  [...mcpServerSource.matchAll(/registerTool\(\s*"([\w-]+)"/g)].map((m) => m[1]),
);

// ---------------------------------------------------------------------------
// Body extraction helpers
// ---------------------------------------------------------------------------

interface PrachtInvocation {
  /** Everything after `pracht `, cut at shell separators/comments. */
  argv: string[];
  source: string;
}

const COMMAND_PREFIX_RE = /^(?:\$\s+)?(?:(?:npx|pnpx)\s+|pnpm\s+(?:exec\s+)?)?/;

function toInvocation(commandText: string): PrachtInvocation | null {
  const stripped = commandText.replace(COMMAND_PREFIX_RE, "");
  if (!/^pracht\s/.test(stripped)) return null;
  // Keep only the pracht command itself: cut at shell operators and comments
  // so `pracht build && wrangler deploy --remote` doesn't leak wrangler flags.
  const rest = stripped
    .slice("pracht".length)
    .split(/\s(?:&&|\|\||\||;|#|>|2>)\s?/)[0]
    .trim();
  if (rest === "") return null;
  return { argv: rest.split(/\s+/), source: commandText.trim() };
}

/**
 * Extract `pracht ...` invocations from fenced code blocks (command position
 * on the line, or embedded in a quoted string such as a Playwright
 * `webServer.command`) and from inline backtick spans that start with the
 * command. Prose mentions like "the pracht plugin" never match.
 */
function extractPrachtInvocations(body: string): PrachtInvocation[] {
  const invocations: PrachtInvocation[] = [];
  const fences = [...body.matchAll(/^```[^\n]*\n([\s\S]*?)^```/gm)].map((m) => m[1]);

  for (const fence of fences) {
    for (const line of fence.split("\n")) {
      const direct = toInvocation(line.trim());
      if (direct) invocations.push(direct);
      for (const quoted of line.matchAll(/["'`]([^"'`\n]+)["'`]/g)) {
        const embedded = toInvocation(quoted[1].trim());
        if (embedded) invocations.push(embedded);
      }
    }
  }

  const withoutFences = body.replace(/^```[^\n]*\n[\s\S]*?^```/gm, "");
  for (const span of withoutFences.matchAll(/`([^`\n]+)`/g)) {
    const inline = toInvocation(span[1].trim());
    if (inline) invocations.push(inline);
  }

  return invocations;
}

function validatePrachtInvocation(invocation: PrachtInvocation): string[] {
  const [first] = invocation.argv;
  if (first.startsWith("-")) {
    // Bare-flag invocation like `pracht --version` (handled in index.ts).
    return [];
  }
  if (!/^[a-z][\w-]*$/.test(first)) return []; // placeholder like `pracht <command>`

  const commandPath: string[] = [];
  let commands = CLI_SUBCOMMANDS;
  let command: CliCommand | undefined;
  const allowedFlags = new Set<string>();
  let cursor = 0;

  while (cursor < invocation.argv.length) {
    const token = invocation.argv[cursor];
    if (token.startsWith("-") || commands.size === 0) break;
    if (!/^[a-z][\w-]*$/.test(token)) break;

    command = commands.get(token);
    if (!command) {
      const parent = commandPath.length === 0 ? "pracht" : `pracht ${commandPath.join(" ")}`;
      return [
        `"${parent} ${token}" (from \`${invocation.source}\`) is not a registered CLI subcommand; known under "${parent}": ${[...commands.keys()].join(", ")}`,
      ];
    }

    commandPath.push(token);
    for (const flag of command.flags) allowedFlags.add(flag);
    commands = command.subcommands;
    cursor += 1;
  }

  if (!command) return [];

  const problems: string[] = [];
  for (const token of invocation.argv.slice(cursor)) {
    const flag = /^--([a-z][\w-]*)(?:=.*)?$/.exec(token)?.[1];
    if (!flag) continue;
    const normalized = flag.replace(/^no-/, "");
    if (!allowedFlags.has(flag) && !allowedFlags.has(normalized)) {
      problems.push(
        `flag "--${flag}" (from \`${invocation.source}\`) is not defined by "pracht ${commandPath.join(" ")}"; known: ${[...allowedFlags].map((known) => `--${known}`).join(", ")}`,
      );
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Load the skills
// ---------------------------------------------------------------------------

const skillNames = readdirSync(SKILLS_DIR, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

const skills = skillNames.map((name) => {
  const file = join(SKILLS_DIR, name, "SKILL.md");
  return { file, name, raw: readFileSync(file, "utf-8") };
});

const parsedCache = new Map<string, SkillFile>();
function parsed(skill: { file: string; name: string; raw: string }): SkillFile {
  let result = parsedCache.get(skill.name);
  if (!result) {
    result = parseSkillFile(skill.raw, `skills/${skill.name}/SKILL.md`);
    parsedCache.set(skill.name, result);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Sanity: the extraction itself must keep working, or every check is vacuous
// ---------------------------------------------------------------------------

describe("drift-guard source extraction", () => {
  it("finds skill directories with a SKILL.md each", () => {
    expect(skillNames.length).toBeGreaterThanOrEqual(20);
    for (const skill of skills) {
      expect(existsSync(skill.file), `${skill.file} is missing`).toBe(true);
    }
  });

  it("extracts the CLI subcommand registry from packages/cli/src/index.ts", () => {
    expect(CLI_SUBCOMMANDS.size).toBeGreaterThanOrEqual(5);
    for (const [subcommand, file] of CLI_SUBCOMMAND_MODULES) {
      expect(existsSync(file), `command module for "pracht ${subcommand}" not found: ${file}`).toBe(
        true,
      );
    }
  });

  it("extracts citty flags in their nested command context", () => {
    const generate = CLI_SUBCOMMANDS.get("generate");
    expect(generate?.subcommands.get("route")?.flags).toContain("path");
    expect(generate?.subcommands.get("shell")?.flags).toContain("name");
    expect(generate?.subcommands.get("shell")?.flags).not.toContain("path");

    const skillsCommand = CLI_SUBCOMMANDS.get("skills");
    expect(skillsCommand?.subcommands.get("add")?.flags).toContain("force");
    expect(skillsCommand?.subcommands.get("list")?.flags).not.toContain("force");

    const verify = CLI_SUBCOMMANDS.get("verify");
    expect(verify?.subcommands.get("webmcp")?.flags).toContain("start");
  });

  it("rejects a real flag on the wrong subcommand and keeps typo diagnostics", () => {
    const misplaced = toInvocation("pracht generate shell --path /dashboard");
    expect(misplaced).not.toBeNull();
    expect(validatePrachtInvocation(misplaced as PrachtInvocation)).toEqual([
      expect.stringContaining(
        'flag "--path" (from `pracht generate shell --path /dashboard`) is not defined by "pracht generate shell"; known: --help, --version, --name, --loader, --json',
      ),
    ]);

    const typo = toInvocation("pracht generate shell --nmae app");
    expect(typo).not.toBeNull();
    expect(validatePrachtInvocation(typo as PrachtInvocation)).toEqual([
      expect.stringContaining(
        'flag "--nmae" (from `pracht generate shell --nmae app`) is not defined by "pracht generate shell"; known: --help, --version, --name, --loader, --json',
      ),
    ]);
  });

  it("extracts MCP tool names from packages/cli/src/mcp-server.ts", () => {
    expect(MCP_TOOLS.size).toBeGreaterThanOrEqual(5);
  });
});

// ---------------------------------------------------------------------------
// Per-skill checks
// ---------------------------------------------------------------------------

describe.each(skills)("skills/$name/SKILL.md", (skill) => {
  it("has valid frontmatter (name, version, description, allowed-tools)", () => {
    const fm = parsed(skill);
    // The skills uniformly carry exactly these four keys. If a new standard
    // key is adopted, add it here deliberately.
    expect(fm.keys.slice().sort()).toEqual(["allowed-tools", "description", "name", "version"]);
    expect(fm.name).toBe(skill.name);
    expect(fm.version).toMatch(SEMVER_RE);
    expect(fm.description.length).toBeGreaterThan(0);
    expect(fm.allowedTools.length).toBeGreaterThan(0);
    for (const tool of fm.allowedTools) {
      expect(KNOWN_TOOLS, `unknown tool "${tool}" in allowed-tools`).toContain(tool);
    }
    expect(new Set(fm.allowedTools).size).toBe(fm.allowedTools.length);
  });

  it("ends with $ARGUMENTS", () => {
    const nonEmpty = parsed(skill)
      .body.split("\n")
      .filter((line) => line.trim() !== "");
    expect(nonEmpty.at(-1)).toBe("$ARGUMENTS");
  });

  it("only references real pracht CLI subcommands and flags", () => {
    for (const invocation of extractPrachtInvocations(parsed(skill).body)) {
      for (const problem of validatePrachtInvocation(invocation)) {
        expect.fail(problem);
      }
    }
  });

  it("only references real MCP tool names", () => {
    // Scoped to the inspect_*/generate_* families to avoid matching unrelated
    // snake_case identifiers (node_modules, worker_threads, ...). The bare
    // `doctor`/`verify` tools share their names with CLI subcommands and are
    // covered by the CLI registry check.
    for (const match of parsed(skill).body.matchAll(/\b(?:inspect|generate)_[a-z][a-z0-9_]*\b/g)) {
      expect(
        MCP_TOOLS.has(match[0]),
        `MCP tool "${match[0]}" is not registered in packages/cli/src/mcp-server.ts; known: ${[...MCP_TOOLS].join(", ")}`,
      ).toBe(true);
    }
  });

  it("only references real build output paths", () => {
    const pathRe = /(?:dist\/(?:server|client)|\.vercel\/output)[\w\-./<>:*[\]]*/g;
    for (const match of parsed(skill).body.matchAll(pathRe)) {
      const path = match[0].replace(/[.,]+$/, "");
      expect(
        BUILD_OUTPUT_PATTERNS.some((pattern) => pattern.test(path)),
        `build output path "${path}" does not match any artifact the build actually produces (see BUILD_OUTPUT_PATTERNS)`,
      ).toBe(true);
    }
  });

  it("keeps every module augmentation inside a module", () => {
    // A `declare module` block in a file with no top-level import or export
    // replaces the package's types instead of extending them.
    const fences = [...parsed(skill).body.matchAll(/^```[^\n]*\n([\s\S]*?)^```/gm)].map(
      (m) => m[1],
    );
    for (const code of fences) {
      if (!/^declare module ["']/m.test(code)) continue;
      expect(
        /^(?:import|export)\s/m.test(code),
        `this \`declare module\` sample needs a top-level import:\n${code}`,
      ).toBe(true);
    }
  });

  it("only cross-references skills that exist", () => {
    const fm = parsed(skill);
    const knownNames = new Set([...skillNames, ...Object.keys(RENAMED_SKILLS)]);
    const text = `${fm.description}\n${fm.body}`;
    // Only slash tokens whose name is a current or pre-rename skill name are
    // treated as skill references; URL/file paths (/api/health, src/routes/...)
    // are excluded by the lookbehind and the name filter.
    for (const match of text.matchAll(/(?<![\w.:/@-])\/([a-z][a-z0-9]*(?:-[a-z0-9]+)*)/g)) {
      const name = match[1];
      if (!knownNames.has(name)) continue;
      const hint = RENAMED_SKILLS[name] ? ` (renamed to /${RENAMED_SKILLS[name]})` : "";
      expect(
        skillNames.includes(name),
        `"/${name}" references a skill that no longer exists${hint}`,
      ).toBe(true);
    }
  });

  it("links only to pages an installed skill's reader can open", () => {
    // An installed skill has no repo next to it: `docs/*.md` (contributor
    // notes) and `examples/docs/src/...` (the site's sources) do not exist for
    // its reader. Point at https://pracht.resynapse.dev/docs/... instead. The
    // lookbehind skips `./routes/docs/x.md` imports inside code samples.
    const text = parsed(skill).body;
    const internal = text.match(/(?<![\w/.-])(?:\.\.\/)*docs\/[\w-]+\.md|examples\/docs\/src\//g);
    expect(internal ?? [], "repo-internal doc paths").toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Tool policy for audit skills
// ---------------------------------------------------------------------------

describe("audit-* tool policy", () => {
  const auditSkills = skills.filter((skill) => skill.name.startsWith("audit-"));

  it("covers at least the current audit skills", () => {
    expect(auditSkills.length).toBeGreaterThanOrEqual(5);
  });

  it.each(auditSkills)("$name never allows Edit", (skill) => {
    expect(parsed(skill).allowedTools).not.toContain("Edit");
  });

  it.each(auditSkills)("$name only allows Write when explicitly excepted", (skill) => {
    if (parsed(skill).allowedTools.includes("Write")) {
      expect(
        AUDIT_WRITE_EXCEPTIONS.has(skill.name),
        `${skill.name} grants Write but is not in AUDIT_WRITE_EXCEPTIONS — audits are read-only unless they emit artifacts by design`,
      ).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Context budgets
// ---------------------------------------------------------------------------

// Every skill's `description` sits in the agent's system prompt for the whole
// session, invoked or not, so the catalog total is a per-session tax on every
// user who installs the pack. The body is paid once per invocation. Both are
// ratchets set just above the current worst case: they exist to make a
// regression an explicit decision (raise the number in the same commit) rather
// than a silent drift back toward prose.
const MAX_DESCRIPTION_CHARS = 500;
const MAX_DESCRIPTION_TOTAL_CHARS = 12_000;
const MAX_SKILL_BYTES = 20_000;

describe("context budgets", () => {
  it.each(skills)("$name keeps its description under the always-on budget", (skill) => {
    const { description } = parsed(skill);
    expect(
      description.length,
      `skills/${skill.name}/SKILL.md description is ${description.length} chars; the budget is ${MAX_DESCRIPTION_CHARS}. Descriptions are always in context — keep one sentence of what it does plus the trigger phrases, and move the detail into the body.`,
    ).toBeLessThanOrEqual(MAX_DESCRIPTION_CHARS);
  });

  it("keeps the whole catalog's descriptions under the always-on budget", () => {
    const total = skills.reduce((sum, skill) => sum + parsed(skill).description.length, 0);
    expect(
      total,
      `the ${skills.length} skill descriptions total ${total} chars; the budget is ${MAX_DESCRIPTION_TOTAL_CHARS}. Every one of them is in context for every session.`,
    ).toBeLessThanOrEqual(MAX_DESCRIPTION_TOTAL_CHARS);
  });

  it.each(skills)("$name keeps its body under the per-invocation budget", (skill) => {
    const bytes = Buffer.byteLength(skill.raw, "utf-8");
    expect(
      bytes,
      `skills/${skill.name}/SKILL.md is ${bytes} bytes; the budget is ${MAX_SKILL_BYTES}. A skill is loaded whole on invocation — prefer tables over prose, drop rationale that does not change what the agent does, and keep a trailing "Rules" section only for constraints the steps do not already state.`,
    ).toBeLessThanOrEqual(MAX_SKILL_BYTES);
  });
});
