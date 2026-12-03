import type { Checker } from "./checker.ts";
import { FIRST_CURSOR, START, TOUCHED_CURSOR } from "./cursors.ts";

type Step = (check: Checker) => void;

const SEARCH_PAGE_SIZE = 25;
const SEARCH_PAGES = 10;
const REVOKE_AFTER = 3;
const SERVED = "served POST /orders/search ";
const TOKEN = /token=(\S+)$/;

const withPrefix = (prefix: string, lines: ReadonlyArray<string>) =>
  lines.filter((line) => line.startsWith(prefix));

const served = (lines: ReadonlyArray<string>) =>
  withPrefix(SERVED, lines).map((line) => line.slice(SERVED.length));

const issued = (lines: ReadonlyArray<string>) => withPrefix("issued ", lines);

const staleTokens = (lines: ReadonlyArray<string>) => {
  let latest = "-";
  const stale: Array<string> = [];

  for (const line of lines) {
    if (line.startsWith("issued ")) {
      latest = line.slice("issued ".length);
    } else if (line.startsWith(SERVED)) {
      const token = TOKEN.exec(line)?.[1];

      if (token !== latest) {
        stale.push(line);
      }
    }
  }

  return stale;
};

const searchRequest = (after: number | undefined, since: string, rows: number, token: string) =>
  `after=${after === undefined ? "-" : String(after)} since=${since} limit=${SEARCH_PAGE_SIZE} rows=${rows} token=${token}`;

const everyPage = Array.from({ length: SEARCH_PAGES }, (_, index) =>
  searchRequest(
    index === 0 ? undefined : index * SEARCH_PAGE_SIZE,
    START,
    SEARCH_PAGE_SIZE,
    index < REVOKE_AFTER ? "tok-1" : "tok-2",
  ),
);

const noRejections = (check: Checker, lines: ReadonlyArray<string>) => {
  check.equal("no-rejected-requests", withPrefix("rejected ", lines), []);
};

const searchSeed: Step = (check) => {
  const run = check.run("run");
  const lines = check.server("server");

  check.exit("run", run, 0);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:loaded:250"]);
  check.healthyOrders(FIRST_CURSOR);
  check.loadIds("orders", [run.loadId]);
  check.rows("customers", 5);
  check.equal("search-requests-carry-cursor-and-page-in-the-body", served(lines), everyPage);
  noRejections(check, lines);
  check.equal("tokens-issued-first-then-after-the-revoke", issued(lines), [
    "issued tok-1",
    "issued tok-2",
  ]);
  check.equal("one-unauthorized-request", withPrefix("unauthorized ", lines).length, 1);
  check.equal("served-token-is-the-latest-issued", staleTokens(lines), []);
};

const searchTouch: Step = (check) => {
  const run = check.run("run");
  const lines = check.server("server");

  check.exit("run", run, 0);
  check.equal("search-requests", served(lines), [
    searchRequest(undefined, String(FIRST_CURSOR.value), 5, "tok-1"),
  ]);
  noRejections(check, lines);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:loaded:3"]);
  check.healthyOrders(TOUCHED_CURSOR);
  check.loadIds("orders", [check.run("seed.run").loadId, run.loadId]);
  check.equal("refunded-ids", check.evidence.snapshot.refunded, [1, 2, 3]);
  check.rows("customers", 5);
  check.loadIds("customers", [run.loadId]);
  check.equal("token-issued-once", issued(lines), ["issued tok-1"]);
  check.equal("no-unauthorized-request", withPrefix("unauthorized ", lines), []);
  check.equal("served-token-is-the-latest-issued", staleTokens(lines), []);
};

const unchangedSinceTouch = (check: Checker) => {
  const touch = check.run("touch.run");

  check.healthyOrders(TOUCHED_CURSOR);
  check.loadIds("orders", [check.run("seed.run").loadId, touch.loadId]);
  check.equal("refunded-ids", check.evidence.snapshot.refunded, [1, 2, 3]);
  check.rows("customers", 5);
  check.loadIds("customers", [touch.loadId]);
};

const searchBadSecret: Step = (check) => {
  const lines = check.server("server");

  check.failed("run", check.run("run"), {
    kind: "auth",
    retryable: false,
    hintIncludes: "clientId",
    outcomes: ["customers:failed", "orders:skipped"],
  });
  check.equal("no-search-requests", served(lines), []);
  check.equal("no-token-issued", issued(lines), []);
  check.equal("token-refused-once", withPrefix("refused token ", lines).length, 1);
  unchangedSinceTouch(check);
};

const searchCancelToken: Step = (check) => {
  const lines = check.server("server");

  check.equal("token-request-hung", withPrefix("hanging token", lines), ["hanging token"]);
  check.cancelled("run", check.run("run"), ["customers:failed", "orders:skipped"]);
  check.equal("retryable", check.run("run").retryable, true);
  check.stoppedBeforeRelease("run");
  check.equal("no-search-requests", served(lines), []);
  unchangedSinceTouch(check);
};

export const searchSteps: ReadonlyArray<readonly [string, Step]> = [
  ["search/seed", searchSeed],
  ["search/touch", searchTouch],
  ["search/bad-secret", searchBadSecret],
  ["search/cancel-token", searchCancelToken],
];
