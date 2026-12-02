import { DriverError } from "@datatap/core/internal";
import { describe, expect, it } from "@effect/vitest";
import { Clock, Effect, Exit, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";

import { retryWhileBusy } from "./busy.ts";

const busy = (errcode: number) =>
  new DriverError({ cause: Object.assign(new Error("database is locked"), { errcode }) });

const Timeout = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3000 }));

const Extended = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }));

const busyUntil = (readyAt: number, errcode = 5) => {
  const attemptedAt: Array<number> = [];
  const operation = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;

    attemptedAt.push(now);

    if (now < readyAt) {
      return yield* busy(errcode);
    }

    return now;
  });

  return { attemptedAt, operation };
};

describe("retryWhileBusy", () => {
  it.effect.prop(
    "makes its last attempt exactly when the timeout is up, then fails with the busy error",
    [Timeout],
    ([timeoutMs]) =>
      Effect.gen(function* () {
        const { attemptedAt, operation } = busyUntil(Number.POSITIVE_INFINITY);
        const fiber = yield* Effect.forkChild(Effect.exit(retryWhileBusy(timeoutMs)(operation)));

        yield* TestClock.adjust(timeoutMs);
        const exit = yield* Fiber.join(fiber);

        expect(Exit.isFailure(exit)).toBe(true);
        expect(attemptedAt[0]).toBe(0);
        expect(attemptedAt.at(-1)).toBe(timeoutMs);
        expect(attemptedAt).toStrictEqual(attemptedAt.toSorted((left, right) => left - right));
        expect(yield* Clock.currentTimeMillis).toBe(timeoutMs);
      }),
  );

  it.effect("does not wait at all when the timeout is zero", () =>
    Effect.gen(function* () {
      const { attemptedAt, operation } = busyUntil(Number.POSITIVE_INFINITY);
      const error = yield* Effect.flip(retryWhileBusy(0)(operation));

      expect(attemptedAt).toStrictEqual([0]);
      expect(error.cause).toMatchObject({ errcode: 5 });
    }),
  );

  it.effect.prop(
    "succeeds when the lock frees before the timeout and fails when it frees after",
    [Timeout, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3000 }))],
    ([timeoutMs, freedAt]) =>
      Effect.gen(function* () {
        const { operation } = busyUntil(freedAt);
        const fiber = yield* Effect.forkChild(Effect.exit(retryWhileBusy(timeoutMs)(operation)));

        yield* TestClock.adjust(timeoutMs);
        const exit = yield* Fiber.join(fiber);

        expect(Exit.isSuccess(exit)).toBe(freedAt <= timeoutMs);
      }),
  );

  it.effect.prop(
    "never waits longer between attempts than the longest delay",
    [Timeout],
    ([timeoutMs]) =>
      Effect.gen(function* () {
        const { attemptedAt, operation } = busyUntil(Number.POSITIVE_INFINITY);
        const fiber = yield* Effect.forkChild(Effect.exit(retryWhileBusy(timeoutMs)(operation)));

        yield* TestClock.adjust(timeoutMs);
        yield* Fiber.join(fiber);

        const gaps = attemptedAt.slice(1).map((at, index) => at - (attemptedAt[index] ?? 0));

        expect(Math.max(...gaps, 0)).toBeLessThanOrEqual(100);
        expect(gaps.every((gap) => gap > 0)).toBe(true);
      }),
  );

  it.effect.prop(
    "backs off instead of retrying at a fixed rate",
    [Schema.Int.check(Schema.isBetween({ minimum: 2000, maximum: 3000 }))],
    ([timeoutMs]) =>
      Effect.gen(function* () {
        const { attemptedAt, operation } = busyUntil(Number.POSITIVE_INFINITY);
        const fiber = yield* Effect.forkChild(Effect.exit(retryWhileBusy(timeoutMs)(operation)));

        yield* TestClock.adjust(timeoutMs);
        yield* Fiber.join(fiber);

        expect(attemptedAt.slice(0, 5)).toStrictEqual([0, 5, 15, 35, 75]);
        expect(attemptedAt.length).toBeLessThan(timeoutMs / 50);
      }),
  );

  it.effect.prop(
    "fails at once, without waiting, when the error is not a busy database",
    [Timeout, Extended],
    ([timeoutMs, extended]) =>
      Effect.gen(function* () {
        const attempts: Array<number> = [];
        const error = yield* Effect.flip(
          retryWhileBusy(timeoutMs)(
            Effect.suspend(() => {
              attempts.push(attempts.length);

              return Effect.fail(
                new DriverError({
                  cause: Object.assign(new Error("constraint failed"), {
                    errcode: extended * 256 + 19,
                  }),
                }),
              );
            }),
          ),
        );

        expect(attempts).toStrictEqual([0]);
        expect(error.cause).toMatchObject({ message: "constraint failed" });
        expect(yield* Clock.currentTimeMillis).toBe(0);
      }),
  );

  it.effect.prop(
    "retries a busy error whatever extended code it carries",
    [Extended],
    ([extended]) =>
      Effect.gen(function* () {
        const { attemptedAt, operation } = busyUntil(10, extended * 256 + 5);
        const fiber = yield* Effect.forkChild(Effect.exit(retryWhileBusy(1000)(operation)));

        yield* TestClock.adjust(1000);

        expect(Exit.isSuccess(yield* Fiber.join(fiber))).toBe(true);
        expect(attemptedAt).toStrictEqual([0, 5, 15]);
      }),
  );
});
