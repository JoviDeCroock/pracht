/**
 * `src/sitemap.ts` file convention. The default export is a list of
 * `SitemapEntry` (or a function receiving the app's concrete page paths);
 * `pracht build` writes the serialized result to `dist/client/sitemap.xml` and
 * the dev server serves it at `/sitemap.xml`.
 */

export type SitemapChangeFrequency =
  | "always"
  | "hourly"
  | "daily"
  | "weekly"
  | "monthly"
  | "yearly"
  | "never";

export interface SitemapEntry {
  /** Absolute http(s) URL. */
  url: string;
  lastModified?: string | Date;
  changeFrequency?: SitemapChangeFrequency;
  /** 0 to 1. */
  priority?: number;
  alternates?: { languages?: Record<string, string> };
}

export interface SitemapContext {
  /**
   * Concrete page paths from the app graph: static routes plus the
   * `getStaticPaths()` instances of SSG/ISG dynamic routes. Sorted, without
   * framework-reserved paths, deploy base not applied, never capped.
   */
  pages: string[];
}

export type SitemapDefinition =
  | SitemapEntry[]
  | ((context: SitemapContext) => SitemapEntry[] | Promise<SitemapEntry[]>);

export function defineSitemap(definition: SitemapDefinition): SitemapDefinition {
  return definition;
}
