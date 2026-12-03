import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Pool } from "pg";

import { parseState } from "./report.ts";
import type { Snapshot, StoredState, TableStats } from "./report.ts";

export const PIPELINE = "verify";
const TABLES = ["customers", "orders", "notes"];

type Cell = string | number | bigint | boolean | null;

const cursorOf = (table: string) => (table === "customers" ? "id" : "updated_at");

const statsSql = (table: string, cursor: string) =>
  `SELECT count(*) AS rows, count(DISTINCT id) AS distinct_ids, max(${cursor}) AS max_cursor FROM ${table}`;

const loadIdsSql = (table: string) =>
  `SELECT DISTINCT _datatap_load_id AS load_id FROM ${table} ORDER BY load_id`;

const refundedSql = (table: string) =>
  `SELECT id FROM ${table} WHERE status = 'refunded' ORDER BY id`;

const misparentedSql = (table: string, hasParentColumn: boolean, notDistinct: string) =>
  hasParentColumn
    ? `SELECT count(*) AS n FROM ${table} WHERE _customers_id ${notDistinct} id / 100`
    : `SELECT count(*) AS n FROM ${table}`;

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
        : table === "customers"
          ? Number(maxCursor)
          : String(maxCursor),
  };
};

const stateOf = (
  row: Readonly<Record<string, Cell | Uint8Array>> | undefined,
): StoredState | "missing" => {
  const state = row?.["state"];

  return typeof state === "string" ? parseState(state) : "missing";
};

export const snapshotSqlite = (path: string): Snapshot => {
  if (!existsSync(path)) {
    return {
      tables: Object.fromEntries(TABLES.map((table) => [table, "missing" as const])),
      refunded: [],
      sample: [],
      misparented: 0,
      state: "missing",
      strays: [],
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
    misparented: present.has("notes")
      ? Number(
          all(
            misparentedSql(
              "notes",
              all("SELECT name FROM pragma_table_info('notes')").some(
                (row) => row["name"] === "_customers_id",
              ),
              "IS NOT",
            ),
          )[0]?.["n"],
        )
      : 0,
    state: present.has("_datatap_state")
      ? stateOf(all("SELECT state FROM _datatap_state WHERE pipeline_name = ?", PIPELINE)[0])
      : "missing",
    strays: [],
  };

  database.close();

  return snapshot;
};

export const snapshotPostgres = async (
  connectionString: string,
  schema: string,
): Promise<Snapshot> => {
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
    misparented: present.has("notes")
      ? Number(
          (
            await all(
              misparentedSql(
                `"${schema}".notes`,
                (
                  await all(
                    "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'notes'",
                    [schema],
                  )
                ).some((row) => row["column_name"] === "_customers_id"),
                "IS DISTINCT FROM",
              ),
            )
          )[0]?.["n"],
        )
      : 0,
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
    strays: [],
  };

  await pool.end();

  return snapshot;
};
