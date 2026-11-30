---
"@datatap/core": patch
"@datatap/sqlite": patch
"@datatap/postgres": patch
---

Overlapping runs of one pipeline no longer overwrite each other's state: each resource re-reads the state under a lock and merges only its own entries. Per-resource cursors are now keyed by table name, so resources with the same name in different sources no longer share a cursor. **Breaking:** cursors stored before this change, under the resource name, are no longer read, so the first run after upgrading starts each incremental resource from its `start` value (a `merge` resource upserts what it reloads; an `append` resource may load duplicates). `DestinationTransaction` gains `lockResource(scope, signal)`, `lockState(pipeline, signal)` and `readState`. The `AbortSignal` fires when the engine stops waiting for the lock; Postgres then destroys the waiting connection instead of returning it to the pool, and on Postgres 14 or later the server ends the waiting backend within about a second, while the other run still holds the lock (on older servers it lingers until that run commits). Cancelling a run that waits for another run's lock rejects at once, also when the signal was already aborted or no new connection can be opened.
