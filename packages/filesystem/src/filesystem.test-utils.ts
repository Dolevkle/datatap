import { parquetReadObjects } from "hyparquet";
import { Schema } from "effect";

import type { FileFormat } from "./encoding.ts";
import { stateKey } from "./filesystem.ts";
import type { Storage } from "./storage.ts";

const StoredState = Schema.fromJsonString(
  Schema.Struct({
    state: Schema.String,
    files: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  }),
);

const StoredValue = Schema.Union([
  Schema.String,
  Schema.Finite,
  Schema.Boolean,
  Schema.Null,
  Schema.BigInt,
]);

const StoredRow = Schema.Record(Schema.String, StoredValue);

const JsonLine = Schema.fromJsonString(StoredRow);

type StoredRow = typeof StoredRow.Type;

const decodeText = (body: Uint8Array) => new TextDecoder().decode(body);

export const manifestOf = async (storage: Storage, pipeline: string) => {
  const stored = await storage.read(stateKey(pipeline));

  return stored === undefined ? undefined : Schema.decodeSync(StoredState)(decodeText(stored.body));
};

const readRows = async (storage: Storage, key: string, format: FileFormat) => {
  const stored = await storage.read(key);

  if (stored === undefined) {
    throw new Error(`${key} does not exist.`);
  }

  if (format === "jsonl") {
    return decodeText(stored.body)
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => Schema.decodeSync(JsonLine)(line));
  }

  const buffer = new ArrayBuffer(stored.body.length);
  new Uint8Array(buffer).set(stored.body);
  const rows = await parquetReadObjects({ file: buffer });

  return rows.map((row) => Schema.decodeSync(StoredRow)(row));
};

const withNumbers = ({ _datatap_load_id: _loadId, ...row }: StoredRow) =>
  Object.fromEntries(
    Object.entries(row).map(([name, value]) => [
      name,
      typeof value === "bigint" ? Number(value) : value,
    ]),
  );

export const readTable = async (
  storage: Storage,
  pipeline: string,
  table: string,
  format: FileFormat,
) => {
  const manifest = await manifestOf(storage, pipeline);
  const files = manifest?.files[table] ?? [];
  const rows = await Promise.all(files.map((key) => readRows(storage, key, format)));

  return rows.flat().map(withNumbers);
};

export const readFirstFile = async (storage: Storage, pipeline: string, table: string) => {
  const key = (await manifestOf(storage, pipeline))?.files[table]?.[0];
  const stored = key === undefined ? undefined : await storage.read(key);

  return stored?.body;
};
