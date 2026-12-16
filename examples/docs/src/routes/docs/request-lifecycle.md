---
title: Request lifecycle
lead: Follow a page from the first HTML response to a link click and a data refresh. See which code runs on the server and what reaches the browser.
---

## Follow one route

Suppose `/projects` and `/projects/42` share a shell that loads the signed-in
user. Each page has a loader for its own data. Both use server rendering and
full hydration on Node.

```ts [src/routes.ts]
group({ shell: "app", middleware: ["auth"] }, [
  route("/projects", "./routes/projects.tsx"),
  route("/projects/:id", "./routes/project.tsx"),
])
```

Open the Network panel in your browser and preserve the log. Watch for
requests to the page URL as you try each step.

## Open a URL

Enter `/projects/42` in the address bar. The browser asks for a document.

```text
Browser                  Server
GET /projects/42 ──────► auth middleware
                         ├─ shell loader → user
                         └─ page loader  → project
                         render shell and page
HTML + initial data ◄───┘
hydrate the page
```

The two loaders run together after the middleware lets the request through.
Open the document response and search for `pracht-state`. The browser
uses this data to attach interactions without fetching the project again.
Return only fields the browser should receive.

## Follow a link

Open `/projects`, clear the log and follow a [Link](/docs/routing) to
`/projects/42`. Disable prefetch on the link with `prefetch="none"` to
see the request at click time.

```text
Browser                  Server
GET /projects/42 ──────► auth middleware
  route state            page loader → project
JSON ◄──────────────────┘
reuse shell and user
render project
```

Inspect the fetch request. The header `x-pracht-route-state-request: 1`
asks for JSON. The browser sends `x-pracht-shell-data: app` because it
already has that shell's data. The response includes `data` and omits
`shellData`. Moving into another shell loads its data too.

The browser can reuse [prefetched data](/docs/prefetching). A route
without server work can also skip the JSON request entirely.

## Refresh the data

Use [useRevalidate](/docs/reference/hooks#userevalidate) inside the page to request fresh
data without leaving it.

```tsx
import { useRevalidate } from "@pracht/core";

export function Refresh() {
  const revalidate = useRevalidate();
  return <button onClick={() => revalidate()}>Refresh</button>;
}
```

Click the button and inspect the JSON response. This time both loaders
run and you get `data` and `shellData`. The browser updates the project
and the user in the shell without requesting a new document.

## Why a reload can show different data

[Rendering mode](/docs/rendering) controls how the document is produced.
A fully hydrated route can fetch fresh state separately from that document.

| Mode | On a hard refresh | On a link click that needs fresh data |
| --- | --- | --- |
| SSR | The server renders the page for this request. | The server runs the loader. |
| SSG | The host serves HTML from the build. | A server can run the loader again. |
| ISG | The host serves cached HTML and regenerates it according to the route policy. | A server can run the loader independently of HTML regeneration. |
| SPA | The shell arrives first, then the browser requests page data. | The browser requests data and renders the page. |

For example, after a post changes, following a link to an SSG blog post
can show the edit while reloading still shows the version from the build.
With a [static export](/docs/adapters), navigation reads generated files
and you need a new build to publish the edit.

With [islands or no hydration](/docs/islands), expect document navigation
by default. Opting into islands navigation lets the browser swap the page
HTML and keep shared islands mounted.
