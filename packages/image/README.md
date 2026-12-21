# @pracht/image

Responsive, CLS-safe `<Image>` component for [pracht](https://github.com/JoviDeCroock/pracht)
apps with pluggable optimization backends per deployment target, mirroring
next/image's loader pattern.

- Plain `<img>` markup: SSR-safe, no hydration, zero client runtime.
- Required `width`/`height` (or `fill`) to prevent layout shift, with dev
  warnings when missing.
- `srcset` across configurable device-size breakpoints, `sizes` support,
  `loading="lazy"` + `decoding="async"` by default, `priority` for
  above-the-fold images.
- Loaders for the built-in endpoint, Cloudflare Image Resizing, Vercel Image
  Optimization, Netlify Image CDN, or plain passthrough.
- A Node optimization endpoint (`@pracht/image/node`) backed by
  [sharp](https://sharp.pixelplumbing.com) (optional peer dependency) with a
  trusted-local-origin/remote-allowlist security model and revalidated cache
  headers.
- Build-time `?pracht` image imports (`@pracht/image/vite`): Vite-managed asset
  URL (hashed source assets or stable `publicDir` URLs), intrinsic dimensions
  (EXIF-orientation aware), and a tiny inline `blurDataURL` for CSS-only
  `placeholder="blur"`.
- Cached `?pracht&pracht-static` imports that emit responsive, content-hashed
  WebP variants for static hosts and zero-hydration pages.
- `getImageProps()` for HTML compilers that need exactly the same plain
  `<img>` attributes as the Preact component.

```bash
pnpm add @pracht/image
pnpm add sharp # only needed for the built-in endpoint and ?pracht imports
```

```tsx
import { Image } from "@pracht/image";

<Image src="/banner.jpg" alt="Banner" width={1200} height={280} priority />;
```

```tsx
// vite.config.ts: plugins: [prachtImage(), pracht({ … })]
import hero from "./hero.jpg?pracht"; // { src, width, height, blurDataURL }

<Image src={hero} alt="Hero" placeholder="blur" />;
```

For Netlify deployments, configure the native image service once in a module
that re-exports `Image`, and import `Image` from it everywhere so island
bundles get the loader too:

```ts
// src/components/image.ts
import { configureImage, netlifyLoader, passthroughLoader } from "@pracht/image";

configureImage({ loader: import.meta.env.DEV ? passthroughLoader : netlifyLoader });

export { Image } from "@pracht/image";
```

Allow remote sources with `[images].remote_images` in `netlify.toml`; local
source files need no image-service configuration.

For prebuilt responsive files, import
`./hero.jpg?pracht&pracht-static`. Configure the candidate widths and quality
with `prachtImage({ staticWidths, staticQuality })`. Static metadata bypasses
the global runtime loader unless the component supplies an explicit `loader`.
Server-only route variants are published to `dist/client` by default; use
`staticOutDir` for a different adapter-served directory. SVG and animated
sources keep their original encoded bytes but are still published when only a
server graph discovers them. Identical pass-through sources share one hashed
URL while retaining a live source if another copy changes. Root-relative
`publicDir` sources stay unprocessed at their stable public URLs and bypass the
global runtime loader for static imports.

```ts
// src/api/_pracht/image.ts — mounts the optimization endpoint
import { createImageHandler } from "@pracht/image/node";

const imageHandler = createImageHandler({
  localOrigin: process.env.PRACHT_ORIGIN,
});

export const GET = imageHandler;
export const HEAD = imageHandler;
```

Set `localOrigin` to the same trusted origin used by
`nodeAdapter({ canonicalOrigin })` in development and production. Relative
sources fail closed when it is omitted; request and Host-derived origins are
never trusted, even when they look like loopback addresses.

See [docs/IMAGES.md](https://github.com/JoviDeCroock/pracht/blob/main/docs/IMAGES.md)
for the full guide: loader configuration, endpoint security options, and
per-adapter guidance.
