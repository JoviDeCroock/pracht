---
name: add-i18n
version: 2.3.1
description: |
  Wire `@pracht/i18n`: locale detection, typed lazy dictionaries, and either
  locale-prefixed routes with hreflang or one URL per page with a cookie
  switcher, for manifest, pages-router, and static apps.
  Use for "add i18n", "set up translations", "make my app multilingual", "add
  locale routing", "switch language without changing URLs".
allowed-tools:
  - Bash
  - Read
  - Write
  - Edit
  - Grep
  - Glob
  - AskUserQuestion
---

# Pracht Add i18n

Docs: <https://pracht.resynapse.dev/docs/recipes/i18n>. Merge into existing
files (`src/routes.ts`, `src/env.d.ts`, middleware) and show the diff; never
overwrite.

MCP: if `pracht dev-mcp` is registered, prefer its `inspect_*`, `generate_*`, `doctor`, and `verify` tools to the CLI.

## Step 1: Detect the project, pick locales and a strategy

Run `pracht inspect routes --json` (`"mode"`) and read the adapter import in
`vite.config.ts`. Then ask with `AskUserQuestion` for the locales, the default
locale, and the strategy:

| | **A. Locale-prefixed** (`/en/about`) | **B. One URL per page** (`/about`) |
| --- | --- | --- |
| Use when | Public, indexable content | URLs cannot move, or the app is behind a login |
| Locale from | The path | Cookie, then `Accept-Language` |
| Render modes | Any, including `ssg`/`isg` | `ssr`/`spa` only (`Vary: Cookie, Accept-Language`) |
| hreflang | Yes | No — one URL cannot carry alternates |

| Project | Available |
| --- | --- |
| Manifest, serverful adapter | A (Step 4A) or B (Step 4B) |
| Pages router | B via `src/pages/_middleware.ts`. A needs path-prefix groups: eject to a manifest first, with the user's consent |
| `static` adapter | A only, Step 4S: no middleware, no API routes, no cookie detection |

Never move a live app's URLs without saying so; if URLs are fixed, use B.
Install with the project's package manager:

```bash
pnpm add @pracht/i18n
```

## Step 2: Instance and dictionaries

```ts
// src/i18n/index.ts
import { createDictionaries, defineI18n } from "@pracht/i18n";

export const i18n = defineI18n({ locales: ["en", "fr"], defaultLocale: "en" });

export type AppLocale = (typeof i18n.locales)[number];

export const dictionaries = createDictionaries(
  { en: () => import("./locales/en.ts"), fr: () => import("./locales/fr.ts") },
  { defaultLocale: "en" },
);
```

One module per locale — flat keys, default export, `as const`:

```ts
// src/i18n/locales/en.ts
export default {
  "home.title": "Welcome",
  "home.greeting": "Hello, {name}",
  "cart.items.one": "{count} item",
  "cart.items.other": "{count} items",
} as const;
```

Plural keys need one entry per `Intl.PluralRules` category the locale uses
(`.few`/`.many` for e.g. Polish); `tPlural()` falls back to `.other`.
Non-default locales may omit keys; `load()` merges the default underneath. A
`{param}` left unfilled renders literally, so pass every placeholder.

## Step 3: Middleware and context type

Manifest: `src/middleware/i18n.ts`. Pages: `src/pages/_middleware.ts`; if it
exists (e.g. `/add-auth`), rename its `middleware` to `existing` and export
`middleware = (args, next) => i18n.middleware(args, async () => existing(args, next))`.

```ts
import type { MiddlewareFn } from "@pracht/core";
import { i18n } from "../i18n/index.ts";

export const middleware: MiddlewareFn = i18n.middleware;
```

It sets `context.locale` and appends `Vary` for the sources it consulted. Keep
the default detect order `["path", "cookie", "header"]`.

`src/env.d.ts` — if `Register.context` already exists, intersect:
`context: Existing & I18nRequestContext<AppLocale>`.

