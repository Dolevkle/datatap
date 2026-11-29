import { drizzleSchema, rowTypes } from "@datatap/codegen";
import { createPipeline, defineResource } from "@datatap/core";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vite-plus/test";

import { importTables } from "./generated.test-utils.ts";
import { identifier } from "./identifiers.ts";
import { postgres } from "./postgres.ts";

const databaseUrl = inject("databaseUrl");

let pool: Pool;

beforeAll(() => {
  pool = new Pool({ connectionString: databaseUrl });
});

afterAll(async () => {
  await pool.end();
});

const freshSchema = () => `test_${crypto.randomUUID().replaceAll("-", "")}`;

const issues = defineResource({
  name: "issues",
  write: "merge",
  primaryKey: "id",
  load: () => [
    {
      id: 9_007_199_254_740_993n,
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
  ],
});

const members = defineResource({
  name: "members",
  write: "merge",
  primaryKey: ["team", "user"],
  load: () => [{ team: "core", user: "ada" }],
});

const longColumn = `a_column_with_a_name_that_is_longer_than_postgres_allows_${"x".repeat(20)}`;

const wide = defineResource({ name: "wide", load: () => [{ [longColumn]: "value" }] });

describe("postgres schema output", () => {
  it("describes tables with the types the destination created", async () => {
    const schema = freshSchema();
    const pipeline = createPipeline({
      name: "app",
      destination: postgres({ connectionString: databaseUrl, schema }),
    });

    await pipeline.run([issues, members]);

    const described = await pipeline.schema();

    expect(described.dialect).toBe("postgres");
    expect(described.namespace).toBe(schema);
    expect(described.tables.map(({ name }) => name)).toStrictEqual(["issues", "members"]);
    expect(described.tables[0]?.columns).toStrictEqual([
      {
        name: "_datatap_load_id",
        type: "text",
        sqlType: "text",
        driverType: "string",
        primaryKey: false,
      },
      { name: "id", type: "bigint", sqlType: "bigint", driverType: "string", primaryKey: true },
      { name: "title", type: "text", sqlType: "text", driverType: "string", primaryKey: false },
      { name: "open", type: "bool", sqlType: "boolean", driverType: "boolean", primaryKey: false },
      {
        name: "score",
        type: "double",
        sqlType: "double precision",
        driverType: "number",
        primaryKey: false,
      },
      {
        name: "closed_at",
        type: "timestamp",
        sqlType: "timestamptz",
        driverType: "Date",
        primaryKey: false,
      },
      { name: "labels", type: "json", sqlType: "jsonb", driverType: "unknown", primaryKey: false },
    ]);
    expect(
      described.tables[1]?.columns.filter(({ primaryKey }) => primaryKey).map(({ name }) => name),
    ).toStrictEqual(["team", "user"]);
  });

  it("describes the names postgres actually stored", async () => {
    const schema = freshSchema();
    const pipeline = createPipeline({
      name: "app",
      destination: postgres({ connectionString: databaseUrl, schema }),
    });

    await pipeline.run(wide);

    const physical = identifier(longColumn);
    const columns = (await pipeline.schema()).tables[0]?.columns.map(({ name }) => name);
    const stored = await pool.query<{ readonly column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'wide' ORDER BY ordinal_position",
      [schema],
    );

    expect(physical).not.toBe(longColumn);
    expect(columns).toStrictEqual(stored.rows.map(({ column_name: name }) => name));
    expect(columns).toContain(physical);
  });

  it("shortens multibyte schema names by bytes, as postgres does", async () => {
    const schema = "ü".repeat(40);
    const pipeline = createPipeline({
      name: "app",
      destination: postgres({ connectionString: databaseUrl, schema }),
    });

    await pipeline.run(defineResource({ name: "things", load: () => [{ a: 1 }] }));

    const { namespace } = await pipeline.schema();
    const stored = await pool.query<{ readonly table_schema: string }>(
      "SELECT table_schema FROM information_schema.tables WHERE table_name = 'things' AND table_schema = $1",
      [namespace],
    );

    expect(namespace).not.toBe(schema);
    expect(stored.rows).toHaveLength(1);
  });

  it("reads the schema with a role that can only select", async () => {
    const schema = freshSchema();

    await createPipeline({
      name: "app",
      destination: postgres({ connectionString: databaseUrl, schema }),
    }).run(defineResource({ name: "things", load: () => [{ a: 1 }] }));

    const role = `reader_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;

    await pool.query(`CREATE ROLE ${role} LOGIN PASSWORD 'reader'`);
    await pool.query(`GRANT USAGE ON SCHEMA "${schema}" TO ${role}`);
    await pool.query(`GRANT SELECT ON ALL TABLES IN SCHEMA "${schema}" TO ${role}`);

    const readerUrl = new URL(databaseUrl);

    readerUrl.username = role;
    readerUrl.password = "reader";

    const reader = createPipeline({
      name: "app",
      destination: postgres({ connectionString: readerUrl.toString(), schema }),
    });
    const described = await reader.schema();

    expect(described.tables.map(({ name }) => name)).toStrictEqual(["things"]);
  });

  it("describes no tables before the first run without creating anything", async () => {
    const schema = freshSchema();
    const pipeline = createPipeline({
      name: "fresh",
      destination: postgres({ connectionString: databaseUrl, schema }),
    });

    await expect(pipeline.schema()).resolves.toStrictEqual({
      dialect: "postgres",
      namespace: schema,
      tables: [],
    });

    const created = await pool.query(
      "SELECT 1 FROM information_schema.schemata WHERE schema_name = $1",
      [schema],
    );

    expect(created.rows).toHaveLength(0);
  });

  it("writes row types that match the driver's values", async () => {
    const schema = freshSchema();
    const pipeline = createPipeline({
      name: "app",
      destination: postgres({ connectionString: databaseUrl, schema }),
    });

    await pipeline.run(issues);

    expect(rowTypes(await pipeline.schema())).toBe(`export interface IssuesRow {
  _datatap_load_id: string | null;
  id: string;
  title: string | null;
  open: boolean | null;
  score: number | null;
  closed_at: Date | null;
  labels: unknown;
}
`);

    const stored = await pool.query<{ readonly id: unknown; readonly closed_at: unknown }>(
      `SELECT id, closed_at FROM "${schema}".issues ORDER BY id LIMIT 1`,
    );

    expect(typeof stored.rows[0]?.id).toBe("string");
    expect(stored.rows[0]?.closed_at).toBeInstanceOf(Date);
  });

  it("writes a Drizzle schema that reads the loaded rows", async () => {
    const schema = freshSchema();
    const pipeline = createPipeline({
      name: "app",
      destination: postgres({ connectionString: databaseUrl, schema }),
    });

    await pipeline.run([issues, members, wide]);

    const tables = await importTables(drizzleSchema(await pipeline.schema()));
    const db = drizzle(pool);

    expect(Object.keys(tables)).toStrictEqual(["issues", "members", "wide"]);

    const { issues: issuesTable, members: membersTable, wide: wideTable } = tables;

    if (issuesTable === undefined || membersTable === undefined || wideTable === undefined) {
      throw new TypeError("The generated schema is missing a table.");
    }

    const rows = await db.select().from(issuesTable);

    expect(rows).toHaveLength(2);
    expect(rows).toContainEqual(expect.objectContaining({ id: 9_007_199_254_740_993n }));
    expect(rows).toContainEqual(
      expect.objectContaining({
        id: 2n,
        title: "Typo",
        open: false,
        score: 2,
        closed_at: "2026-02-03 04:05:06+00",
        labels: [],
      }),
    );
    expect(await db.select().from(membersTable)).toMatchObject([{ team: "core", user: "ada" }]);
    expect(await db.select().from(wideTable)).toMatchObject([
      { [identifier(longColumn)]: "value" },
    ]);
  });
});
