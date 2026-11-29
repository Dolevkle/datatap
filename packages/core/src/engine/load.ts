import { Effect, Exit, Schema, Stream } from "effect";

import type {
  Destination,
  DestinationConnection,
  DestinationTransaction,
  Row,
  SchemaChange,
} from "../destination.ts";
import { StateError } from "../errors.ts";
import type { Resource } from "../resource.ts";
import { evolveTable } from "../schema/evolve.ts";
import type { StoredState, TableSchema } from "../schema/types.ts";
import { StateJson } from "../state.ts";
import { attempt } from "./attempt.ts";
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
  readonly destination: Destination;
  readonly connection: DestinationConnection;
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

export const loadResource = Effect.fn("loadResource")(function* (
  context: LoadContext,
  state: StoredState,
  resource: Resource,
) {
  const { destination } = context;
  const previousTable = state.tables[resource.tableName];
  const tracker = makeCursorTracker(resource, state.resources[resource.name]?.incremental);

  const writeBatch =
    (transaction: DestinationTransaction) => (progress: Progress, batch: ReadonlyArray<unknown>) =>
      Effect.gen(function* () {
        const records = yield* admitBatch(resource, tracker, batch);

        if (records.length === 0) {
          return progress;
        }

        const evolution = yield* evolveTable(progress.table, resource, records, context.loadId);

        if (evolution.changes.length > 0) {
          yield* attempt(destination, "apply schema changes", () =>
            transaction.applySchemaChanges(evolution.changes),
          );
        }

        yield* resource.writeDisposition === "merge"
          ? attempt(destination, "upsert rows", () =>
              transaction.upsert(evolution.table, lastRowPerKey(evolution.rows, evolution.table)),
            )
          : attempt(destination, "insert rows", () =>
              transaction.insert(evolution.table, evolution.rows),
            );

        return {
          table: evolution.table,
          rowCount: progress.rowCount + evolution.rows.length,
          schemaChanges: [...progress.schemaChanges, ...evolution.changes],
        };
      });

  const run = (transaction: DestinationTransaction) =>
    Effect.gen(function* () {
      if (resource.writeDisposition === "replace" && previousTable !== undefined) {
        yield* attempt(destination, "truncate a table", () => transaction.truncate(previousTable));
      }

      const progress = yield* extractItems(resource, tracker?.lastValue).pipe(
        Stream.grouped(context.batchSize),
        Stream.runFoldEffect(
          (): Progress => ({ table: previousTable, rowCount: 0, schemaChanges: [] }),
          writeBatch(transaction),
        ),
      );
      const updated = nextState(state, resource, progress.table, tracker?.state());

      const serialized = yield* Schema.encodeEffect(StateJson)(updated).pipe(
        Effect.mapError(
          (cause) =>
            new StateError({
              pipeline: context.pipeline,
              message: `The state of pipeline "${context.pipeline}" could not be serialized.`,
              cause,
            }),
        ),
      );

      yield* attempt(destination, "write state", () =>
        transaction.writeState(context.pipeline, serialized),
      );
      yield* attempt(destination, "commit", () => transaction.commit());

      const load: ResourceLoad = {
        resource: resource.name,
        table: resource.tableName,
        rowCount: progress.rowCount,
        schemaChanges: progress.schemaChanges,
      };

      return { state: updated, load };
    });

  return yield* Effect.acquireUseRelease(
    attempt(destination, "begin a transaction", () => context.connection.begin()),
    run,
    (transaction, exit) =>
      Exit.isSuccess(exit)
        ? Effect.void
        : attempt(destination, "roll back", () => transaction.rollback()).pipe(Effect.ignore),
  );
});
