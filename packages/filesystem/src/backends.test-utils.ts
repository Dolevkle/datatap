import { inject } from "@effect/vitest";
import { Effect } from "effect";
import type { Scope } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { localDirectory } from "./local-directory.ts";
import { s3 } from "./s3.ts";
import { freshBucket, testClient } from "./s3.test-utils.ts";
import type { Storage } from "./storage.ts";

export interface Backend {
  readonly name: string;
  readonly runs: {
    readonly oracle: number;
    readonly merge: number;
    readonly overlap: number;
    readonly source: number;
  };
  readonly open: Effect.Effect<Storage, never, Scope.Scope>;
}

export const temporaryDirectory = Effect.acquireRelease(
  Effect.sync(() => mkdtempSync(join(tmpdir(), "datatap-filesystem-"))),
  (directory) => Effect.sync(() => rmSync(directory, { recursive: true, force: true })),
);

const client = testClient(inject("s3Endpoint"));

export const BACKENDS: ReadonlyArray<Backend> = [
  {
    name: "a local directory",
    runs: { oracle: 6, merge: 9, overlap: 12, source: 12 },
    open: Effect.map(temporaryDirectory, localDirectory),
  },
  {
    name: "S3",
    runs: { oracle: 4, merge: 5, overlap: 12, source: 4 },
    open: Effect.promise(() => freshBucket(client)).pipe(
      Effect.map((bucket) => s3({ bucket, client })),
    ),
  },
];
