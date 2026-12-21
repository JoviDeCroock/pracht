---
"@pracht/cli": minor
---

`pracht plan` now reports loosened API and route middleware, `api.requireSameOrigin`, Web Bot Auth trust, `agents.mcp.allowedOrigins`, `agents.confirmation.mode`, and per-tool MCP scopes, marking each with `!`. The snapshot format moves to version 3, so `pracht verify` reports every committed `.pracht/app-graph.json` as stale until you run `pracht plan --write`; commit that refresh on its own, because a plan against an older snapshot prints `! access baseline unrecorded` instead of judging access changes.
