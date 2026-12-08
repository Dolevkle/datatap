import type { Destination } from "datatap";

import type { Checker } from "../checker.ts";
import type { options } from "../options.ts";
import type { Snapshot } from "../report.ts";

type Options = typeof options;

interface VerifyRun {
  readonly name: string;
  readonly flag: string;
  readonly at: { readonly file: string } | { readonly service: string; readonly urlEnv: string };
  readonly extra?: string;
}

export interface VerifyTarget {
  readonly name: string;
  readonly usage: string;
  readonly open: (options: Options) => Promise<
    | {
        readonly destination: () => Destination | Promise<Destination>;
        readonly snapshot: () => Snapshot | Promise<Snapshot>;
      }
    | undefined
  >;
  readonly steps?: ReadonlyArray<readonly [string, (check: Checker) => void]>;
  readonly afterStep?: (step: string, check: Checker) => void;
  readonly runs: ReadonlyArray<VerifyRun>;
}
