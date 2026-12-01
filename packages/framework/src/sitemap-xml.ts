/** `sitemap.xml` serializer for the `src/sitemap.ts` convention. */

import { collectPageEntries, isReservedPath } from "./page-paths.ts";
import type { SitemapDefinition, SitemapEntry } from "./sitemap.ts";
import type { ModuleRegistry, ResolvedPrachtApp } from "./types.ts";

export interface BuildSitemapXmlOptions {
  app: ResolvedPrachtApp;
  registry?: ModuleRegistry;
}

const CHANGE_FREQUENCIES = new Set<string>([
  "always",
  "hourly",
  "daily",
  "weekly",
  "monthly",
  "yearly",
  "never",
]);

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function assertAbsoluteUrl(url: unknown, label: string): string {
  let valid = false;
  if (typeof url === "string") {
    try {
      const protocol = new URL(url).protocol;
      valid = protocol === "http:" || protocol === "https:";
    } catch {
      valid = false;
    }
  }
  if (!valid) {
    throw new Error(
      `Invalid sitemap ${label} ${JSON.stringify(url)}: expected an absolute http(s) URL such as "https://example.com/about". Build it from your site origin; ctx.pages contains paths only.`,
    );
  }
  return url as string;
}

function formatDate(value: string | Date, url: string): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new Error(`Invalid sitemap lastModified for ${url}: the Date is invalid.`);
    }
    return value.toISOString();
  }
  return String(value);
}

export async function buildSitemapXml(
  definition: SitemapDefinition,
  options: BuildSitemapXmlOptions,
): Promise<string> {
  let entries: SitemapEntry[];
  if (typeof definition === "function") {
    const collected = await collectPageEntries(options.app.routes, options.registry, {
      isExcluded: isReservedPath,
      maxPagesPerRoute: 0,
    });
    entries = await definition({ pages: collected.pages.map((page) => page.path) });
  } else {
    entries = definition;
  }
  if (!Array.isArray(entries)) {
    throw new Error("Invalid sitemap definition: expected an array of entries with a `url`.");
  }

  let hasAlternates = false;
  const blocks = entries.map((entry) => {
    const url = assertAbsoluteUrl(entry?.url, "url");
    const lines = [`    <loc>${escapeXml(url)}</loc>`];
    if (entry.lastModified !== undefined) {
      lines.push(`    <lastmod>${escapeXml(formatDate(entry.lastModified, url))}</lastmod>`);
    }
    if (entry.changeFrequency !== undefined) {
      if (!CHANGE_FREQUENCIES.has(entry.changeFrequency)) {
        throw new Error(
          `Invalid sitemap changeFrequency ${JSON.stringify(entry.changeFrequency)} for ${url}: expected one of ${[...CHANGE_FREQUENCIES].join(", ")}.`,
        );
      }
      lines.push(`    <changefreq>${entry.changeFrequency}</changefreq>`);
    }
    if (entry.priority !== undefined) {
      if (
        typeof entry.priority !== "number" ||
        !Number.isFinite(entry.priority) ||
        entry.priority < 0 ||
        entry.priority > 1
      ) {
        throw new Error(
          `Invalid sitemap priority ${JSON.stringify(entry.priority)} for ${url}: expected a number from 0 to 1.`,
        );
      }
      lines.push(`    <priority>${entry.priority}</priority>`);
    }
    for (const [language, href] of Object.entries(entry.alternates?.languages ?? {})) {
      hasAlternates = true;
      assertAbsoluteUrl(href, `alternates.languages.${language} for ${url}`);
      lines.push(
        `    <xhtml:link rel="alternate" hreflang="${escapeXml(language)}" href="${escapeXml(href)}" />`,
      );
    }
    return `  <url>\n${lines.join("\n")}\n  </url>`;
  });

  const namespaces = hasAlternates
    ? ' xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml"'
    : ' xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"';
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset${namespaces}>\n${blocks.length > 0 ? `${blocks.join("\n")}\n` : ""}</urlset>\n`;
}
