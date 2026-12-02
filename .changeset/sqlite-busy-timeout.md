---
"@datatap/sqlite": patch
---

A run on SQLite now waits for another run's write lock instead of failing at once with `database is locked`. `sqlite()` takes `busyTimeoutMs` (default 5000, `0` fails at once, anything that is not a non-negative integer throws a `TypeError`). The wait retries on a timer and does not block your app's event loop, and it stops when the run is cancelled. After `busyTimeoutMs` the run fails with a `transient` error whose hint names the option. The transaction now opens when the run first writes, not when the resource starts, so a run whose source is still waiting for data no longer holds the write lock and does not block other runs. **Behaviour change:** `begin` no longer takes the lock, so a lock conflict now surfaces as a failure to lock the resource, not to begin the transaction.
