---
"@pracht/cli": minor
---

`pracht plan` now reports changes to `api.middleware`, `api.requireSameOrigin`, the `agents.webBotAuth` policy and trusted keys, `agents.mcp.allowedOrigins`, `agents.confirmation.mode`, and per-tool `expose.mcp.scopes`, marking each loosening with `!`. Apps that set any of these get a stale `.pracht/app-graph.json` after upgrading; run `pracht plan --write` to refresh it.
