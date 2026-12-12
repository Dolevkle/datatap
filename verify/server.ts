import { createServer } from "node:http";
import type { ServerResponse } from "node:http";

import { graphqlEndpoint } from "./graphql/server.ts";
import { integer, options } from "./options.ts";
import { oauthEndpoints, sendJson } from "./oauth.server.ts";
import {
  customers,
  note,
  NOTES_PAGE_SIZE,
  NOTES_PATH,
  NOTES_PER_CUSTOMER,
  order,
} from "./shop.fixture.ts";

export const serve = () => {
  const total = integer("orders", options.orders);
  const pageSize = integer("page-size", options["page-size"]);
  const touched = integer("touch", options.touch);
  const grown = integer("grow", options.grow);
  const retired = integer("retire", options.retire);
  const revived = integer("revive", options.revive);
  const spreadHours = integer("spread-hours", options["spread-hours"]);
  const pageDelayMs = integer("page-delay-ms", options["page-delay-ms"]);
  const failNotesOf =
    options["fail-notes-of"] === undefined
      ? undefined
      : integer("fail-notes-of", options["fail-notes-of"]);
  const hangOnPage =
    options["hang-on-page"] === undefined
      ? undefined
      : integer("hang-on-page", options["hang-on-page"]);
  const failOnPage =
    options["fail-on-page"] === undefined
      ? undefined
      : integer("fail-on-page", options["fail-on-page"]);
  const gateNotes =
    options["gate-notes"] === undefined ? undefined : integer("gate-notes", options["gate-notes"]);
  let gatedNotes: Array<() => void> | undefined = gateNotes === undefined ? undefined : [];
  const openNotesGate = (reason: string) => {
    if (gatedNotes !== undefined) {
      console.log(`notes-gate-opened ${reason} ${gatedNotes.length}`);
      gatedNotes.splice(0).forEach((respond) => {
        respond();
      });
      gatedNotes = undefined;
    }
  };
  const all = Array.from({ length: total }, (_, index) =>
    order(index + 1, touched, spreadHours, retired, revived),
  ).toSorted(
    (left, right) => left.updated_at.localeCompare(right.updated_at) || left.id - right.id,
  );

  const respondOrders = (
    response: ServerResponse,
    url: URL,
    host: string | undefined,
    page: number,
    since: string | null,
    rows: ReadonlyArray<unknown>,
    matching: number,
  ) => {
    const gte = url.searchParams.get("updated_gte");
    const lt = url.searchParams.get("updated_lt");
    const window = gte === null ? "" : ` window=${gte}..${lt ?? ""}`;
    const next = new URL(url);
    next.host = host ?? next.host;
    next.searchParams.set("page", String(page + 1));
    const hasNext = page * pageSize < matching;

    const respond = () => {
      console.log(`served /orders page=${page} since=${since ?? "-"} rows=${rows.length}${window}`);
      sendJson(response, rows, hasNext ? { link: `<${next.href}>; rel="next"` } : {});
    };

    if (pageDelayMs > 0) {
      setTimeout(respond, pageDelayMs);
    } else {
      respond();
    }
  };

  const hanging: Array<() => void> = [];
  const oauth = oauthEndpoints({
    orders: all,
    requireToken: options.oauth2,
    revokeAfter:
      options["revoke-after"] === undefined
        ? undefined
        : integer("revoke-after", options["revoke-after"]),
    hangToken: options["hang-token"],
    hanging,
  });
  const graphql = graphqlEndpoint({
    orders: all,
    hangOnPage,
    throttle: integer("throttle", options.throttle),
    throttleAfter: integer("throttle-after", options["throttle-after"]),
    partialOnPage:
      options["partial-on-page"] === undefined
        ? undefined
        : integer("partial-on-page", options["partial-on-page"]),
    hanging,
  });
  let hangCustomers = options["hang-customers"];
  let hangOrders = hangOnPage !== undefined;

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");

    if (url.pathname === "/release") {
      console.log(`released ${hanging.length}`);
      hangCustomers = false;
      hangOrders = false;
      oauth.release();
      graphql.release();
      hanging.splice(0).forEach((respond) => {
        respond();
      });
      response.writeHead(200).end();
      return;
    }

    if (url.pathname === "/oauth/token") {
      void oauth.handleToken(request, response);
      return;
    }

    if (url.pathname === "/orders/search") {
      void oauth.handleSearch(request, response, url);
      return;
    }

    if (url.pathname === "/graphql") {
      void graphql.handle(request, response, url);
      return;
    }

    if (url.pathname === "/customers") {
      const respond = () => {
        console.log(`served /customers rows=${customers.length}`);
        sendJson(response, customers, {});
      };

      if (hangCustomers) {
        console.log("hanging /customers");
        hanging.push(respond);
      } else {
        respond();
      }

      return;
    }

    const notesOf = NOTES_PATH.exec(url.pathname)?.[1];

    if (notesOf !== undefined) {
      const customer = Number(notesOf);
      const page = Number(url.searchParams.get("page") ?? "1");
      const since = url.searchParams.get("since");

      if (customer === failNotesOf) {
        console.log(
          `failing /customers/${customer}/notes page=${page} since=${since ?? "-"} status=503`,
        );
        response.writeHead(503).end("verify harness: injected failure");
        return;
      }

      const matching = Array.from({ length: NOTES_PER_CUSTOMER + grown }, (_, index) =>
        note(customer, index + 1),
      ).filter((row) => since === null || row.updated_at >= since);
      const rows = matching.slice((page - 1) * NOTES_PAGE_SIZE, page * NOTES_PAGE_SIZE);
      const next = new URL(url);
      const respondNotes = () => {
        console.log(
          `served /customers/${customer}/notes page=${page} since=${since ?? "-"} rows=${rows.length}`,
        );
        sendJson(
          response,
          rows,
          page * NOTES_PAGE_SIZE < matching.length ? { link: `<${next.href}>; rel="next"` } : {},
        );
      };

      next.host = request.headers.host ?? next.host;
      next.searchParams.set("page", String(page + 1));

      if (gatedNotes === undefined || gateNotes === undefined) {
        respondNotes();
        return;
      }

      gatedNotes.push(respondNotes);

      if (gatedNotes.length === 1) {
        setTimeout(() => {
          openNotesGate("timeout");
        }, 3000);
      }

      if (gatedNotes.length >= gateNotes) {
        openNotesGate("count");
      }

      return;
    }

    if (url.pathname !== "/orders") {
      response.writeHead(404).end();
      return;
    }

    const page = Number(url.searchParams.get("page") ?? "1");
    const since = url.searchParams.get("since");
    const gte = url.searchParams.get("updated_gte");
    const lt = url.searchParams.get("updated_lt");
    const matching = all.filter(
      (row) =>
        (since === null || row.updated_at >= since) &&
        (gte === null || row.updated_at >= gte) &&
        (lt === null || row.updated_at < lt),
    );
    const rows = matching.slice((page - 1) * pageSize, page * pageSize);

    if (hangOrders && page === hangOnPage) {
      console.log(`hanging /orders page=${page} since=${since ?? "-"}`);
      hanging.push(() => {
        respondOrders(response, url, request.headers.host, page, since, rows, matching.length);
      });
      return;
    }

    if (page === failOnPage) {
      console.log(`failing /orders page=${page} since=${since ?? "-"} status=503`);
      response.writeHead(503).end("verify harness: injected failure");
      return;
    }

    respondOrders(response, url, request.headers.host, page, since, rows, matching.length);
  });

  server.listen(integer("port", options.port), "127.0.0.1", () => {
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;

    console.log(`listening http://127.0.0.1:${port}`);
  });
};
