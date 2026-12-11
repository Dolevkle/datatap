import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import {
  Items,
  admittedAfter,
  Shape,
  checkpointsOf,
  firstPageOf,
  positional,
  recordsOf,
  shapedResource,
  stored,
} from "./checkpoint.test-utils.ts";
import type { Item, Source } from "./checkpoint.test-utils.ts";
import { datatap } from "./datatap.ts";
import type { RunOptions } from "./datatap.ts";
import type { LoadResult } from "./engine/run.ts";
import type { ProgressEvent } from "./engine/progress.ts";
import { memory } from "./memory.ts";
import type { MemoryDestination } from "./memory.ts";
import { intBetween } from "./property.test-utils.ts";
import type { ResourceContext } from "./resource.ts";
import { RunError } from "./run-error.ts";

const CrashAt = intBetween(0, 14);

const Crashes = Schema.Array(CrashAt).check(Schema.isMaxLength(4));

type Seen = Array<Pick<ResourceContext, "lastValue" | "resumeFrom">>;

const runOnce = (
  destination: MemoryDestination,
  shape: Shape & { readonly start?: number },
  items: ReadonlyArray<Item>,
  source: Source = {},
  options: RunOptions = {},
): Promise<LoadResult | string> =>
  datatap({ destination, batchSize: shape.batchSize })
    .run(shapedResource(shape, positional(items, { pageSize: shape.pageSize, ...source })), options)
    .catch((error: unknown) => (error instanceof RunError ? error.cause._tag : String(error)));

const statusOf = (outcome: LoadResult | string) =>
  typeof outcome === "string" ? outcome : outcome.resources[0]?.status;

const withoutPositions = (items: ReadonlyArray<Item>) => recordsOf(items);

const convergeAfterCrashes = async (
  shape: Shape,
  seed: ReadonlyArray<Item>,
  next: ReadonlyArray<Item>,
  crashes: ReadonlyArray<number>,
) => {
  const crashing = memory();
  const reference = memory();
  const statuses: Array<string | undefined> = [];

  await runOnce(crashing, shape, seed);
  await runOnce(reference, shape, withoutPositions(seed));
  await runOnce(reference, shape, withoutPositions(next));

  for (const crashAt of [...crashes, undefined]) {
    statuses.push(statusOf(await runOnce(crashing, shape, next, { crashAt })));

    if (statuses.at(-1) === "loaded") {
      break;
    }
  }

  return { statuses, after: await stored(crashing), reference: await stored(reference) };
};

