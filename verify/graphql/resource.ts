import { graphql } from "datatap/graphql";

export const ordersConnection = (api: string, start: string) =>
  graphql({
    url: `${api}/graphql`,
    retry: { maxRetries: 3, baseDelayMs: 20, maxDelayMs: 100 },
  }).resource("orders", {
    query: `query ($first: Int!, $after: String, $updatedSince: DateTime) {
      orders(first: $first, after: $after, updatedSince: $updatedSince) {
        nodes { id customer_id status total_cents items updated_at }
        pageInfo { hasNextPage endCursor }
      }
    }`,
    variables: { first: 25 },
    write: "merge",
    primaryKey: "id",
    cursor: { field: "updated_at", variable: "updatedSince", start },
  });
