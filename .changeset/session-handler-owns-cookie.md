---
"@pracht/session": patch
---

Session middleware no longer appends its own `Set-Cookie` when the handler already set the session cookie, so a logout or login `regenerate()` through `storage.getSession(request)` sticks under `rolling: true`.
