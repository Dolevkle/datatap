---
"@datatap/rest": patch
---

Refuse a URL that `fetch` cannot request instead of retrying it. A next-page link or redirect `Location` that is not `http` or `https`, or that includes a user name or password, fails the resource as a `data` error that names the URL without its credentials. Before, `fetch` threw, and the run failed as a retryable `transient` error that could never succeed. `rest()` throws a `TypeError` for such a `baseUrl`.
