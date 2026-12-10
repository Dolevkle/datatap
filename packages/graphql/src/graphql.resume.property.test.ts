import { datatap, memory, RunError } from "@datatap/core";
import type { MemoryDestination } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { http, HttpResponse } from "msw/http";

import { apiKey, bearer, graphql } from "./index.ts";
import {
  API,
  Crashes,
  ISSUES_QUERY,
  Scenario,
  TOKEN,
  idsOf,
  issuesOf,
  serve,
} from "./graphql.test-utils.ts";
import type { Seen } from "./graphql.test-utils.ts";
import { listenDuringTests, server } from "./msw.test-utils.ts";

listenDuringTests();

const KEY = "sekret-key-4711";

const REDIRECTED = "https://api.example.com/graphql-v2";

const STATE = Schema.fromJsonString(
  Schema.Struct({ progress: Schema.optional(Schema.Struct({ position: Schema.String })) }),
);

const Position = Schema.fromJsonString(
  Schema.Struct({
    method: Schema.String,
    url: Schema.String,
    body: Schema.Struct({
      query: Schema.String,
      variables: Schema.Record(Schema.String, Schema.Json),
    }),
  }),
);

const decodePosition = Schema.decodeSync(Position);

const requestOfPosition = (position: string) => {
  const { body } = decodePosition(position);

  return { query: body.query, variables: body.variables };
};

const storedState = async (destination: MemoryDestination) => {
  const connection = await destination.connect();
  const raw = await connection.readState("issues", new AbortController().signal);

  await connection.close();

  return raw === undefined ? undefined : Schema.decodeSync(STATE)(raw);
};

const finalState = async (destination: MemoryDestination) => ({
  state: await storedState(destination),
  ids: idsOf(destination),
});

const crashing = (crashes: ReadonlySet<number>) => (number: number) =>
  crashes.has(number) ? new HttpResponse(null, { status: 503 }) : undefined;

const runUntilLoaded = async (
  destination: MemoryDestination,
  scenario: Scenario,
  crashes: ReadonlySet<number>,
  auth: "bearer" | "query-key" | "header-key",
) => {
  const seen: Array<Seen> = [];
  const stored: Array<string | undefined> = [];
  let run = 0;

  serve(scenario, seen, () => run, crashing(crashes), auth === "bearer" ? API : REDIRECTED);

  if (auth !== "bearer") {
    server.use(
      http.post(API, () =>
        HttpResponse.redirect(
          `${REDIRECTED}?key=${auth === "query-key" ? KEY : "public"}&x=1`,
          307,
        ),
      ),
    );
  }

  const issues = graphql({
    url: API,
    auth:
      auth === "bearer"
        ? bearer(TOKEN)
        : apiKey("key", KEY, auth === "query-key" ? "query" : "header"),
    retry: { maxRetries: 0 },
  }).resource("issues", { query: ISSUES_QUERY, dataPath: scenario.dataPath });
  const tap = datatap({ destination, batchSize: 1 });

  for (;;) {
    const outcome = await tap.run(issues).then(
      (result) => result.resources[0]?.status,
      (error: unknown) => (error instanceof RunError ? "failed" : String(error)),
    );

    stored.push((await storedState(destination))?.progress?.position);

    if (outcome !== "failed") {
      return { outcome, seen, stored, runs: run + 1 };
    }

    run += 1;
  }
};

