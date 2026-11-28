---
"@pracht/core": minor
"@pracht/vite-plugin": minor
"@pracht/cli": minor
"create-pracht": patch
---

Add service worker support: `pracht build` bundles `src/service-worker.ts`, registers it from every page, and gives it the build's precache lists through `virtual:pracht/service-worker`, with `serveOffline()` from `@pracht/core/service-worker` to make prerendered pages work offline.
