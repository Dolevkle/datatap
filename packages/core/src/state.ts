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

const CursorValue = Schema.Union([Schema.String, Schema.Finite]);

export const CursorState = Schema.Struct({
  field: Schema.String,
  value: CursorValue,
  boundary: Schema.Array(Schema.String),
});

const ProgressState = Schema.Struct({
  loadId: Schema.String,
  position: Schema.String,
  startedFrom: Schema.optional(CursorValue),
  high: Schema.optional(CursorState),
});

export const TableState = Schema.Struct({
  version: Schema.Literal(2),
  schema: Schema.optional(Table),
  cursor: Schema.optional(CursorState),
  progress: Schema.optional(ProgressState),
});

export const StateJson = Schema.fromJsonString(TableState);
