---
"@datatap/filesystem": minor
"@datatap/core": patch
"datatap": minor
---

`@datatap/filesystem` gains `filesystemSource`, a source for files. `filesystemSource({ storage }).files(name, { prefix })` reads CSV, JSON Lines and Parquet files from a local directory or S3, tags each row with `_datatap_file_row`, loads only newer files on later runs and resumes inside a file. A new `FileReadError` names the file and the record that failed.

Breaking for custom `Storage` implementations: `ListedObject` has a required `size` (bytes), which `list` must now return. `localDirectory()` and `s3()` already do.
