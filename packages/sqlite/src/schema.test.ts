import { createPipeline, defineResource } from "@datatap/core";
import { drizzleSchema, rowTypes } from "@datatap/codegen";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { importTables } from "./generated.test-utils.ts";
import { sqlite } from "./sqlite.ts";

let database: DatabaseSync;

beforeEach(() => {
  database = new DatabaseSync(":memory:");
});

afterEach(() => {
  database.close();
});

const toInput = (value: unknown): SQLInputValue => {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint"
  ) {
    return value;
  }

  throw new TypeError(`Unsupported ${typeof value} parameter.`);
};

const connect = () =>
  drizzle(async (sql, params, method) => {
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

const issues = defineResource({
  name: "issues",
  write: "merge",
  primaryKey: "id",
  load: () => [
    {
      id: 1,
      title: "Crash",
      open: true,
      score: 1.5,
      closed_at: "2026-01-02T03:04:05Z",
      labels: ["bug", "ui"],
    },
    { id: 2, title: "Typo", open: false, score: 2, closed_at: "2026-02-03T04:05:06Z", labels: [] },
  ],
});

const members = defineResource({
  name: "members",
  write: "merge",
  primaryKey: ["team", "user"],
  load: () => [{ team: "core", user: "ada" }],
});

const events = defineResource({ name: "events", load: () => [{ kind: "deploy" }] });

describe("sqlite schema output", () => {
  it("describes tables with the types the destination created", async () => {
    const pipeline = createPipeline({ name: "app", destination: sqlite({ database }) });

    await pipeline.run([issues, members, events]);

    const schema = await pipeline.schema();

    expect(schema.dialect).toBe("sqlite");
    expect(schema.namespace).toBeUndefined();
    expect(schema.tables.map(({ name }) => name)).toStrictEqual(["events", "issues", "members"]);
    expect(schema.tables[1]?.columns).toStrictEqual([
      {
        name: "_datatap_load_id",
        type: "text",
        sqlType: "TEXT",
        driverType: "string",
        primaryKey: false,
      },
      { name: "id", type: "bigint", sqlType: "INTEGER", driverType: "number", primaryKey: true },
      { name: "title", type: "text", sqlType: "TEXT", driverType: "string", primaryKey: false },
      { name: "open", type: "bool", sqlType: "INTEGER", driverType: "number", primaryKey: false },
      { name: "score", type: "double", sqlType: "REAL", driverType: "number", primaryKey: false },
      {
        name: "closed_at",
        type: "timestamp",
        sqlType: "TEXT",
        driverType: "string",
        primaryKey: false,
      },
      { name: "labels", type: "json", sqlType: "TEXT", driverType: "string", primaryKey: false },
    ]);
    expect(schema.tables[0]?.columns.some(({ primaryKey }) => primaryKey)).toBe(false);
    expect(
      schema.tables[2]?.columns.filter(({ primaryKey }) => primaryKey).map(({ name }) => name),
    ).toStrictEqual(["team", "user"]);
  });

  it("describes no tables before the first run without creating anything", async () => {
    const pipeline = createPipeline({ name: "fresh", destination: sqlite({ database }) });

    await expect(pipeline.schema()).resolves.toStrictEqual({
      dialect: "sqlite",
      namespace: undefined,
      tables: [],
    });
    expect(database.prepare("SELECT name FROM sqlite_master").all()).toStrictEqual([]);
  });

  it("writes row types that match the driver's values", async () => {
    const pipeline = createPipeline({ name: "app", destination: sqlite({ database }) });

    await pipeline.run(issues);

    expect(rowTypes(await pipeline.schema())).toBe(`export interface IssuesRow {
  _datatap_load_id: string | null;
  id: number;
  title: string | null;
  open: number | null;
  score: number | null;
  closed_at: string | null;
  labels: string | null;
}
`);
    expect(typeof database.prepare("SELECT open FROM issues").get()?.["open"]).toBe("number");
  });

  it("writes a Drizzle schema that reads the loaded rows", async () => {
    const pipeline = createPipeline({ name: "app", destination: sqlite({ database }) });

    await pipeline.run([issues, members, events]);

    const tables = await importTables(drizzleSchema(await pipeline.schema()));
    const db = connect();

    expect(Object.keys(tables)).toStrictEqual(["events", "issues", "members"]);

    const { issues: issuesTable, members: membersTable } = tables;

    if (issuesTable === undefined || membersTable === undefined) {
      throw new TypeError("The generated schema is missing a table.");
    }

    const rows = await db.select().from(issuesTable);

    expect(rows).toMatchObject([
      {
        id: 1,
        title: "Crash",
        open: true,
        score: 1.5,
        closed_at: "2026-01-02T03:04:05Z",
        labels: ["bug", "ui"],
      },
      {
        id: 2,
        title: "Typo",
        open: false,
        score: 2,
        closed_at: "2026-02-03T04:05:06Z",
        labels: [],
      },
    ]);
    expect(await db.select().from(membersTable)).toMatchObject([{ team: "core", user: "ada" }]);
  });
});
