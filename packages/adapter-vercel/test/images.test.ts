import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { PrachtAdapterBuildContext } from "@pracht/core/adapter";

import {
  DEFAULT_DEVICE_SIZES,
  DEFAULT_IMAGE_SIZES,
  getImageProps,
  vercelLoader,
} from "../../image/src/index.ts";
import {
  finalizeVercelBuild,
  VERCEL_DEFAULT_IMAGE_SIZES,
  writeVercelBuildOutput,
  type VercelBuildOutputOptions,
} from "../src/build-output.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function createBuildRoot(serverSource = "export default {}\n"): string {
  const root = mkdtempSync(join(tmpdir(), "pracht-vercel-images-"));
  roots.push(root);
  mkdirSync(join(root, "dist/client"), { recursive: true });
  mkdirSync(join(root, "dist/server/chunks"), { recursive: true });
  writeFileSync(join(root, "dist/server/server.js"), "export default {}\n", "utf-8");
  writeFileSync(join(root, "dist/server/chunks/routes.js"), serverSource, "utf-8");
  return root;
}

function readConfig(root: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(root, ".vercel/output/config.json"), "utf-8"));
}

function write(root: string, options: Partial<VercelBuildOutputOptions> = {}): void {
  writeVercelBuildOutput({
    frameworkVersion: "0.0.0-test",
    isgManifest: {},
    root,
    staticRoutes: ["/"],
    ...options,
  });
}

function buildContext(root: string): PrachtAdapterBuildContext & { warnings: string[] } {
  const warnings: string[] = [];
  return {
    root,
    clientDir: join(root, "dist/client"),
    publicDir: join(root, "public"),
    publicDirLabel: "public",
    base: "/",
    trailingSlash: "ignore",
    frameworkVersion: "9.9.9",
    serverEntry: {},
    pages: ["/"],
    onDemandPages: [],
    isgManifest: {},
    headersManifest: {},
    markdownRoutes: [],
    markdownFiles: [],
    contentArtifacts: [],
    staticRoutes: [],
    log: () => {},
    warn: (message) => warnings.push(message),
    warnings,
  };
}

/** Every `w` value `<Image>` puts in a `/_vercel/image` URL for these props. */
function requestedWidths(props: Parameters<typeof getImageProps>[0]): number[] {
  const img = getImageProps({ loader: vercelLoader, ...props }) as {
    src: string;
    srcset?: string;
  };
  const urls = [img.src, ...(img.srcset?.split(", ").map((entry) => entry.split(" ")[0]) ?? [])];
  return urls.map((url) => {
    const parsed = new URL(url, "https://example.com");
    expect(parsed.pathname).toBe("/_vercel/image");
    return Number(parsed.searchParams.get("w"));
  });
}

