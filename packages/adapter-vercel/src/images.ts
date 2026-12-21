import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

/**
 * Build-time support for `vercelAdapter({ images })`: the Build Output API
 * `images` entry and the build warnings around it. Loaded only through
 * `build-output.ts`, never by the edge runtime.
 */

/**
 * Every width `<Image>` from `@pracht/image` requests with its default
 * breakpoints: the union of `DEFAULT_IMAGE_SIZES` and `DEFAULT_DEVICE_SIZES`.
 * Copied rather than imported so the adapter does not depend on
 * `@pracht/image`; `test/images.test.ts` fails if the two drift.
 */
export const VERCEL_DEFAULT_IMAGE_SIZES: readonly number[] = [
  16, 32, 48, 64, 96, 128, 256, 384, 640, 750, 828, 1080, 1200, 1920, 2048, 3840,
];

/** A remote source allowed by `images.remotePatterns`; fields are anchored regex strings. */
export interface VercelImageRemotePattern {
  protocol?: "http" | "https";
  hostname: string;
  port?: string;
  pathname?: string;
  search?: string;
}

/** A local source allowed by `images.localPatterns`; fields are anchored regex strings. */
export interface VercelImageLocalPattern {
  pathname?: string;
  search?: string;
}

/**
 * The Build Output API `images` configuration that enables `/_vercel/image`,
 * the endpoint `vercelLoader` from `@pracht/image` targets.
 */
export interface VercelImagesOptions {
  /**
   * Widths Vercel may resize to (at most 50). Defaults to every width
   * `<Image>` requests with its default breakpoints; list the union of your
   * `deviceSizes` and `imageSizes` if `configureImage()` changes them.
   */
  sizes?: readonly number[];
  /** External hostnames allowed as sources (at most 50). Defaults to none. */
  domains?: readonly string[];
  remotePatterns?: readonly VercelImageRemotePattern[];
  /** Local sources allowed. Leave unset to allow every same-deployment path. */
  localPatterns?: readonly VercelImageLocalPattern[];
  /**
   * Allowed `q` values (1-100, at most 20). Leave unset to allow every
   * quality. When set, it must include `configureImage({ quality })` (default
   * `75`) and every per-image `quality`.
   */
  qualities?: readonly number[];
  /** Seconds Vercel caches an optimized image (1 to 315360000). */
  minimumCacheTTL?: number;
  formats?: readonly ("image/avif" | "image/webp" | "image/jpeg" | "image/png")[];
  dangerouslyAllowSVG?: boolean;
  contentSecurityPolicy?: string;
  contentDispositionType?: "inline" | "attachment";
}

/** `vercelAdapter({ images })`: `true` writes the defaults. */
export type VercelImagesOption = boolean | VercelImagesOptions;

/** Item limits of Vercel's `images` schema. */
const MAX_ITEMS = {
  sizes: 50,
  qualities: 20,
  domains: 50,
  remotePatterns: 51,
  localPatterns: 27,
  formats: 4,
} as const;
const MAX_CACHE_TTL = 315_360_000;
const CONTENT_DISPOSITION_TYPES = ["inline", "attachment"];
const IMAGE_FORMATS = ["image/avif", "image/webp", "image/jpeg", "image/png"];
const REMOTE_PROTOCOLS = ["http", "https"];

function fail(name: string, requirement: string, ...got: [unknown?]): never {
  const shown = typeof got[0] === "string" ? JSON.stringify(got[0]) : String(got[0]);
  throw new Error(
    `vercelAdapter({ images: { ${name} } }) must be ${requirement}` +
      (got.length > 0 ? `; got ${shown}.` : "."),
  );
}

function assertMaxItems(name: keyof typeof MAX_ITEMS, values: unknown): void {
  if (values === undefined) return;
  if (!Array.isArray(values)) fail(name, "an array", values);
  if (values.length > MAX_ITEMS[name]) {
    fail(name, `at most ${MAX_ITEMS[name]} entries, not ${values.length}`);
  }
}

function assertIntegerList(
  name: "sizes" | "qualities",
  values: unknown,
  min: number,
  max: number,
): number[] {
  const requirement = `a non-empty list of at most ${MAX_ITEMS[name]} distinct integers from ${min} to ${max}`;
  if (!Array.isArray(values) || values.length === 0) fail(name, requirement);
  // An indexed loop visits holes in sparse arrays as `undefined`.
  for (let index = 0; index < values.length; index++) {
    const value: unknown = values[index];
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
      fail(name, requirement, value);
    }
  }
  const unique = [...new Set(values as number[])].sort((a, b) => a - b);
  if (unique.length > MAX_ITEMS[name]) {
    fail(name, `${requirement}, not ${unique.length} distinct values`);
  }
  return unique;
}

