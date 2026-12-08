import type { VerifyTarget } from "./target.ts";

export const postgres = {
  name: "postgres",
  usage: "--postgres URL [--schema NAME]",
  open: async (options) => {
    const connectionString = options.postgres;

    return connectionString === undefined
      ? undefined
      : {
          destination: async () =>
            (await import("datatap/postgres")).postgres({
              connectionString,
              schema: options.schema,
            }),
          snapshot: async () =>
            (await import("../snapshot.ts")).snapshotPostgres(connectionString, options.schema),
        };
  },
  runs: [
    {
      name: "postgres",
      flag: "--postgres",
      at: { service: "postgres.sh", urlEnv: "DATATAP_VERIFY_PG_URL" },
    },
  ],
} as const satisfies VerifyTarget;
