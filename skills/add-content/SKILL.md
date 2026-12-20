---
name: add-content
version: 1.1.1
description: |
  Wire `@pracht/content` collections and `@pracht/markdown` route modules:
  source discovery, Markdown pages, data collections read by loaders, locales,
  and `llms.txt` or raw-source artifacts.
  Use for "add a blog", "set up docs", "render markdown pages", "content
  collections", "my markdown route 404s".
allowed-tools:
  - Bash
  - Read
  - Write
  - Edit
  - Grep
  - Glob
  - AskUserQuestion
---

# Pracht Add Content Collections

Docs: <https://pracht.resynapse.dev/docs/content>. Never overwrite an existing
`vite.config.ts`, `wrangler.jsonc`, or content module: diff, merge, and confirm
collisions with `AskUserQuestion`.

MCP: if `pracht dev-mcp` is registered, prefer its `inspect_*`, `generate_*`, `doctor`, and `verify` tools to the CLI.

## Step 1: Pick the shape

Note `"mode"` from `pracht inspect routes --json`, then ask with
`AskUserQuestion` when the repo does not make it obvious:

| Situation | Wiring | Compiled value |
| --- | --- | --- |
| Markdown files that *are* pages (docs, blog posts) | `defineMarkdownCollection()` from `@pracht/markdown`; scans `.md`, `.markdown` | `{ html, images, head? }`; each file is a route module |
| Content read by loaders, search, or an API, rendered by your own route | `defineCollection()` from `@pracht/content`; scans `.md`, `.mdx` | the body text, unless you pass `compile` |
| A custom compiler (MDX with components, own AST, search records) | `defineCollection({ compile, module, extensions })` | whatever `compile` returns |

`@pracht/markdown` compiles with `marked`: JSX and imports in `.mdx` are not
executed. MDX with components needs the third row and the user's MDX compiler.

Also settle: collection root, `routeBase`, locales, relative images, and
**publication** (below).

