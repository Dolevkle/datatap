---
"@datatap/core": patch
"@datatap/sqlite": patch
"@datatap/postgres": patch
---

Overlapping runs of one pipeline no longer overwrite each other's state: each resource re-reads the state under a lock and merges only its own entries. Per-resource cursors are now keyed by table name, so resources with the same name in different sources no longer share a cursor. `DestinationTransaction` gains `lockResource`, `lockState` and `readState`.
