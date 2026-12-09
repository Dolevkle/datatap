import { datatap, memory, RunError } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { HttpResponse } from "msw/http";

import { dataAt } from "./connection.test-utils.ts";
import { bearer, graphql } from "./index.ts";
import {
  API,
  ISSUES_QUERY,
  Scenario,
  failed,
  idsOf,
  issuesOf,
  serve,
  throttled,
} from "./graphql.test-utils.ts";
import type { Seen } from "./graphql.test-utils.ts";
import { listenDuringTests } from "./msw.test-utils.ts";

listenDuringTests();

const Range = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const NO_AFTER = "query ($since: String) { repository { issues(first: 3) { nodes { id } } } }";

const run = (scenario: Scenario, query: string, retries: number) => {
  const destination = memory();
  const issues = graphql({
    url: API,
    auth: bearer("tok"),
    retry: { maxRetries: retries, baseDelayMs: 0 },
  }).resource("issues", { query, dataPath: scenario.dataPath });

  return {
    destination,
    outcome: datatap({ destination })
      .run(issues)
      .then(
        () => undefined,
        (error: unknown) => error,
      ),
  };
};

const runError = (error: unknown) => {
  expect(error).toBeInstanceOf(RunError);

  return error instanceof RunError ? error : undefined;
};

describe("a graphql resource whose server answers 200 with errors", () => {
  it.effect.prop(
    "retries a throttled page and loads every record once",
    [
      Scenario,
      Schema.Array(Schema.Tuple([Range(0, 8), Schema.Literals(["code", "header"])])).check(
        Schema.isMaxLength(3),
      ),
    ],
    ([scenario, throttles]) =>
      Effect.promise(async () => {
        const seen: Array<Seen> = [];
        const at = new Map(throttles);
        const pages = Math.max(1, Math.ceil(scenario.titles.length / scenario.pageSize));
        const hits = [...at.keys()]
          .toSorted((left, right) => left - right)
          .reduce((count, number) => (number < pages + count ? count + 1 : count), 0);

        serve(
          scenario,
          seen,
          () => 0,
          (number) => {
            const kind = at.get(number);

            return kind === undefined ? undefined : throttled(kind);
          },
        );

        const { destination, outcome } = run(scenario, ISSUES_QUERY, 5);

        expect(await outcome).toBeUndefined();
        expect({ ids: idsOf(destination), requests: seen.length }).toStrictEqual({
          ids: issuesOf(scenario.titles).map(({ id }) => id),
          requests: pages + hits,
        });

        const retried = [...at.keys()].filter((number) => number < seen.length - 1);

        expect(retried.map((number) => seen[number + 1]?.variables)).toStrictEqual(
          retried.map((number) => seen[number]?.variables),
        );
      }),
    { arbitrary: { runs: 40 } },
  );

  it.effect.prop(
    "fails the run as a data error on the first page with an errors list, even beside data, sends no second request and stores nothing from that page",
    [Scenario, Range(1, 4), Schema.Array(Schema.String).check(Schema.isBetweenLength(1, 3))],
    ([scenario, failAt, messages]) =>
      Effect.promise(async () => {
        const seen: Array<Seen> = [];
        const pages = Math.max(1, Math.ceil(scenario.titles.length / scenario.pageSize));
        const at = Math.min(failAt, pages);

        serve(
          scenario,
          seen,
          () => 0,
          (number) => (number === at - 1 ? failed(messages) : undefined),
        );

        const { destination, outcome } = run(scenario, ISSUES_QUERY, 3);
        const error = runError(await outcome);

        expect({
          kind: error?.kind,
          retryable: error?.retryable,
          hint: error?.hint?.includes("query"),
          requests: seen.length,
          ids: idsOf(destination).filter((id) => Number(id) > (at - 1) * scenario.pageSize),
        }).toStrictEqual({
          kind: "data",
          retryable: false,
          hint: true,
          requests: at,
          ids: [],
        });
      }),
    { arbitrary: { runs: 40 } },
  );

  it.effect.prop(
    "fails as a data error before a second request when the connection has no pageInfo",
    [Scenario],
    ([scenario]) =>
      Effect.promise(async () => {
        const seen: Array<Seen> = [];

        serve(
          scenario,
          seen,
          () => 0,
          () => HttpResponse.json(dataAt(scenario.dataPath, { nodes: [{ id: 1 }] })),
        );

        const { outcome } = run(scenario, ISSUES_QUERY, 3);
        const error = runError(await outcome);

        expect({
          kind: error?.kind,
          mentionsPageInfo: error?.message.includes("pageInfo { hasNextPage endCursor }"),
          requests: seen.length,
        }).toStrictEqual({ kind: "data", mentionsPageInfo: true, requests: 1 });
      }),
    { arbitrary: { runs: 10 } },
  );

  it.effect.prop(
    "fails as a data error before a second request when there are more pages but the query does not declare $after",
    [Scenario],
    ([scenario]) =>
      Effect.promise(async () => {
        const seen: Array<Seen> = [];

        serve(
          scenario,
          seen,
          () => 0,
          () =>
            HttpResponse.json(
              dataAt(scenario.dataPath, {
                nodes: [{ id: 1 }],
                pageInfo: { hasNextPage: true, endCursor: "next" },
              }),
            ),
        );

        const { outcome } = run(scenario, NO_AFTER, 3);
        const error = runError(await outcome);

        expect({
          kind: error?.kind,
          mentionsAfter: error?.message.includes("$after"),
          requests: seen.length,
        }).toStrictEqual({ kind: "data", mentionsAfter: true, requests: 1 });
      }),
    { arbitrary: { runs: 10 } },
  );

  it.effect.prop(
    "fails as a data error when the server returns the same endCursor again",
    [Scenario],
    ([scenario]) =>
      Effect.promise(async () => {
        const seen: Array<Seen> = [];

        serve(
          scenario,
          seen,
          () => 0,
          () =>
            HttpResponse.json(
              dataAt(scenario.dataPath, {
                nodes: [{ id: 1 }],
                pageInfo: { hasNextPage: true, endCursor: "stuck" },
              }),
            ),
        );

        const { outcome } = run(scenario, ISSUES_QUERY, 3);
        const error = runError(await outcome);

        expect({ kind: error?.kind, requests: seen.length }).toStrictEqual({
          kind: "data",
          requests: 2,
        });
      }),
    { arbitrary: { runs: 10 } },
  );
});

