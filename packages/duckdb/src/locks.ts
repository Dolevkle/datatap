import type { DuckDBInstance } from "@duckdb/node-api";
import { Effect, Semaphore } from "effect";

interface DatabaseLocks {
  readonly setup: Semaphore.Semaphore;
  readonly table: (name: string) => Semaphore.Semaphore;
}

const makeLocks = (): DatabaseLocks => {
  const tables = new Map<string, Semaphore.Semaphore>();

  return {
    setup: Semaphore.makeUnsafe(1),
    table: (name) => {
      const existing = tables.get(name);

      if (existing !== undefined) {
        return existing;
      }

      const created = Semaphore.makeUnsafe(1);

      tables.set(name, created);

      return created;
    },
  };
};

interface FileLocks {
  readonly locks: DatabaseLocks;
  users: number;
}

const byFile = new Map<string, FileLocks>();

const byInstance = new WeakMap<DuckDBInstance, DatabaseLocks>();

const fileLocks = (file: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const entry = byFile.get(file) ?? { locks: makeLocks(), users: 0 };

      entry.users += 1;
      byFile.set(file, entry);

      return entry;
    }),
    (entry) =>
      Effect.sync(() => {
        entry.users -= 1;

        if (entry.users === 0) {
          byFile.delete(file);
        }
      }),
  ).pipe(Effect.map((entry) => entry.locks));

const instanceLocks = (instance: DuckDBInstance) =>
  Effect.sync(() => {
    const known = byInstance.get(instance) ?? makeLocks();

    byInstance.set(instance, known);

    return known;
  });

export const locksOf = (instance: DuckDBInstance, file: string | null) =>
  file === null ? instanceLocks(instance) : fileLocks(file);
