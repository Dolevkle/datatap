import { isVersionedEngine } from "./engine.ts";
import { createClient } from "@clickhouse/client";
import { datatap, resource, RunError } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { clickhouse } from "./clickhouse.ts";
import { closeDatabase, openDatabase, quietClient, serverUrl } from "./clickhouse.test-utils.ts";
import {
  classifyClickhouseError,
  CommitNotApplied,
  DeleteNeedsVersionedTable,
  StateConflict,
} from "./failures.ts";

const rows = resource("rows", { load: () => [{ id: 1 }] });

const rejection = (run: Promise<unknown>) =>
  run.then(
    () => undefined,
    (error: unknown) => error,
  );

const runKind = async (url: string) => {
  const error = await rejection(datatap({ destination: clickhouse({ url }) }).run(rows));

  return error instanceof RunError ? error.kind : String(error);
};

const withUrl = (change: (url: URL) => void) => {
  const url = new URL(serverUrl);

  change(url);

  return url.toString();
};

describe("classifying the errors ClickHouse raises", () => {
  it.effect("treats a value that does not parse into its column as data", () =>
    Effect.promise(async () => {
      const opened = await openDatabase();

      await opened.client.command({
        query: "CREATE TABLE t (id Int64) ENGINE = MergeTree ORDER BY tuple()",
      });

      const error = await rejection(
        opened.client.insert({ table: "t", values: [{ id: "abc" }], format: "JSONEachRow" }),
      );

      expect(classifyClickhouseError(error)?.kind).toBe("data");
      await closeDatabase(opened);
    }),
  );

  it.effect("treats a table another run dropped as transient", () =>
    Effect.promise(async () => {
      const client = quietClient(serverUrl);
      const error = await rejection(client.query({ query: "SELECT * FROM missing_table" }));

      expect(classifyClickhouseError(error)?.kind).toBe("transient");
      await client.close();
    }),
  );

  it.effect("treats a request that outlives the client timeout as transient", () =>
    Effect.promise(async () => {
      const client = createClient({ url: serverUrl, request_timeout: 50 });
      const error = await rejection(
        client.query({ query: "SELECT count() FROM numbers(100000000000)" }),
      );

      expect(classifyClickhouseError(error)?.kind).toBe("transient");
      await client.close();
    }),
  );

  it.effect("treats a read-only session as auth", () =>
    Effect.promise(async () => {
      const client = createClient({ url: serverUrl, clickhouse_settings: { readonly: "1" } });
      const error = await rejection(
        client.command({ query: "CREATE TABLE r (x UInt8) ENGINE = MergeTree ORDER BY tuple()" }),
      );

      expect(classifyClickhouseError(error)?.kind).toBe("auth");
      await client.close();
    }),
  );
});

describe("clickhouse failure kinds", () => {
  it.effect("reports a server that refuses the connection as transient", () =>
    Effect.promise(async () => {
      expect(await runKind(withUrl((url) => (url.port = "1")))).toBe("transient");
    }),
  );

  it.effect("reports a wrong password as auth", () =>
    Effect.promise(async () => {
      expect(await runKind(withUrl((url) => (url.password = "wrong")))).toBe("auth");
    }),
  );
});

describe("the failures clickhouse raises itself", () => {
  it.each([
    new StateConflict({ table: "orders", message: "lost" }),
    new CommitNotApplied({ table: "orders", message: "not moved" }),
  ])("tells the engine that $_tag is transient and says what to do next", (error) => {
    expect(error.kind).toBe("transient");
    expect(error.hint).toMatch(/run/i);
  });
});

describe("a delete into a table that cannot hold one", () => {
  it("is a data failure that says to rebuild the table", () => {
    const error = new DeleteNeedsVersionedTable({ table: "orders", message: "no column" });

    expect(error.kind).toBe("data");
    expect(error.hint).toMatch(/_datatap_version/);
  });
});

describe("the engine check for a table that holds deleted rows", () => {
  it.each([
    "ReplacingMergeTree(_datatap_version, _datatap_deleted) ORDER BY id SETTINGS index_granularity = 8192",
    "SharedReplacingMergeTree('/clickhouse/tables/{uuid}/{shard}', '{replica}', _datatap_version, _datatap_deleted) ORDER BY id",
    "ReplicatedReplacingMergeTree('/clickhouse/tables/{uuid}/{shard}', '{replica}', _datatap_version, _datatap_deleted) ORDER BY id",
  ])("accepts %s", (engine) => {
    expect(isVersionedEngine(engine)).toBe(true);
  });

  it.each([
    "ReplacingMergeTree ORDER BY id",
    "ReplacingMergeTree(_datatap_version) ORDER BY id",
    "SharedReplacingMergeTree('/clickhouse/tables/{uuid}/{shard}', '{replica}') ORDER BY id",
    "MergeTree ORDER BY (_datatap_version, _datatap_deleted) ",
    "SummingMergeTree(_datatap_version, _datatap_deleted) ORDER BY id",
  ])("refuses %s", (engine) => {
    expect(isVersionedEngine(engine)).toBe(false);
  });
});
