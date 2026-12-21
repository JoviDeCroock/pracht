# Images

`@pracht/image` provides a responsive, CLS-safe `<Image>` component for Preact
apps plus pluggable optimization backends per deployment target. The design
mirrors next/image's loader pattern: the component decides *which* widths to
render, a loader decides *what URL* serves each width.

```bash
pnpm add @pracht/image
# For the built-in optimization endpoint (Node runtimes):
pnpm add sharp
```

## `<Image>`

```tsx
import { Image } from "@pracht/image";

<Image
  src="/banner.jpg"
  alt="Pracht banner"
  width={1200}
  height={280}
  sizes="(max-width: 1200px) 100vw, 1200px"
  priority
/>;
```

The component renders a plain `<img>` — it is SSR-safe, needs no hydration,
and ships zero client runtime beyond the component itself.

- **`src`** (required) — a path (`/banner.jpg`) or absolute URL, passed to the
  loader.
- **`alt`** (required) — use `alt=""` for decorative images.
- **`width` / `height`** (required unless `fill`) — intrinsic dimensions so
  the browser reserves space and avoids layout shift. In dev, missing
  dimensions log a `console.error`.
- **`fill`** — stretch to the nearest positioned ancestor instead
  (`position: absolute; inset: 0`), matching next/image ergonomics. Combine
  with `style={{ objectFit: "cover" }}` as needed. Defaults `sizes` to
  `100vw`.
- **`sizes`** — standard `sizes` attribute. When present (or in `fill` mode)
  the srcset uses `w` descriptors across the device-size breakpoints;
  otherwise a fixed image gets `1x`/`2x` candidates snapped to the breakpoint
  list so caches stay small.
- **`quality`** — loader quality hint, default `75`.
- **`placeholder`** — `"blur"` paints a tiny inline preview behind the image
  while it loads (see below). Defaults to `"empty"`.
- **`blurDataURL`** — the `data:image/…` URI used by `placeholder="blur"`.
  Supplied automatically when `src` is a `?pracht` import.
- **`priority`** — for above-the-fold images: switches the default
  `loading="lazy"` + `decoding="async"` to `loading="eager"` +
  `fetchpriority="high"`.
- **`loader`** — per-component loader override.

## Build-time imports (`?pracht`)

`@pracht/image/vite` exports `prachtImage()`, a Vite plugin that turns image
imports carrying the `?pracht` query into typed metadata modules:

```ts
// vite.config.ts — opt-in: the main pracht() plugin does NOT include it.
import { prachtImage } from "@pracht/image/vite";

export default {
  plugins: [prachtImage(), pracht({ /* … */ })],
};
```

```tsx
import hero from "./hero.jpg?pracht";
// hero: { src, width, height, blurDataURL }

<Image src={hero} alt="Hero" placeholder="blur" />;
```

- **`src`** goes through Vite's normal asset pipeline: source-directory
  imports get hashed file names, while root-relative imports from `publicDir`
  keep their stable public names; `base` and dev serving behave exactly like
  the corresponding plain asset import.
- **`width`/`height`** come from sharp metadata with EXIF orientation applied
  (a portrait photo whose raster is stored rotated reports its *display*
  dimensions), so `<Image src={hero}>` gets intrinsic sizing — and no layout
  shift — without repeating dimensions by hand.
- **`blurDataURL`** is a tiny (8px-wide) WebP data URI generated at build
  time. SVG imports skip it (vectors scale cleanly) but still provide
  dimensions; animated GIFs blur their first frame; CMYK JPEGs convert to
  sRGB.
- sharp is required at build time (it stays an optional peer dependency; the
  plugin fails with an install hint when missing). It never ships to any
  runtime bundle.
- In dev the same transform runs on demand and re-runs when the image file
  changes on disk.

For TypeScript, reference the shipped module declaration once (any `.d.ts`
in your app, or `"types": ["@pracht/image/client"]` in tsconfig):

```ts
/// <reference types="@pracht/image/client" />
```

## Static responsive variants

Add `pracht-static` to a source-directory import when the deployment should
serve prebuilt variants instead of a runtime image endpoint:

```tsx
import hero from "./hero.jpg?pracht&pracht-static";

<Image src={hero} alt="Hero" sizes="(max-width: 960px) 100vw, 960px" />;
```

The build creates content-hashed WebP files at the configured breakpoints,
adds them to `metadata.variants`, and lets `<Image>` render their `srcset`
directly. These static variants take precedence over the global loader; an
explicit `loader` prop still opts that individual image back into loader URL
generation. Output is cached in Vite's `cacheDir` by source bytes and transform
options, served directly by `pracht dev`, and emitted as ordinary client
assets for production, including when `build.assetsDir` is empty and assets
are placed directly at the output root. Cache entries are refreshed whenever
they are reused and dropped after 30 days without a hit, so edited images do
not leave their old encodes behind forever. The source original is not copied
when variants are available. Images that exist only in an SSR or hydration-disabled
route graph are written to `dist/client` so adapters and prerendered HTML share
the same public files; set `staticOutDir` when an integration serves a different
client directory.

