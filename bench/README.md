# bench

Measures what pracht costs an application, so the numbers on the docs site come
from a command anyone can re-run instead of from memory.

```bash
pnpm bench              # bytes + timings, printed as a table
pnpm bench:check        # bytes only, fails when they drift (what CI runs)
node bench/run.mjs --json
node bench/run.mjs --bytes-only --update   # re-record bench/baseline.json
node bench/run.mjs --requests=2000         # more requests per server-probe row
```

## Two kinds of number

**Bytes are deterministic.** The same commit on the same package versions emits
byte-identical chunks. They are recorded in `baseline.json`, and
`pnpm bench:check` fails the build when they move — an accidental import that
pulls a new module into the client entry shows up as a failing PR rather than as
a surprise six months later.

**Timings are not.** They move with machine load, and this repo is routinely
built on a laptop running several workspaces at once. The harness measures them,
reports the median of N samples with the observed spread, and discards the first
sample — but nothing in CI fails on a timing, because a shared runner cannot
produce a number worth failing on.

## The fixtures

`fixtures/ladder` is one app with three routes that render *identical markup* and
share one `Counter` component. The only variable across them is the hydration
mode, so the difference between two rows is framework runtime rather than
application code.

| Route      | Hydration  |
| ---------- | ---------- |
| `/none`    | `none`     |
| `/islands` | `islands`  |
| `/full`    | `full`     |

It is built five times: once as-is, once with `PRACHT_BENCH_PREFETCH=off`
(`pracht({ client: { prefetch: false } })`), once with
`PRACHT_BENCH_GUARDS=off` (`pracht({ client: { navigationGuards: false } })`),
once with `PRACHT_BENCH_RICH_DATA=on` (`pracht({ client: { richData: true } })`),
and once with `PRACHT_BENCH_ISLANDS_NAVIGATION=on`
(`pracht({ client: { islandsNavigation: true } })`, measured on `/islands`).
Every other input is identical across the five, so each delta is that one
runtime and nothing else.

`fixtures/compat` is the same full-hydration page with `preact/compat` in the
client graph. It is a separate app on purpose: `preact/compat` lands in the
shared vendor chunk, so measuring it inside the ladder build would inflate every
other rung.

## The route-scale fixture

The ladder has three routes, so nothing that grows with the manifest shows up
in it. `scale-app.mjs` generates one app at a given route count: every route
server-rendered with full hydration, half with a loader, one in three with a
dynamic segment. The harness builds it at 50 and 500 routes in the gitignored
`bench/.scale/` (borrowing `fixtures/ladder/node_modules`), measures `/` in
each, and deletes it. It stays inside the checkout because module order
follows absolute paths, so the same app built in a temp directory gives
different bytes depending on where the checkout lives.

| Row                          | What it shows                                   |
| ---------------------------- | ----------------------------------------------- |
| `hydration: full, 50 routes`  | A small app's full-hydration page               |
| `hydration: full, 500 routes` | The same page once the manifest is 10× larger   |

The rows are bytes, so they live in `baseline.json` under `routeScale` and
`--check` gates them exactly like the ladder.

With timings on (no `--bytes-only`), `ssr-probe.mjs` serves each built app
through its own Node handler over loopback — `--requests` requests per row,
8 in flight, after a warm-up — and reports throughput, latency through the
last body byte, and heap retained after a full GC per request for an SSR
document, a route-state request and a 404. Any wrong response fails the probe.
The heap figure includes the probe's own client. A jump between two commits
can indicate per-request state outliving its response. CI reports no timing
or memory failures.

`budget-probe.mjs` targets the request budget alone. After `pnpm build`, run
`node --expose-gc bench/budget-probe.mjs [requests]` (100,000 by default). It
serves requests in-process through the built `handlePrachtRequest`, each with
its own client signal and a handler that adds an abort listener, and reports
the heap retained per request for an API route streaming its own body, a
capability POST, and a capability POST rejected before `run()`. The default
30 s budget outlasts each row, so a budget a finished request left running
shows up here; every row should stay under 200 B.

## Browser readiness and navigation

After `pnpm build`, run `pnpm bench:browser` with Chromium installed. Pass a
sample count with `pnpm bench:browser 20` (default 10). The probe builds separate
50- and 500-route apps with 1,000 distinct links in the shell. Each visit uses
a fresh browser context against the production Node handler over loopback.
One warm-up visit per app is discarded.

- `readyMs` runs from document navigation start to Pracht setting
  `data-pracht-hydrated`. It includes the document, hydration and prefetch setup.
- `navigationMs` and `loaderNavigationMs` run from a programmatic click to
  the new heading appearing in the DOM, first without a loader, then with one.
  There is no hover or focus before either click. Paint time is excluded.
  A document reload, wrong heading or unexpected route-state traffic fails the run.

The JSON includes raw samples and nearest-rank p50 and p95 in milliseconds.
With fewer than 20 samples the p95 is the slowest visit. Compare repeated runs
on the same machine. Neither browser nor server latency is a CI gate.

## What `+ lazy` counts

`pracht build --analyze` reports the chunks a route loads *to hydrate*. The
client router then `import()`s part of its own runtime — today, the prefetch
runtime — so those bytes reach the browser on a full-hydration route without
appearing in any route total.

The harness finds them by subtraction: every emitted client chunk the route
report attributes to nothing. They are added only to full-hydration rows,
because the islands bootstrap imports neither the router nor the prefetch
runtime, and `hydration: "none"` ships no JavaScript at all.

This is why the two prefetch rows differ by ~1.4 KB gzip in the `+ lazy` column
but only ~0.3 KB in the reported column. The published ladder quotes the cold
number.

## When the baseline moves

A failing `pnpm bench:check` is a question, not a verdict: did this PR mean to
change what every app downloads? If yes, run `pnpm bench:update` and commit
what it changes.

`baseline.json` is the only place the numbers are recorded. Every page that
quotes one — the performance and why-pracht tables, the home page ladder, the
README — is listed in `published-numbers.mjs`, and `--update` rewrites them
from the baseline it just wrote. `published-numbers.test.mjs` fails the unit
suite when a quoted number disagrees with the baseline or a listed quote can no
longer be found, so a page cannot fall behind silently.

Two PRs that both move bytes therefore collide in `baseline.json` alone. Resolve
the conflict by rebasing and re-running `pnpm bench:update`, never by merging
the numbers by hand: the gate is exact, so only a fresh measurement of the
merged tree is right. To quote a new number on a page, add an entry to
`PUBLISHED` rather than typing it in.

## Agent and developer task completion

`tasks/` contains a separate, opt-in [task benchmark](tasks/README.md) with
versioned coding/runtime prompts, acceptance criteria, disposable-checkout
execution, and result summaries. It is independent of the client-byte gate and
does not invoke a model unless you configure an agent command.
