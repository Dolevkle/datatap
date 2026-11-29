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

const IncrementalValue = Schema.Union([Schema.String, Schema.Finite]);

export const PipelineState = Schema.Struct({
  version: Schema.Literal(1),
  tables: Schema.Record(Schema.String, Table),
  resources: Schema.Record(
    Schema.String,
    Schema.Struct({
      incremental: Schema.optionalKey(
        Schema.Struct({
          cursor: Schema.String,
          lastValue: IncrementalValue,
          boundary: Schema.Array(Schema.String),
        }),
      ),
    }),
  ),
});

export const StateJson = Schema.fromJsonString(PipelineState);
