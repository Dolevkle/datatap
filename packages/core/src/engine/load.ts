import { Effect, Schema, Stream } from "effect";

import type { Row, SchemaChange } from "../destination.ts";
import { StateError } from "../errors.ts";
import type { LoadedResource } from "../outcomes.ts";
import type { Resource } from "../resource.ts";
import { evolveTable } from "../schema/evolve.ts";
import type { StoredState, TableSchema } from "../schema/types.ts";
import { StateJson } from "../state.ts";
import { DestinationClient } from "./client.ts";
import type { TransactionClient } from "./client.ts";
import { admitBatch, extractItems } from "./extract.ts";
import { primaryKeyOf } from "./fingerprint.ts";
import { makeCursorTracker } from "./incremental.ts";
import type { IncrementalState } from "./incremental.ts";
import { Progress } from "./progress.ts";

export interface LoadContext {
  readonly pipeline: string;
  readonly loadId: string;
  readonly batchSize: number;
  readonly fullRefresh: boolean;
}

interface LoadTotals {
  readonly table: TableSchema | undefined;
  readonly rowCount: number;
  readonly schemaChanges: ReadonlyArray<SchemaChange>;
}

const lastRowPerKey = (rows: ReadonlyArray<Row>, table: TableSchema) => [
  ...new Map(rows.map((row) => [primaryKeyOf(table, row), row])).values(),
];

const nextState = (
  state: StoredState,
  resource: Resource,
  table: TableSchema | undefined,
  incremental: IncrementalState | undefined,
): StoredState => ({
  version: 1,
  tables: table === undefined ? state.tables : { ...state.tables, [table.name]: table },
  resources: {
    ...state.resources,
    [resource.name]: incremental === undefined ? {} : { incremental },
  },
});

const serializeState = (pipeline: string, state: StoredState) =>
  Schema.encodeEffect(StateJson)(state).pipe(
    Effect.mapError(
      (cause) =>
        new StateError({
          pipeline,
          message: `The state of pipeline "${pipeline}" could not be serialized.`,
          cause,
        }),
    ),
  );

export const loadResource = Effect.fn("loadResource")(function* (
  context: LoadContext,
  state: StoredState,
  resource: Resource,
) {
  yield* Effect.annotateCurrentSpan({ resource: resource.name, table: resource.tableName });

  const client = yield* DestinationClient;
  const progress = yield* Progress;
  const previousTable = state.tables[resource.tableName];
  const storedIncremental = context.fullRefresh
    ? undefined
    : state.resources[resource.name]?.incremental;
  const tracker = makeCursorTracker(resource, storedIncremental);
  const emptiesTable = resource.write === "replace" || context.fullRefresh;
  let estimatedTotal: number | undefined;

  const setEstimatedTotal = (count: number) => {
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new TypeError(`setEstimatedTotal needs a non-negative integer, got ${String(count)}.`);
    }

    estimatedTotal = count;
  };

  const writeBatch = Effect.fnUntraced(function* (
    transaction: TransactionClient,
    totals: LoadTotals,
    batch: ReadonlyArray<unknown>,
  ) {
    const records = yield* admitBatch(resource, tracker, batch);

    if (records.length === 0) {
      return totals;
    }

    const evolution = yield* evolveTable(totals.table, resource, records, context.loadId);

    if (evolution.changes.length > 0) {
      yield* transaction.applySchemaChanges(evolution.changes);
    }

    yield* resource.write === "merge"
      ? transaction.upsert(evolution.table, lastRowPerKey(evolution.rows, evolution.table))
      : transaction.insert(evolution.table, evolution.rows);

    const next: LoadTotals = {
      table: evolution.table,
      rowCount: totals.rowCount + evolution.rows.length,
      schemaChanges: [...totals.schemaChanges, ...evolution.changes],
    };

    yield* progress.report({
      kind: "batch-loaded",
      resource: resource.name,
      rows: evolution.rows.length,
      totalRows: next.rowCount,
      estimatedTotal,
    });

    return next;
  });

  const loadInTransaction = Effect.fnUntraced(function* (transaction: TransactionClient) {
    if (emptiesTable && previousTable !== undefined) {
      yield* transaction.truncate(previousTable);
    }

    const totals = yield* extractItems(resource, {
      lastValue: tracker?.lastValue,
      setEstimatedTotal,
    }).pipe(
      Stream.grouped(context.batchSize),
      Stream.runFoldEffect(
        (): LoadTotals => ({ table: previousTable, rowCount: 0, schemaChanges: [] }),
        (current, batch) => writeBatch(transaction, current, batch),
      ),
    );
    const updated = nextState(state, resource, totals.table, tracker?.state());

    yield* transaction.writeState(
      context.pipeline,
      yield* serializeState(context.pipeline, updated),
    );

    const load: LoadedResource = {
      status: "loaded",
      resource: resource.name,
      table: resource.tableName,
      rowCount: totals.rowCount,
      schemaChanges: totals.schemaChanges,
    };

    return { state: updated, load };
  });

  yield* progress.report({ kind: "resource-started", resource: resource.name });

  const outcome = yield* client.transaction(loadInTransaction);

  yield* progress.report({
    kind: "resource-finished",
    resource: resource.name,
    totalRows: outcome.load.rowCount,
  });

  return outcome;
});
