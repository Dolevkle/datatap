import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import type { Destination } from "./destination.ts";
import { FailureKind, isRetryableKind } from "./failure.ts";
import { memory } from "./memory.ts";
import { createPipeline } from "./pipeline.ts";
import { defineResource } from "./resource.ts";
import { RunError } from "./run-error.ts";

const Classification = Schema.Struct({
  kind: FailureKind,
  hint: Schema.optionalKey(Schema.String),
});

const rows = defineResource({ name: "rows", load: () => [{ id: 1 }] });

const failureOf = (destination: Destination) =>
  Effect.promise(() =>
    createPipeline({ name: "classified", destination })
      .run(rows)
      .then(
        () => undefined,
        (error: unknown) => error,
      ),
  ).pipe(
    Effect.filterOrElse(
      (error) => error instanceof RunError,
      (error) => Effect.die(error),
    ),
  );

const refusing = (cause: Error, classify: Destination["classify"]): Destination => ({
  name: "refusing",
  connect: () => Promise.reject(cause),
  classify,
});

describe("a destination that classifies its own failures", () => {
  it.effect.prop(
    "reports the kind and hint it returns, whatever the driver error carries",
    [Classification, FailureKind, Schema.String],
    ([classification, ownKind, ownHint]) =>
      Effect.gen(function* () {
        const error = yield* failureOf(
          refusing(Object.assign(new Error("refused"), { kind: ownKind, hint: ownHint }), () => ({
            ...classification,
          })),
        );

        expect(error.cause).toMatchObject({ _tag: "DestinationError", operation: "connect" });
        expect([error.kind, error.retryable, error.hint]).toStrictEqual([
          classification.kind,
          isRetryableKind(classification.kind),
          classification.hint,
        ]);
      }),
  );

  it.effect.prop(
    "keeps the driver's own error as the cause",
    [Classification],
    ([classification]) =>
      Effect.gen(function* () {
        const driverError = new Error("refused");
        const error = yield* failureOf(refusing(driverError, () => classification));

        expect(error.cause.cause).toBe(driverError);
      }),
  );

  it.effect.prop(
    "falls back to the kind and hint on the thrown value when it returns undefined",
    [FailureKind, Schema.String],
    ([kind, hint]) =>
      Effect.gen(function* () {
        const error = yield* failureOf(
          refusing(Object.assign(new Error("refused"), { kind, hint }), () => undefined),
        );

        expect([error.kind, error.retryable, error.hint]).toStrictEqual([
          kind,
          isRetryableKind(kind),
          hint,
        ]);
      }),
  );

  it.effect("falls back to unknown when it returns undefined and the error says nothing", () =>
    Effect.gen(function* () {
      const error = yield* failureOf(refusing(new Error("refused"), () => undefined));

      expect([error.kind, error.retryable, error.hint]).toStrictEqual([
        "unknown",
        false,
        undefined,
      ]);
    }),
  );

  it.effect.prop(
    "falls back to the kind and hint on the thrown value, keeping the driver error, when it throws",
    [FailureKind, Schema.String, Schema.String],
    ([kind, hint, bug]) =>
      Effect.gen(function* () {
        const driverError = Object.assign(new Error("refused"), { kind, hint });
        const error = yield* failureOf(
          refusing(driverError, () => {
            throw new Error(bug);
          }),
        );

        expect(error.cause).toMatchObject({ _tag: "DestinationError", operation: "connect" });
        expect(error.cause.cause).toBe(driverError);
        expect([error.kind, error.retryable, error.hint]).toStrictEqual([
          kind,
          isRetryableKind(kind),
          hint,
        ]);
      }),
  );

  it.effect.prop(
    "classifies failures of every operation, not only connect",
    [Classification],
    ([classification]) =>
      Effect.gen(function* () {
        const inner = memory();
        const destination: Destination = {
          name: "flaky",
          classify: () => classification,
          connect: async () => {
            const connection = await inner.connect();

            return {
              ...connection,
              begin: async () => ({
                ...(await connection.begin()),
                insert: () => Promise.reject(new Error("write failed")),
              }),
            };
          },
        };
        const error = yield* failureOf(destination);

        expect(error.cause).toMatchObject({ _tag: "DestinationError", operation: "insert rows" });
        expect(error.kind).toBe(classification.kind);
        expect(error.hint).toBe(classification.hint);
      }),
  );
});
