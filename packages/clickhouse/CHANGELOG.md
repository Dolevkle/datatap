# @datatap/clickhouse

## 0.1.1

### Patch Changes

- [#74](https://github.com/schlepjs/datatap/pull/74) [`eb91290`](https://github.com/schlepjs/datatap/commit/eb91290a1eff4843055e4eedeeb6b47e05a03de5) Thanks [@Dolevkle](https://github.com/Dolevkle)! - Point the `repository` field at `schlepjs/datatap`, where the code now lives.
- Updated dependencies [[`eb91290`](https://github.com/schlepjs/datatap/commit/eb91290a1eff4843055e4eedeeb6b47e05a03de5)]:
  - @datatap/core@0.1.1

## 0.1.0

### Minor Changes

- [#56](https://github.com/schlepjs/datatap/pull/56) [`ee62552`](https://github.com/schlepjs/datatap/commit/ee6255266d27dc3443eeddb720595f2fd60ad42d) Thanks [@Dolevkle](https://github.com/Dolevkle)! - Add `@datatap/clickhouse` and the `datatap/clickhouse` subpath, a ClickHouse destination on `@clickhouse/client`, which you install only if you load into ClickHouse. `clickhouse({ url })` connects and `clickhouse({ client })` uses a client you own and never closes. ClickHouse has no transactions, so a run writes to a staging table and its commit records the new state with an atomic `CREATE TABLE` and then moves the staged rows into the table with one partition move. A run that dies leaves no visible row, a run that dies after recording its commit is finished by the next run of that table, and two runs of one table never duplicate or lose rows: the second to commit fails with a `transient` error. `merge` tables are `ReplacingMergeTree`, so read them with `FINAL`. Timestamps are stored as UTC text (`YYYY-MM-DDTHH:MM:SS.ffffffZ`) so that years 1 to 9999 round trip, and doubles round trip exactly. Refused connections, timeouts, missing tables and Keeper or overload errors are classified as `transient`, wrong credentials and a read-only user as `auth`, and values ClickHouse cannot parse as `data`.

### Patch Changes

- Updated dependencies [[`6652399`](https://github.com/schlepjs/datatap/commit/6652399d6f4c485ad75a25f2ac18434ecf8febaa), [`e9d3e17`](https://github.com/schlepjs/datatap/commit/e9d3e172f096cd7e98c6ff54b79d74afae97c5bb), [`a0638e4`](https://github.com/schlepjs/datatap/commit/a0638e4103a94034c74e6246157b4f6b62fe9950), [`42a5086`](https://github.com/schlepjs/datatap/commit/42a5086ccb604aa393ed8caa117091ccafac1c85), [`382bcb6`](https://github.com/schlepjs/datatap/commit/382bcb6e99e14c8b31b49830523f0c88b1fbdf7a), [`d6a4109`](https://github.com/schlepjs/datatap/commit/d6a410943d8c58487013737e4fdcbe85f16553be), [`81f583c`](https://github.com/schlepjs/datatap/commit/81f583c6356f75ebf224db8f95fa3c5cd3a43783), [`6502da9`](https://github.com/schlepjs/datatap/commit/6502da9fffb77cf31c6f0b68736ddb58d59b9153), [`85917d6`](https://github.com/schlepjs/datatap/commit/85917d69deb6837af414ec32b1f78ab0c37cd217), [`10532d7`](https://github.com/schlepjs/datatap/commit/10532d7d1b1161db916b05306199a06dbb6c73b9), [`4fcc932`](https://github.com/schlepjs/datatap/commit/4fcc932fdb687dfd8ebca8ff06a9c6fcf0a360b8), [`4b89dd2`](https://github.com/schlepjs/datatap/commit/4b89dd23bd6de255d1a89eacd92a352f42e7e0c8), [`7c3d481`](https://github.com/schlepjs/datatap/commit/7c3d4816b8330d94a4a56ca7a3eb6d57c83c4a2b), [`382bcb6`](https://github.com/schlepjs/datatap/commit/382bcb6e99e14c8b31b49830523f0c88b1fbdf7a)]:
  - @datatap/core@0.1.0
