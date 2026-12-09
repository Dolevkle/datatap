import { datatap, memory, RunError } from "datatap";
import { graphql } from "datatap/graphql";
import { entry, redis } from "datatap/redis";
import { rest } from "datatap/rest";

export const smoke = async (api: string) => {
  const shop = rest({ baseUrl: api, paginate: "link-header", retry: { maxRetries: 0 } });
  const resources = [
    shop.resource("customers", { write: "replace", primaryKey: "id" }),
    shop.resource("orders", {
      write: "merge",
      primaryKey: "id",
      cursor: { field: "updated_at", param: "since", start: "2026-01-01T00:00:00.000Z" },
    }),
  ];
  const connection = graphql({ url: `${api}/graphql`, retry: { maxRetries: 0 } }).resource(
    "orders",
    {
      query: `query ($first: Int!, $after: String) {
        orders(first: $first, after: $after) {
          nodes { id status updated_at }
          pageInfo { hasNextPage endCursor }
        }
      }`,
      variables: { first: 25 },
      write: "merge",
      primaryKey: "id",
    },
  );
  const graphqlDestination = memory();
  const destination = memory();
  const pipeline = datatap({ destination, batchSize: 50 });
  const run = async () => {
    const result = await pipeline.run(resources);

    return result.resources.map(({ table, status, rowCount }) => `${table}:${status}:${rowCount}`);
  };
  const checks: ReadonlyArray<readonly [name: string, expected: unknown, observed: unknown]> = [
    ["first-run", ["customers:loaded:5", "orders:loaded:250"], await run()],
    ["second-run", ["customers:loaded:5", "orders:loaded:0"], await run()],
    ["orders-distinct-ids", 250, new Set(destination.rows("orders").map((row) => row["id"])).size],
    [
      "graphql-first-run",
      ["orders:loaded:250"],
      (
        await datatap({ destination: graphqlDestination, batchSize: 50 }).run(connection)
      ).resources.map(({ table, status, rowCount }) => `${table}:${status}:${rowCount}`),
    ],
    [
      "graphql-orders-distinct-ids",
      250,
      new Set(graphqlDestination.rows("orders").map((row) => row["id"])).size,
    ],
    [
      "customers-columns",
      ["_datatap_load_id", "id", "name", "address__city", "address__zip"],
      destination
        .tables()
        .find((table) => table.name === "customers")
        ?.columns.map((column) => column.name),
    ],
    [
      "redis-key",
      "shop:customer:42",
      redis({ client: { sendCommand: async () => null }, keyPrefix: "shop" }).keyOf(
        entry({ key: (row) => ["customer", row["id"]] }),
        { id: 42 },
      ),
    ],
    [
      "aborted-run",
      "cancelled",
      await pipeline.run(resources, { signal: AbortSignal.abort() }).then(
        () => "resolved",
        (error: unknown) => (error instanceof RunError ? error.kind : String(error)),
      ),
    ],
  ];
  const lines = checks.map(([name, expected, observed]) => {
    const want = JSON.stringify(expected);
    const got = JSON.stringify(observed);

    return want === got
      ? `PASS ${navigator.userAgent} ${name}`
      : `FAIL ${navigator.userAgent} ${name}: expected ${want}, got ${got}`;
  });

  return { lines, failed: lines.some((line) => line.startsWith("FAIL")) };
};
