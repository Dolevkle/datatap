# File sources

An app developer loads a folder of CSV, JSON Lines or Parquet files from a local directory or S3 with `filesystemSource({ storage }).files(name, { prefix, write, primaryKey, csv })`. The source lists the files, reads them in order of modified time and key, tags every row with `_datatap_file_row`, loads only the files newer than the stored cursor on later runs, and never writes to the folder it reads.

## Sub-features

- `file-source-load` a first run reads `customers.csv` (`replace`) and five `orders-N.csv` files of 50 rows (`merge` by `id`), stores each row once, and commits a checkpoint at the end of every file.
- `file-source-grow` after `seed-source --grow 2` adds `orders-6.csv` a run loads exactly the 2 new rows, and the cursor moves to `2026-09-01T00:00:00.000Z|orders-6.csv|000000000002`.
- `file-source-repeat` a run with no new file loads 0 orders and leaves rows, load ids and cursor as they were.
- `file-source-source-untouched` the source folder holds the rows `seed-source` wrote, and nothing else.

## How to get to it (user POV)

- The app drops exports into a folder or a bucket and runs `datatap({ destination }).run([source.files("orders", { prefix: "orders-", write: "merge", primaryKey: "id" })])` on a schedule.

## Driving it with verify/pipeline.ts

Preconditions:

- Any destination. No fixture API runs: the source is a folder that `seed-source --source-files DIR` creates (a directory that does not exist yet) and the harness only reads.

- **Whole journey.** `verify/scripts/journeys.sh --journey file-source --sqlite <file>`, or `--duckdb <file>`, `--postgres <url>`, `--mysql <url>`, `--clickhouse <url>`, `--redis <url>`, `--filesystem <dir>`, `--s3 <endpoint>`.
- **`load`.** `seed-source`, then `run`. Checks: `outcomes` `customers:loaded:5`, `orders:loaded:250`, `orders-checkpoints` 5, one load id each, no `progress`, `orders-state-cursor` `2026-01-01T05:00:00.000Z|orders-5.csv|000000000050` with boundary `["[250]"]` (one key, which is why the cursor column is unique per row), `source-rows` 250 orders and 5 customers.
- **`grow`.** `seed-source --grow 2`, then `run`. Checks: `orders:loaded:2`, 252 rows, `orders-rows-per-load` 250 and 2, the cursor above with boundary `["[252]"]`.
- **`repeat`.** `run` again. Checks: `orders:loaded:0`, the same rows, load ids and cursor.
- **By hand.** `node verify/pipeline.ts seed-source --source-files /tmp/x/files`, `node verify/pipeline.ts run --source-files /tmp/x/files --sqlite /tmp/x/dst.db`, `seed-source --source-files /tmp/x/files --grow 2`, `run` again, then `dump --sqlite /tmp/x/dst.db`.

## Gotchas

- The orders files get modified times in January 2026 (`utimes`) and the grown file gets 1 September 2026, so the order of the files does not depend on how fast the harness writes them. A real folder gets the time of the write.
- `--touch` is refused for `--source-files`: an overwritten file is loaded again in full, so `append` would duplicate its rows and the journey would have nothing to assert beyond the documented limit. The unit tests in `packages/filesystem` cover it.
- The journey reads from a local directory only. S3 as a source runs in the unit tests on Floci.
- There is no kill test: a run stopped inside a file resumes from a stored position (`{ "version": 1, "lastModified", "key", "row" }`), and the files hold 50 rows while positions are written every 1,000 rows, so the journey never stops mid-file. `packages/filesystem/src/source.property.test.ts` cuts a run at every position.
