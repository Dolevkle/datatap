import type { ServerResponse } from "node:http";

import { sendJson } from "../oauth.server.ts";
import { customers, note, NOTES_PAGE_SIZE, NOTES_PER_CUSTOMER } from "../shop.fixture.ts";

const PREFIX = "POST /graphql";

const CUSTOMERS_PAGE = 2;

interface FamilyRequest {
  readonly operation: string;
  readonly after: string | number | undefined;
  readonly updatedSince: string | number | undefined;
  readonly customerId: string | number | undefined;
}

const connection = (rows: ReadonlyArray<unknown>, offset: number, size: number, total: number) => ({
  nodes: rows.slice(offset, offset + size),
  pageInfo: { hasNextPage: offset + size < total, endCursor: String(offset + size) },
});

export const familyOperation = (query: unknown) =>
  typeof query === "string"
    ? /^query (Customers|CustomerNotes|CustomersWithNotes)\b/.exec(query)?.[1]
    : undefined;

export const answerFamily = (response: ServerResponse, request: FamilyRequest) => {
  const { operation, after, updatedSince, customerId } = request;
  const offset = after === undefined ? 0 : Number(after);
  const shown = `after=${after ?? "-"}`;

  if (operation === "Customers") {
    console.log(
      `served ${PREFIX} Customers page=${Math.floor(offset / CUSTOMERS_PAGE) + 1} ${shown}`,
    );
    sendJson(
      response,
      {
        data: {
          customers: connection(customers, offset, CUSTOMERS_PAGE, customers.length),
        },
      },
      {},
    );
  } else if (operation === "CustomersWithNotes") {
    const nodes = customers.slice(0, CUSTOMERS_PAGE).map((customer) => ({
      ...customer,
      notes: {
        nodes: Array.from({ length: NOTES_PAGE_SIZE }, (_, index) => note(customer.id, index + 1)),
        pageInfo: { hasNextPage: true, endCursor: String(NOTES_PAGE_SIZE) },
      },
    }));

    console.log(`served ${PREFIX} CustomersWithNotes rows=${nodes.length}`);
    sendJson(
      response,
      {
        data: {
          customers: {
            nodes,
            pageInfo: { hasNextPage: true, endCursor: String(CUSTOMERS_PAGE) },
          },
        },
      },
      {},
    );
  } else {
    const customer = Number(customerId);
    const matching = Array.from({ length: NOTES_PER_CUSTOMER }, (_, index) =>
      note(customer, index + 1),
    ).filter((row) => updatedSince === undefined || row.updated_at >= String(updatedSince));
    const rows = matching.slice(offset, offset + NOTES_PAGE_SIZE);

    console.log(
      `served ${PREFIX} CustomerNotes customer=${customer} page=${Math.floor(offset / NOTES_PAGE_SIZE) + 1} ${shown} updatedSince=${updatedSince ?? "-"} rows=${rows.length}`,
    );
    sendJson(
      response,
      {
        data: {
          customer: { notes: connection(matching, offset, NOTES_PAGE_SIZE, matching.length) },
        },
      },
      {},
    );
  }
};
