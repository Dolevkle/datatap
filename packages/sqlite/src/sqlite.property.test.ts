import { datatap, resource } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { sqlite } from "./sqlite.ts";

const intBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const MAX_INT64 = 2n ** 63n - 1n;

const MIN_INT64 = -(2n ** 63n);

const Int64 = Schema.Struct({
  power: intBetween(0, 63),
  offset: intBetween(-2, 2),
  negative: Schema.Boolean,
});

const toInt64 = ({ power, offset, negative }: typeof Int64.Type) => {
  const magnitude = 2n ** BigInt(power) + BigInt(offset);
  const value = negative ? -magnitude : magnitude;

  if (value > MAX_INT64) {
    return MAX_INT64;
  }

  return value < MIN_INT64 ? MIN_INT64 : value;
};

const readBigInts = (database: DatabaseSync, sql: string) => {
  const statement = database.prepare(sql);

  statement.setReadBigInts(true);

  return statement.all().map((row) => ({ ...row }));
};

describe("sqlite merge tables keyed by 64-bit integers", () => {
  it.effect.prop(
    "store every key exactly once with its last version, then write state and rerun, whatever the rowids",
    [Schema.Array(Int64).check(Schema.isMinLength(1), Schema.isMaxLength(5))],
    ([keys]) =>
      Effect.promise(async () => {
        const database = new DatabaseSync(":memory:");
        const ids = keys.map(toInt64);
        const tap = datatap({ destination: sqlite({ database }) });
        const accounts = resource("accounts", {
          write: "merge",
          primaryKey: "id",
          load: () => ids.map((id, version) => ({ id, version })),
        });
        const marker = resource("marker", { load: () => [{ id: 1 }] });

        await tap.run([accounts, marker]);
        await tap.run(accounts);

        const stored = readBigInts(database, "SELECT id, version FROM accounts ORDER BY id");
        const states = readBigInts(
          database,
          "SELECT table_name FROM _datatap_state ORDER BY table_name",
        );

        database.close();

        const lastVersion = new Map(ids.map((id, version) => [id, BigInt(version)]));

        expect({ stored, states }).toStrictEqual({
          stored: [...lastVersion]
            .toSorted(([left], [right]) => (left < right ? -1 : 1))
            .map(([id, version]) => ({ id, version })),
          states: [{ table_name: "accounts" }, { table_name: "marker" }],
        });
      }),
    { arbitrary: { runs: 200, size: 30 } },
  );
});

const Moment = Schema.Struct({
  seconds: intBetween(-2_000_000_000, 4_000_000_000),
  micros: intBetween(0, 999_999),
  offsetMinutes: Schema.Literals([0, 60, -300, 330, 345, -720, 840]),
  digits: intBetween(0, 9),
  separator: Schema.Literals(["T", " "]),
});

interface Spelling {
  readonly seconds: number;
  readonly micros: number;
  readonly offsetMinutes: number;
  readonly digits: number;
  readonly separator: "T" | " ";
}

const twoDigits = (value: number) => String(value).padStart(2, "0");

const truncatedMicros = ({ micros, digits }: Spelling) =>
  digits >= 6 ? micros : micros - (micros % 10 ** (6 - digits));

const spell = (moment: Spelling) => {
  const local = new Date((moment.seconds + moment.offsetMinutes * 60) * 1000)
    .toISOString()
    .slice(0, 19)
    .replace("T", moment.separator);
  const fraction = String(moment.micros).padStart(6, "0").padEnd(9, "0").slice(0, moment.digits);
  const minutes = Math.abs(moment.offsetMinutes);
  const zone =
    moment.offsetMinutes === 0
      ? "Z"
      : `${moment.offsetMinutes < 0 ? "-" : "+"}${twoDigits(Math.floor(minutes / 60))}:${twoDigits(minutes % 60)}`;

  return `${local}${fraction === "" ? "" : `.${fraction}`}${zone}`;
};

const canonical = (moment: Spelling) =>
  `${new Date(moment.seconds * 1000).toISOString().slice(0, 19)}.${String(truncatedMicros(moment)).padStart(6, "0")}Z`;

describe("sqlite timestamps", () => {
  it.effect.prop(
    "are stored as canonical UTC text, so sorting the text sorts the instants",
    [Schema.Array(Moment).check(Schema.isMinLength(1), Schema.isMaxLength(6))],
    ([moments]) =>
      Effect.promise(async () => {
        const database = new DatabaseSync(":memory:");

        await datatap({ destination: sqlite({ database }) }).run(
          resource("events", { load: () => moments.map((moment) => ({ at: spell(moment) })) }),
        );

        const stored = database
          .prepare("SELECT at FROM events ORDER BY at")
          .all()
          .map((row) => row["at"]);

        database.close();

        expect(stored).toStrictEqual(
          moments
            .toSorted(
              (left, right) =>
                left.seconds - right.seconds || truncatedMicros(left) - truncatedMicros(right),
            )
            .map(canonical),
        );
      }),
    { arbitrary: { runs: 200, size: 30 } },
  );
});

const FIRST_SECOND_OF_YEAR_0 = -62_167_219_200;

