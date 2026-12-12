import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { datatap } from "../datatap.ts";
import { memory } from "../memory.ts";
import { intBetween } from "../property.test-utils.ts";
import { resource } from "../resource.ts";

const Operation = Schema.Struct({ id: intBetween(0, 3), deleted: Schema.Boolean });

const Scenario = Schema.Struct({
  operations: Schema.Array(Operation).check(Schema.isMaxLength(12)),
  cuts: Schema.Array(intBetween(0, 12)).check(Schema.isMaxLength(3)),
  batchSize: intBetween(1, 4),
  incremental: Schema.Boolean,
});

const segmentsOf = <A>(items: ReadonlyArray<A>, cuts: ReadonlyArray<number>) => {
  const points = [...new Set([0, ...cuts.filter((cut) => cut <= items.length), items.length])];
  const sorted = points.toSorted((left, right) => left - right);

  return sorted.slice(1).map((end, index) => items.slice(sorted[index], end));
};

describe("deleting through the engine", () => {
  it.effect.prop(
    "leaves the rows of a fold where the last operation per key wins, counts every admitted record once, and changes nothing when the stream is replayed",
    [Scenario],
    ([{ operations, cuts, batchSize, incremental }]) =>
      Effect.promise(async () => {
        const records = operations.map(({ id, deleted }, version) => ({
          id,
          deleted,
          version,
          at: version,
        }));
        const destination = memory();
        const tap = datatap({ destination, batchSize });
        const loading = (stream: ReadonlyArray<(typeof records)[number]>) =>
          resource("items", {
            write: "merge",
            primaryKey: "id",
            deleted: (record: { readonly deleted: boolean }) => record.deleted,
            cursor: incremental ? { field: "at" } : undefined,
            load: () => stream,
          });
        const rowsNow = () =>
          destination.tables().length === 0
            ? []
            : destination
                .rows("items")
                .map((row) => ({ id: row["id"], version: row["version"] }))
                .toSorted((left, right) => Number(left.id) - Number(right.id));
        const counted = async (stream: ReadonlyArray<(typeof records)[number]>) => {
          const [outcome] = (await tap.run(loading(stream))).resources;

          return outcome === undefined
            ? undefined
            : { rowCount: outcome.rowCount, deletedCount: outcome.deletedCount };
        };

        const model = new Map<number, number>();
        const counts: Array<unknown> = [];
        const expectedCounts: Array<unknown> = [];

        for (const segment of segmentsOf(records, cuts)) {
          counts.push(await counted(segment));

          for (const record of segment) {
            if (record.deleted) {
              model.delete(record.id);
            } else {
              model.set(record.id, record.version);
            }
          }

          expectedCounts.push({
            rowCount: segment.filter(({ deleted }) => !deleted).length,
            deletedCount: segment.filter(({ deleted }) => deleted).length,
          });
        }

        const expectedRows = [...model]
          .map(([id, version]) => ({ id: BigInt(id), version: BigInt(version) }))
          .toSorted((left, right) => Number(left.id - right.id));
        const settled = rowsNow().map(({ id, version }) => ({
          id: BigInt(Number(id)),
          version: BigInt(Number(version)),
        }));

        expect({ counts, rows: settled }).toStrictEqual({
          counts: expectedCounts,
          rows: expectedRows,
        });

        const replayed = await counted(records);

        expect({
          replayed,
          rows: rowsNow().map(({ id, version }) => ({
            id: BigInt(Number(id)),
            version: BigInt(Number(version)),
          })),
        }).toStrictEqual({
          replayed: incremental
            ? { rowCount: 0, deletedCount: 0 }
            : {
                rowCount: records.filter(({ deleted }) => !deleted).length,
                deletedCount: records.filter(({ deleted }) => deleted).length,
              },
          rows: expectedRows,
        });
      }),
    { arbitrary: { runs: 200, size: 30 } },
  );
});
