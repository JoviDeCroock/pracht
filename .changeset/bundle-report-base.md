---
"@pracht/cli": patch
---

`pracht build --analyze` and route size budgets now measure chunk sizes correctly when the app deploys under a sub-path `base`, instead of reporting 0 bytes and passing every budget.
