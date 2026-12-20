---
"@pracht/cli": patch
---

`pracht generate route --path "/docs/*" --static-paths` now keys the stub's param as `"*"`, so the example path prerenders instead of only `/docs`.
