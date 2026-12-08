import { clickhouse } from "./clickhouse.ts";
import { duckdb } from "./duckdb.ts";
import { filesystem } from "./filesystem.ts";
import { postgres } from "./postgres.ts";
import { sqlite } from "./sqlite.ts";
import type { VerifyTarget } from "./target.ts";

const declared = [sqlite, duckdb, postgres, clickhouse, filesystem] as const;

export type TargetName = (typeof declared)[number]["name"];

export const targets: ReadonlyArray<VerifyTarget & { readonly name: TargetName }> = declared;
