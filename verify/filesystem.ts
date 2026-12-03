import {
  BucketLocationConstraint,
  CreateBucketCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";
import type { CreateBucketCommandInput } from "@aws-sdk/client-s3";
import { filesystem, localDirectory } from "datatap/filesystem";
import type { Storage } from "datatap/filesystem";
import { s3 } from "datatap/filesystem/s3";
import { existsSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

import { parseState } from "./report.ts";
import type { Snapshot, TableStats } from "./report.ts";

export type FilesystemTarget =
  | { readonly kind: "local"; readonly directory: string }
  | { readonly kind: "s3"; readonly endpoint: string; readonly bucket: string };

interface TargetOptions {
  readonly filesystem?: string | undefined;
  readonly s3?: string | undefined;
  readonly bucket?: string | undefined;
}

const STATE_KEY = "_datatap/verify.json";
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

const s3Client = (endpoint: string) =>
  endpoint === REAL_AWS
    ? new S3Client({ maxAttempts: 1 })
    : new S3Client({
        endpoint,
        region: "us-east-1",
        forcePathStyle: true,
        credentials: { accessKeyId: "verify", secretAccessKey: "verify" },
        maxAttempts: 1,
      });

const storageOf = (target: FilesystemTarget): Storage =>
  target.kind === "local"
    ? localDirectory(target.directory)
    : s3({ bucket: target.bucket, client: s3Client(target.endpoint) });

export const filesystemDestination = (target: FilesystemTarget) =>
  filesystem({ storage: storageOf(target), format: "jsonl" });

export const createBucket = async (options: TargetOptions) => {
  const target = filesystemTarget(options);

  if (target?.kind !== "s3") {
    console.error("Usage: create-bucket --s3 <endpoint> --bucket <name>");
    process.exitCode = 2;
    return;
  }

  const client = s3Client(target.endpoint);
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

  const listed = await s3Client(target.endpoint).send(
    new ListObjectsV2Command({ Bucket: target.bucket }),
  );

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
  readonly files: ReadonlyMap<string, ReadonlyArray<string>>;
}

const property = (value: unknown, name: string) => {
  let found: unknown;

  if (typeof value === "object" && value !== null) {
    found = Object.getOwnPropertyDescriptor(value, name)?.value;
  }

  return found;
};

const textOf = (value: unknown, name: string) => {
  const found = property(value, name);

  return typeof found === "string" ? found : undefined;
};

const numberOf = (value: unknown, name: string) => {
  const found = property(value, name);

  return typeof found === "number" ? found : undefined;
};

const keysOf = (value: unknown, name: string): ReadonlyArray<string> => {
  const found = property(value, name);

  return Array.isArray(found) ? found.filter((key) => typeof key === "string") : [];
};

const parseManifest = (json: string | undefined): Manifest => {
  const parsed: unknown = json === undefined ? undefined : JSON.parse(json);
  const files = property(parsed, "files");

  return {
    state: textOf(parsed, "state"),
    files: new Map(
      typeof files === "object" && files !== null
        ? Object.keys(files).map((table): [string, ReadonlyArray<string>] => [
            table,
            keysOf(files, table),
          ])
        : [],
    ),
  };
};

const parseRow = (line: string): StoredRow => {
  const parsed: unknown = JSON.parse(line);

  return {
    id: numberOf(parsed, "id"),
    loadId: textOf(parsed, "_datatap_load_id") ?? null,
    status: textOf(parsed, "status"),
    updatedAt: textOf(parsed, "updated_at"),
    customersId: numberOf(parsed, "_customers_id"),
  };
};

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
  maxCursor: latest(rows.map((row) => (table === "customers" ? row.id : row.updatedAt))),
});

const idsOf = (rows: ReadonlyArray<StoredRow>) =>
  [...new Set(rows.flatMap((row) => (row.id === undefined ? [] : [row.id])))].toSorted(
    (left, right) => left - right,
  );

export const snapshotFilesystem = async (target: FilesystemTarget): Promise<Snapshot> => {
  const storage = storageOf(target);
  const stored = await storage.read(STATE_KEY);
  const manifest = parseManifest(
    stored === undefined ? undefined : new TextDecoder().decode(stored.body),
  );
  const readRows = async (key: string) => {
    const object = await storage.read(key);

    if (object === undefined) {
      throw new Error(`${key} is listed in ${STATE_KEY} but does not exist`);
    }

    return new TextDecoder()
      .decode(object.body)
      .split("\n")
      .filter((line) => line !== "")
      .map(parseRow);
  };
  const rows = new Map(
    await Promise.all(
      [...manifest.files].map(
        async ([table, keys]): Promise<[string, ReadonlyArray<StoredRow>]> => [
          table,
          (await Promise.all(keys.map(readRows))).flat(),
        ],
      ),
    ),
  );
  const orders = rows.get("orders") ?? [];
  const listed = new Set([...manifest.files.values()].flat());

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
      (row) => row.id === undefined || row.customersId !== row.id / 100,
    ).length,
    state: manifest.state === undefined ? "missing" : parseState(manifest.state),
    strays: (await dataKeys(target))
      .filter((key) => !key.startsWith("_datatap/") && !listed.has(key))
      .toSorted(),
  };
};
