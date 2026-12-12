import { position } from "@datatap/core";
import type { Position } from "@datatap/core";
import { Effect, Schema } from "effect";

import type { FileIdentity } from "./lineage.ts";

const POSITION_VERSION = 1;

const StoredPosition = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(POSITION_VERSION),
    lastModified: Schema.String,
    key: Schema.String,
    row: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
);

export const encodePosition = (file: FileIdentity, row: number): Position =>
  position(
    Schema.encodeSync(StoredPosition)({
      version: POSITION_VERSION,
      lastModified: file.lastModified.toISOString(),
      key: file.key,
      row,
    }),
  );

export const decodePosition = (stored: string) =>
  Schema.decodeEffect(StoredPosition)(stored).pipe(
    Effect.mapError(() => "it is not a position that datatap wrote"),
    Effect.map(({ lastModified, key, row }) => ({ prefix: `${lastModified}|${key}|`, row })),
  );
