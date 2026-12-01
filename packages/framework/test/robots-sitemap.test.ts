import { describe, expect, it } from "vitest";

import { defineApp, resolveApp, route } from "../src/app.ts";
import { defineRobots } from "../src/robots.ts";
import { buildRobotsTxt } from "../src/robots-txt.ts";
import { defineSitemap } from "../src/sitemap.ts";
import { buildSitemapXml } from "../src/sitemap-xml.ts";
import type { ModuleRegistry } from "../src/types.ts";

const app = resolveApp(
  defineApp({
    routes: [
      route("/", "./routes/home.tsx", { render: "ssg" }),
      route("/about", "./routes/about.tsx", { render: "ssr" }),
      route("/blog/:slug", "./routes/blog.tsx", { render: "ssg" }),
      route("/users/:id", "./routes/user.tsx", { render: "ssr" }),
      route("/__pracht/tools", "./routes/tools.tsx", { render: "ssr" }),
    ],
  }),
);

const registry: ModuleRegistry = {
  routeModules: {
    "/src/routes/home.tsx": async () => ({}),
    "/src/routes/about.tsx": async () => ({}),
    "/src/routes/blog.tsx": async () => ({
      getStaticPaths: () => Array.from({ length: 60 }, (_, i) => ({ slug: `post-${i}` })),
    }),
    "/src/routes/user.tsx": async () => ({}),
    "/src/routes/tools.tsx": async () => ({}),
  },
};

describe("buildRobotsTxt", () => {
  it("renders groups, host, and sitemaps", async () => {
    const output = await buildRobotsTxt(
      defineRobots({
        rules: [
          { userAgent: "*", allow: "/", disallow: ["/admin", "/_pracht/"], crawlDelay: 5 },
          { userAgent: ["Googlebot", "Bingbot"], disallow: "/private" },
        ],
        host: "https://example.com",
        sitemap: ["https://example.com/sitemap.xml", "https://example.com/b.xml"],
      }),
    );
    expect(output).toBe(`User-Agent: *
Allow: /
Disallow: /admin
Disallow: /_pracht/
Crawl-delay: 5

User-Agent: Googlebot
User-Agent: Bingbot
Disallow: /private

Host: https://example.com
Sitemap: https://example.com/sitemap.xml
Sitemap: https://example.com/b.xml
`);
  });

  it("defaults userAgent to * and accepts a function", async () => {
    expect(await buildRobotsTxt(async () => ({ rules: { allow: "/" } }))).toBe(
      "User-Agent: *\nAllow: /\n",
    );
  });

  it("rejects values with line breaks and bad definitions", async () => {
    await expect(buildRobotsTxt({ rules: { disallow: "/a\nAllow: /" } })).rejects.toThrow(
      /line breaks/,
    );
    await expect(buildRobotsTxt({ rules: { crawlDelay: -1 } })).rejects.toThrow(/crawlDelay/);
    await expect(buildRobotsTxt({} as never)).rejects.toThrow(/rules/);
  });
});

describe("buildSitemapXml", () => {
  it("renders entries with escaping, dates, and alternates", async () => {
    const output = await buildSitemapXml(
      defineSitemap([
        {
          url: "https://example.com/a?x=1&y=2",
          lastModified: new Date("2026-01-02T03:04:05Z"),
          changeFrequency: "weekly",
          priority: 0.5,
          alternates: { languages: { de: "https://example.com/de/a" } },
        },
        { url: "https://example.com/b", lastModified: "2026-02-01" },
      ]),
      { app },
    );
    expect(output).toBe(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
  <url>
    <loc>https://example.com/a?x=1&amp;y=2</loc>
    <lastmod>2026-01-02T03:04:05.000Z</lastmod>
    <changefreq>weekly</changefreq>
    <priority>0.5</priority>
    <xhtml:link rel="alternate" hreflang="de" href="https://example.com/de/a" />
  </url>
  <url>
    <loc>https://example.com/b</loc>
    <lastmod>2026-02-01</lastmod>
  </url>
</urlset>
`);
  });

  it("passes every concrete page path, uncapped and sorted, to a function definition", async () => {
    let pages: string[] = [];
    const output = await buildSitemapXml(
      (ctx) => {
        pages = ctx.pages;
        return ctx.pages.map((path) => ({ url: `https://example.com${path}` }));
      },
      { app, registry },
    );
    expect(pages).toHaveLength(62);
    expect(pages.slice(0, 3)).toEqual(["/", "/about", "/blog/post-0"]);
    expect(pages).not.toContain("/users/:id");
    expect(pages.some((path) => path.includes("_pracht"))).toBe(false);
    expect(output).toContain("<loc>https://example.com/blog/post-59</loc>");
  });

  it("names the offending value in validation errors", async () => {
    await expect(buildSitemapXml([{ url: "/about" }], { app })).rejects.toThrow(
      /Invalid sitemap url "\/about"/,
    );
    await expect(buildSitemapXml([{ url: "ftp://example.com/a" }], { app })).rejects.toThrow(
      /ftp:\/\/example\.com\/a/,
    );
    await expect(
      buildSitemapXml([{ url: "https://example.com/", priority: 2 }], { app }),
    ).rejects.toThrow(/priority 2/);
    await expect(
      buildSitemapXml([{ url: "https://example.com/", changeFrequency: "sometimes" as never }], {
        app,
      }),
    ).rejects.toThrow(/changeFrequency "sometimes"/);
  });
});
