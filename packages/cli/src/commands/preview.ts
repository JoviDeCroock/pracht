import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { defineCommand } from "citty";
import { readServerEntry } from "@pracht/core/adapter";

import { requirePositiveInteger } from "../utils.js";
import { readProjectConfig, type ProjectConfig } from "../project.js";
import { findWranglerConfig } from "../wrangler-config.js";
import { installCommand } from "../optional-dependency.js";
import { runBuild } from "./build.js";

const SERVER_ENTRY = "dist/server/server.js";
const ADAPTER_TARGETS = new Set(["cloudflare", "netlify", "node", "static", "vercel"]);

export type AdapterTarget = "cloudflare" | "netlify" | "node" | "static" | "vercel";

export default defineCommand({
  meta: {
    name: "preview",
    description: "Build and serve the production build locally",
  },
  args: {
    port: {
      type: "string",
      description: "Port number (defaults to $PORT or 3000)",
    },
    "skip-build": {
      type: "boolean",
      description: "Serve the existing build output without rebuilding",
    },
  },
  async run({ args }) {
    const root = process.cwd();
    const project = readProjectConfig(root);

    if (!project.configFile) {
      throw new Error(
        "Missing vite config. `pracht preview` requires a project with pracht configured.",
      );
    }

    if (!project.hasPrachtPlugin) {
      throw new Error("vite.config does not appear to register the pracht plugin.");
    }

    const skipBuild = Boolean(args["skip-build"]);

    // The `buildTarget` export of an existing build is authoritative; the vite
    // config is a static fallback for projects that have not been built yet.
    let target: AdapterTarget | null = skipBuild ? await readBuildTarget(root) : null;
    target ??= detectAdapterTarget(project);

    if (target === "netlify" || target === "vercel") {
      printPlatformGuidance(target);
      process.exitCode = 1;
      return;
    }

    const port = requirePositiveInteger(args.port ?? process.env.PORT, "port", 3000);

    if (!skipBuild) {
      const { buildTarget } = await runBuild(root);
      target = normalizeAdapterTarget(buildTarget) ?? target;

      if (target === "netlify" || target === "vercel") {
        printPlatformGuidance(target);
        process.exitCode = 1;
        return;
      }
    }

    const serverEntry = resolve(root, SERVER_ENTRY);
    if (!existsSync(serverEntry)) {
      throw new Error(
        `Missing ${SERVER_ENTRY}. Run \`pracht build\` first, or drop --skip-build to build automatically.`,
      );
    }

    if (target === "cloudflare") {
      const wranglerBin = resolveWranglerBin(root);
      if (!wranglerBin) {
        throw new Error(
          [
            "`pracht preview` needs wrangler to serve Cloudflare builds, but it was not found in node_modules or on your PATH.",
            `Install it with \`${installCommand("wrangler", { dev: true, root })}\` and re-run \`pracht preview\`.`,
          ].join("\n"),
        );
      }

      if (!findWranglerConfig(root)) {
        throw new Error(
          [
            "`pracht preview` needs a wrangler config (wrangler.jsonc, wrangler.json, or wrangler.toml) with your Worker's name, compatibility date, and bindings.",
            'Create one with an `"assets": { "binding": "ASSETS", "run_worker_first": true }` block — see https://pracht.resynapse.dev/docs/adapters/cloudflare#wrangler-config for a full example.',
          ].join("\n"),
        );
      }

      console.log(`\n  Previewing Cloudflare build with wrangler dev on port ${port}...\n`);
      spawnPreviewProcess(wranglerBin, ["dev", "--port", String(port)], { cwd: root });
      return;
    }

    if (target === "static") {
      console.log(
        `\n  Previewing static export (dist/client) → http://localhost:${port}\n` +
          "  Production deploys need no server: upload dist/client to any static host.\n",
      );
    } else {
      console.log(`\n  Previewing production build → http://localhost:${port}\n`);
    }
    spawnPreviewProcess(process.execPath, [serverEntry], {
      cwd: root,
      env: { ...process.env, PORT: String(port) },
    });
  },
});

