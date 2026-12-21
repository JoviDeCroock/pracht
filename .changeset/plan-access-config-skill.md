---
"@pracht/cli": patch
"create-pracht": patch
---

The bundled `audit-agent-surface` skill reads middleware chain, Web Bot Auth, and per-tool MCP scope changes from `pracht plan` instead of telling agents to diff the source for them.
