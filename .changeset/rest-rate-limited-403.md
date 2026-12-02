---
"@datatap/rest": patch
---

A 403 response that carries a `Retry-After` header or `X-RateLimit-Remaining: 0` is now a `rate-limit` error, not `auth`. GitHub answers a rate limit this way. The client retries it like a 429, with the same backoff, `Retry-After` delay and `maxDelayMs` cap, and the error carries the rate-limit hint. Every other 403 stays `auth`. `HttpError` now stores `kind` and `hint` as fields set from the status and headers, so code that constructs an `HttpError` must pass them.
