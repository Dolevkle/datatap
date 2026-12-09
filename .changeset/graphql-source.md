---
"@datatap/graphql": minor
"@datatap/rest": minor
"datatap": minor
---

Add `@datatap/graphql` and the `datatap/graphql` subpath, a GraphQL source for connections such as GitHub, Shopify and Linear. `graphql({ url, auth })` takes the same auth, `headers`, `retry`, `requestsPerSecond` and `fetch` as `rest()`, and `resource(name, { query, variables, dataPath })` sends each page as one POST of `{ query, variables }`. It reads `nodes` or `edges { node }` under `data.<dataPath>` (the resource name by default), skips `null` entries, and pages with `pageInfo { hasNextPage endCursor }` by setting the `$after` variable, so the query must declare it. A selection without `pageInfo`, a connection with more pages but no `$after`, and an object with `pageInfo` but no `nodes` or `edges` fail as `data` errors that say what to add. `cursor: { field, variable, toVariable }` sets one variable from the last loaded value for incremental loads. Runs resume from the page they stopped at, and `schema`, `filter`, `table`, `write` and `primaryKey` work as in `rest()`. A 200 response with an `errors` list always fails the run and never stores partial data: `THROTTLED`, `RATELIMITED`, `RATE_LIMITED` and `x-ratelimit-remaining: 0` are retried as `rate-limit`, `INTERNAL_SERVER_ERROR` as `transient`, `ACCESS_DENIED` as `auth`, and everything else is `data`. `@datatap/graphql` re-exports the auth helpers and error classes, so you never import `datatap/rest` for it.

`@datatap/rest` gains the `@datatap/rest/internal` subpath for first-party sources. It has no semver promise.
