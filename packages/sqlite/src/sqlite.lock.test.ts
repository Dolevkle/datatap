import type { TableSchema } from "@datatap/core";
import type { DriverError, EffectTransaction } from "@datatap/core/internal";
import { describe, expect, it } from "@effect/vitest";
import { Clock, Effect, Exit, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { classifySqliteError } from "./failures.ts";
import { session } from "./sqlite.ts";

const STATE_TABLE =
  "CREATE TABLE IF NOT EXISTS _datatap_state (pipeline_name TEXT PRIMARY KEY, state TEXT NOT NULL, updated_at TEXT NOT NULL)";

const rows: TableSchema = {
  name: "rows",
  writeDisposition: "append",
  columns: [{ name: "id", type: "bigint", primaryKey: false }],
};

const plain = (found: ReadonlyArray<object>) => found.map((row) => ({ ...row }));

const scope = { pipeline: "p", resource: "rows" };

const file = Effect.gen(function* () {
  const directory = yield* Effect.acquireRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "datatap-sqlite-lock-"))),
    (created) => Effect.sync(() => rmSync(created, { recursive: true, force: true })),
  );
  const path = join(directory, "data.db");
  const open = Effect.acquireRelease(
    Effect.sync(() => {
      const database = new DatabaseSync(path);

      database.exec(STATE_TABLE);

      return database;
    }),
    (database) => Effect.sync(() => database.close()),
  );

  return { open };
});

const holdingWriteLock = Effect.gen(function* () {
  const { open } = yield* file;
  const holder = yield* open;
  const database = yield* open;

  holder.exec("BEGIN IMMEDIATE");

  return { open, holder, database };
});

const started = (database: DatabaseSync, busyTimeoutMs: number) =>
  session(database, busyTimeoutMs).begin;

const writeLockIsFree = (other: DatabaseSync) => {
  try {
    other.exec("BEGIN IMMEDIATE");
    other.exec("ROLLBACK");

    return true;
  } catch {
    return false;
  }
};

const FIRST_OPERATIONS = {
  lockResource: (transaction) => transaction.lockResource(scope),
  lockState: (transaction) => transaction.lockState("p"),
  readState: (transaction) => Effect.asVoid(transaction.readState("p")),
  applySchemaChanges: (transaction) =>
    transaction.applySchemaChanges([{ kind: "create-table", table: rows }]),
  truncate: (transaction) => transaction.truncate(rows),
  insert: (transaction) => transaction.insert(rows, [{ id: 1 }]),
  upsert: (transaction) => transaction.upsert(rows, [{ id: 1 }]),
  writeState: (transaction) => transaction.writeState("p", "{}"),
} satisfies Record<string, (transaction: EffectTransaction) => Effect.Effect<void, DriverError>>;

const Wait = Schema.Struct({
  timeoutMs: Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 800 })),
  freed: Schema.Literals(["before the timeout", "after the timeout"]),
  percent: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 99 })),
});

describe("a transaction that opens lazily", () => {
  it.effect("takes no lock until its first operation", () =>
    Effect.gen(function* () {
      const { open } = yield* file;
      const database = yield* open;
      const other = yield* open;
      const transaction = yield* started(database, 0);

      expect(database.isTransaction).toBe(false);
      expect(writeLockIsFree(other)).toBe(true);

      yield* transaction.commit;

      expect(database.isTransaction).toBe(false);
    }),
  );

  it.effect("lets another connection write while it is idle, and waits its turn after", () =>
    Effect.gen(function* () {
      const { open } = yield* file;
      const database = yield* open;
      const other = yield* open;
      const transaction = yield* started(database, 0);

      other.exec("BEGIN IMMEDIATE");
      other.exec("COMMIT");
      yield* transaction.lockResource(scope);

      expect(database.isTransaction).toBe(true);
      expect(writeLockIsFree(other)).toBe(false);

      yield* transaction.commit;

      expect(writeLockIsFree(other)).toBe(true);
    }),
  );

  it.effect.prop(
    "opens on whichever operation comes first and holds the write lock from then on",
    [
      Schema.Literals([
        "lockResource",
        "lockState",
        "readState",
        "applySchemaChanges",
        "truncate",
        "insert",
        "upsert",
        "writeState",
      ]),
    ],
    ([name]) =>
      Effect.gen(function* () {
        const { open } = yield* file;
        const database = yield* open;
        const other = yield* open;
        const transaction = yield* started(database, 0);

        yield* Effect.ignore(FIRST_OPERATIONS[name](transaction));

        expect(database.isTransaction).toBe(true);
        expect(writeLockIsFree(other)).toBe(false);
      }),
  );

  it.effect("rolls back what it wrote and leaves nothing open", () =>
    Effect.gen(function* () {
      const { open } = yield* file;
      const database = yield* open;
      const other = yield* open;
      const transaction = yield* started(database, 0);

      yield* transaction.applySchemaChanges([{ kind: "create-table", table: rows }]);
      yield* transaction.insert(rows, [{ id: 1 }]);
      yield* transaction.rollback;
      yield* transaction.rollback;

      expect(database.isTransaction).toBe(false);
      expect(
        other.prepare("SELECT name FROM sqlite_master WHERE name = 'rows'").all(),
      ).toStrictEqual([]);
    }),
  );

  it.effect("commits what it wrote", () =>
    Effect.gen(function* () {
      const { open } = yield* file;
      const database = yield* open;
      const other = yield* open;
      const transaction = yield* started(database, 0);

      yield* transaction.applySchemaChanges([{ kind: "create-table", table: rows }]);
      yield* transaction.insert(rows, [{ id: 1 }]);
      yield* transaction.commit;
      yield* transaction.commit;
      yield* transaction.rollback;

      expect(database.isTransaction).toBe(false);
      expect(plain(other.prepare("SELECT id FROM rows").all())).toStrictEqual([{ id: 1 }]);
    }),
  );
});

