---
"@pracht/cli": patch
---

`pracht generate` no longer leaves a new module file behind when it cannot update the app manifest, so the command can be retried after fixing the manifest.
