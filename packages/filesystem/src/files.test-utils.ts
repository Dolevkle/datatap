import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { DecodeSettings } from "./kinds.ts";

export interface TestFile {
  readonly key: string;
  readonly body: string | Uint8Array;
  readonly modified?: Date;
}

export const putFiles = (directory: string, files: ReadonlyArray<TestFile>) => {
  for (const { key, body, modified } of files) {
    const path = join(directory, ...key.split("/"));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);

    if (modified !== undefined) {
      utimesSync(path, modified, modified);
    }
  }
};

export const settingsOf = (
  chunkSize: number,
  csv: Partial<DecodeSettings["csv"]> = {},
): DecodeSettings => ({
  chunkSize,
  csv: { delimiter: ",", header: undefined, numbers: new Set(), ...csv },
});
