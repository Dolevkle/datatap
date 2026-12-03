import { datatap, memory, RunError } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { Effect, Schema } from "effect";
import { http, HttpResponse } from "msw/http";

import { listenDuringTests, server } from "./msw.test-utils.ts";
import { rest } from "./rest.ts";

listenDuringTests();

const API = "https://api.example.com";

const Stars = Schema.Literals(["3", "12", "many", 3, "absent"]);

const Scenario = Schema.Struct({
  records: Schema.Array(
    Schema.Struct({
      id: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 9 })),
      stars: Stars,
    }),
  ).check(Schema.isMaxLength(4)),
  validator: Schema.Literals(["fields", "fields and a record check", "a validator that throws"]),
});

type Scenario = typeof Scenario.Type;

interface Repo {
  readonly id: number;
  readonly stars: number;
}

const FIELDS = Schema.Struct({ id: Schema.Finite, stars: Schema.FiniteFromString });

const RECORD_CHECK = "id must be at most 5";

const THROWN = "The validator crashed.";

const VALIDATORS: Readonly<Record<Scenario["validator"], StandardSchemaV1<unknown, Repo>>> = {
  fields: Schema.toStandardSchemaV1(FIELDS),
  "fields and a record check": Schema.toStandardSchemaV1(
    FIELDS.check(Schema.makeFilter((repo) => (repo.id <= 5 ? undefined : RECORD_CHECK))),
  ),
  "a validator that throws": {
    "~standard": {
      version: 1,
      vendor: "test",
      validate: () => {
        throw new Error(THROWN);
      },
    },
  },
};

const isNumeric = (stars: Scenario["records"][number]["stars"]) => stars === "3" || stars === "12";

const expectedProblem = ({ records, validator }: Scenario) => {
  if (validator === "a validator that throws") {
    return records.length === 0 ? undefined : THROWN;
  }

  for (const record of records) {
    if (!isNumeric(record.stars)) {
      return "the stars field";
    }

    if (validator === "fields and a record check" && record.id > 5) {
      return RECORD_CHECK;
    }
  }

  return undefined;
};

const problemOf = (message: string) => {
  const detail = message.split("does not match its schema: ")[1] ?? message;

  return detail.startsWith("stars: ") ? "the stars field" : detail;
};

describe("a REST resource with a schema", () => {
  it.effect.prop(
    "stores every record as the schema decodes it, or fails as data naming the first problem: the field path, the record check, or the thrown message",
    [Scenario],
    ([scenario]) =>
      Effect.promise(async () => {
        server.resetHandlers(
          http.get(`${API}/repos`, () =>
            HttpResponse.json(
              scenario.records.map(({ id, stars }) =>
                stars === "absent" ? { id } : { id, stars },
              ),
            ),
          ),
        );

        const destination = memory();
        const outcome = await datatap({ destination })
          .run(
            rest({ baseUrl: API, retry: { maxRetries: 0 } }).resource("repos", {
              schema: VALIDATORS[scenario.validator],
            }),
          )
          .then(
            () => ({
              stored:
                scenario.records.length === 0
                  ? []
                  : destination.rows("repos").map((row) => [row["id"], row["stars"]]),
            }),
            (error: unknown) =>
              error instanceof RunError
                ? {
                    kind: error.kind,
                    retryable: error.retryable,
                    problem: problemOf(error.message),
                  }
                : { thrown: String(error) },
          );
        const problem = expectedProblem(scenario);

        expect(outcome).toStrictEqual(
          problem === undefined
            ? { stored: scenario.records.map(({ id, stars }) => [id, Number(stars)]) }
            : { kind: "data", retryable: false, problem },
        );
      }),
    { arbitrary: { runs: 200 } },
  );
});
