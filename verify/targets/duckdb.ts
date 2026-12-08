import type { VerifyTarget } from "./target.ts";

export const duckdb = {
  name: "duckdb",
  usage: "--duckdb FILE",
  open: async (options) => {
    const path = options.duckdb;

    return path === undefined
      ? undefined
      : {
          destination: async () => (await import("datatap/duckdb")).duckdb({ path }),
          snapshot: async () => (await import("../snapshot.ts")).snapshotDuckdb(path),
        };
  },
  runs: [{ name: "duckdb", flag: "--duckdb", at: { file: "duckdb.duckdb" } }],
} as const satisfies VerifyTarget;
