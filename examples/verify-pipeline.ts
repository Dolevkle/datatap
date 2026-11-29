import { createPipeline, RunError } from "datatap";
import { postgres } from "datatap/postgres";
import { restApi } from "datatap/rest";
import { sqlite } from "datatap/sqlite";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { Pool } from "pg";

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
    touch: { type: "string", default: "0" },
    api: { type: "string" },
    sqlite: { type: "string" },
    postgres: { type: "string" },
    schema: { type: "string", default: "verify" },
    "batch-size": { type: "string", default: "50" },
    "full-refresh": { type: "boolean", default: false },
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

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");

    if (url.pathname === "/customers") {
      console.log(`served /customers rows=${customers.length}`);
      sendJson(response, customers, {});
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

    if (page === hangOnPage) {
      console.log(`hanging /orders page=${page} since=${since ?? "-"}`);
      return;
    }

    if (page === failOnPage) {
      console.log(`failing /orders page=${page} since=${since ?? "-"} status=503`);
      response.writeHead(503).end("verify harness: injected failure");
      return;
    }

    const next = new URL(url);
    next.host = request.headers.host ?? next.host;
    next.searchParams.set("page", String(page + 1));
    const hasNext = page * pageSize < matching.length;

    console.log(`served /orders page=${page} since=${since ?? "-"} rows=${rows.length}`);
    sendJson(response, rows, hasNext ? { link: `<${next.href}>; rel="next"` } : {});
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
      { name: "customers", write: "replace", primaryKey: "id" },
      {
        name: "orders",
        write: "merge",
        primaryKey: "id",
        endpoint: { path: "orders" },
        incremental: { field: "updated_at", param: "since", start: new Date(START).toISOString() },
      },
    ],
  });

  try {
    const result = await createPipeline({
      name: PIPELINE,
      destination: destination(),
      batchSize: integer("batch-size", options["batch-size"]),
    }).run(source, {
      fullRefresh: options["full-refresh"],
      onProgress: (event) => console.log(`progress ${JSON.stringify(event)}`),
    });

    console.log(`result ${JSON.stringify(result)}`);
  } catch (error) {
    if (!(error instanceof RunError)) {
      throw error;
    }

    console.log(
      `run-error ${JSON.stringify({ message: error.message, retryable: error.retryable, resources: error.resources })}`,
    );
    process.exitCode = 1;
  }
};

type Cell = string | number | bigint | boolean | null;

const prettyState = (row: Readonly<Record<string, Cell | Uint8Array>> | undefined) => {
  const resources = row?.["resources"];
  const updatedAt = row?.["updated_at"];

  return typeof resources === "string" && typeof updatedAt === "string"
    ? `${resources} (written ${updatedAt})`
    : "missing";
};

const counts = (table: string, cursor: string) =>
  `SELECT count(*) AS rows, count(DISTINCT id) AS distinct_ids, count(DISTINCT _datatap_load_id) AS loads, max(${cursor}) AS max_cursor FROM ${table}`;

const cursorOf = (table: string) => (table === "orders" ? "updated_at" : "id");

const dumpSqlite = (path: string) => {
  const database = new DatabaseSync(path, { readOnly: true });
  const present = new Set(
    database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => row["name"]),
  );
  const tables = Object.fromEntries(
    TABLES.map((table) => [
      table,
      present.has(table)
        ? database.prepare(counts(`"${table}"`, cursorOf(table))).get()
        : "missing",
    ]),
  );
  const state = present.has("_datatap_state")
    ? database
        .prepare(
          "SELECT json_extract(state, '$.resources') AS resources, updated_at FROM _datatap_state WHERE pipeline_name = ?",
        )
        .get(PIPELINE)
    : undefined;
  const sample = present.has("orders")
    ? database.prepare("SELECT id, status, updated_at FROM orders ORDER BY id LIMIT 3").all()
    : [];

  database.close();

  return { tables, sample, state: prettyState(state) };
};

const dumpPostgres = async (connectionString: string, schema: string) => {
  const pool = new Pool({ connectionString });
  const select = async (sql: string, parameters: ReadonlyArray<string> = []) =>
    (await pool.query<Record<string, Cell>>(sql, [...parameters])).rows;
  const present = new Set(
    (
      await select("SELECT table_name FROM information_schema.tables WHERE table_schema = $1", [
        schema,
      ])
    ).map((row) => row["table_name"]),
  );
  const tables: Record<string, Readonly<Record<string, Cell>> | "missing" | undefined> = {};

  for (const table of TABLES) {
    tables[table] = present.has(table)
      ? (
          await select(
            `SELECT rows::int, distinct_ids::int, loads::int, max_cursor::text FROM (${counts(`"${schema}"."${table}"`, cursorOf(table))}) AS counted`,
          )
        )[0]
      : "missing";
  }

  const state = present.has("_datatap_state")
    ? (
        await select(
          `SELECT (state -> 'resources')::text AS resources, updated_at::text FROM "${schema}"._datatap_state WHERE pipeline_name = $1`,
          [PIPELINE],
        )
      )[0]
    : undefined;
  const sample = present.has("orders")
    ? await select(
        `SELECT id, status, updated_at::text FROM "${schema}".orders ORDER BY id LIMIT 3`,
      )
    : [];

  await pool.end();

  return { tables, sample, state: prettyState(state) };
};

const print = (report: {
  readonly tables: unknown;
  readonly sample: unknown;
  readonly state: string;
}) => {
  console.log(`tables ${JSON.stringify(report.tables, null, 2)}`);
  console.log(`sample ${JSON.stringify(report.sample)}`);
  console.log(`state.resources ${report.state}`);
};

const dump = async () => {
  if (options.sqlite !== undefined) {
    print(dumpSqlite(options.sqlite));
  } else if (options.postgres !== undefined) {
    print(await dumpPostgres(options.postgres, options.schema));
  } else {
    console.error("Pass --sqlite <file> or --postgres <url>");
    process.exitCode = 2;
  }
};

const command = positionals[0];

if (command === "serve") {
  serve();
} else if (command === "run") {
  await run();
} else if (command === "dump") {
  await dump();
} else {
  console.error("Usage: vpx examples/verify-pipeline.ts serve|run|dump [options]");
  process.exitCode = 2;
}
