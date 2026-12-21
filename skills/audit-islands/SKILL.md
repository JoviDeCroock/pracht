---
name: audit-islands
version: 1.2.4
description: |
  Audit pracht hydration: routes that should use `hydration: "islands"` or
  `"none"`, dead interactivity, non-serializable island props, and mis-tuned
  `client` strategies.
  Use for "audit islands", "reduce hydration", "why is this island not
  interactive", "check partial hydration".
allowed-tools:
  - Bash
  - Read
  - Grep
  - Glob
---

# Pracht Audit Islands

Report-only audit of hydration modes and islands usage (see <https://pracht.resynapse.dev/docs/islands>).

## Step 1: Enumerate routes and hydration modes

MCP: if `pracht dev-mcp` is registered, prefer its `inspect_*`, `doctor`, and `verify` tools to the CLI.
Run `pracht` through the project's package manager (`pnpm exec pracht`, `npx pracht`).

```bash
pracht inspect routes --json   # needs a vite config registering the pracht plugin
```

If the command fails with `combines render: "spa" with hydration`, `combines
streaming: true with`, or `declares WebMCP capabilities with hydration:
"none"`, report that route as the one `error` finding and stop — the app does
not build until it is fixed.

Each entry in `routes[]` (and `notFound`) carries `hydrationEffective`
(`"full"` when unset), `render`, `streaming`, `capabilities`, `file`, and
`shellFile`. The islands directory is `pracht({ islandsDir })` in the vite
config, default `src/islands/`. In pages-router apps (`mode: "pages"`) a page
sets hydration with `export const HYDRATION = "islands" | "none"`; islands
still live in the configured islands directory.

## Step 2: Measure what each route ships

```bash
R="${TMPDIR:-/tmp}/pracht-islands-build.json"; pracht build --json > "$R"; echo "$R"
pracht inspect build --json
```

The build rewrites `dist/`; say so before running it. Read
`routes[].totalGzipBytes` per `routes[].path` from the printed path (the hydration bytes;
`--json` implies `--analyze`; `notFound` is not measured — label it
unavailable):

| `routes[].hydration` | `totalGzipBytes` counts |
| --- | --- |
| absent (full) | route + shell chunks + shared client entry |
| `"islands"` | islands bootstrap + every island chunk in the app (upper bound per page) |
| `"none"` | `0` |

`build.adapterTarget` from the second command is the deploy target (3a, 3f).

## Step 3: Run the checks

### 3a. Over-hydration (`warn`; `info` under 5 KB gzip)

Candidates are routes with `hydrationEffective: "full"`, except routes with
`render: "spa"` or `streaming: true`, and `notFound` when the target is
`static` with a `staticAdapter({ fallback })`. For each
remaining route, read the route module, its shell, the app root (`root` in the
inspect output), and the components they import. "Client behaviour" below means
an `on*` handler, a state, effect, or ref hook, or a `<Script>` whose `strategy`
is not `"beforeHydration"`; read-only hooks such as `useLocation()` do not count,
except on prerendered (`ssg`/`isg`, static `notFound`) routes, where a URL read
without hydration stays frozen at its build-time value:

| What the route + shell tree contains | Recommend |
| --- | --- |
| No client behaviour (a `<Form>` still submits natively) | `hydration: "none"` — or `"islands"` if the route has `capabilities` (page tools need JS) |
| Client behaviour confined to ≤3 leaf components that take serializable props and read no context (`useRouteData`, `useShellData`, `useQuery`, root providers — an island hydrates with no provider; pass such values as props) | `hydration: "islands"`, those components moved into the islands directory |
| Anything else (client router, shared state across the page) | no finding |

Put the current `totalGzipBytes` in the finding as the baseline. For `none`
the saving is that total. For `islands`, the moved widgets have no chunks yet,
so report the saving as an estimate (baseline minus the islands bootstrap and
the widgets' source). Deep chunk analysis belongs to `/audit-bundles`.

### 3b. Dead interactivity (`error`)

On `hydration: "islands"` and `"none"` routes, any component rendered outside
a live island subtree is inert HTML. Walk the render tree from the route and
shell:

- A component imported and rendered **by an island** hydrates with it — not a
  finding.
- A component under the islands directory hydrates (default and named function
  exports alike) — not a finding, except on `"none"` routes, where islands
  also stay static HTML.
- Anything else with client behaviour (3a) — including markup passed to an
  island as `children`, which renders once on the server — is dead. Flag it
  with the file and line; the fix is moving it into the islands directory
  under the 3a conditions, plus `hydration: "islands"` on a `"none"` route.

### 3c. Island and server-island props (`error`)

Props are JSON-serialized into the HTML and rendering throws, naming the prop
path. At every island call site on an `"islands"` route (not islands rendered
inside another island's own component tree, which hydrate with it and take
any props), and every server-island call site on any route, flag props that
are functions, symbols, bigints, `NaN`/`Infinity`, `undefined` inside an
array, class instances
(`Date`, `Map`, ...), JSX elements, or circular. A server island also throws
when given `children`; its `fallback` prop is not serialized and may be JSX.

Island children (islands routes only) — flag:

- a render function passed as children (it throws);
- children the island expects to re-render or pass props into, and islands
  among the children that read context the outer island provides (the browser
  gives them the default) — move them inside the island or pass a prop;
- an island that splits markup children with `toChildArray` or
  `Children.count` (tabs, carousels): it receives one opaque node, so labels
  belong in props and panels are toggled through a ref (`hidden`);
- an island that renders `children` inside `<p>`, `<a>`, or `<button>` while
  call sites pass block elements, links, or buttons, or raw HTML children that
  may be malformed: the browser moves those nodes and the island stays
  unhydrated.

### 3d. Hydration strategy (`info`)

Flag islands on the default `client="load"` (chunk modulepreloaded) that sit
below the fold or are not needed at first paint (comments, newsletter signup,
footer) → `client="visible"` or `client="idle"`.

### 3e. Navigation state across islands/none routes (`warn`)

`"islands"` and `"none"` routes never load the client router; navigation to,
from, and between them is a new document, and route-state prefetching skips
them. Flag in-memory stores or module-level caches expected to survive such
navigations.

With `pracht({ client: { islandsNavigation: true } })`, links from an islands
page to another islands or `"none"` page swap it in place (a visit that starts
on a `"none"` page has no bootstrap; one reached by a swap keeps swapping); an
island both pages render with the same props, `client` strategy, and children keeps its state. Still flag state that
must survive a new document load: a link to a full-hydration or API route, a
reload, and every case under "When pages still load normally" in the islands
docs (nonce CSP, differing security headers, newer deployment, HTTP-cache
restore, among others).

Flag apps that load extra JavaScript to animate these navigations;
`defineApp({ viewTransitions: true })` does it without any.

### 3f. Per-visitor data in islands on cached pages (`warn`)

Island props on an `ssg`/`isg` route are fixed at build or regeneration time
and shared by every visitor. Flag islands whose props look personal and
islands that exist only to `fetch` session, cart, or "signed in as" data in
`useEffect`. The fix depends on `build.adapterTarget`:

| Target | Suggested fix |
| --- | --- |
| `static` | keep the client-side island (server islands fail a static build) |
| any server adapter | a server island (`pracht({ serverIslandsDir })`, default `src/server-islands/`, see <https://pracht.resynapse.dev/docs/server-islands>) listed in the route's or its shell's `export const serverIslands` |

Islands rendered inside a server island hydrate only on `"islands"` routes; on
full-hydration routes they stay static HTML — flag those (`warn`) if they are
expected to be interactive.

## Step 4: Report

| Route | File | Severity | Finding | Suggested fix |
| --- | --- | --- | --- | --- |

In a running app each hydrated island root carries `data-hydrated="true"`
(`html[data-pracht-islands-hydrated="true"]` once all `load` islands are done);
`/scaffold-e2e` can assert these.

Report only — never edit routes, components, or config.

$ARGUMENTS
