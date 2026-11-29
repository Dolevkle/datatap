import type { ColumnSchema, TableSchema } from "./schema/types.ts";

/** A normalized row. Missing columns are `NULL`. `json` columns hold a JSON string and `timestamp` columns an ISO 8601 string. */
export type Row = Readonly<Record<string, string | number | bigint | boolean | null>>;

/** A schema change the destination must apply before writing the rows that need it. */
export type SchemaChange =
  | { readonly kind: "create-table"; readonly table: TableSchema }
  | {
      readonly kind: "add-columns";
      readonly table: TableSchema;
      readonly columns: ReadonlyArray<ColumnSchema>;
    };

/**
 * Operations inside one transaction. Nothing is visible until `commit` resolves. `writeState`
 * stores the pipeline state as an opaque JSON string, which `readState` must return unchanged.
 */
export interface DestinationTransaction {
  readonly applySchemaChanges: (changes: ReadonlyArray<SchemaChange>) => Promise<void>;
  readonly truncate: (table: TableSchema) => Promise<void>;
  readonly insert: (table: TableSchema, rows: ReadonlyArray<Row>) => Promise<void>;
  readonly upsert: (table: TableSchema, rows: ReadonlyArray<Row>) => Promise<void>;
  readonly writeState: (pipeline: string, state: string) => Promise<void>;
  readonly commit: () => Promise<void>;
  readonly rollback: () => Promise<void>;
}

/** An open connection to a destination. */
export interface DestinationConnection {
  readonly readState: (pipeline: string) => Promise<string | undefined>;
  readonly begin: () => Promise<DestinationTransaction>;
  readonly close: () => Promise<void>;
}

/** Where a pipeline writes. Implement this interface to add a destination. */
export interface Destination {
  readonly name: string;
  readonly connect: () => Promise<DestinationConnection>;
}