const FIRST_SECOND_OF_YEAR_1 = -62_135_596_800;

const FIRST_SECOND_OF_YEAR_10000 = 253_402_300_800;

const DAY_SECONDS = 86_400;

const LARGEST_OFFSET_MINUTES = 15 * 60 + 59;

const EdgeMoment = Schema.Struct({
  localSeconds: Schema.Union([
    intBetween(FIRST_SECOND_OF_YEAR_0, FIRST_SECOND_OF_YEAR_10000 - 1),
    intBetween(FIRST_SECOND_OF_YEAR_0, FIRST_SECOND_OF_YEAR_0 + DAY_SECONDS),
    intBetween(FIRST_SECOND_OF_YEAR_1 - DAY_SECONDS, FIRST_SECOND_OF_YEAR_1 + DAY_SECONDS),
    intBetween(FIRST_SECOND_OF_YEAR_10000 - DAY_SECONDS, FIRST_SECOND_OF_YEAR_10000 - 1),
  ]),
  micros: intBetween(0, 999_999),
  digits: intBetween(0, 9),
  offsetMinutes: Schema.Union([intBetween(-1439, 1439), Schema.Literals([959, -959, 960, -960])]),
  separator: Schema.Literals(["T", " "]),
});

const fromLocal = ({ localSeconds, ...spelling }: typeof EdgeMoment.Type): Spelling => ({
  ...spelling,
  seconds: localSeconds - spelling.offsetMinutes * 60,
});

const readsAsTimestamp = (moment: Spelling) =>
  moment.seconds + moment.offsetMinutes * 60 >= FIRST_SECOND_OF_YEAR_1 &&
  Math.abs(moment.offsetMinutes) <= LARGEST_OFFSET_MINUTES &&
  moment.seconds < FIRST_SECOND_OF_YEAR_10000;

describe("sqlite timestamp-shaped text near the ends of the calendar", () => {
  it.effect.prop(
    "is stored as canonical UTC text when datatap reads it as a timestamp, and unchanged otherwise",
    [EdgeMoment],
    ([edge]) =>
      Effect.promise(async () => {
        const moment = fromLocal(edge);
        const database = new DatabaseSync(":memory:");

        await datatap({ destination: sqlite({ database }) }).run(
          resource("events", { load: () => [{ at: spell(moment) }] }),
        );

        const stored = database
          .prepare("SELECT at FROM events")
          .all()
          .map((row) => row["at"]);

        database.close();

        expect(stored).toStrictEqual([
          readsAsTimestamp(moment) ? canonical(moment) : spell(moment),
        ]);
      }),
    { arbitrary: { runs: 300 } },
  );
});

const Holder = Schema.Literals(["nothing", "a read transaction", "a write transaction"]);

const Existing = Schema.Literals(["no file", "an empty file", "datatap state", "other tables"]);

const tablesOf = (path: string) => {
  const database = new DatabaseSync(path);
  const names = database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => row["name"]);

  database.close();

  return names;
};

const prepare = (path: string, existing: typeof Existing.Type) => {
  if (existing === "no file") {
    return;
  }

  const database = new DatabaseSync(path);

  if (existing === "datatap state") {
    database.exec(
      "CREATE TABLE _datatap_state (table_name TEXT PRIMARY KEY, state TEXT NOT NULL, updated_at TEXT NOT NULL)",
    );
    database.exec(`INSERT INTO _datatap_state VALUES ('rows', '{"version":2}', 'now')`);
  } else if (existing === "other tables") {
    database.exec("CREATE TABLE other (id INTEGER)");
  }

  database.close();
};

const hold = (path: string, holder: typeof Holder.Type) => {
  const database = new DatabaseSync(path);

  if (holder === "a read transaction") {
    database.exec("BEGIN");
    database.prepare("SELECT count(*) FROM sqlite_master").get();
  } else if (holder === "a write transaction") {
    database.exec("BEGIN IMMEDIATE");
    database.exec("CREATE TABLE held (id INTEGER)");
  }

  return database;
};

describe("connecting to sqlite", () => {
  it.effect.prop(
    "never waits for a lock or writes to the file, whatever another connection holds",
    [Existing, Holder],
    ([existing, holder]) =>
      Effect.promise(async () => {
        const directory = mkdtempSync(join(tmpdir(), "datatap-sqlite-connect-"));
        const path = join(directory, "data.db");

        prepare(path, existing);

        const before = existing === "no file" ? [] : tablesOf(path);
        const holding = hold(path, holder);

        try {
          const connection = await sqlite({ path, busyTimeoutMs: 0 }).connect();
          const state = await connection.readState("rows", new AbortController().signal);

          await connection.close();

          if (holding.isTransaction) {
            holding.exec("ROLLBACK");
          }

          expect({ state, tables: tablesOf(path) }).toStrictEqual({
            state: existing === "datatap state" ? '{"version":2}' : undefined,
            tables: before,
          });
        } finally {
          holding.close();
          rmSync(directory, { recursive: true, force: true });
        }
      }),
    { arbitrary: { runs: 40 } },
  );
});
