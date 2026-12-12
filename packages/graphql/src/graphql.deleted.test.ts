import { datatap, memory } from "@datatap/core";
import { http, HttpResponse } from "msw/http";
import { describe, expect, it } from "vite-plus/test";

import { ENDPOINT } from "./connection.test-utils.ts";
import { graphql } from "./graphql.ts";
import { listenDuringTests, server } from "./msw.test-utils.ts";

listenDuringTests();

describe("graphql().resource()", () => {
  it("deletes the rows of nodes the deleted function marks", async () => {
    let nodes = [
      { id: 1, removed: false },
      { id: 2, removed: false },
      { id: 3, removed: false },
    ];

    server.use(
      http.post(ENDPOINT, () =>
        HttpResponse.json({
          data: { things: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } },
        }),
      ),
    );

    const destination = memory();
    const tap = datatap({ destination });
    const things = graphql({ url: ENDPOINT }).resource("things", {
      query: "query ($after: String) { things(after: $after) { nodes { id removed } } }",
      write: "merge",
      primaryKey: "id",
      deleted: (node) => node["removed"] === true,
    });

    await tap.run(things);

    nodes = [{ id: 2, removed: true }];

    const second = await tap.run(things);

    expect(destination.rows("things").map((row) => row["id"])).toStrictEqual([1, 3]);
    expect([second.resources[0]?.rowCount, second.resources[0]?.deletedCount]).toStrictEqual([
      0, 1,
    ]);
  });
});
