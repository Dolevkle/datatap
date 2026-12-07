import type { CreateBucketCommandInput } from "@aws-sdk/client-s3";
import { committedFiles, filesystem, localDirectory } from "datatap/filesystem";
import type { FileFormat, Storage } from "datatap/filesystem";
import { existsSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { types } from "node:util";

import { isString, read } from "./read.ts";
import { parseState } from "./report.ts";
import type { Snapshot, StoredState, TableStats } from "./report.ts";

export type FilesystemTarget =
  | { readonly kind: "local"; readonly directory: string }
  | { readonly kind: "s3"; readonly endpoint: string; readonly bucket: string };

interface TargetOptions {
  readonly filesystem?: string | undefined;
  readonly s3?: string | undefined;
  readonly bucket?: string | undefined;
}

const stateKey = (table: string) => `_datatap/${table}.json`;
const TABLES = ["customers", "orders", "notes"];

export const filesystemTarget = (options: TargetOptions): FilesystemTarget | undefined => {
  if (options.filesystem !== undefined) {
    return { kind: "local", directory: options.filesystem };
  }

  if (options.s3 === undefined) {
    return undefined;
  }

  if (options.bucket === undefined) {
    console.error("Pass --bucket <name> with --s3 <endpoint>");
    return process.exit(2);
  }

  return { kind: "s3", endpoint: options.s3, bucket: options.bucket };
};

const REAL_AWS = "aws";

const s3Client = async (endpoint: string) => {
  const { S3Client } = await import("@aws-sdk/client-s3");

  return endpoint === REAL_AWS
    ? new S3Client({ maxAttempts: 1 })
    : new S3Client({
        endpoint,
        region: "us-east-1",
        forcePathStyle: true,
        credentials: { accessKeyId: "verify", secretAccessKey: "verify" },
        maxAttempts: 1,
      });
};

const storageOf = async (target: FilesystemTarget): Promise<Storage> => {
  if (target.kind === "local") {
    return localDirectory(target.directory);
  }

  const [{ s3 }, client] = await Promise.all([
    import("datatap/filesystem/s3"),
    s3Client(target.endpoint),
  ]);

  return s3({ bucket: target.bucket, client });
};

export const filesystemDestination = async (target: FilesystemTarget, format: FileFormat) =>
  filesystem({ storage: await storageOf(target), format });

export const createBucket = async (options: TargetOptions) => {
  const target = filesystemTarget(options);

  if (target?.kind !== "s3") {
    console.error("Usage: create-bucket --s3 <endpoint> --bucket <name>");
    process.exitCode = 2;
    return;
  }

  const [{ BucketLocationConstraint, CreateBucketCommand }, client] = await Promise.all([
    import("@aws-sdk/client-s3"),
    s3Client(target.endpoint),
  ]);
  const region = await client.config.region();
  const input: CreateBucketCommandInput = { Bucket: target.bucket };
  const constraint = Object.values(BucketLocationConstraint).find((known) => known === region);

  if (constraint !== undefined) {
    input.CreateBucketConfiguration = { LocationConstraint: constraint };
  }

  await client.send(new CreateBucketCommand(input));
  console.log(`created bucket ${target.bucket}`);
};

const dataKeys = async (target: FilesystemTarget) => {
  if (target.kind === "local") {
    return existsSync(target.directory)
      ? readdirSync(target.directory, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => relative(target.directory, join(entry.parentPath, entry.name)))
      : [];
  }

  const [{ ListObjectsV2Command }, client] = await Promise.all([
    import("@aws-sdk/client-s3"),
    s3Client(target.endpoint),
  ]);
  const listed = await client.send(new ListObjectsV2Command({ Bucket: target.bucket }));

  return (listed.Contents ?? []).flatMap((object) =>
    object.Key === undefined ? [] : [object.Key],
  );
};

interface StoredRow {
  readonly id: number | undefined;
  readonly loadId: string | null;
  readonly status: string | undefined;
  readonly updatedAt: string | undefined;
  readonly customersId: number | undefined;
}

interface Manifest {
  readonly state: string | undefined;
  readonly files: ReadonlyArray<string>;
}

const manifestOf = async (storage: Storage, table: string, json: string): Promise<Manifest> => ({
  state: read(isString, JSON.parse(json), "state"),
  files: ((await committedFiles(storage, table)) ?? []).map((file) => file.key),
});

const isNumberOrBigInt = (candidate: unknown): candidate is number | bigint =>
  typeof candidate === "number" || typeof candidate === "bigint";

const isTimestampValue = (candidate: unknown): candidate is string | Date | bigint =>
  typeof candidate === "string" || types.isDate(candidate) || typeof candidate === "bigint";

const readNumber = (record: unknown, key: string): number | undefined => {
  const value = read(isNumberOrBigInt, record, key);

  return typeof value === "bigint" ? Number(value) : value;
};

const readTimestamp = (record: unknown, key: string): string | undefined => {
  const value = read(isTimestampValue, record, key);

  if (types.isDate(value)) {
    return value.toISOString();
  }

  if (typeof value === "bigint") {
    return new Date(Number(value / 1000n)).toISOString();
  }

  return value;
};

const toStoredRow = (record: unknown): StoredRow => ({
  id: readNumber(record, "id"),
  loadId: read(isString, record, "_datatap_load_id") ?? null,
  status: read(isString, record, "status"),
  updatedAt: readTimestamp(record, "updated_at"),
  customersId: readNumber(record, "_customers_id"),
});

const parseRow = (line: string): StoredRow => toStoredRow(JSON.parse(line));

const latest = (values: ReadonlyArray<string | number | undefined>) =>
  values.reduce<string | number | null>((best, value) => {
    if (typeof value === "number") {
      return typeof best === "number" && best >= value ? best : value;
    }

    if (typeof value === "string") {
      return typeof best === "string" && Date.parse(best) >= Date.parse(value) ? best : value;
    }

    return best;
  }, null);

const statsOf = (table: string, rows: ReadonlyArray<StoredRow>): TableStats => ({
  rows: rows.length,
  distinctIds: new Set(rows.map((row) => row.id)).size,
  loadIds: [...new Set(rows.map((row) => row.loadId))].toSorted((left, right) =>
    (left ?? "").localeCompare(right ?? ""),
  ),
  loadRows: rows.reduce<Record<string, number>>((counts, { loadId }) => {
    if (loadId !== null) {
      counts[loadId] = (counts[loadId] ?? 0) + 1;
    }

    return counts;
  }, {}),
  maxCursor: latest(rows.map((row) => (table === "customers" ? row.id : row.updatedAt))),
});

const idsOf = (rows: ReadonlyArray<StoredRow>) =>
  [...new Set(rows.flatMap((row) => (row.id === undefined ? [] : [row.id])))].toSorted(
    (left, right) => left - right,
  );

export const snapshotFilesystem = async (target: FilesystemTarget): Promise<Snapshot> => {
  const storage = await storageOf(target);
  const readRows = async (key: string) => {
    const object = await storage.read(key);

    if (object === undefined) {
      throw new Error(`${key} is listed in a state object but does not exist`);
    }

    if (key.endsWith(".parquet")) {
      const { parquetReadObjects } = await import("hyparquet");
      const buffer = new ArrayBuffer(object.body.length);
      new Uint8Array(buffer).set(object.body);
      const rows = await parquetReadObjects({ file: buffer, utf8: true });

      return rows.map(toStoredRow);
    }

    if (key.endsWith(".jsonl")) {
      return new TextDecoder()
        .decode(object.body)
        .split("\n")
        .filter((line) => line !== "")
        .map(parseRow);
    }

    throw new Error(`Unsupported file format for ${key}`);
  };
  const manifests = new Map(
    (
      await Promise.all(
        TABLES.map(async (table) => {
          const stored = await storage.read(stateKey(table));

          return stored === undefined
            ? []
            : [
                [
                  table,
                  await manifestOf(storage, table, new TextDecoder().decode(stored.body)),
                ] as const,
              ];
        }),
      )
    ).flat(),
  );
  const rows = new Map(
    await Promise.all(
      [...manifests].map(async ([table, manifest]): Promise<[string, ReadonlyArray<StoredRow>]> => [
        table,
        (await Promise.all(manifest.files.map(readRows))).flat(),
      ]),
    ),
  );
  const orders = rows.get("orders") ?? [];
  const listed = new Set([...manifests.values()].flatMap((manifest) => manifest.files));
  const states: StoredState = Object.fromEntries(
    [...manifests].flatMap(([table, manifest]) =>
      manifest.state === undefined ? [] : [[table, parseState(manifest.state)]],
    ),
  );

  return {
    tables: Object.fromEntries(
      TABLES.map((table) => {
        const tableRows = rows.get(table);

        return [table, tableRows === undefined ? "missing" : statsOf(table, tableRows)];
      }),
    ),
    refunded: idsOf(orders.filter((row) => row.status === "refunded")),
    sample: idsOf(orders)
      .slice(0, 3)
      .map((id) => {
        const row = orders.findLast((candidate) => candidate.id === id);

        return `${id} ${String(row?.status)} ${String(row?.updatedAt)}`;
      }),
    misparented: (rows.get("notes") ?? []).filter(
      (row) => row.id === undefined || row.customersId !== Math.trunc(row.id / 100),
    ).length,
    state: manifests.size === 0 ? "missing" : states,
    strays: (await dataKeys(target))
      .filter((key) => !key.startsWith("_datatap/") && !listed.has(key))
      .toSorted(),
  };
};
