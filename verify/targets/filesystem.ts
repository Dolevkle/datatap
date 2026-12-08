import { filesystemSteps } from "../filesystem.checks.ts";
import { fileFormat } from "../options.ts";
import type { VerifyTarget } from "./target.ts";

export const filesystem = {
  name: "filesystem",
  usage: "--filesystem DIR | --s3 URL --bucket NAME",
  open: async (options) => {
    if (options.filesystem === undefined && options.s3 === undefined) {
      return undefined;
    }

    const { filesystemDestination, filesystemTarget, snapshotFilesystem } =
      await import("../filesystem.ts");
    const target = filesystemTarget(options);

    return target === undefined
      ? undefined
      : {
          destination: () => filesystemDestination(target, fileFormat(options.format)),
          snapshot: () => snapshotFilesystem(target),
        };
  },
  steps: filesystemSteps,
  afterStep: (_step, check) => {
    check.equal("no-stray-files", check.evidence.snapshot.strays, []);
  },
  runs: [
    {
      name: "filesystem",
      flag: "--filesystem",
      at: { file: "filesystem" },
      extra: "--format jsonl",
    },
    {
      name: "filesystem-parquet",
      flag: "--filesystem",
      at: { file: "filesystem-parquet" },
      extra: "--format parquet",
    },
    { name: "s3", flag: "--s3", at: { service: "floci.sh", urlEnv: "DATATAP_VERIFY_S3_ENDPOINT" } },
  ],
} as const satisfies VerifyTarget;
