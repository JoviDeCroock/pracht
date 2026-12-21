---
name: add-images
version: 1.3.1
description: |
  Wire `@pracht/image`: the CLS-safe `<Image>` component, the loader for each
  deploy target (Node endpoint, Cloudflare, Netlify, Vercel, passthrough for
  static), `?pracht` build-time imports with blur placeholders, and static
  variants.
  Use for "add images", "optimize images", "responsive images", "next/image
  equivalent", "blur placeholders", "images cause layout shift".
allowed-tools:
  - Bash
  - Read
  - Write
  - Edit
  - Grep
  - Glob
  - AskUserQuestion
---

# Pracht Add Images

`<Image>` decides which widths to render; a loader decides the URL for each
width (<https://pracht.resynapse.dev/docs/images>). It renders a plain `<img>`:
SSR-safe, no client runtime. Never overwrite an existing `vite.config.ts`,
image API route, or `configureImage()` call: diff and confirm with
`AskUserQuestion`.

MCP: if `pracht dev-mcp` is registered, prefer its `inspect_*`, `doctor`, and `verify` tools to the CLI.

## Step 1: Detect the project and pick the backend

Read the adapter import in `vite.config.ts`. Ask with `AskUserQuestion` only
when the app deploys to more than one target.

| Adapter | `loader` in Step 3 | Also needs |
| --- | --- | --- |
| Node (`nodeAdapter`) | `defaultLoader` (the default; works in dev too) | `sharp` + the Step 5 endpoint |
| Cloudflare | `import.meta.env.DEV ? passthroughLoader : cloudflareLoader` | Image Resizing enabled on the zone |
| Netlify | `import.meta.env.DEV ? passthroughLoader : netlifyLoader` | `[images] remote_images = ['https://images\.example\.com/.*']` in `netlify.toml` for remote sources |
| Vercel | `import.meta.env.DEV ? passthroughLoader : vercelLoader` | `vercelAdapter({ images: true })` in `vite.config.ts` (see note) |
| `static` | `passthroughLoader` | — |
| Any | `?pracht&pracht-static` imports (prebuilt WebP, no loader) | `sharp` as a dev dependency |

Vercel note: `images: true` (`@pracht/adapter-vercel` 1.1+) makes `pracht
build` write the `images` entry Vercel needs for `/_vercel/image`, allowing
every default `<Image>` width, every quality, and same-deployment non-SVG
sources. Remote sources need
`images: { remotePatterns: [{ protocol: "https", hostname: "^images\\.example\\.com$" }] }`;
custom `deviceSizes`/`imageSizes` need `images: { sizes: [...both lists] }`;
an `images.qualities` list must include the configured `quality` (default 75)
and every per-image `quality`. Give SVGs `loader={passthroughLoader}`. Under a
sub-path `base`, local `src` strings carry the base (`/docs/a.jpg`). On an
older adapter, use `passthroughLoader` with `?pracht&pracht-static` imports.

## Step 2: Install

Use the project's package manager (lockfile).

| Need | Command |
| --- | --- |
| Always | `pnpm add @pracht/image` |
| Node endpoint | `pnpm add sharp` |
| `?pracht` imports or static variants only | `pnpm add -D sharp` |

pnpm 11 stops on sharp's undecided build script: before adding it, if
`pnpm-workspace.yaml` `allowBuilds` has no `sharp` entry, add `sharp: false`
(prebuilt binaries) with the user's OK. Then `node -e "require('sharp')"`.

## Step 3: Configure the loader once

The configuration must run on the server and in every browser bundle (full
hydration and islands) before an `<Image>` renders, so the app imports `<Image>`
from one module that applies it. `src/components/image.ts`:

```ts
import { configureImage, passthroughLoader } from "@pracht/image";

configureImage({
  // Step 1's `loader` cell verbatim (static shown); import what it names.
  // Node with default breakpoints: keep only the re-export below.
  loader: passthroughLoader,
  // deviceSizes: [640, 750, 828, 1080, 1200, 1920, 2048, 3840],
  // imageSizes: [16, 32, 48, 64, 96, 128, 256, 384],
});

export { Image } from "@pracht/image";
```

Import `Image` from this module everywhere, never from `@pracht/image`
(`grep -rn --exclude=image.ts 'Image.*from "@pracht/image"' src` finds the rest). Node still needs
the Step 5 endpoint.

`createDefaultLoader("/my/endpoint")` targets a custom endpoint path. A
per-image `loader` prop overrides the global one.

## Step 4: Render images

```tsx
import { Image } from "../components/image.ts";

<Image
  src="/banner.jpg"
  alt="Product banner"
  width={1200}
  height={280}
  sizes="(max-width: 1200px) 100vw, 1200px"
  priority
/>;
```

- `alt` is required; `alt=""` for decorative images.
- `width`/`height` are required unless `fill`; they reserve the space.
- With `sizes` or `fill`, the srcset uses `w` descriptors across
  `deviceSizes`; without, a fixed image gets `1x`/`2x` candidates.
  `passthroughLoader` produces one URL, so no `srcset` is rendered.
- `priority` makes `loading="eager"` and adds `fetchpriority="high"`. Use it
  on the LCP image only.
- `fill` positions absolutely inside the nearest positioned ancestor and
  defaults `sizes` to `100vw`; add `style={{ objectFit: "cover" }}`.
- `placeholder="blur"` writes an inline `style`: a CSP needs
  `style-src-attr 'unsafe-inline'` and `img-src data:`
  (<https://pracht.resynapse.dev/docs/recipes/csp>).

### Build-time imports

Add `prachtImage()` before `pracht()` (the main plugin does not include it):

```ts
// vite.config.ts
import { prachtImage } from "@pracht/image/vite";
// plugins: [prachtImage(), pracht({ /* … */ })]
```

```tsx
import hero from "./hero.jpg?pracht";                 // { src, width, height, blurDataURL }
import banner from "./banner.jpg?pracht&pracht-static"; // + prebuilt WebP `variants`

<Image src={hero} alt="Hero" placeholder="blur" />;
<Image src={banner} alt="Banner" sizes="(max-width: 960px) 100vw, 960px" />;
```

- Plain `?pracht` goes through the configured loader. `&pracht-static` uses its
  own `variants` and ignores the loader; it needs an absolute Vite `base`.
  A `publicDir` file imported with `&pracht-static` gets no variants and renders
  its original URL.
- SVGs get no blur placeholder.
- Types: create `src/images.d.ts` with
  `/// <reference types="@pracht/image/client" />`, or append
  `"@pracht/image/client"` to the existing tsconfig `types`.

## Step 5: Optimization endpoint (Node only)

`src/api/_pracht/image.ts` — the path `defaultLoader` targets:

```ts
import { createImageHandler } from "@pracht/image/node";

const imageHandler = createImageHandler({
  // Trusted public origin, same value as nodeAdapter({ canonicalOrigin }).
  // Node reads process.env at module scope safely.
  localOrigin: process.env.PRACHT_ORIGIN,
  // remotePatterns: [{ protocol: "https", hostname: "images.example.com", pathname: "/uploads" }],
  // allowedWidths: [...],  // required when configureImage() changes the breakpoints
});

export const GET = imageHandler;
export const HEAD = imageHandler;
```

Add `PRACHT_ORIGIN=http://localhost:3000` (the origin `pracht dev` prints) to
`.env`, `PRACHT_ORIGIN=` to `.env.example`, and the production origin to the
deploy environment. The handler answers 500 until it is set. It negotiates WebP
(`formats: ["image/avif", "image/webp"]` adds AVIF), never upscales, and drops
the query string from local files unless listed in `sourceQueryParams`.

## Step 6: Verify

```bash
pracht typegen        # the endpoint adds API routes
pnpm typecheck
pracht build
pracht verify --json
```

Then, against `pracht dev`:

| Check | Expect |
| --- | --- |
| `curl -s localhost:3000/<page> \| grep -o '<img[^>]*>'` | `alt`; `width`/`height` unless `fill`; a srcset only when candidate URLs differ (`w` + `sizes` responsive, `1x`/`2x` fixed; none under `passthroughLoader`); `fetchpriority="high"` only on the LCP image |
| Node: `curl -sI -H 'Accept: image/webp' 'localhost:3000/api/_pracht/image?url=%2Fbanner.jpg&w=640&q=75'` | `200`, `content-type: image/webp` |
| Node: same with `url=https%3A%2F%2Fevil.example%2Fx.jpg` | `4xx` unless it matches `remotePatterns` |
| Provider, on the production build: `srcset` URLs | `/cdn-cgi/image/…`, `/.netlify/images?…`, or `/_vercel/image?…` (these resolve only once deployed; then `curl -sI` one: `200`, `image/*`) |
| Vercel: `jq .images .vercel/output/config.json` | `sizes` covering every `w=` in those URLs, and `qualities` (if set) every `q=`; `pracht build` printed no `/_vercel/image` warning |
| Static variants (no `loader` prop), after `pracht build` + `pracht preview` (Netlify/Vercel: `netlify dev` / `vercel dev`, local runtimes) | content-hashed URLs, WebP except SVG/animated: several → `w` srcset, one → `src` only |

Run `/audit-bundles` or `/audit-seo` if this was part of a performance pass.

## Rules

1. Never leave `localOrigin` unset or derive it from the request `Host`.
2. Allowlist remote hosts with `remotePatterns`; never proxy arbitrary URLs.
3. When `configureImage()` changes `deviceSizes`/`imageSizes`, pass the same
   widths as `allowedWidths` (Node) or `vercelAdapter({ images: { sizes } })`
   (Vercel), or the optimizer rejects srcset candidates.
4. Use an immutable one-year `cacheControl` only when every source URL is
   content-addressed.

$ARGUMENTS
