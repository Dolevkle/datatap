import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { datatap } from "./datatap.ts";
import { memory } from "./memory.ts";
import { intBetween } from "./property.test-utils.ts";
import { resource } from "./resource.ts";
import type { LoadResult } from "./engine/run.ts";
import { RunError } from "./run-error.ts";

const Scenario = Schema.Struct({
  picks: Schema.Array(intBetween(0, 2)).check(Schema.isMinLength(1), Schema.isMaxLength(6)),
  failAt: Schema.UndefinedOr(intBetween(0, 5)),
  failure: Schema.Literals(["throws", "invalid-record"]),
  abortedBefore: Schema.Boolean,
});

type Scenario = typeof Scenario.Type;

const NAMES = ["a", "b", "c"] as const;

function* recordsAt(position: number, scenario: Scenario) {
  if (position !== scenario.failAt) {
    yield { id: position };

    return;
  }

  if (scenario.failure === "throws") {
    throw new Error(`The source failed at position ${position}.`);
  }

  yield { id: position, _datatap_load_id: "taken" };
}

const expectedOutcome = (scenario: Scenario) => {
  const failAt =
    scenario.failAt !== undefined && scenario.failAt < scenario.picks.length
      ? scenario.failAt
      : undefined;
  const statusAt = (position: number) => {
    if (scenario.abortedBefore || (failAt !== undefined && position > failAt)) {
      return "skipped";
    }

    return position === failAt ? "failed" : "loaded";
  };
  const resources = scenario.picks.map((pick, position) => ({
    resource: NAMES[pick] ?? "",
    status: statusAt(position),
  }));

  if (scenario.abortedBefore) {
    return { cause: "CancelledError", resources };
  }

  if (failAt === undefined) {
    return { cause: "none", resources };
  }

  return { cause: scenario.failure === "throws" ? "ExtractError" : "DataError", resources };
};

const positions = (
  outcomes: ReadonlyArray<{ readonly resource: string; readonly status: string }>,
) => outcomes.map(({ resource, status }) => ({ resource, status }));

const outcomeOf = (run: Promise<LoadResult>) =>
  run.then(
    (result) => ({ cause: "none", resources: positions(result.resources) }),
    (error: unknown) =>
      error instanceof RunError
        ? { cause: error.cause._tag, resources: positions(error.resources) }
        : { cause: String(error), resources: [] },
  );

describe("the outcome of a run", () => {
  it.effect.prop(
    "lists each position as loaded before a failure, failed at it and skipped after it, however often a resource repeats",
    [Scenario],
    ([scenario]) =>
      Effect.promise(async () => {
        let calls = 0;
        const resources = NAMES.map((name) =>
          resource(name, {
            load: () => {
              const position = calls;

              calls += 1;

              return recordsAt(position, scenario);
            },
          }),
        );
        const controller = new AbortController();

        if (scenario.abortedBefore) {
          controller.abort();
        }

        const outcome = await outcomeOf(
          datatap({ destination: memory() }).run(
            scenario.picks.flatMap((pick) => resources.slice(pick, pick + 1)),
            { signal: controller.signal },
          ),
        );

        expect(outcome).toStrictEqual(expectedOutcome(scenario));
      }),
    { arbitrary: { runs: 300, size: 30 } },
  );
});
