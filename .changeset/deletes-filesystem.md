---
"@datatap/filesystem": minor
---

The filesystem destination implements `delete`, so a `write: "merge"` resource with `deleted` loads into JSON Lines and Parquet files on a local directory or S3. A deleted key joins the merge key map as a tombstone: the commit's copy-on-write rewrite drops its row from the committed file that holds it and from the run's own files, and a file with no row left leaves the manifest. A run that only deletes still rewrites, writes the state object and cleans up.
