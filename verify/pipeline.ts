import { datatap, RunError } from "datatap";
import { duckdb } from "datatap/duckdb";
import { postgres } from "datatap/postgres";
import { oauth2ClientCredentials, rest } from "datatap/rest";
import { sqlite } from "datatap/sqlite";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { checkStep } from "./checks.ts";
import {
  createBucket,
  filesystemDestination,
  filesystemTarget,
  snapshotFilesystem,
} from "./filesystem.ts";
import { holdCommits } from "./hold-commits.ts";
import { CLIENT_ID, CLIENT_SECRET, oauthEndpoints, sendJson } from "./oauth.server.ts";
import { dropIdleTransactions, waitBlocked } from "./postgres-admin.ts";
import {
  customers,
  note,
  NOTES_PAGE_SIZE,
  NOTES_PATH,
  NOTES_PER_CUSTOMER,
  order,
  START,
} from "./shop.fixture.ts";
import { snapshotDuckdb, snapshotPostgres, snapshotSqlite } from "./snapshot.ts";

const { positionals, values: options } = parseArgs({
  allowPositionals: true,
  options: {
    port: { type: "string", default: "0" },
    orders: { type: "string", default: "250" },
    "page-size": { type: "string", default: "25" },
    "hang-on-page": { type: "string" },
    "fail-on-page": { type: "string" },
    "hang-customers": { type: "boolean", default: false },
    touch: { type: "string", default: "0" },
    grow: { type: "string", default: "0" },
    "fail-notes-of": { type: "string" },
    "gate-notes": { type: "string" },
    notes: { type: "boolean", default: false },
    search: { type: "boolean", default: false },
    oauth2: { type: "boolean", default: false },
    "revoke-after": { type: "string" },
    "hang-token": { type: "boolean", default: false },
    "client-secret": { type: "string", default: CLIENT_SECRET },
    concurrency: { type: "string", default: "1" },
    "drop-customer": { type: "string" },
    api: { type: "string" },
    sqlite: { type: "string" },
    "busy-timeout-ms": { type: "string" },
    postgres: { type: "string" },
    duckdb: { type: "string" },
    filesystem: { type: "string" },
    s3: { type: "string" },
    bucket: { type: "string" },
    schema: { type: "string", default: "verify" },
    "batch-size": { type: "string", default: "50" },
    "full-refresh": { type: "boolean", default: false },
    only: { type: "string" },
    evidence: { type: "string" },
  },
});

const integer = (name: string, value: string | undefined) => {
  const parsed = Number(value);

  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    console.error(`--${name} must be a non-negative integer, got ${String(value)}`);
    process.exit(2);
  }

  return parsed;
};

