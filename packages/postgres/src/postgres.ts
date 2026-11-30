import type { Destination, DestinationTransaction, Row, TableSchema } from "@datatap/core";
import { Pool } from "pg";
import type { PoolClient } from "pg";

import { quote } from "./identifiers.ts";
import { addColumnsSql, batches, createTableSql, rowValues, writeRowsSql } from "./sql.ts";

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

const readState = async (client: PoolClient, stateTable: string, pipeline: string) => {
  const result = await client.query<{ readonly state: string }>(
    `SELECT state::text AS state FROM ${stateTable} WHERE pipeline_name = $1`,
    [pipeline],
  );

  return result.rows[0]?.state;
};

const lockUntilCommit = async (client: PoolClient, key: ReadonlyArray<string>) => {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    JSON.stringify(key),
  ]);
};

const transaction = (
  client: PoolClient,
  schema: string,
  stateTable: string,
): DestinationTransaction => ({
  lockResource: async ({ pipeline, resource }) => {
    await lockUntilCommit(client, ["datatap-resource", schema, pipeline, resource]);
  },
  lockState: async (pipeline) => {
    await lockUntilCommit(client, ["datatap-state", schema, pipeline]);
  },
  readState: async (pipeline) => readState(client, stateTable, pipeline),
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
      readState: async (pipeline) => readState(client, stateTable, pipeline),
      begin: async () => {
        await client.query("BEGIN");

        return transaction(client, schema, stateTable);
      },
      close,
    };
  },
});
