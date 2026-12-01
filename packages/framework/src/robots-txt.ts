/** `robots.txt` serializer for the `src/robots.ts` convention. */

import type { RobotsDefinition } from "./robots.ts";

function toList(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function line(name: string, value: string): string {
  if (/[\r\n]/.test(value)) {
    throw new Error(
      `Invalid robots.txt ${name} value ${JSON.stringify(value)}: values cannot contain line breaks.`,
    );
  }
  return `${name}: ${value}`;
}

export async function buildRobotsTxt(definition: RobotsDefinition): Promise<string> {
  const robots = typeof definition === "function" ? await definition() : definition;
  if (!robots || typeof robots !== "object" || !robots.rules) {
    throw new Error(
      "Invalid robots definition: expected an object with a `rules` property, e.g. defineRobots({ rules: { userAgent: '*', allow: '/' } }).",
    );
  }

  const groups: string[] = [];
  for (const rule of Array.isArray(robots.rules) ? robots.rules : [robots.rules]) {
    if (
      rule.crawlDelay !== undefined &&
      (typeof rule.crawlDelay !== "number" ||
        !Number.isFinite(rule.crawlDelay) ||
        rule.crawlDelay < 0)
    ) {
      throw new Error(
        `Invalid robots.txt crawlDelay ${JSON.stringify(rule.crawlDelay)}: expected a non-negative number.`,
      );
    }
    const lines: string[] = [];
    for (const agent of toList(rule.userAgent ?? "*")) lines.push(line("User-Agent", agent));
    for (const path of toList(rule.allow)) lines.push(line("Allow", path));
    for (const path of toList(rule.disallow)) lines.push(line("Disallow", path));
    if (rule.crawlDelay !== undefined) lines.push(`Crawl-delay: ${rule.crawlDelay}`);
    groups.push(lines.join("\n"));
  }

  const trailer: string[] = [];
  if (robots.host) trailer.push(line("Host", robots.host));
  for (const sitemap of toList(robots.sitemap)) trailer.push(line("Sitemap", sitemap));
  if (trailer.length > 0) groups.push(trailer.join("\n"));

  return `${groups.join("\n\n")}\n`;
}
