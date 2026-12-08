import { createClient } from "@clickhouse/client";
import { clickhouse } from "datatap/clickhouse";

import { quoted } from "./query.ts";

export interface ClickhouseTarget {
  readonly url: string;
  readonly database: string;
}

interface TargetOptions {
  readonly clickhouse?: string | undefined;
  readonly database: string;
}

export const clickhouseTarget = (options: TargetOptions): ClickhouseTarget | undefined =>
  options.clickhouse === undefined
    ? undefined
    : { url: options.clickhouse, database: options.database };

export const databaseUrl = ({ url, database }: ClickhouseTarget) => {
  const withDatabase = new URL(url);

  withDatabase.pathname = `/${database}`;

  return withDatabase.toString();
};

export const clickhouseDestination = (target: ClickhouseTarget) =>
  clickhouse({ url: databaseUrl(target) });

export const createDatabase = async (options: TargetOptions) => {
  const target = clickhouseTarget(options);

  if (target === undefined) {
    console.error("Usage: create-database --clickhouse <url> [--database NAME]");
    process.exitCode = 2;
    return;
  }

  const client = createClient({ url: target.url });

  try {
    await client.command({ query: `CREATE DATABASE IF NOT EXISTS ${quoted(target.database)}` });
    console.log(`created database ${target.database}`);
  } finally {
    await client.close();
  }
};
