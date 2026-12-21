---
"@pracht/core": patch
"@pracht/capabilities": patch
---

A non-boolean `api.requireSameOrigin` or `createCapabilityHost({ requireSameOrigin })` now throws, instead of a falsy value such as `0` silently turning the same-origin check off.
