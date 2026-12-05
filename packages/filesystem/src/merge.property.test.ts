import { datatap, resource } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { BACKENDS } from "./backends.test-utils.ts";
import type { FileFormat } from "./encoding.ts";
import { filesystem } from "./filesystem.ts";
import { manifestOf, readTable } from "./filesystem.test-utils.ts";
import { listAll } from "./storage.ts";
import type { Storage } from "./storage.ts";

const FORMATS: ReadonlyArray<FileFormat> = ["jsonl", "parquet"];

const Change = Schema.Struct({
  id: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 12 })),
  value: Schema.Literals(["a", "b", "c", "d"]),
});

const Run = Schema.Struct({
  rows: Schema.Array(Change),
  batchSize: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 })),
});

type Run = typeof Run.Type;

type StoredRow = Readonly<Record<string, string | number | boolean | null>>;

const byId = (left: StoredRow, right: StoredRow) => Number(left["id"]) - Number(right["id"]);

const expectedRows = (runs: ReadonlyArray<Run>) => {
  const latest = new Map<number, string>();

  for (const change of runs.flatMap((run) => run.rows)) {
    latest.set(change.id, change.value);
  }

  return [...latest].map(([id, value]) => ({ id, value })).toSorted(byId);
};

const loadAll = async (storage: Storage, format: FileFormat, runs: ReadonlyArray<Run>) => {
  for (const run of runs) {
    const changes = resource("changes", {
      write: "merge",
      primaryKey: "id",
      load: () => run.rows.map((row) => ({ ...row })),
    });

    await datatap({ destination: filesystem({ storage, format }), batchSize: run.batchSize }).run(
      changes,
    );
  }

  return {
    rows: (await readTable(storage, "changes", format)).toSorted(byId),
    files: (await listAll(storage.list("changes/"))).map((object) => object.key).toSorted(),
    manifest: (await manifestOf(storage, "changes"))?.files.toSorted() ?? [],
  };
};

describe.each(BACKENDS)("merge on $name", (backend) => {
  describe.each(FORMATS)("into %s files", (format) => {
    it.effect.prop(
      "keeps the last row of every key across batches and runs, and only the manifest's files",
      [Schema.Array(Run)],
      ([runs]) =>
        Effect.gen(function* () {
          const storage = yield* backend.open;
          const stored = yield* Effect.promise(() => loadAll(storage, format, runs));

          expect({ rows: stored.rows, files: stored.files }).toStrictEqual({
            rows: expectedRows(runs),
            files: stored.manifest,
          });
        }).pipe(Effect.scoped),
      { arbitrary: { runs: backend.runs }, timeout: 120_000 },
    );
  });
});