```ts
prachtImage({
  staticWidths: [320, 640, 960, 1280, 1920],
  staticQuality: 75,
  // staticOutDir: "dist/client",
});
```

Widths above the intrinsic source width are omitted, and the intrinsic width
is always included, capped at WebP's 16383px per-side limit. An over-sized
panorama or extreme portrait therefore gets one clamped variant instead of
failing the build, and `staticWidths` rejects anything above 16383 outright.
SVG and animated sources retain their original encoded bytes instead of being
flattened into static WebP variants; those originals are still published to the
client asset directory when discovered only by an SSR or hydration-disabled
graph. Identical pass-through sources share one content-hashed URL while
retaining a live source if another copy is edited or removed during development.
Root-relative `publicDir` images remain stable, unprocessed public URLs
and bypass the configured runtime loader when statically imported. Static
variants require an absolute Vite `base` (`/` or a pathname such as `/docs/`);
a relative base cannot produce URLs that are correct at every prerendered route
depth and therefore fails explicitly.

`@pracht/markdown` uses this static query automatically for relative Markdown
images and turns the metadata into plain `<img>` markup with `getImageProps()`.
The exported helper is also available to other HTML compilers that need the
same loader, sizing, priority, and placeholder behavior as `<Image>` without
running a second Preact renderer.

## Blur placeholders

`placeholder="blur"` renders the `blurDataURL` as a CSS `background-image`
on the `<img>` itself (`background-size: cover`). This is deliberately
CSS-only:

- It is SSR-safe and needs **zero hydration** — `<Image>` stays a
  zero-runtime component and works with `hydration: "none"`. The real image
  simply covers the background as soon as it paints.
- No inline `on*` handlers are used (a JS `onload` fade would conflict with
  strict CSP setups), so there is no fade-out step; the swap is instant.
- **CSP:** the placeholder is an inline `style` attribute (as is `fill`), and
  style attributes are blocked by a policy whose `style-src` (or
  `style-src-attr`) lacks `'unsafe-inline'` — nonces and hashes do not apply
  to attributes. Under such a policy the image still renders; only the
  placeholder (and `fill` positioning) is silently dropped. Allow it with
  `style-src-attr 'unsafe-inline'` (scoped to attributes; safer than
  loosening `style-src` wholesale) and keep `img-src` including `data:` so
  the browser may load the inline WebP. See `docs/CSP.md`.
- Images with transparency show the placeholder through transparent regions —
  use `placeholder="empty"` (the default) for those.

`blurDataURL` can also be hand-provided (e.g. precomputed in a CMS). Values
are validated as well-formed `data:image/…` URIs before being interpolated
into the style attribute; anything else is ignored (with a dev warning), so a
hostile value cannot inject CSS. In dev, `placeholder="blur"` without any
`blurDataURL` logs a warning and renders without a placeholder.

## Loaders

A loader is `({ src, width, quality }) => string`.

| Loader | URL shape | Use with |
| --- | --- | --- |
| `defaultLoader` | `[base]/api/_pracht/image?url=…&w=…&q=…` | the built-in endpoint below |
| `cloudflareLoader` | `/cdn-cgi/image/width=…,quality=…,format=auto/<src>` | Cloudflare Image Resizing (zone feature must be enabled) |
| `vercelLoader` | `/_vercel/image?url=…&w=…&q=…` | Vercel Image Optimization (`vercelAdapter({ images })` writes the required `images` config; Vercel only serves widths in `images.sizes`) |
| `netlifyLoader` | `/.netlify/images?url=…&w=…&q=…` | Netlify Image CDN (`images.remote_images` required for remote sources) |
| `passthroughLoader` | `<src>` unchanged | static hosts without an image service (srcset is omitted) |

Configure globally once, in a module that also re-exports `Image` (for
example `src/components/image.ts`), and import `Image` from it everywhere.
`configureImage()` sets module state in whichever bundle runs it: the
`hydration: "islands"` bootstrap (`virtual:pracht/islands-client`) never
imports the app manifest, so a call in `src/routes.ts` reaches the server and
full-hydration bundles but not island chunks, which fall back to
`defaultLoader` on their first client re-render. `e2e/islands-build.test.ts`
covers the shared-module pattern. Override per component when needed:

