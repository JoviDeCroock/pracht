/**
 * The package manager an app uses, and the install command every CLI hint
 * prints for it. Detection reads the app's own files and those of the
 * workspace it belongs to; a wrong guess only costs a hint, so anything this
 * cannot read falls back to the plainest command.
 */

import { closeSync, existsSync, openSync, readFileSync, readSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

const PACKAGE_MANAGERS: readonly PackageManager[] = ["npm", "pnpm", "yarn", "bun"];

// Checked in this order within one directory; the first file found wins.
const LOCKFILES: ReadonlyArray<readonly [string, PackageManager]> = [
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
  ["package-lock.json", "npm"],
  ["npm-shrinkwrap.json", "npm"],
];

export interface PackageManagerOptions {
  /** The app directory to detect from. Defaults to the working directory. */
  root?: string;
  /** Defaults to `process.env.npm_config_user_agent`. */
  userAgent?: string;
}

// ---------------------------------------------------------------------------
// Files

function readText(file: string): string | undefined {
  try {
    return readFileSync(file, "utf-8");
  } catch {
    return undefined;
  }
}

/** The first `bytes` bytes of `file`, or "" when it cannot be read. */
function readPrefix(file: string, bytes: number): string {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const buffer = Buffer.alloc(bytes);
    return buffer.toString("utf-8", 0, readSync(fd, buffer, 0, bytes, 0));
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function readPackageJson(dir: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readText(join(dir, "package.json")) ?? "");
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function asPackageManager(name: string | undefined): PackageManager | undefined {
  return PACKAGE_MANAGERS.find((manager) => manager === name);
}

/** The `packageManager` field of the package.json in `dir`, as `[manager, version]`. */
function declaredManager(dir: string): [PackageManager, string | undefined] | undefined {
  const field = readPackageJson(dir)?.packageManager;
  const [name, version] = typeof field === "string" ? field.split("@") : [];
  const manager = asPackageManager(name);
  return manager && [manager, version];
}

function lockfileManager(dir: string): PackageManager | undefined {
  return LOCKFILES.find(([name]) => existsSync(join(dir, name)))?.[1];
}

// ---------------------------------------------------------------------------
// pnpm-workspace.yaml

const PACKAGES_KEY = /^(?:packages|'packages'|"packages")[ \t]*:(?=[ \t]|$)/;
const BLANK_OR_COMMENT = /^[ \t]*(?:#.*)?$/;
const SPACE_AND_COMMENTS = /^(?:[ \t\n]+|#[^\n]*)*/;

/**
 * One YAML scalar at the start of `text`: its value and the text after it.
 * Reads single- and double-quoted strings and plain scalars; anything else
 * (aliases, tags, nested collections, an empty entry) is `undefined`.
 */
function readScalar(text: string, inFlow: boolean): [string, string] | undefined {
  if (text.startsWith("'")) {
    const match = /^'((?:[^']|'')*)'/.exec(text);
    return match ? [match[1].replaceAll("''", "'"), text.slice(match[0].length)] : undefined;
  }
  if (text.startsWith('"')) {
    const match = /^"(?:[^"\\\n]|\\.)*"/.exec(text);
    try {
      return match ? [JSON.parse(match[0]) as string, text.slice(match[0].length)] : undefined;
    } catch {
      return undefined;
    }
  }
  if (/^(?:[-?:](?:\s|$)|[[\]{},#&*!|>%@`])/.test(text)) return undefined;
  let end = 0;
  for (; end < text.length; end++) {
    const char = text[end];
    if (char === "\n" || (inFlow && ",[]{}".includes(char))) break;
    if (char === "#" && /[ \t]/.test(text[end - 1] ?? "")) break;
    if (char === ":" && /^(?:\s|$)/.test(text.slice(end + 1, end + 2))) return undefined;
  }
  const value = text.slice(0, end).trim();
  return value ? [value, text.slice(end)] : undefined;
}

/** A flow sequence (`[a, 'b']`) at the start of `text`: its items and the text after it. */
function readFlowSequence(text: string): [string[], string] | undefined {
  const items: string[] = [];
  let rest = text.slice(1).replace(SPACE_AND_COMMENTS, "");
  while (!rest.startsWith("]")) {
    const scalar = readScalar(rest, true);
    if (!scalar) return undefined;
    items.push(scalar[0]);
    rest = scalar[1].replace(SPACE_AND_COMMENTS, "");
    if (rest.startsWith(",")) rest = rest.slice(1).replace(SPACE_AND_COMMENTS, "");
    else if (!rest.startsWith("]")) return undefined;
  }
  return [items, rest.slice(1)];
}

/**
 * The top-level `packages:` list of a pnpm-workspace.yaml: block or flow, with
 * quoted or plain entries, comments and any line ending. `[]` when the file
 * lists none; `undefined` when it lists them in a shape this cannot read.
 */
export function parsePnpmWorkspacePackages(yaml: string): string[] | undefined {
  const lines = yaml.replace(/^\uFEFF/, "").split(/\r\n?|\n/);
  const at = lines.findIndex((line) => PACKAGES_KEY.test(line));
  if (at === -1) return [];
  const value = lines[at].replace(PACKAGES_KEY, "").trimStart();

  if (value.startsWith("[")) {
    const flow = readFlowSequence([value, ...lines.slice(at + 1)].join("\n"));
    return flow && BLANK_OR_COMMENT.test(flow[1].split("\n")[0]) ? flow[0] : undefined;
  }
  if (!BLANK_OR_COMMENT.test(value)) return undefined;

  const items: string[] = [];
  for (const line of lines.slice(at + 1)) {
    if (BLANK_OR_COMMENT.test(line)) continue;
    const item = /^[ \t]*-(?:[ \t]+(.*))?$/.exec(line);
    // The next top-level key ends the list; any other line is not a list entry.
    if (!item) return /^\S/.test(line) ? items : undefined;
    const scalar = readScalar(item[1] ?? "", false);
    if (!scalar || !BLANK_OR_COMMENT.test(scalar[1])) return undefined;
    items.push(scalar[0]);
  }
  return items;
}

function pnpmWorkspacePackages(dir: string): string[] | undefined {
  return parsePnpmWorkspacePackages(readText(join(dir, "pnpm-workspace.yaml")) ?? "");
}

/** The globs of a package.json `workspaces` field (an array or `{ packages }`). */
function packageJsonWorkspaces(dir: string): string[] {
  const workspaces = readPackageJson(dir)?.workspaces;
  const list = Array.isArray(workspaces)
    ? workspaces
    : (workspaces as { packages?: unknown } | undefined)?.packages;
  return Array.isArray(list) ? list.filter((item) => typeof item === "string") : [];
}

/**
 * The member globs of the workspace rooted at `dir`: `[]` when it is not one,
 * `undefined` when its pnpm-workspace.yaml lists them in a shape this cannot
 * read. pnpm reads only pnpm-workspace.yaml and the others only package.json,
 * so a directory whose own manager is known reads only that manager's file.
 */
function workspacePatterns(dir: string): string[] | undefined {
  const manager = declaredManager(dir)?.[0] ?? lockfileManager(dir);
  if (manager === "pnpm") return pnpmWorkspacePackages(dir);
  const patterns = packageJsonWorkspaces(dir);
  return patterns.length > 0 || manager ? patterns : pnpmWorkspacePackages(dir);
}

// ---------------------------------------------------------------------------
// Workspace membership

/**
 * A workspace glob as a RegExp over `/`-separated paths: `*` and `?` stay
 * within one path segment, and a `**` segment spans any number of segments,
 * none included, so `dir/**` matches `dir`. `undefined` for brace, class and
 * extglob syntax, which this does not read.
 */
function globToRegExp(glob: string): RegExp | undefined {
  if (/[[\]{}()!+@\\]/.test(glob)) return undefined;
  const segments = glob.replace(/^\.\//, "").replace(/\/+$/, "").split("/");
  const source = segments
    .map((segment) =>
      segment === "**"
        ? "(?:/[^/]+)*"
        : `/${segment
            .replace(/[.^$|]/g, "\\$&")
            .replaceAll("*", "[^/]*")
            .replaceAll("?", "[^/]")}`,
    )
    .join("");
  return new RegExp(`^${source}$`);
}

/**
 * Whether `path` (relative to the workspace root, `/`-separated) is a member:
 * it matches some positive glob and no `!` glob. An unreadable positive glob
 * counts as a match and an unreadable negative one as no match, since a wrong
 * guess only costs a hint.
 */
export function isWorkspaceMember(patterns: string[], path: string): boolean {
  const matches = (glob: string) => globToRegExp(glob)?.test(`/${path}`);
  const positive = patterns.filter((glob) => !glob.startsWith("!"));
  const negative = patterns.filter((glob) => glob.startsWith("!")).map((glob) => glob.slice(1));
  return (
    positive.some((glob) => matches(glob) !== false) &&
    !negative.some((glob) => matches(glob) === true)
  );
}

/**
 * The directories whose files decide the app's package manager: the workspace
 * root first when the app is one of its members, then the app itself. A parent
 * directory the app is not a workspace member of never counts; one whose member
 * list cannot be read counts.
 */
function projectDirs(start: string): string[] {
  let app = resolve(start);
  for (let dir = app; ; dir = dirname(dir)) {
    if (existsSync(join(dir, "package.json"))) {
      app = dir;
      break;
    }
    if (existsSync(join(dir, ".git")) || dir === dirname(dir)) break;
  }
  for (let dir = app; ; dir = dirname(dir)) {
    const patterns = workspacePatterns(dir);
    if (patterns?.length !== 0) {
      if (dir === app) return [app];
      const path = relative(dir, app).split(sep).join("/");
      return !patterns || isWorkspaceMember(patterns, path) ? [dir, app] : [app];
    }
    if (existsSync(join(dir, ".git")) || dir === dirname(dir)) return [app];
  }
}

// ---------------------------------------------------------------------------
// Detection

interface Detected {
  manager: PackageManager;
  /** The version a `packageManager` field declares, when that field decided. */
  declaredVersion?: string;
}

/** `packageManager` fields across `dirs`, then lockfiles, then pnpm-workspace.yaml, then the user agent. */
function findManager(dirs: string[], agent: [string?, string?]): Partial<Detected> {
  for (const dir of dirs) {
    const declared = declaredManager(dir);
    if (declared) return { manager: declared[0], declaredVersion: declared[1] };
  }
  for (const dir of dirs) {
    const manager = lockfileManager(dir);
    if (manager) return { manager };
  }
  if (dirs.some((dir) => existsSync(join(dir, "pnpm-workspace.yaml")))) return { manager: "pnpm" };
  return { manager: asPackageManager(agent[0]) };
}

/**
 * The major version of Yarn in `dir`: the declared `packageManager`, else the
 * running Yarn, else Yarn 1 when the lockfile says so.
 */
function yarnMajor(
  dir: string,
  declaredVersion: string | undefined,
  agent: [string?, string?],
): number | undefined {
  const version = declaredVersion ?? (agent[0] === "yarn" ? agent[1] : undefined);
  if (version) return Number.parseInt(version, 10);
  return readPrefix(join(dir, "yarn.lock"), 128).includes("# yarn lockfile v1") ? 1 : undefined;
}

function detect(options: PackageManagerOptions): { manager: PackageManager; rootFlag?: string } {
  const dirs = projectDirs(options.root ?? process.cwd());
  const userAgent = options.userAgent ?? process.env.npm_config_user_agent ?? "";
  const agent = userAgent.split(" ")[0].split("/") as [string?, string?];
  const { manager = "npm", declaredVersion } = findManager(dirs, agent);
  // Adding to a workspace root needs a flag from pnpm and Yarn 1 (Yarn 2+ rejects
  // `-W`); members install from their own directory without one.
  if (dirs.length > 1) return { manager };
  const [root] = dirs;
  if (manager === "pnpm" && pnpmWorkspacePackages(root)?.length) return { manager, rootFlag: "-w" };
  if (
    manager === "yarn" &&
    packageJsonWorkspaces(root).length > 0 &&
    yarnMajor(root, declaredVersion, agent) === 1
  ) {
    return { manager, rootFlag: "-W" };
  }
  return { manager };
}

/**
 * The package manager the app at `root` uses: a `packageManager` field, else a
 * lockfile, else a pnpm-workspace.yaml, read from the workspace the app belongs
 * to and then the app itself; then the manager running the CLI; then npm.
 */
export function detectPackageManager(options: PackageManagerOptions = {}): PackageManager {
  return detect(options).manager;
}

/** The command that adds `packageName` to the app with its own package manager. */
export function installCommand(
  packageName: string,
  options: PackageManagerOptions & { dev?: boolean } = {},
): string {
  const { manager, rootFlag } = detect(options);
  const dev = options.dev ? (manager === "bun" ? "-d" : "-D") : undefined;
  const verb = manager === "npm" ? "install" : "add";
  return [manager, verb, rootFlag, dev, packageName].filter(Boolean).join(" ");
}
