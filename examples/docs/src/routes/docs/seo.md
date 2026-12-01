---
title: robots.txt and Sitemaps
lead: Write src/robots.ts and src/sitemap.ts and pracht serves /robots.txt and /sitemap.xml in dev and writes them to the build output.
breadcrumb: robots.txt and Sitemaps
prev:
  href: /docs/env
  title: Environment Variables
next:
  href: /docs/cli
  title: CLI
---

## robots.txt

Create `src/robots.ts` and default-export a `defineRobots()` definition. `userAgent` defaults to `*`, and every field except `rules` is optional.

```ts [src/robots.ts]
import { defineRobots } from "@pracht/core";

export default defineRobots({
  rules: [
    { userAgent: "*", allow: "/", disallow: ["/admin", "/_pracht/"] },
    { userAgent: "Googlebot", crawlDelay: 5 },
  ],
  sitemap: "https://example.com/sitemap.xml",
});
```

This produces:

```txt
User-Agent: *
Allow: /
Disallow: /admin
Disallow: /_pracht/

User-Agent: Googlebot
Crawl-delay: 5

Sitemap: https://example.com/sitemap.xml
```

`create-pracht` scaffolds this file. The default export can also be a function that returns the definition, or a promise of it.

## sitemap.xml

Create `src/sitemap.ts`. Export a list of entries, or a function that receives `{ pages }`: every concrete page path in your app, sorted. That includes static routes and the `getStaticPaths()` pages of SSG and ISG routes, and leaves out dynamic routes without enumerable paths.

```ts [src/sitemap.ts]
import { defineSitemap } from "@pracht/core";

const origin = "https://example.com";

export default defineSitemap(({ pages }) =>
  pages
    .filter((path) => !path.startsWith("/dashboard"))
    .map((path) => ({
      url: `${origin}${path}`,
      changeFrequency: "weekly",
      priority: path === "/" ? 1 : 0.7,
    })),
);
```

Each entry takes `url`, `lastModified` (a string or `Date`), `changeFrequency`, `priority` (0 to 1), and `alternates: { languages: { de: "https://example.com/de" } }` for `hreflang` links. `url` must be absolute, so build it from your own origin. A relative or non-http(s) URL fails the build with an error naming it.

## What you observe

- `pracht dev` serves `/robots.txt` and `/sitemap.xml` live from the source files.
- `pracht build` writes `dist/client/robots.txt` and `dist/client/sitemap.xml` for every adapter, including static export.
- A file you do not create is not served, and the request falls through to your app.
- If `public/robots.txt` or `public/sitemap.xml` also exists, the generated file overwrites it at build time and `pracht build` prints a warning.

To read the files from other paths, set `robotsFile` and `sitemapFile` in the [plugin options](/docs/reference/config).
