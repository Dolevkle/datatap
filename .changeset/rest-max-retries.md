---
"@datatap/rest": patch
---

`rest()` throws a `TypeError` when `retry.maxRetries` is not a whole number, as it already does for `concurrency`. Before, `maxRetries: 1.5` was accepted and retried once.
