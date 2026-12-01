/**
 * `src/robots.ts` file convention. The default export is a `Robots` object (or
 * a function returning one); `pracht build` writes the serialized result to
 * `dist/client/robots.txt` and the dev server serves it at `/robots.txt`.
 */

export interface RobotsRule {
  /** Crawler the rule applies to. Defaults to `*`. */
  userAgent?: string | string[];
  allow?: string | string[];
  disallow?: string | string[];
  crawlDelay?: number;
}

export interface Robots {
  rules: RobotsRule | RobotsRule[];
  sitemap?: string | string[];
  host?: string;
}

export type RobotsDefinition = Robots | (() => Robots | Promise<Robots>);

export function defineRobots(definition: RobotsDefinition): RobotsDefinition {
  return definition;
}
