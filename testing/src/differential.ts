import { datatap, memory, resource, RunError } from "@datatap/core";
import type { Destination, MemoryDestination, Row, TableSchema } from "@datatap/core";

import type { DifferentialScenario } from "./arbitraries.test-utils.ts";
import { readDecodedState } from "./state.ts";
import type { DecodedTableState } from "./state.ts";

const LOAD_ID = "_datatap_load_id";

const TABLE = "items";

type CellValue = Row[string];

export type RowIdentity = "bag" | "key";

export interface Snapshot {
  readonly state: DecodedTableState | undefined;
  readonly rows: ReadonlyArray<Row>;
}

const typeRank = (value: CellValue | undefined) => {
  if (value === null || value === undefined) {
    return 0;
  }

  if (typeof value === "boolean") {
    return 1;
  }

  if (typeof value === "bigint") {
    return 2;
  }

  if (typeof value === "number") {
    return 3;
  }

  return 4;
};

const compareValues = (left: CellValue | undefined, right: CellValue | undefined): number => {
  const rankDiff = typeRank(left) - typeRank(right);

  if (rankDiff !== 0) {
    return rankDiff;
  }

  if (left === null || left === undefined) {
    return 0;
  }

  if (typeof left === "boolean" && typeof right === "boolean") {
    return Number(left) - Number(right);
  }

  if (typeof left === "bigint" && typeof right === "bigint") {
    return left < right ? -1 : left > right ? 1 : 0;
  }

  if (typeof left === "number" && typeof right === "number") {
    return left < right ? -1 : left > right ? 1 : 0;
  }

  if (typeof left === "string" && typeof right === "string") {
    return left < right ? -1 : left > right ? 1 : 0;
  }

  return 0;
};

const normalizeColumnValue = (
  type: TableSchema["columns"][number]["type"],
  value: CellValue | undefined,
): CellValue => {
  if (value === null || value === undefined) {
    return null;
  }

  if (type === "bigint" && typeof value === "number" && Number.isSafeInteger(value)) {
    return BigInt(value);
  }

  return value;
};

const canonicalizeRows = (
  rows: ReadonlyArray<Row>,
  schema: TableSchema | undefined,
): ReadonlyArray<Row> => {
  if (schema === undefined) {
    return [];
  }

  const columns = schema.columns
    .filter(({ name }) => name !== LOAD_ID)
    .toSorted((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));

  return rows
    .map((row): Row =>
      Object.fromEntries(
        columns.map((column) => [column.name, normalizeColumnValue(column.type, row[column.name])]),
      ),
    )
    .toSorted((left, right) => {
      for (const column of columns) {
        const diff = compareValues(left[column.name], right[column.name]);

        if (diff !== 0) {
          return diff;
        }
      }

      return 0;
    });
};

const snapshotTarget = async (
  destination: Destination,
  readRows: (table: string) => Promise<ReadonlyArray<Row>>,
): Promise<Snapshot> => {
  const state = await readDecodedState(destination, TABLE);
  const rows = state?.schema === undefined ? [] : await readRows(TABLE);

  return {
    state,
    rows: canonicalizeRows(rows, state?.schema),
  };
};

const lastRowPerId = (rows: ReadonlyArray<Row>) => [
  ...new Map(rows.map((row) => [String(row["id"]), row])).values(),
];

const snapshotMemory = async (
  destination: MemoryDestination,
  rowIdentity: RowIdentity,
): Promise<Snapshot> => {
  const state = await readDecodedState(destination, TABLE);
  const hasTable = destination.tables().some(({ name }) => name === TABLE);
  const rows = hasTable ? destination.rows(TABLE) : [];

  return {
    state,
    rows: canonicalizeRows(rowIdentity === "key" ? lastRowPerId(rows) : rows, state?.schema),
  };
};

function* failingAt(items: ReadonlyArray<object>, stopAt: number) {
  for (const [index, item] of [...items, undefined].entries()) {
    if (index === stopAt) {
      throw new Error(`The source failed at record ${index}.`);
    }

    if (item !== undefined) {
      yield item;
    }
  }
}

const makeResource = (
  write: DifferentialScenario["write"],
  incremental: DifferentialScenario["incremental"],
  load: () => Iterable<object>,
) => {
  const cursor = incremental === "cursor" ? { field: "cursor" } : undefined;

  return write === "merge"
    ? resource(TABLE, { write, primaryKey: "id", cursor, load })
    : resource(TABLE, { write, primaryKey: "id", cursor, load });
};

export const runDifferential = async (
  destination: Destination,
  readRows: (table: string) => Promise<ReadonlyArray<Row>>,
  scenario: DifferentialScenario,
  rowIdentity: RowIdentity = "bag",
) => {
  const reference = memory();
  const targetTap = datatap({ destination, batchSize: scenario.batchSize });
  const memoryTap = datatap({ destination: reference, batchSize: scenario.batchSize });
  const seedResource = () =>
    makeResource(scenario.write, scenario.incremental, () => scenario.seed);

  await memoryTap.run(seedResource());
  await targetTap.run(seedResource());

  const seedActual = await snapshotTarget(destination, readRows);
  const seedExpected = await snapshotMemory(reference, rowIdentity);
  let failureOutcome = "skipped";
  let afterFailure = seedActual;

  if (scenario.failNext) {
    const stopAt = Math.min(scenario.failAt, scenario.next.length);
    const broken = makeResource(scenario.write, scenario.incremental, () =>
      failingAt(scenario.next, stopAt),
    );

    failureOutcome = await targetTap.run(broken, { fullRefresh: scenario.fullRefresh }).then(
      () => "loaded",
      (error: unknown) => (error instanceof RunError ? error.cause._tag : String(error)),
    );
    afterFailure = await snapshotTarget(destination, readRows);
  }

  const nextResource = () =>
    makeResource(scenario.write, scenario.incremental, () => scenario.next);

  await memoryTap.run(nextResource(), { fullRefresh: scenario.fullRefresh });
  await targetTap.run(nextResource(), { fullRefresh: scenario.fullRefresh });

  return {
    actual: {
      seed: seedActual,
      failureOutcome,
      afterFailure,
      final: await snapshotTarget(destination, readRows),
    },
    expected: {
      seed: seedExpected,
      failureOutcome: scenario.failNext ? "ExtractError" : "skipped",
      afterFailure: seedActual,
      final: await snapshotMemory(reference, rowIdentity),
    },
  };
};
