/**
 * Optional peer dependencies of `@pracht/cli`: packages only one command
 * needs, which the app installs when it uses that command so that every other
 * app's install stays small. Also the install command every CLI hint prints,
 * rendered for the app's own package manager.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

const PACKAGE_MANAGERS: readonly PackageManager[] = ["npm", "pnpm", "yarn", "bun"];

// Checked in this order within one directory; the first file found wins.
const LOCKFILES: ReadonlyArray<readonly [string, PackageManager]> = [
  ["pnpm-lock.yaml", "pnpm"],
  ["pnpm-workspace.yaml", "pnpm"],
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

function readPackageJson(dir: string): Record<string, unknown> | undefined {
  const file = join(dir, "package.json");
  if (!existsSync(file)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf-8"));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function asPackageManager(name: string | undefined): PackageManager | undefined {
  return PACKAGE_MANAGERS.find((manager) => manager === name);
}

/**
 * The package manager the app at `root` uses: the `packageManager` field of
 * the nearest package.json, else a lockfile, walking up to the workspace or
 * repository root; then the manager running the CLI; then npm.
 */
export function detectPackageManager(options: PackageManagerOptions = {}): PackageManager {
  const { root = process.cwd(), userAgent = process.env.npm_config_user_agent } = options;
  let dir = resolve(root);
  while (true) {
    const packageJson = readPackageJson(dir);
    const declared = packageJson?.packageManager;
    if (typeof declared === "string") {
      const manager = asPackageManager(declared.split("@")[0]);
      if (manager) return manager;
    }
    const lockfile = LOCKFILES.find(([name]) => existsSync(join(dir, name)));
    if (lockfile) return lockfile[1];
    const isTopLevel = existsSync(join(dir, ".git")) || packageJson?.workspaces !== undefined;
    const parent = dirname(dir);
    if (isTopLevel || parent === dir) break;
    dir = parent;
  }
  return asPackageManager(userAgent?.split("/")[0]) ?? "npm";
}

/** The command that adds `packageName` to the app with its own package manager. */
export function installCommand(
  packageName: string,
  options: PackageManagerOptions & { dev?: boolean } = {},
): string {
  const manager = detectPackageManager(options);
  const dev = options.dev ?? false;
  if (manager === "npm") return `npm install ${dev ? "-D " : ""}${packageName}`;
  if (manager === "bun") return `bun add ${dev ? "-d " : ""}${packageName}`;
  return `${manager} add ${dev ? "-D " : ""}${packageName}`;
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