describe("waiting for the write lock", () => {
  it.effect("fails at once as transient when the timeout is zero", () =>
    Effect.gen(function* () {
      const { database } = yield* holdingWriteLock;
      const transaction = yield* started(database, 0);
      const error = yield* Effect.flip(transaction.lockResource(scope));

      expect(error.cause).toMatchObject({ errcode: 5 });
      expect(classifySqliteError(error.cause)?.kind).toBe("transient");
      expect(yield* Clock.currentTimeMillis).toBe(0);
      expect(database.isTransaction).toBe(false);
    }),
  );

  it.effect.prop(
    "gets the lock when the holder lets go before the timeout, and fails with the busy error when it lets go after",
    [Wait],
    ([{ timeoutMs, freed, percent }]) =>
      Effect.gen(function* () {
        const { holder, database, open } = yield* holdingWriteLock;
        const other = yield* open;
        const transaction = yield* started(database, timeoutMs);
        const freedAt =
          freed === "before the timeout"
            ? Math.floor((timeoutMs * percent) / 100)
            : timeoutMs + percent;
        const waiting = yield* Effect.forkChild(Effect.exit(transaction.lockResource(scope)));

        yield* TestClock.adjust(Math.min(freedAt, timeoutMs));
        holder.exec("COMMIT");
        yield* TestClock.adjust(Math.max(timeoutMs - freedAt, 0));

        const exit = yield* Fiber.join(waiting);

        expect(Exit.isSuccess(exit)).toBe(freed === "before the timeout");
        expect(database.isTransaction).toBe(freed === "before the timeout");
        expect(writeLockIsFree(other)).toBe(freed === "after the timeout");
        expect(yield* Clock.currentTimeMillis).toBe(timeoutMs);
      }),
  );

  it.effect("stops waiting when the run is interrupted and leaves no open transaction", () =>
    Effect.gen(function* () {
      const { holder, database, open } = yield* holdingWriteLock;
      const other = yield* open;
      const transaction = yield* started(database, 60_000);
      const waiting = yield* Effect.forkChild(transaction.lockResource(scope));

      yield* TestClock.adjust(1000);
      yield* Fiber.interrupt(waiting);
      yield* transaction.rollback;

      expect(database.isTransaction).toBe(false);

      holder.exec("COMMIT");

      expect(writeLockIsFree(other)).toBe(true);
      expect(writeLockIsFree(database)).toBe(true);
    }),
  );
});

describe("waiting to commit", () => {
  const readerHoldingSharedLock = Effect.gen(function* () {
    const { open } = yield* file;
    const database = yield* open;
    const reader = yield* open;
    const transaction = yield* started(database, 1000);

    yield* transaction.applySchemaChanges([{ kind: "create-table", table: rows }]);
    yield* transaction.insert(rows, [{ id: 1 }]);
    yield* transaction.commit;

    const writing = yield* started(database, 1000);

    yield* writing.insert(rows, [{ id: 2 }]);
    reader.exec("BEGIN");

    const reading = reader.prepare("SELECT id FROM rows").iterate();

    reading.next();

    return { database, reader, reading, writing, open };
  });

  it.effect("retries a commit that a reader blocks, and succeeds once the reader is done", () =>
    Effect.gen(function* () {
      const { reader, reading, writing, open } = yield* readerHoldingSharedLock;
      const checking = yield* open;
      const committing = yield* Effect.forkChild(Effect.exit(writing.commit));

      yield* TestClock.adjust(500);

      expect(committing.pollUnsafe()).toBeUndefined();

      reading.return?.();
      reader.exec("ROLLBACK");
      yield* TestClock.adjust(100);

      expect(Exit.isSuccess(yield* Fiber.join(committing))).toBe(true);
      expect(plain(checking.prepare("SELECT id FROM rows ORDER BY id").all())).toStrictEqual([
        { id: 1 },
        { id: 2 },
      ]);
    }),
  );

  it.effect(
    "keeps the transaction open when the commit times out, so it can be retried or rolled back",
    () =>
      Effect.gen(function* () {
        const { database, reader, reading, writing } = yield* readerHoldingSharedLock;
        const committing = yield* Effect.forkChild(Effect.flip(writing.commit));

        yield* TestClock.adjust(1000);

        const error = yield* Fiber.join(committing);

        expect(error.cause).toMatchObject({ errcode: 5 });
        expect(database.isTransaction).toBe(true);

        reading.return?.();
        reader.exec("ROLLBACK");
        yield* writing.commit;

        expect(database.isTransaction).toBe(false);
        expect(plain(database.prepare("SELECT id FROM rows ORDER BY id").all())).toStrictEqual([
          { id: 1 },
          { id: 2 },
        ]);
      }),
  );

  it.effect("rolls back after a commit that timed out", () =>
    Effect.gen(function* () {
      const { database, writing } = yield* readerHoldingSharedLock;
      const committing = yield* Effect.forkChild(Effect.flip(writing.commit));

      yield* TestClock.adjust(1000);
      yield* Fiber.join(committing);
      yield* writing.rollback;

      expect(database.isTransaction).toBe(false);
      expect(plain(database.prepare("SELECT id FROM rows").all())).toStrictEqual([{ id: 1 }]);
    }),
  );
});
