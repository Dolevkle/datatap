import { describe, expect, it } from "vite-plus/test";

import { clickhouse } from "./clickhouse.ts";
import { duckdb } from "./duckdb.ts";
import { filesystem, localDirectory } from "./filesystem.ts";
import { s3 } from "./filesystem/s3.ts";
import { graphql } from "./graphql.ts";
import { datatap, memory, resource } from "./index.ts";
import { mysql } from "./mysql.ts";
import { postgres } from "./postgres.ts";
import { redis } from "./redis.ts";
import { bearer, rest } from "./rest.ts";
import { sqlite } from "./sqlite.ts";

describe("datatap", () => {
  it("runs resources using only the umbrella package", async () => {
    const destination = memory();

    const result = await datatap({ destination }).run(
      resource("rows", { load: () => [{ id: 1 }] }),
    );

    expect(result.resources[0]?.rowCount).toBe(1);
  });

  it("exposes every source and destination from its subpath", () => {
    const api = rest({ baseUrl: "https://api.example.com", auth: bearer("token") });

    expect(api.resource("items", { table: "Items" }).table).toBe("items");
    expect(
      graphql({ url: "https://api.example.com/graphql", auth: bearer("token") }).resource(
        "issues",
        { query: "query ($after: String) { issues { nodes { id } } }", table: "Issues" },
      ).table,
    ).toBe("issues");
    expect(sqlite({ path: ":memory:" }).name).toBe("sqlite");
    expect(postgres({ connectionString: "postgres://localhost/db" }).name).toBe("postgres");
    expect(mysql({ uri: "mysql://localhost/db" }).name).toBe("mysql");
    expect(duckdb({ path: ":memory:" }).name).toBe("duckdb");
    expect(clickhouse({ url: "http://localhost:8123" }).name).toBe("clickhouse");
    expect(redis({ client: { sendCommand: async () => null } }).name).toBe("redis");
    expect(filesystem({ storage: localDirectory("lake"), format: "jsonl" }).name).toBe(
      "filesystem",
    );
    expect(filesystem({ storage: s3({ bucket: "lake" }), format: "parquet" }).name).toBe(
      "filesystem",
    );
  });
});
