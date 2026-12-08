export type SourceColumnType = "int64" | "double" | "text" | "timestamp" | "bool";

export interface SourceColumn {
  readonly name: string;
  readonly type: SourceColumnType;
}

export type SourceRecord = Readonly<Record<string, bigint | number | string | boolean | null>>;
