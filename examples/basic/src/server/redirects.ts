/**
 * Resolve a user-supplied redirect target to a path on this origin, or return
 * `fallback`. A prefix check is not enough: URL parsing turns `\` into `/` and
 * drops tabs and newlines, so `/\evil.com` starts with `/` yet lands on
 * another origin. Parse first, then compare origins and reject a `//` pathname.
 */
export function safeRedirectPath(value: unknown, base: URL, fallback: string): string {
  if (typeof value !== "string" || !value.startsWith("/")) return fallback;
  try {
    const target = new URL(value, base);
    // `/.//evil.com` parses to the pathname `//evil.com`, which a browser
    // follows as a protocol-relative URL to another origin.
    if (target.origin !== base.origin || target.pathname.startsWith("//")) return fallback;
    return `${target.pathname}${target.search}${target.hash}`;
  } catch {
    return fallback;
  }
}
