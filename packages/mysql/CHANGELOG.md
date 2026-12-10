# @datatap/mysql

## 0.1.1

### Patch Changes

- [#74](https://github.com/schlepjs/datatap/pull/74) [`eb91290`](https://github.com/schlepjs/datatap/commit/eb91290a1eff4843055e4eedeeb6b47e05a03de5) Thanks [@Dolevkle](https://github.com/Dolevkle)! - Point the `repository` field at `schlepjs/datatap`, where the code now lives.
- Updated dependencies [[`eb91290`](https://github.com/schlepjs/datatap/commit/eb91290a1eff4843055e4eedeeb6b47e05a03de5)]:
  - @datatap/core@0.1.1
  - @datatap/sql@0.1.1

## 0.1.0

### Minor Changes

- [#68](https://github.com/schlepjs/datatap/pull/68) [`c94dd5d`](https://github.com/schlepjs/datatap/commit/c94dd5d6ae0d4aeefce85634033ded339cf34008) Thanks [@Dolevkle](https://github.com/Dolevkle)! - Add `@datatap/mysql` and the `datatap/mysql` subpath: a MySQL destination (`mysql({ uri })` or `mysql({ pool })`, with an optional `database`) and a source (`mysqlSource`) on `mysql2`, an optional peer dependency you install only when you use MySQL. It needs MySQL 8.0.19 or later and is tested on 8.4. MySQL commits implicitly on `CREATE TABLE` and `ALTER TABLE`, so a run writes its rows to a temporary table on its own connection, and the commit adds the missing columns, then moves the rows and the state in one transaction. A run that fails, is cancelled or is killed before its commit leaves the table, its columns and its state as they were. Runs of one table wait for each other on a `GET_LOCK` that a cancelled wait releases at once, and runs of different tables do not wait. Types are `BIGINT`, `DOUBLE`, `BOOLEAN`, `DATETIME(6)` in UTC, `JSON` and `LONGTEXT`, and a `text` primary key is a binary-collated `VARCHAR(255)`. Refused or dropped connections are classified as `transient`, rejected credentials and missing privileges as `auth`, and values the database rejects as `data`. A merge into an existing table needs a `PRIMARY KEY` or `UNIQUE` index on exactly the merge key, and fails with a hint otherwise. A server with `sql_require_primary_key` loads into tables that have a primary key, and a table datatap would create without one fails with a hint. `mysql({ pool })` gives each connection back with the session settings it found, without resetting it. `mysqlSource` returns binary columns as `\x<hex>` text and pages through binary keys and cursors by their bytes, reads a `FLOAT` as the exact value it stores, and returns a `TIMESTAMP` with a `+00:00` offset.

  `@datatap/sql` gains the dialect hooks the new package needs (`onConflict`, `stateText`, `keyTypes`, `nullsFirst`), `temporary` and `extra` options on `createTable`, an exported `conflictClause`, and an optional `reading` on `SqlReader` that lets a reader choose the select list and wrap the placeholder of each key column. The SQLite, Postgres and DuckDB dialects supply the hooks with the SQL they already sent, so their statements do not change.

### Patch Changes

- Updated dependencies [[`6652399`](https://github.com/schlepjs/datatap/commit/6652399d6f4c485ad75a25f2ac18434ecf8febaa), [`e9d3e17`](https://github.com/schlepjs/datatap/commit/e9d3e172f096cd7e98c6ff54b79d74afae97c5bb), [`a0638e4`](https://github.com/schlepjs/datatap/commit/a0638e4103a94034c74e6246157b4f6b62fe9950), [`42a5086`](https://github.com/schlepjs/datatap/commit/42a5086ccb604aa393ed8caa117091ccafac1c85), [`382bcb6`](https://github.com/schlepjs/datatap/commit/382bcb6e99e14c8b31b49830523f0c88b1fbdf7a), [`d6a4109`](https://github.com/schlepjs/datatap/commit/d6a410943d8c58487013737e4fdcbe85f16553be), [`81f583c`](https://github.com/schlepjs/datatap/commit/81f583c6356f75ebf224db8f95fa3c5cd3a43783), [`6502da9`](https://github.com/schlepjs/datatap/commit/6502da9fffb77cf31c6f0b68736ddb58d59b9153), [`c94dd5d`](https://github.com/schlepjs/datatap/commit/c94dd5d6ae0d4aeefce85634033ded339cf34008), [`85917d6`](https://github.com/schlepjs/datatap/commit/85917d69deb6837af414ec32b1f78ab0c37cd217), [`10532d7`](https://github.com/schlepjs/datatap/commit/10532d7d1b1161db916b05306199a06dbb6c73b9), [`4fcc932`](https://github.com/schlepjs/datatap/commit/4fcc932fdb687dfd8ebca8ff06a9c6fcf0a360b8), [`4b89dd2`](https://github.com/schlepjs/datatap/commit/4b89dd23bd6de255d1a89eacd92a352f42e7e0c8), [`c3ba106`](https://github.com/schlepjs/datatap/commit/c3ba106b42c303b0fa3aa2bf03bda76fb007c66c), [`7c3d481`](https://github.com/schlepjs/datatap/commit/7c3d4816b8330d94a4a56ca7a3eb6d57c83c4a2b), [`19c4236`](https://github.com/schlepjs/datatap/commit/19c423641c2cf508a7c2972f7489866c90970e77), [`c710fc1`](https://github.com/schlepjs/datatap/commit/c710fc142ecc1a839c41ffe800a1b95deb13f548), [`382bcb6`](https://github.com/schlepjs/datatap/commit/382bcb6e99e14c8b31b49830523f0c88b1fbdf7a)]:
  - @datatap/core@0.1.0
  - @datatap/sql@0.1.0
