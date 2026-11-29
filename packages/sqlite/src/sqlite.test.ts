import { createPipeline, defineResource } from "@datatap/core";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { sqlite } from "./sqlite.ts";

let database: DatabaseSync;

beforeEach(() => {
  database = new DatabaseSync(":memory:");
});

afterEach(() => {
  database.close();
});

const plain = (rows: ReadonlyArray<object>) => rows.map((row) => ({ ...row }));

const select = (sql: string) => plain(database.prepare(sql).all());

describe("sqlite destination", () => {
  it("creates tables and writes typed rows", async () => {
    const issues = defineResource({
      name: "issues",
      load: () => [{ id: 1, title: "Crash", open: true, score: 1.5, author: { login: "ada" } }],
    });

    await createPipeline({ name: "github", destination: sqlite({ database }) }).run(issues);

    expect(select("SELECT id, title, open, score, author__login FROM issues")).toStrictEqual([
      { id: 1, title: "Crash", open: 1, score: 1.5, author__login: "ada" },
    ]);
  });

  it("upserts merge tables by primary key", async () => {
    const pipeline = createPipeline({ name: "tickets", destination: sqlite({ database }) });
    let run = 0;
    const tickets = defineResource({
      name: "tickets",
      write: "merge",
      primaryKey: "id",
      load: () => {
        run += 1;

        return run === 1
          ? [
              { id: 1, status: "open" },
              { id: 2, status: "open" },
            ]
          : [{ id: 1, status: "closed" }];
      },
    });

    await pipeline.run(tickets);
    await pipeline.run(tickets);

    expect(select("SELECT id, status FROM tickets ORDER BY id")).toStrictEqual([
      { id: 1, status: "closed" },
      { id: 2, status: "open" },
    ]);
  });

  it("rejects a NULL primary key in merge tables", async () => {
    const tags = defineResource({
      name: "tags",
      write: "merge",
      primaryKey: "slug",
      load: () => [{ slug: "a" }],
    });

    await createPipeline({ name: "tags", destination: sqlite({ database }) }).run(tags);

    expect(() => database.exec("INSERT INTO tags (slug) VALUES (NULL)")).toThrow(
      /NOT NULL constraint failed: tags\.slug/,
    );
  });

  it("orders timestamps with different UTC offsets chronologically", async () => {
    const events = defineResource({
      name: "events",
      load: () => [
        { id: 1, at: "2026-01-02T03:04:05+02:00" },
        { id: 2, at: "2026-01-02T02:00:00Z" },
        { id: 3, at: "2026-01-01T21:30:00-05:00" },
      ],
    });

    await createPipeline({ name: "events", destination: sqlite({ database }) }).run(events);

    expect(select("SELECT id FROM events ORDER BY at")).toStrictEqual([
      { id: 1 },
      { id: 2 },
      { id: 3 },
    ]);
  });

  it("writes integer keys above 2^53 exactly", async () => {
    const accounts = defineResource({
      name: "accounts",
      write: "merge",
      primaryKey: "id",
      load: () => [{ id: 9_007_199_254_740_993n }],
    });

    await createPipeline({ name: "accounts", destination: sqlite({ database }) }).run(accounts);

    const statement = database.prepare("SELECT id FROM accounts");
    statement.setReadBigInts(true);

    expect(plain(statement.all())).toStrictEqual([{ id: 9_007_199_254_740_993n }]);
  });

  it("writes integer keys above 2^53 when the pipeline already has state", async () => {
    const pipeline = createPipeline({ name: "ledger", destination: sqlite({ database }) });
    const first = defineResource({ name: "first", load: () => [{ id: 1 }] });
    const accounts = defineResource({
      name: "accounts",
      write: "merge",
      primaryKey: "id",
      load: () => [{ id: 9_007_199_254_740_993n }],
    });

    await pipeline.run(first);
    await pipeline.run(accounts);

    const statement = database.prepare("SELECT id FROM accounts");
    statement.setReadBigInts(true);

    expect(plain(statement.all())).toStrictEqual([{ id: 9_007_199_254_740_993n }]);
  });

  it("adds columns and replaces rows across runs", async () => {
    const pipeline = createPipeline({ name: "plans", destination: sqlite({ database }) });
    let run = 0;
    const plans = defineResource({
      name: "plans",
      write: "replace",
      load: () => {
        run += 1;

        return run === 1 ? [{ id: 1 }] : [{ id: 2, tier: "pro" }];
      },
    });

    await pipeline.run(plans);
    await pipeline.run(plans);

    expect(select("SELECT id, tier FROM plans")).toStrictEqual([{ id: 2, tier: "pro" }]);
  });

  it("keeps incremental state in the database between runs", async () => {
    const seen: Array<unknown> = [];
    const events = defineResource({
      name: "events",
      incremental: { field: "at" },
      load: ({ lastValue }) => {
        seen.push(lastValue);

        return [{ at: 1 }, { at: 2 }];
      },
    });

    await createPipeline({ name: "sync", destination: sqlite({ database }) }).run(events);
    await createPipeline({ name: "sync", destination: sqlite({ database }) }).run(events);

    expect(seen).toStrictEqual([undefined, 2]);
    expect(select("SELECT at FROM events")).toStrictEqual([{ at: 1 }, { at: 2 }]);
    expect(select("SELECT pipeline_name FROM _datatap_state")).toStrictEqual([
      { pipeline_name: "sync" },
    ]);
  });

  it("rolls back the table and state when a resource fails", async () => {
    const broken = defineResource({
      name: "broken",
      async *load() {
        yield { id: 1 };
        throw new Error("boom");
      },
    });

    await expect(
      createPipeline({ name: "broken", destination: sqlite({ database }) }).run(broken),
    ).rejects.toMatchObject({ _tag: "RunError", cause: { _tag: "ExtractError" } });
    expect(select("SELECT name FROM sqlite_master WHERE name = 'broken'")).toStrictEqual([]);
    expect(select("SELECT * FROM _datatap_state")).toStrictEqual([]);
  });
});

describe("sqlite destination with a file path", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "datatap-sqlite-"));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it("opens and closes its own connection on every run", async () => {
    const path = join(directory, "data.db");
    const pipeline = createPipeline({ name: "file", destination: sqlite({ path }) });
    const rows = defineResource({ name: "rows", load: () => [{ id: 1 }] });

    await pipeline.run(rows);
    await pipeline.run(rows);

    const file = new DatabaseSync(path);

    expect(plain(file.prepare("SELECT id FROM rows").all())).toStrictEqual([{ id: 1 }, { id: 1 }]);
    file.close();
  });
});
