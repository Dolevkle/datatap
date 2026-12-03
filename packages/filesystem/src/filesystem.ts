import type { Destination, FailureClassification, Row, TableSchema } from "@datatap/core";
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
  files: Schema.Record(Schema.String, Schema.Array(Schema.String)),
});

const StateObjectJson = Schema.fromJsonString(StateObject);

type Manifest = Readonly<Record<string, ReadonlyArray<string>>>;

interface LoadedState {
  readonly version: string | null;
  readonly state: string | undefined;
  readonly files: Manifest;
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

export const stateKey = (pipeline: string) => `_datatap/${encodeURIComponent(pipeline)}.json`;

const text = new TextEncoder();

const fail = (cause: unknown) => Effect.fail(new DriverError({ cause }));

const loadState = Effect.fnUntraced(function* (storage: Storage, pipeline: string) {
  const key = stateKey(pipeline);
  const stored = yield* attemptPromise(() => storage.read(key));

  if (stored === undefined) {
    const empty: LoadedState = { version: null, state: undefined, files: {} };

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
  Effect.forEach(keys, (key) => attemptPromise(() => storage.delete(key)), {
    discard: true,
  }).pipe(Effect.ignore({ log: "Warn", message }));

const fileName = (table: TableSchema, rows: ReadonlyArray<Row>, format: FileFormat) =>
  Effect.map(Random.nextIntBetween(0, 36 ** 6), (suffix) => {
    const loadId = rows[0]?.[LOAD_ID_COLUMN];
    const prefix = typeof loadId === "string" ? loadId : "load";

    return `${encodeURIComponent(table.name)}/${prefix}-${suffix.toString(36).padStart(6, "0")}.${format}`;
  });

const transaction = (storage: Storage, format: FileFormat): EffectTransaction => {
  const tables = new Map<string, TableWrite>();
  let loaded: LoadedState | undefined;
  let written: { readonly pipeline: string; readonly state: string } | undefined;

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

    if (entry.open !== undefined && entry.open.encoder.columns !== table.columns.length) {
      if (format === "parquet") {
        yield* closeFile(entry);
      }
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

  const nextManifest = (base: Manifest) => {
    const changed = [...tables].map(([name, entry]) => {
      const previous = base[name] ?? [];
      const added = entry.files.map((file) => file.key);

      return {
        name,
        files: entry.truncated ? added : [...previous, ...added],
        replaced: entry.truncated ? previous : [],
      };
    });

    return {
      files: Object.fromEntries([
        ...Object.entries(base),
        ...changed.map((table): [string, ReadonlyArray<string>] => [table.name, table.files]),
      ]),
      replaced: changed.flatMap((table) => table.replaced),
    };
  };

  const commitState = Effect.fnUntraced(function* (pipeline: string, state: string) {
    const base = loaded ?? (yield* loadState(storage, pipeline));
    const { files, replaced } = nextManifest(base.files);
    const key = stateKey(pipeline);
    const body = text.encode(JSON.stringify({ version: 1, state, files }));
    const newKeys = pendingFiles().map((file) => file.key);

    yield* attemptPromise(() => storage.write(key, body, { ifVersion: base.version })).pipe(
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
    loaded = undefined;
    yield* removeFiles(storage, replaced, "Could not remove files that a replace made obsolete");
  });

  return {
    lockResource: () => Effect.void,
    lockState: () => Effect.void,
    readState: (pipeline) =>
      Effect.map(loadState(storage, pipeline), (state) => {
        loaded = state;

        return state.state;
      }),
    applySchemaChanges: () => Effect.void,
    truncate: (table) =>
      Effect.sync(() => {
        tableWrite(table.name).truncated = true;
      }),
    insert,
    upsert: (table) =>
      fail(
        new MergeNotSupported({
          table: table.name,
          message: `Resource ${table.name} uses write: "merge", which the filesystem destination does not support.`,
        }),
      ),
    writeState: (pipeline, state) =>
      Effect.sync(() => {
        written = { pipeline, state };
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
        yield* commitState(written.pipeline, written.state);
      }
    }),
    rollback: Effect.suspend(() =>
      Effect.forEach(
        [...pendingFiles(), ...openFiles()],
        (file) => (file.completed ? Effect.void : attemptPromise(() => file.upload.abort())),
        { discard: true },
      ),
    ),
  };
};

export const filesystem = (options: FilesystemOptions): Destination => {
  const { storage, format } = options;
  const classify = (error: unknown): FailureClassification | undefined => storage.classify?.(error);

  return fromEffect(
    "filesystem",
    Effect.succeed({
      readState: (pipeline: string) =>
        Effect.map(loadState(storage, pipeline), (state) => state.state),
      begin: Effect.sync(() => transaction(storage, format)),
    }),
    classify,
  );
};
