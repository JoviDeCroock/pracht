---
"@pracht/cli": patch
"create-pracht": patch
---

The `scaffold-tests` skill now tells agents that `PrachtRuntimeProvider` does not supply `useShellData()` or `useNavigate()`, so generated component tests stop asserting on them.