```ts
import { cloudflareLoader, configureImage } from "@pracht/image";

configureImage({
  loader: cloudflareLoader,
  // deviceSizes: [640, 750, 828, 1080, 1200, 1920, 2048, 3840],
  // imageSizes: [16, 32, 48, 64, 96, 128, 256, 384],
  // quality: 75,
});

export { Image } from "@pracht/image";
```

`createDefaultLoader("/my/endpoint")` builds a default-style loader for a
custom endpoint path. Root-absolute default/custom endpoints automatically
pick up Vite's deploy `base`; absolute, protocol-relative, and relative
endpoints are left as written. Provider-owned `cloudflareLoader`,
`vercelLoader`, and `netlifyLoader` URLs deliberately remain at the origin root.
Netlify negotiates the output format from the browser request; the loader
sends the source URL, target width, and quality (default `75`). Local source
URLs retain their deploy-base prefix inside the encoded `url` parameter.

For Netlify, configure `netlifyLoader` in production and `passthroughLoader`
in `pracht dev`. Allow remote sources in `netlify.toml`:

```toml
[images]
remote_images = ['https://images\.example\.com/.*']
```

Local source files need no image-service configuration. Netlify caches the
transformed output; no sharp endpoint is needed for this loader.

## The optimization endpoint

`@pracht/image/node` exports `createImageHandler()`, a Web
`Request`/`Response` handler that resizes and re-encodes images with
[sharp](https://sharp.pixelplumbing.com) — an **optional** peer dependency.
Install sharp in your app; without it the endpoint answers 500 with an
install hint.

Mount it as an API route — this is the least invasive wiring and works with
`pracht dev`, adapter-node, and any adapter with a Node-compatible runtime:

```ts
// src/api/_pracht/image.ts
import { createImageHandler } from "@pracht/image/node";

const imageHandler = createImageHandler({
  // Required for relative sources in every environment — the endpoint answers
  // 500 ("Relative image sources require createImageHandler({ localOrigin })")
  // until it is set, including in dev. `PRACHT_ORIGIN` is your own variable,
  // not a framework one: set it to the app's public origin (in dev, the address
  // `pracht dev` prints). Use the same trusted value as
  // nodeAdapter({ canonicalOrigin }).
  localOrigin: process.env.PRACHT_ORIGIN,
  // remotePatterns: [{ protocol: "https", hostname: "images.example.com" }],
});

export const GET = imageHandler;
export const HEAD = imageHandler;
```

That file maps to `/api/_pracht/image`, which is exactly what
`defaultLoader` targets — under a deploy base such as `/app/`, the browser URL
is `/app/api/_pracht/image` while the API route remains base-free. No further
configuration is needed.

### Behavior

- Negotiates output format via the `Accept` header: WebP by default; pass
  `formats: ["image/avif", "image/webp"]` to opt in to AVIF (smaller, slower
  to encode). Falls back to PNG/JPEG for older clients.
- Responds with `Cache-Control: public, max-age=14400, must-revalidate` (keyed
  on the full query string), `Vary: Accept`, and
  `X-Content-Type-Options: nosniff`.
- Never enlarges beyond the source width.
- SVG and GIF pass through untouched; SVG additionally gets
  `Content-Disposition: attachment` so remote SVGs cannot run scripts
  same-origin.

### Security

- **Trusted local origin.** Relative `url` values resolve only against the
  explicitly configured `localOrigin`, so a forged request `Host` cannot turn
  the endpoint into an open proxy. This is required in development too; the
  handler never trusts the request origin, including loopback-looking origins.
  With adapter-node, use the same trusted value for
  `nodeAdapter({ canonicalOrigin })` and `createImageHandler({ localOrigin })`.
- **Remote allowlist.** `remotePatterns` allowlists specific hosts (exact
  hostname or `*.` suffix wildcard, optional protocol/port/path prefix).
  Redirects use manual handling and every destination is validated before the
  next request is sent.
- **Width allowlist.** Only widths from the default breakpoint lists are
  served (reject otherwise). Pass `allowedWidths` when you customize
  `deviceSizes`/`imageSizes` via `configureImage()`, and `maxWidth` (default
  3840) caps everything.
- **Source query normalization.** A relative source whose path ends in an
  image extension (`/hero.png?bust=1`) loses every query parameter not listed
  in `sourceQueryParams` (default none) before it is fetched or used as a
  cache key — a static file ignores its query, so the bytes are the same.
  Percent-escaped unreserved characters in such a path are decoded
  (`/h%65ro.png` is `/hero.png`), so equivalent spellings share one fetch and
  cache entry. Extensionless relative sources (an API route drawing an image)
  and remote sources are fetched exactly as spelled, minus the fragment, so a
  signature over the raw target still verifies; kept parameters also keep
  their spelling and order. Together with the width
  allowlist and the 1–100 quality range, this bounds the variants a caller
  can mint per local image file.
- **Work bounds.** At most `maxConcurrency` (default 4) requests fetch and
  encode at once; up to 64 more wait, and the rest get `503` with
  `Retry-After: 1`. Successful results are kept in an in-process LRU (`cache`,
  default 50 MiB for 3600 s, keyed on source URL + width + quality +
  negotiated format), so repeated URLs skip the fetch and the encode, and
  identical concurrent misses share one in-flight fetch and encode (it is
  aborted only once every waiting request has aborted, and a later request
  never joins abandoned work). A cache hit carries an `Age` header so a
  downstream cache does not restart its freshness. Each entry is charged
  its body plus its key and 1 KiB of overhead. A request aborted while queued
  leaves the queue. An entry lives for `cache.maxAge` or the `s-maxage` /
  `max-age` in `cacheControl`, whichever is shorter, so `max-age=0` (or no
  lifetime at all) turns the cache and the in-flight sharing off and every
  request reaches the origin. The cache is shared by every caller, so it is
  off when `cacheControl` contains `private`, `no-store`, or `no-cache`, and
  off by default when a custom `fetchImage` is passed (set `cache` to opt back
  in). `cache.maxBytes` and `cache.maxAge` must be finite and non-negative.
  A source (or redirect) that points back at the endpoint's own path is
  refused, since the nested request would wait for a slot its caller holds.
- Source responses must be `image/*` and are capped at 25 MiB
  (`maxSourceBytes`).

### Options

```ts
createImageHandler({
  localOrigin: "https://app.example.com",
  remotePatterns: [{ protocol: "https", hostname: "*.example.com", pathname: "/uploads" }],
  allowedWidths: [640, 1280],
  maxWidth: 3840,
  formats: ["image/avif", "image/webp"],
  cacheControl: "public, max-age=14400, must-revalidate",
  maxSourceBytes: 25 * 1024 * 1024,
  maxRedirects: 3,
  sourceQueryParams: ["v"],
  cache: { maxBytes: 50 * 1024 * 1024, maxAge: 3600 },
  maxConcurrency: 4,
});
```

Use an immutable one-year `cacheControl` only when every source URL is
content-addressed or otherwise guaranteed never to change.

Custom `fetchImage(url, request, signal)` hooks receive the Pracht API route
abort signal so upstream fetches can stop when the request times out or is
cancelled.

## Per-target guidance

- **adapter-node** — set one trusted origin on both the Node adapter and image
  handler in development and production, then put a CDN in front of the
  cacheable endpoint.
- **adapter-cloudflare** — prefer `configureImage({ loader: cloudflareLoader })`;
  Cloudflare Image Resizing handles resizing at the edge and the endpoint is
  not needed (sharp does not run on Workers).
- **adapter-vercel** — prefer `configureImage({ loader: vercelLoader })` with
  `vercelAdapter({ images: true })`, which writes the Build Output API
  `images` entry into `.vercel/output/config.json`. Its default `sizes` is
  `VERCEL_DEFAULT_IMAGE_SIZES` in `adapter-vercel/src/images.ts`, a copy
  of `DEFAULT_IMAGE_SIZES` ∪ `DEFAULT_DEVICE_SIZES`; `planSrcSet` only ever
  picks widths from that union, and `adapter-vercel/test/images.test.ts`
  asserts both facts so the copy cannot drift. Apps that change the
  breakpoints pass `images.sizes` themselves; a custom `images.qualities`
  must contain the configured `quality` (default 75), which the adapter
  never adds silently. `vercelLoader` passes `src` through like every
  provider loader, so local sources under a sub-path `base` must already
  carry the base (`?pracht` imports do). SVG sources need
  `dangerouslyAllowSVG` or a per-image `passthroughLoader`.
- **adapter-netlify** — prefer `configureImage({ loader: netlifyLoader })`;
  allow remote sources with `[images].remote_images` in `netlify.toml`.
- **Static hosts** — use `passthroughLoader`.
- **`pracht dev`** — API routes are served by the dev server, so set
  `PRACHT_ORIGIN` to its exact origin (for example,
  `http://localhost:3000`) and install sharp. Platform loaders
  (`cloudflareLoader`, `vercelLoader`, `netlifyLoader`) generate URLs that only resolve on the
  deployed platform; if you want dev previews with those, pass
  `loader: passthroughLoader` conditionally (e.g. based on
  `import.meta.env.DEV`).

## Example

See `examples/basic`: `src/api/_pracht/image.ts` mounts the endpoint,
`src/routes/gallery.tsx` renders priority, fixed, `fill`, and
`?pracht`-imported blur-placeholder images, and `vite.config.ts` registers
`prachtImage()`.
