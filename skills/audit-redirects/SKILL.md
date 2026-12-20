---
name: audit-redirects
version: 1.2.1
description: |
  Find open redirects in pracht loaders, middleware, and navigation, including
  hand-rolled 3xx responses that bypass the built-in guards.
  Use for "audit redirects", "check for open redirects", "is my ?redirect= param
  safe", "review login redirects".
allowed-tools:
  - Bash
  - Read
  - Grep
  - Glob
---

# Pracht Audit Redirects

Report-only. The classic bug: `/login?redirect=https://evil.example` sends a
freshly signed-in user to attacker territory.

What the framework guarantees: `redirect()` (from `@pracht/core`) and
`useNavigate()` reject non-`http(s):` schemes, and `redirect()` rejects CR/LF.
Neither decides whether the target *origin* is trusted, `redirect()` keeps
protocol-relative targets (`//evil.example`) as-is, and a raw `<a href>`,
`location` write, or hand-rolled 3xx `Response` gets no guard at all.

## Step 1: Inventory redirect sites

MCP: if `pracht dev-mcp` is registered, prefer its `inspect_*`, `doctor`, and `verify` tools to the CLI.
Run `pracht` through the project's package manager (`pnpm exec pracht`, `npx pracht`).

```bash
pracht inspect routes --json   # needs a vite config registering the pracht plugin
pracht inspect api --json
```

Files to search:

| Source | Where |
| --- | --- |
| Route loaders | `loaderFile` when it exports `loader`, else `file`, of each `routes[]` entry and `notFound` |
| Shell loaders | each distinct `shellFile` |
| Middleware | `mode: "manifest"`: names in `routes[].middleware`, `notFound.middleware`, and `defineApp({ api: { middleware } })`, resolved via `defineApp({ middleware })`; `mode: "pages"`: `<pagesDir>/_middleware.ts` (also `.tsx`/`.js`/`.jsx`) |
| API handlers | each `file` from `inspect api` |
| Helpers | every module those files import that returns or throws a redirect (`requireUser()` and similar) |
| Client components | `src/` components that navigate |

Start with the login handler when the app uses `requireSession()` from
`@pracht/session`: it appends `?redirect=<path>` to `loginPath` by default.

Classify each site:

| Class | Sites | Framework guard |
| --- | --- | --- |
| A | `return redirect(x)` / `throw redirect(x)`; `useNavigate()(x)` | scheme (+ CRLF on the server) |
| B | `new Response(null, { status: 30x, headers: { location: x } })`, `headers.set("location", x)`; `<a href={x}>`; `location.href = x`, `location.assign(x)`, `location.replace(x)`, `window.open(x)` | none; anchors, `location` writes, and `window.open` also run `javascript:` URLs |

## Step 2: Trace the input

| Target expression | Kind |
| --- | --- |
| string literal, closed allowlist lookup | static — safe |
| `url.searchParams`, form fields, request body, cookies, `referer`, other headers | request-derived — suspect |
| `params`, catch-all params (decoded from the request path) | request-derived unless constrained |

Common parameter names: `redirect`, `redirectTo`, `next`, `returnTo`,
`continue`, `url`, `dest`, `goto`.

## Step 3: Check the gate

| Gate on a request-derived target | Verdict |
| --- | --- |
| Closed allowlist of paths or origins | safe |
| `safeRedirectPath` below (origin match **and** pathname not starting with `//`) | safe |
| `new URL(x, url).origin === url.origin` returning the pathname without the `//` check | **bypassable** (`/.//evil.example` → `//evil.example`) |
| `new URL(x).origin === TRUSTED_ORIGIN` (constant) | safe |
| `x.startsWith("/") && !x.startsWith("//")` | **bypassable** (`/\evil.example`, `/\t/evil.example`) |
| `x.includes(domain)`, unanchored regex, hostname-only compare | **bypassable** |
| `referer` check | not a gate (forgeable, often stripped) |
| none | open redirect |

## Step 4: Report

| File:Line | Class | Source | Target expression | Gate | Severity | Verdict |
| --- | --- | --- | --- | --- | --- | --- |

| Severity | Verdict | When |
| --- | --- | --- |
| `error` | open | request-derived, no gate or a bypassable one; name the class |
| `warn` | risky | gate depends on unverified data (an allowlist built from config or the DB) |
| `info` | safe | static or properly gated; for a static Class B 3xx, still suggest `redirect()` |

Rank after-login redirects first: the user is authenticated. For each `open`
finding, propose this gate:

```ts
export function safeRedirectPath(value: unknown, base: URL, fallback: string): string {
  if (typeof value !== "string" || !value.startsWith("/")) return fallback;
  try {
    const target = new URL(value, base);
    // `/.//evil.example` parses to the pathname `//evil.example`, which
    // redirect() would send as a protocol-relative URL.
    if (target.origin !== base.origin || target.pathname.startsWith("//")) return fallback;
    return `${target.pathname}${target.search}${target.hash}`;
  } catch {
    return fallback;
  }
}

return redirect(safeRedirectPath(url.searchParams.get("redirect"), url, "/dashboard"), {
  request,
});
```

`redirect()` adds the deploy `base` to a root-absolute path, so pass it the
base-free route path (what `requireSession()` puts in `?redirect=`). For a
dynamic `<a href>` or `location` write, gate the value the same way, then add
the base once with `withBase()` from `@pracht/core`.

## Step 5: Verify

Run each gate the report calls safe (or the proposed one) against the bypass
corpus; every value except the last must return the fallback. Point the import
at the gate's module (Node ≥ 22.6); for an inline or only-proposed gate, paste
the function, type annotations removed, in place of the import:

```bash
node --experimental-strip-types --input-type=module -e '
const { safeRedirectPath } = await import("./src/server/redirects.ts");
const base = new URL("https://app.example/login");
for (const v of ["//evil.example", "/\\evil.example", "/\t/evil.example", "/.//evil.example",
  "/a/..//evil.example", "https://evil.example", "javascript:alert(1)", "/dashboard?x=1"])
  console.log(JSON.stringify(v), safeRedirectPath(v, base, "/fallback"));
'
```

For a GET site, check the `Location` header on a running build
(`pracht preview`, which rebuilds `dist/`, for Node, Cloudflare, and static;
a deployed preview URL for Netlify/Vercel); stop the server afterwards:

```bash
curl -si 'http://localhost:3000/<path>?redirect=/.//evil.example' | grep -i '^location'
```

$ARGUMENTS
