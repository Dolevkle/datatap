import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Schema, Scope } from "effect";

import { memoryDatabase } from "./duckdb.test-utils.ts";
import { locksOf } from "./locks.ts";

describe("the DuckDB lock registry", () => {
  it.effect.prop(
    "shares one file's locks while any connection on it is open, and forgets them once the last one closes",
    [Schema.String],
    ([file]) =>
      Effect.gen(function* () {
        const { instance } = yield* memoryDatabase;
        const first = yield* Scope.make();
        const second = yield* Scope.make();
        const firstLocks = yield* Scope.provide(first)(locksOf(instance, file));
        const secondLocks = yield* Scope.provide(second)(locksOf(instance, file));

        yield* Scope.close(first, Exit.void);

        const third = yield* Scope.make();
        const thirdLocks = yield* Scope.provide(third)(locksOf(instance, file));

        yield* Scope.close(second, Exit.void);
        yield* Scope.close(third, Exit.void);

        const afterAll = yield* Effect.scoped(locksOf(instance, file));

        expect({
          sharedWhileOpen: secondLocks === firstLocks && thirdLocks === firstLocks,
          forgottenAfterLast: afterAll === firstLocks,
        }).toStrictEqual({ sharedWhileOpen: true, forgottenAfterLast: false });
      }),
    { arbitrary: { runs: 60 } },
  );
});
