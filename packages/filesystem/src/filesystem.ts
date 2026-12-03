import type { Destination, Row, TableSchema } from "@datatap/core";
import { DriverError, attemptPromise, fromEffect } from "@datatap/core/internal";
import type { EffectTransaction } from "@datatap/core/internal";
import { Effect, Predicate, Random, Schema } from "effect";

import { createEncoder } from "./encoding.ts";
import type { FileEncoder, FileFormat } from "./encoding.ts";
import { InvalidStateObject, MergeNotSupported } from "./errors.ts";
import type { Storage, Upload } from "./storage.ts";

export interface FilesystemOptions {
  readonly storage: Storage;
  readonly format: FileFormat;
}

const StateObject = Schema.Struct({
  version: Schema.Literal(1),
  state: Schema.String,
  files: Schema.Array(Schema.String),
});

const StateObjectJson = Schema.fromJsonString(StateObject);

interface LoadedState {
  readonly version: string | null;
  readonly state: string | undefined;
  readonly files: ReadonlyArray<string>;
}

interface PendingFile {
  readonly key: string;
  readonly upload: Upload;
  completed: boolean;
}

interface OpenFile extends PendingFile {
  readonly encoder: FileEncoder;
}

interface TableWrite {
  open: OpenFile | undefined;
  readonly files: Array<PendingFile>;
  truncated: boolean;
}

const LOAD_ID_COLUMN = "_datatap_load_id";

export const stateKey = (table: string) => `_datatap/${encodeURIComponent(table)}.json`;

const text = new TextEncoder();

const loadState = Effect.fnUntraced(function* (storage: Storage, table: string) {
  const key = stateKey(table);
  const stored = yield* attemptPromise(() => storage.read(key));

  if (stored === undefined) {
    const empty: LoadedState = { version: null, state: undefined, files: [] };

    return empty;
  }

  const decoded = yield* Schema.decodeEffect(StateObjectJson)(
    new TextDecoder().decode(stored.body),
  ).pipe(
    Effect.mapError(
      (cause) =>
        new DriverError({
          cause: new InvalidStateObject({
            key,
            message: `The state object ${key} is not valid datatap state.`,
            cause,
          }),
        }),
    ),
  );
  const loaded: LoadedState = {
    version: stored.version,
    state: decoded.state,
    files: decoded.files,
  };

  return loaded;
});

const removeFiles = (storage: Storage, keys: ReadonlyArray<string>, message: string) =>
  Effect.forEach(
    keys,
    (key) =>
      attemptPromise(() => storage.delete(key)).pipe(Effect.ignore({ log: "Warn", message })),
    { discard: true },
  );

const fileName = (table: TableSchema, rows: ReadonlyArray<Row>, format: FileFormat) =>
  Effect.map(Random.nextIntBetween(0, 36 ** 6), (suffix) => {
    const loadId = rows[0]?.[LOAD_ID_COLUMN];
    const prefix = typeof loadId === "string" ? loadId : "load";

    return `${table.name}/${prefix}-${suffix.toString(36).padStart(6, "0")}.${format}`;
  });

