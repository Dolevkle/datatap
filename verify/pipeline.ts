import { createPipeline, RunError } from "datatap";
import { postgres } from "datatap/postgres";
import { restApi } from "datatap/rest";
import { sqlite } from "datatap/sqlite";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { Pool } from "pg";

import { checkStep } from "./checks.ts";
import { parseState } from "./report.ts";
import type { Snapshot, StoredState, TableStats } from "./report.ts";

const PIPELINE = "verify";
const START = Date.parse("2026-01-01T00:00:00Z");
const TOUCHED_START = Date.parse("2026-06-01T00:00:00Z");
const MINUTE = 60_000;
const TABLES = ["customers", "orders"];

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
    api: { type: "string" },
    sqlite: { type: "string" },
    postgres: { type: "string" },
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

const order = (id: number, touched: number) => {
  const isTouched = id <= touched;
  const updatedAt = isTouched
    ? TOUCHED_START + id * MINUTE
    : START + Math.floor((id - 1) / 2) * MINUTE;

  return {
    id,
    customer_id: (id % 5) + 1,
    status: isTouched ? "refunded" : "paid",
    total_cents: id * 137,
    items: [{ sku: `sku-${id % 7}`, quantity: (id % 3) + 1 }],
    updated_at: new Date(updatedAt).toISOString(),
  };
};

const customers = [1, 2, 3, 4, 5].map((id) => ({
  id,
  name: `Customer ${id}`,
  address: { city: id % 2 === 0 ? "Haifa" : "Tel Aviv", zip: `${id}0000` },
}));

const sendJson = (response: ServerResponse, body: unknown, headers: Record<string, string>) => {
  response.writeHead(200, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify(body));
};

