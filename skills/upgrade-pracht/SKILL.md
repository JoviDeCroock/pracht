---
name: upgrade-pracht
version: 1.4.1
description: |
  Upgrade `@pracht/*` packages: inventory versions, read the changelogs, map
  breaking changes to the app's code, apply, and verify with doctor, typegen,
  build, and tests — or stop at the impact report when only asked what changed.
  Use for "upgrade pracht", "update @pracht packages", "what changed in the new
  pracht version", "is this upgrade safe".
allowed-tools:
  - Bash
  - Read
  - Write
  - Edit
  - Grep
  - Glob
  - AskUserQuestion
---

# Pracht Upgrade

Read the changelogs *before* installing. Steps 1–4 are read-only. If the user
only asked what changed or whether an upgrade is safe, stop after the Step 4
report.

Package-manager commands (pick by lockfile):

| Action | pnpm | npm | yarn | bun |
| --- | --- | --- | --- | --- |
| Who resolves core | `pnpm why @pracht/core` | `npm ls @pracht/core` | `yarn why @pracht/core` | `bun pm ls --all \| grep @pracht/core` |
| Install | `pnpm install` | `npm install` | `yarn install` | `bun install` |

## Step 1: Inventory

Read `dependencies` and `devDependencies` in `package.json` for every
`@pracht/*` package, and the resolved version from
`node_modules/<pkg>/package.json`. Latest published:
`npm view <pkg> version`. `create-pracht` is a scaffolder, not a runtime
dependency; ignore it.

## Step 2: Versioning model

| Packages | Line | Rule |
| --- | --- | --- |
| `@pracht/core`, `@pracht/capabilities`, `@pracht/vite-plugin` | 1.x, released together at one version | move the ones the app lists to the same version |
| `@pracht/cli`, `@pracht/adapter-*` | 1.x, independent | semver: only a major is breaking |
| `@pracht/content`, `i18n`, `image`, `markdown`, `openapi`, `preact-ssr-precompile`, `query`, `session`, `test` | 0.x, independent | a minor may be breaking — read `### Minor Changes` as carefully as majors |

Most packages peer-depend on `@pracht/core` (and `@pracht/openapi` on
`@pracht/cli` and `@pracht/vite-plugin`), so a new release can need a newer
core than the app has. Read the target versions' peers before installing:

```bash
npm view <pkg>@<target> peerDependencies
```

Check each peer against the app — notably `vite`, `preact` (`@pracht/query`
accepts Preact 10 only), `preact-render-to-string`, `wrangler`, `sharp`,
`playwright-core`, `@tanstack/preact-query`. Never force a conflict through
with `--legacy-peer-deps` or `--force`: a second core copy splits the runtime.
Coming from core 0.x, read every `### Major Changes` entry up to 1.0.0.

## Step 3: Read the changelogs

Fetch each installed package's changelog from the repo (the npm tarballs carry
none except the *installed* CLI, which ends at the installed release):

```
https://raw.githubusercontent.com/JoviDeCroock/pracht/main/packages/<dir>/CHANGELOG.md
```

| Package | `<dir>` |
| --- | --- |
| `@pracht/core` | `framework` |
| `@pracht/adapter-<name>` | `adapter-<name>` |
| every other `@pracht/<name>` | `<name>` |

Sections are `## X.Y.Z` with `### Major Changes` / `### Minor Changes` /
`### Patch Changes`. Read every section after the installed version up to the
target; if the target's section is missing, report that instead of guessing.

## Step 4: Map changes onto this app

Classify each entry as breaking / feature / fix. For each breaking entry (and
each 0.x minor), grep the app for the APIs, exports, options, and generated
files it names; record affected files, the prescribed migration, and whether
it is mechanical.

| Package | Installed → Target | Breaking entries | App impact | Migration |
| ------- | ------------------ | ---------------- | ---------- | --------- |

Add peer conflicts from Step 2 as rows. Advisory request → stop here.

## Step 5: Confirm, then apply

Confirm the target versions and migrations with `AskUserQuestion`.

If `git status --porcelain` prints anything, ask the user to commit their work
(or `git stash push -u -m pre-pracht-upgrade`); never upgrade on top of
unrelated edits. Once it prints nothing, record `git rev-parse HEAD` as
`<baseline>`.

Edit each `@pracht/*` range in `package.json` in place — same section, same
`^`/`~`/exact style — then run the table's install row once. Apply the agreed migrations one
changelog entry at a time; read the docs for each changed API with
`pracht docs <topic>` (served by the newly installed CLI).

## Step 6: Verification ladder

Run in order through the package manager (`pnpm exec pracht`, `npx pracht`);
fix and rerun from the top at the first failure. With `pracht dev-mcp`
registered, its `doctor` and `verify` tools are equivalent.

```bash
pracht doctor --json          # also act on warnings: old scaffolds learn config changes here
pracht typegen                # only if src/pracht.d.ts or src/pracht-routes.ts exists
pracht typegen --check        # same condition
pracht verify --json
pracht build
```

Then the project's `typecheck` and `test` scripts **if they exist** (read
`package.json`); a missing script is reported as "no coverage", not a
failure. Finally confirm a single core: the "who resolves core" command must
show exactly one version.

If the user agreed to commits, commit the upgrade and its fixes as one commit.

## Step 7: Rollback

If the ladder cannot be made green, ask, then undo the whole family — never
one package (that recreates the Step 2 peer conflicts):

| State | Undo | Confirm |
| --- | --- | --- |
| Committed | `git revert --no-edit <upgrade-commit>` | `git diff --stat <baseline> HEAD` prints nothing |
| Uncommitted | `git stash push -u -m pracht-upgrade-attempt` (keeps it recoverable) | `git rev-parse HEAD` is `<baseline>`; `git status --porcelain` prints nothing |

Then run the install row. If the user stashed in Step 5, restore it last —
after a rollback or a successful upgrade: find `pre-pracht-upgrade` in
`git stash list` and `git stash pop --index stash@{<n>}`. Never `git restore`, `git checkout --`, or
`git reset --hard` user files.

## Rules

1. Upgrade and roll back the `@pracht/*` family as a unit.
2. Never apply a breaking migration without `AskUserQuestion` confirmation.
3. Never hand-edit lockfiles.

$ARGUMENTS