const transaction = (storage: Storage, format: FileFormat): EffectTransaction => {
  const tables = new Map<string, TableWrite>();
  const claimed = new Map<string, LoadedState>();
  let written: { readonly table: string; readonly state: string } | undefined;

  const tableWrite = (name: string) => {
    const existing = tables.get(name);

    if (existing !== undefined) {
      return existing;
    }

    const created: TableWrite = { open: undefined, files: [], truncated: false };
    tables.set(name, created);

    return created;
  };

  const closeFile = Effect.fnUntraced(function* (entry: TableWrite) {
    const file = entry.open;

    if (file === undefined) {
      return;
    }

    entry.open = undefined;
    entry.files.push(file);
    const footer = yield* attemptPromise(() => file.encoder.finish());
    yield* attemptPromise(() => file.upload.part(footer));
  });

  const openFile = Effect.fnUntraced(function* (table: TableSchema, rows: ReadonlyArray<Row>) {
    const key = yield* fileName(table, rows, format);
    const upload = yield* attemptPromise(() => storage.upload(key));
    const file: OpenFile = { key, upload, completed: false, encoder: createEncoder(format, table) };

    return file;
  });

  const insert = Effect.fnUntraced(function* (table: TableSchema, rows: ReadonlyArray<Row>) {
    const entry = tableWrite(table.name);

    if (
      format === "parquet" &&
      entry.open !== undefined &&
      entry.open.encoder.columns !== table.columns.length
    ) {
      yield* closeFile(entry);
    }

    const file = entry.open ?? (yield* openFile(table, rows));
    entry.open = file;
    const bytes = yield* attemptPromise(() => file.encoder.encode(table, rows));
    yield* attemptPromise(() => file.upload.part(bytes));
  });

  const pendingFiles = () => [...tables.values()].flatMap((entry) => entry.files);

  const openFiles = () =>
    [...tables.values()].flatMap((entry) => (entry.open === undefined ? [] : [entry.open]));

  const completeFiles = Effect.fnUntraced(function* () {
    yield* Effect.forEach([...tables.values()], closeFile, { discard: true });

    for (const file of pendingFiles()) {
      yield* attemptPromise(() => file.upload.complete());
      file.completed = true;
    }
  });

  const commitState = Effect.fnUntraced(function* (table: string, state: string) {
    const base = claimed.get(table) ?? (yield* loadState(storage, table));
    const entry = tableWrite(table);
    const added = entry.files.map((file) => file.key);
    const files = entry.truncated ? added : [...base.files, ...added];
    const body = text.encode(JSON.stringify({ version: 1, state, files }));
    const newKeys = pendingFiles().map((file) => file.key);

    yield* attemptPromise(() =>
      storage.write(stateKey(table), body, { ifVersion: base.version }),
    ).pipe(
      Effect.tapError(({ cause }) =>
        Predicate.isTagged(cause, "StateConflict") || Predicate.isTagged(cause, "StateLocked")
          ? removeFiles(
              storage,
              newKeys,
              "Could not remove the files of a run that lost a state conflict",
            )
          : Effect.void,
      ),
    );
    yield* removeFiles(
      storage,
      entry.truncated ? base.files : [],
      "Could not remove files that a replace made obsolete",
    );
  });

  return {
    claim: Effect.fnUntraced(function* (table: string) {
      const state = yield* loadState(storage, table);
      claimed.set(table, state);

      return state.state;
    }),
    applySchemaChanges: () => Effect.void,
    truncate: (table) =>
      Effect.sync(() => {
        tableWrite(table.name).truncated = true;
      }),
    insert,
    upsert: (table) =>
      Effect.fail(
        new DriverError({
          cause: new MergeNotSupported({
            table: table.name,
            message: `Resource ${table.name} uses write: "merge", which the filesystem destination does not support.`,
          }),
        }),
      ),
    writeState: (table, state) =>
      Effect.sync(() => {
        written = { table, state };
      }),
    commit: Effect.gen(function* () {
      yield* completeFiles().pipe(
        Effect.tapError(() =>
          removeFiles(
            storage,
            pendingFiles()
              .filter((file) => file.completed)
              .map((file) => file.key),
            "Could not remove the files of a failed commit",
          ),
        ),
      );

      if (written !== undefined) {
        yield* commitState(written.table, written.state);
      }
    }),
    rollback: Effect.suspend(() =>
      Effect.forEach(
        [...pendingFiles(), ...openFiles()],
        (file) =>
          file.completed
            ? Effect.void
            : attemptPromise(() => file.upload.abort()).pipe(
                Effect.ignore({ log: "Warn", message: "Could not abort an upload" }),
              ),
        { discard: true },
      ),
    ),
  };
};

export const filesystem = (options: FilesystemOptions): Destination => {
  const { storage, format } = options;
  return fromEffect(
    "filesystem",
    Effect.succeed({
      readState: (table: string) => Effect.map(loadState(storage, table), (state) => state.state),
      begin: Effect.sync(() => transaction(storage, format)),
    }),
    storage.classify,
  );
};