export function detectAdapterTarget(project: Pick<ProjectConfig, "rawConfig">): AdapterTarget {
  const source = project.rawConfig;

  if (/\bcloudflareAdapter\s*\(/.test(source) || source.includes("@pracht/adapter-cloudflare")) {
    return "cloudflare";
  }

  if (/\bvercelAdapter\s*\(/.test(source) || source.includes("@pracht/adapter-vercel")) {
    return "vercel";
  }

  if (/\bnetlifyAdapter\s*\(/.test(source) || source.includes("@pracht/adapter-netlify")) {
    return "netlify";
  }

  // The static entry's main-guard starts a tiny static file server, so the
  // generic `node dist/server/server.js` preview path serves dist/client.
  if (/\bstaticAdapter\s*\(/.test(source) || source.includes("@pracht/adapter-static")) {
    return "static";
  }

  return "node";
}

export function normalizeAdapterTarget(value: unknown): AdapterTarget | null {
  return typeof value === "string" && ADAPTER_TARGETS.has(value) ? (value as AdapterTarget) : null;
}

export function resolveWranglerBin(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const binNames =
    process.platform === "win32" ? ["wrangler.cmd", "wrangler.exe", "wrangler"] : ["wrangler"];
  const searchDirs = [
    resolve(root, "node_modules/.bin"),
    ...(env.PATH ?? "").split(delimiter).filter(Boolean),
  ];

  for (const dir of searchDirs) {
    for (const name of binNames) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }

  return null;
}

async function readBuildTarget(root: string): Promise<AdapterTarget | null> {
  const serverEntry = resolve(root, SERVER_ENTRY);
  if (!existsSync(serverEntry)) return null;

  try {
    const serverMod = readServerEntry(await import(pathToFileURL(serverEntry).href));
    return normalizeAdapterTarget(serverMod.adapterId);
  } catch {
    return null;
  }
}

function printPlatformGuidance(target: "netlify" | "vercel"): void {
  if (target === "netlify") {
    console.log(
      [
        "",
        "  The Netlify adapter relies on Netlify Functions and CDN behavior, so `pracht preview` does not emulate it.",
        "",
        "  Use Netlify's own local runtime instead:",
        "",
        "    pracht build && netlify dev",
        "",
        "  To build and deploy with the configured Netlify project, run: netlify deploy --build --prod",
        "",
      ].join("\n"),
    );
    return;
  }

  console.log(
    [
      "",
      "  The Vercel adapter has no faithful local production runtime, so `pracht preview` does not emulate it.",
      "",
      "  To exercise the Vercel build output locally, use Vercel's own tooling:",
      "",
      "    vercel build   # reproduce the production build (.vercel/output) with your project settings",
      "    vercel dev     # run a local Vercel development environment",
      "",
      "  To ship the output of `pracht build`, run: vercel deploy --prebuilt",
      "",
    ].join("\n"),
  );
}

const STOP_SIGNALS: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

/**
 * `kill <pid>` reaches only the preview process, not the server it started:
 * pass the signal on so the server does not outlive preview and keep the port.
 * Returns a function that stops forwarding.
 */
export function forwardStopSignals(
  child: ChildProcess,
  target: NodeJS.EventEmitter = process,
): () => void {
  const forward = (signal: NodeJS.Signals) => {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  };
  for (const signal of STOP_SIGNALS) target.on(signal, forward);
  return () => {
    for (const signal of STOP_SIGNALS) target.off(signal, forward);
  };
}

function spawnPreviewProcess(
  command: string,
  commandArgs: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv },
): void {
  const child = spawn(command, commandArgs, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: "inherit",
  });

  const stopForwarding = forwardStopSignals(child);

  child.on("close", (code) => {
    stopForwarding();
    process.exitCode = code ?? 0;
  });

  child.on("error", (error) => {
    console.error(`Failed to start preview process: ${error.message}`);
    process.exitCode = 1;
  });
}
