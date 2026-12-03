import { datatap, resource } from "@datatap/core";
import type { TableSchema } from "@datatap/core";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parquetMetadataAsync, parquetReadObjects } from "hyparquet";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import type { FileFormat } from "./encoding.ts";
import { filesystem } from "./filesystem.ts";
import { manifestOf, readFirstFile, readTable } from "./filesystem.test-utils.ts";
import { localDirectory } from "./local-directory.ts";
import type { Storage } from "./storage.ts";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "datatap-filesystem-"));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

const FORMATS: ReadonlyArray<FileFormat> = ["jsonl", "parquet"];

const notes: TableSchema = {
  name: "notes",
  writeDisposition: "append",
  columns: [
    { name: "_datatap_load_id", type: "text", primaryKey: false },
    { name: "id", type: "bigint", primaryKey: false },
  ],
};

const storage = () => localDirectory(directory);

const fileKey = (table: string, format: FileFormat) =>
  new RegExp(`^${table}/[^/]+-[0-9a-z]{6}\\.${format}$`);

const filesOnDisk = (table: string) =>
  readdirSync(join(directory, table))
    .map((name) => `${table}/${name}`)
    .toSorted();

const failingAfterStateWrite = (inner: Storage): Storage => ({
  read: (key) => inner.read(key),
  upload: (key) => inner.upload(key),
  delete: (key) => inner.delete(key),
  write: async (key, body, condition) => {
    await inner.write(key, body, condition);
    throw new Error("connection reset after the state was written");
  },
});

const failingFirstDelete = (inner: Storage): Storage => {
  let deletes = 0;

  return {
    read: (key) => inner.read(key),
    write: (key, body, condition) => inner.write(key, body, condition),
    upload: (key) => inner.upload(key),
    delete: async (key) => {
      deletes += 1;

      if (deletes === 1) {
        throw new Error("first delete failed");
      }

      await inner.delete(key);
    },
  };
};

const failingFirstAbort = (inner: Storage): Storage => {
  let aborts = 0;

  return {
    read: (key) => inner.read(key),
    write: (key, body, condition) => inner.write(key, body, condition),
    delete: (key) => inner.delete(key),
    upload: async (key) => {
      const upload = await inner.upload(key);

      return {
        part: (bytes) => upload.part(bytes),
        complete: () => upload.complete(),
        abort: async () => {
          aborts += 1;
          await upload.abort();

          if (aborts === 1) {
            throw new Error("first abort reported a failure");
          }
        },
      };
    },
  };
};

const tags: TableSchema = { ...notes, name: "tags" };

const failingSecondCompletion = (inner: Storage): Storage => {
  let completions = 0;

  return {
    read: (key) => inner.read(key),
    write: (key, body, condition) => inner.write(key, body, condition),
    delete: (key) => inner.delete(key),
    upload: async (key) => {
      const upload = await inner.upload(key);

      return {
        part: (bytes) => upload.part(bytes),
        abort: () => upload.abort(),
        complete: async () => {
          completions += 1;

          if (completions === 2) {
            throw new Error("second completion failed");
          }

          await upload.complete();
        },
      };
    },
  };
};

