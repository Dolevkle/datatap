import { parquetReadObjects } from "hyparquet";
import { Schema } from "effect";

import type { FileFormat } from "./encoding.ts";
import { stateKey } from "./state.ts";
import type { Storage } from "./storage.ts";

const StoredState = Schema.fromJsonString(
  Schema.Struct({
    state: Schema.String,
    files: Schema.Array(Schema.Struct({ key: Schema.String, size: Schema.Int })),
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

const storedManifestOf = async (storage: Storage, table: string) => {
  const stored = await storage.read(stateKey(table));

  return stored === undefined ? undefined : Schema.decodeSync(StoredState)(decodeText(stored.body));
};

export const manifestOf = async (storage: Storage, table: string) => {
  const manifest = await storedManifestOf(storage, table);

  return manifest === undefined
    ? undefined
    : { state: manifest.state, files: manifest.files.map((file) => file.key) };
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
  const rows = await parquetReadObjects({
    file: buffer,
    parsers: {
      timestampFromMicroseconds: (micros) => new Date(Number(micros / 1000n)).toISOString(),
    },
  });

  return rows.map((row) => Schema.decodeSync(StoredRow)(row));
};

const withNumbers = ({ _datatap_load_id: _loadId, ...row }: StoredRow) =>
  Object.fromEntries(
    Object.entries(row).map(([name, value]) => [
      name,
      typeof value === "bigint" ? Number(value) : value,
    ]),
  );

export const readFiles = async (storage: Storage, table: string, format: FileFormat) => {
  const files = (await manifestOf(storage, table))?.files ?? [];
  const rows = await Promise.all(files.map((key) => readRows(storage, key, format)));

  return rows.map((file) => file.map(withNumbers));
};

export const readTable = async (storage: Storage, table: string, format: FileFormat) =>
  (await readFiles(storage, table, format)).flat();

export const readFirstFile = async (storage: Storage, table: string) => {
  const key = (await manifestOf(storage, table))?.files[0];
  const stored = key === undefined ? undefined : await storage.read(key);

  return stored?.body;
};
