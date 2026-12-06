---
"@datatap/filesystem": minor
"datatap": minor
---

The filesystem destination supports `write: "merge"`. A run copies each older file that holds a key it loaded again, without those rows, lists the copy in the table's state object and deletes the original after the commit. Parquet files carry bloom filters and min/max statistics on the primary-key columns, so a merge reads only the row groups that can hold one of the run's keys (`bloomFilter: false` turns the bloom filters off). After each commit the run deletes data files in the table's folder that the state object does not list and that are older than an hour (`orphanCleanup: { minAgeMs }`, or `orphanCleanup: false`). `committedFiles(storage, table)` returns the committed files of a table with their path or `s3://` URL. When a state write fails ambiguously, the run reads the state object again and reports success if the state object lists its files. JSON Lines files write timestamps in UTC with six fraction digits. `Storage` gains `list`, `readRange` and `locate`, and the state object gains a `size` for each file, so state written by an earlier version is not read.
