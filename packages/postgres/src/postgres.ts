import type { Destination, DestinationTransaction, Row, TableSchema } from "@datatap/core";
import { Pool } from "pg";
import type { PoolClient } from "pg";

import { quote } from "./identifiers.ts";
import { addColumnsSql, batches, createTableSql, rowValues, writeRowsSql } from "./sql.ts";

/**
 * Where the Postgres destination writes: a connection string, or a `pg` `Pool` you already
 * created. Tables and the `_datatap_state` table go in `schema`, which defaults to `public` and is
 * created if it does not exist.
 */
export type PostgresOptions =
  | { readonly connectionString: string; readonly schema?: string | undefined }
  | { readonly pool: Pool; readonly schema?: string | undefined };

const writeRows = async (
  client: PoolClient,
  schema: string,
  table: TableSchema,
  rows: ReadonlyArray<Row>,
  mode: "insert" | "upsert",
) => {
  for (const batch of batches(table, rows)) {
    await client.query(writeRowsSql(schema, table, batch.length, mode), rowValues(table, batch));
  }
};

const transaction = (
  client: PoolClient,
  schema: string,
  stateTable: string,
): DestinationTransaction => ({
  applySchemaChanges: async (changes) => {
    for (const change of changes) {
      await client.query(
        change.kind === "create-table"
          ? createTableSql(schema, change.table)
          : addColumnsSql(schema, change.table, change.columns),
      );
    }
  },
  truncate: async (table) => {
    await client.query(`DELETE FROM ${quote(schema)}.${quote(table.name)}`);
  },
  insert: async (table, rows) => {
    await writeRows(client, schema, table, rows, "insert");
  },
  upsert: async (table, rows) => {
    await writeRows(client, schema, table, rows, "upsert");
  },
  writeState: async (pipeline, state) => {
    await client.query(
      `INSERT INTO ${stateTable} (pipeline_name, state, updated_at) VALUES ($1, $2::jsonb, now()) ON CONFLICT (pipeline_name) DO UPDATE SET state = EXCLUDED.state, updated_at = EXCLUDED.updated_at`,
      [pipeline, state],
    );
  },
  commit: async () => {
    await client.query("COMMIT");
  },
  rollback: async () => {
    await client.query("ROLLBACK");
  },
});

/**
 * A Postgres destination for Supabase, Neon, RDS or any Postgres 13+. Columns get native types
 * (`bigint`, `double precision`, `boolean`, `timestamptz`, `jsonb`, `text`), schema changes run
 * inside the load transaction, and names longer than 63 characters are shortened with a stable hash.
 * When you pass `pool`, the pool stays yours to end.
 */
export const postgres = (options: PostgresOptions): Destination => ({
  name: "postgres",
  connect: async () => {
    const schema = options.schema ?? "public";
    const stateTable = `${quote(schema)}.${quote("_datatap_state")}`;
    const owned = "connectionString" in options;
    const pool =
      "pool" in options
        ? options.pool
        : new Pool({ connectionString: options.connectionString, max: 1 });
    const client = await pool.connect();

    const close = async () => {
      client.release();

      if (owned) {
        await pool.end();
      }
    };

    try {
      await client.query(`CREATE SCHEMA IF NOT EXISTS ${quote(schema)}`);
      await client.query(
        `CREATE TABLE IF NOT EXISTS ${stateTable} (pipeline_name text PRIMARY KEY, state jsonb NOT NULL, updated_at timestamptz NOT NULL)`,
      );
    } catch (error) {
      await close();

      throw error;
    }

    return {
      readState: async (pipeline) => {
        const result = await client.query<{ readonly state: string }>(
          `SELECT state::text AS state FROM ${stateTable} WHERE pipeline_name = $1`,
          [pipeline],
        );

        return result.rows[0]?.state;
      },
      begin: async () => {
        await client.query("BEGIN");

        return transaction(client, schema, stateTable);
      },
      close,
    };
  },
});
