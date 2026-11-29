import { is } from "drizzle-orm";
import { SQLiteTable } from "drizzle-orm/sqlite-core";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const GENERATED_DIRECTORY = join(import.meta.dirname, "..", ".generated");

export const importTables = async (source: string) => {
  await mkdir(GENERATED_DIRECTORY, { recursive: true });

  const directory = await mkdtemp(join(GENERATED_DIRECTORY, "run-"));
  const file = join(directory, "schema.ts");

  try {
    await writeFile(file, source);

    const loaded: unknown = await import(pathToFileURL(file).href);

    return Object.fromEntries(
      typeof loaded === "object" && loaded !== null
        ? Object.entries(loaded).filter((entry): entry is [string, SQLiteTable] =>
            is(entry[1], SQLiteTable),
          )
        : [],
    );
  } finally {
    await rm(directory, { recursive: true });
  }
};
