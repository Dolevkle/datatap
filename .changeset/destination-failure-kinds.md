---
"@datatap/core": patch
"@datatap/sqlite": patch
"@datatap/postgres": patch
---

SQLite and Postgres failures now carry a real `kind` and a `hint` instead of `unknown`. `Destination` gains an optional `classify(error)` that returns a kind and a hint, or `undefined` to fall back to the `kind` and `hint` on the thrown value; `RunError.cause.cause` is still the driver's own error. If `classify` throws, the engine logs a warning and falls back to that default. Postgres maps SQLSTATE codes and classes plus Node network error codes: a bad password, an unknown role or a missing privilege is `auth`, a refused or dropped connection, a server shutdown, too many connections, a deadlock or a serialization failure is `transient`, and a rejected value (classes `22` and `23`) is `data`. When the Postgres server ends a run's connection, for example with `pg_terminate_backend` or a restart, the run now fails as `transient` with the `pg` error as its cause, instead of crashing the app with an uncaught `error` event. SQLite maps the primary result code of the `node:sqlite` error: busy and locked are `transient`, read-only is `auth`, and constraint, datatype mismatch, too big and range are `data`.