const Token = Schema.Union([
  Schema.String.check(Schema.isPattern(/^Z[\w"\\%+/=.~-]{11,40}$/)),
  Schema.String.check(Schema.isPattern(/^Z\w{10,30}\\$/)),
]);

const spellingsOf = (value: string) => [
  value,
  JSON.stringify(value).slice(1, -1),
  encodeURIComponent(value),
];

describe("an error message built from the server's errors", () => {
  it.effect.prop(
    "never contains the bearer token, wherever the server echoes it",
    [Scenario, Token, Range(0, 260), Schema.Literals(["raw", "bearer", "json"])],
    ([scenario, token, padding, format]) =>
      Effect.promise(async () => {
        const echo =
          format === "raw"
            ? token
            : format === "bearer"
              ? `Authorization: Bearer ${token}`
              : JSON.stringify({ token });
        const message = `${".".repeat(padding)}${echo}`;
        const destination = memory();
        const issues = graphql({
          url: API,
          auth: bearer(token),
          retry: { maxRetries: 0 },
        }).resource("issues", { query: ISSUES_QUERY, dataPath: scenario.dataPath });

        serve(
          scenario,
          [],
          () => 0,
          () => failed([message]),
        );

        const error = runError(
          await datatap({ destination })
            .run(issues)
            .then(
              () => undefined,
              (error_: unknown) => error_,
            ),
        );
        const text = JSON.stringify([error?.message, error?.hint, error?.cause]);

        expect(spellingsOf(token).filter((spelling) => text.includes(spelling))).toStrictEqual([]);
      }),
    { arbitrary: { runs: 60 } },
  );
});
