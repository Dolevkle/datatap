import { Clock, Effect, Pull, Schema, Stream } from "effect";
import type { NonEmptyReadonlyArray } from "effect/Array";

import type { Row, SchemaChange } from "../destination.ts";
import { DataError, StateError, TableTakenOver } from "../errors.ts";
import { describeCause } from "../failure.ts";
import type { ResourceResult } from "../outcomes.ts";
import { positionOf } from "../position.ts";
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
  readonly restart: boolean;
  readonly deadlineAt: number | undefined;
  readonly signal: AbortSignal;
}

type StoredProgress = NonNullable<StoredState["progress"]>;

interface Written {
  readonly rowCount: number;
  readonly deletedCount: number;
  readonly schemaChanges: ReadonlyArray<SchemaChange>;
}

interface Carry extends Written {
  readonly progress: StoredProgress | undefined;
  readonly tracker: CursorTracker | undefined;
}

interface Claim {
  readonly state: StoredState;
  readonly table: TableSchema | undefined;
  readonly tracker: CursorTracker | undefined;
}

type Closed = Written & { readonly tracker: CursorTracker | undefined } & (
    | { readonly end: "complete"; readonly progress: undefined }
    | { readonly end: "checkpoint"; readonly progress: StoredProgress }
  );

type Transaction = Closed | { readonly end: "taken-over" };

const TAKEN_OVER: Transaction = { end: "taken-over" };

const carryAfter = (carry: Carry, closed: Closed): Carry => ({
  progress: closed.progress,
  tracker: closed.tracker,
  rowCount: carry.rowCount + closed.rowCount,
  deletedCount: carry.deletedCount + closed.deletedCount,
  schemaChanges: [...carry.schemaChanges, ...closed.schemaChanges],
});

interface Operation {
  readonly row: Row;
  readonly deleted: boolean;
}

const lastOperationPerKey = (operations: ReadonlyArray<Operation>, table: TableSchema) => [
  ...new Map(
    operations.map((operation) => [primaryKeyOf(table, operation.row), operation]),
  ).values(),
];

const keyOf = (table: TableSchema, row: Row): Row =>
  Object.fromEntries(
    table.columns
      .filter(({ primaryKey }) => primaryKey)
      .map(({ name }) => [name, row[name] ?? null]),
  );

const sameProgress = (left: StoredProgress | undefined, right: StoredProgress | undefined) =>
  left?.loadId === right?.loadId && left?.position === right?.position;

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

export const pastDeadline = ({ deadlineAt }: LoadContext) =>
  deadlineAt === undefined
    ? Effect.succeed(false)
    : Effect.map(Clock.currentTimeMillis, (now) => now >= deadlineAt);

interface ItemReader<E> {
  readonly next: Effect.Effect<ReadonlyArray<unknown> | undefined, E>;
  readonly unread: (items: ReadonlyArray<unknown>) => void;
}

