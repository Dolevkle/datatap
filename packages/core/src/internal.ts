import { Cause, Effect, Exit, Schema, Scope } from "effect";

import type { Destination, ResourceScope, Row, SchemaChange } from "./destination.ts";
import type { FailureClassification } from "./failure.ts";
import type { TableSchema } from "./schema/types.ts";

export class DriverError extends Schema.TaggedError<
  DriverError,
  { readonly brand: unique symbol }
>()("DriverError", { cause: Schema.Defect() }) {}

export const attempt = <A>(run: () => A) =>
  Effect.try({ try: run, catch: (cause) => new DriverError({ cause }) });

export const attemptPromise = <A>(run: () => PromiseLike<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new DriverError({ cause }) });

type Operation<A> = Effect.Effect<A, DriverError>;

export interface EffectTransaction {
  readonly lockResource: (scope: ResourceScope) => Operation<void>;
  readonly lockState: (pipeline: string) => Operation<void>;
  readonly readState: (pipeline: string) => Operation<string | undefined>;
  readonly applySchemaChanges: (changes: ReadonlyArray<SchemaChange>) => Operation<void>;
  readonly truncate: (table: TableSchema) => Operation<void>;
  readonly insert: (table: TableSchema, rows: ReadonlyArray<Row>) => Operation<void>;
  readonly upsert: (table: TableSchema, rows: ReadonlyArray<Row>) => Operation<void>;
  readonly writeState: (pipeline: string, state: string) => Operation<void>;
  readonly commit: Operation<void>;
  readonly rollback: Operation<void>;
}

export interface EffectConnection {
  readonly readState: (pipeline: string) => Operation<string | undefined>;
  readonly begin: Operation<EffectTransaction>;
}

const run = <A>(operation: Operation<A>) =>
  Effect.runPromise(operation.pipe(Effect.mapError(({ cause }) => cause)));

const untilAborted = async <A>(
  waitingFor: string,
  operation: Operation<A>,
  signal: AbortSignal,
  options: { readonly uninterruptible: boolean } = { uninterruptible: false },
) => {
  const exit = await Effect.runPromiseExit(operation, { signal, ...options });

  return run(
    Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
      ? new DriverError({
          cause: new Error(`Cancelled while waiting ${waitingFor}.`, { cause: signal.reason }),
        })
      : exit,
  );
};

export const fromEffect = (
  name: string,
  connect: Effect.Effect<EffectConnection, DriverError, Scope.Scope>,
  classify?: (error: unknown) => FailureClassification | undefined,
): Destination => ({
  name,
  classify,
  connect: async () => {
    const scope = Scope.makeUnsafe();
    const connection = await run(
      Scope.provide(scope)(connect).pipe(
        Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
      ),
    );

    return {
      readState: (pipeline, signal) =>
        untilAborted("to read state", connection.readState(pipeline), signal),
      begin: async () => {
        const transaction = await run(connection.begin);

        return {
          lockResource: (resource, signal) =>
            untilAborted("for a lock", transaction.lockResource(resource), signal),
          lockState: (pipeline, signal) =>
            untilAborted("for a lock", transaction.lockState(pipeline), signal),
          readState: (pipeline) => run(transaction.readState(pipeline)),
          applySchemaChanges: (changes) => run(transaction.applySchemaChanges(changes)),
          truncate: (table) => run(transaction.truncate(table)),
          insert: (table, rows) => run(transaction.insert(table, rows)),
          upsert: (table, rows) => run(transaction.upsert(table, rows)),
          writeState: (pipeline, state) => run(transaction.writeState(pipeline, state)),
          commit: (signal) =>
            untilAborted("to commit", transaction.commit, signal, { uninterruptible: true }),
          rollback: () => run(transaction.rollback),
        };
      },
      close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
    };
  },
});
