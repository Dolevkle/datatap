import type { ColumnSchema, ColumnType, Row, TableSchema } from "@datatap/core";
import { Predicate, Schema } from "effect";
import { ByteWriter, ParquetWriter, schemaFromColumnData } from "hyparquet-writer";
import type { BasicType, SchemaElement } from "hyparquet-writer";

import { UnwritableValue } from "./errors.ts";
import { fromEpochMicros, toEpochMicros } from "./timestamp.ts";

export type FileFormat = "jsonl" | "parquet";

export interface FileEncoder {
  readonly columns: number;
  readonly encode: (table: TableSchema, rows: ReadonlyArray<Row>) => Promise<Uint8Array>;
  readonly finish: () => Promise<Uint8Array>;
}

type Value = Row[string] | undefined;

const text = new TextEncoder();

const jsonValue = (table: TableSchema, column: ColumnSchema, value: Value) => {
  if (value === undefined) {
    return "null";
  }

  if (typeof value === "bigint") {
    return value.toString();
  }

  if (column.type === "timestamp") {
    const micros = parquetValue(table, column, value);

    return typeof micros === "bigint" ? JSON.stringify(fromEpochMicros(micros)) : "null";
  }

  return column.type === "json" && typeof value === "string" ? value : JSON.stringify(value);
};

const jsonLine = (table: TableSchema, row: Row) =>
  `{${table.columns.map((column) => `${JSON.stringify(column.name)}:${jsonValue(table, column, row[column.name])}`).join(",")}}\n`;

const jsonLines = (table: TableSchema): FileEncoder => ({
  columns: table.columns.length,
  encode: async (current, rows) => text.encode(rows.map((row) => jsonLine(current, row)).join("")),
  finish: async () => new Uint8Array(),
});

const BASIC_TYPES: Readonly<Record<Exclude<ColumnType, "timestamp">, BasicType>> = {
  text: "STRING",
  bigint: "INT64",
  double: "DOUBLE",
  bool: "BOOLEAN",
  json: "JSON",
};

const timestampElement = (name: string): SchemaElement => ({
  name,
  type: "INT64",
  repetition_type: "OPTIONAL",
  logical_type: { type: "TIMESTAMP", isAdjustedToUTC: true, unit: "MICROS" },
});

const parquetSchema = (table: TableSchema) =>
  schemaFromColumnData({
    columnData: table.columns.map((column) =>
      column.type === "timestamp"
        ? { name: column.name, data: [] }
        : { name: column.name, data: [], type: BASIC_TYPES[column.type] },
    ),
    schemaOverrides: Object.fromEntries(
      table.columns
        .filter((column) => column.type === "timestamp")
        .map((column) => [column.name, timestampElement(column.name)]),
    ),
  });

const unwritable = (table: TableSchema, column: ColumnSchema, value: Value) =>
  new UnwritableValue({
    table: table.name,
    column: column.name,
    message: `Column ${column.name} of ${table.name} is ${column.type}, but a row holds ${String(value)}.`,
  });

const JsonText = Schema.fromJsonString(Schema.Json);

const dropPrototypes = (value: unknown) => {
  if (Predicate.isObject(value)) {
    Object.setPrototypeOf(value, null);
  }

  if (Predicate.isObjectOrArray(value)) {
    Object.values(value).forEach(dropPrototypes);
  }
};

const decodeJson = (table: TableSchema, column: ColumnSchema, value: string) => {
  try {
    const json = Schema.decodeSync(JsonText)(value);
    dropPrototypes(json);

    return json;
  } catch {
    throw unwritable(table, column, value);
  }
};

export const parquetValue = (table: TableSchema, column: ColumnSchema, value: Value) => {
  if (value === undefined || value === null) {
    return null;
  }

  switch (column.type) {
    case "text":
      return String(value);
    case "json":
      return typeof value === "string" ? decodeJson(table, column, value) : value;
    case "bigint":
      if (typeof value === "bigint") {
        return value;
      }
      if (typeof value === "number" && Number.isSafeInteger(value)) {
        return BigInt(value);
      }
      throw unwritable(table, column, value);
    case "double":
      if (typeof value === "number") {
        return value;
      }
      if (typeof value === "bigint") {
        return Number(value);
      }
      throw unwritable(table, column, value);
    case "bool":
      if (typeof value === "boolean") {
        return value;
      }
      throw unwritable(table, column, value);
    case "timestamp": {
      const micros = typeof value === "string" ? toEpochMicros(value) : undefined;
      if (micros === undefined) {
        throw unwritable(table, column, value);
      }
      return micros;
    }
  }
};

const takeBytes = (writer: ByteWriter) => {
  const bytes = writer.getBytes().slice();
  writer.index = 0;

  return bytes;
};

const parquet = (table: TableSchema, bloomFilter: boolean): FileEncoder => {
  const writer = new ByteWriter();
  const parquetWriter = new ParquetWriter({
    writer,
    schema: parquetSchema(table),
  });

  return {
    columns: table.columns.length,
    encode: async (current, rows) => {
      await parquetWriter.write({
        columnData: table.columns.map((column) => ({
          name: column.name,
          data: rows.map((row) => parquetValue(current, column, row[column.name])),
          bloomFilter: bloomFilter && column.primaryKey,
        })),
        rowGroupSize: rows.length,
      });

      return takeBytes(writer);
    },
    finish: async () => {
      await parquetWriter.finish();

      return takeBytes(writer);
    },
  };
};

export const createEncoder = (
  format: FileFormat,
  table: TableSchema,
  bloomFilter: boolean,
): FileEncoder => (format === "parquet" ? parquet(table, bloomFilter) : jsonLines(table));
