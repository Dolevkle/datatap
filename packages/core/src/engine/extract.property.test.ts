import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema, Stream } from "effect";

import { resource } from "../resource.ts";
import { extractItems } from "./extract.ts";

const SetupFailure = Schema.Struct({
  stage: Schema.Literals(["load", "iterator"]),
  detail: Schema.String.check(Schema.isMinLength(1)),
});

describe("extractItems setup failure cleanup", () => {
  it.effect.prop(
    "aborts the resource signal when load or iterator creation throws synchronously",
    [SetupFailure],
    ([{ stage, detail }]) =>
      Effect.gen(function* () {
        let captured: AbortSignal | undefined;
        const broken = resource("broken", {
          load({ signal }) {
            captured = signal;

            if (stage === "load") {
              throw new Error(detail);
            }

            return {
              [Symbol.asyncIterator]() {
                throw new Error(detail);
              },
            };
          },
        });

        const exit = yield* Stream.runDrain(
          extractItems(broken, {
            lastValue: undefined,
            resumeFrom: undefined,
            setEstimatedTotal: () => undefined,
          }),
        ).pipe(Effect.exit);

        expect(exit._tag).toBe("Failure");
        expect(captured?.aborted).toBe(true);
      }),
    { arbitrary: { runs: 50 } },
  );
});
