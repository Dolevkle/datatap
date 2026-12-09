import { datatap, memory, RunError } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { HttpResponse } from "msw/http";

import { dataAt } from "./connection.test-utils.ts";
import { graphql } from "./index.ts";
import { API, ISSUES_QUERY, Scenario, serve } from "./graphql.test-utils.ts";
import type { Seen } from "./graphql.test-utils.ts";
import { listenDuringTests } from "./msw.test-utils.ts";

listenDuringTests();

const Count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1000 }));

const issuesAt = (scenario: Scenario) =>
  graphql({ url: API, retry: { maxRetries: 0 } }).resource("issues", {
    query: ISSUES_QUERY,
    dataPath: scenario.dataPath,
  });

describe("a graphql resource with a nested connection", () => {
  it.effect.prop(
    "fails the run as a data error that names the nested connection, before a second request, and stores nothing",
    [Scenario, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 })), Schema.Boolean],
    ([scenario, at, edges]) =>
      Effect.promise(async () => {
        const seen: Array<Seen> = [];
        const destination = memory();
        const nodes = [0, 1, 2].map((id) => ({
          id,
          comments: { nodes: [], pageInfo: { hasNextPage: id === at } },
        }));

        serve(
          scenario,
          seen,
          () => 0,
          () =>
            HttpResponse.json(
              dataAt(
                scenario.dataPath,
                edges
                  ? {
                      edges: nodes.map((node) => ({ node })),
                      pageInfo: { hasNextPage: true, endCursor: "x" },
                    }
                  : { nodes, pageInfo: { hasNextPage: true, endCursor: "x" } },
              ),
            ),
        );

        const error = await datatap({ destination })
          .run(issuesAt(scenario))
          .then(
            () => undefined,
            (error_: unknown) => error_,
          );
        const path = `data.${scenario.dataPath}.${edges ? `edges[${at}].node` : `nodes[${at}]`}.comments`;

        expect(error).toBeInstanceOf(RunError);
        expect({
          kind: error instanceof RunError ? error.kind : undefined,
          named:
            error instanceof RunError ? error.message.includes(`${path} has more pages`) : false,
          requests: seen.length,
          tables: destination.tables(),
        }).toStrictEqual({ kind: "data", named: true, requests: 1, tables: [] });
      }),
    { arbitrary: { runs: 20 } },
  );
});

describe("a graphql resource whose connection selects totalCount", () => {
  it.effect.prop(
    "reports it as the estimated total of every batch",
    [Scenario, Count],
    ([scenario, totalCount]) =>
      Effect.promise(async () => {
        const totals: Array<number | undefined> = [];

        serve(
          scenario,
          [],
          () => 0,
          () =>
            HttpResponse.json(
              dataAt(scenario.dataPath, {
                nodes: [{ id: 1 }],
                totalCount,
                pageInfo: { hasNextPage: false },
              }),
            ),
        );

        await datatap({ destination: memory() }).run(issuesAt(scenario), {
          onProgress: (event) => {
            if (event.kind === "batch-loaded") {
              totals.push(event.estimatedTotal);
            }
          },
        });

        expect(totals).toStrictEqual([totalCount]);
      }),
    { arbitrary: { runs: 15 } },
  );
});
