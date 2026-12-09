import type { IncomingMessage, ServerResponse } from "node:http";

import type { order } from "./shop.fixture.ts";

export const CLIENT_ID = "verify";
export const CLIENT_SECRET = "verify-secret";

const PAGE_PATH = "/orders/search";

export const sendJson = (
  response: ServerResponse,
  body: unknown,
  headers: Record<string, string>,
) => {
  response.writeHead(200, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify(body));
};

export const readBody = async (request: IncomingMessage) => {
  let text = "";

  request.setEncoding("utf8");

  for await (const chunk of request) {
    text += String(chunk);
  }

  return text;
};

export const mediaType = (request: IncomingMessage) =>
  (request.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();

const bearerOf = (request: IncomingMessage) => {
  const header = request.headers.authorization ?? "";

  return header.startsWith("Bearer ") ? header.slice("Bearer ".length) : undefined;
};

const scalar = (value: unknown, key: string) => {
  const found: unknown =
    typeof value === "object" && value !== null
      ? Object.getOwnPropertyDescriptor(value, key)?.value
      : undefined;

  return typeof found === "string" || typeof found === "number" ? found : undefined;
};

const parseSearchBody = (text: string) => {
  try {
    const parsed: unknown = JSON.parse(text);

    return {
      limit: scalar(parsed, "limit"),
      after: scalar(parsed, "after"),
      since: scalar(parsed, "since"),
    };
  } catch {
    return { limit: undefined, after: undefined, since: undefined };
  }
};

const refuseToken = (response: ServerResponse, reason: string) => {
  console.log(`refused token ${reason}`);
  response.writeHead(401, { "content-type": "application/json" });
  response.end(JSON.stringify({ error: "invalid_client" }));
};

const reject = (response: ServerResponse, status: number, line: string) => {
  console.log(line);
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify({ error: line }));
};

interface OauthConfig {
  readonly orders: ReadonlyArray<ReturnType<typeof order>>;
  readonly requireToken: boolean;
  readonly revokeAfter: number | undefined;
  readonly hangToken: boolean;
  readonly hanging: Array<() => void>;
}

export const oauthEndpoints = (config: OauthConfig) => {
  let hangToken = config.hangToken;
  let issuedTokens = 0;
  let acceptedToken: string | undefined;
  let searchesServed = 0;
  let revoked = false;

  const issueToken = (request: IncomingMessage, response: ServerResponse) => {
    if (request.socket.destroyed) {
      console.log("abandoned token request");
      return;
    }

    issuedTokens += 1;
    acceptedToken = `tok-${issuedTokens}`;
    console.log(`issued ${acceptedToken}`);
    sendJson(response, { access_token: acceptedToken, token_type: "Bearer", expires_in: 3600 }, {});
  };

  const handleToken = async (request: IncomingMessage, response: ServerResponse) => {
    const form = new URLSearchParams(await readBody(request));
    const expectedBasic = `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64")}`;

    if (request.method !== "POST") {
      refuseToken(response, "method");
    } else if (mediaType(request) !== "application/x-www-form-urlencoded") {
      refuseToken(response, "content-type");
    } else if (form.get("grant_type") !== "client_credentials") {
      refuseToken(response, "grant_type");
    } else if (request.headers.authorization !== expectedBasic) {
      refuseToken(response, "client-credentials");
    } else if (hangToken) {
      console.log("hanging token");
      config.hanging.push(() => {
        issueToken(request, response);
      });
    } else {
      issueToken(request, response);
    }
  };

  const handleSearch = async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    const text = await readBody(request);
    const token = bearerOf(request);
    const shown = token ?? "-";
    const { limit, after, since } = parseSearchBody(text);
    const offset = after === undefined ? 0 : Number(after);

    if (request.method !== "POST") {
      reject(response, 400, `rejected ${request.method ?? "?"} ${PAGE_PATH} method`);
    } else if (url.search !== "") {
      reject(response, 400, `rejected POST ${PAGE_PATH} query-string=${url.search}`);
    } else if (mediaType(request) !== "application/json") {
      reject(response, 400, `rejected POST ${PAGE_PATH} content-type`);
    } else if (
      typeof limit !== "number" ||
      (after !== undefined && typeof after !== "string") ||
      (since !== undefined && typeof since !== "string") ||
      !Number.isSafeInteger(offset) ||
      offset < 0
    ) {
      reject(response, 400, `rejected POST ${PAGE_PATH} body=${text}`);
    } else if (config.requireToken && (token === undefined || token !== acceptedToken)) {
      reject(response, 401, `unauthorized POST ${PAGE_PATH} token=${shown}`);
    } else {
      const matching =
        since === undefined
          ? config.orders
          : config.orders.filter((row) => row.updated_at >= since);
      const rows = matching.slice(offset, offset + limit);
      const nextOffset = offset + limit;
      const page =
        nextOffset < matching.length
          ? { results: rows, paging: { next: { after: String(nextOffset) } } }
          : { results: rows };

      console.log(
        `served POST ${PAGE_PATH} after=${after ?? "-"} since=${since ?? "-"} limit=${limit} rows=${rows.length} token=${shown}`,
      );
      sendJson(response, page, {});
      searchesServed += 1;

      if (config.revokeAfter !== undefined && !revoked && searchesServed >= config.revokeAfter) {
        revoked = true;
        acceptedToken = undefined;
      }
    }
  };

  const release = () => {
    hangToken = false;
  };

  return { handleToken, handleSearch, release };
};