```ts
import type { I18nRequestContext } from "@pracht/i18n";
import type { AppLocale } from "./i18n/index.ts";

declare module "@pracht/core" {
  interface Register {
    context: I18nRequestContext<AppLocale>;
  }
}
```

## Step 4A: Locale-prefixed URLs (manifest)

One `pathPrefix` group per locale, so `/zz/about` 404s. Never use a `/:locale`
param route — it matches any first segment. Merge into the existing
`defineApp({...})`: move the routes being localized (keep their `shell`) into
`localizedRoutes`, and keep shells, other routes, and `notFound`:

```ts
const localizedRoutes = [
  route("/", "./routes/home.tsx", { render: "ssg", shell: "public" }),
  route("/about", "./routes/about.tsx", { render: "ssg", shell: "public" }),
];

// inside defineApp({...}):
middleware: { i18n: "./middleware/i18n.ts" },
routes: [
  group({ middleware: ["i18n"] }, [
    group({ pathPrefix: "/en" }, localizedRoutes),
    group({ pathPrefix: "/fr" }, localizedRoutes),
    route("/", "./routes/locale-redirect.tsx", { render: "ssr" }),
  ]),
  // …existing unlocalized routes
],
```

`src/routes/locale-redirect.tsx`:

```ts
import { redirect, type LoaderArgs } from "@pracht/core";
import { i18n } from "../i18n/index.ts";

export async function loader({ context, request }: LoaderArgs) {
  return redirect(i18n.localePath("/", context.locale), { request });
}

export function Component() {
  return null;
}
```

- With explicit route `id`s, each locale's copy needs unique ones.
- Build links with `i18n.localePath()`. It emits the locale exactly as
  registered (`/en-US`), so spell each `pathPrefix` the same way.
- A dynamic prefixed route's `getStaticPaths()` returns only its own params
  (`{ slug }`); the prefix groups already multiply by locale. If locales have
  different slug sets, give each locale its own route module.
- SSG/ISG pages cannot set the cookie server-side; the Step 5 `useEffect`
  persists it after hydration (full-hydration routes only).

## Step 4B: One URL per page

Add the `i18n` middleware to the routes' group (manifest) or to
`_middleware.ts` (pages); no prefix groups, no detector. Those routes must be
`ssr` or `spa`. The switcher posts to `src/api/locale.ts`:

```ts
import { redirect, type ApiRouteArgs } from "@pracht/core";
import { i18n } from "../i18n/index.ts";

function sameOriginPath(value: FormDataEntryValue | null, base: URL, fallback: string): string {
  if (typeof value !== "string" || !value.startsWith("/")) return fallback;
  try {
    const target = new URL(value, base);
    // `/.//evil.com` parses to the pathname `//evil.com`: protocol-relative, off-origin.
    if (target.origin !== base.origin || target.pathname.startsWith("//")) return fallback;
    return `${target.pathname}${target.search}${target.hash}`;
  } catch {
    return fallback;
  }
}

export async function POST({ request, url }: ApiRouteArgs) {
  const form = await request.formData();
  const locale = form.get("locale");
  if (!i18n.isLocale(locale)) return new Response("Unknown locale", { status: 400 });

  const response = redirect(sameOriginPath(form.get("next"), url, "/"), { request, status: 303 });
  response.headers.append("set-cookie", i18n.localeCookie(locale, { url }));
  return response;
}
```

Switcher component:

```tsx
// src/components/locale-switcher.tsx
import { Form, stripBase, useLocation, withBase } from "@pracht/core";
import { i18n } from "../i18n/index.ts";

