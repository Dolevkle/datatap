import type { CursorValue } from "@datatap/core";

export type KeyValue = string | number | bigint | boolean;

export type Bound =
  | { readonly kind: "start" }
  | { readonly kind: "from"; readonly value: CursorValue }
  | { readonly kind: "after"; readonly key: ReadonlyArray<KeyValue> };

export interface ReadPlan {
  readonly table: string;
  readonly cursorField: string | undefined;
  readonly orderKey: ReadonlyArray<string>;
  readonly paged: boolean;
  readonly pageSize: number;
}

export interface PlanOptions {
  readonly primaryKey: ReadonlyArray<string>;
  readonly cursorField: string | undefined;
  readonly pageSize: number;
}

export const readPlan = (table: string, options: PlanOptions): ReadPlan => ({
  table,
  cursorField: options.cursorField,
  orderKey: [
    ...new Set([
      ...(options.cursorField === undefined ? [] : [options.cursorField]),
      ...options.primaryKey,
    ]),
  ],
  paged: options.primaryKey.length > 0,
  pageSize: options.pageSize,
});
