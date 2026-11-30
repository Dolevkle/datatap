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
import type { CursorTracker, IncrementalState } from "./incremental.ts";
import { Progress } from "./progress.ts";

export interface LoadContext {
  readonly pipeline: string;
  readonly loadId: string;
  readonly batchSize: number;
  readonly fullRefresh: boolean;
}

interface LoadTotals {
  readonly tracker: CursorTracker | undefined;
  readonly table: TableSchema | undefined;
  readonly rowCount: number;
  readonly schemaChanges: ReadonlyArray<SchemaChange>;
}

const lastRowPerKey = (rows: ReadonlyArray<Row>, table: TableSchema) => [
  ...new Map(rows.map((row) => [primaryKeyOf(table, row), row])).values(),
];

const EMPTY_STATE: StoredState = { version: 1, tables: {}, resources: {} };

export const decodeState = (pipeline: string, stored: string | undefined) =>
  stored === undefined
    ? Effect.succeed(EMPTY_STATE)
    : Schema.decodeEffect(StateJson)(stored).pipe(
        Effect.mapError(
          (cause) =>
            new StateError({
              pipeline,
              message: `The stored state of pipeline "${pipeline}" is not valid datatap state.`,
              cause,
            }),
        ),
      );

const resourceState = (state: StoredState, resource: Resource) =>
  state.resources[resource.tableName] ?? state.resources[resource.name];

const withResource = (
  state: StoredState,
  resource: Resource,
  table: TableSchema | undefined,
  incremental: IncrementalState | undefined,
): StoredState => ({
  version: 1,
  tables: table === undefined ? state.tables : { ...state.tables, [table.name]: table },
  resources: {
    ...state.resources,
    [resource.tableName]: incremental === undefined ? {} : { incremental },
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
  const storedIncremental = (current: StoredState) =>
    context.fullRefresh ? undefined : resourceState(current, resource)?.incremental;
  const emptiesTable = resource.write === "replace" || context.fullRefresh;
  let estimatedTotal: number | undefined;

  const setEstimatedTotal = (count: number) => {
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new TypeError(`setEstimatedTotal needs a non-negative integer, got ${String(count)}.`);
    }

    estimatedTotal = count;
  };

  const readCurrentState = Effect.fnUntraced(function* (transaction: TransactionClient) {
    return yield* decodeState(context.pipeline, yield* transaction.readState(context.pipeline));
  });

  const claimResource = Effect.fnUntraced(function* (transaction: TransactionClient) {
    yield* transaction.lockResource({ pipeline: context.pipeline, resource: resource.tableName });

    const current = yield* readCurrentState(transaction);
    const previousTable = current.tables[resource.tableName];

    if (emptiesTable && previousTable !== undefined) {
      yield* transaction.truncate(previousTable);
    }

    const totals: LoadTotals = {
      tracker: makeCursorTracker(resource, storedIncremental(current)),
      table: previousTable,
      rowCount: 0,
      schemaChanges: [],
    };

    return totals;
  });

  const writeBatch = Effect.fnUntraced(function* (
    transaction: TransactionClient,
    claimed: LoadTotals | undefined,
    batch: ReadonlyArray<unknown>,
  ) {
    const totals = claimed ?? (yield* claimResource(transaction));
    const records = yield* admitBatch(resource, totals.tracker, batch);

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
      tracker: totals.tracker,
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
    const claimed = yield* extractItems(resource, {
      lastValue: makeCursorTracker(resource, storedIncremental(state))?.lastValue,
      setEstimatedTotal,
    }).pipe(
      Stream.grouped(context.batchSize),
      Stream.runFoldEffect(
        (): LoadTotals | undefined => undefined,
        (current, batch) => writeBatch(transaction, current, batch),
      ),
    );
    const totals = claimed ?? (yield* claimResource(transaction));

    yield* transaction.lockState(context.pipeline);

    const updated = withResource(
      yield* readCurrentState(transaction),
      resource,
      totals.table,
      totals.tracker?.state(),
    );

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
