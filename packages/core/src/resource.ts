import { normalizeIdentifier, requireName } from "./schema/naming.ts";
import type { PrimaryKey, WriteOptions } from "./writes.ts";

/** A value an incremental cursor can hold. Dates are compared as ISO 8601 strings. */
export type CursorValue = string | number;

/** What a resource's `load` function receives on each run. */
export interface ResourceContext {
  readonly lastValue: CursorValue | undefined;
  readonly signal: AbortSignal;
}

/** What `load` may produce: records, or pages (arrays) of records, from a sync or async iterable. */
export type ResourceItems = AsyncIterable<object> | Iterable<object>;

/**
 * Options for {@link defineResource}. `write` picks how records meet existing rows (see
 * {@link WriteOptions}). `incremental.field` names the record field that grows as data changes, such
 * as `updated_at`: each run passes its last loaded value to `load` as `lastValue`, starting from
 * `incremental.start`, and skips records that were already loaded.
 */
export type ResourceOptions = WriteOptions & {
  readonly name: string;
  readonly tableName?: string | undefined;
  readonly incremental?:
    | {
        readonly field: string;
        readonly start?: CursorValue | undefined;
      }
    | undefined;
  readonly load: (context: ResourceContext) => ResourceItems;
};

/** A named stream of records that loads into one table. */
export interface Resource {
  readonly kind: "resource";
  readonly name: string;
  readonly tableName: string;
  readonly write: "append" | "replace" | "merge";
  readonly primaryKey: ReadonlyArray<string>;
  readonly incremental:
    | { readonly field: string; readonly start: CursorValue | undefined }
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
    write: options.write ?? "append",
    primaryKey: toKeyList(options.primaryKey),
    incremental:
      options.incremental === undefined
        ? undefined
        : { field: options.incremental.field, start: options.incremental.start },
    load: options.load,
  };
};
