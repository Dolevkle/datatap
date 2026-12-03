import { datatap, resource, RunError } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Predicate, Schema } from "effect";
import { Pool } from "pg";
import { inject } from "vite-plus/test";

import { statuses } from "./locks.test-utils.ts";
import { postgres } from "./postgres.ts";

const databaseUrl = inject("databaseUrl");

const intBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const freshName = (prefix: string) => `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;

const withPool = async <A>(
  options: ConstructorParameters<typeof Pool>[0],
  work: (pool: Pool) => Promise<A>,
) => {
  const pool = new Pool(options);

  try {
    return await work(pool);
  } finally {
    await pool.end();
  }
};

const Table = Schema.Literals(["a", "b", "c"]);

const Starts = Schema.Array(
  Schema.Array(Table).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
).check(Schema.isMinLength(2), Schema.isMaxLength(8));

describe("runs that start together on a fresh Postgres schema", () => {
  it.effect.prop(
    "all connect and load every table they list, however many start",
    [Starts],
    ([starts]) =>
      Effect.promise(async () => {
        const schema = freshName("setup");
        const outcomes = await Promise.all(
          starts.map((tables) =>
            statuses(
              datatap({ destination: postgres({ connectionString: databaseUrl, schema }) }).run(
                tables.map((table) => resource(table, { load: () => [{ id: 1 }] })),
              ),
            ),
          ),
        );
        const counts = await withPool({ connectionString: databaseUrl }, async (pool) => {
          const totals = await Promise.all(
            [...new Set(starts.flat())].map(async (table) => {
              const { rows } = await pool.query<{ readonly n: string }>(
                `SELECT count(*) AS n FROM "${schema}"."${table}"`,
              );

              return [table, Number(rows[0]?.n)] as const;
            }),
          );

          return Object.fromEntries(totals);
        });
        const listed = starts.flat();

        expect({ outcomes, counts }).toStrictEqual({
          outcomes: starts.map((tables) => tables.map((table) => [table, "loaded"])),
          counts: Object.fromEntries(
            [...new Set(listed)].map((table) => [
              table,
              listed.filter((entry) => entry === table).length,
            ]),
          ),
        });
      }),
    { arbitrary: { runs: 12 } },
  );
});

const Drop = Schema.Struct({
  records: intBetween(1, 4),
  dropBefore: intBetween(0, 3),
  batchSize: intBetween(1, 2),
});

describe("a Postgres connection the server ends during a run", () => {
  it.effect.prop(
    "fails the run as transient with the server's error, whichever record it ends before, and the next run loads",
    [Drop],
    ([drop]) =>
      Effect.promise(async () => {
        const name = freshName("dropped");
        const schema = freshName("dropped");
        const dropAt = Math.min(drop.dropBefore, drop.records - 1);

        await withPool({ connectionString: databaseUrl }, async (admin) =>
          withPool({ connectionString: databaseUrl, application_name: name }, async (own) => {
            const dropped = Promise.withResolvers<void>();

            own.on("acquire", (client) => {
              client.once("end", () => {
                dropped.resolve();
              });
            });

            const readings = resource("readings", {
              async *load() {
                for (let id = 0; id < drop.records; id += 1) {
                  if (id === dropAt) {
                    await admin.query(
                      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1 AND state = 'idle in transaction'",
                      [name],
                    );
                    await dropped.promise;
                  }

                  yield { id };
                }
              },
            });
            const tap = datatap({
              destination: postgres({ pool: own, schema }),
              batchSize: drop.batchSize,
            });
            const failure = await tap.run(readings).then(
              () => "loaded",
              (error: unknown) =>
                error instanceof RunError
                  ? {
                      kind: error.kind,
                      retryable: error.retryable,
                      code: Predicate.hasProperty(error.cause.cause, "code")
                        ? error.cause.cause.code
                        : undefined,
                    }
                  : String(error),
            );
            const clientsLeft = own.totalCount;
            const next = await statuses(tap.run(resource("after", { load: () => [{ id: 1 }] })));

            expect({ failure, clientsLeft, next }).toStrictEqual({
              failure: { kind: "transient", retryable: true, code: "57P01" },
              clientsLeft: 0,
              next: [["after", "loaded"]],
            });
          }),
        );
      }),
    { arbitrary: { runs: 10 } },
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
  nanos: Schema.Literals([0, 499, 500, 999]),
  digits: Schema.Union([intBetween(0, 9), Schema.Literal(9)]),
  offsetMinutes: Schema.Union([intBetween(-1439, 1439), Schema.Literals([959, -959, 960, -960])]),
  separator: Schema.Literals(["T", " "]),
});

type EdgeMoment = typeof EdgeMoment.Type;

const twoDigits = (value: number) => String(value).padStart(2, "0");

const spell = ({ localSeconds, micros, nanos, digits, offsetMinutes, separator }: EdgeMoment) => {
  const local = new Date(localSeconds * 1000).toISOString().slice(0, 19).replace("T", separator);
  const fraction = `${String(micros).padStart(6, "0")}${String(nanos).padStart(3, "0")}`.slice(
    0,
    digits,
  );
  const minutes = Math.abs(offsetMinutes);
  const zone =
    offsetMinutes === 0
      ? "Z"
      : `${offsetMinutes < 0 ? "-" : "+"}${twoDigits(Math.floor(minutes / 60))}:${twoDigits(minutes % 60)}`;

  return `${local}${fraction === "" ? "" : `.${fraction}`}${zone}`;
};

const instantSeconds = ({ localSeconds, offsetMinutes }: EdgeMoment) =>
  localSeconds - offsetMinutes * 60;

const readsAsTimestamp = (moment: EdgeMoment) =>
  moment.localSeconds >= FIRST_SECOND_OF_YEAR_1 &&
  Math.abs(moment.offsetMinutes) <= LARGEST_OFFSET_MINUTES &&
  instantSeconds(moment) < FIRST_SECOND_OF_YEAR_10000;

const epochMicros = (moment: EdgeMoment) => {
  const kept =
    moment.digits >= 6
      ? moment.micros
      : moment.micros - (moment.micros % 10 ** (6 - moment.digits));

  return String(BigInt(instantSeconds(moment)) * 1_000_000n + BigInt(kept));
};

const storedAt = async (schema: string, table: string) =>
  withPool({ connectionString: databaseUrl }, async (pool) => {
    const { rows: columns } = await pool.query<{ readonly data_type: string }>(
      "SELECT data_type FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = 'at'",
      [schema, table],
    );
    const type = columns[0]?.data_type;
    const { rows } = await pool.query<{ readonly value: string | null }>(
      type === "text"
        ? `SELECT at AS value FROM "${schema}"."${table}" ORDER BY id`
        : `SELECT (extract(epoch FROM at) * 1000000)::bigint::text AS value FROM "${schema}"."${table}" ORDER BY id`,
    );

    return { type, values: rows.map(({ value }) => value) };
  });

describe("Postgres timestamp-shaped text near the ends of the calendar", () => {
  const schema = freshName("edges");

  it.effect.prop(
    "loads, and is stored as the instant datatap reads to the microsecond when it reads a timestamp, or unchanged as text, beside a record without it",
    [EdgeMoment],
    ([moment]) =>
      Effect.promise(async () => {
        const table = freshName("moment");

        await datatap({ destination: postgres({ connectionString: databaseUrl, schema }) }).run(
          resource(table, { load: () => [{ id: 1, at: spell(moment) }, { id: 2 }] }),
        );

        expect(await storedAt(schema, table)).toStrictEqual(
          readsAsTimestamp(moment)
            ? { type: "timestamp with time zone", values: [epochMicros(moment), null] }
            : { type: "text", values: [spell(moment), null] },
        );
      }),
    { arbitrary: { runs: 60 } },
  );
});
