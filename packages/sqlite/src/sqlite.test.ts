import { datatap, resource } from "@datatap/core";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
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
    const issues = resource("issues", {
      load: () => [{ id: 1, title: "Crash", open: true, score: 1.5, author: { login: "ada" } }],
    });

    await datatap({ destination: sqlite({ database }) }).run(issues);

    expect(select("SELECT id, title, open, score, author__login FROM issues")).toStrictEqual([
      { id: 1, title: "Crash", open: 1, score: 1.5, author__login: "ada" },
    ]);
  });

  it("deletes marked rows by a composite key, keeping a re-created key", async () => {
    const tap = datatap({ destination: sqlite({ database }) });
    let run = 0;
    const pages = resource("pages", {
      write: "merge",
      primaryKey: ["tenant", "slug"],
      deleted: (record: { readonly gone: boolean }) => record.gone,
      load: () => {
        run += 1;

        return run === 1
          ? [
              { tenant: 9_007_199_254_740_993n, slug: "a", gone: false },
              { tenant: 9_007_199_254_740_993n, slug: "b", gone: false },
              { tenant: 9_007_199_254_740_994n, slug: "a", gone: false },
            ]
          : [
              { tenant: 9_007_199_254_740_993n, slug: "a", gone: true },
              { tenant: 9_007_199_254_740_994n, slug: "b", gone: true },
              { tenant: 9_007_199_254_740_994n, slug: "a", gone: true },
              { tenant: 9_007_199_254_740_994n, slug: "a", gone: false },
            ];
      },
    });

    await tap.run(pages);
    const second = await tap.run(pages);

    expect(second.resources[0]?.deletedCount).toBe(3);
    expect(
      select("SELECT CAST(tenant AS TEXT) AS tenant, slug FROM pages ORDER BY tenant, slug"),
    ).toStrictEqual([
      { tenant: "9007199254740993", slug: "b" },
      { tenant: "9007199254740994", slug: "a" },
    ]);
  });

  it("upserts merge tables by primary key", async () => {
    const tap = datatap({ destination: sqlite({ database }) });
    let run = 0;
    const tickets = resource("tickets", {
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

    await tap.run(tickets);
    await tap.run(tickets);

    expect(select("SELECT id, status FROM tickets ORDER BY id")).toStrictEqual([
      { id: 1, status: "closed" },
      { id: 2, status: "open" },
    ]);
  });

  it("rejects a NULL primary key in merge tables", async () => {
    const tags = resource("tags", {
      write: "merge",
      primaryKey: "slug",
      load: () => [{ slug: "a" }],
    });

    await datatap({ destination: sqlite({ database }) }).run(tags);

    expect(() => database.exec("INSERT INTO tags (slug) VALUES (NULL)")).toThrow(
      /NOT NULL constraint failed: tags\.slug/,
    );
  });

  it("orders timestamps with different UTC offsets chronologically", async () => {
    const events = resource("events", {
      load: () => [
        { id: 1, at: "2026-01-02T03:04:05+02:00" },
        { id: 2, at: "2026-01-02T02:00:00Z" },
        { id: 3, at: "2026-01-01T21:30:00-05:00" },
      ],
    });

    await datatap({ destination: sqlite({ database }) }).run(events);

    expect(select("SELECT id FROM events ORDER BY at")).toStrictEqual([
      { id: 1 },
      { id: 2 },
      { id: 3 },
    ]);
  });

  it("writes integer keys above 2^53 when the table already has state", async () => {
    const tap = datatap({ destination: sqlite({ database }) });
    const first = resource("first", { load: () => [{ id: 1 }] });
    const accounts = resource("accounts", {
      write: "merge",
      primaryKey: "id",
      load: () => [{ id: 9_007_199_254_740_993n }],
    });

    await tap.run(first);
    await tap.run(accounts);

    const statement = database.prepare("SELECT id FROM accounts");
    statement.setReadBigInts(true);

    expect(plain(statement.all())).toStrictEqual([{ id: 9_007_199_254_740_993n }]);
  });

  it("adds columns and replaces rows across runs", async () => {
    const tap = datatap({ destination: sqlite({ database }) });
    let run = 0;
    const plans = resource("plans", {
      write: "replace",
      load: () => {
        run += 1;

        return run === 1 ? [{ id: 1 }] : [{ id: 2, tier: "pro" }];
      },
    });

    await tap.run(plans);
    await tap.run(plans);

    expect(select("SELECT id, tier FROM plans")).toStrictEqual([{ id: 2, tier: "pro" }]);
  });

  it("keeps incremental state in the database between runs", async () => {
    const seen: Array<unknown> = [];
    const events = resource("events", {
      cursor: { field: "at" },
      load: ({ lastValue }) => {
        seen.push(lastValue);

        return [{ at: 1 }, { at: 2 }];
      },
    });

    await datatap({ destination: sqlite({ database }) }).run(events);
    await datatap({ destination: sqlite({ database }) }).run(events);

    expect(seen).toStrictEqual([undefined, 2]);
    expect(select("SELECT at FROM events")).toStrictEqual([{ at: 1 }, { at: 2 }]);
    expect(select("SELECT table_name FROM _datatap_state")).toStrictEqual([
      { table_name: "events" },
    ]);
  });

  it("rolls back the table and state when a resource fails", async () => {
    const broken = resource("broken", {
      async *load() {
        yield { id: 1 };
        throw new Error("boom");
      },
    });

    await expect(datatap({ destination: sqlite({ database }) }).run(broken)).rejects.toMatchObject({
      _tag: "RunError",
      cause: { _tag: "ExtractError" },
    });
    expect(select("SELECT name FROM sqlite_master WHERE type = 'table'")).toStrictEqual([]);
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
    const tap = datatap({ destination: sqlite({ path }) });
    const rows = resource("rows", { load: () => [{ id: 1 }] });

    await tap.run(rows);
    await tap.run(rows);

    const file = new DatabaseSync(path);

    expect(plain(file.prepare("SELECT id FROM rows").all())).toStrictEqual([{ id: 1 }, { id: 1 }]);
    file.close();
  });

  it("closes its connection so a write-ahead log is cleaned up", async () => {
    const path = join(directory, "wal.db");
    const wal = new DatabaseSync(path);
    wal.exec("PRAGMA journal_mode = WAL");
    wal.close();

    await datatap({ destination: sqlite({ path }) }).run(
      resource("rows", { load: () => [{ id: 1 }] }),
    );

    expect(existsSync(`${path}-wal`)).toBe(false);
  });
});
