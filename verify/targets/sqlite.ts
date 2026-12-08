import { integer } from "../options.ts";
import type { VerifyTarget } from "./target.ts";

export const sqlite = {
  name: "sqlite",
  usage: "--sqlite FILE",
  open: async (options) => {
    const path = options.sqlite;

    return path === undefined
      ? undefined
      : {
          destination: async () =>
            (await import("datatap/sqlite")).sqlite({
              path,
              busyTimeoutMs:
                options["busy-timeout-ms"] === undefined
                  ? undefined
                  : integer("busy-timeout-ms", options["busy-timeout-ms"]),
            }),
          snapshot: async () => (await import("../snapshot.ts")).snapshotSqlite(path),
        };
  },
  runs: [{ name: "sqlite", flag: "--sqlite", at: { file: "sqlite.db" } }],
} as const satisfies VerifyTarget;
