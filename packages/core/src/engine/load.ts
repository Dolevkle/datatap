import { Effect, Schema, Stream } from "effect";

import type { Row, SchemaChange } from "../destination.ts";
import { StateError } from "../errors.ts";
import type { LoadedResource } from "../outcomes.ts";
import type { Resource } from "../resource.ts";
import { evolveTable } from "../schema/evolve.ts";
import type { StoredState, TableSchema } from "../schema/types.ts";
import { StateJson } from "../state.ts";
import { whenCancelled } from "../abort.ts";
import { DestinationClient } from "./client.ts";
import type { TransactionClient } from "./client.ts";
import { admitBatch, extractItems } from "./extract.ts";
import { primaryKeyOf } from "./fingerprint.ts";
import { makeCursorTracker } from "./incremental.ts";
import type { CursorTracker } from "./incremental.ts";
import { Progress } from "./progress.ts";

export interface LoadContext {
  readonly loadId: string;
  readonly batchSize: number;
  readonly fullRefresh: boolean;
  readonly signal: AbortSignal;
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

const EMPTY_STATE: StoredState = { version: 2 };

const decodeState = (table: string, stored: string | undefined) =>
  stored === undefined
    ? Effect.succeed(EMPTY_STATE)
    : Schema.decodeEffect(StateJson)(stored).pipe(
        Effect.mapError(
          (cause) =>
            new StateError({
              table,
              message: `The stored state of table "${table}" is not valid datatap state.`,
              cause,
            }),
        ),
      );

const serializeState = (table: string, state: StoredState) =>
  Schema.encodeEffect(StateJson)(state).pipe(
    Effect.mapError(
      (cause) =>
        new StateError({
          table,
          message: `The state of table "${table}" could not be serialized.`,
          cause,
        }),
    ),
  );

export const loadResource = Effect.fn("loadResource")(function* (
  context: LoadContext,
  resource: Resource,
) {
  yield* Effect.annotateCurrentSpan({ resource: resource.name, table: resource.table });

  const client = yield* DestinationClient;
  const progress = yield* Progress;
  const storedCursor = (current: StoredState) => (context.fullRefresh ? undefined : current.cursor);
  const emptiesTable = resource.write === "replace" || context.fullRefresh;
  let estimatedTotal: number | undefined;

  const setEstimatedTotal = (count: number) => {
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new TypeError(`setEstimatedTotal needs a non-negative integer, got ${String(count)}.`);
    }

    estimatedTotal = count;
  };

  const claimTable = Effect.fnUntraced(function* (transaction: TransactionClient) {
    const current = yield* decodeState(resource.table, yield* transaction.claim(resource.table));

    if (emptiesTable && current.schema !== undefined) {
      yield* transaction.truncate(current.schema);
    }

    const totals: LoadTotals = {
      tracker: makeCursorTracker(resource, storedCursor(current)),
      table: current.schema,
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
    const totals = claimed ?? (yield* claimTable(transaction));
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

  const loadInTransaction = Effect.fnUntraced(function* (
    transaction: TransactionClient,
    hint: StoredState,
  ) {
    const claimed = yield* extractItems(resource, {
      lastValue: makeCursorTracker(resource, storedCursor(hint))?.lastValue,
      setEstimatedTotal,
    }).pipe(
      Stream.grouped(context.batchSize),
      Stream.runFoldEffect(
        (): LoadTotals | undefined => undefined,
        (current, batch) => writeBatch(transaction, current, batch),
      ),
    );
    const totals = claimed ?? (yield* claimTable(transaction));

    yield* transaction.writeState(
      resource.table,
      yield* serializeState(resource.table, {
        version: 2,
        schema: totals.table,
        cursor: totals.tracker?.state(),
      }),
    );

    const load: LoadedResource = {
      status: "loaded",
      resource: resource.name,
      table: resource.table,
      rowCount: totals.rowCount,
      schemaChanges: totals.schemaChanges,
    };

    return load;
  });

  yield* progress.report({ kind: "resource-started", resource: resource.name });

  const hint = yield* client.readState(resource.table).pipe(
    Effect.raceFirst(whenCancelled(context.signal)),
    Effect.flatMap((stored) => decodeState(resource.table, stored)),
  );
  const load = yield* client.transaction(context.signal, (transaction) =>
    loadInTransaction(transaction, hint),
  );

  yield* progress.report({
    kind: "resource-finished",
    resource: resource.name,
    totalRows: load.rowCount,
  });

  return load;
});
