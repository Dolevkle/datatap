import { createClient, ClickHouseLogLevel } from "@clickhouse/client";
import type { ClickHouseClient, CommandParams, CommandResult } from "@clickhouse/client";
import { afterAll, beforeAll, inject } from "vite-plus/test";
import { Schema } from "effect";

import type { ClickhouseHandle } from "./client.ts";
import { clickhouse } from "./clickhouse.ts";

export const serverUrl = inject("clickhouseUrl");

export const quietClient = (url: string): ClickHouseClient =>
  createClient({ url, log: { level: ClickHouseLogLevel.OFF } });

const Rows = Schema.Array(Schema.Record(Schema.String, Schema.Unknown));

const decodeRows = Schema.decodeUnknownSync(Rows);

export const select = async (client: ClickHouseClient, query: string) => {
  const result = await client.query({
    query,
    format: "JSONEachRow",
    clickhouse_settings: { output_format_json_quote_64bit_integers: 1 },
  });

  return decodeRows(await result.json());
};

export const freshName = (prefix: string) => `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;

const withDatabaseUrl = (database: string) => {
  const url = new URL(serverUrl);

  url.pathname = `/${database}`;

  return url.toString();
};

export interface TestDatabase {
  readonly name: string;
  readonly url: string;
  readonly client: ClickHouseClient;
  readonly destination: () => ReturnType<typeof clickhouse>;
}

export const openDatabase = async (): Promise<TestDatabase> => {
  const name = freshName("t");
  const admin = quietClient(serverUrl);

  await admin.command({ query: `CREATE DATABASE ${name}` });
  await admin.close();

  const url = withDatabaseUrl(name);

  return {
    name,
    url,
    client: quietClient(url),
    destination: () => clickhouse({ url }),
  };
};

export const closeDatabase = async (database: TestDatabase) => {
  const admin = quietClient(serverUrl);

  await database.client.close();
  await admin.command({ query: `DROP DATABASE IF EXISTS ${database.name} SYNC` });
  await admin.close();
};

export const tableNames = async (client: ClickHouseClient) =>
  (
    await select(
      client,
      "SELECT name FROM system.tables WHERE database = currentDatabase() ORDER BY name",
    )
  ).map((row) => String(row["name"]));

export const useDatabase = () => {
  let opened: TestDatabase | undefined;

  beforeAll(async () => {
    opened = await openDatabase();
  });

  afterAll(async () => {
    if (opened !== undefined) {
      await closeDatabase(opened);
    }
  });

  return () => {
    if (opened === undefined) {
      throw new Error("The test database was not opened.");
    }

    return opened;
  };
};

export type Statement = (run: () => Promise<CommandResult>) => Promise<CommandResult>;

export const intercepting = (
  client: ClickHouseClient,
  around: (query: string, run: () => Promise<CommandResult>) => Promise<CommandResult>,
): ClickhouseHandle => ({
  command: (params: CommandParams) => around(params.query, () => client.command(params)),
  query: (params) => client.query(params),
});

export const when = (pattern: RegExp, action: Statement) => {
  let pending = true;

  return (query: string, run: () => Promise<CommandResult>) => {
    if (pending && pattern.test(query)) {
      pending = false;

      return action(run);
    }

    return run();
  };
};
