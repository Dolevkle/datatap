---
"@datatap/core": patch
"@datatap/sqlite": patch
"@datatap/postgres": patch
---

Cancelling a run no longer rolls back while a destination call is still running. The engine fires the call's signal and waits for it to settle first. Before, a SQLite commit that was waiting for a reader kept retrying after the rollback and could commit another run's transaction on a shared `DatabaseSync`. `DestinationTransaction.commit(signal)` and `DestinationConnection.readState(pipeline, signal)` now receive the signal; a destination that waits there should stop when it fires. Existing destinations that ignore the argument still type-check. The SQLite commit wait now stops at once when the run is cancelled.
