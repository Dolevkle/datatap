# @datatap/filesystem

## 0.1.1

### Patch Changes

- [#74](https://github.com/schlepjs/datatap/pull/74) [`eb91290`](https://github.com/schlepjs/datatap/commit/eb91290a1eff4843055e4eedeeb6b47e05a03de5) Thanks [@Dolevkle](https://github.com/Dolevkle)! - Point the `repository` field at `schlepjs/datatap`, where the code now lives.
- Updated dependencies [[`eb91290`](https://github.com/schlepjs/datatap/commit/eb91290a1eff4843055e4eedeeb6b47e05a03de5)]:
  - @datatap/core@0.1.1

## 0.1.0

### Minor Changes

- [#18](https://github.com/schlepjs/datatap/pull/18) [`35d1595`](https://github.com/schlepjs/datatap/commit/35d15957112d61e953667c90a16b2fc9bc85707c) Thanks [@ItayBen-Ami](https://github.com/ItayBen-Ami)! - Add `@datatap/filesystem`, a destination that writes JSON Lines or Parquet files, exposed as `datatap/filesystem` and `datatap/filesystem/s3`. `filesystem({ storage, format })` takes a `Storage` backend: `localDirectory(path)` for a local folder, or `s3({ bucket, prefix, client })` for Amazon S3 and S3-compatible services such as Cloudflare R2 and MinIO. Each run uploads its data files first and then updates the table's state object with a conditional write, so two overlapping runs that load the same table cannot both commit and the later one fails as `transient`. Each table's state object lists its committed files. `write: "merge"` is refused with a `data` error. `@aws-sdk/client-s3` is an optional peer dependency, needed only for `s3()`.

- [#22](https://github.com/schlepjs/datatap/pull/22) [`757f3cf`](https://github.com/schlepjs/datatap/commit/757f3cf533c96e5d5e08bebbc5b72cce79562219) Thanks [@ItayBen-Ami](https://github.com/ItayBen-Ami)! - The filesystem destination supports `write: "merge"`. A run copies each older file that holds a key it loaded again, without those rows, lists the copy in the table's state object and deletes the original after the commit. Parquet files carry bloom filters and min/max statistics on the primary-key columns, so a merge reads only the row groups that can hold one of the run's keys (`bloomFilter: false` turns the bloom filters off). After each commit the run deletes data files in the table's folder that the state object does not list and that are older than an hour (`orphanCleanup: { minAgeMs }`, or `orphanCleanup: false`). `committedFiles(storage, table)` returns the committed files of a table with their path or `s3://` URL. When a state write fails ambiguously, the run reads the state object again and reports success if the state object lists its files. JSON Lines files write timestamps in UTC with six fraction digits. `Storage` gains `list`, `readRange` and `locate`, and the state object gains a `size` for each file, so state written by an earlier version is not read.

### Patch Changes

- [#57](https://github.com/schlepjs/datatap/pull/57) [`7c3d481`](https://github.com/schlepjs/datatap/commit/7c3d4816b8330d94a4a56ca7a3eb6d57c83c4a2b) Thanks [@Dolevkle](https://github.com/Dolevkle)! - Export the `run` helper from `@datatap/core/internal` and use it in `committedFiles`, so first-party packages have one way to run an Effect as a Promise. No behavior change.
- Updated dependencies [[`6652399`](https://github.com/schlepjs/datatap/commit/6652399d6f4c485ad75a25f2ac18434ecf8febaa), [`e9d3e17`](https://github.com/schlepjs/datatap/commit/e9d3e172f096cd7e98c6ff54b79d74afae97c5bb), [`a0638e4`](https://github.com/schlepjs/datatap/commit/a0638e4103a94034c74e6246157b4f6b62fe9950), [`42a5086`](https://github.com/schlepjs/datatap/commit/42a5086ccb604aa393ed8caa117091ccafac1c85), [`382bcb6`](https://github.com/schlepjs/datatap/commit/382bcb6e99e14c8b31b49830523f0c88b1fbdf7a), [`d6a4109`](https://github.com/schlepjs/datatap/commit/d6a410943d8c58487013737e4fdcbe85f16553be), [`81f583c`](https://github.com/schlepjs/datatap/commit/81f583c6356f75ebf224db8f95fa3c5cd3a43783), [`6502da9`](https://github.com/schlepjs/datatap/commit/6502da9fffb77cf31c6f0b68736ddb58d59b9153), [`85917d6`](https://github.com/schlepjs/datatap/commit/85917d69deb6837af414ec32b1f78ab0c37cd217), [`10532d7`](https://github.com/schlepjs/datatap/commit/10532d7d1b1161db916b05306199a06dbb6c73b9), [`4fcc932`](https://github.com/schlepjs/datatap/commit/4fcc932fdb687dfd8ebca8ff06a9c6fcf0a360b8), [`4b89dd2`](https://github.com/schlepjs/datatap/commit/4b89dd23bd6de255d1a89eacd92a352f42e7e0c8), [`7c3d481`](https://github.com/schlepjs/datatap/commit/7c3d4816b8330d94a4a56ca7a3eb6d57c83c4a2b), [`382bcb6`](https://github.com/schlepjs/datatap/commit/382bcb6e99e14c8b31b49830523f0c88b1fbdf7a)]:
  - @datatap/core@0.1.0
