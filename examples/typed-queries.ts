import { count, desc, eq } from "drizzle-orm";
import { drizzle as drizzlePostgres } from "drizzle-orm/node-postgres";
import { drizzle as drizzleSqlite } from "drizzle-orm/sqlite-proxy";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";

import { issues as postgresIssues } from "./generated/postgres/drizzle.ts";
import type { IssuesRow as PostgresIssue } from "./generated/postgres/drizzle.ts";
import type { IssuesRow as PostgresDriverRow } from "./generated/postgres/types.ts";
import { issues as sqliteIssues } from "./generated/sqlite/drizzle.ts";
import type { IssuesRow as SqliteIssue } from "./generated/sqlite/drizzle.ts";

const sqlitePath = process.argv[2] ?? "typed-tables.db";
const databaseUrl = process.env["DATABASE_URL"];

const toInput = (value: unknown): SQLInputValue => {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint"
  ) {
    return value;
  }

  throw new TypeError(`SQLite cannot bind a ${typeof value} parameter.`);
};

const database = new DatabaseSync(sqlitePath, { readOnly: true });

const sqliteDb = drizzleSqlite(async (sql, params, method) => {
  const statement = database.prepare(sql);
  const inputs = params.map(toInput);

  if (method === "run") {
    statement.run(...inputs);

    return { rows: [] };
  }

  if (method === "get") {
    const row = statement.get(...inputs);

    return { rows: row === undefined ? [] : Object.values(row) };
  }

  return { rows: statement.all(...inputs).map((row) => Object.values(row)) };
});

const sqliteRecent: Array<SqliteIssue> = await sqliteDb
  .select()
  .from(sqliteIssues)
  .orderBy(desc(sqliteIssues.updated_at))
  .limit(5);
const sqliteOpen = await sqliteDb
  .select({ total: count() })
  .from(sqliteIssues)
  .where(eq(sqliteIssues.state, "open"));

console.log(`sqlite: ${sqliteOpen[0]?.total ?? 0} open issues, most recently updated:`);
console.table(
  sqliteRecent.map(({ number, title, state, updated_at }) => ({
    number,
    title,
    state,
    updated_at,
  })),
);
database.close();

if (databaseUrl === undefined) {
  console.log("postgres: skipped, set DATABASE_URL to query Postgres too");
} else {
  const postgresDb = drizzlePostgres(databaseUrl);
  const postgresRecent: Array<PostgresIssue> = await postgresDb
    .select()
    .from(postgresIssues)
    .orderBy(desc(postgresIssues.updated_at))
    .limit(5);
  const postgresOpen = await postgresDb
    .select({ total: count() })
    .from(postgresIssues)
    .where(eq(postgresIssues.state, "open"));

  console.log(`postgres: ${postgresOpen[0]?.total ?? 0} open issues, most recently updated:`);
  console.table(
    postgresRecent.map(({ number, title, state, updated_at }) => ({
      number,
      title,
      state,
      updated_at,
    })),
  );

  const driverRows = await postgresDb.$client.query<PostgresDriverRow>(
    "SELECT * FROM github.issues ORDER BY updated_at DESC LIMIT 1",
  );

  const first = driverRows.rows[0];

  console.log(
    `raw pg row: id is a ${typeof first?.id}, updated_at.getFullYear() is ${first?.updated_at?.getFullYear()}`,
  );
  await postgresDb.$client.end();
}
