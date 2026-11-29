import { normalizeIdentifier, requireName } from "./schema/naming.ts";

/** A value an incremental cursor can hold. Dates are compared as ISO 8601 strings. */
export type CursorValue = string | number;

/** What a resource's `load` function receives on each run. */
export interface ResourceContext {
  readonly lastValue: CursorValue | undefined;
  readonly signal: AbortSignal;
}

/** What `load` may produce: records, or pages (arrays) of records, from a sync or async iterable. */
export type ResourceItems = AsyncIterable<object> | Iterable<object>;

type PrimaryKey = string | ReadonlyArray<string>;

type WriteOptions =
  | { readonly writeDisposition?: "append" | "replace"; readonly primaryKey?: PrimaryKey }
  | { readonly writeDisposition: "merge"; readonly primaryKey: PrimaryKey };

/** Options for {@link defineResource}. */
export type ResourceOptions = WriteOptions & {
  readonly name: string;
  readonly tableName?: string;
  readonly incremental?: {
    readonly cursor: string;
    readonly initialValue?: CursorValue | undefined;
  };
  readonly load: (context: ResourceContext) => ResourceItems;
};

/** A named stream of records that loads into one table. */
export interface Resource {
  readonly kind: "resource";
  readonly name: string;
  readonly tableName: string;
  readonly writeDisposition: "append" | "replace" | "merge";
  readonly primaryKey: ReadonlyArray<string>;
  readonly incremental:
    | { readonly cursor: string; readonly initialValue: CursorValue | undefined }
    | undefined;
  readonly load: (context: ResourceContext) => ResourceItems;
}

const toKeyList = (key: PrimaryKey | undefined) => {
  if (key === undefined) {
    return [];
  }

  return typeof key === "string" ? [key] : [...key];
};

/** Defines a resource: a named stream of records produced by `load`, written to one table. */
export const defineResource = (options: ResourceOptions): Resource => {
  const name = requireName("resource", options.name);

  return {
    kind: "resource",
    name,
    tableName: normalizeIdentifier(options.tableName ?? name),
    writeDisposition: options.writeDisposition ?? "append",
    primaryKey: toKeyList(options.primaryKey),
    incremental:
      options.incremental === undefined
        ? undefined
        : { cursor: options.incremental.cursor, initialValue: options.incremental.initialValue },
    load: options.load,
  };
};
