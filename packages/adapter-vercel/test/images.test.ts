import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const LOADER_CHUNK = "const u = `/_vercel/image?url=${encodeURIComponent(s)}&w=${w}`;\n";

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
      "vercelAdapter({ images: { sizes } }) must be a non-empty list of at most 50 distinct integers from 1 to",
    );
    expect(() => write(root, { images: { sizes: [640, 1.5] } })).toThrow(/got 1\.5\.$/);
    expect(() => write(root, { images: { qualities: [75, 101] } })).toThrow(
      "vercelAdapter({ images: { qualities } }) must be a non-empty list of at most 20 distinct integers from 1 to 100; got 101.",
    );
    expect(existsSync(join(root, ".vercel/output"))).toBe(false);
  });

  it("rejects undefined entries and holes instead of writing null", () => {
    const root = createBuildRoot();
    expect(() => write(root, { images: { sizes: [640, undefined as never, 0] } })).toThrow(
      /images: \{ sizes \} \}\) must be .*; got undefined\.$/,
    );
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [640, , 1080] as number[];
    expect(() => write(root, { images: { sizes: sparse } })).toThrow(/got undefined\.$/);
    // eslint-disable-next-line no-sparse-arrays
    const sparseQualities = [, 75] as number[];
    expect(() => write(root, { images: { qualities: sparseQualities } })).toThrow(
      /images: \{ qualities \} \}\) must be .*; got undefined\.$/,
    );
    expect(() => write(root, { images: { sizes: ["640"] as never } })).toThrow(/got "640"\.$/);
  });

  it("enforces the limits and enums of Vercel's images schema", () => {
    const root = createBuildRoot();
    const range = (count: number, from = 1) => Array.from({ length: count }, (_, i) => from + i);

    // Limits apply after deduplication.
    write(root, { images: { sizes: [...range(50), ...range(50)], qualities: range(20) } });
    expect((readConfig(root).images as { sizes: number[] }).sizes).toHaveLength(50);
    expect(() => write(root, { images: { sizes: range(51) } })).toThrow(
      "images: { sizes } }) must be a non-empty list of at most 50 distinct integers from 1 to 9007199254740991, not 51 distinct values.",
    );
    expect(() => write(root, { images: { qualities: range(21) } })).toThrow(
      "not 21 distinct values.",
    );
    expect(() =>
      write(root, { images: { domains: range(51).map((i) => `cdn${i}.example.com`) } }),
    ).toThrow("vercelAdapter({ images: { domains } }) must be at most 50 entries, not 51.");
    expect(() =>
      write(root, {
        images: { localPatterns: range(28).map((i) => ({ pathname: `^/p${i}/.*$` })) },
      }),
    ).toThrow("images: { localPatterns } }) must be at most 27 entries, not 28.");
    expect(() => write(root, { images: { minimumCacheTTL: 0 } })).toThrow(
      "vercelAdapter({ images: { minimumCacheTTL } }) must be an integer from 1 to 315360000 seconds; got 0.",
    );
    expect(() => write(root, { images: { minimumCacheTTL: 60.5 } })).toThrow("got 60.5.");
    expect(() => write(root, { images: { contentDispositionType: "download" as never } })).toThrow(
      'vercelAdapter({ images: { contentDispositionType } }) must be "inline" or "attachment"; got "download".',
    );
    expect(() => write(root, { images: { formats: [] } })).toThrow(
      "vercelAdapter({ images: { formats } }) must be a non-empty list of image/avif, image/webp, image/jpeg, image/png",
    );
    expect(() => write(root, { images: { formats: ["image/gif" as never] } })).toThrow(
      'got "image/gif".',
    );
    expect(() =>
      write(root, {
        images: { remotePatterns: [{ protocol: "ftp" as never, hostname: "cdn.example" }] },
      }),
    ).toThrow(
      'vercelAdapter({ images: { remotePatterns[].protocol } }) must be "http" or "https"; got "ftp".',
    );
    write(root, { images: { minimumCacheTTL: 315_360_000, contentDispositionType: "attachment" } });
    expect(readConfig(root).images).toMatchObject({
      minimumCacheTTL: 315_360_000,
      contentDispositionType: "attachment",
    });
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
    const missing = createBuildRoot(LOADER_CHUNK);
    const missingContext = buildContext(missing);
    finalizeVercelBuild(missingContext, {});
    expect(missingContext.warnings).toEqual([
      expect.stringContaining(
        "dist/server/chunks/routes.js contains a /_vercel/image?url= URL, so the app looks like it uses vercelLoader (a heuristic)",
      ),
    ]);
    expect(missingContext.warnings[0]).toContain("set vercelAdapter({ images: true })");

    const enabled = createBuildRoot(LOADER_CHUNK);
    const enabledContext = buildContext(enabled);
    finalizeVercelBuild(enabledContext, { images: true });
    expect(enabledContext.warnings).toEqual([]);

    const unused = createBuildRoot();
    const unusedContext = buildContext(unused);
    finalizeVercelBuild(unusedContext, {});
    expect(unusedContext.warnings).toEqual([]);
  });

  it("warns when only a browser bundle uses vercelLoader", () => {
    // `!import.meta.env.SSR && <Image loader={vercelLoader} />` in an island
    // leaves the loader out of the server build entirely.
    const root = createBuildRoot();
    mkdirSync(join(root, "dist/client/assets"), { recursive: true });
    writeFileSync(join(root, "dist/client/assets/Gallery-abc123.js"), LOADER_CHUNK, "utf-8");
    const context = buildContext(root);
    finalizeVercelBuild(context, {});
    expect(context.warnings).toEqual([
      expect.stringContaining(
        "dist/client/assets/Gallery-abc123.js contains a /_vercel/image?url=",
      ),
    ]);
  });

  it("does not warn about text that merely names the endpoint", () => {
    const root = createBuildRoot(
      'const docs = "Vercel serves optimized images from /_vercel/image once enabled.";\n',
    );
    mkdirSync(join(root, "dist/client/assets"), { recursive: true });
    writeFileSync(
      join(root, "dist/client/assets/docs.js"),
      "export const note = 'see /_vercel/image in the Build Output API docs';\n",
      "utf-8",
    );
    // Prerendered prose is never scanned for this warning.
    writeFileSync(
      join(root, "dist/client/index.html"),
      "<p>Requests look like <code>/_vercel/image?url=%2Fa.jpg&amp;w=640&amp;q=75</code>.</p>",
      "utf-8",
    );
    const context = buildContext(root);
    finalizeVercelBuild(context, {});
    expect(context.warnings).toEqual([]);
  });

  it("warns when prerendered pages request widths or qualities the config does not allow", () => {
    const page = (urls: string[]) =>
      `<img src="${urls[0]}" srcset="${urls.map((url, i) => `${url} ${i + 1}x`).join(", ")}">`;
    const url = (w: number, q: number) => `/_vercel/image?url=%2Fa.jpg&amp;w=${w}&amp;q=${q}`;

    const allowed = createBuildRoot();
    writeFileSync(join(allowed, "dist/client/index.html"), page([url(640, 75), url(1080, 75)]));
    const allowedContext = buildContext(allowed);
    finalizeVercelBuild(allowedContext, { images: true });
    expect(allowedContext.warnings).toEqual([]);

    const rejected = createBuildRoot();
    mkdirSync(join(rejected, "dist/client/gallery"), { recursive: true });
    writeFileSync(
      join(rejected, "dist/client/gallery/index.html"),
      page([url(500, 75), url(640, 90)]),
    );
    const rejectedContext = buildContext(rejected);
    finalizeVercelBuild(rejectedContext, { images: { qualities: [50, 90] } });
    expect(rejectedContext.warnings).toEqual([
      expect.stringContaining(
        "prerendered pages (first: gallery/index.html) request /_vercel/image with widths 500 missing from images.sizes and qualities 75 missing from images.qualities.",
      ),
    ]);
  });

  it("reads image URLs whose source contains an apostrophe", () => {
    // encodeURIComponent keeps `'`, so it appears unescaped inside the attribute.
    const root = createBuildRoot();
    writeFileSync(
      join(root, "dist/client/index.html"),
      `<img src="/_vercel/image?url=%2FO'Neil.jpg&amp;w=640&amp;q=81" alt="">`,
    );
    const context = buildContext(root);
    finalizeVercelBuild(context, { images: { sizes: [1920], qualities: [75] } });
    expect(context.warnings).toEqual([
      expect.stringContaining("widths 640 missing from images.sizes and qualities 81 missing"),
    ]);
  });

  it("ignores optimizer URLs outside image attributes and other deployments' optimizers", () => {
    const root = createBuildRoot();
    writeFileSync(
      join(root, "dist/client/index.html"),
      "<code>/_vercel/image?url=%2Fa.jpg&amp;w=500&amp;q=90</code>" +
        '<img src="https://other.example/_vercel/image?url=%2Fa.jpg&amp;w=500&amp;q=90" alt="">',
    );
    const context = buildContext(root);
    finalizeVercelBuild(context, { images: { qualities: [75] } });
    expect(context.warnings).toEqual([]);
  });
});
