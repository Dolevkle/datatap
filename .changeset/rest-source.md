---
"@datatap/rest": minor
"@datatap/core": minor
---

Add `@datatap/rest`, a declarative REST API source. Describe the endpoints, and it handles pagination (`auto`, `link-header`, `next-url`, `cursor`, `offset`, `page-number`), auth (bearer, basic, API key) with credentials sent only to the API's own origin, retries with backoff that honor `Retry-After`, request rate limits, and incremental query parameters. `map` reshapes records, and the exported `readPath` reads nested fields such as `user.login`. Core now exports the `WriteOptions` and `PrimaryKey` types, and its optional resource fields accept explicit `undefined`.