describe.each(FORMATS)("filesystem destination writing %s", (format) => {
  const destination = () => filesystem({ storage: storage(), format });

  it("writes typed rows and lists the file in the state object", async () => {
    const issues = resource("issues", {
      load: () => [
        { id: 1, title: "Crash", open: true, score: 1.5, author: { login: "ada" } },
        {
          id: 2,
          title: null,
          open: false,
          score: 2,
          author: { login: "lin" },
        },
      ],
    });

    await datatap({ destination: destination() }).run(issues);

    expect(await readTable(storage(), "issues", format)).toStrictEqual([
      {
        id: 1,
        title: "Crash",
        open: true,
        score: 1.5,
        author__login: "ada",
      },
      { id: 2, title: null, open: false, score: 2, author__login: "lin" },
    ]);
  });

  it("appends a new file on every run", async () => {
    const tap = datatap({ destination: destination() });
    const rows = resource("rows", { load: () => [{ id: 1 }] });

    await tap.run(rows);
    await tap.run(rows);

    const manifest = await manifestOf(storage(), "rows");

    expect({
      files: manifest?.files,
      onDisk: filesOnDisk("rows"),
      rows: await readTable(storage(), "rows", format),
    }).toStrictEqual({
      files: [
        expect.stringMatching(fileKey("rows", format)),
        expect.stringMatching(fileKey("rows", format)),
      ],
      onDisk: manifest?.files.toSorted(),
      rows: [{ id: 1 }, { id: 1 }],
    });
  });

  it("replaces the rows of a replace resource and deletes the old files", async () => {
    const tap = datatap({ destination: destination() });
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

    const manifest = await manifestOf(storage(), "plans");

    expect({
      files: manifest?.files,
      onDisk: filesOnDisk("plans"),
      rows: await readTable(storage(), "plans", format),
    }).toStrictEqual({
      files: [expect.stringMatching(fileKey("plans", format))],
      onDisk: manifest?.files,
      rows: [{ id: 2, tier: "pro" }],
    });
  });

  it("keeps every batch when a later batch adds a column", async () => {
    const events = resource("events", {
      load: () => [{ id: 1 }, { id: 2, kind: "push" }],
    });

    await datatap({ destination: destination(), batchSize: 1 }).run(events);

    expect(await readTable(storage(), "events", format)).toStrictEqual([
      { id: 1 },
      { id: 2, kind: "push" },
    ]);
  });

  it("keeps incremental state between runs", async () => {
    const seen: Array<unknown> = [];
    const events = resource("events", {
      cursor: { field: "at" },
      load: ({ lastValue }) => {
        seen.push(lastValue);

        return [{ at: 1 }, { at: 2 }];
      },
    });

    await datatap({ destination: destination() }).run(events);
    await datatap({ destination: destination() }).run(events);

    expect(seen).toStrictEqual([undefined, 2]);
  });

  it("writes no files and no state when a resource fails", async () => {
    const broken = resource("broken", {
      async *load() {
        yield { id: 1 };
        throw new Error("boom");
      },
    });

    await expect(
      datatap({ destination: destination(), batchSize: 1 }).run(broken),
    ).rejects.toMatchObject({
      _tag: "RunError",
      cause: { _tag: "ExtractError" },
    });
    expect({
      tableFolder: existsSync(join(directory, "broken")),
      manifest: await manifestOf(storage(), "broken"),
      tmp: readdirSync(join(directory, "_datatap", "tmp")),
    }).toStrictEqual({ tableFolder: false, manifest: undefined, tmp: [] });
  });

  it("refuses merge resources with a hint", async () => {
    const tickets = resource("tickets", {
      write: "merge",
      primaryKey: "id",
      load: () => [{ id: 1 }],
    });

    await expect(datatap({ destination: destination() }).run(tickets)).rejects.toMatchObject({
      cause: {
        _tag: "DestinationError",
        kind: "data",
        hint: expect.stringContaining('write: "append"'),
      },
    });
    expect(existsSync(join(directory, "tickets"))).toBe(false);
  });

  it("removes its files and fails as transient when another run commits state first", async () => {
    const connection = await destination().connect();
    const slow = await connection.begin();
    const fast = await connection.begin();
    await slow.claim("notes", new AbortController().signal);
    await fast.claim("notes", new AbortController().signal);
    await slow.insert(notes, [{ _datatap_load_id: "slow", id: 1 }]);
    await fast.insert(notes, [{ _datatap_load_id: "fast", id: 2 }]);
    await fast.writeState("notes", "{}");
    await fast.commit(new AbortController().signal);
    await slow.writeState("notes", "{}");

    await expect(slow.commit(new AbortController().signal)).rejects.toMatchObject({
      _tag: "StateConflict",
      kind: "transient",
      hint: expect.stringContaining("The files this run wrote were removed"),
    });
    await connection.close();

    const manifest = await manifestOf(storage(), "notes");

    expect({
      files: manifest?.files,
      onDisk: filesOnDisk("notes"),
      rows: await readTable(storage(), "notes", format),
    }).toStrictEqual({
      files: [expect.stringMatching(fileKey("notes", format))],
      onDisk: manifest?.files,
      rows: [{ id: 2 }],
    });
  });

  it("still removes its other files when one delete fails after a state conflict", async () => {
    const connection = await filesystem({
      storage: failingFirstDelete(storage()),
      format,
    }).connect();
    const slow = await connection.begin();
    const fast = await connection.begin();
    await slow.claim("notes", new AbortController().signal);
    await fast.claim("notes", new AbortController().signal);
    await slow.insert(notes, [{ _datatap_load_id: "slow", id: 1 }]);
    await slow.insert(tags, [{ _datatap_load_id: "slow", id: 1 }]);
    await fast.writeState("notes", "{}");
    await fast.commit(new AbortController().signal);
    await slow.writeState("notes", "{}");

    await expect(slow.commit(new AbortController().signal)).rejects.toMatchObject({
      _tag: "StateConflict",
    });
    await connection.close();

    expect({
      notes: readdirSync(join(directory, "notes")).length,
      tags: readdirSync(join(directory, "tags")),
    }).toStrictEqual({ notes: 1, tags: [] });
  });

  it("still aborts its other uploads when one abort fails on rollback", async () => {
    const connection = await filesystem({
      storage: failingFirstAbort(storage()),
      format,
    }).connect();
    const transaction = await connection.begin();
    await transaction.claim("notes", new AbortController().signal);
    await transaction.insert(notes, [{ _datatap_load_id: "a", id: 1 }]);
    await transaction.insert(tags, [{ _datatap_load_id: "a", id: 1 }]);

    await transaction.rollback();
    await connection.close();

    expect(readdirSync(join(directory, "_datatap", "tmp"))).toStrictEqual([]);
  });

  it("removes its files and fails as transient when the state lock is held", async () => {
    mkdirSync(join(directory, "_datatap"));
    writeFileSync(join(directory, "_datatap", "rows.json.lock"), "");
    const rows = resource("rows", { load: () => [{ id: 1 }] });

    await expect(datatap({ destination: destination() }).run(rows)).rejects.toMatchObject({
      cause: {
        _tag: "DestinationError",
        kind: "transient",
        hint: expect.stringContaining("delete the .lock file"),
      },
    });
    expect(readdirSync(join(directory, "rows"))).toStrictEqual([]);
  });

  it("keeps its files when the state write fails in a way that may have written it", async () => {
    const rows = resource("rows", { load: () => [{ id: 1 }] });

    await expect(
      datatap({
        destination: filesystem({ storage: failingAfterStateWrite(storage()), format }),
      }).run(rows),
    ).rejects.toMatchObject({ _tag: "RunError" });
    expect(await readTable(storage(), "rows", format)).toStrictEqual([{ id: 1 }]);
  });

  it("fails with a data error when the state object is not datatap state", async () => {
    mkdirSync(join(directory, "_datatap"));
    writeFileSync(join(directory, "_datatap", "rows.json"), "not json");
    const rows = resource("rows", { load: () => [{ id: 1 }] });

    await expect(datatap({ destination: destination() }).run(rows)).rejects.toMatchObject({
      cause: {
        _tag: "DestinationError",
        kind: "data",
        hint: expect.stringContaining("Restore it from a backup"),
      },
    });
  });

  it("names each file after the table and the load id", async () => {
    const rows = resource("rows", { load: () => [{ id: 1 }] });

    const result = await datatap({ destination: destination() }).run(rows);

    expect((await manifestOf(storage(), "rows"))?.files).toStrictEqual([
      expect.stringMatching(new RegExp(`^rows/${result.loadId}-[0-9a-z]{6}\\.${format}$`)),
    ]);
  });

  it("names the folder of a table with letters outside ASCII exactly as the table", async () => {
    const rows = resource("Café Orders", { load: () => [{ id: 1 }] });

    await datatap({ destination: destination() }).run(rows);

    expect(readdirSync(directory).toSorted()).toStrictEqual(["_datatap", "café_orders"]);
  });

  it("writes one file for many batches of the same columns", async () => {
    const rows = resource("rows", { load: () => [{ id: 1 }, { id: 2 }, { id: 3 }] });

    await datatap({ destination: destination(), batchSize: 1 }).run(rows);

    expect({
      files: (await manifestOf(storage(), "rows"))?.files,
      rows: await readTable(storage(), "rows", format),
    }).toStrictEqual({
      files: [expect.stringMatching(fileKey("rows", format))],
      rows: [{ id: 1 }, { id: 2 }, { id: 3 }],
    });
  });

  it("empties a replace resource when a run loads no rows", async () => {
    const tap = datatap({ destination: destination() });
    let run = 0;
    const plans = resource("plans", {
      write: "replace",
      load: () => {
        run += 1;

        return run === 1 ? [{ id: 1 }] : [];
      },
    });

    await tap.run(plans);
    await tap.run(plans);

    expect(await readTable(storage(), "plans", format)).toStrictEqual([]);
    expect(readdirSync(join(directory, "plans"))).toStrictEqual([]);
  });

  it("removes the files it completed when a later file fails to complete", async () => {
    const connection = await filesystem({
      storage: failingSecondCompletion(storage()),
      format,
    }).connect();
    const transaction = await connection.begin();
    await transaction.claim("notes", new AbortController().signal);
    await transaction.insert(notes, [{ _datatap_load_id: "a", id: 1 }]);
    await transaction.insert({ ...notes, name: "other" }, [{ _datatap_load_id: "a", id: 2 }]);
    await transaction.writeState("notes", "{}");

    await expect(transaction.commit(new AbortController().signal)).rejects.toThrow(
      "second completion failed",
    );
    await transaction.rollback();
    await connection.close();

    expect({
      notes: readdirSync(join(directory, "notes")),
      tmp: readdirSync(join(directory, "_datatap", "tmp")),
      manifest: await manifestOf(storage(), "notes"),
    }).toStrictEqual({ notes: [], tmp: [], manifest: undefined });
  });
});

