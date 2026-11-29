import type { ColumnSchema, TableSchema } from "./schema/types.ts";

export type Row = Readonly<Record<string, string | number | bigint | boolean | null>>;

export type SchemaChange =
  | { readonly kind: "create-table"; readonly table: TableSchema }
  | {
      readonly kind: "add-columns";
      readonly table: TableSchema;
      readonly columns: ReadonlyArray<ColumnSchema>;
    };

export interface DestinationTransaction {
  readonly applySchemaChanges: (changes: ReadonlyArray<SchemaChange>) => Promise<void>;
  readonly truncate: (table: TableSchema) => Promise<void>;
  readonly insert: (table: TableSchema, rows: ReadonlyArray<Row>) => Promise<void>;
  readonly upsert: (table: TableSchema, rows: ReadonlyArray<Row>) => Promise<void>;
  readonly writeState: (pipeline: string, state: string) => Promise<void>;
  readonly commit: () => Promise<void>;
  readonly rollback: () => Promise<void>;
}

export interface DestinationConnection {
  readonly readState: (pipeline: string) => Promise<string | undefined>;
  readonly begin: () => Promise<DestinationTransaction>;
  readonly close: () => Promise<void>;
}

export interface Destination {
  readonly name: string;
  readonly connect: () => Promise<DestinationConnection>;
}
