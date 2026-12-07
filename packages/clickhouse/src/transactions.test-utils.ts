import type {
  Destination,
  DestinationConnection,
  DestinationTransaction,
  TableSchema,
} from "@datatap/core";
import type { ClickHouseClient } from "@clickhouse/client";
import { AdversarialText } from "@datatap/testing/generators";
import { Schema } from "effect";

import { select } from "./clickhouse.test-utils.ts";

export type Write = "append" | "merge" | "replace";

export type Item = { readonly id: number; readonly v: string };

const Items = Schema.Array(
  Schema.Struct({
    id: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 })),
    v: AdversarialText.check(Schema.isMaxLength(6)),
  }),
).check(Schema.isMaxLength(4));

export const Batches = Schema.Array(Items).check(Schema.isMaxLength(3));

export const signal: AbortSignal = new AbortController().signal;

export const tableOf = (name: string, write: Write): TableSchema => ({
  name,
  writeDisposition: write,
  columns: [
    { name: "id", type: "bigint", primaryKey: write === "merge" },
    { name: "v", type: "text", primaryKey: false },
  ],
});

const lastPerKey = (items: ReadonlyArray<Item>) => [
  ...new Map(items.map((item) => [item.id, item])).values(),
];

const byItem = (left: Item, right: Item) =>
  left.id - right.id || (left.v < right.v ? -1 : left.v > right.v ? 1 : 0);

export const sorted = (items: ReadonlyArray<Item>) =>
  items.map(({ id, v }) => ({ id, v })).toSorted(byItem);

export const folded = (
  write: Write,
  current: ReadonlyArray<Item>,
  batches: ReadonlyArray<ReadonlyArray<Item>>,
): ReadonlyArray<Item> => {
  const written = batches.flatMap((batch) => (write === "merge" ? lastPerKey(batch) : batch));

  if (write === "append") {
    return [...current, ...written];
  }

  return write === "replace" ? written : lastPerKey([...current, ...written]);
};

export interface Staged {
  readonly transaction: DestinationTransaction;
  readonly state: string | undefined;
}

export const stageWrites = async (
  connection: DestinationConnection,
  table: TableSchema,
  existing: boolean,
  batches: ReadonlyArray<ReadonlyArray<Item>>,
  state: string,
): Promise<Staged> => {
  const transaction = await connection.begin();
  const claimed = await transaction.claim(table.name, signal);

  if (existing) {
    if (table.writeDisposition === "replace") {
      await transaction.truncate(table);
    }
  } else {
    await transaction.applySchemaChanges([{ kind: "create-table", table }]);
  }

  for (const batch of batches) {
    if (table.writeDisposition === "merge") {
      await transaction.upsert(table, lastPerKey(batch));
    } else {
      await transaction.insert(table, batch);
    }
  }

  await transaction.writeState(table.name, state);

  return { transaction, state: claimed };
};

export const commitRound = async (
  destination: Destination,
  table: TableSchema,
  existing: boolean,
  batches: ReadonlyArray<ReadonlyArray<Item>>,
  state: string,
) => {
  const connection = await destination.connect();
  const staged = await stageWrites(connection, table, existing, batches, state);

  await staged.transaction.commit(signal);
  await connection.close();
};

const StoredItems = Schema.Array(Schema.Struct({ id: Schema.FiniteFromString, v: Schema.String }));

export const readItems = async (
  client: ClickHouseClient,
  table: TableSchema,
): Promise<ReadonlyArray<Item>> => {
  const final = table.writeDisposition === "merge" ? " FINAL" : "";
  const rows = await select(client, `SELECT id, v FROM \`${table.name}\`${final}`);

  return sorted(Schema.decodeUnknownSync(StoredItems)(rows));
};

export const settled = (work: Promise<unknown>) =>
  work.then(
    () => "committed",
    (error: unknown) => error,
  );
