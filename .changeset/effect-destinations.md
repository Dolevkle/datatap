---
"@datatap/core": patch
"@datatap/sqlite": patch
"@datatap/postgres": patch
---

The SQLite and Postgres destinations now use Effect inside. Their public API does not change: `sqlite()` and `postgres()` still return the Promise-based `Destination`, and failures still carry the driver's own error as their cause. Both packages now depend on `effect`, which `@datatap/core` already installs. `@datatap/core` adds an `@datatap/core/internal` subpath for datatap's own packages. It is not public API.
