import { Effect, Schema, Stream } from "effect";

import type { Row, SchemaChange } from "../destination.ts";
import { StateError } from "../errors.ts";
import type { Resource } from "../resource.ts";
import { evolveTable } from "../schema/evolve.ts";
import type { StoredState, TableSchema } from "../schema/types.ts";
import { StateJson } from "../state.ts";
import { DestinationClient } from "./client.ts";
import type { TransactionClient } from "./client.ts";
import { admitBatch, extractItems } from "./extract.ts";
import { canonicalJson } from "./fingerprint.ts";
import { makeCursorTracker } from "./incremental.ts";
import type { IncrementalState } from "./incremental.ts";

export interface ResourceLoad {
  readonly resource: string;
  readonly table: string;
  readonly rowCount: number;
  readonly schemaChanges: ReadonlyArray<SchemaChange>;
}

export interface LoadContext {
  readonly pipeline: string;
  readonly loadId: string;
  readonly batchSize: number;
}

interface Progress {
  readonly table: TableSchema | undefined;
  readonly rowCount: number;
  readonly schemaChanges: ReadonlyArray<SchemaChange>;
}

const lastRowPerKey = (rows: ReadonlyArray<Row>, table: TableSchema) => {
  const keyColumns = table.columns.filter((column) => column.primaryKey).map(({ name }) => name);
  const byKey = new Map(rows.map((row) => [canonicalJson(keyColumns.map((key) => row[key])), row]));

  return [...byKey.values()];
};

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
  const previousTable = state.tables[resource.tableName];
  const tracker = makeCursorTracker(resource, state.resources[resource.name]?.incremental);

  const writeBatch = Effect.fnUntraced(function* (
    transaction: TransactionClient,
    progress: Progress,
    batch: ReadonlyArray<unknown>,
  ) {
    const records = yield* admitBatch(resource, tracker, batch);

    if (records.length === 0) {
      return progress;
    }

    const evolution = yield* evolveTable(progress.table, resource, records, context.loadId);

    if (evolution.changes.length > 0) {
      yield* transaction.applySchemaChanges(evolution.changes);
    }

    yield* resource.writeDisposition === "merge"
      ? transaction.upsert(evolution.table, lastRowPerKey(evolution.rows, evolution.table))
      : transaction.insert(evolution.table, evolution.rows);

    const next: Progress = {
      table: evolution.table,
      rowCount: progress.rowCount + evolution.rows.length,
      schemaChanges: [...progress.schemaChanges, ...evolution.changes],
    };

    return next;
  });

  const loadInTransaction = Effect.fnUntraced(function* (transaction: TransactionClient) {
    if (resource.writeDisposition === "replace" && previousTable !== undefined) {
      yield* transaction.truncate(previousTable);
    }

    const progress = yield* extractItems(resource, tracker?.lastValue).pipe(
      Stream.grouped(context.batchSize),
      Stream.runFoldEffect(
        (): Progress => ({ table: previousTable, rowCount: 0, schemaChanges: [] }),
        (current, batch) => writeBatch(transaction, current, batch),
      ),
    );
    const updated = nextState(state, resource, progress.table, tracker?.state());

    yield* transaction.writeState(
      context.pipeline,
      yield* serializeState(context.pipeline, updated),
    );

    const load: ResourceLoad = {
      resource: resource.name,
      table: resource.tableName,
      rowCount: progress.rowCount,
      schemaChanges: progress.schemaChanges,
    };

    return { state: updated, load };
  });

  return yield* client.transaction(loadInTransaction);
});
