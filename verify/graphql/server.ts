import type { IncomingMessage, ServerResponse } from "node:http";

import { mediaType, readBody, sendJson } from "../oauth.server.ts";
import { read } from "../read.ts";
import type { order } from "../shop.fixture.ts";
import { answerFamily, familyOperation } from "./family.ts";

const PATH = "/graphql";

interface GraphqlConfig {
  readonly orders: ReadonlyArray<ReturnType<typeof order>>;
  readonly hangOnPage: number | undefined;
  readonly throttle: number;
  readonly throttleAfter: number;
  readonly partialOnPage: number | undefined;
  readonly hanging: Array<() => void>;
}

const THROTTLED = {
  errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }],
};

const PARTIAL_ERROR = {
  message: "Cannot read items of some orders",
  path: ["orders", "nodes", 1, "items"],
  extensions: { code: "FIELD_UNAVAILABLE" },
};

const PARTIAL_ROWS = 3;

const isScalar = (candidate: unknown): candidate is string | number =>
  typeof candidate === "string" || typeof candidate === "number";

const parseRequest = (text: string) => {
  try {
    const parsed: unknown = JSON.parse(text);

    return {
      query: read(isScalar, parsed, "query"),
      first: read(isScalar, parsed, "variables", "first"),
      after: read(isScalar, parsed, "variables", "after"),
      updatedSince: read(isScalar, parsed, "variables", "updatedSince"),
      customerId: read(isScalar, parsed, "variables", "customerId"),
    };
  } catch {
    return {
      query: undefined,
      first: undefined,
      after: undefined,
      updatedSince: undefined,
      customerId: undefined,
    };
  }
};

const reject = (response: ServerResponse, line: string) => {
  console.log(line);
  response.writeHead(400, { "content-type": "application/json" });
  response.end(JSON.stringify({ error: line }));
};

export const graphqlEndpoint = (config: GraphqlConfig) => {
  let hangOnPage = config.hangOnPage;
  let requests = 0;

  const handle = async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    const text = await readBody(request);
    const { query, first, after, updatedSince, customerId } = parseRequest(text);
    const operation = familyOperation(query);
    const offset = after === undefined ? 0 : Number(after);

    if (request.method !== "POST") {
      reject(response, `rejected ${request.method ?? "?"} ${PATH} method`);
    } else if (url.search !== "") {
      reject(response, `rejected POST ${PATH} query-string=${url.search}`);
    } else if (mediaType(request) !== "application/json") {
      reject(response, `rejected POST ${PATH} content-type`);
    } else if (operation !== undefined) {
      answerFamily(response, { operation, after, updatedSince, customerId });
    } else if (
      typeof query !== "string" ||
      typeof first !== "number" ||
      first < 1 ||
      (after !== undefined && typeof after !== "string") ||
      (updatedSince !== undefined && typeof updatedSince !== "string") ||
      !Number.isSafeInteger(offset) ||
      offset < 0
    ) {
      reject(response, `rejected POST ${PATH} body=${text}`);
    } else {
      const page = Math.floor(offset / first) + 1;
      const shown = `page=${page} after=${after ?? "-"} updatedSince=${updatedSince ?? "-"}`;
      const matching =
        updatedSince === undefined
          ? config.orders
          : config.orders.filter((row) => row.updated_at >= updatedSince);
      const rows = matching.slice(offset, offset + first);
      const connection = (nodes: ReadonlyArray<unknown>) => ({
        data: {
          orders: {
            nodes,
            pageInfo: {
              hasNextPage: offset + first < matching.length,
              endCursor: String(offset + first),
            },
          },
        },
      });

      requests += 1;

      if (requests > config.throttleAfter && requests <= config.throttleAfter + config.throttle) {
        console.log(`throttled POST ${PATH} ${shown}`);
        sendJson(response, THROTTLED, {});
      } else if (page === hangOnPage) {
        console.log(`hanging POST ${PATH} ${shown}`);
        config.hanging.push(() => {
          console.log(`served POST ${PATH} ${shown} first=${first} rows=${rows.length}`);
          sendJson(response, connection(rows), {});
        });
      } else if (page === config.partialOnPage) {
        console.log(`partial POST ${PATH} ${shown}`);
        sendJson(
          response,
          { ...connection(rows.slice(0, PARTIAL_ROWS)), errors: [PARTIAL_ERROR] },
          {},
        );
      } else {
        console.log(`served POST ${PATH} ${shown} first=${first} rows=${rows.length}`);
        sendJson(response, connection(rows), {});
      }
    }
  };

  const release = () => {
    hangOnPage = undefined;
  };

  return { handle, release };
};
