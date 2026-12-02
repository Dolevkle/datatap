---
"@datatap/core": patch
"@datatap/sqlite": patch
"@datatap/postgres": patch
---

Cancelling a run no longer rolls back while a destination call is still running. The engine fires the call's signal and waits for it to settle first. Before, a SQLite commit that was waiting for a reader kept retrying after the rollback and could commit another run's transaction on a shared `DatabaseSync`. `DestinationTransaction.commit(signal)` and `DestinationConnection.readState(pipeline, signal)` now receive the signal; a destination that waits there should stop when it fires. Existing destinations that ignore the argument still type-check. The SQLite commit wait now stops at once when the run is cancelled.

A cancelled run's outcome list now matches what the destination committed. A cancel no longer interrupts a commit: `commit` receives the run's signal, and when the commit completes, the resource is `loaded` instead of `failed`. Before, a cancel during a Postgres `COMMIT` reported the resource `failed` although its rows and cursor were committed. Resources that have not started when the run is cancelled are `skipped`, and a run whose resources all committed resolves.
