---
"@datatap/core": patch
"@datatap/filesystem": patch
---

Export the `run` helper from `@datatap/core/internal` and use it in `committedFiles`, so first-party packages have one way to run an Effect as a Promise. No behavior change.
