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

interface Session {
  readonly client: PoolClient;
  readonly schema: string;
  readonly stateTable: string;
  readonly checksClosedConnections: boolean;
  readonly isDestroyed: () => boolean;
  readonly destroy: () => void;
}

const CLOSED_CONNECTION_CHECK_INTERVAL = "1s";

const FIRST_VERSION_CHECKING_CLOSED_CONNECTIONS = 140_000;

const cancelledLockWait = (signal: AbortSignal) =>
  new Error("Cancelled while waiting for a lock.", { cause: signal.reason });

const lockUntilCommit = async (
  session: Session,
  key: ReadonlyArray<string>,
  signal: AbortSignal,
) => {
  if (session.checksClosedConnections) {
    await session.client.query(
      `SET LOCAL client_connection_check_interval = '${CLOSED_CONNECTION_CHECK_INTERVAL}'`,
    );
  }

  signal.addEventListener("abort", session.destroy, { once: true });

  if (signal.aborted) {
    session.destroy();
  }

  try {
    await session.client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      JSON.stringify(key),
    ]);
  } catch (error) {
    throw signal.aborted ? cancelledLockWait(signal) : error;
  } finally {
    signal.removeEventListener("abort", session.destroy);
  }
};

const transaction = (session: Session): DestinationTransaction => {
  const { client, schema, stateTable, isDestroyed } = session;

  return {
    lockResource: async ({ pipeline, resource }, signal) => {
      await lockUntilCommit(session, ["datatap-resource", schema, pipeline, resource], signal);
    },
    lockState: async (pipeline, signal) => {
      await lockUntilCommit(session, ["datatap-state", schema, pipeline], signal);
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
      if (!isDestroyed()) {
        await client.query("ROLLBACK");
      }
    },
  };
};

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
    let released: "no" | "destroyed" | "returned" = "no";

    const releaseClient = (destroy: boolean) => {
      if (released === "no") {
        released = destroy ? "destroyed" : "returned";
        client.release(destroy);
      }
    };

    const release = async (destroy: boolean) => {
      releaseClient(destroy);

      if (owned) {
        await pool.end();
      }
    };

    let checksClosedConnections = false;

    try {
      const version = await client.query<{ readonly version: number }>(
        "SELECT current_setting('server_version_num')::int AS version",
      );
      checksClosedConnections =
        (version.rows[0]?.version ?? 0) >= FIRST_VERSION_CHECKING_CLOSED_CONNECTIONS;
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        JSON.stringify(["datatap-setup", schema]),
      ]);
      await client.query(`CREATE SCHEMA IF NOT EXISTS ${quote(schema)}`);
      await client.query(
        `CREATE TABLE IF NOT EXISTS ${stateTable} (pipeline_name text PRIMARY KEY, state jsonb NOT NULL, updated_at timestamptz NOT NULL)`,
      );
      await client.query("COMMIT");
    } catch (error) {
      await release(true);

      throw error;
    }

    return {
      readState: async (pipeline) => readState(client, stateTable, pipeline),
      begin: async () => {
        await client.query("BEGIN");

        return transaction({
          client,
          schema,
          stateTable,
          checksClosedConnections,
          isDestroyed: () => released === "destroyed",
          destroy: () => {
            releaseClient(true);
          },
        });
      },
      close: async () => release(false),
    };
  },
});
