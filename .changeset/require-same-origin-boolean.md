---
"@pracht/core": patch
"@pracht/capabilities": patch
---

A non-boolean `api.requireSameOrigin` (or `createCapabilityHost({ requireSameOrigin })`), such as `0` or `null`, now throws instead of silently turning the same-origin check off.