describe("filesystem destination when a batch adds a column", () => {
  const events = resource("events", {
    load: () => [{ id: 1 }, { id: 2, kind: "push" }],
  });

  it("starts a new Parquet file for the new schema", async () => {
    await datatap({
      destination: filesystem({ storage: storage(), format: "parquet" }),
      batchSize: 1,
    }).run(events);

    expect({
      files: (await manifestOf(storage(), "events"))?.files,
      rows: await readTable(storage(), "events", "parquet"),
    }).toStrictEqual({
      files: [
        expect.stringMatching(fileKey("events", "parquet")),
        expect.stringMatching(fileKey("events", "parquet")),
      ],
      rows: [{ id: 1 }, { id: 2, kind: "push" }],
    });
  });

  it("starts a new Parquet file when a value of another type makes a variant column", async () => {
    const codes = resource("codes", {
      load: () => [
        { id: 1, code: 7 },
        { id: 2, code: "x7" },
      ],
    });

    await datatap({
      destination: filesystem({ storage: storage(), format: "parquet" }),
      batchSize: 1,
    }).run(codes);

    expect(await readTable(storage(), "codes", "parquet")).toStrictEqual([
      { id: 1, code: 7 },
      { id: 2, code: null, code__v_text: "x7" },
    ]);
  });

  it("keeps writing the same JSON Lines file", async () => {
    await datatap({
      destination: filesystem({ storage: storage(), format: "jsonl" }),
      batchSize: 1,
    }).run(events);

    expect({
      files: (await manifestOf(storage(), "events"))?.files,
      rows: await readTable(storage(), "events", "jsonl"),
    }).toStrictEqual({
      files: [expect.stringMatching(fileKey("events", "jsonl"))],
      rows: [{ id: 1 }, { id: 2, kind: "push" }],
    });
  });
});

