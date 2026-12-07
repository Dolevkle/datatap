import type { Destination } from "@datatap/core";
import { DuckDBInstance } from "@duckdb/node-api";
import type { DuckDBConnection } from "@duckdb/node-api";
import { Effect, Schema } from "effect";
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export const select = async (connection: DuckDBConnection, sql: string) =>
  (await connection.runAndReadAll(sql)).getRowObjectsJson();

export const memoryDatabase = Effect.acquireRelease(
  Effect.promise(async () => {
    const instance = await DuckDBInstance.create(":memory:", { threads: "1" });

    return { instance, connection: await instance.connect() };
  }),
  ({ instance, connection }) =>
    Effect.sync(() => {
      connection.closeSync();
      instance.closeSync();
    }),
);

export const temporaryDirectory = Effect.acquireRelease(
  Effect.sync(() => mkdtempSync(join(tmpdir(), "datatap-duckdb-"))),
  (directory) => Effect.sync(() => rmSync(directory, { recursive: true, force: true })),
);

export const fileDatabase = Effect.gen(function* () {
  const directory = yield* temporaryDirectory;
  const path = join(directory, "data.duckdb");
  const connection = yield* Effect.acquireRelease(
    Effect.promise(async () => (await DuckDBInstance.fromCache(path)).connect()),
    (opened) => Effect.sync(() => opened.closeSync()),
  );

  return { path, connection };
});

const HOLD_FILE = `
import { DuckDBInstance } from "@duckdb/node-api";

const instance = await DuckDBInstance.create(process.argv[1]);
const connection = await instance.connect();

await connection.run("CREATE TABLE IF NOT EXISTS held (id BIGINT)");
console.log("ready");
setInterval(() => {
  if (!instance || !connection) {
    process.exit(1);
  }
}, 2 ** 30);
`;

const packageDirectory = fileURLToPath(new URL("..", import.meta.url));

export const otherProcessHolding = (path: string) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", HOLD_FILE, path], {
        cwd: packageDirectory,
        stdio: ["ignore", "pipe", "inherit"],
      });
      const exited = new Promise<void>((resolve) => {
        child.once("exit", () => {
          resolve();
        });
      });
      const ready = Promise.withResolvers<void>();

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (chunk.includes("ready")) {
          ready.resolve();
        }
      });
      child.once("exit", (code) => {
        ready.reject(new Error(`The process holding ${path} exited with ${String(code)}.`));
      });
      await ready.promise;

      return { child, exited };
    }),
    ({ child, exited }) =>
      Effect.promise(async () => {
        child.kill("SIGKILL");
        await exited;
      }),
  );

const READ_FILE = `
import { DuckDBInstance } from "@duckdb/node-api";

const instance = await DuckDBInstance.create(process.argv[1], { access_mode: "READ_ONLY" });
const connection = await instance.connect();

console.log(JSON.stringify((await connection.runAndReadAll(process.argv[2])).getRowObjectsJson()));
`;

const decodeRows = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Schema.Record(Schema.String, Schema.Unknown))),
);

export const selectInOtherProcess = (path: string, sql: string) =>
  Effect.promise(async () => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--input-type=module", "-e", READ_FILE, path, sql],
      { cwd: packageDirectory },
    );

    return decodeRows(stdout);
  });

export const readOnlyDatabase = Effect.gen(function* () {
  const directory = yield* temporaryDirectory;
  const path = join(directory, "readonly.duckdb");
  const created = yield* Effect.promise(() => DuckDBInstance.create(path));
  const connection = yield* Effect.promise(() => created.connect());

  yield* Effect.promise(() => connection.run("CREATE TABLE existing (id BIGINT)"));
  connection.closeSync();
  created.closeSync();

  return yield* Effect.acquireRelease(
    Effect.promise(() => DuckDBInstance.create(path, { access_mode: "READ_ONLY" })),
    (instance) => Effect.sync(() => instance.closeSync()),
  );
});

export const aroundClaim = (
  inner: Destination,
  around: (table: string, claim: () => Promise<string | undefined>) => Promise<string | undefined>,
): Destination => ({
  ...inner,
  connect: async () => {
    const connection = await inner.connect();

    return {
      ...connection,
      begin: async () => {
        const transaction = await connection.begin();

        return {
          ...transaction,
          claim: (table, signal) => around(table, () => transaction.claim(table, signal)),
        };
      },
    };
  },
});

export const beforeCommit = (inner: Destination, first: () => Promise<void>): Destination => ({
  ...inner,
  connect: async () => {
    const connection = await inner.connect();

    return {
      ...connection,
      begin: async () => {
        const transaction = await connection.begin();

        return {
          ...transaction,
          commit: async (signal) => {
            await first();

            return transaction.commit(signal);
          },
        };
      },
    };
  },
});

export const connectionCount = async (connection: DuckDBConnection) => {
  const [row] = await select(connection, "SELECT count FROM duckdb_connection_count()");

  return Number(row?.["count"]);
};
