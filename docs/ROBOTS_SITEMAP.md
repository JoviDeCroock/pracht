# robots.txt and sitemap.xml

Next.js-style file conventions: `src/robots.ts` and `src/sitemap.ts` each
default-export a definition, and pracht serializes it to `/robots.txt` and
`/sitemap.xml`. There is no plugin option to turn on; the files are discovered
when they exist and cost nothing when they do not.

## Authoring API (`@pracht/core`)

- `defineRobots(Robots | () => Robots | Promise<Robots>)` and `defineSitemap(SitemapEntry[] | (ctx) => ...)`
  are identity helpers exported from the client-safe entry (`src/robots.ts`,
  `src/sitemap.ts`), so type inference works without pulling serializers into
  a browser bundle.
- `buildRobotsTxt(def)` (`src/robots-txt.ts`) and
  `buildSitemapXml(def, { app, registry })` (`src/sitemap-xml.ts`) are the
  serializers, exported from `@pracht/core/server`.
- `SitemapContext.pages` comes from `collectPageEntries()` in
  `src/page-paths.ts`, the same enumeration `llms.txt` uses: static routes plus
  `getStaticPaths()` instances of SSG/ISG dynamic routes, sorted, framework
  reserved paths (`_pracht`, `__pracht`) removed. `llms.txt` applies its
  `maxPagesPerRoute` cap on top; the sitemap passes `0` (no cap).

## Output

`robots.txt` follows Next's format: `User-Agent` (default `*`), `Allow`,
`Disallow`, `Crawl-delay` per group, groups separated by a blank line, then
`Host` and `Sitemap` lines. Values with line breaks are rejected so a value
cannot inject a directive.

`sitemap.xml` is a sitemaps.org `urlset`. `xmlns:xhtml` and `xhtml:link`
alternates appear only when an entry has `alternates.languages`. Every `url`
(and alternate) must be an absolute http(s) URL, `priority` must be 0 to 1, and
`changeFrequency` one of the sitemap values; violations throw an error naming
the bad value. `Date` values become ISO strings.

## Discovery

The vite plugin options `robotsFile` (default `/src/robots.ts`) and
`sitemapFile` (default `/src/sitemap.ts`) name the modules. The server virtual
module loads each with `import.meta.glob(file, { eager: true })`, so a missing
file is simply absent (dev picks up a new file without a restart) and exports
`generateRobotsTxt()` / `generateSitemapXml()`, which return `null` when the
file is absent. A module without a default export throws.

## Dev and build

- Dev (`plugin-dev-ssr.ts`): `GET`/`HEAD` `/robots.txt` and `/sitemap.xml` are
  served from the live module with `text/plain` / `application/xml` and the
  default security headers when the generator returns non-null; otherwise the
  request falls through. Vite's `publicDir` middleware runs first, so a
  `public/robots.txt` still wins in dev; a startup warning flags the mismatch.
- Build (`packages/cli/src/commands/build.ts`): right after `llms.txt`, a
  non-null result is collision-checked against content artifacts, warned about
  if it overwrites `public/<file>`, and written to `dist/client/<file>`. Every
  adapter, including static, serves `dist/client`.

The starter scaffolds `src/robots.ts` and no sitemap, because a sitemap needs
the production origin.
