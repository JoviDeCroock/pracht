---
"create-pracht": patch
---

New projects list `preact` and `preact-render-to-string` under `dependencies`, and the generated Dockerfile copies `pnpm-workspace.yaml`, so a pnpm Docker image installs with the starter's build-script allowlist and its Node server starts after the production prune.