const serve = () => {
  const total = integer("orders", options.orders);
  const pageSize = integer("page-size", options["page-size"]);
  const touched = integer("touch", options.touch);
  const grown = integer("grow", options.grow);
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
  const all = Array.from({ length: total }, (_, index) => order(index + 1, touched)).toSorted(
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
    const next = new URL(url);
    next.host = host ?? next.host;
    next.searchParams.set("page", String(page + 1));
    const hasNext = page * pageSize < matching;

    console.log(`served /orders page=${page} since=${since ?? "-"} rows=${rows.length}`);
    sendJson(response, rows, hasNext ? { link: `<${next.href}>; rel="next"` } : {});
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
  let hangCustomers = options["hang-customers"];
  let hangOrders = hangOnPage !== undefined;

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");

    if (url.pathname === "/release") {
      console.log(`released ${hanging.length}`);
      hangCustomers = false;
      hangOrders = false;
      oauth.release();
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
    const matching = since === null ? all : all.filter((row) => row.updated_at >= since);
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

const target = filesystemTarget(options);

const destination = () => {
  if (target !== undefined) {
    return filesystemDestination(target);
  }

  if (options.sqlite !== undefined) {
    return sqlite({
      path: options.sqlite,
      busyTimeoutMs:
        options["busy-timeout-ms"] === undefined
          ? undefined
          : integer("busy-timeout-ms", options["busy-timeout-ms"]),
    });
  }

  if (options.postgres !== undefined) {
    return postgres({ connectionString: options.postgres, schema: options.schema });
  }

  if (options.duckdb !== undefined) {
    return duckdb({ path: options.duckdb });
  }

  console.error(
    "Pass --sqlite <file>, --postgres <url>, --duckdb <file>, --filesystem <dir> or --s3 <endpoint>",
  );
  return process.exit(2);
};

const run = async () => {
  if (options.api === undefined) {
    console.error("Pass --api <url printed by serve>");
    process.exit(2);
  }

  const dropped =
    options["drop-customer"] === undefined
      ? undefined
      : integer("drop-customer", options["drop-customer"]);
  const shop = rest({
    baseUrl: options.api,
    auth: options.oauth2
      ? oauth2ClientCredentials({
          tokenUrl: `${options.api}/oauth/token`,
          clientId: CLIENT_ID,
          clientSecret: options["client-secret"],
        })
      : undefined,
    paginate: "link-header",
    retry: { maxRetries: 0 },
    concurrency: integer("concurrency", options.concurrency),
  });
  const cursor = { field: "updated_at", param: "since", start: new Date(START).toISOString() };
  const customers = shop.resource("customers", {
    write: "replace",
    primaryKey: "id",
    filter: dropped === undefined ? undefined : (row) => row["id"] !== dropped,
  });
  const orders = shop.resource("orders", {
    write: target === undefined ? "merge" : "append",
    primaryKey: "id",
    cursor,
  });
  const search = shop.resource("orders", {
    path: "orders/search",
    method: "POST",
    body: { limit: 25 },
    dataPath: "results",
    paginate: { type: "cursor", path: "paging.next.after", param: "after" },
    write: "merge",
    primaryKey: "id",
    cursor,
  });
  const notes = shop.resource("notes", {
    path: "customers/{id}/notes",
    parent: customers,
    include: ["id"],
    write: "merge",
    primaryKey: "id",
    cursor,
  });
  const resources = (
    options.notes ? [customers, notes] : [customers, options.search ? search : orders]
  ).filter((resource) => options.only === undefined || resource.name === options.only);

  const controller = new AbortController();
  process.once("SIGTERM", () => {
    console.log("cancel-requested");
    controller.abort();
  });

  try {
    const result = await datatap({
      destination: destination(),
      batchSize: integer("batch-size", options["batch-size"]),
    }).run(resources, {
      signal: controller.signal,
      fullRefresh: options["full-refresh"],
      onProgress: (event) => console.log(`progress ${JSON.stringify(event)}`),
    });

    console.log(`result ${JSON.stringify(result)}`);
  } catch (error) {
    if (!(error instanceof RunError)) {
      throw error;
    }

    console.log(
      `run-error ${JSON.stringify({ message: error.message, kind: error.kind, retryable: error.retryable, hint: error.hint, loadId: error.loadId, resources: error.resources })}`,
    );
    process.exitCode = 1;
  }
};

const snapshot = async () => {
  if (target !== undefined) {
    return { destination: "filesystem" as const, snapshot: await snapshotFilesystem(target) };
  }

  if (options.sqlite !== undefined) {
    return { destination: "sqlite" as const, snapshot: snapshotSqlite(options.sqlite) };
  }

  if (options.postgres !== undefined) {
    return {
      destination: "postgres" as const,
      snapshot: await snapshotPostgres(options.postgres, options.schema),
    };
  }

  if (options.duckdb !== undefined) {
    return { destination: "duckdb" as const, snapshot: await snapshotDuckdb(options.duckdb) };
  }

  console.error("Pass --sqlite <file>, --postgres <url> or --duckdb <file>");
  return process.exit(2);
};

const dump = async () => {
  console.log(JSON.stringify((await snapshot()).snapshot, null, 2));
};

const check = async (step: string | undefined) => {
  const evidence = options.evidence;

  if (step === undefined || evidence === undefined) {
    console.error(
      "Usage: check <journey>/<step> --evidence DIR (--sqlite FILE | --postgres URL | --duckdb FILE)",
    );
    process.exit(2);
  }

  const taken = await snapshot();
  const prefix = step.replace("/", "-");

  writeFileSync(
    join(evidence, `${prefix}.dump.json`),
    `${JSON.stringify(taken.snapshot, null, 2)}\n`,
  );

  const results = checkStep(step, {
    ...taken,
    log: (name) => {
      const path = join(evidence, `${name}.log`);

      return existsSync(path) ? readFileSync(path, "utf8").split("\n") : [];
    },
  });

  for (const result of results) {
    console.log(
      result.pass
        ? `PASS ${result.name}`
        : `FAIL ${result.name}: expected ${result.expected}, got ${result.actual}`,
    );
  }

  process.exitCode = results.every((result) => result.pass) ? 0 : 1;
};

const command = positionals[0];

if (command === "serve") {
  serve();
} else if (command === "run") {
  await run();
} else if (command === "dump") {
  await dump();
} else if (command === "check") {
  await check(positionals[1]);
} else if (command === "wait-blocked") {
  await waitBlocked(options.postgres);
} else if (command === "drop-idle") {
  await dropIdleTransactions(options.postgres);
} else if (command === "hold-commits") {
  await holdCommits(options);
} else if (command === "create-bucket") {
  await createBucket(options);
} else {
  console.error(
    "Usage: node verify/pipeline.ts serve|run|dump|check|wait-blocked|drop-idle|hold-commits|create-bucket [options]",
  );
  process.exitCode = 2;
}
