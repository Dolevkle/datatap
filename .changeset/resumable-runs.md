---
"datatap": minor
"@datatap/core": minor
---

Resume long runs from checkpoints.

- A `load` function can yield `position(value)` between records or pages. At the first position after `batchSize` records, datatap commits the rows, the schema and the position in one transaction. A run that fails, is cancelled or is killed loses only the records after its last checkpoint, and the next run gets the position as `resumeFrom` on its context and continues, storing every record once. A source that yields no positions keeps the one-transaction, all-or-nothing behavior.
- `run(resources, { deadline })` takes a time budget in milliseconds. At the first position after it passes, the resource commits and stops as `partial`, and the resources after it are `skipped`. Run again to continue.
- `run(resources, { restart: true })` drops an unfinished run's position and starts from the last completed cursor. Earlier checkpointed rows are not deleted: `merge` upserts them in place, while `append` inserts them again (use `fullRefresh: true` to truncate and reload).
- **Breaking:** `LoadResult.resources` is a union on `status`: `loaded`, `partial` or `skipped`. Each entry still has `rowCount` and `schemaChanges`. `RunError.resources` can also list `partial` resources.
- `onProgress` receives `resource-checkpointed` after each checkpoint and `resource-partial` when a resource stops early.
- A run checks before each write that the table's stored progress is the one it expects. If another run took over, it stops `partial` instead of loading the same records twice.
- The table state gains an optional `progress` field; existing states still read as version 2.
