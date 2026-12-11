import type { Position } from "./position.ts";
import { normalizeIdentifier, requireName } from "./schema/naming.ts";
import type { CursorValue, KnownPath, Writes } from "./writes.ts";

export interface ResourceContext {
  readonly lastValue: CursorValue | undefined;
  readonly resumeFrom: string | undefined;
  readonly signal: AbortSignal;
  readonly setEstimatedTotal: (count: number) => void;
}

export type ResourceItems = AsyncIterable<object> | Iterable<object>;

type Yielded<Items> =
  Items extends AsyncIterable<infer Item>
    ? Item
    : Items extends Iterable<infer Item>
      ? Item
      : never;

export type RowOf<Items> =
  Exclude<Yielded<Items>, Position> extends infer Item
    ? Item extends ReadonlyArray<infer Row>
      ? Exclude<Row, Position>
      : Item
    : never;

export type ResourceOptions<
  Items extends ResourceItems = ResourceItems,
  Row = RowOf<Items>,
> = Writes<NoInfer<Row>> & {
  readonly table?: string | undefined;
  readonly cursor?:
    | {
        readonly field: KnownPath<NoInfer<Row>>;
        readonly start?: CursorValue | undefined;
      }
    | undefined;
  readonly load: (context: ResourceContext) => Items;
};

type RecordPredicate = { accepts(record: unknown): boolean }["accepts"];

export interface Resource {
  readonly name: string;
  readonly table: string;
  readonly write: "append" | "replace" | "merge";
  readonly primaryKey: ReadonlyArray<string>;
  readonly deleted: RecordPredicate | undefined;
  readonly cursor: { readonly field: string; readonly start: CursorValue | undefined } | undefined;
  readonly load: (context: ResourceContext) => ResourceItems;
}

const toKeyList = (key: string | ReadonlyArray<string> | undefined) => {
  if (key === undefined) {
    return [];
  }

  return typeof key === "string" ? [key] : [...key];
};

export const resource = <Items extends ResourceItems, Row = RowOf<Items>>(
  name: string,
  options: ResourceOptions<Items, Row>,
): Resource => {
  const write = options.write ?? "append";
  const primaryKey = toKeyList(options.primaryKey);

  if (write === "merge" && primaryKey.length === 0) {
    throw new TypeError(`Resource "${name}" uses write: "merge", which needs a primaryKey.`);
  }

  if (options.deleted !== undefined && write !== "merge") {
    throw new TypeError(
      `Resource "${name}" sets deleted, which needs write: "merge", not "${write}".`,
    );
  }

  return {
    name: requireName("resource", name),
    table: normalizeIdentifier(options.table ?? name),
    write,
    primaryKey,
    deleted: options.deleted,
    cursor:
      options.cursor === undefined
        ? undefined
        : { field: options.cursor.field, start: options.cursor.start },
    load: options.load,
  };
};
