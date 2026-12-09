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

const retry = { maxRetries: 3, baseDelayMs: 20, maxDelayMs: 100 };

export const customersFamily = (api: string, start: string) => {
  const client = graphql({ url: `${api}/graphql`, retry });
  const customers = client.resource("customers", {
    query: `query Customers($after: String) {
      customers(first: 2, after: $after) {
        nodes { id name address { city zip } }
        pageInfo { hasNextPage endCursor }
      }
    }`,
    write: "replace",
    primaryKey: "id",
  });
  const notes = client.resource("notes", {
    query: `query CustomerNotes($customerId: Int!, $after: String, $updatedSince: DateTime) {
      customer(id: $customerId) {
        notes(first: 2, after: $after, updatedSince: $updatedSince) {
          nodes { id body updated_at }
          pageInfo { hasNextPage endCursor }
        }
      }
    }`,
    dataPath: "customer.notes",
    parent: customers,
    parentVariables: { customerId: "id" },
    include: ["id"],
    write: "merge",
    primaryKey: "id",
    cursor: { field: "updated_at", variable: "updatedSince", start },
  });
  const nested = client.resource("customers", {
    query: `query CustomersWithNotes($after: String) {
      customers(first: 2, after: $after) {
        nodes {
          id
          name
          notes(first: 2) { nodes { id body } pageInfo { hasNextPage endCursor } }
        }
        pageInfo { hasNextPage endCursor }
      }
    }`,
    dataPath: "customers",
    write: "replace",
    primaryKey: "id",
  });

  return { customers, notes, nested };
};
