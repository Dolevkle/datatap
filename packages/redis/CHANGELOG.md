# @datatap/redis

## 0.1.1

### Patch Changes

- [#74](https://github.com/schlepjs/datatap/pull/74) [`eb91290`](https://github.com/schlepjs/datatap/commit/eb91290a1eff4843055e4eedeeb6b47e05a03de5) Thanks [@Dolevkle](https://github.com/Dolevkle)! - Point the `repository` field at `schlepjs/datatap`, where the code now lives.
- Updated dependencies [[`eb91290`](https://github.com/schlepjs/datatap/commit/eb91290a1eff4843055e4eedeeb6b47e05a03de5)]:
  - @datatap/core@0.1.1

## 0.1.0

### Minor Changes

- [#67](https://github.com/schlepjs/datatap/pull/67) [`19c4236`](https://github.com/schlepjs/datatap/commit/19c423641c2cf508a7c2972f7489866c90970e77) Thanks [@ItayBen-Ami](https://github.com/ItayBen-Ami)! - Add `@datatap/redis` and the `datatap/redis` subpath, a Redis destination that caches each row as JSON under its own key, for the pattern "save to your database, then cache in Redis". It imports no Redis SDK: `redis({ client })` takes any client with `sendCommand(args)`, such as node-redis. `entry({ key, ttlMs })` holds the key function and the TTL of one table, and the app reads with the same entry through `cache.keyOf(entry, fields)` and `cache.get(entry, fields)`. `keyPrefix` keeps one application apart from another on the same Redis. A run stages its rows in a hidden hash and one Lua script makes them visible together with the new state, so a run that fails or is killed leaves no visible row. Two runs of one table do not wait for each other: the second to commit fails with a `transient` error. `replace` removes the keys the run did not write. 64-bit integers past 2^53 are stored as decimal text and timestamps as UTC text (`YYYY-MM-DDTHH:MM:SS.ffffffZ`). Refused or dropped connections and a busy or loading server are classified as `transient`, rejected credentials and missing permissions as `auth`, and a row without a usable key as `data`.

### Patch Changes

- Updated dependencies [[`6652399`](https://github.com/schlepjs/datatap/commit/6652399d6f4c485ad75a25f2ac18434ecf8febaa), [`e9d3e17`](https://github.com/schlepjs/datatap/commit/e9d3e172f096cd7e98c6ff54b79d74afae97c5bb), [`a0638e4`](https://github.com/schlepjs/datatap/commit/a0638e4103a94034c74e6246157b4f6b62fe9950), [`42a5086`](https://github.com/schlepjs/datatap/commit/42a5086ccb604aa393ed8caa117091ccafac1c85), [`382bcb6`](https://github.com/schlepjs/datatap/commit/382bcb6e99e14c8b31b49830523f0c88b1fbdf7a), [`d6a4109`](https://github.com/schlepjs/datatap/commit/d6a410943d8c58487013737e4fdcbe85f16553be), [`81f583c`](https://github.com/schlepjs/datatap/commit/81f583c6356f75ebf224db8f95fa3c5cd3a43783), [`6502da9`](https://github.com/schlepjs/datatap/commit/6502da9fffb77cf31c6f0b68736ddb58d59b9153), [`85917d6`](https://github.com/schlepjs/datatap/commit/85917d69deb6837af414ec32b1f78ab0c37cd217), [`10532d7`](https://github.com/schlepjs/datatap/commit/10532d7d1b1161db916b05306199a06dbb6c73b9), [`4fcc932`](https://github.com/schlepjs/datatap/commit/4fcc932fdb687dfd8ebca8ff06a9c6fcf0a360b8), [`4b89dd2`](https://github.com/schlepjs/datatap/commit/4b89dd23bd6de255d1a89eacd92a352f42e7e0c8), [`7c3d481`](https://github.com/schlepjs/datatap/commit/7c3d4816b8330d94a4a56ca7a3eb6d57c83c4a2b), [`382bcb6`](https://github.com/schlepjs/datatap/commit/382bcb6e99e14c8b31b49830523f0c88b1fbdf7a)]:
  - @datatap/core@0.1.0
