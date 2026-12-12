import type {
  Destination,
  DestinationConnection,
  DestinationTransaction,
  TableSchema,
} from "@datatap/core";
import { AdversarialText } from "@datatap/testing/generators";
import { Schema } from "effect";

import { COMMIT } from "./scripts.ts";

export type Write = "append" | "merge" | "replace";

export const WriteMode = Schema.Literals(["append", "merge", "replace"]);

export type Item = { readonly id: number; readonly v: string };

const Items = Schema.Array(
  Schema.Struct({
    id: Schema.Literals([0, 1, 2, 3, 4]),
    v: AdversarialText.check(Schema.isMaxLength(6)),
  }),
).check(Schema.isMaxLength(4));

export const Batches = Schema.Array(Items).check(Schema.isMaxLength(3));

export const Gone = Schema.Array(Schema.Literals([0, 1, 2, 3, 4])).check(Schema.isMaxLength(4));

export const signal: AbortSignal = new AbortController().signal;

export const tableOf = (name: string, write: Write): TableSchema => ({
  name,
  writeDisposition: write,
  columns: [
    { name: "id", type: "bigint", primaryKey: true },
    { name: "v", type: "text", primaryKey: false },
  ],
});

export const cached = (
  table: string,
  write: Write,
  current: Readonly<Record<string, Item>>,
  batches: ReadonlyArray<ReadonlyArray<Item>>,
  gone: ReadonlyArray<number> = [],
): Readonly<Record<string, Item>> =>
  Object.fromEntries(
    [
      ...(write === "replace" ? [] : Object.entries(current)),
      ...batches.flat().map(({ id, v }) => [`${table}:${id}`, { id, v }] as const),
    ]
      .filter(([key]) => !gone.some((id) => key === `${table}:${id}`))
      .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
  );

export const deleteIds = async (
  transaction: DestinationTransaction,
  table: TableSchema,
  ids: ReadonlyArray<number>,
) => {
  if (transaction.delete === undefined) {
    throw new Error("The redis destination has no delete.");
  }

  await transaction.delete(
    table,
    ids.map((id) => ({ id })),
  );
};

export const stageWrites = async (
  connection: DestinationConnection,
  table: TableSchema,
  existing: boolean,
  batches: ReadonlyArray<ReadonlyArray<Item>>,
  state: string,
  gone: ReadonlyArray<number> = [],
): Promise<DestinationTransaction> => {
  const transaction = await connection.begin();

  await transaction.claim(table.name, signal);

  if (existing && table.writeDisposition === "replace") {
    await transaction.truncate(table);
  }

  for (const batch of batches) {
    await (table.writeDisposition === "merge"
      ? transaction.upsert(table, batch)
      : transaction.insert(table, batch));
  }

  if (gone.length > 0) {
    await deleteIds(transaction, table, gone);
  }

  await transaction.writeState(table.name, state);

  return transaction;
};

export const commitRound = async (
  destination: Destination,
  table: TableSchema,
  existing: boolean,
  batches: ReadonlyArray<ReadonlyArray<Item>>,
  state: string,
) => {
  const connection = await destination.connect();
  const transaction = await stageWrites(connection, table, existing, batches, state);

  await transaction.commit(signal);
  await connection.close();
};

export const settled = (work: Promise<unknown>) =>
  work.then(
    () => "committed",
    (error: unknown) => error,
  );

export const isCommit = (args: ReadonlyArray<string>) => args[1] === COMMIT;
