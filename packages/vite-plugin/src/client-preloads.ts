import type { Plugin, ResolveModulePreloadDependenciesFn } from "vite";

import { PRACHT_CLIENT_MODULE_ID } from "./plugin-assets.ts";

/**
 * Vite preloads the target of an import() alongside its dependencies. If the
 * client entry already imports every dependency, import() is the only request
 * left. Listing its target again costs a second hashed URL per route.
 */
export function createClientPreloadPlugin(): Plugin {
  const loaded = new Set<string>();
  const withoutCss = new Set<string>();
  let entry: string | undefined;

  const resolveDependencies: ResolveModulePreloadDependenciesFn = (file, deps, host) => {
    if (
      host.hostType === "js" &&
      host.hostId === entry &&
      deps.includes(file) &&
      deps.every((dep) => withoutCss.has(dep) && (dep === file || loaded.has(dep)))
    ) {
      return [];
    }
    return deps;
  };

  return {
    name: "pracht:client-preloads",
    apply: "build",
    config(config, env) {
      const preload = config.build?.modulePreload;
      if (
        env.isSsrBuild ||
        config.experimental?.renderBuiltUrl ||
        preload === false ||
        (typeof preload === "object" && preload.resolveDependencies)
      )
        return;
      return { build: { modulePreload: { resolveDependencies } } };
    },
    generateBundle(_options, bundle) {
      if (this.environment?.config.consumer === "server") return;
      entry = undefined;
      loaded.clear();
      withoutCss.clear();
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== "chunk") continue;
        if (chunk.facadeModuleId === PRACHT_CLIENT_MODULE_ID) {
          entry = chunk.fileName;
          for (const dep of chunk.imports) loaded.add(dep);
        }
        // Vite waits for CSS before starting import(). Keep its parallel
        // preload in that case, and whenever CSS information is unavailable.
        if (chunk.viteMetadata?.importedCss?.size === 0) withoutCss.add(chunk.fileName);
      }
    },
  };
}
