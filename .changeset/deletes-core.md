---
"@datatap/core": minor
"@datatap/rest": minor
"@datatap/graphql": minor
"@datatap/sql": minor
---

A `write: "merge"` resource takes `deleted: (record) => boolean`. The engine keeps the last record per primary key in each batch, upserts the live ones and calls the new optional `Destination` transaction method `delete(table, keys)` with the deleted keys. A deletion record still moves the cursor and takes part in schema inference. Results gain `deletedCount`, and `memory()` implements `delete`. A resource with `deleted` fails before it loads when its destination has no `delete`. `datatap/rest`, `datatap/graphql` and the SQL sources pass the option on.