const serve = () => {
  const total = integer("orders", options.orders);
  const pageSize = integer("page-size", options["page-size"]);
  const touched = integer("touch", options.touch);
  const hangOnPage =
    options["hang-on-page"] === undefined
      ? undefined
      : integer("hang-on-page", options["hang-on-page"]);
  const failOnPage =
    options["fail-on-page"] === undefined
      ? undefined
      : integer("fail-on-page", options["fail-on-page"]);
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
  let hangCustomers = options["hang-customers"];
  let hangOrders = hangOnPage !== undefined;

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");

    if (url.pathname === "/release") {
      console.log(`released ${hanging.length}`);
      hangCustomers = false;
      hangOrders = false;
      hanging.splice(0).forEach((respond) => {
        respond();
      });
      response.writeHead(200).end();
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

const destination = () => {
  if (options.sqlite !== undefined) {
    return sqlite({ path: options.sqlite });
  }

  if (options.postgres !== undefined) {
    return postgres({ connectionString: options.postgres, schema: options.schema });
  }

  console.error("Pass --sqlite <file> or --postgres <url>");
  return process.exit(2);
};

const run = async () => {
  if (options.api === undefined) {
    console.error("Pass --api <url printed by serve>");
    process.exit(2);
  }

  const source = restApi({
    name: "shop",
    client: {
      baseUrl: options.api,
      paginator: { type: "link-header" },
      retry: { maxRetries: 0 },
    },
    resources: [
      { name: "customers", write: "replace", primaryKey: "id" } as const,
      {
        name: "orders",
        write: "merge",
        primaryKey: "id",
        endpoint: { path: "orders" },
        incremental: { field: "updated_at", param: "since", start: new Date(START).toISOString() },
      } as const,
    ].filter((resource) => options.only === undefined || resource.name === options.only),
  });

  const controller = new AbortController();
  process.once("SIGTERM", () => controller.abort());

  try {
    const result = await createPipeline({
      name: PIPELINE,
      destination: destination(),
      batchSize: integer("batch-size", options["batch-size"]),
    }).run(source, {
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
      `run-error ${JSON.stringify({ message: error.message, retryable: error.retryable, loadId: error.loadId, resources: error.resources })}`,
    );
    process.exitCode = 1;
  }
};

type Cell = string | number | bigint | boolean | null;

const cursorOf = (table: string) => (table === "orders" ? "updated_at" : "id");

const statsSql = (table: string, cursor: string) =>
  `SELECT count(*) AS rows, count(DISTINCT id) AS distinct_ids, max(${cursor}) AS max_cursor FROM ${table}`;

const loadIdsSql = (table: string) =>
  `SELECT DISTINCT _datatap_load_id AS load_id FROM ${table} ORDER BY load_id`;

const refundedSql = (table: string) =>
  `SELECT id FROM ${table} WHERE status = 'refunded' ORDER BY id`;

const sampleSql = (table: string) =>
  `SELECT id || ' ' || status || ' ' || updated_at AS line FROM ${table} ORDER BY id LIMIT 3`;

const lines = (rows: ReadonlyArray<Readonly<Record<string, Cell | Uint8Array>>>) =>
  rows.map((row) => String(row["line"]));

const toStats = (
  counted: Readonly<Record<string, Cell | Uint8Array>> | undefined,
  loadIds: ReadonlyArray<Readonly<Record<string, Cell | Uint8Array>>>,
  table: string,
): TableStats => {
  const maxCursor = counted?.["max_cursor"];

  return {
    rows: Number(counted?.["rows"]),
    distinctIds: Number(counted?.["distinct_ids"]),
    loadIds: loadIds.map((row) => {
      const loadId = row["load_id"];

      return typeof loadId === "string" ? loadId : null;
    }),
    maxCursor:
      maxCursor === undefined || maxCursor === null
        ? null
        : table === "orders"
          ? String(maxCursor)
          : Number(maxCursor),
  };
};

const stateOf = (
  row: Readonly<Record<string, Cell | Uint8Array>> | undefined,
): StoredState | "missing" => {
  const state = row?.["state"];

  return typeof state === "string" ? parseState(state) : "missing";
};

const snapshotSqlite = (path: string): Snapshot => {
  if (!existsSync(path)) {
    return {
      tables: Object.fromEntries(TABLES.map((table) => [table, "missing" as const])),
      refunded: [],
      sample: [],
      state: "missing",
    };
  }

  const database = new DatabaseSync(path, { readOnly: true });
  const all = (sql: string, ...parameters: ReadonlyArray<string>) =>
    database.prepare(sql).all(...parameters);
  const present = new Set(
    all("SELECT name FROM sqlite_master WHERE type = 'table'").map((row) => row["name"]),
  );
  const tables = Object.fromEntries(
    TABLES.map((table) => [
      table,
      present.has(table)
        ? toStats(
            all(statsSql(`"${table}"`, cursorOf(table)))[0],
            all(loadIdsSql(`"${table}"`)),
            table,
          )
        : ("missing" as const),
    ]),
  );
  const snapshot: Snapshot = {
    tables,
    refunded: present.has("orders")
      ? all(refundedSql("orders")).map((row) => Number(row["id"]))
      : [],
    sample: present.has("orders") ? lines(all(sampleSql("orders"))) : [],
    state: present.has("_datatap_state")
      ? stateOf(all("SELECT state FROM _datatap_state WHERE pipeline_name = ?", PIPELINE)[0])
      : "missing",
  };

  database.close();

  return snapshot;
};

const snapshotPostgres = async (connectionString: string, schema: string): Promise<Snapshot> => {
  const pool = new Pool({ connectionString });
  const all = async (sql: string, parameters: ReadonlyArray<string> = []) =>
    (await pool.query<Record<string, Cell>>(sql, [...parameters])).rows;
  const present = new Set(
    (
      await all("SELECT table_name FROM information_schema.tables WHERE table_schema = $1", [
        schema,
      ])
    ).map((row) => row["table_name"]),
  );
  const tables: Record<string, TableStats | "missing"> = {};

  for (const table of TABLES) {
    const qualified = `"${schema}"."${table}"`;

    tables[table] = present.has(table)
      ? toStats(
          (
            await all(
              `SELECT rows::int, distinct_ids::int, max_cursor::text FROM (${statsSql(qualified, cursorOf(table))}) AS counted`,
            )
          )[0],
          await all(loadIdsSql(qualified)),
          table,
        )
      : "missing";
  }

  const orders = `"${schema}".orders`;
  const snapshot: Snapshot = {
    tables,
    refunded: present.has("orders")
      ? (await all(refundedSql(orders))).map((row) => Number(row["id"]))
      : [],
    sample: present.has("orders") ? lines(await all(sampleSql(orders))) : [],
    state: present.has("_datatap_state")
      ? stateOf(
          (
            await all(
              `SELECT state::text AS state FROM "${schema}"._datatap_state WHERE pipeline_name = $1`,
              [PIPELINE],
            )
          )[0],
        )
      : "missing",
  };

  await pool.end();

  return snapshot;
};

const snapshot = async () => {
  if (options.sqlite !== undefined) {
    return { destination: "sqlite" as const, snapshot: snapshotSqlite(options.sqlite) };
  }

  if (options.postgres !== undefined) {
    return {
      destination: "postgres" as const,
      snapshot: await snapshotPostgres(options.postgres, options.schema),
    };
  }

  console.error("Pass --sqlite <file> or --postgres <url>");
  return process.exit(2);
};

const dump = async () => {
  console.log(JSON.stringify((await snapshot()).snapshot, null, 2));
};

const check = async (step: string | undefined) => {
  const evidence = options.evidence;

  if (step === undefined || evidence === undefined) {
    console.error("Usage: check <journey>/<step> --evidence DIR (--sqlite FILE | --postgres URL)");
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

const waitBlocked = async () => {
  if (options.postgres === undefined) {
    console.error("Pass --postgres <url>");
    process.exit(2);
  }

  const pool = new Pool({ connectionString: options.postgres });
  const deadline = Date.now() + 30_000;

  try {
    while (Date.now() < deadline) {
      const { rows } = await pool.query<{ readonly waiting: number }>(
        "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()",
      );

      if ((rows[0]?.waiting ?? 0) > 0) {
        console.log("blocked: a session is waiting on a lock");
        return;
      }

      await delay(100);
    }

    console.error("no session waited on a lock within 30s");
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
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
  await waitBlocked();
} else {
  console.error("Usage: node verify/pipeline.ts serve|run|dump|check|wait-blocked [options]");
  process.exitCode = 2;
}
