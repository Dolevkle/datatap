---
"@datatap/filesystem": minor
"datatap": minor
---

Add `@datatap/filesystem`, a destination that writes JSON Lines or Parquet files, exposed as `datatap/filesystem` and `datatap/filesystem/s3`. `filesystem({ storage, format })` takes a `Storage` backend: `localDirectory(path)` for a local folder, or `s3({ bucket, prefix, client })` for Amazon S3 and S3-compatible services such as Cloudflare R2 and MinIO. Each run uploads its data files first and then updates the table's state object with a conditional write, so two overlapping runs that load the same table cannot both commit and the later one fails as `transient`. Each table's state object lists its committed files. `write: "merge"` is refused with a `data` error. `@aws-sdk/client-s3` is an optional peer dependency, needed only for `s3()`.
