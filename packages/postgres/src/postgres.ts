import type { Destination, DestinationTransaction, Row, TableSchema } from "@datatap/core";
import { Client, Pool } from "pg";
import type { ClientConfig, PoolClient } from "pg";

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

const cancelBackend = async (config: ClientConfig, pid: number) => {
  const canceller = new Client(config);

  await canceller.connect();

  try {
    await canceller.query("SELECT pg_cancel_backend($1)", [pid]);
  } finally {
    await canceller.end();
  }
};

interface Session {
  readonly client: PoolClient;
  readonly schema: string;
  readonly stateTable: string;
  readonly cancel: () => Promise<void>;
}

const lockUntilCommit = async (
  session: Session,
  key: ReadonlyArray<string>,
  signal: AbortSignal,
) => {
  let cancelFailure: Promise<unknown> = Promise.resolve(undefined);
  const cancelOnAbort = () => {
    cancelFailure = session.cancel().then(
      () => undefined,
      (error: unknown) => error,
    );
  };

  signal.addEventListener("abort", cancelOnAbort, { once: true });

  try {
    await session.client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      JSON.stringify(key),
    ]);
  } finally {
    signal.removeEventListener("abort", cancelOnAbort);
  }

  const failure = await cancelFailure;

  if (failure !== undefined) {
    throw new Error("Cancelling the lock wait failed.", { cause: failure });
  }
};

const transaction = (session: Session): DestinationTransaction => {
  const { client, schema, stateTable } = session;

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
      await client.query("ROLLBACK");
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
    const clientConfig = "pool" in options ? options.pool.options : options;
    let pid = 0;

    const release = async (destroy: boolean) => {
      client.release(destroy);

      if (owned) {
        await pool.end();
      }
    };

    try {
      const backend = await client.query<{ readonly pid: number }>(
        "SELECT pg_backend_pid() AS pid",
      );
      pid = backend.rows[0]?.pid ?? 0;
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
          cancel: async () => cancelBackend(clientConfig, pid),
        });
      },
      close: async () => release(false),
    };
  },
});
