---
"@datatap/core": minor
"@datatap/sqlite": minor
---

First engine release. Define resources and sources, and run pipelines with incremental cursors, schema inference and evolution (variant columns for type conflicts), and append, replace or merge writes. Each resource commits its rows, schema and cursor in one transaction. Includes the `memory()` destination for tests and the `@datatap/sqlite` destination built on `node:sqlite`.