const huge = resource("ledger", { load: () => [{ id: 9_007_199_254_740_993n }] });

describe("filesystem destination with integers above 2^53", () => {
  it("writes them as exact JSON numbers in JSON Lines", async () => {
    await datatap({
      destination: filesystem({ storage: storage(), format: "jsonl" }),
    }).run(huge);

    expect(new TextDecoder().decode(await readFirstFile(storage(), "ledger"))).toContain(
      '"id":9007199254740993}',
    );
  });

  it("writes them as exact INT64 values in Parquet", async () => {
    await datatap({
      destination: filesystem({ storage: storage(), format: "parquet" }),
    }).run(huge);
    const body = await readFirstFile(storage(), "ledger");
    const buffer = new ArrayBuffer(body?.length ?? 0);
    new Uint8Array(buffer).set(body ?? new Uint8Array());

    expect(await parquetReadObjects({ file: buffer, columns: ["id"] })).toStrictEqual([
      { id: 9_007_199_254_740_993n },
    ]);
  });
});

describe("filesystem destination writing parquet", () => {
  it("annotates columns so other readers see text, JSON and UTC timestamps", async () => {
    const events = resource("events", {
      load: () => [{ name: "push", at: "2026-01-02T03:04:05.123456+02:00", tags: ["infra"] }],
    });

    await datatap({
      destination: filesystem({ storage: storage(), format: "parquet" }),
    }).run(events);
    const body = await readFirstFile(storage(), "events");
    const buffer = new ArrayBuffer(body?.length ?? 0);
    new Uint8Array(buffer).set(body ?? new Uint8Array());
    const columns = Object.fromEntries(
      (await parquetMetadataAsync(buffer)).schema.map((element) => [element.name, element]),
    );

    expect({
      name: columns["name"]?.converted_type?.toLowerCase(),
      tags: columns["tags"]?.converted_type,
      at: columns["at"]?.logical_type,
      rows: await parquetReadObjects({ file: buffer, columns: ["at", "tags"], utf8: true }),
    }).toStrictEqual({
      name: "utf8",
      tags: "JSON",
      at: { type: "TIMESTAMP", isAdjustedToUTC: true, unit: "MICROS" },
      rows: [{ at: new Date("2026-01-02T01:04:05.123Z"), tags: ["infra"] }],
    });
  });

  it("rejects a value that does not fit its column as a data error", async () => {
    const connection = await filesystem({
      storage: localDirectory(directory),
      format: "parquet",
    }).connect();
    const transaction = await connection.begin();

    await expect(
      transaction.insert(notes, [{ _datatap_load_id: "x", id: "seven" }]),
    ).rejects.toMatchObject({
      _tag: "UnwritableValue",
      kind: "data",
      hint: expect.stringContaining("Convert the value where the resource builds its records"),
    });
    await transaction.rollback();
    await connection.close();
  });
});