/** The `images` entry of `config.json`, or `undefined` when images are not enabled. */
export function resolveVercelImagesConfig(
  images: VercelImagesOption | undefined,
): Record<string, unknown> | undefined {
  if (!images) return undefined;
  const {
    sizes = VERCEL_DEFAULT_IMAGE_SIZES,
    domains = [],
    qualities,
    ...rest
  } = images === true ? {} : images;

  assertMaxItems("domains", domains);
  assertMaxItems("remotePatterns", rest.remotePatterns);
  assertMaxItems("localPatterns", rest.localPatterns);
  assertMaxItems("formats", rest.formats);
  if (rest.formats !== undefined) {
    if (rest.formats.length === 0)
      fail("formats", `a non-empty list of ${IMAGE_FORMATS.join(", ")}`);
    for (const format of rest.formats as unknown[]) {
      if (!IMAGE_FORMATS.includes(format as string)) {
        fail("formats", `a list of ${IMAGE_FORMATS.join(", ")}`, format);
      }
    }
  }
  for (const pattern of (rest.remotePatterns ?? []) as readonly { protocol?: unknown }[]) {
    if (pattern.protocol !== undefined && !REMOTE_PROTOCOLS.includes(pattern.protocol as string)) {
      fail("remotePatterns[].protocol", '"http" or "https"', pattern.protocol);
    }
  }
  const ttl = rest.minimumCacheTTL;
  if (ttl !== undefined && (!Number.isInteger(ttl) || ttl < 1 || ttl > MAX_CACHE_TTL)) {
    fail("minimumCacheTTL", `an integer from 1 to ${MAX_CACHE_TTL} seconds`, ttl);
  }
  const disposition = rest.contentDispositionType;
  if (disposition !== undefined && !CONTENT_DISPOSITION_TYPES.includes(disposition)) {
    fail("contentDispositionType", '"inline" or "attachment"', disposition);
  }

  return {
    ...rest,
    domains: [...domains],
    sizes: assertIntegerList("sizes", sizes, 1, Number.MAX_SAFE_INTEGER),
    ...(qualities !== undefined
      ? { qualities: assertIntegerList("qualities", qualities, 1, 100) }
      : {}),
  };
}

/**
 * The start of every URL `vercelLoader` builds. Specific enough that prose
 * naming the endpoint does not match; finding it is still a heuristic.
 */
const VERCEL_LOADER_URL = "/_vercel/image?url=";

function* emittedFiles(dir: string, extension: RegExp): Generator<string> {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && extension.test(entry.name)) yield join(entry.parentPath, entry.name);
  }
}

/**
 * The first emitted server or client script containing a `vercelLoader` URL,
 * relative to `root`, or `undefined`. A heuristic for "the app uses
 * `vercelLoader`": client scripts are included because an island may render
 * `<Image>` in the browser only.
 */
export function findVercelLoaderUsage(root: string, dirs: readonly string[]): string | undefined {
  for (const dir of dirs) {
    for (const file of emittedFiles(dir, /\.m?js$/)) {
      if (readFileSync(file, "utf-8").includes(VERCEL_LOADER_URL)) {
        return relative(root, file).split(sep).join("/");
      }
    }
  }
  return undefined;
}

/** Double-quoted `src`/`srcset` values, the form the server renderer emits. */
const IMAGE_ATTRIBUTE_PATTERN = /\s(?:src|srcset)="([^"]*)"/g;

/** This deployment's optimizer URLs in an `src` or `srcset` value. */
function vercelLoaderUrls(attribute: string): string[] {
  return attribute
    .replaceAll("&amp;", "&")
    .split(/,\s+/)
    .map((candidate) => candidate.trim().split(/\s+/)[0] ?? "")
    .filter((url) => url.startsWith(VERCEL_LOADER_URL));
}

/**
 * Describes `/_vercel/image` URLs in prerendered HTML whose `w` or `q` the
 * `images` config does not allow (Vercel answers those with an error), or
 * returns `undefined`. Pages rendered per request are not checked.
 */
export function describeDisallowedVercelImageUrls(
  clientDir: string,
  imagesConfig: Record<string, unknown>,
): string | undefined {
  const sizes = new Set(imagesConfig.sizes as number[]);
  const qualities = imagesConfig.qualities ? new Set(imagesConfig.qualities as number[]) : null;
  const widths = new Set<string>();
  const qs = new Set<string>();
  let example: string | undefined;

  for (const file of emittedFiles(clientDir, /\.html$/)) {
    const html = readFileSync(file, "utf-8");
    const urls = [...html.matchAll(IMAGE_ATTRIBUTE_PATTERN)].flatMap(([, value]) =>
      vercelLoaderUrls(value ?? ""),
    );
    for (const url of urls) {
      const params = new URLSearchParams(url.slice(url.indexOf("?") + 1));
      const w = params.get("w");
      const q = params.get("q");
      const badWidth = w !== null && !sizes.has(Number(w));
      const badQuality = q !== null && qualities !== null && !qualities.has(Number(q));
      if (badWidth) widths.add(w);
      if (badQuality) qs.add(q);
      if ((badWidth || badQuality) && !example) {
        example = relative(clientDir, file).split(sep).join("/");
      }
    }
  }

  if (!example) return undefined;
  const parts = [
    widths.size > 0 ? `widths ${[...widths].join(", ")} missing from images.sizes` : "",
    qs.size > 0 ? `qualities ${[...qs].join(", ")} missing from images.qualities` : "",
  ].filter(Boolean);
  return (
    `prerendered pages (first: ${example}) request /_vercel/image with ${parts.join(" and ")}. ` +
    "Vercel answers those requests with 400, so the images do not load. Add the values to vercelAdapter({ images })."
  );
}