export function LocaleSwitcher() {
  const { pathname, search } = useLocation();
  // `redirect()` re-adds the deploy base, so send the base-free path.
  const next = `${stripBase(pathname) ?? "/"}${search}`;
  return (
    <Form method="post" action={withBase("/api/locale")}>
      <input type="hidden" name="next" value={next} />
      {i18n.locales.map((locale) => <button key={locale} name="locale" value={locale}>{locale}</button>)}
    </Form>
  );
}
```

For an instant switch with no request, copy the guarded hook from
<https://github.com/JoviDeCroock/pracht/blob/main/examples/basic/src/routes/greeting.tsx>
rather than writing one.

## Step 4S: Static export (strategy A)

No middleware or API routes are allowed. Use 4A's prefix groups without the
`i18n` middleware, every route `ssg`, and replace the detector with an `ssg`
page at `/` that links to each `i18n.localePath("/", locale)`. Step 5's
loader reads the locale from the path (its `static` comment).

## Step 5: Loaders, head, components

```tsx
import { stripBase, withBase, type HeadArgs, type LoaderArgs, type RouteComponentProps } from "@pracht/core";
import { t } from "@pracht/i18n";
import { useEffect } from "preact/hooks";
import { dictionaries, i18n } from "../i18n/index.ts";

const SITE_ORIGIN = "https://example.com"; // canonical origin, never url.origin

export async function loader({ context }: LoaderArgs) {
  const locale = context.locale;
  // static (4S): loader({ url }) and
  // const locale = i18n.splitLocale(stripBase(url.pathname) ?? url.pathname).locale ?? i18n.defaultLocale;
  return { locale, messages: await dictionaries.load(locale) };
}

export function head({ data, url }: HeadArgs<typeof loader>) {
  const path = stripBase(url.pathname) ?? url.pathname;
  return {
    lang: data.locale,
    title: t(data.messages, "home.title"),
    // Strategy A only. x-default → default locale: unprefixed pages other than `/` do not exist.
    link: i18n.hreflang(path, { xDefault: i18n.defaultLocale }).map((link) => ({
      ...link,
      href: new URL(withBase(link.href), SITE_ORIGIN).href,
    })),
  };
}

export function Component({ data }: RouteComponentProps<typeof loader>) {
  useEffect(() => {
    i18n.setLocaleCookie(data.locale); // strategy A: remember a prerendered visit
  }, [data.locale]);
  return <h1>{t(data.messages, "home.greeting", { name: "Ada" })}</h1>;
}
```

- `messages` is serializable, so `t()` works after hydration too.
- Strategy B: drop `link` and the `useEffect`; set `lang` only.
- Format dates and numbers with `Intl.*` and `data.locale`.
- Add every per-locale URL to the sitemap (`/audit-seo`).

## Step 6: Verify

```bash
pracht typegen
pnpm typecheck
pracht verify --json
```

Then `curl -si` against `pracht dev` (static: `pracht build && pracht preview`,
and `/` returns `200` with a link per locale instead of the two redirects):

| Strategy | Request | Expect |
| --- | --- | --- |
| A | `/` with `Accept-Language: fr` | `302`, `location: /fr` |
| A | `/` with `Cookie: pracht_locale=en` and `Accept-Language: fr` | `302` to `/en` (cookie beats header) |
| A | `/fr/about` | French content, `<html lang="fr">`, one `hreflang` per locale plus `x-default`, all absolute |
| A | each `hreflang` href | `200` |
| A | `/zz/about` | `404` |
| B | `/about` with `Accept-Language: fr`, no cookie | French content, `Vary` includes `Cookie` and `Accept-Language`, no `Set-Cookie` |
| B | `/about` with `Cookie: pracht_locale=fr` and `Accept-Language: en` | French content |
| B | `POST /api/locale` `-d 'locale=fr&next=/about'` `-H 'Origin: http://localhost:3000'` | `303` to `/about` + `Set-Cookie: pracht_locale=fr` |
| B | same with `locale=zz`, then `next=//evil.com` | `400`; `303` to `/` |

Run `pnpm test` / `pnpm e2e` only if `package.json` defines them.

## Rules

1. Only registered locales reach paths, cookies, or hreflang: use
   `i18n.isLocale()`/`localePath()`, never string concatenation on user input.
2. Keep `createDictionaries` loaders as per-locale lazy imports resolved in
   loaders; never bundle every translation into the client.

$ARGUMENTS
