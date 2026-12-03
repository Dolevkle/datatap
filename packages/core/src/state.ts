import { Schema } from "effect";

const ColumnType = Schema.Literals(["text", "bigint", "double", "bool", "timestamp", "json"]);

const WriteDisposition = Schema.Literals(["append", "replace", "merge"]);

export const Column = Schema.Struct({
  name: Schema.String,
  type: ColumnType,
  primaryKey: Schema.Boolean,
});

export const Table = Schema.Struct({
  name: Schema.String,
  writeDisposition: WriteDisposition,
  columns: Schema.Array(Column),
});

export const CursorState = Schema.Struct({
  field: Schema.String,
  value: Schema.Union([Schema.String, Schema.Finite]),
  boundary: Schema.Array(Schema.String),
});

export const TableState = Schema.Struct({
  version: Schema.Literal(2),
  schema: Schema.optional(Table),
  cursor: Schema.optional(CursorState),
});

export const StateJson = Schema.fromJsonString(TableState);