| Publication question | Default | Change it with |
| --- | --- | --- |
| Raw source of a Markdown **page** | Served for `Accept: text/markdown`, and SSG pages also get `<path>.md` (`markdownFiles`) | `pracht({ markdownFiles: false })` drops the files; negotiation stays (private source: `defineCollection({ module })` exporting no `markdown`) |
| Raw source of documents that are not SSG Markdown pages | not published | `rawContentArtifacts()` |
| `llms.txt` index | none | `llmsTxtArtifacts()` (Step 6) |
| `llms-full.txt` (every indexed document's body) | emitted by `llmsTxtArtifacts()` | `fullPath: false` |

Pages router: localized Markdown pages are not covered (file paths and
collection routes disagree on the locale prefix); use the manifest router.

## Step 2: Install

Use the project's package manager (lockfile):

```bash
pnpm add @pracht/content
pnpm add @pracht/markdown @pracht/image   # Markdown pages only
pnpm add -D sharp                          # only when documents embed local images
```

## Step 3: Define the collection outside the vite config

`content.ts` (keep only the collections Step 1 chose), imported by the vite
config and tests:

```ts
import { defineCollection } from "@pracht/content"; // + llmsTxtArtifacts (Step 6)
import { defineMarkdownCollection } from "@pracht/markdown";

export const docs = defineMarkdownCollection({
  name: "docs",
  root: new URL("./src/routes/docs", import.meta.url), // pages: ./src/pages/docs
  routeBase: "/docs",
  // locales: { default: "en", supported: ["en", "fr"] },
  // images: { placeholder: "blur" },      // default "empty" — keeps CSP unchanged
  // snapshot: { raw: false },             // drop a representation you never read
  // artifacts: [llmsTxtArtifacts({       // only if Step 1 chose an index (Step 6)
  //   title: "Product docs", origin: "<deployed origin>", fullPath: false,
  //   sections: [{ heading: "Docs", match: "/docs" }],
  // })],
});

export const notes = defineCollection({ // data collection
  name: "notes",
  root: new URL("./content/notes", import.meta.url), // never under src/pages/
  routeBase: "/notes",                                // = the Step 5 route prefix
});
```

Without `sources`, `root` is scanned recursively and `index` files collapse to
their directory; pass `{ id, path, source, locale }` entries to set routes
explicitly.

## Step 4: Register the plugins (order matters)

```ts
// vite.config.ts
import { prachtContent } from "@pracht/content/vite";
import { prachtImage } from "@pracht/image/vite";
import { pracht } from "@pracht/vite-plugin";
import { defineConfig } from "vite";
import { docs, notes } from "./content";

export default defineConfig({
  plugins: [
    prachtContent({ collections: [docs, notes] }), // every collection, one call
    prachtImage(),                          // Markdown pages with relative images
    pracht(),
  ],
});
```

`unroutedDocuments` here applies to every collection: `"warn"` (default),
`"error"` for a docs site, `"ignore"` when all are data collections.

## Step 5: Routes

**Markdown pages, manifest** — one `route()` per document; they export
`Component`, `head()`, and `markdown`:

```ts
route("/docs/routing", "./routes/docs/routing.md", { render: "ssg" }),
```

**Markdown pages, pages router** — put the files under `src/pages/` with the
collection `root` pointing there; the router discovers `.md` and `.mdx`, so keep
other `.mdx` out of `src/pages/`. Do not write `src/routes.ts`. Pages render
`ssr` by default: set `pracht({ pagesDefaultRender: "ssg" })` for a static docs
site.

**Data collection** — one dynamic route reads the snapshot (Step 7). Manifest:
`route("/notes/:slug", "./routes/note.tsx", { render: "ssg" })`. Pages:
`src/pages/notes/[slug].tsx` with `export const RENDER_MODE = "ssg";`. The
sample serves single-segment, unlocalized notes; nested or translated notes
need a catch-all route.

`pracht build` (not `verify`) names every document no route serves; such a
document still reaches `llms.txt` while its page 404s. A dynamic SSG route
covers only the paths `getStaticPaths()` returns.

## Step 6: `llms.txt` artifacts

`llmsTxtArtifacts()` (collection-driven) and the core `pracht({ llmsTxt })`
option (app-graph driven) both default to `/llms.txt`; enabling both fails the
build. Pick one, or give the collection a distinct `summaryPath`.

- `` link: (document) => `${document.path}.md` `` points entries at Markdown
  only when those URLs exist (`markdownFiles`, or `rawContentArtifacts({ path })`
  returning the same URL).
- `fullPath: "/llms-guides.txt"` on a section emits a file of just its pages;
  `sort` orders entries.
- A string `match: "/docs"` compares the locale-neutral route, so it indexes
  **every** locale. For one locale pass a function:
  `match: (d) => d.locale === "en" && d.path.startsWith("/docs")`.
- Artifact paths must not overlap other files or routes; the build names the
  collision.

## Step 7: Read the collection at request time

Loaders, middleware, API routes, and capabilities import the **generated
snapshot**, never `content.ts`. `src/routes/note.tsx` for `notes`:

```tsx
import { contentLoader } from "@pracht/content/runtime";
import type { RouteComponentProps } from "@pracht/core";
import notes from "virtual:pracht/content/notes";

export async function getStaticPaths() {
  return (await notes.all()).map((d) => ({ slug: d.path.split("/").pop()! }));
}

export const loader = contentLoader(notes, {
  select: (d) => ({ title: String(d.frontmatter.title ?? ""), body: d.compiled as string }),
});

export function Component({ data }: RouteComponentProps<typeof loader>) {
  return <article><h1>{data.title}</h1><pre>{data.body}</pre></article>; // raw text; pass `compile` for HTML
}
```

- For a Markdown collection, `compiled` is `{ html, images }`: select
  `(d.compiled as CompiledMarkdown).html` (type from `@pracht/markdown`), and
  only for documents without local images; image markers are resolved only in
  the generated route module.
- `contentLoader()` matches the base-free `pathname` and throws a `404` for an
  unknown document. Every accessor is async.
- The virtual module is server-only: a client import fails the build.
  Frontmatter and compiled values must be JSON-serializable.

Append to the existing tsconfig `types` (keep what is there):
`"@pracht/content/virtual"`, plus `"@pracht/markdown/client"` for Markdown
pages.

## Step 8: Deployment notes

- **Cloudflare** — deferred content chunks need `"no_bundle": true` and an
  `ESModule` rule for `"**/*.js"`. The generated `dist/server/wrangler.json` has
  both; a `wrangler.jsonc` with its own `main` must add them (`pracht verify`
  warns).
- **Agent tools** — `createContentPageCapability()` and
  `createContentSearchCapability()` from `@pracht/content/capabilities` return
  `input`/`output`/`run`; spread them into a literal `defineCapability({ … })`
  and follow `/add-capabilities`. Both need `body` in the snapshot.

## Step 9: Verify

```bash
pracht typegen
pnpm typecheck
pracht inspect routes --json | grep -E '"/(docs|notes)/'   # routes exist
pracht build          # reconciliation warnings + artifact preflight
pracht verify --json
```

Then, with `pracht preview` running (Netlify/Vercel: `netlify dev` / `vercel
dev`):

| Check | Expect |
| --- | --- |
| `curl -s localhost:3000/docs/routing \| grep '<h1'` | the document heading |
| `curl -s localhost:3000/notes/<a note's file stem>` | `200` with its title |
| `curl -s -H 'Accept: text/markdown' localhost:3000/docs/routing` | the raw Markdown (serverful adapters only) |
| `ls dist/client/llms.txt dist/client/docs/routing.md` and `llms-full.txt` beside them | each present exactly when Step 1 chose to publish it |
| `curl -s localhost:3000/fr/docs/routing` | the translation (localized collections) |

## Rule

**Compiled Markdown renders as unsanitized HTML** via `dangerouslySetInnerHTML`.
Compile only repo-authored content; sanitize in `parse` or `render` (e.g.
`sanitize-html`) for CMS, database, or user input.

$ARGUMENTS
