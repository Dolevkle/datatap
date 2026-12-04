import type { DuckDBInstance } from "@duckdb/node-api";
import { Semaphore } from "effect";

export interface DatabaseLocks {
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

const byFile = new Map<string, DatabaseLocks>();

const byInstance = new WeakMap<DuckDBInstance, DatabaseLocks>();

export const locksOf = (instance: DuckDBInstance, file: string | null) => {
  if (file !== null) {
    const known = byFile.get(file) ?? makeLocks();

    byFile.set(file, known);

    return known;
  }

  const known = byInstance.get(instance) ?? makeLocks();

  byInstance.set(instance, known);

  return known;
};
