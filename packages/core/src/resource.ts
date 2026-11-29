import { normalizeIdentifier, requireName } from "./schema/naming.ts";
import type { PrimaryKey, WriteOptions } from "./writes.ts";

export type IncrementalValue = string | number;

export interface ResourceContext {
  readonly lastValue: IncrementalValue | undefined;
  readonly signal: AbortSignal;
  readonly setEstimatedTotal: (count: number) => void;
}

export type ResourceItems = AsyncIterable<object> | Iterable<object>;

export type ResourceOptions = WriteOptions & {
  readonly name: string;
  readonly tableName?: string | undefined;
  readonly incremental?:
    | {
        readonly field: string;
        readonly start?: IncrementalValue | undefined;
      }
    | undefined;
  readonly load: (context: ResourceContext) => ResourceItems;
};

export interface Resource {
  readonly kind: "resource";
  readonly name: string;
  readonly tableName: string;
  readonly write: "append" | "replace" | "merge";
  readonly primaryKey: ReadonlyArray<string>;
  readonly incremental:
    | { readonly field: string; readonly start: IncrementalValue | undefined }
    | undefined;
  readonly load: (context: ResourceContext) => ResourceItems;
}

const toKeyList = (key: PrimaryKey | undefined) => {
  if (key === undefined) {
    return [];
  }

  return typeof key === "string" ? [key] : [...key];
};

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
