import { Schema } from "effect";

import type { Destination, Row } from "./destination.ts";
import { intBetween } from "./property.test-utils.ts";
import { position } from "./position.ts";
import { resource } from "./resource.ts";
import type { ResourceContext } from "./resource.ts";
import { StateJson } from "./state.ts";

export const Item = Schema.Union([
  Schema.Struct({ id: intBetween(0, 5), cursor: intBetween(0, 20) }),
  Schema.Literal("position"),
]);

export type Item = typeof Item.Type;

export const Items = Schema.Array(Item).check(Schema.isMaxLength(14));

export const Shape = Schema.Struct({
  write: Schema.Literals(["append", "merge"]),
  incremental: Schema.Literals(["cursor", "none"]),
  batchSize: intBetween(1, 3),
  pageSize: intBetween(1, 3),
});

export type Shape = typeof Shape.Type;

export interface Source {
  readonly crashAt?: number | undefined;
  readonly seen?: Array<Pick<ResourceContext, "lastValue" | "resumeFrom">> | undefined;
  readonly beforeItem?: ((index: number) => Promise<void>) | undefined;
  readonly pageSize?: number | undefined;
}

export const positional = (items: ReadonlyArray<Item>, source: Source = {}) =>
  async function* (context: ResourceContext) {
    const size = source.pageSize ?? 1;

    source.seen?.push({ lastValue: context.lastValue, resumeFrom: context.resumeFrom });

    for (let index = Number(context.resumeFrom ?? 0); index < items.length; index += size) {
      await source.beforeItem?.(index);

      const crashAt = source.crashAt ?? -1;

      if (crashAt >= index && crashAt < Math.min(index + size, items.length)) {
        throw new Error(`The source failed at item ${crashAt}.`);
      }

      const page = items
        .slice(index, index + size)
        .map((item, offset) =>
          item === "position" ? position(String(index + offset + 1)) : { ...item },
        );

      yield* size === 1 ? page : [page];
    }
  };

export const firstPageOf = (index: number, pageSize: number) => index - (index % pageSize);

export const shapedResource = (
  shape: Pick<Shape, "write" | "incremental"> & {
    readonly replace?: boolean;
    readonly start?: number;
  },
  load: (context: ResourceContext) => AsyncIterable<object>,
) => {
  const options = {
    primaryKey: "id",
    cursor: shape.incremental === "cursor" ? { field: "cursor", start: shape.start } : undefined,
    load,
  };

  if (shape.replace === true) {
    return resource("items", { ...options, write: "replace" });
  }

  return shape.write === "merge"
    ? resource("items", { ...options, write: "merge" })
    : resource("items", { ...options, write: "append" });
};

const LOAD_ID = "_datatap_load_id";

const decodeState = Schema.decodeUnknownSync(StateJson);

const ordered = (rows: ReadonlyArray<Row>) =>
  rows
    .map(({ [LOAD_ID]: _loadId, ...row }) => row)
    .toSorted((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));

export const stored = async (
  destination: Destination & { readonly rows: (table: string) => ReadonlyArray<Row> },
) => {
  const connection = await destination.connect();
  const raw = await connection.readState("items", new AbortController().signal);

  await connection.close();

  const state = raw === undefined ? undefined : decodeState(raw);

  return { state, rows: state?.schema === undefined ? [] : ordered(destination.rows("items")) };
};

export const recordsOf = (items: ReadonlyArray<Item>) =>
  items.filter((item): item is Exclude<Item, "position"> => item !== "position");

export const checkpointsOf = (items: ReadonlyArray<Item>, batchSize: number) => {
  const checkpoints: Array<number> = [];
  let rows = 0;

  for (const [index, item] of items.entries()) {
    if (item !== "position") {
      rows += 1;
    } else if (rows >= batchSize) {
      checkpoints.push(index);
      rows = 0;
    }
  }

  return checkpoints;
};

export const admittedAfter = (
  seed: ReadonlyArray<Exclude<Item, "position">>,
  incremental: Shape["incremental"],
) => {
  if (incremental === "none" || seed.length === 0) {
    return () => true;
  }

  const top = Math.max(...seed.map(({ cursor }) => cursor));
  const boundary = new Set(seed.flatMap(({ id, cursor }) => (cursor === top ? [id] : [])));

  return ({ id, cursor }: Exclude<Item, "position">) =>
    cursor > top || (cursor === top && !boundary.has(id));
};
