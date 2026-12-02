import { Context, Effect, Exit, Layer } from "effect";
import { constVoid } from "effect/Function";

import type {
  Destination,
  DestinationTransaction,
  ResourceScope,
  Row,
  SchemaChange,
} from "../destination.ts";
import { whenCancelled } from "../abort.ts";
import { DestinationError } from "../errors.ts";
import { classifyCause, describeCause } from "../failure.ts";
import type { FailureClassification } from "../failure.ts";
import type { CancelledError } from "../run-error.ts";
import type { TableSchema } from "../schema/types.ts";

const untilSettled = <A>(run: (signal: AbortSignal) => Promise<A>) =>
  Effect.callback<A, unknown>((resume, signal) => {
    const pending = new Promise<A>((resolve) => {
      resolve(run(signal));
    });

    pending.then(
      (value) => {
        resume(Effect.succeed(value));
      },
      (error: unknown) => {
        resume(Effect.fail(error));
      },
    );

    return Effect.promise(() => pending.then(constVoid, constVoid));
  });

const destinationError = (destination: Destination, operation: string, cause: unknown) => {
  const classified = (classification: FailureClassification) =>
    new DestinationError({
      destination: destination.name,
      operation,
      message: `${destination.name} failed to ${operation}: ${describeCause(cause)}`,
      ...classification,
      cause,
    });

  return Effect.try({
    try: () => classified(destination.classify?.(cause) ?? classifyCause(cause)),
    catch: describeCause,
  }).pipe(
    Effect.tapError((reason) =>
      Effect.logWarning("classify threw; the default classification applies", reason),
    ),
    Effect.orElseSucceed(() => classified(classifyCause(cause))),
  );
};

const callDestination = <A>(
  destination: Destination,
  operation: string,
  run: (signal: AbortSignal) => Promise<A>,
) =>
  untilSettled(run).pipe(
    Effect.catch((error) =>
      Effect.flatMap(destinationError(destination, operation, error), Effect.fail),
    ),
    Effect.withSpan(`DestinationClient.${operation}`),
  );

export interface TransactionClient {
  readonly lockResource: (scope: ResourceScope) => Effect.Effect<void, DestinationError>;
  readonly lockState: (pipeline: string) => Effect.Effect<void, DestinationError>;
  readonly readState: (pipeline: string) => Effect.Effect<string | undefined, DestinationError>;
  readonly applySchemaChanges: (
    changes: ReadonlyArray<SchemaChange>,
  ) => Effect.Effect<void, DestinationError>;
  readonly truncate: (table: TableSchema) => Effect.Effect<void, DestinationError>;
  readonly insert: (
    table: TableSchema,
    rows: ReadonlyArray<Row>,
  ) => Effect.Effect<void, DestinationError>;
  readonly upsert: (
    table: TableSchema,
    rows: ReadonlyArray<Row>,
  ) => Effect.Effect<void, DestinationError>;
  readonly writeState: (pipeline: string, state: string) => Effect.Effect<void, DestinationError>;
}

interface CancellableRun {
  readonly pipeline: string;
  readonly signal: AbortSignal;
}

export class DestinationClient extends Context.Service<
  DestinationClient,
  {
    readonly readState: (pipeline: string) => Effect.Effect<string | undefined, DestinationError>;
    readonly transaction: <A, E, R>(
      run: CancellableRun,
      work: (transaction: TransactionClient) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | DestinationError | CancelledError, R>;
  }
>()("@datatap/core/engine/DestinationClient") {
  static readonly layer = (destination: Destination) =>
    Layer.effect(
      DestinationClient,
      Effect.gen(function* () {
        const connection = yield* Effect.acquireRelease(
          callDestination(destination, "connect", () => destination.connect()),
          (open) =>
            callDestination(destination, "close", () => open.close()).pipe(
              Effect.ignore({ log: "Warn", message: "Closing the destination failed" }),
            ),
        );

        const wrap = (transaction: DestinationTransaction): TransactionClient => ({
          lockResource: (scope) =>
            callDestination(destination, "lock a resource", (signal) =>
              transaction.lockResource(scope, signal),
            ),
          lockState: (pipeline) =>
            callDestination(destination, "lock state", (signal) =>
              transaction.lockState(pipeline, signal),
            ),
          readState: (pipeline) =>
            callDestination(destination, "read state", () => transaction.readState(pipeline)),
          applySchemaChanges: (changes) =>
            callDestination(destination, "apply schema changes", () =>
              transaction.applySchemaChanges(changes),
            ),
          truncate: (table) =>
            callDestination(destination, "truncate a table", () => transaction.truncate(table)),
          insert: (table, rows) =>
            callDestination(destination, "insert rows", () => transaction.insert(table, rows)),
          upsert: (table, rows) =>
            callDestination(destination, "upsert rows", () => transaction.upsert(table, rows)),
          writeState: (pipeline, state) =>
            callDestination(destination, "write state", () =>
              transaction.writeState(pipeline, state),
            ),
        });

        const transaction = <A, E, R>(
          run: CancellableRun,
          work: (client: TransactionClient) => Effect.Effect<A, E, R>,
        ) => {
          const cancelled = whenCancelled(run.pipeline, run.signal);
          const commit = (open: DestinationTransaction) =>
            callDestination(destination, "commit", () => open.commit(run.signal)).pipe(
              Effect.catchIf(
                () => run.signal.aborted,
                () => cancelled,
              ),
            );

          return Effect.acquireUseRelease(
            callDestination(destination, "begin a transaction", () => connection.begin()),
            (open) =>
              work(wrap(open)).pipe(
                Effect.raceFirst(cancelled),
                Effect.tap(() => commit(open)),
              ),
            (open, exit) =>
              Exit.isSuccess(exit)
                ? Effect.void
                : callDestination(destination, "roll back", () => open.rollback()).pipe(
                    Effect.ignore({
                      log: "Warn",
                      message: "Rolling back the transaction failed",
                    }),
                  ),
          );
        };

        return DestinationClient.of({
          readState: (pipeline) =>
            callDestination(destination, "read state", (signal) =>
              connection.readState(pipeline, signal),
            ),
          transaction,
        });
      }),
    );
}
