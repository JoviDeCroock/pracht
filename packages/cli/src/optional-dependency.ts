/**
 * Optional peer dependencies of `@pracht/cli`: packages only one command
 * needs, which the app installs when it uses that command so that every other
 * app's install stays small. Also the install command every CLI hint prints,
 * rendered for the app's own package manager.
 */

import { existsSync, readFileSync } from "node:fs";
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

function readText(file: string): string | undefined {
  try {
    return readFileSync(file, "utf-8");
  } catch {
    return undefined;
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

/** The member globs of a `workspaces` field (array or `{ packages }`), if any. */
function packageJsonWorkspaces(dir: string): string[] | undefined {
  const workspaces = readPackageJson(dir)?.workspaces;
  const list = Array.isArray(workspaces)
    ? workspaces
    : (workspaces as { packages?: unknown } | undefined)?.packages;
  return Array.isArray(list) ? list.filter((item) => typeof item === "string") : undefined;
}

/**
 * The `packages:` globs of a pnpm-workspace.yaml. A settings-only file declares
 * no workspace; a list this cannot read (an inline one) matches every directory.
 */
function pnpmWorkspacePackages(dir: string): string[] | undefined {
  const yaml = readText(join(dir, "pnpm-workspace.yaml")) ?? "";
  const block = /^packages:.*((?:\n(?:[ \t-].*)?)*)/m.exec(yaml)?.[1];
  if (block === undefined) return undefined;
  const items = [...block.matchAll(/^[ \t]*-[ \t]*["']?([^"'\s#]+)/gm)].map((match) => match[1]);
  return items.length > 0 ? items : ["**"];
}

/**
 * Whether the directory at `path` (relative to the workspace root, `/`-separated)
 * matches one of the workspace globs. Only exact paths, `dir/*` and `dir/**` are
 * read; any other glob counts as a match, since a wrong guess only costs a hint.
 */
function isWorkspaceMember(patterns: string[], path: string): boolean {
  return patterns.some((raw) => {
    if (raw.startsWith("!")) return false;
    const pattern = raw.replace(/^\.\//, "").replace(/\/+$/, "");
    const [, base = pattern, star] = /^(.*?)\/(\*\*?)$/.exec(pattern) ?? [];
    if (/[*?[\]{}!]/.test(base)) return true;
    if (star === "**") return path.startsWith(`${base}/`);
    if (star === "*") return dirname(path) === base;
    return path === base;
  });
}

function workspacePatterns(dir: string): string[] | undefined {
  return packageJsonWorkspaces(dir) ?? pnpmWorkspacePackages(dir);
}

/**
 * The directories whose files decide the app's package manager: the workspace
 * root first when the app is one of its members, then the app itself. A parent
 * directory the app is not a workspace member of never counts.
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
  let dir = app;
  while (!workspacePatterns(dir) && !existsSync(join(dir, ".git")) && dir !== dirname(dir)) {
    dir = dirname(dir);
  }
  const patterns = dir === app ? undefined : workspacePatterns(dir);
  const member = patterns && isWorkspaceMember(patterns, relative(dir, app).split(sep).join("/"));
  return member ? [dir, app] : [app];
}

interface Signal {
  manager?: PackageManager;
  version?: string;
  lockfile?: string;
}

/** The first signal across `dirs`: `packageManager` fields, then lockfiles, then pnpm-workspace.yaml. */
function findSignal(dirs: string[], userAgent: string | undefined): Signal {
  for (const dir of dirs) {
    const declared = readPackageJson(dir)?.packageManager;
    const [name, version] = typeof declared === "string" ? declared.split("@") : [];
    if (asPackageManager(name)) return { manager: asPackageManager(name), version };
  }
  for (const dir of dirs) {
    const lockfile = LOCKFILES.find(([name]) => existsSync(join(dir, name)));
    if (lockfile) return { manager: lockfile[1], lockfile: join(dir, lockfile[0]) };
  }
  if (dirs.some((dir) => existsSync(join(dir, "pnpm-workspace.yaml")))) return { manager: "pnpm" };
  const [name, version] = userAgent?.split(" ")[0]?.split("/") ?? [];
  return { manager: asPackageManager(name), version };
}

function detect(options: PackageManagerOptions): { manager: PackageManager; rootFlag?: string } {
  const dirs = projectDirs(options.root ?? process.cwd());
  const signal = findSignal(dirs, options.userAgent ?? process.env.npm_config_user_agent);
  const manager = signal.manager ?? "npm";
  // Adding to a workspace root needs a flag from pnpm and Yarn 1 (Yarn 2+ rejects
  // `-W`); members install from their own directory without one.
  if (dirs.length > 1) return { manager };
  if (manager === "pnpm" && pnpmWorkspacePackages(dirs[0])) return { manager, rootFlag: "-w" };
  const yarnClassic = signal.version
    ? signal.version.startsWith("1.")
    : readText(signal.lockfile ?? "")?.includes("# yarn lockfile v1");
  if (manager === "yarn" && yarnClassic && packageJsonWorkspaces(dirs[0])) {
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

/** Whether `error` says `packageName` itself (not one of its imports) is not installed. */
export function isMissingPackage(error: unknown, packageName: string): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  return (
    (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") &&
    (error.message.includes(`'${packageName}'`) || error.message.includes(`"${packageName}"`))
  );
}

export function missingOptionalDependencyError(
  packageName: string,
  feature: string,
  cause?: unknown,
): Error {
  return new Error(
    `${feature} needs ${packageName}, which @pracht/cli does not install by default. ` +
      `Add it to the app: ${installCommand(packageName, { dev: true })}`,
    cause === undefined ? undefined : { cause },
  );
}

/** Load Playwright's browser driver for the commands that launch Chrome. */
export async function loadPlaywrightCore(
  feature: string,
): Promise<typeof import("playwright-core")> {
  try {
    return await import("playwright-core");
  } catch (error) {
    if (isMissingPackage(error, "playwright-core")) {
      throw missingOptionalDependencyError("playwright-core", feature, error);
    }
    throw error;
  }
}