const expectedRows = (shape: Pick<Shape, "write">, items: ReadonlyArray<Item>) => {
  const records = recordsOf(items);
  const kept =
    shape.write === "merge"
      ? [...new Map(records.map((record) => [record.id, record])).values()]
      : records;

  return kept
    .map((record) => ({ ...record }))
    .toSorted((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
};

const committedBefore = (items: ReadonlyArray<Item>, batchSize: number, crashAt: number) => {
  const last = checkpointsOf(items, batchSize)
    .filter((index) => index < crashAt)
    .at(-1);

  return last === undefined
    ? undefined
    : { position: String(last + 1), items: items.slice(0, last) };
};

describe("a run over a source that yields positions", () => {
  it.effect.prop(
    "stores every record once and ends in the state of one run without positions, whatever the crashes",
    [Schema.Struct({ shape: Shape, seed: Items, next: Items, crashes: Crashes })],
    ([{ shape, seed, next, crashes }]) =>
      Effect.promise(async () => {
        const outcome = await convergeAfterCrashes(shape, seed, next, crashes);

        expect(outcome.statuses.at(-1)).toBe("loaded");
        expect(outcome.after.state?.progress).toBeUndefined();
        expect(outcome.after).toStrictEqual(outcome.reference);
      }),
    { arbitrary: { runs: 150 } },
  );

  it.effect.prop(
    "keeps the high mark of records committed before a checkpoint when they arrive out of cursor order",
    [
      Schema.Struct({
        shape: Schema.Struct({ ...Shape.fields, incremental: Schema.Literal("cursor") }),
        cursors: Schema.Array(intBetween(1, 20)).check(Schema.isBetweenLength(3, 8)),
        crashes: Crashes,
      }),
    ],
    ([{ shape, cursors, crashes }]) =>
      Effect.promise(async () => {
        const next = cursors
          .toSorted((left, right) => right - left)
          .flatMap((cursor, index): Array<Item> => [
            { id: Math.min(index, 5), cursor },
            "position",
          ]);
        const outcome = await convergeAfterCrashes(shape, [{ id: 0, cursor: 0 }], next, crashes);

        expect(outcome.statuses.at(-1)).toBe("loaded");
        expect(outcome.after).toStrictEqual(outcome.reference);
      }),
    { arbitrary: { runs: 300 } },
  );

  it.effect.prop(
    "keeps the rows up to the last checkpoint before a crash, and reports each checkpoint",
    [Schema.Struct({ shape: Shape, items: Items, crashAt: CrashAt })],
    ([{ shape, items, crashAt }]) =>
      Effect.promise(async () => {
        const destination = memory();
        const events: Array<ProgressEvent> = [];
        const crashed = statusOf(await runOnce(destination, shape, items, { crashAt }));
        const afterCrash = await stored(destination);
        const committed = committedBefore(
          items,
          shape.batchSize,
          firstPageOf(crashAt, shape.pageSize),
        );
        const clean = await runOnce(
          memory(),
          shape,
          items,
          {},
          { onProgress: (event) => events.push(event) },
        );
        const classic = await runOnce(memory(), shape, withoutPositions(items));

        expect({
          crashed,
          rows: afterCrash.rows,
          position: afterCrash.state?.progress?.position,
          loadId: typeof afterCrash.state?.progress?.loadId,
        }).toStrictEqual(
          crashAt < items.length
            ? {
                crashed: "ExtractError",
                rows: expectedRows(shape, committed?.items ?? []),
                position: committed?.position,
                loadId: committed === undefined ? "undefined" : "string",
              }
            : {
                crashed: "loaded",
                rows: expectedRows(shape, items),
                position: undefined,
                loadId: "undefined",
              },
        );

        const totals = events.flatMap((event) =>
          event.kind === "batch-loaded" ? [{ rows: event.rows, totalRows: event.totalRows }] : [],
        );

        expect(
          events.flatMap((event) =>
            event.kind === "resource-checkpointed" ? [event.totalRows] : [],
          ),
        ).toStrictEqual(
          checkpointsOf(items, shape.batchSize).map(
            (index) => recordsOf(items.slice(0, index)).length,
          ),
        );
        expect(totals.map(({ totalRows }) => totalRows)).toStrictEqual(
          totals.map((_, index) =>
            totals.slice(0, index + 1).reduce((sum, { rows }) => sum + rows, 0),
          ),
        );
        expect(events.at(-1)).toStrictEqual({
          kind: "resource-finished",
          resource: "items",
          totalRows: recordsOf(items).length,
        });
        expect(typeof clean === "string" ? clean : clean.resources).toStrictEqual(
          typeof classic === "string" ? classic : classic.resources,
        );
      }),
    { arbitrary: { runs: 150 } },
  );

  it.effect.prop(
    "counts the records it pulled towards a checkpoint, the ones the cursor skipped included",
    [
      Schema.Struct({
        shape: Schema.Struct({ ...Shape.fields, write: Schema.Literal("append") }),
        seed: Schema.Array(
          Schema.Struct({ id: intBetween(0, 5), cursor: intBetween(0, 20) }),
        ).check(Schema.isBetweenLength(1, 4)),
        items: Items,
        crashAt: CrashAt,
      }),
    ],
    ([{ shape, seed, items, crashAt }]) =>
      Effect.promise(async () => {
        const destination = memory();
        const admits = admittedAfter(seed, shape.incremental);
        const committed = committedBefore(
          items,
          shape.batchSize,
          firstPageOf(crashAt, shape.pageSize),
        );

        await runOnce(destination, shape, seed);
        await runOnce(destination, shape, items, { crashAt });

        const after = await stored(destination);
        const survived = crashAt < items.length ? (committed?.items ?? []) : items;

        expect(after.rows).toStrictEqual(
          expectedRows(shape, [...seed, ...recordsOf(survived).filter(admits)]),
        );
        expect(after.state?.progress?.position).toBe(
          crashAt < items.length ? committed?.position : undefined,
        );
      }),
    { arbitrary: { runs: 200 } },
  );

  it.effect.prop(
    "hands a resumed source the position and the lastValue of the run it continues",
    [
      Schema.Struct({
        shape: Shape,
        items: Items,
        crashAt: CrashAt,
        starts: Schema.Tuple([intBetween(0, 20), intBetween(0, 20)]),
      }),
    ],
    ([{ shape, items, crashAt, starts }]) =>
      Effect.promise(async () => {
        const destination = memory();
        const seen: Seen = [];
        const [firstStart, laterStart] = starts;

        await runOnce(destination, { ...shape, start: firstStart }, items, { crashAt, seen });
        const { state } = await stored(destination);
        await runOnce(destination, { ...shape, start: laterStart }, items, { seen });

        expect(seen).toStrictEqual([
          {
            lastValue: shape.incremental === "cursor" ? firstStart : undefined,
            resumeFrom: undefined,
          },
          {
            lastValue:
              state?.progress === undefined
                ? (state?.cursor?.value ??
                  (shape.incremental === "cursor" ? laterStart : undefined))
                : seen[0]?.lastValue,
            resumeFrom: state?.progress?.position,
          },
        ]);
      }),
    { arbitrary: { runs: 100 } },
  );

  it.effect.prop(
    "starts over with restart: true and with fullRefresh: true, and never resumes a replace",
    [
      Schema.Struct({
        shape: Shape,
        items: Items.check(Schema.isMinLength(1)),
        crashAt: CrashAt,
        mode: Schema.Literals(["restart", "fullRefresh"]),
      }),
    ],
    ([{ shape, items, mode, ...scenario }]) =>
      Effect.promise(async () => {
        const crashAt = scenario.crashAt % items.length;
        const destination = memory();
        const seen: Seen = [];
        const prefix =
          committedBefore(items, shape.batchSize, firstPageOf(crashAt, shape.pageSize))?.items ??
          [];
        const reference = memory();

        await runOnce(reference, shape, withoutPositions(items));
        await runOnce(destination, shape, items, { crashAt });
        const beforeRerun = await stored(destination);
        await runOnce(destination, shape, items, { crashAt, seen }, { [mode]: true });
        const afterRerunCrash = await stored(destination);
        await runOnce(destination, shape, items, { seen }, { [mode]: true });
        const after = await stored(destination);

        expect(seen.map(({ resumeFrom }) => resumeFrom)).toStrictEqual([undefined, undefined]);
        expect({
          rows: afterRerunCrash.rows,
          position: afterRerunCrash.state?.progress?.position,
          sameLoad: afterRerunCrash.state?.progress?.loadId === beforeRerun.state?.progress?.loadId,
        }).toStrictEqual({
          rows: expectedRows(shape, mode === "restart" ? [...prefix, ...prefix] : prefix),
          position: beforeRerun.state?.progress?.position,
          sameLoad: mode === "fullRefresh" || beforeRerun.state?.progress === undefined,
        });
        expect(after.state).toStrictEqual((await stored(reference)).state);
        expect(after.rows).toStrictEqual(
          expectedRows(shape, mode === "restart" ? [...prefix, ...prefix, ...items] : items),
        );

        const emptied = memory();

        await runOnce(emptied, shape, items, { crashAt });
        await runOnce(emptied, shape, [], {}, { [mode]: true });

        expect((await stored(emptied)).state).toStrictEqual(
          beforeRerun.state?.schema === undefined
            ? { version: 2 }
            : { version: 2, schema: beforeRerun.state.schema },
        );

        const replacing = memory();
        const replaceSeen: Seen = [];
        const replace = (source: Source) =>
          datatap({ destination: replacing, batchSize: shape.batchSize })
            .run(
              shapedResource(
                { ...shape, replace: true },
                positional(items, { pageSize: shape.pageSize, ...source }),
              ),
            )
            .catch(() => undefined);

        await replace({ crashAt, seen: replaceSeen });
        const afterReplaceCrash = await stored(replacing);
        await replace({ seen: replaceSeen });

        expect(replaceSeen.map(({ resumeFrom }) => resumeFrom)).toStrictEqual([
          undefined,
          undefined,
        ]);
        expect(afterReplaceCrash).toStrictEqual({ state: undefined, rows: [] });
        expect((await stored(replacing)).rows).toStrictEqual(
          expectedRows({ write: "append" }, items),
        );
      }),
    { arbitrary: { runs: 100 } },
  );

  it.effect.prop(
    "rejects a deadline that is not a positive finite number with a TypeError",
    [Schema.Union([Schema.Finite, Schema.Literals([0, "NaN", "Infinity", "-Infinity"])])],
    ([given]) =>
      Effect.promise(async () => {
        const deadline = Number(given);
        const outcome = await datatap({ destination: memory() })
          .run(shapedResource({ write: "append", incremental: "none" }, positional([])), {
            deadline,
          })
          .then(
            () => "resolved",
            (error: unknown) => (error instanceof TypeError ? "TypeError" : String(error)),
          );

        expect(outcome).toBe(Number.isFinite(deadline) && deadline > 0 ? "resolved" : "TypeError");
      }),
  );

  it.effect.prop(
    "skips every resource once its deadline has passed, and loads them all within it",
    [
      Schema.Struct({
        shape: Shape,
        items: Items,
        deadline: Schema.Literals(["already passed", "an hour"]),
      }),
    ],
    ([{ shape, items, deadline }]) =>
      Effect.promise(async () => {
        const destination = memory();
        const passed = deadline === "already passed";
        const result = await runOnce(
          destination,
          shape,
          items,
          {},
          { deadline: passed ? Number.MIN_VALUE : 3_600_000 },
        );
        const classic = await runOnce(memory(), shape, withoutPositions(items));

        expect(result).toStrictEqual(
          passed
            ? {
                loadId: typeof result === "string" ? result : result.loadId,
                resources: [
                  {
                    status: "skipped",
                    resource: "items",
                    table: "items",
                    rowCount: 0,
                    deletedCount: 0,
                    schemaChanges: [],
                  },
                ],
              }
            : typeof classic === "string"
              ? classic
              : { ...classic, loadId: typeof result === "string" ? result : result.loadId },
        );
        expect((await stored(destination)).rows).toStrictEqual(
          passed ? [] : expectedRows(shape, items),
        );
      }),
    { arbitrary: { runs: 60 } },
  );
});