describe("Vercel image optimization config", () => {
  it("defaults sizes to the union of @pracht/image's breakpoints", () => {
    expect(VERCEL_DEFAULT_IMAGE_SIZES).toEqual(
      [...new Set([...DEFAULT_IMAGE_SIZES, ...DEFAULT_DEVICE_SIZES])].sort((a, b) => a - b),
    );
  });

  it("allows exactly the widths <Image> requests through vercelLoader", () => {
    const requested = new Set<number>();
    const add = (widths: number[]) => widths.forEach((width) => requested.add(width));

    for (let width = 1; width <= 4000; width++) {
      add(requestedWidths({ src: "/a.jpg", alt: "", width, height: 100 }));
      add(requestedWidths({ src: "/a.jpg", alt: "", width, height: 100, sizes: `${width}px` }));
    }
    for (const sizes of [
      undefined,
      "100vw",
      "50vw",
      "1vw",
      "(max-width: 640px) 100vw, 33vw",
      "(min-width: 1024px) 25vw, 90vw",
    ]) {
      add(requestedWidths({ src: "/a.jpg", alt: "", fill: true, sizes }));
      add(requestedWidths({ src: "/a.jpg", alt: "", width: 800, height: 600, sizes }));
    }
    add(
      requestedWidths({
        src: { src: "/b.jpg", width: 1200, height: 800 },
        alt: "",
        quality: 90,
      }),
    );

    expect([...requested].sort((a, b) => a - b)).toEqual(VERCEL_DEFAULT_IMAGE_SIZES);
  });

  it("writes no images entry unless enabled", () => {
    const root = createBuildRoot();
    write(root);
    expect(readConfig(root)).not.toHaveProperty("images");

    write(root, { images: false });
    expect(readConfig(root)).not.toHaveProperty("images");
  });

  it("writes the defaults for images: true", () => {
    const root = createBuildRoot();
    write(root, { images: true });

    expect(readConfig(root).images).toEqual({
      domains: [],
      sizes: [...VERCEL_DEFAULT_IMAGE_SIZES],
    });
    expect(readConfig(root).version).toBe(3);
  });

  it("writes custom sizes sorted and deduplicated, with the remaining fields as given", () => {
    const root = createBuildRoot();
    write(root, {
      images: {
        sizes: [1200, 320, 320, 640],
        domains: ["cdn.example.com"],
        remotePatterns: [{ protocol: "https", hostname: "^images\\.example\\.com$" }],
        localPatterns: [{ pathname: "^/photos/.*$" }],
        qualities: [90, 50, 75],
        minimumCacheTTL: 3600,
        formats: ["image/avif", "image/webp"],
        dangerouslyAllowSVG: false,
        contentSecurityPolicy: "script-src 'none'; sandbox;",
        contentDispositionType: "inline",
      },
    });

    expect(readConfig(root).images).toEqual({
      sizes: [320, 640, 1200],
      domains: ["cdn.example.com"],
      remotePatterns: [{ protocol: "https", hostname: "^images\\.example\\.com$" }],
      localPatterns: [{ pathname: "^/photos/.*$" }],
      qualities: [50, 75, 90],
      minimumCacheTTL: 3600,
      formats: ["image/avif", "image/webp"],
      dangerouslyAllowSVG: false,
      contentSecurityPolicy: "script-src 'none'; sandbox;",
      contentDispositionType: "inline",
    });
  });

  it("rejects sizes and qualities Vercel cannot serve before writing anything", () => {
    const root = createBuildRoot();
    expect(() => write(root, { images: { sizes: [] } })).toThrow(
      "vercelAdapter({ images: { sizes } }) must be a non-empty list of integers from 1 to",
    );
    expect(() => write(root, { images: { sizes: [640, 1.5] } })).toThrow(/got 1\.5\./);
    expect(() => write(root, { images: { qualities: [75, 101] } })).toThrow(
      "vercelAdapter({ images: { qualities } }) must be a non-empty list of integers from 1 to 100; got 101.",
    );
  });

  it("writes the images option from the adapter's finalizeBuild", () => {
    const root = createBuildRoot();
    finalizeVercelBuild(buildContext(root), { images: { domains: ["cdn.example.com"] } });

    expect(readConfig(root).images).toEqual({
      domains: ["cdn.example.com"],
      sizes: [...VERCEL_DEFAULT_IMAGE_SIZES],
    });
  });

  it("warns when the server bundle uses vercelLoader without images enabled", () => {
    const loaderChunk = "const u = `/_vercel/image?url=${encodeURIComponent(s)}&w=${w}`;\n";

    const missing = createBuildRoot(loaderChunk);
    const missingContext = buildContext(missing);
    finalizeVercelBuild(missingContext, {});
    expect(missingContext.warnings).toEqual([
      expect.stringContaining("Set vercelAdapter({ images: true })"),
    ]);

    const enabled = createBuildRoot(loaderChunk);
    const enabledContext = buildContext(enabled);
    finalizeVercelBuild(enabledContext, { images: true });
    expect(enabledContext.warnings).toEqual([]);

    const unused = createBuildRoot();
    const unusedContext = buildContext(unused);
    finalizeVercelBuild(unusedContext, {});
    expect(unusedContext.warnings).toEqual([]);
  });
});