describe("a graphql resource that yields positions", () => {
  it.effect.prop(
    "stores each record once and ends in the state of one uninterrupted run, whichever requests fail",
    [Scenario, Crashes],
    ([scenario, crashes]) =>
      Effect.promise(async () => {
        const crashed = memory();
        const reference = memory();
        const resumed = await runUntilLoaded(crashed, scenario, new Set(crashes), "bearer");

        await runUntilLoaded(reference, scenario, new Set(), "bearer");

        const after = await finalState(crashed);

        expect(resumed.outcome).toBe("loaded");
        expect(after.state?.progress).toBeUndefined();
        expect(after.ids).toStrictEqual(issuesOf(scenario.titles).map(({ id }) => id));
        expect(after).toStrictEqual(await finalState(reference));
      }),
    { arbitrary: { runs: 30 } },
  );

  it.effect.prop(
    "sends the stored next page first when it resumes, and the first page when nothing was stored",
    [Scenario, Crashes],
    ([scenario, crashes]) =>
      Effect.promise(async () => {
        const { seen, stored, runs } = await runUntilLoaded(
          memory(),
          scenario,
          new Set(crashes),
          "bearer",
        );
        const firstOf = (run: number) => {
          const request = seen.find((candidate) => candidate.run === run);

          return { query: request?.query, variables: request?.variables };
        };

        for (let run = 1; run < runs; run += 1) {
          const position = stored[run - 1];

          expect(firstOf(run)).toStrictEqual(
            position === undefined ? firstOf(0) : requestOfPosition(position),
          );
        }
      }),
    { arbitrary: { runs: 60 } },
  );

  it.effect.prop(
    "strips only a query api key from a position, even when a redirect echoes it, keeps other parameters, and still loads everything",
    [
      Scenario.mapFields((fields) => ({
        ...fields,
        titles: Schema.Array(Schema.String.check(Schema.isPattern(/^[a-z]{1,8}$/))).check(
          Schema.isBetweenLength(3, 9),
        ),
        pageSize: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2 })),
      })),
      Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 }))).check(
        Schema.isMaxLength(3),
      ),
      Schema.Literals(["query-key", "header-key"]),
    ],
    ([scenario, crashes, auth]) =>
      Effect.promise(async () => {
        const destination = memory();
        const { stored, outcome } = await runUntilLoaded(
          destination,
          scenario,
          new Set([1, ...crashes]),
          auth,
        );
        const positions = stored.filter((position) => position !== undefined);

        expect({
          outcome,
          ids: idsOf(destination),
          keyed: positions.filter((position) => position.includes(KEY)),
          kept: positions.filter(
            (position) =>
              position.includes("x=1") &&
              position.includes("key=public") === (auth === "header-key"),
          ).length,
          stored: positions.length,
        }).toStrictEqual({
          outcome: "loaded",
          ids: issuesOf(scenario.titles).map(({ id }) => id),
          keyed: [],
          kept: positions.length,
          stored: positions.length,
        });
        expect(positions.length).toBeGreaterThan(0);
      }),
    { arbitrary: { runs: 30 } },
  );
});

const LEGACY_POSITION =
  '{"version":1,"resource":"issues","resourceMethod":"POST","method":"POST","url":"https://api.example.com/graphql","body":{"query":"query ($after: String) { issues { nodes { id title updatedAt } pageInfo { hasNextPage endCursor } } }","variables":{"after":"cursor-2"}}}';

describe("a graphql resource handed a position stored before positions moved to the shared plan", () => {
  it("resumes at the stored request and loads the rest", async () => {
    const seen: Array<Seen> = [];
    const scenario = {
      titles: ["a", "b", "c", "d"],
      pageSize: 2,
      form: "nodes",
      dataPath: "issues",
    } satisfies Scenario;

    serve(scenario, seen, () => 0);

    const issues = graphql({ url: API, retry: { maxRetries: 0 } }).resource("issues", {
      query: ISSUES_QUERY,
      dataPath: "issues",
    });
    const items: Array<unknown> = [];

    for await (const item of issues.load({
      lastValue: undefined,
      resumeFrom: LEGACY_POSITION,
      signal: new AbortController().signal,
      setEstimatedTotal: () => undefined,
    })) {
      items.push(item);
    }

    expect({
      requests: seen.map(({ query, variables }) => ({ query, variables })),
      records: items.filter(Array.isArray),
    }).toStrictEqual({
      requests: [
        {
          query:
            "query ($after: String) { issues { nodes { id title updatedAt } pageInfo { hasNextPage endCursor } } }",
          variables: { after: "cursor-2" },
        },
      ],
      records: [
        [
          { id: 3, title: "c", updatedAt: 3 },
          { id: 4, title: "d", updatedAt: 4 },
        ],
      ],
    });
  });
});