const itemReader = <E>(pull: Pull.Pull<NonEmptyReadonlyArray<unknown>, E>): ItemReader<E> => {
  let leftover: ReadonlyArray<unknown> = [];

  return {
    next: Effect.suspend(() => {
      const unread = leftover;

      leftover = [];

      return unread.length > 0
        ? Effect.succeed(unread)
        : pull.pipe(Pull.catchDone(() => Effect.undefined));
    }),
    unread: (items: ReadonlyArray<unknown>) => {
      leftover = items;
    },
  };
};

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

  yield* progress.report({ kind: "resource-started", resource: resource.name });

  const hint = yield* client.readState(resource.table).pipe(
    Effect.raceFirst(whenCancelled(context.signal)),
    Effect.flatMap((stored) => decodeState(resource.table, stored)),
  );
  const resumed = context.restart || emptiesTable ? undefined : hint.progress;
  const startedFrom =
    resumed === undefined
      ? makeCursorTracker(resource, storedCursor(hint))?.lastValue
      : resumed.startedFrom;

  const loadTransaction = Effect.fnUntraced(function* <E>(
    transaction: TransactionClient,
    items: ItemReader<E>,
    carry: Carry,
  ) {
    let claimed: Claim | undefined;
    let pending: Array<unknown> = [];
    let pulled = 0;
    let written: Written = { rowCount: 0, deletedCount: 0, schemaChanges: [] };

    if (resource.deleted !== undefined && transaction.delete === undefined) {
      return yield* new DataError({
        resource: resource.name,
        message: `Resource "${resource.name}" marks records as deleted, but destination "${client.destination}" does not support deletes.`,
        hint: "Remove the deleted option, or load into a destination that supports deletes.",
      });
    }

    const remove = transaction.delete;

    const markDeleted = (records: ReadonlyArray<object>) => {
      const { deleted } = resource;

      return deleted === undefined
        ? Effect.succeed<ReadonlyArray<boolean>>([])
        : Effect.try({
            try: () =>
              records.map((record) => {
                const verdict: unknown = deleted(record);

                if (typeof verdict !== "boolean") {
                  throw new TypeError(`it returned ${String(verdict)}, not a boolean`);
                }

                return verdict;
              }),
            catch: (cause) =>
              new DataError({
                resource: resource.name,
                message: `The deleted function of resource "${resource.name}" failed: ${describeCause(cause)}`,
              }),
          });
    };

    const claimTable = Effect.fnUntraced(function* () {
      const current = yield* decodeState(resource.table, yield* transaction.claim(resource.table));

      if (!sameProgress(current.progress, carry.progress)) {
        return yield* new TableTakenOver({ table: resource.table });
      }

      if (emptiesTable && current.schema !== undefined) {
        yield* transaction.truncate(current.schema);
      }

      const claim: Claim = {
        state: current,
        table: current.schema,
        tracker: carry.tracker ?? makeCursorTracker(resource, storedCursor(current), resumed),
      };

      claimed = claim;

      return claim;
    });

    const claim = Effect.suspend(() =>
      claimed === undefined ? claimTable() : Effect.succeed(claimed),
    );

    const flush = Effect.fnUntraced(function* () {
      const batch = pending;

      pending = [];

      const open = yield* claim;
      const records = yield* admitBatch(resource, open.tracker, batch);

      if (records.length === 0) {
        return open;
      }

      const evolution = yield* evolveTable(open.table, resource, records, context.loadId);

      if (evolution.changes.length > 0) {
        yield* transaction.applySchemaChanges(evolution.changes);
      }

      const flags = yield* markDeleted(records);
      const deletedCount = flags.filter(Boolean).length;
      const liveCount = evolution.rows.length - deletedCount;

      if (resource.write === "merge") {
        const survivors = lastOperationPerKey(
          evolution.rows.map((row, index) => ({ row, deleted: flags[index] === true })),
          evolution.table,
        );
        const live = survivors.filter(({ deleted }) => !deleted).map(({ row }) => row);
        const gone = survivors
          .filter(({ deleted }) => deleted)
          .map(({ row }) => keyOf(evolution.table, row));

        if (live.length > 0) {
          yield* transaction.upsert(evolution.table, live);
        }

        if (gone.length > 0 && remove !== undefined) {
          yield* remove(evolution.table, gone);
        }
      } else {
        yield* transaction.insert(evolution.table, evolution.rows);
      }

      const updated: Claim = { ...open, table: evolution.table };

      claimed = updated;
      written = {
        rowCount: written.rowCount + liveCount,
        deletedCount: written.deletedCount + deletedCount,
        schemaChanges: [...written.schemaChanges, ...evolution.changes],
      };

      yield* progress.report({
        kind: "batch-loaded",
        resource: resource.name,
        rows: liveCount,
        totalRows: carry.rowCount + written.rowCount,
        estimatedTotal,
      });

      return updated;
    });

    const writeState = Effect.fnUntraced(function* (
      open: Claim,
      state: Pick<StoredState, "cursor" | "progress">,
    ) {
      yield* transaction.writeState(
        resource.table,
        yield* serializeState(resource.table, { version: 2, schema: open.table, ...state }),
      );
    });

    const checkpoint = Effect.fnUntraced(function* (position: string) {
      const open = yield* flush();
      const reached: StoredProgress = {
        loadId: context.loadId,
        position,
        startedFrom,
        high: open.tracker?.state(),
      };

      yield* writeState(open, { cursor: open.state.cursor, progress: reached });

      const closed: Closed = {
        end: "checkpoint",
        progress: reached,
        tracker: open.tracker,
        ...written,
      };

      return closed;
    });

    for (;;) {
      const chunk = yield* items.next;

      if (chunk === undefined) {
        const open = yield* flush();

        yield* writeState(open, { cursor: open.tracker?.state() });

        const closed: Closed = {
          end: "complete",
          progress: undefined,
          tracker: open.tracker,
          ...written,
        };

        return closed;
      }

      for (const [index, item] of chunk.entries()) {
        const position = positionOf(item);

        if (position === undefined) {
          pending.push(item);
          pulled += 1;

          if (pending.length >= context.batchSize) {
            yield* flush();
          }

          continue;
        }

        if (emptiesTable) {
          continue;
        }

        if (pulled >= context.batchSize || (yield* pastDeadline(context))) {
          items.unread(chunk.slice(index + 1));

          return yield* checkpoint(position);
        }
      }
    }
  });

  const result = (status: "loaded" | "partial", committed: Written): ResourceResult => ({
    status,
    resource: resource.name,
    table: resource.table,
    rowCount: committed.rowCount,
    deletedCount: committed.deletedCount,
    schemaChanges: committed.schemaChanges,
  });

  const loadInTransactions = Effect.fnUntraced(function* () {
    const items = itemReader(
      yield* Stream.toPull(
        extractItems(resource, {
          lastValue: startedFrom,
          resumeFrom: resumed?.position,
          setEstimatedTotal,
        }),
      ),
    );
    let carry: Carry = {
      progress: hint.progress,
      tracker: undefined,
      rowCount: 0,
      deletedCount: 0,
      schemaChanges: [],
    };

    for (;;) {
      const ended = yield* client
        .transaction(context.signal, (transaction) => loadTransaction(transaction, items, carry))
        .pipe(Effect.catchTag("TableTakenOver", () => Effect.succeed(TAKEN_OVER)));

      if (ended.end === "taken-over") {
        return result("partial", carry);
      }

      carry = carryAfter(carry, ended);

      if (ended.end === "complete") {
        return result("loaded", carry);
      }

      yield* progress.report({
        kind: "resource-checkpointed",
        resource: resource.name,
        totalRows: carry.rowCount,
      });

      if (context.signal.aborted) {
        return yield* whenCancelled(context.signal);
      }

      if (yield* pastDeadline(context)) {
        return result("partial", carry);
      }
    }
  });

  const load = yield* Effect.scoped(loadInTransactions());

  yield* progress.report({
    kind: load.status === "loaded" ? "resource-finished" : "resource-partial",
    resource: resource.name,
    totalRows: load.rowCount,
  });

  return load;
});
