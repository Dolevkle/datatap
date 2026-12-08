import { clickhouseInvariants, clickhouseSteps } from "../clickhouse/checks.ts";
import type { VerifyTarget } from "./target.ts";

export const clickhouse = {
  name: "clickhouse",
  usage: "--clickhouse URL [--database NAME]",
  open: async (options) => {
    if (options.clickhouse === undefined) {
      return undefined;
    }

    const [{ clickhouseDestination, clickhouseTarget }, { snapshotClickhouse }] = await Promise.all(
      [import("../clickhouse/target.ts"), import("../clickhouse/snapshot.ts")],
    );
    const target = clickhouseTarget(options);

    return target === undefined
      ? undefined
      : {
          destination: () => clickhouseDestination(target),
          snapshot: () => snapshotClickhouse(target),
        };
  },
  steps: clickhouseSteps,
  afterStep: clickhouseInvariants,
  runs: [
    {
      name: "clickhouse",
      flag: "--clickhouse",
      at: { service: "clickhouse.sh", urlEnv: "DATATAP_VERIFY_CH_URL" },
    },
  ],
} as const satisfies VerifyTarget;
